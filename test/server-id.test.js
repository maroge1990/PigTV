const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #645: `serverId` in /api/info, so the app keeps its downloads when the same server is reached by another address.
const sandbox = serverSandbox('server-id');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite.mts');
const { serverId } = load('services/serverId.mts');

let server, base;
before(async () => {
    const app = express();
    app.use('/api/info', load('routes/info.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});
const info = async () => (await fetch(`${base}/api/info`)).json();
const stored = () => sqlite.getDb().prepare("SELECT value FROM meta WHERE key = 'server_id'").all().map(r => r.value);

test('two first calls at once end with one id, which every later call answers', async () => {
    const [a, b] = await Promise.all([info(), info()]);
    assert.match(a.serverId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(b.serverId, a.serverId);
    assert.deepEqual(stored(), [a.serverId]);
});

test('an id another process stored between the read and the insert is the one answered', () => {
    const db = sqlite.getDb();
    db.prepare("DELETE FROM meta WHERE key = 'server_id'").run();
    const real = db.prepare.bind(db);
    db.prepare = sql => {
        if (sql.startsWith('INSERT OR IGNORE INTO meta')) real("INSERT INTO meta (key, value) VALUES ('server_id', 'theirs')").run();
        return real(sql);
    };
    try { assert.equal(serverId(), 'theirs'); } finally { delete db.prepare; }
    assert.deepEqual(stored(), ['theirs']);
});

test('the id is still there when the database is opened again (an update, or an older version and back)', () => {
    const id = serverId();
    const Database = require('better-sqlite3');
    const file = sqlite.getDb().name;
    const again = new Database(file, { readonly: true });
    try { assert.equal(again.prepare("SELECT value FROM meta WHERE key = 'server_id'").get().value, id); } finally { again.close(); }
});

test('an id that cannot be read is left out, and the rest still answers', async () => {
    const db = sqlite.getDb();
    db.exec('ALTER TABLE meta RENAME TO meta_away');
    try {
        const body = await info();
        assert.ok(!('serverId' in body));
        assert.equal(body.name, 'PigTV');
    } finally { db.exec('ALTER TABLE meta_away RENAME TO meta'); }
});
