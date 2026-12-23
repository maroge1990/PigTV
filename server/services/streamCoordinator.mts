/**
 * Stream coordinator.
 *
 * The provider allows a limited number of concurrent connections — one, in the
 * common case — and both live viewing and recording want it. With a single
 * browser that conflict was rare enough to ignore. With a phone and a TV it
 * stops being theoretical, and the failure is miserable to diagnose from the
 * client: a channel that simply refuses to play, for no stated reason.
 *
 * So the rule lives here rather than in each client, and every answer carries
 * its reason.
 *
 * The policy:
 *
 *   - A recording beats a viewer who is not really there. A session that has
 *     not fetched anything recently is a closed laptop, not a person.
 *   - A recording asks a live viewer once, and only once. Nagging is worse
 *     than missing the first few minutes.
 *   - Declining does not cancel the recording: it waits, and starts the moment
 *     playback stops, marked partial with the missing span recorded.
 *   - Starting live TV while recording requires explicit confirmation, and
 *     confirming keeps what has been captured so far.
 *   - Starting live TV while *another device* is watching does too. A device
 *     replaces its own earlier stream without asking (it can only watch one
 *     thing), and an abandoned stream is reclaimed silently, so the question
 *     is only ever put when a person really is on the other end.
 *
 * Provider pools (0173, multi-provider P5). With backup providers
 * configured, every provider has its own connections, so every rule above is
 * applied per provider: a viewer or recording asking for provider B counts,
 * reclaims and asks about B's streams and B's recordings only. A stream or
 * recording belongs to the pool of its `providerId` (a source id); a backup is its
 * own pool, and everything else - the primary, any other non-backup source, and a
 * bare-url resolve with no source (providerId null) - is the primary's pool, which
 * is exactly today's single pool. With no backup configured there is only that
 * pool and nothing here behaves differently from before.
 *
 * Sources that are the same account (0181: the same server origin and login, see
 * accountKey.js) share one pool, whatever they are called: the provider counts one
 * connection for both, so a backup with the primary's login counts in the primary's
 * pool, two such backups in the lower id's, and the pool's limit is the lowest
 * effective limit among them.
 *
 * Leases (R11). Every rule above counts the sessions that exist. But a viewer is
 * admitted, then resolve spends seconds probing the stream before its session is
 * registered, and in that gap a second contender (another device, a recording that
 * has just come due, a relay's standby) sees the connection as free and is admitted
 * too: the provider then sees one connection more than it allows. So the decision
 * that admits somebody also takes a LEASE on the connection, in the same tick,
 * before anything is awaited. A lease is { id, providerId, pool, owner, purpose
 * ('viewer' | 'recording' | 'standby' | 'warm'), createdAt, expiresAt, sessionId,
 * onReclaim }. While it is unbound it counts in its pool like the session it will
 * become; bind() hands the count over to the session (never both), and it is
 * released on a failed probe, a cancel or a departure. One that nobody released
 * expires after LEASE_TTL_MS with a warning, so a bug can never leak a connection.
 * Recordings bind to the recording (the schedule's row is what listActive() counts),
 * and a lease already listed there is not counted twice.
 *
 * An unbound standby or warm lease is as reclaimable as the session it will be: a
 * viewer that arrives during its probe takes the connection and the lease's
 * onReclaim tells its owner to stop. The probe itself is cancelled, and the lease counts
 * until it has closed its connection (beginReading), so the newcomer never opens a second
 * one beside it. tryReserveFree() is the way for work that must
 * never disturb anybody (a standby, a warm channel) to take a connection: a lease
 * only when one is free right now, atomically, else null.
 *
 * Warm (R11, off by default; services/channelWarming.mts): a session started for the
 * channel a viewer is likely to play next, on a connection nobody wants. Like a
 * standby it is abandoned from the start, and it is the FIRST thing reclaimed (before
 * a standby): unasked and silently, no prompt, no terminal-status note, and it never
 * displaces a recording or a viewer - it is only ever started on a free connection.
 */

import * as transcodeSession from './transcodeSession.mts';
import * as recordingWindowModule from './recordingWindow.mts';
import * as sqlite from '../db/sqlite.mts';
import * as db from '../db.mts';
import { accountKeyFor } from './accountKey.mts';
import * as ingest from './ingest.mts';
import * as accounts from './providerAccounts.mts';
import * as channelWarming from './channelWarming.mts';
import type { Settings, Source } from '../db.mts';
import type { WindowRow } from './recordingWindow.mts';
const { recordingWindow } = recordingWindowModule;

/** An opaque owner key (ownerKey): `user:<id>` or `device:<id>`; null when the caller is not identified. */
export type Owner = string | null | undefined;
export type ProviderId = number | string | null | undefined;
/** 'primary', or the source id of a backup (or of another main provider). */
export type Pool = 'primary' | number;
type Purpose = 'viewer' | 'recording' | 'standby' | 'warm';
type SomeSettings = Partial<Settings>;

/** A schedule as a recording asks for its connection. */
export interface ScheduleRow {
    id: number; title?: string; channel_name?: string; program_start?: number; program_end?: number; pre_buffer_min?: number | null; post_buffer_min?: number | null;
    event_stop?: number | null; source_id?: number | string | null; channel_stable_id?: string | null; channel_item_id?: string | null;
}
/** A connection promised to a start in progress (R11). */
export interface Lease {
    id: string; providerId: number | string | null; pool: Pool; owner: string | null; relay: string | null; purpose: Purpose;
    createdAt: number; expiresAt: number; sessionId: string | null; recordingId: number | null; released: boolean;
    onReclaim: ((why: string) => void) | null; scheduleId: number | null; schedule: ScheduleRow | null;
    /** Told to give its connection up, which counts until what it is reading has closed. */
    reclaimed: boolean;
    /** What reads the provider on this lease now, before a session exists (beginReading), else null. */
    reading: { abort: AbortController; ended: Promise<void>; feedKey: string | null } | null;
    /** A starting recording's, while a viewer who may take it is being let in (admitViewer): over once that is decided. */
    contested?: Promise<void> | null;
}
/** A read under way on a lease: stop when `signal` aborts, and say `done` once nothing is open any more. */
export interface LeaseReading { signal: AbortSignal; done: () => void }
export interface LeaseOptions {
    owner?: Owner; onReclaim?: ((why: string) => void) | null; ttlMs?: number; schedule?: ScheduleRow | null; relay?: string | null;
}
type LeaseRef = Lease | string | null | undefined;
/** What holds a viewer's connection: a session, a lease that will become one, or a shared ingest with its sessions. */
export interface ActiveStream {
    id: string; type: string; url?: string | null; idleMs: number; paused?: boolean; startTime: number; owner: string | null; providerId: number | null;
    standby: boolean; warm: boolean; ingestKey?: string; lease?: Lease; members?: ActiveStream[]; recordIdleMs?: number; lingering?: boolean; pinned?: boolean;
}
/** A running recording, as recordingEngine.listActive gives it (or a recording's lease in its shape). */
export interface RunningRecording {
    id: number | string | null; title?: string; channel_name?: string; program_start?: number; program_end?: number; post_buffer_min?: number | null; event_stop?: number | null;
    providerId?: ProviderId; source_id?: number | string | null; ingestKey?: string | null; lease?: Lease; memberIds?: (number | string | null)[];
}
export interface Release { stream: ActiveStream; cause: string }
/** What is in a viewer's way, for the client to ask about. */
export interface Conflict {
    type: string; message: string; scheduleId?: number | string | null; title?: string | undefined; channelName?: string | undefined; endsAt?: number;
    streamId?: string; lastActiveSec?: number; providerId?: number | null;
}
export interface Verdict {
    allowed: boolean; release: Release[]; joining?: boolean;
    /** Not let in, because whoever asked left (ViewerRequest.cancelled) or its connection was given to someone else meanwhile. */
    cancelled?: boolean;
    /** The feed a joining viewer was let in for (ingest id; null: a recording names it but it is not open now, so there is nothing to join yet). It holds no lease, so it reads that feed or asks again. */
    joinId?: number | null; conflict?: Conflict; sacrificed?: (number | string | null)[]; closeIngests?: string[]; lease?: Lease;
}
export interface RecordingVerdict { allowed: boolean; reason: string; prompted?: boolean; lease?: Lease }
/** What a viewer asks for (requestForViewer). */
export interface ViewerRequest {
    force?: boolean; settings?: SomeSettings; owner?: Owner; providerId?: ProviderId; adopt?: string | null; joinIngest?: string | null;
    joinOnly?: boolean; spare?: Set<string> | null; relay?: string | null;
    /** Has whoever asked left meanwhile (admitViewer)? Then nothing more is released for them. */
    cancelled?: () => boolean;
}
interface Prompt { issuedAt: number; dueSince: number | null; declinedAt: number | null; paused?: boolean; schedule: ScheduleRow; providerId: number | string | null; key: string }
interface Directory {
    multi: boolean; primary: Source | null; backups: Map<Pool, Source>; poolOf?: Map<number, Pool>; merged?: Map<Pool, Source[]>;
}
/** `ordered`: every provider but the primary, in the order they claim an account. */
interface DirectoryRows { list: Source[]; multi: boolean; primary: Source | null; backups: Map<Pool, Source>; ordered: readonly Source[] }

// A session that has not asked for a segment in this long is assumed dead.
// Transcode sessions are polled continuously by a playing client, so silence
// is meaningful rather than merely quiet.
const DEFAULT_IDLE_TIMEOUT_SEC = 60;

// How far ahead of a recording the viewer is asked to give up the stream.
const DEFAULT_PROMPT_LEAD_MIN = 5;

// How long a viewer has to answer the "recording needs your stream" prompt,
// once the recording is actually due, before the recording takes the stream
// anyway (0158, Mark's decision). Not answering (the TV switched off while an
// Apple TV keeps streaming) used to mean the recording waited for the whole
// programme and was marked missed; an explicit "Keep watching" still waits,
// exactly as before.
const DEFAULT_PROMPT_TIMEOUT_MIN = 3;

// Prompts already issued, by schedule id. Cleared when the schedule resolves.
//
// issuedAt   when the prompt first existed at all - as early as announceUpcoming's
//            lead-time notice, up to recordingPromptLeadMin minutes before the
//            recording is actually due. Informational only.
// dueSince   when the recording FIRST became due and still found a live viewer in
//            its way (set inside requestForRecording, never
//            by announceUpcoming). This, not issuedAt, is what the timeout counts
//            from: a viewer who has had the early notice on screen for four minutes
//            has not been asked to give up their stream for four minutes, only warned
//            it is coming - the clock the task description means starts once the
//            recording actually needs it.
// declinedAt set once, by an explicit "Keep watching": today's wait-for-it-to-end
//            behaviour, unaffected by the timeout below.
// paused: not shown while its recording waits for something else (pausePrompt).
const prompts = new Map<number, Prompt>(); // scheduleId -> { issuedAt, dueSince, declinedAt, paused, schedule }

// Why a displaced client needs to be told, rather than left to guess.
//
// When a viewer is displaced its session is deleted, so its player sees a
// playlist or segment 404 - indistinguishable from an expired session or a
// stalled feed. A client that recovers from that by re-resolving will take the
// provider's only connection straight back off whoever just got it, and the
// two clients trade the stream back and forth. Owner equality cannot prevent
// it: two browsers signed in as the same person are both `user:<id>`.
//
// So a release performed to admit somebody else leaves a short-lived note that
// the session's own owner can read once, and stop instead of recovering.
//
// What is deliberately NOT recorded: who took the stream, their device, the
// channel, or the new session id. The record is the minimum that answers "was
// mine replaced, or did it just break" - anything more would leak one client's
// activity to another.
const terminalRecords = new Map<string, { owner: string; status: 'taken-over'; expiresAt: number }>(); // sessionId -> { owner, status, expiresAt }

// Long enough for a player with a full buffer to reach its first failed
// request and ask, short enough that the map stays small. Seconds, tunable.
// Read per call rather than frozen at load so the expiry can be exercised
// without a sleep the length of the real TTL.
function terminalTtlMs(): number {
    const sec = Number.parseFloat(process.env.PIGTV_TERMINAL_STATUS_TTL_SEC!);
    return (Number.isFinite(sec) && sec > 0 ? sec : 15 * 60) * 1000;
}
// A ceiling as well as a TTL: nothing here is load-bearing, and an unbounded
// map fed by session churn is a slow leak.
const TERMINAL_MAX_RECORDS = 200;

function pruneTerminalRecords(now = Date.now()): void {
    for (const [id, rec] of terminalRecords) {
        if (rec.expiresAt <= now) terminalRecords.delete(id);
    }
    // Still oversized after pruning? Drop the oldest, which are the least
    // likely to still be wanted.
    while (terminalRecords.size > TERMINAL_MAX_RECORDS) {
        terminalRecords.delete(terminalRecords.keys().next().value!);
    }
}

/**
 * Note that this stream is about to be removed so that someone else can play.
 * Called immediately before the release, while the stream's owner is still known.
 */
function noteReplaced(stream: ActiveStream): void {
    // No owner means nobody could ever prove the session was theirs, so the
    // record could only ever answer "none" - don't keep it.
    if (!stream || !stream.id || !stream.owner) return;
    pruneTerminalRecords();
    terminalRecords.set(String(stream.id), {
        owner: stream.owner,
        status: 'taken-over',
        expiresAt: Date.now() + terminalTtlMs()
    });
}

/**
 * Was this session replaced by another viewer, as far as its own owner is
 * concerned? Answers 'taken-over' or 'none' and nothing else.
 *
 * Non-consuming: the same question during the TTL gets the same answer, so a
 * client that asks twice (a retry, a second failure) is not told a different
 * story the second time.
 *
 * Every other case is 'none', including a session that never existed, one that
 * ended for any other reason, and one that belongs to somebody else - so the
 * answer never reveals that a session exists at all.
 */
function terminalStatus(sessionId: string, owner: Owner): 'taken-over' | 'none' {
    pruneTerminalRecords();
    const rec = terminalRecords.get(String(sessionId));
    if (!rec || !owner || rec.owner !== owner) return 'none';
    return rec.status;
}

// The running recordings (C-2): ONE source, registered by recordingEngine when it loads
// (setRecordingsSource(listActive)), and recordingsNow() is the only place this module reads it.
// No caller hands recordings in, so none can forget to and count a recording's connection as free.
// With no source registered (the coordinator loaded alone: a test, a tool script) recordings count
// as none. A source that throws (a database error) is NOT swallowed: the throw leaves the admission
// or count being made, so nobody is admitted onto a connection a recording may hold; each caller
// decides what a failed attempt means for it.
let recordingsSource: (() => RunningRecording[] | null | undefined) | null = null;
function setRecordingsSource(fn: (() => RunningRecording[] | null | undefined) | null | undefined): void { recordingsSource = typeof fn === 'function' ? fn : null; }
// A recording's start on a shared feed is listed only once it captures. It is added here from the moment it asks for the
// feed, so a connection it holds, or is about to, is never read as free (it may have been let in to join, with no lease).
function recordingsNow(): RunningRecording[] {
    const listed = recordingsSource ? (recordingsSource() || []) : [];
    const known = new Set(listed.map(r => Number(r.id)));
    const starting = ingest.recordingStarts().filter(s => !known.has(Number(s.schedule.id)));
    return [...listed, ...starting.map(s => ({ ...recordingOf(s.schedule), providerId: s.providerId, ingestKey: s.key }))];
}

function activeStreams(): ActiveStream[] {
    // HLS sessions are the only streams since 0103 (the piped remux is gone).
    return transcodeSession.getAllSessions().map(s => ({
        id: s.id,
        type: 'transcode',
        url: s.url,
        idleMs: s.idleMs,
        // #37: its player paused it (up to 30 min): another viewer is asked, a recording still takes it
        paused: s.paused === true,
        startTime: s.startTime,
        owner: s.owner || null,
        providerId: s.providerId ?? null,
        // 0189: a relay's hot standby (services/streamRelay.mts). Nobody watches it: it counts
        // as abandoned from the start, so whoever needs its connection takes it unasked.
        standby: s.standby === true,
        // R12: a session started ahead for the channel its owner may play next. Nobody
        // watches it either, and it is reclaimed before even a standby.
        warm: s.warm === true,
        // Wave 5: the shared ingest it reads (sessions on one ingest hold one connection).
        ...(s.ingestKey ? { ingestKey: s.ingestKey } : {})
    }));
}

/** Abandoned: silent for the idle timeout, or a standby (0189) or a warm session (R12), which never have a viewer. */
// #37: for a recording a paused play's stream is as good as abandoned (Mark: a recording that needs it takes it). A
// shared ingest's group is, when every reader is paused or idle (recordIdleMs).
/** #306: how long a reclaimed stream was silent, for the log; a shared ingest feed has no viewer, so no idle time. */
const silentText = (idleMs: number): string => (Number.isFinite(idleMs) ? `${Math.round(idleMs / 1000)}s silent` : 'a shared feed with no viewer');
const recordIdle = (s: ActiveStream): number => (typeof s.recordIdleMs === 'number' ? s.recordIdleMs : s.paused === true ? Infinity : s.idleMs);
const isStale = (s: ActiveStream, cutoffMs: number): boolean => s.standby === true || s.warm === true || recordIdle(s) >= cutoffMs;
const idleText = (s: ActiveStream): string => (s.warm ? 'a warm session' : s.standby ? 'a standby' : `${Math.round(s.idleMs / 1000)}s idle`);

// ---------------------------------------------------------------------------
// Leases (R11)
// ---------------------------------------------------------------------------

// Long enough for the slowest legitimate probe (15 s) plus a cold start; short enough that
// a lease a bug forgot to release cannot hold a connection for more than a minute.
const LEASE_TTL_MS = 60 * 1000;
// A lease bound to a recording is only a record (the recording row is what counts); it is
// dropped when its ffmpeg exits, and this is only the net under that.
const BOUND_RECORDING_KEEP_MS = 24 * 60 * 60 * 1000;

// A lease is never idle: it is a start in progress, so only its purpose (standby, warm) can make it reclaimable.
const LEASE_IDLE_MS = 0;

const leases = new Map<string, Lease>(); // lease id -> lease
let leaseSeq = 0;

const isBound = (l: Lease): boolean => l.sessionId !== null || l.recordingId !== null;

/** Drop expired unbound leases (with a warning) and bound ones whose session or recording is gone. */
function pruneLeases(now = Date.now()): void {
    for (const [id, l] of leases) {
        if (l.sessionId !== null) {
            const alive = typeof transcodeSession.peekSession === 'function' ? transcodeSession.peekSession(l.sessionId) : true;
            if (!alive) leases.delete(id);
        } else if (l.recordingId !== null) {
            if (now - l.createdAt > BOUND_RECORDING_KEEP_MS) leases.delete(id);
        } else if (l.expiresAt <= now) {
            console.warn(`[Coordinator] Lease ${id} (${l.purpose}, provider ${l.providerId ?? 'primary'}) expired unbound after ${Math.round((now - l.createdAt) / 1000)}s; releasing its connection`);
            releaseLease(l);
            callReclaim(l, 'expired');
        }
    }
}

function callReclaim(lease: Lease, why: string): void {
    if (typeof lease.onReclaim !== 'function') return;
    try { lease.onReclaim(why); } catch (err: any) { console.warn(`[Coordinator] onReclaim of lease ${lease.id} failed:`, err.message); }
}

/**
 * Take a lease on a connection of `providerId`'s pool. Synchronous on purpose: it is called in
 * the same tick as the decision it backs. It does not check that a connection is free -
 * the caller has decided already (admitViewer, requestForRecording, tryReserveFree).
 */
function takeLease(providerId: ProviderId, purpose: Purpose, { owner = null, onReclaim = null, ttlMs = LEASE_TTL_MS, schedule = null, relay = null }: LeaseOptions = {}): Lease {
    const dir = providerDirectory();
    const now = Date.now();
    const lease: Lease = {
        id: `lease-${++leaseSeq}-${now.toString(36)}`,
        providerId: providerId ?? null,
        pool: poolKey(providerId, dir),
        owner: owner || null,
        // #371 (0913): the relay play a viewer lease was taken for (a failed renewal's recovery), while it is unbound.
        relay: relay || null,
        purpose,
        createdAt: now,
        expiresAt: now + ttlMs,
        sessionId: null,
        recordingId: null,
        released: false,
        reclaimed: false,
        reading: null,
        onReclaim: typeof onReclaim === 'function' ? onReclaim : null,
        scheduleId: schedule ? Number(schedule.id) : null,
        schedule: schedule || null
    };
    leases.set(lease.id, lease);
    return lease;
}

const leaseId = (lease: LeaseRef): string => (lease && typeof lease === 'object' ? lease.id : lease as string);

/** Is this lease still held (not released, reclaimed or expired)? */
function leaseAlive(lease: LeaseRef): boolean {
    pruneLeases();
    const l = leases.get(leaseId(lease));
    return !!l && !l.released && !l.reclaimed;
}

/**
 * Something is about to read the provider on this unbound lease (a resolve's probe, or its wait for the shared feed).
 * Until it says `done`, giving the lease up aborts `signal` and waits: the connection counts as long as it is open.
 * `feedKey`: the shared feed it reads through, if any. Null when the lease is already lost: nothing may be opened.
 */
function beginReading(lease: LeaseRef, feedKey: string | null = null): LeaseReading | null {
    if (!leaseAlive(lease)) return null;
    const l = leases.get(leaseId(lease))!;
    const abort = new AbortController();
    let done!: () => void;
    const reading = { abort, ended: new Promise<void>((resolve) => { done = resolve; }), feedKey };
    l.reading = reading;
    return { signal: abort.signal, done: () => { if (l.reading === reading) l.reading = null; done(); } };
}

// A cancelled probe is a killed ffprobe and a closed socket: milliseconds. Past this a bug holds it, and nobody waits on.
const READING_STOP_MAX_MS = 5000;
async function stopReading(l: Lease): Promise<void> {
    if (!l.reading) return;
    const { abort, ended } = l.reading;
    abort.abort();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
            console.warn(`[Coordinator] Lease ${l.id} (${l.purpose}): its probe had not closed ${READING_STOP_MAX_MS / 1000}s after it was told to`);
            resolve();
        }, READING_STOP_MAX_MS);
    });
    await Promise.race([ended, late]);
    clearTimeout(timer);
}

/** The session now exists: it is what counts from here. False when the lease was lost meanwhile. */
function bindLease(lease: LeaseRef, sessionId: string): boolean {
    pruneLeases();
    const l = leases.get(leaseId(lease));
    if (!l || l.released || l.reclaimed) return false;
    l.sessionId = String(sessionId);
    return true;
}

/** The recording is now running (its row is what listActive() counts). False when the lease was lost. */
function bindLeaseToRecording(lease: LeaseRef, recordingId: number | string): boolean {
    pruneLeases();
    const l = leases.get(leaseId(lease));
    if (!l || l.released || l.reclaimed) return false;
    l.recordingId = Number(recordingId);
    return true;
}

/** Give the lease up (a failure, a cancel, the work ended). Idempotent; true when there was one. */
function releaseLease(lease: LeaseRef): boolean {
    const l = lease && leases.get(leaseId(lease));
    if (!l) return false;
    leases.delete(l.id);
    l.released = true;
    l.reading?.abort.abort();
    return true;
}

/** Release a lease only while it holds a connection of its own, i.e. before it is bound. */
function releaseUnbound(lease: LeaseRef): boolean {
    const l = lease && leases.get(leaseId(lease));
    if (!l || isBound(l)) return false;
    return releaseLease(l);
}

/** A warm session was adopted by its owner (or any lease changes what it stands for). */
function convertLease(lease: LeaseRef, purpose: Purpose): boolean {
    const l = leases.get(leaseId(lease));
    if (!l) return false;
    l.purpose = purpose;
    return true;
}

/** Leases not yet bound in this pool, optionally of one kind of purpose (see streamsInPool / recordingsInPool). */
function unboundLeasesInPool(pool: Pool, dir: Directory): Lease[] {
    pruneLeases();
    return [...leases.values()].filter(l => !isBound(l) && !l.released && poolKey(l.providerId, dir) === pool);
}

/** A lease in the shape of a stream, for the counts and the reclaim order. */
function leaseAsStream(l: Lease): ActiveStream {
    return {
        id: l.id,
        type: 'lease',
        lease: l,
        url: null,
        idleMs: LEASE_IDLE_MS,
        startTime: l.createdAt,
        owner: l.owner,
        providerId: l.providerId as number | null,
        standby: l.purpose === 'standby',
        warm: l.purpose === 'warm'
    };
}

/** A recording lease in the shape of a recording row, for the viewer's conflict and the count. */
function leaseAsRecording(l: Lease): RunningRecording {
    return { ...recordingOf(l.schedule || {}), id: l.scheduleId, lease: l, providerId: l.providerId };
}

/** A schedule that is starting, as the recording it is about to be. */
function recordingOf(sch: Partial<ScheduleRow>): RunningRecording {
    return {
        id: sch.id ?? null,
        title: sch.title || 'A recording',
        channel_name: sch.channel_name || 'this channel',
        program_end: sch.program_end || Date.now(),
        post_buffer_min: sch.post_buffer_min || 0,
        ...(Number.isFinite(sch.event_stop) ? { event_stop: sch.event_stop! } : {})
    };
}

/** Every lease currently held, for diagnostics and tests. */
function listLeases(): Omit<Lease, 'released' | 'onReclaim' | 'scheduleId' | 'schedule' | 'reclaimed' | 'reading'>[] {
    pruneLeases();
    return [...leases.values()].filter(l => !l.reclaimed).map(l => ({ id: l.id, providerId: l.providerId, pool: l.pool, owner: l.owner, relay: l.relay || null, purpose: l.purpose,
        createdAt: l.createdAt, expiresAt: l.expiresAt, sessionId: l.sessionId, recordingId: l.recordingId }));
}

/**
 * 0189: is a connection of this provider free right now - no viewer (watching or not), no
 * recording and no standby on it? Stricter than canAdmitWithoutDisturbing, which would reclaim
 * an idle stream: a standby must never take anything from anybody. Leases count (R11).
 */
function hasFreeConnection(providerId: ProviderId, settings: SomeSettings = {}): boolean {
    const dir = providerDirectory();
    const pool = poolKey(providerId, dir);
    const recordings = recordingsNow();
    return streamsInPool(pool, dir, recordings).length + recordingsInPool(recordings, pool, dir).length < providerLimit(providerId, settings, dir);
}

/**
 * R11: a lease on a free connection of this provider, or null. "Free" is hasFreeConnection's
 * meaning - nobody is disturbed, nothing is reclaimed - and the check and the lease are one
 * synchronous step, so two callers cannot both find the same connection free. For work that
 * starts after an await (a standby's probe, a warm channel's start) and must not take anything.
 */
function tryReserveFree(providerId: ProviderId, purpose: Purpose, settings: SomeSettings = {}, extra: LeaseOptions = {}): Lease | null {
    if (!hasFreeConnection(providerId, settings)) return null;
    return takeLease(providerId, purpose, extra);
}

/**
 * Continuity before speculation: a standby keeps what is being WATCHED going, a warm channel is
 * only a guess at what might be. So when a provider's only spare connection holds a warm channel,
 * a standby takes it (anything else still needs a free one: tryReserveFree). The lease is taken in
 * the same synchronous step as the decision, and the warm stream is released before this returns,
 * so the caller's probe starts only once the provider has one connection fewer.
 */
async function reserveTakingWarm(providerId: ProviderId, purpose: Purpose, settings: SomeSettings = {}, extra: LeaseOptions = {}): Promise<Lease | null> {
    const free = tryReserveFree(providerId, purpose, settings, extra);
    if (free) return free;
    const dir = providerDirectory();
    const pool = poolKey(providerId, dir);
    const recordings = recordingsNow();
    const streams = streamsInPool(pool, dir, recordings);
    const warm = streams.find(s => s.warm);
    if (!warm) return null;
    // Room once the warm one is gone, and only then.
    if (streams.length - 1 + recordingsInPool(recordings, pool, dir).length >= providerLimit(providerId, settings, dir)) return null;
    const lease = takeLease(providerId, purpose, extra);
    console.log(`[Coordinator] Releasing ${warm.id} (warm) for a ${purpose}: keeping the playing channel going comes first`);
    if (await releasedFor(lease, [warm])) return lease;
    return null; // its feed stays open for a recording: there is no connection to take
}

/** 0189: do two providers share a connection pool (the same provider, or the same account)? */
function samePool(a: ProviderId, b: ProviderId): boolean {
    const dir = providerDirectory();
    return poolKey(a, dir) === poolKey(b, dir);
}

// ---------------------------------------------------------------------------
// Provider pools (0173)
// ---------------------------------------------------------------------------

const PRIMARY_POOL = 'primary';
const LEGACY_DIRECTORY: Directory = Object.freeze({ multi: false, primary: null, backups: new Map() });

/**
 * The providers as the pools see them: `primary` (the first enabled non-backup
 * stream source), `backups` (every backup source, by id, enabled or not, so a
 * stream still running on one that was just disabled stays in its own pool) and
 * `multi` (at least one enabled backup: pools are per provider).
 *
 * Read from the database only when it is already open - this is never the thing
 * that opens it. The rows come from db.sources.listParsed() (I-4, #273: one parsed,
 * frozen list, dropped on every source write), so a provider added or disabled in
 * Settings counts at once. The built directory is reused while that list and the
 * account keys (accountKeyFor, which for an M3U reads provider_accounts and the
 * playlist, with its own 30 s cache) are unchanged: nothing else goes into it.
 * Anything unreadable is today's single pool: a coordinator failure must not be what
 * stops playback. The legacy fallback is never cached.
 */
let builtRows: DirectoryRows | null = null;   // what the rows alone decide
let builtDir: { list: Source[]; keys: string; dir: Directory } | null = null;    // { list, keys, dir }: the directory, for that list and those account keys

function directoryRows(list: Source[]): DirectoryRows {
    if (builtRows && builtRows.list === list) return builtRows;
    const all = list.filter(src => src && src.type !== 'epg');
    const backups = new Map<Pool, Source>(all.filter(src => src.role === 'backup').map(src => [Number(src.id), src]));
    const multi = [...backups.values()].some(src => src.enabled !== false);
    const primaries = all.filter(src => src.role !== 'backup');
    const primary = primaries.find(src => src.enabled !== false) || primaries[0] || null;
    // #484: another main provider (disabled, its bookings still record) is an account of its own, before the backups in order.
    const byId = (x: Source, y: Source) => Number(x.id) - Number(y.id);
    const ordered = Object.freeze([...primaries.filter(src => src !== primary).sort(byId), ...[...backups.values()].sort(byId)]);
    builtRows = { list, multi, primary, backups, ordered };
    return builtRows;
}

function providerDirectory(): Directory {
    try {
        if (typeof sqlite.isOpen !== 'function' || !sqlite.isOpen()) return LEGACY_DIRECTORY;
        const list = db.sources.listParsed();
        const { multi, primary, backups, ordered } = directoryRows(list);
        if (!multi) return LEGACY_DIRECTORY;
        // 0181: a provider that is the primary's account (or an earlier one's) counts in that pool.
        const primaryKey = primary ? accountKeyFor(primary) : null;
        const otherKeys = ordered.map(src => accountKeyFor(src));
        const keys = [primaryKey, ...otherKeys].join('\n');
        if (builtDir && builtDir.list === list && builtDir.keys === keys) return builtDir.dir;
        const poolOf = new Map<number, Pool>();       // provider id (not the primary's) -> the pool it counts in
        const merged = new Map<Pool, Source[]>();       // pool -> the providers folded into it
        const firstOfKey = new Map<string, Pool>();   // account key -> the pool that owns it
        if (primaryKey) firstOfKey.set(primaryKey, PRIMARY_POOL);
        ordered.forEach((b, i) => {
            const key = otherKeys[i];
            const owner = key && firstOfKey.has(key) ? firstOfKey.get(key)! : Number(b.id);
            if (key && !firstOfKey.has(key)) firstOfKey.set(key, owner);
            poolOf.set(Number(b.id), owner);
            if (owner !== Number(b.id)) {
                if (!merged.has(owner)) merged.set(owner, []);
                merged.get(owner)!.push(b);
            }
        });
        for (const sharers of merged.values()) Object.freeze(sharers);
        // Shared between calls: read only (the Maps are never .set outside this function).
        const dir = Object.freeze({ multi, primary, backups, poolOf, merged });
        builtDir = { list, keys, dir };
        return dir;
    } catch (err) {
        return LEGACY_DIRECTORY;
    }
}

/** Wave 5: the pool (provider account) a provider's connections count in, as the ingest keys them. */
function poolOf(providerId: ProviderId): Pool {
    return poolKey(providerId, providerDirectory());
}

/** The pool a providerId counts in: its own id, or that of the provider whose account it shares; the primary's (and an unknown one's) is 'primary'. */
function poolKey(providerId: ProviderId, dir: Directory): Pool {
    if (!dir.multi || providerId === null || providerId === undefined) return PRIMARY_POOL;
    const id = Number(providerId);
    return dir.poolOf?.get(id) ?? PRIMARY_POOL;
}

/** A recording's provider: the one it was started on, else its schedule's source. */
function recordingProvider(rec: RunningRecording | null | undefined): ProviderId {
    if (!rec) return null;
    return rec.providerId !== undefined ? rec.providerId : (rec.source_id ?? null);
}

// R11: the sessions in a pool plus the leases that will become sessions. A bound lease is not
// listed (its session is), so nothing is counted twice.
// Wave 5 (shared ingest, docs/SHARED-INGEST.md §3): one entry per CONNECTION. Sessions reading
// one ingest are one entry (`type: 'ingest'`, its `members`); an ingest a recording also reads is
// that recording's connection already (recordingsInPool counts it), so its sessions add nothing;
// an ingest nobody reads (its linger) is an abandoned connection, reclaimed like an idle stream.
// With the switch off nothing has an ingestKey and this is exactly today's list.
function streamsInPool(pool: Pool, dir: Directory, recordings: RunningRecording[] | undefined = undefined): ActiveStream[] {
    const sessions = activeStreams().filter(s => poolKey(s.providerId, dir) === pool);
    const pending = unboundLeasesInPool(pool, dir).filter(l => l.purpose !== 'recording').map(leaseAsStream);
    const idle = ingest.idleInPool(pool);
    // An ingest read only by a relay's renewal pins (its session retired while backups are tried)
    // still holds its connection; nothing else names it, so it is counted here (reset review, 0318).
    const pinned = ingest.pinnedInPool(pool);
    if (!sessions.some(s => s.ingestKey) && idle.length === 0 && pinned.length === 0) return [...sessions, ...pending];

    // Read here, and only here, when the caller has not read them already (requestForRecording):
    // with no shared ingest in the pool the recordings change nothing in this list.
    const recs = recordings === undefined ? recordingsNow() : recordings;
    const recKeys = new Set((recs || []).filter(r => r.ingestKey && poolKey(recordingProvider(r), dir) === pool).map(r => r.ingestKey));
    const out: ActiveStream[] = [];
    const groups = new Map<string, ActiveStream & { members: ActiveStream[]; recordIdleMs: number; paused: boolean }>();
    for (const s of sessions) {
        if (!s.ingestKey) { out.push(s); continue; }
        if (recKeys.has(s.ingestKey)) continue; // rides a recording's connection
        let g = groups.get(s.ingestKey);
        if (!g) {
            g = { id: s.id, type: 'ingest', ingestKey: s.ingestKey, members: [], idleMs: Infinity, startTime: s.startTime,
                owner: s.owner, providerId: s.providerId, standby: true, warm: true, paused: false, recordIdleMs: Infinity };
            groups.set(s.ingestKey, g);
            out.push(g);
        }
        g.members.push(s);
        g.idleMs = Math.min(g.idleMs, s.idleMs);
        // #37 (0468 Codex round 1, high): one paused reader protects the group from a silent take by a viewer; for a
        // recording, a paused reader counts as abandoned, so the group is free only when every reader is paused or idle.
        g.paused = g.paused || s.paused === true;
        g.recordIdleMs = Math.min(g.recordIdleMs, s.paused === true ? Infinity : s.idleMs);
        if (g.owner !== s.owner) g.owner = null;
        g.standby = g.standby && s.standby;
        g.warm = g.warm && s.warm;
    }
    for (const i of idle) {
        if (groups.has(i.key) || recKeys.has(i.key)) continue;
        out.push({ id: `ingest-${i.id}`, type: 'ingest', ingestKey: i.key, members: [], idleMs: Infinity, startTime: i.startedAt,
            owner: null, providerId: i.providerId as number | null, standby: false, warm: false, lingering: true });
    }
    for (const i of pinned) {
        if (groups.has(i.key) || recKeys.has(i.key)) continue;
        const owners = new Set([...i.subs].map(s => s.info.owner));
        out.push({ id: `ingest-${i.id}`, type: 'ingest', ingestKey: i.key, members: [], idleMs: i.lastByteAt ? Date.now() - i.lastByteAt : Infinity, startTime: i.startedAt,
            owner: owners.size === 1 ? [...owners][0]! : null, providerId: i.providerId as number | null, standby: false, warm: false, pinned: true });
    }
    return [...out, ...pending];
}

/** Wave 5: is this ingest key already holding a connection in the pool (a session, a recording, or lingering)? */
function ingestInPool(key: string | null | undefined, pool: Pool, dir: Directory, recordings: RunningRecording[]): boolean {
    if (!key) return false;
    if ((recordings || []).some(r => r.ingestKey === key && poolKey(recordingProvider(r), dir) === pool)) return true;
    return ingest.holdsConnection(key, pool);
}

// The recordings in a pool: the running ones, plus recordings that have been admitted but whose
// row is not yet 'recording' (a lease already listed in `recordings` is not counted twice).
function recordingsInPool(recordings: RunningRecording[], pool: Pool, dir: Directory): RunningRecording[] {
    // Wave 5: recordings reading one shared ingest hold ONE connection between them: one entry,
    // the first of them, with every one's id in `memberIds` (PB2, 0233: a takeover of that
    // connection must stop them all, not just the one counted).
    const groups = new Map<string, RunningRecording & { memberIds: (number | string | null)[] }>();
    const running: RunningRecording[] = [];
    for (const r of (recordings || []).filter(r => poolKey(recordingProvider(r), dir) === pool)) {
        if (!r.ingestKey) { running.push(r); continue; }
        let g = groups.get(r.ingestKey);
        if (!g) { g = { ...r, memberIds: [] }; groups.set(r.ingestKey, g); running.push(g); }
        g.memberIds.push(r.id);
    }
    const known = new Set((recordings || []).map(r => Number(r.id)));
    const pending = unboundLeasesInPool(pool, dir)
        .filter(l => l.purpose === 'recording' && !known.has(l.scheduleId!)).map(leaseAsRecording);
    return [...running, ...pending];
}

/** The provider id a pool stands for, for a conflict body: a backup's id, the primary's id, or null. */
function poolProviderId(pool: Pool, dir: Directory): number | null {
    if (pool !== PRIMARY_POOL) return pool;
    return dir.primary ? Number(dir.primary.id) : null;
}

/**
 * How many connections this provider allows.
 *
 *   No backup configured (today's setup): `settings.maxProviderStreams`, default 1,
 *     exactly as before - the account's max_connections and a manual override are
 *     not consulted, so nothing changes until a backup is added.
 *   A backup, or another main provider (#484): its account's max_connections, else 1 (providerAccounts.effectiveLimit).
 *   The primary, with backups configured: the larger of its account's max_connections
 *     (or 1) and `settings.maxProviderStreams`, so an admin who had raised the legacy
 *     setting above 1 does not lose connections by adding a backup.
 */
function providerLimit(providerId: ProviderId, settings: SomeSettings = {}, dir: Directory = providerDirectory()): number {
    const legacy = Number.isFinite(settings.maxProviderStreams) ? settings.maxProviderStreams! : 1;
    if (!dir.multi) return legacy;
    const account = (id: number) => { try { return accounts.getAccount(id); } catch (e) { return null; } };
    const pool = poolKey(providerId, dir);
    // 0181: sources that are one account are one pool, limited by the lowest of them
    // (enabled ones; a disabled duplicate, the pool's owner too, only when nothing else is left).
    const sharers = (dir.merged && dir.merged.get(pool)) || [];
    const lowestShared = (own: number) => {
        const live = sharers.filter(src => src.enabled !== false);
        return Math.min(own, ...(live.length ? live : sharers).map(src => accounts.effectiveLimit(src, account(src.id))));
    };
    const primary = dir.primary;
    if (sharers.some(src => src.enabled !== false)) {
        const owner = pool === PRIMARY_POOL ? primary : db.sources.listParsed().find(src => Number(src.id) === pool);
        if (owner?.enabled === false) return lowestShared(Infinity);
    }
    if (pool !== PRIMARY_POOL) return lowestShared(accounts.effectiveLimit(dir.backups.get(pool), account(pool)));
    if (!primary) return legacy;
    return lowestShared(Math.max(accounts.effectiveLimit(primary, account(primary.id)), legacy));
}

/**
 * D-93: how many recordings may run at once: the connections of the enabled providers added up, one of them kept for
 * watching, never below one. Sources that are one account are one pool, so they count once; an expired provider has
 * nothing to give. With no backup there is one pool and its limit (providerLimit).
 */
function recordingSlots(settings: SomeSettings = {}): number {
    const dir = providerDirectory();
    let total = 0;
    if (!dir.multi) total = providerLimit(null, settings, dir);
    else {
        const seen = new Set<Pool>();
        for (const src of db.sources.listParsed()) {
            if (!src || src.type === 'epg' || src.enabled === false || expired(src)) continue;
            const pool = poolKey(src.id, dir);
            if (seen.has(pool)) continue;
            seen.add(pool);
            total += providerLimit(src.id, settings, dir);
        }
    }
    return Math.max(1, Math.floor(total) - 1);
}
const expired = (src: Source): boolean => { try { return accounts.isExpired(src, accounts.getAccount(src.id)); } catch (e) { return false; } };

/** D-93: the pool each running (or starting) recording holds a connection of, by schedule id. */
function recordingPools(): Map<number, Pool> {
    const dir = providerDirectory();
    return new Map(recordingsNow().map((r): [number, Pool] => [Number(r.id), poolKey(recordingProvider(r), dir)]));
}

/** The connections of this provider's pool that no recording holds (`but`: a schedule not counted). A recording is never stacked onto a full one. */
function leftByRecordings(providerId: ProviderId, settings: SomeSettings = {}, but: number | null = null, dir: Directory = providerDirectory()): number {
    const others = recordingsNow().filter(r => but === null || Number(r.id) !== Number(but));
    return providerLimit(providerId, settings, dir) - recordingsInPool(others, poolKey(providerId, dir), dir).length;
}

/**
 * This owner's streams on every provider except `providerId`'s: a device watches
 * one thing, so admitting it on one provider replaces what it had on the others.
 * Empty for an unidentified caller, and always empty with one provider (one pool).
 */
function ownStreamsElsewhere(owner: Owner, providerId: ProviderId, dir: Directory = providerDirectory()): ActiveStream[] {
    if (!owner || !dir.multi) return [];
    const pool = poolKey(providerId, dir);
    return activeStreams().filter(s => s.owner === owner && poolKey(s.providerId, dir) !== pool);
}

/** The provider of this owner's most recently started stream; undefined when it has none. */
function ownerProvider(owner: Owner): number | string | null | undefined {
    if (!owner) return undefined;
    const mine = activeStreams().filter(s => s.owner === owner && !s.warm).sort((a, b) => b.startTime - a.startTime);
    return mine.length ? mine[0]!.providerId : undefined;
}

/**
 * Release these streams, one after the other. Called in the tick of the decision: the shared feeds that go with them are
 * marked before the first release is awaited, so nobody joins one that is going, and no mark outlives this call, however
 * it ends. True only when every connection is gone: a recording let in to a feed just before keeps it open, and then
 * there is no connection to hand to whoever this was for. `cancelled` is asked before each one, each viewer of a shared feed too: true, and the rest stay.
 * `before` is told of each one as it goes, `member` of each viewer of a shared feed.
 */
async function releaseAll(going: ActiveStream[], { giveUpRecordings = false, before = () => {}, member, cancelled }: {
    giveUpRecordings?: boolean; before?: (s: ActiveStream) => void; member?: (s: ActiveStream) => void; cancelled?: (() => boolean) | undefined } = {}): Promise<boolean> {
    const closes = new Map<string, ActiveStream>(); // each feed that goes, with the last stream of these on it: that one closes it
    for (const s of going) {
        const key = feedGoingWith(s, going);
        if (key) closes.set(key, s);
    }
    for (const key of closes.keys()) ingest.retire(key);
    let freed = true;
    try {
        for (const s of going) {
            if (cancelled?.()) { freed = false; break; }
            before(s);
            const key = [...closes.keys()].find(k => closes.get(k) === s) ?? null;
            if (!await releaseOne(s, key, giveUpRecordings, { cancelled, member })) freed = false;
        }
    } finally {
        for (const key of closes.keys()) ingest.unretire(key);
    }
    return freed;
}

/** releaseAll for the holder of this lease (taken with the decision): the lease goes back when no connection came free. */
async function releasedFor(lease: Lease | undefined, going: ActiveStream[], options: Parameters<typeof releaseAll>[1] = {}): Promise<boolean> {
    let freed = false;
    try { freed = await releaseAll(going, options); } finally { if (!freed && lease) releaseLease(lease); }
    return freed;
}

/** Release one stream; true when its connection is gone (releaseAll). */
const releaseStream = (stream: ActiveStream): Promise<boolean> => releaseAll([stream]);

/**
 * The shared feed that goes when this stream is released (with the others of `going`), or null. A lease's probe takes its
 * feed with it unless a reader that is counted for itself is on it: a session, another lease's probe, a recording. A
 * viewer let in to join it, still probing, is not counted anywhere yet: it loses the feed and is asked about again.
 */
function feedGoingWith(s: ActiveStream, going: ActiveStream[]): string | null {
    if (s.type === 'ingest') return s.ingestKey!;
    const key = s.lease?.reading?.feedKey;
    if (!key || ingest.readByOthers(key)) return null;
    const leaving = new Set(going.flatMap(g => [g.id, ...(g.members || []).map(m => m.id)]));
    for (const l of leases.values()) if (!going.some(g => g.lease === l) && !l.reclaimed && l.reading?.feedKey === key) return null;
    for (const other of activeStreams()) {
        if (leaving.has(other.id)) continue;
        if (other.ingestKey === key) return null;
        const source = transcodeSession.peekSession(other.id)?.options?.ingestSource; // registered, its subscription pending
        if (source && ingest.keyOf(source.pool, source.url) === key) return null;
    }
    return key;
}

/**
 * releaseAll's one stream; true when its connection is gone. `feedKey`: the feed that goes with it, as decided (null: it
 * has none, or a later one of these closes it).
 * `giveUpRecordings`: the recordings in this pool are given up too, so one on the feed does not keep it open.
 * `cancelled`, `member`: as releaseAll.
 */
async function releaseOne(stream: ActiveStream, feedKey: string | null, giveUpRecordings: boolean,
    { cancelled, member }: { cancelled?: (() => boolean) | undefined; member?: ((s: ActiveStream) => void) | undefined } = {}): Promise<boolean> {
    // Wave 5: one connection shared by sessions: end them all, and the ingest at once (no linger).
    if (stream.type === 'ingest') {
        for (const m of stream.members || []) {
            if (cancelled?.()) return false;
            member?.(m);
            await releaseOne(m, null, giveUpRecordings);
        }
        if (cancelled?.()) return false; // the feed too: it lingers and closes by itself, or whoever is left keeps it
        if (!feedKey) return true;
        try { return ingest.closeRetired(feedKey, 'its connection was needed', { force: giveUpRecordings }); } catch (err: any) {
            console.error(`[Coordinator] Could not close the shared feed of ${stream.id}:`, err.message);
            return false;
        }
    }
    // R11: an unbound lease has no session to remove: giving the lease up is the release, and its
    // owner (a probe in progress) is told so it stops instead of starting a session nobody counts.
    // Its probe is cancelled, and the lease goes only when that has closed its connection.
    if (stream.lease) {
        const l = stream.lease;
        // Bound since it was picked (an earlier release was awaited): it is a session now, and that is what must go.
        if (l.sessionId !== null) {
            const { lease: _, ...session } = stream;
            const key = transcodeSession.peekSession(l.sessionId)?.ingestKey;
            const released = await releaseOne({ ...session, id: l.sessionId, type: 'session' }, null, giveUpRecordings);
            if (!key) return released;
            const closed = giveUpRecordings ? ingest.closeRetired(key, 'its connection was needed', { force: true }) : ingest.closeIfIdle(key, 'its connection was needed');
            return released && closed;
        }
        if (!l.reclaimed) {
            l.reclaimed = true;
            callReclaim(l, 'reclaimed');
        }
        await stopReading(l);
        const closed = feedKey ? ingest.closeRetired(feedKey, 'its connection was needed', { force: giveUpRecordings }) : true;
        releaseLease(l);
        return closed;
    }
    try {
        await transcodeSession.removeSession(stream.id);
        // R12: a warm session's owner-side bookkeeping (the count of reclaimed ones).
        if (stream.warm) { try { channelWarming.noteReclaimed(stream.id); } catch (e) { /* observation only */ } }
        return true;
    } catch (err: any) {
        console.error(`[Coordinator] Could not release ${stream.id}:`, err.message);
        return false;
    }
}

/**
 * Can a recording take the stream now?
 *
 * Returns { allowed, reason, prompted }. Throws only when the running recordings
 * cannot be read (recordingsNow): the engine's tick then logs it and leaves the
 * schedule as it was, to be asked again on the next tick.
 */
async function requestForRecording(schedule: ScheduleRow, settings: SomeSettings = {}, providerId: ProviderId = undefined): Promise<RecordingVerdict> {
    const idleTimeout = Number.isFinite(settings.viewerIdleTimeoutSec)
        ? settings.viewerIdleTimeoutSec! : DEFAULT_IDLE_TIMEOUT_SEC;

    // Within the pool of the provider the recording will use (0173); with no
    // backup configured that is every stream, as before. Only viewer streams are
    // asked or reclaimed; a connection another recording holds is not there to take (D-93).
    const dir = providerDirectory();
    const pool = poolKey(providerId, dir);

    // R11: every verdict that allows the recording carries the lease on its connection, taken
    // in the same tick as the decision - before any release below is awaited - and handed to
    // the engine, which binds it to the recording (and releases it if the start fails).
    const leased = (verdict: RecordingVerdict): RecordingVerdict => ({ ...verdict, lease: takeLease(providerId, 'recording', { schedule }) });

    // More than one provider connection available? Then there is nothing to
    // arbitrate and everything proceeds as before.
    const limit = leftByRecordings(providerId, settings, schedule.id, dir);
    if (limit < 1) return KEPT;
    let streams = streamsInPool(pool, dir);
    if (streams.length < limit) {
        return leased({ allowed: true, reason: 'A provider connection is free' });
    }

    // 0189 / R12: a warm session (first) and a standby give way, whoever else is on the provider:
    // with them gone there may be a free connection and nobody to ask.
    const giveWay = [...streams.filter(s => s.warm), ...streams.filter(s => s.standby && !s.warm)];
    if (giveWay.length) {
        const needed = streams.length - limit + 1;
        const going = giveWay.slice(0, needed);
        const enough = going.length >= needed;
        // Enough of them: the decision is made now, so the lease is taken before the first release.
        const verdict = enough ? leased({ allowed: true, reason: going.every(s => s.warm) ? 'A warm session gave up its connection' : 'A standby gave up its connection' }) : null;
        const freed = await releasedFor(verdict?.lease, going, { before: (s) => {
            console.log(s.warm ? `[Coordinator] Releasing warm session ${s.id} for recording #${schedule.id}` : `[Coordinator] Releasing standby ${s.id} for recording #${schedule.id}`);
        } });
        if (!freed) return KEPT;
        if (verdict) {
            prompts.delete(schedule.id);
            return verdict;
        }
        // Not enough: those went, and the rest is decided on what is there after the awaits.
        streams = streamsInPool(pool, dir);
        if (streams.length < limit) return leased({ allowed: true, reason: 'A provider connection is free' });
    }

    // Reclaim anything registered but abandoned, without asking: there is
    // nobody to ask.
    const cutoff = idleTimeout * 1000;
    const stale = streams.filter(s => recordIdle(s) >= cutoff); // #37: a paused play gives way to a recording
    const live = streams.filter(s => recordIdle(s) < cutoff);

    // 0470 (#37, 0469 Codex round 2, high): enough abandoned or paused streams to fit the recording are taken, even
    // when someone else is watching (before, only when nobody was: a recording then asked, and after the prompt's
    // timeout stopped the watched stream instead of the paused one).
    const needed = streams.length - limit + 1;
    if (stale.length > 0 && stale.length >= needed) {
        const verdict = leased({ allowed: true, reason: 'Reclaimed an abandoned stream' });
        const going = live.length === 0 ? stale : stale.slice().sort((a, b) => recordIdle(b) - recordIdle(a)).slice(0, needed);
        const freed = await releasedFor(verdict.lease, going, { before: (s) => {
            console.log(`[Coordinator] Reclaiming ${s.paused ? 'paused' : 'idle'} stream ${s.id} (${silentText(s.idleMs)}) for recording #${schedule.id}`);
        } });
        if (!freed) return KEPT;
        prompts.delete(schedule.id);
        return verdict;
    }

    if (live.length === 0) {
        return leased({ allowed: true, reason: 'Nothing is using the provider' });
    }

    // Somebody is watching. Ask once; after that, wait quietly - unless nobody
    // has answered within recordingPromptTimeoutMin minutes of the recording
    // actually becoming due (dueSince, not the early announceUpcoming notice,
    // see the `prompts` comment above), in which case the recording takes the
    // stream itself, the same as it would if it had been forced. An explicit
    // "Keep watching" (declinedAt set) always keeps today's behaviour: wait.
    const now = Date.now();
    const key = promptKey(schedule);
    let existing: Prompt | null | undefined = prompts.get(schedule.id);
    // 1079 (#329): a prompt (and its "Keep watching") is for the channel the schedule named; a moved schedule is asked afresh
    // D-93: so is one about another provider: its viewers are other people, who have not been asked yet
    if (existing && (existing.key !== key || poolKey(existing.providerId, dir) !== pool)) { prompts.delete(schedule.id); existing = null; }
    if (!existing) {
        prompts.set(schedule.id, { issuedAt: now, dueSince: now, declinedAt: null, schedule, providerId: providerId ?? null, key });
        console.log(`[Coordinator] Recording #${schedule.id} is waiting for the stream; asking the viewer`);
        return { allowed: false, prompted: true, reason: VIEWER_USING };
    }
    if (existing.paused) Object.assign(existing, { paused: false, issuedAt: now }); // shown again, with its whole time to answer
    if (!existing.dueSince) existing.dueSince = now; // became due only now; was only announced before

    if (!existing.declinedAt) {
        const timeoutMs = (Number.isFinite(settings.recordingPromptTimeoutMin)
            ? settings.recordingPromptTimeoutMin! : DEFAULT_PROMPT_TIMEOUT_MIN) * 60000;
        if (now - existing.dueSince >= timeoutMs) {
            console.log(`[Coordinator] No answer from the viewer in ${Math.round(timeoutMs / 60000)} min; recording #${schedule.id} takes the stream`);
            const verdict = leased({ allowed: true, reason: 'No answer from the viewer; took the stream' });
            if (!await releasedFor(verdict.lease, live)) return KEPT;
            prompts.delete(schedule.id);
            return verdict;
        }
    }

    // #314: "declined" only when a viewer really answered "Keep watching"; a prompt nobody has answered (or a client
    // that cannot show one) is a viewer using the connection.
    return { allowed: false, prompted: false, reason: existing.declinedAt ? VIEWER_DECLINED : VIEWER_USING };
}

// #314: why a due recording waits for a viewer (the schedule's `error` while it is `waiting`).
const VIEWER_USING = 'Waiting: a viewer is using the provider\'s connection';
const VIEWER_DECLINED = 'Viewer declined; waiting for playback to stop';
// What was released for it did not free a connection: another recording keeps that feed. Asked again on the next tick.
const RECORDING_USING = 'Waiting: another recording is using the provider\'s connection';
const KEPT: RecordingVerdict = { allowed: false, prompted: false, reason: RECORDING_USING };

/**
 * Could a recording start on this provider now without asking anybody? True when
 * the pool has a free connection, or would have one once its abandoned streams
 * are reclaimed (requestForRecording does that). Non-mutating: for choosing the
 * provider a recording starts on (P7) before requestForRecording is called on it.
 *
 * Unlike requestForRecording, recordings already running on the provider count
 * (D4: a recording holds a connection until it ends), so a second recording is
 * not stacked onto a provider whose only connection a recording already holds.
 * Throws when the recordings cannot be read (recordingsNow).
 */
function canRecordFreely(providerId: ProviderId, settings: SomeSettings = {}): boolean {
    const dir = providerDirectory();
    const pool = poolKey(providerId, dir);
    const limit = providerLimit(providerId, settings, dir);
    const recordings = recordingsNow();
    const held = recordingsInPool(recordings, pool, dir).length;
    const cutoff = (Number.isFinite(settings.viewerIdleTimeoutSec)
        ? settings.viewerIdleTimeoutSec! : DEFAULT_IDLE_TIMEOUT_SEC) * 1000;
    const live = streamsInPool(pool, dir, recordings).filter(s => !isStale(s, cutoff)).length;
    return live + held < limit;
}

/**
 * What the player should surface, if anything. Polled by a client that is
 * playing; returns null when there is nothing to say.
 *
 * `providerId` (0173): only a prompt for that provider's pool - the one the
 * asking viewer is watching on. Omitted (undefined), any prompt, as before.
 */
function pendingPrompt(settings: SomeSettings = {}, providerId: ProviderId = undefined) {
    const leadMs = (Number.isFinite(settings.recordingPromptLeadMin)
        ? settings.recordingPromptLeadMin! : DEFAULT_PROMPT_LEAD_MIN) * 60000;
    const now = Date.now();
    const dir = providerId === undefined ? null : providerDirectory();

    for (const [scheduleId, entry] of prompts) {
        if (entry.declinedAt || entry.paused) continue;
        if (dir && poolKey(entry.providerId, dir) !== poolKey(providerId, dir)) continue;
        const s = entry.schedule;
        const { startsAt } = recordingWindow(s as WindowRow);
        if (startsAt - now > leadMs) continue;

        return {
            scheduleId,
            title: s.title,
            channelName: s.channel_name,
            startsAt,
            startsInSec: Math.max(0, Math.round((startsAt - now) / 1000)),
            programEnd: s.program_end,
            message: `"${s.title}" is due to record on ${s.channel_name}. Your provider allows one stream at a time, so recording cannot start until playback stops.`
        };
    }
    return null;
}

/**
 * "Keep watching". 1081 (#329): with `providerId` (the decliner's pool, as GET /conflict filters by it), only a prompt that
 * viewer could have been shown: a late answer to a moved schedule's old prompt never declines its new one on another pool.
 */
function declinePrompt(scheduleId: number | string, providerId: ProviderId = undefined): boolean {
    const entry = prompts.get(Number(scheduleId));
    if (!entry) return false;
    if (providerId !== undefined) {
        const dir = providerDirectory();
        if (poolKey(entry.providerId, dir) !== poolKey(providerId, dir)) return false;
    }
    entry.declinedAt = Date.now();
    console.log(`[Coordinator] Viewer declined to release the stream for recording #${scheduleId}`);
    return true;
}

/**
 * 1079 (#329): which channel and airing a prompt is about: a schedule moved to another channel (same id) is a new
 * question, so an old prompt or decline never stands for it.
 */
function promptKey(schedule: Partial<ScheduleRow> | null | undefined): string {
    return `${schedule?.source_id ?? ''}:${schedule?.channel_stable_id || schedule?.channel_item_id || ''}:${schedule?.program_start ?? ''}`;
}

/** Forget a schedule's prompt; with `onlyFor` (a schedule as it was), only the prompt about that channel and airing. */
function clearPrompt(scheduleId: number | string, onlyFor: Partial<ScheduleRow> | null = null): void {
    const id = Number(scheduleId);
    if (onlyFor && prompts.get(id)?.key !== promptKey(onlyFor)) return;
    prompts.delete(id);
}

/**
 * Its recording waits for something else (room in appdata): the viewer is not asked meanwhile and no time to answer runs.
 * An answer still counts: the question may be on a screen already. Asked again by requestForRecording.
 */
function pausePrompt(scheduleId: number | string): void {
    const entry = prompts.get(Number(scheduleId));
    if (entry) Object.assign(entry, { paused: true, dueSince: null });
}

/**
 * Announce a recording so a viewer can be warned before it is due, even though
 * the conflict has not happened yet.
 */
function announceUpcoming(schedule: ScheduleRow, settings: SomeSettings = {}, providerId: ProviderId = undefined): void {
    // Only the viewers of the provider the recording will use are warned (0173).
    const dir = providerDirectory();
    const limit = leftByRecordings(providerId, settings, schedule.id, dir);
    // 0189 / R12: a standby or a warm session is not a viewer to warn; it gives way when the recording starts.
    // (Held by recordings alone, a viewer giving up would free nothing.)
    if (limit < 1 || streamsInPool(poolKey(providerId, dir), dir).filter(s => !s.standby && !s.warm).length < limit) return;
    const key = promptKey(schedule);
    if (prompts.get(schedule.id)?.key === key) return; // 1079: one about another channel (moved since) is replaced
    // dueSince stays null: the answer-timeout (0158) counts from when the recording
    // is actually due and still blocked (requestForRecording, above), not from this
    // early lead-time notice.
    prompts.set(schedule.id, { issuedAt: Date.now(), dueSince: null, declinedAt: null, schedule, providerId: providerId ?? null, key });
}

/**
 * Who a stream belongs to, as a stable opaque key. A paired device is its own
 * owner (an Apple TV and an iPad on the same account are different viewers); a
 * plain login is owned by the user. Null when the caller is not identified, in
 * which case nothing is ever treated as "yours".
 */
function ownerKey(user: { id?: number | string | null; deviceId?: string | null } | null | undefined): string | null {
    if (!user) return null;
    if (user.deviceId) return `device:${user.deviceId}`;
    if (user.id !== undefined && user.id !== null) return `user:${user.id}`;
    return null;
}

/**
 * Can a viewer start playing now?
 *
 * Returns { allowed, release?, sacrificed?, conflict? }:
 *   release     viewer streams that must be stopped first (the caller does it,
 *               or use admitViewer, which does)
 *   sacrificed  recordings that must be stopped first
 *   conflict    when not allowed, what is in the way, so a client can ask for
 *               confirmation in the user's own words rather than inventing them
 *
 * Nothing is freed unless the provider's connection limit would otherwise be
 * exceeded. Streams are freed in order of how clearly they are not in use:
 * abandoned ones, then this owner's own earlier stream, and only then
 * something somebody else may be watching.
 */
function requestForViewer({ force = false, settings = {}, owner = null, providerId = undefined, adopt = null, joinIngest = null, joinOnly = false, spare = null }: ViewerRequest = {}): Verdict {
    // Everything below is within the pool of the provider asked for (0173): its
    // streams, its recordings, its limit. No providerId is the primary's pool,
    // which with no backup configured is every stream, as before.
    const dir = providerDirectory();
    const pool = poolKey(providerId, dir);
    const limit = providerLimit(providerId, settings, dir);
    const idleMs = (Number.isFinite(settings.viewerIdleTimeoutSec)
        ? settings.viewerIdleTimeoutSec! : DEFAULT_IDLE_TIMEOUT_SEC) * 1000;
    // A device watches one thing: once admitted here, its streams on the other
    // providers go too (always none with a single provider).
    // #371 (0913): `spare` (session ids): plays a failed renewal's recovery must never replace (the owner's other tabs).
    const spared = (s: ActiveStream) => !!spare && spare.has(s.id);
    const elsewhere = () => ownStreamsElsewhere(owner, providerId, dir).filter(s => !spared(s)).map(s => ({ stream: s, cause: 'replacement' }));
    // FR-11: ...and its earlier stream on this provider goes too, even when nothing needs the
    // connection: a play joining the ingest that stream reads, or finding a free connection, left
    // it running (ffmpeg, relay) until the idle sweep. One session at a time, never its ingest
    // group, so the ingest being joined is not closed; not a standby, a warm session or `adopt`.
    // A paired device only: a plain login is one owner across every browser and tab it is open in.
    const ownHere = (release: Release[] = []) => {
        if (!owner || !String(owner).startsWith('device:')) return [];
        const gone = new Set(release.flatMap(({ stream }) => [stream.id, ...(stream.members || []).map(m => m.id)]));
        return activeStreams().filter(s => s.owner === owner && !s.standby && !s.warm && s.id !== adopt && !spared(s)
            && poolKey(s.providerId, dir) === pool && !gone.has(s.id)).map(s => ({ stream: s, cause: 'replacement' }));
    };
    const running = recordingsNow(); // read once: every count below sees the same list
    const recordings = recordingsInPool(running, pool, dir);

    // The caller is asking to open one more connection, so count it. A
    // recording holds a connection of its own: its ffmpeg talks to the
    // provider directly and never appears in the viewer registries.
    // Most idle first; a standby (0189) before any of them, and a warm session (R12) before that.
    // `adopt` (R12) is a warm session this very request is about to turn into its viewer
    // session: it already holds the connection the +1 below asks for, so it is not counted.
    // Wave 5: joining an ingest that already holds a connection here asks for no new one, and
    // that ingest is never released to make room for joining it.
    const joining = ingestInPool(joinIngest, pool, dir, running);
    // #371: a relay's planned renewal joins the feed its pin holds, or is not admitted: never a lease, never anything
    // released (an idle stream, the owner's own) to make room, and never a connection of its own.
    if (joinOnly) return joining ? { allowed: true, release: [], joining: true } : { allowed: false, release: [] };
    const streams = streamsInPool(pool, dir, running).filter(s => !adopt || s.id !== adopt)
        .filter(s => !(joining && s.ingestKey === joinIngest))
        .sort((a, b) => ((b.warm === true) as unknown as number) - ((a.warm === true) as unknown as number) || ((b.standby === true) as unknown as number) - ((a.standby === true) as unknown as number) || b.idleMs - a.idleMs);
    let need = streams.length + recordings.length + (joining ? 0 : 1) - limit;
    if (joining && need > 0) need = 0; // it costs nothing: nobody need go for it
    if (need <= 0) return { allowed: true, release: [...ownHere(), ...elsewhere()], ...(joining ? { joining: true, joinId: ingest.openId(joinIngest!) } : {}) };

    // Entries are { stream, cause }. The cause does not change what happens to
    // the stream - everything released here is released because somebody else
    // needs the connection - but it says so in the log, which is the difference
    // between "why did my stream stop" being answerable and not.
    const release: Release[] = [];
    const held = new Set<ActiveStream>();
    const take = (candidates: ActiveStream[], cause: string) => {
        for (const s of candidates) {
            if (need <= 0) break;
            if (held.has(s)) continue;
            held.add(s);
            release.push({ stream: s, cause });
            need--;
        }
    };
    take(streams.filter(s => s.warm), 'warm');
    take(streams.filter(s => s.standby), 'standby');
    take(streams.filter(s => !s.paused && s.idleMs >= idleMs), 'idle'); // #37: a paused play is asked about, never taken
    take(streams.filter(s => owner && s.owner === owner && !spared(s)), 'replacement');
    if (need <= 0) return { allowed: true, release: [...release, ...ownHere(release), ...elsewhere()] };

    const others = streams.filter(s => !held.has(s));
    // Which provider the answer is about, only when there is more than one
    // (additive; the single-provider body is exactly as before).
    const tagged = (conflict: Conflict): Conflict => (dir.multi ? { ...conflict, providerId: poolProviderId(pool, dir) } : conflict);

    if (!force) {
        if (recordings.length > 0) {
            const rec = recordings[0]!;
            return {
                allowed: false,
                release,
                conflict: tagged({
                    type: 'recording-in-progress',
                    scheduleId: rec.id,
                    title: rec.title,
                    channelName: rec.channel_name,
                    endsAt: recordingWindow(rec as WindowRow).stopsAt,
                    message: `"${rec.title}" is recording on ${rec.channel_name}. Your provider allows one stream at a time, so watching now will stop that recording. What has been recorded so far is kept.`
                })
            };
        }
        const other = others[0]!;
        return {
            allowed: false,
            release,
            conflict: tagged({
                type: 'viewer-in-progress',
                streamId: other.id,
                lastActiveSec: Math.round(other.idleMs / 1000),
                message: `Another device is watching. Your provider allows ${limit === 1 ? 'one stream' : limit + ' streams'} at a time, so watching here will stop it.`
            })
        };
    }

    // Forced: take recordings first (what was captured is kept), then viewers.
    // PB2 (0233): a recording's connection may be shared - by other recordings (memberIds) and
    // by viewer sessions riding its ingest (not listed in `streams`, as they cost nothing). Taking
    // that connection stops every one of them and closes the ingest at once (no linger), or the
    // connection would stay open beside the one this viewer is about to make.
    const sacrificed: (number | string | null)[] = [];
    const closeIngests: string[] = [];
    for (const r of recordings) {
        if (need <= 0) break;
        sacrificed.push(...(r.memberIds || [r.id]));
        if (r.ingestKey) {
            closeIngests.push(r.ingestKey);
            for (const s of activeStreams().filter(x => x.ingestKey === r.ingestKey && poolKey(x.providerId, dir) === pool)) {
                release.push({ stream: s, cause: 'forced-takeover' });
            }
        }
        need--;
    }
    take(others, 'forced-takeover');
    return { allowed: true, release: [...release, ...ownHere(release), ...elsewhere()], sacrificed, ...(closeIngests.length ? { closeIngests } : {}) };
}

/**
 * Would this viewer be admitted on this provider without disturbing anybody - a
 * free connection, an abandoned stream reclaimed, or its own earlier stream
 * replaced - with no 409 and no force? Non-mutating: for walking a channel's
 * providers in order (P6) before admitViewer is called on the one chosen.
 */
function canAdmitWithoutDisturbing({ providerId = undefined, owner = null, settings = {}, joinIngest = null, joinOnly = false, spare = null }: ViewerRequest = {}): boolean {
    return requestForViewer({ force: false, providerId, owner, settings, joinIngest, joinOnly, spare }).allowed === true;
}

const ADMIT_TRIES = 3;

/**
 * The recordings a viewer takes the place of that had not started when that was decided. #519: called once the viewers in
 * the way are gone, so a recording keeps its place when the viewer it is for leaves meanwhile. Its engine waits for that
 * (takeoverDecided) before it opens or captures anything, then finds its lease gone and waits its turn; a feed it had
 * opened by then is closed with the rest (`closeIngests`).
 */
function giveUpStarting(verdict: Verdict): void {
    const ids = new Set((verdict.sacrificed || []).map(Number));
    if (!ids.size) return;
    const feeds = recordingsNow().filter(r => ids.has(Number(r.id)) && r.ingestKey).map(r => r.ingestKey!);
    if (feeds.length) verdict.closeIngests = [...new Set([...(verdict.closeIngests || []), ...feeds])];
    for (const l of leases.values()) if (l.purpose === 'recording' && ids.has(l.scheduleId!) && !isBound(l)) releaseLease(l);
}

/** Once no viewer is being let in who may take this starting recording's connection: whether it still has it is then settled. */
async function takeoverDecided(lease: Lease | null | undefined): Promise<void> {
    while (lease?.contested) await lease.contested;
}

/** The starting recordings a viewer may take the place of are held (takeoverDecided) until the returned function is called. */
function contest(verdict: Verdict): () => void {
    const ids = new Set((verdict.sacrificed || []).map(Number));
    let decided = () => {};
    const over = new Promise<void>(resolve => { decided = resolve; });
    for (const l of ids.size ? leases.values() : []) {
        if (l.purpose !== 'recording' || !ids.has(l.scheduleId!) || isBound(l)) continue;
        const mine: Promise<void> = Promise.all([l.contested, over]).then(() => { if (l.contested === mine) l.contested = null; });
        l.contested = mine;
    }
    return decided;
}

/**
 * requestForViewer, plus actually stopping whatever it says must go. Streams
 * are released before the caller starts its own, so the provider never sees
 * two connections from us at once.
 *
 * What was released may not free a connection: a recording let in to a feed just before keeps it. The viewer's lease then
 * goes back and it is asked about again, without force, as nobody has told it about that recording.
 */
async function admitViewer(opts: ViewerRequest = {}): Promise<Verdict> {
    const released: Release[] = [];
    const left = (): Verdict => ({ allowed: false, release: released, cancelled: true });
    for (let attempt = 1; attempt <= ADMIT_TRIES; attempt++) {
        if (opts.cancelled?.()) return left();
        const verdict = requestForViewer(attempt === 1 ? opts : { ...opts, force: false });
        if (!verdict.allowed) return verdict;
        // R11: the lease on the connection is taken here, in the tick of the decision and before
        // the first release is awaited, so a contender arriving while those finish (or while the
        // caller probes) counts it. Not for an adopted warm session: it holds its own lease.
        // Wave 5: joining a shared ingest takes no connection, so no lease.
        const adoptsWarmLease = opts.adopt && activeStreams().some(s => s.id === opts.adopt && s.warm
            && samePool(s.providerId, opts.providerId));
        if (!adoptsWarmLease && !verdict.joining) verdict.lease = takeLease(opts.providerId, 'viewer', { owner: opts.owner, relay: opts.relay || null });
        // #520: this viewer's own connection may be given to someone else while the ones before it are ended: nothing more
        // goes for it then, as when it left.
        let lost = false;
        const gone = (): boolean => {
            if (verdict.lease && !leaseAlive(verdict.lease)) lost = true;
            return lost || opts.cancelled?.() === true;
        };
        const causes = new Map(verdict.release.map(r => [r.stream, r.cause]));
        const decided = contest(verdict);
        try {
            const freed = await releasedFor(verdict.lease, [...causes.keys()], {
                giveUpRecordings: (verdict.sacrificed || []).length > 0,
                cancelled: gone,
                before: (stream) => {
                    console.log(`[Coordinator] Releasing ${stream.id} (${causes.get(stream)}, ${idleText(stream)}) to admit a new viewer`);
                    // Before the release, while the owner is still known. Everything
                    // admitViewer releases is released to admit somebody else - including
                    // a stream picked for being idle, because a client paused longer than
                    // the idle timeout is exactly the one that would otherwise resume,
                    // fail, recover, and take the connection straight back.
                    //
                    // The releases that must NOT leave a note do not come through here:
                    // an explicit DELETE goes to transcodeSession.removeSession, the idle
                    // sweep and the stall watchdog end sessions on their own, and a
                    // recording reclaims streams via requestForRecording.
                    // A warm session or a lease is not a stream anybody could be told was taken over.
                    if (stream.type !== 'ingest' && !stream.warm && !stream.lease) noteReplaced(stream);
                },
                // A shared feed's viewers one by one: one who is spared after all was not taken over.
                member: (viewer) => { if (!viewer.warm) noteReplaced(viewer); }
            });
            verdict.release = [...released, ...verdict.release];
            if (freed && !gone()) {
                try { giveUpStarting(verdict); } catch (err) { if (verdict.lease) releaseLease(verdict.lease); throw err; }
                return verdict;
            }
            if (freed && verdict.lease) releaseLease(verdict.lease);
            if (lost || opts.cancelled?.()) return left();
            released.push(...verdict.release.slice(released.length));
            console.log('[Coordinator] No connection came free (a recording keeps the feed); the viewer is asked about again');
        } finally { decided(); }
    }
    const last = released.at(-1)!.stream;
    return { allowed: false, release: [], conflict: { type: 'viewer-in-progress', streamId: last.id, lastActiveSec: 0,
        message: 'The provider\'s connection is still in use. Try again in a moment.' } };
}

export {
    poolOf,
    activeStreams,
    releaseStream,
    silentText,
    requestForRecording,
    requestForViewer,
    admitViewer,
    // Leases (R11)
    takeLease,
    tryReserveFree,
    reserveTakingWarm,
    bindLease,
    bindLeaseToRecording,
    releaseLease,
    releaseUnbound,
    convertLease,
    leaseAlive,
    takeoverDecided,
    beginReading,
    listLeases,
    LEASE_TTL_MS,
    // C-2: where the running recordings come from (recordingEngine registers listActive)
    setRecordingsSource,
    // Provider pools (0173)
    providerLimit,
    recordingSlots,
    recordingPools,
    leftByRecordings,
    RECORDING_USING,
    hasFreeConnection,
    samePool,
    canAdmitWithoutDisturbing,
    canRecordFreely,
    ownerProvider,
    ownerKey,
    terminalStatus,
    pendingPrompt,
    pausePrompt,
    declinePrompt,
    clearPrompt,
    announceUpcoming,
    DEFAULT_IDLE_TIMEOUT_SEC,
    DEFAULT_PROMPT_LEAD_MIN,
    DEFAULT_PROMPT_TIMEOUT_MIN,
    // Test seam: the prompts map, so a test can move a prompt's `dueSince` into the
    // past instead of actually waiting out recordingPromptTimeoutMin minutes.
    prompts as _prompts,
    leases as _leases,
    // Test seam (I-4): the pools' directory, to compare with the one the rows alone would build.
    providerDirectory as _providerDirectory
};
