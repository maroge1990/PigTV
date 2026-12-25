const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #631: a channel's name is all that follows the playlist line's first comma outside quotes; it was cut at the last one.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('m3u-names');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), { getDb } = load('db/sqlite.mts'), sync = load('services/syncService.mts').default;
const { parseExtinf } = load('services/m3uParser.mts');
let server;
after(async () => {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    try { getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

test('a name keeps its commas', () => {
    const name = line => parseExtinf(`#EXTINF:-1 ${line}`).name;
    assert.equal(name('tvg-id="a" group-title="G",Rublev, Andrey vs Borg, Leo @ Dec 13'), 'Rublev, Andrey vs Borg, Leo @ Dec 13');
    assert.equal(name('tvg-id="a" tvg-name="News, Weather" group-title="News, Sport",US: News, Weather & Sport'), 'US: News, Weather & Sport');
    assert.equal(name('tvg-id="a" group-title="News, Sport",Plain'), 'Plain');
    assert.equal(name(', Plain '), 'Plain');
    assert.equal(name('tvg-id="a",Movie "Me, You" HD'), 'Movie "Me, You" HD');
    assert.equal(name('tvg-name="The "A, B" Show" group-title="G",The A Show'), 'The A Show', 'quotes inside a quoted value');
    // as they were read before: attributes set apart by commas, quotes or a comma inside a value, other quotes, none
    assert.equal(name('tvg-id="a",group-title="G",Real, Name'), 'Real, Name');
    assert.equal(name('tvg-id="a", group-title="G", Real Name'), 'Real Name');
    assert.equal(name('tvg-id="a" group-title="Best of "Drama, Comedy" TV",Channel One'), 'Channel One');
    assert.equal(name('tvg-id="a" tvg-name="The "A, B" Show",The A Show, Again'), 'The A Show, Again');
    assert.equal(name("tvg-id='a' group-title='Kid's News, Sport',Plain"), 'Plain');
    assert.equal(name('tvg-id=a tvg-logo=http://x/w_200,h_100/a.png,Name, Too'), 'Name, Too');
    assert.equal(name('tvg-id=a tvg-logo=http://x/w_200,h_100,c_fill/a.png,Name, Too'), 'Name, Too');
    assert.equal(name('tvg-id=1,tvg-name=A,Name, Too'), 'Name, Too');
    assert.equal(name('tvg-id="a",,Name, Too'), 'Name, Too');
    assert.equal(name("tvg-id=\"a\",Rock'n'Roll, Baby"), "Rock'n'Roll, Baby");
    assert.equal(name('tvg-name="Unclosed, group-title=G,Last'), 'Last');
    assert.equal(name('tvg-id="a" tvg-name="No comma"'), 'No comma');
    assert.deepEqual([parseExtinf('#EXTINF:0 group-title="A, B",X, Y').groupTitle, parseExtinf('#EXTINF:0 group-title="A, B",X, Y').tvgId], ['A, B', 'x,_y']);
});

test('a playlist that has not changed since it was read the old way is read once more, and its channels keep their identity', async () => {
    const list = '#EXTM3U\n#EXTINF:-1 tvg-id="n" group-title="G",US: News, Weather & Sport\nhttp://p.invalid/live/u/p/5000.ts\n';
    server = http.createServer((_req, res) => res.end(list)).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}/list.m3u`;
    const source = await db.sources.create({ type: 'm3u', name: 'Main', url });
    const row = () => getDb().prepare("SELECT item_id, stable_id, name FROM playlist_items WHERE source_id = ? AND type = 'live'").get(source.id);
    const unchanged = async () => {
        const log = console.log, said = [];
        console.log = (...args) => said.push(args.join(' '));
        try { await sync.syncSource(source.id, { ifChanged: true }); } finally { console.log = log; }
        return said.some(line => /Playlist for Main unchanged/.test(line));
    };
    await sync.syncSource(source.id);
    const whole = row();
    assert.deepEqual(whole, { item_id: 'pos_1', stable_id: 's5000', name: 'US: News, Weather & Sport' });

    // as the version before left it
    getDb().prepare("UPDATE playlist_items SET name = 'Weather & Sport'").run();
    const key = `feed:${source.id}:playlist`, scope = crypto.createHash('sha256').update(`${url}\n`).digest('hex');
    const mark = JSON.parse(getDb().prepare('SELECT value FROM meta WHERE key = ?').get(key).value);
    getDb().prepare('UPDATE meta SET value = ? WHERE key = ?').run(JSON.stringify({ ...mark, scope }), key);
    assert.equal(await unchanged(), false);
    assert.deepEqual(row(), whole);
    assert.equal(await unchanged(), true, 'once');
});
