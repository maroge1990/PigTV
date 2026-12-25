const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #625: a race (or a game its listing does not name) booked from the guide, which sends no `gameId`, was recorded to its listed end
// only. Its end now follows the one official game its exact channel and slot is a listing of; anything less sure stays as booked. That game is a
// guess: it is never the game's booking (rules, the card's Record), and nothing but the end goes by it.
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
const T = Math.ceil((NOW + 24 * H - 5 * H) / (24 * H)) * 24 * H + 5 * H; // the first 05:00 UTC a day or more from now: at night in Australia an AFL listing with no teams is taken for a repeat (LIVE_HOURS)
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
/** A guide update: [title, start, end, channel number, more]. */
function guide(...rows) {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM epg_programs').run();
    d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, ?)').run(source.id, ++gen);
    for (const [title, start, end, channel = 1, { categories = ['Sport'], flags = 0, sub } = {}] of rows) d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data, gen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(`guide${channel}`, source.id, start, end, title, JSON.stringify(categories), flags, sub ? JSON.stringify({ sub }) : null, gen);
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
/** The game its end follows; a booking of the game itself has it in its row. */
const linkOf = (s) => { const row = scheduled.getById(s.id); return row.sport_game_id ?? scheduled.endGameOf?.(row) ?? null; };

test('a race booked from the guide is recorded until it ends', async () => {
    const end = T + 2 * H;
    reads(race(T + 5 * MIN));
    guide([RACE, T, end], ['The Project', end, end + H]);
    const s = await book(RACE, T, end);
    assert.deepEqual([s.status, s.gameId, s.endsWith], [201, null, 'event']);
    assert.equal(s.post_buffer_min, (await db.settings.get()).defaultPostBufferMin, 'Finish late stays the usual of a guide booking');
    // still racing at its listed end: it goes on
    const floor = guideEnd.stopOf(scheduled.getById(s.id));
    reads(race(T + 5 * MIN), 'live', floor);
    sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?").run(s.id);
    engine.followEvent(s.id, floor);
    assert.ok(guideEnd.stopOf(scheduled.getById(s.id)) > floor);
    // over: it stops, but never before its own end
    reads(race(T + 5 * MIN), 'finished', floor + 3 * MIN);
    engine.followEvent(s.id, floor + 4 * MIN);
    assert.equal(guideEnd.stopOf(scheduled.getById(s.id)), floor + 3 * MIN + s.post_buffer_min * MIN);
    sqlite.getDb().exec('DELETE FROM sports_score_history; DELETE FROM sports_dashboard_catalog');
    reads(race(T + 5 * MIN), 'finished', T + 30 * MIN);
    engine.followEvent(s.id, floor + 5 * MIN);
    assert.equal(guideEnd.stopOf(scheduled.getById(s.id)), floor);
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

test('two bookings of the race on two channels both follow it', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H], [RACE, T, T + 2 * H, 2]);
    const one = await book(RACE, T, T + 2 * H), two = await book(RACE, T, T + 2 * H, { channel: 2 });
    assert.notEqual(one.id, two.id);
    assert.deepEqual([linkOf(one), two.status, two.alreadyScheduled, linkOf(two)], ['espn:racing/f1:1', 201, undefined, 'espn:racing/f1:1']);
});

test('the game is not booked by it: Record on the card goes on as if it were not there', async () => {
    const GAME = 'espn:racing/f1:1', rules = load('services/recordingRules.mts');
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H], [RACE, T, T + 2 * H, 2]);
    // a repeat no word of the guide gives away, on channel 1
    const repeat = await book(RACE, T, T + 2 * H);
    assert.equal(repeat.endsWith, 'event');
    const row = scheduled.getById(repeat.id);
    assert.deepEqual([row.sport_game_id, scheduled.gameOf(row), scheduled.findActiveByGame(GAME), scheduled.gameIds().size], [null, null, null, 0]);
    assert.equal(engine.listScheduled().find(r => r.id === repeat.id).gameId, null);
    const real = await book(RACE, T, T + 2 * H, { channel: 2, gameId: GAME });
    assert.deepEqual([real.status, real.alreadyScheduled, real.gameId], [201, undefined, GAME]);
    assert.notEqual(real.id, repeat.id);
    assert.equal(scheduled.findActiveByGame(GAME).id, real.id);
});

test('a rule does with a guide booking of its game just what it does with one nothing is known of', async () => {
    const GAME = 'espn:racing/f1:1', rules = load('services/recordingRules.mts'), d = sqlite.getDb();
    const outcome = async (known) => {
        d.exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rules; DELETE FROM recording_rule_hits');
        reads(race(T + 5 * MIN));
        guide([RACE, T, T + 2 * H]);
        const s = await book(RACE, T, T + 2 * H);
        assert.equal(linkOf(s), GAME);
        // it was a repeat, the guide says now; the race is on the other channel
        guide([`Replay: ${RACE}`, T, T + 2 * H], [RACE, T, T + 2 * H, 2]);
        if (!known) { d.prepare('UPDATE scheduled_recordings SET sport_game_id = NULL').run(); scheduled.clearEndGame?.(s.id); }
        try {
            assert.equal(rules.create({ kind: 'game', gameId: GAME }, 1).error, undefined);
            await rules.evaluate({ now: NOW });
            return engine.listScheduled().map(row => [row.id === s.id, row.channel_stable_id, row.gameId, row.rule_id !== null]);
        } finally { d.exec('DELETE FROM recording_rules; DELETE FROM recording_rule_hits'); }
    };
    const known = await outcome(true);
    assert.deepEqual(known, await outcome(false));
    assert.deepEqual(known.filter(([its]) => !its), [[false, 's2', GAME, true]], 'the rule books the race');
});

test('Record on the card of the very listing makes that booking the race\'s own', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H]);
    const s = await book(RACE, T, T + 2 * H), again = await book(RACE, T, T + 2 * H, { gameId: 'espn:racing/f1:1' });
    assert.deepEqual([s.gameId, again.id, again.gameId], [null, s.id, 'espn:racing/f1:1']);
});

test('moved to another channel, its end follows what that one lists; changed by a server that does not know of it, nothing', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H], [RACE, T, T + 2 * H, 2]);
    const s = await book(RACE, T, T + 2 * H);
    const move = async (channel) => (await fetch(`${base}/api/recordings/scheduled/${s.id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sourceId: source.id, channelItemId: `pos_${channel}`, stableId: `s${channel}`, programStart: T, programEnd: T + 2 * H }) })).json();
    assert.deepEqual([(await move(2)).endsWith, linkOf(s)], ['event', 'espn:racing/f1:1']);
    guide(['The Project', T, T + 2 * H], [RACE, T, T + 2 * H, 2]);
    assert.deepEqual([(await move(1)).endsWith, linkOf(s)], ['guide', null]);
    guide([RACE, T, T + 2 * H]);
    await load('services/recordingGameLink.mts').linkFromGuide(s.id);
    assert.equal(linkOf(s), 'espn:racing/f1:1');
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_start = ? WHERE id = ?').run(T + H, s.id);
    assert.equal(linkOf(s), null, 'at another time');
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM schedule_end_game').get().n, 0, 'it goes with its booking');
});

test('running on past its end it costs a booking due then what any followed recording does: a clash is shown, and nothing is held back or cancelled', async () => {
    const clash = load('services/recordingClash.mts'), settings = { ...(await db.settings.get()), recordingSlots: 1, providerConnections: 1 };
    guide([RACE, T, T + 2 * H], ['News', T + 3 * H, T + 4 * H, 2]);
    const next = await book('News', T + 3 * H, T + 4 * H, { channel: 2 });
    const costs = async (more) => {
        sqlite.getDb().exec('DELETE FROM sports_score_history; DELETE FROM sports_dashboard_catalog; DELETE FROM sport_games'); // what was read last time is later than what comes
        reads(race(T + 5 * MIN));
        const s = await book(RACE, T, T + 2 * H, more);
        const floor = guideEnd.floorOf(scheduled.getById(s.id));
        sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?").run(s.id);
        for (let at = floor; at < T + 3.5 * H; at += 9 * MIN) { reads(race(T + 5 * MIN), 'live', at); engine.followEvent(s.id, at); }
        const rows = scheduled.listUpcoming(), soft = clash.clashOutcome(rows, settings), hard = clash.clashOutcome(rows, settings, { hard: true });
        const out = [guideEnd.stopOf(scheduled.getById(s.id)) - floor > 0, soft.conflicts.get(next.id)?.length ?? 0, hard.beatenBy.has(next.id), scheduled.getById(next.id).status];
        sqlite.getDb().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(s.id);
        return out;
    };
    const guided = await costs({}), own = await costs({ gameId: 'espn:racing/f1:1' });
    assert.deepEqual(guided, own);
    assert.deepEqual(guided, [true, 1, false, 'scheduled']);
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

test('its start never follows the game: only a booking of the game itself is moved', async () => {
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H]);
    const s = await book(RACE, T, T + 2 * H);
    guide(['Rain', T, T + 2 * H], [RACE, T + 3 * H, T + 5 * H]);
    engine.followGuide();
    reads(race(T + 3 * H + 5 * MIN));
    engine.followGuide();
    assert.equal(scheduled.getById(s.id).program_start, T);
    // as one booked for the race is
    scheduled.setStatus(s.id, 'cancelled');
    reads(race(T + 5 * MIN));
    guide([RACE, T, T + 2 * H]);
    const own = await book(RACE, T, T + 2 * H, { gameId: 'espn:racing/f1:1' });
    guide(['Rain', T, T + 2 * H], [RACE, T + 3 * H, T + 5 * H]);
    reads(race(T + 3 * H + 5 * MIN));
    engine.followGuide();
    assert.equal(scheduled.getById(own.id).program_start, T + 3 * H);
});

/** Is a listing of this title, in the game's own slot, linked to it when booked? */
async function links(g, title, more = {}) {
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    reads(g);
    guide([title, T, T + 4 * H, 1, more]);
    return linkOf(await book(title, T, T + 4 * H)) === g.id;
}
const nascar = (title) => ({ id: 'espn:racing/nascar-premier:1', league: 'NASCAR', start: T + 5 * MIN, end: T + 4 * H, title, session: 'Race' });

test('a repeat in the slot of a live game is not linked, however the guide says so', async () => {
    const f1 = race(T + 5 * MIN), afl = match(1, T + 20 * MIN, 'Geelong', 'Hawthorn');
    assert.equal(await links(f1, RACE), true);
    assert.equal(await links(afl, 'AFL: Geelong v Hawthorn'), true);
    for (const more of [...['Replay', 'Sports Classics', 'Repeat', 'Highlights', '(R)', 'Delayed', 'Magazine'].map(c => ({ categories: ['Sport', c] })), { flags: 1 }, { sub: 'Replay' }]) {
        assert.equal(await links(f1, RACE, more), false, JSON.stringify(more));
        assert.equal(await links(afl, 'AFL: Grand Final', more), false, JSON.stringify(more));
    }
    for (const said of ['(R)', '[R]', 'Delayed', 'As Live', 'Classic', 'Repeat', 'Highlights', 'Encore', '2025', 'Driver Tracker', 'Data Channel', 'Onboard']) {
        assert.equal(await links(f1, `${RACE} ${said}`), false, said);
        assert.equal(await links(afl, `AFL: Geelong v Hawthorn ${said}`), false, said);
    }
});

test('a title that names no teams is linked only by a round the game may be in', async () => {
    const afl = (stage) => ({ ...match(1, T + 20 * MIN, 'Geelong', 'Hawthorn'), stage });
    for (const title of ['AFL: Greatest Grand Finals', 'AFL: Grand Finals', 'AFL Premiership Football', 'Live: AFL', 'AFL: Grand Final 2025', 'AFL: Round 5', 'AFL: Grand Final Day']) assert.equal(await links(afl(), title), false, title);
    assert.equal(await links(afl(), `Live: AFL Grand Final ${new Date(T).getUTCFullYear()}`), true);
    assert.equal(await links(afl('Finals week 5'), 'AFL: Grand Final'), true);
    assert.equal(await links(afl('Finals week 4'), 'AFL: Preliminary Final'), true);
    assert.equal(await links(afl('Finals week 4'), 'AFL: Grand Final'), false, 'last year\'s, before the preliminary final is over');
    assert.equal(await links(afl('Finals week 5'), 'AFL: Preliminary Final'), false, 'last week\'s');
    assert.equal(await links(afl('Finals week 3'), 'AFL: Semi Final'), true);
    const nrl = (stage) => ({ id: 'espn:rugby-league/3:1', league: 'NRL', start: T + 20 * MIN, title: 'Broncos v Storm', competitors: [side('Broncos'), side('Storm')], stage });
    assert.equal(await links(nrl('Finals week 4'), 'NRL: Grand Final'), true, 'a week sooner than the AFL\'s');
    assert.equal(await links(nrl('Finals week 3'), 'NRL: Preliminary Final'), true);
    assert.equal(await links(nrl('Finals week 4'), 'NRL: Preliminary Final'), false);
    assert.equal(await links(afl('Round 5'), 'AFL: Geelong v Hawthorn - Round 5'), true);
    for (const title of ['AFL: Grand Final', 'AFL: Round 4', 'AFL: Geelong v Hawthorn - Round 4', 'AFL: Geelong v Hawthorn, Grand Final']) assert.equal(await links(afl('Round 5'), title), false, title);
});

test('a support class or a companion feed is not linked to the main race', async () => {
    assert.equal(await links(nascar('Daytona 500'), 'NASCAR Cup Series: Daytona 500'), true);
    assert.equal(await links(nascar('Xfinity 500'), 'NASCAR Cup Series: Xfinity 500'), true);
    for (const title of ['NASCAR Xfinity Series: Daytona 300', 'NASCAR Truck Series: Daytona', 'NASCAR: ARCA Menards Series at Daytona', 'NASCAR: Daytona 500 Driver Tracker']) assert.equal(await links(nascar('Daytona 500'), title), false, title);
    assert.equal(await links(nascar('Xfinity 500'), 'NASCAR Xfinity Series: Martinsville'), false);
    assert.equal(await links(nascar('Daytona 500'), 'NASCAR: Daytona', { sub: 'Truck Series' }), false);
    const indy = { id: 'espn:racing/irl:1', league: 'IndyCar', start: T + 5 * MIN, end: T + 4 * H, title: 'Grand Prix of Long Beach', session: 'Race' };
    assert.equal(await links(indy, 'IndyCar: Grand Prix of Long Beach'), true);
    for (const title of ['IndyCar: Indy NXT at Long Beach', 'IndyCar: Indy Lights - Long Beach']) assert.equal(await links(indy, title), false, title);
    for (const title of ['F1: Las Vegas Grand Prix - Formula 2 Race', 'F1: Las Vegas Grand Prix - F3 Race', 'F1 Academy: Las Vegas Grand Prix - Race']) assert.equal(await links(race(T + 5 * MIN), title), false, title);
    const moto = { id: 'espn:racing/motogp:1', league: 'MotoGP', start: T + 5 * MIN, title: 'Qatar Grand Prix', session: 'Race' };
    assert.equal(await links(moto, 'MotoGP: Qatar Grand Prix - Race'), true);
    for (const title of ['MotoGP: Qatar Grand Prix - Moto2 Race', 'MotoGP: Qatar Grand Prix - Moto 3 Race']) assert.equal(await links(moto, title), false, title);
});

test('#680: a listing that becomes a repeat in the same slot no longer has the recording run on, whether noted or named by its title', async () => {
    const f1 = race(T + 5 * MIN), afl = { ...match(1, T + 20 * MIN, 'Geelong', 'Hawthorn'), stage: 'Round 5' }, end = T + 2 * H, year = new Date(T).getUTCFullYear();
    const views = async (g, title, more, sent) => {
        sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM sports_dashboard_catalog; DELETE FROM sports_score_history; DELETE FROM sport_games');
        reads(g); guide([title, T, end]);
        const s = await book(title, T, end);
        assert.equal(s.endsWith, 'event', title);
        guide([title, T, end, 1, more]);
        const floor = guideEnd.stopOf(scheduled.getById(s.id));
        reads(g, 'live', floor);
        sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?").run(s.id);
        engine.followEvent(s.id, floor);
        const on = guideEnd.stopOf(scheduled.getById(s.id)) > floor;
        assert.equal(engine.listScheduled().find(x => x.id === s.id).endsWith, on ? 'event' : 'guide');
        return on;
    };
    for (const [g, title, more, on] of [[f1, RACE, {}, true], [f1, RACE, { sub: '2019' }, false], [f1, RACE, { categories: ['Sport', 'Replay'] }, false], [f1, RACE, { sub: 'Live from Las Vegas' }, true],
        ...[['2008', false], ['From the vault', false], ['Replay', false], ['Round 4', true], [`Round 5, ${year}`, true], ['Friday night: news and previews from the MCG', true], ['Winter Classic', true], [`${year - 1} NFC Wild Card Playoff`, true], ['Repeat', false],
            ['2028 World Cup Qualifier', true], ['World Test Championship 2024-26', true], ['2008 Grand Final rematch', true], ['Originally scheduled for April 3', true], ['The best start ever recorded', true], ['Geelong 1907 v Hawthorn', true], ['Repeat of the 2008 Grand Final', true], ['Not live on free to air', true], ['Not live', false], ['Highlights include Hawthorn\'s return', true], ['Replay: Geelong v Hawthorn', false],
            ['Originally aired 3 April', false], ['2008 Grand Final', false], ['Geelong v Hawthorn, Round 5, 2008', false], ['2018-19 season', false], ['Pre-recorded', false], ['Recorded', false], ['Catch up', false]].map(([sub, is]) => [afl, 'AFL: Geelong v Hawthorn', { sub }, is]),
        [afl, 'AFL: Geelong v Hawthorn', { flags: 1 }, true], [f1, RACE, { flags: 1 }, false], [f1, RACE, { sub: 'Winter Classic' }, true]]) assert.equal(await views(g, title, more), on, `${title} ${JSON.stringify(more)}`);
});

test('a race is linked by the other names of its place, and past its sponsor', async () => {
    const year = new Date(T).getUTCFullYear();
    for (const title of ['Live F1: Vegas GP Race', `Formula 1 Heineken Las Vegas Grand Prix ${year}: Race`]) assert.equal(await links(race(T + 5 * MIN), title), true, title);
    assert.equal(await links(race(T + 5 * MIN, { title: 'São Paulo Grand Prix' }), 'F1: Brazil Grand Prix - Race'), true);
});

test('a subtitle that names another year, match, round or session is of a repeat; an ordinary one is not', async () => {
    const year = new Date(T).getUTCFullYear(), afl = (stage) => ({ ...match(1, T + 20 * MIN, 'Geelong', 'Hawthorn'), stage }), f1 = race(T + 5 * MIN);
    for (const sub of ['2008', '2008: Geelong v Hawthorn', 'Grand Final 2008', "'08 Grand Final", 'Season 2008', 'Sydney v West Coast, 2005', 'Sydney v West Coast', 'Geelong v North Hawthorn', 'Preliminary Final', 'Preliminary Finals', 'Semi-Final 2', 'Round 5', 'Season 7', 'Collingwood d Brisbane', 'Geelong def. Hawthorn', 'Catch up',
        'From the vault', 'From the AFL Archives', 'The Greatest Games', 'Recorded', 'Pre-recorded', 'AFLW']) assert.equal(await links(afl('Finals week 5'), 'AFL: Grand Final', { sub }), false, sub);
    for (const category of ['Archive', 'Not live']) assert.equal(await links(afl('Finals week 5'), 'AFL: Grand Final', { categories: ['Sport', category] }), false, category);
    for (const sub of ['Live from the MCG', 'Live at the MCG', 'Friday Night Football at the MCG', 'Geelong v Hawthorn', 'Hawthorn vs Geelong Cats, live from the MCG', `${year} Grand Final`, `Finals Week 5, ${year}`, 'Under the lights', 'Friday Night Lights'])
        assert.equal(await links(afl('Finals week 5'), 'AFL: Grand Final', { sub }), true, sub);
    for (const [sub, is] of [['Round 5', true], ['Round 05: Geelong v Hawthorn', true], ['Round 4', false], ['Finals Week 1', false], ['Elimination Final', false]]) assert.equal(await links(afl('Round 5'), 'AFL: Geelong v Hawthorn', { sub }), is, sub);
    for (const sub of ['2023', 'From 2023', '2023 Season', 'Qualifying', 'Practice 1', 'Sprint', 'Verstappen v Norris']) assert.equal(await links(f1, 'F1: Las Vegas Grand Prix', { sub }), false, sub);
    for (const sub of ['Las Vegas Grand Prix', 'Race', `Round 22, ${year}`, 'Lights Out in Vegas', 'Live from Las Vegas']) assert.equal(await links(f1, RACE, { sub }), true, sub);
    assert.equal(await links(race(T + 5 * MIN, { session: 'Qualifying' }), 'F1: Las Vegas Grand Prix - Qualifying', { sub: 'Las Vegas Grand Prix' }), true);
    assert.equal(await links(race(T + 5 * MIN, { session: 'Qualifying' }), 'F1: Las Vegas Grand Prix - Qualifying', { sub: 'Race' }), false);
    assert.equal(await links(nascar('Daytona 500'), 'NASCAR: Daytona 500', { sub: '2007 Daytona 500' }), false);
});
