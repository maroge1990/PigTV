const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, stopServer } = require('./helpers/server');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// The real server in a sandbox copy with its own data/ folder (as api-404.test.js does):
// the container HEALTHCHECK (R17) depends on this endpoint, so test the real thing.
const sandbox = serverSandbox('health', { web: true });

let server, base;

before(async () => {
    server = await startServer({ cwd: sandbox, env: { JWT_SECRET: 'test-only-signing-key-not-used-outside-fixtures-12345' } });
    base = server.base;
});

after(async () => {
    await stopServer(server);
    removeSandbox(sandbox);
});

test('GET /api/health answers 200 with no token, in a fixed small shape', async () => {
    const r = await fetch(`${base}/api/health`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /json/);
    const body = await r.json();
    assert.deepEqual(Object.keys(body).sort(), ['db', 'ok', 'recorder', 'recordingsFolder']);
    assert.equal(body.ok, true);
    assert.equal(body.db, true);
    assert.ok(body.recordingsFolder === null || typeof body.recordingsFolder === 'boolean');
});

test('it leaks no paths, versions or secrets', async () => {
    const text = await (await fetch(`${base}/api/health`)).text();
    assert.ok(text.length < 100, text);
    assert.doesNotMatch(text, /\/|token|secret|password|build|version/i);
});
