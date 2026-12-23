const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// App alerts (C-AD): the real services and routes over a sandboxed database, a push key made here, and a stand-in for
// Apple's push service (HTTP/2 on this machine). Nothing leaves it.
process.env.TZ = 'Australia/Melbourne';
delete process.env.PIGTV_PUSH_KEY_FILE;
delete process.env.PIGTV_PUSH_TOPIC;
const sandbox = serverSandbox('alerts');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const express = require('express');
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const auth = load('auth.mts');
const deviceAuth = load('services/deviceAuth.mts');
const alerts = load('services/alerts.mts');
const alertDevices = load('services/alertDevices.mts');
const pushKey = load('services/pushKey.mts');
const pushSend = load('services/pushSend.mts');
const recordingsDb = load('db/recordingsDb.mts');
const { scheduled, recordings } = recordingsDb;

const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
const TEAM = 'TEAM123456', KEY_ID = 'ABCDE12345';
const keyFile = path.join(sandbox, 'data/push', `AuthKey_${KEY_ID}.p8`);
const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const logged = [];
for (const how of ['log', 'warn', 'error']) { const real = console[how]; console[how] = (...a) => { logged.push(a.map(String).join(' ')); if (process.env.SHOW) real(...a); }; }

// ---- Apple's stand-in
let apple, asked = [], answer = () => ({ status: 200 });
// ---- the server's own routes
let http, base, mark, anna;
const phone = n => crypto.createHash('sha256').update(`phone ${n}`).digest('hex');
const install = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Noon tomorrow, so nothing here depends on the hour the tests run at. */
let NOW;
const at = t => () => t;
const pass = (t = NOW) => alerts.pass(at(t));
const texts = () => asked.map(a => a.body.aps.alert);

before(async () => {
    apple = http2.createServer();
    apple.on('stream', (stream, headers) => {
        let text = '';
        stream.setEncoding('utf8');
        stream.on('error', () => {});
        stream.on('data', d => { text += d; });
        stream.on('end', () => {
            const one = { headers, body: JSON.parse(text), token: headers[':path'].replace('/3/device/', '') };
            asked.push(one);
            const said = answer(one);
            if (!said) return; // never answers
            stream.respond({ ':status': said.status });
            stream.end(said.reason ? JSON.stringify({ reason: said.reason }) : undefined);
        });
    });
    await new Promise(r => apple.listen(0, '127.0.0.1', r));
    pushSend.tuning.origin = `http://127.0.0.1:${apple.address().port}`;

    mark = await db.users.create({ username: 'mark', passwordHash: 'x', role: 'admin' });
    anna = await db.users.create({ username: 'anna', passwordHash: 'x', role: 'viewer' });
    const app = express();
    app.use(express.json());
    app.use('/api/alerts', load('routes/alerts.mts').default);
    http = app.listen(0, '127.0.0.1');
    await new Promise(r => http.once('listening', r));
    base = `http://127.0.0.1:${http.address().port}/api/alerts`;
    recordingsDb.initSchema();
});
after(() => { http.close(); apple.close(); sqlite.getDb().close(); removeSandbox(sandbox); });

beforeEach(async () => {
    const noon = new Date(); noon.setDate(noon.getDate() + 1); noon.setHours(12, 0, 0, 0);
    NOW = noon.getTime();
    asked = []; answer = () => ({ status: 200 }); logged.length = 0;
    pushSend.tuning.timeoutMs = 5000;
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, pem, { mode: 0o600 });
    process.env.PIGTV_PUSH_TEAM_ID = TEAM;
    pushKey._reset(); alerts._reset();
    sqlite.getDb().exec(`DELETE FROM push_devices; DELETE FROM alert_prefs; DELETE FROM alert_facts; DELETE FROM alerts; DELETE FROM alert_sends;
        DELETE FROM recordings; DELETE FROM scheduled_recordings; DELETE FROM recording_positions;`);
});

const tokenOf = async (u) => auth.generateToken(await db.users.getById(u.id));
async function call(user, method, where = '', body) {
    const res = await fetch(base + where, { method, headers: { Authorization: `Bearer ${typeof user === 'string' ? user : await tokenOf(user)}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
}
const join = (user, n = 1, more = {}) => call(user, 'PUT', `/devices/${install(n)}`, { token: phone(n), platform: 'iPhone', name: `Phone ${n}`, ...more });
/** A device listening, and what was there before it noted. */
async function listen(user = mark, n = 1) { assert.equal((await join(user, n)).status, 200); await pass(); assert.deepEqual(asked, []); }

function book({ title = 'The News', by = mark, start = NOW - 2 * HOUR, end = NOW - HOUR, game = null, channel = 'c1', created = NOW - DAY, source = 1 } = {}) {
    const s = scheduled.create({ title, description: null, source_id: source, channel_item_id: channel, channel_name: 'Secret Channel HD', channel_logo: null,
        program_start: start, program_end: end, pre_buffer_min: 0, post_buffer_min: 0, created_by: by?.id ?? null, created_at: created });
    if (game) sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run(game, s.id);
    return s.id;
}
function part(schedule, { status = 'completed', native = 'ready', ended = NOW - HOUR, error = null } = {}) {
    const r = recordings.create({ scheduled_id: schedule, title: 'x', channel_name: 'Secret Channel HD', channel_logo: null, source_id: 1, channel_item_id: 'c1', file_path: '/x.mkv', started_at: ended - HOUR });
    sqlite.getDb().prepare('UPDATE recordings SET status = ?, native_status = ?, ended_at = ?, duration_sec = 3723, error = ? WHERE id = ?').run(status, native, ended, error, r.id);
    return r.id;
}
function finished(o = {}) { const id = book(o); part(id, o.part); scheduled.setStatus(id, 'completed'); return id; }
function failed(error, o = {}) { const id = book(o); scheduled.setStatus(id, 'failed', { error }); return id; }

// ---------------------------------------------------------------- off until there is a key and a device
test('with no push key nothing is sent, nothing is looked at, and an app is told it cannot register', async () => {
    fs.rmSync(keyFile);
    assert.equal((await call(mark, 'GET')).body.available, false);
    const said = await join(mark);
    assert.equal(said.status, 409);
    assert.equal(said.body.code, 'unavailable');
    finished();
    await pass();
    assert.deepEqual(asked, []);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM alert_facts').get().n, 0);
});

test('a key without its team, a key by another name and a file that is no key are no key, said once and never quoted', async () => {
    delete process.env.PIGTV_PUSH_TEAM_ID;
    assert.equal(pushKey.read().state, 'no-team'); assert.equal(pushKey.read().state, 'no-team');
    assert.equal(logged.length, 1);
    process.env.PIGTV_PUSH_TEAM_ID = TEAM;
    process.env.PIGTV_PUSH_KEY_FILE = path.join(sandbox, 'my key.p8'); fs.writeFileSync(process.env.PIGTV_PUSH_KEY_FILE, pem);
    assert.equal(pushKey.read().state, 'unreadable');
    delete process.env.PIGTV_PUSH_KEY_FILE;
    fs.writeFileSync(keyFile, 'SECRET not a key');
    assert.equal(pushKey.read().state, 'unreadable');
    assert.ok(!logged.join().includes('SECRET') && !logged.join().includes(KEY_ID));
});

test('the key file is made private to the server however it was copied in', { skip: process.platform === 'win32' }, () => {
    fs.chmodSync(keyFile, 0o644);
    assert.equal(pushKey.read().state, 'ready');
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
});

test('with a key and no device, a look reads no schedule', async () => {
    finished();
    const real = recordingsDb.scheduled.listUpcoming;
    let read = 0;
    recordingsDb.scheduled.listUpcoming = function () { read++; return real.call(this); };
    try { await pass(); assert.equal(read, 0); await join(mark); await pass(); assert.equal(read, 1); } finally { recordingsDb.scheduled.listUpcoming = real; }
});

// ---------------------------------------------------------------- sending
test('a finished recording is told once, as Apple asks for it', async () => {
    await listen();
    const id = finished();
    await pass(); await pass(NOW + MIN);
    assert.equal(asked.length, 1);
    const { headers, body, token } = asked[0];
    assert.equal(token, phone(1));
    assert.equal(headers['apns-topic'], 'au.markrogers.PigTV');
    assert.equal(headers['apns-push-type'], 'alert');
    assert.equal(headers['apns-priority'], '10');
    assert.ok(Number(headers['apns-expiration']) > NOW / 1000 && Buffer.byteLength(headers['apns-collapse-id']) <= 64);
    const [h, p, sig] = headers.authorization.replace('bearer ', '').split('.');
    assert.deepEqual([JSON.parse(Buffer.from(h, 'base64url')).kid, JSON.parse(Buffer.from(h, 'base64url')).alg, JSON.parse(Buffer.from(p, 'base64url')).iss], [KEY_ID, 'ES256', TEAM]);
    assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: pair.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
    assert.deepEqual(body.aps.alert, { title: 'Recording ready', body: '“The News” is ready to play.' });
    assert.equal(body.aps.category, 'RECORDING_READY');
    assert.equal(body.pigtv.kind, 'recordingReady');
    assert.equal(body.pigtv.scheduleId, id);
    assert.ok(Number.isInteger(body.pigtv.recordingId));
});

test('what was there before the first device registered is never told, and signing out and in again does not bring it back', async () => {
    finished();
    await listen();
    await call(mark, 'DELETE', `/devices/${install(1)}`);
    finished({ title: 'While nobody listened' });
    await pass();
    await listen();
    finished({ title: 'After' });
    await pass();
    assert.deepEqual(texts().map(t => t.body), ['“After” is ready to play.']);
});

test('a restart between writing an alert down and sending it loses nothing and repeats nothing', async () => {
    await listen();
    finished();
    answer = () => ({ status: 503, reason: 'ServiceUnavailable' });
    await pass();
    assert.equal(asked.length, 1);
    alerts._reset(); pushKey._reset(); // a new process: only the database is left
    answer = () => ({ status: 200 });
    await pass(NOW + 16 * MIN);
    await pass(NOW + 17 * MIN);
    assert.equal(asked.length, 2);
    assert.equal(asked[0].headers['apns-collapse-id'], asked[1].headers['apns-collapse-id']);
});

test('Apple refusing the key or not answering stops the run and is asked again later, not each minute', async () => {
    for (const [name, says, wait] of [['key', () => ({ status: 403, reason: 'InvalidProviderToken' }), 60 * MIN], ['down', () => ({ status: 500, reason: 'InternalServerError' }), 15 * MIN]]) {
        alerts._reset();
        sqlite.getDb().exec('DELETE FROM alerts; DELETE FROM alert_sends');
        asked = []; answer = () => ({ status: 200 });
        await join(mark, 1); await join(mark, 2); await pass();
        finished({ title: name });
        asked = []; answer = says;
        await pass(); await pass(NOW + 5 * MIN);
        assert.equal(asked.length, 1, name);
        answer = () => ({ status: 200 });
        await pass(NOW + wait + MIN);
        assert.equal(asked.length, 3, name);
    }
    assert.ok(!logged.join().includes(phone(1)));
});

test('a service that never answers holds a look up no longer than its time limit', async () => {
    await listen(mark, 1); await join(mark, 2);
    finished();
    pushSend.tuning.timeoutMs = 200;
    answer = () => null;
    const from = Date.now();
    await pass();
    assert.ok(Date.now() - from < 3000);
    assert.equal(asked.length, 1); // the second device is not tried on a dead line
    answer = () => ({ status: 200 });
    await pass(NOW + 2 * MIN);
    assert.equal(asked.length, 3);
});

test('a dead address is forgotten; an alert Apple calls bad is not sent again', async () => {
    await listen(mark, 1); await join(mark, 2);
    finished();
    answer = a => (a.token === phone(1) ? { status: 410, reason: 'Unregistered' } : { status: 400, reason: 'BadMessageId' });
    await pass(); await pass(NOW + 2 * HOUR);
    assert.equal(asked.length, 2);
    assert.deepEqual((await call(mark, 'GET')).body.devices.map(d => d.installId), [install(2)]);
});

test('the provider token is made again when Apple calls it too old, and not more often than Apple allows', () => {
    const { key } = pushKey.read();
    const first = pushKey.providerToken(key, NOW);
    assert.equal(pushKey.providerToken(key, NOW + 49 * MIN), first);
    assert.equal(pushKey.providerToken(key, NOW + 5 * MIN, true), first);
    assert.notEqual(pushKey.providerToken(key, NOW + 21 * MIN, true), first);
});

// ---------------------------------------------------------------- whose devices
test('an alert goes to the account that booked it, on every device it has on', async () => {
    await listen(mark, 1); await join(mark, 2); await join(mark, 3, { on: false }); await join(anna, 4);
    finished({ by: mark }); await pass();
    assert.deepEqual(asked.map(a => a.token).sort(), [phone(1), phone(2)].sort());
    asked = [];
    finished({ by: anna, title: 'Hers' }); await pass();
    assert.deepEqual(asked.map(a => a.token), [phone(4)]);
});

test('a failure goes to who booked it and to admins; a schedule nobody owns to admins', async () => {
    await listen(mark, 1); await join(anna, 2);
    failed('ffmpeg exited', { by: anna }); await pass();
    assert.deepEqual(asked.map(a => a.token).sort(), [phone(1), phone(2)].sort());
    asked = [];
    finished({ by: null, title: 'Rule' }); await pass();
    assert.deepEqual(asked.map(a => a.token), [phone(1)]);
});

test('an app that changes hands takes nothing of the last account with it', async () => {
    await listen(mark, 1); await join(mark, 2);
    finished();
    answer = () => ({ status: 503 });
    await pass();
    assert.equal((await join(anna, 1)).status, 200);
    asked = []; answer = () => ({ status: 200 });
    await pass(NOW + 20 * MIN);
    assert.deepEqual(asked.map(a => a.token), [phone(2)]);
    assert.deepEqual((await call(mark, 'GET')).body.devices.map(d => d.installId), [install(2)]);
    // an address belongs to one app: a new install of it takes it over
    await call(anna, 'PUT', `/devices/${install(9)}`, { token: phone(1), platform: 'iPad' });
    assert.deepEqual((await call(anna, 'GET')).body.devices.map(d => [d.installId, d.platform]), [[install(9), 'iPad']]);
});

test('another account can neither remove a device nor send it a test', async () => {
    await listen(mark, 1);
    await call(anna, 'DELETE', `/devices/${install(1)}`);
    assert.equal((await call(anna, 'POST', `/devices/${install(1)}/test`)).status, 404);
    assert.equal((await call(mark, 'GET')).body.devices.length, 1);
    assert.equal((await fetch(base)).status, 401);
});

test('a revoked device, a new password and a deleted account end their alerts', async () => {
    const { code } = deviceAuth.startPairing({ name: 'iPad', platform: 'iPadOS' });
    const { deviceId } = deviceAuth.approvePairing(code, await db.users.getById(mark.id));
    const token = sqlite.getDb().prepare('SELECT token FROM pairing_codes WHERE code = ?').get(code).token;
    assert.equal((await call(token, 'PUT', `/devices/${install(5)}`, { token: phone(5), platform: 'iPad' })).status, 200);
    await join(mark, 1);
    deviceAuth.revokeDevice(mark.id, deviceId);
    assert.deepEqual((await call(mark, 'GET')).body.devices.map(d => d.installId), [install(1)]);

    const guest = await db.users.create({ username: `guest${Date.now()}`, passwordHash: 'x', role: 'viewer' });
    await join(guest, 6);
    await db.users.update(guest.id, { passwordHash: 'y' });
    assert.equal(alertDevices.list(guest.id).length, 0);
    await join(guest, 6); await call(guest, 'PUT', '', { kinds: { recordingReady: false } });
    await db.users.delete(guest.id);
    assert.equal(alertDevices.list(guest.id).length, 0);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM alert_prefs').get().n, 0);
});

test('a registration an older server left behind for a signed-out account is not used', async () => {
    await listen(mark, 1); await join(anna, 2);
    sqlite.getDb().prepare('UPDATE push_devices SET epoch = epoch + 1 WHERE install_id = ?').run(install(1));
    finished(); await pass();
    assert.deepEqual(asked, []);
});

test('an account keeps its twenty latest devices', async () => {
    for (let n = 1; n <= 22; n++) alertDevices.register({ installId: install(n), userId: mark.id, epoch: 0, deviceId: null, token: phone(n), name: null, platform: 'iPhone', on: true }, NOW + n);
    assert.deepEqual(alertDevices.list(mark.id).map(d => d.install_id).sort(), Array.from({ length: 20 }, (_, i) => install(i + 3)));
});

// ---------------------------------------------------------------- switches and quiet hours
test('every kind starts on; one switched off is not sent, and comes back without a backlog', async () => {
    const all = (await call(anna, 'GET')).body;
    assert.deepEqual(all.kinds.filter(k => k.group === 'recordings'), ['recordingReady', 'recordingProblem', 'recordingClash'].map(id => ({ id, group: 'recordings', on: true })));
    assert.deepEqual(all.quietHours, { on: true, from: '22:00', to: '07:00' });
    await listen();
    assert.equal((await call(mark, 'PUT', '', { kinds: { recordingReady: false } })).body.kinds.find(k => k.id === 'recordingReady').on, false);
    finished(); failed('x', { title: 'Bad' }); await pass();
    assert.deepEqual(texts().map(t => t.title), ['Recording failed']);
    await call(mark, 'PUT', '', { kinds: { recordingReady: true } });
    asked = []; await pass(NOW + MIN);
    assert.deepEqual(asked, []);
});

test('what a client may not set is refused whole', async () => {
    for (const body of [{}, { kinds: { nonsense: true } }, { kinds: { recordingReady: 'no' } }, { kinds: [] }, { quietHours: { from: '24:00' } }, { quietHours: { on: 1 } }, { quietHours: { until: '07:00' } }]) {
        assert.equal((await call(mark, 'PUT', '', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await call(mark, 'PUT', '/devices/abc', { token: phone(1), platform: 'iPhone' })).status, 400);
    for (const more of [{ token: '../../x' }, { token: 'abc' }, { platform: 'AppleTV' }, { on: 'yes' }]) assert.equal((await join(mark, 1, more)).status, 400, JSON.stringify(more));
});

test('quiet hours hold an alert to their end, by the server clock, over a clock change too', () => {
    const quiet = { on: true, from: '22:00', to: '07:00' }, t = (...a) => new Date(...a).getTime();
    assert.equal(alertDevices.afterQuiet(quiet, t(2026, 11, 23, 23, 0)), t(2026, 11, 24, 7, 0));
    assert.equal(alertDevices.afterQuiet(quiet, t(2026, 11, 24, 6, 59)), t(2026, 11, 24, 7, 0));
    assert.equal(alertDevices.afterQuiet(quiet, t(2026, 11, 24, 7, 0)), t(2026, 11, 24, 7, 0));
    assert.equal(alertDevices.afterQuiet(quiet, t(2026, 11, 24, 21, 59)), t(2026, 11, 24, 21, 59));
    assert.equal(alertDevices.afterQuiet({ ...quiet, on: false }, t(2026, 11, 23, 23, 0)), t(2026, 11, 23, 23, 0));
    assert.equal(alertDevices.afterQuiet({ on: true, from: '13:00', to: '14:00' }, t(2026, 11, 23, 13, 30)), t(2026, 11, 23, 14, 0));
    assert.equal(alertDevices.afterQuiet(quiet, t(2026, 9, 3, 23, 0)), t(2026, 9, 4, 7, 0)); // the night Melbourne loses an hour
    assert.equal(t(2026, 9, 4, 7, 0) - t(2026, 9, 3, 23, 0), 7 * HOUR);
});

test('the night is told in one alert in the morning, without what was watched or deleted meanwhile', async () => {
    await listen();
    const night = NOW + 11 * HOUR, morning = NOW + 19 * HOUR; // 11 pm, 7 am
    const ids = ['One', 'Two', 'Three', 'Four'].map((title, i) => finished({ title, start: night - HOUR, end: night, part: { ended: night + i } }));
    await pass(night + MIN);
    const late = finished({ title: 'Five', start: night, end: night + 3 * HOUR, part: { ended: night + 3 * HOUR } });
    await pass(night + 3 * HOUR + MIN);
    assert.deepEqual(asked, []);
    recordings.setPosition(recordings.listBySchedule(ids[0])[0].id, mark.id, 3000, true);
    sqlite.getDb().prepare('DELETE FROM recordings WHERE scheduled_id = ?').run(ids[1]);
    await pass(morning - MIN); assert.deepEqual(asked, []);
    await pass(morning);
    assert.deepEqual(texts(), [{ title: '3 recordings ready', body: '“Three”, “Four” and “Five” are ready to play.' }]);
    assert.deepEqual(asked[0].body.pigtv, { kind: 'recordingReady', count: 3 });
    assert.ok(late);
});

// ---------------------------------------------------------------- recordings
test('two within half an hour share one alert, which takes the first one’s place; a later one is its own', async () => {
    await listen();
    finished({ title: 'One' }); await pass();
    finished({ title: 'Two' }); await pass(NOW + 10 * MIN);
    finished({ title: 'Three' }); await pass(NOW + 50 * MIN);
    assert.deepEqual(texts().map(t => t.body), ['“One” is ready to play.', '“One” and “Two” are ready to play.', '“Three” is ready to play.']);
    const [a, b, c] = asked.map(x => x.headers['apns-collapse-id']);
    assert.ok(a === b && b !== c);
});

test('ready waits until it can be played, in every part, and no longer than its preparation should take', async () => {
    await listen();
    const id = book(); part(id); const second = part(id, { native: 'pending' });
    scheduled.setStatus(id, 'completed');
    await pass(NOW - HOUR + 5 * MIN); assert.deepEqual(asked, []);
    recordings.setSegmentFields(second, { duration_sec: 5 });
    sqlite.getDb().prepare("UPDATE recordings SET native_status = 'ready' WHERE id = ?").run(second);
    await pass(NOW - HOUR + 6 * MIN); assert.equal(asked.length, 1);
    asked = [];
    finished({ title: 'Stuck', part: { native: 'pending', ended: NOW } });
    await pass(NOW + 40 * MIN); assert.deepEqual(asked, []);
    await pass(NOW + 46 * MIN); assert.equal(asked.length, 1);
});

test('a recording’s row that is thrown away and made again under a new id is one recording, and no failure', async () => {
    await listen();
    const id = book({ start: NOW - MIN, end: NOW + HOUR });
    const first = part(id, { status: 'recording', native: null });
    scheduled.setStatus(id, 'recording', { recording_id: first });
    await pass();
    sqlite.getDb().prepare('DELETE FROM recordings WHERE id = ?').run(first);
    await pass(NOW + MIN);
    const again = part(id, { status: 'recording', native: null });
    await pass(NOW + 2 * MIN); assert.deepEqual(asked, []);
    sqlite.getDb().prepare("UPDATE recordings SET status = 'completed', native_status = 'ready', ended_at = ? WHERE id = ?").run(NOW + HOUR, again);
    scheduled.setStatus(id, 'completed');
    await pass(NOW + HOUR + MIN);
    assert.deepEqual(texts().map(t => t.title), ['Recording ready']);
    assert.equal(asked[0].body.pigtv.recordingId, again);
});

test('one the account has on screen, or deleted, is not told; cancelled is not told', async () => {
    await listen();
    const id = finished(); recordings.setPosition(recordings.listBySchedule(id)[0].id, mark.id, 100, false);
    sqlite.getDb().prepare('UPDATE recording_positions SET updated_at = ?').run(NOW - MIN);
    const gone = book({ title: 'Deleted' }); scheduled.setStatus(gone, 'completed');
    scheduled.setStatus(book({ title: 'Cancelled' }), 'cancelled');
    await pass(); await pass(NOW + DAY);
    assert.deepEqual(asked, []);
});

test('each way a recording goes wrong has its words, and none quotes the server’s own', async () => {
    await listen();
    const cases = [
        ['failed', 'http://user:pass@provider.example/live/1.ts returned 403 on Secret Channel HD', 'Recording failed', '“Show” did not record.'],
        ['failed', 'Not enough free space on Secret Channel HD', 'Recording failed', '“Show” did not record. The server was low on disk space.'],
        ['missed', 'Server was not running at the scheduled time', 'Recording missed', '“Show” was not recorded. PigTV was off when it was due.'],
        ['missed', 'Clashes with “Final 3-1”, which was booked first.', 'Recording missed', '“Show” was not recorded. Another recording had the connection.'],
        ['missed', 'Other recordings used every recording slot for the whole programme (Settings → Recordings: simultaneous recordings).', 'Recording missed', '“Show” was not recorded. Another recording had the connection.'],
        ['completed', 'Stopped early: Secret Channel HD went away', 'Recording cut short', '“Show” stopped early. What was recorded is kept.']
    ];
    let t = NOW;
    for (const [status, error, title, body] of cases) {
        asked = []; t += HOUR;
        const id = book({ title: 'Show', start: t - 2 * HOUR, end: t - HOUR });
        if (status === 'completed') part(id, { ended: t - HOUR });
        scheduled.setStatus(id, status, { error });
        await pass(t);
        assert.deepEqual(texts(), [{ title, body }], error);
        assert.ok(!/Secret|provider|3-1/.test(JSON.stringify(asked[0].body)));
    }
});

test('a server that was off for days does not tell old news', async () => {
    await listen();
    scheduled.setStatus(book({ start: NOW - 3 * DAY, end: NOW - 3 * DAY + HOUR }), 'missed');
    await pass();
    assert.deepEqual(asked, []);
});

test('no alert carries a score, how long a recording is, or who reached a final when scores are hidden', async () => {
    const teams = sqlite.getDb();
    const put = (id, a, b) => teams.prepare('INSERT OR REPLACE INTO sport_game_teams (game_id, teams, saved_at) VALUES (?, ?, 1)').run(id, JSON.stringify([{ name: a }, { name: b }]));
    put('afl:1', 'Geelong Cats', 'Carlton'); put('afl:2', 'Collingwood', 'Brisbane Lions');
    const games = load('services/officialGames.mts'), prefs = load('services/sportPagePrefs.mts');
    games.game('none');
    teams.prepare(`INSERT OR REPLACE INTO sport_games (id, league, start, settled, was, start_asked, state, state_asked, data, data_asked, seen_at) VALUES ('afl:2', 'afl', ?, 1, '[]', 1, 'post', 1, ?, 1, 1)`)
        .run(NOW - 3 * HOUR, JSON.stringify({ title: 'Collingwood at Brisbane Lions', competitors: [], stage: 'Grand Final' }));
    await listen();
    let t = NOW;
    const say = async (title, game) => { asked = []; t += HOUR; finished({ title, game, start: t - 3 * HOUR, end: t - HOUR, part: { ended: t - HOUR } }); await pass(t); return texts()[0].body; };
    assert.equal(await say('Cats 102-98 Blues: extra time', 'afl:1'), '“Geelong Cats v Carlton” is ready to play.');
    assert.equal(await say('Replay: Reds 3 – 1 Blues', null), '“Your recording” is ready to play.');
    assert.equal(await say('9-1-1', null), '“9-1-1” is ready to play.');
    const hide = on => prefs.setFollows(mark.id, { spoilerFree: on });
    hide(false); assert.equal(await say('GF', 'afl:2'), '“Collingwood v Brisbane Lions” is ready to play.');
    hide(true); assert.equal(await say('GF', 'afl:2'), '“Grand Final” is ready to play.');
    assert.ok(!/3723|1:02|62 min/.test(JSON.stringify(asked)));
});

test('a clash nobody has chosen is told once to who booked either; one just booked by hand is not', async () => {
    db.settings.getSync();
    await listen(mark, 1); await join(anna, 2);
    const soon = NOW + 3 * HOUR;
    book({ title: 'First', start: soon, end: soon + HOUR, by: mark, created: NOW - DAY });
    book({ title: 'Second', start: soon, end: soon + HOUR, by: anna, channel: 'c2', created: NOW - HOUR });
    await pass(); await pass(NOW + MIN);
    assert.equal(asked.length, 2);
    assert.match(texts()[0].body, /^There is no room for both “(First|Second)” and “(First|Second)”\. Choose which to keep\.$/);
    assert.equal(asked[0].body.aps['interruption-level'], 'active');
    asked = [];
    book({ title: 'By hand', start: soon + DAY, end: soon + DAY + HOUR, created: NOW });
    book({ title: 'By hand too', start: soon + DAY, end: soon + DAY + HOUR, channel: 'c2', created: NOW });
    await pass(NOW + 2 * MIN); await pass(NOW + HOUR);
    assert.deepEqual(asked, []);
});

test('a clash settled while the alert waited is not told', async () => {
    await listen();
    const night = NOW + 12 * HOUR, start = NOW + 22 * HOUR; // midnight, 10 am
    book({ title: 'A', start, end: start + HOUR });
    const b = book({ title: 'B', start, end: start + HOUR, channel: 'c2' });
    await pass(night);
    scheduled.setStatus(b, 'cancelled');
    await pass(NOW + 19 * HOUR);
    assert.deepEqual(asked, []);
});

// ---------------------------------------------------------------- the test alert, and what is kept to itself
test('Send a test goes at once whatever the switches and the hour, and says what went wrong', async () => {
    await join(mark, 1);
    await call(mark, 'PUT', '', { kinds: { recordingReady: false }, quietHours: { from: '00:00', to: '23:59' } });
    assert.deepEqual((await call(mark, 'POST', `/devices/${install(1)}/test`)).body, { sent: true });
    answer = () => ({ status: 403, reason: 'InvalidProviderToken' });
    assert.deepEqual((await call(mark, 'POST', `/devices/${install(1)}/test`)).body, { sent: false, reason: 'notReached' });
    answer = () => ({ status: 410, reason: 'Unregistered' });
    assert.deepEqual((await call(mark, 'POST', `/devices/${install(1)}/test`)).body, { sent: false, reason: 'registerAgain' });
    assert.equal((await call(mark, 'POST', `/devices/${install(1)}/test`)).status, 404);
});

test('the key, what it signs and a device’s address are in no log line, answer or (the key) database', async () => {
    await listen();
    finished();
    const seen = JSON.stringify([(await call(mark, 'GET')).body, (await join(mark, 1)).body]);
    answer = () => ({ status: 403, reason: `x ${phone(1)}` });
    await pass();
    const bearer = asked[0].headers.authorization.slice(7), secret = pem.split('\n')[1], everything = seen + logged.join('\n');
    for (const s of [bearer, secret, KEY_ID, phone(1)]) assert.ok(!everything.includes(s));
    sqlite.getDb().pragma('wal_checkpoint(TRUNCATE)');
    const file = fs.readFileSync(sqlite.getDb().name);
    for (const s of [bearer, secret, KEY_ID]) assert.ok(!file.includes(s));
});
