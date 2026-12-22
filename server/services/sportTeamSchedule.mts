/**
 * A followed team's ESPN schedule: which stored roster holds the team, its season's games (football: every competition PigTV
 * knows), kept an hour, and when it next plays. Read by the Sport front page's banners, Upcoming and the recording rules.
 */
import { createPageCache } from './sportPageCache.mts';
import * as sportsFixturesEspn from './sportsFixturesEspn.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as sportsScoresEspn from './sportsScoresEspn.mts';
import * as espnStateModule from './espnState.mts';

type Raw = any; // an untrusted feed's JSON, checked where it is read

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
export interface ReadOpts { cachedOnly?: boolean | undefined; waitMs?: number | undefined; markStale?: boolean | undefined }
type ScheduleCache = Pick<ReturnType<typeof createPageCache<any>>, 'get' | 'peek'>;

const HOUR_MS = 3600000;
const SCHEDULE_TTL_MS = HOUR_MS;
const PARTIAL_TTL_MS = 60000; // #377: a football read missing its games ahead is read again soon, not an hour later
const WAIT_MS = 2000; // how long a cold page or schedule read is waited on; it carries on for the next request
const TIMEOUT_MS = 10000;
const TEAM_FAMILIES = new Set(['soccer', 'australian-football', 'rugby-league', 'rugby', 'basketball', 'baseball', 'hockey', 'football']);
// Test seam: `get(url) -> { ok, json } | { ok: false, error }`, as sportsFixturesEspn.getJson.
const fetcher = { get: (url: string) => sportsFixturesEspn.getJson(url, TIMEOUT_MS) };
const schedules = createPageCache({ label: 'team schedule', ttlOf: (v) => (v?.aheadKnown === false ? PARTIAL_TTL_MS : SCHEDULE_TTL_MS), coldWaitMs: WAIT_MS, maxEntries: 128 });

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const pathsOf = (league: string) => ([] as string[]).concat((sportsFixtures.ESPN_LEAGUE_PATHS as Record<string, string | string[]>)[league] || []);
/** A league whose games are two teams with an ESPN team schedule: one ESPN path of a team family (not F1, cricket, groups). */
const teamLeague = (league: string) => {
    const paths = pathsOf(league);
    return paths.length === 1 && TEAM_FAMILIES.has(paths[0]!.split('/')[0]!);
};
const leagueOfPath = (path: string) => Object.entries(sportsFixtures.ESPN_LEAGUE_PATHS).find(([, p]) => p === path)?.[0] || null;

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

/** Tests: forget the cached schedules. */
const resetSchedules = () => schedules.reset();

export {
    WAIT_MS, fetcher, str, norm, pathsOf, teamLeague, leagueOfPath, rosterId, teamSchedule, scheduleOf, nextSeasonStart, resetSchedules
};
