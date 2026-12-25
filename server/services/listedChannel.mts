/**
 * #656: the channel a settings page means, where the list has it now.
 *
 * An M3U channel's id is its line in the provider's list (`pos_N`, stableIds.mts), so a page read before a sync can name
 * a position that holds another channel since. A page that sends the channel's `stableId` gets that channel wherever it
 * is; an M3U one that has none is known by its position and `name` together. Any other id is the provider's own and is
 * taken as it is.
 */
import type { Db } from '../db/types.mts';

/** The answer (409) when a channel sent by a page is not in the list as the page had it. Nothing was changed. */
export const LIST_CHANGED = {
    error: 'The provider has changed its channel list since this page was opened.', code: 'channel-list-changed'
};

/** How a page names a channel. Without `stableId` and `name` (an admin's own script) the position is taken as it is. */
export interface NamedChannel { sourceId: number; id: string; stableId?: unknown; name?: unknown }

/** The channel's item id now, or null when it is not in the list any more. */
export function listedNow(db: Db, { sourceId, id, stableId, name }: NamedChannel): string | null {
    const at = db.prepare<[number, string], { item_id: string; stable_id: string | null; name: string }>(`
        SELECT item_id, stable_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND item_id = ?`).get(sourceId, id);
    if (typeof stableId === 'string' && stableId) {
        if (at?.stable_id === stableId) return at.item_id;
        return db.prepare<[number, string], { item_id: string }>(`
            SELECT item_id FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ? ORDER BY sort_order, id LIMIT 1`)
            .get(sourceId, stableId)?.item_id ?? null;
    }
    if (typeof name === 'string' && at && /^pos_\d+$/.test(id) && (at.stable_id || at.name !== name)) return null;
    return at?.item_id ?? null;
}
