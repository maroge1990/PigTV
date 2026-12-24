/**
 * #21 (0388, C-T): a sport page for every ESPN team league without a page of its own, so a client can show any team
 * sport with one design. Modelled on the NFL page (sportPageNFL.mts, C-Q): fetched on demand only, per-answer TTLs
 * (2 min while a game is on, 10 min on a game day, 1 h otherwise), a stale answer served while one refresh runs, and
 * every field read defensively (missing → null; nothing here throws).
 *
 * Sources (verified 31 Oct 2026, no key):
 *   site …/<path>/scoreboard                                 the league's current round (week.number) or ESPN's day
 *   site …/<path>/scoreboard?seasontype=T&week=N&dates=Y     another round (round leagues: AFL, NRL)
 *   site …/<path>/scoreboard?dates=YYYYMMDD                  one US-Eastern day (day leagues: everything else)
 *   site (apis/v2) …/<path>/standings                        the table(s); kept an hour, whatever the page's TTL
 * ESPN's date ranges (dates=A-B) answer HTTP 400 on every league tried on 31 Oct 2026, so a day league asks for each
 * US-Eastern day that overlaps the server's local yesterday, today and tomorrow (up to 4; the default scoreboard's own
 * day is reused).
 *
 * Rounds: where the scoreboard reports a round (week.number), the previous round, the current one and, once the current
 * one is entirely over, the next (ESPN's calendar names them). Elsewhere games are grouped by the server's local day:
 * the day with games before the current one, the current one (today, or the next day with games) and, once it is
 * over, the next. Channels are joined per request with the dashboard's conservative game↔guide join
 * (gameJoin.matchBroadcasts), never kept with the page.
 */
import { createPageCache } from './sportPageCache.mts';
import * as espn from './sportsFixturesEspn.mts';
import * as overrun from './sportOverrun.mts';
import { ESPN_LEAGUE_PATHS } from './sportsFixtures.mts';
import { teamAliases } from './sportsScoresEspn.mts';
import { espnState, edgeKey } from './espnState.mts';
import { period as periodOf, stateOf as periodState, countsOf, strip as stripWindow, NO_COUNTS } from './sportPeriods.mts';
import * as sportCatalog from './sportCatalog.mts';
import * as sportsScoresEspn from './sportsScoresEspn.mts';
import * as homeBroadcast from './homeBroadcast.mts';
import * as gameJoin from './gameJoin.mts';
import type { GuideChannel, GuideEvent, JoinCandidate } from './gameJoin.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as sportGroups from './sportGroups.mts';
import * as sportPageState from './sportPageState.mts';
import type { Raw } from './sportFetch.mts';
import type { StateDeps } from './sportPageState.mts';
import type { Strip } from './sportPeriods.mts';

type RegisterImage = (url: string) => string | null;
export interface Team { id: string; abbr: string; name: string | null; full: string | null; location: string | null; color: string | null; logo: string | null }
type Teams = Map<string, Team>;
export interface GameSide { id: string; abbr: string; score: string | null }
export interface Game {
    id: string; card?: string | null; start: number; status: string; detail: string | null;
    home: GameSide; away: GameSide; venue: string | null; competition: string | null; channels: Raw[];
}
/** What the channel join needs of a game; never in the answer. */
export interface JoinGame {
    id: string; league: string | null; start: number; card: string | null; status?: string;
    competitors: { id: string; aliases: string[] }[];
}
export interface ParsedGame { game: Game; join: JoinGame; week: number | null; seasonType: number | null }
export interface Round { key: string; label: string; current: boolean; games: Game[] }
interface ParsedRound { key: string; label: string; current: boolean; parsed: ParsedGame[] }
export interface CalendarRound { type: number; week: number; label: string | null }
export interface SeasonRound { key: string; label: string; type: number; week: number; start: number | null; end: number | null }
export interface Season { year: number | null; type: string | null; label: string | null }
export interface Column { key: string; label: string }
export interface Standings {
    groups: { name: string | null; columns: Column[]; rows: { id: string; abbr: string; rank: number; values: Record<string, string | null | undefined> }[] }[];
}
interface KeptStandings { value: Standings | null; teams: Team[]; at: number }
type GameDay = { key: string; start: number | null };
type ExtraDay = { key: string; games: Game[]; join: JoinGame[] };
type PeriodStrip =
    | { mode: 'rounds'; path: string; year: number | null; calendar: SeasonRound[] }
    | { mode: 'days'; path: string; zone: string; days: GameDay[]; extra: ExtraDay[]; shift: number };
export interface PageValue {
    available: true; updatedAt: number; league: string; sport: string; season: Season; rounds: Round[];
    teams: Record<string, Team>; following: string | null; standings: Standings | null;
}
export interface Built { value: PageValue; join: JoinGame[]; standings: KeptStandings; covered: boolean; strip: PeriodStrip | null }
export interface PageDeps {
    registerImage?: RegisterImage | undefined; zone?: string | undefined; covered?: StateDeps['covered'] | null;
    state?: StateDeps['state']; period?: unknown; coldWaitMs?: number | undefined; followed?: (() => string[]) | undefined;
    channelsFor?: ((join: JoinGame[], observedAt: number) => Map<string, Raw[]> | null | undefined | Promise<Map<string, Raw[]> | null | undefined>) | undefined;
}
type Fetched =
    | { ok: false }
    | { ok: true; mode: 'rounds'; season: Season; rounds: ParsedRound[]; calendar: SeasonRound[]; year: number | null; path: string }
    | { ok: true; mode: 'days'; season: Season; parsed: ParsedGame[]; days: GameDay[]; path: string };
interface FetchContext { family: string; league: string; teams: Teams; registerImage: RegisterImage; now: number; zone: string; single: boolean }
type DayWindow = { yesterday: string | null; today: string; tomorrow: string | null; espnDays: string[] };
/** A period of the whole season or day list: `fetch` asks ESPN for one the page does not hold, `local` already holds it. */
interface AnyPeriod {
    key: string; label: string; start: number | null; end: number | null; local?: ExtraDay;
    fetch?: { url?: string; urls?: string[]; type?: number; week?: number; day?: string };
}
type Answer = PageValue & Partial<Strip>;

const SITE = 'https://site.api.espn.com/apis/site/v2/sports';
const STANDINGS = 'https://site.api.espn.com/apis/v2/sports';
const TIMEOUT_MS = 10000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const LIVE_TTL_MS = 2 * 60 * 1000;
const GAME_DAY_TTL_MS = 10 * 60 * 1000;
const QUIET_TTL_MS = HOUR_MS;
const STANDINGS_TTL_MS = HOUR_MS;
const GAME_MS = 3.5 * HOUR_MS; // a game's length when nothing better is known
const COLD_WAIT_MS = 8000;
const MAX_DAYS = 4;            // US-Eastern days asked for per path (a day league)

// F1 and NFL have their own pages (C-P, C-Q); every cricket league is on the Cricket page (C-S; #195).
const EXCLUDED = new Set(['F1', 'NFL']);
const LEAGUES: string[] = Object.keys(ESPN_LEAGUE_PATHS).filter(l => !EXCLUDED.has(l) && !sportCatalog.isCricket(l));
// #195: a merged league's games and tables are named by their competition (the International groups).
const COMPETITIONS: Record<string, string> = {
    'soccer/fifa.world': 'World Cup', 'soccer/uefa.euro': 'Euro', 'soccer/afc.asian.cup': 'Asian Cup', 'soccer/conmebol.america': 'Copa América',
    'soccer/caf.nations': 'Africa Cup of Nations', 'soccer/concacaf.gold': 'Gold Cup', 'soccer/fifa.worldq.afc': 'World Cup qualifying (AFC)',
    'soccer/fifa.worldq.uefa': 'World Cup qualifying (UEFA)', 'soccer/fifa.worldq.conmebol': 'World Cup qualifying (CONMEBOL)',
    'soccer/fifa.worldq.concacaf': 'World Cup qualifying (Concacaf)', 'soccer/fifa.worldq.caf': 'World Cup qualifying (CAF)',
    'soccer/fifa.worldq.ofc': 'World Cup qualifying (OFC)', 'soccer/uefa.euroq': 'Euro qualifying', 'soccer/uefa.nations': 'Nations League',
    'soccer/concacaf.nations.league': 'Concacaf Nations League', 'soccer/fifa.friendly': 'Friendly',
    'soccer/fifa.wwc': 'Women\'s World Cup', 'soccer/uefa.weuro': 'Women\'s Euro', 'soccer/afc.w.asian.cup': 'Women\'s Asian Cup',
    'soccer/uefa.w.nations': 'Women\'s Nations League', 'soccer/fifa.friendly.w': 'Friendly'
};
const FAMILIES = new Set(['australian-football', 'rugby-league', 'rugby', 'soccer', 'basketball', 'baseball', 'hockey']);
const ROUND_WORD: Record<string, string> = { 'australian-football': 'Round', 'rugby-league': 'Round', rugby: 'Round', soccer: 'Matchday' };

// Test seam: `get(url) -> { ok, json } | { ok: false, error }`, as sportsFixturesEspn.getJson.
const fetcher = { get: (url: string) => espn.getJson(url, TIMEOUT_MS) };

// One entry per league (sportPageCache.mts, stale-while-refreshing): `value` is the build's { value, join, standings }, where
// standings = { value, teams, at } is kept STANDINGS_TTL_MS across rebuilds (build's `prior`).
// #272: while the score collector has the league's window (`covered`, sportPageState), a game on no longer shortens the
// entry to 2 minutes: the games' state comes from the collector per request; the entry keeps the rest (10 min on a game day).
const cache = createPageCache<Built>({ label: 'league', coldWaitMs: COLD_WAIT_MS, ttlOf: (built, now) => {
    const ttl = ttlOf(built.value, now);
    return built.covered && ttl === LIVE_TTL_MS ? GAME_DAY_TTL_MS : ttl;
} });

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const ms = (v: string) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
const colour = (v: unknown) => (/^[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toUpperCase() : null);
const pathsOf = (league: string) => ([] as string[]).concat(ESPN_LEAGUE_PATHS[league] || []);
const familyOf = (league: string) => { const f = String(pathsOf(league)[0] || '').split('/')[0]!; return FAMILIES.has(f) ? f : null; };
const TERMINAL = new Set(['done', 'postponed', 'cancelled']);
const ongoing = (status: string | undefined) => status === 'live' || status === 'break';

/** A canonical league this page serves (as written, or case-insensitively), or null. */
function leagueOf(name: unknown) {
    if (typeof name !== 'string') return null;
    return LEAGUES.find(l => l === name) || LEAGUES.find(l => l.toLowerCase() === name.trim().toLowerCase()) || null;
}

// ---- days in a time zone ----------------------------------------------------------------------------------------

const formats = new Map<string, Intl.DateTimeFormat>();
function dayIn(t: number, zone: string) {
    if (!formats.has(zone)) {
        if (formats.size >= 8) formats.delete(formats.keys().next().value!);
        formats.set(zone, new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }));
    }
    const parts = formats.get(zone)!.formatToParts(t);
    const v = (type: string) => parts.find(p => p.type === type)!.value;
    return `${v('year')}-${v('month')}-${v('day')}`;
}
function zoneOf(zone: string | null | undefined) {
    const z = zone || process.env.TZ || 'Australia/Melbourne';
    try { dayIn(Date.now(), z); return z; } catch { return 'Australia/Melbourne'; }
}

/**
 * Local yesterday, today and tomorrow at `now` (as YYYY-MM-DD in `zone`), and the US-Eastern days (YYYYMMDD, ESPN's
 * scoreboard days) that overlap them, sampled every 15 min so half-hour zones are covered.
 */
function windowOf(now: number, zone: string): DayWindow {
    const step = 15 * 60 * 1000;
    const from = Math.floor(now / step) * step - 3 * DAY_MS, to = now + 3 * DAY_MS;
    const days: string[] = [];
    const samples: [number, string][] = [];
    for (let t = from; t <= to; t += step) {
        const d = dayIn(t, zone);
        if (days[days.length - 1] !== d) days.push(d);
        samples.push([t, d]);
    }
    const today = dayIn(now, zone);
    const i = days.indexOf(today);
    const yesterday = days[i - 1] || null, tomorrow = days[i + 1] || null;
    const wanted = new Set([yesterday, today, tomorrow]);
    const espnDays: string[] = [];
    for (const [t, d] of samples) {
        if (!wanted.has(d)) continue;
        const e = dayIn(t, 'America/New_York').replace(/-/g, '');
        if (!espnDays.includes(e)) espnDays.push(e);
    }
    return { yesterday, today, tomorrow, espnDays };
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function dayLabel(key: string, { yesterday, today, tomorrow }: DayWindow) {
    if (key === today) return 'Today';
    if (key === yesterday) return 'Yesterday';
    if (key === tomorrow) return 'Tomorrow';
    const d = new Date(`${key}T12:00:00Z`);
    return Number.isFinite(d.getTime()) ? `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : key;
}

// ---- one game ---------------------------------------------------------------------------------------------------

// #272 (0548): C-T's words for espnState's (C-T has no `suspended` or `unknown`: a game suspended in play is a break, one ESPN has
// put in state post (to be resumed another day, 0554) is `done`; an
// unknown one is shown by its start, as before).
const WORD: Record<string, string> = { scheduled: 'scheduled', live: 'live', break: 'break', suspended: 'break', 'suspended-over': 'done', postponed: 'postponed', cancelled: 'cancelled',
    finished: 'done', unknown: 'scheduled' };
/** ESPN's status as the page's: scheduled, live, break, done, postponed or cancelled. */
function statusOf(c: Raw, family: string): string {
    return WORD[edgeKey(espnState(c?.status, { baseball: family === 'baseball' }))]!;
}

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] || 'th'}`;

/** The short text beside the score: null before the start; the period and clock while live; the break; the result. */
function detailOf(c: Raw, status: string, family: string): string | null {
    const t = c?.status?.type || {};
    const short = str(t.shortDetail) || str(t.detail);
    if (status === 'scheduled' || status === 'postponed' || status === 'cancelled') return null;
    if (status === 'break') return short || 'Break';
    if (status === 'done') {
        if (family === 'soccer') return /pen/i.test(short || '') ? 'FT · Pens' : /AET|extra/i.test(short || '') ? 'AET' : 'FT';
        if (family === 'baseball') { const inn = /\/(\d+)/.exec(short || ''); return inn ? `Final · ${inn[1]} inn` : 'Final'; }
        return /\bOT\b|overtime|\bSO\b|shoot.?out|golden|extra/i.test(short || '') ? 'Final · OT' : 'Final';
    }
    const period = num(c?.status?.period);
    const clock = str(c?.status?.displayClock);
    if (!period) return short;
    if (family === 'australian-football' || family === 'basketball') return clock ? `${period > 4 ? 'OT' : `Q${period}`} ${clock}` : short;
    if (family === 'hockey') return clock ? `${period > 3 ? 'OT' : ordinal(period)} ${clock}` : short;
    if (family === 'soccer' || family === 'rugby' || family === 'rugby-league') {
        const half = period === 1 ? '1st Half' : period === 2 ? '2nd Half' : (family === 'soccer' && period >= 5) ? 'Penalties' : 'Extra Time';
        return half === 'Penalties' ? half : (clock && /\d/.test(clock) ? `${half} ${clock}` : half);
    }
    return short; // baseball: ESPN's "Top 5th"
}

function teamOf(team: Raw, teams: Teams, registerImage: RegisterImage, logo: string | null): Team | null {
    // Keyed by ESPN's team id: abbreviations repeat across a merged league (the International groups).
    const id = str(String(team?.id ?? ''));
    const abbr = str(team?.abbreviation);
    if (!id || !abbr) return null;
    if (!teams.has(id)) {
        teams.set(id, { id, abbr, name: str(team.shortDisplayName) || str(team.name), full: str(team.displayName),
            location: str(team.location), color: colour(team.color), logo: logo ? registerImage(logo) : null });
    }
    return teams.get(id)!;
}

/**
 * One scoreboard event as a page game, and what the channel join needs (the teams' names, never in the answer).
 * `teams` collects each team's names, colour and logo. Null when the event lacks two teams or a start.
 */
function gameOf(event: Raw, { family, competition = null, league = null, path = null, teams = new Map(), registerImage = (u) => u }: {
    family?: string; competition?: string | null; league?: string | null; path?: string | null; teams?: Teams; registerImage?: RegisterImage;
} = {}): ParsedGame | null {
    const c = event?.competitions?.[0];
    if (!c) return null;
    const start = ms(c.date || event.date) as number;
    if (!Number.isFinite(start)) return null;
    const status = statusOf(c, family!);
    const before = status === 'scheduled' || status === 'postponed' || status === 'cancelled';
    const sides = {} as Record<'home' | 'away', { side: GameSide; aliases: string[] }>;
    for (const homeAway of ['home', 'away'] as const) {
        const x = ((c.competitors || []) as Raw[]).find(t => t?.homeAway === homeAway);
        const t = teamOf(x?.team, teams, registerImage, str(x?.team?.logo));
        if (!t) return null;
        sides[homeAway] = { side: { id: t.id, abbr: t.abbr, score: before ? null : str(String(x.score ?? '')) }, aliases: teamAliases(x.team) };
    }
    if (sides.home.side.id === sides.away.side.id) return null;
    const game: Game = {
        id: str(String(event.id ?? ''))!, // checked below
        start, status, detail: detailOf(c, status, family!),
        home: sides.home.side, away: sides.away.side,
        venue: str(c.venue?.fullName) || str(event.venue?.displayName) || null,
        competition,
        channels: []
    };
    if (!game.id) return null;
    // `card`: the score collector's id for the same competition (sportsScoresEspn.normalize), whose state page() lays over;
    // #347: sent as the game's `card` too, the C-R card id a recording of the game carries (`gameId`), card or not
    const card = sportsScoresEspn.cardId(path, c.id);
    game.card = card;
    return { game, join: { id: game.id, league, start, card, // Opus review of #296: each side's id, which the nickname join tells teams apart by
        competitors: [{ id: sides.home.side.id, aliases: sides.home.aliases }, { id: sides.away.side.id, aliases: sides.away.aliases }] },
        week: num(event.week?.number), seasonType: num(event.season?.type) };
}

// ---- standings --------------------------------------------------------------------------------------------------

// [key, label, ESPN stat names in order of preference], per sport family; a column no row has is dropped.
const COLUMNS: Record<string, [string, string, string[]][]> = {
    'australian-football': [['played', 'P', ['gamesPlayed']], ['wins', 'W', ['wins']], ['losses', 'L', ['losses']], ['draws', 'D', ['ties']],
        ['points', 'Pts', ['points']], ['percentage', '%', ['percentage']]],
    'rugby-league': [['played', 'P', ['gamesPlayed']], ['wins', 'W', ['gamesWon', 'wins']], ['losses', 'L', ['gamesLost', 'losses']],
        ['draws', 'D', ['gamesDrawn', 'ties']], ['diff', 'Diff', ['pointsDifference', 'pointDifferential']], ['points', 'Pts', ['points']]],
    soccer: [['played', 'P', ['gamesPlayed']], ['wins', 'W', ['wins']], ['draws', 'D', ['ties']], ['losses', 'L', ['losses']],
        ['diff', 'GD', ['pointDifferential']], ['points', 'Pts', ['points']]],
    basketball: [['wins', 'W', ['wins']], ['losses', 'L', ['losses']], ['pct', 'PCT', ['winPercent']], ['gb', 'GB', ['gamesBehind']]],
    hockey: [['played', 'GP', ['gamesPlayed']], ['wins', 'W', ['wins']], ['losses', 'L', ['losses']], ['otl', 'OTL', ['otLosses', 'overtimeLosses']],
        ['points', 'PTS', ['points']]]
};
COLUMNS.rugby = COLUMNS['rugby-league']!;
COLUMNS.baseball = COLUMNS.basketball!;

/** The leaf tables of one standings answer: [{ name, entries }]. */
function tablesOf(node: Raw, out: { name: string | null; entries: Raw[] }[] = [], depth = 0) {
    if (!node || typeof node !== 'object' || depth > 4) return out;
    if (Array.isArray(node.standings?.entries) && node.standings.entries.length) out.push({ name: str(node.name), entries: node.standings.entries });
    for (const child of Array.isArray(node.children) ? node.children : []) tablesOf(child, out, depth + 1);
    return out;
}

/**
 * Standings answers (one per path, with its competition) as `{ groups: [{ name, columns, rows }] }`, or null. A single
 * table has `name: null`; several are named by ESPN (conference, league), or by their competition (a merged league).
 */
function standingsOf(answers: { json: Raw; competition: string | null }[], family: string, teams: Teams, registerImage: RegisterImage): Standings | null {
    const columns = COLUMNS[family] || [];
    const tables: ReturnType<typeof tablesOf> = [];
    for (const { json, competition } of answers) {
        const found = tablesOf(json);
        for (const t of found) tables.push({ ...t, name: competition ? (found.length > 1 && t.name ? `${competition} · ${t.name}` : competition) : t.name });
    }
    if (!tables.length) return null;
    const groups: { name: string | null; rows: { id: string; abbr: string; rank: number | null; values: Record<string, string | null | undefined> }[] }[] = [];
    for (const table of tables) {
        let rows: { id: string; abbr: string; rank: number | null; values: Record<string, string | null>; order: number; pct: number | null }[] = [];
        for (const [i, e] of table.entries.entries()) {
            const t = teamOf(e?.team, teams, registerImage, str(e?.team?.logos?.[0]?.href));
            if (!t) continue;
            const stat = (names: string[]) => { for (const n of names) { const s = ((e.stats || []) as Raw[]).find(x => x?.name === n); if (s) return s; } return null; };
            const values: Record<string, string | null> = {};
            for (const [key, , names] of columns) { const s = stat(names); values[key] = s ? (str(s.displayValue) ?? (num(s.value) !== null ? String(s.value) : null)) : null; }
            const rank = num(stat(['rank'])?.value ?? stat(['rank'])?.displayValue)
                ?? (family === 'basketball' || family === 'hockey' ? num(stat(['playoffSeed'])?.value ?? stat(['playoffSeed'])?.displayValue) : null);
            rows.push({ id: t.id, abbr: t.abbr, rank, values, order: i, pct: num(stat(['winPercent'])?.value ?? stat(['winPercent'])?.displayValue) });
        }
        if (!rows.length) continue;
        if (rows.every(r => r.rank !== null)) rows.sort((a, b) => a.rank! - b.rank! || a.order - b.order);
        else if (family === 'baseball') rows.sort((a, b) => (b.pct ?? -1) - (a.pct ?? -1) || a.order - b.order);
        rows = rows.map((r, i) => ({ id: r.id, abbr: r.abbr, rank: r.rank ?? i + 1, values: r.values })) as typeof rows;
        groups.push({ name: tables.length > 1 ? table.name : null, rows });
    }
    if (!groups.length) return null;
    const kept = columns.filter(([key]) => groups.some(g => g.rows.some(r => r.values[key] !== null)));
    return { groups: groups.map(g => ({ name: g.name, columns: kept.map(([key, label]) => ({ key, label })),
        rows: g.rows.map(r => ({ id: r.id, abbr: r.abbr, rank: r.rank!, values: Object.fromEntries(kept.map(([key]) => [key, r.values[key]])) })) })) };
}

// ---- the season and its rounds ----------------------------------------------------------------------------------

/** The scoreboard calendar's rounds in order, across season types: [{ type, week, label }]. */
function calendarOf(json: Raw): CalendarRound[] {
    const out: CalendarRound[] = [];
    for (const cal of json?.leagues?.[0]?.calendar || []) {
        if (!cal || typeof cal !== 'object') continue;
        const type = num(cal.value);
        for (const e of cal.entries || []) {
            const week = num(e?.value);
            if (type !== null && week !== null) out.push({ type, week, label: str(e.label) });
        }
    }
    return out;
}

function seasonOf(json: Raw, family: string): Season {
    const lg = json?.leagues?.[0]?.season || {};
    const type = num(json?.season?.type) ?? num(lg.type?.type);
    const cal = ((json?.leagues?.[0]?.calendar || []) as Raw[]).find(c => c && typeof c === 'object' && num(c.value) === type);
    const event = ((json?.events || []) as Raw[]).find(e => num(e?.season?.type) === type);
    const words = [str(cal?.label), str(event?.season?.slug), num(lg.type?.type) === type ? str(lg.type?.name) : null].filter(Boolean).join(' ');
    let kind: string | null = null;
    if (/post|playoff/i.test(words) || (family !== 'soccer' && /final/i.test(words))) kind = 'postseason';
    else if (/pre.?season/i.test(words)) kind = 'preseason';
    else if (/reg/i.test(words)) kind = 'regular';
    else if (!words && family !== 'soccer' && [1, 2, 3].includes(type!)) kind = ['preseason', 'regular', 'postseason'][type! - 1]!;
    return { year: num(json?.season?.year) ?? num(lg.year), type: kind, label: str(lg.displayName) };
}

function roundLabel(entry: { label: string | null } | undefined, week: number, family: string) {
    const word = ROUND_WORD[family] || 'Week';
    if (entry?.label && !/^(?:round|week|matchday)\s*\d+$/i.test(entry.label)) return entry.label;
    return `${word} ${week}`;
}

const allOver = (games: Game[]) => games.length > 0 && games.every(g => TERMINAL.has(g.status));

/** One path's games: { ok, mode, season, rounds? (round mode), parsed: [gameOf…] }. */
async function fetchPath(path: string, ctx: FetchContext): Promise<Fetched> {
    const sb = await fetcher.get(`${SITE}/${path}/scoreboard`);
    if (!sb.ok || !Array.isArray(sb.json?.events)) return { ok: false };
    const { family, league, teams, registerImage, now, zone } = ctx;
    const competition = COMPETITIONS[path] || null;
    const parse = (json: Raw): ParsedGame[] => ((Array.isArray(json?.events) ? json.events : []) as Raw[]).map(e => gameOf(e, { family, competition, league, path, teams, registerImage })).filter(Boolean) as ParsedGame[];
    const season = seasonOf(sb.json, family);
    const week = num(sb.json?.week?.number);
    const type = num(sb.json?.season?.type);
    if (week !== null && type !== null && ctx.single) {
        const cal = calendarOf(sb.json);
        const i = cal.findIndex(c => c.type === type && c.week === week);
        const prev = i > 0 ? cal[i - 1]! : null, next = i >= 0 ? cal[i + 1] || null : null;
        const year = season.year;
        const roundUrl = (r: CalendarRound) => `${SITE}/${path}/scoreboard?seasontype=${r.type}&week=${r.week}${year !== null ? `&dates=${year}` : ''}`;
        const only = (list: ParsedGame[], r: { type: number; week: number }) => list.filter(p => (p.week === null || p.week === r.week) && (p.seasonType === null || p.seasonType === r.type));
        const current = { type, week, label: (cal[i] || {}).label || null };
        const currentGames = only(parse(sb.json), current);
        const [prevAnswer, nextAnswer] = await Promise.all([
            prev ? fetcher.get(roundUrl(prev)) : null,
            next && allOver(currentGames.map(p => p.game)) ? fetcher.get(roundUrl(next)) : null
        ]);
        const rounds: ParsedRound[] = [];
        if (prev && prevAnswer?.ok) rounds.push({ key: `${prev.type}:${prev.week}`, label: roundLabel(prev, prev.week, family), current: false, parsed: only(parse(prevAnswer.json), prev) });
        rounds.push({ key: `${type}:${week}`, label: roundLabel(cal[i], week, family), current: true, parsed: currentGames });
        if (next && nextAnswer?.ok) rounds.push({ key: `${next.type}:${next.week}`, label: roundLabel(next, next.week, family), current: false, parsed: only(parse(nextAnswer.json), next) });
        // #377: the season's every round (the strip), with ESPN's dates; another round is fetched only when asked for
        const dates = roundDatesOf(sb.json);
        const calendar = cal.map(r => ({ key: `${r.type}:${r.week}`, label: roundLabel(r, r.week, family), type: r.type, week: r.week,
            ...(dates.get(`${r.type}:${r.week}`) || { start: null, end: null }) }));
        return { ok: true, mode: 'rounds', season, rounds, calendar, year, path };
    }
    // A day league: ESPN's own day (the default scoreboard) and each US-Eastern day around the server's local three.
    const { espnDays } = windowOf(now, zone);
    const own = str(sb.json?.day?.date)?.replace(/-/g, '') || null;
    const ask = espnDays.filter(d => d !== own).slice(0, MAX_DAYS);
    const answers = await Promise.all(ask.map(d => fetcher.get(`${SITE}/${path}/scoreboard?dates=${d}&limit=100`)));
    const parsed = parse(sb.json);
    for (const a of answers) if (a?.ok) parsed.push(...parse(a.json));
    return { ok: true, mode: 'days', season, parsed, days: gameDaysOf(sb.json), path };
}

/** #377 (0936): a local date (YYYY-MM-DD) moved by `n` days. */
function addDays(key: string, n: number) {
    return new Date(Date.parse(`${key}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** #377 (0936): the ESPN (US-Eastern) days, YYYYMMDD, that overlap local date `key` in `zone` (one or two). */
function espnDaysOf(key: string, zone: string) {
    const out: string[] = [];
    const base = Date.parse(`${key}T00:00:00Z`);
    for (let t = base - 15 * HOUR_MS; t <= base + 39 * HOUR_MS; t += 15 * 60 * 1000) {
        if (dayIn(t, zone) !== key) continue;
        const e = dayIn(t, 'America/New_York').replace(/-/g, '');
        if (!out.includes(e)) out.push(e);
    }
    return out;
}

/**
 * #377 (0936): how many days a game's local date is from its ESPN day, for placing ESPN's calendar days (game days the
 * page has not fetched) on local dates: the most common among the fetched games (a league keeps to its hours), else
 * the local date at noon US-Eastern.
 */
function shiftOf(parsed: ParsedGame[] | null | undefined, zone: string) {
    const tally = new Map<number, number>();
    const noonOf = (day: string) => Date.parse(`${day}T12:00:00Z`);
    for (const p of parsed || []) {
        const d = Math.round((noonOf(dayIn(p.game.start, zone)) - noonOf(dayIn(p.game.start, 'America/New_York'))) / DAY_MS);
        tally.set(d, (tally.get(d) || 0) + 1);
    }
    if (tally.size) return [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
    const noonEastern = Date.parse('2026-01-15T17:00:00Z');
    return Math.round((noonOf(dayIn(noonEastern, zone)) - noonOf('2026-01-15')) / DAY_MS);
}

/** #377: each calendar round's ESPN dates, by `type:week`: { start, end } (ms or null). */
function roundDatesOf(json: Raw) {
    const out = new Map<string, { start: number | null; end: number | null }>();
    for (const cal of json?.leagues?.[0]?.calendar || []) {
        if (!cal || typeof cal !== 'object') continue;
        for (const e of cal.entries || []) out.set(`${num(cal.value)}:${num(e?.value)}`, { start: ms(e?.startDate), end: ms(e?.endDate) });
    }
    return out;
}

/** #377: a day league's game days from its scoreboard calendar (ESPN days, a list of dates): [{ key: YYYYMMDD, start }]. */
function gameDaysOf(json: Raw) {
    const out: GameDay[] = [];
    for (const d of json?.leagues?.[0]?.calendar || []) {
        const m = typeof d === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(d) : null;
        if (m) out.push({ key: `${m[1]}${m[2]}${m[3]}`, start: ms(d) });
    }
    return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** Day-league games grouped by local day: the day before the current one, the current one, and the next once it is over. */
function dayRounds(parsed: ParsedGame[], now: number, zone: string): ParsedRound[] {
    const win = windowOf(now, zone);
    const byDay = new Map<string, ParsedGame[]>();
    const seen = new Set<string>();
    for (const p of parsed) {
        if (seen.has(p.game.id)) continue;
        seen.add(p.game.id);
        const d = dayIn(p.game.start, zone);
        if (!byDay.has(d)) byDay.set(d, []);
        byDay.get(d)!.push(p);
    }
    const days = [...byDay.keys()].sort();
    if (!days.length) return [];
    let i = days.findIndex(d => d >= win.today);
    if (i < 0) i = days.length - 1;
    const round = (d: string, current: boolean) => ({ key: d, label: dayLabel(d, win), current, parsed: byDay.get(d)! });
    const out: ParsedRound[] = [];
    if (i > 0) out.push(round(days[i - 1]!, false));
    out.push(round(days[i]!, true));
    if (days[i + 1] && allOver(byDay.get(days[i]!)!.map(p => p.game))) out.push(round(days[i + 1]!, false));
    return out;
}

/**
 * The page's ESPN part for `league` at `now` (games with `channels: []`; page() attaches them), with the channel join's
 * data beside it. Never rejects; null when no scoreboard answered. `prior` is the cached entry, whose standings are
 * reused while under an hour old.
 */
async function build(league: string, now: number, { registerImage = (u) => u, zone, prior = null, covered = null }: PageDeps & { prior?: Built | null } = {}): Promise<Built | null> {
    const paths = pathsOf(league);
    const family = familyOf(league);
    if (!paths.length || !family) return null;
    zone = zoneOf(zone);
    const teams: Teams = new Map();
    const ctx = { family, league, teams, registerImage, now, zone, single: paths.length === 1 };
    const reuse = prior?.standings && now - prior.standings.at < STANDINGS_TTL_MS && now >= prior.standings.at ? prior.standings : null;
    const [results, standingsAnswers] = await Promise.all([
        Promise.all(paths.map(p => fetchPath(p, ctx).catch((): Fetched => ({ ok: false })))),
        reuse ? null : Promise.all(paths.map(p => fetcher.get(`${STANDINGS}/${p}/standings`).then(a => (a?.ok ? { json: a.json, competition: COMPETITIONS[p] || null } : null)).catch(() => null)))
    ]);
    const ok = results.filter(r => r.ok) as Extract<Fetched, { ok: true }>[];
    if (!ok.length) return null;
    let rounds: ParsedRound[];
    if (ok.length === 1 && ok[0]!.mode === 'rounds') rounds = ok[0]!.rounds;
    else rounds = dayRounds(ok.flatMap(r => r.mode === 'rounds' ? r.rounds.flatMap(x => x.parsed) : r.parsed), now, zone);
    const join: JoinGame[] = [];
    const outRounds = rounds.map(r => {
        const parsed = r.parsed.slice().sort((a, b) => a.game.start - b.game.start || String(a.game.id).localeCompare(String(b.game.id)));
        for (const p of parsed) join.push({ ...p.join, status: p.game.status });
        return { key: r.key, label: r.label, current: r.current, games: parsed.map(p => p.game) };
    });
    let standings: KeptStandings;
    const answered = (standingsAnswers || []).filter(Boolean) as { json: Raw; competition: string | null }[];
    if (!reuse && answered.length) {
        const parsed = standingsOf(answered, family, teams, registerImage);
        // Every team a row names, including those this refresh's games already collected: a reused table must still
        // resolve each row's id through `teams` once a team has left the scoreboard window.
        const named = new Set((parsed?.groups || []).flatMap(g => g.rows.map(r => r.id)));
        standings = { value: parsed, teams: [...teams.values()].filter(t => named.has(t.id)), at: now };
    } else {
        // Under an hour old, or this refresh's request failed: the last good table, if any (retried next refresh).
        standings = reuse || prior?.standings || { value: null, teams: [], at: -Infinity };
        for (const t of standings.teams) if (!teams.has(t.id)) teams.set(t.id, t);
    }
    const value: PageValue = {
        available: true,
        updatedAt: now,
        league,
        sport: family,
        season: ok[0]!.season,
        rounds: outRounds,
        teams: Object.fromEntries([...teams.entries()].sort(([, a], [, b]) => a.abbr.localeCompare(b.abbr) || a.id.localeCompare(b.id))),
        following: null,
        standings: standings.value
    };
    let isCovered = false;
    try { isCovered = Boolean(covered && covered(league)); } catch { /* not covered */ }
    // #377: the season's periods beyond the page's own (a single-path league only: a merged one has no one calendar)
    const one = ok.length === 1 && paths.length === 1 ? ok[0]! : null;
    let strip: PeriodStrip | null = null;
    if (one?.mode === 'rounds') strip = { mode: 'rounds', path: one.path, year: one.year, calendar: one.calendar };
    else if (one) {
        // #377 (0936): a day league: the fetched local days the page does not show (each a period, no request to select it)
        const held = new Set(rounds.map(r => r.key));
        const byDay = new Map<string, ParsedGame[]>(), seen = new Set<string>();
        for (const p of one.parsed) {
            if (seen.has(p.game.id)) continue;
            seen.add(p.game.id);
            const d = dayIn(p.game.start, zone);
            if (held.has(d)) continue;
            if (!byDay.has(d)) byDay.set(d, []);
            byDay.get(d)!.push(p);
        }
        const extra = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, list]) => {
            list.sort((a, b) => a.game.start - b.game.start || String(a.game.id).localeCompare(String(b.game.id)));
            return { key, games: list.map(p => p.game), join: list.map(p => ({ ...p.join, status: p.game.status })) };
        });
        strip = { mode: 'days', path: one.path, zone, days: one.days || [], extra, shift: shiftOf(one.parsed, zone) };
    }
    return { value, join, standings, covered: isCovered, strip };
}

/** How long a page built at `now` stays fresh: short while a game is on, longer on a game day, an hour otherwise. */
function ttlOf(value: { rounds?: { games: Game[] }[] }, now: number) {
    const games = (value.rounds || []).flatMap(r => r.games);
    if (games.some(g => ongoing(g.status))) return LIVE_TTL_MS;
    if (games.some(g => g.status === 'scheduled' && g.start - now < 12 * HOUR_MS && g.start + GAME_MS > now)) return GAME_DAY_TTL_MS;
    return QUIET_TTL_MS;
}

/** The household's followed team's id in `teams` (by name, full name or abbreviation, any case): the first of `names` found. */
function followingOf(teams: Record<string, Team | undefined> | null | undefined, names: unknown) {
    for (const n of Array.isArray(names) ? names : []) {
        if (typeof n !== 'string' || !n.trim()) continue;
        const want = n.trim().toLowerCase();
        const t = Object.values(teams || {}).find(x => [x!.name, x!.full, x!.abbr].some(v => typeof v === 'string' && v.toLowerCase() === want));
        if (t) return t.id;
    }
    return null;
}

/**
 * C-I channels for each game, by the dashboard's join (gameJoin.matchBroadcasts: both teams named, start within
 * 90 min; an airing that fits two games joins neither). Best channels first, as C-I orders them; #191's overrun rule
 * with the page's `updatedAt` as observedAt. The NFL, Cricket and F1 pages' too (Mark, 22 Dec: one rule on every page),
 * which pass `known` (matchBroadcasts') and `airs`, whether a joined event's channel is for the time the page shows.
 */
function channelsForGames<G extends JoinCandidate & { status?: string }>(joinGames: G[], events: Raw[] | null | undefined, { now, observedAt, known, airs = () => true }: {
    now?: number | undefined; observedAt?: number | undefined; known?: JoinCandidate[]; airs?: (game: G, event: GuideEvent, channel: GuideChannel) => boolean;
} = {}) {
    const { matchForPages } = gameJoin;
    const out = new Map<string, Raw[]>();
    const matched = matchForPages(joinGames, (events || []) as GuideEvent[], undefined, undefined, undefined, known);
    for (const g of joinGames) {
        const seen = new Map<string, number>(); // a channel's place in the list
        const list: Raw[] = [];
        const listedTo = new Map<Raw, number | undefined>(); // each one's end in the guide, not an overrun's
        const shows = (c: Raw): boolean => homeBroadcast.showsGame(g, { start: c.start ?? g.start, end: listedTo.get(c) ?? Infinity });
        const airing = (c: Raw): boolean => !c.overrun && c.start <= now! && now! < c.end; // its build-up, to watch until the game
        for (const e of matched.get(g.id) || []) {
            for (const ch of e.channels || []) {
                const key = `${ch.sourceId}:${ch.id}`;
                const at = seen.get(key);
                if ((at !== undefined && (shows(list[at]) || airing(list[at]))) || !airs(g, e, ch)) continue;
                const kept = overrun.keep(ch, e, ongoing(g.status), now!, observedAt!);
                if (!kept) continue;
                listedTo.set(kept, ch.end ?? e.end);
                // each channel once, by its first listing, or by the one of the game itself where the first is of the build-up
                if (at === undefined) { seen.set(key, list.length); list.push(kept); } else if (shows(kept)) list[at] = kept;
            }
        }
        if (list.length) out.set(g.id, homeBroadcast.forGame(g, list, now ?? Date.now(), c => listedTo.get(c)));
    }
    return out;
}

// #195 (D-41): an International group's tournaments, by the competition its games are named by.
const TOURNAMENT_COMPETITIONS = new Set(Object.entries(COMPETITIONS)
    .filter(([path]) => sportsFixtures.INTERNATIONAL_PATHS.tournaments.has(path)).map(([, label]) => label));

/** #195: in a group whose nations the account follows, a game that is not a tournament's shows only for those nations. */
function narrowRounds(league: string, value: PageValue, names: string[]) {
    const groups = sportGroups;
    const roster = [...groups.storedRoster(league), ...Object.values(value.teams).map(t => ({ displayName: t.full, name: t.name, abbreviation: t.abbr }))];
    if (!groups.isGroup(league) || !groups.followsNation(league, names, roster)) return value.rounds;
    const followedId = (id: string | undefined) => Boolean(id) && followingOf({ [id!]: value.teams[id!] }, names) === id;
    return value.rounds.map(r => ({ ...r, games: r.games.filter(g => TOURNAMENT_COMPETITIONS.has(g.competition!) || followedId(g.home?.id) || followedId(g.away?.id)) }));
}

/**
 * C-T's answer for `league` at `now`: the cached ESPN part (refreshed in the background once stale), or, the first time,
 * the result of a refresh; `{ available: false }` while nothing has been fetched. Channels (`deps.channelsFor(joinGames,
 * observedAt)`) and `following` (`deps.followed()`: the household's names for this league) are this request's.
 */
async function page(league: string, now = Date.now(), deps: PageDeps = {}): Promise<Answer | { available: false }> {
    const entry = await espnPart(league, now, deps);
    if (!entry) return { available: false };
    let value: Answer = entry.value;
    let join = entry.join;
    // #377: `deps.period` (the request's ?period=) selects another period; a round the page does not hold is fetched alone
    const all = allPeriods(value, entry.strip, now);
    // a day league's key is the local date: YYYY-MM-DD, or YYYYMMDD
    const asked = typeof deps.period === 'string' ? deps.period.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : null;
    const wanted = asked && all.some(p => p.key === asked) ? asked : typeof deps.period === 'string' && all.some(p => p.key === deps.period) ? deps.period : null;
    if (wanted && !value.rounds.some(r => r.key === wanted)) {
        const extra = await periodRound(league, entry.strip, all.find(p => p.key === wanted), now, deps);
        if (extra) {
            const order = new Map(all.map((p, i) => [p.key, i]));
            const rounds = [...value.rounds, extra.round].sort((a, b) => (order.get(a.key) ?? -1) - (order.get(b.key) ?? -1));
            value = { ...value, rounds, teams: { ...extra.teams, ...value.teams } };
            join = [...join, ...extra.join];
        }
    }
    let following = null;
    let names: string[] = [];
    try { names = deps.followed ? deps.followed() : []; following = followingOf(value.teams, names); } catch (err) { console.warn('[Sport] league page following:', (err as Error).message); }
    value = { ...value, following, rounds: narrowRounds(league, value, names) };
    if (deps.state) ({ value, join } = withState(league, value, join, deps.state));
    value = { ...value, ...stripOf(value, entry.strip, now, wanted) };
    // #377 (0936): a period asked for: only the rounds on the strip, so each game is on one chip
    if (wanted) {
        const shown = new Set(value.periods!.map(p => p.key));
        value = { ...value, rounds: value.rounds.filter(r => shown.has(r.key)) };
        const kept = new Set(value.rounds.flatMap(r => r.games.map(g => g.id)));
        join = join.filter(j => kept.has(j.id));
    }
    if (!deps.channelsFor) return value;
    let channels = new Map<string, Raw[]>();
    try { channels = (await deps.channelsFor(join, value.updatedAt)) || new Map(); } catch (err) { console.warn('[Sport] league page channels:', (err as Error).message); }
    return { ...value, rounds: value.rounds.map(r => ({ ...r, games: r.games.map(g => ({ ...g, channels: channels.get(g.id) || [] })) })) };
}

// ---- #377: the period strip ---------------------------------------------------------------------------------------

const isOnNow = (g: Game) => ongoing(g.status);
const isOver = (g: Game) => TERMINAL.has(g.status);

/**
 * Every period of the page in order, before the window: a round league's whole calendar; a day league's game days, its
 * own local days (the rounds it holds) with ESPN's calendar days before and after them; else the rounds it holds.
 * `{ key, label, start, end, fetch? }`, `fetch` what periodRound() asks ESPN for a period the page does not hold.
 */
function allPeriods(value: PageValue, strip: PeriodStrip | null, now: number): AnyPeriod[] {
    const held: AnyPeriod[] = value.rounds.map(r => ({ key: r.key, label: r.label, start: r.games.length ? Math.min(...r.games.map(g => g.start)) : null,
        end: r.games.length ? Math.max(...r.games.map(g => g.start)) + GAME_MS : null }));
    if (strip?.mode === 'rounds' && strip.calendar.length) {
        return strip.calendar.map(c => ({ key: c.key, label: c.label, start: c.start, end: c.end,
            fetch: { url: `${SITE}/${strip.path}/scoreboard?seasontype=${c.type}&week=${c.week}${strip.year !== null ? `&dates=${strip.year}` : ''}`, type: c.type, week: c.week } }));
    }
    if (strip?.mode === 'days') {
        // #377 (0936): every period a local date of the account's zone (the front page's), keyed YYYY-MM-DD as rounds[].key
        const zone = strip.zone, win = windowOf(now, zone);
        const own = new Set(held.map(h => h.key));
        const extra = (strip.extra || []).filter(x => !own.has(x.key)).map(x => ({ key: x.key, label: dayLabel(x.key, win),
            start: Math.min(...x.games.map(g => g.start)), end: Math.max(...x.games.map(g => g.start)) + GAME_MS, local: x }));
        const known = [...held.map(h => ({ ...h, label: dayLabel(h.key, win) })), ...extra].sort((a, b) => a.key.localeCompare(b.key));
        const first = known[0]?.key ?? dayIn(now, zone), last = known[known.length - 1]?.key ?? dayIn(now, zone);
        const cal: AnyPeriod[] = [];
        for (const d of strip.days) {
            const key = addDays(`${d.key.slice(0, 4)}-${d.key.slice(4, 6)}-${d.key.slice(6)}`, strip.shift);
            if ((key < first || key > last) && !cal.some(c => c.key === key)) {
                const start = Number.isFinite(d.start) ? d.start : null;
                cal.push({ key, label: dayLabel(key, win), start, end: start === null ? null : start + DAY_MS,
                    fetch: { day: key, urls: espnDaysOf(key, zone).map(e => `${SITE}/${strip.path}/scoreboard?dates=${e}&limit=100`) } });
            }
        }
        return [...known, ...cal].sort((a, b) => a.key.localeCompare(b.key));
    }
    return held;
}

// A period the page does not hold, fetched alone (one ESPN request) and kept per league and period.
const periodCache = createPageCache<{ round: Round; join: JoinGame[]; teams: Record<string, Team> }>({ label: 'league period', coldWaitMs: COLD_WAIT_MS, maxEntries: 64,
    ttlOf: (built, now) => ttlOf({ rounds: [built.round] }, now) });

async function periodRound(league: string, strip: PeriodStrip | null, p: AnyPeriod | undefined, now: number, deps: PageDeps) {
    if (p?.local) return { round: { key: p.key, label: p.label, current: false, games: p.local.games }, join: p.local.join, teams: {} };
    if (!p?.fetch) return null;
    const family = familyOf(league)!;
    const entry = await periodCache.get(`${league}|${p.key}`, now, async () => {
        // a local date may span two ESPN (US-Eastern) days: both are asked for, and only that date's games kept
        const answers = await Promise.all((p.fetch!.urls || [p.fetch!.url!]).map(u => fetcher.get(u)));
        if (!answers.some(a => a?.ok && Array.isArray(a.json?.events))) return null;
        const teams: Teams = new Map(), seen = new Set<string>();
        const parsed = (answers.flatMap(a => (a?.ok && Array.isArray(a.json?.events) ? a.json.events : [])).map(e => gameOf(e, { family, competition: COMPETITIONS[strip!.path] || null, league, path: strip!.path, teams,
            registerImage: deps.registerImage || ((u) => u) })).filter(Boolean) as ParsedGame[])
            .filter(x => p.fetch!.week === undefined || ((x.week === null || x.week === p.fetch!.week) && (x.seasonType === null || x.seasonType === p.fetch!.type)))
            .filter(x => p.fetch!.day === undefined || dayIn(x.game.start, (strip as Extract<PeriodStrip, { mode: 'days' }>).zone) === p.fetch!.day)
            .filter(x => !seen.has(x.game.id) && seen.add(x.game.id))
            .sort((a, b) => a.game.start - b.game.start || String(a.game.id).localeCompare(String(b.game.id)));
        return { round: { key: p.key, label: p.label, current: false, games: parsed.map(x => x.game) },
            join: parsed.map(x => ({ ...x.join, status: x.game.status })), teams: Object.fromEntries(teams) };
    }, { waitMs: deps.coldWaitMs });
    return entry ? entry.value : null;
}

/** `{ periods, counts, offSeason }` for the answer: the window around the selected period (`wanted`, else the current round). */
function stripOf(value: PageValue, strip: PeriodStrip | null, now: number, wanted: string | null): Strip {
    const byKey = new Map(value.rounds.map(r => [r.key, r]));
    const all = allPeriods(value, strip, now).map(p => {
        const games = byKey.get(p.key)?.games || p.local?.games || []; // a fetched day not shown: its own games
        return periodOf({ key: p.key, label: p.label, state: periodState(games, isOnNow, isOver, { start: p.start, end: p.end, now }),
            live: games.filter(isOnNow).length, start: p.start, end: p.end });
    });
    const selected = wanted || value.rounds.find(r => r.current)?.key || null;
    const periods = stripWindow(all, selected);
    const chosen = byKey.get(periods.find(p => p.selected)?.key!);
    const counts = chosen ? countsOf(chosen.games, isOnNow, isOver) : { ...NO_COUNTS };
    return { periods, counts, offSeason: offSeasonOf(strip, now) };
}

/** Between seasons: the calendar wholly past (next season unknown: nulls) or not begun (its first period). Else null. */
function offSeasonOf(strip: PeriodStrip | null, now: number) {
    const list: { start: number | null; end: number | null; label: string | null }[] = strip?.mode === 'rounds' ? strip.calendar.filter(c => Number.isFinite(c.start))
        : strip?.mode === 'days' ? strip.days.filter(d => Number.isFinite(d.start)).map(d => ({ ...d, end: d.start! + DAY_MS, label: null })) : [];
    if (!list.length) return null;
    const first = list[0]!, last = list[list.length - 1]!;
    if (first.start! > now) return { startsAt: first.start, label: first.label ?? null };
    if (Number.isFinite(last.end) && last.end! < now) return { startsAt: null, label: null };
    return null;
}

/**
 * #272 (batch D): each game's status, detail and score from the score collector's store for this account (`state(card)`,
 * sportPageState.deps: its delay; only a fresh or final snapshot), as the front page shows the same game; a game the
 * collector holds nothing usable for keeps the page's own. The join (channels, #191's overrun rule) follows the status.
 */
function withState(league: string, value: Answer, join: JoinGame[], state: NonNullable<StateDeps['state']>) {
    const { scoreOf, competitionOf } = sportPageState;
    const family = familyOf(league)!;
    const cardOf = new Map(join.map(j => [j.id, j.card]));
    const changed = new Map<string, string>();
    const rounds = value.rounds.map(r => ({ ...r, games: r.games.map(g => {
        let seen = null;
        try { seen = state(cardOf.get(g.id)); } catch { seen = null; }
        const status = seen ? WORD[seen.snapshot.espn!.key] : null;
        if (!status) return g;
        const before = status === 'scheduled' || status === 'postponed' || status === 'cancelled';
        // #343: a final cannot change: a snapshot with no score never blanks the page's own
        const score = (side: 'home' | 'away') => (before ? null : scoreOf(seen!.snapshot, side) ?? (status === 'done' && g.status === 'done' ? g[side].score : null));
        const game = { ...g, status, detail: detailOf(competitionOf(seen!.snapshot), status, family),
            home: { ...g.home, score: score('home') }, away: { ...g.away, score: score('away') } };
        changed.set(g.id, status);
        return game;
    }) }));
    return { value: { ...value, rounds }, join: join.map(j => (changed.has(j.id) ? { ...j, status: changed.get(j.id)! } : j)) };
}

async function espnPart(league: string, now: number, deps: PageDeps): Promise<Built | null> {
    // #21 (front page banners): `deps.coldWaitMs` waits less for a first build (it carries on for the next request)
    const entry = await cache.get(league, now, (stale) => build(league, now, { ...deps, prior: stale ? stale.value : null }), { waitMs: deps.coldWaitMs });
    return entry ? entry.value : null;
}

/** Tests: forget everything. */
function reset() { cache.reset(); periodCache.reset(); }

/** The span of the join's games with a margin, for asking C-I for the events around them. */
const spanOf = (games: { start: number }[]) => ({ from: Math.min(...games.map(g => g.start)) - 2 * HOUR_MS, to: Math.max(...games.map(g => g.start)) + GAME_MS + HOUR_MS });

export {
    LEAGUES, page, build, reset, fetcher, leagueOf, gameOf, statusOf, detailOf, standingsOf, seasonOf, calendarOf,
    windowOf, dayRounds, channelsForGames, followingOf, ttlOf, spanOf, GAME_MS
};
