const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// Deleting the primary makes the first backup the primary. Its favourites, guide matches, series rules and bookings
// stayed on the deleted provider's id, where nothing can show or record them: the lineup now moves as it does when the
// order is changed (#15). Fake M3U providers over HTTP, the real routes and the real syncs.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-delete-carries-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.env.PIGTV_DB_BACKUPS = '0';
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');
const sync = load('services/syncService.mts').default;
const promotion = load('services/providerPromotion.mts');

let provider, providerBase, server, base, token, admin;
const entry = (id, name, group) => `#EXTINF:-1 tvg-id="" group-title="${group}",${name}\n${providerBase}/live/u/p/${id}.ts`;
const playlists = {
    '/p.m3u': () => ['#EXTM3U', entry(100, 'Channel A', 'Sport'), entry(101, 'Channel B', 'Sport'), entry(102, 'Channel C', 'Sport')].join('\n'),
    '/b.m3u': () => ['#EXTM3U', entry(9200, 'Something else', 'Other'), entry(9101, 'Second', 'Intl'), entry(9100, 'First', 'Intl')].join('\n')
};
const realLog = console.log, realWarn = console.warn;

before(async () => {
    console.log = () => {}; console.warn = () => {};
    provider = http.createServer((req, res) => {
        const body = playlists[req.url.split('?')[0]];
        if (!body) { res.statusCode = 404; return res.end(); }
        res.setHeader('content-type', 'audio/x-mpegurl');
        res.end(body());
    });
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    providerBase = `http://127.0.0.1:${provider.address().port}`;
    admin = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(admin);
    load('db/recordingsDb').initSchema();
    const app = express();
    app.use(express.json());
    app.use('/api/sources', load('routes/sources.mts').default);
    app.use('/api/library', load('routes/library.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    console.log = realLog; console.warn = realWarn;
    sync.stopSyncTimer?.();
    server.closeAllConnections(); await new Promise(r => server.close(r));
    provider.closeAllConnections(); await new Promise(r => provider.close(r));
    try { sqlite.getDb().close(); } catch { /* closed */ }
    fs.rmSync(sandbox, { recursive: true, force: true });
});

const api = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
};
const q = (sql, ...args) => sqlite.getDb().prepare(sql).all(...args);
const number = (src, key) => q('SELECT number FROM channel_numbers WHERE source_id = ? AND channel_key = ?', src, key)[0]?.number;

/** A primary with a favourite, a guide match, a series rule and a booking, and a synced backup with the given links. */
async function lineup(links) {
    const d = sqlite.getDb();
    const primary = await db.sources.create({ type: 'm3u', name: 'Main', url: `${providerBase}/p.m3u` });
    await sync.syncSource(primary.id);
    load('services/channelNumbers.mts').refreshChannelNumbers();
    const backup = await db.sources.create({ type: 'm3u', name: 'Spare', url: `${providerBase}/b.m3u`, role: 'backup', priority: 1 });
    await sync.syncSource(backup.id);
    d.prepare('DELETE FROM channel_links').run();
    for (const [from, to] of links) d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
        VALUES (?, ?, ?, ?, 'manual', 'approved', 1, 0, 0)`).run(primary.id, from, backup.id, to);
    d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, 'pos_1', 'channel', 's100')`).run(admin.id, primary.id);
    d.prepare('INSERT INTO epg_mappings (source_id, channel_key, tvg_id, updated_at) VALUES (?, ?, ?, 1)').run(primary.id, 's101', 'B.uk');
    d.prepare(`INSERT INTO recording_rules (kind, match, source_id, channel_item_id, channel_stable_id, channel_name, created_at)
        VALUES ('series', 'A series', ?, 'pos_2', 's101', 'Channel B', 1)`).run(primary.id);
    d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at)
        VALUES ('A booking', ?, 'pos_1', 's100', 'Channel A', ?, ?, 'scheduled', 1)`).run(primary.id, Date.now() + 3600e3, Date.now() + 7200e3);
    return { primary, backup };
}
async function written(id) {
    for (let i = 0; i < 400; i++) {
        const s = q(`SELECT status FROM sync_status WHERE source_id = ? AND type = 'all'`, id)[0]?.status;
        if (s === 'success' && q(`SELECT 1 FROM playlist_items WHERE source_id = ? AND type = 'live'`, id).length) return;
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('the new primary did not finish syncing');
}
/** Every provider and all that a test left, so the next one starts clean. */
async function clean() {
    for (const s of await db.sources.getAll()) await sync.syncSource(s.id).catch(() => {});
    for (const t of ['app_sources', 'playlist_items', 'categories', 'channel_numbers', 'favorites', 'epg_mappings', 'recording_rules', 'scheduled_recordings', 'channel_links', 'backup_channels', 'hidden_channels', 'provider_promotions', 'sync_status']) {
        sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
    }
}

test('deleting the primary moves its favourites, numbers, guide matches, rules and bookings to the backup that takes over', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const [a, b] = [number(primary.id, 's100'), number(primary.id, 's101')];
    assert.ok(a && b, 'numbered on the primary');
    // A favourite left by a provider deleted earlier, with the identity of a channel that does move: it stays off.
    sqlite.getDb().prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, 999, 'pos_2', 'channel', 's101')`).run(admin.id);
    assert.equal((await api('DELETE', `/api/sources/${primary.id}`)).status, 200);
    await written(backup.id);

    const favourites = (await api('GET', '/api/library/favourites')).body;
    assert.deepEqual(favourites.map(f => [f.sourceId, f.stableId, f.name]), [[backup.id, 's9100', 'First']], 'the favourite is listed on the new primary');
    assert.deepEqual([number(backup.id, 's9100'), number(backup.id, 's9101')], [a, b], 'the numbers');
    assert.equal(q('SELECT tvg_id FROM epg_mappings WHERE source_id = ? AND channel_key = ?', backup.id, 's9101')[0]?.tvg_id, 'B.uk', 'the guide match');
    assert.deepEqual(q('SELECT source_id, channel_stable_id AS k FROM recording_rules'), [{ source_id: backup.id, k: 's9101' }], 'the series rule');
    assert.deepEqual(q('SELECT source_id, channel_stable_id AS k FROM scheduled_recordings'), [{ source_id: backup.id, k: 's9100' }], 'the booking');
    assert.equal(q('SELECT 1 FROM channel_numbers WHERE source_id = ?', primary.id).length, 0, 'the deleted provider holds no number');
    assert.equal(promotion.pending(), null);
    await clean();
});

test('with no channel matched yet, deleting the primary leaves every channel of the new one shown', async () => {
    const { primary, backup } = await lineup([]);
    assert.equal((await api('DELETE', `/api/sources/${primary.id}`)).status, 200);
    await written(backup.id);
    assert.equal(promotion.pending(), null);
    assert.deepEqual(q(`SELECT is_hidden AS h FROM playlist_items WHERE source_id = ? AND type = 'live'`, backup.id).map(r => r.h), [0, 0, 0]);
    await clean();
});

test('the old primary deleted while the new one is still syncing: its lineup still moves, and the order is never stuck', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const third = await db.sources.create({ type: 'm3u', name: 'Third', url: `${providerBase}/b.m3u?3`, role: 'backup', priority: 2 });
    promotion.store(primary.id, backup.id);
    await db.sources.setOrder([{ id: backup.id, role: 'primary', priority: null }, { id: primary.id, role: 'backup', priority: 1 }, { id: third.id, role: 'backup', priority: 2 }]);
    assert.equal((await api('DELETE', `/api/sources/${primary.id}`)).status, 200);
    assert.deepEqual(promotion.pending(), { fromId: primary.id, toId: backup.id }, 'the plan is kept');
    await sync.syncSource(backup.id);
    assert.ok(q(`SELECT 1 FROM favorites WHERE source_id = ? AND stable_id = 's9100'`, backup.id).length, 'the favourite');

    promotion.store(primary.id, backup.id); // a plan whose old primary is gone and whose new one never syncs
    assert.equal((await api('PUT', '/api/sources/order', { ids: [third.id, backup.id] })).status, 200);
    assert.equal(promotion.pending(), null);
    await written(third.id);
    await clean();
});
