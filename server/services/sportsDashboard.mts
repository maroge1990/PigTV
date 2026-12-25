/** The score collector and its store. Network collection is separate from requests and ordinary sport classification. */
import * as fixtures from './sportsFixtures.mts';
import * as espn from './sportsScoresEspn.mts';
import { createStore } from './sportsDashboardStore.mts';
import { isCricket, CRICKET_GROUPS, OTHER_CRICKET } from './sportCatalog.mts';
import { cricketGroupOf, teamsFromScoreboard } from './sportsFixturesEspn.mts';
import * as individual from './sportIndividual.mts';
import * as feeds from './sportFeeds.mts';
import * as requestPolicy from './espnRequestPolicy.mts';
import * as cost from './sportCollectorCost.mts';
import * as sportDemand from './sportDemand.mts'; // #272: the rule is shared with the event-list rebuild and the fixture refresh
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as logoCache from './logoCache.mts';
import * as sqlite from '../db/sqlite.mts';
import * as sportsDashboardResponse from './sportsDashboardResponse.mts';
import * as fixtureWatch from './fixtureWatch.mts';
import * as seasonStore from './seasonStore.mts';
import * as officialGames from './officialGames.mts';
import type { Db } from '../db/types.mts';
import type { Coverage, FeedGame, GameMeta, Store } from './sportsDashboardStore.mts';
import { MOTOR, norm } from './gameJoin.mts';
import { BREAK_POLL, followMatchesFor, fixedCricketSeries, strayGroupCard } from './sportCards.mts';

type Raw = any; // an untrusted feed's JSON (or what a module not yet typed returns), checked where it is read

const H = 3600000;
export interface CollectorOptions {
    store: Store; fetchJson?: typeof espn.fetchJson; leagues?: () => Set<string>; clock?: () => number; enabled?: () => unknown;
    followed?: () => Map<string, Set<string>>; roster?: (league: string) => Raw;
    feedGames?: (league: string, o: { now: number }) => Promise<Raw>; recordFeed?: typeof fixtures.recordFeed;
    busy?: () => unknown; every?: (fn: () => void, ms: number) => Raw; windowDemand?: () => unknown;
    onCoverage?: (league: string) => void;
    /** #458: read whole seasons too (seasonStore.mts; the server's own collector). */
    season?: boolean;
    /** #458: after each pass, every league wanted and when its days ahead were last read (null: no answer held). */
    onReads?: (reads: Map<string, number | null>, now: number) => unknown;
}
export interface Collector { refresh(): Promise<void>; start(): void; liveGames(): boolean; stop(): void }
export interface Cadence { everySec: number | null; why: string }

// 0381 (D-39): the score collector runs whenever ESPN fixtures are on (PIGTV_SPORT_FIXTURES), for the Sport front page and
// its score preferences. It has no switch of its own.
const collectorEnabled = () => fixtures.enabled();
function utcDates(now: number) {
    const out: string[]=[];
    const start=new Date(now);start.setUTCHours(0,0,0,0);
    for(let d=start.getTime();d<=now+72*H;d+=24*H) out.push(new Date(d).toISOString().slice(0,10).replaceAll('-',''));
    return out;
}
const REQUESTS_PER_TICK = 12;
// #218: how far ahead, and how often, a league with nothing within the 72-hour window is asked for its next round.
const AHEAD_TTL = 6 * H, AHEAD_DAYS = 11;
// #223: how often a followed team with no game ahead in the catalogue is asked for its own schedule.
const TEAM_TTL = 6 * H;
const CATALOG_RESERVE = 3;
// #238: the collector fetched every 30 s day and night (~1.9 GB a day on production) whether or not anyone looked. It
// keeps that pace only while someone has asked for a sport page in the last 5 minutes, or a recording is running (its
// end can follow the game's, #217); otherwise it fetches every 5 minutes, enough for Top Shelf and the first request.
const BUSY_TICK_MS = 30000, QUIET_TICK_MS = 5 * 60000;
// #261 (0500): with nobody looking, a game in play or within an hour of its start is still fetched every minute, so the
// first look after a quiet spell finds its score already older than the score delay (90 s by default) and shows it at
// once. Only what is due is fetched (each URL keeps its own lifetime): the hot games' scoreboards, as at the busy pace.
const LIVE_QUIET_TICK_MS = 60000;
const demand = sportDemand.demand;
/** A client asked for a sport page: the busy pace for 5 minutes, and after a quiet spell a fetch at once. */
function noteLook(now = Date.now()): void {
    const quiet = sportDemand.noteLook(now);
    if (quiet && runtime) runtime.refresh().catch(() => {});
}
/** For Status: how often the collector fetches now, and why. */
function cadence(now = Date.now()): Cadence {
    if (!collectorEnabled()) return { everySec: null, why: 'off' };
    const why = demand(now);
    if (why) return { everySec: BUSY_TICK_MS / 1000, why };
    if (runtime?.liveGames()) return { everySec: LIVE_QUIET_TICK_MS / 1000, why: 'a game is on or due' };
    return { everySec: QUIET_TICK_MS / 1000, why: 'nobody looking' };
}
function createCollector({store,fetchJson=espn.fetchJson,leagues=()=>fixtures.neededLeagues(),clock=Date.now,enabled:isEnabled=collectorEnabled,
    followed=()=>sportPagePrefs.allTeams(),roster=league=>fixtures.teamsOf(league),
    feedGames=(league,o)=>feeds.games(league,{...o,registerImage:logoCache.registerLogo}),recordFeed=fixtures.recordFeed,
    busy=()=>demand(clock())!==null,every=(fn,ms)=>setInterval(fn,ms),windowDemand=()=>sportDemand.loopDemand(clock())!==null,
    onCoverage=()=>{},onReads=()=>{},season=false}: CollectorOptions={} as CollectorOptions): Collector {
    /** A feed answer held: its JSON, when it came and (#272) the games it lists, per league and source. */
    interface Held { json: Raw; observedAt: number; asked: number; ids?: Map<string, string[]> }
    interface Entry { data: Held | null; attemptAt: number; nextAt: number; failures: number }
    interface ReadOptions { cold?: boolean; maxCold?: number; maxBytes?: number | undefined }
    interface Job { league: string; source: string; date: string; url: string; hot: boolean; warm: boolean; ttl?: number }
    interface Candidate { game: FeedGame; priority: number; observedAt: number }
    let running: Promise<void> | null = null, timer: Raw = null, stopped = false, remaining = 0, deadline = 0, coldRequests = 0, current: cost.Tick | null = null, lastRun = -Infinity, liveGames = false;
    const cache = new Map<string, Entry>(), controller = new AbortController(), recordedFeeds = new WeakSet<object>();
    // #458: which answers the official games have already (per league and source they were read for), and a feed's own number
    const told = new WeakMap<object, Set<string>>(), feedAsked = new WeakMap<object, number>();
    let seasonSources: [string, string][] = []; // the season store's, as the last pass had them (the first one's reads start with the tours')
    const coverageWritten = new Map<string, string>(); // league -> the last coverage row written (#272: written only on a change)
    // ESPN groups scoreboards by US Eastern date, so a game after 00:00Z is listed under the previous
    // UTC date's URL. Remember which query date returned each game and poll that one while it is hot.
    const listedOn = new Map<string, string>();
    // #197: one URL can serve two leagues (ATP's feed: Grand Slams and ATP Tour): a second read while the first is in
    // flight waits for it rather than asking again.
    const inFlight = new Map<string, Promise<Held | null>>();
    function read(url: string, ttl: number, options: ReadOptions = {}): Promise<Held | null> {
        if (!inFlight.has(url)) inFlight.set(url, fetchOnce(url, ttl, options).finally(() => inFlight.delete(url)));
        return inFlight.get(url)!;
    }
    async function fetchOnce(url: string, ttl: number, { cold = false, maxCold = Infinity, maxBytes }: ReadOptions = {}): Promise<Held | null> {
        if (stopped) return null;
        const old = cache.get(url), now = clock();
        if (old && now < old.nextAt) return old.data;
        if (remaining <= 0 || now >= deadline || requestPolicy.blocked(now) || (cold && coldRequests >= maxCold)) return null;
        remaining--;
        if (cold) coldRequests++;
        try {
            const counting = current; // #29: this tick's counters, whichever tick reads the answer
            const asked = store.nextRead();
            const data = await fetchJson(url, {signal: controller.signal, ...(maxBytes ? {maxBytes} : {}), onParsed: (bytes: number, ms: number) => counting && cost.parsed(counting, bytes, ms)});
            if (!(url.includes('/scorepanel?') ? Array.isArray(data?.scores) : Array.isArray(data?.events))) throw new Error('Malformed score feed');
            const result = {json: data, observedAt: clock(), asked};
            cache.set(url, {data: result, attemptAt: now, nextAt: clock() + ttl, failures: 0});
            return result;
        } catch (error: Raw) {
            if (!error?.hostBackoffRecorded) requestPolicy.observe(error?.status, error?.retryAfter, clock());
            const failures = Math.min((old?.failures || 0) + 1, 5);
            cache.set(url, {data: null, attemptAt: now, nextAt: clock() + Math.min(300000, 30000 * 2 ** (failures - 1)), failures});
            return null;
        }
    }
    async function collect(): Promise<void> {
        const started = performance.now(), counting = current = cost.tick();
        const now = clock(), days = utcDates(now), wanted = leagues!(), jobs: Job[] = [];
        // #530: with many competitions followed the scores alone use every request, so the season store has one of its own
        const seasonDue = season && seasonStore.isDue(seasonSources, now, wanted);
        remaining = REQUESTS_PER_TICK - Number(seasonDue); coldRequests = 0; deadline = now + 20000;
        const previous = new Date(now - 24 * H).toISOString().slice(0,10).replaceAll('-', '');
        const queryDays = [days[0]!, previous, ...days.slice(1)];
        // #272 (D-1): the guide's classifier reads ESPN's games from 36 hours back (sportsFixtures.snapshot): before noon UTC
        // that reaches the day before yesterday, asked every 30 minutes (as the fixture refresh did) while the event list
        // runs (sportDemand.loopDemand), for the team leagues and the International cricket groups only. It ranks last.
        const early = new Date(now - 36 * H).toISOString().slice(0,10).replaceAll('-', '');
        const extraDay = !queryDays.includes(early) && windowDemand() ? early : null;
        const windowDays = extraDay ? [...queryDays, extraDay] : queryDays;
        const rank: (date: string) => number = date => { const i = windowDays.indexOf(date); return i < 0 ? windowDays.length : i; };
        const catalog = store.catalog(), known = new Map(catalog.map(g => [g.id, g]));
        for (const id of listedOn.keys()) if (!known.has(id)) listedOn.delete(id);
        const hot = new Set<string>(), warm = new Set<string>();
        const otherHot = new Set<string>(); // 0462 (#230): the days whose daily list carries an Other cricket match in play or about to start
        let gameOnOrDue = false; // #261: a game of any source (ESPN or a league's own feed) in play or near its start
        for (const g of catalog) {
            const source = /^espn:([^:]+):/.exec(g.id)?.[1];
            const state = store.latest(g.id)?.data;
            const nearStart = Math.abs(g.start - now) <= H && !['finished','cancelled','postponed'].includes(state?.state!);
            // #197: a tournament between matches or rounds is not polled hot (its feed is large and changes slowly).
            const inPlay = individual.has(g.league) ? state?.state === 'live'
                : state?.state === 'live' || state?.state === 'suspended' || (state?.state === 'break' && state.breakLabel !== 'Stumps');
            const maxAge = isCricket(g.league) ? ({t20:4.5,odi:9,'list-a':9,test:120,'first-class':120} as Record<string, number>)[g.format!] || 12 : 24;
            const inWindow = individual.has(g.league) && Number.isFinite(g.end) ? now <= g.end! + H : now - g.start <= maxAge * H;
            // 0407: ...but every BREAK_POLL, so its break stays fresh and play resuming shows within minutes
            // 0500 (Codex round 1, medium): AFLW, NRLW, Super Netball, MotoGP and Supercars are not ESPN's, and count too
            if (nearStart || (inPlay && inWindow)) gameOnOrDue = true;
            if (!source) continue;
            if (individual.has(g.league) && state?.state === 'break' && inWindow) warm.add(`${source}|current`);
            if (!nearStart && !(inPlay && inWindow)) continue;
            hot.add(`${source}|${days[0]}`);
            hot.add(`${source}|current`);
            if (g.league === OTHER_CRICKET) otherHot.add(listedOn.get(g.id) || days[0]!);
            const startDay = new Date(g.start).toISOString().slice(0,10).replaceAll('-', '');
            if (nearStart && g.start > now) hot.add(`${source}|${startDay}`);
            if (!isCricket(g.league) && inPlay && startDay === previous) hot.add(`${source}|${previous}`);
            if (listedOn.has(g.id)) hot.add(`${source}|${listedOn.get(g.id)}`);
        }
        liveGames = gameOnOrDue; // #261: the quiet pace is every minute while a game is on or due
        function add(league: string, source: string, date: string) {
            // #197: tennis and golf ask for this week's events ('current'), without a date
            const url = date === 'current' ? `${espn.BASE}${source}/scoreboard` : `${espn.BASE}${source}/scoreboard?dates=${date}&limit=1000`;
            jobs.push({league,source,date,url,hot:hot.has(`${source}|${date}`),warm:warm.has(`${source}|${date}`),...(date === extraDay ? {ttl:30*60000} : {})});
        }
        for (const league of wanted) {
            const spec = individual.LEAGUES[league as keyof typeof individual.LEAGUES];
            if (spec) { for (const date of spec.dated ? queryDays : ['current']) add(league, spec.path, date); continue; }
            if (CRICKET_GROUPS.includes(league) || feeds.has(league)) continue;
            for (const source of [fixtures.ESPN_LEAGUE_PATHS[league as keyof typeof fixtures.ESPN_LEAGUE_PATHS]].flat().filter(Boolean) as string[]) for (const date of windowDays) add(league, source, date);
        }
        // #195 (D-41): the International cricket groups take ESPN's active series by their international class; a series
        // with a fixed league (BBL, WBBL, Shield...) or none (domestic, youth) is never theirs.
        // #230: "Other cricket" takes its cards straight from this daily list (no request of its own): every match of a
        // series no fixed league owns whose own class is known and not international.
        const others: { game: FeedGame; date: string; observedAt: number }[] = [];
        // #458: what every answer says of its games, whichever answer a page's card is taken from (officialGames.take keeps
        // the latest word on each fact); an answer kept since an earlier pass has been told
        const facts: officialGames.Fact[] = [], telling: [object, string][] = [];
        const say = (held: Held, league: string, source: string, games: FeedGame[], json: Raw = held.json): void => {
            const key = `${league}|${source}`;
            if (told.get(held)?.has(key)) return;
            telling.push([held, key]);
            const espnOwn = !individual.has(league), open = espnOwn ? espn.openIds(json, league, source) : individual.openIds(json, league, source), read = new Set(games.map(g => g.id));
            for (const g of games) facts.push(officialGames.cardFact(g, held.asked, open.has(g.id), now));
            if (espnOwn) for (const [id, state] of espn.offIds(json, league, source)) if (!read.has(id)) facts.push({ id, league, asked: held.asked, state });
        };
        // #272: whether the series lists are whole (every day answered, every series readable and classed, none past the cap)
        let discoveryWhole = true, discoveryRead = true, discoveryAt = Infinity;
        const seriesCut = new Set<string>();
        if (CRICKET_GROUPS.some(l => wanted.has(l)) || wanted.has(OTHER_CRICKET)) {
            const series = new Map<string, string>(); // series id -> its group
            const fixed = fixedCricketSeries();
            const take = (id: string, group: string | null | undefined) => { if (group && wanted.has(group) && !fixed.has(id) && !series.has(id)) series.set(id, group); };
            const discoveryDays = days.slice().sort((a,b) => (cache.get(`${espn.BASE}cricket/scorepanel?dates=${a}`)?.attemptAt || 0) - (cache.get(`${espn.BASE}cricket/scorepanel?dates=${b}`)?.attemptAt || 0));
            for (const date of discoveryDays) {
                // 0462 (0461 Codex round 1, medium): Other cricket's cards come only from this list, and a live score is
                // trusted for a few minutes: while one of them plays, its day's list is polled as a live source (30 s).
                const url = `${espn.BASE}cricket/scorepanel?dates=${date}`, live = otherHot.has(date);
                const existing = cache.get(url);
                if (live && existing?.data) existing.nextAt = Math.min(existing.nextAt, existing.data.observedAt + 30000);
                const panel = await read(url, live ? 30000 : 900000, live ? {} : {cold:true,maxCold:hot.size ? CATALOG_RESERVE : Infinity});
                const held = cache.get(url)?.data;
                if (!Array.isArray(held?.json.scores) || (held!.json.scores as Raw[]).some(block => !Array.isArray(block?.leagues)
                    || (block.leagues as Raw[]).some(l => !/^\d{1,12}$/.test(String(l?.id))))) discoveryWhole = discoveryRead = false;
                else if ((held!.json.scores as Raw[]).some(block => cricketGroupOf(block.events) === undefined)) discoveryWhole = false;
                else discoveryAt = Math.min(discoveryAt, held!.observedAt);
                // 0555 (batch D review M2): the series come from the same list the wholeness was judged from (the held one,
                // this tick's answer when there is one): a series it names must never drop out of a group's coverage because
                // this tick could not ask again (a cooldown, the deadline, the budget).
                if (Array.isArray(held?.json.scores)) for (const block of held!.json.scores) for (const l of Array.isArray(block?.leagues) ? block.leagues : []) {
                    if (/^\d{1,12}$/.test(String(l?.id))) take(String(l.id), cricketGroupOf(block.events));
                }
                if (!Array.isArray(panel?.json.scores)) continue;
                if (wanted.has(OTHER_CRICKET)) for (const block of panel.json.scores) {
                    const id = String(block?.leagues?.[0]?.id ?? '');
                    if (!/^\d{1,12}$/.test(id) || fixed.has(id) || !Array.isArray(block.events)) continue;
                    const own = (block.events as Raw[]).slice(0, 1000).filter(e => cricketGroupOf([e]) === null);
                    if (!own.length) continue;
                    const json = { leagues: block.leagues, events: own }, games = espn.normalize(json, OTHER_CRICKET, `cricket/${id}`);
                    say(panel!, OTHER_CRICKET, `cricket/${id}`, games, json);
                    for (const game of games) others.push({ game, date, observedAt: panel!.observedAt });
                }
            }
            // Retain already-discovered series when discovery is partial, throttled or temporarily unavailable.
            for (const g of catalog) if (CRICKET_GROUPS.includes(g.league)) {
                const seriesId = /^espn:cricket\/(\d+):/.exec(g.id)?.[1];
                if (seriesId) take(seriesId, g.league);
            }
            for (const [, group] of [...series].slice(40)) seriesCut.add(group);
            for (const [seriesId, group] of [...series].slice(0,40)) for (const date of windowDays) add(group, `cricket/${seriesId}`, date);
        }
        // Rotate least-recently-attempted URLs within each class; reserve cold progress below.
        jobs.sort((a,b) => Number(b.hot)-Number(a.hot) || (cache.get(a.url)?.attemptAt || 0)-(cache.get(b.url)?.attemptAt || 0)
            || rank(a.date)-rank(b.date));
        const candidates = new Map<string, Candidate>(), processed = new Map<string, number>();
        for (const { game, date, observedAt } of others) { // #230: today's listing first (the fresher), as the jobs below
            const priority = Math.max(0, rank(date)), old = candidates.get(game.id);
            if (!old || priority < old.priority) { candidates.set(game.id, { game, priority, observedAt }); listedOn.set(game.id, date); }
        }
        const misfiled = new Map<string, string>(); // #212: card id -> the International cricket group whose series listed it, not its own
        const ymd: (ms: number) => string = ms => new Date(ms).toISOString().slice(0,10).replaceAll('-', '');
        const closed: (state: string | undefined) => boolean = state => ['finished','cancelled','postponed'].includes(state!);
        // on or due: playing, or not over and starting between 12 hours ago and the end of the window
        const due = (g: GameMeta, state: string | undefined) => ['live','break','suspended'].includes(state!) || (!closed(state) && g.start > now - 12 * H && g.start <= now + 72 * H);
        const later: (g: FeedGame) => boolean = g => ['scheduled','unknown'].includes(g.snapshot?.state) && g.start > now + 72 * H && g.start <= now + 14 * 24 * H;
        // #218: ESPN's date ranges answer HTTP 400 on team leagues (sportPageLeague.mts), so the days after the window are
        // read one at a time, each kept AHEAD_TTL: up to the first with games, then every day its 96 hours reach (the round),
        // never past 14 days ahead: at most AHEAD_DAYS requests per path per 6 hours. A day not answered (budget, cooldown,
        // failure) stops the scan until a later tick.
        async function scanAhead(league: string, source: string) {
            const found: { game: FeedGame; observedAt: number }[] = [];
            let hit: number | null = null;
            for (let d = 0, day = (Math.floor((now + 72 * H) / (24 * H)) + 1) * 24 * H; d < AHEAD_DAYS && day <= now + 14 * 24 * H; d++, day += 24 * H) {
                if (hit !== null && day > hit + 4 * 24 * H) break; // the first game's day + 4: a Thursday's round reaches Monday
                const data = await read(`${espn.BASE}${source}/scoreboard?dates=${ymd(day)}&limit=1000`, AHEAD_TTL, {cold:true});
                if (stopped || !Array.isArray(data?.json.events)) return [];
                const t0 = performance.now();
                const all = espn.normalize(data.json, league, source), games = all.filter(later).map(game => ({game, observedAt: data.observedAt}));
                say(data, league, source, all);
                counting.normalizeMs += performance.now() - t0;
                if (games.length && hit === null) hit = day;
                found.push(...games);
            }
            const first = Math.min(...found.map(e => e.game.start));
            return found.filter(e => e.game.start <= first + 4 * 24 * H);
        }
        // a team league with at most 2 ESPN paths (never the International groups), its every window day answered, and
        // nothing on or due within 72 hours
        async function lookAhead() {
            const seen = [...candidates.values()].map(e => [e.game, e.game.snapshot?.state] as [GameMeta, string | undefined])
                .concat(catalog.filter(g => !candidates.has(g.id)).map(g => [g, store.latest(g.id)?.data.state]));
            for (const league of wanted) {
                const paths = [fixtures.ESPN_LEAGUE_PATHS[league as keyof typeof fixtures.ESPN_LEAGUE_PATHS]].flat().filter(Boolean) as string[];
                if (stopped || !paths.length || paths.length > 2 || individual.has(league) || CRICKET_GROUPS.includes(league) || feeds.has(league)) continue;
                const own = jobs.filter(j => j.league === league);
                if (!own.length || !own.every(j => cache.get(j.url)?.data)) continue; // the window is not known yet
                if (seen.some(([g, state]) => g.league === league && due(g, state))) continue;
                for (const source of paths) for (const {game, observedAt} of await scanAhead(league, source)) {
                    // a window day's answer is fresher than the look-ahead's, so it always wins
                    if (!candidates.has(game.id)) candidates.set(game.id, {game, priority: windowDays.length, observedAt});
                }
            }
        }
        // #223: a followed team (of a team league with at most 2 ESPN paths, its window answered) with no game on or due
        // within the window asks ESPN for its own schedule (football: its fixture list), by its roster id, each answer
        // kept TEAM_TTL, so asked again every 6 hours until its next game is inside the window (0450 Codex round 1,
        // medium: a stored distant game never stops the asking). The first game it has not played joins the catalogue,
        // however far ahead (followNext shows it), the answer's other stored games are renewed, and a stored game of the
        // team past the window that the answer no longer lists (moved off, removed) is forgotten.
        const dropped = new Set<string>();
        async function teamsAhead() {
            let byLeague: Map<string, Set<string>>;
            try { byLeague = followed!(); } catch { return; }
            if (!byLeague?.size) return;
            const seen = [...candidates.values()].map(e => [e.game, e.game.snapshot?.state] as [GameMeta, string | undefined])
                .concat(catalog.filter(g => !candidates.has(g.id)).map(g => [g, store.latest(g.id)?.data.state]));
            for (const league of wanted) {
                const names = [...(byLeague.get(league) || [])];
                const paths = [fixtures.ESPN_LEAGUE_PATHS[league as keyof typeof fixtures.ESPN_LEAGUE_PATHS]].flat().filter(Boolean) as string[];
                if (stopped || !names.length || !paths.length || paths.length > 2 || individual.has(league) || MOTOR.has(league)
                    || CRICKET_GROUPS.includes(league) || feeds.has(league)) continue;
                const own = jobs.filter(j => j.league === league);
                if (!own.length || !own.every(j => cache.get(j.url)?.data)) continue; // the window is not known yet
                let teams: Raw[];
                try { teams = roster!(league) || []; } catch { continue; }
                for (const name of names) {
                    const mine: (g: GameMeta) => boolean = g => followMatchesFor(g, { [league]: [name] }).length > 0;
                    if (seen.some(([g, state]) => g.league === league && due(g, state) && mine(g))) continue;
                    const key = norm(name);
                    const team = key && teams.find(t => /^\d{1,12}$/.test(String(t?.id ?? '')) && [t.displayName, t.name, t.shortDisplayName, t.abbreviation].some(a => typeof a === 'string' && norm(a) === key));
                    if (!team) continue;
                    for (const source of paths) {
                        const football = source.startsWith('soccer/');
                        const data = await read(`${espn.BASE}${source}/teams/${team.id}/schedule${football ? '?fixture=true' : ''}`, TEAM_TTL, {cold:true});
                        if (stopped || !Array.isArray(data?.json.events)) continue;
                        // a club's fixture list under one competition's path is that competition's; never another's
                        const slug = source.slice(source.indexOf('/') + 1);
                        const events = (data.json.events as Raw[]).filter(e => !football || !e?.league?.slug || e.league.slug === slug);
                        const t0 = performance.now();
                        const all = espn.normalize({ events }, league, source), listed = all.filter(mine);
                        say(data!, league, source, all, { events });
                        counting.normalizeMs += performance.now() - t0;
                        const next = listed.filter(g => g.snapshot.state === 'scheduled' && g.start > now).sort((a, b) => a.start - b.start)[0];
                        const ids = new Set(listed.map(g => g.id));
                        // a window day's or the round's answer is fresher, so it always wins
                        for (const g of listed) if ((g === next || known.has(g.id)) && !candidates.has(g.id)) candidates.set(g.id, {game: g, priority: windowDays.length, observedAt: data!.observedAt});
                        for (const g of catalog) if (g.league === league && g.id.startsWith(`espn:${source}:`) && g.start > now + 72 * H && !ids.has(g.id) && !candidates.has(g.id) && mine(g)) dropped.add(g.id);
                    }
                }
            }
        }
        // #458: with a request to spare, or the one kept for it, one answer of the season store a pass (each about once a day; seasonStore.mts). Not
        // kept in the cache: it is megabytes, and stored at once.
        async function readSeason() {
            if (!season || stopped || clock() >= deadline || requestPolicy.blocked(clock())) return;
            const sources = new Map(jobs.filter(j => j.date !== 'current' && !individual.has(j.league)).map(j => [`${j.league}|${j.source}`, [j.league, j.source] as [string, string]]));
            seasonSources = [...sources.values()];
            if (remaining + Number(seasonDue) <= 0) return;
            const part = seasonStore.nextPart(seasonSources, clock(), wanted);
            if (!part) return;
            seasonStore.prune(wanted, clock());
            const asked = clock(), read = store.nextRead();
            let json: Raw;
            try {
                // #538: a season list that keeps failing must not stop the scores (it is asked again, less often each time: seasonStore.mts)
                json = await fetchJson(seasonStore.urlOf(part), { signal: controller.signal, maxBytes: seasonStore.MAX_BYTES, own5xx: true,
                    onParsed: (bytes: number, ms: number) => cost.parsed(counting, bytes, ms) });
            } catch (error: Raw) {
                if (!error?.hostBackoffRecorded && !(error?.status >= 500 && !error.retryAfter)) requestPolicy.observe(error?.status, error?.retryAfter, clock());
                return;
            }
            if (!stopped) seasonStore.keep(part, json, asked, read);
        }
        /**
         * #272 (D-1): for each team league and International cricket group whose whole window is answered (every day of every
         * path or series; for a group, whole series lists too), the span it covers, its oldest answer's time and the games
         * it lists: what the guide's classifier reads (sportsFixtures.snapshot). The span is the fixture refresh's: 36 hours
         * back and 72 ahead of that oldest answer, within the days asked. A window not wholly answered keeps the last row.
         */
        function writeCoverage() {
            if (!store.putCoverage) return;
            const dayStart: (d: string) => number = d => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
            for (const league of coverageWritten.keys()) if (!wanted.has(league)) coverageWritten.delete(league); // wanted again: a first window again
            for (const league of wanted) {
                const group = CRICKET_GROUPS.includes(league);
                if (!(group || fixtures.ESPN_LEAGUE_PATHS[league]) || individual.has(league) || feeds.has(league)) continue;
                if (group && (!discoveryWhole || seriesCut.has(league))) continue;
                const own = jobs.filter(j => j.league === league);
                if (!group && !own.length) continue;
                const answers = own.map(j => cache.get(j.url)?.data) as Held[];
                if (answers.some(a => !a)) continue;
                const listed = new Set<string>();
                let at = group ? discoveryAt : Infinity;
                answers.forEach((a, i) => {
                    at = Math.min(at, a.observedAt);
                    a.ids ||= new Map();
                    const key = `${league}|${own[i]!.source}`;
                    if (!a.ids.has(key)) a.ids.set(key, espn.normalize(a.json, league, own[i]!.source).map(g => g.id));
                    for (const id of a.ids.get(key)!) listed.add(id);
                });
                if (!Number.isFinite(at)) continue;
                const first = Math.min(...windowDays.map(dayStart)), last = Math.max(...windowDays.map(dayStart)) + 24 * H;
                const row: Coverage = { from: Math.max(first, at - 36 * H), to: Math.min(last, at + 72 * H), at, listed: [...listed].sort() };
                const key = JSON.stringify(row);
                if (coverageWritten.get(league) === key) continue;
                const teams = new Map<string, unknown>(); // every team the answers name, day by day as the fixture refresh merged them
                const byDay = own.map((j, i): [Job, Held] => [j, answers[i]!]).sort(([a], [b]) => a.source.localeCompare(b.source) || a.date.localeCompare(b.date));
                for (const [, a] of byDay) for (const t of teamsFromScoreboard(a.json)) teams.set((t.displayName || t.abbreviation || '').toLowerCase(), t);
                row.teams = [...teams.values()];
                const firstWindow = !coverageWritten.has(league);
                try { store.putCoverage(league, row); coverageWritten.set(league, key); } catch { continue; /* best-effort: the last row stays */ }
                if (firstWindow) try { onCoverage(league); } catch { /* best-effort */ }
            }
        }
        async function runJobs(batch: Job[], maxCold = Infinity) {
            let index = 0;
            async function worker() {
                while (index < batch.length && !stopped && clock() < deadline) {
                    const job = batch[index++]!;
                    const existing = cache.get(job.url);
                    const ttl = job.hot ? 30000 : job.warm ? BREAK_POLL : job.ttl || 900000;
                    // as old as this job allows, whatever the answer was read for (#592: a day the look-ahead read comes into the window)
                    if (existing?.data) existing.nextAt = Math.min(existing.nextAt, existing.data.observedAt + ttl);
                    const data = await read(job.url, ttl, {cold:!job.hot,maxCold,maxBytes:individual.has(job.league) ? individual.MAX_BYTES : undefined});
                    // #197: one answer can serve two leagues (ATP's feed: Grand Slams and ATP Tour)
                    const done = `${job.league}|${job.url}`;
                    if (stopped || !Array.isArray(data?.json.events) || processed.get(done) === data.observedAt) continue;
                    processed.set(done, data.observedAt);
                    const t0 = performance.now();
                    const games = individual.has(job.league) ? individual.normalize(data.json, job.league, job.source) : espn.normalize(data.json, job.league, job.source);
                    if (CRICKET_GROUPS.includes(job.league)) for (const id of espn.misfiledIds(data.json, job.league, job.source)) misfiled.set(id, job.league);
                    say(data, job.league, job.source, games);
                    // #458: a game known here that the answer says is off, though not all of it can be read
                    if (!individual.has(job.league)) for (const [id, state] of espn.offIds(data.json, job.league, job.source)) {
                        const g = known.get(id);
                        if (!g || games.some(x => x.id === id)) continue;
                        const { observedAt: _, finishedAt: __, ...game } = g;
                        games.push({ ...game, snapshot: { state, progress: {}, scores: null, situation: null } } as typeof games[number]);
                    }
                    counting.normalizeMs += performance.now() - t0;
                    for (const game of games) {
                        const priority = rank(job.date), old = candidates.get(game.id);
                        if (!old || priority < old.priority) {
                            candidates.set(game.id, {game,priority,observedAt:data.observedAt});
                            listedOn.set(game.id, job.date);
                        }
                    }
                }
            }
            await Promise.all([worker(),worker()]);
        }
        const coldJobs = jobs.filter(job => !job.hot), hotJobs = jobs.filter(job => job.hot);
        // Reserve catalog progress even with more hot sources than the entire request ceiling.
        // Discovery counts toward the reservation; spare capacity returns to cold work afterward.
        await runJobs(coldJobs, hotJobs.length ? CATALOG_RESERVE : Infinity);
        await runJobs(hotJobs);
        if (remaining > 0) await runJobs(coldJobs);
        // #218: a league with nothing on or due within 72 hours: its next round, from the days after the window
        await lookAhead();
        // #223: a followed team with nothing ahead: its own next game, from its schedule
        await teamsAhead();
        // #458: when all of each league's days ahead were last answered: its oldest answer, and none (null) while one is
        // missing, so a day or a path that answers never hides one that does not (Codex on 4.4.0). A cricket group needs the
        // daily series lists and its series' own days.
        const reads = new Map<string, number | null>([...wanted].map(league => [league, null]));
        const panels = days.slice(1).map(date => `${espn.BASE}cricket/scorepanel?dates=${date}`);
        for (const league of wanted) {
            // nor while a series list is missing, cannot be read or is cut (Codex, round 2): which series there are is not known.
            // One readable series ESPN gives no class is no outage (it would be called critical for as long as it is listed).
            if (CRICKET_GROUPS.includes(league) && (!discoveryRead || seriesCut.has(league))) continue;
            const urls = jobs.filter(j => j.league === league && (j.date === 'current' || j.date > days[0]!)).map(j => j.url)
                .concat(CRICKET_GROUPS.includes(league) || league === OTHER_CRICKET ? panels : []);
            const at = Math.min(...urls.map(url => cache.get(url)?.data?.observedAt ?? -Infinity));
            if (Number.isFinite(at)) reads.set(league, at);
        }
        // #196 (D-41): the leagues ESPN does not cover, from their own feeds (sportFeeds.mts keeps each answer a while).
        for (const league of wanted) {
            if (!feeds.has(league) || stopped) continue;
            const answer = await feedGames!(league, { now: clock() });
            if (!recordedFeeds.has(answer)) { // a kept answer is recorded once, not on every tick
                recordedFeeds.add(answer);
                try { recordFeed!(league, answer, clock()); } catch { /* status is best-effort */ }
            }
            if (!answer.ok) continue;
            reads.set(league, answer.observedAt);
            if (!feedAsked.has(answer)) feedAsked.set(answer, store.nextRead());
            if (!told.get(answer)?.has(league)) {
                telling.push([answer, league]);
                for (const game of answer.games) facts.push(officialGames.factOf(game, feedAsked.get(answer)!, !game.open));
            }
            for (const game of answer.games) candidates.set(game.id, { game, priority: 0, observedAt: answer.observedAt });
        }
        if (!stopped) {
            const entries = [...candidates.values()].filter(e => !known.has(e.game.id) || e.observedAt > known.get(e.game.id)!.observedAt);
            const t0 = performance.now();
            // #212: a card a group's series listed that its own class says is not the group's (a domestic or women's match,
            // or one filed under the group before 0397) is forgotten, so it leaves the group's rail and its series is no
            // longer kept on the group's behalf (the retention above) once none of its cards are left.
            const forget = [...misfiled].filter(([id, group]) => known.get(id)?.league === group && !candidates.has(id)).map(([id]) => id)
                .concat(catalog.filter(g => strayGroupCard(g) && !candidates.has(g.id)).map(g => g.id));
            if (forget.length) store.forget(forget);
            const gone = [...dropped].filter(id => !candidates.has(id)); // off its team's page; what the fixtures said of it stands
            if (gone.length) store.forget(gone, true);
            if (entries.length || facts.length) store.ingestBatch(entries, { facts, now });
            for (const [held, key] of telling) (told.get(held) || told.set(held, new Set()).get(held)!).add(key);
            store.prune(clock());
            writeCoverage();
            counting.ingestMs += performance.now() - t0;
            counting.tickMs = performance.now() - started;
            cost.record(counting);
        }
        if (!stopped) try { Promise.resolve(onReads(reads, clock())).catch(() => {}); } catch { /* best-effort */ }
        try { await readSeason(); } catch (err) { console.warn('[Sports] a season answer was not stored:', (err as Error).message); }
        for (const [key,value] of cache) if (value.nextAt < clock() - H) cache.delete(key);
    }
    return {
        refresh() {
            if (stopped || !isEnabled!()) return Promise.resolve();
            if (!running) { lastRun = clock(); running=collect().finally(()=>{running=null;}); }
            return running;
        },
        start() {
            if (timer || !isEnabled!() || stopped) return;
            // #238: a 30 s heartbeat that fetches only when someone needs the busy pace, else every 5 minutes
            const tick=()=>{ if (busy!() || clock() - lastRun >= (liveGames ? LIVE_QUIET_TICK_MS : QUIET_TICK_MS)) this.refresh().catch(()=>{}); };
            tick();timer=every!(tick,BUSY_TICK_MS);timer?.unref?.();
        },
        liveGames() { return liveGames; },
        stop() {stopped=true;controller.abort();clearInterval(timer);timer=null;}
    };
}
let runtime: Collector | null=null;
const stores=new WeakMap<Db, Store>();
function store(): Store {
    const db: Db=sqlite.getDb();
    if(!stores.has(db)) stores.set(db,createStore(db,{onChange:officialGames.tell}));
    return stores.get(db)!;
}
// #272 (D-1): a league's first whole window after start runs the 30-minute pass soon, for a roster only its scoreboards
// give (cricket; sportsFixtures.refreshRoster), rather than up to 30 minutes later.
function start(options: Partial<CollectorOptions> = {}): void { if(collectorEnabled() && !runtime) {runtime=createCollector({store:store(),onCoverage:()=>{fixtures.scheduleRefresh();officialGames.windowRead();},onReads:fixtureWatch.note,season:true,...options});seasonStore.rereadUnnamed();runtime.start();} } // options: tests only
function stop(): void {runtime?.stop();runtime=null;sportsDashboardResponse.close();}
export const response: (options: Parameters<typeof sportsDashboardResponse.response>[0]) => Promise<Raw> = options => sportsDashboardResponse.response(options);
/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { collectorEnabled };
const collectorEnabledExport = (...args: Parameters<typeof collectorEnabled>) => stubs.collectorEnabled(...args);
export { collectorEnabledExport as collectorEnabled, createCollector, store, start, stop, noteLook, cadence };
