const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0207: failed/missed schedules can be deleted (with their failed recordings and files), and
// each login has its own resume position per recording. Same sandbox as recordings-async-io.
const sandbox = serverSandbox('delpos');

process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const auth = load('auth.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');

let server, base, tokenA, tokenB, deviceToken, dir;

async function request(method, route, token, body) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data };
}

before(async () => {
    dir = path.join(sandbox, 'recordings');
    fs.mkdirSync(dir, { recursive: true });
    const a = await db.users.create({ username: 'alice', role: 'admin', passwordHash: await auth.hashPassword('alice-password') });
    const b = await db.users.create({ username: 'bob', role: 'user', passwordHash: await auth.hashPassword('bob-password') });
    tokenA = auth.generateToken(a);
    tokenB = auth.generateToken(b);
    // A paired Apple TV: a device token names the user who approved the pairing.
    const deviceAuth = load('services/deviceAuth.mts');
    const pairing = deviceAuth.approvePairing(
        (() => { const c = 'TESTCODE'; sqlite.getDb().prepare('INSERT INTO pairing_codes (code, created_at, expires_at) VALUES (?, ?, ?)').run(c, Date.now(), Date.now() + 60000); return c; })(),
        a, { name: 'Living room', platform: 'tvos' });
    deviceToken = require('jsonwebtoken').sign({ id: a.id, username: a.username, role: a.role, deviceId: pairing.deviceId }, load('authSecret.mts').default, { expiresIn: '1h' });

    const app = express();
    app.use(express.json());
    app.use('/api/recordings', load('routes/recordings.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    sqlite.getDb().close();
    removeSandbox(sandbox);
});

let n = 0;
function makeSchedule(status) {
    const s = scheduled.create({ title: `Show ${++n}`, description: null, source_id: 1, channel_item_id: 'x', channel_name: 'ABC',
        channel_logo: null, program_start: Date.now() - 7200e3, program_end: Date.now() - 3600e3, pre_buffer_min: 0,
        post_buffer_min: 0, created_by: 1, created_at: Date.now() });
    return scheduled.setStatus(s.id, status, { error: 'boom' });
}
function makeRecording({ scheduleId = null, status = 'completed', durationSec = 1800, withFile = true, part = 1 } = {}) {
    const file = path.join(dir, `rec-${++n}.ts`);
    if (withFile) fs.writeFileSync(file, 'x'.repeat(2048));
    const r = recordings.create({ scheduled_id: scheduleId, title: `Rec ${n}`, channel_name: 'ABC', channel_logo: '/api/logo/abc',
        source_id: 1, channel_item_id: 'x', file_path: file, started_at: Date.now() - 3600e3, part });
    recordings.finish(r.id, { status, ended_at: Date.now(), file_size_bytes: 2048, duration_sec: durationSec, error: status === 'failed' ? 'bad' : null });
    return { id: r.id, file };
}

// ---- deleting failed things -------------------------------------------------

test('a failed recording whose file is already gone deletes cleanly', async () => {
    const r = makeRecording({ status: 'failed', withFile: false });
    const res = await request('DELETE', `/api/recordings/${r.id}`, tokenA);
    assert.equal(res.status, 200);
    assert.equal(recordings.getById(r.id), null);
});

// #572: an app whose list is out of date asks to delete a finished recording that is being recorded again.
test('#572: a delete that says unlessRecording is refused while the recording is in progress; without it nothing changes', async () => {
    const live = makeRecording({ status: 'recording' }), done = makeRecording();
    const refused = await request('DELETE', `/api/recordings/${live.id}?unlessRecording=true`, tokenA);
    assert.equal(refused.status, 409);
    assert.deepEqual(refused.data, { error: 'That recording is being recorded now.', code: 'recording' });
    assert.ok(recordings.getById(live.id), 'kept');
    assert.ok(fs.existsSync(live.file), 'with its file');
    for (const said of ['unlessRecording=1', 'unlessRecording=True', 'unlessRecording=yes', 'unlessRecording', 'unlessRecording=true&unlessRecording=true']) {
        assert.equal((await request('DELETE', `/api/recordings/${live.id}?${said}`, tokenA)).status, 409, said);
    }
    assert.equal((await request('DELETE', `/api/recordings/${done.id}?unlessRecording=true`, tokenA)).status, 200);
    assert.equal(recordings.getById(done.id), null, 'a finished one goes');
    assert.equal((await request('DELETE', `/api/recordings/${live.id}`, tokenA)).status, 200);
    assert.equal(recordings.getById(live.id), null, 'asked for plainly, it goes');
    const other = makeRecording({ status: 'recording' });
    assert.equal((await request('DELETE', `/api/recordings/${other.id}?unlessRecording=false`, tokenA)).status, 200, '"false" is as without it');
});

// #572: one request is refused while another, sent at the same time, asks for it plainly: that one still goes ahead.
test('#572: a plain delete that arrives beside a refused one still deletes', async () => {
    const live = makeRecording({ status: 'recording' });
    const removal = load('services/recordingEngine.mts');
    const guarded = removal.deleteRecording(live.id, { unlessRecording: true });
    const plain = removal.deleteRecording(live.id);
    await assert.rejects(guarded, { code: 'recording' });
    await plain;
    assert.equal(recordings.getById(live.id), null);
});

// 2-RECORDING F8
test('a deleted recording leaves no ad breaks behind', async () => {
    const gone = makeRecording(), kept = makeRecording();
    for (const r of [gone, kept]) recordings.replaceMarkers(r.id, [{ startMs: 1000, endMs: 2000 }]);
    assert.equal((await request('DELETE', `/api/recordings/${gone.id}`, tokenA)).status, 200);
    const left = (id) => sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM recording_markers WHERE recording_id = ?').get(id).n;
    assert.equal(left(gone.id), 0);
    assert.equal(left(kept.id), 1);
});

test('deleting a failed schedule removes its failed recordings and their files, and keeps a completed part', async () => {
    const s = makeSchedule('failed');
    const failed = makeRecording({ scheduleId: s.id, status: 'failed', part: 2 });
    const done = makeRecording({ scheduleId: s.id, status: 'completed', part: 1 });
    const res = await request('DELETE', `/api/recordings/scheduled/${s.id}`, tokenA);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { deleted: true });
    assert.equal(scheduled.getById(s.id), null);
    assert.equal(recordings.getById(failed.id), null);
    assert.ok(!fs.existsSync(failed.file), 'the partial file is gone');
    assert.ok(recordings.getById(done.id), 'the completed part stays');
    assert.ok(fs.existsSync(done.file));
});

test('deleting a missed schedule removes it', async () => {
    const s = makeSchedule('missed');
    const res = await request('DELETE', `/api/recordings/scheduled/${s.id}`, tokenA);
    assert.deepEqual(res.data, { deleted: true });
    assert.equal(scheduled.getById(s.id), null);
});

test('cancelling an upcoming schedule is unchanged: it stays, marked cancelled', async () => {
    const s = makeSchedule('scheduled');
    const res = await request('DELETE', `/api/recordings/scheduled/${s.id}`, tokenA);
    assert.equal(res.status, 200);
    assert.equal(res.data.id, s.id);
    assert.equal(res.data.status, 'cancelled');
    assert.ok(scheduled.getById(s.id));
});

// #220: the Apple client's Undo replay tells "already gone" (done) from a real failure; a 500 made it match error texts.
test('#220: deleting a recording or a schedule that is already gone answers 404, with the same text', async () => {
    const rec = await request('DELETE', '/api/recordings/987654', tokenA);
    assert.equal(rec.status, 404);
    assert.deepEqual(rec.data, { error: 'Recording not found' });
    const sched = await request('DELETE', '/api/recordings/scheduled/987654', tokenA);
    assert.equal(sched.status, 404);
    assert.deepEqual(sched.data, { error: 'Scheduled recording not found' });
});

// ---- resume position ----------------------------------------------------------

test('no position yet: zeros, and 404 for a recording that does not exist', async () => {
    const r = makeRecording();
    const res = await request('GET', `/api/recordings/${r.id}/position`, tokenA);
    assert.equal(res.status, 200);
    assert.deepEqual(res.data, { position_sec: 0, watched: false, updated_at: null });
    assert.equal((await request('GET', '/api/recordings/999999/position', tokenA)).status, 404);
    assert.equal((await request('PUT', '/api/recordings/999999/position', tokenA, { position_sec: 5 })).status, 404);
});

test('a saved position is returned, and last write wins', async () => {
    const r = makeRecording();
    const put = await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 120.5 });
    assert.equal(put.status, 200);
    assert.equal(put.data.position_sec, 120.5);
    assert.equal(put.data.watched, false);
    assert.equal(typeof put.data.updated_at, 'number');
    await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 300 });
    assert.equal((await request('GET', `/api/recordings/${r.id}/position`, tokenA)).data.position_sec, 300);
});

test('watched threshold: min(10 min, 5%) from the end', async () => {
    const long = makeRecording({ durationSec: 4 * 3600 });
    const half = makeRecording({ durationSec: 1800 });
    const put = (id, pos) => request('PUT', `/api/recordings/${id}/position`, tokenA, { position_sec: pos });
    assert.equal((await put(long.id, 4 * 3600 - 600)).data.watched, true, '4 h with 10 min left');
    assert.equal((await put(long.id, 4 * 3600 - 601)).data.watched, false, '4 h with just over 10 min left');
    assert.equal((await put(half.id, 1800 - 120)).data.watched, false, '30 min with 2 min left');
    assert.equal((await put(half.id, 1800 - 60)).data.watched, true, '30 min with 1 min left');
    const unknown = makeRecording({ durationSec: 0 });
    assert.equal((await put(unknown.id, 50)).data.watched, false, 'unknown length is never watched');
});

test('watched can be forced, e.g. mark unwatched', async () => {
    const r = makeRecording();
    assert.equal((await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 10, watched: true })).data.watched, true);
    const back = await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 0, watched: false });
    assert.deepEqual({ p: back.data.position_sec, w: back.data.watched }, { p: 0, w: false });
});

test('1046: watched alone sets only the flag and keeps a newer position another device saved', async () => {
    const r = makeRecording({ durationSec: 6800 });
    await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 600 });
    await request('PUT', `/api/recordings/${r.id}/position`, deviceToken, { position_sec: 2400 }); // the other device
    const marked = await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { watched: true });
    assert.equal(marked.status, 200);
    assert.deepEqual({ p: marked.data.position_sec, w: marked.data.watched }, { p: 2400, w: true });
    const unmarked = await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { watched: false });
    assert.deepEqual({ p: unmarked.data.position_sec, w: unmarked.data.watched }, { p: 2400, w: false });
    const stored = (await request('GET', `/api/recordings/${r.id}/position`, tokenA)).data;
    assert.deepEqual({ p: stored.position_sec, w: stored.watched }, { p: 2400, w: false });
    const fresh = makeRecording();
    const first = await request('PUT', `/api/recordings/${fresh.id}/position`, tokenB, { watched: true });
    assert.deepEqual({ p: first.data.position_sec, w: first.data.watched }, { p: 0, w: true }, 'none stored yet: from the start');
    assert.equal((await request('GET', `/api/recordings/${fresh.id}/position`, tokenA)).data.updated_at, null, 'per login');
});

// 1078 (fixes log item 27; Codex round 1 on 1.6.2): Apple 1.6.2's Unwatched sends the position with the flag, so Resume starts
// again from the beginning; the flag-only PUT keeps its 1046 meaning for shipped 1.6.1.
test('1078: Unwatched as { position_sec: 0, watched: false } resets the position to 0 and clears watched', async () => {
    const r = makeRecording({ durationSec: 6800 });
    await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 2400 });
    assert.equal((await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { watched: true })).data.watched, true);
    const back = await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 0, watched: false });
    assert.equal(back.status, 200);
    assert.deepEqual({ p: back.data.position_sec, w: back.data.watched }, { p: 0, w: false });
    const stored = (await request('GET', `/api/recordings/${r.id}/position`, tokenA)).data;
    assert.deepEqual({ p: stored.position_sec, w: stored.watched }, { p: 0, w: false });
});

test('invalid positions are refused', async () => {
    const r = makeRecording();
    for (const body of [{}, { position_sec: -1 }, { position_sec: '5' }, { position_sec: null }, { position_sec: 1e999 }, { position_sec: 5, watched: 'yes' },
        { watched: 'yes' }, { watched: null }, { position_sec: null, watched: true }]) {
        const res = await request('PUT', `/api/recordings/${r.id}/position`, tokenA, body);
        assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal((await request('GET', `/api/recordings/${r.id}/position`, tokenA)).data.updated_at, null, 'nothing stored');
});

test('positions are per login, and a paired device shares its login\'s', async () => {
    const r = makeRecording();
    await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 77 });
    assert.equal((await request('GET', `/api/recordings/${r.id}/position`, tokenB)).data.position_sec, 0, 'another login sees none');
    await request('PUT', `/api/recordings/${r.id}/position`, tokenB, { position_sec: 5 });
    assert.equal((await request('GET', `/api/recordings/${r.id}/position`, tokenA)).data.position_sec, 77, 'and does not overwrite it');
    assert.equal((await request('GET', `/api/recordings/${r.id}/position`, deviceToken)).data.position_sec, 77, 'the TV is the same login');
    await request('PUT', `/api/recordings/${r.id}/position`, deviceToken, { position_sec: 90 });
    assert.equal((await request('GET', `/api/recordings/${r.id}/position`, tokenA)).data.position_sec, 90);
});

test('the library list carries this login\'s position and watched, and keeps channel_logo', async () => {
    const r = makeRecording({ durationSec: 1000 });
    await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 400 });
    const mine = (await request('GET', '/api/recordings', tokenA)).data.find(x => x.id === r.id);
    assert.equal(mine.position_sec, 400);
    assert.equal(mine.watched, false);
    assert.equal(mine.channel_logo, '/api/logo/abc');
    const theirs = (await request('GET', '/api/recordings', tokenB)).data.find(x => x.id === r.id);
    assert.equal(theirs.position_sec, 0);
    assert.equal(theirs.watched, false);
    await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 990 });
    assert.equal((await request('GET', '/api/recordings', tokenA)).data.find(x => x.id === r.id).watched, true);
});

test('deleting a recording deletes its positions', async () => {
    const r = makeRecording();
    await request('PUT', `/api/recordings/${r.id}/position`, tokenA, { position_sec: 10 });
    await request('PUT', `/api/recordings/${r.id}/position`, tokenB, { position_sec: 20 });
    await request('DELETE', `/api/recordings/${r.id}`, tokenA);
    const left = sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM recording_positions WHERE recording_id = ?').get(r.id).n;
    assert.equal(left, 0);
});

test('/api/info advertises recordingPositions and recordingWatchedFlag', () => {
    const info = fs.readFileSync(path.join(__dirname, '../server/routes/info.mts'), 'utf8');
    assert.match(info, /recordingPositions: true/);
    assert.match(info, /recordingWatchedFlag: true/);
    assert.match(info, /recordingMoveStableId: true/); // 1083
});
