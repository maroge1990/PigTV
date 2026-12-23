// A provider's channels and categories written to the library, and taken out of it (syncService.mts reads them).
import { getDb } from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import { stripUrls } from '../redact.mts';
import { stripBadgeSuffix } from './textCleanup.mts';
import { bumpLineupRev } from './libraryRev.mts';
import { stableChannelId, providerStreamId } from './stableIds.mts';
import type { Source } from './providerFields.mts';
import * as xtreamApi from './xtreamApi.mts';
import * as m3uParser from './m3uParser.mts';
import * as backupChannels from './backupChannels.mts';
import * as feedCheck from './feedCheck.mts';
import * as importFilters from './importFilters.mts';
import * as rawChannels from './rawChannels.mts';
import { backupLinesKey } from './syncChecks.mts';
import { createRequire } from 'node:module';

// Modules loaded when first needed, not at start-up.
const lazyRequire = createRequire(import.meta.url);

/**
 * 0170: a source that is a primary (again) has no backup rows.
 */
export function dropBackupRows(sourceId: number) {
    const n = backupChannels.removeFor(sourceId);
    feedCheck.forget(sourceId, 'backup'); // I-7
    // I-7: and its size, so a later return as a backup is not held against the list it had before
    getDb().prepare('DELETE FROM meta WHERE key = ?').run(backupLinesKey(sourceId));
    if (n > 0) console.log(`[Sync] Removed ${n} backup channels of source ${sourceId} (it is a primary now)`);
}

/**
 * 0170: a source that became a backup keeps nothing in the library. Returns whether
 * anything was removed (then the library, and the channel numbers, have changed).
 */
export function dropLibraryRows(sourceId: number) {
    const db: Db = getDb();
    const items = db.prepare('DELETE FROM playlist_items WHERE source_id = ?').run(sourceId).changes;
    const cats = db.prepare('DELETE FROM categories WHERE source_id = ?').run(sourceId).changes;
    bumpLineupRev(); // 0894
    feedCheck.forget(sourceId, 'playlist');
    if (items + cats === 0) return false;
    console.log(`[Sync] Removed ${items} channels and ${cats} categories of source ${sourceId} from the library (it is a backup now)`);
    return true;
}

/**
 * 0183: for an M3U backup whose login is known (its playlist header, a stream address or
 * its get.php address), read the provider's whole Xtream list and append the channels the
 * playlist does not carry: name, category and guide id as the provider gives them, the
 * stream address built from the login. The playlist's own rows are left as they are (they
 * carry the EPGenius ids). Returns the raw rows for provider_raw_channels, or null when
 * there is no login or the provider could not be read (then the playlist alone is used).
 */
export async function addUnlistedChannels(source: Source, rows: any[]) {
    const accounts = lazyRequire('./providerAccounts.mts');
    const login = accounts.deriveLogin(source) || rows.map((r: any) => accounts.loginFromStreamUrl(r.urlData)).find(Boolean);
    if (!login) return null;
    try {
        const api = new xtreamApi.XtreamApi(login.url, login.username, login.password);
        const cats = await api.getLiveCategories();
        const streams = await api.getLiveStreams();
        if (!Array.isArray(streams) || !streams.length) throw new Error('no channel list');
        const names = new Map((Array.isArray(cats) ? cats : []).map(c => [String(c.category_id), c.category_name]));
        const listed = new Set(rows.map((r: any) => r.streamId));
        let added = 0;
        for (const s of streams) {
            if (!s || s.stream_id == null || listed.has(String(s.stream_id))) continue;
            listed.add(String(s.stream_id));
            rows.push({
                streamId: String(s.stream_id),
                name: stripBadgeSuffix(s.name) || `Channel ${s.stream_id}`,
                categoryId: s.category_id == null ? null : String(s.category_id),
                categoryName: names.get(String(s.category_id)) || null,
                tvgId: s.epg_channel_id || null,
                logo: s.stream_icon || null,
                urlData: api.buildStreamUrl(s.stream_id, 'live', 'ts'),
                listed: false // #15: not in the playlist, so not a channel this provider would have as the primary
            });
            added++;
        }
        console.log(`[Sync] Backup ${source.name}: ${added} channels the playlist leaves out were added from the provider's own list`);
        return rawChannels.toRows(cats, streams);
    } catch (e) {
        console.warn(`[Sync] The provider's own list for ${source.name} could not be read, using the playlist alone: ${stripUrls(e && (e as Error).message, [source.url])}`);
        return null;
    }
}

/**
 * 0170: the id overlay of a backup: an EPGenius M3U whose tvg-ids are copied onto the raw
 * list by stream id. Returns Map(stream id -> tvg-id). A failure is logged (redacted, no
 * URL) and is not fatal: the overlay values the rows already have are kept.
 */
export async function fetchOverlay(source: Source) {
    try {
        const map = new Map();
        for await (const batch of m3uParser.fetchAndParseStreaming(source.idOverlayUrl!)) {
            for (const ch of batch.channels) {
                const id = providerStreamId(ch.url);
                const tvg = backupChannels.realTvgId(ch);
                if (id && tvg) map.set(id, tvg);
            }
        }
        return map;
    } catch (e) {
        console.warn(`[Sync] Overlay for ${source.name} failed, keeping the previous ids: ${stripUrls(e && (e as Error).message, [source.url, source.idOverlayUrl])}`);
        return backupChannels.overlayOf(source.id);
    }
}

/**
 * Batch save categories
 */
export async function saveCategories(sourceId: number, type: string, categories: any[]) {
    if (!categories || categories.length === 0) return;
    console.log(`[Sync] Saving ${categories.length} ${type} categories for source ${sourceId}...`);
    const db: Db = getDb();
    const stmt = db.prepare(`
        INSERT INTO categories (id, source_id, category_id, type, name, sort_order, data)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            sort_order = excluded.sort_order,
            data = excluded.data
    `);

    const insertBatch = db.transaction((batch: any[]) => {
        for (const cat of batch) {
            const catId = cat.category_id; // standard xtream field
            const name = cat.category_name;
            const id = `${sourceId}:${catId}`;
            stmt.run(id, sourceId, String(catId), type, name,
                Number.isFinite(cat.sort_order) ? cat.sort_order : null, JSON.stringify(cat));
        }
    });

    // Reduced batch size for better event loop interleaving
    const BATCH_SIZE = 100;
    for (let i = 0; i < categories.length; i += BATCH_SIZE) {
        insertBatch(categories.slice(i, i + BATCH_SIZE));
        bumpLineupRev(); // 0894: committed; the guide's index must not serve the old lineup
        // Yield to event loop between batches to allow other requests
        await new Promise(resolve => setImmediate(resolve));
    }

    console.log(`[Sync] Saved ${categories.length} ${type} categories`);
}

/**
 * Batch save live streams
 * Also purges stale entries that no longer exist in the source (unless skipPurge is true)
 * @param {number} sourceId - Source ID
 * @param {string} type - Type of items (always 'live')
 * @param {Array} items - Items to save
 * @param {Object} options - Options { skipPurge: boolean }
 * @returns {Set} Set of synced IDs (for external purge if skipPurge was true)
 */
export async function saveStreams(sourceId: number, type: string, items: any[], options: { skipPurge?: boolean } = {}) {
    if (!items || items.length === 0) return new Set();
    const db: Db = getDb();
    const { skipPurge = false } = options;

    // Collect all IDs we're syncing
    const syncedIds = new Set();

    const stmt = db.prepare(`
        INSERT INTO playlist_items (
            id, source_id, item_id, type, name, category_id,
            stream_icon, stream_url, sort_order, data, stable_id, tvg_id
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            category_id = excluded.category_id,
            stream_icon = excluded.stream_icon,
            sort_order = excluded.sort_order,
            data = excluded.data,
            -- Rewritten every sync: the position moves, the identity does not,
            -- so a row that changes position must not keep a stale identity.
            stable_id = excluded.stable_id,
            tvg_id = excluded.tvg_id
    `);

    const insertBatch = db.transaction((batch: any[]) => {
        for (const item of batch) {
            const itemId = item.stream_id;
            // 0138: the Xtream path too (the M3U parser already strips it).
            const name = stripBadgeSuffix(item.name) || `Channel ${item.stream_id}`;
            const catId = item.category_id;
            const icon = item.stream_icon;

            const id = `${sourceId}:${itemId}`;
            syncedIds.add(id);

            stmt.run(
                id,
                sourceId,
                String(itemId),
                type,
                name,
                String(catId),
                icon,
                null, // Direct URL not stored for Xtream usually, built on fly
                item.sort_order || null,
                JSON.stringify(item),
                // What this channel is, as opposed to where it sits. From the
                // URL for an M3U row (it carries the provider's stream id), and
                // from the item id itself for an Xtream row, whose id already IS
                // that stream id and so never moved in the first place.
                stableChannelId(item.stream_url || null)
                    || (/^\d+$/.test(String(itemId)) ? `s${itemId}` : null),
                // The EPG channel id, wherever this item's shape carries it: M3U
                // rows set tvgId (see below); Xtream's raw JSON uses
                // epg_channel_id. Read straight from the source item rather than
                // round-tripping through JSON so this is filled at ingest, not
                // only by the startup backfill.
                item.tvgId || item.epg_channel_id || null
            );
        }
    });

    // Reduced batch size for better event loop interleaving
    const BATCH_SIZE = 100;
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
        insertBatch(items.slice(i, i + BATCH_SIZE));
        bumpLineupRev(); // 0894: committed; the guide's index must not serve the old lineup
        // Yield to event loop between batches to allow other requests
        await new Promise(resolve => setImmediate(resolve));
    }

    // Purge stale entries (skip if doing batch sync like M3U)
    if (!skipPurge && syncedIds.size > 0) {
        await purgeStaleItems(sourceId, type, syncedIds);
    }

    console.log(`[Sync] Saved ${items.length} ${type} items`);
    return syncedIds;
}

/**
 * S2 (0240): the purge is where an excluded group's rows are deleted. A group that became
 * protected while this sync ran (a favourite or a schedule added since it filtered) keeps the
 * rows it has: they are added to the ids kept. Returns the set to keep.
 */
export function keepBlocked(sourceId: number, excluded: Set<string> | null | undefined, syncedIds: any) {
    const { blocked } = importFilters.applicable(sourceId, excluded);
    if (blocked.length === 0) return syncedIds;
    const keep = new Set(syncedIds);
    const rows = getDb().prepare<unknown[], { id: number }>(`SELECT id FROM playlist_items WHERE source_id = ? AND type = 'live' AND category_id = ?`);
    for (const b of blocked) for (const r of rows.all(sourceId, b.id)) keep.add(r.id);
    return keep;
}

/**
 * Purge stale items that are no longer in the source
 * @param {number} sourceId - Source ID
 * @param {string} type - Type of items (live, movie, series)
 * @param {Set} syncedIds - Set of IDs that should be kept
 */
export async function purgeStaleItems(sourceId: number, type: string, syncedIds: any, { allowEmpty = false } = {}) {
    if (!syncedIds || (syncedIds.size === 0 && !allowEmpty)) return;

    const db: Db = getDb();
    db.exec('CREATE TEMP TABLE IF NOT EXISTS synced_ids (id TEXT PRIMARY KEY)');
    db.exec('DELETE FROM synced_ids');

    const insertTemp = db.prepare('INSERT OR IGNORE INTO synced_ids (id) VALUES (?)');
    const insertTempBatch = db.transaction((ids: any) => {
        for (const id of ids) {
            insertTemp.run(id);
        }
    });
    insertTempBatch([...syncedIds]);

    const deleteStmt = db.prepare(`
        DELETE FROM playlist_items 
        WHERE source_id = ? AND type = ? 
        AND id NOT IN (SELECT id FROM synced_ids)
    `);
    const deleted = deleteStmt.run(sourceId, type);
    bumpLineupRev(); // 0894

    if (deleted.changes > 0) {
        console.log(`[Sync] Purged ${deleted.changes} stale ${type} items`);
    }
}
