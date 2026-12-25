/**
 * A recording's work folder: one folder per ffmpeg run ("epoch"), the capture's arguments, what each run wrote, and
 * sealing, trimming and joining the runs (recordingSegments tells the whole story).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as hlsPlaylist from './hlsPlaylist.mts';
import * as pieces from './recordingPieces.mts';
import { isDiskFull } from './recordingsFolder.mts';
import appRoot from '../appRoot.mts'; // stored in recordings.work_dir: must never move

/** One run of the capture ffmpeg: its folder in the work folder (e1, e2...). */
export interface Epoch { n: number; name: string; dir: string }
export interface Segment { name: string; duration: number }
export interface Parsed { segments: Segment[]; ended: boolean }
export interface CaptureInput { url: string; userAgent: string; feed?: boolean; /** Not for a copy only tried (#558): there a lost connection is the answer. */ reconnect?: boolean }
/** captureGrowth's memory of an epoch (one object per epoch, kept by the caller). */
export interface Growth { next?: number; doneBytes?: number }
export interface Stitched { file: string; segments: number; durationSec: number }

const { parseMediaPlaylist, renderMediaPlaylist } = hlsPlaylist;
const { RECORDINGS_WORK_DIR } = appRoot;

const SEGMENT_SEC = 4;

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
function captureInput({ url, userAgent, feed = false, reconnect = true }: CaptureInput): string[] {
    if (feed) return ['-i', 'pipe:0'];
    return [
        '-user_agent', userAgent,
        ...(reconnect ? ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5'] : []),
        '-i', url
    ];
}

/**
 * The recording ffmpeg for one epoch: the input (captureInput), the mapping, and as output an HLS
 * event playlist of 4 s MPEG-TS segments. make_non_negative rather than make_zero: make_zero would
 * undo -output_ts_offset (it shifts the first timestamp to 0). temp_file: a segment only appears
 * under its name once it is complete.
 */
function captureArgs({ userAgent, url, epochDir, offsetSec = 0, feed = false, reconnect = true }: CaptureInput & { epochDir: string; offsetSec?: number }): string[] {
    return [
        '-y',
        ...captureInput({ url, userAgent, feed, reconnect }),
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

/** The newest finished pieces of an epoch, in order, that hold `seconds` together (at least one); none when it has less (#558). */
function newestPieces(epochDir: string, seconds = 0): string[] {
    const { segments } = archiveOf(epochDir), names: string[] = [];
    let held = 0;
    for (let i = segments.length - 1; i >= 0; i--) {
        names.unshift(path.join(epochDir, segments[i]!.name));
        if ((held += segments[i]!.duration) >= seconds) return names;
    }
    return [];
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
    const file = path.join(epochDir, 'archive.m3u8');
    // #578: the list's time is the part's last growth, where a restart takes a gap or a missing end from
    // (recordingStartup): kept, so an end the database could not save (a full disk) is still noted then.
    let grew: fs.Stats | null = null;
    try { grew = fs.statSync(file); } catch (e) { /* no list */ }
    try { pieces.relist(epochDir); } catch (err) {
        why = (err as Error).message;
        if (!quiet) console.error(`[Recordings] ${path.basename(path.dirname(epochDir))}: its list could not be made again yet (${why}); its pieces are kept`);
    }
    try {
        const text = fs.readFileSync(file, 'utf8');
        if (!text.includes('#EXT-X-ENDLIST')) fs.appendFileSync(file, `${text.endsWith('\n') ? '' : '\n'}#EXT-X-ENDLIST\n`);
    } catch (e) { /* nothing was written in this epoch */ }
    try { if (grew && fs.statSync(file).mtimeMs !== grew.mtimeMs) fs.utimesSync(file, grew.atime, grew.mtime); } catch (e) { /* sealed all the same */ }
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

export {
    SEGMENT_SEC, EPOCH_RE, workRoot, _setWorkRoot, workDirFor, isWorkDir, epochs, readPlaylist, archiveOf, lengthOf, recordedSeconds,
    epochSegmentCount, archiveSegmentCount, folderProblem, nextEpoch, captureInput, captureArgs, captureBytes, captureGrowth, sealEpoch,
    sealAll, newestPieces, epochSeconds, epochKbps, trailingLowRate, trimEpoch, stitchArchive
};
