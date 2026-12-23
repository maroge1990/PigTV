/**
 * #549, D-91: a recording whose stream stamps its Dolby sound with a clock of its own. The sound gets its right speed (soundClock.mts), but
 * such a stream also sends it far from its picture. So one found at the very start begins again on another copy of the channel, as if that had
 * been chosen first; later it stays where it is, since copies in different formats don't join into one file.
 */
import { settings as settingsDb } from '../db.mts';
import { getDb } from '../db/sqlite.mts';
import { scheduled as scheduledDb, recordings as recordingsDb } from '../db/recordingsDb.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import * as segments from './recordingSegments.mts';
import { setScheduleStatus } from './recordingSchedules.mts';
import { SoundClock } from './soundClock.mts';
import { routeFor, noteWrongSound, hasGoodCopy } from './recordingRoute.mts';
import type { Candidate } from './recordingRoute.mts';
import { active, closeCapture, stopStallWatch } from './recordingCapture.mts';
import type { CaptureEntry } from './recordingCapture.mts';

type StopTime = (schedule: ScheduledRow) => number;

/** How long after its start a recording may begin again (what it has is thrown away), and how much of it must be left. */
export const tuning = { withinMs: 20 * 1000, leftMs: 2 * 60 * 1000 };
/** Schedules that began again: once each, whatever the copy turns out to be. */
const begunAgain: Set<number> = new Set();

/** What a part's shared feed goes through on its way to ffmpeg; any feed without the fault passes as it is. */
export function soundClockFor(entry: CaptureEntry, candidate: Candidate, stopTime: StopTime): SoundClock {
    let told = false;
    return new SoundClock((first) => {
        if (!told) {
            told = true;
            const on = entry.route.multi ? ` (${candidate.providerName})` : '';
            console.warn(`[Recordings] #${entry.recordingId}: the provider${on} stamps its Dolby sound with a clock of its own; it is timed by the picture`);
        }
        if (!first) return; // a second track, which the finished file leaves out
        noteWrongSound(candidate);
        setImmediate(lookForAnother, entry, stopTime); // not from inside the stream
    });
}

/** Ends a recording that has just started when another copy of its channel is free: onCaptureExit then begins it again (beginAgain). */
export async function lookForAnother(entry: CaptureEntry, stopTime: StopTime): Promise<void> {
    const { schedule } = entry;
    const stays = (): boolean => !entry.route.multi || entry.segmented.epoch > 1 || entry.stopRequested || !!entry.leaveForRestart || active.get(schedule.id) !== entry ||
        begunAgain.has(schedule.id) || Date.now() - entry.spawnedAt > tuning.withinMs || stopTime(schedule) - Date.now() < tuning.leftMs ||
        // another recording reads this feed, or waits for a turn: beginning again could lose the place
        [...active.values()].some(e => e !== entry && e.ingestKey && e.ingestKey === entry.ingestKey) || scheduledDb.listUpcoming().some(s => s.status === 'waiting');
    try {
        if (stays()) return;
        const settings = await settingsDb.get(), route = await routeFor(schedule);
        if (stays() || !hasGoodCopy(route, settings)) return;
        begunAgain.add(schedule.id);
        entry.beginAgain = true;
        stopStallWatch(entry);
        console.warn(`[Recordings] #${entry.recordingId} begins again on another copy of its channel: its sound does not match its picture`);
        await closeCapture(entry);
    } catch (err) { console.error(`[Recordings] #${entry.recordingId} could not look for better sound: ${(err as Error).message}`); }
}

/** Its capture has ended: the recording goes, and its schedule is due again. False when the schedule is no longer recording. */
export async function beginAgain(entry: CaptureEntry): Promise<boolean> {
    const { id } = entry.schedule, rec = recordingsDb.getById(entry.recordingId);
    if (!rec || scheduledDb.getById(id)?.status !== 'recording') return false;
    getDb().transaction(() => { // both or neither: a kill between them would leave a schedule nothing starts
        recordingsDb.delete(rec.id);
        setScheduleStatus(id, 'scheduled', { recording_id: null });
    })();
    await segments.removeWork(rec);
    return true;
}
