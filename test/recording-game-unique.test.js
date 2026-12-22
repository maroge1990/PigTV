const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// #329: one game, one active schedule. POST /recordings/schedule told schedules apart by source, channel and start only,
// so two clients (or a client and a rule) could record one game twice on two channels, with two provider connections.
// Now a schedule for a `gameId` that an active schedule (scheduled, waiting, recording) already has answers 200 with
// that one and `alreadyScheduled: true`, and makes nothing; the check and the insert are one transaction.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-game-unique-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');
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
    console.log = () => {};
    initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    item.run(`${source.id}:pos_1`, source.id, 'pos_1', 'Fox Footy', 1, 'ff', 'ff', 'http://provider.invalid/1.ts');
    item.run(`${source.id}:pos_2`, source.id, 'pos_2', 'Fox Footy 2', 2, 'ff2', 'ff2', 'http://provider.invalid/2.ts');
    item.run(`${source.id}:pos_3`, source.id, 'pos_3', 'Kayo 3', 3, 'k3', 'k3', 'http://provider.invalid/3.ts');
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff', source.id, NOW + 2 * H, NOW + 5 * H, 'AFL: Collingwood v Carlton', '["Sport"]', 8, null);
    user = await db.users.create({ username: 'mark', role: 'admin' });
    token = auth.generateToken(user);
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    dashboard.store().ingest([game('espn:australian-football/afl:1', 'AFL', NOW + 2 * H + 10 * 60000, 'Collingwood', 'Carlton')], NOW - 1000);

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
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

async function call(method, route, body) {
    const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch { /* none */ }
    return { status: res.status, body: json };
}

const on = (item, name, start, extra = {}) => ({ sourceId: source.id, channelItemId: item, channelName: name, title: 'A game',
    programStart: start, programEnd: start + 2 * H, ...extra });
const ofGame = (id) => sqlite.getDb().prepare(`SELECT id, channel_name, status FROM scheduled_recordings WHERE sport_game_id = ? ORDER BY id`).all(id);

test('#329: the same game on another channel answers 200 with the first schedule, alreadyScheduled, and makes no row', async () => {
    const first = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', NOW + 10 * H, { gameId: 'g:one' }));
    assert.equal(first.status, 201);
    assert.equal(first.body.alreadyScheduled, undefined);
    const second = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 10 * H + 30 * 60000, { gameId: 'g:one' }));
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id);
    assert.equal(second.body.alreadyScheduled, true);
    assert.equal(second.body.channel_name, 'Fox Footy 2', 'the existing schedule, so a client can say where it records');
    assert.equal(second.body.endsWith, 'event', 'listed as GET /scheduled lists it');
    assert.deepEqual(ofGame('g:one').map(r => r.channel_name), ['Fox Footy 2']);
    assert.equal(sqlite.getDb().prepare(`SELECT COUNT(*) AS n FROM scheduled_recordings WHERE channel_name = 'Fox Footy' AND program_start = ?`)
        .get(NOW + 10 * H + 30 * 60000).n, 0);
});

test('#329: two schedules of one game sent back to back, neither awaited: one row, both answers name it', async () => {
    const [a, b] = await Promise.all([
        call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 12 * H, { gameId: 'g:race' })),
        call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', NOW + 12 * H, { gameId: 'g:race' }))]);
    assert.deepEqual([a.status, b.status].sort(), [200, 201]);
    assert.equal(a.body.id, b.body.id);
    assert.equal(ofGame('g:race').length, 1);
    // the engine itself, as rules call it: both started in one tick
    const engine = load('services/recordingEngine.mts');
    const [x, y] = await Promise.all([
        engine.scheduleFromProgram({ ...on('pos_1', 'Fox Footy', NOW + 14 * H), gameId: 'g:engine' }),
        engine.scheduleFromProgram({ ...on('pos_2', 'Fox Footy 2', NOW + 14 * H), gameId: 'g:engine' })]);
    assert.equal(x.id, y.id);
    assert.equal(ofGame('g:engine').length, 1);
});

test('#329: a completed, cancelled or failed schedule of the game does not block a new one', async () => {
    for (const [n, status] of ['completed', 'cancelled', 'failed', 'missed'].entries()) {
        const id = `g:${status}`, at = NOW + 16 * H + n * 60000; // each its own slot (another game's would answer with that one)
        const old = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', at, { gameId: id }));
        scheduled.setStatus(old.body.id, status);
        const again = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', at, { gameId: id }));
        assert.equal(again.status, 201, status);
        assert.notEqual(again.body.id, old.body.id);
        assert.equal(again.body.alreadyScheduled, undefined);
    }
});

test('#329: schedules without a gameId are as before (one per channel and start, each its own)', async () => {
    const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 18 * H));
    const b = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', NOW + 18 * H));
    const c = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 18 * H));
    assert.deepEqual([a.status, b.status, c.status], [201, 201, 201]);
    assert.notEqual(a.body.id, b.body.id);
    assert.equal(c.body.id, a.body.id, 'the same programme is still the same schedule');
    assert.ok([a, b, c].every(r => r.body.alreadyScheduled === undefined));
});

test('#329: a "Record every game" rule finds the game set to record on another channel: it makes no second, and leaves it as it is', async () => {
    const gameId = 'espn:australian-football/afl:1';
    const mine = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', NOW + 2 * H, { gameId }));
    assert.equal(mine.status, 201);
    const rule = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Collingwood', sport: 'australian football' });
    assert.equal(rule.status, 201, JSON.stringify(rule.body));
    assert.equal(rule.body.scheduled, 0);
    assert.deepEqual(ofGame(gameId).map(r => [r.id, r.channel_name, r.status]), [[mine.body.id, 'Fox Footy 2', 'scheduled']]);
    assert.equal(scheduled.getById(mine.body.id).rule_id, null, 'the viewer\'s schedule is not taken over by the rule');
    // a later evaluation keeps it so
    await load('services/recordingRules.mts').evaluate();
    assert.deepEqual(ofGame(gameId).map(r => [r.id, r.status]), [[mine.body.id, 'scheduled']]);
});

// Codex round 1 of #329 (high): the web's "Record on B instead" scheduled B (now answered with A) and cancelled A, so a
// game could end up recorded nowhere, or a live capture be stopped. The server now moves the schedule in one transaction.
const row = (id) => sqlite.getDb().prepare('SELECT id, source_id, channel_item_id, channel_name, program_start, status, sport_game_id, rule_id FROM scheduled_recordings WHERE id = ?').get(id);

test('#329 move: a scheduled game moves to another channel and time, the same row with its game and padding', async () => {
    const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 30 * H, { gameId: 'g:move', preBufferMin: 4, postBufferMin: 25 }));
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'waiting', error = 'x' WHERE id = ?`).run(a.body.id);
    const moved = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_2', 'Fox Footy 2', NOW + 30 * H + 1800000));
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual([moved.body.id, moved.body.channel_name, moved.body.program_start, moved.body.status, moved.body.endsWith],
        [a.body.id, 'Fox Footy 2', NOW + 30 * H + 1800000, 'scheduled', 'event']);
    const r = sqlite.getDb().prepare('SELECT * FROM scheduled_recordings WHERE id = ?').get(a.body.id);
    assert.deepEqual([r.channel_item_id, r.sport_game_id, r.pre_buffer_min, r.post_buffer_min, r.error], ['pos_2', 'g:move', 4, 25, null]);
    assert.equal(ofGame('g:move').length, 1);
});

test('#329 move: refused while recording or once finished, and for a target scheduling would refuse; nothing changes', async () => {
    const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 32 * H, { gameId: 'g:refuse' }));
    const was = row(a.body.id);
    for (const bad of [{ channelItemId: undefined }, { programEnd: NOW + 32 * H - 1 }, { sourceId: 'x' }]) {
        const r = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, { ...on('pos_2', 'Fox Footy 2', NOW + 32 * H), ...bad });
        assert.equal(r.status, 400, JSON.stringify(bad));
        assert.deepEqual(row(a.body.id), was, 'untouched');
    }
    scheduled.setStatus(a.body.id, 'recording');
    const live = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_2', 'Fox Footy 2', NOW + 32 * H));
    assert.deepEqual([live.status, live.body.error], [409, 'It is already recording on Fox Footy; stop it first to record on another channel.']);
    assert.deepEqual(row(a.body.id), { ...was, status: 'recording' });
    scheduled.setStatus(a.body.id, 'completed');
    assert.equal((await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_2', 'Fox Footy 2', NOW + 32 * H))).status, 409);
    assert.equal((await call('POST', '/api/recordings/scheduled/999999/move', on('pos_2', 'Fox Footy 2', NOW + 32 * H))).status, 404);
});

test('#329 move: a schedule of the game made on C at the same time, and one already on the target, are never clobbered', async () => {
    const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 34 * H, { gameId: 'g:both' }));
    const [moved, onC] = await Promise.all([
        call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_2', 'Fox Footy 2', NOW + 34 * H)),
        call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', NOW + 34 * H, { gameId: 'g:both' }))]);
    assert.equal(moved.status, 200);
    assert.deepEqual([onC.status, onC.body.id, onC.body.alreadyScheduled], [200, a.body.id, true]);
    assert.deepEqual(ofGame('g:both').map(r => [r.id, r.channel_name, r.status]), [[a.body.id, 'Fox Footy 2', 'scheduled']]);
    // another programme's schedule already on the target: 409, both as they were
    const other = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', NOW + 36 * H));
    const b = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 36 * H, { gameId: 'g:taken' }));
    const [o, w] = [row(other.body.id), row(b.body.id)];
    const r = await call('POST', `/api/recordings/scheduled/${b.body.id}/move`, on('pos_3', 'Kayo 3', NOW + 36 * H));
    assert.deepEqual([r.status, r.body.error], [409, 'Something else is already set to record on Kayo 3 at that time.']);
    assert.deepEqual([row(other.body.id), row(b.body.id)], [o, w]);
});

// Codex round 1 of #329 (high): a rule whose hit is a schedule it found already set (another rule's, or a viewer's)
// then "reconciled" it as its own on every evaluation: moved it to the rule's airing time, linked its game.
test('#329 rules: a rule never changes another rule\'s (or a viewer\'s) schedule of the game, however often it is evaluated', async () => {
    const gameId = 'espn:australian-football/afl:2';
    sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('ff', source.id, NOW + 20 * H, NOW + 23 * H, 'AFL: Collingwood v Essendon', '["Sport"]', 8, null);
    dashboard.store().ingest([game(gameId, 'AFL', NOW + 20 * H + 10 * 60000, 'Collingwood', 'Essendon')], NOW);
    sportsEvents.reset();
    // Another rule's schedule of the game: on Fox Footy 2, an hour later than the airing the team rule picks.
    const s = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', NOW + 21 * H, { gameId }));
    assert.equal(s.status, 201);
    const other = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Richmond', sport: 'australian football' });
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET rule_id = ? WHERE id = ?').run(other.body.id, s.body.id);
    const before = row(s.body.id);
    assert.deepEqual([before.channel_name, before.program_start, before.rule_id], ['Fox Footy 2', NOW + 21 * H, other.body.id]);
    const team = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Collingwood', sport: 'australian football' });
    assert.ok([200, 201].includes(team.status));
    for (let i = 0; i < 3; i++) {
        await load('services/recordingRules.mts').evaluate();
        assert.deepEqual(row(s.body.id), before, `evaluation ${i + 1}: left as it was`);
    }
    assert.equal(ofGame(gameId).length, 1, 'and no second schedule of the game');
});

// #347 (Codex, high): a cricket Test's days share one game id (the match's C-R card id, C-S `card`); with day one's
// schedule still active, day two's Record answered "already scheduled" and made nothing. One active schedule per airing.
test('#347: the next day of a multi-day match is its own schedule; the same day on another channel is still the same', async () => {
    const gameId = 'espn:cricket/24203:1525661';
    const day1 = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 30 * H, { gameId }));
    assert.equal(day1.status, 201);
    scheduled.setStatus(day1.body.id, 'recording');
    const day2 = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 54 * H, { gameId }));
    assert.equal(day2.status, 201, 'day two while day one records: a second schedule');
    assert.notEqual(day2.body.id, day1.body.id);
    assert.equal(day2.body.gameId, gameId);
    const sameDay = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', NOW + 54 * H + 30 * 60000, { gameId }));
    assert.deepEqual([sameDay.status, sameDay.body.id, sameDay.body.alreadyScheduled], [200, day2.body.id, true]);
    assert.equal(ofGame(gameId).length, 2);
});

// #347 (Codex sign-off, medium): the overlap read the schedule's end after the guide had moved it on (an overrun), so a
// replay of the game listed separately, starting inside that extension, was answered "already scheduled".
test('#347: the overlap is the guide slot made for: a replay inside a schedule\'s guide extension is its own; a simulcast still the same', async () => {
    const gameId = 'espn:australian-football/afl:4242';
    const start = NOW + 80 * H;
    const live = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', start, { gameId }));
    assert.equal(live.status, 201);
    // the guide moved its end on by 2 h (recordingGuideEnd.apply), and it is recording
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ?, program_end_original = ?, status = ? WHERE id = ?')
        .run(start + 4 * H, start + 2 * H, 'recording', live.body.id);
    const replay = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', start + 3 * H, { gameId }));
    assert.equal(replay.status, 201, 'a separately listed airing inside the extension: its own schedule');
    const simulcast = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', start + 30 * 60000, { gameId }));
    assert.deepEqual([simulcast.status, simulcast.body.id], [200, live.body.id], 'the same airing on another channel: the same');
});

// #347 (Codex sign-off, medium): a move checked only its exact target, so a game's first airing moved onto a third channel
// during its second airing left two active schedules of one game at one time.
test('#347 move: never onto an airing another active schedule of the same game overlaps; both stay as they were', async () => {
    const gameId = 'espn:cricket/24203:9999';
    const day1 = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 100 * H, { gameId }));
    const day2 = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 124 * H, { gameId }));
    assert.deepEqual([day1.status, day2.status], [201, 201]);
    const [a, b] = [row(day1.body.id), row(day2.body.id)];
    const r = await call('POST', `/api/recordings/scheduled/${day1.body.id}/move`, on('pos_3', 'Kayo 3', NOW + 124 * H + 30 * 60000));
    assert.deepEqual([r.status, r.body.error], [409, 'This game is already set to record on Fox Footy at that time.']);
    assert.deepEqual([row(day1.body.id), row(day2.body.id)], [a, b]);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end_original = ? WHERE id = ?').run(NOW + 101 * H, day1.body.id);
    const ok = await call('POST', `/api/recordings/scheduled/${day1.body.id}/move`, on('pos_3', 'Kayo 3', NOW + 100 * H + 30 * 60000));
    assert.equal(ok.status, 200, 'its own airing on another channel still moves');
    assert.equal(sqlite.getDb().prepare('SELECT program_end_original o FROM scheduled_recordings WHERE id = ?').get(day1.body.id).o, null,
        'the old programme\'s guide end does not go with it (the game\'s airing is the new slot)');
});

// #347 (Mark, 19 Nov): no slotTaken refusal: a request for game B at a channel and start whose schedule is game A's
// answers with that schedule (201), as before (0875); the Apple client refuses an answer naming another game.
test('#347: a slot recording another game answers with its schedule (201, its own gameId), as 0875 did', async () => {
    const at = NOW + 50 * H;
    const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', at, { gameId: 'g:slot-a' }));
    const b = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', at, { gameId: 'g:slot-b' }));
    assert.deepEqual([b.status, b.body.id, b.body.gameId], [201, a.body.id, 'g:slot-a']);
    assert.deepEqual(ofGame('g:slot-b'), []);
});

// 1083 (Apple Codex round 2, medium): a move onto where the schedule already is (a retry whose answer was lost, a stale
// page) writes nothing: its rule link and clash choice stay.
test('1083 move: onto the airing it is already on changes nothing', async () => {
    const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 46 * H, { gameId: 'g:same' }));
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET clash_winner = 1, chosen_at = 123 WHERE id = ?').run(a.body.id);
    const was = row(a.body.id);
    const again = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_1', 'Fox Footy', NOW + 46 * H));
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.id, a.body.id);
    assert.deepEqual(row(a.body.id), was, 'nothing written');
    assert.deepEqual(sqlite.getDb().prepare('SELECT clash_winner, chosen_at FROM scheduled_recordings WHERE id = ?').get(a.body.id),
        { clash_winner: 1, chosen_at: 123 }, 'the clash choice stays');
});

// Codex fix check of 1083: the same airing is told by the feed's identity and the start. A position recycled to another
// feed still moves (high); a retry after the guide moved the end, or after the feed was listed elsewhere, writes nothing.
test('1083 move: a recycled position still moves; a retry after a guide or lineup change writes nothing', async () => {
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    try {
        const a = await call('POST', '/api/recordings/schedule', on('pos_7', 'Feed A', NOW + 48 * H, { gameId: 'g:recycled' }));
        d.prepare("UPDATE scheduled_recordings SET channel_stable_id = 'fa' WHERE id = ?").run(a.body.id);
        // a sync lists feed A at pos_6 and gives pos_7 to feed B; the client asks for feed B
        item.run(`${source.id}:pos_7`, source.id, 'pos_7', 'Feed B', 7, 'fb', 'fb', 'http://provider.invalid/7.ts');
        item.run(`${source.id}:pos_6`, source.id, 'pos_6', 'Feed A', 6, 'fa', 'fa', 'http://provider.invalid/6.ts');
        const toB = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_7', 'Feed B', NOW + 48 * H, { stableId: 'fb' }));
        assert.equal(toB.status, 200, JSON.stringify(toB.body));
        assert.equal(d.prepare('SELECT channel_stable_id FROM scheduled_recordings WHERE id = ?').get(a.body.id).channel_stable_id, 'fb',
            'moved to feed B, not left on A');

        // the guide moves the end on 10 min; a retry with the old end (and feed B now listed at pos_5) writes nothing
        d.prepare("UPDATE playlist_items SET stable_id = 'fx', tvg_id = 'fx', name = 'Other' WHERE id = ?").run(`${source.id}:pos_7`);
        item.run(`${source.id}:pos_5`, source.id, 'pos_5', 'Feed B', 5, 'fb', 'fb', 'http://provider.invalid/5.ts');
        d.prepare("UPDATE scheduled_recordings SET program_end_original = program_end, program_end = program_end + 600000, status = 'waiting', clash_winner = 1 WHERE id = ?").run(a.body.id);
        const before = d.prepare('SELECT * FROM scheduled_recordings WHERE id = ?').get(a.body.id);
        const retry = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_7', 'Feed B', NOW + 48 * H, { stableId: 'fb' }));
        assert.equal(retry.status, 200, JSON.stringify(retry.body));
        assert.deepEqual(d.prepare('SELECT * FROM scheduled_recordings WHERE id = ?').get(a.body.id), before, 'every field kept');
    } finally {
        d.prepare('DELETE FROM playlist_items WHERE id IN (?, ?, ?)').run(`${source.id}:pos_5`, `${source.id}:pos_6`, `${source.id}:pos_7`);
    }
});

// 1080 (Apple Codex review, high): a move onto an airing that has already ended is refused (409), the schedule kept.
test('1080 move: onto an airing already over: 409 and the schedule as it was', async () => {
    const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 44 * H, { gameId: 'g:over' }));
    const was = row(a.body.id);
    const over = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`,
        { ...on('pos_2', 'Fox Footy 2', Date.now() - 3 * H), programEnd: Date.now() - 60000 });
    assert.equal(over.status, 409, JSON.stringify(over.body));
    assert.match(over.body.error, /already ended/);
    assert.deepEqual(row(a.body.id), was, 'the schedule as it was');
});

// 1080 (#329, Codex round 2 on 1.6.2, high): the move names the channel by position (pos_N), which a lineup sync can hand
// to another channel after the client loaded. With `stableId` the move records that channel wherever it is now listed,
// and refuses (409, nothing changed) when it has gone.
test('1080 move: stableId records that channel after a sync moved it to another position; gone, 409 and the schedule as it was', async () => {
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    item.run(`${source.id}:pos_8`, source.id, 'pos_8', 'Kayo 8', 8, 'k8', 'k8', 'http://provider.invalid/8.ts');
    try {
        const a = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 40 * H, { gameId: 'g:stable' }));
        // the client loaded Kayo 8 at pos_8; a sync then lists it at pos_9 and puts another channel at pos_8
        d.prepare(`UPDATE playlist_items SET name = 'Something Else', stable_id = 'se', tvg_id = 'se' WHERE id = ?`).run(`${source.id}:pos_8`);
        item.run(`${source.id}:pos_9`, source.id, 'pos_9', 'Kayo 8', 9, 'k8', 'k8', 'http://provider.invalid/9.ts');
        const moved = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_8', 'Kayo 8', NOW + 40 * H, { stableId: 'k8' }));
        assert.equal(moved.status, 200, JSON.stringify(moved.body));
        const r = d.prepare('SELECT channel_item_id, channel_stable_id, channel_name FROM scheduled_recordings WHERE id = ?').get(a.body.id);
        assert.deepEqual(r, { channel_item_id: 'pos_9', channel_stable_id: 'k8', channel_name: 'Kayo 8' }, 'the channel the client chose');

        const was = row(a.body.id);
        const gone = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_8', 'Kayo 8', NOW + 40 * H + H, { stableId: 'nolonger' }));
        assert.equal(gone.status, 409, JSON.stringify(gone.body));
        assert.match(gone.body.error, /no longer/);
        assert.deepEqual(row(a.body.id), was, 'the schedule as it was');
        // without a stableId: today's behaviour, the position as given
        const plain = await call('POST', `/api/recordings/scheduled/${a.body.id}/move`, on('pos_8', 'Something Else', NOW + 40 * H));
        assert.equal(plain.status, 200);
        assert.equal(row(a.body.id).channel_item_id, 'pos_8');
    } finally {
        d.prepare('DELETE FROM playlist_items WHERE id IN (?, ?)').run(`${source.id}:pos_8`, `${source.id}:pos_9`);
    }
});

test('POST /schedule with a stableId records that channel wherever it is listed; gone is a 409 and a bad one a 400, nothing made', async () => {
    const rows = () => sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM scheduled_recordings').get().n;
    // the page still lists Fox Footy 2 at pos_1
    const made = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy 2', NOW + 90 * H, { stableId: 'ff2' }));
    assert.deepEqual([made.status, made.body.channel_item_id, made.body.channel_stable_id], [201, 'pos_2', 'ff2']);
    const before = rows();
    const gone = await call('POST', '/api/recordings/schedule', on('pos_1', 'Old Channel', NOW + 94 * H, { stableId: 'gone' }));
    assert.deepEqual([gone.status, gone.body.code], [409, 'channel_gone']);
    assert.match(gone.body.error, /^Old Channel is no longer in the channel list/);
    for (const stableId of ['', '  ', 7]) assert.equal((await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 94 * H, { stableId }))).status, 400);
    assert.equal(rows(), before);
});

test('a channel missing while its playlist syncs is "try again", for a recording and for a series rule', async () => {
    const sync = load('services/syncService'), real = sync.isSyncing;
    sync.isSyncing = (id) => Number(id) === source.id;
    try {
        const one = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 98 * H, { stableId: 'not-back-yet' }));
        const series = await call('POST', '/api/recordings/rules', { kind: 'series', match: 'News', sourceId: source.id, channelId: 'pos_1', stableId: 'not-back-yet' });
        assert.deepEqual([one.status, series.status], [503, 503]);
        assert.match(one.body.error, /being updated\. Try again/);
        assert.equal((await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW + 98 * H, { stableId: 'ff' }))).status, 201, 'one that is listed is recorded');
    } finally { sync.isSyncing = real; }
});
