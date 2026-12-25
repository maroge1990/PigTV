/**
 * A provider's raw Xtream channel rows (0178, multi-provider P9).
 *
 * Every provider is Xtream underneath. Whatever its role (primary or backup) and however it is
 * connected (Xtream, or an EPGenius M3U whose stream URLs carry the provider's stream id), its
 * `player_api.php` gives each stream id's raw name, raw `epg_channel_id` and raw category. The
 * linker compares those raw rows between providers (raw-name, raw-epg), so nothing here or there
 * depends on which provider is primary: a swap of roles keeps working.
 *
 * Table `provider_raw_channels(source_id, stream_id, name, epg_channel_id, category_name)`:
 *   - an Xtream backup's rows are written from the very fetch that fills backup_channels;
 *   - every other source is fetched once after a successful sync, when a backup exists
 *     (none: nothing is fetched, exactly as before) and when the first backup appears.
 * A failed fetch is logged (redacted, never a URL or login) and never fails a sync: the previous
 * rows stay. Only rows that differ are written, in slices (channelRows.mts).
 */
import * as sqlite from '../db/sqlite.mts';

const SUMMARY_TTL_MS = 3600e3;
const stats = { summaries: 0 }; // tests: how many times the summary was asked for
let summaryCache: { at: number; rows: any[] } | null = null; // #129: { at, rows } of archiveSummary
import { rawFeed } from './channelMatch.mts';
import { bringTo, text } from './channelRows.mts';
import * as redactApi from '../redact.mts';
import { XtreamApi } from './xtreamApi.mts';
import { createRequire } from 'node:module';

const { getDb } = sqlite;
const { redact } = redactApi;

// Modules loaded when first needed, not at start-up, as before (they are not converted yet).
const lazyRequire = createRequire(import.meta.url);

/** Xtream's catch-up flag as days (tv_archive 1 + tv_archive_duration; 1 when no duration is given), else 0. */
function archiveDaysOf(s: any) {
    if (Number(s.tv_archive) !== 1) return 0;
    const days = Math.floor(Number(s.tv_archive_duration));
    return Number.isFinite(days) && days > 0 ? Math.min(days, 365) : 1;
}

function toRows(cats: any, streams: any) {
    const names = new Map((Array.isArray(cats) ? cats : []).map(c => [String(c.category_id), c.category_name]));
    const rows = [];
    for (const s of Array.isArray(streams) ? streams : []) {
        if (!s || s.stream_id == null) continue;
        rows.push({
            streamId: String(s.stream_id),
            name: s.name == null ? null : String(s.name),
            epg: s.epg_channel_id ? String(s.epg_channel_id) : null,
            category: names.get(String(s.category_id)) || null,
            archiveDays: archiveDaysOf(s)
        });
    }
    return rows;
}

/** Make a source's raw rows these (channelRows.mts); of two with the same stream id the last counts. Resolves how many changed. */
async function replaceAll(sourceId: number, rows: any[]) {
    const values = new Map(rows.map((r): [string, (string | number | null)[]] => [String(r.streamId), [text(r.name), text(r.epg), text(r.category), r.archiveDays || 0]]));
    try {
        const { written, removed } = await bringTo(sourceId, { table: 'provider_raw_channels', columns: ['name', 'epg_channel_id', 'category_name', 'archive_days'], values });
        // When it was read (archiveSummary): on one row, whatever changed.
        getDb().prepare(`UPDATE provider_raw_channels SET updated_at = ? WHERE source_id = ? AND stream_id = (SELECT MIN(stream_id) FROM provider_raw_channels WHERE source_id = ?)`)
            .run(Date.now(), sourceId, sourceId);
        return written + removed;
    } finally { summaryCache = null; }
}

function removeFor(sourceId: number) {
    summaryCache = null;
    return getDb().prepare('DELETE FROM provider_raw_channels WHERE source_id = ?').run(sourceId).changes;
}

function count(sourceId: number) {
    return getDb().prepare<unknown[], { c: number }>('SELECT COUNT(*) AS c FROM provider_raw_channels WHERE source_id = ?').get(sourceId)!.c;
}

/** Map(stream id -> { name, epg, category }) of one source. */
function loadMap(sourceId: number) {
    const map = new Map();
    for (const r of getDb().prepare<unknown[], { stream_id: string | number; name: string; epg_channel_id: string | null; category_name: string | null }>('SELECT stream_id, name, epg_channel_id, category_name FROM provider_raw_channels WHERE source_id = ?').all(sourceId)) {
        map.set(String(r.stream_id), { name: r.name, epg: r.epg_channel_id, category: r.category_name });
    }
    return map;
}

/** #610: loadMap, loadMapInSlices, a page at a time, `pace` asked between them. */
async function loadMapInSlices(sourceId: number, pace: () => Promise<void> | undefined) {
    const map = new Map();
    const page = getDb().prepare<[number, string], { stream_id: string; name: string; epg_channel_id: string | null; category_name: string | null }>(
        'SELECT stream_id, name, epg_channel_id, category_name FROM provider_raw_channels WHERE source_id = ? AND stream_id > ? ORDER BY stream_id LIMIT 2000');
    for (let after = ''; ;) {
        await pace();
        const rows = page.all(sourceId, after);
        for (const r of rows) map.set(String(r.stream_id), { name: r.name, epg: r.epg_channel_id, category: r.category_name });
        if (rows.length < 2000) return map;
        after = rows.at(-1)!.stream_id;
    }
}

/** One stream's raw row ({ name, epg, category }), or null when it is not known (one read by primary key). */
function rowOf(sourceId: number | string, streamId: string) {
    const r = getDb().prepare<unknown[], { name: string; epg_channel_id: string | null; category_name: string | null }>('SELECT name, epg_channel_id, category_name FROM provider_raw_channels WHERE source_id = ? AND stream_id = ?')
        .get(Number(sourceId), String(streamId));
    return r ? { name: r.name, epg: r.epg_channel_id, category: r.category_name } : null;
}

/**
 * Fetch and store one source's raw rows: one get_live_categories and one get_live_streams call.
 * Skipped (false) when no login can be derived. Never throws.
 */
async function fetchFor(source: any) {
    try {
        const login = lazyRequire('./providerAccounts.mts').deriveLogin(source);
        if (!login) return false;
        const api = new XtreamApi(login.url, login.username, login.password);
        const cats = await api.getLiveCategories();
        const streams = await api.getLiveStreams();
        if (!Array.isArray(streams) || !streams.length) throw new Error('no channel list');
        const rows = toRows(cats, streams);
        const changed = await replaceAll(source.id, rows);
        console.log(`[Raw] ${source.name}: ${rows.length} raw rows, ${changed} changed`);
        return true;
    } catch (err) {
        console.warn(`[Raw] Raw list of ${source && source.name} could not be read, keeping the last one: ${String(redact(err && (err as Error).message)).slice(0, 160)}`);
        return false;
    }
}

/** Fetch for every enabled stream source that has no raw rows yet (when the first backup appears). */
async function fetchMissing(sources: any[], exceptId: number | null = null) {
    for (const s of sources) {
        if (!s || s.type === 'epg' || !s.enabled || s.id === exceptId) continue;
        if (count(s.id) === 0) await fetchFor(s);
    }
}

/**
 * For the Status page: per provider with raw rows, how many streams it lists and how many the
 * provider flags for catch-up (and the longest archive). Answers "does any provider offer
 * catch-up?" from data the sync already fetches.
 */
function archiveSummary(now = Date.now()) {
    stats.summaries++;
    // #129 (0369): on production's ~150,000 raw rows this scan took ~100 ms of the event loop, and Status asks every 5 s.
    // It changes only when a sync writes the rows (replaceAll/removeFor clear it); the hour bounds anything else.
    if (summaryCache && now - summaryCache.at < SUMMARY_TTL_MS) return summaryCache.rows.map((r: any) => ({ ...r }));
    const rows = getDb().prepare(`
        SELECT source_id AS sourceId, COUNT(*) AS streams,
               SUM(CASE WHEN archive_days > 0 THEN 1 ELSE 0 END) AS withArchive,
               MAX(archive_days) AS maxDays, MAX(updated_at) AS checkedAt
        FROM provider_raw_channels GROUP BY source_id ORDER BY source_id
    `).all();
    summaryCache = { at: now, rows };
    return rows.map((r: any) => ({ ...r }));
}

/** rawFeed of a stream as last read from the provider (rowOf); null when not known. */
function storedFeed(sourceId: number | string, streamId: string | null): string | null {
    if (streamId === null) return null;
    try { return rawFeed(rowOf(sourceId, streamId)); } catch { return null; }
}

/** The provider's stream id in a stable id (`s1562537` -> `1562537`), else null. */
const streamIdOf = (stableId: unknown): string | null => { const m = /^s(\d+)$/.exec(String(stableId || '')); return m ? m[1]! : null; };

export { toRows, replaceAll, removeFor, count, loadMap, loadMapInSlices, rowOf, fetchFor, fetchMissing, archiveSummary, archiveDaysOf, stats, storedFeed, streamIdOf };
