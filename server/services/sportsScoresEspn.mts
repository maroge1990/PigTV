import { isCricket, CRICKET_GROUPS } from './sportCatalog.mts'; // #195: every cricket league, not only internationals
import { cricketGroupOf, leagueLogo, darkTeamLogo, hexColor } from './sportsFixturesEspn.mts';
import { f1Session } from './sportsFixtures.mts';
import { fetchFeed } from './sportFetch.mts';
import { espnState, edgeKey } from './espnState.mts';
import { stageOf } from './sportStage.mts';
import { undecided } from './officialGames.mts';
import type { Raw } from './sportFetch.mts';

export interface Competitor {
    id: string; name: string; aliases: string[]; logo: string | null;
    abbreviation?: string; shortName?: string; record?: string; color?: string; alternateColor?: string;
}
export type Side = 'home' | 'away' | null;
/** What a sport page reads of a game's status (pageFacts). */
export interface PageFacts {
    key: string; detail: string | null; clock: string | null; period: number | null; sides: Side[];
    situation?: { downDistance: string | null; possession: Side; redZone: boolean };
}
export interface Snapshot {
    state: string; breakLabel?: string; progress: Record<string, number | string>;
    scores: string[] | null; situation: Record<string, Raw> | null; espn?: PageFacts;
}
export interface Venue { name: string; city: string | null }
export interface Circuit { name: string | null; city: string | null; country: string | null }
/** One competition as the score collector stores it (C-O). */
export interface CollectorGame {
    id: string; league: string; start: number; end: number | null; title: string; competitors: Competitor[];
    session: string | null; circuit: Circuit | null; format: string | null; snapshot: Snapshot;
    venue?: Venue | null; players?: string[]; safePlayers?: string[]; competition?: string | null;
    competitionLogo?: string; stage?: string | null;
    /** Its time is not set (a feed's own word, sportFeeds.mts). */
    open?: true;
    fixture?: { end: number | null; locations: (string | null)[]; event?: string | null };
}
/** Dashboard-only ESPN adapter. Never changes the fixture/live-replay classifier. */
const BASE = 'https://site.api.espn.com/apis/site/v2/sports/';
const text = (v: unknown, max = 160) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const id: (v: unknown) => string | null = v => /^(?:[A-Za-z0-9_-]{1,80})$/.test(String(v ?? '')) ? String(v) : null;
/**
 * #347: the collector's card id for one ESPN competition of `source` (`espn:<source>:<competition id>`, as normalize makes
 * it), or null when the competition's id is one it would not take. The sport pages send it as `card` (the C-R card id).
 */
const cardId = (source: string | null | undefined, competitionId: unknown) => (source && id(competitionId) ? `espn:${source}:${id(competitionId)}` : null);
const number: (v: unknown) => number | undefined = v => Number.isFinite(v) && (v as number) >= 0 ? v as number : undefined;
// A team's names as the dashboard's game↔guide join reads them (gameJoin.matchBroadcasts); a bare location is
// not a name unless it is the display name. 0388: also the league page's join (sportPageLeague.mts).
const teamAliases: (team: Raw) => string[] = team => [...new Set(['displayName','shortDisplayName','name','abbreviation'].map(k => text(team?.[k])).filter(a => a && (a.toLowerCase() !== text(team?.location).toLowerCase() || a === text(team?.displayName))))];
function logo(v: Raw) {
    try { const u = new URL(v); return u.protocol === 'https:' && u.hostname === 'a.espncdn.com' ? u.href : null; } catch { return null; }
}
// #272 (0548): C-O's words are espnState's own; a break only with a label C-O lists (another pause is play, as before).
const C_O_BREAKS = new Set(['Stumps', 'Half-time', 'Rain delay', 'Lunch', 'Tea', 'Innings break', 'Intermission', 'Delayed']);
function statusOf(c: Raw, league: string): [string, string?] {
    const { state, breakLabel } = espnState(c.status, { cricket: isCricket(league) });
    if (state === 'break') return C_O_BREAKS.has(breakLabel!) ? ['break', breakLabel!] : ['live'];
    return [state];
}
function safeClock(v: unknown, football: boolean) {
    const s = text(v, 24);
    return (football ? /^\d{1,3}['′]?(?:\+\d{1,2}['′]?)?$/ : /^\d{1,3}(?::\d{2})?(?:\.\d{1,2})?$/).test(s) ? s : undefined;
}
/**
 * #212: a match an International cricket group's series lists that is not the group's by its own international class
 * (a tour match against an A side or a domestic XI, a women's match under the men's group, a series filed under the
 * group before 0397): never the group's card. A match without a class is the series' (the class is unknown).
 */
function misfiled(c: Raw, league: string) {
    if (!CRICKET_GROUPS.includes(league)) return false;
    const group = cricketGroupOf([{ competitions: [c] }]);
    return group !== undefined && group !== league;
}
/** #212: the card ids of a group's answer that are not the group's (misfiled), which the collector forgets. */
function misfiledIds(json: Raw, league: string, source: string): string[] {
    if (!CRICKET_GROUPS.includes(league) || !Array.isArray(json?.events)) return [];
    return (json.events.slice(0, 1000) as Raw[]).flatMap(e => ((Array.isArray(e?.competitions) ? e.competitions.slice(0, 12) : []) as Raw[])
        .filter(c => c && id(c.id) && misfiled(c, league)).map(c => `espn:${source}:${c.id}`));
}
/** #458: the games an answer says are postponed or cancelled, by card id, whether or not the rest of them can be read (a date or a side may be missing then). */
function offIds(json: Raw, league: string, source: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const e of json.events as Raw[]) for (const c of (Array.isArray(e?.competitions) ? e.competitions : []) as Raw[]) {
        const state = c && id(c.id) && !misfiled(c, league) ? statusOf(c, league)[0] : '';
        if (state === 'postponed' || state === 'cancelled') out.set(`espn:${source}:${c.id}`, state);
    }
    return out;
}
/** #458: the games of an answer whose time, or a side, ESPN says is not set (timeValid false, "TBD"). */
function openIds(json: Raw, league: string, source: string): Set<string> {
    const out = new Set<string>();
    for (const e of json.events as Raw[]) for (const c of (Array.isArray(e?.competitions) ? e.competitions : []) as Raw[]) {
        if (!c || !id(c.id) || misfiled(c, league)) continue;
        const type = c.status?.type, sides = (Array.isArray(c.competitors) ? c.competitors : []) as Raw[];
        if ((c.timeValid ?? e.timeValid) === false || /\bTB[ACD]\b/.test(`${type?.detail ?? ''} ${type?.shortDetail ?? ''}`)
            || sides.some(s => s?.team && undecided(s.team.displayName ?? s.team.name))) out.add(`espn:${source}:${c.id}`);
    }
    return out;
}
/** O4: an ESPN venue as { name, city } (city null when ESPN gives none), or null with no name. */
function venueOf(v: Raw): Venue | null {
    const name = text(v?.fullName, 120);
    return name ? { name, city: text(v?.address?.city, 80) || null } : null;
}
/**
 * O4: a competitor's record as ESPN words it (`records[]`' overall entry, type "total", else the first one's
 * `summary`: "7-6", "5-2-3"), or null. Only ESPN's string, never one made here.
 */
function recordOf(t: Raw) {
    const list: Raw[] = Array.isArray(t?.records) ? (t.records as Raw[]).filter(r => r && typeof r === 'object') : [];
    const entry = list.find(r => r.type === 'total') || list[0];
    const summary = text(entry?.summary, 24);
    return /^\d{1,3}(?:-\d{1,3}){1,3}$/.test(summary) ? summary : null;
}
/** The event as sportStage reads it: its own week and season type, else the scoreboard's (its root). */
function stageEvent(e: Raw, json: Raw): Raw {
    const seasonType = e.seasonType ?? e.season ?? json?.season;
    // what the scoreboard calls its season: this event's too only when both are of one type (a list of days can hold two), and of one year (#565)
    const year = Number((e.season ?? e.seasonType)?.year), sameYear = (of: Raw): boolean => !year || !Number(of?.year) || Number(of.year) === year;
    const league0 = json?.leagues?.[0]?.season;
    const boardSeason = [[json?.season, json?.season], [league0?.type, league0]].find(([s, of]) => (s?.slug || s?.name) && Number(s.type) === Number(seasonType?.type) && sameYear(of))?.[0];
    return { ...e, week: e.week ?? json?.week, seasonType, boardSeason };
}
function normalize(json: Raw, league: string, source: string): CollectorGame[] {
    if (!Array.isArray(json?.events) || !/^[a-z-]+\/[a-z0-9._-]+$/i.test(source)) return [];
    const out: CollectorGame[] = [];
    const competitionLogo = leagueLogo(json); // 1.14.0 (C-R): the competition's logo (raw; the card registers it), absent when none
    for (const e of json.events.slice(0, 1000)) {
        if (!e || !Array.isArray(e.competitions)) continue;
        for (const c of e.competitions.slice(0, 12)) {
            if (!c || !id(c.id) || misfiled(c, league)) continue;
            const start = Date.parse(c.date || e.date), parsedEnd = Date.parse(isCricket(league) ? '' : c.endDate || '');
            if (!Number.isFinite(start)) continue;
            // Captured cricket endDate values include day/series envelopes, not reliable match ends.
            // Prefer class card over eventType (first-class matches may say eventType=Test).
            const formatKey=text(c.class?.generalClassCard || c.class?.eventType).toLowerCase().replace(/^(?:women'?s|men'?s)\s+/, '');
            const format=isCricket(league) ? ({test:'test',odi:'odi',t20:'t20',t20i:'t20','first-class':'first-class',fc:'first-class','list a':'list-a',lista:'list-a'}[formatKey] || null) : null;
            const session = (league === 'F1' ? f1Session(c.type?.abbreviation)?.label : null) as string | null;
            if (league === 'F1' && !session) continue;
            const raw: Raw[] = Array.isArray(c.competitors) ? c.competitors : [];
            const sides = raw.filter(t => t?.team && id(t.team.id ?? t.id)).slice(0, 2);
            if (league !== 'F1' && sides.length !== 2) continue;
            const competitors = league === 'F1' ? [] : sides.map(t => ({
                id: id(t.team.id ?? t.id), name: text(t.team.displayName || t.team.name),
                aliases: teamAliases(t.team),
                // #334 (C-O additive): ESPN's team code ("ARI"), what a score bug shows; absent when ESPN gives none
                ...(text(t.team.abbreviation, 12) ? { abbreviation: text(t.team.abbreviation, 12) } : {}),
                // L5 (C-O additive, 1.6.2): ESPN's short team name ("Eagles", "Man City"); absent when ESPN gives none
                ...(text(t.team.shortDisplayName, 40) ? { shortName: text(t.team.shortDisplayName, 40) } : {}),
                // #223: a team schedule's competitors carry `logos`, not `logo`. #425 (1.19.0): ESPN's dark-background
                // variant first when `logos` has one (a scoreboard's `logo` is the default crest, black for some clubs)
                logo: darkTeamLogo(t.team) || logo(t.team.logo) || (Array.isArray(t.team.logos) ? logo(t.team.logos[0]?.href) : null),
                // O4 (C-O/C-R additive): ESPN's own record line ("7-6"), absent when ESPN gives none
                ...(recordOf(t) ? { record: recordOf(t)! } : {}),
                // #421 (C-O/C-R additive, 1.19.0): ESPN's team colours, six hex digits; absent when ESPN gives none
                ...(hexColor(t.team.color) ? { color: hexColor(t.team.color)! } : {}),
                ...(hexColor(t.team.alternateColor) ? { alternateColor: hexColor(t.team.alternateColor)! } : {})
            })) as Competitor[];
            if (competitors.some(t => !t.name) || (competitors.length && competitors[0]!.id === competitors[1]!.id)) continue;
            const [state, breakLabel] = statusOf(c, league);
            const progress: Record<string, number | string> = {}, situation: Record<string, Raw> = {};
            let scores: string[] | null = null;
            if (league !== 'F1' && !['scheduled','unknown'].includes(state)) {
                const values = sides.map(t => text(t.score, 80));
                if (isCricket(league)) {
                    // #235: ESPN adds the chase's target ("283 (45.5/50 ov, target 358)") and a side yet to bat has no score;
                    // either made the whole score null. The target is dropped, an empty side kept; nothing else passes.
                    const kept = values.map(s => s.replace(/,?\s*target\s+\d{1,4}/i, '').replace(/\(\s*\)/g, '').trim());
                    if (kept.every(s => s === '' || /^[\d\s/&().ovad]+$/i.test(s)) && kept.some(Boolean)) scores = kept;
                } else if (values.every(s => /^\d{1,4}$/.test(s))) scores = values;
                const clock = safeClock(c.status?.displayClock, source.startsWith('soccer/'));
                if (clock !== undefined && !isCricket(league) && league !== 'MLB') progress.clock = clock;
                const period = number(c.status?.period);
                if (period !== undefined) progress.period = period;
                if (league === 'MLB') {
                    const half=/^(top|bottom|mid|end)\b/i.exec(c.status?.type?.detail || '');
                    if(half) progress.half=half[1]!.toLowerCase();
                    else if(typeof c.situation?.isTopInning==='boolean') progress.half=c.situation.isTopInning?'top':'bottom';
                }
                if (isCricket(league)) {
                    const day = text(c.status?.session, 24);
                    if (/^Day \d{1,2}$/i.test(day)) progress.day = day;
                    situation.innings = sides.map(t => ((Array.isArray(t.linescores) ? t.linescores : []) as Raw[])
                        .filter(r => r?.isBatting === true).slice(0, 4).map(r => ({ runs:number(r.runs), wickets:number(r.wickets), overs:String(r.overs ?? ''), current:r.isCurrent === 1 || r.isCurrent === true })));
                    const current = (situation.innings.flat() as Raw[]).find(r => r.current);
                    if (current && /^\d{1,3}(?:\.[0-5])?$/.test(current.overs)) progress.overs = current.overs;
                }
                if (league === 'NFL' && c.situation) {
                    for (const key of ['down','distance','yardLine']) if (number(c.situation[key]) !== undefined) situation[key] = c.situation[key];
                    if (id(c.situation.possession)) situation.possession = id(c.situation.possession);
                }
                if (league === 'MLB' && c.situation) {
                    for (const key of ['balls','strikes','outs']) if (number(c.situation[key]) !== undefined) situation[key] = c.situation[key];
                    for (const key of ['onFirst','onSecond','onThird','isTopInning']) if (typeof c.situation[key] === 'boolean') situation[key] = c.situation[key];
                }
            }
            // #197: an F1 session's entry list by name (never its order: a result), what a followed driver is found by
            // (sportCards.followMatchesFor)
            const players = league === 'F1' ? [...new Set(raw.map(t => text(t?.athlete?.displayName, 80)).filter(Boolean) as string[])].sort((a, b) => a.localeCompare(b)) : [];
            // #272 (D-1): what the guide's live/replay classifier reads of a game (sportsFixtures.snapshot), which the card's
            // own fields leave out: ESPN's end as given (a cricket match's days, an F1 weekend's end), each side's town and an F1
            // session's event name (its place).
            const espnEnd = Date.parse(c.endDate || e.endDate || '');
            const fixture = { end: Number.isFinite(espnEnd) ? espnEnd : null, locations: sides.map(t => text(t.team.location) || null),
                ...(league === 'F1' ? { event: text(e.name || e.shortName) || null } : {}) };
            out.push({ id:`espn:${source}:${c.id}`, league, start, end:Number.isFinite(parsedEnd) ? parsedEnd : null, ...(players.length ? { players } : {}), fixture,
                // #195: an International cricket group's series name, which says whether it is an ICC event (sportGroups.mts).
                ...(league === 'Cricket' || league === "Women's Cricket" || league === 'Other cricket' ? { competition: text(json.leagues?.[0]?.name, 120) || null } : {}),
                ...(competitionLogo ? { competitionLogo } : {}),
                // 1.4.0 (C-O/C-Z additive): the game's stage in ESPN's words ("3rd Test", "Round 20"), absent when none
                // Codex round 1 on 1.4.0 (medium): a scoreboard gives its week and season at its root (NFL), the event's own first
                ...(league !== 'F1' && stageOf(stageEvent(e, json), c, source) ? { stage: stageOf(stageEvent(e, json), c, source) } : {}),
                format, title:league === 'F1' ? text(e.name) : competitors.map(t => t.name).join(' v '), competitors, session,
                circuit:league === 'F1' ? { name:text(e.circuit?.fullName), city:text(e.circuit?.address?.city), country:text(e.circuit?.address?.country) } : null,
                // O4 (C-O/C-R additive): the competition's ground, ESPN's words: { name, city|null }, null when ESPN names none
                venue:venueOf(c.venue),
                snapshot:{ state, ...(breakLabel ? { breakLabel } : {}), progress, scores, situation:Object.keys(situation).length ? situation : null,
                    espn:pageFacts(c, league, source, sides) }
            });
        }
    }
    return out;
}
/**
 * #272 (batch D): what a sport page reads of a game's status, beside C-O's own words, so a page shows the collector's
 * (delayed) state in its own (sportPageState.mts): espnState's edge key read as the page reads it (baseball: the end of an
 * inning is play), ESPN's detail line, clock and period as given, and which side is home (the order of `scores`).
 */
function pageFacts(c: Raw, league: string, source: string, sides: Raw[]): PageFacts {
    const t = c.status?.type || {};
    return { key: edgeKey(espnState(c.status, { cricket: isCricket(league), baseball: source.startsWith('baseball/') })),
        detail: text(t.shortDetail, 80) || text(t.detail, 80) || null, clock: text(c.status?.displayClock, 24) || null,
        period: number(c.status?.period) ?? null, sides: sides.map(x => (x.homeAway === 'home' || x.homeAway === 'away' ? x.homeAway : null)),
        ...(league === 'NFL' && c.situation ? { situation: nflSituation(c.situation, sides) } : {}) };
}
/** The NFL page's down-and-distance line, the side in possession (home/away) and the red zone (C-Q `situation`). */
function nflSituation(sit: Raw, sides: Raw[]): NonNullable<PageFacts['situation']> {
    const holder = sides.find(x => String(x?.id) === String(sit.possession) || String(x?.team?.id) === String(sit.possession));
    return { downDistance: text(sit.downDistanceText, 80) || text(sit.shortDownDistanceText, 80) || null,
        possession: holder?.homeAway === 'home' || holder?.homeAway === 'away' ? holder.homeAway : null, redZone: sit.isRedZone === true };
}
// The collector's words for the one fetch's refusals (its throw shape, sportsDashboard.fetchOnce).
const WORDS: Record<string, string> = { 'host not allowed': 'Invalid score source', 'answer too large': 'Score response too large' };
/**
 * The score collector's (and follow suggestions') way of asking: the JSON, or a throw with `.status`, `.retryAfter` and
 * `.hostBackoffRecorded` (the cooldown already saw the answer, so the collector does not record it twice). The request
 * itself is the one sport fetch (sportFetch.mts, #272); 8 s and 2 MB unless the caller says (individual leagues: 6 MB).
 */
async function fetchJson(url: string, { signal, maxBytes = 2 * 1024 * 1024, onParsed, own5xx }: { signal?: AbortSignal | undefined; maxBytes?: number; onParsed?: ((bytes: number, ms: number) => void) | undefined; own5xx?: boolean } = {}): Promise<Raw> {
    const r = await fetchFeed(url, { signal, maxBytes, onParsed, own5xx, timeoutMs: 8000 });
    if (r.ok) return r.json;
    if (r.status) throw Object.assign(new Error('Score source unavailable'), { status: r.status, retryAfter: r.retryAfter, hostBackoffRecorded: r.recorded });
    throw new Error(WORDS[r.error!] || r.error);
}
/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { fetchJson };
const fetchJsonExport = (...args: Parameters<typeof fetchJson>) => stubs.fetchJson(...args);
export {
    BASE, normalize, misfiledIds, offIds, openIds, fetchJsonExport as fetchJson, teamAliases, cardId
};
