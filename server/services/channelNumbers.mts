/**
 * Channel numbers (0117, roadmap X2.1, docs/CLIENT-CONTRACT.md C-A).
 *
 * Every visible live channel has a number: a positive integer, unique across
 * the server, persisted in `channel_numbers` and keyed by the channel's
 * identity (source + stable_id, else item_id), never by its position, so the
 * provider reordering its playlist does not renumber anything.
 *
 *   - The first assignment follows the current guide order (1, 2, 3...).
 *   - A channel that appears later gets the next free number: one past the
 *     highest number held (reserved numbers included), so a new channel never
 *     takes a number a viewer may still remember for another channel.
 *   - A channel that stops being visible (gone from the playlist, or hidden)
 *     keeps its number for RESERVE_MS; if it comes back in that time it gets
 *     the same number, and after it the number is released.
 *   - The admin can renumber (PUT /api/lineup/numbers, routes/lineup.mts).
 *
 * Assignment runs when a sync completes, after a hide/show, and lazily on the
 * first library request when the table is still empty (an upgraded server
 * whose sources are fresh does not sync on startup).

 */
import * as sqlite from '../db/sqlite.mts';
import * as libraryRev from './libraryRev.mts';
import type { Db } from '../db/types.mts';

const { getDb } = sqlite;
const { bumpLibraryRev } = libraryRev;

export const RESERVE_MS = 30 * 24 * 60 * 60 * 1000;

// Sorts a channel with no number after every numbered one.
export const NUMBER_SENTINEL = 999999999;

// The identity a number is keyed on - the favourites' identity rule.
export const CHANNEL_KEY_SQL = 'COALESCE(p.stable_id, p.item_id)';

// LEFT JOIN that gives a playlist_items row `p` its number as `n.number`.
export const NUMBER_JOIN = `LEFT JOIN channel_numbers n
    ON n.source_id = p.source_id AND n.channel_key = ${CHANNEL_KEY_SQL}`;

// A provider's own "(Backup)" feed that is linked to the channel it backs up (a *sibling*,
// channelLinks.mts): failover plays it when the main one fails, so listing it as well only
// doubles the channel - and channel warming would warm the backup instead of the next
// channel. One without a usable link stays visible (it is the only way to reach it).
export const LINKED_SIBLING_SQL = `EXISTS (
    SELECT 1 FROM channel_links l
    WHERE l.backup_source_id = p.source_id AND l.primary_source_id = p.source_id
      AND l.backup_stream_id = ${CHANNEL_KEY_SQL} AND l.method = 'sibling'
      AND l.status IN ('auto', 'approved', 'manual')
)`;

// A listed live channel: not hidden itself, nor in a hidden category. What the linker
// (channelLinks.mts) works from: it must see a sibling it has linked, or the next relink
// would drop that link (0205).
export const LISTED_SQL = `p.type = 'live' AND p.is_hidden = 0 AND NOT EXISTS (
    SELECT 1 FROM categories c
    WHERE c.source_id = p.source_id AND c.type = p.type
      AND c.category_id = p.category_id AND c.is_hidden = 1
)`;

// A backup's channels are in the library only while it is about to be the primary, or has just been it (providerPromotion.mts).
const PRIMARY_SQL = `p.source_id NOT IN (SELECT id FROM app_sources WHERE json_extract(data, '$.role') = 'backup')`;

// The provider is the primary, and switched on. A disabled one's channels are out of every list until it is enabled again (Mark, 21 Dec);
// their favourites, numbers, hidden choices and links stay, so all of it is back at once.
export const PROVIDER_ON_SQL = `p.source_id NOT IN (SELECT id FROM app_sources WHERE json_extract(data, '$.enabled') = 0) AND ${PRIMARY_SQL}`;

/** The ids of the providers switched off now, ascending. */
export function disabledProviders(db: Db = getDb()): number[] {
    return db.prepare<[], { id: number }>("SELECT id FROM app_sources WHERE json_extract(data, '$.enabled') = 0 ORDER BY id").all().map(r => r.id);
}

/** The ids of the providers whose channels are in no list now: switched off, or a backup (PROVIDER_ON_SQL), ascending. */
export function unlistedProviders(db: Db = getDb()): number[] {
    return db.prepare<[], { id: number }>("SELECT id FROM app_sources WHERE json_extract(data, '$.enabled') = 0 OR json_extract(data, '$.role') = 'backup' ORDER BY id").all().map(r => r.id);
}

// A channel that keeps its number: listed, and not a linked sibling, whether or not its provider is on.
export const NUMBERED_SQL = `${LISTED_SQL} AND NOT ${LINKED_SIBLING_SQL} AND ${PRIMARY_SQL}`;

// A visible live channel (guide, channel list, search, sport): one of those whose provider is on.
export const VISIBLE_SQL = `${NUMBERED_SQL} AND ${PROVIDER_ON_SQL}`;

// The guide's order before numbers (library.js GUIDE_ORDER_BY).
const GUIDE_ORDER_SQL = 'ORDER BY COALESCE(p.sort_order, 999999999) ASC, p.name ASC, p.id ASC';

/** What an assignment did: the visible channels, and the numbers given out and released. */
export interface Assignment { visible: number; assigned: number; released: number }

interface KeyRow { source_id: number; channel_key: string }

/**
 * Bring the table up to date with what is visible now (a disabled provider's channels count: they keep their numbers). Returns counts; bumps
 * library_rev when a number was given out or released.
 */
export function assignChannelNumbers({ now = Date.now() }: { now?: number } = {}): Assignment {
    const db: Db = getDb();
    const run = db.transaction((): Assignment => {
        const visible = db.prepare<[], KeyRow & { item_id: string }>(`
            SELECT p.source_id, p.item_id, ${CHANNEL_KEY_SQL} AS channel_key
            FROM playlist_items p
            WHERE ${NUMBERED_SQL}
            ${GUIDE_ORDER_SQL}
        `).all();
        const existing = new Set(db.prepare<[], KeyRow>('SELECT source_id, channel_key FROM channel_numbers').all()
            .map(r => `${r.source_id}\u0000${r.channel_key}`));
        let max = db.prepare<[], { m: number | null }>('SELECT MAX(number) AS m FROM channel_numbers').get()!.m || 0;

        const touch = db.prepare('UPDATE channel_numbers SET last_seen = ? WHERE source_id = ? AND channel_key = ?');
        const insert = db.prepare(`
            INSERT INTO channel_numbers (source_id, channel_key, item_id, number, last_seen) VALUES (?, ?, ?, ?, ?)
        `);

        const seen = new Set<string>();
        let assigned = 0;
        for (const r of visible) {
            const k = `${r.source_id}\u0000${r.channel_key}`;
            if (seen.has(k)) continue; // cross-listed: one channel, one number
            seen.add(k);
            if (existing.has(k)) {
                touch.run(now, r.source_id, r.channel_key);
            } else {
                insert.run(r.source_id, r.channel_key, r.item_id, ++max, now);
                assigned++;
            }
        }
        const released = db.prepare('DELETE FROM channel_numbers WHERE last_seen < ?').run(now - RESERVE_MS).changes;
        return { visible: seen.size, assigned, released };
    });
    const result = run();
    if (result.assigned || result.released) bumpLibraryRev();
    return result;
}

/** Assign once if nothing has been numbered yet (the lazy path). Never throws. */
export function ensureChannelNumbers(): void {
    try {
        const db: Db = getDb();
        if (db.prepare('SELECT 1 FROM channel_numbers LIMIT 1').get()) return;
        assignChannelNumbers();
    } catch (err) {
        console.error('[ChannelNumbers] Lazy assignment failed:', (err as Error).message);
    }
}

/** For call sites where numbering is a side effect that must not fail the request. */
export function refreshChannelNumbers(): Assignment | null {
    try {
        return assignChannelNumbers();
    } catch (err) {
        console.error('[ChannelNumbers] Assignment failed:', (err as Error).message);
        return null;
    }
}
