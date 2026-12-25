/** What the recording rules' files share: a rule, an airing it may record, and what the official fixtures say of a game (recordingRules.mts). */
import { getDb } from '../db/sqlite.mts';
import { initSchema } from '../db/recordingsDb.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import { notOf } from './fixtureListings.mts';
import * as officialGames from './officialGames.mts';
import * as pagePrefs from './sportPagePrefs.mts';
import * as sportsCatalogue from './sportCatalog.mts';
import * as eventList from './sportsEvents.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { Flag } from '../db/types.mts';
import type { ScoreStore } from './recordingGuideEnd.mts';
import type { HomeAsk } from './recordingHome.mts';

/** A recording_rules row (kinds: the header). */
export interface Rule {
    id: number; kind: 'sport' | 'series' | 'team' | 'game'; match: string; source_id: number | null; channel_item_id: string | null; channel_stable_id: string | null;
    channel_name: string | null; pre_buffer_min: number | null; post_buffer_min: number | null; new_only: Flag; enabled: Flag;
    created_by: number | null; created_at: number; sport: string | null; game_id: string | null; game_start?: number | null; game_league?: string | null;
    postponed_at?: number | null; espn_id?: string | null; espn_league?: string | null; espn_source?: string | null;
}
export type NewRule = Omit<Rule, 'id' | 'enabled' | 'created_by' | 'created_at' | 'postponed_at'>;
/** A rule as the API gives it (shape). */
export interface RuleView {
    id: number; kind: Rule['kind']; match: string; sourceId: number | null; channelId: string | null; stableId: string | null; channelName: string | null;
    preBufferMin: number | null; postBufferMin: number | null; newOnly: boolean; enabled: boolean; createdAt: number; upcoming: number;
    sport: string | null; createdBy: number | null; createdByName: string | null; espnId?: string | null; espnLeague?: string | null; dormant?: boolean; noFixtures?: boolean;
    nextGame?: { gameId: string; start: number; booked: boolean } | null; gameId?: string | null; gameStart?: number | null; gameEnd?: number | null; waiting?: boolean;
}
/** A request body: nothing in it is checked yet. */
export interface RuleBody { kind?: unknown; match?: unknown; gameId?: unknown; sport?: unknown; espnId?: unknown; league?: unknown; sourceId?: unknown; channelId?: unknown;
    stableId?: unknown; channelName?: unknown; preBufferMin?: unknown; postBufferMin?: unknown; newOnly?: unknown; enabled?: unknown }
/** A game as a followed team's ESPN schedule lists it (sportFrontBanners.scheduleGame). */
export interface ScheduleGame { id: string; league?: string | null; start: number; status: string; title?: string | null }
export interface AskOptions { scheduled?: ScheduleGame | null; now?: number }
/** What a rule would record: a programme or a game's airing on one channel. `identity`: what it is, whatever its time. */
export interface AiringCandidate { identity: string; title: string; titles?: (string | null | undefined)[]; anyChannel?: boolean; episode?: boolean; start: number; end: number;
    sourceId: number; channelId: string; stableId: string | null; channelName: string; channelLogo: string | null; description: string | null; gameId?: string; league?: string | null;
    /** The official game a Test's day is of: such a booking is not linked to it (`gameId`). */
    fixtureId?: string;
    /** Of a broadcast already on air (ruleCandidates.onAir): `held` asks again, as it is booked, whether the game has a booking by now. */
    joins?: { held: () => boolean; cut: boolean };
    /** Of a game whose time the fixtures have not set: whether the guide still has a booking's listing, which is then left where it is. */
    listed?: (s: OldSchedule) => boolean;
    /** D-101: of a game with a home broadcast to come (recordingHome.mts). */
    home?: Pick<HomeAsk, 'homes' | 'plain'> & { country: string } }
/** The columns SCHEDULE_COLUMNS reads (a whole row where the schedule was read by its id). */
/** `joined`: a join (recordingsDb.isJoin). `no_room`: ended by the server for lack of space (recordingsDb.NO_ROOM). */
export type OldSchedule = { joined?: number; no_room?: number } & Pick<ScheduledRow, 'id' | 'source_id' | 'channel_item_id' | 'channel_stable_id' | 'title' | 'program_start' | 'program_end' | 'status' | 'rule_id' | 'sport_game_id'>
    & { cancelling?: number | null; fixture_id?: string | null };
/** `replaces`: a game's own booking on the channel it was on before, whose place the new one takes (scheduleFromProgram). `leaves`: such a one the viewer keeps. */
export interface Pairing { pairs: Map<AiringCandidate, OldSchedule>; declined: Map<AiringCandidate, Set<number>>; replaces?: Map<AiringCandidate, number>; leaves?: Map<AiringCandidate, number> }
export interface PairOptions { horizonMs: number; maxMoveMs?: number; sameGroup?: (c: AiringCandidate, o: OldSchedule) => boolean; reserved?: Set<number> }
export interface PairOption { c: AiringCandidate; o: OldSchedule; gap: number }
export interface Episodes { resolved: Map<AiringCandidate, OldSchedule>; taken: Set<number>; ownerOf: Map<number, string>; namedBy: Map<number, Set<string>> }
export interface Made { ruleId: number; scheduleId: number; title: string; start: number }
export interface PriorHit { get(ruleId: number, identity: string): { schedule_id: number } | undefined }
// What this module asks of modules not converted yet.
export interface EventChannel { id: string | number; sourceId: number; stableId?: string | null; name: string; logo?: string | null; start?: number; end?: number;
    quality?: string | null; measured?: { label: string; fps?: number | null } | null; region?: string | null; homeFor?: string | null }
export interface SportEvent { id: string; kind?: string; league?: string | null; title: string; aliases?: string[]; start: number; end: number; channels?: EventChannel[]; resumed?: boolean }
interface Dashboard {
    store(): ScoreStore;
}
interface Events {
    compileFollow(words: string[]): unknown; followedKeyword(follow: unknown, title: string, aliases: string[], leagues: string[]): unknown;
    eventsFor(ask: { now: number; reach: true; unlisted: true; current: true }): Promise<{ events: SportEvent[] }>; dvrEvents(ask: { reach: true; now: number; leagues: string[] }): Promise<{ events: SportEvent[] }>;
    visibleChannels(db: ReturnType<typeof getDb>): { sourceId: number; id: string; stableId: string | null; tvgId: string | null; name: string; logo?: string | null }[];
}
interface Catalogue { sport(name: unknown): { sport: string; leagues: string[] } | null | undefined; sportOf(league: unknown): string | null; isCricket(league: unknown): boolean }
interface PagePrefs { follows(userId: number): { sports: { sport: string; leagues?: string[] }[] }; onStopped(heard: (userId: number) => unknown): void }

export const dashboard = sportsDashboard as unknown as Dashboard;
export const sportPagePrefs = pagePrefs as unknown as PagePrefs;
export const sportCatalog = sportsCatalogue as unknown as Catalogue;
export const sportsEvents = eventList as unknown as Events;

export const KINDS = ['sport', 'series', 'team', 'game'];
export const GAME_ID_RE = /^espn:[a-z-]+\/[a-z0-9._-]+:\d{1,15}$/; // #234: a C-R card id
export const ESPN_ID_RE = /^\d{1,20}$/; // 1.16.0: an ESPN team id
export const SPORT_HOURS = 72;
// #458 (Mark, 22 Dec 2026: two weeks ahead is plenty): games are looked for as far ahead as the event list goes (8 days,
// sportsEvents REACH_HOURS). The guide lists hardly any sport past three days, so a longer look would find no listing.
export const GAME_AHEAD_MS = 8 * 24 * 3600 * 1000;
export const SERIES_DAYS = 7;
export const NEAR_MS = 15 * 60 * 1000;
export const SERIES_MOVE_MS = 3 * 3600 * 1000; // 0259: how far a series airing without episode data may move and stay itself
// F4 (0245) replaces 0237's six-hour window: see pairEvents().
export const EVALUATE_EVERY_MS = 15 * 60 * 1000;
export const MAX_MATCH = 120;
export const MAX_RULES = 100;
export const PREVIOUSLY_SHOWN = 1; // epgParser.PROGRAMME_FLAGS

export const db = () => { initSchema(); return getDb(); };
export const fold = (s: unknown): string => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

export const CLOSED = ['finished', 'cancelled', 'postponed'];
/** The official fixtures say the game will not be played as listed: cancelled or postponed (not finished). */
export const calledOff = (gameId: string | null): boolean => officialGames.isOff(officialGames.stateOf(gameId));
/** fixtureListings.notOf, of a game by its id, as the fixtures have it now. */
export function notOfGame(id: string, start: number, end: number): boolean {
    let g: officialGames.OfficialGame | null = null;
    try { g = officialGames.game(id); } catch (e) { return false; }
    return g !== null && notOf(g, start, end);
}
/** The official game a candidate is an airing of. */
export const gameIdOfAiring = (c: AiringCandidate): string | null => c.gameId || c.fixtureId || null;
/** 1043 (fix check): the official fixtures say the game is over, cancelled or postponed. */
export const gameClosed = (gameId: string): boolean => CLOSED.includes(officialGames.stateOf(gameId)!);
