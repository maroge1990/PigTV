/**
 * The channel store of a backup provider (0170, multi-provider brief 2.3).
 *
 * A backup is list-only: its channels live in `backup_channels`, never in
 * `playlist_items` or `categories`, so the library, guide, channel numbers,
 * sport and EPG matching cannot see them. `url_data` (an M3U backup's stream URL,
 * which contains the login) is read only by the resolver, through streamUrlData():
 * nothing here returns it to a route.
 */
import * as sqlite from '../db/sqlite.mts';

const { getDb } = sqlite;

/** The M3U entry's tvg-id, or null when the parser made one up from the name (parseExtinf). */
type Overlay = Map<string, string>;

function realTvgId(entry: any) {
    const id = entry && entry.tvgId;
    if (!id) return null;
    const made = entry.name ? String(entry.name).toLowerCase().replace(/\s+/g, '_') : null;
    return id === made ? null : id;
}

/** The rows a source has, keyed by stream id -> overlay_tvg_id (for keeping the last overlay). */
function overlayOf(sourceId: number) {
    const map = new Map();
    const rows = getDb().prepare<unknown[], { stream_id: string; overlay_tvg_id: string }>('SELECT stream_id, overlay_tvg_id FROM backup_channels WHERE source_id = ? AND overlay_tvg_id IS NOT NULL').all(sourceId);
    for (const r of rows) map.set(r.stream_id, r.overlay_tvg_id);
    return map;
}

/** Replace all of a source's rows in one transaction (a throw leaves the old rows). */
function replaceAll(sourceId: number, rows: any[], overlay: Overlay | null | undefined) {
    const db = getDb();
    const now = Date.now();
    const insert = db.prepare(`
        INSERT OR IGNORE INTO backup_channels
            (source_id, stream_id, name, category_id, category_name, tvg_id, overlay_tvg_id, logo, url_data, updated_at, listed)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.transaction(() => {
        db.prepare('DELETE FROM backup_channels WHERE source_id = ?').run(sourceId);
        for (const r of rows) {
            insert.run(sourceId, r.streamId, r.name, r.categoryId, r.categoryName, r.tvgId,
                (overlay && overlay.get(r.streamId)) || null, r.logo, r.urlData, now, r.listed === false ? 0 : 1);
        }
    })();
}

function removeFor(sourceId: number) {
    return getDb().prepare('DELETE FROM backup_channels WHERE source_id = ?').run(sourceId).changes;
}

function count(sourceId: number) {
    return getDb().prepare<unknown[], { c: number }>('SELECT COUNT(*) AS c FROM backup_channels WHERE source_id = ?').get(sourceId)!.c;
}

/** For the admin manual pick: never url_data. */
function search(sourceId: number, term: string, limit: number) {
    const n = Math.min(Math.max(parseInt(limit as unknown as string, 10) || 50, 1), 200);
    const q = String(term || '').trim();
    const cols = 'stream_id, name, category_name, tvg_id, overlay_tvg_id';
    if (!q) {
        return getDb().prepare(`SELECT ${cols} FROM backup_channels WHERE source_id = ? ORDER BY name COLLATE NOCASE, stream_id LIMIT ?`).all(sourceId, n);
    }
    const like = `%${q.replace(/[\\%_]/g, m => '\\' + m)}%`;
    return getDb().prepare(`
        SELECT ${cols} FROM backup_channels
        WHERE source_id = @s AND (name LIKE @l ESCAPE '\\' OR category_name LIKE @l ESCAPE '\\'
            OR tvg_id LIKE @l ESCAPE '\\' OR overlay_tvg_id LIKE @l ESCAPE '\\' OR stream_id = @q)
        ORDER BY name COLLATE NOCASE, stream_id LIMIT @n
    `).all({ s: sourceId, l: like, q, n });
}

export { realTvgId, overlayOf, replaceAll, removeFor, count, search };
