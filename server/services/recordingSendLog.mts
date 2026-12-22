/**
 * #542: why a recording did not start, or stopped, from the server's side: one log line for each request for its file
 * that went wrong. Ordinary ones (a player asks for many ranges, and leaves most of them part-way) are not logged:
 *   [Recordings] media.mp4 of #216: first byte after 8.2 s (8.1 s finding the file)
 *   [Recordings] media.mp4 of #216: the player left after 45.0 s with nothing sent
 *   [Recordings] media.mp4 of #216: 503 after 5.0 s: The recordings folder is not responding
 *   [Recordings] media.mp4 of #216: cut by the server after 12.3 s, 34000000 bytes sent: Recording file could not be read
 * Never the URL (its query holds a token), the title or the path.
 */
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { redact } from '../redact.mts';

export const tuning = { slowMs: 3000 }; // a test may shorten it

/** What the code sending the file tells the line: when it had found the file, and why it cut the answer. */
interface Notes { foundAt?: number; cut?: string }
const notes: WeakMap<Response, Notes> = new WeakMap();
const clock = (): number => performance.now();

/** The file is found and checked: what follows is the read. */
export function fileFound(res: Response): void { const n = notes.get(res); if (n) n.foundAt ??= clock(); }
/** The answer is about to be cut part-way, for this reason. */
export function cutting(res: Response, err: unknown): void { const n = notes.get(res); if (n) n.cut ??= (err as Error)?.message || String(err); }

/** On each route that sends a recording's file, before its handler. */
export function recordingSendLog(req: Request<{ id: string }>, res: Response, next: NextFunction): void {
    const began = clock();
    const note: Notes = {};
    notes.set(res, note);
    const say = (text: string) => console.warn(redact(`[Recordings] ${path.basename(req.path)} of #${parseInt(req.params.id)}: ${text}`));
    const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
    let first: number | null = null, sent = 0, refusal = '';
    const seen = (chunk: unknown): void => {
        if (res.destroyed) return; // the player left already: this answer reaches nobody, and its leaving has its line
        const isBytes = typeof chunk === 'string' || chunk instanceof Uint8Array;
        if (first === null) {
            first = clock();
            if (res.statusCode === 503) {
                if (isBytes) try { refusal = String(JSON.parse(Buffer.from(chunk as string).toString('utf8')).error || ''); } catch { /* not our JSON */ }
            } else if (first - began >= tuning.slowMs) {
                say(`first byte after ${seconds(first - began)}${note.foundAt ? ` (${seconds(note.foundAt - began)} finding the file)` : ''}`);
            }
        }
        if (isBytes) sent += Buffer.byteLength(chunk as string | Uint8Array);
    };
    // Called as Node's own overloads allow; what they pass on is untouched.
    const write = res.write as (...args: unknown[]) => boolean, end = res.end as (...args: unknown[]) => typeof res;
    const destroy = res.destroy as (...args: unknown[]) => typeof res;
    res.write = function (this: typeof res, ...args: unknown[]) { seen(args[0]); return write.apply(this, args); } as typeof res.write;
    res.end = function (this: typeof res, ...args: unknown[]) { seen(args[0]); return end.apply(this, args); } as typeof res.end;
    let cut = false;
    // Destroyed while the player is still there: the server's doing. A player that left has destroyed it already.
    res.destroy = function (this: typeof res, ...args: unknown[]) {
        if (!res.destroyed && !res.writableEnded) {
            cut = true;
            if (args[0]) note.cut ??= `the read failed (${(args[0] as NodeJS.ErrnoException).code || 'no code'})`; // never its message: it can hold the path
        }
        return destroy.apply(this, args);
    } as typeof res.destroy;
    res.once('close', () => {
        const took = clock() - began;
        if (cut) say(`cut by the server after ${seconds(took)}, ${sent} bytes sent${note.cut ? `: ${note.cut}` : ''}`);
        else if (res.statusCode === 503) say(`503 after ${seconds(took)}${refusal ? `: ${refusal}` : ''}`);
        else if (first === null && took >= tuning.slowMs) say(`the player left after ${seconds(took)} with nothing sent`);
    });
    next();
}
