/**
 * #378: thumbnail strips (sprite sheets) of a finished recording, for the Apple TV's scrubbing preview.
 *
 * One ffmpeg run per recording reads only its key frames (`-skip_frame nokey`) and tiles one 320x180 picture every
 * `intervalSec` seconds into 10x10 JPEG sheets: thumbnail k shows time k * intervalSec. The interval is at least 10 s and
 * grows with the recording so it never has more than about 600 (6 sheets). They live in appdata, never on the share:
 * data/recording-thumbs/rec-<id>/ with sheet-000.jpg... and manifest.json, which records the source file's path, size and
 * mtime: once the file changes (prepared, compressed) the sheets are stale and made again.
 *
 * Each run is a writer of its recording (recordingOwners.write): a deletion kills its ffmpeg and waits for it, and a run
 * whose recording is no longer owned publishes nothing. It writes into a partial folder of its own and swaps it in whole,
 * manifest last; what a crash leaves is swept at start and after every run. One run at a time across the server; a
 * second request for the same recording joins the first. Capture is not held back by it (key frames only, two threads).
 * The folders together are kept under PIGTV_THUMBS_MAX_MB (default 2048), least recently used removed first.
 *
 * Nothing here is ever returned to a client: no path, no ffmpeg text. Logs name the recording id only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { recordings: recordingsDb } = require('../db/recordingsDb');
const media = require('./recordingMedia');
const owners = require('./recordingOwners');

const WIDTH = 320;
const HEIGHT = 180;
const COLUMNS = 10;
const ROWS = 10;
const PER_SHEET = COLUMNS * ROWS;
const MAX_THUMBS = 600;
const MIN_INTERVAL_SEC = 10;
const FAILED_MEMORY_MS = 10 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 60 * 1000;
const SHEET = /^sheet-(\d{3})\.jpg$/;

let rootOverride = null;
function root() { return rootOverride || path.join(__dirname, '..', '..', 'data', 'recording-thumbs'); }
const dirFor = (id) => path.join(root(), `rec-${Number(id)}`);

// Test seams.
let clock = () => Date.now();
const tuning = { minTimeoutMs: 10 * 60 * 1000, timeoutPerSec: 0.25 * 1000 };
function _setRoot(dir) { rootOverride = dir || null; }
function _setClock(fn) { clock = fn || (() => Date.now()); }

/** Seconds between thumbnails: at least 10, and no more than ~600 thumbnails over the recording. */
const intervalFor = (durationSec) => Math.max(MIN_INTERVAL_SEC, Math.ceil(durationSec / MAX_THUMBS));
/** Thumbnails a run of `durationSec` with `sheets` sheets holds. */
const countFor = (durationSec, intervalSec, sheets) => Math.min(Math.ceil(durationSec / intervalSec), sheets * PER_SHEET);
const maxBytes = () => {
    const mb = Number(process.env.PIGTV_THUMBS_MAX_MB);
    return (Number.isFinite(mb) && mb > 0 ? mb : 2048) * 1024 * 1024;
};

function ffmpegArgs(input, outDir, intervalSec) {
    return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-skip_frame', 'nokey', '-threads', '2', '-i', input,
        '-an', '-sn', '-dn',
        '-vf', `fps=1/${intervalSec},scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=${COLUMNS}x${ROWS}`,
        '-q:v', '6', '-f', 'image2', path.join(outDir, 'sheet-%03d.jpg')];
}

const pending = new Map(); // id -> promise of its run (queued or running)
const queue = [];          // ids waiting, in order
let running = null;        // the id being made
const failedAt = new Map(); // id -> when its last run failed
const livePartials = new Set();
const lastTouch = new Map();

function readManifest(id) {
    try {
        const m = JSON.parse(fs.readFileSync(path.join(dirFor(id), 'manifest.json'), 'utf8'));
        return m && m.version === 1 && m.source ? m : null;
    } catch (e) { return null; }
}

/**
 * Where recording `rec`'s thumbnails are: { state: 'unavailable' | 'ready' | 'preparing' | 'failed' | 'idle', manifest? }.
 * Reads the source file's size and mtime through recordingSegments.ioFor (bounded on the share): a share that does not
 * answer rejects with SHARE_UNRESPONSIVE.
 */
async function status(rec) {
    if (!rec || rec.status !== 'completed' || !rec.file_path) return { state: 'unavailable' };
    const id = rec.id;
    if (pending.has(id)) return { state: 'preparing' };
    const manifest = readManifest(id);
    if (manifest && manifest.source.path === rec.file_path) {
        const now = await require('./recordingSegments').ioFor(rec.file_path).stat(rec.file_path);
        if (now && now.size === manifest.source.size && now.mtimeMs === manifest.source.mtimeMs) return { state: 'ready', manifest };
    }
    if (pending.has(id)) return { state: 'preparing' }; // started while the stat was out
    const at = failedAt.get(id);
    if (at !== undefined) {
        if (clock() - at < FAILED_MEMORY_MS) return { state: 'failed' };
        failedAt.delete(id);
    }
    return { state: 'idle' };
}

/** Start making recording `id`'s thumbnails (or join the run already queued or under way). Resolves when it has ended. */
function ensure(id) {
    id = Number(id);
    if (pending.has(id)) return pending.get(id);
    failedAt.delete(id);
    let settle;
    const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    done.catch(() => {}); // a caller that does not wait never sees an unhandled rejection
    pending.set(id, done);
    queue.push({ id, settle });
    pump();
    return done;
}

function pump() {
    if (running !== null || queue.length === 0) return;
    const { id, settle } = queue.shift();
    running = id;
    generate(id).then(
        (made) => { settle.resolve(made); },
        (err) => {
            failedAt.set(id, clock());
            console.warn(`[Thumbs] #${id}: could not make the preview pictures (${err.code || err.reason || 'error'})`);
            settle.reject(err);
        }
    ).finally(() => {
        pending.delete(id);
        running = null;
        try { sweepSync(); } catch (e) { /* next time */ }
        pump();
    });
}

/** Status first: start a run only when there is nothing to show and nothing failed lately. Never throws (fire and forget). */
function kick(rec) {
    status(rec).then((s) => { if (s.state === 'idle') ensure(rec.id); })
        .catch((err) => console.warn(`[Thumbs] #${rec && rec.id}: could not check the preview pictures (${err.code || 'error'})`));
}

const failure = (reason) => Object.assign(new Error(reason), { reason });
function removeDir(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* swept later */ } }

function runFfmpeg(args, { signal, timeoutMs }) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(failure('stopped'));
        let proc;
        try { proc = spawn(media.tools.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] }); } catch (e) { return reject(failure('spawn')); }
        proc.stderr.on('data', () => {}); // drained, never kept: its text names the file
        let why = null;
        const kill = (reason) => { why = why || reason; try { proc.kill('SIGKILL'); } catch (e) { /* gone */ } };
        const onAbort = () => kill('stopped');
        signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => kill('timeout'), timeoutMs);
        timer.unref?.();
        let errored = false;
        proc.on('error', () => { errored = true; });
        proc.on('close', (code) => {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            if (why) return reject(failure(why));
            if (errored) return reject(failure('spawn'));
            if (code !== 0) return reject(failure(`ffmpeg exit ${code}`));
            resolve();
        });
    });
}

/** One run for recording `id`: true when sheets were published, false when the recording went meanwhile. */
function generate(id) {
    return owners.write(id, async (signal) => {
        if (signal.aborted) return false;
        const rec = recordingsDb.getById(id);
        if (!rec || rec.status !== 'completed' || !rec.file_path) throw failure('not finished');
        const source = await require('./recordingSegments').ioFor(rec.file_path).stat(rec.file_path);
        if (!source) throw failure('file missing');
        let durationSec = Number(rec.duration_sec) > 0 ? Number(rec.duration_sec) : null;
        if (!durationSec) durationSec = await media.probeDuration(rec.file_path, { signal });
        if (signal.aborted) return false;
        if (!(durationSec > 0)) throw failure('no duration');
        const intervalSec = intervalFor(durationSec);
        fs.mkdirSync(root(), { recursive: true });
        const partial = path.join(root(), `rec-${id}.partial-${crypto.randomBytes(4).toString('hex')}`);
        livePartials.add(partial);
        try {
            fs.mkdirSync(partial);
            const timeoutMs = Math.max(tuning.minTimeoutMs, durationSec * tuning.timeoutPerSec);
            await runFfmpeg(ffmpegArgs(rec.file_path, partial, intervalSec), { signal, timeoutMs });
            if (signal.aborted || !owners.owned(id)) { removeDir(partial); return false; }
            const sheets = fs.readdirSync(partial).filter(n => SHEET.test(n)).length;
            if (sheets === 0) throw failure('no pictures');
            const manifest = {
                version: 1, source: { path: rec.file_path, size: source.size, mtimeMs: source.mtimeMs },
                intervalSec, width: WIDTH, height: HEIGHT, columns: COLUMNS, rows: ROWS,
                count: countFor(durationSec, intervalSec, sheets), sheets
            };
            fs.writeFileSync(path.join(partial, 'manifest.json'), JSON.stringify(manifest));
            // Nothing awaited from the ownership check to the swap: a deletion cannot fall in between.
            if (signal.aborted || !owners.owned(id)) { removeDir(partial); return false; }
            const final = dirFor(id);
            fs.rmSync(final, { recursive: true, force: true });
            fs.renameSync(partial, final);
            lastTouch.set(id, clock());
        } catch (err) {
            removeDir(partial);
            if (signal.aborted) return false; // stopped by a deletion: not a failure
            throw err;
        } finally {
            livePartials.delete(partial);
        }
        try { enforceBudget(id); } catch (e) { /* next run */ }
        console.log(`[Thumbs] #${id}: preview pictures made (one every ${intervalSec} s)`);
        return true;
    });
}

function dirBytes(dir) {
    let total = 0;
    for (const name of fs.readdirSync(dir)) {
        try { total += fs.statSync(path.join(dir, name)).size; } catch (e) { /* gone */ }
    }
    return total;
}

/** Keep every rec-* folder together under the budget: least recently used (manifest mtime) first, never `keepId`'s. */
function enforceBudget(keepId) {
    let names;
    try { names = fs.readdirSync(root()); } catch (e) { return 0; }
    const dirs = [];
    for (const name of names) {
        const m = /^rec-(\d+)$/.exec(name);
        if (!m) continue;
        const dir = path.join(root(), name);
        let used = 0;
        try { used = fs.statSync(path.join(dir, 'manifest.json')).mtimeMs; } catch (e) { /* no manifest: oldest */ }
        dirs.push({ id: Number(m[1]), dir, used, bytes: dirBytes(dir) });
    }
    let total = dirs.reduce((s, d) => s + d.bytes, 0);
    const limit = maxBytes();
    let removed = 0;
    for (const d of dirs.sort((a, b) => a.used - b.used)) {
        if (total <= limit) break;
        if (d.id === Number(keepId)) continue;
        removeDir(d.dir);
        total -= d.bytes;
        removed++;
    }
    if (removed) console.log(`[Thumbs] Removed the preview pictures of ${removed} recording(s) least recently played, to stay under PIGTV_THUMBS_MAX_MB`);
    return removed;
}

/** The manifest was read for playing: its mtime is the folder's last use, at most once an hour. */
function touch(id) {
    const now = clock();
    const last = lastTouch.get(id);
    if (last !== undefined && now - last < TOUCH_EVERY_MS) return;
    lastTouch.set(id, now);
    const t = new Date(now);
    try { fs.utimesSync(path.join(dirFor(id), 'manifest.json'), t, t); } catch (e) { /* gone */ }
}

/** The path of sheet `n` when status is ready and the sheet exists, else null. */
function sheetPath(id, manifest, n) {
    if (!manifest || !Number.isInteger(n) || n < 0 || n >= manifest.sheets) return null;
    const file = path.join(dirFor(id), `sheet-${String(n + 1).padStart(3, '0')}.jpg`);
    return fs.existsSync(file) ? file : null;
}

/** Partials no run is writing, and the folders of recordings that are gone or not completed. Sync, appdata only. */
function sweepSync() {
    let names;
    try { names = fs.readdirSync(root()); } catch (e) { return 0; }
    let removed = 0;
    for (const name of names) {
        const dir = path.join(root(), name);
        if (/^rec-\d+\.partial-/.test(name)) {
            if (livePartials.has(dir)) continue;
            removeDir(dir); removed++;
            continue;
        }
        const m = /^rec-(\d+)$/.exec(name);
        if (!m) continue;
        const id = Number(m[1]);
        if (pending.has(id)) continue;
        let rec = null;
        try { rec = recordingsDb.getById(id); } catch (e) { continue; } // database closed: leave it
        if (!rec || rec.status !== 'completed') { removeDir(dir); removed++; lastTouch.delete(id); }
    }
    if (removed) console.log(`[Thumbs] Swept ${removed} preview folder(s) left over`);
    return removed;
}
function sweep() { try { return sweepSync(); } catch (e) { return 0; } }

/** Recording `id` is being deleted (after its writers have stopped): its thumbnails go. Never throws. */
function remove(id) {
    try { removeDir(dirFor(id)); lastTouch.delete(Number(id)); failedAt.delete(Number(id)); } catch (e) { /* swept later */ }
}

function _reset() { failedAt.clear(); lastTouch.clear(); }

module.exports = {
    status, ensure, kick, touch, sheetPath, sweep, remove, enforceBudget, intervalFor, countFor, ffmpegArgs, dirFor, root,
    tuning, _setRoot, _setClock, _reset, WIDTH, HEIGHT, COLUMNS, ROWS
};
