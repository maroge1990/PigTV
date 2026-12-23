const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// S1 (0240): what a sync that brings nothing does to the lineup. The real sync in a sandbox against a local playlist.
const sandbox = serverSandbox('sync-keeps');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;

const FULL = ['#EXTM3U',
    '#EXTINF:-1 tvg-id="bbc.uk" group-title="News",BBC News', 'http://p.invalid/live/u/p/101.ts',
    '#EXTINF:-1 tvg-id="x1" group-title="Adult",Adult 1', 'http://p.invalid/live/u/p/201.ts',
    '#EXTINF:-1 tvg-id="x2" group-title="Adult",Adult 2', 'http://p.invalid/live/u/p/202.ts',
    '#EXTINF:-1 tvg-id="fox.au" group-title="Sport",Fox Cricket', 'http://p.invalid/live/u/p/501.ts',
    '#EXTINF:-1 tvg-id="v1" group-title="VOD in live",Film 1', 'http://p.invalid/live/u/p/901.ts'
].join('\n');
let M3U = FULL;
let failing = false;
const playlist = http.createServer((req, res) => {
    if (failing) { res.statusCode = 500; return res.end('provider error'); }
    res.setHeader('content-type', 'audio/x-mpegurl'); res.end(M3U);
});
let source;
const realLog = console.log;

before(async () => {
    console.log = () => {};
    playlist.listen(0, '127.0.0.1'); await once(playlist, 'listening');
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: `http://127.0.0.1:${playlist.address().port}/get.php?username=u&password=p` });
});
after(async () => {
    console.log = realLog;
    playlist.closeAllConnections(); await new Promise(r => playlist.close(r));
    try { sqlite.getDb().close(); } catch { /* closed */ }
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* gone */ }
    removeSandbox(sandbox);
});

const rows = () => sqlite.getDb().prepare(`SELECT item_id, name, category_id FROM playlist_items WHERE source_id = ? AND type = 'live' ORDER BY sort_order`).all(source.id);

// D-91: the pilot's list of groups never to import went with its Settings page. A list an older server stored counts for nothing:
// those channels come back at the next sync, hidden or shown as they were.
test('a stored list of groups never to import no longer leaves anything out', async () => {
    sqlite.getDb().prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run('importExclusions', JSON.stringify({ [source.id]: ['Adult'] }));
    await sync.syncM3u(source);
    assert.deepEqual(rows().map(r => r.name), ['BBC News', 'Adult 1', 'Adult 2', 'Fox Cricket', 'Film 1']);
    assert.equal('importExclusions' in await db.settings.get(), false);
});

test('S1: a playlist with no channels, or a failed download, keeps the lineup', async () => {
    await sync.syncM3u(source);
    assert.equal(rows().length, 5);
    M3U = '#EXTM3U\n';
    try { await sync.syncM3u(source); } catch { /* an empty playlist may be refused */ }
    assert.equal(rows().length, 5, 'empty answer: kept');
    M3U = FULL;
    failing = true;
    try { await sync.syncM3u(source); } catch { /* the failure is the provider's */ }
    failing = false;
    assert.equal(rows().length, 5, 'failed answer: kept');
});

test('S1 (Xtream): an empty answer keeps the lineup', async () => {
    const real = sync._xtream; // #237-style seam: the provider's API
    let live = [{ stream_id: 11, name: 'One', category_id: '1' }, { stream_id: 12, name: 'Two', category_id: '2' }];
    sync._xtream = () => ({
        getLiveCategories: async () => [{ category_id: '1', category_name: 'A' }, { category_id: '2', category_name: 'B' }],
        getLiveStreams: async () => live, getXmltvUrl: () => null
    });
    try {
        const x = await db.sources.create({ type: 'xtream', name: 'Trex', url: 'http://x.invalid', username: 'u', password: 'p' });
        const xrows = () => sqlite.getDb().prepare(`SELECT item_id FROM playlist_items WHERE source_id = ? AND type = 'live' ORDER BY item_id`).all(x.id).map(r => r.item_id);
        await sync.syncXtream(x);
        assert.deepEqual(xrows(), ['11', '12']);
        live = [];
        await sync.syncXtream(x);
        assert.deepEqual(xrows(), ['11', '12'], 'an empty answer keeps the lineup');
    } finally {
        sync._xtream = real;
    }
});
