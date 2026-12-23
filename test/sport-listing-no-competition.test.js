const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #590: a listing that names both teams and no competition ("Hull City vs Arsenal", its category only "Sports") was booked by
// a recording rule, while the game's card, its league page and Coming up said no channel had it. So was "Perth.S v Melbourne.S".
const sandbox = serverSandbox('no-competition');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
load('services/recordingEngine.mts')._setPrepareQueue(false);
const events = load('services/sportsEvents.mts'), dashboard = load('services/sportsDashboard.mts'), front = load('services/sportFront.mts');
const rules = load('services/recordingRules.mts'), prefs = load('services/sportPagePrefs.mts'), league = load('services/sportPageLeague.mts');

const M = 60e3, H = 60 * M, NOW = Math.floor(Date.now() / H) * H;
let source, user, cards;
const log = console.log, warn = console.warn;
const side = name => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = (n, l, source, start, a, b, state = 'scheduled') => ({ id: `espn:${source}:${n}`, league: l, start, end: null, title: `${a} v ${b}`, session: null, circuit: null,
    format: l === 'BBL' ? 't20' : null, competitors: [side(a), side(b)], snapshot: { state, progress: {}, scores: null, situation: null } });
const GAMES = [
    game(1, 'EPL', 'soccer/eng.1', NOW + 20 * H, 'Hull City', 'Arsenal'),
    game(2, 'EPL', 'soccer/eng.1', NOW + 20 * H, 'Fulham', 'Chelsea'),
    game(3, 'BBL', 'cricket/8044', NOW + 22 * H, 'Perth Scorchers', 'Melbourne Stars'),
    game(4, 'EPL', 'soccer/eng.1', NOW + 26 * H, 'Everton', 'Liverpool'), // the same clubs, men and women, at one time
    game(5, "Women's Super League", 'soccer/eng.w.1', NOW + 26 * H, 'Everton', 'Liverpool'),
    game(6, 'EPL', 'soccer/eng.1', NOW + 30 * H, 'Burnley', 'Leeds United'),
    game(7, 'EPL', 'soccer/eng.1', NOW - 130 * M, 'Brentford', 'Wolves', 'live'),
    game(8, 'EPL', 'soccer/eng.1', NOW + 40 * H, 'Aston Villa', 'Brighton')
];
const STORED = game(9, "Women's Super League", 'soccer/eng.w.1', NOW + 39 * H, 'Aston Villa', 'Brighton'); // in the season store, not on the scores list
const LISTINGS = [
    ['a', NOW + 20 * H, 2.5, 'Hull City vs Arsenal'],
    ['b', NOW + 20 * H, 2.5, 'Premier League: Fulham v Chelsea'],
    ['c', NOW + 22 * H - 5 * M, 3, 'Live BBL Perth.S v Melbourne.S'],
    ['a', NOW + 26 * H, 2.5, 'Everton vs Liverpool'],
    ['a', NOW + 34 * H, 2.5, 'Burnley vs Leeds United'], // four hours late: a repeat
    ['b', NOW + 30 * H, 2.5, 'Burnley U21 vs Leeds United U21'],
    ['a', NOW + 39 * H, 2, 'Aston Villa vs Brighton'], // the women's
    ['c', NOW - 130 * M, 2, 'Brentford vs Wolves'] // over its slot by ten minutes, and still being played
];

before(async () => {
    console.log = console.warn = () => {};
    load('db/recordingsDb.mts').initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'P', url: 'http://provider.invalid/l.m3u' });
    const d = sqlite.getDb();
    for (const [i, c] of ['a', 'b', 'c'].entries()) d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_${i}`, source.id, `pos_${i}`, c, i, c, c);
    const add = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags) VALUES (?, ?, ?, ?, ?, '["Sports"]', 8)`);
    for (const [c, start, hours, title] of LISTINGS) add.run(c, source.id, start, start + hours * H, title);
    user = await db.users.create({ username: 'mark', role: 'admin' });
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL', "Women's Super League"], teams: ['Arsenal'] }, { sport: 'Cricket', leagues: ['BBL'], teams: [] }] });
    dashboard.store().ingest(GAMES, NOW - 100e3); // past the score delay
    const official = load('services/officialGames.mts'), d2 = official.getDb();
    official.take(d2, [official.factOf(STORED, official.nextRead(d2), true)], NOW - 100e3);
    const answer = await front.front({ userId: user.id, now: NOW, events: () => events.eventsResponse({ reach: true, userId: user.id, now: NOW }),
        ended: leagues => events.endedEvents({ leagues, userId: user.id, now: NOW }) });
    cards = new Map(answer.games.map(g => [g.id.split(':').at(-1), g]));
});
after(() => {
    console.log = log; console.warn = warn;
    events.shutdown();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
const on = n => (cards.get(String(n))?.channels || []).map(c => c.name);

test('a card has the channel of a listing that names its teams and no competition, as a recording rule does', async () => {
    assert.equal(rules.create({ kind: 'team', sport: 'Football', match: 'Arsenal' }, user.id).error, undefined);
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(sqlite.getDb().prepare('SELECT sport_game_id g FROM scheduled_recordings').all().map(r => r.g), ['espn:soccer/eng.1:1']);
    assert.deepEqual(on(1), ['a']);
    assert.equal(cards.get('1').availability, 'matched');
    assert.deepEqual(on(2), ['b']);
});

test('"Perth.S v Melbourne.S" is the Scorchers and the Stars', () => assert.deepEqual(on(3), ['c']));

test("a men's card never takes the listing of a women's game that only the season store has", () => {
    assert.ok(cards.has('8'));
    assert.deepEqual(on(8), []);
});

test('"Record when listed" on one game never books another competition\'s listing', async () => {
    for (const n of [2, 8]) assert.equal(rules.create({ kind: 'game', gameId: GAMES.find(g => g.id.endsWith(`:${n}`)).id }, user.id).error, undefined);
    await rules.evaluate({ now: NOW, fresh: true });
    const booked = sqlite.getDb().prepare('SELECT sport_game_id g FROM scheduled_recordings').all().map(r => r.g);
    assert.ok(booked.includes('espn:soccer/eng.1:2'), 'its own is booked');
    assert.ok(!booked.includes('espn:soccer/eng.1:8'));
});

test('a listing two games fit, a youth side and a repeat hours later give a card no channel', () => {
    assert.deepEqual([on(4), on(5), on(6)], [[], [], []]);
});

test('the league page has it too, and only for its own league', async () => {
    const read = l => events.leagueEvents({ league: l, from: NOW, to: NOW + 48 * H, userId: user.id, now: NOW });
    const own = await read('EPL'), found = league.channelsForGames(GAMES.filter(g => g.league === 'EPL'), own, { now: NOW, observedAt: NOW });
    assert.deepEqual([...found].map(([id, ch]) => [id.split(':').at(-1), ch.map(c => c.name)]).sort(), [['1', ['a']], ['2', ['b']]]);
    assert.ok(own.every(e => e.league === 'EPL'));
    assert.ok(!(await read("Women's Super League")).length);
});

test('a game played past its slot keeps such a channel, on its card and in the event list', async () => {
    assert.deepEqual(cards.get('7').channels.map(c => [c.name, c.overrun]), [['c', true]]);
    const list = JSON.parse((await events.eventsResponse({ userId: user.id, now: NOW, pastSlot: true })).body).events;
    assert.ok(list.some(e => e.title === 'Brentford v Wolves' && e.live && e.end > NOW));
});
