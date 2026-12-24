/**
 * Writes the kept log into its folder. It runs as a process of its own (services/logFiles.mts starts it and sends it
 * lines), so a disk that stops answering holds up this process and never the server.
 *
 * One file a day (UTC), `pigtv-YYYY-MM-DD.log`, each line with its time, readable by its owner only. The folder never grows
 * past TOTAL_MAX: a day holds DAY_MAX at most (so one noisy day cannot push the others out), and the oldest days go first.
 * A folder or a file that is a link is left alone: nothing is written through it and nothing behind it is removed.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const KEEP_DAYS = 30;
export const DAY_MAX = 50 * 1024 * 1024;
export const TOTAL_MAX = 200 * 1024 * 1024;
const PAUSE_MS = 60 * 1000;

const FILE = /^pigtv-(\d{4}-\d{2}-\d{2})\.log$/;
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0; // Windows has none
const ours = (stat: fs.Stats): boolean => !process.getuid || stat.uid === process.getuid();

export interface Limits { keepDays?: number; dayMax?: number; totalMax?: number }

/** The folder, made if missing: a real one of our own, closed to others. */
function folder(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || !ours(stat)) throw new Error('the log folder is a link or belongs to someone else');
    if (stat.mode & 0o077 && process.platform !== 'win32') fs.chmodSync(dir, 0o700);
}

function append(file: string, text: string): void {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NO_FOLLOW, 0o600);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink > 1 || !ours(stat)) throw new Error('the log file is not our own');
        if (stat.mode & 0o077 && process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, text);
    } finally { fs.closeSync(fd); }
}

/** Remove days past keeping, then the oldest until the others leave room for a full day. Only plain files of our own. */
function prune(dir: string, today: string, { keepDays = KEEP_DAYS, dayMax = DAY_MAX, totalMax = TOTAL_MAX }: Limits): void {
    const oldest = new Date(Date.parse(today) - (keepDays - 1) * 86400000).toISOString().slice(0, 10);
    const others: { file: string; size: number }[] = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const day = FILE.exec(name)?.[1];
        if (!day || day === today) continue;
        const file = path.join(dir, name), stat = fs.lstatSync(file);
        if (!stat.isFile() || !ours(stat)) continue;
        if (day < oldest) fs.rmSync(file, { force: true });
        else others.push({ file, size: stat.size });
    }
    let total = others.reduce((sum, o) => sum + o.size, 0);
    for (const { file, size } of others) {
        if (total <= totalMax - dayMax) break;
        fs.rmSync(file, { force: true });
        total -= size;
    }
}

/** A writer of lines into `dir`. It never throws; after a failure it leaves the disk alone for a minute. */
export function writer(dir: string, limits: Limits = {}): (line: string, now?: number) => void {
    const dayMax = limits.dayMax ?? DAY_MAX;
    let pruned = '', full = '', paused = 0;
    return (line, now = Date.now()) => {
        if (now < paused) return;
        try {
            const at = new Date(now).toISOString(), today = at.slice(0, 10), file = path.join(dir, `pigtv-${today}.log`);
            if (full === today) return;
            folder(dir); // at every line: it may have been swapped for a link since
            if (pruned !== today) {
                prune(dir, today, limits);
                pruned = today;
            }
            let size = 0;
            try { size = fs.lstatSync(file).size; } catch { /* the day's first line */ }
            let text = `${at} ${line}\n`;
            if (size + Buffer.byteLength(text) > dayMax) {
                full = today;
                text = `${at} [Logs] Today's log is full; nothing more is kept until tomorrow (UTC).\n`;
            }
            append(file, text);
        } catch {
            pruned = '';
            paused = now + PAUSE_MS;
        }
    };
}

if (process.argv[1] && path.basename(process.argv[1]) === 'logWriterChild.mts') {
    // The server ends the input when it stops; its signals are not ours to act on.
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => {});
    const write = writer(process.argv[2]!);
    readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => write(line));
}
