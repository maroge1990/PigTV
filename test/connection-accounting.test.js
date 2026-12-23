const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// What the provider sees while connections change hands: never more
// connections than its limit. A warm or standby start whose lease is taken stops its probe, and the lease counts until that
// has closed; a viewer let in to join a shared feed holds no lease, so it reads that feed or is asked about again.
// The real route, relay, strategy, warming, coordinator, engine and ingest over a fake provider that counts what is open;
// ffmpeg and ffprobe are scripts.
const sandbox = serverSandbox('conn-count');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const transcodeSession = load('services/transcodeSession.mts');
const coordinator = load('services/streamCoordinator.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const ingest = load('services/ingest.mts');
const relay = load('services/streamRelay.mts');
const routing = load('services/providerRouting.mts');
const interruptions = load('services/playbackInterruptions.mts');
const strategy = load('services/playbackStrategy.mts');
const warming = load('services/channelWarming.mts');
const originalTuning = { ...ingest.tuning };
const originalRelayTuning = { ...relay.tuning };
const responses = new Map();
const { probeCache } = load('services/streamProbe.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(cond, label, ms = 10000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await cond()) return; await sleep(50); }
    assert.fail(`timed out waiting for: ${label}`);
}

// ---- the provider -------------------------------------------------------------------------
let connections = {};
let open = {}; // provider connections open now, per path
let peak = 0; // the most provider connections open at once, all paths together
let seq = 0;
function packet(pid, n) {
    const p = Buffer.alloc(188, 0xff);
    p[0] = 0x47; p[1] = (pid === 0 ? 0x40 : 0) | ((pid >> 8) & 0x1f); p[2] = pid & 0xff; p[3] = 0x10 | (n & 0x0f);
    p.writeUInt32BE(n, 4);
    return p;
}
let provider, base;
const silent = new Set(); // paths that take a request and answer nothing

// ---- ffmpeg (sessions), ffprobe, and the recording's ffmpeg --------------------------------
const log = path.join(sandbox, 'tools.log');
const tools = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
const FFMPEG = path.join(sandbox, 'ffmpeg-fake');
fs.writeFileSync(FFMPEG, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: 'ffmpeg', args }) + '\\n');
const out = args[args.length - 1];
const playlist = () => fs.writeFileSync(out, '#EXTM3U\\n#EXTINF:4,\\nseg0000.ts\\n');
if (args[args.indexOf('-i') + 1] === 'pipe:0') {
  let got = 0;
  process.stdin.on('data', d => { got += d.length; if (got > 4000 && !fs.existsSync(out)) playlist(); });
  process.stdin.on('end', () => process.exit(0));
} else { playlist(); setInterval(() => {}, 1000); }
`);
const FFPROBE = path.join(sandbox, 'ffprobe-fake');
fs.writeFileSync(FFPROBE, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: 'ffprobe', args }) + '\\n');
const answer = () => {
  if (fs.existsSync(${JSON.stringify(path.join(sandbox, 'hold-probes'))})) return setTimeout(answer, 20); process.stdout.write(JSON.stringify({ streams: [
  { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '25/1' },
  { codec_type: 'audio', codec_name: 'aac', profile: 'LC', channels: 2 } ], format: { format_name: 'mpegts' } })); process.exit(0); };
if (args[args.length - 1] === 'pipe:0') { let got = 0; process.stdin.on('data', d => { got += d.length; if (got > 2000) answer(); }); }
else require('http').get(args[args.length - 1], res => { let got = 0; res.on('data', d => { got += d.length; if (got > 2000) answer(); }); });
`);
const RECFF = path.join(sandbox, 'rec-ffmpeg-fake');
fs.writeFileSync(RECFF, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: 'record', args }) + '\\n');
const out = fs.createWriteStream(args[args.length - 1]);
if (args[args.indexOf('-i') + 1] === 'pipe:0') { process.stdin.pipe(out); process.stdin.on('end', () => out.end(() => process.exit(0))); }
else { out.write(Buffer.alloc(4000)); setInterval(() => out.write(Buffer.alloc(500)), 50); }
`);
for (const f of [FFMPEG, FFPROBE, RECFF]) fs.chmodSync(f, 0o755);

let A, server, routeBase, userId;
function tokenFor(deviceId) {
    sqlite.getDb().prepare('INSERT OR IGNORE INTO devices (id, user_id, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(deviceId, String(userId), deviceId, 'test', Date.now(), Date.now());
    return jwt.sign({ id: userId, username: 'owner', role: 'admin', deviceId }, process.env.JWT_SECRET, { expiresIn: '1h' });
}
async function play(channelId, device, { force = false } = {}) {
    const response = await fetch(`${routeBase}/api/playback/resolve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(device)}` },
        body: JSON.stringify({ sourceId: A.id, channelId, capabilities: { segmentedDelivery: true }, ...(force ? { force: true } : {}) })
    });
    return { status: response.status, body: await response.json() };
}
const sessionsNow = () => transcodeSession.getAllSessions();

before(async () => {
    provider = http.createServer((req, res) => {
        connections[req.url] = (connections[req.url] || 0) + 1;
        open[req.url] = (open[req.url] || 0) + 1;
        peak = Math.max(peak, Object.values(open).reduce((a, b) => a + b, 0));
        res.on('close', () => { open[req.url]--; });
        if (silent.has(req.url)) return;
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        responses.set(req.url, res);
        // '/slow.ts': headers, then nothing: whoever reads it waits until it is told to stop.
        if (req.url === '/slow.ts') return res.flushHeaders();
        const timer = setInterval(() => { res.write(Buffer.concat(Array.from({ length: 30 }, () => { const n = seq++; return packet(n % 20 === 0 ? 0 : 256, n); }))); }, 20);
        res.on('close', () => clearInterval(timer));
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    base = `http://127.0.0.1:${provider.address().port}`;

    userId = (await db.users.create({ username: 'owner', role: 'admin' })).id;
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/list.m3u' });
    const item = sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
                                         VALUES (?, ?, ?, 'live', ?, 'Sport', 0, ?, ?, ?)`);
    item.run(`${A.id}:pos_1`, A.id, 'pos_1', 'Fox Footy', 1, 's1', `${base}/1.ts`);
    item.run(`${A.id}:pos_2`, A.id, 'pos_2', 'Fox League', 2, 's2', `${base}/2.ts`);
    item.run(`${A.id}:pos_3`, A.id, 'pos_3', 'Slow Starter', 3, 's3', `${base}/slow.ts`);
    // Never played before their one test, so their analysis is not stored and they are probed.
    item.run(`${A.id}:pos_4`, A.id, 'pos_4', 'New Here', 4, 's4', `${base}/4.ts`);
    item.run(`${A.id}:pos_5`, A.id, 'pos_5', 'New Too', 5, 's5', `${base}/5.ts`);
    await db.settings.update({ maxProviderStreams: 1, sharedIngestEnabled: true, recordingsPath: path.join(sandbox, 'recordings'),
        minFreeSpaceGB: 0, maxConcurrentRecordings: 3 });

    engine.init({ ffmpegPath: RECFF, ffprobePath: FFPROBE });
    engine.shutdown();
    const app = express();
    app.use(express.json());
    app.locals.ffmpegPath = FFMPEG;
    app.locals.ffprobePath = FFPROBE;
    app.use('/api/playback', load('routes/playback.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    routeBase = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
    holdProbes(false); silent.clear();
    coordinator.setRecordingsSource(engine.listActive);
    await relay.closeAll();
    Object.assign(ingest.tuning, originalTuning);
    Object.assign(relay.tuning, originalRelayTuning);
    interruptions.reset();
    await engine.stopAllActive(3000);
    for (const s of scheduled.listUpcoming()) { await engine.cancelScheduled(s.id); scheduled.setStatus(s.id, 'cancelled'); }
    for (const s of sessionsNow()) await transcodeSession.removeSession(s.id);
    for (const id of [...coordinator._prompts.keys()]) coordinator.clearPrompt(id);
    coordinator._leases.clear();
    ingest.closeAll('test over');
    probeCache.clear();
    await until(() => Object.values(open).every(n => n === 0), 'every connection closed');
    connections = {}; peak = 0;
    try { fs.unlinkSync(log); } catch { /* none */ }
    await db.settings.update({ sharedIngestEnabled: true, relayEnabled: false });
});

after(() => {
    server?.closeAllConnections?.(); server?.close();
    provider?.closeAllConnections?.(); provider?.close();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

/** While held, a probe has its bytes but does not answer. */
function holdProbes(on) { const f = path.join(sandbox, 'hold-probes'); if (on) fs.writeFileSync(f, ''); else fs.rmSync(f, { force: true }); }
const settingsNow = () => db.settings.get();
const openNow = () => Object.values(open).reduce((a, b) => a + b, 0);
const viewerLeases = () => [...coordinator._leases.values()].filter(l => l.purpose === 'viewer');

// ---- A: a start whose connection is taken -----------------------------------------------------

/** Warm the slow channel for the TV: its probe opens the provider's one connection and waits on it. */
async function warmingStart() {
    const settings = { ...await settingsNow(), warmNextChannel: true };
    const warmed = warming.warm({ owner: 'device:tv', sourceId: A.id, channelId: 'pos_3', capabilities: { segmentedDelivery: true }, settings, ffprobePath: FFPROBE });
    await until(() => open['/slow.ts'] === 1, 'the warm probe is connected');
    return { warmed };
}

/** A standby's start as the relay makes it: its lease taken only when free, the shared feed read by the probe. */
async function standbyStart(at = '/slow.ts') {
    const settings = await settingsNow();
    const lease = coordinator.tryReserveFree(A.id, 'standby', settings, { owner: 'standby:x' });
    assert.ok(lease);
    const candidate = { providerId: A.id, url: `${base}${at}` };
    const started = strategy.resolve({ url: candidate.url, capabilities: { segmentedDelivery: true }, settings, ffprobePath: FFPROBE, owner: 'standby:x', live: true,
        providerId: A.id, lease, ingestSource: ingest.sourceFor(candidate, settings), sessionOptions: { standby: true } })
        .then(() => 'started', err => (err.superseded ? 'superseded' : err)).finally(() => coordinator.releaseUnbound(lease));
    await until(() => open[at] === 1, 'the standby is connected');
    return { started };
}

const CONTENDERS = {
    'a viewer': async () => { const r = await play('pos_2', 'phone'); assert.equal(r.status, 200, JSON.stringify(r.body)); },
    'a recording': () => recordNow('pos_2', 's2')
};
async function recordNow(item, stable) {
    const now = Date.now();
    const s = scheduled.create({ title: 'Rec', description: null, source_id: A.id, channel_item_id: item, channel_stable_id: stable,
        channel_name: item, channel_logo: null, program_start: now - 1000, program_end: now + 60000,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    await engine.tick();
    await until(() => recordings.listBySchedule(s.id)[0]?.status === 'recording', 'the recording');
}

for (const [who, take] of Object.entries(CONTENDERS)) {
    test(`A: ${who} takes a warm start's connection mid-probe: the probe closes first, never two connections at a limit of 1`, async () => {
        const { warmed } = await warmingStart();
        await take();
        await until(() => connections['/2.ts'] === 1, 'the newcomer is connected');
        assert.equal(peak, 1, 'connections open at once');
        assert.equal(open['/slow.ts'], 0);
        assert.equal(await warmed, null, 'nothing was warmed');
    });

    test(`A: ${who} takes a standby's connection while it waits on the shared feed: that feed closes first`, async () => {
        const { started } = await standbyStart();
        await take();
        await until(() => connections['/2.ts'] === 1, 'the newcomer is connected');
        assert.equal(peak, 1, 'connections open at once');
        assert.equal(await started, 'superseded', 'not a provider failure');
    });
}

// ---- B: a viewer let in to join a feed that has gone --------------------------------------------

/** The TV watches channel 1; the next viewer let in to join its feed finds it closed, `then()` having run meanwhile. */
async function joinOfAGoneFeed(then = () => {}) {
    const tv = await play('pos_1', 'tv');
    assert.equal(tv.status, 200);
    const admit = coordinator.admitViewer;
    const verdicts = [];
    replaceExport(coordinator, 'admitViewer', async (ask) => {
        const verdict = await admit(ask);
        verdicts.push(verdict.joining ? 'join' : verdict.allowed ? 'own connection' : 'refused');
        if (verdicts.length === 1) {
            assert.equal(verdict.lease, undefined);
            await transcodeSession.removeSession(tv.body.sessionId);
            ingest.closeAll('the provider ended it');
            await until(() => openNow() === 0, 'the feed is closed');
            await then();
        }
        return verdict;
    });
    return { verdicts, restore: () => replaceExport(coordinator, 'admitViewer', admit) };
}

for (const analysis of ['known', 'unknown']) {
    test(`B: the feed goes before the joining viewer reads it (its analysis ${analysis}): the viewer is admitted again, on a connection that counts`, async () => {
        const { verdicts, restore } = await joinOfAGoneFeed(() => { if (analysis === 'unknown') probeCache.clear(); });
        try {
            const ipad = await play('pos_1', 'ipad');
            assert.equal(ipad.status, 200, JSON.stringify(ipad.body));
            assert.deepEqual(verdicts, ['join', 'own connection']);
            assert.deepEqual(viewerLeases().map(l => l.sessionId).filter(id => id === ipad.body.sessionId), [ipad.body.sessionId], 'reserved, and bound to its session');
            assert.equal(peak, 1);
        } finally { restore(); }
    });
}

for (const force of [false, true]) {
    test(`B: somebody else has the connection by then: the joining viewer ${force ? 'that forces its way takes it from them' : 'is asked, and opens nothing'}`, async () => {
        const { verdicts, restore } = await joinOfAGoneFeed(async () => assert.equal((await play('pos_2', 'phone')).status, 200));
        try {
            const ipad = await play('pos_1', 'ipad', { force });
            assert.equal(ipad.status, force ? 200 : 409, JSON.stringify(ipad.body));
            assert.equal(peak, 1, 'never two connections at a limit of 1');
            assert.equal(connections['/1.ts'], force ? 2 : 1);
            assert.equal(verdicts[0], 'join');
        } finally { restore(); }
    });
}

test('B: a relay\'s cold start is held to the feed it was let in to join, and asks again', async () => {
    await db.settings.update({ relayEnabled: true });
    const { verdicts, restore } = await joinOfAGoneFeed();
    try {
        const r = await play('pos_1', 'ipad');
        assert.equal(r.status, 200);
        const followed = relay.get(r.body.sessionId);
        verdicts.length = 0;
        const admit = coordinator.admitViewer;
        let gone = false;
        replaceExport(coordinator, 'admitViewer', async (ask) => {
            const verdict = await admit(ask);
            if (!gone) {
                gone = true;
                assert.equal(verdict.joining, true);
                await transcodeSession.removeSession(r.body.sessionId);
                ingest.closeAll('the provider ended it');
                await until(() => openNow() === 0, 'closed');
            }
            return verdict;
        });
        verdicts.push('-'); // joinOfAGoneFeed's own step is done
        const leg = await followed.startCold(null, r.body.sessionId);
        assert.ok(leg, 'it started');
        assert.deepEqual(verdicts, ['-', 'join', 'own connection']);
        assert.ok(viewerLeases().some(l => l.sessionId === leg.session.id), 'on a connection that counts');
        assert.equal(peak, 1);
    } finally { restore(); }
});

test('B: a recording names its feed while that is between two: the joining viewer opens nothing, and joins once it is back', async () => {
    const source = ingest.sourceFor({ providerId: A.id, url: `${base}/1.ts` }, await settingsNow());
    coordinator.setRecordingsSource(() => [{ id: 7, providerId: A.id, source_id: A.id, ingestKey: source.key, title: 'Footy', channel_name: 'Fox Footy' }]);
    const alone = await play('pos_1', 'ipad');
    assert.equal(alone.status, 409, JSON.stringify(alone.body));
    assert.equal(connections['/1.ts'] || 0, 0, 'no connection nobody reserved');
    // Back while the viewer is being asked about again.
    const asked = play('pos_1', 'ipad');
    await sleep(100);
    const recording = await ingest.subscribe({ ...source, purpose: 'recording' });
    recording.resume();
    const joined = await asked;
    assert.equal(joined.status, 200, JSON.stringify(joined.body));
    assert.equal(connections['/1.ts'], 1, 'the recording\'s own');
    assert.equal(peak, 1);
    recording.leave();
});

// ---- a shared feed that is being taken over -----------------------------------------------------

test('a viewer joined a standby\'s feed while both still probe, and a third takes the standby\'s connection: the feed closes, the joiner is asked again', async () => {
    holdProbes(true);
    const { started } = await standbyStart('/4.ts');
    await until(() => ingest.liveFor(coordinator.poolOf(A.id), `${base}/4.ts`), 'the feed is live');
    const joiner = play('pos_4', 'ipad');
    await until(() => ingest.list()[0].subscribers.length === 2, 'the viewer joined it');
    const phone = play('pos_5', 'phone');
    await until(() => connections['/5.ts'] === 1, 'the third is connected');
    holdProbes(false);
    assert.equal((await phone).status, 200);
    assert.equal((await joiner).status, 409, 'asked again: the connection is the phone\'s');
    assert.equal(await started, 'superseded');
    assert.equal(peak, 1, 'never two connections at a limit of 1');
});

/** The TV watches channel 1 and the phone forces channel 2: `during(source)` runs while the TV's session is being ended. */
async function takeoverOfChannel1(during, { status = 200, most = 1, take = () => play('pos_2', 'phone', { force: true }) } = {}) {
    const tv = await play('pos_1', 'tv');
    assert.equal(tv.status, 200);
    const source = ingest.sourceFor({ providerId: A.id, url: `${base}/1.ts` }, await settingsNow());
    const remove = transcodeSession.removeSession;
    let result;
    let ran = false;
    replaceExport(transcodeSession, 'removeSession', async (id) => {
        if (id === tv.body.sessionId && !ran) { ran = true; result = await during(source); }
        return remove(id);
    });
    try {
        const phone = await take(tv.body.sessionId);
        if (phone) assert.equal(phone.status, status, JSON.stringify(phone.body));
        assert.ok(ran);
        assert.ok(peak <= most, `at most ${most} connection(s) open at once: ${peak}`);
        return phone && status !== 200 ? { result, phone: phone.body } : result;
    } finally { replaceExport(transcodeSession, 'removeSession', remove); }
}

/** Recordings of channel 1, sharing one connection: their schedules. */
async function recordingsOfChannel1(count = 1) {
    const now = Date.now();
    const made = Array.from({ length: count }, (_, i) => scheduled.create({ title: `Rec ${i}`, description: null, source_id: A.id, channel_item_id: 'pos_1',
        channel_stable_id: 's1', channel_name: 'Fox Footy', channel_logo: null, program_start: now - 1000 - i, program_end: now + 60000 + i,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now }));
    await engine.tick();
    await until(() => made.every(s => running(s)), 'the recordings run');
    return made;
}
const running = (s) => engine.listActive().some(r => r.id === s.id || (r.memberIds || []).includes(s.id));
/** A forced play (of channel 2) that can hang up: `leave()` resolves once the server has seen it go. */
function forcedPlay(token = tokenFor('phone'), channelId = 'pos_2') {
    const closed = once(server, 'connection').then(([socket]) => once(socket, 'close'));
    const it = { status: null, leave: async () => { ask.destroy(); await closed; } };
    const ask = http.request(`${routeBase}/api/playback/resolve`, { method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` } }, (res) => { it.status = res.statusCode; res.resume(); });
    ask.on('error', () => { /* it left */ });
    it.over = new Promise(resolve => { ask.on('close', resolve); });
    ask.end(JSON.stringify({ sourceId: A.id, channelId, capabilities: { segmentedDelivery: true }, force: true }));
    return it;
}
/** The first call of `mod[name]` that `when` picks runs `during` before (or, `after`, once it has answered) it goes on. */
async function at(mod, name, { when = () => true, after = false }, during, work) {
    const real = mod[name];
    let ran = false;
    const step = async (args) => { if (!ran && when(...args)) { ran = true; await during(); } };
    replaceExport(mod, name, async (...args) => {
        if (!after) await step(args);
        const out = await real(...args);
        if (after) await step(args);
        return out;
    });
    try { await work(); assert.ok(ran, `${name} was reached`); } finally { replaceExport(mod, name, real); }
}
const settled = async (it) => {
    await it.over;
    await until(() => viewerLeases().every(l => l.sessionId), 'its place went back');
    await new Promise(r => setTimeout(r, 300)); // what it would still do
};
const force = { when: (o) => o.force === true, after: true };

test('#517: a viewer who chose to watch over a recording and left before it stopped does not stop it', async () => {
    const [rec] = await recordingsOfChannel1();
    let it;
    await at(coordinator, 'admitViewer', force, () => it.leave(), async () => { it = forcedPlay(); await settled(it); });
    assert.ok(running(rec), 'the recording goes on');
    assert.equal(recordings.listBySchedule(rec.id)[0].status, 'recording');
    assert.equal(open['/1.ts'], 1, 'on its own connection');
    assert.equal(connections['/2.ts'] || 0, 0, 'nothing else was opened');
});

test('#517: nor does a device that has since asked for another channel', async () => {
    const [rec] = await recordingsOfChannel1();
    let it;
    await at(coordinator, 'admitViewer', force, async () => assert.equal((await play('pos_1', 'phone')).status, 200), async () => { it = forcedPlay(); await settled(it); });
    assert.equal(it.status, 499);
    assert.ok(running(rec), 'the recording goes on');
});

test('#517: leaving while the first viewer in the way is ended leaves the next one and the recording alone', async () => {
    const [rec] = await recordingsOfChannel1();
    for (const device of ['tv', 'ipad']) assert.equal((await play('pos_1', device)).status, 200);
    assert.equal(sessionsNow().length, 2);
    let it;
    await at(transcodeSession, 'removeSession', {}, () => it.leave(), async () => { it = forcedPlay(); await settled(it); });
    assert.equal(sessionsNow().length, 1, 'one of the two still plays');
    assert.ok(running(rec), 'the recording goes on');
    assert.equal(open['/1.ts'], 1);
});

test('#517: leaving while the first of two recordings is stopped keeps the second, and the feed they share', async () => {
    const both = await recordingsOfChannel1(2);
    assert.equal(open['/1.ts'], 1, 'one connection');
    let it;
    await at(engine, 'stopForViewer', { after: true }, () => it.leave(), async () => { it = forcedPlay(); await settled(it); });
    assert.equal(both.filter(running).length, 1, 'one goes on');
    assert.equal(open['/1.ts'], 1, 'on the same feed');
    assert.equal(connections['/1.ts'], 1);
});

test('#517: leaving while the first of two viewers on one shared feed is ended leaves the other one, and the feed', async () => {
    for (const device of ['tv', 'ipad']) assert.equal((await play('pos_1', device)).status, 200);
    assert.equal(sessionsNow().length, 2);
    assert.equal(open['/1.ts'], 1, 'one connection for both');
    let it;
    await at(transcodeSession, 'removeSession', {}, () => it.leave(), async () => { it = forcedPlay(); await settled(it); });
    assert.equal(sessionsNow().length, 1, 'the other still plays');
    const spared = coordinator.activeStreams()[0];
    assert.equal(coordinator.terminalStatus(spared.id, spared.owner), 'none', 'and is not told that it was taken over');
    assert.equal(open['/1.ts'], 1, 'on the same connection');
    assert.equal(connections['/1.ts'], 1);
});

test('#517: a forced play whose connection is given to someone else while the first recording is stopped keeps the second', async () => {
    const both = await recordingsOfChannel1(2);
    let it;
    await at(engine, 'stopForViewer', { after: true }, () => { for (const l of viewerLeases()) coordinator.releaseLease(l.id); },
        async () => { it = forcedPlay(); await settled(it); });
    assert.equal(it.status, 499);
    assert.equal(both.filter(running).length, 1, 'one goes on');
    assert.equal(open['/1.ts'], 1, 'on the same feed');
});

test('#517: a device that asks for another channel while the last viewer in the way is ended starts nothing on the first', async () => {
    assert.equal((await play('pos_1', 'tv')).status, 200);
    let it, other;
    await at(transcodeSession, 'removeSession', { after: true }, () => { other = play('pos_1', 'phone'); return new Promise(r => setTimeout(r, 200)); },
        async () => { it = forcedPlay(); await settled(it); });
    await other;
    assert.equal(it.status, 499);
    assert.equal(connections['/2.ts'] || 0, 0, 'the first channel was never opened');
});

test('#517: a recording not yet started that gives way to a viewer who then leaves is only put off to the next tick', async () => {
    assert.equal((await play('pos_1', 'tv')).status, 200);
    const now = Date.now();
    const rec = scheduled.create({ title: 'Due', description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's1', channel_name: 'Fox Footy',
        channel_logo: null, program_start: now - 1000, program_end: now + 60000, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    const lease = coordinator.takeLease(A.id, 'recording', { schedule: rec });
    let it;
    await at(transcodeSession, 'removeSession', {}, () => it.leave(), async () => { it = forcedPlay(); await settled(it); });
    coordinator.releaseLease(lease);
    await engine.tick();
    await until(() => running(rec), 'it records');
});

test('#517: another tab of the same browser login does not cancel it', async () => {
    const [rec] = await recordingsOfChannel1();
    const tab = jwt.sign({ id: userId, username: 'owner', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const otherTab = () => fetch(`${routeBase}/api/playback/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tab}` },
        body: JSON.stringify({ sourceId: A.id, channelId: 'pos_1', capabilities: { segmentedDelivery: true } }) }).then(r => r.status);
    let it;
    await at(coordinator, 'admitViewer', force, async () => assert.equal(await otherTab(), 200), async () => { it = forcedPlay(tab); await it.over; });
    assert.equal(it.status, 200);
    assert.ok(!running(rec), 'the recording gave way, as asked');
});

test('#520: a forced play whose connection is given to someone else while the first viewer is ended leaves the other one, and the feed', async () => {
    for (const device of ['tv', 'ipad']) assert.equal((await play('pos_1', device)).status, 200);
    let it;
    await at(transcodeSession, 'removeSession', {}, () => { for (const l of viewerLeases()) if (!l.sessionId) coordinator.releaseLease(l.id); },
        async () => { it = forcedPlay(); await settled(it); });
    assert.equal(it.status, 499);
    assert.equal(sessionsNow().length, 1, 'the other still plays');
    const spared = coordinator.activeStreams()[0];
    assert.equal(coordinator.terminalStatus(spared.id, spared.owner), 'none', 'and is not told that it was taken over');
    assert.equal(open['/1.ts'], 1, 'on the same connection');
    assert.equal(connections['/1.ts'], 1);
    assert.equal(connections['/2.ts'] || 0, 0, 'nothing else was opened');
});

test('#520: at a limit of two, a second takeover that takes the first one\'s connection leaves two playing, not one', async () => {
    await db.settings.update({ maxProviderStreams: 2 });
    const tab = jwt.sign({ id: userId, username: 'owner', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const idle = (path_, sec) => { for (const s of sessionsNow()) if (s.url.endsWith(path_)) transcodeSession.peekSession(s.id).lastAccess = Date.now() - sec * 1000; };
    try {
        for (const device of ['tv', 'ipad']) assert.equal((await play('pos_1', device)).status, 200);
        assert.equal((await play('pos_2', 'den')).status, 200);
        idle('/1.ts', 30); idle('/2.ts', 0); // the first takeover picks channel 1's feed
        let first, second;
        await at(transcodeSession, 'removeSession', {}, async () => {
            idle('/1.ts', 0); idle('/2.ts', 30); // the second, by the same login, the first one's place and channel 2
            second = forcedPlay(tab, 'pos_5');
            await second.over;
        }, async () => { first = forcedPlay(tab, 'pos_4'); await first.over; });
        assert.equal(second.status, 200);
        assert.equal(first.status, 499);
        assert.deepEqual(sessionsNow().map(s => s.url.slice(base.length)).sort(), ['/1.ts', '/5.ts']);
        assert.equal(open['/1.ts'], 1);
        assert.ok(peak <= 2, `at most two connections: ${peak}`);
    } finally { await db.settings.update({ maxProviderStreams: 1 }); }
});

test('#520: of two tabs of one login the newer play wins, also when it takes the older one\'s place while a session is ended for that', async () => {
    const tab = jwt.sign({ id: userId, username: 'owner', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const ask = (channelId, force) => fetch(`${routeBase}/api/playback/resolve`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tab}` },
        body: JSON.stringify({ sourceId: A.id, channelId, capabilities: { segmentedDelivery: true }, force }) }).then(r => r.status);
    for (const force of [false, true]) {
        assert.equal(await ask('pos_1', false), 200);
        let older, newer;
        await at(transcodeSession, 'removeSession', {}, async () => { newer = await ask('pos_4', false); }, async () => { older = await ask('pos_2', force); });
        assert.deepEqual([older, newer], [499, 200], `force: ${force}`);
        assert.deepEqual(sessionsNow().map(s => s.url.slice(base.length)), ['/4.ts'], 'the newer one plays');
        assert.equal(connections['/2.ts'] || 0, 0);
        assert.equal(peak, 1);
        for (const s of sessionsNow()) await transcodeSession.removeSession(s.id);
        ingest.closeAll('over');
        await until(() => openNow() === 0, 'over');
    }
});

test('#520: a viewer whose place another device takes meanwhile is asked about it, and never takes it back unasked', async () => {
    for (const force of [false, true]) {
        await play('pos_1', 'TV');
        let tv, phone;
        await at(transcodeSession, 'removeSession', {}, async () => { phone = await play('pos_4', 'Phone', { force: true }); }, async () => { tv = await play('pos_2', 'TV', { force }); });
        assert.deepEqual([tv.status, phone.status], [409, 200], `force: ${force}`);
        assert.deepEqual(sessionsNow().map(s => s.url.slice(base.length)), ['/4.ts'], 'the phone plays on');
        assert.equal(peak, 1);
        for (const s of sessionsNow()) await transcodeSession.removeSession(s.id);
        ingest.closeAll('over');
        await until(() => openNow() === 0, 'over');
    }
});

test('both viewers of a shared feed that is taken over are told so', async () => {
    for (const device of ['tv', 'ipad']) assert.equal((await play('pos_1', device)).status, 200);
    const were = coordinator.activeStreams();
    assert.equal((await play('pos_2', 'phone', { force: true })).status, 200);
    for (const s of were) assert.equal(coordinator.terminalStatus(s.id, s.owner), 'taken-over', s.owner);
});

/**
 * #519: the TV watches, nobody answers a due recording's question, and it takes the connection. While the TV's session is
 * being ended for it, the phone forces another channel: `during({ it, rec, recorderGoesOn })` runs once the phone is ending that session
 * too. `pausedOpen`: the recording's start is held once its feed is open, before it captures, until the phone is done.
 */
async function forcedDuringAStart(during, { pausedOpen = false } = {}) {
    await db.settings.update({ recordingPromptTimeoutMin: 0 });
    const real = { remove: transcodeSession.removeSession, subscribe: ingest.subscribe };
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let recorderFree;
    const recorder = new Promise(resolve => { recorderFree = resolve; });
    try {
        assert.equal((await play('pos_1', 'tv')).status, 200);
        const now = Date.now();
        const rec = scheduled.create({ title: 'Due', description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 's2', channel_name: 'Fox League',
            channel_logo: null, program_start: now - 1000, program_end: now + 60000, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
        await engine.tick();
        assert.ok(coordinator._prompts.has(rec.id), 'it asked first');
        let calls = 0, it, ticked;
        replaceExport(transcodeSession, 'removeSession', async (id) => {
            const call = ++calls;
            if (call === 1) { it = forcedPlay(tokenFor('phone'), 'pos_4'); await recorder; } // the recording's
            if (call === 2) await during({ it, rec, recorderGoesOn: async () => { recorderFree(); if (!pausedOpen) await new Promise(r => setTimeout(r, 400)); else await until(() => open['/2.ts'] === 1, 'its feed is open'); } });
            return real.remove(id);
        });
        if (pausedOpen) replaceExport(ingest, 'subscribe', async (ask) => { const feed = await real.subscribe(ask); if (ask.purpose === 'recording') await held; return feed; });
        ticked = engine.tick();
        await until(() => it, 'the recording takes the connection');
        await settled(it);
        release();
        await ticked;
        return { it, rec };
    } finally {
        recorderFree(); release();
        replaceExport(transcodeSession, 'removeSession', real.remove);
        replaceExport(ingest, 'subscribe', real.subscribe);
        await db.settings.update({ recordingPromptTimeoutMin: 3 });
    }
}

test('#519: a viewer who takes the place of a starting recording and leaves before the way is clear does not put it off', async () => {
    const { rec } = await forcedDuringAStart(async ({ it, recorderGoesOn }) => { await it.leave(); await recorderGoesOn(); });
    assert.ok(running(rec), 'it started, without waiting for the next tick');
    assert.equal(connections['/4.ts'] || 0, 0, 'the viewer opened nothing');
    assert.equal(peak, 1);
});

test('#519: one who stays gets the connection: the recording opens nothing meanwhile, waits, and records once it is free', async () => {
    const { it, rec } = await forcedDuringAStart(async ({ rec: due, recorderGoesOn }) => { await recorderGoesOn(); assert.ok(!running(due)); });
    assert.equal(it.status, 200);
    assert.equal(scheduled.getById(rec.id).status, 'waiting');
    assert.equal(recordings.listBySchedule(rec.id).length, 0, 'it never started');
    assert.equal(connections['/2.ts'] || 0, 0);
    assert.equal(open['/4.ts'], 1);
    assert.equal(peak, 1, 'never two connections at a limit of 1');
    for (const s of sessionsNow()) await transcodeSession.removeSession(s.id);
    await engine.tick();
    await until(() => running(rec), 'it records');
});

test('#519: so does one whose recording had opened its feed but not started to capture', async () => {
    const { it, rec } = await forcedDuringAStart(({ recorderGoesOn }) => recorderGoesOn(), { pausedOpen: true });
    assert.equal(it.status, 200);
    assert.equal(recordings.listBySchedule(rec.id).length, 0, 'it never started');
    assert.equal(scheduled.getById(rec.id).status, 'waiting');
    assert.equal(open['/4.ts'], 1);
    assert.equal(peak, 1, 'never two connections at a limit of 1');
});

/** A recording of channel 1 that lost its feed and is opening the next one, which the provider has not answered yet. */
async function reconnectingRecording() {
    const [rec] = await recordingsOfChannel1();
    silent.add('/1.ts');
    ingest.closeAll('the provider ended it');
    await until(() => !engine.listActive().some(r => r.id === rec.id && r.ingestKey) && openNow() === 0, 'its part ended');
    const ticked = engine.tick();
    await until(() => open['/1.ts'] === 1, 'it is opening the next one');
    return { rec, ticked };
}
const directCaptures = () => tools().filter(t => t.tool === 'record' && t.args.some(a => a.startsWith(base)));

test('#510: a recording opening its next feed when a viewer takes the connection waits, and captures nothing beside them', async () => {
    const { rec, ticked } = await reconnectingRecording();
    const asked = await play('pos_2', 'phone');
    assert.equal(asked.status, 409);
    assert.equal(asked.body.conflict.type, 'recording-in-progress');
    assert.equal((await play('pos_2', 'phone', { force: true })).status, 200);
    await ticked;
    assert.deepEqual(directCaptures(), [], 'no capture of its own');
    assert.equal(scheduled.getById(rec.id).status, 'recording', 'it is tried again');
    assert.equal(peak, 1);
    // Once the viewer stops, it goes on.
    silent.clear();
    for (const s of sessionsNow()) await transcodeSession.removeSession(s.id);
    await engine.tick();
    await until(() => open['/1.ts'] === 1 && tools().filter(t => t.tool === 'record').length === 2, 'it goes on');
    assert.equal(recordings.listBySchedule(rec.id).length, 1, 'in the same recording');
});

for (const analysis of ['known', 'unknown']) {
    test(`#510: a viewer waiting for that feed (its analysis ${analysis}) when another takes the connection is told who has it`, async () => {
        const { ticked } = await reconnectingRecording();
        if (analysis === 'unknown') probeCache.clear();
        const waiting = play('pos_1', 'ipad');
        await until(() => [...ingest._registry.values()].some(i => i.waiters > 1), 'the viewer waits for it');
        assert.equal((await play('pos_2', 'phone', { force: true })).status, 200);
        const answer = await waiting;
        assert.equal(answer.status, 409, JSON.stringify(answer.body));
        assert.ok(answer.body.conflict, 'what is in the way');
        await ticked;
        assert.equal(peak, 1);
    });
}

/** A schedule on this channel, not due for the engine: what a recording's start names itself by. */
function scheduleOn(item, stable, id = 700) {
    const now = Date.now();
    return { id, title: 'Late Rec', source_id: A.id, channel_item_id: item, channel_stable_id: stable, channel_name: item,
        program_start: now - 1000, program_end: now + 60000, pre_buffer_min: 0, post_buffer_min: 0 };
}

test('a recording comes due on a channel whose feed is being taken over: it is not let in to a feed about to close', async () => {
    const id = await takeoverOfChannel1(async () => {
        const now = Date.now();
        const s = scheduled.create({ title: 'Rec', description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's1',
            channel_name: 'Fox Footy', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
            pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
        await engine.tick();
        return s.id;
    });
    assert.equal(recordings.listBySchedule(id).length, 0, 'nothing started on it');
    assert.ok(coordinator._prompts.has(id), 'it asks for the connection, as any due recording does');
    assert.equal(peak, 1);
});

test('a recording already let in to that feed keeps it: the viewer taking it over is asked about the recording, and opens nothing', async () => {
    const { result: recording, phone } = await takeoverOfChannel1(
        (source) => ingest.subscribe({ ...source, purpose: 'recording', schedule: scheduleOn('pos_1', 's1') }), { status: 409 });
    recording.resume();
    assert.equal(phone.conflict.type, 'recording-in-progress');
    assert.equal(phone.conflict.title, 'Late Rec');
    assert.equal(connections['/2.ts'] || 0, 0, 'the newcomer opened nothing');
    assert.deepEqual(viewerLeases(), [], 'and its place went back');
    assert.equal(recording.endReason, null, 'its feed goes on');
    const had = recording.bytesOut;
    await until(() => recording.bytesOut > had, 'more of it');
    // Told about the recording, the viewer may still take the connection from it.
    const forced = await play('pos_2', 'phone', { force: true });
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.equal(peak, 1);
});

for (const [who, streams] of Object.entries({ 'a recording': 'idle', 'a standby': 'warm' })) {
    test(`${who} is not given the connection either while a recording let in just before keeps the feed`, async () => {
        const settings = await settingsNow();
        await takeoverOfChannel1((source) => ingest.subscribe({ ...source, purpose: 'recording', schedule: scheduleOn('pos_1', 's1') }), { take: async (id) => {
            if (streams === 'warm') {
                transcodeSession.getSession(id).options.warm = true;
                assert.equal(await coordinator.reserveTakingWarm(A.id, 'standby', settings), null);
            } else {
                const all = transcodeSession.getAllSessions;
                replaceExport(transcodeSession, 'getAllSessions', () => all().map(s => ({ ...s, idleMs: 3600e3 })));
                try {
                    const verdict = await coordinator.requestForRecording(scheduleOn('pos_2', 's2', 701), settings, A.id);
                    assert.equal(verdict.allowed, false);
                    assert.match(verdict.reason, /another recording/);
                } finally { replaceExport(transcodeSession, 'getAllSessions', all); }
            }
            assert.equal(coordinator._leases.size - viewerLeases().length, 0, 'the place went back');
        } });
    });
}

test('a recording let in to join a feed that is closed before it asks for it opens no connection of its own: it waits', async () => {
    assert.equal((await play('pos_1', 'tv')).status, 200);
    const now = Date.now();
    const s = scheduled.create({ title: 'Rec', description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's1',
        channel_name: 'Fox Footy', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    const subscribe = ingest.subscribe;
    let took = false;
    replaceExport(ingest, 'subscribe', async (ask) => {
        if (ask.purpose === 'recording' && !took) {
            took = true;
            assert.equal((await play('pos_2', 'phone', { force: true })).status, 200);
        }
        return subscribe(ask);
    });
    try { await engine.tick(); } finally { replaceExport(ingest, 'subscribe', subscribe); }
    assert.ok(took);
    assert.equal(recordings.listBySchedule(s.id).length, 0, 'not started');
    assert.equal(scheduled.getById(s.id).status, 'waiting', 'asked again on the next tick');
    assert.equal(connections['/1.ts'], 1, 'the TV\'s only');
    assert.equal(peak, 1, 'never two connections at a limit of 1');
});

test('a release that fails leaves the other feeds of that takeover open to join', async () => {
    await db.settings.update({ maxProviderStreams: 2 });
    try {
        assert.equal((await play('pos_1', 'tv')).status, 200);
        assert.equal((await play('pos_2', 'ipad')).status, 200);
        const settings = await settingsNow();
        const all = transcodeSession.getAllSessions;
        const log = console.log;
        // Both are idle, the limit is 1 again, and the first of the two releases throws.
        replaceExport(transcodeSession, 'getAllSessions', () => all().map(s => ({ ...s, idleMs: 3600e3 })));
        console.log = (line, ...rest) => { if (/^\[Coordinator\] Releasing/.test(line)) throw new Error('boom'); log(line, ...rest); };
        try {
            await assert.rejects(coordinator.admitViewer({ owner: 'device:phone', providerId: A.id, settings: { ...settings, maxProviderStreams: 1 } }), /boom/);
        } finally { replaceExport(transcodeSession, 'getAllSessions', all); console.log = log; }
        const pool = coordinator.poolOf(A.id);
        const open = ['1', '2'].filter(n => ingest.liveFor(pool, `${base}/${n}.ts`));
        assert.deepEqual(open, ['1', '2'], 'neither is left marked as closing');
        assert.equal(viewerLeases().filter(l => l.sessionId === null).length, 0, 'and the place went back');
    } finally { await db.settings.update({ maxProviderStreams: 1 }); }
});

test('a start with its own connection waits for the feed being taken over to close, then opens its own', async () => {
    const waiting = [];
    await takeoverOfChannel1(async (source) => {
        waiting.push(ingest.subscribe({ ...source, purpose: 'viewer' }));
        await assert.rejects(ingest.subscribe({ ...source, purpose: 'viewer', deadlineAt: Date.now() + 20 }), { resolveDeadline: true });
        const abort = new AbortController();
        const cut = ingest.subscribe({ ...source, purpose: 'viewer', signal: abort.signal });
        abort.abort();
        await assert.rejects(cut, { ingestCancelled: true });
    }, { most: 2 }); // the start named here stands for one that holds a place of its own beside the phone's
    const feed = await waiting[0];
    assert.equal(feed.endReason, null);
    assert.equal(connections['/1.ts'], 2, 'a new one, after the old one closed');
    feed.leave();
});
