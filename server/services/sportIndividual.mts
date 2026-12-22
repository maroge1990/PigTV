/**
 * #197 (D-41 points 5 and 6): the sports followed by individuals, from ESPN, as the score collector's games (the shape
 * sportsScoresEspn.normalize gives). One card per event, never per match: ESPN lists a tennis tournament as its draws
 * (hundreds of matches), a golf tournament as one leaderboard, a UFC night as its bouts, and an IndyCar or NASCAR Cup
 * weekend as its race only (no practice or qualifying times). Shapes checked on 1 Nov 2026.
 *
 *   Grand Slams      ATP's feed, the events it marks `major` (every draw, men's and women's, is in it)
 *   ATP Tour, WTA Tour  their feeds without the majors (WTA's feed repeats each major: never taken from it)
 *   Majors           PGA Tour's feed, the four men's majors by name; PGA Tour the rest of it
 *   DP World Tour, LIV, LPGA  their feeds (the women's majors stay under LPGA)
 *   UFC              by date, one card per night from the first bout to the last bout's start plus FIGHT_TAIL
 *   IndyCar, NASCAR  by date, one card per race, RACE_LENGTH long
 *
 * A card's `players` are the names in its draw, field, card or entry list, what a followed player, fighter or driver is
 * found by (sportsDashboard.followMatchesFor); they never reach a client. Tennis and golf ask for this week's events
 * (no date): a tournament spans days, and its feed is large (a Grand Slam's is ~1.9 MB), so MAX_BYTES is its own.
 */
export interface LeagueSpec { path: string; kind: 'tennis' | 'golf' | 'fight' | 'race'; major?: boolean; dated?: boolean }
const LEAGUES: Record<string, LeagueSpec> = {
    'Grand Slams': { path: 'tennis/atp', kind: 'tennis', major: true },
    'ATP Tour': { path: 'tennis/atp', kind: 'tennis', major: false },
    'WTA Tour': { path: 'tennis/wta', kind: 'tennis', major: false },
    Majors: { path: 'golf/pga', kind: 'golf', major: true },
    'PGA Tour': { path: 'golf/pga', kind: 'golf', major: false },
    'DP World Tour': { path: 'golf/eur', kind: 'golf' },
    LIV: { path: 'golf/liv', kind: 'golf' },
    LPGA: { path: 'golf/lpga', kind: 'golf' },
    UFC: { path: 'mma/ufc', kind: 'fight', dated: true },
    IndyCar: { path: 'racing/irl', kind: 'race', dated: true },
    NASCAR: { path: 'racing/nascar-premier', kind: 'race', dated: true }
};
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_PLAYERS = 800;
const H = 3600000;
const FIGHT_TAIL = 4 * H;
const RACE_LENGTH = 4 * H;
// ESPN's golf endDate is the start (US Eastern midnight) of the last round's day.
const LAST_ROUND_DAY = 24 * H;
const GOLF_MAJOR = /^(?:Masters Tournament|PGA Championship|U\.S\. Open|The Open(?: Championship)?)$/i;

const has = (league: string) => Object.hasOwn(LEAGUES, league);
const text = (v: unknown, max = 160) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const id = (v: unknown) => /^[A-Za-z0-9_-]{1,80}$/.test(String(v ?? '')) ? String(v) : null;
const time = (v: string | null | undefined) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };

import { personKey } from './textFold.mts'; // accents, case, punctuation and the Nordic letters ignored
import { espnState } from './espnState.mts';
import * as sportsFixturesEspn from './sportsFixturesEspn.mts';
import type { Raw } from './sportFetch.mts';
import type { CollectorGame, Snapshot } from './sportsScoresEspn.mts';

type State = [state: string, breakLabel?: string];

/** #272 (0548): a match, bout, round or event in C-O/C-V's words: espnState's own, a pause in a match is play (no break of its own). */
function stateOf(status: Raw): string {
    const { state } = espnState(status);
    return state === 'break' ? 'live' : state;
}

/** The names of one competitor: a player, or a doubles pair's two. */
function namesOf(competitor: Raw): string[] {
    const pair = competitor?.roster?.athletes;
    return (Array.isArray(pair) ? pair : [competitor?.athlete]).map(a => text(a?.displayName, 80)).filter(n => n && n !== 'TBD');
}
// A tournament's own status can't be trusted (the Paris Masters said "Final" on its second day): its matches say. Play
// on: live; matches still to come after some were played: a break between them; none to come: finished.
function tennisState(matches: Raw[]): State {
    const states = matches.map(c => stateOf(c?.status));
    if (states.includes('live')) return ['live'];
    if (states.includes('scheduled')) return states.includes('finished') ? ['break', 'Between matches'] : ['scheduled'];
    return states.length && states.every(s => ['finished', 'cancelled'].includes(s)) ? ['finished'] : ['unknown'];
}
// A golf round's status says "Play Complete" each evening: the event's says whether the tournament goes on.
function golfState(event: Raw, round: Raw): State {
    const state = stateOf(event?.status || round?.status), played = stateOf(round?.status);
    if (state === 'live' && played === 'finished') {
        const n = round?.status?.period;
        return ['break', Number.isInteger(n) && n > 0 ? `Round ${n} complete` : 'Between rounds'];
    }
    return [state];
}
const snapshot = ([state, breakLabel]: State, progress: Snapshot['progress'] = {}): Snapshot => ({ state, ...(breakLabel ? { breakLabel } : {}), progress, scores: null, situation: null });
function playersOf(competitions: Raw[]) {
    const out = new Set<string>();
    for (const c of competitions) for (const x of Array.isArray(c?.competitors) ? c.competitors : []) {
        for (const n of namesOf(x)) if (out.size < MAX_PLAYERS) out.add(n);
    }
    return [...out].sort((a, b) => a.localeCompare(b)); // by name: a leaderboard's or a result's order is never kept
}
/**
 * #377 (Codex round 1 on 0997): while results are withheld (a score delay, spoilers hidden) a tennis name is shown, or a
 * follow matched by it, only when it was known before any result of the event. The one rule, for the events page
 * (sportPageEvents) and the front page's follows (sportsDashboard, through a card's `safePlayers`):
 *  - a round is an opening round by ESPN's round id (1 the main draw's first, 11 qualifying's first); by its name only
 *    when there is no id ("Round 1", "1st Round", "First Round", "Qualifying 1st Round", "Round Robin"); an id and a
 *    name that disagree (an opening id with a later round's name, or the reverse) are not an opening round (fail closed);
 *  - every slot of qualifying's opening round is known before (its entrants);
 *  - (1001, fix validation on 1000) a main-draw opening slot is known before only with affirmative per-player evidence
 *    of a direct entry: ESPN's seed (`curatedRank.current`: a qualifier is never seeded) or an explicit entry of
 *    DA / WC / SE / PR. ESPN's tennis scoreboard as captured carries no entry field, so in practice it is the seed. It
 *    is never inferred from the qualifying rounds (listed or not, begun or not: a read may be partial), nothing is
 *    remembered across reads, and a slot whose player has a Q / LL marker on any match of the draw, or plays a
 *    qualifying round, in the same read (1002), is withheld even when seeded. An unseeded Round 1 name is therefore withheld while results are;
 *  - every later round's slots are not.
 */
const OPENING_NAME = /^(?:qualifying\s+)?(?:round\s+1|1st\s+round|first\s+round)$|^round[\s-]+robin$/i;
const LATER_NAME = /^(?:qualifying\s+)?(?:round\s+(?:[2-9]|\d{2,})|(?:2nd|3rd|\d+th)\s+round|(?:second|third|fourth)\s+round|round\s+of\s+\d+|quarter-?finals?|semi-?finals?|finals?)$/i;
const QUALIFYING_IDS = new Set([11, 12, 13, 14, 15]);
/** ESPN round `{ id, displayName }` -> { opening, qualifying } (opening false when the id and the name disagree). */
function roundClass(round: Raw) {
    const n = Number(round?.id), name = text(round?.displayName, 60);
    const idKnown = round?.id !== undefined && round?.id !== null && round?.id !== '' && Number.isInteger(n) && n > 0;
    const idOpen = idKnown ? n === 1 || n === 11 : null;
    const nameOpen = OPENING_NAME.test(name) ? true : LATER_NAME.test(name) ? false : null;
    const idQual = idKnown ? QUALIFYING_IDS.has(n) : null, nameQual = name ? /qualif/i.test(name) : null;
    const conflict = (idOpen !== null && nameOpen !== null && idOpen !== nameOpen)
        || (idQual !== null && nameQual !== null && idQual !== nameQual);
    // 0999 (H2): either a qualifying id or a qualifying name is qualifying evidence
    const qualifying = idQual === true || nameQual === true;
    return { opening: !conflict && (idOpen ?? nameOpen ?? false), qualifying };
}
const ENTRY_MARK = /^\(?(?:q|ll|qualifier|lucky[\s-]*loser)\)?$/i;
function marked(x: Raw) {
    const fields = [x?.entry, x?.entryStatus, x?.seed, x?.athlete?.entry, x?.curatedRank?.entry,
        x?.qualifier === true ? 'Q' : null, x?.luckyLoser === true ? 'LL' : null];
    if (fields.some(v => typeof v === 'string' && ENTRY_MARK.test(v.trim()))) return true;
    const names = [x?.athlete?.displayName, x?.roster?.displayName, ...(Array.isArray(x?.roster?.athletes) ? (x.roster.athletes as Raw[]).map(a => a?.displayName) : [])];
    return names.some(v => typeof v === 'string' && /\((?:q|ll)\)\s*$/i.test(v.trim()));
}
// a competitor's identities: ESPN's id (never a TBD's negative one) and each name
const slotKeys = (x: Raw): string[] => [...(x?.id !== undefined && x?.id !== null && !String(x.id).startsWith('-') ? [`id:${x.id}`] : []),
    // 1002: a name's trailing "(Q)" / "(LL)" marker is not part of who it is
    ...namesOf(x).map(n => `name:${personKey(n.replace(/\s*\((?:q|ll)\)\s*$/i, ''))}`)];
const DIRECT_ENTRY = /^\(?(?:da|wc|se|pr|direct(?:\s+acceptance)?|wild\s*card|special\s+exempt|protected\s+ranking)\)?$/i;
const directMarked = (x: Raw) => Number.isInteger(x?.curatedRank?.current)
    || [x?.entry, x?.entryStatus, x?.athlete?.entry].some(v => typeof v === 'string' && DIRECT_ENTRY.test(v.trim()));
const competitorsOf = (c: Raw): Raw[] => (Array.isArray(c?.competitors) ? c.competitors : []);
/** #377: each competition of a tennis event (by object) -> one boolean per competitor in ESPN's array: known before. */
function knownBefore(event: Raw) {
    const out = new Map<Raw, boolean[]>();
    for (const g of Array.isArray(event?.groupings) ? event.groupings : []) {
        const comps: Raw[] = ((Array.isArray(g?.competitions) ? g.competitions : []) as Raw[]).filter(c => c && typeof c === 'object');
        const classes = new Map(comps.map(c => [c, roundClass(c.round)]));
        // 1002: a player (by id or name) of a qualifying round, or with a Q / LL marker on any match of the draw in this
        // read, is never shown in Round 1
        const qual = [...comps.filter(c => classes.get(c)!.qualifying).flatMap(competitorsOf),
            ...comps.flatMap(competitorsOf).filter(marked)].map(slotKeys);
        // 1003: the same player when both records carry ESPN ids and they agree; by name only when either has no id
        const same = (a: string[], b: string[]) => {
            const ia = a.find(k => k.startsWith('id:')), ib = b.find(k => k.startsWith('id:'));
            if (ia && ib) return ia === ib;
            return a.some(k => k.startsWith('name:') && b.includes(k));
        };
        const direct = (x: Raw) => { const keys = slotKeys(x); return !marked(x) && !qual.some(q => same(keys, q)) && directMarked(x); };
        for (const c of comps) {
            const { opening, qualifying } = classes.get(c)!;
            out.set(c, competitorsOf(c).map(x => opening && (qualifying || direct(x))));
        }
    }
    return out;
}
/** #377: a tennis event's names known before any result (knownBefore), sorted as `players`. */
function safePlayersOf(event: Raw) {
    const out = new Set<string>();
    for (const [c, keep] of knownBefore(event)) c.competitors.forEach((x: Raw, i: number) => { if (keep[i]) for (const n of namesOf(x)) if (out.size < MAX_PLAYERS) out.add(n); });
    return [...out].sort((a, b) => a.localeCompare(b));
}
function place(venue: Raw) {
    const name = text(venue?.fullName || venue?.displayName);
    if (!name) return null;
    const [city, country] = name.includes(',') && !venue?.address ? name.split(',').map(s => s.trim()) : [text(venue?.address?.city), text(venue?.address?.country)];
    return { name, city: city || '', country: country || '' };
}
const card = (fields: Pick<CollectorGame, 'id' | 'league' | 'start' | 'title' | 'snapshot'> & Partial<CollectorGame>): CollectorGame => ({ end: null, format: null, session: null, circuit: null, competitors: [], ...fields });

/** The collector's games for `league` from one answer of its ESPN feed (`source` its path). */
function normalize(json: Raw, league: string, source: string): CollectorGame[] {
    const spec = LEAGUES[league];
    if (!spec || source !== spec.path || !Array.isArray(json?.events)) return [];
    const out: CollectorGame[] = [];
    // 1.14.0 (C-R): the tour's or promotion's logo (raw; the card registers it), absent when none
    const competitionLogo = sportsFixturesEspn.leagueLogo(json);
    for (const e of json.events.slice(0, 200)) {
        const eventId = id(e?.id), title = text(e?.name);
        if (!eventId || !title) continue;
        const base = { id: `espn:${source}:${eventId}`, league, title, ...(competitionLogo ? { competitionLogo } : {}) };
        if (spec.kind === 'tennis') {
            if ((e.major === true) !== spec.major) continue;
            const start = time(e.date), end = time(e.endDate);
            if (start === null) continue;
            const matches = ((Array.isArray(e.groupings) ? e.groupings : []) as Raw[]).flatMap(g => Array.isArray(g?.competitions) ? g.competitions : []);
            // #377: `safePlayers` (internal, as `players`): the names a follow may match while results are withheld
            out.push(card({ ...base, start, end, circuit: place(e.venue), players: playersOf(matches), safePlayers: safePlayersOf(e), snapshot: snapshot(tennisState(matches)) }));
        } else if (spec.kind === 'golf') {
            if (spec.major !== undefined && GOLF_MAJOR.test(title) !== spec.major) continue;
            const c = Array.isArray(e.competitions) ? e.competitions[0] : null;
            const start = time(c?.date || e.date), last = time(c?.endDate || e.endDate);
            if (start === null) continue;
            const round = Number.isInteger(c?.status?.period) && c.status.period > 0 ? c.status.period : undefined;
            out.push(card({ ...base, start, end: last === null ? null : last + LAST_ROUND_DAY, circuit: place(c?.venue), players: playersOf([c]),
                snapshot: snapshot(golfState(e, c), round ? { period: round } : {}) }));
        } else if (spec.kind === 'fight') {
            const bouts = ((Array.isArray(e.competitions) ? e.competitions : []) as Raw[]).filter(c => time(c?.date) !== null);
            const starts: number[] = bouts.map(c => time(c.date)!);
            const start = starts.length ? Math.min(...starts) : time(e.date);
            if (start === null) continue;
            const venue = Array.isArray(e.venues) ? e.venues[0] : bouts[0]?.venue;
            out.push(card({ ...base, start, end: (starts.length ? Math.max(...starts) : start) + FIGHT_TAIL, circuit: place(venue),
                players: playersOf(bouts), snapshot: snapshot([stateOf(e.status)]) }));
        } else {
            const c = Array.isArray(e.competitions) ? e.competitions[0] : null;
            const start = time(c?.date || e.date);
            if (start === null) continue;
            out.push(card({ ...base, start, end: start + RACE_LENGTH, session: 'Race', circuit: place(e.circuit || c?.venue), players: playersOf([c]),
                snapshot: snapshot([stateOf(c?.status || e.status)]) }));
        }
    }
    return out;
}

const EASTERN = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/**
 * Whether a race's or a fight night's start is only its day: midnight US Eastern, which ESPN puts, called valid, where no hour
 * is set. A tournament's start is a day by nature (its listings run on any of its days), so never.
 */
const noHour = (league: string, start: number): boolean => has(league) && LEAGUES[league]!.dated === true && EASTERN.format(start) === '00:00';
/** The races and fight nights of an answer whose time ESPN says is not set (full ids): by what gives the card its start, so a night's first bout. */
function openIds(json: Raw, league: string, source: string): Set<string> {
    const out = new Set<string>();
    if (!LEAGUES[league]!.dated) return out;
    for (const e of json.events as Raw[]) {
        const all = (Array.isArray(e?.competitions) ? e.competitions : []) as Raw[], fight = LEAGUES[league]!.kind === 'fight';
        const dated = all.filter(c => time(c?.date) !== null).sort((a, b) => time(a.date)! - time(b.date)!);
        const first = fight ? dated.filter(c => time(c.date) === time(dated[0]!.date)) : all.slice(0, 1);
        if ((first.length ? first : [e]).some(c => {
            const type = (c?.status ?? e?.status)?.type;
            return (c?.timeValid ?? e?.timeValid) === false || /\bTB[ACD]\b/.test(`${type?.detail ?? ''} ${type?.shortDetail ?? ''}`);
        })) out.add(`espn:${source}:${e?.id}`);
    }
    return out;
}

// 0428 (C-V): the events page (sportPageEvents.mts) reads the same events with the same helpers, so its ids, dates and
// states are the cards'.
export {
    LEAGUES, MAX_BYTES, GOLF_MAJOR, has, normalize, personKey, stateOf, place, text, time, roundClass, knownBefore,
    safePlayersOf, noHour, openIds
};
