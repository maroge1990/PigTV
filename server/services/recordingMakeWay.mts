// The recordings that joined a broadcast on air (rules, ruleCandidates.onAir) give their connection to any other. Never loads the engine.
import type { Settings } from '../db.mts';
import { recordings as recordingsDb, scheduled as scheduledDb } from '../db/recordingsDb.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import * as streamCoordinator from './streamCoordinator.mts';
import { active } from './recordingCapture.mts';
import { recordingSlots } from './recordingClash.mts';
import { hasFreeWay } from './recordingRoute.mts';
import type { Coordinator } from './recordingRoute.mts';
import { setScheduleStatus } from './recordingSchedules.mts';

const coordinator = streamCoordinator as unknown as Coordinator;

/** #12: how many provider connections the active recordings hold (recordings on one shared ingest are one). */
export function recordingConnections(): number {
    const keys = new Set();
    let own = 0;
    for (const entry of active.values()) {
        if (entry.ingestKey) keys.add(entry.ingestKey); else own++;
    }
    return keys.size + own;
}

/** The joins (recordingsDb.joins) that hold a connection now. */
export const runningJoins = (): number[] => [...scheduledDb.joins()].filter(id => active.has(id) && !active.get(id)!.stopRequested);
export const poolOfJoin = (id: number): string => coordinator.poolOf(active.get(id)!.providerId ?? active.get(id)!.schedule.source_id);
/**
 * A join gives way: PigTV records a broadcast it found on air only where that costs no recording it would make without it. For
 * `schedule`, now due (or waiting to go on), the joins in its way are stopped, one at a time, until it has a connection that costs
 * nobody anything, or none is left. What they recorded is kept.
 */
export async function makeWay(schedule: ScheduledRow, settings: Settings, stop: (scheduleId: number, status: string) => Promise<void>): Promise<void> {
    if (!runningJoins().length || scheduledDb.isJoin(schedule.id)) return;
    try {
        for (;;) {
            const full = recordingConnections() >= recordingSlots(settings), { ok, pools } = await hasFreeWay(schedule, settings);
            const joins = runningJoins(), id = full ? joins[0] : ok ? undefined : joins.find(j => pools.includes(poolOfJoin(j)));
            if (id === undefined || !stillWanted(schedule.id)) return;
            console.log(`[Recordings] Schedule #${id}: it joined a broadcast on air, and gives its connection to schedule #${schedule.id}`);
            const recording = active.get(id)!.recordingId;
            if (recording) recordingsDb.markPartial(recording, 0);
            await stop(id, 'completed');
            if (scheduledDb.getById(id)?.status === 'completed') setScheduleStatus(id, 'completed', { error: `Stopped early: “${schedule.title}” needed the connection.` });
        }
    } catch (err) { console.warn(`[Recordings] Schedule #${schedule.id}: no way made (${(err as Error).message})`); } // its channel cannot be found: said where it starts
}
/** Pending, or on and waiting to go on; not being cancelled. */
const stillWanted = (id: number): boolean => { const s = scheduledDb.getById(id); return !!s && ['scheduled', 'waiting', 'recording'].includes(s.status) && !s.cancelling; };
