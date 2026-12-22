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

import express from 'express';
/** The limiters are on the router for the tests. */
const router: express.Router & { clientEventLimiter?: RateLimiter; measurementLimiter?: RateLimiter } = express.Router();
import * as db from '../db.mts';
import { redact, stripUrls } from '../redact.mts';
import { streamAuth } from '../auth.mts';
import { createLimiter } from '../services/rateLimit.mts';
import { resolvePlay } from '../services/playbackResolve.mts';
import * as playbackEvents from '../services/playbackEvents.mts';
import * as startPhases from '../services/startPhases.mts';
import * as channelHealth from '../services/channelHealth.mts';

type RateLimiter = ReturnType<typeof createLimiter>;

// P0-3: resolve spends the provider's single upstream slot and starts ffmpeg;
// the delete can kill anyone's session. Both must carry a token. streamAuth
// accepts a bearer header (webapp and native both send one) or a ?token=, and
// rejects a request that has neither. R01: so do /conflict and
// /conflict/decline - both clients always send a token, and without one anyone
// on the network could read a viewer's recording prompt or dismiss it for them.
const requireToken = streamAuth;

import * as coordinator from '../services/streamCoordinator.mts';
import * as warming from '../services/channelWarming.mts';
import * as transcodeSession from '../services/transcodeSession.mts';
import * as streamRelay from '../services/streamRelay.mts';
import * as sessionAccess from '../services/sessionAccess.mts';

/**
 * POST /api/playback/resolve
 *
 * Body: { sourceId, channelId, stableId? }: a play names a channel of the playlist, never an address (1136)
 *       capabilities: { hevc, av1, ac3, eac3, flac, heaac, hls, fmp4 }
 *       upscale: boolean
 *
 * Returns: { strategy, url, container, reason, info, sessionId? }
 */
router.post('/resolve', requireToken, async (req, res) => {
    const answer = await resolvePlay({ user: req.user, request: req.body, locals: req.app.locals,
        // The client hung up while we were busy: nobody is left to start a stream for (R11).
        clientGone: () => !!(res.socket && res.socket.destroyed) });
    if (answer) res.status(answer.status).json(answer.body);
});

/**
 * POST /api/playback/warm
 *
 * Body: the same as resolve for a channel - { sourceId, channelId, capabilities, upscale?, audioEncode? }.
 *
 * A client that can guess the channel its viewer will play next asks for it to be started ahead,
 * so a following resolve finds the session already running (R12; services/channelWarming.mts).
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
        if (!warming.enabled(settings)) return res.status(204).end();
        const owner = coordinator.ownerKey(req.user);
        const result = await warming.warm({
            owner, sourceId, channelId, capabilities: capabilities || {}, upscale: upscale === true, audioEncode: audioEncode === true,
            settings, ffprobePath: req.app.locals.ffprobePath
        });
        if (!result) return res.status(204).end();
        res.json({ warm: true, ttlSec: result.ttlSec, refreshed: result.refreshed });
    } catch (err: any) {
        // A guess must never be the reason anything fails: say nothing was done.
        console.warn('[Warm] request failed:', redact(err && err.message));
        if (!res.headersSent) res.status(204).end();
    }
});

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
        // 0173: a viewer is asked only about a recording that needs the provider
        // it is watching on. Not watching anything (or not identified): as before.
        const providerId = coordinator.ownerProvider(coordinator.ownerKey(req.user));
        res.json(coordinator.pendingPrompt(settings, providerId) || null);
    } catch (err: any) {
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
    const owner = coordinator.ownerKey(req.user);
    // 0189: a relay's stream is known to the coordinator by its playing leg's id.
    const playingId = streamRelay.playingSessionId(req.params.sessionId);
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
        // 1081 (#329): only a prompt for the pool this viewer watches on (as GET /conflict shows them). 1082 (Codex fix
        // check): a viewer whose stream has ended has nothing to keep, so its late answer declines nothing (it could
        // otherwise decline a moved schedule's new prompt on another pool).
        const owner = coordinator.ownerKey(req.user);
        const watching = coordinator.activeStreams().some(s => s.owner === owner && !s.warm);
        if (!watching) return res.json({ success: false });
        res.json({ success: coordinator.declinePrompt(scheduleId, coordinator.ownerProvider(owner)) });
    } catch (err: any) {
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

    const text = (v: unknown, max: number): string => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
    const num = (v: unknown): number | string => (typeof v === 'number' && Number.isFinite(v) ? v : '?');

    if (body.event === 'av-desync') {
        // #268: the player's "Sound out of step" mark, stamped beside the owner's relay as it stands now. Diagnostics
        // only: whitelisted numbers in range (else ?), a real boolean, names; never a URL or a provider's address.
        const owner = coordinator.ownerKey(req.user);
        const inRange = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
        const r1 = (v: number | null): string => (v === null ? '?' : String(Math.round(v * 10) / 10));
        const t = inRange(body.currentTime, 0, 1e7), buffered = inRange(body.bufferedEnd, 0, 1e7), behind = inRange(body.behindLive, 0, 86400);
        const rate = inRange(body.rate, 0, 4), stalls = inRange(body.stalls, 0, 1e6), watched = inRange(body.watchedSec, 0, 1e7);
        const catchingUp = typeof body.catchingUp === 'boolean' ? body.catchingUp : null;
        const name = (v: unknown): string => stripUrls(text(v, 200)).slice(0, 40).trim().replace(/\s+/g, '_') || '?';
        let relayText = 'relay=none';
        let relayProvider = null;
        try {
            const relay = owner ? streamRelay.forOwner(owner) : null;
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
        const secs = (ms: unknown): string => (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? `${(ms / 1000).toFixed(1)}s` : '?');
        const how = `${text(body.strategy, 20)}(${text(body.container, 12) || '-'}` +
            `${body.videoMode ? `, video ${text(body.videoMode, 10)}` : ''}) hls-delivery=${body.hlsDelivery === true ? 'on' : 'off'}`;
        const from = `from=${coordinator.ownerKey(req.user) || 'unknown'}`;
        // 0124: the status page's recent plays; the channel is what this owner last resolved.
        const owner = coordinator.ownerKey(req.user);
        const last = playbackEvents.lastResolveFor(owner) || {};
        const sec = (ms: unknown): number | null => (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? Math.round(ms / 100) / 10 : null);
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
 * else gets a 403 and the session keeps running (services/sessionAccess.mts).
 */
/**
 * #37 (Mark, 30 Oct): POST /api/playback/:sessionId/pause { paused: Bool } -> { pausedUntil }. The player says a live
 * play is paused (or resumed): its stream then keeps its provider connection up to 30 minutes (the sweep leaves it,
 * another device is asked rather than given it, a recording that needs it still takes it), and is idle as usual after.
 * Only its own viewer (or an admin) may say so; a relay's id means its playing leg.
 */
router.post('/:sessionId/pause', requireToken, (req, res) => {
    const { sessionId } = req.params as { sessionId: string };
    if (typeof req.body?.paused !== 'boolean') return res.status(400).json({ error: 'paused must be true or false' });
    if (!sessionAccess.mayEnd(req.user, sessionId)) {
        return res.status(403).json({ error: 'Only the viewer who started this stream, or an admin, can pause it' });
    }
    const session = transcodeSession.peekSession(streamRelay.playingSessionId(sessionId));
    if (!session) return res.status(404).json({ error: 'Stream not found' });
    res.json({ pausedUntil: session.setPaused(req.body.paused) || null });
});

router.delete('/:sessionId', requireToken, async (req, res) => {
    const { sessionId } = req.params as { sessionId: string };
    try {
        if (!sessionAccess.mayEnd(req.user, sessionId)) {
            return res.status(403).json({ error: 'Only the viewer who started this stream, or an admin, can stop it' });
        }
        // 0189: a relay ends with every leg it has; else the one session.
        if (!(await streamRelay.close(sessionId))) await transcodeSession.removeSession(sessionId);
        res.json({ success: true });
    } catch (err: any) {
        res.status(500).json({ error: err.message });
    }
});

// Exposed so tests can lower the ceiling.
router.clientEventLimiter = clientEventLimiter;
router.measurementLimiter = measurementLimiter;

export default router;
