/**
 * Transcode Session Service
 * 
 * Manages HLS transcoding sessions with segment caching for VOD seeking.
 * Each session transcodes a source URL to HLS segments on disk.
 * 
 * Key features:
 * - Session-based transcoding with unique IDs
 * - HLS segment output for seeking support
 * - Segment caching for fast access
 * - Automatic cleanup of stale sessions
 */

import { isStreamUrl, NOT_A_STREAM_URL } from './streamUrl.mts';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { stripUrls } from '../redact.mts';
import { providerLabel } from '../providerLabel.mts';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import { createStallWatchdog, STALL_TIMEOUT_MS, STARTUP_GRACE_MS } from './stallWatchdog.mts';
import { ffmpegArgs, paceArgs, readrateBurstSec, SEGMENT_DURATION, DTS_DELTA_THRESHOLD_SEC, HLS_LIST_SIZE, HLS_DELETE_THRESHOLD, ANALYZE_US } from './ffmpegArgs.mts';
import { spawn } from './childSpawn.mts';
import { classifyInputFailure, localDiskFull, providerFailureIn } from './ffmpegFailure.mts';
import { buildMasterPlaylist } from './masterPlaylist.mts';
import type { ChildProcess } from 'node:child_process';
import type { ActiveStream } from './streamCoordinator.mts';
import type { EndReason, IngestSource, Subscription } from './ingest.mts';
import type { VideoRange } from './streamProbe.mts';

/** How a session is run: the ffmpeg command, and what the coordinator, the relay and the routes read of it. */
export interface SessionOptions {
    ffmpegPath?: string | undefined; userAgent?: string | null | undefined; seekOffset?: number; hwEncoder?: string | undefined; segmentType?: string;
    videoMode?: string; audioMode?: string; live?: boolean; paceInput?: boolean;
    vaapiCpuScale?: boolean | undefined; vaapiHwDecode?: boolean | undefined;
    // The source, as the probe read it.
    dtsUneven?: boolean | null; videoRange?: VideoRange | 'SDR'; width?: number; height?: number; fps?: number | string | null; placeholderShape?: boolean;
    videoCodec?: string | undefined; audioCodec?: string | undefined; audioChannels?: number | undefined; audioProfile?: string | null | undefined;
    isHeAac?: boolean | undefined; aacLabelBlocked?: boolean; heaacCopy?: boolean; analysisWindow?: string;
    // Whose it is, and which connection it holds.
    owner?: string | null | undefined; providerId?: number | null | undefined; channelName?: any; standby?: boolean; warm?: boolean;
    relay?: string; relayTimeline?: boolean; ingestSource?: IngestSource | null; startDeadlineAt?: number | null; refusedRetryDelaysMs?: number[];
    // The clocks (tests set them).
    stallMs?: number; startupMs?: number; watchdogIntervalMs?: number; pictureCheckMs?: number;
}

interface Timings { created: number; spawned?: number; firstOutput?: number; playlistReady?: number; endedEarly?: number }
/** The shared ingest's reconnect, as its readers are told. */
export interface ReconnectInfo { forLag: boolean; gapSec: number }
type Status = 'pending' | 'starting' | 'running' | 'stopped' | 'error';

// Session storage
const sessions = new Map<string, TranscodeSession>();

// Cache directory for transcoded segments
const CACHE_DIR = appRoot.transcodeCacheDir();

// Session settings
const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes idle timeout (seekable/VOD sessions)
// A live session nobody is fetching from is an ffmpeg process pulling the
// provider's stream for no one, so it goes much sooner. Deliberately not the
// blueprint's original ~2 minutes: the coordinator already reclaims a stream
// idle for 60 s the moment anyone needs the slot, so this is housekeeping for
// the case where nobody does - and a TV left paused through a phone call is not
// abandoned. Beyond ~6 minutes the 90-segment playlist window has rolled past
// the pause point anyway, so a longer wait buys nothing.
const LIVE_SESSION_TIMEOUT_MS = (() => {
    const sec = Number.parseInt(process.env.PIGTV_LIVE_IDLE_TIMEOUT_SEC!, 10);
    return (Number.isFinite(sec) && sec > 0 ? sec : 5 * 60) * 1000;
})();
// #37 (Mark, 30 Oct; D-decisions): a paused live play keeps its provider connection this long (its player says so);
// the sweep leaves it, another viewer is asked rather than given it, and a recording that needs it still takes it.
const PAUSE_MAX_MS = 30 * 60 * 1000;

// 0191: a live session whose timestamps go into a loop after ffmpeg reconnects in
// place. -reconnect reopens the provider's stream mid-play, and the new response
// starts a few seconds back (the provider resends its buffer). Usually ffmpeg
// rebases once and carries on (the 7 channels' ~38 s cut, blueprint §2). On Fox
// Footy (3 Oct, Strong8K) it did not: every audio packet after the reconnect was
// "timestamp discontinuity ... -140478" (~47 a second), each correction moved the
// one per-input offset and dragged the video with it, the output timeline drifted
// 227 s in two minutes (the picture jumping back and forth), and the play ended in
// 404s. A raw capture of the same feed has no jumps, and the server's arguments
// bench clean on it, so the loop comes from the reconnect, not the feed or the flags.
// So: within TS_LOOP_AFTER_RECONNECT_MS of a reconnect, TS_LOOP_LINES timestamp
// warnings inside TS_LOOP_WINDOW_MS end the session as lost (how 'timestamps').
// The relay (relayEnabled) then starts a fresh ffmpeg behind an EXT-X-DISCONTINUITY;
// without it the player re-resolves - either way a clean timeline, seconds instead
// of minutes of drift. A single rebase logs a handful of lines and is left alone.
const TS_LOOP_WINDOW_MS = 10000;
const TS_LOOP_LINES = 25;
const TS_LOOP_AFTER_RECONNECT_MS = 120000;
const RECONNECT_LINE = /Will reconnect at/;
const TIMESTAMP_WARNING = /timestamp discontinuity|Non-monotonic DTS|Packet duration: -?\d+ \/ dts: -?\d+ is out of range/;

// 0191: a picture with almost no data in it. 7mate Melbourne (3 Oct, Strong8K) played
// a black 1080p picture for its whole capture at 193 kbps, audio included; a real
// HD channel is several Mbps. Once a live session has BLANK_CHECK_SEC of segments,
// a rate under the threshold (kbps, audio included) marks it blank: logged, the
// channel quarantined on that provider (the next play tries another first) and its
// health row marked. Playback itself is left alone. A still slate is caught too,
// which is the point: neither is the channel.
const BLANK_CHECK_SEC = 20;
// #332: the threshold is shared with the shared ingest's placeholder rule (feedPlaceholder.mts).
import { blankKbps, hasPlaceholderShape } from './feedPlaceholder.mts';
import appRoot from '../appRoot.mts';
import * as ingest from './ingest.mts';
import { parseMediaPlaylist } from './hlsPlaylist.mts';
// Codex (#348): the longest a teardown waits for a cancelled shared-ingest wait to end (it ends at once).
const SUBSCRIBE_CANCEL_WAIT_MS = 5000;

// How long a running session's directory may go without any file being
// written before ffmpeg is treated as stalled (see stallWatchdog.mts). Segments
// are only closed - and, for fMP4, only flushed - at keyframe boundaries, so
// keep a floor of five segment durations even if the shared timeout is tuned
// down via PIGTV_STALL_TIMEOUT_MS.
const HLS_STALL_MS = Math.max(STALL_TIMEOUT_MS, SEGMENT_DURATION * 5 * 1000);
const CLEANUP_INTERVAL_MS = 60 * 1000; // Sweep every minute (a walk over an in-memory Map)

// The provider allows one connection, and the resolve probe has only just closed
// its own when ffmpeg opens the stream. Mark's log (build 0109, 7 Flix Sydney):
// ffmpeg was refused with an HTTP 4XX in its first second, straight after the
// probe, and the channel played on the next attempt. So a refusal that early is
// retried, after a pause long enough for the provider to let go.
// 0143: twice, 1.5 s then 3 s. Mark's log (0140): a channel played 120 s, the
// player failed and re-resolved, and the provider refused the new connection
// even after the 1.5 s retry - most likely still counting the old one.
const REFUSED_RETRY_WINDOW_MS = 3000;
const REFUSED_RETRY_DELAYS_MS = [1500, 3000];

/**
 * Generate a unique session ID
 */
function generateSessionId(): string {
    return crypto.randomBytes(8).toString('hex');
}

/**
 * Ensure cache directory exists
 */
async function ensureCacheDir(): Promise<void> {
    try {
        await fs.mkdir(CACHE_DIR, { recursive: true });
    } catch (err: any) {
        if (err.code !== 'EEXIST') throw err;
    }
}

/**
 * TranscodeSession class
 * Manages a single transcoding session from source URL to HLS segments
 */
class TranscodeSession extends EventEmitter {
    declare id: string;
    declare url: string;
    declare dir: string;
    declare playlistPath: string;
    declare process: ChildProcess | null;
    declare segments: Map<number, { ready: boolean; path: string }>;
    declare status: Status;
    declare error: string | null;
    declare startTime: number;
    declare lastAccess: number;
    declare timings: Timings;
    declare stderrTail: string[];
    /** With the constructor's defaults filled in. */
    declare options: SessionOptions;
    declare feed: Subscription | null;
    declare ingestKey: string | null;
    declare feedLost: EndReason | null;
    /** #38: it was lost because the transcode folder was full. */
    declare diskFull?: boolean;
    /** Never set either: the Status page asks for it, and falls back to warm, standby or viewer. */
    declare purpose?: string;
    declare plannedRestart?: ReconnectInfo;
    declare stopRequested?: boolean;
    declare pausedUntil: number;
    declare retainDir?: boolean;
    declare outputSeen?: { at: number; media: number | null; spent?: Record<number, number> };
    declare blank?: boolean;
    declare analysisWindowFellBack?: boolean;
    /** Set when a start let in only to join a shared feed found it gone (ingestJoinGone): the resolve gives it up, and asks again. */
    declare joinGone?: Error;
    declare retryAllowanceMs?: number;
    declare _subscribeAbort?: AbortController | null;
    declare _pendingSubscribe?: Promise<void>;
    declare _usedVaapiDecode?: boolean;
    declare _triedSwDecode?: boolean;
    declare _refusedRetries?: number;
    declare _lostNoted?: boolean;
    declare _stopPromise?: Promise<void>;
    declare _cleanedUp?: boolean;
    declare _cleanupPromise?: Promise<void>;
    declare _watchdog?: ReturnType<typeof createStallWatchdog> | null;
    declare _pictureTimer?: NodeJS.Timeout | null;
    declare _reconnectAt?: number;
    declare _tsWarnings?: number[];
    declare _tsLoopHandled?: boolean;

    constructor(url: string, options: SessionOptions = {}) {
        super();
        this.id = generateSessionId();
        this.url = url;
        this.dir = path.join(CACHE_DIR, this.id);
        this.playlistPath = path.join(this.dir, 'stream.m3u8');
        this.process = null;
        this.segments = new Map(); // segment index -> { ready: boolean, path: string }
        this.status = 'pending'; // pending | starting | running | stopped | error
        this.error = null;
        this.startTime = Date.now();
        this.lastAccess = Date.now();

        // Diagnostics for a timed-out waitForPlaylist(): which stage was
        // slow is otherwise invisible behind one generic "failed to produce
        // a playlist in time" error.
        this.timings = { created: Date.now() };
        this.stderrTail = [];

        this.options = {
            ffmpegPath: options.ffmpegPath || 'ffmpeg',
            userAgent: options.userAgent || 'Mozilla/5.0',
            seekOffset: options.seekOffset || 0,
            hwEncoder: options.hwEncoder || 'software',
            // 'mpegts' (universal, but cannot carry HEVC for hls.js) or
            // 'fmp4' (lets HEVC be stream-copied instead of re-encoded)
            segmentType: options.segmentType === 'fmp4' ? 'fmp4' : 'mpegts',
            // Decode on the GPU where possible. Independent of vaapiCpuScale,
            // which only concerns the scaling/upload stage.
            vaapiHwDecode: options.vaapiHwDecode !== false,
            ...options
        };
    }

    /**
     * Start the transcoding process
     */
    async start(): Promise<void> {
        if (this.status === 'running' || this.status === 'starting') {
            return;
        }
        // PB1 (0230): a session stopped or cleaned up (a newer play, a DELETE, a takeover,
        // shutdown) never starts again - not from a caller, a retry, or a late await below.
        if (this.ended()) throw stoppedError();

        // Backstop behind the routes' own check (see streamUrl.mts): never hand
        // ffmpeg a local file, concat: list or pipe as its input.
        if (!isStreamUrl(this.url)) {
            this.status = 'error';
            this.error = NOT_A_STREAM_URL;
            throw new Error(NOT_A_STREAM_URL);
        }

        this.status = 'starting';
        console.log(`[TranscodeSession ${this.id}] Starting session for ${this.options.channelName ? `"${this.options.channelName}" on ` : ''}${providerLabel(this.options.providerId)}`);

        // Create session directory
        try {
            await fs.mkdir(this.dir, { recursive: true });
        } catch (err: any) {
            if (this.ended()) throw stoppedError();
            this.status = 'error';
            this.error = err.message;
            throw err;
        }
        if (this.ended()) return this.abandonStart(null);

        // Wave 5 (phase 5b, `ingestSource`): read the shared ingest of this stream. A start (and the
        // software-decode retry) takes a fresh subscription; a refused one is today's direct read.
        this.feed = null;
        this.ingestKey = null;
        if (this.options.ingestSource) {
            const src = this.options.ingestSource;
            let feed: Subscription | null = null;
            // Codex (#348): a teardown while this waits cancels the wait (and closes a connecting ingest nobody else
            // needs) and awaits it, before the session leaves the registry.
            const abort = new AbortController();
            this._subscribeAbort = abort;
            let settled!: () => void;
            this._pendingSubscribe = new Promise<void>((resolve) => { settled = resolve; });
            try {
                feed = await ingest.subscribe({ ...src, purpose: this.options.standby ? 'standby' : this.options.warm ? 'warm' : 'viewer', owner: this.options.owner || null,
                    height: this.options.height || null, signal: abort.signal,
                    // Codex (#348): a resolve's start (a cached analysis or a profile: no probe went first) waits on the
                    // ingest no longer than the resolve's deadline; a later restart is not bound by it.
                    deadlineAt: this.timings.playlistReady ? null : (this.options.startDeadlineAt || null),
                    // #371: a renewal's first start joins its pin's feed or nothing; a later restart is an ordinary one.
                    joinOnly: this.timings.playlistReady ? null : (src.joinOnly ?? null) });
            } catch (err: any) {
                // Past the resolve's deadline: a failed start (the resolve removes the session), never a direct read.
                if (err.resolveDeadline && !this.ended()) {
                    this.status = 'error';
                    this.error = 'the provider did not answer by the resolve\'s deadline';
                    throw err;
                }
                // PB1: stopped meanwhile, or the ingest was closed under us (released, shutdown): a
                // cancellation, never a reason to open a connection of our own.
                if (this.ended() || err.ingestCancelled) return this.abandonStart(null);
                // #371: a renewal's feed went: a failed start (the resolve removes the session), never a direct read.
                // Nor when that feed was refused: it was let in to join it, with no connection of its own.
                if (err.ingestJoinGone || (src.joinOnly != null && !this.timings.playlistReady)) {
                    this.status = 'error';
                    this.error = 'the feed it was to join has gone';
                    this.joinGone = err.ingestJoinGone ? err as Error
                        : Object.assign(new Error('Shared ingest not used: the feed to join was refused'), { ingestJoinGone: true, providerReason: false });
                    throw this.joinGone;
                }
                console.warn(`[TranscodeSession ${this.id}] Shared ingest not used: ${stripUrls(err.message, [this.url])}`);
                this.options.ingestSource = null;
            } finally {
                if (this._subscribeAbort === abort) this._subscribeAbort = null;
                settled();
            }
            // PB1: the subscription arrived after a stop or cleanup: give it straight back.
            if (this.ended()) return this.abandonStart(feed);
            if (feed) {
                this.feed = feed;
                this.ingestKey = ingest.keyOf(src.pool, src.url);
                this.feedLost = null;
                this.feed.on('ingest-end', (why: EndReason) => {
                    this.feedLost = why;
                    // #332: the provider's placeholder ended the feed (the resolve forgets a profile probed from it).
                    if (why && why.reason === 'placeholder') {
                        try { this.emit('placeholder', why); } catch (err: any) { console.warn(`[TranscodeSession ${this.id}] A placeholder listener failed:`, err.message); }
                    }
                });
                this.feed.on('reconnected', (info: ReconnectInfo) => this.handleIngestReconnect(info));
            }
        }

        // Build FFmpeg arguments for HLS output
        const args = this.buildFFmpegArgs();

        // #315: the input address is the provider's: its host and port are left out of the log, as every logged ffmpeg line.
        console.log(`[TranscodeSession ${this.id}] Command: ${this.options.ffmpegPath} ${stripUrls(args.join(' '), [this.url])}`);

        try {
            this.process = spawn(this.options.ffmpegPath!, args, {
                cwd: this.dir,
                windowsHide: true
            });

            // #587: never emitted on as the session's own 'error': nothing listens, and an EventEmitter then throws, which
            // ended the server.
            this.process.on('error', (err) => this.launchFailed(err));

            this.status = 'running';
            this.timings.spawned = Date.now();
            this.startWatchdog();
            if (this.feed) {
                this.process.stdin!.on('error', () => { /* ffmpeg exited first */ });
                this.feed.pipe(this.process.stdin!); // closes stdin once the feed has ended and drained
            }

            // Handle stdout (should be empty for file output)
            this.process.stdout!.on('data', (data) => {
                console.log(`[TranscodeSession ${this.id}] stdout: ${data}`);
            });

            // Handle stderr (FFmpeg progress/errors)
            let stderrBuffer = '';
            this.process.stderr!.on('data', (data) => {
                if (!this.timings.firstOutput) this.timings.firstOutput = Date.now();
                stderrBuffer += data.toString();
                // Log periodically to avoid spam
                const lines = stderrBuffer.split('\n');
                if (lines.length > 1) {
                    lines.slice(0, -1).forEach(line => {
                        if (line.trim()) {
                            console.log(`[FFmpeg ${this.id}] ${stripUrls(line, [this.url])}`);
                            this.stderrTail.push(line.trim());
                            if (this.stderrTail.length > 20) this.stderrTail.shift();
                            this.noteStderrLine(line);
                        }
                    });
                    stderrBuffer = lines[lines.length - 1]!;
                }
            });
            // ffmpeg's last words (the reason it could not open the input) may
            // arrive without a trailing newline; keep them for failureReason().
            this.process.stderr!.on('end', () => {
                if (stderrBuffer.trim()) {
                    console.log(`[FFmpeg ${this.id}] ${stripUrls(stderrBuffer, [this.url])}`);
                    this.stderrTail.push(stderrBuffer.trim());
                    if (this.stderrTail.length > 20) this.stderrTail.shift();
                }
                stderrBuffer = '';
            });

            // Handle process exit. Every way ffmpeg can end must leave an honest
            // status: a session still marked 'running' with no ffmpeg behind it
            // (what an unrequested exit 255 used to leave) looks like a stream in
            // use to anything that reads the status.
            const proc = this.process;
            proc.on('exit', (code, signal) => {
                // A failed start is judged on what ffmpeg said last (see
                // failureReason and the refused-connection retry below), and
                // 'exit' can fire before its stderr has been read to the end.
                // Wait for that, briefly; a clean or requested exit does not.
                const stderr = proc.stderr;
                if (code !== 0 && this.status !== 'stopped' && stderr && !stderr.readableEnded) {
                    let decided = false;
                    const decide = () => {
                        if (decided) return;
                        decided = true;
                        clearTimeout(cap);
                        this.handleExit(code, signal);
                    };
                    const cap = setTimeout(decide, 250);
                    stderr.once('end', decide);
                    stderr.once('close', decide);
                    return;
                }
                this.handleExit(code, signal);
            });

        } catch (err: any) {
            this.launchFailed(err);
        }
    }

    /**
     * #587: ffmpeg could not be launched (or not be signalled). However that was reported, the feed is let go at once and
     * the start's wait for the first segment sees the status, fails this one play and removes the session.
     */
    launchFailed(err: Error): void {
        console.error(`[TranscodeSession ${this.id}] FFmpeg error: ${stripUrls(err.message, this.url)}`);
        this.stopWatchdog();
        this.leaveFeed();
        this.status = 'error';
        this.error = err.message;
    }

    leaveFeed(): void {
        this.feed?.leave();
        this.feed = null;
    }

    /** FR-22: only relay viewer legs opt in. Stop before any new-connection bytes arrive.
     * This is a planned boundary, never `lost`; recordings, warm/standby and bare sessions carry on.
     * A replacement can reconnect while resolve is waiting for its first segment: latch the reason
     * then too, so the relay can discard that attempt and wait for the same ingest to settle again.
     */
    handleIngestReconnect(info: ReconnectInfo): void {
        if (!this.options.relayTimeline || this.options.standby || this.options.warm || this.plannedRestart || this.stopRequested) return;
        this.plannedRestart = info;
        this.feed!.unpipe(this.process!.stdin!);
        if (!this.timings.playlistReady) {
            // A flapping provider must not starve startup forever. Close this input epoch,
            // rather than splice new timestamps into it: EOF lets ffmpeg finish a short,
            // clean segment. The relay may publish it after its bounded settle deadline.
            this.stopWatchdog();
            this.process!.stdin!.end();
            return;
        }
        this.emit('timeline-restart', { ...info, feed: this.feed });
        this.stop();
    }

    /**
     * ffmpeg has exited: record how, and restart it once where that can help.
     */
    handleExit(code: number | null, signal: NodeJS.Signals | null): void {
        this.stopWatchdog();
        this.leaveFeed(); // Wave 5
        // stop() marks the session 'stopped' before it signals ffmpeg, so
        // this tells "we ended it" apart from "it ended".
        const requested = this.status === 'stopped' || !!this.plannedRestart;
        if (code === 0 || (requested && (code === null || code === 255))) {
            // 255 is ffmpeg's own exit after SIGTERM; null is SIGKILL.
            console.log(`[TranscodeSession ${this.id}] FFmpeg completed successfully`);
            this.status = 'stopped';
        } else {
            const how = code === null ? `was killed (${signal || 'signal'})` : `exited with code ${code}`;
            console.error(`[TranscodeSession ${this.id}] FFmpeg ${how}`);
            this.status = 'error';
            this.error = `FFmpeg ${how}`;

            // Hardware decode is the most likely thing to fail on an
            // unusual driver, and it fails immediately rather than
            // part-way through. If a session dies within a few seconds
            // of starting, retry once with decode on the CPU before
            // giving up, so a driver quirk degrades performance
            // instead of breaking playback entirely.
            //
            // Only when that could be the reason: an encode that really
            // did decode on the GPU, and that never produced a playlist.
            // It used to apply to every session - including stream copies,
            // which decode nothing, i.e. every live session - and it clears
            // the session folder, so a client already fetching segments
            // got 404s from a restart that could not help.
            const diedEarly = (Date.now() - this.startTime) < 10000;
            const couldBeHwDecode = this._usedVaapiDecode === true && !this.timings.playlistReady;
            // Nor when the provider plainly refused the stream (an HTTP error, a refused connection, the shared feed lost
            // for its sake): that is the start's answer, for the retry below or the next provider. Only that: a driver's own
            // failure says "Input/output error" too, which providerFailureIn takes for the network's.
            const providerRefused = !!classifyInputFailure(this.stderrTail) || this.feedLost?.providerReason === true;
            if (!requested && diedEarly && couldBeHwDecode && !providerRefused && !this._triedSwDecode) {
                this._triedSwDecode = true;
                this.options.vaapiHwDecode = false;
                // As the retries below: the wait for the first segment moves by the time this attempt used,
                // and what the failed attempt printed is not the retry's.
                this.retryAllowanceMs = (this.retryAllowanceMs || 0) + (this.timings.spawned ? Date.now() - this.timings.spawned : 0);
                console.warn(`[TranscodeSession ${this.id}] Retrying with software decode`);
                this.process = null;
                this.status = 'pending';
                this.stderrTail = [];
                // Without append_list (see the HLS output args), a
                // stale playlist or leftover segments from the
                // failed hardware-decode attempt would confuse the
                // fresh ffmpeg process rather than being silently
                // extended by it. Clearing the directory first is
                // the correct fix, not a reason to bring
                // append_list back.
                this.clearSegments()
                    .catch(err => console.warn(`[TranscodeSession ${this.id}] Could not clear stale segments before retry:`, err.message))
                    .finally(() => {
                        if (this.ended()) return; // stopped while the folder was cleared
                        this.start().catch(err => {
                            console.error(`[TranscodeSession ${this.id}] Software decode retry failed:`, err.message);
                        });
                    });
                return;
            }

            // #240: started with the short analysis window (the channel's profile) and ended before
            // its first segment, for a reason that is not the provider's: once more with the full
            // window, which is what every start had before. The resolve keeps the full window for
            // this channel's profile if that one plays.
            const sinceSpawnMs = this.timings.spawned ? Date.now() - this.timings.spawned : 0;
            if (!requested && this.options.analysisWindow === 'short' && !this.timings.playlistReady
                && !providerFailureIn(this.stderrTail) && !(this.feedLost && this.feedLost.providerReason === true)) {
                this.options.analysisWindow = 'full';
                this.analysisWindowFellBack = true;
                this.retryAllowanceMs = (this.retryAllowanceMs || 0) + sinceSpawnMs;
                console.warn(`[TranscodeSession ${this.id}] Ended before its first segment with the short analysis window; retrying with the full window`);
                this.process = null;
                this.status = 'pending';
                this.stderrTail = [];
                this.clearSegments()
                    .catch(err => console.warn(`[TranscodeSession ${this.id}] Could not clear the folder before retry:`, err.message))
                    .then(() => {
                        if (this.status !== 'pending' || this.ended()) return;
                        return this.start();
                    })
                    .catch(err => {
                        console.error(`[TranscodeSession ${this.id}] Retry with the full analysis window failed:`, err.message);
                    });
                return;
            }

            // The provider refused the connection outright, within
            // ffmpeg's first seconds: most likely it had not yet let go
            // of the resolve probe's connection (it allows one). Clear
            // the folder, wait, and try once more - the same shape as
            // the software-decode retry above. Not for a 404 (the
            // channel is not there; asking again will not change that),
            // not after a playlist exists, and at most twice (0143).
            // 0174: a failover candidate that is not the last gets one retry
            // after 1 s (options.refusedRetryDelaysMs); otherwise the 0143 two.
            const refused = classifyInputFailure(this.stderrTail);
            const sinceSpawn = this.timings.spawned ? Date.now() - this.timings.spawned : Infinity;
            const refusedEarly = sinceSpawn < REFUSED_RETRY_WINDOW_MS;
            const retries = this._refusedRetries || 0;
            const delays = Array.isArray(this.options.refusedRetryDelaysMs) ? this.options.refusedRetryDelaysMs : REFUSED_RETRY_DELAYS_MS;
            if (!requested && refused && refused.retryable && refusedEarly && !this.timings.playlistReady && retries < delays.length) {
                const delay = delays[retries]!;
                this._refusedRetries = retries + 1;
                // waitForPlaylist's deadline moves by the time this attempt
                // used plus the wait, so the last attempt still gets the
                // resolve's full 15 s (worst case +10.5 s in all).
                this.retryAllowanceMs = (this.retryAllowanceMs || 0) + sinceSpawn + delay;
                console.warn(`[TranscodeSession ${this.id}] Provider refused the connection; retry ${retries + 1} of ${delays.length} in ${delay / 1000}s`);
                this.process = null;
                this.status = 'pending';
                // The refusal is in the log already; what the retry says is what counts now.
                this.stderrTail = [];
                this.clearSegments()
                    .catch(err => console.warn(`[TranscodeSession ${this.id}] Could not clear the folder before retry:`, err.message))
                    .then(() => new Promise(resolve => setTimeout(resolve, delay)))
                    .then(() => {
                        // Stopped or removed while we waited: nothing to retry for.
                        if (this.status !== 'pending' || this.ended()) return;
                        return this.start();
                    })
                    .catch(err => {
                        console.error(`[TranscodeSession ${this.id}] Retry after refused connection failed:`, err.message);
                    });
                return;
            }
        }
        this.process = null;
        // 0174: ffmpeg ended by itself after the session had played - the
        // provider may have dropped the channel (see noteLost).
        if (!requested && this.timings.playlistReady) this.noteLost('exit');
        this.emit('exit', code);
    }

    /**
     * 0174 (multi-provider failover): a session that had produced its playlist
     * ended without anyone asking - ffmpeg exited, or the stall watchdog released
     * it. Emits 'lost' { how: 'exit' | 'stall' | 'timestamps', providerReason } once; the resolve
     * route listens (providerRouting.watchSession) and quarantines the channel on
     * that provider, so the player's own re-resolve lands on the next provider.
     * A stall counts as a provider reason; an exit only when ffmpeg's last words
     * say so (providerFailureIn). Observation only: nothing about how the session
     * ends changes.
     */
    noteLost(how: 'exit' | 'stall' | 'timestamps'): void {
        if (this._lostNoted) return;
        this._lostNoted = true;
        // #38: a full local disk also stops the segments (a stall to the watchdog): never the provider's fault.
        const own = this.ownFault();
        if (this.diskFull) console.warn(`[TranscodeSession ${this.id}] Ended: the transcode folder is full (no space left on device)`);
        const providerReason = !own && (how === 'stall' || how === 'timestamps' || !!providerFailureIn(this.stderrTail) || this.feedLost?.providerReason === true);
        try {
            this.emit('lost', { how, providerReason });
        } catch (err: any) {
            console.warn(`[TranscodeSession ${this.id}] A lost-session listener failed:`, err.message);
        }
    }

    /** #586: did it stop for a reason of this server's own: a full disk, or an ffmpeg too slow to read its feed? */
    ownFault(): boolean {
        this.diskFull ||= localDiskFull(this.stderrTail);
        return this.diskFull || this.feedLost?.reason === 'slow-consumer';
    }

    /**
     * Why this session's ffmpeg could not start, in words a viewer can act on,
     * or null when ffmpeg's output says nothing more specific. Never a URL and
     * never ffmpeg's own text: see classifyInputFailure.
     */
    failureReason(): string | null {
        const reason = classifyInputFailure(this.stderrTail);
        return reason ? reason.message : null;
    }

    /** ffmpeg is gone for good without our asking (a retry pending does not count). */
    hasFailed(): boolean {
        return this.status === 'error' || (this.status === 'stopped' && !this.process);
    }

    /**
     * Build FFmpeg arguments for HLS output with optional GPU encoding
     */
    buildFFmpegArgs(): string[] {
        return ffmpegArgs(this);
    }

    /**
     * Stop the transcoding process, and don't resolve until it has actually
     * exited.
     *
     * The previous version fired SIGTERM/SIGKILL and returned immediately,
     * so cleanup() could delete this.dir while ffmpeg was still finishing a
     * write into it — the source of the "file not found" errors that
     * followed a stop in the supplied logs. Returning a promise here means
     * a caller that awaits stop() (cleanup() now does) is guaranteed the
     * process is gone before it does anything that assumes that.
     */
    stop(): Promise<void> {
        if (this._stopPromise) return this._stopPromise;

        // 0180: somebody asked for this (a DELETE, a replacement, a force, shutdown);
        // ffmpeg ending because of it is not the provider's failure.
        this.stopRequested = true;
        this.status = 'stopped';
        this.stopWatchdog();
        this.stopPictureCheck();

        // Also when ffmpeg has already exited and only the exit bookkeeping is
        // pending (see the 'exit' listener in start()): there is nothing to signal,
        // and waiting on an 'exit' that has been and gone would hang for 5 s.
        const proc0 = this.process;
        if (!proc0 || proc0.exitCode !== null || proc0.signalCode !== null) {
            this._stopPromise = Promise.resolve();
            return this._stopPromise;
        }

        const proc = this.process!;
        console.log(`[TranscodeSession ${this.id}] Stopping FFmpeg process`);

        this._stopPromise = new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(killTimer);
                clearTimeout(safetyTimer);
                resolve();
            };

            proc.once('exit', done);
            proc.kill('SIGTERM');

            // Force kill after 2 seconds if still running.
            const killTimer = setTimeout(() => {
                try { proc.kill('SIGKILL'); } catch (e) { /* already gone */ }
            }, 2000);

            // If 'exit' somehow never fires, don't hang the caller forever —
            // stop() should always settle.
            const safetyTimer = setTimeout(done, 5000);
        });

        return this._stopPromise;
    }

    /**
     * Update last access time (prevents cleanup)
     */
    /** #37: paused by its player (until `pausedUntil`), or resumed. */
    setPaused(paused: boolean, now = Date.now()): number {
        this.pausedUntil = paused ? now + PAUSE_MAX_MS : 0;
        if (!paused) this.lastAccess = now;
        return this.pausedUntil;
    }

    touch(): void {
        this.lastAccess = Date.now();
    }

    /**
     * Epoch ms of the newest file ffmpeg has written into the session
     * directory (segments, their .tmp while being written, playlist, init
     * segment), or null if it has written nothing yet.
     *
     * File writes are the honest signal for "ffmpeg is producing media".
     * Its stderr is no use: a dead upstream makes it louder, not quieter,
     * because every reconnect attempt logs. Only ffmpeg writes here.
     */
    /**
     * R7 (FR-8): the newest output - or, on the shared ingest, now, while ffmpeg has been handed less
     * than the stall limit's worth of media since it last wrote anything: a silence its input caused
     * is not its fault, and the ingest judges the feed (how far behind real time). 0283 (Codex review
     * of 0282): measured in media handed over, not time since the last pause, so recurring bursts
     * cannot hide an ffmpeg that reads and writes nothing. Before any output nothing is excused.
     */
    async lastActivityAt(): Promise<number | null> {
        const out = await this.latestOutputAt();
        if (out === null) return null;
        const media = this.feedMediaReceived();
        if (!this.outputSeen || out > this.outputSeen.at) this.outputSeen = { at: out, media };
        else if (this.outputSeen.media === null) this.outputSeen.media = media; // the ingest was reconnecting then
        const excuse = this.feedExcusedUntil(Date.now());
        return excuse === null ? out : Math.max(out, excuse);
    }

    /** Seconds of media the shared ingest has delivered over its life, or null (none, or reconnecting). */
    feedMediaReceived(): number | null {
        return this.feed && typeof this.feed.mediaReceived === 'function' ? this.feed.mediaReceived() : null;
    }

    /**
     * `now` while ffmpeg has been handed less than `budgetMs` of media since its last output (as last
     * seen by lastActivityAt). Once it has been handed that much, the moment that was first seen: from
     * there it has `budgetMs` again, in time, to write something (0284, Codex review of 0283: a
     * catch-up burst after a long pause hands it a lot at once, and the pause is not its fault). That
     * moment is fixed until its next output, so later bursts cannot renew it. Null when nothing is
     * measured (no ingest, reconnecting, no PCR): then only its output counts.
     */
    feedExcusedUntil(now = Date.now(), budgetMs = this.options.stallMs ?? HLS_STALL_MS): number | null {
        const media = this.feedMediaReceived();
        const seen = this.outputSeen;
        if (media === null || !seen || seen.media === null) return null;
        if ((media - seen.media) * 1000 < budgetMs) return now;
        if (!seen.spent) seen.spent = {};
        if (seen.spent[budgetMs] === undefined) seen.spent[budgetMs] = now;
        return seen.spent[budgetMs];
    }

    async latestOutputAt(): Promise<number | null> {
        let names: string[];
        try {
            names = await fs.readdir(this.dir);
        } catch {
            return null;
        }
        let latest: number | null = null;
        for (const name of names) {
            try {
                const { mtimeMs } = await fs.stat(path.join(this.dir, name));
                if (latest === null || mtimeMs > latest) latest = mtimeMs;
            } catch { /* rotated out by delete_segments between readdir and stat */ }
        }
        return latest;
    }

    startWatchdog(): void {
        this.stopWatchdog();
        this._watchdog = createStallWatchdog({
            label: `TranscodeSession ${this.id}`,
            getLastActivity: () => this.lastActivityAt(),
            onStall: () => this.handleStall(),
            stallMs: this.options.stallMs ?? HLS_STALL_MS,
            startupMs: this.options.startupMs ?? STARTUP_GRACE_MS,
            checkIntervalMs: this.options.watchdogIntervalMs
        });
    }

    stopWatchdog(): void {
        if (this._watchdog) {
            this._watchdog.stop();
            this._watchdog = null;
        }
    }

    /**
     * ffmpeg is alive but has stopped producing media. Remove the whole
     * session, not just the process: a session left in the registry still
     * counts as a provider connection to the coordinator, which is the very
     * thing being freed. The client's next playlist request 404s and it
     * re-resolves.
     */
    async handleStall(): Promise<void> {
        console.error(`[TranscodeSession ${this.id}] Releasing stalled session${this.options.channelName ? ` for "${this.options.channelName}"` : ''} on ${providerLabel(this.options.providerId)}`);
        if (this.stderrTail.length) {
            console.error(`[TranscodeSession ${this.id}] Last ffmpeg output:`);
            this.stderrTail.forEach(line => console.error(`[TranscodeSession ${this.id}]   ${stripUrls(line, [this.url])}`));
        }
        // #350: the player is told at once, but the session stays in the registry (the
        // coordinator keeps counting its provider connection) until ffmpeg has exited.
        if (this.timings.playlistReady) this.noteLost('stall');
        await this.endThenUnregister('stalled session');
    }

    /**
     * #350: the one way an unrequested ending leaves: the shared teardown (cleanup(), which
     * awaits ffmpeg's exit), then out of the registry - never before, or a one-connection
     * provider is handed to another stream while this one still holds its connection.
     */
    async endThenUnregister(what: string): Promise<void> {
        try {
            await this.cleanup();
        } catch (err: any) {
            console.error(`[TranscodeSession ${this.id}] Could not clean up after the ${what}:`, err.message);
        } finally {
            if (sessions.get(this.id) === this) sessions.delete(this.id);
        }
    }

    /**
     * 0191: one line of ffmpeg's stderr, for the reconnect timestamp-loop guard (see
     * TS_LOOP_LINES). A live session only, and only once it has a playlist: before
     * that a failure is the resolve's to judge.
     */
    noteStderrLine(line: string, now = Date.now()): void {
        if (this.options.live !== true || this._tsLoopHandled) return;
        // #350: ffmpeg's stderr goes on while it stops: a session being torn down is not judged again.
        if (this._cleanupPromise || this.stopRequested) return;
        if (RECONNECT_LINE.test(line)) { this._reconnectAt = now; return; }
        if (this._reconnectAt === undefined || now - this._reconnectAt > TS_LOOP_AFTER_RECONNECT_MS) return;
        if (!this.timings.playlistReady || !TIMESTAMP_WARNING.test(line)) return;
        const seen = this._tsWarnings || (this._tsWarnings = []);
        seen.push(now);
        while (seen.length && now - seen[0]! > TS_LOOP_WINDOW_MS) seen.shift();
        if (seen.length >= TS_LOOP_LINES) {
            this._tsLoopHandled = true;
            this.handleTimestampLoop(Math.round((now - this._reconnectAt) / 1000));
        }
    }

    /**
     * 0191: ffmpeg reconnected in place and its timestamps have gone into a loop. End
     * the session as lost, the way a stall does: the relay restarts the channel behind
     * a discontinuity, or the player re-resolves. Either is a clean timeline; letting
     * ffmpeg carry on is minutes of the picture wandering and then 404s anyway.
     */
    async handleTimestampLoop(sinceReconnectSec: number): Promise<void> {
        console.error(`[TranscodeSession ${this.id}] Timestamps looping ${sinceReconnectSec}s after ffmpeg reconnected to the provider ` +
            `(${TS_LOOP_LINES}+ timestamp warnings in ${TS_LOOP_WINDOW_MS / 1000}s); ending the session so it restarts cleanly`);
        this.noteLost('timestamps');
        await this.endThenUnregister('timestamp loop'); // #350
    }

    /** 0191: check a live session's picture data rate once it has BLANK_CHECK_SEC of segments. */
    startPictureCheck(): void {
        if (this.options.live !== true || this._pictureTimer || this.blank !== undefined) return;
        this._pictureTimer = setInterval(() => {
            this.checkPicture().catch(err => console.warn(`[TranscodeSession ${this.id}] Picture check failed:`, err.message));
        }, this.options.pictureCheckMs ?? 5000);
        if (typeof this._pictureTimer.unref === 'function') this._pictureTimer.unref();
    }

    stopPictureCheck(): void {
        if (this._pictureTimer) clearInterval(this._pictureTimer);
        this._pictureTimer = null;
    }

    /**
     * 0191: the media rate of the segments listed so far (audio included). Decides once,
     * when there are BLANK_CHECK_SEC of them: under blankKbps the session is marked blank,
     * logged and 'blank' is emitted (the route quarantines the channel on that provider
     * and marks its health row). Returns { kbps, seconds } or null when it is too early.
     */
    async checkPicture(): Promise<{ kbps: number; seconds: number } | null> {
        if (this.blank !== undefined) { this.stopPictureCheck(); return null; }
        let parsed;
        try {
            parsed = parseMediaPlaylist(await fs.readFile(this.playlistPath, 'utf8'));
        } catch {
            return null;
        }
        let seconds = 0;
        let bytes = 0;
        for (const seg of parsed.segments) {
            try {
                bytes += (await fs.stat(path.join(this.dir, seg.name))).size;
                seconds += seg.duration;
            } catch { /* rotated out between the read and the stat */ }
        }
        if (seconds < BLANK_CHECK_SEC) return null;
        this.stopPictureCheck();
        const kbps = Math.round((bytes * 8) / seconds / 1000);
        const height = Number(this.options.height) || 0;
        const limit = blankKbps(height);
        this.blank = kbps < limit;
        if (this.blank) {
            console.warn(`[TranscodeSession ${this.id}] Blank picture: ${kbps} kbps over ${Math.round(seconds)}s` +
                `${height ? ` at ${height}p` : ''} (under ${limit}) - the provider is sending a black or still placeholder, not the channel`);
            // #332: on the shared ingest, after a short low-rate connection or with the placeholder's shape, it is the
            // provider's placeholder: the feed is ended as one (ingest.noteBlank), which the listeners are told.
            const feed = this.feed && !this.feed.endReason ? this.feed.ingest : null;
            let placeholder = !!feed && typeof feed.noteBlank === 'function'
                && feed.noteBlank({ width: Number(this.options.width) || null, height: height || null, fps: this.options.fps ?? null, kbps }) === true;
            // #348: no shared feed (refused as a file, or off): with the placeholder's shape, or from a source with a length,
            // it is the provider's placeholder too, and the play is ended as one (a dark real channel: noted only, as before).
            const feedLess = !placeholder && !this.feed && this.blankIsPlaceholderWithoutFeed();
            if (feedLess) placeholder = true;
            try {
                this.emit('blank', { kbps, seconds, placeholder });
            } catch (err: any) {
                console.warn(`[TranscodeSession ${this.id}] A blank-picture listener failed:`, err.message);
            }
            if (feedLess) await this.endAsPlaceholder(`a blank picture at ${kbps} kbps ${this.options.paceInput === true ? 'from a source with a length' : 'with the placeholder\'s shape'}`);
        }
        return { kbps, seconds };
    }

    /**
     * #348: a blank verdict on a session without a shared feed is the provider's placeholder when the picture has its
     * shape (1920x1080 at 30 fps: the source's, so an encode is judged too) or the source has a length (the provider's
     * placeholder file). PIGTV_INGEST_PLACEHOLDER_CHECK=0 turns it off with the ingest's own rule.
     */
    blankIsPlaceholderWithoutFeed(): boolean {
        let on = true;
        try { on = ingest.tuning.placeholderCheck !== false; } catch (e) { /* the default */ }
        if (!on) return false;
        if (this.options.paceInput === true || this.options.placeholderShape === true) return true;
        return hasPlaceholderShape({ width: this.options.width, height: this.options.height, fps: this.options.fps });
    }

    /**
     * #348: the play is the provider's placeholder and has no shared feed to end: it ends the way a placeholder feed's
     * session does - `feedLost` { reason: 'placeholder' }, 'placeholder' (the resolve forgets the analysis), then 'lost' for
     * a provider reason (providerRouting.watchSession holds the channel back PLACEHOLDER_MS; the player's re-resolve
     * goes elsewhere) and the session is removed once its ffmpeg has exited.
     */
    async endAsPlaceholder(detail: string): Promise<void> {
        if (this.ended()) return;
        console.warn(`[TranscodeSession ${this.id}] ${providerLabel(this.options.providerId)} is sending its placeholder, not the channel (${detail}); ending the play`);
        this.feedLost = { reason: 'placeholder', providerReason: true, detail };
        try { this.emit('placeholder', this.feedLost); } catch (err: any) { console.warn(`[TranscodeSession ${this.id}] A placeholder listener failed:`, err.message); }
        if (this.timings.playlistReady) this.noteLost('exit');
        // Codex (high): the session stays in the registry, so the coordinator keeps counting its provider connection,
        // until ffmpeg has exited (cleanup awaits it), as removeSession does; a one-connection provider is not handed out
        // while this one is still open. The listeners above were told at once.
        await this.endThenUnregister('placeholder');
    }

    /**
     * Remove every segment and playlist file from this session's directory,
     * without removing the directory itself. Used before the software-decode
     * retry restarts ffmpeg into the same directory - the previous attempt's
     * output has to be gone, not just no longer referenced, since a fresh
     * ffmpeg process with a bounded -hls_list_size will happily reuse
     * matching segment filenames if they're still there.
     */
    async clearSegments(): Promise<void> {
        let entries: string[];
        try {
            entries = await fs.readdir(this.dir);
        } catch (err: any) {
            if (err.code === 'ENOENT') return; // nothing to clear
            throw err;
        }
        await Promise.all(entries.map(name =>
            fs.unlink(path.join(this.dir, name)).catch(() => { /* best effort */ })
        ));
    }

    /**
     * Check if playlist exists and is ready
     */
    async isPlaylistReady(): Promise<boolean> {
        try {
            await fs.access(this.playlistPath);
            const content = await fs.readFile(this.playlistPath, 'utf8');
            // A playlist can be syntactically valid and still have nothing
            // to play: for fMP4 output the #EXT-X-MAP init-segment tag
            // (init.mp4) appears before any media segment does. Checking
            // for '.ts' only ever matched the MPEG-TS case, so a valid
            // fMP4 playlist (segments named seg%04d.m4s, see
            // buildFFmpegArgs) was reported "not ready" until
            // waitForPlaylist simply ran out of time — nothing about the
            // playlist itself was ever going to change that verdict.
            return content.includes('.ts') || content.includes('.m4s');
        } catch {
            return false;
        }
    }

    /**
     * Wait for playlist to be ready (with timeout)
     */
    async waitForPlaylist(timeoutMs = 10000, { deadlineAt = null }: { deadlineAt?: number | null } = {}): Promise<boolean> {
        const startTime = Date.now();
        // Extended only by a refused-connection retry (0143): the time the
        // refused attempt took plus the wait before the next one. A failover
        // resolve (0174) also passes a hard deadlineAt that nothing extends.
        const allowance0 = this.retryAllowanceMs || 0;
        while (Date.now() - startTime < timeoutMs + (this.retryAllowanceMs || 0) - allowance0
            && !(deadlineAt && Date.now() >= deadlineAt)) {
            if (await this.isPlaylistReady()) {
                this.timings.playlistReady = Date.now();
                this.startPictureCheck();
                return true;
            }
            // 0180: stopped on request (a replacement, a DELETE): not a failure, so no
            // "ended before producing a playlist" diagnostics; the resolve reports it.
            if (this.stopRequested) return false;
            // ffmpeg has already ended without a playlist, and nothing will
            // restart it (a pending retry leaves the status 'pending'): there is
            // nothing to wait for. Before 0113 this polled out the whole timeout
            // - 15 s of a viewer staring at a spinner for a channel the provider
            // had refused in the first second.
            if (this.hasFailed()) {
                this.timings.endedEarly = Date.now();
                this.logTimeoutDiagnostics(null);
                return false;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        this.logTimeoutDiagnostics(timeoutMs);
        return false;
    }

    /**
     * Log where a timed-out session actually spent its time, plus a
     * bounded ffmpeg stderr tail. "Failed to produce a playlist in time" is
     * one message for several different failures — never spawned, spawned
     * but produced no output (provider/network stalled), or produced
     * output but never a ready playlist (the isPlaylistReady bug above was
     * found this way) — and previously none of them were distinguishable
     * without reproducing with verbose logging on.
     */
    logTimeoutDiagnostics(timeoutMs: number | null): void {
        const t = this.timings;
        const since = (a: number | undefined, b: number | undefined): string => (a && b) ? `${b - a}ms` : 'never';
        console.error(timeoutMs === null
            ? `[TranscodeSession ${this.id}] FFmpeg ended before producing a playlist (${this.error || this.status})`
            : `[TranscodeSession ${this.id}] Playlist not ready after ${timeoutMs}ms`);
        console.error(`[TranscodeSession ${this.id}]   created -> spawned: ${since(t.created, t.spawned)}`);
        console.error(`[TranscodeSession ${this.id}]   spawned -> first ffmpeg output: ${since(t.spawned, t.firstOutput)}`);
        if (this.stderrTail.length) {
            console.error(`[TranscodeSession ${this.id}] Last ffmpeg output:`);
            this.stderrTail.forEach(line => console.error(`[TranscodeSession ${this.id}] ${stripUrls(line, [this.url])}`));
        }
    }

    /**
     * Get the HLS playlist content
     */
    async getPlaylist(): Promise<string | null> {
        this.touch();
        try {
            return await fs.readFile(this.playlistPath, 'utf8');
        } catch (err) {
            return null;
        }
    }

    /**
     * The master playlist fronting this session, or null when it has none (resolve
     * sets videoRange for an HDR copy, and 'SDR' for any other session with a usable
     * frame rate - 0100, 0115). Built in memory: it never changes during a session,
     * so nothing is written.
     */
    getMasterPlaylist(): string | null {
        if (!this.options.videoRange) return null;
        this.touch();
        return buildMasterPlaylist(this.options);
    }

    /**
     * Get a specific segment
     */
    async getSegment(segmentName: string): Promise<string | null> {
        this.touch();
        const segmentPath = path.resolve(this.dir, segmentName);
        // Defence in depth behind the route's filename whitelist: whatever the
        // caller passes, never resolve to a file outside this session's directory.
        if (path.dirname(segmentPath) !== path.resolve(this.dir)) return null;
        try {
            await fs.access(segmentPath);
            return segmentPath;
        } catch {
            return null;
        }
    }

    /** PB1: stopped on request or cleaned up; nothing may start it again. */
    ended(): boolean { return this.stopRequested === true || this._cleanedUp === true; }

    /**
     * #350: being torn down (or asked to stop): still counted by the coordinator until ffmpeg has exited, but no longer
     * served - its playlist and segments answer 404 at once, so a player starts its recovery straight away.
     */
    isEnding(): boolean { return !!this._cleanupPromise || this.stopRequested === true; }

    /**
     * PB1: a start overtaken by stop()/cleanup() while it awaited: release what it got (a late
     * subscription), remove a folder cleanup() may already have deleted before our mkdir landed,
     * spawn nothing, and say so the way a stopped start does.
     */
    async abandonStart(feed: Subscription | null): Promise<never> {
        if (feed) { try { feed.leave(); } catch (e) { /* gone */ } }
        this.feed = null;
        this.status = 'stopped';
        if (this._cleanedUp && !this.retainDir) {
            try { await fs.rm(this.dir, { recursive: true, force: true }); } catch (e) { /* already gone */ }
        }
        console.log(`[TranscodeSession ${this.id}] Start abandoned: the session was stopped while it started`);
        throw stoppedError();
    }

    /**
     * Delete session directory and all segments
     */
    cleanup(): Promise<void> {
        // Idempotent: removeSession() and a stale-session sweep can race
        // each other onto the same session, and a second cleanup() must not
        // start a second concurrent rm() of a directory the first call is
        // already deleting. Codex (#348): every caller gets the ONE teardown in
        // flight and resolves only when it is done (ffmpeg has exited), so none
        // takes the session out of the registry while its connection is open.
        if (this._cleanupPromise) return this._cleanupPromise;
        this._cleanedUp = true;
        this._cleanupPromise = this._teardown();
        return this._cleanupPromise;
    }

    /**
     * Codex (#348): a start still waiting on the shared ingest gives that wait up (the ingest closes a connecting upstream
     * it was the last waiter of), so nothing is left connecting once this session is unregistered. ingest.subscribe
     * settles at once on the abort; the bound only keeps a teardown from hanging on a broken one.
     */
    async cancelPendingSubscribe(): Promise<void> {
        if (this._subscribeAbort) this._subscribeAbort.abort();
        if (!this._pendingSubscribe) return;
        let bound: NodeJS.Timeout | undefined;
        const gaveUp = await Promise.race([this._pendingSubscribe.then(() => false),
            new Promise<boolean>((resolve) => { bound = setTimeout(() => resolve(true), SUBSCRIBE_CANCEL_WAIT_MS); })]);
        clearTimeout(bound);
        if (gaveUp) console.warn(`[TranscodeSession ${this.id}] Its shared-ingest wait did not end on cancel within ${SUBSCRIBE_CANCEL_WAIT_MS / 1000}s; tearing down anyway`);
    }

    async _teardown(): Promise<void> {
        await this.cancelPendingSubscribe();
        // stop() now resolves only once ffmpeg has actually exited (see
        // above), so by the time rm() runs below nothing is still writing
        // into this.dir.
        await this.stop();
        this.leaveFeed(); // ffmpeg's exit does it, where there was one

        // 0189: a relay leg's segments are still listed in the relay's playlist after its
        // ffmpeg has gone; the relay (services/streamRelay.mts) removes the folder itself.
        if (this.retainDir) return;

        try {
            await fs.rm(this.dir, { recursive: true, force: true });
            console.log(`[TranscodeSession ${this.id}] Cleaned up session directory`);
        } catch (err: any) {
            console.error(`[TranscodeSession ${this.id}] Failed to cleanup:`, err.message);
        }
    }
}

/**
 * Session Manager
 */

/**
 * Create a new transcode session
 */
async function createSession(url: string, options: SessionOptions & { onRegistered?: (session: TranscodeSession) => void } = {}): Promise<TranscodeSession> {
    await ensureCacheDir();
    // R11: `onRegistered` is called in the same tick the session joins the registry, so the
    // connection lease that backed it can hand its count over to the session with no moment in
    // which both (or neither) are counted. It is not a session option.
    const { onRegistered, ...sessionOptions } = options;
    const session = new TranscodeSession(url, sessionOptions);
    sessions.set(session.id, session);
    if (typeof onRegistered === 'function') {
        try { onRegistered(session); } catch (err: any) { console.warn('[TranscodeSession] onRegistered failed:', err.message); }
    }
    return session;
}

/**
 * Get an existing session by ID
 */
function getSession(sessionId: string): TranscodeSession | undefined {
    const session = sessions.get(sessionId);
    if (session) {
        session.touch();
    }
    return session;
}

/**
 * 0190: the session without counting as a client's access. getSession() touches it, which
 * is right for a playlist or segment request and wrong for an observer: the Status page,
 * refreshing every 5 s, kept every stream looking watched, so an abandoned one was never
 * reclaimed or swept while the page was open.
 */
function peekSession(sessionId: string): TranscodeSession | null {
    return sessions.get(sessionId) || null;
}

/**
 * Stop and remove a session
 */
async function removeSession(sessionId: string): Promise<void> {
    const session = sessions.get(sessionId);
    if (session) {
        await session.cleanup();
        sessions.delete(sessionId);
    }
}

/** PB1: a start that was stopped on request; the same shape as playbackStrategy.supersededError (0180). */
function stoppedError(): Error & { superseded: true; status: number } {
    return Object.assign(new Error('Playback was replaced by a newer request'), { superseded: true as const, status: 499 });
}

/**
 * Cleanup stale sessions (idle for too long)
 */
async function cleanupStaleSessions(): Promise<void> {
    const now = Date.now();
    for (const [id, session] of sessions) {
        // 0189: a standby has no client of its own; its relay ends it.
        if (session.options.standby === true) continue;
        if (session.pausedUntil > now) continue; // #37: paused by its player, up to 30 min
        const limit = session.options.live === true ? LIVE_SESSION_TIMEOUT_MS : SESSION_TIMEOUT_MS;
        if (now - session.lastAccess > limit) {
            console.log(`[TranscodeSession] Cleaning up stale session ${id}`);
            await removeSession(id);
        }
    }
}

/**
 * Delete every directory left in the cache from a previous process.
 *
 * There is no such thing as "recovering" one of these: the ffmpeg process
 * that was writing into it is gone the moment this process restarts, and a
 * client reconnecting gets a new session with a new id regardless. Without
 * this, a crash or restart mid-session left its directory behind forever -
 * nothing else ever revisits it, since cleanupStaleSessions only walks the
 * in-memory sessions Map, which starts empty on every process start.
 */
async function sweepOrphanedCache(): Promise<void> {
    let dirs;
    try {
        dirs = await fs.readdir(CACHE_DIR, { withFileTypes: true });
    } catch (err: any) {
        if (err.code === 'ENOENT') return; // nothing to sweep
        console.error('[TranscodeSession] Error sweeping cache directory:', err.message);
        return;
    }

    const orphaned = dirs.filter(d => d.isDirectory());
    if (orphaned.length === 0) return;

    console.log(`[TranscodeSession] Sweeping ${orphaned.length} orphaned session director${orphaned.length === 1 ? 'y' : 'ies'} from a previous run`);
    await Promise.all(orphaned.map(dirent =>
        fs.rm(path.join(CACHE_DIR, dirent.name), { recursive: true, force: true })
            .catch(err => console.warn(`[TranscodeSession] Could not remove ${dirent.name}:`, err.message))
    ));
}

/**
 * Start cleanup interval
 */
let cleanupInterval: NodeJS.Timeout | null = null;
function startCleanupInterval(): void {
    if (!cleanupInterval) {
        cleanupInterval = setInterval(cleanupStaleSessions, CLEANUP_INTERVAL_MS);
        cleanupInterval.unref(); // Don't prevent process exit
    }
}

/**
 * Get all active sessions (for debugging/monitoring)
 */
function getAllSessions(): (Omit<ActiveStream, 'type' | 'url'> & { url: string; status: Status; lastAccess: number; paused: boolean })[] {
    return Array.from(sessions.values()).map(s => ({
        id: s.id,
        url: s.url,
        status: s.status,
        startTime: s.startTime,
        lastAccess: s.lastAccess,
        idleMs: Date.now() - s.lastAccess,
        paused: s.pausedUntil > Date.now(), // #37
        owner: s.options.owner || null,
        // The provider (a source id) whose connection this session holds (0173); null when the
        // resolve named no source (a bare url), which counts against the primary's pool.
        providerId: s.options.providerId ?? null,
        // 0189: a relay's hot standby: nobody watches it, and anybody may take its connection.
        standby: s.options.standby === true,
        // R12: started ahead for the channel its owner may play next; reclaimed before a standby.
        warm: s.options.warm === true,
        ...(s.ingestKey ? { ingestKey: s.ingestKey } : {})
    }));
}

export type { Status };
export {
    TranscodeSession,
    buildMasterPlaylist,
    classifyInputFailure,
    providerFailureIn,
    localDiskFull,
    REFUSED_RETRY_DELAYS_MS,
    ANALYZE_US,
    paceArgs,
    readrateBurstSec,
    blankKbps,
    TS_LOOP_LINES,
    TS_LOOP_WINDOW_MS,
    TS_LOOP_AFTER_RECONNECT_MS,
    BLANK_CHECK_SEC,
    createSession,
    getSession,
    peekSession,
    removeSession,
    cleanupStaleSessions,
    PAUSE_MAX_MS,
    sweepOrphanedCache,
    startCleanupInterval,
    getAllSessions,
    CACHE_DIR,
    SEGMENT_DURATION,
    DTS_DELTA_THRESHOLD_SEC,
    HLS_LIST_SIZE,
    HLS_DELETE_THRESHOLD,
    HLS_STALL_MS,
    LIVE_SESSION_TIMEOUT_MS,
    SESSION_TIMEOUT_MS,
    CLEANUP_INTERVAL_MS,
    ensureCacheDir
};
