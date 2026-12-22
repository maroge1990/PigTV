const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');

// 1136: a play names a channel of the household's playlist (sourceId + channelId), for every account. An address in the
// body is not read: alone it is a 400, next to a channel the channel's own address is what plays. A provider on the home
// network, and one that redirects, still play.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-by-channel-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const strategy = load('services/playbackStrategy.mts');
const auth = load('auth');
const db = load('db');
const sqlite = load('db/sqlite');
load('services/recordingEngine.mts').listActive = () => [];
load('services/streamCoordinator.mts').setRecordingsSource(() => []);

const CAPS = { segmentedDelivery: true };
const SEGMENT = Buffer.alloc(4096, 7);
let upstream, upstreamBase, server, base, source, hits;
const tokens = {};

before(async () => {
    upstream = http.createServer((req, res) => {
        hits.push(req.url);
        if (req.url === '/live/1.m3u8') { res.writeHead(302, { Location: '/moved/1.m3u8' }); return res.end(); }
        if (req.url === '/moved/1.m3u8') {
            res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
            return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg1.ts\n');
        }
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        res.end(SEGMENT);
    });
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

    for (const role of ['admin', 'viewer']) tokens[role] = auth.generateToken(await db.users.create({ username: role, role }));
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: `${upstreamBase}/list.m3u` });
    sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'One', 'Sport', 1, 'sOne', ?)`).run(`${source.id}:pos_1`, source.id, `${upstreamBase}/live/1.m3u8`);

    const app = express();
    app.use(express.json());
    app.use('/api/playback', load('routes/playback.mts').default);
    app.use('/api/proxy', auth.streamAuth, load('routes/proxy.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => { hits = []; });

after(() => {
    for (const s of [upstream, server]) { s?.closeAllConnections?.(); s?.close(); }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

async function resolve(role, body) {
    const r = await fetch(`${base}/api/playback/resolve`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[role]}` },
        body: JSON.stringify({ capabilities: CAPS, ...body })
    });
    return { status: r.status, body: await r.json() };
}

/** The probe's answer for an address: H.264 + AAC in HLS, which the client plays directly. */
async function primeProbe(url) {
    const { probeCache, analyzeProbeResult } = load('services/streamProbe.mts');
    const caps = { ...strategy.DEFAULT_CAPABILITIES, ...CAPS };
    const raw = { streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
                            { codec_type: 'audio', codec_name: 'aac', profile: 'LC', channels: 2 }],
                  format: { format_name: 'hls' } };
    const key = `${url}|${db.getUserAgent(await db.settings.get()) || ''}|${Object.keys(caps).filter(k => caps[k]).sort().join(',')}`;
    probeCache.set(key, { result: analyzeProbeResult(raw, url, caps), timestamp: Date.now() });
}

test('a play that names no channel is a 400 for every account, and nothing is opened', async () => {
    const url = `${upstreamBase}/other.m3u8`;
    await primeProbe(url);
    for (const role of ['viewer', 'admin']) {
        for (const body of [{ url }, { url, sourceId: source.id }, {}]) {
            const r = await resolve(role, body);
            assert.equal(r.status, 400, `${role} ${Object.keys(body)}`);
            assert.deepEqual(r.body, { error: 'Provide sourceId and channelId' });
        }
    }
    assert.deepEqual(hits, []);
});

test('a channel plays from its own address, through a redirect, on a home-network provider', async () => {
    await primeProbe(`${upstreamBase}/live/1.m3u8`);
    await primeProbe(`${upstreamBase}/other.m3u8`);
    for (const extra of [{}, { url: `${upstreamBase}/other.m3u8` }]) {
        hits = [];
        const r = await resolve('viewer', { sourceId: source.id, channelId: 'pos_1', ...extra });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.strategy, 'direct');
        const manifest = await (await fetch(`${base}${r.body.url}&token=${tokens.viewer}`)).text();
        const segment = await fetch(manifest.split('\n').find(l => l && !l.startsWith('#')));
        assert.deepEqual(Buffer.from(await segment.arrayBuffer()), SEGMENT);
        assert.deepEqual(hits, ['/live/1.m3u8', '/moved/1.m3u8', '/moved/seg1.ts']);
    }
});
