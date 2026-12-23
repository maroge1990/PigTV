/**
 * The log, kept in data/logs/ for 30 days: the container's own log goes with every update, so what happened before one could
 * not be looked into. One file a day (UTC), `pigtv-YYYY-MM-DD.log`, each line with its time, readable by its owner only.
 * The folder never grows past TOTAL_MAX: a day holds DAY_MAX at most (so one noisy day cannot push the others out), and
 * the oldest days go first. Every line is written at once, so the last ones before a stop or a crash are there; a disk
 * that is full or read-only loses lines and nothing else. start/logFilter.mts takes credentials and addresses out first.
 */
import fs from 'node:fs';
import path from 'node:path';

export const KEEP_DAYS = 30;
export const DAY_MAX = 50 * 1024 * 1024;
export const TOTAL_MAX = 200 * 1024 * 1024;

const FILE = /^pigtv-(\d{4}-\d{2}-\d{2})\.log$/;
// Set by keepIn(): a worker thread started afterwards has its own copy of this module, and keeps its lines too.
const FOLDER_VAR = 'PIGTV_KEPT_LOGS';

export interface Limits { keepDays?: number; dayMax?: number; totalMax?: number }

/** Remove days past keeping, then the oldest until the others leave room for a full day. */
function prune(dir: string, today: string, { keepDays = KEEP_DAYS, dayMax = DAY_MAX, totalMax = TOTAL_MAX }: Limits): void {
    const oldest = new Date(Date.parse(today) - (keepDays - 1) * 86400000).toISOString().slice(0, 10);
    const others: { file: string; size: number }[] = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const day = FILE.exec(name)?.[1];
        if (!day || day === today) continue;
        const file = path.join(dir, name);
        if (day < oldest) fs.rmSync(file, { force: true });
        else others.push({ file, size: fs.statSync(file).size });
    }
    let total = others.reduce((sum, o) => sum + o.size, 0);
    for (const { file, size } of others) {
        if (total <= totalMax - dayMax) break;
        fs.rmSync(file, { force: true });
        total -= size;
    }
}

/** A writer of lines into `dir`. It never throws. */
export function writer(dir: string, limits: Limits = {}): (line: string, now?: number) => void {
    const dayMax = limits.dayMax ?? DAY_MAX;
    let pruned = '', full = '';
    return (line, now = Date.now()) => {
        try {
            const at = new Date(now).toISOString(), today = at.slice(0, 10), file = path.join(dir, `pigtv-${today}.log`);
            if (full === today) return;
            if (pruned !== today) {
                fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
                pruned = today;
                prune(dir, today, limits);
            }
            let size = 0;
            try { size = fs.statSync(file).size; } catch { /* the day's first line */ }
            let text = `${at} ${line}\n`;
            if (size + Buffer.byteLength(text) > dayMax) {
                full = today;
                text = `${at} [Logs] Today's log is full; nothing more is kept until tomorrow (UTC).\n`;
            }
            fs.appendFileSync(file, text, { mode: 0o600 });
        } catch { pruned = ''; /* tried again at the next line */ }
    };
}

let kept = process.env[FOLDER_VAR] ? writer(process.env[FOLDER_VAR]) : null;

/** From now on, keep this process's lines in `dir`. */
export function keepIn(dir: string): void {
    process.env[FOLDER_VAR] = dir;
    kept = writer(dir);
}

export const keeping = (): boolean => kept !== null;
export const keep = (line: string): void => kept?.(line);
