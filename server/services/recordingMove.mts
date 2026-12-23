/**
 * #558: a recording that went back to a provider that had dropped out, only because every other copy was busy, moves on to
 * another copy once one is free. What that provider sends since may be black, silent or a loop nobody recognised, and
 * nothing would say so; the few seconds a move costs when it was fine are accepted.
 */
import { settings as settingsDb } from '../db.mts';
import * as providerRouting from './providerRouting.mts';
import { routeFor, isRetry, freeCopy, streamKey } from './recordingRoute.mts';
import { active, closeCapture, stopStallWatch } from './recordingCapture.mts';
import type { CaptureEntry } from './recordingCapture.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

type StopTime = (schedule: ScheduledRow) => number;

/** How much of a recording must be left for a move to be worth its gap. */
export const tuning = { leftMs: 60 * 1000 };
/** Which recording moved to which stream: once each, so one that turns out bad is never moved to again. */
const moved: Set<string> = new Set();

/** On each tick: every recording on such a stream looks for a free copy. Not waited for: ending a part can take 9 s. */
export function moveToCopies(stopTime: StopTime): void {
    for (const entry of active.values()) if (isRetry(entry.route, entry.route.candidates[entry.index]!)) void moveOn(entry, stopTime);
}

/** Ends the part when an ordinary copy is free: onCaptureExit then goes on there (`moveTo`), in the same recording. */
export async function moveOn(entry: CaptureEntry, stopTime: StopTime): Promise<void> {
    const { schedule, recordingId } = entry, own = entry.route.candidates[entry.index]!;
    const stays = (): boolean => !!entry.moveTo || entry.stopRequested || !!entry.leaveForRestart || entry.stalled || !!entry.fastRead || !!entry.feedLost
        || active.get(schedule.id) !== entry || stopTime(schedule) - Date.now() < tuning.leftMs;
    try {
        if (stays()) return;
        const settings = await settingsDb.get(), route = await routeFor(schedule, entry.route.candidates);
        const copy = freeCopy(route, settings, c => streamKey(c) !== streamKey(own) && providerRouting.onlyDropped(c) && !moved.has(`${recordingId}|${streamKey(c)}`));
        if (!copy || stays()) return;
        moved.add(`${recordingId}|${streamKey(copy)}`);
        entry.moveTo = copy;
        stopStallWatch(entry);
        console.warn(`[Recordings] #${recordingId}: ${copy.providerName} is free; it goes on there, not on ${own.providerName}, which had dropped out`);
        await closeCapture(entry);
    } catch (err) { console.error(`[Recordings] #${recordingId} could not look for a free copy: ${(err as Error).message}`); }
}
