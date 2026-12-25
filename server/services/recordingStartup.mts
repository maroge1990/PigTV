/**
 * What a restart does to recordings (R3, 0177, 0192, #347): a recording the restart cut short is resumed in the same
 * recording, or finished, or failed; due schedules missed while the server was down are marked; jobs it interrupted go
 * back in their queues. Split out of recordingEngine.mts (audit, Dec 2026). The engine's own steps (a schedule's status,
 * finishing a segmented capture, a game's end, the stop time, the continuation it resumes from) are handed in by
 * wire(), at the engine's load: this module never requires the engine.
 */
import { MAX_TRIES } from './recordingPost.mts';
import fs from 'node:fs';
import path from 'node:path';
import { scheduled as scheduledDb, recordings as recordingsDb } from '../db/recordingsDb.mts';
import { getDb } from '../db/sqlite.mts';
import * as shareFs from './shareFs.mts';
import { compressionTargetPath, nativePlaybackTargetPath, verifiedNativeFiles } from './recordingMedia.mts';
import * as media from './recordingMedia.mts';
import { markedEnded } from './recordingPieces.mts';
import { APPDATA_WAIT } from './recordingsFolder.mts';
import * as segments from './recordingSegments.mts';
import type { Fate } from './recordingSegments.mts';
import * as owners from './recordingOwners.mts';
import { failoverTuning } from './recordingCapture.mts';
import * as recordingThumbs from './recordingThumbs.mts';
import type { ShareError } from './shareFs.mts';
import type { CaptureEnd, Continuation } from './recordingCapture.mts';
import type { RecordingRow, ScheduledRow, ScheduleStatus, StatusExtra } from '../db/recordingsDb.mts';

/** The engine's steps (see wire). */
export interface EngineSteps {
    setScheduleStatus(id: number, status: ScheduleStatus, extra?: StatusExtra): void;
    endSegmentCapture(scheduledId: number, recordingId: number, opts?: CaptureEnd): void;
    followEvent(scheduledId: number, now: number): boolean;
    stopTimeOf(schedule: ScheduledRow): number;
    continuations: Map<number, Continuation>;
}
let engine: EngineSteps | null = null;
/** The engine's steps: { setScheduleStatus, endSegmentCapture, followEvent, stopTimeOf, continuations }. */
function wire(steps: EngineSteps): void { engine = steps; }
const setScheduleStatus = (...a: Parameters<EngineSteps['setScheduleStatus']>) => engine!.setScheduleStatus(...a);
const endSegmentCapture = (...a: Parameters<EngineSteps['endSegmentCapture']>) => engine!.endSegmentCapture(...a);
const followEvent = (...a: Parameters<EngineSteps['followEvent']>) => engine!.followEvent(...a);
const stopTimeOf = (...a: Parameters<EngineSteps['stopTimeOf']>) => engine!.stopTimeOf(...a);

/** A part's folder is made before its feed is awaited, so one with nothing in it is no sign that the capture ever ran. */
function isEmpty(dir: string): boolean {
    try { return fs.readdirSync(dir).length === 0; } catch (e) { return false; }
}

/** Its window passed while appdata could not take it: failed (and notified as such), not missed. True when that was so. */
function failedForAppdata(schedule: ScheduledRow): boolean {
    if (schedule.status !== 'waiting' || !String(schedule.error || '').startsWith(APPDATA_WAIT)) return false;
    setScheduleStatus(schedule.id, 'failed', { error: `Not recorded. ${schedule.error}` });
    return true;
}

/**
 * Called once at startup. Any schedule left in status 'recording' means the
 * server process that owned its ffmpeg child is gone (container restarted,
 * crashed, etc). We can't resume the child process, so mark it interrupted -
 * the partial file (if any) is left on disk for the user to keep or delete.
 * #141: its size is read through shareFs; resolves once those parts are finished.
 */
function reconcileOnStartup(): Promise<void[]> {
    const finishing: Promise<void>[] = [];
    const fates = segments.keepStrangersApart(); // #580: first, so nothing below touches another recording's footage
    // #347 (Codex, high): a cancel the restart interrupted (still marked) is finished first, before anything resumes: the
    // person asked for it (and may have recorded the programme again meanwhile). What it recorded is kept; then every mark
    // is cleared.
    for (const schedule of scheduledDb.listCancelling()) {
        if (schedule.status === 'recording') {
            const rec = schedule.recording_id ? recordingsDb.getById(schedule.recording_id) : null;
            if (rec && rec.work_dir && rec.segment_state === 'capturing') endSegmentCapture(schedule.id, rec.id);
            else if (rec && rec.status === 'recording') finishing.push(finishInterruptedPart(rec));
        }
        if (['scheduled', 'waiting', 'recording'].includes(schedule.status)) {
            setScheduleStatus(schedule.id, 'cancelled');
            console.warn(`[Recordings] Schedule #${schedule.id} was being cancelled when the server stopped; cancelled`);
        }
    }
    scheduledDb.clearCancelling();
    const orphans = scheduledDb.findOrphanedRecording();
    for (const schedule of orphans) {
        if (resumeSegmentedOnStartup(schedule, fates)) continue;
        console.warn(`[Recordings] Schedule #${schedule.id} was mid-recording when the server last stopped; marking as failed (partial file, if any, was left on disk).`);
        if (schedule.recording_id && recordingsDb.getById(schedule.recording_id)?.status === 'recording') {
            // 0177: only a part still marked as recording. One between parts (its
            // provider died and the next had not started) is already finished, and so
            // is every earlier part: they are kept as they are.
            finishing.push(finishInterruptedPart(recordingsDb.getById(schedule.recording_id)!));
        }
        setScheduleStatus(schedule.id, 'failed', { error: 'Server restarted while this recording was in progress.' });
    }

    // A capture whose end could not be saved before the server stopped (engine: `unended`), its schedule already ended or
    // cancelled: nothing above looks at it, and what it recorded would never be finished.
    for (const rec of recordingsDb.findWithWorkDir()) {
        if (rec.segment_state !== 'capturing') continue;
        const schedule = rec.scheduled_id ? scheduledDb.getById(rec.scheduled_id) : null;
        if (schedule?.status === 'recording' && schedule.recording_id === rec.id) continue; // resumed or ended above
        console.warn(`[Recordings] #${rec.id} had ended when the server stopped, but was not finished; making the MP4 of what it recorded`);
        endSegmentCapture(rec.scheduled_id ?? 0, rec.id, { why: 'the server restarted' });
    }

    const missed = scheduledDb.findMissed(Date.now());
    for (const schedule of missed) {
        if (failedForAppdata(schedule)) continue;
        setScheduleStatus(schedule.id, 'missed', { error: 'Server was not running when this recording was due.' });
    }

    // A break-detection run did not survive the restart. A completed recording goes back to the
    // queue, unless its runs keep ending this way; one that never completed has nothing to analyse.
    try {
        for (const rec of getDb().prepare<unknown[], RecordingRow>(`SELECT * FROM recordings WHERE ad_detect_status = 'running'`).all()) {
            const spent = recordingsDb.adDetectTries(rec.id) >= MAX_TRIES;
            getDb().prepare('UPDATE recordings SET ad_detect_status = ?, ad_detect_error = ? WHERE id = ?')
                .run(rec.status !== 'completed' ? null : spent ? 'failed' : 'pending', spent ? 'The server stopped each time it was looked for' : null, rec.id);
        }
    } catch (e) { /* columns may be missing on a very old database */ }
    return Promise.all(finishing);
}

/** A part the restart left marked as recording: kept when it has a file (or the share did not answer), else failed. */
function finishInterruptedPart(rec: RecordingRow): Promise<void> {
    const endedAt = Date.now();
    return (async () => {
        // 0 when the file is missing; null when the share did not answer (#143: unknown is not
        // "nothing recorded", so the part is kept as it would be with its file there).
        const fileSize = rec?.file_path ? await shareFs.sizeOf(rec.file_path) : 0;
        recordingsDb.finish(rec.id, {
            status: (fileSize === null || fileSize > 1024) ? 'completed' : 'failed',
            ended_at: endedAt,
            file_size_bytes: fileSize,
            duration_sec: null,
            error: 'Server restarted while this recording was in progress.'
        });
        // reconcileJobsOnStartup's backfill ran before this answered.
        if (media.isPrepareQueueOn()) recordingsDb.queueNativeBackfill();
    })().catch((err: Error) => console.warn(`[Recordings] #${rec.id}: could not finish it after the restart:`, err.message));
}

/** #558: when a recording's last part was started (its `stream` note), which can be 10 s after its folder was made: its gap was noted up to then. 0: not known. */
function spawnedAt(workDir: string): number { try { return fs.statSync(path.join(workDir, 'stream')).mtimeMs; } catch (e) { return 0; } }

/**
 * R3: a segmented recording survives a restart. Its epochs are sealed (their ffmpeg is gone);
 * while its window is still open it continues in a new epoch of the same recording as soon as a
 * provider connection is free (a restart has ended every viewer's session, so usually at the
 * first tick), with the gap noted; after its window it is finished into its MP4. True when the
 * schedule was one of these. `fates` (#580): `aside`, its folder was another's, so all it had recorded is missing;
 * `unsure`, that cannot be told yet: nothing in the folder is changed or believed, and its next part waits until it can (nextEpoch).
 */
function resumeSegmentedOnStartup(schedule: ScheduledRow, fates: Map<number, Fate>): boolean {
    if (engine!.continuations.has(schedule.id)) return true; // #653: an earlier try of this start took it up; its gap is noted already
    const rec = schedule.recording_id ? recordingsDb.getById(schedule.recording_id) : null;
    if (!rec || !rec.work_dir || rec.segment_state !== 'capturing') return false;
    // #302 (Opus L2): where the gap starts, read before sealing (a seal appends to the playlist, moving its mtime). The
    // newest epoch: its playlist's last write (its last growth); one that wrote nothing (a try refused during an
    // outage, whose gap up to its start is already noted) from its folder's time, its start, and the same outage.
    let lostAt: number | null = null;
    let newGap = true;
    try {
        const last = segments.epochs(rec.work_dir).pop();
        if (last && segments.epochSegmentCount(last.dir) > 0) lostAt = fs.statSync(path.join(last.dir, 'archive.m3u8')).mtimeMs;
        else if (last) { lostAt = Math.max(fs.statSync(last.dir).mtimeMs, spawnedAt(rec.work_dir)); newGap = false; }
    } catch (e) { lostAt = null; newGap = true; /* the restart time, then */ }
    const fate = fates.get(rec.id);
    if (fate === 'aside') lostAt = rec.started_at;
    // #288 (Opus L4): an outage the restart fell in goes on from the last growth before it (the back-off's clock).
    let outageSince: number | null = null;
    if (!newGap) {
        try {
            const grown = segments.epochs(rec.work_dir).filter(e => segments.epochSegmentCount(e.dir) > 0).pop();
            outageSince = grown ? fs.statSync(path.join(grown.dir, 'archive.m3u8')).mtimeMs : lostAt;
        } catch (e) { outageSince = lostAt; }
    }
    if (fate !== 'unsure') segments.sealAll(rec.work_dir);
    const ended = fate === 'unsure' ? null : markedEnded(rec.work_dir);
    if (ended) { // it was stopped, or its time was over, and only the database did not know
        console.warn(`[Recordings] Schedule #${schedule.id} had ended when the server stopped; making the MP4 of what it recorded`);
        endSegmentCapture(schedule.id, rec.id, { ...(ended.why ? { why: ended.why } : {}), missing: ended.missing as CaptureEnd['missing'] });
        return true;
    }
    const now = Date.now();
    // #217 (0440 Codex round 1, high): its game is checked before its stored stop decides whether it resumes.
    if (followEvent(schedule.id, now)) schedule = scheduledDb.getById(schedule.id) || schedule;
    if (now < stopTimeOf(schedule) - failoverTuning.endGraceMs) {
        console.warn(`[Recordings] Schedule #${schedule.id} was recording when the server stopped; it continues in the same recording (#${rec.id})`);
        engine!.continuations.set(schedule.id, {
            schedule, lostAt: Math.min(now, lostAt ?? now), starting: false, waitingLogged: false, newGap,
            outageSince: outageSince === null ? null : Math.min(now, outageSince),
            notStarted: fate !== 'unsure' && segments.epochs(rec.work_dir).every(e => isEmpty(e.dir)),
            resume: { recordingId: rec.id, workDir: rec.work_dir, resumes: 0, why: 'the server restarted' }
        });
        return true;
    }
    console.warn(`[Recordings] Schedule #${schedule.id} was recording when the server stopped and its time is over; making the MP4 of what it recorded`);
    endSegmentCapture(schedule.id, rec.id, { why: 'the server restarted',
        missing: lostAt === null ? undefined : { stopsAt: stopTimeOf(schedule), lostAt, outageSince, newGap, why: 'the server restarted' } }); // #558
    return true;
}

/**
 * 0192: jobs cut short by the last stop go back in their queues. An interrupted
 * encode's output is removed (older versions wrote it in place, so the final name
 * may hold a truncated file), and the library recorded before preparation existed
 * is queued for it.
 * #141: those removals go through shareFs, and the queues wait for them as for the sweep (whenSwept).
 */
function reconcileJobsOnStartup(): Promise<void> {
    const interrupted = recordingsDb.requeueInterrupted();
    const oldPrepared = recordingsDb.findOldPreparedWithOriginal();
    const removals = (async () => {
        for (const rec of interrupted) {
            const target = rec.file_path ? compressionTargetPath(rec.file_path) : null;
            let cleared = true;
            for (const file of target ? [target, `${target}.partial`] : []) {
                try {
                    if (await shareFs.unlink(file)) console.warn(`[Recordings] Removed ${path.basename(file)}, left by an interrupted compression`);
                } catch (err) {
                    cleared = false; // still marked, so the next start tries again
                    console.warn(`[Recordings] Could not remove ${path.basename(file)}, left by an interrupted compression: ` +
                        ((err as ShareError).code === 'SHARE_UNRESPONSIVE' ? 'the recordings folder is not responding' : (err as ShareError).code || 'it failed'));
                }
            }
            if (cleared) recordingsDb.compressionCleared(rec.id);
        }
        // 0203: an MP4 made the old way (audio copied, never decode-checked) beside an .mkv that
        // still exists is made again; one whose .mkv is already gone can only be left as it is.
        for (const rec of oldPrepared) {
            const native = nativePlaybackTargetPath(rec.file_path);
            if (!owners.anothers(native, rec.id)) try { await shareFs.unlink(native); } catch (err) { // #555
                // Not answering: it stays as it is, and is found again at the next start.
                if ((err as ShareError).code === 'SHARE_UNRESPONSIVE') continue;
            }
            verifiedNativeFiles.delete(native);
            recordingsDb.setNativeStatus(rec.id, 'pending');
            console.log(`[Recordings] #${rec.id} will be prepared again (its audio is re-encoded since 0203)`);
        }
    })();
    // 0270: files writers of deleted recordings left when a deletion stopped waiting for them.
    // #378: thumbnail folders a crash left half made, or of recordings gone meanwhile; then the rest brought under
    // PIGTV_THUMBS_MAX_MB (appdata only).
    const thumbsReconciled = recordingThumbs.reconcile().catch(() => {});
    owners.sweepCleanup(removals).catch((err: Error) => console.warn('[Recordings] Could not remove what deleted recordings left:', err.message));
    if (media.isPrepareQueueOn()) {
        const queued = recordingsDb.queueNativeBackfill();
        if (queued) console.log(`[Recordings] ${queued} earlier recording(s) queued to be prepared for the Apple client`);
    }
    return Promise.all([removals, thumbsReconciled]).then(([r]) => r);
}

export {
    wire, failedForAppdata, reconcileOnStartup, reconcileJobsOnStartup
};
