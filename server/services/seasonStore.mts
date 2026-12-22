/**
 * #458 (Mark, 22 Dec 2026: "store the whole season"): every game still to come of each competition the score collector
 * reads from ESPN, read about once a day into the official games (officialGames.mts). The collector's catalogue stays as it
 * was (the next 72 hours, read often, what every page reads), so a long ESPN outage or a listing more than three days ahead
 * still finds its game, and no page pays for a season's rows. Kept here: when each answer was last read.
 *
 * How ESPN answers (measured 22 Dec 2026): `dates=2027` gives a calendar year, at most 1,000 events, `dates=202703` a
 * month; date ranges answer HTTP 400. NBA, MLB and NHL pass 1,000 a year, so they are read by month. A month's answer
 * can miss a game on its last day (AFL, NRL), so every other competition is read by year.
 *
 * Cricket's series, tennis, golf, UFC, IndyCar and NASCAR are read by month (seasonTours.mts, #530). Not here: competitions
 * with their own feed (sportFeeds.mts gives their whole season already).
 */
import * as sqlite from '../db/sqlite.mts';
import * as officialGames from './officialGames.mts';
import * as seasonTours from './seasonTours.mts';
import { offIds, openIds } from './sportsScoresEspn.mts';
import type { Raw } from './sportFetch.mts';
import type { Answer } from './seasonTours.mts';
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

/** One answer: `also`: the other competitions it is for as well. */
export interface Part { league: string; source: string; dates: string; also?: string[] }

const attempted = new Map<string, number>(); // part -> the last time this run asked for it
const partKey = (p: Part) => `${p.league}|${p.source}|${p.dates}`;
const leaguesOf = (p: Part): string[] => [p.league, ...(p.also ?? [])];

const months = (now: number): string[] => {
    const at = new Date(now);
    return Array.from({ length: MONTHS_AHEAD }, (_, i) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + i, 1)).toISOString().slice(0, 7).replace('-', ''));
};

/** The answers a competition's games to come are in. */
function partsOf(league: string, source: string, now: number): Part[] {
    const at = new Date(now), year = at.getUTCFullYear(), month = at.getUTCMonth();
    const dates = BY_MONTH.has(source)
        ? months(now)
        : [String(year), ...(month >= NEXT_YEAR_FROM ? [String(year + 1)] : [])];
    return dates.map(d => ({ league, source, dates: d }));
}

/**
 * The part most in need of a read, or null: the one longest neither read nor asked for (so one that keeps failing never
 * holds up the rest), the nearest days first. `sources`: [league, ESPN path]; `wanted`:
 * every competition in use, for the tours (one of them not read yet, newly followed, has its months read again).
 */
function pick(sources: [string, string][], now: number, wanted: Iterable<string>): Part | null {
    const read = new Map(sqlite.getDb().prepare<[], { league: string; source: string; dates: string; read_at: number }>(
        'SELECT league, source, dates, read_at FROM sport_season_reads').all().map(r => [partKey(r), r.read_at]));
    let best: Part | null = null, oldest = Infinity;
    const parts = sources.flatMap(([league, source]) => partsOf(league, source, now));
    const today = new Date(now).toISOString().slice(0, 10).replaceAll('-', '');
    for (const { source, leagues: [league, ...also] } of seasonTours.tours(wanted)) {
        const days = [...read.keys()].map(key => key.split('|') as [string, string, string]).filter(([l, s, d]) => l === league && s === source && d.length === 8 && d >= today).map(([, , d]) => d);
        for (const dates of [...months(now), ...days]) parts.push({ league: league!, source, dates, also });
    }
    for (const part of parts) {
        const key = partKey(part), at = Math.min(...leaguesOf(part).map(league => read.get(partKey({ ...part, league })) ?? 0));
        if (now - at < READ_EVERY_MS || now - (attempted.get(key) ?? -Infinity) < RETRY_MS) continue;
        const last = Math.max(at, attempted.get(key) ?? 0);
        if (last < oldest || (last === oldest && daysOf(part) < daysOf(best!))) { best = part; oldest = last; }
    }
    return best;
}
const daysOf = (p: Part): string => p.dates.padEnd(8, '0');
/** The same, noted as asked for now. */
function nextPart(sources: [string, string][], now: number, wanted: Iterable<string> = []): Part | null {
    const part = pick(sources, now, wanted);
    if (part) attempted.set(partKey(part), now);
    return part;
}
/** Whether there is one: the collector then keeps a request of its pass for it. */
const isDue = (sources: [string, string][], now: number, wanted: Iterable<string>): boolean => pick(sources, now, wanted) !== null;

/**
 * The games of an answer whose time is not settled (full ids). ESPN flags most (openIds). AFL rounds not yet
 * scheduled are not flagged: the whole round stands on one day at two or three shared times, where a scheduled round
 * spreads over several days. A real round played all at once (the EPL's last day) reads the same and is left to the
 * collector's own reads, which see it three days ahead.
 */
function openGames(json: Raw, league: string, source: string): Set<string> {
    const open = openIds(json, league, source), rounds = new Map<string, { ids: string[]; starts: Set<string>; days: Set<string> }>();
    for (const e of json.events as Raw[]) for (const c of (Array.isArray(e?.competitions) ? e.competitions : []) as Raw[]) {
        const week = e?.week?.number, date = String(c?.date || e?.date || '');
        if (!Number.isInteger(week)) continue;
        const key = `${e?.season?.year}|${e?.season?.type}|${week}`;
        const round = rounds.get(key) || { ids: [], starts: new Set<string>(), days: new Set<string>() };
        round.ids.push(`espn:${source}:${c?.id}`); round.starts.add(date); round.days.add(date.slice(0, 10));
        rounds.set(key, round);
    }
    for (const r of rounds.values()) if (r.ids.length >= 5 && r.days.size === 1 && r.starts.size <= 3) for (const id of r.ids) open.add(id);
    return open;
}

/**
 * Keep what one answer says (`games`: the same answer as sportsScoresEspn.normalize reads it; `now` and `asked`: when it
 * was asked for, and that request's number). A game it leaves out stays as it was, whatever the answer looks like: only
 * what ESPN says of a game changes it, never its absence (Codex on 4.4.0, round 2). One it really deleted books nothing
 * unless the guide lists those two sides then, and goes a week after its day.
 */
function save(part: Part, json: Raw, games: CollectorGame[], now: number, asked: number): void {
    write(part, json, [{ league: part.league, source: part.source, json, games }], now, asked);
}
/** The same of an answer as it came, for every competition it was asked for; one that cannot be read leaves the part due. */
function keep(part: Part, json: Raw, now: number, asked: number): void {
    if (seasonTours.readable(part.source, json)) write(part, json, seasonTours.answersOf(part.source, leaguesOf(part), json), now, asked);
}
function write(part: Part, answer: Raw, answers: Answer[], now: number, asked: number): void {
    const db = sqlite.getDb(), facts: officialGames.Fact[] = [];
    for (const { league, source, json, games, open: unset } of answers) {
        const open = unset ?? openGames(json, league, source), read = new Set(games.map(g => g.id));
        for (const g of games) facts.push(officialGames.factOf(g, asked, !open.has(g.id)));
        if (!unset) for (const [id, state] of offIds(json, league, source)) if (!read.has(id)) facts.push({ id, league, asked, state }); // off, though its date or a side cannot be read
    }
    const news = db.transaction(() => {
        const mark = db.prepare('INSERT OR REPLACE INTO sport_season_reads (league, source, dates, read_at) VALUES (?, ?, ?, ?)');
        const rest = seasonTours.restOf(part.source, part.dates, answer), due = db.prepare('INSERT OR IGNORE INTO sport_season_reads (league, source, dates, read_at) VALUES (?, ?, ?, 0)');
        for (const league of leaguesOf(part)) {
            mark.run(league, part.source, part.dates, now);
            for (const day of rest) due.run(league, part.source, day); // a month cut short: these days are read one by one (nextPart)
        }
        return officialGames.take(db, facts, now);
    })();
    officialGames.tell(news);
}

/** Forget what is over, and the competitions nobody needs any more. */
function prune(leagues: Set<string>, now: number): void {
    const db = sqlite.getDb();
    officialGames.prune(db, now, leagues);
    for (const { league } of db.prepare<[], { league: string }>('SELECT DISTINCT league FROM sport_season_reads').all()) {
        if (!leagues.has(league)) db.prepare('DELETE FROM sport_season_reads WHERE league = ?').run(league);
    }
    db.prepare('DELETE FROM sport_season_reads WHERE length(dates) = 8 AND dates < ?').run(new Date(now - DAY).toISOString().slice(0, 10).replaceAll('-', ''));
}

function _reset(): void { attempted.clear(); }

/** The address a part is asked at. */
const urlOf = (part: Part): string => seasonTours.urlOf(part.source, part.dates);

export { nextPart, isDue, partsOf, urlOf, save, keep, prune, MAX_BYTES, _reset };
