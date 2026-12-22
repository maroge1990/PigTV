/**
 * Sport fixtures (0161, C-I): ESPN's real kickoff/session times, kept in SQLite and refreshed in
 * the background, so sportsClassify.resolveLive's ESPN rule has ground truth to check the guide's
 * live/replay guesses against instead of only ever guessing itself.
 *
 * Mark follows NFL, AFL, AFLW, NBA, Formula 1, MLB and Cricket (Settings -> Sports). Of those,
 * ESPN's free scoreboard covers NFL, AFL, NBA, F1 and MLB directly (ESPN_LEAGUE_PATHS), plus
 * cricket's IPL and Big Bash by their own fixed league ids. International cricket (Tests, ODIs,
 * T20Is) has no fixed league id, so its series are found each refresh from ESPN's cricket
 * "scorepanel" (services/sportsFixturesEspn.mts discoverCricketSeries) and merged under the
 * canonical league 'Cricket'. AFLW has no ESPN feed at all and stays on the heuristics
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
 * rows untouched; failures are logged only when a league's ok/not-ok state actually changes, so a
 * flaky evening does not spam the log every 30 minutes. Each ESPN request has its own 10 s
 * timeout (services/sportsFixturesEspn.mts). `PIGTV_SPORT_FIXTURES=0` turns this off completely:
 * no fetch ever runs and snapshot() always returns nothing, so resolveLive's ESPN rule never
 * applies and every league is exactly on the heuristics, as before 0161.
 *
 * #297 (item 2): with the score collector off (PIGTV_SPORTS_DASHBOARD=0) this is the schedule read, kept by design: the
 * same ESPN scoreboard URLs the collector polls, but once per day of the window every 30 minutes, and only what a
 * schedule says is kept (sportsFixturesEspn.competitionRecord: id, teams, start, end, F1 session), never a score, a status
 * or a clock. The guide's live/replay check reads it (snapshot) and, #282, the Sport front page's cards (scheduleStore).
 */
const { getDb } = sqlite;
import * as sportsClassify from './sportsClassify.mts';
import * as espn from './sportsFixturesEspn.mts';
import { CRICKET_GROUPS, isCricket } from './sportCatalog.mts';
import * as requestPolicy from './espnRequestPolicy.mts';
import * as sportDemand from './sportDemand.mts';
import sqlite from '../db/sqlite.js';
import * as sportPagePrefs from './sportPagePrefs.mts';
import gameRuleLife from './gameRuleLife.js';
import * as sportsDashboard from './sportsDashboard.mts';
import * as sportFeeds from './sportFeeds.mts';
import * as sportIndividual from './sportIndividual.mts';
import * as textFold from './textFold.mts';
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
}
export interface LeagueFixtures {
    fixtures: Fixture[]; teamsAliases: ParsedSide[][];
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
type FetchedPaths = { ok: boolean; complete?: boolean; records?: FixtureRecord[]; teams?: TeamFields[]; error?: string | null | undefined };

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// The same window sportsEvents.mts builds over (services/sportsEvents.mts WINDOW_MS/LOOKBACK_MS):
// a fixture outside it can never be the closest one to an airing that build ever looks at.
const LOOKBACK_MS = 36 * HOUR_MS;
const WINDOW_MS = 72 * HOUR_MS;
const REFRESH_EVERY_MS = 30 * 60 * 1000;
const TEAMS_MAX_AGE_MS = DAY_MS;
const MAX_CRICKET_SERIES = 20; // scorepanel's own list is small; a cap keeps a bad response bounded

// canonical league (sportsClassify.LEAGUES) -> ESPN's URL path, or several whose fixtures are
// merged (UEFA). 'Cricket' (international) is handled separately (discoverCricketSeries): it has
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
 * 1.4.3 item 19 (Codex round 1, high): the leagues of enabled 'game' rules made from a team schedule (game_league):
 * a followed team's cup tie (an EPL follow's FA Cup game) is in a league nobody follows, and its rule waits for the
 * catalogue, so the collector must read that league. Only while the rule is not spent: Codex round 2 on 1.4.3 (medium),
 * by the rule's own start and expiry (gameRuleLife.gameRuleSpent: the catalogue's newer start once it holds the game).
 */
function ruleLeagues(db: Db, now = Date.now()) {
    const out = new Set<string>();
    try {
        const rows = db.prepare<[], { game_id: string | null; game_league: string }>(`SELECT * FROM recording_rules WHERE kind = 'game' AND enabled = 1
            AND (game_league IS NOT NULL OR (postponed_at IS NOT NULL AND game_id LIKE 'espn:cricket/%'))`).all();
        if (!rows.length) return out;
        const rules = gameRuleLife;
        let store: ReturnType<typeof sportsDashboard.store> | null = null;
        try { store = sportsDashboard.store(); } catch { store = null; }
        for (const r of rows) if (!rules.gameRuleSpent(r, store && r.game_id ? store.game(r.game_id) : null, now)) {
            // #377: a postponed international whose league is not known (its series is found, not fixed): any cricket group's
            for (const l of r.game_league ? [r.game_league] : CRICKET_GROUPS) out.add(l);
        }
    } catch { /* no rules table (yet) or no such columns: none */ }
    return out;
}

/**
 * The leagues to actually fetch: named by the follow list, a sport category or (`rules`, the default) a team-schedule
 * game rule, and ESPN-covered. The C-O dashboard's shelves pass `rules: false`: a rule's league is read, not followed.
 */
function neededLeagues(db: Db = getDb(), { rules = true, now = Date.now() }: { rules?: boolean; now?: number } = {}) {
    const wanted = new Set([...followedLeagues(db), ...categoryLeagues(db), ...(rules ? ruleLeagues(db, now) : [])]);
    const out = new Set<string>();
    for (const l of wanted) if (ESPN_LEAGUE_PATHS[l] || CRICKET_GROUPS.includes(l) || sportFeeds.has(l) || sportIndividual.has(l)) out.add(l);
    return out;
}

// ---- state (for "only log on a change") ----------------------------------------------------

let lastOkByLeague = new Map<string, boolean>(); // league -> boolean, only what was last logged
let refreshTimer: NodeJS.Timeout | null = null;
let refreshing: Promise<void> | null = null; // a Promise while a refreshAll() is in flight, so two never overlap

function logStateChange(league: string, ok: boolean, detail?: string | null) {
    const was = lastOkByLeague.get(league);
    if (was === ok) return;
    lastOkByLeague.set(league, ok);
    if (ok) console.log(`[SportFixtures] ${league}: fetch recovered${detail ? ` (${detail})` : ''}`);
    else console.warn(`[SportFixtures] ${league}: fetch failing${detail ? ` - ${detail}` : ''}`);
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

function saveFixtures(db: Db, league: string, records: FixtureRecord[]) {
    const now = Date.now();
    db.transaction(() => {
        db.prepare('DELETE FROM sport_fixtures WHERE league = ?').run(league);
        const insert = db.prepare('INSERT OR REPLACE INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)');
        for (const rec of records) {
            const fixtureId = rec.sessionAbbr ? `${rec.id}#${rec.sessionAbbr}` : rec.id;
            insert.run(league, fixtureId, rec.start, JSON.stringify(rec), now);
        }
    })();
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

// ---- refreshing one league --------------------------------------------------------------------

/**
 * One league's ESPN path(s), fetched and merged: { ok, complete, records, teams, error } (ok when
 * any path answered; S5: complete only when every path answered every day).
 */
async function fetchPaths(paths: string[], now: number): Promise<FetchedPaths> {
    const records: FixtureRecord[] = [];
    const teams: TeamFields[] = [];
    let anyOk = false;
    let complete = true;
    let error: string | null | undefined = null;
    for (const path of paths) {
        const r = await espn.fetchScoreboard(path, now - LOOKBACK_MS, now + WINDOW_MS);
        if (!r.ok) { error = r.error; complete = false; continue; }
        anyOk = true;
        if (r.complete === false) { complete = false; error = r.error || 'part of the window failed'; }
        records.push(...r.records!.map(rec => ({ ...rec, source: path }))); // #282: the collector's id is `espn:<path>:<id>`
        teams.push(...r.teams!);
    }
    return anyOk ? { ok: true, complete, records, teams, error } : { ok: false, error };
}

/**
 * S5 (0248): a refresh that answered only in part. What it got is added to the last snapshot (a
 * failed day keeps the games it had), and coverage is NOT renewed: covered_from/to and
 * last_success_at stay those of the last complete refresh, so once that is older than
 * fixtureVerdict's freshness limit a game's absence is no longer taken as "no such game". Only a
 * complete refresh replaces the set (so a removed game disappears then).
 */
function savePartial(db: Db, league: string, records: FixtureRecord[], now: number, error: string | null | undefined) {
    const existing = new Map<string, FixtureRecord>(db.prepare<[string], { fixture_id: string; data: string }>('SELECT fixture_id, data FROM sport_fixtures WHERE league = ?').all(league)
        .map(r => { try { return [r.fixture_id, JSON.parse(r.data)] as [string, FixtureRecord]; } catch { return null; } }).filter(Boolean) as [string, FixtureRecord][]);
    for (const rec of records) existing.set(rec.sessionAbbr ? `${rec.id}#${rec.sessionAbbr}` : rec.id, rec);
    saveFixtures(db, league, [...existing.values()]);
    saveStatus(db, league, { last_error: `partial: ${error || 'some requests failed'}`, last_error_at: now, fixture_count: existing.size });
    console.warn(`[Fixtures] ${league}: refresh incomplete (${error || 'some requests failed'}); kept the last complete coverage`);
}

/** A league with fixed ESPN path(s): everything in ESPN_LEAGUE_PATHS. */
async function refreshLeague(league: string, { now = Date.now(), db = getDb() }: { now?: number; db?: Db } = {}) {
    const paths = ([] as string[]).concat(ESPN_LEAGUE_PATHS[league] || []);
    if (!paths.length) return;
    saveStatus(db, league, { last_attempt_at: now });
    const result = await fetchPaths(paths, now);
    if (!result.ok) {
        logStateChange(league, false, result.error);
        saveStatus(db, league, { last_error: result.error || 'failed', last_error_at: now });
        return;
    }
    logStateChange(league, true);
    if (!result.complete) {
        savePartial(db, league, result.records!, now, result.error);
    } else {
        saveFixtures(db, league, result.records!); // a full replace: a postponed/removed game does not linger
        saveStatus(db, league, {
            last_success_at: now, last_error: null, fixture_count: result.records!.length,
            covered_from: now - LOOKBACK_MS, covered_to: now + WINDOW_MS
        });
    }

    await refreshRoster(league, { now, db, fallback: result.teams });
}

/**
 * A league's roster from ESPN's /teams, read again once a day (#213/#223: at once when an older build saved it without
 * team ids); when /teams gives none (a cricket path 404s there), the teams its scoreboards name: `fallback` (the fixture
 * refresh's own, collector off) or, #272 (D-1), those of the collector's last whole window (sports_dashboard_coverage).
 */
async function refreshRoster(league: string, { now = Date.now(), db = getDb(), fallback = null }: { now?: number; db?: Db; fallback?: TeamFields[] | null | undefined } = {}) {
    const paths = ([] as string[]).concat(ESPN_LEAGUE_PATHS[league] || []);
    const cachedTeams = loadTeams(db, league);
    const olderBuild = cachedTeams && !cachedTeams.teams.some(t => t?.id);
    if (cachedTeams && !olderBuild && now - cachedTeams.updatedAt < TEAMS_MAX_AGE_MS) return;
    const rosters: TeamFields[] = [];
    for (const path of paths) {
        const teamsResult = await espn.fetchTeams(path);
        if (teamsResult.ok) rosters.push(...teamsResult.teams!);
    }
    if (rosters.length) { saveTeams(db, league, rosters); return; }
    const named = fallback || windowTeams(db, league);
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
    for (const t of named || []) {
        if (keyOf(t) && !byKey.has(keyOf(t))) { byKey.set(keyOf(t), t); added++; }
    }
    if (added) saveTeams(db, league, [...byKey.values()], cachedTeams.updatedAt);
}

/** #272 (D-1): the teams the collector's last whole window of a league names, or []. */
function windowTeams(db: Db, league: string): TeamFields[] {
    try { return JSON.parse(db.prepare<[string], { teams: string | null }>('SELECT teams FROM sports_dashboard_coverage WHERE league = ?').get(league)?.teams || '[]') || []; }
    catch { return []; }
}

/**
 * International cricket: discover today's active series, then fetch each one's window and merge under its group (#195,
 * D-41: 'Cricket' the men's internationals, "Women's Cricket" the women's; a series with a fixed league or none is
 * neither's).
 */
async function refreshCricket({ now = Date.now(), db = getDb(), league = 'Cricket' }: { now?: number; db?: Db; league?: string } = {}) {
    saveStatus(db, league, { last_attempt_at: now });
    const discovery = await espn.discoverCricketSeries();
    if (!discovery.ok) {
        logStateChange(league, false, discovery.error);
        saveStatus(db, league, { last_error: discovery.error || 'failed', last_error_at: now });
        return;
    }
    const fixed = new Set(Object.values(ESPN_LEAGUE_PATHS).flat().filter(p => typeof p === 'string' && p.startsWith('cricket/')).map(p => p.slice(8)));
    const mine = discovery.series!.filter(s => s.group === league && !fixed.has(s.id));
    const series = mine.slice(0, MAX_CRICKET_SERIES);
    const records: FixtureRecord[] = [];
    const teams = new Map<string, TeamFields>();
    let anyOk = false;
    let complete = true; // S5
    let lastError: string | null | undefined = null;
    if (discovery.complete === false) {
        // R4-S1 (0258): some entries could not be read: the series they stand for keep their games.
        complete = false;
        lastError = discovery.error || 'cricket discovery incomplete';
    }
    if (mine.length > series.length) {
        // R-S5 (0255): series past the cap were not fetched, so this cannot be the whole league:
        // a partial refresh, which keeps what they had.
        complete = false;
        lastError = `${mine.length - series.length} of ${mine.length} series not fetched (limit ${MAX_CRICKET_SERIES})`;
    }
    for (const s of series) {
        const result = await espn.fetchScoreboard(`cricket/${s.id}`, now - LOOKBACK_MS, now + WINDOW_MS);
        if (!result.ok) { lastError = result.error; complete = false; continue; }
        anyOk = true;
        if (result.complete === false) { complete = false; lastError = result.error || lastError; }
        records.push(...result.records!.map(rec => ({ ...rec, source: `cricket/${s.id}` })));
        for (const t of result.teams!) teams.set((t.displayName || t.abbreviation || '').toLowerCase(), t);
    }
    if (!series.length) anyOk = true; // nothing active is a legitimate, successful answer
    if (!anyOk) {
        logStateChange(league, false, lastError);
        saveStatus(db, league, { last_error: lastError || 'failed', last_error_at: now });
        return;
    }
    logStateChange(league, true);
    if (!complete) {
        savePartial(db, league, records, now, lastError);
        if (teams.size) saveTeams(db, league, [...teams.values()]);
        return;
    }
    // Every refresh re-discovers and re-fetches every currently active series from scratch, so
    // this is already the WHOLE league's fixture set for this cycle - a full replace (like any
    // other league) rather than a merge, so a series that finished or was postponed drops out.
    saveFixtures(db, league, records);
    saveStatus(db, league, {
        last_success_at: now, last_error: null, fixture_count: records.length,
        covered_from: now - LOOKBACK_MS, covered_to: now + WINDOW_MS
    });
    if (teams.size) saveTeams(db, league, [...teams.values()]);
}

// A dashboard-enabled host cooldown defers the rest of a pass without marking those leagues
// as failed. Retry once the cooldown ends rather than leaving them stale for another 30 minutes.
let cooldownRetryTimer: NodeJS.Timeout | null = null;
// 0381: the score collector runs by default now, so its ESPN cooldown is shared whenever it is on.
function sharedCooldown() { return sportsDashboard.collectorEnabled() && requestPolicy.blocked(); }
function scheduleCooldownRetry() {
    if (!enabled() || !sharedCooldown() || cooldownRetryTimer) return;
    const wait = Math.max(1000, requestPolicy.retryAt()! - Date.now() + 1000);
    cooldownRetryTimer = setTimeout(() => { cooldownRetryTimer = null; scheduleRefresh(); }, wait);
    cooldownRetryTimer.unref?.();
}

/**
 * Refresh every league that currently matters. Never throws; never runs two at once. #272 (D-1): while the score collector
 * is on it is the one fetcher of ESPN's scoreboards (and so of what the classifier reads, snapshot()); this pass then only
 * keeps each team league's /teams roster (once a day). With the collector off it is the schedule read (#297, header).
 */
async function refreshAll(now = Date.now()) {
    if (!enabled()) return;
    if (refreshing) return refreshing;
    const collector = sportsDashboard.collectorEnabled();
    refreshing = (async () => {
        const db = getDb();
        const leagues = neededLeagues(db);
        for (const league of leagues) {
            if (sharedCooldown()) break;
            if (sportFeeds.has(league)) continue; // #196: its own feed, read by the score collector
            try {
                if (collector) {
                    // International cricket's teams change with the series on: kept from every window, as refreshCricket did
                    if (CRICKET_GROUPS.includes(league)) saveTeams(db, league, windowTeams(db, league));
                    else if (ESPN_LEAGUE_PATHS[league]) await refreshRoster(league, { now, db });
                }
                else if (CRICKET_GROUPS.includes(league)) await refreshCricket({ now, db, league });
                else await refreshLeague(league, { now, db });
            } catch (err) {
                logStateChange(league, false, (err as Error).message);
                try { saveStatus(db, league, { last_error: (err as Error).message, last_error_at: now }); } catch { /* best-effort */ }
            }
        }
    })();
    try {
        await refreshing;
        if (sharedCooldown()) scheduleCooldownRetry();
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
 */
function snapshot(leagues: Set<string> | null | undefined): Map<string, LeagueFixtures> {
    if (!enabled() || !leagues || !leagues.size) return new Map();
    const db = getDb();
    // #272 (D-1): the score collector is the one fetcher and store of ESPN's scoreboards while it is on
    if (sportsDashboard.collectorEnabled()) return snapshotFromCatalog(db, leagues);
    const out = new Map<string, LeagueFixtures>();
    for (const league of leagues) {
        const data = storedLeague(db, league);
        if (data) out.set(league, data);
    }
    return out;
}

/** One league from the fixture refresh's own store (sport_fixtures), as snapshot() gives it, or null when not covered. */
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
function cardFixture(card: ScheduleGame): Fixture | null {
    const facts: Partial<NonNullable<ScheduleGame['fixture']>> = card.fixture || {};
    const end = facts.end !== undefined ? facts.end : (card.end ?? null);
    if (Array.isArray(card.competitors) && card.competitors.length === 2) {
        const teams = card.competitors.map((c, i) => nameSides([c.name, ...(c.aliases || []), facts.locations?.[i]], c.name, card.league));
        if (!teams[0] || !teams[1]) return null;
        return { start: card.start, end, teamsAliases: teams as ParsedSide[][], session: null, location: [] };
    }
    const session = card.league === 'F1' ? Object.values(F1_SESSIONS).find(x => x.label === card.session) || null : null;
    if (!session) return null;
    const name = facts.event || card.title;
    return { start: card.start, end, teamsAliases: null, session, location: name ? sportsClassify.parseTitle(name).location : [] };
}

/**
 * #272 (D-1): snapshot() from the score collector's store: for each league whose window the collector has wholly answered
 * (sports_dashboard_coverage), the cards those answers listed, its span and its oldest answer's time; the roster as
 * before. A league with no such window yet (the first minutes after an upgrade from 0550 or earlier) reads what the
 * fixture refresh last stored, if anything: that store's own window and age bound it as they always did.
 */
function snapshotFromCatalog(db: Db, leagues: Set<string>) {
    const out = new Map<string, LeagueFixtures>();
    let coverage: { get: (league: string) => CoverageRow | undefined }, cards: { all: (listed: string) => { data: string }[] } | null;
    try {
        coverage = db.prepare<[string], CoverageRow>('SELECT covered_from, covered_to, observed_at, listed FROM sports_dashboard_coverage WHERE league = ?');
        cards = db.prepare<[string], { data: string }>('SELECT data FROM sports_dashboard_catalog WHERE id IN (SELECT value FROM json_each(?)) ORDER BY start, id');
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
        for (const r of cards!.all(row.listed)) {
            let card;
            try { card = JSON.parse(r.data); } catch { continue; }
            const fixture = cardFixture(card);
            if (fixture) fixtures.push(fixture);
        }
        const teamsAliases = (loadTeams(db, league)?.teams || []).map(t => teamAliasSides(t, league)).filter(Boolean) as ParsedSide[][];
        out.set(league, { fixtures, teamsAliases, coverage: { from: row.covered_from, to: row.covered_to, at: row.observed_at } });
    }
    return out;
}

// ---- #282: the Sport front page's cards with the score collector off ------------------------------

/**
 * #282: the schedule read's games of `leagues` (sport_fixtures, written only with the collector off) as the collector's
 * catalogue games, which sportsDashboard.buildDashboard turns into the front page's cards (sportFront): the collector's
 * own id (`espn:<path>:<id>`, what recording rules and clients hold), both teams with their ESPN id, name, aliases and
 * badge, ESPN's start and end (not a cricket match's: an envelope, as the collector), an F1 session by its label and the
 * Grand Prix's name. No state: a schedule has none. Left out: a row without its path in a league of several (stored
 * before #282; the next pass adds it), a team without an ESPN id, an F1 competition that is not a known session.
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
                competitors: [], session, circuit: null, format: null, ...competitionLogoOf(rec) });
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
            session: null, circuit: null, format: null, ...competitionLogoOf(rec) });
    }
    return out;
}

/** 1.14.0 (C-R): a stored record's competition logo (sportsFixturesEspn.leagueLogo, re-checked), as a game field; else none. */
function competitionLogoOf(rec: Partial<FixtureRecord> | null | undefined) {
    const logo = espn.leagueLogo({ leagues: [{ logos: [{ href: rec?.competitionLogo }] }] });
    return logo ? { competitionLogo: logo } : {};
}

/** #282: what buildDashboard reads of a store, from the schedule read alone: its games, no state, no score delay. */
function scheduleStore(db: Db, leagues: Iterable<string>) {
    const catalog = scheduleGames(db, leagues);
    return { preferences: () => ({ avoidSpoilers: false, scoreDelaySeconds: 0 }), view: () => ({ catalog, selected: new Map<never, never>() }) };
}

// ---- the Status page's "Sport fixtures" panel -------------------------------------------------

/** Per league: last successful fetch, fixture count, last error - never a URL. */
function statusSummary() {
    if (!enabled()) return { enabled: false, leagues: [] };
    try {
        const db: Db = getDb();
        const rows = db.prepare<[], StatusRow>('SELECT * FROM sport_fixture_status ORDER BY league').all();
        // #272 (D-1): with the collector on, a team league's or cricket group's last fetch is the collector's last whole window
        if (sportsDashboard.collectorEnabled()) {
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
        }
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
    lastOkByLeague = new Map();
}

/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { enabled, teamsOf, rosterFor };
const enabledExport = (...args: Parameters<typeof enabled>) => stubs.enabled(...args);
const teamsOfExport = (...args: Parameters<typeof teamsOf>) => stubs.teamsOf(...args);
const rosterForExport = (...args: Parameters<typeof rosterFor>) => stubs.rosterFor(...args);
export {
    enabledExport as enabled, neededLeagues, categoryLeagues, refreshAll, refreshLeague, refreshCricket, scheduleRefresh,
    refreshPass, startBackgroundRefresh, stopBackgroundRefresh, snapshot, statusSummary, reset, ESPN_LEAGUE_PATHS,
    INTERNATIONAL_PATHS, teamsOfExport as teamsOf, soundTeams, misnamed, rosterForExport as rosterFor, recordFeed, refreshRoster, scheduleGames,
    scheduleStore, toFixture, cardFixture, teamAliasSides, f1Session
};
