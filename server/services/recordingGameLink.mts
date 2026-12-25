/**
 * #625: a game or race booked from the guide (POST /recordings/schedule without a `gameId`) records until its game ends: the game its listing is
 * of is noted for its end alone (schedule_end_game; recordingGuideEnd.eventStop). It is a guess from a guide's words, and a repeat's can be a live
 * game's, so it says nothing else: the game is not booked by it (rules, Record on its card, one game one booking), its row has no `gameId`, and
 * its start does not follow the game. A wrong one costs at most a recording that runs on while that game is played, up to OVERRUN_MAX, and makes
 * another booking wait only as any followed recording does (recordingClash). Still only where the listing in the booking's exact channel and
 * slot is joined to one game, as for a rule, shows that game live, every word of its title is one such a listing has (isOnlyOf) and its subtitle
 * names nothing else (saysAnother). The booking is made first, whatever comes of this.
 */
import { getDb } from '../db/sqlite.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import { bareChannelId } from './channelIds.mts';
import * as fixtureListings from './fixtureListings.mts';
import { showsGame } from './homeBroadcast.mts';
import * as individual from './sportIndividual.mts';
import * as officialGames from './officialGames.mts';
import { gameFor } from './recordingGuideEnd.mts';
import { normTitle, tvgIdFor } from './recordingGuideStart.mts';
import { GAME_AHEAD_MS, PREVIOUSLY_SHOWN, sportsEvents } from './ruleShared.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { OfficialGame } from './officialGames.mts';
import type { EventChannel, SportEvent } from './ruleShared.mts';

const MIN = 60e3, H = 60 * MIN;
/** How long a request waits for the link: the event list may have to be made first. The link is still written after that. */
const WAIT_MS = 2000;
const SESSIONS = new Set(['F1', 'MotoGP']); // a card is one session
/** Listings this far from the slot say nothing of its game (fixtureListings looks 8 hours either side, 16 for a second game of the same sides). */
const AROUND_MS = 24 * H;

/** The same title again on the channel this soon after a listing's end is its next part. */
const PART_MS = 30 * MIN;

/** One match, session or race: never a Test, a race weekend, a tournament or a fight night, which go on after a listing of a part of them. */
const isOne = (g: OfficialGame): boolean => fixtureListings.oneMatch(g) || SESSIONS.has(g.league) || (individual.has(g.league) && individual.LEAGUES[g.league]!.kind === 'race');
/** The slot shows the game itself, live. A session is known by its name in the listing, so a short one counts too. */
const shows = (g: OfficialGame, slot: Slot): boolean => (SESSIONS.has(g.league) ? slot.start <= g.start + 15 * MIN && slot.end >= g.start + 30 * MIN : showsGame(g, slot));
const isOpen = (g: OfficialGame): boolean => g.startKnown && g.state !== 'finished' && !officialGames.isOff(g.state);

interface Slot { start: number; end: number }
const slotOf = (s: ScheduledRow): Slot => ({ start: s.program_start, end: s.program_end_original ?? s.program_end });
const timesOf = (ev: SportEvent, ch: EventChannel): Slot => ({ start: ch.start ?? ev.start, end: ch.end ?? ev.end });
const isOn = (s: ScheduledRow, ch: EventChannel): boolean => ch.sourceId === s.source_id
    && (s.channel_stable_id && ch.stableId ? ch.stableId === s.channel_stable_id : bareChannelId(ch.id) === s.channel_item_id);
const isFree = (s: ScheduledRow | null): s is ScheduledRow => !!s && ['scheduled', 'waiting', 'recording'].includes(s.status) && !s.cancelling && s.rule_id === null && !scheduledDb.gameOf(s) && !scheduledDb.endGameOf(s);

interface Listing { title: string; start: number; end: number; categories: string | null; flags: number | null; data: string | null }
/** The listing the guide has in the booking's slot now, when that is what was booked, shown live, and does not go on in the next listing; else null. */
function listingIn(s: ScheduledRow): Listing | null {
    const db = getDb(), guide = tvgIdFor(db, s), { start, end } = slotOf(s);
    if (!guide) return null;
    const same = db.prepare<[string, number, number], Listing>(`SELECT title, start_time AS start, end_time AS end, categories, flags, data FROM epg_live
        WHERE channel_id = ? AND start_time BETWEEN ? AND ?`).all(guide, start, end + PART_MS).filter(r => normTitle(r.title) === normTitle(s.title));
    const its = same.filter(r => r.start === start && r.end === end);
    return its.length && !same.some(r => r.start > start) && !its.some(isNotLive) ? its[0]! : null;
}

const { normText } = sportsClassify;
const wordsOf = (...said: unknown[]): string[] => said.flatMap(t => normText(sportsClassify.foldText(t)).split(' ')).filter(Boolean);
/** What a category, a subtitle or a race's title says of a repeat, a programme about the sport, or a race that is not the main one. */
const OTHER_RE = /(?:^| )(?:r|delay(?:ed)?|as live|news|magazines?|previews?|reviews?|talk|documentar[a-z]*|tracker|companion|xfinity|trucks?|arca|nxt|indy lights|moto ?[23e]|f ?[234]|formula ?[234e]|archives?|vault|(?:pre ?)?recorded|greatest|originally|flashback|not live|catch ?up)(?= |$)/;
/** What only a repeat's subtitle says. Not "classic", "encore" or "delayed", which a live game's may ("Winter Classic"), nor a repeat it only mentions. */
const REPEAT_RE = /(?:^| )(?:archives?|vault|pre ?recorded|originally (?:aired|broadcast|shown|televised)|flashback)(?= |$)|^(?:recorded|catch ?up|as live|not live)$/;
/** ... and what begins one, set off from the rest: "Replay: Round 5", never "Highlights include". */
const REPEAT_FIRST_RE = /^\W*(?:replay|repeat|re[ -]?run|highlights)\s*(?:$|[^\w\s])/i;
const isOther = (said: unknown): boolean => sportsClassify.replayOrHighlights(normText(said)) || OTHER_RE.test(normText(said));
const json = (text: string | null): unknown => { try { return JSON.parse(text || 'null'); } catch (e) { return null; } };
const subOf = (l: Listing): string => { const { sub } = (json(l.data) ?? {}) as { sub?: unknown }; return typeof sub === 'string' ? sub : ''; };
function isNotLive(l: Listing): boolean {
    const categories = json(l.categories);
    return Boolean((l.flags ?? 0) & PREVIOUSLY_SHOWN) || sportsClassify.replayOrHighlights(normText(l.title)) || [subOf(l), ...(Array.isArray(categories) ? categories : [])].some(isOther);
}

/** The words any live listing may have beside its game's own and its competition's. */
const PLAIN = new Set(wordsOf(`live v vs versus at x and the of in on from hd fhd uhd 4k sport sports football soccer rugby league basketball baseball hockey netball cricket
    motorsport motorsports motor auto racing match game regular season premiership championship world series mens formula grand prix gp race`));
const SESSION = wordsOf('qualifying sprint shootout free practice 1 2 3'), ROUND = wordsOf('grand semi qualifying elimination preliminary final');
const LEAGUE_WORDS: Record<string, string[]> = { NASCAR: ['cup'], IndyCar: ['ntt'] };
const ROUND_RE = /(?:^| )(?:(?:round|rd|week|wk) ?|r)(\d{1,2})(?= |$)/, FINAL_RE = /(?:^| )(?:(?:qf|ef|sf|pf|(?:semi|qualifying|elimination|preliminary) final) ?[1-4]?|(?:grand )?final)(?= |$)/;
/** The finals a text names, and which are played in each week of a competition's finals: the AFL's have a wildcard round first (from 2026). */
const FINALS: [RegExp, string][] = ([['wild ?card(?: round)?', 'wildcard'], ['(?:qualifying finals?|qf) ?[1-4]?', 'qualifying'], ['(?:elimination finals?|ef) ?[1-4]?', 'elimination'],
    ['quarter ?finals?', 'quarter'], ['(?:semi ?finals?|sf) ?[1-4]?', 'semi'], ['(?:preliminary finals?|pf) ?[1-4]?', 'preliminary'], ['(?:grand )?final', 'last']] as const)
    .map(([words, name]) => [new RegExp(`(?:^| )(?:${words})(?= |$)`, 'g'), name]);
const FINALS_WEEKS: Record<string, string[][]> = {
    AFL: [['wildcard'], ['qualifying', 'elimination'], ['semi'], ['preliminary'], ['last']],
    NRL: [['qualifying', 'elimination'], ['semi'], ['preliminary'], ['last']]
};
const OTHER_WEEKS = [...Array(3).fill(['wildcard', 'qualifying', 'elimination', 'quarter', 'semi', 'preliminary']), ['last']] as string[][]; // whichever: not the last one before week 4
const FINALS_WEEK_RE = /(?:^| )finals (?:week|wk) ?(\d+)(?= |$)/;
function finalsIn(said: string): string[] {
    const found: string[] = [];
    for (const [re, name] of FINALS) said = said.replace(re, () => { found.push(name); return ' '; });
    return found;
}
/** Do these words name a round or final the fixtures say the game is not in? Not when either says none. */
function isOtherRound(g: OfficialGame, said: string): boolean {
    const stage = normText(g.stage);
    if (!stage) return false;
    const week = FINALS_WEEK_RE.exec(stage)?.[1], named = finalsIn(said), saidWeek = FINALS_WEEK_RE.exec(said)?.[1];
    const inRound = /^(?:round|week) (\d+)$/.exec(stage)?.[1], round = ROUND_RE.exec(said.replace(FINALS_WEEK_RE, ' '));
    if (inRound) return round ? Number(round[1]) !== Number(inRound) : Boolean(named.length || saidWeek);
    if (saidWeek && week && Number(saidWeek) !== Number(week)) return true;
    if (week && round && !/w/.test(round[0])) return true; // "Round 5" is the season's; "Week 1" may be the finals'
    const its = week ? (FINALS_WEEKS[g.league] ?? OTHER_WEEKS)[Number(week) - 1] ?? [] : finalsIn(stage);
    return its.length > 0 && named.length > 0 && !named.some(n => its.includes(n));
}
const without = (said: string, phrase: string): string => (phrase ? ` ${said} `.replaceAll(` ${phrase} `, '  ').trim() : said);

/**
 * Does a title say this game and nothing else? One word that is not the game's, its competition's or a plain one ("Greatest", "Truck", "Tracker",
 * "(R)", "Delayed", another year or race length) and it may be another programme. One naming no teams must name the game's race, session or
 * round, and no round the fixtures say it is not in.
 */
function isOnlyOf(g: OfficialGame, title: string): boolean {
    const league = sportsClassify.LEAGUES.find(l => l.name === g.league), names = [g.league, ...(league?.aliases ?? [])].map(normText).sort((a, b) => b.length - a.length);
    const place = g.circuit as { name?: unknown; city?: unknown; country?: unknown } | null | undefined, stage = normText(g.stage), year = new Date(g.start).getUTCFullYear();
    const isMatch = fixtureListings.oneMatch(g), teams = sportsClassify.parseTitle(title).teams;
    let said = wordsOf(title).join(' ');
    const round = ROUND_RE.test(said), final = FINAL_RE.test(said), inRound = /^(?:round|week) \d+$/.test(stage);
    if (isMatch) {
        if (isOtherRound(g, said)) return false;
        if (!teams && !(round ? inRound : final) && !(stage && ` ${said} `.includes(` ${stage} `))) return false;
        for (const re of [ROUND_RE, FINAL_RE]) said = said.replace(re, ' ');
    }
    // its whole name first: a main race may be named by what names a lesser class too ("Xfinity 500")
    said = without(said, wordsOf(g.title).join(' '));
    if (!isMatch && OTHER_RE.test(said)) return false;
    for (const name of names) said = without(said, name);
    const own = new Set([...wordsOf(g.title, place?.name, place?.city, place?.country, g.venue?.name, g.venue?.city, g.competition, g.stage, year, ...g.competitors.flatMap(c => [c.name, ...c.aliases, c.abbreviation, c.shortName])),
        ...(isMatch ? (teams ? [...ROUND, 'finals'] : ROUND) : SESSIONS.has(g.league) ? SESSION : []), ...(LEAGUE_WORDS[g.league] ?? []), ...(sportsClassify.WOMENS_LEAGUES.has(g.league) ? ['women', 'womens'] : []),
        ...(g.league === 'F1' ? wordsOf(...sportsClassify.f1PlaceNames(g.title)) : [])]);
    const left = said.split(' ').filter(Boolean);
    return (g.league === 'F1' ? sportsClassify.f1PlaceWords(left) : left).every(w => PLAIN.has(w) || own.has(w));
}

/** The sides a subtitle names, by the part of it that has them ("Geelong v Hawthorn, live from the MCG"). "At" makes a match-up only in American sport: elsewhere it is a place. */
const AMERICAN = new Set(['NFL', 'NBA', 'WNBA', 'NBA G League', 'MLB', 'NHL', 'MLS']);
const sidesIn = (g: OfficialGame, sub: string) => sportsClassify.parseTitle(sub.replace(/[,;()]|\b(?:live|from)\b/gi, ' | ').replace(/\sat\s/gi, AMERICAN.has(g.league) ? ' v ' : ' | ')).teams;
/** Is a side, as a title has it, this competitor: nothing but its words, or its name with more after it ("Geelong Cats")? Never "North Melbourne" for Melbourne. */
function isSide(side: { tokens: string[] }, c: OfficialGame['competitors'][number]): boolean {
    const names = [c.name, ...(c.aliases ?? []), c.abbreviation, c.shortName].map(n => wordsOf(n).join(' ')).filter(Boolean), words = new Set(names.join(' ').split(' '));
    return side.tokens.every(t => words.has(t)) || names.some(n => `${side.tokens.join(' ')} `.startsWith(`${n} `));
}
/** The years a text names, a season's both ("2026/27"). */
function yearsIn(text: string): Set<number>[] {
    return [...text.matchAll(/(?<!\d)((?:19|20)\d\d)(?:\s?[-/／–]\s?((?:19|20)?\d\d))?(?!\d)|['’](\d\d)(?!\d)/g)].map(([, from, to, short]) => {
        if (short) return new Set([1900 + Number(short), 2000 + Number(short)]);
        const first = Number(from), last = to ? Number(to.length === 2 ? from!.slice(0, 2) + to : to) : first;
        return new Set(last === first + 1 ? [first, last] : [first]);
    });
}
/** A result: "Collingwood d Brisbane". */
/** A numbered season is a show's, or an old one's: "Season 25". */
const SEASON_RE = /(?:^| )season (\d{1,2})(?= |$)/;
const RESULT_RE = /[a-z] (?:d|def|defeated|beat) [a-z]/;
const SESSION_NAMES = /^(?:race|qualifying|sprint|sprint qualifying|practice(?: \d)?)$/;
/** Does a listing's subtitle name another year, competition, match, round or session than the game's? What it says of a repeat is isNotLive's. */
function saysAnother(g: OfficialGame, sub: string): boolean {
    const said = wordsOf(sub).join(' '), league = sportsClassify.detectLeague(sub), year = new Date(g.start).getUTCFullYear();
    if (!said) return false;
    const season = SEASON_RE.exec(said)?.[1];
    if (RESULT_RE.test(said) || (season && Number(season) !== year % 100) || (league && league !== g.league) || yearsIn(sub).some(years => !years.has(year))) return true;
    const sides = sidesIn(g, sub), [a, b] = g.competitors;
    if (sides && !(fixtureListings.oneMatch(g) && a && b && ((isSide(sides[0], a) && isSide(sides[1], b)) || (isSide(sides[0], b) && isSide(sides[1], a))))) return true;
    if (fixtureListings.oneMatch(g)) return isOtherRound(g, said);
    const its = sportsClassify.parseSession(normText(g.session))?.id ?? 'race', named = sportsClassify.parseSession(said.replace(/(?:^| )(?:grand prix|gp)(?= |$)/g, ' '))?.id;
    return Boolean(named && SESSION_NAMES.test(named) && named !== its && !(named === 'practice' && its.startsWith('practice')));
}

const STAGE = new Set(wordsOf('season round rd week wk game match day race qualifying grand final finals semi preliminary elimination quarter the from v vs live'));
/**
 * Is a subtitle only an old season's name, with a round, a final or the game's own names at most? Not when it says more, as a live game's
 * may ("2023 Grand Final rematch", "World Test Championship 2024-26"), nor a year to come ("2030 World Cup Qualifying") or a club's own ("Como 1907").
 */
function isOldSeason(g: OfficialGame, sub: string): boolean {
    const own = new Set(wordsOf(g.league, g.title, g.session, ...g.competitors.flatMap(c => [c.name, ...(c.aliases || [])]))), year = new Date(g.start).getUTCFullYear();
    const said = wordsOf(sub), last = Math.max(...said.flatMap((w, i) => (/^(?:19|20)\d\d$/.test(w) ? [Number(w), ...(/^\d\d$/.test(said[i + 1] ?? '') ? [Number(w.slice(0, 2) + said[i + 1])] : [])] : [])));
    return Number.isFinite(last) && last >= 1950 && year - last > 1 && said.every(w => /^\d+$/.test(w) || STAGE.has(w) || own.has(w));
}

/**
 * #680: does the guide now say that what is in the booking's slot is a repeat? Only by what no live game's listing says, as its end would
 * be lost: a season two or more back (one is often named by the year it began in) and nothing else (isOldSeason), and never another round,
 * which guides have wrong. One
 * noted from its listing (`noted`) also by the guide's own mark or category. Not when the guide has nothing there.
 */
export function isNoLonger(s: ScheduledRow, id: string, noted: boolean): boolean {
    const db = getDb(), guide = tvgIdFor(db, s), g = officialGames.game(id);
    if (!guide) return false;
    const its = db.prepare<[string, number], Listing>('SELECT title, start_time AS start, end_time AS end, categories, flags, data FROM epg_live WHERE channel_id = ? AND start_time = ?').all(guide, s.program_start)
        .filter(l => normTitle(l.title) === normTitle(s.title));
    const marked = (l: Listing): boolean => {
        const categories = json(l.categories);
        return Boolean((l.flags ?? 0) & PREVIOUSLY_SHOWN) || (Array.isArray(categories) && categories.some(isOther));
    };
    return its.length > 0 && its.every(l => REPEAT_FIRST_RE.test(subOf(l)) || REPEAT_RE.test(normText(subOf(l))) || Boolean(g && isOldSeason(g, subOf(l))) || (noted && marked(l)));
}

const sidesOf = (g: OfficialGame): string => g.competitors.map(c => String(c.id ?? c.name)).sort().join('|');
/** Another game of the competition begins in the slot too, and the listing's words do not say which it is of. */
function isShared(g: OfficialGame, slot: Slot, title: string, games: OfficialGame[]): boolean {
    const named = Boolean(sportsClassify.parseTitle(title).teams);
    return games.some(o => o.id !== g.id && o.league === g.league && !officialGames.isOff(o.state) && o.start >= slot.start && o.start < slot.end && (!named || sidesOf(o) === sidesOf(g)));
}

/** The one game a booking's listing is of, or null. */
async function gameOfSlot(s: ScheduledRow, now: number): Promise<OfficialGame | null> {
    if (!sportsFixtures.enabled()) return null;
    const slot = slotOf(s), listing = listingIn(s);
    if (!listing) return null;
    const { title } = listing;
    const games = officialGames.games(now, GAME_AHEAD_MS), fits = (g: OfficialGame): boolean => isOne(g) && isOpen(g) && shows(g, slot);
    if (!games.some(fits)) return null; // most bookings: the event list is not asked for
    const events = (await sportsEvents.eventsFor({ now, reach: true, unlisted: true, current: true })).events.filter(ev => ev.end > slot.start - AROUND_MS && ev.start < slot.end + AROUND_MS);
    const its = events.filter(ev => (ev.channels || []).some(ch => { const t = timesOf(ev, ch); return isOn(s, ch) && t.start === slot.start && t.end === slot.end; }));
    if (its.length !== 1 || (its[0]!.kind && its[0]!.kind !== 'event')) return null;
    const { joined, loose } = await fixtureListings.listingsOf(games, events as (SportEvent & { league: string })[]);
    const of = games.filter(g => joined.get(g.id)?.some(ev => ev === its[0]));
    if (of.length !== 1 || (loose as Set<SportEvent>).has(its[0]!) || !fits(of[0]!) || !isOnlyOf(of[0]!, title) || saysAnother(of[0]!, subOf(listing)) || isShared(of[0]!, slot, title, games)) return null;
    // a later listing of the game on this channel, by another title: this one is a part of it, and must not record on into that
    const later = joined.get(of[0]!.id)!.some(ev => (ev.channels || []).some(ch => isOn(s, ch) && timesOf(ev, ch).start > slot.start));
    return later ? null : of[0]!;
}

async function link(id: number, now: number): Promise<ScheduledRow | null> {
    const asked = scheduledDb.getById(id);
    if (!isFree(asked)) return null;
    const found = await gameOfSlot(asked, now);
    if (!found) return null;
    // as they are now: a viewer, a rule, a sync or the fixtures may have changed them meanwhile
    return getDb().transaction((): ScheduledRow | null => {
        const s = scheduledDb.getById(id), g = officialGames.game(found.id);
        if (!isFree(s) || !g || !isOpen(g) || g.start !== found.start) return null;
        const { start } = slotOf(s);
        if (s.source_id !== asked.source_id || s.channel_item_id !== asked.channel_item_id || s.channel_stable_id !== asked.channel_stable_id || start !== asked.program_start) return null;
        const listing = listingIn(s);
        if (!listing || !isOnlyOf(g, listing.title) || saysAnother(g, subOf(listing))) return null;
        const named = gameFor(s, sportsDashboard.store().catalog()); // what its title alone says
        if (named && named.id !== g.id) return null;
        scheduledDb.setEndGame(s, g.id);
        console.log(`[Recordings] Schedule #${id} "${s.title}": its listing is of ${g.id}; it records until that ends`);
        return s;
    })();
}

/** Has the end of a booking just made or moved by hand follow the game its listing is of. -> its row, or null (no such game, or not known yet). Never throws. */
export async function linkFromGuide(id: number, { now = Date.now(), waitMs = WAIT_MS }: { now?: number; waitMs?: number } = {}): Promise<ScheduledRow | null> {
    let timer: NodeJS.Timeout | undefined;
    const linking = link(id, now).catch((e: unknown) => { console.warn(`[Recordings] Schedule #${id}: its game could not be looked up (${(e as Error).message})`); return null; });
    try { return await Promise.race([linking, new Promise<null>(resolve => { timer = setTimeout(resolve, waitMs, null); })]); } finally { clearTimeout(timer); }
}
