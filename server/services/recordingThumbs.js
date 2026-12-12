/**
 * #378: thumbnail strips (sprite sheets) of a finished recording, for the Apple TV's scrubbing preview.
 *
 * One ffmpeg run per recording reads only its key frames (`-skip_frame nokey`) and tiles one 320x180 picture every
 * `intervalSec` seconds into 10x10 JPEG sheets. Thumbnail k is the last key frame at or before k * intervalSec, for every
 * k whose time is before the clip's last frame (`fps=…:round=down:eof_action=pass`); `count` is the pictures ffmpeg
 * actually made (counted from showinfo's lines), so no blank cell is ever advertised. The interval is at least 10 s and
 * grows with the recording so it never has more than about 600 (6 sheets). They live in appdata, never on the share:
 * data/recording-thumbs/rec-<id>/ with sheet-<gen>-001.jpg... and manifest.json, which records the run's generation id
 * (in every sheet's name and URL, so a URL always names one generation's bytes) and the source file's path, size and
 * mtime: once the file changes (prepared, compressed) the sheets are stale and made again.
 *
 * Each run is a writer of its recording (recordingOwners.write): a deletion kills its ffmpeg, and a run whose recording
 * is no longer owned publishes nothing. It writes into a partial folder of its own and swaps it in whole, manifest last;
 * what a crash leaves is swept at start and after every run. One run at a time across the server; a second request for
 * the same recording joins the first. ffprobe and ffmpeg both have deadlines; a child that has not ended
 * `killGraceMs` after SIGKILL (a read stuck on the share) is abandoned: the queue goes on, its partial folder stays
 * reserved until it really ends (then removed, never published), and while `maxAbandoned` such children live no new
 * run starts (the route answers 503). Admission: never while a capture runs; the run playback starts waits
 * `autoDelayMs` and is skipped while a capture or post-processing runs (the next ask starts it). The folders together
 * stay under PIGTV_THUMBS_MAX_MB (default 2048): room for a run's estimate is made before it starts (least recently used
 * removed first), its output may not outgrow the estimate, and a result that cannot fit is not published.
 *
 * Nothing here is ever returned to a client: no path, no ffmpeg text. Logs name the recording id only.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { recordings: recordingsDb } = require('../db/recordingsDb');
const media = require('./recordingMedia');
const owners = require('./recordingOwners');
const jobs = require('./recordingJobs');

const WIDTH = 320;
const HEIGHT = 180;
const COLUMNS = 10;
const ROWS = 10;
const PER_SHEET = COLUMNS * ROWS;
const MAX_THUMBS = 600;
const MIN_INTERVAL_SEC = 10;
const FAILED_MEMORY_MS = 10 * 60 * 1000;
const TOUCH_EVERY_MS = 60 * 60 * 1000;
const GEN = /^[0-9a-f]{8}$/;

let rootOverride = null;
function root() { return rootOverride || path.join(__dirname, '..', '..', 'data', 'recording-thumbs'); }
const dirFor = (id) => path.join(root(), `rec-${Number(id)}`);

// Test seams.
let clock = () => Date.now();
const tuning = {
    minTimeoutMs: 10 * 60 * 1000, timeoutPerSec: 0.25 * 1000, // ffmpeg: max(10 min, a quarter of the duration)
    probeTimeoutMs: 60 * 1000,      // ffprobe (only when the recording has no duration)
    killGraceMs: 5 * 1000,          // after SIGKILL, before a child is abandoned
    maxAbandoned: 2,                // abandoned children alive at once before new runs are refused
    autoDelayMs: 60 * 1000,         // after playback, before the run it starts
    sheetMaxBytes: 3 * 1024 * 1024, // a conservative ceiling for one 3200x1800 sheet (the estimate)
    watchEveryMs: 2 * 1000          // how often a run's partial folder is measured
};
const DEFAULT_DEPS = {
    spawn: (cmd, args, opts) => childProcess.spawn(cmd, args, opts),
    stat: (p) => require('./recordingSegments').ioFor(p).stat(p), // bounded on the share: SHARE_UNRESPONSIVE
    rm: (dir) => fs.rmSync(dir, { recursive: true, force: true })
};
const deps = { ...DEFAULT_DEPS };
function _setRoot(dir) { rootOverride = dir || null; }
function _setClock(fn) { clock = fn || (() => Date.now()); }
function _setSpawn(fn) { deps.spawn = fn || DEFAULT_DEPS.spawn; }
function _setStat(fn) { deps.stat = fn || DEFAULT_DEPS.stat; }
function _setRemover(fn) { deps.rm = fn || DEFAULT_DEPS.rm; }

/** Seconds between thumbnails: at least 10, and no more than ~600 thumbnails over the recording. */
const intervalFor = (durationSec) => Math.max(MIN_INTERVAL_SEC, Math.ceil(durationSec / MAX_THUMBS));
/** The most sheets a run of `durationSec` at `intervalSec` can make (the estimate's basis). */
const sheetsFor = (durationSec, intervalSec) => Math.max(1, Math.ceil(Math.ceil(durationSec / intervalSec) / PER_SHEET));
const maxBytes = () => {
    const mb = Number(process.env.PIGTV_THUMBS_MAX_MB);
    return (Number.isFinite(mb) && mb > 0 ? mb : 2048) * 1024 * 1024;
};

function ffmpegArgs(input, outDir, intervalSec, gen) {
    return ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-skip_frame', 'nokey', '-threads', '2', '-i', input,
        '-an', '-sn', '-dn', '-filter_threads', '1',
        '-vf', `fps=fps=1/${intervalSec}:round=down:eof_action=pass,showinfo,scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=${COLUMNS}x${ROWS}`,
        '-threads', '1', '-q:v', '6', '-f', 'image2', path.join(outDir, `sheet-${gen}-%03d.jpg`)];
}
const sheetName = (gen, k) => `sheet-${gen}-${String(k + 1).padStart(3, '0')}.jpg`;

const pending = new Map();      // id -> promise of its run (queued or running)
const queue = [];               // runs waiting, in order
let running = null;             // the id being made
const failedAt = new Map();     // id -> when its last run failed
const unanswered = new Set();   // ids whose last run met a share that did not answer: one 503, then tried again
const livePartials = new Set(); // partial folders a run (or an abandoned child) still owns
const abandoned = new Set();    // children that outlived SIGKILL's grace and have not ended yet
const kicks = new Map();        // id -> timer of a playback-started run
const lastTouch = new Map();

function readManifest(id) {
    try {
        const m = JSON.parse(fs.readFileSync(path.join(dirFor(id), 'manifest.json'), 'utf8'));
        return m && m.version === 2 && GEN.test(m.gen) && m.source ? m : null;
    } catch (e) { return null; }
}
const notResponding = () => Object.assign(new Error('the recordings folder is not responding'), { code: 'SHARE_UNRESPONSIVE' });

/**
 * Where recording `rec`'s thumbnails are: { state: 'unavailable' | 'ready' | 'preparing' | 'failed' | 'idle', manifest? }.
 * Reads the source file's size and mtime through recordingSegments.ioFor (bounded on the share): a share that does not
 * answer - now, or in the run that just ended - rejects with SHARE_UNRESPONSIVE.
 */
async function status(rec) {
    if (!rec || rec.status !== 'completed' || !rec.file_path) return { state: 'unavailable' };
    const id = rec.id;
    if (pending.has(id)) return { state: 'preparing' };
    const manifest = readManifest(id);
    if (manifest && manifest.source.path === rec.file_path) {
        const now = await deps.stat(rec.file_path);
        if (now && now.size === manifest.source.size && now.mtimeMs === manifest.source.mtimeMs) return { state: 'ready', manifest };
    }
    if (pending.has(id)) return { state: 'preparing' }; // started while the stat was out
    if (unanswered.delete(id)) throw notResponding();   // once: the next ask tries again
    const at = failedAt.get(id);
    if (at !== undefined) {
        if (clock() - at < FAILED_MEMORY_MS) return { state: 'failed' };
        failedAt.delete(id);
    }
    return { state: 'idle' };
}

/**
 * Why a new run may not start now, or null. `automatic` (started by playback): not while a capture or any
 * post-processing (preparation, compression, break detection) runs. Asked for: not while a capture runs. Neither while
 * `maxAbandoned` stopped children are still alive.
 */
function refusal({ automatic = false } = {}) {
    if (abandoned.size >= tuning.maxAbandoned) return 'stuck';
    if (jobs.capturing() > 0) return 'capturing';
    if (automatic && (jobs.preparing != null || jobs.compressing != null || jobs.detecting != null)) return 'post-processing';
    return null;
}

const failure = (reason) => Object.assign(new Error(reason), { reason });
const busy = () => Object.assign(failure('busy'), { busy: true });

/** Start making recording `id`'s thumbnails (or join the run already queued or under way). Resolves when it has ended. */
function ensure(id) {
    id = Number(id);
    if (pending.has(id)) return pending.get(id);
    failedAt.delete(id);
    unanswered.delete(id);
    if (abandoned.size >= tuning.maxAbandoned) { const p = Promise.reject(busy()); p.catch(() => {}); return p; }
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
    if (abandoned.size >= tuning.maxAbandoned) {
        // Not queued forever behind children that may never end: refused, retryable (never remembered as a failure).
        for (const { id, settle } of queue.splice(0)) { pending.delete(id); settle.reject(busy()); }
        return;
    }
    const { id, settle } = queue.shift();
    running = id;
    generate(id).then(
        (made) => { settle.resolve(made); },
        (err) => {
            if (err.code === 'SHARE_UNRESPONSIVE') unanswered.add(id);
            else if (!err.busy) failedAt.set(id, clock());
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

/**
 * Playback was resolved: start a run `autoDelayMs` later (the first pictures of playback are not contended), unless a
 * capture or post-processing is running then (the next ask for the manifest starts it). Never throws.
 */
function kick(rec) {
    if (!rec || rec.status !== 'completed') return;
    const id = Number(rec.id);
    if (kicks.has(id) || pending.has(id)) return;
    const timer = setTimeout(() => {
        kicks.delete(id);
        if (refusal({ automatic: true })) return;
        let now;
        try { now = recordingsDb.getById(id); } catch (e) { return; }
        status(now).then((s) => { if (s.state === 'idle' && !refusal({ automatic: true })) ensure(id); })
            .catch((err) => console.warn(`[Thumbs] #${id}: could not check the preview pictures (${err.code || 'error'})`));
    }, tuning.autoDelayMs);
    timer.unref?.();
    kicks.set(id, timer);
}

/** Remove `dir`; true only when it is gone. */
function removeDir(dir) {
    try { deps.rm(dir); } catch (e) { /* counted as not removed */ }
    try { return !fs.existsSync(dir); } catch (e) { return false; }
}

/**
 * Run ffprobe or ffmpeg with a deadline. Resolves with its exit code; rejects with failure(why) when stopped (`signal`),
 * past `timeoutMs`, or when `check()` names a reason. A child still alive `killGraceMs` after SIGKILL rejects with
 * { abandoned: true, exited }: the caller keeps what the child writes into until `exited` resolves.
 */
function runChild(cmd, args, { signal, timeoutMs, onStdout, onStderr, check }) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(failure('stopped'));
        let proc;
        try { proc = deps.spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(failure('spawn')); }
        // Drained; only what the caller counts is kept: ffmpeg's text names the file.
        proc.stdout?.on('data', (d) => { if (onStdout) onStdout(d); });
        proc.stderr?.on('data', (d) => { if (onStderr) onStderr(d); });
        let why = null, settled = false, gone = false, errored = false, grace = null, watch = null;
        let markExited;
        const exited = new Promise((r) => { markExited = r; });
        const finish = (fn) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer); clearTimeout(grace); clearInterval(watch);
            signal.removeEventListener('abort', onAbort);
            fn();
        };
        const onGone = (code) => {
            if (gone) return;
            gone = true;
            if (abandoned.delete(proc)) setImmediate(pump);
            markExited();
            finish(() => {
                if (why) return reject(failure(why));
                if (errored) return reject(failure('spawn'));
                resolve(code);
            });
        };
        const kill = (reason) => {
            if (why) return;
            why = reason;
            try { proc.kill('SIGKILL'); } catch (e) { /* gone */ }
            grace = setTimeout(() => {
                if (gone) return;
                abandoned.add(proc);
                console.warn(`[Thumbs] A preview run did not end ${Math.round(tuning.killGraceMs / 1000)} s after it was stopped (${why}); it is left to end (${abandoned.size} such)`);
                finish(() => reject(Object.assign(failure(why), { abandoned: true, exited })));
            }, tuning.killGraceMs);
            grace.unref?.();
        };
        const onAbort = () => kill('stopped');
        signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => kill('timeout'), timeoutMs);
        timer.unref?.();
        if (check) {
            watch = setInterval(() => { const r = check(); if (r) kill(r); }, tuning.watchEveryMs);
            watch.unref?.();
        }
        proc.on('error', () => { errored = true; if (!proc.pid) onGone(null); });
        proc.on('close', (code) => onGone(code));
    });
}

/** The duration of `file` in seconds (ffprobe, with a deadline), or null. */
async function probeDuration(file, signal) {
    let out = '';
    const code = await runChild(media.tools.ffprobePath, ['-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', file], {
        signal, timeoutMs: tuning.probeTimeoutMs, onStdout: (d) => { if (out.length < 256) out += d; }
    });
    const v = parseFloat(out.trim());
    return code === 0 && Number.isFinite(v) ? v : null;
}

/** Counts showinfo's lines in ffmpeg's stderr (one per picture that reached the tiles); keeps no text. */
function pictureCounter() {
    let count = 0, rest = '';
    return {
        feed: (chunk) => {
            const lines = (rest + chunk).split('\n');
            rest = lines.pop().slice(-4096);
            for (const line of lines) if (/\[Parsed_showinfo_\d+ @ [^\]]*\]\s+n:\s*\d+\s/.test(line)) count++;
        },
        count: () => count
    };
}

/** One run for recording `id`: true when sheets were published, false when the recording went meanwhile. */
function generate(id) {
    return owners.write(id, async (signal) => {
        if (signal.aborted) return false;
        const rec = recordingsDb.getById(id);
        if (!rec || rec.status !== 'completed' || !rec.file_path) throw failure('not finished');
        const source = await deps.stat(rec.file_path);
        if (!source) throw failure('file missing');
        let durationSec = Number(rec.duration_sec) > 0 ? Number(rec.duration_sec) : null;
        if (!durationSec) durationSec = await probeDuration(rec.file_path, signal);
        if (signal.aborted) return false;
        if (!(durationSec > 0)) throw failure('no duration');
        const intervalSec = intervalFor(durationSec);
        // Room for the most it can write, made before it starts.
        const estimate = sheetsFor(durationSec, intervalSec) * tuning.sheetMaxBytes;
        if (estimate > maxBytes()) throw failure('over budget');
        fs.mkdirSync(root(), { recursive: true });
        if (!enforceBudget({ reserve: estimate }).fits) throw failure('no room');
        const gen = crypto.randomBytes(4).toString('hex');
        const partial = path.join(root(), `rec-${id}.partial-${gen}`);
        livePartials.add(partial);
        let stillOwned = false; // an abandoned child still writes into it
        try {
            fs.mkdirSync(partial);
            const timeoutMs = Math.max(tuning.minTimeoutMs, durationSec * tuning.timeoutPerSec);
            const pictures = pictureCounter();
            const code = await runChild(media.tools.ffmpegPath, ffmpegArgs(rec.file_path, partial, intervalSec, gen), {
                signal, timeoutMs, onStderr: pictures.feed, check: () => (dirBytes(partial) > estimate ? 'too big' : null)
            });
            if (code !== 0) throw failure(`ffmpeg exit ${code}`);
            if (signal.aborted || !owners.owned(id)) { removeDir(partial); return false; }
            const files = new Set(fs.readdirSync(partial));
            let made = 0;
            while (files.has(sheetName(gen, made))) made++;
            const count = Math.min(pictures.count(), made * PER_SHEET);
            if (count === 0) throw failure('no pictures');
            const sheets = Math.ceil(count / PER_SHEET);
            for (let k = sheets; k < made; k++) fs.rmSync(path.join(partial, sheetName(gen, k)), { force: true });
            const manifest = {
                version: 2, gen, source: { path: rec.file_path, size: source.size, mtimeMs: source.mtimeMs },
                intervalSec, width: WIDTH, height: HEIGHT, columns: COLUMNS, rows: ROWS, count, sheets
            };
            fs.writeFileSync(path.join(partial, 'manifest.json'), JSON.stringify(manifest));
            const bytes = dirBytes(partial);
            if (bytes > estimate) throw failure('too big');
            // Nothing awaited from the ownership check to the swap: a deletion cannot fall in between.
            if (signal.aborted || !owners.owned(id)) { removeDir(partial); return false; }
            // Its own earlier folder is replaced, so it is not counted; anything else may make room. No room: not published.
            if (!enforceBudget({ reserve: bytes, ignoreId: id, skip: partial }).fits) throw failure('over budget');
            const final = dirFor(id);
            fs.rmSync(final, { recursive: true, force: true });
            fs.renameSync(partial, final);
            lastTouch.set(id, clock());
        } catch (err) {
            if (err.abandoned) {
                stillOwned = true;
                err.exited.then(() => { removeDir(partial); livePartials.delete(partial); });
            } else removeDir(partial);
            if (signal.aborted) return false; // stopped by a deletion: not a failure
            throw err;
        } finally {
            if (!stillOwned) livePartials.delete(partial);
        }
        console.log(`[Thumbs] #${id}: preview pictures made (one every ${intervalSec} s)`);
        return true;
    });
}

function dirBytes(dir) {
    let total = 0, names;
    try { names = fs.readdirSync(dir); } catch (e) { return 0; }
    for (const name of names) {
        try { total += fs.statSync(path.join(dir, name)).size; } catch (e) { /* gone */ }
    }
    return total;
}

/**
 * Keep every folder together (with `reserve` more bytes to come) under the budget: finished folders least recently
 * used (manifest mtime) first. Partial folders count but are never removed here; `skip` (a partial) and `ignoreId`'s
 * folder (about to be replaced) are not counted. `keepId`'s folder stays only while it fits with `reserve`. Only a
 * removal that took counts as room made. Returns { removed, fits }.
 */
function enforceBudget({ keepId = null, reserve = 0, ignoreId = null, skip = null } = {}) {
    const limit = maxBytes();
    let names;
    try { names = fs.readdirSync(root()); } catch (e) { return { removed: 0, fits: reserve <= limit }; }
    const dirs = [];
    let total = 0;
    for (const name of names) {
        const dir = path.join(root(), name);
        if (dir === skip) continue;
        if (/^rec-\d+\.partial-/.test(name)) { total += dirBytes(dir); continue; }
        const m = /^rec-(\d+)$/.exec(name);
        if (!m || Number(m[1]) === Number(ignoreId)) continue;
        let used = 0;
        try { used = fs.statSync(path.join(dir, 'manifest.json')).mtimeMs; } catch (e) { /* no manifest: oldest */ }
        const bytes = dirBytes(dir);
        dirs.push({ id: Number(m[1]), dir, used, bytes });
        total += bytes;
    }
    const keep = dirs.find(d => keepId !== null && d.id === Number(keepId));
    const keepFits = Boolean(keep) && keep.bytes + reserve <= limit;
    let removed = 0, failed = 0;
    for (const d of dirs.sort((a, b) => a.used - b.used)) {
        if (total + reserve <= limit) break;
        if (keepFits && d === keep) continue;
        if (removeDir(d.dir)) { total -= d.bytes; removed++; lastTouch.delete(d.id); } else failed++;
    }
    if (removed) console.log(`[Thumbs] Removed the preview pictures of ${removed} recording(s) least recently played, to stay under PIGTV_THUMBS_MAX_MB`);
    if (failed) console.warn(`[Thumbs] Could not remove ${failed} preview folder(s) to stay under PIGTV_THUMBS_MAX_MB`);
    return { removed, fits: total + reserve <= limit };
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

/** The path sheet `n` of generation `gen` has when that is the ready manifest's generation, else null (not checked on disk). */
function sheetPath(id, manifest, gen, n) {
    if (!manifest || manifest.gen !== gen || !Number.isInteger(n) || n < 0 || n >= manifest.sheets) return null;
    return path.join(dirFor(id), sheetName(gen, n));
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
            if (removeDir(dir)) removed++;
            continue;
        }
        const m = /^rec-(\d+)$/.exec(name);
        if (!m) continue;
        const id = Number(m[1]);
        if (pending.has(id)) continue;
        let rec = null;
        try { rec = recordingsDb.getById(id); } catch (e) { continue; } // database closed: leave it
        if (!rec || rec.status !== 'completed') { if (removeDir(dir)) removed++; lastTouch.delete(id); }
    }
    if (removed) console.log(`[Thumbs] Swept ${removed} preview folder(s) left over`);
    return removed;
}
function sweep() { try { return sweepSync(); } catch (e) { return 0; } }

/** At start: what a crash left, then the folders brought down to the budget (a lowered PIGTV_THUMBS_MAX_MB too). */
function reconcile() {
    sweep();
    try { enforceBudget(); } catch (e) { /* next run */ }
}

/** Recording `id` is being deleted (after its writers have stopped): its thumbnails go. Never throws. */
function remove(id) {
    try {
        id = Number(id);
        removeDir(dirFor(id)); lastTouch.delete(id); failedAt.delete(id); unanswered.delete(id);
        const t = kicks.get(id);
        if (t) { clearTimeout(t); kicks.delete(id); }
    } catch (e) { /* swept later */ }
}

function _reset() {
    failedAt.clear(); lastTouch.clear(); unanswered.clear();
    for (const t of kicks.values()) clearTimeout(t);
    kicks.clear();
}

module.exports = {
    status, ensure, kick, refusal, touch, sheetPath, sweep, reconcile, remove, enforceBudget, intervalFor, sheetsFor,
    ffmpegArgs, dirFor, root, tuning, _setRoot, _setClock, _setSpawn, _setStat, _setRemover, _reset,
    WIDTH, HEIGHT, COLUMNS, ROWS, GEN
};
