/**
 * #458 (Mark, 22 Dec 2026: "store the whole season"): every game still to come of each competition the score collector
 * reads from ESPN, read about once a day. The collector's catalogue stays as it was (the next 72 hours, read often, what
 * every page reads); this is a table of its own, which officialGames.mts reads beside it, so a long ESPN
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
import { offIds } from './sportsScoresEspn.mts';
import { count } from './sportsDashboardStore.mts';
import type { Raw } from './sportFetch.mts';
import type { CollectorGame } from './sportsScoresEspn.mts';

const HOUR = 3600e3, DAY = 24 * HOUR;
/** An answer is kept this long, and one that failed is asked for again after this. */
const READ_EVERY_MS = DAY, RETRY_MS = HOUR;
/** The largest answer allowed: an NHL month was 6.1 MB and an MLS year 6.3 MB. */
const MAX_BYTES = 12 * 1024 * 1024;
const BY_MONTH = new Set(['basketball/nba', 'baseball/mlb', 'hockey/nhl']);
const MONTHS_AHEAD = 10;
/** From July the next calendar year is read too: seasons that cross it are out, and the next ones start to appear. */
const NEXT_YEAR_FROM = 6;
/** A change to a game this near is acted on at once (onChange): as far ahead as a recording rule looks. */
const NEAR_MS = 8 * DAY;

export interface Part { league: string; source: string; dates: string }
/** A game to come. `settled` 0: its time or a side is not set yet; `state`: scheduled, postponed, cancelled or unknown; `asked`: the number of the request that last listed it (sportsDashboardStore.nextRead). */
export interface SeasonRow { id: string; league: string; start: number; settled: number; state: string; data: string; asked: number }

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

let changed: (() => void) | null = null;
/** `heard()` once an answer is stored that puts a game of the next days on, off or at another time (one listener: officialGames). */
function onChange(heard: () => void): void { changed = heard; }

/**
 * Keep the games to come of one answer (`games`: the same answer as sportsScoresEspn.normalize reads it; `now` and
 * `asked`: when it was asked for, and that request's number). A game it leaves out stays as it was, whatever the answer
 * looks like: only what ESPN says of a game changes it (another time, off, played), never its absence (Codex on 4.4.0,
 * round 2). One it really deleted books nothing unless the guide lists those two sides then, and goes a week after its day.
 */
function save(part: Part, json: Raw, games: CollectorGame[], now: number, asked: number): void {
    if (store(part, json, games, now, asked) && changed) try { changed(); } catch (err) { console.warn('[Sports] a changed season was not passed to the recorder:', (err as Error).message); }
}
const store = (part: Part, json: Raw, games: CollectorGame[], now: number, asked: number): boolean => sqlite.getDb().transaction(() => {
    let news = false;
    const db = sqlite.getDb(), open = openGames(json);
    const held = new Map(db.prepare<[string, string], Omit<SeasonRow, 'league' | 'asked'> & { dates: string }>(
        'SELECT id, start, settled, state, data, dates FROM sport_season_games WHERE league = ? AND source = ?').all(part.league, part.source).map(r => [r.id, r]));
    const put = db.prepare('INSERT OR REPLACE INTO sport_season_games (id, league, source, dates, start, settled, state, data, asked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const say = db.prepare('UPDATE sport_season_games SET state = ?, asked = ? WHERE id = ?'), drop = db.prepare('DELETE FROM sport_season_games WHERE id = ?');
    for (const g of games) {
        let { state } = g.snapshot;
        if (!['scheduled', 'unknown', 'postponed', 'cancelled'].includes(state)) { drop.run(g.id); continue; } // playing or over: not to come any more
        if (g.start <= now - DAY) continue;
        const settled = open.has(g.id.slice(g.id.lastIndexOf(':') + 1)) ? 0 : 1;
        const data = JSON.stringify({ end: g.end, title: g.title, competitors: g.competitors.map(({ id, name, aliases }) => ({ id, name, aliases })),
            session: g.session, circuit: g.circuit, format: g.format });
        const old = held.get(g.id);
        if (state === 'unknown' && old) state = old.state; // not readable: it says nothing new
        if ((!old || old.start !== g.start || old.settled !== settled || old.state !== state) && Math.min(g.start, old?.start ?? Infinity) < now + NEAR_MS) news = true;
        if (!old || old.dates !== part.dates || old.start !== g.start || old.settled !== settled || old.state !== state || old.data !== data)
            put.run(g.id, part.league, part.source, part.dates, g.start, settled, state, data, asked);
        else say.run(state, asked, g.id);
    }
    const read = new Set(games.map(g => g.id));
    for (const [id, state] of offIds(json, part.league, part.source)) { // off, though its date or a side cannot be read
        const old = held.get(id);
        if (!old || read.has(id)) continue;
        if (old.state !== state && old.start < now + NEAR_MS) news = true;
        say.run(state, asked, id);
    }
    db.prepare('INSERT OR REPLACE INTO sport_season_reads (league, source, dates, read_at) VALUES (?, ?, ?, ?)').run(part.league, part.source, part.dates, now);
    if (news) count(db, 'revision');
    return news;
})();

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

const COLUMNS = 'id, league, start, settled, state, data, asked';
/** The stored games of these ids, and those starting between two times (officialGames.mts). */
const rowsOf = (ids: string[]): SeasonRow[] => sqlite.getDb().prepare<[string], SeasonRow>(`SELECT ${COLUMNS} FROM sport_season_games WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
const rowsBetween = (from: number, to: number): SeasonRow[] => sqlite.getDb().prepare<[number, number], SeasonRow>(`SELECT ${COLUMNS} FROM sport_season_games WHERE start > ? AND start < ?`).all(from, to);

function _reset(): void { attempted.clear(); }

export { nextPart, partsOf, save, prune, onChange, rowsOf, rowsBetween, MAX_BYTES, _reset };
