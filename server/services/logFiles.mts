/**
 * The log, kept in data/logs/ for 30 days: the container's own log goes with every update, so what happened before one could
 * not be looked into. Writing a line never waits for the disk: lines go to one writer process (services/logWriterChild.mts)
 * through a queue with a limit, worker threads through the main one. Past the limit lines are counted and dropped, and
 * stopping the server waits STOP_MS at most for what is still on its way. services/logKeep.mts says what of a line is kept.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BroadcastChannel, isMainThread } from 'node:worker_threads';
import { scrub } from './logKeep.mts';

export const QUEUE_MAX = 1024 * 1024; // characters waiting for the writer
export const STOP_MS = 2000;
const RESTART_MS = 60 * 1000;
const WRITER = new URL(import.meta.resolve('./logWriterChild.mts'));
// Set by keepIn(): a worker thread started afterwards has its own copy of this module, and sends its lines to the main one.
const ON_VAR = 'PIGTV_KEPT_LOGS';
const CHANNEL = 'pigtv-kept-log';

let folder: string | null = null;
let secrets: () => string[] | null = () => [];
// Read again once a minute, and at once when a provider is saved. A value once seen stays out: a line may still name it.
const known: Set<string> = new Set();
let readAt = 0;
let child: ChildProcess | null = null;
let failedAt = 0, dropped = 0;
let listener: BroadcastChannel | null = null;
const up: BroadcastChannel | null = !isMainThread && process.env[ON_VAR] ? new BroadcastChannel(CHANNEL) : null;
up?.unref();

function writerProcess(): ChildProcess | null {
    if (child || Date.now() - failedAt < RESTART_MS) return child;
    const mine = spawn(process.execPath, [fileURLToPath(WRITER), folder!], { stdio: ['pipe', 'ignore', 'ignore'] });
    const gone = () => { if (child === mine) { child = null; failedAt = Date.now(); } };
    mine.on('error', gone);
    mine.on('exit', gone);
    mine.stdin!.on('error', () => {});
    mine.unref(); // never what keeps the server running
    (mine.stdin as unknown as { unref?: () => void }).unref?.();
    child = mine;
    return mine;
}

function send(text: string): void {
    if (folder === null) return; // stopping: no new writer for a late line
    try {
        const stdin = writerProcess()?.stdin;
        if (!stdin || stdin.writableLength > QUEUE_MAX) { dropped++; return; }
        if (Date.now() - readAt > 60000) {
            try {
                const values = secrets();
                if (values) {
                    for (const value of values) known.add(value);
                    readAt = Date.now();
                }
            } catch { /* the patterns still apply; asked again at the next line */ }
        }
        if (dropped) { stdin.write(`[Logs] ${dropped} lines were not kept: the log could not be written fast enough.\n`); dropped = 0; }
        stdin.write(`${scrub(text, [...known])}\n`);
    } catch { dropped++; }
}

/** The providers were saved: their values are read again before the next line is kept. */
export function rereadValues(): void { readAt = 0; }

/** From now on, keep this process's lines in `dir`. `values` names what must never be in them. Main thread only. */
export function keepIn(dir: string, values: () => string[] | null = () => []): void {
    folder = dir;
    secrets = values;
    process.env[ON_VAR] = '1';
    listener ??= new BroadcastChannel(CHANNEL);
    listener.onmessage = (event) => { send(String((event as { data: unknown }).data)); };
    listener.unref();
}

export const keeping = (): boolean => folder !== null || up !== null;

/** One line, already made safe by keptText(). */
export function keep(text: string): void {
    if (up) up.postMessage(text);
    else if (folder !== null) send(text);
}

/** At stop: hand the writer what is left and give it STOP_MS to finish. */
export async function drain(ms = STOP_MS): Promise<void> {
    const mine = child;
    child = null;
    folder = null;
    listener?.close();
    listener = null;
    if (!mine) return;
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { mine.kill('SIGKILL'); resolve(); }, ms);
        mine.once('exit', () => { clearTimeout(timer); resolve(); });
        mine.stdin!.end();
    });
}
