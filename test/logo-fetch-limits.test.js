const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const { until, closedGate } = require('./helpers/wait');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #361 (0891): a guide page names hundreds of cold logos at once. Requests for one logo share one upstream fetch,
// upstream fetches are capped (6 at once, the rest queued), and a logo whose fetch failed is not fetched again for
// 5 minutes. A fake upstream counts what it is asked.
const sandbox = serverSandbox('logo-limits');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite.mts');
const { registerLogo } = load('services/logoCache.mts');
const logoRoute = load('routes/logo.mts').default;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
let server, base, upstream, upstreamBase;
const hits = new Map();
let current = 0, peak = 0, arrived = 0, gone = 0;
let held = null; // a closedGate the upstream's answers wait behind, for a test that needs a slot to stay taken
const failing = new Set();

before(async () => {
    upstream = http.createServer((req, res) => {
        hits.set(req.url, (hits.get(req.url) || 0) + 1);
        current++; peak = Math.max(peak, current);
        const answer = () => {
            current--;
            if (failing.has(req.url)) { res.writeHead(500); return res.end(); }
            res.writeHead(200, { 'content-type': 'image/png' });
            res.end(PNG);
        };
        // 20 ms even when nothing is held, so that fetches which may overlap do.
        Promise.resolve(held?.opened).then(() => setTimeout(answer, 20));
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

    const app = express();
    // The logo route is reached in the same turn, so a counted request is one it has started or queued; and this listener
    // is added before the route's own, so by the time a test sees `gone` the route has seen its requester leave.
    app.use((req, res, next) => { arrived++; res.on('close', () => { if (!res.writableFinished) gone++; }); next(); });
    app.use('/api/logo', logoRoute);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => { hits.clear(); peak = 0; arrived = 0; gone = 0; held = null; logoRoute._resetFetches(); });

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    upstream?.closeAllConnections?.();
    upstream?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

const get = async (route) => { const r = await fetch(`${base}${route}`); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }; };

test('20 requests at once for one cold logo make one upstream fetch, and all get the logo', async () => {
    const route = registerLogo(`${upstreamBase}/one.png`);
    const answers = await Promise.all(Array.from({ length: 20 }, () => get(route)));
    assert.deepEqual(answers.map(a => a.status), Array(20).fill(200));
    for (const a of answers) assert.deepEqual(a.body, PNG);
    assert.equal(hits.get('/one.png'), 1, 'one upstream fetch');
});

test('50 distinct cold logos never have more than 6 upstream fetches at once, and all arrive', async () => {
    assert.equal(logoRoute.limits.concurrent, 6);
    const routes = Array.from({ length: 50 }, (_, i) => registerLogo(`${upstreamBase}/many/${i}.png`));
    held = closedGate();
    const asked = Promise.all(routes.map(get));
    await until(() => arrived === 50 && current >= 6, 'all 50 asked for and the slots taken');
    held.open();
    const answers = await asked;
    assert.deepEqual(answers.map(a => a.status), Array(50).fill(200));
    assert.equal(hits.size, 50);
    assert.equal(peak, 6, 'every slot is used, and never one more');
});

test('a logo that failed is not fetched again inside the window, and is after it', async (t) => {
    assert.equal(logoRoute.limits.failMs, 5 * 60 * 1000);
    const failedAt = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: failedAt }); // the clock only: timers run as usual
    try {
        failing.add('/broken.png');
        const route = registerLogo(`${upstreamBase}/broken.png`);
        assert.equal((await get(route)).status, 502);
        assert.equal(hits.get('/broken.png'), 1);
        const again = await Promise.all([get(route), get(route), get(`${route}?size=full`)]);
        assert.deepEqual(again.map(a => a.status), [502, 502, 502]);
        assert.equal(hits.get('/broken.png'), 1, 'not asked again inside the window');
        failing.delete('/broken.png');
        t.mock.timers.setTime(failedAt + 5 * 60 * 1000 - 1);
        assert.equal((await get(route)).status, 502);
        assert.equal(hits.get('/broken.png'), 1, 'nor in its last millisecond');
        t.mock.timers.setTime(failedAt + 5 * 60 * 1000);
        const later = await get(route);
        assert.equal(later.status, 200);
        assert.equal(hits.get('/broken.png'), 2, 'asked again after the window');
        assert.deepEqual(later.body, PNG);
    } finally {
        failing.clear();
    }
});

test('with the queue full a further cold logo is a 503 and is not remembered as failed', async () => {
    const saved = { ...logoRoute.limits };
    Object.assign(logoRoute.limits, { concurrent: 1, queue: 1 });
    try {
        const routes = [0, 1, 2].map(i => registerLogo(`${upstreamBase}/queue/${i}.png`));
        const answers = await Promise.all(routes.map(get));
        assert.deepEqual(answers.map(a => a.status).sort(), [200, 200, 503]);
        const busy = routes[answers.findIndex(a => a.status === 503)];
        assert.equal((await get(busy)).status, 200, 'tried again at once: nothing was remembered');
    } finally {
        Object.assign(logoRoute.limits, saved);
    }
});

// #361 (0894): a queued cold logo waits at most queueWaitMs for a slot (then 503, nothing remembered), and a queued
// fetch every requester has given up on is never started; de-duplication still holds for the ones left.
test('a cold logo that waits too long for a slot is a 503, not remembered, and the queue is 96 long', async () => {
    assert.equal(logoRoute.limits.queue, 96);
    assert.equal(logoRoute.limits.queueWaitMs, 8000);
    const saved = { ...logoRoute.limits };
    Object.assign(logoRoute.limits, { concurrent: 1, queueWaitMs: 100 });
    held = closedGate();
    try {
        const slow = registerLogo(`${upstreamBase}/wait/slow.png`);
        const queued = registerLogo(`${upstreamBase}/wait/queued.png`);
        const holding = get(slow);
        await until(() => current === 1, 'the only slot to be taken');
        const waited = await get(queued);
        assert.equal(waited.status, 503);
        assert.equal(current, 1, 'answered when the wait ran out, with the slot still taken');
        assert.equal(hits.get('/wait/queued.png') || 0, 0, 'never fetched');
        held.open();
        assert.equal((await holding).status, 200);
        assert.equal((await get(queued)).status, 200, 'not remembered as failed');
    } finally {
        held.open();
        Object.assign(logoRoute.limits, saved);
    }
});

test('a queued fetch whose requesters all went away is dropped; one requester left still shares one fetch', async () => {
    const saved = { ...logoRoute.limits };
    Object.assign(logoRoute.limits, { concurrent: 1 });
    held = closedGate();
    const abortable = (route) => {
        const c = new AbortController();
        const p = fetch(`${base}${route}`, { signal: c.signal }).then(r => r.status, () => 'aborted');
        return { c, p };
    };
    try {
        const first = registerLogo(`${upstreamBase}/gone/first.png`);
        const dropped = registerLogo(`${upstreamBase}/gone/dropped.png`);
        const shared = registerLogo(`${upstreamBase}/gone/shared.png`);
        const holding = get(first);
        await until(() => current === 1, 'the only slot to be taken');
        const a = abortable(dropped);
        await until(() => arrived === 2, 'the first in the queue');
        const b1 = abortable(shared);
        const b2 = get(shared);
        await until(() => arrived === 4, 'the two for the second in the queue');
        a.c.abort();
        b1.c.abort();
        assert.equal(await a.p, 'aborted');
        await until(() => gone === 2, 'the server to see both leave');
        held.open();
        assert.equal((await holding).status, 200);
        const kept = await b2;
        assert.equal(kept.status, 200);
        // It was ahead of `shared` in the queue of one slot, so it would have been fetched by now.
        assert.equal(hits.get('/gone/dropped.png') || 0, 0, 'nobody waited for it: never fetched');
        assert.equal(hits.get('/gone/shared.png'), 1, 'one fetch for the requester left');
    } finally {
        held.open();
        Object.assign(logoRoute.limits, saved);
    }
});

// #361 (0895): a queued job whose wait has run out by the time a slot frees is refused there (503, not remembered),
// before any upstream work, even when its timer has not run yet.
test('a queued fetch past its deadline when the slot frees is a 503 and never reaches the upstream', async () => {
    const saved = { ...logoRoute.limits };
    const realNow = logoRoute.clock.now;
    Object.assign(logoRoute.limits, { concurrent: 1, queueWaitMs: 8000 }); // the timer will not fire in this test
    held = closedGate();
    try {
        const holder = registerLogo(`${upstreamBase}/deadline/holder.png`);
        const late = registerLogo(`${upstreamBase}/deadline/late.png`);
        const holding = get(holder);
        await until(() => current === 1, 'the only slot to be taken');
        const waiting = get(late);
        await until(() => arrived === 2, 'the second to be queued');
        logoRoute.clock.now = () => realNow() + 60000; // its deadline is behind it when the slot frees
        held.open();
        assert.equal((await holding).status, 200);
        assert.equal((await waiting).status, 503);
        assert.equal(hits.get('/deadline/late.png') || 0, 0, 'never fetched');
        logoRoute.clock.now = realNow;
        assert.equal((await get(late)).status, 200, 'not remembered as failed');
    } finally {
        held.open();
        logoRoute.clock.now = realNow;
        Object.assign(logoRoute.limits, saved);
    }
});
