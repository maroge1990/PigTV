/**
 * #458 (Mark, 22 Dec 2026: "ESPN should initiate when a game is, and who is playing"): the guide's listings of the
 * official fixtures' games, for what must not lose a real one: "Record every game", Search and the Guide's live marks.
 *
 * The pages' join (gameJoin.matchForPages) is strict: both teams by ESPN's names, a start within 90 minutes. It was
 * built for cards, where a missed listing is a missing button; a rule that misses one loses the game ("Spurs v Arsenal", a
 * two-hour pre-game show, "AFL: Grand Final"). So a game that join leaves without a listing takes a likely one:
 *   1. a listing of its two sides starting within SAME_DAY_MS of it (one long after its start: only after
 *      2 and 3). Two games of the same sides in that time (a doubleheader, whose second time ESPN often only guesses) take
 *      the listings in their order; one left over when 2 or 3 found the second game's is `loose`. So is one the strict join
 *      gave such a game when it starts long before it and 2 or 3 find one that starts with it: it may be a replay running on;
 *   2. a listing on air at its start that names one of its sides, the other in words no team of the competition is known by;
 *   3. a listing on air at its start that names no sides ("AFL: Qualifying Final").
 * A listing several games fit (in 3, one during which any other game of the competition starts), or whose sides are both
 * unknown, is `loose`: a game, but not known which.
 * One that names another team, squad or cricket format is no listing of the game, and nor is one at a time it is not played
 * (notOf): over by the start ESPN has settled, or at a time the game had before.
 *
 * A game whose time ESPN has not set comes last, when the others have theirs: only a listing naming both its sides, within
 * SAME_DAY_MS of the time ESPN guesses. That guess decides nothing else.
 *
 * It works in slices, so thousands of listings never hold the server for long.
 */
import * as gameJoin from './gameJoin.mts';
import { showsGame } from './homeBroadcast.mts';
import type { GuideEvent, JoinCandidate, JoinGame, ParsedEvent, Prepared } from './gameJoin.mts';
import * as classify from './sportsClassify.mts';
import * as fixtures from './sportsFixtures.mts';
import * as catalog from './sportCatalog.mts';
import { isOff, WAS_MS } from './officialGames.mts';

const MIN = 60e3, H = 60 * MIN;
const SAME_DAY_MS = 8 * H;
const LATE_MS = 30 * MIN;           // a listing may start this much after its game
const NEAR_MS = 90 * MIN;           // the strict join's own reach
const ONE_SLOT_MS = 2 * H;          // two listings of one game, on two channels, start this close; a doubleheader's do not
const SLICE_MS = 8;

type Side = NonNullable<ReturnType<typeof classify.parseSide>>;
/** A game to find listings for; an official one says whether its time is settled. */
type Wanted = JoinCandidate & { startKnown?: boolean; state?: string; was?: number[] };
interface Listing<E> { event: E; parsed: ParsedEvent }
/** `joined`: each game's listings; `loose`: listings that are some game's, not known which. */
export interface Listings<E> { joined: Map<string, E[]>; loose: Set<E> }

/**
 * #594: whose an airing is, when its listing names two sides and no competition and those sides have a game in another
 * competition of the sport about then (a club's men's and women's sides). Each channel's own start decides first: one at
 * the start of one of the games is that game's, unless it runs on through this one too (the women's game first, on one
 * listing, whenever it starts): then it may be either's. Then the channel's name, if it names one of the competitions alone. Else
 * it is not known ('unsure').
 */
const APART_MS = 45 * MIN;
export type Whose = 'own' | 'other' | 'unsure';
type Dated = JoinCandidate & { startKnown?: boolean | undefined; state?: string | undefined; was?: number[] | undefined };
export function whoseOf(games: Dated[]): (g: Dated, e: GuideEvent, airing: { start: number; end: number; name?: string | undefined }) => Whose {
    const byHour = new Map<number, Dated[]>(), ready = new Map<Dated, Prepared>(), read = new Map<GuideEvent, ParsedEvent | null>();
    for (const g of games) if (g.league && g.competitors.length === 2 && g.startKnown !== false && !isOff(g.state)) {
        const hour = Math.floor(g.start / H);
        (byHour.get(hour) || byHour.set(hour, []).get(hour)!).push(g);
    }
    const isAt = (g: Dated, start: number): boolean => Math.abs(g.start - start) <= MIN;
    return (g, e, { start, end, name }) => {
        if (g.competitors.length !== 2 || g.startKnown === false) return 'own';
        const hour = Math.floor(start / H), sport = catalog.sportOf(g.league!);
        const near = [-2, -1, 0, 1, 2].flatMap(d => byHour.get(hour + d) || []).filter(o => o.id !== g.id && o.league !== g.league && catalog.sportOf(o.league!) === sport);
        if (!near.length) return 'own';
        if (!read.has(e)) {
            const titles = (e.aliases?.length ? e.aliases : [e.title]);
            const parsed = titles.every(classify.detectLeague) ? null : gameJoin.prepareEvent(gameJoin.withoutDay(e));
            read.set(e, parsed?.pairs.length ? parsed : null);
        }
        const parsed = read.get(e);
        if (!parsed) return 'own';
        const rivals = near.filter(o => {
            if (Math.abs(o.start - start) > NEAR_MS || notOf(o, start, end)) return false;
            if (!ready.has(o)) ready.set(o, gameJoin.prepareGame(o as JoinGame));
            return gameJoin.sameGame(ready.get(o)!, { ...parsed, event: { ...e, league: o.league!, start, end } });
        });
        if (!rivals.length) return 'own';
        const ours = isAt(g, start), theirs = rivals.some(o => isAt(o, start));
        if (ours !== theirs) return ours ? 'own' : showsGame(g, { start, end }) ? 'unsure' : 'other';
        const named = classify.leaguesNamed(name).filter(l => l === g.league || rivals.some(o => o.league === l));
        if (named.length === 1 && named[0] === g.league) return 'own';
        const through = rivals.every(o => Math.abs(g.start - o.start) >= APART_MS) && showsGame(g, { start, end });
        return named.length !== 1 || through ? 'unsure' : 'other';
    };
}

/** Back to the event loop once this slice is used up. */
function slicer(): () => Promise<void> | undefined {
    let from = performance.now();
    return () => {
        if (performance.now() - from < SLICE_MS) return undefined;
        return new Promise(resolve => setImmediate(() => { from = performance.now(); resolve(); }));
    };
}

const sidesOf = (names: unknown[]): Side[] => names.map(n => (typeof n === 'string' ? classify.parseSide(n) : null)).filter(Boolean) as Side[];
const isSide = (side: Side, names: Side[]): boolean => names.some(n => classify.teamMatch(side, n) || classify.clubNameMatch(side, n));
const teamKey = (g: JoinGame): string => g.competitors.map(c => String(c.id ?? c.name)).sort().join('|');

/** A game's teams and every other team of its competition, by the names the games and the stored roster give them. */
function teamsOf(prepared: Prepared[], league: string): Map<string, Side[]> {
    const teams = new Map<string, Side[]>();
    for (const { game } of prepared) for (const c of game.competitors) {
        const id = String(c.id ?? c.name);
        if (!teams.has(id)) teams.set(id, sidesOf([c.name, ...c.aliases]));
    }
    for (const t of fixtures.teamsOf(league)) {
        const id = String(t.id ?? t.displayName);
        if (!teams.has(id)) teams.set(id, sidesOf([t.displayName, t.shortDisplayName, t.name]));
    }
    return teams;
}

/** How a listing fits a game by its sides: 'one' of them named, 'unknown' words, 'none' named; null when it is another's. */
function fitOf(p: Prepared, { parsed, event }: Listing<GuideEvent>, teams: Map<string, Side[]>): 'one' | 'unknown' | 'none' | null {
    if (gameJoin.otherFormat(p, parsed)) return null;
    if (!parsed.pairs.length) {
        const squad = classify.titleSquad(event.title);
        return !squad || squad === gameJoin.gameSquad(p) ? 'none' : null;
    }
    const [one, two] = p.game.competitors.map(c => teams.get(String(c.id ?? c.name)) || []) as [Side[], Side[]];
    const known = (side: Side) => [...teams.values()].some(names => isSide(side, names));
    let fit: 'one' | 'unknown' | null = null;
    for (const pair of parsed.pairs) {
        const squad = gameJoin.pairSquad(pair);
        if (squad && squad !== gameJoin.gameSquad(p)) continue;
        const [a, b] = pair as [Side, Side];
        const hits = [[isSide(a, one), isSide(b, two)], [isSide(a, two), isSide(b, one)]] as const;
        if (hits.some(([x, y]) => (x && (y || !known(b))) || (y && !known(a)))) return 'one';
        if (!known(a) && !known(b)) fit = 'unknown';
    }
    return fit;
}

/** Each game its slot of listings: in order when there are as many of both, else the nearest first. */
function share<E extends GuideEvent>(games: Prepared[], listings: Listing<E>[], give: (p: Prepared, l: Listing<E>) => void): void {
    games.sort((a, b) => a.game.start - b.game.start || (a.game.id < b.game.id ? -1 : 1));
    listings.sort((a, b) => a.event.start - b.event.start);
    const slots: Listing<E>[][] = [];
    for (const l of listings) {
        const last = slots.at(-1);
        if (last && l.event.start - last[0]!.event.start < ONE_SLOT_MS) last.push(l); else slots.push([l]);
    }
    const gap = (p: Prepared, slot: Listing<E>[]) => Math.abs(slot[0]!.event.start - p.game.start);
    const pairs = slots.length === games.length ? games.map((p, i) => ({ p, slot: slots[i]! }))
        : games.flatMap(p => slots.map(slot => ({ p, slot }))).sort((a, b) => gap(a.p, a.slot) - gap(b.p, b.slot));
    const used = new Set<unknown>();
    for (const { p, slot } of pairs) {
        if (used.has(p) || used.has(slot) || gap(p, slot) > SAME_DAY_MS) continue;
        used.add(p).add(slot);
        for (const l of slot) give(p, l);
    }
}

/** The sport a listing with no competition says it is, for a game of `league`: its guide category names that sport, or none. */
function sportFits(said: string | null | undefined, league: string): boolean {
    const word = classify.normText(said), sport = classify.normText(catalog.sportOf(league) || '');
    return !word || word === 'sport' || word === sport || (word === 'soccer' && sport === 'football');
}

/** What tells when a game is played. */
type Played = { league: string | null; start: number; end?: number | null | undefined; format?: string | null | undefined; competitors?: unknown[] | undefined; startKnown?: boolean | undefined; was?: number[] | undefined };
/** A match between two sides played in one day (not a Test or a first-class match, whose days are listings of their own). */
const DAY_CRICKET = ['t20', 'odi', 'list-a'];
const oneMatch = (g: Pick<Played, 'league' | 'competitors' | 'format'>): boolean => (g.competitors || []).length === 2 && !(catalog.isCricket(g.league!) && !DAY_CRICKET.includes(g.format as string));
/** Until when after its start a listing may still be of a game: a match's own evening (a day's cricket: its later session too), or every day of one played over several. */
const lasts = (g: Played): number => {
    const hours = catalog.isCricket(g.league!) ? (catalog.MATCH_HOURS[g.format!] || 0) * H : 0;
    return oneMatch(g) ? Math.max(NEAR_MS, hours) : Math.max((g.end ?? g.start) - g.start, hours, 96 * H);
};
/**
 * #458: a programme that is not of a game, though it names it, by the game's settled start: one over by then (a repeat, a
 * show before it, or the time it was first given), or one at a time it had before it was brought forward. So for a
 * listing, and for a booking or a recording made from one. Former starts are kept to within WAS_MS, so they are told to within it.
 */
function notOf(g: Played, start: number, end: number): boolean {
    if (g.startKnown === false) return false;
    if (end <= g.start) return true;
    return start > g.start + lasts(g) && atFormer(g, start, end, NEAR_MS);
}
/** A programme at a time the game had before (one later than its start now by over `later`), so of the date it was moved from. */
const atFormer = (g: Played, start: number, end: number, later = -Infinity): boolean => Boolean(g.was?.some(w => w - g.start > later && end > w - WAS_MS && start <= w + lasts(g) + WAS_MS));

/**
 * The competition a listing is of. The event of one nobody follows carries only what the guide's category says ("Sport",
 * "Cricket", "Rugby"), so a competition its titles name, of those with games, comes first. "Cricket" in a title says less
 * than a cricket competition's own name, so that one stays.
 */
function leagueOf(e: GuideEvent, has: (league: string) => boolean): string {
    const said = [e.title, ...(e.aliases || [])].map(classify.detectLeague).filter(Boolean) as string[];
    if (said.includes(e.league)) return e.league;
    const own = said.find(l => has(l) && !catalog.CRICKET_GROUPS.includes(l));
    return own || (classify.canonicalLeague(e.league) ? e.league : said.find(l => catalog.CRICKET_GROUPS.includes(l)) || e.league);
}

const isUnset = (g: Wanted): boolean => g.startKnown === false && !isOff(g.state);

async function listingsOf<E extends GuideEvent>(games: Wanted[], events: E[]): Promise<Listings<E>> {
    const joined = new Map<string, E[]>(games.map(g => [g.id, []])), loose = new Set<E>(), pause = slicer();
    const gamesIn = new Map<string, Wanted[]>(), eventsIn = new Map<string, E[]>(), unnamed: E[] = [], leagues = new Map<E, string>();
    for (const g of games) if (g.league) (gamesIn.get(g.league) || gamesIn.set(g.league, []).get(g.league)!).push(g);
    for (const e of events) {
        if (e.kind && e.kind !== 'event') continue;
        await pause();
        const league = leagueOf(e, l => gamesIn.has(l));
        leagues.set(e, league);
        if (gamesIn.has(league)) (eventsIn.get(league) || eventsIn.set(league, []).get(league)!).push(e);
        if (!classify.canonicalLeague(e.league)) unnamed.push(e);
    }
    for (const [league, own] of eventsIn) {
        await pause();
        const named = gameJoin.withNicknames(gamesIn.get(league)!), unset = named.filter(isUnset), readied = (of: Wanted[]) => gameJoin.guideJoin<E>(of, undefined, undefined, undefined, named);
        const join = readied(named.filter(g => !isUnset(g))), given = new Map<E, Listing<E>>();
        for (const event of own) {
            const copy = gameJoin.withoutDay({ ...event, league }), parsed = gameJoin.prepareEvent(copy);
            given.set(copy, { event, parsed });
            join.take(copy, parsed);
            await pause();
        }
        const of = new Map(named.map(g => [g.id, g]));
        for (const [id, on] of join.found) for (const copy of on) if (!notOf(of.get(id)!, copy.start, copy.end)) { joined.get(id)!.push(given.get(copy)!.event); given.delete(copy); }
        const settled = join.byLeague.get(league);
        if (settled) await likely(settled, [...given.values()], league, joined, loose, pause);
        if (!unset.length) continue;
        const taken = new Set([...joined.values()].flat());
        for (const { games: of, listings } of await bySides([...given.values()].filter(l => !taken.has(l.event)), readied(unset).byLeague.get(league)!, () => true, pause))
            share(of, listings, (p, l) => { joined.get(p.game.id)!.push(l.event); loose.delete(l.event); });
    }
    // #533: the guide calls a match of no listed competition only "cricket": an international by its league, so what no
    // international took is asked of the other matches. So is what no other cricket competition took: England and South Africa
    // have a "One-Day Cup" too, not only Australia
    const other = (gamesIn.get(catalog.OTHER_CRICKET) || []).filter(g => !isUnset(g));
    if (other.length) {
        const taken = new Set([...joined.values()].flat());
        const join = gameJoin.guideJoin<E>(gameJoin.withNicknames(other)), given = new Map<E, E>(), of = new Map(other.map(g => [g.id, g]));
        for (const [event, league] of leagues) {
            if (!catalog.isCricket(league) || taken.has(event)) continue;
            // as its own competition's listings are: without the day, on any day of the match
            const copy = { ...gameJoin.withoutDay({ ...event, league }), league: catalog.OTHER_CRICKET };
            given.set(copy, event);
            join.take(copy);
            await pause();
        }
        for (const [id, on] of join.found) for (const copy of on) if (!notOf(of.get(id)!, copy.start, copy.end)) { joined.get(id)!.push(given.get(copy)!); loose.delete(given.get(copy)!); }
    }
    // (one that names a competition, and is of none of its games, may still be another's)
    const taken = new Set([...[...joined.values()].flat(), ...loose]);
    await unnamedListings(games.filter(g => !isUnset(g)), unnamed.filter(e => !taken.has(e)), joined, pause);
    return { joined, loose };
}

/** The listings that name both sides of a game within SAME_DAY_MS (and `near`), with the games of those sides; one that fits two pairs of sides is left out. */
async function bySides<E extends GuideEvent>(from: Listing<E>[], games: Prepared[], near: (p: Prepared, l: Listing<E>) => boolean, pause: () => Promise<void> | undefined): Promise<{ games: Prepared[]; listings: Listing<E>[] }[]> {
    const sides = new Map<string, { games: Set<Prepared>; listings: Listing<E>[] }>();
    for (const l of from) {
        await pause();
        if (!l.parsed.pairs.length) continue;
        const fits = games.filter(p => Math.abs(p.game.start - l.event.start) <= SAME_DAY_MS && near(p, l) && !notOf(p.game, l.event.start, l.event.end)
            && gameJoin.sameGame({ ...p, game: { ...p.game, start: l.event.start } }, l.parsed));
        if (!fits.length || new Set(fits.map(p => teamKey(p.game))).size > 1) continue;
        const key = teamKey(fits[0]!.game), group = sides.get(key) || sides.set(key, { games: new Set(), listings: [] }).get(key)!;
        fits.forEach(p => group.games.add(p));
        group.listings.push(l);
    }
    return [...sides.values()].map(g => ({ games: [...g.games], listings: g.listings }));
}

async function likely<E extends GuideEvent>(all: Prepared[], listings: Listing<E>[], league: string, joined: Map<string, E[]>, loose: Set<E>, pause: () => Promise<void> | undefined): Promise<void> {
    const matches = all.filter(p => p.game.competitors.length === 2);
    const taken = new Set<E>();
    const give = (p: Prepared, l: Listing<E>): void => { joined.get(p.game.id)!.push(l.event); taken.add(l.event); };
    const settle = (): void => { bare = bare.filter(p => !joined.get(p.game.id)!.length); listings = listings.filter(l => !taken.has(l.event)); };

    if (!listings.length) return;
    // 1. both sides named, at another time. One starting long after the game may be a repeat:
    // it waits until 2 and 3 have found no other listing. When the two sides meet twice that day (a doubleheader) the
    // second game's time is often a guess, so a listing that names them is kept whatever 2 and 3 find.
    const twin = (p: Prepared): boolean => matches.some(o => o !== p && teamKey(o.game) === teamKey(p.game) && Math.abs(o.game.start - p.game.start) <= 2 * SAME_DAY_MS);
    const reach = (p: Prepared): number => (['test', 'first-class'].includes(p.game.format!) ? catalog.MATCH_HOURS[p.game.format!]! * H : LATE_MS);
    const during = (p: Prepared, e: GuideEvent): boolean => e.start <= p.game.start + reach(p) && e.end > p.game.start && !notOf(p.game, e.start, e.end);
    const early = matches.filter(p => { const on = joined.get(p.game.id)!; return on.length > 0 && on.every(e => e.start < p.game.start - LATE_MS); })
        .filter(p => twin(p) && listings.some(l => l.event.start >= p.game.start - LATE_MS && during(p, l.event)));
    for (const p of early) {
        listings.push(...joined.get(p.game.id)!.map(event => ({ event, parsed: gameJoin.prepareEvent(gameJoin.withoutDay({ ...event, league })) })));
        joined.set(p.game.id, []);
    }
    let bare = matches.filter(p => !joined.get(p.game.id)!.length);
    if (!bare.length) return;
    const sameSides = async (from: Listing<E>[], games: Prepared[], any: boolean): Promise<void> => {
        for (const group of await bySides(from, games, (p, l) => any || l.event.start <= p.game.start + NEAR_MS, pause)) share(group.games, group.listings, give);
        settle();
    };
    await sameSides(listings, bare.filter(p => !early.includes(p)), false);
    if (!bare.length || !listings.length) return;

    const asked = bare;
    // 2 and 3. on air at the start (a match of several days: on any of them)
    const teams = teamsOf(matches, league);
    const fits = new Map<Listing<E>, { p: Prepared; fit: 'one' | 'unknown' | 'none' }[]>();
    for (const l of listings) {
        await pause();
        const on = bare.filter(p => during(p, l.event) && !(early.includes(p) && l.event.start < p.game.start - LATE_MS)).map(p => ({ p, fit: fitOf(p, l, teams) })).filter(x => x.fit) as { p: Prepared; fit: 'one' | 'unknown' | 'none' }[];
        if (on.length) fits.set(l, on);
    }
    for (const [l, on] of fits) {
        const one = on.filter(x => x.fit === 'one');
        if (one.length === 1) give(one[0]!.p, l);
        else if (one.length || on.some(x => x.fit === 'unknown')) loose.add(l.event);
    }
    settle();
    const perhaps = new Set<Prepared>(); // games a loose listing may be of
    for (const [l, on] of fits) if (loose.has(l.event)) for (const { p } of on) perhaps.add(p);
    for (const [l, on] of fits) {
        if (taken.has(l.event) || loose.has(l.event)) continue;
        const open = on.filter(({ p }) => bare.includes(p));
        if (open.length === 1 && matches.filter(p => during(p, l.event)).length === 1) give(open[0]!.p, l);
        else if (open.length) { loose.add(l.event); for (const { p } of open) perhaps.add(p); }
    }
    settle();
    const twins = asked.filter(twin);
    await sameSides(listings.filter(l => !loose.has(l.event)), bare.filter(p => !perhaps.has(p) || twins.includes(p)), true);
    // once it is over, one left is a repeat; one at a time it was moved from is not of it. (Over by a start that never moved, it is kept: that start is often a guess.)
    const open = twins.filter(p => !fixtures.seenOver(p.game.id));
    for (const l of listings) {
        await pause();
        if (loose.has(l.event) || !l.parsed.pairs.length) continue;
        if (open.some(p => Math.abs(p.game.start - l.event.start) <= SAME_DAY_MS && !(notOf(p.game, l.event.start, l.event.end) && atFormer(p.game, l.event.start, l.event.end)) && gameJoin.sameGame({ ...p, game: { ...p.game, start: l.event.start } }, l.parsed))) loose.add(l.event);
    }
}

/** The one game a listing that names both sides but no competition ("Football: Arsenal v Chelsea") is of; null when it fits none, or several (`byStart`: of several, the one that starts with it). */
function onlyGame(games: JoinCandidate[], byStart = false): (event: GuideEvent) => JoinGame | null {
    const ready = new Map<string, Prepared>(), byHour = new Map<number, JoinGame[]>();
    for (const g of games as JoinGame[]) if (g.league && g.competitors.length === 2) {
        const hour = Math.floor(g.start / H);
        (byHour.get(hour) || byHour.set(hour, []).get(hour)!).push(g);
    }
    return event => {
        const parsed = gameJoin.prepareEvent(event);
        if (!parsed.pairs.length) return null;
        const hour = Math.floor(event.start / H), near = [-2, -1, 0, 1, 2].flatMap(d => byHour.get(hour + d) || []);
        const fits = near.filter(g => {
            if (Math.abs(g.start - event.start) > NEAR_MS || notOf(g, event.start, event.end) || !sportFits(event.league, g.league)) return false;
            if (!ready.has(g.id)) ready.set(g.id, gameJoin.prepareGame(g));
            return gameJoin.sameGame(ready.get(g.id)!, { ...parsed, event: { ...event, league: g.league } });
        });
        if (fits.length > 1 && byStart) { const at = fits.filter(g => Math.abs(g.start - event.start) <= MIN); if (at.length === 1) return at[0]!; }
        return fits.length === 1 ? fits[0]! : null;
    };
}

async function unnamedListings<E extends GuideEvent>(games: JoinCandidate[], events: E[], joined: Map<string, E[]>, pause: () => Promise<void> | undefined): Promise<void> {
    if (!events.length) return;
    const gameOf = onlyGame(games, true);
    for (const event of events) {
        await pause();
        const game = gameOf(event);
        if (game) joined.get(game.id)!.push(event);
    }
}

/**
 * #590: the events that name no competition ("Hull City vs Liverpool", its league only the guide's category, "Sport"), each
 * with the competition of the one game it is of, as a recording rule finds it: the pages join within a competition.
 * `games`: every competition's, or a listing two games fit would look like one's; asked for only if there is such an event.
 */
function competitionsOf<E extends GuideEvent>(events: Iterable<E>, games: () => JoinCandidate[]): Map<E, string> {
    const out = new Map<E, string>();
    let gameOf: ReturnType<typeof onlyGame> | null = null;
    for (const e of events) {
        if ((e.kind && e.kind !== 'event') || classify.canonicalLeague(e.league)) continue;
        const game = (gameOf ??= onlyGame(games()))(e);
        if (game) out.set(e, game.league);
    }
    return out;
}
/** The same events, those with their competition. */
function withCompetitions<E extends GuideEvent>(events: E[], games: () => JoinCandidate[]): E[] {
    const known = competitionsOf(events, games);
    return known.size ? events.map(e => (known.has(e) ? { ...e, league: known.get(e)! } : e)) : events;
}

export { listingsOf, slicer, notOf, oneMatch, competitionsOf, withCompetitions };
