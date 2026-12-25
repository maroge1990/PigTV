/**
 * Sport events (contract C-I; 0147 categories, 0148 events, 0150 kinds and merging by meaning).
 *
 * Sport is recognised per PROGRAMME, not per channel: about 100 channels carry
 * NFL only some of the time. A programme is sport when
 *   (a) one of its EPG categories matches the sport vocabulary, or
 *   (b) its title or a category names a followed keyword (the admin's list; a league
 *       keyword stands for all its spellings: "F1" = "Formula 1" = "Formula One"), or
 *   (c) its channel's category is marked sport (C-H, services/sportCategories.mts)
 *       and its title reads like a live event ("Live", "vs", " v ").
 *
 * 0150: each sport programme then has a KIND (services/sportsClassify.mts): event,
 * replay (of an identifiable game), show (magazines, highlights, news) or placeholder
 * (empty PPV slots, stale dated listings, 24/7 replay loops). Programmes of the same
 * kind and league at overlapping times that name the same game (the same teams, or the
 * same session and grand prix) are one item with several channels, titled by its
 * cleanest form and listing the raw titles as `aliases`. Channels are ordered best first: quality from
 * the name (UHD, HD, unknown, SD), then health ok (C-G), then the user's
 * favourite, then guide order.
 *
 * 0152: an event that names a game can then turn out a replay (sportsClassify.resolveLive:
 * the guide's XMLTV flags, the first airing within 36 h, a "Live" title, the league's live
 * hours), so a build also reads the 36 h before its minute.
 *
 * Only visible channels count (not hidden, not in a hidden category), once per
 * channel identity. The event list scans a window of epg_live across every
 * visible channel, so it is built once per (library_rev + EPG generations,
 * follow-list version, 5 minutes; 0153, a minute before) for the next 72 hours (0153: a whole
 * weekend; 24 before); each request then only
 * filters by its `hours`, marks `live` and orders channels for its user.
 *
 * R09: the build (0.3-1.1 s on 1,000 channels) runs on a worker thread, never on the event loop
 * that serves live HLS; a request is answered from the last result (stale-while-revalidate) and
 * only the very first one, with nothing cached, waits for a build. See "the cache and the
 * request" below.
 */
const { qualityLabel } = channelQuality;
import * as channelMeasurements from './channelMeasurements.mts';
import crypto from 'crypto';
import path from 'path';
import { Worker } from 'worker_threads';
import { monitorEventLoopDelay } from 'perf_hooks';
import { NUMBER_JOIN, VISIBLE_SQL, CHANNEL_KEY_SQL, unlistedProviders } from './channelNumbers.mts';
import * as channelHealth from './channelHealth.mts';
import * as epgMapping from './epgMapping.mts';
import * as sportCategories from './sportCategories.mts';
import { OVERRUN_MAX, overrunEnd } from './sportOverrun.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as officialGames from './officialGames.mts';
import * as sportDemand from './sportDemand.mts';
import * as channelQuality from './channelQuality.mts';
import * as homeBroadcast from './homeBroadcast.mts';
import * as sqlite from '../db/sqlite.mts';
import * as libraryRev from './libraryRev.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as eventChannels from './eventChannels.mts';
import * as epgLogoFallback from './epgLogoFallback.mts';
import * as logoCache from './logoCache.mts';
import * as sportCards from './sportCards.mts';
import * as gameJoin from './gameJoin.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as fixtureListings from './fixtureListings.mts';
import * as sportIndividual from './sportIndividual.mts';
import zlib from 'zlib';
import type { Db } from '../db/types.mts';
import type { Moves } from './officialGames.mts';
import type { FixturesByLeague, Kind, LeagueFixtures, MergedItem, Airing, Pair, Rule } from './sportsClassify.mts';
import type { ProgrammeRow } from './eventChannels.mts';

// ---- types -------------------------------------------------------------------

export type Quality = 'UHD' | 'FHD' | 'HD' | 'SD';
/** What the channel audit or a play measured (channelMeasurements). */
export interface Measured { label: string; fps?: number | null }
/** A visible channel as a build knows it; an event's `channels`. */
export interface EventChannel {
    key: string; order: number; tvgId?: string | null; sportChannel: boolean;
    sourceId: number; id: string; stableId: string | null; name: string; number: number | null; logo: string | null;
    quality: Quality | null;
    health?: string | null; measured?: Measured; nameKey?: string;
    region?: string | null; // homeBroadcast.mts: the country it may be a home broadcast of, when known; never sent
    foreignIn?: string; // its country, when it is in another language than that country's own (so no home broadcast)
}
/** One cached sport item (all kinds). */
export interface SportEvent {
    id: string; kind: Kind; kindRule: string; title: string; aliases: string[]; league: string; start: number; end: number;
    rule: Rule; match: string; channels: EventChannel[];
    /** Channel key -> [start, end] of that channel's own airing. */
    airingTimes: Record<string, [number, number]>;
    /** Only the guide's flag calls it live, and ESPN lists no game of its competition at all (sportsClassify). */
    unlisted?: boolean;
    /** #482: channels whose listing there names no team, only the broadcast ("Big Bash League"): no way to watch the match or record it, though it is on them. */
    general?: { key: string; sourceId: number; id: string; stableId: string | null }[];
    /** A one-day cricket match going on the next day, its reserve day (sportsClassify). */
    resumed?: boolean;
}
/** What a build makes; `rev`, `prep` and `overrun` are added on the serving thread. */
export interface Built {
    from: number; events: SportEvent[]; channelCount?: number; programmeCount?: number;
    off?: string; // the providers switched off when its channels were read (providersOff)
    named?: Map<SportEvent, string>; // #590: competitionOf
    rev?: number; prep?: Prep; overrun?: { minute: number; byDelay: Map<number, Map<SportEvent, number>> };
}
/** A channel of an event as C-I answers it. */
export interface ChannelOut {
    sourceId: number; id: string; stableId: string | null; name: string; number: number | null; logo: string | null;
    quality: Quality | null; nameKey?: string | undefined; measured?: Measured; start?: number; end?: number;
    region?: string | null; homeFor?: string | null; // the recording rules' own reading only (homeBroadcast.countsFor)
}
/** An event as C-I answers it. */
export interface EventOut {
    id: string; kind: Kind; title: string; aliases: string[]; league: string; start: number; end: number; live: boolean;
    channels: ChannelOut[]; rule?: Rule; match?: string; kindRule?: string;
    resumed?: boolean; // the recording rules' own reading only (SportEvent.resumed)
}
export type Decorate = (channels: EventChannel[]) => void;
export type UserId = number | string | null | undefined;
type FavTest = (ch: EventChannel) => boolean;

export interface TeamNames { league: string; full: RegExp; short: RegExp | null; phrases: string[] }
export interface FollowEntry { keyword: string; league: string | null; team: TeamNames | null; re: RegExp | null }
export interface Follow {
    list: FollowEntry[];
    rosters: Map<string, string[][]>;
    places: Map<string, Set<string>>;
    leagues: Set<string | null>;
    any: RegExp | null;
}
/** A team of a stored ESPN roster: the feed's JSON, checked where it is read. */
export interface RosterTeam {
    displayName?: string | null; shortDisplayName?: string | null; name?: string | null; location?: string | null;
    abbreviation?: string | null;
}
/** Why a programme is sport. */
export interface Verdict { rule: Rule; match: string; league: string; leagues?: undefined }
/** classify() found nothing, but these leagues' rosters fit: ESPN's fixtures decide. */
type CachedVerdict = Verdict | { leagues: string[]; rule?: undefined } | null;
export interface ClassifyInput { title: unknown; categories?: string[]; sportChannel?: boolean; channelName?: string }
interface EventAiring extends Airing {
    channel: EventChannel; order: number; verdict: Verdict; rule: Rule; generic: boolean; flags: number;
}

/** The main thread's ask of the build worker, and its answers (in parts). */
export interface WorkerRequest { id: number; from: number; follow: string[]; moves?: Moves | undefined }
type WireEvent = Omit<SportEvent, 'channels'> & { channels: Array<EventChannel | string> };
interface WorkerReply {
    id: number; channels?: EventChannel[]; events?: WireEvent[]; error?: string;
    done?: { from: number; channelCount: number; programmeCount: number; off: string; buildMs: number };
}
interface BuildResult { built: Built; buildMs: number }
interface Pending {
    resolve: (result: BuildResult) => void; reject: (err: Error) => void;
    channels: Map<string, EventChannel>; events: WireEvent[];
}
interface Job {
    key: string; gens: string; bucket: number; generation: number; off: string; promise: Promise<Built>;
    resolve: (built: Built | PromiseLike<Built>) => void; reject: (err: unknown) => void;
}

interface PrepEntry { ev: SportEvent; kind: number; head: string; tail: string; json?: undefined }
export interface Prep {
    entries: PrepEntry[]; byFav: Map<string, PrepEntry[]>; jsons: Map<EventChannel, string>;
    favTails: Map<string, Map<PrepEntry, string>>;
}
/** The serialised /events answer. */
export interface EventsAnswer { body: Buffer; etag: string; cached: boolean; gzip: () => Promise<Buffer> }
interface ResponseEntry { rev: number; minute: number; bytes: number; out: EventsAnswer }
export interface CategoryCount { category: string; programmes: number }

export interface EventsOptions {
    hours?: unknown; userId?: UserId; now?: number; withRule?: boolean; include?: string | undefined; reach?: boolean;
    decorateChannels?: Decorate; pastSlot?: boolean;
    /** Also games to come that ESPN does not list (offList): the recording rules' reading. */
    unlisted?: boolean;
    /** From the guide and the fixtures as they are now. */
    current?: boolean;
}
export interface ResponseOptions {
    hours?: unknown; userId?: UserId; now?: number; include?: string | undefined; decorateChannels?: Decorate;
    reach?: boolean; pastSlot?: boolean;
}
export interface LeagueEventsOptions {
    league: string; from: number; to: number; userId?: UserId; now?: number; decorateChannels?: Decorate; ended?: boolean;
}
export interface EndedEventsOptions { leagues?: Iterable<string> | null; userId?: UserId; now?: number; decorateChannels?: Decorate }
const { bestWithinName } = channelMeasurements;
const { getDb } = sqlite;
const { currentGuideVersion } = libraryRev;

const HOUR_MS = 60 * 60 * 1000;
// 0153: a build is kept for 5 minutes (it was rebuilt every minute; a 72 h build on a large guide
// takes about a second), and covers 72 h (a whole weekend) plus those 5 minutes, so a request
// late in the bucket still sees its full `hours`. `live` and the time filter are per request.
const BUILD_EVERY_MS = 5 * 60 * 1000;
// #272: a list more than two buckets old is not served while a rebuild runs: the timer must have skipped passes.
const STALE_SERVE_MS = 2 * BUILD_EVERY_MS;
// 0459 (Mark, 4 Nov): the build reads as far ahead as a provider's guide runs (about a week), so the Sport front page can
// show the channels of a followed game days away (the Cardinals, 4.5 days ahead, said "No TV listing found" though ten
// channels listed it). C-I's own answers stay within MAX_HOURS; only the front page asks for `reach`. On production's
// guide that is about 1.5x the rows of 72 h (97k against 63k: a guide thins out further ahead).
const REACH_HOURS = 8 * 24;
const WINDOW_MS = REACH_HOURS * HOUR_MS + BUILD_EVERY_MS;
// 0152: a build also reads the 36 h before its minute, so a later airing of a game can be
// told from its first (live) airing (sportsClassify.resolveLive). epg_live holds what the
// provider's feed carries, usually the previous day too; the sync trims nothing by time.
const LOOKBACK_MS = 36 * HOUR_MS;
const DEFAULT_HOURS = 6;
const MAX_HOURS = 72; // 0153 (was 24); the default stays 6 for older clients

// ---- matching ----------------------------------------------------------------

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Whole words, whatever the script: a keyword or term must not sit inside a longer word.
const wordRegExp = (alternation: string) => new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${alternation})(?=$|[^\\p{L}\\p{N}])`, 'iu');
const phrase = (term: string) => term.split(' ').map(escapeRegExp).join('[\\s\\-_/]*');

// (a) The sport vocabulary, matched against each EPG category as whole words
// (a trailing "s" allowed), case-insensitively. The contract's list and similar.
const VOCABULARY = [
    'sport', 'sporting event', 'football', 'american football', 'soccer', 'futsal', 'basketball', 'baseball', 'softball',
    'ice hockey', 'hockey', 'cricket', 'rugby', 'rugby league', 'rugby union', 'australian rules', 'aussie rules',
    'australian football', 'gaelic football', 'hurling', 'tennis', 'table tennis', 'squash', 'badminton', 'golf',
    'motor sport', 'motor racing', 'racing', 'formula 1', 'formula one', 'motogp', 'nascar', 'indycar', 'supercars',
    'speedway', 'boxing', 'mma', 'mixed martial arts', 'martial arts', 'martial sport', 'ufc', 'wrestling', 'cycling',
    'athletics', 'track and field', 'marathon', 'triathlon', 'swimming', 'diving', 'rowing', 'sailing', 'surfing',
    'water sport', 'winter sport', 'skiing', 'snowboarding', 'figure skating', 'equestrian', 'horse racing',
    'harness racing', 'greyhound', 'darts', 'snooker', 'billiards', 'bowls', 'netball', 'volleyball', 'handball',
    'lacrosse', 'polo', 'water polo', 'olympics', 'olympic games', 'paralympics', 'commonwealth games', 'world cup',
    'gymnastics', 'weightlifting', 'fencing', 'archery', 'nfl', 'nba', 'mlb', 'nhl', 'mls', 'afl', 'nrl', 'epl'
];
const VOCABULARY_RE = wordRegExp(`(?:${VOCABULARY.map(phrase).join('|')})s?`);

// Categories that say "sport" and nothing more, so never a league.
const GENERIC_CATEGORY_RE = /^(?:live\s+)?(?:sports?|sporting|sport(?:ing|s)?\s+events?|events?|special\s+events?|team\s+sports?|live)$/i;
// Programme genres that are never a league either.
const GENRE_CATEGORY_RE = /^(?:movies?|films?|series|drama|comedy|entertainment|documentar(?:y|ies)|factual|kids|children|family|music|lifestyle|reality|talk|talk\s+show|shopping|education(?:al)?|religio(?:n|us)|game\s+show|general|other|unknown|hd|uhd|4k|new|premiere|repeat|rerun)$/i;

// Common non-events, excluded unless a followed keyword matches.
const EXCLUDE_RE = wordRegExp('news|highlights?|previews?|replays?|classics?|magazines?');

// (c) A title that reads like a live event.
const LIVE_TITLE_RE = /(?:^|[^\p{L}\p{N}])(?:live|vs)(?=$|[^\p{L}\p{N}])|\sv\s/iu;

/**
 * A keyword that names a league ("F1", "Formula 1", "AFLW") follows that canonical league
 * in all its spellings (sportsClassify.LEAGUES), and only it: "AFL" does not follow
 * "Women's AFL". A team ("NFL: Arizona Cardinals", 0185) follows that team's games: its full
 * name anywhere, or one of its shorter names ("Cardinals", "Arizona") in a programme of its
 * league - the St. Louis Cardinals are MLB, so the short name alone would not do. Any other
 * keyword ("Chiefs") is matched as whole words.
 */
function compileFollow(keywords: readonly string[], rosters: ReadonlyMap<string, RosterTeam[]> = new Map()): Follow {
    const list = keywords.map<FollowEntry>(k => {
        const league = sportsClassify.canonicalLeague(k);
        if (league) return { keyword: k, league, team: null, re: null };
        const team = sportsClassify.teamFollow(k);
        if (team) return { keyword: k, league: null, team: teamNames(team), re: null };
        return { keyword: k, league: null, team: null, re: wordRegExp(phrase(k.toLowerCase())) };
    });
    const literal = [
        ...list.filter(k => k.re).map(k => phrase(k.keyword.toLowerCase())),
        ...list.filter(k => k.team).flatMap(k => k.team!.phrases)
    ];
    return {
        list,
        // #24: every stored roster, followed or not: a pairing two leagues share infers neither.
        rosters: new Map([...rosters].map(([league, teams]) => [league, teams.map(t => rosterAliases(t, league))])),
        // #222 (0447 Codex round 1, high): every team's place, which may not name it but still makes a pairing ambiguous
        // ("Toulouse v Lyon": Ligue 1's clubs, and Top 14's teams from the same towns).
        places: new Map([...rosters].map(([league, teams]) => [league, new Set((teams.map(t => sportsClassify.parseSide(String(t?.location || '')))
            .filter(Boolean) as Pair[number][]).map(rosterSideKey))])),
        leagues: new Set(list.filter(k => k.league).map(k => k.league)),
        any: literal.length ? wordRegExp(literal.join('|')) : null
    };
}

// Inferring a league needs stronger evidence than matching a known fixture. A city is shared
// across sports, and a subset match (Sydney inside Sydney FC) is not a team identity.
// #82 (FR-18), #524: the nicknames two sports share. A title of two that the same two sports share names no league, whether
// or not the other sport's roster is stored ("Panthers v Broncos": NRL or NFL). With one of them, the other side tells.
const SHARED_NICKNAMES = [
    ['panthers', 'broncos', 'cowboys', 'titans', 'raiders', 'dolphins', 'eagles', 'bears'], // NFL and NRL
    ['lions', 'eagles', 'giants', 'saints'], // NFL and AFL
    ['cardinals', 'giants'], // NFL and MLB
    ['panthers', 'jets'], // NFL and NHL
    ['panthers', 'sharks'], // NRL and NHL
    ['tigers', 'giants'], // AFL and MLB
    ['bulldogs', 'eagles', 'tigers'] // AFL and NRL
].map(names => new Set(names));
const sharedPairing = (pair: Pair): boolean => SHARED_NICKNAMES.some(names => pair.every(side => side.tokens.length === 1 && names.has(side.tokens[0]!)));
// #24: a title that names a competition says which one it is, even one PigTV does not know.
const OTHER_COMPETITION_RE = /\b(?:eredivisie|la ?liga|serie a|bundesliga|ligue 1|mls|a-?league|scottish premiership|carabao cup|league cup|copa|constellation cup)\b/i;
// #24, #154: a round number with two bare codes ("Round 21 CAR v BRI": AFL's Carlton v Brisbane) is too weak to infer a
// league from abbreviations another code may share; named teams in a round are inferred as usual. #155: every round
// marker parseSide drops (round 21, rd 21, rd21, r21), and a code is bare whatever punctuation follows it.
const ROUND_RE = /\b(?:round|rd)\s*\d{1,2}\b|\br\d{1,2}\b/i;
// #222 (0447 Codex round 1): a programme the guide files under another code is never a club football league's by roster.
const OTHER_CODE_RE = /\b(?:rugby|aussie rules|australian (?:rules )?football|afl|nrl|cricket|basketball|baseball|hockey|american football|nfl|netball)\b/i;
// #592: another sport on a channel named for cricket (Astro Cricket shows basketball's East Asia Super League, "EASL: ...")
const NOT_CRICKET_RE = /\b(?:easl|basketball|rugby|football|soccer|hockey|netball|baseball|kabaddi|badminton|volleyball|tennis)\b/i;
// #377: Sky and Sky NZ title a Premier League game "Live PL: Arsenal v Bournemouth". Weak evidence ("PL" is Poland's prefix
// and other sports' too, and "PL: Goal Rush: ..." is a whip-around), so it only picks between rosters two clubs fit.
const PL_PREFIX_RE = /^\s*(?:live\s+)?pl\s*:/i;
// #377 (1041): Sky Sports Football titles a Championship game "EFL 26/27: Lincoln City v Norwich". "EFL" is League One's, League
// Two's and the League Cup's too, so it only picks the Championship between rosters two clubs fit; and the channel repeats
// earlier seasons' games under their own season ("EFL 12/13: Bradford v Arsenal"), so only this season's is a game.
// 1.6.1 (#377, A9): a fullwidth slash ("25／26") is a slash, here and in SEASON_RE
const EFL_PREFIX_RE = /^\s*(?:live\s+)?efl\s+(\d{2})\s*[/／]\s*(\d{2})\s*:/i;
const PAST_SEASON = Symbol('past season');
const REPLAY_CATEGORY_RE = /\b(?:replays?|classics?|repeats?|highlights?|rerun)\b/i;
// Codex 1041 round 1 (high): a youth or reserve side named by the channel or a category ("Norwich City U21", "Reserves")
const SQUAD_TEXT_RE = /\b(?:u-?\s?\d{2}s?|under[\s-]?\d{2}s?|reserves?|youth|academy)\b/i;
// The league a title's competition prefix names, PAST_SEASON for an earlier season's, or null for no prefix
function prefixLeague(text: string, now: number): string | typeof PAST_SEASON | null {
    if (PL_PREFIX_RE.test(text)) return 'EPL';
    const efl = EFL_PREFIX_RE.exec(text);
    if (!efl) return null;
    const d = new Date(now);
    const thisSeason = d.getUTCFullYear() - (d.getUTCMonth() < 6 ? 1 : 0);
    return Number(efl[1]) === thisSeason % 100 && Number(efl[2]) === (thisSeason + 1) % 100 ? 'Championship' : PAST_SEASON;
}
const WOMEN_RE = /\b(?:wom[ae]n|ladies|wsl)/i;
const RESERVES_RE = /\bpremier league (?:2|two|cup)\b/i;
const WHIP_AROUND_RE = /\b(?:goal\s*rush|multi-?\s*view)\b/i;
// An archive game's season: two years in a row ("17/18", "2017-18", "[17–18]", "[1718]") before this season. Not the current
// season, and not a two-digit pair that reads as a day and month ("11/12", "12/13"): a live listing writes those (Codex).
const SEASON_RE = /(?<!\d)(\d{2})?(\d{2})\s*[/／\p{Pd}]\s*(?:\d{2})?(\d{2})(?!\d)|[[(](\d{2})(\d{2})[\])]/gu;
// 1.6.1 (#377, A9): `now` is the build's (classify's caller's), not the system clock
function archiveSeason(text: string, now: number): boolean {
    const d = new Date(now);
    const thisSeason = d.getUTCFullYear() - (d.getUTCMonth() < 6 ? 1 : 0); // a season starts mid-year
    return [...text.matchAll(SEASON_RE)].some(m => {
        const [first, second] = m[2] !== undefined ? [m[2], m[3]] : [m[4], m[5]];
        if ((Number(first) + 1) % 100 !== Number(second)) return false;
        const century = m[1] !== undefined ? Number(m[1]) * 100 : null;
        const [a, b] = [Number(first), Number(second)];
        const dayMonth = (day: number, month: number) => day >= 1 && day <= 31 && month >= 1 && month <= 12;
        if (century === null && m[2] !== undefined && (dayMonth(a, b) || dayMonth(b, a))) return false; // a date, either way round
        const start = century !== null ? century + Number(first) : (Number(first) > thisSeason % 100 ? 1900 : 2000) + Number(first);
        return start < thisSeason;
    });
}
// What classify reads from a channel's name, for the verdict cache: two channels that differ here never share a verdict.
// Codex 1041 round 2 (high): and the competition the channel's name is (classify reads it), so channels of two never share one
const channelTraitsMemo = new Map<string, string>();
const channelTraits = (name: unknown) => {
    const key = String(name || '');
    let traits = channelTraitsMemo.get(key);
    if (traits === undefined) {
        traits = [/\bcricket\b/i, WOMEN_RE, RESERVES_RE, OTHER_CODE_RE, SQUAD_TEXT_RE].map(re => (re.test(key) ? 1 : 0)).join('')
            + (sportsClassify.detectLeague(key) || '');
        if (channelTraitsMemo.size > 5000) channelTraitsMemo.clear();
        channelTraitsMemo.set(key, traits);
    }
    return traits;
};
const bareCode: (side: Pair[number]) => boolean = side => side.abbr || /^[A-Z]{2,4}$/.test(String(side.name).replace(/[^\p{L}\p{N}]+$/u, ''));
const rosterSideKey: (side: Pair[number]) => string = side => side.tokens.filter(t => t !== 'de').sort().join(' ');
// #222: a football club competition, whose clubs ESPN names by their place alone (Lille, Celtic, Bodø/Glimt). Never a
// national-team one: "Australia v England" may be any code.
function clubFootball(league: string | undefined): boolean {
    const espnPath = sportsFixtures.ESPN_LEAGUE_PATHS[league!];
    const national = [...sportsFixtures.INTERNATIONAL_PATHS.men, ...sportsFixtures.INTERNATIONAL_PATHS.women];
    return typeof espnPath === 'string' && espnPath.startsWith('soccer/') && !national.includes(espnPath);
}
function rosterAliases(team: RosterTeam | null | undefined, league: string): string[] {
    const location = sportsClassify.normText(team?.location);
    // #222: a football club named only by its place is known by it; elsewhere the place is left out (Sydney Swans,
    // the Melbourne Demons: "Sydney v Melbourne" names no one team).
    const placeIsName = clubFootball(league) && sportsClassify.normText(team?.name) === location;
    const names: RosterTeam = {};
    for (const field of ['displayName', 'shortDisplayName', 'name', 'abbreviation'] as const) {
        const value = team?.[field];
        if (typeof value === 'string' && (placeIsName || sportsClassify.normText(value) !== location)) names[field] = value;
    }
    return ((sportsFixtures.teamAliasSides as (team: RosterTeam) => Pair[number][] | null)(names) || []).map(rosterSideKey);
}

/**
 * A followed team's names as patterns: { league, full (its whole name), short (its nickname,
 * and its place when no other team of the league shares it), phrases }. The shorter names come
 * from the league's cached roster; without one, only the name as written is known.
 */
function teamNames({ league, team }: { league: string; team: string }): TeamNames {
    const fold = (s: unknown) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const wanted = fold(team);
    let roster: RosterTeam[] = [];
    try { roster = sportsFixtures.teamsOf(league); } catch (e) { /* no roster yet */ }
    const entry = roster.find(t => fold(t.displayName) === wanted);
    const short = new Set<string>();
    if (entry) {
        for (const name of [entry.name, entry.shortDisplayName]) if (fold(name) && fold(name) !== wanted) short.add(fold(name));
        const place = fold(entry.location);
        if (place && place !== wanted && roster.filter(t => fold(t.location) === place).length === 1) short.add(place);
    }
    const fullPhrase = phrase(wanted);
    const shortPhrases = [...short].filter(n => n.length >= 3).map(phrase);
    return {
        league,
        full: wordRegExp(fullPhrase),
        short: shortPhrases.length ? wordRegExp(shortPhrases.join('|')) : null,
        phrases: [fullPhrase, ...shortPhrases]
    };
}

/** Does a followed team play in this programme? */
function teamFollowed(team: TeamNames, texts: string[], leagues: string[]): boolean {
    if (texts.some(t => team.full.test(t))) return true;
    return Boolean(team.short) && leagues.includes(team.league) && texts.some(t => team.short!.test(t));
}

/** The first followed keyword (in list order) in the title or a category, or null. */
function followedKeyword(follow: Follow, title: string, categories: string[], leagues: string[]): FollowEntry | null {
    if (!follow.list.length) return null;
    const texts = [title, ...categories].filter(Boolean);
    const literalHit = follow.any && texts.some(t => follow.any!.test(t));
    if (!literalHit && !leagues.some(l => follow.leagues.has(l))) return null;
    for (const k of follow.list) {
        if (k.league ? leagues.includes(k.league) : k.team ? teamFollowed(k.team, texts, leagues) : texts.some(t => k.re!.test(t))) return k;
    }
    return null;
}

/** The most specific EPG category: the non-generic one with the most words, the later on a tie; else "Sport". */
function leagueFromCategories(categories: string[]): string {
    let best: string | null = null;
    let bestWords = 0;
    for (const c of categories) {
        const text = String(c).trim();
        if (!text || GENERIC_CATEGORY_RE.test(text) || GENRE_CATEGORY_RE.test(text) || EXCLUDE_RE.test(text)) continue;
        const words = text.split(/\s+/).length;
        if (words >= bestWords) { best = text; bestWords = words; }
    }
    return best || 'Sport';
}

/**
 * Is this programme sport, and by which rule?
 *   -> null | { rule: 'keyword'|'category'|'sportChannel', match, league }
 * `follow` is compileFollow()'s result for the leagues accounts follow (getFollow: catalogue leagues, every one a
 * canonical league); `sportChannel` is C-H's mark on the programme's channel. A followed league's programme is one whose
 * title or a category names it, or (a stored roster) whose two teams are its; its league is the canonical league the
 * title (else a category) names. #291: since following became per account (D-42) no team or free keyword reaches here;
 * those stay compileFollow's and followedKeyword's for the sport recording rules (ruleCandidates.sportCandidates).
 * Whether it is an event, a replay, a show or a placeholder is sportsClassify.classifyKind's question (0150; before,
 * news/highlights/preview/replay/classic/magazine were dropped here).
 */
function classify({ title, categories = [], sportChannel = false, channelName = '' }: ClassifyInput, follow: Follow, reading: { leagues?: string[] } = {}, now = Date.now()): Verdict | null {
    const text = String(title || '');
    const titleLeague = sportsClassify.detectLeague(text)
        || (/\bcricket\b/i.test(channelName) && ![text, ...categories].some(c => NOT_CRICKET_RE.test(String(c))) && sportsClassify.parseMatchup(text) ? (/\bwomen\b/i.test(text) ? "Women's Cricket" : 'Cricket') : null);
    const leagues = [titleLeague, ...categories.map(c => sportsClassify.detectLeague(c))].filter(Boolean) as string[];
    // A stored roster recognises team-only titles; two different teams of a followed league
    // must resolve uniquely by a full name, nickname or stored abbreviation, across all followed
    // rosters. Location-only or subset matches cannot infer a league. No roster, no new rule.
    // #24: and only where the title names no competition itself (another one than the league's),
    // checked against every stored roster, followed or not; the one league it infers must be followed.
    if (!titleLeague && !OTHER_COMPETITION_RE.test(text) && follow.rosters?.size) {
        const pair = sportsClassify.parseMatchup(text);
        if (pair && !sharedPairing(pair) && !(ROUND_RE.test(text) && pair.every(bareCode))) {
            const matches: string[] = [];
            const possible = new Set<string>();
            const keys = pair.map(rosterSideKey);
            for (const [league, teams] of follow.rosters) {
                const hit: (key: string) => number[] = key => teams.map((aliases, i) => aliases.includes(key) ? i : -1).filter(i => i >= 0);
                const first = hit(keys[0]!);
                const second = hit(keys[1]!);
                if (first.length === 1 && second.length === 1 && first[0] !== second[0]) matches.push(league);
                // #222: a league whose teams' names or places both sides could be is a reading too.
                const places = follow.places?.get(league) || new Set<string>();
                if (keys.every((k, i) => (i ? second : first).length || places.has(k))) possible.add(league);
            }
            // 0449 (0448 Codex round 2, high): the title and the slot's name too ("Rugby: Toulouse v Lyon", "Rugby 4: ...").
            const otherCode = clubFootball(matches[0]) && [text, channelName, ...categories].some(c => OTHER_CODE_RE.test(String(c)));
            const prefix = prefixLeague(text, now);
            const prefixed = prefix !== null;
            // Codex fix checks: a prefixed title that is not a senior first-team game of this season is read by neither roster path
            // not a senior first-team game: by the title's words, or the channel's or a category's (1041: youth and reserves too)
            const notSenior = WHIP_AROUND_RE.test(text) || archiveSeason(text, now) || pair.some(side => side.squad)
                || [text, channelName, ...categories].some(c => [WOMEN_RE, RESERVES_RE, SQUAD_TEXT_RE].some(re => re.test(String(c))));
            const notTheGame = prefixed && (prefix === PAST_SEASON || notSenior);
            // Codex 1041 round 1 (medium): another competition the channel names ("EFL Cup 1") outweighs the prefix too
            const named = prefixed && !notTheGame && /^[^:]*:[^:]*$/.test(text) && matches.includes(prefix as string)
                && ![text, channelName, ...categories].some(c => OTHER_CODE_RE.test(String(c)))
                && ![channelName, ...categories].some(c => ![null, prefix as string].includes(sportsClassify.detectLeague(String(c || ''))));
            if (named && follow.leagues.has(prefix as string)) leagues.unshift(prefix as string);
            // Codex 1041 round 2 (medium, at the base too): nor where the channel names another competition ("EFL Cup 1")
            else if (!notTheGame && matches.length === 1 && possible.size === 1 && !otherCode && follow.leagues.has(matches[0]!)
                && [null, matches[0]!].includes(sportsClassify.detectLeague(String(channelName || '')))) leagues.unshift(matches[0]!);
            // #377 (1041): the FA Cup's roster holds every Championship and Premier League club, so a plain "Norwich City @ Lincoln
            // City FC" (a club's own channel) fits two rosters and names neither. Which it is, is ESPN's to say: these are the
            // followed club football leagues between which eventsFromProgrammes lets an ESPN fixture at the airing's time choose.
            else if (matches.length > 1 && possible.size === matches.length && matches.every(l => clubFootball(l) && follow.leagues.has(l))
                && !prefixed && !notSenior && ![text, channelName, ...categories].some(c => OTHER_CODE_RE.test(String(c)))
                && ![channelName, ...categories].some(c => sportsClassify.detectLeague(String(c || '')) && !matches.includes(sportsClassify.detectLeague(String(c || ''))!))) {
                reading.leagues = matches;
            }
        }
    }
    // The first followed league (in list order) the title, a category or the rosters name
    const keyword = follow.list.find(k => k.league && leagues.includes(k.league));
    if (keyword) return { rule: 'keyword', match: keyword.keyword, league: leagues[0]! };
    const category = categories.find(c => VOCABULARY_RE.test(String(c).replace(/[\-_/]+/g, ' ')));
    if (category) return { rule: 'category', match: category, league: leagueFromCategories(categories) };
    if (sportChannel && LIVE_TITLE_RE.test(text)) {
        return { rule: 'sportChannel', match: 'Sport category + live title', league: leagueFromCategories(categories) };
    }
    return null;
}

/**
 * #377 (1041): classify() found nothing, but the title's two clubs fit several followed club football rosters (reading.leagues).
 * The one league among them with an ESPN fixture of those two clubs that this airing covers from its start (live, not a
 * replay: from 90 minutes before kick-off, the dashboard's own join window, to a quarter of an hour after it) is the airing's verdict; none, or more than one, is null.
 */
function fixtureLeague(leagues: string[], teams: Pair | null, start: number, end: number, fixturesByLeague: FixturesByLeague | undefined): Verdict | null {
    if (!leagues?.length || !teams || !fixturesByLeague) return null;
    const found = leagues.filter(league => sportsClassify.fixtureAt(fixturesByLeague.get(league), teams, start, end));
    return found.length === 1 ? { rule: 'keyword', match: found[0]!, league: found[0]! } : null;
}

// ---- normalisation -----------------------------------------------------------

const QUALITY_WORDS = /(?:^|\s)(?:live|hd|uhd|fhd|4k|hdr)(?=\s|$)/g;
const TAG_IN_BRACKETS = /\((?:\s*(?:live|hd|uhd|fhd|4k|hdr|sd|r|rpt|repeat|new|cc)\s*)\)/gi;

function squash(s: unknown): string {
    return String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The title an event is grouped by: lower case; "live"/"(live)", channel tags
 * ([...], a bracketed quality/repeat tag, the channel's own name at either
 * end), HD/UHD/4K markers and punctuation removed; "vs" written "v";
 * whitespace collapsed.
 */
function normaliseTitle(title: unknown, channelName = ''): string {
    let t = String(title || '').toLowerCase()
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(TAG_IN_BRACKETS, ' ');
    t = squash(t).replace(/(?:^|\s)vs(?=\s|$)/g, ' v ');
    t = ` ${t} `.replace(QUALITY_WORDS, ' ').replace(QUALITY_WORDS, ' ').replace(/\s+/g, ' ').trim();
    const name = ` ${squash(channelName)} `.replace(QUALITY_WORDS, ' ').replace(/\s+/g, ' ').trim();
    if (name && t !== name) {
        if (t.startsWith(`${name} `)) t = t.slice(name.length + 1);
        if (t.endsWith(` ${name}`)) t = t.slice(0, -name.length - 1);
    }
    return t;
}

// #348: 'blank' (a blank or placeholder picture in the last 6 h, applyHealth's sport-only value) ranks with flaky.
const healthRank = (h: string | null | undefined) => (h === 'ok' ? 0 : h === 'flaky' || h === 'blank' ? 2 : 1);
/** An event's channels, best first, with its home broadcasts before the rest (D-101): after bestWithinName, which moves copies of one name about. Not for the rules,
 * which book as if there were none and then move the booking (recordingHome.mts). */
const homeFirst = (ev: SportEvent, channels: EventChannel[], forRules = false): EventChannel[] => (forRules ? channels
    : homeBroadcast.homeFirst(ev.league, [ev.title, ...(ev.aliases || [])], channels, ch => ({ start: ev.start, end: ev.end, ...ownTimes(ev, ch) })));
const rankQuality = (ch: EventChannel): number => homeBroadcast.pictureRank(ch); // (read when called: the modules import each other)

// ---- the follow list -----------------------------------------------------------

let followCache: string[] | null = null; // [keyword]
let followVersion = 0;

/**
 * D-42 (#195): what decides which guide programmes are sport is the leagues any account follows (sportPagePrefs), not
 * an admin keyword list. Returns those leagues, sorted.
 */
function getFollow() {
    if (!followCache) {
        let leagues: string[] = [];
        try { leagues = [...sportPagePrefs.allLeagues()].sort(); } catch { leagues = []; }
        followCache = leagues;
    }
    return followCache;
}

/** An account's follows changed (sportPagePrefs): rebuild what counts as sport. */
function followsChanged() {
    followCache = null;
    followVersion++;
    scheduleRebuild();
}

// ---- building the events --------------------------------------------------------

/** Visible live channels, once per identity, in guide order, with what ordering needs. */
function visibleChannels(db: Db, { regions = false } = {}): EventChannel[] {
    const rows = db.prepare<[], {
        item_id: string; source_id: number; name: string; stream_icon: string | null; category_id: string | null;
        data: string | null; stable_id: string | null; tvg_id: string | null; channel_key: string; channel_number: number | null;
    }>(`
        SELECT p.item_id, p.source_id, p.name, p.stream_icon, p.category_id, p.data, p.stable_id, p.tvg_id,
               ${CHANNEL_KEY_SQL} AS channel_key, n.number AS channel_number
        FROM playlist_items p
        ${NUMBER_JOIN}
        WHERE ${VISIBLE_SQL}
        ORDER BY COALESCE(p.sort_order, 999999999) ASC, p.name ASC, p.id ASC
    `).all();
    const groupName = new Map(!regions ? [] : db.prepare<[], { source_id: number; category_id: string; name: string }>("SELECT source_id, category_id, name FROM categories WHERE type = 'live'").all()
        .map(c => [`${c.source_id}:${c.category_id}`, c.name] as const));
    const groups = new Map<EventChannel, (string | undefined)[]>();
    const byKey = new Map<string, EventChannel>();
    for (const r of rows) {
        const key = `${r.source_id}:${r.channel_key}`;
        const sport = sportCategories.isSport(r.source_id, r.category_id!);
        const seen = byKey.get(key), group = groupName.get(`${r.source_id}:${r.category_id}`);
        if (seen) { seen.sportChannel = seen.sportChannel || sport; groups.get(seen)!.push(group); continue; } // cross-listed
        const tvgId = epgMapping.rowTvgId(r.source_id, r);
        const channel: EventChannel = {
            key,
            order: byKey.size,
            tvgId,
            sportChannel: sport,
            // the response fields (C-I)
            sourceId: r.source_id,
            id: r.item_id,
            stableId: r.stable_id || null,
            name: r.name,
            number: r.channel_number ?? null,
            logo: r.stream_icon || null,
            quality: qualityLabel(r.name) as Quality | null
        };
        byKey.set(key, channel);
        groups.set(channel, [group]);
    }
    if (regions) for (const [ch, of] of groups) {
        ch.region = homeBroadcast.regionFrom(ch.name, ch.tvgId, of);
        if (ch.region && homeBroadcast.otherLanguage(ch.name, ch.tvgId)) { ch.foreignIn = ch.region; ch.region = null; }
    }
    return [...byKey.values()];
}

function programmesFor(db: Db, tvgIds: string[], from: number, to: number): ProgrammeRow[] {
    const out: ProgrammeRow[] = [];
    for (let i = 0; i < tvgIds.length; i += 500) {
        const chunk = tvgIds.slice(i, i + 500);
        out.push(...db.prepare<unknown[], ProgrammeRow>(`
            SELECT channel_id, title, start_time, end_time, categories, flags
            FROM epg_live
            WHERE channel_id IN (${chunk.map(() => '?').join(',')})
              AND start_time >= ? AND start_time < ?
        `).all(...chunk, from - LOOKBACK_MS, to));
    }
    return out;
}

const RULE_RANK: Record<Rule, number> = { keyword: 0, category: 1, sportChannel: 2 };

/**
 * Every sport event in [from, from + 72 h): the cached part of a request. Synchronous and
 * heavy: it runs on the build worker (sportsEventsWorker.mts), not on the serving loop, unless
 * the worker is unavailable. `follow` is the keyword list (the worker has no follow cache of
 * its own to trust); `decorateChannels`, if given, is applied here (the worker has none).
 */
function buildEvents({ from, follow: keywords, decorateChannels, moves } = {} as { from: number; follow?: string[]; decorateChannels?: Decorate; moves?: Moves | undefined }) {
    const db: Db = getDb();
    const wanted = keywords || getFollow();
    // #24: every stored roster (ambiguity is judged across all of them), plus the followed leagues' own.
    let stored: string[] = [];
    try { stored = db.prepare<[], { league: string }>('SELECT league FROM sport_fixture_teams').all().map(r => r.league); } catch (e) { /* no table yet */ }
    const rosterLeagues = new Set([...wanted.map(sportsClassify.canonicalLeague).filter(Boolean) as string[], ...stored]);
    const rosters = new Map([...rosterLeagues].map(league => [league, sportsFixtures.teamsOf(league, db)]));
    const follow = compileFollow(wanted, rosters);
    // One read: which providers are off, and the channels that leaves.
    const { off, channels } = db.transaction(() => ({ off: providersOff(), channels: visibleChannels(db, { regions: true }) }))();
    if (decorateChannels) decorateChannels(channels);
    channelHealth.applyHealth(channels, Date.now(), { blank: true }); // #348: 'blank' only orders; C-I never sends health
    // #265 step 2 (D-65): the measured quality, where the audit or a play has measured the channel.
    channelMeasurements.applyMeasured(channels, db);

    const tvgIds = [...new Set(channels.map(ch => ch.tvgId).filter(Boolean) as string[])];
    const progs = programmesFor(db, tvgIds, from, from + WINDOW_MS);
    // R9: an event slot whose name announces a game its guide does not show (eventChannels.mts).
    progs.push(...eventChannels.syntheticProgrammes(channels, progs, from - LOOKBACK_MS, from + WINDOW_MS, from));
    // 0161: ESPN's real kickoff/session times, for whichever leagues currently matter
    // (sportsFixtures.neededLeagues() - the follow list, or a marked sport category's own name;
    // never a scan of this build's own programmes, so this stays cheap even before any of them
    // are classified). Read here, in the DB-touching build, and handed down as plain data - so
    // eventsFromProgrammes below stays the pure part of a build its own comment promises: no
    // caller of it (a test, sportsClassify's own tests) is silently made to open a database.
    const fixturesByLeague = sportsFixtures.snapshot(sportsFixtures.neededLeagues(db), moves);
    // Items that ended before this minute were only read to find first airings, except a game's airings that ended within
    // OVERRUN_MAX (#191): kept for the sport surfaces' overrun rule (leagueEvents `ended`), never in C-I's answer.
    const events = eventsFromProgrammes(channels, progs, follow, fixturesByLeague, from)
        .filter(ev => ev.end > from || (ev.kind === 'event' && ev.end > from - OVERRUN_MAX));
    return { from, off, events, channelCount: channels.length, programmeCount: progs.length };
}

/**
 * The pure part of a build: every sport item (all kinds) from the visible channels
 * ({ key, order, tvgId, sportChannel, name, ... }) and their programmes (epg_live rows:
 * channel_id, title, start_time, end_time, categories as JSON, flags (0152)). `follow` is
 * compileFollow()'s result, or the keyword list. `fixturesByLeague` (0161) is
 * services/sportsFixtures.mts's snapshot, or undefined - plain data in, plain data out; this
 * function itself never touches the database or the network.
 */
function eventsFromProgrammes(channels: EventChannel[], progs: ProgrammeRow[], follow: Follow | string[], fixturesByLeague?: FixturesByLeague, now = Date.now()): SportEvent[] {
    if (Array.isArray(follow)) follow = compileFollow(follow);
    const byTvg = new Map<string, EventChannel[]>();
    const byKey = new Map(channels.map(ch => [ch.key, ch]));
    for (const ch of channels) {
        if (!ch.tvgId) continue;
        if (!byTvg.has(ch.tvgId)) byTvg.set(ch.tvgId, []);
        byTvg.get(ch.tvgId)!.push(ch);
    }

    // Titles and category sets repeat across channels and days: classify each once.
    // Loop detection needs each channel's whole window, so it runs once per build.
    const looped = sportsClassify.loopedProgrammes(progs);
    const verdicts = new Map<string, CachedVerdict>();
    const parsedTitles = new Map<string, ReturnType<typeof sportsClassify.parseTitle>>();
    const channelTokens = new Map<string, Set<string>>();
    const airings: EventAiring[] = [];
    for (const p of progs) {
        if (!(p.end_time > p.start_time) || !p.title?.trim()) continue; // #638: without a title it names no game
        let categories: string[] = [];
        if (p.categories) { try { categories = JSON.parse(p.categories) || []; } catch { categories = []; } }
        // S4 (0247): a row made from a slot's name belongs to that slot only; guide rows to every channel of the id.
        const owners = p.channel_key ? (byKey.has(p.channel_key) ? [byKey.get(p.channel_key)!] : []) : (byTvg.get(p.channel_id) || []);
        for (const ch of owners) {
            const vkey = `${p.title}\u0001${p.categories || ''}\u0001${ch.sportChannel ? 1 : 0}\u0001${channelTraits(ch.name)}`;
            let verdict = verdicts.get(vkey);
            if (verdict === undefined) {
                const reading: { leagues?: string[] } = {};
                verdict = classify({ title: p.title, categories, sportChannel: ch.sportChannel, channelName: ch.name }, follow, reading, now);
                if (!verdict && reading.leagues) verdict = { leagues: reading.leagues };
                verdicts.set(vkey, verdict);
            }
            let parsed = parsedTitles.get(p.title);
            if (verdict?.leagues) { // per airing: the ESPN fixture at this time decides (not cached by title)
                // Codex 1041 round 1 (high): never an airing the guide marks as shown before, or a replay or highlights
                const marked = (p.flags! & sportsClassify.FLAGS.PREVIOUSLY_SHOWN)
                    || [p.title, ...categories].some(c => sportsClassify.replayOrHighlights(sportsClassify.normText(String(c || ''))) || REPLAY_CATEGORY_RE.test(String(c || '')));
                if (!parsed) { parsed = sportsClassify.parseTitle(p.title); parsedTitles.set(p.title, parsed); }
                verdict = marked ? null : fixtureLeague(verdict.leagues, parsed.teams, p.start_time, p.end_time, fixturesByLeague);
            }
            if (!verdict) continue;
            if (!parsed) { parsed = sportsClassify.parseTitle(p.title); parsedTitles.set(p.title, parsed); }
            let chTokens = channelTokens.get(ch.key);
            if (!chTokens) { chTokens = sportsClassify.channelTokens(ch.name); channelTokens.set(ch.key, chTokens); }
            const kind = sportsClassify.classifyKind({
                title: p.title, start: p.start_time, categories, rule: verdict.rule, loop: looped.has(p), parsed, chTokens
            });
            airings.push({
                title: p.title, start: p.start_time, end: p.end_time, channel: ch, order: ch.order, verdict,
                rule: verdict.rule, parsed, kind: kind.kind, why: kind.why, generic: !!kind.generic, flags: p.flags! | 0,
                // merged within one canonical league: the one the title names, else the recognised one
                league: sportsClassify.detectLeague(p.title) || verdict.league
            });
        }
    }

    // 0152: live or replay, across each game's airings (flags, first airing, hours; 0161: ESPN first).
    sportsClassify.resolveLive(airings, fixturesByLeague);

    const keywordOrder = new Map(follow.list.map((k, i) => [k.keyword, i]));
    const items = sportsClassify.mergeAirings(airings, a => normaliseTitle(a.title, a.channel.name) || a.title.toLowerCase());
    return items.map(item => finishEvent(item, keywordOrder));
}

function finishEvent(item: MergedItem<EventAiring>, keywordOrder: Map<string, number>): SportEvent {
    const first = item.airings[0]!;
    // The rule: the strongest among its programmes (keyword, then category, then sport channel).
    let best = first.verdict;
    for (const a of item.airings) {
        const v = a.verdict;
        if (RULE_RANK[v.rule] < RULE_RANK[best.rule]
            || (v.rule === 'keyword' && best.rule === 'keyword' && keywordOrder.get(v.match)! < keywordOrder.get(best.match)!)) best = v;
    }
    let league = best.league;
    if (best.rule !== 'keyword' && league === 'Sport') {
        league = item.airings.map(a => a.verdict.league).find(l => l !== 'Sport') || 'Sport';
    }
    const channels: EventChannel[] = [];
    const seen = new Set<string>();
    // #20: when each channel's own airing of it runs (several back-to-back blocks on one channel are one span).
    const airingTimes: Record<string, [number, number]> = {};
    const naming = item.type === 'matchup' ? item.airings.filter(a => !a.generic || a.parsed.teams) : item.airings;
    const named = new Set(naming.map(a => a.channel.key)), general = new Map<string, NonNullable<SportEvent['general']>[number]>();
    for (const a of item.airings) {
        const t = airingTimes[a.channel.key];
        airingTimes[a.channel.key] = t ? [Math.min(t[0], a.start), Math.max(t[1], a.end)] : [a.start, a.end];
        if (seen.has(a.channel.key)) continue;
        seen.add(a.channel.key);
        if (!named.has(a.channel.key)) general.set(a.channel.key, { key: a.channel.key, sourceId: a.channel.sourceId, id: a.channel.id, stableId: a.channel.stableId });
        else channels.push(a.channel);
    }
    return {
        id: crypto.createHash('sha1').update(`${item.key}\u0000${item.start}`).digest('hex').slice(0, 16),
        kind: item.kind,
        kindRule: `${item.kind}: ${item.why}`,
        title: item.title,
        aliases: item.aliases,
        league,
        start: item.start,
        end: item.end,
        rule: best.rule,
        match: best.match,
        channels,
        airingTimes,
        ...(general.size ? { general: [...general.values()] } : {}),
        ...(naming.every(a => a.unlisted) ? { unlisted: true } : {}),
        ...(item.airings.some(a => a.resumed) ? { resumed: true } : {})
    };
}

// ---- the cache and the request (0159: stale-while-revalidate; R09: off the event loop) ---------
//
// buildEvents() is measured at ~0.3-1.1 s on 1,000 channels (module comment above),
// synchronous - and the event loop it would block also serves live HLS segments, so
// a build on it is a playback stall. Two steps took it off:
//   0159  requests are always served the last built result; a rebuild for a new key is
//         triggered by scheduleRebuild() - after an EPG sync, when the follow list changes,
//         and from a timer aligned to the 5-minute bucket (below) - so the fresh result is
//         normally already in `cache` by the time a request asks for it.
//   R09   setImmediate did not help: it still ran on the same loop. The build now runs on a
//         long-lived worker thread (sportsEventsWorker.mts) with its own read-only database
//         connection, so the serving loop only pays for receiving the result (a structured
//         clone) and decorating its channels, in slices (below).
// Once any result is cached a request NEVER builds: it gets the last result and, if that is
// stale, a rebuild is scheduled. Only the very first request (nothing cached at all, so
// nothing else to serve) waits - asynchronously - for a build. At most one build runs and one
// waits behind it; a newer key replaces the waiting one (the latest key wins).
//
// If the worker cannot be used (it will not start or dies) the build
// runs inline as it did before R09 - correct, but it blocks the loop - and a warning says so.

let cache: { key: string; bucket: number; built: Built } | null = null; // { key, bucket, built }, replaced whole: a reader sees the old result or the new, never a mix
let running: Job | null = null; // the job being built
let queued: Job | null = null; // the job waiting for it: only the latest key is kept
let generation = 0; // bumped by reset(): a result from before it is not published
let lastDecorateChannels: Decorate | null = null; // the most recent request's channel-decorator, reused by triggers that have none of their own
let staleSince = 0; // when a request or trigger first found `cache` out of date; 0 when it is current
let wantedKey: string | null = null; // the key the latest request or trigger asked for
const stats = {
    builds: 0, lastBuildMs: 0, // lastBuildMs: the build itself (on the worker)
    lastTotalMs: 0, // ... plus the hand-over and decorating on the main thread
    lastMaxLoopDelayMs: 0, // the worst event-loop stall seen on the main thread during the last build
    revision: 0, // +1 each time a result is published
    inlineBuilds: 0 // builds that had to run on the main thread (no worker)
};

function buildKeyFor(now: number) {
    const bucket = Math.floor(now / BUILD_EVERY_MS) * BUILD_EVERY_MS;
    return { bucket, key: `${currentGuideVersion()}|${followVersion}|${bucket}|${providersOff()}|${officialGames.revision()}` };
}

/** Which providers' channels are in no list (switched off, or a backup), as one string: a list built with another set shows channels it must not, or lacks some. */
const providersOff = (): string => unlistedProviders(getDb()).join(',');

/** The numbers for the Status page: stats, plus how long the served result has been out of date. */
function status() {
    return { ...stats, staleSinceMs: staleSince ? Date.now() - staleSince : 0, building: Boolean(running), cached: Boolean(cache) };
}

// ---- the worker ----

const LOOP_RESOLUTION_MS = 10;
const loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
// Test seam only: a test that edits classification constants in-process builds inline.
let useWorker = true;
function _buildInline(on?: boolean) { useWorker = on === false; }
const workerEnabled = () => useWorker;

let worker: Worker | null = null;
let nextMessageId = 1;
const waiting = new Map<number, Pending>(); // message id -> { resolve, reject, channels: Map(key -> channel), events: [] }

function failWaiting(err: Error) {
    for (const w of waiting.values()) w.reject(err);
    waiting.clear();
}

function startWorker() {
    const w = new Worker(new URL(import.meta.resolve('./sportsEventsWorker.mts')), { workerData: { pigtvReadOnlyDb: true } });
    w.on('message', ({ id, channels, events, done, error }: WorkerReply) => {
        const pending = waiting.get(id);
        if (!pending) return;
        if (channels) { for (const ch of channels) pending.channels.set(ch.key, ch); return; }
        if (events) { pending.events.push(...events); return; }
        waiting.delete(id);
        if (!waiting.size) w.unref(); // idle: never keeps the process (or a test) alive
        if (error) return pending.reject(new Error(error));
        // the events name their channels by key: put the shared objects back
        for (const ev of pending.events) ev.channels = ev.channels.map(key => pending.channels.get(key as string)!);
        pending.resolve({
            built: { from: done!.from, off: done!.off, events: pending.events as SportEvent[], channelCount: done!.channelCount, programmeCount: done!.programmeCount },
            buildMs: done!.buildMs
        });
    });
    w.on('error', (err) => {
        if (worker === w) worker = null;
        failWaiting(err);
    });
    w.on('exit', () => {
        if (worker === w) worker = null;
        failWaiting(new Error('the sport event worker stopped'));
    });
    w.unref();
    return w;
}

function buildInWorker(from: number, follow: string[], moves?: Moves): Promise<BuildResult> {
    if (!worker) worker = startWorker();
    return new Promise((resolve, reject) => {
        const id = nextMessageId++;
        waiting.set(id, { resolve, reject, channels: new Map(), events: [] });
        worker!.ref(); // a build is pending: the process stays up for it
        worker!.postMessage({ id, from, follow, moves });
    });
}

/** Stop the worker (server shutdown; tests). A later build starts a new one. */
function stopWorker() {
    const w = worker;
    worker = null;
    if (w) w.terminate().catch(() => {});
}

/** Stop everything this module runs in the background. */
function shutdown() {
    stopBackgroundRebuilds();
    stopWorker();
}

let warnedInline = false;
async function computeBuild(from: number, follow: string[], moves?: Moves): Promise<BuildResult> {
    if (workerEnabled()) {
        try {
            return await buildInWorker(from, follow, moves);
        } catch (err: any) {
            console.warn('[Sport] The build worker failed, building on the main thread this once:', err.message);
        }
    } else if (!warnedInline) {
        warnedInline = true;
        console.warn('[Sport] Building events on the main thread (tests only)');
    }
    stats.inlineBuilds++;
    const t0 = process.hrtime.bigint();
    const built = buildEvents({ from, follow, moves });
    return { built, buildMs: Number(process.hrtime.bigint() - t0) / 1e6 };
}

const yieldToLoop = () => new Promise(resolve => setImmediate(resolve));
const DECORATE_SLICE = 100; // channels per slice: ~1 ms of logo lookups each, then back to the loop

/**
 * Channel logos go through the logo cache (/api/logo/<key>), as the library hands them out: the EPG's icon when the
 * playlist has none, then the cache's path. The routes pass this same decoration; a build started before any request
 * passed one (a sync's or the timer's rebuild) uses this. A logo that cannot be registered is null.
 */
function defaultDecorateChannels(channels: EventChannel[]) {
    try { epgLogoFallback.fillMissingLogos(channels); } catch (e) { /* the EPG's icons are only a fallback */ }
    try { logoCache.applyLogoCache(channels); }
    catch (e) { for (const ch of channels) if (ch.logo && !String(ch.logo).startsWith('/api/logo/')) ch.logo = null; }
}

/**
 * Run the route's decorateChannels (logos: it writes the logo cache, so it can only run here) over
 * the channels the events name - each once, they are shared between events - a slice at a time.
 */
async function decorateBuilt(built: Built, decorateChannels: Decorate | null) {
    decorateChannels = decorateChannels || defaultDecorateChannels;
    const channels = new Set<EventChannel>();
    for (const ev of built.events) for (const ch of ev.channels) channels.add(ch);
    const all = [...channels];
    for (let i = 0; i < all.length; i += DECORATE_SLICE) {
        decorateChannels(all.slice(i, i + DECORATE_SLICE));
        if (i + DECORATE_SLICE < all.length) await yieldToLoop();
    }
}

async function runJob(job: Job) {
    const t0 = process.hrtime.bigint();
    loopDelay.reset();
    loopDelay.enable();
    try {
        const { built, buildMs } = await stubs.computeBuild(job.bucket, getFollow().slice());
        await decorateBuilt(built, lastDecorateChannels);
        await prepareBuilt(built); // after the logos: the serialised channels carry them
        await indexLive(built);
        if (job.generation === generation && built.off === job.off) { // not reset() meanwhile, nor a provider switched before it read
            cache = { key: job.key, bucket: job.bucket, built }; // atomically replaces the previous result
            homeBroadcast.remember(built.events);
            stats.builds++;
            stats.revision++;
            built.rev = stats.revision;
            stats.lastBuildMs = buildMs;
            stats.lastTotalMs = Number(process.hrtime.bigint() - t0) / 1e6;
            if (job.key === wantedKey) staleSince = 0;
            listedGens = job.gens;
        }
        job.resolve(built);
        guideListed();
    } catch (err) {
        job.reject(err);
    } finally {
        // the timer's resolution is part of what it measures
        if (job.generation === generation) stats.lastMaxLoopDelayMs = Math.max(0, loopDelay.max / 1e6 - LOOP_RESOLUTION_MS);
        loopDelay.disable();
        // free the slot before whoever awaited the result continues, so a trigger it makes
        // starts at once rather than queueing behind a build that has already finished
        if (running === job) running = null;
    }
}

function pump() {
    if (running || !queued) return;
    const job = queued;
    queued = null;
    running = job;
    runJob(job).then(() => {}, () => {}).finally(pump);
}

/**
 * The promise of a build for `now`'s key: the cached result if current, else the running or
 * waiting job's, else a new job queued behind the running one (replacing any waiting job: the
 * latest key wins, and whoever waited on the replaced one gets the newer result).
 */
function buildFor(now: number): Promise<Built> {
    const { bucket, key } = buildKeyFor(now);
    wantedKey = key;
    if (cache && cache.key === key) return Promise.resolve(cache.built);
    if (running && running.key === key && running.generation === generation) return running.promise;
    if (queued && queued.key === key) return queued.promise;
    const job = { key, bucket, generation, off: providersOff(), gens: epgGenerations() } as Job;
    job.promise = new Promise<Built>((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    if (queued) queued.resolve(job.promise);
    queued = job;
    pump();
    return job.promise;
}

/**
 * The events for a request. Current: straight from the cache. Stale: the last result,
 * immediately, and a rebuild is scheduled. Nothing cached at all: wait for the first build
 * (on the worker, so the loop keeps serving meanwhile).
 */
function cachedEvents(now: number, decorateChannels?: Decorate): Promise<Built> {
    if (decorateChannels) lastDecorateChannels = decorateChannels;
    const { key } = buildKeyFor(now);
    if (cache && cache.key === key) return Promise.resolve(cache.built);
    if (cache) {
        // #272: the 5-minute timer keeps the served list at most a bucket or two old; after an idle spell (passes
        // skipped) it can be hours old, and a request must not be answered with that as if it were current: wait for
        // the build, as the very first request does (if it fails, the old list is still better than none).
        // Nor with one from before a provider was disabled or enabled, not even when the build fails.
        if ((Number.isFinite(cache.bucket) && buildKeyFor(now).bucket - cache.bucket > STALE_SERVE_MS) || cache.built.off !== providersOff()) {
            const old = cache.built;
            return currentBuild(now).catch((err: any) => {
                console.error('[Sport] The rebuild a request waited for failed:', err.message);
                if (!hidesAllOff(old)) throw err;
                return old;
            });
        }
        scheduleRebuild(now);
        return Promise.resolve(cache.built);
    }
    return currentBuild(now);
}

/** Whether no channel of this build is on a provider that is in no list now: it may lack a provider's channels, but shows none it must not. */
function hidesAllOff(built: Built): boolean {
    const off = new Set(unlistedProviders(getDb()));
    return !built.events.some(ev => (ev.channels || []).some(ch => off.has(Number(ch.sourceId))));
}

/** A build made with the providers that are on when it is answered: one switched while it ran means building again. */
async function currentBuild(now: number): Promise<Built> {
    for (let tries = 0; tries < 5; tries++) {
        const built = await buildFor(now);
        if (built.off === providersOff()) return built;
    }
    throw new Error('the providers kept changing while the sport list was built');
}

/**
 * Rebuild in the background for `now` (default: this minute) without blocking the
 * caller or the loop. An EPG sync landing, an admin saving the follow list, and the 5-minute
 * timer (below) all call this. A request that lands while this is running is answered by
 * cachedEvents() above from the previous result; once this finishes, the next request sees
 * the fresh one. A no-op when the key is already current or already being built, so it never
 * overlaps itself. Returns the promise of the build (never rejects), for a test to await.
 */
function scheduleRebuild(now = Date.now(), decorateChannels: Decorate | null = lastDecorateChannels): Promise<void> {
    if (decorateChannels) lastDecorateChannels = decorateChannels;
    if (cache && cache.key !== buildKeyFor(now).key && !staleSince) staleSince = Date.now();
    return buildFor(now).then(() => {}, (err: any) => {
        console.error('[Sport] Background rebuild failed:', err.message);
    });
}

/**
 * `then` is called once the published list is made from the guide that has just landed, or a newer one (syncService: the
 * rule pass). Codex on 4.4.0 (round 2, high): a rebuild that failed counted as made. One caller waits at a time, the
 * latest: another sync before it replaces it. A failed rebuild is tried again for a few minutes, and any other that
 * publishes counts; after the last try, or one that never answers, it is called all the same (a series rule reads the
 * guide itself), as it is on the first failure.
 */
const RETRY_LIST_MS = [15e3, 60e3, 180e3];
let listedGens: string | null = null; // the guide the published list is made from
let onListed: { then: () => void; timer: NodeJS.Timeout | null } | null = null;
function guideListed(): void {
    if (!onListed || !cache || listedGens !== epgGenerations()) return;
    const { then, timer } = onListed;
    if (timer) clearTimeout(timer);
    onListed = null;
    then();
}
function afterGuide(then: () => void): void {
    if (onListed?.timer) clearTimeout(onListed.timer);
    const mine: NonNullable<typeof onListed> = onListed = { then, timer: null };
    const attempt = (tries: number): void => {
        void scheduleRebuild().then(() => {
            if (onListed !== mine) return;
            guideListed();
            if (onListed === mine && tries === 0) then();
        }).catch((err: Error) => console.warn('[Sport] The list from the new guide was not looked at:', err.message));
        mine.timer = setTimeout(() => {
            if (onListed !== mine) return;
            if (tries + 1 < RETRY_LIST_MS.length) return attempt(tries + 1);
            onListed = null;
            then();
        }, stubs.retryList[tries]);
        mine.timer.unref?.();
    };
    attempt(0);
}

/**
 * #56: where each game airs, and whether it is played live there, from the last built list; it never builds one.
 * Map `${sourceId}:${stableId || id}` -> [[start, end, live], ...] (each channel's own airing, #20), or null when nothing
 * is built yet. Worked out once per build, with it. #458: a replay is not live, whatever its channel flags, and neither is
 * a listing no official fixture has, in a league and at a time whose fixtures have been read (sportsFixtures.snapshot).
 */
const liveIndexes = new WeakMap<Built, Map<string, [number, number, boolean][]>>();
function liveAirings() {
    const built = cache && cache.built;
    return (built && liveIndexes.get(built)) || null;
}
async function indexLive(built: Built): Promise<void> {
    const index = new Map<string, [number, number, boolean][]>();
    const games = built.events.filter(ev => ev.kind === 'event'), unknown = new Set<SportEvent>();
    try {
        const read = sportsFixtures.snapshot(new Set(games.map(ev => ev.league)));
        const asked = games.filter(ev => { const c = read.get(ev.league)?.coverage; return Boolean(c && ev.start >= c.from && ev.start < c.to); });
        if (asked.length) {
            // (a fixture changed since this build read them gives the list another key: it is built again)
            const ahead = officialGames.games(built.from, REACH_HOURS * 3600e3), { joined, loose } = await fixtureListings.listingsOf(ahead, asked);
            const real = new Set(ahead.filter(g => !officialGames.isOff(g.state)).flatMap(g => joined.get(g.id)!));
            for (const ev of asked) if (!real.has(ev) && !loose.has(ev)) unknown.add(ev);
        }
    } catch { /* the collector's store cannot be read: as listed */ }
    for (const ev of built.events) {
        if (!DEFAULT_KINDS.has(ev.kind) || !ev.airingTimes) continue;
        const live = ev.kind === 'event' && !unknown.has(ev);
        for (const ch of [...(ev.channels || []), ...(ev.general || [])]) {
            const t = ev.airingTimes[ch.key];
            if (!t) continue;
            const key = `${ch.sourceId}:${ch.stableId || ch.id}`;
            if (!index.has(key)) index.set(key, []);
            index.get(key)!.push([t[0], t[1], live]);
        }
    }
    liveIndexes.set(built, index);
}

/**
 * #348: the live game a channel is showing now, for a play that found the channel to be the provider's placeholder: an
 * event of kind `event` on now (start <= now < end) that lists the channel - by its source and stable id when the row has
 * one (never its stored position), else by its id - with its channels best first for this user, as C-I answers it.
 * Only when exactly one live event lists it; with `eventId` (a client that knows the game), only that event, and only if
 * it is such an event listing the channel. From the last built list: it never builds one (null when nothing is built).
 */
function liveEventFor({ sourceId, stableId = null, itemId = null, eventId = null, userId = null, now = Date.now() } = {} as {
    sourceId: number | string; stableId?: string | null; itemId?: number | string | null; eventId?: number | string | null;
    userId?: UserId; now?: number;
}) {
    const built = cache && cache.built;
    if (!built || !Array.isArray(built.events)) return null;
    const lists = (ev: SportEvent) => [...(ev.channels || []), ...(ev.general || [])].some(ch => Number(ch.sourceId) === Number(sourceId)
        && (stableId ? String(ch.stableId || '') === String(stableId) : (itemId !== null && !ch.stableId && String(ch.id) === String(itemId))));
    const found = built.events.filter(ev => ev.kind === 'event' && ev.start <= now && now < ev.end
        && (eventId === null || ev.id === String(eventId)) && lists(ev));
    return found.length === 1 ? eventOut(found[0]!, now, favouriteTest(userId)) : null;
}

/** For tests: answer from this build, as if it were the last one. */
function _useBuilt(built: Built | null) {
    if (built) built.off = providersOff();
    homeBroadcast.remember(built?.events ?? []);
    cache = built ? { key: 'test', bucket: Date.now(), built } : null;
}

/** Resolves once no build is running or waiting (tests; a clean shutdown). */
async function idle() {
    while (running || queued) await (running || queued)!.promise.then(() => {}, () => {});
}

// A timer aligned to the 5-minute bucket, so the background rebuild for the next
// bucket is usually already done by the time anyone asks for it, rather than every
// request after a bucket rolls over racing to be the one that pays for the build.
let rebuildTimer: ReturnType<typeof setTimeout> | null = null;

function msUntilNextBucket(now = Date.now()) {
    const rem = BUILD_EVERY_MS - (now % BUILD_EVERY_MS);
    return (rem <= 0 ? BUILD_EVERY_MS : rem) + 1000; // a second past the boundary
}

// #272 (I-5): the pass runs only while someone asked for sport in the last 5 minutes, a recording runs, or a sport
// recording rule is on (it schedules future games from this list); otherwise it is skipped, and the next ask runs it.
const rebuildLoop = sportDemand.createLoop('eventList', 'The sport event list rebuild');
rebuildLoop.onWake(() => scheduleRebuild());
/** One scheduled pass of the 5-minute timer. -> whether it ran. */
function rebuildPass(now = Date.now()) {
    if (!rebuildLoop.gate(now)) return false;
    scheduleRebuild();
    return true;
}

function armRebuildTimer() {
    rebuildTimer = setTimeout(() => {
        rebuildPass();
        armRebuildTimer();
    }, msUntilNextBucket());
    if (rebuildTimer.unref) rebuildTimer.unref(); // never keeps the process alive on its own
}

/** Start the 5-minute-bucket background rebuild timer (called once, at server start). */
function startBackgroundRebuilds() {
    if (rebuildTimer) return;
    armRebuildTimer();
}

function stopBackgroundRebuilds() {
    if (rebuildTimer) clearTimeout(rebuildTimer);
    rebuildTimer = null;
}

const clampHours = (v: unknown) => {
    const n = parseInt(v as string, 10);
    if (!Number.isFinite(n)) return DEFAULT_HOURS;
    return Math.min(MAX_HOURS, Math.max(1, n));
};

/** The user's favourites as "sourceId:identity" (identity when stored, else the item id). */
function favouriteKeys(userId: UserId): Set<string> {
    if (userId === undefined || userId === null) return new Set();
    const rows = (getDb() as Db).prepare<[string], { source_id: number; item_id: string; stable_id: string | null }>(`SELECT source_id, item_id, stable_id FROM favorites WHERE user_id = ? AND item_type = 'channel'`)
        .all(String(userId));
    return new Set(rows.map(f => `${f.source_id}:${f.stable_id || f.item_id}`));
}

const DEFAULT_KINDS = new Set(['event', 'replay']);
/** #458, #505: every viewer's list leaves out a game to come that ESPN does not list; once it starts it is shown, as the guide says. */
const offList = (ev: SportEvent, now: number) => ev.unlisted === true && ev.start > now;
const KIND_ORDER: Record<Kind, number> = { event: 0, replay: 1, show: 2, placeholder: 3 };

function favouriteTest(userId: UserId): FavTest {
    const favs = favouriteKeys(userId);
    return (ch: EventChannel) => favs.has(`${ch.sourceId}:${ch.stableId || ch.id}`) || favs.has(`${ch.sourceId}:${ch.id}`);
}

/** #191: C-I answers only events ending after its build's start; earlier ones are kept for the overrun rule alone. */
const keptFrom = (built: Built) => (Number.isFinite(built.from) ? built.from : -Infinity);

/** The account's score delay (C-O `scoreDelaySeconds`), what the front page's cards use; null with the collector off. */
function scoreDelayOf(userId: UserId): number | null {
    try {
        const dashboard = sportsDashboard;
        if (!dashboard.collectorEnabled()) return null;
        const d = dashboard.store().preferences(userId).scoreDelaySeconds;
        return Number.isFinite(d) ? d : 90;
    } catch { return null; }
}

const ONGOING = new Set<string | undefined>(['live', 'break', 'suspended']);
const FRESH_ALLOWANCE_MS = 120000; // sportCards.buildDashboard's
const GAME_SPAN_MS = 5 * 24 * HOUR_MS; // a Test's five days: a game started earlier is not looked for
/**
 * #297 item 3: C-I is built from the guide, so a game left /events when its guide slot ended although it was still being
 * played (the front page's card kept it live, on its channel, by #191's overrun rule). Now an event (kind `event`) whose
 * airings have all ended, within OVERRUN_MAX, stays in the answer while the score collector's card for its game is
 * ongoing for this account as the front page reads it (live, a break or suspended; this account's score delay; fresh by
 * the front's rule, a tournament's break for BREAK_POLL longer): `live`, its `end` and each of its channels' `end`
 * rolled on to the minute + OVERRUN_STEP (sportOverrun.overrunEnd), its channels those of the slots it was in. The game
 * is joined as the front joins it (gameJoin.matchBroadcasts over the league's games of the last five days, so an
 * airing that fits two games joins neither); a game that still has an airing on now is not listed twice.
 * -> Map(event -> its projected end) for `minute`, kept on the build per (minute, delay). Never throws.
 */
function overrunning(built: Built, minute: number, delay: number | null | undefined): Map<SportEvent, number> {
    if (delay === null || delay === undefined) return new Map();
    if (built.overrun?.minute !== minute) built.overrun = { minute, byDelay: new Map() };
    const kept = built.overrun!.byDelay.get(delay);
    if (kept) return kept;
    const out = new Map<SportEvent, number>();
    built.overrun!.byDelay.set(delay, out);
    try {
        const ended = built.events.filter(ev => ev.kind === 'event' && ev.end <= minute && overrunEnd(ev.end, true, minute) !== null);
        if (!ended.length) return out;
        const leagueOf = competitionOf(built, minute), leagues = new Set(ended.map(leagueOf));
        const current = built.events.filter(ev => ev.kind === 'event' && leagues.has(leagueOf(ev)) && ev.start <= minute && ev.end > minute);
        const dashboard = sportsDashboard;
        const individual = sportIndividual;
        const store = dashboard.store();
        const games = store.catalog().filter(g => leagues.has(g.league) && g.start <= minute && g.start > minute - GAME_SPAN_MS);
        const ongoing = new Set(games.filter(g => {
            let seen = null;
            try { seen = store.delayed(g.id, minute, delay); } catch { return false; }
            const state = seen?.data?.state;
            if (!ONGOING.has(state)) return false;
            const allowance = individual.has(g.league) && state === 'break' ? sportCards.BREAK_POLL + FRESH_ALLOWANCE_MS : FRESH_ALLOWANCE_MS;
            return minute - seen!.observedAt <= delay * 1000 + allowance;
        }).map(g => g.id));
        if (!ongoing.size) return out;
        const listed = new Map([...ended, ...current].map(ev => [{ ...ev, league: leagueOf(ev) }, ev]));
        const joined = gameJoin.matchForPages(games, [...listed.keys()]);
        const end = overrunEnd(minute, true, minute);
        for (const id of ongoing) {
            const airings = joined.get(id) || [];
            if (airings.some(ev => ev.end > minute)) continue; // still on air: listed as it is
            for (const ev of airings) out.set(listed.get(ev)!, end!);
        }
    } catch (err: any) { console.warn('[Sports] events past their slot:', err.message); }
    return out;
}

/** An event past its slot as C-I answers it (#297): live, its end and each channel's own end rolled on to `end`. */
function overrunOut(ev: SportEvent, now: number, isFav: FavTest, end: number, withRule = false): EventOut {
    const out = eventOut(ev, now, isFav, withRule);
    return { ...out, end, live: true, channels: out.channels.map(ch => (ch.end === undefined ? ch : { ...ch, end })) };
}

/** One cached event as C-I answers it: its channels best first (a home broadcast in HD or better, D-101; quality: measured, else the name's; health ok, favourite, guide order). */
function eventOut(ev: SportEvent, now: number, isFav: FavTest, withRule = false, forRules = false): EventOut {
    const channels: EventChannel[] = homeFirst(ev, bestWithinName(ev.channels.slice().sort((a, b) =>
        rankQuality(a) - rankQuality(b)
        || healthRank(a.health) - healthRank(b.health)
        || (isFav(b) ? 1 : 0) - (isFav(a) ? 1 : 0)
        || a.order - b.order)), forRules);
    const out: EventOut = {
        id: ev.id,
        kind: ev.kind,
        title: ev.title,
        aliases: ev.aliases,
        league: ev.league,
        start: ev.start,
        end: ev.end,
        live: ev.start <= now && now < ev.end,
        channels: channels.map(ch => ({
            sourceId: ch.sourceId, id: ch.id, stableId: ch.stableId, name: ch.name,
            number: ch.number, logo: ch.logo, quality: ch.quality, nameKey: ch.nameKey, ...(ch.measured ? { measured: ch.measured } : {}), ...ownTimes(ev, ch),
            ...(forRules ? { region: ch.region ?? null, homeFor: homeBroadcast.countsFor(ch) } : {})
        }))
    };
    if (withRule) { out.rule = ev.rule; out.match = ev.match; out.kindRule = ev.kindRule; }
    if (forRules && ev.resumed) out.resumed = true;
    return out;
}

/** #590: an event's competition; of one whose listing names none, the competition of the stored game it is of. Worked out once a build. */
function competitionOf(built: Built, now: number): (ev: SportEvent) => string {
    if (!built.named) {
        built.named = new Map();
        try { if (sportsFixtures.enabled()) built.named = fixtureListings.competitionsOf(built.events, () => officialGames.games(now, WINDOW_MS)); }
        catch (err: any) { console.warn('[Sports] listings that name no competition:', err.message); }
    }
    const named = built.named;
    return ev => named.get(ev) ?? ev.league;
}

/**
 * #160: the events (kind `event`) of one league overlapping [from, to), as eventsFor would answer them, without ordering
 * or building any other event: a sport page needs a handful, not the whole 72 h answer (~100-200 ms on a large guide).
 */
async function leagueEvents({ league, from, to, userId, now = Date.now(), decorateChannels, ended = false } = {} as LeagueEventsOptions) {
    const built = await cachedEvents(now, decorateChannels);
    const isFav = favouriteTest(userId);
    const events: EventOut[] = [], leagueOf = competitionOf(built, now);
    // #191: `ended` adds the airings that ended within OVERRUN_MAX of `now` (the overrun rule, sportOverrun.mts).
    const after = ended ? now - OVERRUN_MAX : keptFrom(built);
    for (const ev of built.events) {
        if (ev.kind !== 'event' || leagueOf(ev) !== league || !(ev.end > from && ev.start < to && ev.end > after) || offList(ev, now)) continue;
        events.push({ ...eventOut(ev, now, isFav), league });
    }
    return events;
}

/**
 * #191: the events (kind `event`) of these leagues whose airing ended within OVERRUN_MAX of `now` (end <= now), as
 * leagueEvents answers them, for the dashboard and front page's overrun rule (sportOverrun.mts). Never in C-I's answer.
 */
async function endedEvents({ leagues, userId, now = Date.now(), decorateChannels }: EndedEventsOptions = {}) {
    const wanted = new Set(leagues || []);
    if (!wanted.size) return [];
    const built = await cachedEvents(now, decorateChannels);
    const isFav = favouriteTest(userId);
    const events: EventOut[] = [], leagueOf = competitionOf(built, now);
    for (const ev of built.events) {
        if (ev.kind !== 'event' || !(ev.end <= now && ev.end > now - OVERRUN_MAX) || !wanted.has(leagueOf(ev))) continue;
        events.push({ ...eventOut(ev, now, isFav), league: leagueOf(ev) });
    }
    return events;
}

/**
 * The events for one request (C-I):
 *   { now, events: [{ id, kind, title, aliases, league, start, end, live,
 *                     channels: [{ sourceId, id, stableId, name, number, logo, quality, start, end }] }] }
 * Events and replays (0150), or every kind with `include: 'all'`. Ordered by kind
 * (events, replays, shows, placeholders), each live first, then by start. `withRule`
 * adds `rule` and `match` (how it was recognised) and `kindRule` (why it is that kind;
 * the admin preview). `current`: made from the guide and the fixtures as they are now, however long that takes (the
 * recording rules: a pass follows a new guide or a moved game, and must not read the list from before it).
 */
async function eventsFor({ hours, userId, now = Date.now(), withRule = false, include, decorateChannels, pastSlot = false, reach = false, unlisted = false, current = false }: EventsOptions = {}) {
    const span = (reach ? REACH_HOURS : clampHours(hours)) * HOUR_MS; // `reach`: the server's own readers, never a query
    const built = await (current ? currentBuild(now) : cachedEvents(now, decorateChannels));
    const isFav = favouriteTest(userId);

    const events: EventOut[] = [];
    const all = include === 'all';
    const after = keptFrom(built);
    // #297: a game still being played past its slot, for GET /events alone (`pastSlot`): never the recording rules', the
    // front page's or the dashboard's reading, which apply #191's overrun rule to the ended airings themselves
    const past = pastSlot ? overrunning(built, now, scoreDelayOf(userId)) : new Map<SportEvent, number>();
    for (const ev of built.events) {
        if (!all && !DEFAULT_KINDS.has(ev.kind)) continue;
        if (past.has(ev)) { events.push(overrunOut(ev, now, isFav, past.get(ev)!, withRule)); continue; }
        if (!(ev.end > now && ev.start < now + span && ev.end > after) || (!all && !unlisted && offList(ev, now))) continue;
        events.push(eventOut(ev, now, isFav, withRule, current));
    }
    events.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
        || (a.live === b.live ? 0 : a.live ? -1 : 1) || a.start - b.start || a.title.localeCompare(b.title));
    return { now, events };
}

/**
 * Codex round 2 on 1.4.3 (high): the DVR's own reading of the guide, for 'game' rules: the follow list plus `leagues`
 * (the enabled game rules' leagues), so an uncategorised "FA Cup: Arsenal v Crystal Palace" on an unmarked channel is an
 * event for a household that follows only the EPL. Built apart from C-I's cache (same worker, same key, plus the extra
 * leagues), so the public shelves never change; no extra league is C-I's own list. -> { now, events } as eventsFor.
 * `moves` (#532): the guide as it would read with these games at those starts, built for this one question and not kept.
 */
let dvrCache: { key: string; promise: Promise<Built> } | null = null; // { key, promise } of the one extra-league build
async function dvrEvents({ hours, now = Date.now(), leagues = [], reach = false, moves }: { hours?: unknown; now?: number; leagues?: string[]; reach?: boolean; moves?: Moves } = {}) {
    const follow = getFollow();
    const extra = [...new Set(leagues)].filter(l => typeof l === 'string' && l && !follow.includes(l)).sort();
    if (!extra.length && !moves) return eventsFor({ hours, now, reach, unlisted: true, current: true });
    const { bucket, key } = buildKeyFor(now);
    const wanted = `${key}|${extra.join('\u0001')}`;
    if (!moves && (!dvrCache || dvrCache.key !== wanted)) {
        const entry = { key: wanted } as { key: string; promise: Promise<Built> };
        entry.promise = (async () => {
            const { built } = await computeBuild(bucket, [...follow, ...extra].sort());
            await decorateBuilt(built, lastDecorateChannels);
            return built;
        })();
        entry.promise.catch(() => { if (dvrCache === entry) dvrCache = null; });
        dvrCache = entry;
    }
    const built = moves ? (await computeBuild(bucket, [...follow, ...extra].sort(), moves)).built : await dvrCache!.promise;
    const span = (reach ? REACH_HOURS : clampHours(hours)) * HOUR_MS, after = keptFrom(built), isFav = favouriteTest(null);
    const events = built.events.filter(ev => DEFAULT_KINDS.has(ev.kind) && ev.end > now && ev.start < now + span && ev.end > after)
        .map(ev => eventOut(ev, now, isFav, false, true));
    return { now, events };
}

// ---- the serialised answer (a request costs the serving loop a few ms, not 100-200) ----------
//
// eventsFor() above is the reference: it filters ~10,000 cached events by `hours`, marks `live`,
// orders every event's channels for the user and builds ~10,000 objects that res.json then
// walks again - 100-200 ms of the loop that also serves live HLS segments, for every Home and
// Sport appearance and every minute after. Nearly all of that is the same for every request, so:
//   per build   each event's JSON is written once, in two halves around `"live":` (the one field
//               that moves with the clock), with its channels in the order a user with no
//               favourites sees them; events sorted once by kind, start, title. This is done in
//               slices at the end of the build (prepareBuilt), not by a request.
//   per request the events in the window are picked (a compare each), put live-first, and the
//               strings joined - for a user whose favourites are among an event's channels, only
//               THAT event's channels are re-ordered and re-written.
//   per minute  the finished body is kept per (build, hours, include, favourites, minute) and
//               a repeat is a buffer send with an ETag, so an unchanged answer is a 304.
// The inputs that can change an answer are exactly those: the build (guide, follow list, channel
// health, logos - all baked in at build time; health refreshes with the 5-minute build), the
// window, the user's favourites (read per request: one indexed query - the key is a hash of
// WHICH channels, so two users with the same favourites share an entry) and the clock, which
// is why `now` is the minute's start here (live flips, and events enter and leave, at most a
// minute late). The bytes are those of eventsFor({ now: <that minute> }) through res.json.
// The cold miss (once a minute per distinct request) is a few ms of string joining, so it stays
// on the main thread: the worker would have to send ~MBs back, which costs more than it saves.

const MINUTE_MS = 60 * 1000;
const PREP_SLICE = 500; // events per slice: ~2 ms of stringify, then back to the loop
const RESPONSE_ENTRIES = 12; // a couple of hours values x include x a handful of distinct favourite sets
const RESPONSE_BYTES = 48 * 1024 * 1024; // each 72 h body is a few MB (plus its gzip); least recently used go first
const bootNonce = crypto.randomBytes(3).toString('hex'); // a restart restarts `revision`: its ETags must not collide
const responses = new Map<string, ResponseEntry>(); // key -> entry, least recently used first (a Map iterates in insertion order)
let responseBytes = 0;

const channelJson = (ch: EventChannel) => JSON.stringify({
    sourceId: ch.sourceId, id: ch.id, stableId: ch.stableId, name: ch.name,
    number: ch.number, logo: ch.logo, quality: ch.quality, nameKey: ch.nameKey, ...(ch.measured ? { measured: ch.measured } : {})
});
const favKeysOf = (ch: EventChannel) => [`${ch.sourceId}:${ch.stableId || ch.id}`, `${ch.sourceId}:${ch.id}`];
const byBaseOrder = (a: EventChannel, b: EventChannel) => rankQuality(a) - rankQuality(b)
    || healthRank(a.health) - healthRank(b.health)
    || a.order - b.order;

/** #20: { start, end } of this channel's own airing of the event (absent on an event built before 0337). */
function ownTimes(ev: SportEvent, ch: EventChannel) {
    const t = ev.airingTimes && ev.airingTimes[ch.key];
    return t ? { start: t[0], end: t[1] } : {};
}
/** The ',"channels":[...]}' end of an event's JSON for these channels, already in order (each with its own times, #20). */
const channelsTail = (ev: SportEvent, channels: EventChannel[], jsons: Map<EventChannel, string>) => `,"channels":[${channels.map(ch => {
    const t = ev.airingTimes && ev.airingTimes[ch.key];
    return t ? `${jsons.get(ch)!.slice(0, -1)},"start":${t[0]},"end":${t[1]}}` : jsons.get(ch);
}).join(',')}]}`;

async function prepareBuilt(built: Built): Promise<Prep> {
    if (built.prep) return built.prep;
    const jsons = new Map<EventChannel, string>(); // channel -> its JSON, shared by every event naming it
    const entries: PrepEntry[] = [];
    const byFav = new Map<string, PrepEntry[]>(); // "sourceId:identity" -> entries with such a channel
    const after = keptFrom(built); // #191: the overrun rule's ended airings are never in C-I's answer
    const sorted = built.events.filter(ev => ev.end > after).sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
        || a.start - b.start || a.title.localeCompare(b.title));
    for (let i = 0; i < sorted.length; i++) {
        const ev = sorted[i]!;
        for (const ch of ev.channels) if (!jsons.has(ch)) jsons.set(ch, channelJson(ch));
        const channels: EventChannel[] = homeFirst(ev, bestWithinName(ev.channels.slice().sort(byBaseOrder)));
        const entry: PrepEntry = {
            ev, kind: KIND_ORDER[ev.kind],
            head: JSON.stringify({ id: ev.id, kind: ev.kind, title: ev.title, aliases: ev.aliases, league: ev.league, start: ev.start, end: ev.end })
                .slice(0, -1) + ',"live":',
            tail: channelsTail(ev, channels, jsons)
        };
        entries.push(entry);
        for (const ch of ev.channels) {
            for (const k of favKeysOf(ch)) {
                const list = byFav.get(k);
                if (!list) byFav.set(k, [entry]); else if (list[list.length - 1] !== entry) list.push(entry);
            }
        }
        if ((i + 1) % PREP_SLICE === 0) await yieldToLoop();
    }
    built.prep = { entries, byFav, jsons, favTails: new Map() };
    return built.prep;
}

/**
 * The ends of the events a user's favourites touch, re-ordered for them: Map(entry -> tail).
 * Kept per set of favourites for the life of the build (a few sets at most).
 */
function favouriteTails(prep: Prep, favs: Set<string>, favSig: string): Map<PrepEntry, string> {
    let tails = prep.favTails.get(favSig);
    if (tails) return tails;
    const isFav = (ch: EventChannel) => favs.has(`${ch.sourceId}:${ch.stableId || ch.id}`) || favs.has(`${ch.sourceId}:${ch.id}`);
    tails = new Map();
    for (const k of favs) {
        for (const entry of prep.byFav.get(k) || []) {
            if (tails.has(entry)) continue;
            const channels: EventChannel[] = homeFirst(entry.ev, bestWithinName(entry.ev.channels.slice().sort((a, b) =>
                rankQuality(a) - rankQuality(b)
                || healthRank(a.health) - healthRank(b.health)
                || (isFav(b) ? 1 : 0) - (isFav(a) ? 1 : 0)
                || a.order - b.order)));
            tails.set(entry, channelsTail(entry.ev, channels, prep.jsons));
        }
    }
    if (prep.favTails.size >= 8) prep.favTails.delete(prep.favTails.keys().next().value!);
    prep.favTails.set(favSig, tails);
    return tails;
}

function assemble(prep: Prep, tails: Map<PrepEntry, string>, minute: number, span: number, all: boolean, past: SportEvent[] = [], pastJson: (ev: SportEvent) => string = () => '') {
    const lanes: Array<Array<PrepEntry | { ev: SportEvent; json: string }>> = [[], [], [], [], [], [], [], []]; // kind x (live, not live): the order the answer wants
    const end = minute + span;
    for (const entry of prep.entries) {
        const ev = entry.ev;
        if (!all && !DEFAULT_KINDS.has(ev.kind)) continue;
        if (!(ev.end > minute && ev.start < end) || (!all && offList(ev, minute))) continue;
        const live = ev.start <= minute && minute < ev.end;
        lanes[entry.kind * 2 + (live ? 0 : 1)]!.push(entry);
    }
    // #297: events past their slot (all live events), in the order prepareBuilt sorts: by start, then title
    for (const ev of past) {
        const lane = lanes[KIND_ORDER[ev.kind] * 2]!;
        const at = lane.findIndex(e => e.ev.start > ev.start || (e.ev.start === ev.start && e.ev.title.localeCompare(ev.title) > 0));
        lane.splice(at < 0 ? lane.length : at, 0, { ev, json: pastJson(ev) });
    }
    const parts: string[] = [];
    for (let l = 0; l < lanes.length; l++) {
        const live = l % 2 === 0 ? 'true' : 'false';
        for (const entry of lanes[l]!) parts.push(entry.json !== undefined ? entry.json : entry.head + live + (tails.get(entry) || entry.tail));
    }
    return Buffer.from(`{"now":${minute},"events":[${parts.join(',')}]}`);
}

function trimResponses(rev: number, minute: number) {
    for (const [k, e] of responses) {
        if (e.rev < rev || e.minute < minute) { responses.delete(k); responseBytes -= e.bytes; }
    }
    while (responses.size > RESPONSE_ENTRIES || responseBytes > RESPONSE_BYTES) {
        const [k, e] = responses.entries().next().value!;
        responses.delete(k);
        responseBytes -= e.bytes;
    }
}

/**
 * The /events answer, serialised: { body: Buffer, etag, gzip(): Promise<Buffer>, cached }.
 * Same JSON as `JSON.stringify(await eventsFor({ hours, userId, include, pastSlot, now: <the minute's start> }))`.
 */
async function eventsResponse({ hours, userId, now = Date.now(), include, decorateChannels, reach = false, pastSlot = false }: ResponseOptions = {}): Promise<EventsAnswer> {
    const hrs = reach ? REACH_HOURS : clampHours(hours); // 0459: `reach` only from the server's own front page, never a query
    const all = include === 'all';
    const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    const built = await cachedEvents(now, decorateChannels);
    const favs = favouriteKeys(userId);
    const favSig = favs.size ? crypto.createHash('sha1').update([...favs].sort().join('\u0000')).digest('hex').slice(0, 12) : '';
    // #297: games still being played past their slot, by this account's score delay (the front page's); two accounts
    // whose answers are the same share the entry (and the ETag)
    const past = pastSlot ? overrunning(built, minute, scoreDelayOf(userId)) : new Map<SportEvent, number>();
    const pastSig = past.size ? [...past.keys()].map(ev => ev.id).sort().join(',') : '';
    const key = `${built.rev}|${hrs}|${all ? 'all' : 'd'}|${favSig}|${minute}|${pastSig}`;
    const hit = built.rev ? responses.get(key) : null;
    if (hit) {
        responses.delete(key); // most recently used goes last
        responses.set(key, hit);
        return { ...hit.out, cached: true };
    }
    const prep = await prepareBuilt(built);
    const isFav = (ch: EventChannel) => favs.has(`${ch.sourceId}:${ch.stableId || ch.id}`) || favs.has(`${ch.sourceId}:${ch.id}`);
    const body = assemble(prep, favs.size ? favouriteTails(prep, favs, favSig) : new Map(), minute, hrs * HOUR_MS, all,
        [...past.keys()].filter(ev => all || DEFAULT_KINDS.has(ev.kind)), (ev) => JSON.stringify(overrunOut(ev, minute, isFav, past.get(ev)!)));
    const etag = `W/"${bootNonce}-${built.rev || 'x'}-${crypto.createHash('sha1').update(built.rev ? key : body).digest('hex').slice(0, 12)}"`; // no revision: only the answer tells two builds apart
    const entry = { rev: built.rev, minute, bytes: body.length } as ResponseEntry;
    let gz: Promise<Buffer> | null = null;
    entry.out = {
        body, etag, cached: false,
        // compressed once, off the loop (zlib's threadpool), for every client that takes gzip
        gzip: () => gz || (gz = new Promise<Buffer>((resolve, reject) => zlib.gzip(body, (err, buf) => {
            if (err) return reject(err);
            if (responses.get(key) === entry) { entry.bytes += buf.length; responseBytes += buf.length; }
            resolve(buf);
        })))
    };
    if (built.rev) {
        trimResponses(built.rev, minute);
        responses.set(key, entry);
        responseBytes += entry.bytes;
        trimResponses(built.rev, minute);
    }
    return entry.out;
}

// ---- 0147: EPG categories ---------------------------------------------------------

const CATEGORY_LIMIT = 200;
const CATEGORY_TTL_MS = 10 * 60 * 1000;
let categoryCache: { key: string; builtAt: number; rows: CategoryCount[] } | null = null; // { key, builtAt, rows }

/** The live EPG generations, which change exactly when a sync lands a new guide. */
function epgGenerations(db: Db = getDb()) {
    return db.prepare<[], { source_id: number; active_gen: number }>('SELECT source_id, active_gen FROM epg_state ORDER BY source_id').all()
        .map(r => `${r.source_id}:${r.active_gen}`).join(',');
}

/**
 * [{category, programmes}] over the live generation(s), most used first (then by
 * name), at most 200. Counting walks every programme, so the answer is kept until
 * a sync changes the guide (or 10 minutes pass).
 */
function categoryCounts({ now = Date.now() }: { now?: number } = {}): CategoryCount[] {
    const db: Db = getDb();
    const key = epgGenerations(db);
    if (categoryCache && categoryCache.key === key && now - categoryCache.builtAt < CATEGORY_TTL_MS
        && now >= categoryCache.builtAt) return categoryCache.rows;
    const rows = db.prepare<[number], CategoryCount>(`
        SELECT j.value AS category, COUNT(*) AS programmes
        FROM epg_live e, json_each(e.categories) j
        WHERE e.categories IS NOT NULL
        GROUP BY j.value
        ORDER BY programmes DESC, category ASC
        LIMIT ?
    `).all(CATEGORY_LIMIT);
    categoryCache = { key, builtAt: now, rows };
    return rows;
}

function reset() {
    categoryCache = null;
    cache = null;
    dvrCache = null;
    responses.clear();
    responseBytes = 0;
    followCache = null;
    generation++; // a build still under way will not publish into the fresh state
    running = null;
    queued = null;
    staleSince = 0;
    wantedKey = null;
    listedGens = null;
    if (onListed?.timer) clearTimeout(onListed.timer);
    onListed = null;
}

export const responseCacheSize = () => ({ entries: responses.size, bytes: responseBytes });
export const clearResponses = () => { responses.clear(); responseBytes = 0; };
/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { eventsResponse, eventsFor, dvrEvents, followsChanged, endedEvents, leagueEvents, retryList: RETRY_LIST_MS, computeBuild };
const eventsResponseExport = (...args: Parameters<typeof eventsResponse>) => stubs.eventsResponse(...args);
const eventsForExport = (...args: Parameters<typeof eventsFor>) => stubs.eventsFor(...args);
const dvrEventsExport = (...args: Parameters<typeof dvrEvents>) => stubs.dvrEvents(...args);
const followsChangedExport = (...args: Parameters<typeof followsChanged>) => stubs.followsChanged(...args);
const endedEventsExport = (...args: Parameters<typeof endedEvents>) => stubs.endedEvents(...args);
const leagueEventsExport = (...args: Parameters<typeof leagueEvents>) => stubs.leagueEvents(...args);
export {
    categoryCounts, epgGenerations, CATEGORY_LIMIT, classify, compileFollow, followedKeyword, normaliseTitle,
    qualityLabel as qualityFromName, leagueFromCategories, visibleChannels, liveAirings, liveEventFor, _useBuilt,
    getFollow, followsChangedExport as followsChanged, eventsForExport as eventsFor, dvrEventsExport as dvrEvents, leagueEventsExport as leagueEvents, endedEventsExport as endedEvents, buildEvents, clampHours, stats,
    eventsResponseExport as eventsResponse, eventsFromProgrammes, DEFAULT_HOURS, MAX_HOURS, REACH_HOURS, reset, scheduleRebuild, afterGuide,
    startBackgroundRebuilds, stopBackgroundRebuilds, rebuildPass, status, idle, shutdown, stopWorker, _buildInline
};
