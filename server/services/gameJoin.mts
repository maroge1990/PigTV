/** Which of the guide's listings are a game's: the join of the score catalogue's games to guide airings, for the pages, the recorder and the rules. */
import * as classify from './sportsClassify.mts';
import * as fixtures from './sportsFixtures.mts';
import { isCricket, MATCH_HOURS } from './sportCatalog.mts';
import * as individual from './sportIndividual.mts';
import { foldText } from './textFold.mts';
import type { GameMeta } from './sportsDashboardStore.mts';

const H = 3600000;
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
    /** Of one-day cricket, live on its reserve day (sportsClassify): the recording rules' reading only. */
    resumed?: boolean | undefined;
}
type Side = NonNullable<ReturnType<typeof classify.parseSide>>;
type Matchup = NonNullable<ReturnType<typeof classify.parseMatchup>>;
type Title = ReturnType<typeof classify.parseTitle>;
type LeagueNames = ReturnType<typeof leagueNames>;
/** What the guide join reads of a game. */
export interface JoinGame {
    id: string; league: string; start: number; end?: number | null | undefined; title?: string | undefined;
    session?: string | null | undefined; circuit?: GameMeta['circuit']; format?: string | null | undefined;
    competitors: { id?: string | number | null | undefined; name?: string | undefined; aliases: string[] }[];
    /** #594: the starts it had before this one (officialGames). */
    was?: number[] | undefined;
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
export const MOTOR = new Set(['F1', 'MotoGP', 'Supercars', 'IndyCar', 'NASCAR']);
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
export const norm: (v: string) => string = v => classify.parseSide(v)?.tokens.join(' ') || '';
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
export function prepareGame(game: JoinGame): Prepared {
    return { game, sides: game.competitors.map(t => new Set(t.aliases.map(norm))),
        title: SESSIONS.has(game.league) ? sessionTitle(game.league, game.title!) : null,
        session: SESSIONS.has(game.league) ? sessionTitle(game.league, game.session!).session : null };
}
export function prepareEvent(event: GuideEvent): ParsedEvent {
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
export function placeJoinTitles(league: string, gameTitle: unknown, eventTitle: unknown) {
    return titlesJoin(league, sessionTitle(league, String(gameTitle || '')), sessionTitle(league, String(eventTitle || '')));
}
/** A cricket listing that names a format the match is not. */
export function otherFormat({ game }: Prepared, { format }: ParsedEvent): boolean {
    if (!format || !game.format) return false;
    return (({ t20i: 't20', 'first class': 'first-class', 'list a': 'list-a' } as Record<string, string>)[format] || format) !== game.format;
}
/** One-day cricket may go on the next day, its reserve day, and is over by this many hours after its start. */
export const RESUMED_HOURS = 36;
export const RESUMES = new Set(['t20', 'odi', 'list-a']);
/** How far from its game's start a listing may begin. #594: a game put back a little keeps the listing made for the old start, as long as it is on past the new one. */
const REACH_MS = 90 * 60000;
const nearStart = (game: JoinGame, event: GuideEvent): boolean => Math.abs(event.start - game.start) <= REACH_MS
    || (event.start < game.start && event.end > game.start && (game.was || []).some(w => game.start - w > 0 && game.start - w <= REACH_MS && Math.abs(event.start - w) <= REACH_MS));
export function sameGame(prepared: Prepared, parsed: ParsedEvent): boolean {
    const { game } = prepared, { event } = parsed;
    if ((event.kind && event.kind !== 'event') || game.league !== event.league) return false;
    if (!Number.isFinite(event.start) || !Number.isFinite(event.end)) return false;
    if (isCricket(game.league)) {
        const maximum = event.resumed && RESUMES.has(game.format!) ? RESUMED_HOURS : MATCH_HOURS[game.format!] || 12; // #503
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
    } else if (event.end < game.start || !nearStart(game, event)) return false;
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
export const pairSquad = (pair: Matchup): string => {
    if (!pairSquads.has(pair)) pairSquads.set(pair, squadWords(pair.map(side => side.squad)));
    return pairSquads.get(pair)!;
};
/** A game's squad, parseMatchup's words: its league's (a women's league) and its sides' names' ("England U21"). */
export function gameSquad(prepared: Prepared): string {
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
export function withNicknames<G extends { league: string | null; competitors: { name?: string | undefined; aliases: string[] }[] }>(games: G[]): G[] {
    const words = (s: string) => s.toLowerCase().replace(/\s+women$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const last = (team: string) => { const w = words(team).split(' '), end = w[w.length - 1]!; return w.length > 1 && end.length >= 4 && !PLACE_WORDS.has(end) ? end : null; };
    const sides = new Map<string, string[]>();
    for (const g of games) {
        if (!sides.has(String(g.league))) sides.set(String(g.league), []);
        for (const c of g.competitors || []) if (c.name) sides.get(String(g.league))!.push(c.name);
    }
    const nicknames = (league: string, team: string) => {
        const nick = last(team), others = sides.get(league)!.filter(t => words(t) !== words(team));
        const short = nick && `${words(team).slice(0, -nick.length)}${nick[0]}`; // #590: "Perth.S" for the Perth Scorchers
        return [...fixtures.cricketNicknames(team), ...(nick && !others.some(t => last(t) === nick || words(t) === nick) ? [nick] : []),
            ...(short && !others.some(t => { const l = last(t); return l && `${words(t).slice(0, -l.length)}${l[0]}` === short; }) ? [short] : [])];
    };
    return games.map(g => !g.league || !isCricket(g.league) ? g : { ...g,
        competitors: (g.competitors || []).map(c => c.name ? { ...c, aliases: [...(c.aliases || []), ...nicknames(g.league!, c.name)] } : c) });
}
// a day label closing a cricket title ("South Africa v Australia, Day 5") would be read as part of the second team's name
const DAY_LABEL_RE = /,?\s+day\s+\d+(?:,?\s+session\s+\d+)?\s*$/i;
const bareDay = (title: unknown) => String(title || '').replace(DAY_LABEL_RE, '');
/** A cricket listing without its day label; any other as it is. */
export const withoutDay = <E extends GuideEvent>(e: E): E => (!isCricket(e.league) ? e : { ...e, title: bareDay(e.title), aliases: (e.aliases || []).map(bareDay) });
/** matchBroadcasts as the pages join (never a recording rule): cricket's nicknames and day labels; `events` come back as given. */
export function matchForPages<E extends GuideEvent>(games: JoinCandidate[], events: E[], represented?: Set<string>, unresolved?: Set<string>, endedAt?: Map<string, number | null>, known?: JoinCandidate[]): Map<string, E[]> {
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
export function matchBroadcasts<E extends GuideEvent>(games: JoinCandidate[], events: E[], represented?: Set<string>, unresolved?: Set<string>, endedAt?: Map<string, number | null>, known?: JoinCandidate[]): Map<string, E[]> {
    const join = guideJoin<E>(games, represented, unresolved, endedAt, known);
    for (const event of events) join.take(event);
    return join.found;
}
/** The join itself, taking one guide event at a time: fixtureListings.mts feeds it in slices. */
export function guideJoin<E extends GuideEvent>(games: JoinCandidate[], represented = new Set<string>(), unresolved = new Set<string>(), endedAt = new Map<string, number | null>(), known: JoinCandidate[] = []) {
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
