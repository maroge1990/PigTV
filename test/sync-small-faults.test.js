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
const { currentGuideVersion } = load('services/libraryRev.mts');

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
const entry = (i, name, group) => `#EXTINF:-1 tvg-id="c${i}" group-title="${group}",${name}\nhttp://p.invalid/live/u/p/${i}.ts`;

test('clients are told of the channels written before a sync failed', async () => {
    list = ['#EXTM3U', entry(1, 'A', 'G')].join('\n');
    source = await db.sources.create({ type: 'm3u', name: 'Main', url: `http://127.0.0.1:${server.address().port}/list.m3u` });
    await sync.syncSource(source.id);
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
