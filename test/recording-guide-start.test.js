const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// D-97: a recording booked by hand follows its programme when the guide moves its start, where that cannot lose the time it was made for. The real engine in a sandboxed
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

let gen = 0;
/** A guide update. */
function guide(rows) {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM epg_programs').run();
    d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, ?)').run(A.id, ++gen);
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, description, data, gen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const r of rows) ins.run(r.channel || 'fox.au', A.id, r.start, r.end, r.title, r.description || null, r.data ? JSON.stringify(r.data) : null, gen);
}
/** The score store's games, as ESPN has them now: the one GAME, beginning ten minutes into its slot. */
const GAME = 'espn:cricket:1', games = [];
const plays = (slot) => { games.length = 0; if (slot !== null) games.push({ id: GAME, league: 'Cricket', start: slot + 10 * MIN, competitors: [{ name: 'Australia' }, { name: 'South Africa' }] }); };
before(() => {
    const store = load('services/sportsDashboard.mts').store();
    store.catalog = () => games;
    store.game = (id) => games.find(g => g.id === id) || null;
});

const SHOW = 'Australia v South Africa';
const airing = (start, extra = {}) => ({ title: SHOW, start, end: start + H, ...extra });
const other = (start, end = start + H, title = 'Something Else') => ({ title, start, end });
/** Booked by hand, as the app books: what the guide lists then is what it is booked from. */
const book = (extra = {}) => engine.scheduleFromProgram({ sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', title: SHOW, description: null,
    programStart: T, programEnd: T + H, preBufferMin: 0, postBufferMin: 0, createdBy: 1, ...extra });
const bookGame = (extra = {}) => { plays(T); return book({ gameId: GAME, ...extra }); };
const bookOther = (start, lasts = H) => scheduled.create({ title: 'Other', description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 's502', channel_name: 'Two', channel_logo: null,
    program_start: start, program_end: start + lasts, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now() });
const times = (id) => { const s = scheduled.getById(id); return [s.program_start - T, s.program_end - T]; };
const clean = () => sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
afterEach(() => { clean(); games.length = 0; });

for (const [what, by] of [['later', 90 * MIN], ['earlier', -90 * MIN]]) {
    test(`a game booked by hand is recorded ${what} when it is moved, and back again`, async () => {
        guide([airing(T), other(T + H)]);
        const s = await bookGame();
        guide([other(T - H, T + H), airing(T + by)]);
        engine.followGuide();
        assert.deepEqual(times(s.id), [0, H], 'the guide alone says nothing');
        plays(T + by);
        const change = engine.followGuide().pop();
        assert.deepEqual([change.id, change.start], [s.id, T + by]);
        assert.deepEqual(times(s.id), [by, by + H]);
        assert.deepEqual(engine.followGuide(), [], 'once');
        plays(T);
        guide([airing(T), airing(T + by)]);
        engine.followGuide();
        assert.deepEqual(times(s.id), [0, H]);
    });
}

test('a game stays unless its own start left the old time and is in the new airing', async () => {
    const moved = async (start, rows) => { clean(); guide([airing(T)]); const s = await bookGame(); plays(start); guide(rows); engine.followGuide(); return times(s.id)[0]; };
    const rows = [other(T), airing(T + 2 * H)];
    assert.equal(await moved(T, rows), 0, 'it has not moved');
    assert.equal(await moved(null, rows), 0, 'not known');
    assert.equal(await moved(T + 5 * H, rows), 0, 'to another time than the guide says');
    assert.equal(await moved(T + 2 * H, [airing(T), airing(T + 2 * H)]), 0, 'the guide has it at its time too');
    assert.equal(await moved(T + 2 * H, [other(T), airing(T + 2 * H, { channel: 'other.au' })]), 0, 'on another channel');
    assert.equal(await moved(T + 8 * H, [other(T), airing(T + 8 * H)]), 0, 'too far');
    assert.equal(await moved(T + 2 * H, [other(T), airing(T + 2 * H), airing(T + 4 * H)]), 2 * H, 'a repeat after it is no matter');
});

test('a game too far ahead for the scores list is followed by its fixture, once that has a settled time', async () => {
    const official = load('services/officialGames.mts');
    const fixture = (start, settled = true, state = 'scheduled') => { const d = official.getDb();
        official.tell(official.take(d, [official.factOf({ id: GAME, league: 'Cricket', start: start + 10 * MIN, end: null, title: SHOW, competitors: ['Australia', 'South Africa'].map(name => ({ id: name, name, logo: null, aliases: [name] })),
            session: null, circuit: null, format: null, snapshot: { state } }, official.nextRead(d), settled)], Date.now())); };
    try {
        for (const [settled, state, by] of [[true, 'scheduled', 2 * H], [false, 'scheduled', 0], [true, 'postponed', 0]]) {
            clean();
            official.getDb().prepare('DELETE FROM sport_games').run();
            fixture(T);
            guide([airing(T)]);
            const s = await book({ gameId: GAME }); // the scores list has none
            fixture(T + 2 * H, settled, state);
            guide([other(T), airing(T + 2 * H)]);
            engine.followGuide();
            assert.equal(times(s.id)[0], by, `${settled} ${state}`);
            if (!by) continue;
            plays(T + 2 * H); // the scores list still has the later start when the fixture is back at the first
            fixture(T);
            engine.followGuide();
            assert.equal(times(s.id)[0], 0, 'by the fixture');
            games.length = 0;
        }
    } finally { official.getDb().prepare('DELETE FROM sport_games').run(); }
});

test('a game now in a listing too long to be recorded whole keeps its time', async () => {
    for (const [before, moves] of [[90 * MIN, true], [3 * H, true], [5 * H + 45 * MIN, false]]) {
        clean();
        guide([airing(T, { end: T + 2 * H })]);
        const s = await bookGame({ programEnd: T + 2 * H });
        plays(T - 14 * MIN); // begins 4 minutes before the time it was booked for
        guide([airing(T - before, { end: T + 2 * H })]);
        engine.followGuide();
        engine.followGuide();
        assert.deepEqual(times(s.id), moves ? [-before, 2 * H] : [0, 2 * H]);
    }
});

test('#609: a game that begins late in a long new listing is followed, and a later guide does not cut it off', async () => {
    guide([airing(T, { end: T + 2 * H })]);
    const s = await bookGame({ programEnd: T + 2 * H });
    plays(T + 5 * H); // ten minutes past the booking's own two hours in the listing
    guide([other(T, T + 3 * H), airing(T + 3 * H, { end: T + 7 * H })]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [3 * H, 7 * H]);
    guide([other(T, T + 3 * H), airing(T + 3 * H, { end: T + 4 * H }), other(T + 4 * H, T + 7 * H)]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [3 * H, 7 * H], 'the listing made shorter');
    plays(T);
    guide([airing(T, { end: T + 2 * H })]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [0, 2 * H], 'back, as long as it was made');
});

test('one booked from the guide is a game too, when its title names one', async () => {
    const guideEnd = load('services/recordingGuideEnd.mts');
    const title = 'AFL: Geelong v Hawthorn', at = (start) => ({ id: GAME, league: 'AFL', start: start + 10 * MIN, title: 'Geelong v Hawthorn', end: null, session: null, circuit: null, format: null,
        competitors: ['Geelong', 'Hawthorn'].map(name => ({ id: name, name, logo: null, aliases: [name, `${name} FC`] })) });
    games.push(at(T));
    guide([airing(T, { title })]);
    const s = await book({ title });
    assert.equal(guideEnd.gameFor(scheduled.getById(s.id), games)?.id, GAME);
    games[0] = at(T + 3 * H);
    guide([other(T), airing(T + 3 * H, { title })]);
    engine.followGuide();
    assert.equal(times(s.id)[0], 3 * H);
});

// What the reviews of the wider rules found: none of these may take the recording off the time it was made for.
test('nothing but a game goes to another time, whatever the guide says', async () => {
    const repeat = airing(T + 4 * H), day = [other(T - H, T, 'Before'), airing(T), other(T + H, T + 2 * H, 'After')];
    const cases = [['a repeat', [other(T), repeat]], ['a hole', [repeat]], ['earlier', [other(T), airing(T - 3 * H)]], ['a repeat closer', [other(T - H, T + 10 * MIN), airing(T + 10 * MIN)]],
        ...[`${SHOW} Live`, `Live Cricket: ${SHOW}`, `${SHOW} - Day 1`, 'Cricket: AUS v SA', 'To Be Announced', '新闻'].map(name => [name, [other(T, T + H, name), repeat]]),
        ...[60, -60, 30, -30].map(by => [`the whole guide ${by} min out`, day.map(r => ({ ...r, start: r.start + by * MIN, end: r.end + by * MIN }))])];
    for (const [what, rows] of cases) {
        for (const make of [book, bookGame]) {
            clean();
            guide(day);
            const s = await make();
            for (let n = 0; n < 3; n++) { guide(rows); engine.followGuide(); }
            const [from, to] = times(s.id);
            assert.ok(from === 0 && to >= H, `${what}: records ${from / MIN} to ${to / MIN}`);
        }
    }
});

test('another part of the game, or a delayed showing, does not go to where the game begins', async () => {
    const first = airing(T - 3 * H, { end: T - H });
    plays(T - 3 * H);
    for (const gameId of [GAME, null]) {
        clean();
        guide([first, airing(T, { end: T + 2 * H })]);
        const s = await book({ gameId, programEnd: T + 2 * H });
        guide([first, airing(T + 5 * MIN, { end: T + 2 * H })]);
        engine.followGuide();
        assert.deepEqual(times(s.id), [0, 2 * H]);
    }
});

test('a game whose start moves before the guide does is followed once the guide has it', async () => {
    guide([airing(T)]);
    const s = await bookGame();
    plays(T + 2 * H);
    guide([airing(T)]);
    engine.followGuide();
    assert.equal(times(s.id)[0], 0);
    guide([other(T), airing(T + 2 * H)]);
    engine.followGuide();
    assert.equal(times(s.id)[0], 2 * H);
});

test('a game moved away and then to a little after its first time is recorded at that first time', async () => {
    for (const late of [5, 30, 45]) {
        guide([airing(T)]);
        const s = await bookGame();
        plays(T + 4 * H); guide([other(T), airing(T + 4 * H)]); engine.followGuide();
        assert.equal(times(s.id)[0], 4 * H);
        plays(T + late * MIN - 10 * MIN); guide([other(T - H, T + late * MIN), airing(T + late * MIN)]); engine.followGuide();
        assert.equal(times(s.id)[0], 0, `${late} minutes`);
        engine.followGuide();
        assert.equal(times(s.id)[0], 0, 'and stays');
        clean();
    }
    // moved by less than it lasts: it begins in both times, and the guide no longer has it at the other
    for (const late of [5, 30]) {
        const long = (start) => airing(start, { end: start + 3 * H });
        guide([long(T)]);
        const s = await bookGame({ programEnd: T + 3 * H });
        plays(T - 2 * H); guide([long(T - 2 * H), other(T + H)]); engine.followGuide();
        assert.equal(times(s.id)[0], -2 * H);
        plays(T + late * MIN - 10 * MIN); guide([other(T - 2 * H), other(T - H, T + late * MIN), long(T + late * MIN)]); engine.followGuide();
        assert.equal(times(s.id)[0], 0, `two hours earlier, then ${late} minutes late`);
        clean();
    }
});

test('before an older server is put back, a moved booking still to come is put at the time it was made for', async () => {
    guide([airing(T)]);
    const s = await bookGame(), untouched = bookOther(T + 5 * H);
    plays(T + 2 * H);
    guide([other(T), airing(T + 2 * H)]);
    engine.followGuide();
    assert.equal(times(s.id)[0], 2 * H);
    // one a viewer has moved since, to a listing gone from the guide, stays where they put it
    const byHand = await engine.scheduleFromProgram({ sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', title: 'By hand', description: null, programStart: T + 7 * H, programEnd: T + 8 * H, preBufferMin: 0, postBufferMin: 0, createdBy: 1 });
    sqlite.getDb().prepare('INSERT OR REPLACE INTO schedule_airing (schedule_id, note) VALUES (?, ?)').run(byHand.id, JSON.stringify({ guide: 'fox.au', start: T + 6 * H, episode: { ep: '', sub: '' }, description: null, game: null, made: { start: T + 5 * H, end: T + 6 * H }, places: [] }));
    const { execFileSync } = require('node:child_process');
    const said = execFileSync(process.execPath, [path.join(__dirname, '..', 'server', 'tools', 'unmoveBookings.mts'), sqlite.getDb().name], { encoding: 'utf8' });
    assert.match(said, /\n1 booking\(s\)/);
    assert.deepEqual([times(s.id), times(untouched.id), times(byHand.id)], [[0, H], [5 * H, 6 * H], [7 * H, 8 * H]]);
});

test('#609: one a viewer has put on another channel at its new time stays there when an older server is put back', async () => {
    const d = sqlite.getDb();
    d.prepare(`INSERT OR IGNORE INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, tvg_id, stream_url)
               VALUES (?, ?, 'pos_3', 'live', 'Kayo 3', 'Sport', 0, 3, 's503', 'kayo.au', 'http://strong.invalid/live/u/p/503.ts')`).run(`${A.id}:pos_3`, A.id);
    const s = await movedGame(2 * H); // its listing on the other channel has gone from the guide
    assert.ok(engine.moveScheduled(s.id, { sourceId: A.id, channelItemId: 'pos_3', channelName: 'Kayo 3', programStart: T + 2 * H, programEnd: T + 3 * H }).row);
    const { execFileSync } = require('node:child_process');
    const said = execFileSync(process.execPath, [path.join(__dirname, '..', 'server', 'tools', 'unmoveBookings.mts'), d.name], { encoding: 'utf8' });
    assert.match(said, /^0 booking\(s\)/);
    assert.deepEqual(times(s.id), [2 * H, 3 * H]);
});

test('#609: one a viewer has put on another copy with the same guide goes on following its game, away and back', async () => {
    const d = sqlite.getDb();
    d.prepare(`INSERT OR IGNORE INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, tvg_id, stream_url)
               VALUES (?, ?, 'pos_4', 'live', 'Fox Cricket 501 FHD', 'Sport', 0, 4, 's504', 'fox.au', 'http://strong.invalid/live/u/p/504.ts')`).run(`${A.id}:pos_4`, A.id);
    const put = (s, by) => assert.ok(engine.moveScheduled(s.id, { sourceId: A.id, channelItemId: 'pos_4', channelName: 'Fox Cricket 501 FHD', programStart: T + by, programEnd: T + by + H }).row);
    for (const listed of [true, false]) { // whether the guide has its programme at its time when the viewer does that
        clean();
        guide([airing(T)]);
        const one = await bookGame();
        if (!listed) guide([other(T)]);
        put(one, 0);
        plays(T + 2 * H); guide([other(T), airing(T + 2 * H)]); engine.followGuide();
        assert.equal(times(one.id)[0], 2 * H, `moved later (${listed})`);

        clean();
        const two = await movedGame(2 * H);
        if (!listed) guide([other(T + 2 * H)]);
        put(two, 2 * H);
        plays(T); guide([other(T + 2 * H)]); engine.followGuide();
        assert.deepEqual(times(two.id), [0, H], `back to its first time, before the guide has it there (${listed})`);

        clean();
        const three = await movedGame(2 * H);
        if (!listed) guide([other(T + 2 * H)]);
        put(three, 2 * H);
        const { execFileSync } = require('node:child_process');
        const said = execFileSync(process.execPath, [path.join(__dirname, '..', 'server', 'tools', 'unmoveBookings.mts'), d.name], { encoding: 'utf8' });
        assert.match(said, /\n1 booking\(s\)/, 'the guide moved it, not the viewer');
        assert.deepEqual(times(three.id), [0, H]);
    }
});

test('it is recorded at its new time', async () => {
    guide([airing(T), other(T + H)]);
    const s = await bookGame();
    const real = Date.now, began = real();
    try {
        Date.now = () => T - 2 * H + (real() - began);
        plays(T - 2 * H);
        guide([airing(T - 2 * H), other(T - H, T + H)]);
        engine.followGuide();
        for (let i = 0; i < 100 && scheduled.getById(s.id).status !== 'recording'; i++) { await engine.tick(); await sleep(30); }
        assert.equal(scheduled.getById(s.id).status, 'recording');
        plays(T + H); // begun: it never takes a later airing
        guide([other(T - 2 * H), airing(T + H)]);
        engine.followGuide();
        assert.equal(times(s.id)[0], -2 * H);
        await engine.stopAllActive(3000);
    } finally { Date.now = real; }
});

/** A game's booking that has moved by `by`. */
async function movedGame(by, { rows = [other(T), airing(T + by)], extra = {}, first = [airing(T)] } = {}) {
    guide(first);
    const s = await bookGame(extra);
    plays(T + by);
    guide(rows);
    engine.followGuide();
    return s;
}

test('it does not go back to a time that has begun while it is still to come', async () => {
    const s = await movedGame(2 * H);
    guide([airing(T), airing(T + 2 * H)]);
    engine.followGuide({ now: T + 20 * MIN });
    assert.equal(times(s.id)[0], 2 * H);
});

test("a rule's booking is left to its rule, one being cancelled stays, and neither does it move onto another booking", async () => {
    guide([airing(T), other(T + H)]);
    const s = await bookGame(), d = sqlite.getDb();
    plays(T + H);
    guide([other(T), airing(T + H)]);
    const stays = (what) => { engine.followGuide(); assert.equal(times(s.id)[0], 0, what); };
    d.prepare('UPDATE scheduled_recordings SET rule_id = 99 WHERE id = ?').run(s.id);
    stays('a rule has it');
    d.prepare('UPDATE scheduled_recordings SET rule_id = NULL, cancelling = 1 WHERE id = ?').run(s.id);
    stays('being cancelled');
    d.prepare('UPDATE scheduled_recordings SET cancelling = NULL WHERE id = ?').run(s.id);
    const there = await book({ programStart: T + H, programEnd: T + 2 * H });
    d.prepare('INSERT INTO schedule_joined (schedule_id) VALUES (?)').run(there.id);
    stays('another has it');
    assert.equal(scheduled.joins().size, 0, 'a rule\'s that joined it on air gives way no more: it is the only one with the game');
    scheduled.setStatus(there.id, 'cancelled');
    engine.followGuide();
    assert.equal(times(s.id)[0], H);
});

test('one that was waiting waits no more, what had lost to it is free, and a start under way gives up', async () => {
    guide([airing(T)]);
    const s = await bookGame(), loser = bookOther(T), d = sqlite.getDb();
    scheduled.setStatus(s.id, 'waiting', { error: 'Waiting: x', clash_winner: 7 });
    scheduled.setStatus(loser.id, 'waiting', { error: 'Clashes with x', clash_winner: s.id });
    const getting = scheduled.getById(s.id);
    plays(T + H);
    guide([other(T), airing(T + H)]);
    engine.followGuide();
    const now = scheduled.getById(s.id);
    assert.deepEqual([now.status, now.error, now.clash_winner, now.program_start], ['scheduled', null, null, T + H]);
    assert.equal(scheduled.getById(loser.id).clash_winner, null);
    assert.equal(engine._startStillWanted(getting), false);
    clean();
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM schedule_airing').get().n, 0, 'its note goes with it');
});

test('asked for again at its old time, it is the same booking', async () => {
    const s = await movedGame(90 * MIN);
    const count = () => sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM scheduled_recordings').get().n;
    await book();
    const again = await book();
    assert.deepEqual([again.id, again.program_start, count()], [s.id, T + 90 * MIN, 1]);
    // a move to this channel sent twice changes nothing either
    const move = { sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', programStart: T, programEnd: T + H };
    assert.equal(engine.moveScheduled(s.id, move).row.program_start, T + 90 * MIN);
    // another programme, and one at a time it never had, are bookings of their own
    assert.notEqual((await book({ title: 'Something Else' })).id, s.id);
    assert.notEqual((await book({ programStart: T + 3 * H, programEnd: T + 4 * H })).id, s.id);
    assert.equal(count(), 3);
});

test('another episode at its old time: booked when the ask shows it means that one, else neither is guessed', async () => {
    const e = (start, ep) => airing(start, { data: { ep, sub: null }, description: `About ${ep}` });
    const ask = { description: 'About S1E4' };
    const s = await movedGame(2 * H, { first: [e(T, 'S1E4')], rows: [e(T, 'S1E3'), e(T + 2 * H, 'S1E4')], extra: ask });
    assert.equal(times(s.id)[0], 2 * H);
    for (const again of [ask, {}, { description: 'Something' }]) {
        await assert.rejects(book(again), (err) => err.status === 409 && err.code === 'programme_moved' && err.scheduleId === s.id);
    }
    const move = { sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', programStart: T, programEnd: T + H };
    assert.equal(engine.moveScheduled(s.id, move).status, 409);
    assert.equal(times(s.id)[0], 2 * H);
    assert.notEqual((await book({ description: 'About S1E3' })).id, s.id);
});

test('a move that cannot be written whole is not written at all, and is made at the next update', async () => {
    guide([airing(T)]);
    const s = await bookGame(), loser = bookOther(T), d = sqlite.getDb();
    scheduled.setStatus(loser.id, 'waiting', { error: 'Clashes with x', clash_winner: s.id });
    plays(T + H);
    guide([other(T), airing(T + H)]);
    d.exec("CREATE TEMP TRIGGER no_note BEFORE UPDATE ON schedule_airing BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    try { engine.followGuide(); } finally { d.exec('DROP TRIGGER no_note'); }
    assert.deepEqual([times(s.id)[0], scheduled.getById(loser.id).clash_winner], [0, s.id]);
    engine.followGuide();
    assert.deepEqual([times(s.id)[0], scheduled.getById(loser.id).clash_winner], [H, null]);
});

test('one moved by hand to another airing goes by that one', async () => {
    guide([airing(T), airing(T + 3 * H)]);
    const s = await bookGame({ gameId: null });
    plays(T + 3 * H);
    engine.moveScheduled(s.id, { sourceId: A.id, channelItemId: 'pos_1', channelName: 'Fox Cricket 501', programStart: T + 3 * H, programEnd: T + 4 * H });
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run(GAME, s.id);
    engine.followGuide();
    plays(T + 5 * H);
    guide([airing(T), airing(T + 5 * H)]);
    engine.followGuide();
    assert.deepEqual(times(s.id), [5 * H, 6 * H]);
});
