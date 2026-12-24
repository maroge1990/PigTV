/**
 * Shared ingest (Wave 5, Plan B3 / R2): one reader per provider stream, shared by everyone who
 * wants that stream. The design, with the reasons for every number below, is
 * docs/architecture/ingest.md; `sharedIngestEnabled` is fixed on (fixedSettings.mts, D-92).
 *
 * An ingest reads the stream with a plain HTTP(S) GET (no ffmpeg in between: subscribers get the
 * provider's own bytes, timestamp quirks and all), keeps a short ring of what it read (bounded by
 * bytes AND seconds), and hands a Readable to each subscriber, starting at a join point (the newest
 * video key frame in the buffer's final 6 s, behind a copy of the PAT and PMT; else the last PAT in
 * its final 2 s). A slow subscriber is evicted rather than slowing the reader. A
 * lost connection is reconnected for up to 10 s with the subscribers kept open; after that every
 * subscriber's stream ends with `upstream-lost`. The last subscriber leaving starts a 10 s linger.
 *
 * Only MPEG-TS: anything else (an HLS playlist, an MP4, an HTML error page) is refused at start
 * and the caller uses its usual path. Keyed by (pool, URL); the URL is never logged.
 * Native: the idea is Dispatcharr's live proxy (AGPL, read, not copied).
 */
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { URL } from 'node:url';
import { FeedPace } from './feedPace.mts';
import * as lagLimit from './feedLagLimit.mts';
import { keyframeJoin } from './tsKeyframes.mts';
import { LoopDetector } from './feedLoop.mts';
import * as placeholderRule from './feedPlaceholder.mts';
import * as providerRouting from './providerRouting.mts';
import * as playbackEvents from './playbackEvents.mts';
import * as db from '../db.mts';
import * as feedLag from './feedLag.mts';
import * as streamCoordinator from './streamCoordinator.mts';
import type { ClientRequest } from 'node:http';
import type { Settings } from '../db.mts';
import type { LagState } from './feedLagLimit.mts';
import type { LoopVerdict } from './feedLoop.mts';
import type { Candidate, ChannelRef } from './providerRouting.mts';
import type { Owner, Pool, ProviderId, ScheduleRow } from './streamCoordinator.mts';

type Url = string;
/** Who reads a feed, and for what. */
export interface ReaderInfo { purpose?: string | null | undefined; owner?: Owner; schedule?: ScheduleRow | null }
/** A recording's start or part that reads (or waits for) a feed, with the feed it is on. */
export interface RecordingStart { schedule: ScheduleRow; key: string; providerId: ProviderId }
/** Why a reader's stream ended. */
export interface EndReason { reason: string; providerReason: boolean; periodSec?: number; onlyPlaceholder?: boolean; detail?: string }
interface EndOptions { providerReason?: boolean; periodSec?: number | null; placeholderSince?: number | null }
interface FeedOptions {
    key: string; pool: Pool; url: Url; userAgent?: string | null | undefined; providerId?: ProviderId; channel?: string | null; providerName?: string | null;
    channelKey?: string | null; channelRef?: ChannelRef | null;
}
/** A live channel's stream as a probe or a session reads it (sourceFor); `refused` once the ingest would not take it. */
export interface IngestSource {
    pool: Pool; url: Url; userAgent?: string | null | undefined; providerId?: ProviderId; key?: string; channelKey?: string | null; channel?: string | null;
    providerName?: string | null; channelRef?: ChannelRef | null; joinOnly?: number | null; refused?: boolean;
}
export interface SubscribeOptions extends IngestSource {
    purpose?: string | null; owner?: Owner; height?: number | null; deadlineAt?: number | null; signal?: AbortSignal | null;
    /** The schedule a recording's subscription is for: it counts as that recording from here on (recordingStarts). */
    schedule?: ScheduleRow | null;
}
/** What sourceFor reads of a candidate. */
export type SourceCandidate = Pick<Candidate, 'providerId' | 'url'> & Partial<Candidate> & { channelRef?: ChannelRef | null };

const TS_PACKET = 188;
const SYNC = 0x47;
const num = (name: string, fallback: number, min: number): number => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= min ? n : fallback;
};
const tuning = {
    bufferBytes: num('PIGTV_INGEST_BUFFER_MB', 48, 4) * 1024 * 1024,
    bufferMs: num('PIGTV_INGEST_BUFFER_SEC', 20, 4) * 1000,
    slowBytes: num('PIGTV_INGEST_SLOW_MB', 16, 1) * 1024 * 1024,
    // #568, #585: a reader over that limit is still ended only when it stays there this long (a burst it is reading its way
    // through is not lag), or once all such readers of its kind (recordings; everything else) together hold burstBytes:
    // more than 60 s of one 4K channel, sent at once.
    slowMs: 15000,
    burstBytes: 128 * 1024 * 1024,
    reconnectMs: num('PIGTV_INGEST_RECONNECT_MS', 10000, 1000),
    lingerMs: num('PIGTV_INGEST_LINGER_MS', 10000, 0),
    // R7 (FR-8): a feed this far behind real time, by its own clock (feedPace.mts), counts as lost.
    // Below the Apple client's 30 s live offset, so a dead feed is replaced before a viewer stalls;
    // above the worst a healthy bursty feed reached live (18.3 s on Chicago, 27 Oct).
    behindMs: num('PIGTV_INGEST_BEHIND_SEC', 24, 3) * 1000,
    connectTimeoutMs: 10000,
    // I1 (0230): from the start of an ingest to its first usable MPEG-TS, whatever arrives
    // (headers alone, a trickle of fewer than three packets, redirects). A reconnect has the
    // same absolute bound in reconnectMs, counted from the loss.
    firstBytesMs: num('PIGTV_INGEST_FIRST_BYTES_MS', 10000, 1000),
    joinWindowMs: 2000,
    // #3: how far back a joiner may start, to begin on a video key frame (the longest group of
    // pictures it waits on). The buffer always holds at least this much (bytes permitting).
    joinLookbackMs: num('PIGTV_INGEST_JOIN_LOOKBACK_SEC', 6, 2) * 1000,
    // #324: a feed sending the same clip again and again (feedLoop.mts) ends as lost; 0 turns the check off.
    loopCheck: num('PIGTV_INGEST_LOOP_CHECK', 1, 0) !== 0,
    // #332: the provider's placeholder (feedPlaceholder.mts): connections that each end this soon, at a blank picture's
    // rate, PLACEHOLDER_RUN times in a row, end the feed. 0 turns the check off.
    placeholderCheck: num('PIGTV_INGEST_PLACEHOLDER_CHECK', 1, 0) !== 0,
    placeholderShortMs: placeholderRule.SHORT_CONNECTION_MS,
    // The waits before each try to reconnect; from the first again once a connection has brought steadyMs of programme (#588),
    // by its own clock where it has one, and by a real flow of bytes: a chunk counts for the time since the last one, at
    // most what it would take at flowBytesPerMs (64 kbps). A feed that drops more often than that waits longer each time.
    backoffMs: [500, 1000, 2000, 4000],
    steadyMs: 5 * 60 * 1000,
    flowBytesPerMs: 8
};

const enabled = (settings: Partial<Settings> | null | undefined): boolean => !!settings && settings.sharedIngestEnabled === true;
const hashOf = (text: string): string => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 12);
const keyOf = (pool: Pool, url: Url): string => `${pool}|${hashOf(url)}`;

const registry = new Map<string, Ingest>(); // key -> Ingest
let nextId = 1;
const history: (ReturnType<Ingest['describe']> & { endedAt: number; why: string })[] = []; // the last few ingests that ended, for the Status page

/** Does `buf` look like MPEG-TS (sync bytes 188 apart, from some offset in the first packet)? */
function looksLikeTs(buf: Buffer | null | undefined): boolean | null {
    if (!buf || buf.length < TS_PACKET * 3) return null; // not enough to tell yet
    for (let off = 0; off < TS_PACKET; off++) {
        if (buf[off] === SYNC && buf[off + TS_PACKET] === SYNC && buf[off + 2 * TS_PACKET] === SYNC) return true;
    }
    return false;
}

/** Offset of the first PAT packet start (PID 0, payload start) in `buf`, or -1. */
function firstPatOffset(buf: Buffer): number {
    for (let i = 0; i + TS_PACKET <= buf.length; i++) {
        if (buf[i] !== SYNC) continue;
        const pid = ((buf[i + 1]! & 0x1f) << 8) | buf[i + 2]!;
        if (pid !== 0 || !(buf[i + 1]! & 0x40)) continue;
        if (i + TS_PACKET === buf.length || buf[i + TS_PACKET] === SYNC) return i;
    }
    return -1;
}

/** Offset of the last PAT packet start (PID 0, payload start) in `buf`, or -1. */
function lastPatOffset(buf: Buffer): number {
    for (let i = buf.length - TS_PACKET; i >= 0; i--) {
        if (buf[i] !== SYNC) continue;
        const pid = ((buf[i + 1]! & 0x1f) << 8) | buf[i + 2]!;
        if (pid !== 0 || !(buf[i + 1]! & 0x40)) continue;
        // Aligned: a sync byte a packet later, or the very end of the data.
        if (i + TS_PACKET === buf.length || buf[i + TS_PACKET] === SYNC) return i;
    }
    return -1;
}

/** Offset of the first PAT packet start in `buf` that the next packet's sync byte confirms, or -1. */
function alignedPatOffset(buf: Buffer): number {
    for (let i = 0; i + TS_PACKET < buf.length; i++) {
        if (buf[i] !== SYNC || buf[i + TS_PACKET] !== SYNC) continue;
        if ((((buf[i + 1]! & 0x1f) << 8) | buf[i + 2]!) === 0 && (buf[i + 1]! & 0x40)) return i;
    }
    return -1;
}

/** #568, #585: the readers over the slow-reader limit now. Recordings share one allowance (burstBytes), all others another: viewers never use up a recording's. */
const burstReaders: Set<Subscription> = new Set();

class Subscription extends Readable {
    declare ingest: Ingest;
    declare info: ReaderInfo;
    declare joinedAt: number;
    declare bytesOut: number;
    declare endReason: EndReason | null;
    declare awaitPat: boolean;
    declare patCarry: Buffer | null;
    declare patTimer?: NodeJS.Timeout;
    declare backlogBytes: number;
    /** #568: since when it has been over the slow-reader limit; null while it is under. */
    declare slowSince: number | null;
    /** #585: ended as too slow: what it had not read is thrown away. */
    declare discarding: boolean;
    declare loopFilter?: (candidate: Candidate) => boolean;
    /** #558: a recording that tried this feed again only because its own copy is busy: it leaves a loop, with nowhere to go too. */
    declare endOnLoop?: boolean;

    constructor(ingest: Ingest, info: ReaderInfo) {
        super({ highWaterMark: 1024 * 1024 });
        this.ingest = ingest;
        this.info = info; // { purpose, owner }
        this.joinedAt = Date.now();
        this.bytesOut = 0;
        this.endReason = null;
        this.awaitPat = false;
        this.patCarry = null;
        this.backlogBytes = 0;
        this.slowSince = null;
        this.discarding = false;
    }
    override _read(): void { /* data is pushed by the ingest; pausing only grows our queue, which eviction bounds */ }
    deliver(chunk: Buffer): void {
        if (this.destroyed || this.endReason) return;
        if (this.awaitPat) {
            // #309: a joiner whose backlog was too big starts at the next PAT the feed sends. A PAT
            // may be split across chunks: the last packet's worth is kept and read with the next.
            const data = this.patCarry ? Buffer.concat([this.patCarry, chunk]) : chunk;
            const at = alignedPatOffset(data);
            if (at < 0) {
                this.patCarry = Buffer.from(data.subarray(Math.max(0, data.length - TS_PACKET)));
                return;
            }
            this.awaitPat = false;
            this.patCarry = null;
            clearTimeout(this.patTimer);
            chunk = data.subarray(at);
        }
        this.bytesOut += chunk.length;
        this.push(chunk);
        // #309: the join backlog is counted apart (it is handed over before the reader can read):
        // only what is queued beyond its unread part is lag.
        const unreadBacklog = Math.max(0, this.backlogBytes - (this.bytesOut - this.readableLength));
        this.tooFarBehind(this.readableLength - unreadBacklog)?.endAsTooSlow();
    }
    get recording(): boolean { return this.info.purpose === 'recording'; }
    /**
     * Over the limit, a reader has slowMs to get back under it (#568 recordings, #585 the rest: ffmpeg may still be starting).
     * The reader to end, if any: this one, or, with the viewers' allowance used up, the viewer that has been over the longest.
     */
    tooFarBehind(lag: number): Subscription | null {
        if (lag <= tuning.slowBytes) { this.slowSince = null; burstReaders.delete(this); return null; }
        this.slowSince ??= performance.now();
        burstReaders.add(this);
        if (performance.now() - this.slowSince >= tuning.slowMs) return this;
        const sharing = [...burstReaders].filter(s => s.recording === this.recording);
        if (sharing.reduce((held, s) => held + s.readableLength, 0) <= tuning.burstBytes) return null;
        return this.recording ? this : sharing.reduce((a, b) => (b.slowSince! < a.slowSince! ? b : a));
    }
    /** A recording still writes what waits for it; anybody else is too far behind to want it, and it is let go at once (#585). */
    endAsTooSlow(): void {
        this.ingest.log(`a reader (${this.info.purpose || 'unnamed'}) is ended as too slow: ${(this.readableLength / 1048576).toFixed(1)} MB unread`);
        this.finish('slow-consumer', { providerReason: false });
        if (this.recording) return;
        burstReaders.delete(this);
        this.discarding = true;
        this.discard();
    }
    /** Small reads, one a turn: a read of the whole queue would copy it first. 'end' follows, as after the last byte. */
    discard(): void {
        if (this.read(64 * 1024) !== null) setImmediate(() => this.discard());
    }
    override emit(event: string | symbol, ...args: unknown[]): boolean {
        return event === 'data' && this.discarding ? false : super.emit(event, ...args);
    }
    /** Caught up while the feed was silent: the 15 s start again at the next burst. A recording that has ended still counts until it is read out. */
    override read(size?: number): unknown {
        const chunk: unknown = super.read(size);
        if (this.slowSince !== null && this.readableLength <= tuning.slowBytes) { this.slowSince = null; burstReaders.delete(this); }
        return chunk;
    }
    override _destroy(err: Error | null, done: (err?: Error | null) => void): void { burstReaders.delete(this); done(err); }
    /**
     * Start at the next PAT the feed sends (#309). None within joinLookbackMs ends the reader with
     * `no-pat` (logged once per feed), rather than leaving it to wait with nothing.
     */
    waitForPat(): void {
        this.awaitPat = true;
        this.patTimer = setTimeout(() => {
            if (!this.awaitPat || this.endReason) return;
            const feed = this.ingest;
            feed.joinFallbacksLogged = feed.joinFallbacksLogged || new Set();
            if (!feed.joinFallbacksLogged.has('no-pat')) {
                feed.joinFallbacksLogged.add('no-pat');
                feed.log(`a reader waiting for a PAT is ended: none came in ${Math.round(tuning.joinLookbackMs / 1000)}s`);
            }
            this.finish('no-pat', { providerReason: false });
        }, tuning.joinLookbackMs);
        this.patTimer.unref?.();
    }
    /** The join point's backlog (at most slowBytes), handed over at once and not counted as lag. */
    deliverBacklog(parts: Buffer[]): void {
        this.backlogBytes = parts.reduce((n, p) => n + p.length, 0);
        for (const p of parts) this.deliver(p);
    }
    /**
     * End this subscriber's stream with a reason ({ providerReason } says whose fault; #324: `periodSec` for `repeating`;
     * #332: `placeholderSince` for `placeholder`, when the placeholder began: `onlyPlaceholder` says this reader joined
     * after that and so was handed nothing but the placeholder).
     */
    finish(reason: string, { providerReason = false, periodSec = null, placeholderSince = null }: EndOptions = {}): void {
        if (this.endReason) return;
        clearTimeout(this.patTimer);
        this.endReason = periodSec === null ? { reason, providerReason } : { reason, providerReason, periodSec };
        if (reason === 'placeholder') this.endReason.onlyPlaceholder = placeholderSince !== null && this.joinedAt >= placeholderSince;
        this.emit('ingest-end', this.endReason);
        this.push(null);
        this.ingest.drop(this);
    }
    /**
     * R7 (0283): seconds of media the feed has delivered over its life (feedPace.totalMedia), or null
     * while the connection is being re-made, once ended, or while this connection has shown no PCR
     * (0284, Codex review of 0283: unmeasured is not "nothing delivered"): then nothing excuses its
     * reader's silence, and output alone counts.
     */
    mediaReceived(): number | null {
        if (this.endReason || this.ingest.state !== 'live' || !this.ingest.pace.measured) return null;
        return this.ingest.pace.totalMedia;
    }
    /** The consumer is done with it. */
    leave(): void {
        clearTimeout(this.patTimer);
        if (!this.endReason) this.endReason = { reason: 'left', providerReason: false };
        this.ingest.drop(this);
        this.destroy();
    }
}

class Ingest extends EventEmitter {
    declare id: number;
    declare key: string;
    declare pool: Pool;
    declare url: Url;
    declare userAgent: string | null | undefined;
    declare providerId: number | string | null;
    declare channel: string | null;
    declare channelKey: string | null;
    declare channelRef: ChannelRef | null;
    declare providerName: string | null;
    declare lagLimit: LagState | null;
    declare learningAt: number | null;
    declare learningWorst: number;
    declare state: 'connecting' | 'live' | 'reconnecting' | 'closed';
    declare closed?: boolean;
    /** Being taken over: its readers are being ended and it closes after them, so nobody new joins it (retire). */
    declare retiring?: boolean;
    /** Recordings waiting for this feed to answer (one entry each); once they read it, their schedule is in `subs`. */
    declare recordingWaits: { schedule: ScheduleRow | null }[];
    declare chunks: { buf: Buffer; at: number }[];
    declare bytes: number;
    declare subs: Set<Subscription>;
    declare bytesIn: number;
    declare reconnects: number;
    /** #588: the tries since the feed was last steady; `reconnects` counts its whole life. */
    declare backoffStep: number;
    /** #588: how long this connection has been bringing a real flow of bytes. */
    declare flowedMs: number;
    declare startedAt: number;
    declare liveAt?: number;
    declare reconnectedAt?: number;
    declare reconnectingForLag?: boolean;
    declare lastByteAt: number;
    declare pace: FeedPace;
    declare loop: LoopDetector | null;
    declare looping: { periodSec: number; runSec: number; audio: string; at: number; note: string | null } | null;
    declare loopDeciding: boolean;
    declare loopKeptNoted?: boolean;
    declare joinFallbacksLogged?: Set<string | boolean>;
    declare connStartAt: number | null;
    declare connBytes: number;
    declare placeholderRun: number;
    declare placeholderRunStart: number | null;
    declare shortLowSeen: boolean;
    declare feedHeight: number | null;
    declare placeholder: { at: number; detail: string } | null;
    declare worstBehind: number | null;
    declare lagReconnects: number;
    declare request: ClientRequest | null;
    declare lingerTimer: NodeJS.Timeout | null;
    declare retryTimer?: NodeJS.Timeout;
    declare stallTimer: NodeJS.Timeout;
    declare lostSince: number | null;
    declare waiters: number;
    declare ready: Promise<Ingest>;
    declare _resolveReady: (ingest: Ingest) => void;
    declare _rejectReady: (err: Error) => void;

    constructor({ key, pool, url, userAgent, providerId, channel = null, providerName = null, channelKey = null, channelRef = null }: FeedOptions) {
        super();
        this.id = nextId++;
        this.key = key;
        this.pool = pool;
        this.url = url;
        this.userAgent = userAgent;
        this.providerId = providerId ?? null;
        // Names for the feed-lag record (feedLag.mts), never the URL.
        this.channel = channel;
        this.channelKey = channelKey;
        this.lagLimit = lagLimit.open(channelKey, providerId, tuning.behindMs);
        this.learningAt = null;
        this.learningWorst = 0;
        this.providerName = providerName;
        this.state = 'connecting';
        this.chunks = [];      // { buf, at }
        this.bytes = 0;
        this.subs = new Set();
        this.bytesIn = 0;
        this.reconnects = 0;
        this.backoffStep = 0;
        this.flowedMs = 0;
        this.startedAt = Date.now();
        this.lastByteAt = 0;
        this.pace = new FeedPace();
        // #324: the same clip again and again with fresh timestamps, found on the payloads.
        this.loop = tuning.loopCheck ? new LoopDetector() : null;
        this.looping = null;
        this.loopDeciding = false;
        // #332: this connection's start and bytes, the run of short low-rate connections (and when it began), whether
        // there has been one at all (a 20 s blank verdict then means the placeholder), and the picture's height when a
        // reader knows it (the blank threshold: 250 kbps below 720p, else 500).
        this.connStartAt = null;
        this.connBytes = 0;
        this.placeholderRun = 0;
        this.placeholderRunStart = null;
        this.shortLowSeen = false;
        this.feedHeight = null;
        this.placeholder = null;
        // #324: the channel this feed plays ({ sourceId, channelId }), to look for another provider of it.
        this.channelRef = channelRef;
        // R7 data: the worst lag over every connection (the pace resets on a reconnect), and how
        // many reconnects were for lag rather than a lost connection.
        this.worstBehind = null;
        this.lagReconnects = 0;
        this.request = null;
        this.lingerTimer = null;
        this.lostSince = null;
        this.recordingWaits = [];
        this.waiters = 0; // callers awaiting `ready`: a connecting ingest is never idle
        this.ready = new Promise((resolve, reject) => { this._resolveReady = resolve; this._rejectReady = reject; });
        this.ready.catch(() => { /* a caller that never awaited it */ });
        this.stallTimer = setInterval(() => this.checkStall(), 1000);
        this.stallTimer.unref?.();
    }

    /** Open the first connection (after the registry knows it, so an instant refusal unregisters it). */
    start(): void { this.connect(this.url, 0); }

    log(text: string): void { console.log(`[Ingest ${this.id}] ${text}`); }

    connect(target: Url, redirects: number): void {
        let parsed: URL;
        try { parsed = new URL(target); } catch (e) { return this.connectFailed('not a URL', false); }
        const lib = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
        if (!lib) return this.connectFailed('not an http(s) stream', false);
        const req = lib.get(parsed, { headers: { 'User-Agent': this.userAgent || 'Mozilla/5.0', Accept: '*/*', Connection: 'close' } });
        this.request = req;
        let probe: Buffer = Buffer.alloc(0);
        let checked = false;
        // Each connection reports its loss once, however many of end/error/close fire.
        let gone = false;
        const lost = (why: string): void => {
            if (gone || this.closed || this.request !== req) return;
            gone = true;
            try { req.destroy(); } catch (e) { /* gone */ }
            if (!checked) this.connectFailed(why, true);
            else this.onUpstreamGone(why);
        };
        req.setTimeout(tuning.connectTimeoutMs, () => lost('no answer in time'));
        req.on('response', (res) => {
            if (this.closed || this.request !== req) { res.destroy(); return; }
            if ([301, 302, 303, 307, 308].includes(res.statusCode!) && res.headers.location && redirects < 5) {
                res.resume();
                gone = true; // this request is done; the redirect is the next one
                let next: Url;
                try { next = new URL(res.headers.location, parsed).toString(); } catch (e) { return this.connectFailed('a bad redirect', true); }
                return this.connect(next, redirects + 1);
            }
            if (res.statusCode !== 200) {
                res.resume();
                return lost(`HTTP ${res.statusCode}`);
            }
            // A length means a file, not live TV: it must be paced and is seekable, which a pipe
            // cannot give (docs/SHARED-INGEST.md: finite sources never use an ingest).
            if (this.state === 'connecting' && res.headers['content-length'] !== undefined) {
                gone = true;
                res.destroy();
                return this.refuse('a file with a length, not a live stream', false, { finite: true }); // #333: a recording notes it
            }
            req.setTimeout(0);
            res.on('data', (chunk: Buffer) => {
                if (this.closed || gone) return;
                if (!checked) {
                    probe = Buffer.concat([probe, chunk]);
                    const ts = looksLikeTs(probe);
                    if (ts === null) return;
                    if (ts === false) {
                        if (this.state === 'connecting') { gone = true; res.destroy(); return this.refuse('the provider did not send MPEG-TS'); }
                        return lost('the provider did not send MPEG-TS');
                    }
                    checked = true;
                    this.onConnected();
                    chunk = probe;
                }
                this.onData(chunk);
            });
            res.on('end', () => lost('the provider ended the stream'));
            res.on('error', (err: NodeJS.ErrnoException) => lost(err.code || 'a read error'));
        });
        // The code only: an error's message can name the provider's host.
        req.on('error', (err: NodeJS.ErrnoException) => lost(err.code || 'a connection error'));
    }

    onConnected(): void {
        // R7: each connection is its own baseline (a provider bursts again on a reconnect).
        this.foldWorst();
        this.pace.reset(Date.now());
        // #324: a new connection is never compared with the last (a provider may resend old content).
        if (this.loop) this.loop.reset();
        this.connStartAt = Date.now();
        this.connBytes = 0;
        this.flowedMs = 0;
        this.lastByteAt = Date.now();
        this.learningAt = Date.now();
        this.learningWorst = 0;
        if (this.state === 'connecting') {
            this.state = 'live';
            this.liveAt = Date.now();
            this.log(`reading ${hashOf(this.url)} for pool ${this.pool}`);
            this._resolveReady(this);
        } else if (this.state === 'reconnecting') {
            this.state = 'live';
            this.reconnectedAt = Date.now();
            const info = { forLag: this.reconnectingForLag === true, gapSec: (this.reconnectedAt - this.lostSince!) / 1000 };
            // Drop the old connection's tail: a fresh leg must never join before this boundary,
            // even if both connections arrived inside joinWindowMs (or the cut was mid-packet).
            this.chunks = [];
            this.bytes = 0;
            this.log(`reconnected after ${Math.round(info.gapSec * 10) / 10}s`);
            for (const sub of [...this.subs]) sub.emit('reconnected', info);
            this.lostSince = null;
        }
    }

    onData(chunk: Buffer): void {
        const now = Date.now();
        this.bytesIn += chunk.length;
        this.connBytes += chunk.length;
        this.flowedMs += Math.min(now - this.lastByteAt, chunk.length / tuning.flowBytesPerMs);
        this.lastByteAt = now;
        const wasMeasured = this.pace.measured;
        if (wasMeasured) this.learningWorst = Math.max(this.learningWorst, this.pace.observe(now));
        this.pace.onChunk(chunk, now);
        if (!wasMeasured && this.pace.measured) this.learningAt = now;
        this.chunks.push({ buf: chunk, at: now });
        this.bytes += chunk.length;
        const keepMs = Math.max(tuning.bufferMs, tuning.joinLookbackMs);
        while (this.chunks.length > 1 && (this.bytes > tuning.bufferBytes || now - this.chunks[0]!.at > keepMs)) {
            this.bytes -= this.chunks.shift()!.buf.length;
        }
        for (const sub of [...this.subs]) sub.deliver(chunk);
        const loop = this.loop && this.loop.push(chunk);
        if (loop && !this.loopDeciding) this.onLoop(loop);
        else if (this.looping && this.looping.note && this.loop && !this.loopDeciding && !this.loop.stillRepeating()) this.loopEnded();
    }

    /**
     * #324: the provider is sending the same clip again and again with fresh timestamps. Only when the
     * channel has somewhere else to go (another provider's feed that is not quarantined and can be
     * admitted without disturbing anybody, or the relay's standby): reconnecting would bring the same,
     * so the feed ends at once as lost for the provider's sake. Every subscriber ends with `repeating`
     * and a provider reason, which drives the failover a dead feed takes (sessions: the relay's standby
     * or next provider, else the client's re-resolve, with the channel quarantined there; recordings:
     * their backup provider). With nowhere to go the looping feed plays on (D-60's spirit): said once in
     * the log and on Status, nothing ended or quarantined, and asked again at the next detection.
     */
    onLoop(found: LoopVerdict): void {
        if (this.closed || this.loopDeciding) return;
        this.loopDeciding = true;
        // Remembered whatever happens next: another provider's loop check must not send its play here.
        try { providerRouting.noteRepeating(this.providerId, this.channelKey); } catch (e) { /* observation only */ }
        const viewer = [...this.subs].find(s => s.info.purpose === 'viewer' && s.info.owner);
        // Every viewer on the feed must be admitted elsewhere (Opus #324): ending it ends them all.
        const owners = [...new Set([...this.subs].filter(s => s.info.purpose === 'viewer').map(s => s.info.owner || null))];
        this.otherFeed(owners).then((other) => {
            this.loopDeciding = false;
            if (this.closed) return;
            const who = this.providerName || 'the provider';
            const period = Math.round(found.periodSec * 10) / 10;
            const what = `${who} is repeating the same ${period} s clip${this.channel ? ` on "${this.channel}"` : ''} ` +
                `(identical for ${found.runSec} s, ${found.keyframes} key frames a pass, sound: ${found.audio})`;
            const note = other ? null : `${who} is repeating the same ${Math.round(found.periodSec)} s clip; no other provider for this channel`;
            this.looping = { periodSec: found.periodSec, runSec: found.runSec, audio: found.audio, at: Date.now(), note };
            if (other) {
                this.loop = null;
                this.log(`${what}; ending the feed (${other.providerName || 'another provider'} can take over)`);
                this.close(`${who} kept repeating the same ${Math.round(found.periodSec)} s clip`, { providerReason: true, reason: 'repeating', periodSec: found.periodSec });
                return;
            }
            if (!this.loopKeptNoted) {
                this.loopKeptNoted = true;
                this.log(`${what}; no other provider for this channel: it plays on`);
                try {
                    playbackEvents.record({ type: 'relay', owner: viewer ? viewer.info.owner : null, channel: this.channel,
                        provider: this.providerName, reason: `repeating: ${note}` });
                } catch (e) { /* observation only */ }
            }
            for (const sub of [...this.subs]) if (sub.endOnLoop) sub.finish('repeating', { providerReason: true, periodSec: found.periodSec });
            if (this.loop) this.loop.rearm(); // asked again once the same run has gone on one more period
        });
    }

    /** #324 (Opus): a loop that was played on has stopped: Status no longer says so, and a new one is said again. */
    loopEnded(): void {
        this.log(`${this.providerName || 'the provider'} is no longer repeating the same clip${this.channel ? ` on "${this.channel}"` : ''}`);
        this.looping = null;
        this.loopKeptNoted = false;
    }

    /** #324: another feed of this channel that could take over now, or null (none, or the channel is not known). */
    async otherFeed(owners: Owner[]): Promise<Candidate | null> {
        if (!this.channelRef) return null;
        // Codex #324 high: a candidate counts only if every reader here would really use it - each subscription may
        // carry `loopFilter(candidate)`: the relay's (not a provider it found unusable), a recording's (its route, a
        // connection it may take). One reader with nowhere to go keeps the feed for all.
        const filters = [...this.subs].map(s => s.loopFilter).filter((f): f is (candidate: Candidate) => boolean => typeof f === 'function');
        const usable = (c: Candidate): boolean => filters.every(f => { try { return f(c) === true; } catch (e) { return false; } });
        try {
            const settings = await db.settings.get();
            return await providerRouting.otherFeedFor({ channelRef: this.channelRef, ingestKey: this.key, owners, usable }, settings);
        } catch (err: any) {
            this.log(`could not look for another provider (${err && err.code ? err.code : 'an error'})`);
            return null;
        }
    }

    /**
     * #332: a connection that delivered has ended. Short and at a blank picture's rate it adds to the run
     * (feedPlaceholder.mts), anything else ends the run; a whole run ends the feed as the provider's placeholder (and
     * returns true: no reconnect, the next would bring the same).
     */
    judgeConnection(): boolean {
        if (!tuning.placeholderCheck || this.connStartAt === null) return false;
        const conn = { bytes: this.connBytes, wallMs: Date.now() - this.connStartAt, mediaSec: this.pace.measured ? this.pace.media : 0 };
        const run = placeholderRule.nextRun(this.placeholderRun, conn, { height: this.feedHeight, shortMs: tuning.placeholderShortMs });
        if (run === 1) this.placeholderRunStart = this.connStartAt;
        if (run > 0) this.shortLowSeen = true;
        this.placeholderRun = run;
        if (!placeholderRule.isPlaceholderRun(run)) return false;
        const kbps = Math.round(placeholderRule.connectionKbps(conn));
        this.endAsPlaceholder(`${run} connections in a row each ended within ${Math.round(tuning.placeholderShortMs / 1000)} s, the last after ` +
            `${Math.round(conn.wallMs / 100) / 10} s at ${kbps} kbps`, this.placeholderRunStart);
        return true;
    }

    /**
     * #332: the provider is sending its placeholder, not the channel. The feed ends at once for the provider's sake, every
     * reader with `placeholder` (a provider reason: the dead-feed failover, the client's re-resolve, a recording's next
     * try), and the (provider, channel) is quarantined for providerRouting.PLACEHOLDER_MS (3 min: the slate comes and
     * goes), never counted toward the provider's breaker. Ended whether or not the channel has somewhere else to go: a
     * still slate is not the channel (a viewer is told so, a recording keeps trying: D-59). `since`: when the placeholder
     * began (the run's first connection), or null when not known (a blank verdict).
     */
    endAsPlaceholder(detail: string, since: number | null = null): boolean {
        if (this.closed) return false;
        try { providerRouting.notePlaceholder(this.providerId, this.channelKey); } catch (e) { /* observation only */ }
        const who = this.providerName || 'the provider';
        this.placeholder = { at: Date.now(), detail };
        this.log(`${who} is sending a placeholder${this.channel ? ` on "${this.channel}"` : ''} (${detail}); ending the feed`);
        const viewer = [...this.subs].find(s => s.info.purpose === 'viewer' && s.info.owner);
        try {
            playbackEvents.record({ type: 'relay', owner: viewer ? viewer.info.owner : null, channel: this.channel,
                provider: this.providerName, reason: `placeholder: ${who} is sending a still placeholder, not the channel` });
        } catch (e) { /* observation only */ }
        this.close(`${who} is sending a placeholder, not the channel`, { providerReason: true, reason: 'placeholder', placeholderSince: since });
        return true;
    }

    /**
     * #332: a reader's 20 s picture check found the feed blank (transcodeSession.checkPicture). When the feed has had a
     * short low-rate connection, or the picture has the placeholder's shape, it is the placeholder: ended as one (true).
     */
    noteBlank({ width = null, height = null, fps = null, kbps = null }: placeholderRule.Picture & { kbps?: number | null } = {}): boolean {
        if (!tuning.placeholderCheck || this.closed) return false;
        if (!placeholderRule.blankIsPlaceholder({ shortLowSeen: this.shortLowSeen, width, height, fps })) return false;
        return this.endAsPlaceholder(`a blank picture${kbps !== null ? ` at ${kbps} kbps` : ''}` +
            (this.shortLowSeen ? ' after a short low-rate connection' : ' with the placeholder\'s shape'), null);
    }

    /** #332: a reader knows the picture's height (the blank threshold depends on it). */
    noteHeight(height: unknown): void {
        const h = Number(height);
        if (Number.isFinite(h) && h > 0) this.feedHeight = h;
    }

    /** A connection that never delivered MPEG-TS: refuse the ingest at its start, else keep reconnecting. */
    connectFailed(why: string, providerReason: boolean): void {
        if (this.closed) return;
        if (this.state === 'connecting') return this.refuse(why, providerReason);
        this.onUpstreamGone(why);
    }

    refuse(why: string, providerReason = false, extra: { finite?: boolean } = {}): void {
        this.log(`not used: ${why}`);
        const err = Object.assign(new Error(`Shared ingest not used: ${why}`), { providerReason, ingestRefused: true }, extra);
        this._rejectReady(err);
        this.close(why, { providerReason });
    }

    /** The connection is gone after it had delivered: reconnect (backing off) for up to reconnectMs, then fail. */
    onUpstreamGone(why: string, forLag = false): void {
        if (this.closed) return;
        if (this.state === 'live' && this.judgeConnection()) return;
        if (this.state === 'live') {
            this.learn(Date.now());
            lagLimit.flush(this.lagLimit);
            this.learningAt = null;
            if (Math.min(this.flowedMs, this.pace.measured ? this.pace.media * 1000 : Infinity) >= tuning.steadyMs) this.backoffStep = 0;
            this.state = 'reconnecting';
            this.reconnectingForLag = forLag;
            this.lostSince = Date.now();
            this.log(`lost the stream (${why}); reconnecting`);
        }
        const elapsed = Date.now() - this.lostSince!;
        if (elapsed >= tuning.reconnectMs) return this.fail(why);
        const delay = tuning.backoffMs[Math.min(this.backoffStep, tuning.backoffMs.length - 1)]!;
        this.reconnects++;
        this.backoffStep++;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
            if (this.closed) return;
            if (Date.now() - this.lostSince! >= tuning.reconnectMs) return this.fail(why);
            this.connect(this.url, 0);
        }, Math.min(delay, Math.max(0, tuning.reconnectMs - elapsed)));
        this.retryTimer.unref?.();
    }

    checkStall(): void {
        const now = Date.now();
        // I1 (0230): the timeout on the request ends when its headers arrive, so these deadlines
        // are absolute. Not ready in time: refused, and every caller waiting for it settles.
        if (this.state === 'connecting') {
            if (now - this.startedAt < tuning.firstBytesMs) return;
            this.dropRequest();
            return this.refuse(`no MPEG-TS within ${Math.round(tuning.firstBytesMs / 1000)}s`, true);
        }
        // A reconnect that has headers but no MPEG-TS gives up at the same bound as one refused.
        if (this.state === 'reconnecting') {
            if (this.lostSince && now - this.lostSince >= tuning.reconnectMs) {
                this.dropRequest();
                this.fail(`no MPEG-TS again within ${Math.round(tuning.reconnectMs / 1000)}s`);
            }
            return;
        }
        if (this.state !== 'live' || !this.lastByteAt) return;
        // R7 (FR-8): judged by how far the feed has fallen behind real time, not by a pause in bytes.
        const behind = this.pace.observe(now);
        if (this.pace.measured) this.worstBehind = Math.max(this.worstBehind ?? 0, behind);
        this.learn(now, behind);
        const limitMs = this.pace.measured ? (this.lagLimit?.limitMs ?? lagLimit.baseOf(tuning.behindMs)) : tuning.behindMs;
        if (behind * 1000 > limitMs) {
            if (this.pace.measured) { this.lagReconnects++; lagLimit.lag(this.lagLimit); }
            const req = this.request;
            this.request = null; // its late events are ignored
            try { req && req.destroy(); } catch (e) { /* gone */ }
            this.onUpstreamGone(this.pace.measured ? `${Math.round(behind)}s behind real time` : `no data for ${Math.round(behind)}s`, this.pace.measured);
        }
    }

    // Called on the watchdog clock, with the peak seen between ticks (onData observes before
    // a catch-up burst). Never credit a reconnect, offline time, or a connection without PCR.
    learn(now: number, behind = this.pace.observe(now)): void {
        if (this.state === 'live' && this.pace.measured && this.learningAt !== null) {
            lagLimit.observe(this.lagLimit, Math.max(0, now - this.learningAt), Math.max(behind, this.learningWorst), now);
        }
        this.learningAt = now;
        this.learningWorst = 0;
    }

    dropRequest(): void {
        const req = this.request;
        this.request = null; // its late events are ignored
        try { req && req.destroy(); } catch (e) { /* gone */ }
    }

    /** Upstream could not be had back: every subscriber ends, with the provider to blame. */
    fail(why: string): void {
        this.log(`gave up: ${why}`);
        this.close(why, { providerReason: true, reason: 'upstream-lost' });
    }

    /**
     * A new subscriber, starting at the join point. The subscriber that opened this ingest
     * (`fromStart`) starts at the first PAT the connection brought, so it gets what a connection of
     * its own would have (nothing has been dropped yet). Any other is handed the newest complete PAT
     * and PMT before the newest video key frame of the last joinLookbackMs, then the stream from that
     * key frame's first packet (#3: a copy session's ffmpeg copies audio at once and video from a key
     * frame, and a play that starts out of step stays so on AVPlayer). If none can be found, or that
     * backlog is over the slow-consumer limit, it starts at the last PAT in the buffer's final 2 s, as
     * before; if that too is over the limit (#309: sparse PATs, a burst), at the next PAT the feed
     * sends. A backlog is handed over before the reader can read, so it is not counted as lag (#309:
     * a 25 Mb/s feed with key frames 4 s apart still joins on a key frame).
     */
    subscribe(info: ReaderInfo = {}, { fromStart = false }: { fromStart?: boolean } = {}): Subscription {
        const sub = new Subscription(this, info);
        clearTimeout(this.lingerTimer!);
        this.lingerTimer = null;
        this.subs.add(sub);
        const now = Date.now();
        if (fromStart && this.bytes === this.bytesIn) {
            const joined = Buffer.concat(this.chunks.map(c => c.buf));
            const at = firstPatOffset(joined);
            // The same budget as a joiner's (#309); over it, the opener joins as any other reader.
            if (at < 0 || joined.length - at <= tuning.slowBytes) {
                if (at >= 0) sub.deliverBacklog([joined.subarray(at)]);
                return sub;
            }
        }
        const lookFrom = now - tuning.joinLookbackMs;
        const window = this.chunks.filter(c => c.at >= lookFrom).map(c => c.buf);
        if (window.length) {
            const joined = Buffer.concat(window);
            const key = keyframeJoin(joined);
            const backlog = key.at >= 0 ? key.tables!.length * TS_PACKET + joined.length - key.at : 0;
            if (key.at >= 0 && backlog <= tuning.slowBytes) {
                // Copies: a subarray would keep the whole look-back window alive while the reader reads.
                sub.deliverBacklog([Buffer.concat(key.tables!.map(o => joined.subarray(o, o + TS_PACKET))), Buffer.from(joined.subarray(key.at))]);
                return sub;
            }
            // Once per feed for each kind of fallback: the stream gave no key frame, or it was too far back.
            const big = key.at >= 0;
            this.joinFallbacksLogged = this.joinFallbacksLogged || new Set();
            if (!this.joinFallbacksLogged.has(big)) {
                this.joinFallbacksLogged.add(big);
                this.log(big
                    ? `a reader joined at the newest PAT: the backlog from the newest key frame (${(backlog / 1048576).toFixed(1)} MB) is over the slow-reader limit`
                    : `a reader joined at the newest PAT: ${key.reason} in the last ${Math.round(tuning.joinLookbackMs / 1000)}s`);
            }
        }
        const tailFrom = now - tuning.joinWindowMs;
        const tail = this.chunks.filter(c => c.at >= tailFrom).map(c => c.buf);
        if (tail.length) {
            const joined = Buffer.concat(tail);
            const at = lastPatOffset(joined);
            if (at >= 0 && joined.length - at <= tuning.slowBytes) sub.deliverBacklog([Buffer.from(joined.subarray(at))]);
            else if (at >= 0) {
                // #309: over the same budget (sparse PATs, a burst), handing it over would end the
                // reader here, before its consumer listens. It waits for the feed's next PAT instead.
                sub.waitForPat();
                this.joinFallbacksLogged = this.joinFallbacksLogged || new Set();
                if (!this.joinFallbacksLogged.has('wait')) {
                    this.joinFallbacksLogged.add('wait');
                    this.log(`a reader waits for the next PAT: the backlog from the newest PAT (${((joined.length - at) / 1048576).toFixed(1)} MB) is over the slow-reader limit`);
                }
            }
        }
        return sub;
    }

    drop(sub: Subscription): void {
        if (!this.subs.delete(sub) || this.closed) return;
        if (this.subs.size === 0) {
            clearTimeout(this.lingerTimer!);
            this.lingerTimer = setTimeout(() => { if (this.subs.size === 0) this.close('nobody is watching'); }, tuning.lingerMs);
            this.lingerTimer.unref?.();
        }
    }

    /** The takeover that was closing it leaves it open. */
    keep(): void {
        if (!this.retiring) return;
        this.retiring = false;
        this.emit('kept');
    }

    /** Close the reader; subscribers still on it end with `reason`. */
    close(why: string, { providerReason = false, reason = 'closed', periodSec = null, placeholderSince = null }: EndOptions & { reason?: string } = {}): void {
        if (this.closed) return;
        // I1 (0230): callers still waiting for the first bytes settle now. Closed for the provider's
        // sake it is a refusal; otherwise (released, shutdown) it is a cancellation, which a caller
        // must not answer with a connection of its own.
        if (this.state === 'connecting') {
            this._rejectReady(Object.assign(new Error(`Shared ingest closed before it started: ${why}`),
                providerReason ? { ingestRefused: true, providerReason: true } : { ingestCancelled: true, providerReason: false }));
        }
        this.learn(Date.now());
        lagLimit.flush(this.lagLimit);
        lagLimit.release(this.lagLimit);
        this.closed = true;
        this.state = 'closed';
        clearInterval(this.stallTimer);
        clearTimeout(this.lingerTimer!);
        clearTimeout(this.retryTimer);
        if (this.request) { try { this.request.destroy(); } catch (e) { /* gone */ } }
        for (const sub of [...this.subs]) sub.finish(reason, { providerReason, periodSec, placeholderSince });
        this.subs.clear();
        this.chunks = [];
        this.bytes = 0;
        if (registry.get(this.key) === this) registry.delete(this.key);
        history.unshift({ ...this.describe(), endedAt: Date.now(), why });
        history.length = Math.min(history.length, 10);
        this.emit('closed', { why, providerReason });
        this.foldWorst();
        this.log(`closed (${why}); most behind real time ${this.worstBehind === null ? 'not measured' : `${Math.round(this.worstBehind * 10) / 10}s`}`);
        if (this.worstBehind !== null && this.liveAt) {
            try {
                feedLag.record({ channel: this.channel, channelKey: this.channelKey, providerId: this.providerId, providerName: this.providerName, startedAt: this.liveAt,
                    worstBehindSec: this.worstBehind, reconnects: this.reconnects, lagReconnects: this.lagReconnects, why });
            } catch (err: any) { console.warn(`[Ingest ${this.id}] feed lag not recorded: ${err.message}`); }
        }
    }

    /** Fold the current connection's worst lag into the ingest's (before a reset, and at the end). */
    foldWorst(): void {
        if (this.pace.measured) this.worstBehind = Math.max(this.worstBehind ?? 0, this.pace.maxDeficit);
    }

    describe() {
        const seconds = Math.max(1, (Date.now() - this.startedAt) / 1000);
        return {
            id: this.id, pool: this.pool, providerId: this.providerId, state: this.state,
            subscribers: [...this.subs].map(s => ({ purpose: s.info.purpose || null, backlogBytes: s.readableLength })),
            bufferBytes: this.bytes, kbps: Math.round(this.bytesIn * 8 / seconds / 1000), reconnects: this.reconnects,
            startedAt: this.startedAt,
            limitSec: (this.lagLimit?.limitMs ?? lagLimit.baseOf(tuning.behindMs)) / 1000,
            // R7: how far behind real time the feed is now, and the most it has been (Status).
            behindSec: Math.round(this.pace.deficit() * 10) / 10,
            maxBehindSec: Math.round(Math.max(this.worstBehind ?? 0, this.pace.measured ? this.pace.maxDeficit : 0) * 10) / 10,
            // #324: the clip's length when it ended for repeating one, else null.
            repeatingSec: this.looping ? this.looping.periodSec : null,
            // #324: why a looping feed plays on ("... no other provider for this channel"), else null.
            repeatingNote: this.looping ? this.looping.note : null
        };
    }
}

// #324 (Opus review): the channel a stream plays, by ingest key, as the route and the relay last named it. The session's
// ingestSource is rebuilt field by field in playbackStrategy (a probe from a stored profile never passes ours on), so
// the channel reaches the ingest from here too. Bounded: the oldest is forgotten past CHANNEL_REFS.
const CHANNEL_REFS = 500;
const channelRefs = new Map<string, ChannelRef>(); // ingest key -> { sourceId, channelId }
function rememberChannel(key: string, ref: ChannelRef | null): void {
    if (!ref) return;
    channelRefs.delete(key);
    channelRefs.set(key, ref);
    while (channelRefs.size > CHANNEL_REFS) channelRefs.delete(channelRefs.keys().next().value!);
}

/**
 * Subscribe to (pool, url): joins a live ingest, or starts one. Resolves with the Subscription
 * once the stream is confirmed MPEG-TS; rejects (`ingestRefused`) when it is not, or the provider
 * refuses the first connection - the caller then uses its usual path.
 */
async function subscribe({ pool, url, userAgent, providerId = null, purpose = null, owner = null, channel = null, providerName = null, channelKey = null, channelRef = null, height = null,
    deadlineAt = null, signal = null, joinOnly = null, schedule = null }: SubscribeOptions): Promise<Subscription> {
    const key = keyOf(pool, url);
    channelRef = channelRef || channelRefs.get(key) || null;
    let ingest = registry.get(key);
    let opened = false;
    // #371: `joinOnly` (an ingest id: a relay's planned renewal) joins that very ingest, live, or nothing: never one opened
    // in its place, and the caller never reads the URL itself instead.
    const joinGone = () => Object.assign(new Error('Shared ingest not used: the feed to join has gone'), { ingestJoinGone: true, providerReason: false });
    if (joinOnly !== null && (!ingest || ingest.closed || (ingest.retiring && purpose !== 'recording') || ingest.id !== joinOnly)) throw joinGone();
    if (ingest && !ingest.closed && ingest.retiring) {
        // A recording that was let in to join it before the takeover keeps it: closed under it, it would lose its footage.
        // Anybody else here has a connection of their own coming, and opens it once this one has closed.
        if (purpose === 'recording') ingest.keep();
        else { await retired(ingest, deadlineAt, signal); ingest = registry.get(key); }
    }
    if (!ingest || ingest.closed) {
        closeIdleInPool(pool, key); // a lingering connection in this pool would make this one a second
        ingest = new Ingest({ key, pool, url, userAgent, providerId, channel, providerName, channelKey, channelRef });
        registry.set(key, ingest);
        ingest.start();
        opened = true;
    }
    const waiting = { schedule };
    if (purpose === 'recording') ingest.recordingWaits.push(waiting);
    ingest.waiters++;
    let timer: NodeJS.Timeout | null = null;
    let onAbort: (() => void) | null = null;
    try {
        if (!deadlineAt && !signal) await ingest.ready;
        else {
            // Codex (#348): a resolve's deadline, or the caller giving up (`signal`: its session was removed), cuts this
            // wait. The waiter goes, and a connection still connecting that no reader or other waiter needs is closed now,
            // before the caller gives its lease back or leaves the registry (nothing would count it any more).
            await Promise.race([ingest.ready, new Promise((_, reject) => {
                if (deadlineAt) {
                    timer = setTimeout(() => reject(Object.assign(new Error('Shared ingest not used: the resolve deadline passed'),
                        { resolveDeadline: true, providerReason: true, cut: 'the resolve deadline passed' })), Math.max(0, deadlineAt - Date.now()));
                }
                if (signal) {
                    onAbort = () => reject(Object.assign(new Error('Shared ingest not used: its reader stopped'),
                        { ingestCancelled: true, providerReason: false, cut: 'its reader stopped' }));
                    if (signal.aborted) onAbort();
                    else signal.addEventListener('abort', onAbort, { once: true });
                }
            })]);
        }
    } catch (err: any) {
        if (err.cut) {
            ingest.waiters--;
            if (!ingest.closed && ingest.state === 'connecting' && ingest.waiters === 0 && ingest.subs.size === 0) {
                ingest.close(`nobody waits for it any more (${err.cut})`);
            }
            ingest.waiters++; // balanced by the finally
        // #510: closed under a reader that was only let in to join it: the feed has gone, and the reader is asked about again.
        } else if (err.ingestCancelled && joinOnly !== null) throw joinGone();
        throw err;
    } finally {
        clearTimeout(timer!);
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        ingest.recordingWaits = ingest.recordingWaits.filter(w => w !== waiting);
        ingest.waiters--;
    }
    if (ingest.closed && joinOnly !== null) throw joinGone();
    if (ingest.closed) throw Object.assign(new Error('Shared ingest not used: it closed'), { ingestRefused: true, providerReason: true });
    ingest.channel ??= channel;
    ingest.channelRef ??= channelRef;
    ingest.providerName ??= providerName;
    ingest.noteHeight(height);
    return ingest.subscribe({ purpose, owner, schedule }, { fromStart: opened });
}

/**
 * The `ingestSource` a live channel's candidate is read through, or null: the switch is off, or it
 * is not an http(s) stream. One rule for a play's first start and a relay's later legs (R7).
 * `channelRef` ({ sourceId, channelId }, #324): the channel played, to look for another provider of it.
 */
function sourceFor(candidate: SourceCandidate | null | undefined, settings: Pick<Settings, 'userAgentCustom' | 'userAgentPreset'> & Partial<Settings>, channelRef: ChannelRef | null = null): IngestSource & { key: string } | null {
    if (!enabled(settings) || !candidate || !/^https?:/i.test(String(candidate.url || ''))) return null;
    const pool = streamCoordinator.poolOf(candidate.providerId);
    rememberChannel(keyOf(pool, candidate.url), channelRef || candidate.channelRef || null);
    return { pool, url: candidate.url, userAgent: db.getUserAgent(settings), providerId: candidate.providerId ?? null,
        key: keyOf(pool, candidate.url), channelKey: candidate.channelKey ?? null, channel: candidate.channelName ?? null, providerName: candidate.providerName ?? null,
        channelRef: channelRef || candidate.channelRef || null };
}

/** A live ingest for (pool, url), or null - joining one needs no new provider connection. */
function liveFor(pool: Pool, url: Url): Ingest | null {
    const ingest = registry.get(keyOf(pool, url));
    return ingest && !ingest.closed && !ingest.retiring && ingest.state !== 'connecting' ? ingest : null;
}

/** Ingests in `pool` with nobody reading them (lingering): connections nobody needs. */
function idleInPool(pool: Pool): Ingest[] {
    return [...registry.values()].filter(i => !i.closed && i.pool === pool && i.subs.size === 0 && i.waiters === 0);
}

/** Ingests in `pool` read only by a relay's renewal pins (its session retired while backups are tried): still a connection. */
function pinnedInPool(pool: Pool): Ingest[] {
    return [...registry.values()].filter(i => !i.closed && i.pool === pool && i.subs && i.subs.size > 0
        && [...i.subs].every(s => s.info && s.info.purpose === 'renewal-pin'));
}

/** Does the ingest with this key hold a connection in `pool` now (open, past connecting)? */
function holdsConnection(key: string, pool: Pool): boolean {
    return [...registry.values()].some(i => !i.closed && !i.retiring && i.key === key && i.pool === pool && i.state !== 'connecting');
}

/** The id of the open ingest with this key, or null: what a reader admitted to join it is held to (`joinOnly`). */
function openId(key: string): number | null {
    const i = registry.get(key);
    return i && !i.closed && !i.retiring ? i.id : null;
}

/** A takeover begins on this feed: from this tick nobody joins it, while its readers are ended one after the other. */
function retire(key: string): void {
    const i = registry.get(key);
    if (i && !i.closed) i.retiring = true;
}

/** The takeover is over (or failed): a feed it marked that is still open can be joined again. */
function unretire(key: string): void {
    const i = registry.get(key);
    if (i && !i.closed) i.keep();
}

/**
 * Its readers have been ended: close it, unless a recording took it up meanwhile (`force`: that one was given up too).
 * True when its connection is gone; false when it was kept, and still holds one.
 */
function closeRetired(key: string, why: string, { force = false }: { force?: boolean } = {}): boolean {
    const i = registry.get(key);
    if (!i || i.closed) return true;
    if (!force && (!i.retiring || recordingReads(i))) { i.keep(); return false; }
    i.close(why);
    return true;
}

/** Every recording on an open feed, from the moment it asks for it: the recordings list names it only once it captures. */
function recordingStarts(): RecordingStart[] {
    return [...registry.values()].filter(i => !i.closed).flatMap(i => [...(i.recordingWaits || []), ...[...i.subs].map(s => s.info)]
        .flatMap(r => (r?.schedule ? [{ schedule: r.schedule, key: i.key, providerId: i.providerId }] : [])));
}

const recordingReads = (i: Ingest): boolean => !!i.recordingWaits?.length || [...i.subs].some(s => s.info && s.info.purpose === 'recording');

/** Does anybody but one probe read or wait for this feed that the coordinator cannot see by its key: a recording's start, a wait to connect? */
function readByOthers(key: string): boolean {
    const i = registry.get(key);
    return !!i && !i.closed && (recordingReads(i) || (i.state === 'connecting' && i.waiters > 1));
}

/** Settles once a retiring feed has closed (or was kept); cut short as any wait for a feed is. */
function retired(i: Ingest, deadlineAt: number | null, signal: AbortSignal | null): Promise<void> {
    return new Promise((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const end = (err?: Error) => {
            clearTimeout(timer);
            i.off('closed', onEnd); i.off('kept', onEnd);
            signal?.removeEventListener('abort', onAbort);
            if (err) reject(err); else resolve();
        };
        const onEnd = () => end();
        const onAbort = () => end(Object.assign(new Error('Shared ingest not used: its reader stopped'), { ingestCancelled: true, providerReason: false }));
        i.once('closed', onEnd); i.once('kept', onEnd);
        if (deadlineAt) {
            timer = setTimeout(() => end(Object.assign(new Error('Shared ingest not used: the resolve deadline passed'), { resolveDeadline: true, providerReason: true })),
                Math.max(0, deadlineAt - Date.now()));
        }
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** Close this feed now if nobody reads it or waits for it (its only reader was cancelled): no linger. True when it is gone. */
function closeIfIdle(key: string, why: string): boolean {
    const i = registry.get(key);
    if (i && !i.closed && i.subs.size === 0 && i.waiters === 0) i.close(why);
    return !i || !!i.closed;
}

/** Close the idle ingests of a pool (another connection is about to be opened there), except `keepKey`. */
function closeIdleInPool(pool: Pool, keepKey: string | null = null): void {
    for (const i of idleInPool(pool)) if (i.key !== keepKey) i.close('its connection is needed');
}

/** Close one ingest by key, now (no linger). */
function closeKey(key: string, why = 'released'): void {
    const i = registry.get(key);
    if (i) i.close(why);
}

function list() { return [...registry.values()].filter(i => !i.closed).map(i => i.describe()); }
function status() { return { ingests: list(), recent: history.slice(0, 5) }; }
function closeAll(why = 'shutdown'): void { for (const i of [...registry.values()]) i.close(why); }

export type { Ingest, Subscription };
export { enabled, sourceFor, subscribe, liveFor, idleInPool, pinnedInPool, holdsConnection, openId, retire, unretire, closeRetired, recordingStarts, readByOthers, closeIfIdle, closeIdleInPool, closeKey, list, status, closeAll, keyOf, looksLikeTs, firstPatOffset, lastPatOffset, tuning,
    registry as _registry }; // _registry: a test seam only (tests plant and inspect ingests); no module reads it
