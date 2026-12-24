import { randomUUID } from 'node:crypto';
import { getDb } from '../db/sqlite.mts';

const KEY = 'server_id';

/**
 * This installation's lasting id (`serverId` in /api/info, #645): made once and kept in the database, so it survives an
 * update and goes with a backup. It means "the same data", not "the same machine": a copy of the database has it too.
 */
export function serverId(): string {
    const db = getDb();
    const kept = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?');
    const row = kept.get(KEY);
    if (row) return row.value;
    // Two first calls end with one id: only the first insert counts, and both read it.
    db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(KEY, randomUUID());
    return kept.get(KEY)!.value;
}
