const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #198 (D-41 point 11): "Record every game" on a followed team: a 'team' rule records the team's games from the fixture
// (the collector's cards), each on the channel the guide airs it on, never a replay, only in the leagues of the sport
// its maker follows; Recordings shows who set it. The old code has no 'team' rules.
const sandbox = serverSandbox('team-rule');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const load = p => require(path.join(sandbox, 'server', p));
let copies = 0;
/** A module with fresh state, as at the server's start: a loaded .mts can't be forgotten, so its file is copied beside it. */
function secondCopy(rel) {
    const copy = rel.replace(/\.mts$/, `-${++copies}.mts`);
    fs.copyFileSync(path.join(sandbox, 'server', rel), path.join(sandbox, 'server', copy));
    return load(copy);
}
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sportsEvents = load('services/sportsEvents.mts');
const dashboard = load('services/sportsDashboard.mts');
const prefs = load('services/sportPagePrefs.mts');
const { scheduled, initSchema } = load('db/recordingsDb.mts');

const H = 60 * 60 * 1000;
const NOW = Date.now();
let source, server, base, token, user;

const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = (id, league, start, a, b) => ({ id, league, start, end: null, title: `${a} v ${b}`, session: null, circuit: null, format: null,
    competitors: [side(a), side(b)], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } });

before(async () => {
    initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    item.run(`${source.id}:pos_1`, source.id, 'pos_1', 'Fox Footy', 1, 'ff', 'ff', 'http://provider.invalid/1.ts');
    item.run(`${source.id}:pos_2`, source.id, 'pos_2', 'Fox Footy 2', 2, 'ff2', 'ff2', 'http://provider.invalid/2.ts');
    const prog = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const sport = '["Sport"]';
    prog.run('ff', source.id, NOW + 2 * H, NOW + 5 * H, 'AFL: Collingwood v Carlton', sport, 8, null);
    prog.run('ff', source.id, NOW + 30 * H, NOW + 33 * H, 'AFL Replay: Collingwood v Carlton', sport, 1, null);
    prog.run('ff', source.id, NOW + 40 * H, NOW + 43 * H, 'AFLW: Collingwood v Carlton', sport, 8, null);
    prog.run('ff', source.id, NOW + 60 * H, NOW + 63 * H, 'AFL: Richmond v Geelong', sport, 8, null);

    user = await db.users.create({ username: 'mark', role: 'admin' });
    token = auth.generateToken(user);
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    const store = dashboard.store();
    store.ingest([game('espn:australian-football/afl:1', 'AFL', NOW + 2 * H + 10 * 60000, 'Collingwood', 'Carlton'),
        game('espn:australian-football/afl:2', 'AFL', NOW + 50 * H, 'Collingwood', 'Essendon'), // no airing in the guide yet
        game('espn:australian-football/afl:3', 'AFL', NOW + 60 * H, 'Richmond', 'Geelong'),
        game('aflw:9', 'AFLW', NOW + 40 * H, 'Collingwood', 'Carlton'), // a league the maker does not follow
        game('espn:australian-football/afl:5', 'AFL', NOW + 20 * H, 'Hawthorn', 'Geelong'),
        game('aflw:10', 'AFLW', NOW + 20 * H + 30 * 60000, 'Hawthorn', 'Geelong')], NOW - 1000);

    const app = express();
    app.use(express.json());
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sportsEvents.shutdown(); } catch { /* never started */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

async function call(method, route, body) {
    const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch { /* none */ }
    return { status: res.status, body: json };
}

test('#198: a team rule needs a catalogue sport', async () => {
    assert.equal((await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Collingwood' })).status, 400);
    assert.equal((await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Collingwood', sport: 'Quidditch' })).status, 400);
});

test('#198: "Record every game" records the team\'s fixture games on their airing, never a replay, only in the maker\'s leagues', async () => {
    const made = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Collingwood', sport: 'australian football' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.kind, made.body.match, made.body.sport, made.body.createdByName], ['team', 'Collingwood', 'Australian football', 'mark']);
    assert.equal(made.body.scheduled, 1, 'the game with an airing; the one not yet in the guide waits for a later evaluation');
    const mine = scheduled.listUpcoming().filter(s => s.rule_id === made.body.id);
    assert.deepEqual(mine.map(s => [s.title, s.channel_name, s.program_start]), [['Collingwood v Carlton', 'Fox Footy', NOW + 2 * H]],
        'never the replay, nor the AFLW game (a league the maker does not follow), nor another team\'s');
    assert.equal(mine[0].sport_game_id, 'espn:australian-football/afl:1', '#217: linked to its game, so it records until the game ends');
    // again: nothing more
    assert.equal((await call('POST', '/api/recordings/rules', { kind: 'team', match: 'collingwood', sport: 'Australian football' })).body.scheduled, 0);
    // once the maker follows AFLW too, its game is recorded
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL', 'AFLW'], teams: ['Collingwood'] }] });
    sportsEvents.reset(); // the guide's event list is rebuilt in the background after a follow change; here, at once
    await load('services/recordingRules.mts').evaluate();
    assert.deepEqual(scheduled.listUpcoming().filter(s => s.rule_id === made.body.id).map(s => s.program_start).sort((a, b) => a - b),
        [NOW + 2 * H, NOW + 40 * H]);
});

// 0416 (0415 Codex round 1, high): team rules paired schedules by title, so one game's schedule could be taken over by
// another game of the same name (here when the guide drops the AFL airing as the AFLW one appears): moved to the other
// game's time but left on the first game's channel.
test('0416: a game of the same name in another league never takes over a schedule: each game its own, on its own channel', async () => {
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL', 'AFLW'], teams: ['Collingwood', 'Sydney'] }] });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff', source.id, NOW + 26 * H, NOW + 29 * H, 'AFL: Sydney v Fremantle', '["Sport"]', 8, null);
    dashboard.store().ingest([game('espn:australian-football/afl:7', 'AFL', NOW + 26 * H, 'Sydney', 'Fremantle'),
        game('aflw:11', 'AFLW', NOW + 27 * H, 'Sydney', 'Fremantle')], NOW);
    sportsEvents.reset();
    const made = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney', sport: 'Australian football' });
    assert.equal(made.status, 201);
    const rows = () => scheduled.listUpcoming().filter(s => s.rule_id === made.body.id).map(s => [s.channel_name, s.program_start]).sort((x, y) => x[1] - y[1]);
    assert.deepEqual(rows(), [['Fox Footy', NOW + 26 * H]]);
    // the guide drops the AFL airing; the AFLW game's appears on another channel an hour later
    d.prepare(`DELETE FROM epg_programs WHERE title = 'AFL: Sydney v Fremantle'`).run();
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff2', source.id, NOW + 27 * H, NOW + 30 * H, 'AFLW: Sydney v Fremantle', '["Sport"]', 8, null);
    sportsEvents.reset();
    await load('services/recordingRules.mts').evaluate();
    assert.deepEqual(rows(), [['Fox Footy', NOW + 26 * H], ['Fox Footy 2', NOW + 27 * H]], 'the AFL schedule stays; the AFLW game gets its own');
});

// 0417 (0416 Codex round 2, high): a game on two channels whose coverage starts at different times is one guide event with
// the widest bounds: once one channel's coverage had begun, the rule dropped the game, never recording the other airing.
test('0417: a game whose coverage has begun on one channel is recorded on another channel\'s airing still to come, on its own times', async () => {
    const d = sqlite.getDb();
    const ins = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run('ff', source.id, NOW - 30 * 60000, NOW + 3 * H, 'AFL: Brisbane v Adelaide', '["Sport"]', 8, null);
    ins.run('ff2', source.id, NOW + 10 * 60000, NOW + 3 * H + 30 * 60000, 'AFL: Brisbane v Adelaide', '["Sport"]', 8, null);
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL', 'AFLW'], teams: ['Brisbane'] }] });
    dashboard.store().ingest([game('espn:australian-football/afl:8', 'AFL', NOW + 10 * 60000, 'Brisbane', 'Adelaide')], NOW);
    sportsEvents.reset();
    const made = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Brisbane', sport: 'Australian football' });
    assert.equal(made.status, 201);
    assert.deepEqual(scheduled.listUpcoming().filter(s => s.rule_id === made.body.id).map(s => [s.channel_name, s.program_start, s.program_end]),
        [['Fox Footy 2', NOW + 10 * 60000, NOW + 3 * H + 30 * 60000]]);
});

// #217 (C-M): a schedule made from a sport card names its game (`gameId`) and then ends with it; rows say how they end.
test('#217: POST /schedule with gameId links the schedule to its game; listed rows say endsWith', async () => {
    const made = await call('POST', '/api/recordings/schedule', { sourceId: source.id, channelItemId: 'pos_2', channelName: 'Fox Footy 2',
        title: 'Saturday Night Footy', programStart: NOW + 20 * H, programEnd: NOW + 23 * H, gameId: 'espn:australian-football/afl:5' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.endsWith, 'event');
    assert.equal(made.body.stopsAt, NOW + 23 * H + made.body.post_buffer_min * 60000, 'stopsAt: the guide end + post-padding until the game runs past it');
    assert.ok(!('sport_game_id' in made.body) && !('event_stop' in made.body), 'internal columns are not answered');
    assert.equal(scheduled.getById(made.body.id).sport_game_id, 'espn:australian-football/afl:5');
    const plain = await call('POST', '/api/recordings/schedule', { sourceId: source.id, channelItemId: 'pos_2', title: 'The Late Show',
        programStart: NOW + 26 * H, programEnd: NOW + 27 * H });
    assert.equal(plain.body.endsWith, 'guide');
    const listed = (await call('GET', '/api/recordings/scheduled')).body;
    assert.deepEqual([made.body.id, plain.body.id].map(id => listed.find(r => r.id === id)?.endsWith), ['event', 'guide']);
    assert.ok(listed.every(r => r.endsWith === 'event' || r.endsWith === 'guide'));
});

// #234 (Mark, 4 Nov): Record on a game the guide does not list yet (Monday's Cardinals game) did nothing. A 'game' rule
// holds that one game and schedules it once a listing joins it, as "Record every game" does; then it is spent.
test('#234: a game rule waits for its game\'s listing, then schedules that game alone; spent a day and a half after it', async () => {
    const rules = load('services/recordingRules.mts');
    const id = 'espn:australian-football/afl:2'; // Collingwood v Essendon: no airing in the guide yet
    assert.equal((await call('POST', '/api/recordings/rules', { kind: 'game', gameId: 'espn:x/y:not-a-number' })).status, 400);
    assert.equal((await call('POST', '/api/recordings/rules', { kind: 'game', gameId: 'espn:australian-football/afl:999' })).status, 400, 'an unknown game');
    const made = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: id });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.kind, made.body.match, made.body.gameId, made.body.sport, made.body.scheduled],
        ['game', 'Collingwood v Essendon', id, 'Australian football', 0], 'nothing to record yet: no listing');
    // #380 (Apple 1.4.2): the rule names its game's time, so the app's Coming up lists it as "Waiting for a channel"
    assert.equal(made.body.gameStart, NOW + 50 * H);
    assert.equal(made.body.gameEnd, null, 'the catalogue has no end for it');
    const listed = (await call('GET', '/api/recordings/rules')).body.find(r => r.id === made.body.id);
    assert.deepEqual([listed.gameStart, listed.gameEnd, listed.upcoming, listed.waiting], [NOW + 50 * H, null, 0, true]);
    assert.equal(made.body.waiting, true, 'waiting for its listing');
    assert.ok((await call('GET', '/api/recordings/rules')).body.filter(r => r.kind !== 'game').every(r => !('gameStart' in r)),
        'only a game rule carries it');
    // the guide lists it
    sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff2', source.id, NOW + 50 * H, NOW + 53 * H, 'AFL: Collingwood v Essendon', '["Sport"]', 8, null);
    sportsEvents.reset();
    await rules.evaluate();
    // that one game, on its listing (by this rule, or by an earlier "Record every Collingwood game" rule: never twice)
    const mine = scheduled.listUpcoming().filter(s => s.sport_game_id === id);
    assert.deepEqual(mine.map(s => [s.title, s.channel_name, s.program_start]), [['Collingwood v Essendon', 'Fox Footy 2', NOW + 50 * H]]);
    await rules.evaluate();
    assert.equal(scheduled.listUpcoming().filter(s => s.sport_game_id === id).length, 1, 'once');
    assert.equal(rules.get(made.body.id).waiting, false, 'scheduled: no longer waiting');
    // a day and a half after the game it is spent: the rule goes, the recording stays
    await rules.evaluate({ now: NOW + 50 * H + 37 * H });
    assert.equal(rules.get(made.body.id), null);
    assert.ok(scheduled.getById(mine[0].id), 'its schedule stays');
});

// #234 (0465 Codex round 1): high, a one-game rule joined listings against that game alone, so a later same-team game's
// listing inside its window was taken for it (the full catalogue's matcher gives it to the later game); medium, game
// rules were told apart by their display text, so one game could gather several rules.
test('#234: a game rule joins against the whole catalogue (never a later same-team game\'s listing) and is one rule per game', async () => {
    const rules = load('services/recordingRules.mts');
    const d = sqlite.getDb();
    const early = 'espn:australian-football/afl:20', late = 'espn:australian-football/afl:21';
    dashboard.store().ingest([game(early, 'AFL', NOW + 64 * H, 'Hawthorn', 'Sydney'), game(late, 'AFL', NOW + 65 * H, 'Hawthorn', 'Sydney')], NOW);
    // only the later game is listed, starting within the earlier one's join window
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff2', source.id, NOW + 65 * H, NOW + 68 * H, 'AFL: Hawthorn v Sydney', '["Sport"]', 8, null);
    sportsEvents.reset();
    const made = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: early, match: 'anything' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.match, 'Hawthorn v Sydney', 'the title from the catalogue, never the caller\'s text');
    assert.equal(made.body.scheduled, 0, 'the later game\'s listing is not the earlier game\'s');
    assert.ok(!scheduled.listUpcoming().some(s => s.sport_game_id === early));
    const again = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: early, match: 'something else' });
    assert.equal(again.status, 200, 'the same game: the same rule');
    assert.equal(again.body.id, made.body.id);
    rules.remove(made.body.id);
});

// #380 (1043, Codex round 1 mediums on 1042): `waiting` is the server's word: a game the collector has cancelled, or one
// whose schedule the viewer cancelled (the rule's hit keeps it from being made again), is not waiting for a channel.
test('#380: a game rule waits only while its game can still be scheduled (cancelled game, cancelled schedule: not waiting)', async () => {
    const rules = load('services/recordingRules.mts');
    const store = dashboard.store();
    const off = 'espn:australian-football/afl:31', gone = 'espn:australian-football/afl:32';
    store.ingest([game(off, 'AFL', NOW + 55 * H, 'Gold Coast', 'Fremantle'), game(gone, 'AFL', NOW + 56 * H, 'St Kilda', 'Melbourne')], NOW);
    const a = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: off })).body;
    const b = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gone })).body;
    assert.deepEqual([a.waiting, b.waiting], [true, true]);
    // the collector hears the game is cancelled
    const cancelled = game(off, 'AFL', NOW + 55 * H, 'Gold Coast', 'Fremantle');
    cancelled.snapshot = { ...cancelled.snapshot, state: 'cancelled' };
    store.ingest([cancelled], NOW + 60000);
    assert.equal(rules.get(a.id).waiting, false, 'a cancelled game is not waiting');
    assert.equal(rules.get(a.id).gameStart, NOW + 55 * H, 'its time is still said');
    const again = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: off });
    assert.equal(again.status, 400, 'never a rule for a game that is off');
    assert.equal(rules.gameClosed(off), true);
    // the rule acted (its hit), and the viewer cancelled what it made: never made again, so not waiting
    sqlite.getDb().prepare('INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, ?)').run(b.id, `game:${gone}`, null, NOW);
    assert.equal(rules.get(b.id).waiting, false, 'acted on: not waiting');
    // Record again on a rule switched off switches it on (never a success that leaves it off)
    assert.equal((await call('PUT', `/api/recordings/rules/${b.id}`, { enabled: false })).body.enabled, false);
    const on = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gone });
    assert.deepEqual([on.body.id, on.body.enabled], [b.id, true]);
    // 1045: Record again after the viewer cancelled what the rule made: re-armed (its hits cleared), waiting again
    assert.equal(on.body.waiting, true, 'asked for again: it waits, and records, as it says');
    sqlite.getDb().prepare('INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, ?)').run(b.id, `game:${gone}`, null, NOW);
    assert.deepEqual([...rules.gameRules().entries()].filter(([g]) => g === off || g === gone), [[off, { id: a.id, waiting: false }], [gone, { id: b.id, waiting: false }]]);
});

// 1.4.3 item 19 (Mark, on 1.4.2): Record on a banner game weeks ahead said "Not yet": a game rule could only be made for a
// game the score collector's short catalogue holds. A game a followed team's ESPN schedule lists, still to come, now makes
// its rule too (start and league as the schedule gives them); it waits, survives until its game, and fills in once the
// catalogue and guide reach the game.
test('1.4.3 item 19: a game rule from a followed team\'s schedule alone waits, is kept until its game, and records once listed', async () => {
    const rules = load('services/recordingRules.mts');
    const banners = load('services/sportFrontBanners.mts');
    const near = 'espn:australian-football/afl:77', far = 'espn:australian-football/afl:78', done = 'espn:australian-football/afl:79';
    const listed = {
        [near]: { id: near, league: 'AFL', start: NOW + 66 * H, status: 'scheduled', title: 'Port Adelaide v West Coast' },
        [far]: { id: far, league: 'AFL', start: NOW + 20 * 24 * H, status: 'scheduled', title: 'Richmond v Carlton' },
        [done]: { id: done, league: 'AFL', start: NOW - 3 * H, status: 'finished', title: 'Essendon v Hawthorn' } };
    const asked = [];
    const original = banners.stubs.scheduleGame;
    banners.stubs.scheduleGame = async ({ userId, gameId }) => { asked.push([userId, gameId]); return listed[gameId] || null; };
    try {
        assert.equal(dashboard.store().game(far), null, 'the catalogue does not hold it');
        const made = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: far, match: 'anything' });
        assert.equal(made.status, 201, JSON.stringify(made.body));
        assert.deepEqual(asked.at(-1), [user.id, far], 'the asking account\'s followed teams\' schedules');
        assert.deepEqual([made.body.kind, made.body.gameId, made.body.match, made.body.sport, made.body.gameStart, made.body.gameEnd,
            made.body.upcoming, made.body.waiting, made.body.scheduled],
        ['game', far, 'Richmond v Carlton', 'Australian football', NOW + 20 * 24 * H, null, 0, true, 0]);
        assert.equal(rules.gameRules().get(far).waiting, true, 'the banner shows it waiting');
        // one rule per game
        const again = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: far });
        assert.deepEqual([again.status, again.body.id], [200, made.body.id]);
        // an id in neither the catalogue nor a followed team's schedule, and a schedule's game that is over: refused
        assert.equal((await call('POST', '/api/recordings/rules', { kind: 'game', gameId: 'espn:australian-football/afl:80' })).status, 400);
        assert.equal((await call('POST', '/api/recordings/rules', { kind: 'game', gameId: done })).status, 400);
        assert.equal(rules.validate({ kind: 'game', gameId: far }).error !== undefined, true, 'no schedule answer: refused');
        // a week and more on, still not in the catalogue: kept (its game is still ahead)
        await rules.evaluate({ now: NOW + 9 * 24 * H });
        assert.ok(rules.get(made.body.id), 'kept until its game');

        // the near game: a rule made from the schedule, then the catalogue and guide reach it and it records
        const soon = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: near });
        assert.equal(soon.status, 201, JSON.stringify(soon.body));
        assert.deepEqual([soon.body.scheduled, soon.body.waiting], [0, true]);
        dashboard.store().ingest([game(near, 'AFL', NOW + 66 * H, 'Port Adelaide', 'West Coast')], NOW);
        sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run('ff', source.id, NOW + 66 * H, NOW + 69 * H, 'AFL: Port Adelaide v West Coast', '["Sport"]', 8, null);
        sportsEvents.reset();
        await rules.evaluate();
        assert.deepEqual(scheduled.listUpcoming().filter(s => s.sport_game_id === near).map(s => [s.title, s.channel_name, s.program_start]),
            [['Port Adelaide v West Coast', 'Fox Footy', NOW + 66 * H]]);
        assert.equal(rules.get(soon.body.id).waiting, false, 'scheduled: no longer waiting');
        // spent a day and a half after the schedule's start, as any game rule
        await rules.evaluate({ now: NOW + 20 * 24 * H + 37 * H });
        assert.equal(rules.get(made.body.id), null);
    } finally { banners.stubs.scheduleGame = original; }
});

// 1.4.3 item 19, Codex round 1 (high): an EPL-only Arsenal follow can make a rule for an FA Cup tie from the soccer/all
// team schedule, but the collector read only the followed leagues, so the catalogue never got the game and the rule
// waited until it expired. An enabled schedule-made rule's league is now collected (sportsFixtures.neededLeagues).
test('1.4.3 item 19 (Codex high): a schedule-made rule\'s cup tie is collected, so the catalogue reaches its game', async () => {
    const rules = load('services/recordingRules.mts');
    const fixtures = load('services/sportsFixtures.mts');
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const start = NOW + 30 * H, gid = 'espn:soccer/eng.fa:740001';
    assert.equal(fixtures.neededLeagues().has('FA Cup'), false, 'nobody follows the FA Cup');
    const made = rules.create({ kind: 'game', gameId: gid }, user.id, { scheduled: { id: gid, league: 'FA Cup', start, status: 'scheduled',
        title: 'Arsenal v Crystal Palace' } });
    assert.ok(made.rule, JSON.stringify(made));
    assert.equal(dashboard.store().game(gid), null);
    const tie = { id: '740001', date: new Date(start).toISOString(), status: { type: { state: 'pre' } },
        competitors: [{ homeAway: 'home', team: { id: '359', displayName: 'Arsenal' } }, { homeAway: 'away', team: { id: '384', displayName: 'Crystal Palace' } }] };
    const asked = [];
    const collector = dashboard.createCollector({ store: dashboard.store(), enabled: () => true, every: () => null, busy: () => false,
        windowDemand: () => false, recordFeed: () => {}, feedGames: async () => ({ ok: true, observedAt: Date.now(), games: [] }),
        fetchJson: async (url) => { asked.push(url); return url.includes('/soccer/eng.fa/') ? { events: [{ id: '740001', date: tie.date, competitions: [tie] }] } : { events: [] }; } });
    try { await collector.refresh(); } finally { collector.stop(); }
    assert.ok(asked.some(u => u.includes('/soccer/eng.fa/')), 'the FA Cup is read');
    assert.equal(dashboard.store().game(gid)?.start, start, 'the catalogue holds the tie');
    assert.equal(rules.get(made.rule.id).gameStart, start);
    assert.equal(fixtures.neededLeagues(undefined, { rules: false }).has('FA Cup'), false, 'the C-O shelves: followed leagues only');
    rules.remove(made.rule.id);
    assert.equal(fixtures.neededLeagues().has('FA Cup'), false, 'no rule: not read');
});

// Codex round 1 on 1.4.3 (medium): a waiting game rule checked only its game's id and start, so a game the collector
// reports postponed was still scheduled on the listing the guide kept for its old time.
test('Codex round 1 (medium): a waiting game rule never schedules a game the collector says is postponed', async () => {
    const rules = load('services/recordingRules.mts');
    const gid = 'espn:australian-football/afl:41';
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    dashboard.store().ingest([game(gid, 'AFL', NOW + 44 * H, 'North Melbourne', 'Adelaide')], Date.now() - 2000);
    const made = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gid })).body;
    assert.deepEqual([made.scheduled, made.waiting], [0, true], 'no listing yet: waiting');
    // the collector hears it is postponed; the guide still lists the old slot
    const off = game(gid, 'AFL', NOW + 44 * H, 'North Melbourne', 'Adelaide');
    off.snapshot = { ...off.snapshot, state: 'postponed' };
    dashboard.store().ingest([off], Date.now() - 1000);
    sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff2', source.id, NOW + 44 * H, NOW + 47 * H, 'AFL: North Melbourne v Adelaide', '["Sport"]', 8, null);
    sportsEvents.reset();
    const row = sqlite.getDb().prepare('SELECT * FROM recording_rules WHERE id = ?').get(made.id);
    assert.deepEqual(await rules.gameCandidates(row, NOW), [], 'no candidate for a postponed game');
    await rules.evaluate();
    assert.equal(scheduled.listUpcoming().filter(s => s.sport_game_id === gid).length, 0, 'nothing scheduled');
    rules.remove(made.id);
});

// Codex round 2 on 1.4.3 (high): a game rule took its airings from C-I's event list, which drops an uncategorised
// "FA Cup: Arsenal v Crystal Palace" on an unmarked channel for a household that follows only the EPL: the rule waited
// for a listing it could never see. The DVR now reads the guide for the enabled game rules' leagues too; C-I does not.
test('Codex round 2 (high): an EPL-only follow\'s FA Cup game rule schedules the tie from raw guide data; the public list is unchanged', async () => {
    const rules = load('services/recordingRules.mts');
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const gid = 'espn:soccer/eng.fa:740002', start = NOW + 34 * H;
    dashboard.store().ingest([game(gid, 'FA Cup', start, 'Arsenal', 'Crystal Palace')], Date.now());
    sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff2', source.id, start, start + 2 * H, 'FA Cup: Arsenal v Crystal Palace', null, 0, null);
    sportsEvents.reset();
    const made = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gid });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(scheduled.listUpcoming().filter(s => s.sport_game_id === gid).map(s => [s.channel_name, s.program_start]),
        [['Fox Footy 2', start]], 'the tie is scheduled on its listing');
    assert.equal((await sportsEvents.eventsFor({ hours: 72, now: Date.now() })).events.some(e => /Crystal Palace/.test(e.title)), false,
        'the public event list still follows the EPL alone');
    rules.remove(made.body.id);
});

// Codex round 2 on 1.4.3 (medium): a game postponed after its rule had scheduled it kept that schedule armed for the old
// slot. Now the rule's pending schedule is cancelled (a viewer's own schedule and a recording under way are left), and a
// confirmed new slot is scheduled once the collector says the game is on again.
test('Codex round 2 (medium): a postponed game\'s pending rule schedule is cancelled; a viewer\'s stays; the new slot is scheduled', async () => {
    const rules = load('services/recordingRules.mts');
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    const gid = 'espn:australian-football/afl:42', old = NOW + 46 * H, moved = NOW + 70 * H;
    const ins = sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    dashboard.store().ingest([game(gid, 'AFL', old, 'Footscray', 'Williamstown')], Date.now() - 3000);
    ins.run('ff', source.id, old, old + 3 * H, 'AFL: Footscray v Williamstown', '["Sport"]', 8, null);
    sportsEvents.reset();
    const made = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gid })).body;
    assert.equal(made.scheduled, 1);
    const ruleRow = scheduled.listUpcoming().find(s => s.sport_game_id === gid);
    const viewer = await call('POST', '/api/recordings/schedule', { sourceId: source.id, channelItemId: 'pos_2', channelName: 'Fox Footy 2',
        title: 'VFL Saturday', programStart: old + 10 * 60000, programEnd: old + 3 * H }); // a viewer's own pick
    assert.ok([200, 201].includes(viewer.status), JSON.stringify(viewer.body));
    // postponed; the guide keeps the old slot
    const off = game(gid, 'AFL', old, 'Footscray', 'Williamstown');
    off.snapshot = { ...off.snapshot, state: 'postponed' };
    dashboard.store().ingest([off], Date.now() - 2000);
    await rules.evaluate();
    assert.equal(scheduled.getById(ruleRow.id).status, 'cancelled', 'the rule\'s schedule for the old slot is cancelled');
    assert.notEqual(viewer.body.id, ruleRow.id);
    assert.notEqual(scheduled.getById(viewer.body.id).status, 'cancelled', 'the viewer\'s own stays');
    assert.equal(rules.get(made.id).waiting, false, 'off: not waiting');
    // confirmed for a new slot, listed
    dashboard.store().ingest([game(gid, 'AFL', moved, 'Footscray', 'Williamstown')], Date.now() - 1000);
    ins.run('ff2', source.id, moved, moved + 3 * H, 'AFL: Footscray v Williamstown', '["Sport"]', 8, null);
    sportsEvents.reset();
    await rules.evaluate();
    assert.ok(scheduled.listUpcoming().some(s => s.sport_game_id === gid && s.program_start === moved && s.rule_id === made.id), 'the new slot is scheduled');
    rules.remove(made.id);
});

// Codex round 2 on 1.4.3 (medium): the collector stopped reading a schedule-made rule's league 36 h after the start the
// schedule gave, while evaluate kept the rule by the catalogue's newer start: a kickoff moved later lost its league's
// reads (and so its catalogue updates) while the rule still waited. Both now use one start and one expiry.
test('Codex round 2 (medium): a kickoff moved past the original cutoff keeps its league read as long as its rule', async (t) => {
    const rules = load('services/recordingRules.mts');
    const fixtures = load('services/sportsFixtures.mts');
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const gid = 'espn:soccer/eng.fa:740003', first = NOW + 30 * H, moved = first + 72 * H;
    const made = rules.create({ kind: 'game', gameId: gid }, user.id, { scheduled: { id: gid, league: 'FA Cup', start: first, status: 'scheduled',
        title: 'Arsenal v Chelsea' } });
    assert.ok(made.rule, JSON.stringify(made));
    dashboard.store().ingest([game(gid, 'FA Cup', moved, 'Arsenal', 'Chelsea')], Date.now()); // the catalogue: moved three days on
    const later = first + 40 * H; // past the original start's cutoff, before the new one's
    t.mock.timers.enable({ apis: ['Date'], now: later });
    try {
        await rules.evaluate({ now: later });
        assert.ok(rules.get(made.rule.id), 'the rule is kept (its game is still ahead)');
        assert.equal(fixtures.neededLeagues().has('FA Cup'), true, 'and its league is still read');
        assert.equal(fixtures.neededLeagues(undefined, { now: moved + 37 * H }).has('FA Cup'), false, 'until the rule is spent');
    } finally { t.mock.timers.reset(); rules.remove(made.rule.id); }
});

// #377: a postponed game's rule was spent 36 h after the OLD date, so the game was never recorded when it was played. It
// waits now, also once the collector has dropped the old date's row (about a week on), and gives up after 90 days.
test('#377: a postponed game keeps its rule until its new date, which is then booked; a cancelled one still expires', async (t) => {
    const rules = load('services/recordingRules.mts');
    const fixtures = load('services/sportsFixtures.mts');
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    const gid = 'espn:soccer/eng.fa:740010', gone = 'espn:soccer/eng.fa:740011', old = NOW + 30 * H, DAY = 24 * H;
    const cup = (id, start, state, a = 'Arsenal', b = 'Leeds') => { const g = game(id, 'FA Cup', start, a, b); g.snapshot = { ...g.snapshot, state }; return g; };
    const made = [gid, gone].map(id => rules.create({ kind: 'game', gameId: id }, user.id, { scheduled: { id, league: 'FA Cup', start: old, status: 'scheduled', title: 'Arsenal v Leeds' } }).rule);
    const store = dashboard.store();
    store.ingest([cup(gid, old, 'postponed'), cup(gone, old, 'cancelled', 'Arsenal', 'Derby')], old);
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const at = async (when) => { t.mock.timers.setTime(when); sportsEvents.reset(); await rules.evaluate({ now: when, fresh: true }); };
    try {
        await at(old + H);
        await at(old + 48 * H);
        assert.ok(rules.get(made[0].id), 'postponed: kept two days after the old start');
        assert.equal(rules.get(made[1].id), null, 'cancelled: spent as before');
        assert.equal(fixtures.neededLeagues().has('FA Cup'), true, 'its league is still read');
        store.prune(old + 10 * DAY);
        assert.equal(store.game(gid), null, 'the collector has dropped the old date');
        await at(old + 10 * DAY);
        assert.ok(rules.get(made[0].id), 'and the rule still waits');
        // the new date, listed
        const moved = old + 40 * DAY;
        store.ingest([cup(gid, moved, 'scheduled')], moved - 2 * DAY);
        sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run('ff2', source.id, moved, moved + 3 * H, 'FA Cup: Arsenal v Leeds', '["Sport"]', 8, null);
        await at(moved - 2 * DAY);
        assert.ok(scheduled.listUpcoming().some(s => s.sport_game_id === gid && s.program_start === moved && s.rule_id === made[0].id), 'the new date is booked');
        await at(moved + 37 * H);
        assert.equal(rules.get(made[0].id), null, 'played: spent by the new start');
        // never played: given up after 90 days
        const never = rules.create({ kind: 'game', gameId: gid + '9' }, user.id, { scheduled: { id: gid + '9', league: 'FA Cup', start: moved + 40 * H, status: 'scheduled', title: 'x' } }).rule;
        store.ingest([cup(gid + '9', moved + 40 * H, 'postponed')], moved + 38 * H);
        await at(moved + 39 * H);
        await at(moved + 39 * H + 89 * DAY);
        assert.ok(rules.get(never.id));
        await at(moved + 39 * H + 91 * DAY);
        assert.equal(rules.get(never.id), null);
    } finally {
        t.mock.timers.reset();
        for (const s of scheduled.listUpcoming().filter(x => x.sport_game_id === gid)) sqlite.getDb().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(s.id);
        store.forget([gid, gone, gid + '9']);
    }
});

// #377: postponed once its recording had begun: the rule's hit on that recording (nothing of the game in it) held the new
// date back for good.
// Codex rounds 1 and 2: the collector may hear the new date before the rules' or the recorder's next look.
for (const [n, seen] of [[377, 'the rules\' pass'], [378, 'the collector alone']]) test(`#377: a game postponed after its recording began is booked again for its new date (seen by ${seen})`, async () => {
    const rules = load('services/recordingRules.mts');
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    const gid = `espn:australian-football/afl:${n}`, old = NOW + 47 * H, moved = NOW + 69 * H;
    const [a, b] = n === 377 ? ['Norwood', 'Glenelg'] : ['Sturt', 'Woodville'];
    const ins = sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    dashboard.store().ingest([game(gid, 'AFL', old, a, b)], Date.now() - 3000);
    ins.run('ff', source.id, old, old + 3 * H, `AFL: ${a} v ${b}`, '["Sport"]', 8, null);
    sportsEvents.reset();
    const made = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gid })).body;
    const first = scheduled.listUpcoming().find(s => s.sport_game_id === gid);
    assert.equal(first?.rule_id, made.id);
    scheduled.setStatus(first.id, 'completed'); // it recorded the old slot
    const off = game(gid, 'AFL', old, a, b);
    off.snapshot = { ...off.snapshot, state: 'postponed' };
    dashboard.store().ingest([off], Date.now() - 2000);
    if (n === 377) await rules.evaluate(); // 378: nothing looks between the two (Codex round 2)
    dashboard.store().ingest([game(gid, 'AFL', moved, a, b)], Date.now() - 1000);
    ins.run('ff2', source.id, moved, moved + 3 * H, `AFL: ${a} v ${b}`, '["Sport"]', 8, null);
    sportsEvents.reset();
    await rules.evaluate();
    const next = scheduled.listUpcoming().find(s => s.sport_game_id === gid);
    assert.equal(next?.program_start, moved, 'the new date is booked');
    assert.equal(scheduled.getById(first.id).status, 'completed', 'the old recording is left alone');
    rules.remove(made.id);
});

// #377: the recorder started what was due without asking whether the game was still on: the rules' own look came every 15
// minutes, and never at a team rule's bookings, so a game postponed late (or a team rule's at any time) was recorded at
// its old time and its new date never booked.
test('#377: the recorder never starts a rule\'s booking of a postponed game; a viewer\'s own stays; the new date is booked', async () => {
    const rules = load('services/recordingRules.mts'), engine = load('services/recordingEngine.mts');
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Port Melbourne'] }] });
    const one = 'espn:australian-football/afl:3771', team = 'espn:australian-football/afl:3772', own = 'espn:australian-football/afl:3773';
    const soon = Date.now() + 60000, later = NOW + 68 * H;
    const games = (state, start) => [game(one, 'AFL', start, 'Sandringham', 'Coburg'), game(team, 'AFL', start, 'Port Melbourne', 'Frankston'),
        game(own, 'AFL', NOW + 20 * H, 'Casey', 'Werribee')].map(g => ({ ...g, snapshot: { ...g.snapshot, state } }));
    const ins = sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const list = (start) => { ins.run('ff', source.id, start, start + 2 * H, 'AFL: Sandringham v Coburg', '["Sport"]', 8, null);
        ins.run('ff2', source.id, start, start + 2 * H, 'AFL: Port Melbourne v Frankston', '["Sport"]', 8, null); sportsEvents.reset(); };
    dashboard.store().ingest(games('scheduled', soon), Date.now() - 3000);
    list(soon);
    const made = [(await call('POST', '/api/recordings/rules', { kind: 'game', gameId: one, preBufferMin: 5 })).body,
        (await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Port Melbourne', sport: 'Australian football', preBufferMin: 5 })).body];
    const of = (gid) => scheduled.listUpcoming().find(s => s.sport_game_id === gid);
    const due = [of(one), of(team)];
    assert.deepEqual(due.map(s => s?.rule_id), made.map(r => r.id), 'both booked by their rules, and due');
    const viewer = (await call('POST', '/api/recordings/schedule', { sourceId: source.id, channelItemId: 'pos_1', channelName: 'Fox Footy', title: 'AFL: Casey v Werribee',
        programStart: NOW + 20 * H, programEnd: NOW + 23 * H, gameId: own })).body;
    dashboard.store().ingest(games('postponed', soon), Date.now() - 2000);
    try {
        await engine.tick();
        assert.deepEqual(due.map(s => scheduled.getById(s.id).status), ['cancelled', 'cancelled'], 'neither started at the old time');
        assert.equal(scheduled.getById(viewer.id).status, 'scheduled', 'the viewer\'s own booking is theirs to cancel');
        dashboard.store().ingest(games('scheduled', later).slice(0, 2), Date.now() - 1000);
        list(later);
        await rules.evaluate({ fresh: true });
        assert.deepEqual([of(one), of(team)].map(s => [s?.program_start, s?.rule_id]), made.map(r => [later, r.id]), 'the new dates are booked');
    } finally {
        for (const r of made) rules.remove(r.id);
        for (const s of scheduled.listUpcoming().filter(x => [one, team, own].includes(x.sport_game_id))) await engine.cancelScheduled(s.id);
    }
});

// Codex round 1 on 1148: a postponement heard while a due recording got ready (admission, storage, feed) still let it
// start; and the cancel and its clean-up were separate writes, so a restart between them left what reads as a viewer's no.
test('#377: a game called off while its recording gets ready is not started, and its cancel is all or nothing', async () => {
    const rules = load('services/recordingRules.mts'), engine = load('services/recordingEngine.mts'), d = sqlite.getDb();
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Subiaco'] }] });
    const gid = 'espn:australian-football/afl:3774', start = Date.now() + 60000; // due
    const g = (state) => { const x = game(gid, 'AFL', start, 'Subiaco', 'Claremont'); return { ...x, snapshot: { ...x.snapshot, state } }; };
    dashboard.store().ingest([g('scheduled')], Date.now() - 3000);
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff2', source.id, start, start + 2 * H, 'AFL: Subiaco v Claremont', '["Sport"]', 8, null);
    sportsEvents.reset();
    const made = (await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Subiaco', sport: 'Australian football', preBufferMin: 5 })).body;
    const s = scheduled.listUpcoming().find(x => x.sport_game_id === gid);
    assert.equal(s?.rule_id, made.id);
    try {
        assert.equal(engine._startStillWanted(s), true);
        d.exec("CREATE TRIGGER stop_377 BEFORE DELETE ON recording_rule_hits BEGIN SELECT RAISE(ABORT, 'cut off'); END");
        dashboard.store().ingest([g('postponed')], Date.now() - 2000); // the store acts on it at once, and is cut off
        assert.throws(() => rules.checkOffGames(), /cut off/);
        assert.equal(engine._startStillWanted(s), false, 'the start under way stops');
        const cut = scheduled.getById(s.id);
        assert.deepEqual([cut.status, cut.rule_id], ['scheduled', made.id], 'cut off half way: as it was, so the next tick does it');
        d.exec('DROP TRIGGER stop_377');
        assert.equal(engine._startStillWanted(s), false);
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
        assert.equal(d.prepare('SELECT COUNT(*) AS n FROM recording_rule_hits WHERE schedule_id = ?').get(s.id).n, 0);
    } finally { d.exec('DROP TRIGGER IF EXISTS stop_377'); rules.remove(made.id); }
});

// Codex round 2 on 1149: a rule made from the catalogue names no league of its own, so once nobody followed it the new date
// was never read; and an older build (a rollback) deleted the waiting rule for good.
test('#377: a postponed game\'s rule keeps its league read, and comes back after a rollback', async (t) => {
    const rules = load('services/recordingRules.mts'), fixtures = load('services/sportsFixtures.mts'), d = sqlite.getDb(), store = dashboard.store();
    const gid = 'espn:soccer/eng.fa:740020', DAY = 24 * H, old = Date.now() + 30 * H;
    const g = (state) => { const x = game(gid, 'FA Cup', old, 'Luton', 'Wrexham'); return { ...x, snapshot: { ...x.snapshot, state } }; };
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    store.ingest([g('scheduled')], Date.now() - 2000);
    const made = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gid })).body;
    assert.equal(d.prepare('SELECT game_league FROM recording_rules WHERE id = ?').get(made.id).game_league, null);
    store.ingest([g('postponed')], Date.now() - 1000);
    store.prune(old + 10 * DAY);
    assert.equal(store.game(gid), null);
    assert.equal(fixtures.neededLeagues(undefined, { now: old + 10 * DAY }).has('FA Cup'), true, 'the rule alone keeps its league read');
    // the older build: spent by the old date, deleted; then this build starts again
    d.prepare('DELETE FROM recording_rules WHERE id = ?').run(made.id);
    const again = secondCopy('services/recordingRules.mts');
    again.checkOffGames();
    const back = d.prepare('SELECT * FROM recording_rules WHERE game_id = ?').all(gid);
    assert.equal(back.length, 1);
    assert.deepEqual([back[0].kind, back[0].enabled, back[0].created_by, back[0].game_league, Boolean(back[0].postponed_at)], ['game', 1, user.id, 'FA Cup', true]);
    again.checkOffGames();
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM recording_rules WHERE game_id = ?').get(gid).n, 1, 'once');
    // removed here, it stays removed
    again.remove(back[0].id);
    secondCopy('services/recordingRules.mts').checkOffGames();
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM recording_rules WHERE game_id = ?').get(gid).n, 0);
});

// Codex's fix check on 1150: a postponement heard between a rule's booking and the pass going on had its cleared hit written
// back, which then held the new date.
test('#377: a postponement heard as a rule books the game leaves no hit behind', async () => {
    const rules = load('services/recordingRules.mts'), engine = load('services/recordingEngine.mts'), d = sqlite.getDb();
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    const gid = 'espn:australian-football/afl:3775', old = NOW + 28 * H, moved = NOW + 66 * H;
    const g = (state, start) => { const x = game(gid, 'AFL', start, 'Claremont', 'Peel'); return { ...x, snapshot: { ...x.snapshot, state } }; };
    const list = (ch, start) => { d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ch, source.id, start, start + 2 * H, 'AFL: Claremont v Peel', '["Sport"]', 8, null); sportsEvents.reset(); };
    dashboard.store().ingest([g('scheduled', old)], Date.now() - 3000);
    list('ff', old);
    const book = engine.scheduleFromProgram;
    let made;
    replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', async (...a) => { const s = await book(...a); if (s.sport_game_id === gid) dashboard.store().ingest([g('postponed', old)], Date.now() - 2000); return s; });
    try { made = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gid })).body; } finally { replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', book); }
    const row = d.prepare('SELECT * FROM scheduled_recordings WHERE sport_game_id = ?').get(gid);
    assert.deepEqual([row?.status, row?.rule_id], ['cancelled', null], 'booked, then cancelled at once');
    dashboard.store().ingest([g('scheduled', moved)], Date.now() - 1000);
    list('ff2', moved);
    await rules.evaluate({ fresh: true });
    assert.equal(scheduled.listUpcoming().find(s => s.sport_game_id === gid)?.program_start, moved, 'the new date is booked');
    rules.remove(made.id);
});

test('#377: a rule already marked postponed gets its league and its copy; one removed never comes back, even cut off', () => {
    const rules = load('services/recordingRules.mts'), d = sqlite.getDb(), gid = 'espn:soccer/eng.fa:740021';
    const x = game(gid, 'FA Cup', Date.now() + 30 * H, 'Barnet', 'Yeovil');
    dashboard.store().ingest([x], Date.now() - 2000);
    const { rule } = rules.create({ kind: 'game', gameId: gid }, user.id);
    d.prepare('UPDATE recording_rules SET postponed_at = ? WHERE id = ?').run(Date.now() - H, rule.id); // as 1149 left one
    dashboard.store().ingest([{ ...x, snapshot: { ...x.snapshot, state: 'postponed' } }], Date.now() - 1000);
    assert.equal(d.prepare('SELECT game_league FROM recording_rules WHERE id = ?').get(rule.id).game_league, 'FA Cup');
    const copies = () => d.prepare('SELECT COUNT(*) AS n FROM postponed_rules WHERE game_id = ?').get(gid).n;
    assert.equal(copies(), 1);
    d.exec("CREATE TRIGGER stop_drop BEFORE DELETE ON postponed_rules BEGIN SELECT RAISE(ABORT, 'cut off'); END");
    try { assert.throws(() => rules.remove(rule.id), /cut off/); } finally { d.exec('DROP TRIGGER stop_drop'); }
    assert.ok(rules.get(rule.id), 'cut off half way: both stay');
    rules.remove(rule.id);
    assert.deepEqual([rules.get(rule.id), copies()], [null, 0]);
});

// Independent review of 1151: called off and on again before the airing, the game waited for the next 15-minute pass, by
// when it had begun; and a booking the viewer had moved to another channel held the new date back.
test('#377: a game on again is booked at once; one whose booking the viewer moved is booked for its new date', async () => {
    const rules = load('services/recordingRules.mts'), engine = load('services/recordingEngine.mts'), d = sqlite.getDb();
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    const gid = 'espn:australian-football/afl:3776', old = NOW + 32 * H, moved = NOW + 64 * H;
    let seen = Date.now() - 9000;
    const say = (state, start) => { const x = game(gid, 'AFL', start, 'Swan Districts', 'Perth'); dashboard.store().ingest([{ ...x, snapshot: { ...x.snapshot, state } }], seen += 1000); };
    const list = (ch, start) => { d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ch, source.id, start, start + 2 * H, 'AFL: Swan Districts v Perth', '["Sport"]', 8, null); sportsEvents.reset(); };
    const pending = () => scheduled.listUpcoming().filter(s => s.sport_game_id === gid);
    say('scheduled', old);
    list('ff', old);
    const made = (await call('POST', '/api/recordings/rules', { kind: 'game', gameId: gid })).body;
    assert.equal(pending().length, 1);
    say('postponed', old);
    assert.equal(pending().length, 0);
    say('scheduled', old); // on again: no pass is asked for here
    for (const end = Date.now() + 5000; !pending().length && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(pending().map(s => [s.program_start, s.rule_id]), [[old, made.id]], 'booked again at once');
    // the viewer moves it: theirs now
    const mine = pending()[0].id;
    const to = engine.moveScheduled(mine, { sourceId: source.id, channelItemId: 'pos_2', channelName: 'Fox Footy 2', programStart: old, programEnd: old + 2 * H });
    assert.ok(to.row, JSON.stringify(to));
    say('postponed', old);
    assert.equal(scheduled.getById(mine).status, 'scheduled', 'the viewer\'s stays');
    list('ff2', moved);
    say('scheduled', moved);
    await rules.evaluate({ fresh: true });
    assert.deepEqual(pending().map(s => [s.program_start, s.rule_id]).sort((a, b) => a[0] - b[0]), [[old, null], [moved, made.id]], 'and the new date is booked');
    rules.remove(made.id);
    await engine.cancelScheduled(mine);
});

// Codex's check of 1151 and 1152: a postponed game whose old date the collector has pruned still has its league read, and is
// booked at once when it comes back (its slot may start before the next 15-minute pass).
test('#377: a postponed game pruned meanwhile keeps its league, and is booked as soon as it is back', async () => {
    const rules = load('services/recordingRules.mts'), scheduled = load('db/recordingsDb.mts').scheduled, d = sqlite.getDb();
    const gid = 'espn:australian-football/afl:740025', start = Date.now() + 40 * 60000;
    let at = Date.now() - 60000;
    const say = (state) => { const x = game(gid, 'AFL', start, 'Sturt', 'Woodville'); x.snapshot.state = state; dashboard.store().ingest([x], at += 10); };
    say('scheduled');
    const { rule } = rules.create({ kind: 'game', gameId: gid }, user.id);
    d.prepare('UPDATE recording_rules SET postponed_at = ?, game_league = NULL WHERE id = ?').run(Date.now() - 10 * 24 * H, rule.id);
    d.prepare('DELETE FROM postponed_rules WHERE game_id = ?').run(gid);
    for (const t of ['sports_dashboard_catalog', 'sport_games']) d.prepare(`DELETE FROM ${t} WHERE id = ?`).run(gid);
    d.prepare('DELETE FROM sports_score_history WHERE game_id = ?').run(gid);
    rules.checkOffGames();
    assert.equal(d.prepare('SELECT game_league FROM recording_rules WHERE id = ?').get(rule.id).game_league, 'AFL', 'by its id: no row is left to say');
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff', source.id, start, start + 2 * H, 'AFL: Sturt v Woodville', '["Sport"]', 8, null);
    sportsEvents.reset();
    d.prepare("UPDATE epg_programs SET title = 'Not listed yet' WHERE title = 'AFL: Sturt v Woodville'").run(); sportsEvents.reset();
    say('unknown'); // back, its state not told yet, and its slot not listed yet
    await rules.evaluate({ fresh: true });
    d.prepare("UPDATE epg_programs SET title = 'AFL: Sturt v Woodville' WHERE title = 'Not listed yet'").run(); sportsEvents.reset();
    say('scheduled'); // confirmed, and no pass is asked for here
    const pending = () => scheduled.listUpcoming().filter(s => s.sport_game_id === gid);
    for (const end = Date.now() + 5000; !pending().length && Date.now() < end;) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(pending().map(s => [s.program_start, s.rule_id]), [[start, rule.id]]);
    rules.remove(rule.id);
});

test('#377: a postponed international pruned meanwhile keeps the cricket groups read: its series is found, not fixed', () => {
    const rules = load('services/recordingRules.mts'), fixtures = load('services/sportsFixtures.mts'), d = sqlite.getDb();
    const gid = 'espn:cricket/1491234:740027', x = game(gid, 'Cricket', Date.now() + 30 * H, 'Nepal', 'Oman');
    dashboard.store().ingest([x], Date.now() - 1000);
    const { rule } = rules.create({ kind: 'game', gameId: gid }, user.id);
    const read = () => fixtures.neededLeagues(d).has('Cricket');
    const before = read();
    d.prepare('UPDATE recording_rules SET postponed_at = ?, game_league = NULL WHERE id = ?').run(Date.now() - 10 * 24 * H, rule.id);
    for (const [t, c] of [['sports_dashboard_catalog', 'id'], ['sport_games', 'id'], ['sports_score_history', 'game_id']]) d.prepare(`DELETE FROM ${t} WHERE ${c} = ?`).run(gid);
    rules.checkOffGames();
    assert.deepEqual([before, read()], [false, true]);
    rules.remove(rule.id);
    assert.equal(read(), false);
});

// A one-game rule and a team rule share one booking; it changes channel, once while the game is called off.
test('#377: a booking cancelled to change channel holds no other rule back from the game', async () => {
    const rules = load('services/recordingRules.mts'), scheduled = load('db/recordingsDb.mts').scheduled, d = sqlite.getDb();
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Glenelg'] }] });
    const gid = 'espn:australian-football/afl:740026', start = Date.now() + 31 * H;
    dashboard.store().ingest([game(gid, 'AFL', start, 'Glenelg', 'Norwood')], Date.now() - 1000);
    const list = (ch) => { d.prepare("DELETE FROM epg_programs WHERE title = 'AFL: Glenelg v Norwood'").run();
        d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(ch, source.id, start, start + 2 * H, 'AFL: Glenelg v Norwood', '["Sport"]', 8, null); sportsEvents.reset(); };
    const pending = () => scheduled.listUpcoming().filter(s => s.sport_game_id === gid);
    list('ff');
    const one = rules.create({ kind: 'game', gameId: gid }, user.id).rule;
    await rules.evaluate({ fresh: true });
    const team = rules.create({ kind: 'team', match: 'Glenelg', sport: 'Australian football' }, user.id).rule;
    await rules.evaluate({ fresh: true });
    const first = pending()[0];
    assert.equal(pending().length, 1);
    assert.equal(first.rule_id, one.id);
    const hits = () => d.prepare('SELECT rule_id FROM recording_rule_hits WHERE schedule_id = ? ORDER BY rule_id').all(first.id).map(h => h.rule_id);
    assert.deepEqual(hits(), [one.id, team.id], 'both rules hold it');
    list('ff2');
    // cut off half way: the booking and every hit stay
    d.exec("CREATE TRIGGER stop_hits BEFORE DELETE ON recording_rule_hits BEGIN SELECT RAISE(ABORT, 'cut off'); END");
    try { await rules.evaluate({ fresh: true }).catch(() => {}); } finally { d.exec('DROP TRIGGER stop_hits'); }
    assert.deepEqual([scheduled.getById(first.id).status, hits()], ['scheduled', [one.id, team.id]]);
    const engine = load('services/recordingEngine.mts'), real = engine.scheduleFromProgram;
    replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', async () => ({ refused: true })); // called off before the replacement was made
    try { await rules.evaluate({ fresh: true }); } finally { replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', real); }
    assert.deepEqual([scheduled.getById(first.id).status, hits()], ['scheduled', [one.id, team.id]], 'no new one, so the old one stays (Codex on 4.4.0)');
    await rules.evaluate({ fresh: true });
    const moved = pending();
    assert.deepEqual([scheduled.getById(first.id).status, hits(), moved.map(s => [s.channel_stable_id, s.rule_id])], ['cancelled', [], [['ff2', one.id]]]);
    assert.deepEqual(d.prepare('SELECT rule_id FROM recording_rule_hits WHERE schedule_id = ? ORDER BY rule_id').all(moved[0].id).map(h => h.rule_id), [one.id, team.id], 'both rules hold the new one');
    rules.remove(one.id);
    rules.remove(team.id);
});

// #547: the other rules still held the cancelled booking, which reads as a viewer's no, and never booked the game again.
test('#547: deleting a rule leaves the games another rule wants, cancels the rest, and holds no rule back from those later', async () => {
    const rules = load('services/recordingRules.mts'), engine = load('services/recordingEngine.mts'), d = sqlite.getDb();
    for (const r of rules.list()) rules.remove(r.id);
    const call = async (method, route, body) => (await fetch(`${base}/api/recordings/rules${route}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body && JSON.stringify(body) })).json();
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Sturt'] }] });
    const games = [['espn:australian-football/afl:5471', 'Sturt', 'Woodville'], ['espn:australian-football/afl:5472', 'Port Lincoln', 'Tanunda'], ['espn:australian-football/afl:5473', 'Sturt', 'Barossa']]
        .map(([id, a, b], i) => ({ id, a, b, start: Date.now() + (4 + i * 5) * H }));
    dashboard.store().ingest(games.map(g => game(g.id, 'AFL', g.start, g.a, g.b)), Date.now() - 1000);
    d.prepare('DELETE FROM epg_programs').run();
    for (const g of games) d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES ('ff', ?, ?, ?, ?, '["Sport"]', 8, NULL)`)
        .run(source.id, g.start, g.start + 2 * H, `AFL: ${g.a} v ${g.b}`);
    sportsEvents.reset();
    const league = await call('POST', '', { kind: 'sport', match: 'AFL', preBufferMin: 7 });
    const team = await call('POST', '', { kind: 'team', match: 'Sturt', sport: 'Australian football' });
    const one = await call('POST', '', { kind: 'game', gameId: games[1].id });
    const booked = games.map(g => scheduled.findActiveByGame(g.id));
    assert.deepEqual(booked.map(s => s?.rule_id), [league.id, league.id, league.id], 'the first rule made them all');
    await call('PUT', `/${one.id}`, { enabled: false });
    await engine.cancelScheduled(booked[2].id); // a viewer's no

    await call('PUT', `/${league.id}`, { enabled: false });
    await call('PUT', `/${league.id}`, { enabled: true, postBufferMin: 3 });
    assert.deepEqual(booked.map(s => scheduled.getById(s.id).status), ['scheduled', 'scheduled', 'cancelled'], 'a rule switched off, on or changed cancels nothing');

    assert.deepEqual(await call('DELETE', `/${league.id}`), { success: true, cancelled: 1 });
    await rules.evaluate({ fresh: true });
    const kept = scheduled.getById(booked[0].id);
    assert.deepEqual([kept.status, kept.rule_id, kept.pre_buffer_min], ['scheduled', team.id, 7], 'the team\'s game stays as it was, now that rule\'s');
    assert.equal(d.prepare('SELECT rule_id FROM schedule_rule_made WHERE schedule_id = ?').get(kept.id).rule_id, team.id);
    assert.equal(scheduled.getById(booked[1].id).status, 'cancelled');
    assert.deepEqual(games.map(g => scheduled.findActiveByGame(g.id)?.id), [kept.id, undefined, undefined], 'what the viewer cancelled stays cancelled');
    await call('PUT', `/${one.id}`, { enabled: true });
    assert.equal(scheduled.findActiveByGame(games[1].id)?.rule_id, one.id, 'a rule that was off books its game once it is on');
    assert.deepEqual(await call('DELETE', `/${one.id}`), { success: true, cancelled: 1 });
    assert.deepEqual(await call('DELETE', `/${team.id}`), { success: true, cancelled: 1 }, 'and one nobody else wants goes');
    await rules.evaluate({ fresh: true });
    assert.deepEqual(games.map(g => scheduled.findActiveByGame(g.id)), [null, null, null]);

    // the route has the rules look again by itself: one that had not found the booking yet books the game at once
    const first = await call('POST', '', { kind: 'game', gameId: games[0].id }), second = await call('POST', '', { kind: 'team', match: 'Sturt', sport: 'Australian football' });
    assert.equal(scheduled.findActiveByGame(games[0].id)?.rule_id, first.id);
    d.prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(second.id);
    assert.deepEqual(await call('DELETE', `/${first.id}`), { success: true, cancelled: 1 });
    for (let i = 0; i < 250 && !scheduled.findActiveByGame(games[0].id); i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(scheduled.findActiveByGame(games[0].id)?.rule_id, second.id);
});

// Codex round 2 on 1.4.3 (medium): a team schedule check the deadline cut short refused the rule as unknown (400). Now a
// retryable 503, and no rule is saved.
test('Codex round 2 (medium): a schedule check cut short by its deadline answers 503 (retry), and saves no rule', async () => {
    const banners = load('services/sportFrontBanners.mts');
    const original = banners.stubs.scheduleGame;
    banners.stubs.scheduleGame = async () => { const err = new Error('late'); err.code = 'SCHEDULE_PENDING'; throw err; };
    const gid = 'espn:soccer/eng.1:740004';
    try {
        const res = await fetch(`${base}/api/recordings/rules`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ kind: 'game', gameId: gid }) });
        assert.equal(res.status, 503);
        assert.equal(res.headers.get('retry-after'), '5');
        assert.match((await res.json()).error, /try again/i);
        assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM recording_rules WHERE game_id = ?').get(gid).n, 0, 'no rule saved');
    } finally { banners.stubs.scheduleGame = original; }
});

// #450 (3.15.0): production's Arizona Cardinals rule said "No upcoming games" while the team's next game was booked by a
// one-game rule made earlier (the schedule was that rule's, so the team rule had none of its own). A team rule now names
// its team's next game and whether anything books it.
test('#450: a team rule names its next game, unbooked, then booked by another rule\'s schedule', async () => {
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Hawthorn'] }] });
    dashboard.store().ingest([game('espn:australian-football/afl:450', 'AFL', NOW + 10 * H, 'Sydney', 'Hawthorn'),
        game('aflw:450', 'AFLW', NOW + 9 * H, 'Hawthorn', 'Sydney')], NOW - 500);
    const made = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Hawthorn', sport: 'Australian football' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const rule = async () => (await call('GET', '/api/recordings/rules')).body.find(r => r.id === made.body.id);
    assert.deepEqual((await rule()).nextGame, { gameId: 'espn:australian-football/afl:450', start: NOW + 10 * H, booked: false },
        'the AFL game (no airing yet, so nothing booked), never the AFLW one the maker does not follow');
    assert.equal((await rule()).upcoming, 0);
    const engine = load('services/recordingEngine.mts');
    const s = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_2', channelName: 'Fox Footy 2', title: 'Sydney v Hawthorn',
        programStart: NOW + 10 * H, programEnd: NOW + 13 * H, gameId: 'espn:australian-football/afl:450' });
    assert.deepEqual((await rule()).nextGame, { gameId: 'espn:australian-football/afl:450', start: NOW + 10 * H, booked: true },
        'booked by a schedule that is not the team rule\'s');
    assert.equal((await rule()).upcoming, 0, 'the rule\'s own count is unchanged');
    // (Codex 3.15.0 round 1) a schedule being cancelled (marked before its stop is awaited) books nothing
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET cancelling = 1 WHERE id = ?').run(s.id);
    assert.equal((await rule()).nextGame.booked, false, 'a schedule being cancelled books nothing');
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET cancelling = NULL WHERE id = ?').run(s.id);
    await engine.cancelScheduled(s.id);
    assert.equal((await rule()).nextGame.booked, false, 'a cancelled schedule books nothing');
    // (Codex 3.15.0 round 1, spoilers) a game under way is no longer next, by its start alone: its final changes nothing
    dashboard.store().ingest([game('espn:australian-football/afl:451', 'AFL', NOW - 5 * 60000, 'Hawthorn', 'Carlton')], NOW - 400);
    assert.equal((await rule()).nextGame.gameId, 'espn:australian-football/afl:450', 'a game that has started is not next');
    prefs.setFollows(user.id, { sports: [] });
    assert.equal((await rule()).nextGame, null, 'dormant: its maker follows none of the sport\'s competitions');
    const others = (await call('GET', '/api/recordings/rules')).body.filter(r => r.kind !== 'team');
    assert.ok(others.every(r => !('nextGame' in r)), 'team rules only');
});

// D-88 (Codex round 1 on 1165, high): with two main providers, disabling one leaves the game listed on the other only. The
// booking on the disabled one was cancelled and made again there, or moved to the other airing's time.
test('disabling a provider neither cancels nor moves what a rule booked on it, and no new booking lands on it', async () => {
    const rules = load('services/recordingRules.mts'), engine = load('services/recordingEngine.mts'), d = sqlite.getDb();
    const { bumpLibraryRev } = load('services/libraryRev.mts');
    for (const r of rules.list()) rules.remove(r.id); // the earlier tests' rules book too
    const other = await db.sources.create({ type: 'm3u', name: 'Second', url: 'http://provider.invalid/second.m3u' });
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'Other Footy', 'Sport', 9, 'of', 'of', 0, 'http://provider.invalid/9.ts')`).run(`${other.id}:pos_1`, other.id);
    const toggle = async () => { await db.sources.toggleEnabled(source.id); bumpLibraryRev(); };
    const air = (channel, start, title) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
        VALUES (?, ?, ?, ?, ?, '["Sport"]', 8, NULL)`).run(channel, source.id, start, start + 2 * H, title);
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Port Adelaide'] }] });

    for (const [kind, match, a, b, at] of [['team', 'Port Adelaide', 'Port Adelaide', 'Brisbane', 14], ['sport', 'AFL', 'Fitzroy', 'Melbourne', 44]]) {
        const start = NOW + at * H, title = `AFL: ${a} v ${b}`;
        dashboard.store().ingest([game(`espn:australian-football/afl:88${at}`, 'AFL', start, a, b)], Date.now() - 300 + at);
        air('ff', start, title);
        sportsEvents.reset();
        const { rule } = rules.create(kind === 'team' ? { kind, match, sport: 'Australian football' } : { kind, match }, user.id);
        await rules.evaluate({ fresh: true });
        const mine = () => scheduled.listUpcoming().filter(s => s.rule_id === rule.id && s.title.includes(a)).map(s => [s.id, s.source_id, s.program_start, s.status]);
        const booked = mine();
        assert.deepEqual(booked.map(r => r.slice(1)), [[source.id, start, 'scheduled']], `${kind}: booked on the first provider`);
        air('of', start + 40 * 60000, title); // the other provider's airing begins later
        await toggle();
        await rules.evaluate({ fresh: true });
        assert.deepEqual(mine().find(r => r[0] === booked[0][0]), booked[0], `${kind}: the booking stands as it was`);
        assert.equal(mine().length, 1, `${kind}: and its game is not booked twice`);
        await toggle();
        rules.remove(rule.id);
    }

    // the game moves to the other provider's channel, which is disabled after the pass read it: the booking is kept
    {
        const start = NOW + 16 * H, title = 'AFL: Port Adelaide v Hobart';
        dashboard.store().ingest([game('espn:australian-football/afl:891', 'AFL', start, 'Port Adelaide', 'Hobart')], Date.now() - 150);
        air('ff', start, title);
        sportsEvents.reset();
        const { rule } = rules.create({ kind: 'team', match: 'Port Adelaide', sport: 'Australian football' }, user.id);
        await rules.evaluate({ fresh: true });
        const mine = () => scheduled.listUpcoming().filter(s => s.rule_id === rule.id && s.title.includes('Hobart')).map(s => [s.id, s.source_id, s.status]);
        const booked = mine();
        assert.equal(booked.length, 1);
        d.prepare('DELETE FROM epg_programs WHERE title = ?').run(title);
        air('of', start, title);
        sportsEvents.reset();
        await sportsEvents.eventsFor({ hours: 72 }); // read with both providers on
        const flip = async () => { await db.sources.toggleEnabled(other.id); bumpLibraryRev(); };
        const candidates = await rules.teamCandidates(rule, Date.now());
        assert.ok(candidates.some(c => c.sourceId === other.id));
        await flip();
        await rules._pairGames(rule, candidates);
        assert.deepEqual(mine(), booked);
        await flip();
        rules.remove(rule.id);
    }

    // disabled after the pass read the channels, before the booking is written
    const start = NOW + 15 * H;
    dashboard.store().ingest([game('espn:australian-football/afl:890', 'AFL', start, 'Port Adelaide', 'Gold Coast')], Date.now() - 100);
    air('ff', start, 'AFL: Port Adelaide v Gold Coast');
    sportsEvents.reset();
    const { rule } = rules.create({ kind: 'team', match: 'Port Adelaide', sport: 'Australian football' }, user.id);
    const real = engine.scheduleFromProgram;
    let off = false;
    replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', async (o) => { if (!off) { off = true; await toggle(); } return real(o); });
    try { await rules.evaluate({ fresh: true }); } finally { replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', real); }
    assert.ok(off, 'the rule had something to book');
    assert.deepEqual(scheduled.listUpcoming().filter(s => s.rule_id === rule.id && s.title.includes('Gold Coast')), []);
    await toggle();
    rules.remove(rule.id);
});

// Refs #468: a pass right after the backups changed places can still read the games as they were listed before, on what is a backup now. It
// put what had just moved to the new primary back on the old one.
for (const kind of ['game', 'team']) test(`a ${kind} rule leaves a booking on the new primary when the listings it reads are the old one's`, async () => {
    const rules = load('services/recordingRules.mts');
    const d = sqlite.getDb(), n = kind === 'game' ? 71 : 72, id = `espn:australian-football/afl:${n}`, at = NOW + (kind === 'game' ? 10 : 14) * H;
    const teams = kind === 'game' ? ['Adelaide', 'Brisbane'] : ['North Melbourne', 'Port Adelaide'];
    dashboard.store().ingest([game(id, 'AFL', at, ...teams)], NOW);
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff2', source.id, at, at + 3 * H, `AFL: ${teams.join(' v ')}`, '["Sport"]', 8, null);
    sportsEvents.reset();
    const made = await call('POST', '/api/recordings/rules', kind === 'game' ? { kind, gameId: id } : { kind, match: teams[0], sport: 'Australian football' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const booked = () => d.prepare(`SELECT id, source_id AS source, status FROM scheduled_recordings WHERE sport_game_id = ? ORDER BY id`).all(id);
    const [before] = booked();
    assert.deepEqual([before?.source, before?.status], [source.id, 'scheduled']);
    const next = await db.sources.create({ type: 'm3u', name: 'Next', url: 'http://next.invalid/x.m3u' });
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'Footy Two', 'Sport', 1, 'n2', 'n2', 0, 'http://next.invalid/1.ts')`).run(`${next.id}:pos_1`, next.id);
    const role = d.prepare(`UPDATE app_sources SET data = json_set(data, '$.role', ?) WHERE id = ?`);
    try {
        role.run('backup', source.id);
        d.prepare(`UPDATE scheduled_recordings SET source_id = ?, channel_item_id = 'pos_1', channel_stable_id = 'n2' WHERE id = ?`).run(next.id, before.id);
        await rules.evaluate({ fresh: true });
        assert.deepEqual(booked(), [{ id: before.id, source: next.id, status: 'scheduled' }]);
    } finally {
        role.run('primary', source.id);
        rules.remove(made.body.id);
        d.prepare('DELETE FROM playlist_items WHERE source_id = ?').run(next.id);
        await db.sources.delete(next.id);
    }
});

// Last here: it deletes the provider the tests above use.
test('a pass under way when the provider is deleted books nothing on it', async () => {
    const rules = load('services/recordingRules.mts'), engine = load('services/recordingEngine.mts'), d = sqlite.getDb(), removal = load('services/providerRemoval.mts');
    const { bumpLibraryRev } = load('services/libraryRev.mts');
    for (const r of rules.list()) rules.remove(r.id);
    await db.sources.create({ type: 'm3u', name: 'Second', url: 'http://provider.invalid/second.m3u', role: 'backup', priority: 1 });
    const air = (channel, start, title) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
        VALUES (?, ?, ?, ?, ?, '["Sport"]', 8, NULL)`).run(channel, source.id, start, start + 2 * H, title);
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Port Adelaide'] }] });
    // deleted after the pass read the channels, before the booking is written
    const start = NOW + 15 * H;
    dashboard.store().ingest([game('espn:australian-football/afl:890', 'AFL', start, 'Port Adelaide', 'Gold Coast')], Date.now() - 100);
    air('ff', start, 'AFL: Port Adelaide v Gold Coast');
    sportsEvents.reset();
    const { rule } = rules.create({ kind: 'team', match: 'Port Adelaide', sport: 'Australian football' }, user.id);
    const real = engine.scheduleFromProgram;
    let off = false;
    replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', async (o) => {
        if (!off) { off = true; removal.remove(source.id, removal.report(source.id).token, () => {}); bumpLibraryRev(); }
        return real(o);
    });
    try { await rules.evaluate({ fresh: true }); } finally { replaceExport(load('services/recordingSchedules.mts'), 'scheduleFromProgram', real); }
    assert.ok(off, 'the rule had something to book');
    assert.deepEqual(scheduled.listUpcoming().filter(s => s.rule_id === rule.id && s.title.includes('Gold Coast')), []);
});
