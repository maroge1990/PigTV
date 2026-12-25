const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #633: what is asked for while a provider is syncing is done after it, where that sync does not do it already. It did nothing.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('sync-asked-again');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), { getDb } = load('db/sqlite.mts'), sync = load('services/syncService.mts').default;
const accounts = load('services/providerAccounts.mts');

let server, address, source, asked, gate, size, header = '';
const list = () => ['#EXTM3U', header, ...Array.from({ length: size }, (_, i) => `#EXTINF:-1 tvg-id="c${i}" group-title="G",Channel ${i}\nhttp://p.invalid/live/${100 + i}.ts`)].join('\n');
before(async () => {
    server = http.createServer(async (req, res) => {
        asked.push(req.url);
        if (gate) await gate.open;
        if (req.url.startsWith('/bad')) return res.writeHead(...(req.url.includes('text') ? [200] : [500, 'no s3cret/1 someone'])).end('no s3cret/1 someone, s3cr');
        if (req.url.startsWith('/none')) return res.end('#EXTM3U\n');
        res.end(req.url.startsWith('/a.m3u') ? list() : list().replace(header, ''));
    }).listen(0, '127.0.0.1');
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
    asked = []; gate = null; size = 100;
    source = await db.sources.create({ type: 'm3u', name: 'Main', url: `${address}/a.m3u` });
    await sync.syncSource(source.id);
    asked = [];
});
/** A sync held at its download; `end()` lets it go on. */
async function underWay(options) {
    let open;
    gate = { open: new Promise(resolve => { open = resolve; }) };
    const run = sync.syncSource(source.id, options);
    while (!asked.length) await new Promise(resolve => setTimeout(resolve, 5));
    return { run, end: () => { gate = null; open(); } };
}
const channels = () => getDb().prepare("SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ? AND type = 'live'").get(source.id).n;

test('an address changed during a sync is read after it, once however often it is asked for', async () => {
    const first = await underWay();
    await db.sources.update(source.id, { url: `${address}/b.m3u` });
    const more = [sync.syncSource(source.id), sync.syncSource(source.id)];
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual(asked, ['/a.m3u'], 'not beside it');
    first.end();
    await Promise.all([first.run, ...more]);
    assert.deepEqual(asked, ['/a.m3u', '/b.m3u']);
    assert.equal(sync.isSyncing(source.id), false);
});

for (const role of ['primary', 'backup']) test(`the login the old playlist names is not kept once the address is another (${role})`, async () => {
    header = `#EXT-X-CREDENTIALS:[{"dns":"http://127.0.0.1:1","username":"old","password":"p"}]`;
    try {
        await db.sources.update(source.id, { role });
        await sync.syncSource(source.id);
        const saved = () => getDb().prepare('SELECT m3u_login FROM provider_accounts WHERE source_id = ?').get(source.id).m3u_login;
        assert.match(saved(), /old/);
        asked = [];
        const first = await underWay();
        await db.sources.update(source.id, { url: `${address}/b.m3u` });
        accounts.loginChanged(source.id); // as the route does
        const again = sync.syncSource(source.id);
        first.end();
        await Promise.all([first.run, again]);
        assert.equal(saved(), null);
    } finally { header = ''; }
});

for (const role of ['primary', 'backup']) test(`a new address that lists nothing leaves the login with the channels it came with (${role})`, async () => {
    header = `#EXT-X-CREDENTIALS:[{"dns":"http://127.0.0.1:1","username":"old","password":"p"}]`;
    try {
        await db.sources.update(source.id, { role });
        await sync.syncSource(source.id);
        const { username } = accounts.deriveLogin(source);
        await db.sources.update(source.id, { url: `${address}/none.m3u` });
        accounts.loginChanged(source.id);
        await sync.syncSource(source.id).catch(() => {});
        assert.equal(accounts.deriveLogin(await db.sources.getById(source.id))?.username, username);
    } finally { header = ''; }
});

test('what a provider answers about a login not saved yet is told without it', async () => {
    const { addUnlistedChannels } = load('services/channelWrite.mts');
    for (const [kind, said] of [['bad', /^Xtream API error: 500$/], ['badtext', /not a channel list/]]) {
        const { failed } = await addUnlistedChannels(source, [], `#EXT-X-CREDENTIALS:[{"dns":"${address}/${kind}","username":"someone","password":"s3cret/1"}]`);
        assert.match(failed, said);
        assert.doesNotMatch(failed, /someone|s3cr/);
    }
});

test('accepting a smaller list during a sync applies it', async () => {
    size = 20;
    const first = await underWay();
    const accepted = sync.syncSource(source.id, { acceptSmaller: true }), plain = sync.syncSource(source.id);
    first.end();
    await first.run;
    assert.equal(channels(), 100, 'held');
    await Promise.all([accepted, plain]);
    assert.equal(channels(), 20);
    assert.equal(asked.length, 2);
});

test('"Sync now" during a scheduled sync, which skips a list that has not changed, reads it in full', async () => {
    const first = await underWay({ ifChanged: true });
    const now = sync.syncSource(source.id);
    getDb().prepare("UPDATE playlist_items SET name = 'Old' WHERE source_id = ?").run(source.id);
    first.end();
    await Promise.all([first.run, now]);
    assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ? AND name = 'Old'").get(source.id).n, 0);
});

test('one that asks for nothing more does not download again', async () => {
    for (const [options, second] of [[{}, {}], [{}, { ifChanged: true }], [{ acceptSmaller: true }, { acceptSmaller: true }]]) {
        asked = [];
        const first = await underWay(options);
        await db.sources.update(source.id, { name: 'Renamed', priority: 3 });
        await sync.syncSource(source.id, second);
        first.end();
        await first.run;
        assert.equal(asked.length, 1, JSON.stringify([options, second]));
    }
});
