/**
 * #530: the sports whose season is not one competition's scoreboard, for the season store (seasonStore.mts).
 *
 * - Cricket's internationals and "Other cricket" are played in series, each with an ESPN id of its own. The collector finds
 *   a series from the daily lists of the next three days, so a tour was unknown until then. The same list by month
 *   (`cricket/scorepanel?dates=202701`) names every series with its matches, so its games are taken straight from it.
 *   ESPN stops at 200 matches without a `limit` and at 300 whatever it says (22 Dec 2026: January had 277; December was cut
 *   at the 16th), so the rest of a cut month is read by day (restOf). A whole year is refused (504).
 * - Tennis, golf, UFC, IndyCar and NASCAR (sportIndividual.mts) are read by month too: a finished year is far too large
 *   (the ATP's 2026 was 20 MB). One answer serves both leagues of a feed (Grand Slams and ATP Tour).
 *
 * As read here, a tournament's start is ESPN's day marker (midnight US Eastern), as it is on its card.
 */
import * as espn from './sportsScoresEspn.mts';
import * as individual from './sportIndividual.mts';
import { cricketGroupOf } from './sportsFixturesEspn.mts';
import { ESPN_LEAGUE_PATHS } from './sportsFixtures.mts';
import { CRICKET_GROUPS, OTHER_CRICKET } from './sportCatalog.mts';
import type { Raw } from './sportFetch.mts';
import type { CollectorGame } from './sportsScoresEspn.mts';

const PANEL = 'cricket/scorepanel';
/** ESPN's limit; and, should it lower it: a list this long that stops days before its month does is taken for cut too. */
const PANEL_MOST = 300, PANEL_LONG = 200, DAY = 86400e3;
const EASTERN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const CRICKET = [...CRICKET_GROUPS, OTHER_CRICKET];

/**
 * What one answer says of one competition: `json` holds only the events `games` were read from; `open`, for the sports of
 * individuals: the games whose time is not set (theirs is one card per event, so a bout or a match called off is no game off).
 */
export interface Answer { league: string; source: string; json: Raw; games: CollectorGame[]; open?: Set<string> }

/** Each list to read by month for the wanted competitions: its ESPN path and the competitions it is for. */
function tours(wanted: Iterable<string>): { source: string; leagues: string[] }[] {
    const out = new Map<string, string[]>();
    for (const league of wanted) {
        const source = CRICKET.includes(league) ? PANEL : individual.has(league) ? individual.LEAGUES[league]!.path : null;
        if (source) (out.get(source) || out.set(source, []).get(source)!).push(league);
    }
    return [...out].map(([source, leagues]) => ({ source, leagues }));
}

/** The address of one of its answers. */
const urlOf = (source: string, dates: string): string => `${espn.BASE}${source}${source === PANEL ? '' : '/scoreboard'}?dates=${dates}&limit=1000`;

/** Whether an answer can be read at all. */
const readable = (source: string, json: Raw): boolean => Array.isArray(source === PANEL ? json?.scores : json?.events);

/** The series of a month's list that `league` takes (the collector's own rule: by international class, never a series with a competition of its own). */
function series(json: Raw, league: string): Answer[] {
    const fixed = new Set(Object.values(ESPN_LEAGUE_PATHS).flat()), out: Answer[] = [];
    for (const block of json.scores as Raw[]) {
        const id = String(block?.leagues?.[0]?.id ?? ''), source = `cricket/${id}`;
        if (!/^\d{1,12}$/.test(id) || fixed.has(source) || !Array.isArray(block.events)) continue;
        const events = league === OTHER_CRICKET ? (block.events as Raw[]).filter(e => cricketGroupOf([e]) === null)
            : cricketGroupOf(block.events) === league ? block.events as Raw[] : [];
        if (!events.length) continue;
        const own = { leagues: block.leagues, events };
        out.push({ league, source, json: own, games: espn.normalize(own, league, source) });
    }
    return out;
}

/** The days (YYYYMMDD) of a month's cricket list that ESPN left out: from the day before the last it lists (that day may be cut, and may be another one in the United States) to the month's end. */
function restOf(source: string, dates: string, json: Raw): string[] {
    if (source !== PANEL || dates.length !== 6) return [];
    const events = (json.scores as Raw[]).flatMap(b => (Array.isArray(b?.events) ? b.events as Raw[] : []));
    const from = Date.UTC(+dates.slice(0, 4), +dates.slice(4) - 1, 1), end = Date.UTC(+dates.slice(0, 4), +dates.slice(4), 1);
    const last = Math.max(from, ...events.map(e => Date.parse(e?.date)).filter(t => t < end)), out: string[] = [];
    if (events.length < PANEL_MOST && (events.length < PANEL_LONG || last > end - 3 * DAY)) return [];
    for (let day = Math.max(from, (Math.floor(last / DAY) - 1) * DAY); day < end; day += DAY) out.push(new Date(day).toISOString().slice(0, 10).replaceAll('-', ''));
    return out;
}

/**
 * A race or a fight night whose time is not set: ESPN says so, or it stands at midnight US Eastern (36 of NASCAR's 40 races
 * of 2027 do, called valid). A night starts with its first bout, as its card does; one bout without a time may be that one. A tournament's start is a day, never an hour, so it is always known.
 */
function unset(json: Raw, league: string, source: string, games: CollectorGame[]): Set<string> {
    const out = new Set(individual.LEAGUES[league]!.dated ? games.filter(g => EASTERN.format(g.start) === '00:00').map(g => g.id) : []);
    if (individual.LEAGUES[league]!.dated) for (const e of json.events as Raw[]) for (const c of (Array.isArray(e?.competitions) && e.competitions.length ? e.competitions : [e]) as Raw[]) {
        const type = (c?.status ?? e?.status)?.type;
        if ((c?.timeValid ?? e?.timeValid) === false || /\bTB[ACD]\b/.test(`${type?.detail ?? ''} ${type?.shortDetail ?? ''}`)) out.add(`espn:${source}:${e?.id}`);
    }
    return out;
}

/** What an answer says, for each of the competitions it was asked for. */
function answersOf(source: string, leagues: string[], json: Raw): Answer[] {
    return leagues.flatMap(league => (source === PANEL ? series(json, league)
        : individual.has(league) ? [individual.normalize(json, league, source)].map(games => ({ league, source, json, games, open: unset(json, league, source, games) }))
            : [{ league, source, json, games: espn.normalize(json, league, source) }]));
}

export { tours, urlOf, readable, answersOf, restOf };
