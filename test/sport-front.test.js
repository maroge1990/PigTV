const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const express = require('express');
const { setLegacyFollows } = require('./helpers/legacyFollows');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0381 (D-39): GET /api/sports/front (the Sport front page, "Blend 1"), the household's followed sports and teams
// (sportPagePrefs), and the score collector on by default with the legacy dashboard routes still opt-in.
const sandbox = serverSandbox('sport-front');
const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const load = p => require(path.join(sandbox, 'server', p));
process.env.JWT_SECRET = 'test-only-sport-front-key-at-least-32-characters';
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
// A zone where it is mid-morning now, so every game below (from 5 h before to 3 h after now) is on today's date.
const H = 3600000, MIN = 60000;
let offset = 10 - new Date().getUTCHours(); // UTC+offset, from -12 to +14 (Etc/GMT-14 is the furthest east)
if (offset < -12) offset += 24;
process.env.TZ = offset === 0 ? 'Etc/GMT' : `Etc/GMT${offset > 0 ? '-' : '+'}${Math.abs(offset)}`;
const auth = load('auth.mts'), db = load('db.mts'), dashboard = load('services/sportsDashboard.mts');
let server, base, token, viewer, guideEvents = [];

before(async () => {
    // #193 (D-41): the server's owner (its first admin) takes over the household's follows; other accounts start empty.
    token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    viewer = auth.generateToken(await db.users.create({ username: 'viewer', role: 'viewer' }));
    // As the real one: the events that start within the asked span (C-I's `hours`, at most 72; `reach`: as far as the guide).
    load('services/sportsEvents.mts').stubs.eventsResponse= async (opts = {}) => {
        const span = (opts.reach ? 8 * 24 : Math.min(72, Number(opts.hours) || 6)) * H, at = opts.now ?? Date.now();
        return { body: Buffer.from(JSON.stringify({ events: guideEvents.filter(e => e.start < at + span) })) };
    };
    load('db/recordingsDb.mts').initSchema();
    const app = express(); app.use(express.json());
    app.use('/api/info', load('routes/info.mts').default);
    app.use('/api/sports', load('routes/sports.mts').default);
    server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', err => err ? reject(err) : resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    dashboard.stop();
    load('services/sportsEvents.mts').shutdown();
    if (server?.listening) await new Promise(r => server.close(r));
    load('db/sqlite.mts').getDb().close();
    removeSandbox(sandbox);
});
async function call(url, body, as = token) {
    const r = await fetch(base + url, { method: body ? 'PUT' : 'GET',
        headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: r.status, cache: r.headers.get('cache-control'), body: parsed };
}
const sql = () => load('db/sqlite.mts').getDb();
// 1161: what the account follows is set in the retired C-P shape, saved through C-U (helpers/legacyFollows.js)
const legacyFollows = (patch) => setLegacyFollows(call, league => load('services/sportCatalog.mts').sportOf(league), patch);
function clearGames() { dashboard.store(); sql().prepare('DELETE FROM sports_score_history').run(); sql().prepare('DELETE FROM sports_dashboard_catalog').run(); }
function removeGame(id) { sql().prepare('DELETE FROM sports_score_history WHERE game_id = ?').run(id); sql().prepare('DELETE FROM sports_dashboard_catalog WHERE id = ?').run(id); }
const packers = { id: '9', name: 'Packers', aliases: ['Green Bay Packers', 'Packers', 'GB'], logo: '/api/logo/espn-gb' }; // as the logo cache hands it out
const team = (id, name) => ({ id, name, aliases: [name], logo: null });
const game = (id, league, start, competitors, snapshot, extra = {}) => ({ id, league, title: competitors.map(c => c.name).join(' v ') || 'Mexico City Grand Prix',
    start, end: null, session: league === 'F1' ? 'Race' : null, circuit: null, competitors, snapshot, ...extra });
const live = (scores = ['7', '3']) => ({ state: 'live', progress: { clock: '5:00', period: 2 }, scores, situation: { down: 3 } });
const scheduled = { state: 'scheduled', progress: {}, scores: null, situation: null };
const front = async () => { const r = await call('/api/sports/front'); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.match(r.cache, /private.*no-store/); return r.body; };

test('prefs: the owner\'s migrated once from the household\'s; another account starts empty', async () => {
    // The 0381 household store (meta sport_page_prefs), what the owner takes over.
    sql().prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('sport_page_prefs', ?)`)
        .run(JSON.stringify({ sports: ['NFL', 'F1'], teams: { NFL: ['Green Bay Packers'] } }));
    const got = (await call('/api/sports/pages/preferences')).body;
    assert.deepEqual(got.sports, ['NFL', 'F1']);
    assert.deepEqual(got.teams, { NFL: ['Green Bay Packers'] });
    assert.equal(got.following.NFL, 'Green Bay Packers');
    assert.deepEqual((await call('/api/sports/pages/preferences', null, viewer)).body,
        { spoilerFree: false, sports: [], teams: {}, following: { F1: null, NFL: null } }, 'only the owner takes over the household\'s');
    assert.deepEqual((await call('/api/sports/front', null, viewer)).body.sports, []);
    // Written back once: a later change to the household's does not re-migrate.
    sql().prepare(`DELETE FROM meta WHERE key = 'sport_page_prefs'`).run();
    assert.deepEqual((await call('/api/sports/pages/preferences')).body.sports, ['NFL', 'F1']);
    assert.ok(load('services/sportsFixtures.mts').neededLeagues().has('NFL'), 'the collector fetches what the household follows');
});

test('front: shape, rails in the household order, a followed team live leads (follow-live)', async () => {
    clearGames();
    const now = Date.now();
    dashboard.store().ingest([
        game('espn:football/nfl:401', 'NFL', now - H, [packers, team('3', 'Bears')], live()),
        game('espn:basketball/nba:1', 'NBA', now - 30 * MIN, [team('1', 'Lakers'), team('2', 'Celtics')], live(['50', '48'])),
        game('espn:racing/f1:1', 'F1', now + 2 * H, [], scheduled),
        game('espn:football/nfl:406', 'NFL', now + 55 * MIN, [team('12', 'Chiefs'), team('2', 'Bills')], scheduled)
    ], now - 100000);
    // A final from earlier today: seen live, then finished three hours ago.
    const final = s => game('espn:football/nfl:405', 'NFL', now - 5 * H, [packers, team('16', 'Vikings')], s);
    dashboard.store().ingest([final(live(['14', '10']))], now - 4 * H);
    dashboard.store().ingest([final({ state: 'finished', progress: { clock: '0:00', period: 4 }, scores: ['27', '20'], situation: null })], now - 3 * H);
    guideEvents = [
        { id: 'ev-kc', league: 'NFL', title: 'Chiefs v Bills', kind: 'event', start: now + 55 * MIN, end: now + 4 * H, live: false,
            channels: [{ sourceId: 1, id: 'pos_5', stableId: 's5', name: 'ESPN HD', quality: 'HD', start: now + 50 * MIN, end: now + 4 * H + 5 * MIN }] },
        { id: 'ev-cricket', league: 'Cricket', title: 'Australia v India - 1st ODI', kind: 'event', start: now - 2 * H, end: now + 5 * H, live: true,
            channels: [{ sourceId: 1, id: 'pos_6', stableId: 's6', name: 'Fox Cricket', quality: 'HD', start: now - 2 * H, end: now + 5 * H }] }
    ];
    try {
        assert.equal((await legacyFollows({ sports: ['F1', 'NFL', 'NBA', 'Cricket'],
            teams: { F1: ['Oscar Piastri'], NFL: ['Green Bay Packers'] } })).status, 200);
        const f = await front();
        assert.equal(f.scores, 'fresh');
        assert.deepEqual(f.hero, { reason: 'follow-live', followIndex: 0, gameId: 'espn:football/nfl:401' }, 'the live follow, now first (0427)');
        assert.deepEqual(f.rails.map(r => r.league), ['NFL', 'NBA', 'F1', 'Cricket'], 'leagues with a game on now first (D-41)');
        assert.deepEqual(f.rails.map(r => r.gameIds), [['espn:football/nfl:401', 'espn:football/nfl:405', 'espn:football/nfl:406'],
            ['espn:basketball/nba:1'], ['espn:racing/f1:1'], []],
            'a guide listing without a fixture game makes no card (#194, D-41)');
        assert.deepEqual(f.follows.map(x => [x.league, x.name, x.state, x.gameId]),
            [['NFL', 'Green Bay Packers', 'live', 'espn:football/nfl:401'], ['F1', 'Oscar Piastri', 'next', 'espn:racing/f1:1']],
            'a follow playing now first, then the account\'s order (0427, D-43)');
        assert.equal(f.follows[1].logo, null, 'a driver has no logo');
        assert.equal(f.follows[0].logo, '/api/logo/espn-gb', 'the matching competitor\'s logo, through the logo cache');
        assert.deepEqual(f.sports.map(s => [s.league, s.live, s.line]), [['NFL', 1, 'live'], ['NBA', 1, 'live'], ['F1', 0, 'next'], ['Cricket', 0, 'quiet']],
            'leagues playing now first, each part in the account\'s order (0427, D-43)');
        assert.deepEqual(f.sports[2].next, { gameId: 'espn:racing/f1:1', start: f.games.find(g => g.id === 'espn:racing/f1:1').start });
        assert.deepEqual(f.sports[0].next, { gameId: 'espn:football/nfl:406', start: now + 55 * MIN });
        const byId = Object.fromEntries(f.games.map(g => [g.id, g]));
        assert.equal(byId['espn:football/nfl:401'].followed, true);
        assert.equal(byId['espn:racing/f1:1'].followed, true, 'a followed driver races in every session');
        assert.equal(byId['espn:basketball/nba:1'].followed, false);
        assert.equal(byId['espn:football/nfl:405'].status, 'finished');
        assert.deepEqual(byId['espn:football/nfl:405'].scores, ['27', '20']);
        assert.deepEqual(byId['espn:football/nfl:406'].channels.map(c => [c.start, c.end]), [[now + 50 * MIN, now + 4 * H + 5 * MIN]]);
        assert.equal(f.games.length, 5);
        assert.equal(f.followMatches, undefined, 'internal matching stays internal');
        // The Apple client's tests decode this real answer (PigTV-Swift PigTVTests/Fixtures/sport-front-0381.json).
        if (process.env.PIGTV_WRITE_FIXTURES === '1') fs.writeFileSync(path.join(__dirname, 'fixtures', 'sport-front-0381.json'), JSON.stringify(f, null, 2) + '\n');
    } finally { guideEvents = []; }
});

test('front: hero falls back to a live followed sport (league-live), then the next followed game (follow-next)', async () => {
    const now = Date.now();
    for (const id of ['espn:football/nfl:401', 'espn:football/nfl:405', 'espn:football/nfl:406']) removeGame(id);
    await legacyFollows({ teams: { F1: [] } }); // the driver would make every F1 session a followed one
    dashboard.store().ingest([
        game('espn:racing/f1:2', 'F1', now - 20 * MIN, [], live(null)),
        game('espn:football/nfl:402', 'NFL', now + 3 * H, [packers, team('8', 'Lions')], scheduled)
    ], now - 100000);
    let f = await front();
    assert.deepEqual(f.hero, { reason: 'league-live', followIndex: null, gameId: 'espn:racing/f1:2' });
    assert.deepEqual(f.follows.map(x => [x.name, x.state]), [['Green Bay Packers', 'next']]);
    removeGame('espn:racing/f1:2'); removeGame('espn:basketball/nba:1');
    f = await front();
    assert.deepEqual(f.hero, { reason: 'follow-next', followIndex: 0, gameId: 'espn:football/nfl:402' });
});

test('front: today\'s final stays with its result; spoiler-free hides scores and keeps neutral progress', async () => {
    const now = Date.now();
    const id = 'espn:football/nfl:403', g = s => game(id, 'NFL', now - 5 * H, [packers, team('8', 'Lions')], s);
    dashboard.store().ingest([g(live(['14', '10']))], now - 4 * H);
    dashboard.store().ingest([g({ state: 'finished', progress: { clock: '0:00', period: 4 }, scores: ['24', '17'], situation: { lastPlay: 'Kneel' } })], now - 3 * H);
    let f = await front();
    let card = f.games.find(c => c.id === id);
    assert.ok(card, 'a final from three hours ago is still on the front page');
    assert.equal(card.status, 'finished');
    assert.deepEqual(card.scores, ['24', '17']);
    assert.deepEqual(f.rails.find(r => r.league === 'NFL').gameIds, [id, 'espn:football/nfl:402'], 'finals before what is next');
    await legacyFollows({ spoilerFree: true });
    f = await front();
    card = f.games.find(c => c.id === id);
    assert.equal(f.spoilerFree, true);
    assert.equal(card.scores, undefined);
    assert.equal(card.situation, undefined);
    assert.deepEqual(card.progress, { clock: '0:00', period: 4 });
    await legacyFollows({ spoilerFree: false });
});

test('front: each channel carries its own airing start and end', async () => {
    const now = Date.now();
    const id = 'espn:football/nfl:404';
    dashboard.store().ingest([game(id, 'NFL', now - 30 * MIN, [packers, team('3', 'Bears')], live())], now - 100000);
    guideEvents = [{ id: 'ev-gb', league: 'NFL', title: 'Packers v Bears', kind: 'event', start: now - 30 * MIN, end: now + 3 * H, live: true,
        channels: [{ sourceId: 1, id: 'pos_3', stableId: 's3', name: 'Fox HD', quality: 'HD', start: now - 35 * MIN, end: now + 3 * H + 5 * MIN, url: 'http://provider.invalid/x' }] }];
    const card = (await front()).games.find(c => c.id === id);
    assert.equal(card.channels.length, 1);
    assert.equal(card.channels[0].start, now - 35 * MIN);
    assert.equal(card.channels[0].end, now + 3 * H + 5 * MIN);
    assert.equal(card.channels[0].url, undefined);
    guideEvents = [];
});

// #194 (D-41): Mark saw one game twice, its fixture card and a card made from a guide listing the join could not match.
test('front: a guide listing the join cannot match never becomes a second card of the same game', async () => {
    const now = Date.now();
    const id = 'espn:football/nfl:408';
    removeGame('espn:football/nfl:404'); // the previous test's game
    dashboard.store().ingest([game(id, 'NFL', now - 30 * MIN, [packers, team('3', 'Bears')], live())], now - 100000);
    guideEvents = [{ id: 'ev-gb-odd', league: 'NFL', title: 'NFL Football: Green Bay at Chicago', kind: 'event', start: now - 30 * MIN,
        end: now + 3 * H, live: true, channels: [{ sourceId: 1, id: 'pos_9', stableId: 's9', name: 'ESPN2', quality: 'HD', start: now - 30 * MIN, end: now + 3 * H }] }];
    try {
        const f = await front();
        assert.deepEqual(f.games.filter(g => g.league === 'NFL' && g.status === 'live').map(g => g.id), [id], 'one card: the fixture\'s');
        assert.equal(f.games.some(g => g.id.startsWith('guide:')), false);
        assert.deepEqual(f.games.find(g => g.id === id).channels, [], 'an unmatched airing adds no channel ("No TV listing found")');
    } finally { guideEvents = []; removeGame(id); }
});

// #191 (0386): a live game past its guide slot keeps its channel on the front page, its end rolled on (sportOverrun.mts).
test('front: a live game whose only airing ended 30 min ago keeps its channel, overrun, end now + 10 min, and Watch', async () => {
    const now = Date.now();
    const id = 'espn:football/nfl:407';
    dashboard.store().ingest([game(id, 'NFL', now - 3.5 * H, [packers, team('3', 'Bears')], live())], now - 100000);
    const events = load('services/sportsEvents.mts'), asked = [];
    const realEnded = events.stubs.endedEvents;
    events.stubs.endedEvents = async ({ leagues }) => { asked.push([...leagues].sort()); return [{ id: 'ev-gb-ended', league: 'NFL', title: 'Packers v Bears',
        kind: 'event', start: now - 3.5 * H, end: now - 30 * MIN, live: false,
        channels: [{ sourceId: 1, id: 'pos_3', stableId: 's3', name: 'Fox HD', quality: 'HD', start: now - 3.5 * H, end: now - 30 * MIN }] }]; };
    try {
        const before = Date.now();
        const card = (await front()).games.find(c => c.id === id);
        assert.ok(asked.length && asked[0].includes('NFL'), 'asked for the followed sports\' ended airings');
        assert.equal(card.status, 'live');
        assert.equal(card.canWatch, true);
        assert.equal(card.broadcastStatus, 'on-tv');
        assert.equal(card.channels.length, 1);
        const c = card.channels[0];
        assert.deepEqual([c.stableId, c.start, c.overrun], ['s3', now - 3.5 * H, true]);
        assert.ok(c.end >= before + 10 * MIN && c.end <= Date.now() + 10 * MIN, `end ${c.end - before} ms after the request`);
    } finally { events.stubs.endedEvents = realEnded; removeGame(id); }
});

test('front: no fixture games, one guide listing on now: scores unavailable, no card and no hero (#194, D-41)', async () => {
    clearGames();
    const now = Date.now();
    await legacyFollows({ sports: ['F1', 'NFL', 'AFL'] });
    guideEvents = [{ id: 'ev-afl', league: 'AFL', title: 'Cats v Swans', kind: 'event', start: now - 30 * MIN, end: now + H, live: true,
        channels: [{ sourceId: 1, id: 'pos_4', stableId: 's4', name: 'Seven', quality: 'HD', start: now - 30 * MIN, end: now + H }] }];
    const f = await front();
    assert.equal(f.scores, 'unavailable');
    assert.deepEqual(f.hero, { reason: 'none', followIndex: null, gameId: null });
    assert.deepEqual(f.rails.find(r => r.league === 'AFL').gameIds, []);
    assert.deepEqual(f.games, []);
    guideEvents = [];
    await legacyFollows({ sports: [] });
    const empty = await front();
    assert.deepEqual(empty, { now: empty.now, timezone: process.env.TZ, spoilerFree: false, scores: 'unavailable',
        sportOrder: load('services/sportFront.mts').sportOrderOf([]), sections: [], more: [], sports: [], follows: [], hero: { reason: 'none', followIndex: null, gameId: null }, rails: [], games: [] });
});

test('front: a followed team\'s game tomorrow is its sport\'s next and leads with nothing live', async () => {
    clearGames();
    const now = Date.now(), id = 'espn:football/nfl:420';
    await legacyFollows({ sports: ['NFL'], teams: { NFL: ['Green Bay Packers'] } });
    dashboard.store().ingest([game(id, 'NFL', now + 20 * H, [packers, team('8', 'Lions')], scheduled)], now - 100000);
    const f = await front();
    assert.deepEqual(f.games.map(g => g.id), [id], 'tomorrow\'s fixture is on the front page (0382)');
    assert.deepEqual(f.sports[0].next, { gameId: id, start: now + 20 * H });
    assert.deepEqual([f.follows[0].state, f.follows[0].gameId], ['next', id]);
    assert.deepEqual(f.hero, { reason: 'follow-next', followIndex: 0, gameId: id });
    clearGames();
});

test('front: #218: a followed team with nothing within 72 hours reads its next round\'s game (nextRound, no channels)', async () => {
    clearGames();
    const now = Date.now(), id = 'espn:football/nfl:430', other = 'espn:football/nfl:431';
    await legacyFollows({ sports: ['NFL'], teams: { NFL: ['Green Bay Packers'] } });
    dashboard.store().ingest([game(id, 'NFL', now + 5 * 24 * H, [packers, team('8', 'Lions')], scheduled),
        game(other, 'NFL', now + 4 * 24 * H, [team('12', 'Chiefs'), team('2', 'Bills')], scheduled)], now - 100000);
    const f = await front();
    assert.deepEqual(f.games.map(g => [g.id, g.nextRound, g.channels]), [[other, true, []], [id, true, []]]);
    assert.deepEqual(f.rails[0].gameIds, [other, id]);
    assert.deepEqual(f.sports[0].next, { gameId: other, start: now + 4 * 24 * H });
    assert.deepEqual([f.follows[0].state, f.follows[0].gameId, f.follows[0].start], ['next', id, now + 5 * 24 * H]);
    clearGames();
});

// Mark (4 Nov): the Cardinals' next game, 4.5 days ahead, said "No TV listing found" though ten channels in the guide
// (which runs a week) listed it: the front page asked for 72 hours of listings. A followed game reads them as far ahead
// as the guide goes.
test('front: a followed team\'s game 4.5 days ahead shows the channels its guide already lists', async () => {
    clearGames();
    const now = Date.now(), id = 'espn:football/nfl:432';
    await legacyFollows({ sports: ['NFL'], teams: { NFL: ['Green Bay Packers'] } });
    const start = now + 108 * H;
    dashboard.store().ingest([game(id, 'NFL', start, [packers, team('8', 'Lions')], scheduled)], now - 100000);
    guideEvents = [{ id: 'ev-far', league: 'NFL', title: 'Lions v Packers', kind: 'event', start, end: start + 3 * H, live: false,
        channels: [{ sourceId: 1, id: 'pos_9', stableId: 's9', name: 'KSAZ', quality: 'HD', start, end: start + 3 * H }] }];
    const card = (await front()).games.find(c => c.id === id);
    assert.ok(card, 'the followed team\'s next game');
    assert.deepEqual(card.channels.map(c => c.name), ['KSAZ']);
    guideEvents = [];
    clearGames();
});

// #234: a game Record was chosen for before the guide lists it says so on its card (recordWhenListed), until scheduled.
test('front: #234: a game waiting for its listing to be recorded carries recordWhenListed', async () => {
    clearGames();
    const now = Date.now(), id = 'espn:football/nfl:433';
    await legacyFollows({ sports: ['NFL'], teams: { NFL: ['Green Bay Packers'] } });
    dashboard.store().ingest([game(id, 'NFL', now + 100 * H, [packers, team('8', 'Lions')], scheduled)], now - 100000);
    const rules = load('services/recordingRules.mts');
    const made = rules.create({ kind: 'game', gameId: id }, null);
    assert.ok(made.rule, JSON.stringify(made));
    const card = (await front()).games.find(c => c.id === id);
    assert.deepEqual(card.recordWhenListed, { ruleId: made.rule.id });
    // 1043 (Codex fix check): by the rule's waiting: once it has acted (the viewer cancelled what it made), not again
    const sqlite = require(path.join(sandbox, 'server', 'db/sqlite.mts'));
    sqlite.getDb().prepare('INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, ?)').run(made.rule.id, `game:${id}`, null, now);
    assert.equal((await front()).games.find(c => c.id === id).recordWhenListed, undefined, 'acted on: not waiting');
    rules.remove(made.rule.id);
    assert.equal((await front()).games.find(c => c.id === id).recordWhenListed, undefined);
    clearGames();
});

// #195 (D-41, D-42): an International group shows tournaments in full, and qualifiers and friendlies only for followed
// nations; everything when the account follows none of its nations.
test('front: Internationals: a followed nation narrows qualifiers and friendlies to its own; tournaments stay; none followed shows all', async () => {
    clearGames();
    const now = Date.now();
    sql().prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run('Internationals',
        JSON.stringify([{ displayName: 'Australia', abbreviation: 'AUS' }, { displayName: 'England' }, { displayName: 'Japan' }]), now);
    dashboard.store().ingest([
        game('espn:soccer/fifa.worldq.afc:1', 'Internationals', now + H, [team('628', 'Australia'), team('627', 'Japan')], scheduled),
        game('espn:soccer/fifa.friendly:2', 'Internationals', now + 2 * H, [team('448', 'England'), team('580', 'Wales')], scheduled),
        game('espn:soccer/fifa.world:3', 'Internationals', now + 3 * H, [team('205', 'Brazil'), team('478', 'France')], scheduled)
    ], now - 100000);
    const ids = async () => (await front()).games.map(g => g.id).sort();
    await call('/api/sports/follows', { sports: [{ sport: 'Football', leagues: ['Internationals'], teams: ['Australia'] }] });
    assert.deepEqual(await ids(), ['espn:soccer/fifa.world:3', 'espn:soccer/fifa.worldq.afc:1'], 'Australia\'s qualifier and the World Cup, not England v Wales');
    await call('/api/sports/follows', { sports: [{ sport: 'Football', leagues: ['Internationals'], teams: ['Arsenal'] }] });
    assert.equal((await ids()).length, 3, 'no followed nation: every game');
    clearGames();
});

test('#546: front and the Cricket page: following Australia keeps other nations\' tours out though Australia plays no match for days, women\'s too', async () => {
    clearGames();
    const now = Date.now(), tour = 'Oman tour of Nepal', icc = 'ICC Cricket World Cup League 2';
    const match = (n, league, days, sides, competition) => ({ ...game(`espn:cricket/${n}:${n}`, league, now + days * 24 * H + H, sides.map(([id, name]) => team(id, name)), scheduled), competition, format: 'odi' });
    for (const [league, w] of [['Cricket', ''], ["Women's Cricket", ' Women']]) {
        clearGames();
        // as the collector keeps it: only who plays in the next three days
        sql().prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run(league, JSON.stringify([{ id: '33', displayName: `Nepal${w}` }, { id: '37', displayName: `Oman${w}` }]), now);
        const games = [match(9101, league, 0, [['33', `Nepal${w}`], ['37', `Oman${w}`]], tour), match(9102, league, 0, [['33', `Nepal${w}`], ['37', `Oman${w}`]], icc),
            match(9103, league, 10, [['2', `Australia${w}`], ['1', `England${w}`]], 'The Ashes')];
        dashboard.store().ingest(games, now - 100000);
        const ids = async () => (await front()).games.map(g => g.id.split(':').pop()).sort();
        const follow = teams => call('/api/sports/follows', { sports: [{ sport: 'Cricket', leagues: [league], teams }] });
        await follow(['Australia']);
        assert.deepEqual((await ids()).filter(id => id !== '9103'), ['9102'], `${league}: the ICC event alone`);
        dashboard.store().ingest([match(9104, league, 0, [['2', `Australia${w}`], ['37', `Oman${w}`]], tour)], now - 90000);
        assert.deepEqual((await ids()).filter(id => id !== '9103'), ['9102', '9104'], `${league}: and Australia's own`);
        await follow(['Sydney Sixers']);
        assert.deepEqual((await ids()).filter(id => id !== '9103'), ['9101', '9102', '9104'], `${league}: no nation followed`);
    }
    clearGames();
});

test('arrange: between live followed cards the one closest to finishing leads, by its end or the league\'s typical length', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.now();
    const card = (id, league, start, extra) => ({ id, league, start, end: null, status: 'live', followed: true, freshness: 'fresh',
        competitors: [], channels: [], canWatch: true, ...extra });
    const prefs = { spoilerFree: false, sports: [{ sport: 'Cricket', leagues: ['Cricket'], teams: ['Australia'] },
        { sport: 'American football', leagues: ['NFL'], teams: ['Green Bay Packers'] }] };
    const respond = games => ({ now, timezone: 'Etc/GMT', games, followMatches: {
        'espn:cricket/1:1': [{ name: 'Australia', competitor: null }], 'espn:football/nfl:9': [{ name: 'Green Bay Packers', competitor: null }] } });
    const testMatch = card('espn:cricket/1:1', 'Cricket', now - 6 * H, { format: 'test' });
    let f = arrange(respond([testMatch, card('espn:football/nfl:9', 'NFL', now - 3 * H, { end: now + 10 * MIN })]), prefs);
    assert.deepEqual(f.hero, { reason: 'follow-live', followIndex: 1, gameId: 'espn:football/nfl:9' });
    f = arrange(respond([testMatch, card('espn:football/nfl:9', 'NFL', now - 3 * H)]), prefs);
    assert.equal(f.hero.gameId, 'espn:football/nfl:9', 'NFL (3.25 h) before a Test (120 h) without an end on either');
});

test('arrange: a team followed in a sport is one follow across its leagues, and every tile and rail names its sport (#193)', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.now();
    const card = (id, league, start, status) => ({ id, league, start, end: null, status, followed: true, freshness: 'fresh',
        competitors: [{ name: 'Arsenal', logo: '/api/logo/ars' }, { name: 'Other', logo: null }], channels: [], canWatch: false });
    const prefs = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'UEFA'], teams: ['Arsenal'] }] };
    const games = [card('espn:soccer/eng.1:1', 'EPL', now + 5 * H, 'scheduled'), card('espn:soccer/uefa.champions:2', 'UEFA', now + 2 * H, 'scheduled')];
    const followMatches = Object.fromEntries(games.map(g => [g.id, [{ name: 'Arsenal', competitor: 0 }]]));
    const f = arrange({ now, timezone: 'Etc/GMT', games, followMatches }, prefs);
    assert.deepEqual(f.follows, [{ league: 'UEFA', sport: 'Football', name: 'Arsenal', logo: '/api/logo/ars', competitionLogo: null, state: 'next',
        gameId: 'espn:soccer/uefa.champions:2', start: now + 2 * H }], 'one follow, its next game in either league');
    assert.deepEqual(f.sports.map(s => [s.league, s.sport]), [['EPL', 'Football'], ['UEFA', 'Football']]);
    assert.deepEqual(f.rails.map(r => [r.league, r.sport]), [['EPL', 'Football'], ['UEFA', 'Football']]);
    // A league with a game on now moves to the top of the rails (D-41 point 10) and, since 0427 (D-43), of `sports`.
    const onNow = arrange({ now, timezone: 'Etc/GMT', followMatches, games: [games[0], { ...games[1], status: 'live' }] },
        { ...prefs, sports: [{ sport: 'Football', leagues: ['EPL', 'UEFA'], teams: [] }] });
    assert.deepEqual(onNow.rails.map(r => r.league), ['UEFA', 'EPL']);
    assert.deepEqual(onNow.sports.map(r => r.league), ['UEFA', 'EPL']);
    assert.deepEqual(f.hero, { reason: 'follow-next', followIndex: 0, gameId: 'espn:soccer/uefa.champions:2' });
});

test('0427 (D-43 points 3 and 5): sports keep the account\'s order and follows theirs while playing, with what plays now (live, break, suspended, on air) first', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.now();
    const card = (id, league, status, extra) => ({ id, league, start: now - H, end: null, status, followed: true, freshness: 'fresh',
        competitors: [], channels: [], canWatch: false, ...extra });
    const prefs = { spoilerFree: false, sports: [
        { sport: 'Australian football', leagues: ['AFL'], teams: ['Carlton'] },
        { sport: 'Basketball', leagues: ['NBA', 'NBL'], teams: ['Boston Celtics', 'Melbourne United'] },
        { sport: 'Tennis', leagues: ['ATP Tour'], teams: ['Jannik Sinner'] },
        { sport: 'Golf', leagues: ['PGA Tour'], teams: ['Scottie Scheffler'] },
        { sport: 'American football', leagues: ['NFL'], teams: ['Green Bay Packers'] }] };
    const games = [card('espn:afl:1', 'AFL', 'scheduled', { start: now + 5 * H }),
        card('espn:nba:1', 'NBA', 'suspended'), card('espn:nbl:1', 'NBL', 'scheduled', { start: now + 2 * H }),
        card('espn:tennis/atp:1', 'ATP Tour', 'break'), card('espn:golf/pga:1', 'PGA Tour', 'finished'),
        card('espn:nfl:1', 'NFL', 'scheduled', { start: now + 10 * MIN, onAir: true })];
    const followMatches = { 'espn:afl:1': [{ name: 'Carlton', competitor: null }], 'espn:nba:1': [{ name: 'Boston Celtics', competitor: null }],
        'espn:nbl:1': [{ name: 'Melbourne United', competitor: null }], 'espn:tennis/atp:1': [{ name: 'Jannik Sinner', competitor: null }],
        'espn:golf/pga:1': [{ name: 'Scottie Scheffler', competitor: null }], 'espn:nfl:1': [{ name: 'Green Bay Packers', competitor: null }] };
    const f = arrange({ now, timezone: 'Etc/GMT', games, followMatches }, prefs);
    assert.deepEqual(f.sports.map(s => s.league), ['NBA', 'ATP Tour', 'NFL', 'AFL', 'NBL', 'PGA Tour']);
    assert.deepEqual(f.follows.map(x => [x.name, x.state]), [['Boston Celtics', 'live'], ['Jannik Sinner', 'live'], ['Green Bay Packers', 'live'],
        ['Melbourne United', 'next'], ['Carlton', 'next'], ['Scottie Scheffler', 'none']]); // #215: the rest by next start
    // The hero's followIndex points into the reordered list: the follow-live card closest to finishing (NFL's, typical 3.25 h).
    assert.equal(f.follows[f.hero.followIndex].gameId, f.hero.gameId);
    // Once it ends, a follow goes back to its place.
    const later = arrange({ now, timezone: 'Etc/GMT', followMatches, games: games.map(g => g.id === 'espn:nba:1' ? { ...g, status: 'finished' } : g) }, prefs);
    assert.deepEqual(later.follows.map(x => x.name).slice(2), ['Melbourne United', 'Carlton', 'Boston Celtics', 'Scottie Scheffler']);
    assert.deepEqual(later.sports.map(s => s.league), ['ATP Tour', 'NFL', 'AFL', 'NBA', 'NBL', 'PGA Tour']);
});

test('build 2 D1 (rule 48 rewritten): live sports first, then the other qualifying sports in priority order; at most 4, never filled; the rest in more with its next start', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.parse('2026-12-09T01:40:00Z'); // Wed 12:40 pm in Sydney
    const card = (id, league, status, start) => ({ id, league, start, end: null, status, followed: false, freshness: 'fresh',
        competitors: [], channels: [], canWatch: false });
    const follow = (sport, ...leagues) => ({ sport, leagues, teams: [] });
    // The mock's order: Football, Cricket, Basketball, NFL, Tennis, UFC, Motorsport, Rugby league, Golf
    const prefs = { spoilerFree: false, sports: [follow('Football', 'EPL', 'A-League'), follow('Cricket', 'Cricket'), follow('Basketball', 'NBA'),
        follow('American football', 'NFL'), follow('Tennis', 'ATP Tour'), follow('Combat', 'UFC'), follow('Motorsport', 'F1'),
        follow('Rugby league', 'NRL'), follow('Golf', 'PGA Tour')] };
    const mock = [card('epl:1', 'EPL', 'live', now - H), card('cricket:1', 'Cricket', 'live', now - 3 * H), card('nba:1', 'NBA', 'scheduled', now + 6 * H),
        card('nfl:1', 'NFL', 'scheduled', now + 13 * H), card('atp:1', 'ATP Tour', 'scheduled', now + 2 * H), card('ufc:1', 'UFC', 'live', now - H),
        card('f1:1', 'F1', 'scheduled', now + 30 * H)];
    const f = arrange({ now, timezone: 'Etc/GMT', games: mock, followMatches: {} }, prefs);
    assert.deepEqual(f.sportOrder.slice(0, 9), ['Football', 'Cricket', 'Basketball', 'American football', 'Tennis', 'Combat', 'Motorsport', 'Rugby league', 'Golf']);
    // UFC is live, so it comes before the higher-priority sports that only start soon
    assert.deepEqual(f.sections, [{ sport: 'Football', reason: 'live', leagues: ['EPL', 'A-League'] }, { sport: 'Cricket', reason: 'live', leagues: ['Cricket'] },
        { sport: 'Combat', reason: 'live', leagues: ['UFC'] }, { sport: 'Basketball', reason: 'soon', leagues: ['NBA'] }]);
    assert.deepEqual(f.more.map(m => [m.sport, m.live, m.next]), [['American football', 0, now + 13 * H], ['Tennis', 0, now + 2 * H],
        ['Motorsport', 0, now + 30 * H], ['Rugby league', 0, null], ['Golf', 0, null]]);
    // 12 h boundary: NFL at exactly now + 12 h qualifies; with UFC over, it takes the fourth place above Tennis
    const noUfc = mock.filter(g => g.id !== 'ufc:1');
    const edge = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: noUfc.map(g => g.id === 'nfl:1' ? { ...g, start: now + 12 * H } : g) }, prefs);
    assert.deepEqual(edge.sections.map(s => [s.sport, s.reason]), [['Football', 'live'], ['Cricket', 'live'], ['Basketball', 'soon'], ['American football', 'soon']]);
    assert.deepEqual(edge.more.map(m => m.sport), ['Tennis', 'Combat', 'Motorsport', 'Rugby league', 'Golf']);
    const over = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: noUfc.map(g => g.id === 'nfl:1' ? { ...g, start: now + 12 * H + 1 } : g) }, prefs);
    assert.deepEqual(over.sections.map(s => s.sport), ['Football', 'Cricket', 'Basketball', 'Tennis'], '12 h and a millisecond is not soon');
    // Fewer than 4 qualify: only Golf live; no other sport fills a section
    const quiet = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: [card('pga:1', 'PGA Tour', 'live', now - H)] }, prefs);
    assert.deepEqual(quiet.sections.map(s => [s.sport, s.reason]), [['Golf', 'live']]);
    assert.deepEqual(quiet.more.map(m => m.sport), ['Football', 'Cricket', 'Basketball', 'American football', 'Tennis', 'Combat', 'Motorsport', 'Rugby league']);
    // A live sport lower in priority still goes before a soon one higher up
    const late = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: [card('nba:1', 'NBA', 'scheduled', now + H), card('pga:1', 'PGA Tour', 'live', now - H)] }, prefs);
    assert.deepEqual(late.sections.map(s => [s.sport, s.reason]), [['Golf', 'live'], ['Basketball', 'soon']]);
    // Nothing live or soon: no sections; every followed sport is in more with its next date
    const two = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: [card('pga:2', 'PGA Tour', 'scheduled', now + 48 * H)] },
        { spoilerFree: false, sports: [follow('Golf', 'PGA Tour'), follow('Tennis', 'ATP Tour')] });
    assert.deepEqual(two.sections, []);
    assert.deepEqual(two.more, [{ sport: 'Golf', live: 0, leagues: ['PGA Tour'], next: now + 48 * H }, { sport: 'Tennis', live: 0, leagues: ['ATP Tour'], next: null }]);
    assert.deepEqual(two.sportOrder.slice(0, 5), ['Golf', 'Tennis', 'Football', 'Cricket', 'Basketball']);
    // Codex fix check on 1019: a fixture still marked scheduled 2 minutes after its start is not soon (no section)
    const overdue = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: [card('nba:9', 'NBA', 'scheduled', now - 2 * 60000)] }, prefs);
    assert.deepEqual(overdue.sections, []);
    // Codex fix check on 1020: an overdue fixture does not mask a later one in its league
    const masked = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: [card('nba:9', 'NBA', 'scheduled', now - 2 * 60000),
        card('nba:10', 'NBA', 'scheduled', now + H)] }, prefs);
    assert.deepEqual(masked.sections.map(s => [s.sport, s.reason]), [['Basketball', 'soon']]);
});

test('1.3.1: an unfollowed associates\' international cricket game is off the row (inRow false) and counts nowhere as live or soon', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.parse('2026-12-09T01:40:00Z');
    const side = name => ({ id: name, name, aliases: [name], logo: null });
    const card = (id, league, status, start, names, extra = {}) => ({ id, league, start, end: null, status, followed: false, freshness: 'fresh',
        competitors: names.map(side), channels: [], canWatch: false, ...extra });
    const prefs = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: [] },
        { sport: 'Cricket', leagues: ['Cricket', "Women's Cricket", 'BBL'], teams: [] }] };
    // TestFlight 1.1.0: Cricket said "3 live" with one real live game; two CWC League 2 associates' games were counted
    const games = [card('c:1', 'Cricket', 'live', now - H, ['India', 'South Africa']),
        card('c:2', 'Cricket', 'live', now - 2 * H, ['Nepal', 'Oman']), card('c:3', 'Cricket', 'live', now - 2 * H, ['Scotland', 'Ireland']),
        card('w:1', "Women's Cricket", 'live', now - H, ['England Women', 'West Indies Women']),
        card('c:4', 'Cricket', 'live', now - H, ['Canada', 'Italy'], { followed: true }),
        card('b:1', 'BBL', 'live', now - H, ['Sydney Sixers', 'Perth Scorchers']), card('c:5', 'Cricket', 'live', now - H, [])];
    const f = arrange({ now, timezone: 'Etc/GMT', games, followMatches: {} }, prefs);
    assert.deepEqual(Object.fromEntries(f.games.map(g => [g.id, g.inRow])),
        { 'c:1': true, 'c:2': false, 'c:3': false, 'w:1': true, 'c:4': true, 'b:1': true, 'c:5': true },
        'full members, followed games, other cricket leagues and side-less cards stay on the row');
    assert.deepEqual(f.sports.map(s => [s.league, s.live]), [['Cricket', 3], ["Women's Cricket", 1], ['BBL', 1], ['EPL', 0]]);
    // Only associates live, and only an associates' game soon: no live count, no section, no league-live hero
    const quiet = arrange({ now, timezone: 'Etc/GMT', followMatches: {}, games: [card('c:2', 'Cricket', 'live', now - H, ['Nepal', 'Oman']),
        card('c:6', 'Cricket', 'scheduled', now + 2 * H, ['Namibia', 'USA'])] }, prefs);
    assert.equal(quiet.sports.find(s => s.league === 'Cricket').live, 0);
    assert.deepEqual(quiet.sections, []);
    assert.equal(quiet.hero.reason, 'none');
    assert.deepEqual(quiet.more.find(m => m.sport === 'Cricket'), { sport: 'Cricket', live: 0, leagues: ['Cricket', "Women's Cricket", 'BBL'], next: now + 2 * H },
        'the More tile still dates the Cricket page\'s next game');
});

test('504 S3: a Test between days (stale, drawn unknown) counts as starting at its next day\'s start, so cricket keeps its section', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.parse('2026-12-11T05:00:00Z');
    const card = (id, league, status, start, extra) => ({ id, league, start, end: null, status, followed: false, freshness: 'fresh',
        competitors: [], channels: [], canWatch: false, ...extra });
    const follow = (sport, ...leagues) => ({ sport, leagues, teams: [] });
    const prefs = { spoilerFree: false, sports: [follow('Football', 'EPL'), follow('Basketball', 'NBA'), follow('American football', 'NFL'),
        follow('Tennis', 'ATP Tour'), { sport: 'Cricket', leagues: ['Cricket'], teams: ['New Zealand'] }] };
    const start = now - (3 * 24 + 19) * H; // day 4 ended at stumps; day 5 starts in 5 h
    const test4 = card('espn:cricket/1:504', 'Cricket', 'unknown', start, { format: 'test', freshness: 'stale', followed: true });
    const others = [card('epl:1', 'EPL', 'live', now - H), card('nba:1', 'NBA', 'scheduled', now + 2 * H),
        card('nfl:1', 'NFL', 'scheduled', now + 3 * H), card('atp:1', 'ATP Tour', 'scheduled', now + 30 * H)];
    const followMatches = { 'espn:cricket/1:504': [{ name: 'New Zealand', competitor: null }] };
    const f = arrange({ now, timezone: 'Etc/GMT', games: [...others, test4], followMatches }, prefs);
    assert.deepEqual(f.sections.map(s => [s.sport, s.reason]), [['Football', 'live'], ['Basketball', 'soon'], ['American football', 'soon'], ['Cricket', 'soon']],
        'the Test resuming in 5 h qualifies cricket for a section');
    assert.deepEqual(f.sports.find(s => s.league === 'Cricket'), { league: 'Cricket', sport: 'Cricket', live: 0,
        next: { gameId: 'espn:cricket/1:504', start: now + 5 * H }, line: 'next' });
    assert.deepEqual(f.follows.find(x => x.name === 'New Zealand'), { league: 'Cricket', sport: 'Cricket', name: 'New Zealand', logo: null, competitionLogo: null,
        state: 'next', gameId: 'espn:cricket/1:504', start: now + 5 * H });
    // With nothing live, the followed Test leads as the follow's next game
    assert.deepEqual(arrange({ now, timezone: 'Etc/GMT', games: [test4], followMatches }, prefs).hero,
        { reason: 'follow-next', followIndex: 0, gameId: 'espn:cricket/1:504' });
    // Stale within the day's play window (3 h into day 4): next up at that day's real start (1085, Codex R1: not now), and
    // cricket keeps its section (the day is due)
    const midDay = arrange({ now, timezone: 'Etc/GMT', followMatches, games: [...others, { ...test4, start: now - (3 * 24 + 3) * H }] }, prefs);
    assert.equal(midDay.sports.find(s => s.league === 'Cricket').next.start, now - 3 * H);
    assert.ok(midDay.sections.some(s => s.sport === 'Cricket'), 'cricket keeps its section');
    // Never: a finished, abandoned or postponed Test, a stale one past its last day, or a stale ODI
    for (const g of [{ ...test4, status: 'finished' }, { ...test4, status: 'cancelled' }, { ...test4, status: 'postponed' },
        { ...test4, start: now - (4 * 24 + 19) * H }, { ...test4, format: 'odi', start: now - 19 * H },
        // Codex 504 round 1 (medium): a first-class match has four days: 94 h in, the evening after day four, it is over
        { ...test4, format: 'first-class', start: now - 94 * H }, { ...test4, days: 4, start: now - 94 * H }]) {
        const r = arrange({ now, timezone: 'Etc/GMT', followMatches, games: [...others, g] }, prefs);
        assert.deepEqual(r.sections.map(s => [s.sport, s.reason]), [['Football', 'live'], ['Basketball', 'soon'], ['American football', 'soon']],
            `${g.status} ${g.format} from ${(now - g.start) / H} h ago does not qualify`);
        assert.equal(r.sports.find(s => s.league === 'Cricket').next, null);
    }
});

// 1085 (FIXES 1.12.1 item H): ESPN keeps a Test "in" play at stumps, so it led the Sport home's follows for five days
// around the clock. At stumps it counts as next, at the next day's first ball; in play it still leads.
test('1085: a Test at stumps is next (the next day\'s first ball), not live, on the follows order and the hero; in play it leads', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.parse('2026-12-17T08:00:00Z'); // 7 pm in Melbourne: day 3 is over
    const start = Date.parse('2026-12-14T23:30:00Z'); // day 1 at 10:30 am in Melbourne
    const card = (id, league, status, from, extra) => ({ id, league, start: from, end: null, status, followed: true, freshness: 'fresh',
        competitors: [], channels: [], canWatch: false, ...extra });
    const prefs = { spoilerFree: false, sports: [{ sport: 'Cricket', leagues: ['Cricket'], teams: ['Australia'] },
        { sport: 'Basketball', leagues: ['NBA'], teams: ['Chicago Bulls'] }] };
    const followMatches = { 'espn:cricket/1:1085': [{ name: 'Australia', competitor: null }], 'nba:1085': [{ name: 'Chicago Bulls', competitor: null }] };
    const stumps = card('espn:cricket/1:1085', 'Cricket', 'break', start, { format: 'test', breakLabel: 'Stumps', progress: { day: 'Day 3' } });
    const bulls = card('nba:1085', 'NBA', 'scheduled', now + H);
    const day4 = Date.parse('2026-12-17T23:30:00Z');
    const f = arrange({ now, timezone: 'Etc/GMT', games: [stumps, bulls], followMatches }, prefs);
    assert.deepEqual(f.follows.map(x => [x.name, x.state, x.start]), [['Chicago Bulls', 'next', now + H], ['Australia', 'next', day4]],
        'the Bulls in an hour lead the Test resuming tomorrow at 10:30');
    assert.deepEqual(f.hero, { reason: 'follow-next', followIndex: 0, gameId: 'nba:1085' },
        'a Test at stumps is neither a follow nor a league game playing now');
    assert.equal(f.sports.find(s => s.league === 'Cricket').live, 1, 'the LIVE count is as it was');
    // A first-class match at stumps with no day from the feed: the day counted from its start
    const shield = { ...stumps, format: 'first-class', progress: {} };
    assert.deepEqual(arrange({ now, timezone: 'Etc/GMT', games: [shield, bulls], followMatches }, prefs).follows.map(x => [x.name, x.start]),
        [['Chicago Bulls', now + H], ['Australia', day4]]);
    // In play (live, or a break inside the day such as Tea), the Test leads and is the hero
    for (const playing of [{ ...stumps, status: 'live', breakLabel: undefined }, { ...stumps, breakLabel: 'Tea' }]) {
        const p = arrange({ now, timezone: 'Etc/GMT', games: [playing, bulls], followMatches }, prefs);
        assert.deepEqual(p.follows.map(x => [x.name, x.state]), [['Australia', 'live'], ['Chicago Bulls', 'next']], `${playing.status} ${playing.breakLabel}`);
        assert.deepEqual(p.hero, { reason: 'follow-live', followIndex: 0, gameId: 'espn:cricket/1:1085' });
    }
    // A stale Test (drawn unknown): before the day's first ball (09:00, play at 10:30) it is ordered by that real start,
    // so the Bulls at 09:30 lead; Codex R1: at 13:00, inside the day's play but unconfirmed by the feed, it keeps that
    // real start (never now) and ranks behind the Bulls' confirmed 13:30 start
    const stale = { ...stumps, status: 'unknown', freshness: 'stale', breakLabel: undefined, progress: {} };
    const at9 = Date.parse('2026-12-17T22:00:00Z'), at13 = Date.parse('2026-12-18T02:00:00Z');
    const early = arrange({ now: at9, timezone: 'Etc/GMT', games: [stale, { ...bulls, start: at9 + 30 * MIN }], followMatches }, prefs);
    assert.deepEqual(early.follows.map(x => [x.name, x.state, x.start]), [['Chicago Bulls', 'next', at9 + 30 * MIN], ['Australia', 'next', day4]]);
    const midday = arrange({ now: at13, timezone: 'Etc/GMT', games: [stale, { ...bulls, start: at13 + 30 * MIN }], followMatches }, prefs);
    assert.deepEqual(midday.follows.map(x => [x.name, x.start]), [['Chicago Bulls', at13 + 30 * MIN], ['Australia', day4]]);
    assert.equal(midday.hero.gameId, 'nba:1085', 'the confirmed start is the hero');
    const alone = arrange({ now: at13, timezone: 'Etc/GMT', games: [stale], followMatches }, prefs);
    assert.deepEqual(alone.follows.map(x => [x.name, x.state, x.start]), [['Australia', 'next', day4], ['Chicago Bulls', 'none', null]],
        'with nothing else, the Test still leads');
    // Codex R1: stumps still showing after the next day's first ball (11:00, play due at 10:30), with and without the
    // feed's day: that day, already due, behind the Bulls at 11:30; never the day after (a whole day skipped)
    const at11 = Date.parse('2026-12-18T00:00:00Z');
    for (const late of [stumps, { ...stumps, progress: {} }]) {
        const f11 = arrange({ now: at11, timezone: 'Etc/GMT', games: [late, { ...bulls, start: at11 + 30 * MIN }], followMatches }, prefs);
        assert.deepEqual(f11.follows.map(x => [x.name, x.start]), [['Chicago Bulls', at11 + 30 * MIN], ['Australia', day4]],
            `day ${late.progress.day || 'from the clock'}`);
    }
    // Codex 1086 check: stumps with no day from the feed seven hours after a day's first ball is that day's (the next
    // day is tomorrow), not the day before's
    const day5 = day4 + 24 * H, at1730 = day4 + 7 * H;
    const fresh = arrange({ now: at1730, timezone: 'Etc/GMT', games: [{ ...stumps, progress: {} }, { ...bulls, start: at1730 + 30 * MIN }],
        followMatches }, prefs);
    assert.deepEqual(fresh.follows.map(x => [x.name, x.start]), [['Chicago Bulls', at1730 + 30 * MIN], ['Australia', day5]]);
    // Codex 1086 check: from the first ball itself (30 s after it), an unconfirmed day ranks behind a confirmed start
    for (const due of [stale, stumps]) {
        const atBall = arrange({ now: day4 + 30000, timezone: 'Etc/GMT', games: [due, { ...bulls, start: day4 + 30 * MIN }], followMatches }, prefs);
        assert.equal(atBall.hero.gameId, 'nba:1085', `${due.status}: the confirmed start is the hero at the first ball`);
        assert.deepEqual(atBall.follows.map(x => x.name), ['Chicago Bulls', 'Australia']);
    }
    // Codex 1087 check: a fresh Test still marked scheduled, due 30 s ago, is a confirmed start: it leads a stale day due
    // 2 min ago (only unknown and stumps cards are unconfirmed)
    const prefs2 = { spoilerFree: false, sports: [{ sport: 'Cricket', leagues: ['Cricket'], teams: ['Australia', 'India'] }] };
    const t = day4 + 2 * MIN;
    const staleDay = { ...stale, start: day4 - 3 * 24 * H };
    const freshTest = card('espn:cricket/2:1087', 'Cricket', 'scheduled', t - 30000, { format: 'test' });
    const mixed = arrange({ now: t, timezone: 'Etc/GMT', games: [staleDay, freshTest],
        followMatches: { [staleDay.id]: [{ name: 'Australia', competitor: null }], [freshTest.id]: [{ name: 'India', competitor: null }] } }, prefs2);
    assert.equal(mixed.hero.gameId, freshTest.id, 'the fresh fixture is the hero');
    assert.deepEqual(mixed.follows.map(x => x.name), ['India', 'Australia']);
    assert.equal(mixed.sports.find(s => s.league === 'Cricket').next.gameId, freshTest.id);
});

test('#215: follows run live (account order), then soonest next start, then no fixture, ties and the last group by name', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.now();
    const card = (id, league, status, start) => ({ id, league, start, end: null, status, followed: true, freshness: 'fresh',
        competitors: [], channels: [], canWatch: false });
    const prefs = { spoilerFree: false, sports: [
        { sport: 'Australian football', leagues: ['AFL'], teams: ['carlton', 'Richmond', 'Adelaide Crows'] },
        { sport: 'Basketball', leagues: ['NBA'], teams: ['Utah Jazz', 'Boston Celtics', 'Chicago Bulls', 'Atlanta Hawks'] },
        { sport: 'American football', leagues: ['NFL'], teams: ['Green Bay Packers', 'Buffalo Bills'] }] };
    const games = [card('afl:r', 'AFL', 'scheduled', now + 30 * H), card('nba:u', 'NBA', 'live', now - H),
        card('nba:b', 'NBA', 'scheduled', now + 2 * H), card('nba:c', 'NBA', 'scheduled', now + 2 * H),
        card('nfl:p', 'NFL', 'scheduled', now + 5 * H), card('nfl:b', 'NFL', 'break', now - 2 * H)];
    const followMatches = { 'afl:r': [{ name: 'Richmond', competitor: null }], 'nba:u': [{ name: 'Utah Jazz', competitor: null }],
        'nba:b': [{ name: 'Boston Celtics', competitor: null }], 'nba:c': [{ name: 'Chicago Bulls', competitor: null }],
        'nfl:p': [{ name: 'Green Bay Packers', competitor: null }], 'nfl:b': [{ name: 'Buffalo Bills', competitor: null }] };
    const f = arrange({ now, timezone: 'Etc/GMT', games, followMatches }, prefs);
    assert.deepEqual(f.follows.map(x => [x.name, x.state]), [
        ['Utah Jazz', 'live'], ['Buffalo Bills', 'live'], // playing now, in the account's order
        ['Boston Celtics', 'next'], ['Chicago Bulls', 'next'], // +2 h, a tie, by name
        ['Green Bay Packers', 'next'], ['Richmond', 'next'], // +5 h, +30 h
        ['Adelaide Crows', 'none'], ['Atlanta Hawks', 'none'], ['carlton', 'none']]); // no fixture, by name (any case)
    assert.equal(f.hero.reason, 'follow-live');
    assert.equal(f.follows[f.hero.followIndex].gameId, f.hero.gameId);
    // With nothing live the hero is the soonest follow, the first of the list.
    const quiet = arrange({ now, timezone: 'Etc/GMT', followMatches, games: games.filter(g => g.status === 'scheduled') }, prefs);
    assert.equal(quiet.hero.reason, 'follow-next');
    assert.equal(quiet.follows[quiet.hero.followIndex].gameId, quiet.hero.gameId);
    assert.equal(quiet.follows[quiet.hero.followIndex].name, 'Boston Celtics');
    // sports[] keeps the account's order, playing now first (unchanged).
    assert.deepEqual(f.sports.map(s => s.league), ['NBA', 'NFL', 'AFL']);
});

test('#213: a followed cricket nation and AFL club with no card in range carry their ESPN badge (catalogue, then roster)', async () => {
    clearGames();
    const now = Date.now();
    // AFL off-season: no card at all; the league's roster (ESPN /teams, saved by the fixtures refresh) has the badge.
    const afl = require('./fixtures/espn/teams-afl.json');
    const teams = JSON.parse(JSON.stringify(afl));
    for (const e of teams.sports[0].leagues[0].teams) e.team.logos = [{ href: `https://a.espncdn.com/i/teamlogos/afl/500/${e.team.id}.png` }];
    const realFetch = global.fetch;
    global.fetch = async url => String(url).includes('/australian-football/afl/teams')
        ? { ok: true, status: 200, headers: { get: () => null }, json: async () => teams } : realFetch(url);
    let roster;
    try { roster = await load('services/sportsFixturesEspn.mts').fetchTeams('australian-football/afl'); } finally { global.fetch = realFetch; }
    assert.equal(roster.ok, true);
    assert.ok(roster.teams.every(t => /^https:\/\/a\.espncdn\.com\//.test(t.logo)), 'the roster keeps each badge');
    const club = roster.teams[0].displayName;
    sql().prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run('AFL', JSON.stringify(roster.teams), now);
    // Cricket between series: Australia's last match (6 days ago, out of the front page's range) is in the catalogue.
    const { teamsFromScoreboard } = load('services/sportsFixturesEspn.mts');
    const day = Object.values(require('./fixtures/sport-page-cricket/scoreboard-24203.json'))[0];
    const aus = teamsFromScoreboard(day).find(t => t.displayName === 'Australia');
    assert.equal(aus.logo, 'https://a.espncdn.com/i/teamlogos/cricket/500/2.png', 'a cricket scoreboard\'s team keeps its badge');
    dashboard.store().ingest([game('espn:cricket/24203:1', 'Cricket', now - 6 * 24 * H,
        [{ id: '2', name: 'Australia', aliases: ['Australia', 'AUS'], logo: aus.logo }, { id: '3', name: 'South Africa', aliases: ['South Africa'], logo: null }],
        { state: 'finished', progress: {}, scores: null, situation: null })], now - 6 * 24 * H);
    assert.equal((await call('/api/sports/follows', { sports: [{ sport: 'Cricket', leagues: ['Cricket'], teams: ['Australia'] },
        { sport: 'Australian football', leagues: ['AFL'], teams: [club] }] })).status, 200);
    const f = await front();
    const byName = Object.fromEntries(f.follows.map(x => [x.name, x]));
    assert.equal(byName.Australia.state, 'none');
    assert.equal(byName[club].state, 'none');
    for (const name of ['Australia', club]) assert.match(byName[name].logo || '', /^\/api\/logo\/[0-9a-f]{32}$/, `${name} has its badge`);
    const keys = sql().prepare('SELECT url FROM logo_cache WHERE key IN (?, ?)').all(...f.follows.map(x => x.logo.slice(10))).map(r => r.url).sort();
    assert.deepEqual(keys, [aus.logo, roster.teams[0].logo].sort());
    clearGames();
});

test('features: sportFront on by default, the legacy dashboard off; PIGTV_SPORT_FIXTURES=0 turns sportFront off (the page is still served, 0503)', async () => {
    let features = (await call('/api/info')).body.features;
    assert.equal(features.sportFront, true);
    assert.equal(features.sportsDashboard, false);
    process.env.PIGTV_SPORT_FIXTURES = '0';
    try {
        features = (await call('/api/info')).body.features;
        assert.equal(features.sportFront, false);
        assert.equal((await call('/api/sports/front')).status, 200, 'D-54: served without cards (sport-front-scores-off.test.js)');
    } finally { delete process.env.PIGTV_SPORT_FIXTURES; }
});

// #198 (D-42 point 4): a game's recording rides on its card, flagged when it loses a clash and waits.
test('#198: a recording on the card\'s channel during its airing is on the card; clashesWith only when it waits', () => {
    const { annotateRecordings } = require('../server/services/sportFront.mts');
    const T = Date.parse('2026-11-01T09:00Z'), H = 3600000;
    const cards = [
        { id: 'a', channels: [{ sourceId: 1, id: 'pos_1', stableId: 'ff' }], events: [{ id: 'e1', start: T, end: T + 3 * H }] },
        { id: 'b', channels: [{ sourceId: 1, id: 'm3u_1_pos_2', stableId: null }], events: [{ id: 'e2', start: T, end: T + 2 * H }] },
        { id: 'c', channels: [{ sourceId: 1, id: 'pos_3', stableId: 'abc' }], events: [{ id: 'e3', start: T, end: T + H }] },
        { id: 'd', channels: [], events: [] }];
    const schedules = [
        { id: 1, title: 'Collingwood v Carlton', status: 'waiting', rule_id: 4, source_id: 1, channel_item_id: 'pos_1', channel_stable_id: 'ff',
            program_start: T, program_end: T + 3 * H, beatenBy: [2] },
        { id: 2, title: 'Arsenal v Liverpool', status: 'scheduled', rule_id: null, source_id: 1, channel_item_id: 'pos_2', channel_stable_id: null,
            program_start: T + 30 * 60000, program_end: T + 2 * H, conflictsWith: [1] },
        { id: 3, title: 'Later', status: 'scheduled', rule_id: null, source_id: 1, channel_item_id: 'pos_3', channel_stable_id: 'abc',
            program_start: T + 5 * H, program_end: T + 6 * H }];
    annotateRecordings(cards, schedules);
    assert.deepEqual(cards[0].recording, { scheduleId: 1, status: 'waiting', ruleId: 4, clashesWith: ['Arsenal v Liverpool'] });
    assert.deepEqual(cards[1].recording, { scheduleId: 2, status: 'scheduled', ruleId: null }, 'the winner: no flag');
    assert.equal(cards[2].recording, undefined, 'another time on that channel');
    assert.equal(cards[3].recording, undefined);
});

// 0416 (0415 Codex round 1, medium): a recording between two staggered broadcasts of a game is not the game's.
test('0416: a card\'s recording is matched against each channel\'s own airing, not the span of all of them', () => {
    const { annotateRecordings } = require('../server/services/sportFront.mts');
    const T = Date.parse('2026-11-01T09:00Z'), H = 3600000;
    const card = { id: 'a', channels: [{ sourceId: 1, id: 'pos_1', stableId: 'ff', start: T, end: T + 2 * H },
        { sourceId: 1, id: 'pos_1', stableId: 'ff', start: T + 6 * H, end: T + 8 * H }],
    events: [{ id: 'e1', start: T, end: T + 2 * H }, { id: 'e2', start: T + 6 * H, end: T + 8 * H }] };
    annotateRecordings([card], [{ id: 1, title: 'The News', status: 'scheduled', rule_id: null, source_id: 1, channel_item_id: 'pos_1',
        channel_stable_id: 'ff', program_start: T + 3 * H, program_end: T + 4 * H }]);
    assert.equal(card.recording, undefined);
});

// #249 (0493): production follows the NFL's Arizona Cardinals as "ARI"; the card was `followed` but the app starred
// neither side (it matched names by their endings). The server says which side.
test('0493: followedSides names the followed side, matched by abbreviation on the away side', async () => {
    clearGames();
    const now = Date.now();
    const ari = { id: '22', name: 'Arizona Cardinals', aliases: ['Arizona Cardinals', 'Cardinals', 'ARI'], logo: null };
    dashboard.store().ingest([
        game('espn:football/nfl:401873048', 'NFL', now + 3 * H, [team('26', 'Seattle Seahawks'), ari], scheduled),
        game('espn:football/nfl:9', 'NFL', now + 4 * H, [team('12', 'Chiefs'), team('2', 'Bills')], scheduled)
    ], now - 100000);
    guideEvents = [];
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: { NFL: ['ARI'] } })).status, 200);
    const byId = Object.fromEntries((await front()).games.map(g => [g.id, g]));
    assert.equal(byId['espn:football/nfl:401873048'].followed, true);
    assert.deepEqual(byId['espn:football/nfl:401873048'].followedSides, [1]);
    assert.equal('followedSides' in byId['espn:football/nfl:9'], false, 'none on a game with no followed side');
});

// #334 (D-66, Codex high): a recorded game's score never shows. When the household's schedules cannot be read, which game
// records is unknown: the answer carries no score or situation on any game (fail closed), for every client.
test('front: the recording schedules unreadable: no game carries scores or a situation', async () => {
    clearGames();
    const now = Date.now();
    dashboard.store().ingest([game('espn:football/nfl:501', 'NFL', now - H, [team('9', 'Packers'), team('3', 'Bears')], live(['21', '14']))], now - 100000);
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {} })).status, 200);
    const engine = load('services/recordingEngine.mts');
    const real = engine.listScheduled;
    try {
        const shown = (await front()).games.find(g => g.id === 'espn:football/nfl:501');
        assert.deepEqual(shown.scores, ['21', '14'], 'schedules readable: the score shows');
        replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', () => { throw new Error('database is locked'); });
        const f = await front();
        const g = f.games.find(x => x.id === 'espn:football/nfl:501');
        assert.ok(g, 'the game is still listed');
        assert.equal(g.scores, undefined);
        assert.equal(g.situation, undefined);
        assert.ok(f.games.every(x => x.scores === undefined && x.situation === undefined));
    } finally { replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', real); }
});

// O4 (C-R additive): a card's venue and each side's ESPN record; the record never with spoilers avoided (the account's
// spoiler-free switch) nor on a card whose result is withheld (here: the schedules unreadable).
test('front: O4 venue and records on a card; no record when spoiler-free or when the result is withheld', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:football/nfl:521';
    const sides = [{ ...team('9', 'Packers'), record: '7-6' }, { ...team('3', 'Bears'), record: '4-9' }];
    dashboard.store().ingest([game(gid, 'NFL', now + 2 * H, sides, { state: 'scheduled', progress: {}, scores: null, situation: null },
        { venue: { name: 'Lambeau Field', city: 'Green Bay' } })], now - 100000);
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {}, spoilerFree: false })).status, 200);
    const engine = load('services/recordingEngine.mts');
    const real = engine.listScheduled;
    try {
        const shown = (await front()).games.find(g => g.id === gid);
        assert.deepEqual(shown.venue, { name: 'Lambeau Field', city: 'Green Bay' });
        assert.deepEqual(shown.competitors.map(c => c.record), ['7-6', '4-9']);
        assert.equal((await legacyFollows({ spoilerFree: true })).status, 200);
        const avoided = (await front()).games.find(g => g.id === gid);
        assert.deepEqual(avoided.competitors.map(c => 'record' in c), [false, false], 'spoiler-free: no record');
        assert.deepEqual(avoided.venue, { name: 'Lambeau Field', city: 'Green Bay' });
        assert.equal((await legacyFollows({ spoilerFree: false })).status, 200);
        replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', () => { throw new Error('database is locked'); });
        const held = (await front()).games.find(g => g.id === gid);
        assert.deepEqual(held.competitors.map(c => 'record' in c), [false, false], 'withheld: no record');
    } finally { replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', real); }
});

// O4, Codex round 2 on 1.4.3 (high): a record is the team's latest, counting every game, so a final held for an unwatched
// recording leaked through the team's next card (9-4 where the viewer knows 8-4): no record for that team on any card.
test('front: O4 a team whose final is held for an unwatched recording has no record on its next card either', async () => {
    clearGames();
    const now = Date.now(), done = 'espn:football/nfl:631', next = 'espn:football/nfl:632';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {}, spoilerFree: false })).status, 200);
    dashboard.store().ingest([game(done, 'NFL', now - 4 * H, [packers, team('8', 'Lions')], live(['14', '10']))], now - 3.5 * H);
    dashboard.store().ingest([game(done, 'NFL', now - 4 * H, [packers, team('8', 'Lions')], { state: 'finished', progress: { clock: '0:00', period: 4 }, scores: ['24', '17'], situation: null })], now - H);
    dashboard.store().ingest([game(next, 'NFL', now + 3 * H, [{ ...packers, record: '9-4' }, { ...team('3', 'Bears'), record: '6-7' }],
        { state: 'scheduled', progress: {}, scores: null, situation: null })], now - H);
    const ownerId = String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id);
    const rdb = load('db/recordingsDb.mts');
    const sched = rdb.scheduled.create({ title: 'NFL: Lions at Packers', description: null, source_id: 78, channel_item_id: 'a', channel_name: 'A',
        channel_logo: null, program_start: now - 4 * H, program_end: now - H, pre_buffer_min: 0, post_buffer_min: 0, created_by: null, created_at: now - 5 * H });
    sql().prepare("UPDATE scheduled_recordings SET sport_game_id = ?, status = 'completed' WHERE id = ?").run(done, sched.id);
    const r = rdb.recordings.create({ scheduled_id: sched.id, title: 'NFL: Lions at Packers', channel_name: 'A', channel_logo: null, source_id: 78,
        channel_item_id: 'a', file_path: '/tmp/a.ts', started_at: now - 4 * H });
    sql().prepare("UPDATE recordings SET status = 'completed', ended_at = ?, sport_game_id = ? WHERE id = ?").run(now - H, done, r.id);
    try {
        const cards = (await front()).games;
        assert.equal(cards.find(c => c.id === done).scores, undefined, 'the final is held');
        assert.deepEqual(cards.find(c => c.id === next).competitors.map(c => c.record), [undefined, '6-7'], 'the Packers\' record held on their next card; the Bears\' shows');
        sql().prepare('INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at) VALUES (?, ?, ?, 1, ?)').run(r.id, ownerId, 10000, now);
        assert.deepEqual((await front()).games.find(c => c.id === next).competitors.map(c => c.record), ['9-4', '6-7'], 'watched: shown');
    } finally {
        sql().prepare('DELETE FROM recording_positions WHERE recording_id = ?').run(r.id);
        sql().prepare('DELETE FROM recordings WHERE id = ?').run(r.id);
        sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(sched.id);
        clearGames();
    }
});

// O4, Codex check on 1050 (high): the hold came only from this request's cards, so once an unwatched final left the front
// page (after local midnight) the team's next card showed its new record. Held by the recording's game id, whatever its age.
test('front: O4 a final from before local midnight, off the page, with an unwatched recording still holds the team\'s record', async () => {
    clearGames();
    const now = Date.now(), done = 'espn:football/nfl:641', next = 'espn:football/nfl:642';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {}, spoilerFree: false })).status, 200);
    dashboard.store().ingest([game(done, 'NFL', now - 30 * H, [packers, team('8', 'Lions')], { state: 'finished', progress: { clock: '0:00', period: 4 }, scores: ['24', '17'], situation: null })], now - 26 * H);
    dashboard.store().ingest([game(next, 'NFL', now + 3 * H, [{ ...packers, record: '9-4' }, { ...team('3', 'Bears'), record: '6-7' }],
        { state: 'scheduled', progress: {}, scores: null, situation: null })], now - H);
    const ownerId = String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id);
    const rdb = load('db/recordingsDb.mts');
    const r = rdb.recordings.create({ scheduled_id: null, title: 'NFL: Lions at Packers', channel_name: 'A', channel_logo: null, source_id: 78,
        channel_item_id: 'a', file_path: '/tmp/a.ts', started_at: now - 30 * H });
    sql().prepare("UPDATE recordings SET status = 'completed', ended_at = ?, sport_game_id = ? WHERE id = ?").run(now - 27 * H, done, r.id);
    try {
        const cards = (await front()).games;
        assert.equal(cards.some(c => c.id === done), false, 'the final is off the front page (yesterday\'s)');
        assert.deepEqual(cards.find(c => c.id === next).competitors.map(c => c.record), [undefined, '6-7'], 'the Packers\' record held');
        sql().prepare('INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at) VALUES (?, ?, ?, 1, ?)').run(r.id, ownerId, 10000, now);
        assert.deepEqual((await front()).games.find(c => c.id === next).competitors.map(c => c.record), ['9-4', '6-7'], 'watched: shown');
    } finally {
        sql().prepare('DELETE FROM recording_positions WHERE recording_id = ?').run(r.id);
        sql().prepare('DELETE FROM recordings WHERE id = ?').run(r.id);
        clearGames();
    }
});

// Codex fix check on 1.4.3 (high): the off-page hold skipped an unwatched recording with no game id, and held nothing for
// a linked one whose game the catalogue had pruned with no saved copy of its sides: the record showed. Now the sides are
// saved when the game is linked, and an unwatched sport recording whose sides are unknown leaves every record out.
test('front: O4 an untagged unwatched sport recording hides every record; a pruned linked game holds its sides from the copy saved at link', async () => {
    clearGames();
    const now = Date.now(), done = 'espn:football/nfl:651', next = 'espn:football/nfl:652';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {}, spoilerFree: false })).status, 200);
    const ownerId = String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id);
    const rdb = load('db/recordingsDb.mts');
    const records = async () => (await front()).games.find(c => c.id === next).competitors.map(c => c.record);
    const watch = (id) => sql().prepare('INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at) VALUES (?, ?, ?, 1, ?)').run(id, ownerId, 10000, now);
    dashboard.store().ingest([game(next, 'NFL', now + 3 * H, [{ ...packers, record: '9-4' }, { ...team('3', 'Bears'), record: '6-7' }],
        { state: 'scheduled', progress: {}, scores: null, situation: null })], now - H);
    const made = [];
    try {
        // (b) an untagged recording with a sport title, unwatched: no card carries a record
        const loose = rdb.recordings.create({ scheduled_id: null, title: 'NFL: Vikings at Lions', channel_name: 'A', channel_logo: null, source_id: 78,
            channel_item_id: 'a', file_path: '/tmp/b.ts', started_at: now - 40 * H });
        made.push(loose.id);
        sql().prepare("UPDATE recordings SET status = 'completed', ended_at = ? WHERE id = ?").run(now - 37 * H, loose.id);
        assert.deepEqual(await records(), [undefined, undefined], 'whose result it is, is unknown: no record anywhere');
        watch(loose.id);
        assert.deepEqual(await records(), ['9-4', '6-7'], 'watched: shown');
        // (a) a schedule linked to a game saves its sides then; the catalogue later prunes the game
        dashboard.store().ingest([game(done, 'NFL', now - 30 * H, [packers, team('8', 'Lions')], { state: 'finished', progress: { clock: '0:00', period: 4 }, scores: ['24', '17'], situation: null })], now - 26 * H);
        const sched = rdb.scheduled.create({ title: 'NFL: Lions at Packers', description: null, source_id: 78, channel_item_id: 'a', channel_name: 'A',
            channel_logo: null, program_start: now - 30 * H, program_end: now - 27 * H, pre_buffer_min: 0, post_buffer_min: 0, created_by: null, created_at: now - 31 * H });
        load('services/recordingEngine.mts').linkGame(rdb.scheduled.getById(sched.id), done);
        sql().prepare("UPDATE scheduled_recordings SET status = 'completed' WHERE id = ?").run(sched.id);
        sql().prepare('DELETE FROM sports_dashboard_catalog WHERE id = ?').run(done);
        sql().prepare('DELETE FROM sports_score_history WHERE game_id = ?').run(done);
        assert.equal(dashboard.store().game(done), null, 'pruned');
        const r = rdb.recordings.create({ scheduled_id: sched.id, title: 'NFL: Lions at Packers', channel_name: 'A', channel_logo: null, source_id: 78,
            channel_item_id: 'a', file_path: '/tmp/c.ts', started_at: now - 30 * H });
        made.push(r.id);
        sql().prepare("UPDATE recordings SET status = 'completed', ended_at = ? WHERE id = ?").run(now - 27 * H, r.id);
        assert.deepEqual(await records(), [undefined, '6-7'], 'the Packers\' record held from the saved sides');
        watch(r.id);
        assert.deepEqual(await records(), ['9-4', '6-7'], 'watched: shown');
    } finally {
        sql().prepare("DELETE FROM scheduled_recordings WHERE title = 'NFL: Lions at Packers' AND program_start = ?").run(now - 30 * H);
        for (const id of made) {
            sql().prepare('DELETE FROM recording_positions WHERE recording_id = ?').run(id);
            sql().prepare('DELETE FROM recordings WHERE id = ?').run(id);
        }
        sql().prepare('DELETE FROM sport_game_teams WHERE game_id = ?').run(done);
        clearGames();
    }
});

// Independent review of 1059 (medium): only game rules counted as sport, and team and sport rules' untagged recordings
// relied on the title, which misses broadcast names ("State of Origin", "Monday Night Football"): the record showed.
test('front: O4 an unwatched untagged recording made by a team rule hides every record, whatever its title', async () => {
    clearGames();
    const now = Date.now(), next = 'espn:football/nfl:653';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {}, spoilerFree: false })).status, 200);
    const ownerId = String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id);
    const rdb = load('db/recordingsDb.mts');
    const records = async () => (await front()).games.find(c => c.id === next).competitors.map(c => c.record);
    dashboard.store().ingest([game(next, 'NFL', now + 3 * H, [{ ...packers, record: '9-4' }, { ...team('3', 'Bears'), record: '6-7' }],
        { state: 'scheduled', progress: {}, scores: null, situation: null })], now - H);
    const rule = sql().prepare("INSERT INTO recording_rules (kind, match, created_at) VALUES ('team', 'Green Bay Packers', ?)").run(now - 50 * H).lastInsertRowid;
    const sched = rdb.scheduled.create({ title: 'Monday Night Football', description: null, source_id: 78, channel_item_id: 'a', channel_name: 'A',
        channel_logo: null, program_start: now - 40 * H, program_end: now - 37 * H, pre_buffer_min: 0, post_buffer_min: 0, created_by: null, created_at: now - 41 * H });
    sql().prepare("UPDATE scheduled_recordings SET rule_id = ?, status = 'completed' WHERE id = ?").run(rule, sched.id);
    const r = rdb.recordings.create({ scheduled_id: sched.id, title: 'Monday Night Football', channel_name: 'A', channel_logo: null, source_id: 78,
        channel_item_id: 'a', file_path: '/tmp/d.ts', started_at: now - 40 * H });
    sql().prepare("UPDATE recordings SET status = 'completed', ended_at = ? WHERE id = ?").run(now - 37 * H, r.id);
    try {
        assert.deepEqual(await records(), [undefined, undefined], 'a team rule\'s recording is sport: no record anywhere');
        sql().prepare('INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at) VALUES (?, ?, ?, 1, ?)').run(r.id, ownerId, 10000, now);
        assert.deepEqual(await records(), ['9-4', '6-7'], 'watched: shown');
    } finally {
        sql().prepare('DELETE FROM recording_positions WHERE recording_id = ?').run(r.id);
        sql().prepare('DELETE FROM recordings WHERE id = ?').run(r.id);
        sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(sched.id);
        sql().prepare('DELETE FROM recording_rules WHERE id = ?').run(rule);
        clearGames();
    }
});

// Codex on r50-mainfix (high): a finished game whose linked replay is inside its pre-padding, on a channel the card does
// not show, with no recording: the card carries the recording and no score (sportDue, as the pages and banners).
test('front: a due linked replay on another channel, no recording: the final card has no score and carries the recording', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:football/nfl:611';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {} })).status, 200);
    dashboard.store().ingest([game(gid, 'NFL', now - 5 * H, [packers, team('8', 'Lions')], live(['14', '10']))], now - 4 * H);
    dashboard.store().ingest([game(gid, 'NFL', now - 5 * H, [packers, team('8', 'Lions')], { state: 'finished', progress: { clock: '0:00', period: 4 }, scores: ['24', '17'], situation: null })], now - 3 * H);
    assert.deepEqual((await front()).games.find(c => c.id === gid).scores, ['24', '17'], 'no schedule: the score shows');
    const rdb = load('db/recordingsDb.mts');
    const made = rdb.scheduled.create({ title: 'NFL Replay: Lions at Packers', description: null, source_id: 77, channel_item_id: 'replay', channel_name: 'Replay',
        channel_logo: null, program_start: now + 5 * MIN, program_end: now + 3 * H, pre_buffer_min: 10, post_buffer_min: 0, created_by: null, created_at: now });
    sql().prepare("UPDATE scheduled_recordings SET sport_game_id = ?, status = 'waiting' WHERE id = ?").run(gid, made.id);
    try {
        const card = (await front()).games.find(c => c.id === gid);
        assert.equal(card.scores, undefined);
        assert.equal(card.situation, undefined);
        assert.equal(card.recording?.scheduleId, made.id);
        const banner = await call('/api/sports/front/banners');
        assert.equal(banner.status, 200);
        assert.ok(!JSON.stringify(banner.body).includes('24–17') && !JSON.stringify(banner.body).includes('17–24'), 'nor on the banners');
    } finally {
        sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(made.id);
        clearGames();
    }
});

// Codex sign-off on r50-mainfix (high): a linked recording still running through an overrun, past its guide end but
// before its effective stop (the listed row's stopsAt), on a channel the card does not show: still due, score withheld.
test('front: a linked recording past its guide end, before its effective stop, on another channel: no score', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:football/nfl:612';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {} })).status, 200);
    dashboard.store().ingest([game(gid, 'NFL', now - 4 * H, [packers, team('8', 'Lions')], live(['21', '20']))], now - 100000);
    const rdb = load('db/recordingsDb.mts');
    const made = rdb.scheduled.create({ title: 'NFL: Lions at Packers', description: null, source_id: 78, channel_item_id: 'other', channel_name: 'Other',
        channel_logo: null, program_start: now - 4 * H, program_end: now - 30 * MIN, pre_buffer_min: 0, post_buffer_min: 0, created_by: null, created_at: now - 5 * H });
    sql().prepare("UPDATE scheduled_recordings SET sport_game_id = ?, status = 'recording', event_stop = ? WHERE id = ?").run(gid, now + 30 * MIN, made.id);
    try {
        const card = (await front()).games.find(c => c.id === gid);
        assert.equal(card.scores, undefined);
        assert.equal(card.situation, undefined);
        assert.equal(card.recording?.scheduleId, made.id);
    } finally { sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(made.id); clearGames(); }
});

// Codex sign-off on r50-mainfix (high): an untagged guide recording C-R matches to the card by channel and airing, for an
// account with spoilers on (the account-wide hide off): the card carries the mark and no score or situation.
test('front: an untagged guide recording on the card\'s channel, spoilers on: the mark, and no score or situation', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:football/nfl:613';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {}, spoilerFree: false })).status, 200);
    dashboard.store().ingest([game(gid, 'NFL', now - 30 * MIN, [packers, team('3', 'Bears')], live(['7', '3']))], now - 100000);
    guideEvents = [{ id: 'ev-613', league: 'NFL', title: 'Packers v Bears', kind: 'event', start: now - 30 * MIN, end: now + 3 * H, live: true,
        channels: [{ sourceId: 1, id: 'pos_3', stableId: 's3', name: 'Fox HD', quality: 'HD', start: now - 35 * MIN, end: now + 3 * H }] }];
    const rdb = load('db/recordingsDb.mts');
    const made = rdb.scheduled.create({ title: 'Packers v Bears', description: null, source_id: 1, channel_item_id: 'pos_3', channel_name: 'Fox HD',
        channel_logo: null, program_start: now - 35 * MIN, program_end: now + 3 * H, pre_buffer_min: 0, post_buffer_min: 0, created_by: null, created_at: now - H,
        channel_stable_id: 's3' });
    sql().prepare("UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?").run(made.id);
    try {
        const card = (await front()).games.find(c => c.id === gid);
        assert.equal(card.recording?.scheduleId, made.id, 'C-R matched it to the card');
        assert.equal(card.scores, undefined);
        assert.equal(card.situation, undefined);
    } finally { sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(made.id); guideEvents = []; clearGames(); }
});

// Codex round 2 on r50-mainfix (high): a final's card (no channels) marked by a fully watched linked recording, with a
// second, unwatched guide recording of the same game on another channel naming a side: judged with the sides' names, as
// the banners judge it, so the score goes.
test('front: a watched linked recording beside an unwatched guide recording naming a side: the final has no score', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:football/nfl:614';
    assert.equal((await legacyFollows({ sports: ['NFL'], teams: {}, spoilerFree: false })).status, 200);
    dashboard.store().ingest([game(gid, 'NFL', now - 4 * H, [packers, team('8', 'Lions')], live(['14', '10']))], now - 3.5 * H);
    dashboard.store().ingest([game(gid, 'NFL', now - 4 * H, [packers, team('8', 'Lions')], { state: 'finished', progress: { clock: '0:00', period: 4 }, scores: ['24', '17'], situation: null })], now - H);
    const ownerId = String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id);
    const rdb = load('db/recordingsDb.mts');
    const sched = rdb.scheduled.create({ title: 'NFL: Lions at Packers', description: null, source_id: 78, channel_item_id: 'a', channel_name: 'A',
        channel_logo: null, program_start: now - 4 * H, program_end: now + H, pre_buffer_min: 0, post_buffer_min: 0, created_by: null, created_at: now - 5 * H });
    sql().prepare("UPDATE scheduled_recordings SET sport_game_id = ?, status = 'recording' WHERE id = ?").run(gid, sched.id);
    const seen = rdb.recordings.create({ scheduled_id: sched.id, title: 'NFL: Lions at Packers', channel_name: 'A', channel_logo: null, source_id: 78,
        channel_item_id: 'a', file_path: '/tmp/a.ts', started_at: now - 4 * H });
    const other = rdb.recordings.create({ scheduled_id: null, title: 'Green Bay Packers v Detroit Lions', channel_name: 'B', channel_logo: null, source_id: 79,
        channel_item_id: 'b', file_path: '/tmp/b.ts', started_at: now - 4 * H });
    sql().prepare("UPDATE recordings SET status = 'completed', ended_at = ? WHERE id IN (?, ?)").run(now - H, seen.id, other.id);
    sql().prepare('INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at) VALUES (?, ?, ?, 1, ?)').run(seen.id, ownerId, 10000, now);
    try {
        const card = (await front()).games.find(c => c.id === gid);
        assert.equal(card.recording?.scheduleId, sched.id);
        assert.equal(card.scores, undefined);
        // the guide recording watched too: the score shows
        sql().prepare('INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at) VALUES (?, ?, ?, 1, ?)').run(other.id, ownerId, 10000, now);
        assert.deepEqual((await front()).games.find(c => c.id === gid).scores, ['24', '17']);
    } finally {
        sql().prepare('DELETE FROM recording_positions WHERE recording_id IN (?, ?)').run(seen.id, other.id);
        sql().prepare('DELETE FROM recordings WHERE id IN (?, ?)').run(seen.id, other.id);
        sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(sched.id);
        clearGames();
    }
});

// Codex round 2 on r50-mainfix (medium): a schedule whose cancel is under way reaches the card annotation (its
// recordingCancelling), though it counts for no spoiler.
test('front: withRecordings keeps recordingCancelling for a cancelling schedule on the card\'s channel', async () => {
    const now = Date.now();
    const engine = load('services/recordingEngine.mts');
    const real = engine.listScheduled;
    const c = { id: 'espn:football/nfl:615', status: 'live', start: now - H, end: now + 2 * H, competitors: [], events: [{ start: now - H, end: now + 2 * H }],
        channels: [{ sourceId: 1, id: 'pos_3', stableId: null, name: 'Fox HD', start: now - H, end: now + 2 * H }] };
    replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', () => [{ id: 91, status: 'cancelling', title: 'Packers v Bears', source_id: 1, channel_item_id: 'pos_3', channel_stable_id: null,
        program_start: now - H, program_end: now + 2 * H, stopsAt: now + 2 * H, gameId: null }]);
    try {
        await load('services/sportFront.mts').withRecordings([c], { userId: null, now });
        assert.deepEqual(c.recordingCancelling, [{ scheduleId: 91, start: now - H, end: now + 2 * H }]);
    } finally { replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', real); }
});

// Codex round 2 on r50-mainfix (medium): the catalogue counts play only by an explicit live or result state.
test('sportDue: an unknown then scheduled F1 session ahead is not played (upcoming); live history overrides a stale scheduled', () => {
    clearGames();
    const now = Date.now(), D = load('services/sportDue.mts');
    const f1 = 'espn:racing/f1:616', nfl = 'espn:football/nfl:617';
    dashboard.store().ingest([game(f1, 'F1', now + 2 * H, [], { state: 'unknown', progress: {}, scores: null, situation: null })], now - 2 * H);
    dashboard.store().ingest([game(f1, 'F1', now + 2 * H, [], scheduled)], now - H);
    assert.equal(D.catalogRow(f1).played, false);
    assert.equal(D.upcoming(f1, now, { status: 'scheduled', start: now + 2 * H }, D.catalogRow), true);
    dashboard.store().ingest([game(nfl, 'NFL', now + 2 * H, [packers, team('3', 'Bears')], live(['7', '0']))], now - 2 * H);
    dashboard.store().ingest([game(nfl, 'NFL', now + 2 * H, [packers, team('3', 'Bears')], scheduled)], now - H);
    assert.equal(D.catalogRow(nfl).played, true);
    assert.equal(D.upcoming(nfl, now, { status: 'scheduled', start: now + 2 * H }, D.catalogRow), false);
    clearGames();
});

// Codex round 3 on r50-mainfix (high): a channel-less Tottenham final and an unwatched "Spurs Replay" during it: "Spurs"
// is neither its display name nor its code, only the catalogue's alias, which front cards now match by too.
test('front: a guide recording naming a side by a catalogue alias only ("Spurs") withholds a channel-less final\'s score', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:soccer/eng.1:618';
    assert.equal((await legacyFollows({ sports: ['EPL'], teams: {}, spoilerFree: false })).status, 200);
    const spurs = { id: '367', name: 'Tottenham Hotspur', aliases: ['Tottenham Hotspur', 'Spurs', 'TOT'], logo: null };
    const fin = { state: 'finished', progress: { clock: "90'", period: 2 }, scores: ['2', '1'], situation: null };
    dashboard.store().ingest([game(gid, 'EPL', now - 3 * H, [spurs, team('359', 'Arsenal')], live(['1', '1']))], now - 2.5 * H);
    dashboard.store().ingest([game(gid, 'EPL', now - 3 * H, [spurs, team('359', 'Arsenal')], fin)], now - H);
    const ownerId = String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id);
    const rdb = load('db/recordingsDb.mts');
    const r = rdb.recordings.create({ scheduled_id: null, title: 'Spurs Replay', channel_name: 'B', channel_logo: null, source_id: 79,
        channel_item_id: 'b', file_path: '/tmp/s.ts', started_at: now - 3 * H });
    sql().prepare("UPDATE recordings SET status = 'completed', ended_at = ? WHERE id = ?").run(now - H, r.id);
    try {
        assert.equal((await front()).games.find(c => c.id === gid).scores, undefined);
        sql().prepare('INSERT INTO recording_positions (recording_id, user_id, position_sec, watched, updated_at) VALUES (?, ?, ?, 1, ?)').run(r.id, ownerId, 7000, now);
        assert.deepEqual((await front()).games.find(c => c.id === gid).scores, ['2', '1'], 'watched: the score shows');
    } finally {
        sql().prepare('DELETE FROM recording_positions WHERE recording_id = ?').run(r.id);
        sql().prepare('DELETE FROM recordings WHERE id = ?').run(r.id);
        clearGames();
    }
});

// Codex round 3 on r50-mainfix (medium): a protected shoot-out (football period 5) never says "Pens", spoilers on, whether
// the DVR protects it or the schedules cannot be read.
test('front: a DVR-protected shoot-out, spoilers on, drops its period as hidden scores do; the fail-closed path too', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:soccer/eng.1:619';
    assert.equal((await legacyFollows({ sports: ['EPL'], teams: {}, spoilerFree: false })).status, 200);
    const pens = { state: 'live', progress: { clock: '', period: 5 }, scores: ['1', '1'], situation: null };
    dashboard.store().ingest([game(gid, 'EPL', now - 2.5 * H, [team('367', 'Tottenham Hotspur'), team('359', 'Arsenal')], pens)], now - 100000);
    assert.equal((await front()).games.find(c => c.id === gid).progress.period, 5, 'unprotected: as before');
    const rdb = load('db/recordingsDb.mts');
    const made = rdb.scheduled.create({ title: 'Tottenham v Arsenal', description: null, source_id: 78, channel_item_id: 'a', channel_name: 'A',
        channel_logo: null, program_start: now - 2.5 * H, program_end: now + H, pre_buffer_min: 0, post_buffer_min: 0, created_by: null, created_at: now - 3 * H });
    sql().prepare("UPDATE scheduled_recordings SET sport_game_id = ?, status = 'recording' WHERE id = ?").run(gid, made.id);
    const engine = load('services/recordingEngine.mts');
    const real = engine.listScheduled;
    try {
        const card = (await front()).games.find(c => c.id === gid);
        assert.equal(card.scores, undefined);
        assert.equal(card.progress.period, undefined);
        replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', () => { throw new Error('database is locked'); });
        assert.equal((await front()).games.find(c => c.id === gid).progress.period, undefined, 'fail closed');
    } finally {
        replaceExport(load('services/recordingSchedules.mts'), 'listScheduled', real);
        sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(made.id);
        clearGames();
    }
});

// Codex round 6 on r50-mainfix (high): the collector prunes old catalogue games while the account's recordings stay; the
// team names the competition guard reads are kept in a durable index, so an unwatched "Spurs Replay" still hides the
// page standings and the banner ladder once its source game is pruned (the REAL store and pruner).
test('durable aliases: the source game pruned, an unwatched "Spurs Replay" keeps the standings and the banner ladder hidden', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:soccer/eng.1:620';
    const spurs = { id: '367', name: 'Tottenham Hotspur', aliases: ['Tottenham Hotspur', 'Spurs', 'TOT'], logo: null };
    const fin = { state: 'finished', progress: { clock: "90'", period: 2 }, scores: ['2', '1'], situation: null };
    dashboard.store().ingest([game(gid, 'EPL', now - 10 * 24 * H, [spurs, team('359', 'Arsenal')], fin)], now - 10 * 24 * H);
    dashboard.store().prune(now);
    assert.equal(sql().prepare('SELECT 1 FROM sports_dashboard_catalog WHERE id = ?').get(gid), undefined, 'the game is pruned');
    const D = load('services/sportDue.mts'), rec = load('services/sportPageRec.mts'), B = load('services/sportFrontBanners.mts');
    const replay = { id: 9001, gameId: null, scheduled_id: null, status: 'completed', part: null, title: 'Spurs Replay', duration_sec: 7200,
        source_id: 9, channel_item_id: 'q', started_at: now - 9 * 24 * H, ended_at: now - 9 * 24 * H + 2 * H, program_start: null, program_end: null,
        position_sec: 0, watched: false };
    const page = { available: true, league: 'EPL', teams: { 359: { id: '359', abbr: 'ARS', name: 'Arsenal' } }, rounds: [{ key: 'r', games: [] }],
        standings: { groups: [{ name: null, columns: [], rows: [{ id: '359', abbr: 'ARS', rank: 1, values: {} }] }] } };
    const out = rec.apply('league', page, { spoilerFree: false, rows: [replay], schedules: [], rules: [], catalog: D.catalogRow, catalogWords: D.catalogWords }, now);
    assert.deepEqual(out.spoiler, { hidden: true, reason: 'unwatched' });
    assert.equal(out.standings.hidden, true);
    const b = B.finish({ name: 'Arsenal' }, { events: [], ladder: { rows: [{ pos: 1, name: 'Arsenal', value: '30', followed: true }] },
        guard: { complete: true, prefixes: ['espn:soccer/eng.1:'], words: ['Arsenal'], since: null } }, { spoilerFree: false, watches: B.watchIndex([replay]), now, schedules: [] });
    assert.equal(b.ladder, null);
    // watched: both show
    const seen = { ...replay, watched: true };
    assert.equal('spoiler' in rec.apply('league', page, { spoilerFree: false, rows: [seen], schedules: [], rules: [], catalog: D.catalogRow, catalogWords: D.catalogWords }, now), false);
    clearGames();
});

// Codex round 6 on r50-mainfix: the durable alias index is created by the schema step and filled once from the
// catalogue already held (a server upgraded with games in its catalogue).
test("durable aliases: upgrade, a rollback build's ingest, re-upgrade: the catalogue is reconciled and survives pruning", async () => {
    clearGames();
    const now = Date.now(), gid = "espn:soccer/eng.1:621";
    load("services/sportsDashboardStore.mts").initSchema(sql()); // upgraded: the table exists and has been filled once
    dashboard.store().ingest([game(gid, "EPL", now - 10 * 24 * H, [{ id: "367", name: "Tottenham Hotspur", aliases: ["Spurs"], logo: null }, team("359", "Arsenal")], live(["0", "0"]))], now - 10 * 24 * H);
    // rolled back: f54f16c6 writes the catalogue row only (no alias rows); an interrupted fill leaves the same state
    sql().exec("DELETE FROM sports_competition_aliases");
    load("services/sportsDashboardStore.mts").initSchema(sql()); // re-upgraded
    dashboard.store().prune(now);
    assert.equal(sql().prepare("SELECT 1 FROM sports_dashboard_catalog WHERE id = ?").get(gid), undefined, "pruned");
    const aliases = sql().prepare("SELECT alias FROM sports_competition_aliases WHERE prefix = ?").all("espn:soccer/eng.1:").map(r => r.alias);
    assert.ok(aliases.includes("Spurs") && aliases.includes("Tottenham Hotspur") && aliases.includes("Arsenal"), JSON.stringify(aliases));
    clearGames();
});

// 0999 (Codex round 2 on 0998, H3): with spoilers shown and no delay, an unwatched recording withheld a tennis card's
// scores but its `followed`, the follow's card and the banners' matches still tied a followed player to the tournament
// by every name in its current draw. Such a card is followed only by the names known before any result.
test('front: 0999: a tennis card withheld by an unwatched recording (spoilers shown, no delay) is followed only by names known before', async () => {
    clearGames();
    const now = Date.now(), gid = 'espn:tennis/atp:7701';
    const ownerId = String(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).id);
    const prefs = dashboard.store().preferences(ownerId);
    dashboard.store().updatePreferences(ownerId, { revision: prefs.revision, scoreDelaySeconds: 0 });
    assert.equal((await call('/api/sports/follows', { spoilerFree: false, sports: [{ sport: 'Tennis', leagues: ['ATP Tour'], teams: ['Zoe Zed'] }] })).status, 200);
    // Zoe Zed is in the draw's semi-final only: a name that says she has won through
    dashboard.store().ingest([game(gid, 'ATP Tour', now - 2 * H, [], { state: 'live', progress: {}, scores: null, situation: null },
        { title: 'Scripted Masters', end: now + 48 * H, players: ['Ann Ash', 'Zoe Zed'], safePlayers: ['Ann Ash'] })], now - 60000);
    const zoe = (f) => [f.games.find(g => g.id === gid)?.followed, f.follows.find(x => x.name === 'Zoe Zed')?.gameId ?? null];
    assert.deepEqual(zoe(await front()), [true, gid], 'nothing recorded: results shown, every name in the draw');
    const rdb = load('db/recordingsDb.mts');
    const made = rdb.scheduled.create({ title: 'ATP Tennis: Scripted Masters', description: null, source_id: 77, channel_item_id: 'replay', channel_name: 'Replay',
        channel_logo: null, program_start: now + 5 * MIN, program_end: now + 3 * H, pre_buffer_min: 10, post_buffer_min: 0, created_by: null, created_at: now });
    sql().prepare("UPDATE scheduled_recordings SET sport_game_id = ?, status = 'waiting' WHERE id = ?").run(gid, made.id);
    try {
        const f = await front();
        assert.equal(f.games.find(g => g.id === gid)?.recording?.scheduleId, made.id, 'the recording withholds the card');
        assert.deepEqual(zoe(f), [false, null], 'not tied to the tournament by a later round\'s name');
        const banners = await call('/api/sports/front/banners');
        assert.equal(banners.status, 200);
        assert.ok(!JSON.stringify(banners.body).includes(gid), 'nor on the banners');
    } finally {
        sql().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(made.id);
        assert.equal((await call('/api/sports/follows', { sports: [] })).status, 200);
        clearGames();
    }
});
