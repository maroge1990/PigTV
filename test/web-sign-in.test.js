// #654 (Mark, 25 Dec 2026): a browser stays signed in while PigTV is used, ends after 7 days unused, and at once when signed
// out. It ended 24 hours after signing in, mid-programme too, and signing out left the token good for the rest of them.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const Database = require('better-sqlite3');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

process.env.PIGTV_DB_BACKUPS = '0';
process.env.JWT_SECRET ||= 'test-only-signing-key-not-used-outside-fixtures-12345';
const sandbox = serverSandbox('web-sign-in');
const load = (f) => require(path.join(sandbox, 'server', f));
const db = load('db.mts'), auth = load('auth.mts'), sqlite = load('db/sqlite.mts'), web = load('services/webSignIn.mts');
const HOUR = 3600e3, DAY = 24 * HOUR, T0 = Date.now();
const rows = () => sqlite.getDb().prepare('SELECT * FROM web_sign_ins').all();
const at = (ms) => web._setClock(() => T0 + ms);
let server, base, owner;

before(async () => {
    owner = await db.users.create({ username: 'owner', role: 'admin', passwordHash: await auth.hashPassword('secret1') });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth.mts').default);
    app.get('/media', auth.streamAuth, (req, res) => res.json(req.user));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); sqlite.getDb().close(); removeSandbox(sandbox); });
beforeEach(() => { at(0); sqlite.getDb().exec('DELETE FROM web_sign_ins'); });

const call = (method, url, token, body) => fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
const signIn = async (username = 'owner', password = 'secret1') => (await (await call('POST', '/api/auth/login', null, { username, password })).json()).token;
const me = async (token) => (await call('GET', '/api/auth/me', token)).status;
const stream = async (token) => (await fetch(`${base}/media?token=${encodeURIComponent(token)}`)).status;

test('used, it lasts for as long as it is used, a stream alone included; unused, it ends after seven days', async () => {
    const token = await signIn();
    at(25 * HOUR);
    assert.equal(await stream(token), 200, 'past the old 24 hours, mid-programme');
    for (let day = 5; day <= 60; day += 5) { at(day * DAY); assert.equal(await stream(token), 200, `day ${day}`); }
    at(60 * DAY + 7 * DAY - HOUR);
    assert.equal(await me(token), 200);
    at(60 * DAY + 14 * DAY);
    assert.equal(await me(token), 401);
    assert.equal(await stream(token), 401);
    await signIn();
    assert.equal(rows().length, 1, 'and it is cleared away at the next sign-in');
});

test('signing out ends that sign-in at once, and no other', async () => {
    const [here, there] = [await signIn(), await signIn()];
    assert.equal((await call('POST', '/api/auth/logout', here)).status, 200);
    assert.deepEqual([await me(here), await stream(here), await me(there)], [401, 401, 200]);
    assert.equal((await call('POST', '/api/auth/logout', here)).status, 200, 'again, or with nothing, is no fault');
    assert.equal((await call('POST', '/api/auth/logout')).status, 200);
});

test('the database holds nothing that signs anyone in, and a made-up word is refused', async () => {
    const token = await signIn();
    assert.ok(token.length > 40);
    assert.ok(!JSON.stringify(rows()).includes(token.slice(4)));
    assert.deepEqual([await me(rows()[0].digest), await me(`web_${rows()[0].digest}`), await me('web_')], [401, 401, 401]);
});

test('a new password and a deleted account end it; the role is the account\'s own of the moment', async () => {
    const anna = await db.users.create({ username: 'anna', role: 'viewer', passwordHash: await auth.hashPassword('secret2') });
    const first = await signIn('anna', 'secret2');
    await db.users.update(anna.id, { role: 'admin' });
    assert.equal((await (await fetch(`${base}/media?token=${first}`)).json()).role, 'admin');
    await db.users.update(anna.id, { passwordHash: await auth.hashPassword('secret3') });
    assert.equal(await me(first), 401);
    const second = await signIn('anna', 'secret3');
    assert.equal(await me(second), 200);
    await db.users.delete(anna.id);
    assert.equal(await me(second), 401);
    assert.equal(rows().filter(r => r.user_id === anna.id).length, 0);
});

test('one from before this build goes on until its own end', async () => {
    assert.equal(await me(auth.generateToken(owner)), 200);
});

test('a database that cannot be written to: signing in still works, and a sign-in in use goes on', async () => {
    const token = await signIn(), warn = console.warn;
    sqlite.getDb().pragma('query_only = 1');
    console.warn = () => {};
    try {
        at(3 * HOUR);
        assert.equal(await me(token), 200);
        const other = await signIn();
        assert.equal(await me(other), 200);
        assert.ok(!other.startsWith('web_'), 'one that needs nothing kept');
    } finally { sqlite.getDb().pragma('query_only = 0'); console.warn = warn; }
    at(4 * HOUR);
    await me(token);
    assert.equal(rows()[0].used_at, T0 + 4 * HOUR, 'and it is written down again once it can be');
});

/** Another program holds the file while `fn` runs. */
async function held(fn) {
    const other = new Database(sqlite.getDb().name), warn = console.warn;
    other.exec('BEGIN IMMEDIATE'); console.warn = () => {};
    try { return await fn(); } finally { other.exec('ROLLBACK'); other.close(); console.warn = warn; }
}

test('signing out holds while the row cannot be deleted, for a day\'s token too, and stops nothing for long', async () => {
    const kept = await signIn();
    await held(async () => {
        const day = await signIn();
        assert.ok(!day.startsWith('web_'));
        const started = Date.now();
        for (const token of [kept, day]) assert.equal((await call('POST', '/api/auth/logout', token)).status, 200);
        for (let i = 0; i < 5; i++) await call('POST', '/api/auth/logout', `web_made-up-${i}`);
        assert.ok(Date.now() - started < 3000, 'not the five seconds a write may wait');
        assert.deepEqual([await me(kept), await stream(kept), await me(day)], [401, 401, 401]);
    });
    assert.equal(await me(kept), 401);
});

test('a paired device\'s token is not ended by signing out', async () => {
    const pairing = load('services/deviceAuth.mts'), { code } = pairing.startPairing({ name: 'TV' });
    pairing.approvePairing(code, owner);
    const { token } = pairing.pollPairing(code);
    await call('POST', '/api/auth/logout', token);
    assert.equal(await me(token), 200);
});

test('weeks in which nothing can be written down do not end a sign-in in use', async () => {
    const token = await signIn();
    await held(async () => { for (let day = 1; day <= 20; day += 3) { at(day * DAY); assert.equal(await me(token), 200, `day ${day}`); } });
    at(21 * DAY);
    await signIn();
    assert.equal(await me(token), 200, 'nor does the clearing at another sign-in');
});

test('a sign-in made while the clock was ahead still ends after seven days unused', async () => {
    at(3650 * DAY);
    const token = await signIn();
    at(0); assert.equal(await me(token), 200);
    at(8 * DAY); assert.equal(await me(token), 401);
    at(3650 * DAY);
    const unused = await signIn();
    at(9 * DAY); await signIn();
    at(17 * DAY); assert.equal(await me(unused), 401, 'one not used since, once anybody signs in');
});
