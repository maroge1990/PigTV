/**
 * EPG matching (0134, roadmap S4.2).
 *
 * A channel whose playlist tvg-id has no programmes in the EPG shows "No
 * programme information". The admin can map it to the right EPG channel id;
 * the mapping lives in `epg_mappings`, keyed by the channel's identity (source
 * + stable_id, else item_id - the channel numbers' key), and wins over the
 * playlist's tvg-id everywhere the library looks up the EPG: the guide's
 * programmes, now/next on channel rows, and the EPG logo fallback.
 *
 * Applied at query time rather than written into playlist_items.tvg_id: every
 * sync rewrites that column from the playlist (channelWrite's upsert sets
 * `tvg_id = excluded.tvg_id`, on both the M3U and Xtream paths), so an
 * "effective" column would have to be re-derived after every sync and by every
 * future ingest path, and one missed call would silently lose the admin's
 * work. A separate table the sync never touches cannot be wiped by it; the
 * cost is one small read (cached until the next change) per library request.
 * Keying on identity also means a provider reorder keeps the mapping.
 *
 * Candidates for an unmatched channel come from the EPG's own channel list
 * (playlist_items rows of type 'epg_channel'), scored by name similarity:
 * both names normalised (case, accents, quality and country tags, punctuation),
 * then token overlap (Dice) blended with character-bigram similarity; an exact
 * normalised match scores 1. Only EPG channels with programmes in the next
 * 24 hours are offered: mapping to one without would not fix anything.
 */
import * as sqlite from '../db/sqlite.mts';
import { bareChannelId } from './channelIds.mts';
import { bumpLibraryRev } from './libraryRev.mts';
import { VISIBLE_SQL, CHANNEL_KEY_SQL } from './channelNumbers.mts';

const { getDb } = sqlite;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_TVG_ID = 200;

/** A name prepared for scoring. */
interface Prepared { norm: string; tokens: Set<string>; grams: Map<string, number> }
/** An EPG channel, prepared. */
interface EpgChannel extends Prepared { tvgId: string; name: string }
/** A playlist row, as rowTvgId reads it. */
export interface TvgRow { tvg_id?: string | null; data?: string | null; stable_id?: string | null; item_id: string }
interface PlanEntry { sourceId: number; id: string; name: string; tvgId: string; epgName: string; score: number }

/** Maps "sourceId:channelKey" -> tvgId (inherited: the latest first), and until when each guide id asked about has programmes (0: none). Kept until `reset`. */
interface Cache { own: Map<string, string>; inherited: Map<string, string[]>; guideEnds: Map<string, number> }
let cache: Cache | null = null;

function overrides(): Cache {
    if (cache) return cache;
    const own = new Map(getDb().prepare<[], { source_id: number; channel_key: string; tvg_id: string }>('SELECT source_id, channel_key, tvg_id FROM epg_own').all()
        .map(r => [`${r.source_id}:${r.channel_key}`, r.tvg_id]));
    const inherited = new Map<string, string[]>();
    for (const r of getDb().prepare<[], { source_id: number; channel_key: string; tvg_id: string }>('SELECT source_id, channel_key, tvg_id FROM epg_inherited ORDER BY place').all()) {
        const k = `${r.source_id}:${r.channel_key}`;
        inherited.set(k, [...(inherited.get(k) || []), r.tvg_id]);
    }
    cache = { own, inherited, guideEnds: new Map() };
    return cache;
}

/** Whether the guide on screen has a programme on now or to come for this guide id. */
function inGuide(tvgId: string): boolean {
    const known = overrides().guideEnds;
    let end = known.get(tvgId);
    if (end === undefined) known.set(tvgId, end = getDb().prepare<[string], { end: number | null }>('SELECT MAX(end_time) AS end FROM epg_live WHERE channel_id = ?').get(tvgId)?.end || 0);
    return end > Date.now();
}

/** The mapped tvg-id for a channel identity, or null. */
function overrideFor(sourceId: number | string, stableId: string | null | undefined, itemId: string) {
    try {
        const map = overrides().own;
        if (!map.size) return null;
        return map.get(`${sourceId}:${stableId || itemId}`) || null;
    } catch (e) {
        return null;
    }
}

/**
 * The tvg-id the library should use for a channel: the admin's mapping, else the playlist's. A match taken over from an
 * earlier primary, the latest first, stands in only while that one has no programmes and the inherited one has. Decided at each guide, not
 * once: the new primary's guide arrives after its channels, perhaps from another source, or empty at first.
 */
function effectiveTvgId(sourceId: number | string, stableId: string | null | undefined, itemId: string, playlistTvgId: string | null | undefined) {
    const own = overrideFor(sourceId, stableId, itemId) || playlistTvgId || null;
    try {
        const { inherited } = overrides();
        const kept = inherited.size ? inherited.get(`${sourceId}:${stableId || itemId}`) : undefined;
        if (!kept || (own && inGuide(own))) return own;
        return kept.find(inGuide) || own || kept[0]!;
    } catch (e) {
        return own;
    }
}

/**
 * A playlist row's guide id (D-6, #274: the one copy): the indexed tvg_id column, else the stored data's
 * tvgId / epg_channel_id (rows from before the column), then the admin's mapping over it (effectiveTvgId).
 * `row` needs item_id, stable_id, tvg_id and data.
 */
function rowTvgId(sourceId: number | string, row: TvgRow) {
    return effectiveTvgId(sourceId, row.stable_id, row.item_id, playlistTvgId(row));
}

function playlistTvgId(row: Pick<TvgRow, 'tvg_id' | 'data'>): string | null {
    if (row.tvg_id) return row.tvg_id;
    try { const d = JSON.parse(row.data || '{}'); return d.tvgId || d.epg_channel_id || null; } catch (e) { return null; }
}

/** Every guide id chosen or inherited for a channel. */
const chosenGuideIds = (): string[] => getDb().prepare<[], { tvg_id: string }>('SELECT tvg_id FROM epg_mappings UNION SELECT tvg_id FROM epg_inherited').all().map(r => r.tvg_id);

/** Every guide id a channel has: its own, or one chosen or inherited for it. */
function guideIdsInUse(): Set<string> {
    const own = getDb().prepare<[], Pick<TvgRow, 'tvg_id' | 'data'>>(`SELECT tvg_id, CASE WHEN COALESCE(tvg_id, '') = '' THEN data END AS data FROM playlist_items WHERE type = 'live'`).all().map(playlistTvgId);
    return new Set([...own, ...chosenGuideIds()].filter((id): id is string => !!id));
}

// ---- name similarity --------------------------------------------------------

const TAGS = /\b(?:hd|fhd|uhd|sd|4k|8k|hevc|h265|h264|1080[pi]?|720p|576[pi]?|50fps|60fps|raw|backup|vip)\b/g;

/** Lower case, no accents, badges, bracketed notes, country prefixes, quality tags or punctuation. */
function normaliseName(name: unknown) {
    let s = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    s = s.toLowerCase();
    s = s.replace(/[\[(][^\])]*[\])]/g, ' ');                 // (AU), [HD]
    s = s.replace(/^\s*[a-z]{2,3}\s*[:|\-]\s+/, ' ');        // "AU: ", "UK | ", "US - "
    s = s.replace(/^\s*[a-z]{2,3}\s*[:|]/, ' ');             // "AU:Seven"
    s = s.replace(/&/g, ' and ');
    s = s.replace(/[^a-z0-9]+/g, ' ');
    s = s.replace(TAGS, ' ');
    return s.replace(/\s+/g, ' ').trim();
}

const tokensOf = (norm: string) => new Set(norm.split(' ').filter(Boolean));

function bigrams(norm: string) {
    const s = norm.replace(/ /g, '');
    const out = new Map();
    for (let i = 0; i < s.length - 1; i++) {
        const g = s.slice(i, i + 2);
        out.set(g, (out.get(g) || 0) + 1);
    }
    return out;
}

function dice(a: Set<string>, b: Set<string>) {
    if (!a.size && !b.size) return 0;
    let common = 0;
    for (const t of a) if (b.has(t)) common++;
    return (2 * common) / (a.size + b.size);
}

function bigramDice(a: Map<string, number>, b: Map<string, number>) {
    let total = 0, common = 0;
    for (const n of a.values()) total += n;
    for (const n of b.values()) total += n;
    if (!total) return 0;
    for (const [g, n] of a) if (b.has(g)) common += Math.min(n, b.get(g)!);
    return (2 * common) / total;
}

function prepare(name: unknown): Prepared {
    const norm = normaliseName(name);
    return { norm, tokens: tokensOf(norm), grams: bigrams(norm) };
}

/** 0..1, two decimals. */
function similarity(a: string | Prepared, b: string | Prepared) {
    const pa = typeof a === 'string' ? prepare(a) : a;
    const pb = typeof b === 'string' ? prepare(b) : b;
    if (!pa.norm || !pb.norm) return 0;
    if (pa.norm === pb.norm) return 1;
    const score = 0.6 * dice(pa.tokens, pb.tokens) + 0.4 * bigramDice(pa.grams, pb.grams);
    return Math.round(Math.min(0.99, score) * 100) / 100;
}

// ---- EPG channels -----------------------------------------------------------

/** EPG channel ids with programmes overlapping [now, now + 24 h). */
function channelsWithProgrammes(now = Date.now()) {
    const rows = getDb().prepare(`
        SELECT DISTINCT channel_id FROM epg_live
        WHERE start_time > ? AND end_time > ? AND start_time < ?
    `).all(now - DAY_MS, now, now + DAY_MS);
    return new Set(rows.map((r: any) => r.channel_id));
}

/** The EPG's channel list (one row per EPG channel id), prepared for scoring. */
function epgChannels(withProgrammes: Set<unknown> | null): EpgChannel[] {
    const rows = getDb().prepare<unknown[], { item_id: string; name: string | null }>(`
        SELECT item_id, name FROM playlist_items WHERE type = 'epg_channel' ORDER BY source_id, rowid
    `).all();
    const seen = new Set();
    const out: EpgChannel[] = [];
    for (const r of rows) {
        if (seen.has(r.item_id)) continue;
        seen.add(r.item_id);
        if (withProgrammes && !withProgrammes.has(r.item_id)) continue;
        out.push({ tvgId: r.item_id, name: r.name || r.item_id, ...prepare(r.name || r.item_id) });
    }
    return out;
}

// ---- region (R10) -------------------------------------------------------------

const REGIONS = new Set(['au', 'nz', 'uk', 'us', 'ca', 'ie', 'za', 'in', 'de', 'fr', 'es', 'it', 'nl']);
const REGION_ALIAS = { gb: 'uk' };
const REGION_WEIGHT = 0.15;

const regionCode = (code: unknown) => {
    const c = String(code || '').toLowerCase();
    const r = REGION_ALIAS[c as 'gb'] || c;
    return REGIONS.has(r) ? r : null;
};

/** An EPG channel id's country: its last dotted part ("SevenSydney.au" -> au), else null. */
function regionOfTvgId(tvgId: unknown) {
    const m = /\.([a-z]{2})$/i.exec(String(tvgId || '').trim());
    return m ? regionCode(m[1]) : null;
}

/** A playlist channel's country: its name's prefix ("AU: Seven", "UK | BBC One"), else its own EPG id's, else its category's. */
function regionOfChannel({ name, tvgId, category }: { name?: string | null; tvgId?: string | null; category?: string | null } = {}) {
    const prefixOf = (text: unknown) => {
        const m = /^\s*([a-z]{2})\s*[:|\-]/i.exec(String(text || ''));
        return m ? regionCode(m[1]) : null;
    };
    return prefixOf(name) || regionOfTvgId(tvgId) || prefixOf(category);
}

/**
 * R10: the name score moved by the region, as Dispatcharr's matcher does: +0.15 when the EPG id
 * is the channel's country, -0.15 when it is another country; unchanged when either is unknown.
 * An exact name stays 1 only in the right (or an unknown) country.
 */
function regionAdjusted(score: number, region: string | null, tvgId: unknown) {
    const theirs = regionOfTvgId(tvgId);
    if (!region || !theirs) return score;
    const moved = theirs === region ? Math.min(1, score + REGION_WEIGHT) : Math.max(0, score - REGION_WEIGHT);
    return Math.round(moved * 100) / 100;
}

/** Candidates sharing at least one token (or, failing that, all of them), best first. */
function rankCandidates(name: unknown, pool: EpgChannel[], index: Map<string, number[]> | null, limit = 5, region: string | null = null) {
    const target = prepare(name);
    if (!target.norm) return [];
    let pickFrom = pool;
    if (index && target.tokens.size) {
        const hit = new Set<number>();
        for (const t of target.tokens) for (const i of (index.get(t) || [])) hit.add(i);
        pickFrom = hit.size ? [...hit].map(i => pool[i]!) : pool;
    }
    return pickFrom
        .map((c: EpgChannel) => ({ tvgId: c.tvgId, name: c.name, score: regionAdjusted(similarity(target, c), region, c.tvgId) }))
        .filter(c => c.score > 0)
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, limit);
}

function tokenIndex(pool: EpgChannel[]) {
    const index = new Map<string, number[]>();
    pool.forEach((c: EpgChannel, i: number) => {
        for (const t of c.tokens) {
            if (!index.has(t)) index.set(t, []);
            index.get(t)!.push(i);
        }
    });
    return index;
}

/**
 * Visible channels (one per identity) whose effective tvg-id has no programmes
 * in the next 24 hours, each with its best candidates.
 */
function unmatched({ now = Date.now(), limit = 500, search = '' } = {}) {
    const rows = getDb().prepare<unknown[], { source_id: number; item_id: string; stable_id: string | null; name: string; category_id: string | null; tvg_id: string | null; channel_key: string }>(`
        SELECT p.source_id, p.item_id, p.stable_id, p.name, p.category_id, p.tvg_id, ${CHANNEL_KEY_SQL} AS channel_key
        FROM playlist_items p
        WHERE ${VISIBLE_SQL}
        ORDER BY COALESCE(p.sort_order, 999999999) ASC, p.name ASC, p.id ASC
    `).all();
    const live = channelsWithProgrammes(now);
    const pool = epgChannels(live);
    const index = tokenIndex(pool);
    const q = String(search || '').trim().toLowerCase();

    const seen = new Set();
    const out = [];
    let total = 0;
    for (const r of rows) {
        const k = `${r.source_id}:${r.channel_key}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const mapped = overrideFor(r.source_id, r.stable_id, r.item_id);
        const tvgId = effectiveTvgId(r.source_id, r.stable_id, r.item_id, r.tvg_id);
        if (tvgId && live.has(tvgId)) continue;
        if (q && !String(r.name || '').toLowerCase().includes(q)) continue;
        total++;
        if (out.length >= limit) continue;
        out.push({
            sourceId: r.source_id,
            id: r.item_id,
            stableId: r.stable_id || null,
            name: r.name,
            category: r.category_id,
            tvgId,
            mapped: !!mapped,
            candidates: rankCandidates(r.name, pool, index, 5, regionOfChannel({ name: r.name, tvgId: r.tvg_id, category: r.category_id }))
        });
    }
    return { total, channels: out };
}

/** The EPG channel list searched by name or id (the panel's search box), best first. */
function searchEpgChannels(query: unknown, { now = Date.now(), limit = 20 } = {}) {
    const q = String(query || '').trim();
    if (!q) return [];
    const live = channelsWithProgrammes(now);
    const lower = q.toLowerCase();
    const target = prepare(q);
    return epgChannels(null)
        .map(c => {
            const direct = c.name.toLowerCase().includes(lower) || c.tvgId.toLowerCase().includes(lower);
            const score = Math.max(direct ? 0.5 : 0, similarity(target, c));
            return { tvgId: c.tvgId, name: c.name, score, hasProgrammes: live.has(c.tvgId) };
        })
        .filter(c => c.score > 0.2)
        .sort((a, b) => ((b.hasProgrammes as any) - (a.hasProgrammes as any)) || b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, limit);
}

/** Every mapping, and every inherited one with none over it, with the channel's current name. */
function listMappings() {
    return getDb().prepare(`
        SELECT m.source_id, m.channel_key, m.tvg_id, m.updated_at, p.name, p.item_id, p.stable_id
        FROM (SELECT source_id, channel_key, tvg_id, updated_at FROM epg_own
              UNION ALL SELECT source_id, channel_key, tvg_id, updated_at FROM epg_inherited i
                WHERE i.place = (SELECT MIN(f.place) FROM epg_inherited f WHERE f.source_id = i.source_id AND f.channel_key = i.channel_key)
                AND NOT EXISTS (SELECT 1 FROM epg_own e WHERE e.source_id = i.source_id AND e.channel_key = i.channel_key)) m
        LEFT JOIN playlist_items p ON p.rowid = ${rowOf('m')}
        ORDER BY p.name
    `).all().map((r: any) => ({
        sourceId: r.source_id, id: r.item_id || null, stableId: r.stable_id || null, name: r.name || null, tvgId: r.tvg_id, updatedAt: r.updated_at
    }));
}

/**
 * Store (or, with an empty tvgId, remove) the admin's mapping for a channel.
 * Returns null when the channel is not in the playlist.
 */
function setMapping(sourceId: number, channelId: string, tvgId: string | null | undefined) {
    const db = getDb();
    const stripped = bareChannelId(channelId);
    const row = db.prepare<unknown[], { channel_key: string }>(`
        SELECT COALESCE(stable_id, item_id) AS channel_key FROM playlist_items
        WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
    `).get(sourceId, stripped);
    if (!row) return null;
    // The admin has decided about this channel: what it inherited no longer counts.
    db.prepare('DELETE FROM epg_inherited WHERE source_id = ? AND channel_key = ?').run(sourceId, row.channel_key);
    const value = tvgId === null || tvgId === undefined ? '' : String(tvgId).trim();
    if (value) {
        db.prepare(`
            INSERT INTO epg_mappings (source_id, channel_key, tvg_id, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(source_id, channel_key) DO UPDATE SET tvg_id = excluded.tvg_id, updated_at = excluded.updated_at, batch = NULL, mirrored = NULL
        `).run(sourceId, row.channel_key, value, Date.now());
    } else {
        db.prepare('DELETE FROM epg_mappings WHERE source_id = ? AND channel_key = ?').run(sourceId, row.channel_key);
    }
    cache = null;
    bumpLibraryRev();
    return { tvgId: value || null };
}

// ---- auto-map (R10) -----------------------------------------------------------

const AUTO_THRESHOLD = 0.9;
const AUTO_MARGIN = 0.05;

/**
 * What "Auto-map" would do: every unmatched channel with NO mapping of its own whose best
 * suggestion scores at least `threshold` and is clearly ahead of the next one (by 0.05), as
 * [{ sourceId, id, name, tvgId, epgName, score }]. Nothing is stored.
 */
function autoMapPreview({ threshold = AUTO_THRESHOLD, now = Date.now() } = {}) {
    const { channels } = unmatched({ now, limit: 100000 });
    const out = [];
    for (const ch of channels) {
        if (ch.mapped) continue; // never over the admin's own choice
        const [best, next] = ch.candidates;
        if (!best || best.score < threshold) continue;
        if (next && best.score - next.score < AUTO_MARGIN) continue; // two look alike: a person decides
        out.push({ sourceId: ch.sourceId, id: ch.id, name: ch.name, tvgId: best.tvgId, epgName: best.name, score: best.score });
    }
    return out;
}

/** Apply the preview as one batch. -> { batch, mapped }. */
function autoMapApply({ threshold = AUTO_THRESHOLD, now = Date.now() } = {}) {
    const plan = autoMapPreview({ threshold, now });
    const db = getDb();
    const batch = `auto-${now}`;
    const insert = db.prepare(`INSERT INTO epg_mappings (source_id, channel_key, tvg_id, updated_at, batch)
        SELECT ?, COALESCE(stable_id, item_id), ?, ?, ? FROM playlist_items WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
        ON CONFLICT(source_id, channel_key) DO UPDATE SET tvg_id = excluded.tvg_id, updated_at = excluded.updated_at, batch = excluded.batch, mirrored = NULL WHERE mirrored = updated_at`);
    let mapped = 0;
    db.transaction(() => {
        for (const p of plan) mapped += insert.run(p.sourceId, p.tvgId, now, batch, p.sourceId, p.id).changes;
        db.prepare('UPDATE epg_inherited SET mirrored = 0 WHERE (source_id, channel_key) IN (SELECT source_id, channel_key FROM epg_mappings WHERE batch = ?)').run(batch);
    })();
    cache = null;
    if (mapped) bumpLibraryRev();
    return { batch, mapped, channels: plan };
}

/** Undo a batch: its mappings that still say what the batch set (one changed since is the admin's). */
function autoMapUndo(batch: unknown) {
    const removed = getDb().prepare('DELETE FROM epg_mappings WHERE batch = ?').run(String(batch)).changes
        + getDb().prepare('DELETE FROM epg_inherited WHERE batch = ?').run(String(batch)).changes;
    getDb().prepare(`DELETE FROM epg_mappings WHERE mirrored = updated_at AND NOT EXISTS (SELECT 1 FROM epg_inherited i WHERE i.source_id = epg_mappings.source_id AND i.channel_key = epg_mappings.channel_key)`).run();
    cache = null;
    if (removed) { mirror(); bumpLibraryRev(); }
    return { removed };
}

/** The batches still in force, newest first: [{ batch, count, at }]. */
function autoMapBatches() {
    return getDb().prepare(`SELECT batch, COUNT(*) AS count, MAX(updated_at) AS at FROM epg_own
        WHERE batch IS NOT NULL GROUP BY batch ORDER BY at DESC`).all();
}

/** The rowid of the channel a mapping (`m`: its table's alias) is for. By the two indexed columns in turn: COALESCE of them reads the provider's whole list each time. */
const rowOf = (m: string) => `COALESCE((SELECT rowid FROM playlist_items WHERE source_id = ${m}.source_id AND type = 'live' AND stable_id = ${m}.channel_key ORDER BY sort_order LIMIT 1),
    (SELECT rowid FROM playlist_items WHERE source_id = ${m}.source_id AND type = 'live' AND item_id = ${m}.channel_key AND stable_id IS NULL LIMIT 1))`;

/**
 * For a server put back to an older version, which knows no inherited matches: write the one in use to epg_mappings, or its
 * series rules on a channel without a guide id of its own find nothing. Run with a move (by the old primary's guide: the new
 * one's is not in yet), after each sync (the guide may have changed which one that is) and at the start, when a choice made
 * on an older version is found too: a mirror gone or changed is the admin's, and ends what was inherited, as setMapping does.
 */
function mirror(now = Date.now()): void {
    const db = getDb();
    interface Kept { s: number; k: string; flag: number; tvg: string | null; mine: number | null; item_id: string | null; stable_id: string | null; tvg_id: string | null; data: string | null }
    const rows = db.prepare<[], Kept>(`SELECT i.source_id AS s, i.channel_key AS k, MAX(i.mirrored) AS flag, m.tvg_id AS tvg, m.mirrored = m.updated_at AS mine, p.item_id, p.stable_id, p.tvg_id, p.data
        FROM epg_inherited i LEFT JOIN epg_mappings m ON m.source_id = i.source_id AND m.channel_key = i.channel_key
        LEFT JOIN playlist_items p ON p.rowid = ${rowOf('i')}
        GROUP BY i.source_id, i.channel_key`).all();
    // One an older version moved to another provider with the lineup is that lineup's match now.
    const moved = db.prepare(`UPDATE epg_mappings SET mirrored = NULL WHERE mirrored = updated_at AND NOT EXISTS (SELECT 1 FROM epg_inherited i WHERE i.source_id = epg_mappings.source_id AND i.channel_key = epg_mappings.channel_key)`).run().changes;
    let decided = moved;
    db.transaction(() => {
        const flag = db.prepare('UPDATE epg_inherited SET mirrored = ? WHERE source_id = ? AND channel_key = ?');
        for (const r of rows) {
            if (r.flag && !r.mine) { decided += db.prepare('DELETE FROM epg_inherited WHERE source_id = ? AND channel_key = ?').run(r.s, r.k).changes; continue; }
            if (r.tvg !== null && !r.mine || r.item_id === null) continue; // the admin's own, or not listed now
            const own = playlistTvgId(r), used = effectiveTvgId(r.s, r.stable_id, r.item_id, own);
            if (used === own || !used) {
                if (r.mine) db.prepare('DELETE FROM epg_mappings WHERE source_id = ? AND channel_key = ?').run(r.s, r.k);
                flag.run(0, r.s, r.k);
            } else if (used !== r.tvg || !r.flag) {
                db.prepare('INSERT OR REPLACE INTO epg_mappings (source_id, channel_key, tvg_id, updated_at, batch, mirrored) VALUES (?, ?, ?, ?, NULL, ?)').run(r.s, r.k, used, now, now);
                flag.run(1, r.s, r.k);
            }
        }
    })();
    if (decided) { cache = null; bumpLibraryRev(); }
}

/** Read again: the mappings changed elsewhere, or the guide on screen did. */
function reset() { cache = null; }

export {
    chosenGuideIds, guideIdsInUse,
    effectiveTvgId, rowTvgId, overrideFor, unmatched, searchEpgChannels, listMappings, setMapping, mirror,
    normaliseName, similarity, reset, MAX_TVG_ID,
    // R10
    regionOfTvgId, regionOfChannel, regionAdjusted, autoMapPreview, autoMapApply, autoMapUndo, autoMapBatches, AUTO_THRESHOLD
};
