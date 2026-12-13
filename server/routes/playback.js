/**
 * Playback API
 *
 * The entry point a client uses to play something. It asks "here is a channel
 * and here is what I can decode", and gets back a URL it can hand straight to
 * its player, plus a note of what was decided and why.
 *
 * Clients should not need to know that remuxing or transcoding exist. Keeping
 * that decision here means one implementation rather than one per platform,
 * and a fix reaches every client at once.
 */

const { isStreamUrl, NOT_A_STREAM_URL } = require('../services/streamUrl');
const express = require('express');
const router = express.Router();
const db = require('../db');
const { getDb } = require('../db/sqlite');
const { bareChannelId } = require('../services/channelIds');
const { redact } = require('../redact');
const { MESSAGES: FAILURE_TEXT, clientSafe, placeholderError } = require('../services/playbackErrors');
const playbackStrategy = require('../services/playbackStrategy');
const { startOnFirstFree, STOP } = require('../services/playbackStart');
const { streamAuth } = require('../auth');
const { createLimiter } = require('../services/rateLimit');
const playbackEvents = require('../services/playbackEvents');
const startPhases = require('../services/startPhases');
const channelHealth = require('../services/channelHealth');

// 0180: the newest resolve per owner. A play that finds a newer one from the same
// owner has been superseded (the viewer zapped on): it starts no further candidate.
const ownerGeneration = new Map();
function bumpOwnerGeneration(owner) {
    if (!owner) return 0;
    const n = (ownerGeneration.get(owner) || 0) + 1;
    ownerGeneration.set(owner, n);
    return n;
}
function isSuperseded(owner, generation) {
    return !!owner && ownerGeneration.get(owner) !== generation;
}

/** A channel's name for the status page's recent plays (0124); null when unknown. */
function channelNameFor(sourceId, channelId) {
    if (sourceId === undefined || channelId === undefined) return null;
    try {
        const stripped = bareChannelId(channelId);
        return getDb().prepare(`
            SELECT name FROM playlist_items WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
        `).get(parseInt(sourceId), stripped)?.name || null;
    } catch (e) {
        return null;
    }
}

// P0-3: resolve spends the provider's single upstream slot and starts ffmpeg;
// the delete can kill anyone's session. Both must carry a token. streamAuth
// accepts a bearer header (webapp and native both send one) or a ?token=, and
// rejects a request that has neither. R01: so do /conflict and
// /conflict/decline - both clients always send a token, and without one anyone
// on the network could read a viewer's recording prompt or dismiss it for them.
const requireToken = streamAuth;

// Resolving a channel to its stream (and, from 0174, to the providers that carry
// it) lives in services/providerRouting.js.
const providerRouting = require('../services/providerRouting');

/**
 * POST /api/playback/resolve
 *
 * Body: { sourceId, channelId }  or  { url }
 *       capabilities: { hevc, av1, ac3, eac3, flac, heaac, hls, fmp4 }
 *       upscale: boolean
 *
 * Returns: { strategy, url, container, reason, info, sessionId? }
 */
router.post('/resolve', requireToken, async (req, res) => {
    // 0124: for the status page's recent plays (a name, never a URL)
    const eventOwner = require('../services/streamCoordinator').ownerKey(req.user);
    let eventChannel = channelNameFor(req.body?.sourceId, req.body?.channelId);
    // 0174: the provider of the last candidate tried, for a failure's event and health row.
    let lastTried = null;
    // #348 (Codex): the requested channel as planned (source + stable identity), for its health row and the game fallback.
    let requestedIdentity = null;
    // Codex (#348): whether every copy of the requested channel was seen sending the placeholder (none passed over as busy
    // or left untried), and the candidate that sent it: only then is its health row the channel-wide 'placeholder'.
    let requestedVerdict = null;
    try {
        const { sourceId, url: directUrl, capabilities, upscale, force, audioEncode, stableId } = req.body || {};
        let { channelId } = req.body || {};
        // Codex r8 (#377): a channel named with its identity (stableId, optional and additive) plays the channel that has
        // that identity in the server's lineup now (a reorder recycles bare M3U position ids; the client's list may be
        // stale), and is not available when it has gone. Without stableId (the Apple apps) the bare id, unchanged.
        if (!directUrl && stableId && sourceId !== undefined && channelId !== undefined) {
            const current = require('../db/sqlite').favorites.currentItemId(parseInt(sourceId), stableId);
            if (!current) {
                return res.status(404).json({ error: 'This channel is not available. It is no longer in your channel list.', code: 'channel-identity-gone' });
            }
            if (current !== channelId) eventChannel = channelNameFor(sourceId, current);
            channelId = current;
        }

        let url = directUrl;
        // 0174: a channel play has an ordered list of providers to try (primary,
        // sibling, backups).
        let routing = null;
        if (!url) {
            if (sourceId === undefined || channelId === undefined) {
                return res.status(400).json({ error: 'Provide either url, or sourceId and channelId' });
            }
            routing = await providerRouting.plan(parseInt(sourceId), channelId);
            requestedIdentity = { sourceId: parseInt(sourceId), key: routing.primaryKey, stableId: routing.primaryStableId || null, name: routing.channelName || null };
            url = routing.candidates[0].url;
        }
        if (url && !isStreamUrl(url)) {
            return res.status(400).json({ error: NOT_A_STREAM_URL });
        }

        // A copy: db.settings.get() hands out one shared, frozen object (0135).
        const settings = { ...(await db.settings.get()), ffmpegPath: req.app.locals.ffmpegPath || 'ffmpeg' };

        // The provider may allow only one connection. If a recording is using
        // it, say so and let the caller decide, rather than starting a stream
        // that will fail for reasons the user cannot see.
        // Loading the engine registers the running recordings with the coordinator, which reads
        // them at every admission (PB3, 0234; C-2), never once up front.
        const recordingEngine = require('../services/recordingEngine');
        const coordinator = require('../services/streamCoordinator');

        // Who is asking decides what counts as "somebody else": this device's
        // own earlier stream is simply replaced, an abandoned one is reclaimed,
        // and only a stream someone else may be watching is put to the caller
        // as a question. admitViewer stops whatever has to go before we start.
        const owner = coordinator.ownerKey(req.user);
        const generation = bumpOwnerGeneration(owner);

        // Whose connection this play takes (0173): the candidate's provider. A bare
        // url names none (null), which counts in the primary's pool.
        const candidates = routing ? routing.candidates : [{ providerId: null, url }];
        // 0174: with somewhere to fail over to, the whole resolve has a deadline
        // (the Apple client gives up at 35 s). With one candidate, as before.
        const failoverPossible = candidates.length > 1;
        const resolveStartedAt = Date.now();
        const deadlineAt = failoverPossible ? resolveStartedAt + providerRouting.DEADLINE_MS : null;
        const live = sourceId !== undefined && channelId !== undefined;

        // Wave 5 (phase 5b, `sharedIngestEnabled`): a live channel's candidate is read through the
        // shared ingest of its stream; joining one that is already open takes no connection.
        const ingest = require('../services/ingest');
        const measureFor = (candidate) => (live && candidate.via === 'primary' && candidate.channelKey != null
            ? { sourceId: candidate.providerId, key: String(candidate.channelKey) } : null);
        const ingestFor = (candidate, ref) => (live ? ingest.sourceFor(candidate, settings, ref) : null);

        // One channel's walk (#348: the requested channel, then perhaps another channel of the same live game): its
        // routing plan, the channel it names (`ref`, for the shared ingest), its deadline and its name for the log.
        const walkOf = (plan, ref, walkDeadlineAt, label) => {
            const list = plan ? plan.candidates : [{ providerId: null, url }];
            return { routing: plan, ref, candidates: list, deadlineAt: walkDeadlineAt, label,
                showProvider: !!plan && (plan.backupsConfigured || list.length > 1) };
        };
        const requested = walkOf(routing, live ? { sourceId: parseInt(sourceId), channelId } : null, deadlineAt,
            eventChannel || (routing && routing.channelName) || null);
        const showProvider = requested.showProvider;

        // Start one candidate: probe, session, first segment. Throws what resolve throws.
        const start = (walk, candidate, index, lease) => {
            const isLast = index === walk.candidates.length - 1;
            lastTried = candidate;
            return playbackStrategy.resolve({
                url: candidate.url,
                capabilities: capabilities || {},
                settings,
                ffprobePath: req.app.locals.ffprobePath,
                upscale: upscale === true,
                audioEncode: audioEncode === true,
                owner,
                // A channel is live TV; a bare url could be anything, so leave it
                // on the longer seekable-session timeout.
                live,
                providerId: candidate.providerId,
                // R11: the connection lease taken when this candidate was admitted.
                lease,
                ingestSource: ingestFor(candidate, walk.ref),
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
        let decision = null;
        let chosen = null;
        let failedOver = false;
        let lastError = null;
        // The client hung up while we were busy: nobody is left to start a stream for. The
        // newer-request check below is the same "do not start any further" answer (R11).
        const clientGone = () => !!(res.socket && res.socket.destroyed);

        // R12: this owner warmed this very channel earlier and the session is still running (and
        // is not needed by anybody else): it becomes the viewer's session, with no new start.
        // Otherwise a warm session for something else ends first.
        const warming = require('../services/channelWarming');
        const warmKey = routing && live ? warming.keyFor({ sourceId, channelId, capabilities, upscale, audioEncode }) : null;
        if (warmKey) {
            const entry = await warming.forResolve(owner, warmKey, settings);
            if (entry && warming.claim(owner)) {
                const verdict = await coordinator.admitViewer({ force: false, settings, owner, providerId: entry.candidate.providerId, adopt: entry.sessionId });
                const adopted = verdict.allowed ? warming.adopt(owner) : null;
                if (adopted) {
                    const { candidate: warmCandidate, ...warmDecision } = adopted;
                    decision = warmDecision;
                    chosen = warmCandidate;
                } else {
                    warming.unclaim(owner);
                }
            }
        }

        // D-7: the walk itself (admit without disturbing, admit, start on the lease, give back an
        // unbound lease on every way out) is services/playbackStart.js; what is the route's own is here.
        // -> { decision, chosen, failedOver, lastError, placeholderOnly } (placeholderOnly: every start that failed was the
        // provider's placeholder, found now or skipped as one).
        const walkCandidates = async (walk) => {
            // `tried`: candidates that reached a start (so none was passed over as busy, nor left when the time ran out);
            // `placeholderFrom`: the last candidate seen sending the placeholder (Codex #348: health names its provider).
            const out = { decision: null, chosen: null, failedOver: false, lastError: null, placeholderOnly: true, tried: 0, placeholderFrom: null };
            const plan = walk.routing;
            await startOnFirstFree(walk.candidates, {
                before: () => {
                    // 0180: the owner's newer request took over while this one was walking.
                    if (isSuperseded(owner, generation)) throw playbackStrategy.supersededError();
                    if (out.lastError && walk.deadlineAt && walk.deadlineAt - Date.now() < providerRouting.MIN_START_MS) {
                        console.warn(`[Playback] failover: stopped after ${lastTried.providerName}: less than ${providerRouting.MIN_START_MS / 1000}s left of the resolve`);
                        return STOP;
                    }
                    return undefined;
                },
                ask: (candidate) => ({ force: false, settings, owner, providerId: candidate.providerId, joinIngest: ingestFor(candidate, walk.ref)?.key || null }),
                start: async (candidate, i, lease) => {
                    if (clientGone()) throw playbackStrategy.supersededError();
                    out.tried++;
                    // #332: this feed was sending the provider's placeholder a moment ago (held back 3 min; the plan
                    // gives it only when nothing else can play the channel): no connection for a still slate.
                    if (plan && providerRouting.isPlaceholder(candidate.providerId, candidate.channelKey)) throw placeholderError();
                    out.decision = await start(walk, candidate, i, lease);
                    out.chosen = candidate;
                    return true;
                },
                failed: (err, candidate, i) => {
                    // 0180: stopped on request (or overtaken), not a provider failure: nothing
                    // is noted and no later candidate is started.
                    if (err.superseded || !plan || !providerRouting.isProviderFailure(err)) throw err;
                    // #332: found sending its placeholder during this start: the viewer is told so (C-B).
                    out.lastError = !err.placeholder && providerRouting.isPlaceholder(candidate.providerId, candidate.channelKey) ? placeholderError() : err;
                    if (!out.lastError.placeholder) out.placeholderOnly = false;
                    else out.placeholderFrom = candidate;
                    out.failedOver = true;
                    providerRouting.noteStartFailure(candidate, plan.primaryKey);
                    const next = walk.candidates.slice(i + 1)[0];
                    if (walk.candidates.length > 1) console.warn(`[Playback] failover: ${candidate.providerName} (${candidate.via}) failed for "${walk.label || 'channel'}"` +
                        ` - ${clientSafe(redact(err.message)).split('. ')[0]}; ${next ? `trying ${next.providerName} (${next.via})` : 'no provider left'}`);
                }
            });
            return out;
        };

        // #348: what was played instead of the requested channel (another channel of the same live game), or null.
        let fallback = null;
        if (!decision) {
            const walked = await walkCandidates(requested);
            requestedVerdict = { complete: walked.placeholderOnly && walked.tried === requested.candidates.length && !!walked.placeholderFrom,
                from: walked.placeholderFrom };
            ({ decision, chosen, failedOver, lastError } = walked);
            // #348: every copy of the channel is the provider's placeholder: another channel showing the same live game.
            if (!decision && lastError && lastError.placeholder && walked.placeholderOnly && routing && live) {
                const failedOn = lastTried;
                fallback = await gameFallback({
                    sourceId: parseInt(sourceId), channelId, identity: requestedIdentity, eventId: req.body.eventId, userId: req.user ? req.user.id : null,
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
                    console.log(`[Playback] "${requested.label || 'channel'}" is the provider's placeholder; playing "${fallback.channel.name}" for ${fallback.event.title}`);
                }
            }
        }

        if (!decision) {
            // Every candidate that could be admitted failed: say why (the last reason).
            if (lastError) throw lastError;

            // None could be admitted without disturbing somebody: today's 409, for the
            // first candidate; `force` acts on that candidate's provider only.
            const first = candidates[0];
            const verdict = await coordinator.admitViewer({
                force: force === true,
                settings,
                owner,
                providerId: first.providerId,
                joinIngest: ingestFor(first, requested.ref)?.key || null
            });
            if (!verdict.allowed) {
                return sendConflict(res, verdict, { everyProvider: !!routing && routing.providerCount > 1 });
            }

            if (verdict.sacrificed && verdict.sacrificed.length) {
                // Finalise rather than discard: what was captured is kept, and the
                // recording is marked partial so the list explains itself.
                for (const scheduleId of verdict.sacrificed) {
                    try {
                        await recordingEngine.stopForViewer(scheduleId);
                    } catch (err) {
                        console.error('[Playback] Could not stop recording for viewer:', err.message);
                    }
                }
            }
            // PB2 (0233): the shared connection those recordings (and any viewer on it) read is
            // closed now, not left to linger beside the one this play opens.
            for (const key of verdict.closeIngests || []) {
                try { require('../services/ingest').closeKey(key, 'its connection was taken over'); } catch (e) { /* gone */ }
            }
            // Forced onto the first candidate: nothing else to fall to, so it is
            // started as the last one (the full retries).
            lastTried = first;
            try {
                if (clientGone()) throw playbackStrategy.supersededError();
                if (routing && providerRouting.isPlaceholder(first.providerId, first.channelKey)) throw placeholderError(); // #332
                decision = await playbackStrategy.resolve({
                    url: first.url,
                    capabilities: capabilities || {},
                    settings,
                    ffprobePath: req.app.locals.ffprobePath,
                    upscale: upscale === true,
                    audioEncode: audioEncode === true,
                    owner,
                    live,
                    providerId: first.providerId,
                    lease: verdict.lease,
                    ingestSource: ingestFor(first, requested.ref),
                    measure: measureFor(first),
                    liveChannel: routing && live ? first : null, // #348
                    ...(failoverPossible ? { deadlineAt } : {}),
                    ...(showProvider ? { timingNote: `, provider ${first.providerName} (${first.via})` } : {})
                });
            } catch (err) {
                if (!err.superseded && routing && providerRouting.isProviderFailure(err)) providerRouting.noteStartFailure(first, routing.primaryKey);
                const placeholder = !err.superseded && routing && (err.placeholder || providerRouting.isPlaceholder(first.providerId, first.channelKey));
                // Codex (#348): the forced start tries the first copy only: a channel-wide verdict only when it is the only one.
                if (placeholder) requestedVerdict = { complete: candidates.length === 1, from: first };
                if (!err.superseded && !err.placeholder && routing && providerRouting.isPlaceholder(first.providerId, first.channelKey)) throw placeholderError();
                throw err;
            } finally {
                coordinator.releaseUnbound(verdict.lease);
            }
            chosen = first;
        }

        // #348: the channel actually played (the requested one, or the game's next channel).
        const playedLabel = fallback ? fallback.channel.name : requested.label;
        const playedRef = fallback ? fallback.walk.ref : (live ? { sourceId: parseInt(sourceId), channelId } : null);

        if (routing) {
            providerRouting.noteSuccess(chosen);
            const session = decision.sessionId ? require('../services/transcodeSession').getSession(decision.sessionId) : null;
            providerRouting.watchSession(session, chosen, routing.primaryKey, playedLabel);
            // C-J: which provider this play is on, and whether it got there by failing over.
            decision = {
                ...decision,
                provider: {
                    id: chosen.providerId,
                    name: chosen.providerName,
                    role: chosen.role,
                    via: chosen.via,
                    failover: failedOver || routing.primarySkipped
                }
            };
            if (failedOver || routing.primarySkipped) {
                console.log(`[Playback] failover: "${playedLabel || 'channel'}" plays on ${chosen.providerName} (${chosen.via})` +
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
            const interruptions = require('../services/playbackInterruptions');
            const channelLabel = playedLabel || null;
            const providerLabel = chosen ? chosen.providerName : null;
            interruptions.noteResolved({ owner, channel: channelLabel, provider: providerLabel });
            const played = decision.sessionId ? require('../services/transcodeSession').getSession(decision.sessionId) : null;
            // 0190: the Status page names the stream by this.
            if (played && played.options && channelLabel) played.options.channelName = channelLabel;
            if (played && typeof played.once === 'function') {
                played.once('lost', ({ how, providerReason } = {}) => interruptions.noteLost({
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
                    require('../services/streamRelay').adopt(played, {
                        sourceId: playedRef.sourceId, channelId: playedRef.channelId, capabilities: capabilities || {}, settings,
                        ffprobePath: req.app.locals.ffprobePath, upscale: upscale === true, audioEncode: audioEncode === true,
                        owner, channelName: channelLabel, primaryKey: routing.primaryKey, candidate: chosen
                    });
                }
            }
        }

        // PB5 (0235): the client hung up (a browser's stop aborts its resolve) while the start ran:
        // nobody will play this session, so it is given back now rather than left to the idle sweep.
        if (clientGone()) {
            if (decision.sessionId) { try { await require('../services/transcodeSession').removeSession(decision.sessionId); } catch (e) { /* gone */ } }
            return;
        }

        // R12: what this owner is watching now, so a warm request for it is ignored (not when another channel plays).
        if (warmKey && decision.sessionId && !fallback) warming.noteWatching(owner, warmKey, decision.sessionId);

        // #348: the requested channel's start failed as the placeholder; the game's next channel is what was watched.
        if (fallback) {
            channelHealth.recordResolve({ sourceId, channelId, identity: requestedIdentity, ok: false, reason: clientSafe(lastError.message),
                category: requestedVerdict && requestedVerdict.complete ? 'placeholder' : null, owner,
                providerId: requestedVerdict && requestedVerdict.from ? requestedVerdict.from.providerId : (fallback.failedOn ? fallback.failedOn.providerId : null) });
        }
        // Codex (#348): the channel played as its route planned it (source, stable identity, name), never re-read from its
        // position, which a sync may have given another station while it started.
        const playedIdentity = fallback
            ? { sourceId: Number(fallback.channel.sourceId), key: fallback.walk.routing.primaryKey, stableId: fallback.walk.routing.primaryStableId || null,
                name: fallback.channel.name || fallback.walk.routing.channelName || null }
            : requestedIdentity;
        recordHistory(req, playedRef ? playedRef.sourceId : sourceId, playedRef ? playedRef.channelId : channelId, playedIdentity);
        // 0133 (C-G): a start the server answered; the client's events may
        // still turn it into a failed start (channelHealth.clientFailed).
        // 0174: the primary identity's health, whichever provider served it. The client's play-start / play-end that
        // follow land on this row (the owner's pending attempt).
        channelHealth.recordResolve({ sourceId: playedRef ? playedRef.sourceId : sourceId, channelId: playedRef ? playedRef.channelId : channelId,
            identity: playedIdentity, ok: true, owner, providerId: chosen.providerId });

        console.log(`[Playback] ${decision.strategy} — ${decision.reason}${decision.warm ? ' (warm: adopted a session started ahead)' : ''}`);
        playbackEvents.noteResolve(owner, { channel: playedLabel || eventChannel, strategy: decision.strategy, videoMode: decision.videoMode || null,
            provider: (fallback ? fallback.walk.showProvider : showProvider) ? chosen.providerName : null });
        // Codex r8 fix: asked for by identity: the bare id the server played (the client's may be from before a reorder)
        res.json(stableId && live ? { ...decision, channelId } : decision);
    } catch (err) {
        // 0180: a start overtaken by the same viewer's next play. Not a failure: no
        // failure event, no channel-health row, nothing for the breaker. 499 is used
        // because no client reads it as a provider error or a prompt (409 is the
        // conflict prompt); the web player ignores it and the Apple client has moved on.
        if (err.superseded) {
            return res.status(499).json({ error: playbackStrategy.SUPERSEDED_MESSAGE, superseded: true });
        }
        console.error('[Playback] Resolve failed:', redact(err.detail ? `${err.detail} - ${err.message}` : err.message));
        // 0118 (C-B): never a URL in what the client is sent, whatever the error.
        const safe = clientSafe(redact(err.message));
        const provider = lastTried && lastTried.providerName ? lastTried.providerName : null;
        playbackEvents.record({ type: 'failure', owner: eventOwner, channel: eventChannel, reason: safe, provider });
        // 0133 (C-G): a failed start, when it names a channel in the playlist.
        channelHealth.recordResolve({ sourceId: req.body?.sourceId, channelId: req.body?.channelId, identity: requestedIdentity, ok: false, reason: safe,
            category: err.placeholder === true && requestedVerdict && requestedVerdict.complete ? 'placeholder' : null, owner: eventOwner,
            providerId: err.placeholder === true && requestedVerdict && requestedVerdict.from ? requestedVerdict.from.providerId : (lastTried ? lastTried.providerId : null) });
        res.status(err.status || 500).json({ error: safe, info: err.info });
    }
});

/**
 * POST /api/playback/warm
 *
 * Body: the same as resolve for a channel - { sourceId, channelId, capabilities, upscale?, audioEncode? }.
 *
 * A client that can guess the channel its viewer will play next asks for it to be started ahead,
 * so a following resolve finds the session already running (R12; services/channelWarming.js).
 * Only ever on a provider connection nobody is using: nothing is reclaimed and nobody is asked.
 *
 *   204  nothing was warmed (the warmNextChannel setting is off, the
 *        owner is already watching that channel, no connection is free, or the start failed)
 *   200  { warm: true, ttlSec, refreshed }: a warm session for this channel exists and
 *        lives ttlSec more seconds (refreshed: it was already warm and its time was extended)
 *   400  no sourceId/channelId
 */
router.post('/warm', requireToken, async (req, res) => {
    try {
        const { sourceId, channelId, capabilities, upscale, audioEncode } = req.body || {};
        if (sourceId === undefined || channelId === undefined) {
            return res.status(400).json({ error: 'Provide sourceId and channelId' });
        }
        const settings = { ...(await db.settings.get()), ffmpegPath: req.app.locals.ffmpegPath || 'ffmpeg' };
        const warming = require('../services/channelWarming');
        if (!warming.enabled(settings)) return res.status(204).end();
        const owner = require('../services/streamCoordinator').ownerKey(req.user);
        const result = await warming.warm({
            owner, sourceId, channelId, capabilities: capabilities || {}, upscale: upscale === true, audioEncode: audioEncode === true,
            settings, ffprobePath: req.app.locals.ffprobePath
        });
        if (!result) return res.status(204).end();
        res.json({ warm: true, ttlSec: result.ttlSec, refreshed: result.refreshed });
    } catch (err) {
        // A guess must never be the reason anything fails: say nothing was done.
        console.warn('[Warm] request failed:', redact(err && err.message));
        if (!res.headersSent) res.status(204).end();
    }
});

/**
 * #348: the requested channel is the provider's placeholder on every copy: play another channel showing the same live
 * game. The game is the one live sport event (C-I, kind "event") listing the channel now (by source and stable id, else
 * id), or `eventId` when a client names it (only if it is such an event and lists the channel). Its other channels are
 * tried in C-I's order through each one's own routing plan and candidate walk (`walkCandidates`: never one that would
 * disturb another viewer or a recording), skipping the same stream (source + identity), any whose every candidate was
 * just found sending the placeholder, any whose own airing is not on now, and stopping once less than MIN_START_MS of the
 * resolve's deadline is left. -> { walked, walk, channel, event } for the first that plays, or null.
 */
async function gameFallback({ sourceId, channelId, identity = null, eventId = null, userId = null, deadlineAt, walkOf, walkCandidates, stopped }) {
    // Codex (#348): the requested channel as it was planned, never re-read from its position (a sync may have reused it).
    const failedKey = identity && identity.key != null ? String(identity.key) : bareChannelId(channelId);
    let event = null;
    try {
        event = require('../services/sportsEvents').liveEventFor({ sourceId, stableId: identity ? identity.stableId : null,
            itemId: bareChannelId(channelId), eventId: typeof eventId === 'string' && eventId ? eventId : null, userId });
    } catch (err) {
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
        if (Number.isFinite(channel.start) && Number.isFinite(channel.end) && !(channel.start <= now && now < channel.end)) continue; // not airing it now
        if (deadlineAt - now < providerRouting.MIN_START_MS) {
            console.warn(`[Playback] game fallback: stopped: less than ${providerRouting.MIN_START_MS / 1000}s left of the resolve`);
            break;
        }
        if (stopped()) throw playbackStrategy.supersededError();
        let plan;
        try { plan = await providerRouting.plan(Number(channel.sourceId), channel.id); } catch (e) { continue; } // not playable here
        if (Number(channel.sourceId) === Number(sourceId) && String(plan.primaryKey) === failedKey) continue;
        if (plan.candidates.every(c => providerRouting.isPlaceholder(c.providerId, c.channelKey))) continue; // the slate a moment ago
        const walk = walkOf(plan, { sourceId: Number(channel.sourceId), channelId: channel.id }, deadlineAt, channel.name || plan.channelName || null);
        let walked;
        try {
            walked = await walkCandidates(walk);
        } catch (err) {
            if (err.superseded) throw err;
            console.warn(`[Playback] game fallback: "${channel.name || 'channel'}" could not start - ${clientSafe(redact(err.message)).split('. ')[0]}`);
            continue;
        }
        if (walked.decision) return { walked, walk, channel, event };
        // Codex (#348): this channel of the game is the provider's placeholder too: its health says so, so it sinks in
        // the game's order as the requested one does (a channel that played after a failover of its own is a success).
        // Codex (#348): only when every copy was seen as the placeholder (none passed over as busy or left untried when the
        // time ran out), under the provider that sent it.
        if (walked.lastError && walked.lastError.placeholder && walked.placeholderOnly && walked.tried === walk.candidates.length && walked.placeholderFrom) {
            channelHealth.recordResolve({ sourceId: Number(channel.sourceId), channelId: channel.id, ok: false, category: 'placeholder',
                reason: clientSafe(walked.lastError.message), identity: { sourceId: Number(channel.sourceId), key: plan.primaryKey, name: channel.name || plan.channelName || null },
                providerId: walked.placeholderFrom.providerId });
        }
    }
    return null;
}

/** #348: a built C-I channel as the playlist has it now: by source + stable id when it has one (null if gone), else as listed. */
function currentRow(listed) {
    if (!listed || !listed.stableId) return listed || null;
    try {
        const row = getDb().prepare(`
            SELECT item_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ?
            ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC LIMIT 1
        `).get(Number(listed.sourceId), String(listed.stableId));
        return row ? { ...listed, id: row.item_id, name: row.name || listed.name } : null;
    } catch (e) { return null; }
}

/**
 * #348 (Codex): a play of a channel with a stable identity is recorded on the user's row for that identity (the recent
 * list joins on it), never upserted on a position a sync may have given another channel since. The row's
 * `channel_item_id` (part of the key) is the channel's current position; when another identity's row already holds that
 * position, `stable:<id>` stands in, so neither overwrites the other.
 */
function recordHistoryByIdentity(user, sourceId, stableId, name, fallbackItemId) {
    const db = getDb();
    const now = Date.now();
    const current = db.prepare(`
        SELECT item_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ?
        ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC LIMIT 1
    `).get(sourceId, stableId);
    const label = name || (current && current.name) || null;
    const mine = db.prepare('SELECT channel_item_id FROM channel_history WHERE user_id = ? AND source_id = ? AND stable_id = ? ORDER BY watched_at DESC LIMIT 1')
        .get(user, sourceId, stableId);
    if (mine) {
        db.prepare(`UPDATE channel_history SET watched_at = ?, play_count = play_count + 1, channel_name = COALESCE(?, channel_name)
                    WHERE user_id = ? AND source_id = ? AND channel_item_id = ?`).run(now, label, user, sourceId, mine.channel_item_id);
        return;
    }
    let itemId = (current && current.item_id) || fallbackItemId;
    const taken = db.prepare('SELECT stable_id FROM channel_history WHERE user_id = ? AND source_id = ? AND channel_item_id = ?').get(user, sourceId, itemId);
    if (taken) itemId = `stable:${stableId}`;
    db.prepare(`
        INSERT INTO channel_history (user_id, source_id, channel_item_id, channel_name, watched_at, play_count, stable_id)
        VALUES (?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(user_id, source_id, channel_item_id) DO UPDATE SET
            watched_at = excluded.watched_at, play_count = play_count + 1, channel_name = COALESCE(excluded.channel_name, channel_name)
        WHERE stable_id = excluded.stable_id
    `).run(user, sourceId, itemId, label, now, stableId);
}

/** The 409 a client repeats with force. */
function sendConflict(res, verdict, { everyProvider = false } = {}) {
    const isViewer = verdict.conflict && verdict.conflict.type === 'viewer-in-progress';
    // 0174: when more than one provider carries the channel and all were full, the
    // message says so; the shape is unchanged (C-B/C-E).
    const conflict = everyProvider && verdict.conflict
        ? { ...verdict.conflict, message: everyProviderMessage(verdict.conflict) }
        : verdict.conflict;
    return res.status(409).json({
        error: 'Provider stream is in use',
        conflict,
        // The caller repeats the request with force to proceed.
        resolution: isViewer
            ? 'Repeat this request with "force": true to stop the other stream and watch.'
            : 'Repeat this request with "force": true to stop the recording and watch.'
    });
}

function everyProviderMessage(conflict) {
    if (conflict.type === 'recording-in-progress') {
        return `Every provider that carries this channel is in use. "${conflict.title}" is recording on ${conflict.channelName}, so watching now will stop that recording. What has been recorded so far is kept.`;
    }
    return 'Every provider that carries this channel is in use. Watching here will stop another device\'s stream.';
}

/**
 * Record what was watched, when the caller identified a channel and we
 * know who is asking. Best effort: history is a convenience and must
 * never be the reason playback fails.
 */
function recordHistory(req, sourceId, channelId, identity = null) {
    if (sourceId !== undefined && channelId !== undefined && req.user && identity && identity.stableId) {
        try { recordHistoryByIdentity(String(req.user.id), Number(identity.sourceId ?? sourceId), String(identity.stableId), identity.name || null, bareChannelId(channelId)); } catch (e) {
            console.warn('[Playback] Could not record history:', e.message);
        }
        return;
    }
    if (sourceId !== undefined && channelId !== undefined && req.user) {
        try {
            const stripped = bareChannelId(channelId);
            // Name and identity from the same lookup: the identity is what makes
            // the row survive the provider reordering its playlist.
            const row = getDb().prepare(`
                SELECT name, stable_id FROM playlist_items
                WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
            `).get(parseInt(sourceId), stripped);
            // #348 (Codex): the planned identity wins over the row now at that position (a sync may have reused it).
            const name = (identity && identity.name) || row?.name || null;
            const stableId = identity ? (identity.stableId || null) : (row?.stable_id || null);

            getDb().prepare(`
                INSERT INTO channel_history (user_id, source_id, channel_item_id, channel_name, watched_at, play_count, stable_id)
                VALUES (?, ?, ?, ?, ?, 1, ?)
                ON CONFLICT(user_id, source_id, channel_item_id) DO UPDATE SET
                    watched_at = excluded.watched_at,
                    channel_name = COALESCE(excluded.channel_name, channel_name),
                    play_count = play_count + 1,
                    -- Refreshed on every play: a row written before the channel
                    -- moved must not keep pointing at where it used to be.
                    stable_id = COALESCE(excluded.stable_id, stable_id)
            `).run(String(req.user.id), parseInt(sourceId), stripped, name, Date.now(), stableId);
        } catch (e) {
            console.warn('[Playback] Could not record history:', e.message);
        }
    }
}

/**
 * GET /api/playback/conflict
 *
 * What a playing client should surface, if anything. Polled during playback;
 * returns null when there is nothing to say. Keeping this separate from
 * resolve means a client can be told about an approaching recording without
 * having to ask to play something first.
 */
router.get('/conflict', requireToken, async (req, res) => {
    try {
        const settings = await db.settings.get();
        const coordinator = require('../services/streamCoordinator');
        // 0173: a viewer is asked only about a recording that needs the provider
        // it is watching on. Not watching anything (or not identified): as before.
        const providerId = coordinator.ownerProvider(coordinator.ownerKey(req.user));
        res.json(coordinator.pendingPrompt(settings, providerId) || null);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/playback/:sessionId/terminal-status
 *
 * "Did my stream stop because someone else took it, or did it just break?"
 *
 * A displaced client only sees a 404 on its playlist or segments, which looks
 * exactly like an expired session or a stalled feed. If it recovers from that
 * by re-resolving, it takes the provider's only connection back off whoever
 * just got it, and the two trade the stream back and forth - and owner equality
 * cannot stop that, because two browsers signed in as the same person are both
 * `user:<id>`.
 *
 * So: `taken-over` means stop and say so; `none` means recover as before.
 *
 * Bearer auth, not the optional auth `/conflict` uses: the answer is about the
 * caller's own session and is worthless without knowing who is asking. Every
 * case that is not "your session, replaced by another viewer, recently" is
 * `none`, including somebody else's session and one that never existed, so a
 * caller cannot use this to discover that anyone is watching anything.
 */
router.get('/:sessionId/terminal-status', requireToken, (req, res) => {
    const coordinator = require('../services/streamCoordinator');
    const owner = coordinator.ownerKey(req.user);
    // 0189: a relay's stream is known to the coordinator by its playing leg's id.
    const playingId = require('../services/streamRelay').playingSessionId(req.params.sessionId);
    res.json({ status: coordinator.terminalStatus(playingId, owner) });
});

/**
 * POST /api/playback/conflict/decline  { scheduleId }
 *
 * The viewer keeps watching. The recording is not cancelled — it waits, and
 * starts as soon as playback stops. Declining is remembered so the same
 * recording never asks twice.
 */
router.post('/conflict/decline', requireToken, (req, res) => {
    try {
        const { scheduleId } = req.body || {};
        if (scheduleId === undefined) return res.status(400).json({ error: 'scheduleId is required' });
        const coordinator = require('../services/streamCoordinator');
        // 1081 (#329): only a prompt for the pool this viewer watches on (as GET /conflict shows them). 1082 (Codex fix
        // check): a viewer whose stream has ended has nothing to keep, so its late answer declines nothing (it could
        // otherwise decline a moved schedule's new prompt on another pool).
        const owner = coordinator.ownerKey(req.user);
        const watching = coordinator.activeStreams().some(s => s.owner === owner && !s.warm);
        if (!watching) return res.json({ success: false });
        res.json({ success: coordinator.declinePrompt(scheduleId, coordinator.ownerProvider(owner)) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/playback/client-event
 *
 * A client reporting something it saw that the server cannot: today, the web
 * player's <video> element failing to play a stream. Written to the server log
 * so the reason sits next to the ffmpeg lines from the same moment in `docker
 * logs`, rather than only in a browser console.
 *
 * Diagnostics only: whitelisted fields, bounded, no URLs, rate limited, and it
 * never affects playback.
 */
const clientEventLimiter = createLimiter({ windowMs: 60 * 1000, max: 30 });
// Measurement events (play-start / play-end) have their own budget: two per channel
// change is a lot of traffic when someone is flicking through channels, and it must
// never use up the allowance that media-error and start-timeout reports depend on.
const measurementLimiter = createLimiter({ windowMs: 60 * 1000, max: 120 });
// #36 (0908): a play-start's zapMs above this is not a real wait (the client gives up a start after 20 s).
const ZAP_LIMIT_MS = 120 * 1000;

router.post('/client-event', requireToken, (req, res) => {
    const key = req.socket?.remoteAddress || 'unknown';
    const body = req.body || {};
    const isMeasurement = body.event === 'play-start' || body.event === 'play-end';
    const limiter = isMeasurement ? measurementLimiter : clientEventLimiter;
    if (limiter.check(key).blocked) return res.status(204).end(); // drop quietly
    limiter.record(key);
    if (!isMeasurement && body.event !== 'media-error' && body.event !== 'start-timeout' && body.event !== 'av-desync') {
        return res.status(400).json({ error: 'Unknown event' });
    }

    const coordinator = require('../services/streamCoordinator');
    const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : '?');

    if (body.event === 'av-desync') {
        // #268: the player's "Sound out of step" mark, stamped beside the owner's relay as it stands now. Diagnostics
        // only: whitelisted numbers in range (else ?), a real boolean, names; never a URL or a provider's address.
        const owner = coordinator.ownerKey(req.user);
        const inRange = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
        const r1 = (v) => (v === null ? '?' : String(Math.round(v * 10) / 10));
        const t = inRange(body.currentTime, 0, 1e7), buffered = inRange(body.bufferedEnd, 0, 1e7), behind = inRange(body.behindLive, 0, 86400);
        const rate = inRange(body.rate, 0, 4), stalls = inRange(body.stalls, 0, 1e6), watched = inRange(body.watchedSec, 0, 1e7);
        const catchingUp = typeof body.catchingUp === 'boolean' ? body.catchingUp : null;
        const name = (v) => require('../redact').stripUrls(text(v, 200)).slice(0, 40).trim().replace(/\s+/g, '_') || '?';
        let relayText = 'relay=none';
        let relayProvider = null;
        try {
            const relay = owner ? require('../services/streamRelay').forOwner(owner) : null;
            if (relay) {
                const b = relay.brief();
                relayProvider = b.provider;
                relayText = `relay=${name(b.id)} leg=${b.leg} provider=${name(b.provider)} switches=${b.switches} ` +
                    `since-last-switch=${b.sinceLastSwitchSec === null ? 'none' : `${b.sinceLastSwitchSec}s`} standby=${b.standby}`;
            }
        } catch (e) { /* observation only: the mark is still logged */ }
        console.log(`[Player] av-desync t=${r1(t)}s buffered=${r1(buffered)}s behind=${r1(behind)}s rate=${rate === null ? '?' : Math.round(rate * 1000) / 1000} ` +
            `catching-up=${catchingUp === null ? '?' : catchingUp} stalls=${stalls === null ? '?' : Math.round(stalls)} ` +
            `watched=${watched === null ? '?' : Math.round(watched)}s from=${owner || 'unknown'} ${relayText}`);
        const last = playbackEvents.lastResolveFor(owner) || {};
        const said = [behind === null ? null : `behind ${r1(behind)}s`, rate === null ? null : `rate ${Math.round(rate * 1000) / 1000}`,
            catchingUp ? 'catching up' : null].filter(Boolean).join(', ');
        playbackEvents.record({ type: 'av-desync', owner, channel: last.channel, provider: relayProvider || last.provider,
            stalls: stalls === null ? null : Math.round(stalls), watchedSec: watched === null ? null : Math.round(watched),
            reason: said || null });
        return res.status(204).end();
    }

    if (isMeasurement) {
        // Informational, not a fault: plain log, one greppable line.
        //   docker logs pigtv | grep -E "play-start|play-end"
        const secs = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? `${(ms / 1000).toFixed(1)}s` : '?');
        const how = `${text(body.strategy, 20)}(${text(body.container, 12) || '-'}` +
            `${body.videoMode ? `, video ${text(body.videoMode, 10)}` : ''}) hls-delivery=${body.hlsDelivery === true ? 'on' : 'off'}`;
        const from = `from=${coordinator.ownerKey(req.user) || 'unknown'}`;
        // 0124: the status page's recent plays; the channel is what this owner last resolved.
        const owner = coordinator.ownerKey(req.user);
        const last = playbackEvents.lastResolveFor(owner) || {};
        const sec = (ms) => (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 100) / 10 : null);
        if (body.event === 'play-start') {
            // 0384 (D-39): which part of the app the play started from ("sport-front", "tv", "guide"...; Apple 89),
            // so the TV tab's use can be measured. Optional: an older client sends none.
            const origin = typeof body.origin === 'string' && body.origin.trim() ? text(body.origin, 24).trim() || null : null;
            // #36 (0487): where the start went (resolve, ready, mode, frame; optional, an older client sends none)
            const phases = startPhases.clean(body.phases);
            const phaseText = startPhases.logText(phases);
            // #36 (0908): the press to the first picture, the whole wait (totalMs starts at the resolve). Optional; a value
            // that is not a whole number of ms from 0 to 120000 is ignored, never refused.
            const zapSec = Number.isInteger(body.zapMs) && body.zapMs >= 0 && body.zapMs <= ZAP_LIMIT_MS
                ? sec(body.zapMs) : null;
            console.log(`[Player] play-start via ${how} resolve=${secs(body.resolveMs)} first-picture=${secs(body.totalMs)} ${from}${origin ? ` origin=${origin}` : ''}${phaseText ? ` phases=${phaseText}` : ''}${zapSec === null ? '' : ` zap=${zapSec.toFixed(1)}s`}`);
            playbackEvents.record({ type: 'play-start', owner, channel: last.channel, start: last.start, provider: last.provider,
                strategy: text(body.strategy, 20), videoMode: body.videoMode ? text(body.videoMode, 10) : last.videoMode,
                firstPictureSec: sec(body.totalMs), resolveSec: sec(body.resolveMs), origin, phases, zapSec });
            channelHealth.clientStarted(owner, sec(body.totalMs));
        } else {
            console.log(`[Player] play-end via ${how} watched=${num(body.watchedSec)}s stalls=${num(body.stalls)} ${from}`);
            playbackEvents.record({ type: 'play-end', owner, channel: last.channel, provider: last.provider, strategy: text(body.strategy, 20),
                watchedSec: typeof body.watchedSec === 'number' ? body.watchedSec : null,
                stalls: typeof body.stalls === 'number' ? body.stalls : null });
            // 0142: the stalls count towards the channel's health.
            channelHealth.clientEnded(owner, body.watchedSec, body.stalls);
        }
        return res.status(204).end();
    }

    const state = `networkState=${num(body.networkState)} readyState=${num(body.readyState)} ` +
        `t=${num(body.currentTime)}s buffered=${num(body.bufferedEnd)}s from=${coordinator.ownerKey(req.user) || 'unknown'}`;

    const eventOwner = coordinator.ownerKey(req.user);
    const lastChannel = (playbackEvents.lastResolveFor(eventOwner) || {}).channel;
    // 0133 (C-G): before any play-start, this is the owner's last start failing.
    channelHealth.clientFailed(eventOwner);
    if (body.event === 'start-timeout') {
        // Nothing played for `waited` seconds and there was no error to report.
        console.warn(`[Player] start-timeout via ${text(body.strategy, 20)} path=${text(body.path, 80)} waited=${num(body.waitedSec)}s ${state}`);
        playbackEvents.record({ type: 'failure', owner: eventOwner, channel: lastChannel, strategy: text(body.strategy, 20),
            reason: `Nothing played after ${num(body.waitedSec)}s (start-timeout)` });
    } else {
        playbackEvents.record({ type: 'failure', owner: eventOwner, channel: lastChannel, strategy: text(body.strategy, 20),
            reason: `Player media error ${text(body.codeName, 30)} (${num(body.code)})` });
        console.warn(
            `[Player] media-error ${text(body.codeName, 30)}(${num(body.code)}) via ${text(body.strategy, 20)} ` +
            `path=${text(body.path, 80)} msg="${redact(text(body.message, 200))}" ${state}`
        );
    }
    res.status(204).end();
});

/**
 * DELETE /api/playback/:sessionId
 *
 * Release whatever resolve() started. Clients should call this when they stop
 * playing: every session holds an ffmpeg process and a connection to the
 * provider, which matters when the provider allows only one. The account that
 * started the session (or a device paired to it) or an admin may end it; anyone
 * else gets a 403 and the session keeps running (services/sessionAccess.js).
 */
/**
 * #37 (Mark, 30 Oct): POST /api/playback/:sessionId/pause { paused: Bool } -> { pausedUntil }. The player says a live
 * play is paused (or resumed): its stream then keeps its provider connection up to 30 minutes (the sweep leaves it,
 * another device is asked rather than given it, a recording that needs it still takes it), and is idle as usual after.
 * Only its own viewer (or an admin) may say so; a relay's id means its playing leg.
 */
router.post('/:sessionId/pause', requireToken, (req, res) => {
    const { sessionId } = req.params;
    if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ error: 'paused must be true or false' });
    if (!require('../services/sessionAccess').mayEnd(req.user, sessionId)) {
        return res.status(403).json({ error: 'Only the viewer who started this stream, or an admin, can pause it' });
    }
    const transcodeSession = require('../services/transcodeSession');
    const session = transcodeSession.peekSession(require('../services/streamRelay').playingSessionId(sessionId));
    if (!session) return res.status(404).json({ error: 'Stream not found' });
    res.json({ pausedUntil: session.setPaused(req.body.paused) || null });
});

router.delete('/:sessionId', requireToken, async (req, res) => {
    const { sessionId } = req.params;
    try {
        if (!require('../services/sessionAccess').mayEnd(req.user, sessionId)) {
            return res.status(403).json({ error: 'Only the viewer who started this stream, or an admin, can stop it' });
        }
        const transcodeSession = require('../services/transcodeSession');
        // 0189: a relay ends with every leg it has; else the one session.
        if (!(await require('../services/streamRelay').close(sessionId))) await transcodeSession.removeSession(sessionId);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Exposed so tests can lower the ceiling.
router.clientEventLimiter = clientEventLimiter;
router.measurementLimiter = measurementLimiter;

module.exports = router;
