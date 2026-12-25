/**
 * A browser's sign-in (#654; Mark, 25 Dec 2026): it lasts while PigTV is used and ends after 7 days unused, or at once
 * when signed out. It used to end 24 hours after signing in, in the middle of a programme too.
 *
 * The sign-in is a random word the browser keeps and a row here, so nothing in the browser has to be renewed and signing
 * out ends it. Only the word's digest is kept: a copy of the database signs nobody in. An older server knows no such word,
 * so after a step back everyone signs in again.
 */
import crypto from 'node:crypto';
import * as sqlite from '../db/sqlite.mts';
import type { User } from '../db.mts';

export const UNUSED_MS = 7 * 24 * 60 * 60 * 1000;
/** When it was last used is written at most this often. */
const WRITE_MS = 60 * 60 * 1000;
const MIN = 60 * 1000;
const START = 'web_';

/** `epoch`: the account's sessionEpoch when it was made; a new password ends it (auth.mts). */
export interface WebSignIn { user_id: number; epoch: number; used_at: number }

const digest = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');
export const isOne = (token: string): boolean => token.startsWith(START);

let clock = (): number => Date.now();
/** Tests: another clock (none: the real one). */
export function _setClock(fn?: () => number): void { clock = fn ?? (() => Date.now()); }

/** Since when a sign-in is in use though that could not be written down, by digest: it does not end for that. */
const inUse = new Map<string, number>();
/** Signed out here, by digest: refused whether or not the row could be deleted yet, and a day's token, which has none. */
const ended = new Set<string>();
/** Of those, the rows still to be deleted. */
const left = new Set<string>();
let sweeping: NodeJS.Timeout | null = null;
const write = (sql: string, ...values: (string | number)[]): void => { sqlite.withShortWait(() => sqlite.getDb().prepare(sql).run(...values)); };

/** A new sign-in: the word for the browser. Those that have ended are cleared away with it. */
export function start(user: Pick<User, 'id' | 'sessionEpoch'>): string {
    const token = START + crypto.randomBytes(32).toString('base64url'), now = clock();
    write('INSERT INTO web_sign_ins (digest, user_id, epoch, created_at, used_at) VALUES (?, ?, ?, ?, ?)', digest(token), user.id, user.sessionEpoch || 0, now, now);
    try {
        // a time still to come was written by a clock that was ahead: it counts from now
        write('UPDATE web_sign_ins SET used_at = ? WHERE used_at > ?', now, now + WRITE_MS);
        write('DELETE FROM web_sign_ins WHERE used_at < ? AND digest NOT IN (SELECT value FROM json_each(?))', now - UNUSED_MS, JSON.stringify([...inUse.keys()]));
    } catch { /* the next sign-in does it */ }
    return token;
}

/** The sign-in this word stands for, while it lasts. Read each time, so an ended one is refused at the next request. */
export function find(token: string): WebSignIn | null {
    const id = digest(token);
    if (ended.has(id)) return null;
    const row = sqlite.getDb().prepare<[string], WebSignIn>('SELECT user_id, epoch, used_at FROM web_sign_ins WHERE digest = ?').get(id);
    return row && clock() - Math.max(row.used_at, inUse.get(id) ?? 0) < UNUSED_MS ? row : null;
}

let triedAt = -Infinity;
/** It was used now. A database that cannot be written to is asked again a minute later at the soonest: each try can hold up every stream. */
export function used(token: string, row: WebSignIn): void {
    const now = clock();
    if (Math.abs(now - row.used_at) < WRITE_MS) return; // (a time still to come was written by a clock that was wrong)
    const id = digest(token);
    if (Math.abs(now - triedAt) >= MIN) {
        try {
            write('UPDATE web_sign_ins SET used_at = ? WHERE digest = ?', now, id);
            inUse.delete(id);
            return;
        } catch (err) {
            triedAt = now;
            console.warn('[Auth] When a sign-in was last used was not written down:', (err as Error).message);
        }
    }
    inUse.set(id, now);
}

/** Signing out. `other`: a good token of another kind, which has no row: refused until the server restarts. */
export function end(token: string, other = false): void {
    const id = digest(token);
    if (ended.has(id)) return;
    if (!other && !sqlite.getDb().prepare('SELECT 1 FROM web_sign_ins WHERE digest = ?').get(id)) return; // anyone may ask: nothing is kept or written for a made-up word
    ended.add(id);
    inUse.delete(id);
    if (!other) sweep(id);
}
export const isEnded = (token: string): boolean => ended.size > 0 && ended.has(digest(token));
/** Delete a signed-out row, and go on trying each minute while the database cannot be written to. */
function sweep(...ids: string[]): void {
    try {
        for (const id of ids) { write('DELETE FROM web_sign_ins WHERE digest = ?', id); ended.delete(id); left.delete(id); }
    } catch (err) {
        for (const id of ids) if (ended.has(id)) left.add(id);
        console.warn('[Auth] A signed-out sign-in is refused, and deleted once the database can be written to:', (err as Error).message);
        sweeping ??= setTimeout(() => { sweeping = null; sweep(...left); }, MIN).unref();
    }
}
