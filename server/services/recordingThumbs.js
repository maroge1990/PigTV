/**
 * #378: thumbnail strips (sprite sheets) of a finished recording, for the Apple TV's scrubbing preview.
 *
 * One ffmpeg run per recording reads only its key frames (`-skip_frame nokey`) and tiles one 320x180 picture every
 * `intervalSec` (I) seconds into 10x10 JPEG sheets. Thumbnail k is the last key frame at or before k * I
 * (`fps=…:round=up:eof_action=pass:start_time=0`: a frame at t goes to the first slot at or after t, a later one in the
 * same slot replaces it, an empty slot repeats the one before; slots count from the file's time zero, so video that
 * starts after the audio does not move every picture a slot early, and a slot before the first key frame shows that
 * first key frame), up to the slot that holds the last key frame; `count` is the
 * pictures ffmpeg actually made (counted from showinfo's lines), so no blank cell is ever advertised. The interval is at
 * least 10 s and grows with the recording so it never has more than 600 (6 sheets), and the encoder stops at the sheets
 * the stored duration allows (`-frames:v`), however long the file really is. They live in appdata, never on the share:
 * data/recording-thumbs/rec-<id>/ with sheet-<gen>-001.jpg... and manifest.json, which records the run's generation id
 * (in every sheet's name and URL, so a URL always names one generation's bytes) and the source file's path and version
 * (shareFs version: identity, size, times, change time): once the file changes (prepared, compressed, replaced) the
 * sheets are stale and made again.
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
    maxAutoTries: 3,                // completion runs per recording per server run (failures retried)
    // The estimate for one 3200x1800 sheet at -q:v 6: an estimate, set above the worst measured (4.5 MB, pure noise in
    // every channel; broadcast pictures are far smaller), so the sheets the encoder may write (-frames:v) fit it.
    sheetMaxBytes: 5 * 1024 * 1024,
    watchEveryMs: 2 * 1000          // how often a run's partial folder is measured (a backstop to the reserve)
};
const DEFAULT_DEPS = {
    spawn: (cmd, args, opts) => childProcess.spawn(cmd, args, opts),
    // Which file and which version of it (identity, size, times, change time), bounded on the share: SHARE_UNRESPONSIVE.
    version: (p) => require('./recordingSegments').ioFor(p).version(p),
    rm: (dir) => fs.rmSync(dir, { recursive: true, force: true })
};
const deps = { ...DEFAULT_DEPS };
function _setRoot(dir) { rootOverride = dir || null; }
function _setClock(fn) { clock = fn || (() => Date.now()); }
function _setSpawn(fn) { deps.spawn = fn || DEFAULT_DEPS.spawn; }
function _setVersion(fn) { deps.version = fn || DEFAULT_DEPS.version; }
function _setRemover(fn) { deps.rm = fn || DEFAULT_DEPS.rm; }

/** Seconds between thumbnails: at least 10, and no more than 600 thumbnails (slots 0..floor(duration / I)). */
const intervalFor = (durationSec) => Math.max(MIN_INTERVAL_SEC, Math.ceil(durationSec / (MAX_THUMBS - 1)));
/** The most thumbnails of a run of `durationSec` at `intervalSec`: every slot up to the one holding the last frame. */
const thumbsFor = (durationSec, intervalSec) => Math.floor(durationSec / intervalSec) + 1;
/** The most sheets of that run: the encoder's limit (-frames:v) and the estimate's basis. */
const sheetsFor = (durationSec, intervalSec) => Math.ceil(thumbsFor(durationSec, intervalSec) / PER_SHEET);
const maxBytes = () => {
    const mb = Number(process.env.PIGTV_THUMBS_MAX_MB);
    return (Number.isFinite(mb) && mb > 0 ? mb : 2048) * 1024 * 1024;
};

function ffmpegArgs(input, outDir, intervalSec, gen, maxSheets) {
    // One filter graph for the whole run (-reinit_filter 0): a resolution, pixel format or aspect change mid-recording
    // (ads, a channel switch) would otherwise rebuild it, restarting the sampler at slot 0 and the tiles at an empty
    // sheet. The scaling comes first and takes any input size or format itself; pad is evaluated per frame, so a changed
    // aspect is fitted and centred again (once, it kept the first geometry and left the picture against one edge).
    // The fit takes the pixel aspect itself (reset_sar: anamorphic SD fills a 16:9 cell) straight into the cell, so no
    // frame larger than the cell is ever made, whatever aspect a file claims (65535:128 once asked for 368,634x576).
    // A pixel aspect outside 1/4..4 is taken as square: one so extreme would fit a side to 0 px (64:65535 at 1920x1080
    // gave 0x180), and pad would then end the run with no previews at all.
    // The fitted sides are worked out from the display aspect (dar: iw * sar / ih) and never below 2 px, so no coded size
    // either (32768x182 at SAR 4:1 fitted to 320x0) can end the run.
    return ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-skip_frame', 'nokey', '-threads', '2', '-reinit_filter', '0', '-i', input,
        '-an', '-sn', '-dn', '-filter_threads', '1',
        '-vf', `setsar=r='if(between(sar,0.25,4),sar,1)':max=1000,scale=w='max(2,trunc(min(${WIDTH},${HEIGHT}*dar)/2)*2)':h='max(2,trunc(min(${HEIGHT},${WIDTH}/dar)/2)*2)':reset_sar=1:eval=frame,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2:eval=frame,setsar=1,fps=fps=1/${intervalSec}:round=up:eof_action=pass:start_time=0,showinfo,tile=${COLUMNS}x${ROWS}`,
        '-threads', '1', '-frames:v', String(maxSheets), '-q:v', '6', '-f', 'image2', path.join(outDir, `sheet-${gen}-%03d.jpg`)];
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
 * Reads the source file's version through recordingSegments.ioFor (bounded on the share): a share that does not
 * answer - now, or in the run that just ended - rejects with SHARE_UNRESPONSIVE.
 */
async function status(rec) {
    if (!rec || rec.status !== 'completed' || !rec.file_path) return { state: 'unavailable' };
    const id = rec.id;
    if (pending.has(id)) return { state: 'preparing' };
    const manifest = readManifest(id);
    if (manifest && manifest.source.path === rec.file_path && manifest.source.version) {
        const now = await deps.version(rec.file_path);
        if (now && now === manifest.source.version) return { state: 'ready', manifest };
    }
    if (pending.has(id)) return { state: 'preparing' }; // started while the version was read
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
// Refused by admission (retryable: a 503 busy for the next ask, or dropped when automatic), or overtaken by a change
// of its source: never remembered as a failure.
const busy = (why = 'busy') => Object.assign(failure(why), { busy: true });

const jobs_ = new Map(); // id -> its queued or running job { id, settle, automatic }

/**
 * Start making recording `id`'s thumbnails (or join the run already queued or under way). Resolves when it has ended.
 * `automatic` (playback started it) is admitted only while nothing is captured or post-processed; an ask joining it makes
 * it an asked-for one. Admission is checked again when it leaves the queue and before each child it starts.
 */
function ensure(id, { automatic = false } = {}) {
    id = Number(id);
    if (pending.has(id)) {
        const job = jobs_.get(id);
        if (job && !automatic) job.automatic = false;
        return pending.get(id);
    }
    failedAt.delete(id);
    unanswered.delete(id);
    if (abandoned.size >= tuning.maxAbandoned) { const p = Promise.reject(busy()); p.catch(() => {}); return p; }
    let settle;
    const done = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    done.catch(() => {}); // a caller that does not wait never sees an unhandled rejection
    pending.set(id, done);
    const job = { id, settle, automatic };
    jobs_.set(id, job);
    queue.push(job);
    pump();
    return done;
}

function pump() {
    if (running !== null || queue.length === 0) return;
    if (abandoned.size >= tuning.maxAbandoned) {
        // Not queued forever behind children that may never end: refused, retryable (never remembered as a failure).
        for (const { id, settle } of queue.splice(0)) { pending.delete(id); jobs_.delete(id); settle.reject(busy()); }
        return;
    }
    const job = queue.shift();
    const { id, settle } = job;
    const why = refusal({ automatic: job.automatic });
    if (why) {
        // A capture (or, for an automatic one, post-processing) began while it waited: not started.
        pending.delete(id); jobs_.delete(id);
        settle.reject(busy(why));
        setImmediate(pump);
        return;
    }
    running = id;
    generate(id, job).then(
        (made) => { settle.resolve(made); },
        (err) => {
            if (err.code === 'SHARE_UNRESPONSIVE') unanswered.add(id);
            else if (!err.busy) failedAt.set(id, clock());
            console.warn(`[Thumbs] #${id}: could not make the preview pictures (${err.code || err.reason || 'error'})`);
            settle.reject(err);
        }
    ).finally(() => {
        jobs_.delete(id);
        pending.delete(id);
        running = null;
        try { sweepSync(); } catch (e) { /* next time */ }
        pump();
    });
}

/**
 * #378 (Mark): previews are made when a recording completes, never holding back playback. Called on every scheduler
 * tick (15 s). A recording a tick sees capturing (status `recording`) is remembered; once it has completed it is wanted,
 * and the tick queues at most one automatic run for a wanted recording that has no previews for its file yet, nothing
 * remembered as failed, and no post-processing of its own still to come (break detection, compression or preparation
 * pending or running: the run then reads the final file, not one about to be replaced). Recordings this server run did
 * not see capturing (made before this build, or finished across a restart) keep the first-play start: no backfill.
 * Nothing starts while any capture or post-processing runs (automatic admission); a refused or failed one stays wanted
 * and is tried on a later tick (a failure after its 10 minutes, at most `maxAutoTries` runs), so a completion during
 * post-processing gets its run once that ends. A file changed afterwards (a compression asked for later) is made
 * again once, on the next ask or play, by the version check. Never throws.
 */
const seenCapturing = new Set(); // ids a tick saw recording
const wanted = new Map();        // id -> automatic completion runs started for it
function processCompleted() {
    try {
        const db = require('../db/sqlite').getDb();
        for (const { id } of db.prepare(`SELECT id FROM recordings WHERE status = 'recording'`).all()) seenCapturing.add(id);
        for (const id of [...seenCapturing]) {
            const rec = recordingsDb.getById(id);
            if (!rec || rec.status !== 'recording') seenCapturing.delete(id);
            if (rec && rec.status === 'completed' && rec.file_path) wanted.set(id, 0);
        }
        if (wanted.size === 0 || running !== null || queue.length > 0 || refusal({ automatic: true })) return null;
        for (const [id, tries] of wanted) {
            const rec = db.prepare(`SELECT * FROM recordings WHERE id = ?`).get(id);
            if (!rec || rec.status !== 'completed' || !rec.file_path) { wanted.delete(id); continue; }
            // Made for this file already (a later change of it is caught by the version check when it is next asked for).
            const m = readManifest(id);
            if (m && m.source.path === rec.file_path) { wanted.delete(id); continue; }
            if (tries >= tuning.maxAutoTries) { wanted.delete(id); continue; }
            if (['pending', 'running'].includes(rec.ad_detect_status) || ['pending', 'running'].includes(rec.compress_status)
                || ['pending', 'preparing'].includes(rec.native_status)) continue;
            if (pending.has(id)) continue;
            const at = failedAt.get(id);
            if (at !== undefined && clock() - at < FAILED_MEMORY_MS) continue;
            wanted.set(id, tries + 1);
            ensure(id, { automatic: true });
            return id;
        }
    } catch (err) {
        console.warn(`[Thumbs] Could not look for finished recordings (${err.code || 'error'})`);
    }
    return null;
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
        status(now).then((s) => { if (s.state === 'idle' && !refusal({ automatic: true })) ensure(id, { automatic: true }); })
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
function runChild(cmd, args, { signal, timeoutMs, onStdout, onStderr, check, job }) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(failure('stopped'));
        // Admission once more, right before the child: a capture may have begun while the run read its source.
        const refused = job ? refusal({ automatic: job.automatic }) : null;
        if (refused) return reject(busy(refused));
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
async function probeDuration(file, signal, job) {
    let out = '';
    const code = await runChild(media.tools.ffprobePath, ['-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1', file], {
        signal, job, timeoutMs: tuning.probeTimeoutMs, onStdout: (d) => { if (out.length < 256) out += d; }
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
function generate(id, job = { automatic: false }) {
    return owners.write(id, async (signal) => {
        if (signal.aborted) return false;
        const rec = recordingsDb.getById(id);
        if (!rec || rec.status !== 'completed' || !rec.file_path) throw failure('not finished');
        const version = await deps.version(rec.file_path);
        if (!version) throw failure('file missing');
        let durationSec = Number(rec.duration_sec) > 0 ? Number(rec.duration_sec) : null;
        if (!durationSec) durationSec = await probeDuration(rec.file_path, signal, job);
        if (signal.aborted) return false;
        if (!(durationSec > 0)) throw failure('no duration');
        const intervalSec = intervalFor(durationSec);
        // Room for the most it can write, made before it starts.
        // The encoder stops at maxSheets (-frames:v), however long the file really is, so the reserve bounds its output.
        const maxSheets = sheetsFor(durationSec, intervalSec);
        const estimate = maxSheets * tuning.sheetMaxBytes;
        if (estimate > maxBytes()) throw failure('over budget');
        // Admission before any room is made: a capture begun while the source was read removes no cached previews.
        const refused = refusal({ automatic: job.automatic });
        if (refused) throw busy(refused);
        fs.mkdirSync(root(), { recursive: true });
        if (!enforceBudget({ reserve: estimate }).fits) throw failure('no room'); // a real budget failure (remembered)
        const gen = crypto.randomBytes(4).toString('hex');
        const partial = path.join(root(), `rec-${id}.partial-${gen}`);
        livePartials.add(partial);
        let stillOwned = false; // an abandoned child still writes into it
        try {
            fs.mkdirSync(partial);
            const timeoutMs = Math.max(tuning.minTimeoutMs, durationSec * tuning.timeoutPerSec);
            const pictures = pictureCounter();
            const code = await runChild(media.tools.ffmpegPath, ffmpegArgs(rec.file_path, partial, intervalSec, gen, maxSheets), {
                signal, job, timeoutMs, onStderr: pictures.feed, check: () => (dirBytes(partial) > estimate ? 'too big' : null)
            });
            if (code !== 0) throw failure(`ffmpeg exit ${code}`);
            if (signal.aborted || !owners.owned(id)) { removeDir(partial); return false; }
            const files = new Set(fs.readdirSync(partial));
            let made = 0;
            while (files.has(sheetName(gen, made))) made++;
            made = Math.min(made, maxSheets);
            const count = Math.min(pictures.count(), made * PER_SHEET);
            if (count === 0) throw failure('no pictures');
            const sheets = Math.ceil(count / PER_SHEET);
            for (let k = sheets; files.has(sheetName(gen, k)); k++) fs.rmSync(path.join(partial, sheetName(gen, k)), { force: true });
            const manifest = {
                version: 2, gen, source: { path: rec.file_path, version },
                intervalSec, width: WIDTH, height: HEIGHT, columns: COLUMNS, rows: ROWS, count, sheets
            };
            fs.writeFileSync(path.join(partial, 'manifest.json'), JSON.stringify(manifest));
            const bytes = dirBytes(partial);
            if (bytes > estimate) throw failure('too big');
            // The source as it is now: the same file (path and version) the pictures were made from, or not published.
            const nowVersion = await deps.version(rec.file_path);
            const nowRec = recordingsDb.getById(id);
            if (nowVersion !== version || !nowRec || nowRec.status !== 'completed' || nowRec.file_path !== rec.file_path) {
                throw busy('source changed'); // not remembered: the next ask makes them from the file as it is
            }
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
    seenCapturing.clear(); wanted.clear();
    for (const t of kicks.values()) clearTimeout(t);
    kicks.clear();
}

module.exports = {
    status, ensure, kick, processCompleted, refusal, touch, sheetPath, sweep, reconcile, remove, enforceBudget, intervalFor, thumbsFor, sheetsFor,
    ffmpegArgs, dirFor, root, tuning, _setRoot, _setClock, _setSpawn, _setVersion, _setRemover, _defaultVersion: DEFAULT_DEPS.version, _reset,
    WIDTH, HEIGHT, COLUMNS, ROWS, GEN
};
