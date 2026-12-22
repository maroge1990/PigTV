/**
 * POST /api/playback/resolve, worked out: which provider's copy of a channel this viewer gets, started, or why none could be.
 * The route (routes/playback.mts) reads the request and sends the answer.
 */

import { isStreamUrl, NOT_A_STREAM_URL } from './streamUrl.mts';
import * as db from '../db.mts';
import { getDb, favorites } from '../db/sqlite.mts';
import { bareChannelId } from './channelIds.mts';
import { redact, stripUrls } from '../redact.mts';
import { clientSafe, placeholderError } from './playbackErrors.mts';
import * as playbackStrategy from './playbackStrategy.mts';
import { startOnFirstFree, admittedSource, joinLost, beforeAskingAgain, JOIN_TRIES, STOP } from './playbackStart.mts';
import * as playbackEvents from './playbackEvents.mts';
import * as channelHealth from './channelHealth.mts';
import * as providerRouting from './providerRouting.mts';
import * as coordinator from './streamCoordinator.mts';
import * as recordingEngine from './recordingEngine.mts';
import * as ingest from './ingest.mts';
import * as warming from './channelWarming.mts';
import * as transcodeSession from './transcodeSession.mts';
import * as interruptions from './playbackInterruptions.mts';
import * as streamRelay from './streamRelay.mts';
import * as sportsEvents from './sportsEvents.mts';

import type { Request } from 'express';
import type { PlaybackError } from './playbackErrors.mts';
import type { Candidate, ChannelId, ChannelRef } from './providerRouting.mts';
import type { Lease, Conflict, Verdict } from './streamCoordinator.mts';

/** Who asks for what: the request's user and body, the app's tools, and whether the client has hung up. */
interface Ask { user: Request['user']; request: any; locals: Record<string, any>; clientGone: () => boolean }
/** What the client is sent. */
interface Answer { status: number; body: object }

type Plan = Awaited<ReturnType<typeof providerRouting.plan>>;
type LiveEvent = NonNullable<ReturnType<typeof sportsEvents.liveEventFor>>;
type ListedChannel = LiveEvent['channels'][number];
/** The answer to a resolve; the route adds who served it and, for #348, what was played instead. */
type Decided = playbackStrategy.Decision & {
    warm?: boolean; provider?: { id: number; name: string; role: string; via: string; failover: boolean }; fallback?: object;
};
/** The requested channel as it was planned. */
interface Identity { sourceId: number; key: string | null; stableId: string | null; name: string | null }
/** One channel's walk over its candidates. */
interface ChannelWalk { routing: Plan; ref: ChannelRef | null; candidates: Candidate[]; deadlineAt: number | null; label: string | null; showProvider: boolean }
interface Walked {
    decision: Decided | null; chosen: Candidate | null; failedOver: boolean; lastError: PlaybackError | null; placeholderOnly: boolean; placeholders: number;
    placeholderFrom: Candidate | null;
}
interface Fallback { walked: Walked; walk: ChannelWalk; channel: ListedChannel; event: LiveEvent; failedOn?: Candidate | null }

// 0180: the newest resolve per owner. A play that finds a newer one from the same
// owner has been superseded (the viewer zapped on): it starts no further candidate.
const ownerGeneration = new Map<string, number>();
function bumpOwnerGeneration(owner: string | null): number {
    if (!owner) return 0;
    const n = (ownerGeneration.get(owner) || 0) + 1;
    ownerGeneration.set(owner, n);
    return n;
}
function isSuperseded(owner: string | null, generation: number): boolean {
    return !!owner && ownerGeneration.get(owner) !== generation;
}

/** A channel's name for the status page's recent plays (0124); null when unknown. */
function channelNameFor(sourceId: any, channelId: any): string | null {
    if (sourceId === undefined || channelId === undefined) return null;
    try {
        const stripped = bareChannelId(channelId);
        return getDb().prepare<[number, string], { name: string | null }>(`
            SELECT name FROM playlist_items WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
        `).get(parseInt(sourceId), stripped)?.name || null;
    } catch (e) {
        return null;
    }
}

/** A channel or game as a log line names it. */
const named = (name: string | null | undefined): string => stripUrls(name || 'channel');

/** Start what the request names. Null when the client hung up while it started: nobody is left to answer. */
async function resolvePlay({ user, request, locals, clientGone }: Ask): Promise<Answer | null> {
    // 0124: for the status page's recent plays (a name, never a URL)
    const eventOwner = coordinator.ownerKey(user);
    let eventChannel = channelNameFor(request?.sourceId, request?.channelId);
    // 0174: the provider of the last candidate tried, for a failure's event and health row.
    let lastTried: Candidate | null = null;
    // #348 (Codex): the requested channel as planned (source + stable identity), for its health row and the game fallback.
    let requestedIdentity: Identity | null = null;
    // Codex (#348): whether every copy of the requested channel was seen sending the placeholder (none passed over as busy
    // or left untried), and the candidate that sent it: only then is its health row the channel-wide 'placeholder'.
    let requestedVerdict: { complete: boolean; from: Candidate | null } | null = null;
    try {
        const { sourceId, capabilities, upscale, force, audioEncode, stableId } = request || {};
        let { channelId } = request || {};
        // Codex r8 (#377): a channel named with its identity (stableId, optional and additive) plays the channel that has
        // that identity in the server's lineup now (a reorder recycles bare M3U position ids; the client's list may be
        // stale), and is not available when it has gone. Without stableId (the Apple apps) the bare id, unchanged.
        if (stableId && sourceId !== undefined && channelId !== undefined) {
            const current = favorites.currentItemId(parseInt(sourceId), stableId);
            if (!current) {
                return { status: 404, body: { error: 'This channel is not available. It is no longer in your channel list.', code: 'channel-identity-gone' } };
            }
            if (current !== channelId) eventChannel = channelNameFor(sourceId, current);
            channelId = current;
        }

        if (sourceId === undefined || channelId === undefined) {
            return { status: 400, body: { error: 'Provide sourceId and channelId' } };
        }
        // 0174: a channel play has an ordered list of providers to try (primary,
        // sibling, backups).
        let routing = await providerRouting.plan(parseInt(sourceId), channelId);
        requestedIdentity = { sourceId: parseInt(sourceId), key: routing.primaryKey, stableId: routing.primaryStableId || null, name: routing.channelName || null };
        if (routing.candidates[0]!.url && !isStreamUrl(routing.candidates[0]!.url)) {
            return { status: 400, body: { error: NOT_A_STREAM_URL } };
        }

        // A copy: db.settings.get() hands out one shared, frozen object (0135).
        const settings = { ...(await db.settings.get()), ffmpegPath: locals.ffmpegPath || 'ffmpeg' };

        // The provider may allow only one connection. If a recording is using
        // it, say so and let the caller decide, rather than starting a stream
        // that will fail for reasons the user cannot see.
        // Loading the engine registers the running recordings with the coordinator, which reads
        // them at every admission (PB3, 0234; C-2), never once up front.

        // Who is asking decides what counts as "somebody else": this device's
        // own earlier stream is simply replaced, an abandoned one is reclaimed,
        // and only a stream someone else may be watching is put to the caller
        // as a question. admitViewer stops whatever has to go before we start.
        const owner = coordinator.ownerKey(user);
        const generation = bumpOwnerGeneration(owner);

        // Whose connection this play takes (0173): the candidate's provider.
        const candidates = routing.candidates;
        // 0174: with somewhere to fail over to, the whole resolve has a deadline
        // (the Apple client gives up at 35 s). With one candidate, as before.
        const failoverPossible = candidates.length > 1;
        const resolveStartedAt = Date.now();
        const deadlineAt = failoverPossible ? resolveStartedAt + providerRouting.DEADLINE_MS : null;
        const live = sourceId !== undefined && channelId !== undefined;

        // Wave 5 (phase 5b, `sharedIngestEnabled`): a live channel's candidate is read through the
        // shared ingest of its stream; joining one that is already open takes no connection.
        const measureFor = (candidate: Candidate) => (live && candidate.via === 'primary' && candidate.channelKey != null
            ? { sourceId: candidate.providerId, key: String(candidate.channelKey) } : null);
        const ingestFor = (candidate: Candidate, ref: ChannelRef | null) => (live ? ingest.sourceFor(candidate, settings, ref) : null);

        // One channel's walk (#348: the requested channel, then perhaps another channel of the same live game): its
        // routing plan, the channel it names (`ref`, for the shared ingest), its deadline and its name for the log.
        const walkOf = (plan: Plan, ref: ChannelRef | null, walkDeadlineAt: number | null, label: string | null): ChannelWalk => {
            const list = plan.candidates;
            return { routing: plan, ref, candidates: list, deadlineAt: walkDeadlineAt, label,
                showProvider: (plan.backupsConfigured || list.length > 1) };
        };
        const requested = walkOf(routing, live ? { sourceId: parseInt(sourceId), channelId } : null, deadlineAt,
            eventChannel || (routing && routing.channelName) || null);
        const showProvider = requested.showProvider;

        // Start one candidate: probe, session, first segment. Throws what resolve throws.
        const start = (walk: ChannelWalk, candidate: Candidate, index: number, lease: Lease | undefined, verdict: Verdict) => {
            const isLast = index === walk.candidates.length - 1;
            lastTried = candidate;
            return playbackStrategy.resolve({
                url: candidate.url,
                capabilities: capabilities || {},
                settings,
                ffprobePath: locals.ffprobePath,
                upscale: upscale === true,
                audioEncode: audioEncode === true,
                owner,
                live,
                providerId: candidate.providerId,
                // R11: the connection lease taken when this candidate was admitted.
                lease,
                // Let in to join a feed already open: that one, or this candidate is asked about again (startOnFirstFree).
                ingestSource: admittedSource(ingestFor(candidate, walk.ref), verdict),
                // #265 step 2: a channel's own stream (its primary provider) is measured for the clients' badge.
                measure: measureFor(candidate),
                // #348: a live channel answered with the provider's placeholder file is refused at once (the next candidate).
                liveChannel: walk.routing && live ? candidate : null,
                // 0174: only the last candidate gets 0143's two refused-connection
                // retries; an earlier one gets one, after 1 s, then the next provider.
                ...(walk.deadlineAt ? {
                    refusedRetryDelaysMs: isLast ? undefined : providerRouting.EARLY_RETRY_DELAYS_MS,
                    // An earlier one must leave the next time for a cold start.
                    deadlineAt: isLast ? walk.deadlineAt
                        : Math.max(walk.deadlineAt - providerRouting.NEXT_RESERVE_MS, Math.min(walk.deadlineAt, Date.now() + providerRouting.MIN_START_MS))
                } : {}),
                ...(walk.showProvider ? { timingNote: `, provider ${candidate.providerName} (${candidate.via})` } : {})
            });
        };

        // Walk the candidates: the first that can be admitted without disturbing
        // anybody (a free connection, an idle one reclaimed, this device's own
        // stream replaced) is started; a start that fails for a provider reason
        // is noted (breaker, quarantine) and the next is tried.
        let decision: Decided | null = null;
        let chosen: Candidate | null = null;
        let failedOver = false;
        let lastError: PlaybackError | null = null;
        let placeTaken = false;
        // R12: this owner warmed this very channel earlier and the session is still running (and
        // is not needed by anybody else): it becomes the viewer's session, with no new start.
        // Otherwise a warm session for something else ends first.
        const warmKey = routing && live ? warming.keyFor({ sourceId, channelId, capabilities, upscale, audioEncode }) : null;
        if (warmKey) {
            const entry = await warming.forResolve(owner, warmKey, settings);
            if (entry && warming.claim(owner!)) {
                const verdict = await coordinator.admitViewer({ force: false, settings, owner, providerId: entry.candidate.providerId, adopt: entry.sessionId });
                const adopted = verdict.allowed ? warming.adopt(owner!) : null;
                if (adopted) {
                    const { candidate: warmCandidate, ...warmDecision } = adopted;
                    decision = warmDecision;
                    chosen = warmCandidate;
                } else {
                    warming.unclaim(owner!);
                }
            }
        }

        // D-7: the walk itself (admit without disturbing, admit, start on the lease, give back an
        // unbound lease on every way out) is services/playbackStart.mts; what is the route's own is here.
        // -> { decision, chosen, failedOver, lastError, placeholderOnly } (placeholderOnly: every start that failed was the
        // provider's placeholder, found now or skipped as one).
        const walkCandidates = async (walk: ChannelWalk): Promise<Walked> => {
            // `placeholders`: candidates really seen sending the placeholder (not one passed over as busy, left when the
            // time ran out, or whose feed to join had gone before it was read);
            // `placeholderFrom`: the last candidate seen sending the placeholder (Codex #348: health names its provider).
            const out: Walked = { decision: null, chosen: null, failedOver: false, lastError: null, placeholderOnly: true, placeholders: 0, placeholderFrom: null };
            const plan = walk.routing;
            await startOnFirstFree(walk.candidates, {
                before: () => {
                    // 0180: the owner's newer request took over while this one was walking.
                    if (isSuperseded(owner, generation)) throw playbackStrategy.supersededError();
                    if (out.lastError && walk.deadlineAt && walk.deadlineAt - Date.now() < providerRouting.MIN_START_MS) {
                        console.warn(`[Playback] failover: stopped after ${lastTried!.providerName}: less than ${providerRouting.MIN_START_MS / 1000}s left of the resolve`);
                        return STOP;
                    }
                    return undefined;
                },
                ask: (candidate) => ({ force: false, settings, owner, providerId: candidate.providerId, joinIngest: ingestFor(candidate, walk.ref)?.key || null }),
                start: async (candidate, i, lease, verdict) => {
                    if (clientGone()) throw playbackStrategy.supersededError();
                    // #332: this feed was sending the provider's placeholder a moment ago (held back 3 min; the plan
                    // gives it only when nothing else can play the channel): no connection for a still slate.
                    if (plan && providerRouting.isPlaceholder(candidate.providerId, candidate.channelKey)) throw placeholderError();
                    out.decision = await start(walk, candidate, i, lease, verdict);
                    out.chosen = candidate;
                    return true;
                },
                // Its connection went to someone else. To a newer play of its own login: asked again, it would take it back.
                // To another viewer: the next provider is tried, then this one is asked about them, forced or not.
                cancelled: () => {
                    if (isSuperseded(owner, generation) || clientGone()) throw playbackStrategy.supersededError();
                    placeTaken = true;
                },
                failed: (err, candidate, i) => {
                    // 0180: stopped on request (or overtaken), not a provider failure: nothing
                    // is noted and no later candidate is started.
                    if (err.superseded || !plan || !providerRouting.isProviderFailure(err)) throw err;
                    // #332: found sending its placeholder during this start: the viewer is told so (C-B).
                    out.lastError = !err.placeholder && providerRouting.isPlaceholder(candidate.providerId, candidate.channelKey) ? placeholderError() : err;
                    if (!out.lastError!.placeholder) out.placeholderOnly = false;
                    else { out.placeholderFrom = candidate; out.placeholders++; }
                    out.failedOver = true;
                    providerRouting.noteStartFailure(candidate, plan.primaryKey);
                    const next = walk.candidates.slice(i + 1)[0];
                    if (walk.candidates.length > 1) console.warn(`[Playback] failover: ${candidate.providerName} (${candidate.via}) failed for "${named(walk.label)}"` +
                        ` - ${clientSafe(redact(err.message)).split('. ')[0]}; ${next ? `trying ${next.providerName} (${next.via})` : 'no provider left'}`);
                }
            });
            return out;
        };

        // #348: what was played instead of the requested channel (another channel of the same live game), or null.
        let fallback: Fallback | null = null;
        if (!decision) {
            const walked = await walkCandidates(requested);
            requestedVerdict = { complete: walked.placeholderOnly && walked.placeholders === requested.candidates.length && !!walked.placeholderFrom,
                from: walked.placeholderFrom };
            ({ decision, chosen, failedOver, lastError } = walked);
            // #348: every copy of the channel is the provider's placeholder: another channel showing the same live game.
            if (!decision && lastError && lastError.placeholder && walked.placeholderOnly && routing && live) {
                const failedOn = lastTried;
                fallback = await gameFallback({
                    sourceId: parseInt(sourceId), channelId, identity: requestedIdentity, eventId: request.eventId, userId: user ? user.id : null,
                    deadlineAt: resolveStartedAt + providerRouting.DEADLINE_MS, walkOf, walkCandidates,
                    stopped: () => isSuperseded(owner, generation) || clientGone()
                });
                if (!fallback) {
                    lastTried = failedOn; // the failure is the requested channel's
                } else {
                    fallback.failedOn = failedOn;
                    ({ decision, chosen } = fallback.walked);
                    failedOver = fallback.walked.failedOver || fallback.walk.routing.primarySkipped;
                    routing = fallback.walk.routing;
                    console.log(`[Playback] "${named(requested.label)}" is the provider's placeholder; playing "${named(fallback.channel.name)}" for ${named(fallback.event.title)}`);
                }
            }
        }

        if (!decision) {
            // Every candidate that could be admitted failed: say why (the last reason).
            if (lastError) throw lastError;

            // None could be admitted without disturbing somebody: today's 409, for the
            // first candidate; `force` acts on that candidate's provider only.
            const first = candidates[0]!;
            // #517: the client hung up, or its device has since asked for something else. (A browser login without a device
            // is one owner across its tabs: another tab's request says nothing about this one's.)
            const left = () => clientGone() || (String(owner).startsWith('device:') && isSuperseded(owner, generation));
            for (let attempt = 1; !decision; attempt++) {
                const verdict = await coordinator.admitViewer({
                    force: force === true && !placeTaken,
                    settings,
                    owner,
                    providerId: first.providerId,
                    cancelled: left,
                    // Let in to join a feed that then went: asked again, the last time for a connection of its own.
                    joinIngest: attempt < JOIN_TRIES ? ingestFor(first, requested.ref)?.key || null : null
                });
                if (verdict.cancelled) throw playbackStrategy.supersededError();
                if (!verdict.allowed) {
                    return conflictAnswer(verdict, { everyProvider: !!routing && routing.providerCount > 1 });
                }

                // #517: asked before each recording is stopped, each feed closed and the start: nothing more goes for a viewer who
                // left, or whose connection has been given to someone else since.
                const stillWanted = () => {
                    if (!left() && (!verdict.lease || coordinator.leaseAlive(verdict.lease))) return;
                    coordinator.releaseUnbound(verdict.lease);
                    throw playbackStrategy.supersededError();
                };
                if (verdict.sacrificed && verdict.sacrificed.length) {
                    // Finalise rather than discard: what was captured is kept, and the
                    // recording is marked partial so the list explains itself.
                    for (const scheduleId of verdict.sacrificed) {
                        stillWanted();
                        try {
                            await recordingEngine.stopForViewer(scheduleId!);
                        } catch (err: any) {
                            console.error('[Playback] Could not stop recording for viewer:', err.message);
                        }
                    }
                }
                // PB2 (0233): the shared connection those recordings (and any viewer on it) read is
                // closed now, not left to linger beside the one this play opens.
                for (const key of verdict.closeIngests || []) {
                    stillWanted();
                    try { ingest.closeKey(key, 'its connection was taken over'); } catch (e) { /* gone */ }
                }
                // Forced onto the first candidate: nothing else to fall to, so it is
                // started as the last one (the full retries).
                lastTried = first;
                try {
                    stillWanted();
                    if (routing && providerRouting.isPlaceholder(first.providerId, first.channelKey)) throw placeholderError(); // #332
                    decision = await playbackStrategy.resolve({
                        url: first.url,
                        capabilities: capabilities || {},
                        settings,
                        ffprobePath: locals.ffprobePath,
                        upscale: upscale === true,
                        audioEncode: audioEncode === true,
                        owner,
                        live,
                        providerId: first.providerId,
                        lease: verdict.lease,
                        ingestSource: admittedSource(ingestFor(first, requested.ref), verdict),
                        measure: measureFor(first),
                        liveChannel: routing && live ? first : null, // #348
                        ...(failoverPossible ? { deadlineAt } : {}),
                        ...(showProvider ? { timingNote: `, provider ${first.providerName} (${first.via})` } : {})
                    });
                } catch (err: any) {
                    if (joinLost(err, verdict, attempt)) {
                        // Overtaken by its owner's newer play (another tab's too): not asked again, or it would take that one's place.
                        if (isSuperseded(owner, generation)) throw playbackStrategy.supersededError();
                        await beforeAskingAgain(verdict);
                        continue;
                    }
                    if (!err.superseded && routing && providerRouting.isProviderFailure(err)) providerRouting.noteStartFailure(first, routing.primaryKey);
                    const placeholder = !err.superseded && routing && (err.placeholder || providerRouting.isPlaceholder(first.providerId, first.channelKey));
                    // Codex (#348): the forced start tries the first copy only: a channel-wide verdict only when it is the only one.
                    if (placeholder) requestedVerdict = { complete: candidates.length === 1, from: first };
                    if (!err.superseded && !err.placeholder && routing && providerRouting.isPlaceholder(first.providerId, first.channelKey)) throw placeholderError();
                    throw err;
                } finally {
                    coordinator.releaseUnbound(verdict.lease);
                }
            }
            chosen = first;
        }

        // #348: the channel actually played (the requested one, or the game's next channel).
        const playedLabel = fallback ? fallback.channel.name : requested.label;
        const playedRef = fallback ? fallback.walk.ref : (live ? { sourceId: parseInt(sourceId), channelId } : null);

        if (routing) {
            providerRouting.noteSuccess(chosen);
            const session = decision.sessionId ? transcodeSession.getSession(decision.sessionId) : null;
            providerRouting.watchSession(session, chosen, routing.primaryKey, playedLabel);
            // C-J: which provider this play is on, and whether it got there by failing over.
            decision = {
                ...decision,
                provider: {
                    id: chosen!.providerId,
                    name: chosen!.providerName,
                    role: chosen!.role,
                    via: chosen!.via,
                    failover: failedOver || routing.primarySkipped
                }
            };
            if (failedOver || routing.primarySkipped) {
                console.log(`[Playback] failover: "${named(playedLabel)}" plays on ${chosen!.providerName} (${chosen!.via})` +
                    `${routing.primarySkipped ? ' - primary skipped (down, expired or quarantined for this channel)' : ''}`);
            }
        }

        // #348 (additive): the requested channel was the provider's placeholder and this is another channel of the same
        // live game; everything else in the answer is the channel played. A client that ignores it still plays.
        if (fallback) {
            decision = {
                ...decision,
                fallback: {
                    reason: 'placeholder',
                    from: { sourceId: parseInt(sourceId), id: channelId, name: requested.label || null },
                    to: { sourceId: Number(fallback.channel.sourceId), id: fallback.channel.id, stableId: fallback.channel.stableId || null, name: fallback.channel.name || null }
                }
            };
        }

        // 0188: the baseline for recovery work. This resolve closes the viewer's open loss of
        // this channel, if any; and a loss of the session it started is recorded when it happens.
        {
            const channelLabel = playedLabel || null;
            const providerLabel = chosen ? chosen.providerName : null;
            interruptions.noteResolved({ owner, channel: channelLabel, provider: providerLabel });
            const played = decision.sessionId ? transcodeSession.getSession(decision.sessionId) : null;
            // 0190: the Status page names the stream by this.
            if (played && played.options && channelLabel) played.options.channelName = channelLabel;
            if (played && typeof played.once === 'function') {
                played.once('lost', ({ how, providerReason }: { how?: string; providerReason?: boolean } = {}) => interruptions.noteLost({
                    owner, channel: channelLabel, provider: providerLabel, how, providerReason,
                    reason: interruptions.reasonOf(how, played),
                    playedSec: played.startTime ? (Date.now() - played.startTime) / 1000 : null
                }));
                // 0191: a blank or placeholder picture marks this attempt's health row
                // (providerRouting.watchSession quarantines the channel on the provider).
                played.once('blank', () => channelHealth.sessionBlank(owner));
                // #332: the provider's placeholder ended the feed: the attempt's health row says so.
                played.once('placeholder', () => channelHealth.sessionBlank(owner, Date.now(), 'placeholder'));
                // 0189 (relayEnabled): keep this stream going across a lost provider. A
                // channel play only; off, adopt() does nothing.
                if (routing && live) {
                    streamRelay.adopt(played, {
                        sourceId: playedRef!.sourceId!, channelId: playedRef!.channelId!, capabilities: capabilities || {}, settings,
                        ffprobePath: locals.ffprobePath, upscale: upscale === true, audioEncode: audioEncode === true,
                        owner, channelName: channelLabel, primaryKey: routing.primaryKey, candidate: chosen!
                    });
                }
            }
        }

        // PB5 (0235): the client hung up (a browser's stop aborts its resolve) while the start ran:
        // nobody will play this session, so it is given back now rather than left to the idle sweep.
        if (clientGone()) {
            if (decision.sessionId) { try { await transcodeSession.removeSession(decision.sessionId); } catch (e) { /* gone */ } }
            return null;
        }

        // R12: what this owner is watching now, so a warm request for it is ignored (not when another channel plays).
        if (warmKey && decision.sessionId && !fallback) warming.noteWatching(owner, warmKey, decision.sessionId);

        // #348: the requested channel's start failed as the placeholder; the game's next channel is what was watched.
        if (fallback) {
            channelHealth.recordResolve({ sourceId, channelId, identity: requestedIdentity, ok: false, reason: clientSafe(lastError!.message),
                category: requestedVerdict && requestedVerdict.complete ? 'placeholder' : null, owner,
                providerId: requestedVerdict && requestedVerdict.from ? requestedVerdict.from.providerId : (fallback.failedOn ? fallback.failedOn.providerId : null) });
        }
        // Codex (#348): the channel played as its route planned it (source, stable identity, name), never re-read from its
        // position, which a sync may have given another station while it started.
        const playedIdentity = fallback
            ? { sourceId: Number(fallback.channel.sourceId), key: fallback.walk.routing.primaryKey, stableId: fallback.walk.routing.primaryStableId || null,
                name: fallback.channel.name || fallback.walk.routing.channelName || null }
            : requestedIdentity;
        // 0133 (C-G): a start the server answered; the client's events may
        // still turn it into a failed start (channelHealth.clientFailed).
        // 0174: the primary identity's health, whichever provider served it. The client's play-start / play-end that
        // follow land on this row (the owner's pending attempt).
        channelHealth.recordResolve({ sourceId: playedRef ? playedRef.sourceId : sourceId, channelId: playedRef ? playedRef.channelId : channelId,
            identity: playedIdentity, ok: true, owner, providerId: chosen!.providerId });

        console.log(`[Playback] ${decision.strategy} — ${decision.reason}${decision.warm ? ' (warm: adopted a session started ahead)' : ''}`);
        playbackEvents.noteResolve(owner, { channel: playedLabel || eventChannel, strategy: decision.strategy, videoMode: decision.videoMode || null,
            provider: (fallback ? fallback.walk.showProvider : showProvider) ? chosen!.providerName : null });
        // Codex r8 fix: asked for by identity: the bare id the server played (the client's may be from before a reorder)
        return { status: 200, body: stableId && live ? { ...decision, channelId } : decision };
    } catch (err: any) {
        // 0180: a start overtaken by the same viewer's next play. Not a failure: no
        // failure event, no channel-health row, nothing for the breaker. 499 is used
        // because no client reads it as a provider error or a prompt (409 is the
        // conflict prompt); the web player ignores it and the Apple client has moved on.
        if (err.superseded) {
            return { status: 499, body: { error: playbackStrategy.SUPERSEDED_MESSAGE, superseded: true } };
        }
        console.error('[Playback] Resolve failed:', redact(err.detail ? `${err.detail} - ${err.message}` : err.message));
        // 0118 (C-B): never a URL in what the client is sent, whatever the error.
        const safe = clientSafe(redact(err.message));
        const provider = lastTried && lastTried.providerName ? lastTried.providerName : null;
        playbackEvents.record({ type: 'failure', owner: eventOwner, channel: eventChannel, reason: safe, provider });
        // 0133 (C-G): a failed start, when it names a channel in the playlist.
        channelHealth.recordResolve({ sourceId: request?.sourceId, channelId: request?.channelId, identity: requestedIdentity, ok: false, reason: safe,
            category: err.placeholder === true && requestedVerdict && requestedVerdict.complete ? 'placeholder' : null, owner: eventOwner,
            providerId: err.placeholder === true && requestedVerdict && requestedVerdict.from ? requestedVerdict.from.providerId : (lastTried ? lastTried.providerId : null) });
        return { status: err.status || 500, body: { error: safe, info: err.info } };
    }
}

/**
 * #348: the requested channel is the provider's placeholder on every copy: play another channel showing the same live
 * game. The game is the one live sport event (C-I, kind "event") listing the channel now (by source and stable id, else
 * id), or `eventId` when a client names it (only if it is such an event and lists the channel). Its other channels are
 * tried in C-I's order through each one's own routing plan and candidate walk (`walkCandidates`: never one that would
 * disturb another viewer or a recording), skipping the same stream (source + identity), any whose every candidate was
 * just found sending the placeholder, any whose own airing is not on now, and stopping once less than MIN_START_MS of the
 * resolve's deadline is left. -> { walked, walk, channel, event } for the first that plays, or null.
 */
async function gameFallback({ sourceId, channelId, identity = null, eventId = null, userId = null, deadlineAt, walkOf, walkCandidates, stopped }: {
    sourceId: number; channelId: ChannelId; identity?: Identity | null; eventId?: unknown; userId?: number | null; deadlineAt: number;
    walkOf: (plan: Plan, ref: ChannelRef | null, deadlineAt: number | null, label: string | null) => ChannelWalk;
    walkCandidates: (walk: ChannelWalk) => Promise<Walked>; stopped: () => boolean;
}): Promise<Fallback | null> {
    // Codex (#348): the requested channel as it was planned, never re-read from its position (a sync may have reused it).
    const failedKey = identity && identity.key != null ? String(identity.key) : bareChannelId(channelId);
    let event: LiveEvent | null = null;
    try {
        event = sportsEvents.liveEventFor({ sourceId, stableId: identity ? identity.stableId : null,
            itemId: bareChannelId(channelId), eventId: typeof eventId === 'string' && eventId ? eventId : null, userId });
    } catch (err: any) {
        console.warn('[Playback] game fallback: the live games could not be read:', err.message);
        return null;
    }
    if (!event) return null;
    for (const listed of event.channels || []) {
        // Codex (high): the built list's ids are positions a sync may since have given another station. A channel with a
        // stable id is the current row with that identity (skipped when it is gone); its item id is what is played.
        const channel = currentRow(listed);
        if (!channel) continue;
        const now = Date.now();
        if (Number(channel.sourceId) === Number(sourceId) && String(channel.stableId || channel.id) === failedKey) continue; // the same stream
        if (Number.isFinite(channel.start) && Number.isFinite(channel.end) && !(channel.start! <= now && now < channel.end!)) continue; // not airing it now
        if (deadlineAt - now < providerRouting.MIN_START_MS) {
            console.warn(`[Playback] game fallback: stopped: less than ${providerRouting.MIN_START_MS / 1000}s left of the resolve`);
            break;
        }
        if (stopped()) throw playbackStrategy.supersededError();
        let plan: Plan;
        try { plan = await providerRouting.plan(Number(channel.sourceId), channel.id); } catch (e) { continue; } // not playable here
        if (Number(channel.sourceId) === Number(sourceId) && String(plan.primaryKey) === failedKey) continue;
        if (plan.candidates.every(c => providerRouting.isPlaceholder(c.providerId, c.channelKey))) continue; // the slate a moment ago
        const walk = walkOf(plan, { sourceId: Number(channel.sourceId), channelId: channel.id }, deadlineAt, channel.name || plan.channelName || null);
        let walked: Walked;
        try {
            walked = await walkCandidates(walk);
        } catch (err: any) {
            if (err.superseded) throw err;
            console.warn(`[Playback] game fallback: "${named(channel.name)}" could not start - ${clientSafe(redact(err.message)).split('. ')[0]}`);
            continue;
        }
        if (walked.decision) return { walked, walk, channel, event };
        // Codex (#348): this channel of the game is the provider's placeholder too: its health says so, so it sinks in
        // the game's order as the requested one does (a channel that played after a failover of its own is a success).
        // Codex (#348): only when every copy was seen as the placeholder (none passed over as busy or left untried when the
        // time ran out), under the provider that sent it.
        if (walked.lastError && walked.lastError.placeholder && walked.placeholderOnly && walked.placeholders === walk.candidates.length && walked.placeholderFrom) {
            channelHealth.recordResolve({ sourceId: Number(channel.sourceId), channelId: channel.id, ok: false, category: 'placeholder',
                reason: clientSafe(walked.lastError.message), identity: { sourceId: Number(channel.sourceId), key: plan.primaryKey, name: channel.name || plan.channelName || null },
                providerId: walked.placeholderFrom.providerId });
        }
    }
    return null;
}

/** #348: a built C-I channel as the playlist has it now: by source + stable id when it has one (null if gone), else as listed. */
function currentRow(listed: ListedChannel | null | undefined): ListedChannel | null {
    if (!listed || !listed.stableId) return listed || null;
    try {
        const row = getDb().prepare<[number, string], { item_id: string; name: string | null }>(`
            SELECT item_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ?
            ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC LIMIT 1
        `).get(Number(listed.sourceId), String(listed.stableId));
        return row ? { ...listed, id: row.item_id, name: row.name || listed.name } : null;
    } catch (e) { return null; }
}

/** The 409 a client repeats with force. */
function conflictAnswer(verdict: Verdict, { everyProvider = false } = {}): Answer {
    const isViewer = verdict.conflict && verdict.conflict.type === 'viewer-in-progress';
    // 0174: when more than one provider carries the channel and all were full, the
    // message says so; the shape is unchanged (C-B/C-E).
    const conflict = everyProvider && verdict.conflict
        ? { ...verdict.conflict, message: everyProviderMessage(verdict.conflict) }
        : verdict.conflict;
    return { status: 409, body: {
        error: 'Provider stream is in use',
        conflict,
        // The caller repeats the request with force to proceed.
        resolution: isViewer
            ? 'Repeat this request with "force": true to stop the other stream and watch.'
            : 'Repeat this request with "force": true to stop the recording and watch.'
    } };
}

function everyProviderMessage(conflict: Conflict): string {
    if (conflict.type === 'recording-in-progress') {
        return `Every provider that carries this channel is in use. "${conflict.title}" is recording on ${conflict.channelName}, so watching now will stop that recording. What has been recorded so far is kept.`;
    }
    return 'Every provider that carries this channel is in use. Watching here will stop another device\'s stream.';
}

export { resolvePlay };
