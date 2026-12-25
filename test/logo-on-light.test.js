// #673: a team logo is registered as ESPN's dark-background version, whose white parts vanish on a light page (the Broncos'
// head, the 76ers' 6). `?on=light` answers the light-background version of the same logo.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('logo-on-light');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite.mts');
const logoCache = load('services/logoCache.mts');
const route = load('routes/logo.mts');

const ESPN = 'https://a.espncdn.com/i/teamlogos';
const png = words => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(words)]);
const realFetch = globalThis.fetch;
let asked = [], missing = new Set(), server, base;
// ESPN's side: each address answers a picture that says which address it is.
globalThis.fetch = async (url, options) => {
    if (!String(url).startsWith('https://')) return realFetch(url, options);
    asked.push(String(url));
    if (missing.has(String(url))) return new Response('no', { status: 404 });
    return new Response(png(String(url)), { status: 200, headers: { 'content-type': 'image/png' } });
};
const get = async p => {
    const res = await realFetch(base + p);
    return { status: res.status, etag: res.headers.get('etag'), drawn: Buffer.from(await res.arrayBuffer()).subarray(8).toString() };
};

before(async () => {
    const app = express();
    app.use('/api/logo', route.default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { asked = []; missing = new Set(); route._resetFetches(); });
after(() => {
    globalThis.fetch = realFetch;
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

test('?on=light answers the light-background version, and the plain path the logo as before', async () => {
    const p = logoCache.registerLogo(`${ESPN}/nfl/500-dark/den.png`);
    const light = await get(`${p}?on=light`), plain = await get(p);
    assert.deepEqual([light.status, light.drawn], [200, `${ESPN}/nfl/500/den.png`]);
    assert.deepEqual([plain.status, plain.drawn], [200, `${ESPN}/nfl/500-dark/den.png`]);
    assert.notEqual(light.etag, plain.etag);
    asked = [];
    assert.equal((await get(`${p}?on=light`)).drawn, light.drawn);
    assert.deepEqual(asked, [], 'kept on disk after the first');
});

test('?on=light goes with a size, in a scoreboard folder too', async () => {
    const p = logoCache.registerLogo(`${ESPN}/nba/500-dark/scoreboard/phi.png`);
    assert.equal((await get(`${p}?size=full&on=light`)).drawn, `${ESPN}/nba/500/scoreboard/phi.png`);
    assert.equal((await get(`${p}?size=full`)).drawn, `${ESPN}/nba/500-dark/scoreboard/phi.png`);
});

test('a logo with one version is the same on a light page', async () => {
    const url = 'https://example.com/i/teamlogos/nfl/500-dark/channel.png';
    const p = logoCache.registerLogo(url);
    assert.equal((await get(`${p}?on=light`)).drawn, url);
    assert.deepEqual(asked, [url]);
});

test('a light version ESPN does not have is an error, never the dark one a client would keep; the plain path still answers', async () => {
    const p = logoCache.registerLogo(`${ESPN}/afl/500-dark/none.png`);
    missing.add(`${ESPN}/afl/500/none.png`);
    assert.equal((await get(`${p}?on=light`)).status, 502);
    assert.equal((await get(p)).status, 200);
});

test('a logo whose address was forgotten is an error on a light page: it may be the dark one', async () => {
    const p = logoCache.registerLogo(`${ESPN}/nfl/500-dark/phi.png`);
    assert.equal((await get(p)).status, 200);
    sqlite.getDb().prepare("UPDATE logo_cache SET url = '' WHERE key = ?").run(p.split('/').pop());
    assert.equal((await get(`${p}?on=light`)).status, 502);
    assert.equal((await get(p)).status, 200, 'the plain path is still served from its file');
});

test('any other page is refused, and an unregistered key stays a 404 that asks nobody', async () => {
    const p = logoCache.registerLogo(`${ESPN}/nfl/500-dark/buf.png`);
    for (const q of ['?on=dark', '?on=', '?on=light&on=light']) assert.equal((await get(p + q)).status, 400, q);
    const twin = logoCache.keyForUrl(`${ESPN}/nfl/500-dark/never.png`);
    assert.equal((await get(`/api/logo/${twin}?on=light`)).status, 404);
    assert.deepEqual(asked, []);
});

test('lightLogoUrl: only ESPN\'s dark team logos, and never out of the logo folder', () => {
    const of = logoCache.lightLogoUrl;
    assert.equal(of(`${ESPN}/soccer/500-dark/318.png`), `${ESPN}/soccer/500/318.png`);
    for (const url of ['', `${ESPN}/soccer/500/318.png`, `${ESPN}/nfl/500-dark/../../x.png`, `${ESPN}/nfl/500-dark/den.png?x=1`,
        'http://a.espncdn.com/i/teamlogos/nfl/500-dark/den.png', 'https://a.espncdn.com.example.com/i/teamlogos/nfl/500-dark/den.png']) {
        assert.equal(of(url), null, url);
    }
});
