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
const hidden = load('services/hiddenChannels.mts');
const checks = load('services/syncChecks.mts');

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

// D-92: the pilot's list of groups never to import went with its Settings page. A list an older server stored makes those groups
// hidden ones at the next sync, so none of them comes up on screen; the same after an older backup is restored.
const put = (key, value) => sqlite.getDb().prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
const never = () => JSON.parse(sqlite.getDb().prepare(`SELECT value FROM app_settings WHERE key = 'importExclusions'`).get().value);
const shown = (id = source.id) => sqlite.getDb().prepare(`SELECT p.name FROM playlist_items p JOIN categories c ON c.source_id = p.source_id AND c.type = p.type
    AND c.category_id = p.category_id WHERE p.source_id = ? AND p.type = 'live' AND p.is_hidden = 0 AND c.is_hidden = 0 ORDER BY p.sort_order`).all(id).map(r => r.name);
const group = (id) => sqlite.getDb().prepare(`SELECT is_hidden FROM categories WHERE source_id = ? AND type = 'live' AND category_id = ?`).get(source.id, id).is_hidden;
/** The database as the older server left it: the group is known, its channels are not there. */
const leftOut = (id) => {
    const d = sqlite.getDb();
    d.prepare(`DELETE FROM playlist_items WHERE source_id = ? AND category_id = ?`).run(source.id, id);
    d.prepare(`UPDATE categories SET is_hidden = 0 WHERE source_id = ? AND category_id = ?`).run(source.id, id);
    d.prepare(`DELETE FROM hidden_channels WHERE source_id = ? AND category_id = ?`).run(source.id, id);
    d.prepare(`DELETE FROM meta WHERE key LIKE 'feed:%'`).run(); // its address was stored with the list: the next sync is a full one
    put('importExclusions', { [source.id]: [id] });
};

test('a group never to import is a hidden group from the first sync on, listed or not', async () => {
    await sync.syncM3u(source);
    const all = ['BBC News', 'Adult 1', 'Adult 2', 'Fox Cricket', 'Film 1'];
    assert.deepEqual(shown(), all);
    for (const start of ['the upgrade', 'an older backup restored']) {
        leftOut('Adult');
        await sync.syncM3u(source);
        assert.deepEqual(rows().map(r => r.name), all, `${start}: imported again`);
        assert.deepEqual(shown(), ['BBC News', 'Fox Cricket', 'Film 1'], `${start}: and hidden`);
        assert.equal(group('Adult'), 1);
        assert.deepEqual(never(), {}, 'done once: an older server put back finds the group hidden, not left out');
    }
    assert.equal('importExclusions' in await db.settings.get(), false);
    // Shown by hand afterwards, it stays shown.
    const d = sqlite.getDb();
    d.prepare(`UPDATE categories SET is_hidden = 0 WHERE source_id = ? AND category_id = 'Adult'`).run(source.id);
    d.prepare(`UPDATE playlist_items SET is_hidden = 0 WHERE source_id = ? AND category_id = 'Adult'`).run(source.id);
    hidden.capture(d, source.id);
    M3U = `${FULL}\n`;
    await sync.syncM3u(source);
    M3U = FULL;
    assert.deepEqual(shown(), all);
});

test('one the provider does not list now is hidden when it comes back, and is not news to review', async () => {
    put('importExclusions', { [source.id]: ['Late'], 999: ['Other'] });
    M3U = `${FULL}\n#`;
    await sync.syncM3u(source);
    assert.deepEqual(never(), { [source.id]: ['Late'], 999: ['Other'] });
    M3U = `${FULL}\n#EXTINF:-1 group-title="Late",Late 1\nhttp://p.invalid/live/u/p/950.ts`;
    await sync.syncM3u(source);
    M3U = FULL;
    assert.equal(shown().includes('Late 1'), false);
    assert.equal(group('Late'), 1);
    assert.deepEqual(hidden.newGroups(sqlite.getDb(), source.id), []);
    assert.deepEqual(never(), { 999: ['Other'] });
});

test('one the older server went on importing, for a favourite in it, stays on screen', async () => {
    await sync.syncM3u(source);
    const d = sqlite.getDb();
    const fox = d.prepare(`SELECT item_id, stable_id FROM playlist_items WHERE source_id = ? AND name = 'Fox Cricket'`).get(source.id);
    d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (1, ?, ?, 'channel', ?)`).run(source.id, fox.item_id, fox.stable_id);
    put('importExclusions', { [source.id]: ['Sport'] });
    M3U = `${FULL}\n# again`;
    await sync.syncM3u(source);
    M3U = FULL;
    assert.ok(shown().includes('Fox Cricket'));
    d.prepare('DELETE FROM favorites').run();
});

// The list of one sync can be a part: a channel hidden by hand and missing from it keeps its record.
test('hiding a left-out or a new group keeps what was hidden by hand and is not in this list', async () => {
    const d = sqlite.getDb();
    const byHand = (on) => {
        d.prepare(`UPDATE playlist_items SET is_hidden = ? WHERE source_id = ? AND name = 'Fox Cricket'`).run(on, source.id);
        hidden.capture(d, source.id);
    };
    const without = FULL.split('\n').filter((l, i, all) => !/Fox Cricket/.test(l) && !/Fox Cricket/.test(all[i - 1] || '')).join('\n');
    for (const [why, prepare, list] of [['a left-out group', () => leftOut('Adult'), without],
        ['a new group', () => {}, `${without}\n#EXTINF:-1 group-title="Brand new",New 1\nhttp://p.invalid/live/u/p/960.ts`]]) {
        M3U = `${FULL}\n# ${why}`;
        await sync.syncM3u(source);
        byHand(1);
        prepare();
        M3U = list;
        await sync.syncM3u(source);
        M3U = `${FULL}\n# ${why}, back`;
        await sync.syncM3u(source);
        assert.equal(rows().some(r => r.name === 'Fox Cricket'), true);
        assert.equal(shown().includes('Fox Cricket'), false, why);
        byHand(0);
    }
    // only part of a list written: the group is hidden, and waits on the stored list for a whole one
    leftOut('Adult');
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id) VALUES ('part', ?, 'part', 'live', 'Adult 1', 'Adult')`).run(source.id);
    hidden.after(d, source.id, hidden.before(d, source.id), false);
    assert.equal(shown().includes('Adult 1'), false);
    assert.deepEqual(never()[source.id], ['Adult']);
    M3U = `${FULL}\n# whole`;
    await sync.syncM3u(source);
    M3U = FULL;
    assert.equal(shown().includes('Adult 1'), false);
    assert.equal(never()[source.id], undefined);
});

test('a left-out group with the channel of a coming recording stays shown; a favourite without a stable id counts by its item', async () => {
    const d = sqlite.getDb();
    const [plain] = d.prepare(`SELECT item_id FROM playlist_items WHERE source_id = ? AND name = 'Fox Cricket'`).all(source.id);
    d.exec('CREATE TABLE IF NOT EXISTS scheduled_recordings (id INTEGER PRIMARY KEY, source_id INTEGER, channel_item_id TEXT, channel_stable_id TEXT, status TEXT)');
    put('importExclusions', { [source.id]: ['Sport'] });
    const left = () => [...hidden.before(d, source.id).neverImported];
    assert.deepEqual(left(), ['Sport']);
    const book = (status) => d.prepare(`INSERT INTO scheduled_recordings (id, source_id, channel_item_id, status) VALUES (991, ?, ?, ?)`).run(source.id, plain.item_id, status);
    book('scheduled'); assert.deepEqual(left(), []);
    d.exec('DELETE FROM scheduled_recordings WHERE id = 991');
    book('completed'); assert.deepEqual(left(), ['Sport'], 'one that is over does not');
    d.exec('DELETE FROM scheduled_recordings WHERE id = 991');
    d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type) VALUES (1, ?, ?, 'channel')`).run(source.id, plain.item_id);
    assert.deepEqual(left(), []);
    d.prepare('DELETE FROM favorites').run();
    put('importExclusions', {});
});

// The older server kept 20 of a list of 100: what it left out counts, or a bad answer of 10 would replace the list.
test('a short answer is held against the whole list the older server read, not against what it kept', () => {
    const d = sqlite.getDb(), id = 4242;
    const add = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id) VALUES (?, ?, ?, 'live', ?, 'Kept')`);
    for (let i = 0; i < 20; i++) add.run(`${id}:${i}`, id, String(i), `Kept ${i}`);
    d.exec(`CREATE TABLE IF NOT EXISTS import_exclusion_stats (source_id INTEGER NOT NULL, category_id TEXT NOT NULL, skipped INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (source_id, category_id))`);
    d.prepare('INSERT INTO import_exclusion_stats VALUES (?, ?, 80, 1)').run(id, 'Left out');
    try {
        assert.throws(() => checks.checkPlaylistSize(d, id, 10), (e) => e.held === true && /10 of the usual 100/.test(e.message));
        checks.checkPlaylistSize(d, id, 100);
    } finally {
        d.prepare('DELETE FROM playlist_items WHERE source_id = ?').run(id);
        d.exec('DROP TABLE import_exclusion_stats');
    }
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
        assert.equal(sqlite.getDb().prepare('SELECT value FROM meta WHERE key = ?').get(`playlist_lines:${x.id}`)?.value, '2', 'its size is kept, for the next answer to be held against');
        live = [];
        await sync.syncXtream(x);
        assert.deepEqual(xrows(), ['11', '12'], 'an empty answer keeps the lineup');
    } finally {
        sync._xtream = real;
    }
});
