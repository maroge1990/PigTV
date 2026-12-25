const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #625: a race (or a game its listing does not name) booked from the guide, which sends no `gameId`, was recorded to its listed end
// only. It is now linked to the one official game its exact channel and slot is a listing of; anything less sure stays unlinked.
// The real route, event list, fixtures and guide in a sandboxed database.
const sandbox = serverSandbox('game-link');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const sportsEvents = load('services/sportsEvents.mts');
sportsEvents._buildInline(true);
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
const official = load('services/officialGames.mts');
const dashboard = load('services/sportsDashboard.mts');
const guideEnd = load('services/recordingGuideEnd.mts');
const prefs = load('services/sportPagePrefs.mts');
const { scheduled, initSchema } = load('db/recordingsDb.mts');

const MIN = 60000, H = 60 * MIN, NOW = Date.now();
const T = Math.ceil(NOW / H) * H + 24 * H; // tomorrow, on the hour
const realLog = console.log, realWarn = console.warn;
let source, server, base, token;

before(async () => {
    console.log = () => {}; console.warn = () => {};
    initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    const item = sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, 'http://provider.invalid/1.ts')`);
    for (const [n, name] of [[1, 'Fox Sports 506'], [2, 'Sky Sports F1']]) item.run(`${source.id}:pos_${n}`, source.id, `pos_${n}`, name, n, `s${n}`, `guide${n}`);
    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(user);
    prefs.setFollows(user.id, { sports: [{ sport: 'Motorsport', leagues: ['F1'], teams: [] }, { sport: 'Combat', leagues: ['UFC'], teams: [] }, { sport: 'Australian football', leagues: ['AFL'], teams: [] }] });
    dashboard.store();
    const app = express();
    app.use(express.json());
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
    console.log = realLog; console.warn = realWarn;
    server?.closeAllConnections?.();
    server?.close();
    try { sportsEvents.shutdown(); } catch { /* never started */ }
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
beforeEach(() => {
    const d = sqlite.getDb();
    for (const t of ['scheduled_recordings', 'sports_dashboard_catalog', 'sports_score_history', 'sport_games']) { try { d.prepare(`DELETE FROM ${t}`).run(); } catch { /* not made */ } }
});

let gen = 0, stamp = NOW - 60 * MIN;
/** A guide update: [title, start, end, channel number, categories]. */
function guide(...rows) {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM epg_programs').run();
    d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, ?)').run(source.id, ++gen);
    for (const [title, start, end, channel = 1] of rows) d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data, gen) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)')
        .run(`guide${channel}`, source.id, start, end, title, '["Sport"]', gen);
    sportsEvents.reset();
}
const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
/** The collector has read a game (again, moved or with a new state). */
const reads = (g, state = 'scheduled', at = stamp += 1000) => dashboard.store().ingestBatch([{ observedAt: at, asked: dashboard.store().nextRead(), game: { end: null, session: null, circuit: null, format: null, competitors: [],
    ...g, snapshot: { state, progress: {}, scores: null, situation: null } } }]);
const race = (start, extra = {}) => ({ id: 'espn:racing/f1:1', league: 'F1', start, title: 'Las Vegas Grand Prix', session: 'Race', ...extra });
const match = (n, start, a, b) => ({ id: `espn:australian-football/afl:${n}`, league: 'AFL', start, title: `${a} v ${b}`, competitors: [side(a), side(b)] });
const RACE = 'F1: Las Vegas Grand Prix - Race';

/** Booked as the guide books: no `gameId`. */
async function book(title, start, end, extra = {}) {
    const { channel = 1, ...rest } = extra;
    const res = await fetch(`${base}/api/recordings/schedule`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sourceId: source.id, channelItemId: `pos_${channel}`, stableId: `s${channel}`, channelName: 'One', title, programStart: start, programEnd: end, ...rest }) });
    return { ...(await res.json()), status: res.status };
}
const linkOf = (s) => scheduled.getById(s.id).sport_game_id;

test('a race booked from the guide is linked to its race, and recorded until that ends', async () => {
    const end = T + 2 * H;
    reads(race(T + 5 * MIN));
    guide([RACE, T, end], ['The Project', end, end + H]);
    const s = await book(RACE, T, end);
    assert.deepEqual([s.status, s.gameId, s.endsWith], [201, 'espn:racing/f1:1', 'event']);
    assert.equal(s.post_buffer_min, (await db.settings.get()).defaultPostBufferMin, 'Finish late stays the usual of a guide booking');
    // still racing at its listed end: it goes on
    const floor = guideEnd.stopOf(scheduled.getById(s.id));
    reads(race(T + 5 * MIN), 'live', floor);
    sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?").run(s.id);
    engine.followEvent(s.id, floor);
    assert.ok(guideEnd.stopOf(scheduled.getById(s.id)) > floor);
    // the race's card finds it: one booking
    assert.equal((await book(RACE, T, end, { gameId: 'espn:racing/f1:1' })).id, s.id);
});

test('a game whose listing names no teams is linked when only it begins in that slot', async () => {
    reads(match(1, T + 20 * MIN, 'Geelong', 'Hawthorn'));
    guide(['AFL: Grand Final', T, T + 3 * H]);
    assert.equal(linkOf(await book('AFL: Grand Final', T, T + 3 * H)), 'espn:australian-football/afl:1');
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    reads(match(2, T + 2 * H, 'Carlton', 'Sydney'));
    sportsEvents.reset();
    const two = await book('AFL: Grand Final', T, T + 3 * H);
    assert.deepEqual([two.status, two.gameId, two.endsWith], [201, null, 'guide'], 'two games in the slot');
});

test('a listing of two sessions is not linked to the one its title is read as', async () => {
    const title = 'F1: Las Vegas Grand Prix - Sprint and Qualifying';
    reads(race(T + 5 * MIN, { id: 'espn:racing/f1:2', session: 'Qualifying' }));
    guide([title, T, T + 5 * H]);
    assert.equal(linkOf(await book(title, T, T + 5 * H)), 'espn:racing/f1:2', 'only one known');
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    reads(race(T + 3.5 * H, { id: 'espn:racing/f1:3', session: 'Sprint' }));
    sportsEvents.reset();
    assert.equal(linkOf(await book(title, T, T + 5 * H)), null);
});

test('a replay, the programmes around it, another channel\'s slot and another time are not linked', async () => {
    reads(race(T + 5 * MIN));
    const day = [['F1: Las Vegas Grand Prix - Pre-Race Show', T - H, T], [RACE, T, T + 2 * H], ['F1: Las Vegas Grand Prix - Post-Race', T + 2 * H, T + 3 * H],
        [`Replay: ${RACE}`, T, T + 2 * H, 2], [RACE, T + 8 * H, T + 10 * H, 2]];
    guide(...day);
    for (const [title, start, end, channel = 1] of day) {
        const s = await book(title, start, end, { channel });
        assert.deepEqual([s.status, linkOf(s)], [201, title === RACE && start === T ? 'espn:racing/f1:1' : null], `${title} on ${channel}`);
        scheduled.setStatus(s.id, 'cancelled');
    }
    // a slot the guide does not have, or has under another name
    assert.equal(linkOf(await book(RACE, T + MIN, T + 2 * H)), null);
    assert.equal(linkOf(await book('Something Else', T, T + 2 * H)), null);
});

test('a part of the coverage, with the game going on in the next listing, is not linked; that next one neither', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + H], ['News', T + H, T + H + 5 * MIN], [RACE, T + H + 5 * MIN, T + 3 * H]);
    assert.equal(linkOf(await book(RACE, T, T + H)), null);
    assert.equal(linkOf(await book(RACE, T + H + 5 * MIN, T + 3 * H)), null);
});

test('a fight night is not linked: its undercard, booked alone, would record on through all of it', async () => {
    reads({ id: 'espn:mma/ufc:1', league: 'UFC', start: T + 5 * MIN, end: T + 8 * H, title: 'UFC 334: Smith vs. Jones' });
    guide(['UFC 334: Smith vs. Jones', T, T + 3 * H]);
    assert.equal(linkOf(await book('UFC 334: Smith vs. Jones', T, T + 3 * H)), null);
});

test('a second booking of the game is made as asked, and leaves the first one its game', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H], [RACE, T, T + 2 * H, 2]);
    const one = await book(RACE, T, T + 2 * H), two = await book(RACE, T, T + 2 * H, { channel: 2 });
    assert.notEqual(one.id, two.id);
    assert.deepEqual([linkOf(one), two.status, two.alreadyScheduled, linkOf(two)], ['espn:racing/f1:1', 201, undefined, null]);
});

test('called off, over, or a time not settled: not linked', async () => {
    guide([RACE, T, T + 2 * H]);
    for (const state of ['postponed', 'cancelled', 'finished']) {
        reads(race(T + 5 * MIN), state);
        const s = await book(RACE, T, T + 2 * H);
        assert.deepEqual([s.status, linkOf(s)], [201, null], state);
        scheduled.setStatus(s.id, 'cancelled');
    }
});

test('the booking is made whatever becomes of the link: slow, failing, or changed meanwhile', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H]);
    const { linkFromGuide } = load('services/recordingGameLink.mts');
    const kept = sportsEvents.stubs.eventsFor;
    try {
        sportsEvents.stubs.eventsFor = async () => { throw new Error('no event list'); };
        const s = await book(RACE, T, T + 2 * H);
        assert.deepEqual([s.status, linkOf(s)], [201, null]);
        let go; const held = new Promise(r => { go = r; });
        sportsEvents.stubs.eventsFor = async (...a) => { await held; return kept(...a); };
        assert.equal(await linkFromGuide(s.id, { waitMs: 10 }), null, 'not waited for');
        scheduled.setStatus(s.id, 'cancelled');
        go();
        await new Promise(r => setTimeout(r, 1000));
        assert.deepEqual([linkOf(s), scheduled.getById(s.id).status], [null, 'cancelled'], 'cancelled meanwhile');
    } finally { sportsEvents.stubs.eventsFor = kept; }
});

test('a linked race that is moved is followed, and only to the listing it is in', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H]);
    const s = await book(RACE, T, T + 2 * H);
    guide(['Rain', T, T + 2 * H], [RACE, T + 3 * H, T + 5 * H]);
    engine.followGuide();
    assert.equal(scheduled.getById(s.id).program_start, T, 'the guide alone says nothing');
    reads(race(T + 3 * H + 5 * MIN));
    engine.followGuide();
    assert.equal(scheduled.getById(s.id).program_start, T + 3 * H);
});
