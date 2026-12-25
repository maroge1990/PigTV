/**
 * #679: the groups of channels on screen that are no longer in the provider's list, for the alert about them (alertSystem.mts).
 *
 * A group is gone when a whole new list has none of its channels under it and most of those that were shown in it are not
 * shown elsewhere either: one the provider renamed, or put together with another that is shown, has lost nothing. Kept in
 * `meta` (`groups_gone:<sourceId>`) for as long as it is news, and dropped when the group is back.
 */
import type { Db } from '../db/types.mts';
import { shownIn, type ShownGroup } from './hiddenChannels.mts';

/** `at`: the sync that found it gone. `channels`: how many of it were shown. */
export interface GoneGroup { id: string; name: string; channels: number; at: number }

const NEWS_MS = 2 * 24 * 60 * 60 * 1000;
const metaKey = (sourceId: number): string => `groups_gone:${sourceId}`;

/** Those found gone lately, oldest first. */
export function lately(db: Db, sourceId: number, now = Date.now()): GoneGroup[] {
    const row = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(metaKey(sourceId));
    return row ? (JSON.parse(row.value) as GoneGroup[]).filter(g => g.at > now - NEWS_MS) : [];
}

/** After a whole list was written and its hidden channels settled: what `before` showed that it no longer has. Returns the new ones. */
export function note(db: Db, sourceId: number, before: Map<string, ShownGroup>, now = Date.now()): GoneGroup[] {
    const listed = new Set(db.prepare<[number], { id: string }>(`SELECT DISTINCT category_id AS id FROM playlist_items WHERE source_id = ? AND type = 'live'`).all(sourceId).map(r => r.id));
    const known = lately(db, sourceId, now), still = known.filter(g => !listed.has(g.id));
    const missing = [...before].filter(([id]) => !listed.has(id));
    const shown = missing.length ? new Set([...shownIn(db, sourceId).values()].flatMap(g => g.channels)) : new Set();
    const gone = missing.filter(([, g]) => g.channels.filter(c => shown.has(c)).length * 2 < g.channels.length)
        .map(([id, g]): GoneGroup => ({ id, name: g.name, channels: g.channels.length, at: now }));
    if (still.length !== known.length || gone.length) {
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(metaKey(sourceId), JSON.stringify([...still.filter(g => !gone.some(n => n.id === g.id)), ...gone]));
    }
    return gone;
}
