/**
 * Database backups (R12, Plan B1): the same copies scripts/backup-db.js has made by hand since
 * 0199, now also taken by the server itself.
 *
 *   - before migrations, when the build changed since the database was last opened (and on the
 *     first start with this code): getDb() calls beforeMigrations() before initSchema(), so a
 *     deploy whose migration goes wrong still has the database exactly as the old build left it.
 *     Synchronous (`VACUUM INTO` on a read-only connection), because nothing may touch the file
 *     before it.
 *   - nightly: startNightly() checks every 5 minutes and takes one when the newest backup of any kind
 *     is more than a day old (#43: not while a play or recording is active, for at most 6 h). Asynchronous: the same `VACUUM INTO`, run in a worker thread so the
 *     event loop that serves streams never waits for it. Until 0489 this was better-sqlite3's
 *     online backup, which copies every page, free ones included: production's nightly copies were
 *     441 MB beside 210 MB pre-migration ones of the same database.
 *
 * Every copy is written to a partial of its own (`<name>.db.<pid>-<random>.partial`, S3), checked (`PRAGMA quick_check` on the copy: a backup
 * that can't be opened is not a backup) and only then renamed into place, so a crash or a full
 * disk never leaves a file that looks complete. Stale `.partial` files are removed. Names sort by time:
 * content-<UTC stamp>-<reason>.db[.gz].
 *
 * #43 (0897):
 *   - retention (retain()): after a new copy is published, the newest copy of each of the 7 most recent UTC days that
 *     have one, plus the newest of each of the 4 most recent ISO weeks; the newest copy is never removed.
 *   - size: the online copy is gzipped at creation (`.db.gz`, checked by reading it back against the copy's SHA-256
 *     first); the synchronous pre-migration copy stays a plain `.db`. A snapshot is written once in its final form and
 *     never rewritten: only retention removes one. list(), newest(), openNewest() and extract() read both kinds, and a
 *     plain file with a gzip of the same name (left by 0897-0900's later compression) is one snapshot (both kept or
 *     both removed together).
 *   - each new file is fsynced, published, and its folder fsynced before pruning (steps).
 *   - review of 0898: pre-migration snapshots have their own retention (the newest 3), outside the daily/weekly one;
 *     only regular files count (a symbolic link is never listed, compressed, pruned or sent).
 *   - 1137: `clean-up`, the copy taken before what nothing uses is dropped when that start made no pre-migration one
 *     (sqlite.js, dropUnused): only its newest is kept, apart from all others, so a drop that fails at every start never
 *     pushes out another copy; and it never puts off the nightly one.
 *   - every file is created owner-only (0600): a backup holds provider logins. Nothing about its contents is logged.
 *
 * This copies content.db only. It is not a whole-installation backup (data/auth-secret and the
 * container's settings are separate, docs/OPERATIONS.md), and a copy on the same disk does not
 * survive that disk.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { Worker } = require('worker_threads');
const Database = require('better-sqlite3');

const RETENTION = Object.freeze({ daily: 7, weekly: 4, preMigration: 3, cleanUp: 1 });
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 5 * 60 * 1000;
// #43: a copy that is due while something plays or records waits at most this long, then runs anyway.
const DEFER_CAP_MS = 6 * 60 * 60 * 1000;
const NAME = /^content-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z)(?:-([a-z]+(?:-[a-z]+)*)(?:-(\d+))?)?\.db(\.gz)?$/;
const OWNER_ONLY = 0o600;
// #366: `<final name>.pending`, holding the inode of the file it hides: written and synced (with its folder) before a new
// snapshot gets its final name, removed once that name's folder sync succeeded. It hides only the file it names by inode.
const PENDING = '.pending';
// #366 (Codex review of 0920): a marker older than this belongs to no copy in progress (one takes two fsyncs).
const PENDING_STALE_MS = 60 * 60 * 1000;
const inoOf = (st) => String(st.ino);
/**
 * #366: whether a marker hides the file `st` describes: one naming its inode does, one naming another inode does not.
 * Codex sign-off of 0921: an empty marker (a 0920 one, or a copy that died while writing it) or one that cannot be read
 * hides it too: unsure is unconfirmed.
 */
function markerHides(marker, st) {
    const text = readMarker(marker);
    return text === null || hidesBy(text, st);
}
/** A marker's text (trimmed), or null when it cannot be read. Read once per decision (Codex sign-off of 0922). */
function readMarker(marker) { try { return fs.readFileSync(marker, 'utf8').trim(); } catch { return null; } }
const hidesBy = (text, st) => !text || text === inoOf(st);

const backupsDir = (dbPath) => path.join(path.dirname(dbPath), 'backups');
// S3 (0241): a partial older than this belongs to nobody (a backup that crashed or was killed);
// a younger one may be another process's copy in progress (scripts/backup-db.js beside the server).
const STALE_PARTIAL_MS = 6 * 60 * 60 * 1000;
const ours = new Set(); // partials this process is writing now
const stamp = (now) => new Date(now).toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
const random = () => `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

/** Backups named in `names` (any folder; nothing is read), newest first: [{ file, reason, at, compressed }]. */
function fromNames(names) {
    return names.filter(n => NAME.test(n)).map(file => {
        const [, when, reason, n, gz] = file.match(NAME);
        const at = Date.parse(when.replace(/T(\d{2})-(\d{2})-(\d{2})Z$/, 'T$1:$2:$3Z'));
        return { file, reason: reason || 'manual', at, compressed: !!gz, seq: Number(n || 1) };
    }).sort((a, b) => (b.at - a.at) || (b.seq - a.seq) || (a.file < b.file ? 1 : -1))
        .map(({ seq, ...entry }) => entry);
}

/**
 * Complete backups in `dir` (local), newest first: [{ file, path, reason, at, bytes, compressed }]. Review of 0898: only
 * regular files (lstat: a symbolic link, wherever it points, is never listed, so never compressed, pruned, copied or sent).
 */
function listDir(dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    const byName = new Map(); // logical snapshot (the name without .gz) -> its entry
    const pending = new Set(names.filter(n => n.endsWith(PENDING)));
    for (const entry of fromNames(names)) {
        const file = path.join(dir, entry.file);
        try {
            const st = fs.lstatSync(file);
            if (!st.isFile()) continue;
            // #366: a file its pending marker names was never confirmed: not a backup (never listed, so never scheduled
            // from, downloaded, kept or paired). A marker naming another inode (Codex review of 0920) hides nothing.
            if (pending.has(entry.file + PENDING) && markerHides(file + PENDING, st)) continue;
            const logical = entry.file.replace(/\.gz$/, '');
            const other = byName.get(logical);
            if (other) {
                // 0901: a plain file and a gzip of it are ONE snapshot. The plain one (checked when it was written) is
                // the one read; the gzip rides along and goes only when retention removes the snapshot.
                const plain = entry.compressed ? other : { ...entry, path: file, bytes: st.size };
                const gz = entry.compressed ? file : other.path;
                Object.assign(other, plain, { pair: gz });
                continue;
            }
            const row = { ...entry, path: file, bytes: st.size };
            byName.set(logical, row);
            out.push(row);
        } catch { /* removed meanwhile */ }
    }
    return out;
}

/** Open a listed backup without following links; its descriptor only if it is a regular file there. Else null. */
function openRegular(file) {
    let fd = null;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        const st = fs.fstatSync(fd);
        if (st.isFile()) return { fd, size: st.size };
    } catch { /* a link, or gone */ }
    if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
    return null;
}

/** Complete backups of this database, newest first. */
const list = (dbPath) => listDir(backupsDir(dbPath));
/** The newest complete backup (plain or gzipped), or null. */
const newest = (dbPath) => list(dbPath)[0] || null;

/**
 * #45: the newest backup that is a regular file inside the backups folder itself (never a symbolic link or anything
 * resolving elsewhere), opened read-only without following links: { file, compressed, fd, size } or null. The
 * caller owns `fd`. For the admin download.
 */
function openNewest(dbPath) {
    for (const entry of list(dbPath)) {
        const opened = openRegular(entry.path);
        if (opened) return { file: entry.file, compressed: entry.compressed, ...opened };
    }
    return null;
}

const dayKey = (at) => new Date(at).toISOString().slice(0, 10);
/** The Thursday of `at`'s ISO week names that week (and its ISO year). */
function weekKey(at) {
    const d = new Date(at);
    const dow = (d.getUTCDay() + 6) % 7; // Monday 0
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow + 3)).toISOString().slice(0, 10);
}

/**
 * #43: which of `entries` (newest first) to keep: the newest; the newest 3 pre-migration snapshots (review of 0898: their
 * own policy, so a same-day manual or nightly copy never displaces the copy taken before a migration); the newest clean-up one; and among the
 * others, the newest per UTC day for 7 days and per ISO week for 4 weeks.
 */
function retain(entries, { daily = RETENTION.daily, weekly = RETENTION.weekly, preMigration = RETENTION.preMigration } = {}) {
    const keep = new Set();
    if (entries[0]) keep.add(entries[0].file);
    for (const e of entries.filter(x => x.reason === 'pre-migration').slice(0, preMigration)) keep.add(e.file);
    for (const e of entries.filter(x => x.reason === 'clean-up').slice(0, RETENTION.cleanUp)) keep.add(e.file);
    const others = entries.filter(x => x.reason !== 'pre-migration' && x.reason !== 'clean-up');
    const pick = (keyOf, limit) => {
        const seen = new Set();
        for (const e of others) {
            const k = keyOf(e.at);
            if (seen.has(k)) continue;
            if (seen.size >= limit) break;
            seen.add(k);
            keep.add(e.file);
        }
    };
    pick(dayKey, daily);
    pick(weekKey, weekly);
    return keep;
}

/**
 * S3 (0241): every copy writes to a partial of its own, created exclusively ('wx') under a unique
 * name, so two copies at once - in this process or another - never share or delete each other's
 * file. Its final name is chosen when it is published (publish()), not here.
 */
function prepare(dbPath, reason, now) {
    const dir = backupsDir(dbPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = `content-${stamp(now)}-${reason}`;
    const partial = path.join(dir, `${base}.db.${random()}.partial`);
    fs.closeSync(fs.openSync(partial, 'wx', OWNER_ONLY)); // empty: VACUUM INTO and backup() both accept it
    ours.add(partial);
    return { dir, base, partial };
}

/**
 * Publish `from` under the first free name (link() never replaces a file; a name is taken in either kind). Returns the path.
 * #366: only a free name gets a pending marker (created exclusively, holding `from`'s inode); the marker and its folder
 * are synced before the link, so no crash can leave the final name without it (Codex review of 0920). The file is never
 * listed under its final name until commit() removes the marker after the folder sync. Throws if the marker cannot be
 * made durable (nothing published then).
 */
function publish({ dir, base }, from, ext = '.db') {
    const ino = inoOf(fs.statSync(from));
    for (let n = 1; ; n++) {
        // Two in the same second (a manual run beside a nightly one): the second gets -2, -3...
        const name = n === 1 ? base : `${base}-${n}`;
        if (fs.existsSync(path.join(dir, `${name}${ext === '.db' ? '.db.gz' : '.db'}`))) continue;
        const dest = path.join(dir, `${name}${ext}`);
        if (fs.existsSync(dest)) continue; // never a marker beside another copy's snapshot
        const marker = dest + PENDING;
        try { fs.writeFileSync(marker, ino, { flag: 'wx', mode: OWNER_ONLY }); } catch (err) { if (err.code === 'EEXIST') continue; throw err; }
        ours.add(marker);
        try {
            syncFileNow(marker);
            syncDirNow(dir);
            fs.linkSync(from, dest);
        } catch (err) {
            try { fs.unlinkSync(marker); } catch { /* prune() takes it: it names this inode only */ }
            ours.delete(marker);
            if (err.code === 'EEXIST') continue;
            throw err;
        }
        try { fs.unlinkSync(from); } catch { /* removed already */ }
        try { fs.chmodSync(dest, OWNER_ONLY); } catch { /* a filesystem without modes */ }
        return dest;
    }
}

/** The copy opens and passes quick_check; else throws (and the partial is removed). */
function check(partial) {
    try {
        const copy = new Database(partial, { readonly: true, fileMustExist: true });
        try {
            const result = copy.pragma('quick_check', { simple: true });
            if (result !== 'ok') throw new Error(`the copy failed its integrity check (${result})`);
        } finally { copy.close(); }
    } catch (err) {
        try { fs.unlinkSync(partial); } catch { /* already gone */ }
        ours.delete(partial);
        throw err;
    }
}

const hasher = () => {
    const hash = crypto.createHash('sha256');
    const t = new Transform({ transform(chunk, enc, cb) { hash.update(chunk); cb(null, chunk); } });
    t.digest = () => hash.digest('hex');
    return t;
};
async function sha256(file, { gunzip = false } = {}) {
    const h = hasher();
    const sink = new (require('stream').Writable)({ write(c, e, cb) { cb(); } });
    await pipeline(...[fs.createReadStream(file), gunzip ? zlib.createGunzip() : null, h, sink].filter(Boolean));
    return h.digest();
}

/**
 * #43: gzip `src` (a path, or { fd } from openRegular(), read from its start and left open) into `dest` (created
 * owner-only), then read it back: it must give `src`'s SHA-256, or this throws.
 */
async function gzipVerified(src, dest) {
    const h = hasher();
    const input = typeof src === 'object' ? fs.createReadStream(null, { fd: src.fd, start: 0, autoClose: false }) : fs.createReadStream(src);
    await pipeline(input, h, zlib.createGzip({ level: 6 }), fs.createWriteStream(dest, { flags: 'wx', mode: OWNER_ONLY }));
    const want = h.digest();
    if (await sha256(dest, { gunzip: true }) !== want) throw new Error('the compressed copy did not read back the same');
}

/** #43: what a restore does: the database a backup holds, plain or gzipped, written to `dest` (which must not exist). */
async function extract(file, dest) {
    const steps = [fs.createReadStream(file), String(file).endsWith('.gz') ? zlib.createGunzip() : null,
        fs.createWriteStream(dest, { flags: 'wx', mode: OWNER_ONLY })].filter(Boolean);
    await pipeline(...steps);
    return dest;
}

/** Remove stale partials (ours by name only) and, by retain(), complete copies. Returns the names removed. */
function prune(dir, { now = Date.now(), keepAlso = null } = {}) {
    const removed = [];
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return removed; }
    // S3: only partials nobody is writing: never this process's own, never a recent one (another
    // process's copy in progress), only those left behind long enough ago.
    // 0489: and what SQLite left beside one (-shm, -wal, -journal from opening it to check it).
    // #43: only a backup's own partials (content-...).
    for (const n of names.filter(f => /^content-.*\.partial(?:-shm|-wal|-journal)?$/.test(f))) {
        const file = path.join(dir, n);
        if (ours.has(file.replace(/-(?:shm|wal|journal)$/, ''))) continue;
        try {
            if (now - fs.statSync(file).mtimeMs < STALE_PARTIAL_MS) continue;
            fs.unlinkSync(file); removed.push(n);
        } catch { /* in use or gone */ }
    }
    // 0903: a copy that could not be confirmed and not removed either, once it is 7 days old.
    for (const n of names.filter(f => /^content-.*\.unconfirmed$/.test(f))) {
        try {
            if (now - fs.lstatSync(path.join(dir, n)).mtimeMs < UNCONFIRMED_KEEP_MS) continue;
            fs.unlinkSync(path.join(dir, n)); removed.push(n);
        } catch { /* gone */ }
    }
    // #366: a marker no copy in progress owns. The snapshot it hides (markerHides) was never confirmed: it is set aside
    // as `.unconfirmed` (which builds before 0920 ignore too, Codex review of 0920; removed above 7 days on). The marker
    // goes only after a folder sync that succeeds (Codex sign-off of 0921: also when the name is already gone, which
    // may be an unsynced rename of another pass), and is kept on any doubt (a file it cannot stat or a marker it
    // cannot read): retried at the next run.
    for (const n of names.filter(f => /^content-.*\.pending$/.test(f))) {
        const marker = path.join(dir, n);
        if (ours.has(marker)) continue;
        const file = marker.slice(0, -PENDING.length);
        try {
            if (now - fs.lstatSync(marker).mtimeMs < PENDING_STALE_MS) continue;
            let st = null;
            try { st = fs.lstatSync(file); } catch (err) { if (err.code !== 'ENOENT') continue; }
            if (st) {
                const text = readMarker(marker); // once: the same read decides both (Codex sign-off of 0922)
                if (text === null) continue;
                if (st.isFile() && hidesBy(text, st)) {
                    fs.renameSync(file, `${file}.unconfirmed`);
                    removed.push(path.basename(file));
                }
            }
            syncDirNow(dir, { strict: true });
            fs.unlinkSync(marker); removed.push(n);
        } catch { /* still read-only: next time */ }
    }
    const entries = listDir(dir);
    const keep = retain(entries);
    if (keepAlso) keep.add(path.basename(keepAlso));
    for (const e of entries) {
        if (keep.has(e.file)) continue;
        try { fs.unlinkSync(e.path); removed.push(e.file); } catch { /* gone */ }
        if (e.pair) try { fs.unlinkSync(e.pair); removed.push(path.basename(e.pair)); } catch { /* gone */ }
    }
    return removed;
}

/**
 * 0902: the only errors a folder fsync may give that mean "this platform cannot do it", not "the write may be lost".
 * fsync(2) on Linux/POSIX: EINVAL (the descriptor's file does not support synchronisation) and ENOTSUP. Windows: Node
 * cannot open a folder as a file (EISDIR) and refuses FlushFileBuffers on one (EPERM). Anything else (EIO, ENOSPC,
 * EROFS, EBADF...) is a failure.
 */
const DIR_SYNC_UNSUPPORTED = new Set(process.platform === 'win32' ? ['EISDIR', 'EPERM'] : ['EINVAL', 'ENOTSUP']);

function syncFileNow(file) { const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
/**
 * `strict` (Codex sign-off of 0922): an unsupported folder sync fails too. The stale-marker cleanup uses it, so a marker
 * goes only after a sync that succeeded; on such a platform it stays (it hides only its own file, which is set aside).
 */
function syncDirNow(dir, { strict = false } = {}) {
    let fd = null;
    try {
        fd = fs.openSync(dir, 'r');
        fs.fsyncSync(fd);
    } catch (err) {
        if (strict || !DIR_SYNC_UNSUPPORTED.has(err && err.code)) throw err;
    } finally {
        if (fd !== null) try { fs.closeSync(fd); } catch { /* closed */ }
    }
}

/**
 * 0901: how a new snapshot is made durable, in this order: the file fsynced under its temporary name, published under
 * its final one, the folder fsynced, and only then the older ones pruned. An object so a test can watch the order.
 */
const steps = {
    syncFile: (file) => syncFileNow(file),
    publish: (target, from, ext) => publish(target, from, ext),
    syncDir: (dir) => syncDirNow(dir),
    prune: (dir, opts) => prune(dir, opts)
};

const codeOf = (err) => (err && typeof err.code === 'string' && /^[A-Z0-9_]{2,24}$/.test(err.code) ? err.code : 'error');

// 0903: the last failed attempt of any kind (nightly, manual, pre-migration), for Status: { at, code }.
let lastFailure = null;
const UNCONFIRMED_KEEP_MS = 7 * DAY_MS;

function unconfirmedError(err, { leftBehind = false } = {}) {
    const code = codeOf(err);
    lastFailure = { at: Date.now(), code, ...(leftBehind ? { leftBehind: true } : {}) };
    return Object.assign(new Error(`the copy could not be confirmed on disk (${code}); nothing of it was kept`), { code: 'BACKUP_UNCONFIRMED', cause: code });
}

/**
 * Fsync `from`, publish it, fsync the folder, prune: steps, in that order. Returns the published path.
 * 0903: a backup either completes confirmed or leaves nothing behind. The file is synced under its temporary name; if
 * that fails it is deleted. Only then is it published; if the folder sync then fails (other than DIR_SYNC_UNSUPPORTED)
 * the published file is removed again, or, should even that fail, renamed `<name>.unconfirmed`, which nothing lists,
 * keeps, schedules from or sends, and a later successful run deletes once it is 7 days old. Either way nothing is
 * pruned and this throws BACKUP_UNCONFIRMED (its message names the error code only). So no file under a backup's name
 * exists unless both syncs succeeded.
 * #366: and should the rename fail too (the disk went read-only), the pending marker publish() made durable stays: the
 * file is still never listed, scheduled from or sent, also after a restart; once the disk answers, prune() sets it
 * aside as `.unconfirmed` (an hour on). Status then says a file was left behind (lastFailure.leftBehind). The marker is
 * removed only after the final name's folder sync, or after the failed file's removal is synced.
 */
function commit(target, from, ext) {
    try {
        steps.syncFile(from);
    } catch (err) {
        try { fs.unlinkSync(from); } catch { /* gone */ }
        throw unconfirmedError(err);
    }
    let dest;
    try {
        dest = steps.publish(target, from, ext);
    } catch (err) {
        try { fs.unlinkSync(from); } catch { /* gone */ }
        throw unconfirmedError(err);
    }
    const marker = dest + PENDING;
    try {
        try {
            steps.syncDir(target.dir);
        } catch (err) {
            let leftBehind = false;
            try { fs.unlinkSync(dest); } catch {
                leftBehind = true;
                try { fs.renameSync(dest, `${dest}.unconfirmed`); } catch { /* left under its name, hidden by its marker */ }
            }
            // The marker goes only once the name's removal is on disk; else prune() settles it later.
            if (!fs.existsSync(dest)) try { syncDirNow(target.dir); fs.unlinkSync(marker); } catch { /* kept */ }
            throw unconfirmedError(err, { leftBehind });
        }
        try {
            fs.unlinkSync(marker);
        } catch (err) {
            // Confirmed on disk but still hidden: not a backup anyone can use, so reported as a failure.
            throw unconfirmedError(err, { leftBehind: true });
        }
        try { syncDirNow(target.dir); } catch { /* the snapshot is confirmed; at worst its marker comes back */ }
    } finally {
        ours.delete(marker);
    }
    steps.prune(target.dir, { keepAlso: dest });
    return dest;
}

/** Synchronous copy (VACUUM INTO on a read-only connection), kept a plain .db: it runs before the server listens. */
function backupSync(dbPath, { reason = 'manual', now = Date.now() } = {}) {
    const target = prepare(dbPath, reason, now);
    try {
        const src = new Database(dbPath, { readonly: true, fileMustExist: true });
        try { src.prepare('VACUUM INTO ?').run(target.partial); } finally { src.close(); }
    } catch (err) {
        ours.delete(target.partial);
        try { fs.unlinkSync(target.partial); } catch { /* none */ }
        throw err;
    }
    check(target.partial);
    try { return commit(target, target.partial, '.db'); } finally { ours.delete(target.partial); }
}

// 0489: VACUUM INTO on a read-only connection of its own, in a worker thread (a read transaction
// under WAL, so the server keeps writing meanwhile).
const VACUUM_WORKER = `
const { parentPort, workerData } = require('worker_threads');
const Database = require(workerData.driver);
const src = new Database(workerData.src, { readonly: true, fileMustExist: true });
try { src.prepare('VACUUM INTO ?').run(workerData.dest); } finally { src.close(); }
parentPort.postMessage('done');
`;

function vacuumIntoInWorker(src, dest) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(VACUUM_WORKER, { eval: true, workerData: { src, dest, driver: require.resolve('better-sqlite3') } });
        let done = false;
        worker.once('message', () => { done = true; });
        worker.once('error', reject);
        worker.once('exit', code => (done && code === 0) ? resolve() : reject(new Error(`the copy stopped (exit ${code})`)));
    });
}

/**
 * Asynchronous compact copy (safe while the server writes), gzipped (#43). Resolves the backup's path. Should the
 * compression fail, the checked plain copy is published instead: a bigger backup beats none.
 */
async function backup(dbPath, { reason = 'manual', now = Date.now() } = {}) {
    const target = prepare(dbPath, reason, now);
    try {
        await vacuumIntoInWorker(dbPath, target.partial);
    } catch (err) {
        ours.delete(target.partial);
        try { fs.unlinkSync(target.partial); } catch { /* none */ }
        throw err;
    }
    check(target.partial);
    const gz = path.join(target.dir, `${target.base}.db.gz.${random()}.partial`);
    ours.add(gz);
    let packed = false;
    try {
        await gzipVerified(target.partial, gz);
        packed = true;
    } catch (err) {
        try { fs.unlinkSync(gz); } catch { /* none */ }
        console.warn('[Backup] Could not compress the copy; keeping it uncompressed:', err.code || err.message);
    }
    try {
        if (packed) {
            try { fs.unlinkSync(target.partial); } catch { /* gone */ }
            return commit(target, gz, '.db.gz');
        }
        return commit(target, target.partial, '.db');
    } finally {
        ours.delete(gz);
        ours.delete(target.partial);
    }
}

/**
 * Before getDb() runs the schema: back up when the database exists and was last opened by a
 * different build (or by one from before this check). Never throws: a failed backup is logged
 * loudly and the start continues, as it did before R12.
 */
function beforeMigrations(dbPath, build, { now = Date.now() } = {}) {
    if (!fs.existsSync(dbPath)) return { taken: false, why: 'new database' };
    let last = null;
    try {
        const db = new Database(dbPath, { readonly: true, fileMustExist: true });
        try {
            const hasMeta = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'`).get();
            if (hasMeta) last = db.prepare(`SELECT value FROM meta WHERE key = 'schema_build'`).get()?.value ?? null;
        } finally { db.close(); }
    } catch (err) {
        console.error('[Backup] Could not read the database before migrations:', err.message);
        return { taken: false, why: 'unreadable' };
    }
    if (last === build) return { taken: false, why: 'same build' };
    try {
        const file = backupSync(dbPath, { reason: 'pre-migration', now });
        console.log(`[Backup] Build ${last || 'unknown'} -> ${build}: copied the database before migrations to ${path.basename(file)}`);
        return { taken: true, file, from: last };
    } catch (err) {
        console.error(`[Backup] FAILED before migrations (build ${last || 'unknown'} -> ${build}): ${err.message}. Starting anyway.`);
        return { taken: false, why: 'failed', error: err.message };
    }
}

/** After the schema: remember which build it belongs to. */
function recordBuild(db, build) {
    db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_build', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(build);
}

let nightlyTimer = null;
let nightlyRunning = null;
let nightlySkipping = false;
// #43: the last nightly run, a copy waiting for plays (for Status) and the retry back-off after a failed one.
// Review of 0898: the deadline is not kept here: a copy falls due a day after the newest backup (any kind), and the 6 h
// cap counts from then, so it survives a restart with nothing stored. With no backup at all it is overdue: it runs.
const runState = { waitingFor: null, lastRun: null, failedAt: null, retryMs: 0 };
const RETRY_FIRST_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 60 * 60 * 1000;

/**
 * One nightly check: a backup when the newest is over a day old. Resolves the path or null.
 * #273 C-3: `busy()` (a guide sync is running) skips the copy, which holds a read transaction that keeps the WAL from
 * checkpointing; the next check retries. One log line per skipped streak. A `busy` that throws counts as idle.
 * #43: `active()` (a play or recording) defers it too, until DEFER_CAP_MS after it fell due; then it runs anyway (in
 * its worker thread, as always). A failed run is retried after 5 min, then 10, 20... up to 1 h, the deadline kept.
 * An `active` that throws counts as idle.
 */
async function nightlyCheck(dbPath, { now = Date.now(), busy, active } = {}) {
    if (nightlyRunning) return nightlyRunning;
    const idle = () => { try { return !(typeof active === 'function' && active()); } catch { return true; } };
    const newest = list(dbPath).find(e => e.reason !== 'clean-up'); // 0903: every listed copy is confirmed by construction
    const dueAt = newest ? newest.at + DAY_MS : null;
    if (dueAt !== null && now < dueAt) {
        runState.waitingFor = null;
        return null;
    }
    if (runState.failedAt !== null && now - runState.failedAt < runState.retryMs) return null;
    let syncing = false;
    try { syncing = typeof busy === 'function' && !!busy(); } catch { syncing = false; }
    if (syncing) {
        if (!nightlySkipping) console.log('[Backup] Nightly copy waits: a sync is running. Retrying at the next check.');
        nightlySkipping = true;
        return null;
    }
    nightlySkipping = false;
    const overdueMs = dueAt === null ? 0 : now - dueAt;
    let forced = false;
    if (!idle()) {
        if (dueAt !== null && overdueMs < DEFER_CAP_MS) {
            if (runState.waitingFor !== dueAt) console.log('[Backup] Nightly copy waits: something is playing or recording. It runs when they end, or 6 h after it fell due at the latest.');
            runState.waitingFor = dueAt;
            return null;
        }
        forced = dueAt !== null;
    }
    const waited = runState.waitingFor !== null || forced;
    const waitedMin = waited ? Math.round(overdueMs / 60000) : 0;
    runState.waitingFor = null;
    const run = { at: now, late: waited, waitedMin, forced };
    nightlyRunning = backup(dbPath, { reason: 'nightly', now })
        .then(file => {
            runState.lastRun = { ...run, ok: true };
            runState.failedAt = null;
            runState.retryMs = 0;
            console.log(`[Backup] Nightly copy written: ${path.basename(file)}${forced ? ' (6 h after it fell due, while plays or recordings went on)' : waited ? ` (${waitedMin} min late: waited for plays and recordings to end)` : ''}`);
            return file;
        })
        .catch(err => {
            runState.lastRun = { ...run, ok: false, error: err && err.code === 'BACKUP_UNCONFIRMED' ? err.cause : codeOf(err) };
            runState.failedAt = now;
            runState.retryMs = runState.retryMs ? Math.min(runState.retryMs * 2, RETRY_MAX_MS) : RETRY_FIRST_MS;
            console.error(`[Backup] Nightly copy FAILED (retrying in ${Math.round(runState.retryMs / 60000)} min):`, err.message);
            return null;
        })
        .finally(() => { nightlyRunning = null; });
    return nightlyRunning;
}

function startNightly(dbPath, { busy, active } = {}) {
    if (nightlyTimer || process.env.PIGTV_DB_BACKUPS === '0') return;
    nightlyTimer = setInterval(() => nightlyCheck(dbPath, { busy, active }), CHECK_EVERY_MS);
    nightlyTimer.unref?.();
    // The first check a few minutes after start, not during it.
    setTimeout(() => nightlyCheck(dbPath, { busy, active }), 5 * 60 * 1000).unref?.();
}

/** #43, for Status, from memory only (never a file call, never a path): the waiting copy and the last run. */
function status() {
    return {
        deferredSince: runState.waitingFor,
        deferCapMin: DEFER_CAP_MS / 60000,
        lastRun: runState.lastRun,
        retryAt: runState.failedAt !== null ? runState.failedAt + runState.retryMs : null,
        lastFailure
    };
}

/** For tests (and a restart: nothing here survives one). */
function _resetState() {
    runState.waitingFor = null;
    runState.lastRun = null;
    runState.failedAt = null;
    runState.retryMs = 0;
    lastFailure = null;
    nightlySkipping = false;
}

module.exports = {
    RETENTION, list, newest, openNewest, retain, backup, backupSync, extract, beforeMigrations, recordBuild,
    nightlyCheck, startNightly, prune, status, _resetState, steps
};
