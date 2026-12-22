/**
 * #21 (0376, C-Q): the NFL sport page's data, from ESPN's free NFL feeds, on demand.
 *
 * What the page shows (the "NFL · Apple TV" mock-up, DESIGN.md › Sport pages): the current week and the one before it,
 * in order (Week 7, Week 8), each game with its teams, records, score or kick-off, status (with the clock and, while
 * live, down and distance) and PigTV's own C-I channels; the teams on a bye; and the standings by division, from
 * which the page also draws the conference (seeds) and overall views. Following a team is the household's
 * (sportPagePrefs, `following.NFL` = a team abbreviation).
 *
 * Sources (verified 31 Oct 2026, no key):
 *   site …/football/nfl/scoreboard                          the current week: number, season type, byes, games
 *   site …/football/nfl/scoreboard?seasontype=T&week=N&dates=Y   another week's games
 *   site (apis/v2) …/football/nfl/standings?level=3          the eight divisions: record, seed, streak, points
 *
 * Nothing is fetched until the page is asked for; an answer is kept 2 min while a game is on, 10 min on a game day,
 * 1 h otherwise, and a stale one is served while a single refresh runs. Unofficial feed: every field is read
 * defensively, a missing one is null, and nothing here throws.
 */
import { createPageCache } from './sportPageCache.mts';
import * as espn from './sportsFixturesEspn.mts';
import * as overrun from './sportOverrun.mts';
import { espnState, edgeKey } from './espnState.mts';
import { period as periodOf, stateOf as periodState, countsOf, strip as stripWindow, NO_COUNTS } from './sportPeriods.mts';
import * as sportsScoresEspn from './sportsScoresEspn.mts';
import * as sportPageState from './sportPageState.mts';
import type { Raw } from './sportFetch.mts';
import type { StateDeps } from './sportPageState.mts';
import type { Period, Strip } from './sportPeriods.mts';
import type { Side } from './sportsScoresEspn.mts';

type RegisterImage = (url: string) => string | null;
export interface Team { abbr: string; name: string | null; full: string | null; location: string | null; color: string | null; logo: string | null }
type Teams = Map<string, Team>;
export interface GameSide { abbr: string; score: number | null; record: string | null }
export interface Game {
    id: string | null; card: string | null; start: number; status: string; detail: string | null;
    home: GameSide; away: GameSide;
    situation: { downDistance: string | null; possession: string | null; redZone: boolean } | null;
    broadcasts: string[]; channels: Raw[];
}
export interface Week { key?: string; number: number; label: string; current: boolean; byes: string[]; games: Game[] }
export interface CalendarWeek { number: number; label: string; start: number | null; end: number | null }
export interface StandingRow {
    abbr: string; wins: number | null; losses: number | null; ties: number | null; record: string | null; seed: number | null;
    streak: string | null; pointsFor: number | null; pointsAgainst: number | null;
}
export interface Division { name: string | null; conference: string | null; teams: StandingRow[] }
export interface ConferenceRow {
    abbr: string; name: string | null; wins: number | null; losses: number | null; ties: number | null;
    pct: number | null; seed: number | null; followed: boolean;
}
export interface Conference { name: string; teams: ConferenceRow[] }
interface StripSource { seasonType: number; year: number; weeks: CalendarWeek[] }
export interface PageValue {
    available: true; updatedAt: number; season: { year: number; type: string }; weeks: Week[]; teams: Record<string, Team>;
    standings: { divisions: Division[]; conferences: Conference[]; focus: string } | null;
}
/** What the cache keeps: the answer and the cache's own notes. */
type Built = PageValue & { covered: boolean; strip: StripSource };
type Answer = PageValue & Partial<Strip>;
export interface PageDeps {
    registerImage?: RegisterImage | undefined; covered?: StateDeps['covered']; state?: StateDeps['state']; period?: unknown;
    coldWaitMs?: number | undefined;
    channelsFor?: ((games: Game[], teams: Record<string, Team>, updatedAt: number) => Map<string | null, Raw[]> | Promise<Map<string | null, Raw[]>>) | undefined;
}
type WeekPeriod = { key: string; label: string; number: number; start: number | null; end: number | null };

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl';
const STANDINGS = 'https://site.api.espn.com/apis/v2/sports/football/nfl/standings?level=3';
const TIMEOUT_MS = 10000;
const HOUR_MS = 60 * 60 * 1000;
const LIVE_TTL_MS = 2 * 60 * 1000;
const GAME_DAY_TTL_MS = 10 * 60 * 1000;
const QUIET_TTL_MS = HOUR_MS;
const GAME_MS = 3.5 * HOUR_MS; // a game's length when the guide has nothing better
const COLD_WAIT_MS = 8000;

// Test seam: `get(url) -> { ok, json } | { ok: false, error }`, as sportsFixturesEspn.getJson.
const fetcher = { get: (url: string) => espn.getJson(url, TIMEOUT_MS) };

// The ESPN part, kept stale-while-refreshing (sportPageCache.mts; the TTL is ttlOf, below).
// #272: while the score collector has the NFL's window (`covered`, sportPageState), a game on no longer shortens the entry
// to 2 minutes: the games' state comes from the collector per request (page()); 10 min on a game day as before.
const cache = createPageCache<Built>({ label: 'NFL', coldWaitMs: COLD_WAIT_MS, ttlOf: (value, now) => {
    const ttl = ttlOf(value, now);
    return value.covered && ttl === LIVE_TTL_MS ? GAME_DAY_TTL_MS : ttl;
} });

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown) => (v !== null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const ms = (v: string) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
const colour = (v: unknown) => (/^[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toUpperCase() : null);
const abbrOf = (team: Raw) => str(team?.abbreviation);

// #272 (0548): C-Q's three words for espnState's: a pause or a suspension in play is still the game on (its detail says
// which); a postponed, cancelled or (state post, 0554) suspended game is over for this week, its detail saying which; unknown is shown by its kick-off, as before.
const STATUS: Record<string, string> = { scheduled: 'scheduled', live: 'live', break: 'live', suspended: 'live', 'suspended-over': 'done', postponed: 'done', cancelled: 'done', finished: 'done',
    unknown: 'scheduled' };

/** One scoreboard event as a page game. `teams` collects each team's names, colour and logo. */
function gameOf(event: Raw, teams: Teams, registerImage: RegisterImage): Game | null {
    const c = event?.competitions?.[0];
    if (!c) return null;
    const side = (homeAway: string): GameSide | null => {
        const x = ((c.competitors || []) as Raw[]).find(t => t?.homeAway === homeAway);
        const abbr = abbrOf(x?.team);
        if (!abbr) return null;
        if (!teams.has(abbr)) {
            const logo = str(x.team.logo);
            teams.set(abbr, { abbr, name: str(x.team.shortDisplayName) || str(x.team.name), full: str(x.team.displayName),
                location: str(x.team.location), color: colour(x.team.color), logo: logo ? registerImage(logo) : null });
        }
        const record = ((x.records || []) as Raw[]).find(r => r?.type === 'total' || r?.name === 'overall') || (x.records || [])[0];
        return { abbr, score: num(x.score), record: str(record?.summary) };
    };
    const home = side('home'), away = side('away');
    if (!home || !away) return null;
    const r = espnState(c.status), state = edgeKey(r);
    const status = STATUS[state]!;
    const start = ms(event.date || c.date) as number;
    if (!Number.isFinite(start)) return null;
    // ESPN's own words: "Final", "Final/OT", "1st Quarter", "Halftime"; the clock separately.
    const period = num(c.status?.period);
    const clock = str(c.status?.displayClock);
    const detail = detailOf(state, status, str(c.status?.type?.shortDetail), period, clock);
    const sit = status === 'live' ? c.situation : null;
    const possession = sit ? ((c.competitors || []) as Raw[]).find(t => String(t?.id) === String(sit.possession) || String(t?.team?.id) === String(sit.possession)) : null;
    return {
        id: str(String(event.id ?? '')),
        // the score collector's id for the same competition (sportsScoresEspn.normalize): page() lays its state over this game;
        // #347: sent, the C-R card id; null when the collector would make none (no usable competition id)
        card: sportsScoresEspn.cardId('football/nfl', c.id),
        start, status, detail,
        home, away,
        situation: sit ? { downDistance: str(sit.downDistanceText) || str(sit.shortDownDistanceText), possession: abbrOf(possession?.team) || null,
            redZone: sit.isRedZone === true } : null,
        broadcasts: [...new Set(((c.broadcasts || []) as Raw[]).flatMap(b => b?.names || []).map(str).filter(Boolean))] as string[],
        channels: []
    };
}

/** ESPN's own words: "Final", "Final/OT", "1st Quarter", "Halftime"; the clock separately. */
function detailOf(state: string, status: string, short: string | null, period: number | null, clock: string | null) {
    if (['postponed', 'cancelled', 'suspended-over'].includes(state)) return ({ postponed: 'Postponed', cancelled: 'Cancelled' } as Record<string, string>)[state] || 'Suspended'; // #272: never "Final"
    if (status === 'done') return /OT/i.test(short || '') ? 'Final · OT' : 'Final';
    if (status === 'live' && period && clock && !/half/i.test(short || '')) return `${period > 4 ? 'OT' : `Q${period}`} ${clock}`;
    if (status === 'scheduled') return null;
    return short;
}

/** The season's weeks of one season type, from the scoreboard's calendar: [{ number, label, start, end }]. */
function weeksOf(json: Raw, seasonType: unknown): CalendarWeek[] {
    const cal = ((json?.leagues?.[0]?.calendar || []) as Raw[]).find(c => String(c?.value) === String(seasonType)) || null;
    return ((cal?.entries || []) as Raw[]).map(e => ({ number: num(e?.value), label: str(e?.label), start: ms(e?.startDate), end: ms(e?.endDate) }))
        .filter(w => w.number !== null && w.label) as CalendarWeek[];
}

/** The eight divisions: [{ name, conference, teams: [{ abbr, wins, losses, ties, record, seed, streak, pointsFor, pointsAgainst }] }]. */
function standingsOf(json: Raw, teams: Teams, registerImage: RegisterImage): Division[] | null {
    const out: Division[] = [];
    for (const conf of json?.children || []) {
        const conference = str(conf?.abbreviation) || (/american/i.test(conf?.name || '') ? 'AFC' : /national/i.test(conf?.name || '') ? 'NFC' : null);
        for (const div of conf?.children || []) {
            const rows: StandingRow[] = [];
            for (const e of div?.standings?.entries || []) {
                const abbr = abbrOf(e?.team);
                if (!abbr) continue;
                if (!teams.has(abbr)) {
                    const logo = str(e.team?.logos?.[0]?.href);
                    teams.set(abbr, { abbr, name: str(e.team.shortDisplayName) || str(e.team.name), full: str(e.team.displayName),
                        location: str(e.team.location), color: colour(e.team.color), logo: logo ? registerImage(logo) : null });
                }
                const stat = (name: string) => ((e.stats || []) as Raw[]).find(s => s?.name === name);
                const value = (name: string) => num(stat(name)?.value ?? stat(name)?.displayValue);
                rows.push({ abbr, wins: value('wins'), losses: value('losses'), ties: value('ties'),
                    record: str(stat('overall')?.displayValue) || null, seed: value('playoffSeed'),
                    streak: str(stat('streak')?.displayValue), pointsFor: value('pointsFor'), pointsAgainst: value('pointsAgainst') });
            }
            // 1.4.3 item 16: ESPN's entries are not in standing order (Cardinals 4-9 above 49ers 11-1): order the division
            // here, the one place, so the banner ladder and the page's tables agree (their positions are this order)
            if (rows.length) out.push({ name: str(div?.name), conference, teams: divisionOrder(rows, teams) });
        }
    }
    return out.length ? out : null;
}

/** A division's rows by win % (a tie counts half a win), then playoff seed (none last), then team name. */
function divisionOrder(rows: StandingRow[], teams: Teams) {
    const pct = (t: StandingRow) => {
        const games = (t.wins ?? 0) + (t.losses ?? 0) + (t.ties ?? 0);
        return games ? ((t.wins ?? 0) + (t.ties ?? 0) / 2) / games : -1;
    };
    const seed = (t: StandingRow) => (Number.isFinite(t.seed) && t.seed! > 0 ? t.seed! : Infinity);
    const name = (t: StandingRow) => teams.get(t.abbr)?.name || t.abbr;
    return [...rows].sort((a, b) => (pct(b) - pct(a)) || (seed(a) - seed(b)) || name(a).localeCompare(name(b)));
}

/**
 * C-I channels for each game. An event's title (and aliases) is read as the teams it names: a team by its nickname
 * ("Packers"), or by its city only where no other team has that city (#183: Los Angeles and New York each have two). A
 * game gets the NFL events overlapping its kick-off that name both its teams and no other; failing that, an event that
 * names exactly one team, one of this game's, when it is the only such event around. Best channels first, as C-I orders
 * them.
 */
function channelsForGames(games: Game[], events: Raw[] | null | undefined, teams: Teams, { now, observedAt }: { now?: number; observedAt?: number } = {}) {
    const nfl = (events || []).filter(e => e.league === 'NFL' && e.kind === 'event');
    const out = new Map<string | null, Raw[]>();
    const words = (text: unknown) => ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
    const cities = new Map<string, number>();
    for (const t of teams.values()) if (t.location) cities.set(t.location.toLowerCase(), (cities.get(t.location.toLowerCase()) || 0) + 1);
    const names = [...teams.values()].map(t => ({ abbr: t.abbr,
        keys: [t.name, cities.get((t.location || '').toLowerCase()) === 1 ? t.location : null].filter(Boolean).map(n => words(n).trim()) }));
    const mentions = (e: Raw) => {
        const text = words(`${e.title} ${(e.aliases || []).join(' ')}`);
        return new Set(names.filter(n => n.keys.some(k => k && text.includes(` ${k} `))).map(n => n.abbr));
    };
    const named = nfl.map(e => ({ e, teams: mentions(e) }));
    for (const g of games) {
        const near = named.filter(({ e }) => e.start <= g.start + HOUR_MS && e.end > g.start - HOUR_MS);
        const ours = (t: string) => t === g.home.abbr || t === g.away.abbr;
        let matched = near.filter(({ teams: t }) => t.has(g.home.abbr) && t.has(g.away.abbr) && [...t].every(ours));
        if (!matched.length) {
            const single = near.filter(({ teams: t }) => t.size === 1 && ours([...t][0]!));
            if (single.length === 1) matched = single;
        }
        const seen = new Set<string>();
        const list: Raw[] = [];
        for (const { e } of matched) {
            for (const ch of e.channels || []) {
                const key = `${ch.sourceId}:${ch.id}`;
                if (seen.has(key)) continue;
                const kept = overrun.keep(ch, e, g.status === 'live', now!, observedAt!); // #191: a game on past its slot
                if (!kept) continue;
                seen.add(key);
                list.push(kept);
            }
        }
        if (list.length) out.set(g.id, list);
    }
    return out;
}

/** The page's ESPN part at `now` (games with `channels: []`; page() attaches them). Never rejects; null on failure. */
async function build(now: number, { registerImage = (u) => u, covered = null }: { registerImage?: RegisterImage | undefined; covered?: StateDeps['covered'] | null } = {}): Promise<Built | null> {
    const sb = await fetcher.get(`${SITE}/scoreboard`);
    if (!sb.ok || !Array.isArray(sb.json?.events)) return null;
    const seasonType = num(sb.json?.season?.type);
    const year = num(sb.json?.season?.year);
    const current = num(sb.json?.week?.number);
    if (seasonType === null || year === null || current === null) return null;
    const weeks = weeksOf(sb.json, seasonType);
    const teams: Teams = new Map();
    const index = weeks.findIndex(w => w.number === current);
    const previous = index > 0 ? weeks[index - 1]! : null;
    const [prevAnswer, standingsAnswer] = await Promise.all([
        previous ? fetcher.get(`${SITE}/scoreboard?seasontype=${seasonType}&week=${previous.number}&dates=${year}`) : Promise.resolve(null),
        fetcher.get(STANDINGS)
    ]);
    const gamesOf = (json: Raw): Game[] => (((json?.events || []) as Raw[]).map(e => gameOf(e, teams, registerImage)).filter(Boolean) as Game[]).sort((a: Game, b: Game) => a.start - b.start);
    const label = (n: number) => weeks.find(w => w.number === n)?.label || `Week ${n}`;
    const out: Week[] = [];
    if (previous && prevAnswer?.ok) out.push({ number: previous.number, label: label(previous.number), current: false, byes: byesOf(prevAnswer.json), games: gamesOf(prevAnswer.json) });
    out.push({ number: current, label: label(current), current: true, byes: byesOf(sb.json), games: gamesOf(sb.json) });
    const divisions = standingsAnswer?.ok ? standingsOf(standingsAnswer.json, teams, registerImage) : null;
    return {
        available: true,
        updatedAt: now,
        season: { year, type: seasonType === 1 ? 'preseason' : seasonType === 3 ? 'postseason' : 'regular' },
        weeks: out,
        teams: Object.fromEntries([...teams.entries()].sort(([a], [b]) => a.localeCompare(b))),
        standings: divisions ? { divisions, conferences: conferencesOf(divisions, teams), focus: 'NFC' } : null,
        covered: (() => { try { return Boolean(covered && covered('NFL')); } catch { return false; } })(),
        // #377: the season type's weeks for the strip (page() takes it out of the answer)
        strip: { seasonType, year, weeks }
    };
}

function byesOf(json: Raw): string[] {
    return (json?.week?.teamsOnBye || []).map(abbrOf).filter(Boolean);
}

/**
 * #377 (round 50): each conference's teams by playoff seed (1-16, then any without one by record), for the side column:
 * [{ name: "AFC"|"NFC", teams: [{ abbr, name, wins, losses, ties, pct, seed, followed }] }]. `followed` is the account's
 * (withFocus, at the route); here false.
 */
function conferencesOf(divisions: Division[], teams: Teams): Conference[] {
    const out: Conference[] = [];
    for (const name of ['AFC', 'NFC']) {
        const rows = divisions.filter(d => d.conference === name).flatMap(d => d.teams);
        if (!rows.length) continue;
        const pctOf = (t: StandingRow) => {
            const games = (t.wins ?? 0) + (t.losses ?? 0) + (t.ties ?? 0);
            return games ? Math.round((((t.wins ?? 0) + (t.ties ?? 0) / 2) / games) * 1000) / 1000 : null;
        };
        const list = rows.map(t => ({ abbr: t.abbr, name: teams.get(t.abbr)?.name ?? null, wins: t.wins, losses: t.losses, ties: t.ties,
            pct: pctOf(t), seed: Number.isFinite(t.seed) ? t.seed : null, followed: false }));
        list.sort((a, b) => ((a.seed === null) as unknown as number) - ((b.seed === null) as unknown as number) || (a.seed ?? 0) - (b.seed ?? 0) || (b.pct ?? -1) - (a.pct ?? -1) || a.abbr.localeCompare(b.abbr));
        out.push({ name, teams: list });
    }
    return out;
}

/**
 * #377: the account's followed team (`names`: its NFL names, any of full name, nickname or abbreviation, any case) in
 * the conference standings, and `focus` its conference (else NFC). Per account: the route's, never kept with the page.
 */
function withFocus<V extends { available?: boolean; standings?: PageValue['standings'] | undefined; teams?: Record<string, Team> | undefined }>(value: V, names: unknown) {
    if (!value?.available || !value.standings?.conferences) return value;
    const wanted = new Set((Array.isArray(names) ? names : []).filter(n => typeof n === 'string').map(n => n.trim().toLowerCase()).filter(Boolean));
    const isFollowed = (abbr: string) => { const t = value.teams?.[abbr]; return [abbr, t?.name, t?.full].some(v => typeof v === 'string' && wanted.has(v.toLowerCase())); };
    const conferences = value.standings.conferences.map(c => ({ ...c, teams: c.teams.map(t => ({ ...t, followed: isFollowed(t.abbr) })) }));
    const focus = conferences.find(c => c.teams.some(t => t.followed))?.name || 'NFC';
    return { ...value, standings: { ...value.standings, conferences, focus } };
}

/** How long a page built at `now` stays fresh: short while a game is on, longer on a game day, an hour otherwise. */
function ttlOf(value: { weeks: { games: Game[] }[] }, now: number) {
    const games = (value.weeks as Week[]).flatMap(w => w.games);
    if (games.some(g => g.status === 'live')) return LIVE_TTL_MS;
    if (games.some(g => g.status === 'scheduled' && g.start - now < 12 * HOUR_MS && g.start + GAME_MS > now)) return GAME_DAY_TTL_MS;
    return QUIET_TTL_MS;
}

/**
 * C-Q's answer at `now`: the cached ESPN part (refreshed in the background once stale), or, the first time, the result
 * of a refresh; `{ available: false }` while nothing has been fetched. The games' channels are this request's
 * (`deps.channelsFor`: the current guide, this user's order), never kept with the page.
 */
async function page(now = Date.now(), deps: PageDeps = {}): Promise<Answer | { available: false }> {
    let value: Raw = await espnPart(now, deps); // the cache's value, then the answer built from it
    if (value.available) {
        const { covered, strip, ...rest } = value; // the cache's own notes, never in the answer
        let answer = { ...rest, weeks: (rest.weeks as Week[]).map(w => ({ key: weekKey(strip, w.number), ...w })) };
        // #377: `deps.period` (?period=) selects another week; one the page does not hold is fetched alone
        const all = weekPeriods(strip, answer);
        const wanted = typeof deps.period === 'string' && all.some(p => p.key === deps.period) ? deps.period : null;
        if (wanted && !(answer.weeks as Week[]).some(w => w.key === wanted)) {
            const extra = await periodWeek(strip, all.find(p => p.key === wanted), now, deps);
            if (extra) answer = { ...answer, weeks: [...answer.weeks, extra.week].sort((a: Week, b: Week) => a.number - b.number), teams: { ...extra.teams, ...answer.teams } };
        }
        value = deps.state ? withState(answer, deps.state) : answer;
        value = { ...value, ...weekStrip(value, strip, now, wanted) };
        // #377 (0936): a week asked for: only the weeks on the strip, so each game is on one chip
        if (wanted) { const shown = new Set<string>((value.periods as Period[]).map(p => p.key)); value = { ...value, weeks: (value.weeks as Week[]).filter(w => shown.has(w.key!)) }; }
    }
    if (!value.available || !deps.channelsFor) return value;
    const games = (value.weeks as Week[]).flatMap(w => w.games);
    let channels = new Map<string | null, Raw[]>();
    try { channels = await deps.channelsFor(games, value.teams, value.updatedAt); } catch (err) { console.warn('[Sport] NFL page channels:', (err as Error).message); }
    return { ...value, weeks: (value.weeks as Week[]).map(w => ({ ...w, games: w.games.map(g => ({ ...g, channels: channels.get(g.id) || [] })) })) };
}

/**
 * #272 (batch D): each game's status, detail, score and situation from the score collector's store for this account
 * (`state(card)`, sportPageState.deps: its delay; only a fresh or final snapshot), as the front page shows it; a game the
 * collector holds nothing usable for keeps the page's own. `card` is the collector's id (#347: sent, the C-R card id).
 */
function withState<V extends { weeks: Week[] }>(value: V, state: NonNullable<StateDeps['state']>) {
    const { scoreOf } = sportPageState;
    const weeks = value.weeks.map(w => ({ ...w, games: w.games.map(g => {
        const game = g;
        let seen = null;
        try { seen = state(g.card); } catch { seen = null; }
        const e = seen?.snapshot.espn;
        const status = e ? STATUS[e.key] : null;
        if (!status) return game;
        // before kick-off ESPN's score is 0 (the page's own read says so); the collector keeps none then
        const score = (side: 'home' | 'away') => {
            if (status === 'scheduled') return game.status === 'scheduled' ? game[side].score : 0;
            const v = scoreOf(seen!.snapshot, side);
            // #343: a final cannot change: a snapshot with no score (its text was not all digits) never blanks the page's own
            const own = status === 'done' && game.status === 'done' ? game[side].score : null;
            return v !== null && Number.isFinite(Number(v)) ? Number(v) : own;
        };
        const sit = status === 'live' ? e!.situation : null;
        return { ...game, status, detail: detailOf(e!.key, status, e!.detail, e!.period, e!.clock),
            home: { ...game.home, score: score('home') }, away: { ...game.away, score: score('away') },
            situation: sit ? { downDistance: sit.downDistance, possession: sit.possession ? game[sit.possession].abbr : null, redZone: sit.redZone === true } : null };
    }) }));
    return { ...value, weeks };
}

async function espnPart(now: number, deps: PageDeps): Promise<Built | { available: false }> {
    // #21 (front page banners): `deps.coldWaitMs` waits less for a first build (it carries on for the next request)
    const entry = await cache.get('page', now, () => build(now, deps), { waitMs: deps.coldWaitMs });
    return entry ? entry.value : { available: false };
}

// ---- #377: the week strip -----------------------------------------------------------------------------------------

const weekKey = (strip: StripSource | null | undefined, number: number) => `${strip?.seasonType ?? 2}:${number}`;
const isOnNow = (g: Game) => g.status === 'live';
const isOver = (g: Game) => g.status === 'done';

/** Every week of the season type in order (`{ key, label, number, start, end }`); the page's own weeks when there is no calendar. */
function weekPeriods(strip: StripSource | null | undefined, value: { weeks: Week[] }): WeekPeriod[] {
    if (strip?.weeks?.length) return strip.weeks.map(w => ({ key: weekKey(strip, w.number), label: w.label, number: w.number, start: w.start, end: w.end }));
    return value.weeks.map(w => ({ key: w.key!, label: w.label, number: w.number, start: null, end: null }));
}

// A week the page does not hold, fetched alone (one ESPN request) and kept per week.
const periodCache = createPageCache<{ week: Week; teams: Record<string, Team> }>({ label: 'NFL week', coldWaitMs: COLD_WAIT_MS, maxEntries: 32,
    ttlOf: (built, now) => ttlOf({ weeks: [built.week] }, now) });

async function periodWeek(strip: StripSource | null | undefined, p: WeekPeriod | undefined, now: number, deps: PageDeps) {
    if (!p || !strip) return null;
    const entry = await periodCache.get(p.key, now, async () => {
        const answer = await fetcher.get(`${SITE}/scoreboard?seasontype=${strip.seasonType}&week=${p.number}&dates=${strip.year}`);
        if (!answer?.ok || !Array.isArray(answer.json?.events)) return null;
        const teams: Teams = new Map();
        const games: Game[] = ((answer.json.events as Raw[]).map(e => gameOf(e, teams, deps.registerImage || ((u) => u))).filter(Boolean) as Game[]).sort((a, b) => a.start - b.start);
        return { week: { key: p.key, number: p.number, label: p.label, current: false, byes: byesOf(answer.json), games }, teams: Object.fromEntries(teams) };
    }, { waitMs: deps.coldWaitMs });
    return entry ? entry.value : null;
}

/** `{ periods, counts, offSeason }`: the window around the selected week (`wanted`, else the current one). */
function weekStrip(value: { weeks: Week[] }, strip: StripSource | null | undefined, now: number, wanted: string | null): Strip {
    const byKey = new Map(value.weeks.map(w => [w.key, w]));
    const all = weekPeriods(strip, value).map(p => {
        const games = byKey.get(p.key)?.games || [];
        return periodOf({ key: p.key, label: p.label, state: periodState(games, isOnNow, isOver, { start: p.start, end: p.end, now }),
            live: games.filter(isOnNow).length, start: p.start, end: p.end });
    });
    const periods = stripWindow(all, wanted || value.weeks.find(w => w.current)?.key);
    const chosen = byKey.get(periods.find(p => p.selected)?.key);
    // ESPN's season type 4 is the off season; the next season's first week is not known then
    const offSeason = strip?.seasonType === 4 ? { startsAt: null, label: null } : null;
    return { periods, counts: chosen ? countsOf(chosen.games, isOnNow, isOver) : { ...NO_COUNTS }, offSeason };
}

/** Tests: forget everything. */
function reset() { cache.reset(); periodCache.reset(); }

/** The span of `games` with a margin, for asking C-I for the events around them. */
const spanOf = (games: Game[]) => ({ from: Math.min(...games.map(g => g.start)) - HOUR_MS, to: Math.max(...games.map(g => g.start)) + GAME_MS + HOUR_MS });

export {
    page, build, reset, fetcher, gameOf, weeksOf, standingsOf, conferencesOf, withFocus, channelsForGames, ttlOf,
    spanOf, GAME_MS
};
