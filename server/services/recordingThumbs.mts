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
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import childProcess from 'node:child_process';
import { recordings as recordingsDb } from '../db/recordingsDb.mts';
import * as media from './recordingMedia.mts';
import * as owners from './recordingOwners.mts';
import { jobs } from './recordingJobs.mts';
import appRoot from '../appRoot.js';
import * as shareFs from './shareFs.mts';
import * as recordingSegments from './recordingSegments.mts';
import * as shareFsWorker from './shareFsWorker.mts';
import * as sqlite from '../db/sqlite.mts';
import * as dbModule from '../db.mts';
import type { ShareError } from './shareFs.mts';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { RecordingRow } from '../db/recordingsDb.mts';

/** A run's error: `busy` is refused or overtaken (retryable), `abandoned` a child that outlived its kill, until `exited`. */
interface ThumbError extends Error { code?: string; reason?: string; busy?: boolean; abandoned?: boolean; exited?: Promise<void>; admitted?: boolean }
type Spawn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;
/** A queued or running run. `completion`: queued by processCompleted, never asked for. */
interface Job { id: number; settle: { resolve: (made: boolean) => void; reject: (err: unknown) => void }; automatic: boolean; completion: boolean; admitted?: boolean }
interface VersionOptions { job?: Job | null; protect?: boolean }
interface ThumbDeps {
    spawn: Spawn; statSpawn: Spawn; rm(dir: string): Promise<void>;
    version(p: string, signal?: AbortSignal | null, opts?: VersionOptions): Promise<string | null>;
}
export interface Manifest { version: number; gen: string; source: { path: string; version: string }; intervalSec: number; width: number; height: number;
    columns: number; rows: number; count: number; sheets: number }
type ThumbStatus = { state: 'unavailable' | 'preparing' | 'failed' | 'idle' } | { state: 'ready'; manifest: Manifest };
interface ChildOptions {
    signal: AbortSignal; timeoutMs: number; onStdout?: (d: Buffer) => void; onStderr?: (d: Buffer) => void; check?: () => Promise<string | null>;
    job?: Job | null; spawn?: Spawn; onExit?: (() => void) | null; sourceCheck?: boolean;
}
interface BudgetOptions { keepId?: number | null; reserve?: number; ignoreId?: number | null; skip?: string | null; gate?: (() => string | null) | null }

const { RECORDING_THUMBS_DIR } = appRoot;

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

let rootOverride: string | null = null;
function root(): string { return rootOverride || RECORDING_THUMBS_DIR; }
const dirFor = (id: number | string): string => path.join(root(), `rec-${Number(id)}`);

// Test seams.
let clock = () => Date.now();
const tuning = {
    minTimeoutMs: 10 * 60 * 1000, timeoutPerSec: 0.25 * 1000, // ffmpeg: max(10 min, a quarter of the duration)
    probeTimeoutMs: 60 * 1000,      // ffprobe (only when the recording has no duration)
    killGraceMs: 5 * 1000,          // after SIGKILL, before a child is abandoned
    maxAbandoned: 2,                // abandoned children alive at once before new runs are refused
    autoDelayMs: 60 * 1000,         // after playback, before the run it starts
    maxAutoTries: 3,                // admitted completion runs per recording per server run (failures retried)
    statTimeoutMs: 5 * 1000,        // a source check (its own child) before the share counts as not answering
    shareRetryMs: 60 * 1000,        // a completion run the share did not answer for waits this long before it is tried again
    autoScanMax: 8,                 // wanted recordings looked at per tick
    dueSoonMs: 5 * 60 * 1000,       // no completion run when a schedule is due to start within this
    settleMs: 60 * 1000,            // a completion run starts no sooner after the recording ended
    quietMs: 10 * 60 * 1000,        // nor sooner after the last playback request (of any recording)
    yieldEveryMs: 250,              // how often a completion run's child checks it may go on (a capture, a schedule due)
    maxStatChildren: 4,             // source-check children alive at once (running or abandoned); more: 503 busy
    // The estimate for one 3200x1800 sheet at -q:v 6: an estimate, set above the worst measured (4.5 MB, pure noise in
    // every channel; broadcast pictures are far smaller), so the sheets the encoder may write (-frames:v) fit it.
    sheetMaxBytes: 5 * 1024 * 1024,
    watchEveryMs: 2 * 1000          // how often a run's partial folder is measured (a backstop to the reserve)
};
const DEFAULT_DEPS: ThumbDeps = {
    spawn: (cmd, args, opts) => childProcess.spawn(cmd, args, opts),
    // Which file and which version of it (identity, size, times, change time), bounded on the share: SHARE_UNRESPONSIVE.
    version: (p, signal, opts) => sourceVersion(p, signal, opts),
    statSpawn: (cmd, args, opts) => childProcess.spawn(cmd, args, opts),
    rm: (dir) => fs.promises.rm(dir, { recursive: true, force: true })
};
const deps: ThumbDeps = { ...DEFAULT_DEPS };
const fsp = fs.promises;
const lazyRequire = createRequire(import.meta.url);
const WORKER = lazyRequire.resolve('./shareFsWorker.mts');
// The worker's own calls, in a child of this run's: `protect` first when asked (a finished recording made read-only, as
// the first byte-range request does, so that request does not change the change time afterwards), then the version as
// JSON on stdout; an error's code on stderr.
const VERSION_SCRIPT = "const w=require(process.argv[1]);const fs=require('fs');const f=process.argv[2];const no=(c,x)=>{process.stderr.write(String(c).slice(0,40));process.exit(x)};if(process.argv[3]==='protect'){try{w.run('protect',f)}catch(e){}let st;try{st=fs.statSync(f,{bigint:true})}catch(e){no('NOT_PROTECTED',4)}if(st.mode&0o222n)no('NOT_PROTECTED',4);process.stdout.write(JSON.stringify(w.versionOfStat(st)));process.exit(0)}let v;try{v=w.run('version',f)}catch(e){no(e&&e.code||'error',3)}process.stdout.write(JSON.stringify(v===undefined?null:v))";
const statBusy = () => Object.assign(new Error('too many source checks'), { code: 'THUMBS_BUSY', busy: true, reason: 'busy' });
// The file could not be made read-only: a snapshot now would be made stale by the first byte-range request's protect.
// Retryable (not remembered, no try spent); the next attempt tries again.
const notProtected = () => Object.assign(new Error('source not read-only'), { code: 'NOT_PROTECTED', busy: true, reason: 'not protected' });
const statAlive: Map<string, number> = new Map();          // file -> its source-check children not yet exited
let statChildren = 0;                 // source-check children not yet exited (running or abandoned)
const versionsInFlight: Map<string, Promise<string | null>> = new Map();   // file -> the check every request for it waits on
/**
 * The source file's version (shareFs's: identity, size, times, change time), or null when nothing is there. On the share
 * it is read by a child of its own (the share worker's calls, with `statTimeoutMs` and SIGKILL), never by the shared
 * share helper that playback's calls (protect, version) wait on: a read stuck on the share can neither block nor kill
 * that helper. A slot is taken before each child and given back when it exits: no more than `maxStatChildren` alive,
 * abandoned ones included (more is a 503 busy); requests for the same file without a run of their own share one child.
 * A child that does not answer is SHARE_UNRESPONSIVE. `protect`: make the file read-only first (a run's snapshot: what
 * the first byte-range request would do, so it does not make the pictures look stale). In appdata it is read here.
 */
async function sourceVersion(file: string, signal: AbortSignal | null = null, { job = null, protect = false }: VersionOptions = {}): Promise<string | null> {
    if (recordingSegments.ioFor(file) === shareFs.local) {
        if (!protect) return shareFs.local.version(file);
        // As on the share: the version of the very stat that shows the write bits clear.
        await shareFs.local.protect(file).catch(() => false);
        // Codex fix check: a stat that cannot confirm a read-only source (missing for a moment, EACCES) is retryable, as an
        // unsuccessful protect is, never a remembered failure.
        let st;
        try { st = await fsp.stat(file, { bigint: true }); } catch { throw notProtected(); }
        if (st.mode & 0o222n) throw notProtected();
        return shareFsWorker.versionOfStat(st);
    }
    const joined = !(signal || job || protect) && versionsInFlight.get(file);
    if (joined) return joined;
    // A child for this file that has not exited (a stalled one past its deadline too): no second one for it.
    if (statAlive.get(file)! > 0) throw statBusy();
    if (signal || job || protect) return statChild(file, signal, job, protect);
    const check = statChild(file, null, null, false).finally(() => { versionsInFlight.delete(file); });
    versionsInFlight.set(file, check);
    return check;
}
async function statChild(file: string, signal: AbortSignal | null, job: Job | null, protect: boolean): Promise<string | null> {
    if (statChildren >= tuning.maxStatChildren) throw statBusy();
    statChildren++; // reserved before the child; given back when it has exited (or was never started)
    statAlive.set(file, (statAlive.get(file) || 0) + 1);
    let out = '', err = '';
    let code: number | null;
    try {
        code = await runChild(process.execPath, ['-e', VERSION_SCRIPT, WORKER, file, protect ? 'protect' : ''], {
            signal: signal || new AbortController().signal, timeoutMs: tuning.statTimeoutMs, spawn: deps.statSpawn, job,
            sourceCheck: true,
            onExit: () => {
                statChildren--;
                const left = (statAlive.get(file) || 1) - 1;
                if (left > 0) statAlive.set(file, left); else statAlive.delete(file);
            },
            onStdout: (d) => { if (out.length < 4096) out += d; }, onStderr: (d) => { if (err.length < 64) err += d; }
        });
    } catch (e) {
        if ((e as ThumbError).reason === 'stopped' || (e as ThumbError).busy) throw e;
        throw notResponding(); // no answer in time (or no child): the share is not answering
    }
    // Only an errno-style code is kept (never the child's text, which can name the file).
    if (code !== 0 && err.trim() === 'NOT_PROTECTED') throw notProtected();
    if (code !== 0) throw Object.assign(new Error('source check failed'), { code: /^[A-Z][A-Z0-9_]{1,39}$/.test(err.trim()) ? err.trim() : 'error' });
    try { return JSON.parse(out); } catch (e) { throw Object.assign(new Error('source check failed'), { code: 'error' }); }
}
function _setRoot(dir: string | null): void { rootOverride = dir || null; }
function _setClock(fn: (() => number) | null): void { clock = fn || (() => Date.now()); }
function _setSpawn(fn: Spawn | null): void { deps.spawn = fn || DEFAULT_DEPS.spawn; }
function _setVersion(fn: ThumbDeps['version'] | null): void { deps.version = fn || DEFAULT_DEPS.version; }
function _setStatSpawn(fn: Spawn | null): void { deps.statSpawn = fn || DEFAULT_DEPS.statSpawn; }
function _setRemover(fn: ThumbDeps['rm'] | null): void { deps.rm = fn || DEFAULT_DEPS.rm; }

/** Seconds between thumbnails: at least 10, and no more than 600 thumbnails (slots 0..floor(duration / I)). */
const intervalFor = (durationSec: number): number => Math.max(MIN_INTERVAL_SEC, Math.ceil(durationSec / (MAX_THUMBS - 1)));
/** The most thumbnails of a run of `durationSec` at `intervalSec`: every slot up to the one holding the last frame. */
const thumbsFor = (durationSec: number, intervalSec: number): number => Math.floor(durationSec / intervalSec) + 1;
/** The most sheets of that run: the encoder's limit (-frames:v) and the estimate's basis. */
const sheetsFor = (durationSec: number, intervalSec: number): number => Math.ceil(thumbsFor(durationSec, intervalSec) / PER_SHEET);
const maxBytes = () => {
    const mb = Number(process.env.PIGTV_THUMBS_MAX_MB);
    return (Number.isFinite(mb) && mb > 0 ? mb : 2048) * 1024 * 1024;
};

function ffmpegArgs(input: string, outDir: string, intervalSec: number, gen: string, maxSheets: number): string[] {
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
const sheetName = (gen: string, k: number): string => `sheet-${gen}-${String(k + 1).padStart(3, '0')}.jpg`;

const pending: Map<number, Promise<boolean>> = new Map();      // id -> promise of its run (queued or running)
const queue: Job[] = [];               // runs waiting, in order
let running: number | null = null;             // the id being made
const failedAt: Map<number, number> = new Map();     // id -> when its last run failed
const unanswered: Set<number> = new Set();   // ids whose last run met a share that did not answer: one 503, then tried again
const livePartials: Set<string> = new Set(); // partial folders a run (or an abandoned child) still owns
const abandoned: Set<ChildProcess> = new Set();    // children that outlived SIGKILL's grace and have not ended yet
const kicks: Map<number, NodeJS.Timeout> = new Map();        // id -> timer of a playback-started run
const lastTouch: Map<number, number> = new Map();

async function readManifest(id: number): Promise<Manifest | null> {
    try {
        const m = JSON.parse(await fsp.readFile(path.join(dirFor(id), 'manifest.json'), 'utf8'));
        return m && m.version === 2 && GEN.test(m.gen) && m.source ? m : null;
    } catch (e) { return null; }
}
const notResponding = () => Object.assign(new Error('the recordings folder is not responding'), { code: 'SHARE_UNRESPONSIVE' });

/**
 * Where recording `rec`'s thumbnails are: { state: 'unavailable' | 'ready' | 'preparing' | 'failed' | 'idle', manifest? }.
 * Reads the source file's version (sourceVersion: on the share a child of its own, bounded): a share that does not
 * answer - now, or in the run that just ended - rejects with SHARE_UNRESPONSIVE.
 */
async function status(rec: RecordingRow | null | undefined): Promise<ThumbStatus> {
    if (!rec || rec.status !== 'completed' || !rec.file_path) return { state: 'unavailable' };
    const id = rec.id;
    if (pending.has(id)) return { state: 'preparing' };
    const manifest = await readManifest(id);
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
    // Its source check still alive (stalled past its deadline): a run could not start, so busy rather than idle.
    if (statAlive.get(rec.file_path)! > 0) throw statBusy();
    return { state: 'idle' };
}

/**
 * Why a new run may not start now, or null. `automatic` (started by playback): not while a capture or any
 * post-processing (preparation, compression, break detection) runs. Asked for: not while a capture runs. Neither while
 * `maxAbandoned` stopped children are still alive.
 */
function refusal({ automatic = false }: { automatic?: boolean } = {}): string | null {
    if (abandoned.size >= tuning.maxAbandoned) return 'stuck';
    if (jobs.capturing() > 0) return 'capturing';
    if (automatic && (jobs.preparing != null || jobs.compressing != null || jobs.detecting != null)) return 'post-processing';
    return null;
}

const failure = (reason: string): ThumbError => Object.assign(new Error(reason), { reason });
// Refused by admission (retryable: a 503 busy for the next ask, or dropped when automatic), or overtaken by a change
// of its source: never remembered as a failure.
const busy = (why = 'busy'): ThumbError => Object.assign(failure(why), { busy: true });

const jobs_: Map<number, Job> = new Map(); // id -> its queued or running job { id, settle, automatic, completion }

/**
 * #378 (Codex round 2): a completion run (queued by processCompleted, never asked for) gives way to everything in the
 * foreground. Why it may not start or go on now, or null: automatic admission, then a playback request of any recording
 * within `quietMs`, a recording in progress (between its captures too), or a schedule due within `dueSoonMs`. Checked
 * when it is queued, when it leaves the queue, after each await and before each child, and every `yieldEveryMs` while
 * a child runs (which is then killed: not a failure, no try spent, still wanted).
 */
let lastForeground = -Infinity;
const yielders: Set<() => void> = new Set(); // kill functions of the children of completion runs
function completionRefusal(): string | null {
    const why = refusal({ automatic: true });
    if (why) return why;
    if (clock() - lastForeground < tuning.quietMs) return 'playing';
    try {
        const db = sqlite.getDb();
        if (db.prepare(`SELECT 1 FROM recordings WHERE status = 'recording' LIMIT 1`).get()) return 'recording';
        const now = Date.now();
        if (db.prepare(`SELECT 1 FROM scheduled_recordings WHERE status IN ('scheduled', 'waiting')
            AND program_start - COALESCE(pre_buffer_min, 0) * 60000 <= ? AND program_end + COALESCE(post_buffer_min, 0) * 60000 >= ?
            LIMIT 1`).get(now + tuning.dueSoonMs, now)) return 'due';
    } catch (e) { return 'unknown'; }
    return null;
}
const jobRefusal = (job: Job): string | null => (job.completion ? completionRefusal() : refusal({ automatic: job.automatic }));
/** Playback of a recording was asked for (playback, watch, media bytes, segments): a completion run stops at once. */
function foreground(): void {
    lastForeground = clock();
    for (const stop of [...yielders]) { try { stop(); } catch (e) { /* gone */ } }
}

/**
 * Start making recording `id`'s thumbnails (or join the run already queued or under way). Resolves when it has ended.
 * `automatic` (playback started it) is admitted only while nothing is captured or post-processed; an ask joining it makes
 * it an asked-for one. Admission is checked again when it leaves the queue and before each child it starts.
 */
function ensure(id: number, { automatic = false, completion = false }: { automatic?: boolean; completion?: boolean } = {}): Promise<boolean> {
    id = Number(id);
    if (pending.has(id)) {
        const job = jobs_.get(id);
        if (job && !automatic) { job.automatic = false; job.completion = false; } // asked for: today's rules
        return pending.get(id)!;
    }
    failedAt.delete(id);
    unanswered.delete(id);
    if (abandoned.size >= tuning.maxAbandoned) { const p = Promise.reject<boolean>(busy()); p.catch(() => {}); return p; }
    let settle: Job['settle'] | undefined;
    const done = new Promise<boolean>((resolve, reject) => { settle = { resolve, reject }; });
    done.catch(() => {}); // a caller that does not wait never sees an unhandled rejection
    pending.set(id, done);
    const job: Job = { id, settle: settle!, automatic, completion: automatic && completion };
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
    const job = queue.shift()!;
    const { id, settle } = job;
    const why = jobRefusal(job);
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
            if (err.reason === 'yield') console.log(`[Thumbs] #${id}: preview run stopped to give way to playback or a recording`);
            else console.warn(`[Thumbs] #${id}: could not make the preview pictures (${err.code || err.reason || 'error'})`);
            err.admitted = Boolean(job.admitted);
            settle.reject(err);
        }
    ).finally(() => {
        jobs_.delete(id);
        pending.delete(id);
        running = null;
        sweep().finally(pump);
    });
}

/**
 * #378 (Mark): previews are made when a recording completes, never holding back playback. Called (not awaited) on
 * every scheduler tick (15 s). A recording a tick sees capturing (status `recording`) is remembered; once it has
 * completed it is wanted (in memory; after a restart the first-play start covers it). A tick looks at no more than
 * `autoScanMax` wanted recordings (each looked at goes to the back), skips on its row alone one whose own work is still
 * ahead (ownWorkAhead), reads a manifest only then, and queues at most one automatic run. Recordings this server run did
 * not see capturing (made before this build, or finished across a restart) keep the first-play start: no backfill.
 * A refusal (admission) spends nothing; a share that does not answer is tried again `shareRetryMs` later; only a run
 * past every admission check that fails counts toward `maxAutoTries` (each after its 10 minutes). A file changed
 * afterwards (a compression asked for later) is made again once, on the next ask or play, by the version check.
 * Never throws.
 */
const seenCapturing: Set<number> = new Set(); // ids a tick saw recording
const wanted: Map<number, { tries: number; notBefore: number; unconfirmed?: number }> = new Map();        // id -> { tries: admitted runs, notBefore: ms }
/** Post-processing of its own still to come for `rec`, so a run now would read a file about to be replaced or moved. */
function ownWorkAhead(rec: RecordingRow, { detectionOn, prepareOn }: { detectionOn: boolean; prepareOn: boolean }): boolean {
    if (rec.segment_state === 'moving' || rec.segment_state === 'finishing') return true; // not in its final place yet
    if (rec.ad_detect_status === 'running' || jobs.detecting === rec.id) return true;
    // Pending only counts when the queue will run it: detection is off by default, and a segmented completion marks
    // every recording pending (a manual run that is running is admission's to wait for).
    if (rec.ad_detect_status === 'pending' && detectionOn) return true;
    if (['pending', 'running'].includes(rec.compress_status!)) return true;
    if (rec.native_status === 'preparing' || jobs.preparing === rec.id) return true;
    if (rec.native_status === 'pending' && prepareOn) return true;
    return false;
}
let scanning = false;
async function processCompleted(): Promise<number | null> {
    if (scanning) return null;
    scanning = true;
    try {
        const db = sqlite.getDb();
        for (const { id } of db.prepare(`SELECT id FROM recordings WHERE status = 'recording'`).all() as { id: number }[]) seenCapturing.add(id);
        if (seenCapturing.size > 0) {
            const ids = [...seenCapturing];
            const rows = db.prepare(`SELECT id, status, file_path FROM recordings WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Pick<RecordingRow, 'id' | 'status' | 'file_path'>[];
            const byId = new Map(rows.map(r => [r.id, r]));
            for (const id of ids) {
                const r = byId.get(id);
                if (r && r.status === 'recording') continue;
                seenCapturing.delete(id);
                if (r && r.status === 'completed' && r.file_path && !wanted.has(id)) wanted.set(id, { tries: 0, notBefore: 0 });
            }
        }
        if (wanted.size === 0 || running !== null || queue.length > 0 || completionRefusal()) return null;
        const settings = await dbModule.settings.get();
        const ctx = { detectionOn: settings?.adDetectionEnabled === true, prepareOn: media.isPrepareQueueOn() };
        const now = clock();
        let looked = 0;
        for (const [id, w] of [...wanted]) {
            if (looked++ >= tuning.autoScanMax) break;
            // Looked at last next time, so one that keeps waiting does not hide the others.
            wanted.delete(id); wanted.set(id, w);
            if (pending.has(id) || now < w.notBefore) continue;
            const rec = db.prepare(`SELECT * FROM recordings WHERE id = ?`).get(id) as RecordingRow | undefined;
            if (!rec || rec.status !== 'completed' || !rec.file_path || w.tries >= tuning.maxAutoTries) { wanted.delete(id); continue; }
            if (ownWorkAhead(rec, ctx)) continue;
            // A minute after it ended: the post-processing queues (same tick) claim it first, and a recording that
            // carries on (a failover, a restart of its capture) is not taken for finished.
            if (Number(rec.ended_at) > 0 && Date.now() - Number(rec.ended_at) < tuning.settleMs) continue;
            const at = failedAt.get(id);
            if (at !== undefined && now - at < FAILED_MEMORY_MS) continue;
            // Made for this file already (a later change of it is caught by the version check when it is next asked for).
            const m = await readManifest(id);
            if (m && m.source.path === rec.file_path) { wanted.delete(id); continue; }
            if (running !== null || queue.length > 0 || pending.has(id) || completionRefusal()) return null; // after the awaits
            ensure(id, { automatic: true, completion: true }).then(() => { wanted.delete(id); }, (err) => {
                const cur = wanted.get(id);
                if (!cur) return;
                if (err.code === 'SHARE_UNRESPONSIVE') cur.notBefore = clock() + tuning.shareRetryMs;
                else if (err.code === 'NOT_PROTECTED') {
                    // Codex fix check of ab69db8d: a source that stays unconfirmable (missing, EACCES) backs off, a minute
                    // doubling to ten, so it cannot take every tick's run from healthy recordings; no try is spent.
                    cur.unconfirmed = (cur.unconfirmed || 0) + 1;
                    cur.notBefore = clock() + Math.min(FAILED_MEMORY_MS, tuning.shareRetryMs * 2 ** (cur.unconfirmed - 1));
                } else if (err.admitted && !err.busy) cur.tries++;
                // refused (busy) or stopped: still wanted, unchanged
            });
            return id;
        }
    } catch (err) {
        console.warn(`[Thumbs] Could not look for finished recordings (${(err as ShareError).code || 'error'})`);
    } finally {
        scanning = false;
    }
    return null;
}

/**
 * Playback was resolved: start a run `autoDelayMs` later (the first pictures of playback are not contended), unless a
 * capture or post-processing is running then (the next ask for the manifest starts it). Never throws.
 */
function kick(rec: RecordingRow | null | undefined): void {
    if (!rec || rec.status !== 'completed') return;
    const id = Number(rec.id);
    if (kicks.has(id) || pending.has(id)) return;
    const timer = setTimeout(() => {
        kicks.delete(id);
        if (refusal({ automatic: true })) return;
        let now;
        try { now = recordingsDb.getById(id); } catch (e) { return; }
        status(now).then((s) => { if (s.state === 'idle' && !refusal({ automatic: true })) ensure(id, { automatic: true }); })
            .catch((err: ShareError) => console.warn(`[Thumbs] #${id}: could not check the preview pictures (${err.code || 'error'})`));
    }, tuning.autoDelayMs);
    timer.unref?.();
    kicks.set(id, timer);
}

/** Remove `dir`; true only when it is gone. */
async function removeDir(dir: string): Promise<boolean> {
    try { await deps.rm(dir); } catch (e) { /* counted as not removed */ }
    try { await fsp.access(dir); return false; } catch (e) { return (e as ShareError).code === 'ENOENT'; }
}

/**
 * Run ffprobe or ffmpeg with a deadline. Resolves with its exit code; rejects with failure(why) when stopped (`signal`),
 * past `timeoutMs`, or when `check()` names a reason. A child still alive `killGraceMs` after SIGKILL rejects with
 * { abandoned: true, exited }: the caller keeps what the child writes into until `exited` resolves.
 */
function runChild(cmd: string, args: string[], { signal, timeoutMs, onStdout, onStderr, check, job, spawn = deps.spawn, onExit = null, sourceCheck = false }: ChildOptions): Promise<number | null> {
    return new Promise((resolve, reject) => {
        const none = (err: Error): void => { if (onExit) onExit(); reject(err); }; // no child was started
        if (signal.aborted) return none(failure('stopped'));
        // Admission once more, right before the child: a capture may have begun while the run read its source.
        const refused = job ? jobRefusal(job) : null;
        if (refused) return none(busy(refused));
        let proc: ChildProcess;
        try { proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return none(failure('spawn')); }
        // Drained; only what the caller counts is kept: ffmpeg's text names the file.
        proc.stdout?.on('data', (d) => { if (onStdout) onStdout(d); });
        proc.stderr?.on('data', (d) => { if (onStderr) onStderr(d); });
        let why: string | null = null, settled = false, gone = false, errored = false, grace: NodeJS.Timeout | null = null, watch: NodeJS.Timeout | null = null, yieldWatch: NodeJS.Timeout | null = null;
        // Stopped to give way (a completion run): retryable, never a failure.
        const stopped = (reason: string): ThumbError => (reason === 'yield' ? busy('yield') : failure(reason));
        let markExited: () => void;
        const exited = new Promise<void>((r) => { markExited = r; });
        const finish = (fn: () => void): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer); clearTimeout(grace!); clearInterval(watch!); clearInterval(yieldWatch!);
            yielders.delete(yieldNow);
            signal.removeEventListener('abort', onAbort);
            fn();
        };
        const onGone = (code: number | null): void => {
            if (gone) return;
            gone = true;
            if (abandoned.delete(proc)) setImmediate(pump);
            if (onExit) onExit();
            markExited();
            finish(() => {
                if (why) return reject(stopped(why));
                if (errored) return reject(failure('spawn'));
                resolve(code);
            });
        };
        const kill = (reason: string): void => {
            if (why) return;
            why = reason;
            try { proc.kill('SIGKILL'); } catch (e) { /* gone */ }
            grace = setTimeout(() => {
                if (gone) return;
                if (!sourceCheck) abandoned.add(proc); // a source check counts under its own limits (statAlive, maxStatChildren)
                console.warn(`[Thumbs] A preview run did not end ${Math.round(tuning.killGraceMs / 1000)} s after it was stopped (${why}); it is left to end (${abandoned.size} such)`);
                finish(() => reject(Object.assign(stopped(why!), { abandoned: true, exited })));
            }, tuning.killGraceMs);
            grace.unref?.();
        };
        const onAbort = () => kill('stopped');
        signal.addEventListener('abort', onAbort, { once: true });
        const timer = setTimeout(() => kill('timeout'), timeoutMs);
        timer.unref?.();
        if (check) {
            let checking = false;
            watch = setInterval(() => {
                if (checking) return;
                checking = true;
                Promise.resolve().then(check).then((r) => { if (r) kill(r); }, () => {}).finally(() => { checking = false; });
            }, tuning.watchEveryMs);
            watch.unref?.();
        }
        // A completion run's child gives way at once to playback (foreground) and within yieldEveryMs to a capture or a
        // schedule due; the foreground never waits for it (SIGKILL only).
        function yieldNow() { if (job && job.completion) kill('yield'); }
        if (job) {
            yielders.add(yieldNow);
            yieldWatch = setInterval(() => { if (job.completion && completionRefusal()) kill('yield'); }, tuning.yieldEveryMs);
            yieldWatch.unref?.();
        }
        proc.on('error', () => { errored = true; if (!proc.pid) onGone(null); });
        proc.on('close', (code) => onGone(code));
    });
}

/** The duration of `file` in seconds (ffprobe, with a deadline), or null. */
async function probeDuration(file: string, signal: AbortSignal, job: Job): Promise<number | null> {
    let out = '';
    const code: number | null = await runChild(media.tools.ffprobePath, ['-v', 'error', '-show_entries', 'format=duration',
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
        feed: (chunk: Buffer | string): void => {
            const lines = (rest + chunk).split('\n');
            rest = lines.pop()!.slice(-4096);
            for (const line of lines) if (/\[Parsed_showinfo_\d+ @ [^\]]*\]\s+n:\s*\d+\s/.test(line)) count++;
        },
        count: () => count
    };
}

/** One run for recording `id`: true when sheets were published, false when the recording went meanwhile. */
function generate(id: number, job: Job = { automatic: false } as Job): Promise<boolean> {
    return owners.write(id, async (signal) => {
        if (signal.aborted) return false;
        const rec: RecordingRow | undefined | null = recordingsDb.getById(id);
        if (!rec || rec.status !== 'completed' || !rec.file_path) throw failure('not finished');
        // A completion run's checks give way as its children do; an asked-for run's are not admission's (as before).
        const checkAs = job.completion ? job : null;
        // A completion run's admission after each await from here to the swap: refused, it publishes and evicts nothing.
        const gate = () => (job.completion ? completionRefusal() : null);
        const admitted = () => { const why = gate(); if (why) throw busy(why); };
        const version = await deps.version(rec.file_path, signal, { job: checkAs, protect: true });
        if (signal.aborted) return false;
        if (!version) throw failure('file missing');
        let durationSec = Number(rec.duration_sec) > 0 ? Number(rec.duration_sec) : null;
        if (!durationSec) durationSec = await probeDuration(rec.file_path, signal, job);
        if (signal.aborted) return false;
        if (!(durationSec! > 0)) throw failure('no duration');
        const intervalSec = intervalFor(durationSec!);
        // Room for the most it can write, made before it starts.
        // The encoder stops at maxSheets (-frames:v), however long the file really is, so the reserve bounds its output.
        const maxSheets = sheetsFor(durationSec!, intervalSec);
        const estimate = maxSheets * tuning.sheetMaxBytes;
        if (estimate > maxBytes()) throw failure('over budget');
        // Admission before any room is made: a capture begun while the source was read removes no cached previews.
        const refused = jobRefusal(job);
        if (refused) throw busy(refused);
        await fsp.mkdir(root(), { recursive: true });
        const room = await enforceBudget({ reserve: estimate, gate });
        if (room.refused) throw busy(room.refused);
        admitted(); // a pass that lost admission is not a budget failure
        if (!room.fits) throw failure('no room'); // a real budget failure (remembered)
        if (signal.aborted) return false;
        admitted();
        const gen = crypto.randomBytes(4).toString('hex');
        const partial = path.join(root(), `rec-${id}.partial-${gen}`);
        livePartials.add(partial);
        let stillOwned = false; // an abandoned child still writes into it
        try {
            await fsp.mkdir(partial);
            const timeoutMs = Math.max(tuning.minTimeoutMs, durationSec! * tuning.timeoutPerSec);
            const pictures = pictureCounter();
            job.admitted = true; // past every admission check: this run counts toward a completion's tries
            const code: number | null = await runChild(media.tools.ffmpegPath, ffmpegArgs(rec.file_path, partial, intervalSec, gen, maxSheets), {
                signal, job, timeoutMs, onStderr: pictures.feed, check: async () => ((await dirBytes(partial)) > estimate ? 'too big' : null)
            });
            if (code !== 0) throw failure(`ffmpeg exit ${code}`);
            if (signal.aborted || !owners.owned(id)) { await removeDir(partial); return false; }
            const files = new Set(await fsp.readdir(partial));
            let made = 0;
            while (files.has(sheetName(gen, made))) made++;
            made = Math.min(made, maxSheets);
            const count = Math.min(pictures.count(), made * PER_SHEET);
            if (count === 0) throw failure('no pictures');
            const sheets = Math.ceil(count / PER_SHEET);
            for (let k = sheets; files.has(sheetName(gen, k)); k++) await fsp.rm(path.join(partial, sheetName(gen, k)), { force: true });
            const manifest = {
                version: 2, gen, source: { path: rec.file_path, version },
                intervalSec, width: WIDTH, height: HEIGHT, columns: COLUMNS, rows: ROWS, count, sheets
            };
            await fsp.writeFile(path.join(partial, 'manifest.json'), JSON.stringify(manifest));
            const bytes = await dirBytes(partial);
            if (bytes > estimate) throw failure('too big');
            // The source as it is now: the same file (path and version) the pictures were made from, or not published.
            const nowVersion = await deps.version(rec.file_path, signal, { job: checkAs });
            const nowRec = recordingsDb.getById(id);
            if (nowVersion !== version || !nowRec || nowRec.status !== 'completed' || nowRec.file_path !== rec.file_path) {
                throw busy('source changed'); // not remembered: the next ask makes them from the file as it is
            }
            admitted();
            // Its own earlier folder is replaced, so it is not counted; anything else may make room. No room: not published.
            const fit = await enforceBudget({ reserve: bytes, ignoreId: id, skip: partial, gate });
            if (fit.refused) throw busy(fit.refused);
            admitted(); // a pass that lost admission is not a budget failure
            if (!fit.fits) throw failure('over budget');
            admitted();
            // The source and its row once more, after the budget pass: a file replaced meanwhile is not published.
            const lastVersion = await deps.version(rec.file_path, signal, { job: checkAs });
            const lastRec = recordingsDb.getById(id);
            if (lastVersion !== version || !lastRec || lastRec.status !== 'completed' || lastRec.file_path !== rec.file_path) {
                throw busy('source changed');
            }
            // Nothing awaited from here to the swap: a deletion (or playback) cannot fall in between.
            admitted();
            if (signal.aborted || !owners.owned(id)) { await removeDir(partial); return false; }
            const final = dirFor(id);
            // The folder it replaces is moved aside (a partial's name: swept if a crash leaves it) and removed after.
            const replaced = `${partial}-old`;
            let moved = false;
            try { fs.renameSync(final, replaced); moved = true; } catch (e) { /* none before */ }
            fs.renameSync(partial, final);
            if (moved) removeDir(replaced);
            lastTouch.set(id, clock());
        } catch (err) {
            if ((err as ThumbError).abandoned) {
                stillOwned = true;
                (err as ThumbError).exited!.then(() => removeDir(partial)).finally(() => { livePartials.delete(partial); });
            } else await removeDir(partial);
            if (signal.aborted) return false; // stopped by a deletion: not a failure
            throw err;
        } finally {
            if (!stillOwned) livePartials.delete(partial);
        }
        console.log(`[Thumbs] #${id}: preview pictures made (one every ${intervalSec} s)`);
        return true;
    });
}

async function dirBytes(dir: string): Promise<number> {
    let total = 0, names: string[];
    try { names = await fsp.readdir(dir); } catch (e) { return 0; }
    for (const name of names) {
        try { total += (await fsp.stat(path.join(dir, name))).size; } catch (e) { /* gone */ }
    }
    return total;
}

/**
 * Keep every folder together (with `reserve` more bytes to come) under the budget: finished folders least recently
 * used (manifest mtime) first. Partial folders count but are never removed here; `skip` (a partial) and `ignoreId`'s
 * folder (about to be replaced) are not counted. `keepId`'s folder stays only while it fits with `reserve`. Only a
 * removal that took counts as room made. Returns { removed, fits }.
 */
async function enforceBudget({ keepId = null, reserve = 0, ignoreId = null, skip = null, gate = null }: BudgetOptions = {}): Promise<{ removed: number; fits: boolean; refused?: string }> {
    const limit = maxBytes();
    let names: string[];
    try { names = await fsp.readdir(root()); } catch (e) { return { removed: 0, fits: reserve <= limit }; }
    const dirs: { id: number; dir: string; used: number; bytes: number }[] = [];
    let total = 0;
    for (const name of names) {
        const dir = path.join(root(), name);
        if (dir === skip) continue;
        if (/^rec-\d+\.partial-/.test(name)) { total += await dirBytes(dir); continue; }
        const m = /^rec-(\d+)$/.exec(name);
        if (!m || Number(m[1]) === Number(ignoreId)) continue;
        let used = 0;
        try { used = (await fsp.stat(path.join(dir, 'manifest.json'))).mtimeMs; } catch (e) { /* no manifest: oldest */ }
        const bytes = await dirBytes(dir);
        dirs.push({ id: Number(m[1]), dir, used, bytes });
        total += bytes;
    }
    const keep = dirs.find(d => keepId !== null && d.id === Number(keepId));
    const keepFits = Boolean(keep) && keep!.bytes + reserve <= limit;
    let removed = 0, failed = 0;
    for (const d of dirs.sort((a, b) => a.used - b.used)) {
        if (total + reserve <= limit) break;
        if (keepFits && d === keep) continue;
        // A completion run that lost admission meanwhile removes nothing more (checked before each removal).
        const why: string | null = gate ? gate() : null;
        if (why) return { removed, fits: false, refused: why };
        if (await removeDir(d.dir)) { total -= d.bytes; removed++; lastTouch.delete(d.id); } else failed++;
    }
    if (removed) console.log(`[Thumbs] Removed the preview pictures of ${removed} recording(s) least recently played, to stay under PIGTV_THUMBS_MAX_MB`);
    if (failed) console.warn(`[Thumbs] Could not remove ${failed} preview folder(s) to stay under PIGTV_THUMBS_MAX_MB`);
    return { removed, fits: total + reserve <= limit };
}

/** The manifest was read for playing: its mtime is the folder's last use, at most once an hour. */
function touch(id: number): void {
    const now = clock();
    const last = lastTouch.get(id);
    if (last !== undefined && now - last < TOUCH_EVERY_MS) return;
    lastTouch.set(id, now);
    const t = new Date(now);
    fsp.utimes(path.join(dirFor(id), 'manifest.json'), t, t).catch(() => { /* gone */ });
}

/** The path sheet `n` of generation `gen` has when that is the ready manifest's generation, else null (not checked on disk). */
function sheetPath(id: number, manifest: Manifest | null, gen: string, n: number): string | null {
    if (!manifest || manifest.gen !== gen || !Number.isInteger(n) || n < 0 || n >= manifest.sheets) return null;
    return path.join(dirFor(id), sheetName(gen, n));
}

/** Partials no run is writing, and the folders of recordings that are gone or not completed. Appdata only. */
async function sweepOnce(): Promise<number> {
    let names: string[];
    try { names = await fsp.readdir(root()); } catch (e) { return 0; }
    let removed = 0;
    for (const name of names) {
        const dir = path.join(root(), name);
        if (/^rec-\d+\.partial-/.test(name)) {
            if (livePartials.has(dir)) continue;
            if (await removeDir(dir)) removed++;
            continue;
        }
        const m = /^rec-(\d+)$/.exec(name);
        if (!m) continue;
        const id = Number(m[1]);
        if (pending.has(id)) continue;
        let rec = null;
        try { rec = recordingsDb.getById(id); } catch (e) { continue; } // database closed: leave it
        if (!rec || rec.status !== 'completed') { if (await removeDir(dir)) removed++; lastTouch.delete(id); }
    }
    if (removed) console.log(`[Thumbs] Swept ${removed} preview folder(s) left over`);
    return removed;
}
function sweep(): Promise<number> { return sweepOnce().catch(() => 0); }

/** At start: what a crash left, then the folders brought down to the budget (a lowered PIGTV_THUMBS_MAX_MB too). */
async function reconcile(): Promise<void> {
    await sweep();
    try { await enforceBudget(); } catch (e) { /* next run */ }
}

/** Recording `id` is being deleted (after its writers have stopped): its thumbnails go. Never throws. */
async function remove(id: number): Promise<void> {
    try {
        id = Number(id);
        lastTouch.delete(id); failedAt.delete(id); unanswered.delete(id);
        const t = kicks.get(id);
        if (t) { clearTimeout(t); kicks.delete(id); }
        await removeDir(dirFor(id));
    } catch (e) { /* swept later */ }
}

function _reset() {
    failedAt.clear(); lastTouch.clear(); unanswered.clear();
    seenCapturing.clear(); wanted.clear(); lastForeground = -Infinity;
    for (const t of kicks.values()) clearTimeout(t);
    kicks.clear();
}

export const _defaultVersion = DEFAULT_DEPS.version;
export {
    status, ensure, kick, processCompleted, foreground, refusal, completionRefusal, touch, sheetPath, sweep, reconcile, remove,
    enforceBudget, intervalFor, thumbsFor, sheetsFor, ffmpegArgs, dirFor, root, tuning, _setRoot, _setClock, _setSpawn,
    _setVersion, _setStatSpawn, _setRemover, _reset, WIDTH, HEIGHT, COLUMNS, ROWS, GEN
};
