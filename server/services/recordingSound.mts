/**
 * #549: a recording whose stream stamps its Dolby sound with a clock of its own. The sound gets its right speed (soundClock.mts), but such a
 * stream also sends it far from its picture, so the recording moves to another copy of the channel when one is free (D-91).
 */
import { settings as settingsDb } from '../db.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import { SoundClock } from './soundClock.mts';
import { routeFor, noteWrongSound, betterSound } from './recordingRoute.mts';
import type { Candidate } from './recordingRoute.mts';
import { failoverTuning, active, askToStop } from './recordingCapture.mts';
import type { CaptureEntry } from './recordingCapture.mts';

type StopTime = (schedule: ScheduledRow) => number;

/** What a part's shared feed goes through on its way to ffmpeg; any feed without the fault passes as it is. */
export function soundClockFor(entry: CaptureEntry, candidate: Candidate, stopTime: StopTime): SoundClock {
    return new SoundClock(() => {
        const on = entry.route.multi ? ` (${candidate.providerName})` : '';
        console.warn(`[Recordings] #${entry.recordingId}: the provider${on} stamps its Dolby sound with a clock of its own; it is timed by the picture`);
        entry.wrongSound = true;
        noteWrongSound(candidate);
        setImmediate(moveForSound, entry, stopTime); // not from inside the stream
    });
}

/**
 * A running part whose stream has wrong sound ends for another copy, when one is free (onCaptureExit then goes on there). Asked when it is
 * found, and each tick. With none free it stays: poor sound is better than no recording.
 */
export async function moveForSound(entry: CaptureEntry, stopTime: StopTime): Promise<void> {
    const { schedule } = entry;
    const stays = (): boolean => !entry.wrongSound || !entry.route.multi || !!entry.moving || entry.stopRequested || !!entry.leaveForRestart || active.get(schedule.id) !== entry ||
        Date.now() - (entry.segmented.movedAt ?? 0) < failoverTuning.moveEveryMs || Date.now() >= stopTime(schedule) - failoverTuning.endGraceMs;
    if (stays()) return;
    try {
        const settings = await settingsDb.get(), route = await routeFor(schedule, entry.route.candidates);
        if (stays() || !betterSound(route, settings)) return;
        entry.moving = true;
        console.warn(`[Recordings] #${entry.recordingId} moves to another copy of its channel: its sound does not match its picture`);
        askToStop(entry);
    } catch (err) { console.error(`[Recordings] #${entry.recordingId} could not look for better sound: ${(err as Error).message}`); }
}
