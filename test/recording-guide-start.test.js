const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// D-97: a recording booked by hand follows its programme when the guide moves its start. The real engine in a sandboxed
// database, as recording-guide-end.test.js; before, only the end followed.
const sandbox = serverSandbox('rec-guide-start');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const segments = load('services/recordingSegments.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue } = require('./helpers/fakeSegmentFfmpeg');

// The fake ffmpeg writes segments and ends the playlist on "q", as a segmented capture needs; the remux is stood in for.
const fake = createFakeSegmentFfmpeg(sandbox);
const FFMPEG = fake.path;
stubNativeTools(engine);

const realConsole = { log: console.log, warn: console.warn };
console.log = () => {}; console.warn = () => {};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const MIN = 60000, H = 60 * MIN;
const T = Math.ceil(Date.now() / H) * H + 24 * H; // tomorrow, on the hour
let A;

before(async () => {
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://strong.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, tvg_id, stream_url)
               VALUES (?, ?, 'pos_1', 'live', 'Fox Cricket 501', 'Sport', 0, 1, 's501', 'fox.au', 'http://strong.invalid/live/u/p/501.ts')`).run(`${A.id}:pos_1`, A.id);
    await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0, maxProviderStreams: 6 });
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: 'ffprobe' });
    engine.shutdown(); // the test drives tick() itself
});

afterEach(async () => {
    await engine.stopAllActive(3000);
    await drainSegmentQueue(segments, recordings);
});

after(async () => {
    await engine.stopAllActive(3000);
    Object.assign(console, realConsole);
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

function guide(rows) {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM epg_programs').run();
    d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, 0)').run(A.id);
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, description, data, gen) VALUES (?, ?, ?, ?, ?, ?, ?, 0)');
    for (const r of rows) ins.run(r.channel || 'fox.au', A.id, r.start, r.end, r.title, r.description || null, r.data ? JSON.stringify(r.data) : null);
}


const SHOW = 'Australia v South Africa';
const airing = (start, extra = {}) => ({ title: SHOW, start, end: start + H, ...extra });
const other = (start, end = start + H, title = 'Something Else') => ({ title, start, end });
/** Booked by hand, as the app books: what the guide lists then is what it is booked from. */
const book = (extra = {}) => engine.scheduleFromProgram({ sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', title: SHOW, description: null,
    programStart: T, programEnd: T + H, preBufferMin: 0, postBufferMin: 0, createdBy: 1, ...extra });
const schedule2 = (start) => scheduled.create({ title: 'Other', description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 's502', channel_name: 'Two', channel_logo: null,
    program_start: start, program_end: start + H, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now() });
const times = (id) => { const s = scheduled.getById(id); return [s.program_start - T, s.program_end - T]; };
afterEach(() => { sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run(); });

for (const [what, by] of [['later', 90 * MIN], ['earlier', -90 * MIN], ['a few minutes later', 5 * MIN], ['a few minutes earlier', -5 * MIN]]) {
    test(`a booking made by hand follows its programme ${what}, and back again`, async () => {
        guide([airing(T), other(T + H)]);
        const s = await book();
        guide([other(T - H, T + H), airing(T + by)]);
        const [change] = engine.followGuide();
        assert.deepEqual([change.id, change.start], [s.id, T + by]);
        assert.deepEqual(times(s.id), [by, by + H]);
        assert.deepEqual(engine.followGuide(), [], 'once');
        guide([airing(T), other(T + H, T + 4 * H), other(T - 4 * H, T)]);
        engine.followGuide();
        assert.deepEqual(times(s.id), [0, H]);
    });
}

test('it is recorded at its new time', async () => {
    guide([airing(T), other(T + H)]);
    const s = await book();
    const real = Date.now, began = real();
    try {
        Date.now = () => T - 2 * H + (real() - began);
        guide([airing(T - 2 * H), other(T - H, T + H)]);
        engine.followGuide();
        for (let i = 0; i < 100 && scheduled.getById(s.id).status !== 'recording'; i++) { await engine.tick(); await sleep(30); }
        assert.equal(scheduled.getById(s.id).status, 'recording');
        // begun: it never takes a later airing
        guide([other(T - 2 * H), airing(T + H)]);
        engine.followGuide();
        assert.equal(times(s.id)[0], -2 * H);
        await engine.stopAllActive(3000);
    } finally { Date.now = real; }
});

test('it keeps at least the length it was booked for, and more when the guide gives more', async () => {
    guide([airing(T)]);
    const s = await book();
    guide([other(T), airing(T + H, { end: T + 1.5 * H })]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [H, 2 * H]);
    guide([other(T, T + 2 * H), airing(T + 2 * H, { end: T + 4 * H })]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [2 * H, 4 * H]);
});

/** Booked with `before` in the guide; `after` is the next one. -> where the booking is then, from its time. */
async function after1(before, after, extra) {
    guide(before);
    const s = await book(extra);
    guide(after);
    engine.followGuide();
    return times(s.id)[0];
}
test('it stays when nothing says that its programme has moved', async () => {
    const clean = () => sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    const repeat = airing(T + 3 * H);
    assert.equal(await after1([airing(T), repeat], [other(T), repeat]), 0, 'a repeat that was always there');
    clean();
    assert.equal(await after1([airing(T)], [airing(T), airing(T + H)]), 0, 'it is still there, and is on again');
    clean();
    assert.equal(await after1([airing(T)], [other(T), airing(T + 24 * H)]), 0, "tomorrow's");
    clean();
    assert.equal(await after1([airing(T)], [other(T, T + H, 'Cricket')]), 0, 'only renamed');
    clean();
    assert.equal(await after1([airing(T)], [airing(T + 2 * H)]), 0, 'the guide has a hole at its time');
    clean();
    assert.equal(await after1([airing(T)], [other(T), airing(T + H, { channel: 'other.au' })]), 0, 'on another channel');
    clean();
    assert.equal(await after1([airing(T)], [other(T - H, T + H), airing(T - 2 * H), airing(T + 2 * H)]), 0, 'two fit as well');
    clean();
    assert.equal(await after1([airing(T + 10 * MIN)], [other(T), airing(T + H)]), 0, 'booked at a time of its own, never the guide\'s');
});

test('the episode, else the description, says which one it is', async () => {
    const e = (start, ep) => airing(start, { data: { ep, sub: null } });
    assert.equal(await after1([e(T, 'S1E5')], [other(T), e(T + H, 'S1E6'), e(T + 2 * H, 'S1E5')]), 2 * H);
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    assert.equal(await after1([e(T, 'S1E5')], [other(T), e(T + H, 'S1E6')]), 0, 'another episode is not it');
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    assert.equal(await after1([e(T, 'S1E5')], [e(T, 'S1E4'), e(T + H, 'S1E5')]), H, 'another episode has its slot');
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    const d = (start, description) => airing(start, { description });
    assert.equal(await after1([d(T, 'Day 2')], [other(T), d(T + H, 'Day 1'), d(T + 90 * MIN, 'Day 2')]), 90 * MIN);
});

test('a whole evening of half hours moved five minutes: its own, not the next', async () => {
    const row = (by) => [-2, -1, 0, 1, 2].map(k => airing(T + k * 30 * MIN + by, { end: T + (k + 1) * 30 * MIN + by }));
    assert.equal(await after1(row(0), row(5 * MIN), { programEnd: T + 30 * MIN }), 5 * MIN);
});

test("a rule's booking is left to its rule, one being cancelled stays, and neither does it move onto another booking", async () => {
    guide([airing(T), other(T + H)]);
    const s = await book();
    const d = sqlite.getDb();
    const moved = [other(T), airing(T + H)];
    d.prepare('UPDATE scheduled_recordings SET rule_id = 99 WHERE id = ?').run(s.id);
    guide(moved);
    engine.followGuide();
    assert.equal(times(s.id)[0], 0);
    d.prepare('UPDATE scheduled_recordings SET rule_id = NULL, cancelling = 1 WHERE id = ?').run(s.id);
    engine.followGuide();
    assert.equal(times(s.id)[0], 0);
    d.prepare('UPDATE scheduled_recordings SET cancelling = NULL WHERE id = ?').run(s.id);
    const there = await book({ programStart: T + H, programEnd: T + 2 * H });
    engine.followGuide();
    assert.deepEqual([times(s.id)[0], times(there.id)[0]], [0, H]);
    scheduled.setStatus(there.id, 'cancelled');
    engine.followGuide();
    assert.equal(times(s.id)[0], H);
});

test('one that was waiting waits no more, a start under way gives up, and one made before this build is noted at the next update', async () => {
    guide([airing(T)]);
    const s = await book();
    const d = sqlite.getDb();
    d.prepare('DELETE FROM schedule_airing').run();
    guide([airing(T), other(T + H)]);
    engine.followGuide();
    scheduled.setStatus(s.id, 'waiting', { error: 'Waiting: x', clash_winner: 7 });
    const getting = scheduled.getById(s.id);
    guide([other(T), airing(T + H)]);
    engine.followGuide();
    const now = scheduled.getById(s.id);
    assert.deepEqual([now.status, now.error, now.clash_winner, now.program_start], ['scheduled', null, null, T + H]);
    assert.equal(engine._startStillWanted(getting), false);
    d.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(s.id);
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM schedule_airing').get().n, 0, 'its note goes with it');
});

test('what had lost to it at its old time waits for it no more', async () => {
    guide([airing(T)]);
    const s = await book(), loser = schedule2(T);
    scheduled.setStatus(loser.id, 'waiting', { error: 'Clashes with x', clash_winner: s.id });
    guide([other(T), airing(T + 30 * MIN)]);
    engine.followGuide();
    assert.equal(times(s.id)[0], 30 * MIN);
    assert.equal(scheduled.getById(loser.id).clash_winner, null);
});

test('one moved by hand to another airing follows that one', async () => {
    guide([airing(T), airing(T + 3 * H)]);
    const s = await book();
    engine.moveScheduled(s.id, { sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', programStart: T + 3 * H, programEnd: T + 4 * H });
    guide([airing(T), other(T + 3 * H), airing(T + 4 * H)]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [4 * H, 5 * H]);
});

test('a repeat that was listed and only shifts is no move, whatever the bad update has at its own time', async () => {
    const clean = () => sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    const repeat = (by) => airing(T + 90 * MIN + by);
    assert.equal(await after1([airing(T), repeat(0)], [other(T), repeat(5 * MIN)]), 0);
    clean();
    assert.equal(await after1([airing(T), airing(T + 6 * H + 5 * MIN)], [other(T), airing(T + 5.9 * H)]), 0, 'nor one from just out of reach');
    clean();
    assert.equal(await after1([airing(T), repeat(0)], [other(T - H, T + 45 * MIN), airing(T + 45 * MIN), repeat(5 * MIN)]), 45 * MIN, 'both moved: each its own way');
});

test('it goes back once the guide has it at its old time again, though it is still listed where it went', async () => {
    guide([airing(T), other(T + H)]);
    const s = await book();
    guide([other(T), airing(T + 90 * MIN)]); // a repeat nobody had heard of
    engine.followGuide();
    assert.equal(times(s.id)[0], 90 * MIN);
    guide([other(T), airing(T + 95 * MIN)]);
    engine.followGuide();
    guide([airing(T), airing(T + 95 * MIN)]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [0, H]);
    engine.followGuide();
    assert.equal(times(s.id)[0], 0, 'and stays');
    // another episode at the old time is not it
    const e = (start, ep) => airing(start, { data: { ep, sub: null } });
    guide([e(T, 'S1E5')]);
    engine.followGuide();
    guide([other(T), e(T + H, 'S1E5')]);
    engine.followGuide();
    guide([e(T, 'S1E4'), e(T + H, 'S1E5')]);
    engine.followGuide();
    assert.equal(times(s.id)[0], H);
});

test('it does not go back to a time that has begun while it is still to come', async () => {
    guide([airing(T)]);
    const s = await book();
    guide([other(T), airing(T + 2 * H)]);
    engine.followGuide();
    guide([airing(T), airing(T + 2 * H)]);
    engine.followGuide({ now: T + 20 * MIN });
    assert.equal(times(s.id)[0], 2 * H);
});

test('asked for again at its old time, it is the same booking', async () => {
    guide([airing(T), other(T + H)]);
    const s = await book();
    guide([other(T - H, T + 45 * MIN), airing(T + 45 * MIN)]);
    engine.followGuide();
    const count = () => sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM scheduled_recordings').get().n;
    await book();
    const again = await book();
    assert.deepEqual([again.id, again.program_start, count()], [s.id, T + 45 * MIN, 1]);
    // a move to this channel sent twice changes nothing either
    const move = { sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', programStart: T, programEnd: T + H };
    assert.equal(engine.moveScheduled(s.id, move).row.program_start, T + 45 * MIN);
    // another programme, and one at a time it never had, are bookings of their own
    assert.notEqual((await book({ title: 'Something Else' })).id, s.id);
    assert.notEqual((await book({ programStart: T + 3 * H, programEnd: T + 4 * H })).id, s.id);
    assert.equal(count(), 3);
});

test('another episode at its old time can be booked too', async () => {
    const e = (start, ep) => airing(start, { data: { ep, sub: null } });
    guide([e(T, 'S1E5')]);
    const s = await book();
    guide([e(T, 'S1E4'), e(T + H, 'S1E5')]);
    engine.followGuide();
    assert.equal(times(s.id)[0], H);
    assert.notEqual((await book()).id, s.id);
});

test('a move that cannot be written whole is not written at all, and is made at the next update', async () => {
    guide([airing(T)]);
    const s = await book(), loser = schedule2(T), d = sqlite.getDb();
    scheduled.setStatus(loser.id, 'waiting', { error: 'Clashes with x', clash_winner: s.id });
    guide([other(T), airing(T + H)]);
    d.exec("CREATE TEMP TRIGGER no_note BEFORE UPDATE ON schedule_airing BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    try { engine.followGuide(); } finally { d.exec('DROP TRIGGER no_note'); }
    assert.deepEqual([times(s.id)[0], scheduled.getById(loser.id).clash_winner], [0, s.id]);
    engine.followGuide();
    assert.deepEqual([times(s.id)[0], scheduled.getById(loser.id).clash_winner], [H, null]);
    guide([airing(T), other(T + H)]);
    engine.followGuide();
    assert.equal(times(s.id)[0], 0, 'and back');
});
