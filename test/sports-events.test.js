const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0148 (contract C-I): sport is recognised per programme - (a) an EPG category in the sport
// vocabulary, (b) a followed keyword in the title or a category, (c) a C-H sport category's
// channel with a live-looking title - minus common non-events unless a keyword matches.
// Programmes with the same normalised title at overlapping times are one event; channels
// are ordered by quality, health, favourite, guide order. GET /api/sports/events (any user),
// GET /api/sports/follow and GET /api/sports/preview (admin), flag sportsEvents.
// The old code has none of it (no flag, and every route is a 404).
const sandbox = serverSandbox('sports');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
// R09: builds normally run on a worker thread, which has its own copy of the modules. This file
// neutralises sportsClassify.LIVE_HOURS in THIS thread (below), which a worker would not see, so
// it builds inline; the worker path is covered by sports-background-rebuild.test.js and
// sports-worker.test.js.

process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true); // see the R09 note above
const perf = require('./helpers/perf'); // a speed budget: see helpers/perf.js
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;

let server, base, adminToken, viewerToken, viewer, adminUser, source;
const H = 60 * 60 * 1000;
const M = 60 * 1000;
const NOW = Date.now();

// [stream id, name, group, tvg-id]
const PLAYLIST = [
    [301, 'Kayo 1', 'Sport', 'k1'],
    [302, 'Kayo 2 HD', 'Sport', 'k2'],
    [303, 'Seven', 'Entertainment', 'seven'],
    [304, 'Fox Sports 505 SD', 'US Sports', 'fs505'],
    [305, 'ESPN', 'US Sports', 'espn'],
    [306, 'ESPN 2 HD', 'US Sports', 'espn2'],
    [307, 'Sky Sports UHD', 'US Sports', 'sky'],
    [308, 'Hidden HD', 'US Sports', 'hidden'],
    [309, 'Secret', 'Adults', 'secret'],
    [301, 'Kayo 1', 'US Sports', 'k1'] // cross-listed: the same channel again
];
function playlist(channels) {
    return '#EXTM3U\n' + channels.map(([id, name, group, tvg]) =>
        `#EXTINF:-1 tvg-id="${tvg}" group-title="${group}",${name}\nhttp://provider.invalid/live/user/pass/${id}.ts`
    ).join('\n') + '\n';
}

// [tvg-id, title, start offset, end offset, categories]
const GUIDE = [
    // game A on three channels, titled three ways, live now
    ['fs505', 'NFL: Chiefs v Bills', -30 * M, 150 * M, ['Sport', 'American Football']],
    ['espn2', 'LIVE: NFL: Chiefs vs Bills (HD)', -30 * M, 150 * M, ['Sport', 'American Football']],
    ['sky', 'NFL Chiefs v Bills [Sky]', -45 * M, 150 * M, ['Sports', 'Football', 'American Football']],
    // a different game at the same time
    ['espn', 'NBA: Lakers v Celtics', -10 * M, 2 * H, ['Basketball']],
    // the same title again later, not overlapping: another event
    ['espn', 'NBA: Lakers v Celtics', 5 * H, 7 * H, ['Basketball']],
    // C-H: a sport category's channel with a live-looking title, no categories at all
    ['k1', 'Liverpool v Arsenal', -20 * M, 90 * M, []],
    ['k1', 'Fishing Show', 90 * M, 150 * M, []],
    ['seven', 'Liverpool v Arsenal', -20 * M, 90 * M, []],
    // non-events
    ['espn', 'NFL Highlights', 2 * H, 3 * H, ['Sport']],
    // 0150: a replay of an identifiable game (listed by default, after the events)
    ['espn2', 'Classic: Chiefs v Bills 2024', 3 * H, 5 * H, ['Sport', 'American Football']],
    ['fs505', 'Sports Tonight', 150 * M, 4 * H, ['Sport', 'News']],
    // ordering: four channels, two HD
    ['k2', 'Rugby: Wallabies v All Blacks', 3 * H, 5 * H, ['Sport', 'Rugby Union']],
    ['espn2', 'Rugby: Wallabies v All Blacks', 3 * H, 5 * H, ['Sport', 'Rugby Union']],
    ['seven', 'Rugby: Wallabies v All Blacks', 3 * H, 5 * H, ['Sport', 'Rugby Union']],
    ['espn', 'Rugby: Wallabies v All Blacks', 3 * H, 5 * H, ['Sport', 'Rugby Union']],
    // a keyword only
    ['seven', 'F1: Monaco Grand Prix', 5.5 * H, 7 * H, []],
    // hidden channel and hidden category
    ['hidden', 'Cricket: The Ashes', -1 * H, 5 * H, ['Cricket']],
    ['secret', 'Cricket: The Ashes', -1 * H, 5 * H, ['Cricket']],
    // for the hours window
    ['sky', 'Golf: The Open', 10 * H, 14 * H, ['Golf']],
    ['sky', 'Tennis: The Final', 30 * H, 33 * H, ['Tennis']],
    // 0153: a whole weekend ahead (72 h), and beyond it
    ['sky', 'Darts: World Final', 70 * H, 73 * H, ['Darts']],
    ['sky', 'Snooker: World Final', 80 * H, 83 * H, ['Snooker']]
];

async function call(method, route, { token = adminToken, body } = {}) {
    const response = await fetch(`${base}${route}`, {
        method,
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    let json = null;
    try { json = await response.json(); } catch { /* no body */ }
    return { status: response.status, body: json };
}
// Direct database changes below do not move library_rev, so drop the cached list first.
const events = async (query = '', token = adminToken) => {
    load('services/sportsEvents.mts').reset();
    const r = await call('GET', `/api/sports/events${query}`, { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
};
const titles = (body) => body.events.map(e => e.title);
// 0150: an event's title is its cleanest form ("Chiefs v Bills"); the raw titles are its aliases.
const find = (body, prefix) => body.events.filter(e => [e.title, ...(e.aliases || [])].some(t => t.startsWith(prefix)));
// D-42 (#195): the leagues an account follows decide what is sport. `follow(['F1', 'NFL'])` makes the owner follow
// those leagues (each under its own sport); `follow([])` unfollows everything.
const SPORT_OF = { F1: 'Motorsport', NFL: 'American football', AFL: 'Australian football' };
const follow = async (leagues) => {
    const sports = [...new Set(leagues.map(l => SPORT_OF[l]))].map(sport => ({ sport, leagues: leagues.filter(l => SPORT_OF[l] === sport) }));
    load('services/sportPagePrefs.mts').setFollows(adminUser.id, { sports });
    return { status: 200 };
};

before(async () => {
    const admin = adminUser = await db.users.create({ username: 'owner', role: 'admin' });
    adminToken = auth.generateToken(admin);
    viewer = await db.users.create({ username: 'viewer', role: 'viewer' });
    viewerToken = auth.generateToken(viewer);
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://provider.invalid/list.m3u' });
    const originalFetch = global.fetch;
    global.fetch = async () => new Response(playlist(PLAYLIST));
    try { await sync.syncSource(source.id); } finally { global.fetch = originalFetch; }

    const d = sqlite.getDb();
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 99, ?, ?, ?, ?)');
    for (const [tvg, title, s, e, cats] of GUIDE) ins.run(tvg, NOW + s, NOW + e, title, cats.length ? JSON.stringify(cats) : null);
    d.prepare(`UPDATE playlist_items SET is_hidden = 1 WHERE name = 'Hidden HD'`).run();
    d.prepare(`UPDATE categories SET is_hidden = 1 WHERE name = 'Adults'`).run();
    load('services/sportCategories.mts').setSport(source.id, 'Sport', true);
    // 0152: these tests use the wall clock, so the leagues' live hours (an NBA game "now" is a
    // replay when now is 7 am in New York) are switched off here; test/sports-live.test.js has them.
    const { LIVE_HOURS } = load('services/sportsClassify.mts');
    for (const league of Object.keys(LIVE_HOURS)) delete LIVE_HOURS[league];

    const app = express();
    app.use(express.json());
    app.use('/api/info', load('routes/info.mts').default);
    app.use('/api/sports', load('routes/sports.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    try { load('services/sportsEvents.mts').shutdown(); } catch { /* never loaded */ }
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

test('/api/info advertises sportsEvents', async () => {
    assert.equal((await call('GET', '/api/info')).body.features.sportsEvents, true);
});

// #160: a sport page asks for one league's events around its sessions, ordered and built like C-I's, and nothing else.
test('#160: leagueEvents gives one league\'s events in a window, exactly as eventsFor answers them', async () => {
    const ev = load('services/sportsEvents.mts');
    const all = (await ev.eventsFor({ hours: 72 })).events;
    const nfl = await ev.leagueEvents({ league: 'American Football', from: NOW - 3 * H, to: NOW + 3 * H });
    assert.deepEqual(nfl.map(e => e.title), ['Chiefs v Bills']);
    assert.deepEqual(nfl, all.filter(e => e.league === 'American Football' && e.kind === 'event' && e.end > NOW - 3 * H && e.start < NOW + 3 * H));
    assert.deepEqual(await ev.leagueEvents({ league: 'American Football', from: NOW + 10 * H, to: NOW + 11 * H }), [], 'outside the window');
});

// #191 (0386): a game's airing that ended within 4 h stays in the build for the sport surfaces' overrun rule alone: never in
// C-I's answer (eventsFor, GET /events) nor in leagueEvents unless asked (`ended`); endedEvents lists those leagues' ones.
test('#191: an airing ended within 4 h is kept for endedEvents and leagueEvents `ended`, never in C-I\'s answer', async () => {
    const ev = load('services/sportsEvents.mts');
    const d = sqlite.getDb();
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 99, ?, ?, ?, ?)');
    const cats = JSON.stringify(['Sport', 'American Football']);
    const rows = [ins.run('fs505', NOW - 4 * H, NOW - 40 * M, 'NFL: Packers v Bears', cats).lastInsertRowid,
        ins.run('fs505', NOW - 8 * H, NOW - 4 * H - 10 * M, 'NFL: Rams v Seahawks', cats).lastInsertRowid];
    try {
        ev.reset();
        const has = (list, title) => list.some(e => e.title === title);
        assert.ok(!has((await ev.eventsFor({ hours: 72 })).events, 'Packers v Bears'), 'eventsFor');
        assert.ok(!has((await events('?hours=72')).events, 'Packers v Bears'), 'GET /api/sports/events');
        const window = { league: 'American Football', from: NOW - 6 * H, to: NOW + 3 * H };
        assert.deepEqual((await ev.leagueEvents(window)).map(e => e.title), ['Chiefs v Bills'], 'leagueEvents as before');
        assert.deepEqual((await ev.leagueEvents({ ...window, ended: true })).map(e => e.title).sort(), ['Chiefs v Bills', 'Packers v Bears']);
        const ended = await ev.endedEvents({ leagues: new Set(['American Football']) });
        assert.deepEqual(ended.map(e => [e.title, e.end, e.live]), [['Packers v Bears', NOW - 40 * M, false]], 'ended over 4 h ago is gone');
        assert.equal(ended[0].channels[0].end, NOW - 40 * M);
        assert.deepEqual(await ev.endedEvents({ leagues: new Set(['Basketball']) }), []);
    } finally {
        for (const id of rows) d.prepare('DELETE FROM epg_programs WHERE id = ?').run(id);
        ev.reset();
    }
});

// #297 item 3: C-I is built from the guide, so a game left /events when its slot ended although it was still being played
// (the front page kept it live on its channel). While the score collector's card for the game is ongoing for the account,
// as the front reads it (its delay; fresh), the event stays: live, on the channel it was on, its end rolled on 10 minutes.
// Read once a minute, as the answer is kept (so each step below asks at another minute).
test('#297: a game still being played past its guide slot stays in /events, live on its channel, until the collector says it is over', async () => {
    const ev = load('services/sportsEvents.mts');
    const dashboard = load('services/sportsDashboard.mts');
    const d = sqlite.getDb();
    await follow(['NFL']);
    const row = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 99, ?, ?, ?, ?)')
        .run('fs505', NOW - 3 * H, NOW - 20 * M, 'NFL: Packers v Bears', JSON.stringify(['Sport', 'American Football'])).lastInsertRowid;
    const store = dashboard.store();
    store.updatePreferences(adminUser.id, { revision: store.preferences(adminUser.id).revision, scoreDelaySeconds: 0 }); // the viewer keeps 90 s
    const card = (state, scores) => ({ id: 'espn:football/nfl:297001', league: 'NFL', start: NOW - 3 * H, end: null, title: 'Green Bay Packers v Chicago Bears',
        session: null, circuit: null, format: null,
        competitors: [{ id: '9', name: 'Green Bay Packers', aliases: ['Green Bay Packers', 'Packers', 'GB'], logo: null },
            { id: '3', name: 'Chicago Bears', aliases: ['Chicago Bears', 'Bears', 'CHI'], logo: null }],
        snapshot: { state, progress: {}, scores, situation: null } });
    const minute = Math.floor(NOW / M) * M;
    const packers = (body) => body.events.find(e => e.title === 'Packers v Bears');
    try {
        ev.reset();
        assert.equal(packers(await ev.eventsFor({ hours: 6, pastSlot: true, userId: adminUser.id, now: minute - M })), undefined, 'no card: gone with its slot, as before');
        store.ingest([card('live', ['17', '14'])], minute - 5 * M);
        store.ingest([card('live', ['17', '14'])], minute - 30000);
        const listed = packers(await ev.eventsFor({ hours: 6, pastSlot: true, userId: adminUser.id, now: minute }));
        assert.ok(listed, 'listed while the collector says it is live');
        assert.deepEqual([listed.kind, listed.live, listed.end, listed.start], ['event', true, minute + 10 * M, NOW - 3 * H]);
        assert.deepEqual(listed.channels.map(c => [c.name, c.start, c.end]), [['Fox Sports 505 SD', NOW - 3 * H, minute + 10 * M]], 'the channel it was on, rolled on');
        assert.deepEqual(Object.keys(listed).sort(), ['aliases', 'channels', 'end', 'id', 'kind', 'league', 'live', 'start', 'title'], 'C-I\'s shape, nothing added');
        assert.deepEqual(Object.keys(listed.channels[0]).sort(), ['end', 'id', 'logo', 'name', 'nameKey', 'number', 'quality', 'sourceId', 'stableId', 'start']);
        // the serialised answer (GET /events) is the same, at its minute
        const r = await ev.eventsResponse({ hours: 6, pastSlot: true, userId: adminUser.id, now: NOW });
        assert.deepEqual(JSON.parse(r.body.toString()), await ev.eventsFor({ hours: 6, pastSlot: true, userId: adminUser.id, now: minute }));
        assert.ok(packers(await events('?hours=6')), 'GET /api/sports/events');
        // only GET /events asks for it: the recording rules, the front page and the dashboard read the guide's airings
        // (and apply #191's overrun rule to the ended ones themselves)
        assert.equal(packers(await ev.eventsFor({ hours: 6, userId: adminUser.id, now: minute })), undefined, 'eventsFor without pastSlot');
        const front = await ev.eventsResponse({ reach: true, userId: adminUser.id, now: NOW });
        assert.equal(packers(JSON.parse(front.body.toString())), undefined, 'the front page\'s reading');
        // the final: gone for the account with no delay, still live for one with 90 s until its delay has passed
        store.ingest([card('finished', ['24', '21'])], minute + 30000);
        assert.equal(packers(await ev.eventsFor({ hours: 6, pastSlot: true, userId: adminUser.id, now: minute + M })), undefined, 'over: gone');
        assert.ok(packers(await ev.eventsFor({ hours: 6, pastSlot: true, userId: viewer.id, now: minute + M })), 'the viewer\'s delayed view is still live');
        assert.equal(packers(await ev.eventsFor({ hours: 6, pastSlot: true, userId: viewer.id, now: minute + 2 * M })), undefined, 'and gone once it is over for them too');
        // a stale card (a cooldown) does not keep it
        store.forget(['espn:football/nfl:297001']);
        store.ingest([card('live', ['17', '14'])], minute - 10 * M);
        assert.equal(packers(await ev.eventsFor({ hours: 6, pastSlot: true, userId: adminUser.id, now: minute + 3 * M })), undefined, 'not fresh: gone');
        // the collector off: as before
        store.ingest([card('live', ['17', '14'])], minute + 4 * M - 30000);
        process.env.PIGTV_SPORT_FIXTURES = '0';
        try { assert.equal(packers(await ev.eventsFor({ hours: 6, pastSlot: true, userId: adminUser.id, now: minute + 4 * M })), undefined, 'collector off'); }
        finally { delete process.env.PIGTV_SPORT_FIXTURES; }
    } finally {
        d.prepare('DELETE FROM epg_programs WHERE id = ?').run(row);
        store.forget(['espn:football/nfl:297001']);
        store.updatePreferences(adminUser.id, { revision: store.preferences(adminUser.id).revision, scoreDelaySeconds: 90 });
        await follow([]);
        ev.reset();
    }
});

// #21 (0340, C-P): the F1 page's route, with ESPN answered from the captured fixture (the page's own tests are in
// sport-page-f1.test.js; this is the route, its flag and its auth).
test('/api/sports/pages/f1 answers the F1 page to any user, and /api/info advertises it', async () => {
    assert.equal((await call('GET', '/api/info')).body.features.sportPages, true);
    const f1 = load('services/sportPageF1.mts');
    const { answers } = require('./fixtures/sport-page-f1.json');
    const realGet = f1.fetcher.get;
    f1.fetcher.get = async (url) => {
        const u = new URL(url);
        const key = u.pathname.endsWith('/racing/f1/scoreboard') ? (u.searchParams.get('dates') ? `/scoreboard?dates=${u.searchParams.get('dates')}` : '/scoreboard')
            : u.pathname.endsWith('/racing/f1/standings') ? 'standings' : `core${u.pathname.split('/leagues/f1')[1]}`;
        return key in answers ? { ok: true, json: answers[key] } : { ok: false, error: 'HTTP 404' };
    };
    f1.reset();
    // The fixture's weekends end on 2 Nov 2026: the page is asked as of 28 Oct, so it does not depend on today's date.
    const realNow = Date.now;
    Date.now = () => Date.UTC(2026, 9, 28, 12);
    try {
        const r = await call('GET', '/api/sports/pages/f1', { token: viewerToken });
        assert.equal(r.status, 200);
        assert.equal(r.body.available, true);
        assert.equal(r.body.weekend.rounds, 25);
        assert.ok(Array.isArray(r.body.weekend.sessions));
        assert.equal((await call('GET', '/api/sports/pages/f1', { token: null })).status, 401);
    } finally {
        Date.now = realNow;
        f1.fetcher.get = realGet;
        f1.reset();
    }
});

// #21 (0379, C-Q): the NFL page's route, its flag and its auth (the page's own tests are in sport-page-nfl.test.js).
test('/api/sports/pages/nfl answers the NFL page to any user, and /api/info advertises it', async () => {
    assert.equal((await call('GET', '/api/info')).body.features.sportPageNfl, true);
    const nfl = load('services/sportPageNFL.mts');
    const fx = (name) => require(`./fixtures/espn/nfl/${name}`);
    const realGet = nfl.fetcher.get;
    nfl.fetcher.get = async (url) => ({ ok: true, json: /standings/.test(url) ? fx('standings.json') : /week=7/.test(url) ? fx('scoreboard-week7.json') : fx('scoreboard-week8.json') });
    nfl.reset();
    try {
        const r = await call('GET', '/api/sports/pages/nfl', { token: viewerToken });
        assert.equal(r.status, 200);
        assert.equal(r.body.available, true);
        assert.deepEqual(r.body.weeks.map(w => w.label), ['Week 7', 'Week 8']);
        assert.ok(r.body.weeks.every(w => w.games.every(g => Array.isArray(g.channels))));
        assert.equal(r.body.standings.divisions.length, 8);
        assert.ok(!JSON.stringify(r.body).includes('espncdn'), 'team logos go through the logo cache');
        assert.equal((await call('GET', '/api/sports/pages/nfl', { token: null })).status, 401);
    } finally {
        nfl.fetcher.get = realGet;
        nfl.reset();
    }
});

// #21 (0388, C-T): any other team league's page: its route, flag, auth and 404s (the page's own tests are in
// sport-page-league.test.js).
test('/api/sports/pages/league/:league answers a league page to any user; /api/info lists the leagues; NFL, F1, IPL and unknown are 404', async () => {
    const leagues = (await call('GET', '/api/info')).body.features.sportPageLeagues;
    assert.ok(Array.isArray(leagues) && leagues.includes('AFL') && leagues.includes('Super Rugby') && leagues.includes('Champions League'));
    for (const own of ['NFL', 'F1', 'IPL', 'BBL']) assert.ok(!leagues.includes(own), own);
    const lp = load('services/sportPageLeague.mts');
    const fx = (name) => require(`./fixtures/espn/league/${name}.json`);
    const realGet = lp.fetcher.get;
    lp.reset();
    try {
        lp.fetcher.get = async () => ({ ok: false, error: 'HTTP 503' });
        let r = await call('GET', '/api/sports/pages/league/AFL', { token: viewerToken });
        assert.equal(r.status, 200);
        assert.deepEqual(r.body, { available: false }, 'nothing until ESPN first answers');
        lp.reset();
        lp.fetcher.get = async (url) => /afl\/scoreboard$/.test(url) ? { ok: true, json: fx('afl-scoreboard') }
            : /week=4/.test(url) ? { ok: true, json: fx('afl-week4') } : /afl\/standings/.test(url) ? { ok: true, json: fx('afl-standings') } : { ok: false, error: 'HTTP 400' };
        r = await call('GET', '/api/sports/pages/league/AFL', { token: viewerToken });
        assert.equal(r.status, 200);
        assert.equal(r.body.available, true);
        assert.equal(r.body.league, 'AFL');
        assert.deepEqual(r.body.rounds.map(x => x.label), ['Preliminary Finals', 'Grand Final']);
        assert.ok(r.body.rounds.every(x => x.games.every(g => Array.isArray(g.channels))));
        assert.equal(r.body.following, null);
        assert.ok(!JSON.stringify(r.body).includes('espncdn'), 'team logos go through the logo cache');
        assert.ok(!JSON.stringify(r.body).includes('aliases'), 'the join\'s names stay on the server');
        for (const no of ['NFL', 'F1', 'IPL', 'Quidditch']) {
            const x = await call('GET', `/api/sports/pages/league/${no}`, { token: viewerToken });
            assert.equal(x.status, 404, no);
            assert.equal(typeof x.body.error, 'string');
        }
        assert.equal((await call('GET', '/api/sports/pages/league/Super%20Rugby', { token: null })).status, 401);
        process.env.PIGTV_SPORT_FIXTURES = '0';
        assert.deepEqual((await call('GET', '/api/info')).body.features.sportPageLeagues, [], 'empty with fixtures off');
        assert.equal((await call('GET', '/api/sports/pages/league/AFL', { token: viewerToken })).status, 404);
    } finally {
        delete process.env.PIGTV_SPORT_FIXTURES;
        lp.fetcher.get = realGet;
        lp.reset();
    }
});

test('the same game on three channels is one event; a different game at the same time is another', async () => {
    const body = await events();
    assert.ok(body.now <= Date.now() && Date.now() - body.now < 65000, "now is the start of the current minute (the answer is kept per minute)");
    const nfl = find(body, 'NFL');
    assert.equal(nfl.length, 1, JSON.stringify(titles(body)));
    assert.deepEqual(nfl[0].channels.map(c => c.name).sort(), ['ESPN 2 HD', 'Fox Sports 505 SD', 'Sky Sports UHD']);
    assert.equal(nfl[0].title, 'Chiefs v Bills', 'the cleanest form names it (0150)');
    assert.deepEqual([...nfl[0].aliases].sort(), ['LIVE: NFL: Chiefs vs Bills (HD)', 'NFL Chiefs v Bills [Sky]', 'NFL: Chiefs v Bills']);
    assert.equal(nfl[0].kind, 'event');
    assert.equal(nfl[0].start, NOW - 45 * M);
    assert.equal(nfl[0].end, NOW + 150 * M);
    assert.equal(nfl[0].live, true);
    assert.equal(nfl[0].league, 'American Football', 'the most specific category');
    assert.match(nfl[0].id, /^[0-9a-f]{16}$/);
    const nba = find(body, 'NBA');
    assert.equal(nba.length, 2, 'the later, non-overlapping airing is its own item');
    assert.deepEqual(nba.map(e => e.live), [true, false]);
    assert.deepEqual(nba.map(e => e.kind), ['event', 'replay'], '0152: the same game 5 h later is a replay of the first airing');
});

// #20: a merged event spans every channel's airing; each channel also says when its own airing runs, so the client
// acts (Watch, Record, Watch when it starts) on the chosen channel's window, not the merged one.
test('#20: each channel of an event carries its own airing times', async () => {
    const own = ev => Object.fromEntries(ev.channels.map(c => [c.name, [c.start - NOW, c.end - NOW]]));
    const want = { 'Sky Sports UHD': [-45 * M, 150 * M], 'ESPN 2 HD': [-30 * M, 150 * M], 'Fox Sports 505 SD': [-30 * M, 150 * M] };
    assert.deepEqual(own(find(await events(), 'NFL')[0]), want, 'the served answer');
    const direct = await load('services/sportsEvents.mts').eventsFor({ hours: 6 });
    assert.deepEqual(own(direct.events.find(e => e.title === 'Chiefs v Bills')), want, 'eventsFor');
});

test('(a) an EPG category in the sport vocabulary makes a programme sport', async () => {
    const body = await events('?hours=24');
    assert.equal(find(body, 'Rugby').length, 1);
    assert.equal(find(body, 'Rugby')[0].league, 'Rugby Union');
    assert.equal(find(body, 'Golf')[0].league, 'Golf');
});

test('(c) a C-H sport category channel with a live-looking title is sport; the same title elsewhere is not', async () => {
    const body = await events();
    const game = find(body, 'Liverpool');
    assert.equal(game.length, 1);
    assert.deepEqual(game[0].channels.map(c => c.name), ['Kayo 1'], 'once, though cross-listed; not Seven (not a sport category)');
    assert.equal(game[0].league, 'Sport');
    assert.equal(find(body, 'Fishing').length, 0, 'a sport channel\'s programme that does not read like an event');
});

test('non-events are excluded; hidden channels and categories never count', async () => {
    const body = await events('?hours=24');
    assert.equal(find(body, 'NFL Highlights').length, 0);
    assert.equal(find(body, 'Sports Tonight').length, 0, 'a News category');
    assert.equal(find(body, 'Cricket').length, 0);
    assert.equal(find(body, 'F1').length, 0, 'no category and not followed yet');
});

test('(b) a followed league makes a programme sport and names the league; highlights stay a show', async () => {
    assert.equal((await follow(['F1', 'NFL'])).status, 200);
    try {
        const body = await events('?hours=24');
        assert.equal(find(body, 'F1')[0].league, 'F1');
        assert.equal(find(body, 'F1')[0].title, 'Monaco Grand Prix');
        assert.equal(find(body, 'NFL Highlights').length, 0, 'NFL is followed, but highlights are a show (0150)');
        const all = await events('?hours=24&include=all');
        assert.deepEqual(find(all, 'NFL Highlights').map(e => [e.kind, e.league]), [['show', 'NFL']]);
        assert.equal(find(body, 'NFL Chiefs')[0].league, 'NFL', 'the keyword beats the category');
    } finally {
        await follow([]);
    }
    assert.equal(find(await events('?hours=24'), 'F1').length, 0, 'unfollowed again');
});

test('channels are ordered by quality, then health ok, then favourite, then guide order', async () => {
    const body = await events();
    assert.deepEqual(find(body, 'NFL')[0].channels.map(c => c.quality), ['UHD', 'HD', 'SD']);
    const nflSky = find(body, 'NFL')[0].channels[0];
    // #20 (0337): plus the channel's own airing times, additive.
    assert.deepEqual(Object.keys(nflSky).sort(), ['end', 'id', 'logo', 'name', 'nameKey', 'number', 'quality', 'sourceId', 'stableId', 'start']);
    assert.equal(nflSky.sourceId, source.id);
    assert.equal(typeof nflSky.number, 'number');

    const rugby = async (token) => find(await events('?hours=24', token), 'Rugby')[0].channels.map(c => c.name);
    // Guide order alone: Kayo 2 HD before ESPN 2 HD, Seven before ESPN.
    assert.deepEqual(await rugby(), ['Kayo 2 HD', 'ESPN 2 HD', 'Seven', 'ESPN']);

    // A good start on ESPN 2 HD puts it ahead of the other HD channel.
    const d = sqlite.getDb();
    const espn2 = d.prepare(`SELECT stable_id FROM playlist_items WHERE name = 'ESPN 2 HD'`).get().stable_id;
    d.prepare('INSERT INTO channel_health (source_id, channel_key, name, at, ok, watched_sec) VALUES (?, ?, ?, ?, 1, 60)').run(source.id, espn2, 'ESPN 2 HD', Date.now());
    load('services/channelHealth.mts').reset();
    assert.deepEqual(await rugby(), ['ESPN 2 HD', 'Kayo 2 HD', 'Seven', 'ESPN']);

    // The viewer's favourite ESPN goes ahead of Seven for the viewer only.
    const espn = d.prepare(`SELECT item_id, stable_id FROM playlist_items WHERE name = 'ESPN'`).get();
    d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', ?)`)
        .run(String(viewer.id), source.id, espn.item_id, espn.stable_id);
    assert.deepEqual(await rugby(viewerToken), ['ESPN 2 HD', 'Kayo 2 HD', 'ESPN', 'Seven']);
    assert.deepEqual(await rugby(), ['ESPN 2 HD', 'Kayo 2 HD', 'Seven', 'ESPN']);
});

test('events are live first, then upcoming, each by start; then replays', async () => {
    const body = await events('?hours=24');
    const kinds = body.events.map(e => e.kind);
    assert.deepEqual([...new Set(kinds)], ['event', 'replay'], 'events, then replays (0150)');
    const list = body.events.filter(e => e.kind === 'event');
    const live = list.filter(e => e.live);
    assert.ok(live.length >= 3);
    assert.ok(list.slice(0, live.length).every(e => e.live), 'live ones first');
    for (let i = 1; i < list.length; i++) {
        const [a, b] = [list[i - 1], list[i]];
        if (a.live === b.live) assert.ok(a.start <= b.start, `${a.title} before ${b.title}`);
    }
});

test('0150: replays are listed by default with kind "replay"; shows and placeholders only with include=all', async () => {
    const body = await events('?hours=24');
    const replay = find(body, 'Classic: Chiefs');
    assert.deepEqual(replay.map(e => [e.kind, e.title]), [['replay', 'Chiefs v Bills']], 'not merged into the live game');
    assert.equal(find(body, 'NFL: Chiefs')[0].kind, 'event');
    assert.ok(body.events.every(e => e.kind === 'event' || e.kind === 'replay'));
    assert.equal(find(body, 'NFL Highlights').length, 0);
    assert.equal(find(body, 'Sports Tonight').length, 0);

    const all = await events('?hours=24&include=all');
    assert.deepEqual(find(all, 'NFL Highlights').map(e => e.kind), ['show']);
    assert.deepEqual(find(all, 'Sports Tonight').map(e => e.kind), ['show']);
    assert.ok(all.events.length > body.events.length);
    const order = { event: 0, replay: 1, show: 2, placeholder: 3 };
    assert.ok(all.events.every((e, i) => i === 0 || order[all.events[i - 1].kind] <= order[e.kind]), 'grouped by kind');
    assert.ok(!('kindRule' in all.events[0]), 'the rule is for the admin preview');
});

test('hours defaults to 6 and is clamped to 1-72 (0153: a whole weekend; was 24)', async () => {
    assert.equal(find(await events(), 'Golf').length, 0, 'starts in 10 h');
    assert.equal(find(await events('?hours=12'), 'Golf').length, 1);
    const day = await events('?hours=24');
    assert.equal(find(day, 'Tennis').length, 0, '30 h away is beyond 24');
    const all = await events('?hours=99');
    assert.equal(find(all, 'Golf').length, 1, '99 is 72');
    assert.equal(find(all, 'Tennis').length, 1, '30 h away is within 72');
    assert.equal(find(all, 'Darts').length, 1, '70 h away is within 72');
    assert.equal(find(all, 'Snooker').length, 0, '80 h away is beyond 72');
    assert.equal(find(await events('?hours=72'), 'Darts').length, 1);
    const one = await events('?hours=0');
    assert.equal(find(one, 'Rugby').length, 0, '0 is 1 hour: the rugby starts in 3');
    assert.ok(one.events.length >= 3 && one.events.every(e => e.live || e.start < Date.now() + H));
    assert.equal(find(await events('?hours=abc'), 'NBA').length, 2, 'not a number: the default 6 (the second NBA starts in 5 h)');
});

// #291: since D-42 the event list follows leagues only (classify); a team written "League: Team" is a sport recording
// rule's match (ruleCandidates.sportCandidates: compileFollow + followedKeyword over C-I's events), as the Apple and web
// clients' "Record every ..." send it.
test('0185: a sport rule\'s team ("NFL: Arizona Cardinals") follows its games by full name, or by a short name inside its league', async () => {
    const ev = load('services/sportsEvents.mts');
    const roster = [
        { displayName: 'Arizona Cardinals', shortDisplayName: 'Cardinals', name: 'Cardinals', location: 'Arizona', abbreviation: 'ARI' },
        { displayName: 'Seattle Seahawks', shortDisplayName: 'Seahawks', name: 'Seahawks', location: 'Seattle', abbreviation: 'SEA' },
        { displayName: 'New York Giants', shortDisplayName: 'Giants', name: 'Giants', location: 'New York', abbreviation: 'NYG' },
        { displayName: 'New York Jets', shortDisplayName: 'Jets', name: 'Jets', location: 'New York', abbreviation: 'NYJ' }
    ];
    sqlite.getDb().prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run('NFL', JSON.stringify(roster), Date.now());
    const compiled = ev.compileFollow(['NFL: Arizona Cardinals', 'nfl: New York Jets']);
    // the leagues the rule is given: C-I's event league, as its title or a category names it
    const { detectLeague } = load('services/sportsClassify.mts');
    const keywordOf = (follow, title, categories = []) => ev.followedKeyword(follow, title, categories, [title, ...categories].map(detectLeague).filter(Boolean))?.keyword ?? null;
    const hit = (title, categories = []) => { const k = keywordOf(compiled, title, categories); return k && { match: k }; };
    assert.deepEqual(hit('Arizona Cardinals at Seattle Seahawks'), { match: 'NFL: Arizona Cardinals' }, 'the full name needs no league');
    assert.equal(hit('NFL: Cardinals @ Seahawks').match, 'NFL: Arizona Cardinals', 'the nickname, in an NFL programme');
    assert.equal(hit('Arizona at Seattle', ['NFL']).match, 'NFL: Arizona Cardinals', 'the place, when one team has it');
    assert.equal(hit('MLB: St. Louis Cardinals at Chicago Cubs'), null, 'another league\'s Cardinals');
    assert.equal(hit('Cardinals in the Vatican'), null, 'the nickname alone, outside the league');
    assert.equal(hit('NFL: Seahawks @ 49ers'), null, 'another NFL game is not followed');
    assert.equal(hit('NFL: New York at Dallas'), null, 'a place two teams share names neither');
    assert.equal(hit('NFL: Jets @ Bills').match, 'nfl: New York Jets');
    // With no roster yet, the name as written still works.
    const bare = ev.compileFollow(['EPL: Arsenal']);
    assert.equal(keywordOf(bare, 'Premier League: Arsenal v Leeds United'), 'EPL: Arsenal');
    // A free keyword ("Chiefs"), as a rule's match, by whole words
    assert.equal(keywordOf(ev.compileFollow(['Chiefs']), 'NFL: Chiefs v Bills'), 'Chiefs');
    assert.equal(keywordOf(ev.compileFollow(['Chiefs']), 'NFL: Chiefsville v Bills'), null);
    // the event list's own reading (classify) follows leagues alone: a team or free keyword there finds nothing more
    assert.equal(ev.classify({ title: 'Arizona Cardinals at Seattle Seahawks', categories: [] }, compiled), null);
    // The followed team's league gets its fixtures fetched.
    await follow(['NFL']);
    assert.deepEqual([...load('services/sportsFixtures.mts').neededLeagues()], ['NFL']);
    await follow([]);
    sqlite.getDb().prepare('DELETE FROM sport_fixture_teams').run();
});

test('D-42 (#195): the follow list is retired: read-only for the admin, the followed leagues count', async () => {
    await follow(['NFL']);
    const read = (await call('GET', '/api/sports/follow')).body;
    assert.deepEqual(read.keywords, ['NFL']);
    assert.deepEqual(read.leagues.find(l => l.name === 'EPL'), { name: 'EPL', fixtures: true, teams: true });
    assert.equal((await call('GET', '/api/sports/follow', { token: viewerToken })).status, 403);
    // An account following a league makes it count, without any keyword (D-42).
    await follow([]);
    const prefs = load('services/sportPagePrefs.mts');
    prefs.setFollows(viewer.id, { sports: [{ sport: 'Basketball', leagues: ['NBA'] }] });
    assert.deepEqual(load('services/sportsEvents.mts').getFollow(), ['NBA']);
    prefs.setFollows(viewer.id, { sports: [] });
    assert.deepEqual(load('services/sportsEvents.mts').getFollow(), [], 'an unfollowed league stops counting');
});

test('#270: only the leagues accounts follow count; an owner with no follows starts from nothing', async () => {
    const d = sqlite.getDb();
    const ev = load('services/sportsEvents.mts');
    const prefs = load('services/sportPagePrefs.mts');
    try {
        // 1162: the old keyword table (sports_follow) is dropped at start-up (unused-schema.test.js).
        d.prepare('DELETE FROM sport_follows WHERE user_id = ?').run(adminUser.id);
        d.prepare(`DELETE FROM meta WHERE key = 'sport_page_prefs'`).run();
        assert.deepEqual(prefs.follows(adminUser.id).sports, []);
        ev.followsChanged();
        assert.deepEqual(ev.getFollow(), []);
        assert.deepEqual([...load('services/sportsFixtures.mts').neededLeagues()], [], 'and fetches no fixtures');
        assert.deepEqual((await call('GET', '/api/sports/follow')).body.keywords, []);
        prefs.setFollows(adminUser.id, { sports: [{ sport: 'Basketball', leagues: ['NBA'] }] });
        assert.deepEqual(ev.getFollow(), ['NBA']);
        assert.deepEqual((await call('GET', '/api/sports/follow')).body.keywords, ['NBA'], 'the account follows only');
        assert.deepEqual([...load('services/sportsFixtures.mts').neededLeagues()], ['NBA']);
    } finally {
        prefs.setFollows(adminUser.id, { sports: [] });
    }
});

test('the preview is admin only and says which rule matched', async () => {
    await follow(['F1']);
    try {
        const { status, body } = await call('GET', '/api/sports/preview');
        assert.equal(status, 200);
        const rule = (prefix) => { const e = find(body, prefix)[0]; return e && [e.rule, e.match]; };
        assert.deepEqual(rule('F1'), ['keyword', 'F1']);
        assert.deepEqual(rule('Rugby'), ['category', 'Sport']);
        assert.deepEqual(rule('Liverpool'), ['sportChannel', 'Sport category + live title']);
        assert.equal(find(body, 'Golf').length, 1, 'the next 72 hours (0153)');
        assert.equal(find(body, 'Darts').length, 1, 'the whole weekend');
        assert.equal(find(body, 'Snooker').length, 0);
        // 0150: every kind, with why
        assert.equal(find(body, 'F1')[0].kindRule, 'event: a session (Race)');
        assert.deepEqual(find(body, 'NFL Highlights').map(e => [e.kind, e.kindRule]), [['show', 'show: highlights ("highlights")']]);
        assert.equal(find(body, 'Classic: Chiefs')[0].kindRule, 'replay: a game with "classic"');
    } finally {
        await follow([]);
    }
    assert.equal((await call('GET', '/api/sports/preview', { token: viewerToken })).status, 403);
});

test('events are for any signed-in user or device, not anonymous callers', async () => {
    assert.equal((await call('GET', '/api/sports/events', { token: viewerToken })).status, 200);
    assert.equal((await call('GET', '/api/sports/events', { token: null })).status, 401);
});

test('the list is built once per 5 minutes (0153; a minute before) and guide version, not per request', async t => {
    // Keep cache identity within one bucket; performance.now() still measures real elapsed time.
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const svc = load('services/sportsEvents.mts');
    svc.reset();
    await call('GET', '/api/sports/events');
    const builds = svc.stats.builds;
    await call('GET', '/api/sports/events?hours=24');
    await call('GET', '/api/sports/events', { token: viewerToken });
    assert.equal(svc.stats.builds, builds, 'served from the cache');
    svc.followsChanged();
    await call('GET', '/api/sports/events');
    assert.equal(svc.stats.builds, builds + 1, 'a new follow list rebuilds it');
});

test('normalisation: case, live, channel tags, quality markers, punctuation and vs', () => {
    const { normaliseTitle } = load('services/sportsEvents.mts');
    assert.equal(normaliseTitle('LIVE: NFL: Chiefs vs. Bills (HD)'), 'nfl chiefs v bills');
    assert.equal(normaliseTitle('NFL - Chiefs v Bills [Kayo] 4K'), 'nfl chiefs v bills');
    assert.equal(normaliseTitle('ESPN: NFL Chiefs v Bills (Live)', 'ESPN HD'), 'nfl chiefs v bills', 'the channel\'s own name');
    assert.equal(normaliseTitle('Liverpool UHD'), 'liverpool');
    assert.equal(normaliseTitle('Deliverance'), 'deliverance', 'only whole words');
});

test('quality comes from the channel name: FHD is its own label, superscript tags count (#265)', () => {
    const { qualityFromName } = load('services/sportsEvents.mts');
    assert.deepEqual(['Sky Sports UHD', 'ESPN 4K', 'Fox 505 FHD', 'Kayo HD', 'ESPN SD', 'ESPN', 'HDTV', 'UK| SKY SPORTS F1 ᵁᴴᴰ'].map(qualityFromName),
        ['UHD', 'UHD', 'FHD', 'HD', 'SD', null, null, 'UHD']);
});

// C-I asks for a request under ~100 ms warm on 1,000 channels x 30 programmes. Measured, and
// printed; the bounds asserted here are loose because CI runs every file at once on 2 vCPUs.
test('1,000 channels x 30 programmes: built once, then served from the cache', perf, async t => {
    // Keep cache identity within one bucket; performance.now() still measures real elapsed time.
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const d = sqlite.getDb();
    const svc = load('services/sportsEvents.mts');
    const insItem = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden)
                               VALUES (?, 500, ?, 'live', ?, 'Bulk', ?, ?, ?, 0)`);
    const insProg = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 500, ?, ?, ?, ?)');
    const cats = ['["Sport","Football"]', '["Movie"]', '["News"]', '["Sport","Tennis"]', null];
    d.transaction(() => {
        for (let c = 0; c < 1000; c++) {
            insItem.run(`500:b${c}`, `b${c}`, `Bulk ${c}${c % 3 === 0 ? ' HD' : ''}`, c, `sb${c}`, `bulk${c}`);
            for (let p = 0; p < 30; p++) {
                const start = NOW - 2 * H + p * H;
                insProg.run(`bulk${c}`, start, start + H, `Programme ${(c * 7 + p) % 400} v Team ${p % 11}`, cats[(c + p) % cats.length]);
            }
        }
    })();
    try {
        svc.reset();
        const t0 = performance.now();
        const cold = await call('GET', '/api/sports/events?hours=24');
        const coldMs = performance.now() - t0;
        const builds = svc.stats.builds;
        const warm = [];
        for (let i = 0; i < 5; i++) {
            const t = performance.now();
            await call('GET', '/api/sports/events?hours=24');
            warm.push(performance.now() - t);
        }
        warm.sort((a, b) => a - b);
        console.log(`# sports events, 1,000 channels x 30 programmes: ${cold.body.events.length} events; cold ${coldMs.toFixed(0)} ms (build ${svc.stats.lastBuildMs.toFixed(0)} ms), warm median ${warm[2].toFixed(1)} ms`);
        assert.equal(svc.stats.builds, builds, 'warm requests do not rebuild');
        assert.ok(cold.body.events.length > 100);
        assert.ok(warm[2] < 1000, `warm median ${warm[2]} ms`);
    } finally {
        d.prepare('DELETE FROM playlist_items WHERE source_id = 500').run();
        d.prepare('DELETE FROM epg_programs WHERE source_id = 500').run();
        svc.reset();
    }
});

// 0153: the build covers 72 h ahead (a whole weekend) and, since 0152, reads the 36 h before now.
// The same 1,000 channels with hourly programmes over that whole span: 108 per channel.
test('1,000 channels x 108 hours (36 h back, 72 h ahead): built once, then served from the cache', perf, async t => {
    // Keep cache identity within one bucket; performance.now() still measures real elapsed time.
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const d = sqlite.getDb();
    const svc = load('services/sportsEvents.mts');
    const insItem = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden)
                               VALUES (?, 501, ?, 'live', ?, 'Bulk', ?, ?, ?, 0)`);
    const insProg = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 501, ?, ?, ?, ?)');
    const cats = ['["Sport","Football"]', '["Movie"]', '["News"]', '["Sport","Tennis"]', null];
    d.transaction(() => {
        for (let c = 0; c < 1000; c++) {
            insItem.run(`501:w${c}`, `w${c}`, `Weekend ${c}${c % 3 === 0 ? ' HD' : ''}`, c, `sw${c}`, `wknd${c}`);
            for (let p = 0; p < 108; p++) {
                const start = NOW - 36 * H + p * H;
                insProg.run(`wknd${c}`, start, start + H, `Programme ${(c * 7 + p) % 400} v Team ${p % 11}`, cats[(c + p) % cats.length]);
            }
        }
    })();
    try {
        svc.reset();
        const t0 = performance.now();
        const cold = await call('GET', '/api/sports/events?hours=72');
        const coldMs = performance.now() - t0;
        const builds = svc.stats.builds;
        const warm = [];
        for (let i = 0; i < 5; i++) {
            const t = performance.now();
            await call('GET', '/api/sports/events?hours=72');
            warm.push(performance.now() - t);
        }
        warm.sort((a, b) => a - b);
        console.log(`# sports events, 1,000 channels x 108 hours: ${cold.body.events.length} events; cold ${coldMs.toFixed(0)} ms (build ${svc.stats.lastBuildMs.toFixed(0)} ms), warm median ${warm[2].toFixed(1)} ms`);
        assert.equal(svc.stats.builds, builds, 'warm requests do not rebuild');
        assert.ok(cold.body.events.every(e => e.end > cold.body.now && e.start < cold.body.now + 72 * H), 'nothing past or beyond 72 h');
        assert.ok(cold.body.events.some(e => e.start > cold.body.now + 60 * H), 'the third day is in');
        assert.ok(warm[2] < 2000, `warm median ${warm[2]} ms`);
    } finally {
        d.prepare('DELETE FROM playlist_items WHERE source_id = 501').run();
        d.prepare('DELETE FROM epg_programs WHERE source_id = 501').run();
        svc.reset();
    }
});

test('a sync logs how far ahead the guide reaches, and says when it is less than 72 h', () => {
    const { epgCoverageLine } = sync;
    const now = Date.parse('2026-09-25T00:00:00Z');
    assert.equal(epgCoverageLine(now + 96 * H, now), '[Sync] EPG covers until 2026-09-29T00:00:00.000Z, 96 h ahead');
    assert.equal(epgCoverageLine(now + 48 * H, now),
        '[Sync] EPG covers until 2026-09-27T00:00:00.000Z, 48 h ahead (less than the 72 h the Sport list looks ahead)');
    assert.equal(epgCoverageLine(0, now), '[Sync] EPG coverage: no programme has an end time');
});

test('0153: one build serves 5 minutes, and still covers the full 72 h at the end of them', async () => {
    const svc = load('services/sportsEvents.mts');
    const bucket = Math.floor(NOW / (5 * M)) * 5 * M + 10 * 5 * M; // a bucket boundary in the future
    const late = bucket + 5 * M - 1000;
    // starts 72 h after the late request, less 2 minutes: beyond 72 h of the build's own start
    const d = sqlite.getDb();
    d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 99, ?, ?, ?, ?)')
        .run('sky', late + 72 * H - 2 * M, late + 73 * H, 'Bowls: World Final', '["Bowls"]');
    try {
        svc.reset();
        assert.equal((await svc.eventsFor({ now: bucket, hours: 72 })).events.filter(e => e.aliases.includes('Bowls: World Final')).length, 0,
            'the first request: beyond its 72 h');
        const builds = svc.stats.builds;
        const { events: list } = await svc.eventsFor({ now: late, hours: 72 });
        assert.equal(svc.stats.builds, builds, 'no rebuild within the 5 minutes');
        assert.equal(list.filter(e => e.aliases.includes('Bowls: World Final')).length, 1, 'the late request still sees its whole 72 h');
        // R09: the next bucket is stale when asked: the request is served the old result at once
        // and the rebuild runs on the worker
        await svc.eventsFor({ now: bucket + 5 * M, hours: 72 });
        await svc.idle();
        assert.equal(svc.stats.builds, builds + 1, 'the next bucket rebuilds');
    } finally {
        d.prepare(`DELETE FROM epg_programs WHERE title = 'Bowls: World Final'`).run();
        svc.reset();
    }
});

// The answer is kept per minute and carries an ETag: a client that sends If-None-Match gets a 304
// while nothing changed; one that does not (the Apple client today) gets the 200 it always did.
test('/events: ETag and 304 when unchanged; no If-None-Match is a plain 200; the same bytes either way', async () => {
    const svc = load('services/sportsEvents.mts');
    svc.reset();
    sqlite.getDb().prepare('DELETE FROM favorites').run(); // earlier tests leave the viewer a favourite
    // the answer is per minute: do not straddle a minute boundary
    if (60000 - (Date.now() % 60000) < 4000) await new Promise(r => setTimeout(r, 4100));
    // node:http, not fetch: fetch adds `Cache-Control: no-cache` to a conditional request, which is
    // (correctly) never answered with a 304; URLSession and the browsers do not
    const get = (headers = {}, token = adminToken) => new Promise((resolve, reject) => {
        require('node:http').get(`${base}/api/sports/events?hours=72`, { headers: { Authorization: `Bearer ${token}`, ...headers } }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: { get: (n) => res.headers[n.toLowerCase()] ?? null }, text: async () => Buffer.concat(chunks).toString() }));
        }).on('error', reject);
    });
    const first = await get({ 'Accept-Encoding': 'identity' });
    assert.equal(first.status, 200);
    const etag = first.headers.get('etag');
    assert.match(etag, /^W\/"/);
    const text = await first.text();
    assert.ok(JSON.parse(text).events.length > 0);
    assert.match(first.headers.get('content-type'), /application\/json/);

    const plain = await get({ 'Accept-Encoding': 'identity' });
    assert.equal(plain.status, 200, 'no If-None-Match: a full answer');
    assert.equal(await plain.text(), text, 'the same bytes');

    const same = await get({ 'If-None-Match': etag });
    assert.equal(same.status, 304);
    assert.equal(await same.text(), '');
    assert.equal((await get({ 'If-None-Match': '"something else"' })).status, 200);

    // two users with the same (no) favourites have the same answer, so the same ETag; a favourite
    // added changes this user's
    const other = await get({ 'If-None-Match': etag }, viewerToken);
    assert.equal(other.status, 304);
    const d = sqlite.getDb();
    const espn = d.prepare(`SELECT item_id, stable_id FROM playlist_items WHERE name = 'ESPN'`).get();
    d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', ?)`)
        .run(String(viewer.id), source.id, espn.item_id, espn.stable_id);
    try {
        const changed = await get({ 'If-None-Match': etag }, viewerToken);
        assert.equal(changed.status, 200, 'a favourite changed the answer');
        assert.notEqual(changed.headers.get('etag'), etag);
    } finally {
        d.prepare('DELETE FROM favorites WHERE user_id = ?').run(String(viewer.id));
    }

    // a client that takes gzip gets the same JSON compressed (once, then kept)
    const zipped = await fetch(`${base}/api/sports/events?hours=72`, { headers: { Authorization: `Bearer ${adminToken}`, 'Accept-Encoding': 'gzip' } });
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers.get('content-encoding'), 'gzip');
    assert.equal(await zipped.text(), text);
    // #361 (0894): negotiated, not a substring match: gzip;q=0 is a refusal
    const refused = await get({ 'Accept-Encoding': 'gzip;q=0, identity;q=1' });
    assert.equal(refused.headers.get('content-encoding'), null, 'gzip;q=0 gets identity');
    assert.equal(await refused.text(), text);
});

// #24 (FR-21): roster inference must not override what the title says, nor pick one league where another stored roster
// fits as well.
test('#24: a roster never overrides a followed competition, another competition\'s name, or a pairing another roster shares', () => {
    const ev = load('services/sportsEvents.mts');
    const t = (displayName, name, location, abbreviation) => ({ displayName, shortDisplayName: name, name, location, abbreviation });
    const epl = [t('Manchester City', 'Man City', 'Manchester', 'MCI'), t('Brighton & Hove Albion', 'Brighton', 'Brighton', 'BHA')];
    const faCup = [t('Cardiff City', 'Cardiff', 'Cardiff', 'CAR'), t('Brighton & Hove Albion', 'Brighton', 'Brighton', 'BRI')];
    const uefa = [t('PSV Eindhoven', 'PSV', 'Eindhoven', 'PSV'), t('Feyenoord Rotterdam', 'Feyenoord', 'Rotterdam', 'FEY')];
    const afl = [t('Carlton Blues', 'Blues', 'Carlton', 'CAR'), t('Brisbane Lions', 'Lions', 'Brisbane', 'BRI')];
    const league = (title, keywords, rosters) => ev.classify({ title }, ev.compileFollow(keywords, new Map(rosters)))?.league ?? null;
    // The followed competition the title names wins (0289's live EFL Cup event, not 0300's EPL replay).
    assert.equal(league('Live EFL Cup: Man City v Brighton', ['EFL Cup', 'EPL'], [['EPL', epl]]), 'League Cup', 'its canonical name since #195');
    // A title naming another competition is not re-assigned by a roster.
    assert.equal(league('Eredivisie Soccer - PSV vs. Feyenoord', ['Champions League'], [['Champions League', uefa]]), null);
    const nations = [t('Australia', 'Australia', null, 'AUS'), t('New Zealand', 'New Zealand', null, 'NZ')];
    assert.equal(league('Constellation Cup: Australia v New Zealand', ['Cricket'], [['Cricket', nations]]), null, 'netball, not cricket');
    assert.equal(league('TBA : Round 21 CAR v BRI', ['FA Cup', 'AFL'], [['FA Cup', faCup]]), null, 'a round number is AFL/NRL, not a cup tie');
    // #155: every round marker parseSide drops, and a code with a trailing full stop.
    for (const title of ['Rd21 CAR v BRI', 'Rd 21 CAR v BRI', 'R21 CAR v BRI', 'Round 21 CAR v BRI.']) {
        assert.equal(league(title, ['FA Cup', 'AFL'], [['FA Cup', faCup]]), null, title);
    }
    // Every stored roster counts for ambiguity, followed or not: Carlton v Brisbane is also Cardiff v Brighton.
    assert.equal(league('CAR v BRI', ['FA Cup'], [['FA Cup', faCup], ['AFL', afl]]), null);
    // Still inferred when one roster alone fits.
    assert.equal(league('Man City v Brighton & Hove Albion', ['EPL'], [['EPL', epl], ['AFL', afl]]), 'EPL');
    // #154: a round number blocks only a pairing of bare codes; named teams in a round are still recognised.
    for (const title of ['Round 10: Man City v Brighton & Hove Albion', 'Man City v Brighton & Hove Albion - Round 10']) {
        assert.equal(league(title, ['EPL'], [['EPL', epl]]), 'EPL', title);
    }
});

// #82 (FR-18): nicknames other codes share (NRL Panthers and Broncos, AFL Lions and Eagles) infer no league on their own.
test('#82: a nickname another football code shares infers no league; full names still do', () => {
    const ev = load('services/sportsEvents.mts');
    const t = (displayName, name, location, abbreviation) => ({ displayName, shortDisplayName: name, name, location, abbreviation });
    const nfl = [t('Carolina Panthers', 'Panthers', 'Carolina', 'CAR'), t('Denver Broncos', 'Broncos', 'Denver', 'DEN'),
        t('Detroit Lions', 'Lions', 'Detroit', 'DET'), t('Philadelphia Eagles', 'Eagles', 'Philadelphia', 'PHI'),
        t('New York Giants', 'Giants', 'New York', 'NYG'), t('Arizona Cardinals', 'Cardinals', 'Arizona', 'ARI')];
    const follow = ev.compileFollow(['NFL'], new Map([['NFL', nfl]]));
    const league = title => ev.classify({ title }, follow)?.league ?? null;
    for (const title of ['Panthers v Broncos', 'Lions v Eagles', 'Giants v Cardinals']) assert.equal(league(title), null, title);
    assert.equal(league('Carolina Panthers v Denver Broncos'), 'NFL');
    assert.equal(league('DET v PHI'), 'NFL', 'stored abbreviations are not nicknames');
    assert.equal(league('Penrith Panthers v Brisbane Broncos'), null, 'the NRL pairing, as before');
});

// #524: a nickname two sports share does not hide a game whose other side only one of them has.
test('#524: one shared nickname is read by the other side; two that the same sports share still name no league', () => {
    const ev = load('services/sportsEvents.mts');
    const nick = (...names) => names.map(n => ({ displayName: `Some ${n}`, name: n }));
    const nfl = ['NFL', nick('Bills', 'Broncos', 'Panthers', 'Packers', 'Bears', 'Jets', 'Lions', 'Giants', 'Cardinals')];
    const nrl = ['NRL', nick('Broncos', 'Panthers', 'Storm', 'Sharks')];
    const afl = ['AFL', nick('Lions', 'Giants', 'Swans', 'Tigers')];
    const league = (title, rosters, follows = rosters) => ev.classify({ title, sportChannel: true }, ev.compileFollow(follows.map(r => r[0]), new Map(rosters)))?.league ?? null;
    for (const rosters of [[nfl], [nfl, nrl, afl]]) {
        assert.equal(league('Bills @ Broncos (LIVE)', rosters), 'NFL');
        assert.equal(league('Packers @ Bears (LIVE)', rosters), 'NFL');
        assert.equal(league('Broncos v Lions', rosters), 'NFL', 'both shared, but with different sports');
    }
    assert.equal(league('Broncos v Storm', [nfl, nrl]), 'NRL');
    assert.equal(league('Swans v Lions', [nfl, nrl, afl]), 'AFL');
    // The other sport's roster may not be stored, so these name none however few rosters there are.
    for (const title of ['Panthers v Broncos', 'Panthers v Bears', 'Panthers v Jets', 'Giants v Cardinals', 'Lions v Giants']) {
        assert.equal(league(title, [nfl]), 'Sport', title);
        assert.equal(league(title, [nfl, nrl, afl], [nfl]), 'Sport', title);
    }
    assert.equal(league('Panthers v Sharks', [nrl]), 'Sport', 'ice hockey has both too');
    assert.equal(league('Tigers v Giants', [afl]), 'Sport', 'baseball has both too');
    for (const title of ['Bulldogs v Eagles', 'Eagles v Tigers', 'Bulldogs v Tigers']) assert.equal(league(title, [['AFL', nick('Bulldogs', 'Eagles', 'Tigers')]]), 'Sport', `${title}: the NRL has both too`);
    assert.equal(league('Broncos v Storm', [nfl]), 'Sport', 'an NRL game is not NFL');
});

// 0294: the real build loads the persisted roster, independent of fixture coverage.
test('a build recognises a followed league from its stored ESPN roster', () => {
    const ev = load('services/sportsEvents.mts');
    const d = sqlite.getDb();
    const fx = require('./fixtures/sports-export.json').worldSeries2026;
    d.prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run('MLB', JSON.stringify(fx.roster), NOW);
    const title = 'Milwaukee Brewers @ Tampa Bay Rays';
    const row = d.prepare('INSERT INTO epg_programs (channel_id, source_id, title, start_time, end_time, flags) VALUES (?, ?, ?, ?, ?, ?)')
        .run('seven', source.id, title, NOW + H, NOW + 4 * H, 8);
    try {
        const result = ev.buildEvents({ from: NOW, follow: ['MLB'] });
        assert.equal(result.events.find(e => e.aliases.includes(title))?.kind, 'event');
    } finally {
        d.prepare('DELETE FROM epg_programs WHERE id = ?').run(row.lastInsertRowid);
        d.prepare("DELETE FROM sport_fixture_teams WHERE league = 'MLB'").run();
    }
});

// #265 step 2 (D-65): a channel the audit or a play measured carries `measured: { label, fps }` (additive); one never
// measured has no such key. The old code never sent `measured`.
test('a measured channel carries measured { label, fps }; an unmeasured one has no `measured`', async () => {
    const d = sqlite.getDb();
    const sky = d.prepare(`SELECT source_id, COALESCE(stable_id, item_id) AS k FROM playlist_items WHERE name = 'Sky Sports UHD'`).get();
    d.prepare(`INSERT INTO channel_measurements (source_id, channel_key, height, fps, kbps, measured_at, source) VALUES (?, ?, 1080, 50, 8000, ?, 'audit')`)
        .run(sky.source_id, sky.k, Date.now());
    try {
        for (const query of ['', '?hours=24', '?hours=24&include=all']) {
            const nfl = find(await events(query), 'NFL')[0].channels;
            assert.deepEqual(nfl.map(c => [c.name, c.measured]), [['Sky Sports UHD', { label: '1080', fps: 50 }], ['ESPN 2 HD', undefined], ['Fox Sports 505 SD', undefined]], query);
            assert.equal(nfl[0].quality, 'UHD', 'the name-based quality stays as it was');
            assert.ok(!('measured' in nfl[1]));
        }
    } finally {
        d.prepare('DELETE FROM channel_measurements').run();
        load('services/sportsEvents.mts').reset();
    }
});

// D-65: copies sharing a nameKey are ordered best first by measured quality then fps (unmeasured after measured, in
// their old order); a name never moves ahead of another, so channels[0] is the preferred name's best measured copy.
// The old order was the name's quality tag only, and channels carried no nameKey.
test('within a name, copies go best measured first; names keep their order; unmeasured last', () => {
    const { bestWithinName, nameKey } = load('services/channelMeasurements.mts');
    assert.equal(nameKey('UK| SKY SPORTS F1 ᵁᴴᴰ'), 'uk| sky sports f1');
    assert.equal(nameKey('Sky Sports Main Event 1080p50'), 'sky sports main event');
    assert.equal(nameKey('HDTV Classics'), 'hdtv classics');
    const ch = (id, name, measured) => ({ id, name, nameKey: nameKey(name), ...(measured ? { measured } : {}) });
    const order = [
        ch('a', 'Sky Sports F1 UHD', { label: '1080', fps: 25 }),
        ch('b', 'Sky Sports F1 FHD'),
        ch('x', 'Kayo 1 HD', { label: '4K', fps: 50 }),
        ch('c', 'Sky Sports F1 HD', { label: '1080', fps: 50 }),
        ch('d', 'Sky Sports F1', { label: '4K', fps: 50 }),
        ch('e', 'Sky Sports F1 SD'),
        ch('y', 'Kayo 1')
    ];
    assert.deepEqual(bestWithinName(order).map(c => c.id), ['d', 'c', 'x', 'a', 'b', 'e', 'y']);
});

test('C-I: within the preferred name its best measured copy is channels[0]; other names keep their place; nameKey on every channel', async () => {
    const d = sqlite.getDb();
    // a second copy of "Sky Sports" (same guide id), listed after it by the name's tag (HD after UHD)
    const sky = d.prepare(`SELECT * FROM playlist_items WHERE name = 'Sky Sports UHD'`).get();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url, tvg_id, data)
               VALUES (?, ?, 'copy_sky', 'live', 'Sky Sports HD', ?, 0, ?, 's-copy-sky', 'http://provider.invalid/live/user/pass/399.ts', ?, ?)`)
        .run(`${sky.source_id}:copy_sky`, sky.source_id, sky.category_id, (sky.sort_order || 0) + 100, sky.tvg_id, sky.data);
    const ins = d.prepare(`INSERT INTO channel_measurements (source_id, channel_key, height, fps, kbps, measured_at, source) VALUES (?, ?, ?, ?, 1, 1, 'audit')`);
    ins.run(sky.source_id, sky.stable_id || sky.item_id, 1080, 25);
    ins.run(sky.source_id, 's-copy-sky', 2160, 50);
    const espn2 = d.prepare(`SELECT source_id, COALESCE(stable_id, item_id) AS k FROM playlist_items WHERE name = 'ESPN 2 HD'`).get();
    ins.run(espn2.source_id, espn2.k, 2160, 60);
    try {
        for (const query of ['', '?hours=24']) {
            const nfl = find(await events(query), 'NFL')[0].channels;
            // #348: measured quality first: ESPN 2 HD (4K) and Sky Sports HD (4K) as UHD, in guide order, then Sky Sports UHD
            // (measured 1080: FHD), then Fox Sports 505 SD. The two Sky copies then swap within the places their name holds.
            assert.deepEqual(nfl.map(c => c.name), ['ESPN 2 HD', 'Sky Sports HD', 'Sky Sports UHD', 'Fox Sports 505 SD'],
                `${query}: the 4K copy leads its name; no name moves ahead of another`);
            assert.deepEqual(nfl.map(c => c.nameKey), ['espn 2', 'sky sports', 'sky sports', 'fox sports 505']);
        }
    } finally {
        d.prepare('DELETE FROM channel_measurements').run();
        d.prepare(`DELETE FROM playlist_items WHERE item_id = 'copy_sky'`).run();
        load('services/sportsEvents.mts').reset();
    }
});

// #348: a measured channel ranks by what was measured (4K -> UHD, 1080 -> FHD, 720 -> HD, SD), not by its name's tag; an
// unmeasured one keeps the name rule; `quality` stays the name's. The old code ranked by the name only, so a "4K"-named
// channel measured at 1080p led an HD-named one also measured at 1080p, and an HD-named one measured 4K stayed with HD.
test('#348: measured quality, not the name, decides the order; quality stays the name\'s', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM channel_health').run();
    d.prepare('DELETE FROM favorites').run();
    load('services/channelHealth.mts').reset();
    const keyOf = (name) => d.prepare(`SELECT source_id, COALESCE(stable_id, item_id) AS k FROM playlist_items WHERE name = ?`).get(name);
    const ins = d.prepare(`INSERT INTO channel_measurements (source_id, channel_key, height, fps, kbps, measured_at, source) VALUES (?, ?, ?, ?, 1, 1, 'audit')`);
    const measure = (name, height) => { const c = keyOf(name); ins.run(c.source_id, c.k, height, 30); };
    try {
        measure('Sky Sports UHD', 1080);
        measure('ESPN 2 HD', 1080);
        measure('ESPN', 2160);
        const body = await events('?hours=24');
        const nfl = find(body, 'NFL')[0].channels;
        // both measured 1080 (FHD): guide order decides, ESPN 2 HD first; the unmeasured SD-named one last
        assert.deepEqual(nfl.map(c => c.name), ['ESPN 2 HD', 'Sky Sports UHD', 'Fox Sports 505 SD']);
        assert.deepEqual(nfl.map(c => c.quality), ['HD', 'UHD', 'SD'], 'quality is still read from the name');
        // ESPN (no tag) measured 4K ranks as UHD, ahead of the HD-named Kayo 2 and the measured-1080 ESPN 2 HD
        const rugby = find(body, 'Rugby')[0].channels.map(c => c.name);
        assert.deepEqual(rugby, ['ESPN', 'ESPN 2 HD', 'Kayo 2 HD', 'Seven']);
    } finally {
        d.prepare('DELETE FROM channel_measurements').run();
        load('services/sportsEvents.mts').reset();
    }
});

// #348: a channel whose latest attempt in the last 6 h ended on a blank picture or the provider's placeholder ranks with
// flaky, after untried ones. The old code read one such failure as health "ok", so the placeholder stayed first.
test('#348: a blank or placeholder picture in the last 6 h sinks the channel below an untried one; an older one does not', async () => {
    const d = sqlite.getDb();
    const health = load('services/channelHealth.mts');
    const kayo = d.prepare(`SELECT source_id, COALESCE(stable_id, item_id) AS k FROM playlist_items WHERE name = 'Kayo 2 HD'`).get();
    const blankAgo = (ms, reason = 'blank') => {
        d.prepare('DELETE FROM channel_health').run();
        d.prepare('DELETE FROM favorites').run();
        d.prepare(`INSERT INTO channel_health (source_id, channel_key, name, at, ok, reason) VALUES (?, ?, 'Kayo 2 HD', ?, 0, ?)`)
            .run(kayo.source_id, kayo.k, Date.now() - ms, reason);
        health.reset();
    };
    const rugby = async () => find(await events('?hours=24'), 'Rugby')[0].channels.map(c => c.name);
    try {
        blankAgo(H);
        assert.deepEqual(await rugby(), ['ESPN 2 HD', 'Kayo 2 HD', 'Seven', 'ESPN'], 'a blank an hour ago: the untried HD channel first');
        blankAgo(H, 'placeholder');
        assert.deepEqual(await rugby(), ['ESPN 2 HD', 'Kayo 2 HD', 'Seven', 'ESPN'], 'the provider\'s placeholder counts the same');
        // C-G's rows never carry the sport-only value
        const row = [{ sourceId: kayo.source_id, stableId: kayo.k }];
        assert.equal(health.applyHealth(row)[0].health, 'ok');
        assert.equal(health.applyHealth(row, Date.now(), { blank: true })[0].health, 'blank');
        blankAgo(7 * H);
        assert.deepEqual(await rugby(), ['Kayo 2 HD', 'ESPN 2 HD', 'Seven', 'ESPN'], 'a blank 7 h ago no longer sinks it');
    } finally {
        d.prepare('DELETE FROM channel_health').run();
        health.reset();
        load('services/sportsEvents.mts').reset();
    }
});

// Codex on r50-mainfix (high): through the route, a finished game whose linked replay is inside its pre-padding, with no
// recording and no channel on the page: its score and the table are withheld (sportDue, as the banners and cards).
test('/api/sports/pages/nfl: a finished game\'s due linked replay with no recording hides its score and the standings', async () => {
    const nfl = load('services/sportPageNFL.mts');
    // the fixtures' competitions carry no id; with one, each game has its C-R card id (as live answers do)
    const fx = (name) => { const j = JSON.parse(JSON.stringify(require(`./fixtures/espn/nfl/${name}`)));
        for (const e of j.events || []) for (const c of e.competitions || []) c.id = c.id ?? e.id;
        return j; };
    const realGet = nfl.fetcher.get;
    nfl.fetcher.get = async (url) => ({ ok: true, json: /standings/.test(url) ? fx('standings.json') : /week=7/.test(url) ? fx('scoreboard-week7.json') : fx('scoreboard-week8.json') });
    nfl.reset();
    const rdb = load('db/recordingsDb.mts');
    rdb.initSchema();
    let made = null;
    try {
        const plain = (await call('GET', '/api/sports/pages/nfl', { token: viewerToken })).body;
        const g = plain.weeks.flatMap(w => w.games).find(x => x.status === 'done' && x.card && x.home.score !== null);
        assert.ok(g, 'a final with its score');
        assert.equal(plain.spoiler, undefined);
        made = rdb.scheduled.create({ title: 'NFL Replay', description: null, source_id: 77, channel_item_id: 'replay', channel_name: 'Replay', channel_logo: null,
            program_start: Date.now() + 5 * M, program_end: Date.now() + 3 * H, pre_buffer_min: 10, post_buffer_min: 0, created_by: null, created_at: Date.now() });
        sqlite.getDb().prepare("UPDATE scheduled_recordings SET sport_game_id = ?, status = 'waiting' WHERE id = ?").run(g.card, made.id);
        const r = await call('GET', '/api/sports/pages/nfl', { token: viewerToken });
        assert.equal(r.status, 200);
        const same = r.body.weeks.flatMap(w => w.games).find(x => x.card === g.card);
        assert.equal(same.rec, 'unwatched');
        assert.deepEqual([same.home.score, same.away.score], [null, null]);
        assert.deepEqual(r.body.spoiler, { hidden: true, reason: 'unwatched' });
        assert.equal(r.body.standings.hidden, true);
    } finally {
        if (made) sqlite.getDb().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(made.id);
        nfl.fetcher.get = realGet;
        nfl.reset();
    }
});
