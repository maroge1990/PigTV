/**
 * #8: file calls on the recordings share, off the event loop that serves every stream.
 *
 * The share is a network mount (Unraid remote SMB). When its server hangs, a call such as statfs can block in the
 * kernel for minutes. A synchronous call there froze all of Node (every HLS playlist and segment, the API, recording
 * control); an asynchronous one only moves the wait into libuv's small thread pool, which then starves the file
 * reads that playback needs. So each call goes to one long-lived child process with a deadline. A call that misses
 * it rejects with code 'SHARE_UNRESPONSIVE', the child is killed (a new one starts on the next call) and the share
 * counts as unresponsive until a call succeeds again.
 *
 * Calls: exists, stat ({size, mtimeMs} or null), statfs ({freeBytes, totalBytes}), mkdir, writeProbe (rejects with ENOSPC or EDQUOT on a full disk; write and
 * remove a small file: true or false), identity (which file is there, or null; #141), version (identity and change time: a recording's ETag; #374), protect (a finished recording made read-only; #374), unlink (true, or false when
 * nothing was there; #141), link (a second name, never over an existing file: an errno answer such as EEXIST keeps its
 * code; #287), nlink (how many names a file has, or null; #287) and rename (a file moved to a new name, replacing one already
 * there: the publish of a remux, an adoption or a compression). Paths only; nothing here knows what the share holds.
 * `local` makes the same calls in this process, for a path on a local disk (appdata); `withOwnHelper` makes them on a
 * helper of their own (a path an admin typed in Settings).
 *
 * #289: the long calls, copyInto (files in appdata joined into a new file on the share) and sameBytes (is a file on the
 * share byte for byte those files?), each run on a helper of its own with a deadline on progress, not on the whole call
 * (`long`). Nothing of the server process reads or writes the share's bytes, so a stalled share holds none of its threads.
 */
import { fork } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as shareFsWorker from './shareFsWorker.mts';
import type { ChildProcess } from 'node:child_process';
import type { Sound } from './shareFsWorker.mts';

/** A failed file call: an errno code, or SHARE_UNRESPONSIVE with whether it was `sent` and, if so, when it can no longer land. */
export interface ShareError extends Error { code?: string; sent?: boolean; settled?: Promise<void>; /** the failed call was the unlink itself (recordingOwners) */ fromUnlink?: boolean; /** the failed call was hiding an MP4's stereo copy (recordingMedia.makeMp4) */ hidingStereo?: boolean; /** the partial it was made from stays for the next attempt (recordingSegments) */ keepPartial?: boolean }
export interface Space { freeBytes: number; totalBytes: number }
export interface FileSize { size: number; mtimeMs: number }
interface CallOptions { timeoutMs?: number }
interface LongOptions { signal?: AbortSignal | null; stallMs?: number }
interface Waiting { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
interface OwnHelper { path: string | null; helper: ChildProcess; killed: boolean }
/** What the helper answers a call with; `progress` is a long call's report. */
interface Answer { id: number; result?: unknown; error?: string; code?: string; progress?: number }
export type DiskInfo = { available: true; freeBytes: number; totalBytes: number } | { available: false; pending?: boolean; unresponsive?: boolean };
interface Disk { value: DiskInfo; at: number; refreshing: Promise<void> | null }
/** The short file calls, on the share (this module) or in this process (`local`): what each answers, see the header. */
export interface FileIo {
    exists(file: string): Promise<boolean>; stat(file: string): Promise<FileSize | null>; statfs(file: string): Promise<Space | null>;
    identity(file: string): Promise<string | null>; version(file: string): Promise<string | null>; protect(file: string): Promise<boolean>;
    unlink(file: string): Promise<boolean>; link(file: string, to: string): Promise<true>; nlink(file: string): Promise<number | null>;
    rename(file: string, to: string): Promise<true>; readdir(file: string): Promise<string[] | null>; sizeOf(file: string): Promise<number | null>;
    hideStereo(file: string): Promise<true>; soundOf(file: string): Promise<Sound>; device(file: string): Promise<string | null>;
}
export interface OwnIo extends Pick<FileIo, 'exists' | 'stat' | 'statfs' | 'soundOf' | 'hideStereo'> { writeProbe(file: string): Promise<boolean> }

const lazyRequire = createRequire(import.meta.url);
const WORKER = lazyRequire.resolve('./shareFsWorker.mts'); // the share's helper process (resolved like a require: a move that separates them fails at load)

// How long a call may take before the share counts as unresponsive (a test may shorten it).
// copyStallMs (#289): how long a long call may go without progress.
// soundMs (#514): an MP4's index is some sixty small reads, slow on a slow share.
const tuning: { timeoutMs: number; copyStallMs: number; soundMs: number } = { timeoutMs: 5000, copyStallMs: 30000, soundMs: 20000 };

let child: ChildProcess | null = null;
let nextId = 1;
// #142: helpers killed after a missed deadline that have not exited yet (stuck in the kernel on the hung mount).
// With MAX_STUCK of them, calls fail at once instead of forking another into the same mount.
const MAX_STUCK = 2;
const stuck: Set<ChildProcess> = new Set();
// Helpers of withOwnHelper (a path typed in Settings) that have not exited yet: { path, helper, killed }. A killed one may be
// stuck in the kernel on its hung mount, so a new request for the same (or a nested) path fails at once, and at most
// MAX_OWN_HELPERS live or stuck ones exist at a time. They leave on the child's exit.
const MAX_OWN_HELPERS = 4;
const ownHelpers: Set<OwnHelper> = new Set();
// #514: the same for reading an MP4's index and for hiding its stereo copy, apart: none takes another's places.
const soundHelpers: Set<OwnHelper> = new Set();
const hideHelpers: Set<OwnHelper> = new Set();
const MAX_SOUND_READS = 2;
let soundReads = 0;
const soundQueue: (() => void)[] = [];
const spawner: { fork: (file: string) => ChildProcess } = { fork: (file) => fork(file, [], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json' }) };
const pending: Map<number, Waiting & { child: ChildProcess }> = new Map(); // id -> { resolve, reject, timer }
let unresponsiveSince: number | null = null;

function start(): ChildProcess {
    child = spawner.fork(WORKER);
    const mine = child;
    child.on('message', (msg: Answer) => {
        const call = pending.get(msg && msg.id);
        if (!call) return;
        pending.delete(msg.id);
        clearTimeout(call.timer);
        idle(mine);
        unresponsiveSince = null;
        if (msg.error) call.reject(Object.assign(new Error(msg.error), { code: msg.code || 'SHARE_ERROR', sent: true, settled: Promise.resolve() }));
        else call.resolve(msg.result);
    });
    // `exited`: on 'exit' it has; on 'error' (a failed kill, say) it may not have.
    const gone = (exited: boolean) => {
        stuck.delete(mine);
        if (child === mine) child = null;
        for (const [id, call] of pending) {
            if (call.child !== mine) continue;
            pending.delete(id);
            clearTimeout(call.timer);
            call.reject(unanswered('The recordings share helper stopped', exited ? Promise.resolve() : exitOf(mine)));
        }
    };
    child.on('exit', () => gone(true));
    child.on('error', () => gone(false));
    // Keeps the process alive only while a call waits (idle()), so a test or a shutdown is never held by it.
    child.unref();
    idle(child);
    return child;
}

function idle(which: ChildProcess): void {
    if ([...pending.values()].some(c => c.child === which)) return;
    try { which.channel?.unref?.(); } catch (e) { /* gone */ }
}

/**
 * #287: settles once `which` has exited: from then on no call it was sent can still take effect. Every rejection says
 * whether its call was `sent` to a helper; one that was carries `settled` (this, for the helper it was sent to), on every
 * path: its own deadline, the helper killed for another call's, the helper's exit or error, an errno answer (settled at
 * once). A call refused before it was sent (failing fast, or no helper to send it to) has sent: false and no `settled`.
 */
const unanswered = (message: string, settled: Promise<void> | null): ShareError => Object.assign(new Error(message), settled
    ? { code: 'SHARE_UNRESPONSIVE', sent: true, settled }
    : { code: 'SHARE_UNRESPONSIVE', sent: false });

function exitOf(which: ChildProcess): Promise<void> {
    if (which.exitCode !== null || which.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => { which.once('exit', () => resolve()); });
}

/** Kill the helper (it may be stuck in the kernel; it is left to the OS) so the next call gets a fresh one. */
function abandon(which: ChildProcess): void {
    if (child === which) child = null;
    if (which.exitCode === null && which.signalCode === null) stuck.add(which);
    try { which.kill('SIGKILL'); } catch (e) { /* gone */ }
}

// Tests that fake the filesystem in this process (a patched fs.statfsSync) run the calls here instead.
let inProcess = false;

/** `extra`: further arguments, sent with the call ({ to } for link and rename). */
function call<T>(op: string, file: string, { timeoutMs = tuning.timeoutMs }: CallOptions = {}, extra: object = {}): Promise<T> {
    if (inProcess) return runHere(op, file, extra);
    if (!(child && child.connected) && stuck.size >= MAX_STUCK) {
        return Promise.reject(unanswered('The recordings share is not answering (earlier calls are still stuck)', null));
    }
    return new Promise((resolve, reject) => {
        const worker = child && child.connected ? child : start();
        const id = nextId++;
        const timer = setTimeout(() => {
            pending.delete(id);
            idle(worker);
            if (!unresponsiveSince) unresponsiveSince = Date.now();
            const settled = exitOf(worker); // #287: the call may still land until its helper has exited
            abandon(worker);
            reject(unanswered(`The recordings share did not answer within ${Math.round(timeoutMs / 1000)} s`, settled));
        }, timeoutMs);
        pending.set(id, { resolve: resolve as Waiting['resolve'], reject, timer, child: worker });
        try { worker.channel?.ref?.(); } catch (e) { /* gone */ }
        try {
            worker.send({ ...extra, id, op, file });
        } catch (err) {
            pending.delete(id);
            clearTimeout(timer);
            abandon(worker);
            reject(unanswered('The recordings share helper could not be reached', null)); // never sent
        }
    });
}

const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });

/**
 * #289: a long call (copyInto, sameBytes) on a helper of its own, forked for it and killed once it has answered. Its
 * deadline is on progress: the helper reports after each chunk, and `stallMs` without a report kills it (added to
 * `stuck` until it exits), marks the share unresponsive (as `call` does) and rejects with SHARE_UNRESPONSIVE, sent and
 * `settled` (its exit). `signal` (a recording's writer: a deletion) kills it too, and rejects with an AbortError once it
 * has exited, so the caller's clean-up runs when nothing can still write. With MAX_STUCK helpers stuck it fails at
 * once without forking.
 */
function long<T>(op: string, file: string, extra: object, { signal = null, stallMs = tuning.copyStallMs }: LongOptions = {}): Promise<T> {
    if (signal && signal.aborted) return Promise.reject(abortError());
    // In-process (tests that fake fs here): an abort that came while it ran rejects as the helper's kill would.
    if (inProcess) return runHere<T>(op, file, extra).then((result) => { if (signal && signal.aborted) throw abortError(); return result; });
    if (stuck.size >= MAX_STUCK) {
        return Promise.reject(unanswered('The recordings share is not answering (earlier calls are still stuck)', null));
    }
    return new Promise((resolve, reject) => {
        let helper: ChildProcess;
        try { helper = spawner.fork(WORKER); } catch (e) {
            return reject(unanswered('The recordings share helper could not be started', null));
        }
        const id = nextId++;
        let done = false;
        let timer: NodeJS.Timeout | null = null;
        const onAbort = () => {
            if (!finish()) return;
            const settled = kill();
            settled.then(() => reject(abortError()));
        };
        function finish() {
            if (done) return false;
            done = true;
            clearTimeout(timer!);
            if (signal) signal.removeEventListener('abort', onAbort);
            return true;
        }
        // Killed: stuck until it exits (it may be held in the kernel on the hung mount), unless it has answered. Returns its
        // exit. One that never spawned (no pid: EMFILE, say) ran nothing and never exits: never stuck, settled at once.
        function kill(answered = false) {
            if (!helper.pid) {
                try { helper.kill('SIGKILL'); } catch (e) { /* never started */ }
                return Promise.resolve();
            }
            const settled = exitOf(helper);
            if (!answered && helper.exitCode === null && helper.signalCode === null) stuck.add(helper);
            try { helper.kill('SIGKILL'); } catch (e) { /* gone */ }
            try { helper.unref?.(); helper.channel?.unref?.(); } catch (e) { /* gone */ }
            return settled;
        }
        const arm = () => {
            clearTimeout(timer!);
            timer = setTimeout(() => {
                if (!finish()) return;
                if (!unresponsiveSince) unresponsiveSince = Date.now();
                reject(unanswered(`The recordings share made no progress within ${Math.round(stallMs / 1000)} s`, kill()));
            }, stallMs);
        };
        helper.on('message', (msg: Answer) => {
            if (done || !msg || msg.id !== id) return;
            if (msg.progress !== undefined) { arm(); return; }
            finish();
            kill(true); // it has answered: nothing of it is left to land
            unresponsiveSince = null;
            if (msg.error) reject(Object.assign(new Error(msg.error), { code: msg.code || 'SHARE_ERROR', sent: true, settled: Promise.resolve() }));
            else resolve(msg.result as T);
        });
        helper.on('exit', () => {
            stuck.delete(helper);
            if (finish()) reject(unanswered('The recordings share helper stopped', Promise.resolve()));
        });
        helper.on('error', () => {
            if (finish()) reject(unanswered('The recordings share helper stopped', kill()));
        });
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        arm();
        try {
            helper.send({ ...extra, id, op, file: String(file) });
        } catch (err) {
            if (finish()) { kill(); reject(unanswered('The recordings share helper could not be reached', null)); } // never sent
        }
    });
}

/** #289: `sources` (files in appdata) joined into `to`, a new file on the share (never over one): { size }. */
const copyInto = (to: string, sources: string[], opts?: LongOptions): Promise<{ size: number }> => long('copyInto', to, { sources: sources.map(String) }, opts);
/** #289: is `file` byte for byte `sources` (files in appdata), joined? Sizes first; false when it is missing. */
const sameBytes = (file: string, sources: string[], opts?: LongOptions): Promise<boolean> => long('sameBytes', file, { sources: sources.map(String) }, opts);

const exists = (file: string, opts?: CallOptions): Promise<boolean> => call('exists', file, opts);
const stat = (file: string, opts?: CallOptions): Promise<FileSize | null> => call('stat', file, opts);
const statfs = (file: string, opts?: CallOptions): Promise<Space | null> => call('statfs', file, opts);
const mkdir = (file: string, opts?: CallOptions): Promise<true> => call('mkdir', file, opts);
const writeProbe = (file: string, opts?: CallOptions): Promise<boolean> => call('writeProbe', file, opts);
const identity = (file: string, opts?: CallOptions): Promise<string | null> => call('identity', file, opts);
const protect = (file: string, opts?: CallOptions): Promise<boolean> => call('protect', file, opts);
const version = (file: string, opts?: CallOptions): Promise<string | null> => call('version', file, opts);
const unlink = (file: string, opts?: CallOptions): Promise<boolean> => call('unlink', file, opts);
const link = (file: string, to: string, opts?: CallOptions): Promise<true> => call('link', file, opts, { to: String(to) });
const nlink = (file: string, opts?: CallOptions): Promise<number | null> => call('nlink', file, opts);
const rename = (file: string, to: string, opts?: CallOptions): Promise<true> => call('rename', file, opts, { to: String(to) });
/** #514: a new MP4's stereo copy hidden from every player but the web's (shareFsWorker.hideStereo). */
const hideStereo = (file: string): Promise<true> => withOwnHelper((io) => io.hideStereo(file), { timeoutMs: tuning.soundMs, path: file, helpers: hideHelpers });
/** #514: the sound tracks an MP4 has, a hidden stereo copy too. On a helper of its own: no other call waits behind it or is lost with it. MAX_SOUND_READS at a time, the others wait. */
async function soundOf(file: string): Promise<Sound> {
    if (soundReads < MAX_SOUND_READS) soundReads++;
    else await new Promise<void>((resolve) => soundQueue.push(resolve)); // it is handed the place of one that ended
    try {
        return await withOwnHelper((io) => io.soundOf(file), { timeoutMs: tuning.soundMs, path: file, helpers: soundHelpers });
    } finally {
        const next = soundQueue.shift();
        if (next) next(); else soundReads--;
    }
}
/** #514: which file system a path is on, or null when nothing is there. */
const device = (file: string, opts?: CallOptions): Promise<string | null> => call('device', file, opts);
/** #289: the names in a folder, or null when it is not there. */
const readdir = (file: string, opts?: CallOptions): Promise<string[] | null> => call('readdir', file, opts);
/**
 * The size of `file`: 0 when it is missing, null when the share does not say (#143: unknown, not 0, for a caller that
 * reports it). The stall watch of an ffmpeg job (recordingMedia.runFfmpegCollectingTail) counts null as no growth, so a
 * job writing to a share that stopped answering is stopped after its stall time.
 */
async function sizeOf(file: string, opts?: CallOptions): Promise<number | null> {
    try { const s = await stat(file, opts); return s ? s.size : 0; } catch (e) { return null; }
}

function runHere<T>(op: string, file: string, extra?: object): Promise<T> {
    try { return Promise.resolve(shareFsWorker.run(op, String(file), extra)) as Promise<T>; } catch (err) { return Promise.reject(err); }
}
/** #287: the same calls, made in this process: for a path on a local disk (appdata), which never hangs. */
const local: FileIo = {
    exists: (f) => runHere('exists', f), stat: (f) => runHere('stat', f), statfs: (f) => runHere('statfs', f), identity: (f) => runHere('identity', f), version: (f) => runHere('version', f),
    protect: (f) => runHere('protect', f),
    unlink: (f) => runHere('unlink', f), link: (f, to) => runHere('link', f, { to: String(to) }), nlink: (f) => runHere('nlink', f),
    rename: (f, to) => runHere('rename', f, { to: String(to) }), readdir: (f) => runHere('readdir', f), hideStereo: (f) => runHere('hideStereo', f), soundOf: (f) => runHere('soundOf', f), device: (f) => runHere('device', f),
    async sizeOf(f: string): Promise<number | null> { try { const s = await runHere<FileSize | null>('stat', f); return s ? s.size : 0; } catch (e) { return null; } }
};

/**
 * M2 (review of 0568): `work(io)` with calls (exists, stat, statfs, writeProbe, soundOf, hideStereo) on a helper of its own: a fresh one,
 * forked for it, each call with its own deadline, killed once `work` has settled. For a path an admin typed (Settings): it
 * never waits behind the shared helper's calls, nor counts toward its stuck set or its unresponsive state, so a local path
 * is answered while the share hangs. A missed deadline rejects with SHARE_UNRESPONSIVE (as `call`), and later calls fail at once.
 * `path`: the typed path; while a helper killed for it (or a path under or over it) has not exited, a request fails at once
 * without forking, as does any request while MAX_OWN_HELPERS of its `helpers` have not exited.
 */
async function withOwnHelper<T>(work: (io: OwnIo) => Promise<T>, { timeoutMs = tuning.timeoutMs, path: typed = null, helpers = ownHelpers }: { timeoutMs?: number; path?: string | null; helpers?: Set<OwnHelper> } = {}): Promise<T> {
    const resolved = typed ? path.resolve(String(typed)) : null;
    const nested = (a: string, b: string): boolean => { const r = path.relative(a, b); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
    if (!inProcess) {
        if (resolved && [...helpers].some(h => h.killed && h.path && (nested(h.path, resolved) || nested(resolved, h.path)))) {
            throw unanswered('The folder is not answering (an earlier check of it is still stuck)', null);
        }
        if (helpers.size >= MAX_OWN_HELPERS) {
            throw unanswered('Folder checks are not answering (earlier ones are still stuck)', null);
        }
    }
    let helper = null as ChildProcess | null;
    let entry = null as OwnHelper | null;
    let lost: string | null = null; // why later calls fail at once
    const waiting: Map<number, Waiting> = new Map(); // id -> { resolve, reject, timer }
    let next = 1;
    const fail = (err: Error) => { for (const [id, w] of waiting) { waiting.delete(id); clearTimeout(w.timer); w.reject(err); } };
    const ask = <T,>(op: string, file: string): Promise<T> => {
        if (inProcess) return runHere(op, file, {});
        if (lost) return Promise.reject(unanswered(lost, null));
        if (!helper) {
            helper = spawner.fork(WORKER);
            const mine = helper;
            entry = { path: resolved, helper: mine, killed: false };
            helpers.add(entry);
            const mineEntry = entry;
            mine.on('message', (msg: Answer) => {
                const w = waiting.get(msg && msg.id);
                if (!w) return;
                waiting.delete(msg.id);
                clearTimeout(w.timer);
                if (msg.error) w.reject(Object.assign(new Error(msg.error), { code: msg.code || 'SHARE_ERROR', sent: true, settled: Promise.resolve() }));
                else w.resolve(msg.result);
            });
            const gone = () => { lost = lost || 'The folder check stopped'; fail(unanswered(lost, exitOf(mine))); };
            mine.on('exit', () => { helpers.delete(mineEntry); gone(); });
            // A child that failed to spawn emits 'error' and 'close' but never 'exit': it has no pid and cannot be stuck.
            const leave = () => helpers.delete(mineEntry);
            mine.on('error', () => { if (!mine.pid) leave(); gone(); });
            mine.on('close', leave);
        }
        const mine = helper;
        return new Promise((resolve, reject) => {
            const id = next++;
            const timer = setTimeout(() => {
                waiting.delete(id);
                lost = `The folder did not answer within ${Math.round(timeoutMs / 1000)} s`;
                const settled = exitOf(mine);
                if (entry) entry.killed = true;
                try { mine.kill('SIGKILL'); } catch (e) { /* gone */ }
                reject(unanswered(lost, settled));
            }, timeoutMs);
            waiting.set(id, { resolve: resolve as Waiting['resolve'], reject, timer });
            try { mine.send({ id, op, file: String(file) }); } catch (err) {
                waiting.delete(id);
                clearTimeout(timer);
                lost = 'The folder check could not be started';
                reject(unanswered(lost, null));
            }
        });
    };
    const io: OwnIo = { exists: (f) => ask('exists', f), stat: (f) => ask('stat', f), statfs: (f) => ask('statfs', f), writeProbe: (f) => ask('writeProbe', f), soundOf: (f) => ask('soundOf', f), hideStereo: (f) => ask('hideStereo', f) };
    try {
        return await work(io);
    } finally {
        if (helper) {
            if (entry && waiting.size > 0) entry.killed = true; // a call still unanswered may be stuck in the kernel
            try { helper.kill('SIGKILL'); } catch (e) { /* gone */ }
        }
    }
}

// ---- the Status page's disk line: cached, refreshed in the background, never awaited by a request ----
const DISK_MAX_AGE_MS = 30 * 1000;
const disks: Map<string, Disk> = new Map(); // dir -> { value, at, refreshing }

/**
 * The last known free/total space of `dir` ({available, freeBytes, totalBytes} or {available: false}), at once;
 * a refresh starts in the background when it is older than 30 s. Unknown until the first refresh answers.
 */
function diskInfo(dir: string | null | undefined): DiskInfo {
    if (!dir) return { available: false };
    let entry = disks.get(dir);
    if (!entry) { entry = { value: { available: false, pending: true }, at: 0, refreshing: null }; disks.set(dir, entry); }
    if (!entry.refreshing && Date.now() - entry.at > DISK_MAX_AGE_MS) {
        entry.refreshing = (async () => {
            try {
                const there = await exists(dir);
                const s = there ? await statfs(dir) : null;
                entry.value = s ? { available: true, freeBytes: s.freeBytes, totalBytes: s.totalBytes } : { available: false };
            } catch (err) {
                entry.value = { available: false, unresponsive: (err as ShareError).code === 'SHARE_UNRESPONSIVE' };
            } finally {
                entry.at = Date.now();
                entry.refreshing = null;
            }
        })();
    }
    return entry.value;
}

/** When the share last stopped answering (ms), or null while it answers. */
function unresponsive(): number | null {
    return unresponsiveSince;
}

/** Tests: stop the helper and forget cached disks. */
function reset(): void {
    if (child) abandon(child);
    stuck.clear();
    ownHelpers.clear();
    disks.clear();
    unresponsiveSince = null;
}

/** Tests: run calls in this process (true) or in the helper (false). */
function _inProcess(on: boolean): void { inProcess = !!on; }

export {
    _inProcess, spawner as _spawner, stuck as _stuck, ownHelpers as _ownHelpers, call, copyInto, sameBytes, exists, stat, statfs,
    mkdir, writeProbe, identity, version, protect, unlink, link, nlink, rename, readdir, sizeOf, hideStereo, soundOf, device, local, withOwnHelper, diskInfo,
    unresponsive, reset, tuning
};
