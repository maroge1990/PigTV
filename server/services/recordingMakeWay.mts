// A join (recordingsDb.joins: a rule's, of a broadcast it found on air) is recorded only while nothing else is, one at a time, so PigTV
// records everything else exactly as if there were none. Never loads the engine.
import { recordings as recordingsDb, scheduled as scheduledDb } from '../db/recordingsDb.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import * as streamCoordinator from './streamCoordinator.mts';
import { active } from './recordingCapture.mts';
import { recordingWindow } from './recordingWindow.mts';
import type { Coordinator } from './recordingRoute.mts';
import { inJoinsWay, saidUnbooked, setScheduleStatus, unbook } from './recordingSchedules.mts';

const coordinator = streamCoordinator as unknown as Coordinator;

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

/** Whether a join holds a connection on this provider, which is free once another recording is due. */
export const joinHolds = (providerId: number): boolean => [...scheduledDb.joins()].some(id => active.has(id)
    && coordinator.poolOf(active.get(id)!.providerId ?? active.get(id)!.schedule.source_id) === coordinator.poolOf(providerId));

/**
 * Before anything is started: a join under way is stopped (`stop`), and what it has is kept, once any other recording is due or on; one
 * not started is taken back unless it would have the time to itself, for its rule to make again when it would.
 */
export async function makeWay(now: number, stop: (id: number) => Promise<void>): Promise<void> {
    for (const id of scheduledDb.joins()) {
        const join = scheduledDb.getById(id)!;
        try {
            const on = join.status === 'recording', other = on ? inJoinsWay(now, id, true) : inJoinsWay(recordingWindow(join).stopsAt, id);
            if (!other) continue;
            if (!on) { if (unbook(id, join.rule_id)) saidUnbooked(join, join.rule_id, `broadcast on air is left for “${other.title}”`); continue; }
            console.log(`[Recordings] Schedule #${id}: it joined a broadcast on air, and ends for schedule #${other.id}`);
            for (const r of recordingsDb.listBySchedule(id)) if (r.status === 'recording') recordingsDb.markPartial(r.id, 0);
            await stop(id);
            if (scheduledDb.getById(id)?.status === 'completed') setScheduleStatus(id, 'completed', { error: `Stopped early: “${other.title}” was due to record.` });
        } catch (err) { console.warn(`[Recordings] Schedule #${id}: it did not make way (${(err as Error).message})`); }
    }
}
