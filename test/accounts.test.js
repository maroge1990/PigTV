// Accounts over their real routes: who may be made, changed and deleted, what the person is told, and signing in (#655, #664).
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

process.env.PIGTV_DB_BACKUPS = '0';
process.env.JWT_SECRET ||= 'test-only-signing-key-not-used-outside-fixtures-12345';
const sandbox = serverSandbox('accounts');
const load = (f) => require(path.join(sandbox, 'server', f));
const db = load('db.mts'), auth = load('auth.mts'), sqlite = load('db/sqlite.mts');
const routes = load('routes/auth.mts').default;
const real = { error: console.error };
let server, base, admin, token;

before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', routes);
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    base = `http://127.0.0.1:${server.address().port}/api/auth`;
    console.error = () => {};
});
after(() => { console.error = real.error; server.close(); sqlite.getDb().close(); removeSandbox(sandbox); });
beforeEach(async () => {
    sqlite.getDb().exec('DELETE FROM app_users; DELETE FROM devices; DELETE FROM pairing_codes; DELETE FROM favorites');
    routes.loginFailures.clear('127.0.0.1|owner');
    admin = await db.users.create({ username: 'owner', passwordHash: await auth.hashPassword('secret1'), role: 'admin' });
    token = auth.generateToken(admin);
});
async function call(method, at, body, { as = token } = {}) {
    const r = await fetch(base + at, { method, headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${as}` } : {}) },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
}

test('what cannot be done is a refusal with its reason, which the web shows, never a server fault', async () => {
    const viewer = { username: 'anna', password: 'secret1', role: 'viewer' };
    const anna = (await call('POST', '/users', viewer)).body;
    assert.deepEqual(await call('POST', '/users', viewer), { status: 409, body: { error: 'Username already exists' } });
    assert.deepEqual(await call('PUT', `/users/${anna.id}`, { username: 'owner' }), { status: 409, body: { error: 'Username already exists' } });
    assert.deepEqual(await call('PUT', '/users/999', { role: 'viewer' }), { status: 404, body: { error: 'User not found' } });
    assert.deepEqual(await call('DELETE', '/users/999'), { status: 404, body: { error: 'User not found' } });
});

test('the last administrator stays one, also when two are changed at once, and nobody deletes their own account', async () => {
    assert.deepEqual(await call('PUT', `/users/${admin.id}`, { role: 'viewer' }), { status: 400, body: { error: 'Cannot remove admin role from the last admin user' } });
    assert.equal((await db.users.getById(admin.id)).role, 'admin');
    const second = await db.users.create({ username: 'second', passwordHash: 'x', role: 'admin' });
    assert.deepEqual(await call('DELETE', `/users/${admin.id}`), { status: 400, body: { error: 'Cannot delete your own account' } });
    assert.ok(await db.users.getById(admin.id));
    const both = await Promise.allSettled([admin.id, second.id].map(id => db.users.update(id, { role: 'viewer' })));
    assert.deepEqual(both.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal((await db.users.getAll()).filter(u => u.role === 'admin').length, 1);
});

test('a user name is text with something in it; a password is text', async () => {
    for (const username of ['   ', { a: 1 }, 'x'.repeat(65), 'a\nb', 7]) {
        const { status, body } = await call('POST', '/users', { username, password: 'secret1', role: 'viewer' });
        assert.equal(status, 400, JSON.stringify(username));
        assert.match(body.error, /user name must have/);
    }
    assert.equal((await call('PUT', `/users/${admin.id}`, { username: '  ' })).status, 400);
    assert.equal((await call('POST', '/users', { username: 'n', password: 1234567, role: 'viewer' })).status, 400);
    assert.equal((await call('POST', '/users', { username: '  kid ', password: 'secret1', role: 'viewer' })).body.username, 'kid');
    assert.equal((await call('POST', '/login', { username: 'owner', password: 1234567 }, { as: null })).status, 401);
});

test('first set-up makes one account, however many ask at once, and is over after it', async () => {
    assert.deepEqual(await call('POST', '/setup', { username: 'late', password: 'secret1' }, { as: null }), { status: 400, body: { error: 'Setup already completed' } });
    sqlite.getDb().exec('DELETE FROM app_users');
    const made = await Promise.all(['a', 'b', 'c'].map(username => call('POST', '/setup', { username, password: 'secret1' }, { as: null })));
    assert.deepEqual(made.map(r => r.status).sort(), [201, 400, 400]);
    assert.equal(await db.users.count(), 1);
});

test('a deleted user takes along what only they had', async () => {
    const anna = await db.users.create({ username: 'anna', passwordHash: 'x', role: 'viewer' });
    const d = sqlite.getDb();
    load('db/recordingsDb.mts').initSchema();
    for (const u of [anna.id, admin.id]) {
        d.prepare("INSERT INTO favorites (user_id, source_id, item_id, item_type) VALUES (?, 1, 'x', 'channel')").run(u);
        d.prepare('INSERT INTO account_guide_categories (user_id, source_id, category_id, hidden, position) VALUES (?, 1, 1, 0, 1)').run(u);
        d.prepare('INSERT INTO account_guide_category_revs (user_id, rev) VALUES (?, 1)').run(u);
    }
    assert.equal((await call('DELETE', `/users/${anna.id}`)).status, 200);
    for (const t of ['favorites', 'account_guide_categories', 'account_guide_category_revs']) {
        assert.deepEqual(d.prepare(`SELECT DISTINCT user_id FROM ${t}`).all().map(r => r.user_id), [admin.id], t);
    }
});

test('sign-ins that come together are counted as they come, one password is checked at a time, and too many wait no longer', async () => {
    let running = 0, most = 0, checks = 0;
    const slow = async (password, hash) => {
        checks++; most = Math.max(most, ++running);
        await new Promise(r => setTimeout(r, 5));
        running--; return auth.verifyPassword(password, hash);
    };
    auth.configureLocalStrategy(db.users.getByUsername, slow);
    try {
        const all = await Promise.all(Array.from({ length: 40 }, () => call('POST', '/login', { username: 'owner', password: 'wrong' }, { as: null })));
        assert.equal(all.filter(r => r.status === 401).length, 10);
        assert.equal(all.filter(r => r.status === 429).length, 30);
        assert.equal(checks, 10);
        const names = await Promise.all(Array.from({ length: 40 }, (_, i) => call('POST', '/login', { username: `n${i}`, password: 'wrong' }, { as: null })));
        assert.equal(names.filter(r => r.status === 401).length, 20);
        assert.match(names.find(r => r.status === 429).body.error, /Too many sign-ins at once/);
        assert.equal(checks, 30, 'a name nobody has goes the same way');
        assert.equal(most, 1);
        const again = await call('POST', '/login', { username: names[0].status === 429 ? 'n0' : 'n39', password: 'wrong' }, { as: null });
        assert.equal(again.status, 401);
    } finally { auth.configureLocalStrategy(db.users.getByUsername, auth.verifyPassword); }
    routes.loginFailures.clear('127.0.0.1|owner');
    for (let i = 0; i < 12; i++) assert.equal((await call('POST', '/login', { username: 'owner', password: 'secret1' }, { as: null })).status, 200, 'the right password is never held back');
});

test('a fault of the server\'s own is no failed sign-in', async () => {
    auth.configureLocalStrategy(async () => { throw new Error('disk'); }, auth.verifyPassword);
    try {
        for (let i = 0; i < 12; i++) assert.equal((await call('POST', '/login', { username: 'owner', password: 'secret1' }, { as: null })).status, 500);
    } finally { auth.configureLocalStrategy(db.users.getByUsername, auth.verifyPassword); }
});
