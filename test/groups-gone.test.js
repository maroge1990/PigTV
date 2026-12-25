const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #679: a sync notes the groups on screen that the provider's list no longer has. The real sync, against a playlist served here.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('groups-gone');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), { getDb } = load('db/sqlite.mts'), sync = load('services/syncService.mts').default;
const goneGroups = load('services/goneGroups.mts');

let server, address, source, groups;
/** `groups`: { name: [first channel, how many] }. */
const list = () => ['#EXTM3U', ...Object.entries(groups).flatMap(([name, [from, n]]) => Array.from({ length: n }, (_, i) =>
    `#EXTINF:-1 group-title="${name}",Channel ${from + i}\nhttp://p.invalid/live/u/p/${from + i}.ts`))].join('\n');
const read = async next => { groups = next; await sync.syncSource(source.id); };
const gone = () => goneGroups.lately(getDb(), source.id).map(g => [g.name, g.channels]);

before(async () => {
    server = http.createServer((req, res) => (groups ? res.end(list()) : res.writeHead(500).end())).listen(0, '127.0.0.1');
    await once(server, 'listening');
    address = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    try { getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
beforeEach(async () => {
    if (source) await db.sources.delete(source.id);
    source = await db.sources.create({ type: 'm3u', name: 'Main', url: `${address}/list.m3u` });
    await read({ News: [100, 30], Sport: [200, 10], Films: [300, 5] });
    assert.deepEqual(gone(), []);
});

test('a shown group that goes is noted once, while the other channels are updated, and no more once it is back', async () => {
    await read({ News: [101, 30], Films: [300, 5] });
    assert.deepEqual(gone(), [['Sport', 10]]);
    assert.ok(getDb().prepare("SELECT 1 FROM playlist_items WHERE name = 'Channel 130'").get());
    await read({ News: [102, 30], Films: [300, 5] });
    assert.deepEqual(gone(), [['Sport', 10]]);
    await read({ News: [102, 30], Sport: [200, 10], Films: [300, 5] });
    assert.deepEqual(gone(), []);
});

test('a group renamed, or put with another that is shown, is not gone', async () => {
    await read({ News: [100, 30], 'Sport HD': [200, 10], Films: [300, 5] });
    await read({ News: [100, 30], 'Sport HD': [200, 10] , Movies: [300, 5] });
    assert.deepEqual(gone(), []);
});

test('a group that was hidden is not missed; one whose channels are now in a hidden group is', async () => {
    const hide = name => { for (const t of ['categories', 'playlist_items']) getDb().prepare(`UPDATE ${t} SET is_hidden = 1 WHERE source_id = ? AND category_id = ?`).run(source.id, name); load('services/hiddenChannels.mts').capture(getDb(), source.id); };
    hide('Films');
    await read({ News: [100, 30], Sport: [200, 10] });
    assert.deepEqual(gone(), []);
    await read({ News: [100, 30], Films: [200, 10] });
    assert.deepEqual(gone(), [['Sport', 10]]);
});

test('an update that fails, is held or lists nothing takes no group away', async () => {
    await read(null);
    await read({});
    assert.deepEqual(gone(), []);
});
