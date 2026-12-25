const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const dbBackup = require('../server/services/dbBackup.mts');

// R12 (Plan B1): the server copies content.db before a new build's migrations and once a day,
// through the same service scripts/backup-db.js uses. On 0212 none of this existed: the only
// backup was the manual script.

function fixture({ build = null, rows = 3 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-dbbackup-'));
    const dbPath = path.join(dir, 'content.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE t (n INTEGER)`);
    for (let i = 0; i < rows; i++) db.prepare('INSERT INTO t VALUES (?)').run(i);
    if (build) db.prepare(`INSERT INTO meta VALUES ('schema_build', ?)`).run(build);
    db.close();
    return { dir, dbPath };
}
// #43: a copy may be gzipped (content-...db.gz); read it through a plain temporary file.
const rowsIn = (file) => {
    let open = file;
    if (file.endsWith('.gz')) { open = `${file}.read-${process.pid}.db`; fs.writeFileSync(open, require('node:zlib').gunzipSync(fs.readFileSync(file))); }
    const d = new Database(open, { readonly: true });
    try { return d.prepare('SELECT COUNT(*) c FROM t').get().c; } finally { d.close(); if (open !== file) fs.rmSync(open, { force: true }); }
};
const DAY = 24 * 60 * 60 * 1000;

test('a copy (sync or online) holds the data, opens cleanly and leaves no .partial behind', async () => {
    const { dbPath } = fixture({ rows: 5 });
    const a = dbBackup.backupSync(dbPath, { reason: 'manual', now: Date.UTC(2026, 9, 1) });
    const b = await dbBackup.backup(dbPath, { reason: 'nightly', now: Date.UTC(2026, 9, 2) });
    assert.equal(rowsIn(a), 5);
    assert.equal(rowsIn(b), 5);
    const names = fs.readdirSync(path.dirname(a));
    assert.ok(names.every(n => !n.endsWith('.partial')));
    assert.deepEqual(dbBackup.list(dbPath).map(x => x.reason), ['nightly', 'manual'], 'newest first, with the reason');
});

test('#43: two copies in the same second do not overwrite each other', () => {
    const { dbPath } = fixture();
    const now = Date.UTC(2026, 9, 9);
    const first = dbBackup.backupSync(dbPath, { reason: 'manual', now });
    const second = dbBackup.backupSync(dbPath, { reason: 'manual', now });
    assert.notEqual(first, second);
    assert.match(path.basename(second), /-manual-2\.db$/, 'the second gets its own name');
    assert.ok(fs.existsSync(second));
});

test('before migrations: a copy when the build changed or was never recorded, none otherwise', () => {
    const fresh = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-dbbackup-')), 'content.db');
    assert.equal(dbBackup.beforeMigrations(fresh, '0213').taken, false, 'a new install has nothing to copy');

    const older = fixture();
    const first = dbBackup.beforeMigrations(older.dbPath, '0213');
    assert.equal(first.taken, true, 'first start with R12: the build is unknown');
    assert.match(path.basename(first.file), /^content-.*-pre-migration\.db$/);

    const db = new Database(older.dbPath);
    dbBackup.recordBuild(db, '0213');
    db.close();
    assert.equal(dbBackup.beforeMigrations(older.dbPath, '0213').taken, false, 'same build: no copy');
    assert.equal(dbBackup.beforeMigrations(older.dbPath, '0214').taken, true, 'a new build: a copy');
});

test('the nightly check copies only when the newest backup is over a day old', async () => {
    const { dbPath } = fixture();
    const now = Date.UTC(2026, 9, 10, 3);
    assert.ok(await dbBackup.nightlyCheck(dbPath, { now }), 'none yet: one now');
    assert.equal(await dbBackup.nightlyCheck(dbPath, { now: now + DAY / 2 }), null);
    assert.ok(await dbBackup.nightlyCheck(dbPath, { now: now + DAY + 60000 }));
});

test('#273 C-3: the nightly check skips while a sync runs, and a failing busy() never stops backups', async () => {
    const { dbPath } = fixture();
    const now = Date.UTC(2026, 9, 10, 3);
    const count = () => dbBackup.list(dbPath).length;
    assert.ok(await dbBackup.nightlyCheck(dbPath, { now }));
    const later = now + DAY + 60000;
    assert.equal(count(), 1);
    assert.equal(await dbBackup.nightlyCheck(dbPath, { now: later, busy: () => true }), null, 'busy: nothing done');
    assert.equal(count(), 1, 'busy: a file was written');
    assert.ok(await dbBackup.nightlyCheck(dbPath, { now: later, busy: () => { throw new Error('x'); } }), 'busy throws: copies');
    assert.equal(count(), 2);
    assert.ok(await dbBackup.nightlyCheck(dbPath, { now: later + DAY + 60000, busy: () => false }), 'not busy: copies');
    assert.ok(await dbBackup.nightlyCheck(dbPath, { now: later + 2 * DAY + 120000 }), 'no busy given: copies');
    assert.equal(count(), 4);
});

test('the server opens the database through the pre-migration copy and records its build', () => {
    const src = fs.readFileSync(path.join(__dirname, '../server/db/sqlite.mts'), 'utf8');
    const open = src.slice(src.indexOf('function getDb()'), src.indexOf('function databasePath'));
    assert.ok(open.indexOf('beforeMigrations(') > -1 && open.indexOf('beforeMigrations(') < open.indexOf('initSchema()'),
        'the copy is taken before the schema runs');
    assert.ok(open.indexOf('recordBuild(') > open.indexOf('initSchema()'));
    assert.match(fs.readFileSync(path.join(__dirname, '../server/index.mts'), 'utf8'), /dbBackup\.startNightly\(/);
});

test('S3: two copies at once (same second, same reason) both complete under their own names', async () => {
    const { dbPath } = fixture({ rows: 4 });
    const now = Date.UTC(2026, 9, 21);
    const results = await Promise.allSettled([dbBackup.backup(dbPath, { reason: 'manual', now }), dbBackup.backup(dbPath, { reason: 'manual', now })]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled']);
    assert.notEqual(results[0].value, results[1].value);
    // #43: retention keeps the newest copy of a day, so the other may be gone by now; what is there is whole.
    const left = results.filter(r => fs.existsSync(r.value));
    assert.ok(left.length >= 1);
    for (const r of left) assert.equal(rowsIn(r.value), 4);
    assert.ok(fs.readdirSync(path.dirname(results[0].value)).every(n => !n.endsWith('.partial')));
});

test('S3: pruning leaves another copy\'s recent partial alone and removes only a stale one', () => {
    const { dbPath } = fixture();
    const first = dbBackup.backupSync(dbPath, { reason: 'manual', now: Date.UTC(2026, 9, 1) });
    const dir = path.dirname(first);
    const live = path.join(dir, 'content-2026-10-21T00-00-00Z-manual.db.999-abcd.partial');
    const stale = path.join(dir, 'content-2026-10-01T00-00-00Z-manual.db.998-dcba.partial');
    fs.writeFileSync(live, 'in progress elsewhere');
    fs.writeFileSync(stale, 'left by a crash');
    const old = (Date.now() - 7 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(stale, old, old);
    const removed = dbBackup.prune(dir);
    assert.ok(fs.existsSync(live), 'another process\'s copy in progress is kept');
    assert.ok(!fs.existsSync(stale));
    assert.deepEqual(removed, [path.basename(stale)]);
});

test('0489: the nightly (online) copy is compact: it leaves the free pages a big delete left behind', async () => {
    const { dbPath } = fixture({ rows: 0 });
    const db = new Database(dbPath);
    db.exec('CREATE TABLE big (b BLOB)');
    const ins = db.prepare('INSERT INTO big VALUES (?)');
    db.transaction(() => { for (let i = 0; i < 2000; i++) ins.run(Buffer.alloc(4000, i % 256)); })();
    db.exec('DELETE FROM big');
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.close();
    const source = fs.statSync(dbPath).size;
    const copy = await dbBackup.backup(dbPath, { reason: 'nightly', now: Date.UTC(2026, 10, 8) });
    assert.ok(source > 4 * 1024 * 1024, 'the source keeps its free pages');
    assert.ok(fs.statSync(copy).size < source / 10, `the copy (${fs.statSync(copy).size} B) is not the source's size (${source} B)`);
});

test('0489: a stale partial\'s -shm/-wal leftovers are removed with it; a recent one\'s are kept', () => {
    const { dbPath } = fixture();
    const dir = path.dirname(dbBackup.backupSync(dbPath, { reason: 'manual', now: Date.UTC(2026, 9, 1) }));
    const stale = ['content-2026-10-20T02-50-09Z-nightly.db.1-1c05c384.partial-shm', 'content-2026-10-20T02-50-09Z-nightly.db.1-1c05c384.partial-wal'];
    const live = 'content-2026-11-08T00-00-00Z-nightly.db.2-abcd1234.partial-shm';
    const old = (Date.now() - 7 * 60 * 60 * 1000) / 1000;
    for (const n of stale) { fs.writeFileSync(path.join(dir, n), ''); fs.utimesSync(path.join(dir, n), old, old); }
    fs.writeFileSync(path.join(dir, live), '');
    const removed = dbBackup.prune(dir);
    assert.deepEqual(removed.sort(), stale.sort());
    assert.ok(fs.existsSync(path.join(dir, live)));
});

test('#596: the server\'s own copy is checked in the worker, never on the thread that serves streams', async () => {
    const { dbPath } = fixture();
    const real = Database.prototype.pragma, here = [];
    Database.prototype.pragma = function (sql, ...rest) { here.push(sql); return real.call(this, sql, ...rest); };
    let copy;
    try { copy = await dbBackup.backup(dbPath, { reason: 'nightly', now: Date.UTC(2026, 10, 8) }); } finally { Database.prototype.pragma = real; }
    assert.equal(rowsIn(copy), 3);
    assert.deepEqual(here.filter(sql => /_check/.test(sql)), []);
});

test('#596: a copy that fails its check is refused and leaves nothing behind, made either way', async () => {
    const { dbPath } = fixture();
    const db = new Database(dbPath);
    // A row its table does not allow: the database opens and copies, and only the check sees it.
    db.exec('INSERT INTO t VALUES (NULL)');
    db.unsafeMode(true);
    db.pragma('writable_schema = ON');
    db.prepare(`UPDATE sqlite_master SET sql = 'CREATE TABLE t (n INTEGER NOT NULL)' WHERE name = 't'`).run();
    db.close();
    const failed = /the copy failed its integrity check \(NULL value in t\.n\)/;
    await assert.rejects(dbBackup.backup(dbPath, { reason: 'nightly' }), failed);
    assert.throws(() => dbBackup.backupSync(dbPath, { reason: 'manual' }), failed);
    assert.deepEqual(fs.readdirSync(path.join(path.dirname(dbPath), 'backups')), []);
});

test('#599: a nightly copy that never ends is shown as failed, and no other starts beside it', async (t) => {
    const { dbPath } = fixture();
    const real = dbBackup.steps.copy, now = Date.UTC(2026, 9, 20);
    let copies = 0, end;
    dbBackup.steps.copy = () => { copies++; return new Promise((resolve, reject) => { end = reject; }); };
    dbBackup._resetState();
    t.after(() => { dbBackup.steps.copy = real; dbBackup._resetState(); });
    const first = dbBackup.nightlyCheck(dbPath, { now });
    const within = dbBackup.nightlyCheck(dbPath, { now: now + 5 * 60e3 });
    assert.equal(dbBackup.status().lastFailure, null, 'five minutes is no failure');
    assert.equal(await dbBackup.nightlyCheck(dbPath, { now: now + 31 * 60e3 }), null);
    assert.equal(dbBackup.status().lastRun.ok, false);
    assert.equal(dbBackup.status().lastFailure.code, 'NOT_ENDED');
    await dbBackup.nightlyCheck(dbPath, { now: now + 3 * DAY });
    assert.equal(copies, 1);
    end(new Error('the disk answered after all'));
    assert.equal(await first, null);
    await within;
});
