/**
 * D-101 (Mark, 25 Dec 2026): a rule's booking goes to its game's home broadcast (homeBroadcast.mts), once every rule of a pass has
 * booked what it would without that. The booking itself moves, so it keeps its place in a clash, and only where no booking loses
 * by it: a preference never costs a recording. One moved goes back when a booking made since would record if it did.
 */
import { getDb } from '../db/sqlite.mts';
import { settings } from '../db.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import { clashOutcome, CLASH_LIST_MAX } from './recordingClash.mts';
import { recordingWindow } from './recordingWindow.mts';
import { programmeImage, channelLogo } from './recordingRows.mts';
import { forgetGone } from './recordingRoute.mts';
import { notListed, providerOff } from './rulePairing.mts';
import * as sportsEvents from './sportsEvents.mts';
import * as schedules from './recordingSchedules.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

/** A showing a booking may move to. */
export interface Showing { sourceId: number; channelId: string; stableId: string | null; channelName: string; channelLogo: string | null; start: number; end: number }
/** A rule's booking of a game: its home broadcasts, best first, and the one it has without the preference (null: it has no other). */
export interface HomeAsk { id: number; ruleId: number; homes: Showing[]; plain: Showing | null }
const TRIES = 4; // home channels weighed for one booking

const isOn = (s: ScheduledRow, a: Showing): boolean => s.source_id === a.sourceId && (s.channel_stable_id ? s.channel_stable_id === a.stableId : s.channel_item_id === a.channelId);

/** The country of a booking's channel, when known; one in another language than its own too (it may have been booked as a home broadcast before that was read). */
export function countryOf(s: ScheduledRow): string | null {
    const ch = sportsEvents.visibleChannels(getDb(), { regions: true }).find(c => s.source_id === c.sourceId && (s.channel_stable_id ? s.channel_stable_id === c.stableId : s.channel_item_id === c.id));
    return ch?.region ?? ch?.foreignIn ?? null;
}

type Clash = ReturnType<typeof clashOutcome>;
/** The clashes of these bookings, as they are seen by a viewer (to when each is thought to stop), and as they are held on. */
function clashesOf(rows: ScheduledRow[]): Clash[] {
    const known = settings.getSync();
    return [false, true].map(hard => clashOutcome(rows, known, { hard }));
}
const losersOf = (views: Clash[]): Set<number> => new Set(views.flatMap(v => [...v.beatenBy.keys()]));

/**
 * Does booking `id` record once moved (`then`), and take no other's recording that it does not take `now` (the clashes of `rows`)? One listed
 * as beaten can still record, when any of what beats it never begins (#575). So where the moved one is in a clash, each booking that loses
 * there must be lost as it is: beaten even with all the others left out that are listed as beaten, or have lost already. (Leaving its old
 * place can let one scheduled earlier record instead of a later one, as if it had never been there: D-42.)
 */
function isSafe(id: number, rows: ScheduledRow[], now: Clash[], then: Clash[]): boolean {
    const before = losersOf(now), after = losersOf(then);
    if (after.has(id) || [...after].some(x => !before.has(x))) return false;
    const lost = new Map<number, Clash[]>();
    const isLost = (x: number, view: number): boolean => {
        if (!lost.has(x)) lost.set(x, clashesOf(rows.filter(r => r.id === x || (!before.has(r.id) && r.status !== 'waiting'))));
        return lost.get(x)![view]!.beatenBy.has(x);
    };
    return then.every(({ conflicts, beatenBy }, view) => {
        const others = conflicts.get(id) ?? [];
        return others.length < CLASH_LIST_MAX && others.every(x => !beatenBy.has(x) || isLost(x, view));
    });
}
const at = (s: ScheduledRow, a: Showing): ScheduledRow => ({ ...s, source_id: a.sourceId, channel_item_id: a.channelId, channel_stable_id: a.stableId, program_start: a.start, program_end: a.end, event_stop: null });

/** The rule's booking `s`, not yet begun, on `a` instead, with its place in a clash; false when it can't be. */
export function move(s: ScheduledRow, a: Showing, ruleId: number): boolean {
    const db = getDb();
    const done = db.transaction((): boolean => {
        const live = scheduledDb.getById(s.id);
        if (!live || !['scheduled', 'waiting'].includes(live.status) || live.cancelling || live.rule_id !== ruleId || scheduledDb.isKept(s.id)) return false;
        // where that channel is now; its slot may be another game's, and the game another booking's there
        const listed = notListed(a.sourceId) ? null : schedules.listingOf(a.sourceId, a.channelId, a.stableId);
        if (!listed) return false;
        const there = scheduledDb.findByProgram(a.sourceId, listed.itemId, a.start, a.stableId);
        if ((there && there.id !== s.id) || (live.sport_game_id && scheduledDb.findActiveByGame(live.sport_game_id, a.start, a.end, s.id))) return false;
        db.prepare(`UPDATE scheduled_recordings SET source_id = ?, channel_item_id = ?, channel_stable_id = ?, guide_id = ?, channel_name = ?, channel_logo = ?,
            program_start = ?, program_end = ?, program_end_original = NULL, event_stop = NULL, image_url = ?, status = 'scheduled', error = NULL, clash_winner = NULL WHERE id = ?`)
            .run(a.sourceId, listed.itemId, a.stableId, listed.guideId, a.channelName, channelLogo(a.channelLogo), a.start, a.end, programmeImage(a.sourceId, listed.itemId, a.start), s.id);
        db.prepare('UPDATE scheduled_recordings SET clash_winner = NULL WHERE clash_winner = ?').run(s.id); // #582: nor does any other wait for where it was
        return true;
    })();
    if (!done) return false;
    forgetGone(s.id);
    schedules.movedInGuide(s.id); // a start under way asks again
    console.log(`[Rules] Rule #${ruleId}: "${s.title}" moved from ${s.channel_name || '?'} to ${a.channelName} (home broadcast first); schedule #${s.id}`);
    return true;
}

/** When a booking of `s`'s start-early begins on `a`. */
const begins = (s: ScheduledRow, a: { start: number }): number => a.start - s.pre_buffer_min * 60e3;

/**
 * `refused`: when each broadcast on air that this pass could not join would have ended (recordingMakeWay.mts: one is recorded only while
 * nothing is due before that). -> whether one may have its time now, so another pass should follow soon.
 */
export async function settleHomes(asks: HomeAsk[], refused: number[], now: number, pause: () => Promise<void> | undefined): Promise<boolean> {
    let again = false;
    for (const { id, ruleId, homes, plain } of asks) {
        await pause();
        const rows = scheduledDb.listUpcoming(), s = rows.find(r => r.id === id);
        // nothing that could be starting now is moved, nor what is booked on a provider switched off (D-88)
        if (!s || s.status !== 'scheduled' || s.rule_id !== ruleId || begins(s, { start: s.program_start }) <= now || providerOff(s.source_id)) continue;
        const joins = scheduledDb.joins(), ends = (running: boolean): number[] => rows.filter(r => joins.has(r.id) && (r.status === 'recording') === running).map(r => recordingWindow(r).stopsAt);
        // a broadcast on air loses time to `early` that `late` would leave it: one recording, any of it; one not begun, its place
        const running = ends(true), waiting = [...ends(false), ...refused];
        const cuts = (early: number, late: number, some: number[]): boolean => some.some(end => early <= end && late > end);
        const costs = (early: number, late: number): boolean => cuts(early, late, waiting) || (early < late && running.some(end => early <= end));
        const due = begins(s, { start: s.program_start });
        let known: Clash[] | null = null;
        const before = (): Clash[] => known ??= clashesOf(rows);
        const after = (a: Showing): Clash[] => clashesOf(rows.map(r => (r.id === id ? at(r, a) : r)));
        const alone = (from: number, to: number): boolean => rows.every(r => r.id === id || recordingWindow(r).startsAt >= to || recordingWindow(r).stopsAt <= from);
        const till = (a: Showing): number => a.end + s.post_buffer_min * 60e3;
        if (homes.some(a => isOn(s, a))) {
            if (!plain || isOn(s, plain) || begins(s, plain) <= now) continue;
            const room = costs(due, begins(s, plain));
            if (!room && alone(due, recordingWindow(s).stopsAt)) continue;
            const then = after(plain);
            if (isSafe(id, rows, before(), then) && (room || losersOf(then).size < losersOf(before()).size) && move(s, plain, ruleId)) again ||= cuts(due, begins(s, plain), refused);
            continue;
        }
        for (const a of homes.filter(x => begins(s, x) > now).slice(0, TRIES)) {
            if (costs(begins(s, a), due)) continue;
            if (!alone(begins(s, a), till(a)) && !isSafe(id, rows, before(), after(a))) continue;
            if (move(s, a, ruleId)) break;
        }
    }
    return again;
}
