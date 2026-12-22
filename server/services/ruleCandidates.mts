/** What a recording rule would record: the airings of its games, words or series (recordingRules.mts). */
import { bareChannelId } from './channelIds.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as fixtureListings from './fixtureListings.mts';
import { notOf, oneMatch } from './fixtureListings.mts';
import * as officialGames from './officialGames.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as eventList from './sportsEvents.mts';
import * as textFold from './textFold.mts';
import type { Competitor, Game } from './recordingGuideEnd.mts';
import { sportPagePrefs, sportCatalog, sportsEvents, SPORT_HOURS, GAME_AHEAD_MS, SERIES_DAYS, NEAR_MS, PREVIOUSLY_SHOWN, db, fold, calledOff, gameClosed } from './ruleShared.mts';
import type { Rule, AiringCandidate, EventChannel, SportEvent } from './ruleShared.mts';

/** The games a rule may book. */
const gamesAhead = (now: number): officialGames.OfficialGame[] => officialGames.games(now, GAME_AHEAD_MS);

/**
 * A keyword rule (a competition, a team, a word): the games of the official fixtures it follows, each on a listing of
 * that game. #458 (Mark, 22 Dec 2026: "ESPN should initiate when a game is, and who is playing"): the fixture says which
 * games are real, the guide only where they air. Before, it took every guide event it followed, so a replay a channel
 * marks live, a show or a finished Test's repeat was recorded. It follows a game by its competition, its sides or its
 * title, or by the title of a listing joined to it.
 *   - a match between two sides played in a day: as a team rule's game (gameAirings), one recording for the game;
 *   - anything longer or with sessions (a Test, a tour event, a race weekend): each of its listings, by the guide's
 *     event, as before, until the fixture says it is over.
 * A sport no fixtures are read for (darts; every sport with PIGTV_SPORT_FIXTURES=0) has only the guide, and goes by its listings.
 */
export async function sportCandidates(rule: Rule, now: number, pass: Pass): Promise<AiringCandidate[]> {
    const follow = sportsEvents.compileFollow([rule.match]) as eventList.Follow;
    const follows = (title: string, others: unknown[], league: string | null | undefined): boolean => Boolean(sportsEvents.followedKeyword(follow, title,
        others.filter((x): x is string => typeof x === 'string'), league ? [league] : []));
    const { events, catalogue, listings } = await (pass.guide ??= guideOf(now, pass));
    const out: AiringCandidate[] = [];
    // by the listing alone: as far as pairEvents looks. #207 (as gameAirings): the best channel whose own airing is still
    // to start, on that airing's times
    const byListing = (ev: SportEvent, game: officialGames.OfficialGame | null = null): void => {
        const pick = (ev.channels || []).map(ch => airingOf(ev, ch)).find(a => a.start > now && a.end > a.start && !(game && notOf(game, a.start, a.end)));
        if (!pick || pick.start > now + SPORT_HOURS * 3600 * 1000) return;
        const { ch } = pick;
        out.push({ identity: `event:${ev.id}`, title: ev.title, titles: [ev.title, ...(ev.aliases || [])], anyChannel: true, start: pick.start, end: pick.end,
            sourceId: ch.sourceId, channelId: String(ch.id), stableId: ch.stableId || null, channelName: ch.name, channelLogo: ch.logo || null, description: null, ...(game ? { fixtureId: game.id } : {}) });
    };
    const followsListing = (ev: SportEvent): boolean => follows(ev.title, ev.aliases || [], ev.league);
    const isGame = (ev: SportEvent): boolean => !ev.kind || ev.kind === 'event';
    if (!listings) { // what the collector read before it was switched off says nothing about today
        events.filter(ev => isGame(ev) && followsListing(ev)).forEach(ev => byListing(ev));
        return out;
    }
    const { joined, loose } = listings;
    const wanted = catalogue.filter(g => joined.get(g.id)?.length && (follows(g.title || '', (g.competitors || []).flatMap(c => [c?.name, ...(c?.aliases || [])]), g.league)
        || joined.get(g.id)!.some(followsListing)));
    out.push(...gameAirings(wanted.filter(g => oneMatch(g) && g.start > now - 12 * 3600 * 1000), listings, now));
    events.filter(ev => loose.has(ev) && followsListing(ev)).forEach(ev => byListing(ev));
    for (const g of wanted) {
        if (oneMatch(g) || gameClosed(g.id)) continue;
        joined.get(g.id)!.forEach(ev => byListing(ev, g));
    }
    const read = sportsFixtures.covered(), taken = new Set([...joined.values()].flat().concat([...loose]).map(ev => ev.id));
    const left = events.filter(ev => isGame(ev) && !taken.has(ev.id) && followsListing(ev));
    const its = left.length ? fixtureLeagues(follow) : [];
    const guide = (ev: SportEvent): boolean => !read(ev.league, ev.start) && (!its.some(l => read(l, ev.start)) || Boolean(sportsClassify.canonicalLeague(ev.league) || sportsClassify.parseMatchup(ev.title)));
    left.filter(guide).forEach(ev => byListing(ev));
    sayLeftOut(rule, left.filter(ev => !guide(ev) && ev.start > now));
    return out;
}

/** What every keyword rule of a pass reads: the guide, the games, and which listings are whose (null: no fixtures, the switch is off). */
interface Guide { events: SportEvent[]; catalogue: officialGames.OfficialGame[]; listings: Joined | null }
/** One evaluate(): worked out once, for the first rule that asks (`ahead`: the games a rule may book; `games`: one-game rules' listings, by league). */
export interface Pass { guide?: Promise<Guide>; ahead?: officialGames.OfficialGame[]; games?: Map<string, Promise<Joined>> }
type Joined = fixtureListings.Listings<SportEvent> & { events: SportEvent[] };
async function guideOf(now: number, pass: Pass): Promise<Guide> {
    const { events } = await sportsEvents.eventsFor({ reach: true, now, unlisted: true, current: true });
    if (!sportsFixtures.enabled()) return { events, catalogue: [], listings: null };
    const catalogue = pass.ahead ??= gamesAhead(now);
    return { events, catalogue, listings: await joinOf(catalogue, events) };
}
/** The listings of each game (fixtureListings), with all it was asked of. One starting long after a game already played is a repeat of it, whatever the channel says. */
async function joinOf(catalogue: officialGames.OfficialGame[], events: SportEvent[]): Promise<Joined> {
    const listings: Joined = { ...await fixtureListings.listingsOf(catalogue, events as (SportEvent & { league: string })[]) as fixtureListings.Listings<SportEvent>, events };
    for (const g of catalogue) {
        const on = listings.joined.get(g.id)!, late = (ev: SportEvent): boolean => ev.start > g.start + 90 * 60e3;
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

/**
 * The leagues whose official fixtures have what a keyword rule follows: its league or its team's, or those a word names a
 * team or a game of. While one of them has been read for the time of a listing (sportsFixtures.covered), a listing that
 * names no competition ("Arsenal: Classic Matches") is no game of it; only one that names two sides, or is of another
 * competition PigTV knows and does not read, is still taken from the guide.
 */
function fixtureLeagues(follow: eventList.Follow): string[] {
    const named = follow.list.map(k => k.league || k.team?.league).filter(Boolean) as string[];
    if (named.length) return named;
    const names = (list: (Competitor | null | undefined)[]): string[] => list.flatMap(c => [c?.name, ...(c?.aliases || [])]).filter((x): x is string => typeof x === 'string');
    const out = new Set(officialGames.games(Date.now(), GAME_AHEAD_MS).filter(g => sportsEvents.followedKeyword(follow, g.title || '', names(g.competitors || []), [])).map(g => g.league));
    for (const l of sportsFixtures.neededLeagues()) if (!out.has(l) && sportsFixtures.teamsOf(l).some(t => sportsEvents.followedKeyword(follow, String(t.displayName || t.name || ''), [], []))) out.add(l);
    return [...out];
}

/** #458: the leagues the enabled rules record from (fixtureWatch: whose fixtures being out of reach matters). */
export function recordingLeagues(): Set<string> {
    const out = gameRuleLeagues();
    const rules = db().prepare<[], Rule>(`SELECT * FROM recording_rules WHERE enabled = 1 AND kind IN ('sport', 'team')`).all();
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
const airingOf = (e: SportEvent, ch: EventChannel): { e: SportEvent; ch: EventChannel; start: number; end: number } => ({ e, ch,
    start: Number.isFinite(ch.start) ? ch.start! : e.start, end: Number.isFinite(ch.end) ? ch.end! : e.end });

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
    if (!game || game.start <= now - 12 * 3600 * 1000) return [];
    // Codex round 1 on 1.4.3 (medium): a game the collector now says is postponed, cancelled or over is never scheduled,
    // whatever listing the guide still carries for its old time (over: once a second answer says so, sportsFixtures.seenOver)
    if (calledOff(game.id) || (game.state === 'finished' && sportsFixtures.seenOver(game.id))) return [];
    // 0467 (0465 Codex round 1, high): joined against its league's whole catalogue (the matcher rejects ambiguous joins
    // and gives a listing to the nearest game only when it sees the others), then only this game is kept.
    const own = all.filter(g => g.league === game.league);
    const read = async (): Promise<Joined> => joinOf(own, events || (await sportsEvents.dvrEvents({ reach: true, now, leagues: [...gameRuleLeagues(), game.league] })).events);
    const kept = pass.games ??= new Map();
    if (!kept.has(game.league)) kept.set(game.league, read());
    return gameAirings([game], await kept.get(game.league)!, now);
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
    const given = games || events ? null : await (pass.guide ??= guideOf(now, pass)), catalogue = games || (given?.listings ? given.catalogue : pass.ahead ??= gamesAhead(now));
    const mine = catalogue.filter(g => leagues.includes(g.league) && g.start > now - 12 * 3600 * 1000 && (g.competitors || []).some(c => isTeam(c, g)));
    if (!mine.length) return [];
    // Codex review of #296 (high): the join sees the whole catalogue's teams, not only this team's games
    return gameAirings(mine, given?.listings || await joinOf(catalogue, events || given!.events), now);
}

/**
 * Each of `games` still to air, on one of its own listings (`joined`: teamCandidates, gameCandidates, sportCandidates). A
 * team's or one game's rule never takes a `loose` listing: several games fit it, so it may be another team's, or a
 * round-up of them all.
 */
function gameAirings(games: officialGames.OfficialGame[], { joined, events }: Joined, now: number): AiringCandidate[] {
    const out: AiringCandidate[] = [];
    for (const g of games) {
        // 1.6.1 (A6, Codex fix check on 1045): a game the collector says is cancelled or postponed is never scheduled
        // or moved by a rule, whatever an older guide listing still says (a finished one still records a later airing:
        // a delayed broadcast)
        if (calledOff(g.id)) continue;
        // 0417 (0416 Codex round 2, high): each channel by its own airing (C-I merges overlapping broadcasts into one
        // event, its bounds the widest): the best channel whose own airing is still to start, on that airing's times.
        const pick = (joined.get(g.id) || []).flatMap(e => (e.channels || []).map(ch => airingOf(e, ch))).filter(a => a.start > now && !notOf(g, a.start, a.end))
            .sort((a, b) => Math.abs(a.start - g.start) - Math.abs(b.start - g.start))[0];
        if (!pick) continue;
        const { e, ch } = pick;
        out.push({ identity: `game:${g.id}`, gameId: g.id, league: g.league || null, title: e.title, titles: [e.title, g.title], anyChannel: false, start: pick.start, end: pick.end,
            sourceId: ch.sourceId, channelId: bareChannelId(ch.id), stableId: ch.stableId || null,
            channelName: ch.name, channelLogo: ch.logo || null, description: null,
            ...(g.startKnown ? {} : { listed: s => events.some(ev => (ev.channels || []).some(c => { const a = airingOf(ev, c); return a.start === s.program_start
                && s.source_id === c.sourceId && (s.channel_stable_id ? s.channel_stable_id === c.stableId : s.channel_item_id === bareChannelId(c.id)) && fold(ev.title) === fold(s.title); })) }) });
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
