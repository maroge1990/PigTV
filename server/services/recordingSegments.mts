/**
 * Segmented recordings (R3, Wave 4; approved by Mark on 16 Oct). Every recording since 0494 (D-48).
 *
 * A new recording is captured as HLS segments in appdata
 * (/app/data/recordings-work/rec-<id>/), never on the share, which has a history of going stale:
 *
 *   e1/archive.m3u8 + a000000.ts …   what the recording ffmpeg writes (MPEG-TS, stream copy)
 *   e2/…                              the next run after a provider failover or a server restart
 *   e1/view.m3u8 + init.mp4, v….m4s   the copy the Apple TV watches, made only when asked for
 *   recording.m3u8                    every epoch's segments as one playlist, for the final remux
 *
 * One folder per ffmpeg run ("epoch") rather than appending to one playlist: each run starts
 * clean and its playlist is ffmpeg's own; the timeline continues because a later run's output
 * starts at the length recorded so far (-output_ts_offset), and the epochs are joined with
 * EXT-X-DISCONTINUITY where a player or the remux reads them.
 *
 * The archive is MPEG-TS for the reason 0203 gave: each ADTS frame keeps its own header, so a
 * channel that changes its audio at an ad break still decodes. The Apple TV cannot play HEVC from
 * MPEG-TS, so the copy it watches is fMP4, made by a second, local ffmpeg that follows the
 * archive playlist (no provider connection; it cannot disturb the capture).
 *
 * At the end the joined playlist is remuxed to the same MP4 preparation (K12) makes, checked the
 * same way (recordingMedia.checkPrepared), written straight onto the share under a temporary name
 * and renamed into place; then the work folder is deleted. A share that is down at that moment
 * gets the MP4 in the work folder instead (playable from there) and it moves when the share is
 * back. An MP4 that plays but could not be compared with the segments (checkPrepared's
 * keepOriginal) keeps them: they go beside it on the share as "<name>.ts" before the work folder
 * is deleted (DVR-1, 0227). So are those of a recording whose parts differ in format (another provider's copy; #554,
 * recordingParts). Native code: Dispatcharr (AGPL) was read for the idea, nothing was copied.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as media from './recordingMedia.mts';
import { getDb } from '../db/sqlite.mts';
import { checkRecordingsFolderAsync, isDiskFull } from './recordingsFolder.mts';
import { workRoot, workDirFor, isWorkDir, epochs, archiveOf, sealAll, stitchArchive, nextEpoch as makeEpoch } from './recordingEpochs.mts';
import { floorOf } from './recordingWindow.mts';
import { OVERRUN_MAX } from './sportOverrun.mts';
import { stopFollowers, videoInfo } from './recordingWatchCopy.mts';
import type { Stitched } from './recordingEpochs.mts';
import * as shareFs from './shareFs.mts'; // #8
import * as pieces from './recordingPieces.mts';
import * as recordingParts from './recordingParts.mts';
import type { Part } from './recordingParts.mts';
import { uniqueFilePathAsync } from './recordingNames.mts';
import { scheduled as scheduledDb, recordings as recordingsDb } from '../db/recordingsDb.mts';
import * as owners from './recordingOwners.mts';
import { owned, write } from './recordingOwners.mts'; // R4-D2, 0264: recordings being deleted
import type { ShareError } from './shareFs.mts';
import type { FileIo } from './shareFs.mts';
import type { PartRange, RecordingRow, SegmentFields } from '../db/recordingsDb.mts';
import type { Until } from './recordingOwners.mts';

interface SegmentDeps { recordingsRoot(): Promise<string>; minFreeGB(): Promise<number> }
/** The next name to try when a name is taken. */
type Alt = (n: number) => string;

const fsp = fs.promises;

const MAX_FINISH_ATTEMPTS = 3;
const MOVE_RETRY_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// Finishing: one MP4 on the share
// ---------------------------------------------------------------------------

// Supplied by recordingEngine.init (the share's root and the minimum free space live there).
const deps: SegmentDeps = { recordingsRoot: async () => { throw new Error('not configured'); }, minFreeGB: async () => 10 };
function configure(d: Partial<SegmentDeps>): void { Object.assign(deps, d); }

let finishing = false;
const lastMoveTry: Map<number, number> = new Map();

/**
 * #287: file calls on `p` from the finishing queue: on the share through shareFs (a helper process with a deadline, never
 * the event loop); in appdata (the work folder) the same calls made here. A share that misses a deadline rejects with
 * SHARE_UNRESPONSIVE: the attempt ends there and the recording keeps its state (not a failed attempt).
 */
function ioFor(p: string): FileIo {
    const rel = path.relative(path.resolve(workRoot()), path.resolve(p));
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? shareFs.local : shareFs;
}
const unresponsive = (err: unknown): boolean => Boolean(err && (err as ShareError).code === 'SHARE_UNRESPONSIVE');
// A full disk is waited out, never counted as a failed attempt: the pieces are whole, and room can be made.
const FULL = /No space left on device|Disk quota exceeded/i;
/** `checked`: found before anything was written, so looking again at every tick costs nothing. */
const noRoom = (message: string, checked = false): Error => Object.assign(new Error(message), { code: 'ENOSPC', checked });
const isFull = (err: unknown): boolean => isDiskFull(err) || FULL.test(String((err as Error)?.message || ''));
/** Recordings waiting to be finished: when each was last put off, and until when. The queue takes the others first. */
const finishHeld: Map<number, { at: number; until: number; why: string }> = new Map();
const SOUND_BYTES_PER_SEC = 80000; // the most a Dolby part's sound takes (640 kbps)
const FULL_RETRY_MS = 5 * 60 * 1000; // after a remux or copy that ran into the end of the disk
/** #569: how many times in a row the recordings folder refused a recording's every form; each wait is twice the last. */
const refusedRounds: Map<number, number> = new Map();
const REFUSED_WAIT_MAX_MS = 6 * 60 * 60 * 1000;
function refusedWait(id: number): number {
    const rounds = refusedRounds.get(id) || 0;
    refusedRounds.set(id, rounds + 1);
    return Math.min(MOVE_RETRY_MS * 2 ** rounds, REFUSED_WAIT_MAX_MS);
}
const fullWait = (err: unknown): number => ((err as { checked?: boolean }).checked ? 0 : FULL_RETRY_MS);
/** Files on the share a call that never answered may still write, and whose recording each is (goesOnceSettled): they take room until it has ended. */
const unsettled: Map<string, number> = new Map();
function holdFinish(id: number, why: string, waitMs = 0): void {
    // #522: said plainly, or it looks like a share that only needs clearing.
    if ([...unsettled.values()].includes(id)) why += ', and an earlier copy of it stays there until a call the recordings folder never answered has ended';
    if (finishHeld.get(id)?.why !== why) console.warn(`[Recordings] #${id} waits to be finished: ${why}; its pieces are kept, and it is tried again`);
    finishHeld.set(id, { at: Date.now(), until: Date.now() + waitMs, why });
}
const notResponding = () => Object.assign(new Error('the recordings folder is not responding'), { code: 'SHARE_UNRESPONSIVE' });
/** The size of `file`, or null when it cannot be read (reported as unknown). */
async function sizeOn(file: string): Promise<number | null> {
    try { const s = await ioFor(file).stat(file); return s ? s.size : null; } catch (e) { return null; }
}
/** Remove a file this job made; one that cannot be removed now stays journalled (the next attempt or the sweep). */
async function removeMade(file: string): Promise<void> {
    // An answer (removed, or nothing there) ends its journal row; no answer keeps it listed.
    try { await ioFor(file).unlink(file); owners.forget(file); } catch (e) { /* stays listed */ }
}

/** The size of the recording's pieces: what its finished file needs, at most. */
function piecesSize(rec: RecordingRow): number {
    return segmentFiles(rec).reduce((t, f) => { try { return t + fs.statSync(f).size; } catch (e) { return t; } }, 0);
}
/** The share's channel folder for this recording ({ dir }), or { dir: null, problem } when the share cannot take it (a file of `need` bytes) now. */
async function shareFolderCheck(rec: RecordingRow, need = 0): Promise<{ dir: string; problem: null } | { dir: null; problem: string | null }> {
    let root;
    try { root = await deps.recordingsRoot(); } catch (e) { return { dir: null, problem: shareFs.unresponsive() ? 'unresponsive' : isDiskFull(e) ? 'no-room' : 'missing' }; }
    const check = await checkRecordingsFolderAsync(root, await deps.minFreeGB()); // #8: never blocks on a hung share
    if (!check.ok) return { dir: null, problem: check.problem };
    if (check.freeBytes !== null && check.freeBytes < need) return { dir: null, problem: 'no-room' };
    const dir = path.join(root, rec.segment_folder || 'Unknown Channel');
    try { if (!(await shareFs.exists(dir))) await shareFs.mkdir(dir); } catch (e) { return { dir: null, problem: unresponsive(e) ? 'unresponsive' : isDiskFull(e) ? 'no-room' : 'missing' }; }
    return { dir, problem: null };
}

async function removeWork(rec: RecordingRow): Promise<void> {
    stopFollowers(rec.id);
    videoInfo.delete(rec.id);
    lastMoveTry.delete(rec.id);
    finishHeld.delete(rec.id);
    refusedRounds.delete(rec.id);
    if (!isWorkDir(rec.work_dir)) return;
    const fate = settleFolder(rec); // #580: never another recording's
    if (fate === 'unsure' || fate === 'lost') return; // once its row is gone, the look for leftover folders asks again
    try { await fsp.rm(rec.work_dir, { recursive: true, force: true }); } catch (err) {
        console.warn(`[Recordings] Could not delete the work folder of #${rec.id}: ${(err as Error).message}`);
    }
}

/** `size`: read before (sizeOn), so nothing is awaited between the last owned() check and this. */
function completed(rec: RecordingRow, file: string, size: number | null, extra: SegmentFields = {}): void {
    recordingsDb.setSegmentFields(rec.id, { file_path: file, status: 'completed', file_size_bytes: size, ...extra });
    try { recordingsDb.setAdDetectStatus(rec.id, 'pending'); } catch (e) { /* very old database */ }
}

/**
 * F1 (0242): put a finished file in place without ever replacing one that is there. link() fails
 * with EEXIST if the name is taken (atomic, unlike a check before rename), and then the next name
 * `alt(n)` is tried. Returns the path it was published at; the partial is gone. The caller commits
 * the name once the database points at it (owners.committed).
 * #287: through bounded calls, and journalled BEFORE the link, with the partial's identity: a link that misses its
 * deadline may still land, and its name is then this code's to take back (owners.takeBack, the sweep). EEXIST at a name
 * that is this very file (such a late link) adopts it; another file there frees the journal row and tries the next name.
 * An errno answer that proves no link was made (NOT_LINKED) frees the row; any other (EIO, ESTALE...) keeps the row and
 * the partial (keepPartial), so a link that did happen is taken back by the next attempt; either way it is a failed
 * attempt. Only SHARE_UNRESPONSIVE (no answer in time) is a stall: row and partial kept, the attempt given back.
 */
// #287: link answers that prove no link was made; any other (EIO, ESTALE, ETIMEDOUT...) may hide one that was.
const NOT_LINKED = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'EXDEV', 'EMLINK', 'ENAMETOOLONG', 'EDQUOT',
    'EOPNOTSUPP', 'ENOTSUP', 'EINVAL', 'ENOTDIR', 'ELOOP']);

async function publishNoReplace(partial: string, dir: string, first: string, alt: Alt, id: number, taken: (p: string) => boolean = () => false): Promise<string> {
    const io = ioFor(partial);
    owners.hold(partial); // #287: never taken back while it is published
    try {
        let identity: string | null;
        try { identity = await io.identity(partial); } catch (err) { if (unresponsive(err)) (err as ShareError).keepPartial = true; throw err; }
        if (!identity) throw new Error('the finished file is missing');
        for (let n = 1; ; n++) {
            const dest = path.join(dir, n === 1 ? first : alt(n));
            if (taken(dest)) continue;
            if (owners.removalPending(dest)) continue; // #287: a removal of that name may still land: taken
            owners.hold(dest); // before it is journalled; the caller releases it once recorded (or withdrawn)
            let mine = false;
            try {
                if (!owners.published(dest, id, identity)) continue; // the journal lists that name for something else
                try {
                    await io.link(partial, dest);
                } catch (err) {
                    if (unresponsive(err)) { (err as ShareError).keepPartial = true; throw err; }
                    if ((err as ShareError).code !== 'EEXIST') {
                        // Uncertain: the name stays journalled (taken back next attempt). Not a stall: the attempt counts.
                        if (!NOT_LINKED.has((err as ShareError).code!)) { (err as ShareError).keepPartial = true; throw err; }
                        owners.forget(dest);
                        throw err;
                    }
                    let there: string | null = null;
                    try { there = await io.identity(dest); } catch (e) { if (unresponsive(e)) { (e as ShareError).keepPartial = true; throw e; } }
                    if (there !== identity) { owners.forget(dest); continue; }
                    // This very file: an earlier link of it that landed late. That name is its own.
                }
                try { await io.unlink(partial); owners.forget(partial); } catch (e) { /* stays listed: taken back later */ }
                mine = true;
                return dest;
            } finally {
                if (!mine) owners.release(dest);
            }
        }
    } finally {
        owners.release(partial);
    }
}

const segmentFiles = (rec: RecordingRow): string[] => epochs(rec.work_dir!).flatMap(e => archiveOf(e.dir).segments.map(s => path.join(e.dir, s.name)));

/**
 * Every epoch's segments, in order, joined into one MPEG-TS file published in `dir` as `first`
 * (else `alt(n)`), never over an existing file. #289: the copy is shareFs.copyInto, a helper process of its own whose
 * progress is watched: a share that fails to open, fills or drops mid-write rejects here (the partial is removed); one
 * that stops making progress rejects with SHARE_UNRESPONSIVE (the partial kept for the next attempt to take back); a
 * deletion (`signal`) kills the helper and the partial goes once it has exited. F1: the partial is this call's own
 * (created exclusively under a unique name). Returns the published path.
 */
async function joinSegments(rec: RecordingRow, dir: string, first: string, alt: Alt, signal: AbortSignal | null = null, made: (p: string) => void = () => {}, until: Until = () => {}, taken?: (p: string) => boolean): Promise<string> {
    const partial = owners.partialFor(path.join(dir, first));
    made(partial); // 0270: named to its writer before it exists
    try {
        await copyToShare(rec.id, partial, segmentFiles(rec), signal, until);
        return await publishNoReplace(partial, dir, first, alt, rec.id, taken);
    } catch (err) {
        if (!(err as ShareError).keepPartial && !unresponsive(err)) await removeMade(partial);
        throw err;
    }
}

/** A call the share did not answer may still write `partial`: it is held until that can no longer happen, then removed. One never sent stays journalled. */
function goesOnceSettled(id: number, partial: string, err: ShareError, until: Until): void {
    if (err.sent === false) return;
    owners.hold(partial);
    unsettled.set(partial, id);
    until((err.settled || new Promise(() => {})).then(async () => {
        try { await removeMade(partial); } finally { owners.release(partial); unsettled.delete(partial); }
    }));
}

/**
 * #289 (Codex review of Server 3): `sources` copied into `partial` on the share (shareFs.copyInto). A copy the share
 * stalled may still create or write the partial until its helper has exited (`settled`): the writer lasts until then
 * (`until`), with the partial held so no take-back removes it meanwhile (a deletion waits for it). Then the partial goes:
 * its name is this attempt's alone, never used by a later one; one the share does not let go of stays journalled.
 */
async function copyToShare(id: number, partial: string, sources: string[], signal: AbortSignal | null, until: Until): Promise<{ size: number }> {
    try {
        return await shareFs.copyInto(partial, sources, { signal });
    } catch (err) {
        if (unresponsive(err)) goesOnceSettled(id, partial, err as ShareError, until);
        throw err;
    }
}

/**
 * F1: is `file` byte for byte this recording's segments, joined? (The only proof a file found on the share is its original.)
 * #289: compared by a helper process of its own (shareFs.sameBytes, sizes first), watched for progress: a share that stops
 * answering rejects with SHARE_UNRESPONSIVE, and nothing in this process reads the share.
 */
async function sameBytesAsSegments(file: string, rec: RecordingRow): Promise<boolean> {
    return shareFs.sameBytes(file, segmentFiles(rec));
}

/** DVR-1: where the segments of a recording whose MP4 is `mp4` are kept on the share, if that name is
 *  free (F1: else "<name> (original N).ts"; the path used is in segment_original, which
 *  recordingEngine.deleteRecording removes with the recording). */
const keptOriginalPath = (mp4: string): string => path.join(path.dirname(mp4), `${path.basename(mp4, path.extname(mp4))}.ts`);

/**
 * #554: where each run of parts in one format lies in the recording's joined pieces (joinSegments), as the row's segment_parts: a player
 * shows only one format of a .ts, so each is sent as a file of its own (/:id/download?part=N). Every piece is in one of them.
 */
async function partRanges(rec: RecordingRow, parts: Part[]): Promise<string> {
    const ranges: PartRange[] = [];
    let at = 0, before: string | null = null;
    for (const file of segmentFiles(rec)) {
        const { size } = await fsp.stat(file), part = parts.find(p => path.dirname(p.list) === path.dirname(file));
        if (!ranges.length || (part && part.format !== before)) ranges.push({ from: at, bytes: 0, startSec: part?.startSec ?? 0, seconds: 0 });
        if (part) before = part.format;
        at += size;
        ranges.at(-1)!.bytes = at - ranges.at(-1)!.from;
        if (part) ranges.at(-1)!.seconds = part.startSec + part.seconds - ranges.at(-1)!.startSec;
    }
    return JSON.stringify(ranges);
}

/** #554: a note in the row after what it says already (the gaps between its parts), once. */
function noteOn(rec: RecordingRow, note: string): string {
    const said = recordingsDb.getById(rec.id)?.error || '';
    return said.includes(note) ? said : `${said} ${note}`.trim();
}

/** The row of a recording whose file is its segments joined (`target`, on the share). */
function recordTs(rec: RecordingRow, stitched: Stitched, target: string, size: number | null, mixed: string | null, ranges: string | null): void {
    // #554: parts in different formats: this file is the only whole copy, so it is its own kept original and preparation
    // never deletes it (recordingMedia.prepareRecording), whatever the MP4 made from it seems to hold.
    const original: SegmentFields = mixed ? { segment_original: target, segment_keep: `its parts differ in format (${mixed})`,
        error: noteOn(rec, 'The recording went on in another format, and no file that plays could be made of it. All of it is kept: its parts can be downloaded one by one.') } : {};
    completed(rec, target, size, { duration_sec: Math.round(stitched.durationSec), segment_state: 'done', segment_parts: ranges, ...original });
    // #554, #559: one that is its own kept original is not prepared: the MP4 failed three times here, and 4.7.1, after a
    // rollback, would delete it for one that lacks a part.
    recordingsDb.setNativeStatus(rec.id, mixed ? 'failed' : 'pending', mixed ? { error: `No MP4 could be made; the original is kept: its parts differ in format (${mixed})` } : undefined);
    if (mixed) recordingsDb.setNativeVersion(rec.id, media.NATIVE_VERSION);
}

/**
 * Last resort when the MP4 cannot be made: the segments joined into one .ts, which is what a
 * recording has always been before preparation, and preparation then takes it from there.
 */
async function deliverTs(rec: RecordingRow, stitched: Stitched): Promise<void> {
    const { dir, problem } = await shareFolderCheck(rec, piecesSize(rec));
    if (!dir) {
        if (problem === 'unresponsive') throw notResponding(); // #287: a stall, not a failure
        if (problem === 'no-room' || problem === 'low-space') throw noRoom('the recordings folder has too little free space for it', true);
        throw new Error('the recordings folder is not usable');
    }
    const name = rec.segment_name || `Recording ${rec.id}`;
    const parts = await recordingParts.partsOf(rec.work_dir!);
    const mixed = recordingParts.differ(parts) ? recordingParts.formatsOf(parts) : null;
    const ranges = mixed ? await partRanges(rec, parts) : '[]';
    // 0264: a writer of the recording (a deletion stops it and waits); deleted meanwhile, its copy goes.
    const done = await write(rec.id, async (signal, made, until) => {
        const t: string = await joinSegments(rec, dir, `${name}.ts`, n => `${name} (${n}).ts`, signal, made, until,
            // #555: its MP4s would take these names
            p => [media.preparedTargetPath(p), media.nativePlaybackTargetPath(p)].some(mp4 => owners.anothers(mp4, rec.id)));
        const size = await sizeOn(t);
        if (!owned(rec.id)) {
            try { await owners.withdrawBounded(t, rec.id, 'recording', ioFor(t)); } finally { owners.release(t); }
            return null;
        }
        return { target: t, size };
    });
    if (!done) return;
    const { target } = done;
    try {
        recordTs(rec, stitched, target, done.size, mixed, ranges);
        owners.committed(target);
    } finally {
        owners.release(target);
    }
    await removeWork(rec);
    console.warn(`[Recordings] #${rec.id} is on the share as ${path.basename(target)} (the MP4 could not be made; ${mixed ? 'it is kept as it is' : 'it will be prepared as usual'})`);
}

// #287: recordings being finished or moved in this process: never two at once for one recording, whoever calls.
const inFlight: Set<number> = new Set();
async function exclusive<T>(id: number, work: () => Promise<T>): Promise<T | undefined> {
    if (inFlight.has(id)) return;
    inFlight.add(id);
    try { return await work(); } finally { inFlight.delete(id); }
}

/** Remux the segments to the recording's MP4 and put it on the share (or in appdata while the share is down). */
const finishOne = (rec: RecordingRow): Promise<void> => exclusive(rec.id, () => finishNow(rec));

const COPY_UNSURE_MAX = 3; // tries that wait for a copy left there to be readable, before another is made
const unsureTries: Map<number, number> = new Map();
function unsure(id: number, why: string): false {
    const n = (unsureTries.get(id) || 0) + 1;
    unsureTries.set(id, n);
    if (n <= COPY_UNSURE_MAX) throw new Error(why);
    return false;
}
/**
 * #569: a copy an earlier attempt put on the share that cannot be removed is the recording's file when it is whole: `use` it.
 * It is held meanwhile, so nothing removes it, and is no longer journalled once the row points at it. False when there is none
 * with `ext`, or `whole` says no; rejects when the share cannot tell, up to COPY_UNSURE_MAX times.
 */
async function withCopyLeft(rec: RecordingRow, ext: string, whole: (file: string) => Promise<boolean>, use: (file: string) => void): Promise<boolean> {
    for (const { path: file, identity } of owners.copiesLeft(rec.id)) {
        if (path.extname(file) !== ext || file.startsWith(rec.work_dir + path.sep)) continue;
        owners.hold(file);
        try {
            // Asked again after the check, which can take long: something else may have put another file at that name meanwhile.
            const same = async () => {
                const now = await ioFor(file).identity(file);
                if (now === null || identity === null) throw new Error('the recordings folder cannot tell which file is there');
                return now === identity;
            };
            let good: boolean;
            try { good = await same() && await whole(file) && await same(); } catch (err) {
                if (!owned(rec.id)) throw err;
                good = unsure(rec.id, (err as Error).message); // whatever could not be read or compared
            }
            if (!good) continue; // another's file, or not all of it
            if (!owned(rec.id)) { await owners.withdrawBounded(file, rec.id, 'copy', ioFor(file)); return true; }
            use(file);
            owners.committed(file);
            unsureTries.delete(rec.id);
            console.log(`[Recordings] #${rec.id}: ${path.basename(file)}, which an earlier attempt left in the recordings folder, is whole and is used`);
            return true;
        } finally { owners.release(file); }
    }
    return false;
}
/** Is `rec` dealt with for now by a copy an earlier attempt left on the share: used, or waited for? */
async function finishWithCopyLeft(rec: RecordingRow, stitched: Stitched): Promise<boolean> {
    if (!owners.copiesLeft(rec.id).some(c => !c.path.startsWith(rec.work_dir + path.sep))) return false;
    try {
        let about: AboutMp4 | null = null;
        const parts = await recordingParts.partsOf(rec.work_dir!);
        const size = async (file: string) => { const n = await sizeOn(file); if (n === null) throw new Error('its size cannot be read'); return n; };
        let bytes = 0;
        // As finishAttempt joins them: the attempt that made it is the one last counted.
        const joined = Boolean(((rec.segment_attempts || 0) < MAX_FINISH_ATTEMPTS || recordingParts.soundAlone(parts)) && recordingParts.pictures(parts));
        if (await withCopyLeft(rec, '.mp4', async file => {
            about = await write(rec.id, async signal => aboutMp4(rec, stitched, file, parts, signal, { joined, alike: false }));
            if (about.problem) throw new Error(about.problem);
            bytes = await size(file);
            return true;
        }, file => recordMp4(rec, stitched, file, bytes, about!, true))) {
            if (owned(rec.id)) await afterMp4(recordingsDb.getById(rec.id)!, path.dirname(recordingsDb.getById(rec.id)!.file_path), about!.keep);
            return true;
        }
        const mixed = recordingParts.differ(parts) ? recordingParts.formatsOf(parts) : null;
        const ranges = mixed ? await partRanges(rec, parts) : '[]';
        if (await withCopyLeft(rec, '.ts', async file => { bytes = await size(file); return sameBytesAsSegments(file, rec); },
            file => recordTs(rec, stitched, file, bytes, mixed, ranges))) {
            if (owned(rec.id)) await removeWork(rec);
            return true;
        }
        return false;
    } catch (err) {
        if (!owned(rec.id)) return true;
        holdFinish(rec.id, `the recordings folder may hold a copy of it (${(err as Error).message})`, refusedWait(rec.id));
        return true;
    }
}

async function finishNow(rec: RecordingRow): Promise<void> {
    await owners.whenSwept(); // 0279
    const fate = settleFolder(rec); // #580
    if (fate === 'unsure') throw new Error(UNSURE);
    if (fate !== 'own') return;
    const unsealed = sealAll(rec.work_dir!, { quiet: true });
    // Pieces no list names (appdata still full, say): made now, the MP4 would lack them and they would go with the folder.
    if (pieces.footageLeft(rec.work_dir!)) throw new Error(`its pieces are not all listed yet (${unsealed || 'its folder cannot be read'})`);
    const stitched = stitchArchive(rec.work_dir!);
    if (stitched.segments === 0) {
        recordingsDb.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed', error: rec.error || 'Nothing was recorded.' });
        await removeWork(rec);
        return;
    }
    // #287: what an earlier attempt left on the way (a link that landed after its deadline) goes first, so this one
    // never publishes a second copy beside it.
    try { await owners.takeBack(rec.id, ioFor); } catch (err) {
        if (!unresponsive(err)) throw err;
        console.warn(`[Recordings] #${rec.id} waits: the recordings folder is not responding`);
        return;
    }
    if (await finishWithCopyLeft(rec, stitched)) return;
    const counted = rec.segment_attempts || 0;
    const before = pieces.tryBegins(rec.work_dir!) && counted > 0 ? counted - 1 : counted;
    if (before >= MAX_FINISH_ATTEMPTS) {
        // #287: its remux attempts are used up (the .ts that followed met a share that did not answer): only the .ts
        // delivery is tried again, never another remux.
        pieces.tryEnded(rec.work_dir!);
        await deliverLastResort(rec, stitched);
        return;
    }
    recordingsDb.setSegmentFields(rec.id, { segment_attempts: before + 1 });
    try {
        await finishAttempt(rec, stitched, before + 1);
    } catch (err) {
        if (isFull(err)) {
            if (owned(rec.id)) recordingsDb.setSegmentFields(rec.id, { segment_attempts: before });
            holdFinish(rec.id, (err as Error).message, fullWait(err));
            return;
        }
        if (!unresponsive(err)) throw err;
        // #287: a share that stopped answering is not a failed attempt: it stays 'finishing' for the next tick.
        if (owned(rec.id)) recordingsDb.setSegmentFields(rec.id, { segment_attempts: before });
        console.warn(`[Recordings] #${rec.id} waits: the recordings folder stopped responding while its file was put there; it is tried again`);
    } finally { pieces.tryEnded(rec.work_dir!); }
}

/** The .ts once the remux has failed MAX_FINISH_ATTEMPTS times; a share that does not answer leaves it for the next tick. */
async function deliverLastResort(rec: RecordingRow, stitched: Stitched): Promise<void> {
    try {
        if (!owned(rec.id)) return;
        await deliverTs(recordingsDb.getById(rec.id)!, stitched);
    } catch (err) {
        if (!owned(rec.id)) return; // 0264: stopped by its deletion
        if (isFull(err)) return holdFinish(rec.id, (err as Error).message, fullWait(err)); // the .ts only, as below
        if (unresponsive(err)) { // #287: tried again (the .ts only), not failed
            console.warn(`[Recordings] #${rec.id}: its MP4 could not be made; its .ts waits for the recordings folder to respond`);
            return;
        }
        if ((err as ShareError).code !== 'PIECE_UNREADABLE' && allPiecesThere(rec)) {
            // #569: a plain copy of pieces that are all there failed, so the recordings folder is at fault, as it may have been for the
            // MP4 before it. All of it is tried again later; meanwhile the recording plays from its pieces.
            recordingsDb.setSegmentFields(rec.id, { segment_attempts: 0 });
            return holdFinish(rec.id, `the recordings folder could not take it (${(err as Error).message})`, refusedWait(rec.id));
        }
        console.error(`[Recordings] #${rec.id} could not be finished: ${(err as Error).message}`);
        recordingsDb.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed',
            error: 'The recording could not be finished: some of its pieces cannot be read in appdata. The others are kept there.' });
    }
}

/** Every piece the recording's lists name can be read in appdata. */
function allPiecesThere(rec: RecordingRow): boolean {
    const files = segmentFiles(rec);
    return files.length > 0 && files.every(f => { try { fs.accessSync(f, fs.constants.R_OK); return true; } catch (e) { return false; } });
}

/** #569: up to 4.9.0 a share fault at the wrong moment left a recording failed for good with its pieces whole: it is taken up again. So is
 * one with a piece that could not be read, once a start. */
function takeUpFailed(): void {
    for (const rec of recordingsDb.findWithWorkDir()) {
        if (rec.segment_state !== 'failed' || !/^The recording could not be finished(?: \(|: some)/.test(rec.error || '') || !allPiecesThere(rec)) continue;
        recordingsDb.setSegmentFields(rec.id, { status: 'recording', segment_state: 'finishing', segment_attempts: 0, error: null });
        console.log(`[Recordings] #${rec.id} could not be finished before; its pieces are all there, so it is tried again`);
    }
}

/** Room for `need` more bytes in a folder in appdata (true when that cannot be told). */
function hasRoom(dir: string, need: number): boolean {
    try { const st = fs.statfsSync(dir); return st.bavail * st.bsize >= need; } catch (e) { return true; }
}

/** Is the recordings folder on another disk than the captures? False when that cannot be told: it is then taken to be theirs. */
async function apartFromCaptures(dir: string, workDir: string): Promise<boolean> {
    try {
        const [there, here] = await Promise.all([shareFs.device(dir), shareFs.local.device(workDir)]);
        return Boolean(there && here && there !== here);
    } catch (e) { return false; }
}

const WENT_ON = 'The recording went on in another format:';
/** #563: said of an original only once it is in its place on the share. */
function sayKept(rec: RecordingRow): void {
    if (recordingsDb.getById(rec.id)?.error?.includes(WENT_ON)) recordingsDb.setSegmentFields(rec.id, { error: noteOn(rec, 'The original is kept.') });
}

/** What an MP4 made of a recording's segments is worth: a `problem`, or why its original is kept too (`keep`) and what the row says (`note`). */
interface AboutMp4 { problem?: string; keep: string | null; note: string | null; ranges: string | null }
/** `joined`: its pictures have a description for each format; `alike`: its sound was put in one. */
async function aboutMp4(rec: RecordingRow, stitched: Stitched, file: string, parts: Awaited<ReturnType<typeof recordingParts.partsOf>>, signal: AbortSignal, { joined, alike }: { joined: boolean; alike: boolean }): Promise<AboutMp4> {
    const check = await media.checkPrepared(stitched.file, file, { signal });
    if (!check.ok) return { problem: `the MP4 failed its check: ${check.reason}`, keep: null, note: null, ranges: null };
    // DVR-1 (0227): it plays, but could not be compared with the segments (their length or the
    // audio could not be read): the segments are its original and are kept, as preparation keeps one.
    const keep = check.keepOriginal ? check.reason! : null;
    if (!recordingParts.differ(parts)) return { keep, note: null, ranges: null };
    // #554: always kept; what is played here only says what to tell
    const missing = await recordingParts.unplayed(parts, file, signal, { alike });
    const stops = joined ? recordingParts.browserStops(parts) : null;
    const said = [...recordingParts.unsent(parts), missing, stops && `in a browser the picture stops at ${stops}${missing ? '' : '; it continues on Apple TV, iPad and iPhone (downloaded, in VLC)'}`].filter(Boolean).join('; ');
    return {
        keep: `its parts differ in format (${recordingParts.formatsOf(parts)})${missing ? `: ${missing}` : ''}`,
        note: said ? `${WENT_ON} ${said}.` : null, // that the original is kept: once it is (keepOriginal)
        ranges: missing ? await partRanges(rec, parts) : null
    };
}
/** The row of a recording whose MP4 is `target`. */
function recordMp4(rec: RecordingRow, stitched: Stitched, target: string, size: number | null, { keep, note, ranges }: AboutMp4, onShare: boolean): void {
    media.verifiedNativeFiles.add(target);
    // F2 (0243): with an original to keep the row says 'moving' until that original is published,
    // so a restart mid-copy finds it in findSegmentWork() and finishes the move.
    completed(rec, target, size, { duration_sec: Math.round(stitched.durationSec), segment_state: onShare && !keep ? 'done' : 'moving', segment_keep: keep!,
        ...(note ? { error: noteOn(rec, note) } : {}), ...(ranges ? { segment_parts: ranges } : {}) });
    recordingsDb.setNativeStatus(rec.id, 'ready', keep ? { error: `Original kept: ${keep}` } : undefined);
    recordingsDb.setNativeVersion(rec.id, media.NATIVE_VERSION);
}
/** Its MP4 recorded, what becomes of its segments: beside the MP4, gone, or waiting in appdata with it. */
async function afterMp4(rec: RecordingRow, dir: string | null, keep: string | null): Promise<void> {
    if (dir && keep) {
        // The work folder goes only once its segments are safely beside the MP4; until then the
        // recording waits like one whose share is down, and the move retries the copy.
        if (await keepOriginal(recordingsDb.getById(rec.id)!, dir)) {
            recordingsDb.setSegmentFields(rec.id, { segment_state: 'done' });
            await removeWork(rec);
        } else {
            lastMoveTry.set(rec.id, Date.now());
        }
        console.warn(`[Recordings] #${rec.id} is finished: ${rec.file_path}, but its original is kept: ${keep}`);
    } else if (dir) {
        await removeWork(rec);
        console.log(`[Recordings] #${rec.id} is finished: ${rec.file_path}`);
    } else {
        lastMoveTry.set(rec.id, Date.now());
        console.warn(`[Recordings] #${rec.id} is finished but waits in appdata: the recordings folder is not usable`);
    }
}

async function finishAttempt(rec: RecordingRow, stitched: Stitched, attempts: number): Promise<void> {
    const need = piecesSize(rec);
    const { dir, problem: shareProblem } = await shareFolderCheck(rec, need);
    // Checked first, so a remux of hours is not begun for nothing: the share has no room for it (it can still be watched
    // from its pieces, so no second copy goes into appdata), or the share is away and appdata has none.
    if (shareProblem === 'no-room') throw noRoom('the recordings folder has too little free space for it', true);
    if (!dir && !hasRoom(rec.work_dir!, need)) throw noRoom('the recordings folder is not usable, and appdata has no room for the MP4', true);
    const name = rec.segment_name || `Recording ${rec.id}`;
    let target = dir ? await uniqueFilePathAsync(dir, name, '.mp4', async (p) => owners.removalPending(p) || shareFs.exists(p)) : path.join(rec.work_dir!, 'final.mp4');
    const io = ioFor(target);
    try { await io.unlink(`${target}.partial`); } catch (e) { if (unresponsive(e)) throw e; } // the fixed name before 0273
    const partial = owners.partialFor(target); // 0273: its own name, journalled by its writer

    const parts = await recordingParts.partsOf(rec.work_dir!);
    const mixed = recordingParts.differ(parts) ? recordingParts.formatsOf(parts) : null;
    // #554: sound that changes format is put in one first, and a picture that does gets a description for each. The last attempt does neither,
    // unless a part has sound alone: made plainly, that sound would be in the picture's track.
    const together = Boolean(mixed) && (attempts < MAX_FINISH_ATTEMPTS || recordingParts.soundAlone(parts));
    const roomy = together && hasRoom(rec.work_dir!, (await deps.minFreeGB()) * 1024 ** 3 + stitched.durationSec * SOUND_BYTES_PER_SEC);
    const sound = roomy ? await write(rec.id, async (signal) => recordingParts.oneSound(rec.work_dir!, parts, signal)) : null;
    if (!owned(rec.id)) return;
    const pictures = together ? recordingParts.pictures(parts) : null;
    const codecs = { ...await media.nativeTools.codecs(stitched.file), ...sound?.codecs };
    console.log(`[Recordings] Making the MP4 of #${rec.id} from ${stitched.segments} segments -> ${dir ? target : 'the work folder (the share is not usable now)'}`);
    // 0264: the remux, its check and (#287) the publication are a writer of the recording: a deletion stops it and waits
    // until it has ended - its partial removed (a problem, or deleted meanwhile) or its MP4 published or withdrawn.
    const mp4Name = path.basename(target, '.mp4');
    // #514: the stereo track is an extra: tried once, and never on the captures' own disk, whose space the recordings running now need.
    const apart = Boolean(dir) && media.isDolby(codecs.audio) && await apartFromCaptures(dir!, rec.work_dir!);
    const stereo = apart && pieces.firstStereoTry(rec.work_dir!);
    if (media.isDolby(codecs.audio) && !stereo) {
        console.log(`[Recordings] #${rec.id}: no stereo copy of its Dolby sound for the web (${apart ? 'it was tried before' : 'the recordings folder is not known to be on another disk than the captures'})`);
    }
    const outcome = await write(rec.id, async (signal, made, until) => {
        made(partial);
        try {
            const result = await media.makeMp4(stitched.file, partial, codecs, { stereo, signal, io, sound: sound?.file ?? null,
                join: pictures && { pictures, seconds: stitched.durationSec } });
            let problem: string | null = null;
            let keep: string | null = null;
            let note: string | null = null, ranges: string | null = null; // #554
            if (result.code !== 0 || !(await io.exists(partial))) {
                if (result.tail.some(line => FULL.test(line))) throw noRoom(`no space left ${dir ? 'in the recordings folder' : 'in appdata'}`);
                problem = result.tail.slice(-3).join(' | ') || `ffmpeg exited with code ${result.code}`;
            } else {
                ({ problem = null, keep, note, ranges } = await aboutMp4(rec, stitched, partial, parts, signal, { joined: Boolean(pictures), alike: Boolean(sound) }));
            }
            if (problem || !owned(rec.id)) { await removeMade(partial); return { problem }; }
            // F1: published without replacing a file that appeared at its name meanwhile.
            const published = await publishNoReplace(partial, path.dirname(target), `${mp4Name}.mp4`, n => `${mp4Name} (${n}).mp4`, rec.id);
            const size = await sizeOn(published);
            // #287: deleted while it was published (the link is awaited): that copy goes, nothing is recorded.
            if (!owned(rec.id)) {
                try { await owners.withdrawBounded(published, rec.id, 'MP4', ioFor(published)); } finally { owners.release(published); }
                return {};
            }
            return { target: published, size, keep, note, ranges };
        } catch (err) {
            // A stall keeps it (taken back by the next attempt); any other failure removes it before the writer ends.
            if ((err as ShareError).hidingStereo) goesOnceSettled(rec.id, partial, err as ShareError, until);
            else if (!(err as ShareError).keepPartial && !unresponsive(err)) await removeMade(partial);
            throw err;
        }
    });
    if (sound) await fsp.rm(path.dirname(sound.file), { recursive: true, force: true }).catch(() => {}); // appdata's room is the captures'
    const { problem, keep, note, ranges } = outcome;
    if (problem && owned(rec.id)) {
        console.error(`[Recordings] Could not make the MP4 of #${rec.id} (attempt ${attempts}): ${problem}`);
        if (attempts < MAX_FINISH_ATTEMPTS) return;
        pieces.tryEnded(rec.work_dir!); // it failed: a stop while the .ts is copied gives nothing back
        await deliverLastResort(rec, stitched); // the attempt stays counted: the remux did fail
        return;
    }
    if (!outcome.target) return; // deleted (or being deleted) meanwhile: nothing of it is left
    target = outcome.target;
    try {
        // Deleted in the moment between the writer's end and this (no call in between): withdrawn, as above.
        if (!owned(rec.id)) { await owners.withdrawBounded(target, rec.id, 'MP4', ioFor(target)); return; }
        recordMp4(rec, stitched, target, outcome.size, { keep: keep!, note: note!, ranges: ranges! }, Boolean(dir));
        owners.committed(target);
    } finally {
        owners.release(target); // #287: recorded or withdrawn: takeBack may see it again
    }
    await afterMp4(recordingsDb.getById(rec.id)!, dir, keep!);
}

/**
 * DVR-1: the kept segments onto the share beside the MP4; true when they are there. F1 (0242): a
 * file is accepted as the original only when it is the one this recording published
 * (segment_original) or is byte for byte its segments - a file of the same name and size is not
 * proof. Otherwise the segments are written to a file of their own, published without replacing
 * anything (an occupied name gets "<name> (original N).ts"), and its path is recorded.
 */
async function keepOriginal(rec: RecordingRow, dir: string): Promise<boolean> {
    const there = await publishOriginal(rec, dir);
    if (there && owned(rec.id)) sayKept(rec);
    return there;
}
async function publishOriginal(rec: RecordingRow, dir: string): Promise<boolean> {
    const base = path.basename(rec.file_path, path.extname(rec.file_path));
    try {
        for (const known of [rec.segment_original, keptOriginalPath(path.join(dir, path.basename(rec.file_path)))]) {
            // 0280: never a file the clean-up sweep may still remove (owners.adoptable). #287: bounded calls.
            if (known && (await ioFor(known).exists(known)) && (await owners.adoptable(known, ioFor(known))) && await sameBytesAsSegments(known, rec)) {
                if (!owned(rec.id)) return false; // R4-D2: a file found, not published here: left alone
                recordingsDb.setSegmentFields(rec.id, { segment_original: known });
                return true;
            }
        }
        // #569: one an earlier try put there and could not remove
        if (await withCopyLeft(rec, '.ts', file => sameBytesAsSegments(file, rec), file => recordingsDb.setSegmentFields(rec.id, { segment_original: file }))) return owned(rec.id);
        // Room for a second whole copy, asked before it is written: without it every try would fill the share.
        const { dir: roomy, problem } = await shareFolderCheck(rec, piecesSize(rec));
        if (!roomy) throw new Error(problem === 'no-room' || problem === 'low-space' ? 'the recordings folder has too little free space for it' : 'the recordings folder is not usable');
        // 0264: a writer of the recording (a deletion stops it and waits).
        const published = await write(rec.id, async (signal, made, until) => {
            const p = await joinSegments(rec, dir, `${base}.ts`, n => `${base} (original${n > 2 ? ` ${n - 1}` : ''}).ts`, signal, made, until);
            // D1 (0251), R4-D2: deleted (or being deleted) while it was copied - this copy is its own, so it goes too.
            if (!owned(rec.id)) {
                try { await owners.withdrawBounded(p, rec.id, 'kept original', ioFor(p)); } finally { owners.release(p); }
                return null;
            }
            return p;
        });
        if (!published) return false;
        try {
            recordingsDb.setSegmentFields(rec.id, { segment_original: published });
            owners.committed(published);
        } finally {
            owners.release(published);
        }
        return true;
    } catch (err) {
        console.warn(`[Recordings] #${rec.id}: its original could not be put on the share yet (${(err as Error).message}); its segments stay in appdata`);
        return false;
    }
}

const inWork = (rec: RecordingRow): boolean => Boolean(rec.work_dir && rec.file_path && rec.file_path.startsWith(rec.work_dir + path.sep));

/** An MP4 left in appdata while the share was down goes to the share (and, DVR-1, a kept original with it). */
const moveOne = (rec: RecordingRow): Promise<void> => exclusive(rec.id, () => moveNow(rec));
async function moveNow(rec: RecordingRow): Promise<void> {
    await owners.whenSwept(); // 0279
    lastMoveTry.set(rec.id, Date.now());
    if (settleFolder(rec) !== 'own') return; // #580: another's is not moved; one that cannot be told is asked again
    // #287: what an earlier attempt left on the way goes first (see finishOne).
    try { await owners.takeBack(rec.id, ioFor); } catch (err) {
        if (!unresponsive(err)) throw err;
        console.warn(`[Recordings] #${rec.id} could not move to the recordings folder yet: it is not responding`);
        return;
    }
    const inAppdata = inWork(rec);
    const { dir } = await shareFolderCheck(rec, inAppdata ? (await sizeOn(rec.file_path)) ?? 0 : 0);
    if (!dir) return;
    if (inAppdata) {
        const source = rec.file_path;
        const name = rec.segment_name || `Recording ${rec.id}`;
        const partial = owners.partialFor(path.join(dir, `${name}.mp4`));
        let target;
        const moved = (to: string) => {
            media.verifiedNativeFiles.delete(source);
            media.verifiedNativeFiles.add(to);
            recordingsDb.setSegmentFields(rec.id, { file_path: to });
        };
        try {
            const used = await withCopyLeft(rec, '.mp4', to => shareFs.sameBytes(to, [source]), moved); // #569
            if (used && !owned(rec.id)) return;
            // 0264: a writer of the recording; a deletion stops it and waits. #289: copied by a helper process
            // of its own (shareFs.copyInto) with the writer's signal: a deletion kills it, and a share that stops
            // making progress rejects with SHARE_UNRESPONSIVE; nothing in this process waits on the share's bytes.
            if (!used) target = await write(rec.id, async (signal, made, until) => {
                if (signal.aborted) return null;
                made(partial);
                let t: string;
                try {
                    await copyToShare(rec.id, partial, [source], signal, until);
                    const copied = await ioFor(partial).stat(partial); // #287
                    if (!copied || copied.size !== fs.statSync(source).size) throw new Error('the copy is not the same size');
                    t = await publishNoReplace(partial, dir, `${name}.mp4`, n => `${name} (${n}).mp4`, rec.id); // F1
                } catch (err) {
                    // Removed while this is still its writer (#287: the call is awaited now), so a deletion waiting
                    // for it returns only once the partial is gone (0264).
                    if (!(err as ShareError).keepPartial && !unresponsive(err)) await removeMade(partial);
                    throw err;
                }
                if (!owned(rec.id)) {
                    try { await owners.withdrawBounded(t, rec.id, 'MP4', ioFor(t)); } finally { owners.release(t); }
                    return null;
                }
                return t;
            });
            if (target === null) return;
        } catch (err) {
            console.warn(`[Recordings] #${rec.id} could not move to the recordings folder yet: ${(err as Error).message}`);
            return;
        }
        if (target) {
            try {
                moved(target);
                owners.committed(target);
            } finally {
                owners.release(target);
            }
        }
        rec = recordingsDb.getById(rec.id)!;
    }
    // Never delete the segments of a recording whose MP4 could not be fully checked until they
    // are on the share; otherwise it stays 'moving' and is retried.
    if (rec.segment_keep && !(await keepOriginal(rec, path.dirname(rec.file_path)))) return;
    recordingsDb.setSegmentFields(rec.id, { segment_state: 'done' });
    await removeWork(rec);
    console.log(`[Recordings] #${rec.id} moved to the recordings folder: ${rec.file_path}`);
}

/**
 * R4-D1 (0256): rows that 0227-0242 marked 'done' with a kept original but no path for it. Both
 * builds set 'done' BEFORE copying the original, so the row alone proves nothing:
 *   - its segments are still in appdata: the copy may never have finished. A "<name>.ts" that is
 *     byte for byte those segments is its original (claimed); otherwise it goes back to 'moving',
 *     and the queue publishes an original of its own (keepOriginal) - the file at that name is not
 *     touched;
 *   - its segments are gone: 0227-0241 finished the copy, but they also accepted a same-size file
 *     already at that name, so ownership cannot be shown. Nothing is claimed: the file is left in
 *     place, also when the recording is deleted, and logged.
 * #287: the share is read through bounded calls; one it does not answer ends the check, which runs again next time.
 */
async function recoverLegacyOriginals(): Promise<void> {
    for (const rec of recordingsDb.findUnprovenOriginals()) {
        if (settleFolder(rec) !== 'own') continue; // #580
        const conventional = keptOriginalPath(rec.file_path);
        const io = ioFor(conventional);
        const files = segmentFiles(rec);
        if (files.length && files.every(f => fs.existsSync(f))) { // appdata
            if ((await io.exists(conventional)) && (await owners.adoptable(conventional, io)) && await sameBytesAsSegments(conventional, rec)) {
                recordingsDb.setSegmentFields(rec.id, { segment_original: conventional });
                console.log(`[Recordings] #${rec.id}: its kept original is ${path.basename(conventional)} (the same bytes as its segments)`);
            } else {
                recordingsDb.setSegmentFields(rec.id, { segment_state: 'moving' });
                console.warn(`[Recordings] #${rec.id}: its kept original was never finished; it is copied again under its own name`);
            }
        } else if (await io.exists(conventional)) {
            console.warn(`[Recordings] #${rec.id}: ${path.basename(conventional)} beside it may be the original an earlier build kept, ` +
                'but that cannot be proven; it is left in place, also if the recording is deleted');
        }
    }
}
let legacyChecked = false;

/** One step of the queue: finish the oldest capture that has ended, else retry one waiting move. */
// #290: a recording deleted while its publish was stalled leaves its (empty) rec-<id> folder in appdata. A folder whose
// recording row is gone is removed; a younger one (a recording being started: its row exists first) is left for a later pass.
const ORPHAN_PASS_MS = 10 * 60 * 1000;
const ORPHAN_MIN_AGE_MS = 2 * 60 * 1000;
let lastOrphanPass = 0;
let orphanErrorLogged = false;
/**
 * #570: footage this database knows nothing of (it was recorded after the backup that was restored) is never deleted, nor joined
 * into a new recording that is given the same number: its folder gets a name nothing here uses, for a person to look at.
 */
function setAside(dir: string): void {
    const kept = path.join(workRoot(), `kept-${path.basename(dir)}-${new Date().toISOString().replace(/[-:]|\..*/g, '')}`);
    fs.renameSync(dir, kept);
    console.warn(`[Recordings] ${path.basename(dir)} holds a recording this database does not know (was an older backup restored?): kept as ${kept}`);
}
const holdsFootage = (dir: string): boolean => epochs(dir).some(e => fs.readdirSync(e.dir).some(f => /^a\d+\.ts(\.tmp)?$/.test(f))); // #581: a first piece cut off in the writing is footage too
// #570: folders with another recording's pieces that could not be renamed, by number: no recording gets that number, and it is tried again.
const KEPT_KEY = 'recordings_kept_folders';
function keptFolders(): number[] {
    try { return JSON.parse(getDb().prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(KEPT_KEY)?.value ?? '[]') as number[]; } catch (e) { return []; }
}
function writeKept(ids: number[]): void {
    getDb().prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEPT_KEY, JSON.stringify(ids));
}
// #580: which recording a work folder is of, in the folder and in the database both.
const identityFile = (dir: string): string => path.join(dir, 'identity');
/** Null for a folder made before this, or one that could not be marked. A file that cannot be read throws: nothing is deleted then. */
function identityOf(dir: string): string | null {
    try { return fs.readFileSync(identityFile(dir), 'utf8').trim() || null; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
/**
 * Put a mark of the recording's own in its folder. While it is made, and when it cannot be (appdata full), nothing says that the
 * folder has one, and no other mark is left there: it is the recording's by its number, and marked before its next part (nextEpoch).
 */
function markFolder(dir: string, id: number): void {
    recordingsDb.folderUnmarked(id); // not written: this throws, and nothing is recorded into a folder that would be taken for another's
    const made = `${identityFile(dir)}.new`;
    try {
        fs.mkdirSync(dir, { recursive: true });
        const identity = randomUUID();
        recordingsDb.noteFolder(identity);
        fs.writeFileSync(made, identity, { flush: true }); // whole and on the disk before it has its name, and before the database counts on it
        fs.renameSync(made, identityFile(dir));
        recordingsDb.folderMarked(identity, id);
    } catch (err) {
        for (const file of [made, identityFile(dir)]) try { fs.rmSync(file, { force: true }); } catch (e) { /* nothing can be written there either */ }
        console.warn(`[Recordings] ${path.basename(dir)} could not be marked as this recording's: ${(err as Error).message}; tried again with its next part`);
    }
}

const CLOCK_SLACK_MS = 60000;
/** A folder and a recording from before the marks have the number alone in common: was its first piece written while the recording ran? */
function fitsItsTime(rec: RecordingRow): boolean {
    const [first] = epochs(rec.work_dir!).flatMap(e => fs.readdirSync(e.dir).filter(f => /^a\d+\.ts(\.tmp)?$/.test(f)).sort().map(f => path.join(e.dir, f)));
    if (!first) return true;
    const schedule = rec.scheduled_id ? scheduledDb.getById(rec.scheduled_id) : null;
    const at = fs.statSync(first).mtimeMs, end = rec.ended_at ?? (schedule ? floorOf(schedule) + OVERRUN_MAX : null); // the latest it can go on: its game may move its stop
    return at >= (rec.started_at ?? 0) - CLOCK_SLACK_MS && (end === null || at <= end + CLOCK_SLACK_MS);
}

/**
 * Whose folder is it? `own`; `aside`: it was another recording's and is kept aside, and this one, still being made, has a new one;
 * `lost`: the same, but this one was over: it failed; `unsure`: that cannot be read, or not be written down, now. Nothing may go on in
 * the folder, be finished from it or be deleted then: whoever asks asks again later.
 */
export type Fate = 'own' | 'aside' | 'lost' | 'unsure';
const untold: Set<number> = new Set(); // by the last look
function settleFolder(rec: RecordingRow): Fate {
    const dir = rec.work_dir;
    if (!isWorkDir(dir)) return 'own';
    try {
        try { fs.statSync(dir); } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'own'; throw err; }
        const mark = identityOf(dir);
        if (recordingsDb.ownsFolder(rec.id, mark) && (mark || fitsItsTime(rec))) { untold.delete(rec.id); return 'own'; }
        const running = rec.segment_state === 'capturing';
        const lost: SegmentFields = inWork(rec) && ['capturing', 'finishing', 'moving'].includes(rec.segment_state ?? '')
            ? { status: 'failed', segment_state: 'failed', error: 'What was recorded is not here: its folder held another recording, which was kept.' }
            : rec.segment_state === 'moving' ? { segment_state: 'done' } : {}; // its MP4 is on the share; the original it was to keep is gone
        if (!running) recordingsDb.setSegmentFields(rec.id, lost); // first: with the folder gone and this not written, it would wait for ever
        try { setAside(dir); } catch (err) {
            console.error(`[Recordings] ${path.basename(dir)} is not of recording #${rec.id} and could not be renamed (${(err as Error).message}); #${rec.id} no longer uses it`);
            recordingsDb.setSegmentFields(rec.id, { ...lost, work_dir: null, ...(inWork(rec) ? { file_path: '' } : {}) }); // or deleting it would take the other's
            return 'lost';
        }
        if (!running) return 'lost';
        markFolder(dir, rec.id);
        return 'aside';
    } catch (err) {
        if (!untold.has(rec.id)) console.warn(`[Recordings] ${path.basename(dir)}: whether it is #${rec.id}'s cannot be told now (${(err as Error).message}); it is left alone and looked at again`);
        untold.add(rec.id);
        return 'unsure';
    }
}
const UNSURE = 'whose folder it has cannot be told now';

/**
 * #580: at a start, before anything goes on in a work folder, is finished from it or deletes it: two restored backups can give its
 * number to two recordings. -> what came of each recording's folder that is not simply its own.
 */
function keepStrangersApart(): Map<number, Fate> {
    const out: Map<number, Fate> = new Map();
    for (const rec of recordingsDb.findWithWorkDir()) {
        const fate = settleFolder(rec);
        if (fate !== 'own') out.set(rec.id, fate);
    }
    return out;
}

/** The folder of a recording's next part, in a work folder that is its own and marked so. Throws while that cannot be told. */
function nextEpoch(workDir: string): ReturnType<typeof makeEpoch> {
    const rec = isWorkDir(workDir) ? recordingsDb.getById(Number(path.basename(workDir).slice('rec-'.length))) : null;
    if (rec && rec.work_dir === workDir) {
        const wasUntold = untold.has(rec.id), fate = settleFolder(rec);
        if (fate === 'unsure') throw new Error(UNSURE);
        if (fate === 'lost') throw new Error('its folder is another recording\'s');
        if (fate === 'aside') recordingsDb.markPartial(rec.id, Math.max(0, Date.now() - (rec.started_at ?? Date.now())));
        if (wasUntold) sealAll(workDir); // the start left it as it was
        if (identityOf(workDir) === null) markFolder(workDir, rec.id);
    }
    return makeEpoch(workDir);
}
/** Whether the last look could not tell whose folder a recording has: it is not read, added to or finished from until one can. */
const folderUnsure = (id: number): boolean => untold.has(id);

/** A recording's new row and its work folder: a number whose folder holds another's pieces, and keeps its name, is passed over. */
function newRecording(fields: Parameters<typeof recordingsDb.create>[0]): { recording: RecordingRow; workDir: string } {
    for (;;) {
        const recording = recordingsDb.create(fields);
        const workDir = workDirFor(recording.id);
        try {
            if (holdsFootage(workDir)) setAside(workDir);
        } catch (err) {
            console.error(`[Recordings] ${path.basename(workDir)} holds another recording's pieces and could not be renamed (${(err as Error).message}); the next number is used`);
            recordingsDb.delete(recording.id);
            writeKept([...keptFolders(), recording.id]);
            continue;
        }
        markFolder(workDir, recording.id);
        return { recording, workDir };
    }
}
async function removeOrphanWork(now = Date.now()): Promise<number> {
    let names: string[] = [];
    try { names = await fsp.readdir(workRoot()); } catch (e) { return 0; }
    let removed = 0;
    for (const name of names) {
        const m = /^rec-(\d+)$/.exec(name);
        if (!m) continue;
        const dir = path.join(workRoot(), name);
        try {
            if (recordingsDb.getById(Number(m[1]))) continue;
            const st = await fsp.stat(dir);
            if (!st.isDirectory() || now - st.mtimeMs < ORPHAN_MIN_AGE_MS) continue;
            if (recordingsDb.getById(Number(m[1]))) continue; // looked at again: a row may have come since
            // #580: footage goes only from a folder that its mark proves is this database's. With no mark, or an empty one, nothing
            // tells a deleted recording's pieces from those of another history, whatever the number: they are kept aside.
            const id = Number(m[1]), kept = keptFolders(), identity = identityOf(dir);
            const ours = !!identity && recordingsDb.knowsFolder(identity);
            if ((!ours || kept.includes(id)) && holdsFootage(dir)) {
                setAside(dir);
                if (kept.includes(id)) writeKept(kept.filter(k => k !== id));
                continue;
            }
            await fsp.rm(dir, { recursive: true, force: true });
            removed++;
        } catch (err) {
            if (!orphanErrorLogged) { orphanErrorLogged = true; console.warn(`[Recordings] Could not remove the work folder ${name} of a deleted recording: ${(err as Error).message}`); }
        }
    }
    if (removed) console.log(`[Recordings] Removed ${removed} work folder(s) of deleted recordings`);
    return removed;
}

async function processQueue(now = Date.now()): Promise<void> {
    // #287: claimed before the first await, so two calls never run their bodies at once (the legacy check included).
    if (finishing) return;
    finishing = true;
    let next: RecordingRow | null = null;
    try {
        await owners.whenSwept(); // 0279: never beside the start-up sweep
        if (!legacyChecked) {
            legacyChecked = true;
            takeUpFailed();
            try { await recoverLegacyOriginals(); } catch (err) {
                if ((err as ShareError).code === 'SHARE_UNRESPONSIVE') legacyChecked = false; // #287: checked again (inside this guard) once the share answers
                console.error('[Recordings] Checking kept originals failed:', (err as Error).message);
            }
        }
        if (now - lastOrphanPass >= ORPHAN_PASS_MS) {
            lastOrphanPass = now;
            await removeOrphanWork(now);
        }
        const pending = recordingsDb.findSegmentWork();
        // One that was put off never holds back another: those never put off, then a move that is due, then the one put off longest ago.
        const ready = pending.filter(r => r.segment_state === 'finishing');
        next = (ready.find(r => !finishHeld.has(r.id))
            || pending.find(r => r.segment_state === 'moving' && now - (lastMoveTry.get(r.id) || 0) >= MOVE_RETRY_MS)
            || ready.filter(r => finishHeld.get(r.id)!.until <= now).sort((a, b) => finishHeld.get(a.id)!.at - finishHeld.get(b.id)!.at)[0])!;
        if (!next) return;
        if (next.segment_state === 'finishing') await finishOne(next);
        else await moveOne(next);
    } catch (err) {
        if (next?.segment_state === 'finishing' && owned(next.id)) holdFinish(next.id, (err as Error).message);
        else console.error(`[Recordings] Finishing #${next ? next.id : '?'} failed:`, (err as Error).message);
    } finally {
        finishing = false;
    }
}

// I-6 (#273): the Status page polls every 5 s; free space is read from the disk at most once a minute.
const FREE_BYTES_TTL_MS = 60000;
let freeBytesCache: { at: number; value: number | null } | null = null;
let freeBytesNow = Date.now; // a test may replace it through _resetFreeBytes
function _resetFreeBytes(clock?: () => number): void { freeBytesCache = null; freeBytesNow = clock || Date.now; }
function readFreeBytes(): number | null {
    const t = freeBytesNow();
    if (freeBytesCache && t - freeBytesCache.at < FREE_BYTES_TTL_MS && t >= freeBytesCache.at) return freeBytesCache.value;
    let freeBytes: number | null = null;
    try { fs.mkdirSync(workRoot(), { recursive: true }); const st = fs.statfsSync(workRoot()); freeBytes = st.bavail * st.bsize; } catch (e) { /* unknown */ }
    freeBytesCache = { at: t, value: freeBytes };
    return freeBytes;
}

/** For the Status page: the appdata folder and what is still in it. */
function status() {
    const rows = recordingsDb.findWithWorkDir();
    const freeBytes: number | null = readFreeBytes();
    const pick = (state: string) => rows.filter(r => r.segment_state === state).map(r => ({ id: r.id, title: r.title }));
    return {
        freeBytes,
        capturing: pick('capturing'),
        finishing: pick('finishing'),
        waitingToMove: pick('moving'),
        failed: pick('failed')
    };
}

export { ioFor, configure, processQueue, removeOrphanWork, newRecording, keepStrangersApart, folderUnsure, nextEpoch, finishOne, moveOne, removeWork, status, keptOriginalPath, recoverLegacyOriginals,
    publishNoReplace as _publishNoReplace, _resetFreeBytes };
// The work folder and the watch copy, under the names their callers know.
export {
    SEGMENT_SEC, workRoot, _setWorkRoot, workDirFor, isWorkDir, epochs, folderProblem, captureInput, captureArgs, captureBytes,
    captureGrowth, sealEpoch, sealAll, stitchArchive, recordedSeconds, archiveSegmentCount, epochSegmentCount, epochKbps, epochSeconds,
    trailingLowRate, trimEpoch
} from './recordingEpochs.mts';
export {
    viewArgs, partInput as _partInput, refreshPartInput as _refreshPartInput, nextPart as _nextPart, ensureView, stopFollowers, viewPlaylist,
    probeVideoInfo, isWatchable, discardEpoch, followers as _followers
} from './recordingWatchCopy.mts';
export type { Epoch, Growth } from './recordingEpochs.mts';
