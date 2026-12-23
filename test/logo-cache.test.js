const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const { until } = require('./helpers/wait');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0112 (roadmap S1.4): a logo cache so clients fetch a channel logo from us,
// once, instead of a slow (or dead) provider URL on every guide load. Not an
// open image proxy: only a key registered via services/logoCache.js (because
// it actually appeared as a channel/EPG logo) resolves to anything.
// #587: with `noHandles` set, Node's answer to EMFILE: a process with no pipes, its 'error' in the next tick.
const childProcess = require('node:child_process');
const realSpawn = childProcess.spawn;
let noHandles = false;
childProcess.spawn = (...args) => {
    if (!noHandles) return realSpawn(...args);
    const proc = new (require('node:events').EventEmitter)();
    process.nextTick(() => proc.emit('error', new Error('spawn EMFILE')));
    return proc;
};

const sandbox = serverSandbox('logo-cache');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite.mts');
const { registerLogo, keyForUrl } = load('services/logoCache.mts');

let server, base;
let imageServer, imageBase, fetchCount;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // just a plausible-looking header, not a real decodable PNG

before(async () => {
    // A tiny local "provider" so the logo route has something real to fetch,
    // and so the test can count how many times it was hit.
    fetchCount = 0;
    imageServer = http.createServer((req, res) => {
        fetchCount++;
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(PNG_BYTES);
    });
    imageServer.listen(0, '127.0.0.1');
    await once(imageServer, 'listening');
    imageBase = `http://127.0.0.1:${imageServer.address().port}`;

    const app = express();
    // No ffmpegPath set: exercises the "keep the original" path without
    // depending on ffmpeg being installed in the test environment.
    app.use('/api/logo', load('routes/logo.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    imageServer?.closeAllConnections?.();
    imageServer?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

test('an unregistered key is a 404, not a fetch of anything', async () => {
    const res = await fetch(`${base}/api/logo/0000000000000000000000000000dead`);
    assert.equal(res.status, 404);
    assert.equal(fetchCount, 0, 'an unknown key must never reach the network');
});

test('a malformed key (not our hash shape) is refused before touching the database', async () => {
    const res = await fetch(`${base}/api/logo/${encodeURIComponent('../../etc/passwd')}`);
    assert.equal(res.status, 404);
});

test('a known key fetches the logo once, then serves it from disk on later requests', async () => {
    const url = `${imageBase}/channel-logo.png`;
    const path0 = registerLogo(url);
    const key = keyForUrl(url);
    assert.equal(path0, `/api/logo/${key}`);

    const first = await fetch(`${base}${path0}`);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('content-type'), 'image/png');
    assert.equal(first.headers.get('cache-control'), 'public, max-age=2592000');
    assert.ok(first.headers.get('etag'));
    const body1 = Buffer.from(await first.arrayBuffer());
    assert.ok(body1.equals(PNG_BYTES));
    assert.equal(fetchCount, 1);

    const second = await fetch(`${base}${path0}`);
    assert.equal(second.status, 200);
    assert.equal(fetchCount, 1, 'the second request must be served from disk, not fetched again');

    const row = sqlite.getDb().prepare('SELECT * FROM logo_cache WHERE key = ?').get(key);
    assert.ok(row.fetched_at, 'the row records when it was fetched');
    assert.equal(row.bytes, PNG_BYTES.length);
});

test('a matching If-None-Match answers 304', async () => {
    const url = `${imageBase}/etag-logo.png`;
    const p = registerLogo(url);

    const first = await fetch(`${base}${p}`);
    const etag = first.headers.get('etag');
    assert.ok(etag);

    const revalidated = await fetch(`${base}${p}`, { headers: { 'If-None-Match': etag } });
    assert.equal(revalidated.status, 304);
});

test('a non-image response is refused rather than cached', async () => {
    const textServer = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>not an image</html>');
    });
    textServer.listen(0, '127.0.0.1');
    await once(textServer, 'listening');
    const textBase = `http://127.0.0.1:${textServer.address().port}`;

    const p = registerLogo(`${textBase}/not-an-image`);
    const res = await fetch(`${base}${p}`);
    assert.equal(res.status, 502);

    textServer.close();
});

// ---- S6 (0249): the download's deadline covers the body; the conversion is bounded too ----------

const logoRoute = () => load('routes/logo.mts').default;
for (const [label, write] of [['headers, then nothing', () => {}], ['headers and a few bytes, then nothing', (res) => res.write(PNG_BYTES)]]) {
    test(`S6: ${label} - the request answers by the deadline and the upstream connection is closed`, async () => {
        const timeouts = logoRoute().timeouts || {}; // (absent before 0249: the old code then simply never answers)
        const saved = { ...timeouts };
        timeouts.fetchMs = 500;
        let upstreamClosed = false;
        const stall = http.createServer((req, res) => {
            res.writeHead(200, { 'content-type': 'image/png' });
            res.flushHeaders();
            write(res);
            res.on('close', () => { upstreamClosed = true; });
        });
        stall.listen(0, '127.0.0.1');
        await once(stall, 'listening');
        try {
            const p = registerLogo(`http://127.0.0.1:${stall.address().port}/stalls-${label.length}.png`);
            const started = Date.now();
            const res = await fetch(`${base}${p}`);
            assert.equal(res.status, 502);
            assert.ok(Date.now() - started < 3000, `bounded (${Date.now() - started} ms)`);
            await until(() => upstreamClosed, 'the upstream connection to close: nothing is left reading the body');
        } finally {
            Object.assign(timeouts, saved);
            stall.closeAllConnections?.(); stall.close();
        }
    });
}

test('#587: with no file handles left the original logo is kept and the server goes on', async () => {
    const { storableLogo } = logoRoute();
    const uncaught = [], onUncaught = (err) => { uncaught.push(err.message); };
    process.on('uncaughtException', onUncaught);
    noHandles = true;
    try {
        const unknown = Buffer.from('not a size anyone can read');
        assert.equal((await storableLogo('ffmpeg', unknown, 'image/png')).buffer, unknown);
        await new Promise(r => setTimeout(r, 20));
        assert.deepEqual(uncaught, []);
    } finally { noHandles = false; process.off('uncaughtException', onUncaught); }
});

test('S6: a conversion whose ffmpeg never exits is killed at its deadline and the original is kept', async () => {
    const { storableLogo } = logoRoute();
    const timeouts = logoRoute().timeouts || {};
    const saved = { ...timeouts };
    timeouts.convertMs = 500;
    const pidFile = path.join(sandbox, 'hung-ffmpeg.pid');
    const hung = path.join(sandbox, 'hung-ffmpeg');
    // A shell script, not Node: it has to have said who it is before the deadline, and it starts in a few ms.
    fs.writeFileSync(hung, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 60\n`);
    fs.chmodSync(hung, 0o755);
    // Wider than 320 px (a PNG header saying 1000 px), so a conversion is attempted.
    const wide = Buffer.alloc(64);
    PNG_BYTES.copy(wide);
    wide.write('IHDR', 12, 'latin1');
    wide.writeUInt32BE(1000, 16);
    wide.writeUInt32BE(500, 20);
    try {
        const started = Date.now();
        const out = await storableLogo(hung, wide, 'image/png');
        assert.ok(Date.now() - started < 4000, `bounded (${Date.now() - started} ms)`);
        assert.equal(out.buffer, wide, 'the original is kept');
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.ok(pid > 0, 'it ran');
        await until(() => { try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; } }, 'the ffmpeg to be gone', 5000);
    } finally {
        Object.assign(timeouts, saved);
    }
});
