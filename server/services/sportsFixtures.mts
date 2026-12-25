/**
 * Sport fixtures (0161, C-I): ESPN's real kickoff/session times, kept in SQLite and refreshed in
 * the background, so sportsClassify.resolveLive's ESPN rule has ground truth to check the guide's
 * live/replay guesses against instead of only ever guessing itself.
 *
 * Mark follows NFL, AFL, AFLW, NBA, Formula 1, MLB and Cricket (Settings -> Sports). Of those,
 * ESPN's free scoreboard covers NFL, AFL, NBA, F1 and MLB directly (ESPN_LEAGUE_PATHS), plus
 * cricket's IPL and Big Bash by their own fixed league ids. International cricket (Tests, ODIs,
 * T20Is) has no fixed league id, so the score collector finds its series from ESPN's cricket
 * "scorepanel" and merges them under the canonical league 'Cricket'. AFLW has no ESPN feed at all and stays on the heuristics
 * (sportsClassify.mts LIVE_HOURS etc.) exactly as before this file existed.
 *
 * Only leagues that matter are fetched: those the follow list names (via
 * sportsClassify.canonicalLeague) or a marked sport category's own name suggests (via
 * sportsClassify.detectLeague) - never all seven, and never international cricket's series
 * discovery, unless 'Cricket' is actually being followed or a sport category is named for it.
 *
 * Refresh: every 30 minutes (armRefreshTimer) and after an EPG sync (scheduleRefresh, called from
 * syncService.js exactly where it already calls sportsEvents.scheduleRebuild), always through
 * setImmediate/async - never inline on a request, and never allowed to block one: a request only
 * ever reads the last good snapshot() from SQLite. A league's fetch failing keeps its last good
 * roster; its failure is logged once, not every 30 minutes. Each ESPN request has its own 10 s
 * timeout (services/sportsFixturesEspn.mts). `PIGTV_SPORT_FIXTURES=0` turns this off completely:
 * no fetch ever runs and snapshot() always returns nothing, so resolveLive's ESPN rule never
 * applies and every league is exactly on the heuristics, as before 0161.
 *
 * #272 (D-1): the score collector (sportsDashboard.mts) is the one fetcher and store of ESPN's scoreboards; the pass here
 * keeps each league's roster only, and snapshot() reads the collector's store.
 */
const { getDb } = sqlite;
import * as sportsClassify from './sportsClassify.mts';
import * as espn from './sportsFixturesEspn.mts';
import { CRICKET_GROUPS, OTHER_CRICKET, isCricket, MATCH_HOURS } from './sportCatalog.mts';
import * as requestPolicy from './espnRequestPolicy.mts';
import * as sportDemand from './sportDemand.mts';
import * as sqlite from '../db/sqlite.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as gameRuleLife from './gameRuleLife.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as sportFeeds from './sportFeeds.mts';
import * as sportIndividual from './sportIndividual.mts';
import * as textFold from './textFold.mts';
import * as officialGames from './officialGames.mts';
import * as sportsScoresEspn from './sportsScoresEspn.mts';
import type { Db } from '../db/types.mts';
import type { FixtureRecord, TeamFields } from './sportsFixturesEspn.mts';
import type { CollectorGame } from './sportsScoresEspn.mts';
import type { FeedAnswer } from './sportFeeds.mts';

type ParsedSide = NonNullable<ReturnType<typeof sportsClassify.parseSide>>;
type F1SessionName = { id: string; label: string };
/** What sportsClassify.resolveLive's fixture rule reads of one game or session. */
export interface Fixture {
    start: number; end: number | null; teamsAliases: ParsedSide[][] | null; session: F1SessionName | null; location: string[];
    /** When the game was seen to be over; `days`: a cricket match of several days (absent: format not known). */
    over?: number | null; days?: boolean;
    /** ESPN's ids of teamsAliases' teams. */
    teamIds?: (string | null)[];
    /** ESPN has not set its time (`start` is about when). */
    unset?: boolean;
}
export interface LeagueFixtures {
    fixtures: Fixture[]; teamsAliases: ParsedSide[][]; teamIds?: (string | null)[];
    coverage: { from: number; to: number; at: number | null };
}
/** A row of sport_fixture_status. */
interface StatusRow {
    league: string; last_attempt_at: number | null; last_success_at: number | null; last_error: string | null;
    last_error_at: number | null; fixture_count: number | null; covered_from: number | null; covered_to: number | null;
}
interface CoverageRow { covered_from: number; covered_to: number; observed_at: number; listed: string }
/** A scheduled game: a collector game without a state. */
export type ScheduleGame = Omit<CollectorGame, 'snapshot'>;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const REFRESH_EVERY_MS = 30 * 60 * 1000;
const TEAMS_MAX_AGE_MS = DAY_MS;

// canonical league (sportsClassify.LEAGUES) -> ESPN's URL path, or several whose fixtures are
// merged (UEFA). 'Cricket' (international) is handled separately (the score collector's discovery): it has
// no single fixed path. AFLW has no ESPN feed. 0185: every team league below answered with
// fixtures on 2 Oct 2026. Not here: UFC, IndyCar, NASCAR, golf and tennis (ESPN has them, but
// as events without two teams, which needs its own matching); MotoGP, Supercars and netball
// (no ESPN feed).
// #195 (D-41): national-team competitions. `tournaments` show in full in a group; the others (qualifiers, friendlies,
// nations leagues) only for the nations an account follows (sportGroups.mts).
const INTERNATIONAL_PATHS = {
    men: ['soccer/fifa.world', 'soccer/uefa.euro', 'soccer/afc.asian.cup', 'soccer/conmebol.america', 'soccer/caf.nations',
        'soccer/concacaf.gold', 'soccer/fifa.worldq.afc', 'soccer/fifa.worldq.uefa', 'soccer/fifa.worldq.conmebol',
        'soccer/fifa.worldq.concacaf', 'soccer/fifa.worldq.caf', 'soccer/fifa.worldq.ofc', 'soccer/uefa.euroq',
        'soccer/uefa.nations', 'soccer/concacaf.nations.league', 'soccer/fifa.friendly'],
    women: ['soccer/fifa.wwc', 'soccer/uefa.weuro', 'soccer/afc.w.asian.cup', 'soccer/uefa.w.nations', 'soccer/fifa.friendly.w'],
    tournaments: new Set(['soccer/fifa.world', 'soccer/uefa.euro', 'soccer/afc.asian.cup', 'soccer/conmebol.america',
        'soccer/caf.nations', 'soccer/concacaf.gold', 'soccer/fifa.wwc', 'soccer/uefa.weuro', 'soccer/afc.w.asian.cup'])
};
const ESPN_LEAGUE_PATHS: Record<string, string | string[]> = {
    NFL: 'football/nfl',
    AFL: 'australian-football/afl',
    NBA: 'basketball/nba',
    F1: 'racing/f1',
    MLB: 'baseball/mlb',
    IPL: 'cricket/8048',
    BBL: 'cricket/8044',
    // #195 (D-41): the curated cricket competitions with a fixed ESPN series (checked 1 Nov 2026).
    WBBL: 'cricket/21284',
    SA20: 'cricket/21275',
    'The Hundred': 'cricket/19601',
    'Sheffield Shield': 'cricket/8043',
    'One-Day Cup': 'cricket/8626',
    WNCL: 'cricket/8897',
    NHL: 'hockey/nhl',
    WNBA: 'basketball/wnba',
    NBL: 'basketball/nbl',
    NRL: 'rugby-league/3',
    'Super Rugby': 'rugby/242041',
    'Rugby World Cup': 'rugby/164205',
    'Rugby Championship': 'rugby/244293',
    'Six Nations': 'rugby/180659',
    'Premiership Rugby': 'rugby/267979',
    'Top 14': 'rugby/270559',
    'Champions Cup': 'rugby/271937',
    EPL: 'soccer/eng.1',
    Championship: 'soccer/eng.2',
    'FA Cup': 'soccer/eng.fa',
    'League Cup': 'soccer/eng.league_cup',
    'Champions League': 'soccer/uefa.champions',
    'Europa League': 'soccer/uefa.europa',
    'Conference League': 'soccer/uefa.europa.conf',
    'Scottish Premiership': 'soccer/sco.1',
    Eredivisie: 'soccer/ned.1',
    WSL: 'soccer/eng.w.1',
    'A-League Women': 'soccer/aus.w.1',
    // #195 (D-41): the International groups, every national-team competition ESPN lists (checked 1 Nov 2026), merged.
    Internationals: INTERNATIONAL_PATHS.men,
    "Women's Internationals": INTERNATIONAL_PATHS.women,
    'La Liga': 'soccer/esp.1',
    Bundesliga: 'soccer/ger.1',
    'Serie A': 'soccer/ita.1',
    'Ligue 1': 'soccer/fra.1',
    MLS: 'soccer/usa.1',
    'A-League': 'soccer/aus.1'
};

function enabled() {
    return process.env.PIGTV_SPORT_FIXTURES !== '0';
}

// ---- which leagues matter right now -------------------------------------------------------

/** The leagues followed on the Sport front page, by any account (#193, D-41). */
function followedLeagues(db: Db) {
    const out = new Set<string>();
    try { for (const l of sportPagePrefs.allLeagues(db)) out.add(l); } catch { /* none */ }
    return out;
}

/** Leagues a marked sport category's own name suggests (C-H, sportsClassify.detectLeague). */
function categoryLeagues(db: Db = getDb()) {
    const rows = db.prepare<[], { name: string }>(`
        SELECT DISTINCT c.name FROM sport_categories sc
        JOIN categories c ON c.source_id = sc.source_id AND c.category_id = sc.category_id
    `).all();
    const out = new Set<string>();
    for (const r of rows) {
        const l = sportsClassify.detectLeague(r.name);
        if (l) out.add(l);
    }
    return out;
}

/**
 * #458: the competitions a keyword rule's word was seen in, by a game or a listing: read while the rule is on. Stored: the
 * event list is built on a worker, and the first collector pass after a start prunes what nobody needs.
 */
function askFor(ruleId: number, leagues: (string | null | undefined)[]): void {
    const add = getDb().prepare('INSERT OR IGNORE INTO rule_leagues (rule_id, league) VALUES (?, ?)');
    const held = new Set(askedFor(ruleId));
    for (const league of new Set(leagues)) if (league && hasFixtures(league) && !held.has(league)) add.run(ruleId, league);
}
const askedFor = (ruleId: number, db: Db = getDb()): string[] => db.prepare<[number], { league: string }>('SELECT league FROM rule_leagues WHERE rule_id = ?').all(ruleId).map(r => r.league);

/**
 * 1.4.3 item 19 (Codex round 1, high): the leagues of enabled 'game' rules made from a team schedule (game_league):
 * a followed team's cup tie (an EPL follow's FA Cup game) is in a league nobody follows, and its rule waits for the
 * catalogue, so the collector must read that league. Only while the rule is not spent: Codex round 2 on 1.4.3 (medium),
 * by the rule's own start and expiry (gameRuleLife.gameRuleSpent: the catalogue's newer start once it holds the game).
 */
function ruleLeagues(db: Db, now = Date.now()) {
    const out = new Set<string>();
    try {
        // #458: "Record every game" goes by the fixtures, so its league is read though nobody follows it
        for (const { id, match } of db.prepare<[], { id: number; match: string }>(`SELECT id, match FROM recording_rules WHERE kind = 'sport' AND enabled = 1`).all()) {
            const league = sportsClassify.canonicalLeague(match) || sportsClassify.teamFollow(match)?.league;
            if (league) out.add(league);
            for (const l of askedFor(id, db)) out.add(l);
        }
        const rows = db.prepare<[], { game_id: string | null; game_league: string }>(`SELECT * FROM recording_rules WHERE kind = 'game' AND enabled = 1
            AND (game_league IS NOT NULL OR (postponed_at IS NOT NULL AND game_id LIKE 'espn:cricket/%'))`).all();
        if (!rows.length) return out;
        for (const r of rows) if (!gameRuleLife.gameRuleSpent(r, officialGames.game(r.game_id), now)) {
            // #377: a postponed international whose league is not known (its series is found, not fixed): any cricket group's
            for (const l of r.game_league ? [r.game_league] : CRICKET_GROUPS) out.add(l);
        }
    } catch { /* no rules table (yet) or no such columns: none */ }
    return out;
}

/** Whether a league has official fixtures to read at all: ESPN's (#533: other cricket's from its daily list), its own feed's, or a tour's events. */
const hasFixtures = (l: string | null | undefined): boolean => Boolean(l) && Boolean(ESPN_LEAGUE_PATHS[l!] || CRICKET_GROUPS.includes(l!) || l === OTHER_CRICKET || sportFeeds.has(l!) || sportIndividual.has(l!));

/**
 * The leagues to actually fetch: named by the follow list, a sport category or (`rules`, the default) a team-schedule
 * game rule, and ESPN-covered. The C-O dashboard's shelves pass `rules: false`: a rule's league is read, not followed.
 */
function neededLeagues(db: Db = getDb(), { rules = true, now = Date.now() }: { rules?: boolean; now?: number } = {}) {
    const wanted = new Set([...followedLeagues(db), ...categoryLeagues(db), ...(rules ? ruleLeagues(db, now) : [])]);
    const out = new Set<string>();
    for (const l of wanted) if (hasFixtures(l)) out.add(l);
    return out;
}

/**
 * #458: has the server been told which games of a league there are at a time? By the collector's window as last
 * answered, or for a competition without one (sportFeeds, sportIndividual, other cricket) its last answer: the window it
 * reaches, and for a feed up to its last game. By the time asked about, never by the league alone. The stored season says
 * which games there are, never that there is no other: an answer may leave one out. For Search; a recording rule never goes
 * by the guide alone.
 */
type Covers = (league: string | null | undefined, at: number) => boolean;
const REACH_MS = 72 * HOUR_MS;
function covered(db: Db = getDb()): Covers {
    const windows = new Map<string, [number, number]>(), held = new Map<string, number>();
    const answered = new Map(db.prepare<[], { league: string; read_at: number }>('SELECT league, read_at FROM sport_fixture_reads WHERE answered = 1').all().map(r => [r.league, r.read_at]));
    try {
        for (const r of db.prepare<[], CoverageRow & { league: string }>('SELECT league, covered_from, covered_to FROM sports_dashboard_coverage').all()) windows.set(r.league, [r.covered_from, r.covered_to]);
        for (const r of db.prepare<[], { league: string; last: number }>('SELECT league, MAX(start) AS last FROM sports_dashboard_catalog GROUP BY league').all()) held.set(r.league, r.last);
    } catch { /* the collector has stored nothing yet */ }
    return (league, at) => {
        if (!league) return false;
        const window = windows.get(league);
        if (window && at >= window[0] && at < window[1]) return true;
        if (ESPN_LEAGUE_PATHS[league] || CRICKET_GROUPS.includes(league) || !answered.has(league)) return false;
        return at < Math.max(answered.get(league)! + REACH_MS, sportFeeds.has(league) ? held.get(league) ?? 0 : 0);
    };
}

// ---- state (for "only log a failure once") ----------------------------------------------------

const failingLogged = new Set<string>(); // the leagues whose failure has been logged
let refreshTimer: NodeJS.Timeout | null = null;
let refreshing: Promise<void> | null = null; // a Promise while a refreshAll() is in flight, so two never overlap

function logFailure(league: string, detail: string) {
    if (failingLogged.has(league)) return;
    failingLogged.add(league);
    console.warn(`[SportFixtures] ${league}: fetch failing${detail ? ` - ${detail}` : ''}`);
}

// ---- storage --------------------------------------------------------------------------------

/** #196: a league's own feed (sportFeeds.mts), as read by the score collector, on the Status page's fixtures panel. */
function recordFeed(league: string, answer: FeedAnswer, now = Date.now(), db: Db = getDb()) {
    saveStatus(db, league, { last_attempt_at: now });
    if (answer.ok) saveStatus(db, league, { last_success_at: now, last_error: null, fixture_count: answer.games.length });
    else saveStatus(db, league, { last_error: answer.error || 'failed', last_error_at: now });
}

function saveStatus(db: Db, league: string, patch: Partial<StatusRow>) {
    const existing: Partial<StatusRow> = db.prepare<[string], StatusRow>('SELECT * FROM sport_fixture_status WHERE league = ?').get(league) || {};
    const row = { ...existing, ...patch };
    db.prepare(`
        INSERT INTO sport_fixture_status (league, last_attempt_at, last_success_at, last_error, last_error_at, fixture_count, covered_from, covered_to)
        VALUES (@league, @last_attempt_at, @last_success_at, @last_error, @last_error_at, @fixture_count, @covered_from, @covered_to)
        ON CONFLICT(league) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, last_success_at = excluded.last_success_at,
            last_error = excluded.last_error, last_error_at = excluded.last_error_at, fixture_count = excluded.fixture_count,
            covered_from = excluded.covered_from, covered_to = excluded.covered_to
    `).run({
        league,
        last_attempt_at: row.last_attempt_at ?? null,
        last_success_at: row.last_success_at ?? null,
        last_error: row.last_error ?? null,
        last_error_at: row.last_error_at ?? null,
        fixture_count: row.fixture_count ?? null,
        // A failure never touches these: the covered window only ever moves on a success (below).
        covered_from: row.covered_from ?? null,
        covered_to: row.covered_to ?? null
    });
}

function saveTeams(db: Db, league: string, teams: TeamFields[] | null | undefined, updatedAt = Date.now()) {
    if (!teams || !teams.length) return;
    db.prepare(`
        INSERT INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(league) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `).run(league, JSON.stringify(teams), updatedAt);
}

function loadTeams(db: Db, league: string): { teams: TeamFields[]; updatedAt: number } | null {
    const row = db.prepare<[string], { data: string; updated_at: number }>('SELECT data, updated_at FROM sport_fixture_teams WHERE league = ?').get(league);
    if (!row) return null;
    try { return { teams: JSON.parse(row.data), updatedAt: row.updated_at }; } catch { return null; }
}

/** The cached roster of a league ([{ id, displayName, shortDisplayName, name, location, abbreviation, logo }]), or []. */
function teamsOf(league: string, db: Db = getDb()): TeamFields[] {
    return loadTeams(db, league)?.teams || [];
}

/**
 * #430 (1.19.0): ESPN's AFL roster lists a second "Sydney Swans" (abbreviation GCFC, the Gold Coast badge, #281), which
 * the search showed as its own row with the Gold Coast logo. When entries of one roster share a name under different ids,
 * one whose abbreviation does not fit the name (sportFeeds.abbreviationFits) is dropped, as long as one that fits is left;
 * with no abbreviation to judge by, both stay (two clubs of one name, e.g. two Sydney FCs, are two teams). Codex R1 on
 * 1.19.0: every reader that takes a club's badge or name from a roster goes through this (search, follows, follow tiles).
 */
function soundTeams<T extends Partial<TeamFields> = TeamFields>(roster: readonly T[] | null | undefined): T[] {
    const { personKey } = textFold;
    const { abbreviationFits } = sportFeeds;
    const list = (Array.isArray(roster) ? roster as T[] : []).filter(t => t && typeof t === 'object');
    const byName = new Map<string, T[]>();
    for (const t of list) {
        const key = typeof t.displayName === 'string' ? personKey(t.displayName) : '';
        if (key) byName.set(key, [...(byName.get(key) || []), t]);
    }
    const misfits = new Set<T>();
    for (const [, same] of byName) {
        if (new Set(same.map(t => String(t.id ?? ''))).size < 2) continue;
        const fits = same.filter(t => abbreviationFits(t.abbreviation, t.displayName));
        if (!fits.length) continue;
        for (const t of same) if (t.abbreviation && !fits.includes(t)) misfits.add(t);
    }
    return list.filter(t => !misfits.has(t));
}

/**
 * Codex R2 on 1.19.0: the (ESPN id, name) pairs soundTeams leaves out of `roster`, as a test `(id, name) -> boolean`.
 * A game side or catalogue entry with that id under that name or short name (ESPN's GCFC "Sydney Swans", "Swans") takes no
 * badge from anywhere; the same id under its own name (Gold Coast Suns) is untouched.
 */
function misnamed(roster: readonly Partial<TeamFields>[] | null | undefined) {
    const { personKey } = textFold;
    const kept = new Set(soundTeams(roster));
    const keys = new Set<string>();
    for (const t of Array.isArray(roster) ? roster : []) {
        if (!t || typeof t !== 'object' || kept.has(t) || t.id === undefined || t.id === null) continue;
        // Codex R2 fix check: its short name too (the old migration matched names by either; ESPN sides use both)
        for (const n of [t.displayName, t.shortDisplayName]) if (typeof n === 'string' && personKey(n)) keys.add(`${t.id}\n${personKey(n)}`);
    }
    return (id: unknown, name: unknown) => keys.size > 0 && id !== undefined && id !== null && typeof name === 'string'
        && keys.has(`${id}\n${personKey(name)}`);
}
/**
 * 0185: a league's roster for the Sports tab's team list: the cached one, else read from ESPN
 * now and kept. [] for a league with no ESPN feed or no teams (F1, cricket), or when ESPN does
 * not answer. Only an admin's request for the list calls this; nothing on the playback path does.
 */
async function rosterFor(league: string, { db = getDb() }: { db?: Db } = {}): Promise<TeamFields[]> {
    const cached = teamsOf(league, db);
    if (cached.length || !enabled()) return cached;
    const teams: TeamFields[] = [];
    for (const path of ([] as string[]).concat(ESPN_LEAGUE_PATHS[league] || [])) {
        const r = await espn.fetchTeams(path);
        if (r.ok) teams.push(...r.teams!);
    }
    if (teams.length) saveTeams(db, league, teams);
    return teams;
}

// ---- refreshing one league's roster --------------------------------------------------------------------

/** #684: how long a much shorter list has to be all ESPN gives before it is taken for the league's (a day's bad answers, not a new season's). */
const SHORT_ROSTER_MS = 7 * DAY_MS;
const shortSince = new Map<string, number>(); // league -> when its list was first answered much shorter than the one held
/** #684: whether `teams` has lost more than half the clubs held, and not for SHORT_ROSTER_MS yet. A promotion and relegation changes a few. */
function lostHalf(league: string, held: TeamFields[], teams: TeamFields[], now: number): boolean {
    const ids = new Set(teams.map(t => String(t?.id)));
    if (held.filter(t => ids.has(String(t?.id))).length * 2 >= held.length) { shortSince.delete(league); return false; }
    if (!shortSince.has(league)) {
        shortSince.set(league, now);
        console.warn(`[SportFixtures] ${league}: ESPN lists ${teams.length} clubs, more than half of the ${held.length} held are gone; those are kept, and it is asked again`);
    }
    return now - shortSince.get(league)! < SHORT_ROSTER_MS;
}

/**
 * A league's roster from ESPN's /teams, read again once a day (#213/#223: at once when an older build saved it without
 * team ids); when /teams gives none (a cricket path 404s there), the teams its scoreboards name, #272 (D-1): those
 * of the collector's last whole window (sports_dashboard_coverage).
 */
async function refreshRoster(league: string, { now = Date.now(), db = getDb() }: { now?: number; db?: Db } = {}) {
    const paths = ([] as string[]).concat(ESPN_LEAGUE_PATHS[league] || []);
    const cachedTeams = loadTeams(db, league);
    const olderBuild = cachedTeams && !cachedTeams.teams.some(t => t?.id);
    if (cachedTeams && !olderBuild && now - cachedTeams.updatedAt < TEAMS_MAX_AGE_MS) return;
    const rosters: TeamFields[] = [];
    let missing = false;
    for (const path of paths) {
        const teamsResult = await espn.fetchTeams(path);
        if (teamsResult.ok) rosters.push(...teamsResult.teams!);
        else if (teamsResult.error !== 'HTTP 404') missing = true; // (a 404 is an answer: ESPN has no such list)
    }
    if (rosters.length) {
        // #592: a league of several lists (Internationals) whose lists did not all answer keeps the teams it had, and is asked again on the next pass
        const ids = new Set(rosters.map(t => String(t?.id)));
        if (missing) saveTeams(db, league, [...rosters, ...(olderBuild ? [] : cachedTeams?.teams ?? []).filter(t => !ids.has(String(t?.id)))], cachedTeams?.updatedAt ?? 0);
        else if (olderBuild || !cachedTeams || !lostHalf(league, cachedTeams.teams, rosters, now)) saveTeams(db, league, rosters);
        return;
    }
    const named = windowTeams(db, league);
    if (isCricket(league) || CRICKET_GROUPS.includes(league) || !cachedTeams?.teams?.length || olderBuild) {
        saveTeams(db, league, named); // cricket paths: no /teams endpoint, so the teams of the series on are the roster
        return;
    }
    // 504 (S1): /teams did not answer (ESPN's shared cooldown, a timeout) for a league that has one. The teams a window
    // names are only those playing in it (an NFL week leaves its byes out: 28 of 32, Arizona missing, so its banner lost
    // its schedule), so they never replace the stored roster: any team they add is merged in, and the roster is not
    // renewed, so /teams is asked again on the next pass rather than a day later.
    const keyOf = (t: TeamFields | null | undefined) => String(t?.id ?? t?.displayName ?? '');
    const byKey = new Map(cachedTeams.teams.map(t => [keyOf(t), t]));
    let added = 0;
    for (const t of named) {
        if (keyOf(t) && !byKey.has(keyOf(t))) { byKey.set(keyOf(t), t); added++; }
    }
    if (added) saveTeams(db, league, [...byKey.values()], cachedTeams.updatedAt);
}

/** #272 (D-1): the teams the collector's last whole window of a league names, or []. */
function windowTeams(db: Db, league: string): TeamFields[] {
    try { return JSON.parse(db.prepare<[string], { teams: string | null }>('SELECT teams FROM sports_dashboard_coverage WHERE league = ?').get(league)?.teams || '[]') || []; }
    catch { return []; }
}

// ESPN's shared cooldown (the score collector's too) defers the rest of a pass without marking those leagues
// as failed. Retry once the cooldown ends rather than leaving them stale for another 30 minutes.
let cooldownRetryTimer: NodeJS.Timeout | null = null;
function scheduleCooldownRetry() {
    if (!enabled() || !requestPolicy.blocked() || cooldownRetryTimer) return;
    const wait = Math.max(1000, requestPolicy.retryAt()! - Date.now() + 1000);
    cooldownRetryTimer = setTimeout(() => { cooldownRetryTimer = null; scheduleRefresh(); }, wait);
    cooldownRetryTimer.unref?.();
}

/**
 * Refresh every league that currently matters. Never throws; never runs two at once. #272 (D-1): the score collector is
 * the one fetcher of ESPN's scoreboards (and so of what the classifier reads, snapshot()); this pass only keeps each team
 * league's /teams roster (once a day).
 */
async function refreshAll(now = Date.now()) {
    if (!enabled()) return;
    if (refreshing) return refreshing;
    refreshing = (async () => {
        const db = getDb();
        const leagues = neededLeagues(db);
        for (const league of leagues) {
            if (requestPolicy.blocked()) break;
            if (sportFeeds.has(league)) continue; // #196: its own feed, read by the score collector
            try {
                // International cricket's teams change with the series on: kept from every window
                if (CRICKET_GROUPS.includes(league)) saveTeams(db, league, windowTeams(db, league));
                else if (ESPN_LEAGUE_PATHS[league]) await refreshRoster(league, { now, db });
            } catch (err) {
                logFailure(league, (err as Error).message);
                try { saveStatus(db, league, { last_error: (err as Error).message, last_error_at: now }); } catch { /* best-effort */ }
            }
        }
    })();
    try {
        await refreshing;
        if (requestPolicy.blocked()) scheduleCooldownRetry();
        else if (cooldownRetryTimer) { clearTimeout(cooldownRetryTimer); cooldownRetryTimer = null; }
    } finally {
        refreshing = null;
    }
}

/** Kick off a refresh in the background (never awaited by a caller on the request path). */
function scheduleRefresh() {
    if (!enabled()) return;
    setImmediate(() => { refreshAll().catch(err => console.warn('[SportFixtures] Refresh failed:', err.message)); });
}

// #272 (C-5): the 30-minute pass (and the one at start) runs only while someone asked for sport in the last 5 minutes,
// a recording runs, or a sport recording rule is on (it schedules future games from these fixtures); otherwise it is
// skipped, and the next ask runs it. The pass after an EPG sync and the cooldown retry are not this loop's.
const refreshLoop = sportDemand.createLoop('fixtures', 'The sport fixture refresh');
refreshLoop.onWake(() => scheduleRefresh());
/** One scheduled pass of the timer. -> whether it ran. */
function refreshPass(now = Date.now()) {
    if (!refreshLoop.gate(now)) return false;
    scheduleRefresh();
    return true;
}

function armRefreshTimer() {
    refreshTimer = setTimeout(() => { refreshPass(); armRefreshTimer(); }, REFRESH_EVERY_MS);
    if (refreshTimer.unref) refreshTimer.unref();
}

/** Start the 30-minute background refresh (called once, at server start). */
function startBackgroundRefresh() {
    if (refreshTimer) return;
    if (!enabled()) { console.log('[SportFixtures] Off (PIGTV_SPORT_FIXTURES=0)'); return; }
    refreshPass();
    armRefreshTimer();
}

function stopBackgroundRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    if (cooldownRetryTimer) clearTimeout(cooldownRetryTimer);
    cooldownRetryTimer = null;
}

// ---- turning stored rows into what sportsClassify.resolveLive needs --------------------------

// #23: codes guides use that ESPN's abbreviation is not (Fox Cricket: "RSA v AUS"; ESPN: SA).
const EXTRA_ABBREVIATIONS = new Map<string, string[]>([['south africa', ['RSA']], ['new zealand', ['NZL']], ['sri lanka', ['SRI']]]);
// #338: national cricket sides' nicknames that guides use and ESPN's aliases lack (Sky Sport NZ: "Blackcaps v India").
// Cricket only: New Zealand's football or rugby side is not the Blackcaps. Keyed by ESPN's display name.
const CRICKET_NICKNAMES = new Map<string, string[]>([
    ['new zealand', ['Blackcaps', 'Black Caps']], ['south africa', ['Proteas']], ['west indies', ['Windies']],
    ['new zealand women', ['White Ferns']], ['south africa women', ['Proteas Women']], ['west indies women', ['Windies Women']]
]);

/** A national cricket side's nicknames by ESPN's display name, [] for none. */
function cricketNicknames(displayName: string): string[] { return CRICKET_NICKNAMES.get(sportsClassify.normText(displayName)) || []; }

/** parseSide of every non-empty, deduplicated name field a fixture's team carries -> [side, ...], or null. */
function teamAliasSides(team: Partial<TeamFields> | null | undefined, league: string) {
    if (!team) return null;
    return nameSides([team.displayName, team.shortDisplayName, team.name, team.location, team.abbreviation], team.displayName, league);
}
/** parseSide of each non-empty, deduplicated name, plus a guide's code for a nation (EXTRA_ABBREVIATIONS) -> [side, ...] | null. */
function nameSides(names: unknown[], displayName: unknown, league: string): ParsedSide[] | null {
    const seen = new Set<string>();
    const sides: ParsedSide[] = [];
    const display = sportsClassify.normText(displayName);
    const extra = [...(EXTRA_ABBREVIATIONS.get(display) || []), ...((isCricket(league) && CRICKET_NICKNAMES.get(display)) || [])];
    for (const raw of [...names, ...extra]) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const key = sportsClassify.normText(raw);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const side = sportsClassify.parseSide(raw);
        if (side) sides.push(side);
    }
    return sides.length ? sides : null;
}

const F1_SESSIONS: Record<string, F1SessionName> = {
    FP1: { id: 'practice 1', label: 'Practice 1' }, FP2: { id: 'practice 2', label: 'Practice 2' },
    FP3: { id: 'practice 3', label: 'Practice 3' }, PRACTICE: { id: 'practice', label: 'Practice' },
    Q: { id: 'qualifying', label: 'Qualifying' }, QUAL: { id: 'qualifying', label: 'Qualifying' },
    SQ: { id: 'sprint qualifying', label: 'Sprint Qualifying' }, SS: { id: 'sprint qualifying', label: 'Sprint Qualifying' },
    SPRINT: { id: 'sprint', label: 'Sprint' }, R: { id: 'race', label: 'Race' }, RACE: { id: 'race', label: 'Race' }
};
/** The { id, label } an ESPN F1 competition's `type.abbreviation` (FP1, Qual, Sprint, R, ...) names, or null. */
function f1Session(abbr: unknown): F1SessionName | null {
    if (!abbr) return null;
    return F1_SESSIONS[String(abbr).toUpperCase().replace(/\s+/g, '')] || null;
}

/** One stored ESPN record -> what resolveLive's fixtureVerdict needs, or null if it names neither teams nor a session. */
function toFixture(rec: FixtureRecord, league: string): Fixture | null {
    if (rec.teams && rec.teams.length === 2) {
        const a = teamAliasSides(rec.teams[0], league);
        const b = teamAliasSides(rec.teams[1], league);
        if (!a || !b) return null;
        return { start: rec.start, end: rec.end || null, teamsAliases: [a, b], session: null, location: [] };
    }
    const session = f1Session(rec.sessionAbbr);
    if (!session) return null;
    // The Grand Prix's location, reusing sportsClassify's own title parser on the event name
    // ("Qatar Airways Azerbaijan Grand Prix" -> location ["azerbaijan"]) rather than writing a
    // second, separate location parser that could disagree with the guide's own.
    const location = rec.eventName ? sportsClassify.parseTitle(rec.eventName).location : [];
    return { start: rec.start, end: rec.end || null, teamsAliases: null, session, location };
}

/**
 * One league from sport_fixtures, as snapshot() gives it, or null when not covered. Nothing writes that table any more: an
 * older build's fixture refresh did (all of them before 0552, then only with its score collector switched off), and its
 * rows answer for a league the collector has not wholly answered yet.
 */
function storedLeague(db: Db, league: string): LeagueFixtures | null {
    if (!ESPN_LEAGUE_PATHS[league] && !CRICKET_GROUPS.includes(league)) return null;
    const status = db.prepare<[string], StatusRow>('SELECT covered_from, covered_to, last_success_at FROM sport_fixture_status WHERE league = ?').get(league);
    if (!status || !Number.isFinite(status.covered_from) || !Number.isFinite(status.covered_to)) return null;
    const rows = db.prepare<[string], { data: string }>('SELECT data FROM sport_fixtures WHERE league = ?').all(league);
    const fixtures: Fixture[] = [];
    for (const row of rows) {
        let rec;
        try { rec = JSON.parse(row.data); } catch { continue; }
        const fixture = toFixture(rec, league);
        if (fixture) fixtures.push(fixture);
    }
    const cachedTeams = loadTeams(db, league);
    const teamsAliases = (cachedTeams?.teams || []).map(t => teamAliasSides(t, league)).filter(Boolean) as ParsedSide[][];
    return { fixtures, teamsAliases, coverage: { from: status.covered_from!, to: status.covered_to!, at: status.last_success_at } };
}

/**
 * #272 (D-1): one of the collector's cards -> what fixtureVerdict reads, exactly as toFixture made it from the fixture
 * refresh's record of the same competition: both teams' names (the card's aliases and the town it keeps aside), ESPN's
 * own end (`fixture.end`; a card stored before 0550 has only its own), an F1 session by its label, the place from the
 * event's name. Null when it names neither two teams nor an F1 session.
 */
function cardFixture(card: ScheduleGame, over: number | null = null): Fixture | null {
    const facts: Partial<NonNullable<ScheduleGame['fixture']>> = card.fixture || {};
    const end = facts.end !== undefined ? facts.end : (card.end ?? null);
    if (Array.isArray(card.competitors) && card.competitors.length === 2) {
        const teams = card.competitors.map((c, i) => nameSides([c.name, ...(c.aliases || []), facts.locations?.[i]], c.name, card.league));
        if (!teams[0] || !teams[1]) return null;
        return { start: card.start, end, over, teamsAliases: teams as ParsedSide[][], session: null, location: [], teamIds: card.competitors.map(c => c.id ?? null),
            ...(card.format ? { days: ['test', 'first-class'].includes(card.format), hours: MATCH_HOURS[card.format] } : {}) };
    }
    const session = card.league === 'F1' ? Object.values(F1_SESSIONS).find(x => x.label === card.session) || null : null;
    if (!session) return null;
    const name = facts.event || card.title;
    return { start: card.start, end, over, teamsAliases: null, session, location: name ? sportsClassify.parseTitle(name).location : [] };
}

/**
 * The cards an answer listed, each with when its game was over: the time the collector saw it finish, or, for a game first
 * seen already final (no finish time is known), the first time it was seen so. Null while its latest state is not final,
 * and until a later answer says the same (OVER_CONFIRMED_MS): one wrong "finished" must not hide a game being played.
 */
const OVER_CONFIRMED_MS = 5 * 60 * 1000; // the next answer after the one that ended it: a minute or so while others play, else 15
const CARDS_SQL = `SELECT c.data, c.observed_at AS seen, COALESCE(c.finished_at, (
        SELECT CASE WHEN json_extract(h.data, '$.state') = 'finished' THEN (SELECT MIN(f.observed_at) FROM sports_score_history f
            WHERE f.game_id = c.id AND json_extract(f.data, '$.state') = 'finished') END
        FROM sports_score_history h WHERE h.game_id = c.id ORDER BY h.observed_at DESC LIMIT 1)) AS over
    FROM sports_dashboard_catalog c WHERE c.id IN (SELECT value FROM json_each(?)) ORDER BY c.start, c.id`;
interface CardRow { data: string; seen: number; over: number | null }
const overAt = (r: CardRow): number | null => (r.over !== null && r.seen - r.over >= OVER_CONFIRMED_MS ? r.over : null);

/** Has the collector seen this game finish, as the classifier takes it: in two answers, and not within half an hour of its start? */
function seenOver(gameId: string, db: Db = getDb()): boolean {
    const row = db.prepare<[string], CardRow>(CARDS_SQL).get(JSON.stringify([gameId])), over = row ? overAt(row) : null;
    return over !== null && over > JSON.parse(row!.data).start + sportsClassify.ESPN_GRACE_MS;
}

/**
 * The pure snapshot resolveLive(airings, fixturesByLeague, now) takes: Map<league, { fixtures,
 * teamsAliases, coverage: { from, to, at } }>. `coverage` is the LAST SUCCESSFUL fetch's own
 * window and when it happened (sport_fixture_status.covered_from/to/last_success_at) - it is what
 * lets fixtureVerdict tell "ESPN checked this moment and found nothing" from "ESPN has not
 * checked this moment" (0162: a league that has never succeeded, or whose covered window does not
 * reach this airing, is simply not something the ESPN rule can answer for - it is omitted here,
 * so resolveLive falls straight through to the heuristics for it). A league IS included with an
 * empty `fixtures` list as long as it has a coverage window: "no games right now" is itself an
 * answer ESPN gave, not an absence of one.
 *
 * Only `leagues` (sportsEvents.mts passes the ones its build actually saw) are read, so a build
 * never pays for a league nobody is watching. Synchronous SQLite reads only - never touches the
 * network, never blocks on one - so it is safe to call on every build.
 *
 * #272 (D-1): it reads the score collector's store: for each league whose window the collector has wholly answered
 * (sports_dashboard_coverage), the cards those answers listed, its span and its oldest answer's time; the roster as
 * before. A league with no such window yet (the first minutes after an upgrade) reads what an older build's fixture
 * refresh last stored, if anything (storedLeague): that store's own window and age bound it as they always did.
 *
 * #458 (Codex on 4.4.0, round 4): when a game is, is the official games' word (officialGames), not the card's: one the
 * season gave another date is at that date here, listed by the collector or not, so its new listing is not called a replay. `moves` (#532): as if these games were at those starts.
 */
function snapshot(leagues: Set<string> | null | undefined, moves: officialGames.Moves = []): Map<string, LeagueFixtures> {
    if (!enabled() || !leagues || !leagues.size) return new Map();
    const db = getDb();
    const out = new Map<string, LeagueFixtures>();
    let coverage: { get: (league: string) => CoverageRow | undefined }, cards: { all: (listed: string) => CardRow[] } | null, dated: { get: (id: string) => { start: number } | undefined } | null = null;
    try {
        coverage = db.prepare<[string], CoverageRow>('SELECT covered_from, covered_to, observed_at, listed FROM sports_dashboard_coverage WHERE league = ?');
        cards = db.prepare<[string], CardRow>(CARDS_SQL);
        dated = db.prepare<[string], { start: number }>('SELECT start FROM sports_dashboard_catalog WHERE id = ?');
    } catch { coverage = { get: () => null as unknown as undefined }; cards = null; } // the collector has not stored anything yet
    for (const league of leagues) {
        if (!ESPN_LEAGUE_PATHS[league] && !CRICKET_GROUPS.includes(league)) continue;
        const row = coverage.get(league);
        if (!row) {
            const stored = storedLeague(db, league);
            if (stored) out.set(league, stored);
            continue;
        }
        const fixtures: Fixture[] = [];
        const unset = officialGames.unsettled(db, row.listed); // #528
        for (const [id] of moves) unset.delete(id);
        const add = (card: ScheduleGame, over: number | null = null): void => { const fixture = cardFixture(card, over); if (fixture) fixtures.push(unset.has(card.id) ? { ...fixture, unset: true } : fixture); };
        const official = new Map(officialGames.settledGames(db, league, row.covered_from, row.covered_to, row.listed, moves).map(g => [g.id, g]));
        for (const r of cards!.all(row.listed)) {
            let card;
            try { card = JSON.parse(r.data); } catch { continue; }
            const now = official.get(card.id);
            official.delete(card.id);
            add(now && Math.abs(now.start - card.start) > 60e3 ? { ...card, start: now.start, end: now.end, fixture: { ...card.fixture, end: now.end } } : card, overAt(r));
        }
        for (const g of official.values()) { // one the collector's answer had at this very time and has no more is gone
            const card = dated!.get(g.id);
            if (!card || Math.abs(card.start - g.start) > 60e3) add(g as unknown as ScheduleGame);
        }
        const teams = (loadTeams(db, league)?.teams || []).map(t => ({ id: t.id ?? null, aliases: teamAliasSides(t, league) })).filter(t => t.aliases);
        out.set(league, { fixtures, teamsAliases: teams.map(t => t.aliases!), teamIds: teams.map(t => t.id), coverage: { from: row.covered_from, to: row.covered_to, at: row.observed_at } });
    }
    return out;
}

/**
 * #282: the games of `leagues` an older build's fixture refresh left in sport_fixtures (nothing writes it now) as the
 * collector's catalogue games, for a recording's sides when the catalogue lacks them (recordingRows.withTeams): the collector's
 * own id (`espn:<path>:<id>`, what recording rules and clients hold), both teams with their ESPN id, name, aliases and
 * badge, ESPN's start and end (not a cricket match's: an envelope, as the collector), an F1 session by its label and the
 * Grand Prix's name. No state: a schedule has none. Left out: a row without its path in a league of several (stored
 * before #282), a team without an ESPN id, an F1 competition that is not a known session.
 */
function scheduleGames(db: Db, leagues: Iterable<string>) {
    let rows: { league: string; data: string }[] = [];
    try {
        rows = db.prepare<[string], { league: string; data: string }>('SELECT league, data FROM sport_fixtures WHERE league IN (SELECT value FROM json_each(?)) ORDER BY start, fixture_id')
            .all(JSON.stringify([...leagues]));
    } catch { return []; } // no table yet
    const { teamAliases } = sportsScoresEspn;
    const out: ScheduleGame[] = [], seen = new Set<string>();
    for (const row of rows) {
        let rec;
        try { rec = JSON.parse(row.data); } catch { continue; }
        const paths = ([] as string[]).concat(ESPN_LEAGUE_PATHS[row.league] || []);
        const source = typeof rec?.source === 'string' ? rec.source : paths.length === 1 ? paths[0]! : null;
        if (!source || !/^[a-z-]+\/[a-z0-9._-]+$/i.test(source) || !/^[A-Za-z0-9_-]{1,80}$/.test(String(rec.id ?? ''))
            || !Number.isFinite(rec.start)) continue;
        const id = `espn:${source}:${rec.id}`;
        if (seen.has(id)) continue;
        const end = !isCricket(row.league) && Number.isFinite(rec.end) ? rec.end : null;
        if (row.league === 'F1') {
            const session = f1Session(rec.sessionAbbr)?.label;
            if (!session) continue;
            seen.add(id);
            out.push({ id, league: 'F1', start: rec.start, end, title: typeof rec.eventName === 'string' ? rec.eventName : 'Formula 1',
                competitors: [], session, circuit: null, format: null });
            continue;
        }
        if (!Array.isArray(rec.teams) || rec.teams.length !== 2 || !(rec.teams as TeamFields[]).every(t => /^\d{1,12}$/.test(String(t?.id ?? '')))) continue;
        const competitors = (rec.teams as TeamFields[]).map(t => ({ id: String(t.id), name: t.displayName || t.name || '', aliases: teamAliases(t), logo: t.logo || null,
            ...(typeof t.abbreviation === 'string' && t.abbreviation.trim() ? { abbreviation: t.abbreviation.trim().slice(0, 12) } : {}),
            ...(typeof t.shortDisplayName === 'string' && t.shortDisplayName.trim() ? { shortName: t.shortDisplayName.trim().slice(0, 40) } : {}),
            // #421 (1.19.0, Codex R1): ESPN's team colours, as the collector's cards (sportsFixturesEspn.teamFields keeps them)
            ...(espn.hexColor(t.color) ? { color: espn.hexColor(t.color)! } : {}),
            ...(espn.hexColor(t.alternateColor) ? { alternateColor: espn.hexColor(t.alternateColor)! } : {}) }));
        if (competitors.some(c => !c.name) || competitors[0]!.id === competitors[1]!.id) continue;
        seen.add(id);
        out.push({ id, league: row.league, start: rec.start, end, title: competitors.map(c => c.name).join(' v '), competitors,
            session: null, circuit: null, format: null });
    }
    return out;
}

// ---- the Status page's "Sport fixtures" panel -------------------------------------------------

/** Per league: last successful fetch, fixture count, last error - never a URL. */
function statusSummary() {
    if (!enabled()) return { enabled: false, leagues: [] };
    try {
        const db: Db = getDb();
        const rows = db.prepare<[], StatusRow>('SELECT * FROM sport_fixture_status ORDER BY league').all();
        // #272 (D-1): a team league's or cricket group's last fetch is the collector's last whole window
        let windows: { league: string; observed_at: number; listed: string }[] = [];
        try { windows = db.prepare<[], { league: string; observed_at: number; listed: string }>('SELECT league, observed_at, listed FROM sports_dashboard_coverage').all(); } catch { /* none yet */ }
        for (const w of windows) {
            let row = rows.find(r => r.league === w.league);
            if (!row) rows.push(row = { league: w.league } as StatusRow);
            if (!(row.last_success_at! > w.observed_at)) {
                row.last_success_at = w.observed_at;
                try { row.fixture_count = JSON.parse(w.listed).length; } catch { /* keep */ }
                if (!(row.last_error_at! > w.observed_at)) row.last_error = null;
            }
        }
        rows.sort((a, b) => a.league.localeCompare(b.league));
        return {
            enabled: true,
            leagues: rows.map(r => ({
                league: r.league,
                lastSuccessAt: r.last_success_at || null,
                lastAttemptAt: r.last_attempt_at || null,
                fixtureCount: r.fixture_count ?? null,
                lastError: r.last_error || null,
                lastErrorAt: r.last_error_at || null
            }))
        };
    } catch (err) {
        return { enabled: true, leagues: [], error: (err as Error).message };
    }
}

function reset() {
    failingLogged.clear();
}

/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { enabled, teamsOf, rosterFor };
const enabledExport = (...args: Parameters<typeof enabled>) => stubs.enabled(...args);
const teamsOfExport = (...args: Parameters<typeof teamsOf>) => stubs.teamsOf(...args);
const rosterForExport = (...args: Parameters<typeof rosterFor>) => stubs.rosterFor(...args);
export {
    cricketNicknames,
    enabledExport as enabled, neededLeagues, askFor, askedFor, hasFixtures, covered, categoryLeagues, refreshAll, scheduleRefresh,
    refreshPass, startBackgroundRefresh, stopBackgroundRefresh, snapshot, statusSummary, reset, ESPN_LEAGUE_PATHS,
    INTERNATIONAL_PATHS, teamsOfExport as teamsOf, soundTeams, misnamed, rosterForExport as rosterFor, recordFeed, refreshRoster, scheduleGames, seenOver,
    toFixture, cardFixture, teamAliasSides, f1Session
};
