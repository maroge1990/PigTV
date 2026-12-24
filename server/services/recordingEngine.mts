/**
 * DVR Recording Engine
 *
 * A persistent, server-side scheduler + ffmpeg process manager for EPG-based
 * scheduled recordings. This is intentionally separate from transcodeSession.js:
 * that module serves short-lived per-viewer HLS sessions tied to a browser tab,
 * while this one runs independently of any client connection (recordings must
 * keep going whether or not anyone is watching, and must resume correctly
 * across container restarts as long as the schedule itself is still in the future).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from './childSpawn.mts';
import * as db from '../db.mts';
import { getUserAgent } from '../db.mts';
import { scheduled as scheduledDb, recordings as recordingsDb, initSchema } from '../db/recordingsDb.mts';
import { getDb } from '../db/sqlite.mts';
import * as streamCoordinator from './streamCoordinator.mts';
import { formatLocalStamp, sanitizeForFs } from './recordingNames.mts';
import { stripUrls } from '../redact.mts'; // #315: logged and stored error texts carry no host or port
import { checkRecordingsFolder, checkRecordingsFolderAsync, refusalMessage, appdataWait, TINY_FS_BYTES } from './recordingsFolder.mts';
import * as shareFs from './shareFs.mts'; // #8: file calls on the recordings share, off the event loop
import * as routing from './providerRouting.mts';
import * as transcodeSession from './transcodeSession.mts';
// Split out in the simplification build: making recordings playable (media) and what runs
// after one (post); jobs is what each is busy with. Everything is re-exported below.
import * as media from './recordingMedia.mts';
import { getFreeSpaceGB } from './recordingMedia.mts';
import { processAdDetectionQueue } from './recordingPost.mts';
import { jobs } from './recordingJobs.mts';
import * as segments from './recordingSegments.mts';
import { footageLeft, markEnded } from './recordingPieces.mts'; // R3: segmented recordings
import * as owners from './recordingOwners.mts'; // R5-D1: recordings being deleted, for every job
import { recordingWindow } from './recordingWindow.mts';
import { recordingSlots } from './recordingClash.mts'; // #12, D-42: who records when schedules clash
import { withChannelLogo, withImage, withTeams } from './recordingRows.mts'; // R6, #217: rows as the API lists them
import * as folderHealth from './recordingFolderHealth.mts'; // 0157
import { soundClockFor, beginAgain } from './recordingSound.mts'; // #549
import * as sharedIngest from './ingest.mts'; // Wave 5: shared ingest (docs/SHARED-INGEST.md)
// Split out in the audit (Dec 2026): which provider a recording uses (route), a running capture's watch and stop
// (capture), and what a restart does (startup).
import { bookingWaits, resolveStreamUrl, routeFor, nextWay, noteRead, onFailed, refusedRetry, connectionFor, ingestKeyOf, liveIngestFor, recordingWouldUse, feedFor, chooseProvider, keyToJoin,
    announceProviderFor, finiteAnswers, noteStream, waitsForChannel, ruledOut, sparedBy, CHANNEL_GONE, lookForChannels, noChannel, hasFreeWay } from './recordingRoute.mts';
import { failoverTuning, fastReadTuning, stopTuning, active, stallWatchdogs, askToStop, watchForStall, stopStallWatch, fastReadOf,
    checkFastRead, closeCapture, exitHandled,
    captureEndWhy, heldAgainst, localFault, removeEmpty, dropFileTail, slatePart, noteSegmentGap, noteMissingEnd, endInOutage, retryDue, noteLateStart, movedFrom } from './recordingCapture.mts';
import { moveToCopies } from './recordingMove.mts'; // #558
import * as startup from './recordingStartup.mts';
import { reconcileOnStartup, reconcileJobsOnStartup } from './recordingStartup.mts';
// How a recording or its schedule is cancelled or deleted.
import * as removal from './recordingRemoval.mts';
import { cancelOffBooking } from './recordingRemoval.mts';
// How a schedule is made, listed, changed and settled against its clashes.
import * as schedules from './recordingSchedules.mts';
import { setScheduleStatus, stillPending, stopTimeOf, clashReason, CLASH_PREFIX, choiceEpoch, movedInGuide, waitsToSpare, holds, holderOf } from './recordingSchedules.mts';
import * as notify from './notify.mts';
import * as recordingThumbs from './recordingThumbs.mts';
import * as recordingRules from './recordingRules.mts';
import * as recordingGuideEnd from './recordingGuideEnd.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import type { ShareError } from './shareFs.mts';
import type { Settings } from '../db.mts';
import type { RecordingRow, ScheduledRow, ScheduleStatus, StatusExtra } from '../db/recordingsDb.mts';
import type { CaptureEntry, Continuation, CaptureEnd, EpochStart, EpochState, FeedLost, ShortRun, StartChoice, StartOptions, StartOwner } from './recordingCapture.mts';
import type { Game, GuideMove, ScoreStore } from './recordingGuideEnd.mts';
import type { Candidate, Choice, Coordinator, Feed, Ingest, Lease, Route, Router } from './recordingRoute.mts';
import type { WindowRow } from './recordingWindow.mts';

const coordinator = streamCoordinator as unknown as Coordinator;
const providerRouting = routing as unknown as Router;
const ingest = sharedIngest as unknown as Ingest;
const { providerFailureIn } = transcodeSession;

const TICK_INTERVAL_MS = 15 * 1000;
const STDERR_TAIL_LINES = 40;

let tickTimer: NodeJS.Timeout | null = null;
let tickRunning = false;
jobs.capturing = () => active.size; // capture outranks every recording job
// 0177: schedules whose provider died mid-recording and whose next part is waiting
// for a free connection. Still `recording`; retried every tick until the stop time.
// scheduledId -> { schedule, lostAt, starting, waitingLogged } (lostAt: when the recording last grew, #302)
const continuations: Map<number, Continuation> = new Map();
// Captures that are over but whose end could not be written (a database error), by schedule: tried again every tick.
const unended: Map<number, { recordingId: number; opts: CaptureEnd }> = new Map();

async function getSettings(): Promise<Settings> {
    return db.settings.get();
}

/**
 * The configured recordings folder, creating it if needed - but (0157) only the
 * final path segment, and only when its parent already exists. `mkdirSync`'s
 * `recursive: true` used to create every missing segment, which meant a stale
 * Docker bind mount (the share never actually attached, so the mount point is
 * simply an empty directory on the container's own filesystem) got a real
 * folder tree written straight into it - recordings then "succeeded" onto
 * ephemeral container storage, not the network share, and vanished on the next
 * restart with no error at all. Refusing to create anything above the final
 * folder turns that into a clear, immediate failure instead.
 */
async function getRecordingsRoot(): Promise<string> {
    const settings = await getSettings();
    const root = settings.recordingsPath || '/app/recordings';
    // #8: through shareFs, so a hung share is an error here, not a frozen server.
    try {
        if (!(await shareFs.exists(root))) {
            const parent = path.dirname(root);
            if (!(await shareFs.exists(parent))) {
                throw new Error(`The recordings folder's parent does not exist: ${parent}. Is the share mounted?`);
            }
            // 0160: nor inside a disconnected share's empty mount point, which exists
            // but sits on a tiny tmpfs (Unraid's /mnt/remotes).
            const fsInfo = await shareFs.statfs(parent).catch((e: ShareError) => { if (e.code === 'SHARE_UNRESPONSIVE') throw e; return null; });
            if (fsInfo && fsInfo.totalBytes < TINY_FS_BYTES) {
                throw new Error(`The recordings folder isn't reachable: ${root} does not exist and ${parent} is not on a real volume. Is the network share connected?`);
            }
            await shareFs.mkdir(root);
        }
    } catch (err) {
        if ((err as ShareError).code === 'SHARE_UNRESPONSIVE') throw new Error(`The recordings folder is not responding: ${root}. Is the network share's server up?`);
        throw err;
    }
    return root;
}

/**
 * True when there is enough room to start or continue recording.
 * `factor` lets the mid-recording check use a lower bar than the pre-flight
 * one, so an in-progress recording is not killed the moment it dips under the
 * threshold that would have blocked a new one.
 */
function hasFreeSpace(dir: string, minGB: number, factor = 1): { ok: boolean; freeGB: number | null } {
    const freeGB = getFreeSpaceGB(dir);
    if (freeGB === null) return { ok: true, freeGB: null };
    return { ok: freeGB >= (minGB * factor), freeGB };
}

// #12: why a due recording waits for the recording slot, and why it was missed if it never got one.
const SLOT_REASON = 'Another recording is using the recording slot.';
const SLOT_MISSED = 'Other recordings used the connections for recording for the whole programme.';

/** #12: how many provider connections the active recordings hold (recordings on one shared ingest are one). */
function recordingConnections(): number {
    const keys = new Set();
    let own = 0;
    for (const entry of active.values()) {
        if (entry.ingestKey) keys.add(entry.ingestKey); else own++;
    }
    return keys.size + own;
}

/** #12, #133: the ingest key of an active recording this schedule would join at no cost (keyToJoin), else null. */
const sharedRecordingKey = (schedule: ScheduledRow, settings: Settings): Promise<string | null> =>
    keyToJoin(schedule, settings, new Set([...active.values()].map(entry => entry.ingestKey).filter(Boolean)));

/** When the last of the running recordings on this shared ingest ends. Joins aside: one gives way, so its connection is no other's to count on. */
function sharedUntil(key: string): number {
    const joins = scheduledDb.joins();
    return Math.max(0, ...[...active.values()].filter(entry => entry.ingestKey === key && !joins.has(entry.schedule.id)).map(entry => currentStopTime(entry.schedule)));
}

function listActive() {
    // 0173: each with the provider whose connection it holds, for the coordinator's
    // pools - the one it was started on, else its schedule's source.
    // 0177: a schedule waiting for a free connection to continue in its next part
    // holds no connection, so it is not listed.
    return scheduledDb.findActive().filter(row => !continuations.has(row.id) && !unended.has(row.id)).map(row => {
        const entry = active.get(row.id);
        return { ...row, providerId: entry && entry.providerId !== undefined ? entry.providerId : (row.source_id ?? null),
            ...(entry && entry.ingestKey ? { ingestKey: entry.ingestKey } : {}) }; // Wave 5: one connection per shared ingest
    });
}

/**
 * Stop a recording because a viewer asked for the stream.
 *
 * Finalises rather than discards: whatever was captured is kept and flagged
 * partial, so the Recordings list can explain itself. The schedule is marked
 * completed, not cancelled — it did record, just not all of it.
 */
async function stopForViewer(scheduleId: number | string): Promise<boolean> {
    const id = Number(scheduleId);
    if (!active.has(id)) return false;

    console.log(`[Recordings] Stopping recording for schedule #${id}: a viewer asked for the stream`);
    const entry = active.get(id);
    if (entry && entry.recordingId) {
        recordingsDb.markPartial(entry.recordingId, 0);
    }
    await stopRecording(id, 'completed');
    setScheduleStatus(id, 'completed', {
        error: 'Stopped early: the provider stream was needed for live viewing.'
    });
    coordinator.clearPrompt(id);
    return true;
}

/** The joins (recordingsDb.joins) that hold a connection now. */
const runningJoins = (): number[] => [...scheduledDb.joins()].filter(id => active.has(id) && !active.get(id)!.stopRequested);
const poolOfJoin = (id: number): string => coordinator.poolOf(active.get(id)!.providerId ?? active.get(id)!.schedule.source_id);
/**
 * A join gives way: PigTV records a broadcast it found on air only where that costs no recording it would make without it. For
 * `schedule`, now due (or waiting to go on), the joins in its way are stopped, one at a time, until it has a connection that costs
 * nobody anything, or none is left. What they recorded is kept.
 */
async function makeWay(schedule: ScheduledRow, settings: Settings): Promise<void> {
    if (!runningJoins().length || scheduledDb.isJoin(schedule.id)) return;
    try {
        for (;;) {
            const full = recordingConnections() >= recordingSlots(settings), { ok, pools } = await hasFreeWay(schedule, settings);
            const joins = runningJoins(), id = full ? joins[0] : ok ? undefined : joins.find(j => pools.includes(poolOfJoin(j)));
            if (id === undefined || !stillWanted(schedule.id)) return;
            console.log(`[Recordings] Schedule #${id}: it joined a broadcast on air, and gives its connection to schedule #${schedule.id}`);
            const recording = active.get(id)!.recordingId;
            if (recording) recordingsDb.markPartial(recording, 0);
            await stopRecording(id, 'completed');
            if (scheduledDb.getById(id)?.status === 'completed') setScheduleStatus(id, 'completed', { error: `Stopped early: “${schedule.title}” needed the connection.` });
        }
    } catch (err) { console.warn(`[Recordings] Schedule #${schedule.id}: no way made (${(err as Error).message})`); } // its channel cannot be found: said where it starts
}
/** Pending, or on and waiting to go on; not being cancelled. */
const stillWanted = (id: number): boolean => { const s = scheduledDb.getById(id); return !!s && ['scheduled', 'waiting', 'recording'].includes(s.status) && !s.cancelling; };

/**
 * Every recording, as its rows. 0177 (additive): each part of a recording that
 * continued on another provider is its own item, with `part` and `provider_id`
 * (columns) and `provider_name` - the provider's name only, never its address.
 */
function listRecordings(userId: number | string | null = null) {
    const rows = recordingsDb.listAll();
    let names = new Map();
    try {
        // I-4 (#273): the sources' one parsed list (db.sources.listParsed); an unreadable row is unnamed.
        names = new Map(db.sources.listParsed().map(s => [Number(s.id), s.name || null]));
    } catch (e) { /* no names: null */ }
    // 0207: this login's resume position and watched flag on every row (0 / false for none).
    const positions = userId === null || userId === undefined ? new Map() : recordingsDb.positionsFor(userId);
    let gameIds = new Map();
    try { gameIds = scheduledDb.gameIds(); } catch (e) { /* no links: null */ }
    return withTeams(rows.map(withImage).map(r => ({
        ...r,
        // #345: the sport game (a C-R card's `id`) this recording was made for (its own, else its schedule's), else null
        gameId: r.gameId || gameIds.get(r.scheduled_id) || null,
        // R3: an in-progress segmented recording can be played from the start (GET /:id/watch).
        watch_live: segments.isWatchable(r),
        position_sec: positions.get(r.id)?.position_sec ?? 0,
        watched: positions.get(r.id)?.watched ?? false,
        provider_name: r.provider_id === null || r.provider_id === undefined ? null : (names.get(Number(r.provider_id)) ?? null)
    }))); // 1.3.1 (C-M): a game recording names its two sides ()
}

// DVR-4 (0232): bumped by stopAllActive (shutdown); a start that began before it does not spawn.
let stopAllGeneration = 0;

async function startRecording(schedule: ScheduledRow, choice: StartChoice | null = null): Promise<void> {
    // R11: the connection lease chooseProvider's verdict carries; start binds or releases it.
    const lease = choice && choice.verdict ? choice.verdict.lease || null : null;
    // 0177: tick() chose the provider (chooseProvider); anyone else gets the first candidate.
    let route = choice && choice.route;
    if (!route) {
        try {
            route = await routeFor(schedule);
        } catch (err) {
            coordinator.releaseLease(lease);
            // 1077 (#329, Codex round 1 on 1.6.2, high): the schedule may have moved (or been cancelled) while this start
            // awaited admission; a failure to resolve the channel it no longer names is not its failure: the next tick
            // starts the moved row.
            const now = stillPending(schedule.id);
            if (!now || movedFrom(now, schedule)) {
                console.log(`[Recordings] Schedule #${schedule.id}: moved or cancelled while it got ready; its old channel's failure is dropped`);
                return;
            }
            if (bookingWaits(now)) return; // its channel is moving to another provider: tried again next tick
            console.error(`[Recordings] Could not resolve stream for schedule ${schedule.id}:`, (err as Error).message);
            setScheduleStatus(now, 'failed', { error: (err as Error).message }, { pendingOnly: true });
            return;
        }
    }
    return start(schedule, route, choice ? choice.index : 0, {
        lease,
        mustJoin: choice ? choice.mustJoin || null : null,
        joinId: choice ? choice.joinId ?? null : null,
        epoch: choice ? choice.epoch : undefined
    });
}

/** Start a recording on candidate `index` of `route` (startLeased), its lease given back unless it started. */
async function start(schedule: ScheduledRow, route: Route, index: number, opts: StartOptions): Promise<void> {
    // R11: whatever happens, a lease this start was given is either bound to the running recording
    // (and released when its ffmpeg exits) or given back here - never left to expire.
    let started = false;
    try {
        started = await startLeased(schedule, route, index, opts);
    } finally {
        if (!started) coordinator.releaseLease(opts.lease);
    }
}

/**
 * DVR-4 (0232): is a start that has been awaiting (settings, the folder, the shared feed) still
 * wanted? Not after the schedule was cancelled or deleted, its connection taken by a viewer, or
 * stopAllActive (shutdown) - and never for a schedule that is already running.
 */
function startStillWanted(schedule: ScheduledRow, owner: StartOwner): boolean {
    const { lease, generation } = owner;
    if (generation !== stopAllGeneration) return false;
    // 0411 (0410 Codex round 1, high): someone chose another schedule while this one was starting: go on only if it
    // still wins (waiting again otherwise, with the winner named).
    if (owner.epoch !== undefined && owner.epoch !== choiceEpoch) {
        const winner = holderOf(schedule.id, db.settings.getSync());
        if (winner) {
            console.log(`[Recordings] Schedule #${schedule.id}: another schedule was chosen while it started; waiting`);
            waitForSlot(schedule, clashReason(winner), winner.id);
            return false;
        }
        owner.epoch = choiceEpoch;
    }
    if (lease && !coordinator.leaseAlive(lease)) {
        console.log(`[Recordings] Schedule #${schedule.id}: its connection was taken before it started; waiting`);
        return false;
    }
    if (active.has(schedule.id)) return false;
    const now = scheduledDb.getById(schedule.id);
    if (!now || (now.status !== 'scheduled' && now.status !== 'waiting') || now.cancelling) return false; // #347: nor one being cancelled
    // #329: moved to another channel or programme while it got ready (moveScheduled): the next tick starts the new one.
    // The stable identity too (Codex sign-off, high): a sync can hand A's pos_N to B, so a move to B can keep the item.
    if (movedFrom(now, schedule)) {
        console.log(`[Recordings] Schedule #${schedule.id}: moved while it got ready; started again from the new channel`);
        return false;
    }
    // #377 (Codex round 1, high): its game was postponed while it got ready: cancelled here and now (round 2, high)
    if (recordingRules.offBooking(now)) {
        try { cancelOffBooking(now.id, now.rule_id); } catch (err) { console.warn(`[Recordings] Schedule #${now.id} not cancelled:`, (err as Error).message); }
        console.log(`[Recordings] Schedule #${schedule.id}: its game was called off while it got ready; not started`);
        return false;
    }
    // 0445 (Codex 0444 round 1, high): its start-early was cut while it got ready (editScheduled), so it is not due yet.
    if (recordingWindow(now).startsAt > Date.now()) {
        console.log(`[Recordings] Schedule #${schedule.id}: its start moved later while it got ready; not started yet`);
        return false;
    }
    return true;
}

/** DVR-4: an abandoned start gives back the feed it was handed (the caller releases its lease). */
/**
 * #133: a start let past the recording slot because it joins a running recording's ingest must get exactly that
 * feed; otherwise it would open a connection of its own, so it goes back to waiting for the slot.
 */
function joinedAsPromised(schedule: ScheduledRow, owner: StartOwner, feed: Feed | null, candidate: Candidate): boolean {
    if (!owner.mustJoin) return true;
    if (feed && ingestKeyOf(candidate) === owner.mustJoin) return true;
    leaveFeed(feed);
    waitForSlot(schedule);
    return false;
}

function waitForSlot(schedule: ScheduledRow, reason = SLOT_REASON, winnerId: number | null = null): void {
    const now = scheduledDb.getById(schedule.id) || schedule;
    if (now.status !== 'waiting' || now.error !== reason || (now.clash_winner ?? null) !== winnerId) {
        // #347 (Codex): never a cancelled (or cancelling, or started) schedule back to waiting
        setScheduleStatus(now, 'waiting', { error: reason, clash_winner: winnerId }, { pendingOnly: true });
    }
}
/** Can appdata take a recording now (its folders too, tried before any feed is opened)? If not, the schedule waits and is asked again each tick (told once). */
function appdataReady(schedule: ScheduledRow, settings: Settings): boolean {
    const minFreeGB = folderHealth.minFreeGBOf(settings);
    try { fs.mkdirSync(segments.workRoot(), { recursive: true }); } catch (e) { /* reported by the check */ }
    const check = checkRecordingsFolder(segments.workRoot(), minFreeGB);
    const folderProblem = check.ok ? segments.folderProblem() : null;
    if (folderProblem) Object.assign(check, { ok: false, problem: folderProblem });
    if (check.ok) return true;
    const why = appdataWait(check, minFreeGB);
    const now = stillPending(schedule.id);
    if (!now) return false;
    waitForSlot(now, why, now.clash_winner ?? null);
    coordinator.pausePrompt(now.id); // a viewer already asked would stop for nothing; Keep watching still counts
    if (now.error !== why) {
        console.error(`[Recordings] Schedule #${schedule.id} is due but waits: ${refusalMessage(check, segments.workRoot(), minFreeGB)}`);
        try { notify.recordingWaitsForDisk(now.title, why); } catch (e) { /* best-effort (R11) */ }
    }
    return false;
}
function leaveFeed(feed: Feed | null): void {
    if (feed) { try { feed.leave(); } catch (e) { /* gone */ } }
}
function abandonStart(schedule: ScheduledRow, feed: Feed | null): false {
    leaveFeed(feed);
    console.log(`[Recordings] Schedule #${schedule.id}: not started (cancelled, taken or shutting down while it got ready)`);
    return false;
}

/**
 * Check the folder, create the recording's one row and start its first epoch; false when it was not started. Segments go to appdata, so it is the appdata folder that must
 * be usable and have room; the share is only needed at the end (a share that is down now is logged, and the MP4 waits).
 */
async function startLeased(schedule: ScheduledRow, route: Route, index: number, { lease = null, mustJoin = null, joinId = null, epoch }: StartOptions): Promise<boolean> {
    const owner: StartOwner = { lease, generation: stopAllGeneration, mustJoin, epoch };
    const settings = await getSettings();
    // A viewer that forced the stream while this start was getting ready took the lease with it:
    // the connection is theirs, so this recording waits for the next tick instead.
    if (!startStillWanted(schedule, owner)) return false;
    if (!appdataReady(schedule, settings)) return false;
    const minFreeGB = folderHealth.minFreeGBOf(settings);
    try {
        const root = await getRecordingsRoot();
        const share = await checkRecordingsFolderAsync(root, minFreeGB); // #8
        if (!share.ok) console.warn(`[Recordings] Schedule #${schedule.id} records into appdata; ${refusalMessage(share, root, minFreeGB)} (the MP4 waits until it is usable)`);
    } catch (err) {
        console.warn(`[Recordings] Schedule #${schedule.id} records into appdata; ${(err as Error).message} (the MP4 waits until it is usable)`);
    }

    const candidate = route.candidates[index]!;
    // #519: a viewer being let in may take this connection: nothing is opened, nor captured, before that is decided.
    await coordinator.takeoverDecided(lease);
    if (!startStillWanted(schedule, owner) || ruledOut(schedule, candidate)) return false; // #581: not even a connection for a rejected link
    const feed = await feedFor(settings, candidate, route, schedule, joinId); // Wave 5
    await coordinator.takeoverDecided(lease);
    if (!startStillWanted(schedule, owner) || ruledOut(schedule, candidate)) return abandonStart(schedule, feed);
    // Let in to join a feed that has gone since: it has no connection of its own, so the next tick asks for one.
    if (joinId !== null && !feed) {
        waitForSlot(schedule, 'Waiting: the connection it was going to share has closed', schedule.clash_winner ?? null);
        return false;
    }
    if (!joinedAsPromised(schedule, owner, feed, candidate)) return false;
    // Its row and its schedule in one write: a failure leaves neither, and the next tick starts it again.
    const create = getDb().transaction(() => {
        const made = createRecording(schedule, candidate);
        setScheduleStatus(schedule.id, 'recording', { recording_id: made.id });
        return made;
    });
    let recording: RecordingRow;
    try { recording = create(); } catch (err) { leaveFeed(feed); throw err; }
    const workDir = recording.work_dir!;
    coordinator.clearPrompt(schedule.id);
    if (lease) coordinator.bindLeaseToRecording(lease, recording.id);
    try {
        spawnEpoch(schedule, settings, { recordingId: recording.id, workDir, route, index, lease, resumes: 0, feed });
    } catch (err) { // its folder could not be made (appdata filled up), say: it goes on as after an outage
        if (active.has(schedule.id)) throw err;
        leaveFeed(feed);
        console.error(`[Recordings] Recording #${recording.id} could not start its capture (${(err as Error).message}); tried again next tick`);
        resumeLater(schedule, { recordingId: recording.id, workDir, resumes: 0, why: 'the capture could not start', before: route.candidates }, Date.now(), true);
        return false;
    }
    return true;
}

/** Queue a recording whose capture is not running to go on in a new epoch (continuePart), or to end once its time is over. */
function resumeLater(schedule: ScheduledRow, resume: Continuation['resume'], lostAt = Date.now(), notStarted = false): void {
    continuations.set(schedule.id, { schedule, lostAt, starting: false, waitingLogged: false, newGap: true, outageSince: lostAt, lastTryAt: Date.now(), notStarted, resume });
}

/** The recording's one row, with its folder in appdata named (not made yet). */
function createRecording(schedule: ScheduledRow, candidate: Candidate): RecordingRow {
    const { recording, workDir } = segments.newRecording({
        scheduled_id: schedule.id,
        title: schedule.title,
        channel_name: schedule.channel_name,
        channel_logo: schedule.channel_logo,
        source_id: schedule.source_id,
        channel_item_id: schedule.channel_item_id,
        file_path: '',
        started_at: Date.now(),
        provider_id: candidate.providerId ?? null,
        part: 1
    });
    recordingsDb.setSegmentFields(recording.id, {
        image_url: schedule.image_url || null, // R6
        work_dir: workDir,
        file_path: path.join(workDir, 'recording.m3u8'),
        segment_state: 'capturing',
        segment_name: `${sanitizeForFs(schedule.title)} - ${formatLocalStamp(schedule.program_start)}`,
        segment_folder: sanitizeForFs(schedule.channel_name || 'Unknown Channel')
    });
    noteLateStart(schedule, recording.id);
    return recordingsDb.getById(recording.id)!;
}

/**
 * R3: run ffmpeg for one epoch of a recording (its first run, or a run after a failover or restart) on its candidate. Its
 * exit decides what happens next (onCaptureExit).
 */
function spawnEpoch(schedule: ScheduledRow, settings: Settings, { recordingId, workDir, route, index, lease = null, resumes = 0, shortRun = null, feed = null, outageSince = null, folder }: EpochStart): void {
    const stopsAt = currentStopTime(schedule.id); // read before anything runs: a failure here starts nothing
    const epoch = folder ?? segments.nextEpoch(workDir);
    const outputPath = epoch.dir;
    const segmented: EpochState = { workDir, epoch: epoch.n, offsetSec: epoch.offsetSec, resumes, shortRun, outageSince };
    const candidate = route.candidates[index]!;
    // Wave 5: with a shared feed the capture reads it on stdin (recordingSegments.captureInput).
    const args = segments.captureArgs({
        userAgent: getUserAgent(settings), url: candidate.url, epochDir: outputPath, offsetSec: segmented.offsetSec, feed: !!feed
    });

    // The provider is named only when there is more than one to choose from (never its URL).
    const on = route.multi ? ` on ${candidate.providerName}` : '';
    const into = `segments in appdata (part ${segmented.epoch})`;
    console.log(`[Recordings] Starting recording #${recordingId} for schedule #${schedule.id}: "${schedule.title}"${on}${feed ? ' (shared ingest)' : ''} -> ${into}`);

    const proc = spawn(media.tools.ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    // providerId (0173): the pool this recording's connection counts in - the
    // candidate it was started on (0177), the schedule's own source without backups.
    const now = Date.now();
    const entry: CaptureEntry = {
        proc, recordingId, stderrTail: [], hardStopTimer: null, providerId: candidate.providerId ?? null,
        inputUrl: candidate.url, // #315: only to take its host out of a logged or stored ffmpeg line
        schedule, route, index, outputPath, lease, segmented,
        spawnedAt: now, lastSize: 0, lastGrowthAt: now, played: false, retried: onFailed(route, candidate),
        stopRequested: false, stalled: false,
        // Wave 5: the shared feed it reads (null: its own connection), and why that feed ended.
        feed, ingestKey: feed ? ingest.keyOf(feed.ingest!.pool, candidate.url) : null, feedLost: null,
        // #274: what the feed had handed over when the capture last grew (here: when the part started); captureActivity.
        feedBytesAtGrowth: feed ? feed.bytesOut : null,
        // #333: the shared ingest refused this candidate as a file with a length; set once the part reads a file (fastReadOf).
        finiteAnswer: !feed && finiteAnswers.delete(candidate), fastRead: null
    };
    noteStream(workDir, candidate);
    active.set(schedule.id, entry);
    continuations.delete(schedule.id); // from here on it runs: never queued as well
    watchForStall(entry);
    // Every capture, not only a fed one: "q" written to one whose ffmpeg already exited raises EPIPE here, and with no
    // listener it would be an uncaught exception.
    proc.stdin.on('error', () => { /* ffmpeg exited first */ });
    if (feed) {
        // Why the feed ended; its queued bytes still drain, and pipe() then ends stdin.
        feed.on('ingest-end', (why: FeedLost) => { entry.feedLost = why; });
        entry.input = soundClockFor(entry, candidate, currentStopTime);
        entry.input.pipe(proc.stdin);
        feed.pipe(entry.input);
        proc.on('close', () => { feed.leave(); entry.input?.destroy(); });
    }

    proc.stderr?.on('data', (chunk) => {
        const lines = chunk.toString().split('\n').filter(Boolean);
        entry.stderrTail.push(...lines);
        if (entry.stderrTail.length > STDERR_TAIL_LINES) {
            entry.stderrTail.splice(0, entry.stderrTail.length - STDERR_TAIL_LINES);
        }
    });

    proc.on('error', (err) => {
        console.error(`[Recordings] ffmpeg process error for schedule ${schedule.id}:`, err.message);
    });

    proc.on('close', (code) => {
        // #146: kept, so a stop can wait for the capture's exit handling (onCaptureExit).
        entry.exited = onCaptureExit(schedule, entry, code).catch((err: Error) => {
            console.error(`[Recordings] Error ending recording #${recordingId}:`, err.message);
            // Nothing decided what happens next: asked for, it ends; else it goes on (or ends, its time over) next tick.
            if (active.get(schedule.id) === entry) active.delete(schedule.id);
            if (entry.leaveForRestart || active.has(schedule.id) || continuations.has(schedule.id)) return;
            if (entry.stopRequested) endSegmentCapture(schedule.id, recordingId);
            else resumeLater(schedule, { recordingId, workDir, resumes: resumes + 1, why: 'the capture ended', before: entry.route.candidates }, entry.lastGrowthAt ?? entry.spawnedAt);
        });
    });

    // Hard stop at program end + post-buffer, in case something upstream never closes the connection
    armHardStop(schedule.id, entry, stopsAt);
}

/**
 * The one-shot stop at the schedule's end (+ post-buffer). R4: the end can move after the
 * recording started (the guide said the game ran over), so the deadline is read from the
 * database when the timer is armed and again when it fires; a later end re-arms it instead of
 * stopping. followGuide() re-arms it at once when it moves an end.
 */
function armHardStop(scheduleId: number, entry: CaptureEntry, stopsAt = currentStopTime(scheduleId)): void {
    if (entry.hardStopTimer) clearTimeout(entry.hardStopTimer);
    const msUntilStop = Math.max(0, stopsAt - Date.now());
    entry.hardStopTimer = setTimeout(() => {
        entry.hardStopTimer = null;
        followEvent(scheduleId); // #217: a sport event still on keeps it recording
        if (currentStopTime(scheduleId) > Date.now() + 1000) { armHardStop(scheduleId, entry); return; }
        console.log(`[Recordings] Scheduled stop time reached for schedule ${scheduleId}`);
        stopRecording(scheduleId, 'completed').catch((err: Error) =>
            console.error('[Recordings] Error stopping recording:', err.message));
    }, msUntilStop);
}

/** The stop time as the database has it now (R4: it can move while recording). */
function currentStopTime(scheduleOrId: ScheduledRow | number): number {
    const id = typeof scheduleOrId === 'object' ? scheduleOrId.id : scheduleOrId;
    const fresh = scheduledDb.getById(id);
    return stopTimeOf(fresh || (typeof scheduleOrId === 'object' ? scheduleOrId : { program_end: 0 } as WindowRow));
}

// #288 (Mark, 14 Nov): no cap on how often one recording starts a new epoch. With every provider down it keeps trying,
// paced (at once after a minute's run or #284's one try per provider, else on the next tick; after backoffAfterMs of an
// outage at most once per backoffEveryMs), until its stop time
// (continuePart ends it there); `resumes` only counts them for the log.
// #260 (0499): how long an epoch must have run to be continued at once is failoverTuning.resumeAtOnceAfterMs (1 min).

/**
 * R3: an epoch's ffmpeg has exited. Not asked for and before the end (#260, 0499: for any reason, with or without a
 * backup provider), the recording goes on in a new epoch of the same folder and row - after a start failure too, since
 * nothing is deleted and the next run simply appends - until its stop time, however many times (#288). Otherwise the
 * capture is over and the MP4 is made.
 */
async function onCaptureExit(schedule: ScheduledRow, entry: CaptureEntry, exitCode: number | null): Promise<unknown> {
    stopStallWatch(entry);
    if (entry.hardStopTimer) clearTimeout(entry.hardStopTimer);
    // R11: the ffmpeg is gone, so the connection its lease stood for is too. (A failover to
    // another provider below is counted by the schedule's row, which stays 'recording'.)
    coordinator.releaseLease(entry.lease);
    segments.sealEpoch(entry.outputPath);
    if (active.get(schedule.id) === entry) active.delete(schedule.id);
    const now = Date.now();
    // 0490: the server is stopping (a container stop, a backup, an update) before the recording's
    // end: its row stays 'capturing' and its schedule 'recording', so the next start resumes it in a
    // new epoch (resumeSegmentedOnStartup), the gap noted, instead of finishing it here as complete.
    if (entry.leaveForRestart) {
        console.log(`[Recordings] #${entry.recordingId}: the server is stopping; it continues in the same recording when the server is back`);
        return;
    }
    if (entry.beginAgain && !entry.stopRequested && beginAgain(entry, currentStopTime)) return void tickSoon(); // #549: as if it had not started
    const unrequested = !entry.stopRequested && now < currentStopTime(schedule) - failoverTuning.endGraceMs;
    // #333: a direct capture that read a file faster than real time over the whole part (the placeholder sent at once).
    if (unrequested && !entry.fastRead) {
        entry.fastRead = fastReadOf(entry, now);
        if (entry.fastRead) {
            console.warn(`[Recordings] #${entry.recordingId}: part ${entry.segmented.epoch} read a file, not the live channel ` +
                `(${entry.fastRead.mediaSec} s of media in ${entry.fastRead.wallSec} s${entry.fastRead.finiteAnswer ? '; the provider answered with a length' : ''})`);
        }
    }
    const providerReason = !localFault(entry) && !entry.moveTo && (entry.stalled || providerFailureIn(entry.stderrTail) || entry.feedLost?.providerReason === true || !!entry.fastRead);
    // #260 (0499): why this capture ended, always logged (the São Paulo GP's said nothing).
    const why = captureEndWhy(entry, exitCode);
    if (unrequested) {
        // #260 (0499): any early end continues the same recording (a new epoch, the gap noted). It starts again at once after
        // a provider's failure on a multi-provider route or a capture that had run a minute; one that ended sooner waits for
        // the next tick, so a capture that keeps ending cannot spin.
        const failover = entry.route.multi && providerReason;
        const ranLong = now - entry.spawnedAt >= failoverTuning.resumeAtOnceAfterMs;
        // #284: short captures that failed over in a row: one immediate try per provider of the route they began on, then the tick.
        const prior = entry.segmented.shortRun;
        const shortRun = failover && !ranLong
            ? { count: (prior?.count || 0) + 1, of: prior?.of || entry.route.candidates.length }
            : null;
        const atOnce = ranLong || entry.beginAgain || entry.moveTo || (shortRun && shortRun.count < shortRun.of);
        const candidate = entry.route.candidates[entry.index];
        // #304 (Mark, 14 Nov): only a failure on a channel with more than one provider is held against its provider here.
        // A stall on a channel's only provider stays out of its breaker (no "down" on Status, no providerDown notice),
        // also when backups exist but this channel has no link to one (Opus M1): it is only quarantined, so a sibling feed
        // of the same provider is tried next. A play's failed connections still count (routes/playback.js, streamRelay.js),
        // and so does a refused or failed connection here (0595, Codex sign-off): only a stall is kept out.
        // #288 (Opus M2): a short run on a multi route that ended without a provider reason (an "account expired" page,
        // a crash) is quarantined too, without a breaker count, so the next try goes to the next provider instead of
        // this one for the rest of the window. A run that lasted a minute is retried where it was, as before.
        const held = heldAgainst(entry, { failover, ranLong });
        // #332: the placeholder's hold is its own, shorter one (the ingest set it; never lengthened to a failure's here).
        const placeholder = entry.feedLost?.reason === 'placeholder' || !!entry.fastRead;
        // #333: the provider's placeholder file is noted as #332's placeholder (held back 3 min on any route, no breaker
        // count; a viewer's play is told so); the shared ingest notes its own.
        if (entry.fastRead) providerRouting.notePlaceholder(candidate?.providerId, candidate?.channelKey);
        if (held === 'channel' && placeholder) providerRouting.quarantine(candidate?.providerId, candidate?.channelKey, Date.now(), providerRouting.PLACEHOLDER_MS);
        else if (held === 'channel') providerRouting[entry.feedLost?.reason === 'repeating' ? 'quarantine' : 'noteDropped'](candidate?.providerId, candidate?.channelKey);
        else if (held === 'provider') providerRouting.noteFailure(candidate, entry.route.primaryKey);
        console.warn(`[Recordings] #${entry.recordingId} ended early (${why})` +
            (entry.route.multi && candidate?.providerName ? ` on ${candidate.providerName}` : '') +
            '; it continues in the same recording' + (entry.segmented.resumes ? ` (continued ${entry.segmented.resumes} times so far)` : ''));
        // #302: the gap runs from the part's last growth (its spawn when it never grew), not from its exit: a stall is
        // noticed stallMs after the last growth, and a shared feed may spend its reconnect before it ends the part, and
        // that silent time is inside the part. A chain of parts that never grow then adds up to the whole silent span,
        // each gap ending where the next begins (at a part's spawn).
        // #302 (Opus L3): a part that wrote nothing is still the same outage, so its gap adds to the current one's total
        // instead of counting another. #288 (Opus L4): the outage runs from the last growth.
        // #332 (D-59): a part whose feed was nothing but the provider's placeholder recorded no programme. Its segments
        // (the slate) are removed, so the outage simply goes on: no gap closed, no slate in the recording. A part that
        // recorded the programme before the placeholder came keeps everything, the few seconds of slate at its end too.
        // Codex #332 high: deleting needs positive evidence - every connection of the part was the placeholder's
        // (onlyPlaceholder) AND what the part recorded stays under the lower blank threshold (250 kbps); else it is kept
        // and the end is only an outage.
        const slateOnly = placeholder && slatePart(entry);
        if (slateOnly && segments.discardEpoch(entry.recordingId, entry.outputPath)) {
            console.log(`[Recordings] #${entry.recordingId}: part ${entry.segmented.epoch} held only the provider's placeholder; not kept`);
        }
        const fileOnly = !!entry.fastRead && dropFileTail(entry);
        const grew = segments.epochSegmentCount(entry.outputPath) > 0;
        if (grew) noteRead(candidate, !entry.feed);
        const lostAt = Math.min(now, slateOnly || fileOnly ? entry.spawnedAt ?? now : entry.lastGrowthAt ?? entry.spawnedAt ?? now);
        continuations.set(schedule.id, {
            schedule, lostAt, starting: false, waitingLogged: false,
            newGap: grew, moveTo: entry.moveTo,
            outageSince: grew ? lostAt : (entry.segmented.outageSince ?? lostAt), lastTryAt: entry.spawnedAt ?? now,
            resume: { recordingId: entry.recordingId, workDir: entry.segmented.workDir, resumes: entry.segmented.resumes + 1, shortRun, before: entry.route.candidates,
                why: entry.moveTo ? 'it moved to another copy' : failover ? 'the provider dropped out' : `the capture ended (${why})` }
        });
        if (!atOnce) return;
        return continuePart(schedule.id, Date.now(), { atOnce: true }).catch((err: Error) =>
            console.error(`[Recordings] Could not continue schedule #${schedule.id}:`, err.message));
    }
    endSegmentCapture(schedule.id, entry.recordingId, { exitCode, stderrTail: entry.stderrTail, inputUrl: entry.inputUrl, missing: endInOutage(entry, currentStopTime(schedule), now) });
}

/**
 * R3: the capture of a segmented recording is over. With segments, the schedule is completed and
 * the recording waits for its MP4 (status stays 'recording', segment_state 'finishing', and it
 * can still be watched from the start); with none, both have failed.
 */
function endSegmentCapture(scheduleId: number, recordingId: number, opts: CaptureEnd = {}): void {
    if (active.get(scheduleId)?.recordingId === recordingId) active.delete(scheduleId);
    try {
        writeCaptureEnd(scheduleId, recordingId, opts);
        unended.delete(scheduleId);
    } catch (err) {
        unended.set(scheduleId, { recordingId, opts });
        if (!segments.folderUnsure(recordingId)) markEnded(segments.workDirFor(recordingId), opts.why ?? null, opts.missing); // its own fields only, for a restart before it is saved
        console.error(`[Recordings] The end of recording #${recordingId} could not be saved (${(err as Error).message}); tried again next tick`);
    }
}
function writeCaptureEnd(scheduleId: number, recordingId: number, { exitCode = null, stderrTail = [], why = null, inputUrl = null, missing }: CaptureEnd): void {
    const rec = recordingsDb.getById(recordingId);
    // A later try: its schedule may have been cancelled (or ended for a viewer) meanwhile, and keeps that.
    const endSchedule = (status: ScheduleStatus, extra: StatusExtra): void => {
        if (scheduledDb.getById(scheduleId)?.status === 'recording') setScheduleStatus(scheduleId, status, extra);
    };
    if (!rec) return endSchedule('failed', { error: 'Recording failed: it was deleted' });
    if (rec.segment_state !== 'capturing') return; // ended already
    const unsure = segments.folderUnsure(recordingId); // #580: the queue finishes it, or fails it, once that can be told
    if (!unsure) segments.sealAll(rec.work_dir!);
    const count = unsure ? 0 : segments.archiveSegmentCount(rec.work_dir!);
    const startedAt = rec.started_at || Date.now();
    // Both rows or neither: a kill between them left the schedule 'recording', which the restart then called a failure.
    const together = (write: () => void): void => getDb().transaction(write)();
    if (unsure || count > 0 || footageLeft(rec.work_dir!)) { // pieces without a list (appdata full): kept, and listed by the queue
        together(() => {
            if (missing) noteMissingEnd(recordingId, missing);
            recordingsDb.setSegmentFields(recordingId, {
                segment_state: 'finishing', ended_at: Date.now(),
                duration_sec: unsure ? null : Math.round(segments.recordedSeconds(rec.work_dir!))
            });
            endSchedule('completed', why ? { error: `Stopped early: ${why}` } : {});
        });
        console.log(`[Recordings] Recording #${recordingId} captured ${count} segments in ${Math.round((Date.now() - startedAt) / 1000)}s; making its MP4`);
        segments.processQueue().catch((err: Error) => console.error('[Recordings] Finishing queue error:', err.message));
        return;
    }
    const error = stripUrls((stderrTail || []).slice(-10).join('\n'), [inputUrl]) || (exitCode === null ? 'Nothing was recorded.' : `ffmpeg exited with code ${exitCode}`);
    together(() => {
        recordingsDb.setSegmentFields(recordingId, { status: 'failed', segment_state: 'failed', ended_at: Date.now(), error });
        endSchedule('failed', { error: why ? `Recording failed: ${why}` : `Recording failed (exit code ${exitCode})` });
    });
    segments.removeWork(rec).catch(() => {});
    console.log(`[Recordings] Recording #${recordingId} finished (failed), nothing recorded`);
}

/**
 * Start a queued part on the first candidate with a free connection. The provider that died is held back: left out at
 * once, and from the next tick tried when no other is free (#558). Nothing free: wait for the next tick (no prompt).
 * Past the stop time: the schedule ends with the parts it has, a missing end noted.
 */
async function continuePart(scheduleId: number, now = Date.now(), { atOnce = false } = {}): Promise<unknown> {
    const cont = continuations.get(scheduleId);
    if (!cont || cont.starting) return;
    const schedule = cont.schedule;
    // #217 (0440 Codex round 1, high): a part waiting for a provider checks its game before its stored stop is taken as
    // the end (followEvents sees running captures only), so a game still on keeps it waiting and then recording.
    followEvent(scheduleId, now);
    if (now >= currentStopTime(schedule)) {
        continuations.delete(scheduleId);
        endSegmentCapture(scheduleId, cont.resume.recordingId, { missing: { stopsAt: currentStopTime(schedule), lostAt: cont.lostAt, outageSince: cont.outageSince, newGap: cont.newGap, why: cont.resume.why } });
        return;
    }
    // #288 (Mark, 14 Nov; Opus L4): past backoffAfterMs of an outage, at most one try per backoffEveryMs (an immediate
    // try per provider included), so a long outage is not a provider connection every 15 s for hours.
    if (cont.outageSince != null && cont.lastTryAt != null && now - cont.outageSince >= failoverTuning.backoffAfterMs &&
        Math.abs(now - cont.lastTryAt) < failoverTuning.backoffEveryMs) return;
    if (cont.notStarted && cont.lastTryAt! >= now) return; // failed in this very tick: the next one tries it again
    cont.starting = true;
    let lease: Lease | null = null, feed: Feed | null = null;
    try {
        const settings = await getSettings();
        const last = recordingsDb.getById(cont.resume.recordingId);
        let route: Route | null = null, index = -1; // (Backups removed meanwhile: the primary alone, tried the same way.)
        const to = cont.moveTo, retry = !atOnce && retryDue(cont, now) ? { ownFirst: cont.newGap !== false && !cont.refused } : null; // #558
        try { ({ route, index } = nextWay(await routeFor(schedule, cont.resume.before), settings, last, schedule, retry, to)); } catch (e) { route = null; } cont.moveTo = undefined;
        // One whose first part never ran is held to the recording limit, past it only by joining a recording's ingest (#133).
        const mustJoin = cont.notStarted && recordingConnections() >= recordingSlots(settings) ? await sharedRecordingKey(schedule, settings) : undefined;
        if (route && mustJoin !== undefined) index = mustJoin ? route.candidates.findIndex(c => ingestKeyOf(c) === mustJoin) : -1;
        if (index < 0) {
            if (!cont.waitingLogged) {
                console.warn(`[Recordings] Schedule #${scheduleId}: part 1 is waiting for a provider with a free connection`);
                cont.waitingLogged = true;
            }
            return;
        }
        if (continuations.get(scheduleId) !== cont) return; // cancelled meanwhile
        // DVR-4 (0232): the continuation stays queued until its capture runs, so a cancel while the
        // feed is awaited finds it (and ends the recording), and this start then gives up.
        const generation = stopAllGeneration;
        const ours = () => continuations.get(scheduleId) === cont && generation === stopAllGeneration && !active.has(scheduleId);
        // R3: the same recording, a new epoch.
        const rec = recordingsDb.getById(cont.resume.recordingId);
        if (!rec || rec.segment_state !== 'capturing') { finishSchedule(scheduleId); continuations.delete(scheduleId); return; }
        // Its folder before the feed: one that cannot be made (appdata full) opens no provider connection.
        let folder: ReturnType<typeof segments.nextEpoch> | undefined;
        const notNow = (why: string): void => { // still queued: tried again
            leaveFeed(feed);
            cont.lastTryAt = Date.now();
            console.error(`[Recordings] #${rec.id} could not continue (${why}); tried again next tick`);
        };
        try { folder = segments.nextEpoch(rec.work_dir!); } catch (err) { return notNow((err as Error).message); }
        let taken = false, refused = false;
        const candidate = route!.candidates[index]!, way = mustJoin ? { lease, joinId: null } : await connectionFor(schedule, candidate, settings).catch(() => null); // R11: as at a start
        lease = way?.lease ?? null;
        await coordinator.takeoverDecided(lease);
        const lost = (): boolean => !!lease && !coordinator.leaseAlive(lease);
        if (way && ours() && !lost() && !ruledOut(schedule, candidate)) feed = await feedFor(settings, candidate, route, schedule, way.joinId, { noteTaken: () => { taken = true; }, noteRefused: () => { refused = true; } }); // Wave 5
        await coordinator.takeoverDecided(lease);
        if (!ours()) { removeEmpty(folder.dir); return abandonStart(schedule, feed); }
        // #510: a viewer took its connection while it was opening: never a direct capture beside them.
        if (taken || !way || lost() || ruledOut(schedule, candidate)) { removeEmpty(folder.dir); return notNow('its connection was taken, or its link rejected, while it opened'); }
        if (way.joinId !== null && !feed) { removeEmpty(folder.dir); return notNow('the connection it was going to share has closed'); }
        if (refused && !feed && refusedRetry(route, candidate)) { // #558
            removeEmpty(folder.dir);
            providerRouting.noteFailure(candidate, route!.primaryKey);
            cont.refused = !to;
            return notNow(`${candidate.providerName} is still away`);
        }
        if (Date.now() >= currentStopTime(schedule)) { removeEmpty(folder.dir); return leaveFeed(feed); } // its time went by meanwhile: the next tick ends it
        if (mustJoin && !(feed && ingestKeyOf(candidate) === mustJoin)) { removeEmpty(folder.dir); return notNow('the recording it joins has ended'); }
        // #302 (Codex round 1): the gap ends when the next part is spawned, after the feed is awaited (a shared
        // ingest's subscribe can spend ~10 s timing out): that wait is missing too, and the next part's gap counts
        // from its spawn, so the gaps touch.
        const gapMs = Date.now() - cont.lostAt;
        try {
            spawnEpoch(schedule, settings, { recordingId: rec.id, workDir: rec.work_dir!, route: route!, index, lease, resumes: cont.resume.resumes, shortRun: cont.resume.shortRun, feed, folder,
                outageSince: cont.outageSince ?? null });
        } catch (err) {
            if (active.has(scheduleId)) throw err;
            removeEmpty(folder.dir);
            return notNow((err as Error).message);
        }
        if (lease) coordinator.bindLeaseToRecording(lease, rec.id);
        noteSegmentGap(rec.id, gapMs, cont.resume.why || 'the provider dropped out', { newGap: cont.newGap !== false });
        if (candidate.providerId !== rec.provider_id) recordingsDb.setProvider(rec.id, candidate.providerId ?? null);
        console.log(`[Recordings] #${rec.id} continues after ${Math.round(gapMs / 1000)}s` +
            (route!.multi ? ` on ${candidate.providerName}` : ''));
    } catch (err) { // after the feed opened, perhaps
        if (active.get(scheduleId)?.feed !== feed) leaveFeed(feed);
        throw err;
    } finally {
        if (lease && active.get(scheduleId)?.lease !== lease) coordinator.releaseLease(lease);
        cont.starting = false;
    }
}

/**
 * A schedule's recording is over (0177, parts): completed when any of its parts
 * recorded something, else failed.
 */
function finishSchedule(scheduleId: number, why: string | null = null): void {
    const parts = recordingsDb.listBySchedule(scheduleId);
    const any = parts.some(r => r.status === 'completed');
    setScheduleStatus(scheduleId, any ? 'completed' : 'failed', any
        ? (why ? { error: `Stopped early: ${why}` } : {})
        : { error: why ? `Recording failed: ${why}` : 'Recording failed: no part recorded anything' });
}

async function stopRecording(scheduledId: number, reasonStatus = 'completed'): Promise<void> {
    const entry = active.get(scheduledId);
    if (!entry) return;
    if (entry.hardStopTimer) clearTimeout(entry.hardStopTimer);
    // Asked for (0177): an exit that follows is never a provider failure to fail over from.
    entry.stopRequested = true;
    stopStallWatch(entry); // #274: nothing left for it to notice

    // 0490 Codex round 1 (medium): a cancel during the shutdown wins over leaving it to resume.
    if (reasonStatus === 'cancelled') entry.leaveForRestart = false;

    await closeCapture(entry);
    await exitHandled(entry);

    // The proc's 'close' handler registered in spawnEpoch (onCaptureExit) runs
    // before the listener above, since it was registered first. For an explicit cancel, override
    // the schedule's final status to 'cancelled' (what was recorded is still made into its MP4).
    if (reasonStatus === 'cancelled') {
        setScheduleStatus(scheduledId, 'cancelled');
    }
}

/**
 * Stop in-progress recordings if the volume is running out of room. Uses half
 * the configured minimum as the floor, so a recording that started legitimately
 * is only killed when space is genuinely critical. The partial file is kept.
 */
async function enforceFreeSpaceDuringRecording(): Promise<void> {
    // #286 (Opus L6): a segmented recording waiting between parts (a continuation, for hours in an outage: #288) is
    // stopped too, or its next part would start into a nearly full appdata.
    if (active.size === 0 && continuations.size === 0) return;

    const settings = await getSettings();
    const minFreeGB = folderHealth.minFreeGBOf(settings);
    if (minFreeGB <= 0) return;

    // R3: segmented recordings fill appdata, not the share (so a share that is down changes nothing here).
    const running = [...active.keys()];
    const waiting = [...continuations.keys()].filter(id => !running.includes(id));
    if (!running.length && !waiting.length) return;
    const work = hasFreeSpace(segments.workRoot(), minFreeGB, 0.5);
    if (work.ok) return;
    const why = `free space in appdata ran low (${work.freeGB!.toFixed(1)} GB free)`;
    console.error(`[Recordings] Free space critical in appdata (${work.freeGB!.toFixed(1)} GB); stopping ${running.length + waiting.length} segmented recording(s). Anything they recorded is kept.`);
    let stopped = 0;
    for (const scheduledId of running) {
        try {
            await stopRecording(scheduledId, 'completed');
            stopped++;
            // #286: say why it ended (as stopForViewer does), so the completed schedule is not left unexplained.
            const row = scheduledDb.getById(scheduledId);
            if (row && row.status === 'completed' && !row.error) {
                setScheduleStatus(row, 'completed', { error: `Stopped early: ${why}` });
            }
        } catch (err) {
            console.error('[Recordings] Error stopping recording for low disk space:', (err as Error).message);
        }
    }
    for (const scheduledId of waiting) {
        const cont = continuations.get(scheduledId);
        if (!cont) continue;
        continuations.delete(scheduledId); // a start under way gives up (ours() fails)
        try {
            endSegmentCapture(scheduledId, cont.resume.recordingId, { why });
            stopped++;
        } catch (err) {
            console.error('[Recordings] Error stopping recording for low disk space:', (err as Error).message);
        }
    }
    // #286 (Opus L7): after the stops, with the number really stopped (one with nothing recorded included: the text says
    // anything recorded is kept, not that each kept something).
    if (stopped) {
        try { notify.recordingsStoppedLowDisk(stopped, work.freeGB); } catch (e) { /* best-effort (R11) */ }
    }
}

/**
 * #217: decide a running recording's event stop (recordingGuideEnd.eventStop: the score collector's stored answer for
 * its game, never a request to ESPN) and store it. True when it changed (the caller re-arms the hard stop).
 */
function followEvent(scheduleId: number, now = Date.now(), { store = null, catalog = null }: { store?: ScoreStore | null; catalog?: Game[] | null } = {}): boolean {
    try {
        const s = scheduledDb.getById(scheduleId);
        if (!s || s.status !== 'recording') return false;
        const current = Number.isFinite(s.event_stop) ? s.event_stop : null;
        // #358 (Codex high): Settings' Finish late, the safety net for a game whose end the scores can't tell : a
        // saved value that is not a whole number is the default
        const saved = db.settings.getSync().defaultPostBufferMin;
        const next = recordingGuideEnd.eventStop(s, { now, store, catalog, safetyPostMin: Number.isInteger(saved) ? saved : db.getDefaultSettings().defaultPostBufferMin });
        if (next === current) return false;
        getDb().prepare('UPDATE scheduled_recordings SET event_stop = ? WHERE id = ?').run(next, s.id);
        if (current === null) console.log(`[Recordings] Schedule #${s.id} "${s.title}": its event is still on (or its end is not known yet); recording past the guide end, until ${new Date(next!).toISOString()}`);
        else if (next === null || next < current) console.log(`[Recordings] Schedule #${s.id} "${s.title}": its event has ended; stopping at ${new Date(stopTimeOf({ ...s, event_stop: next })).toISOString()}`);
        return true;
    } catch (err) {
        console.warn('[Recordings] Following the event failed:', (err as Error).message);
        return false;
    }
}

/** #217: each tick, every running recording near or past its guide end checks its event (one catalog read). */
function followEvents(now = Date.now()): void {
    const due = [...active.keys()].map(id => scheduledDb.getById(id)).filter(s => s && s.status === 'recording'
        && (Number.isFinite(s.event_stop) || now >= stopTimeOf(s) - recordingGuideEnd.EARLY_MS));
    if (!due.length) return;
    let store = null, catalog = null;
    try { store = sportsDashboard.store(); catalog = store.catalog(); } catch (e) { return; }
    for (const s of due) {
        const entry = active.get(s!.id);
        if (followEvent(s!.id, now, { store, catalog }) && entry && !entry.stopRequested) armHardStop(s!.id, entry);
    }
}

/**
 * #17 (Mark, 4 Nov): every segmented recording keeps its watch copy running while it captures, so "Play from live"
 * and "Watch from start" open at the live edge at once (a copy started on demand reads the archive from its start at
 * about 25x real time: minutes behind on a long game). Costs a second copy in appdata until the recording finishes.
 * ensureView is idempotent (a running or failed-out copy is left alone) and never throws.
 */
// 0457 (0456 Codex round 1, medium): started beside the tick, never awaited by it: a watch copy's codec probe can take
// 30 s on a bad first segment, and the tick must go on starting recordings and enforcing free space meanwhile. One start
// in flight per recording at a time.
const watchCopyStarting: Set<number> = new Set();
function keepWatchCopies(): void {
    for (const entry of active.values()) {
        if (entry.stopRequested || watchCopyStarting.has(entry.recordingId)) continue;
        const rec = recordingsDb.getById(entry.recordingId);
        if (!rec || rec.status !== 'recording' || rec.segment_state !== 'capturing') continue;
        watchCopyStarting.add(rec.id);
        Promise.resolve().then(() => segments.ensureView(rec)).catch(() => { /* tried again next tick */ })
            .finally(() => watchCopyStarting.delete(rec.id));
    }
}

/** A tick now, or as soon as the one under way is done; none once the server is stopping. */
function tickSoon(generation = stopAllGeneration): void {
    if (generation !== stopAllGeneration) return;
    if (tickRunning) setTimeout(tickSoon, 200, generation).unref(); else tick().catch((err: Error) => console.error('[Recordings] Tick failed:', err.message));
}
async function tick(): Promise<void> {
    // Guard against overlap: if a previous tick is still resolving stream
    // URLs / spawning ffmpeg when the next interval fires, skip this one
    // rather than risk double-starting the same schedule.
    if (tickRunning) return;
    tickRunning = true;
    try {
        const now = Date.now();
        for (const [id, end] of [...unended]) endSegmentCapture(id, end.recordingId, end.opts);

        // #377: a rule's booking of a game now postponed or cancelled goes first: never started at the old time, nor
        // holding back a recording it clashes with
        try { recordingRules.checkOffGames(now, { tick: true }); } catch (err) { console.warn('[Recordings] Called-off games not checked:', (err as Error).message); }

        const due = scheduledDb.findDueToStart(now);
        // #582: who has no channel, or has it back after a sync, is known before any booking is weighed against another
        for (const row of await lookForChannels(due.length ? scheduledDb.listUpcoming() : [])) waitForSlot(row, undefined, row.clash_winner ?? null);
        // #12 (D-42): who wins each clash, once per tick (only when something is due).
        let outcome: (Map<number, number[]> & { epoch?: number }) | null = null;
        for (const listed of due) {
            // 1079 (#329, Codex round 2 on 1.6.2, high): the row as it is now, not as listed before the earlier starts of
            // this tick were awaited: one moved meanwhile is admitted on its new channel (or not yet, if no longer due).
            const schedule = stillPending(listed.id);
            if (!schedule || recordingWindow(schedule).startsAt > Date.now()) continue;
            try {
                // Skip if its window already fully passed (findMissed handles the log/status)
                if (recordingWindow(schedule).stopsAt < now) continue;
                if (active.has(schedule.id)) continue;

                const settings = await getSettings();
                // #12 (D-28): the cap counts provider connections, not recordings. A recording of a channel that is
                // already being recorded joins that recording's shared ingest, so the cap never holds it back.
                // #133: only when the start really reads that recording's ingest (checked again once the feed is had).
                const joins = await sharedRecordingKey(schedule, settings);
                // #347 (Codex, high): cancelled (or being cancelled) while this tick awaited: nothing more for it here
                // 1079: nor moved: the next tick admits it on its new channel
                const pending = stillPending(schedule.id);
                if (!pending || movedFrom(pending, schedule)) continue;
                // D-42: a schedule that loses its clash waits for the winner, even when a connection is free now (it would
                // otherwise hold the connection the winner needs later). Joining a running recording costs no connection.
                // D-93: only for as long as that recording lasts: one that would go on after it then holds the connection by itself.
                const epoch = choiceEpoch;
                const outlasts = !joins || recordingWindow(schedule).floor > sharedUntil(joins);
                let winner: ScheduledRow | null | undefined = null;
                if (outlasts) {
                    // 0412 (0411 Codex round 2, high): a choice made during an earlier start of this tick changes who wins
                    if (!outcome || outcome.epoch !== epoch) { outcome = holds(scheduledDb.listUpcoming(), settings); outcome.epoch = epoch; }
                    const winnerId = (outcome.get(schedule.id) || [])[0];
                    winner = winnerId ? scheduledDb.getById(winnerId) : null;
                }
                if (!winner && !joins && !noChannel(schedule)) await makeWay(schedule, settings);
                const atCap = recordingConnections() >= recordingSlots(settings);
                if (winner || (!joins && atCap)) {
                    // #582: one with no channel left waits for that, not for a connection, and remembers what it lost to
                    if (noChannel(schedule)) waitForSlot(schedule, CHANNEL_GONE, winner?.id ?? schedule.clash_winner ?? null);
                    else if (winner) waitForSlot(schedule, clashReason(winner), winner.id); else waitForSlot(schedule);
                    continue;
                }

                // Before a connection is asked for: no viewer is prompted, or stopped, for a recording with no room.
                if (!appdataReady(schedule, settings)) continue;

                // The provider may allow only one connection, and a viewer may be
                // using it. The coordinator decides; this loop just respects the
                // answer and tries again next tick, which is what makes a declined
                // recording start the moment playback stops.
                // 0177: with backups, the first provider with a free connection is
                // used without asking; the prompt is only for when every one is busy.
                const choice: StartChoice = await chooseProvider(schedule, settings, joins, { outlasts, full: atCap });
                const verdict = choice.verdict;
                const current = stillPending(schedule.id);
                // 1079: moved (or cancelled) while admission was awaited: its verdict is about the old channel. The lease
                // goes back and a prompt about the old channel goes; the next tick asks about the row as it is now.
                if (!current || movedFrom(current, schedule)) {
                    coordinator.releaseLease(verdict.lease || null);
                    coordinator.clearPrompt(schedule.id, schedule);
                    continue;
                }
                if (!verdict.allowed) {
                    // D-93: no `clash_winner`, which would hold it for good: it starts once a provider that costs nobody is free.
                    if (choice.beatenBy) { waitForSlot(current, clashReason(choice.beatenBy)); waitsToSpare(current.id, choice.beatenBy); continue; }
                    // the reason it waits now; one that would join was not weighed against a clash: what it lost to stays
                    waitForSlot(current, verdict.reason, outlasts && verdict.reason !== CHANNEL_GONE ? null : current.clash_winner);
                    continue;
                }

                if (joins && atCap) choice.mustJoin = joins; // past the cap only by joining (#133)
                if (outlasts) choice.epoch = epoch; // 0411: re-checked against a choice made while it starts
                await startRecording(schedule, choice);
            } catch (err) {
                // #303: one schedule's failure must not skip the others due in this tick; no status is written, so
                // it is tried again next tick.
                console.error(`[Recordings] Schedule #${schedule.id}: ${(err as Error).message}; tried again next tick`);
            }
        }

        moveToCopies(currentStopTime); // #558. Then 0177: a part whose provider died and that waits for a free one.
        for (const scheduleId of [...continuations.keys()]) {
            if (runningJoins().length) await makeWay(continuations.get(scheduleId)?.schedule ?? scheduledDb.getById(scheduleId)!, await getSettings());
            await continuePart(scheduleId, now).catch((err: Error) => console.error(`[Recordings] Could not continue schedule #${scheduleId}:`, err.message));
        }
        followEvents(now); // #217
        keepWatchCopies(); // #17: beside the tick (0457)

        // Give a viewer notice before a recording is actually due, rather than
        // at the moment it needs the stream.
        const settingsForLead = await getSettings();
        const leadMs = (settingsForLead.recordingPromptLeadMin ?? coordinator.DEFAULT_PROMPT_LEAD_MIN) * 60000;
        for (const schedule of scheduledDb.listUpcoming()) {
            if (schedule.status !== 'scheduled' && schedule.status !== 'waiting') continue;
            const { startsAt } = recordingWindow(schedule);
            if (startsAt - now <= leadMs && startsAt > now) {
                // 0177: no warning when a provider has a free connection for it.
                const providerId = await announceProviderFor(schedule, settingsForLead);
                // nor when a join holds the connection it will get
                if (providerId !== undefined && (scheduledDb.isJoin(schedule.id) || !runningJoins().some(id => poolOfJoin(id) === coordinator.poolOf(providerId)))) coordinator.announceUpcoming(schedule, settingsForLead, providerId);
            }
        }

        const missed = scheduledDb.findMissed(now);
        for (const schedule of missed) {
            coordinator.clearPrompt(schedule.id);
            if (startup.failedForAppdata(schedule)) continue;
            // Say why it was missed. "The viewer kept watching" is actionable;
            // "the window passed" is not.
            const wasWaiting = schedule.status === 'waiting';
            setScheduleStatus(schedule.id, 'missed', {
                error: wasWaiting && (schedule.error === SLOT_REASON || schedule.error === coordinator.RECORDING_USING) ? SLOT_MISSED
                    : waitsForChannel(schedule) || (wasWaiting && String(schedule.error || '').startsWith(CLASH_PREFIX)) ? `Not recorded. ${schedule.error}`
                    : wasWaiting ? 'Playback continued for the whole programme, so the provider stream was never free.'
                        : 'Recording window passed without starting.'
            });
        }

        await enforceFreeSpaceDuringRecording();

        // Fire and forget: both can outlive many ticks, and the guards inside
        // stop either starting twice. Detection runs on every finished
        // recording.
        processAdDetectionQueue().catch((err: Error) =>
            console.error('[Recordings] Break detection queue error:', err.message));
        media.processNativeQueue().catch((err: Error) =>
            console.error('[Recordings] Preparation queue error:', err.message));
        // R3: segmented recordings whose capture is over get their MP4 (and wait for the share).
        segments.processQueue().catch((err: Error) =>
            console.error('[Recordings] Finishing queue error:', err.message));
        // #378: a recording that has completed (and has no post-processing of its own to come) gets its scrubbing
        // previews queued, one at a time, never while anything captures or post-processes; playback never waits for it.
        recordingThumbs.processCompleted().catch(() => { /* next tick */ });
        // R5: recording rules, every 15 minutes (and after each guide sync).
        try { recordingRules.evaluateIfDue()?.catch(() => {}); } catch (e) { /* best-effort */ }
    } catch (err) {
        console.error('[Recordings] Scheduler tick failed:', err);
    } finally {
        tickRunning = false;
    }
}

/**
 * R4: after an EPG sync, move what was booked by hand to where its programme is now (recordingGuideStart.mts), and each pending or running schedule's end to where the guide now
 * says its programme ends (services/recordingGuideEnd.mts has the rules), and re-arm the
 * hard stop of any running one whose end moved. Never throws.
 */
function followGuide({ now = Date.now() }: { now?: number } = {}): GuideMove[] {
    let changes: GuideMove[] = [];
    try {
        changes = recordingGuideEnd.apply({ now });
    } catch (err) {
        console.warn('[Recordings] Following the guide failed:', (err as Error).message);
        return [];
    }
    for (const change of changes) {
        const entry = active.get(change.id); if (change.start) movedInGuide(change.id);
        if (entry) armHardStop(change.id, entry);
    }
    return changes;
}

/** Resolves once start-up's own share calls (#141) have answered; nothing needs to wait for it. */
function init({ ffmpegPath, ffprobePath }: { ffmpegPath?: string | null | undefined; ffprobePath?: string | null | undefined } = {}): Promise<unknown> {
    media.setToolPaths({ ffmpegPath, ffprobePath });

    initSchema();
    segments.configure({
        recordingsRoot: getRecordingsRoot,
        minFreeGB: async () => folderHealth.minFreeGBOf(await getSettings())
    });

    const reconciled = Promise.all([reconcileOnStartup(), reconcileJobsOnStartup()])
        .catch((err: Error) => console.warn('[Recordings] Start-up clean-up failed:', err.message)); // never an unhandled rejection

    // #409: recordingRules is loaded with this module, so a follow change before the first rule pass already cancels its
    // sport's team-rule bookings
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = setInterval(tick, TICK_INTERVAL_MS);
    tick(); // run once immediately
    followGuide(); // R4: a guide synced while the server was down

    folderHealth.start(getSettings);

    console.log('[Recordings] Recording engine initialized');
    return reconciled;
}

function shutdown(): void {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
    folderHealth.stop();
}

/**
 * Best-effort graceful stop of every in-progress recording, so the .mkv gets
 * a proper trailer written instead of being left truncated. Called from the
 * container's SIGTERM handler, which only has a limited grace period before
 * the process is killed outright - so this doesn't wait as long as a normal
 * stopRecording() call.
 */
async function stopAllActive(timeoutMs = 6000, { forRestart = false }: { forRestart?: boolean } = {}): Promise<void> {
    stopAllGeneration++; // DVR-4: a start awaiting its feed now does not start
    const scheduledIds = [...active.keys()];
    // 0490: the container's SIGTERM (forRestart): a segmented recording whose time is not over is
    // left to resume at the next start, not finished. 7 Nov: the weekly appdata backup stopped the
    // container 6 minutes into a 3-hour F1 recording, and it was kept as a complete 6 minutes.
    if (forRestart) {
        const now = Date.now();
        for (const id of scheduledIds) {
            const entry = active.get(id);
            // 0490 Codex round 1 (medium): never one already being stopped (a cancel): that one finishes.
            if (entry && !entry.stopRequested && now < currentStopTime(entry.schedule) - failoverTuning.endGraceMs) entry.leaveForRestart = true;
        }
    }
    await Promise.all(scheduledIds.map(id =>
        Promise.race([
            stopRecording(id, 'completed'),
            new Promise(resolve => setTimeout(resolve, timeoutMs))
        ]).catch(() => {})
    ));
}

const checkFolderHealthNow = () => folderHealth.check(getSettings);
export {
    init, followGuide, followEvent, followEvents, shutdown, stopAllActive, listActive, withChannelLogo, withImage,
    stopForViewer, listRecordings, resolveStreamUrl, tick, checkFolderHealthNow, getRecordingsRoot,
    processAdDetectionQueue, // after a recording (recordingPost.mts)
    segments
};
export { cancelScheduled, cancelOffBooking, deleteRecording } from './recordingRemoval.mts';
// Schedules (recordingSchedules.mts); linkGame is for tests: a schedule linked to its game
export { scheduleFromProgram, linkGame, listScheduled, chooseScheduled, chooseChecked, editScheduled, moveScheduled } from './recordingSchedules.mts';
export type { ProgramAsk, MadeSchedule, Edited } from './recordingSchedules.mts';
export { get as getFolderHealth } from './recordingFolderHealth.mts';
// Playable files (recordingMedia.mts)
export {
    processNativeQueue, nativeQueueStatus, ensureNativePlayback, pollNativePlayback, startNativePlayback, startNativePlaybackAndWait,
    buildNativeRemuxArgs, probeCodecs, playableSound
} from './recordingMedia.mts';
// Test seams: stand-ins for ffmpeg/ffprobe (the same object recordingMedia uses), one job
// each without the queues' timing, and the failover timings (0177).
export { nativeTools as _nativeTools, prepareRecording as _prepareRecording, _setPrepareQueue } from './recordingMedia.mts';
/** Tests: is a start of this (possibly stale) schedule still wanted, with no lease and no shutdown since. */
export const _startStillWanted = (schedule: ScheduledRow): boolean => startStillWanted(schedule, { lease: null, generation: stopAllGeneration });
export const _activeEntry = (id: number | string): CaptureEntry | undefined => active.get(Number(id)); // tests: the running capture of a schedule
export const _stallWatchCount = () => stallWatchdogs.size; // #274: no part's watchdog outlives it
export {
    captureEndWhy as _captureEndWhy, // #315
    owners as _owners, // 0270: the deletion's writer wait and the start-up sweep
    active as _active, // #347: a capture in progress, as cancelScheduled stops it
    continuations as _continuations, // #347: what a restart resumes
    unended as _unended,
    reconcileJobsOnStartup as _reconcileJobsOnStartup,
    reconcileOnStartup as _reconcileOnStartup, // R3: what a restart does to a recording in progress
    failoverTuning as _failoverTuning, heldAgainst as _heldAgainst, slatePart as _slatePart,
    fastReadOf as _fastReadOf, checkFastRead as _checkFastRead, fastReadTuning as _fastReadTuning,
    recordingWouldUse as _recordingWouldUse, askToStop as _askToStop,
    closeCapture as _closeCapture, exitHandled as _exitHandled, stopTuning as _stopTuning, // audit: a stop's timers
    stopTimeOf as _stopTimeOf, // #217: the stop the hard stop and the stop checks read
    chooseProvider as _chooseProvider, // #137: which candidate a join-only start is given
    routeFor as _routeFor // #332: a recording's candidates (a channel with a same-provider copy is not single)
};

// The parts run the engine's own steps: an edit times a running recording's stop again, a cancel or a deletion ends it, a restart what it does (recordingStartup.mts).
schedules.wire({ armHardStop, async wouldSpare(schedule, settings) { // as tick() weighs a start
    const joinKey = await sharedRecordingKey(schedule, settings), outlasts = !joinKey || recordingWindow(schedule).floor > sharedUntil(joinKey);
    return outlasts ? sparedBy(schedule, settings, () => ({ joinKey, full: recordingConnections() >= recordingSlots(settings) })) : null; } });
removal.wire({ stopRecording, endSegmentCapture, continuations, unended });
startup.wire({ setScheduleStatus, endSegmentCapture, followEvent, stopTimeOf, continuations });

// C-2: the coordinator counts the running recordings from this one source, read at each decision.
coordinator.setRecordingsSource(listActive);
