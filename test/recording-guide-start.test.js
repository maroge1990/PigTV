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

let gen = 0, latest = [];
/** A guide update. */
function guide(rows) {
    const d = sqlite.getDb();
    latest = rows;
    rows = [...rows, other(T - 11 * H)]; // what takes a programme's place is known from elsewhere in the guide
    d.prepare('DELETE FROM epg_programs').run();
    d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, ?)').run(A.id, ++gen);
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, description, data, gen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.channel || 'fox.au', A.id, r.start, r.end, r.title, r.description || null, r.data ? JSON.stringify(r.data) : null, gen);
}
/** That update and the next one, two hours later, which says the same. */
function follow() {
    const first = engine.followGuide({ now: Date.now() - 2 * H });
    guide(latest);
    return [...first, ...engine.followGuide()];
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
        const change = follow().pop();
        assert.deepEqual([change.id, change.start], [s.id, T + by]);
        assert.deepEqual(times(s.id), [by, by + H]);
        assert.deepEqual(follow(), [], 'once');
        guide([airing(T), other(T + H, T + 4 * H), other(T - 4 * H, T)]);
        follow();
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
        follow();
        for (let i = 0; i < 100 && scheduled.getById(s.id).status !== 'recording'; i++) { await engine.tick(); await sleep(30); }
        assert.equal(scheduled.getById(s.id).status, 'recording');
        // begun: it never takes a later airing
        guide([other(T - 2 * H), airing(T + H)]);
        follow();
        assert.equal(times(s.id)[0], -2 * H);
        await engine.stopAllActive(3000);
    } finally { Date.now = real; }
});

test('it keeps at least the length it was booked for, and more when the guide gives more', async () => {
    guide([airing(T)]);
    const s = await book();
    guide([other(T), airing(T + H, { end: T + 1.5 * H })]);
    follow();
    assert.deepEqual(times(s.id), [H, 2 * H]);
    guide([other(T, T + 2 * H), airing(T + 2 * H, { end: T + 4 * H })]);
    follow();
    assert.deepEqual(times(s.id), [2 * H, 4 * H]);
});

/** Booked with `before` in the guide; `after` is the next one. -> where the booking is then, from its time. */
async function after1(before, after, extra) {
    guide(before);
    const s = await book(extra);
    guide(after);
    follow();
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

test('the episode says which one it is', async () => {
    const e = (start, ep) => airing(start, { data: { ep, sub: null } });
    assert.equal(await after1([e(T, 'S1E5')], [other(T), e(T + H, 'S1E6'), e(T + 2 * H, 'S1E5')]), 2 * H);
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    assert.equal(await after1([e(T, 'S1E5')], [other(T), e(T + H, 'S1E6')]), 0, 'another episode is not it');
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    assert.equal(await after1([e(T, 'S1E5')], [e(T, 'S1E4'), e(T + H, 'S1E5')]), H, 'another episode has its slot');
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    const d = (start, description) => airing(start, { description });
    assert.equal(await after1([d(T, 'Day 2')], [other(T), d(T + H, 'Day 1'), d(T + 90 * MIN, 'Day 2')]), 0, 'a description does not: guides reword it');
});

test('one of a whole evening of half hours stays, whatever moves', async () => {
    const row = (by) => [-2, -1, 0, 1, 2].map(k => airing(T + k * 30 * MIN + by, { end: T + (k + 1) * 30 * MIN + by }));
    assert.equal(await after1(row(0), row(5 * MIN), { programEnd: T + 30 * MIN }), 0);
});

test("a rule's booking is left to its rule, one being cancelled stays, and neither does it move onto another booking", async () => {
    guide([airing(T), other(T + H)]);
    const s = await book();
    const d = sqlite.getDb();
    const moved = [other(T), airing(T + H)];
    d.prepare('UPDATE scheduled_recordings SET rule_id = 99 WHERE id = ?').run(s.id);
    guide(moved);
    follow();
    assert.equal(times(s.id)[0], 0);
    d.prepare('UPDATE scheduled_recordings SET rule_id = NULL, cancelling = 1 WHERE id = ?').run(s.id);
    follow();
    assert.equal(times(s.id)[0], 0);
    d.prepare('UPDATE scheduled_recordings SET cancelling = NULL WHERE id = ?').run(s.id);
    const there = await book({ programStart: T + H, programEnd: T + 2 * H });
    follow();
    assert.deepEqual([times(s.id)[0], times(there.id)[0]], [0, H]);
    scheduled.setStatus(there.id, 'cancelled');
    follow();
    assert.equal(times(s.id)[0], H);
});

test('one that was waiting waits no more, a start under way gives up, and one made before this build is noted at the next update', async () => {
    guide([airing(T)]);
    const s = await book();
    const d = sqlite.getDb();
    d.prepare('DELETE FROM schedule_airing').run();
    guide([airing(T), other(T + H)]);
    follow();
    scheduled.setStatus(s.id, 'waiting', { error: 'Waiting: x', clash_winner: 7 });
    const getting = scheduled.getById(s.id);
    guide([other(T), airing(T + H)]);
    follow();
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
    follow();
    assert.equal(times(s.id)[0], 30 * MIN);
    assert.equal(scheduled.getById(loser.id).clash_winner, null);
});

test('one moved by hand to another airing follows that one', async () => {
    guide([airing(T), airing(T + 3 * H)]);
    const s = await book();
    engine.moveScheduled(s.id, { sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', programStart: T + 3 * H, programEnd: T + 4 * H });
    guide([airing(T + 3 * H), other(T + H)]);
    follow();
    guide([other(T + 3 * H), airing(T + 4 * H)]);
    follow();
    assert.deepEqual(times(s.id), [4 * H, 5 * H]);
});

test('a repeat that was listed and only shifts is no move, whatever the bad update has at its own time', async () => {
    const clean = () => sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    const repeat = (by) => airing(T + 90 * MIN + by);
    assert.equal(await after1([airing(T), repeat(0)], [other(T), repeat(5 * MIN)]), 0);
    clean();
    assert.equal(await after1([airing(T), airing(T + 6 * H + 5 * MIN)], [other(T), airing(T + 5.9 * H)]), 0, 'nor one from just out of reach');
    clean();
    assert.equal(await after1([airing(T), repeat(0)], [other(T - H, T + 45 * MIN), airing(T + 45 * MIN), repeat(5 * MIN)]), 0, 'nor when both seem to have moved');
    clean();
    assert.equal(await after1([airing(T), airing(T + 40 * MIN)], [other(T - H, T + 10 * MIN), airing(T + 10 * MIN)]), 0, 'nor one that comes close to its time');
});

test('it goes back once the guide has it at its old time again, though it is still listed where it went', async () => {
    guide([airing(T), other(T + H)]);
    const s = await book();
    guide([other(T), airing(T + 90 * MIN)]); // a repeat nobody had heard of
    follow();
    assert.equal(times(s.id)[0], 90 * MIN);
    guide([other(T), airing(T + 95 * MIN)]);
    follow();
    guide([airing(T), airing(T + 95 * MIN)]);
    follow();
    assert.deepEqual(times(s.id), [0, H]);
    follow();
    assert.equal(times(s.id)[0], 0, 'and stays');
    // another episode at the old time is not it
    const e = (start, ep) => airing(start, { data: { ep, sub: null } });
    guide([e(T, 'S1E5')]);
    follow();
    guide([other(T), e(T + H, 'S1E5')]);
    follow();
    guide([e(T, 'S1E4'), e(T + H, 'S1E5')]);
    follow();
    assert.equal(times(s.id)[0], H);
});

test('it does not go back to a time that has begun while it is still to come', async () => {
    guide([airing(T)]);
    const s = await book();
    guide([other(T), airing(T + 2 * H)]);
    follow();
    guide([airing(T), airing(T + 2 * H)]);
    engine.followGuide({ now: T + 20 * MIN });
    assert.equal(times(s.id)[0], 2 * H);
});

test('asked for again at its old time, it is the same booking', async () => {
    guide([airing(T), other(T + H)]);
    const s = await book();
    guide([other(T - H, T + 45 * MIN), airing(T + 45 * MIN)]);
    follow();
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

test('another episode at its old time: booked when the ask shows it means that one, else neither is guessed', async () => {
    const e = (start, ep) => airing(start, { data: { ep, sub: null }, description: `About ${ep}` });
    const ask = { description: 'About S1E4' };
    guide([e(T, 'S1E4')]);
    const s = await book(ask);
    guide([e(T, 'S1E3'), e(T + 2 * H, 'S1E4')]);
    follow();
    assert.equal(times(s.id)[0], 2 * H);
    for (const again of [ask, {}, { description: 'Something' }]) {
        await assert.rejects(book(again), (err) => err.status === 409 && err.code === 'programme_moved' && err.scheduleId === s.id);
    }
    const move = { sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', programStart: T, programEnd: T + H };
    assert.equal(engine.moveScheduled(s.id, move).status, 409);
    assert.equal(times(s.id)[0], 2 * H);
    assert.notEqual((await book({ description: 'About S1E3' })).id, s.id);
});

test('one update alone moves nothing, nor two that differ, nor the same one read twice', async () => {
    guide([airing(T)]);
    const s = await book(), at = Date.now() - 12 * H, moved = [other(T), airing(T + H)];
    const update = (rows, now) => { guide(rows); engine.followGuide({ now }); return times(s.id)[0]; };
    assert.equal(update([other(T - 2 * H, T + H), airing(T - 3 * H)], at), 0, 'earlier, once');
    assert.equal(update([airing(T)], at + 2 * H), 0, 'and right again');
    assert.equal(update(moved, at + 4 * H), 0);
    engine.followGuide({ now: at + 6 * H }); // a restart: the guide is the same one
    assert.equal(times(s.id)[0], 0);
    assert.equal(update([other(T), airing(T + 2 * H)], at + 6 * H), 0, 'another time');
    assert.equal(update([other(T)], at + 8 * H), 0, 'nowhere');
    assert.equal(update(moved, at + 9 * H), 0, 'so this is the first again');
    assert.equal(update(moved, at + 9 * H + 10 * MIN), 0, 'synced again by hand');
    assert.equal(update(moved, at + 11 * H), H);
});

test('a move that cannot be written whole is not written at all, and is made at the next update', async () => {
    guide([airing(T)]);
    const s = await book(), loser = schedule2(T), d = sqlite.getDb();
    scheduled.setStatus(loser.id, 'waiting', { error: 'Clashes with x', clash_winner: s.id });
    guide([other(T), airing(T + H)]);
    engine.followGuide({ now: Date.now() - 2 * H });
    guide(latest);
    d.exec("CREATE TEMP TRIGGER no_note BEFORE UPDATE ON schedule_airing BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    try { engine.followGuide(); } finally { d.exec('DROP TRIGGER no_note'); }
    assert.deepEqual([times(s.id)[0], scheduled.getById(loser.id).clash_winner], [0, s.id]);
    follow();
    assert.deepEqual([times(s.id)[0], scheduled.getById(loser.id).clash_winner], [H, null]);
    guide([airing(T), other(T + H)]);
    follow();
    assert.equal(times(s.id)[0], 0, 'and back');
});

test('a programme the guide only renamed is not taken for one that moved to its repeat', async () => {
    const clean = () => sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    const repeat = airing(T + 4 * H);
    for (const name of [`${SHOW} Live`, `Live Cricket: ${SHOW}`, `${SHOW} - Day 1`, 'Cricket: AUS v SA', 'South Africa Tour']) {
        assert.equal(await after1([airing(T)], [other(T, T + H, name), repeat]), 0, name);
        clean();
        assert.equal(await after1([airing(T)], [other(T - H, T + 10 * MIN), other(T + 10 * MIN, T + H, name), repeat]), 0, `${name}, and a little later`);
        clean();
    }
    // listed elsewhere before, so known, but with a word of its name; and the other guide's name for it
    assert.equal(await after1([airing(T), other(T + 8 * H, T + 9 * H, 'Africa Today')], [other(T, T + H, 'Africa Today'), repeat]), 0);
    clean();
    assert.equal(await after1([airing(T), other(T, T + H, 'Test Match Special'), other(T + 8 * H, T + 9 * H, 'Test Match Special')], [other(T, T + H, 'Test Match Special'), repeat]), 0);
    clean();
    assert.equal(await after1([airing(T)], [other(T), repeat]), 4 * H, 'something else took its place');
});

test("a game's booking moves only when the game has", async () => {
    const dashboard = load('services/sportsDashboard.mts'), real = dashboard.store().catalog, games = [];
    const store = dashboard.store();
    store.catalog = () => games;
    try {
        const start = async (at) => {
            sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
            games.length = 0;
            if (at !== null) games.push({ id: 'espn:cricket:1', start: at });
            return after1([airing(T)], [other(T), airing(T + 2 * H)], { gameId: 'espn:cricket:1' });
        };
        assert.equal(await start(T + 10 * MIN), 0, 'it has not');
        assert.equal(await start(null), 0, 'not known');
        assert.equal(await start(T + 5 * H), 0, 'to another time than the guide says');
        assert.equal(await start(T + 2 * H + 10 * MIN), 2 * H);
    } finally { store.catalog = real; }
});
