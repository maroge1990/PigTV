const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

// 1137: a new password signs that account out everywhere (browsers and paired devices), at once, and nobody else. Tokens
// from before this build carry no epoch and keep working until then.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-password-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const auth = load('auth');
const db = load('db');
const sqlite = load('db/sqlite');

let server, base, admin, adminToken;

before(async () => {
    admin = await db.users.create({ username: 'admin', role: 'admin', passwordHash: await auth.hashPassword('admin-pass') });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth'));
    app.use('/api/devices', load('routes/devices'));
    app.get('/media', auth.streamAuth, (req, res) => res.json({ ok: true }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
    adminToken = await signIn('admin', 'admin-pass');
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

async function call(method, url, token, body) {
    const r = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a plain 401 */ }
    return { status: r.status, body: json };
}
async function signIn(username, password) {
    const r = await call('POST', '/api/auth/login', null, { username, password });
    assert.equal(r.status, 200);
    return r.body.token;
}
async function pair(token, { collect = true } = {}) {
    const { code } = (await call('POST', '/api/devices/pair/start', null, { name: 'TV', platform: 'tvOS' })).body;
    assert.equal((await call('POST', '/api/devices/pair/approve', token, { code })).status, 200);
    return collect ? (await poll(code)).token : code;
}
const poll = async (code) => (await call('GET', `/api/devices/pair/poll?code=${code}`)).body;
let n = 0;
async function viewer() {
    const username = `viewer${++n}`;
    const user = (await call('POST', '/api/auth/users', adminToken, { username, password: 'first-pass', role: 'viewer' })).body;
    return { ...user, browser: await signIn(username, 'first-pass') };
}
/** The status on an API route and on a media route. */
const access = async (token) => [(await call('GET', '/api/auth/me', token)).status, (await call('GET', `/media?token=${token}`)).status];

test('a new password signs the account out in browsers and on paired devices, and nobody else', async () => {
    const a = await viewer();
    const b = await viewer();
    const device = await pair(a.browser);
    const uncollected = await pair(a.browser, { collect: false });
    const otherDevice = await pair(b.browser);
    const otherUncollected = await pair(b.browser, { collect: false });
    for (const t of [a.browser, device, b.browser, otherDevice]) assert.deepEqual(await access(t), [200, 200]);

    const changed = await call('PUT', `/api/auth/users/${a.id}`, adminToken, { password: 'second-pass' });
    assert.equal(changed.status, 200);
    assert.deepEqual(await poll(uncollected), { status: 'expired' }, 'an approval not collected yet');
    for (const t of [a.browser, device]) assert.deepEqual(await access(t), [401, 401]);
    for (const t of [adminToken, b.browser, otherDevice, (await poll(otherUncollected)).token]) assert.deepEqual(await access(t), [200, 200]);

    assert.equal((await call('POST', '/api/auth/login', null, { username: a.username, password: 'first-pass' })).status, 401);
    const again = await signIn(a.username, 'second-pass');
    assert.deepEqual(await access(again), [200, 200]);
    assert.deepEqual(await access(await pair(again)), [200, 200], 'a device paired after the change');
    const devices = (await call('GET', '/api/devices', again)).body;
    assert.deepEqual(devices.map(d => !!d.revoked_at).sort(), [false, true, true], 'the list shows the old ones as revoked');
});

test('an approval not collected yet also goes when its device was already revoked', async () => {
    const a = await viewer();
    const code = await pair(a.browser, { collect: false });
    const [device] = (await call('GET', '/api/devices', a.browser)).body;
    assert.equal((await call('DELETE', `/api/devices/${device.id}`, a.browser)).status, 200);
    await call('PUT', `/api/auth/users/${a.id}`, adminToken, { password: 'second-pass' });
    assert.deepEqual(await poll(code), { status: 'expired' });
});

test('a sign-in from before this build works until the password changes', async () => {
    const a = await viewer();
    const secret = process.env.JWT_SECRET;
    const old = jwt.sign({ id: a.id, username: a.username, role: 'viewer' }, secret, { expiresIn: '24h' });
    sqlite.getDb().prepare('INSERT INTO devices (id, user_id, name, platform, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('old-tv', String(a.id), 'Old TV', 'tvOS', Date.now(), Date.now());
    const oldDevice = jwt.sign({ id: a.id, username: a.username, role: 'viewer', deviceId: 'old-tv' }, secret, { expiresIn: '365d' });
    for (const t of [old, oldDevice]) assert.deepEqual(await access(t), [200, 200]);
    await call('PUT', `/api/auth/users/${a.id}`, adminToken, { password: 'second-pass' });
    for (const t of [old, oldDevice]) assert.deepEqual(await access(t), [401, 401]);
});

test('a new name or role, or an empty password, signs nobody out', async () => {
    const a = await viewer();
    const device = await pair(a.browser);
    assert.equal((await call('PUT', `/api/auth/users/${a.id}`, adminToken, { username: 'renamed', role: 'admin', password: '' })).status, 200);
    for (const t of [a.browser, device]) assert.deepEqual(await access(t), [200, 200]);
});

test('a second change also ends the sign-ins made after the first', async () => {
    const a = await viewer();
    await call('PUT', `/api/auth/users/${a.id}`, adminToken, { password: 'second-pass' });
    const second = await signIn(a.username, 'second-pass');
    await call('PUT', `/api/auth/users/${a.id}`, adminToken, { password: 'second-pass' });
    assert.deepEqual(await access(second), [401, 401]);
});

test('the user answers keep their shape', async () => {
    const a = await viewer();
    const changed = (await call('PUT', `/api/auth/users/${a.id}`, adminToken, { password: 'second-pass' })).body;
    const listed = (await call('GET', '/api/auth/users', adminToken)).body.find(u => u.id === a.id);
    for (const u of [changed, listed]) assert.deepEqual(Object.keys(u).sort(), ['createdAt', 'email', 'id', 'role', 'updatedAt', 'username']);
});

test('changing your own password asks you to sign in again', async () => {
    assert.equal((await call('PUT', `/api/auth/users/${admin.id}`, adminToken, { password: 'admin-pass-2' })).status, 200);
    assert.deepEqual(await access(adminToken), [401, 401]);
    adminToken = await signIn('admin', 'admin-pass-2');
    assert.deepEqual(await access(adminToken), [200, 200]);
});
