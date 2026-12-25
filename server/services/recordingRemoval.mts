/**
 * How a schedule is cancelled and a recording deleted: what runs for it is stopped first, then its rows and its files go.
 * The engine's own steps are handed in by wire(), at the engine's load: this module never requires the engine.
 */
import path from 'node:path';
import { scheduled as scheduledDb, recordings as recordingsDb } from '../db/recordingsDb.mts';
import { getDb } from '../db/sqlite.mts';
import * as streamCoordinator from './streamCoordinator.mts';
import * as shareFs from './shareFs.mts'; // #8: file calls on the recordings share, off the event loop
import { compressionTargetPath, nativePlaybackTargetPath, ownNativePath, verifiedNativeFiles } from './recordingMedia.mts';
import * as segments from './recordingSegments.mts';
import * as owners from './recordingOwners.mts'; // R5-D1: recordings being deleted, for every job
import { withImage } from './recordingRows.mts';
import { active } from './recordingCapture.mts';
import * as recordingThumbs from './recordingThumbs.mts';
import { setScheduleStatus, unbook, saidUnbooked } from './recordingSchedules.mts';
import type { ShareError } from './shareFs.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { CaptureEnd, Continuation } from './recordingCapture.mts';
import type { Coordinator } from './recordingRoute.mts';

const coordinator = streamCoordinator as unknown as Coordinator;

/** The engine's steps: a running capture's stop, the end of one between parts, and those two lists. */
export interface EngineSteps {
    stopRecording(scheduledId: number, reasonStatus?: string): Promise<void>;
    endSegmentCapture(scheduleId: number, recordingId: number, opts?: CaptureEnd): void;
    continuations: Map<number, Continuation>;
    unended: Map<number, { recordingId: number; opts: CaptureEnd }>;
}
let stopRecording: EngineSteps['stopRecording'], endSegmentCapture: EngineSteps['endSegmentCapture'];
let continuations: EngineSteps['continuations'], unended: EngineSteps['unended'];
function wire(steps: EngineSteps): void { ({ stopRecording, endSegmentCapture, continuations, unended } = steps); }

/** #220: a recording or schedule that is not there: the route answers 404 (the text stays, C-M). */
const notFound = (message: string) => Object.assign(new Error(message), { status: 404 });

/** What a cancel was shown for: the channel (its stable id wins over its place in the list) and the airing. */
export interface ExpectedBooking { sourceId: number; channelItemId: string; stableId: string | null; programStart: number }

/** A cancel that changes nothing (409): `code` says why, `scheduleStatus` what the schedule is now. */
const refuse = (message: string, code: string, scheduleStatus: string) => Object.assign(new Error(message), { status: 409, code, scheduleStatus });

/** Whether a schedule is still the booking the viewer saw: a move to another channel or airing keeps its id. */
function isExpected(row: ScheduledRow, expect: ExpectedBooking): boolean {
    const sameChannel = expect.stableId && row.channel_stable_id ? row.channel_stable_id === expect.stableId : row.channel_item_id === expect.channelItemId;
    return row.source_id === expect.sourceId && sameChannel && row.program_start === expect.programStart;
}

/**
 * Cancel (or, for a failed or missed one, delete) a schedule. #347: an active one is marked `cancelling` at once, before
 * anything is awaited, so while its recording stops a new request for the same programme or game makes a new schedule
 * (never this one, which the cancel then ends), and nothing starts it; a cancel that fails clears the mark (its status is
 * unchanged), as does one that finishes. `notStarted` and `expect` are the caller's conditions: they are checked with
 * nothing awaited before the mark, so neither a start nor a move can come between. `byViewer`: someone asked for it, which
 * is kept with the mark, for the rules.
 */
async function cancelScheduled(id: number, { cancelOnly = false, notStarted = false, expect = null, byViewer = false }: { byViewer?: boolean; cancelOnly?: boolean; notStarted?: boolean; expect?: ExpectedBooking | null } = {}) {
    const schedule = scheduledDb.getById(id);
    if (!schedule) throw notFound('Scheduled recording not found');
    // 1.18.0 (Codex R1, high): a cancel only (an app's held Undo) never deletes a problem and its failed files.
    if (cancelOnly && (schedule.status === 'failed' || schedule.status === 'missed')) {
        throw refuse('That recording has already ended.', 'ended', schedule.status);
    }
    if (expect && !isExpected(schedule, expect)) throw refuse('That recording has moved to another channel or time.', 'moved', schedule.status);
    if (notStarted && schedule.status === 'recording') throw refuse('That recording has already started.', 'started', schedule.status);
    const marked = ['scheduled', 'waiting', 'recording'].includes(schedule.status) && scheduledDb.setCancelling(id, true);
    try {
        if (marked && byViewer) scheduledDb.setViewerNo(id, true);
        return await cancelMarked(id, schedule);
    } finally {
        if (marked) scheduledDb.setCancelling(id, false);
        if (marked && byViewer && scheduledDb.getById(id)?.status !== 'cancelled') scheduledDb.setViewerNo(id, false);
    }
}

/**
 * #377: a rule's booking, not started, whose game is off, or is played at another time (`why`; recordingRules): cancelled, no longer the rule's, and every rule's hit on it cleared (no viewer cancelled it), so the
 * game is booked afresh. One transaction (Codex round 1): a
 * restart between a cancel and its clean-up would leave it looking like a viewer's no to the game. -> whether it was
 */
function cancelOffBooking(id: number, ruleId: number | null, why = 'game is off'): boolean {
    const row = unbook(id, ruleId);
    if (row) saidUnbooked(row, ruleId, why);
    return Boolean(row);
}

async function cancelMarked(id: number, schedule: ScheduledRow) {

    if (schedule.status === 'recording' && active.has(id)) {
        await stopRecording(id, 'cancelled');
    } else if (schedule.status === 'recording' && continuations.has(id)) {
        // 0177: between parts (waiting for a free provider): nothing is running.
        const cont = continuations.get(id);
        continuations.delete(id);
        // R3: what a segmented one recorded so far is still made into its MP4.
        endSegmentCapture(id, cont!.resume.recordingId);
        setScheduleStatus(scheduledDb.getById(id) || schedule, 'cancelled');
    } else if (schedule.status === 'recording' && schedule.recording_id &&
               recordingsDb.getById(schedule.recording_id)?.segment_state === 'capturing') {
        // 0490 Codex round 1 (medium): a segmented one the shutdown left to resume (nothing runs for it now):
        // what it recorded is still made into its MP4, as for one between epochs.
        endSegmentCapture(id, schedule.recording_id);
        setScheduleStatus(scheduledDb.getById(id) || schedule, 'cancelled');
    } else if (schedule.status === 'scheduled' || schedule.status === 'waiting') {
        // A waiting recording is one held back for a viewer: cancelling it must also
        // withdraw the prompt that asks that viewer to stop watching.
        setScheduleStatus(schedule, 'cancelled');
        coordinator.clearPrompt(id);
    } else if (schedule.status === 'failed' || schedule.status === 'missed') {
        // 0207: a problem listed under "Recent problems" is deleted, not cancelled (it has
        // nothing left to cancel). Its failed recordings - a part that never got going, or a
        // partial file - go with it, files and all, through deleteRecording so the file family
        // is cleared the same way; a part that completed (an earlier one of a failover) is a
        // real recording and stays.
        for (const rec of recordingsDb.listBySchedule(id)) {
            if (rec.status === 'failed') await deleteRecording(rec.id);
        }
        scheduledDb.delete(id);
        return { deleted: true };
    }
    const after = scheduledDb.getById(id);
    return withImage(after && { ...after, cancelling: null }); // the answer is the cancel done
}

/**
 * #151: one deletion per recording at a time: a second request for it joins the first (two
 * interleaving file loops could remove a name a new recording was given in between).
 */
const deleting: Map<number, Promise<void>> = new Map(); // recording id -> its deletion
const guarded: Set<number> = new Set(); // #572: those of them that only go ahead while it is not recording
function deleteRecording(id: number, { unlessRecording = false }: { unlessRecording?: boolean } = {}): Promise<void> {
    const under = deleting.get(id);
    if (under) {
        // #572: one that was refused for recording does not answer for a plain delete that came meanwhile: that one goes ahead.
        if (unlessRecording || !guarded.has(id)) return under;
        return under.catch(err => { if ((err as { code?: string }).code !== 'recording') throw err; return deleteRecording(id); });
    }
    const run = deleteRecordingOnce(id, unlessRecording).finally(() => { deleting.delete(id); guarded.delete(id); });
    deleting.set(id, run);
    if (unlessRecording) guarded.add(id);
    return run;
}

/** Is it being recorded: its row says so, or a capture of it runs or waits to go on. */
const inProgress = (rec: { id: number; status: string }): boolean => rec.status === 'recording'
    || [...active.values()].some(e => e.recordingId === rec.id) || [...continuations.values()].some(c => c.resume.recordingId === rec.id);

async function deleteRecordingOnce(id: number, unlessRecording: boolean): Promise<void> {
    let rec = recordingsDb.getById(id);
    if (!rec) throw notFound('Recording not found');
    // #141: a share that is not answering refuses the deletion before anything of it is retired,
    // stopped or removed (its files would stay behind, unlisted, under a recording that is gone).
    // #149: before retire(), which cannot be undone: a refused deletion leaves the recording as it
    // was, its jobs still its own. What one of them published meanwhile is the row read again here.
    const first = rec.file_path || rec.segment_original;
    if (first) {
        try { await shareFs.identity(first); } catch (err) {
            if ((err as ShareError).code === 'SHARE_UNRESPONSIVE') throw new Error('The recordings folder is not responding, so the recording was not deleted. Try again once it is back.');
        }
        rec = recordingsDb.getById(id);
        if (!rec) throw notFound('Recording not found');
    }
    // #572: asked with nothing awaited before it is retired, so it cannot start recording in between.
    if (unlessRecording && inProgress(rec)) throw Object.assign(new Error('That recording is being recorded now.'), { status: 409, code: 'recording' });
    // R4-D2 (0257), R5-D1: from here, before any await, nothing being published for it - by any
    // job - may record itself or stay.
    owners.retire(id);

    // 0264: every writer of it is stopped, and has ended and removed what it made, before anything of
    // it is removed: nothing is written for it once this deletion has completed.
    await owners.stopWriters(id);
    // #378: its thumbnails (appdata; their writer has stopped above).
    await recordingThumbs.remove(id); // never throws

    // If it's still actively recording, stop it first
    for (const [scheduledId, entry] of active.entries()) {
        if (entry.recordingId === id) {
            await stopRecording(scheduledId, 'deleted');
            break;
        }
    }
    // R3: a segmented one waiting to continue is not resumed, and its appdata folder goes.
    // #285: its schedule ends as deleting it while it captures does (endSegmentCapture: completed with segments,
    // failed without), not by finishSchedule, which counts only completed rows (this one is 'recording').
    for (const [scheduledId, cont] of continuations.entries()) {
        if (cont.resume.recordingId === id) {
            continuations.delete(scheduledId);
            endSegmentCapture(scheduledId, id);
        }
    }
    for (const [scheduledId, end] of [...unended]) if (end.recordingId === id) endSegmentCapture(scheduledId, id, end.opts);
    if (rec.work_dir) await segments.removeWork(rec);
    // What the row says now (a publication that finished before the retirement may have moved it on).
    rec = recordingsDb.getById(id) || rec;
    // F1 (0242): a segmented recording's kept original, wherever it was published.
    const files = rec.segment_original ? [rec.segment_original] : [];
    if (rec.file_path) {
        // The recording and everything derived from it. The native-playback
        // remux and, when "keep original" is on, the compressed copy sit beside
        // the .mkv under names built from it; deleting only the .mkv used to
        // orphan them on disk, unlisted and uncounted.
        // 0192: and, once preparation has replaced the .mkv with "<name>.mp4", an
        // original it kept, plus any job's temporary output.
        const native = nativePlaybackTargetPath(rec.file_path);
        const base = path.join(path.dirname(rec.file_path), path.basename(rec.file_path, path.extname(rec.file_path)));
        const compressed = compressionTargetPath(rec.file_path);
        // D1 (0251): a segmented recording's "<name>.ts" may be another file; the original it owns
        // is only ever segment_original (listed above; R4-D1: never inferred from an older row).
        const ownTs = !rec.segment_name;
        files.push(rec.file_path, native, ownNativePath(rec), `${native}.partial`, compressed, `${compressed}.partial`, `${base}.mkv`, ...(ownTs ? [`${base}.ts`] : []), `${base}.mp4`);
    }
    // #141: through shareFs. A file the share stops answering on is listed (as the file it was) and
    // removed once the share answers again; the deletion goes on.
    const left: { path: string; identity: string | null }[] = [];
    for (const file of new Set(files)) {
        // #151: a name in this one's family that another recording points at is that recording's.
        // #580: what was in its work folder went with that (removeWork); a folder still there may be another recording's.
        if (rec.work_dir && file.startsWith(rec.work_dir + path.sep)) continue;
        if (owners.anothers(file, id, { exact: file === rec.file_path || file === rec.segment_original })) continue;
        let identity: string | null = null;
        try {
            identity = await shareFs.identity(file);
            if (identity === null) continue;
            await shareFs.unlink(file);
        } catch (err) {
            if ((err as ShareError).code === 'SHARE_UNRESPONSIVE') left.push({ path: file, identity });
            else console.warn('[Recordings] Failed to delete file:', (err as Error).message);
        }
        verifiedNativeFiles.delete(file);
    }
    recordingsDb.delete(id);
    // After the row: a file still listed as a recording's is never removed (recordingOwners.retryDeleted).
    if (left.length) {
        owners.deferRemoval(left, id);
        console.warn(`[Recordings] #${id}: the recordings folder stopped answering; ${left.length} file(s) will be removed once it answers again`);
    }
}

export { wire, cancelScheduled, cancelOffBooking, deleteRecording };
