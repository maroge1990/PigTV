/** What a recording rule would record: the airings of its games, words or series (recordingRules.mts). */
import { bareChannelId } from './channelIds.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as fixtureListings from './fixtureListings.mts';
import { notOf, oneMatch } from './fixtureListings.mts';
import * as officialGames from './officialGames.mts';
import { usualHours, isCricket } from './sportCatalog.mts';
import { MOTOR, RESUMES, RESUMED_HOURS } from './gameJoin.mts';
import { homeOfGame, pictureRank, playHours, showsGame } from './homeBroadcast.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as eventList from './sportsEvents.mts';
import * as folderHealth from './recordingFolderHealth.mts';
import { settings } from '../db.mts';
import * as textFold from './textFold.mts';
import { scheduled as scheduledDb, NO_ROOM } from '../db/recordingsDb.mts';
import type { Competitor, Game } from './recordingGuideEnd.mts';
import { sportPagePrefs, sportCatalog, sportsEvents, SPORT_HOURS, GAME_AHEAD_MS, SERIES_DAYS, NEAR_MS, PREVIOUSLY_SHOWN, db, fold, calledOff, gameClosed } from './ruleShared.mts';
import type { Rule, AiringCandidate, EventChannel, SportEvent } from './ruleShared.mts';
import type { Showing } from './recordingHome.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

/** The games a rule may book. */
const gamesAhead = (now: number): officialGames.OfficialGame[] => officialGames.games(now, GAME_AHEAD_MS);
/** Whether a match may still have a listing to come: one-day cricket has a reserve day (#503). */
const stillOpen = (g: officialGames.OfficialGame, now: number): boolean => g.start > now - (isCricket(g.league) && RESUMES.has(g.format!) ? RESUMED_HOURS : 12) * 3600 * 1000;

/**
 * A keyword rule (a competition, a team, a word): the games of the official fixtures it follows, each on a listing of
 * that game. #458 (Mark, 22 Dec 2026: "ESPN should initiate when a game is, and who is playing"): the fixture says which
 * games are real, the guide only where they air. Before, it took every guide event it followed, so a replay a channel
 * marks live, a show or a finished Test's repeat was recorded. It follows a game by its competition, its sides or its
 * title, or by the title of a listing joined to it.
 *   - a match between two sides played in a day: as a team rule's game (gameAirings), one recording for the game;
 *   - anything longer or with sessions (a Test, a tour event, a race weekend): each of its listings, by the guide's
 *     event, as before, until the fixture says it is over.
 * Nothing is ever recorded from the guide alone (Mark, 23 Dec 2026: "We should never match from guide without espn fixture
 * ... just use the record we still had"): while the fixtures cannot be read, the games are those last stored, however old,
 * and fixtureWatch tells him. A sport that has none is refused (`supported`); an older rule for one records nothing.
 */
export async function sportCandidates(rule: Rule, now: number, pass: Pass): Promise<AiringCandidate[]> {
    const follow = sportsEvents.compileFollow([rule.match]) as eventList.Follow;
    const follows = (title: string, others: unknown[], league: string | null | undefined): boolean => Boolean(sportsEvents.followedKeyword(follow, title,
        others.filter((x): x is string => typeof x === 'string'), league ? [league] : []));
    const { events, catalogue, listings } = await (pass.guide ??= guideOf(now, pass));
    const out: AiringCandidate[] = [];
    // by the listing alone: as far as pairEvents looks. #207 (as gameAirings): the best channel whose own airing is still
    // to start, on that airing's times
    const byListing = (ev: SportEvent, game: officialGames.OfficialGame | null = null, join: Airing | null = null, all: Airing[] = []): void => {
        const on = (ev.channels || []).map(ch => airingOf(ev, ch)).filter(a => a.end > a.start && !(game && notOf(game, a.start, a.end))), airings = game ? listings.own(game, on) : on;
        const pick = join ?? airings.find(a => a.start > now);
        if (!pick || pick.start > now + SPORT_HOURS * 3600 * 1000) return;
        const { ch } = pick;
        out.push({ identity: `event:${ev.id}`, title: ev.title, titles: [ev.title, ...(ev.aliases || [])], anyChannel: true, start: pick.start, end: pick.end,
            sourceId: ch.sourceId, channelId: String(ch.id), stableId: ch.stableId || null, channelName: ch.name, channelLogo: ch.logo || null, description: null, ...(game ? { fixtureId: game.id, ...(join ? { joins: { held: () => held(game, join, all), cut: false } } : {}) } : {}) });
    };
    const followsListing = (ev: SportEvent): boolean => follows(ev.title, ev.aliases || [], ev.league);
    const isGame = (ev: SportEvent): boolean => !ev.kind || ev.kind === 'event';
    const { joined, loose } = listings;
    // by a listing's words only for a rule that is words: a competition's has its own games, not other cricket the guide calls "cricket"
    const words = follow.list.some(k => !k.league);
    const wanted = catalogue.filter(g => joined.get(g.id)?.length && (follows(g.title || '', (g.competitors || []).flatMap(c => [c?.name, ...(c?.aliases || [])]), g.league)
        || (words && joined.get(g.id)!.some(followsListing))));
    out.push(...gameAirings(wanted.filter(g => oneMatch(g) && stillOpen(g, now)), listings, now, g => noteOnAir(pass, rule, g), g => noteListed(pass, g)));
    events.filter(ev => loose.has(ev) && followsListing(ev)).forEach(ev => byListing(ev));
    for (const g of wanted) {
        if (oneMatch(g) || gameClosed(g.id)) continue;
        const its = joined.get(g.id)!;
        noteOnAir(pass, rule, g);
        its.forEach(ev => byListing(ev, g));
        // by the time, as a Test or a tournament has many: not where one still to come overlaps it, nor of an event that has one (its identity is that one's)
        const all = listings.own(g, its.flatMap(ev => (ev.channels || []).map(ch => airingOf(ev, ch))).filter(a => a.end > a.start && !notOf(g, a.start, a.end))), later = all.filter(a => a.start > now);
        const join = joinable(g, all.filter(a => !later.some(l => l.e === a.e || l.start < a.end)), now, all);
        if (join) byListing(join.e, g, join, all);
    }
    const taken = new Set([...joined.values()].flat().concat([...loose]).map(ev => ev.id));
    const left = events.filter(ev => isGame(ev) && !taken.has(ev.id) && ev.start > now && followsListing(ev));
    // a word ("Broncos") names no competition: the ones it was seen in are read for it, though nobody follows them. In a
    // replay too: without its fixtures a real game at an unusual hour is taken for one
    if (words) sportsFixtures.askFor(rule.id, [...wanted.map(g => g.league), ...events.filter(ev => ev.start > now && followsListing(ev))
        .flatMap(ev => [ev.league, ...(ev.aliases || []).map(sportsClassify.detectLeague)])]); // the event of a competition nobody follows is only "Sport"
    sayLeftOut(rule, left);
    return out;
}

/** #594: whether the listing a booking of `game` was made on is, as this pass read the guide, a game of another competition (the women's of the same clubs). */
export function isOfAnother(pass: Pass, game: string, s: Pick<ScheduledRow, 'source_id' | 'channel_item_id' | 'channel_stable_id' | 'program_start'> & { slot_end: number }): boolean {
    const g = officialGames.game(game);
    if (!g || showsGame(g, { start: s.program_start, end: s.slot_end })) return false; // whatever else it is a listing of, the game is on it
    const its = (a: Airing): boolean => a.start === s.program_start && isOn(s, a), on = (events: SportEvent[]): boolean => events.some(e => (e.channels || []).some(ch => its(airingOf(e, ch))));
    if (pass.others?.some(o => o.game === game && its(o.airing))) return true;
    return Boolean(pass.joins?.some(({ joined }) => joined.has(game) && !on(joined.get(game)!)
        && [...joined].some(([id, events]) => id !== game && on(events) && officialGames.game(id)?.league !== g.league)));
}

/** What every keyword rule of a pass reads: the guide, the games, and which listings are whose. */
interface Guide { events: SportEvent[]; catalogue: officialGames.OfficialGame[]; listings: Joined }
/** One evaluate(): worked out once, for the first rule that asks (`ahead`: the games a rule may book; `games`: one-game rules' listings, by league). */
export interface Pass { guide?: Promise<Guide>; ahead?: officialGames.OfficialGame[]; games?: Map<string, Promise<Joined>>;
    /** The games each rule (by id) follows and has no showing still to come of: a join of one is its booking too (recordingRules.shareJoins). */
    onAir?: Map<number, string[]>;
    /** #594: airings a game's name is on that are another game's: a booking made on one is not of its game (recordingRules.cancelMoved). */
    others?: { game: string; airing: Airing }[];
    /** Each join of games to listings it made. */
    joins?: Joined[];
    /** By rule: the games it wants that start soon, listed or not (recordingRules.unlistedGames). */ soon?: Map<number, string[]>;
    /** The games a channel lists, bookable now or not: a block already on air is joined only near the game. */ listed?: Set<string> }
const SOON_MS = 32 * 3600e3; // past the earliest alertNoChannel tells one: 6 pm the day before a game late at night
/** Of a team's and a one-game rule: a whole competition has games no channel shows every week. */
const note = (pass: Pass, rule: Rule, games: officialGames.OfficialGame[], now: number): void => {
    (pass.soon ??= new Map()).set(rule.id, games.filter(g => g.start > now && g.start < now + SOON_MS && g.startKnown && !officialGames.isOff(g.state)).map(g => g.id));
};
const noteListed = (pass: Pass, g: officialGames.OfficialGame): void => { (pass.listed ??= new Set()).add(g.id); };
const noteOnAir = (pass: Pass, rule: Rule, g: officialGames.OfficialGame): void => { const on = (pass.onAir ??= new Map()); on.set(rule.id, [...(on.get(rule.id) ?? []), g.id]); };
type Joined = fixtureListings.Listings<SportEvent> & { events: SportEvent[];
    /** #594: those of a game's airings that are its own: one of another competition's game of the same sides is left out (and noted in the pass), as is a doubtful one beside one that is not. */
    own: (g: officialGames.OfficialGame, airings: Airing[]) => Airing[] };
async function guideOf(now: number, pass: Pass): Promise<Guide> {
    const { events } = await sportsEvents.eventsFor({ reach: true, now, unlisted: true, current: true });
    const catalogue = pass.ahead ??= gamesAhead(now);
    return { events, catalogue, listings: await joinOf(catalogue, events, pass) };
}
/** So long after its game that, once that is over, a listing is a repeat of it. */
export const isLate = (g: officialGames.OfficialGame, start: number): boolean => start > g.start + 90 * 60e3;
/** The listings of each game (fixtureListings), with all it was asked of. One starting long after a game already played is a repeat of it, whatever the channel says. */
async function joinOf(catalogue: officialGames.OfficialGame[], events: SportEvent[], pass: Pass, all = catalogue): Promise<Joined> {
    const whose = fixtureListings.whoseOf(all), others = pass.others ??= [];
    const own: Joined['own'] = (g, airings) => {
        const of = airings.map(a => ({ a, whose: whose(g, a.e as Parameters<typeof whose>[1], { start: a.start, end: a.end, name: a.ch.name }) }));
        for (const { a, whose: is } of of) if (is === 'other') others.push({ game: g.id, airing: a });
        const sure = of.some(x => x.whose === 'own');
        return of.filter(x => x.whose === 'own' || (x.whose === 'unsure' && !sure)).map(x => x.a);
    };
    const listings: Joined = { ...await fixtureListings.listingsOf(catalogue, events as (SportEvent & { league: string })[]) as fixtureListings.Listings<SportEvent>, events, own };
    (pass.joins ??= []).push(listings);
    for (const g of catalogue) {
        const on = listings.joined.get(g.id)!, late = (ev: SportEvent): boolean => isLate(g, ev.start);
        if (g.state === 'finished' && oneMatch(g) && on.some(late) && sportsFixtures.seenOver(g.id)) listings.joined.set(g.id, on.filter(ev => !late(ev)));
    }
    return listings;
}

const leftOut = new Map<string, number>(); // rule and listing -> its start: each is said once
/** The listings a rule follows that no fixture has, and so are not recorded: said once each, for "why was this not recorded?". */
function sayLeftOut(rule: Rule, events: SportEvent[]): void {
    for (const [key, start] of leftOut) if (start < Date.now() - 24 * 3600e3) leftOut.delete(key);
    const fresh = events.filter(ev => !leftOut.has(`${rule.id}|${ev.id}`));
    if (!fresh.length) return;
    for (const ev of fresh) leftOut.set(`${rule.id}|${ev.id}`, ev.start);
    const some = fresh.slice(0, 10).map(ev => `${new Date(ev.start).toISOString().slice(0, 16)}Z`).join(', ');
    console.log(`[Rules] Rule #${rule.id}: ${fresh.length} listing(s) not recorded, no official game of their own, starting ${some}${fresh.length > 10 ? ', ...' : ''}`);
}

/** #458: the leagues the enabled rules record from (fixtureWatch: whose fixtures being out of reach matters). */
export function recordingLeagues(): Set<string> {
    const out = gameRuleLeagues();
    const rules = db().prepare<[], Rule>(`SELECT * FROM recording_rules WHERE enabled = 1 AND kind IN ('sport', 'team')`).all();
    for (const rule of rules.filter(r => r.kind === 'sport')) for (const league of sportsFixtures.askedFor(rule.id)) out.add(league);
    for (const rule of rules.filter(r => r.kind === 'team')) for (const league of teamLeagues(rule)) out.add(league);
    const words = rules.filter(r => r.kind === 'sport').map(r => r.match);
    if (!words.length) return out;
    const follow = sportsEvents.compileFollow(words);
    for (const league of sportsFixtures.neededLeagues()) if (sportsEvents.followedKeyword(follow, '', [], [league])) out.add(league);
    for (const g of officialGames.games(Date.now(), GAME_AHEAD_MS)) if (!out.has(g.league) && sportsEvents.followedKeyword(follow, g.title || '',
        (g.competitors || []).flatMap(c => [c?.name, ...(c?.aliases || [])]).filter((x): x is string => typeof x === 'string'), [g.league])) out.add(g.league);
    return out;
}

/** A listing's airing on one of its channels: the channel's own times, else the event's (C-I merges overlapping broadcasts). */
const airingOf = (e: SportEvent, ch: EventChannel): Airing => ({ e, ch,
    start: Number.isFinite(ch.start) ? ch.start! : e.start, end: Number.isFinite(ch.end) ? ch.end! : e.end });

/**
 * Mark, 24 Dec 2026: a broadcast already on air is recorded from now, before its game begins and until it ends (part of a game is
 * better than none). Found that late by a rule just made, a listing just in, or a server that was off. Only where a rule would
 * otherwise book nothing: what is still to come is booked as if nothing were on air, and is never weighed against it (every way of
 * weighing them lost a recording). Never one whose time is not settled: nobody knows whether it is on; nor a programme over within
 * NEAR_MS of the start (it only leads up to the game); nor yet a channel's block before BLOCK_LEAD_MS of the start: it would
 * record for hours, and the game's own listing may still come. A match is over by `latest`, whatever ESPN's last word: none is joined
 * after it, and a block is recorded until then (longer only while ESPN says it is on, as any). It is booked as a join
 * (recordingsDb.joins): only while nothing else is recorded or due, one at a time (recordingMakeWay.mts).
 */
const BLOCK_LEAD_MS = 30 * 60e3; // two passes of the rules
interface Airing { e: SportEvent; ch: EventChannel; start: number; end: number }
const onAir = (g: officialGames.OfficialGame, a: Airing, now: number): boolean =>
    a.start <= now && a.end > now && a.end > g.start + NEAR_MS && g.startKnown && g.state !== 'finished' && !officialGames.isOff(g.state)
    && (now >= g.start - BLOCK_LEAD_MS || !isBlock(g, a)) && !(oneMatch(g) && now >= latest(g));
/** A match's own hours, and those it is over in, delays too. */
const matchHours = (g: officialGames.OfficialGame): number => playHours(g) * 1.5;
const latest = (g: officialGames.OfficialGame): number => g.start + matchHours(g) * 3600e3;
/** Clearly longer than any showing of the game itself, its studio and all: a channel's block. A race's broadcast has much before and after it; a tournament's or a Test's day, or a fight night, goes on for most of a day (tennis up to 14 h). */
function isBlock(g: officialGames.OfficialGame, a: Airing): boolean {
    return a.end - a.start > (oneMatch(g) ? matchHours(g) + 2 : MOTOR.has(g.league) ? usualHours(g.league, g.format) * 3 : 16) * 3600e3;
}
/**
 * The one of `airings` (none still to come: the caller's part) to record from now: a broadcast before a channel's block, then the one
 * with the most of the game left (a match's own time: what is on after it counts for nothing), then the shorter. `all`: the game's.
 */
function joinable(g: officialGames.OfficialGame, airings: Airing[], now: number, all: Airing[]): Airing | undefined {
    const till = (a: Airing): number => (oneMatch(g) ? Math.min(a.end, g.start + playHours(g) * 3600e3) : a.end);
    const home = homeOfGame(g), away = (a: Airing): number => Number(!home || a.ch.homeFor !== home);
    return airings.filter(a => onAir(g, a, now) && !held(g, a, all))
        .sort((a, b) => Number(isBlock(g, a)) - Number(isBlock(g, b)) || till(b) - till(a) || away(a) - away(b) || a.end - b.end)[0];
}

/** D-101 (Mark, 25 Dec 2026): whether an airing is a home broadcast of the game itself (homeBroadcast.showsGame, as for watching), and not a channel's block. */
const showsHome = (g: officialGames.OfficialGame, home: string | null, a: Airing): boolean => home !== null && a.ch.region === home && showsGame(g, a) && !isBlock(g, a);
/** The booking `s` is on this airing's channel. */
const isOn = (s: Pick<ScheduledRow, 'source_id' | 'channel_item_id' | 'channel_stable_id'>, a: Airing): boolean => s.source_id === a.ch.sourceId
    && (s.channel_stable_id ? s.channel_stable_id === a.ch.stableId : s.channel_item_id === bareChannelId(a.ch.id));
const showing = ({ ch, start, end }: Airing): Showing => ({ sourceId: ch.sourceId, channelId: bareChannelId(ch.id), stableId: ch.stableId || null, channelName: ch.name, channelLogo: ch.logo || null, start, end });

/** The booking `s` was over this time: for a match at all (what a viewer stopped is not joined on another channel), else for more than half of the shorter, by the end it was made with (the guide may have moved it into the next session). */
const SAME_TIME = 'MIN(COALESCE(s.program_end_original, s.program_end), @end) - MAX(s.program_start, @start) > CASE WHEN @match = 1 THEN 0 ELSE MIN(COALESCE(s.program_end_original, s.program_end) - s.program_start, @end - @start) / 2 END';
/** ... and of this game, or a Test's day of it. */
const LINKED = `(s.sport_game_id = @gameId OR EXISTS (SELECT 1 FROM schedule_fixture f WHERE f.schedule_id = s.id AND f.game_id = @gameId)
    OR EXISTS (SELECT 1 FROM recording_rule_hits h WHERE h.schedule_id = s.id AND h.identity = 'game:' || @gameId))`;
/** ... or of no known game: one made from the guide by hand, on whatever channel, if it has the title of one of the game's listings. */
const UNLINKED = '(s.sport_game_id IS NULL AND NOT EXISTS (SELECT 1 FROM schedule_fixture f WHERE f.schedule_id = s.id))';
/** A viewer cancelled it. A rule's booking that is no longer wanted loses its rule_id; before schedule_viewer_no, one still a rule's is all that tells. */
const VIEWER_NO = "(s.status = 'cancelled' AND (s.rule_id IS NOT NULL OR EXISTS (SELECT 1 FROM schedule_viewer_no v WHERE v.schedule_id = s.id)))";
/**
 * Whether the game has a booking over this time already, whatever became of it, one a viewer cancelled or stopped too; not one the
 * server ended for lack of space, once there is room again (#598). A match also by
 * one still to begin at any time: it has one booking, which a showing on air never moves or replaces.
 */
function held(g: officialGames.OfficialGame, { start, end }: Airing, all: Airing[]): boolean {
    const titles = new Set([g.title, ...all.flatMap(({ e }) => [e.title, ...(e.aliases || [])])].filter(Boolean).map(fold));
    const its = db().prepare<unknown[], { title: string; linked: number; no_room: number }>(`SELECT s.title, ${LINKED} AS linked, ${NO_ROOM} AS no_room FROM scheduled_recordings s
        WHERE (${SAME_TIME} AND (${LINKED} OR ${UNLINKED}) AND (s.status <> 'cancelled' OR ${VIEWER_NO})) OR (@match = 1 AND s.status IN ('scheduled', 'waiting', 'recording') AND ${LINKED})`)
        .all({ gameId: g.id, start, end, match: Number(oneMatch(g)) }).filter(s => s.linked || titles.has(fold(s.title)));
    return its.some(s => !s.no_room) || (its.length > 0 && !folderHealth.hasRoom(settings.getSync()));
}

/** Whether a viewer cancelled a join of what `c` is (#611: one still closing too), whichever rule made it, and this one has yet to note that (recordingRules.shareJoins). A rule made, or its game asked for again, since is a new ask. Of a game over several days, only what the rules' hits say is the same one. */
export function joinRefused(rule: Rule, c: AiringCandidate): boolean {
    if (c.joins) return false;
    const game = c.gameId ? officialGames.game(c.gameId) : null;
    // CROSS JOIN: from the few joins, never through every booking there has been
    return Boolean(db().prepare(`SELECT 1 FROM schedule_joined j CROSS JOIN scheduled_recordings s ON s.id = j.schedule_id LEFT JOIN schedule_viewer_no n ON n.schedule_id = s.id
        WHERE (${VIEWER_NO} OR (s.cancelling = 1 AND n.schedule_id IS NOT NULL)) AND COALESCE(n.at, s.created_at) >= (SELECT COALESCE(r.asked_at, r.created_at) FROM recording_rules r WHERE r.id = @rule)
        AND ((@match = 1 AND ${LINKED}) OR EXISTS (SELECT 1 FROM recording_rule_hits i WHERE i.schedule_id = s.id AND i.identity = @identity))`)
        .get({ rule: rule.id, match: Number(!game || oneMatch(game)), gameId: c.gameId ?? null, identity: c.identity }));
}

/**
 * #198 Team: the team's games in the fixture, each on the channel the guide airs it on. Leagues: those of the rule's
 * sport its maker follows, else all of the sport's. A game without a matched airing yet is left for a later evaluation.
 */
/**
 * Codex round 2 on 1.4.3 (high): the leagues of the enabled 'game' rules (the catalogue's league for the game, else the
 * one the team schedule gave), which the DVR reads the guide for (sportsEvents.dvrEvents) though nobody follows them.
 */
function gameRuleLeagues(): Set<string> {
    const out: Set<string> = new Set();
    for (const r of db().prepare<[], { game_id: string | null; game_league: string | null }>(`SELECT game_id, game_league FROM recording_rules WHERE kind = 'game' AND enabled = 1`).all()) {
        let league = r.game_league;
        try { league = officialGames.game(r.game_id)?.league || league; } catch (e) { /* no fixtures stored */ }
        if (league) out.add(league);
    }
    return out;
}

/** #234: a 'game' rule's one game, joined to its listings as a team rule's games are (joinOf). */
export async function gameCandidates(rule: Rule, now: number, { games = null, events = null }: { games?: officialGames.OfficialGame[] | null; events?: SportEvent[] | null } = {}, pass: Pass = {}): Promise<AiringCandidate[]> {
    const all = games || (pass.ahead ??= gamesAhead(now));
    const game = all.find(g => g.id === rule.game_id);
    if (!game || !stillOpen(game, now)) return [];
    note(pass, rule, [game], now);
    // Codex round 1 on 1.4.3 (medium): a game the collector now says is postponed, cancelled or over is never scheduled,
    // whatever listing the guide still carries for its old time (over: once a second answer says so, sportsFixtures.seenOver)
    if (calledOff(game.id) || (game.state === 'finished' && sportsFixtures.seenOver(game.id))) return [];
    // 0467 (0465 Codex round 1, high): joined against its league's whole catalogue (the matcher rejects ambiguous joins
    // and gives a listing to the nearest game only when it sees the others), then only this game is kept.
    const own = all.filter(g => g.league === game.league);
    const read = async (): Promise<Joined> => joinOf(own, events || (await sportsEvents.dvrEvents({ reach: true, now, leagues: [...gameRuleLeagues(), game.league] })).events, pass, all);
    const kept = pass.games ??= new Map();
    if (!kept.has(game.league)) kept.set(game.league, read());
    return gameAirings([game], await kept.get(game.league)!, now, g => noteOnAir(pass, rule, g), g => noteListed(pass, g));
}

/**
 * 1.16.0: which side of a game is a team rule's team: `(side, game) -> bool`. With an ESPN id a client chose, in an ESPN game (id
 * `espn:…`, whose sides carry ESPN's team ids): the side of that id, or by name for a side with no id. A game from
 * another feed (AFLW, NRLW, Super Netball: their own ids, sportFeeds.js) and a rule with no id: by name as before (the
 * side's name or an alias, folded as a person's name).
 */
/**
 * 1.16.0 (independent review, high): ESPN numbers a team once across these sports' competitions (soccer, cricket, rugby
 * union: Arsenal is 359 in the EPL and the FA Cup); every other sport numbers each league apart (basketball: NBA 5 is
 * the Cavaliers, WNBA 5 the Indiana Fever), so there an id is that league's only.
 */
const SHARED_IDS = ['Football', 'Cricket', 'Rugby union'];
export const sharedIds = (sport: string | null): boolean => SHARED_IDS.includes(sport!);

export function teamMatcher(rule: Pick<Rule, 'match'> & Partial<Pick<Rule, 'sport' | 'espn_id' | 'espn_source' | 'espn_league'>>): (c: Competitor | null | undefined, g?: Game) => boolean {
    const person = textFold.personKey;
    const wanted = person(rule.match);
    const byName = (c: Competitor | null | undefined): boolean => [c?.name, ...(c?.aliases || [])].some(a => typeof a === 'string' && person(a) === wanted);
    // (Codex R2 high) only an id a client chose: an inferred one ('migrated') is kept beside the name, which still books
    const id = typeof rule.espn_id === 'string' && rule.espn_id && rule.espn_source === 'chosen' ? rule.espn_id : null;
    if (!id) return (c) => byName(c);
    const shared = sharedIds(rule.sport as string | null);
    return (c, g) => (typeof g?.id === 'string' && g.id.startsWith('espn:') && c?.id !== undefined && c?.id !== null && String(c.id) !== ''
        && (shared || g.league === rule.espn_league)
        ? String(c.id) === id : byName(c));
}

/**
 * 1.16.0 (SPEC Q2: a team rule covers its maker's followed competitions only, never all of them; Codex 1096 fix check,
 * high): the competitions a team rule books from now. A maker who follows none of the sport's competitions (the sport
 * stopped) gets none until they follow one again; a rule with no maker keeps every competition of its sport; follows
 * that cannot be read give none this pass (never every competition).
 */
export function teamLeagues(rule: Pick<Rule, 'sport' | 'created_by'>): string[] {
    const offered = sportCatalog.sport(rule.sport)?.leagues || [];
    if (rule.created_by === null || rule.created_by === undefined) return offered;
    try {
        const mine = sportPagePrefs.follows(rule.created_by).sports.find(s => s.sport === rule.sport)?.leagues || [];
        return mine.filter(l => offered.includes(l));
    } catch (e) { return []; }
}

export async function teamCandidates(rule: Rule, now: number, { games = null, events = null }: { games?: officialGames.OfficialGame[] | null; events?: SportEvent[] | null } = {}, pass: Pass = {}): Promise<AiringCandidate[]> {
    const leagues = teamLeagues(rule);
    if (!leagues.length) return [];
    const isTeam = teamMatcher(rule);
    const given = games || events ? null : await (pass.guide ??= guideOf(now, pass)), catalogue = games || given?.catalogue || (pass.ahead ??= gamesAhead(now));
    const mine = catalogue.filter(g => leagues.includes(g.league) && stillOpen(g, now) && (g.competitors || []).some(c => isTeam(c, g)));
    note(pass, rule, mine, now);
    if (!mine.length) return [];
    // Codex review of #296 (high): the join sees the whole catalogue's teams, not only this team's games
    return gameAirings(mine, given?.listings || await joinOf(catalogue, events || [], pass), now, g => noteOnAir(pass, rule, g), g => noteListed(pass, g));
}

/**
 * #503: one-day cricket not over when a match of its kind is goes on the next day, its reserve day. That is a showing of its own
 * beside the first day's booking (an identity of its own), unless a viewer cancelled that one.
 */
const goesOn = (g: officialGames.OfficialGame, now: number): boolean => now >= latest(g) && g.state !== 'finished'
    && !db().prepare(`SELECT 1 FROM scheduled_recordings s WHERE ${VIEWER_NO} AND ${LINKED}`).get({ gameId: g.id });

/**
 * Each of `games` still to air, on one of its own listings (`joined`: teamCandidates, gameCandidates, sportCandidates). A
 * team's or one game's rule never takes a `loose` listing: several games fit it, so it may be another team's, or a
 * round-up of them all. `onAirOnly` is told of each with none still to come.
 */
function gameAirings(games: officialGames.OfficialGame[], { joined, events, own }: Joined, now: number, onAirOnly: (g: officialGames.OfficialGame) => void, onListed: (g: officialGames.OfficialGame) => void): AiringCandidate[] {
    const out: AiringCandidate[] = [], joins = scheduledDb.joins(), booked = scheduledDb.listUpcoming().filter(b => b.rule_id !== null && b.status !== 'recording' && !joins.has(b.id)).map(row => ({ row, game: scheduledDb.gameOf(row) }));
    for (const g of games) {
        // 1.6.1 (A6, Codex fix check on 1045): a game the collector says is cancelled or postponed is never scheduled
        // or moved by a rule, whatever an older guide listing still says (a finished one still records a later airing:
        // a delayed broadcast)
        if (calledOff(g.id)) continue;
        // 0417 (0416 Codex round 2, high): each channel by its own airing (C-I merges overlapping broadcasts into one
        // event, its bounds the widest): the best channel whose own airing is still to start, on that airing's times.
        const over = g.state === 'finished' && oneMatch(g) && sportsFixtures.seenOver(g.id); // a repeat then, by its own start (joinOf: the event's)
        const airings = own(g, (joined.get(g.id) || []).flatMap(e => (e.channels || []).map(ch => airingOf(e, ch))).filter(a => !notOf(g, a.start, a.end) && (!a.e.resumed || goesOn(g, now)) && !(over && isLate(g, a.start))));
        if (airings.some(a => a.end > Math.max(now, g.start))) onListed(g);
        const ahead = airings.filter(a => a.start > now).sort((a, b) => Math.abs(a.start - g.start) - Math.abs(b.start - g.start));
        const home = g.startKnown ? homeOfGame(g) : null, homes = ahead.filter(a => showsHome(g, home, a));
        // a booking on a home channel is still that one's, whatever its health, picture or clashes now: it keeps its place, and follows its listing
        const at = home ? booked.find(b => b.game === g.id) : undefined, next = (at && airings.find(a => a.end > now && isOn(at.row, a) && showsHome(g, home, a))) ?? ahead[0];
        if (!next) onAirOnly(g);
        const pick = next ?? joinable(g, airings, now, airings);
        if (!pick) continue;
        const { e, ch } = pick, end = next ? pick.end : Math.min(pick.end, latest(g));
        out.push({ identity: `${e.resumed ? 'resumed' : 'game'}:${g.id}`, gameId: g.id, league: g.league || null, title: e.title, titles: [e.title, g.title], anyChannel: false, start: pick.start, end,
            sourceId: ch.sourceId, channelId: bareChannelId(ch.id), stableId: ch.stableId || null,
            channelName: ch.name, channelLogo: ch.logo || null, description: null, ...(next ? {} : { joins: { held: () => held(g, pick, airings), cut: end < pick.end } }),
            ...(g.startKnown ? {} : { listed: s => events.some(ev => (ev.channels || []).some(c => isOn(s, airingOf(ev, c)) && airingOf(ev, c).start === s.program_start && fold(ev.title) === fold(s.title))) }),
            ...(home && next ? { home: { country: home, homes: homes.filter(a => a.ch.homeFor === home || a === next).sort((a, b) => pictureRank(a.ch) - pictureRank(b.ch) || Math.abs(a.start - g.start) - Math.abs(b.start - g.start)).map(showing), plain: ahead[0] ? showing(ahead[0]) : null } } : {}) });
    }
    return out;
}

/** Series: the title's airings on its channel, through the channel's guide id. */
export function seriesCandidates(rule: Rule, now: number): AiringCandidate[] {
    const channel = sportsEvents.visibleChannels(db()).find(c => c.sourceId === rule.source_id &&
        (rule.channel_stable_id ? c.stableId === rule.channel_stable_id : c.id === rule.channel_item_id));
    if (!channel || !channel.tvgId) return [];
    const rows = db().prepare<unknown[], { title: string; description: string | null; start_time: number; end_time: number; flags: number; data: string | null }>(`SELECT title, description, start_time, end_time, flags, data FROM epg_live
        WHERE channel_id = ? AND start_time > ? AND start_time < ? AND lower(trim(title)) = ? ORDER BY start_time ASC`)
        .all(channel.tvgId, now, now + SERIES_DAYS * 24 * 3600 * 1000, fold(rule.match));
    const out: AiringCandidate[] = [];
    for (const r of rows) {
        if (rule.new_only === 1 && (r.flags & PREVIOUSLY_SHOWN)) continue;
        let data: { ep?: unknown; sub?: unknown } = {};
        try { data = JSON.parse(r.data || '{}') || {}; } catch (e) { data = {}; }
        const episode = fold(data.ep) || fold(data.sub);
        const identity = episode
            ? `ep:${fold(rule.match)}|${episode}`
            : `air:${channel.sourceId}:${channel.stableId || channel.id}|${Math.round(r.start_time / NEAR_MS)}`;
        out.push({ identity, episode: Boolean(episode), title: r.title, start: r.start_time, end: r.end_time, sourceId: channel.sourceId,
            channelId: String(channel.id), stableId: channel.stableId || null, channelName: channel.name, channelLogo: channel.logo || null, description: r.description || null });
    }
    return out;
}
