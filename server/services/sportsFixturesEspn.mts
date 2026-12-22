/**
 * ESPN's free public scoreboard JSON (0161+), the provider services/sportsFixtures.mts uses for
 * real kickoff/session times: this is where sportsClassify.resolveLive's fixture rule gets its
 * ground truth from, instead of guessing live vs replay from the guide alone.
 *
 * Verified 28 Sept 2026, no key needed:
 *   https://site.api.espn.com/apis/site/v2/sports/{path}/scoreboard  (?dates=YYYYMMDD, one UTC day)
 *   https://site.api.espn.com/apis/site/v2/sports/{path}/teams      (a league's roster; 404 for a
 *     cricket league id - cricket's own scoreboard responses carry a `teams` array instead, which
 *     fetchScoreboard also collects, so sportsFixtures.mts always has a teams fallback)
 *   https://site.api.espn.com/apis/site/v2/sports/cricket/scorepanel (today's active cricket
 *     series, with their league ids - how international Tests/ODIs/T20Is, which have no fixed
 *     league id, are found at all)
 *
 * This is an unofficial, undocumented feed: every field is read defensively (optional; the wrong
 * shape is just ignored) and nothing here ever throws - a failure comes back as { ok: false,
 * error }, so one bad day or one league's outage can never take the whole refresh down, let alone
 * a request.
 *
 * Provider-shaped (fetchScoreboard / fetchTeams / discoverCricketSeries) on purpose: a second
 * source can be added to sportsFixtures.mts later without either module changing shape.
 */

const BASE = 'https://site.api.espn.com/apis/site/v2/sports';
const TIMEOUT_MS = 10000;
import { fetchFeed } from './sportFetch.mts';

export type Raw = any; // an untrusted feed's JSON, checked where it is read
export interface TeamFields {
    id: string | null; displayName: string | null; shortDisplayName: string | null; name: string | null;
    location: string | null; abbreviation: string | null; logo: string | null;
    logoDark?: boolean; color?: string; alternateColor?: string;
}
/** One competition of a scoreboard; `source` is the ESPN path, added by the fixture refresh. */
export interface FixtureRecord {
    id: string; eventName: string | null; sessionAbbr: string | null; start: number; end: number | null;
    teams: TeamFields[] | null; competitionLogo?: string; source?: string;
}
export interface CricketSeries { id: string; name: string | null; group: string | null }

/** `{ ok, json }` | `{ ok: false, error }`: the one sport fetch (sportFetch.mts, #272): allow-list, size cap, no redirect,
 * the shared ESPN cooldown while the collector is on. The fixture refresh and the four page builders ask through it. */
const getJson = (url: string, timeoutMs = TIMEOUT_MS) => fetchFeed(url, { timeoutMs });

const pad2 = (n: number) => String(n).padStart(2, '0');
/** YYYYMMDD (UTC) for every day a [fromMs, toMs] window touches, ESPN's ?dates= unit. */
function datesFor(fromMs: number, toMs: number) {
    const out: string[] = [];
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return out;
    const start = new Date(fromMs);
    const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
    const end = new Date(toMs);
    let guard = 0;
    while (cursor.getTime() <= end.getTime() && guard++ < 200) {
        out.push(`${cursor.getUTCFullYear()}${pad2(cursor.getUTCMonth() + 1)}${pad2(cursor.getUTCDate())}`);
        cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return out;
}

/**
 * #425 (1.19.0): a team's ESPN badge for a dark surface: the `logos` entry ESPN marks `rel` "dark" (a crest drawn for dark
 * backgrounds: Swansea's black crest gets a light outline) when it gives one, else null. Only an https a.espncdn.com address.
 */
function darkTeamLogo(team: Raw): string | null {
    const dark = ((Array.isArray(team?.logos) ? team.logos : []) as Raw[])
        .find(l => l && typeof l.href === 'string' && Array.isArray(l.rel) && l.rel.includes('dark'));
    if (!dark) return null;
    try { const u = new URL(dark.href); return u.protocol === 'https:' && u.hostname === 'a.espncdn.com' ? u.href : null; } catch { return null; }
}

/**
 * #213: a team's ESPN badge (`logo`, else the first of `logos`), only an https a.espncdn.com address; else null.
 * #425 (1.19.0): ESPN's dark-background variant first, where `logos` has one (every card and tile is a dark surface).
 */
function teamLogo(team: Raw): string | null {
    const dark = darkTeamLogo(team);
    if (dark) return dark;
    for (const v of [team.logo, Array.isArray(team.logos) ? team.logos[0]?.href : null]) {
        if (typeof v !== 'string') continue;
        try { const u = new URL(v); if (u.protocol === 'https:' && u.hostname === 'a.espncdn.com') return u.href; } catch { /* not a URL */ }
    }
    return null;
}

/**
 * 1.14.0 (C-R additive): a scoreboard answer's competition logo (`leagues[0].logos`): the first whose `rel` says "default"
 * and not "dark", else the first with an href; only an https a.espncdn.com address, else null. Never sent raw to a client:
 * the C-R card carries it through the logo cache (sportFront.withRecordings).
 */
function leagueLogo(json: Raw): string | null {
    const logos: Raw[] = Array.isArray(json?.leagues?.[0]?.logos) ? (json.leagues[0].logos as Raw[]).filter(l => l && typeof l.href === 'string') : [];
    const rel: (l: Raw) => Raw = l => (Array.isArray(l.rel) ? l.rel : []);
    const pick = logos.find(l => rel(l).includes('default') && !rel(l).includes('dark')) || logos[0];
    return pick ? teamLogo({ logo: pick.href }) : null;
}

/** #421 (1.19.0): an ESPN team colour ("1d428a", any case, an optional "#") as six lower-case hex digits; else null. */
function hexColor(v: unknown): string | null {
    if (typeof v !== 'string') return null;
    const m = /^#?([0-9a-f]{6})$/i.exec(v.trim());
    return m ? m[1]!.toLowerCase() : null;
}
/** A team/athlete-competitor's name fields, as far as they exist, (#213) its badge for a follow without a card and (#223) its id. */
function teamFields(team: Raw): TeamFields | null {
    if (!team || typeof team !== 'object') return null;
    const out: TeamFields = {
        // #223: ESPN's team id, what the collector asks a followed team's own schedule by
        id: /^\d{1,12}$/.test(String(team.id ?? '')) ? String(team.id) : null,
        displayName: typeof team.displayName === 'string' ? team.displayName : null,
        shortDisplayName: typeof team.shortDisplayName === 'string' ? team.shortDisplayName : null,
        name: typeof team.name === 'string' ? team.name : null,
        location: typeof team.location === 'string' ? team.location : null,
        abbreviation: typeof team.abbreviation === 'string' ? team.abbreviation : null,
        logo: teamLogo(team),
        // #425 (1.19.0): the badge is ESPN's dark-background variant (the dashboard prefers it to a scoreboard's default)
        ...(darkTeamLogo(team) ? { logoDark: true } : {}),
        // #421 (1.19.0, Codex R1): ESPN's team colours, kept for the schedule-only cards (sportsFixtures.scheduleGames)
        ...(hexColor(team.color) ? { color: hexColor(team.color)! } : {}),
        ...(hexColor(team.alternateColor) ? { alternateColor: hexColor(team.alternateColor)! } : {})
    };
    return out.displayName || out.shortDisplayName || out.name || out.abbreviation ? out : null;
}

/** One ESPN "competition" (a whole event, or one of an F1 event's sessions) -> a plain record, or null. */
function competitionRecord(event: Raw, comp: Raw): FixtureRecord | null {
    if (!comp || typeof comp !== 'object') return null;
    const start = Date.parse(comp.date || (event && event.date) || '');
    if (!Number.isFinite(start)) return null;
    const end = Date.parse(comp.endDate || (event && event.endDate) || '');
    const competitors = Array.isArray(comp.competitors) ? comp.competitors : [];
    const teams = (competitors as Raw[]).map(c => teamFields(c && c.team)).filter(Boolean).slice(0, 2) as TeamFields[];
    const id = String((comp.id != null ? comp.id : event && event.id) || '');
    if (!id) return null;
    return {
        id,
        eventName: (event && (event.name || event.shortName)) || null,
        sessionAbbr: (comp.type && typeof comp.type === 'object' && typeof comp.type.abbreviation === 'string') ? comp.type.abbreviation : null,
        start,
        end: Number.isFinite(end) ? end : null,
        teams: teams.length === 2 ? teams : null
    };
}

/** Every competition in an ESPN scoreboard payload (one event = one record, or several for F1's per-session competitions). */
function recordsFromScoreboard(json: Raw): FixtureRecord[] {
    const events = Array.isArray(json && json.events) ? json.events : [];
    const out: FixtureRecord[] = [];
    const competitionLogo = leagueLogo(json); // 1.14.0 (C-R): the competition's logo, kept with each game when ESPN gives one
    for (const event of events) {
        const comps = Array.isArray(event && event.competitions) && event.competitions.length ? event.competitions : [event];
        for (const comp of comps) {
            const rec = competitionRecord(event, comp);
            if (rec) out.push(competitionLogo ? { ...rec, competitionLogo } : rec);
        }
    }
    return out;
}

/** Every team named anywhere in a scoreboard payload (its own `teams` array, cricket's style, plus every competitor), deduplicated. */
function teamsFromScoreboard(json: Raw): TeamFields[] {
    const byKey = new Map<string, TeamFields>();
    const add = (raw: Raw) => {
        const t = teamFields(raw);
        if (!t) return;
        const key = (t.displayName || t.abbreviation || '').toLowerCase();
        if (key && !byKey.has(key)) byKey.set(key, t);
        else if (key && !byKey.get(key)!.logo && t.logo) byKey.get(key)!.logo = t.logo; // #213: a badge from either list
    };
    for (const t of Array.isArray(json && json.teams) ? json.teams : []) add(t);
    for (const event of Array.isArray(json && json.events) ? json.events : []) {
        for (const comp of Array.isArray(event && event.competitions) ? event.competitions : []) {
            for (const c of Array.isArray(comp && comp.competitors) ? comp.competitors : []) add(c && c.team);
        }
    }
    return [...byKey.values()];
}

/**
 * Every competition ESPN reports for `leaguePath` over [fromMs, toMs] (one request per UTC day
 * touched - the API's own unit). -> { ok, complete, records, teams, error }; `error` is set only
 * when every day failed. A day that fails is just skipped, so one bad day never loses the others,
 * but S5 (0248): `complete` is false then - what it has is not the whole window, so the caller
 * must not treat a game's absence from it as ESPN's answer. A day whose answer has no `events`
 * list (a malformed success) counts as failed.
 */
async function fetchScoreboard(leaguePath: string, fromMs: number, toMs: number, { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<{
    ok: boolean; complete?: boolean; records?: FixtureRecord[]; teams?: TeamFields[]; error?: string | undefined;
}> {
    const days = datesFor(fromMs, toMs);
    const records = new Map<string, FixtureRecord>(); // id + session -> record
    const teams = new Map<string, TeamFields>();
    let anyOk = false;
    let failed = 0;
    let lastError: string | undefined = 'no dates to fetch';
    for (const day of days) {
        const { ok, json, error } = await getJson(`${BASE}/${leaguePath}/scoreboard?dates=${day}`, timeoutMs);
        if (!ok) { lastError = error; failed++; continue; }
        if (!json || !Array.isArray(json.events)) { lastError = 'not a scoreboard'; failed++; continue; }
        anyOk = true;
        for (const rec of recordsFromScoreboard(json)) records.set(`${rec.id}\u0001${rec.sessionAbbr || ''}`, rec);
        for (const t of teamsFromScoreboard(json)) teams.set((t.displayName || t.abbreviation || '').toLowerCase(), t);
    }
    if (!anyOk) return { ok: false, error: lastError! };
    return { ok: true, complete: failed === 0, records: [...records.values()], teams: [...teams.values()], ...(failed ? { error: lastError! } : {}) };
}

/** A league's roster from its dedicated /teams endpoint (cricket league ids 404 here - see fetchScoreboard's own fallback). */
async function fetchTeams(leaguePath: string, { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<{ ok: boolean; teams?: TeamFields[]; error?: string | undefined }> {
    const { ok, json, error } = await getJson(`${BASE}/${leaguePath}/teams`, timeoutMs);
    if (!ok) return { ok: false, error };
    const leagues = (json && json.sports && json.sports[0] && json.sports[0].leagues) || [];
    const teams: TeamFields[] = [];
    for (const lg of leagues) {
        for (const entry of Array.isArray(lg && lg.teams) ? lg.teams : []) {
            const t = teamFields(entry && entry.team);
            if (t) teams.push(t);
        }
    }
    return { ok: true, teams };
}

/**
 * Today's active cricket series (ESPN's homepage "scorepanel"), each with its own league id -
 * international cricket has no fixed one, unlike IPL (8048) and Big Bash (8044), so this is how
 * a Test/ODI/T20I series is found at all. Bounded to a sane number of series by the caller.
 */
/**
 * #195 (D-41): which International cricket group a scorepanel series belongs to, from its matches' international class
 * (ESPN: 1-3 men's Test, ODI, T20I; 8-10 women's): 'Cricket', "Women's Cricket", or null (domestic, franchise, A teams,
 * youth), which no group takes.
 */
function cricketGroupOf(events: Raw): string | null | undefined {
    let known = false;
    for (const e of Array.isArray(events) ? events : []) {
        const raw = e?.competitions?.[0]?.class?.internationalClassId;
        if (raw === undefined || raw === null || raw === '' || !Number.isFinite(Number(raw))) continue;
        known = true;
        const id = Number(raw);
        if ([1, 2, 3].includes(id)) return 'Cricket';
        if ([8, 9, 10].includes(id)) return "Women's Cricket";
    }
    // 0400 (Codex round 1, high): no class at all is unknown (undefined), not "no group" (null): discovery is then
    // incomplete, so the groups keep their stored games rather than replacing them with a partial answer.
    return known ? null : undefined;
}

async function discoverCricketSeries({ timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<{ ok: boolean; series?: CricketSeries[]; complete?: boolean; error?: string | undefined }> {
    const { ok, json, error } = await getJson(`${BASE}/cricket/scorepanel`, timeoutMs);
    if (!ok) return { ok: false, error };
    // R-S5 (0255): only a scorepanel (a list of scores, possibly empty) can say "no active series";
    // anything else is a failed discovery, never an authoritative empty one.
    if (!json || typeof json !== 'object' || !Array.isArray(json.scores)) return { ok: false, error: 'not a cricket scorepanel' };
    // R4-S1 (0258): and every entry must say which series it is. An entry that cannot (not an
    // object, leagues not a list, a league without an id) may be a series that exists, so it makes
    // the discovery partial - all of them, failed - never "no such series".
    const out: CricketSeries[] = [];
    const seen = new Set<string>();
    let unreadable = 0;
    let unclassified = 0;
    for (const s of json.scores) {
        if (!s || typeof s !== 'object' || !Array.isArray(s.leagues)) { unreadable++; continue; }
        for (const lg of s.leagues) {
            const id = lg && typeof lg === 'object' && lg.id != null && String(lg.id) !== '' ? String(lg.id) : null;
            if (!id) { unreadable++; continue; }
            if (seen.has(id)) continue;
            seen.add(id);
            const group = cricketGroupOf(s.events);
            if (group === undefined) unclassified++;
            out.push({ id, name: lg.name || null, group: group ?? null });
        }
    }
    if (unreadable && !out.length) return { ok: false, error: `cricket scorepanel unreadable (${unreadable} entries)` };
    if (unreadable) return { ok: true, series: out, complete: false, error: `${unreadable} cricket scorepanel entries unreadable` };
    if (unclassified) return { ok: true, series: out, complete: false, error: `${unclassified} cricket series without an international class` };
    return { ok: true, series: out, complete: true };
}

export const name = 'espn';
export {
    leagueLogo, teamLogo, darkTeamLogo, hexColor, getJson, fetchScoreboard, fetchTeams, discoverCricketSeries,
    cricketGroupOf, datesFor, recordsFromScoreboard, teamsFromScoreboard
};
