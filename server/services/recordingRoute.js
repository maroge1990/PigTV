/**
 * Which provider and connection a recording uses: a schedule's stream address, its candidates (0177, #332), the first
 * free one, the shared-ingest feed it joins (Wave 5, #324, #333), and the coordinator's verdict for a due start.
 * Split out of recordingEngine.js (audit, Dec 2026); the engine re-exports what the API and tests use. It holds no
 * state of the engine's: what it reads is the coordinator, the shared ingest and providerRouting.
 */
const { sources: sourcesDb, getUserAgent } = require('../db');
const coordinator = require('./streamCoordinator');
const providerRouting = require('./providerRouting');
const ingest = require('./ingest');
const { stripUrls } = require('../redact'); // #315: logged and stored error texts carry no host or port

// #333: candidates the shared ingest refused as a file with a length (feedFor), read once by the direct capture's spawn.
const finiteAnswers = new WeakSet();

/**
 * The identity (stable_id) of the channel a caller named, accepting the composite id the web app sends and the
 * bare one the native client does. Null when the channel is not in the playlist or has no identity, and on any
 * error: never the reason a recording cannot be scheduled. The lookup is providerRouting's (D-6, #274).
 */
function channelIdentity(sourceId, channelItemId) {
    return providerRouting.channelIdentity(sourceId, channelItemId)?.stableId || null;
}

/**
 * A schedule's stream address: providerRouting.streamUrlFor (D-6, #274), the same resolve a play makes, with
 * the schedule's identity (DVR-2: on M3U, that identity only) and `buildUnlistedXtream` - a recording scheduled
 * earlier is still attempted on Xtream when a sync has dropped its stream id from the list.
 * Throws plain Errors with the texts a failed schedule has always shown (its `error`).
 */
async function resolveStreamUrl(sourceId, channelItemId, stableId = null) {
    try {
        return await providerRouting.streamUrlFor({ sourceId, channelId: channelItemId, stableId, buildUnlistedXtream: true });
    } catch (err) {
        if (err && err.unresolved === providerRouting.UNRESOLVED.source) throw new Error(`Source ${sourceId} not found`);
        if (err && err.unresolved === providerRouting.UNRESOLVED.channel) throw new Error(`Channel ${channelItemId} not found for source ${sourceId}`);
        if (err && err.unresolved === providerRouting.UNRESOLVED.url) throw new Error(`No stream URL available for channel ${channelItemId}`);
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Which provider a recording uses (0177, multi-provider brief 2.7; default path)
//
// The same ordered candidates a play gets (providerRouting.plan: the primary, its
// own "(Backup)" sibling unless the primary is down, then the backups in their
// Settings → Providers order). The primary candidate's stream is still found the way
// it always was (resolveStreamUrl: the schedule's channel identity first), and plan
// is asked about the playlist row that identity names now, so both agree on the
// channel. With no backup configured the route is the primary alone and every
// decision below is exactly the one made before. #288: one difference - with every candidate held back (quarantined
// or down), a recording gets all of them, the one that failed longest ago first, where a play gets the primary alone.
// ---------------------------------------------------------------------------

/**
 * The item_id the schedule's channel has now (by its identity, as resolveStreamUrl finds it), or
 * null when the identity is no longer in the playlist (DVR-2: never its old, possibly reused, position).
 */
function currentItemId(source, schedule) {
    if (!source || source.type === 'xtream' || !schedule.channel_stable_id) return schedule.channel_item_id;
    const row = providerRouting.channelRow(schedule.source_id, null, schedule.channel_stable_id);
    return row ? row.item_id : null;
}

/**
 * { candidates: [{ providerId, providerName, role, via, url, channelKey }], primaryKey, multi }.
 * Throws what resolveStreamUrl throws (the schedule then fails, as before).
 */
async function routeFor(schedule) {
    const primaryUrl = await resolveStreamUrl(schedule.source_id, schedule.channel_item_id, schedule.channel_stable_id || null);
    const single = {
        candidates: [{ providerId: schedule.source_id, providerName: null, role: 'primary', via: 'primary', url: primaryUrl, channelKey: null }],
        primaryKey: null,
        multi: false
    };
    let plan;
    let itemId = null;
    try {
        const source = await sourcesDb.getById(schedule.source_id);
        itemId = currentItemId(source, schedule);
        if (itemId === null) return single; // its channel has gone: resolveStreamUrl has refused it already
        // #288: with every candidate held back, all of them in turn (the one that failed longest ago first), not the primary alone.
        plan = await providerRouting.plan(schedule.source_id, itemId, Date.now(), { keepTrying: true });
    } catch (e) {
        return single; // nothing to fail over to that plan can name: as before
    }
    // #332: a channel with a same-provider copy is no longer single-candidate, backups or not.
    if (!plan || (!plan.backupsConfigured && !plan.hasCopy)) return single;
    return {
        // #324: the channel each candidate plays, so a looping shared feed can look for another provider of it.
        candidates: plan.candidates.map(c => ({ ...c, ...(c.via === 'primary' ? { url: primaryUrl } : {}), channelRef: { sourceId: schedule.source_id, channelId: itemId } })),
        primaryKey: plan.primaryKey,
        multi: true,
        // #304 (Opus M1): backups exist, but this channel has none of its own (no link to another provider).
        oneProvider: plan.channelProviders <= 1
    };
}

/** The first candidate after `from` with a free connection (canRecordFreely), or -1. */
function freeCandidate(route, settings, from = 0) {
    for (let i = from; i < route.candidates.length; i++) {
        // Wave 5: a stream already being read by a shared ingest costs no connection to join.
        if (ingest.enabled(settings) && liveIngestFor(route.candidates[i])) return i;
        if (coordinator.canRecordFreely(route.candidates[i].providerId, settings)) return i;
    }
    return -1;
}

function ingestKeyOf(candidate) {
    try { return ingest.keyOf(coordinator.poolOf(candidate.providerId), candidate.url); } catch (e) { return null; }
}

function liveIngestFor(candidate) {
    try { return ingest.liveFor(coordinator.poolOf(candidate.providerId), candidate.url); } catch (e) { return null; }
}

/**
 * #324: would this recording, on `route`, move to `c` if its feed ended now? Only a candidate of its own multi-provider
 * route (the same provider and channel), with a free connection for a recording or a live shared feed to join
 * (freeCandidate's rule).
 */
function recordingWouldUse(route, c, settings) {
    if (!route || !route.multi || !c) return false;
    const mine = route.candidates.find(x => x.providerId === c.providerId && String(x.channelKey) === String(c.channelKey));
    if (!mine) return false;
    if (ingest.enabled(settings) && liveIngestFor(mine)) return true;
    return coordinator.canRecordFreely(mine.providerId, settings);
}

/**
 * Wave 5 (phase 5a, behind `sharedIngestEnabled`): a subscription to the shared ingest of this
 * candidate's stream, or null for today's path (the switch is off, or the ingest was refused:
 * not MPEG-TS, or the first connection failed - the usual path then meets the same answer).
 */
async function feedFor(settings, candidate, route = null) {
    if (!ingest.enabled(settings) || !candidate || !/^https?:/i.test(String(candidate.url || ''))) return null;
    try {
        const feed = await ingest.subscribe({ pool: coordinator.poolOf(candidate.providerId), url: candidate.url, channelKey: candidate.channelKey ?? null,
            userAgent: getUserAgent(settings), providerId: candidate.providerId ?? null, purpose: 'recording',
            channel: candidate.channelName ?? null, providerName: candidate.providerName ?? null, channelRef: candidate.channelRef ?? null });
        // #324 (Codex high): a looping feed is ended for this recording only when it would move to that candidate.
        feed.loopFilter = (c) => recordingWouldUse(route, c, settings);
        return feed;
    } catch (err) {
        console.warn(`[Recordings] Shared ingest not used for this recording: ${stripUrls(err.message, [candidate.url])}`);
        if (err.finite === true) finiteAnswers.add(candidate); // #333: the direct capture's answer is likely a file too
        return null;
    }
}

/**
 * The provider a due recording starts on, and the coordinator's verdict for it:
 * the first candidate with a free connection, without asking anybody; when none is
 * free, today's prompt flow on the first candidate (the 0158 timeout included).
 * With no backup configured, today's requestForRecording on the schedule's source.
 */
async function chooseProvider(schedule, settings, joinKey = null) {
    let route;
    try {
        route = await routeFor(schedule);
    } catch (err) {
        // The channel cannot be resolved: as before, the coordinator is asked first and
        // the recording then fails in startRecording, where the resolve is tried again.
        return { route: null, index: 0, verdict: await coordinator.requestForRecording(schedule, settings, schedule.source_id) };
    }
    // Wave 5: a channel already being read by a shared ingest (somebody is watching it, or it
    // is recording already) is recorded from it: no connection, so nobody is asked anything.
    if (ingest.enabled(settings)) {
        // #137: a recording that may only join a running recording's ingest gets that candidate, not the first live one.
        const promised = joinKey ? route.candidates.findIndex(c => liveIngestFor(c) && ingestKeyOf(c) === joinKey) : -1;
        const joinAt = promised >= 0 ? promised : route.candidates.findIndex(c => liveIngestFor(c));
        if (joinAt >= 0) return { route, index: joinAt, verdict: { allowed: true, reason: 'It joins a shared connection already open', lease: null } };
    }
    if (!route.multi) {
        return { route, index: 0, verdict: await coordinator.requestForRecording(schedule, settings, schedule.source_id) };
    }
    const index = freeCandidate(route, settings);
    if (index < 0) {
        return { route, index: 0, verdict: await coordinator.requestForRecording(schedule, settings, route.candidates[0].providerId) };
    }
    // Free: requestForRecording is still called, for its reclaim of abandoned streams in
    // that pool. It can only say no when the pool is one live viewer plus abandoned
    // streams at a limit above 1 - there is a free connection (canRecordFreely), so the
    // recording goes ahead without a prompt either way.
    const verdict = await coordinator.requestForRecording(schedule, settings, route.candidates[index].providerId);
    if (!verdict.allowed) coordinator.clearPrompt(schedule.id);
    if (index > 0) {
        console.log(`[Recordings] Schedule #${schedule.id} records on ${route.candidates[index].providerName}: ` +
            `${route.candidates[0].providerName} has no free connection`);
    }
    // R11: the lease on the connection (requestForRecording took it when it allowed; when it
    // said no, a connection is free all the same - canRecordFreely - so take one now).
    const lease = verdict.lease || coordinator.takeLease(route.candidates[index].providerId, 'recording', { schedule });
    return { route, index, verdict: { allowed: true, reason: verdict.allowed ? verdict.reason : 'A provider connection is free', lease } };
}

/** The provider an upcoming recording's viewer warning is about; undefined when none is needed. */
async function announceProviderFor(schedule, settings) {
    let route;
    try { route = await routeFor(schedule); } catch (e) { return schedule.source_id; }
    if (!route.multi) return schedule.source_id;
    return freeCandidate(route, settings) >= 0 ? undefined : route.candidates[0].providerId;
}

module.exports = {
    channelIdentity, resolveStreamUrl, routeFor, freeCandidate, ingestKeyOf, liveIngestFor, recordingWouldUse, feedFor,
    chooseProvider, announceProviderFor, finiteAnswers
};
