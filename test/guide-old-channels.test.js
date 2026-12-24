// #597: each guide update added the guide's channels to those of every guide before it, and none ever went: on production 7,130
// of 23,269 had no programme. Those the new guide no longer lists go now, but for any a channel can still use.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('guide-old-channels');
process.env.PIGTV_DB_BACKUPS = '0';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
const { loadEpgFile, oldGuideChannels, dropGuideChannels } = load('services/guideWrite.mts');
const { fillMissingLogos, _reset } = load('services/epgLogoFallback.mts');
after(() => { sqlite.getDb().close(); removeSandbox(sandbox); });

const gen = () => sqlite.getDb().prepare('SELECT active_gen AS g FROM epg_state').get()?.g ?? 0;
const held = id => sqlite.getDb().prepare(`SELECT item_id FROM playlist_items WHERE source_id = ? AND type = 'epg_channel' ORDER BY item_id`).pluck().all(id);
/** A guide listing these channels (each with a logo), with a programme on those in `airing`. */
const update = (source, listed, airing = listed) => loadEpgFile(source.id, 'http://guide.invalid/x.xml', {}, gen(), async function* () {
    yield {
        channels: listed.map(id => ({ id, name: `Name ${id}`, icon: `http://guide.invalid/${id}.png` })),
        programmes: airing.map(id => ({ channelId: id, title: 'News', start: new Date(Date.now() - 6e5), stop: new Date(Date.now() + 36e5) }))
    };
});

test('#597: guide channels the new guide no longer lists go, but for those a channel can still use', async () => {
    const source = await db.sources.create({ type: 'm3u', name: 'Main', url: 'http://p.invalid/a.m3u', epgUrl: 'http://guide.invalid/x.xml' });
    const other = await db.sources.create({ type: 'epg', name: 'Another guide', url: 'http://guide.invalid/y.xml' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name) VALUES ('o:1', ?, 'elsewhere', 'epg_channel', 'Elsewhere')`).run(other.id);
    const live = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, tvg_id, data) VALUES (?, ?, ?, 'live', ?, ?, ?)`);
    live.run('l:1', source.id, 'pos_1', 'One', 'own', '{}');
    live.run('l:2', source.id, 'pos_2', 'Two', null, '{"tvgId":"stored"}');
    live.run('l:3', source.id, 'pos_3', 'name  NAMED', null, '{}');
    d.prepare(`INSERT INTO epg_mappings (source_id, channel_key, tvg_id, updated_at) VALUES (?, 'pos_1', 'chosen', 1)`).run(source.id);
    d.prepare(`INSERT INTO epg_inherited (source_id, channel_key, tvg_id, place, updated_at) VALUES (?, 'pos_2', 'inherited', 0, 1)`).run(source.id);
    const used = ['chosen', 'inherited', 'named', 'own', 'stored'];
    await update(source, ['a', 'b', 'gone', ...used]);
    assert.equal(held(source.id).length, 8);

    await update(source, ['a', 'b', 'c'], ['a', 'unlisted']);
    assert.ok(held(source.id).includes('gone'), 'left out once: it had programmes in the guide before');
    await update(source, ['a', 'b', 'c'], ['a', 'unlisted']);
    assert.deepEqual(held(source.id), ['a', 'b', 'c', ...used], 'b and c are listed, with no programme');
    assert.deepEqual(held(other.id), ['elsewhere'], 'another guide\'s are its own');
    _reset();
    const shown = [{ name: 'One', tvgId: 'own' }, { name: 'name  NAMED' }];
    fillMissingLogos(shown);
    assert.deepEqual(shown.map(c => c.logo), ['http://guide.invalid/own.png', 'http://guide.invalid/named.png'], 'no channel loses its logo');

    d.prepare(`UPDATE playlist_items SET tvg_id = 'a' WHERE item_id = 'pos_1'`).run();
    await update(source, ['a']);
    await update(source, ['a']);
    assert.deepEqual(held(source.id), ['a', 'chosen', 'inherited', 'named', 'stored'], 'one goes once no channel uses it');
});

test('#597: one chosen for a channel while the old ones are going stays', async () => {
    const source = (await db.sources.getAll()).find(s => s.name === 'Main'), d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name) VALUES ('g:late', ?, 'late', 'epg_channel', 'Late')`).run(source.id);
    const going = dropGuideChannels(oldGuideChannels(source.id, new Set(['a'])));
    d.prepare(`INSERT INTO epg_mappings (source_id, channel_key, tvg_id, updated_at) VALUES (?, 'pos_3', 'late', 1)`).run(source.id);
    await going;
    assert.ok(held(source.id).includes('late'));
});

test('#597: a guide channel without a name is saved under its id, and a failed save takes none away', async () => {
    const source = (await db.sources.getAll()).find(s => s.name === 'Main'), d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name) VALUES ('g:quiet', ?, 'quiet', 'epg_channel', 'Quiet')`).run(source.id);
    const guide = channel => loadEpgFile(source.id, 'http://guide.invalid/x.xml', {}, gen(), async function* () {
        yield { channels: [channel], programmes: [{ channelId: 'a', title: 'News', start: new Date(), stop: new Date(Date.now() + 36e5) }] };
    });
    await assert.rejects(guide({ id: 'broken', name: {} }));
    assert.ok(held(source.id).includes('quiet'));
    await guide({ id: 'nameless', name: null });
    assert.equal(d.prepare(`SELECT name FROM playlist_items WHERE item_id = 'nameless'`).pluck().get(), 'nameless');
    assert.ok(!held(source.id).includes('quiet'));
});

test('#597: a guide channel with the number of a live channel leaves that one as it is', async () => {
    const source = (await db.sources.getAll()).find(s => s.name === 'Main'), d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, stream_url, data) VALUES (?, ?, 'pos_9', 'live', 'Nine', 'http://p.invalid/9', '{"url":"kept"}')`).run(`${source.id}:pos_9`, source.id);
    const nine = () => d.prepare('SELECT type, name, stream_icon, stream_url, data FROM playlist_items WHERE id = ?').get(`${source.id}:pos_9`), before = nine();
    await update(source, ['a', 'pos_9']);
    assert.deepEqual(nine(), before);
});

test('#597: a guide that lists no channels takes none away', async () => {
    const source = (await db.sources.getAll()).find(s => s.name === 'Main'), before = held(source.id);
    await update(source, [], ['a']);
    assert.deepEqual(held(source.id), before);
});
