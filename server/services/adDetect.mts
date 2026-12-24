/**
 * Commercial break detection.
 *
 * Finds the breaks in a finished recording: first by PigTV's own look at the broadcaster's marks (adBreaks.mts, in a
 * process of its own), then, when that finds none, has nothing to go by or fails, with Comskip. It
 * marks rather than cuts, deliberately: a false positive removes programme
 * content permanently and is only discovered while watching, whereas a missed
 * advert is a mild irritation. Marking is reversible, lets the detection be
 * judged against your own channels, and leaves cutting as a later choice once
 * you trust it.
 *
 * Comskip's accuracy depends heavily on tuning to a broadcaster, so expect the
 * first results to be roughly right rather than clean.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { spawn } from './childSpawn.mts';
import { createRequire } from 'node:module';
import * as recordingSegments from './recordingSegments.mts';
import { tools } from './recordingMedia.mts';
import type { ChildProcess, ExecFileException, SpawnOptions } from 'node:child_process';
import type { ShareError } from './shareFs.mts';
import type { BreaksJob } from './adBreaksChild.mts';
import type { Verdict } from './adBreaks.mts';

export interface Break { startMs: number; endMs: number }
/** `by`: who found them (a marker's `source`). `stopped`: told to stop, so nothing is known. `retry`: what to do about a failure.
 *  `unsure`: why our own look gave no verdict, when Comskip answered instead; `failed` then says it broke off. */
export interface Detection { ok: boolean; breaks: Break[]; error?: string; elapsedSec: number; by?: 'pigtv' | 'comskip'; stopped?: boolean; retry?: 'never' | 'free'; unsure?: { why: string; failed: boolean } }
interface Run { code: number | null; tail: string[]; timedOut: boolean; stopped?: boolean }
interface RunOptions { timeoutMs?: number | null; signal?: AbortSignal | null; onStdout?: (d: Buffer) => void; endsItself?: boolean }
type Spawn = (cmd: string, args: string[], opts: SpawnOptions) => ChildProcess;

const KILL_AFTER_MS = 5000;
let killAfterMs = KILL_AFTER_MS;
const killed: Map<number, number> = new Map(); // process groups told to stop that may still be there, and since when

/** For how many seconds something of a run that was stopped has gone on running (0: nothing has): a read stuck on the share outlives every kill. A dead entry does not count. */
function stillEnding(): number {
    for (const id of killed.keys()) if (!groupRuns(id)) killed.delete(id);
    return killed.size ? Math.max(1, (Date.now() - Math.min(...killed.values())) / 1000) : 0;
}
function groupRuns(group: number): boolean {
    try {
        return fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).some((p) => {
            try {
                // "id (name) state parent group ...", and a name may hold anything.
                const [state, , id] = fs.readFileSync(`/proc/${p}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
                return Number(id) === group && state !== 'Z' && state !== 'X';
            } catch (e) { return false; }
        });
    } catch (e) { return false; } // no /proc (a Mac)
}
const lazyRequire = createRequire(import.meta.url);
const BREAKS_CHILD = lazyRequire.resolve('./adBreaksChild.mts');

const DEFAULT_INI = '/app/config/comskip.ini';

// 0207: threads handed to Comskip (--threads, its default is 2). The deployment host is an
// i5-9500T (6 cores) and a capture is a stream copy, which costs next to nothing, so detection
// may have most of the machine.
const COMSKIP_THREADS = 4;

// 0207: a post-recording run scales with the recording (a fixed 30 minutes is too short for
// a long one); never less than the old 30 minutes.
function postTimeoutMs(durationSec: unknown): number {
    return Math.max(30 * 60 * 1000, Math.round((Number(durationSec) || 0) * 0.5 * 1000));
}

// Test seam: the process spawner (a fake Comskip) and availability.
const impl: { spawn: Spawn; execFile: (cmd: string, args: string[], opts: { timeout: number }, done: (err: ExecFileException | null) => void) => unknown } = { spawn, execFile };
function _setForTests({ spawn: s, available: a, killAfter = KILL_AFTER_MS }: { spawn?: Spawn; available?: boolean | null; killAfter?: number } = {}): void {
    killAfterMs = killAfter;
    impl.spawn = s || spawn;
    available = a === undefined ? null : a;
}

let available: boolean | null = null; // cached: null unknown, true/false once checked

/**
 * Is Comskip present? The Dockerfile allows its build to fail, so this must
 * never be assumed.
 */
function isAvailable(): Promise<boolean> {
    if (available !== null) return Promise.resolve(available);
    return new Promise((resolve) => {
        impl.execFile('comskip', ['--help'], { timeout: 5000 }, (err) => {
            // Comskip exits non-zero for --help on some builds, so presence is
            // judged by whether it could be executed at all.
            available = !(err && (err.code === 'ENOENT' || err.code === 'EACCES'));
            console.log(`[AdDetect] Comskip ${available ? 'available' : 'not available'}`);
            resolve(available);
        });
    });
}

/**
 * Parse Comskip's EDL: one break per line, start and end in seconds.
 *   12.34	145.67	0
 */
function parseEdl(text: string): Break[] {
    const breaks: Break[] = [];
    for (const line of text.split('\n')) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) continue;
        const start = parseFloat(parts[0]!);
        const end = parseFloat(parts[1]!);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
        breaks.push({ startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) });
    }
    return breaks;
}

/**
 * Build a run's arguments in a fresh temporary directory (so Comskip's several output
 * files never land beside the recording).
 */
function prepareRun(filePath: string, iniPath: string | undefined, { threads = COMSKIP_THREADS }: { threads?: number } = {}): { outDir: string; args: string[] } {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'comskip-'));
    const args: string[] = [];
    const ini = iniPath || DEFAULT_INI;
    if (fs.existsSync(ini)) {
        args.push(`--ini=${ini}`);
    }
    args.push(`--threads=${threads}`, `--output=${outDir}`, filePath);
    return { outDir, args };
}

/**
 * Run one detector; resolves and never rejects. Always at the lowest priority, and in a process group of its own so that
 * what it started is stopped with it. `signal` stops it at once.
 * `endsItself`: told to stop, it ends what it started and then itself (adBreaksChild), and is killed only if that takes too long.
 */
function runProcess(command: string, args: string[], { timeoutMs = null, signal = null, onStdout, endsItself = false }: RunOptions = {}): Promise<Run> {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve({ code: -1, tail: [], timedOut: false, stopped: true });
        const group = process.platform !== 'win32';
        let proc: ChildProcess;
        try {
            proc = group ? impl.spawn('nice', ['-n', '19', command, ...args], { detached: true }) : impl.spawn(command, args, {});
        } catch (err) {
            return resolve({ code: -1, tail: [(err as Error).message], timedOut: false });
        }

        const tail: string[] = [];
        const keep = (chunk: Buffer) => {
            for (const line of chunk.toString().split('\n')) {
                if (line.trim()) { tail.push(line.trim()); if (tail.length > 20) tail.shift(); }
            }
        };
        proc.stdout?.on('data', onStdout || keep);
        proc.stderr?.on('data', keep);

        let timer: NodeJS.Timeout | null = null;
        let done = false;
        const finish = (r: Run) => { if (done) return; done = true; clearTimeout(timer!); signal?.removeEventListener('abort', onAbort); resolve(r); };
        const killAll = () => { try { if (group && proc.pid) process.kill(-proc.pid, 'SIGKILL'); else proc.kill('SIGKILL'); } catch (e) { /* already gone */ } };
        const kill = () => {
            if (group && proc.pid) killed.set(proc.pid, Date.now());
            if (!group || !endsItself) return killAll();
            proc.kill('SIGTERM');
            const late = setTimeout(killAll, killAfterMs);
            late.unref?.();
            proc.once('exit', () => clearTimeout(late));
        };
        // Not waited for: a read stuck on the share can outlive its kill.
        const onAbort = () => { kill(); finish({ code: -1, tail, timedOut: false, stopped: true }); };
        signal?.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs) {
            timer = setTimeout(() => {
                kill();
                finish({ code: -1, tail: [...tail, `Timed out after ${Math.round(timeoutMs / 60000)} minutes`], timedOut: true });
            }, timeoutMs);
            timer.unref?.();
        }

        proc.on('error', (err) => finish({ code: -1, tail: [err.message], timedOut: false }));
        proc.on('close', (code) => finish({ code, tail, timedOut: false }));
    });
}

/** PigTV's own look. Not judged when it has nothing to go by, or could not run: `why` says which. */
async function look(filePath: string, seconds: number, options: RunOptions): Promise<Verdict & { stopped?: boolean; failed?: boolean; timedOut?: boolean }> {
    const job: BreaksJob = { ffmpeg: tools.ffmpegPath, file: filePath, seconds };
    let out = '';
    const run = await runProcess(process.execPath, [BREAKS_CHILD, JSON.stringify(job)], { ...options, endsItself: true, onStdout: d => { out += d; } });
    if (run.stopped) return { judged: false, breaks: [], stopped: true };
    try {
        if (run.code === 0) return JSON.parse(out) as Verdict;
    } catch (e) { /* said below */ }
    return { judged: false, failed: true, timedOut: run.timedOut, breaks: [], why: `it failed: ${run.tail.at(-1) || `exit code ${run.code}`}` };
}

/** Read the EDL Comskip left in outDir and remove the directory. */
function collect(outDir: string, filePath: string, result: Run): Omit<Detection, 'elapsedSec'> {
    try {
        if (result.stopped) return { ok: false, breaks: [], stopped: true };
        const edlFile = fs.readdirSync(outDir).find(f => f.endsWith('.edl'));

        // Comskip returns 1 when it finds no commercials, which is a result
        // rather than a failure. Only treat it as an error when no EDL was
        // produced at all.
        if (!edlFile) {
            return {
                ok: false,
                breaks: [],
                error: result.tail.slice(-3).join(' | ') || `Comskip exited with code ${result.code}`
            };
        }

        const breaks = parseEdl(fs.readFileSync(path.join(outDir, edlFile), 'utf8'));
        console.log(`[AdDetect] Found ${breaks.length} break(s) in ${path.basename(filePath)}`);
        return { ok: true, breaks, by: 'comskip' };
    } catch (err) {
        return { ok: false, breaks: [], error: (err as Error).message };
    } finally {
        try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
}

/**
 * Detect breaks in a finished file: by our own look, else (it found none, or could not judge) by Comskip. Each has `timeoutMs` to itself.
 */
async function detect(filePath: string, { iniPath, durationSec = 0, timeoutMs = postTimeoutMs(durationSec), threads = COMSKIP_THREADS, signal = null }:
    { iniPath?: string; durationSec?: number | null; timeoutMs?: number; threads?: number; signal?: AbortSignal | null } = {}): Promise<Detection> {
    // #289: bounded for a file on the recordings share (a helper with a deadline), never a call on the event loop.
    let there = false;
    try { there = await recordingSegments.ioFor(filePath).exists(filePath); } catch (e) {
        if (e && (e as ShareError).code === 'SHARE_UNRESPONSIVE') return { ok: false, breaks: [], error: 'The recordings folder is not responding', elapsedSec: 0, retry: 'free' };
    }
    if (!there) {
        return { ok: false, breaks: [], error: 'Recording file is missing', elapsedSec: 0 };
    }

    const started = Date.now();
    const elapsed = () => Math.round((Date.now() - started) / 1000);
    const own = await look(filePath, Number(durationSec) || 0, { timeoutMs, signal });
    if (own.stopped) return { ok: false, breaks: [], stopped: true, elapsedSec: elapsed() };
    if (own.breaks.length) {
        return { ok: true, by: 'pigtv', elapsedSec: elapsed(),
            breaks: own.breaks.map(b => ({ startMs: Math.round(b.start * 1000), endMs: Math.round(b.end * 1000) })) };
    }
    const comskip = await isAvailable();
    console.log(`[AdDetect] Our own look ${own.judged ? 'found none' : `did not judge it (${own.why})`}${comskip ? '; asking Comskip' : ''}`);
    const none = (): Detection => ({ ok: true, by: 'pigtv', breaks: [], elapsedSec: elapsed() });
    if (!comskip && own.judged) return none();
    if (!comskip) return { ok: false, breaks: [], error: `Could not tell the breaks apart (${own.why}), and Comskip is not installed in this image`, elapsedSec: elapsed() };
    const { outDir, args } = prepareRun(filePath, iniPath, { threads });
    const result = await runProcess('comskip', args, { timeoutMs, signal });
    const found: Detection = { ...collect(outDir, filePath, result), elapsedSec: elapsed() };
    if (found.ok && !own.judged) {
        found.unsure = { why: own.why ?? '', failed: own.failed === true };
        if (!own.failed || own.timedOut) found.retry = 'never'; // looking again would end the same way
    }
    if (!found.ok && !result.stopped && own.judged) return none(); // a second opinion that could not be had
    return result.timedOut && !own.failed ? { ...found, retry: 'never' } : found; // hours of work that would end the same way
}

export {
    detect, stillEnding, isAvailable, parseEdl, postTimeoutMs, DEFAULT_INI, COMSKIP_THREADS, _setForTests
};
