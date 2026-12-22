/**
 * Starting a viewer on the first provider that has room (D-7, #274).
 *
 * The one owner of the walk a viewer's start takes through a channel's provider candidates:
 * in order, for each one, check it can be admitted without disturbing anybody, admit the
 * viewer (which takes a connection lease in the same tick), start the stream on that lease,
 * and give the lease back if the start did not bind it to a session - on every way out. The
 * play route's first pass (routes/playback.mts) and the relay's cold start
 * (streamRelay.mts, Relay.startCold) both walk through here. Past fixes to this shape (0231,
 * 0232, 0244, 0320) were races fixed in one copy at a time; there is one copy now.
 *
 * What differs between the two callers stays in their hooks, in their own files: the route's
 * supersession and deadline checks and its failover bookkeeping; the relay's closed /
 * unusable / "the viewer is watching something else" checks, its renewal-pin bookkeeping and
 * its answer to a recordings source that cannot be read.
 *
 * NOT this walk, by design (do not fold them in):
 *   - The route's forced pass (routes/playback.mts, after the walk): the first candidate only,
 *     no "without disturbing" check, a 409 to the caller, recordings it displaces stopped and
 *     their ingests closed: it is the deliberate disturbance this walk avoids.
 *   - The route's warm adopt (routes/playback.mts, before the walk): adopts a warm session's
 *     existing lease; nothing is started and no candidate is walked.
 *   - The relay's standby start (streamRelay.mts, startStandby): tryReserveFree /
 *     reserveTakingWarm, never admitViewer: a standby may only take a free (or warm)
 *     connection and is never a viewer.
 *   - Warming (channelWarming.mts, warm): tryReserveFree only, no failover: a guess must never
 *     disturb anybody nor walk the providers.
 *   - Recording (recordingEngine.js, chooseProvider / startPart): requestForRecording /
 *     canRecordFreely and releaseLease: a recording has its own admission rules (it may
 *     prompt a viewer) and its lease outlives the start.
 */

import * as streamCoordinator from './streamCoordinator.mts';
import type { Lease, Verdict, ViewerRequest } from './streamCoordinator.mts';
import type { IngestSource } from './ingest.mts';

/** What a `before` hook returns to pass over this candidate, or to end the walk. */
const SKIP = 'skip';
const STOP = 'stop';
/**
 * How often one candidate is asked about when the feed it was let in to join has gone by the time it is read: the last
 * time asks for a connection of its own, so it cannot go round for ever.
 */
const JOIN_TRIES = 3;

/** Was this start let in only to join a feed that has gone since? Then it holds nothing, and must be admitted again. */
const joinLost = (err: any, verdict: Verdict, attempt: number): boolean => !!err && err.ingestJoinGone === true && verdict.joining === true && attempt < JOIN_TRIES;

/** The candidate's shared feed as this admission allows it: a joining viewer has no lease, so that very feed or nothing. */
function admittedSource<T extends IngestSource>(source: T | null, verdict: Verdict | null | undefined): T | null {
    return source && verdict?.joining ? { ...source, joinOnly: verdict.joinId ?? NO_FEED } : source;
}

/** No ingest has this id: what a viewer let in to join a recording's feed is held to while that feed is between two. */
const NO_FEED = -1;
const FEED_BETWEEN_MS = 250;
/** Before the next ask: a recording whose feed was not open is opening its next one, which can then be joined. */
const beforeAskingAgain = async (verdict: Verdict): Promise<void> => {
    if (verdict.joinId == null) await new Promise(resolve => setTimeout(resolve, FEED_BETWEEN_MS));
};

type Awaitable<T> = T | Promise<T>;
/** The coordinator's part of the walk; a test passes its own. */
export type WalkCoordinator = Pick<typeof streamCoordinator, 'canAdmitWithoutDisturbing' | 'admitViewer' | 'releaseUnbound'>;
export interface Walk<C, R> {
    ask: (candidate: C, i: number) => ViewerRequest;
    start: (candidate: C, i: number, lease: Lease | undefined, verdict: Verdict) => Awaitable<R>;
    before?: ((candidate: C, i: number) => unknown) | null;
    admitted?: ((verdict: Verdict, candidate: C, i: number) => void) | null;
    failed?: ((err: any, candidate: C, i: number) => void) | null;
    cancelled?: (() => void) | null;
    admissionFailed?: ((err: any, candidate: C, i: number) => void) | null;
    coordinator?: WalkCoordinator | null;
}

/**
 * Walk `candidates` in order and start the first that can be admitted without disturbing anyone.
 *
 * Per candidate, in this order:
 *   1. before(candidate, i)          SKIP: next candidate; STOP: the walk ends (null); may throw.
 *   2. ask(candidate, i)             the admission request (force:false is the caller's to set).
 *   3. coordinator.canAdmitWithoutDisturbing(ask)   false: next candidate.
 *   4. await coordinator.admitViewer(ask)           not allowed: next candidate. When its place was given to someone else
 *      meanwhile, cancelled() is called first and may throw to end the walk.
 *      A throw from 3 or 4 (the running recordings could not be read) goes to
 *      admissionFailed(err) when given, which ends the walk (null); otherwise it propagates.
 *      No lease exists yet at this point.
 *   5. admitted(verdict, candidate, i)              bookkeeping on the admission.
 *   6. await start(candidate, i, verdict.lease, verdict)
 *      a truthy result ends the walk with it; a falsy one goes on to the next candidate.
 *      A throw goes to failed(err, candidate, i), which rethrows to end the walk or returns to
 *      go on; without `failed`, it propagates.
 *      A start admitted to join a shared feed that had gone (`ingestJoinGone`) reserved nothing: the
 *      candidate goes back to 1 and is asked about again (JOIN_TRIES), and `failed` is not told.
 *   7. finally coordinator.releaseUnbound(verdict.lease), after 6 on every path (a bound lease
 *      is left alone).
 *
 * @returns {Promise<*>} the first truthy start result, or null.
 */
async function startOnFirstFree<C, R>(candidates: C[], { ask, start, before = null, admitted = null, failed = null, cancelled = null,
    admissionFailed = null, coordinator = null }: Walk<C, R> = {} as Walk<C, R>): Promise<R | null> {
    const coord: WalkCoordinator = coordinator || streamCoordinator;
    let asking = -1, attempt = 1;
    for (let i = 0; i < candidates.length; i++) {
        if (i !== asking) { asking = i; attempt = 1; }
        const candidate = candidates[i]!;
        if (before) {
            const go = before(candidate, i);
            if (go === STOP) return null;
            if (go === SKIP) continue;
        }
        const asked = ask(candidate, i);
        const request = attempt < JOIN_TRIES ? asked : { ...asked, joinIngest: null };
        let verdict: Verdict;
        try {
            if (!coord.canAdmitWithoutDisturbing(request)) continue;
            verdict = await coord.admitViewer(request);
        } catch (err) {
            if (!admissionFailed) throw err;
            admissionFailed(err, candidate, i);
            return null;
        }
        if (verdict.cancelled) cancelled?.();
        if (!verdict.allowed) continue;
        if (admitted) admitted(verdict, candidate, i);
        // R11: the lease is released on every way out that leaves no session to count; once
        // the session exists the lease is bound to it and releaseUnbound leaves it alone.
        const lease = verdict.lease;
        let result: R | undefined;
        let again = false;
        try {
            result = await start(candidate, i, lease, verdict);
        } catch (err) {
            if (!asked.joinOnly && joinLost(err, verdict, attempt)) again = true;
            else if (!failed) throw err;
            else failed(err, candidate, i);
        } finally {
            coord.releaseUnbound(lease);
        }
        if (again) { await beforeAskingAgain(verdict); attempt++; i--; continue; }
        if (result) return result;
    }
    return null;
}

export { startOnFirstFree, admittedSource, joinLost, beforeAskingAgain, JOIN_TRIES, SKIP, STOP };
