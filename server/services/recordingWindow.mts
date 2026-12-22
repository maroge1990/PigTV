/**
 * A scheduled recording's time window (start, floor, stop), split out of recordingGuideEnd.mts so the playback core
 * (streamCoordinator.js) and the recording engine can read it without loading Sport: recordingGuideEnd.mts matches
 * schedules to fixture games through the score collector, and the window itself needs only the overrun cap.
 * recordingGuideEnd.mts re-exports these, so its callers are unchanged.
 */
import { OVERRUN_MAX } from './sportOverrun.mts';

/** The columns of a schedule its window is worked out from. */
export interface WindowRow { program_start: number; program_end: number; pre_buffer_min?: number | null | undefined; post_buffer_min?: number | null | undefined; event_stop?: number | null | undefined }

/** Padding in minutes. SQLite keeps text in these columns too (a default saved as "5"): its leading number counts, as in SQL. */
const minutesOf = (v: unknown): number => { const n = typeof v === 'number' ? v : parseFloat(String(v)); return Number.isFinite(n) ? n : 0; };

/** Where a schedule's window ends without its event: the guide end + post-padding. */
const floorOf = (s: WindowRow): number => s.program_end + minutesOf(s.post_buffer_min) * 60000;

/**
 * Where a schedule stops, the one reading of it (the hard stop, the stop checks, `stopsAt`): its event stop, never
 * before the floor and (0442, 0440 Codex round 1, medium) never past the CURRENT floor + OVERRUN_MAX, so a guide
 * correction downwards cannot leave a stop decided against a later floor beyond the cap.
 */
function stopOf(s: WindowRow): number {
    const floor = floorOf(s);
    return Number.isFinite(s.event_stop) && s.event_stop! > floor ? Math.min(s.event_stop!, floor + OVERRUN_MAX) : floor;
}

/**
 * A scheduled recording's time window, the one owner of it in JS: `startsAt` (guide start less the start-early),
 * `floor` (guide end + post-padding) and `stopsAt` (stopOf: the event stop, capped). No query repeats
 * it: a reader lists the schedules (scheduled.listUpcoming) and asks here.
 */
function recordingWindow(s: WindowRow): { startsAt: number; floor: number; stopsAt: number } {
    return { startsAt: s.program_start - minutesOf(s.pre_buffer_min) * 60000, floor: floorOf(s), stopsAt: stopOf(s) };
}

export {
    floorOf, stopOf, recordingWindow
};
