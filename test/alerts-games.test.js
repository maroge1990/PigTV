const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// App alerts about games (C-AD): the real services over a sandboxed database whose fixtures are written by the fixture
// store's own writer (officialGames.take), a push key made here and a stand-in for Apple's push service. The Sport page
// (what is on which channel) is stood in for, except in the test that asks the real one.
process.env.TZ = 'Australia/Melbourne';
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_PUSH_KEY_FILE;
delete process.env.PIGTV_PUSH_TOPIC;
const sandbox = serverSandbox('alerts-games');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const express = require('express');
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const auth = load('auth.mts');
const alerts = load('services/alerts.mts');
const alertGames = load('services/alertGames.mts');
const alertDevices = load('services/alertDevices.mts');
const pushKey = load('services/pushKey.mts');
const pushSend = load('services/pushSend.mts');
// What this machine's own disk, guide and backups are like is no part of these tests (alerts-system.test.js sets them).
Object.assign(load('services/alertSystem.mts').probes, { disk: () => [], guide: () => [], backup: () => [] });
const official = load('services/officialGames.mts');
const prefs = load('services/sportPagePrefs.mts');
const { scheduled, recordings, initSchema } = load('db/recordingsDb.mts');
const realCards = alertGames.stubs.cardsFor, realScreen = alertGames.stubs.onScreen;

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const t = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime(); // December 2026, Melbourne: the 23rd is a Wednesday
const NOW = t(23, 12);
let apple, http, base, asked = [], mark, anna, cards, screen, answer = 200;
const texts = () => asked.map(a => a.body.aps.alert);
const pass = at => alerts.pass(() => at);
const crest = n => `https://a.espncdn.com/i/teamlogos/afl/500/${n}.png`;

before(async () => {
    apple = http2.createServer();
    apple.on('stream', (stream, headers) => {
        let text = '';
        stream.setEncoding('utf8'); stream.on('data', d => { text += d; });
        stream.on('end', () => { asked.push({ headers, body: JSON.parse(text) }); stream.respond({ ':status': answer }); stream.end(); });
    });
    await new Promise(r => apple.listen(0, '127.0.0.1', r));
    pushSend.tuning.origin = `http://127.0.0.1:${apple.address().port}`;
    fs.mkdirSync(path.join(sandbox, 'data/push'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'data/push/AuthKey_ABCDE12345.p8'), crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    process.env.PIGTV_PUSH_TEAM_ID = 'TEAM123456';
    mark = await db.users.create({ username: 'mark', passwordHash: 'x', role: 'admin' });
    anna = await db.users.create({ username: 'anna', passwordHash: 'x', role: 'viewer' });
    const app = express(); app.use(express.json()); app.use('/api/alerts', load('routes/alerts.mts').default);
    http = app.listen(0, '127.0.0.1'); await new Promise(r => http.once('listening', r));
    base = `http://127.0.0.1:${http.address().port}/api/alerts`;
    initSchema(); official.getDb();
});
after(() => {
    http.close(); apple.close();
    load('services/sportsDashboard.mts').stop(); load('services/sportsEvents.mts').shutdown();
    sqlite.getDb().close(); removeSandbox(sandbox);
});
const follow = (user, sports, hide = false) => { prefs.setFollows(user.id, { sports }); prefs.setFollows(user.id, { spoilerFree: hide }); };
const AFL = teams => [{ sport: 'Australian football', leagues: ['AFL'], teams }];
beforeEach(() => {
    asked = []; answer = 200; cards = new Map(); screen = new Set();
    alertGames.stubs.cardsFor = async () => [...cards].map(([id, c]) => ({ id, ...c }));
    alertGames.stubs.onScreen = () => screen;
    alerts._reset();
    sqlite.getDb().exec(`DELETE FROM push_devices; DELETE FROM alert_prefs; DELETE FROM alert_facts; DELETE FROM alerts; DELETE FROM alert_sends;
        DELETE FROM alert_games; DELETE FROM sport_season_reads; DELETE FROM sport_games; DELETE FROM game_reminders; DELETE FROM recordings; DELETE FROM scheduled_recordings;`);
    follow(mark, AFL(['Geelong Cats'])); follow(anna, []);
    // quiet hours are off until asked for; most of what is here is about them on
    for (const u of [mark, anna]) alertDevices.setPrefs(u.id, { quietHours: { on: true } });
});
const device = (user, n = 1) => alertDevices.register({ installId: `i${n}`, userId: user.id, epoch: 0, deviceId: null, token: `${n}`.padStart(4, '0'), name: null, platform: 'iPhone', on: true });
async function listen(at = NOW) { device(mark, 1); await pass(at); assert.deepEqual(asked, []); }
const id = n => `espn:australian-football/afl:${n}`;
/** A game as an answer from ESPN writes it. */
function game(n, start, { a = 'Geelong Cats', b = 'Carlton', state = 'scheduled', settled = true, at = NOW, stage, league = 'AFL', gameId = id(n), title = `${a} v ${b}`, session, players, sides = [a, b] } = {}) {
    official.take(official.getDb(), [{ id: gameId, league, asked: official.nextRead(official.getDb()), start, settled, state,
        data: JSON.stringify({ title, end: null, stage, session, players, competitors: sides.map((name, i) => ({ id: `${name}`, name, aliases: [name], logo: crest(`${n}${i}`) })) }) }], at);
    return gameId;
}
const on = (n, more = {}) => cards.set(id(n), { channels: [{ stableId: 's7', name: 'Secret Channel' }], ...more });

// ---------------------------------------------------------------- starting soon
test('a followed team’s game is told ten minutes before, once, with its badges and its buttons', async () => {
    await listen();
    game(1, t(23, 19, 50)); on(1);
    await pass(t(23, 19, 39)); assert.deepEqual(asked, []);
    await pass(t(23, 19, 40)); await pass(t(23, 19, 41)); await pass(t(23, 19, 50));
    assert.deepEqual(texts(), [{ title: 'Geelong Cats v Carlton', body: 'Starts at 7:50 pm.' }]);
    const { headers, body } = asked[0];
    assert.equal(body.aps.category, 'GAME_WATCH_RECORD');
    assert.equal(body.aps['mutable-content'], 1);
    assert.equal(body.aps['interruption-level'], 'active');
    assert.deepEqual(body.pigtv, { kind: 'gameStarting', gameId: id(1), badges: [crest('10'), crest('11')], to: 'i1' });
    assert.equal(Number(headers['apns-expiration']), t(23, 19, 50) / 1000); // Apple drops it once the game has begun
    assert.ok(!JSON.stringify(body).includes('Secret'));
});

test('it says when it is set to record, or on none of the channels, and claims nothing it could not read', async () => {
    await listen();
    game(1, t(23, 13)); on(1, { recording: { scheduleId: 1, status: 'scheduled', ruleId: null } });
    game(2, t(23, 14)); cards.set(id(2), { channels: [] });
    game(3, t(23, 15)); on(3, { recording: { scheduleId: 2, status: 'waiting', ruleId: null, clashesWith: ['x'] } });
    game(4, t(23, 16));
    for (const h of [12, 13, 14, 15]) await pass(t(23, h, 50));
    assert.deepEqual(asked.map(a => [a.body.aps.alert.body, a.body.aps.category]), [['Starts at 1:00 pm. Set to record.', 'GAME_WATCH'],
        ['Starts at 2:00 pm. None of your channels lists it.', 'GAME'], ['Starts at 3:00 pm.', 'GAME_WATCH_RECORD'], ['Starts at 4:00 pm.', 'GAME']]);
});

test('a followed competition alone, another team, a time not settled, a game that is off and one already begun say nothing', async () => {
    device(anna, 2); follow(anna, AFL([]));
    await listen();
    game(1, t(23, 13), { a: 'Collingwood' });
    game(2, t(23, 13), { settled: false });
    game(3, t(23, 13), { state: 'live' });
    await pass(t(23, 12, 50));
    assert.deepEqual(asked, []);
});

test('games within a quarter of an hour share one alert; the next is its own', async () => {
    follow(mark, AFL(['Geelong Cats', 'Collingwood', 'Richmond']));
    await listen();
    game(1, t(23, 19)); game(2, t(23, 19, 15), { a: 'Collingwood', b: 'Essendon' }); game(3, t(23, 19, 20), { a: 'Richmond', b: 'Melbourne' });
    for (let m = 48; m < 60; m++) await pass(t(23, 18, m));
    for (let m = 0; m < 20; m++) await pass(t(23, 19, m));
    assert.deepEqual(texts(), [{ title: '2 games starting soon', body: 'Geelong Cats v Carlton at 7:00 pm and Collingwood v Essendon at 7:15 pm.' },
        { title: 'Richmond v Melbourne', body: 'Starts at 7:20 pm.' }]);
    assert.deepEqual(asked[0].body.pigtv, { kind: 'gameStarting', count: 2, to: 'i1' });
});

test('a game that moves is told at its new time, not its old one', async () => {
    await listen();
    game(1, t(23, 19)); game(1, t(23, 21));
    await pass(t(23, 18, 50)); assert.deepEqual(asked, []);
    await pass(t(23, 19));
    assert.deepEqual(texts(), [{ title: 'Geelong Cats v Carlton', body: 'Now Wed 23 Dec, 9:00 pm.' }]);
    asked = []; await pass(t(23, 20, 50));
    assert.deepEqual(texts().map(x => x.body), ['Starts at 9:00 pm.']);
});

test('nothing is told of a game already on screen', async () => {
    await listen();
    game(1, t(23, 13)); on(1); screen.add('s7');
    await pass(t(23, 12, 50)); await pass(t(23, 12, 55));
    assert.deepEqual(asked, []);
});

test('in quiet hours a game says nothing, then or in the morning', async () => {
    await listen();
    game(1, t(23, 23)); on(1);
    await pass(t(23, 22, 50)); await pass(t(24, 7));
    assert.deepEqual(asked, []);
});

test('Formula 1: a followed driver’s qualifying and race, not practice; a golf tournament never', async () => {
    follow(mark, [{ sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] }]);
    await listen();
    const f1 = (n, start, session) => game(n, start, { league: 'F1', gameId: `espn:racing/f1:${n}`, title: 'Australian Grand Prix', session, sides: [], players: ['Oscar Piastri', 'Lando Norris'] });
    f1(1, t(23, 13), 'Practice 3'); f1(2, t(23, 14), 'Qualifying'); f1(3, t(23, 15), 'Race');
    follow(mark, [{ sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] }, { sport: 'Golf', leagues: ['PGA Tour'], teams: ['Adam Scott'] }]);
    game(4, t(23, 13), { league: 'PGA Tour', gameId: 'espn:golf/pga:4', title: 'The Open', sides: [], players: ['Adam Scott'] });
    for (const h of [12, 13, 14]) await pass(t(23, h, 50));
    assert.deepEqual(texts().map(x => x.title), ['Australian Grand Prix: Qualifying', 'Australian Grand Prix: Race']);
    assert.equal(asked[0].body.pigtv.badges, undefined);
});

test('with scores hidden a finals game is its stage alone, without badges', async () => {
    await listen();
    game(1, t(23, 13), { stage: 'Preliminary Final' });
    follow(mark, AFL(['Geelong Cats']), true);
    await pass(t(23, 12, 50));
    assert.deepEqual(texts(), [{ title: 'Your preliminary final', body: 'Starts at 1:00 pm.' }]);
    assert.ok(!/Carlton|Geelong|espncdn/.test(JSON.stringify(asked[0].body)));
});

test('with scores hidden the NRL grand final, as ESPN writes it, does not name who reached it', async () => {
    const board = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/espn/league/nrl-scoreboard.json'), 'utf8'));
    const { stage } = load('services/sportsScoresEspn.mts').normalize(board, 'NRL', 'rugby-league/3')[0];
    follow(mark, [{ sport: 'Rugby league', leagues: ['NRL'], teams: ['Roosters'] }], true);
    await listen();
    game(1, t(23, 13), { a: 'Roosters', b: 'Knights', league: 'NRL', gameId: 'espn:rugby-league/3:1', stage }); await pass(t(23, 12, 50));
    assert.deepEqual(texts().map(x => x.title), ['Your finals game']);
    assert.ok(!/Roosters|Knights/.test(JSON.stringify(asked[0].body)));
});

test('with scores hidden a game ESPN gives no stage may be a final; a race names nobody', async () => {
    await listen();
    game(1, t(23, 13));
    game(2, t(23, 13, 5), { league: 'F1', gameId: 'espn:racing/f1:2', sides: [], title: 'Australian Grand Prix', session: 'Race', players: ['Oscar Piastri', 'Lando Norris'] });
    follow(mark, [...AFL(['Geelong Cats']), { sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] }], true);
    await pass(t(23, 12, 50));
    assert.deepEqual(texts().map(x => x.body), ['Your game at 1:00 pm and Australian Grand Prix: Race at 1:05 pm.']);
});

test('a game about to start as the first device registers is told', async () => {
    game(1, t(23, 13)); on(1);
    device(mark, 1);
    await alerts.joined(t(23, 12, 55));
    await pass(t(23, 12, 56));
    assert.deepEqual(texts().map(x => x.title), ['Geelong Cats v Carlton']);
});

test('what ESPN says of a tie, or in a title, never reaches an alert', async () => {
    await listen();
    game(1, t(23, 13), { stage: 'Semifinals - 2nd Leg - Geelong advance on penalties' });
    game(2, t(23, 13, 5), { a: 'Geelong Cats', b: 'Sydney Swans', stage: 'Geelong lead series 3-1' });
    follow(mark, AFL(['Geelong Cats']), true);
    await pass(t(23, 12, 50));
    assert.deepEqual(texts(), [{ title: '2 games starting soon', body: 'Your semi-final at 1:00 pm and your game at 1:05 pm.' }]);
    // two sides are named as they are, numbers and all; a title is not when it could tell a result
    follow(mark, AFL(['Geelong Cats']), false);
    asked = [];
    game(3, t(23, 15), { b: 'Edge Hill 05', a: 'Geelong Cats' });
    await pass(t(23, 14, 50));
    game(4, t(23, 16), { sides: ['Geelong Cats', 'TBD'], title: 'Geelong Cats 3-1 v TBD' });
    await pass(t(23, 15, 50));
    assert.deepEqual(texts().map(x => x.title), ['Geelong Cats v Edge Hill 05', 'Your game']);
});

test('“recording ready” takes the place of “starting soon” for the same game', async () => {
    await listen();
    game(1, t(23, 13)); on(1);
    await pass(t(23, 12, 50));
    const s = scheduled.create({ title: 'AFL', description: null, source_id: 1, channel_item_id: 'c', channel_name: 'x', channel_logo: null, program_start: t(23, 13), program_end: t(23, 16),
        pre_buffer_min: 0, post_buffer_min: 0, created_by: mark.id, created_at: NOW });
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run(id(1), s.id);
    const r = recordings.create({ scheduled_id: s.id, title: 'x', channel_name: 'x', channel_logo: null, source_id: 1, channel_item_id: 'c', file_path: '/x', started_at: t(23, 13) });
    sqlite.getDb().prepare("UPDATE recordings SET status = 'completed', native_status = 'ready', ended_at = ? WHERE id = ?").run(t(23, 16), r.id);
    scheduled.setStatus(s.id, 'completed');
    await pass(t(23, 16, 1));
    assert.deepEqual(texts().map(x => x.title), ['Geelong Cats v Carlton', 'Recording ready']);
    assert.equal(asked[0].headers['apns-collapse-id'], asked[1].headers['apns-collapse-id']);
});

// ---------------------------------------------------------------- Remind me
const call = async (user, method, where = '', body) => {
    const res = await fetch(base + where, { method, headers: { Authorization: `Bearer ${auth.generateToken(await db.users.getById(user.id))}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
};
test('Remind me: any game, in quiet hours too, marked urgent, once, and in place of the favourite’s own', async () => {
    const start = Date.now() + 40 * DAY, late = new Date(start); late.setHours(23, 0, 0, 0);
    const other = game(1, late.getTime(), { a: 'Richmond' }), own = game(2, late.getTime());
    assert.deepEqual((await call(mark, 'PUT', '/reminders', { gameId: other, on: true })).body.reminders, [other]);
    assert.equal((await call(mark, 'PUT', '/reminders', { gameId: own, on: true })).body.reminders.length, 2);
    assert.deepEqual((await call(anna, 'GET')).body.reminders, []);
    device(anna, 2); await listen();
    await pass(late.getTime() - 10 * MIN); await pass(late.getTime() - 9 * MIN);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].body.aps.alert.title, '2 games starting soon');
    assert.equal(asked[0].body.pigtv.kind, 'gameReminder');
    assert.equal(asked[0].body.aps['interruption-level'], 'time-sensitive');
});

test('a reminder taken off again, or for a game that is unknown or over, does nothing', async () => {
    const start = Date.now() + 40 * DAY, g = game(1, start, { a: 'Richmond' });
    await call(mark, 'PUT', '/reminders', { gameId: g, on: true });
    assert.deepEqual((await call(mark, 'PUT', '/reminders', { gameId: g, on: false })).body.reminders, []);
    await listen(); await pass(start - 9 * MIN);
    assert.deepEqual(asked, []);
    assert.equal((await call(mark, 'PUT', '/reminders', { gameId: 'espn:x:1', on: true })).status, 404);
    assert.equal((await call(mark, 'PUT', '/reminders', { gameId: game(2, Date.now() - HOUR), on: true })).status, 404);
    for (const body of [{}, { gameId: g }, { gameId: 5, on: true }]) assert.equal((await call(mark, 'PUT', '/reminders', body)).status, 400);
    assert.ok(!(await call(mark, 'GET')).body.kinds.some(k => k.id === 'gameReminder')); // it has no switch
});

test('a deleted account’s reminders go with it', async () => {
    const u = await db.users.create({ username: 'gone', passwordHash: 'x', role: 'viewer' });
    assert.equal(alertGames.remind(u.id, game(1, Date.now() + DAY), true), 'ok');
    await db.users.delete(u.id);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM game_reminders').get().n, 0);
});

// ---------------------------------------------------------------- moved or called off
test('a change is told once if the game was due within two days, and never for one further off, even as it comes near', async () => {
    await listen();
    game(1, t(24, 19)); game(2, t(28, 19)); game(3, t(24, 15)); game(4, t(24, 16), { stage: 'Round 5' }); game(5, t(24, 17));
    await pass(NOW + MIN);
    game(1, t(26, 14)); game(2, t(29, 19)); game(3, t(24, 15), { state: 'postponed' }); game(4, t(24, 16), { stage: 'Round 5', state: 'cancelled' }); game(5, t(24, 17, 5));
    await pass(NOW + 2 * MIN); await pass(NOW + 11 * MIN); assert.deepEqual(asked, []);
    await pass(NOW + 12 * MIN); await pass(NOW + 13 * MIN); await pass(NOW + 30 * MIN);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].body.aps.alert.title, '3 games changed');
    assert.equal(asked[0].body.aps.category, 'GAME_CHANGED');
    asked = []; await pass(t(28, 12));
    assert.deepEqual(asked, []);
});

test('postponed, called off and moved have their words; a move with no settled time says so, and the time when there is one', async () => {
    await listen();
    const say = async (from, to, more, at) => { asked = []; const n = say.n = (say.n || 0) + 1; game(n, from); await pass(at); game(n, to, more); await pass(at + MIN); await pass(at + 11 * MIN); return [texts()[0]?.body, n]; };
    assert.equal((await say(t(24, 19), t(24, 19), { state: 'postponed' }, NOW))[0], 'Postponed.');
    assert.equal((await say(t(24, 19), t(24, 19), { state: 'cancelled', stage: 'Round 5' }, NOW + HOUR))[0], 'Called off.');
    assert.equal((await say(t(24, 19), t(25, 14, 5), {}, NOW + 2 * HOUR))[0], 'Now Fri 25 Dec, 2:05 pm.');
    const [text, n] = await say(t(24, 19), t(25, 11), { settled: false }, NOW + 3 * HOUR);
    assert.equal(text, 'Moved, with no new time yet.');
    asked = []; game(n, t(25, 16)); await pass(NOW + 4 * HOUR); await pass(NOW + 4 * HOUR + 10 * MIN);
    assert.equal(texts()[0].body, 'Now Fri 25 Dec, 4:00 pm.');
});

test('changes there were before anyone listened, or before this build, are not told', async () => {
    game(1, t(24, 19)); game(1, t(24, 21));
    device(mark);
    sqlite.getDb().prepare("INSERT INTO alert_facts (key, at) VALUES ('baseline:recordings', 1)").run(); // part 1 ran here
    await pass(NOW); await pass(NOW + MIN); await pass(NOW + HOUR);
    assert.deepEqual(asked, []);
});

/** One look a minute from `from` to `to`; `at(minute)` before each. */
async function minutes(from, to, at = () => {}) { for (let m = 0; from + m * MIN <= to; m++) { at(m); await pass(from + m * MIN); } }
const bodies = () => texts().map(x => x.body);

test('a start that slips by five minutes twelve times is told once, when it has settled, and "starting soon" is not said each time', async () => {
    await listen();
    game(1, t(23, 13)); on(1);
    await minutes(t(23, 12, 40), t(23, 14, 20), m => { if (m >= 12 && m % 5 === 2 && m <= 67) game(1, t(23, 13) + ((m - 7) / 5) * 5 * MIN); });
    assert.deepEqual(bodies().filter(b => !b.startsWith('Starts')), ['Now Wed 23 Dec, 2:00 pm.']);
    assert.ok(bodies().filter(b => b.startsWith('Starts')).length <= 3, bodies().join('|'));
});

test('put off again to another date is no news; on again is; so is a time that goes back to what it was', async () => {
    await listen();
    game(1, t(24, 19)); game(2, t(24, 20), { b: 'Essendon' }); await pass(NOW + MIN);
    game(1, t(24, 19), { state: 'postponed' }); await minutes(NOW + 2 * MIN, NOW + 13 * MIN);
    game(1, t(24, 21), { state: 'postponed' }); await minutes(NOW + 14 * MIN, NOW + 26 * MIN);
    game(1, t(24, 22), { state: 'postponed' }); await minutes(NOW + 27 * MIN, NOW + 40 * MIN);
    assert.deepEqual(bodies(), ['Postponed.']);
    game(1, t(24, 22)); await minutes(NOW + 41 * MIN, NOW + 53 * MIN);
    assert.deepEqual(bodies().slice(1), ['On again: Thu 24 Dec, 10:00 pm.']);
    asked = [];
    game(2, t(24, 19), { b: 'Essendon' }); await minutes(NOW + HOUR, NOW + 71 * MIN);
    game(2, t(24, 20), { b: 'Essendon' }); await minutes(NOW + 72 * MIN, NOW + 84 * MIN);
    assert.deepEqual(bodies(), ['Now Thu 24 Dec, 7:00 pm.', 'Now Thu 24 Dec, 8:00 pm.']);
});

test('a change taken back before it was told, or while the alert waited for the morning, is not told', async () => {
    await listen();
    game(1, t(24, 19)); await pass(NOW + MIN);
    game(1, t(24, 21)); await minutes(NOW + 2 * MIN, NOW + 6 * MIN);
    game(1, t(24, 19)); await minutes(NOW + 7 * MIN, NOW + 20 * MIN);
    assert.deepEqual(asked, []);
    game(1, t(24, 21)); await minutes(t(23, 22, 5), t(23, 22, 17)); // held
    game(1, t(24, 19)); await minutes(t(23, 23), t(23, 23, 12));
    await pass(t(24, 7));
    assert.deepEqual(asked, []);
    game(1, t(24, 20)); await minutes(t(24, 7, 1), t(24, 7, 12));
    assert.deepEqual(bodies(), ['Now Thu 24 Dec, 8:00 pm.']);
});

test('a game put off is on again whenever it gets its new day, long after the start it had', async () => {
    await listen();
    game(1, t(24, 19)); game(2, t(24, 19), { b: 'Essendon' }); await pass(NOW + MIN);
    game(1, t(24, 19), { state: 'postponed' }); game(2, t(24, 19), { b: 'Essendon', state: 'postponed' }); await minutes(NOW + 2 * MIN, NOW + 13 * MIN);
    asked = [];
    game(1, t(27, 14)); await minutes(t(25, 12), t(25, 12, 12));
    assert.deepEqual(bodies(), ['On again: Sun 27 Dec, 2:00 pm.']);
    asked = []; const later = t(24, 12) + 14 * DAY;
    await pass(later); game(2, later + 5 * DAY, { b: 'Essendon' }); await minutes(later + MIN, later + 13 * MIN);
    assert.deepEqual(bodies(), ['On again: Tue 12 Jan, 12:00 pm.']);
});

test('held through the night, a change is told as it is in the morning, against what was last heard', async () => {
    await listen();
    game(1, t(24, 19)); await pass(NOW + MIN);
    game(1, t(24, 21)); await minutes(t(23, 22, 5), t(23, 22, 17)); // held
    game(1, t(24, 21, 5)); await minutes(t(23, 23), t(23, 23, 12)); // too little to be told by itself
    await minutes(t(24, 7), t(24, 7, 12));
    assert.deepEqual(bodies(), ['Now Thu 24 Dec, 9:05 pm.']);
});

test('a change just before the morning is told once, and not at all when it goes back to what was last heard', async () => {
    await listen();
    game(1, t(24, 19)); game(2, t(24, 20), { b: 'Essendon' }); await pass(NOW + MIN);
    game(1, t(24, 21)); game(2, t(24, 22), { b: 'Essendon' }); await minutes(t(23, 22, 5), t(23, 22, 17));
    game(1, t(24, 21, 30)); game(2, t(24, 20), { b: 'Essendon' }); await minutes(t(24, 6, 56), t(24, 7, 20));
    assert.deepEqual(texts(), [{ title: 'Geelong Cats v Carlton', body: 'Now Thu 24 Dec, 9:30 pm.' }]);
});

test('a change taken back right after it was told is told too', async () => {
    await listen();
    game(1, t(24, 19)); await pass(NOW + MIN);
    game(1, t(24, 21)); await minutes(NOW + 2 * MIN, NOW + 12 * MIN);
    assert.deepEqual(bodies(), ['Now Thu 24 Dec, 9:00 pm.']);
    game(1, t(24, 19)); await minutes(NOW + 13 * MIN, NOW + 25 * MIN);
    assert.deepEqual(bodies().slice(1), ['Now Thu 24 Dec, 7:00 pm.']);
});

test('a game of no known stage that is called off is told to who asked for it, with scores shown', async () => {
    const run = async ({ ask = true, hide = false, stage } = {}) => {
        const n = run.n = (run.n || 0) + 1, at = NOW + n * 31 * MIN;
        follow(mark, AFL(['Geelong Cats']), hide); game(n, t(24, 19), { stage }); await pass(at);
        if (ask) sqlite.getDb().prepare('INSERT INTO game_reminders (user_id, game_id, created_at) VALUES (?, ?, 1)').run(String(mark.id), id(n));
        asked = []; game(n, t(24, 19), { stage, state: 'cancelled' }); await minutes(at + MIN, at + 12 * MIN);
        const off = bodies(); asked = []; game(n, t(24, 19), { stage }); await minutes(at + 13 * MIN, at + 24 * MIN);
        return [...off, ...bodies()];
    };
    device(anna, 2); await listen();
    assert.deepEqual(await run(), ['Called off.', 'On again: Thu 24 Dec, 7:00 pm.']);
    assert.deepEqual(await run({ ask: false }), []);
    assert.deepEqual(await run({ hide: true }), []);
    assert.deepEqual(await run({ stage: 'East 1st Round - Game 7' }), []);
});

test('a game brought forward from three days off to tomorrow is told', async () => {
    await listen();
    game(1, t(26, 19)); await pass(NOW + MIN);
    game(1, t(24, 19)); await minutes(NOW + 2 * MIN, NOW + 13 * MIN);
    assert.deepEqual(bodies(), ['Now Thu 24 Dec, 7:00 pm.']);
});

test('a game called off is told only when that can say nothing of another: not a final, a series, an unknown stage or a time never set', async () => {
    await listen();
    const cases = [{ stage: 'Grand Final' }, { stage: 'NBA Finals - Game 7' }, {}, { stage: 'Round 5', settled: false }];
    cases.forEach((more, i) => game(i + 1, t(24, 19), more)); await pass(NOW + MIN);
    cases.forEach((more, i) => game(i + 1, t(24, 19), { ...more, state: 'cancelled' })); await minutes(NOW + 2 * MIN, NOW + 14 * MIN);
    assert.deepEqual(asked, []);
    cases.forEach((more, i) => game(i + 1, t(24, 19), more)); await minutes(NOW + 15 * MIN, NOW + 27 * MIN); // nor that it is on after all
    assert.deepEqual(asked, []);
});

test('a final that was called off before anyone listened, and is on after all, is not told', async () => {
    game(1, t(24, 19), { stage: 'Grand Final', state: 'cancelled' });
    game(2, t(24, 19), { b: 'Essendon', stage: 'Round 5', state: 'cancelled' });
    await listen();
    game(1, t(24, 19), { stage: 'Grand Final' }); game(2, t(24, 19), { b: 'Essendon', stage: 'Round 5' });
    await minutes(NOW + MIN, NOW + 12 * MIN);
    assert.deepEqual(texts(), [{ title: 'Geelong Cats v Essendon', body: 'On again: Thu 24 Dec, 7:00 pm.' }]);
});

test('a game ESPN has dropped is neither starting, nor in the weekend, nor moved; one dropped while the alert waits is not told', async () => {
    const drop = (from, day) => sqlite.getDb().prepare('INSERT OR REPLACE INTO sport_season_reads (league, source, dates, read_at) VALUES (?, ?, ?, ?)').run('AFL', 'australian-football/afl', day, from);
    await listen();
    game(1, t(26, 14)); drop(NOW + 2 * DAY, '202612');
    const other = game(2, t(25, 13), { a: 'Richmond' });
    sqlite.getDb().prepare('INSERT INTO game_reminders (user_id, game_id, created_at) VALUES (?, ?, 1)').run(String(mark.id), other);
    await pass(t(25, 12, 50)); await pass(t(25, 18)); await pass(t(26, 13, 50));
    assert.deepEqual(asked, []);
    game(1, t(26, 16), { at: NOW + MIN }); await minutes(t(26, 13, 51), t(26, 14, 3));
    assert.deepEqual(asked, []);
    game(5, t(26, 15), { at: NOW }); await pass(t(26, 14, 50)); assert.deepEqual(asked, []);
    game(5, t(26, 15), { at: NOW + 2 * DAY }); await pass(t(26, 14, 52)); assert.equal(asked.length, 1); // listed again in time
    asked = [];
    // heard of since: it is on
    game(3, t(26, 17), { at: NOW + 2 * DAY }); await pass(t(26, 16, 50));
    assert.deepEqual(texts().map(x => x.title), ['Geelong Cats v Carlton']);
    asked = [];
    game(4, t(26, 19), { at: NOW + 2 * DAY });
    alertGames.stubs.cardsFor = async () => { throw new Error('no page'); }; // it could not be made this time
    const { still } = alertGames.kinds.find(k => k.id === 'gameStarting'), item = { game: id(4), start: t(26, 19) };
    assert.equal(still(item, String(mark.id), t(26, 18, 50)), true);
    drop(NOW + 5 * DAY, '202612');
    assert.equal(still(item, String(mark.id), t(26, 18, 50)), false);
});

// ---------------------------------------------------------------- asked again as it is sent
/** A due alert Apple does not take at first; then `change`, and the next try. */
async function waiting(change) {
    answer = 503;
    await pass(t(23, 12, 50)); assert.equal(asked.length, 1);
    asked = []; answer = 200;
    change();
    alerts._reset(); sqlite.getDb().prepare('UPDATE alert_sends SET next_at = 0').run();
    await pass(t(23, 12, 52));
    return asked.length;
}
test('a team no longer followed, or a reminder taken off, while the alert waits: not told', async () => {
    await listen();
    game(1, t(23, 13));
    assert.equal(await waiting(() => {}), 1);
    sqlite.getDb().exec('DELETE FROM alerts; DELETE FROM alert_sends');
    game(2, t(23, 13), { b: 'Essendon' }); asked = [];
    assert.equal(await waiting(() => follow(mark, AFL(['Richmond']))), 0);
    sqlite.getDb().exec('DELETE FROM alerts; DELETE FROM alert_sends');
    const g = game(3, t(23, 13), { a: 'Melbourne' }); asked = [];
    sqlite.getDb().prepare('INSERT INTO game_reminders (user_id, game_id, created_at) VALUES (?, ?, 1)').run(String(mark.id), g);
    assert.equal(await waiting(() => alertGames.remind(mark.id, g, false)), 0);
});

test('the Sport page is asked once a look for an account, and who signs out while it answers gets nothing', async () => {
    await listen(); device(mark, 2); device(mark, 3);
    game(1, t(23, 13)); game(2, t(23, 14));
    let read = 0;
    alertGames.stubs.cardsFor = async () => { read++; return []; };
    await pass(t(23, 12, 50));
    assert.deepEqual([asked.length, read], [3, 1]);
    asked = [];
    alertGames.stubs.cardsFor = async () => { read++; for (const n of [1, 2, 3]) if (n !== 2) alertDevices.remove(`i${n}`, mark.id); return []; };
    await pass(t(23, 13, 50));
    assert.deepEqual([asked.map(a => a.headers[':path']), read], [['/3/device/0002'], 2]);
});

test('a game called off or moved while the Sport page answers is not said to start', async () => {
    await listen();
    game(1, t(23, 13)); game(2, t(23, 13, 5), { b: 'Essendon' });
    alertGames.stubs.cardsFor = async () => { await new Promise(r => setTimeout(r, 5)); game(1, t(23, 13), { state: 'cancelled' }); return []; };
    await pass(t(23, 12, 50));
    assert.deepEqual(texts().map(x => x.title), ['Geelong Cats v Essendon']);
    asked = []; game(3, t(23, 15), { b: 'Richmond' });
    alertGames.stubs.cardsFor = async () => { await new Promise(r => setTimeout(r, 5)); game(3, t(23, 17), { b: 'Richmond' }); return []; };
    await pass(t(23, 14, 50));
    assert.deepEqual(asked, []);
});

test('a Sport page that takes too long is not waited for', async () => {
    alertGames.stubs.cardsFor = realCards;
    const events = load('services/sportsEvents.mts'), real = events.stubs.eventsResponse;
    events.stubs.eventsResponse = () => new Promise(() => {});
    alertGames.tuning.cardMs = 50;
    try {
        await listen();
        game(1, t(23, 13)); await pass(t(23, 12, 50));
        assert.deepEqual(bodies(), ['Starts at 1:00 pm.']);
    } finally { alertGames.tuning.cardMs = 20000; events.stubs.eventsResponse = real; }
});

test('what is on screen: the account’s own players, not one that is paused, idle, or another’s', () => {
    const one = { owner: `user:${mark.id}`, warm: false, standby: false, paused: false, idleMs: 1000 };
    const on = more => alertGames.playing(String(mark.id), [{ ...one, ...more }]);
    assert.equal(on({}).length, 1);
    for (const more of [{ paused: true }, { idleMs: 2 * MIN }, { warm: true }, { standby: true }, { owner: `user:${anna.id}` }, { owner: null }]) assert.equal(on(more).length, 0, JSON.stringify(more));
});

test('Remind me: two hundred games at most', async () => {
    const start = Date.now() + 40 * DAY;
    for (let n = 1; n <= 201; n++) game(n, start + n * MIN);
    for (let n = 1; n <= 200; n++) assert.equal(alertGames.remind(mark.id, id(n), true), 'ok');
    assert.equal(alertGames.remind(mark.id, id(201), true), 'full');
    assert.equal((await call(mark, 'PUT', '/reminders', { gameId: id(201), on: true })).status, 409);
});

test('a reminder for a game that is over is forgotten; one for a game put off is kept, and counts', () => {
    const now = Date.now(), put = sqlite.getDb().prepare('INSERT INTO game_reminders (user_id, game_id, created_at) VALUES (?, ?, ?)'), left = () => sqlite.getDb().prepare('SELECT COUNT(*) n FROM game_reminders').get().n;
    for (let n = 1; n <= 199; n++) { game(n, now - DAY); put.run(String(mark.id), id(n), now - 2 * DAY); }
    game(200, now - 5 * DAY, { state: 'postponed' }); put.run(String(mark.id), id(200), now - 6 * DAY);
    game(201, now - HOUR); put.run(String(mark.id), id(201), now - DAY); // on now
    game(202, now + DAY);
    assert.equal(alertGames.remind(mark.id, id(202), true), 'ok');
    assert.equal(left(), 3);
    assert.deepEqual(alertGames.reminders(mark.id), [id(200), id(202)]);
    for (let n = 1; n <= 197; n++) put.run(String(mark.id), `espn:x:${n}`, now);
    game(203, now + DAY); assert.equal(alertGames.remind(mark.id, id(203), true), 'full');
});

test('#565: a reminder is still there for a game ESPN puts off hours after it was due', () => {
    const now = Date.now();
    game(1, now + HOUR);
    assert.equal(alertGames.remind(mark.id, id(1), true), 'ok');
    game(1, now - 4 * HOUR); // the start as ESPN still had it
    assert.deepEqual(alertGames.reminders(mark.id), [], 'begun, as far as anyone knows');
    game(1, now + 2 * HOUR, { at: now });
    assert.deepEqual(alertGames.reminders(mark.id), [id(1)]);
});

test('#561: quiet hours that begin while an alert is being written hold it', async () => {
    await listen();
    alertDevices.setPrefs(mark.id, { quietHours: { on: true, from: '22:00', to: '07:00' } });
    game(1, t(23, 22, 5)); on(1);
    let at = t(23, 21, 59);
    alertGames.stubs.cardsFor = async () => { at = t(23, 22, 1); return [...cards].map(([cardId, c]) => ({ id: cardId, ...c })); };
    await alerts.pass(() => at);
    assert.equal(at, t(23, 22, 1), 'its words were being made as the hours began');
    assert.deepEqual(asked, []);
});

// ---------------------------------------------------------------- the weekend
test('Friday at 6 pm: the favourites’ games to the end of Sunday, once; nothing to an account with none', async () => {
    device(anna, 2); follow(anna, AFL(['Essendon']));
    game(1, t(26, 14)); game(2, t(27, 23, 30), { b: 'Sydney Swans' }); game(3, t(28, 1)); game(4, t(26, 19), { a: 'Richmond' }); game(5, t(26, 20), { settled: false });
    await listen(t(25, 12));
    await pass(t(25, 17, 59)); assert.deepEqual(asked, []);
    await pass(t(25, 18)); await pass(t(25, 18, 1)); await pass(t(25, 21));
    assert.deepEqual(texts(), [{ title: 'Your sports this weekend', body: 'Geelong Cats v Carlton, Sat 2:00 pm and Geelong Cats v Sydney Swans, Sun 11:30 pm.' }]);
    assert.deepEqual(asked[0].body.pigtv, { kind: 'sportWeekend', count: 2, to: 'i1' });
});

// ---------------------------------------------------------------- the real Sport page
test('the real Sport page is asked for a due game’s channels, and the alert still goes when it cannot answer', async () => {
    alertGames.stubs.cardsFor = realCards; alertGames.stubs.onScreen = realScreen;
    const events = load('services/sportsEvents.mts');
    events.stubs.eventsResponse = async () => { throw new Error('down'); };
    await listen();
    game(1, t(23, 13)); await pass(t(23, 12, 50));
    assert.deepEqual(texts().map(x => x.body), ['Starts at 1:00 pm.']);
    assert.equal(asked[0].body.aps.category, 'GAME');
});

test('the real Sport page: a channel that lists the game gives Watch and Record', async () => {
    alertGames.stubs.cardsFor = realCards; alertGames.stubs.onScreen = realScreen;
    const store = load('services/sportsDashboard.mts').store(), now = Date.now(), start = now + 9 * MIN, nfl = 'espn:football/nfl:406';
    const team = (n, name) => ({ id: n, name, aliases: [name], logo: null });
    load('services/sportsEvents.mts').stubs.eventsResponse = async () => ({ body: Buffer.from(JSON.stringify({ events: [{ id: 'ev', league: 'NFL', title: 'Chiefs v Bills', kind: 'event', start, end: start + 3 * HOUR, live: false,
        channels: [{ sourceId: 1, id: 'pos_5', stableId: 's5', name: 'Secret HD', quality: 'HD', start: start - 5 * MIN, end: start + 3 * HOUR }] }] })) });
    follow(mark, [{ sport: load('services/sportCatalog.mts').sportOf('NFL'), leagues: ['NFL'], teams: ['Bills'] }]);
    alertDevices.setPrefs(mark.id, { quietHours: { on: false } });
    device(mark); await pass(now - MIN);
    store.ingest([{ id: nfl, league: 'NFL', title: 'Chiefs v Bills', start, end: null, session: null, circuit: null, competitors: [team('12', 'Chiefs'), team('2', 'Bills')], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } }], now - 1000);
    await pass(now);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].body.aps.category, 'GAME_WATCH_RECORD');
    assert.match(asked[0].body.aps.alert.body, /^Starts at [\d:]+ [ap]m\.$/);
});
