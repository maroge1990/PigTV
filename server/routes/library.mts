/**
 * Library API
 *
 * One shape for browsing channels, whatever the client. The existing
 * /api/proxy/xtream/* endpoints exist to emulate an Xtream provider, which is
 * a sensible internal detail and a poor thing to ask a TV app to speak. These
 * return what a client actually needs to draw a screen: a channel, where it
 * sits, and what is on it now.
 *
 * Paginated throughout, because 18,000 channels cannot be handed over in one
 * response to a device with a fraction of a desktop's memory.
 */

import express from 'express';
import type { Request } from 'express';
import type { Db } from '../db/types.mts';
const router = express.Router();
import * as auth from '../auth.mts';
import * as sqlite from '../db/sqlite.mts';
import { currentGuideVersion, currentLineupRev } from '../services/libraryRev.mts';
import * as logoCache from '../services/logoCache.mts';
import * as channelNumbers from '../services/channelNumbers.mts';
const { NUMBER_JOIN, NUMBER_SENTINEL } = channelNumbers;
import * as channelHealth from '../services/channelHealth.mts';
import * as epgMapping from '../services/epgMapping.mts';
import * as channelQuality from '../services/channelQuality.mts';
import * as channelMeasurements from '../services/channelMeasurements.mts';
import * as sportCategories from '../services/sportCategories.mts';
import * as guideCategories from '../services/guideCategories.mts';
import * as programmeFields from '../services/programmeFields.mts';
import * as librarySearch from '../services/librarySearch.mts';
import { likeAnywhere } from '../services/programmeSearch.mts';
import * as guideIndex from '../services/guideIndex.mts';
import * as epgLogoFallback from '../services/epgLogoFallback.mts';
import { createRequire } from 'node:module';

const { requireAuth, requireAdmin } = auth;
const { getDb } = sqlite;
const { applyLogoCache } = logoCache;
const { qualityLabel } = channelQuality;
const { fillMissingLogos } = epgLogoFallback;

// The longest programme the guide will still show when it began before the
// window. Every EPG query bounds start_time from below by this, because the
// index is (channel_id, start_time, end_time): with only "end_time > from" to go
// on, SQLite walks every programme a channel has ever had before the window
// (the whole feed - days of it) just to discard them. A programme that began
// more than a day earlier and is still running is not something a guide row
// can usefully show.
const MAX_PROGRAMME_MS = 24 * 60 * 60 * 1000;

// C-AB: a row not in a category the account (the parameter) hides from its Guide.
/** A channel of an answer, as the decorations read and add to it. */
type Channel = any;

const omitsHidden = (req: Request) => req.query.hidden === 'omit';
const HIDDEN_FOR_ACCOUNT_SQL = `NOT EXISTS (
    SELECT 1 FROM account_guide_categories g
    WHERE g.user_id = ? AND g.hidden = 1 AND g.source_id = p.source_id AND g.category_id = p.category_id
)`;

router.use(requireAuth);

// 0117: an upgraded server whose sources are fresh does not sync on startup, so
// the first library request numbers the channels if nothing has been numbered.
router.use((req, res, next) => { channelNumbers.ensureChannelNumbers(); next(); });

const clamp = (v: unknown, min: number, max: number, fallback: number) => {
    const n = parseInt(v as string, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
};

/**
 * Current and next programme for a set of tvg-ids, in one query rather than
 * one per channel.
 */
function nowNextFor(tvgIds: string[]): Record<string, { now: any; next: any }> {
    if (!tvgIds.length) return {};
    const db = getDb();
    const now = Date.now();
    const placeholders = tvgIds.map(() => '?').join(',');

    const rows = db.prepare(`
        SELECT channel_id, title, start_time, end_time
        FROM epg_live
        WHERE channel_id IN (${placeholders})
          AND start_time > ? AND end_time > ? AND start_time < ?
        ORDER BY channel_id ASC, start_time ASC
    `).all(...tvgIds, now - MAX_PROGRAMME_MS, now, now + 6 * 60 * 60 * 1000);

    const out: Record<string, { now: any; next: any }> = {};
    for (const r of rows as any[]) {
        const bucket = out[r.channel_id] || (out[r.channel_id] = { now: null, next: null });
        if (r.start_time <= now && r.end_time > now) {
            if (!bucket.now) {
                const span = r.end_time - r.start_time;
                bucket.now = {
                    title: programmeFields.titleOf(r.title),
                    startTime: r.start_time,
                    endTime: r.end_time,
                    progress: span > 0 ? Math.min(1, Math.max(0, (now - r.start_time) / span)) : 0
                };
            }
        } else if (r.start_time > now && !bucket.next) {
            bucket.next = { title: programmeFields.titleOf(r.title), startTime: r.start_time, endTime: r.end_time };
        }
    }
    return out;
}

function decorate(items: any[]) {
    const tvgIds: string[] = [];
    const parsed: Channel[] = items.map((row: any) => {
        let data: { tvgId?: string; epg_channel_id?: string } = {};
        try { data = JSON.parse(row.data || '{}'); } catch (e) { /* ignore */ }
        // 0134: the admin's EPG mapping wins over the playlist's tvg-id, for
        // now/next and the logo fallback alike.
        const tvgId = epgMapping.effectiveTvgId(row.source_id, row.stable_id, row.item_id,
            data.tvgId || data.epg_channel_id || null);
        if (tvgId) tvgIds.push(tvgId);
        return {
            id: row.item_id,
            sourceId: row.source_id,
            name: row.name,
            logo: row.stream_icon || null,
            category: row.category_id,
            tvgId,
            order: row.sort_order,
            // What the channel IS, so a favourite still matches after the provider
            // reorders the playlist. Additive to the response: a client that does not
            // know the field ignores it, and nothing existing changes shape.
            stableId: row.stable_id || null,
            // 0117 (C-A): the channel's number, or null if it has none.
            number: row.channel_number ?? null,
            // #265 (C-X): 'UHD' | 'FHD' | 'HD' | 'SD' | null, from the name.
            quality: qualityLabel(row.name)
        };
    });

    const guide = nowNextFor([...new Set(tvgIds)]);
    for (const ch of parsed) {
        const g = ch.tvgId ? guide[ch.tvgId] : null;
        ch.now = g?.now || null;
        ch.next = g?.next || null;
    }
    fillMissingLogos(parsed);
    // 0112: hand out our own cached path instead of the provider URL, for
    // /channels and /favourites (both go through decorate()).
    applyLogoCache(parsed);
    // #265 step 2 (D-65): `measured` { label, fps } where the audit or a play measured the channel.
    channelMeasurements.applyMeasured(parsed);
    return parsed;
}

/**
 * A guide channel row (C-A, C-X; #57's search answers the same shape) from a playlist_items row with its
 * `channel_number`, before the logo, health and measured decorations (decorateGuideChannels).
 */
function guideChannelRow(row: any) {
    // The indexed column first (0111 — filled at ingest and backfilled at
    // startup); JSON.parse `data` only for the rows that predate it, so a
    // guide page no longer parses JSON for every row just to find this.
    // 0134: the admin's EPG mapping wins over the playlist's tvg-id.
    const tvgId = epgMapping.rowTvgId(row.source_id, row);
    return {
        id: row.item_id,
        sourceId: row.source_id,
        name: row.name,
        logo: row.stream_icon || null,
        category: row.category_id,
        tvgId,
        // Additive: the same identity /channels and /favourites carry, so a
        // client can match a guide row to a favourite or a playback handle
        // without falling back to item_id (0096-0098's trap).
        stableId: row.stable_id || null,
        // 0117 (C-A): the channel's number, or null if it has none.
        number: row.channel_number ?? null,
        // #265 (C-X): 'UHD' | 'FHD' | 'HD' | 'SD' | null, from the name.
        quality: qualityLabel(row.name)
    };
}

/** The guide's decorations of its channel rows, in place: logos (EPG fallback, cache), health, measured quality. */
function decorateGuideChannels(channels: Channel[]) {
    fillMissingLogos(channels);
    applyLogoCache(channels);
    // 0133 (C-G): `health` ok | flaky | null, from the last 7 days' starts.
    channelHealth.applyHealth(channels);
    // #265 step 2 (D-65): `measured` { label, fps } where the audit or a play measured the channel.
    channelMeasurements.applyMeasured(channels);
    return channels;
}

/**
 * GET /api/library/categories[?all=1]
 * Visible categories with channel counts and (0146, C-H) `sport`: whether an admin marked the category as sport.
 * C-AB: in this account's order with the ones it hides left out (services/guideCategories.mts), the provider's order for an
 * account that never chose; `?all=1` lists every one, each with `hidden` and `position` (Settings › TV Guide › Categories).
 */
router.get('/categories', (req, res) => {
    try {
        res.json(guideCategories.list(req.user!.id, {
            all: req.query.all === '1' || req.query.all === 'true',
            isSport: sportCategories.isSport
        }));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * PUT /api/library/categories/sport  {sourceId, categoryId, sport}   (admin; 0146, C-H)
 * Marks or unmarks a live category as sport -> {success, sport}. Stored per
 * category, apart from anything a sync writes; bumps library_rev on a change.
 */
router.put('/categories/sport', requireAdmin, (req, res) => {
    const { sourceId, categoryId, sport } = req.body || {};
    const source = parseInt(sourceId, 10);
    if (!Number.isFinite(source) || categoryId === undefined || categoryId === null || categoryId === '') {
        return res.status(400).json({ error: 'sourceId and categoryId are required' });
    }
    if (typeof sport !== 'boolean') return res.status(400).json({ error: 'sport must be true or false' });
    try {
        const result = sportCategories.setSport(source, categoryId, sport);
        if (!result) return res.status(404).json({ error: 'No such live category' });
        res.json({ success: true, sport: result.sport });
    } catch (err) {
        console.error('[Library] sport category failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not save the sport category' });
    }
});

/** One page of the channel list in SQL: COUNT for `total`, then the page by OFFSET (a search, or no index: #481). */
function channelPageFromSql(db: Db, { category, search, offset, limit, userId }: { category: any; search: any; offset: number; limit: number; userId: number | string | undefined }) {
    // The one rule for a visible channel (channelNumbers.VISIBLE_SQL), linked siblings excluded.
    const where = [channelNumbers.VISIBLE_SQL];
    const params = [];
    if (category) { where.push('p.category_id = ?'); params.push(category); }
    // C-AB (1026): asked with hidden=omit, the list of All (no category, no search) leaves out the categories this
    // account hides. Not by default: the same list feeds Favourites and the web's Live games, which ignore hiding.
    else if (userId !== undefined) { where.push(HIDDEN_FOR_ACCOUNT_SQL); params.push(Number(userId)); }
    // #57: % and _ in what was typed are themselves, not wildcards.
    if (search) { where.push("p.name LIKE ? ESCAPE '\\'"); params.push(likeAnywhere(search)); }
    const clause = where.join(' AND ');
    const total = db.prepare<unknown[], { n: number }>(`SELECT COUNT(*) n FROM playlist_items p WHERE ${clause}`).get(...params)!.n;
    // The guide's order (id last), so a page reads the same whichever way it was found.
    const rows = db.prepare(`
        SELECT ${GUIDE_ROW_COLUMNS}
        FROM playlist_items p
        ${NUMBER_JOIN}
        WHERE ${clause}
        ${GUIDE_ORDER_BY}
        LIMIT ? OFFSET ?
    `).all(...params, limit, offset);
    return { total, rows };
}

/**
 * GET /api/library/channels?category=&search=&limit=&offset=
 * Visible channels in provider order, each with what is on now and next.
 */
router.get('/channels', (req, res) => {
    try {
        const db = getDb();
        const limit = clamp(req.query.limit, 1, 200, 50);
        const offset = clamp(req.query.offset, 0, 1e7, 0);
        const { category, search } = req.query;

        // #481: the page's ids and `total` from the guide's in-memory order, as /guide has them (0888): the web asks for
        // every page of the list at once, and counting and sorting the whole playlist for each one made the last wait
        // seconds. A search, or a page the index cannot answer exactly, is SQL as before.
        const hiddenSet = category || search || !omitsHidden(req) ? null : guideCategories.hiddenSet(req.user!.id);
        const page = guideIndexEnabled && !search && (!category || typeof category === 'string')
            ? guidePageFromIndex(db, { category, cursorKey: null, offset, limit, hidden: hiddenSet && hiddenSet.size ? hiddenSet : null }) : null;
        const { total, rows } = page ? { total: page.total, rows: page.rows.slice(0, limit) }
            : channelPageFromSql(db, { category, search, offset, limit, userId: hiddenSet ? req.user!.id : undefined });

        const channels = decorate(rows);
        // 0133 (C-G): `health` ok | flaky | null, from the last 7 days' starts.
        channelHealth.applyHealth(channels);

        // Mark favourites here rather than making the client ask separately. Matched
        // on the channel's identity so a favourite still lands after the provider
        // reorders the playlist - and so a channel cross-listed in two categories
        // shows as favourited in both, which is one channel and one star.
        const favRows = db.prepare<unknown[], { source_id: number; item_id: string; stable_id: string | null }>(`
            SELECT source_id, item_id, stable_id FROM favorites WHERE user_id = ? AND item_type = 'channel'
        `).all(String(req.user!.id));
        const favs = new Set();
        for (const f of favRows) {
            // Identity when the row has one. Its stored item_id is where the channel
            // sat when it was favourited, which after a reorder names something else -
            // adding that to the set would star the wrong channel.
            if (f.stable_id) favs.add(`${f.source_id}:${f.stable_id}`);
            else favs.add(`${f.source_id}:${f.item_id}`);
        }
        for (const ch of channels) {
            ch.favourite = favs.has(`${ch.sourceId}:${ch.id}`)
                || (ch.stableId ? favs.has(`${ch.sourceId}:${ch.stableId}`) : false);
        }

        // #490: the list this page was cut from. Pages that differ are of two lists: a channel can be in neither or both.
        res.json({ total, limit, offset, channels, revision: String(currentLineupRev()) });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * GET /api/library/favourites
 *
 * The same decorated shape as /channels. /api/favorites returns bare ids,
 * which would force a client to fetch favourites, then fetch every channel,
 * then stitch them together — exactly what these endpoints exist to avoid.
 */
router.get('/favourites', (req, res) => {
    try {
        const db = getDb();
        // Joined on the channel's identity, falling back to the stored item_id for
        // rows that predate identities. One row per identity because 845 of this
        // provider's 18 000 channels are listed in more than one category: without
        // it, favouriting one of them would show the same channel several times in
        // the favourites list. The row kept is the earliest in provider order, which
        // is where the channel appears in the guide.
        const rows = db.prepare(`
            SELECT p.item_id, p.source_id, p.name, p.stream_icon, p.category_id, p.sort_order, p.data, p.stable_id,
                   n.number AS channel_number
            FROM favorites f
            JOIN playlist_items p ON p.id = (SELECT id FROM (
                SELECT id, sort_order FROM playlist_items WHERE source_id = f.source_id AND type = 'live' AND stable_id = f.stable_id
                UNION ALL
                SELECT id, sort_order FROM playlist_items WHERE f.stable_id IS NULL AND source_id = f.source_id AND type = 'live' AND item_id = f.item_id
            ) ORDER BY sort_order IS NULL, sort_order, id LIMIT 1)
            ${NUMBER_JOIN}
            WHERE f.user_id = ? AND f.item_type = 'channel' AND ${channelNumbers.PROVIDER_ON_SQL}
            ORDER BY CASE WHEN p.sort_order IS NULL THEN 1 ELSE 0 END, p.sort_order ASC, p.name ASC, p.id ASC
        `).all(String(req.user!.id));
        // An old favourite with no identity can name another copy of a channel already here: the first in order is kept.
        const seen = new Set<string>();
        const once = rows.filter((r: any) => { const k = `${r.source_id}:${r.stable_id ?? r.item_id}`; return !seen.has(k) && !!seen.add(k); });

        res.json(decorate(once));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// The guide's total order: NULL sort_order (Xtream — unordered) sorts after
// every M3U position, then name, then id as a tiebreaker so the order is
// total even across ties — required for keyset (cursor) paging to line up
// exactly with OFFSET paging. Rather than a NULL-laden tuple compare (SQLite's
// row-value NULL semantics are awkward to keyset against), NULL sort_order is
// coalesced to a sentinel larger than any real playlist position.
// 0888 (#361): defined with the in-memory index of that order (services/guideIndex.mts).
const { GUIDE_SORT_KEY, GUIDE_ORDER_BY } = guideIndex;

// Modules loaded when first needed, not at start-up, as before (they are not converted yet).
const lazyRequire = createRequire(import.meta.url);
const GUIDE_ROW_COLUMNS = `p.item_id, p.source_id, p.name, p.stream_icon, p.category_id, p.sort_order, p.data, p.stable_id, p.tvg_id, p.id, ${GUIDE_SORT_KEY} AS sk,
                       n.number AS channel_number`;
let guideIndexEnabled = true; // tests compare the answers with and without it

/**
 * Opaque cursor: base64 of the last row's sort key, for keyset paging.
 * A cursor with `nk` (number key) is rejected (400) since channel numbers
 * are labels only and the guide is never ordered by number (0139).
 */
function encodeGuideCursor(row: any) {
    return Buffer.from(JSON.stringify({ sk: row.sk, name: row.name, id: row.id })).toString('base64');
}
function decodeGuideCursor(cursor: unknown) {
    try {
        const obj = JSON.parse(Buffer.from(String(cursor), 'base64').toString('utf8'));
        if (typeof obj.sk !== 'number' || typeof obj.name !== 'string' || typeof obj.id !== 'string') return null;
        // Reject cursors made when the guide was (incorrectly) ordered by number
        if (obj.nk !== undefined) return null;
        return obj;
    } catch {
        return null;
    }
}

/**
 * One guide page (limit + 1 rows, to know whether there is a next) from the index of the visible order, or null when
 * it cannot be answered exactly that way (then guidePageFromSql). A page whose rows are not all there any more, or not
 * visible, in the category or at the index's sort key (0894: the table moved before the revision did), drops the index
 * and is answered by SQL.
 */
function guidePageFromIndex(db: Db, { category, cursorKey, offset, limit, hidden }: { category: any; cursorKey: any; offset: number; limit: number; hidden: Set<string> | null }) {
    const found = guideIndex.page({ category: category || null, cursorKey, offset, take: limit + 1, hidden });
    if (!found) return null;
    if (!found.rows.length) return { total: found.total, rows: [] };
    const ids = found.rows.map((r: any) => r.id);
    const byId = new Map(db.prepare(`
        SELECT ${GUIDE_ROW_COLUMNS}, CASE WHEN ${channelNumbers.VISIBLE_SQL} THEN 1 ELSE 0 END AS visible_now
        FROM playlist_items p
        ${NUMBER_JOIN}
        WHERE p.id IN (${ids.map(() => '?').join(',')})
    `).all(...ids).map((r: any) => [r.id, r] as [unknown, any]));
    // 0894: the backstop. Every row still there, still visible, still in the category and still where the index has it.
    const rows: any[] = [];
    for (const want of found.rows) {
        const r = byId.get(want.id);
        if (!r || r.visible_now !== 1 || r.sk !== want.sk || r.name !== want.name
            || (category && r.category_id !== category)
            || (hidden && hidden.has(guideCategories.key(r.source_id, r.category_id)))) { guideIndex.invalidate(); return null; }
        delete r.visible_now;
        rows.push(r);
    }
    return { total: found.total, rows };
}

/** One guide page in SQL: COUNT for `total`, then the page by keyset cursor or OFFSET (the way before 0888). */
function guidePageFromSql(db: Db, { category, cursorKey, offset, limit, userId }: { category: any; cursorKey: any; offset: number; limit: number; userId: number | string | undefined }) {
    // The one rule for a visible channel (channelNumbers.VISIBLE_SQL), linked siblings excluded.
    const where = [channelNumbers.VISIBLE_SQL];
    const params = [];
    if (category) { where.push('p.category_id = ?'); params.push(category); }
    // C-AB: All leaves out the categories this account hides.
    else if (userId !== undefined) { where.push(HIDDEN_FOR_ACCOUNT_SQL); params.push(Number(userId)); }
    const clause = where.join(' AND ');

    const total = (db.prepare(`SELECT COUNT(*) n FROM playlist_items p WHERE ${clause}`).get(...params) as any).n;

    const pageWhere = [...where];
    const pageParams = [...params];
    if (cursorKey) {
        pageWhere.push(`(${GUIDE_SORT_KEY}, p.name, p.id) > (?, ?, ?)`);
        pageParams.push(cursorKey.sk, cursorKey.name, cursorKey.id);
    }
    const pageClause = pageWhere.join(' AND ');

    // Fetch one extra row (keyset mode) to know whether a next page exists,
    // without a separate COUNT. OFFSET mode keeps its exact old query shape.
    const rows = cursorKey
        ? db.prepare(`
            SELECT ${GUIDE_ROW_COLUMNS}
            FROM playlist_items p
            ${NUMBER_JOIN}
            WHERE ${pageClause}
            ${GUIDE_ORDER_BY}
            LIMIT ?
        `).all(...pageParams, limit + 1)
        : db.prepare(`
            SELECT ${GUIDE_ROW_COLUMNS}
            FROM playlist_items p
            ${NUMBER_JOIN}
            WHERE ${pageClause}
            ${GUIDE_ORDER_BY}
            LIMIT ? OFFSET ?
        `).all(...pageParams, limit + 1, offset);
    return { total, rows };
}

/**
 * GET /api/library/guide?start=&end=&category=&limit=&offset=|cursor=
 *
 * The grid: channels in provider order, each with its programmes across a
 * window. /channels gives now and next, which draws a tile but not a guide.
 *
 * Paginated by channel, not by programme — a client renders rows, and a row
 * that arrives without its programmes is worse than one that has not arrived.
 * The window is capped at 24 hours because the response grows with it and a
 * TV does not have a desktop's memory.
 *
 * 0111 (roadmap S1.3, guide API for scale): `limit` now goes up to 500 (was
 * 100), and an opaque `cursor` does keyset paging instead of OFFSET, which
 * degrades on a large table. `offset` still works exactly as before for
 * older clients; passing both prefers `cursor`. `nextCursor` is always
 * included so a client can switch onto keyset paging from either mode.
 */
router.get('/guide', (req, res) => {
    try {
        const db = getDb();
        const limit = clamp(req.query.limit, 1, 500, 25);
        const offset = clamp(req.query.offset, 0, 1e7, 0);
        const { category, cursor } = req.query;

        const now = Date.now();
        const start = parseInt(req.query.start as string, 10) || now;
        const requestedEnd = parseInt(req.query.end as string, 10) || (start + 3 * 60 * 60 * 1000);
        const end = Math.min(requestedEnd, start + 24 * 60 * 60 * 1000);

        let cursorKey = null;
        if (cursor) {
            cursorKey = decodeGuideCursor(cursor);
            if (!cursorKey) return res.status(400).json({ error: 'Invalid cursor' });
        }

        // 0888 (#361): the page's ids and `total` from the in-memory index of the visible order, then the page's rows
        // by id; the SQL below (the old way) only when the index cannot answer exactly.
        // C-AB (1026): asked with hidden=omit, All (no category) leaves out the categories this account hides from its
        // Guide. Not by default: apps filter Favourites from the same rows (Favourites ignore hiding, C1).
        const hiddenSet = category || !omitsHidden(req) ? null : guideCategories.hiddenSet(req.user!.id);
        const hidden = hiddenSet && hiddenSet.size ? hiddenSet : null;
        const page = guideIndexEnabled && (!category || typeof category === 'string')
            ? guidePageFromIndex(db, { category, cursorKey, offset, limit, hidden }) : null;
        const { total, rows } = page
            || guidePageFromSql(db, { category, cursorKey, offset, limit, userId: hidden ? req.user!.id : undefined });

        const hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        const nextCursor = hasMore ? encodeGuideCursor(pageRows[pageRows.length - 1]) : null;

        const channels = pageRows.map((row: any) => ({ ...guideChannelRow(row), programmes: [] }));
        decorateGuideChannels(channels);

        // One query for every channel on the page rather than one per channel.
        const tvgIds = [...new Set(channels.map((c: any) => c.tvgId).filter(Boolean))];
        if (tvgIds.length) {
            const ph = tvgIds.map(() => '?').join(',');
            const progs = db.prepare<unknown[], { channel_id: string; [column: string]: any }>(`
                SELECT channel_id, title, description, start_time, end_time, flags, data
                FROM epg_live
                WHERE channel_id IN (${ph}) AND start_time > ? AND end_time > ? AND start_time < ?
                ORDER BY start_time ASC
            `).all(...tvgIds, start - MAX_PROGRAMME_MS, start, end);

            const byChannel = new Map();
            for (const pr of progs) {
                if (!byChannel.has(pr.channel_id)) byChannel.set(pr.channel_id, []);
                byChannel.get(pr.channel_id).push(pr);
            }
            // #56 (additive): live, new, subtitle, episode and image where the guide knows them.
            const liveIndex = programmeFields.liveIndex();
            const shaped: any[] = [];
            for (const ch of channels) {
                const rows = ch.tvgId && byChannel.get(ch.tvgId);
                if (!rows) continue;
                ch.programmes = rows.map((pr: any) => {
                    const p = {
                        title: programmeFields.titleOf(pr.title),
                        description: pr.description || null,
                        startTime: pr.start_time,
                        endTime: pr.end_time,
                        isNow: pr.start_time <= now && pr.end_time > now,
                        ...programmeFields.extras(pr, ch, liveIndex)
                    };
                    shaped.push(p);
                    return p;
                });
            }
            programmeFields.applyImages(shaped);
        }

        res.json({ total, limit, offset, start, end, now, channels, nextCursor });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * GET /api/library/search?q=&limit=   (#57, C-Y)
 * Channels, programmes (on now or later), sport events, teams and recordings matching q (trimmed, 2-100 characters,
 * else 400), each list at most `limit` (default 20, at most 50). services/librarySearch.mts says how each is found.
 */
router.get('/search', async (req, res) => {
    const { q, error } = librarySearch.checkQuery(req.query.q);
    if (error) return res.status(400).json({ error });
    try {
        const limit = clamp(req.query.limit, 1, 50, 20);
        res.json(await librarySearch.search({
            q: q!, limit, userId: req.user!.id,
            channelRow: guideChannelRow,
            decorate: decorateGuideChannels,
            // C-I's own channel decoration (EPG logo fallback, the logo cache), so the events are as /sports/events has them.
            decorateChannels: lazyRequire('./sports.mts').default.decorateChannels
        }));
    } catch (err) {
        console.error('[Library] search failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not search' });
    }
});

/**
 * GET /api/library/guide/version
 *
 * 0111 (roadmap S1.3): a cheap "has anything changed?" check, so a client
 * with the whole guide cached does not have to re-fetch or diff it on every
 * screen visit. See services/libraryRev.mts for what changes it and why.
 */
router.get('/guide/version', (req, res) => {
    try {
        // C-AB: an account that has chosen its categories adds its own revision, so its other devices reload on a change.
        const rev = guideCategories.revision(req.user!.id);
        res.json({ version: rev ? `${currentGuideVersion()}:c${rev}` : currentGuideVersion() });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});


const testable = router as typeof router & { _setGuideIndexEnabled: unknown; _resetEpgIconIndex: unknown; fillMissingLogos: unknown };

// Tests: answer the guide without the index (0888), to compare.
testable._setGuideIndexEnabled = (on: unknown) => { guideIndexEnabled = !!on; };
// Exposed so tests can force the icon index to be rebuilt.
testable._resetEpgIconIndex = epgLogoFallback._reset;
// 0148: the sport events' channels get their logos the same way (routes/sports.js).
testable.fillMissingLogos = fillMissingLogos;

export default router;
