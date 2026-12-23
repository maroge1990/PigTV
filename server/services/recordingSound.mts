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
import * as owners from './recordingOwners.mts';
import { setScheduleStatus } from './recordingSchedules.mts';
import { SoundClock } from './soundClock.mts';
import { checkRecordingsFolder } from './recordingsFolder.mts';
import { minFreeGBOf } from './recordingFolderHealth.mts';
import { routeFor, noteWrongSound, hasGoodCopy } from './recordingRoute.mts';
import type { Candidate } from './recordingRoute.mts';
import { active, closeCapture, stopStallWatch } from './recordingCapture.mts';
import type { CaptureEntry } from './recordingCapture.mts';
import type { Settings } from '../db.mts';

type StopTime = (schedule: ScheduledRow) => number;

/** How long after its start a recording may begin again (what it has is thrown away), and how much of it must be left. */
export const tuning = { withinMs: 20 * 1000, leftMs: 2 * 60 * 1000 };
/** Schedules that began again: once each, whatever the copy turns out to be. The last one is stored too, for a restart in those seconds. */
const begunAgain: Set<number> = new Set();
const LAST_KEY = 'begun_again';
const hasBegunAgain = (id: number): boolean => begunAgain.has(id) || getDb().prepare('SELECT 1 FROM meta WHERE key = ? AND value = ?').get(LAST_KEY, String(id)) !== undefined;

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

/** Whether appdata would take a start now: that needs the whole minimum free, a running recording only half of it. */
function roomToStart(settings: Settings): boolean {
    return checkRecordingsFolder(segments.workRoot(), minFreeGBOf(settings)).ok && !segments.folderProblem();
}

/** Ends a recording that has just started when another copy of its channel is free and no other booking needs that one: onCaptureExit then begins it again (beginAgain). */
export async function lookForAnother(entry: CaptureEntry, stopTime: StopTime): Promise<void> {
    const { schedule } = entry;
    const stays = (): boolean => !entry.route.multi || entry.segmented.epoch > 1 || entry.stopRequested || !!entry.leaveForRestart || active.get(schedule.id) !== entry ||
        hasBegunAgain(schedule.id) || Date.now() - entry.spawnedAt > tuning.withinMs || stopTime(schedule) - Date.now() < tuning.leftMs ||
        // another recording reads this feed, or waits for a turn: beginning again could lose the place
        [...active.values()].some(e => e !== entry && e.ingestKey && e.ingestKey === entry.ingestKey) || scheduledDb.listUpcoming().some(s => s.status === 'waiting');
    try {
        if (stays()) return;
        const settings = await settingsDb.get(), route = await routeFor(schedule);
        if (stays() || !hasGoodCopy(route, settings, schedule) || !roomToStart(settings)) return;
        begunAgain.add(schedule.id);
        entry.beginAgain = true;
        stopStallWatch(entry);
        console.warn(`[Recordings] #${entry.recordingId} begins again on another copy of its channel: its sound does not match its picture`);
        await closeCapture(entry);
    } catch (err) { console.error(`[Recordings] #${entry.recordingId} could not look for better sound: ${(err as Error).message}`); }
}

/** Its capture has ended: the recording goes, and its schedule is due again. False when it no longer records, or its end came near: it then keeps what it has. */
export function beginAgain(entry: CaptureEntry, stopTime: StopTime): boolean {
    const rec = getDb().transaction(() => { // both or neither: a kill between them would leave a schedule nothing starts
        const now = scheduledDb.getById(entry.schedule.id), row = recordingsDb.getById(entry.recordingId);
        if (!row || !owners.owned(row.id) || now?.status !== 'recording' || now.cancelling || stopTime(now) - Date.now() < tuning.leftMs) return null;
        recordingsDb.delete(row.id);
        setScheduleStatus(now, 'scheduled', { recording_id: null });
        getDb().prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(LAST_KEY, String(now.id));
        return row;
    }).immediate();
    if (!rec) return false;
    segments.removeWork(rec).catch((err: Error) => console.warn(`[Recordings] The first start of #${rec.id} is still in appdata: ${err.message}`));
    return true;
}
