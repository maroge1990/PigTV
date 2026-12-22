// 4.1.0: with no statistics SQLite ranks indexes by how many columns an exact match uses, and breaks a tie by the order it
// lists them in. Dropping columns (4.0.0) changed that order: a category's channels, a channel by its position and the
// favourites were found by reading every live channel, and GET /api/library/categories went from 40 ms to 2.2 s.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('lookup-plans');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.env.PIGTV_DB_BACKUPS = '0';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const auth = load('auth.mts'), db = load('db.mts'), sqlite = load('db/sqlite.mts');
let server, base, token;

before(async () => {
    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(user);
    const source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://provider.invalid/list.m3u' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO categories (id, source_id, category_id, type, name) VALUES ('c', ?, 'News', 'live', 'News')`).run(source.id);
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id) VALUES ('a', ?, 'pos_1', 'live', 'BBC News', 'News', 1, 's1')`).run(source.id);
    d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, 'pos_1', 'channel', 's1')`).run(user.id, source.id);
    const app = express();
    app.use('/api/library', load('routes/library.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
    server?.closeAllConnections?.();
    server?.close();
    sqlite.getDb().close();
    removeSandbox(sandbox);
});

/** The steps that read every live channel of a provider, in the plans of `sql`. */
const wholeList = (sql) => sqlite.getDb().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) || []).length).fill(1))
    .map(r => r.detail).filter(s => /\((source_id=\?( AND type=\?)?)\)$|^SCAN (p|playlist_items)\b/.test(s) && !/categories/.test(s));

for (const [route, name, lookup] of [['categories', 'News', /channel_count/], ['favourites', 'BBC News', /FROM favorites/]]) {
    test(`GET /api/library/${route} finds its channels by an exact match, never by reading the whole list`, async () => {
        const d = sqlite.getDb(), real = d.prepare, seen = [];
        d.prepare = function (sql) { if (/\bplaylist_items\b/.test(sql) && /^\s*SELECT/i.test(sql)) seen.push(sql); return real.call(this, sql); };
        let rows;
        try { rows = await (await fetch(`${base}/api/library/${route}`, { headers: { Authorization: `Bearer ${token}` } })).json(); } finally { delete d.prepare; }
        assert.deepEqual(rows.map(r => r.name), [name]);
        const joined = seen.filter(sql => lookup.test(sql));
        assert.ok(joined.length, 'the lookups were seen');
        for (const sql of joined) assert.deepEqual(wholeList(sql), [], sql);
    });
}

test('a channel by its position, and what a hide or show writes to a category, are exact matches', () => {
    for (const sql of [`SELECT * FROM playlist_items WHERE source_id = ? AND type = 'live' AND item_id = ?`,
        `UPDATE playlist_items SET is_hidden = 1 WHERE source_id = ? AND type = ? AND category_id = ?`]) assert.deepEqual(wholeList(sql), [], sql);
});

test('where a starred channel sits now is an exact match too', () => {
    const d = sqlite.getDb(), real = d.prepare, seen = [];
    const { source_id: sourceId } = d.prepare('SELECT source_id FROM playlist_items').get();
    d.prepare = function (sql) { seen.push(sql); return real.call(this, sql); };
    try { assert.equal(sqlite.favorites.currentItemId(sourceId, 's1'), 'pos_1'); } finally { delete d.prepare; }
    assert.equal(seen.length, 1);
    assert.deepEqual(wholeList(seen[0]), [], seen[0]);
});

test('#518: whether a channel\'s category is hidden is an exact match, with or without statistics, in every channel list', () => {
    const { VISIBLE_SQL } = load('services/channelNumbers.mts');
    const d = sqlite.getDb();
    const category = () => d.prepare(`EXPLAIN QUERY PLAN SELECT p.id FROM playlist_items p WHERE ${VISIBLE_SQL}`).all().map(r => r.detail).filter(s => /^(SCAN|SEARCH) c\b/.test(s));
    const exact = (steps, when) => { assert.equal(steps.length, 1, when); assert.match(steps[0], /source_id=\? AND type=\? AND category_id=\?/, when); };
    exact(category(), 'no statistics');
    d.exec('ANALYZE');
    try { exact(category(), 'with statistics'); } finally { d.exec('DROP TABLE IF EXISTS sqlite_stat4'); d.exec('DELETE FROM sqlite_stat1'); d.exec('ANALYZE sqlite_schema'); }
});
