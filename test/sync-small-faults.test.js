const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #636: small faults of a playlist sync.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('sync-small-faults');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), { getDb } = load('db/sqlite.mts'), sync = load('services/syncService.mts').default;
const m3u = load('services/m3uParser.mts'), { currentGuideVersion } = load('services/libraryRev.mts');

let server, source, list;
before(async () => {
    server = http.createServer((_req, res) => res.end(list)).listen(0, '127.0.0.1');
    await once(server, 'listening');
});
after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    try { getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
const entry = (i, name, group) => `#EXTINF:-1 tvg-id="c${i}"${group === undefined ? '' : ` group-title="${group}"`},${name}\nhttp://p.invalid/live/u/p/${i}.ts`;

test('a channel without a group is in none, not in the one before it; an #EXTGRP line still holds until the next', async () => {
    list = ['#EXTM3U', entry(1, 'A', 'Adults'), entry(2, 'B', ''), entry(3, 'C'), '#EXTGRP:News', entry(4, 'D', ''), entry(5, 'E', 'Sport'), entry(6, 'F')].join('\n');
    const want = ['Adults', 'Uncategorized', 'Uncategorized', 'News', 'Sport', 'News'];
    assert.deepEqual((await m3u.parse(list)).channels.map(c => c.groupTitle), want);
    source = await db.sources.create({ type: 'm3u', name: 'Main', url: `http://127.0.0.1:${server.address().port}/list.m3u` });
    await sync.syncSource(source.id);
    const rows = getDb().prepare(`SELECT p.category_id, c.name FROM playlist_items p LEFT JOIN categories c ON c.source_id = p.source_id AND c.category_id = p.category_id AND c.type = 'live'
        WHERE p.source_id = ? AND p.type = 'live' ORDER BY p.sort_order`).all(source.id);
    assert.deepEqual(rows, want.map(name => ({ category_id: name, name })));
});

test('clients are told of the channels written before a sync failed', async () => {
    list = ['#EXTM3U', ...Array.from({ length: 700 }, (_, i) => entry(100 + i, i === 650 ? 'Boom' : `New ${i}`, 'G'))].join('\n');
    getDb().exec("CREATE TEMP TRIGGER boom BEFORE INSERT ON playlist_items WHEN NEW.name = 'Boom' BEGIN SELECT RAISE(ABORT, 'test'); END");
    const version = currentGuideVersion();
    try { await sync.syncSource(source.id); } finally { getDb().exec('DROP TRIGGER boom'); }
    assert.equal(getDb().prepare("SELECT status FROM sync_status WHERE source_id = ? AND type = 'all'").get(source.id).status, 'error');
    assert.ok(getDb().prepare("SELECT 1 FROM playlist_items WHERE name = 'New 1'").get(), 'some were written');
    assert.notEqual(currentGuideVersion(), version);

    // one that failed before it wrote anything changed nothing
    const after = currentGuideVersion(), fetchFeed = sync._fetchFeed;
    sync._fetchFeed = async () => { throw new Error('test'); };
    try { await sync.syncSource(source.id); } finally { sync._fetchFeed = fetchFeed; }
    assert.equal(currentGuideVersion(), after);
});

test('a download folder a crash left behind goes with the next download, one of another server under way does not', async () => {
    const folder = hours => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-feed-'));
        fs.writeFileSync(path.join(dir, 'guide'), 'x');
        const at = Date.now() / 1000 - hours * 3600;
        fs.utimesSync(dir, at, at);
        return dir;
    };
    const old = folder(7), recent = folder(1);
    try {
        await sync.syncSource(source.id);
        assert.deepEqual([fs.existsSync(old), fs.existsSync(recent)], [false, true]);
    } finally { for (const dir of [old, recent]) fs.rmSync(dir, { recursive: true, force: true }); }
});
