// PUT /api/settings keeps only what a setting can be, and a new update interval is used at once, by one timer (#655, #664).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

process.env.PIGTV_DB_BACKUPS = '0';
process.env.JWT_SECRET ||= 'test-only-signing-key-not-used-outside-fixtures-12345';
const sandbox = serverSandbox('settings-check');
const load = (f) => require(path.join(sandbox, 'server', f));
const db = load('db.mts'), auth = load('auth.mts'), sync = load('services/syncService.mts').default;
let server, token;

before(async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/settings', load('routes/settings.mts').default);
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    token = auth.generateToken(await db.users.create({ username: 'owner', passwordHash: 'x', role: 'admin' }));
});
after(() => { sync.stopSyncTimer(); clearInterval(sync._guideTimer); server.close(); load('db/sqlite.mts').getDb().close(); removeSandbox(sandbox); });
const put = async (body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api/settings`, { method: 'PUT', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
    return { status: r.status, body: await r.json() };
};

test('a value a setting cannot have is refused in words, and nothing of that request is saved', async () => {
    const before = await db.settings.get();
    for (const bad of [{ defaultPreBufferMin: -600 }, { defaultPostBufferMin: 'abc' }, { minFreeSpaceGB: null }, { minFreeSpaceGB: '' }, { maxProviderStreams: 0 }, { maxProviderStreams: 1.5 },
        { epgRefreshInterval: 'weekly' }, { epgRefreshInterval: '-4' }, { epgRefreshInterval: '0.5' }, { adDetectionEnabled: 'false' }, { userAgentPreset: 'toString' },
        { userAgentCustom: 'a\nb' }, { recordingsPath: 123 }, { viewerIdleTimeoutSec: 0 }]) {
        const { status, body } = await put({ relayEnabled: true, ...bad });
        assert.equal(status, 400, JSON.stringify(bad));
        assert.match(body.error, /^[A-Z].*\.$/);
    }
    assert.deepEqual(await db.settings.get(), before);
});

test('what the web page sends is saved; a key that is no setting is left out', async () => {
    const sent = { minFreeSpaceGB: 0, defaultPreBufferMin: 0, defaultPostBufferMin: 120, adDetectionEnabled: true, userAgentPreset: 'custom', userAgentCustom: 'My TV/1.0', standbyEnabled: false };
    const { status } = await put({ ...sent, epgRefreshInterval: '0', nonsense: 'kept', constructor: 1 });
    assert.equal(status, 200);
    const now = await db.settings.get();
    for (const [k, v] of Object.entries(sent)) assert.equal(now[k], v, k);
    assert.equal(now.epgRefreshInterval, '0');
    assert.ok(!('nonsense' in now) && !Object.hasOwn(now, 'constructor'));
});

test('a new update interval is used at once', async () => {
    await put({ epgRefreshInterval: '24' });
    assert.equal(sync._currentInterval, 24);
    const old = sync._syncTimer;
    await put({ epgRefreshInterval: '4' });
    assert.equal(sync._currentInterval, 4);
    assert.ok(sync._syncTimer && sync._syncTimer !== old);
    await put({ epgRefreshInterval: '0' });
    assert.equal(sync._syncTimer, null);
});

test('an interval changed while a scheduled update runs leaves one timer, the new one', async () => {
    const real = { setTimeout: global.setTimeout, syncAll: sync.syncAll };
    const armed = new Map();
    let n = 0, done;
    await put({ epgRefreshInterval: '24' });
    sync.stopSyncTimer(); sync._currentInterval = null;
    sync.syncAll = () => new Promise(r => { done = r; });
    global.setTimeout = (fn, ms, ...a) => { if (ms < 1000 && ms !== undefined) return real.setTimeout(fn, ms, ...a); const t = { id: ++n, unref() {} }; armed.set(t, fn); return t; };
    try {
        await sync.startSyncTimer();
        const [first] = armed.keys();
        const run = armed.get(first)(); // the 24 h timer goes off
        await db.settings.update({ epgRefreshInterval: '6' });
        await sync.restartSyncTimer();
        assert.equal(armed.size, 2);
        done(); await run;
        assert.equal(armed.size, 2, 'the old timer does not start itself again');
        // and one that nobody changed does
        const [, second] = armed.keys();
        const next = armed.get(second)(); done(); await next;
        assert.equal(armed.size, 3);
    } finally { global.setTimeout = real.setTimeout; sync.syncAll = real.syncAll; sync._syncTimer = null; }
});
