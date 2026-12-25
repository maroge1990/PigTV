const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');
const Database = require('better-sqlite3');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #653 (Mark, 25 Dec 2026): an alert to admins once the recorder has been off for ten minutes. What keeps it off is a
// database nothing can be written to, so the alert has to go out without one: here another program holds the file.
process.env.TZ = 'Australia/Melbourne';
process.env.PIGTV_DB_BACKUPS = '0'; delete process.env.PIGTV_PUSH_KEY_FILE; delete process.env.PIGTV_PUSH_TOPIC;
const sandbox = serverSandbox('alerts-recorder');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const alerts = load('services/alerts.mts');
const alertDevices = load('services/alertDevices.mts');
const pushSend = load('services/pushSend.mts');
const recorderStart = load('services/recorderStart.mts');

const MIN = 60e3, HOUR = 60 * MIN;
let apple, asked = [], status = 200, bad = {}, mark, anna, other, works, since;
const real = { error: console.error, warn: console.warn, log: console.log };
const pass = after => alerts.pass(() => since + after);
const told = () => asked.map(a => [a.token, a.body.aps.alert.body]);
const device = (user, n) => alertDevices.register({ installId: `i${n}`, userId: user.id, epoch: 0, deviceId: null, token: `${n}`.padStart(4, '0'), name: null, platform: 'iPhone', on: true });
const OFF = 'PigTV’s recorder could not start, so nothing is being recorded. Another program is using the database.', ON = 'PigTV’s recorder is running again.';

before(async () => {
    apple = http2.createServer();
    apple.on('stream', (stream, headers) => {
        let text = '';
        stream.setEncoding('utf8'); stream.on('data', d => { text += d; });
        stream.on('end', () => { asked.push({ token: headers[':path'].split('/').at(-1), body: JSON.parse(text) }); const [code, reason] = bad[asked.at(-1).token] ?? [status, 'InternalServerError']; stream.respond({ ':status': code }); stream.end(code === 200 ? '' : JSON.stringify({ reason })); });
    });
    await new Promise(r => apple.listen(0, '127.0.0.1', r));
    pushSend.tuning.origin = `http://127.0.0.1:${apple.address().port}`;
    fs.mkdirSync(path.join(sandbox, 'data/push'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'data/push/AuthKey_ABCDE12345.p8'), crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    process.env.PIGTV_PUSH_TEAM_ID = 'TEAM123456';
    mark = await db.users.create({ username: 'mark', passwordHash: 'x', role: 'admin' });
    anna = await db.users.create({ username: 'anna', passwordHash: 'x', role: 'viewer' });
    other = new Database(sqlite.getDb().name);
    sqlite.getDb().pragma('busy_timeout = 20');
    console.error = console.warn = console.log = () => {};
});
after(() => { Object.assign(console, real); recorderStart.stop(); other.close(); apple.close(); sqlite.getDb().close(); removeSandbox(sandbox); });
beforeEach(() => {
    asked = []; status = 200; bad = {}; works = false;
    alerts._reset();
    sqlite.getDb().exec('DELETE FROM push_devices; DELETE FROM alert_prefs; DELETE FROM alert_facts; DELETE FROM alerts; DELETE FROM alert_sends; DELETE FROM alert_episodes;');
    device(mark, 1); device(anna, 2);
});
/** The recorder's start fails, and the file is held, until `mend`. */
function breakIt() {
    works = false;
    other.exec('BEGIN IMMEDIATE');
    recorderStart.start(() => { if (!works) sqlite.getDb().exec('DELETE FROM alert_facts'); }, { retryMs: HOUR });
    assert.equal(recorderStart.state().running, false);
    since = recorderStart.state().since;
}
function mend() { other.exec('ROLLBACK'); works = true; recorderStart.start(() => {}); assert.equal(recorderStart.state().running, true); }

test('told once, after ten minutes, to admins only, with the database held by another program; and once when it runs', async () => {
    breakIt();
    try {
        await pass(9 * MIN); assert.deepEqual(told(), []);
        await pass(10 * MIN); await pass(11 * MIN); await pass(30 * HOUR);
        assert.deepEqual(told(), [['0001', OFF]]);
        assert.deepEqual([asked[0].body.pigtv, asked[0].body.aps.category], [{ kind: 'recorderOff', to: 'i1' }, 'SERVER']);
    } finally { mend(); }
    await pass(31 * HOUR); await pass(32 * HOUR);
    assert.deepEqual(told().slice(1), [['0001', ON]]);
});

test('a start that works within ten minutes says nothing', async () => {
    breakIt();
    try { await pass(5 * MIN); } finally { mend(); }
    await pass(20 * MIN);
    assert.deepEqual(told(), []);
});

test('Apple cannot take it: tried again later, not every minute', async () => {
    breakIt();
    try {
        status = 500;
        await pass(10 * MIN); await pass(11 * MIN);
        assert.equal(asked.length, 1);
        status = 200;
        await pass(26 * MIN); await pass(27 * MIN);
        assert.equal(asked.length, 2);
    } finally { mend(); }
});

test('the switch turns it off, and quiet hours hold it until they end', async () => {
    assert.ok(alerts.kindsFor(mark).some(k => k.id === 'recorderOff'));
    assert.ok(!alerts.kindsFor(anna).some(k => k.id === 'recorderOff'));
    alertDevices.setPrefs(mark.id, { kinds: { recorderOff: false } });
    breakIt();
    try { await pass(20 * MIN); assert.deepEqual(told(), []); } finally { mend(); }
    const clock = ms => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    alertDevices.setPrefs(mark.id, { kinds: { recorderOff: true }, quietHours: { on: true, from: clock(Date.now() - HOUR), to: clock(Date.now() + HOUR) } });
    breakIt();
    try {
        await pass(20 * MIN); assert.deepEqual(told(), []);
        await pass(61 * MIN); assert.deepEqual(told(), [['0001', OFF]]);
    } finally { mend(); }
});

test('one device Apple refuses holds up no other, and one whose address was dead is told at its new one', async () => {
    bad = { '0001': [400, 'DeviceTokenNotForTopic'], '0003': [410, 'Unregistered'] };
    device(mark, 3);
    breakIt();
    try {
        await pass(10 * MIN);
        assert.deepEqual(asked.map(a => a.token).sort(), ['0001', '0003']);
        other.exec('ROLLBACK');
        device(mark, 4);
        alertDevices.register({ installId: 'i3', userId: mark.id, epoch: 0, deviceId: null, token: '0033', name: null, platform: 'iPhone', on: true });
        other.exec('BEGIN IMMEDIATE');
        await pass(12 * MIN);
        assert.deepEqual(asked.slice(2).map(a => a.token).sort(), ['0004', '0033']);
    } finally { mend(); }
});

test('a device told that it is off, at another address by the time it runs, is told so there and not twice', async () => {
    breakIt();
    try { await pass(10 * MIN); } finally { mend(); }
    alertDevices.register({ installId: 'i1', userId: mark.id, epoch: 0, deviceId: null, token: '0011', name: null, platform: 'iPhone', on: true });
    await pass(12 * MIN); await pass(13 * MIN);
    assert.deepEqual(told(), [['0001', OFF], ['0011', ON]]);
});
