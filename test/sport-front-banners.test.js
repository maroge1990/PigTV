const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #21 (C-Z): GET /api/sports/front/banners, a banner per follow for the new Sport front page: order, featured event,
// server-side spoilers (spoiler-free, recordings not fully watched), fail closed, F1 drivers, the route and its flag.
const sandbox = serverSandbox('sport-banners');
const load = p => require(path.join(sandbox, 'server', p));
process.env.JWT_SECRET = 'test-only-sport-banners-key-at-least-32-characters';
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
const H = 3600000, DAY = 24 * H;
const NOW = Date.UTC(2026, 11, 8, 10, 0, 0);
let server, base, token;

before(async () => {
    const auth = load('auth.mts'), db = load('db.mts');
    token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    load('services/sportsEvents.mts').stubs.eventsResponse= async () => ({ body: Buffer.from(JSON.stringify({ events: [] })) });
    load('db/recordingsDb.mts').initSchema();
    const app = express(); app.use(express.json());
    app.use('/api/info', load('routes/info.mts').default);
    app.use('/api/sports', load('routes/sports.mts').default);
    server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', err => err ? reject(err) : resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    load('services/sportsDashboard.mts').stop();
    load('services/sportsEvents.mts').shutdown();
    if (server?.listening) await new Promise(r => server.close(r));
    load('db/sqlite.mts').getDb().close();
    removeSandbox(sandbox);
});

// ---- stubbed data -----------------------------------------------------------------------------------------------------

const ARS = { id: '359', displayName: 'Arsenal', abbreviation: 'ARS', logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/359.png' };
const opp = (n) => ({ id: String(900 + n), displayName: `Opponent ${n}`, abbreviation: `OP${n}` });
/** A team-schedule event (scores as ESPN's team schedule gives them: objects), Arsenal at home. */
function schedEvent(n, start, { state = 'post', home = 2, away = 1, slug = 'eng.1', winner } = {}) {
    const done = state === 'post';
    const side = (team, homeAway, score, win) => ({ homeAway, team, ...(done ? { score: { value: score, displayValue: String(score) } } : {}),
        ...(done && typeof win === 'boolean' ? { winner: win } : {}) });
    return { id: `e${n}`, date: new Date(start).toISOString(), league: { slug },
        competitions: [{ id: `c${n}`, date: new Date(start).toISOString(), venue: { fullName: 'Emirates Stadium' },
            status: { type: { state, completed: done } },
            competitors: [side(ARS, 'home', home, winner), side(opp(n), 'away', away, winner === undefined ? undefined : !winner)] }] };
}
const scheduleAnswer = (events) => ({ json: { events }, path: 'soccer/eng.1', teamId: '359', league: 'EPL' });
/** Six finals (oldest dropped), W L D W L(pens: draw on score, the other side the winner) W, then one ahead. */
const sixFinals = () => [
    schedEvent(1, NOW - 40 * DAY, { home: 3, away: 0 }),
    schedEvent(2, NOW - 30 * DAY, { home: 2, away: 1 }),
    schedEvent(3, NOW - 20 * DAY, { home: 0, away: 1 }),
    schedEvent(4, NOW - 14 * DAY, { home: 1, away: 1 }),
    schedEvent(5, NOW - 7 * DAY, { home: 1, away: 1, slug: 'uefa.champions', winner: false }),
    schedEvent(6, NOW - 3 * DAY, { home: 4, away: 2 }),
    schedEvent(7, NOW + 10 * DAY, { state: 'pre' })
];
const card = (id, start, status, extra = {}) => ({ id, league: 'EPL', title: 'Arsenal v Brentford', start, end: null, status,
    competitors: [{ id: '359', name: 'Arsenal', logo: '/api/logo/ars' }, { id: '337', name: 'Brentford', logo: '/api/logo/bre', abbreviation: 'BRE' }],
    channels: [{ name: 'Stan Sport', sourceId: 1, id: 'x' }], ...extra });
const leaguePage = () => ({ available: true, teams: {
    359: { id: '359', abbr: 'ARS', name: 'Arsenal' }, 1: { id: '1', abbr: 'LIV', name: 'Liverpool' }, 2: { id: '2', abbr: 'MCI', name: 'Man City' }, 3: { id: '3', abbr: 'CHE', name: 'Chelsea' } },
    standings: { groups: [{ name: null, columns: [], rows: [
        { id: '1', abbr: 'LIV', rank: 1, values: { points: '34' } }, { id: '2', abbr: 'MCI', rank: 2, values: { points: '31' } },
        { id: '359', abbr: 'ARS', rank: 3, values: { points: '30' } }, { id: '3', abbr: 'CHE', rank: 4, values: { points: '25' } }] }] } });
const f1Page = () => ({ value: { available: true, weekend: { round: 22, name: 'Abu Dhabi Grand Prix', circuit: 'Yas Marina Circuit', info: { map: '/api/logo/yas?size=3840' },
    sessions: [
        { id: 'qualifying', name: 'Qualifying', start: NOW + 2 * DAY, end: NOW + 2 * DAY + H, status: 'scheduled', card: 'espn:racing/f1:q22' },
        { id: 'race', name: 'Race', start: NOW + 3 * DAY, end: NOW + 3 * DAY + 2 * H, status: 'scheduled', card: 'espn:racing/f1:r22' }] },
    standings: { drivers: [{ pos: 1, name: 'Lando Norris', points: 390 }, { pos: 2, name: 'Oscar Piastri', points: 366 }, { pos: 3, name: 'Max Verstappen', points: 341 }, { pos: 4, name: 'George Russell', points: 260 }] } },
    facts: { lastRace: { card: 'espn:racing/f1:r21', name: 'Qatar Grand Prix', start: NOW - 7 * DAY, end: NOW - 7 * DAY + 2 * H, order: ['Max Verstappen', 'Oscar Piastri', 'Lando Norris'] } } });

const prefs = (extra = {}) => ({ spoilerFree: false, sports: [
    { sport: 'Football', leagues: ['EPL', 'Champions League'], teams: ['Arsenal'] },
    { sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] },
    { sport: 'Cricket', leagues: ['Cricket'], teams: ['Australia'] }], ...extra });
const frontOf = (games, matches, follows) => async (out) => {
    Object.assign(out, matches);
    return { scores: 'fresh', games, follows: follows || [
        { name: 'Oscar Piastri', league: 'F1', sport: 'Motorsport', logo: null },
        { name: 'Arsenal', league: 'EPL', sport: 'Football', logo: '/api/logo/ars' },
        { name: 'Australia', league: 'Cricket', sport: 'Cricket', logo: '/api/logo/aus' }] };
};
const rec = (id, gameId, extra = {}) => ({ id, gameId, status: 'completed', position_sec: 0, watched: false, duration_sec: 7200, part: null, ...extra });

function sources({ games = [], matches = {}, recordings = [], schedule = sixFinals(), spoilerFree = false, follows, ...rest } = {}) {
    return { follows: () => prefs({ spoilerFree }), front: frontOf(games, matches, follows), recordings: typeof recordings === 'function' ? recordings : () => recordings,
        schedule: async () => scheduleAnswer(schedule), leaguePage: async () => leaguePage(), nflPage: async () => null,
        f1Page: async () => f1Page(), registerImage: (u) => `/api/logo/${encodeURIComponent(u).slice(-8)}`, ...rest };
}
const banners = (opts) => load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: sources(opts) });
const arsenal = (out) => out.banners.find(b => b.follow.name === 'Arsenal');
const id = (n, slug = 'eng.1') => `espn:soccer/${slug}:c${n}`;

// ---- tests ------------------------------------------------------------------------------------------------------------

test('banners follow C-R\'s follows order, each with its follow\'s kind; the answer carries now, spoilerFree and scores', async () => {
    const out = await banners();
    assert.equal(out.now, NOW);
    assert.equal(out.spoilerFree, false);
    assert.equal(out.scores, 'fresh');
    assert.deepEqual(out.banners.map(b => b.follow), [
        { name: 'Oscar Piastri', league: 'F1', sport: 'Motorsport', kind: 'driver', logo: null, seriesLogo: '/api/logo/2Ff1.png' },
        { name: 'Arsenal', league: 'EPL', sport: 'Football', kind: 'team', logo: '/api/logo/ars' },
        { name: 'Australia', league: 'Cricket', sport: 'Cricket', kind: 'national', logo: '/api/logo/aus' }]);
    const cricket = out.banners[2];
    assert.deepEqual(cricket.events, []);
    assert.equal(cricket.ladder, null);
    assert.equal(cricket.featured, null);
});

test('a team: finals oldest first with result and score, then the games ahead, nine in all (Mark, 9 Dec: fill the bar); the next game featured; a 3-row ladder', async () => {
    const next = card(id(7), NOW + 10 * DAY, 'scheduled', { recording: { scheduleId: 4, status: 'scheduled', ruleId: null } });
    const all = arsenal(await banners({ games: [next], matches: { [next.id]: [{ name: 'Arsenal', competitor: 0 }] } }));
    // one game ahead: the sixth final fills the room it leaves
    assert.deepEqual(all.events.map(e => e.id), [id(1), id(2), id(3), id(4), id(5, 'uefa.champions'), id(6), id(7)]);
    assert.equal(all.featured, 6);
    const out = { ...all, events: all.events.slice(1), featured: all.featured - 1 };
    assert.deepEqual(out.events.map(e => e.result), ['W', 'L', 'D', 'L', 'W', null], 'a draw on the score that the other side won (pens) is L');
    assert.deepEqual(out.events.map(e => e.score), ['2–1', '0–1', '1–1', '1–1', '4–2', null]);
    assert.deepEqual(out.events.map(e => e.competition), ['EPL', 'EPL', 'EPL', 'Champions League', 'EPL', 'EPL']);
    const e = out.events[0];
    assert.equal(e.name, 'Arsenal v Opponent 2');
    assert.equal(e.short, 'OP2');
    assert.equal(e.status, 'finished');
    assert.equal(e.venue, 'Emirates Stadium');
    assert.deepEqual(e.watch, { state: 'none', recordingId: null, positionSec: null, durationSec: null });
    assert.deepEqual(e.sessions, []);
    assert.equal('recording' in e, false);
    const ahead = out.events[5];
    assert.equal(ahead.channel, 'Stan Sport');
    assert.equal(ahead.short, 'BRE');
    assert.equal(ahead.logo, '/api/logo/bre');
    assert.deepEqual(ahead.recording, { scheduleId: 4, status: 'scheduled', ruleId: null });
    assert.equal(out.featured, 5);
    assert.deepEqual(out.ladder, { rows: [
        { pos: 2, name: 'Man City', followed: false, value: '31' },
        { pos: 3, name: 'Arsenal', followed: true, value: '30' },
        { pos: 4, name: 'Chelsea', followed: false, value: '25' }] });
});

test('a live game is featured with its delayed score from C-R', async () => {
    const live = card('espn:soccer/eng.1:live1', NOW - H, 'live', { scores: ['1', '0'] });
    const out = arsenal(await banners({ games: [live], matches: { [live.id]: [{ name: 'Arsenal', competitor: 0 }] } }));
    const i = out.events.findIndex(e => e.id === live.id);
    assert.equal(out.featured, i);
    assert.equal(out.events[i].status, 'live');
    assert.equal(out.events[i].score, '1–0');
    assert.equal(out.events[i].result, null);
});

test('spoilers: an unwatched or partly watched recording hides that game\'s result and score and the ladder, and is featured; watched shows', async () => {
    for (const [state, extra] of [['unwatched', {}], ['partial', { position_sec: 1200 }]]) {
        const out = arsenal(await banners({ recordings: [rec(11, id(3), extra)] }));
        const e = out.events.find(x => x.id === id(3));
        assert.equal(e.result, null, state);
        assert.equal(e.score, null, state);
        assert.deepEqual(e.watch, { state, recordingId: 11, positionSec: extra.position_sec || 0, durationSec: 7200 });
        assert.equal(out.ladder, null, `${state}: no ladder`);
        assert.equal(out.featured, out.events.indexOf(e), `${state}: the recorded, not fully watched game leads`);
        assert.equal(out.events.find(x => x.id === id(2)).result, 'W', 'other games keep theirs');
    }
    const watched = arsenal(await banners({ recordings: [rec(11, id(3), { watched: true, position_sec: 7000 })] }));
    const e = watched.events.find(x => x.id === id(3));
    assert.equal(e.result, 'L');
    assert.equal(e.score, '0–1');
    assert.equal(e.watch.state, 'watched');
    assert.ok(watched.ladder);
    // a failed recording is not one to watch
    const failed = arsenal(await banners({ recordings: [rec(12, id(3), { status: 'failed' })] }));
    assert.equal(failed.events.find(x => x.id === id(3)).result, 'L');
});

test('spoiler-free hides every result, score and ladder', async () => {
    const out = await banners({ spoilerFree: true });
    assert.equal(out.spoilerFree, true);
    for (const b of out.banners) {
        assert.equal(b.ladder, null, b.follow.name);
        for (const e of b.events) { assert.equal(e.result, null); assert.equal(e.score, null); }
    }
    assert.ok(arsenal(out).events.length > 0);
});

test('fail closed: recordings unreadable, no result, score or ladder anywhere', async () => {
    const out = await banners({ recordings: () => { throw new Error('database is locked'); } });
    for (const b of out.banners) {
        assert.equal(b.ladder, null, b.follow.name);
        for (const e of b.events) { assert.equal(e.result, null); assert.equal(e.score, null); }
    }
    assert.equal(arsenal(out).events.length, 7);
});

test('an F1 driver: the last race with the driver\'s place, the weekend with its sessions; the drivers\' table around the driver', async () => {
    // 0957 (Codex round 5 on r50-mainfix): a recording of a session known not to have begun (this weekend's qualifying,
    // two days ahead) no longer counts competition-wide, so the season's recording here is last weekend's sprint
    const out = (await banners({ recordings: [rec(21, 'espn:racing/f1:s21', { status: 'recording' })] })).banners[0];
    assert.equal(out.follow.kind, 'driver');
    // sign-off round 8: an F1 recording of the season not fully watched (here a sprint, recording) hides every F1 result
    assert.deepEqual(out.events.map(e => [e.id, e.name, e.short, e.status, e.result]), [
        ['espn:racing/f1:r21', 'Qatar Grand Prix', 'Qatar', 'finished', null],
        ['espn:racing/f1:r22', 'Abu Dhabi Grand Prix', 'Abu Dhabi', 'scheduled', null]]);
    const weekend = out.events[1];
    assert.equal(weekend.logo, '/api/logo/yas?size=3840');
    assert.equal(weekend.venue, 'Yas Marina Circuit');
    assert.deepEqual(weekend.sessions.map(s => [s.id, s.name, s.status, s.watch.state]), [
        ['espn:racing/f1:q22', 'Qualifying', 'scheduled', 'none'], ['espn:racing/f1:r22', 'Race', 'scheduled', 'none']]);
    assert.equal(out.featured, 1, 'the next weekend');
    assert.equal(out.ladder, null, 'Codex round 1: an F1 recording not fully watched (any session) holds the table back');
    const clear = (await banners()).banners[0];
    assert.equal(clear.events[0].result, '2', 'nothing recorded: the place');
    assert.deepEqual(clear.ladder, { rows: [
        { pos: 1, name: 'Lando Norris', value: '390', followed: false },
        { pos: 2, name: 'Oscar Piastri', value: '366', followed: true },
        { pos: 3, name: 'Max Verstappen', value: '341', followed: false }] });
    // the last race recorded and not watched: its place and the ladder go
    const hidden = (await banners({ recordings: [rec(22, 'espn:racing/f1:r21')] })).banners[0];
    assert.equal(hidden.events[0].result, null);
    assert.equal(hidden.ladder, null);
    assert.equal(hidden.featured, 0);
});

test('no follows: an empty list; the front page failing still answers, from the account\'s follows, without events', async () => {
    const empty = await load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: { ...sources(),
        follows: () => ({ spoilerFree: false, sports: [] }), front: async () => ({ scores: 'unavailable', follows: [], games: [] }) } });
    assert.deepEqual(empty, { now: NOW, spoilerFree: false, scores: 'unavailable', banners: [] });
    const out = await load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: { ...sources(),
        front: async () => { throw new Error('worker gone'); }, schedule: async () => null, leaguePage: async () => null, f1Page: async () => null } });
    assert.equal(out.scores, 'unavailable');
    assert.deepEqual(out.banners.map(b => b.follow.name), ['Arsenal', 'Oscar Piastri', 'Australia']);
    assert.ok(out.banners.every(b => b.events.length === 0 && b.ladder === null && b.featured === null));
});

test('a final within 12 hours that C-R does not hold has no result yet (it may be ahead of the score delay)', async () => {
    const out = arsenal(await banners({ schedule: [schedEvent(1, NOW - 3 * H, { home: 2, away: 0 })] }));
    assert.equal(out.events[0].status, 'finished');
    assert.equal(out.events[0].result, null);
    assert.equal(out.events[0].score, null);
});

test('page cache: a call may wait less than the cache\'s cold wait (the banners\' 2 s)', async () => {
    const { createPageCache } = load('services/sportPageCache.mts');
    const cache = createPageCache({ label: 't', ttlOf: () => H, coldWaitMs: 5000 });
    const t0 = Date.now();
    const got = await cache.get('k', NOW, () => new Promise(r => setTimeout(() => r({ v: 1 }), 400)), { waitMs: 20 });
    assert.equal(got, null);
    assert.ok(Date.now() - t0 < 300, 'answered without waiting for the build');
    await new Promise(r => setTimeout(r, 450));
    assert.deepEqual((await cache.get('k', NOW, () => null, { waitMs: 20 })).value, { v: 1 }, 'the build carried on');
});

test('route: 200, private no-store, banners for the account (none followed: []); 401 without a token; /api/info sportFrontBanners', async () => {
    const r = await fetch(`${base}/api/sports/front/banners`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /private.*no-store/);
    const body = await r.json();
    assert.equal(typeof body.now, 'number');
    assert.equal(body.spoilerFree, false);
    assert.deepEqual(body.banners, []);
    assert.equal((await fetch(`${base}/api/sports/front/banners`)).status, 401);
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.equal(info.features.sportFrontBanners, true);
});

test('route with follows: the real sources answer, one banner per follow, ESPN asked only through the pages\' seams', async () => {
    const asked = [];
    const no = async (url) => { asked.push(url); return { ok: false, error: 'HTTP 400' }; };
    load('services/sportPageLeague.mts').fetcher.get = no;
    load('services/sportPageF1.mts').fetcher.get = no;
    load('services/sportPageNFL.mts').fetcher.get = no;
    load('services/sportFrontBanners.mts').fetcher.get = no;
    const put = await fetch(`${base}/api/sports/follows`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }, { sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] }] }) });
    assert.equal(put.status, 200);
    const r = await fetch(`${base}/api/sports/front/banners`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.banners.map(b => [b.follow.name, b.follow.kind]).sort(), [['Arsenal', 'team'], ['Oscar Piastri', 'driver']]);
    for (const b of body.banners) { assert.deepEqual(b.events, []); assert.equal(b.ladder, null); assert.equal(b.featured, null); }
    assert.ok(asked.every(u => u.startsWith('https://site.api.espn.com/') || u.startsWith('https://sports.core.api.espn.com/')), asked.join(' '));
});

// ---- Codex round 1 ------------------------------------------------------------------------------------------------------

/** The banners with the real recordings source (this sandbox's database), every other source stubbed. */
function realRecordings(opts = {}) {
    const s = sources(opts);
    delete s.recordings;
    return load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: s });
}
function insertRecording({ startedAt, gameId = null, scheduledId = null, status = 'completed', title = 'A recording', sourceId = 1, item = 'x', endedAt = null }) {
    const db = load('db/sqlite.mts').getDb();
    return Number(db.prepare(`INSERT INTO recordings (scheduled_id, title, file_path, started_at, ended_at, status, sport_game_id, source_id, channel_item_id)
        VALUES (?, ?, '/r.mp4', ?, ?, ?, ?, ?, ?)`).run(scheduledId, title, startedAt, endedAt, status, gameId, sourceId, item).lastInsertRowid);
}
function insertSchedule({ gameId = null, start = NOW - 30 * DAY, end = NOW - 30 * DAY + 2 * H, status = 'completed', sourceId = 1, item = 'x' }) {
    const db = load('db/sqlite.mts').getDb();
    return Number(db.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, program_start, program_end, status, created_at, sport_game_id)
        VALUES ('A schedule', ?, ?, ?, ?, ?, ?, ?)`).run(sourceId, item, start, end, status, NOW, gameId).lastInsertRowid);
}
function clearRecordings() {
    const db = load('db/sqlite.mts').getDb();
    db.exec('DELETE FROM recordings; DELETE FROM scheduled_recordings; DELETE FROM recording_positions;');
}

test('Codex high: an old unwatched recording past the library\'s 500 newest still hides its game\'s result (no list limit)', async () => {
    clearRecordings();
    const old = insertRecording({ startedAt: NOW - 20 * DAY, gameId: id(3) });
    const db = load('db/sqlite.mts').getDb();
    const many = db.prepare(`INSERT INTO recordings (title, file_path, started_at, status) VALUES ('Other', '/o.mp4', ?, 'completed')`);
    db.transaction(() => { for (let i = 0; i < 500; i++) many.run(NOW - DAY + i); })();
    try {
        const out = arsenal(await realRecordings());
        const e = out.events.find(x => x.id === id(3));
        assert.equal(e.watch.state, 'unwatched');
        assert.equal(e.watch.recordingId, old);
        assert.equal(e.result, null);
        assert.equal(e.score, null);
        assert.equal(out.ladder, null);
    } finally { clearRecordings(); }
});

test('Codex high: a recording linked to its game only through its schedule counts, even when the library\'s link lookup fails', async () => {
    clearRecordings();
    const sched = insertSchedule({ gameId: id(3) });
    insertRecording({ startedAt: NOW - 20 * DAY, scheduledId: sched });
    const scheduled = load('db/recordingsDb.mts').scheduled;
    const gameIds = scheduled.gameIds;
    scheduled.gameIds = () => { throw new Error('database is locked'); };
    try {
        const out = arsenal(await realRecordings());
        const e = out.events.find(x => x.id === id(3));
        assert.equal(e.watch.state, 'unwatched');
        assert.equal(e.result, null);
        assert.equal(e.score, null);
    } finally { scheduled.gameIds = gameIds; clearRecordings(); }
});

test('Codex high: guide recordings naming no game: by C-R\'s matched schedule, by airing on the card\'s channel, by time and title; unresolved withheld', async () => {
    const unnamed = (rid, extra) => rec(rid, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title: 'The News', started_at: NOW - 60 * DAY, ended_at: NOW - 60 * DAY + H, ...extra });
    // (a) a live game whose card C-R matched to an unnamed schedule (by channel and airing): that schedule's recording
    const live = card('espn:soccer/eng.1:live2', NOW - H, 'live', { scores: ['1', '0'], recording: { scheduleId: 77, status: 'recording', ruleId: null } });
    const m = { [live.id]: [{ name: 'Arsenal', competitor: 0 }] };
    let out = arsenal(await banners({ games: [live], matches: m, recordings: [unnamed(31, { scheduled_id: 77, status: 'recording' })] }));
    let e = out.events.find(x => x.id === live.id);
    assert.equal(e.watch.state, 'unwatched');
    assert.equal(e.watch.recordingId, 31);
    assert.equal(e.score, null, 'its delayed score withheld');
    // (b) a finished card today, an unnamed completed recording on its channel overlapping its airing
    const done = card('espn:soccer/eng.1:fin2', NOW - 6 * H, 'finished', { end: NOW - 4 * H, scores: ['3', '0'],
        channels: [{ name: 'Stan Sport', sourceId: 1, id: 'x', start: NOW - 6 * H, end: NOW - 4 * H }] });
    out = arsenal(await banners({ games: [done], matches: { [done.id]: [{ name: 'Arsenal', competitor: 0 }] },
        recordings: [unnamed(32, { source_id: 1, channel_item_id: 'x', title: 'Premier League', started_at: NOW - 6 * H - 300000, ended_at: NOW - 4 * H + 300000 })] }));
    e = out.events.find(x => x.id === done.id);
    assert.equal(e.watch.state, 'unwatched');
    assert.equal(e.result, null);
    assert.equal(e.score, null);
    assert.equal(out.ladder, null);
    // (c) a final with no card: an unnamed recording at its time whose title names a side
    out = arsenal(await banners({ recordings: [unnamed(33, { title: 'Live: Arsenal v Opponent 3', started_at: NOW - 20 * DAY - 600000, ended_at: NOW - 20 * DAY + 2 * H })] }));
    e = out.events.find(x => x.id === id(3));
    assert.equal(e.watch.state, 'unwatched');
    assert.equal(e.result, null);
    // (d) C-R says the live card is recording, and no row is readable for it yet: withheld as unwatched
    out = arsenal(await banners({ games: [live], matches: m, recordings: [] }));
    e = out.events.find(x => x.id === live.id);
    assert.equal(e.watch.state, 'unwatched');
    assert.equal(e.score, null);
    // an unnamed recording on another channel with another title at the same time is not the game's
    out = arsenal(await banners({ recordings: [unnamed(34, { started_at: NOW - 20 * DAY, ended_at: NOW - 20 * DAY + 2 * H })] }));
    assert.equal(out.events.find(x => x.id === id(3)).result, 'L');
    assert.ok(out.ladder);
});

test('1.6.1 A8 (#377): a recording naming no game whose title names one club only is never the game\'s recording, but still counts for its watch state', async () => {
    const unnamed = (rid, title, extra = {}) => rec(rid, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title,
        started_at: NOW - 20 * DAY - 600000, ended_at: NOW - 20 * DAY + 2 * H, ...extra });
    // another Arsenal game at the same time (a replay of a different match-up): not Arsenal v Opponent 3's recording
    let e = arsenal(await banners({ recordings: [unnamed(51, 'Live: Arsenal v Chelsea')] })).events.find(x => x.id === id(3));
    assert.equal(e.watch.recordingId, null, 'one club named: not offered for playback');
    assert.equal(e.watch.state, 'unwatched', 'its result is still held back');
    assert.equal(e.result, null);
    // a title naming no match-up, only one club
    e = arsenal(await banners({ recordings: [unnamed(52, 'Arsenal Replay')] })).events.find(x => x.id === id(3));
    assert.equal(e.watch.recordingId, null);
    assert.equal(e.result, null);
    // watched, it still counts for the state (as before) and is still not the game's
    e = arsenal(await banners({ recordings: [unnamed(53, 'Live: Arsenal v Chelsea', { watched: true, position_sec: 600 })] })).events.find(x => x.id === id(3));
    assert.equal(e.watch.state, 'watched');
    assert.equal(e.watch.recordingId, null);
    assert.equal(e.watch.positionSec, null);
    assert.equal(e.result, 'L');
    // both clubs named (either order, by a short name): still the game's recording
    for (const title of ['Live: Arsenal v Opponent 3', 'Opponent 3 v Arsenal (Replay)']) {
        e = arsenal(await banners({ recordings: [unnamed(54, title)] })).events.find(x => x.id === id(3));
        assert.equal(e.watch.recordingId, 54, title);
        assert.equal(e.watch.state, 'unwatched', title);
    }
});

test('Codex medium: a follow whose first league\'s roster lacks the team keeps its schedule, read in the league whose roster holds it', async () => {
    const fixtures = load('services/sportsFixtures.mts'), mod = load('services/sportFrontBanners.mts');
    const saved = { enabled: fixtures.stubs.enabled, teamsOf: fixtures.stubs.teamsOf, get: mod.fetcher.get };
    const asked = [];
    fixtures.stubs.enabled = () => true;
    fixtures.stubs.teamsOf = (league) => (league === 'EPL' ? [{ id: '359', displayName: 'Arsenal', abbreviation: 'ARS' }] : [{ id: '81', displayName: 'Barcelona' }]);
    mod.fetcher.get = async (url) => { asked.push(url); return { ok: true, json: { events: sixFinals() } }; };
    mod.reset();
    try {
        const s = sources({ follows: [{ name: 'Arsenal', league: 'Champions League', sport: 'Football', logo: null }] });
        delete s.schedule;
        s.follows = () => ({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['Champions League', 'EPL'], teams: ['Arsenal'] }] });
        const out = (await mod.banners({ userId: 1, now: NOW, sources: s })).banners[0];
        // 504 (S2): a football team's schedule is read across every competition (soccer/all), its results and its games ahead
        assert.deepEqual(asked.sort(), ['https://site.api.espn.com/apis/site/v2/sports/soccer/all/teams/359/schedule',
            'https://site.api.espn.com/apis/site/v2/sports/soccer/all/teams/359/schedule?fixture=true']);
        assert.equal(out.events.filter(e => e.status === 'finished').length, 6, 'nothing ahead: every final (fewer than nine)');
    } finally { Object.assign(fixtures.stubs, { enabled: saved.enabled, teamsOf: saved.teamsOf }); mod.fetcher.get = saved.get; mod.reset(); }
});

// 504 (S2): Arsenal's banner showed only Premier League games: the schedule read was soccer/eng.1's (that league's results
// only). Fails on 1004: no Champions League or FA Cup game, and nothing ahead from the schedule.
test('504 S2: a football follow\'s banner has its games in every known competition, results and ahead; friendlies left out', async () => {
    const fixtures = load('services/sportsFixtures.mts'), mod = load('services/sportFrontBanners.mts');
    const saved = { enabled: fixtures.stubs.enabled, teamsOf: fixtures.stubs.teamsOf, get: mod.fetcher.get };
    fixtures.stubs.enabled = () => true;
    fixtures.stubs.teamsOf = (league) => (league === 'EPL' ? [{ id: '359', displayName: 'Arsenal', abbreviation: 'ARS' }] : []);
    const results = [schedEvent(1, NOW - 9 * DAY), schedEvent(2, NOW - 6 * DAY, { slug: 'uefa.champions' }),
        schedEvent(3, NOW - 4 * DAY, { slug: 'club.friendly' }), schedEvent(4, NOW - 2 * DAY, { slug: 'eng.charity' })];
    const ahead = [schedEvent(2, NOW - 6 * DAY, { state: 'pre', slug: 'uefa.champions' }), schedEvent(5, NOW + 3 * DAY, { state: 'pre', slug: 'eng.fa' }),
        schedEvent(6, NOW + 6 * DAY, { state: 'pre' })];
    mod.fetcher.get = async (url) => (!url.includes('/soccer/all/') ? { ok: false, error: 'HTTP 404' }
        : { ok: true, json: { team: { color: 'EF0107' }, events: url.includes('fixture=true') ? ahead : results } });
    mod.reset();
    try {
        const s = sources({ follows: [{ name: 'Arsenal', league: 'EPL', sport: 'Football', logo: null }] });
        delete s.schedule;
        s.follows = () => ({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL', 'Champions League', 'FA Cup'], teams: ['Arsenal'] }] });
        const out = (await mod.banners({ userId: 1, now: NOW, sources: s })).banners[0];
        const ids = out.events.map(e => e.id).sort();
        assert.deepEqual(ids, ['espn:soccer/eng.1:c1', 'espn:soccer/eng.1:c6', 'espn:soccer/eng.fa:c5', 'espn:soccer/uefa.champions:c2']);
        assert.equal(out.events.find(e => e.id === 'espn:soccer/uefa.champions:c2').status, 'finished', 'the result wins over the fixture list');
        // the results unread: nothing from the schedule (its results are not all known), as before
        mod.reset();
        mod.fetcher.get = async (url) => (url.includes('fixture=true') ? { ok: true, json: { events: ahead } } : { ok: false, error: 'HTTP 500' });
        const unread = (await mod.banners({ userId: 1, now: NOW, sources: s })).banners[0];
        assert.ok(!unread.events.some(e => e.id === 'espn:soccer/eng.fa:c5'));
    } finally { Object.assign(fixtures.stubs, { enabled: saved.enabled, teamsOf: saved.teamsOf }); mod.fetcher.get = saved.get; mod.reset(); }
});

test('Codex high: the ladder is judged over the competition, not the five listed finals', async () => {
    const shown = arsenal(await banners());
    assert.ok(shown.ladder, 'nothing recorded: shown');
    // the team's schedule unread (timed out, cold): its results are not all known
    const unread = { ...sources(), schedule: async () => null };
    assert.equal(arsenal(await load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: unread })).ladder, null, 'schedule unread');
    // the sixth-newest final (not listed: four games ahead leave room for five finals) recorded and unwatched: still in the table
    const aheadCards = [7, 8, 9, 10].map(n => card(id(n), NOW + n * DAY, 'scheduled'));
    let out = arsenal(await banners({ games: aheadCards, matches: Object.fromEntries(aheadCards.map(g => [g.id, [{ name: 'Arsenal', competitor: 0 }]])),
        recordings: [rec(41, id(1), { started_at: NOW - 40 * DAY })] }));
    assert.equal(out.events.some(e => e.id === id(1)), false, 'not listed');
    assert.equal(out.ladder, null, 'a dropped final');
    // another EPL game, not the team's, recorded and unwatched
    assert.equal(arsenal(await banners({ recordings: [rec(42, 'espn:soccer/eng.1:c999', { started_at: NOW - 10 * DAY })] })).ladder, null, 'another game of the league');
    // a guide recording naming no game whose title names a team of the table
    assert.equal(arsenal(await banners({ recordings: [rec(43, null, { title: 'Liverpool v Chelsea', started_at: NOW - 10 * DAY })] })).ladder, null, 'unnamed, titled');
    // not counted: watched; another competition's game
    out = arsenal(await banners({ recordings: [rec(44, 'espn:soccer/eng.1:c998', { started_at: NOW - 10 * DAY, watched: true }),
        rec(45, 'espn:basketball/nba:c1', { started_at: NOW - 10 * DAY })] }));
    assert.ok(out.ladder, 'watched, other competition');
});

test('Codex high: F1, a finished unwatched sprint holds the drivers\' table back while the Grand Prix is still ahead', async () => {
    const withSprint = () => {
        const p = f1Page();
        p.value.weekend.sessions.unshift({ id: 'sprint', name: 'Sprint', start: NOW - DAY, end: NOW - DAY + H, status: 'done', card: 'espn:racing/f1:s22' });
        return p;
    };
    const out = (await banners({ f1Page: async () => withSprint(), recordings: [rec(51, 'espn:racing/f1:s22', { started_at: NOW - DAY })] })).banners[0];
    const weekend = out.events.find(e => e.id === 'espn:racing/f1:r22');
    assert.equal(weekend.status, 'scheduled');
    assert.equal(weekend.sessions[0].watch.state, 'unwatched');
    assert.equal(out.ladder, null);
    // no last race known: no ladder
    const p = f1Page(); p.facts.lastRace = null;
    assert.equal((await banners({ f1Page: async () => p })).banners[0].ladder, null);
});

test('Codex medium: F1, an ESPN final the account\'s delayed C-R card still shows live holds the drivers\' table back', async () => {
    const p = f1Page();
    const race = p.value.weekend.sessions.find(s => s.id === 'race');
    Object.assign(race, { start: NOW - 3 * H, end: NOW - H, status: 'done' });
    p.value.weekend.sessions[0] = { ...p.value.weekend.sessions[0], start: NOW - DAY, end: NOW - DAY + H, status: 'done' };
    p.facts.lastRace = { card: race.card, name: 'Abu Dhabi Grand Prix', start: race.start, end: race.end, order: ['Oscar Piastri', 'Lando Norris'] };
    const raceCard = { id: race.card, league: 'F1', title: 'Abu Dhabi Grand Prix', start: race.start, end: null, status: 'live', competitors: [], channels: [] };
    const out = (await banners({ f1Page: async () => p, games: [raceCard] })).banners[0];
    const weekend = out.events.find(e => e.id === race.card);
    assert.equal(weekend.status, 'live', 'the delayed card\'s status');
    assert.equal(weekend.result, null);
    assert.equal(out.ladder, null, 'the table may count the race');
    const caughtUp = (await banners({ f1Page: async () => p, games: [{ ...raceCard, status: 'finished' }] })).banners[0];
    assert.ok(caughtUp.ladder, 'shown once the delayed view has the final');
    assert.equal(caughtUp.events.find(e => e.id === race.card).result, '1');
});

test('Codex medium: F1, the default source lays this account\'s delayed view over the page as C-P does (race behind: no table)', async () => {
    const f1 = load('services/sportPageF1.mts'), state = load('services/sportPageState.mts'), fixtures = load('services/sportsFixtures.mts');
    const saved = { get: f1.fetcher.get, deps: state.stubs.deps, enabled: fixtures.stubs.enabled };
    const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const start = NOW - 3 * H;
    const final = { clock: 0, displayClock: '0:00', period: 1, type: { id: '3', name: 'STATUS_FINAL', state: 'post', completed: true, description: 'Final', detail: 'Final', shortDetail: 'Final' } };
    const drivers = [['901', 'Oscar Piastri'], ['902', 'Lando Norris']];
    const board = { leagues: [{ id: '2030', name: 'Formula 1', calendar: [{ label: 'Scripted Grand Prix', startDate: iso(start - 2 * DAY), endDate: iso(start + 2 * H),
        event: { $ref: 'http://sports.core.api.espn.com/v2/sports/racing/leagues/f1/events/600' } }] }],
        events: [{ id: '600', name: 'Scripted Grand Prix', shortName: 'Scripted GP', date: iso(start), endDate: iso(start + 2 * H),
            circuit: { fullName: 'Scripted Circuit' }, status: final,
            competitions: [['599', 'Q', start - DAY], ['601', 'R', start]].map(([cid, abbr, at]) => ({ id: cid, date: iso(at), type: { abbreviation: abbr }, status: final,
                competitors: drivers.map(([id, name], i) => ({ id, type: 'athlete', order: i + 1, winner: i === 0, athlete: { displayName: name } })) })) }] };
    const table = { children: [{ name: 'Driver Standings', standings: { entries: drivers.map(([id, name], i) => ({ athlete: { id, displayName: name },
        stats: [{ name: 'rank', value: i + 1 }, { name: 'championshipPts', value: 25 - 7 * i }] })) } }] };
    f1.fetcher.get = async (url) => (url.includes('/racing/f1/scoreboard') ? { ok: true, json: board } : url.includes('/racing/f1/standings') ? { ok: true, json: table } : { ok: false, error: 'HTTP 404' });
    fixtures.stubs.enabled = () => true;
    let word = 'live', qualifying = 'finished';
    const words = { 'espn:racing/f1:601': () => word, 'espn:racing/f1:599': () => qualifying };
    state.stubs.deps = () => ({ state: (cardId) => (words[cardId] ? { snapshot: { espn: { key: words[cardId]() } } } : null), delay: 90 });
    f1.reset();
    try {
        const s = sources({ follows: [{ name: 'Oscar Piastri', league: 'F1', sport: 'Motorsport', logo: null }] });
        delete s.f1Page;
        const ask = async () => (await load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: s })).banners[0];
        const behind = await ask();
        const ev = behind.events.find(e => e.id === 'espn:racing/f1:601');
        assert.ok(ev, 'the race listed');
        assert.equal(ev.status, 'live');
        assert.equal(ev.result, null);
        assert.equal(behind.ladder, null, 'the race is behind the delayed view: no table');
        word = 'finished';
        const over = await ask();
        assert.ok(over.ladder, 'the view has the final: the table');
        assert.equal(over.events.find(e => e.id === 'espn:racing/f1:601').result, '1');
        // a session that scores no points behind the view: the table and the race's facts stay
        qualifying = 'live';
        const qualifyingBehind = await ask();
        assert.ok(qualifyingBehind.ladder, 'qualifying behind: the table stays');
        assert.equal(qualifyingBehind.events.find(e => e.id === 'espn:racing/f1:601').result, '1');
    } finally { Object.assign(f1.fetcher, { get: saved.get }); state.stubs.deps = saved.deps; fixtures.stubs.enabled = saved.enabled; f1.reset(); }
});

// ---- Codex sign-off ------------------------------------------------------------------------------------------------------

test('Codex sign-off high: the ladder\'s season, not 180 days: an unwatched opening round blocks the final round\'s table', async () => {
    // F1: the Australian GP in March (over 180 days before December's last race), recorded and unwatched
    const opener = rec(61, 'espn:racing/f1:r1', { started_at: Date.UTC(2026, 2, 8, 4) });
    assert.ok(NOW - opener.started_at > 180 * DAY);
    assert.equal((await banners({ recordings: [opener] })).banners[0].ladder, null, 'the same season\'s opener');
    // an unnamed guide recording of it, by title
    const guide = rec(62, null, { title: 'Live Australian F1 Grand Prix', started_at: Date.UTC(2026, 2, 8, 4) });
    assert.equal((await banners({ recordings: [guide] })).banners[0].ladder, null, 'the opener, a guide recording');
    // last season's final round does not count
    assert.ok((await banners({ recordings: [rec(63, 'espn:racing/f1:r24', { started_at: Date.UTC(2025, 11, 7, 13) })] })).banners[0].ladder);
    // a team: the schedule's season began 250 days ago; a league game recorded 200 days ago, unwatched
    const season = [schedEvent(0, NOW - 250 * DAY, { home: 1, away: 0 }), ...sixFinals()];
    assert.equal(arsenal(await banners({ schedule: season, recordings: [rec(64, 'espn:soccer/eng.1:c996', { started_at: NOW - 200 * DAY })] })).ladder, null,
        'a game of the season over 180 days ago');
    // sign-off round 3: a team's season start is not known (its first game is not the league's), so any age counts
    assert.equal(arsenal(await banners({ schedule: season, recordings: [rec(65, 'espn:soccer/eng.1:c995', { started_at: NOW - 300 * DAY })] })).ladder, null,
        'before the team\'s first game: may be the league\'s');
    // no finished game in the schedule (a new season's fixtures): no season start, every age counts
    const fresh = [schedEvent(8, NOW + 3 * DAY, { state: 'pre' })];
    assert.equal(arsenal(await banners({ schedule: fresh, recordings: [rec(66, 'espn:soccer/eng.1:c994', { started_at: NOW - 400 * DAY })] })).ladder, null,
        'season unknown: any age');
});

test('Codex sign-off high: a completed F1 guide recording with no game and no C-R channel hides the race result (watched shows)', async () => {
    const p = () => { const x = f1Page(); x.facts.lastRace.name = 'São Paulo Grand Prix'; return x; };
    const last = p().facts.lastRace;
    const guide = (rid, extra) => rec(rid, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title: 'Live Sao Paulo F1 Grand Prix',
        started_at: last.start - 10 * 60000, ended_at: last.end + 10 * 60000, ...extra });
    let out = (await banners({ f1Page: async () => p(), recordings: [guide(71)] })).banners[0];
    let race = out.events.find(e => e.id === last.card);
    assert.equal(race.watch.state, 'unwatched');
    assert.equal(race.watch.recordingId, 71);
    assert.equal(race.result, null, 'the finishing place withheld');
    assert.equal(out.ladder, null);
    out = (await banners({ f1Page: async () => p(), recordings: [guide(72, { watched: true, position_sec: 7000 })] })).banners[0];
    race = out.events.find(e => e.id === last.card);
    assert.equal(race.watch.state, 'watched');
    assert.equal(race.result, '2');
    assert.ok(out.ladder);
    // a replay two days later naming the place, the session untold: the race's (cautious)
    out = (await banners({ f1Page: async () => p(), recordings: [guide(73, { title: 'Formula 1: Sao Paulo', started_at: last.start + 2 * DAY, ended_at: last.start + 2 * DAY + 2 * H })] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, null);
    // another place at another time is not the race's
    out = (await banners({ f1Page: async () => p(), recordings: [guide(74, { title: 'Live Qatar F1 Grand Prix', started_at: last.start - 7 * DAY, ended_at: last.start - 7 * DAY + 2 * H, watched: true })] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, '2');
    // a weekend session: a finished qualifying recorded off the guide is that session's, not the race's
    const q = p(); Object.assign(q.value.weekend.sessions[0], { start: NOW - DAY, end: NOW - DAY + H, status: 'done' });
    out = (await banners({ f1Page: async () => q, recordings: [guide(75, { title: 'Formula 1 Abu Dhabi Grand Prix Qualifying', started_at: NOW - DAY - 5 * 60000, ended_at: NOW - DAY + H })] })).banners[0];
    const weekend = out.events.find(e => e.id === 'espn:racing/f1:r22');
    assert.deepEqual(weekend.sessions.map(s => s.watch.state), ['unwatched', 'none']);
    assert.equal(out.ladder, null);
});

test('Codex sign-off high: a watched airing does not mask C-R\'s other, unresolved schedule for the game (its live score withheld)', async () => {
    const live = card('espn:soccer/eng.1:live3', NOW - H, 'live', { scores: ['2', '1'], recording: { scheduleId: 88, status: 'recording', ruleId: null } });
    const m = { [live.id]: [{ name: 'Arsenal', competitor: 0 }] };
    // another airing of the game, recorded by game id and marked watched; schedule 88 has no row yet
    let out = arsenal(await banners({ games: [live], matches: m, recordings: [rec(81, live.id, { watched: true, position_sec: 3000, scheduled_id: 87 })] }));
    let e = out.events.find(x => x.id === live.id);
    assert.equal(e.watch.state, 'partial', 'one airing watched, C-R\'s schedule not resolved');
    assert.equal(e.score, null);
    assert.equal(out.ladder, null);
    // schedule 88's row is another game's: still not resolved for this one
    out = arsenal(await banners({ games: [live], matches: m, recordings: [rec(81, live.id, { watched: true, scheduled_id: 87 }),
        rec(82, 'espn:soccer/eng.1:other', { scheduled_id: 88 })] }));
    assert.equal(out.events.find(x => x.id === live.id).score, null);
    // schedule 88's row exists and is watched too: watched, the score shown
    out = arsenal(await banners({ games: [live], matches: m, recordings: [rec(81, live.id, { watched: true, scheduled_id: 87 }),
        rec(83, null, { scheduled_id: 88, watched: true, title: 'The News', started_at: NOW - 60 * DAY })] }));
    e = out.events.find(x => x.id === live.id);
    assert.equal(e.watch.state, 'watched');
    assert.equal(e.score, '2–1');
});

// ---- Codex sign-off round 3 ------------------------------------------------------------------------------------------------

test('Codex sign-off round 3 high: an unwatched league opener three days before the followed team\'s first game hides the ladder', async () => {
    const season = [schedEvent(0, NOW - 100 * DAY, { home: 1, away: 0 }), ...sixFinals()];
    const opener = rec(91, 'espn:soccer/eng.1:c990', { started_at: NOW - 103 * DAY });
    assert.equal(arsenal(await banners({ schedule: season, recordings: [opener] })).ladder, null);
    assert.ok(arsenal(await banners({ schedule: season, recordings: [{ ...opener, watched: true }] })).ladder, 'watched: shown');
});

test('Codex sign-off round 3 high: "Formula 1: Interlagos Replay" two days after the São Paulo GP, no game and no C-R channel, hides its result', async () => {
    const p = () => { const x = f1Page(); x.facts.lastRace.name = 'São Paulo Grand Prix'; return x; };
    const last = p().facts.lastRace;
    const replay = rec(92, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title: 'Formula 1: Interlagos Replay',
        started_at: last.start + 2 * DAY, ended_at: last.start + 2 * DAY + 2 * H });
    const out = (await banners({ f1Page: async () => p(), recordings: [replay] })).banners[0];
    const race = out.events.find(e => e.id === last.card);
    assert.equal(race.watch.state, 'unwatched');
    assert.equal(race.result, null);
    assert.equal(out.ladder, null);
});

// 0959 (Codex round 7 on r50-mainfix, high): restored. A bare Grand Prix title naming a race of the season's calendar
// counts for the F1 season (page and banner alike), from three days before that race on; a rival series never does.
test('Codex sign-off round 3 high: an unwatched March guide recording titled "Australian GP" hides December\'s drivers\' table and the latest result', async () => {
    // 0960 (round 8): the calendar is the page's own, the one that supplies its results (sportPageF1.facts)
    const calendar = [{ name: 'Australian Grand Prix', start: Date.UTC(2026, 2, 6), end: Date.UTC(2026, 2, 8, 6) },
        { name: 'São Paulo Grand Prix', start: Date.UTC(2026, 10, 6), end: Date.UTC(2026, 10, 8, 20) },
        { name: 'Qatar Grand Prix', start: NOW - 9 * DAY, end: NOW - 7 * DAY + 2 * H },
        { name: 'Barcelona-Catalunya Grand Prix', title: 'MSC Cruises Barcelona-Catalunya Grand Prix', start: Date.UTC(2026, 5, 12), end: Date.UTC(2026, 5, 14, 15) }];
    const f1Dated = async () => { const x = f1Page(); x.facts.calendar = calendar; return x; };
    const at = (opts) => banners({ f1Page: f1Dated, ...opts });
    const guide = rec(93, null, { scheduled_id: null, title: 'Australian GP', started_at: Date.UTC(2026, 2, 8, 4), ended_at: Date.UTC(2026, 2, 8, 6) });
    const out = (await at({ recordings: [guide] })).banners[0];
    assert.equal(out.ladder, null);
    assert.equal(out.events[0].result, null, 'the latest race result too');
    assert.ok((await at({ recordings: [{ ...guide, watched: true }] })).banners[0].ladder, 'watched: shown');
    assert.ok((await at({ recordings: [{ ...guide, title: 'MotoGP: Australian GP' }] })).banners[0].ladder, 'a rival series: shown');
    assert.ok((await at({ recordings: [{ ...guide, title: 'Bahrain GP' }] })).banners[0].ladder, 'a race not on the calendar: shown');
    // round 8 (high): "Brazil Grand Prix" is ESPN's São Paulo Grand Prix, by the guide join's place rule
    const brazil = { ...guide, title: 'Brazil Grand Prix', started_at: Date.UTC(2026, 10, 8, 17), ended_at: Date.UTC(2026, 10, 8, 19) };
    assert.equal((await at({ recordings: [brazil] })).banners[0].ladder, null, 'Brazil: the São Paulo GP');
    const R = load('services/sportPageRec.mts'), F = load('services/sportPageF1.mts');
    const pageOf = (row) => R.apply('f1', F.withFacts(f1Page().value, { calendar }), { spoilerFree: false, rows: [row], schedules: [], rules: [] }, NOW);
    assert.deepEqual(pageOf(guide).spoiler, { hidden: true, reason: 'unwatched' }, 'the F1 page alike');
    assert.deepEqual(pageOf(brazil).spoiler, { hidden: true, reason: 'unwatched' }, 'the F1 page: Brazil too');
    // 0961 (round 9): the guide's own location and place rule: "Barcelona GP" is the Barcelona-Catalunya Grand Prix; a title
    // naming no place ("Grand Prix Highlights") names no calendar race
    const june = { ...guide, started_at: Date.UTC(2026, 5, 14, 13), ended_at: Date.UTC(2026, 5, 14, 15) };
    const barcelona = { ...june, title: 'Barcelona GP' }, generic = { ...june, title: 'Grand Prix Highlights' };
    assert.equal((await at({ recordings: [barcelona] })).banners[0].ladder, null, 'Barcelona GP: hidden');
    assert.ok((await at({ recordings: [generic] })).banners[0].ladder, 'no place: shown');
    assert.deepEqual(pageOf(barcelona).spoiler, { hidden: true, reason: 'unwatched' }, 'the F1 page: Barcelona too');
    assert.equal('spoiler' in pageOf(generic), false, 'the F1 page: no place, shown');
    // 0963 (round 11): ESPN's own title, against the guide title as the join compares them; a sponsor alone names no race
    const msc = { ...june, title: 'MSC Cruises Barcelona GP' }, sponsor = { ...june, title: 'MSC Cruises GP' };
    assert.equal((await at({ recordings: [msc] })).banners[0].ladder, null, 'MSC Cruises Barcelona GP: hidden');
    assert.ok((await at({ recordings: [sponsor] })).banners[0].ladder, 'MSC Cruises GP: shown');
    assert.deepEqual(pageOf(msc).spoiler, { hidden: true, reason: 'unwatched' }, 'the F1 page: MSC Cruises Barcelona GP');
    assert.equal('spoiler' in pageOf(sponsor), false, 'the F1 page: MSC Cruises GP, shown');
});

// Codex round 7 on r50-mainfix (medium): a session's title fallback (f1Fits) never takes a rival series' Grand Prix; an
// untagged F1 replay naming the race in the same window still protects.
test('F1: a MotoGP Grand Prix replay inside the session window protects nothing; an untagged F1 Grand Prix replay does', async () => {
    const p = () => { const x = f1Page(); x.facts.lastRace.name = 'São Paulo Grand Prix'; return x; };
    const last = p().facts.lastRace;
    const replay = (rid, title) => rec(rid, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title,
        started_at: last.start + 2 * DAY, ended_at: last.start + 2 * DAY + 2 * H });
    const moto = (await banners({ f1Page: async () => p(), recordings: [replay(98, 'MotoGP: São Paulo Grand Prix Replay')] })).banners[0];
    assert.equal(moto.events.find(e => e.id === last.card).watch.state, 'none');
    assert.equal(moto.events.find(e => e.id === last.card).result, '2');
    // 0962 (round 10): the shared predicate on the normalised title: hyphenated and spaced names alike
    for (const [rid, t] of [[100, 'Moto-GP: São Paulo Grand Prix Replay'], [101, 'Formula-2 São Paulo Grand Prix Replay'], [102, 'Moto GP São Paulo GP Replay']]) {
        const out = (await banners({ f1Page: async () => p(), recordings: [replay(rid, t)] })).banners[0];
        assert.equal(out.events.find(e => e.id === last.card).watch.state, 'none', t);
    }
    const f1 = (await banners({ f1Page: async () => p(), recordings: [replay(99, 'São Paulo Grand Prix Replay')] })).banners[0];
    assert.equal(f1.events.find(e => e.id === last.card).watch.state, 'unwatched');
    assert.equal(f1.events.find(e => e.id === last.card).result, null);
});

test('Codex sign-off round 4 high: "F1: Full Race Replay" two days after the race, partly watched, no game and no C-R channel, hides its result', async () => {
    const p = () => { const x = f1Page(); x.facts.lastRace.name = 'São Paulo Grand Prix'; return x; };
    const last = p().facts.lastRace;
    const replay = (rid, title, extra) => rec(rid, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title,
        started_at: last.start + 2 * DAY, ended_at: last.start + 2 * DAY + 2 * H, ...extra });
    let out = (await banners({ f1Page: async () => p(), recordings: [replay(94, 'F1: Full Race Replay', { position_sec: 1200 })] })).banners[0];
    let race = out.events.find(e => e.id === last.card);
    assert.equal(race.watch.state, 'partial');
    assert.equal(race.result, null);
    // a replay naming another Grand Prix in the same span: counted too (cautious; it only hides)
    out = (await banners({ f1Page: async () => p(), recordings: [replay(95, 'Formula 1: Qatar Grand Prix Replay')] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, null);
});

test('Codex sign-off round 5 high: a replay naming the race and another session ("Full Race Replay – Sprint Weekend") hides the race result', async () => {
    const p = () => { const x = f1Page(); x.facts.lastRace.name = 'São Paulo Grand Prix'; return x; };
    const last = p().facts.lastRace;
    const replay = (rid, title) => rec(rid, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title, position_sec: 1200,
        started_at: last.start + 2 * DAY, ended_at: last.start + 2 * DAY + 2 * H });
    for (const [rid, title] of [[96, 'F1: Full Race Replay – Sprint Weekend'], [97, 'Formula 1 Qualifying and Race Replay']]) {
        const out = (await banners({ f1Page: async () => p(), recordings: [replay(rid, title)] })).banners[0];
        const race = out.events.find(e => e.id === last.card);
        assert.equal(race.watch.state, 'partial', title);
        assert.equal(race.result, null, title);
    }
});

test('Codex sign-off round 6 high: "F1: São Paulo Grand Prix and Quali Replays", partly watched, hides the race result (titles never rule a replay out)', async () => {
    const p = () => { const x = f1Page(); x.facts.lastRace.name = 'São Paulo Grand Prix'; return x; };
    const last = p().facts.lastRace;
    const out = (await banners({ f1Page: async () => p(), recordings: [rec(98, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other',
        title: 'F1: São Paulo Grand Prix and Quali Replays', position_sec: 1200, started_at: last.start + 2 * DAY, ended_at: last.start + 2 * DAY + 3 * H })] })).banners[0];
    const race = out.events.find(e => e.id === last.card);
    assert.equal(race.watch.state, 'partial');
    assert.equal(race.result, null);
});

test('Codex sign-off round 7 high: after the weekend rolls over, an earlier session of the last race\'s weekend not finished hides its result', async () => {
    const last = f1Page().facts.lastRace;
    const friday = last.start - 3 * DAY - 2 * H;
    // recorded by game id (its practice card) and partly watched
    let out = (await banners({ recordings: [rec(99, 'espn:racing/f1:fp1-21', { started_at: friday, ended_at: friday + H, position_sec: 600 })] })).banners[0];
    let race = out.events.find(e => e.id === last.card);
    assert.equal(race.watch.state, 'partial');
    assert.equal(race.result, null);
    // a guide recording naming no game
    out = (await banners({ recordings: [rec(100, null, { scheduled_id: null, title: 'Formula 1 Practice 1', started_at: friday, ended_at: friday + H })] })).banners[0];
    race = out.events.find(e => e.id === last.card);
    assert.equal(race.result, null);
    // watched: the result shows
    out = (await banners({ recordings: [rec(101, 'espn:racing/f1:fp1-21', { started_at: friday, ended_at: friday + H, watched: true })] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, '2');
});

test('Codex sign-off round 8 high: any F1 recording of the season not fully watched hides every F1 result (a practice replay linked by game id, aired over a week after the race)', async () => {
    const last = f1Page().facts.lastRace;
    const replay = rec(102, 'espn:racing/f1:fp2-21', { started_at: last.start + 8 * DAY, ended_at: last.start + 8 * DAY + H, position_sec: 600 });
    let out = (await banners({ recordings: [replay] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, null);
    assert.equal(out.ladder, null);
    // a March recording of this season, unwatched: still hidden; watched: shown
    out = (await banners({ recordings: [rec(103, 'espn:racing/f1:r1', { started_at: Date.UTC(2026, 2, 8, 4) })] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, null);
    out = (await banners({ recordings: [{ ...replay, watched: true }] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, '2');
    // last season's: not counted
    out = (await banners({ recordings: [rec(104, 'espn:racing/f1:r24', { started_at: Date.UTC(2025, 11, 7, 13) })] })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, '2');
});

test('Codex sign-off round 9 high: a recording begun while the F1 page is read counts (recordings read after the pages)', async () => {
    const last = f1Page().facts.lastRace;
    const list = [];
    const out = (await banners({ recordings: () => list, f1Page: async () => {
        await new Promise(r => setTimeout(r, 20));
        list.push(rec(105, 'espn:racing/f1:fp2-21', { started_at: last.start + 9 * DAY, status: 'recording' }));
        return f1Page();
    } })).banners[0];
    assert.equal(out.events.find(e => e.id === last.card).result, null);
    assert.equal(out.ladder, null);
});

test('Codex sign-off round 10 high: a guide recording naming the sides by ESPN\'s short names hides a schedule-only final', async () => {
    const finals = sixFinals();
    const c = finals[2].competitions[0];
    c.competitors[1].team = { id: '382', displayName: 'Manchester City', shortDisplayName: 'Man City', abbreviation: 'MCI', location: 'Manchester' };
    const at = NOW - 20 * DAY;
    const guide = (rid, title, extra) => rec(rid, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title,
        started_at: at - 600000, ended_at: at + 2 * H, position_sec: 900, ...extra });
    for (const [rid, title] of [[106, 'The Gunners v Man City'], [107, 'Live: Manchester Derby Special'], [108, 'MCI v ARS']]) {
        const out = arsenal(await banners({ schedule: finals, recordings: [guide(rid, title)] }));
        const e = out.events.find(x => x.id === id(3));
        assert.equal(e.watch.state, 'partial', title);
        assert.equal(e.result, null, title);
        assert.equal(e.score, null, title);
    }
    // another title at the same time is still not the game's
    assert.equal(arsenal(await banners({ schedule: finals, recordings: [guide(109, 'The News')] })).events.find(x => x.id === id(3)).result, 'L');
});

test('Codex sign-off round 10: the ladder guard reads a team by its code or a word of its name too ("MCI", "Liverpool v City")', async () => {
    assert.equal(arsenal(await banners({ recordings: [rec(110, null, { title: 'LIV v MCI', started_at: NOW - 10 * DAY })] })).ladder, null);
    assert.ok(arsenal(await banners({ recordings: [rec(111, null, { title: 'The News', started_at: NOW - 10 * DAY })] })).ladder);
});

test('Codex sign-off round 11 high: a two-letter code ("GB") names a side; the ladder guard reads a team\'s location ("LA")', async () => {
    const finals = sixFinals();
    finals[2].competitions[0].competitors[1].team = { id: '9', displayName: 'Green Bay Packers', abbreviation: 'GB', location: 'Green Bay' };
    const at = NOW - 20 * DAY;
    const out = arsenal(await banners({ schedule: finals, recordings: [rec(112, null, { scheduled_id: null, title: 'NFL: GB',
        started_at: at - 600000, ended_at: at + 2 * H, position_sec: 900 })] }));
    const e = out.events.find(x => x.id === id(3));
    assert.equal(e.watch.state, 'partial');
    assert.equal(e.score, null);
    const page = () => { const p = leaguePage(); p.teams[3] = { ...p.teams[3], location: 'LA' }; return p; };
    assert.equal(arsenal(await banners({ leaguePage: async () => page(), recordings: [rec(113, null, { title: 'EPL: LA', started_at: NOW - 10 * DAY })] })).ladder, null);
});

test('Codex sign-off round 12 high: with a C-R card for the final, a recording titled with a side\'s code ("BRE") still hides it', async () => {
    const at = NOW - 20 * DAY;
    const fin = card(id(3), at, 'finished', { end: at + 2 * H, scores: ['0', '1'], channels: [{ name: 'Stan Sport', sourceId: 1, id: 'x' }] });
    const out = arsenal(await banners({ games: [fin], matches: { [fin.id]: [{ name: 'Arsenal', competitor: 0 }] },
        recordings: [rec(114, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title: 'EPL: BRE', started_at: at - 600000, ended_at: at + 2 * H, position_sec: 900 })] }));
    const e = out.events.find(x => x.id === id(3));
    assert.equal(e.watch.state, 'partial');
    assert.equal(e.result, null);
    assert.equal(e.score, null);
});

// ---- Mark, 9 Dec (on Apple 423) -----------------------------------------------------------------------------------------

test('Mark 9 Dec: games ahead fill the bar to nine, five finals at most while there are games ahead', async () => {
    const aheadCards = [7, 8, 9, 10, 11].map(n => card(id(n), NOW + n * DAY, 'scheduled'));
    const out = arsenal(await banners({ games: aheadCards, matches: Object.fromEntries(aheadCards.map(g => [g.id, [{ name: 'Arsenal', competitor: 0 }]])) }));
    assert.deepEqual(out.events.map(e => e.id), [id(2), id(3), id(4), id(5, 'uefa.champions'), id(6), id(7), id(8), id(9), id(10)]);
    assert.equal(out.featured, 5, 'the next game');
});

test('Mark 9 Dec: an F1 driver\'s bar lists the coming weekends by the calendar; the banner takes the driver\'s team colour', async () => {
    const page = () => {
        const p = f1Page();
        p.value.standings.drivers[1].teamColor = 'ff8000';
        p.facts.ahead = [
            { eventId: '600', name: 'Abu Dhabi Grand Prix', start: NOW + 2 * DAY }, // the weekend already listed
            { eventId: '601', name: 'Australian Grand Prix', start: NOW + 90 * DAY },
            { eventId: '602', name: 'Chinese Grand Prix', start: NOW + 104 * DAY },
            { eventId: '599', name: 'Old Grand Prix', start: NOW - DAY }];
        return p;
    };
    const out = (await banners({ f1Page: async () => page() })).banners[0];
    assert.deepEqual(out.events.map(e => e.id), ['espn:racing/f1:r21', 'espn:racing/f1:r22', 'f1:weekend:601', 'f1:weekend:602']);
    const next = out.events[2];
    assert.equal(next.status, 'scheduled');
    assert.equal(next.short, 'Australian');
    assert.deepEqual(next.sessions, []);
    assert.equal(out.featured, 1, 'still the current weekend');
    assert.equal(out.follow.color, 'FF8000');
    assert.equal('color' in (await banners()).banners[0].follow, false, 'no colour known: none sent');
});

test('Mark 9 Dec: an NFL follow\'s table, its colour, and a guard that a place name or an earlier season does not trip', async () => {
    const mod = load('services/sportFrontBanners.mts');
    const nfl = { available: true, season: { year: 2026, type: 'regular' }, teams: {
        GB: { abbr: 'GB', name: 'Packers', full: 'Green Bay Packers', location: 'Green Bay', color: '203731' },
        CHI: { abbr: 'CHI', name: 'Bears', full: 'Chicago Bears', location: 'Chicago', color: '0B162A' },
        DET: { abbr: 'DET', name: 'Lions', full: 'Detroit Lions', location: 'Detroit', color: '0076B6' },
        NE: { abbr: 'NE', name: 'Patriots', full: 'New England Patriots', location: 'New England', color: '002244' },
        MIA: { abbr: 'MIA', name: 'Dolphins', full: 'Miami Dolphins', location: 'Miami', color: '008E97' } },
        standings: { divisions: [{ name: 'NFC North', conference: 'NFC', teams: [
            { abbr: 'CHI', record: '9-4' }, { abbr: 'GB', record: '8-5' }, { abbr: 'DET', record: '7-6' }] }] } };
    const run = async (recordings) => {
        const s = sources({ follows: [{ name: 'Green Bay Packers', league: 'NFL', sport: 'American Football', logo: null }], recordings,
            nflPage: async () => nfl });
        s.schedule = async () => ({ json: { events: [] }, path: 'football/nfl', teamId: '9', league: 'NFL' });
        s.follows = () => ({ spoilerFree: false, sports: [{ sport: 'American Football', leagues: ['NFL'], teams: ['Green Bay Packers'] }] });
        return (await mod.banners({ userId: 1, now: NOW, sources: s })).banners[0];
    };
    const shown = await run([]);
    assert.deepEqual(shown.ladder, { rows: [
        { pos: 1, name: 'Bears', value: '9-4', followed: false }, { pos: 2, name: 'Packers', value: '8-5', followed: true },
        { pos: 3, name: 'Lions', value: '7-6', followed: false }] });
    assert.equal(shown.follow.color, '203731', 'the NFL page\'s colour for the team');
    const recent = NOW - 10 * DAY;
    // not the NFL: a place a team is named for, a two-letter code, a game of an earlier season
    for (const r of [rec(120, null, { title: 'Australia v England', started_at: recent }), rec(121, null, { title: 'Miami Grand Prix', started_at: recent }),
        rec(122, null, { title: 'No Way Home', started_at: recent }), rec(123, 'espn:football/nfl:401700', { started_at: Date.UTC(2026, 0, 20) })]) {
        assert.ok((await run([r])).ladder, r.title || r.gameId);
    }
    // the NFL: a team's nickname, full name or code in a title; a game of this season
    for (const r of [rec(124, null, { title: 'Dolphins at Bills', started_at: recent }), rec(125, null, { title: 'New England Patriots v Jets', started_at: recent }),
        rec(126, null, { title: 'NFL: MIA v BUF', started_at: recent }), rec(127, 'espn:football/nfl:401800', { started_at: Date.UTC(2026, 8, 20) }),
        rec(128, null, { title: 'Dolphins at Bills', started_at: null }),
        // Codex round 47 (high): the league named, whatever the codes
        rec(129, null, { title: 'NFL: NO at SF', started_at: recent }), rec(130, null, { title: 'National Football League: Week 14', started_at: recent })]) {
        assert.equal((await run([r])).ladder, null, r.title || r.gameId);
    }
});

test('1.4.3 item 16: an NFL division comes in standing order (win %, ties half, then seed, then name), whatever order ESPN lists it in; the banner ladder agrees', async () => {
    const { standingsOf } = load('services/sportPageNFL.mts');
    const entry = (abbr, name, wins, losses, ties, seed) => ({ team: { abbreviation: abbr, shortDisplayName: name, displayName: name },
        stats: [{ name: 'wins', value: wins }, { name: 'losses', value: losses }, { name: 'ties', value: ties },
            { name: 'playoffSeed', value: seed }, { name: 'overall', displayValue: `${wins}-${losses}${ties ? `-${ties}` : ''}` }] });
    // ESPN's feed, unsorted: the Cardinals (4-9) first
    const feed = { children: [{ abbreviation: 'NFC', children: [{ name: 'NFC West', standings: { entries: [
        entry('ARI', 'Cardinals', 4, 9, 0, 14), entry('SF', '49ers', 11, 1, 0, 1), entry('LAR', 'Rams', 7, 5, 0, 9),
        entry('SEA', 'Seahawks', 7, 5, 0, 7)] } }] },
    { abbreviation: 'AFC', children: [{ name: 'AFC East', standings: { entries: [
        entry('NYJ', 'Jets', 6, 6, 1, null), entry('MIA', 'Dolphins', 6, 6, 1, null), entry('BUF', 'Bills', 6, 7, 0, 10)] } }] }] };
    const teams = new Map();
    const divisions = standingsOf(feed, teams, (u) => u);
    assert.deepEqual(divisions[0].teams.map(t => t.abbr), ['SF', 'SEA', 'LAR', 'ARI'], 'win %, then the better seed (7 before 9)');
    assert.deepEqual(divisions[1].teams.map(t => t.abbr), ['MIA', 'NYJ', 'BUF'], 'a tie is half a win (6-6-1 above 6-7); no seed: by name');
    const nfl = { available: true, season: { year: 2026, type: 'regular' }, teams: Object.fromEntries(teams), standings: { divisions } };
    const s = sources({ follows: [{ name: 'Seahawks', league: 'NFL', sport: 'American Football', logo: null }], nflPage: async () => nfl });
    s.schedule = async () => ({ json: { events: [] }, path: 'football/nfl', teamId: '26', league: 'NFL' });
    s.follows = () => ({ spoilerFree: false, sports: [{ sport: 'American Football', leagues: ['NFL'], teams: ['Seahawks'] }] });
    const out = (await load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: s })).banners[0];
    assert.deepEqual(out.ladder.rows.map(r => [r.pos, r.name, r.value]), [[1, '49ers', '11-1'], [2, 'Seahawks', '7-5'], [3, 'Rams', '7-5']]);
});

test('Codex round 47 (medium): a coming F1 weekend from the calendar has no watch state, whatever F1 recording is near it', async () => {
    const page = () => { const p = f1Page(); p.facts.ahead = [{ eventId: '601', name: 'Australian Grand Prix', start: NOW + 90 * DAY }]; return p; };
    const near = NOW + 90 * DAY - 4 * DAY;
    const recordings = [rec(140, null, { title: 'Formula 1: Grand Prix replay', started_at: near, program_start: near, channel_name: 'Kayo' }),
        rec(141, null, { title: 'Formula 1: Grand Prix', started_at: NOW + 90 * DAY, program_start: NOW + 90 * DAY }),
        // Codex sign-off: a recording linked to the tile's own (made-up) id
        rec(142, 'f1:weekend:601', { started_at: NOW + 90 * DAY, program_start: NOW + 90 * DAY })];
    const out = (await banners({ f1Page: async () => page(), recordings })).banners[0];
    const next = out.events.find(e => e.id === 'f1:weekend:601');
    assert.ok(next);
    assert.deepEqual(next.watch, { state: 'none', recordingId: null, positionSec: null, durationSec: null });
});

test('Codex round 47 (low): ten live events still make a bar of nine', () => {
    const { pick } = load('services/sportFrontBanners.mts');
    const live = Array.from({ length: 10 }, (_, i) => ({ id: `l${i}`, start: NOW - i * 60_000, status: 'live' }));
    const finished = [1, 2].map(n => ({ id: `f${n}`, start: NOW - n * DAY, status: 'finished' }));
    const out = pick([...finished, ...live, { id: 'a', start: NOW + DAY, status: 'scheduled' }]);
    assert.equal(out.length, 9);
    assert.ok(out.every(e => e.status === 'live'), 'live first');
});

// Codex on r50-mainfix (high): the DVR's side of a game's state on the banners too (sportDue, as on the sport pages).
const dueReplay = (gameId, extra = {}) => ({ id: 71, status: 'waiting', title: 'Arsenal v Opponent 3 (Replay)', sport_game_id: gameId, source_id: 1,
    channel_item_id: 'zz', program_start: NOW + 5 * 60e3, program_end: NOW + 3 * H, pre_buffer_min: 10, post_buffer_min: 0, ...extra });

test('spoilers: a finished game\'s linked replay inside its pre-padding, no recording, no card: its result, score and the ladder hidden', async () => {
    const out = arsenal(await banners({ schedules: () => [dueReplay(id(3))] }));
    const e = out.events.find(x => x.id === id(3));
    assert.equal(e.watch.state, 'unwatched');
    assert.equal(e.result, null);
    assert.equal(e.score, null);
    assert.equal(out.ladder, null);
    // an hour before its window: nothing hidden
    const early = arsenal(await banners({ schedules: () => [dueReplay(id(3), { program_start: NOW + H })] }));
    assert.equal(early.events.find(x => x.id === id(3)).result, 'L');
    assert.ok(early.ladder);
});

test('spoilers: a due linked schedule of another game of the competition hides the ladder unless that game is known to be upcoming', async () => {
    const other = 'espn:soccer/eng.1:c99';
    const finished = arsenal(await banners({ schedules: () => [dueReplay(other)], catalog: () => ({ start: NOW - 5 * H, finished_at: NOW - 3 * H }) }));
    assert.equal(finished.ladder, null);
    const unknown = arsenal(await banners({ schedules: () => [dueReplay(other)], catalog: () => null }));
    assert.equal(unknown.ladder, null, 'unknown status: protected');
    const ahead = arsenal(await banners({ schedules: () => [dueReplay(other)], catalog: () => ({ start: NOW + 5 * 60e3, finished_at: null }) }));
    assert.ok(ahead.ladder, 'a game known not to have begun hides nothing');
});

test('spoilers: every schedule on a live card counts, not only C-R\'s pick: a watched tagged one beside an untagged one with no recording', async () => {
    const live = card('espn:soccer/eng.1:live2', NOW - H, 'live', { scores: ['1', '0'],
        channels: [{ name: 'Stan Sport', sourceId: 1, id: 'x' }, { name: 'Optus', sourceId: 1, id: 'y' }],
        recording: { scheduleId: 81, status: 'recording', ruleId: null } });
    const tagged = { id: 81, status: 'recording', title: 'Arsenal v Brentford', sport_game_id: live.id, source_id: 1, channel_item_id: 'x', program_start: NOW - H, program_end: NOW + H };
    const untagged = { id: 82, status: 'recording', title: 'Premier League: Arsenal v Brentford', sport_game_id: null, source_id: 1, channel_item_id: 'y', program_start: NOW - H, program_end: NOW + H };
    const seen = rec(31, live.id, { scheduled_id: 81, watched: true, position_sec: 3600 });
    const out = arsenal(await banners({ games: [live], matches: { [live.id]: [{ name: 'Arsenal', competitor: 0 }] }, recordings: [seen], schedules: () => [tagged, untagged] }));
    const e = out.events.find(x => x.id === live.id);
    assert.equal(e.watch.state, 'partial');
    assert.equal(e.score, null);
    assert.equal(out.ladder, null);
});

test('spoilers: the schedules unreadable: every result, score and ladder hidden (fail closed)', async () => {
    const out = await banners({ schedules: () => { throw new Error('database is locked'); } });
    for (const b of out.banners) {
        assert.equal(b.ladder, null);
        assert.ok(b.events.every(e => e.result === null && e.score === null));
    }
});

// Codex round 3 on r50-mainfix (medium): a raw DVR row being cancelled (cancelling: 1, still `recording`) hides nothing.
test('spoilers: a raw linked schedule being cancelled hides no result and no ladder', async () => {
    const raw = dueReplay(id(3), { status: 'recording', program_start: NOW - H, cancelling: 1 });
    const out = arsenal(await banners({ schedules: () => [raw] }));
    assert.equal(out.events.find(x => x.id === id(3)).result, 'L');
    assert.ok(out.ladder);
    const live = arsenal(await banners({ schedules: () => [{ ...raw, cancelling: 0 }] }));
    assert.equal(live.events.find(x => x.id === id(3)).result, null);
});

// Codex round 4 on r50-mainfix (high): the banners judge a game by the same catalogue-enriched target as C-R's cards: an
// unwatched recording naming a side only by a catalogue alias hides the banner's result and score.
test('spoilers: a recording naming a side only by a catalogue alias hides the banner result and score', async () => {
    const replay = { id: 51, gameId: null, scheduled_id: null, status: 'completed', title: 'Spurs Replay', position_sec: 0, watched: false, duration_sec: 7200,
        part: null, source_id: 9, channel_item_id: 'q', started_at: NOW - 20 * DAY, ended_at: NOW - 20 * DAY + 2 * H };
    const names = (gid) => (gid === id(3) ? ['Opponent 3', 'Spurs'] : []);
    const out = arsenal(await banners({ recordings: [replay], catalogNames: names }));
    const e = out.events.find(x => x.id === id(3));
    assert.equal(e.watch.state, 'unwatched');
    assert.equal(e.result, null);
    assert.equal(e.score, null);
    // without the catalogue's alias: nothing matched, as before
    assert.equal(arsenal(await banners({ recordings: [replay], catalogNames: () => [] })).events.find(x => x.id === id(3)).result, 'L');
});

// Codex round 5 on r50-mainfix (high): the banner ladder reads the catalogue's names of every team of the competition,
// whatever events it lists: an alias-only recording of a match not listed hides it.
test('spoilers: an alias-only recording of an unlisted match ("Spurs") hides the ladder', async () => {
    const replay = { id: 54, gameId: null, scheduled_id: null, status: 'completed', title: 'Spurs Replay', position_sec: 0, watched: false, duration_sec: 7200,
        part: null, source_id: 9, channel_item_id: 'q', started_at: NOW - 60 * DAY, ended_at: NOW - 60 * DAY + 2 * H };
    assert.ok(arsenal(await banners({ recordings: [replay], catalogWords: () => [] })).ladder, 'no alias: the ladder shows');
    assert.equal(arsenal(await banners({ recordings: [replay], catalogWords: () => ['Tottenham Hotspur', 'Spurs'] })).ladder, null);
});

// Codex round 5 on r50-mainfix (medium): the banner guard leaves out a game known not to have begun for its recording
// rows as for its rowless schedules: the first pre-roll row of an upcoming game keeps the ladder; a stale scheduled game
// the catalogue says is played does not.
test('spoilers: schedule then first row of an upcoming game keeps the ladder; of a played stale scheduled game hides it', async () => {
    const gid = 'espn:soccer/eng.1:c77';
    const sched = dueReplay(gid, { id: 72, status: 'recording', program_start: NOW + 5 * 60e3 });
    const first = rec(55, gid, { scheduled_id: 72, status: 'recording' });
    const ahead = () => ({ start: NOW + 5 * 60e3, finished_at: null, played: false });
    assert.ok(arsenal(await banners({ schedules: () => [sched], catalog: ahead })).ladder, 'schedule only');
    assert.ok(arsenal(await banners({ schedules: () => [sched], recordings: [first], catalog: ahead })).ladder, 'its first row');
    const played = () => ({ start: NOW - H, finished_at: null, played: true });
    assert.equal(arsenal(await banners({ schedules: () => [sched], catalog: played })).ladder, null, 'played: schedule only');
    assert.equal(arsenal(await banners({ schedules: () => [sched], recordings: [first], catalog: played })).ladder, null, 'played: its first row');
});

// Codex round 5 on r50-mainfix (medium): a recording of a session known not to have begun (qualifying two days ahead)
// is left out of the F1 season guard as its rowless schedule would be.
test('F1: a recording of a session two days ahead hides no result and no table', async () => {
    const out = (await banners({ recordings: [rec(23, 'espn:racing/f1:q22', { status: 'recording' })] })).banners[0];
    assert.equal(out.events[0].result, '2');
    assert.ok(out.ladder);
});

// Codex round 6 on r50-mainfix (medium): the F1 banner's season guard is the F1 page's own classifier: an old unwatched
// "MotoGP: Qatar Grand Prix - Race" hides neither the banner's ladder and result nor the page.
test('F1: an old MotoGP Grand Prix recording hides neither the banner ladder and result nor the F1 page', async () => {
    const moto = rec(81, null, { scheduled_id: null, source_id: 9, channel_item_id: 'm', title: 'MotoGP: Qatar Grand Prix - Race',
        started_at: NOW - 40 * DAY, ended_at: NOW - 40 * DAY + 2 * H });
    const out = (await banners({ recordings: [moto] })).banners[0];
    assert.equal(out.events[0].result, '2');
    assert.ok(out.ladder);
    const page = load('services/sportPageRec.mts').apply('f1', f1Page().value, { spoilerFree: false, rows: [moto], schedules: [], rules: [] }, NOW);
    assert.equal('spoiler' in page, false);
    // naming F1: both hide
    const f1 = { ...moto, title: 'Formula 1: Qatar Grand Prix - Race' };
    assert.equal((await banners({ recordings: [f1] })).banners[0].ladder, null);
    assert.deepEqual(load('services/sportPageRec.mts').apply('f1', f1Page().value, { spoilerFree: false, rows: [f1], schedules: [], rules: [] }, NOW).spoiler, { hidden: true, reason: 'unwatched' });
});

// 504 (S4): an F1 race or weekend with no art of its own (every one but the current weekend's circuit map) drew nothing; the
// F1 series logo is the fallback, and the follow carries it. Fails on 1007: logo null, no seriesLogo.
test('504 S4: F1 events with no circuit map carry the F1 series logo, through the logo cache; the follow has it too', async () => {
    const seen = [];
    const out = (await banners({ registerImage: (u) => { seen.push(u); return `/api/logo/${encodeURIComponent(u).slice(-8)}`; } })).banners[0];
    assert.equal(out.follow.seriesLogo, '/api/logo/2Ff1.png');
    assert.ok(seen.includes('https://a.espncdn.com/combiner/i?img=/i/teamlogos/leagues/500/f1.png'));
    const weekend = out.events.find(e => e.sessions.length);
    assert.equal(weekend.logo, '/api/logo/yas?size=3840', 'the circuit map stays first');
    assert.ok(out.events.length > 1);
    for (const e of out.events.filter(x => x !== weekend)) assert.equal(e.logo, '/api/logo/2Ff1.png', e.name);
    assert.equal((await banners()).banners[1].follow.seriesLogo, undefined, 'a team has none');
});

// 504 (S5): a follow with nothing ahead (AFL in December, F1 after Abu Dhabi) led with its last game and said nothing, so
// the client drew it as if it were next. Fails on 1008: no offSeason.
test('504 S5: a team or F1 follow with nothing ahead this season is offSeason, with next season\'s first game when known', async () => {
    const finals = sixFinals().filter(e => e.competitions[0].status.type.state === 'post');
    const next = NOW + 100 * DAY;
    let out = arsenal(await banners({ schedule: finals, nextSeason: async () => next }));
    assert.equal(out.offSeason, true);
    assert.equal(out.nextSeasonStart, next);
    assert.equal(out.events[out.featured].status, 'finished');
    out = arsenal(await banners({ schedule: finals, nextSeason: async () => null }));
    assert.equal(out.offSeason, true);
    assert.equal(out.nextSeasonStart, null);
    // a game ahead, or the schedule unread (not known): no off season
    assert.equal('offSeason' in arsenal(await banners({ nextSeason: async () => next })), false);
    const unread = { ...sources({ nextSeason: async () => next, games: [card('x1', NOW - 2 * DAY, 'finished')], matches: { x1: [{ name: 'Arsenal', competitor: 0 }] } }), schedule: async () => null };
    const noRead = arsenal(await load('services/sportFrontBanners.mts').banners({ userId: 1, now: NOW, sources: unread }));
    assert.ok(noRead.events.length && !noRead.events.some(e => e.status !== 'finished'));
    assert.equal('offSeason' in noRead, false);
    // C-R cards only (cricket: 72 hours, not a season): never
    const cricket = (await banners()).banners.find(b => b.follow.name === 'Australia');
    assert.equal('offSeason' in cricket, false);
    // F1 after the last race: the last race only, no weekend, nothing on the calendar
    const after = f1Page();
    after.value.weekend = null;
    after.facts = { lastRace: { card: 'espn:racing/f1:r22', name: 'Abu Dhabi Grand Prix', start: NOW - 4 * DAY, end: NOW - 4 * DAY + 2 * H, order: ['Oscar Piastri'] }, ahead: [] };
    const f1 = (await banners({ f1Page: async () => after })).banners[0];
    assert.equal(f1.offSeason, true);
    assert.equal(f1.nextSeasonStart, null);
    assert.equal('offSeason' in (await banners()).banners[0], false, 'a weekend ahead');
});

test('504 S5: next season\'s first game is read from the team\'s ESPN schedule for this year\'s season, else next year\'s', async () => {
    const fixtures = load('services/sportsFixtures.mts'), mod = load('services/sportFrontBanners.mts');
    const saved = { enabled: fixtures.stubs.enabled, get: mod.fetcher.get };
    fixtures.stubs.enabled = () => true;
    const asked = [];
    const year = new Date(NOW).getUTCFullYear();
    const opener = Date.UTC(year + 1, 2, 20, 8, 30);
    mod.fetcher.get = async (url) => {
        asked.push(url.replace(/^.*\/sports\//, ''));
        return url.endsWith(`season=${year + 1}`) ? { ok: true, json: { events: [{ date: new Date(opener).toISOString(), competitions: [{ date: new Date(opener).toISOString() }] },
            { date: new Date(opener + 7 * DAY).toISOString() }] } } : { ok: true, json: { events: [{ date: new Date(NOW - 60 * DAY).toISOString() }] } };
    };
    mod.reset();
    try {
        const answer = { json: { events: [] }, path: 'australian-football/afl', teamId: '7', league: 'AFL' };
        const s = sources({ schedule: [] });
        delete s.nextSeason;
        s.schedule = async () => ({ ...answer, json: { events: sixFinals().filter(e => e.competitions[0].status.type.state === 'post')
            .map(e => ({ ...e, competitions: [{ ...e.competitions[0], competitors: e.competitions[0].competitors.map((c, i) => ({ ...c, team: { ...c.team, id: i ? '99' : '7' } })) }] })) } });
        const out = (await mod.banners({ userId: 1, now: NOW, sources: s })).banners.find(b => b.follow.name === 'Arsenal');
        assert.equal(out.offSeason, true);
        assert.equal(out.nextSeasonStart, opener);
        assert.deepEqual(asked, [`australian-football/afl/teams/7/schedule?season=${year}`, `australian-football/afl/teams/7/schedule?season=${year + 1}`]);
    } finally { Object.assign(fixtures.stubs, { enabled: saved.enabled }); mod.fetcher.get = saved.get; mod.reset(); }
});

// Codex 504 round 1 (high): a final from a competition not followed (no card) is the all-competition schedule's; an
// unwatched guide recording naming its sides by other forms ("Olympique Lyonnais v Inter") must still hide its result.
test('504 S2 Codex: a schedule-only final is hidden by an unwatched recording naming its sides by long or short forms', async () => {
    const INT = { id: '110', displayName: 'Internazionale', abbreviation: 'INT' };
    const at = NOW - 5 * DAY;
    const final = { id: 'e90', date: new Date(at).toISOString(), league: { slug: 'uefa.champions' },
        competitions: [{ id: 'c90', date: new Date(at).toISOString(), status: { type: { state: 'post', completed: true } },
            competitors: [{ homeAway: 'home', team: ARS, score: { value: 2, displayValue: '2' }, winner: true },
                { homeAway: 'away', team: INT, score: { value: 1, displayValue: '1' }, winner: false }] }] };
    // no word of Arsenal's or Internazionale's names, only Inter's short form
    const recording = rec(90, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title: 'UCL: Inter v The Gunners', started_at: at - 600000, ended_at: at + 2 * H });
    const out = arsenal(await banners({ schedule: [...sixFinals(), final], recordings: [recording] }));
    const e = out.events.find(x => x.id === 'espn:soccer/uefa.champions:c90');
    assert.ok(e, 'listed');
    assert.equal(e.watch.state, 'unwatched');
    assert.equal(e.result, null);
    assert.equal(e.score, null);
});

// Codex 504 round 1 (medium): the games ahead unread is not "nothing ahead": no off season said
test('504 S5 Codex: a football schedule whose games ahead did not answer never says off season', async () => {
    const fixtures = load('services/sportsFixtures.mts'), mod = load('services/sportFrontBanners.mts');
    const saved = { enabled: fixtures.stubs.enabled, teamsOf: fixtures.stubs.teamsOf, get: mod.fetcher.get };
    fixtures.stubs.enabled = () => true;
    fixtures.stubs.teamsOf = (league) => (league === 'EPL' ? [{ id: '359', displayName: 'Arsenal', abbreviation: 'ARS' }] : []);
    const finals = sixFinals().filter(x => x.competitions[0].status.type.state === 'post');
    mod.fetcher.get = async (url) => (url.includes('fixture=true') ? { ok: false, error: 'HTTP 500' } : { ok: true, json: { events: finals } });
    mod.reset();
    try {
        const s = sources({ follows: [{ name: 'Arsenal', league: 'EPL', sport: 'Football', logo: null }] });
        delete s.schedule;
        const out = (await mod.banners({ userId: 1, now: NOW, sources: s })).banners[0];
        assert.ok(out.events.length && out.events.every(x => x.status === 'finished'));
        assert.equal('offSeason' in out, false);
        mod.reset();
        mod.fetcher.get = async (url) => ({ ok: true, json: { events: url.includes('fixture=true') ? [] : finals } });
        assert.equal((await mod.banners({ userId: 1, now: NOW, sources: s })).banners[0].offSeason, true, 'both read: off season');
    } finally { Object.assign(fixtures.stubs, { enabled: saved.enabled, teamsOf: saved.teamsOf }); mod.fetcher.get = saved.get; mod.reset(); }
});

// Codex 504 round 2 (high): a guide recording (`guide:` id) of a schedule-only final, and a one-club replay, must hold the
// result back; neither may be the recording a client plays for the game.
test('504 S2 Codex round 2: guide recordings and one-club replays hold a schedule-only final back, never as its recording', async () => {
    const INT = { id: '110', displayName: 'Internazionale', abbreviation: 'INT' };
    const at = NOW - 5 * DAY;
    const final = { id: 'e91', date: new Date(at).toISOString(), league: { slug: 'uefa.champions' },
        competitions: [{ id: 'c91', date: new Date(at).toISOString(), status: { type: { state: 'post', completed: true } },
            competitors: [{ homeAway: 'home', team: ARS, score: { value: 2, displayValue: '2' }, winner: true },
                { homeAway: 'away', team: INT, score: { value: 1, displayValue: '1' }, winner: false }] }] };
    const gid = 'espn:soccer/uefa.champions:c91';
    const guide = rec(91, 'guide:abc123', { scheduled_id: null, source_id: 9, channel_item_id: 'other', title: 'UCL: Inter v Arsenal', started_at: at - 600000, ended_at: at + 2 * H });
    let e = arsenal(await banners({ schedule: [...sixFinals(), final], recordings: [guide] })).events.find(x => x.id === gid);
    assert.equal(e.result, null);
    assert.equal(e.score, null);
    assert.equal(e.watch.recordingId, null, 'held back, not the game\'s recording');
    assert.equal(arsenal(await banners({ schedule: [...sixFinals(), final], recordings: [{ ...guide, watched: true }] })).events.find(x => x.id === gid).result, 'W',
        'watched: shown');
    const replay = rec(92, null, { scheduled_id: null, source_id: 9, channel_item_id: 'other', title: 'Inter v Benfica (Replay)', started_at: at - 600000, ended_at: at + 2 * H });
    e = arsenal(await banners({ schedule: [...sixFinals(), final], recordings: [replay] })).events.find(x => x.id === gid);
    assert.equal(e.result, null, 'cautious: one club named is enough to hold it back');
    assert.equal(e.watch.recordingId, null, 'but never offered to play');
});

// ---- 1.4.0 (D2, D3): opponent, home or away, and the stage -----------------------------------------------------------

test('1.4.0 (C-Z): a team event names its opponent, the followed side\'s ground and the stage; null on a neutral ground', async () => {
    const away = schedEvent(8, NOW + 12 * DAY, { state: 'pre' });
    away.competitions[0].competitors.reverse(); // ESPN lists the home side first: Arsenal away
    away.competitions[0].competitors[0].homeAway = 'home'; away.competitions[0].competitors[1].homeAway = 'away';
    const cup = schedEvent(9, NOW + 14 * DAY, { state: 'pre', slug: 'uefa.champions' });
    cup.competitions[0].notes = [{ type: 'event', headline: 'Semifinals - 1st Leg' }];
    const neutral = schedEvent(10, NOW + 16 * DAY, { state: 'pre', slug: 'eng.fa' });
    neutral.competitions[0].neutralSite = true;
    neutral.seasonType = { type: 3, name: 'Final' };
    const out = arsenal(await banners({ schedule: [...sixFinals(), away, cup, neutral] }));
    const by = (n, slug = 'eng.1') => out.events.find(e => e.id === id(n, slug));
    assert.deepEqual(['opponent', 'homeAway', 'stage'].map(k => by(7)[k]), ['Opponent 7', 'home', null], 'a league game: no stage');
    assert.deepEqual(['opponent', 'homeAway', 'stage'].map(k => by(8)[k]), ['Opponent 8', 'away', null]);
    assert.deepEqual(['opponent', 'homeAway', 'stage'].map(k => by(9, 'uefa.champions')[k]), ['Opponent 9', 'home', 'Semifinals - 1st Leg']);
    assert.deepEqual(['opponent', 'homeAway', 'stage'].map(k => by(10, 'eng.fa')[k]), ['Opponent 10', null, 'Final']);
    for (const e of out.events) assert.notEqual(e.opponent, 'Arsenal', 'never the followed team\'s own name');
});

test('1.4.0 (C-Z): a card the follow\'s side is not known on has no opponent and no ground; a card\'s own stage is kept', async () => {
    const g = card('espn:soccer/eng.1:c77', NOW + 2 * H, 'scheduled', { stage: '3rd Test' });
    const out = arsenal(await banners({ schedule: [], games: [g], matches: { [g.id]: [{ name: 'Arsenal', competitor: null }] } }));
    const e = out.events.find(x => x.id === g.id);
    assert.equal(e.opponent, null);
    assert.equal(e.homeAway, null);
    assert.equal(e.stage, '3rd Test');
});

test('1.4.0 (C-Z): a card with the follow\'s side known names the other side, its ground unknown without the schedule', async () => {
    const g = card('espn:soccer/eng.1:c78', NOW + 2 * H, 'scheduled');
    const out = arsenal(await banners({ schedule: [], games: [g], matches: { [g.id]: [{ name: 'Arsenal', competitor: 0 }] } }));
    const e = out.events.find(x => x.id === g.id);
    assert.deepEqual([e.opponent, e.homeAway, e.stage], ['Brentford', null, null]);
});

test('1.4.0 (C-Z): an F1 driver\'s events carry opponent, homeAway and stage as null', async () => {
    const out = await banners();
    const f1 = out.banners.find(b => b.follow.name === 'Oscar Piastri');
    assert.ok(f1.events.length);
    for (const e of f1.events) assert.deepEqual([e.opponent, e.homeAway, e.stage], [null, null, null]);
});

test('1.4.0 (D3): the stage in ESPN\'s words, by league; never markup or a URL', () => {
    const { stageOf, homeAwayOf } = load('services/sportStage.mts');
    assert.equal(stageOf({ week: { number: 20 } }, {}, 'australian-football/afl'), 'Round 20');
    assert.equal(stageOf({ week: { number: 5 }, seasonType: { type: 2 } }, {}, 'football/nfl'), 'Week 5');
    assert.equal(stageOf({ week: { number: 2 }, seasonType: { type: 3 } }, {}, 'football/nfl'), 'Divisional Round');
    assert.equal(stageOf({ week: { number: 1 }, seasonType: { type: 1 } }, {}, 'football/nfl'), null, 'preseason: none');
    assert.equal(stageOf({}, { description: '3rd Test' }, 'cricket/8044'), '3rd Test');
    assert.equal(stageOf({ seasonType: { name: '2026-27 English Premier League' } }, {}, 'soccer/eng.1'), null);
    assert.equal(stageOf({ seasonType: { name: 'Round of 16' } }, {}, 'soccer/uefa.champions'), 'Round of 16');
    assert.equal(stageOf({}, { notes: [{ headline: 'https://evil.example/x' }, { headline: 'Grand Final' }] }, 'australian-football/afl'), 'Grand Final');
    assert.equal(homeAwayOf({ neutralSite: true }, { homeAway: 'home' }), null);
    assert.equal(homeAwayOf({}, { homeAway: 'away' }), 'away');
    assert.equal(homeAwayOf({}, {}), null);
});

test('a season ESPN calls final is the finals, whatever its number (the NRL\'s is type 2), on a card and in a banner', () => {
    const { stageOf } = load('services/sportStage.mts'), { normalize } = load('services/sportsScoresEspn.mts');
    const nrl = path.join(__dirname, 'fixtures/espn/league/nrl-scoreboard.json'), board = () => JSON.parse(fs.readFileSync(nrl, 'utf8')), stage = json => normalize(json, 'NRL', 'rugby-league/3')[0].stage;
    assert.equal(stage(board()), 'Finals week 4'); // the grand final
    const quiet = board(); quiet.events[0].season = { year: 2026, type: 2 }; // the event does not say, the scoreboard does
    assert.equal(stage(quiet), 'Finals week 4');
    const before = board(); before.events[0].season = { year: 2026, type: 4 }; // of another part of the season than the scoreboard's
    assert.equal(stage(before), 'Round 4');
    // a team's schedule: the name alone
    assert.equal(stageOf({ week: { number: 4 }, seasonType: { type: 2, name: '2026 FINAL NRL' } }, {}, 'rugby-league/3'), 'Finals week 4');
    assert.equal(stageOf({ week: { number: 4 }, seasonType: { type: 2, name: 'Regular Season' }, season: { year: 2026 } }, {}, 'australian-football/afl'), 'Round 4');
});

test('#565: the board’s season is this event’s only when it is of the same year', () => {
    const { normalize } = load('services/sportsScoresEspn.mts');
    const nrl = path.join(__dirname, 'fixtures/espn/league/nrl-scoreboard.json'), stage = year => {
        const board = JSON.parse(fs.readFileSync(nrl, 'utf8'));
        board.events[0].season = { year: 2026, type: 2 };
        for (const of of [board.season, board.leagues?.[0]?.season]) if (of) of.year = year;
        return normalize(board, 'NRL', 'rugby-league/3')[0].stage;
    };
    assert.equal(stage(2026), 'Finals week 4');
    assert.equal(stage(2025), 'Round 4', 'last year’s finals say nothing of this game');
});

test('1.4.0 (C-O additive): a scoreboard game carries its stage on its card, absent when ESPN gives none', () => {
    const { normalize } = load('services/sportsScoresEspn.mts');
    const ev = (extra) => ({ id: 'e1', date: '2026-12-08T10:00Z', ...extra, competitions: [{ id: '501', date: '2026-12-08T10:00Z', status: { type: { state: 'pre' } },
        competitors: [{ homeAway: 'home', team: { id: '1', displayName: 'Collingwood' } }, { homeAway: 'away', team: { id: '2', displayName: 'North Melbourne' } }] }] });
    const [a] = normalize({ events: [ev({ week: { number: 20 } })] }, 'AFL', 'australian-football/afl');
    assert.equal(a.stage, 'Round 20');
    const [b] = normalize({ events: [ev({})] }, 'AFL', 'australian-football/afl');
    assert.equal('stage' in b, false);
});

// ---- Codex round 1 on 1.4.0 ------------------------------------------------------------------------------------------

test('Codex r1 1.4.0 (medium): a card in the other order than the schedule keeps the follow\'s ground, matched by team id', async () => {
    const ahead = schedEvent(7, NOW + 10 * DAY, { state: 'pre' }); // Arsenal home (schedule: Arsenal first)
    const g = { ...card(id(7), NOW + 10 * DAY, 'scheduled'),
        competitors: [{ id: '907', name: 'Opponent 7', logo: null }, { id: '359', name: 'Arsenal', logo: '/api/logo/ars' }] };
    for (const competitor of [1, null]) {
        const out = arsenal(await banners({ schedule: [...sixFinals().slice(0, 6), ahead], games: [g], matches: { [g.id]: [{ name: 'Arsenal', competitor }] } }));
        const e = out.events.find(x => x.id === g.id);
        assert.deepEqual([e.opponent, e.homeAway], ['Opponent 7', 'home'], `card side ${competitor}`);
    }
});

test('Codex r1 1.4.0 (medium): a scoreboard\'s week at its root names the NFL week and postseason round on its cards', () => {
    const { normalize } = load('services/sportsScoresEspn.mts');
    const game = { id: 'e1', date: '2026-12-08T10:00Z', competitions: [{ id: '601', date: '2026-12-08T10:00Z', status: { type: { state: 'pre' } },
        competitors: [{ homeAway: 'home', team: { id: '9', displayName: 'Green Bay Packers' } }, { homeAway: 'away', team: { id: '3', displayName: 'Chicago Bears' } }] }] };
    assert.equal(normalize({ week: { number: 8 }, season: { type: 2 }, events: [game] }, 'NFL', 'football/nfl')[0].stage, 'Week 8');
    assert.equal(normalize({ week: { number: 1 }, season: { type: 3 }, events: [game] }, 'NFL', 'football/nfl')[0].stage, 'Wild Card');
    assert.equal(normalize({ week: { number: 1 }, season: { type: 3 }, events: [{ ...game, week: { number: 5 } }] }, 'NFL', 'football/nfl')[0].stage,
        'Super Bowl', 'the event\'s own week first');
});

test('Codex r1 1.4.0 (medium, low): whole knockout round names; no address of any form', () => {
    const { stageOf } = load('services/sportStage.mts');
    for (const name of ['Semifinals', 'Quarterfinals', 'Quarter-finals', 'Finals', 'Final', 'Round of 16', 'Playoffs'])
        assert.equal(stageOf({ seasonType: { name } }, {}, 'soccer/uefa.champions'), name, name);
    assert.equal(stageOf({ seasonType: { name: 'Regular Season' } }, {}, 'soccer/eng.1'), null);
    for (const headline of ['//espn.com/nfl/', 'see espn.com/x', 'www.espn.com'])
        assert.equal(stageOf({}, { notes: [{ headline }] }, 'football/nfl'), null, headline);
});

test('Codex fix check 1.4.0 (medium): with only the follow matched by id, sides align; nothing moves across by position', async () => {
    const won = schedEvent(6, NOW - 3 * DAY, { home: 1, away: 1, winner: true }); // Arsenal home, won on penalties
    won.competitions[0].competitors[1].team = { displayName: 'Opponent Six FC', abbreviation: 'OP6' }; // no id, another name
    const g = { ...card(id(6), NOW - 3 * DAY, 'finished', { scores: ['1', '1'] }),
        competitors: [{ id: '906', name: 'Opponent 6', logo: '/api/logo/op6' }, { id: '359', name: 'Arsenal', logo: '/api/logo/ars' }] };
    for (const competitor of [1, null]) {
        const out = arsenal(await banners({ schedule: [...sixFinals().slice(0, 5), won], games: [g], matches: { [g.id]: [{ name: 'Arsenal', competitor }] } }));
        const e = out.events.find(x => x.id === g.id);
        assert.deepEqual([e.opponent, e.homeAway, e.result, e.logo], ['Opponent 6', 'home', 'W', '/api/logo/op6'], `card side ${competitor}`);
    }
});

test('Codex fix check 1.4.0 (low): an address of any suffix is no stage, and the next source still names it', () => {
    const { stageOf } = load('services/sportStage.mts');
    assert.equal(stageOf({ week: { number: 5 }, seasonType: { type: 2 } }, { notes: [{ headline: 'scores.example.dev/playoffs' }] }, 'football/nfl'), 'Week 5');
    assert.equal(stageOf({}, { notes: [{ headline: 'see example.dev' }, { headline: 'Grand Final' }] }, 'australian-football/afl'), 'Grand Final');
});

test('Codex fix check 2, 1.4.0 (medium): a conflicting opponent id gets nothing from the schedule; the follow keeps its ground', async () => {
    const won = schedEvent(6, NOW - 3 * DAY, { home: 1, away: 1, winner: true }); // Arsenal home v Opponent 6 (id 906)
    const g = { ...card(id(6), NOW - 3 * DAY, 'finished', { scores: ['1', '1'] }),
        competitors: [{ id: '555', name: 'Someone Else', logo: null }, { id: '359', name: 'Arsenal', logo: '/api/logo/ars' }] };
    const out = arsenal(await banners({ schedule: [...sixFinals().slice(0, 5), won], games: [g], matches: { [g.id]: [{ name: 'Arsenal', competitor: null }] } }));
    const e = out.events.find(x => x.id === g.id);
    assert.deepEqual([e.opponent, e.homeAway, e.logo, e.short], ['Someone Else', 'home', null, 'Someone Else']);
    assert.notEqual(e.result, 'L', 'never the other match\'s winner on the wrong side');
});

test('Codex fix check 2, 1.4.0 (low): an IP or a host in any script is no stage; the next source names it', () => {
    const { stageOf } = load('services/sportStage.mts');
    for (const headline of ['192.0.2.1/playoffs', 'scores.公司/playoffs', '10.0.0.1'])
        assert.equal(stageOf({ week: { number: 5 }, seasonType: { type: 2 } }, { notes: [{ headline }] }, 'football/nfl'), 'Week 5', headline);
});

test('Codex fix check 3, 1.4.0: with the opponent ids in conflict the card\'s scores decide; no IPv6 or wide-dot host is a stage', async () => {
    const won = schedEvent(6, NOW - 3 * DAY, { home: 1, away: 1, winner: true });
    const g = { ...card(id(6), NOW - 3 * DAY, 'finished', { scores: ['1', '1'] }),
        competitors: [{ id: '555', name: 'Someone Else', logo: null }, { id: '359', name: 'Arsenal', logo: '/api/logo/ars' }] };
    const out = arsenal(await banners({ schedule: [...sixFinals().slice(0, 5), won], games: [g], matches: { [g.id]: [{ name: 'Arsenal', competitor: null }] } }));
    assert.equal(out.events.find(x => x.id === g.id).result, 'D');
    const { stageOf } = load('services/sportStage.mts');
    for (const headline of ['[2001:db8::1]', '2001:db8::1', 'scores。公司', 'scores．com'])
        assert.equal(stageOf({ week: { number: 5 }, seasonType: { type: 2 } }, { notes: [{ headline }] }, 'football/nfl'), 'Week 5', headline);
});

// 1.4.3 item 19 (Mark, on 1.4.2): a banner game weeks ahead (no card, not in the catalogue) answered Record with "Not yet".
test('1.4.3 item 19: a team schedule\'s game weeks ahead is recordable, and scheduleGame finds it for the rule', async () => {
    const far = schedEvent(8, NOW + 20 * DAY, { state: 'pre' });
    far.competitions[0].id = '7408'; // an ESPN game id (a C-R card id's form)
    const farId = 'espn:soccer/eng.1:7408';
    const out = arsenal(await banners({ schedule: [...sixFinals(), far] }));
    const e = out.events.find(x => x.id === farId);
    assert.ok(e, 'listed on the banner');
    assert.equal(e.recordable, true);
    assert.equal(e.name, 'Arsenal v Opponent 8');
    const { scheduleGame } = load('services/sportFrontBanners.mts');
    const s = sources({ schedule: [...sixFinals(), far] });
    assert.deepEqual(await scheduleGame({ userId: 1, gameId: farId, now: NOW, sources: s }),
        { id: farId, league: 'EPL', start: NOW + 20 * DAY, status: 'scheduled', title: 'Arsenal v Opponent 8' });
    const final = schedEvent(1, NOW - 40 * DAY, { home: 3, away: 0 });
    final.competitions[0].id = '7401';
    assert.equal((await scheduleGame({ userId: 1, gameId: 'espn:soccer/eng.1:7401', now: NOW, sources: sources({ schedule: [final, far] }) })).status,
        'finished', 'a final says so (the rule refuses it)');
    assert.equal(await scheduleGame({ userId: 1, gameId: 'espn:soccer/eng.1:7499', now: NOW, sources: s }), null, 'not in a followed team\'s schedule');
    assert.equal(await scheduleGame({ userId: 1, gameId: farId, now: NOW, sources: { ...s, follows: () => prefs({ sports: [] }) } }), null, 'no followed team');
});

// Codex round 2 on 1.4.3 (medium): scheduleGame read each followed team's schedule in turn, each a cold read of up to
// seconds. Now cached schedules first, then at most four reads at once inside one deadline; a deadline that cuts the
// check short is a retryable error, never "not listed".
test('Codex round 2: scheduleGame reads cached schedules first, then at most four at once, within one deadline', async () => {
    const { scheduleGame } = load('services/sportFrontBanners.mts');
    const far = schedEvent(8, NOW + 20 * DAY, { state: 'pre' });
    far.competitions[0].id = '7408';
    const farId = 'espn:soccer/eng.1:7408';
    const teams = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'];
    const follows = () => ({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams }] });
    const race = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('no answer within 3 s')), 3000))]);
    // cold: the game is in T8's schedule; every read takes 40 ms
    let open = 0, most = 0, cold = 0;
    const slow = { ...sources(), follows, schedule: async (leagues, name, opts) => {
        if (opts?.cachedOnly) return null;
        cold++; open++; most = Math.max(most, open);
        await new Promise(r => setTimeout(r, 40));
        open--;
        return scheduleAnswer(name === 'T8' ? [far] : sixFinals());
    } };
    assert.equal((await race(scheduleGame({ userId: 1, gameId: farId, now: NOW, sources: slow })))?.id, farId);
    assert.ok(most > 1 && most <= 4, `reads at once: ${most}`);
    // cached: found without a read
    cold = 0;
    const cached = { ...slow, schedule: async (leagues, name, opts) => (opts?.cachedOnly ? (name === 'T5' ? scheduleAnswer([far]) : null) : (cold++, null)) };
    assert.equal((await race(scheduleGame({ userId: 1, gameId: farId, now: NOW, sources: cached })))?.id, farId);
    assert.equal(cold, 0, 'no read when a cached schedule lists it');
    // a read the deadline cuts short: retryable, never "not listed"
    const stuck = { ...slow, schedule: (leagues, name, opts) => (opts?.cachedOnly ? null
        : new Promise(r => setTimeout(() => r(name === 'T3' ? null : scheduleAnswer(sixFinals())), name === 'T3' ? opts?.waitMs ?? 5000 : 5))) };
    await assert.rejects(race(scheduleGame({ userId: 1, gameId: farId, now: NOW, sources: stuck, deadlineMs: 100 })), (err) => err.code === 'SCHEDULE_PENDING');
    // every schedule answered, none lists it: not listed
    assert.equal(await race(scheduleGame({ userId: 1, gameId: farId, now: NOW, sources: { ...slow, schedule: async (l, n, o) => (o?.cachedOnly ? null : scheduleAnswer(sixFinals())) } })), null);
});

// 1.6.1 (CI flake on 15d67316): a read given the rest of the deadline answers null when its wait runs out, but a
// timer may fire a millisecond or two before Date.now() reaches the deadline. That null was read as "answered, not
// listed" (a refused rule) instead of retryable.
test('1.6.1: a read whose wait runs out a little early is still a cut-short check, never "not listed"', async () => {
    const { scheduleGame } = load('services/sportFrontBanners.mts');
    const follows = () => ({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['T1', 'T2'] }] });
    const early = { ...sources(), follows, schedule: (leagues, name, opts) => (opts?.cachedOnly ? null
        : new Promise(r => setTimeout(() => r(name === 'T2' ? null : scheduleAnswer(sixFinals())),
            name === 'T2' ? Math.max(0, (opts?.waitMs ?? 0) - 3) : 5))) };
    await assert.rejects(scheduleGame({ userId: 1, gameId: 'espn:soccer/eng.1:7408', now: NOW, sources: early, deadlineMs: 100 }),
        (err) => err.code === 'SCHEDULE_PENDING');
});

// #377: a read ESPN failed at once (no deadline involved) was taken as "answered, not listed", so Record on a game weeks
// ahead was refused as unknown (400). It is retryable, as is a football read that came without its games ahead.
test('#377: a schedule ESPN fails to answer, or answers without the games ahead, is retryable, never "not listed"', async () => {
    const mod = load('services/sportFrontBanners.mts'), fixtures = load('services/sportsFixtures.mts');
    const saved = { enabled: fixtures.stubs.enabled, teamsOf: fixtures.stubs.teamsOf, get: mod.fetcher.get };
    fixtures.stubs.enabled = () => true;
    fixtures.stubs.teamsOf = (league) => (league === 'EPL' ? [{ id: '359', displayName: 'Arsenal', name: 'Arsenal' }] : []);
    const far = schedEvent(8, NOW + 20 * DAY, { state: 'pre' });
    far.id = '7408';
    far.competitions[0].id = '7408';
    far.league = { slug: 'eng.1' };
    const farId = 'espn:soccer/eng.1:7408';
    const { schedule, ...rest } = sources(); // the real team schedule source, over the fetcher seam
    const follows = (teams) => () => ({ spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams }] });
    const ask = (gameId, now = NOW, teams = ['Arsenal']) => mod.scheduleGame({ userId: 1, gameId, now, sources: { ...rest, follows: follows(teams) } });
    const pending = (err) => err.code === 'SCHEDULE_PENDING';
    try {
        mod.reset();
        mod.fetcher.get = async () => ({ ok: false, error: 'HTTP 503' });
        await assert.rejects(ask(farId), pending, 'ESPN failed at once');
        mod.fetcher.get = async (url) => (url.includes('fixture=true') ? { ok: false, error: 'HTTP 503' } : { ok: true, json: { events: [] } });
        await assert.rejects(ask(farId), pending, 'the games ahead unread');
        // ESPN is back: found soon after, not once the partial read is an hour old (a stale entry answers once more
        // while its refresh lands)
        mod.fetcher.get = async (url) => ({ ok: true, json: { events: url.includes('fixture=true') ? [far] : [] } });
        const soon = NOW + 2 * 60000;
        await ask(farId, soon).catch(() => null);
        await new Promise(r => setTimeout(r, 20));
        assert.equal((await ask(farId, soon))?.id, farId);
        // Codex round 1: an hour on, ESPN fails again: the old answer still finds what it lists, and refuses nothing
        mod.fetcher.get = async () => ({ ok: false, error: 'HTTP 503' });
        const late = soon + 2 * 3600000;
        assert.equal((await ask(farId, late))?.id, farId);
        await assert.rejects(ask('espn:soccer/eng.1:7499', late), pending, 'a stale answer is no "not listed"');
        // everything read in full: not listed is not listed, also beside a follow no roster holds
        assert.equal(await ask('espn:soccer/eng.1:7499', soon, ['Arsenal', 'Nobody Rovers']), null);
    } finally { Object.assign(fixtures.stubs, { enabled: saved.enabled, teamsOf: saved.teamsOf }); mod.fetcher.get = saved.get; mod.reset(); }
});

// #380 (1043, Codex round 1 high on Apple 1.4.2): a game ahead with no recording says whether Record can make its rule
// (the catalogue holds it) and the rule it has; any other event carries neither.
test('#380: a game ahead says whether Record can save its rule, and the rule it has', () => {
    const { finish, watchIndex } = load('services/sportFrontBanners.mts');
    const ev = (n, start, status, extra = {}) => ({ id: `espn:soccer/eng.1:${n}`, name: 'Arsenal v Brentford', start, end: null, status,
        sessions: [], ...extra, match: { id: `espn:soccer/eng.1:${n}`, start, end: null, status, names: [] } });
    const events = [ev(901, NOW + DAY, 'scheduled'), ev(902, NOW + 2 * DAY, 'scheduled'), ev(903, NOW + 3 * DAY, 'scheduled'),
        ev(904, NOW + 4 * DAY, 'scheduled', { recording: { scheduleId: 7, status: 'scheduled', ruleId: null } }), ev(905, NOW - DAY, 'finished')];
    const known = new Set(['espn:soccer/eng.1:901', 'espn:soccer/eng.1:903', 'espn:soccer/eng.1:904', 'espn:soccer/eng.1:905']);
    const out = finish({ name: 'Arsenal' }, { events, ladder: null }, { spoilerFree: false, watches: watchIndex([]), now: NOW, schedules: [],
        catalog: (gid) => (known.has(gid) ? { start: 0 } : null), catalogNames: () => [], catalogWords: () => [],
        gameRules: new Map([['espn:soccer/eng.1:903', { id: 12, waiting: true }]]) });
    const by = (n) => out.events.find(e => e.id === `espn:soccer/eng.1:${n}`);
    assert.deepEqual([by(901).recordable, 'gameRule' in by(901)], [true, false]);
    assert.equal(by(902).recordable, false, 'not in the catalogue: the rule could not be saved');
    assert.deepEqual(by(903).gameRule, { id: 12, waiting: true });
    assert.deepEqual(['recordable' in by(904), 'gameRule' in by(904)], [false, false], 'it has its recording');
    assert.deepEqual(['recordable' in by(905), 'gameRule' in by(905)], [false, false], 'over');
    // a cached schedule still listing a game the collector says is off: not recordable (fix check, medium)
    // 1.4.3 item 19: a game only the team schedule lists (no card) is recordable too: its rule waits for the catalogue
    const listed = (n, start) => { const e = ev(n, start, 'scheduled'); e.match = { ...e.match, card: null, fromSchedule: true }; return e; };
    const ahead = finish({ name: 'Arsenal' }, { events: [listed(906, NOW + 20 * DAY)], ladder: null }, { spoilerFree: false,
        watches: watchIndex([]), now: NOW, schedules: [], catalog: () => null, catalogNames: () => [], catalogWords: () => [],
        gameRules: new Map(), gameClosed: () => false });
    assert.equal(ahead.events[0].recordable, true);
    const aheadOff = finish({ name: 'Arsenal' }, { events: [listed(906, NOW + 20 * DAY)], ladder: null }, { spoilerFree: false,
        watches: watchIndex([]), now: NOW, schedules: [], catalog: () => null, catalogNames: () => [], catalogWords: () => [],
        gameRules: new Map(), gameClosed: () => true });
    assert.equal(aheadOff.events[0].recordable, false, 'the collector says it is off');
    const off = finish({ name: 'Arsenal' }, { events: [ev(901, NOW + DAY, 'scheduled')], ladder: null }, { spoilerFree: false,
        watches: watchIndex([]), now: NOW, schedules: [], catalog: () => ({ start: 0 }), catalogNames: () => [], catalogWords: () => [],
        gameRules: new Map(), gameClosed: () => true });
    assert.equal(off.events[0].recordable, false);
});

// ---- Codex round 2 on 1.19.0 -------------------------------------------------------------------------------------------

// medium: the banner's team-schedule parser took `logo || logos[0]`, so a schedule-only opponent kept the default crest
// though ESPN sent its dark-background variant (#425). Fails before the fix: the event's logo is the default one.
test('Codex R2 #425: a schedule-only opponent with both ESPN variants shows the dark one', async () => {
    const events = sixFinals();
    const last = events[events.length - 1];
    last.competitions[0].competitors[1].team = { ...opp(9), logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/default.png',
        logos: [{ href: 'https://a.espncdn.com/i/teamlogos/soccer/500/default.png', rel: ['full', 'default'] },
            { href: 'https://a.espncdn.com/i/teamlogos/soccer/500-dark/darkcrst.png', rel: ['full', 'dark'] }] };
    const out = arsenal(await banners({ schedule: events }));
    const e = out.events.find(x => typeof x.name === 'string' && x.name.includes('Opponent 9'));
    assert.ok(e, JSON.stringify(out.events.map(x => x.name)));
    assert.equal(e.logo, '/api/logo/crst.png', 'the dark variant (the stub keeps the last 8 characters)');
});
