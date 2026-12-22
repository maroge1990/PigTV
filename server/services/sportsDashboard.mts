/** Opt-in dashboard foundation. Network collection is separate from requests and ordinary sport classification. */
import * as classify from './sportsClassify.mts';
import * as fixtures from './sportsFixtures.mts';
import * as espn from './sportsScoresEspn.mts';
import { createStore } from './sportsDashboardStore.mts';
import { overrunEnd } from './sportOverrun.mts';
import * as onAir from './sportOnAir.mts';
import { isCricket, MATCH_HOURS, CRICKET_GROUPS, OTHER_CRICKET } from './sportCatalog.mts';
import { cricketGroupOf, teamsFromScoreboard } from './sportsFixturesEspn.mts';
import { isTournament } from './sportGroups.mts';
import * as individual from './sportIndividual.mts';
import { foldText } from './textFold.mts';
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
import type { Coverage, DashboardSource, FeedGame, GameMeta, Observation, Progress, SourceGame, Store } from './sportsDashboardStore.mts';

type Raw = any; // an untrusted feed's JSON (or what a module not yet typed returns), checked where it is read

/** A channel of a C-I guide airing. */
export interface GuideChannel {
    sourceId: number | string; id: number | string; stableId?: string | null | undefined; name: string; number?: number | null | undefined;
    logo?: string | null | undefined; quality?: string | null | undefined; nameKey?: string | null | undefined;
    measured?: { label: string; fps?: number | null | undefined } | null | undefined;
    start?: number | null | undefined; end?: number | null | undefined;
}
/** A C-I guide event: one listing (with any merged ones as `aliases`) and its channels. */
export interface GuideEvent {
    id: string; league: string; title: string; start: number; end: number; kind?: string | null | undefined;
    aliases?: string[] | undefined; channels?: GuideChannel[] | undefined;
}
/** A channel as a card sends it. */
export interface CardChannel {
    sourceId: number | string; id: number | string; stableId: string | null; name: string; number: number | null; logo: string | null;
    quality: string | null; nameKey?: string; measured?: { label: string; fps: number | null };
    start?: number | null | undefined; end?: number | null | undefined; guideEnd?: number; overrun?: true;
}
export interface FollowMatch { name: string; competitor: number | null }
/** What following reads of a game. */
export type Followable = Pick<GameMeta, 'league' | 'competitors' | 'players' | 'safePlayers'>;
export type FollowedTeams = Record<string, string[]>;
export interface CardCompetitor {
    id: string | number | null | undefined; name: string; logo: string | null | undefined; color?: string; alternateColor?: string;
    abbreviation?: string; shortName?: string; record?: string;
}
export interface DashboardCard {
    id: string; dataSource?: 'guide'; league: string; title: string; start: number; end: number | null | undefined;
    session: string | null | undefined; circuit: GameMeta['circuit']; venue: { name: string; city: string | null } | null;
    format: string | null; stage?: string; competitionLogo?: string | null; competitors: CardCompetitor[];
    status: string; breakLabel?: string; freshness: string; observedAt: number | null; progress: Progress;
    availability: string; broadcastStatus: string; channels: CardChannel[]; slots?: CardChannel[];
    events: { id: string; start: number; end: number }[]; canWatch: boolean; nextRound?: boolean; onAir?: boolean;
    scores?: unknown; situation?: unknown; followed?: boolean; followedSides?: number[];
}
export interface Dashboard {
    now: number; timezone: string; leagues: string[]; scope: 'league' | 'today'; hours: number | null; preferences: ReturnType<DashboardSource['preferences']>;
    games: DashboardCard[]; followMatches?: Record<string, FollowMatch[]>;
}
export interface DashboardOptions {
    now?: number | undefined; userId?: unknown; league?: string | null | undefined; events?: GuideEvent[] | undefined;
    leagues?: Set<string> | null | undefined; follow?: string[] | null | undefined; broadLeagues?: Set<string> | undefined;
    timezone?: string | undefined; keepFinishedToday?: boolean | undefined; teams?: FollowedTeams | null | undefined;
    spoilerFree?: boolean | null | undefined; channelTimes?: boolean | undefined; upcomingHours?: number | undefined;
    endedEvents?: GuideEvent[] | undefined; guideCards?: boolean | undefined; nations?: string[] | undefined;
    rosterOf?: ((league: string) => Raw) | null | undefined;
}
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

type Side = NonNullable<ReturnType<typeof classify.parseSide>>;
type Matchup = NonNullable<ReturnType<typeof classify.parseMatchup>>;
type Title = ReturnType<typeof classify.parseTitle>;
type LeagueNames = ReturnType<typeof leagueNames>;
/** What the guide join reads of a game. */
export interface JoinGame {
    id: string; league: string; start: number; end?: number | null | undefined; title?: string | undefined;
    session?: string | null | undefined; circuit?: GameMeta['circuit']; format?: string | null | undefined;
    competitors: { id?: string | number | null | undefined; name?: string | undefined; aliases: string[] }[];
}
/** The same as a caller may hold it: a game of no known league joins nothing. */
export type JoinCandidate = Omit<JoinGame, 'league'> & { league: string | null };
/** A game readied for the guide join (the lazily read fields are kept for the next airing tried). */
export interface Prepared {
    game: JoinGame; sides: Set<string>[]; title: Title | null; session: Title['session'];
    names?: LeagueNames; pairSquad?: string; aliasSides?: Side[][]; squad?: string;
}
/** A guide event readied for the same. */
export interface ParsedEvent {
    event: GuideEvent; pair: Matchup | null; pairs: Matchup[]; title: Title | null; format: string | undefined; texts?: string[];
}
// #196: motorsport follows riders and drivers, who race in every session; F1 and MotoGP cards are sessions (joined by
// session and place), a Supercars card the event weekend. #197: a tennis or golf tournament, a UFC night and an IndyCar
// or NASCAR race are one card each too (sportIndividual.mts), joined like a Supercars weekend.
const MOTOR = new Set(['F1', 'MotoGP', 'Supercars', 'IndyCar', 'NASCAR']);
const SESSIONS = new Set(['F1', 'MotoGP']);
const WEEKENDS = new Set(['Supercars', ...Object.keys(individual.LEAGUES)]);
// The words that name an event: its title's and its town's, without the year, numbers, sponsors' common words and the
// series' own. A tour's events share words ("Open", "Masters", "Championship") the majors are named by: a major keeps them.
const WEEKEND_STOP = new Set(['supercars', 'repco', 'itm', 'bp', 'super', 'sprint', 'supersprint', 'grand', 'final', 'the', 'at', 'and', 'race', 'oil', 'power', 'tools',
    'batteries', 'mobile', 'boost', 'nsw', 'vic', 'qld', 'sa', 'wa', 'tas', 'nt', 'nz', 'act', 'triple', 'crown', 'cup',
    'nascar', 'series', 'indycar', 'prix', 'speedway', 'ufc', 'fight', 'night', 'tennis', 'golf', 'tour', 'presented', 'with']);
const TOUR_STOP = new Set(['open', 'masters', 'championship', 'championships', 'classic', 'invitational', 'international', 'finals', 'ladies',
    'womens', 'mens', 'rolex', 'pga', 'lpga', 'atp', 'wta', 'liv', 'world', 'stroke', 'play', 'tournament']);
const MAJORS = new Set(['Grand Slams', 'Majors']);
// 0407 (0406 Codex round 1, high): a UFC night or a race is named by its title alone (fighters, number, track): its city
// hosts other nights and races ("Las Vegas").
const TITLE_ONLY = new Set(['UFC', 'IndyCar', 'NASCAR']);
function weekendWords(game: JoinGame) {
    const words = classify.normText(`${game.title} ${TITLE_ONLY.has(game.league) ? '' : game.circuit?.city || ''}`).split(' ');
    // a UFC night is often aired by its number alone ("UFC 334")
    const number = game.league === 'UFC' ? words.filter(w => /^\d{3}$/.test(w)) : [];
    return [...new Set([...number, ...words.filter(w => w.length >= 4 && !/^\d+$/.test(w) && !WEEKEND_STOP.has(w)
        && (MAJORS.has(game.league) || !individual.has(game.league) || !TOUR_STOP.has(w)))])];
}
const H = 3600000;
const BREAK_POLL = 5 * 60000; // 0407: how often a tournament between matches or rounds is asked again
// 0381 (D-39): the score collector runs whenever ESPN fixtures are on (PIGTV_SPORT_FIXTURES), for the Sport front page and
// its score preferences. It has no switch of its own.
const collectorEnabled = () => fixtures.enabled();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
function localDay(ms: number, timezone: string): string {
    if (!dateFormats.has(timezone)) {
        if (dateFormats.size >= 8) dateFormats.delete(dateFormats.keys().next().value!);
        dateFormats.set(timezone, new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }));
    }
    const parts = dateFormats.get(timezone)!.formatToParts(ms);
    const value: (type: string) => string = type => parts.find(p => p.type === type)!.value;
    return `${value('year')}-${value('month')}-${value('day')}`;
}
function timezone(): string {
    const zone=process.env.TZ || 'Australia/Melbourne';
    try { localDay(Date.now(),zone);return zone; } catch { return 'Australia/Melbourne'; }
}
const norm: (v: string) => string = v => classify.parseSide(v)?.tokens.join(' ') || '';
/** #334: a team code as a score bug shows it ("ARI", "BRI-W"), or null. */
const teamCode: (v: unknown) => string | null = v => typeof v === 'string' && /^[A-Za-z0-9&.'-]{1,8}$/.test(v.trim()) ? v.trim() : null;
/** O4: a side across competitions: its ESPN sport and team id (Arsenal is one side in the EPL and the FA Cup), else league and id. */
const teamKey = (g: { id?: string | null | undefined; league?: string | null | undefined } | null | undefined, id: unknown): string => `${/^espn:([a-z-]+)\//.exec(g?.id || '')?.[1] || g?.league}|${id}`;
/**
 * O4 (Codex round 2): the sides of every game whose final the collector has seen (its latest snapshot is final, `finals`
 * from the same store read; or a catalogue finishedAt) and the delayed view does not show.
 */
function heldTeamsOf(catalog: SourceGame[], selected: Map<string, Observation>, finals = new Set<string>()) {
    const out = new Set<string>();
    for (const g of catalog) if ((g.finishedAt != null || finals.has(g.id)) && selected.get(g.id)?.data.state !== 'finished')
        for (const c of g.competitors || []) if (c?.id != null) out.add(teamKey(g, c.id));
    return out;
}
/** O4: a stored game's ground as a card sends it, { name, city|null }, or null (a game stored before O4 has none). */
const venueOf: (v: Raw) => { name: string; city: string | null } | null = v => (v && typeof v.name === 'string' && v.name ? { name: v.name, city: typeof v.city === 'string' && v.city ? v.city : null } : null);
// 0404 (#206): MotoGP's sessions as its own feed names them. F1's reader folds "Qualifying 1" and "2" into one (they are
// 25 minutes apart, so the window can't tell them apart) and reads "Grand Prix - Warm Up" as the race.
const MOTOGP_QUALIFYING_RE = /(?:^| )(?:qualifying|q) ?([12])(?= |$)/;
const MOTOGP_WARM_UP_RE = /(?:^| )warm ?up(?= |$)/;
function sessionTitle(league: string, text: string): Title {
    const parsed = classify.parseTitle(text);
    if (league !== 'MotoGP') return parsed;
    const q = MOTOGP_QUALIFYING_RE.exec(parsed.norm);
    const session = q ? { id: `qualifying ${q[1]}`, label: `Qualifying ${q[1]}` }
        : MOTOGP_WARM_UP_RE.test(parsed.norm) ? { id: 'warm up', label: 'Warm Up' } : parsed.session;
    return { ...parsed, session, location: parsed.location.filter(w => !['warm', 'up', 'warmup'].includes(w) && !/^q\d$/.test(w)) };
}
function prepareGame(game: JoinGame): Prepared {
    return { game, sides: game.competitors.map(t => new Set(t.aliases.map(norm))),
        title: SESSIONS.has(game.league) ? sessionTitle(game.league, game.title!) : null,
        session: SESSIONS.has(game.league) ? sessionTitle(game.league, game.session!).session : null };
}
function prepareEvent(event: GuideEvent): ParsedEvent {
    // #231: the merged event's display title can be one listing's wording (RDS's "Jaguars de Jacksonville"); its other
    // listings' titles (aliases) may name the teams as ESPN does. Each distinct pair is tried.
    const aliases = (Array.isArray(event.aliases) ? event.aliases.slice(0, 20) : []).filter(t => typeof t === 'string');
    const pairs: Matchup[] = [], seen = new Set<string>();
    const teamsKey = (pair: Matchup) => pair.map(side => side.tokens.join(' ')).join('\u0001');
    const listed = aliases.map(t => classify.parseMatchup(t)).filter(Boolean) as Matchup[];
    const shown = typeof event.title === 'string' ? classify.parseMatchup(event.title) : null;
    // Codex fix check of 1015 (high): the display title can drop a listing's squad marker ("[W]"): it is one of the
    // listings' pairs reworded, so it is left out where a listing (an alias) has its teams; with none, it takes a squad any
    // listing names. 1.6.1 (#377, A8): each listing keeps its own squad, so a senior listing merged with a "[W]" one at
    // the same time (the same clubs) still joins the senior card, and the "[W]" listing never does
    const parsed = shown && !listed.some(p => teamsKey(p) === teamsKey(shown)) ? [shown, ...listed] : listed;
    const squad = parsed.flat().map(side => side.squad).find(Boolean) || '';
    if (squad && parsed[0] === shown) for (const side of shown!) if (!side.squad) side.squad = squad;
    for (const pair of parsed) {
        const key = `${teamsKey(pair)}\u0002${pair.map(side => side.squad || '').join('\u0001')}`;
        if (!seen.has(key)) { seen.add(key); pairs.push(pair); }
    }
    return { event, pair: pairs[0] || null, pairs,
        title: SESSIONS.has(event.league) ? sessionTitle(event.league, event.title) : null,
        format: /\b(test|odi|t20i?|first.class|list a)\b/i.exec(event.title)?.[1]?.toLowerCase() };
}
// #248 (0491), #259 (0496): an F1 place is compared by sportsClassify.samePlace, the rule ESPN's live check uses too.
const samePlace = classify.samePlace;
// #377 (Codex round 11 on r50-mainfix): a session card's title and a guide title name the same place: the join's own test
// (sportsClassify.placeJoin over each title's parsed location), shared with the F1 season guard (sportDue.f1TitleFits)
const titlesJoin = (league: string, game: Title, event: Title) => classify.placeJoin(league, event.location, game.location);
/** A session card's (ESPN) title and a guide title name the same place, as matchBroadcasts joins them. */
function placeJoinTitles(league: string, gameTitle: unknown, eventTitle: unknown) {
    return titlesJoin(league, sessionTitle(league, String(gameTitle || '')), sessionTitle(league, String(eventTitle || '')));
}
/** A cricket listing that names a format the match is not. */
function otherFormat({ game }: Prepared, { format }: ParsedEvent): boolean {
    if (!format || !game.format) return false;
    return (({ t20i: 't20', 'first class': 'first-class', 'list a': 'list-a' } as Record<string, string>)[format] || format) !== game.format;
}
function sameGame(prepared: Prepared, parsed: ParsedEvent): boolean {
    const { game } = prepared, { event } = parsed;
    if ((event.kind && event.kind !== 'event') || game.league !== event.league) return false;
    if (!Number.isFinite(event.start) || !Number.isFinite(event.end)) return false;
    if (isCricket(game.league)) {
        const maximum = MATCH_HOURS[game.format!] || 12;
        const limit = game.start + maximum * H;
        const end = limit; // Cricket endDate is an envelope in the captures, not trusted match duration.
        if (event.end <= game.start || event.start >= end) return false;
        if (otherFormat(prepared, parsed)) return false;
    } else if (WEEKENDS.has(game.league)) {
        // #196: a Supercars card is the whole event weekend (no session times are published): an airing inside it joins
        // when it names the event's track or town (0403, Codex round 1: never another round's replay, nor a bare title).
        if (!(Number.isFinite(game.end) && event.start < game.end! && event.end > game.start)) return false;
        const said = ` ${classify.normText(event.title)} `;
        const words = weekendWords(game);
        if (individual.has(game.league)) {
            // 0407 (0406 Codex round 1, high): never a replay or highlights, and a fight that names its two fighters must be
            // this night's: each side a name on its title
            const p = classify.parseTitle(event.title);
            if (p.replayWord || p.highlightsWord) return false;
            if (game.league === 'UFC' && p.teams && !p.teams.every(side => side.tokens.some(t => words.includes(t)))) return false;
            // 0408 (0407 Codex round 2, medium): a race card is the race: an airing naming another session never joins it
            if (game.session === 'Race' && p.session && p.session.id !== 'race') return false;
        }
        return words.some(w => said.includes(` ${w} `));
    } else if (event.end < game.start || Math.abs(event.start - game.start) > 90 * 60000) return false;
    if (SESSIONS.has(game.league)) {
        return Boolean(parsed.title!.session && prepared.session && parsed.title!.session.id === prepared.session.id &&
            titlesJoin(game.league, prepared.title!, parsed.title!));
    }
    if (prepared.sides.length !== 2) return false;
    return (parsed.pairs || (parsed.pair ? [parsed.pair] : [])).some(pair => {
        // 1.6.1 (#377, A8): a title naming a squad ("[W]", "Women", "U21": parseMatchup's reading, as 1041's) joins by
        // the exact names only a game of that squad (gameSquad: its league's and its sides' names'); one naming none as before
        const squad = pairSquad(pair);
        if (squad && squad !== gameSquad(prepared)) return false;
        const a = pair[0]!.tokens.join(' '), b = pair[1]!.tokens.join(' ');
        return (prepared.sides[0]!.has(a) && prepared.sides[1]!.has(b)) || (prepared.sides[0]!.has(b) && prepared.sides[1]!.has(a));
    }) || (!isCricket(game.league) && (namedByClubNames(prepared, parsed) || namedByNickname(prepared, parsed)));
}
// 1.6.1 (#377, A8): the leagues whose every game is a women's side's, though ESPN names its teams as the clubs ("Arsenal")
const BRACKET_W_RE = /[[(]\s*w\s*[\])]/i, BRACKET_W = '[w]'; // parseMatchup's bracketed women's mark (sportsClassify)
const WOMENS_LEAGUES = classify.WOMENS_LEAGUES; // the one list, which the guide merge (mergeAirings) reads too
const squadWords = (squads: unknown[]) => [...new Set(squads.flatMap(s => String(s || '').split(' ')).filter(Boolean))].sort().join(' ');
/** A guide pair's squad, as parseMatchup reads it ("women", "u21", "reserves"…; "" for none named). */
const pairSquads = new WeakMap<Matchup, string>(); // a guide pair is parsed once an airing and tried against every game of its league
const pairSquad = (pair: Matchup): string => {
    if (!pairSquads.has(pair)) pairSquads.set(pair, squadWords(pair.map(side => side.squad)));
    return pairSquads.get(pair)!;
};
/** A game's squad, parseMatchup's words: its league's (a women's league) and its sides' names' ("England U21"). */
function gameSquad(prepared: Prepared): string {
    if (prepared.pairSquad === undefined) prepared.pairSquad = squadWords([WOMENS_LEAGUES.has(prepared.game.league) ? 'women' : '',
        ...prepared.game.competitors.map(c => (typeof c.name === 'string' ? classify.parseSide(c.name)?.squad : ''))]);
    return prepared.pairSquad;
}
// 504 S6: failing the exact names, each guide side one team's long or short club name (sportsClassify.clubNameMatch:
// "Olympique Lyonnais vs. Union SG" is ESPN's "Lyon" v "Union St.-Gilloise"); matchBroadcasts still joins one game only.
function namedByClubNames(prepared: Prepared, parsed: ParsedEvent): boolean {
    if (!prepared.aliasSides) prepared.aliasSides = prepared.game.competitors.map(c => (Array.isArray(c.aliases) ? c.aliases : [])
        .map(a => (typeof a === 'string' ? classify.parseSide(a) : null)).filter(Boolean) as Side[]);
    const [one, two] = prepared.aliasSides;
    const hit = (aliases: Side[], side: Side) => aliases.some(alias => classify.clubNameMatch(side, alias));
    return (parsed.pairs || (parsed.pair ? [parsed.pair] : [])).some(([a, b]) =>
        (hit(one!, a!) && hit(two!, b!)) || (hit(one!, b!) && hit(two!, a!)));
}
// #296: a guide title in another language ("Packers de Green Bay c. Bears de Chicago", RDS) with no listing in ESPN's
// words names each team by its nickname. Failing the pair above, a title (or one listing's title) joins when it names
// both teams by a name of theirs no other team of the league's games has, and no other of those teams; never a replay or
// highlights, never one team alone; the time window above still applies. Abbreviations and bare cities are not names here.
const ABBR_ALIAS_RE = /^[A-Z0-9]{2,4}$/;
// Opus review of #296: French elision ("L'Avalanche", "l'Inter", "d'Ottawa") is its own word, not "lavalanche"
const nameFold: (s: unknown) => string = s => classify.normText(foldText(s).replace(/(^|[^\p{L}\p{N}])[ldjn]['’](?=\p{L})/gu, '$1 '));
const says = (text: string, key: string) => text.includes(` ${key} `);
const teamId: (c: { id?: unknown; name?: unknown }) => string = c => String(c.id ?? c.name ?? '');
// #319: a squad is an identity, not a flag: women's (w), the age group (u19, u21...), reserves (r), espoirs. A title joins
// only a game whose squad is the same: women's never joins women's U21 or reserves, U19 never U21, senior never any;
// a title naming no squad joins as before (guides often leave "Women" out).
const SQUAD_RE = /(?:^| )(?:(women|womens|woman|femmes?|feminin|feminine|feminines|mujeres|femenino|femenil)|u ?(\d\d)|(reserves?)|(espoirs))(?= |$)/g;
function squadOf(text: string): string {
    const marks = new Set<string>();
    for (const m of text.matchAll(SQUAD_RE)) marks.add(m[1] ? 'w' : m[2] ? `u${m[2]}` : m[3] ? 'r' : 'espoirs');
    return [...marks].sort().join(' ');
}
function leagueNames(games: JoinGame[]) {
    const keys = new Map<string, Set<string>>();
    for (const game of games) for (const c of (Array.isArray(game?.competitors) ? game.competitors : [])) {
        if (!keys.has(teamId(c))) keys.set(teamId(c), new Set());
        for (const a of [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])]) {
            const k = typeof a === 'string' && !ABBR_ALIAS_RE.test(a.trim()) ? nameFold(a) : '';
            if (k && /\p{L}/u.test(k)) keys.get(teamId(c))!.add(k);
        }
    }
    const all = [...keys].flatMap(([id, set]) => [...set].map(k => ({ id, k })));
    // a name that is, or is within, another team's name ("Swans" twice, #281) names neither. A name is within another when
    // it is a run of that name's words (says). The names' words make a trie, walked from each word of each name, so a name
    // costs its words times the longest name it can match, and each name keeps its first team and whether a second names
    // it. Comparing every name with every other cost a 300-game build ~10 ms (H1/L4, #457)
    interface Node { next: Map<string, Node>; key: string | null }
    const root: Node = { next: new Map(), key: null };
    for (const { k } of all) {
        let node = root;
        for (const word of k.split(' ')) {
            if (!node.next.has(word)) node.next.set(word, { next: new Map(), key: null });
            node = node.next.get(word)!;
        }
        node.key = k;
    }
    const owners = new Map<string, { id: string; many: boolean }>(); // a name -> { id: the first team whose names contain it, many: another team's do too }
    for (const o of all) {
        const words = o.k.split(' ');
        for (let i = 0; i < words.length; i++) {
            for (let j = i, node = root.next.get(words[j]!); node; node = node.next.get(words[++j]!)) {
                if (node.key === null) continue;
                const held = owners.get(node.key);
                if (!held) owners.set(node.key, { id: o.id, many: false });
                else if (held.id !== o.id) held.many = true;
            }
        }
    }
    const shared = (id: string, k: string) => { const held = owners.get(k); return Boolean(held && (held.many || held.id !== id)); };
    const distinct = new Map([...keys].map(([id, set]) => [id, [...set].filter(k => !shared(id, k))]));
    return { all, distinct };
}
function guideTexts(parsed: ParsedEvent): string[] {
    if (!parsed.texts) {
        const { event } = parsed;
        // 1.6.1 (#377, A8): the listings' own titles where there are any (the display title is one of them reworded, and can
        // drop "[W]"), and a bracketed "[W]" / "(W)" (parseMatchup's women's mark) kept as a mark no name can be
        const listed = (Array.isArray(event.aliases) ? event.aliases.slice(0, 20) : []).filter(t => typeof t === 'string' && t);
        parsed.texts = (listed.length ? listed : [event.title])
            .filter(t => typeof t === 'string' && t).map(t => ` ${nameFold(t)} ${BRACKET_W_RE.test(t) ? `${BRACKET_W} ` : ''}`)
            // Opus review of #296: the word lists on the folded title, not parseTitle on up to 21 titles an airing
            .filter(t => !classify.replayOrHighlights(t.trim()));
    }
    return parsed.texts;
}
function namedByNickname(prepared: Prepared, parsed: ParsedEvent): boolean {
    const names = prepared.names, sides = prepared.game.competitors;
    if (!names || sides.length !== 2) return false;
    const ids = sides.map(teamId);
    const own = ids.map(id => names.distinct.get(id) || []);
    if (ids[0] === ids[1] || !own[0]!.length || !own[1]!.length) return false;
    const longestFirst = [...own[0]!, ...own[1]!].sort((a, b) => b.length - a.length);
    // Opus review of #296: a women's, under-age or reserve side's game ("Packers c. Bears (Femmes)", "U21") is not the
    // senior one, unless the game itself is that side's; #319: and the same side, not just any squad
    if (prepared.squad === undefined) prepared.squad = squadOf(nameFold([prepared.game.title,
        ...sides.flatMap(c => [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])])].filter(t => typeof t === 'string').join(' ')));
    return guideTexts(parsed).some(text => {
        if (!own.every(keys => keys.some(k => says(text, k)))) return false;
        // A title that names no squad may still be a women's or youth game's own ("WBBL: Sixers v Renegades"); one that names
        // a squad must name the game's
        const squad = squadOf(text);
        if (squad && squad !== prepared.squad) return false;
        // 1.6.1 (#377, A8): a listing marked "[W]" joins only a women's game (gameSquad: by its league or its names)
        if (says(text, BRACKET_W) && !gameSquad(prepared).split(' ').includes('women')) return false;
        let rest = text;
        for (const k of longestFirst) while (says(rest, k)) rest = rest.replace(` ${k} `, ' | ');
        return !names.all.some(o => !ids.includes(o.id) && says(rest, o.k));
    });
}
// Last words that are a country's, not a nickname ("New Zealand", "Western Australia")
const PLACE_WORDS = new Set(['africa', 'australia', 'emirates', 'england', 'guinea', 'indies', 'islands', 'lanka', 'states', 'zealand']);
/**
 * Cricket guides name a side by its nickname, which ESPN's names lack: "Sixers" of "Sydney Sixers" (the last word of its
 * name without "Women", four letters or more, no other side of its league here ending in it or called it), and the national
 * sides' own (sportsFixtures: "Blackcaps", "White Ferns"). The games with those as aliases, for the pages' guide joins
 * only (never a recording rule's); the join still needs both sides named, in the game's own league.
 */
function withNicknames<G extends { league: string | null; competitors: { name?: string | undefined; aliases: string[] }[] }>(games: G[]): G[] {
    const words = (s: string) => s.toLowerCase().replace(/\s+women$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const last = (team: string) => { const w = words(team).split(' '), end = w[w.length - 1]!; return w.length > 1 && end.length >= 4 && !PLACE_WORDS.has(end) ? end : null; };
    const sides = new Map<string, string[]>();
    for (const g of games) {
        if (!sides.has(String(g.league))) sides.set(String(g.league), []);
        for (const c of g.competitors || []) if (c.name) sides.get(String(g.league))!.push(c.name);
    }
    const nicknames = (league: string, team: string) => {
        const nick = last(team), others = sides.get(league)!.filter(t => words(t) !== words(team));
        return [...fixtures.cricketNicknames(team), ...(nick && !others.some(t => last(t) === nick || words(t) === nick) ? [nick] : [])];
    };
    return games.map(g => !g.league || !isCricket(g.league) ? g : { ...g,
        competitors: (g.competitors || []).map(c => c.name ? { ...c, aliases: [...(c.aliases || []), ...nicknames(g.league!, c.name)] } : c) });
}
// a day label closing a cricket title ("South Africa v Australia, Day 5") would be read as part of the second team's name
const DAY_LABEL_RE = /,?\s+day\s+\d+(?:,?\s+session\s+\d+)?\s*$/i;
const bareDay = (title: unknown) => String(title || '').replace(DAY_LABEL_RE, '');
/** A cricket listing without its day label; any other as it is. */
const withoutDay = <E extends GuideEvent>(e: E): E => (!isCricket(e.league) ? e : { ...e, title: bareDay(e.title), aliases: (e.aliases || []).map(bareDay) });
/** matchBroadcasts as the pages join (never a recording rule): cricket's nicknames and day labels; `events` come back as given. */
function matchForPages<E extends GuideEvent>(games: JoinCandidate[], events: E[], represented?: Set<string>, unresolved?: Set<string>, endedAt?: Map<string, number | null>, known?: JoinCandidate[]): Map<string, E[]> {
    const given = new Map<E, E>();
    const read = events.map(e => {
        const copy = withoutDay(e);
        given.set(copy, e);
        return copy;
    });
    const found = matchBroadcasts(withNicknames(games), read, represented, unresolved, endedAt, known && withNicknames(known));
    return new Map([...found].map(([id, on]) => [id, on.map(e => given.get(e)!)]));
}
/** Whether every game is between the same two sides, by their full names. */
const sameSides = (games: JoinGame[]): boolean => new Set(games.map(g => (g.competitors || []).map(c => classify.normText(c.name || '')).sort().join('|'))).size === 1;
// `known` (Codex review of #296, high): more games whose teams the nickname join must see, the league's whole catalogue
// where `games` is a part of it (a team rule's own games, a recording's nearby ones): a name another team shares, or a
// title that also names another game's teams, must not join just because that game was left out.
function matchBroadcasts<E extends GuideEvent>(games: JoinCandidate[], events: E[], represented?: Set<string>, unresolved?: Set<string>, endedAt?: Map<string, number | null>, known?: JoinCandidate[]): Map<string, E[]> {
    const join = guideJoin<E>(games, represented, unresolved, endedAt, known);
    for (const event of events) join.take(event);
    return join.found;
}
/** The join itself, taking one guide event at a time: fixtureListings.mts feeds it in slices. */
function guideJoin<E extends GuideEvent>(games: JoinCandidate[], represented = new Set<string>(), unresolved = new Set<string>(), endedAt = new Map<string, number | null>(), known: JoinCandidate[] = []) {
    const found = new Map(games.map(g => [g.id, [] as E[]])), byLeague = new Map<string, Prepared[]>();
    for (const game of games as JoinGame[]) {
        if (!byLeague.has(game.league)) byLeague.set(game.league, []);
        byLeague.get(game.league)!.push(prepareGame(game));
    }
    for (const [league, prepared] of byLeague) {
        const names = leagueNames([...prepared.map(p => p.game), ...(Array.isArray(known) ? known.filter(g => g?.league === league) as JoinGame[] : [])]);
        for (const p of prepared) p.names = names;
    }
    const take = (event: E, parsed = prepareEvent(event)): void => {
        if (event.kind && event.kind !== 'event') return;
        const candidates = (byLeague.get(event.league) || []).filter(g => sameGame(g, parsed));
        // Mark even ambiguous/terminal candidates as represented. A fallback must not bypass
        // conservative joins or revive a final after its delayed retention expires.
        const leagueGames = byLeague.get(event.league) || [];
        // Unknown-format cricket may be a later day OR a rematch. Keep the guide listing visible,
        // but never let fallback turn an uncertain identity into wider playback permission (L2).
        if (!candidates.length && isCricket(event.league) && leagueGames.some(g => !g.game.format &&
            event.start >= g.game.start && event.start < g.game.start + 120*H &&
            sameGame(prepareGame({...g.game,start:event.start}),parsed))) unresolved.add(event.id);
        // Short-format windows normally decide the join. For cricket only, use a clearly nearest start
        // if a broad listing overlaps multiple games; ties and near-ties remain unmatched.
        if (candidates.length > 1 && isCricket(event.league)) {
            candidates.sort((a, b) => Math.abs(a.game.start - event.start) - Math.abs(b.game.start - event.start));
            const first = Math.abs(candidates[0]!.game.start - event.start), second = Math.abs(candidates[1]!.game.start - event.start);
            if (second - first >= H) candidates.splice(1);
            // #458: ESPN lists some matches under two series (two ids, the same sides and start): one match, not two to tell
            // apart. The same two sides never start two matches within an hour; the lower id is the one, every time.
            else if (Math.abs(candidates[0]!.game.start - candidates[candidates.length - 1]!.game.start) < H && sameSides(candidates.map(c => c.game)))
                candidates.sort((a, b) => (a.game.id < b.game.id ? -1 : 1)).splice(1);
        }
        // A later programme can be a new same-team game missing from the partial catalog.
        // Use only eligible delayed completion, never latest/raw completion or endDate. Without an
        // observed transition, a different later-starting guide window stays an uncertain listing.
        if (candidates.length && candidates.every(g => endedAt.has(g.game.id) &&
            (endedAt.get(g.game.id)===null ? event.start>g.game.start : event.start>=endedAt.get(g.game.id)!))) {
            unresolved.add(event.id);
            return;
        }
        if (candidates.length) represented.add(event.id);
        if (candidates.length === 1) found.get(candidates[0]!.game.id)!.push(event);
    };
    return { found, take, byLeague };
}
// #191 (0386): `ongoing` (the card's projected status is live, break or suspended) applies the overrun rule
// (sportOverrun.mts): a channel whose airing of the game has ended within OVERRUN_MAX is projected as still airing,
// `overrun: true` with its end rolled on. `ended` are the game's matched airings that have already ended.
function channelsFor(events: GuideEvent[], now: number, includeUpcoming=false, times=false, ongoing=false, ended: GuideEvent[]=[]): CardChannel[] {
    const seen=new Set<string>(),out: CardChannel[]=[];
    // C-I live is stamped when its per-minute cache is built; eligibility uses current airing bounds.
    const current=events.filter(e=>(e.start<=now && now<e.end) || (includeUpcoming && e.start>now));
    const over=new Map(ongoing ? [...events,...ended].filter(e=>e.end<=now).map(e=>[e.id,e]) : []);
    for(const event of [...current,...over.values()]) {
        const gone=event.end<=now;
        for(const c of event.channels || []) {
            const key=`${c.sourceId}:${c.stableId || c.id}`;
            if(seen.has(key)) continue;
            const extended=overrunEnd(Number.isFinite(c.end) ? c.end : event.end,ongoing,now);
            if(gone && extended===null) continue; // an ended airing counts only while the overrun rule extends it
            seen.add(key);
            out.push(projectChannel(c,times,extended));
        }
    }
    return out;
}
// Explicit projection: no upstream URL, alias prose, internal fields or credentials reach the client.
function projectChannel(c: GuideChannel,times: boolean,extended: number | null=null): CardChannel {
    return {sourceId:c.sourceId,id:c.id,stableId:c.stableId || null,name:c.name,number:c.number || null,logo:c.logo || null,quality:c.quality || null,
        ...(c.nameKey ? {nameKey:c.nameKey} : {}),
        ...(c.measured ? {measured:{label:c.measured.label,fps:c.measured.fps ?? null}} : {}), // #265 step 2 (D-65)
        // 0381: the channel's own airing bounds (C-I), only when asked for (the front page).
        ...(times ? {start:Number.isFinite(c.start) ? c.start : null,end:extended ?? (Number.isFinite(c.end) ? c.end : null)} : {}),
        // #353 (Codex round 1, high; C-R additive): an overrun channel's own guide end, for which recording is the game's
        // and for `slots` (the rolled `end` is for Watch only)
        ...(times && extended!==null && Number.isFinite(c.end) ? {guideEnd:c.end!} : {}),
        ...(extended!==null ? {overrun:true as const} : {})};
}
// #353 (C-R additive): `channels` holds each channel once (its first airing), so a Test's day two on day one's channel is
// not among them. A card's `slots` are `channels` and then every later airing, not yet ended, of one of those channels
// that overlaps none of its airings already listed (each channel's own C-I start/end; one without them adds nothing);
// present only when there is such an airing. Recording pickers choose among them.
function slotsFor(channels: CardChannel[], events: GuideEvent[], now: number): CardChannel[] | null {
    const keyOf: (c: GuideChannel | CardChannel) => string=c=>`${c.sourceId}:${c.stableId || c.id}`;
    const listed=new Map<string, { start: number; end: number }[] | null>();
    // each listed airing by its guide bounds, never an overrun's rolled end (#353, Codex round 1)
    for(const c of channels) listed.set(keyOf(c),Number.isFinite(c.start) && Number.isFinite(c.end) ? [{start:c.start!,end:c.guideEnd ?? c.end!}] : null);
    const extra: CardChannel[]=[];
    for(const event of events) for(const c of event.channels || []) {
        const own=listed.get(keyOf(c));
        if(!own || !Number.isFinite(c.start) || !Number.isFinite(c.end) || c.end!<=now || c.end!<=c.start!) continue;
        if(own.some(o=>c.start!<o.end && c.end!>o.start)) continue;
        const slot=projectChannel(c,true);
        own.push({start:slot.start!,end:slot.end!});
        extra.push(slot);
    }
    return extra.length ? [...channels,...extra.sort((a,b)=>a.start!-b.start!)] : null;
}
// Football period 5 is the shoot-out: with spoilers hidden it reveals a draw, so penalties are never projected.
function progressFor(game: { id: string },progress: Progress,hidden: unknown): Progress {
    if(!hidden || !game.id.startsWith('espn:soccer/') || !((progress.period as number)>=5)) return progress;
    const {period,...rest}=progress;
    return rest;
}
// 0381 (D-39): which followed names (teams[league]) a card's competitors are. F1: a followed driver races in every session.
// #197: a card that lists its players (a draw, field, fight card or entry list) is followed only for the names in it; a
// motorsport card without one (MotoGP, Supercars) for every name no other series lists (`listedBy`: name -> leagues),
// since the sport's names are one list under each of its leagues.
// #377 (Codex round 1 on 0997, H2): `withheld` (spoilers hidden or a score delay): a tennis card only by the names known
// before any result (its `safePlayers`, sportIndividual.knownBefore: the events page's rule), never by who is still in;
// a card stored before 0998 has none, so none (fail closed) until the collector reads it again. playersFor is that one
// choice, for the follows here, the front page's recording withholding (sportFront) and the names route (0999).
function playersFor(g: Pick<GameMeta, 'league' | 'players' | 'safePlayers'> | null | undefined,withheld=false): string[] | undefined {
    const tennis=individual.LEAGUES[g?.league as keyof typeof individual.LEAGUES]?.kind==='tennis';
    return withheld && tennis ? (Array.isArray(g!.safePlayers) ? g!.safePlayers : []) : g?.players;
}
function followMatchesFor(g: Followable,teams: FollowedTeams | null | undefined,listedBy=new Map<string, Set<string>>(),withheld=false): FollowMatch[] {
    const names=(teams?.[g.league] || []).filter(n=>typeof n==='string' && n);
    if(!names.length) return [];
    const players=playersFor(g,withheld);
    if(Array.isArray(players)) {
        const listed=new Set(players.map(individual.personKey));
        return names.filter(name=>listed.has(individual.personKey(name))).map(name=>({name,competitor:null}));
    }
    if(MOTOR.has(g.league)) return names.filter(name=>![...(listedBy.get(individual.personKey(name)) || [])].some(l=>l!==g.league))
        .map(name=>({name,competitor:null}));
    const out: FollowMatch[]=[];
    for(const name of names) {
        const wanted=norm(name);
        if(!wanted) continue;
        const competitor=g.competitors.findIndex(c=>[c.name,...(c.aliases || [])].some(a=>typeof a==='string' && norm(a)===wanted));
        if(competitor>=0) out.push({name,competitor});
    }
    return out;
}
// #197: which motorsport series list each driver or rider (by personKey) in the catalogue's entry lists.
function driversListed(catalog: GameMeta[]) {
    const out=new Map<string, Set<string>>();
    for(const g of catalog) if(MOTOR.has(g.league) && Array.isArray(g.players)) for(const name of g.players) {
        const key=individual.personKey(name);
        if(!out.has(key)) out.set(key,new Set());
        out.get(key)!.add(g.league);
    }
    return out;
}
// #218: a weekly league (NFL, AFL, EPL...) with nothing on or due within the front page's `hours` shows its next round
// instead of nothing: the first game later than that (up to ROUND_AHEAD, what the collector looks ahead) and every game of
// the league within ROUND_SPAN of it. Whole-event leagues (tennis, golf, UFC, IndyCar, NASCAR) are not rounds.
const ROUND_AHEAD = 14 * 24 * H, ROUND_SPAN = 4 * 24 * H;
function nextRounds(catalog: SourceGame[], selected: Map<string, Observation>, now: number, hours: number) {
    const byLeague = new Map<string, SourceGame[]>(), out = new Set<string>();
    for (const g of catalog) {
        if (individual.has(g.league)) continue;
        if (!byLeague.has(g.league)) byLeague.set(g.league, []);
        byLeague.get(g.league)!.push(g);
    }
    for (const list of byLeague.values()) {
        const state: (g: SourceGame) => string = g => selected.get(g.id)?.data.state || 'unknown';
        const open: (g: SourceGame) => boolean = g => ['scheduled', 'unknown'].includes(state(g));
        if (list.some(g => ['live', 'break', 'suspended'].includes(state(g)) || (open(g) && g.start > now - 12 * H && g.start <= now + hours * H))) continue;
        const later = list.filter(g => open(g) && g.start > now + hours * H && g.start <= now + ROUND_AHEAD).sort((a, b) => a.start - b.start);
        for (const g of later) if (g.start <= later[0]!.start + ROUND_SPAN) out.add(g.id);
    }
    return out;
}
// #223: a followed team with nothing on or due within the front page's `hours` shows its own next game, however far ahead
// (the collector reads it from the team's schedule, teamsAhead), as a next-round card: a team on a bye, or whose league
// has games inside the window (so no next round, nextRounds) but not its own. Whole-event leagues and motorsport are not
// teams. `teams` as buildDashboard's (league -> names).
function followNext(catalog: SourceGame[], selected: Map<string, Observation>, now: number, hours: number, teams: FollowedTeams | null | undefined) {
    const out = new Set<string>();
    const state: (g: SourceGame) => string = g => selected.get(g.id)?.data.state || 'unknown';
    const open: (g: SourceGame) => boolean = g => ['scheduled', 'unknown'].includes(state(g));
    for (const [league, names] of Object.entries(teams || {})) {
        if (individual.has(league) || MOTOR.has(league) || !Array.isArray(names)) continue;
        const list = catalog.filter(g => g.league === league);
        for (const name of names) {
            const own = list.filter(g => followMatchesFor(g, { [league]: [name] }).length);
            if (own.some(g => ['live', 'break', 'suspended'].includes(state(g)) || (open(g) && g.start > now - 12 * H && g.start <= now + hours * H))) continue;
            const next = own.filter(g => open(g) && g.start > now + hours * H).sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))[0];
            if (next) out.add(next.id);
        }
    }
    return out;
}
// Front-page options (0381), all off for /dashboard: keepFinishedToday keeps today's finals, `teams` marks followed
// cards, `spoilerFree` (the household switch) overrides the account's avoidSpoilers, channelTimes projects airing bounds,
// upcomingHours keeps what starts within that many hours whatever its local day (tomorrow's fixtures; 0382).
// guideCards (#194, D-41): false makes the fixture the only source of games, the guide only adding channels to them.
// nations (#195, D-41): the International groups in which the account follows a nation: there, a game that is not a
// tournament's shows only when a followed name plays in it (sportGroups.mts).
/** The ESPN cricket series a fixed league owns (BBL, WBBL, Sheffield Shield...): never an International group's (#195). */
const fixedCricketSeries = () => new Set(Object.values(fixtures.ESPN_LEAGUE_PATHS).flat()
    .filter(p => typeof p === 'string' && p.startsWith('cricket/')).map(p => p.slice(8)));
/**
 * #212 (server 0451): an International group card from a fixed league's series, stored by a build before 0435. The group
 * never reads those series again, so nothing corrects it: never shown, and the collector forgets it.
 */
function strayGroupCard(g: { id: string; league: string }, fixed = fixedCricketSeries()) {
    return CRICKET_GROUPS.includes(g.league) && fixed.has(/^espn:cricket\/(\d+):/.exec(g.id)?.[1]!);
}

/**
 * #425 (1.19.0): (game, side id) -> the side's ESPN dark-background badge from its league's kept roster (ESPN's /teams
 * gives `logos` with a "dark" variant; a scoreboard gives only the default crest, black for some clubs), else null. Only
 * an ESPN game's sides carry ESPN ids. `rosterOf(league)` (the worker passes sportsFixtures.teamsOf on its own read-only
 * database; none: no change) is read once per league per call of buildDashboard.
 */
/** #421 (1.19.0): a stored side colour, only six lower-case hex digits (what sportsScoresEspn keeps); else null. */
const teamColor: (v: unknown) => string | null = v => typeof v==='string' && /^[0-9a-f]{6}$/.test(v) ? v : null;

function darkLogos(rosterOf: DashboardOptions['rosterOf']) {
    const byLeague=new Map<string, { map: Map<string, string>; misnamed: (id: unknown, name: unknown) => unknown }>();
    const of=(g: GameMeta)=>{
        if(!byLeague.has(g.league)) {
            let map=new Map<string, string>(), misnamed: (id: unknown, name: unknown) => unknown=()=>false;
            try {
                // Codex R2 on 1.19.0: by id, as before (the misnamed entry's id is a real club's under its own name), but a side
                // under that entry's id and name (ESPN's GCFC "Sydney Swans") takes no badge at all (misnamed, below)
                const roster: Raw[]=rosterOf!(g.league) || [];
                map=new Map(roster.filter(t=>t?.id && t.logoDark && typeof t.logo==='string').map(t=>[String(t.id),t.logo]));
                misnamed=fixtures.misnamed(roster);
            }
            catch { map=new Map(); misnamed=()=>false; }
            byLeague.set(g.league,{map,misnamed});
        }
        return byLeague.get(g.league)!;
    };
    const espnSide=(g: GameMeta,id: unknown)=>typeof rosterOf==="function" && !!id && typeof g.id==='string' && g.id.startsWith('espn:');
    const dark=(g: GameMeta,id: unknown)=>espnSide(g,id) ? of(g).map.get(String(id)) || null : null;
    /** Codex R2 on 1.19.0: a side ESPN names with the misnamed entry's id and name: its game feed badge is that entry's too */
    dark.misnamed=(g: GameMeta,id: unknown,name: unknown)=>espnSide(g,id) && of(g).misnamed(id,name);
    return dark;
}

function buildDashboard(store: DashboardSource,{now=Date.now(),userId,league=null,events=[],leagues=null,follow=null,broadLeagues=new Set(),timezone:zone=timezone(),
    keepFinishedToday=false,teams=null,spoilerFree,channelTimes=false,upcomingHours=0,endedEvents=[],guideCards=true,nations=[],rosterOf=null}: DashboardOptions={}): Dashboard {
    const narrowed=new Set(nations);
    const prefs=store.preferences(userId),today=localDay(now,zone);
    const hidden=typeof spoilerFree==='boolean' ? spoilerFree : prefs.avoidSpoilers;
    // #377 (H2): results withheld from this account (spoilers hidden, or a score delay): follows only by names known before
    const withheld=hidden || prefs.scoreDelaySeconds>0;
    const followMatches: Record<string, FollowMatch[]> | null=teams ? {} : null;
    // All catalog entries participate in ambiguity checks, even when filtered out of the requested view.
    const view=store.view(now,prefs.scoreDelaySeconds);
    const endedAt=new Map([...view.selected].filter(([,s])=>s.data.state==='finished')
        .map(([id,s]): [string, number | null]=>[id,s.finishedAt===null ? null : s.finishedAt+prefs.scoreDelaySeconds*1000]));
    const catalog=view.catalog,listedBy=driversListed(catalog),represented=new Set<string>(),unresolved=new Set<string>(),matches=matchForPages(catalog,events,represented,unresolved,endedAt),games: DashboardCard[]=[];
    // #191: airings that have already ended (sportsEvents.endedEvents), joined exactly as the current ones but on their own,
    // so they never change a card's `events`, nor which guide listings count as represented or unresolved.
    const endedMatches=matchForPages(catalog,endedEvents.filter(e=>e.end<=now),new Set<string>(),new Set<string>(),endedAt);
    const rounds=upcomingHours>0 && !league ? new Set([...nextRounds(catalog,view.selected,now,upcomingHours),...followNext(catalog,view.selected,now,upcomingHours,teams)]) : new Set<string>();
    const fixedSeries=fixedCricketSeries();
    // O4 (Codex round 2 on 1.4.3, high): a side's record is ESPN's latest, cumulative over its games, so it is left out
    // on every card of a team with a result this account cannot see yet: a final the collector has seen (finishedAt)
    // that the delayed view does not show final (a score delay), wherever that game is (listed here or not)
    const heldTeams=heldTeamsOf(catalog,view.selected,view.finals || new Set());
    const darkLogo=darkLogos(rosterOf);
    for(const g of catalog) {
        if(league && league!==g.league || leagues && !leagues.has(g.league) || strayGroupCard(g,fixedSeries)) continue;
        if(narrowed.has(g.league) && !isTournament(g) && !followMatchesFor(g,teams,listedBy,withheld).length) continue;
        if(follow && !broadLeagues.has(g.league) && !follow.some(k=>classify.canonicalLeague(k)===g.league)) {
            const teams=follow.map(classify.teamFollow).filter(t=>t?.league===g.league) as { league: string; team: string }[];
            if(teams.length && !teams.some(t=>g.competitors.some(c=>c.aliases.some(a=>norm(a)===norm(t.team))))) continue;
        }
        const selected=view.selected.get(g.id);
        const at=selected?.observedAt ?? null;
        // 0407 (0406 Codex round 1, medium): a tournament between matches or rounds is polled every BREAK_POLL, not hot:
        // its break stays fresh that long (plus the usual two minutes).
        const allowance=individual.has(g.league) && selected?.data.state==='break' ? BREAK_POLL+120000 : 120000;
        const fresh=at!==null && now-at <= prefs.scoreDelaySeconds*1000+allowance;
        const state=selected?.data.state || 'unknown';
        const ongoing=['live','break','suspended'].includes(state);
        const airings=matches.get(g.id)!;
        const onGuide=airings.some(e=>e.start<=now && now<e.end);
        // A just-started cross-midnight game must not vanish while delayed history is unknown.
        // Keep neutral pending cards within conservative sport bounds; never inspect an undelayed final.
        const pendingHours=isCricket(g.league) ? ({t20:4.5,odi:9,'list-a':9,test:120,'first-class':120} as Record<string, number>)[g.format!] || 12 : 12;
        const pending=['unknown','scheduled'].includes(state) && g.start<=now && now-g.start<=pendingHours*H;
        const horizon=league ? now+72*H : Infinity;
        const recent=state==='finished' && selected!.finishedAt!==null && now<selected!.finishedAt+prefs.scoreDelaySeconds*1000+H;
        // A final from today stays on the front page with its (delayed) result, however long ago it ended; so does a recent
        // one that started on the household's yesterday (after local midnight it was drawn `unknown`, without its result).
        const finalToday=keepFinishedToday && state==='finished' && (recent || localDay(g.start,zone)===today);
        if(state==='finished' && !recent && !finalToday) continue;
        const upcoming=upcomingHours>0 && ['scheduled','unknown'].includes(state) && g.start>now && g.start<=now+upcomingHours*H;
        // #197: a tournament spans days: it is today's on every day it runs, whatever day it began.
        const running=individual.has(g.league) && Number.isFinite(g.end) && g.start<=now && now<g.end! && !['finished','cancelled','postponed'].includes(state);
        const nextRound=rounds.has(g.id);
        if(g.start>horizon || (!league && localDay(g.start,zone)!==today && !ongoing && !recent && !pending && !onGuide && !upcoming && !running && !nextRound)) continue;
        if(g.start<now-8*24*H && !running || (g.start<now-12*H && !ongoing && !recent && !finalToday && !pending && !onGuide && (!g.end || g.end<now))) continue;
        const terminal=['finished','cancelled','postponed'].includes(state);
        // #343: a final that is listed at all (today's, or recent: its result hour) shows its result however long ago it was last read.
        const kept=state==='finished';
        const shown=fresh || kept; // a final does not go stale
        const scheduled=g.start>now && (state==='scheduled' || !selected);
        const projectedState=scheduled ? 'scheduled' : kept ? 'finished' : !fresh ? 'unknown' : state;
        // #191: only the status this card reports (delayed, eligible, fresh) extends an overrunning airing.
        const extend=!terminal && ['live','break','suspended'].includes(projectedState);
        const liveChannels=terminal ? [] : channelsFor(airings,now,false,channelTimes,extend,endedMatches.get(g.id));
        const channels=liveChannels.length ? liveChannels : terminal ? [] : channelsFor(airings,now,true,channelTimes);
        const slots=channelTimes && channels.length ? slotsFor(channels,airings,now) : null;
        // O4 (C-O/C-R additive): a side's ESPN record, never for an account that avoids spoilers. The catalogue's record
        // is ESPN's latest, which counts this game once it ends: so not while the card (the delayed view) is behind a
        // final the collector has already seen (finishedAt), nor on a card whose state is not known.
        const recordShown=!hidden && projectedState!=='unknown' && (projectedState==='finished' || (g.finishedAt==null && !view.finals?.has(g.id)));
        const card: DashboardCard={id:g.id,league:g.league,title:g.title,start:g.start,end:g.end,session:g.session,circuit:g.circuit,
            venue:venueOf(g.venue),format:g.format || null,...(g.stage ? {stage:g.stage} : {}),
            // 1.14.0 (C-R additive): the competition's ESPN logo, raw here: C-R registers it through the logo cache
            // (sportFront.withRecordings), C-O leaves it out (routes/sports.mts); null when the catalogue has none
            competitionLogo:typeof g.competitionLogo==='string' && g.competitionLogo ? g.competitionLogo : null,
            // #334 (C-O additive): `abbreviation`, ESPN's team code, only when the catalogue has a plausible one.
            // L5 (C-O additive, 1.6.2): `shortName`, ESPN's short team name, only when the catalogue has one.
            // #425 (1.19.0): a side's badge is its league roster's dark-background variant when the roster has one
            // Codex R2 on 1.19.0: no badge for a side under ESPN's misnamed roster entry (its id and name; the Gold Coast crest)
            // #421 (C-O/C-R additive, 1.19.0): `color`, `alternateColor`, ESPN's team colours (six hex), only when known.
            competitors:g.competitors.map(({id,name,logo,abbreviation,shortName,record,color,alternateColor})=>({id,name,logo:darkLogo.misnamed(g,id,name) ? null : darkLogo(g,id) || logo,
                ...(teamColor(color) ? {color:teamColor(color)!} : {}),...(teamColor(alternateColor) ? {alternateColor:teamColor(alternateColor)!} : {}),...(teamCode(abbreviation) ? {abbreviation:teamCode(abbreviation)!} : {}),
                ...(typeof shortName==='string' && shortName.trim() ? {shortName:shortName.trim().slice(0,40)} : {}),
                ...(recordShown && typeof record==='string' && record && !heldTeams.has(teamKey(g,id)) ? {record} : {})})),
            status:projectedState, ...(fresh && selected!.data.breakLabel ? {breakLabel:selected!.data.breakLabel}:{}),
            // 0464 (#235): a final from today is fresh: its result does not change, and clients draw scores only when fresh.
            freshness:!selected ? 'buffering' : shown ? 'fresh' : 'stale',observedAt:at,
            progress:shown ? progressFor(g,selected!.data.progress,hidden) : {},
            availability:liveChannels.length || (g.start>now && channels.length) ? 'matched' : airings.length ? 'unavailable' : 'unmatched',
            broadcastStatus:liveChannels.length ? 'on-tv' : channels.length ? 'scheduled' : 'unavailable',channels,...(slots ? {slots} : {}),
            // Upcoming event references retain the existing details/record workflow without inventing channels.
            events:airings.map(e=>({id:e.id,start:e.start,end:e.end})),
            canWatch:liveChannels.length>0 && !['finished','cancelled','postponed'].includes(state),...(nextRound ? {nextRound:true} : {})};
        // #203 (D-42 point 5): coverage on air with play within 30 min; status stays scheduled (sportOnAir.mts).
        if(onAir.onAir({status:projectedState,start:g.start,now,airings:onAir.channelAirings(airings)})) card.onAir=true;
        if(!hidden && shown && selected!.data.scores!==null) card.scores=selected!.data.scores;
        if(!hidden && shown && selected!.data.situation) card.situation=selected!.data.situation;
        if(followMatches) {
            const found=followMatchesFor(g,teams,listedBy,withheld);
            card.followed=found.length>0;
            if(found.length) followMatches![g.id]=found;
            // #249 (0493, C-R additive): which sides are followed, as the server matched them (aliases and
            // abbreviations: a follow saved as "ARI" is the Arizona Cardinals), so a client never guesses from names.
            const sides=([...new Set(found.map(m=>m.competitor).filter(Number.isInteger))] as number[]).sort((a,b)=>a-b);
            if(sides.length) card.followedSides=sides;
        }
        games.push(card);
    }
    // C-I has already selected configured follows/categories. Preserve guide-only coverage,
    // including leagues without a score adapter. Never treat guide airtime as confirmed play.
    const seenGuide = new Set<string>();
    for (const e of guideCards ? events : []) {
        if ((e.kind && e.kind !== 'event') || represented.has(e.id) || seenGuide.has(e.id) ||
            (league && league !== e.league) || !Number.isFinite(e.start) || !Number.isFinite(e.end) ||
            e.end <= now || e.end <= e.start || e.start > now+72*H) continue;
        const onNow = e.start <= now && now < e.end;
        const upcoming = upcomingHours > 0 && e.start > now && e.start <= now + upcomingHours*H;
        if (!league && localDay(e.start,zone)!==today && !onNow && !upcoming) continue;
        seenGuide.add(e.id);
        const liveChannels=unresolved.has(e.id) ? [] : channelsFor([e],now,false,channelTimes),channels=unresolved.has(e.id) ? [] : liveChannels.length ? liveChannels : channelsFor([e],now,true,channelTimes);
        games.push({id:`guide:${e.id}`,dataSource:'guide',league:e.league,
            // Guide titles are not trusted neutral team metadata. Do not expose result prose in hidden mode.
            title:hidden ? `${e.league} · Guide event` : e.title,
            start:e.start,end:e.end,session:null,circuit:null,venue:null,format:null,competitors:[],
            status:e.start>now ? 'scheduled' : 'unknown',freshness:'unavailable',observedAt:null,progress:{},
            availability:unresolved.has(e.id) ? 'unmatched' : channels.length ? 'matched' : 'unavailable',
            broadcastStatus:liveChannels.length ? 'on-tv' : channels.length ? 'scheduled' : 'unavailable',
            channels,events:[{id:e.id,start:e.start,end:e.end}],canWatch:liveChannels.length>0,...(followMatches ? {followed:false} : {})});
    }
    const order: Record<string, number>={live:0,break:1,suspended:2,scheduled:3,unknown:4,postponed:5,cancelled:6,finished:7};
    games.sort((a,b)=>(order[a.status]!-order[b.status]!) || a.start-b.start || a.id.localeCompare(b.id));
    return {now,timezone:zone,leagues:[...new Set([...(leagues || []),...games.map(g=>classify.canonicalLeague(g.league)).filter(Boolean) as string[]])].sort(),scope:league ? 'league' : 'today',hours:league ? 72 : null,preferences:prefs,games,
        ...(followMatches ? {followMatches} : {})};
}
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
                json = await fetchJson(seasonStore.urlOf(part), { signal: controller.signal, maxBytes: seasonStore.MAX_BYTES,
                    onParsed: (bytes: number, ms: number) => cost.parsed(counting, bytes, ms) });
            } catch (error: Raw) {
                if (!error?.hostBackoffRecorded) requestPolicy.observe(error?.status, error?.retryAfter, clock());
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
                    if (job.hot && existing?.data) existing.nextAt = Math.min(existing.nextAt, existing.data.observedAt + 30000);
                    else if (job.warm && existing?.data) existing.nextAt = Math.min(existing.nextAt, existing.data.observedAt + BREAK_POLL);
                    const data = await read(job.url, job.hot ? 30000 : job.warm ? BREAK_POLL : job.ttl || 900000, {cold:!job.hot,maxCold,maxBytes:individual.has(job.league) ? individual.MAX_BYTES : undefined});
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
                for (const game of answer.games) facts.push(officialGames.factOf(game, feedAsked.get(answer)!, true));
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
function start(options: Partial<CollectorOptions> = {}): void { if(collectorEnabled() && !runtime) {runtime=createCollector({store:store(),onCoverage:()=>fixtures.scheduleRefresh(),onReads:fixtureWatch.note,season:true,...options});runtime.start();} } // options: tests only
function stop(): void {runtime?.stop();runtime=null;sportsDashboardResponse.close();}
export const response: (options: Parameters<typeof sportsDashboardResponse.response>[0]) => Promise<Raw> = options => sportsDashboardResponse.response(options);
/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { collectorEnabled, buildDashboard };
const buildDashboardExport = (...args: Parameters<typeof buildDashboard>) => stubs.buildDashboard(...args);
const collectorEnabledExport = (...args: Parameters<typeof collectorEnabled>) => stubs.collectorEnabled(...args);
export {
    teamKey, progressFor, playersFor, followMatchesFor, BREAK_POLL, collectorEnabledExport as collectorEnabled, localDay, timezone,
    matchBroadcasts, matchForPages, guideJoin, prepareEvent, prepareGame, sameGame, otherFormat, gameSquad, pairSquad, withoutDay, withNicknames, placeJoinTitles, buildDashboardExport as buildDashboard, createCollector, store, start, stop, noteLook, cadence
};