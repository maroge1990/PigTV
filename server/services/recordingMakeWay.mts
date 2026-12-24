// A join (recordingsDb.joins: a rule's, of a broadcast it found on air) is recorded only while nothing else is, one at a time, so PigTV
// records everything else exactly as if there were none. Never loads the engine.
import { recordings as recordingsDb, scheduled as scheduledDb } from '../db/recordingsDb.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import { active } from './recordingCapture.mts';
import { recordingWindow } from './recordingWindow.mts';
import { inJoinsWay, saidUnbooked, setScheduleStatus, stopTimeOf, unbook } from './recordingSchedules.mts';

/** The captures under way that are no join's. */
export function othersActive() {
    const joins = scheduledDb.joins();
    return [...active].filter(([id]) => !joins.has(id)).map(([, entry]) => entry);
}

/** #12: how many provider connections the active recordings hold (recordings on one shared ingest are one). A join's is there for any other. */
export function recordingConnections(): number {
    const keys = new Set();
    let own = 0;
    for (const entry of othersActive()) {
        if (entry.ingestKey) keys.add(entry.ingestKey); else own++;
    }
    return keys.size + own;
}

/** When the last of the running recordings on this shared ingest ends, as the database has it now. */
export function sharedUntil(key: string): number {
    return Math.max(0, ...othersActive().filter(entry => entry.ingestKey === key).map(({ schedule }) => stopTimeOf(scheduledDb.getById(schedule.id) || schedule)));
}

/** How long before another recording is due a join ends: two ticks and the time a capture can take to close. */
const LEAD_MS = 45 * 1000;
const ending = new Set<number>();
/**
 * Before anything is started: a join under way is stopped (`stop`), and what it has is kept, once any other recording is on or nearly
 * due; `ended` is called when it has closed. One not started is taken back unless it would have the time to itself, for its rule to
 * make again when it would. -> whether one is still ending: its connection is not free yet.
 */
export function makeWay(now: number, stop: (id: number) => Promise<void>, ended: () => void): boolean {
    for (const id of scheduledDb.joins()) {
        if (ending.has(id)) continue;
        const join = scheduledDb.getById(id)!, on = join.status === 'recording';
        const other = on ? inJoinsWay(now + LEAD_MS, id, true) : inJoinsWay(recordingWindow(join).stopsAt, id);
        if (!other) continue;
        if (!on) { if (unbook(id, join.rule_id)) saidUnbooked(join, join.rule_id, `broadcast on air is left for “${other.title}”`); continue; }
        console.log(`[Recordings] Schedule #${id}: it joined a broadcast on air, and ends for schedule #${other.id}`);
        ending.add(id);
        void end(id, other, stop).catch((err: Error) => console.warn(`[Recordings] Schedule #${id}: it did not make way (${err.message})`))
            .finally(() => { ending.delete(id); if (scheduledDb.getById(id)?.status !== 'recording') ended(); });
    }
    return ending.size > 0;
}
async function end(id: number, other: ScheduledRow, stop: (id: number) => Promise<void>): Promise<void> {
    for (const r of recordingsDb.listBySchedule(id)) if (r.status === 'recording') recordingsDb.markPartial(r.id, 0);
    await stop(id);
    if (scheduledDb.getById(id)?.status === 'completed') setScheduleStatus(id, 'completed', { error: `Stopped early: “${other.title}” was due to record.` });
}
