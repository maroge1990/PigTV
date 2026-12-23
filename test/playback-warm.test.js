const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// D-96: nothing starts the next channel ahead of a play. An installed Apple app still has the call and reads the flags
// (CLIENT-CONTRACT.md), so it goes on getting what it got while warming was off.
const sandbox = serverSandbox('warm');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const transcodeSession = load('services/transcodeSession.mts');
const coordinator = load('services/streamCoordinator.mts');

let server, base;
const token = jwt.sign({ id: 1, username: 'owner', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
const warm = (body, headers = { Authorization: `Bearer ${token}` }) => fetch(`${base}/api/playback/warm`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

before(async () => {
    await db.users.create({ username: 'owner', role: 'admin' });
    const app = express();
    app.use(express.json());
    app.use('/api/playback', load('routes/playback.mts').default);
    app.use('/api/info', load('routes/info.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server.closeAllConnections?.();
    server.close();
    removeSandbox(sandbox);
});

test('a warm request answers 204 with no body, and starts and holds nothing', async () => {
    const response = await warm({ sourceId: 1, channelId: 10, capabilities: { segmentedDelivery: true } });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(transcodeSession.getAllSessions().length, 0);
    assert.equal(coordinator.listLeases().length, 0);
});

test('it still needs a signed-in user and a channel', async () => {
    assert.equal((await warm({ sourceId: 1, channelId: 10 }, {})).status, 401);
    assert.equal((await warm({ sourceId: 1 })).status, 400);
});

test('info keeps the flag older apps count on, and says warming is off', async () => {
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.equal(info.features.warming, true);
    assert.equal(info.warmingEnabled, false);
});
