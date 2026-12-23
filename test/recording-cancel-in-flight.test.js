const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #347: a cancel (DELETE /recordings/scheduled/:id) of a schedule that records can take a while (its capture stops first).
// A client whose connection dropped meanwhile records the same programme again: the schedule request was answered with
// the schedule being cancelled (alreadyScheduled, or the same programme), which the cancel then ended: no recording. The
// schedule is now `cancelling` from the cancel's first moment: a new request makes a new schedule; the old one is listed
// as `cancelling` until the cancel ends; a cancel that fails leaves it as it was.
const sandbox = serverSandbox('cancel-in-flight');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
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
    removeSandbox(sandbox);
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


const { EventEmitter } = require('node:events');
const engine = load('services/recordingEngine.mts');
const GAME = 'espn:australian-football/afl:347';
const START = NOW + 6 * H;

/** A capture in progress for schedule `id` whose stop waits for `release()` (or fails with `fail()`). */
function capturing(id) {
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?`).run(id);
    const proc = new EventEmitter();
    proc.stdin = { writable: true, destroyed: false, write() {}, end() {} };
    proc.kill = () => {};
    let release, fail;
    const exited = new Promise((res, rej) => { release = res; fail = rej; });
    exited.catch(() => {});
    engine._active.set(id, { proc, exited, stopRequested: false });
    return { release: () => { proc.emit('close'); release(); }, fail: (err) => { proc.emit('close'); fail(err); } };
}
const listed = async () => (await call('GET', '/api/recordings/scheduled')).body;
const status = (id) => sqlite.getDb().prepare('SELECT status FROM scheduled_recordings WHERE id = ?').get(id)?.status;

// #347 (Codex, Apple batch sign-off; Mark, 19 Nov): while the cancel is under way, a request for the same game's airing
// or the same channel and start is refused (409 `cancelling`, nothing made: a replacement would race the stop); once
// the cancel has finished it makes a new schedule.
test('a cancel in flight: the same game and airing, or the same programme, is refused 409 cancelling; once it has ended, a new schedule', async () => {
    const old = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', START, { gameId: GAME }));
    assert.equal(old.status, 201);
    const cap = capturing(old.body.id);
    const cancel = engine.cancelScheduled(old.body.id); // its connection dropped: nobody waits for it
    await new Promise(r => setImmediate(r));
    const during = (await listed()).find(r => r.id === old.body.id);
    assert.equal(during.status, 'cancelling', 'listed as cancelling while its capture stops');
    assert.ok(!('cancelling' in during), 'the mark itself stays internal');
    const count = () => sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM scheduled_recordings').get().n, before = count();
    const refused = { error: 'That recording is still being cancelled. Try again in a moment.', code: 'cancelling', scheduleId: old.body.id };
    const sameGameNow = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', START, { gameId: GAME }));
    assert.deepEqual([sameGameNow.status, sameGameNow.body], [409, refused], 'the same game on another channel');
    const sameProgrammeNow = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', START));
    assert.deepEqual([sameProgrammeNow.status, sameProgrammeNow.body], [409, refused], 'the same channel and start, no game');
    assert.equal(count(), before, 'nothing made');
    assert.equal((await call('PUT', `/api/recordings/scheduled/${old.body.id}`, { postBufferMin: 30 })).status, 404, 'nothing to change on it');
    cap.release();
    const done = await cancel;
    assert.equal(done.status, 'cancelled');
    assert.equal(status(old.body.id), 'cancelled');
    const sameGame = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', START, { gameId: GAME }));
    assert.equal(sameGame.status, 201, 'once cancelled: a new schedule');
    assert.notEqual(sameGame.body.id, old.body.id);
    const sameProgramme = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', START));
    assert.equal(sameProgramme.status, 201);
    assert.equal(status(sameGame.body.id), 'scheduled', 'the new one stands');
    assert.equal(status(sameProgramme.body.id), 'scheduled');
    const after = await listed();
    assert.ok(!after.some(r => r.id === old.body.id), 'gone from the list once cancelled');
    assert.ok(after.some(r => r.id === sameGame.body.id));
    for (const id of [sameGame.body.id, sameProgramme.body.id]) await engine.cancelScheduled(id);
});

test('a cancel that fails: the schedule is as it was (recording), listed so, and found again by the same game', async () => {
    const old = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', START + 24 * H, { gameId: `${GAME}0` }));
    const cap = capturing(old.body.id);
    const cancel = engine.cancelScheduled(old.body.id);
    await new Promise(r => setImmediate(r));
    assert.equal((await listed()).find(r => r.id === old.body.id).status, 'cancelling');
    cap.fail(new Error('the capture would not stop'));
    await assert.rejects(cancel);
    assert.equal(status(old.body.id), 'recording');
    assert.equal((await listed()).find(r => r.id === old.body.id).status, 'recording');
    const again = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', START + 24 * H, { gameId: `${GAME}0` }));
    assert.deepEqual([again.status, again.body.id, again.body.alreadyScheduled], [200, old.body.id, true]);
    engine._active.delete(old.body.id);
});

test('a cancelling schedule is never started', async () => {
    const s = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', NOW - 60000));
    scheduled.setCancelling(s.body.id, true);
    assert.ok(!scheduled.findDueToStart(NOW).some(r => r.id === s.body.id), 'not due to start');
    assert.equal(engine._startStillWanted(scheduled.getById(s.body.id)), false);
    scheduled.setCancelling(s.body.id, false);
    await engine.cancelScheduled(s.body.id);
});

// Codex (high) on the mark: the tick read its due schedules, then awaited (settings, the shared feed, a provider); a
// schedule cancelled meanwhile was written back to `waiting` by the slots-full branch: a cancelled recording revived.
test('a schedule cancelled while a tick that picked it awaits stays cancelled, with every recording slot taken', async () => {
    const s = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', Date.now() - 60000, { programEnd: Date.now() + H }));
    assert.equal(s.status, 201);
    const fake = (id) => { const proc = new EventEmitter(); proc.stdin = { write() {}, end() {} }; proc.kill = () => {}; engine._active.set(id, { proc }); };
    fake(990001); fake(990002); // both slots (the default 2) in use
    try {
        const ticking = engine.tick(); // it has picked the schedule and awaits its settings
        await engine.cancelScheduled(s.body.id);
        await ticking;
        assert.equal(status(s.body.id), 'cancelled');
        await engine.tick();
        assert.equal(status(s.body.id), 'cancelled', 'and on the next tick');
    } finally {
        engine._active.delete(990001); engine._active.delete(990002);
    }
});

// Codex (high): a restart cleared every mark before reconciling, so a capture whose cancel the restart interrupted (its
// replacement already made) resumed beside the replacement: two active schedules of one game.
test('a restart finishes a cancel it interrupted (what it recorded kept, no resume) before anything resumes; the replacement stands', async () => {
    const os = require('node:os');
    const game = `${GAME}:restart`;
    const old = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', Date.now() - 10 * 60000, { gameId: game, programEnd: Date.now() + 2 * H }));
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-cancel-restart-'));
    const { recordings } = load('db/recordingsDb.mts');
    const rec = recordings.create({ scheduled_id: old.body.id, title: 't', channel_name: 'Fox Footy', channel_logo: null, source_id: source.id, channel_item_id: 'pos_1', file_path: path.join(workDir, 'x.mp4'), started_at: Date.now() - 5 * 60000 });
    recordings.setSegmentFields(rec.id, { work_dir: workDir, segment_state: 'capturing' });
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording', recording_id = ? WHERE id = ?`).run(rec.id, old.body.id);
    const pending = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', Date.now() + 5 * H, { gameId: `${game}:2` }));
    // a replacement committed before the server stopped (by a build before the #347 refusal, or written directly)
    const replacement = await call('POST', '/api/recordings/schedule', on('pos_2', 'Fox Footy 2', Date.now() - 10 * 60000, { gameId: `${game}:r`, programEnd: Date.now() + 2 * H }));
    assert.equal(replacement.status, 201);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run(game, replacement.body.id);
    scheduled.setCancelling(old.body.id, true);
    scheduled.setCancelling(pending.body.id, true);
    // the restart
    load('db/recordingsDb.mts').__resetInitForTests(); initSchema();
    await engine._reconcileOnStartup();
    assert.equal(status(old.body.id), 'cancelled', 'the interrupted cancel is finished');
    assert.equal(engine._continuations.has(old.body.id), false, 'never resumed');
    assert.notEqual(recordings.getById(rec.id).segment_state, 'capturing', 'its capture ended (what it recorded made into its file)');
    assert.equal(status(pending.body.id), 'cancelled', 'a pending one whose cancel was interrupted: cancelled too');
    assert.equal(scheduled.listCancelling().length, 0, 'no mark left');
    assert.equal(status(replacement.body.id), 'scheduled');
    const again = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', Date.now() - 5 * 60000, { gameId: game, programEnd: Date.now() + 2 * H }));
    assert.deepEqual([again.status, again.body.id], [200, replacement.body.id], 'the game\'s one active schedule is the replacement');
    await engine.cancelScheduled(replacement.body.id);
});

// 1.18.0 (Codex R1, R2, fix checks; high): an app's Cancel / Skip / Stop is sent after its 10 s Undo (or replayed later).
// One that has failed or been missed meanwhile must not be deleted with its failed files: POST .../cancel answers 409
// `ended` and changes nothing (the DELETE still deletes, 0207); an active one is cancelled; an unknown one is 410.
test('POST scheduled/:id/cancel: a failed or missed schedule answers 409 ended and nothing is deleted; an active one is cancelled', async () => {
    const failed = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', NOW + 20 * H));
    assert.equal(failed.status, 201);
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'failed' WHERE id = ?`).run(failed.body.id);
    const refused = await call('POST', `/api/recordings/scheduled/${failed.body.id}/cancel`);
    assert.deepEqual([refused.status, refused.body], [409, { error: 'That recording has already ended.', code: 'ended', status: 'failed' }]);
    assert.equal(status(failed.body.id), 'failed', 'kept');
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'missed' WHERE id = ?`).run(failed.body.id);
    assert.equal((await call('POST', `/api/recordings/scheduled/${failed.body.id}/cancel`)).status, 409, 'missed too');
    assert.equal(status(failed.body.id), 'missed');
    const deleted = await call('DELETE', `/api/recordings/scheduled/${failed.body.id}`);
    assert.deepEqual([deleted.status, deleted.body], [200, { deleted: true }], 'the DELETE: deleted, as before (0207)');
    const gone = await call('POST', `/api/recordings/scheduled/${failed.body.id}/cancel`);
    assert.deepEqual([gone.status, gone.body.code], [410, 'gone']);
    const active = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', NOW + 30 * H));
    const cancelled = await call('POST', `/api/recordings/scheduled/${active.body.id}/cancel`);
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, 'cancelled');
    assert.equal(status(active.body.id), 'cancelled');
});

// The web's Cancel waits 10 s for its Undo. A recording that starts after the page's last look, or a booking moved to
// another channel or airing meanwhile (it keeps its id), is not what the viewer cancelled: refused, and nothing changes.
test('POST scheduled/:id/cancel with its conditions: started or moved meanwhile answers 409 and nothing changes', async () => {
    const at = NOW + 50 * H, booked = await call('POST', '/api/recordings/schedule', on('pos_1', 'Fox Footy', at));
    const route = `/api/recordings/scheduled/${booked.body.id}`, expect = { sourceId: source.id, channelItemId: 'pos_1', stableId: 'ff', programStart: at };
    const cancel = async (body) => { const r = await call('POST', `${route}/cancel`, body); return [r.status, r.body.code, r.body.status]; };
    for (const bad of [{ notStarted: 'yes' }, { expect: {} }, { expect: 'pos_1' }, { expect: { ...expect, programStart: 'soon' } }]) {
        assert.equal((await cancel(bad))[0], 400, JSON.stringify(bad));
    }

    const capture = capturing(booked.body.id);
    assert.deepEqual(await cancel({ notStarted: true, expect }), [409, 'started', 'recording']);
    assert.equal(status(booked.body.id), 'recording', 'still recording');
    engine._active.delete(booked.body.id);
    capture.release();
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'scheduled' WHERE id = ?`).run(booked.body.id);

    const moved = await call('POST', `${route}/move`, { ...on('pos_2', 'Fox Footy 2', at), stableId: 'ff2' });
    assert.equal(moved.status, 200);
    assert.deepEqual(await cancel({ notStarted: true, expect }), [409, 'moved', 'scheduled'], 'another channel');
    const there = { ...expect, channelItemId: 'pos_2', stableId: 'ff2' };
    assert.deepEqual(await cancel({ expect: { ...there, programStart: at - H } }), [409, 'moved', 'scheduled'], 'another airing');
    assert.equal(status(booked.body.id), 'scheduled', 'kept');
    // The same channel at another place in the list is still that channel; without a stable id its place decides.
    assert.deepEqual(await cancel({ expect: { ...there, stableId: undefined, channelItemId: 'pos_9' } }), [409, 'moved', 'scheduled']);
    assert.deepEqual(await cancel({ notStarted: true, expect: { ...there, channelItemId: 'pos_9' } }), [200, undefined, 'cancelled']);
});

// #417 (the web's cancels now go here too): a booking that failed during the Undo with a failed recording and its partial
// file: the cancel-only route keeps the schedule, the recording row and the file; only the explicit DELETE removes them.
test('POST scheduled/:id/cancel on one that failed during the Undo keeps its failed recording row and partial file', async () => {
    const { recordings } = load('db/recordingsDb.mts');
    const booked = await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', NOW + 40 * H));
    assert.equal(booked.status, 201);
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-cancel-only-files-'));
    const file = path.join(workDir, 'partial.ts');
    fs.writeFileSync(file, 'partial capture');
    const rec = recordings.create({ scheduled_id: booked.body.id, title: 'A game', channel_name: 'Kayo 3', channel_logo: null, source_id: source.id,
        channel_item_id: 'pos_3', file_path: file, started_at: Date.now() - 60000 });
    sqlite.getDb().prepare(`UPDATE recordings SET status = 'failed' WHERE id = ?`).run(rec.id);
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'failed' WHERE id = ?`).run(booked.body.id); // during the Undo

    const refused = await call('POST', `/api/recordings/scheduled/${booked.body.id}/cancel`);
    assert.deepEqual([refused.status, refused.body.code, refused.body.status], [409, 'ended', 'failed']);
    assert.equal(status(booked.body.id), 'failed', 'the schedule is kept');
    assert.equal(recordings.getById(rec.id)?.status, 'failed', 'its failed recording row is kept');
    assert.ok(fs.existsSync(file), 'its partial file is kept');

    // The contrast: Recent problems' explicit Delete (0207) removes all three.
    const deleted = await call('DELETE', `/api/recordings/scheduled/${booked.body.id}`);
    assert.deepEqual([deleted.status, deleted.body], [200, { deleted: true }]);
    assert.equal(status(booked.body.id), undefined);
    assert.ok(!recordings.getById(rec.id), 'the DELETE removed the recording row');
    assert.ok(!fs.existsSync(file), 'the DELETE removed the file');
    fs.rmSync(workDir, { recursive: true, force: true });
});

test('either way of cancelling is kept as the viewer\'s own no, for the rules; one that fails, or a server\'s cancel, is not', async () => {
    const no = id => Boolean(sqlite.getDb().prepare('SELECT 1 FROM schedule_viewer_no WHERE schedule_id = ?').get(id));
    const book = async h => (await call('POST', '/api/recordings/schedule', on('pos_3', 'Kayo 3', NOW + h * H))).body.id;
    const [a, b, c, d] = [await book(60), await book(64), await book(68), await book(72)];
    await call('DELETE', `/api/recordings/scheduled/${a}`); await call('POST', `/api/recordings/scheduled/${b}/cancel`);
    await engine.cancelScheduled(c);
    const run = capturing(d), stopping = call('DELETE', `/api/recordings/scheduled/${d}`);
    for (let i = 0; i < 200 && !no(d); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(no(d), 'from the moment it is asked');
    run.fail(new Error('stuck'));
    assert.equal((await stopping).status, 500);
    engine._active.delete(d);
    assert.deepEqual([a, b, c, d].map(no), [true, true, false, false]);
});
