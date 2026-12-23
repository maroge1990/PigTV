/**
 * Recordings, as files the Apple client can play (split out of recordingEngine.mts in the
 * simplification build): the ffmpeg/ffprobe tooling, the MP4 remux, native playback on
 * demand, and the preparation queue that does it ahead of the first Play (0193, 0203).
 * recordingEngine.mts re-exports everything here; it owns capture and scheduling.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { recordings as recordingsDb } from '../db/recordingsDb.mts';
import { getDb } from '../db/sqlite.mts';
import { jobs } from './recordingJobs.mts';
import * as owners from './recordingOwners.mts';
import * as shareFs from './shareFs.mts';
import * as stallWatchdog from './stallWatchdog.mts';
import * as recordingSegments from './recordingSegments.mts';
import type { ChildProcess, ChildProcessWithoutNullStreams } from 'node:child_process';
import type { FileIo, ShareError } from './shareFs.mts';
import type { Sound } from './shareFsWorker.mts';
import type { RecordingRow } from '../db/recordingsDb.mts';
import type { Part } from './recordingEpochs.mts';

/** What a file holds: each track's codec name, null when it has none (or it could not be read). */
export interface Codecs { video?: string | null; audio?: string | null; audioChannels?: number }
interface Signal { signal?: AbortSignal | null }
interface FfmpegOptions extends Signal { watchFile?: string | null; stallMs?: number; sizeOf?: ((file: string) => Promise<number | null>) | null }
export interface FfmpegResult { code: number | null; tail: string[] }
interface NativeTools {
    ffmpeg(args: string[], opts?: FfmpegOptions): Promise<FfmpegResult>;
    codecs(file: string, opts?: Signal): Promise<Codecs>;
    duration(file: string, opts?: Signal): Promise<number | null>;
    audioErrors(file: string, opts?: Signal): Promise<number | null>;
    soundTimes(file: string, opts?: Signal & { limitMs?: number }): Promise<SoundTimes | null>;
    startGraceMs: number | null;
}
/** A sound track's packets, in seconds: when the first starts (null: there is none), how far packets timed almost on top of each other fall behind, and how long the track is with every packet after the one before. */
export interface SoundTimes { first: number | null; lost: number; laidOut: number }
/** A stretch of sound to time again, in seconds from the recording's first sound packet; the last one has no end. */
export interface Stretch { from: number; to: number }
export type NativeState = { state: 'ready' | 'preparing' | 'idle' } | { state: 'failed'; reason: string };
type PreparedCheck = { ok: false; reason: string } | { ok: true; keepOriginal: true; reason: string } | { ok: true; keepOriginal: false };

const { createStallWatchdog } = stallWatchdog;

/**
 * The bounded file calls for `p`: on the recordings share through shareFs (a helper process with a deadline, so a hung
 * share is an error and never a frozen event loop), in appdata the same calls made here (recordingSegments.ioFor). A call
 * that misses its deadline rejects with code SHARE_UNRESPONSIVE. Looked up when called: recordingSegments needs this file.
 */
const ioFor = (p: string): FileIo => recordingSegments.ioFor(p);
const unresponsive = (err: unknown): boolean => Boolean(err && (err as ShareError).code === 'SHARE_UNRESPONSIVE');

// The binaries, set by recordingEngine.init (server/index.mts finds them); plain names until then.
const tools = { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' };

/**
 * 0265: a probe or check run for a recording's writer stops with it (recordingOwners: the recording
 * is being deleted). Kills `proc` on `signal`; returns the function that detaches it once it has
 * closed. The caller resolves on 'close', so a stopped one has exited before it answers.
 */
function stopWith(signal: AbortSignal | null, proc: ChildProcess): () => void {
    if (!signal) return () => {};
    const kill = () => { try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } };
    signal.addEventListener('abort', kill, { once: true });
    return () => signal.removeEventListener('abort', kill);
}
function setToolPaths({ ffmpegPath, ffprobePath }: { ffmpegPath?: string | null | undefined; ffprobePath?: string | null | undefined } = {}): void {
    if (ffmpegPath) tools.ffmpegPath = ffmpegPath;
    if (ffprobePath) tools.ffprobePath = ffprobePath;
}

/**
 * Free space on the filesystem holding `dir`, in GB. Returns null when the
 * platform or Node build cannot report it, in which case callers skip the
 * check rather than refusing to record.
 */
function getFreeSpaceGB(dir: string): number | null {
    try {
        if (typeof fs.statfsSync !== 'function') return null;
        const st = fs.statfsSync(dir);
        return (st.bavail * st.bsize) / (1024 ** 3);
    } catch (err) {
        console.warn('[Recordings] Could not determine free space:', (err as Error).message);
        return null;
    }
}

/**
 * getFreeSpaceGB() for a folder that may be on the share: a bounded call. null when it cannot be told (as there);
 * a share that does not answer rejects with SHARE_UNRESPONSIVE.
 */
async function freeSpaceGBOn(dir: string): Promise<number | null> {
    try {
        const st = await ioFor(dir).statfs(dir);
        return st ? st.freeBytes / (1024 ** 3) : null;
    } catch (err) {
        if (unresponsive(err)) throw err;
        console.warn('[Recordings] Could not determine free space:', (err as Error).message);
        return null;
    }
}

function compressionTargetPath(originalPath: string): string {
    const dir = path.dirname(originalPath);
    const base = path.basename(originalPath, path.extname(originalPath));
    return path.join(dir, `${base}.compressed.mp4`);
}

/** #549, for each part of a capture: sound that falls further behind than this is mistimed; laid out, it may outlast the picture by so much; and it is known to be whole when the two agree this closely. */
const SOUND_LOST_SEC = 1, SOUND_OVER_SEC = 0.5, SOUND_WHOLE_SEC = 1;

/** How long an ffprobe may take, and how long the decode check may go without getting further (tests shorten them). */
// soundWaitMs (#514): how long /playback waits for a slow index before it says to ask again; soundFailedMs: how long a failed read answers for (the web asks again after 3 s, and one slow round must not miss it).
const limits = { soundWaitMs: 5000, soundFailedMs: 10000, probeMs: 30 * 1000, decodeStallMs: 10 * 60 * 1000, soundReadMs: 15 * 60 * 1000 };

/** A file's length in seconds, or null when it cannot be read (or not within `limits.probeMs`). */
function probeDuration(filePath: string, { signal = null }: Signal = {}): Promise<number | null> {
    return new Promise((resolve) => {
        if (signal && signal.aborted) return resolve(null);
        let out = '';
        let proc: ChildProcessWithoutNullStreams;
        try {
            proc = spawn(tools.ffprobePath, [
                '-v', 'error', '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1', filePath
            ]);
        } catch (e) {
            return resolve(null);
        }
        const detach = stopWith(signal, proc);
        // A read the share never answers can leave ffprobe past killing: the answer does not wait for it to exit.
        const timer = setTimeout(() => { detach(); try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } resolve(null); }, limits.probeMs);
        proc.stdout.on('data', d => { out += d; });
        proc.on('error', () => { clearTimeout(timer); resolve(null); });
        proc.on('close', () => {
            clearTimeout(timer);
            detach();
            if (signal && signal.aborted) return resolve(null);
            const v = parseFloat(out.trim());
            resolve(Number.isFinite(v) ? v : null);
        });
    });
}

// ---------------------------------------------------------------------------
// Native playback (Apple client) support
//
// A recording is captured as a stream copy of the live MPEG-TS source into a
// .mkv container (see startRecording above) — AVPlayer has no Matroska
// demuxer at all, so /:id/stream (raw MKV, browser-only) is unusable for a
// native client regardless of the codecs inside it. This produces an
// MP4-family file the way the live pipeline does for the same problem: copy
// both streams, no re-encode, container change only.
//
// Done ahead of time since 0192 (see "Preparation ahead of the first Play"
// below): it used to wait for the first Play, which then paid for converting the
// whole file. Play still prepares on demand when the queue has not got there.
// ---------------------------------------------------------------------------

// A probe that never returns would stall the native-playback request behind it,
// and a hostile or corrupt file could make ffprobe emit without bound; both
// limits end in the same "unknown codecs" answer the caller already handles.
const PROBE_CODECS_MAX_OUTPUT = 1024 * 1024;

// JSON, read by field name. The earlier `-of csv=p=0` parse assumed the columns
// came out in the order they were requested, but ffprobe prints them in its own
// order (codec_name,codec_type) and does not promise otherwise, so the swapped
// fields meant neither codec was ever recognised and the HEVC tag and MP2->AAC
// re-encode in buildNativeRemuxArgs never applied. Resolves nulls on any failure.
function probeCodecs(filePath: string, { signal = null }: Signal = {}): Promise<Codecs> {
    return new Promise((resolve) => {
        const none: Codecs = { video: null, audio: null };
        if (signal && signal.aborted) return resolve(none);
        let out = '';
        let proc: ChildProcessWithoutNullStreams;
        let timer: NodeJS.Timeout | undefined;
        let settled = false;
        const finish = (result: Codecs): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const kill = () => { try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } };
        try {
            proc = spawn(tools.ffprobePath, [
                '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,channels',
                '-of', 'json', filePath
            ]);
        } catch (e) {
            return finish(none);
        }
        timer = setTimeout(() => { kill(); finish(none); }, limits.probeMs);
        const detach = stopWith(signal, proc);
        proc.stdout.on('data', d => {
            if (settled) return;
            out += d;
            if (out.length > PROBE_CODECS_MAX_OUTPUT) { kill(); finish(none); }
        });
        proc.on('error', () => finish(none));
        proc.on('close', () => {
            detach();
            if (signal && signal.aborted) return finish(none);
            const result: Codecs = { video: null, audio: null };
            try {
                const streams = JSON.parse(out).streams;
                for (const s of Array.isArray(streams) ? streams : []) {
                    if (!s || typeof s.codec_name !== 'string') continue;
                    if (s.codec_type === 'video' && !result.video) result.video = s.codec_name;
                    if (s.codec_type === 'audio' && !result.audio) {
                        result.audio = s.codec_name;
                        if (Number.isFinite(s.channels)) result.audioChannels = s.channels;
                    }
                }
            } catch (e) {
                return finish(none);
            }
            finish(result);
        });
    });
}

function nativePlaybackTargetPath(originalPath: string): string {
    const dir = path.dirname(originalPath);
    const base = path.basename(originalPath, path.extname(originalPath));
    return path.join(dir, `${base}.native.mp4`);
}

/**
 * A file already in native-compatible shape, if one exists, without doing
 * any work: the recording itself as an MP4, or the MP4 the removed
 * compression left beside an .mkv ("keep original"), whose row still
 * points at the .mkv.
 */
async function readyNativePlaybackPath(rec: RecordingRow): Promise<string | null> {
    const original = rec.file_path;
    if (path.extname(original).toLowerCase() === '.mp4') return original;

    // 0192 (audit R08): only one that was finished and verified, never what an interrupted encode left.
    const compressed = compressionTargetPath(original);
    if (rec.compress_status === 'done' && await ioFor(compressed).exists(compressed)) return compressed;

    return null;
}

/**
 * Resolve (remuxing on first call, reusing the result after) a
 * native-compatible MP4 for this recording. Returns the file path to serve.
 */
/**
 * #333: the re-encoded audio's packets never start before the previous one ends (setts: the later of a packet's own
 * time and the previous packet's end, in the encoder's time base). A no-op for audio whose timestamps already run on.
 */
const AUDIO_TIMELINE = 'setts=pts=max(PTS\\,PREV_OUTPTS+PREV_OUTDURATION):dts=max(DTS\\,PREV_OUTDTS+PREV_OUTDURATION)';

/**
 * #549: the time of a packet or frame of sound when these stretches are timed again: inside one, never before the end of the one
 * before it, except the stretch's first, which keeps its own time, so nothing carries over from one part to the next.
 */
function retimed(stretches: Stretch[], end: string): string {
    const at = (t: string): string => `(${t}-STARTPTS)*TB`, near = 0.01; // the capture's times are cut to 1/90000 s
    const inside = stretches.map(s => `gte(${at('PTS')},${(s.from - near).toFixed(3)})` + (Number.isFinite(s.to) ? `*lt(${at('PTS')},${(s.to - near).toFixed(3)})` : ''));
    const goesOn = stretches.map((s, i) => `${inside[i]}*gte(${at('PREV_INPTS')},${(s.from - near).toFixed(3)})`);
    return `if(${goesOn.join('+')},max(PTS,${end}),PTS)`;
}
const escaped = (expression: string): string => expression.replace(/[,;]/g, '\\$&');
/** retimed() for the copied packets, and for the decoded frames the stereo copy is made from. */
const packetsRetimed = (s: Stretch[]): string => `setts=ts=${escaped(retimed(s, 'PREV_OUTPTS+PREV_OUTDURATION'))}`;
const framesRetimed = (s: Stretch[]): string => `asetpts=${escaped(`st(0,${retimed(s, 'ld(1)')});st(1,ld(0)+NB_SAMPLES/SR/TB);ld(0)`)}`;

/** The live player's 5.1 to stereo mix (transcodeSession, ITU-R BS.775), with the side channels Dolby decodes to; stereo and mono pass. */
const STEREO_DOWNMIX = 'pan=stereo|FL=FL+0.707*FC+0.707*BL+0.707*SL+0.5*LFE|FR=FR+0.707*FC+0.707*BR+0.707*SR+0.5*LFE';
const isDolby = (codec?: string | null): boolean => ['ac3', 'eac3'].includes((codec || '').toLowerCase());

/**
 * The ffmpeg arguments for a stream-copy remux of a recording into an
 * AVPlayer-playable MP4. Pure, so the flag decisions can be tested.
 */
function buildNativeRemuxArgs(input: string, output: string, codecs: Codecs = {}, { stereo = false, retime = [] }: { stereo?: boolean; retime?: Stretch[] } = {}): string[] {
    const video = (codecs.video || '').toLowerCase();
    const audio = (codecs.audio || '').toLowerCase();
    const again = retime.length > 0 && isDolby(audio);
    // #549: the capture's own times are one line; ffmpeg takes sound that ends long before the next part's for a jump and squeezes that part too.
    const args = ['-y', '-nostdin', ...(again ? ['-dts_delta_threshold', '1000000'] : []), '-i', input, '-map', '0:v:0?', '-map', '0:a:0?', '-c', 'copy'];

    // AVFoundation refuses HEVC in MP4 unless it is tagged hvc1; ffmpeg's
    // default for a stream copy is hev1. Both live pipelines already tag it.
    if (video === 'hevc' || video === 'h265') args.push('-tag:v', 'hvc1');

    // 0203: only AC-3 / E-AC-3 are copied. Everything else - every AAC flavour, MP2 - is
    // re-encoded to AAC-LC. A copied AAC track gets ONE Audio Specific Config for the whole
    // MP4, taken from its first frame, but broadcast audio changes mid-programme (HE-AAC
    // around the ad breaks, a different rate or channel count): every frame after the
    // change was then decoded with the wrong config - silent on the Apple TV, playback
    // stopping, Comskip failing (recording #5, 4 Oct). In the .mkv each ADTS frame carries
    // its own header, so decoding from it and encoding once is right whatever changes.
    // aresample=async absorbs the gaps and jumps a reconnect leaves. Audio is small: this
    // costs seconds per hour of recording. MP2 (DVB) was already re-encoded for AVPlayer.
    // #333: no first_pts=0. Audio that changes format (rate, channels: a segmented recording's join to the provider's
    // placeholder, an ad break's HE-AAC) makes ffmpeg build its audio filter again, and first_pts=0 then padded silence
    // from 0 to that point, behind what was already written: ~850,000 AAC packets of one tick at two joins, and
    // AVPlayer's sound stopped. The new filter starts at the input's own timestamps instead; the encoder can still meet
    // them up to a frame early (the old filter's last frame), and AUDIO_TIMELINE moves such a packet to where the
    // previous one ends, so no packet is cut to a tick. Unchanged audio never meets it (the filter is never rebuilt).
    if (audio !== 'ac3' && audio !== 'eac3') {
        const channels = Math.min(Math.max(parseInt(codecs.audioChannels as unknown as string, 10) || 2, 1), 6);
        args.push('-c:a', 'aac', '-profile:a', 'aac_low', '-ar', '48000', '-ac', String(channels),
            '-b:a', channels > 2 ? '384k' : '192k', '-af', 'aresample=async=1', '-bsf:a', AUDIO_TIMELINE);
    } else if (stereo) {
        // #514: browsers have no Dolby decoder and drop the track silently. The same sound again as AAC stereo, after the
        // Dolby one. Never published without shareFs.hideStereo (makeMp4): Apple would play both at once.
        args.push('-map', '0:a:0?', '-c:a:1', 'aac', '-profile:a:1', 'aac_low', '-ar:a:1', '48000', '-ac:a:1', '2', '-b:a:1', '192k',
            '-filter:a:1', `${again ? `${framesRetimed(retime)},` : ''}${STEREO_DOWNMIX},aresample=async=1`, '-bsf:a:1', AUDIO_TIMELINE,
            '-disposition:a:0', 'default', '-disposition:a:1', 'default');
    }

    if (again) args.push('-bsf:a:0', packetsRetimed(retime));

    // -f is explicit because the output is written under a temporary name.
    args.push('-movflags', '+faststart', '-f', 'mp4', output);
    return args;
}

// 0192 (audit R08): how long an ffmpeg writing a file may go without that file
// growing before it is presumed stuck (a hung SMB read, a wedged decoder) and
// killed. Generous: +faststart's final pass rewrites the file without growing it.
const FFMPEG_STALL_MS = 10 * 60 * 1000;

/**
 * Run ffmpeg, resolving { code, tail } once it exits. With `watchFile`, it is also
 * killed if that file stops growing for `stallMs`, so one stuck job cannot hold
 * its queue (and the recording it belongs to) forever. #287: `sizeOf` is the async size check
 * (ioFor(file).sizeOf: shareFs, bounded and off the event loop, for a file on the share); it runs
 * one at a time, and a size it cannot read (null) counts as no growth. Without one, the file is
 * read as a local one (shareFs.local.sizeOf): pass one for any file that may be on the share.
 */
function runFfmpegCollectingTail(args: string[], { watchFile = null, stallMs = FFMPEG_STALL_MS, signal = null, sizeOf = null }: FfmpegOptions = {}): Promise<FfmpegResult> {
    return new Promise((resolve) => {
        // 0264: `signal` (recordingOwners.write) stops it - the recording is being deleted. Resolves
        // only once the process has exited, so nothing it writes outlives the deletion.
        if (signal && signal.aborted) return resolve({ code: -1, tail: ['Stopped: the recording was deleted'] });
        let proc: ChildProcessWithoutNullStreams;
        try {
            proc = spawn(tools.ffmpegPath, args);
        } catch (err) {
            return resolve({ code: -1, tail: [(err as Error).message] });
        }
        const tail: string[] = [];
        const onAbort = () => {
            tail.push('Stopped: the recording was deleted');
            try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ }
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        let watchdog = null;
        let ended = false;
        if (watchFile) {
            // #274 (D-10): the shared stallWatchdog owns the timing; this wrapper owns what growth means. The
            // watchdog never acts on a failed measurement, but here a size that cannot be read (#287: null, or a
            // rejected check on a hung share) must count as no growth, as it always has: so the wrapper never
            // fails a sample, it keeps the time of the last growth itself and hands back that.
            let lastSize = -1;
            let lastGrowth = Date.now();
            const read = sizeOf || shareFs.local.sizeOf;
            watchdog = createStallWatchdog({
                label: `ffmpeg ${path.basename(watchFile)}`,
                getLastActivity: async () => {
                    const size = await Promise.resolve().then(() => read(watchFile)).catch(() => null);
                    if ((size ?? 0) > lastSize) { lastSize = size ?? 0; lastGrowth = Date.now(); }
                    return lastGrowth;
                },
                onStall: () => {
                    if (ended) return;
                    tail.push(`Stopped: ${path.basename(watchFile)} did not grow for ${Math.round(stallMs / 1000)}s`);
                    try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ }
                },
                stallMs,
                startupMs: stallMs, // one limit, from the start as from the last growth
                checkIntervalMs: Math.min(30 * 1000, stallMs) // the watchdog runs one check at a time (#287)
            });
        }
        proc.stderr.on('data', d => {
            for (const line of d.toString().split('\n')) {
                if (line.trim()) { tail.push(line.trim()); if (tail.length > 20) tail.shift(); }
            }
        });
        const done = (code: number | null): void => {
            ended = true;
            if (watchdog) watchdog.stop();
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve({ code, tail });
        };
        proc.on('error', (err) => { tail.push(err.message); done(-1); });
        proc.on('close', (c) => done(c));
    });
}

/**
 * #549: which stretches of a capture's Dolby sound must be timed again, and why its segments must be kept. One provider stamps the
 * sound with a clock hours from the picture's, at two thirds of its speed; ffmpeg pulls every packet back to the last one, and the capture's
 * sound is timed as a third of its length. The packets are all there, so they are laid one after another. Each part is judged by itself.
 * Sound as far too long as it falls behind was sent twice after a reconnect: its times are right in the end. The segments may go only
 * when every mistimed part is as long as its picture once laid out: a real gap in such sound closes up (a known limit), and can't be told.
 */
async function soundRepair(parts: Part[], { signal = null }: Signal = {}): Promise<{ retime: Stretch[]; keep: string | null; found: string | null }> {
    const times: SoundTimes[] = [], until = Date.now() + limits.soundReadMs;
    for (const part of parts) {
        const read = await nativeTools.soundTimes(part.file, { signal, limitMs: until - Date.now() });
        if (!read) return { retime: [], keep: 'the timing of its Dolby sound could not be read', found: null };
        times.push(read);
    }
    const start = times.find(t => t.first !== null)?.first ?? 0;
    const retime: Stretch[] = [], doubts: string[] = [];
    let sound = 0, picture = 0;
    times.forEach(({ first, lost, laidOut }, i) => {
        if (first === null || lost <= SOUND_LOST_SEC) return;
        const over = laidOut - parts[i]!.durationSec;
        const next = times.slice(i + 1).find(t => t.first !== null)?.first ?? Infinity;
        sound += laidOut; picture += parts[i]!.durationSec;
        if (over <= Math.max(SOUND_OVER_SEC, lost / 4)) retime.push({ from: first - start, to: next - start });
        if (Math.abs(over) > SOUND_WHOLE_SEC) doubts.push(`${laidOut.toFixed(1)} s of sound for ${parts[i]!.durationSec.toFixed(1)} s of picture in part ${i + 1}`);
    });
    return {
        retime, keep: doubts.length ? `its Dolby sound was timed wrongly, and may be out of step (${doubts.slice(0, 3).join('; ')}${doubts.length > 3 ? '; and more' : ''})` : null,
        found: retime.length ? `its Dolby sound was timed too short in ${retime.length} of ${parts.length} parts; timed again (${Math.round(sound)} s of sound for ${Math.round(picture)} s of picture)` : null
    };
}

/**
 * A finished recording's MP4 at `partial`, checked by the caller before it is published. #514: a Dolby one gets its stereo track too (`stereo`: the first try), and when that
 * cannot be made or hidden, the MP4 is made again without it: the web's sound never costs the recording.
 */
async function makeMp4(input: string, partial: string, codecs: Codecs, { stereo, retime = [], signal, io }: Signal & { stereo: boolean; retime?: Stretch[]; io: FileIo }): Promise<FfmpegResult> {
    const opts = { watchFile: partial, signal: signal ?? null, sizeOf: io.sizeOf };
    if (stereo && isDolby(codecs.audio)) {
        const made = await nativeTools.ffmpeg(buildNativeRemuxArgs(input, partial, codecs, { stereo: true, retime }), opts);
        // Not the stereo track's doing. A full disk may be: the Dolby sound alone can still fit (ffmpeg empties the partial first).
        if (signal?.aborted || made.tail.some(line => /did not grow/i.test(line))) return made;
        let why = made.tail.slice(-1)[0] || `ffmpeg exited with code ${made.code}`;
        if (made.code === 0) {
            try { await io.hideStereo(partial); return made; } catch (err) {
                if (unresponsive(err)) throw Object.assign(err as ShareError, { hidingStereo: true });
                why = (err as Error).message;
            }
        }
        console.warn(`[Recordings] ${path.basename(partial)}: no stereo track for the web (${why}); making it with the Dolby sound alone`);
    }
    return nativeTools.ffmpeg(buildNativeRemuxArgs(input, partial, codecs, { retime }), opts);
}

// The external processes behind native playback, behind one object so tests can
// stand in for ffmpeg/ffprobe.
/**
 * 0203: how many errors decoding a file's first audio track produces (ffmpeg -v error, one
 * line each), or null when it could not be run. Reads the whole file, so it runs once per
 * preparation; audio only, which is cheap to decode. Stopped, as null, when it gets no further for
 * `limits.decodeStallMs` (a share that hangs): a queue waiting on it would otherwise never go on.
 */
function countAudioDecodeErrors(file: string, { signal = null }: Signal = {}): Promise<number | null> {
    return new Promise((resolve) => {
        if (signal && signal.aborted) return resolve(null);
        let proc: ChildProcessWithoutNullStreams;
        try {
            proc = spawn(tools.ffmpegPath, ['-nostdin', '-v', 'error', '-progress', 'pipe:1', '-i', file, '-map', '0:a:0', '-f', 'null', '-']);
        } catch (e) {
            return resolve(null);
        }
        const detach = stopWith(signal, proc);
        let reached = '';
        let stalled: NodeJS.Timeout;
        const goesOn = (): void => {
            clearTimeout(stalled);
            stalled = setTimeout(() => { detach(); try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } resolve(null); }, limits.decodeStallMs);
        };
        goesOn();
        proc.stdout.on('data', d => { // ffmpeg reports on while it is stuck: only a later time counts
            const at = /[^]*out_time_us=(\S+)/.exec(String(d))?.[1];
            if (at && at !== reached) { reached = at; goesOn(); }
        });
        let lines = 0;
        let rest = '';
        proc.stderr.on('data', d => {
            const parts = (rest + d).split('\n');
            rest = parts.pop()!;
            lines += parts.filter(l => l.trim()).length;
        });
        proc.on('error', () => { clearTimeout(stalled); resolve(null); });
        proc.on('close', (code) => {
            clearTimeout(stalled);
            detach();
            if (signal && signal.aborted) return resolve(null);
            resolve(code === 0 || lines > 0 ? lines + (rest.trim() ? 1 : 0) : null);
        });
    });
}

/** The times of a file's first sound track (SoundTimes), or null when they cannot be read, or not within `limitMs`. Reads the whole file. */
function readSoundTimes(file: string, { signal = null, limitMs = limits.soundReadMs }: Signal & { limitMs?: number } = {}): Promise<SoundTimes | null> {
    return new Promise((resolve) => {
        if (signal?.aborted || limitMs <= 0) return resolve(null);
        let proc: ChildProcessWithoutNullStreams;
        try {
            proc = spawn(tools.ffprobePath, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', file]);
        } catch (e) { return resolve(null); }
        const detach = stopWith(signal, proc);
        const finish = (result: SoundTimes | null): void => { clearTimeout(timer); detach(); resolve(result); };
        const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ } finish(null); }, limitMs);
        let rest = '', first: number | null = null, last = 0, lastLength = 0, end = 0, behind = 0, lost = 0, read = 0, unread = 0;
        proc.stdout.on('data', d => {
            const lines = (rest + d).split('\n');
            rest = lines.pop()!;
            for (const line of lines) {
                if (!line.trim()) continue;
                const [at, length] = line.split(',').map(Number) as [number, number];
                if (!Number.isFinite(at) || !(length > 0)) { unread++; continue; }
                read++;
                if (first === null) first = end = at;
                else {
                    // Packets almost on top of each other fall behind; a longer step after them makes up for it (a time that only wavers).
                    const step = at - last;
                    if (step < lastLength / 2) behind += lastLength - Math.max(0, step);
                    else if (step > lastLength * 1.5) behind = Math.max(0, behind - (step - lastLength));
                    lost = Math.max(lost, behind);
                }
                last = at; lastLength = length;
                end = Math.max(end, at) + length;
            }
        });
        proc.stderr.resume();
        proc.on('error', () => finish(null));
        proc.on('close', (code) => finish(code === 0 && !signal?.aborted && unread <= read / 100 ? { first, lost, laidOut: end - (first ?? 0) } : null));
    });
}

const nativeTools: NativeTools = { ffmpeg: runFfmpegCollectingTail, codecs: probeCodecs, duration: probeDuration, audioErrors: countAudioDecodeErrors, soundTimes: readSoundTimes, startGraceMs: null };

// recordingId -> Promise<path> of a remux in progress. Two requests for the
// same recording (the client's /playback and then /media.mp4, or two devices)
// share one ffmpeg instead of both writing the same file.
const nativeRemuxes: Map<number, Promise<string>> = new Map();
// Sidecars already confirmed complete this run, so a Range request for a
// segment of the file does not spawn ffprobe every time.
const verifiedNativeFiles: Set<string> = new Set();

/**
 * Is an existing .native.mp4 a whole file? Output is now only ever produced by
 * an atomic rename, so anything this version wrote is complete. This exists for
 * files left by earlier versions, which wrote in place: a remux killed part-way
 * (container restart, SMB hiccup) left a file with no index that looked
 * finished forever. With +faststart the index is only moved to the front at the
 * very end, so an unfinished file has no readable duration.
 */
async function nativeFileIsComplete(file: string): Promise<boolean> {
    if (verifiedNativeFiles.has(file)) return true;
    const duration = await nativeTools.duration(file);
    if (duration && duration > 0) {
        verifiedNativeFiles.add(file);
        return true;
    }
    return false;
}

async function ensureNativePlayback(rec: RecordingRow): Promise<string> {
    const ready = await readyNativePlaybackPath(rec);
    if (ready) return ready;

    // The share's calls are bounded: one that is not answered rejects with SHARE_UNRESPONSIVE and the attempt ends there.
    const input = rec.file_path;
    if (!(await ioFor(input).exists(input))) {
        throw new Error('Recording file is missing');
    }
    // What an earlier attempt journalled and never committed (a rename that missed its deadline and may have landed, its
    // partial) is taken back first, while it is still that very file, so a late copy is never served or left untracked.
    await owners.takeBack(rec.id, ioFor);

    const output = nativePlaybackTargetPath(input);
    if (await ioFor(output).exists(output)) {
        if (await nativeFileIsComplete(output)) return output;
        console.warn(`[Recordings] Discarding incomplete native file for #${rec.id}: ${output}`);
        try { await ioFor(output).unlink(output); } catch (e) { if (unresponsive(e)) throw e; /* remade below */ }
    }

    let job = nativeRemuxes.get(rec.id);
    if (!job) {
        job = remuxForNativePlayback(rec, input, output).finally(() => nativeRemuxes.delete(rec.id));
        nativeRemuxes.set(rec.id, job);
    }
    return job;
}

// ---------------------------------------------------------------------------
// Native playback, polling flavour
//
// ensureNativePlayback() above makes the caller wait for the remux. That is fine for a
// browser but not for the Apple client: its URLSession gives up after 35 s, and a big
// recording over SMB takes longer, so it timed out while the server carried on and then
// asked again. This lets a client start the remux, go away, and ask how it is getting on.
// ---------------------------------------------------------------------------

const nativeStarts: Map<number, Promise<void>> = new Map();     // recording id -> the background attempt (never rejects)
const nativeFailures: Map<number, { reason: string }> = new Map();   // recording id -> { reason }, held until someone is told
const NATIVE_START_GRACE_MS = 1500;

/**
 * Where preparing this recording for the Apple client stands:
 *   { state: 'ready' }                        the file can be served now
 *   { state: 'preparing' }                    a remux is running
 *   { state: 'failed', reason }               the last attempt failed - reported once, then forgotten,
 *                                             so asking again after being told starts a fresh attempt
 *   { state: 'idle' }                         nothing has been started
 */
async function pollNativePlayback(rec: RecordingRow): Promise<NativeState> {
    // A share that does not answer cannot say it is ready: not an error here (a Play that starts the remux reports it).
    const ready = await readyNativePlaybackPath(rec).catch(() => null);
    if (ready || verifiedNativeFiles.has(nativePlaybackTargetPath(rec.file_path))) {
        return { state: 'ready' };
    }
    if (nativeStarts.has(rec.id) || nativeRemuxes.has(rec.id)) return { state: 'preparing' };
    const failure = nativeFailures.get(rec.id);
    if (failure) {
        nativeFailures.delete(rec.id);
        return { state: 'failed', reason: failure.reason };
    }
    return { state: 'idle' };
}

// #514: what fileSound read, by file version (a seek asks again); the newest few.
const sounds: Map<string, Promise<Sound>> = new Map();
/** The sound of the MP4 `file` whose version (shareFs.version) is `version`. A failed read is kept only for the next ask of a client told to ask again. */
function fileSound(file: string, version: string): Promise<Sound> {
    const known = sounds.get(version);
    if (known) return known;
    const read = ioFor(file).soundOf(file);
    sounds.set(version, read);
    if (sounds.size > 50) sounds.delete(sounds.keys().next().value!);
    read.catch(() => setTimeout(() => { if (sounds.get(version) === read) sounds.delete(version); }, limits.soundFailedMs).unref());
    return read;
}

/**
 * #514: the sound of the MP4 this recording plays from: its tracks, and a hidden stereo copy. Null when the file is not a readable
 * MP4; 'reading' while a slow share still reads its index (ask again: the read goes on, and ends within shareFs.tuning.soundMs).
 * Rejects when the share does not answer or cannot read it (SHARE_UNRESPONSIVE): that says nothing about the file.
 */
async function playableSound(rec: RecordingRow): Promise<Sound | null | 'reading'> {
    let timer: NodeJS.Timeout | undefined;
    try {
        const file = await readyNativePlaybackPath(rec) || nativePlaybackTargetPath(rec.file_path);
        const version = await ioFor(file).version(file);
        if (!version) return null;
        return await Promise.race([fileSound(file, version), new Promise<'reading'>((resolve) => { timer = setTimeout(() => resolve('reading'), limits.soundWaitMs); })]);
    } catch (err) {
        const { code, message } = err as ShareError;
        if (!code || code === 'SHARE_ERROR') return null; // read, and not an MP4 as expected
        if (code === 'ENOENT') return null; // gone since its version was read (deleted, or moved): the share did answer
        console.error(`[Recordings] The sound tracks of #${rec.id} could not be read: ${message}`);
        throw Object.assign(new Error('The recordings folder is not responding'), { code: 'SHARE_UNRESPONSIVE' });
    } finally { clearTimeout(timer); }
}

/**
 * Begin preparing the recording in the background and return at once (or after a moment,
 * see startNativePlaybackAndWait). Concurrent callers share one attempt.
 */
function startNativePlayback(rec: RecordingRow): Promise<void> {
    let attempt = nativeStarts.get(rec.id);
    if (!attempt) {
        attempt = ensureNativePlayback(rec).then(
            () => { nativeFailures.delete(rec.id); },
            (err: Error) => {
                // Detail belongs in the log, not in what a client is shown.
                console.error(`[Recordings] Could not prepare #${rec.id} for native playback: ${err.message}`);
                nativeFailures.set(rec.id, { reason: err.message === 'Recording file is missing' || err.message === owners.DELETED ? 'file-missing' : 'remux-failed' });
            }
        ).finally(() => nativeStarts.delete(rec.id));
        nativeStarts.set(rec.id, attempt);
    }
    return attempt;
}

/**
 * Start (if nothing is running) and give it a short moment. A file that only needs its
 * checking - the usual case once a recording has been prepared before - is done inside the
 * grace period, so the caller can answer "ready" instead of sending a client round again.
 */
async function startNativePlaybackAndWait(rec: RecordingRow, graceMs = nativeTools.startGraceMs ?? NATIVE_START_GRACE_MS): Promise<NativeState> {
    const attempt = startNativePlayback(rec);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([attempt, new Promise(resolve => { timer = setTimeout(resolve, graceMs); })]);
    clearTimeout(timer);
    return pollNativePlayback(rec);
}

async function remuxForNativePlayback(rec: RecordingRow, input: string, output: string): Promise<string> {
    // Written under a temporary name and renamed into place, so the final name
    // only ever refers to a finished file. Anything already at the temporary
    // name is debris from a remux that was killed; no other remux of this
    // recording can be running (see nativeRemuxes). 0273: the temporary name is
    // its own (recordingOwners.partialFor, journalled); the old fixed one is cleared.
    const io = ioFor(output);
    if (owners.removalPending(output)) throw owners.stillRemoving(output); // before any work: tried again later
    try { await io.unlink(`${output}.partial`); } catch (e) { if (unresponsive(e)) throw e; /* none */ }
    const partial = owners.partialFor(output);

    const codecs = await nativeTools.codecs(input);
    // #514: no stereo track here. This file is served before preparation has checked it, and one that failed its check would
    // be made again without the track at the same address, under a player reading it by byte ranges.
    const args = buildNativeRemuxArgs(input, partial, codecs);

    console.log(`[Recordings] Remuxing #${rec.id} for native playback -> ${output}`);
    // R5-D1, 0264: a writer of the recording - a deletion stops it and waits; one deleted while it ran
    // (ffmpeg may open its output only after the deletion) removes what it made before it ends.
    // Codex review of 0568: the publication too (owners.publishByRename), so a deletion waits for the rename.
    const outcome = await owners.write(rec.id, async (signal, made, until) => {
        made(partial);
        const r = await nativeTools.ffmpeg(args, { watchFile: partial, signal, sizeOf: io.sizeOf });
        if (!owners.owned(rec.id)) {
            try { await io.unlink(partial); } catch (e) { /* never made, or stays journalled */ }
            return { deleted: true };
        }
        if (r.code !== 0 || !(await io.exists(partial))) {
            try { await io.unlink(partial); } catch (e) { /* nothing to clean */ }
            return { failed: r };
        }
        // A rename the share does not answer rejects; the partial and the name stay journalled for the next attempt.
        const mine: boolean = await owners.publishByRename(rec.id, partial, output, io, until, 'native MP4', () => verifiedNativeFiles.add(output));
        return mine ? {} : { deleted: true };
    });
    // Nothing is published, for every caller sharing this remux.
    if (outcome.deleted || !owners.owned(rec.id)) throw new Error(owners.DELETED);
    if (outcome.failed) {
        const result = outcome.failed;
        console.error(`[Recordings] Native remux of #${rec.id} failed:\n  ${result.tail.join('\n  ')}`);
        throw new Error(result.tail.slice(-3).join(' | ') || `ffmpeg exited with code ${result.code}`);
    }
    console.log(`[Recordings] #${rec.id} ready for native playback`);
    return output;
}

// ---------------------------------------------------------------------------
// Preparation ahead of the first Play (0192, audit R06)
//
// The remux above used to wait for someone to press Play, so the first viewing of
// a fresh recording paid for converting the whole file (a minute or more over
// SMB). Every finished recording is now queued for it as soon as it completes, and
// the library recorded before this version is worked through behind it.
//
// Once the MP4 is checked against the original (same length, a video track, an
// audio track if the original had one) it becomes the recording: renamed to
// "<name>.mp4" beside the capture, the row pointed at it, and the capture (.ts since 0203,
// .mkv before) deleted. The capture itself is what survives being cut off -
// and an original whose length cannot be read (an interrupted capture has no
// duration in its header) is kept rather than deleted on an unverifiable check.
//
// One at a time. A running recording outranks it: while one is capturing, only
// recordings finished in the last day are prepared (they are the ones about to be
// watched), and the backlog waits. Play still prepares on demand at once, sharing
// the same remux (nativeRemuxes) if the queue already started it.
//
// ---------------------------------------------------------------------------

const NATIVE_MAX_ATTEMPTS = 3;
// 0203: preparations made before this (copied audio, no decode check) are redone where the .mkv is still there.
const NATIVE_VERSION = 2;
const NATIVE_FRESH_MS = 24 * 60 * 60 * 1000;
let preparingNative = false;

// Test seam only: a test whose fake ffmpeg counts every start turns the queue off.
let prepareQueueOn = true;
function _setPrepareQueue(on: boolean): void { prepareQueueOn = on !== false; }

/** Where a recording's MP4 lives once it has replaced the .mkv: "<name>.mp4" beside it. */
function preparedTargetPath(originalPath: string): string {
    const dir = path.dirname(originalPath);
    const base = path.basename(originalPath, path.extname(originalPath));
    return path.join(dir, `${base}.mp4`);
}

/**
 * Does `prepared` stand in for `original`? Same length (within 5%), a video track,
 * and audio if the original has audio. { ok, keepOriginal, reason }: keepOriginal
 * means it plays but could not be checked against the original, so the original
 * stays.
 */
async function checkPrepared(original: string, prepared: string, { signal = null }: Signal = {}): Promise<PreparedCheck> {
    // 0265: `signal` (a writer's: the recording is being deleted) stops every probe and the decode check.
    const opts = { signal };
    const [srcDuration, outDuration, srcCodecs, outCodecs] = await Promise.all([
        nativeTools.duration(original, opts), nativeTools.duration(prepared, opts),
        nativeTools.codecs(original, opts), nativeTools.codecs(prepared, opts)
    ]);
    if (!(outDuration! > 0)) return { ok: false, reason: 'the prepared file has no readable length' };
    if (!outCodecs.video) return { ok: false, reason: 'the prepared file has no video' };
    if (srcCodecs.audio && !outCodecs.audio) return { ok: false, reason: 'the prepared file lost the audio' };
    if (!(srcDuration! > 0)) return { ok: true, keepOriginal: true, reason: "the original's length could not be read" };
    if (outDuration! < srcDuration! * 0.95) {
        return { ok: false, reason: `the prepared file is short (${Math.round(outDuration!)}s of ${Math.round(srcDuration!)}s)` };
    }
    // 0203: and it must actually DECODE as well as the original. Length and track checks
    // passed recording #5 (4 Oct) whose copied HE-AAC audio failed from ~3 minutes on, and
    // its .mkv was deleted. Relative, because broadcast audio has the odd glitch of its own.
    if (outCodecs.audio) {
        const [srcErrors, outErrors] = await Promise.all([nativeTools.audioErrors(original, opts), nativeTools.audioErrors(prepared, opts)]);
        if (outErrors === null || srcErrors === null) {
            return { ok: true, keepOriginal: true, reason: 'the audio could not be decode-checked' };
        }
        if (outErrors > srcErrors + 5) {
            return { ok: false, reason: `the prepared file's audio does not decode (${outErrors} errors, the original ${srcErrors})` };
        }
    }
    return { ok: true, keepOriginal: false };
}

/**
 * Make `prepared` the recording: rename it to "<name>.mp4", point the row at it,
 * then delete the original. The row moves before the original goes, so a crash in
 * between leaves a spare .mkv, never a row pointing at nothing; a restart finds
 * "<name>.mp4" already there and finishes the job.
 */
async function adoptPrepared(rec: RecordingRow, prepared: string): Promise<void> {
    const original = rec.file_path;
    const io = ioFor(original);
    let target = preparedTargetPath(original);
    // A call the share does not answer rejects (SHARE_UNRESPONSIVE) before the row moves or the original goes: whether the
    // rename landed is then unknown, and the next pass takes back "<name>.mp4" (journalled) or finds the .native.mp4 still.
    // Codex review of 0568: a writer of the recording, so a deletion waits for the rename (owners.publishByRename), and the
    // row moves only while it is still owned, with nothing awaited between that check and the move.
    await owners.write(rec.id, async (signal, made, until) => {
        if (!owners.owned(rec.id)) return; // R5-D1: deleted meanwhile
        const move = (size: number): void => {
            getDb().prepare('UPDATE recordings SET file_path = ?, file_size_bytes = ? WHERE id = ?').run(target, size || null, rec.id);
            recordingsDb.setNativeStatus(rec.id, 'ready');
            recordingsDb.setNativeVersion(rec.id, NATIVE_VERSION);
            verifiedNativeFiles.add(target);
        };
        if (prepared !== target && await io.exists(target)) {
            // Not ours (a stray file of the same name): leave it, keep the .native.mp4 name.
            target = prepared;
        }
        // The prepared file's size (a rename keeps it): read before, so nothing is awaited between the last owned() and the
        // move. Not there: the row and the original stay as they are.
        const there = await io.stat(prepared);
        if (!there) throw new Error('the prepared file is not there');
        if (prepared === target) {
            if (!owners.owned(rec.id)) return;
            move(there.size);
            owners.committed(target); // a late rename's name, if it was one: the recording's file now
        } else {
            let mine: boolean;
            try {
                mine = await owners.publishByRename(rec.id, prepared, target, io, until, 'MP4', () => {
                    verifiedNativeFiles.delete(prepared);
                    move(there.size);
                });
            } catch (err) {
                verifiedNativeFiles.delete(prepared); // the rename may have landed: that name is no longer known to be there
                throw err;
            }
            if (!mine) { verifiedNativeFiles.delete(prepared); return; } // deleted meanwhile: withdrawn
        }
        // The original goes inside the writer too: a deletion waits for it.
        try {
            await io.unlink(original);
            console.log(`[Recordings] #${rec.id} is now ${path.basename(target)}; the .mkv it was made from is deleted`);
        } catch (err) {
            console.warn(`[Recordings] #${rec.id} is now ${path.basename(target)}, but ${path.basename(original)} could not be deleted: ${(err as Error).message}`);
        }
        verifiedNativeFiles.delete(original);
    });
}

/** One recording through preparation. Never throws: the outcome is in its row. */
async function prepareRecording(rec: RecordingRow): Promise<void> {
    const original = rec.file_path;
    let missing: boolean;
    try {
        missing = !original || !(await ioFor(original).exists(original));
    } catch (err) {
        // The share does not answer: not "missing" (that is final); tried again, without counting an attempt.
        console.error(`[Recordings] Could not prepare #${rec.id}: ${(err as Error).message}`);
        recordingsDb.setNativeStatus(rec.id, 'pending', { error: (err as Error).message });
        return;
    }
    if (missing) {
        // Possibly a crash after the rename and the row update but before the delete.
        recordingsDb.setNativeStatus(rec.id, 'failed', { error: 'Recording file is missing' });
        return;
    }
    // Already playable as it is (compressed, or recorded before as MP4): nothing to make.
    if (path.extname(original).toLowerCase() === '.mp4') {
        recordingsDb.setNativeStatus(rec.id, 'ready');
        recordingsDb.setNativeVersion(rec.id, NATIVE_VERSION);
        return;
    }

    recordingsDb.setNativeStatus(rec.id, 'preparing', { attempt: true });
    const io = ioFor(original);
    try {
        // A restart between the rename and the row update leaves "<name>.mp4" made
        // already; anything else at that name is checked like any other result.
        const leftover = preparedTargetPath(original);
        let prepared = await io.exists(leftover) && await nativeFileIsComplete(leftover) ? leftover : null;
        if (!prepared) {
            const free = await freeSpaceGBOn(path.dirname(original));
            const originalStat = await io.stat(original);
            const needGB = (originalStat ? originalStat.size : 0) / (1024 ** 3) * 1.05;
            if (free !== null && free < needGB + 1) {
                throw new Error(`Not enough free space to prepare it (${free.toFixed(1)} GB free, ${needGB.toFixed(1)} GB needed)`);
            }
            prepared = await ensureNativePlayback(rec);
        }
        if (!owners.owned(rec.id)) return; // R5-D1: deleted meanwhile (the deletion removed its files)
        // The removed compression left a playable MP4 beside it ("keep original"): it is served from there and both stay.
        if (prepared !== nativePlaybackTargetPath(original) && prepared !== leftover) {
            recordingsDb.setNativeStatus(rec.id, 'ready');
            recordingsDb.setNativeVersion(rec.id, NATIVE_VERSION);
            return;
        }

        const check = await checkPrepared(original, prepared);
        if (!owners.owned(rec.id)) {
            // R5-D1: deleted while it was checked: not adopted, and a remux made since goes too.
            if (prepared === nativePlaybackTargetPath(original) && await io.exists(prepared)) await owners.withdrawBounded(prepared, rec.id, 'MP4', io);
            verifiedNativeFiles.delete(prepared);
            return;
        }
        if (!check.ok) {
            // Not served as if it were the recording: a later Play remuxes afresh.
            try { await io.unlink(prepared); } catch (e) { /* already gone, or the share does not answer: left for a later pass */ }
            verifiedNativeFiles.delete(prepared);
            throw new Error(`Prepared file failed its check: ${check.reason}`);
        }
        if (check.keepOriginal) {
            console.warn(`[Recordings] #${rec.id} is ready, but its original is kept: ${check.reason}`);
            recordingsDb.setNativeStatus(rec.id, 'ready', { error: `Original kept: ${check.reason}` });
            recordingsDb.setNativeVersion(rec.id, NATIVE_VERSION);
            return;
        }
        await adoptPrepared(recordingsDb.getById(rec.id) || rec, prepared);
    } catch (err) {
        if (!owners.owned(rec.id)) return; // R5-D1: deleted meanwhile; nothing to record
        if (unresponsive(err)) {
            // The share did not answer (or a late call of an earlier attempt may still land): never a failure, and no
            // attempt used. Tried again on a later tick of the queue (one recording per tick, each call bounded).
            getDb().prepare('UPDATE recordings SET native_attempts = MAX(COALESCE(native_attempts, 0) - 1, 0) WHERE id = ?').run(rec.id);
            console.error(`[Recordings] Could not prepare #${rec.id}: ${(err as Error).message}; tried again later`);
            recordingsDb.setNativeStatus(rec.id, 'pending', { error: (err as Error).message });
            return;
        }
        const attempts = (recordingsDb.getById(rec.id)?.native_attempts) || 0;
        const giveUp = attempts >= NATIVE_MAX_ATTEMPTS || (err as Error).message === 'Recording file is missing';
        console.error(`[Recordings] Could not prepare #${rec.id} (attempt ${attempts}): ${(err as Error).message}`);
        recordingsDb.setNativeStatus(rec.id, giveUp ? 'failed' : 'pending', { error: (err as Error).message });
    }
}

/** The next waiting recording, if any may be prepared now; see the section comment. */
async function processNativeQueue(now = Date.now()): Promise<void> {
    if (preparingNative || !prepareQueueOn) return;
    await owners.whenSwept(); // 0279: never beside the start-up sweep
    if (preparingNative || !prepareQueueOn) return; // another call started meanwhile
    const pending = recordingsDb.findPendingNative()
        // Never touch files another job is reading; it is picked up afterwards.
        .filter(r => r.id !== jobs.detecting)
        // Capture first: with a recording running only fresh ones go ahead.
        .filter(r => jobs.capturing() === 0 || (r.ended_at && now - r.ended_at < NATIVE_FRESH_MS));
    if (pending.length === 0) return;

    preparingNative = true;
    jobs.preparing = pending[0]!.id;
    try {
        await prepareRecording(pending[0]!);
    } finally {
        preparingNative = false;
        jobs.preparing = null;
    }
}

/** R16: the preparation queue for the Status page: counts by state and the recording being prepared now. */
function nativeQueueStatus() {
    const summary = recordingsDb.nativeQueueSummary();
    let current: { id: number; title: string | null } | null = null;
    if (jobs.preparing !== null) {
        const rec = recordingsDb.getById(jobs.preparing);
        current = { id: jobs.preparing, title: rec?.title || null };
    }
    return { ...summary, current, enabled: prepareQueueOn };
}

export const isPrepareQueueOn = () => prepareQueueOn;
export {
    tools, limits, setToolPaths, getFreeSpaceGB, ioFor, compressionTargetPath, nativePlaybackTargetPath, preparedTargetPath, probeCodecs,
    probeDuration, buildNativeRemuxArgs, soundRepair, makeMp4, runFfmpegCollectingTail, nativeTools, verifiedNativeFiles, ensureNativePlayback,
    pollNativePlayback, startNativePlayback, startNativePlaybackAndWait, prepareRecording, processNativeQueue, nativeQueueStatus,
    isDolby, fileSound, playableSound, checkPrepared, NATIVE_VERSION, _setPrepareQueue
};
