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
// What this machine's own disk, guide and backups are like is no part of these tests (alerts-system.test.js sets them).
Object.assign(load('services/alertSystem.mts').probes, { disk: () => [], guide: () => [], backup: () => [] });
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
        stream.on('end', async () => {
            const one = { headers, body: JSON.parse(text), token: headers[':path'].replace('/3/device/', '') };
            asked.push(one);
            const said = await answer(one); // a promise: answered when it settles
            if (!said || stream.destroyed) return; // never answers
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
    sqlite.getDb().exec(`DELETE FROM push_devices; DELETE FROM push_retired; DELETE FROM push_seen; DELETE FROM alert_prefs; DELETE FROM alert_facts; DELETE FROM alerts; DELETE FROM alert_sends;
        DELETE FROM recordings; DELETE FROM scheduled_recordings; DELETE FROM recording_positions;`);
    // quiet hours are off until asked for; most of what is here is about them on
    for (const u of [mark, anna]) alertDevices.setPrefs(u.id, { quietHours: { on: true } });
});

const tokenOf = async (u) => auth.generateToken(await db.users.getById(u.id));
async function call(user, method, where = '', body) {
    const res = await fetch(base + where, { method, headers: { Authorization: `Bearer ${typeof user === 'string' ? user : await tokenOf(user)}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
}
let seq = 100;
const join = (user, n = 1, more = {}) => call(user, 'PUT', `/devices/${install(n)}`, { token: phone(n), platform: 'iPhone', name: `Phone ${n}`, seq: ++seq, ...more });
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
    try { await pass(); assert.equal(read, 0); await join(mark); assert.equal(read, 1); await pass(); assert.equal(read, 2); } finally { recordingsDb.scheduled.listUpcoming = real; }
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
    assert.equal(body.pigtv.to, install(1)); // the registration it is for
    assert.equal(body.pigtv.scheduleId, id);
    assert.ok(Number.isInteger(body.pigtv.recordingId));
});

test('a registration that arrives late cannot take the address back', async () => {
    const put = (user, n, seq) => call(user, 'PUT', `/devices/${install(n)}`, { token: phone(1), platform: 'iPhone', name: 'Phone', seq });
    assert.equal((await put(mark, 1, 10)).status, 200);
    assert.equal((await call(mark, 'DELETE', `/devices/${install(1)}?seq=20`)).status, 200);
    const after = await put(mark, 1, 15); // sent before the removal
    assert.deepEqual([after.status, after.body.code], [409, 'stale']);
    assert.equal((await put(anna, 2, 30)).status, 200); // the next account on the phone
    const late = await put(mark, 3, 25);
    assert.deepEqual([late.status, late.body.code], [409, 'stale']);
    assert.deepEqual((await call(anna, 'GET')).body.devices.map(d => d.installId), [install(2)]);
    assert.equal((await put(mark, 1, 40)).status, 200); // made after both: asked for again
    // the next account came and went: the address still remembers it
    assert.equal((await put(anna, 2, 50)).status, 200);
    assert.equal((await call(anna, 'DELETE', `/devices/${install(2)}?seq=60`)).status, 200);
    const later = await put(mark, 4, 45);
    assert.deepEqual([later.status, later.body.code], [409, 'stale']);
    // and the row itself counts, whether or not the history has it
    assert.equal((await put(anna, 6, 70)).status, 200);
    sqlite.getDb().exec('DELETE FROM push_seen');
    const older = await put(mark, 7, 65);
    assert.deepEqual([older.status, older.body.code], [409, 'stale']);
    assert.equal((await call(mark, 'PUT', `/devices/${install(5)}`, { token: phone(1), platform: 'iPhone' })).status, 400); // no number, no entry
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

test('what ends between the first registration and the next look is told', async () => {
    finished({ title: 'Before' });
    await join(mark, 1);
    finished({ title: 'Just after' });
    await pass();
    assert.deepEqual(texts().map(t => t.body), ['“Just after” is ready to play.']);
});

test('a device whose sign-in ended while an older server ran is not listed and gets no test', async () => {
    const row = where => sqlite.getDb().prepare(`UPDATE push_devices SET ${where}`).run();
    for (const where of ["device_id = 'gone'", 'device_id = NULL, epoch = epoch + 1']) {
        await join(mark, 1); row(where);
        assert.deepEqual((await call(mark, 'GET')).body.devices, []);
        assert.equal((await call(mark, 'POST', `/devices/${install(1)}/test`)).status, 404);
    }
    assert.deepEqual(asked, []);
});

test('a key file others can read is refused, said once, when its mode cannot be changed', { skip: process.platform === 'win32' }, () => {
    const real = fs.chmodSync;
    for (const chmod of [() => { throw new Error('EPERM'); }, () => {}]) {
        fs.chmodSync(keyFile, 0o644); pushKey._reset(); logged.length = 0;
        fs.chmodSync = chmod;
        try { assert.equal(pushKey.read().state, 'unreadable'); assert.equal(pushKey.read().state, 'unreadable'); } finally { fs.chmodSync = real; }
        assert.equal(logged.length, 1);
    }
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
    await call(anna, 'PUT', `/devices/${install(9)}`, { token: phone(1), platform: 'iPad', seq: ++seq });
    assert.deepEqual((await call(anna, 'GET')).body.devices.map(d => [d.installId, d.platform]), [[install(9), 'iPad']]);
});

test('another account’s app cannot take a registration over by its id alone; the phone itself, which has both, can', async () => {
    await listen(mark, 1);
    const res = await call(anna, 'PUT', `/devices/${install(1)}`, { token: phone(5), platform: 'iPhone', seq: ++seq });
    assert.deepEqual([res.status, res.body.code], [409, 'newId']);
    finished(); await pass();
    assert.deepEqual(asked.map(a => a.token), [phone(1)]);
    assert.equal((await call(anna, 'GET')).body.devices.length, 0);
    assert.equal((await call(mark, 'PUT', `/devices/${install(1)}`, { token: phone(6), platform: 'iPhone', seq: ++seq })).status, 200); // its own, at a new address
    assert.equal((await call(anna, 'PUT', `/devices/${install(1)}`, { token: phone(6), platform: 'iPhone', seq: ++seq })).status, 200);
    assert.equal((await call(mark, 'GET')).body.devices.length, 0);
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
    assert.equal((await call(token, 'PUT', `/devices/${install(5)}`, { token: phone(5), platform: 'iPad', seq: ++seq })).status, 200);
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
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM alert_prefs WHERE user_id = ?').get(String(guest.id)).n, 0);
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
test('a phone whose clock was ahead is told where to carry on from', async () => {
    const put = (n, seq) => call(mark, 'PUT', `/devices/${install(n)}`, { token: phone(1), platform: 'iPhone', seq });
    const ahead = Date.now() + 7 * 24 * 60 * 60 * 1000;
    assert.equal((await put(1, ahead)).status, 200);
    assert.equal((await call(mark, 'DELETE', `/devices/${install(1)}?seq=${ahead + 1}`)).status, 200);
    const behind = await put(2, Date.now()); // the clock put right, the app installed again
    assert.deepEqual([behind.status, behind.body.code, behind.body.seq], [409, 'stale', ahead + 1]);
    assert.equal((await put(2, behind.body.seq + 1)).status, 200);
});

test('a number far ahead of the clock is refused and does not hold the phone', async () => {
    const put = (user, n, seq) => call(user, 'PUT', `/devices/${install(n)}`, { token: phone(1), platform: 'iPhone', seq });
    assert.equal((await put(mark, 1, Number.MAX_SAFE_INTEGER)).status, 400);
    assert.equal((await put(anna, 2, Date.now())).status, 200);
});

test('signing out with a number far ahead still removes the phone, and one already stored counts for nothing', async () => {
    assert.equal((await join(mark, 1)).status, 200);
    assert.equal((await call(mark, 'DELETE', `/devices/${install(1)}?seq=${Number.MAX_SAFE_INTEGER}`)).status, 200);
    assert.equal(alertDevices.list(mark.id).length, 0);
    sqlite.getDb().prepare('UPDATE push_seen SET seq = ?').run(Number.MAX_SAFE_INTEGER);
    assert.equal((await call(anna, 'PUT', `/devices/${install(2)}`, { token: phone(1), platform: 'iPhone', seq: Date.now() })).status, 200);
});

test('a removed phone is remembered without its address, and not past a month or its account', async () => {
    const rows = () => sqlite.getDb().prepare('SELECT * FROM push_seen').all();
    assert.equal((await join(mark, 1)).status, 200);
    assert.equal((await call(mark, 'DELETE', `/devices/${install(1)}?seq=${++seq}`)).status, 200);
    assert.equal(rows().length, 1);
    assert.equal(JSON.stringify(rows()).includes(phone(1)), false);
    sqlite.getDb().exec('UPDATE push_seen SET at = 0');
    await alerts.pass(); // nobody is registered
    assert.equal(rows().length, 0);
    assert.equal((await join(anna, 2)).status, 200);
    alertDevices.forgetUser(rows()[0].user_id, { account: true });
    assert.deepEqual(rows().map(r => r.user_id), ['']); // the number stays, the account does not
});

test('a write still on its way cannot take the phone back after the next account is deleted', async () => {
    const put = (user, n, at) => call(user, 'PUT', `/devices/${install(n)}`, { token: phone(1), platform: 'iPhone', seq: at });
    const late = Date.now(); // mark's, held up; its sign-out never arrives
    assert.equal((await put(anna, 2, late + 1)).status, 200);
    alertDevices.forgetUser(anna.id, { account: true });
    assert.equal((await put(mark, 1, late)).status, 409);
    assert.equal(alertDevices.list(mark.id).length, 0);
});

test('switching a kind off keeps no quiet hours the account never set', async () => {
    sqlite.getDb().exec('DELETE FROM alert_prefs');
    await call(anna, 'PUT', '', { kinds: { recordingReady: false } });
    assert.equal('quietHours' in JSON.parse(sqlite.getDb().prepare('SELECT data FROM alert_prefs').get().data), false);
});

test('quiet hours are off until they are asked for', async () => {
    sqlite.getDb().exec('DELETE FROM alert_prefs');
    assert.deepEqual((await call(anna, 'GET')).body.quietHours, { on: false, from: '22:00', to: '07:00' });
});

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
    assert.equal((await call(mark, 'PUT', '/devices/abc', { token: phone(1), platform: 'iPhone', seq: ++seq })).status, 400);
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

test('quiet hours wholly inside the hour the clock shows twice hold only their own minutes, each time round', () => {
    const quiet = { on: true, from: '02:10', to: '02:20' }, held = t => alertDevices.afterQuiet(quiet, Date.parse(t));
    // Melbourne, 4 April 2027: at 3:00 (+11) the clock goes back to 2:00 (+10)
    assert.equal(held('2027-04-04T02:15:00+11:00'), Date.parse('2027-04-04T02:20:00+11:00'));
    assert.equal(held('2027-04-04T02:30:00+11:00'), Date.parse('2027-04-04T02:30:00+11:00'));
    assert.equal(held('2027-04-04T02:05:00+10:00'), Date.parse('2027-04-04T02:05:00+10:00'));
    assert.equal(held('2027-04-04T02:15:00+10:00'), Date.parse('2027-04-04T02:20:00+10:00'));
});

test('#561: quiet hours that end in the hour the clock shows twice hold until it shows that time again', () => {
    const quiet = { on: true, from: '22:00', to: '02:30' };
    // Melbourne, 4 April 2027: at 3:00 the clock goes back to 2:00
    const first = Date.UTC(2027, 3, 3, 15, 30), second = first + HOUR; // 2:30, both times
    assert.equal(alertDevices.afterQuiet(quiet, second - 15 * MIN), second, '2:15 the second time is inside them');
    assert.equal(alertDevices.afterQuiet(quiet, first - 15 * MIN), second);
    assert.equal(alertDevices.afterQuiet(quiet, second), second);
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
    assert.deepEqual(asked[0].body.pigtv, { kind: 'recordingReady', count: 3, to: install(1) });
    assert.equal(asked[0].body.aps.category, 'RECORDINGS_READY'); // several: no button that would name one of them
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
    const say = async (title, game) => { asked = []; t += 31 * MIN; finished({ title, game, start: t - 3 * HOUR, end: t - HOUR, part: { ended: t - HOUR } }); await pass(t); return texts()[0].body; };
    assert.equal(await say('Cats 102-98 Blues: extra time', 'afl:1'), '“Geelong Cats v Carlton” is ready to play.');
    assert.equal(await say('Replay: Reds 3 – 1 Blues', null), 'Your recording is ready to play.');
    assert.equal(await say('9-1-1', null), '“9-1-1” is ready to play.');
    const hide = on => prefs.setFollows(mark.id, { spoilerFree: on });
    hide(false); assert.equal(await say('GF', 'afl:2'), '“Collingwood v Brisbane Lions” is ready to play.');
    hide(true); assert.equal(await say('GF', 'afl:2'), 'Your grand final is ready to play.');
    assert.equal(await say('Cats into the last four', 'afl:404'), 'Your game is ready to play.'); // its fixture is gone
    assert.equal(await say('Reds v Blues', null), 'Your recording is ready to play.');
    assert.equal(await say('Grand Final: the Cats', null), 'Your recording is ready to play.');
    // no list of words tells these from a drama's name, so none is named
    for (const title of ['The News', 'Lions claim the flag', 'Live: Geelong Cats - Brisbane Lions', 'Sinner into last four']) assert.equal(await say(title, null), 'Your recording is ready to play.');
    // ESPN's own words for a tie can say who went through
    teams.prepare("UPDATE sport_games SET data = json_set(data, '$.stage', 'Semifinals - 2nd Leg - Real Madrid advance on penalties') WHERE id = 'afl:2'").run();
    games._reset?.();
    assert.equal(await say('SF', 'afl:2'), 'Your semi-final is ready to play.');
    teams.prepare("UPDATE sport_games SET data = json_remove(data, '$.stage') WHERE id = 'afl:2'").run(); // a final ESPN did not call one
    assert.equal(await say('SF', 'afl:2'), 'Your game is ready to play.');
    hide(false); assert.equal(await say('SF', 'afl:2'), '“Collingwood v Brisbane Lions” is ready to play.');
    assert.equal(await say('Cats beat Blues', 'afl:405'), 'Your game is ready to play.'); // linked, and its teams were never saved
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

test('a stage is said in our words, and one we do not know is no stage at all', () => {
    const { stageOnly } = load('services/alertWords.mts');
    for (const [espn, ours] of [['Round 20', null], ['Week 5', null], ['3rd Test', null], ['Group C', null], [null, 'your game'],
        ['Grand Final', 'your grand final'], ['Semifinals - 2nd Leg - Real Madrid advance on penalties', 'your semi-final'], ['Quarter-finals', 'your quarter-final'],
        ['Eliminator', 'your eliminator'], ['Qualifier 1', 'your qualifier'], ['NBA Play-In - East - 9th Place vs 10th Place', 'your play-in game'], ['2nd Leg', 'your game'],
        ['World Series - Game 7', 'your World Series game'], ['Stanley Cup Final - Game 2', 'your Stanley Cup game'], ['Round of 16', 'your knockout game'], ['Finals week 2', 'your finals game'],
        ['Super Bowl', 'your Super Bowl'], ['Wild Card', 'your wild card game'], ['Reds lead series 3-1', 'your game'], ['Round 20 - Reds win', 'your game']]) {
        assert.equal(stageOnly({ id: 'espn:x/y:1', stage: espn }, true), ours, espn);
        assert.equal(stageOnly({ id: 'espn:x/y:1', stage: espn }, false), null);
    }
    assert.equal(stageOnly(null, true), 'your game');
    for (const [id, ours] of [['espn:soccer/eng.1:1', null], ['espn:soccer/eng.fa:1', 'your game'], ['espn:soccer/usa.1:1', 'your game'], ['espn:basketball/nba:1', 'your game']]) assert.equal(stageOnly({ id }, true), ours, id);
});

test('a title that could carry a result is not used; an ordinary one is', () => {
    const { safeTitle } = load('services/alertWords.mts');
    for (const title of ['Reds win 3-1.', 'Reds 3-1: highlights', '15.12.102 - 14.14.98', 'Reds 3:1 Blues', 'Reds 3 \u2212 1 Blues', 'Reds 3\u20141 Blues', 'Reds 3 to 1 Blues', 'Reds beat Blues by 4 points',
        'Cats win the Grand Final', 'Cats 102 Blues 98', 'Reds \uff13\uff0d\uff11 Blues', 'Reds one-nil Blues', 'Cats through to the final', 'Champions Reds return', 'Lions claim the flag', 'Cats meet Lions for the premiership', 'Cats too good for Blues', 'Sinner into last four', 'Sinner into final 8', 'Blues knocked out', 'England 245/6', ' ', null]) {
        assert.equal(safeTitle(title, 'your recording'), 'your recording', title);
    }
    for (const title of ['The News', '9-1-1', 'Champions League: Reds v Blues', 'Bluey', 'Area 51', 'Vera S3 E4', 'Taskmaster Series 3 Episode 4', 'Gardening Australia']) assert.equal(safeTitle(title, 'x'), title);
});

test('a match booked by a sport rule is not named by its title, linked or not; a series is', async () => {
    const rule = kind => sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES (?, 'x', 1, 1)").run(kind).lastInsertRowid;
    load('services/recordingRules.mts').list();
    await listen();
    let t = NOW;
    for (const [id, body] of [[rule('sport'), 'Your recording is ready to play.'], [rule('series'), '“Reds and Blues” is ready to play.'], [99999, 'Your recording is ready to play.']]) {
        asked = []; t += 31 * MIN;
        const s = finished({ title: 'Reds and Blues' });
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET rule_id = ? WHERE id = ?').run(id, s);
        await pass(t);
        assert.deepEqual(texts().map(x => x.body), [body]);
    }
});

test('Hide scores counts as on when it cannot be read', () => {
    const { hidesScores } = load('services/alertWords.mts');
    assert.equal(hidesScores(String(anna.id)), false);
    const prefs = load('services/sportPagePrefs.mts');
    prefs.setFollows(anna.id, { spoilerFree: false });
    const row = sqlite.getDb().prepare('SELECT value FROM sport_follows WHERE user_id = ?').get(anna.id);
    sqlite.getDb().prepare('UPDATE sport_follows SET value = ? WHERE user_id = ?').run('{"spoiler', anna.id);
    try { assert.equal(hidesScores(String(anna.id)), true); } finally { sqlite.getDb().prepare('UPDATE sport_follows SET value = ? WHERE user_id = ?').run(row.value, anna.id); }
    assert.equal(hidesScores(String(anna.id)), false);
});

test('a recording a restart broke off says what was kept', async () => {
    await listen();
    const id = failed('Server restarted while this recording was in progress.', { title: 'Show' }), r = part(id, { status: 'recording', native: null });
    await pass(); assert.deepEqual(asked, []); // its part is still being finished
    sqlite.getDb().prepare("UPDATE recordings SET status = 'completed' WHERE id = ?").run(r);
    await pass(NOW + MIN);
    assert.deepEqual(texts(), [{ title: 'Recording cut short', body: '“Show” stopped early. What was recorded is kept.' }]);
});

test('a clash months ahead is not told again when old notes are cleared', async () => {
    db.settings.getSync();
    await listen();
    const far = NOW + 100 * DAY;
    book({ title: 'A', start: far, end: far + HOUR }); book({ title: 'B', start: far, end: far + HOUR, channel: 'c2' });
    await pass(); assert.equal(asked.length, 1);
    await pass(NOW + 61 * DAY); await pass(NOW + 61 * DAY + MIN); await pass(NOW + 63 * DAY);
    assert.equal(asked.length, 1);
});

test('recordings that may not be named are counted, not listed', async () => {
    await listen();
    finished({ title: 'Reds win 3-1' }); finished({ title: 'Blues 2-0' }); await pass();
    assert.equal(texts()[0].body, 'They are ready to play.');
    finished({ title: 'The News' }); await pass(NOW + MIN);
    assert.equal(texts()[1].body, '“The News” and 2 more are ready to play.');
});

// ---------------------------------------------------------------- what is asked again as it is sent
test('an alert tried again falls under quiet hours too, a restart between or not', async () => {
    await listen();
    const late = NOW + 9 * HOUR + 54 * MIN, morning = NOW + 19 * HOUR; // 9:54 pm, 7 am
    finished({ start: late - 2 * HOUR, end: late - HOUR, part: { ended: late - HOUR } });
    answer = () => ({ status: 503 });
    await pass(late); assert.equal(asked.length, 1);
    answer = () => ({ status: 200 });
    alerts._reset(); pushKey._reset();
    await pass(late + 16 * MIN); await pass(morning - MIN); assert.equal(asked.length, 1);
    await pass(morning); assert.equal(asked.length, 2);
});

/** One alert written down and waiting for Apple, then `change`, and what is sent once Apple answers again. */
async function waiting(change, { wait = 16 * MIN, make = () => finished() } = {}) {
    make();
    answer = () => ({ status: 503 });
    await pass(); assert.ok(asked.length);
    asked = []; answer = () => ({ status: 200 });
    await change();
    await pass(NOW + wait);
    return asked.length;
}
test('a kind switched off, a device unpaired and an admin made viewer get nothing that was waiting', async () => {
    await listen();
    assert.equal(await waiting(() => {}), 1);
    assert.equal(await waiting(() => call(mark, 'PUT', '', { kinds: { recordingReady: false } }), { make: () => finished({ title: 'Two' }) }), 0);
    await call(mark, 'PUT', '', { kinds: { recordingReady: true } });
    // the row of a paired device that is gone, as an older server leaves it
    alerts._reset();
    assert.equal(await waiting(() => sqlite.getDb().prepare("UPDATE push_devices SET device_id = 'gone'").run(), { make: () => finished({ title: 'Three' }) }), 0);
    sqlite.getDb().prepare('UPDATE push_devices SET device_id = NULL').run();
    alerts._reset();
    const other = await db.users.create({ username: `other${Date.now()}`, passwordHash: 'x', role: 'admin' });
    await join(other, 7);
    try {
        const sent = await waiting(() => db.users.update(other.id, { role: 'viewer' }), { make: () => failed('x', { by: anna }) });
        assert.equal(sent, 1); // mark, who still is one
        assert.equal(asked[0].token, phone(1));
    } finally { await db.users.delete(other.id); }
});

test('an alert is not sent once it is of no use', async () => {
    await listen();
    assert.equal(await waiting(() => {}, { wait: 2 * DAY + MIN }), 0);
});

test('a registration left by an account an older server deleted goes, whether on or off', async () => {
    await listen();
    for (const [n, on] of [[8, 1], [9, 0]]) sqlite.getDb().prepare("INSERT INTO push_devices (install_id, user_id, epoch, device_id, token, name, platform, enabled, created_at, updated_at) VALUES (?, ?, 0, NULL, ?, NULL, 'iPhone', ?, 1, 1)").run(install(n), `99${n}`, phone(n), on);
    await pass();
    assert.deepEqual(sqlite.getDb().prepare('SELECT install_id FROM push_devices').all().map(r => r.install_id), [install(1)]);
});

test('a first look that fails notes nothing, and the next does not tell what was there', async () => {
    const hour = Date.now() - HOUR; // (the registration is made at the real time)
    finished({ title: 'Old', start: hour - HOUR, end: hour, part: { ended: hour } });
    const real = recordingsDb.scheduled.listUpcoming;
    recordingsDb.scheduled.listUpcoming = () => { throw new Error('busy'); };
    try { assert.equal((await join(mark, 1)).status, 200); await pass(); finished({ title: 'Since' }); } finally { recordingsDb.scheduled.listUpcoming = real; }
    await pass(NOW + MIN); await pass(NOW + 2 * MIN);
    assert.deepEqual(texts().map(t => t.body), ['“Since” is ready to play.']); // it ended after the device registered
    asked = [];
    finished({ title: 'New' }); await pass(NOW + 33 * MIN);
    assert.deepEqual(texts().map(t => t.body), ['“New” is ready to play.']);
});

// ---------------------------------------------------------------- what Apple answers
test('#561: an answer Apple is slow with does not keep the other devices waiting', async () => {
    for (const n of [1, 2, 3, 4]) await join(mark, n);
    await pass();
    finished({ title: 'One' }); finished({ title: 'Two', by: anna }); await join(anna, 5);
    // a stand-in of its own: the first answers at once, the next is held until every other device has asked
    const held = [], got = [];
    const slow = http2.createServer();
    slow.on('stream', (stream, headers) => {
        stream.resume(); stream.on('error', () => {});
        stream.on('end', () => {
            const reply = () => { stream.respond({ ':status': 200 }); stream.end(); };
            got.push(headers[':path'].replace('/3/device/', ''));
            if (got.length !== 2) reply(); else held.push(reply);
            if (got.length === 5) held.splice(0).forEach(r => r());
        });
    });
    await new Promise(r => slow.listen(0, '127.0.0.1', r));
    const real = pushSend.tuning.origin;
    pushSend.tuning.origin = `http://127.0.0.1:${slow.address().port}`;
    pushSend.tuning.timeoutMs = 2000;
    try { await pass(NOW + MIN); } finally { pushSend.tuning.origin = real; slow.close(); }
    assert.equal(got.length, 5);
    assert.deepEqual(sqlite.getDb().prepare('SELECT DISTINCT state, attempts FROM alert_sends').all(), [{ state: 'sent', attempts: 1 }]);
});

test('one send that times out leaves the others on the connection to be answered', async () => {
    pushSend.tuning.timeoutMs = 2000;
    let release, sessions = 0;
    const held = new Promise(r => { release = r; }), count = () => sessions++;
    apple.on('session', count);
    answer = one => one.token === 'dead' ? null : one.token === 'slow' ? held : { status: 200 };
    const line = pushSend.connect(pushKey.read().key);
    const send = token => line.send({ deviceToken: token, collapseId: token, expiresAt: Date.now() + HOUR, payload: {} });
    try {
        const dead = send('dead');
        await new Promise(r => setTimeout(r, 1000));
        const slow = send('slow');
        assert.equal((await dead).reason, 'timeout');
        release({ status: 200 });
        assert.equal((await slow).result, 'sent', 'Apple accepted it: it must not be sent again');
        assert.equal((await send('next')).result, 'sent');
        assert.equal(sessions, 2, 'the connection that stopped answering was then dropped');
    } finally { line.close(); apple.off('session', count); }
});

test('when Apple says stop, a send whose alert was still being made is not made', async (t) => {
    await listen(mark, 1); await join(mark, 2); await join(anna, 3);
    finished({ title: 'One' }); finished({ title: 'Two', by: anna });
    const real = db.users.getById;
    t.mock.method(db.users, 'getById', async id => { if (String(id) === String(anna.id)) await new Promise(r => setTimeout(r, 500)); return real.call(db.users, id); });
    answer = one => one.token === phone(2) ? { status: 503 } : { status: 200 };
    await pass(NOW + MIN);
    assert.deepEqual(asked.map(a => a.token).sort(), [phone(1), phone(2)].sort());
});

test('a shorter pause that arrives later does not shorten a longer one', async () => {
    await listen(mark, 1); await join(mark, 2); await join(mark, 3);
    finished();
    answer = async one => {
        if (one.token === phone(2)) return { status: 429, reason: 'TooManyProviderTokenUpdates' };
        if (one.token !== phone(3)) return { status: 200 };
        await new Promise(r => setTimeout(r, 500));
        return { status: 400, reason: 'IdleTimeout' };
    };
    await pass(NOW + MIN);
    assert.equal(asked.length, 3);
    asked = []; answer = () => ({ status: 200 });
    await pass(NOW + 5 * MIN);
    assert.deepEqual(asked, [], 'the 20 minutes Apple asked for still run');
    await pass(NOW + 22 * MIN);
    assert.equal(asked.length, 2);
});

test('a wrong app name keeps every device and asks again in an hour', async () => {
    await listen(mark, 1); await join(mark, 2);
    finished();
    answer = () => ({ status: 400, reason: 'DeviceTokenNotForTopic' });
    await pass(); await pass(NOW + 50 * MIN);
    assert.equal(asked.length, 2);
    assert.equal((await call(mark, 'GET')).body.devices.length, 2);
    assert.ok(logged.join().includes('DeviceTokenNotForTopic'));
    asked = []; answer = () => ({ status: 200 });
    await pass(NOW + 61 * MIN); assert.equal(asked.length, 2);
});

test('what Apple refused for a wrong setting is sent at the first look with the right one', async () => {
    await listen(mark, 1);
    finished(); answer = () => ({ status: 400, reason: 'DeviceTokenNotForTopic' });
    await pass(); asked = []; answer = () => ({ status: 200 });
    process.env.PIGTV_PUSH_TOPIC = 'example.right';
    try { alerts._reset(); await pass(NOW + 2 * MIN); } finally { delete process.env.PIGTV_PUSH_TOPIC; }
    assert.equal(asked.length, 1);
});

test('an address Apple calls bad goes, but not the new one the app has registered since', async () => {
    await listen(mark, 1); await join(mark, 2);
    finished();
    answer = a => (a.token === phone(1) ? { status: 400, reason: 'BadDeviceToken' } : { status: 200 });
    await pass();
    assert.deepEqual(alertDevices.list(mark.id).map(d => d.install_id), [install(2)]);
    finished({ title: 'Next', start: NOW - HOUR, end: NOW }); asked = [];
    answer = a => {
        if (a.token !== phone(2)) return { status: 200 };
        alertDevices.register({ installId: install(2), userId: mark.id, epoch: 0, deviceId: null, token: phone(22), name: null, platform: 'iPhone', on: true }, NOW);
        return { status: 410, reason: 'Unregistered' };
    };
    await pass(NOW + HOUR);
    assert.deepEqual(alertDevices.list(mark.id).map(d => d.token), [phone(22)]);
});

test('too many alerts for one device holds that one back only', async () => {
    await listen(mark, 1); await join(mark, 2);
    finished();
    answer = a => (a.token === phone(1) ? { status: 429, reason: 'TooManyRequests' } : { status: 200 });
    await pass(); await pass(NOW + MIN);
    assert.deepEqual(asked.map(a => a.token).sort(), [phone(1), phone(2)].sort());
});

test('a provider token Apple calls expired is made again and the alert sent at once', async () => {
    await listen();
    pushKey.providerToken(pushKey.read().key, NOW - 30 * MIN);
    finished();
    answer = () => (asked.length === 1 ? { status: 403, reason: 'ExpiredProviderToken' } : { status: 200 });
    await pass();
    assert.equal(asked.length, 2);
    assert.notEqual(asked[0].headers.authorization, asked[1].headers.authorization);
});

test('an alert is given up after its sixtieth try', async () => {
    await listen();
    finished();
    answer = () => ({ status: 503 });
    await pass();
    sqlite.getDb().prepare('UPDATE alert_sends SET attempts = 59').run();
    await pass(NOW + 16 * MIN); await pass(NOW + 5 * HOUR);
    assert.equal(asked.length, 2);
});

test('nothing listening at Apple’s address is waited out, not a crash', async () => {
    await listen();
    const real = pushSend.tuning.origin;
    pushSend.tuning.origin = 'http://127.0.0.1:1';
    finished();
    try { await pass(); } finally { pushSend.tuning.origin = real; }
    assert.deepEqual(asked, []);
    await pass(NOW + 2 * MIN); assert.equal(asked.length, 1);
});

test('a key on another curve is no key', () => {
    fs.writeFileSync(keyFile, crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
    assert.equal(pushKey.read().state, 'unreadable');
});

// ---------------------------------------------------------------- clashes
test('who booked a clash by hand was told by the app; the other’s owner is told here', async () => {
    db.settings.getSync();
    await listen(mark, 1); await join(anna, 2);
    const soon = NOW + 30 * MIN;
    book({ title: 'First', start: soon, end: soon + HOUR, by: mark });
    await pass();
    book({ title: 'Second', start: soon, end: soon + HOUR, by: anna, channel: 'c2', created: NOW });
    await pass(NOW + MIN); await pass(NOW + 20 * MIN);
    assert.deepEqual(asked.map(a => a.token), [phone(1)]);
    assert.equal(asked[0].body.aps['interruption-level'], 'time-sensitive'); // within the hour
});

test('a clash already chosen is not told, nor one found in quiet hours that starts before they end', async () => {
    db.settings.getSync();
    await listen();
    const soon = NOW + 3 * HOUR;
    const a = book({ title: 'A', start: soon, end: soon + HOUR }), b = book({ title: 'B', start: soon, end: soon + HOUR, channel: 'c2' });
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET chosen_at = ? WHERE id IN (?, ?)').run(NOW, a, b);
    await pass(); assert.deepEqual(asked, []);
    const night = NOW + 12 * HOUR, early = NOW + 18 * HOUR; // midnight, 6 am
    book({ title: 'C', start: early, end: early + HOUR }); book({ title: 'D', start: early, end: early + HOUR, channel: 'c2' });
    await pass(night); await pass(early - MIN); await pass(NOW + 19 * HOUR);
    assert.deepEqual(asked, []);
});

test('a clash chosen while its alert waits is not told, and one chosen from the start does not send another again', async () => {
    db.settings.getSync();
    await listen();
    const pair = (day, letters) => letters.map((title, i) => book({ title, start: NOW + day * DAY, end: NOW + day * DAY + HOUR, channel: `c${i + 1}` }));
    const choose = ids => { for (const id of ids) sqlite.getDb().prepare('UPDATE scheduled_recordings SET chosen_at = ? WHERE id = ?').run(NOW, id); };
    const first = pair(1, ['A', 'B']);
    assert.equal(await waiting(() => choose(first), { make: () => {} }), 0);
    pair(2, ['C', 'D']);
    await pass(NOW + 60 * MIN); assert.equal(asked.length, 1);
    choose(pair(3, ['E', 'F']));
    await pass(NOW + 61 * MIN); assert.equal(asked.length, 1);
});

test('clashes are worked out once a look, however many alerts and devices there are', async () => {
    db.settings.getSync();
    await listen(mark, 1); await join(mark, 2); await join(anna, 3);
    for (let i = 1; i <= 5; i++) for (const channel of ['c1', 'c2']) book({ title: `${channel} ${i}`, start: NOW + i * DAY, end: NOW + i * DAY + HOUR, channel, by: i % 2 ? mark : anna });
    const real = recordingsDb.scheduled.listUpcoming;
    let read = 0;
    recordingsDb.scheduled.listUpcoming = function () { read++; return real.call(this); };
    try { await pass(); } finally { recordingsDb.scheduled.listUpcoming = real; }
    assert.equal(asked.length, 3);
    assert.equal(read, 1);
});

// ---------------------------------------------------------------- the test alert, and what is kept to itself
test('Send a test goes at once whatever the switches and the hour, and says what went wrong', async () => {
    await join(mark, 1);
    await call(mark, 'PUT', '', { kinds: { recordingReady: false }, quietHours: { from: '00:00', to: '23:59' } });
    assert.deepEqual((await call(mark, 'POST', `/devices/${install(1)}/test`)).body, { sent: true });
    assert.deepEqual(asked.at(-1).body.pigtv, { kind: 'test', to: install(1) });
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

test('test alerts are limited: ten in ten minutes for an account', async () => {
    const guest = await db.users.create({ username: `tester${Date.now()}`, passwordHash: 'x', role: 'viewer' });
    await join(guest, 1);
    const said = [];
    for (let i = 0; i < 11; i++) said.push((await call(guest, 'POST', `/devices/${install(1)}/test`)).status);
    assert.deepEqual(said, [...Array(10).fill(200), 429]);
    assert.equal(asked.length, 10);
});
