/**
 * Timestamp used in recording file names, in the server's local time.
 *
 * "Local" means whatever TZ the process runs under. The Docker image sets none,
 * so out of the box that is UTC and a 7:30pm programme is filed as 09-30 (in
 * Sydney, say) - which is why docker-compose.yml passes TZ through. Node reads
 * TZ from its own ICU data, so no tzdata package is needed for this.
 *
 * Kept in its own module, with no dependencies, so it can be exercised under
 * different TZ values in a child process.
 */
import path from 'node:path';
function formatLocalStamp(date: Date | number | string): string {
    const d = date instanceof Date ? date : new Date(date);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
        `${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

/** A title or channel name made safe as one path segment. */
function sanitizeForFs(str: unknown): string {
    return String(str || 'Untitled')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 150) || 'Untitled';
}

/** `dir/baseName.ext`, or `dir/baseName (2).ext` and so on when that is taken, through `exists` (an async check, e.g. shareFs.exists: bounded, off the event loop). */
async function uniqueFilePathAsync(dir: string, baseName: string, ext: string, exists: (file: string) => Promise<boolean>): Promise<string> {
    let candidate = path.join(dir, `${baseName}${ext}`);
    for (let n = 2; await exists(candidate); n++) candidate = path.join(dir, `${baseName} (${n})${ext}`);
    return candidate;
}

export {
    formatLocalStamp, sanitizeForFs, uniqueFilePathAsync
};
