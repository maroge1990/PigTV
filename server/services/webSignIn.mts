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
const START = 'web_';

/** `epoch`: the account's sessionEpoch when it was made; a new password ends it (auth.mts). */
export interface WebSignIn { user_id: number; epoch: number; used_at: number }

const digest = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');
export const isOne = (token: string): boolean => token.startsWith(START);

let clock = (): number => Date.now();
/** Tests: another clock (none: the real one). */
export function _setClock(fn?: () => number): void { clock = fn ?? (() => Date.now()); }

/** A new sign-in: the word for the browser. Those that have ended are cleared away with it. */
export function start(user: Pick<User, 'id' | 'sessionEpoch'>): string {
    const token = START + crypto.randomBytes(32).toString('base64url'), now = clock(), db = sqlite.getDb();
    db.transaction(() => {
        db.prepare('DELETE FROM web_sign_ins WHERE used_at < ?').run(now - UNUSED_MS);
        db.prepare('INSERT INTO web_sign_ins (digest, user_id, epoch, created_at, used_at) VALUES (?, ?, ?, ?, ?)').run(digest(token), user.id, user.sessionEpoch || 0, now, now);
    })();
    return token;
}

/** The sign-in this word stands for, while it lasts. Read each time, so an ended one is refused at the next request. */
export function find(token: string): WebSignIn | null {
    const row = sqlite.getDb().prepare<[string], WebSignIn>('SELECT user_id, epoch, used_at FROM web_sign_ins WHERE digest = ?').get(digest(token));
    return row && clock() - row.used_at < UNUSED_MS ? row : null;
}

let triedAt = -Infinity;
/** It was used now. A database that cannot be written to is asked again a minute later at the soonest: each try can hold up every stream. */
export function used(token: string, row: WebSignIn): void {
    const now = clock();
    if (now - row.used_at < WRITE_MS || Math.abs(now - triedAt) < 60_000) return;
    try {
        sqlite.withShortWait(() => sqlite.getDb().prepare('UPDATE web_sign_ins SET used_at = ? WHERE digest = ?').run(now, digest(token)));
    } catch (err) {
        triedAt = now;
        console.warn('[Auth] When a sign-in was last used was not written down:', (err as Error).message);
    }
}

/** Signing out. */
export function end(token: string): void {
    sqlite.getDb().prepare('DELETE FROM web_sign_ins WHERE digest = ?').run(digest(token));
}
