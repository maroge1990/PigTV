/**
 * The copy of a running recording the Apple TV watches, made only when somebody asks to watch: a second, local ffmpeg
 * per epoch (its follower) writes fMP4 beside the archive (recordingSegments tells the whole story).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from './childSpawn.mts';
import * as media from './recordingMedia.mts';
import * as hlsPlaylist from './hlsPlaylist.mts';
import * as pieces from './recordingPieces.mts';
import * as streamProbe from './streamProbe.mts';
import { SEGMENT_SEC, EPOCH_RE, epochs, readPlaylist, archiveOf, archiveSegmentCount } from './recordingEpochs.mts';
import type { VideoRange } from './streamProbe.mts';
import type { ChildProcess } from 'node:child_process';
import type { Codecs } from './recordingMedia.mts';
import type { RecordingRow } from '../db/recordingsDb.mts';
import type { Epoch, Parsed, Segment } from './recordingEpochs.mts';

interface ViewPart { k: number; init: string; parsed: Parsed }
interface ViewSegment extends Segment { part: number; init: string }
interface Follower { proc: ChildProcess | 'starting' | null; failures: number; /** #587: not started again before then. */ retryAt?: number }
/** Where one part of a watch copy starts: its number, the archive piece, and (a later part) its own list of the rest. */
interface PartPlan { part: number; from: number; input?: string; mirrorFrom?: number }
interface VideoInfo { videoRange: VideoRange | 'SDR'; fps: string | null; width: number | null; height: number | null }

const { renderMediaPlaylist } = hlsPlaylist;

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

// `${recordingId}:${epoch}` -> { proc, failures }
const followers: Map<string, Follower> = new Map();
const MAX_FOLLOWER_FAILURES = 3;
const LAUNCH_RETRY_MS = 10 * 1000;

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

/** Recordings whose watch copies are stopped for good (their work folder is going): none starts again, also one asked for meanwhile. */
const stopped: Set<number> = new Set();

async function startFollower(recordingId: number, epoch: Epoch): Promise<boolean> {
    if (stopped.has(Number(recordingId))) return false;
    const key = `${recordingId}:${epoch.n}`;
    const first = archiveOf(epoch.dir).segments[0];
    if (!first) return false;
    const entry: Follower = followers.get(key) || { proc: null, failures: 0 };
    if (entry.proc || entry.failures >= MAX_FOLLOWER_FAILURES || Date.now() < (entry.retryAt ?? 0)) return false;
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
    if (followers.get(key) !== entry) return false; // stopped while they were read: nothing would stop a copy started now
    let proc;
    try {
        var plan = partInput(epoch.dir, nextPart(epoch.dir));
        proc = spawn(media.tools.ffmpegPath, viewArgs(epoch.dir, codecs, plan), { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
        entry.proc = null;
        entry.retryAt = Date.now() + LAUNCH_RETRY_MS; // #587: nothing ran (no file handles or room, say): not a copy that failed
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

/** Before the recording's work folder is removed; final. */
function stopFollowers(recordingId: number): void {
    stopped.add(Number(recordingId));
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

export {
    viewArgs, partInput, refreshPartInput, nextPart, ensureView, stopFollowers, viewPlaylist, probeVideoInfo, isWatchable, discardEpoch, followers, videoInfo
};
