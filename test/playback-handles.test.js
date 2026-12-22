const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

// 0119 (roadmap S2.1 / P1-4, contract C-D): a `direct` resolve used to answer
// `/api/proxy/stream?url=<the provider's URL, credentials and all>`. It now
// answers `?h=<32 hex>`, an in-memory handle the proxy maps back to the URL.
// On the old code the resolve JSON carries the provider URL and the proxy
// answers `?h=` with 400 "URL required".
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-handles-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const load = p => require(path.join(sandbox, 'server', p));
const strategy = load('services/playbackStrategy.mts');
const recordingEngine = load('services/recordingEngine.mts');
const db = load('db');
replaceExport(recordingEngine, 'listActive', () => []);
load('services/streamCoordinator.mts').setRecordingsSource(() => []); // C-2: what the coordinator counts as recording

const STREAM = 'http://provider.invalid/live/user/pass/441367.m3u8';
const BODY = Buffer.alloc(32 * 1024, 9);
let upstream, upstreamBase, server, base, token, source;

before(async () => {
    upstream = http.createServer((req, res) => {
        if (req.url === '/live/index.m3u8') {
            res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
            return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg1.ts\n#EXTINF:4,\nhttp://127.0.0.1:1/other/seg2.ts\n');
        }
        if (req.url.endsWith('/404.ts')) { res.writeHead(404); return res.end('nope'); }
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        res.end(BODY);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

    // Stream auth (R01) looks the user up, so the token has to belong to a real account.
    const owner = await db.users.create({ username: 'owner', role: 'admin' });
    token = jwt.sign({ id: owner.id, username: 'owner', role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://provider.invalid/list.m3u' });
    load('db/sqlite').getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'One', 'Sport', 1, 'sOne', ?)`).run(`${source.id}:pos_1`, source.id, STREAM);
    const app = express();
    app.use(express.json());
    app.use('/api/info', load('routes/info'));
    app.use('/api/playback', load('routes/playback.mts').default);
    app.use('/api/proxy', load('routes/proxy.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    for (const s of [upstream, server]) { s?.closeAllConnections?.(); s?.close(); }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

async function primeDirectProbe(url, capabilities) {
    const { probeCache, analyzeProbeResult } = load('services/streamProbe.mts');
    const settings = await db.settings.get();
    const caps = { ...strategy.DEFAULT_CAPABILITIES, ...capabilities };
    const raw = { streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
                            { codec_type: 'audio', codec_name: 'aac', profile: 'LC', channels: 2 }],
                  format: { format_name: 'hls' } };
    const info = analyzeProbeResult(raw, url, caps);
    assert.equal(info.compatible, true, 'fixture: a source the client can play directly');
    const key = `${url}|${db.getUserAgent(settings) || ''}|${Object.keys(caps).filter(k => caps[k]).sort().join(',')}`;
    probeCache.set(key, { result: info, timestamp: Date.now() });
}

test('a direct resolve returns ?h=<32 hex> and no provider URL anywhere in the JSON', async () => {
    const capabilities = { segmentedDelivery: true };
    await primeDirectProbe(STREAM, capabilities);
    const response = await fetch(`${base}/api/playback/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sourceId: source.id, channelId: 'pos_1', capabilities })
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const decision = JSON.parse(text);
    assert.equal(decision.strategy, 'direct');
    assert.match(decision.url, /^\/api\/proxy\/stream\?h=[0-9a-f]{32}$/);
    for (const leak of ['provider.invalid', '441367', 'user/pass', 'url=', '://']) {
        assert.ok(!text.includes(leak), `the resolve JSON must not contain "${leak}": ${text}`);
    }
    // And the handle leads back to the stream.
    const h = new URL(decision.url, base).searchParams.get('h');
    assert.equal(load('services/playbackHandles.mts').resolveHandle(h), STREAM);
});

test('an unknown, malformed or expired handle is a 404', async () => {
    const handles = load('services/playbackHandles.mts');
    const expired = handles.createHandle(`${upstreamBase}/expired.ts`, Date.now() - handles.TTL_MS - 1000);
    for (const h of ['0123456789abcdef0123456789abcdef', 'not-a-handle', expired]) {
        const r = await fetch(`${base}/api/proxy/stream?h=${encodeURIComponent(h)}`);
        assert.equal(r.status, 404, `handle "${h}"`);
        assert.match((await r.json()).error, /Unknown or expired playback handle/);
    }
});

test('a known handle streams the upstream it stands for', async () => {
    const h = load('services/playbackHandles.mts').createHandle(`${upstreamBase}/live/1.ts`);
    const r = await fetch(`${base}/api/proxy/stream?h=${h}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'video/mp2t');
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), BODY);
});

test('a manifest reached through a handle hands out handles, not the upstream addresses', async () => {
    const h = load('services/playbackHandles.mts').createHandle(`${upstreamBase}/live/index.m3u8`);
    const manifest = await (await fetch(`${base}/api/proxy/stream?h=${h}&token=abc`)).text();
    assert.ok(!manifest.includes(upstreamBase) && !manifest.includes('127.0.0.1:1/'), manifest);
    const uris = manifest.split('\n').filter(l => l && !l.startsWith('#'));
    assert.equal(uris.length, 2);
    for (const u of uris) assert.match(u, /\/api\/proxy\/stream\?h=[0-9a-f]{32}&token=abc$/);
    // The first segment's handle plays.
    const seg = await fetch(uris[0]);
    assert.equal(seg.status, 200);
    assert.deepEqual(Buffer.from(await seg.arrayBuffer()), BODY);
});

test('?url= is refused with a 400, whatever it names (R01: the proxy takes handles only)', async () => {
    for (const q of [`url=${encodeURIComponent(`${upstreamBase}/live/2.ts`)}`, 'url=http%3A%2F%2F127.0.0.1%3A1%2Fapi%2Fversion',
        `url=${encodeURIComponent(`${upstreamBase}/live/2.ts`)}&h=${'0'.repeat(32)}`]) {
        const r = await fetch(`${base}/api/proxy/stream?${q}`);
        assert.equal(r.status, 400, q);
    }
    assert.equal((await fetch(`${base}/api/proxy/stream`)).status, 400, 'no handle at all');
    assert.equal((await fetch(`${base}/api/proxy/stream?h=`)).status, 400, 'an empty handle');
});

test('the registry: 32 hex, one handle per live URL, 12 h expiry, bounded size', () => {
    const handles = load('services/playbackHandles.mts');
    handles.clearHandles();
    const a = handles.createHandle('http://x.invalid/a.ts');
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.equal(handles.createHandle('http://x.invalid/a.ts'), a, 'the same URL reuses its handle');
    assert.notEqual(handles.createHandle('http://x.invalid/b.ts'), a);
    assert.equal(handles.TTL_MS, 12 * 60 * 60 * 1000);
    assert.equal(handles.resolveHandle(a, Date.now() + handles.TTL_MS + 1), null, 'expired after 12 h');
    assert.equal(handles.resolveHandle(a), null, 'and gone for good');

    handles.clearHandles();
    const first = handles.createHandle('http://x.invalid/0.ts');
    for (let i = 1; i <= handles.MAX_HANDLES; i++) handles.createHandle(`http://x.invalid/${i}.ts`);
    assert.equal(handles.handleCount(), handles.MAX_HANDLES, 'never more than the bound');
    assert.equal(handles.resolveHandle(first), null, 'the least recently used went first');
});

test('a direct resolve always hands out an opaque handle', async () => {
    const capabilities = { segmentedDelivery: true };
    await primeDirectProbe(STREAM, capabilities);
    const decision = await strategy.resolve({ url: STREAM, capabilities, settings: await db.settings.get() });
    assert.match(decision.url, /^\/api\/proxy\/stream\?h=[0-9a-f]{32}$/);
});

test('the proxy\'s log lines carry no provider URL (redact(), and #315: no address at all)', async () => {
    const h = load('services/playbackHandles.mts').createHandle(`${upstreamBase}/live/secretuser/secretpass/404.ts`);
    const lines = [];
    const realError = console.error;
    console.error = (...args) => { lines.push(args.join(' ')); };
    try {
        const r = await fetch(`${base}/api/proxy/stream?h=${h}`);
        assert.equal(r.status, 404);
    } finally { console.error = realError; }
    const upstreamLine = lines.find(l => l.includes('Upstream error'));
    assert.ok(upstreamLine, lines.join('\n'));
    assert.ok(!/secretuser|secretpass/.test(upstreamLine), `credentials in the log: ${upstreamLine}`);
    assert.match(upstreamLine, /404 Not Found/);
    assert.doesNotMatch(upstreamLine, /:\/\/|127\.0\.0\.1|\/live\//, '#315: not even the redacted address');
});
