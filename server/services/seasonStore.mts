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
 * Not here: competitions with their own feed (sportFeeds.mts gives their whole season already), and tennis, golf, UFC,
 * IndyCar and NASCAR (sportIndividual.mts), which keep the collector's reach.
 */
import * as sqlite from '../db/sqlite.mts';
import * as officialGames from './officialGames.mts';
import { offIds, openIds } from './sportsScoresEspn.mts';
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

export interface Part { league: string; source: string; dates: string }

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
    const db = sqlite.getDb(), open = openGames(json, part.league, part.source), read = new Set(games.map(g => g.id));
    const facts = games.map(g => officialGames.factOf(g, asked, !open.has(g.id)));
    for (const [id, state] of offIds(json, part.league, part.source)) if (!read.has(id)) facts.push({ id, league: part.league, asked, state }); // off, though its date or a side cannot be read
    const news = db.transaction(() => {
        db.prepare('INSERT OR REPLACE INTO sport_season_reads (league, source, dates, read_at) VALUES (?, ?, ?, ?)').run(part.league, part.source, part.dates, now);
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
}

function _reset(): void { attempted.clear(); }

export { nextPart, partsOf, save, prune, MAX_BYTES, _reset };
