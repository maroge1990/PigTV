/**
 * ESPN's free public scoreboard JSON (0161+), the provider services/sportsFixtures.mts uses for
 * real kickoff/session times: this is where sportsClassify.resolveLive's fixture rule gets its
 * ground truth from, instead of guessing live vs replay from the guide alone.
 *
 * Verified 28 Sept 2026, no key needed:
 *   https://site.api.espn.com/apis/site/v2/sports/{path}/scoreboard  (?dates=YYYYMMDD, one UTC day)
 *   https://site.api.espn.com/apis/site/v2/sports/{path}/teams      (a league's roster; 404 for a
 *     cricket league id - cricket's own scoreboard responses carry a `teams` array instead:
 *     teamsFromScoreboard)
 *   https://site.api.espn.com/apis/site/v2/sports/cricket/scorepanel (today's active cricket
 *     series, with their league ids - how international Tests/ODIs/T20Is, which have no fixed
 *     league id, are found at all)
 *
 * This is an unofficial, undocumented feed: every field is read defensively (optional; the wrong
 * shape is just ignored) and nothing here ever throws - a failure comes back as { ok: false,
 * error }, so one bad day or one league's outage can never take the whole refresh down, let alone
 * a request.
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
/** A row of sport_fixtures, as older builds' fixture refresh stored one competition; `source` is the ESPN path (#282). */
export interface FixtureRecord {
    id: string; eventName: string | null; sessionAbbr: string | null; start: number; end: number | null;
    teams: TeamFields[] | null; competitionLogo?: string; source?: string;
}

/** `{ ok, json }` | `{ ok: false, error }`: the one sport fetch (sportFetch.mts, #272): allow-list, size cap, no redirect,
 * the shared ESPN cooldown while the collector is on. The roster read and the four page builders ask through it. */
const getJson = (url: string, timeoutMs = TIMEOUT_MS) => fetchFeed(url, { timeoutMs });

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
        // #421 (1.19.0, Codex R1): ESPN's team colours, kept with its roster
        ...(hexColor(team.color) ? { color: hexColor(team.color)! } : {}),
        ...(hexColor(team.alternateColor) ? { alternateColor: hexColor(team.alternateColor)! } : {})
    };
    return out.displayName || out.shortDisplayName || out.name || out.abbreviation ? out : null;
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

/** A league's roster from its dedicated /teams endpoint (cricket league ids 404 here - see teamsFromScoreboard). */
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
    // 0400 (Codex round 1, high): no class at all is unknown (undefined), not "no group" (null): the collector's discovery is then
    // incomplete, so the groups keep their stored games rather than replacing them with a partial answer.
    return known ? null : undefined;
}

export const name = 'espn';
export {
    leagueLogo, teamLogo, darkTeamLogo, hexColor, getJson, fetchTeams,
    cricketGroupOf, teamsFromScoreboard
};
