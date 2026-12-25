/**
 * #625: a game or race booked from the guide (POST /recordings/schedule without a `gameId`) is linked to its official game, so it records
 * until that ends (recordingGuideEnd) and follows it when it is moved (recordingGuideStart). A wrong link is worse than none: it would
 * record on for hours, and a rule would take the game as booked. So only where the listing in the booking's exact channel and slot is
 * joined to one game, as for a rule, shows that game live, and nothing says otherwise. The booking is made first, whatever comes of this.
 */
import { getDb } from '../db/sqlite.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import { bareChannelId } from './channelIds.mts';
import * as fixtureListings from './fixtureListings.mts';
import { showsGame } from './homeBroadcast.mts';
import * as individual from './sportIndividual.mts';
import * as officialGames from './officialGames.mts';
import { gameFor } from './recordingGuideEnd.mts';
import { noteAiring, normTitle, tvgIdFor } from './recordingGuideStart.mts';
import { linkGame } from './recordingSchedules.mts';
import { GAME_AHEAD_MS, sportsEvents } from './ruleShared.mts';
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
const isFree = (s: ScheduledRow | null): s is ScheduledRow => !!s && ['scheduled', 'waiting', 'recording'].includes(s.status) && !s.cancelling && s.rule_id === null && !scheduledDb.gameOf(s);

/** The title the guide has in the booking's slot now, when that is what was booked, no repeat, and does not go on in the next listing; else null. */
function listedTitle(s: ScheduledRow): string | null {
    const db = getDb(), guide = tvgIdFor(db, s), { start, end } = slotOf(s);
    if (!guide) return null;
    const same = db.prepare<[string, number, number], { title: string; start: number; end: number }>(`SELECT title, start_time AS start, end_time AS end FROM epg_live
        WHERE channel_id = ? AND start_time BETWEEN ? AND ?`).all(guide, start, end + PART_MS).filter(r => normTitle(r.title) === normTitle(s.title));
    const title = same.find(r => r.start === start && r.end === end)?.title;
    if (!title || same.some(r => r.start > start)) return null;
    const said = sportsClassify.parseTitle(title);
    return said.replayWord || said.highlightsWord ? null : title;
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
    const slot = slotOf(s), title = listedTitle(s);
    if (!title) return null;
    const games = officialGames.games(now, GAME_AHEAD_MS), fits = (g: OfficialGame): boolean => isOne(g) && isOpen(g) && shows(g, slot);
    if (!games.some(fits)) return null; // most bookings: the event list is not asked for
    const events = (await sportsEvents.eventsFor({ now, reach: true, unlisted: true, current: true })).events.filter(ev => ev.end > slot.start - AROUND_MS && ev.start < slot.end + AROUND_MS);
    const its = events.filter(ev => (ev.channels || []).some(ch => { const t = timesOf(ev, ch); return isOn(s, ch) && t.start === slot.start && t.end === slot.end; }));
    if (its.length !== 1 || (its[0]!.kind && its[0]!.kind !== 'event')) return null;
    const { joined, loose } = await fixtureListings.listingsOf(games, events as (SportEvent & { league: string })[]);
    const of = games.filter(g => joined.get(g.id)?.some(ev => ev === its[0]));
    if (of.length !== 1 || (loose as Set<SportEvent>).has(its[0]!) || !fits(of[0]!) || isShared(of[0]!, slot, title, games)) return null;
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
        const { start, end } = slotOf(s);
        if (s.source_id !== asked.source_id || s.channel_item_id !== asked.channel_item_id || s.channel_stable_id !== asked.channel_stable_id || start !== asked.program_start || !listedTitle(s)) return null;
        // the game has a booking already: one game, one (#329); this one was asked for too, and stays as it was booked
        if (scheduledDb.findActiveByGame(g.id, start, end, id)) return null;
        const named = gameFor(s, sportsDashboard.store().catalog()); // what its title alone says
        if (named && named.id !== g.id) return null;
        const linked = linkGame(s, g.id);
        noteAiring(getDb(), linked);
        console.log(`[Recordings] Schedule #${id} "${s.title}": its listing is of ${g.id}; it records until that ends`);
        return linked;
    })();
}

/** Links a booking just made by hand to the game its listing is of. -> the row as it is now linked, or null (none, or not known yet). Never throws. */
export async function linkFromGuide(id: number, { now = Date.now(), waitMs = WAIT_MS }: { now?: number; waitMs?: number } = {}): Promise<ScheduledRow | null> {
    let timer: NodeJS.Timeout | undefined;
    const linking = link(id, now).catch((e: unknown) => { console.warn(`[Recordings] Schedule #${id}: its game could not be looked up (${(e as Error).message})`); return null; });
    try { return await Promise.race([linking, new Promise<null>(resolve => { timer = setTimeout(resolve, waitMs, null); })]); } finally { clearTimeout(timer); }
}
