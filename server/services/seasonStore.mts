/**
 * #458 (Mark, 22 Dec 2026: "store the whole season"): every game still to come of each competition the score collector
 * reads from ESPN, read about once a day. The collector's catalogue stays as it was (the next 72 hours, read often, what
 * every page reads); this is a table of its own, which recording rules read beside it (withSeason), so a long ESPN
 * outage or a listing more than three days ahead still finds its game, and no page pays for a season's rows.
 *
 * How ESPN answers (measured 22 Dec 2026): `dates=2027` gives a calendar year, at most 1,000 events, `dates=202703` a
 * month; date ranges answer HTTP 400. NBA, MLB and NHL pass 1,000 a year, so they are read by month. A month's answer
 * can miss a game on its last day (AFL, NRL), so every other competition is read by year.
 *
 * Not here: competitions with their own feed (sportFeeds.mts gives their whole season already), and tennis, golf, UFC,
 * IndyCar and NASCAR (sportIndividual.mts), which keep the collector's reach.
 */
import * as sqlite from '../db/sqlite.mts';
import type { Raw } from './sportFetch.mts';
import type { CollectorGame, Competitor } from './sportsScoresEspn.mts';

const HOUR = 3600e3, DAY = 24 * HOUR;
/** An answer is kept this long, and one that failed is asked for again after this. */
const READ_EVERY_MS = DAY, RETRY_MS = HOUR;
/** ESPN's most events in one answer: one this long may have been cut, so nothing is removed on its word. */
const MOST = 1000;
/** The largest answer allowed: an NHL month was 6.1 MB and an MLS year 6.3 MB. */
const MAX_BYTES = 12 * 1024 * 1024;
const BY_MONTH = new Set(['basketball/nba', 'baseball/mlb', 'hockey/nhl']);
const MONTHS_AHEAD = 10;
/** From July the next calendar year is read too: seasons that cross it are out, and the next ones start to appear. */
const NEXT_YEAR_FROM = 6;
/** How far ahead the collector itself reads often: past it, only the season says whether a game's time is set. */
const OFTEN_MS = 72 * HOUR;

/** SET: a time to go by. OPEN: listed, its time or a side not settled. OFF: postponed or cancelled. */
const SET = 1, OPEN = 0, OFF = -1;

/** What the guide join and a recording rule read of a game. */
export interface SeasonGame {
    id: string; league: string; start: number; end: number | null; title: string; competitors: Pick<Competitor, 'id' | 'name' | 'aliases'>[];
    session: string | null; circuit: CollectorGame['circuit']; format: string | null; observedAt: number;
}
export interface Part { league: string; source: string; dates: string }
interface Row { id: string; league: string; start: number; settled: number; data: string; read_at: number }

const attempted = new Map<string, number>(); // part -> the last time this run asked for it
const partKey = (p: Part) => `${p.league}|${p.source}|${p.dates}`;

/** The answers a competition's games to come are in. */
function partsOf(league: string, source: string, now: number): Part[] {
    const at = new Date(now), year = at.getUTCFullYear(), month = at.getUTCMonth();
    const dates = BY_MONTH.has(source)
        ? Array.from({ length: MONTHS_AHEAD }, (_, i) => new Date(Date.UTC(year, month + i, 1)).toISOString().slice(0, 7).replace('-', ''))
        : [String(year), ...(month >= NEXT_YEAR_FROM ? [String(year + 1)] : [])];
    return dates.map(d => ({ league, source, dates: d }));
}

/** The part most in need of a read, or null: never read first, then the oldest. `sources`: [league, ESPN path]. */
function nextPart(sources: [string, string][], now: number): Part | null {
    const read = new Map(sqlite.getDb().prepare<[], { league: string; source: string; dates: string; read_at: number }>(
        'SELECT league, source, dates, read_at FROM sport_season_reads').all().map(r => [partKey(r), r.read_at]));
    let best: Part | null = null, oldest = Infinity;
    for (const [league, source] of sources) for (const part of partsOf(league, source, now)) {
        const key = partKey(part), at = read.get(key) ?? 0;
        if (now - at < READ_EVERY_MS || now - (attempted.get(key) ?? -Infinity) < RETRY_MS) continue;
        if (at < oldest) { best = part; oldest = at; }
    }
    if (best) attempted.set(partKey(best), now);
    return best;
}

const undecided = (name: unknown) => /^(?:TB[ACD]|to be (?:announced|confirmed|decided|determined))\b/i.test(String(name ?? '').trim());

/**
 * The competitions of an answer whose time is not settled. ESPN flags most (timeValid false, "TBD"). AFL rounds not yet
 * scheduled are not flagged: the whole round stands on one day at two or three shared times, where a scheduled round
 * spreads over several days. A real round played all at once (the EPL's last day) reads the same and is left to the
 * collector's own reads, which see it three days ahead.
 */
function openGames(json: Raw): Set<string> {
    const open = new Set<string>(), rounds = new Map<string, { ids: string[]; starts: Set<string>; days: Set<string> }>();
    for (const e of json.events as Raw[]) for (const c of (Array.isArray(e?.competitions) ? e.competitions : []) as Raw[]) {
        const id = String(c?.id), type = c?.status?.type;
        const sides = (Array.isArray(c?.competitors) ? c.competitors : []) as Raw[];
        if (c?.timeValid === false || /\bTB[ACD]\b/.test(`${type?.detail ?? ''} ${type?.shortDetail ?? ''}`)
            || sides.some(s => s?.team && undecided(s.team.displayName ?? s.team.name))) open.add(id);
        const week = e?.week?.number, date = String(c?.date || e?.date || '');
        if (!Number.isInteger(week)) continue;
        const key = `${e?.season?.year}|${e?.season?.type}|${week}`;
        const round = rounds.get(key) || { ids: [], starts: new Set<string>(), days: new Set<string>() };
        round.ids.push(id); round.starts.add(date); round.days.add(date.slice(0, 10));
        rounds.set(key, round);
    }
    for (const r of rounds.values()) if (r.ids.length >= 5 && r.days.size === 1 && r.starts.size <= 3) for (const id of r.ids) open.add(id);
    return open;
}

/** The ids an answer lists, read or not, when it is whole; null when it is empty, may be cut, or has an event with none. */
function idsOf(json: Raw): Set<string> | null {
    if (!json.events.length || json.events.length >= MOST) return null;
    const ids = new Set<string>();
    for (const e of json.events as Raw[]) {
        if (!Array.isArray(e?.competitions) || !e.competitions.length) return null;
        for (const c of e.competitions as Raw[]) {
            if (c?.id === undefined || c.id === null || c.id === '') return null;
            ids.add(String(c.id));
        }
    }
    return ids;
}

/** Keep the games to come of one answer (`games`: the same answer as sportsScoresEspn.normalize reads it). */
const save = (part: Part, json: Raw, games: CollectorGame[], now: number): void => sqlite.getDb().transaction(() => {
    const db = sqlite.getDb(), open = openGames(json), listed = new Set<string>();
    const held = new Map(db.prepare<[string, string], Pick<Row, 'id' | 'start' | 'settled' | 'data'> & { dates: string }>(
        'SELECT id, start, settled, data, dates FROM sport_season_games WHERE league = ? AND source = ?').all(part.league, part.source).map(r => [r.id, r]));
    const put = db.prepare('INSERT OR REPLACE INTO sport_season_games (id, league, source, dates, start, settled, data, read_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const same = db.prepare('UPDATE sport_season_games SET read_at = ?, missed = 0 WHERE id = ?');
    for (const g of games) {
        const state = g.snapshot.state;
        if (g.start <= now - DAY || !['scheduled', 'unknown', 'postponed', 'cancelled'].includes(state)) continue;
        listed.add(g.id);
        const settled = state === 'postponed' || state === 'cancelled' ? OFF : open.has(g.id.slice(g.id.lastIndexOf(':') + 1)) ? OPEN : SET;
        const data = JSON.stringify({ end: g.end, title: g.title, competitors: g.competitors.map(({ id, name, aliases }) => ({ id, name, aliases })),
            session: g.session, circuit: g.circuit, format: g.format });
        const old = held.get(g.id);
        if (!old || old.dates !== part.dates || old.start !== g.start || old.settled !== settled || old.data !== data)
            put.run(g.id, part.league, part.source, part.dates, g.start, settled, data, now);
        else same.run(now, g.id);
    }
    // Gone from the season (dropped, or moved to another part): only when two whole answers in a row leave it out, about a
    // day apart. A cut or empty answer, or one with an event that cannot be read, says nothing about what it leaves out.
    const named = idsOf(json), begun = new Set(games.map(g => g.id));
    const drop = db.prepare('DELETE FROM sport_season_games WHERE id = ?'), gone = db.prepare('DELETE FROM sport_season_games WHERE id = ? AND missed > 0');
    const miss = db.prepare('UPDATE sport_season_games SET missed = missed + 1 WHERE id = ?');
    for (const r of held.values()) {
        if (r.dates !== part.dates || listed.has(r.id)) continue;
        if (begun.has(r.id)) drop.run(r.id); // playing or over: not to come any more
        else if (named && !named.has(r.id.slice(r.id.lastIndexOf(':') + 1)) && !gone.run(r.id).changes) miss.run(r.id);
    }
    // it says which games there are up to a day after the last one it lists: later rounds and finals may be added yet
    const last = named ? Math.max(...(json.events as Raw[]).flatMap(e => (e.competitions as Raw[]).map(c => Date.parse(c.date || e.date))).filter(Number.isFinite)) : NaN;
    db.prepare('INSERT OR REPLACE INTO sport_season_reads (league, source, dates, read_at, covered_to) VALUES (?, ?, ?, ?, ?)').run(part.league, part.source, part.dates, now, Number.isFinite(last) ? last + DAY : null);
})();

/** The spans the stored answers of an ESPN path speak for: [league, source, from, to]. Not the edges of a year or a month, whose games ESPN files by its own day. */
function spans(): [string, string, number, number][] {
    return sqlite.getDb().prepare<[], { league: string; source: string; dates: string; covered_to: number }>('SELECT league, source, dates, covered_to FROM sport_season_reads WHERE covered_to IS NOT NULL').all().map(r => {
        const year = +r.dates.slice(0, 4), month = r.dates.length > 4 ? +r.dates.slice(4, 6) - 1 : null;
        const end = month === null ? Date.UTC(year + 1, 0, 1) : Date.UTC(year, month + 1, 1);
        return [r.league, r.source, Date.UTC(year, month ?? 0, 1) + 12 * HOUR, Math.min(end - DAY, r.covered_to)];
    });
}

/** Forget what is over, and the competitions nobody needs any more. */
function prune(leagues: Set<string>, now: number): void {
    const db = sqlite.getDb();
    db.prepare('DELETE FROM sport_season_games WHERE start < ?').run(now - 7 * DAY);
    for (const table of ['sport_season_games', 'sport_season_reads']) {
        for (const { league } of db.prepare<[], { league: string }>(`SELECT DISTINCT league FROM ${table}`).all()) {
            if (!leagues.has(league)) db.prepare(`DELETE FROM ${table} WHERE league = ?`).run(league);
        }
    }
}

interface Held { id: string; start: number; observedAt?: number | undefined }
/**
 * The collector's catalogue with the season's games up to `aheadMs` ahead: what a recording rule books from. Of a game
 * both hold, the one read last counts (the season's by the last answer that listed this game, not the last one asked for). Never from the season: a game whose time is not settled or that is off, nor one
 * the collector has looked for since, on its day, and not found.
 */
function withSeason<G extends Held>(catalogue: G[], now: number, aheadMs: number): (G | SeasonGame)[] {
    const db = sqlite.getDb();
    let rows: Row[];
    try {
        rows = db.prepare<[number, number], Row>(`SELECT g.id, g.league, g.start, g.settled, g.data, g.read_at FROM sport_season_games g WHERE g.start > ? AND g.start < ?`).all(now - 12 * HOUR, now + aheadMs);
    } catch { return catalogue; }
    const season = new Map(rows.map(r => [r.id, r])), out: (G | SeasonGame)[] = [];
    const known = new Set<string>(), elsewhere = db.prepare<[string], Pick<Row, 'start' | 'settled' | 'read_at'>>(`SELECT start, settled, read_at FROM sport_season_games WHERE id = ?`);
    for (const g of catalogue) {
        known.add(g.id);
        const s = season.get(g.id) ?? (g.start > now - 12 * HOUR && g.id.startsWith('espn:') ? elsewhere.get(g.id) : undefined); // (one long past here may be to come there)
        const newer = s && s.read_at > (g.observedAt ?? 0);
        if (!s || (!newer && g.start <= now + OFTEN_MS)) out.push(g);
        else if (s.settled === OFF && newer) continue;
        else if (s.start === g.start) { if (s.settled !== OPEN || g.start <= now + OFTEN_MS) out.push(g); }
        else if (!newer) out.push(g);
        else if (s.settled === SET) out.push({ ...g, start: s.start });
    }
    const looked = new Map(db.prepare<[], { league: string; covered_from: number; covered_to: number; observed_at: number }>(
        'SELECT league, covered_from, covered_to, observed_at FROM sports_dashboard_coverage').all().map(c => [c.league, c]));
    for (const r of rows) {
        if (known.has(r.id) || r.settled !== SET) continue;
        const c = looked.get(r.league);
        if (c && c.observed_at > r.read_at && r.start >= c.covered_from && r.start < c.covered_to) continue;
        out.push({ id: r.id, league: r.league, start: r.start, observedAt: r.read_at, ...JSON.parse(r.data) } as SeasonGame);
    }
    return out;
}

/**
 * A game with the start it has now, for whether its one-game rule still waits (gameRuleLife) and what that rule shows: the
 * collector's (`held`) until the season, read later, says another. The collector finds a moved game again only days before it.
 */
function withStart<G extends Held>(id: string | null | undefined, held: G | null | undefined): G | { start: number } | null {
    try {
        const s = id ? sqlite.getDb().prepare<[string, number], { start: number }>(`SELECT start FROM sport_season_games WHERE id = ? AND settled <> ${OFF} AND read_at > ?`).get(id, held?.observedAt ?? 0) : null;
        if (s) return held ? { ...held, start: s.start } : { start: s.start };
    } catch { /* no season stored */ }
    return held ?? null;
}

function _reset(): void { attempted.clear(); }

export { nextPart, partsOf, save, prune, withSeason, withStart, spans, MAX_BYTES, _reset };
