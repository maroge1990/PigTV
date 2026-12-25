/**
 * #57 (C-Y): GET /api/library/search?q=&limit= — one answer across what the household can watch, record or play:
 *   channels    visible channels whose name has every word of q, in guide order
 *   programmes  guide programmes on now or later whose title or subtitle has every word (as prefixes; the FTS5 index in
 *               programmeSearch.mts), soonest first, each on its best visible channel (quality, then guide order)
 *   events      C-I sport events (kind `event`) not yet over whose title or a raw guide title (alias) matches, soonest first
 *   teams       the teams in the leagues' stored rosters (sport_fixture_teams) whose name matches; followed ones first
 *   recordings  completed or in-progress recordings whose title matches, as GET /api/recordings lists them
 * Channel objects have the guide's channel-row shape (no `programmes`). Each list holds at most `limit`.
 * The route (routes/library.mts) supplies the guide's own row builder and decorations, so the shapes cannot drift.
 */
import * as sqlite from '../db/sqlite.mts';
import { foldText, personKey } from './textFold.mts';
import * as channelQuality from './channelQuality.mts';
import * as channelNumbers from './channelNumbers.mts';
import { currentGuideVersion, currentLineupRev } from './libraryRev.mts';
import * as epgMapping from './epgMapping.mts';
import type { TvgRow } from './epgMapping.mts';
import * as programmeSearch from './programmeSearch.mts';
import * as programmeFields from './programmeFields.mts';
import { createRequire } from 'node:module';

const { getDb } = sqlite;
const { qualityLabel, qualityRank } = channelQuality;

// Modules loaded when first needed, not at start-up, as before (they are not converted yet).
const lazyRequire = createRequire(import.meta.url);

const MIN_Q = 2;
const MAX_Q = 100;
const EVENT_HOURS = 72;
const PROGRAMME_SCAN_MAX = 5000; // candidates read at most per search

/** q trimmed, or an error text when it is not 2-100 characters. */
function checkQuery(raw: unknown) {
    const q = typeof raw === 'string' ? raw.trim() : '';
    if (q.length < MIN_Q || q.length > MAX_Q) return { error: `q must be ${MIN_Q} to ${MAX_Q} characters` };
    return { q };
}

/** A test for "every word of q is in this text" (case and accents aside); the whole of q when it has no word. */
function matcher(q: string) {
    const folded = foldText(q);
    const list = programmeSearch.words(folded);
    const parts = list.length ? list : [folded.trim()];
    return (...texts: unknown[]) => {
        const hay = texts.filter(t => typeof t === 'string').map(foldText).join('\u0001');
        return parts.every(w => hay.includes(w));
    };
}

/** A visible channel, once per identity. */
interface Entry { key: string; row: any; order: number; tvgId: string | null }

// The visible channels (one per channel identity, guide order), kept while the guide version holds, and the lineup (#634: a
// playlist's new names are there before its guide is, which can take minutes).
let channelCache: { version: string; list: Entry[]; byTvg: Map<string, Entry[]> } | null = null;
function visibleChannels() {
    const version = `${currentGuideVersion()}:${currentLineupRev()}`;
    if (channelCache && channelCache.version === version) return channelCache;
    const rows = getDb().prepare<unknown[], TvgRow & { source_id: number; channel_key: string }>(`
        SELECT p.item_id, p.source_id, p.name, p.stream_icon, p.category_id, p.sort_order, p.data, p.stable_id, p.tvg_id, p.id,
               ${channelNumbers.CHANNEL_KEY_SQL} AS channel_key, n.number AS channel_number
        FROM playlist_items p
        ${channelNumbers.NUMBER_JOIN}
        WHERE ${channelNumbers.VISIBLE_SQL}
        ORDER BY COALESCE(p.sort_order, 999999999) ASC, p.name ASC, p.id ASC
    `).all();
    const list = [];
    const seen = new Set();
    const byTvg = new Map();
    for (const row of rows) {
        const key = `${row.source_id}:${row.channel_key}`;
        if (seen.has(key)) continue; // cross-listed in another category: one channel
        seen.add(key);
        const entry: Entry = { key, row, order: list.length, tvgId: epgMapping.rowTvgId(row.source_id, row) };
        list.push(entry);
        if (!entry.tvgId) continue;
        if (!byTvg.has(entry.tvgId)) byTvg.set(entry.tvgId, []);
        byTvg.get(entry.tvgId).push(entry);
    }
    // The channel a programme is shown on: the best quality copy, then guide order (C-I's first two keys).
    for (const group of byTvg.values()) {
        group.sort((a: Entry, b: Entry) => qualityRank(qualityLabel(a.row.name)) - qualityRank(qualityLabel(b.row.name)) || a.order - b.order);
    }
    channelCache = { version, list, byTvg };
    return channelCache;
}

/** The guide channels a visible channel has: those whose programmes a search can show (programmeSearch.mts). */
const shownGuideIds = (): string[] => [...visibleChannels().byTvg.keys()];

function teamsFor(q: string, userId: number, limit: number) {
    const match = matcher(q);
    let rows = [];
    try { rows = getDb().prepare<unknown[], { league: string; data: string }>('SELECT league, data FROM sport_fixture_teams ORDER BY league').all(); } catch (e) { return []; }
    const catalog = lazyRequire('./sportCatalog.mts');
    let followed = new Map(); // sport -> Set of personKey
    try {
        for (const s of lazyRequire('./sportPagePrefs.mts').follows(userId).sports || []) {
            followed.set(s.sport, new Set((s.teams || []).map(personKey)));
        }
    } catch (e) { followed = new Map(); }
    const { registerLogo } = lazyRequire('./logoCache.mts');
    const out = [];
    const seen = new Set();
    for (const { league, data } of rows) {
        let roster = [];
        try { roster = JSON.parse(data) || []; } catch (e) { continue; }
        const sport = catalog.sportOf(league);
        for (const t of roster) {
            const name = t && t.displayName;
            if (!name || !match(name, t.shortDisplayName, t.name)) continue;
            const id = String(t.id ?? name);
            if (seen.has(`${league}\u0001${id}`)) continue;
            seen.add(`${league}\u0001${id}`);
            const team: { id: string; name: string; league: string; followed: boolean; logo?: string | null } = { id, name, league, followed: !!(sport && followed.get(sport)?.has(personKey(name))) };
            if (typeof t.logo === 'string' && /^https?:\/\//i.test(t.logo)) {
                try { team.logo = registerLogo(t.logo); } catch (e) { /* no logo */ }
            }
            out.push(team);
        }
    }
    out.sort((a, b) => (b.followed ? 1 : 0) - (a.followed ? 1 : 0) || a.name.localeCompare(b.name) || a.league.localeCompare(b.league));
    return out.slice(0, limit);
}

async function eventsFor(q: string, userId: number, limit: number, now: number, decorateChannels: unknown) {
    const match = matcher(q);
    const { events } = await lazyRequire('./sportsEvents.mts').eventsFor({ hours: EVENT_HOURS, userId, now, decorateChannels });
    const named = events.filter((ev: any) => ev.kind === 'event' && ev.end > now && (match(ev.title) || (ev.aliases || []).some((a: string) => match(a))));
    if (!named.length) return [];
    // #458: a game is one the official fixtures have (fixtureListings, with every listing of those competitions); a guide
    // listing alone, which may be a replay a channel marks live or a show, is only among the programmes
    // Where no fixtures are read (darts; the switch is off) the listing is all there is.
    const fixtures = lazyRequire('./sportsFixtures.mts'), read: (league: string, at: number) => boolean = fixtures.enabled() ? fixtures.covered() : () => false;
    const leagues = new Set(named.map((ev: any) => ev.league)), official = lazyRequire('./officialGames.mts'), catalogue = official.games(now, EVENT_HOURS * 3600e3);
    const { joined, loose } = await lazyRequire('./fixtureListings.mts').listingsOf(catalogue, events.filter((ev: any) => leagues.has(ev.league)));
    const real = new Set([...catalogue.filter((g: any) => !official.isOff(g.state)).flatMap((g: any) => joined.get(g.id)), ...loose]);
    return named
        .filter((ev: any) => real.has(ev) || !read(ev.league, ev.start))
        .sort((a: any, b: any) => a.start - b.start || a.title.localeCompare(b.title))
        .slice(0, limit);
}

function recordingsFor(q: string, userId: number, limit: number) {
    const match = matcher(q);
    return lazyRequire('./recordingEngine.mts').listRecordings(userId)
        .filter((r: any) => (r.status === 'completed' || r.status === 'recording') && match(r.title))
        .slice(0, limit);
}

/**
 * The whole answer. `channelRow(row)` and `decorate(rows)` are the guide's (routes/library.mts); `decorateChannels`
 * the sport events' logo decoration.
 */
async function search({ q, limit, userId, now = Date.now(), channelRow, decorate, decorateChannels }: {
    q: string; limit: number; userId: number; now?: number; channelRow: (row: any) => any; decorate: (rows: any[]) => unknown; decorateChannels: unknown
}) {
    const { list, byTvg } = visibleChannels();
    const match = matcher(q);
    const rowsByKey = new Map();
    const rowFor = (entry: Entry) => {
        let row = rowsByKey.get(entry.key);
        if (!row) { row = channelRow(entry.row); rowsByKey.set(entry.key, row); }
        return row;
    };

    const channels = [];
    for (const entry of list) {
        if (channels.length >= limit) break;
        if (match(entry.row.name)) channels.push(rowFor(entry));
    }

    const programmes = [];
    const airings = new Set();
    const liveIndex = programmeFields.liveIndex();
    // Matches on hidden or unknown channels, and a second guide's copy of an airing, are skipped as the one statement's
    // rows stream past, until `limit` are kept or the matches run out (at most PROGRAMME_SCAN_MAX rows read).
    let read = 0;
    for (const p of await programmeSearch.matches(q, { now })) {
        if (programmes.length >= limit || ++read > PROGRAMME_SCAN_MAX) break;
        const entry = byTvg.get(p.channel_id)?.[0];
        if (!entry) continue; // no visible channel shows it
        const airing = `${entry.key}\u0001${p.start_time}`;
        if (airings.has(airing)) continue; // two guides list the same airing
        airings.add(airing);
        const channel = rowFor(entry);
        programmes.push({
            channel,
            title: programmeFields.titleOf(p.title),
            start: p.start_time,
            end: p.end_time,
            ...programmeFields.extras(p, channel, liveIndex)
        });
    }
    programmeFields.applyImages(programmes);
    decorate([...rowsByKey.values()]);

    let events = [];
    try { events = await eventsFor(q, userId, limit, now, decorateChannels); } catch (e) {
        console.warn('[Search] sport events:', (e as Error).message);
    }
    let teams: unknown[] = [];
    try { teams = teamsFor(q, userId, limit); } catch (e) { console.warn('[Search] teams:', (e as Error).message); }
    let recordings = [];
    try { recordings = recordingsFor(q, userId, limit); } catch (e) { console.warn('[Search] recordings:', (e as Error).message); }

    return { q, channels, programmes, events, teams, recordings };
}

const _resetChannels = () => { channelCache = null; };
export { search, shownGuideIds, checkQuery, matcher, MIN_Q, MAX_Q, _resetChannels };
