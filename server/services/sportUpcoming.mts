/**
 * #437 (C-AC): GET /api/sports/upcoming, the account's coming games and events to the end of each followed season, in
 * start order, a page at a time.
 *
 *   near window  C-R's own cards (sportFront.front, as GET /front builds them): its games still to start (`status:
 *                "scheduled"`, on air before play included), each `source: "scoreboard"`. It ends at `horizon`, the
 *                collector's 72 hours (a /front card from it on, a next round, is not the near window's). The near window
 *                always wins: a far game with one of its ids is dropped.
 *   schedule     each followed team's ESPN season schedule (sportTeamSchedule.scheduleOf: football every competition
 *                PigTV knows; between seasons, the next one's once ESPN lists it), by the follow's ESPN team id (C-U `teamIds`, else the league's stored roster), normalised
 *                as the collector normalises it (sportsScoresEspn.normalize), so a card's id is the scoreboard's. Only
 *                games still scheduled, from the horizon on, in a league the follow's sport follows (the near window
 *                holds only those, so a card keeps its identity as it enters it). `source: "schedule"`.
 *   calendar     a followed driver's or player's series or tour (F1, IndyCar, NASCAR, tennis, golf): the ESPN scoreboard's
 *                `leagues[0].calendar`, one card per event from the horizon on. `source: "calendar"`.
 *   season       #544, `scope=all` only: every other stored game of the followed competitions (seasonStore.coming, read
 *                about once a day: never a request from here), AHEAD_DAYS ahead, and as far as it is
 *                stored when the list is filtered to one competition. The same shapes and `source` as the two above, which
 *                win; the nations rule of the International groups holds (#195, sportGroups.mts), as in the near window.
 *
 * Far reads (schedules and calendars) are kept a day (their own cache, never the banners' hour-long one), stale while one
 * refresh runs; a cold one is waited on at most WAIT_MS and carries on for the next request. Only with ESPN fixtures on.
 * A refresh that fails (or, football, misses its games ahead) is retried after 15 minutes and keeps the last good read up
 * to 7 days from that read, with `complete: false`; a read over a day old says `complete: false` too, and one over 7 days
 * old is not used. A read that fails with none kept, or is still pending, leaves that follow's far items out and says
 * `complete: false`; the near window still answers. Only a near-window failure throws (the route answers 500, as /front).
 */
import { createPageCache } from './sportPageCache.mts';
import * as sportFetch from './sportFetch.mts';
import * as sportIndividual from './sportIndividual.mts';
import * as sportsScoresEspn from './sportsScoresEspn.mts';
import * as sportsFixturesEspn from './sportsFixturesEspn.mts';
import * as sportFrontBanners from './sportFrontBanners.mts';
import * as sportTeamSchedule from './sportTeamSchedule.mts';
import * as sportCatalog from './sportCatalog.mts';
import * as sportPageF1 from './sportPageF1.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as sportFront from './sportFront.mts';
import * as sportCards from './sportCards.mts';
import * as sportGroups from './sportGroups.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as officialGames from './officialGames.mts';
import * as seasonStore from './seasonStore.mts';
import { MOTOR } from './gameJoin.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as logoCache from './logoCache.mts';
import type { Card, FollowMatch, FrontArgs, Prefs } from './sportFront.mts';
import type { ScheduleAnswer } from './sportTeamSchedule.mts';
import type { OfficialGame } from './officialGames.mts';
import type { Build, CacheEntry } from './sportPageCache.mts';

type Raw = any; // an untrusted feed's JSON, checked where it is read

export interface CalendarEntry { espnId: string | null; label: string; start: number; end: number | null }
export interface Calendar { entries: CalendarEntry[]; logo: string | null }
/** What the far caches add to a stored read (farCache). */
interface FarMarks { readAt?: number | null | undefined; retry?: boolean | undefined; failed?: boolean | undefined; aheadKnown?: boolean | undefined }
/** An upcoming item: a near card, a schedule's game or a calendar's event. */
export interface UpcomingItem {
    id: string;
    league: string;
    title?: string | null | undefined;
    start: number;
    end?: number | null | undefined;
    status: string;
    freshness?: string | undefined;
    competitors: unknown[];
    venue?: unknown;
    followed?: boolean | undefined;
    followedSides?: number[] | undefined;
    competitionLogo?: string | null | undefined;
    channels?: unknown[] | undefined;
    source: 'scoreboard' | 'schedule' | 'calendar';
    listed: boolean;
    timeValid?: false | undefined;
}
/** `game`: a stored game's card, without its badges until it is on the page asked for (dressed). */
interface Found { card: UpcomingItem; names: Set<string>; game?: OfficialGame }
interface Cursor { start: number; id: string }
export interface UpcomingQuery { scope: 'all' | 'following'; league: string | null; team: string | null; limit: number; after: Cursor | null }
export interface UpcomingSources {
    follows(): Prefs;
    front(matches: Record<string, FollowMatch[]>): Promise<{ games: Card[]; timezone?: string | null | undefined; spoilerFree?: boolean | undefined }>;
    fixturesOn(): boolean;
    schedule(league: string, teamId: string): Promise<(ScheduleAnswer & FarMarks) | null>;
    calendar(path: string): Promise<(Calendar & FarMarks) | null>;
    rosterId(league: string, name: string): string | null;
    registerImage(url: string): string | null;
    season(leagues: string[], from: number, to: number | null): OfficialGame[];
    roster(league: string): Parameters<typeof sportsFixtures.soundTeams>[0];
    sides(league: string): string[];
    entryLists(): { league: string; players?: string[] | undefined }[];
    competitionLogo(league: string): string | null;
}

const HOUR_MS = 3600000;
const HORIZON_HOURS = 72; // sportFront.front's upcomingHours
const AHEAD_DAYS = 14; // #544: how far All events lists the stored games of every followed competition
const TTL_MS = 24 * HOUR_MS; // read once a day per follow
const PARTIAL_TTL_MS = 15 * 60000; // a football read missing its games ahead
const KEPT_MAX_MS = 7 * 24 * HOUR_MS; // the longest a complete football read stands in for failing refreshes
const WAIT_MS = 2000; // as the banners' cold wait
const TIMEOUT_MS = 10000;
const DEFAULT_LIMIT = 40, MAX_LIMIT = 100;
const SESSIONS = new Set(['F1', 'MotoGP']); // stored a game per session
const WEEKEND_MS = 4 * 24 * HOUR_MS; // a race weekend, from its first session
const CURSOR_VERSION = '1';
const TENNIS_MAJOR = /^(?:Australian Open|Roland[- ]Garros|French Open|Wimbledon|U\.?S\.? Open)\b/i;

// Test seam: `get(url) -> { ok, json } | { ok: false, error }`. The individual leagues' size (a tennis scoreboard is large).
const fetcher = { get: (url: string) => sportFetch.fetchFeed(url, { timeoutMs: TIMEOUT_MS, maxBytes: sportIndividual.MAX_BYTES }) };
/**
 * Upcoming's far-read cache (schedules and calendars), over sportPageCache. Every value stored carries `readAt`, when its
 * data was read from ESPN. Codex R2 on 1117 (medium): sportPageCache keeps the old value when a refresh fails, so a season
 * read that kept failing still said `complete: true`. Here a refresh that fails (null, or throws) stores the last good
 * read marked `retry` (its `readAt` unchanged) while that read is under KEPT_MAX_MS old, else a `failed` marker with no
 * data; either is retried after PARTIAL_TTL_MS, not a day. Codex on 1114 (medium): a football read missing its games
 * ahead (`aheadKnown: false`) is retried after PARTIAL_TTL_MS too, and keeps the last complete read the same way.
 * farState says what a stored value gives the answer.
 */
function farCache<V extends FarMarks>({ label, maxEntries }: { label: string; maxEntries: number }) {
    const ttlOf = (v: Raw) => (v?.failed || v?.retry || v?.aheadKnown === false ? PARTIAL_TTL_MS : TTL_MS);
    const cache = createPageCache({ label, ttlOf, coldWaitMs: WAIT_MS, maxEntries });
    const get = (key: string, now: number, build: Build<V>, opts?: { waitMs?: number | undefined }): Promise<CacheEntry<Raw> | null> => cache.get(key, now, async (prior) => {
        let value: Raw = null;
        try { value = await build(prior); } catch (err) { console.warn(`[Sports] ${label} read failed:`, (err as Error).message); }
        const last = prior?.value && !prior.value.failed ? prior.value : null;
        const lastAt = last ? (Number.isFinite(last.readAt) ? last.readAt : prior!.at) : null;
        const keep = last && now - lastAt <= KEPT_MAX_MS;
        if (value && typeof value === 'object') {
            if (value.aheadKnown === false && keep && last.aheadKnown !== false) return { ...last, retry: true, readAt: lastAt };
            return { ...value, retry: false, readAt: now };
        }
        return keep ? { ...last, retry: true, readAt: lastAt } : { failed: true, retry: true, readAt: null };
    }, opts);
    return { ...cache, get };
}
const schedules = farCache<ScheduleAnswer & FarMarks>({ label: 'upcoming schedule', maxEntries: 256 });
const calendars = farCache<Calendar & FarMarks>({ label: 'upcoming calendar', maxEntries: 32 });

/**
 * What far read `v` gives the answer at `now`: { use, complete }. Not used when unread, failed with no read kept, or its
 * read is over KEPT_MAX_MS old; complete only when its latest refresh read it whole and it is under its day (TTL_MS) old.
 * A value with no `readAt` (a test's own source) is taken as read now.
 */
function farState(v: FarMarks | null | undefined, now: number) {
    if (!v || v.failed) return { use: false, complete: false };
    const age = Number.isFinite(v.readAt) ? now - v.readAt! : 0;
    if (age > KEPT_MAX_MS) return { use: false, complete: false };
    return { use: true, complete: !v.retry && v.aheadKnown !== false && age < TTL_MS };
}

const text = (v: unknown, max = 160) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const cmp = (a: Cursor, b: Cursor) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---- calendars --------------------------------------------------------------------------------------------------------

/** Where league `league`'s season calendar is read, and which of its events are the league's; null when it has none. */
function calendarSource(league: string): { path: string; keep: (e: { label: string }) => boolean } | null {
    if (league === 'F1') return { path: 'racing/f1', keep: () => true };
    const individual = sportIndividual;
    const spec = individual.LEAGUES[league];
    if (!spec || !['tennis', 'golf', 'race'].includes(spec.kind)) return null;
    // a major only under Grand Slams or Majors, as the cards (sportIndividual.normalize), here by its name
    const major = spec.kind === 'tennis' ? TENNIS_MAJOR : spec.kind === 'golf' ? individual.GOLF_MAJOR : null;
    const keep = major && typeof spec.major === 'boolean' ? (e: { label: string }) => major.test(e.label) === spec.major : () => true;
    return { path: spec.path, keep };
}

/**
 * A scoreboard's season calendar (`leagues[0].calendar`): [{ espnId, label, start, end }] in start order. `espnId` is the
 * entry's `id`, else the id in its `event.$ref`, else null; an entry with no name or start is left out.
 */
function calendarOf(json: Raw): CalendarEntry[] {
    const cal = json?.leagues?.[0]?.calendar;
    if (!Array.isArray(cal)) return [];
    return cal.slice(0, 400).flatMap((c: Raw) => {
        if (!c || typeof c !== 'object') return []; // a team league's calendar is a list of days
        const label = text(c.label), start = Date.parse(c.startDate || ''), end = Date.parse(c.endDate || '');
        if (!label || !Number.isFinite(start)) return [];
        const ref = (/\/events\/(\d{1,15})/.exec(String(c.event?.$ref || '')) || [])[1] || null;
        const espnId = /^\d{1,15}$/.test(String(c.id ?? '')) ? String(c.id) : ref;
        return [{ espnId, label, start, end: Number.isFinite(end) && end >= start ? end : null }];
    }).sort((a: CalendarEntry, b: CalendarEntry) => a.start - b.start);
}

/** A calendar entry's id: `cal:<league>:<espnId>`, else (no ESPN id) `cal:<league>:d<YYYYMMDD>-<name>` from its start and name. */
function calendarId(league: string, e: { espnId: string | null; label: string; start: number }) {
    if (e.espnId) return `cal:${league}:${e.espnId}`;
    const day = new Date(e.start).toISOString().slice(0, 10).replace(/-/g, '');
    return `cal:${league}:d${day}-${norm(e.label).replace(/ /g, '-').slice(0, 40)}`;
}

/**
 * Path `path`'s calendar ({ entries, logo }), from the day-long cache; null when unread (failed, or cold past the wait).
 * Codex check on 1120 (medium): a scoreboard answer with no `leagues[0].calendar` array is a failed read (the last good
 * one kept, retried soon), not an empty season; an explicitly empty calendar is a good read.
 */
async function readCalendar(path: string, now: number, { waitMs = WAIT_MS }: { waitMs?: number } = {}): Promise<(Calendar & FarMarks) | null> {
    const entry = await calendars.get(path, now, async () => {
        const r = await fetcher.get(`${sportsScoresEspn.BASE}${path}/scoreboard`);
        if (!r?.ok || !r.json || typeof r.json !== 'object' || !Array.isArray(r.json.leagues?.[0]?.calendar)) return null;
        return { entries: calendarOf(r.json), logo: sportsFixturesEspn.leagueLogo(r.json) };
    }, { waitMs });
    return entry ? entry.value : null;
}

// ---- schedules --------------------------------------------------------------------------------------------------------

/**
 * A team schedule answer's games as the collector normalises them (football: each under its own competition's path),
 * each with `side` (the followed team's competitor index), `homeAway` per side and `timeValid` (ESPN's flag: false when
 * only the day is known).
 */
function scheduleGames(answer: ScheduleAnswer) {
    const espn = sportsScoresEspn;
    const { leagueOfPath } = sportTeamSchedule;
    const football = answer.path.startsWith('soccer/');
    const out: { g: ReturnType<typeof sportsScoresEspn.normalize>[number]; side: number; homeAway: (string | null)[]; timeValid: boolean }[] = [];
    for (const e of Array.isArray(answer.json?.events) ? answer.json.events.slice(0, 400) : []) {
        const slug = text(e?.league?.slug);
        const path = football && slug ? `soccer/${slug}` : answer.path;
        const league = football ? leagueOfPath(path) : answer.league;
        if (!league) continue;
        for (const g of espn.normalize({ events: [e] }, league, path)) {
            const c = ((e.competitions || []) as Raw[]).find(x => `espn:${path}:${x?.id}` === g.id) || {};
            const side = g.competitors.findIndex(t => String(t.id) === String(answer.teamId));
            if (side < 0) continue;
            const timeValid = c.timeValid === false || (c.timeValid === undefined && e.timeValid === false) ? false : true;
            out.push({ g, side, homeAway: g.snapshot?.espn?.sides || [], timeValid });
        }
    }
    return out;
}

/** Which (league, ESPN team id) pairs a followed team name is: its C-U `teamIds` in team leagues, else the stored roster's. */
function teamsOf(s: Prefs['sports'][number], name: string, rosterId: UpcomingSources['rosterId']) {
    const { teamLeague } = sportTeamSchedule;
    const leagues = s.leagues.filter(teamLeague);
    const ids = (s.teamIds || []).filter(t => t && norm(t.name) === norm(name) && leagues.includes(t.league) && /^\d{1,12}$/.test(String(t.espnId ?? '')))
        .map(t => ({ league: t.league, teamId: String(t.espnId) }));
    if (ids.length) return ids;
    for (const league of leagues) {
        const teamId = rosterId(league, name);
        if (teamId) return [{ league, teamId }];
    }
    return [];
}

// ---- the far part -----------------------------------------------------------------------------------------------------

/**
 * Every follow's season items from `horizon` on: { items: Map(id -> { card, names: Set }), complete }. Never throws: a read
 * that fails (or is still pending after the wait) leaves its follow out and makes `complete` false.
 */
async function farItems(prefs: Prefs, { now, horizon, src }: { now: number; horizon: number; src: UpcomingSources }) {
    const items = new Map<string, Found>();
    let complete = true;
    const catalog = sportCatalog;
    const logo = (raw: string | null | undefined) => { if (!raw) return null; try { const l = src.registerImage(raw); return typeof l === 'string' && l.startsWith('/api/logo/') ? l : null; } catch { return null; } };
    const add = (card: UpcomingItem, names: string[], side: number | null = null) => {
        const had = items.get(card.id);
        if (had) {
            for (const n of names) had.names.add(n);
            if (Number.isInteger(side) && !had.card.followedSides!.includes(side!)) had.card.followedSides = [...had.card.followedSides!, side!].sort((a, b) => a - b);
            return;
        }
        items.set(card.id, { card, names: new Set(names) });
    };
    const jobs: Promise<void>[] = [];
    for (const s of prefs.sports || []) {
        if (!s.teams?.length) continue;
        if (catalog.followsOf(s.sport) === 'person') {
            // a driver's or player's series or tour: one read per league's path
            for (const league of s.leagues) {
                const source = calendarSource(league);
                if (!source) continue;
                jobs.push((async () => {
                    let cal: (Calendar & FarMarks) | null = null;
                    try { cal = await src.calendar(source.path); } catch (err) { console.warn('[Sports] upcoming: calendar:', (err as Error).message); }
                    const state = farState(cal, now);
                    if (!state.complete) complete = false;
                    if (!state.use) return;
                    const competitionLogo = logo(league === 'F1' ? sportFrontBanners.F1_LOGO : cal!.logo);
                    for (const e of cal!.entries) {
                        if (!(e.start >= horizon) || !source.keep(e)) continue;
                        const title = league === 'F1' ? sportPageF1.raceName(e.label) || e.label : e.label;
                        add({ id: calendarId(league, e), league, title, start: e.start, end: e.end, status: 'scheduled', competitors: [],
                            venue: null, followed: true, competitionLogo, channels: [], source: 'calendar', listed: false }, s.teams);
                    }
                })());
            }
            continue;
        }
        for (const name of s.teams) {
            const teams = teamsOf(s, name, src.rosterId);
            if (!teams.length) {
                if (s.leagues.some(sportTeamSchedule.teamLeague)) complete = false; // a team league, its team not known yet
                continue;
            }
            for (const { league, teamId } of teams) {
                jobs.push((async () => {
                    let answer: (ScheduleAnswer & FarMarks) | null = null;
                    try { answer = await src.schedule(league, teamId); } catch (err) { console.warn('[Sports] upcoming: team schedule:', (err as Error).message); }
                    // a failed or partial latest refresh, or a read over a day old, is incomplete; over 7 days old, unused
                    const state = farState(answer, now);
                    if (!state.complete) complete = false;
                    if (!state.use) return;
                    for (const { g, side, homeAway, timeValid } of scheduleGames(answer!)) {
                        if (g.snapshot?.state !== 'scheduled' || !(g.start >= horizon) || !s.leagues.includes(g.league)) continue;
                        add({ id: g.id, league: g.league, start: g.start, end: null, status: 'scheduled', freshness: 'unavailable', title: g.title,
                            competitors: g.competitors.map((t, i) => ({ name: t.name, abbreviation: t.abbreviation ?? null, logo: logo(t.logo),
                                homeAway: homeAway[i] === 'home' || homeAway[i] === 'away' ? homeAway[i] : null })),
                            venue: g.venue ?? null, followed: true, followedSides: [side], competitionLogo: logo(g.competitionLogo),
                            channels: [], source: 'schedule', listed: false, ...(timeValid ? {} : { timeValid: false }) }, [name], side);
                    }
                })());
            }
        }
    }
    await Promise.all(jobs);
    return { items, complete };
}

/**
 * #544: adds the stored games of the followed competitions (or of `league` alone) that no follow's schedule gave, from
 * `horizon` up to `to` (null: as far as they are stored). A sport of individuals as its calendar would give it: a card per
 * tournament, race weekend or fight night, and none where a followed person's calendar is read (farItems says when it was
 * not: the card must not change its id between two pages).
 */
function addSeason(items: Map<string, Found>, prefs: Prefs, { league, horizon, to, src }: { league: string | null; horizon: number; to: number | null; src: UpcomingSources }) {
    const names: Record<string, string[]> = {}, narrowed = new Set<string>(), wanted = new Set<string>();
    for (const s of prefs.sports || []) for (const l of s.leagues) {
        if (league && l !== league) continue;
        if (s.teams?.length && sportCatalog.followsOf(s.sport) === 'person' && calendarSource(l)) continue;
        wanted.add(l);
        if (!s.teams?.length) continue;
        names[l] = s.teams;
        // by the sides of its stored games too: cricket's stored roster is only who plays in the next three days
        if (sportGroups.isGroup(l) && sportGroups.followsNation(l, s.teams, [...sportGroups.storedRoster(l), ...src.sides(l).map(name => ({ name }))])) narrowed.add(l);
    }
    if (!wanted.size) return;
    const listedBy = Object.keys(names).some(l => MOTOR.has(l)) ? sportCards.driversListed(src.entryLists()) : new Map<string, Set<string>>();
    const weekends = new Map<string, UpcomingItem>();
    // from a weekend's length before the horizon: a race weekend that starts inside it is the near window's, its later sessions too
    for (const g of src.season([...wanted], horizon - WEEKEND_MS, to)) {
        const sessions = SESSIONS.has(g.league), kind = sportIndividual.LEAGUES[g.league]?.kind;
        if (items.has(g.id) || (g.start < horizon && !sessions)) continue;
        if (g.competitors.length === 2 && g.competitors.every(c => officialGames.undecided(c.name))) continue; // a bracket's empty places, all alike
        const matches = sportCards.followMatchesFor(g, names, listedBy, true); // by names known before any result, as with scores hidden
        if (narrowed.has(g.league) && !matches.length && !sportGroups.isTournament(g)) continue;
        const shared = { league: g.league, start: g.start, status: 'scheduled', followed: matches.length > 0, competitionLogo: null, channels: [], listed: false };
        const found = { game: g, names: new Set(matches.map(m => m.name)) };
        if (!kind && !MOTOR.has(g.league)) {
            const sides = matches.flatMap(m => (m.competitor === null ? [] : [m.competitor])).sort((a, b) => a - b);
            items.set(g.id, { ...found, card: { ...shared, id: g.id, end: null, freshness: 'unavailable', title: g.title,
                competitors: [], venue: g.venue ?? null, ...(sides.length ? { followedSides: sides } : {}), source: 'schedule', ...(g.startKnown ? {} : { timeValid: false }) } });
            continue;
        }
        const title = g.league === 'F1' ? sportPageF1.raceName(g.title) || g.title : sessions ? g.title.split(' · ')[0]! : g.title;
        const key = `${g.league}|${title}`, weekend = sessions ? weekends.get(key) : undefined;
        if (weekend && g.start - weekend.start <= WEEKEND_MS) { weekend.end = g.start; continue; }
        // the last day: a race or a fight night has one (its end, hours later, may fall on the next), and golf's end is its last day's
        const end = sessions ? g.start : kind === 'race' || kind === 'fight' ? null : kind === 'golf' && g.end ? g.end - 24 * HOUR_MS : g.end ?? null;
        const card: UpcomingItem = { ...shared, id: calendarId(g.league, { espnId: sessions ? null : /^espn:.*:(\d{1,15})$/.exec(g.id)?.[1] ?? null, label: title, start: g.start }),
            title, end, competitors: [], venue: null, source: 'calendar' };
        if (sessions) weekends.set(key, card);
        if (g.start >= horizon && !items.has(card.id)) items.set(card.id, { ...found, card });
    }
}

/** Page `cards` with the badges of the stored games among them (`games`): the league's stored roster's, by ESPN id, else the game's own (cricket has a roster only of who plays in the next days). */
function dressed(cards: UpcomingItem[], games: Map<string, OfficialGame>, src: UpcomingSources): UpcomingItem[] {
    const badges = new Map<string, { of: Map<string, unknown>; misnamed: (id: unknown, name: unknown) => boolean }>();
    const logo = (league: string, { id, name, logo: own }: OfficialGame['competitors'][number]): string | null => {
        let kept = badges.get(league);
        if (!kept) {
            const roster = src.roster(league);
            badges.set(league, kept = { of: new Map(sportsFixtures.soundTeams(roster).map(t => [String(t.id), t.logo])), misnamed: sportsFixtures.misnamed(roster) });
        }
        if (kept.misnamed(id, name)) return null;
        const raw = kept.of.get(String(id)) || own;
        if (typeof raw !== 'string') return null;
        if (raw.startsWith('/api/logo/')) return raw; // a feed's, registered as it was read
        try { const l = src.registerImage(raw); return l?.startsWith('/api/logo/') ? l : null; } catch { return null; }
    };
    return cards.map(card => {
        const g = games.get(card.id);
        if (!g) return card;
        return { ...card, competitionLogo: card.competitionLogo ?? src.competitionLogo(card.league), competitors: card.source === 'calendar' ? []
            : g.competitors.map(c => ({ name: c.name, abbreviation: c.abbreviation ?? null, logo: logo(g.league, c), homeAway: null })) };
    });
}

// ---- paging -----------------------------------------------------------------------------------------------------------

const badRequest = (error: string) => Object.assign(new Error(error), { status: 400, code: error });

/** An item's cursor: opaque, a version character then base64url of [start, id]. */
const cursorOf = (item: Cursor) => CURSOR_VERSION + Buffer.from(JSON.stringify([item.start, item.id])).toString('base64url');

/** A cursor's { start, id }; a 400 `badCursor` error when it is not one this server made. */
function readCursor(cursor: unknown): Cursor {
    if (typeof cursor !== 'string' || cursor.length < 2 || cursor.length > 600 || cursor[0] !== CURSOR_VERSION
        || !/^[A-Za-z0-9_-]+$/.test(cursor.slice(1))) throw badRequest('badCursor');
    let v;
    try { v = JSON.parse(Buffer.from(cursor.slice(1), 'base64url').toString('utf8')); } catch { throw badRequest('badCursor'); }
    if (!Array.isArray(v) || v.length !== 2 || !Number.isFinite(v[0]) || typeof v[1] !== 'string' || !v[1] || v[1].length > 300) throw badRequest('badCursor');
    return { start: v[0], id: v[1] };
}

/**
 * The query as C-AC reads it: { scope, league, team, limit, after }. `limit` is clamped to 1–100 (40 when missing or not
 * a number); a bad cursor throws a 400 (`badCursor`). Unknown `scope` values read as `following`.
 */
function parseQuery(q: { scope?: unknown; league?: unknown; team?: unknown; limit?: unknown; cursor?: unknown } = {}): UpcomingQuery {
    const one = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const n = Number.parseInt(typeof q.limit === 'string' ? q.limit : '', 10);
    const limit = Number.isFinite(n) ? Math.min(MAX_LIMIT, Math.max(1, n)) : DEFAULT_LIMIT;
    const after = q.cursor === undefined || q.cursor === '' ? null : readCursor(q.cursor);
    return { scope: q.scope === 'all' ? 'all' : 'following', league: one(q.league), team: one(q.team), limit, after };
}

/** One page of `items` (sorted by start, then id): those strictly after `after`, at most `limit`, and the next cursor. */
function pageOf<T extends Cursor>(items: T[], { after = null, limit = DEFAULT_LIMIT }: { after?: Cursor | null; limit?: number } = {}) {
    const rest = after ? items.filter(x => cmp(x, after) > 0) : items;
    const page = rest.slice(0, limit);
    return { items: page, nextCursor: rest.length > page.length ? cursorOf(page[page.length - 1]!) : null };
}

// ---- the answer -------------------------------------------------------------------------------------------------------

function defaultSources({ userId, now, events, ended }: { userId: number; now: number; events: FrontArgs['events']; ended: FrontArgs['ended'] | null }): UpcomingSources {
    const B = sportTeamSchedule;
    let logos: ReturnType<typeof sportFront.leagueLogos> | null = null; // the catalogue is read once, if at all
    return {
        follows: () => sportPagePrefs.follows(userId) as Prefs,
        front: (matches) => sportFront.front({ userId, events, ended, now, matches } as FrontArgs),
        fixturesOn: () => { try { return sportsFixtures.enabled(); } catch { return false; } },
        schedule: (league, teamId) => B.scheduleOf(league, teamId, now, { cache: schedules, waitMs: WAIT_MS, nextSeason: true }),
        calendar: (path) => readCalendar(path, now),
        rosterId: (league, name) => B.rosterId(league, name),
        registerImage: (u) => logoCache.registerLogo(u),
        season: (leagues, from, to) => seasonStore.coming(leagues, from, to),
        roster: (league) => { try { return sportsFixtures.teamsOf(league); } catch { return []; } },
        sides: (league) => officialGames.sidesOf(league),
        entryLists: () => sportsDashboard.store().catalog(),
        competitionLogo: (league) => (logos ??= sportFront.leagueLogos(sportsDashboard.store()))(league) ?? null
    };
}

/**
 * C-AC's answer for a signed-in user at `now`. `events`/`ended` as sportFront.front takes them; `query` as parseQuery
 * gives it; `sources` (tests) replaces any of defaultSources' reads. Throws only when the near window does.
 */
async function upcoming({ userId, now = Date.now(), events, ended = null, query = parseQuery(), sources = null }: {
    userId: number; now?: number; events: FrontArgs['events']; ended?: FrontArgs['ended'] | null; query?: UpcomingQuery; sources?: Partial<UpcomingSources> | null;
}) {
    const src = { ...defaultSources({ userId, now, events, ended }), ...(sources || {}) };
    const prefs = src.follows();
    const horizon = now + HORIZON_HOURS * HOUR_MS;
    const matches: Record<string, FollowMatch[]> = {};
    const [front, far] = await Promise.all([
        src.front(matches),
        src.fixturesOn() ? farItems(prefs, { now, horizon, src }) : Promise.resolve({ items: new Map<string, Found>(), complete: true })
    ]);
    // Codex on 1114 (medium): only /front's cards before the horizon are the near window (its next-round cards can be
    // later); past it only the season schedules and calendars answer, so a card there in none of them is left out
    const frontGames = Array.isArray(front.games) ? front.games : [];
    const { scope, league, team } = query;
    if (scope === 'all' && src.fixturesOn()) addSeason(far.items, prefs, { league, horizon, to: league ? null : now + AHEAD_DAYS * 24 * HOUR_MS, src });
    const games = frontGames.filter(g => !(g.start >= horizon));
    const nearIds = new Set(games.map(g => g.id));
    // a far card's competition logo when its read had none: a /front card's of the same league
    const leagueLogos = new Map<string, string>();
    for (const g of frontGames) if (g.competitionLogo && !leagueLogos.has(g.league)) leagueLogos.set(g.league, g.competitionLogo);
    const all: Found[] = [];
    for (const g of games) {
        if (g.status !== 'scheduled') continue;
        all.push({ card: { ...g, source: 'scoreboard', listed: Array.isArray(g.channels) && g.channels.length > 0 },
            names: new Set((matches[g.id] || []).map(m => m.name)) });
    }
    const stored = new Map<string, OfficialGame>();
    for (const { card, names, game } of far.items.values()) {
        if (game) stored.set(card.id, game);
        if (nearIds.has(card.id)) continue; // the near window always wins
        if (card.competitionLogo === null && leagueLogos.has(card.league)) card.competitionLogo = leagueLogos.get(card.league);
        all.push({ card, names });
    }
    const kept = all.filter(({ card, names }) => (scope === 'all' || card.followed === true)
        && (!league || card.league === league) && (!team || names.has(team))).map(x => x.card).sort(cmp);
    const { items, nextCursor } = pageOf(kept, { after: query.after, limit: query.limit });
    return { now, timezone: front.timezone ?? null, spoilerFree: front.spoilerFree === true, horizon, complete: far.complete, items: dressed(items, stored, src), nextCursor };
}

/** Tests: forget the cached schedules and calendars. */
function reset() { schedules.reset(); calendars.reset(); }

export {
    upcoming, parseQuery, pageOf, cursorOf, readCursor, calendarOf, calendarId, calendarSource, scheduleGames,
    readCalendar, reset, fetcher, HORIZON_HOURS, AHEAD_DAYS, WAIT_MS, TTL_MS, PARTIAL_TTL_MS
};
