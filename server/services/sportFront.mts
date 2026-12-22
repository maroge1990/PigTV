/**
 * 0381 (D-39): the Sport front page's answer (GET /api/sports/front; the "Blend 1" mock-up). Built on the dashboard's
 * projection (sportsDashboard.buildDashboard, on its worker) for the account's followed sports, leagues and teams
 * (sportPagePrefs; the household's before 0391), then arranged here into what the page draws:
 *
 *   sports  one row per followed league, in the account's order with those playing now first (D-43): how many are
 *           live, the next start, and `line` ('live' | 'next' | 'quiet'; the client words and formats it)
 *   follows one per followed team or driver: those playing now first (D-43, in the account's order), then by next
 *           start, then those with nothing in range, ties by name (#215): live now, next, or nothing (`state`), with
 *           the card it points at and its badge (#213: from the catalogue or roster when no card has one)
 *   hero    the one card the page leads with (rule below); stickiness and the long-press override are the client's
 *   rails   per followed league, leagues with a game on now first (D-41), then the account's order; card ids: live first
 *           (earliest start), then today's finals (latest first), then the rest
 *   games   every card once, each with `followed`; the other parts point at their ids
 *
 * Hero, first match wins: a followed card live now ('follow-live'); a live card in the highest-ranked followed sport
 * ('league-live'); the followed card that starts first ('follow-next'); else 'none'. Between live cards, the one closest
 * to finishing wins (D-39, C-R; finishEstimate).
 *
 * #194 (D-41): every card is a fixture's game. The guide only adds channels to one; it never makes a card of its own.
 */
import channelIds from './channelIds.js';
import * as sportCatalog from './sportCatalog.mts';
import * as sportPageCricket from './sportPageCricket.mts';
import * as sportGroups from './sportGroups.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as sportDue from './sportDue.mts';
import sqlite from '../db/sqlite.js';
import * as sportsClassify from './sportsClassify.mts';
import * as sportIndividual from './sportIndividual.mts';
import * as sportFrontBanners from './sportFrontBanners.mts';
import recordingsDb from '../db/recordingsDb.js';
import logoCache from './logoCache.js';
import legacyDb from '../db.js';
import recordingEngine from './recordingEngine.js';
import recordingRules from './recordingRules.js';
import * as sportsFixturesEspn from './sportsFixturesEspn.mts';
import type { Db } from '../db/types.mts';
import type { FollowState } from './sportPagePrefs.mts';
import type { WatchRow } from './sportFrontBanners.mts';

/** A side of a card. */
export interface Competitor {
    id?: string | number | null | undefined;
    name: string;
    abbreviation?: string | null | undefined;
    shortName?: string | null | undefined;
    logo?: string | null | undefined;
    record?: unknown;
    aliases?: string[] | undefined;
    homeAway?: string | null | undefined;
}
/** A card's channel (or slot), with its own airing. */
export interface CardChannel {
    id: string;
    sourceId: number;
    stableId?: string | null | undefined;
    name?: string | undefined;
    start?: number | undefined;
    end?: number | undefined;
    guideEnd?: number | undefined;
}
export interface CardRecording { scheduleId: number; status: string; ruleId: number | null; clashesWith?: string[] | undefined }
/** A C-R card (a fixture's game), as the dashboard projects it and this page adds to it. */
export interface Card {
    id: string;
    league: string;
    start: number;
    end?: number | null | undefined;
    status: string;
    title?: string | null | undefined;
    format?: string | null | undefined;
    days?: number | null | undefined;
    progress?: { day?: string | undefined; [key: string]: unknown } | null | undefined;
    breakLabel?: string | null | undefined;
    onAir?: boolean | undefined;
    freshness?: string | undefined;
    observedAt?: number | null | undefined;
    broadcastStatus?: string | undefined;
    overrun?: unknown;
    followed?: boolean | undefined;
    inRow?: boolean | undefined;
    stage?: unknown;
    competitors: Competitor[];
    scores?: (string | number | null)[] | null | undefined;
    situation?: unknown;
    competitionLogo?: string | null | undefined;
    channels?: CardChannel[] | undefined;
    slots?: CardChannel[] | undefined;
    events?: { start: number; end: number }[] | undefined;
    recording?: CardRecording | undefined;
    recordingCancelling?: { scheduleId: number; start: number; end: number }[] | undefined;
    recordWhenListed?: { ruleId: number } | undefined;
}
/** A DVR schedule row, as recordingEngine.listScheduled and recordingsDb.scheduled.listUpcoming give it. */
export interface ScheduleRow {
    id: number;
    status: string;
    title?: string | null | undefined;
    source_id: number;
    channel_item_id: string;
    channel_stable_id?: string | null | undefined;
    program_start: number;
    program_end: number;
    program_end_original?: number | null | undefined;
    gameId?: string | null | undefined;
    sport_game_id?: string | null | undefined;
    rule_id?: number | null | undefined;
    stopsAt?: number | undefined;
    beatenBy?: number[] | undefined;
}
/** A followed name a card is, and which of its sides. */
export interface FollowMatch { name: string; competitor?: number | null | undefined }
/** sportPagePrefs.follows: the account's followed sports, leagues and names. */
export type Prefs = FollowState;
/** The dashboard's answer, as far as this page reads it. */
export interface DashboardResponse {
    now: number;
    timezone: string;
    games: Card[];
    followMatches?: Record<string, FollowMatch[]> | undefined;
}
export interface LeagueTile {
    league: string;
    sport: string | undefined;
    live: number;
    next: { gameId: string; start: number | null | undefined } | null;
    line: 'live' | 'next' | 'quiet';
}
export interface FollowRow {
    league: string;
    sport: string;
    name: string;
    logo: string | null;
    competitionLogo: string | null;
    state: 'none' | 'live' | 'next';
    gameId: string | null;
    start: number | null | undefined;
}
interface Hero { reason: 'none' | 'follow-live' | 'league-live' | 'follow-next'; followIndex: number | null; gameId: string | null }
type LogoFor = (leagues: string[], name: string) => string | null;
type CompetitionLogoFor = (league: string) => string | null;
/** C-I's events, cached: what the dashboard worker reads. */
type EventsSource = () => Promise<{ body: string | Uint8Array }>;
type EndedSource = (leagues: Set<string>) => Promise<unknown[]>;
export interface FrontArgs {
    userId: number;
    events: EventsSource;
    ended?: EndedSource | null;
    now?: number;
    matches?: Record<string, FollowMatch[]> | null;
}
type CatalogStore = ReturnType<typeof sportsDashboard.store> | null;
const ONGOING = new Set(['live', 'break', 'suspended']);
// #203 (D-42 point 5): a card whose coverage is on air before play (`onAir`, status still scheduled) counts among live
// for the tiles' live counts, the follows' state, the hero's live reasons and the rails' live-first order.
const isLive: (g: Card) => boolean = g => ONGOING.has(g.status) || g.onAir === true;
const byStart = (a: Card, b: Card) => a.start - b.start || a.id.localeCompare(b.id);
const HOUR = 3600000;
const FOOTBALL = new Set(sportCatalog.sport('Football')!.leagues);
const { bareChannelId } = channelIds;
const TYPICAL_HOURS: Record<string, number> = { F1: 2, MotoGP: 1, NFL: 3.25, NBA: 2.5, AFL: 3, AFLW: 2.5, NRLW: 2, 'Super Netball': 1.5, MLB: 3.25 };
const CRICKET_HOURS: Record<string, number> = { t20: 4.5, odi: 9, test: 120, 'first-class': 120 };

/** When a card should end: its own `end`, else its start plus the league's typical length (0382). */
function finishEstimate(card: Card): number {
    if (Number.isFinite(card.end)) return card.end!;
    const hours = sportCatalog.isCricket(card.league) ? CRICKET_HOURS[card.format!] || 12
        : FOOTBALL.has(card.league) ? 2 : TYPICAL_HOURS[card.league] || 3;
    return card.start + hours * HOUR;
}
const byFinish = (a: Card, b: Card) => finishEstimate(a) - finishEstimate(b) || byStart(a, b);
const DAY = 24 * HOUR, PLAY_WINDOW = 8 * HOUR, DAY_OF_PLAY = 6.5 * HOUR; // a Test day, as sportPageCricket DAY_HOURS
const MATCH_DAYS: Record<string, number> = { test: 5, 'first-class': 4 };
const multiDay: (g: Card) => boolean = g => ['test', 'first-class'].includes(g.format!) && sportCatalog.isCricket(g.league) && Number.isFinite(g.start);
/**
 * 1085 (Mark, 17 Dec): ESPN keeps a Test "in" play at stumps, so `isLive` (badges, live counts) holds it live for all
 * five days. What plays now on the Sport home's order (`follows`, the hero's live picks) leaves stumps out, as the
 * Cricket page and the overrun rule do (sportPageCricket inPlay, sportOverrun): overnight, whoever plays soonest leads.
 */
const atStumps: (g: Card) => boolean = g => g.status === 'break' && g.breakLabel === 'Stumps' && multiDay(g);
const playingNow: (g: Card) => boolean = g => isLive(g) && !atStumps(g);
/**
 * 504: when a card's play next starts, for what counts as next up (tiles' `next`, follows, the hero's follow-next, the
 * sections' "soon"): a scheduled card's start; a multi-day cricket match (Test, first-class) between days, which is not
 * polled hot and so is drawn `unknown` once stale, its next day's start (days at the first day's hour), or `now` while
 * the current day's play window (8 h from its start) is still open; 1085: one at stumps, its next day's first ball. Never
 * past its last day; null for anything else (live and other breaks count as live; finished, abandoned or postponed cards
 * never count).
 */
function nextPlayAt(g: Card, now: number): number | null {
    if (g.status === 'scheduled') return g.start;
    // Codex 504 round 1 (medium): a first-class match has four days, a Test five (sportPageCricket's DAYS); the card's own
    // count first when it has one
    const days = Number.isInteger(g.days) && g.days! > 0 ? g.days! : MATCH_DAYS[g.format!]!;
    // 1085: a multi-day match at stumps is not in play: its next play is the next day's first ball (the Cricket page's day)
    if (atStumps(g)) {
        let dayNumber = Number(/^Day (\d{1,2})$/i.exec(g.progress?.day || '')?.[1]) || null;
        // Codex 1085 R1 and its check: with no day from the feed, stumps seen before a full day's play (6.5 h) after a day's
        // first ball is still the day before's (the day counted from the start would move on at the first ball and skip a
        // whole day); from then on it is that day's. Stumps called early that day reads as the day before's until then.
        if (!dayNumber && now > g.start) {
            const d = Math.floor((now - g.start) / DAY) + 1;
            dayNumber = d > 1 && now < g.start + (d - 1) * DAY + DAY_OF_PLAY ? d - 1 : d;
        }
        return sportPageCricket.nextDayStart({ start: g.start, dayNumber }, days, now);
    }
    if (g.status !== 'unknown' || !multiDay(g) || g.start > now) return null;
    const day = Math.floor((now - g.start) / DAY);
    // 1085: inside a day's play window, that day's first ball, the real start (Codex R1: never `now`: an unconfirmed day
    // that should have started ranks behind every confirmed start to come, `ranked`); after the window, the next day's
    const dayStart = g.start + day * DAY;
    const at = now < dayStart + PLAY_WINDOW ? dayStart : dayStart + DAY;
    return at < g.start + (days - 1) * DAY + PLAY_WINDOW ? at : null;
}
/**
 * Mark (9 Dec, on Apple 426), moved here from the client in 1.3.1 so the counts and the row agree: an international
 * cricket game (the two International groups) is on the front page's game row when it is followed or both its sides are
 * ICC full members; the associates' games stay on the Cricket page and are not counted live (tiles, sections, hero).
 */
const FULL_MEMBERS = new Set(['Afghanistan', 'Australia', 'Bangladesh', 'England', 'India', 'Ireland', 'New Zealand', 'Pakistan',
    'South Africa', 'Sri Lanka', 'West Indies', 'Zimbabwe']);
const fullMember: (name: unknown) => boolean = name => FULL_MEMBERS.has(String(name ?? '').trim().replace(/ (Women|Men)$/, ''));
function inFrontRow(g: Card) {
    if (!sportCatalog.CRICKET_GROUPS.includes(g.league) || g.followed === true) return true;
    const sides = g.competitors || [];
    return sides.length !== 2 || sides.every(c => fullMember(c.name)); // a card with no two sides: nothing to judge by
}
/** 0427 (D-43 points 3 and 5): what plays now first, then the rest, each part in its given (the account's) order. */
const playingFirst = <T,>(list: T[], playing: (x: T) => boolean) => [...list.filter(playing), ...list.filter(x => !playing(x))];

function emptyFront({ now, timezone, spoilerFree }: { now: number; timezone: string; spoilerFree: boolean }) {
    return { now, timezone, spoilerFree, scores: 'unavailable', sportOrder: sportOrderOf([]), sections: [], more: [], sports: [], follows: [],
        hero: { reason: 'none', followIndex: null, gameId: null }, rails: [], games: [] };
}

// #377 (rule 48): the order of the sports the account does not follow, after the ones it does; then the catalogue's.
const DEFAULT_SPORT_ORDER = ['Football', 'Cricket', 'Basketball', 'American football', 'Tennis', 'Combat', 'Motorsport', 'Rugby league', 'Golf'];
const SECTIONS = 4, SOON = 12 * HOUR;
/** #377 (rule 48): every catalogue sport in the account's priority: its follow order, then DEFAULT_SPORT_ORDER, then the catalogue's. */
function sportOrderOf(followed: string[]): string[] {
    return [...new Set([...followed, ...DEFAULT_SPORT_ORDER, ...sportCatalog.SPORTS.map(s => s.sport)])];
}
/**
 * #377 (rule 48, rewritten by build 2 D1): the front page's sport sections and the More sports tiles, from the league
 * tiles (`sports`). A followed sport qualifies when one of its leagues has a game live or starting within 12 h of `now`.
 * Sections: the qualifying sports with a live game first, then the other qualifying sports, each part in priority order;
 * at most 4, and never filled with a sport that has nothing live or soon. `more` is every other followed sport, live
 * ones first, then priority order, each with its next start (`next`, epoch ms, or null). Only followed sports have
 * games here, so only they get a section or a tile. Pure.
 */
function prioritize(prefs: Prefs, tiles: { league: string; live: number }[], now: number, upcoming: Map<string, number | null>, upcomingInRow = upcoming) {
    const sportOrder = sportOrderOf(prefs.sports.map(s => s.sport));
    const followed = sportOrder.filter(sport => prefs.sports.some(s => s.sport === sport && s.leagues.length));
    const info = new Map(followed.map(sport => {
        const leagues = prefs.sports.filter(s => s.sport === sport).flatMap(s => s.leagues);
        const rows = tiles.filter(t => leagues.includes(t.league));
        const live = rows.reduce((n, t) => n + t.live, 0);
        // Codex fix checks on 1019 and 1020: each league's earliest next start that is not more than a minute past
        // (`upcoming`), so a fixture still marked scheduled after kickoff neither counts as soon nor hides a later one.
        const starts = leagues.map(l => upcoming.get(l)).filter(v => v !== null && v !== undefined);
        const next = starts.length ? Math.min(...starts as number[]) : null;
        // 1.3.1: soon only by a game the row lists (inFrontRow); `next` (the More tile's date) by any of the sport's games
        const rowStarts = leagues.map(l => upcomingInRow.get(l)).filter(v => v !== null && v !== undefined);
        const soon = rowStarts.length > 0 && Math.min(...rowStarts as number[]) <= now + SOON;
        return [sport, { leagues, live, next, reason: live ? 'live' : soon ? 'soon' : null }];
    }));
    const qualifying = [...followed.filter(s => info.get(s)!.reason === 'live'), ...followed.filter(s => info.get(s)!.reason === 'soon')];
    const taken = qualifying.slice(0, SECTIONS);
    const sections = taken.map(sport => ({ sport, reason: info.get(sport)!.reason, leagues: info.get(sport)!.leagues }));
    const rest = followed.filter(s => !taken.includes(s));
    const more = [...rest.filter(s => info.get(s)!.live), ...rest.filter(s => !info.get(s)!.live)]
        .map(sport => ({ sport, live: info.get(sport)!.live, leagues: info.get(sport)!.leagues, next: info.get(sport)!.next }));
    return { sportOrder, sections, more };
}

/**
 * Arrange a dashboard answer (built with the front page's options) for an account's follows (sportPagePrefs.follows:
 * `{ spoilerFree, sports: [{ sport, leagues, teams }] }`). Pure. #193 (D-41): a sport's followed name is one follow
 * however many of its leagues it plays in; tiles and rails stay one per league, each naming its `sport`.
 */
function arrange(response: DashboardResponse, prefs: Prefs, { logoFor = () => null, competitionLogoFor = () => null }: { logoFor?: LogoFor; competitionLogoFor?: CompetitionLogoFor } = {}) {
    const order = prefs.sports.flatMap(s => s.leagues);
    const sportOf = new Map(prefs.sports.flatMap(s => s.leagues.map(l => [l, s.sport] as const)));
    const matches = response.followMatches || {};
    const games = response.games.filter(g => order.includes(g.league));
    // 1.3.1 (C-R): every card says whether the front page's game row lists it; only those count as live on the page
    for (const g of games) g.inRow = inFrontRow(g);
    const counted: (g: Card) => boolean | undefined = g => g.inRow && isLive(g);
    const scores = games.some(g => g.freshness === 'fresh') ? 'fresh' : games.length ? 'stale' : 'unavailable';
    const inLeague: (league: string) => Card[] = league => games.filter(g => g.league === league);
    // 504: what plays next, by when its play next starts (nextPlayAt: a multi-day match between days counts too).
    const at = new Map(games.map(g => [g.id, nextPlayAt(g, response.now)]));
    // Codex 1085 R1 and its check: a multi-day match whose next day is due (its first ball now or past), unconfirmed by the
    // feed (stale, or stumps still showing), ranks after every start still to come, then by its time, from the first ball.
    // Other sports are as before.
    const late: (g: Card | undefined) => boolean = g => !!g && multiDay(g) && (g.status === 'unknown' || atStumps(g)) && at.get(g.id) !== null && at.get(g.id)! <= response.now;
    // Build 2 D1: per league, the earliest next start that is not more than a minute past (the sections' "soon"); 504: a
    // multi-day day that is due (`late`) is soon, as now
    const upcomingOf: (keep: (g: Card) => boolean | undefined) => Map<string, number | null> = keep => new Map(order.map(league => {
        const starts = inLeague(league).filter(keep).map(g => (late(g) ? response.now : at.get(g.id)))
            .filter(v => v !== null && v! >= response.now - 60000);
        return [league, starts.length ? Math.min(...starts as number[]) : null];
    }));
    const upcoming = upcomingOf(() => true), upcomingInRow = upcomingOf(g => g.inRow);
    const ranked = (a: Card, b: Card) => ((late(a) as unknown as number) - (late(b) as unknown as number)) || at.get(a.id)! - at.get(b.id)!;
    const gameById = new Map(games.map(g => [g.id, g]));
    const firstScheduled: (list: Card[]) => Card | null = list => list.filter(g => at.get(g.id) !== null)
        .sort((a, b) => ranked(a, b) || byStart(a, b))[0] || null;

    const sports = playingFirst(order.map<LeagueTile>(league => {
        const list = inLeague(league);
        const live = list.filter(counted).length;
        const nextCard = firstScheduled(list);
        const next = nextCard ? { gameId: nextCard.id, start: at.get(nextCard.id) } : null;
        return { league, sport: sportOf.get(league), live, next, line: live ? 'live' : next ? 'next' : 'quiet' };
    }), s => s.live > 0);

    let follows: FollowRow[] = [], followed: Set<string>[] = [];
    for (const { sport, leagues, teams } of prefs.sports) for (const name of teams) {
        const cards = games.filter(g => leagues.includes(g.league) && (matches[g.id] || []).some(m => m.name === name));
        const pick = cards.filter(playingNow).sort(byFinish)[0] || firstScheduled(cards);
        const logoOf: (card: Card) => string | null = card => {
            const index = (matches[card.id] || []).find(m => m.name === name)?.competitor;
            return Number.isInteger(index) ? card.competitors[index!]?.logo || null : null;
        };
        const league = pick?.league ?? leagues[0]!;
        // #213: a follow with no card in range (off-season AFL, cricket between series) takes its badge from the stored
        // catalogue or the league's roster (`logoFor`, front()); a card's own badge comes first.
        const logo = ['F1', 'MotoGP', 'Supercars'].includes(league) ? null
            : (pick && logoOf(pick)) || cards.map(logoOf).find(Boolean) || logoFor(leagues, name) || null;
        // #463 (C-R additive): the follow's competition logo, for a favourite with no badge of its own (F1, a club ESPN
        // draws none for): its pick's, else a card of its league that has one, else the league's own (competitionLogoFor).
        // Codex R1 (medium): a group (Internationals) holds several competitions, so it lends no league-wide logo: only
        // the follow's own card's.
        const grouped = sportGroups.isGroup(league);
        const competitionLogo = (pick?.league === league && cacheLogo(pick.competitionLogo)) || (grouped ? null
            : games.filter(g => g.league === league).map(g => cacheLogo(g.competitionLogo)).find(Boolean)
                || cacheLogo(competitionLogoFor(league))) || null;
        follows.push({ league, sport, name, logo, competitionLogo, state: !pick ? 'none' : playingNow(pick) ? 'live' : 'next',
            gameId: pick?.id ?? null, start: !pick ? null : playingNow(pick) ? pick.start : at.get(pick.id) });
        followed.push(new Set(cards.map(g => g.id)));
    }
    // 0427 (D-43): a follow playing now moves to the top, in the account's order; #215: then the rest by their next
    // start (soonest first), then those with nothing in range, ties and that last group by name. `followed` keeps step,
    // so the hero's followIndex points into it.
    const byName = (a: FollowRow, b: FollowRow) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name);
    const soonest = (i: number, j: number) => {
        const a = follows[i]!, b = follows[j]!;
        if ((a.state === 'none') !== (b.state === 'none')) return a.state === 'none' ? 1 : -1;
        const lateOf: (f: FollowRow) => boolean = f => late(gameById.get(f.gameId!));
        return (a.state === 'none' ? 0 : ((lateOf(a) as unknown as number) - (lateOf(b) as unknown as number)) || a.start! - b.start!) || byName(a, b) || i - j;
    };
    const all = follows.map((f, i) => i), isOn: (i: number) => boolean = i => follows[i]!.state === 'live';
    const moved = [...all.filter(isOn), ...all.filter(i => !isOn(i)).sort(soonest)];
    [follows, followed] = [moved.map(i => follows[i]!), moved.map(i => followed[i]!)];
    const followIndexOf: (card: Card) => number | null = card => { const i = followed.findIndex(ids => ids.has(card.id)); return i >= 0 ? i : null; };

    let hero: Hero = { reason: 'none', followIndex: null, gameId: null };
    const followLive = games.filter(g => g.followed && playingNow(g)).sort(byFinish)[0];
    const leagueLive = order.map(l => inLeague(l).filter(g => counted(g) && playingNow(g)).sort(byFinish)[0]).find(Boolean);
    const followNext = firstScheduled(games.filter(g => g.followed));
    if (followLive) hero = { reason: 'follow-live', followIndex: followIndexOf(followLive), gameId: followLive.id };
    else if (leagueLive) hero = { reason: 'league-live', followIndex: null, gameId: leagueLive.id };
    else if (followNext) hero = { reason: 'follow-next', followIndex: followIndexOf(followNext), gameId: followNext.id };

    const rank: (g: Card) => number = g => isLive(g) ? 0 : g.status === 'finished' ? 1 : 2;
    // #193 (D-41 point 10): a league with a game on now moves above the rest until it ends; otherwise the account's order.
    const liveFirst = [...order.filter(l => inLeague(l).some(isLive)), ...order.filter(l => !inLeague(l).some(isLive))];
    const rails = liveFirst.map(league => ({ league, sport: sportOf.get(league), gameIds: inLeague(league).sort((a, b) => rank(a) - rank(b) ||
        (rank(a) === 1 ? (b.end ?? b.start) - (a.end ?? a.start) || a.id.localeCompare(b.id) : byStart(a, b))).map(g => g.id) }));

    return { now: response.now, timezone: response.timezone, spoilerFree: prefs.spoilerFree, scores,
        ...prioritize(prefs, sports, response.now, upcoming, upcomingInRow), sports, follows, hero, rails, games };
}

/** A logo-cache path (`/api/logo/<key>`), else null: never an address. */
const cacheLogo: (v: unknown) => string | null = v => (typeof v === 'string' && v.startsWith('/api/logo/') ? v : null);

const bare: (id: string | null | undefined) => string = (id) => bareChannelId(id ?? '');
/** A card channel `c` is the channel schedule row `r` records (its identity when both have one, else its item). */
const onChannel = (c: CardChannel, r: { source_id: number; channel_item_id: string; channel_stable_id?: string | null | undefined }) => c.sourceId === r.source_id &&
    (r.channel_stable_id && c.stableId ? c.stableId === r.channel_stable_id : bare(c.id) === bare(r.channel_item_id));
/**
 * #353 (Codex split review, high): the guide end of schedule row `r`'s airing. Bound to its own slot first: a card
 * channel or slot on its channel starting at its `program_start` gives that airing's guide end (`guideEnd` while it
 * overruns, else `end`), whatever end the row stored (a schedule made while the game overran stores the rolled end as
 * `program_end`). A row bound to no slot: its `program_end_original`, else its `program_end`.
 */
function rowGuideEnd(r: ScheduleRow, channels: CardChannel[] | undefined): number {
    const own = (channels || []).find(c => onChannel(c, r) && Number.isFinite(c.start) && c.start === r.program_start);
    const end = own ? own.guideEnd ?? own.end : null;
    if (Number.isFinite(end) && end! > r.program_start) return end!;
    return Number.isFinite(r.program_end_original) ? r.program_end_original! : r.program_end;
}

/**
 * #198 (D-42 point 4): a game's recording on its card: the upcoming schedule on one of the card's channels whose window
 * overlaps the game's airings, as `recording: { scheduleId, status, ruleId, clashesWith }`; `clashesWith` (titles) only
 * when this recording loses its clash and waits (recordingEngine `beatenBy`). Pure; `schedules` as listScheduled gives.
 * #353: a schedule naming a game (`gameId`) is only that game's; one naming none overlaps the airing on its channel with
 * the guide slot it was made for (`program_end_original`), never an end the guide has moved since (another programme
 * overrunning into the game's time is not the game). A schedule naming this game comes before one naming none.
 * The channels are the card's `slots` when it has them (a Test's day two on day one's channel).
 * #353 (D-72): the game's schedules being cancelled (status `cancelling`, never in `recording`), matched the same way, are
 * `recordingCancelling: [{ scheduleId, start, end }]` (each its guide slot), absent when there are none.
 */
function annotateRecordings(games: Pick<Card, 'id' | 'events' | 'slots' | 'channels' | 'recording' | 'recordingCancelling'>[], schedules: ScheduleRow[]) {
    const byId = new Map(schedules.map(s => [s.id, s]));
    const active = schedules.filter(r => ['scheduled', 'waiting', 'recording'].includes(r.status));
    const cancelling = schedules.filter(r => r.status === 'cancelling');
    for (const g of games) {
        const times = (g.events || []).filter(e => Number.isFinite(e.start) && Number.isFinite(e.end));
        const channels = Array.isArray(g.slots) && g.slots.length ? g.slots : g.channels || [];
        // Codex split review (medium): a card on overrun only (its channels from ended airings) has no `events`; channels with
        // their own guide bounds still say which schedules are its; the events' span is only the fallback for one without
        const bounded = (c: CardChannel) => Number.isFinite(c.start) && Number.isFinite(c.guideEnd ?? c.end);
        if (!channels.length || (!times.length && !channels.some(bounded))) continue;
        // 0416 (0415 Codex round 1, medium): each channel's own airing (C-R's channel `start`/`end`), never the span of
        // all of them: a recording between two staggered broadcasts is not the game's.
        const from = times.length ? Math.min(...times.map(e => e.start)) : Infinity, to = times.length ? Math.max(...times.map(e => e.end)) : -Infinity;
        // #353: identity is the guide airing on both sides: the channel's guide end (`guideEnd` while it overruns, never the
        // end rolled on for Watch) and the schedule's guide slot (rowEnd: never an end the guide or an overrun moved)
        const rowEnd = (r: ScheduleRow) => rowGuideEnd(r, channels);
        const during = (c: CardChannel, r: ScheduleRow) => {
            const cEnd = c.guideEnd ?? c.end;
            return Number.isFinite(c.start) && Number.isFinite(cEnd) ? r.program_start < cEnd! && rowEnd(r) > c.start!
                : r.program_start < to && rowEnd(r) > from;
        };
        const named: (r: ScheduleRow) => boolean = r => r.gameId === g.id && channels.some(c => onChannel(c, r) && during(c, r));
        const unnamed: (r: ScheduleRow) => boolean = r => !r.gameId && channels.some(c => onChannel(c, r) && during(c, r));
        // #353 (Codex round 1, medium; D-72): the game's schedules whose cancel is under way, each with its guide slot
        const going = cancelling.filter(r => named(r) || unnamed(r));
        if (going.length) g.recordingCancelling = going.map(r => ({ scheduleId: r.id, start: r.program_start, end: rowEnd(r) }));
        const s = active.find(named) || active.find(unnamed);
        if (!s) continue;
        g.recording = { scheduleId: s.id, status: s.status, ruleId: s.rule_id ?? null,
            ...(Array.isArray(s.beatenBy) && s.beatenBy.length ? { clashesWith: s.beatenBy.map(id => byId.get(id)?.title).filter(Boolean) as string[] } : {}) };
    }
}

/**
 * The front page for a signed-in user. `events()` answers C-I's cached 72-hour events ({ body }); `ended(leagues)`, if
 * given, the airings of those leagues that ended within the overrun window (#191, sportsEvents.endedEvents). Throws on a
 * worker failure. `matches`, if given (an object), is filled with which followed names each card is (game id ->
 * [{ name, competitor }]; the front page banners, sportFrontBanners.mts); never in the answer.
 */
async function front({ userId, events, ended = null, now = Date.now(), matches = null }: FrontArgs) {
    const dashboard = sportsDashboard;
    const store = sportPagePrefs;
    const prefs = store.follows(userId) as Prefs;
    const leagues = new Set(prefs.sports.flatMap(s => s.leagues));
    const timezone = dashboard.timezone();
    if (!leagues.size) return emptyFront({ now, timezone, spoilerFree: prefs.spoilerFree });
    // #195: the International groups in which a followed name is one of the group's nations.
    const groups = sportGroups;
    const nations = prefs.sports.flatMap(s => s.leagues.filter(l => groups.isGroup(l) && groups.followsNation(l, s.teams)));
    // 0503 (D-54): with the collector off, never the collector's catalogue (frozen when it was on before, with old scores);
    // badges from the stored ESPN roster only. #282: with ESPN fixtures on, every game of the schedule read is a card drawn
    // like a future game (scheduleFront); with them off too, the follows and leagues alone, no card. Nothing is fetched.
    if (!dashboard.collectorEnabled()) {
        if (sportsFixtures.enabled()) return scheduleFront({ userId, prefs, leagues, nations, timezone, events, now, matches });
        const response: DashboardResponse = { now, timezone, games: [], followMatches: {} };
        return { ...arrange(response, prefs, { logoFor: followLogos(null, { catalogue: false }), competitionLogoFor: leagueLogos(null) }), rails: [] };
    }
    dashboard.store(); // the tables exist before the read-only worker opens them
    const cached = await events();
    const endedEvents = ended ? await ended(leagues) : [];
    const response = await dashboard.response({ eventsBody: cached.body, options: { now, userId, timezone, nations,
        league: null, leagues, follow: null, broadLeagues: new Set(),
        keepFinishedToday: true, teams: store.view(prefs).teams, spoilerFree: prefs.spoilerFree, channelTimes: true, upcomingHours: 72, endedEvents, guideCards: false } }) as DashboardResponse;
    await withRecordings(response.games, { userId, now });
    safeFollows(response, store.view(prefs).teams);
    if (matches) Object.assign(matches, response.followMatches || {});
    return arrange(response, prefs, { logoFor: followLogos(dashboard.store()), competitionLogoFor: leagueLogos(dashboard.store()) });
}

/**
 * A card whose result is withheld: no scores, no situation, and its progress as the dashboard projects it with scores
 * hidden (Codex round 3, medium: football's period 5, the shoot-out, would say "Pens").
 */
const HELD = new WeakSet<Card>(); // the cards withheld here (safeFollows)
function withheld(g: Card) {
    HELD.add(g);
    delete g.scores; delete g.situation;
    // O4: a side's record counts this game once it is over: withheld with the score
    for (const c of Array.isArray(g.competitors) ? g.competitors : []) if (c && typeof c === 'object') delete c.record;
    if (g.progress && typeof g.progress === 'object') g.progress = sportsDashboard.progressFor(g, g.progress as Record<string, string | number>, true);
}

/**
 * O4 (Codex round 2 on 1.4.3, high): a side's record is ESPN's latest, counting every game it has played, so a side with
 * a result withheld here (a card held for a recording not fully watched) has no record on any card, not only that one.
 */
function heldRecords(games: Card[], { rows = [], schedules = [], now = Date.now() }: { rows?: WatchRow[]; schedules?: ScheduleRow[]; now?: number } = {}) {
    const { teamKey } = sportsDashboard;
    const sportOf = (id: string | null | undefined, league: string | null | undefined) => /^espn:([a-z-]+)\//.exec(id || '')?.[1] || league;
    const nameKey = (id: string | null | undefined, league: string | null | undefined, name: unknown) => `${sportOf(id, league)}|name:${String(name || '').trim().toLowerCase()}`;
    const held = new Set<string>();
    const hold = (id: string, league: string | null | undefined, sides: Competitor[] | null | undefined) => {
        for (const c of sides || []) {
            if (!c) continue;
            if (c.id !== undefined && c.id !== null && c.id !== '') held.add(teamKey({ id, league }, String(c.id)));
            if (c.name) held.add(nameKey(id, league, c.name));
        }
    };
    for (const g of games) if (HELD.has(g)) hold(g.id, g.league, g.competitors);
    // Codex check on 1050 (high): every game this account has a recording of not fully watched (or a due schedule with
    // none yet), by the game id it carries, whatever its age and whether or not its card is on this page (a final gone
    // after local midnight): its sides from the catalogue, else the copy saved for the recording (sport_game_teams)
    // Codex fix check on 1.4.3 (high), belt and braces: an unwatched or partial sport recording (a game id, a schedule a
    // game rule made, or a sport title) whose sides cannot be found (no game id, or a game neither the catalogue nor the
    // saved copy holds) could be any team's result: then no card carries a record, until it is watched or resolved
    const D = sportDue;
    const db: Db = sqlite.getDb();
    const open = rows.filter(r => r && !r.watched && r.status !== 'failed');
    let unresolved = false;
    const ids = new Set([...open.map(r => r.gameId).filter(id => typeof id === 'string' && id),
        ...schedules.filter(x => D.due(x, now)).map(x => D.gameOf(x)).filter(id => typeof id === 'string' && id.startsWith('espn:'))] as string[]);
    if (ids.size) {
        let store = null;
        try { store = sportsDashboard.store(); } catch { store = null; }
        const saved = db.prepare<[string], { teams: string | null }>('SELECT teams FROM sport_game_teams WHERE game_id = ?');
        const fromRows = new Set(open.map(r => r.gameId));
        for (const id of ids) {
            const g = store ? store.game(id) : null;
            let sides = g?.competitors || null;
            if (!sides?.length) { try { sides = JSON.parse(saved.get(id)?.teams || 'null'); } catch { sides = null; } }
            if (Array.isArray(sides) && sides.length) hold(id, g?.league, sides);
            else if (fromRows.has(id)) unresolved = true;
        }
    }
    const untagged = open.filter(r => !(typeof r.gameId === 'string' && r.gameId));
    if (!unresolved && untagged.length) {
        let byRule = new Set<number | null>();
        try {
            byRule = new Set(db.prepare<[], { id: number }>(`SELECT s.id FROM scheduled_recordings s JOIN recording_rules r ON r.id = s.rule_id WHERE r.kind IN ('game', 'team', 'sport')`).all().map(x => x.id));
        } catch { byRule = new Set(); }
        const C = sportsClassify;
        const sporty = (t: unknown) => { const text = String(t || ''); return Boolean(text && (C.detectLeague(text) || C.parseMatchup(text))); };
        unresolved = untagged.some(r => byRule.has(r.scheduled_id) || sporty(r.title));
    }
    if (unresolved) {
        for (const g of games) for (const c of g.competitors || []) if (c) delete c.record;
        return;
    }
    if (!held.size) return;
    for (const g of games) for (const c of g.competitors || []) {
        if (c && (held.has(teamKey(g, c.id)) || held.has(nameKey(g.id, g.league, c.name)))) delete c.record;
    }
}

/**
 * 0999 (Codex round 2 on 0998, H3): a tennis card whose result is withheld here (an unwatched or partial recording, or
 * the recordings unreadable), spoilers shown and no delay, still tied a followed player to the tournament by every name
 * in its current draw (`followed`, the follow's card and the banners' matches). Such a card is followed only by the
 * names known before any result (sportsDashboard.followMatchesFor withheld: its catalogue card's `safePlayers`), before
 * the page is arranged and the matches reach the banners.
 */
function safeFollows(response: DashboardResponse, teams: ReturnType<typeof sportPagePrefs.view>['teams']) {
    const individual = sportIndividual;
    const held = (response.games || []).filter(g => HELD.has(g) && individual.LEAGUES[g.league as keyof typeof individual.LEAGUES]?.kind === 'tennis');
    if (!held.length) return;
    const dashboard = sportsDashboard;
    let catalog: ReturnType<ReturnType<typeof sportsDashboard.store>['catalog']> = [];
    try { catalog = dashboard.store().catalog(); } catch { catalog = []; }
    const byId = new Map(catalog.map(c => [c.id, c]));
    response.followMatches = response.followMatches || {};
    for (const g of held) {
        const card = byId.get(g.id);
        const found = card ? dashboard.followMatchesFor(card, teams as Record<string, string[]>, new Map(), true) : []; // no card: none (fail closed)
        if (found.length) response.followMatches[g.id] = found; else delete response.followMatches[g.id];
        if ('followed' in g) g.followed = found.length > 0;
    }
}

/**
 * Codex on r50-mainfix (high): each begun card's watch state for this account, as the banners and the sport pages judge
 * it (sportFrontBanners.watchOf over the full card, then sportDue.stateOf over every eligible schedule of it: a due one
 * linked by game id, each one matched to its card on its own). A due linked schedule its channels did not match marks
 * the card (`recording`). While any part is unwatched or partial (a recording not fully watched, or a schedule with
 * none here: an untagged guide recording included) the card carries no score and no situation, spoilers on or off.
 * The recordings unreadable throws (the caller withholds every score).
 */
function dueOnCards(games: Card[], schedules: ScheduleRow[], userId: number, now: number): WatchRow[] {
    const D = sportDue, B = sportFrontBanners;
    const rows = recordingsDb.recordings.watchRows(userId) as WatchRow[];
    const index = B.watchIndex(rows);
    for (const g of games) {
        if (!g || !g.status || g.status === 'scheduled') continue;
        const linked = schedules.filter(s => D.gameOf(s) === g.id && D.due(s, now));
        if (linked.length && !g.recording) g.recording = { scheduleId: linked[0]!.id, status: linked[0]!.status, ruleId: linked[0]!.rule_id ?? null };
        // the banners' own target for a card (sportFrontBanners.cardTarget): its sides' names and aliases too, so a guide
        // recording whose title names a side counts on a card without channels (a final), as on the banners
        // the one target builder the banners use too (cardTarget, then sportDue.enriched: the catalogue's aliases, "Spurs")
        const target = D.enriched(B.cardTarget(g, now) || { id: g.id, card: g, start: g.start, end: g.end, status: g.status, names: [] });
        const state = D.stateOf(B.watchOf(index, target, now).state, target, { schedules, index, now });
        if (state === 'unwatched' || state === 'partial') withheld(g);
    }
    return rows;
}

/**
 * 1.14.0 (C-R additive): each card's `competitionLogo` through the logo cache (`/api/logo/<key>`), null when none is known:
 * F1's series logo (sportFrontBanners.F1_LOGO), else the competition's ESPN logo the card brought from its scoreboard
 * (sportsFixturesEspn.leagueLogo). Never the address itself; a card that cannot register one gets null.
 */
function competitionLogos(games: Card[]) {
    const { registerLogo } = logoCache;
    const { F1_LOGO } = sportFrontBanners;
    for (const g of games) {
        const raw = g.league === 'F1' ? F1_LOGO : typeof g.competitionLogo === 'string' ? g.competitionLogo : null;
        let logo = null;
        if (raw) { try { logo = registerLogo(raw); } catch { logo = null; } }
        g.competitionLogo = typeof logo === 'string' && logo.startsWith('/api/logo/') ? logo : null;
    }
}

/** Badges through the logo cache, and each card's recording (annotateRecordings) and waiting 'game' rule (#234). */
async function withRecordings(games: Card[], { userId = null, now = Date.now() }: { userId?: number | null; now?: number } = {}) {
    logoCache.applyLogoCache(games.flatMap(g => g.competitors));
    competitionLogos(games);
    try {
        const settings = await legacyDb.settings.get();
        // every listed row to the card annotation (a `cancelling` one gives recordingCancelling), but an active one past
        // its effective stop (sportDue.active: a listed row's stopsAt, an overrun included) neither marks a card nor counts
        const listed = recordingEngine.listScheduled({ settings: settings as unknown as null }) as ScheduleRow[];
        const ACTIVE = new Set(['scheduled', 'waiting', 'recording']);
        const D = sportDue;
        annotateRecordings(games, listed.filter(s => !ACTIVE.has(s.status) || D.active(s, now)));
        const due = listed.filter(s => D.active(s, now));
        const rows = userId !== null && userId !== undefined ? dueOnCards(games, due, userId, now) : [];
        heldRecords(games, { rows, schedules: due, now });
    } catch (err) {
        // #334 (D-66, Codex high): which games record is unknown, so any of them may be recording: fail closed, no game
        // in this answer carries a score or a situation (as spoiler-free), whichever client reads it.
        console.warn('[Sports] recordings on the front page, scores withheld:', (err as Error).message);
        for (const g of games) withheld(g);
        return;
    }
    try {
        // #234: a game waiting for its listing to be recorded (a 'game' rule, nothing scheduled yet) says so on its card.
        // 1043 (Codex fix check, medium): by the rule's `waiting`: never once the rule has acted (a schedule the viewer
        // cancelled is not made again) or the game is off
        const rules = recordingRules.gameRules();
        for (const g of games) if (!g.recording && rules.get(g.id)?.waiting) g.recordWhenListed = { ruleId: rules.get(g.id)!.id };
    } catch (err) { console.warn('[Sports] recordings on the front page:', (err as Error).message); } // the page without them
}

/**
 * #282 (Mark, 10 Nov 2026): the front page with the score collector off and ESPN fixtures on. Every game of the schedule
 * read (sportsFixtures.scheduleStore: sport_fixtures, the 30-minute read) in the followed leagues is a card, joined to the
 * guide's channels exactly as the collector's are (buildDashboard on its worker; D-41: a guide listing alone never
 * becomes a card), and drawn like a future game: `status: "scheduled"`, `freshness: "unavailable"`, `observedAt` null,
 * `progress` {}, no `scores`, `situation` or `breakLabel`; `scores: "unavailable"` for the page. A game that has started
 * stays while its own end (else its start plus the sport's typical length, finishEstimate) is ahead or it is on air now.
 * Never reads the collector's tables and never makes a request: the schedule is what the background read last stored.
 * Leagues with their own feed (sportFeeds: AFLW, NRLW, netball, MotoGP, Supercars) and the whole-event ones (tennis,
 * golf, UFC, IndyCar, NASCAR) are not in it, so they have no cards here.
 */
async function scheduleFront({ userId, prefs, leagues, nations, timezone, events, now, matches = null }: {
    userId: number; prefs: Prefs; leagues: Set<string>; nations: unknown[]; timezone: string; events: EventsSource; now: number;
    matches?: Record<string, FollowMatch[]> | null;
}) {
    const dashboard = sportsDashboard;
    const cached = await events();
    const response = await dashboard.response({ eventsBody: cached.body, options: { now, userId, timezone, nations,
        league: null, leagues, follow: null, broadLeagues: new Set(), keepFinishedToday: false,
        teams: sportPagePrefs.view(prefs).teams, spoilerFree: prefs.spoilerFree, channelTimes: true,
        upcomingHours: 72, endedEvents: [], guideCards: false, schedule: true } }) as DashboardResponse;
    response.games = response.games
        .filter(g => g.start > now || finishEstimate(g) > now || g.broadcastStatus === 'on-tv')
        .map(({ scores, situation, breakLabel, overrun, ...g }) => ({ ...g, status: 'scheduled', freshness: 'unavailable',
            observedAt: null, progress: {} }))
        .sort(byStart);
    await withRecordings(response.games, { userId, now });
    if (matches) Object.assign(matches, response.followMatches || {});
    return { ...arrange(response, prefs, { logoFor: followLogos(null, { catalogue: false }), competitionLogoFor: leagueLogos(null) }), scores: 'unavailable' };
}

/**
 * #463: a league's competition logo when no card of it has one, as a logo-cache path: F1's series logo, else the
 * competition logo a stored catalogue game of the league kept (re-checked as ESPN's). Read once, on the first follow
 * that needs it; never throws (null).
 */
function leagueLogos(store: CatalogStore): CompetitionLogoFor {
    let kept: Map<string, string> | null = null;
    return league => {
        let raw: string | null = null;
        if (league === 'F1') raw = sportFrontBanners.F1_LOGO;
        else if (store) {
            if (!kept) {
                kept = new Map();
                try {
                    const { leagueLogo } = sportsFixturesEspn;
                    for (const g of store.catalog()) {
                        if (typeof g.competitionLogo !== 'string') continue; // the latest start wins
                        const ok = leagueLogo({ leagues: [{ logos: [{ href: g.competitionLogo }] }] });
                        if (ok) kept.set(g.league, ok);
                    }
                } catch (err) { console.warn('[Sports] competition logos (catalogue):', (err as Error).message); }
            }
            raw = kept.get(league) || null;
        }
        if (!raw) return null;
        try { return cacheLogo(logoCache.registerLogo(raw)); } catch { return null; }
    };
}

/**
 * #213: a followed name's badge when no card in range has one: the first league (in the follow's order) whose stored
 * catalogue games (8 days back to the collector's horizon) or ESPN roster name it, as a logo-cache path. Read once, on
 * the first follow that needs it; never throws (null).
 */
function followLogos(store: CatalogStore, { catalogue: useCatalogue = true }: { catalogue?: boolean } = {}) {
    const norm: (v: unknown) => string = v => (typeof v === 'string' && sportsClassify.parseSide(v)?.tokens.join(' ')) || '';
    const add = (map: Map<string, string>, names: unknown[], logo: unknown) => {
        if (!logo || typeof logo !== 'string') return;
        for (const n of names) { const k = norm(n); if (k && !map.has(k)) map.set(k, logo); }
    };
    let catalogue: Map<string, Map<string, string>> | null = null;
    const fromCatalogue = (league: string, key: string) => {
        if (!useCatalogue) return null;
        if (!catalogue) {
            catalogue = new Map();
            try {
                const misnamed = new Map();
                const fixtures = sportsFixtures;
                for (const g of store!.catalog()) {
                    if (!catalogue.has(g.league)) catalogue.set(g.league, new Map());
                    // Codex R2 on 1.19.0: an ESPN side with the misnamed roster entry's id and name lends no badge
                    if (!misnamed.has(g.league)) { try { misnamed.set(g.league, fixtures.misnamed(fixtures.teamsOf(g.league))); } catch { misnamed.set(g.league, () => false); } }
                    const espnGame = typeof g.id === 'string' && g.id.startsWith('espn:');
                    for (const c of g.competitors || []) {
                        if (espnGame && misnamed.get(g.league)!(c.id, c.name)) continue;
                        add(catalogue.get(g.league)!, [c.name, ...(c.aliases || [])], c.logo);
                    }
                }
            } catch (err) { console.warn('[Sports] follow logos (catalogue):', (err as Error).message); }
        }
        return catalogue.get(league)?.get(key) || null;
    };
    // Codex R1 on 1.19.0: the roster through soundTeams (never ESPN's misnamed entry's badge), and its dark-background
    // badges (#425) kept apart, so they come before a catalogue game's default crest
    const rosters = new Map<string, { all: Map<string, string>; dark: Map<string, string> }>();
    const rosterOf: (league: string) => { all: Map<string, string>; dark: Map<string, string> } = league => {
        if (!rosters.has(league)) {
            const all = new Map<string, string>(), dark = new Map<string, string>();
            try {
                const fixtures = sportsFixtures;
                for (const t of fixtures.soundTeams(fixtures.teamsOf(league))) {
                    const names = [t?.displayName, t?.name, t?.shortDisplayName, t?.abbreviation];
                    add(all, names, t?.logo);
                    if (t?.logoDark) add(dark, names, t?.logo);
                }
            } catch (err) { console.warn('[Sports] follow logos (roster):', (err as Error).message); }
            rosters.set(league, { all, dark });
        }
        return rosters.get(league)!;
    };
    const fromRoster = (league: string, key: string) => rosterOf(league).all.get(key) || null;
    const fromDarkRoster = (league: string, key: string) => rosterOf(league).dark.get(key) || null;
    return (leagues: string[], name: string) => {
        const key = norm(name);
        if (!key) return null;
        for (const league of leagues) {
            const logo = fromDarkRoster(league, key) || fromCatalogue(league, key) || fromRoster(league, key);
            if (!logo) continue;
            try { return logoCache.registerLogo(logo); } catch { return null; }
        }
        return null;
    };
}

export {
    front, arrange, prioritize, sportOrderOf, DEFAULT_SPORT_ORDER, followLogos, leagueLogos, finishEstimate,
    annotateRecordings, withRecordings, onChannel
};
