const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue } = require('./helpers/fakeSegmentFfmpeg');

// A rule's booking of a broadcast it found already on air (recordingsDb.joins) records only where that costs no recording PigTV
// would make without it. The real engine and coordinator, with a stand-in ffmpeg: one that comes due gets its connection.
const sandbox = serverSandbox('join-gives-way');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts'), segments = load('services/recordingSegments.mts');
const coordinator = load('services/streamCoordinator.mts'), transcodeSession = load('services/transcodeSession.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');
engine._setPrepareQueue(false);
const fake = createFakeSegmentFfmpeg(sandbox);
stubNativeTools(engine);
const log = console.log, warn = console.warn, sleep = ms => new Promise(r => setTimeout(r, ms));
let A;

before(async () => {
    console.log = console.warn = () => {};
    A = await db.sources.create({ type: 'm3u', name: 'P', url: 'http://provider.invalid/l.m3u' });
    for (const i of [1, 2]) sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
        VALUES (?, ?, ?, 'live', ?, 'Sport', 0, ?, ?, ?)`).run(`${A.id}:pos_${i}`, A.id, `pos_${i}`, `Channel ${i}`, i, `s${i}`, `http://provider.invalid/live/${i}.ts`);
    await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0, maxProviderStreams: 1 });
    engine.init({ ffmpegPath: fake.path, ffprobePath: 'ffprobe' });
    engine.shutdown(); // the test drives tick() itself
});
afterEach(async () => {
    await engine.stopAllActive(3000);
    for (const s of scheduled.listUpcoming()) scheduled.setStatus(s.id, 'cancelled');
    for (const v of transcodeSession.getAllSessions()) await transcodeSession.removeSession(v.id);
    coordinator._prompts.clear();
    await drainSegmentQueue(segments, recordings);
});
after(() => { console.log = log; console.warn = warn; try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const book = (channel, joined = null) => scheduled.create({ title: `On ${channel}`, description: null, source_id: A.id, channel_item_id: `pos_${channel}`, channel_stable_id: `s${channel}`,
    channel_name: `Channel ${channel}`, channel_logo: null, program_start: Date.now() - 1000, program_end: Date.now() + 60000, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now() }, joined);
const status = s => scheduled.getById(s.id).status;
async function recording(s) {
    for (let i = 0; i < 100 && !(status(s) === 'recording' && engine._activeEntry(s.id)); i++) { await engine.tick(); await sleep(40); }
    assert.equal(status(s), 'recording', s.title);
    await sleep(400); // some of it written
}

test('with one connection, a join is stopped for the booking that comes due, and what it has is kept', async () => {
    const join = book(1, { cut: false });
    await recording(join);
    const due = book(2);
    await recording(due);
    assert.deepEqual([status(join), scheduled.getById(join.id).error], ['completed', 'Stopped early: “On 2” was due to record.']);
    await drainSegmentQueue(segments, recordings);
    assert.equal(recordings.listBySchedule(join.id)[0].status, 'completed');
});

test('a booking made by anyone else is never stopped so', async () => {
    const first = book(1);
    await recording(first);
    const due = book(2);
    for (let i = 0; i < 3; i++) await engine.tick();
    assert.deepEqual([status(first), status(due)], ['recording', 'waiting']);
});

test('no viewer is asked for a connection that a join holds', async () => {
    await db.settings.update({ maxProviderStreams: 3 }); // two recordings at once
    try {
        const join = book(1, { cut: false });
        await recording(join);
        for (const n of [8, 9]) (await transcodeSession.createSession(`http://provider.invalid/live/${n}.ts`, { owner: `device:${n}`, live: true, providerId: A.id })).lastAccess = Date.now();
        const due = book(2);
        await engine.tick();
        assert.equal(coordinator._prompts.size, 0);
        await recording(due);
        assert.equal(status(join), 'completed');
        assert.equal(transcodeSession.getAllSessions().length, 2, 'both still watch');
    } finally { await db.settings.update({ maxProviderStreams: 1 }); }
});

test('with room for both, it ends too: what else is recorded never depends on it', async () => {
    await db.settings.update({ maxProviderStreams: 3 });
    try {
        const join = book(1, { cut: false });
        await recording(join);
        const due = book(2);
        await recording(due);
        assert.equal(status(join), 'completed');
    } finally { await db.settings.update({ maxProviderStreams: 1 }); }
});

test('nor is one started beside another recording, or before one that begins in its time', async () => {
    const first = book(1);
    await recording(first);
    const join = book(2, { cut: false });
    await engine.tick();
    assert.deepEqual([status(first), status(join)], ['recording', 'cancelled'], 'taken back, for its rule to make again');
});

test('one waiting to go on after its feed was lost ends so too', async () => {
    const join = book(1, { cut: false });
    await recording(join);
    const entry = engine._activeEntry(join.id), { recordingId } = entry;
    await engine._closeCapture(entry);
    engine._continuations.set(join.id, { schedule: scheduled.getById(join.id), resume: { recordingId, before: [] }, starting: true });
    const due = book(2);
    await recording(due);
    assert.equal(status(join), 'completed');
    assert.equal(engine._continuations.has(join.id), false);
});
