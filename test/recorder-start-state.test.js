// #653: services/recorderStart.mts by itself, and Status while a part of it cannot be read (a full disk).
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

process.env.PIGTV_DB_BACKUPS = '0';
process.env.JWT_SECRET ||= 'test-only-signing-key-not-used-outside-fixtures-12345';
const sandbox = serverSandbox('recorder-state');
const load = (f) => require(path.join(sandbox, 'server', f));
const sqlite = load('db/sqlite.mts'), recorderStart = load('services/recorderStart.mts');
after(() => { recorderStart.stop(); sqlite.getDb().close(); removeSandbox(sandbox); });
const failing = (code) => Object.assign(new Error('secret words'), { code });
const wait = async (ask) => { for (let i = 0; i < 400 && !ask(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(ask()); };

test('tried until it runs, once; the reason is a fixed sentence and the first failure\'s time is kept', async () => {
    const errors = [];
    const real = console.error; console.error = (m) => errors.push(m);
    try {
        let tries = 0; const waits = [];
        recorderStart.start(() => {
            waits.push(sqlite.getDb().pragma('busy_timeout', { simple: true }));
            tries++;
            if (tries < 4) throw failing(tries === 1 ? 'SQLITE_BUSY' : 'SQLITE_FULL');
        }, { retryMs: 20 });
        const first = recorderStart.state();
        assert.equal(first.running, false);
        assert.equal(first.reason, 'Another program is using the database.');
        await wait(() => recorderStart.state().reason === 'The server’s disk is full.');
        assert.equal(recorderStart.state().since, first.since);
        await wait(() => recorderStart.state().running === true);
        await new Promise(r => setTimeout(r, 80));
        assert.equal(tries, 4, 'not started again once it runs');
        assert.deepEqual(waits, [5000, 200, 200, 200], 'only the first try may wait long for a busy database');
        assert.equal(sqlite.getDb().pragma('busy_timeout', { simple: true }), 5000, 'and everything else waits as before');
        assert.equal(errors.length, 1, 'one line, not one for each try');
    } finally { console.error = real; }
});

test('stop ends the tries', async () => {
    let tries = 0;
    const real = console.error; console.error = () => {};
    try { recorderStart.start(() => { tries++; throw failing('X'); }, { retryMs: 20 }); } finally { console.error = real; }
    assert.equal(recorderStart.state().reason, 'The recorder could not start.');
    recorderStart.stop();
    await new Promise(r => setTimeout(r, 80));
    assert.equal(tries, 1);
});

test('Status answers without a part that cannot be read', async () => {
    const express = require('express');
    const db = load('db.mts'), auth = load('auth.mts');
    const user = await db.users.create({ username: 'owner', passwordHash: 'x', role: 'admin' });
    const app = express(); app.use('/api/status', load('routes/status.mts').default);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const real = sqlite.getDb().exec;
    try {
        // as a full disk does it: the first write (this part makes its table when first read) fails
        sqlite.getDb().exec = () => { throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }); };
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/status`, { headers: { authorization: `Bearer ${auth.generateToken(user)}` } });
        const body = await r.json();
        assert.equal(r.status, 200, JSON.stringify(body));
        assert.equal(body.interruptions, null);
        assert.equal(body.recorder.running, false);
        assert.deepEqual(body.recordings, { active: [], upcoming: [] });
        assert.deepEqual(body.recentProblems, []);
    } finally { delete sqlite.getDb().exec; server.close(); }
});
