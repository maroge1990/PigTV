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

/** Its capture does not answer: it closes only when this is over (or the stop gives up). */
function deaf(s) {
    const { proc } = engine._activeEntry(s.id), was = { write: proc.stdin.write, kill: proc.kill };
    proc.stdin.write = () => true; proc.kill = () => true;
    return () => { proc.stdin.write = was.write; proc.kill = was.kill; proc.kill('SIGKILL'); };
}
const slotsFor = async (n, run) => { await db.settings.update({ maxProviderStreams: n }); try { await run(); } finally { await db.settings.update({ maxProviderStreams: 1 }); } };

test('a recording with a connection to spare never waits for the join to close', () => slotsFor(3, async () => {
    const join = book(1, { cut: false });
    await recording(join);
    const answer = deaf(join), due = book(2);
    try {
        const from = Date.now();
        await engine.tick();
        assert.ok(Date.now() - from < 4000, `${Date.now() - from} ms`); // the stop gives up after 9 s
        assert.deepEqual([status(join), status(due)], ['recording', 'recording']);
    } finally { answer(); }
    for (let i = 0; i < 100 && status(join) === 'recording'; i++) await sleep(50);
    assert.equal(status(join), 'completed');
}));

test('one that needs the connection of the join starts as it closes, never beside it, and asks nobody', async () => {
    const join = book(1, { cut: false });
    await recording(join);
    const answer = deaf(join), due = book(2);
    try {
        for (let i = 0; i < 3; i++) await engine.tick();
        assert.deepEqual([status(join), status(due), coordinator._prompts.size, coordinator.listLeases().filter(l => !l.recordingId).length], ['recording', 'scheduled', 0, 0]);
    } finally { answer(); }
    for (let i = 0; i < 100 && status(due) !== 'recording'; i++) await sleep(50); // with no tick of the test's
    assert.deepEqual([status(join), status(due)], ['completed', 'recording']);
});

test('the join ends a little before the other is due, not half an hour', async () => {
    const at = (s, ms) => sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_start = ?, program_end = ? WHERE id = ?').run(Date.now() + ms, Date.now() + ms + 60000, s.id);
    const join = book(1, { cut: false });
    await recording(join);
    const next = book(2); at(next, 60000);
    await engine.tick(); await sleep(100);
    assert.equal(status(join), 'recording');
    at(next, 40000);
    await engine.tick();
    for (let i = 0; i < 100 && status(join) === 'recording'; i++) await sleep(50);
    assert.deepEqual([status(join), status(next)], ['completed', 'scheduled']);
});

test('Record pressed on a join that has been told to stop says so, and is not answered with one about to end', async () => {
    const join = book(1, { cut: false });
    await recording(join);
    const answer = deaf(join), row = scheduled.getById(join.id);
    const press = () => engine.scheduleFromProgram({ sourceId: A.id, channelItemId: 'pos_1', title: row.title, programStart: row.program_start, programEnd: row.program_end, createdBy: 1 });
    try {
        book(2);
        await Promise.race([engine.tick(), sleep(500)]);
        await assert.rejects(press(), { status: 409, code: 'cancelling' });
    } finally { answer(); }
    for (let i = 0; i < 100 && status(join) === 'recording'; i++) await sleep(50);
    assert.notEqual((await press()).id, join.id, 'a moment later it is booked');
});

test('somebody watching what is joined on the only connection is asked ahead for the next recording', async () => {
    const join = book(1, { cut: false });
    await recording(join);
    engine._activeEntry(join.id).ingestKey = 'shared';
    const viewer = await transcodeSession.createSession('http://provider.invalid/live/1.ts', { owner: 'device:1', live: true, providerId: A.id });
    viewer.lastAccess = Date.now(); viewer.ingestKey = 'shared';
    const next = book(2);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_start = ?, program_end = ? WHERE id = ?').run(Date.now() + 2 * 60000, Date.now() + 9 * 60000, next.id);
    await engine.tick();
    assert.deepEqual([status(join), [...coordinator._prompts.keys()]], ['recording', [next.id]]);
});

test('one that goes on elsewhere takes no connection a closing join still has either', async () => {
    const join = book(1, { cut: false });
    await recording(join);
    const route = load('services/recordingRoute.mts'), settings = await db.settings.get();
    const due = book(2), { candidates } = await route.routeFor(scheduled.getById(due.id));
    assert.equal(await route.connectionFor(scheduled.getById(due.id), candidates[0], settings), null);
    assert.equal(coordinator.listLeases().filter(l => !l.recordingId).length, 0, 'and holds none');
    await engine.stopAllActive(3000);
    const got = await route.connectionFor(scheduled.getById(due.id), candidates[0], settings);
    assert.ok(got.lease);
    coordinator.releaseLease(got.lease);
});

// Codex on 4.22.0: it waited some seconds for the main provider while a backup had the channel and a connection
test('one with a free backup copy starts there at once while the join closes, and so does one that goes on after a break', async () => {
    const B = await db.sources.create({ type: 'xtream', name: 'Backup', url: 'http://backup.invalid', username: 'b', password: 'x', role: 'backup', priority: 1 }), d = sqlite.getDb();
    d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at) VALUES (?, 's2', ?, '9', 'exact', 'auto', 1, 100, 1)`).run(A.id, B.id);
    let answer;
    try {
        const join = book(1, { cut: false });
        await recording(join);
        answer = deaf(join);
        const due = book(2), route = load('services/recordingRoute.mts'), settings = await db.settings.get(), way = await route.routeFor(scheduled.getById(due.id));
        assert.deepEqual(way.candidates.map(c => c.providerId), [A.id, B.id]);
        const next = route.nextWay(way, settings, null, scheduled.getById(due.id), null);
        assert.equal(next.route.candidates[next.index].providerId, B.id, 'after a break');
        await engine.tick();
        assert.deepEqual([status(join), status(due)], ['recording', 'recording']);
        assert.equal(recordings.getById(engine._activeEntry(due.id).recordingId).provider_id, B.id);
        answer(); for (let i = 0; i < 100 && status(join) === 'recording'; i++) await sleep(50);
        assert.equal(route.nextWay(way, settings, null, scheduled.getById(due.id), null).index, 0, 'the main one again, once it has closed');
    } finally { answer?.(); await engine.stopAllActive(3000); await db.sources.delete(B.id); }
});

test('Record pressed on a join under way with minutes after the end keeps it on for them', async () => {
    const join = book(1, { cut: false });
    await recording(join);
    const row = scheduled.getById(join.id), entry = engine._activeEntry(join.id), was = entry.hardStopTimer;
    await engine.scheduleFromProgram({ sourceId: A.id, channelItemId: 'pos_1', title: row.title, programStart: row.program_start, programEnd: row.program_end, postBufferMin: 20, createdBy: 1 });
    assert.equal(scheduled.getById(join.id).post_buffer_min, 20);
    assert.notEqual(entry.hardStopTimer, was);
    assert.ok(Math.abs(entry.hardStopTimer._idleTimeout - (row.program_end + 20 * 60000 - Date.now())) < 5000);
});
