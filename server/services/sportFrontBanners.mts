/**
 * #21 (C-Z): the Sport front page's banners (GET /api/sports/front/banners): one per follow, in C-R's `follows[]` order,
 * each with the follow's recent and coming events, which one the banner leads with, and a three-row slice of its ladder.
 *
 * Sources (v1, cautious; missing data is null or [], never invented):
 *   C-R (sportFront.front)       the follows and their order; live, today's and upcoming cards (status, delayed scores,
 *                                channels, the card's recording); which followed name each card is
 *   the team's ESPN schedule     a team league's finished games (venue, scores, winner): one read per follow, kept an hour,
 *                                stale-while-refreshing (sportPageCache), a cold read waited on at most WAIT_MS
 *   the league / NFL page        the ladder (C-T standings; C-Q divisions), through their own caches, the same short wait
 *   the F1 page                  the weekend (sessions, circuit map), the last race's finishing order, the drivers' table
 *   recordings + positions       each event's watch state for this login (recordingsDb.recordings.watchRows: every one)
 * Cricket, tennis, golf, UFC and other motorsport follows: C-R's cards only, no result, no ladder, no sessions.
 *
 * Spoilers, applied here: `result` and `score` are null when the account is spoiler-free, or the event (or one of its
 * sessions; F1: any F1 recording of the season) has a recording this login has not fully watched (a guide recording naming no game matched by its airing);
 * `ladder` is null when spoiler-free, or any event found (before the five-final trim) or any recording of its competition
 * in the ladder's season (guard.since: F1 the calendar year; a team any time) is not fully watched, or the follow's history is incomplete, or (F1) a points session is behind the
 * account's delayed view (finish, competitionUnwatched). Recordings that cannot be read hide every result, score and
 * ladder (fail closed, as sportFront.withRecordings).
 */
import { createPageCache } from './sportPageCache.mts';
import * as sportsFixturesEspn from './sportsFixturesEspn.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as sportsScoresEspn from './sportsScoresEspn.mts';
import * as logoCache from './logoCache.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as sportFront from './sportFront.mts';
import * as recordingsDb from '../db/recordingsDb.mts';
import * as sportDue from './sportDue.mts';
import * as recordingRules from './recordingRules.mts';
import * as sportPageLeague from './sportPageLeague.mts';
import * as sportPageNFL from './sportPageNFL.mts';
import * as sportPageF1 from './sportPageF1.mts';
import * as sportPageState from './sportPageState.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as sportStage from './sportStage.mts';
import * as espnStateModule from './espnState.mts';
import * as sportCatalog from './sportCatalog.mts';
import type { F1Page, Facts as F1Facts, PageSession, Weekend } from './sportPageF1.mts';
import type { CatalogRow as DueCatalogRow, Guard as DueGuard } from './sportDue.mts';
import type { Card, CardChannel, FollowMatch, FrontArgs, Prefs, ScheduleRow } from './sportFront.mts';

type Raw = any; // an untrusted feed's JSON, checked where it is read

/** A recording row, as recordingsDb.recordings.watchRows gives it. */
export interface WatchRow {
    id: number;
    scheduled_id: number | null;
    status: string;
    part: number | null;
    title: string | null;
    duration_sec: number | null;
    started_at: number | null;
    ended_at: number | null;
    source_id: number;
    channel_item_id: string;
    gameId: string | null;
    channel_stable_id: string | null;
    program_start: number | null;
    program_end: number | null;
    program_end_original: number | null;
    position_sec: number;
    watched: boolean;
}
export interface WatchIndex {
    byGame: Map<string, WatchRow[]>;
    bySchedule: Map<number, WatchRow[]>;
    unnamed: WatchRow[];
    guideNamed: WatchRow[];
}
export interface F1Spans { spans?: number[][] | undefined; wide?: boolean | undefined }
/** What a game's recordings are matched to. */
export interface WatchTarget {
    id: string;
    card?: (Pick<Card, 'id' | 'channels' | 'slots' | 'recording'>) | null | undefined;
    start: number;
    end?: number | null | undefined;
    status?: string | null | undefined;
    names?: string[] | undefined;
    sides?: string[][] | null | undefined;
    f1?: F1Spans | undefined;
    fromSchedule?: boolean | undefined;
}
export interface Watch {
    state: 'none' | 'unwatched' | 'partial' | 'watched';
    recordingId: number | null;
    positionSec: number | null;
    durationSec: number | null;
}
export interface GameSide {
    name: string;
    abbr: string | null;
    logo: string | null;
    teamId: string | null;
    aliases: string[];
    color?: string | null | undefined;
    score: string | null;
    winner: boolean | null;
}
export type EventStatus = 'live' | 'finished' | 'scheduled';
/** A two-sided game from a card or a team schedule, the follow on side `side`. */
export interface Game {
    id: string;
    league: string | null;
    start: number;
    end: number | null;
    status: EventStatus;
    title: string | null;
    sides: GameSide[] | null;
    side: number | null;
    venue: string | null;
    card: Card | null;
    scoresKnown: boolean;
    fromSchedule?: boolean | undefined;
    homeAway: string | null;
    stage: unknown;
}
export interface BannerSession {
    id: string;
    name: string;
    start: number;
    end: number | null;
    status: EventStatus;
    match?: WatchTarget | undefined;
}
export interface BannerEvent {
    id: string;
    name: string | null | undefined;
    short: string | null;
    opponent: string | null;
    homeAway: string | null;
    stage: unknown;
    logo: string | null;
    start: number;
    end: number | null;
    status: EventStatus;
    competition: string | null;
    venue: string | null;
    channel: string | null;
    result: string | null;
    score: string | null;
    recording?: Card['recording'];
    sessions: BannerSession[];
    match: WatchTarget | null;
}
export interface Follow {
    name: string;
    league: string | null;
    sport: string | null;
    kind: 'driver' | 'player' | 'national' | 'team';
    logo: string | null;
    color?: string | undefined;
    seriesLogo?: string | undefined;
}
export interface LadderRow { pos: number | string | null | undefined; name: string; value: unknown; followed: boolean }
export interface Ladder { rows: LadderRow[] }
export interface Guard extends DueGuard {
    complete: boolean;
    prefixes: string[];
    words: string[];
    since: number | null;
    results?: boolean | undefined;
}
/** What a follow's builder found. */
export interface Parts {
    events: BannerEvent[];
    ladder: Ladder | null;
    guard?: Guard | null | undefined;
    color?: string | null | undefined;
    seriesLogo?: string | null | undefined;
    seasonKnown?: boolean | undefined;
    nextSeasonStart?: number | null | undefined;
}
/** A team's ESPN schedule answer, as cached. */
export interface ScheduleAnswer {
    json: Raw;
    path: string;
    teamId: string;
    league: string;
    aheadKnown?: boolean | undefined;
    /** #377: past its time (scheduleGame asks with `markStale`). */
    stale?: boolean | undefined;
    readAt?: number | null | undefined;
    retry?: boolean | undefined;
    failed?: boolean | undefined;
}
interface ReadOpts { cachedOnly?: boolean | undefined; waitMs?: number | undefined; markStale?: boolean | undefined }
type ScheduleCache = Pick<ReturnType<typeof createPageCache<any>>, 'get' | 'peek'>;
type RegisterImage = (url: string) => string | null;
export interface GameRule { id: number; waiting?: boolean | undefined }
export interface GameRules { get?(gameId: string): GameRule | undefined }
export type CatalogRow = (id: string) => DueCatalogRow | null | undefined;
export type CatalogNames = (id: string) => string[];
export type CatalogWords = (prefixes: string[]) => string[];
/** The reads banners() makes (tests replace any of them). */
export interface BannerSources {
    follows(): Prefs;
    front(matches: Record<string, FollowMatch[]>): Promise<{ follows: { name: string; sport: string | null; league: string | null; logo: string | null }[]; games: Card[]; scores: string }>;
    recordings(): WatchRow[] | Promise<WatchRow[]>;
    schedules(): ScheduleRow[] | Promise<ScheduleRow[]>;
    catalog: CatalogRow;
    gameRules?(): GameRules | Promise<GameRules>;
    catalogNames: CatalogNames;
    catalogWords: CatalogWords;
    schedule(leagues: string[], name: string, opts?: ReadOpts): Promise<ScheduleAnswer | null | undefined> | ScheduleAnswer | null | undefined;
    nextSeason?(answer: ScheduleAnswer): Promise<number | null> | number | null;
    leaguePage(league: string): Promise<Raw> | Raw;
    nflPage(): Promise<Raw> | Raw;
    f1Page(): Promise<{ value: F1Page; facts: F1Facts | null } | null>;
    registerImage: RegisterImage;
}
interface Context {
    cards: Card[];
    matches: Record<string, FollowMatch[]>;
    now: number;
    src: BannerSources;
}
type DefaultSourcesArgs = { userId: number; now: number; events?: FrontArgs['events'] | undefined; ended?: FrontArgs['ended'] | undefined };

const HOUR_MS = 3600000;
const SCHEDULE_TTL_MS = HOUR_MS;
const PARTIAL_TTL_MS = 60000; // #377: a football read missing its games ahead is read again soon, not an hour later
const WAIT_MS = 2000; // how long a cold page or schedule read is waited on; it carries on for the next request
const TIMEOUT_MS = 10000;
// Mark (9 Dec, on Apple 423): two games ahead left most of the bar empty: the list is filled to MAX_EVENTS (about the
// bar's width on Apple TV with one tile open), up to MAX_FINISHED results and the rest ahead; short of games ahead, more
// results; short of results, more ahead
const MAX_FINISHED = 5, MAX_EVENTS = 9;
const F1_TITLE_WORDS = ['formula 1', 'formula one', 'f1', 'grand prix'];
const F1_POINTS = new Set(['race', 'sprint']);
// 504 (S4): F1's series logo, ESPN's (racing/f1/scoreboard leagues[0].logos), through the logo cache: the art of a race or
// weekend that has no circuit map, and the follow's own (`follow.seriesLogo`)
const F1_LOGO = 'https://a.espncdn.com/combiner/i?img=/i/teamlogos/leagues/500/f1.png'; // sportPageF1's POINTS: the sessions that score championship points
const ONGOING = new Set(['live', 'break', 'suspended']);
const TEAM_FAMILIES = new Set(['soccer', 'australian-football', 'rugby-league', 'rugby', 'basketball', 'baseball', 'hockey', 'football']);
const NATIONAL = new Set(['Internationals', "Women's Internationals", 'Cricket', "Women's Cricket", 'Rugby Championship', 'Six Nations', 'Rugby World Cup']);
const BLOCKING = new Set(['unwatched', 'partial']);

// Test seam: `get(url) -> { ok, json } | { ok: false, error }`, as sportsFixturesEspn.getJson.
const fetcher = { get: (url: string) => sportsFixturesEspn.getJson(url, TIMEOUT_MS) };
const schedules = createPageCache({ label: 'team schedule', ttlOf: (v) => (v?.aheadKnown === false ? PARTIAL_TTL_MS : SCHEDULE_TTL_MS), coldWaitMs: WAIT_MS, maxEntries: 128 });

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** ESPN's hex colour ("EF0107"), upper case, or null (sportPageLeague's `colour`). */
const colour = (v: unknown) => (/^[0-9a-f]{6}$/i.test(String(v || '').replace(/^#/, '')) ? String(v).replace(/^#/, '').toUpperCase() : null);
const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const pathsOf = (league: string) => ([] as string[]).concat((sportsFixtures.ESPN_LEAGUE_PATHS as Record<string, string | string[]>)[league] || []);
/** A league whose games are two teams with an ESPN team schedule: one ESPN path of a team family (not F1, cricket, groups). */
const teamLeague = (league: string) => {
    const paths = pathsOf(league);
    return paths.length === 1 && TEAM_FAMILIES.has(paths[0]!.split('/')[0]!);
};
const leagueOfPath = (path: string) => Object.entries(sportsFixtures.ESPN_LEAGUE_PATHS).find(([, p]) => p === path)?.[0] || null;

// ---- sources ------------------------------------------------------------------------------------------------------

/** The followed team's id in the league's stored roster (no request), or null. */
function rosterId(league: string, name: unknown): string | null {
    const key = norm(name);
    if (!key) return null;
    let teams: Raw[] = [];
    try { teams = sportsFixtures.teamsOf(league) || []; } catch { return null; }
    const t = teams.find(x => /^\d{1,12}$/.test(String(x?.id ?? '')) && [x.displayName, x.name, x.shortDisplayName, x.abbreviation].some(a => norm(a) === key));
    return t ? String(t.id) : null;
}

/**
 * A team's ESPN schedule answer ({ json, path, teamId, league }), from the hour-long cache; null when it could not be read,
 * undefined when no stored roster holds the team (#377: scheduleGame tells the two apart). Codex round
 * 1 (medium): the team is looked up in each of `leagues`' stored rosters in turn (the follow's own league first), the
 * schedule read in the first that holds it, so a follow is not lost when the first league's roster lacks the team.
 */
async function teamSchedule(leagues: string[], name: unknown, now: number, { cachedOnly = false, waitMs, markStale }: ReadOpts = {}) {
    let league: string | null = null, teamId: string | null = null;
    for (const l of [...new Set(leagues)].filter(teamLeague)) {
        teamId = rosterId(l, name);
        if (teamId) { league = l; break; }
    }
    if (!teamId) return undefined;
    return scheduleOf(league!, teamId, now, { cachedOnly, waitMs, markStale });
}

/**
 * #437: team `teamId`'s ESPN schedule answer in team league `league` ({ json, path, teamId, league, aheadKnown? }), through
 * `cache` (the banners' hour-long one unless given: Upcoming keeps its own, a day long); null when unread. Football: every
 * competition PigTV knows, results and games ahead (footballSchedule).
 */
async function scheduleOf(league: string, teamId: string | number | null | undefined, now: number, { cachedOnly = false, waitMs, cache = schedules, markStale = false, nextSeason = false }: ReadOpts & { cache?: ScheduleCache; nextSeason?: boolean } = {}): Promise<ScheduleAnswer | null> {
    if (!teamLeague(league) || !/^\d{1,12}$/.test(String(teamId ?? ''))) return null;
    teamId = String(teamId);
    const path = pathsOf(league)[0]!;
    const base = sportsScoresEspn.BASE; // ends with '/'
    // Codex round 2 on 1.4.3: `cachedOnly` answers from the cache alone (any age, never a read); `waitMs` bounds a cold wait
    const read = async (key: string, build: () => Promise<ScheduleAnswer | null>): Promise<ScheduleAnswer | null> => {
        const entry = cachedOnly ? cache.peek(key) : await cache.get(key, now, build, Number.isFinite(waitMs) ? { waitMs } : {});
        // #377 (Codex round 1): `markStale` says an answer is past its time (its refresh failed, or is under way)
        if (entry && markStale && now - entry.at >= entry.ttl) return { ...entry.value!, stale: true };
        return entry ? entry.value : null;
    };
    if (path.startsWith('soccer/')) return read(`soccer/all|${teamId}`, () => footballSchedule(base, path, teamId as string, league));
    return read(`${path}|${teamId}`, async () => {
        const r = await fetcher.get(`${base}${path}/teams/${teamId}/schedule`);
        if (!r?.ok || !Array.isArray(r.json?.events)) return null;
        const answer: ScheduleAnswer = { json: r.json, path, teamId: teamId as string, league };
        return nextSeason && !aheadIn(r.json, now).length ? withNextSeason(base, answer, now) : answer;
    });
}

/** The starts (ms) after `now` in a team schedule answer, soonest first: games still to be played, not one postponed or cancelled. */
const aheadIn = (json: Raw, now: number): number[] => (json.events as Raw[])
    .filter(e => !['postponed', 'cancelled'].includes(espnStateModule.espnState(e?.competitions?.[0]?.status || e?.status).state))
    .map(e => Date.parse(e?.competitions?.[0]?.date || e?.date || '')).filter(t => t > now).sort((a, b) => a - b);

/**
 * #458: between seasons ESPN's plain team schedule is still the season played (AFL in December: 2026's 25 games, none
 * ahead, while `?season=2027` lists all 23). The answer with the games of this calendar year's season, else next year's,
 * whichever first has one after `now`. A season ESPN does not know (400, 404) is not published yet; any other failed read leaves the
 * games ahead unknown (`aheadKnown: false`), as football's does.
 */
async function withNextSeason(base: string, answer: ScheduleAnswer, now: number): Promise<ScheduleAnswer> {
    const year = new Date(now).getUTCFullYear();
    for (const season of [year, year + 1]) {
        const r = await fetcher.get(`${base}${answer.path}/teams/${answer.teamId}/schedule?season=${season}`);
        if (r?.ok && Array.isArray(r.json?.events)) {
            if (aheadIn(r.json, now).length) return { ...answer, json: r.json };
        } else if (r?.status !== 400 && r?.status !== 404) return { ...answer, aheadKnown: false };
    }
    return answer;
}

/**
 * 504 (S2): a football team's games in every competition, not only its league's results (Arsenal's banner showed only the
 * Premier League). ESPN's soccer/all team schedule has the results of every competition (each event's league.slug), and
 * with ?fixture=true the games ahead. Both are read and merged by event id; an event is kept only when its competition is
 * one PigTV knows (ESPN_LEAGUE_PATHS: no friendlies, no Community Shield). The results must answer (else the follow's
 * results are not all known: null, as one failed read was); the games ahead may be missing.
 */
async function footballSchedule(base: string, path: string, teamId: string, league: string): Promise<ScheduleAnswer | null> {
    const [done, ahead] = await Promise.all([
        fetcher.get(`${base}soccer/all/teams/${teamId}/schedule`),
        fetcher.get(`${base}soccer/all/teams/${teamId}/schedule?fixture=true`)
    ]);
    if (!done?.ok || !Array.isArray(done.json?.events)) return null;
    const byId = new Map();
    for (const e of [...done.json.events, ...(ahead?.ok && Array.isArray(ahead.json?.events) ? ahead.json.events : [])]) {
        const slug = str(e?.league?.slug);
        const id = str(String(e?.id ?? ''));
        if (!id || !slug || !leagueOfPath(`soccer/${slug}`) || byId.has(id)) continue;
        byId.set(id, e);
    }
    // Codex 504 round 1 (medium): with the games ahead unread the season's end is not known (no off season said)
    const aheadKnown = Boolean(ahead?.ok && Array.isArray(ahead.json?.events));
    return { json: { ...done.json, events: [...byId.values()] }, path, teamId, league, aheadKnown };
}

/**
 * 504 (S5): when a team with nothing ahead this season plays next: the first game after `now` of its ESPN team schedule for
 * this calendar year's season, else next year's (AFL in December: 2027 from March; NFL in February: September's), from the
 * hour-long cache; null when neither lists one. Not football: its all-competition games ahead already reach next season.
 */
async function nextSeasonStart(answer: ScheduleAnswer | null | undefined, now: number): Promise<number | null> {
    if (!answer?.path || !answer.teamId || answer.path.startsWith('soccer/')) return null;
    const base = sportsScoresEspn.BASE;
    const year = new Date(now).getUTCFullYear();
    for (const season of [year, year + 1]) {
        const entry = await schedules.get(`${answer.path}|${answer.teamId}|${season}`, now, async () => {
            const r = await fetcher.get(`${base}${answer.path}/teams/${answer.teamId}/schedule?season=${season}`);
            if (!r?.ok || !Array.isArray(r.json?.events)) return null;
            return { first: aheadIn(r.json, now)[0] ?? null };
        });
        if (Number.isFinite(entry?.value?.first)) return entry!.value.first;
    }
    return null;
}

function defaultSources({ userId, now, events, ended }: DefaultSourcesArgs): BannerSources {
    const fixturesOn = () => { try { return sportsFixtures.enabled(); } catch { return false; } };
    const registerImage = (u: string) => logoCache.registerLogo(u);
    return {
        follows: () => sportPagePrefs.follows(userId) as Prefs,
        front: (matches) => sportFront.front({ userId, events, ended, now, matches } as FrontArgs),
        // every recording, not the library's newest 500; the schedule link read in the same query (a failure throws: fail closed)
        recordings: () => recordingsDb.recordings.watchRows(userId) as WatchRow[],
        // the DVR's active schedules (sportDue; a failure throws: fail closed) and the score collector's catalogue
        schedules: () => sportDue.readSchedules() as ScheduleRow[],
        catalog: (id: string) => sportDue.catalogRow(id),
        // #380 (1043): the game rules by game ({ id, waiting })
        gameRules: () => recordingRules.gameRules() as GameRules,
        catalogNames: (id: string) => sportDue.catalogNames(id),
        catalogWords: (prefixes: string[]) => sportDue.catalogWords(prefixes),
        schedule: (leagues, name, opts) => (fixturesOn() ? teamSchedule(leagues, name, now, opts) : undefined),
        nextSeason: (answer) => (fixturesOn() ? nextSeasonStart(answer, now) : null),
        leaguePage: (league) => (fixturesOn() ? sportPageLeague.page(league, now, { registerImage, coldWaitMs: WAIT_MS }) : null),
        nflPage: () => (fixturesOn() ? sportPageNFL.page(now, { registerImage, coldWaitMs: WAIT_MS }) : null),
        f1Page: async () => {
            if (!fixturesOn()) return null;
            const f1 = sportPageF1;
            // Codex round 1 (medium): this account's delayed view laid over the page as C-P does (sportPageState): a race or
            // sprint the read has further on than the view drops the drivers' table
            let state = {};
            try { state = sportPageState.deps(userId, now); } catch { state = {}; }
            const value = await f1.page(now, { ...state, registerImage, coldWaitMs: WAIT_MS });
            return value?.available ? { value, facts: f1.facts(value) } : null;
        },
        registerImage
    };
}

// ---- watch state ------------------------------------------------------------------------------------------------------

/**
 * Recording rows (as recordingsDb.recordings.watchRows gives them), failed ones left out: by the game they record, by
 * their schedule, and those that name no game (a guide recording, matched to a game by its airing).
 */
function watchIndex(rows: WatchRow[] | null | undefined): WatchIndex {
    const byGame = new Map<string, WatchRow[]>(), bySchedule = new Map<number, WatchRow[]>(), unnamed: WatchRow[] = [], guideNamed: WatchRow[] = [];
    const add = <K,>(map: Map<K, WatchRow[]>, key: K, r: WatchRow) => { if (!map.has(key)) map.set(key, []); map.get(key)!.push(r); };
    for (const r of rows || []) {
        if (!r || r.status === 'failed') continue;
        if (r.gameId) add(byGame, r.gameId, r); else unnamed.push(r);
        if (String(r.gameId || '').startsWith('guide:')) guideNamed.push(r); // Codex 504 round 2: heldFor
        if (r.scheduled_id !== null && r.scheduled_id !== undefined) add(bySchedule, r.scheduled_id, r);
    }
    return { byGame, bySchedule, unnamed, guideNamed };
}

const GAME_HOURS = 4; // a game with no end of its own: the airing it may be in (generous: more recordings match, fewer spoilers)
/** A recording row's airing: its schedule's guide slot, else when it ran. */
function airingOf(r: WatchRow, now: number): { start: number; end: number } | null {
    const start = Number.isFinite(r.program_start) ? r.program_start : r.started_at;
    const end = Number.isFinite(r.program_end_original) ? r.program_end_original! : Number.isFinite(r.program_end) ? r.program_end!
        : Number.isFinite(r.ended_at) ? r.ended_at! : Number.isFinite(r.started_at) && Number.isFinite(r.duration_sec) ? r.started_at! + r.duration_sec! * 1000 : now;
    return Number.isFinite(start) ? { start, end: Math.max(end, start!) } as { start: number; end: number } : null;
}

/**
 * Codex round 1 (high): a recording naming no game is the game's when it is the schedule C-R matched to the game's card
 * (`card.recording.scheduleId`), or its airing overlaps the game's on one of the card's channels (as C-R's
 * annotateRecordings), or, for a game with no card, overlaps the game's time with a title naming one of its sides.
 * 1.6.1 (#377, A8): one found only by a title naming one side of a game known by side (titleSides) still counts for the
 * watch state, but is never the game's recording: its id goes in `oneSide` (a Set) when one is given.
 */
function unnamedFor(index: WatchIndex, { card, start, end, names, sides, f1 }: WatchTarget, now: number, oneSide: Set<number> | null = null) {
    const { onChannel } = sportFront;
    const channels: CardChannel[] = card ? (Array.isArray(card.slots) && card.slots.length ? card.slots : card.channels || []) : [];
    const gameEnd = Number.isFinite(end) && end! > start ? end! : start + GAME_HOURS * HOUR_MS;
    // Codex sign-off round 11 (high): two-letter codes ("GB") count, as whole words
    const keys = (names || []).map(norm).filter(k => k.length >= 2);
    return index.unnamed.filter(r => {
        const a = airingOf(r, now);
        if (!a || !Number.isFinite(start)) return false;
        const onCh = channels.some(c => {
            if (!onChannel(c, r)) return false;
            const cEnd = c.guideEnd ?? c.end;
            return Number.isFinite(c.start) && Number.isFinite(cEnd) ? a.start < cEnd! && a.end > c.start! : a.start < gameEnd && a.end > start;
        });
        if (onCh) return true;
        if (f1 && f1Fits(r, f1, a, start, gameEnd)) return true;
        if (!keys.length || !(a.start < gameEnd && a.end > start)) return false;
        const named = titleSides(r.title, keys, sides);
        if (named === 'one' && oneSide) oneSide.add(r.id);
        return named !== 'none';
    });
}

/** A two-sided target's names by side (`sides`: [[names of one], [names of the other]]), normalised; null when not two-sided. */
function sideKeys(sides: unknown): string[][] | null {
    if (!Array.isArray(sides) || sides.length !== 2) return null;
    const out = (sides as unknown[]).map(list => (Array.isArray(list) ? list : []).map(norm).filter(k => k.length >= 2));
    return out.every(l => l.length) ? out : null;
}

/**
 * 1.6.1 (#377, A8): how many of a game's sides a recording's title names: 'none', 'one' or 'both'. `keys` are every name
 * of the target (the catalogue's aliases too, not known by side), `sides` its names by side. A title read as a match-up
 * ("A v B") names both when each of its two sides is a different side of the game (by that side's names, or by a
 * catalogue alias when it names neither by its own); any other title names both when it names each side by its own
 * names. A target not known by side ('both' when the title names any of its names) is read as before.
 */
function titleSides(title: unknown, keys: string[], sides: unknown) {
    const hit = (text: string, list: string[]) => list.some(k => text.includes(` ${k} `));
    const whole = ` ${norm(title)} `;
    if (!hit(whole, keys)) return 'none';
    const bySide = sideKeys(sides);
    if (!bySide) return 'both';
    const extra = keys.filter(k => !bySide[0]!.includes(k) && !bySide[1]!.includes(k));
    const matchup = sportsClassify.parseMatchup(title as string);
    if (matchup) {
        const [x, y] = matchup.map(s => ` ${norm(s.name)} `) as [string, string];
        const can = (text: string, i: number) => hit(text, bySide[i]!) || (!hit(text, bySide[1 - i]!) && hit(text, extra));
        return (can(x, 0) && can(y, 1)) || (can(x, 1) && can(y, 0)) ? 'both' : 'one';
    }
    return hit(whole, bySide[0]!) && hit(whole, bySide[1]!) ? 'both' : 'one';
}

/**
 * Codex 504 rounds 1 and 2 (high): recordings that only hold a game's result back, never its playback: they are not
 * `watch.recordingId`. Over the game's time, a recording naming no game whose title's match-up names a side by another
 * long or short form ("Inter v ..." for ESPN's Internazionale: a final of a competition not followed, from the
 * all-competition schedule, with no card), and a guide recording (`guide:` game id, which no ESPN game carries) whose title
 * names a side by any of its names or forms. Cautious: either side is enough.
 */
function heldFor(index: WatchIndex, { start, end, names }: WatchTarget, now: number) {
    if (!Number.isFinite(start)) return [];
    const gameEnd = Number.isFinite(end) && end! > start ? end! : start + GAME_HOURS * HOUR_MS;
    const keys = (names || []).map(norm).filter(k => k.length >= 2);
    if (!keys.length) return [];
    return [...index.unnamed, ...index.guideNamed].filter(r => {
        const a = airingOf(r, now);
        if (!a || !(a.start < gameEnd && a.end > start)) return false;
        const title = ` ${norm(r.title)} `;
        return (String(r.gameId || '').startsWith('guide:') && keys.some(k => title.includes(` ${k} `))) || clubSidesHit(r.title, names);
    });
}

const F1_GUIDE_WORDS = [...F1_TITLE_WORDS, 'gp', 'formula1'];
const F1_GRACE_MS = 30 * 60 * 1000; // sportPageF1's SESSION_GRACE_MS: an airing may start this far before the session
// a guide recording of F1: its weekend and week. Codex sign-off round 7 (high): the last race's weekend sessions are not
// known once the page has moved on, so five days before (a Friday practice before a Monday race, with margin) count for it
const F1_AFTER_MS = 7 * 24 * HOUR_MS, F1_BEFORE_MS = 5 * 24 * HOUR_MS;
/**
 * Codex sign-off (high): a guide recording naming no game is an F1 session's (`f1: { spans }`, spans every session of
 * its weekend as [start, end]), C-R's channels gone from a finished card, when its title is F1's (F1, Formula 1, Grand
 * Prix, GP) and its airing overlaps the session's (half an hour's grace), or it overlaps no other session of the weekend
 * and began within five days before to a week after the session. Sign-off rounds 3 to 6 (high): titles name places and
 * sessions in too many ways ("Interlagos", "Full Race Replay", "Grand Prix and Quali Replays") for the title to rule a
 * recording out, so only its time does (cautious: a replay counts for every session of its weekend).
 */
function f1Fits(r: WatchRow, f1: F1Spans, a: { start: number; end: number }, start: number, end: number) {
    const title = ` ${norm(r.title)} `;
    if (!F1_GUIDE_WORDS.some(k => title.includes(` ${k} `))) return false;
    // Codex round 7 (medium): never a title naming a rival series ("MotoGP: ... Grand Prix"), as the season guard
    if (sportDue.rivalSeries(r.title)) return false; // round 10: the one shared predicate
    const overlaps = (s: number, e: number) => a.start < e && a.end > s - F1_GRACE_MS;
    if (overlaps(start, end)) return true;
    if ((f1.spans || []).some(([s, e]) => s !== start && overlaps(s!, e!))) return false;
    return a.start >= start - F1_BEFORE_MS && a.start <= end + F1_AFTER_MS;
}

/** Does a guide title's match-up name one of `names` by a long or short form (sportsClassify.clubNameMatch)? */
function clubSidesHit(title: unknown, names: unknown[] | undefined) {
    const classify = sportsClassify;
    const sides = classify.parseMatchup(title as string);
    if (!sides) return false;
    const named = (names || []).map(n => (typeof n === 'string' ? classify.parseSide(n) : null)).filter(Boolean);
    return sides.some(t => named.some(n => classify.clubNameMatch(t, n!)));
}

const NO_WATCH: Readonly<Watch> = Object.freeze({ state: 'none', recordingId: null, positionSec: null, durationSec: null });
/**
 * A game's watch state for this login: none, unwatched (no position), partial (some watched), watched (every part).
 * `target` is `{ id, card, start, end, status, names }` (or a game id alone). A recording C-R says the card has, that has
 * no row here yet (it cannot be resolved), is a part not watched (alone: `unwatched`; beside a watched airing: `partial`):
 * its result is withheld.
 */
function watchOf(index: WatchIndex | null | undefined, target: WatchTarget | string | null | undefined, now = Date.now()): Watch {
    const t = typeof target === 'string' ? { id: target } as WatchTarget : target || {} as WatchTarget;
    if (!index || !t.id) return { ...NO_WATCH };
    const found = new Map<number, WatchRow>();
    for (const r of index.byGame.get(t.id) || []) found.set(r.id, r);
    const scheduleId = t.card?.recording?.scheduleId;
    let fromSchedule = 0;
    if (scheduleId !== null && scheduleId !== undefined) {
        for (const r of index.bySchedule.get(scheduleId) || []) if (!r.gameId || r.gameId === t.id) { found.set(r.id, r); fromSchedule++; }
    }
    // 1.6.1 (#377, A8): a recording found only by a title naming one side counts for the state, never as the one played
    const oneSide = new Set<number>();
    if (Number.isFinite(t.start)) for (const r of unnamedFor(index, t, now, oneSide)) if (!found.has(r.id)) found.set(r.id, r); else oneSide.delete(r.id);
    // Codex sign-off round 7 (high): a race whose weekend's sessions are no longer known (the page moved on to the next
    // weekend): every F1 session recorded by game id in its span counts too (a Friday practice not finished hides it)
    if (t.f1?.wide && Number.isFinite(t.start)) {
        const end = Number.isFinite(t.end) ? t.end! : t.start + GAME_HOURS * HOUR_MS;
        for (const [id, rows] of index.byGame) {
            if (!String(id).startsWith('espn:racing/f1:')) continue;
            for (const r of rows) {
                const a = airingOf(r, now);
                if (a && a.start >= t.start - F1_BEFORE_MS && a.start <= end + F1_AFTER_MS) found.set(r.id, r);
            }
        }
    }
    const list = [...found.values()].sort((a, b) => (a.part ?? 1) - (b.part ?? 1) || a.id - b.id);
    // Codex 504 round 2 (high): recordings that only hold the result back (heldFor) are never the one played
    const holding = heldFor(index, t, now).some(r => !found.has(r.id) && !r.watched);
    // Codex sign-off (high): C-R's recording for the card, begun (the game not scheduled), resolved on its own: no eligible
    // row for its schedule (or none for a recording C-R names without one) is a part not watched, whatever else matched
    const unresolved = Boolean(t.card?.recording) && Boolean(t.status) && t.status !== 'scheduled'
        && (scheduleId !== null && scheduleId !== undefined ? fromSchedule === 0 : !list.length);
    if (!list.length) return unresolved || holding ? { ...NO_WATCH, state: 'unwatched' } : { ...NO_WATCH };
    const anyWatched = list.some(r => r.watched || r.position_sec > 0);
    const state = !unresolved && !holding && list.every(r => r.watched) ? 'watched' : anyWatched ? 'partial' : 'unwatched';
    const first = list.find(r => !oneSide.has(r.id));
    if (!first) return { ...NO_WATCH, state };
    return { state, recordingId: first.id, positionSec: Number.isFinite(first.position_sec) ? first.position_sec : 0,
        durationSec: Number.isFinite(first.duration_sec) ? first.duration_sec : null };
}

// ---- events -----------------------------------------------------------------------------------------------------------

const cardStatus = (g: { status: string; start: number }, now: number): EventStatus | null => (ONGOING.has(g.status) ? 'live' : g.status === 'finished' ? 'finished' : g.status === 'scheduled' ? 'scheduled'
    : g.status === 'unknown' ? (g.start > now ? 'scheduled' : 'live') : null);

/** A C-R card as a two-sided game, the follow on side `side` (null when not known). */
function fromCard(g: Card, side: number | null, now: number): Game | null {
    const status = cardStatus(g, now);
    if (!status) return null;
    const sides = (g.competitors || []).slice(0, 2).map((c, i): GameSide => ({ name: c.name, abbr: c.abbreviation || null, logo: c.logo || null,
        teamId: c.id !== undefined && c.id !== null ? String(c.id) : null,
        aliases: teamAliases({ displayName: c.name, shortDisplayName: c.shortName, abbreviation: c.abbreviation }),
        score: Array.isArray(g.scores) && g.scores[i] !== undefined && g.scores[i] !== null && g.scores[i] !== '' ? String(g.scores[i]) : null, winner: null }));
    return { id: g.id, league: g.league, start: g.start, end: Number.isFinite(g.end) ? g.end! : null, status, title: g.title || null,
        sides: sides.length === 2 ? sides : null, side, venue: null, card: g, scoresKnown: true,
        // 1.4.0 (C-Z): a card says no ground (its order is ESPN's, not home/away); its stage is the collector's (sportStage)
        homeAway: null, stage: sportStage.clean(g.stage) };
}

/** A team schedule's games for the followed team (football: under each event's own competition path). */
function fromSchedule(answer: ScheduleAnswer, now: number, registerImage: RegisterImage): Game[] {
    const { espnState, edgeKey } = espnStateModule;
    const { cardId } = sportsScoresEspn;
    const { stageOf, homeAwayOf } = sportStage;
    const football = answer.path.startsWith('soccer/');
    const out: Game[] = [];
    for (const e of answer.json.events || []) {
        const c = e?.competitions?.[0];
        const start = Date.parse(c?.date || e?.date || '');
        if (!c || !Number.isFinite(start)) continue;
        const raw: Raw[] = ((c.competitors || []) as Raw[]).filter(t => t?.team).slice(0, 2);
        if (raw.length !== 2) continue;
        const side = raw.findIndex(t => String(t.team.id) === answer.teamId);
        if (side < 0) continue;
        const key = edgeKey(espnState(c.status, { baseball: answer.path.startsWith('baseball/') }));
        const status = key === 'finished' || key === 'suspended-over' ? 'finished' : key === 'scheduled' ? 'scheduled' : ONGOING.has(key) ? 'live' : null;
        if (!status) continue;
        const slug = str(e?.league?.slug);
        const path = football && slug ? `soccer/${slug}` : answer.path;
        const id = cardId(path, c.id);
        if (!id) continue;
        // Codex R2 on 1.19.0: the shared ESPN selector (#425: the dark-background variant first)
        const logoUrl = (t: Raw) => sportsFixturesEspn.teamLogo(t.team);
        const sides = raw.map<GameSide>(t => {
            const s = t.score && typeof t.score === 'object' ? (t.score.displayValue ?? t.score.value) : t.score;
            let logo = null;
            try { logo = logoUrl(t) ? registerImage(logoUrl(t)!) : null; } catch { logo = null; }
            return { name: (str(t.team.displayName) || str(t.team.name))!, abbr: str(t.team.abbreviation), logo, aliases: teamAliases(t.team),
                teamId: t.team.id !== undefined && t.team.id !== null ? String(t.team.id) : null,
                color: colour(t.team.color),
                score: status === 'finished' && s !== undefined && s !== null && /^\d{1,4}$/.test(String(s).trim()) ? String(s).trim() : null,
                winner: typeof t.winner === 'boolean' ? t.winner : null };
        });
        if (sides.some(s => !s.name)) continue;
        // a final within the last 12 hours that C-R does not hold may be ahead of the account's score delay: no result
        const recent = status === 'finished' && start > now - 12 * HOUR_MS;
        out.push({ id, league: leagueOfPath(path) || (football ? null : answer.league), start, end: null, status, title: null, sides, side,
            venue: str(c.venue?.fullName) || null, card: null, scoresKnown: !recent, fromSchedule: true,
            // 1.4.0 (C-Z, D2/D3): the followed side's ground (null on a neutral one) and the game's stage, ESPN's words
            homeAway: homeAwayOf(c, raw[side]), stage: stageOf(e, c, path) });
    }
    return out;
}

// Codex sign-off round 10 (high): a guide recording's title may name a side by any of ESPN's names ("Man City",
// "Brighton"), so a side is matched by all of them and by each long word of its full name (cautious: more matches hide more)
const ALIAS_SKIP = new Set(['club', 'football', 'soccer', 'team', 'the', 'and', 'women', 'womens']);
function teamAliases(team: Raw): string[] {
    const names = ['displayName', 'shortDisplayName', 'name', 'location', 'nickname', 'abbreviation'].map(k => str(team?.[k])).filter(Boolean) as string[];
    const words = names.flatMap(n => norm(n).split(' ')).filter(w => w.length >= 4 && !ALIAS_SKIP.has(w));
    return [...new Set([...names, ...words])];
}

/** An NFL team's names for the ladder's guard (`teamLadder`): full name, nickname, its words and a 3+ letter code. */
function nflAliases(t: Raw): string[] {
    const names = [t.full, t.name, t.abbr && t.abbr.length >= 3 ? t.abbr : null].map(str).filter(Boolean) as string[];
    const words = norm(t.name).split(' ').filter(w => w.length >= 4 && !ALIAS_SKIP.has(w));
    return [...new Set([...names, ...words])];
}

function resultOf(game: Game) {
    if (game.status !== 'finished' || !game.sides || game.side === null || !game.scoresKnown) return null;
    const me = game.sides[game.side]!, them = game.sides[1 - game.side]!;
    if (me.winner === true) return 'W';
    if (them.winner === true) return 'L';
    if (me.score === null || them.score === null) return null;
    const a = Number(me.score), b = Number(them.score);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return a > b ? 'W' : a < b ? 'L' : 'D';
}

function scoreOf(game: Game) {
    if (!['finished', 'live'].includes(game.status) || !game.sides || !game.scoresKnown) return null;
    const [a, b] = game.sides.map(s => s.score);
    return a !== null && b !== null ? `${a}–${b}` : null;
}

/**
 * Codex round 2 on r50-mainfix (high): the watch target the banners build for C-R card `g` (fromCard, gameEvent's
 * `match`: its sides' names, codes and aliases), shared with C-R's own cards (sportFront); null for a card it skips.
 */
function cardTarget(g: Card, now: number) {
    const game = fromCard(g, null, now);
    return game ? gameEvent(game, {} as { competition: boolean; team: boolean }).match : null;
}

/**
 * Codex round 1 on 1.4.0 (medium): which of the schedule's sides each of the card's two sides is (card index -> schedule
 * index), by ESPN team id, else by name; null when they cannot be matched one to one.
 */
function alignSides(cardSides: GameSide[] | null, schedSides: GameSide[] | null): number[] | null {
    if (!Array.isArray(cardSides) || !Array.isArray(schedSides) || cardSides.length !== 2 || schedSides.length !== 2) return null;
    const same = (a: GameSide, b: GameSide) => (a.teamId && b.teamId ? a.teamId === b.teamId : Boolean(norm(a.name)) && norm(a.name) === norm(b.name));
    const order = cardSides.map(c => {
        const hits = schedSides.map((k, i) => (same(c, k) ? i : -1)).filter(i => i >= 0);
        return hits.length === 1 ? hits[0]! : -1;
    });
    // Codex fix checks on 1.4.0 (medium): one side matched (the follow's id) places the other too (there are two), unless
    // the other pair's ids disagree: then only the matched side is known (-1 for the other: nothing moves across to it)
    const conflict = (a: GameSide, b: GameSide) => Boolean(a.teamId && b.teamId && a.teamId !== b.teamId);
    if (order[0]! >= 0 && order[1]! < 0 && !conflict(cardSides[1]!, schedSides[1 - order[0]!]!)) order[1] = 1 - order[0]!;
    else if (order[1]! >= 0 && order[0]! < 0 && !conflict(cardSides[0]!, schedSides[1 - order[1]!]!)) order[0] = 1 - order[1]!;
    return order.some(i => i >= 0) && order[0] !== order[1] ? order : null;
}

/** One event (before spoilers): a two-sided game, from the follow's side. */
function gameEvent(game: Game, { competition, team }: { competition: boolean; team: boolean }): BannerEvent {
    const opp = game.sides && game.side !== null ? game.sides[1 - game.side] : null;
    const card = game.card;
    return {
        id: game.id,
        name: game.sides ? `${game.sides[0]!.name} v ${game.sides[1]!.name}` : game.title,
        short: opp ? opp.abbr || opp.name : null,
        // 1.4.0 (C-Z, D2/D3): the opponent's name, the followed side's ground ('home' | 'away', null neutral or unknown)
        // and the game's stage; null when the follow's side is not known (never the followed team's own name)
        opponent: opp?.name || null, homeAway: opp ? game.homeAway ?? null : null, stage: game.stage ?? null,
        logo: opp?.logo || null,
        start: game.start, end: game.end, status: game.status,
        competition: competition && game.league ? sportCatalog.labelOf(game.league) : null,
        venue: game.venue, channel: str(card?.channels?.[0]?.name),
        result: team ? resultOf(game) : null,
        score: scoreOf(game),
        ...(card?.recording ? { recording: card.recording } : {}),
        sessions: [],
        match: { id: game.id, card, start: game.start, end: game.end, status: game.status,
            ...(game.fromSchedule === true && !card ? { fromSchedule: true } : {}), // 1.4.3 item 19 (recordOf)
            // Codex sign-off round 12 (high): a card's sides by their codes too, and the schedule's aliases kept
            names: [...new Set((game.sides || []).flatMap(x => [x.name, x.abbr, ...(x.aliases || [])]).filter(Boolean) as string[])],
            // 1.6.1 (#377, A8): the same names by side, so a title naming one side only is never the game's recording
            sides: game.sides ? game.sides.map(x => [...new Set([x.name, x.abbr, ...(x.aliases || [])].filter(Boolean) as string[])]) : null }
    };
}

/** What is live, then finished (oldest first) and ahead around it, MAX_EVENTS in all (`MAX_EVENTS` above). */
function pick<E extends { start: number; id: string; status: string }>(list: E[]) {
    const byStart = (a: E, b: E) => a.start - b.start || String(a.id).localeCompare(String(b.id));
    const allFinished = list.filter(e => e.status === 'finished').sort(byStart);
    // Codex round 47 (low): never more than MAX_EVENTS, live ones included
    const live = list.filter(e => e.status === 'live').sort(byStart).slice(0, MAX_EVENTS);
    const allAhead = list.filter(e => e.status === 'scheduled').sort(byStart);
    const room = Math.max(0, MAX_EVENTS - live.length);
    const aheadWanted = Math.max(room - Math.min(MAX_FINISHED, allFinished.length), 0);
    const ahead = allAhead.slice(0, aheadWanted);
    const finished = allFinished.slice(Math.max(0, allFinished.length - (room - ahead.length)));
    return [...finished, ...live, ...ahead];
}

/** Three rows around index `i` of `rows` (the first or last three at the ends). */
function around<T>(rows: T[], i: number): T[] | null {
    if (i < 0 || !rows.length) return null;
    const from = Math.max(0, Math.min(i - 1, rows.length - 3));
    return rows.slice(from, from + 3);
}

// ---- one follow -------------------------------------------------------------------------------------------------------

async function teamBanner(follow: Follow, ctx: Context, sportLeagues: string[]): Promise<Parts> {
    const { cards, matches, now, src } = ctx;
    const mine = cards.filter(g => sportLeagues.includes(g.league) && (matches[g.id] || []).some(m => m.name === follow.name));
    const games = new Map<string, Game>();
    const team = sportLeagues.some(teamLeague);
    let answer: ScheduleAnswer | null | undefined = null;
    if (team) {
        const leagues = [...new Set([follow.league!, ...sportLeagues])].filter(teamLeague);
        try { answer = leagues.length ? await src.schedule(leagues, follow.name) : null; } catch (err) { console.warn('[Sports] banners: team schedule:', (err as Error).message); }
        if (answer) for (const g of fromSchedule(answer, now, src.registerImage)) games.set(g.id, g);
    }
    for (const g of mine) {
        const side = (matches[g.id] || []).find(m => m.name === follow.name)?.competitor;
        const fromC = fromCard(g, Number.isInteger(side) ? side! : null, now);
        if (!fromC) continue;
        const known = games.get(g.id);
        // the card is the delayed, guide-joined view: its status, scores, channels and recording win; the schedule's venue and
        // winner stay (a winner only counts once the card says finished)
        // Codex round 1 on 1.4.0 (medium): the card and the schedule each keep ESPN's order; their sides are matched by
        // team id (else name), so a side's ground and the follow's side never come from the other order
        const order = known && fromC.sides ? alignSides(fromC.sides, known.sides) : null;
        // Codex fix check on 1.4.0 (medium): nothing is carried over by position: only through a verified match
        const twin = (i: number) => (order && order[i]! >= 0 ? known!.sides![order[i]!]! : null);
        if (known && fromC.sides) fromC.sides = fromC.sides.map((s, i) => ({ ...s, logo: s.logo || twin(i)?.logo || null,
            abbr: s.abbr || twin(i)?.abbr || null, aliases: [...(s.aliases || []), ...(twin(i)?.aliases || [])],
            // Codex fix check 3 on 1.4.0 (medium): a winner only when both sides are the schedule's (else the card's scores decide)
            winner: fromC!.status === 'finished' && order && order.every(x => x >= 0) ? twin(i)?.winner ?? null : null }));
        if (known) {
            fromC.venue = known.venue;
            if (fromC.side === null) fromC.side = order ? order.indexOf(known.side!) : null;
            if (fromC.side! < 0) fromC.side = null;
            // 1.4.0 (C-Z): the schedule's ground holds only for the side it is known to be; a card's stage (the scoreboard's) wins
            fromC.homeAway = order && fromC.side !== null && order[fromC.side] === known.side ? known.homeAway ?? null : null;
            fromC.stage = fromC.stage || known.stage || null;
        }
        games.set(g.id, fromC);
    }
    const competition = sportLeagues.length > 1;
    const events = [...games.values()].map(g => gameEvent(g, { competition, team: team && teamLeague(g.league || follow.league!) }));
    // 504 (S5): the team's whole season is known (its schedule read): nothing ahead in it is the off season
    const seasonKnown = Boolean(answer) && answer!.aheadKnown !== false;
    let nextSeason = null;
    if (seasonKnown && events.length && !events.some(e => e.status === 'live' || e.status === 'scheduled')) {
        try { nextSeason = (await src.nextSeason?.(answer!)) ?? null; } catch (err) { console.warn('[Sports] banners: next season:', (err as Error).message); }
    }
    const table = team ? await teamLadder(follow, ctx, sportLeagues) : null;
    // Mark (9 Dec, on Apple 423): the banner takes the team's colour (the schedule's team, else its games' side, else the ladder's page)
    const color = colour(answer?.json?.team?.color)
        || [...games.values()].map(g => (g.sides && g.side !== null && g.side !== undefined ? g.sides[g.side]?.color : null)).find(Boolean)
        || table?.color || null;
    // Codex sign-off round 3 (high): the followed team's first game is not the league's (an opener played earlier, a
    // postponed game), and no verified season start is read here, so every recording of the competition counts, at any age
    const since = null;
    // the schedule unread (cold, timed out, team not in a roster): the follow's own results are not all known
    return { events, ladder: table?.ladder || null, color, seasonKnown, nextSeasonStart: Number.isFinite(nextSeason) ? nextSeason : null,
        guard: table ? { complete: Boolean(answer), prefixes: table.prefixes, words: table.names, since: table.since ?? since } : null };
}

async function teamLadder(follow: Follow, { src }: Context, sportLeagues: string[]): Promise<{ ladder: Ladder; prefixes: string[]; color: string | null; since?: number | undefined; names: string[] } | null> {
    try {
        if (follow.league === 'NFL') {
            const page = await src.nflPage();
            if (!page?.available || !page.standings) return null;
            const abbr = Object.values<Raw>(page.teams || {}).find(t => [t.name, t.full, t.abbr].some(v => norm(v) === norm(follow.name)))?.abbr;
            const div = abbr && (page.standings.divisions as Raw[]).find(d => (d.teams as Raw[]).some(t => t.abbr === abbr));
            if (!div) return null;
            const rows: LadderRow[] = div.teams.map((t: Raw, i: number) => ({ pos: i + 1, name: page.teams[t.abbr]?.name || t.abbr,
                value: t.record || (t.wins !== null && t.losses !== null ? `${t.wins}–${t.losses}` : null), followed: t.abbr === abbr }));
            const slice = around(rows, rows.findIndex(r => r.followed));
            // Mark (9 Dec, on Apple 423: the NFL table never showed): the season is the page's (ESPN's season year, from
            // 1 July: preseason opens in August), and a guide recording counts when its title names a team by its full
            // name, nickname or a 3+ letter code, never by a place alone ("England", "Miami", "New York": a cricket Test or
            // a Grand Prix hid the table) or a two-letter code ("NO", "NE")
            const year = Number(page.season?.year);
            return slice ? { ladder: { rows: slice }, prefixes: ['espn:football/nfl:'], color: page.teams[abbr]?.color || null,
                since: Number.isInteger(year) ? Date.UTC(year, 6, 1) : undefined,
                // Codex round 47 (high): a title that names the league ("NFL: GB at SF") counts, whatever its codes
                names: ['NFL', 'National Football League', ...Object.values(page.teams || {}).flatMap(nflAliases)] } : null;
        }
        const leaguePage = sportPageLeague;
        const candidates = [...new Set([follow.league!, ...sportLeagues])].filter(l => leaguePage.leagueOf(l) === l).slice(0, 2);
        for (const league of candidates) {
            const page = await src.leaguePage(league);
            if (!page?.available || !page.standings) continue;
            const id = leaguePage.followingOf(page.teams, [follow.name]);
            const group = id && (page.standings.groups as Raw[]).find(g => (g.rows as Raw[]).some(r => r.id === id));
            if (!group) continue;
            const rows: LadderRow[] = (group.rows as Raw[]).map(r => {
                const v = r.values || {};
                return { pos: r.rank, name: page.teams[r.id]?.name || r.abbr, followed: r.id === id,
                    value: v.points ?? (v.wins != null && v.losses != null ? `${v.wins}–${v.losses}` : null) };
            });
            const slice = around(rows, rows.findIndex(r => r.followed));
            if (slice) return { ladder: { rows: slice }, prefixes: pathsOf(league).map(p => `espn:${p}:`), color: page.teams[id]?.color || null,
                names: Object.values<Raw>(page.teams || {}).flatMap(t => teamAliases({ ...t, displayName: t.name, shortDisplayName: t.full, abbreviation: t.abbr })) };
        }
    } catch (err) { console.warn('[Sports] banners: ladder:', (err as Error).message); }
    return null;
}

const shortRace = (name: string | null | undefined) => (name ? name.replace(/\s+Grand Prix$/i, '').trim() || name : null);

async function f1Banner(follow: Follow, ctx: Context): Promise<Parts> {
    const { cards, now, src } = ctx;
    let f1: Awaited<ReturnType<BannerSources['f1Page']>> = null;
    try { f1 = await src.f1Page(); } catch (err) { console.warn('[Sports] banners: F1 page:', (err as Error).message); }
    const f1Cards = new Map(cards.filter(g => g.league === 'F1').map(g => [g.id, g]));
    const key = norm(follow.name);
    const placeIn = (order: unknown[] | null | undefined) => { const i = (order || []).findIndex(n => norm(n) === key); return i >= 0 ? String(i + 1) : null; };
    const events: BannerEvent[] = [];
    const last = f1?.facts?.lastRace || null;
    const weekend: Weekend | null = f1?.value?.weekend || null;
    const race = weekend?.sessions?.find(s => s.id === 'race') || null;
    const sessionStatus: (s: PageSession) => EventStatus = (s) => {
        const card = s.card ? f1Cards.get(s.card) : null;
        const fromCard = card ? cardStatus(card, now) : null;
        return fromCard || (s.status === 'done' ? 'finished' : s.status === 'live' ? 'live' : 'scheduled');
    };
    let seriesLogo: string | null = null;
    try { seriesLogo = src.registerImage(F1_LOGO) || null; } catch { seriesLogo = null; }
    const raceEvent = ({ id, name, start, end, status, logo, venue, result, sessions, spans }: {
        id: string; name: string | null | undefined; start: number; end?: number | null | undefined; status: EventStatus; logo?: string | null | undefined;
        venue?: string | null | undefined; result: string | null; sessions: BannerSession[]; spans?: number[][];
    }): BannerEvent => {
        const card = f1Cards.get(id);
        return { id, name, short: shortRace(name), logo: logo || seriesLogo, start, end: end ?? null, status, competition: null, venue: venue || null, opponent: null, homeAway: null, stage: null,
            channel: str(card?.channels?.[0]?.name), result, score: null, ...(card?.recording ? { recording: card.recording } : {}),
            sessions, match: { id, card, start, end: end ?? null, status, names: [], f1: { spans: spans || [[start, end ?? start + 2 * HOUR_MS]], wide: !spans } } };
    };
    if (last?.card && last.card !== race?.card) {
        events.push(raceEvent({ id: last.card, name: last.name, start: last.start, end: last.end, status: 'finished', result: placeIn(last.order), sessions: [] }));
    }
    if (weekend && race?.card) {
        const spans: number[][] = weekend.sessions.filter(s => Number.isFinite(s.start)).map(s => [s.start, Number.isFinite(s.end) ? s.end : s.start + 2 * HOUR_MS]);
        const sessions: BannerSession[] = weekend.sessions.map(s => {
            const id = s.card || `f1:${weekend.round}:${s.id}`, end = Number.isFinite(s.end) ? s.end : null, status = sessionStatus(s);
            return { id, name: s.name, start: s.start, end, status,
                match: { id, card: s.card ? f1Cards.get(s.card) || null : null, start: s.start, end, status, names: [], f1: { spans } } };
        });
        const raceStatus = sessionStatus(race);
        const status = raceStatus === 'finished' ? 'finished' : sessions.some(s => s.status === 'live') ? 'live' : 'scheduled';
        events.push(raceEvent({ id: race.card, name: weekend.name, start: race.start, end: race.end, status, logo: weekend.info?.map,
            venue: weekend.circuit, result: status === 'finished' && last?.card === race.card ? placeIn(last!.order) : null, sessions, spans }));
    }
    // Mark (9 Dec, on Apple 423): the coming weekends after this one, by the calendar (no sessions, no card yet)
    const listed = new Set(events.map(e => norm(e.name)));
    for (const next of f1?.facts?.ahead || []) {
        if (!Number.isFinite(next.start) || next.start <= now || listed.has(norm(next.name))) continue;
        // Codex round 47 (medium): no card and no sessions yet, so nothing to match a recording to: an empty watch state
        // (the broad F1 matcher gave a São Paulo tile the Mexico City replay's dot)
        const row = raceEvent({ id: `f1:weekend:${next.eventId}`, name: next.name, start: next.start, status: 'scheduled', result: null, sessions: [] });
        // Codex sign-off (medium): not even by its own id (a recording may carry any id the schedule API was given)
        events.push({ ...row, match: null });
    }
    let ladder: Ladder | null = null;
    // Codex round 1 (medium): a points session (race, sprint) whose C-R card (the account's delayed view) is behind the
    // page's read: its points may be in the table, held back as C-P holds it back
    const { rank } = sportPageState;
    const behind = (weekend?.sessions || []).some(s => F1_POINTS.has(s.id) && s.card && f1Cards.has(s.card)
        && rank(cardStatus(f1Cards.get(s.card)!, now)!) !== null && rank(s.status) !== null && rank(cardStatus(f1Cards.get(s.card)!, now)!)! < rank(s.status)!);
    const drivers: Raw[] = behind ? [] : f1?.value?.standings?.drivers || [];
    const i = drivers.findIndex(d => norm(d.name) === key);
    const slice = around(drivers.map((d, j) => ({ pos: d.pos, name: d.name, value: d.points === null || d.points === undefined ? null : String(d.points), followed: j === i })), i);
    if (slice) ladder = { rows: slice };
    // the driver's team colour (the table's, else the latest grid's)
    const color = colour(drivers[i]?.teamColor) || colour((f1?.value?.drivers || []).find(d => norm(d.name) === key)?.teamColor) || null;
    // Codex sign-off (high): the drivers' table is the season of the last race, a calendar year (UTC 1 January)
    const since = Number.isFinite(last?.start) ? Date.UTC(new Date(last!.start).getUTCFullYear(), 0, 1) : null;
    // no last race known: the season's results are not all known here
    // Codex round 6 (medium): the season guard is C-AA's F1 page's own classifier (sportDue.F1_SEASON: F1 named, other
    // series never); F1_GUIDE_WORDS' broader replay matching stays for the individual sessions (f1Fits)
    const { F1_SEASON } = sportDue;
    // 504 (S5): the page's calendar (facts.ahead) holds the season's later weekends, so with it read, none ahead is the off season
    return { events, ladder, color, seriesLogo, seasonKnown: Boolean(f1?.value?.available && f1?.facts), nextSeasonStart: null, guard: { complete: Boolean(last), prefixes: ['espn:racing/f1:'], words: F1_SEASON.words, exclude: F1_SEASON.exclude,
        catalogAliases: F1_SEASON.catalogAliases, calendarTitles: F1_SEASON.calendarTitles, calendar: f1?.facts?.calendar || [], since, results: true } };
}

async function cardsBanner(follow: Follow, ctx: Context, sportLeagues: string[]): Promise<Parts> {
    const { cards, matches, now } = ctx;
    const mine = cards.filter(g => sportLeagues.includes(g.league) && (matches[g.id] || []).some(m => m.name === follow.name));
    const events = mine.map(g => {
        const side = (matches[g.id] || []).find(m => m.name === follow.name)?.competitor;
        return fromCard(g, Number.isInteger(side) ? side! : null, now);
    }).filter(Boolean).map(g => gameEvent(g!, { competition: sportLeagues.length > 1, team: false }));
    return { events, ladder: null };
}

function kindOf(sport: string | null | undefined, league: string | null | undefined): Follow['kind'] {
    const catalog = sportCatalog;
    if (sport === 'Motorsport') return 'driver';
    if (catalog.followsOf(sport!) === 'person') return 'player';
    return NATIONAL.has(league!) ? 'national' : 'team';
}

/**
 * Codex round 1 (high): a recording this login has not fully watched of the ladder's competition: one naming a game of
 * it (its card id under one of `prefixes`), or one naming no game whose title names one of its teams (`words`). Codex
 * sign-off (high): within the ladder's season (`since`: F1 the last race's calendar year; a team none, sign-off round 3:
 * any age, its season's start not known here); a recording whose time is unknown counts.
 */
function competitionUnwatched(index: WatchIndex, { prefixes = [], words = [], since = null, fits = null }: {
    prefixes?: string[]; words?: unknown[]; since?: number | null; fits?: ((r: WatchRow) => unknown) | null;
}) {
    const keys = words.map(norm).filter(k => k.length >= 2);
    const recent = (r: WatchRow) => { const t = Number.isFinite(r.started_at) ? r.started_at : r.program_start; return !Number.isFinite(t) || !Number.isFinite(since) || t! >= since!; };
    const named = [...index.byGame.entries()].filter(([id]) => prefixes.some(p => String(id).startsWith(p))).flatMap(([, list]) => list);
    // `fits` (sportDue.f1TitleFits): a title the guard's own rule counts beside its words (F1: a calendar race's Grand Prix)
    const titled = index.unnamed.filter(r => { const t = ` ${norm(r.title)} `; return keys.some(k => t.includes(` ${k} `)) || (typeof fits === 'function' && fits(r)); });
    return [...named, ...titled].some(r => !r.watched && recent(r));
}

/**
 * Spoilers, watch states, the listed events and the featured one, over every event and the ladder a follow's builder
 * found. Codex round 1 (high): the ladder is judged over every event found, before the list is trimmed to five finals,
 * and over the whole competition (`guard`): it is null when spoiler-free, recordings are unreadable, the builder's
 * history is incomplete, any event or session that is live or finished is unwatched or partial, or any recording of
 * the competition in its season is not fully watched.
 */
function finish(rawFollow: Follow, { events, ladder, guard = null, color = null, seriesLogo = null, seasonKnown = false, nextSeasonStart: nextStart = null }: Parts, { spoilerFree, watches, now, schedules = [], catalog = null, catalogNames = null, catalogWords = null, gameRules = null, gameClosed = null }: {
    spoilerFree: boolean; watches: WatchIndex | null | undefined; now: number; schedules?: ScheduleRow[]; catalog?: CatalogRow | null; catalogNames?: CatalogNames | null;
    catalogWords?: CatalogWords | null; gameRules?: GameRules | null | undefined; gameClosed?: ((id: string) => unknown) | null;
}) {
    const follow = { ...rawFollow, ...(color ? { color } : {}), ...(seriesLogo ? { seriesLogo } : {}) };
    const failed = watches === null;
    // Codex on r50-mainfix (high): the DVR's side, as on the sport pages (sportDue): every active schedule of a begun
    // event (each due one linked by game id, each one matched to its card on its own, never only C-R's pick), and a due
    // linked schedule with no recording of any game of the competition not known to be upcoming
    const D = sportDue;
    // Codex round 4 (high): the same target C-R's cards are judged by (sportDue.enriched: the catalogue's aliases too)
    const watchFor = (raw: WatchTarget | string | null) => {
        const target = D.enriched(raw as WatchTarget, catalogNames || D.catalogNames);
        const w = watchOf(watches, target, now);
        const state = D.stateOf(w.state, target, { schedules, index: watches, now });
        return state === w.state ? w : { ...w, state };
    };
    const known = new Map(events.flatMap(e => [e.match, ...(e.sessions || []).map(x => x.match)]).filter(m => m && m.id).map(m => [m!.id, { status: m!.status, start: m!.start }]));
    // Codex round 5: the one competition-wide guard the sport pages use too (sportDue.competitionBlocked: rows and due
    // schedules left out only by sportDue.upcoming, the catalogue's names of every team), whatever events are listed
    const competition = !failed && Boolean(guard) && D.competitionBlocked(watches, guard, { schedules, now, known: (id: string) => known.get(id),
        catalog, catalogWords: catalogWords || D.catalogWords });
    // Codex sign-off rounds 4 to 8 (high): an F1 recording's weekend cannot always be told (replays, rollover, titles), so
    // any F1 recording of the season not fully watched hides every F1 result too, as it hides the drivers' table
    const seasonBlocked = !failed && Boolean(guard?.results) && competition;
    const out = events.map(({ match, sessions, ...e }) => {
        const watch = failed ? { ...NO_WATCH } : watchFor(match);
        const withWatch = (sessions || []).map(({ match: m, ...s }) => ({ ...s, watch: failed ? { ...NO_WATCH } : watchFor(m || s.id) }));
        const blocked = failed || seasonBlocked || BLOCKING.has(watch.state) || withWatch.some(s => BLOCKING.has(s.watch.state));
        const spoils = (x: { status: string; watch: Watch }) => ['finished', 'live'].includes(x.status) && BLOCKING.has(x.watch.state);
        const ladderBlocked = failed || spoils({ ...e, watch }) || withWatch.some(spoils);
        // 1.4.3 item 19: a team schedule's game no card holds (fromSchedule: `card` null; a card's game is the catalogue's)
        const listed = Boolean(match && match.card === null && match.fromSchedule === true);
        return { event: { ...e, ...recordOf(e, { catalog, gameRules, gameClosed, now, listed }), result: spoilerFree || blocked ? null : e.result,
            score: spoilerFree || blocked ? null : e.score, watch, sessions: withWatch }, ladderBlocked };
    });
    const hideLadder = !ladder || spoilerFree || failed || !guard || !guard.complete || out.some(o => o.ladderBlocked)
        || competition;
    const list = pick(out.map(o => o.event));
    let featured = list.findIndex(e => e.status === 'live');
    if (featured < 0) featured = list.findIndex(e => e.status === 'finished' && BLOCKING.has(e.watch.state));
    if (featured < 0) featured = list.findIndex(e => e.status === 'scheduled');
    if (featured < 0) { const f = list.map(e => e.status).lastIndexOf('finished'); featured = f; }
    // 504 (S5): a follow whose season is known with nothing live or ahead is in its off season (AFL now, F1 after the last
    // race): said, with next season's first game when known, rather than leading with the last game as if it were next
    const offSeason = seasonKnown && list.length > 0 && !list.some(e => e.status === 'live' || e.status === 'scheduled');
    return { follow, featured: featured >= 0 ? featured : null, ladder: hideLadder ? null : ladder, events: list,
        ...(offSeason ? { offSeason: true, nextSeasonStart: Number.isFinite(nextStart) ? nextStart : null } : {}) };
}

const GAME_ID_RE = /^espn:[a-z-]+\/[a-z0-9._-]+:\d{1,15}$/; // recordingRules' (#234: a C-R card id)

/**
 * #380 (1043, Codex round 1 high on Apple 1.4.2): a game still to come with no recording of its own says whether Record
 * can make its 'game' rule (`recordable`, as recordingRules.validate decides it) and the rule it already has (`gameRule`:
 * { id, waiting }), so the app never offers a Record that cannot save and shows a rule made from the banner. Nothing on
 * any other event. 1.4.3 item 19: a game the score collector's catalogue holds, or (`listed`) one the followed team's
 * ESPN schedule lists and no card holds, which the catalogue reaches only days before (the rule waits for it).
 */
function recordOf(e: Omit<BannerEvent, 'match' | 'sessions'>, { catalog, gameRules, gameClosed = null, now, listed = false }: {
    catalog?: CatalogRow | null; gameRules?: GameRules | null | undefined; gameClosed?: ((id: string) => unknown) | null; now: number; listed?: boolean;
}) {
    if (e.status !== 'scheduled' || e.recording || !(e.start > now)) return {};
    let known = false;
    try {
        known = GAME_ID_RE.test(e.id || '') && (listed || Boolean((catalog || sportDue.catalogRow)(e.id)))
            // fix check (medium): a cached team schedule can still list a game the collector says is off
            && !(gameClosed || recordingRules.gameClosed)(e.id);
    } catch { known = false; }
    if (!known) return { recordable: false };
    const rule = gameRules?.get?.(e.id) || null;
    return { recordable: known, ...(rule ? { gameRule: { id: rule.id, waiting: rule.waiting === true } } : {}) };
}

/**
 * The banners for a signed-in user at `now`. `events`/`ended` as sportFront.front takes them; `sources` (tests) replaces
 * any of defaultSources' reads. Never throws on a source failing: that part is left out (null, []).
 */
async function banners({ userId, now = Date.now(), events, ended = null, sources = null }: {
    userId: number; now?: number; events?: FrontArgs['events']; ended?: FrontArgs['ended']; sources?: Partial<BannerSources> | null;
}) {
    const src = { ...defaultSources({ userId, now, events, ended }), ...(sources || {}) };
    const prefs = src.follows();
    const spoilerFree = prefs.spoilerFree === true;
    const matches: Record<string, FollowMatch[]> = {};
    let front: Awaited<ReturnType<BannerSources['front']>> | null = null;
    try { front = await src.front(matches); } catch (err) { console.warn('[Sports] banners: front page:', (err as Error).message); }
    const follows = front?.follows || prefs.sports.flatMap(s => s.teams.map(name => ({ name, sport: s.sport, league: s.leagues[0] ?? null, logo: null })));
    const ctx = { cards: front?.games || [], matches: front ? matches : {}, now, src };
    const built = await Promise.all(follows.map(async (f) => {
        const sportLeagues = prefs.sports.find(s => s.sport === f.sport)?.leagues || (f.league ? [f.league] : []);
        const follow = { name: f.name, league: f.league ?? null, sport: f.sport ?? null, kind: kindOf(f.sport, f.league), logo: f.logo || null };
        let parts: Parts = { events: [], ladder: null };
        try {
            if (f.league === 'F1' || (f.sport === 'Motorsport' && sportLeagues.includes('F1') && !f.league)) parts = await f1Banner(follow, ctx);
            else if (sportLeagues.some(teamLeague)) parts = await teamBanner(follow, ctx, sportLeagues);
            else parts = await cardsBanner(follow, ctx, sportLeagues);
        } catch (err) { console.warn('[Sports] banners: a follow:', (err as Error).message); }
        return { follow, parts };
    }));
    // Codex sign-off round 9 (high): the recordings are read once every page and schedule has answered (a cold read can
    // wait seconds), and the spoiler rules are applied at once from that read, so a recording begun meanwhile counts
    let watches: WatchIndex | null | undefined, schedules: ScheduleRow[] = [];
    try { watches = watchIndex(await src.recordings()); schedules = await src.schedules(); } catch (err) {
        console.warn('[Sports] banners: recordings or schedules unreadable, results withheld:', (err as Error).message);
        watches = null;
    }
    let gameRules: GameRules | null | undefined = null;
    try { gameRules = await src.gameRules?.(); } catch (err) { console.warn('[Sports] banners: recording rules:', (err as Error).message); }
    const out = built.map(({ follow, parts }) => finish(follow, parts, { spoilerFree, watches, now, schedules, catalog: src.catalog, catalogNames: src.catalogNames, catalogWords: src.catalogWords, gameRules }));
    return { now, spoilerFree, scores: front?.scores || 'unavailable', banners: out };
}

/**
 * 1.4.3 item 19: game `gameId` as one of this account's followed teams' ESPN schedules lists it (the schedules its
 * banners read, through the same cache), for a 'game' rule on a game the catalogue does not hold yet:
 * { id, league, start, status, title ("Crystal Palace v Arsenal") }, or null when no followed team's schedule lists it.
 */
const SCHEDULE_DEADLINE_MS = 8000; // Codex round 2 on 1.4.3: the whole check, every followed team's schedule
const SCHEDULE_READS = 4; // cold schedule reads at once
const SCHEDULE_CLOCK_SLACK_MS = 20; // a read's timer against the wall clock: an empty answer this near the deadline was cut short

/**
 * Codex round 2 on 1.4.3 (medium): the check read each team's schedule in turn, each a cold read of up to seconds, so a
 * household following many teams waited tens of seconds. Now: every team's cached schedule first (no read), then the
 * rest at most SCHEDULE_READS at once, all within one deadline for the request. A read the deadline cut short leaves the
 * game unknown: an error with code SCHEDULE_PENDING (retryable: the reads carry on and fill the cache), never a null that
 * would refuse the rule.
 * #377: so does a read that failed (ESPN answered an error at once, a cached answer past its time standing in for it or
 * not) or came without the team's games ahead: only when
 * every schedule was read in full is a game no schedule lists "not listed" (null). A team no roster holds
 * (`undefined`) has no schedule to wait for.
 */
async function scheduleGame({ userId, gameId, now = Date.now(), sources = null, deadlineMs = SCHEDULE_DEADLINE_MS, reads = SCHEDULE_READS }: {
    userId: number | null | undefined; gameId: string; now?: number; sources?: Partial<BannerSources> | null; deadlineMs?: number; reads?: number;
}): Promise<{ id: string; league: string | null; start: number; status: EventStatus; title: string | null } | null> {
    if (userId === null || userId === undefined || !GAME_ID_RE.test(String(gameId || ''))) return null;
    const src = { ...defaultSources({ userId, now }), ...(sources || {}) };
    const prefs = src.follows();
    const teams: { leagues: string[]; name: string }[] = [];
    for (const s of prefs?.sports || []) {
        const leagues = [...new Set(s.leagues || [])].filter(teamLeague);
        if (leagues.length) for (const name of s.teams || []) teams.push({ leagues, name });
    }
    const found = (answer: ScheduleAnswer | null | undefined) => {
        const g = answer ? fromSchedule(answer, now, () => null).find(x => x.id === gameId) : null;
        return g ? { id: g.id, league: g.league, start: g.start, status: g.status, title: g.sides ? `${g.sides[0]!.name} v ${g.sides[1]!.name}` : null } : null;
    };
    const ask = async (team: { leagues: string[]; name: string }, opts: ReadOpts) => {
        try { return await src.schedule(team.leagues, team.name, opts); } catch (err) { console.warn('[Sports] banners: team schedule:', (err as Error).message); return null; }
    };
    // the cached schedules first: no read
    const cold: { leagues: string[]; name: string }[] = [];
    for (const team of teams) {
        const hit = found(await ask(team, { cachedOnly: true }));
        if (hit) return hit;
        cold.push(team);
    }
    if (!cold.length) return null;
    const until = Date.now() + deadlineMs;
    let answer: ReturnType<typeof found> = null, cut = false, unread = false, next = 0;
    let settle: (value?: unknown) => void;
    const done = new Promise(resolve => { settle = resolve; });
    let running = 0;
    const launch = () => {
        while (!answer && running < reads && next < cold.length) {
            const team = cold[next++]!;
            running++;
            ask(team, { waitMs: Math.max(0, until - Date.now()), markStale: true }).then((value) => {
                running--;
                if (answer) return;
                const hit = found(value);
                if (hit) { answer = hit; settle(); return; }
                // the wait ran out with the read still under way (its timer may fire a little before the wall clock
                // reaches the deadline: 1.6.1, a CI flake that answered "not listed")
                if (!value && Date.now() >= until - SCHEDULE_CLOCK_SLACK_MS) cut = true;
                if (value === null || value?.aheadKnown === false || value?.stale) unread = true;
                if (next < cold.length && Date.now() < until) launch();
                else if (!running) settle();
            });
        }
    };
    launch();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([done, new Promise<void>(resolve => { timer = setTimeout(() => { cut = true; resolve(); }, deadlineMs + 50); })]);
    clearTimeout(timer);
    if (answer) return answer;
    if (cut || unread || next < cold.length || running) {
        const err = new Error('the team schedules did not all answer');
        (err as Error & { code?: string }).code = 'SCHEDULE_PENDING';
        throw err;
    }
    return null;
}

/** Tests: forget the cached schedules. */
function reset() { schedules.reset(); }

/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { scheduleGame };
const scheduleGameExport = (...args: Parameters<typeof scheduleGame>) => stubs.scheduleGame(...args);
export {
    F1_LOGO, banners, scheduleGameExport as scheduleGame, finish, cardTarget, watchIndex, watchOf, airingOf, teamAliases, nflAliases,
    competitionUnwatched, F1_GUIDE_WORDS, fromSchedule, around, pick, reset, fetcher, WAIT_MS, scheduleOf,
    rosterId, teamLeague, leagueOfPath
};
