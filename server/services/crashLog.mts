/**
 * #44 (0896): what happens when the server crashes.
 *
 * Before this, nothing listened for 'uncaughtException' or 'unhandledRejection': Node printed the error with its
 * full, unredacted message and stack (a provider URL included, when the error quoted one) and exited 1, and nothing
 * was left to say it had happened. The behaviour stays "exit non-zero and let the container's restart policy start
 * PigTV again" (no restart delay or retry here: the container owns that), but on the way out the process now
 *
 *   1. writes ONE record, synchronously, to data/crashes.jsonl (JSON lines, append-only, the newest KEEP kept):
 *      time, build, kind, error name, the message through stripUrls() (redact() plus every URL and host removed) and
 *      maskSecrets() (credential-looking keys, Bearer/Basic values; best effort), at most 300 characters,
 *      the top few stack frames (the "at ..." lines only, app paths made relative), uptime, and how many playback
 *      sessions and recordings were active (counts only);
 *   2. logs one redacted line;
 *   3. exits with code 1.
 *
 * The Status page reads summary(): crashes in the last 24 h and the last one's time, kind and error name (never the
 * message). A missing or corrupt file reads as the valid lines in it, so it can never stop a start.
 */
import roots from '../appRoot.mts';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { stripUrls } from '../redact.mts';
import { maskSecrets } from './secretMask.mts';

// 0900: a message can quote a secret with no URL around it (a JSON body's "password", a Bearer value): masked as well,
// best effort, then cut. Admins only see it (data/crashes.jsonl; Status shows only the error name).
const lazyRequire = createRequire(import.meta.url);

/** One line of data/crashes.jsonl. */
export interface CrashRecord { at: number; build: string; kind: string; name: string; message: string; stack: string[]; uptimeSec: number; active: { sessions: number; recordings: number } }
interface FileOption { file?: string }
export interface CrashSummary { last24h: number; lastAt: number | null; lastName: string | null; lastKind: string | null }

const clean = (text: unknown, max: number): string => String(maskSecrets(stripUrls(String(text))) || '').slice(0, max);

export const KEEP = 50;
const FRAMES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const { APP_ROOT, CRASH_LOG_FILE: DEFAULT_FILE } = roots;

let cached: { file: string; records: CrashRecord[] } | null = null; // { file, records } read once: the file only changes when this process is about to exit
let installed = false;

/** The valid records in the file, oldest first. Never throws. */
export function read({ file = DEFAULT_FILE }: FileOption = {}): CrashRecord[] {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
    const out: CrashRecord[] = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
            const rec = JSON.parse(line);
            if (rec && typeof rec === 'object' && Number.isFinite(rec.at)) out.push(rec);
        } catch { /* a torn or corrupt line is skipped */ }
    }
    return out;
}

/** Append one record (sync), then cut the file back to the newest KEEP. Never throws. */
export function write(rec: CrashRecord, { file = DEFAULT_FILE }: FileOption = {}): void {
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
        const all = read({ file });
        // Also rewritten when a corrupt line is in it, so a torn write does not linger.
        const lineCount = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        if (all.length > KEEP || lineCount !== all.length) {
            const tmp = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, all.slice(-KEEP).map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
            fs.renameSync(tmp, file);
        }
    } catch { /* a full or read-only disk: the exit still happens */ }
    cached = null;
}

/** What is running, asked of the modules index.mts names once they are loaded: a crash handler must not load (or start) anything. */
let running: { sessions: () => number; recordings: () => number } | null = null;
export function countWith(counters: NonNullable<typeof running>): void { running = counters; }

/** Counts only. */
function activeCounts(): CrashRecord['active'] {
    let sessions = 0, recordings = 0;
    try { sessions = running?.sessions() || 0; } catch { /* unknown: 0 */ }
    try { recordings = running?.recordings() || 0; } catch { /* unknown: 0 */ }
    return { sessions, recordings };
}

function frames(err: unknown): string[] {
    const stack = typeof (err as Error)?.stack === 'string' ? (err as Error).stack! : '';
    return stack.split('\n').map(l => l.trim()).filter(l => l.startsWith('at ')).slice(0, FRAMES)
        .map(l => clean(l.split(APP_ROOT + path.sep).join('').replace(/file:\/\//g, ''), 200));
}

export function buildRecord(kind: string, thrown: unknown, { now = Date.now() }: { now?: number } = {}): CrashRecord {
    const isError = thrown instanceof Error || (thrown && typeof thrown === 'object' && 'message' in thrown);
    const err = thrown as Error;
    let build = 'unknown';
    try { build = lazyRequire('../version.mts').default.build; } catch { /* no package.json beside a sandbox copy */ }
    return {
        at: now,
        build,
        kind,
        name: String(isError ? (err.name || 'Error') : typeof err).slice(0, 60),
        message: clean(isError ? err.message : String(err), 300),
        stack: frames(err),
        uptimeSec: Math.round(process.uptime()),
        active: activeCounts()
    };
}

/** Install the two handlers (once). `file` is for tests. */
export function install({ file = DEFAULT_FILE }: FileOption = {}): void {
    if (installed) return;
    installed = true;
    let handling = false;
    const onFatal = (kind: string) => (err: unknown): void => {
        if (handling) return;
        handling = true;
        try {
            const rec = buildRecord(kind, err);
            write(rec, { file });
            console.error(`[Crash] ${kind}: ${rec.name}: ${rec.message} (recorded in data/${path.basename(file)}; exiting so the container restarts PigTV)`);
        } catch { /* exit regardless */ }
        process.exit(1);
    };
    process.on('uncaughtException', onFatal('uncaughtException'));
    process.on('unhandledRejection', onFatal('unhandledRejection'));
}

/** For Status: { last24h, lastAt, lastName, lastKind } (no message). */
export function summary({ file = DEFAULT_FILE, now = Date.now() }: FileOption & { now?: number } = {}): CrashSummary {
    if (!cached || cached.file !== file) cached = { file, records: read({ file }) };
    const recs = cached.records;
    const last = recs[recs.length - 1] || null;
    return {
        last24h: recs.filter(r => now - r.at >= 0 && now - r.at < DAY_MS).length,
        lastAt: last ? last.at : null,
        lastName: last ? String(last.name || 'Error').slice(0, 60) : null,
        lastKind: last ? String(last.kind || '').slice(0, 40) || null : null
    };
}

/** At start: one log line when there were crashes in the last 24 h. Never throws. */
export function noteStartup({ file = DEFAULT_FILE }: FileOption = {}): CrashSummary | null {
    try {
        const s = summary({ file });
        if (s.last24h) console.warn(`[Crash] Started after a crash: ${s.last24h} in the last 24 h, the last at ${new Date(s.lastAt!).toISOString()} (${s.lastName}).`);
        return s;
    } catch { return null; }
}

/** Tests: forget what was read. */
export function _reset(): void { cached = null; }
