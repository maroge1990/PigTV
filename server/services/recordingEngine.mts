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
import { spawn } from 'node:child_process';
import * as db from '../db.mts';
import { getUserAgent } from '../db.mts';
import { scheduled as scheduledDb, recordings as recordingsDb, initSchema } from '../db/recordingsDb.mts';
import { getDb } from '../db/sqlite.mts';
import streamCoordinator from './streamCoordinator.js';
import { formatLocalStamp, sanitizeForFs } from './recordingNames.mts';
import { stripUrls } from '../redact.mts'; // #315: logged and stored error texts carry no host or port
import { checkRecordingsFolder, checkRecordingsFolderAsync, refusalMessage, appdataWait, TINY_FS_BYTES } from './recordingsFolder.mts';
import * as shareFs from './shareFs.mts'; // #8: file calls on the recordings share, off the event loop
import routing from './providerRouting.js';
import { bareChannelId } from './channelIds.mts';
import transcodeSession from './transcodeSession.js';
// Split out in the simplification build: making recordings playable (media) and what runs
// after one (post); jobs is what each is busy with. Everything is re-exported below.
import * as media from './recordingMedia.mts';
import { getFreeSpaceGB, compressionTargetPath, nativePlaybackTargetPath, verifiedNativeFiles } from './recordingMedia.mts';
import { processAdDetectionQueue } from './recordingPost.mts';
import { jobs } from './recordingJobs.mts';
import * as segments from './recordingSegments.mts';
import { footageLeft, markEnded } from './recordingPieces.mts'; // R3: segmented recordings
import * as owners from './recordingOwners.mts'; // R5-D1: recordings being deleted, for every job
import { recordingWindow, stopOf } from './recordingWindow.mts';
import { recordingSlots, clashOutcome } from './recordingClash.mts'; // #12, D-42: who records when schedules clash
import * as recordingRows from './recordingRows.mts'; // R6, #217: rows as the API lists them
import { programmeImage, channelLogo, withChannelLogo, withImage, withEndView, withTeams } from './recordingRows.mts';
import * as folderHealth from './recordingFolderHealth.mts'; // 0157
import sharedIngest from './ingest.js'; // Wave 5: shared ingest (docs/SHARED-INGEST.md)
// Split out in the audit (Dec 2026): which provider a recording uses (route), a running capture's watch and stop
// (capture), and what a restart does (startup).
import { channelIdentity, resolveStreamUrl, routeFor, freeCandidate, ingestKeyOf, liveIngestFor, recordingWouldUse, feedFor, chooseProvider,
    announceProviderFor, finiteAnswers } from './recordingRoute.mts';
import { failoverTuning, fastReadTuning, stopTuning, active, stallWatchdogs, askToStop, watchForStall, stopStallWatch, fastReadOf,
    checkFastRead, closeCapture, exitHandled,
    captureEndWhy, heldAgainst, dropFileTail, slatePart, noteSegmentGap } from './recordingCapture.mts';
import * as startup from './recordingStartup.mts';
import { reconcileOnStartup, reconcileJobsOnStartup } from './recordingStartup.mts';
import * as epgMapping from './epgMapping.mts';
import * as notify from './notify.mts';
import * as recordingThumbs from './recordingThumbs.mts';
import * as recordingRules from './recordingRules.mts';
import * as recordingGuideEnd from './recordingGuideEnd.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import type { ShareError } from './shareFs.mts';
import type { Settings } from '../db.mts';
import type { RecordingRow, ScheduledRow, ScheduleStatus, StatusExtra } from '../db/recordingsDb.mts';
import type { CaptureEntry, Continuation, CaptureEnd, EpochStart, EpochState, FeedLost, ShortRun, StartChoice, StartOptions, StartOwner } from './recordingCapture.mts';
import type { EndView, Game, GuideMove, ScoreStore } from './recordingGuideEnd.mts';
import type { Candidate, Choice, Coordinator, Feed, Ingest, Lease, Route, Router } from './recordingRoute.mts';
import type { Listed } from './recordingRows.mts';
import type { WindowRow } from './recordingWindow.mts';

/** What a schedule is made from (POST /recordings/schedule, a rule's pass). */
export interface ProgramAsk {
    sourceId: number; channelItemId: string; channelName?: string | null | undefined; channelLogo?: string | null | undefined; title?: string | null | undefined; description?: string | null | undefined;
    programStart: number; programEnd: number; preBufferMin?: number | undefined; postBufferMin?: number | undefined; createdBy?: number | null | undefined;
    exclude?: Set<number> | null; gameId?: string | null | undefined; guard?: (() => boolean) | null; ruleId?: number | null; listedAs?: string | null; guideId?: string | null;
    /** A rule's own pending booking of this game, on the channel the guide showed before: this one takes its place. */
    replaces?: number | null;
    /** The official game this is for when it is not linked to one (`gameId`): a Test's day. */
    fixtureId?: string | null;
}
/** A schedule made or found for an ask: `reused` and `alreadyScheduled` were there already; `refused` alone is a rule's no longer eligible. */
export type MadeSchedule = (ScheduledRow & { reused?: true; alreadyScheduled?: true; refused?: never }) | { refused: true };
type Clashing = ScheduledRow & { conflictsWith?: number[] | undefined; beatenBy?: number[] | undefined };
interface Listing { itemId: string; guideId: string | null }
interface MoveTarget { sourceId?: unknown; channelItemId?: unknown; stableId?: unknown; programStart?: unknown; programEnd?: unknown; channelName?: string | null; channelLogo?: string | null }
type Row = ReturnType<typeof listScheduled>[number] | Listed<ScheduledRow>;
/** An edit's answer: the row as listed, or why not. */
export type Edited = { row: Row; status?: never; error?: never } | { status: number; error: string; row?: never };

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

// The settings the last tick read, for callers that cannot wait for them (#12's clash list).
let knownSettings: Settings | null = null;

async function getSettings(): Promise<Settings> {
    const { settings } = db;
    knownSettings = await settings.get();
    return knownSettings;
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

/**
 * Where a channel is listed now: { itemId, guideId } or null. One stream (`stableId`) can be listed under several guide ids:
 * the listing is the one with the guide id the client saw (`guideId`), else the one at the position it named. Otherwise the
 * first, with no guide id: nothing says which listing was meant.
 */
function listingOf(sourceId: number, itemId: string, stableId: string | null = null, guideId: string | null = null): Listing | null {
    const { rowTvgId } = epgMapping;
    const rows = getDb().prepare<[number, string], { item_id: string; stable_id: string | null; tvg_id: string | null; data: string | null }>(`SELECT item_id, stable_id, tvg_id, data FROM playlist_items
        WHERE source_id = ? AND type = 'live' AND ${stableId ? 'stable_id' : 'item_id'} = ?
        ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC`).all(sourceId, stableId || String(itemId))
        .map((r) => ({ itemId: String(r.item_id), guideId: rowTvgId(sourceId, r) }));
    const at = rows.find(r => r.itemId === String(itemId));
    if (guideId) {
        const named = at && at.guideId === guideId ? at : rows.find(r => r.guideId === guideId);
        if (named) return named;
        return rows.length ? { itemId: (at || rows[0])!.itemId, guideId } : null;
    }
    return at || (rows.length ? { itemId: rows[0]!.itemId, guideId: null } : null);
}

/** The slot a rule asks for is booked for another game (scheduleFromProgram). */
class SlotTaken extends Error {}

async function scheduleFromProgram({
    sourceId, channelItemId, channelName, channelLogo: channelLogoUrl,
    title, description, programStart, programEnd,
    preBufferMin, postBufferMin, createdBy, exclude = null, gameId = null, guard = null, ruleId = null, listedAs = null, guideId = null, replaces = null, fixtureId = null
}: ProgramAsk): Promise<MadeSchedule> {
    if (!sourceId || !channelItemId) throw new Error('sourceId and channelItemId are required');
    // Store the bare item_id, not the client's composite m3u_<source>_<item>
    channelItemId = bareChannelId(channelItemId);
    if (!programStart || !programEnd || programEnd <= programStart) {
        throw new Error('Valid programStart/programEnd are required');
    }

    const settings = await getSettings();
    const pre = Number.isFinite(preBufferMin) ? preBufferMin : settings.defaultPreBufferMin;
    // #358 (Mark, 20 Nov; C-M): a game ESPN follows stops at ESPN's end, so its usual Finish late is 0, not Settings'
    const post = Number.isFinite(postBufferMin) ? postBufferMin : validGameId(gameId) ? 0 : settings.defaultPostBufferMin;

    // #329: the check and the insert are one synchronous transaction (no await in it), so two requests for one game
    // never both insert, whichever path (the route, a rule) makes them.
    let replaced: ScheduledRow | null = null;
    const write = getDb().transaction((): MadeSchedule => {
        // 1.16.0 (Codex 1100 fix check, high): `guard` (recordingRules: is the rule still eligible?) is asked inside the
        // transaction, after the settings await: false finds and writes nothing
        if (guard && !guard()) return { refused: true } as const;
        // Codex on 4.4.0 (high): the old channel's booking goes only with the new one made: a refusal, a failure or a
        // restart in between leaves it. One that has started, or is no longer the rule's, stays as it is.
        if (replaces && !(replaced = unbook(replaces, ruleId))) return { refused: true } as const;
        // #329: one game, one active schedule (household-wide, as schedules are): a schedule for a fixture game that one
        // already records (or will) answers with that one, marked `alreadyScheduled`, and creates nothing. #347: per
        // airing: an active schedule of the game whose airing overlaps this one (a Test's next day is its own).
        const sameGame = validGameId(gameId) ? scheduledDb.findActiveByGame(gameId, programStart, programEnd) : null;
        if (sameGame) return { ...sameGame, alreadyScheduled: true } as const;

        // `listedAs`: the channel's stable id as the client listed it: a sync since may have put it at another position
        // and another channel at its old one, so the identity decides (as moveScheduled); gone, nothing is made.
        const listed = listingOf(sourceId, channelItemId, listedAs, guideId);
        if (listedAs) {
            if (!listed) throw Object.assign(new Error(`${channelName || 'That channel'} is no longer in the channel list, so it can't be recorded.`), { status: 409, code: 'channel_gone' });
            channelItemId = listed.itemId;
        }

        // One schedule per programme - unless the caller says that one is not this programme's
        // (`exclude`: recordingRules, another episode's schedule in the same slot; 0269).
        // By the channel's identity: its list position may hold another channel's booking since a reorder (#377).
        const stableId = channelIdentity(sourceId, channelItemId);
        const existing = scheduledDb.findByProgram(sourceId, String(channelItemId), programStart, stableId);
        // Codex on 4.4.0 (round 2, high): the slot is another game's: a rule neither counts it as this game's booking nor gives
        // up the one it has. Thrown, so nothing of this transaction stays
        // (round 3: also one booked for a Test's day, whose game is in schedule_fixture alone, and one asked for by such a day: `fixtureId`)
        const wanted = validGameId(gameId) ? gameId : fixtureId, its = existing && ruleId !== null && wanted ? scheduledDb.gameOf(existing) : null;
        if (its && its !== wanted) throw new SlotTaken();
        // Codex on 1113 (high): marked `reused` (not enumerable: never in an answer), so a rule never takes it for its own
        // Codex on 4.4.0 (round 3): a viewer's own that a rule finds is not linked to the game: the link decides when it ends, and that is its maker's to say
        if (existing && !(exclude && exclude.has(existing.id))) return reused(ruleId !== null && existing.rule_id === null ? existing : linkGame(existing, gameId));
        // #347 (Codex, Apple batch sign-off; D-72): this airing's recording is still being cancelled: nothing new until it
        // has stopped (a replacement made now would race the stop)
        const going = scheduledDb.findCancellingFor({ gameId: validGameId(gameId) ? gameId : null, start: programStart, end: programEnd,
            sourceId, channelItemId: String(channelItemId), stableId });
        if (going) throw refusal('cancelling', going, 'That recording is still being cancelled. Try again in a moment.');

        const created = scheduledDb.create({
            title: title || 'Untitled Program',
            description: description || null,
            source_id: sourceId,
            channel_item_id: String(channelItemId),
            // What the schedule is FOR. Resolved now, while the playlist still says
            // where this channel is; by the time it records, the position may not.
            channel_stable_id: stableId,
            guide_id: listed ? listed.guideId : null,
            channel_name: channelName || null,
            channel_logo: channelLogo(channelLogoUrl),
            program_start: programStart,
            program_end: programEnd,
            pre_buffer_min: pre!,
            post_buffer_min: post!,
            created_by: createdBy || null,
            created_at: Date.now(),
            // #409 (Codex fix check on 1118, high): a rule's pass: its rule_id and its schedule_rule_made entry with the insert itself, never
            // stamped afterwards (a later stamp could take a row it only found)
            rule_id: Number.isInteger(ruleId) ? ruleId : null
        });
        // R6: the programme's artwork, when the guide has it.
        const image = programmeImage(sourceId, channelItemId, programStart);
        if (image) {
            getDb().prepare('UPDATE scheduled_recordings SET image_url = ? WHERE id = ?').run(image, created.id);
            return linkGame(scheduledDb.getById(created.id)!, gameId);
        }
        return linkGame(created, gameId);
    });
    let answer: MadeSchedule;
    try { answer = write(); } catch (err) {
        if (err instanceof SlotTaken) return { refused: true };
        throw err;
    }
    if (replaced) saidUnbooked(replaced, ruleId, 'game moved to another channel');
    return answer;
}

/** Codex on 1113: a schedule that was already there (found, not made). */
function reused(schedule: ScheduledRow): MadeSchedule {
    if (schedule) Object.defineProperty(schedule, 'reused', { value: true, enumerable: false });
    return schedule;
}

/** #347: POST /recordings/schedule's 409 `cancelling` (C-M): the schedule it is about, with words for people. */
function refusal(code: string, schedule: ScheduledRow, message: string) {
    return Object.assign(new Error(message), { status: 409, code, scheduleId: schedule.id });
}

/** #217: a schedule made for a fixture game (`gameId`) records until that game ends (recordingGuideEnd.eventStop). */
const GAME_ID_RE = /^[\x21-\x7e]{1,200}$/; // a collector id ("espn:soccer/eng.1:123", "aflw:…"): printable, no spaces
const validGameId = (gameId: unknown): gameId is string => typeof gameId === 'string' && GAME_ID_RE.test(gameId);
function linkGame(schedule: ScheduledRow, gameId: unknown): ScheduledRow {
    if (!schedule || schedule.sport_game_id || !validGameId(gameId)) return schedule;
    getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ? AND sport_game_id IS NULL').run(gameId, schedule.id);
    recordingRows.saveGameTeams(gameId); // Codex fix check on 1.4.3 (high): its sides, kept past the catalogue
    return scheduledDb.getById(schedule.id)!;
}

const RECENT_PROBLEMS_MS = 7 * 24 * 60 * 60 * 1000; // how long a missed/failed schedule stays visible (0156)

/**
 * The upcoming/in-progress list, same as ever, plus - only when asked - schedules
 * that ended up missed or failed whose programme ended within the last 7 days
 * (0156). Without `includeRecent` the result is exactly listUpcoming(): the plain
 * route stays byte-for-byte compatible with what the Apple client already decodes.
 */
// #12: why a due recording waits for the recording slot, and why it was missed if it never got one.
const SLOT_REASON = 'Another recording is using the recording slot.';
const SLOT_MISSED = 'Other recordings used every recording slot for the whole programme (Settings → Recordings: simultaneous recordings).';

/** #12: how many provider connections the active recordings hold (recordings on one shared ingest are one). */
function recordingConnections(): number {
    const keys = new Set();
    let own = 0;
    for (const entry of active.values()) {
        if (entry.ingestKey) keys.add(entry.ingestKey); else own++;
    }
    return keys.size + own;
}

/**
 * #12, #133: the ingest key of an active recording this schedule would join: a candidate of its resolved route has a
 * live shared ingest that a running recording reads, so recording it costs no connection. null otherwise (sharing
 * off, nothing recording, the channel's URL changed since, or it cannot be resolved).
 */
async function sharedRecordingKey(schedule: ScheduledRow, settings: Settings): Promise<string | null> {
    if (!ingest.enabled(settings)) return null;
    const keys = new Set([...active.values()].map(entry => entry.ingestKey).filter(Boolean));
    if (!keys.size) return null;
    let route;
    try { route = await routeFor(schedule); } catch (e) { return null; }
    for (const candidate of route.candidates) {
        if (!liveIngestFor(candidate)) continue;
        const key = ingestKeyOf(candidate);
        if (keys.has(key)) return key;
    }
    return null;
}

/**
 * #12 (D-42): choose a schedule over the ones it clashes with ("Record this one instead"). Only one that has not
 * started; a running recording is never stopped by a choice. -> the schedule as listed, or null (unknown or started).
 */
function chooseScheduled(id: number, settings: Settings | null = null, { expectBeatenBy = null }: { expectBeatenBy?: unknown } = {}): ({ changed: true; beatenBy: number[] } | (Row & { changed?: never })) | null {
    const row = scheduledDb.getById(id);
    if (!row || !['scheduled', 'waiting'].includes(row.status)) return null;
    // 1.18.0 (Codex fix check, medium): the winners the viewer was asked about. Checked here, with no await before the
    // choice is stored, so another device's change in between is never displaced unseen: { changed, beatenBy } instead.
    if (Array.isArray(expectBeatenBy)) {
        const now = (listScheduled({ settings }).find(r => r.id === id)?.beatenBy || []).slice().sort((a, b) => a - b);
        const asked = [...new Set(expectBeatenBy)].sort((a, b) => a - b);
        if (now.length !== asked.length || now.some((v, i) => v !== asked[i])) return { changed: true, beatenBy: now };
    }
    scheduledDb.choose(id);
    choiceEpoch++; // 0411: a start already under way re-checks that it still wins (startStillWanted)
    if (row.status === 'waiting' && String(row.error || '').startsWith(CLASH_PREFIX)) setScheduleStatus(id, 'scheduled', { error: null });
    console.log(`[Recordings] Schedule #${id} "${row.title}": chosen over its clashes`);
    return listScheduled({ settings }).find(r => r.id === id) || null;
}

function listScheduled({ includeRecent = false, settings = null }: { includeRecent?: boolean; settings?: Settings | null } = {}) {
    // R6 (additive): `image` in place of image_url, the only change to these rows.
    // #12 (C-M, additive): `conflictsWith` lists the schedules this one clashes with, when there are any.
    // #12 (D-42, additive): `beatenBy` lists those that win its clashes: this one waits for them (clashReason).
    const rows = scheduledDb.listUpcoming();
    const known = settings || knownSettings || {};
    const found = clashOutcome(rows, known).conflicts;
    const beatenBy = holds(rows, known);
    const upcoming = rows.map((r): Clashing => found.has(r.id) || beatenBy.has(r.id)
        ? { ...r, conflictsWith: found.get(r.id) || beatenBy.get(r.id), ...(beatenBy.has(r.id) ? { beatenBy: beatenBy.get(r.id) } : {}) } : r)
        .map(withEndView(rows)).map(withImage) as Listed<Clashing & EndView>[];
    // 1.3.1 (C-M): a game schedule names its two sides ()
    if (!includeRecent) return withTeams(upcoming);
    const problems = scheduledDb.findRecentProblems(Date.now() - RECENT_PROBLEMS_MS);
    const recent: typeof upcoming = problems.map(withEndView(problems)).map(withImage);
    return withTeams([...upcoming, ...recent]);
}

/**
 * #49 (0444): "Change recording": a schedule's start-early / finish-late minutes. `pre`/`post` are whole minutes or
 * null (unchanged); the caller has validated them. Start and stop are never stored: every reader works them out from
 * program_start/program_end and these two columns (findDueToStart, stopTimeOf with its event stop and 4 h cap), so
 * changing the columns is the whole edit. Not started (`scheduled`, `waiting`): both may change. Recording: only `post`,
 * and the hard stop is re-armed from the database (armHardStop), as when the guide moves an end. A change that puts the
 * stop at or before now is refused (stopping now is the Stop action's job). A rule's schedule keeps its `rule_id`.
 * Returns { row } (as listed) or { status, error }.
 */
function editScheduled(id: number, { pre = null, post = null }: { pre?: number | null; post?: number | null } = {}, { now = Date.now(), settings = null }: { now?: number; settings?: Settings | null } = {}): Edited {
    const schedule = scheduledDb.getById(id);
    if (!schedule || !['scheduled', 'waiting', 'recording'].includes(schedule.status) || schedule.cancelling) {
        return { status: 404, error: 'No upcoming or running schedule with that id' };
    }
    if (schedule.status === 'recording' && pre !== null) {
        return { status: 409, error: 'This recording has started, so it cannot start earlier or later.' };
    }
    const next = { ...schedule, ...(pre !== null ? { pre_buffer_min: pre } : {}), ...(post !== null ? { post_buffer_min: post } : {}) };
    if (post !== null && stopTimeOf(next) <= now) {
        return { status: 409, error: 'That would end the recording now. Use Stop instead.' };
    }
    getDb().prepare('UPDATE scheduled_recordings SET pre_buffer_min = ?, post_buffer_min = ? WHERE id = ?')
        .run(next.pre_buffer_min, next.post_buffer_min, id);
    choiceEpoch++; // 0445 (Codex 0444 round 1, high): new times can change who wins a clash; a start under way re-checks
    console.log(`[Recordings] Schedule #${id} "${schedule.title}": start early ${next.pre_buffer_min} min, finish late ${next.post_buffer_min} min`);
    const entry = active.get(id);
    if (schedule.status === 'recording' && entry && !entry.stopRequested) armHardStop(id, entry);
    const row = listScheduled({ settings }).find(r => r.id === id) || withImage(scheduledDb.getById(id)!);
    return { row };
}

/**
 * #329 (Codex round 1): "Record on B instead", atomically. In one synchronous transaction the schedule, still
 * `scheduled` or `waiting`, is pointed at the target channel and programme (as POST /recordings/schedule takes them):
 * the same row, so its game link (one game, one schedule), padding and id stay. It becomes the viewer's own pick
 * (`rule_id` cleared, so its rule leaves it alone) and waits afresh (status `scheduled`, no reason, no clash choice).
 * -> { row } as GET /scheduled lists it, or { status, error }: 400 a target scheduling would refuse, 404 unknown, 409
 * recording (never stopped by a move) or finished, or another schedule already has the target programme.
 */
function moveScheduled(id: number, target: MoveTarget = {}, { settings = null }: { settings?: Settings | null } = {}): Edited {
    const sourceId = Number(target.sourceId);
    const programStart = Number(target.programStart), programEnd = Number(target.programEnd);
    if (!Number.isInteger(sourceId) || sourceId <= 0 || !target.channelItemId || typeof target.channelItemId !== 'string'
        || !Number.isFinite(programStart) || !Number.isFinite(programEnd) || programStart <= 0 || programEnd <= programStart) {
        return { status: 400, error: 'sourceId, channelItemId, programStart and programEnd are required' };
    }
    // 1080 (#329, Codex round 2 on 1.6.2, high): optional `stableId`, the channel's identity as the client listed it
    const stableId = typeof target.stableId === 'string' && target.stableId.trim() ? target.stableId.trim() : null;
    if (target.stableId !== undefined && target.stableId !== null && !stableId) return { status: 400, error: 'stableId must be a channel id' };
    const result = getDb().transaction(() => {
        const row = scheduledDb.getById(id);
        if (!row) return { status: 404, error: 'No upcoming schedule with that id' };
        const where = row.channel_name || 'its channel';
        if (row.status === 'recording') return { status: 409, error: `It is already recording on ${where}; stop it first to record on another channel.` };
        if (!['scheduled', 'waiting'].includes(row.status) || row.cancelling) return { status: 409, error: 'This recording has finished or no longer exists, so it cannot be moved.' };
        // 1080 (Apple Codex review, high): never onto an airing that has already ended (it would be missed at once)
        if (programEnd <= Date.now()) return { status: 409, error: `That airing has already ended. It still records on ${where}.` };
        // 1080: a lineup sync since the client loaded may have listed that channel at another position (and given its old one
        // to another channel): the identity decides where it is now; gone from the lineup, nothing changes.
        let channelItemId = String(bareChannelId(target.channelItemId));
        const listed = listingOf(sourceId, channelItemId, stableId);
        if (stableId) {
            if (!listed) return { status: 409, error: `${target.channelName || 'That channel'} is no longer in the channel list, so it cannot be moved there. It still records on ${where}.` };
            channelItemId = listed.itemId;
        }
        // 1083 (Apple Codex round 2, medium): already there (a retry whose answer was lost, or a stale page): nothing is
        // written, so the rule link, the clash choice and the waiting state stay.
        // Codex fix check of 1083: the same feed by its identity (a position can be recycled to another feed, or the feed
        // listed elsewhere), the position only for a row without one; the same airing by its start (the guide may have
        // moved its end since: that is kept).
        const identity: string | null = stableId || channelIdentity(sourceId, channelItemId);
        const sameFeed = Number(row.source_id) === sourceId
            && (row.channel_stable_id ? row.channel_stable_id === identity : String(row.channel_item_id) === channelItemId);
        if (sameFeed && Number(row.program_start) === programStart) return { same: row };
        const there = scheduledDb.findByProgram(sourceId, channelItemId, programStart, identity);
        if (there && there.id !== id) return { status: 409, error: `Something else is already set to record on ${there.channel_name || 'that channel'} at that time.` };
        // #347 (Codex sign-off): one game, one active schedule per airing, as POST /recordings/schedule: never moved onto an
        // airing another active schedule of the same game overlaps
        const same = validGameId(row.sport_game_id) ? scheduledDb.findActiveByGame(row.sport_game_id, programStart, programEnd, id) : null;
        if (same) return { status: 409, error: `This game is already set to record on ${same.channel_name || 'another channel'} at that time.` };
        // the new programme's own guide slot: an end the guide moved for the old one (program_end_original) goes with it
        getDb().prepare(`UPDATE scheduled_recordings SET source_id = ?, channel_item_id = ?, channel_stable_id = ?, guide_id = ?, channel_name = ?,
            channel_logo = ?, program_start = ?, program_end = ?, program_end_original = NULL, image_url = ?, rule_id = NULL, status = 'scheduled', error = NULL,
            chosen_at = NULL, clash_winner = NULL WHERE id = ?`)
            .run(sourceId, channelItemId, stableId || channelIdentity(sourceId, channelItemId), listed ? listed.guideId : null, target.channelName || null,
                channelLogo(target.channelLogo), programStart, programEnd, programmeImage(sourceId, channelItemId, programStart), id);
        // #409: no longer the rule's, so no longer the rule's own making either (an unfollow leaves it)
        getDb().prepare('DELETE FROM schedule_rule_made WHERE schedule_id = ?').run(id);
        return { from: row, to: scheduledDb.getById(id) };
    })();
    if (result.error) return result;
    if (result.same) return { row: listScheduled({ settings }).find(r => r.id === id) || withImage(result.same) };
    coordinator.clearPrompt(id); // a viewer asked for the old channel's connection is asked no more
    choiceEpoch++; // a start under way re-checks (startStillWanted: the row no longer names its channel)
    console.log(`[Recordings] Schedule #${id} "${result.to!.title}" moved from ${result.from!.channel_name || '?'} to ${result.to!.channel_name || '?'}`);
    return { row: listScheduled({ settings }).find(r => r.id === id) || withImage(result.to!) };
}

/**
 * scheduledDb.setStatus, plus one log line per actual status change (0156).
 *
 * `schedule` is either the row already in hand (its `.status` is trusted as
 * "before", no extra query) or a bare id (the current row is read first to
 * find it). Every path that changes a schedule's status goes through this -
 * including the `missed` paths in tick() and reconcileOnStartup(), which used
 * to set the status with no log line at all - so nothing is silent. A status
 * that does not actually change is never logged (the tick's own guard around
 * `waiting` already avoided repeating that one; this covers every other
 * caller the same way, since "before" and "after" are simply compared).
 */
function setScheduleStatus(schedule: ScheduledRow | number, status: ScheduleStatus, extra: StatusExtra = {}, { pendingOnly = false }: { pendingOnly?: boolean } = {}): ScheduledRow | null | undefined {
    const id = (typeof schedule === 'object' && schedule !== null) ? schedule.id : schedule;
    const before = (typeof schedule === 'object' && schedule !== null) ? schedule : scheduledDb.getById(id);
    const prevStatus = before?.status;
    // #305: a schedule that waited keeps no reason once it records (unless the caller gives one).
    if (status === 'recording') extra = { error: null, clash_winner: null, ...extra };
    // #347 (Codex): the scheduler's own writes only while it is still pending and not being cancelled
    const updated = pendingOnly ? scheduledDb.setStatusIfPending(id, status, extra) : scheduledDb.setStatus(id, status, extra);
    if (updated && prevStatus && prevStatus !== status) {
        const title = updated.title || before?.title || 'Untitled';
        const channel = updated.channel_name || before?.channel_name || 'Unknown channel';
        const reason = extra.error ? `: ${extra.error}` : '';
        console.log(`[Recordings] Schedule #${id} "${title}" (${channel}): ${prevStatus} -> ${status}${reason}`);
        if (status === 'failed') {
            try { notify.recordingFailed(updated || before, extra.error); } catch (e) { /* best-effort (R11) */ }
        }
    }
    return updated;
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
/** #220: a recording or schedule that is not there: the route answers 404 (the text stays, C-M). */
const notFound = (message: string) => Object.assign(new Error(message), { status: 404 });

/**
 * Cancel (or, for a failed or missed one, delete) a schedule. #347: an active one is marked `cancelling` at once, before
 * anything is awaited, so while its recording stops a new request for the same programme or game makes a new schedule
 * (never this one, which the cancel then ends), and nothing starts it; a cancel that fails clears the mark (its status is
 * unchanged), as does one that finishes.
 */
async function cancelScheduled(id: number, { cancelOnly = false }: { cancelOnly?: boolean } = {}) {
    const schedule = scheduledDb.getById(id);
    if (!schedule) throw notFound('Scheduled recording not found');
    // 1.18.0 (Codex R1, high): a cancel only (an app's held Undo) never deletes a problem and its failed files.
    if (cancelOnly && (schedule.status === 'failed' || schedule.status === 'missed')) {
        const err: Error & { status?: number; code?: string; scheduleStatus?: string } = new Error('That recording has already ended.');
        err.status = 409;
        err.code = 'ended';
        err.scheduleStatus = schedule.status;
        throw err;
    }
    const marked = ['scheduled', 'waiting', 'recording'].includes(schedule.status) && scheduledDb.setCancelling(id, true);
    try {
        return await cancelMarked(id, schedule);
    } finally {
        if (marked) scheduledDb.setCancelling(id, false);
    }
}

/**
 * #377: a rule's booking, not started, whose game is off (recordingRules): cancelled, no longer the rule's, and every rule's hit on it cleared (no viewer cancelled it), so the
 * game is booked afresh. One transaction (Codex round 1): a
 * restart between a cancel and its clean-up would leave it looking like a viewer's no to the game. -> whether it was
 */
function cancelOffBooking(id: number, ruleId: number | null): boolean {
    const row = unbook(id, ruleId);
    if (row) saidUnbooked(row, ruleId, 'game is off');
    return Boolean(row);
}

/** The rows of it; its caller says so once they are written. -> the booking as it was, or null (started, or not the rule's). */
const unbook = (id: number, ruleId: number | null): ScheduledRow | null => getDb().transaction(() => {
    const live = stillPending(id);
    if (!live || live.rule_id !== ruleId) return null;
    getDb().prepare("UPDATE scheduled_recordings SET status = 'cancelled', rule_id = NULL WHERE id = ?").run(id);
    getDb().prepare('DELETE FROM schedule_rule_made WHERE schedule_id = ?').run(id);
    getDb().prepare('DELETE FROM recording_rule_hits WHERE schedule_id = ?').run(id);
    return live;
})();
function saidUnbooked(row: ScheduledRow, ruleId: number | null, why: string): void {
    coordinator.clearPrompt(row.id);
    console.log(`[Recordings] Schedule #${row.id} "${row.title}" (${row.channel_name || '?'}): ${row.status} -> cancelled: rule #${ruleId}'s ${why}`);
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
function deleteRecording(id: number): Promise<void> {
    if (deleting.has(id)) return deleting.get(id)!;
    const run = deleteRecordingOnce(id).finally(() => deleting.delete(id));
    deleting.set(id, run);
    return run;
}

async function deleteRecordingOnce(id: number): Promise<void> {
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
        files.push(rec.file_path, native, `${native}.partial`, compressed, `${compressed}.partial`, `${base}.mkv`, ...(ownTs ? [`${base}.ts`] : []), `${base}.mp4`);
    }
    // #141: through shareFs. A file the share stops answering on is listed (as the file it was) and
    // removed once the share answers again; the deletion goes on.
    const left: { path: string; identity: string | null }[] = [];
    const anotherRecords = getDb().prepare('SELECT 1 FROM recordings WHERE (file_path = ? OR segment_original = ?) AND id != ? LIMIT 1');
    for (const file of new Set(files)) {
        // #151: a name in this one's family that another recording points at is that recording's.
        if (anotherRecords.get(file, file, id)) continue;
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
        const winner = holderOf(schedule.id, knownSettings || {});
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
    const off = recordingRules.offBooking(now);
    if (off === 'moved') return false; // its game has another date: held while the guide is looked at for it (settleMoved)
    if (off) {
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

/** #329: does the schedule row as it is now name another channel or programme than the one a start began for? */
function movedFrom(now: ScheduledRow, schedule: ScheduledRow): boolean {
    return now.source_id !== schedule.source_id || now.channel_item_id !== schedule.channel_item_id || now.program_start !== schedule.program_start
        || (now.channel_stable_id ?? null) !== (schedule.channel_stable_id ?? null);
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
    const minFreeGB = Number.isFinite(settings.minFreeSpaceGB) ? settings.minFreeSpaceGB : 10;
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
/** #347 (Codex): the schedule as it is now, while it is still the tick's to start (pending, not being cancelled), else null. */
function stillPending(id: number): ScheduledRow | null {
    const now = scheduledDb.getById(id);
    return now && ['scheduled', 'waiting'].includes(now.status) && !now.cancelling ? now : null;
}

/** #12 (D-42): why a schedule that loses its clash waits, naming the one that wins it. */
function clashReason(winner: ScheduledRow): string {
    const how = winner.status === 'recording' ? 'which is recording' : winner.status === 'completed' ? 'which recorded instead'
        : winner.chosen_at ? 'which was chosen instead' : 'which was scheduled first';
    return `Clashes with “${winner.title || 'another recording'}”, ${how}.`;
}
const CLASH_PREFIX = 'Clashes with ';
let choiceEpoch = 0;

/**
 * 0411 (0410 Codex round 1, high): the schedules each one waits for, by id: those that win its clash now (clashOutcome,
 * `hard`), else the winner it already lost to (`clash_winner`), for as long as that one holds: until it is cancelled,
 * deleted or never started (missed), or their windows no longer overlap. A winner that recorded or failed keeps the
 * hold, so a loser never records the part after the winner (D-42: it waits until someone chooses it). The overlap is
 * judged to `floor`, not an overrun (`stopsAt`): a schedule due during a winner's overtime is not held for it and starts late.
 */
function holds(rows: ScheduledRow[], settings: Partial<Settings>): Map<number, number[]> & { epoch?: number } {
    const out = new Map(clashOutcome(rows, settings, { hard: true }).beatenBy);
    const windowOf = (r: ScheduledRow): [number, number] => { const w = recordingWindow(r); return [w.startsAt, w.floor]; };
    for (const r of rows) {
        if (out.has(r.id) || !r.clash_winner || r.status !== 'waiting') continue;
        const w = scheduledDb.getById(r.clash_winner);
        if (!w || ['cancelled', 'missed'].includes(w.status)) continue;
        // 0412: never a hold back on one this schedule now beats (two waiting on each other would both be missed)
        if ((out.get(w.id) || []).includes(r.id)) continue;
        const [a0, a1] = windowOf(r), [b0, b1] = windowOf(w);
        if (a0 < b1 && b0 < a1) out.set(r.id, [w.id]);
    }
    return out;
}
/** The schedule `id` waits for now, or null. */
function holderOf(id: number, settings: Partial<Settings>): ScheduledRow | null | undefined {
    const winner = (holds(scheduledDb.listUpcoming(), settings).get(id) || [])[0];
    return winner ? scheduledDb.getById(winner) : null;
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
    const minFreeGB = Number.isFinite(settings.minFreeSpaceGB) ? settings.minFreeSpaceGB : 10;
    try {
        const root = await getRecordingsRoot();
        const share = await checkRecordingsFolderAsync(root, minFreeGB); // #8
        if (!share.ok) console.warn(`[Recordings] Schedule #${schedule.id} records into appdata; ${refusalMessage(share, root, minFreeGB)} (the MP4 waits until it is usable)`);
    } catch (err) {
        console.warn(`[Recordings] Schedule #${schedule.id} records into appdata; ${(err as Error).message} (the MP4 waits until it is usable)`);
    }

    const candidate = route.candidates[index]!;
    if (!startStillWanted(schedule, owner)) return false;
    const feed = await feedFor(settings, candidate, route, schedule, joinId); // Wave 5
    if (!startStillWanted(schedule, owner)) return abandonStart(schedule, feed);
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
        resumeLater(schedule, { recordingId: recording.id, workDir, resumes: 0, why: 'the capture could not start' }, Date.now(), true);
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
    const recording = recordingsDb.create({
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
    const workDir = segments.workDirFor(recording.id);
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

/** How much of the recording was missed before it started (a viewer held it back). */
function noteLateStart(schedule: ScheduledRow, recordingId: number): void {
    const intendedStart = recordingWindow(schedule).startsAt;
    const lateBy = Date.now() - intendedStart;
    if (lateBy > 30000) {
        recordingsDb.markPartial(recordingId, lateBy);
        console.log(`[Recordings] #${recordingId} starts ${Math.round(lateBy / 60000)} min into the programme`);
    }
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
        spawnedAt: now, lastSize: 0, lastGrowthAt: now, played: false,
        stopRequested: false, stalled: false,
        // Wave 5: the shared feed it reads (null: its own connection), and why that feed ended.
        feed, ingestKey: feed ? ingest.keyOf(feed.ingest!.pool, candidate.url) : null, feedLost: null,
        // #274: what the feed had handed over when the capture last grew (here: when the part started); captureActivity.
        feedBytesAtGrowth: feed ? feed.bytesOut : null,
        // #333: the shared ingest refused this candidate as a file with a length; set once the part reads a file (fastReadOf).
        finiteAnswer: !feed && finiteAnswers.delete(candidate), fastRead: null
    };
    active.set(schedule.id, entry);
    continuations.delete(schedule.id); // from here on it runs: never queued as well
    watchForStall(entry);
    // Every capture, not only a fed one: "q" written to one whose ffmpeg already exited raises EPIPE here, and with no
    // listener it would be an uncaught exception.
    proc.stdin.on('error', () => { /* ffmpeg exited first */ });
    if (feed) {
        // Why the feed ended; its queued bytes still drain, and pipe() then ends stdin.
        feed.on('ingest-end', (why: FeedLost) => { entry.feedLost = why; });
        feed.pipe(proc.stdin);
        proc.on('close', () => feed.leave());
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
            else resumeLater(schedule, { recordingId, workDir, resumes: resumes + 1, why: 'the capture ended' }, entry.lastGrowthAt ?? entry.spawnedAt);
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
    const unrequested = !entry.stopRequested && now < currentStopTime(schedule) - failoverTuning.endGraceMs;
    // #333: a direct capture that read a file faster than real time over the whole part (the placeholder sent at once).
    if (unrequested && !entry.fastRead) {
        entry.fastRead = fastReadOf(entry, now);
        if (entry.fastRead) {
            console.warn(`[Recordings] #${entry.recordingId}: part ${entry.segmented.epoch} read a file, not the live channel ` +
                `(${entry.fastRead.mediaSec} s of media in ${entry.fastRead.wallSec} s${entry.fastRead.finiteAnswer ? '; the provider answered with a length' : ''})`);
        }
    }
    const providerReason = entry.stalled || providerFailureIn(entry.stderrTail) || entry.feedLost?.providerReason === true || !!entry.fastRead;
    // #260 (0499): why this capture ended, always logged (the São Paulo GP's said nothing).
    const why = captureEndWhy(entry, exitCode);
    if (unrequested) {
        // #260 (0499): any early end continues the same recording (a new epoch, the gap noted), not only a provider's
        // failure with a backup configured: one provider is tried again. It starts again at once after a provider's failure
        // on a multi-provider route (as before) or a capture that had run a minute; one that ended sooner waits for the
        // next tick, so a capture that keeps ending cannot spin.
        const failover = entry.route.multi && providerReason;
        const ranLong = now - entry.spawnedAt >= failoverTuning.resumeAtOnceAfterMs;
        // #284: short captures that failed over in a row, and the candidate count of the route the run started on: each
        // provider gets one immediate try (one pass round that route), then a short capture waits for the tick.
        const prior = entry.segmented.shortRun;
        const shortRun = failover && !ranLong
            ? { count: (prior?.count || 0) + 1, of: prior?.of || entry.route.candidates.length }
            : null;
        const atOnce = ranLong || (shortRun && shortRun.count < shortRun.of);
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
        else if (held === 'channel') providerRouting.quarantine(candidate?.providerId, candidate?.channelKey);
        else if (held === 'provider') providerRouting.noteFailure(candidate, entry.route.primaryKey);
        console.warn(`[Recordings] #${entry.recordingId} ended early (${why})` +
            (entry.route.multi && candidate?.providerName ? ` on ${candidate.providerName}` : '') +
            '; it continues in the same recording' + (entry.segmented.resumes ? ` (continued ${entry.segmented.resumes} times so far)` : ''));
        // #302: the gap runs from the part's last growth (its spawn when it never grew), not from its exit: a stall is
        // noticed stallMs after the last growth, and a shared feed may spend its reconnect before it ends the part, and
        // that silent time is inside the part. A chain of parts that never grow then adds up to the whole silent span,
        // each gap ending where the next begins (at a part's spawn).
        // #302 (Opus L3): a part that wrote nothing is still the same outage, so its gap adds to the current one's total
        // instead of counting another ("Gaps: 1, N s" for one outage, however many tries it took).
        // #288 (Opus L4): the outage runs from the recording's last growth; a part that grew starts a new one (the pace
        // goes back to normal), one that wrote nothing carries it on. continuePart backs off on a long one.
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
        const lostAt = Math.min(now, slateOnly || fileOnly ? entry.spawnedAt ?? now : entry.lastGrowthAt ?? entry.spawnedAt ?? now);
        continuations.set(schedule.id, {
            schedule, lostAt, starting: false, waitingLogged: false,
            newGap: grew,
            outageSince: grew ? lostAt : (entry.segmented.outageSince ?? lostAt), lastTryAt: entry.spawnedAt ?? now,
            resume: { recordingId: entry.recordingId, workDir: entry.segmented.workDir, resumes: entry.segmented.resumes + 1, shortRun,
                why: failover ? 'the provider dropped out' : `the capture ended (${why})` }
        });
        if (!atOnce) return;
        return continuePart(schedule.id).catch((err: Error) =>
            console.error(`[Recordings] Could not continue schedule #${schedule.id}:`, err.message));
    }
    endSegmentCapture(schedule.id, entry.recordingId, { exitCode, stderrTail: entry.stderrTail, inputUrl: entry.inputUrl });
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
        markEnded(segments.workDirFor(recordingId), opts.why ?? null); // for a restart before it is saved
        console.error(`[Recordings] The end of recording #${recordingId} could not be saved (${(err as Error).message}); tried again next tick`);
    }
}
function writeCaptureEnd(scheduleId: number, recordingId: number, { exitCode = null, stderrTail = [], why = null, inputUrl = null }: CaptureEnd): void {
    const rec = recordingsDb.getById(recordingId);
    // A later try: its schedule may have been cancelled (or ended for a viewer) meanwhile, and keeps that.
    const endSchedule = (status: ScheduleStatus, extra: StatusExtra): void => {
        if (scheduledDb.getById(scheduleId)?.status === 'recording') setScheduleStatus(scheduleId, status, extra);
    };
    if (!rec) return endSchedule('failed', { error: 'Recording failed: it was deleted' });
    if (rec.segment_state !== 'capturing') return; // ended already
    segments.sealAll(rec.work_dir!);
    const count = segments.archiveSegmentCount(rec.work_dir!);
    const startedAt = rec.started_at || Date.now();
    // Both rows or neither: a kill between them left the schedule 'recording', which the restart then called a failure.
    const together = (write: () => void): void => getDb().transaction(write)();
    if (count > 0 || footageLeft(rec.work_dir!)) { // pieces without a list (appdata full): kept, and listed by the queue
        together(() => {
            recordingsDb.setSegmentFields(recordingId, {
                segment_state: 'finishing', ended_at: Date.now(),
                duration_sec: Math.round(segments.recordedSeconds(rec.work_dir!))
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

/** An epoch folder made for a part that did not start: only ever an empty one. */
function removeEmpty(dir: string): void { try { fs.rmdirSync(dir); } catch (e) { /* not empty, or gone */ } }

/**
 * Start a queued part on the first candidate with a free connection - the provider
 * that died is quarantined for this channel (or down), so the route leaves it out.
 * Nothing free: wait for the next tick, as a declined recording does (no prompt).
 * Past the stop time: the schedule ends with the parts it has.
 */
async function continuePart(scheduleId: number, now = Date.now()): Promise<unknown> {
    const cont = continuations.get(scheduleId);
    if (!cont || cont.starting) return;
    const schedule = cont.schedule;
    // #217 (0440 Codex round 1, high): a part waiting for a provider checks its game before its stored stop is taken as
    // the end (followEvents sees running captures only), so a game still on keeps it waiting and then recording.
    followEvent(scheduleId, now);
    if (now >= currentStopTime(schedule)) {
        continuations.delete(scheduleId);
        endSegmentCapture(scheduleId, cont.resume.recordingId);
        return;
    }
    // #288 (Mark, 14 Nov; Opus L4): past backoffAfterMs of an outage, at most one try per backoffEveryMs (an immediate
    // try per provider included), so a long outage is not a provider connection every 15 s for hours.
    if (cont.outageSince != null && cont.lastTryAt != null && now - cont.outageSince >= failoverTuning.backoffAfterMs &&
        now - cont.lastTryAt < failoverTuning.backoffEveryMs) return;
    if (cont.notStarted && cont.lastTryAt! >= now) return; // failed in this very tick: the next one tries it again
    cont.starting = true;
    try {
        const settings = await getSettings();
        let route = null;
        try { route = await routeFor(schedule); } catch (e) { route = null; }
        // (Backups removed meanwhile: the route is the primary alone, tried the same way.)
        let index = route ? freeCandidate(route, settings) : -1;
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
        let folder: ReturnType<typeof segments.nextEpoch> | undefined, feed: Feed | null = null;
        const notNow = (why: string): void => { // still queued: tried again
            leaveFeed(feed);
            cont.lastTryAt = Date.now();
            console.error(`[Recordings] #${rec.id} could not continue (${why}); tried again next tick`);
        };
        try { folder = segments.nextEpoch(rec.work_dir!); } catch (err) { return notNow((err as Error).message); }
        feed = await feedFor(settings, route!.candidates[index]!, route, schedule); // Wave 5
        if (!ours()) { removeEmpty(folder.dir); return abandonStart(schedule, feed); }
        if (mustJoin && !(feed && ingestKeyOf(route!.candidates[index]!) === mustJoin)) { removeEmpty(folder.dir); return notNow('the recording it joins has ended'); }
        // #302 (Codex round 1): the gap ends when the next part is spawned, after the feed is awaited (a shared
        // ingest's subscribe can spend ~10 s timing out): that wait is missing too, and the next part's gap counts
        // from its spawn, so the gaps touch.
        const gapMs = Date.now() - cont.lostAt;
        try {
            spawnEpoch(schedule, settings, { recordingId: rec.id, workDir: rec.work_dir!, route: route!, index, resumes: cont.resume.resumes, shortRun: cont.resume.shortRun, feed, folder,
                outageSince: cont.outageSince ?? null });
        } catch (err) {
            if (active.has(scheduleId)) throw err;
            removeEmpty(folder.dir);
            return notNow((err as Error).message);
        }
        noteSegmentGap(rec.id, gapMs, cont.resume.why || 'the provider dropped out', { newGap: cont.newGap !== false });
        if (route!.candidates[index]!.providerId !== rec.provider_id) recordingsDb.setProvider(rec.id, route!.candidates[index]!.providerId ?? null);
        console.log(`[Recordings] #${rec.id} continues after ${Math.round(gapMs / 1000)}s` +
            (route!.multi ? ` on ${route!.candidates[index]!.providerName}` : ''));
    } finally {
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
    const minFreeGB = Number.isFinite(settings.minFreeSpaceGB) ? settings.minFreeSpaceGB : 10;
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
 * Where a recording's window ends: program end + post-buffer, or (#217) later while its sport event runs past that
 * (`event_stop`, never earlier: recordingGuideEnd.eventStop).
 */
function stopTimeOf(schedule: WindowRow): number {
    return stopOf(schedule); // 0442: capped at the current floor + 4 h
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
        // #358 (Codex high): Settings' Finish late, the safety net for a game whose end the scores can't tell (the last
        // tick's settings; the defaults before the first)
        const known = knownSettings && Number.isInteger(knownSettings.defaultPostBufferMin) ? knownSettings
            : db.getDefaultSettings();
        const next = recordingGuideEnd.eventStop(s, { now, store, catalog, safetyPostMin: known.defaultPostBufferMin });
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

/**
 * A rule's recording that is not of its game after all (recordingRules.endRepeats): unlinked from it, here and in the
 * library, and over by `until`, whatever the guide says of its programme. `event_stop` 0: it follows no event again.
 */
function endRepeat(scheduleId: number, until: number): void {
    const s = scheduledDb.getById(scheduleId);
    if (!s || s.status !== 'recording') return;
    const end = Math.max(Math.min(s.program_end, until), s.program_start + 1000), post = Math.max(0, Math.min(s.post_buffer_min || 0, Math.floor((until - end) / 60000)));
    getDb().transaction(() => {
        getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = NULL, event_stop = 0, program_end = ?, post_buffer_min = ? WHERE id = ?').run(end, post, s.id);
        getDb().prepare('UPDATE recordings SET sport_game_id = NULL WHERE scheduled_id = ?').run(s.id);
    })();
    console.log(`[Recordings] Schedule #${s.id} "${s.title}": its game's own listing is booked; it stops by ${new Date(stopTimeOf(scheduledDb.getById(s.id)!)).toISOString()}`);
    const entry = active.get(s.id);
    if (entry && !entry.stopRequested) armHardStop(s.id, entry);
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
        try { recordingRules.checkOffGames(); } catch (err) { console.warn('[Recordings] Called-off games not checked:', (err as Error).message); }

        const due = scheduledDb.findDueToStart(now);
        // #12 (D-42): who wins each clash, once per tick (only when something is due).
        let outcome: (Map<number, number[]> & { epoch?: number }) | null = null;
        for (const listed of due) {
            // 1079 (#329, Codex round 2 on 1.6.2, high): the row as it is now, not as listed before the earlier starts of
            // this tick were awaited: one moved meanwhile is admitted on its new channel (or not yet, if no longer due).
            const schedule = stillPending(listed.id);
            if (!schedule || recordingWindow(schedule).startsAt > Date.now()) continue;
            if (recordingRules.offBooking(schedule)) continue; // #458: its game has another date: held, asking nobody for a connection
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
                const epoch = choiceEpoch;
                if (!joins) {
                    // 0412 (0411 Codex round 2, high): a choice made during an earlier start of this tick changes who wins
                    if (!outcome || outcome.epoch !== epoch) { outcome = holds(scheduledDb.listUpcoming(), settings); outcome.epoch = epoch; }
                    const winnerId = (outcome.get(schedule.id) || [])[0];
                    const winner = winnerId ? scheduledDb.getById(winnerId) : null;
                    if (winner) { waitForSlot(schedule, clashReason(winner), winner.id); continue; }
                }
                const atCap = recordingConnections() >= recordingSlots(settings);
                if (!joins && atCap) {
                    waitForSlot(schedule);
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
                const choice: StartChoice = await chooseProvider(schedule, settings, joins);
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
                    // the reason it waits now; one that would join was not weighed against a clash: what it lost to stays
                    waitForSlot(current, verdict.reason, joins ? current.clash_winner : null);
                    continue;
                }

                if (joins && atCap) choice.mustJoin = joins; // past the cap only by joining (#133)
                if (!joins) choice.epoch = epoch; // 0411: re-checked against a choice made while it starts
                await startRecording(schedule, choice);
            } catch (err) {
                // #303: one schedule's failure must not skip the others due in this tick; no status is written, so
                // it is tried again next tick.
                console.error(`[Recordings] Schedule #${schedule.id}: ${(err as Error).message}; tried again next tick`);
            }
        }

        // 0177: a part whose provider died and that waits for a free one. (A capture that has stopped growing is
        // its own watchdog's: watchForStall, #274.)
        for (const scheduleId of [...continuations.keys()]) {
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
            if (startsAt - now <= leadMs && startsAt > now && !recordingRules.offBooking(schedule)) {
                // 0177: no warning when a provider has a free connection for it.
                const providerId = await announceProviderFor(schedule, settingsForLead);
                if (providerId !== undefined) coordinator.announceUpcoming(schedule, settingsForLead, providerId);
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
                error: wasWaiting && schedule.error === SLOT_REASON ? SLOT_MISSED
                    : wasWaiting && String(schedule.error || '').startsWith(CLASH_PREFIX) ? `Not recorded. ${schedule.error}`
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
 * R4: after an EPG sync, move each pending or running schedule's end to where the guide now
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
        const entry = active.get(change.id);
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
        minFreeGB: async () => { const s = await getSettings(); return Number.isFinite(s.minFreeSpaceGB) ? s.minFreeSpaceGB : 10; }
    });

    // #358 (Codex sign-off, high): the saved settings before start-up decides anything (a resumed capture's safety net
    // past the guide end is Settings' Finish late, not the built-in default)
    try { knownSettings = db.settings.getSync(); } catch (e) { /* the tick reads them */ }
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
    init, followGuide, followEvent, followEvents, shutdown, stopAllActive, scheduleFromProgram,
    linkGame, // tests: a schedule linked to its game
    listScheduled, chooseScheduled, editScheduled, moveScheduled, cancelOffBooking, endRepeat, listActive, withChannelLogo, withImage,
    stopForViewer, listRecordings, cancelScheduled, deleteRecording, resolveStreamUrl, tick, checkFolderHealthNow, getRecordingsRoot,
    processAdDetectionQueue, // after a recording (recordingPost.mts)
    segments
};
export { get as getFolderHealth } from './recordingFolderHealth.mts';
// Playable files (recordingMedia.mts)
export {
    processNativeQueue, nativeQueueStatus, ensureNativePlayback, pollNativePlayback, startNativePlayback, startNativePlaybackAndWait,
    buildNativeRemuxArgs, probeCodecs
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

// What a restart does (recordingStartup.mts) runs the engine's own steps.
startup.wire({ setScheduleStatus, endSegmentCapture, followEvent, stopTimeOf, continuations });

// C-2: the coordinator counts the running recordings from this one source, read at each decision.
coordinator.setRecordingsSource(listActive);
