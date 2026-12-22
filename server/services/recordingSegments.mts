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
 * is deleted (DVR-1, 0227). Native code: Dispatcharr (AGPL) was read for the idea, nothing was copied.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import * as media from './recordingMedia.mts';
import * as hlsPlaylist from './hlsPlaylist.mts';
import { checkRecordingsFolderAsync, isDiskFull } from './recordingsFolder.mts';
import * as shareFs from './shareFs.mts'; // #8
import * as pieces from './recordingPieces.mts';
import { uniqueFilePathAsync } from './recordingNames.mts';
import { recordings as recordingsDb } from '../db/recordingsDb.mts';
import * as owners from './recordingOwners.mts';
import { owned, write } from './recordingOwners.mts'; // R4-D2, 0264: recordings being deleted
import appRoot from '../appRoot.mts'; // stored in recordings.work_dir: must never move
import * as streamProbe from './streamProbe.mts';
import type { VideoRange } from './streamProbe.mts';
import type { ShareError } from './shareFs.mts';
import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import type { FileIo } from './shareFs.mts';
import type { Codecs } from './recordingMedia.mts';
import type { RecordingRow, SegmentFields } from '../db/recordingsDb.mts';
import type { Until } from './recordingOwners.mts';

/** One run of the capture ffmpeg: its folder in the work folder (e1, e2...). */
export interface Epoch { n: number; name: string; dir: string }
interface Segment { name: string; duration: number }
interface Parsed { segments: Segment[]; ended: boolean }
interface ViewPart { k: number; init: string; parsed: Parsed }
interface ViewSegment extends Segment { part: number; init: string }
interface CaptureInput { url: string; userAgent: string; feed?: boolean }
/** captureGrowth's memory of an epoch (one object per epoch, kept by the caller). */
export interface Growth { next?: number; doneBytes?: number }
interface Stitched { file: string; segments: number; durationSec: number }
interface Follower { proc: ChildProcess | 'starting' | null; failures: number }
/** Where one part of a watch copy starts: its number, the archive piece, and (a later part) its own list of the rest. */
interface PartPlan { part: number; from: number; input?: string; mirrorFrom?: number }
interface VideoInfo { videoRange: VideoRange | 'SDR'; fps: string | null; width: number | null; height: number | null }
interface SegmentDeps { recordingsRoot(): Promise<string>; minFreeGB(): Promise<number> }
/** The next name to try when a name is taken. */
type Alt = (n: number) => string;

const { parseMediaPlaylist, renderMediaPlaylist } = hlsPlaylist;
const { RECORDINGS_WORK_DIR } = appRoot;
const fsp = fs.promises;

const SEGMENT_SEC = 4;
const MAX_FINISH_ATTEMPTS = 3;
const MOVE_RETRY_MS = 15 * 60 * 1000;

let workRootOverride: string | null = null;
/** /app/data/recordings-work: beside the database, on the appdata volume. */
function workRoot(): string {
    return workRootOverride || RECORDINGS_WORK_DIR;
}
function _setWorkRoot(dir: string | null): void { workRootOverride = dir || null; }

function workDirFor(recordingId: number): string {
    return path.join(workRoot(), `rec-${Number(recordingId)}`);
}

/** Only a rec-<n> folder directly inside the work root is ever deleted. */
function isWorkDir(dir: string | null | undefined): dir is string {
    if (!dir) return false;
    const rel = path.relative(path.resolve(workRoot()), path.resolve(dir));
    return /^rec-\d+$/.test(rel);
}

const EPOCH_RE = /^e(\d{1,4})$/;

/** The epochs of a work folder, oldest first: [{ n, name, dir }]. */
function epochs(workDir: string): Epoch[] {
    let names: string[] = [];
    try { names = fs.readdirSync(workDir); } catch (e) { return []; }
    return names.map(name => ({ name, m: EPOCH_RE.exec(name) }))
        .filter(x => x.m)
        .map(x => ({ n: Number(x.m![1]), name: x.name, dir: path.join(workDir, x.name) }))
        .sort((a, b) => a.n - b.n);
}

function readPlaylist(file: string): Parsed {
    try { return parseMediaPlaylist(fs.readFileSync(file, 'utf8')); } catch (e) { return parseMediaPlaylist(''); }
}

const archiveOf = (epochDir: string): Parsed => readPlaylist(path.join(epochDir, 'archive.m3u8'));
// #34: the watch copy is made in parts: part 0 is view.m3u8 + init.mp4 + v000000.m4s…, a part k made after its
// follower died is viewk.m3u8 + initk.mp4 + vk-000000.m4s…, going on from the first archive piece not yet copied, so
// nothing already served is ever rewritten.
const PART_FILES = (k: number) => (k === 0 ? { playlist: 'view.m3u8', init: 'init.mp4', pattern: 'v%06d.m4s' }
    : { playlist: `view${k}.m3u8`, init: `init${k}.mp4`, pattern: `v${k}-%06d.m4s` });
/** The parts of an epoch's watch copy, in order: [{ k, init, parsed }]. */
function viewParts(epochDir: string): ViewPart[] {
    let names: string[] = [];
    try { names = fs.readdirSync(epochDir); } catch (e) { return []; }
    return names.map(n => /^view(\d{0,3})\.m3u8$/.exec(n)).filter(Boolean).map(m => Number(m![1] || 0)).sort((a, b) => a - b)
        .map(k => ({ k, init: PART_FILES(k).init, parsed: readPlaylist(path.join(epochDir, PART_FILES(k).playlist)) }));
}
/** The epoch's whole watch copy so far: its parts' segments (each with its part), ended when the last part is. */
function viewOf(epochDir: string): { segments: ViewSegment[]; ended: boolean; parts: ViewPart[] } {
    const parts = viewParts(epochDir);
    const segments = parts.flatMap(p => p.parsed.segments.map(s => ({ ...s, part: p.k, init: p.init })));
    return { segments, ended: parts.length > 0 && parts[parts.length - 1]!.parsed.ended, parts };
}
const lengthOf = (parsed: Parsed): number => parsed.segments.reduce((t, s) => t + s.duration, 0);

/** Seconds recorded so far, over every epoch. */
function recordedSeconds(workDir: string): number {
    return epochs(workDir).reduce((t, e) => t + lengthOf(archiveOf(e.dir)), 0);
}

/** #302 (Opus L3): how many segments one epoch wrote (0 for one refused before its first). */
function epochSegmentCount(epochDir: string): number {
    return archiveOf(epochDir).segments.length;
}

function archiveSegmentCount(workDir: string): number {
    return epochs(workDir).reduce((t, e) => t + archiveOf(e.dir).segments.length, 0);
}

/** Why a recording's folders cannot be made, or null when they can. (A disk can take a file and still refuse a folder.) */
function folderProblem(): 'low-space' | 'not-writable' | null {
    const dir = path.join(workRoot(), `.pigtv-folder-test-${process.pid}`);
    try { fs.mkdirSync(path.join(dir, 'e1'), { recursive: true }); return null; } catch (e) { return isDiskFull(e) ? 'low-space' : 'not-writable'; } finally {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* the next test has the same name */ }
    }
}

/** A new epoch folder after the last one, and where its timeline starts. */
function nextEpoch(workDir: string): { n: number; dir: string; offsetSec: number } {
    fs.mkdirSync(workDir, { recursive: true });
    pieces.markRunning(workDir);
    const all = epochs(workDir);
    const n = all.length ? all[all.length - 1]!.n + 1 : 1;
    const dir = path.join(workDir, `e${n}`);
    fs.mkdirSync(dir);
    return { n, dir, offsetSec: all.reduce((t, e) => t + pieces.secondsIn(e.dir), 0) };
}

/**
 * The input half of a recording ffmpeg's arguments, built in one place. From the provider: its
 * user agent and reconnect options, then the URL. From the shared feed (`feed` true): stdin only,
 * since the ingest does the provider-facing part (user agent, reconnect) itself.
 */
function captureInput({ url, userAgent, feed = false }: CaptureInput): string[] {
    if (feed) return ['-i', 'pipe:0'];
    return [
        '-user_agent', userAgent,
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-i', url
    ];
}

/**
 * The recording ffmpeg for one epoch: the input (captureInput), the mapping, and as output an HLS
 * event playlist of 4 s MPEG-TS segments. make_non_negative rather than make_zero: make_zero would
 * undo -output_ts_offset (it shifts the first timestamp to 0). temp_file: a segment only appears
 * under its name once it is complete.
 */
function captureArgs({ userAgent, url, epochDir, offsetSec = 0, feed = false }: CaptureInput & { epochDir: string; offsetSec?: number }): string[] {
    return [
        '-y',
        ...captureInput({ url, userAgent, feed }),
        '-map', '0:v?',
        '-map', '0:a?',
        '-ignore_unknown',
        '-sn', '-dn',
        '-c', 'copy',
        '-avoid_negative_ts', 'make_non_negative',
        '-output_ts_offset', (Math.max(0, Number(offsetSec) || 0)).toFixed(3),
        '-f', 'hls',
        '-hls_time', String(SEGMENT_SEC),
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'independent_segments+temp_file',
        '-hls_segment_type', 'mpegts',
        '-hls_segment_filename', path.join(epochDir, 'a%06d.ts'),
        path.join(epochDir, 'archive.m3u8')
    ];
}

/** Bytes written into an epoch so far (segments, the one being written, the playlist). */
function captureBytes(epochDir: string): number {
    let total = 0;
    let names: string[] = [];
    try { names = fs.readdirSync(epochDir); } catch (e) { return 0; }
    for (const name of names) {
        if (!/^a\d+\.ts(\.tmp)?$|^archive\.m3u8$/.test(name)) continue;
        try { total += fs.statSync(path.join(epochDir, name)).size; } catch (e) { /* rotated */ }
    }
    return total;
}

// The most segment names one captureGrowth sample looks for past the last it saw (a real capture writes one per 4 s).
const GROWTH_STEPS = 64;

/**
 * #274 (0576 review M2): captureBytes' total for the stall watch, at a bounded cost per sample whatever the epoch's
 * length: no readdir, a few stats. ffmpeg numbers the segments a000000.ts, a000001.ts… (start 0) and writes only the
 * newest: with temp_file under a<n>.ts.tmp, renamed once complete (a writer without temp_file grows a<n>.ts in place;
 * either way a segment is final once the next one exists). So `state` (one object per epoch, kept by the caller)
 * remembers the bytes of the final segments before `next`; a sample stats the newest it knew of and any after it, the
 * file being written, and the playlist. Every byte ffmpeg writes is in one of those, so real output always moves the
 * total; nothing else does (the epoch folder is new for each run). A numbering gap would only stop the segment count
 * (the playlist still grows with each segment). The same sum as captureBytes, which stays for a one-off total.
 */
function captureGrowth(epochDir: string, state: Growth): number {
    // next: one past the newest segment seen; doneBytes: the segments before that newest one (final, never re-read).
    if (!Number.isInteger(state.next)) { state.next = 0; state.doneBytes = 0; }
    const sizeOf = (name: string): number | null => { try { return fs.statSync(path.join(epochDir, name)).size; } catch (e) { return null; } };
    const seg = (i: number): string => `a${String(i).padStart(6, '0')}.ts`;
    // The newest segment seen last time (it may have grown in place), then the ones after it.
    let i = Math.max(0, state.next! - 1);
    let newest: { i: number; size: number } | null = null;
    for (let step = 0; step < GROWTH_STEPS; step++, i++) {
        const size = sizeOf(seg(i));
        if (size === null) break;
        if (newest !== null) state.doneBytes! += newest.size; // a later one exists: the one before is final
        newest = { i, size };
    }
    if (newest) state.next = newest.i + 1;
    const writing = sizeOf(`${seg(state.next!)}.tmp`) || 0;
    const playlist = sizeOf('archive.m3u8') || 0;
    return state.doneBytes! + (newest ? newest.size : 0) + writing + playlist;
}

/**
 * An epoch whose ffmpeg is gone (it was stopped, it died, the server restarted) is complete: a
 * graceful stop ends the playlist itself; anything else leaves it open, which a follower would
 * wait on for ever. Pieces its list lost (a full disk) are listed again. Idempotent.
 * -> why they could not be (logged here unless `quiet`: the finishing queue says it once), or null.
 */
function sealEpoch(epochDir: string, { quiet = false }: { quiet?: boolean } = {}): string | null {
    let why: string | null = null;
    try { pieces.relist(epochDir); } catch (err) {
        why = (err as Error).message;
        if (!quiet) console.error(`[Recordings] ${path.basename(path.dirname(epochDir))}: its list could not be made again yet (${why}); its pieces are kept`);
    }
    const file = path.join(epochDir, 'archive.m3u8');
    try {
        const text = fs.readFileSync(file, 'utf8');
        if (!text.includes('#EXT-X-ENDLIST')) fs.appendFileSync(file, `${text.endsWith('\n') ? '' : '\n'}#EXT-X-ENDLIST\n`);
    } catch (e) { /* nothing was written in this epoch */ }
    return why;
}

/** #333: an epoch's listed media seconds, or null when nothing is listed (or its playlist cannot be read). */
function epochSeconds(epochDir: string): number | null {
    const seconds = lengthOf(archiveOf(epochDir));
    return seconds > 0 ? seconds : null;
}

/**
 * #333 (Codex high): how many of an epoch's listed segments, counted back from its last, each measured under
 * `limitKbps` on its own (its bytes over its listed seconds). The run stops at the first segment that is at or above it
 * or cannot be measured (no duration, no file): fail closed. -> { trailing, total }.
 */
function trailingLowRate(epochDir: string, limitKbps: number): { trailing: number; total: number } {
    const listed = archiveOf(epochDir).segments;
    let trailing = 0;
    for (let i = listed.length - 1; i >= 0; i--) {
        const seg = listed[i];
        let bytes: number;
        try { bytes = fs.statSync(path.join(epochDir, seg!.name)).size; } catch (e) { break; }
        if (!(seg!.duration > 0) || !(bytes > 0)) break;
        if (!(bytes * 8 / seg!.duration / 1000 < limitKbps)) break;
        trailing++;
    }
    return { trailing, total: listed.length };
}

/**
 * #333: drop an epoch's last `count` listed segments (the provider's placeholder file after the programme): the
 * playlist keeps the rest and is ended, then those segment files go. Fail closed: if the playlist cannot be rewritten
 * nothing is deleted. Its watch copy keeps what it already made. True when trimmed.
 */
function trimEpoch(epochDir: string, count: number): boolean {
    const listed = archiveOf(epochDir).segments;
    if (!(count > 0) || count >= listed.length || pieces.inDoubt(epochDir)) return false;
    const keep = listed.slice(0, listed.length - count);
    try {
        const file = path.join(epochDir, 'archive.m3u8');
        const { text } = renderMediaPlaylist({ segments: keep!.map(x => ({ name: x.name, duration: x.duration })), mediaSequence: 0, version: 3,
            playlistType: 'EVENT', endList: true, independentSegments: true });
        fs.writeFileSync(`${file}.tmp`, text.replace('#EXT-X-ENDLIST', `${pieces.FINAL}\n#EXT-X-ENDLIST`));
        fs.renameSync(`${file}.tmp`, file);
    } catch (e) { return false; }
    for (const seg of listed.slice(keep!.length)) { try { fs.unlinkSync(path.join(epochDir, seg.name)); } catch (e) { /* unlisted: left */ } }
    return true;
}

/** #332: an epoch's recorded rate in kbps (its segment bytes over their listed seconds), or null with nothing listed. */
function epochKbps(epochDir: string): number | null {
    const seconds = lengthOf(archiveOf(epochDir));
    if (!(seconds > 0)) return null;
    let bytes = 0;
    try {
        for (const name of fs.readdirSync(epochDir)) if (/^a\d{6}\.ts$/.test(name)) bytes += fs.statSync(path.join(epochDir, name)).size;
    } catch (e) { return null; }
    return bytes * 8 / seconds / 1000;
}

/**
 * #332: an epoch whose feed was nothing but the provider's placeholder (a still slate) recorded no programme: its
 * archive segments go and its playlist is left empty and ended, so the MP4 (stitchArchive) and the time recorded
 * (recordedSeconds: the next epoch's offset) leave it out. Its watch copy (#17: one runs beside every capture) is
 * stopped where it is and ended there: what it already made stays listed (an event playlist only grows), and nothing
 * more is made of it. True when it was emptied.
 */
function discardEpoch(recordingId: number, epochDir: string): boolean {
    const m = EPOCH_RE.exec(path.basename(String(epochDir || '')));
    if (!m || pieces.inDoubt(epochDir)) return false;
    // Fail closed (Codex sign-off): the playlist is emptied first; if that cannot be done nothing is deleted or stopped.
    try {
        const file = path.join(epochDir, 'archive.m3u8');
        fs.writeFileSync(`${file}.tmp`, `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n${pieces.FINAL}\n#EXT-X-ENDLIST\n`);
        fs.renameSync(`${file}.tmp`, file);
    } catch (e) { return false; }
    const key = `${recordingId}:${Number(m[1])}`;
    const follower = followers.get(key);
    if (follower && follower.proc && follower.proc !== 'starting') { try { follower.proc.kill('SIGKILL'); } catch (e) { /* gone */ } }
    followers.delete(key); // ensureView finds no first segment: none is started again
    // Every archive segment, listed or not (one being written, or written as the capture stopped). One that cannot be
    // removed is no longer listed, so it is in neither the MP4 nor the time recorded; the work folder goes at the end.
    try {
        for (const name of fs.readdirSync(epochDir)) {
            if (/^a\d{6}\.ts(\.tmp)?$/.test(name)) { try { fs.unlinkSync(path.join(epochDir, name)); } catch (e) { /* left */ } }
        }
    } catch (e) { /* no folder */ }
    for (const part of viewParts(epochDir)) {
        const file = path.join(epochDir, PART_FILES(part.k).playlist);
        try {
            const text = fs.readFileSync(file, 'utf8');
            if (!/#EXT-X-ENDLIST/.test(text)) { fs.writeFileSync(`${file}.tmp`, text.replace(/\s*$/, '\n#EXT-X-ENDLIST\n')); fs.renameSync(`${file}.tmp`, file); }
        } catch (e) { /* the next request sees it as it is */ }
    }
    return true;
}

function sealAll(workDir: string, opts: { quiet?: boolean } = {}): string | null {
    return epochs(workDir).map(e => sealEpoch(e.dir, opts)).find(Boolean) ?? null;
}

/** Every epoch's archive segments as one VOD playlist (recording.m3u8), for the remux. */
function stitchArchive(workDir: string): Stitched {
    const segments: { name: string; duration: number; discontinuity: boolean }[] = [];
    for (const e of epochs(workDir)) {
        const parsed = archiveOf(e.dir);
        parsed.segments.forEach((s, i) => segments.push({
            name: `${e.name}/${s.name}`, duration: s.duration, discontinuity: i === 0 && segments.length > 0
        }));
    }
    const file = path.join(workDir, 'recording.m3u8');
    const { text } = renderMediaPlaylist({ segments, mediaSequence: 0, version: 3, playlistType: 'VOD', endList: true, independentSegments: true });
    fs.writeFileSync(file, text);
    return { file, segments: segments.length, durationSec: segments.reduce((t, s) => t + s.duration, 0) };
}

// ---------------------------------------------------------------------------
// The copy the Apple TV watches (made only when somebody asks to watch)
// ---------------------------------------------------------------------------

// `${recordingId}:${epoch}` -> { proc, failures }
const followers: Map<string, Follower> = new Map();
const MAX_FOLLOWER_FAILURES = 3;

/**
 * The follower for one epoch: read its archive playlist from the first segment (an open one is
 * followed like a live stream until it is sealed) and write an fMP4 event playlist beside it.
 * Video copied (HEVC tagged hvc1, which AVPlayer needs). As in the finished MP4,
 * only AC-3/E-AC-3 audio is copied; everything else is encoded as AAC-LC.
 */
function viewArgs(epochDir: string, codecs: Codecs = {}, { part = 0, from = 0, input = 'archive.m3u8' }: Partial<PartPlan> = {}): string[] {
    const video = (codecs.video || '').toLowerCase();
    const audio = (codecs.audio || '').toLowerCase();
    const files = PART_FILES(part);
    const args = ['-nostdin', '-y', '-live_start_index', String(from), '-i', path.join(epochDir, input),
        '-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy'];
    if (video === 'hevc' || video === 'h265') args.push('-tag:v', 'hvc1');
    // ADTS can label HE-AAC as Main, which Apple rejects after an ASC copy.
    // Decode every AAC flavour (and unknown/late audio) instead of trusting the
    // label or a failed probe. Video and the captured archive remain unchanged.
    if (audio !== 'ac3' && audio !== 'eac3') {
        const channels = Math.min(Math.max(parseInt(codecs.audioChannels as unknown as string, 10) || 2, 1), 6);
        args.push('-c:a', 'aac', '-profile:a', 'aac_low', '-ar', '48000', '-ac', String(channels),
            '-b:a', channels > 2 ? '384k' : '192k');
    }
    args.push(
        '-f', 'hls',
        '-hls_time', String(SEGMENT_SEC),
        '-hls_list_size', '0',
        '-hls_playlist_type', 'event',
        '-hls_flags', 'independent_segments+temp_file',
        '-hls_segment_type', 'fmp4',
        '-hls_fmp4_init_filename', files.init,
        '-hls_segment_filename', path.join(epochDir, files.pattern),
        path.join(epochDir, files.playlist)
    );
    return args;
}

/** #34: the archive piece a part started at (part 0 at the first; a later one records it in viewN.from). */
function partFrom(epochDir: string, k: number): number {
    if (k === 0) return 0;
    try { const n = Number(fs.readFileSync(path.join(epochDir, `view${k}.from`), 'utf8')); return Number.isInteger(n) && n >= 0 ? n : 0; }
    catch (e) { return 0; }
}

/**
 * #34: where a new part of an epoch's watch copy starts: a new part number, at the first archive piece the LAST part
 * did not finish (its start piece, plus the pieces its duration covers in full; 0471 Codex round 1, high: summing
 * every part counted re-copied overlap twice). A piece cut short at the death is copied again rather than lost.
 */
function nextPart(epochDir: string): PartPlan {
    const view = viewOf(epochDir);
    if (!view.parts.length) return { part: 0, from: 0 };
    const last = view.parts[view.parts.length - 1];
    const covered = last!.parsed.segments.reduce((t, s) => t + s.duration, 0);
    const pieces = archiveOf(epochDir).segments;
    let from = partFrom(epochDir, last!.k), t = 0;
    while (from < pieces.length && t + pieces[from]!.duration <= covered + 0.5) { t += pieces[from]!.duration; from++; }
    return { part: last!.k + 1, from };
}

/** #34: the restart's list of the archive's pieces from `from` on, ENDLIST once the archive has it (written whole). */
function refreshPartInput(epochDir: string, input: string, from: number): boolean {
    const archive = archiveOf(epochDir);
    const rest = archive.segments.slice(from);
    const target = Math.max(1, ...rest.map(s => Math.ceil(s.duration)));
    const text = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, `#EXT-X-MEDIA-SEQUENCE:${from}`,
        '#EXT-X-PLAYLIST-TYPE:EVENT', ...rest.flatMap(s => [`#EXTINF:${s.duration.toFixed(6)},`, s.name]),
        ...(archive.ended ? ['#EXT-X-ENDLIST'] : []), ''].join('\n');
    const file = path.join(epochDir, input);
    fs.writeFileSync(`${file}.tmp`, text);
    fs.renameSync(`${file}.tmp`, file);
    return archive.ended;
}

/**
 * #34: every restart (a part after the first) reads its own list of the rest of the archive, never the archive with
 * -live_start_index: ffmpeg ignores that index on a closed playlist (measured, ffmpeg 8), and the archive can be sealed
 * between choosing and ffmpeg opening it (0471 Codex round 1, high). The list is kept up to date while the follower
 * runs (startFollower) and closed when the archive is. The part records where it started.
 */
function partInput(epochDir: string, plan: PartPlan): PartPlan {
    if (plan.part === 0) return plan;
    const input = `archive-from${plan.part}.m3u8`;
    fs.writeFileSync(path.join(epochDir, `view${plan.part}.from`), String(plan.from));
    refreshPartInput(epochDir, input, plan.from);
    return { part: plan.part, from: 0, input, mirrorFrom: plan.from };
}

async function startFollower(recordingId: number, epoch: Epoch): Promise<boolean> {
    const key = `${recordingId}:${epoch.n}`;
    const first = archiveOf(epoch.dir).segments[0];
    if (!first) return false;
    const entry: Follower = followers.get(key) || { proc: null, failures: 0 };
    if (entry.proc || entry.failures >= MAX_FOLLOWER_FAILURES) return false;
    // 0473 (#34, 0472 Codex round 2, high): nothing left to copy (the last part has every piece): ffmpeg would refuse
    // an empty list. A sealed archive's copy is ended here (ENDLIST on the last part, written by no running process);
    // an open one waits for its next piece, no failure counted.
    const ahead = nextPart(epoch.dir);
    const archive = archiveOf(epoch.dir);
    if (ahead.part > 0 && ahead.from >= archive.segments.length) {
        if (archive.ended) {
            const last = viewOf(epoch.dir).parts.pop();
            const file = path.join(epoch.dir, PART_FILES(last!.k).playlist);
            try {
                const text = fs.readFileSync(file, 'utf8');
                if (!/#EXT-X-ENDLIST/.test(text)) { fs.writeFileSync(`${file}.tmp`, text.replace(/\s*$/, '\n#EXT-X-ENDLIST\n')); fs.renameSync(`${file}.tmp`, file); }
            } catch (e) { /* tried again on the next request */ }
        }
        return false;
    }
    followers.set(key, entry);
    entry.proc = 'starting';
    const codecs = await media.nativeTools.codecs(path.join(epoch.dir, first.name));
    let proc;
    try {
        var plan = partInput(epoch.dir, nextPart(epoch.dir));
        proc = spawn(media.tools.ffmpegPath, viewArgs(epoch.dir, codecs, plan), { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
        entry.proc = null;
        entry.failures++;
        return false;
    }
    entry.proc = proc;
    // #34: a restart's own list follows the archive (every second) until the archive is sealed or the follower ends.
    let mirror: NodeJS.Timeout | null = null;
    if (plan.input && plan.input !== 'archive.m3u8') {
        mirror = setInterval(() => {
            try { if (refreshPartInput(epoch.dir, plan.input!, plan.mirrorFrom!)) { clearInterval(mirror!); mirror = null; } } catch (e) { /* next second */ }
        }, 1000);
        mirror.unref?.();
    }
    const tail: string[] = [];
    proc.stderr.on('data', d => { for (const l of String(d).split('\n')) if (l.trim()) { tail.push(l.trim()); if (tail.length > 10) tail.shift(); } });
    proc.on('error', () => { /* reported on close */ });
    proc.on('close', (code) => {
        entry.proc = null;
        if (mirror) { clearInterval(mirror!); mirror = null; }
        if (code !== 0 && !viewOf(epoch.dir).ended) {
            entry.failures++;
            console.warn(`[Recordings] The watch copy of #${recordingId} (part ${epoch.n}) stopped (exit ${code}): ${tail.slice(-2).join(' | ')}`);
        }
    });
    return true;
}

/** Make sure every epoch that has segments has (or is getting) its watch copy. Never throws. */
async function ensureView(rec: RecordingRow | null | undefined): Promise<void> {
    if (!rec || !rec.work_dir) return;
    for (const epoch of epochs(rec.work_dir)) {
        if (viewOf(epoch.dir).ended) continue;
        try { await startFollower(rec.id, epoch); } catch (e) { /* tried again on the next request */ }
    }
}

function stopFollowers(recordingId: number): void {
    for (const [key, entry] of followers) {
        if (!key.startsWith(`${recordingId}:`)) continue;
        if (entry.proc && entry.proc !== 'starting') { try { entry.proc.kill('SIGKILL'); } catch (e) { /* gone */ } }
        followers.delete(key);
    }
}

/**
 * The watch copy as one playlist: the epochs in order, each with its own init segment and a
 * discontinuity before it. An event playlist may only grow at its end, so it stops at the first
 * epoch whose copy is not complete yet. Ended once the capture is over and every copy is listed.
 * Names are relative ("e1/v000000.m4s"); the route adds the token.
 */
function viewPlaylist(workDir: string, { captureOver = false }: { captureOver?: boolean } = {}): { text: string; segments: number; ended: boolean } {
    const segments: { name: string; duration: number; map: string; discontinuity: boolean }[] = [];
    let complete = true;
    const list = epochs(workDir);
    for (const [i, e] of list.entries()) {
        const archive = archiveOf(e.dir);
        const view = viewOf(e.dir);
        // An epoch that recorded nothing. #288 (Opus M3): one whose ffmpeg was refused before its first segment has no
        // archive.m3u8 at all (never ended); it is over once a later epoch exists or the capture is, so it is skipped
        // too, instead of holding the watch copy at the outage until the MP4 is made. #332: one emptied for holding only
        // the provider's placeholder keeps what its watch copy had already made (listed once, an event playlist only grows).
        if (archive.segments.length === 0 && view.segments.length === 0 && (archive.ended || i < list.length - 1 || captureOver)) continue;
        // #34: each part has its own init; a discontinuity before each epoch and each part after the first
        view.segments.forEach((s, i) => segments.push({
            name: `${e.name}/${s.name}`, duration: s.duration, map: `${e.name}/${s.init}`,
            discontinuity: segments.length > 0 && (i === 0 || s.part !== view.segments[i - 1]!.part)
        }));
        if (!view.ended) { complete = false; break; }
    }
    const ended = captureOver && complete;
    const { text } = renderMediaPlaylist({
        segments, mediaSequence: 0, version: 7, targetDuration: SEGMENT_SEC + 1,
        playlistType: ended ? 'VOD' : 'EVENT', endList: ended, independentSegments: true, startOffset: 0
    });
    return { text, segments: segments.length, ended };
}

// The video's range, rate and size, read once per recording from its first archive segment (a
// local file), for the master playlist that makes the Apple TV switch to HDR and 50 Hz.
const videoInfo: Map<number, VideoInfo> = new Map();
function probeVideoInfo(rec: RecordingRow): Promise<VideoInfo | null> {
    if (videoInfo.has(rec.id)) return Promise.resolve(videoInfo.get(rec.id)!);
    const epoch = epochs(rec.work_dir!)[0];
    const first = epoch && archiveOf(epoch.dir).segments[0];
    if (!first) return Promise.resolve(null);
    return new Promise((resolve) => {
        let out = '';
        let proc;
        try {
            proc = spawn(media.tools.ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
                'stream=width,height,avg_frame_rate,r_frame_rate,color_transfer', '-of', 'json', path.join(epoch.dir, first.name)]);
        } catch (e) { return resolve(null); }
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (e) { /* gone */ } }, 10000);
        proc.stdout.on('data', d => { out += d; });
        proc.on('error', () => { clearTimeout(timer); resolve(null); });
        proc.on('close', () => {
            clearTimeout(timer);
            let info: VideoInfo | null = null;
            try {
                const { classifyVideoRange, frameRateOf } = streamProbe;
                const v = (JSON.parse(out).streams || [])[0];
                if (v) info = { videoRange: classifyVideoRange(v) || 'SDR', fps: frameRateOf(v), width: v.width || null, height: v.height || null };
            } catch (e) { info = null; }
            if (info) videoInfo.set(rec.id, info);
            resolve(info);
        });
    });
}

/** Can this recording be watched from the start now (a segmented one still in appdata)? */
function isWatchable(rec: Pick<RecordingRow, 'work_dir' | 'status' | 'segment_state'> | null | undefined): boolean {
    return Boolean(rec && rec.work_dir && rec.status === 'recording' &&
        (rec.segment_state === 'capturing' || rec.segment_state === 'finishing') &&
        archiveSegmentCount(rec.work_dir) > 0);
}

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
const FULL_RETRY_MS = 5 * 60 * 1000; // after a remux or copy that ran into the end of the disk
const fullWait = (err: unknown): number => ((err as { checked?: boolean }).checked ? 0 : FULL_RETRY_MS);
function holdFinish(id: number, why: string, waitMs = 0): void {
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
    if (!isWorkDir(rec.work_dir)) return;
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

async function publishNoReplace(partial: string, dir: string, first: string, alt: Alt, id: number): Promise<string> {
    const io = ioFor(partial);
    owners.hold(partial); // #287: never taken back while it is published
    try {
        let identity: string | null;
        try { identity = await io.identity(partial); } catch (err) { if (unresponsive(err)) (err as ShareError).keepPartial = true; throw err; }
        if (!identity) throw new Error('the finished file is missing');
        for (let n = 1; ; n++) {
            const dest = path.join(dir, n === 1 ? first : alt(n));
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
async function joinSegments(rec: RecordingRow, dir: string, first: string, alt: Alt, signal: AbortSignal | null = null, made: (p: string) => void = () => {}, until: Until = () => {}): Promise<string> {
    const partial = owners.partialFor(path.join(dir, first));
    made(partial); // 0270: named to its writer before it exists
    try {
        await copyToShare(partial, segmentFiles(rec), signal, until);
        return await publishNoReplace(partial, dir, first, alt, rec.id);
    } catch (err) {
        if (!(err as ShareError).keepPartial && !unresponsive(err)) await removeMade(partial);
        throw err;
    }
}

/**
 * #289 (Codex review of Server 3): `sources` copied into `partial` on the share (shareFs.copyInto). A copy the share
 * stalled may still create or write the partial until its helper has exited (`settled`): the writer lasts until then
 * (`until`), with the partial held so no take-back removes it meanwhile (a deletion waits for it). Then the partial goes:
 * its name is this attempt's alone, never used by a later one; one the share does not let go of stays journalled.
 */
async function copyToShare(partial: string, sources: string[], signal: AbortSignal | null, until: Until): Promise<{ size: number }> {
    try {
        return await shareFs.copyInto(partial, sources, { signal });
    } catch (err) {
        if (unresponsive(err) && (err as ShareError).sent !== false) {
            owners.hold(partial);
            until(((err as ShareError).settled || new Promise(() => {})).then(async () => {
                try { await removeMade(partial); } finally { owners.release(partial); }
            }));
        }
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
    // 0264: a writer of the recording (a deletion stops it and waits); deleted meanwhile, its copy goes.
    const done = await write(rec.id, async (signal, made, until) => {
        const t: string = await joinSegments(rec, dir, `${name}.ts`, n => `${name} (${n}).ts`, signal, made, until);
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
        completed(rec, target, done.size, { duration_sec: Math.round(stitched.durationSec), segment_state: 'done' });
        owners.committed(target);
    } finally {
        owners.release(target);
    }
    recordingsDb.setNativeStatus(rec.id, 'pending');
    await removeWork(rec);
    console.warn(`[Recordings] #${rec.id} is on the share as ${path.basename(target)} (the MP4 could not be made; it will be prepared as usual)`);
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
async function finishNow(rec: RecordingRow): Promise<void> {
    await owners.whenSwept(); // 0279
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
    const before = rec.segment_attempts || 0;
    if (before >= MAX_FINISH_ATTEMPTS) {
        // #287: its remux attempts are used up (the .ts that followed met a share that did not answer): only the .ts
        // delivery is tried again, never another remux.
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
    }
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
        recordingsDb.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed',
            error: `The recording could not be finished (${(err as Error).message}); its segments are kept in appdata.` });
    }
}

/** Room for `need` more bytes in a folder in appdata (true when that cannot be told). */
function hasRoom(dir: string, need: number): boolean {
    try { const st = fs.statfsSync(dir); return st.bavail * st.bsize >= need; } catch (e) { return true; }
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

    const codecs = await media.nativeTools.codecs(stitched.file);
    console.log(`[Recordings] Making the MP4 of #${rec.id} from ${stitched.segments} segments -> ${dir ? target : 'the work folder (the share is not usable now)'}`);
    // 0264: the remux, its check and (#287) the publication are a writer of the recording: a deletion stops it and waits
    // until it has ended - its partial removed (a problem, or deleted meanwhile) or its MP4 published or withdrawn.
    const mp4Name = path.basename(target, '.mp4');
    const outcome = await write(rec.id, async (signal, made) => {
        made(partial);
        try {
            const result = await media.nativeTools.ffmpeg(media.buildNativeRemuxArgs(stitched.file, partial, codecs), { watchFile: partial, signal, sizeOf: io.sizeOf });
            let problem: string | null = null;
            let keep: string | null = null;
            if (result.code !== 0 || !(await io.exists(partial))) {
                if (result.tail.some(line => FULL.test(line))) throw noRoom(`no space left ${dir ? 'in the recordings folder' : 'in appdata'}`);
                problem = result.tail.slice(-3).join(' | ') || `ffmpeg exited with code ${result.code}`;
            } else {
                const check = await media.checkPrepared(stitched.file, partial, { signal });
                if (!check.ok) problem = `the MP4 failed its check: ${check.reason}`;
                // DVR-1 (0227): it plays, but could not be compared with the segments (their length or the
                // audio could not be read): the segments are its original and are kept, as preparation keeps one.
                else if (check.keepOriginal) keep = check.reason;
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
            return { target: published, size, keep };
        } catch (err) {
            // A stall keeps it (taken back by the next attempt); any other failure removes it before the writer ends.
            if (!(err as ShareError).keepPartial && !unresponsive(err)) await removeMade(partial);
            throw err;
        }
    });
    const { problem, keep } = outcome;
    if (problem && owned(rec.id)) {
        console.error(`[Recordings] Could not make the MP4 of #${rec.id} (attempt ${attempts}): ${problem}`);
        if (attempts < MAX_FINISH_ATTEMPTS) return;
        await deliverLastResort(rec, stitched); // the attempt stays counted: the remux did fail
        return;
    }
    if (!outcome.target) return; // deleted (or being deleted) meanwhile: nothing of it is left
    target = outcome.target;
    try {
        // Deleted in the moment between the writer's end and this (no call in between): withdrawn, as above.
        if (!owned(rec.id)) { await owners.withdrawBounded(target, rec.id, 'MP4', ioFor(target)); return; }
        media.verifiedNativeFiles.add(target);
        // F2 (0243): with an original to keep the row says 'moving' until that original is published,
        // so a restart mid-copy finds it in findSegmentWork() and finishes the move.
        completed(rec, target, outcome.size, { duration_sec: Math.round(stitched.durationSec), segment_state: dir && !keep ? 'done' : 'moving', segment_keep: keep! });
        owners.committed(target);
    } finally {
        owners.release(target); // #287: recorded or withdrawn: takeBack may see it again
    }
    recordingsDb.setNativeStatus(rec.id, 'ready', keep ? { error: `Original kept: ${keep}` } : undefined);
    recordingsDb.setNativeVersion(rec.id, media.NATIVE_VERSION);
    if (dir && keep) {
        // The work folder goes only once its segments are safely beside the MP4; until then the
        // recording waits like one whose share is down, and the move retries the copy.
        if (await keepOriginal(recordingsDb.getById(rec.id)!, dir)) {
            recordingsDb.setSegmentFields(rec.id, { segment_state: 'done' });
            await removeWork(rec);
        } else {
            lastMoveTry.set(rec.id, Date.now());
        }
        console.warn(`[Recordings] #${rec.id} is finished: ${target}, but its original is kept: ${keep}`);
    } else if (dir) {
        await removeWork(rec);
        console.log(`[Recordings] #${rec.id} is finished: ${target}`);
    } else {
        lastMoveTry.set(rec.id, Date.now());
        console.warn(`[Recordings] #${rec.id} is finished but waits in appdata: the recordings folder is not usable`);
    }
}

/**
 * DVR-1: the kept segments onto the share beside the MP4; true when they are there. F1 (0242): a
 * file is accepted as the original only when it is the one this recording published
 * (segment_original) or is byte for byte its segments - a file of the same name and size is not
 * proof. Otherwise the segments are written to a file of their own, published without replacing
 * anything (an occupied name gets "<name> (original N).ts"), and its path is recorded.
 */
async function keepOriginal(rec: RecordingRow, dir: string): Promise<boolean> {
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
        try {
            // 0264: a writer of the recording; a deletion stops it and waits. #289: copied by a helper process
            // of its own (shareFs.copyInto) with the writer's signal: a deletion kills it, and a share that stops
            // making progress rejects with SHARE_UNRESPONSIVE; nothing in this process waits on the share's bytes.
            target = await write(rec.id, async (signal, made, until) => {
                if (signal.aborted) return null;
                made(partial);
                let t: string;
                try {
                    await copyToShare(partial, [source], signal, until);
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
            if (!target) return;
        } catch (err) {
            console.warn(`[Recordings] #${rec.id} could not move to the recordings folder yet: ${(err as Error).message}`);
            return;
        }
        media.verifiedNativeFiles.delete(source);
        media.verifiedNativeFiles.add(target);
        try {
            recordingsDb.setSegmentFields(rec.id, { file_path: target });
            owners.committed(target);
        } finally {
            owners.release(target);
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

export {
    SEGMENT_SEC, workRoot, ioFor, workDirFor, isWorkDir, epochs, folderProblem, nextEpoch, captureInput, captureArgs, captureBytes,
    captureGrowth, sealEpoch, sealAll, stitchArchive, recordedSeconds, archiveSegmentCount, epochSegmentCount, discardEpoch,
    epochKbps, epochSeconds, trailingLowRate, trimEpoch, viewArgs, _resetFreeBytes, partInput as _partInput,
    refreshPartInput as _refreshPartInput, nextPart as _nextPart, ensureView, stopFollowers, viewPlaylist, probeVideoInfo,
    isWatchable, configure, processQueue, removeOrphanWork, finishOne, moveOne, removeWork, status, keptOriginalPath,
    recoverLegacyOriginals, publishNoReplace as _publishNoReplace, _setWorkRoot, followers as _followers
};
