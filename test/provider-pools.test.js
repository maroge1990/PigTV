const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0173 (multi-provider P5): per-provider connection pools in the stream coordinator
// (default path). Every rule of the single pool - free slot, idle reclaim, own
// replacement, 409, force, recording prompt - is applied within the pool of the
// provider asked for; a device watches one thing across all of them; and with no
// backup configured everything is exactly as before. Sources live in a sandboxed
// database, as the coordinator reads them from an open one.
const sandbox = serverSandbox('provider-pools');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox); // transcode-cache lands in the sandbox

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const transcodeSession = load('services/transcodeSession.mts');
const coordinator = load('services/streamCoordinator.mts');
const recordingEngine = load('services/recordingEngine.mts');
const playbackStrategy = load('services/playbackStrategy.mts');
const { scheduled } = load('db/recordingsDb.mts');

const S = { maxProviderStreams: 1, viewerIdleTimeoutSec: 60 };
let A, B, C; // primary, backup 1, backup 2
let counter = 0;

async function session(owner, idleSec, providerId, opts = {}) {
    const s = await transcodeSession.createSession(`http://provider.invalid/live/${++counter}.ts`, { owner, live: true, providerId, ...opts });
    s.lastAccess = Date.now() - idleSec * 1000;
    return s;
}
const alive = s => transcodeSession.getAllSessions().some(x => x.id === s.id);
const setAccount = (sourceId, maxConnections) => sqlite.getDb().prepare(
    'INSERT OR REPLACE INTO provider_accounts (source_id, max_connections, checked_at, ok) VALUES (?, ?, ?, 1)'
).run(sourceId, maxConnections, Date.now());
const clearAccounts = () => sqlite.getDb().prepare('DELETE FROM provider_accounts').run();
const recordingOn = (providerId, id = 70) => ({ id, title: 'The News', channel_name: 'ABC', program_end: Date.now() + 3600000, post_buffer_min: 2, source_id: A.id, providerId });
// One clock reading for every airing: a prompt is keyed on program_start, so two due() calls for the same schedule
// must agree to the millisecond (a tick between them made the answer-timeout test ask afresh, flaky on CI).
const AIRS_AT = Date.now() + 60000;
const due = (id, title = 'Match') => ({ id, title, channel_name: 'Fox Sports 505', program_start: AIRS_AT, program_end: Date.now() + 3600000, pre_buffer_min: 0 });

// Only the primary (backups disabled): today's setup.
async function singleProvider() {
    await db.sources.update(B.id, { enabled: false });
    await db.sources.update(C.id, { enabled: false });
}
async function threeProviders() {
    await db.sources.update(B.id, { enabled: true });
    await db.sources.update(C.id, { enabled: true });
}

let server, base, realListActive, userId;
let running = []; // the running recordings the coordinator sees (C-2)
const resolveCalls = [];

before(async () => {
    userId = (await db.users.create({ username: 'owner', role: 'admin' })).id;
    A = await db.sources.create({ type: 'xtream', name: 'Strong8K', url: 'http://strong.invalid', username: 'u', password: 'p' });
    B = await db.sources.create({ type: 'xtream', name: 'Trex', url: 'http://trex.invalid', username: 'u', password: 'p', role: 'backup', priority: 1 });
    C = await db.sources.create({ type: 'm3u', name: 'Dream4K', url: 'http://dream.invalid/list.m3u', role: 'backup', priority: 2 });
    // #209 (0454): a channel is played only when its source's channel list holds it.
    sqlite.getDb().prepare("INSERT INTO playlist_items (id, source_id, item_id, type, name) VALUES (?, ?, '505', 'live', 'Fox')").run(`${A.id}:505`, A.id);

    realListActive = recordingEngine.listActive; // the real one, for the listActive test below
    coordinator.setRecordingsSource(() => running); // C-2: what the coordinator counts as recording
    replaceExport(recordingEngine, 'stopForViewer', async () => {});
    replaceExport(playbackStrategy, 'resolve', async (opts) => {
        resolveCalls.push(opts);
        const s = await transcodeSession.createSession(opts.url, { owner: opts.owner, live: opts.live, providerId: opts.providerId });
        return { strategy: 'transcode', url: `/api/transcode/${s.id}/stream.m3u8`, sessionId: s.id, reason: 'stubbed' };
    });
    const app = express();
    app.use(express.json());
    app.use('/api/playback', load('routes/playback.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
    running = [];
    for (const s of transcodeSession.getAllSessions()) await transcodeSession.removeSession(s.id);
    coordinator._leases.clear(); // R11: these tests decide and never start anything, so they never release the leases a verdict carries
    for (const id of [...coordinator._prompts.keys()]) coordinator.clearPrompt(id);
    clearAccounts();
    await threeProviders();
    await db.sources.update(B.id, { url: 'http://trex.invalid', username: 'u' });
    resolveCalls.length = 0;
});

after(() => {
    server?.closeAllConnections?.(); server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

// ------------------------------------------------------------------ limits --

test('limit: with no backup configured it is maxProviderStreams (default 1), whatever the account says', async () => {
    await singleProvider();
    setAccount(A.id, 4);
    assert.equal(coordinator.providerLimit(A.id, {}), 1);
    assert.equal(coordinator.providerLimit(A.id, { maxProviderStreams: 3 }), 3);
    assert.equal(coordinator.providerLimit(null, { maxProviderStreams: 2 }), 2);
    assert.equal(coordinator.providerLimit(B.id, { maxProviderStreams: 2 }), 2, 'a disabled backup is not a pool of its own');
});

test('limit: a backup uses its account, else 1', async () => {
    assert.equal(coordinator.providerLimit(B.id, S), 1);
    setAccount(B.id, 3);
    assert.equal(coordinator.providerLimit(B.id, S), 3);
    await db.sources.update(B.id, { maxConnections: 2 });
    assert.equal(coordinator.providerLimit(B.id, S), 3, '0182: a hand-typed limit is not read');
    assert.equal(coordinator.providerLimit(B.id, { maxProviderStreams: 6 }), 3, 'the legacy setting never applies to a backup');
});

test('limit: the primary with backups takes the larger of its account and maxProviderStreams', async () => {
    assert.equal(coordinator.providerLimit(A.id, S), 1);
    assert.equal(coordinator.providerLimit(null, { maxProviderStreams: 2 }), 2, 'an admin who raised the legacy setting keeps it');
    setAccount(A.id, 3);
    assert.equal(coordinator.providerLimit(A.id, S), 3);
    assert.equal(coordinator.providerLimit(A.id, { maxProviderStreams: 4 }), 4);
});

// ------------------------------------------------------------------ viewers --

test('a viewer on A: a second device is refused on A but fits on B (canAdmitWithoutDisturbing)', async () => {
    await session('device:tv', 5, A.id);
    const opts = { owner: 'device:ipad', settings: S };
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: A.id }), false);
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts }), false, 'no providerId is the primary pool');
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: B.id }), true);
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: C.id }), true);
    assert.equal(transcodeSession.getAllSessions().length, 1, 'asking changes nothing');
    // Own replacement and idle reclaim count as "without disturbing".
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, owner: 'device:tv', providerId: A.id }), true);
});

test('pools are independent: a full A does not block B, and B full does not reclaim or ask about A', async () => {
    const onA = await session('device:tv', 5, A.id);
    const verdict = coordinator.requestForViewer({ owner: 'device:ipad', settings: S, providerId: B.id });
    assert.deepEqual(verdict, { allowed: true, release: [] }, 'nothing on A is touched');

    const idleOnA = await session('device:old', 300, A.id);
    await session('device:phone', 5, B.id);
    const refused = coordinator.requestForViewer({ owner: 'device:ipad', settings: S, providerId: B.id });
    assert.equal(refused.allowed, false, 'the idle stream on A does not make room on B');
    assert.equal(refused.conflict.type, 'viewer-in-progress');
    assert.equal(refused.conflict.providerId, B.id, 'the conflict names its provider when there is more than one');
    assert.deepEqual(refused.release, []);
    assert.ok(alive(onA) && alive(idleOnA));

    // Idle reclaim within A only.
    await transcodeSession.removeSession(onA.id);
    const onA2 = coordinator.requestForViewer({ owner: 'device:ipad', settings: S, providerId: A.id });
    assert.equal(onA2.allowed, true);
    assert.deepEqual(onA2.release.map(r => [r.stream.id, r.cause]), [[idleOnA.id, 'idle']]);
});

test('three providers: three devices each get a provider; a fourth is refused on each, and force acts on one pool', async () => {
    await session('device:1', 5, A.id);
    await session('device:2', 5, B.id);
    const onC = await session('device:3', 5, C.id);
    for (const p of [A.id, B.id, C.id]) {
        assert.equal(coordinator.canAdmitWithoutDisturbing({ owner: 'device:4', settings: S, providerId: p }), false);
    }
    const forced = await coordinator.admitViewer({ owner: 'device:4', settings: S, providerId: C.id, force: true });
    assert.equal(forced.allowed, true);
    assert.deepEqual(forced.release.map(r => r.stream.id), [onC.id]);
    assert.equal(transcodeSession.getAllSessions().length, 2, 'only C was taken');
    assert.equal(coordinator.terminalStatus(onC.id, 'device:3'), 'taken-over');
});

test('a device admitted on B has its own stream on A released (replacement), and only its own', async () => {
    const mineOnA = await session('device:tv', 5, A.id);
    const theirsOnA = await session('device:ipad', 5, A.id);
    const verdict = coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: B.id });
    assert.deepEqual(verdict.release.map(r => [r.stream.id, r.cause]), [[mineOnA.id, 'replacement']]);

    const admitted = await coordinator.admitViewer({ owner: 'device:tv', settings: S, providerId: B.id });
    assert.equal(admitted.allowed, true);
    assert.ok(!alive(mineOnA), 'its earlier stream on A is gone');
    assert.ok(alive(theirsOnA), "another device's stream is untouched");

    // A refused admission releases nothing elsewhere.
    const again = await session('device:tv', 5, A.id);
    await session('device:phone', 5, B.id);
    const refused = await coordinator.admitViewer({ owner: 'device:tv', settings: S, providerId: B.id });
    assert.equal(refused.allowed, false);
    assert.ok(alive(again));
});

test('a recording on B counts against B only', async () => {
    const onB = recordingOn(B.id);
    running = [onB];
    const onA = coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: A.id });
    assert.deepEqual(onA, { allowed: true, release: [] });

    const blocked = coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: B.id });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.conflict.type, 'recording-in-progress');
    assert.equal(blocked.conflict.providerId, B.id);

    running = [onB, recordingOn(A.id, 71)];
    const forced = coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: B.id, force: true });
    assert.deepEqual(forced.sacrificed, [70], 'force on B stops only the recording on B');

    // A schedule row with no providerId counts in its source's pool (the primary's).
    const legacyRow = { ...recordingOn(undefined, 72) }; delete legacyRow.providerId;
    running = [legacyRow];
    assert.equal(coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: A.id }).allowed, false);
    assert.equal(coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: B.id }).allowed, true);
});

// --------------------------------------------------------------- recordings --

test('canRecordFreely: free slot or idle reclaim, never a live viewer; recordings already on the provider count', async () => {
    await session('device:tv', 5, A.id);
    assert.equal(coordinator.canRecordFreely(A.id, S), false, 'a live viewer on A');
    assert.equal(coordinator.canRecordFreely(B.id, S), true);
    running = [recordingOn(B.id)];
    assert.equal(coordinator.canRecordFreely(B.id, S), false, 'a recording already holds B');
    assert.equal(coordinator.canRecordFreely(C.id, S), true);
    running = [];

    const stale = await session('device:old', 300, C.id);
    assert.equal(coordinator.canRecordFreely(C.id, S), true, 'an abandoned stream can be reclaimed');
    assert.ok(alive(stale), 'asking reclaims nothing');
    const verdict = await coordinator.requestForRecording(due(90), S, C.id);
    assert.equal(verdict.allowed, true);
    assert.ok(!alive(stale), 'requestForRecording reclaims within C');
});

test('requestForRecording, announce and prompt stay within the pool concerned', async () => {
    const onA = await session('device:tv', 5, A.id);

    // Due on B, a viewer on A: nothing to ask, nothing released.
    assert.equal((await coordinator.requestForRecording(due(91), S, B.id)).allowed, true);
    coordinator.announceUpcoming(due(92), S, B.id);
    assert.equal(coordinator._prompts.has(92), false, 'no warning for a recording on a free provider');
    assert.ok(alive(onA));

    // Due on A: the viewer on A is warned, and only a viewer on A is shown it.
    coordinator.announceUpcoming(due(93, 'Grand Final'), S, A.id);
    assert.ok(coordinator._prompts.has(93));
    assert.equal(coordinator.pendingPrompt(S, B.id), null, 'a viewer on B is not asked');
    assert.equal(coordinator.pendingPrompt(S, A.id).scheduleId, 93);
    assert.equal(coordinator.pendingPrompt(S).scheduleId, 93, 'no provider: any prompt, as before');
    assert.equal(coordinator.pendingPrompt(S, null).scheduleId, 93, 'null is the primary pool');

    const asked = await coordinator.requestForRecording(due(93, 'Grand Final'), S, A.id);
    assert.equal(asked.allowed, false);
    // The answer timeout takes only A's viewers.
    const onB = await session('device:ipad', 5, B.id);
    coordinator._prompts.get(93).dueSince = Date.now() - 10 * 60000;
    const took = await coordinator.requestForRecording(due(93, 'Grand Final'), S, A.id);
    assert.equal(took.allowed, true);
    assert.ok(!alive(onA) && alive(onB));
});

test('GET /conflict shows a viewer only the prompts for the provider it is watching on', async () => {
    const token = (deviceId) => {
        sqlite.getDb().prepare('INSERT OR IGNORE INTO devices (id, user_id, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(deviceId, String(userId), deviceId, 'test', Date.now(), Date.now());
        return jwt.sign({ id: userId, username: 'owner', role: 'admin', deviceId }, process.env.JWT_SECRET, { expiresIn: '1h' });
    };
    await session('device:tv', 5, A.id);
    await session('device:ipad', 5, B.id);
    coordinator.announceUpcoming(due(94), S, A.id);
    const ask = async (t) => (await fetch(`${base}/api/playback/conflict`, { headers: t ? { Authorization: `Bearer ${t}` } : {} })).json();
    assert.equal((await ask(token('tv'))).scheduleId, 94);
    assert.equal(await ask(token('ipad')), null);
    // A browser's sign-in names no device: it sees every prompt, as before.
    const web = jwt.sign({ id: userId, username: 'owner', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    assert.equal((await ask(web)).scheduleId, 94, 'a poller with no device: as before');
    // R01: and without signing in, nothing.
    assert.equal((await fetch(`${base}/api/playback/conflict`)).status, 401);
});

// 1081 (#329): a schedule moved from A's pool to B's is asked about afresh on B (1079). A late "Keep watching" from A's
// viewer, answering the old prompt, must not decline the new one: a viewer declines only a prompt it could be shown.
test('1081: a late decline from the old pool\'s viewer does not decline a moved schedule\'s prompt on another pool', async () => {
    const token = (deviceId) => {
        sqlite.getDb().prepare('INSERT OR IGNORE INTO devices (id, user_id, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(deviceId, String(userId), deviceId, 'test', Date.now(), Date.now());
        return jwt.sign({ id: userId, username: 'owner', role: 'admin', deviceId }, process.env.JWT_SECRET, { expiresIn: '1h' });
    };
    await session('device:tv', 5, A.id);
    await session('device:ipad', 5, B.id);
    const onA = { ...due(95, 'Grand Final'), source_id: A.id, channel_item_id: '505', channel_stable_id: 'fox' };
    assert.equal((await coordinator.requestForRecording(onA, S, A.id)).prompted, true);
    const onB = { ...onA, source_id: B.id, channel_item_id: '9', channel_stable_id: 'kayo' };
    assert.equal((await coordinator.requestForRecording(onB, S, B.id)).prompted, true, 'moved: asked afresh on B');
    const decline = async (t) => (await fetch(`${base}/api/playback/conflict/decline`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify({ scheduleId: 95 }) })).json();
    assert.deepEqual(await decline(token('tv')), { success: false }, 'A\'s viewer could not have been shown B\'s prompt');
    assert.equal(coordinator._prompts.get(95).declinedAt, null, 'B\'s prompt stays undeclined');
    assert.equal(coordinator.pendingPrompt(S, B.id)?.scheduleId, 95, 'B\'s viewer is asked');
    assert.deepEqual(await decline(token('ipad')), { success: true }, 'B\'s viewer can answer it');
    assert.ok(coordinator._prompts.get(95).declinedAt);
});

// 1082 (Codex fix check of 1081): the old viewer's stream ends before its late "Keep watching" arrives: with no stream
// it has no pool, and its answer must still decline nothing.
test('1082: a late decline from a viewer whose stream has ended declines nothing', async () => {
    const t = jwt.sign({ id: userId, username: 'owner', role: 'admin', deviceId: 'gone' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    sqlite.getDb().prepare('INSERT OR IGNORE INTO devices (id, user_id, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('gone', String(userId), 'gone', 'test', Date.now(), Date.now());
    await session('device:ipad', 5, B.id);
    const onB = { ...due(96, 'Grand Final'), source_id: B.id, channel_item_id: '9', channel_stable_id: 'kayo' };
    assert.equal((await coordinator.requestForRecording(onB, S, B.id)).prompted, true);
    const res = await (await fetch(`${base}/api/playback/conflict/decline`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify({ scheduleId: 96 }) })).json();
    assert.deepEqual(res, { success: false });
    assert.equal(coordinator._prompts.get(96).declinedAt, null, 'the prompt stays undeclined');
});

// ---------------------------------------------------------------- plumbing --

test('resolve: a channel play carries its source as providerId', async () => {
    sqlite.getDb().prepare('INSERT OR IGNORE INTO devices (id, user_id, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('tv', String(userId), 'tv', 'test', Date.now(), Date.now());
    const t = jwt.sign({ id: userId, username: 'owner', role: 'admin', deviceId: 'tv' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const post = (body) => fetch(`${base}/api/playback/resolve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: JSON.stringify(body)
    });
    assert.equal((await post({ sourceId: A.id, channelId: '505' })).status, 200);
    assert.equal(resolveCalls[0].providerId, A.id);
    assert.deepEqual(coordinator.activeStreams().map(s => s.providerId), [A.id]);
});

test('listActive exposes each recording\'s providerId (its schedule\'s source until P7 chooses)', () => {
    const row = scheduled.create({ title: 'Test', description: null, source_id: A.id, channel_item_id: '505', channel_name: 'Fox',
        channel_logo: null, program_start: Date.now(), program_end: Date.now() + 60000, pre_buffer_min: 0, post_buffer_min: 0,
        created_by: 1, created_at: Date.now() });
    scheduled.setStatus(row.id, 'recording');
    const listed = realListActive().find(r => r.id === row.id);
    assert.equal(listed.providerId, A.id);
    scheduled.setStatus(row.id, 'completed');
});

// ------------------------------------------------------- single provider --

test('with no backup configured every scenario has today\'s outcome, whatever providerIds the streams carry', async () => {
    await singleProvider();
    setAccount(A.id, 3); // ignored with one provider

    // A viewer anywhere fills the one connection; the second device gets today's 409, with no providerId.
    const theirs = await session('device:tv', 5, B.id); // a stale id from a backup that has since been disabled
    for (const providerId of [undefined, null, A.id, B.id, C.id]) {
        const v = coordinator.requestForViewer({ owner: 'device:ipad', settings: S, providerId });
        assert.equal(v.allowed, false);
        assert.deepEqual(Object.keys(v.conflict).sort(), ['lastActiveSec', 'message', 'streamId', 'type']);
        assert.equal(v.conflict.streamId, theirs.id);
        assert.equal(v.conflict.message, 'Another device is watching. Your provider allows one stream at a time, so watching here will stop it.');
        assert.equal(coordinator.canAdmitWithoutDisturbing({ owner: 'device:ipad', settings: S, providerId }), false);
    }

    // Own replacement and idle reclaim, as before.
    const own = coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: A.id });
    assert.deepEqual(own.release.map(r => [r.stream.id, r.cause]), [[theirs.id, 'replacement']]);

    // With room (limit 2), a device's earlier stream goes too since FR-11 (a device watches one thing).
    const roomy = coordinator.requestForViewer({ owner: 'device:tv', settings: { ...S, maxProviderStreams: 2 }, providerId: C.id });
    assert.deepEqual(roomy.release.map(r => [r.stream.id, r.cause]), [[theirs.id, 'replacement']]);
    // ...and somebody else's is still kept.
    const other = coordinator.requestForViewer({ owner: 'device:ipad', settings: { ...S, maxProviderStreams: 2 }, providerId: C.id });
    assert.deepEqual(other, { allowed: true, release: [] });

    // Every recording counts, whatever its provider.
    running = [recordingOn(C.id)];
    const rec = coordinator.requestForViewer({ owner: 'device:x', settings: { ...S, maxProviderStreams: 2 }, providerId: A.id });
    assert.equal(rec.allowed, false);
    assert.equal(rec.conflict.type, 'recording-in-progress');
    assert.equal(rec.conflict.providerId, undefined);
    running = [];

    // Recording prompt and announce: the viewer is asked whichever provider the schedule names.
    coordinator.announceUpcoming(due(95), S, C.id);
    assert.ok(coordinator._prompts.has(95));
    assert.equal(coordinator.pendingPrompt(S, A.id).scheduleId, 95);
    assert.equal((await coordinator.requestForRecording(due(96), S, C.id)).prompted, true);
    assert.ok(alive(theirs));
});

// ------------------------------------------ 0181: the same account is one pool --

test('0181: two sources with the same server and login are one pool; another login on the same server stays separate', async () => {
    // Trex configured with Strong8K's server and login (the 1 Oct live cause), written with another case and the default port.
    await db.sources.update(B.id, { url: 'HTTP://Strong.invalid:80/', username: 'u' });
    await session('device:tv', 5, A.id);
    const opts = { owner: 'device:ipad', settings: S };
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: B.id }), false, 'a second viewer on the twin is not admitted');
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: A.id }), false);
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: C.id }), true, 'an unrelated provider is unaffected');
    const verdict = coordinator.requestForViewer({ ...opts, providerId: B.id });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.conflict.type, 'viewer-in-progress', 'asked about, not silently disturbed');
    assert.equal(transcodeSession.getAllSessions().length, 1, 'nothing was stopped');
    // A viewer on the twin holds the primary's connection too.
    for (const s of transcodeSession.getAllSessions()) await transcodeSession.removeSession(s.id);
    await session('device:tv', 5, B.id);
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: A.id }), false);
    // Same server, a different username: its own account, its own pool.
    await db.sources.update(B.id, { username: 'someone-else' });
    assert.equal(coordinator.canAdmitWithoutDisturbing({ ...opts, providerId: A.id }), true);
});

test('0181: a shared pool\'s limit is the lowest among its sources', async () => {
    await db.sources.update(B.id, { url: 'http://strong.invalid', username: 'u' });
    setAccount(B.id, 1);
    setAccount(A.id, 3);
    assert.equal(coordinator.providerLimit(B.id, S), 1);
    assert.equal(coordinator.providerLimit(A.id, S), 1, 'the primary sees the same pool limit');
    setAccount(B.id, 5);
    assert.equal(coordinator.providerLimit(A.id, S), 3);
});

test('0181: no twin, no change: the primary and backups keep their own limits and pools', async () => {
    setAccount(A.id, 2);
    setAccount(B.id, 4);
    assert.equal(coordinator.providerLimit(A.id, S), 2);
    assert.equal(coordinator.providerLimit(B.id, S), 4);
});

test('#484: a disabled main provider that is a backup\'s account does not lower the backup\'s limit', async () => {
    const a = await db.sources.getById(A.id), b = await db.sources.getById(B.id);
    await db.sources.update(B.id, { url: 'http://own.invalid', username: 'own' });
    const old = await db.sources.create({ type: 'xtream', name: 'Old Main', url: 'http://own.invalid', username: 'own', password: 'p' });
    try {
        await db.sources.update(old.id, { enabled: false });
        setAccount(B.id, 3);
        assert.equal(coordinator.samePool(old.id, B.id), true);
        assert.equal(coordinator.providerLimit(B.id, S), 3);
        await db.sources.update(A.id, { enabled: false, url: 'http://own.invalid', username: 'own', password: 'p' });
        assert.equal(coordinator.samePool(A.id, B.id), true);
        assert.equal(coordinator.providerLimit(B.id, S), 3, 'nor does the only main one, switched off');
        await db.sources.update(A.id, { enabled: true, url: a.url, username: a.username, password: a.password });
        await db.sources.update(old.id, { enabled: true });
        setAccount(old.id, 2);
        assert.equal(coordinator.providerLimit(B.id, S), 2, 'one that is on counts');
    } finally { clearAccounts(); await db.sources.delete(old.id); await db.sources.update(A.id, { enabled: true, url: a.url, username: a.username, password: a.password }); await db.sources.update(B.id, { url: b.url, username: b.username }); }
});

test('#484: two main providers are two accounts: a booking on the disabled one never waits for the other', async () => {
    const old = await db.sources.create({ type: 'xtream', name: 'Old Main', url: 'http://old.invalid', username: 'u', password: 'p' });
    try {
        await db.sources.update(old.id, { enabled: false });
        const watching = await session('device:tv', 2, A.id);
        assert.equal(coordinator.poolOf(old.id), old.id);
        assert.equal(coordinator.providerLimit(old.id, S), 1);
        assert.equal(coordinator.canRecordFreely(old.id, S), true);
        const booked = await coordinator.requestForRecording({ ...due(95), source_id: old.id }, S, old.id);
        assert.equal(booked.allowed, true, booked.reason);
        assert.equal(booked.lease.pool, old.id);
        assert.ok(alive(watching), 'and nobody on the other is asked or stopped');
        assert.equal(coordinator.pendingPrompt(S, A.id), null);
        // Nor does the recording count against the other: its one connection is the viewer's own.
        running = [recordingOn(old.id, 95)];
        coordinator.releaseLease(booked.lease);
        assert.equal(coordinator.requestForViewer({ owner: 'device:tv', settings: S, providerId: A.id }).allowed, true);
        assert.equal(coordinator.canRecordFreely(old.id, S), false, 'its own connection is taken');
        // Its limit is its own account's.
        setAccount(old.id, 2);
        assert.equal(coordinator.providerLimit(old.id, S), 2);
        assert.equal(coordinator.providerLimit(A.id, S), 1);
        // The same account again (one login, entered twice) is one pool still.
        await db.sources.update(old.id, { url: 'http://strong.invalid' });
        assert.equal(coordinator.poolOf(old.id), 'primary');
        assert.equal(coordinator.samePool(old.id, A.id), true);
    } finally {
        running = [];
        clearAccounts();
        await db.sources.delete(old.id);
    }
    assert.equal(coordinator.poolOf(old.id), 'primary', 'a provider that has gone, as before');
});

test('an unidentified viewer admitted on provider B releases no anonymous stream on provider A', async () => {
    const onA = await session(null, 5, A.id);
    const namedOnA = await session('device:other', 5, A.id);
    // Omitting owner gives the same null identity as ownerKey for an unidentified caller.
    const verdict = coordinator.requestForViewer({ settings: S, providerId: B.id });
    assert.equal(verdict.allowed, true);
    assert.deepEqual(verdict.release, [], 'no identity means no earlier stream is owned');
    const admitted = await coordinator.admitViewer({ settings: S, providerId: B.id });
    assert.equal(admitted.allowed, true);
    assert.deepEqual(admitted.release, []);
    assert.ok(alive(onA), 'an anonymous stream on another provider remains alive');
    assert.ok(alive(namedOnA), 'a named stream on another provider also remains alive');
});
