/**
 * A scheduled recording's time window (start, floor, stop), split out of recordingGuideEnd.js so the playback core
 * (streamCoordinator.js) and the recording engine can read it without loading Sport: recordingGuideEnd.js matches
 * schedules to fixture games through the score collector, and the window itself needs only the overrun cap.
 * recordingGuideEnd.js re-exports these, so its callers are unchanged.
 */
const { OVERRUN_MAX } = require('./sportOverrun');

/** Where a schedule's window ends without its event: the guide end + post-padding. */
const floorOf = (s) => s.program_end + (s.post_buffer_min || 0) * 60000;

/**
 * Where a schedule stops, the one reading of it (the hard stop, the stop checks, `stopsAt`): its event stop, never
 * before the floor and (0442, 0440 Codex round 1, medium) never past the CURRENT floor + OVERRUN_MAX, so a guide
 * correction downwards cannot leave a stop decided against a later floor beyond the cap.
 */
function stopOf(s) {
    const floor = floorOf(s);
    return Number.isFinite(s.event_stop) && s.event_stop > floor ? Math.min(s.event_stop, floor + OVERRUN_MAX) : floor;
}

/**
 * A scheduled recording's time window, the one owner of it in JS: `startsAt` (guide start less the start-early),
 * `floor` (guide end + post-padding) and `stopsAt` (stopOf: the event stop, capped). The SQL copies (recordingsDb.js,
 * recordingGuideEnd.js's `apply`) mirror it; change one, change both.
 */
function recordingWindow(s) {
    return { startsAt: s.program_start - (s.pre_buffer_min || 0) * 60000, floor: floorOf(s), stopsAt: stopOf(s) };
}

module.exports = { floorOf, stopOf, recordingWindow };
