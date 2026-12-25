const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// Another provider put first (#15): its channels come in, then it is the primary, with the favourites, guide matches, series
// rules and bookings of the channels matched on it, in one step. The old one stays, as a backup (providerPromotion.mts). Fake M3U providers over HTTP, the real routes and the real syncs.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-provider-switch-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.env.PIGTV_DB_BACKUPS = '0';
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;
const guideWrite = load('services/guideWrite.mts');
const channelWrite = load('services/channelWrite.mts');
const promotion = load('services/providerPromotion.mts');
const epgMapping = load('services/epgMapping.mts');

let provider, providerBase, server, base, token, admin;
const entry = (id, name, group) => `#EXTINF:-1 tvg-id="" group-title="${group}",${name}\n${providerBase}/live/u/p/${id}.ts`;
let hold = null; // { path, reached(), open }: a request the provider does not answer yet
/** Hold the provider's answers for `path` until `release()`; `reached` resolves when one is asked for. */
let release = () => {};
function holding(path) {
    let reached, open;
    const was = new Promise(r => { reached = r; }), opened = new Promise(r => { open = r; });
    hold = { path, reached, open: opened };
    release = () => { hold = null; open(); };
    return { reached: was, release };
}
let episodes = '', guideIds = ['B.uk'], spare = null; // what the backup's guide and playlist hold; null: the playlist below
const playlists = {
    '/p.m3u': () => ['#EXTM3U', entry(100, 'Channel A', 'Sport'), entry(101, 'Channel B', 'Sport'), entry(102, 'Channel C', 'Sport')].join('\n'),
    '/b.m3u': () => spare ? spare() : ['#EXTM3U', entry(9200, 'Something else', 'Other'), entry(9101, 'Second', 'Intl'), entry(9100, 'First', 'Intl')].join('\n')
};
/** A guide with one programme on now, on each of these guide channel ids. */
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const xmltv = (...ids) => `<?xml version="1.0"?><tv>${ids.map(id => `<channel id="${id}"><display-name>${id}</display-name></channel>`
    + `<programme start="${stamp(Date.now() - 600e3)}" stop="${stamp(Date.now() + 3600e3)}" channel="${id}"><title>On now</title></programme>`
    + `<programme start="${stamp(Date.now() + 3600e3)}" stop="${stamp(Date.now() + 7200e3)}" channel="${id}"><title>Up next</title>${episodes}</programme>`).join('')}</tv>`;
const realLog = console.log, realWarn = console.warn;

before(async () => {
    console.log = () => {}; console.warn = () => {};
    provider = http.createServer(async (req, res) => {
        if (hold && req.url.startsWith(hold.path)) { hold.reached(); await hold.open; }
        if (req.url === '/b.xml') return res.end(xmltv(...guideIds));
        const body = playlists[req.url.split('?')[0]];
        if (!body) { res.statusCode = 404; return res.end(); }
        res.setHeader('content-type', 'audio/x-mpegurl');
        res.end(body());
    });
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    providerBase = `http://127.0.0.1:${provider.address().port}`;
    admin = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(admin);
    load('db/recordingsDb.mts').initSchema();
    const app = express();
    app.use(express.json());
    app.use('/api/sources', load('routes/sources.mts').default);
    app.use('/api/channels', auth.requireAuth, load('routes/channels.mts').default);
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
/** Deleted, with all that is still on it: the answer to the question about it. */
const removed = async (id) => api('DELETE', `/api/sources/${id}?losing=${(await api('GET', `/api/sources/${id}/delete-preview`)).body.token}`);
const q = (sql, ...args) => sqlite.getDb().prepare(sql).all(...args);
/** The guide id the library uses for a channel. */
const guideOf = (src, key) => epgMapping.rowTvgId(src, q(`SELECT item_id, stable_id, tvg_id, data FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ?`, src, key)[0]);
const number = (src, key) => q('SELECT number FROM channel_numbers WHERE source_id = ? AND channel_key = ?', src, key)[0]?.number;

/** A primary with a favourite, a guide match, a series rule and a booking, and a synced backup with the given links. */
async function lineup(links) {
    const d = sqlite.getDb();
    const primary = await db.sources.create({ type: 'm3u', name: 'Main', url: `${providerBase}/p.m3u` });
    await sync.syncSource(primary.id);
    load('services/channelNumbers.mts').refreshChannelNumbers();
    const backup = await db.sources.create({ type: 'm3u', name: 'Spare', url: `${providerBase}/b.m3u`, epgUrl: `${providerBase}/b.xml`, role: 'backup', priority: 1 });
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
        if (s === 'success' && !sync.isSyncing(id) && q(`SELECT 1 FROM playlist_items WHERE source_id = ? AND type = 'live'`, id).length) return;
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('the new primary did not finish syncing');
}
/** A provider's sync has ended, well or not. */
const tried = (id) => until('its sync ended', () => !sync.isSyncing(id) && q(`SELECT 1 FROM sync_status WHERE source_id = ? AND type = 'all' AND status <> 'syncing'`, id).length);
const listed = (src) => q(`SELECT stable_id AS k, is_hidden AS h FROM playlist_items WHERE source_id = ? AND type = 'live' ORDER BY stable_id`, src);
const stars = (src, user = admin.id) => q('SELECT stable_id AS k FROM favorites WHERE source_id = ? AND user_id = ? ORDER BY stable_id', src, user).map(r => r.k);
const waiting = () => { const w = promotion.pending(); return w && [w.fromId, w.toId]; };
async function until(what, done) {
    for (let i = 0; i < 200; i++) { if (await done()) return; await new Promise(r => setTimeout(r, 50)); }
    throw new Error(`never: ${what}`);
}
/** The provider that was the primary is a backup now, and every sync the change set off has ended. */
const replaced = (id) => until('another one is the primary', () => ![null, id].includes(promotion.currentPrimary()) && !sync.isSyncingAny());
/** This provider put first, the others after it as they are. */
async function putFirst(next) {
    const rest = (await db.sources.getAll()).filter(s => s.type !== 'epg' && s.id !== next.id).sort((a, b) => (a.role === 'backup') - (b.role === 'backup') || a.priority - b.priority || a.id - b.id);
    return api('PUT', '/api/sources/order', { ids: [next.id, ...rest.map(s => s.id)] });
}
/** What is on the providers, and then every one of them, deleted (one that records is not). */
async function clean() {
    await until('no sync runs', () => !sync.isSyncingAny());
    for (const t of ['favorites', 'recording_rules', 'recording_rule_hits', 'scheduled_recordings', 'channel_links', 'lineup_left']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
    await stopped(async () => { for (const s of await db.sources.getAll()) await removed(s.id); });
}
/** A change saved, and the server stopped before it synced anything. */
async function stopped(change) {
    const real = sync.syncSwitched;
    sync.syncSwitched = async () => {};
    try { return await change(); } finally { sync.syncSwitched = real; }
}
/** The backup's channels come in, it is the primary, and the old one is read as a backup. */
async function takesOver(next, old) {
    await stopped(() => sync.syncSource(next.id));
    assert.equal(promotion.currentPrimary(), next.id);
    await sync.syncSource(old.id);
}
const third = () => db.sources.create({ type: 'm3u', name: 'Third', url: `${providerBase}/b.m3u?3`, role: 'backup', priority: 2 });
const link = (from, key, to, stream) => sqlite.getDb().prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
    VALUES (?, ?, ?, ?, 'manual', 'approved', 1, 0, 0)`).run(from, key, to, stream);
/** Every provider and all that a test left, so the next one starts clean. */
afterEach(async () => {
    guideIds = ['B.uk']; spare = null; episodes = ''; release();
    await until('no sync runs', () => !sync.isSyncingAny());
    for (const s of await db.sources.getAll()) await sync.syncSource(s.id).catch(() => {});
    await until('no sync runs', () => !sync.isSyncingAny());
    for (const t of ['app_sources', 'playlist_items', 'categories', 'channel_numbers', 'favorites', 'epg_mappings', 'epg_inherited', 'recording_rules', 'scheduled_recordings', 'recording_rule_hits', 'channel_links', 'backup_channels', 'hidden_channels', 'provider_promotions', 'provider_switch', 'lineup_left', 'recording_moves', 'sync_status', 'epg_programs', 'epg_state', 'meta']) {
        sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
    }
    epgMapping.reset();
});

test('putting a backup first moves the favourites, numbers, guide matches, rules and bookings to it, and the old primary stays as a backup', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const [a, b] = [number(primary.id, 's100'), number(primary.id, 's101')];
    assert.ok(a && b, 'numbered on the primary');
    // A favourite left by a provider deleted earlier, with the identity of a channel that does move: it stays off.
    sqlite.getDb().prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, 999, 'pos_2', 'channel', 's101')`).run(admin.id);
    assert.equal((await putFirst(backup)).body.primaryChanged, true);
    await written(backup.id);

    const favourites = (await api('GET', '/api/library/favourites')).body;
    assert.deepEqual(favourites.map(f => [f.sourceId, f.stableId, f.name]), [[backup.id, 's9100', 'First']], 'the favourite is listed on the new primary');
    assert.deepEqual([number(backup.id, 's9100'), number(backup.id, 's9101')], [a, b], 'the numbers');
    assert.equal(guideOf(backup.id, 's9101'), 'B.uk', 'the guide match');
    assert.deepEqual(q('SELECT source_id, channel_stable_id AS k FROM recording_rules'), [{ source_id: backup.id, k: 's9101' }], 'the series rule');
    assert.deepEqual(q('SELECT source_id, channel_stable_id AS k FROM scheduled_recordings'), [{ source_id: backup.id, k: 's9100' }], 'the booking');
    assert.deepEqual([number(primary.id, 's100'), number(primary.id, 's101')], [undefined, undefined], 'and off the old one');
    assert.equal(promotion.pending(), null);
    await replaced(primary.id);
    assert.deepEqual((await db.sources.getAll()).map(p => [p.id, p.role, p.priority ?? null]), [[primary.id, 'backup', 1], [backup.id, 'primary', null]]);
    assert.deepEqual(q('SELECT channel_key AS k FROM epg_own WHERE source_id = ?', primary.id), [{ k: 's101' }], 'its own guide matches are kept for when it is put first again');
    assert.deepEqual(q('SELECT source_id AS s FROM favorites WHERE source_id = 999'), [{ s: 999 }], 'what an earlier delete left is not touched');
});

test('with no channel matched yet, putting it first leaves every channel of the new one shown', async () => {
    const { primary, backup } = await lineup([]);
    assert.equal((await putFirst(backup)).status, 200);
    await written(backup.id);
    assert.equal(promotion.pending(), null);
    assert.deepEqual(q(`SELECT is_hidden AS h FROM playlist_items WHERE source_id = ? AND type = 'live'`, backup.id).map(r => r.h), [0, 0, 0]);
});

test('a first list with none of the matched channels is refused: the old primary stays as it was, and the next list is tried', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    spare = () => ['#EXTM3U', entry(9900, 'Placeholder', 'Other'), entry(9901, 'Another', 'Other')].join('\n');
    assert.equal((await putFirst(backup)).status, 200);
    await tried(backup.id);
    assert.deepEqual([promotion.currentPrimary(), onScreen(primary.id), onScreen(backup.id)], [primary.id, ['s100', 's101', 's102'], []]);
    assert.deepEqual([waiting(), stars(primary.id)], [[primary.id, backup.id], ['s100']]);
    assert.match(q(`SELECT error FROM sync_status WHERE source_id = ? AND type = 'all'`, backup.id)[0].error, /None of the 1 channels matched/);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual([promotion.currentPrimary(), waiting(), stars(backup.id)], [backup.id, null, ['s9100']]);
    await replaced(primary.id);
});

/** The backup's playlist, where "Second" has a guide id of its own. */
const withOwnId = () => ['#EXTM3U', entry(9100, 'First', 'Intl'), entry(9101, 'Second', 'Intl').replace('tvg-id=""', 'tvg-id="Second.uk"')].join('\n');

test('a guide match never replaces a guide id that works on the new provider', async () => {
    guideIds = ['B.uk', 'Second.uk'];
    spare = withOwnId;
    const { primary, backup } = await lineup([['s101', '9101']]);
    await putFirst(backup);
    await written(backup.id);
    assert.equal(guideOf(backup.id, 's9101'), 'Second.uk');
});

test('a guide that is empty at first loses no match, and the rules it sets off already use them', async () => {
    guideIds = [];
    spare = withOwnId;
    const { primary, backup } = await lineup([['s101', '9101']]);
    sqlite.getDb().prepare(`UPDATE recording_rules SET match = 'Up next'`).run();
    await putFirst(backup);
    await written(backup.id);
    assert.equal(guideOf(backup.id, 's9101'), 'Second.uk', 'nothing better yet');
    guideIds = ['B.uk'];
    await sync.syncSource(backup.id);
    assert.equal(guideOf(backup.id, 's9101'), 'B.uk');
    const booked = () => q(`SELECT source_id AS s, channel_stable_id AS k FROM scheduled_recordings WHERE title = 'Up next'`);
    for (let i = 0; i < 100 && !booked().length; i++) await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(booked(), [{ s: backup.id, k: 's9101' }], 'the series rule found its airing in the guide that landed');
});

test('a second change of primary carries on the matches the first one brought', async () => {
    guideIds = [];
    const { primary, backup } = await lineup([['s101', '9101']]);
    const last = await db.sources.create({ type: 'm3u', name: 'Third', url: `${providerBase}/p.m3u?3`, epgUrl: `${providerBase}/b.xml`, role: 'backup', priority: 2 });
    await putFirst(backup);
    await written(backup.id);
    await replaced(primary.id);
    await sync.syncSource(last.id);
    sqlite.getDb().prepare('DELETE FROM channel_links').run();
    sqlite.getDb().prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
        VALUES (?, 's9101', ?, '102', 'manual', 'approved', 1, 0, 0)`).run(backup.id, last.id);
    guideIds = ['B.uk'];
    await putFirst(last);
    await replaced(backup.id);
    assert.equal(guideOf(last.id, 's102'), 'B.uk');
});

test('an inherited match is listed, and gives way to what the admin sets or clears', async () => {
    const { primary, backup } = await lineup([['s101', '9101']]);
    await putFirst(backup);
    await written(backup.id);
    const listed = epgMapping.listMappings().filter(m => m.sourceId === backup.id);
    assert.deepEqual(listed.map(m => [m.name, m.tvgId]), [['Second', 'B.uk']]);
    epgMapping.setMapping(backup.id, listed[0].id, '');
    assert.notEqual(guideOf(backup.id, 's9101'), 'B.uk');
    assert.deepEqual(epgMapping.listMappings().filter(m => m.sourceId === backup.id), []);
});

test('a favourite moves even when another one is still stored at that position', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    // Starred when "Something else" sat where "First" is now.
    const at = 'pos_' + (q('SELECT COUNT(*) AS c FROM backup_channels WHERE source_id = ?', backup.id)[0].c);
    for (const pos of ['pos_0', 'pos_1', 'pos_2', at]) sqlite.getDb().prepare(`INSERT OR IGNORE INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', 's9200')`).run(admin.id, backup.id, pos);
    await putFirst(backup);
    await written(backup.id);
    assert.deepEqual((await api('GET', '/api/library/favourites')).body.map(f => f.stableId).sort(), ['s9100', 's9200'], 'both are listed');
});

test('the new primary and the lineup are saved together, or not at all', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const d = sqlite.getDb();
    await stopped(() => putFirst(backup));
    d.exec(`CREATE TRIGGER full BEFORE UPDATE ON scheduled_recordings BEGIN SELECT RAISE(ABORT, 'disk full'); END`); // the last thing to move
    const realError = console.error; console.error = () => {};
    try { await sync.syncSource(backup.id); } finally { console.error = realError; d.exec('DROP TRIGGER full'); }
    assert.deepEqual([promotion.currentPrimary(), waiting(), stars(primary.id)], [primary.id, [primary.id, backup.id], ['s100']]);
    assert.equal((await db.sources.getById(backup.id)).role, 'backup');
    assert.deepEqual([onScreen(primary.id).length, onScreen(backup.id).length], [3, 0]);
    await sync.syncSource(backup.id);
    assert.deepEqual(stars(backup.id), ['s9100']);
    await replaced(primary.id);
});

test('stopped after it was asked for: the next start finishes it', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    await stopped(() => putFirst(backup));
    assert.deepEqual([promotion.currentPrimary(), waiting()], [primary.id, [primary.id, backup.id]]);
    await sync.syncIfStale();
    assert.deepEqual(stars(backup.id), ['s9100']);
    await replaced(primary.id);
});

test('a sync that was already running does not swallow the switch', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const slow = holding('/b.m3u');
    const running = sync.syncSource(backup.id);
    await slow.reached;
    await putFirst(backup);
    await new Promise(r => setTimeout(r, 100)); // the new one's turn has come, with the earlier sync still running
    slow.release();
    await running;
    await replaced(primary.id);
    assert.deepEqual(stars(backup.id), ['s9100']);
});

test('channels missing from the first import move when they come back, and what was done by hand since stays', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const b = number(primary.id, 's101');
    spare = () => ['#EXTM3U', entry(9100, 'First', 'Intl'), entry(9200, 'Something else', 'Other')].join('\n');
    await putFirst(backup);
    await written(backup.id);
    await until('the star moved', () => stars(backup.id).length);
    assert.deepEqual(q('SELECT source_id AS s FROM recording_rules'), [{ s: primary.id }], 'its rule waits');
    // The star that did move is taken off; the channel in the other group is shown.
    sqlite.getDb().prepare('DELETE FROM favorites WHERE source_id = ?').run(backup.id);
    sqlite.getDb().prepare(`UPDATE playlist_items SET is_hidden = 0 WHERE source_id = ? AND stable_id = 's9200'`).run(backup.id);
    load('services/hiddenChannels.mts').capture(sqlite.getDb(), backup.id);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual(q('SELECT source_id AS s, channel_stable_id AS k FROM recording_rules'), [{ s: backup.id, k: 's9101' }]);
    await replaced(primary.id);
    assert.equal(number(backup.id, 's9101'), b);
    assert.deepEqual(listed(backup.id), [{ k: 's9100', h: 0 }, { k: 's9101', h: 0 }, { k: 's9200', h: 0 }]);
    assert.deepEqual(stars(backup.id), []);
    await sync.syncSource(backup.id);
    assert.equal(listed(backup.id).find(r => r.k === 's9101').h, 0, 'and stays shown');
});

test('channels that come later never renumbers or hides', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101'], ['s102', '9900']]);
    const b = number(primary.id, 's101');
    spare = () => ['#EXTM3U', entry(9900, 'Placeholder', 'Other'), entry(9200, 'Something else', 'Other')].join('\n');
    await putFirst(backup);
    await written(backup.id);
    const d = sqlite.getDb();
    d.prepare(`UPDATE playlist_items SET is_hidden = 1 WHERE source_id = ? AND stable_id = 's9900'`).run(backup.id);
    load('services/hiddenChannels.mts').capture(d, backup.id);
    d.prepare(`UPDATE playlist_items SET is_hidden = 0 WHERE source_id = ? AND stable_id = 's9200'`).run(backup.id);
    load('services/hiddenChannels.mts').capture(d, backup.id);
    d.prepare('INSERT OR REPLACE INTO channel_numbers (source_id, channel_key, number, last_seen) VALUES (?, ?, 777, ?)').run(backup.id, 's9100', Date.now());
    spare = () => ['#EXTM3U', entry(9900, 'Placeholder', 'Other'), entry(9200, 'Something else', 'Other'), entry(9100, 'First', 'Other'), entry(9101, 'Second', 'Other')].join('\n');
    await sync.syncSource(backup.id);
    assert.equal(waiting(), null);
    assert.deepEqual(listed(backup.id), [{ k: 's9100', h: 0 }, { k: 's9101', h: 0 }, { k: 's9200', h: 0 }, { k: 's9900', h: 1 }]);
    assert.equal(number(backup.id, 's9100'), 777, 'a number it has is kept');
    assert.equal(number(backup.id, 's9101'), b, 'one it has not is carried');
    assert.deepEqual(stars(backup.id), ['s9100']);
});

test('another provider put first while the lineup waits gets it; the old primary put back keeps it', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const c = await third();
    await sync.syncSource(c.id);
    link(primary.id, 's100', c.id, '9101');
    await stopped(() => putFirst(backup));
    const res = await stopped(() => api('PUT', '/api/sources/order', { ids: [c.id, backup.id, primary.id] }));
    assert.deepEqual([res.status, res.body.promotion.shown.carried], [200, 1]);
    assert.deepEqual(waiting(), [primary.id, c.id]);
    await sync.syncSource(c.id);
    assert.deepEqual([stars(c.id), stars(backup.id)], [['s9101'], []]);
    await replaced(primary.id);

    link(c.id, 's9101', backup.id, '9101');
    await stopped(() => putFirst(backup));
    assert.deepEqual(waiting(), [c.id, backup.id]);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [c.id, backup.id, primary.id] }));
    assert.equal(waiting(), null);
    await sync.syncSource(c.id);
    assert.equal(promotion.currentPrimary(), c.id);
});

test('a provider deleted while another is taking over: the change ends with either, and the one asked for is the primary', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const c = await third();
    await stopped(() => putFirst(c));
    assert.deepEqual((await stopped(() => removed(c.id))).body, { success: true });
    assert.deepEqual([promotion.currentPrimary(), waiting(), stars(primary.id)], [primary.id, null, ['s100']]);
    const last = await third();
    await stopped(() => putFirst(last));
    await stopped(() => removed(primary.id));
    assert.deepEqual([promotion.currentPrimary(), waiting(), (await db.sources.getById(backup.id)).priority], [last.id, null, 1]);
    await sync.syncSource(last.id);
    assert.deepEqual(onScreen(last.id), ['s9100', 's9101', 's9200']);
});

test('a running recording goes on through the new primary if its feed ends', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const engine = load('services/recordingEngine.mts');
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording'`).run();
    await putFirst(backup);
    await written(backup.id);
    await until('the star moved', () => stars(backup.id).length);
    const [row] = q('SELECT * FROM scheduled_recordings');
    assert.equal(row.source_id, primary.id);
    assert.equal((await (engine._routeFor || engine.default._routeFor)(row)).candidates[0].url, `${providerBase}/live/u/p/9100.ts`);
});

test('a booking due while its channel moves is not failed', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const engine = load('services/recordingEngine.mts');
    const row = () => q('SELECT * FROM scheduled_recordings')[0];
    await stopped(() => putFirst(backup));
    spare = list(entry(9101, 'Second', 'Intl'));
    await stopped(() => sync.syncSource(backup.id));
    channelWrite.dropLibraryRows(primary.id);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_start = ?').run(Date.now() - 60e3);
    // Not the space this machine has.
    const share = load('services/shareFs.mts'), real = fs.statfsSync;
    fs.statfsSync = () => ({ bsize: 4096, blocks: 2 ** 28, bfree: 2 ** 28, bavail: 2 ** 28 });
    (share._inProcess || share.default._inProcess)(true);
    try { await engine.tick(); } finally { fs.statfsSync = real; (share._inProcess || share.default._inProcess)(false); }
    assert.notEqual(row().status, 'failed');
    assert.equal(row().error, null);
    await sync.syncSource(primary.id); // its list as a backup
    assert.equal((await engine._routeFor(row())).candidates[0].url, `${providerBase}/live/u/p/100.ts`, 'recorded from the old one until it moves');
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual([row().source_id, row().channel_stable_id], [backup.id, 's9100']);
});

test('series rules are looked at again after the move, without waiting for a guide', async () => {
    const { primary, backup } = await lineup([['s101', '9101']]);
    await db.sources.update(backup.id, { epgUrl: null });
    const guide = await db.sources.create({ type: 'epg', name: 'Guide', url: `${providerBase}/b.xml` });
    await sync.syncSource(guide.id);
    await new Promise(r => setTimeout(r, 200)); // the pass that guide set off
    sqlite.getDb().prepare(`UPDATE recording_rules SET match = 'Up next'`).run();
    await putFirst(backup);
    await until('booked on the new primary', () => q(`SELECT 1 FROM scheduled_recordings WHERE title = 'Up next' AND source_id = ?`, backup.id).length);
});

test('a star whose place is taken by a channel not listed now moves later, for that person alone', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const other = await db.users.create({ username: 'other', role: 'viewer' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, 'pos_1', 'channel', 's100')`).run(other.id, primary.id);
    for (const pos of ['pos_0', 'pos_1', 'pos_2', 'pos_3']) d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', ?)`).run(admin.id, backup.id, pos, `s77${pos.at(-1)}`);
    await putFirst(backup);
    await until('the other star moved', () => stars(backup.id, other.id).length);
    assert.ok(!stars(backup.id).includes('s9100'), 'its place is taken');
    assert.deepEqual(stars(backup.id, other.id), ['s9100']);
    await until('no sync runs', () => !sync.isSyncingAny()); // one asked for while another runs is not made
    d.prepare('DELETE FROM favorites WHERE source_id = ?').run(backup.id); // the places are free, and the other one took the star off
    await sync.syncSource(backup.id);
    assert.deepEqual([stars(backup.id), stars(backup.id, other.id)], [['s9100'], []]);
    await replaced(primary.id);
});

test('every guide match is kept in order, and only a programme on now or to come counts', () => {
    const d = sqlite.getDb(), now = Date.now();
    const programme = (id, from, to) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES (?, 5, ?, ?, 'x', 1)`).run(id, now + from, now + to);
    d.prepare('INSERT INTO epg_state (source_id, active_gen) VALUES (5, 1)').run();
    const inherit = (id, place) => d.prepare('INSERT INTO epg_inherited (source_id, channel_key, tvg_id, place, updated_at) VALUES (5, ?, ?, ?, 1)').run('k', id, place);
    inherit('Newest.uk', 0); inherit('Older.uk', 1);
    const guide = () => { epgMapping.reset(); return epgMapping.effectiveTvgId(5, 'k', 'pos_1', 'Own.uk'); };
    programme('Newest.uk', -7200e3, -3600e3); programme('Older.uk', -600e3, 3600e3);
    assert.equal(guide(), 'Older.uk', 'the newest has only what is over');
    programme('Newest.uk', 3600e3, 7200e3);
    assert.equal(guide(), 'Newest.uk');
    programme('Own.uk', -7200e3, -3600e3);
    assert.equal(guide(), 'Newest.uk');
    programme('Own.uk', 3600e3, 7200e3);
    assert.equal(guide(), 'Own.uk');
});

// ---- the first review of "switch first, delete after"

test('a booking on a channel missing from the first import can still record on the old provider', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const engine = load('services/recordingEngine.mts');
    sqlite.getDb().prepare('DELETE FROM recording_rules').run();
    spare = () => ['#EXTM3U', entry(9101, 'Second', 'Intl')].join('\n');
    await putFirst(backup);
    await written(backup.id);
    await until('the plan was used', () => !waiting());
    const [row] = q('SELECT * FROM scheduled_recordings');
    assert.equal((await engine._routeFor(row)).candidates[0].url, `${providerBase}/live/u/p/100.ts`, 'it can still record there');
});

test('a placeholder list first and the real one after: the matched channels are shown', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    spare = () => ['#EXTM3U', entry(9900, 'Not available', 'Notice')].join('\n');
    await putFirst(backup);
    await tried(backup.id);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual(listed(backup.id), [{ k: 's9100', h: 0 }, { k: 's9101', h: 0 }, { k: 's9200', h: 1 }]);
    const visible = () => q(`SELECT p.stable_id AS k FROM playlist_items p WHERE ${load('services/channelNumbers.mts').VISIBLE_SQL} AND p.source_id = ? ORDER BY k`, backup.id).map(r => r.k);
    assert.deepEqual(visible(), ['s9100', 's9101']);
    await sync.syncSource(backup.id);
    assert.deepEqual(visible(), ['s9100', 's9101'], 'and stay so');
});

test('a lineup that never moved does not replace the one built since on the new primary', async () => {
    const { primary, backup } = await lineup([]);
    const c = await third();
    await sync.syncSource(c.id);
    link(primary.id, 's100', c.id, '9101');
    await stopped(() => api('PUT', '/api/sources/order', { ids: [backup.id, primary.id, c.id] }));
    await takesOver(backup, primary);
    sqlite.getDb().prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, 'pos_0', 'channel', 's9200')`).run(admin.id, backup.id);
    link(backup.id, 's9200', c.id, '9200');
    await stopped(() => api('PUT', '/api/sources/order', { ids: [c.id, backup.id, primary.id] }));
    assert.deepEqual(waiting(), [backup.id, c.id]);
    await sync.syncSource(c.id);
    assert.deepEqual([stars(c.id), stars(primary.id)], [['s9200'], ['s100']]);
});

test('a provider deleted while a failed sync waits to be tried again leaves no sync status', async () => {
    const { backup } = await lineup([]);
    await removed(backup.id);
    await sync.syncWithRetry(backup.id, 1);
    await sync.syncSource(backup.id);
    assert.deepEqual(q('SELECT 1 FROM sync_status WHERE source_id = ?', backup.id), []);
});

test('channels that come back later are shown together, not one search of the whole list each', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101'], ['s102', '9200']]);
    spare = () => ['#EXTM3U', entry(9200, 'Something else', 'Other')].join('\n');
    await putFirst(backup);
    await written(backup.id);
    const conn = sqlite.getDb(), real = conn.prepare;
    let searches = 0;
    conn.prepare = function (sql) {
        const st = real.call(this, sql);
        if (/^UPDATE (categories|playlist_items) SET is_hidden = 0 WHERE source_id/.test(sql)) {
            const run = st.run.bind(st);
            st.run = (...args) => { searches++; return run(...args); };
        }
        return st;
    };
    spare = null;
    try { await sync.syncSource(backup.id); } finally { conn.prepare = real; }
    assert.deepEqual(listed(backup.id).filter(r => !r.h).map(r => r.k), ['s9100', 's9101', 's9200']);
    assert.equal(searches, 1, 'their one group');
});

// ---- the second review

/** The channels of a provider that are on screen. */
const onScreen = (src) => q(`SELECT p.stable_id AS k FROM playlist_items p WHERE ${load('services/channelNumbers.mts').VISIBLE_SQL} AND p.source_id = ? ORDER BY k`, src).map(r => r.k);

/** `lineup`, where the backup has been the primary for a while and then `primary` was put back: it has its own record. */
async function wasMain() {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [backup.id, primary.id] }));
    await takesOver(backup, primary);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101']);
    for (const [key, stream] of [['s9100', '100'], ['s9101', '101']]) link(backup.id, key, primary.id, stream);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [primary.id, backup.id] }));
    await takesOver(primary, backup);
    for (const [key, stream] of [['s100', '9100'], ['s101', '9101']]) link(primary.id, key, backup.id, stream);
    const { visibility, shown } = promotion.preview(backup.id);
    assert.deepEqual([stars(primary.id), visibility, shown.carried], [['s100'], 'own', 2]);
    return { primary, backup };
}

test('a provider that was the primary before shows what it did then, whatever its first list lacks', async () => {
    const { primary, backup } = await wasMain();
    spare = () => ['#EXTM3U', entry(9900, 'Not available', 'Notice')].join('\n');
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101']);
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101'], 'and stays so');
});

test('a provider that was the primary before, with a group missing from its first list', async () => {
    const { primary, backup } = await wasMain();
    spare = () => ['#EXTM3U', entry(9100, 'First', 'Intl')].join('\n');
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100']);
    spare = () => ['#EXTM3U', entry(9100, 'First', 'Intl'), entry(9101, 'Second', 'Later')].join('\n');
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101']);
    assert.deepEqual(q('SELECT source_id AS s, channel_stable_id AS k FROM recording_rules'), [{ s: backup.id, k: 's9101' }]);
});

test('a matched channel that comes in a hidden group opens it, and the rest of the group stays hidden', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const first = [entry(9100, 'First', 'Intl'), entry(9200, 'Something else', 'Other')];
    spare = () => ['#EXTM3U', ...first].join('\n');
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    spare = () => ['#EXTM3U', ...first, entry(9101, 'Second', 'Other'), entry(9300, 'New', 'Other')].join('\n');
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101']);
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101'], 'and stays so');
});

test('an older version that changed the primary itself: coming forward asks for no change', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    await stopped(() => putFirst(backup));
    await db.sources.update(primary.id, { role: 'backup', priority: 1 });
    await db.sources.update(backup.id, { role: 'primary', priority: null });
    assert.equal(waiting(), null);
});

test('an edit on an older version drops the change asked for before the roll back; one made here does not', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const later = () => new Promise(r => setTimeout(r, 5)); // another millisecond for updated_at
    const asked = [primary.id, backup.id], real = sync.syncSource;
    sync.syncSource = async () => {}; // each edit starts one
    try { await stopped(async () => {
        await putFirst(backup); await later();
        assert.equal((await api('PUT', `/api/sources/${backup.id}`, { name: 'Renamed' })).status, 200); await later();
        assert.deepEqual(waiting(), asked, 'renamed');
        for (const id of [primary.id, primary.id]) { assert.equal((await api('POST', `/api/sources/${id}/toggle`)).status, 200); await later(); }
        assert.deepEqual(waiting(), asked, 'disabled and enabled');
        const c = await third(); await later();
        await api('PUT', '/api/sources/order', { ids: [backup.id, c.id, primary.id] }); await later();
        assert.deepEqual(waiting(), asked, 'reordered');
        await removed(c.id); await later();
        assert.deepEqual(waiting(), asked, 'another one deleted');
    }); } finally { sync.syncSource = real; }
    await db.sources.update(backup.id, { username: 'changed there' }); // as an older version writes it
    assert.equal(waiting(), null);
    await sync.syncSource(backup.id);
    assert.equal(promotion.currentPrimary(), primary.id);
});

test('a star whose channel is missing from the first import stays on the old provider, also when another is put first', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const c = await third();
    for (const t of ['recording_rules', 'scheduled_recordings']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
    spare = () => ['#EXTM3U', entry(9101, 'Second', 'Intl')].join('\n');
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [c.id, backup.id, primary.id] }));
    await takesOver(c, backup);
    assert.deepEqual(stars(primary.id), ['s100']);
});


test('the old primary deleted while some of it still waits: that goes with it, and the new one is as it was', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    spare = () => ['#EXTM3U', entry(9100, 'First', 'Intl')].join('\n');
    await stopped(() => putFirst(backup));
    await takesOver(backup, primary);
    assert.equal(q('SELECT 1 FROM lineup_left').length, 1);
    assert.deepEqual((await removed(primary.id)).body, { success: true });
    assert.deepEqual([q('SELECT 1 FROM lineup_left'), promotion.currentPrimary()], [[], backup.id]);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual([stars(backup.id), q('SELECT source_id AS s FROM scheduled_recordings')], [['s9100'], [{ s: backup.id }]]);
});

// ---- the third check

const list = (...entries) => () => ['#EXTM3U', ...entries].join('\n');
const NOTICE = entry(9900, 'Not available', 'Notice');

test('a former primary with no match, or one, shows all it did before when its real list comes', async () => {
    for (const matches of [[], [['s100', '9100']]]) {
        const { primary, backup } = await wasMain();
        const d = sqlite.getDb();
        d.prepare('DELETE FROM channel_links').run();
        for (const [key, stream] of matches) link(primary.id, key, backup.id, stream);
        spare = matches.length ? list(entry(9100, 'First', 'Intl')) : list(NOTICE);
        await stopped(() => putFirst(backup));
        await sync.syncSource(backup.id);
        spare = list(entry(9100, 'First', 'Intl'), entry(9101, 'Second', 'Later'), entry(9200, 'Something else', 'Other'));
        await sync.syncSource(backup.id);
        assert.deepEqual(onScreen(backup.id), ['s9100', 's9101']);
        // Later a group is new again.
        d.prepare(`UPDATE meta SET value = '1' WHERE key LIKE 'hidden_channels_restoring:%'`).run();
        spare = list(entry(9100, 'First', 'Intl'), entry(9101, 'Second', 'Later'), entry(9200, 'Something else', 'Other'), entry(9300, 'New', 'Brand new'));
        await sync.syncSource(backup.id);
        assert.deepEqual(onScreen(backup.id), ['s9100', 's9101']);
        await clean();
        spare = null;
    }
});

test('the old primary put back before anything moved shows all its channels, also after a short list', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const own = number(primary.id, 's100');
    const real = playlists['/p.m3u'];
    await stopped(() => api('PUT', '/api/sources/order', { ids: [backup.id, primary.id] }));
    await sync.syncSource(primary.id);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [primary.id, backup.id] }));
    try {
        playlists['/p.m3u'] = list(NOTICE);
        await sync.syncSource(primary.id);
    } finally { playlists['/p.m3u'] = real; }
    await sync.syncSource(primary.id);
    assert.deepEqual(onScreen(primary.id), ['s100', 's101', 's102']);
    assert.equal(number(primary.id, 's100'), own);
});

test('hiding or showing something while the list is short keeps what is recorded of the rest', async () => {
    const { primary, backup } = await wasMain();
    const hidden = load('services/hiddenChannels.mts'), d = sqlite.getDb();
    const flag = (key, h) => { d.prepare('UPDATE playlist_items SET is_hidden = ? WHERE source_id = ? AND stable_id = ?').run(h, backup.id, key); hidden.capture(d, backup.id); };
    spare = list(NOTICE, entry(9100, 'First', 'Intl'));
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    flag('s9900', 1);
    flag('s9100', 1);
    flag('s9100', 0);
    spare = list(NOTICE, entry(9100, 'First', 'Intl'), entry(9101, 'Second', 'Intl'), entry(9200, 'Something else', 'Other'));
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101'], 'the one hidden in its time as the primary still is');
    flag('s9200', 0);
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101', 's9200'], 'until it is shown');
});

test('a star left again at each import keeps its first date', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const d = sqlite.getDb();
    for (const pos of ['pos_0', 'pos_1', 'pos_2', 'pos_3']) d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', ?)`).run(admin.id, backup.id, pos, `s77${pos.at(-1)}`);
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    const then = Date.now() - 20 * 24 * 3600e3;
    assert.equal(d.prepare('UPDATE lineup_left SET created_at = ?').run(then).changes, 1);
    await sync.syncSource(backup.id);
    assert.deepEqual(q('SELECT user_id AS u, created_at AS at FROM lineup_left'), [{ u: admin.id, at: then }]);
});

test('nothing matched and a short first list: the real list is shown all the same', async () => {
    const { primary, backup } = await lineup([]);
    spare = list(NOTICE);
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9101', 's9200']);
});

test('a former primary that hid nothing shows all its channels when it is put back', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [backup.id, primary.id] }));
    await takesOver(backup, primary);
    assert.deepEqual(onScreen(backup.id), ['s9100']);
    link(backup.id, 's9100', primary.id, '100');
    assert.equal(promotion.preview(primary.id).visibility, 'own');
    await stopped(() => api('PUT', '/api/sources/order', { ids: [primary.id, backup.id] }));
    await sync.syncSource(primary.id);
    assert.deepEqual(onScreen(primary.id), ['s100', 's101', 's102']);
    assert.deepEqual(stars(primary.id), ['s100']);
});

test('a provider that never took over, its list a placeholder, has no lineup of its own', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    spare = list(NOTICE);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [backup.id, primary.id] }));
    await sync.syncSource(backup.id);
    await stopped(() => api('PUT', '/api/sources/order', { ids: [primary.id, backup.id] }));
    await sync.syncSource(primary.id);
    assert.equal(promotion.preview(backup.id).visibility, 'carried');
});

test('a whole group shown while the list is short: its channels that come later are shown too', async () => {
    for (const bulk of [false, true]) {
        const { primary, backup } = await wasMain();
        spare = list(entry(9100, 'First', 'Intl'), entry(9201, 'Another', 'Other'));
        await stopped(() => putFirst(backup));
        await sync.syncSource(backup.id);
        const group = { sourceId: backup.id, itemType: 'group', itemId: 'Other' };
        assert.equal((await api('POST', `/api/channels/show${bulk ? '/bulk' : ''}`, bulk ? { items: [group] } : group)).status, 200);
        spare = list(entry(9100, 'First', 'Intl'), entry(9201, 'Another', 'Other'), entry(9200, 'Something else', 'Other'));
        await sync.syncSource(backup.id);
        assert.deepEqual(onScreen(backup.id), ['s9100', 's9200', 's9201']);
        spare = null;
        await clean();
    }
});

test('a match left from an earlier switch, shown while the list is short, keeps what is recorded of the rest', async () => {
    const { primary, backup } = await wasMain();
    spare = list(entry(9100, 'First', 'Intl'));
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    sqlite.getDb().prepare('INSERT INTO lineup_left (to_source_id, from_source_id, old_key, new_key, show, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(backup.id, primary.id, 's102', 's9300', Date.now());
    spare = list(entry(9100, 'First', 'Intl'), entry(9300, 'Third', 'Late'));
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9300']);
    spare = list(entry(9100, 'First', 'Intl'), entry(9300, 'Third', 'Late'), entry(9200, 'Something else', 'Other'));
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100', 's9300']);
});

test('a star that finds its place taken when its channel comes later keeps the first date', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const d = sqlite.getDb();
    spare = list(entry(9101, 'Second', 'Intl'));
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    const then = Date.now() - 20 * 24 * 3600e3;
    d.prepare('UPDATE lineup_left SET created_at = ?').run(then);
    for (const pos of ['pos_0', 'pos_1', 'pos_2', 'pos_3']) d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', ?)`).run(admin.id, backup.id, pos, `s77${pos.at(-1)}`);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual(q('SELECT user_id AS u, created_at AS at FROM lineup_left'), [{ u: admin.id, at: then }]);
});

// ---- Codex's review of "switch first, delete after": the channels come in first now

test('a backup that was never read is matched before it takes over', async () => {
    const real = { ...playlists }, d = sqlite.getDb();
    const named = (id, name, tvg) => entry(id, name, 'Sport').replace('tvg-id=""', `tvg-id="${tvg}"`);
    playlists['/p.m3u'] = list(named(100, 'Fox Footy', 'FoxFooty.au'), named(101, 'Sky News', 'SkyNews.au'));
    playlists['/b.m3u'] = list(named(9200, 'Something else', 'Else.uk'), named(9100, 'Fox Footy', 'FoxFooty.au'), named(9101, 'Sky News', 'SkyNews.au'));
    const { primary, backup } = await lineup([]);
    for (const t of ['backup_channels', 'channel_links']) d.prepare(`DELETE FROM ${t} WHERE ${t === 'channel_links' ? 'backup_source_id' : 'source_id'} = ?`).run(backup.id);
    const slow = holding('/b.m3u');
    try {
        await putFirst(backup);
        await slow.reached;
        assert.equal(promotion.currentPrimary(), primary.id);
        slow.release();
        await replaced(primary.id);
    } finally { Object.assign(playlists, real); }
    assert.deepEqual([onScreen(backup.id), stars(backup.id), q('SELECT source_id AS s FROM recording_rules')], [['s9100', 's9101'], ['s9100'], [{ s: backup.id }]]);
});

test('until the new channels are in, the old primary shows and an older version finds nothing to act on', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const d = sqlite.getDb();
    const rolesOf = () => q(`SELECT id, json_extract(data, '$.role') AS role FROM app_sources ORDER BY id`);
    const before = rolesOf();
    await stopped(() => putFirst(backup));
    assert.deepEqual([rolesOf(), q('SELECT * FROM provider_promotions')], [before, []]);
    // Its rows as they are written, before it is the primary: on no list, and not numbered.
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id) VALUES (?, ?, 'pos_1', 'live', 'First', 'Intl', 0, 1, 's9100')`).run(`${backup.id}:pos_1`, backup.id);
    load('services/channelNumbers.mts').refreshChannelNumbers();
    assert.deepEqual([onScreen(primary.id), onScreen(backup.id)], [['s100', 's101', 's102'], []]);
    assert.equal(number(backup.id, 's9100'), undefined);
});

test('the old guide and channels stay until the new ones are in, and longer when the new guide cannot be read', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
    await sync.syncSource(primary.id);
    const guide = (id) => q('SELECT COUNT(*) AS n FROM epg_live WHERE source_id = ?', id)[0].n;
    assert.ok(guide(primary.id));
    await db.sources.update(backup.id, { epgUrl: `${providerBase}/none.xml` });
    const slow = holding('/b.m3u');
    await putFirst(backup);
    await slow.reached;
    assert.deepEqual([guide(primary.id) > 0, onScreen(primary.id).length], [true, 3]);
    slow.release();
    await until('it is the primary', () => promotion.currentPrimary() === backup.id && !sync.isSyncingAny());
    assert.deepEqual(guide(primary.id) > 0, true);
    await db.sources.update(backup.id, { epgUrl: `${providerBase}/b.xml` });
    await sync.syncSource(backup.id);
    await replaced(primary.id);
    assert.ok(guide(backup.id));
});

test('a provider that cannot take over within 30 days is given up, and the old one is kept', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    spare = list(NOTICE);
    await stopped(() => putFirst(backup));
    await sync.syncSource(backup.id);
    const since = Date.now() - 31 * 24 * 3600e3;
    sqlite.getDb().prepare('UPDATE provider_switch SET created_at = ?').run(since);
    const cards = async () => (await api('GET', '/api/sources/providers')).body.map(p => [p.role, p.takingOver]);
    assert.deepEqual(await cards(), [['primary', undefined], ['backup', 'failed']]);
    spare = null;
    await sync.syncSource(backup.id);
    assert.deepEqual([promotion.currentPrimary(), stars(primary.id)], [primary.id, ['s100']], 'not any more, unless asked for again');
    await stopped(() => putFirst(backup));
    assert.deepEqual(await cards(), [['primary', undefined], ['backup', 'waiting']]);
    await sync.syncSource(backup.id);
    await replaced(primary.id);
});

const bookings = () => q('SELECT source_id AS s, channel_stable_id AS k, title, status, rule_id AS rule, created_by AS who, pre_buffer_min AS pre, post_buffer_min AS post FROM scheduled_recordings ORDER BY id');

test('an airing set to record on both providers is one booking after the move, and a viewer\'s own stays theirs', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const d = sqlite.getDb();
    const [{ start, end, id }] = q('SELECT id, program_start AS start, program_end AS end FROM scheduled_recordings');
    d.prepare('UPDATE scheduled_recordings SET created_by = ?, pre_buffer_min = 1, post_buffer_min = 20').run(admin.id);
    d.prepare('INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (41, ?, ?, 1)').run('ep:a booking|1', id);
    const add = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at, rule_id, pre_buffer_min, post_buffer_min)
        VALUES (?, ?, 'pos_1', 's9100', 'First', ?, ?, 'scheduled', 1, 42, 5, 5)`);
    const twin = add.run('A BOOKING ', backup.id, start + 5 * 60e3, end).lastInsertRowid;
    add.run('Another', backup.id, start + 5 * 60e3, end);
    await putFirst(backup);
    await replaced(primary.id);
    assert.deepEqual(bookings(), [
        { s: backup.id, k: 's9100', title: 'A BOOKING ', status: 'scheduled', rule: null, who: admin.id, pre: 6, post: 20 },
        { s: backup.id, k: 's9100', title: 'Another', status: 'scheduled', rule: 42, who: null, pre: 5, post: 5 }
    ]);
    assert.deepEqual(q('SELECT schedule_id AS id FROM recording_rule_hits WHERE rule_id = 41'), [{ id: twin }]);
});

test('two bookings of one airing made one by the move: what a viewer chose or changed on either is still kept from the rules', async () => {
    const { scheduled } = load('db/recordingsDb.mts');
    for (const kept of ['chosen', 'changed', 'neither']) {
        const { primary, backup } = await lineup([['s100', '9100']]);
        const d = sqlite.getDb();
        const [{ start, end, id }] = q('SELECT id, program_start AS start, program_end AS end FROM scheduled_recordings');
        d.prepare('UPDATE scheduled_recordings SET rule_id = 41').run();
        const twin = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at, rule_id)
            VALUES ('A booking', ?, 'pos_1', 's9100', 'First', ?, ?, 'scheduled', 1, 42)`).run(backup.id, start, end).lastInsertRowid;
        const made = d.prepare('INSERT OR REPLACE INTO schedule_rule_made (schedule_id, rule_id, changed) VALUES (?, ?, ?)');
        made.run(id, 41, kept === 'changed' ? 1 : 0);
        made.run(twin, 42, 0);
        if (kept === 'chosen') { d.prepare('UPDATE scheduled_recordings SET chosen_at = 7 WHERE id = ?').run(id); d.prepare('UPDATE scheduled_recordings SET chosen_at = 5 WHERE id = ?').run(twin); }
        await putFirst(backup);
        await replaced(primary.id);
        assert.deepEqual(q('SELECT id FROM scheduled_recordings'), [{ id: twin }]);
        assert.equal(scheduled.isKept(twin), kept !== 'neither', kept);
        assert.equal(scheduled.getById(twin).chosen_at, kept === 'chosen' ? 7 : null, 'the later choice');
        await clean();
    }
});

test('#547: two bookings of a Test\'s day made one by the move keep the game it is booked for', async () => {
    for (const its of [null, 'espn:cricket/8048:2']) {
        const { primary, backup } = await lineup([['s100', '9100']]);
        const d = sqlite.getDb(), note = d.prepare('INSERT OR REPLACE INTO schedule_fixture (schedule_id, game_id) VALUES (?, ?)');
        const [{ start, end, id }] = q('SELECT id, program_start AS start, program_end AS end FROM scheduled_recordings');
        const twin = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at)
            VALUES ('A booking', ?, 'pos_1', 's9100', 'First', ?, ?, 'scheduled', 1)`).run(backup.id, start, end).lastInsertRowid;
        note.run(id, 'espn:cricket/8048:1');
        if (its) note.run(twin, its);
        await putFirst(backup);
        await replaced(primary.id);
        assert.deepEqual(q('SELECT id FROM scheduled_recordings'), [{ id: twin }]);
        assert.deepEqual(q('SELECT * FROM schedule_fixture'), [{ schedule_id: twin, game_id: its ?? 'espn:cricket/8048:1' }], 'its own, if it had one');
        await clean();
    }
});

test('#625: two bookings made one by the move keep the game its end follows, at the time of the one that is left', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const d = sqlite.getDb(), [{ start, end, id }] = q('SELECT id, program_start AS start, program_end AS end FROM scheduled_recordings');
    const twin = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at)
        VALUES ('A booking', ?, 'pos_1', 's9100', 'First', ?, ?, 'scheduled', 1)`).run(backup.id, start + 60000, end).lastInsertRowid;
    d.prepare('INSERT INTO schedule_end_game (schedule_id, game_id, start) VALUES (?, ?, ?)').run(id, 'espn:racing/f1:1', start);
    await putFirst(backup);
    await replaced(primary.id);
    assert.deepEqual(q('SELECT id, sport_game_id FROM scheduled_recordings'), [{ id: twin, sport_game_id: null }]);
    assert.deepEqual(q('SELECT * FROM schedule_end_game'), [{ schedule_id: twin, game_id: 'espn:racing/f1:1', start: start + 60000 }]);
    await clean();
});

test('#680: a note of a time the booking no longer has does not keep the valid one out', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const d = sqlite.getDb(), [{ start, end, id }] = q('SELECT id, program_start AS start, program_end AS end FROM scheduled_recordings');
    const twin = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at)
        VALUES ('A booking', ?, 'pos_1', 's9100', 'First', ?, ?, 'scheduled', 1)`).run(backup.id, start + 60000, end).lastInsertRowid;
    const note = d.prepare('INSERT INTO schedule_end_game (schedule_id, game_id, start) VALUES (?, ?, ?)');
    note.run(id, 'espn:racing/f1:1', start); note.run(twin, 'espn:racing/f1:0', start - 3600000);
    await putFirst(backup);
    await replaced(primary.id);
    assert.deepEqual(q('SELECT * FROM schedule_end_game'), [{ schedule_id: twin, game_id: 'espn:racing/f1:1', start: start + 60000 }]);
    await clean();
});

test('what a series rule booked is not booked again after the move: cancelled by hand, or recording already', async () => {
    for (const status of ['cancelled', 'recording']) {
        const { primary, backup } = await lineup([['s101', '9101']]);
        const rules = load('services/recordingRules.mts'), d = sqlite.getDb();
        d.prepare('DELETE FROM scheduled_recordings').run();
        d.prepare(`UPDATE recording_rules SET match = 'Up next'`).run();
        await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
        await sync.syncSource(primary.id);
        await rules.evaluate({ fresh: true });
        assert.deepEqual(bookings().map(b => [b.s, b.title]), [[primary.id, 'Up next']]);
        d.prepare('UPDATE scheduled_recordings SET status = ?').run(status);
        await putFirst(backup);
        await until('it has moved', () => promotion.currentPrimary() === backup.id && !sync.isSyncingAny());
        await rules.evaluate({ fresh: true });
        await rules.evaluate({ fresh: true });
        assert.deepEqual(bookings().map(b => [b.title, b.status]), [['Up next', status]]);
        await clean();
    }
});

test('a provider that a running recording would go on with is not deleted until the recording has ended', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const c = await third();
    await sync.syncSource(c.id);
    const d = sqlite.getDb(), { followMove } = promotion;
    d.prepare(`UPDATE scheduled_recordings SET status = 'recording'`).run();
    const goesOn = () => { const s = followMove(q('SELECT * FROM scheduled_recordings')[0]); return [s.source_id, s.channel_stable_id]; };
    await stopped(() => api('PUT', '/api/sources/order', { ids: [backup.id, c.id, primary.id] }));
    await takesOver(backup, primary);
    assert.deepEqual(goesOn(), [backup.id, 's9100']);
    const refused = await removed(backup.id);
    assert.deepEqual([refused.status, refused.body.code, refused.body.report.recording], [409, 'recording', ['A booking']]);
    assert.deepEqual(goesOn(), [backup.id, 's9100']);
    d.prepare(`UPDATE scheduled_recordings SET status = 'completed'`).run();
    assert.equal((await removed(backup.id)).status, 200);
    assert.deepEqual(q('SELECT * FROM recording_moves'), []);
});

test('a former primary: a channel hidden in one group and shown in another keeps both, whatever its first lists lack', () => {
    const hidden = load('services/hiddenChannels.mts'), d = sqlite.getDb(), src = 77;
    hidden.ensure(d);
    const flags = () => Object.fromEntries(q('SELECT category_id AS c, name, is_hidden AS h FROM playlist_items WHERE source_id = ?', src).map(r => [`${r.c}/${r.name}`, r.h]));
    const show = (group, name, h) => d.prepare('UPDATE playlist_items SET is_hidden = ? WHERE source_id = ? AND category_id = ? AND name = ?').run(h, src, group, name);
    /** A sync's list: every row written shown, then the record applied. */
    const reads = (...rows) => {
        d.prepare('DELETE FROM playlist_items WHERE source_id = ?').run(src);
        rows.forEach(([group, name], i) => d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id) VALUES (?, ?, ?, 'live', ?, ?, 0, ?, ?)`).run(`${src}:pos_${i}`, src, `pos_${i}`, name, group, i, `s${name}`));
        hidden.after(d, src, null);
    };
    const whole = [['X', 'one'], ['Y', 'one'], ['X', 'two'], ['Y', 'three']];
    for (const [short, byHand] of [
        [[['Y', 'one'], ['X', 'two'], ['Y', 'three']], null], // its copy in X is missing
        [[['Y', 'one'], ['Y', 'three']], null], // all of X is
        [[['Y', 'one'], ['Y', 'three']], 'one'] // and it is shown by hand meanwhile
    ]) {
        d.prepare('DELETE FROM hidden_channels').run();
        reads(...whole);
        show('X', 'one', 1);
        hidden.capture(d, src);
        hidden.restore(d, src);
        reads(...short);
        if (byHand) {
            show('Y', byHand, 0);
            hidden.capture(d, src);
            reads(...short);
            assert.equal(flags()['Y/one'], 0, 'it stays as it was put');
        }
        show('Y', 'three', 1); // something else is hidden: the record is written anew
        hidden.capture(d, src);
        reads(...whole);
        assert.deepEqual(flags(), { 'X/one': 1, 'Y/one': 0, 'X/two': 0, 'Y/three': 1 });
    }
    hidden.restore(d, src, false);
});

test('the record of what is hidden is saved with the move, or nothing moves', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const d = sqlite.getDb();
    await stopped(() => putFirst(backup));
    d.exec(`CREATE TRIGGER full BEFORE INSERT ON hidden_channels BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const realError = console.error; console.error = () => {};
    try { await sync.syncSource(backup.id); } finally { console.error = realError; d.exec('DROP TRIGGER full'); }
    assert.deepEqual([promotion.currentPrimary(), stars(primary.id), onScreen(primary.id).length], [primary.id, ['s100'], 3]);
    await sync.syncSource(backup.id);
    assert.deepEqual([stars(backup.id), onScreen(backup.id)], [['s9100'], ['s9100']]);
    await sync.syncSource(backup.id);
    assert.deepEqual(onScreen(backup.id), ['s9100'], 'and stays so');
});

test('an older version finds the guide match a series rule needs, and a choice made there counts', async () => {
    /** What 4.3.1 and before read: the mapping, else the playlist's own id. */
    const older = (src, key) => q('SELECT tvg_id AS t FROM epg_mappings WHERE source_id = ? AND channel_key = ?', src, key)[0]?.t;
    const d = sqlite.getDb();
    const moved = async () => {
        const { primary, backup } = await lineup([['s101', '9101']]);
        await putFirst(backup);
        await replaced(primary.id);
        await until('no sync runs', () => !sync.isSyncingAny());
        return backup.id;
    };
    let id = await moved();
    assert.equal(older(id, 's9101'), 'B.uk');
    assert.deepEqual(epgMapping.listMappings().filter(m => m.sourceId === id).map(m => m.tvgId), ['B.uk'], 'one match, not two');
    // Its own guide id works from now on: an older version must use that.
    spare = withOwnId; guideIds = ['B.uk', 'Second.uk'];
    await sync.syncSource(id);
    assert.deepEqual([older(id, 's9101'), guideOf(id, 's9101')], [undefined, 'Second.uk']);
    guideIds = ['B.uk'];
    await sync.syncSource(id);
    assert.deepEqual([older(id, 's9101'), guideOf(id, 's9101')], ['B.uk', 'B.uk']);
    // Cleared on the older version, then this one again.
    d.prepare('DELETE FROM epg_mappings WHERE source_id = ? AND channel_key = ?').run(id, 's9101');
    epgMapping.reset(); epgMapping.mirror();
    assert.deepEqual([older(id, 's9101'), guideOf(id, 's9101')], [undefined, 'Second.uk']);
    // Set there: as 4.3.1 writes it, over the row that is there.
    await clean();
    spare = null;
    id = await moved();
    d.prepare(`INSERT INTO epg_mappings (source_id, channel_key, tvg_id, updated_at) VALUES (?, 's9101', 'Mine.uk', ?)
        ON CONFLICT(source_id, channel_key) DO UPDATE SET tvg_id = excluded.tvg_id, updated_at = excluded.updated_at, batch = NULL`).run(id, Date.now() + 5);
    epgMapping.reset(); epgMapping.mirror();
    await sync.syncSource(id);
    assert.deepEqual([older(id, 's9101'), guideOf(id, 's9101'), q('SELECT * FROM epg_inherited')], ['Mine.uk', 'Mine.uk', []]);
});

// ---- the second full review: changing the primary on its own

test('a provider disabled or edited while its channels come in does not take over from what was read before', async () => {
    playlists['/moved.m3u'] = list(entry(9100, 'First', 'Intl'), entry(9500, 'Only at the new address', 'Intl'));
    /** The backup is put first, and `change` is made while its list is on the way. */
    const during = async (change) => {
        const { primary, backup } = await lineup([['s100', '9100']]);
        await stopped(() => putFirst(backup));
        const slow = holding('/b.m3u');
        const running = sync.syncSource(backup.id);
        await slow.reached;
        await change(backup);
        slow.release();
        await running;
        return { primary, backup };
    };
    try {
        const off = await during((b) => api('POST', `/api/sources/${b.id}/toggle`));
        assert.deepEqual([promotion.currentPrimary(), waiting(), stars(off.primary.id), onScreen(off.primary.id).length, onScreen(off.backup.id)],
            [off.primary.id, [off.primary.id, off.backup.id], ['s100'], 3, []], 'disabled: nothing has moved');
        await api('POST', `/api/sources/${off.backup.id}/toggle`);
        await replaced(off.primary.id);
        await clean();
        const { primary, backup } = await during((b) => api('PUT', `/api/sources/${b.id}`, { url: `${providerBase}/moved.m3u` }));
        await replaced(primary.id);
        assert.deepEqual([listed(backup.id).map(r => r.k), stars(backup.id)], [['s9100', 's9500'], ['s9100']], 'edited: read again with the new address');
    } finally { delete playlists['/moved.m3u']; }
});

test('a match is waited for while a copy of its channel is still shown, and not once every copy is hidden', async () => {
    const real = playlists['/p.m3u'];
    playlists['/p.m3u'] = list(entry(100, 'Channel A', 'Sport'), entry(101, 'Channel B', 'Sport'), entry(100, 'Channel A', 'Twice'));
    try {
        for (const hidden of [1, 2]) {
            const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
            await stopped(() => putFirst(backup));
            sqlite.getDb().prepare(`UPDATE playlist_items SET is_hidden = 1 WHERE id IN (SELECT id FROM playlist_items WHERE source_id = ? AND stable_id = 's100' LIMIT ?)`).run(primary.id, hidden);
            spare = list(entry(9101, 'Second', 'Intl')); // without it at first
            await sync.syncSource(backup.id);
            await replaced(primary.id);
            spare = null;
            await sync.syncSource(backup.id);
            assert.deepEqual(stars(backup.id), hidden === 1 ? ['s9100'] : []);
            await clean();
        }
    } finally { playlists['/p.m3u'] = real; }
});

test('two showings of one programme in a row stay two bookings, and a running recording takes in its airing on the new channel', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const d = sqlite.getDb(), min = 60e3, now = Math.floor(Date.now() / min) * min;
    d.prepare('DELETE FROM scheduled_recordings').run();
    const add = (src, key, title, from, to, status, post) => d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at, post_buffer_min)
        VALUES (?, ?, 'pos_1', ?, 'x', ?, ?, ?, 1, ?)`).run(title, src, key, now + from * min, now + to * min, status, post).lastInsertRowid;
    const kept = [add(primary.id, 's100', 'News', 60, 70, 'scheduled', 0), add(backup.id, 's9100', 'News', 70, 80, 'scheduled', 0),
        add(primary.id, 's101', 'Match', -30, 60, 'recording', 5)];
    add(backup.id, 's9101', 'Match', -25, 65, 'scheduled', 10); // its guide is five minutes later
    const later = add(backup.id, 's9101', 'Match', 65, 155, 'scheduled', 0);
    await putFirst(backup);
    await replaced(primary.id);
    assert.deepEqual(q('SELECT id, source_id AS s, status, post_buffer_min AS post FROM scheduled_recordings ORDER BY id'), [
        { id: kept[0], s: backup.id, status: 'scheduled', post: 0 }, { id: kept[1], s: backup.id, status: 'scheduled', post: 0 },
        { id: kept[2], s: primary.id, status: 'recording', post: 15 }, { id: later, s: backup.id, status: 'scheduled', post: 0 }]);
});

test('what an older version reads of the guide matches is saved with the move, or nothing moves', async () => {
    const { primary, backup } = await lineup([['s101', '9101']]);
    await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` }); // where the match has its programmes
    await sync.syncSource(primary.id);
    const d = sqlite.getDb(), mirrored = () => q('SELECT tvg_id AS t FROM epg_mappings WHERE source_id = ?', backup.id).map(r => r.t);
    await stopped(() => putFirst(backup));
    d.exec(`CREATE TRIGGER full BEFORE INSERT ON epg_mappings BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const realError = console.error; console.error = () => {};
    try { await sync.syncSource(backup.id); } finally { console.error = realError; d.exec('DROP TRIGGER full'); }
    assert.deepEqual([promotion.currentPrimary(), q('SELECT source_id AS s FROM recording_rules'), q('SELECT * FROM epg_inherited')], [primary.id, [{ s: primary.id }], []]);
    await stopped(() => sync.syncSource(backup.id));
    assert.deepEqual([promotion.currentPrimary(), mirrored()], [backup.id, ['B.uk']]);
    assert.equal(guideOf(backup.id, 's9101'), 'B.uk');
});

test('a running recording goes on with the old provider when the new one drops its channel, and with the new one once it is back', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const engine = load('services/recordingEngine.mts');
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording'`).run();
    const goesOn = async () => (await engine._routeFor(q('SELECT * FROM scheduled_recordings')[0])).candidates[0].url.split('/').pop();
    await putFirst(backup);
    await replaced(primary.id);
    assert.equal(await goesOn(), '9100.ts');
    spare = list(entry(9101, 'Second', 'Intl'), entry(9200, 'Something else', 'Other'));
    await sync.syncSource(backup.id);
    assert.equal(await goesOn(), '100.ts');
    spare = null;
    await sync.syncSource(backup.id);
    assert.equal(await goesOn(), '9100.ts');
});

test('a series rule whose channel is hidden on the new primary waits until it is shown there', async () => {
    const { primary, backup } = await wasMain();
    const d = sqlite.getDb(), ruleOn = () => q('SELECT source_id AS s, channel_stable_id AS k FROM recording_rules');
    // Hidden there in its time as the primary.
    await stopped(() => putFirst(backup));
    await takesOver(backup, primary);
    const flag = (h) => { d.prepare(`UPDATE playlist_items SET is_hidden = ? WHERE source_id = ? AND stable_id = 's9101'`).run(h, backup.id); load('services/hiddenChannels.mts').capture(d, backup.id); };
    flag(1);
    await stopped(() => putFirst(primary));
    await takesOver(primary, backup);
    d.prepare(`UPDATE recording_rules SET source_id = ?, channel_stable_id = 's101'`).run(primary.id); // made there
    for (const [key, stream] of [['s100', '9100'], ['s101', '9101']]) d.prepare(`INSERT OR REPLACE INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
        VALUES (?, ?, ?, ?, 'manual', 'approved', 1, 0, 0)`).run(primary.id, key, backup.id, stream);
    await stopped(() => putFirst(backup));
    await takesOver(backup, primary);
    assert.deepEqual([onScreen(backup.id), ruleOn()], [['s9100'], [{ s: primary.id, k: 's101' }]], 'not moved to where it finds nothing');
    d.prepare('UPDATE lineup_left SET created_at = 1').run(); // however long that takes
    await sync.syncSource(backup.id);
    assert.deepEqual(ruleOn(), [{ s: primary.id, k: 's101' }]);
    flag(0);
    await sync.syncSource(backup.id);
    assert.deepEqual([ruleOn(), q('SELECT * FROM lineup_left')], [[{ s: backup.id, k: 's9101' }], []]);
});

// ---- the independent review: a change of primary is made alone, and the guides change in one write

test('while a sync of every source runs, the change waits its turn, and the links are made after it', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const slow = holding('/p.m3u'), real = sync._links;
    let relinks = 0;
    sync._links = () => ({ ...real.call(sync), relinkAll: async () => { relinks++; } });
    try {
        const batch = sync.syncAll();
        await slow.reached; // the old primary is being read
        const put = putFirst(backup);
        await put;
        await new Promise(r => setTimeout(r, 300));
        assert.equal(promotion.currentPrimary(), primary.id, 'not while the old one is being read');
        slow.release();
        await batch;
        await replaced(primary.id);
        assert.ok(!sync._relinkDeferred, 'nothing waits for a sync that has ended');
        const before = relinks;
        await sync.syncSource(backup.id);
        assert.ok(relinks > before, 'a later relink runs');
    } finally { sync._links = real; }
    assert.deepEqual([stars(backup.id), q('SELECT source_id AS s FROM scheduled_recordings')], [['s9100'], [{ s: backup.id }]]);
});

test('no other source syncs from the reading of the new primary to the change', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    await stopped(() => putFirst(backup));
    const slow = holding('/b.m3u');
    const coming = stopped(() => sync.syncSource(backup.id));
    await slow.reached;
    const real = sync._fetchFeed, asked = [];
    sync._fetchFeed = (o) => { asked.push([o.sourceId, promotion.currentPrimary()]); return real.call(sync, o); };
    try {
        const old = sync.syncSource(primary.id);
        await new Promise(r => setTimeout(r, 200));
        assert.deepEqual(asked, [], 'the old one waits');
        slow.release();
        await Promise.all([coming, old]);
        assert.ok(asked.filter(([id]) => id === primary.id).every(([, main]) => main === backup.id));
    } finally { sync._fetchFeed = real; }
    assert.deepEqual([promotion.currentPrimary(), stars(backup.id)], [backup.id, ['s9100']]);
});

test('the old guide leaves in the write that puts the new one on screen, also when that one is read only at a later try', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    const guide = await db.sources.create({ type: 'epg', name: 'Guide', url: `${providerBase}/b.xml` });
    await sync.syncSource(guide.id); // a guide of its own, which says nothing of the primary's
    await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
    await sync.syncSource(primary.id);
    await db.sources.update(backup.id, { epgUrl: `${providerBase}/none.xml` });
    const shows = () => q(`SELECT DISTINCT source_id AS s FROM epg_live WHERE source_id <> ? ORDER BY s`, guide.id).map(r => r.s);
    await putFirst(backup);
    await replaced(primary.id);
    assert.deepEqual(shows(), [primary.id], 'the new one cannot be read: the old one stays');
    await db.sources.update(backup.id, { epgUrl: `${providerBase}/b.xml` });
    // The guides on screen at each step of the import.
    const seen = [], purge = guideWrite.purgeEpgRows;
    replaceExport(guideWrite, 'purgeEpgRows', (id, ...rest) => { seen.push(shows()); return purge(id, ...rest); });
    try { await stopped(() => sync.syncSource(backup.id)); } finally { replaceExport(guideWrite, 'purgeEpgRows', purge); }
    assert.ok(seen.every(s => s.length === 1), `never both, never none: ${JSON.stringify(seen)}`);
    assert.deepEqual([shows(), q('SELECT COUNT(*) AS n FROM epg_programs WHERE source_id = ?', primary.id)[0].n], [[backup.id], 0]);
});

test('a matching step that fails holds the change: it is not the same as nothing matched', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const real = sync._links, fails = async () => { throw new Error('disk full'); };
    await stopped(() => putFirst(backup));
    sync._links = () => ({ ...real.call(sync), relinkAll: fails, relinkSource: fails });
    sqlite.getDb().prepare('DELETE FROM channel_links').run();
    sqlite.getDb().prepare(`UPDATE provider_switch SET promised = '{}'`).run(); // never read before it was put first
    try { await sync.syncSource(backup.id); } finally { sync._links = real; }
    assert.deepEqual([promotion.currentPrimary(), stars(primary.id), waiting()], [primary.id, ['s100'], [primary.id, backup.id]]);
    assert.match(q(`SELECT error FROM sync_status WHERE source_id = ? AND type = 'all'`, backup.id)[0].error, /could not be matched/);
    link(primary.id, 's100', backup.id, '9100');
    await sync.syncSource(backup.id);
    assert.deepEqual([promotion.currentPrimary(), stars(backup.id)], [backup.id, ['s9100']]);
});

test('what still waits for one primary goes on to the next where its channel is matched, and is counted in the question where not', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101'], ['s102', '9102']]);
    const d = sqlite.getDb(), c = await third();
    await sync.syncSource(c.id);
    // The star's place is taken on the first one; the rule's channel is not in its list.
    spare = list(entry(9100, 'First', 'Intl'), entry(9200, 'Something else', 'Other'));
    for (const pos of ['pos_0', 'pos_1', 'pos_2', 'pos_3']) d.prepare(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', ?)`).run(admin.id, backup.id, pos, `s77${pos.at(-1)}`);
    await stopped(() => putFirst(backup));
    await takesOver(backup, primary);
    assert.deepEqual([stars(backup.id).includes('s9100'), q('SELECT source_id AS s FROM recording_rules')], [false, [{ s: primary.id }]]);
    spare = null;
    const { body } = await api('GET', `/api/sources/${c.id}/promotion-preview`);
    assert.deepEqual(body.waiting, { favourites: 1, seriesRules: 1, schedules: 0 }, 'nothing of it is matched on the third');
    d.prepare('DELETE FROM channel_links WHERE primary_source_id = ?').run(backup.id);
    link(backup.id, 's9100', c.id, '9100');
    assert.deepEqual((await api('GET', `/api/sources/${c.id}/promotion-preview`)).body.waiting, { favourites: 0, seriesRules: 1, schedules: 0 });
    await stopped(() => putFirst(c));
    await takesOver(c, backup);
    assert.deepEqual([stars(c.id), q('SELECT source_id AS s FROM recording_rules')], [['s9100'], [{ s: primary.id }]]);
});

test('the change is made in one short step with 20,000 channels', { skip: process.env.PIGTV_SKIP_PERF === '1' && 'speed budgets are off' }, async () => {
    const { primary, backup } = await lineup([]);
    const d = sqlite.getDb(), CHANNELS = 20000, MATCHED = 3000;
    d.transaction(() => {
        const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id) VALUES (?, ?, ?, 'live', ?, ?, 0, ?, ?)`);
        const listedThere = d.prepare(`INSERT INTO backup_channels (source_id, stream_id, name, listed) VALUES (?, ?, ?, 1)`);
        const match = d.prepare('INSERT INTO epg_mappings (source_id, channel_key, tvg_id, updated_at) VALUES (?, ?, ?, 1)');
        for (let i = 0; i < CHANNELS; i++) {
            item.run(`${primary.id}:x${i}`, primary.id, `x${i}`, `Old ${i}`, `g${i % 200}`, i, `s${50000 + i}`);
            item.run(`${backup.id}:x${i}`, backup.id, `x${i}`, `New ${i}`, `g${i % 200}`, i, `s${90000 + i}`);
            if (i >= MATCHED) continue;
            listedThere.run(backup.id, String(90000 + i), `New ${i}`);
            link(primary.id, `s${50000 + i}`, backup.id, String(90000 + i));
            if (i < 1000) match.run(primary.id, `s${50000 + i}`, 'B.uk');
            if (i < 300) d.prepare(`INSERT INTO recording_rules (kind, match, source_id, channel_item_id, channel_stable_id, channel_name, created_at) VALUES ('series', 'x', ?, 'x', ?, 'x', 1)`).run(primary.id, `s${50000 + i}`);
        }
    })();
    load('services/channelNumbers.mts').refreshChannelNumbers();
    promotion.request([backup.id, primary.id]);
    const took = (work) => { const t = performance.now(); work(); return performance.now() - t; };
    const change = took(() => assert.equal(promotion.arrived(d, backup.id).switched, true));
    const mirror = Math.min(...[1, 2, 3].map(() => took(() => epgMapping.mirror())));
    const list = took(() => assert.ok(epgMapping.listMappings().length >= 1000));
    if (process.env.SHOW) process.stderr.write(`change ${change} mirror ${mirror} list ${list}\n`);
    assert.ok(change < 1000 && mirror < 100 && list < 500, `change ${Math.round(change)} ms, guide matches ${Math.round(mirror)} ms, their list ${Math.round(list)} ms`);
});

test('a match made when the new provider is read again is waited for when its list then fails', async () => {
    const { primary, backup } = await lineup([]);
    const placeholder = list(entry(9900, 'Placeholder', 'Other'), entry(9901, 'Another', 'Other'), entry(9902, 'A third', 'Other'));
    const real = playlists['/b.m3u'], links = sync._links;
    await stopped(() => putFirst(backup));
    let reads = 0;
    playlists['/b.m3u'] = () => (++reads === 1 ? real() : placeholder());
    const relink = async () => { sqlite.getDb().prepare('DELETE FROM channel_links').run(); if (reads === 1) link(primary.id, 's100', backup.id, '9100'); };
    sync._links = () => ({ ...links.call(sync), relinkAll: relink, relinkSource: relink });
    sqlite.getDb().prepare('DELETE FROM backup_channels').run(); // never read
    try {
        await sync.syncSource(backup.id); // matched, then a placeholder where its channels were
        assert.deepEqual([promotion.currentPrimary(), waiting()], [primary.id, [primary.id, backup.id]]);
        await sync.syncSource(backup.id); // the placeholder both times: nothing is matched in it
        assert.deepEqual([promotion.currentPrimary(), stars(primary.id), onScreen(primary.id).length], [primary.id, ['s100'], 3]);
        assert.match(q(`SELECT error FROM sync_status WHERE source_id = ? AND type = 'all'`, backup.id)[0].error, /None of the 1 channels matched/);
        playlists['/b.m3u'] = real; reads = 1;
        await stopped(() => sync.syncSource(backup.id));
        assert.deepEqual([promotion.currentPrimary(), stars(backup.id)], [backup.id, ['s9100']]);
    } finally { playlists['/b.m3u'] = real; sync._links = links; }
});

test('an earlier match moves nothing onto a channel that has its id now', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    playlists['/moved.m3u'] = list(entry(9100, 'Somebody else', 'Intl'), entry(9101, 'Second', 'Intl'));
    const gone = (key) => sqlite.getDb().prepare('DELETE FROM channel_links WHERE primary_key = ?').run(key);
    const real = sync.syncSource;
    try {
        await stopped(() => putFirst(backup));
        gone('s100'); // matched when it was asked for, and not since
        await stopped(() => sync.syncSource(backup.id));
        assert.deepEqual([promotion.currentPrimary(), stars(primary.id), stars(backup.id)], [backup.id, ['s100'], []], 'the id is listed, the match is not');
        await clean();
        // At another address nothing matched before counts, also not what waits after the move.
        const next = await lineup([['s100', '9100'], ['s101', '9101']]);
        await stopped(() => putFirst(next.backup));
        spare = list(entry(9101, 'Second', 'Intl'));
        await stopped(() => sync.syncSource(next.backup.id));
        assert.deepEqual([promotion.currentPrimary(), stars(next.primary.id)], [next.backup.id, ['s100']]);
        sync.syncSource = async () => {};
        await api('PUT', `/api/sources/${next.backup.id}`, { url: `${providerBase}/moved.m3u` });
        sync.syncSource = real;
        await sync.syncSource(next.backup.id);
        assert.deepEqual([listed(next.backup.id).map(r => r.k), stars(next.primary.id), stars(next.backup.id)], [['s9100', 's9101'], ['s100'], []]);
    } finally { sync.syncSource = real; delete playlists['/moved.m3u']; }
});

test('bookings that may be two programmes both stay: another title at the same time, or two channels matched with one', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9100'], ['s102', '9101']]);
    const d = sqlite.getDb(), now = Date.now();
    d.prepare('DELETE FROM scheduled_recordings').run();
    const add = (src, key, title, status, from = 3600e3, game = null) => d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at, sport_game_id)
        VALUES (?, ?, 'pos_1', ?, 'x', ?, ?, ?, 1, ?)`).run(title, src, key, now + from, now + from + 3600e3, status, game);
    add(primary.id, 's100', 'Live football', 'scheduled');
    add(primary.id, 's101', 'Live football', 'scheduled'); // the same words, another channel: another match
    add(backup.id, 's9100', 'Cooking', 'scheduled');
    add(primary.id, 's102', 'A film', 'scheduled', 60e3);
    add(backup.id, 's9101', 'The news', 'recording', 60e3);
    add(primary.id, 's102', 'Home v Away', 'scheduled', 8 * 3600e3, 'g1');
    add(backup.id, 's9101', 'Football: Home - Away', 'scheduled', 8 * 3600e3, 'g1'); // one game, whatever it is called
    await putFirst(backup);
    await replaced(primary.id);
    assert.deepEqual(q('SELECT title AS t, source_id AS s FROM scheduled_recordings ORDER BY id'),
        ['Live football', 'Live football', 'Cooking', 'A film', 'The news', 'Football: Home - Away'].map(t => ({ t, s: backup.id })));
});

test('a series rule moves to a channel with any copy on screen, whichever comes first in the list', async () => {
    const { primary, backup } = await wasMain();
    const d = sqlite.getDb(), real = spare;
    spare = list(entry(9101, 'Second', 'Twice'), entry(9100, 'First', 'Intl'), entry(9101, 'Second', 'Intl'));
    try {
        await stopped(() => putFirst(backup));
        await takesOver(backup, primary);
        d.prepare(`UPDATE playlist_items SET is_hidden = 1 WHERE source_id = ? AND category_id = 'Twice'`).run(backup.id);
        assert.equal(d.prepare(`UPDATE playlist_items SET is_hidden = 0 WHERE source_id = ? AND category_id = 'Intl'`).run(backup.id).changes, 2);
        load('services/hiddenChannels.mts').capture(d, backup.id);
        await stopped(() => putFirst(primary));
        await takesOver(primary, backup);
        d.prepare(`UPDATE recording_rules SET source_id = ?, channel_stable_id = 's101'`).run(primary.id);
        d.prepare('DELETE FROM channel_links').run();
        for (const [key, stream] of [['s100', '9100'], ['s101', '9101']]) link(primary.id, key, backup.id, stream);
        await stopped(() => putFirst(backup));
        await takesOver(backup, primary);
        assert.deepEqual(q(`SELECT is_hidden AS h FROM playlist_items WHERE source_id = ? AND stable_id = 's9101' ORDER BY sort_order`, backup.id), [{ h: 1 }, { h: 0 }]);
        assert.deepEqual(q('SELECT source_id AS s, channel_stable_id AS k FROM recording_rules'), [{ s: backup.id, k: 's9101' }]);
    } finally { spare = real; }
});

test('an airing recorded or cancelled on the old provider is not booked again when the new guide knows its episode', async () => {
    for (const status of ['recording', 'cancelled', 'cancelled after the move']) {
        const { primary, backup } = await lineup([['s101', '9101']]);
        const rules = load('services/recordingRules.mts'), d = sqlite.getDb();
        d.prepare('DELETE FROM scheduled_recordings').run();
        d.prepare(`UPDATE recording_rules SET match = 'Up next'`).run();
        await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
        await sync.syncSource(primary.id);
        await rules.evaluate({ fresh: true });
        assert.deepEqual(bookings().map(b => [b.s, b.title]), [[primary.id, 'Up next']]);
        d.prepare('UPDATE scheduled_recordings SET status = ?').run(status === 'cancelled' ? status : 'recording');
        episodes = '<episode-num system="onscreen">S1E2</episode-num>';
        await putFirst(backup);
        await until('it has moved', () => promotion.currentPrimary() === backup.id && !sync.isSyncingAny());
        assert.match(q('SELECT data FROM epg_live WHERE title = ? LIMIT 1', 'Up next')[0].data, /S1E2/);
        if (status === 'cancelled after the move') d.prepare(`UPDATE scheduled_recordings SET status = 'cancelled'`).run();
        await sync.syncSource(backup.id);
        d.prepare('DELETE FROM recording_rule_hits').run(); // only the booking itself says so
        await rules.evaluate({ fresh: true });
        await rules.evaluate({ fresh: true });
        assert.deepEqual(bookings().map(b => [b.title, b.status]), [['Up next', status.split(' ')[0]]], status);
        episodes = '';
        await clean();
    }
});

test('a running recording can go on with the provider it ran on when the new one cannot play the channel', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    const engine = load('services/recordingEngine.mts'), routing = load('services/providerRouting.mts');
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording'`).run();
    const route = async () => (await engine._routeFor(q('SELECT * FROM scheduled_recordings')[0])).candidates;
    const files = async () => (await route()).map(c => c.url.split('/').pop());
    await putFirst(backup);
    await replaced(primary.id);
    sqlite.getDb().prepare('DELETE FROM channel_links').run(); // no link back
    assert.deepEqual(await files(), ['9100.ts', '100.ts']);
    const [there, here] = await route(), later = Date.now() + 1000;
    routing.noteFailure(there, 's9100');
    assert.deepEqual(await files(), ['100.ts', '9100.ts'], 'what failed is tried last');
    routing.noteFailure(here, 's9100', later);
    assert.deepEqual(await files(), ['9100.ts', '100.ts'], 'both failed: the one longest ago first');
});

test('the guide matches an older version reads change with the guide, not after it', async () => {
    const { primary, backup } = await lineup([['s101', '9101']]);
    await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
    await sync.syncSource(primary.id);
    spare = withOwnId; // the new one's own guide id, with programmes only in its own guide
    await stopped(() => putFirst(backup));
    guideIds = ['Second.uk'];
    const slow = holding('/b.xml'), real = sync.mirrorGuideMatches;
    const inOldTable = () => q('SELECT tvg_id AS t FROM epg_mappings WHERE source_id = ?', backup.id).map(r => r.t);
    sync.mirrorGuideMatches = () => {}; // stopped right after the guide is in
    try {
        const running = stopped(() => sync.syncSource(backup.id));
        await slow.reached;
        assert.deepEqual([promotion.currentPrimary(), inOldTable()], [backup.id, ['B.uk']], 'the old guide is on screen');
        slow.release();
        await running;
        assert.deepEqual([guideOf(backup.id, 's9101'), inOldTable()], ['Second.uk', []]);
    } finally { sync.mirrorGuideMatches = real; }
});

test('a guide source of its own takes the old guide\'s place in one write, when the new provider has no guide', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
    await db.sources.update(backup.id, { epgUrl: null });
    await sync.syncSource(primary.id);
    const guide = await db.sources.create({ type: 'epg', name: 'A guide', url: `${providerBase}/b.xml` });
    await stopped(() => putFirst(backup));
    await takesOver(backup, primary);
    const shown = () => q('SELECT DISTINCT source_id AS s FROM epg_live').map(r => r.s);
    assert.deepEqual(shown(), [primary.id], 'the old one stays while there is no other');
    const real = guideWrite.purgeEpgRows, seen = [];
    replaceExport(guideWrite, 'purgeEpgRows', async (...args) => { seen.push(shown()); return real(...args); });
    try { await sync.syncSource(guide.id); } finally { replaceExport(guideWrite, 'purgeEpgRows', real); }
    assert.ok(seen.length > 1 && seen.every(s => s.length === 1), `never both, never none: ${JSON.stringify(seen)}`);
    assert.deepEqual([shown(), q('SELECT 1 FROM epg_programs WHERE source_id = ?', primary.id)], [[guide.id], []]);
});

test('an Xtream provider is the primary, and the others sync again, before its guide is read', async () => {
    const { primary } = await lineup([]);
    const real = sync._xtream;
    sync._xtream = () => ({ getLiveCategories: async () => [{ category_id: '1', category_name: 'Intl' }], getXmltvUrl: () => `${providerBase}/b.xml`,
        getLiveStreams: async () => [{ stream_id: 9100, name: 'First', category_id: '1' }, { stream_id: 9101, name: 'Second', category_id: '1' }] });
    try {
        const x = await db.sources.create({ type: 'xtream', name: 'Codes', url: 'http://x.invalid', username: 'u', password: 'p', role: 'backup', priority: 2 });
        await sync.syncSource(x.id);
        link(primary.id, 's100', x.id, '9100');
        await stopped(() => putFirst(x));
        const slow = holding('/b.xml');
        const running = stopped(() => sync.syncSource(x.id));
        await slow.reached;
        assert.deepEqual([promotion.currentPrimary(), stars(x.id), q('SELECT 1 FROM backup_channels WHERE source_id = ?', x.id)], [x.id, ['s9100'], []]);
        const other = await Promise.race([sync.syncSource(primary.id).then(() => 'synced'), new Promise(r => setTimeout(() => r('it waits'), 3000))]);
        assert.equal(other, 'synced');
        slow.release();
        await running;
        assert.deepEqual(q('SELECT DISTINCT source_id AS s FROM epg_live'), [{ s: x.id }]);
    } finally { sync._xtream = real; }
});

test('a provider disabled while it waits for the others to finish is not read', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    await stopped(() => putFirst(backup));
    const slow = holding('/p.m3u'), real = sync._fetchFeed, asked = [];
    const old = sync.syncSource(primary.id);
    await slow.reached;
    sync._fetchFeed = (o) => { asked.push(o.sourceId); return real.call(sync, o); };
    try {
        const coming = sync.syncSource(backup.id);
        await new Promise(r => setTimeout(r, 100));
        await api('POST', `/api/sources/${backup.id}/toggle`);
        slow.release();
        await Promise.all([old, coming]);
        assert.deepEqual([asked, promotion.currentPrimary(), waiting()], [[], primary.id, [primary.id, backup.id]]);
        assert.match(q(`SELECT error FROM sync_status WHERE source_id = ? AND type = 'all'`, backup.id)[0].error, /disabled/);
    } finally { sync._fetchFeed = real; }
});

test('syncs asked for while another provider takes over are one, with the most any of them asked for, and each ends when it has run', async () => {
    const { primary, backup } = await lineup([['s100', '9100']]);
    await stopped(() => putFirst(backup));
    const slow = holding('/b.m3u'), real = sync._syncSource, ran = [];
    const coming = stopped(() => sync.syncSource(backup.id));
    await slow.reached;
    let ended = 0;
    sync._syncSource = async function (id, options) { const n = ran.push([id, !!options.ifChanged, !!options.acceptSmaller]); await real.call(this, id, options); ran[n - 1].push('ended'); };
    try {
        const asks = [sync.syncSource(primary.id, { ifChanged: true }), sync.syncSource(primary.id, { acceptSmaller: true }), sync.syncWithRetry(primary.id, 0, { ifChanged: true })]
            .map(p => p.then(() => { ended++; assert.equal(ran[0]?.[3], 'ended', 'not before it ran'); }));
        await new Promise(r => setTimeout(r, 100));
        assert.deepEqual([ran, ended], [[], 0]);
        slow.release();
        await Promise.all([coming, ...asks]);
        assert.deepEqual(ran, [[primary.id, false, true, 'ended']]);
    } finally { sync._syncSource = real; }
});

test('a channel that has the id of the one that was matched, under another name, is another channel: the match waits', async () => {
    const other = list(entry(9100, 'Somebody else', 'Intl'), entry(9101, 'Second', 'Intl'));
    const real = playlists['/b.m3u'];
    const place = (b) => [promotion.currentPrimary() === b.id, stars(b.id)]; // the old provider keeps its own star too
    // It is there at the first of the two reads that make it the primary, and another has its id at the second.
    let { backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    let reads = 0;
    playlists['/b.m3u'] = () => (++reads === 1 ? real() : other());
    try {
        await stopped(() => putFirst(backup));
        await stopped(() => sync.syncSource(backup.id));
        assert.deepEqual(place(backup), [true, []]);
        assert.equal(q(`SELECT is_hidden AS h FROM playlist_items WHERE source_id = ? AND stable_id = 's9100'`, backup.id)[0].h, 1, 'nor is it shown');
        playlists['/b.m3u'] = real;
        await sync.syncSource(backup.id);
        assert.deepEqual(place(backup), [true, ['s9100']], 'it is back');
        await clean();
        // It is missing at first, and another has its id later.
        ({ backup } = await lineup([['s100', '9100'], ['s101', '9101']]));
        await stopped(() => putFirst(backup));
        playlists['/b.m3u'] = list(entry(9101, 'Second', 'Intl'));
        await stopped(() => sync.syncSource(backup.id));
        playlists['/b.m3u'] = other;
        await sync.syncSource(backup.id);
        assert.deepEqual(place(backup), [true, []]);
        playlists['/b.m3u'] = real;
        await sync.syncSource(backup.id);
        assert.deepEqual(place(backup), [true, ['s9100']]);
    } finally { playlists['/b.m3u'] = real; }
});

test('a booking takes in one other at most, and never another episode', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9100'], ['s102', '9101']]);
    const d = sqlite.getDb(), now = Date.now();
    d.prepare('DELETE FROM scheduled_recordings').run();
    const add = (src, key, title, status, from, episode) => {
        const id = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at)
            VALUES (?, ?, 'pos_1', ?, 'x', ?, ?, ?, 1)`).run(title, src, key, now + from, now + from + 3600e3, status).lastInsertRowid;
        if (episode) d.prepare('INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, 1)').run(id, `ep:${title}|${episode}`, id);
        return id;
    };
    const gone = [], kept = [];
    gone.push(add(primary.id, 's100', 'Live football', 'scheduled', 3600e3));
    kept.push(add(primary.id, 's101', 'Live football', 'scheduled', 3600e3), add(backup.id, 's9100', 'Live football', 'scheduled', 3600e3));
    gone.push(add(primary.id, 's100', 'Cricket', 'scheduled', 60e3));
    kept.push(add(primary.id, 's101', 'Cricket', 'scheduled', 60e3), add(backup.id, 's9100', 'Cricket', 'recording', 60e3)); // one running there
    kept.push(add(primary.id, 's102', 'A series', 'scheduled', 7 * 3600e3, 's1e1'), add(backup.id, 's9101', 'A series', 'scheduled', 7 * 3600e3, 's1e2'));
    gone.push(add(primary.id, 's102', 'A series', 'scheduled', 9 * 3600e3, 's1e3'));
    kept.push(add(backup.id, 's9101', 'A series', 'scheduled', 9 * 3600e3, 's1e3'));
    await putFirst(backup);
    await replaced(primary.id);
    assert.deepEqual(q('SELECT id FROM scheduled_recordings ORDER BY id').map(r => r.id), kept);
});

test('the short programme after the one recorded before the move is booked, whether the new guide knows episodes or not', async () => {
    for (const known of [true, false]) {
        const { primary, backup } = await lineup([['s101', '9101']]);
        const rules = load('services/recordingRules.mts'), d = sqlite.getDb(), min = 60e3, now = Date.now();
        d.prepare('DELETE FROM scheduled_recordings').run();
        d.prepare(`UPDATE recording_rules SET match = 'Short'`).run();
        const id = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, created_at, rule_id)
            VALUES ('Short', ?, 'pos_2', 's101', 'Channel B', ?, ?, 'recording', 1, (SELECT id FROM recording_rules))`).run(primary.id, now - 5 * min, now + 5 * min).lastInsertRowid;
        await putFirst(backup);
        await replaced(primary.id);
        const gen = q('SELECT active_gen AS g FROM epg_state WHERE source_id = ?', backup.id)[0].g;
        const add = (from, to, episode) => d.prepare(`INSERT INTO epg_programs (source_id, channel_id, title, start_time, end_time, gen, flags, data) VALUES (?, 'B.uk', 'Short', ?, ?, ?, 0, ?)`)
            .run(backup.id, now + from * min, now + to * min, gen, JSON.stringify(known ? { ep: episode } : {}));
        add(-5, 5, 'S1E1'); add(5, 15, 'S1E2');
        await rules.evaluate({ fresh: true });
        await rules.evaluate({ fresh: true });
        assert.deepEqual(q('SELECT id, source_id AS s, status, program_start AS at FROM scheduled_recordings ORDER BY id').map(r => [r.id === id, r.s, r.status, Math.round((r.at - now) / min)]),
            [[true, primary.id, 'recording', -5], [false, backup.id, 'scheduled', 5]], `episodes: ${known}`);
        await clean();
    }
});

test('the guide matches an older version reads change with an old guide that is removed, too', async () => {
    const { primary, backup } = await lineup([['s101', '9101']]);
    await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
    await sync.syncSource(primary.id);
    // The new one has no guide of its own: a guide source is on already, with its channel's own guide id.
    spare = withOwnId;
    await db.sources.update(backup.id, { epgUrl: null });
    const own = xmltv('Second.uk');
    playlists['/own.xml'] = () => own;
    const guide = await db.sources.create({ type: 'epg', name: 'A guide', url: `${providerBase}/own.xml` });
    const inOldTable = () => q('SELECT tvg_id AS t FROM epg_mappings WHERE source_id = ? AND mirrored IS NOT NULL', backup.id).map(r => r.t);
    const inherit = (id, place) => sqlite.getDb().prepare('INSERT OR REPLACE INTO epg_inherited (source_id, channel_key, tvg_id, place, updated_at) VALUES (?, ?, ?, ?, 1)').run(backup.id, 's9101', id, place);
    try {
        await stopped(() => putFirst(backup));
        await stopped(() => sync.syncSource(backup.id));
        spare = null; // without the guide id now
        await stopped(() => sync.syncSource(backup.id));
        inherit('B.uk', 0); inherit('Second.uk', 1); // the first only in the old provider's guide, the next in the guide source
        sync.mirrorGuideMatches();
        await sync.syncSource(guide.id);
        // Both guides on, as when the guide source was there first.
        sqlite.getDb().prepare(`INSERT INTO epg_programs (source_id, channel_id, title, start_time, end_time, gen, flags) VALUES (?, 'B.uk', 'On now', ?, ?, 1, 0)`).run(primary.id, Date.now() - 600e3, Date.now() + 3600e3);
        sqlite.getDb().prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, 1)').run(primary.id);
        epgMapping.reset(); sync.mirrorGuideMatches();
        assert.deepEqual(inOldTable(), ['B.uk']);
        const real = guideWrite.purgeEpgRows;
        let then;
        replaceExport(guideWrite, 'purgeEpgRows', async (...args) => { then ??= inOldTable(); return real(...args); }); // stopped right after it is off
        try { await guideWrite.dropGuide(primary.id); } finally { replaceExport(guideWrite, 'purgeEpgRows', real); }
        assert.deepEqual(then, ['Second.uk']);
    } finally { delete playlists['/own.xml']; }
});

test('the old primary after a move: nothing is on it alone, also when a favourite is taken off on the new one and nothing is matched any more', async () => {
    const { primary, backup } = await lineup([['s100', '9100'], ['s101', '9101']]);
    await stopped(() => putFirst(backup));
    await takesOver(backup, primary);
    const preview = async (id) => (await api('GET', `/api/sources/${id}/delete-preview`)).body;
    sqlite.getDb().prepare('DELETE FROM channel_links').run();
    sqlite.getDb().prepare('DELETE FROM favorites WHERE source_id = ?').run(backup.id);
    const report = await preview(primary.id);
    assert.deepEqual([stars(primary.id), report.favourites.count, report.unsure], [['s100'], 0, false]);
    // The primary again: what it noted then says nothing about the next move.
    link(backup.id, 's9100', primary.id, '100');
    await stopped(() => putFirst(primary));
    await takesOver(primary, backup);
    sqlite.getDb().prepare('DELETE FROM channel_links').run();
    assert.equal((await preview(primary.id)).favourites.count, 1, 'the primary has it');
    assert.equal(promotion.starsMoved(sqlite.getDb(), primary.id), null, 'an older version that moves on from here leaves no wrong note');
    link(primary.id, 's102', backup.id, '9200');
    await stopped(() => putFirst(backup));
    await takesOver(backup, primary);
    assert.deepEqual((await preview(primary.id)).favourites.count, 1, 'it had no match this time');
});

// #595 (Codex): a sync of the main provider takes the last one's guide off, then removes it. Deleted meanwhile, it leaves that one the main provider again.
for (const [when, reading] of [['has its new guide', false], ['is still reading its new guide', true]]) {
    test(`the main provider deleted while it removes an old guide: the backup that takes its place, and ${when}, keeps it`, async () => {
        const { primary, backup } = await lineup([]);
        await db.sources.update(primary.id, { epgUrl: `${providerBase}/b.xml` });
        sqlite.getDb().prepare(`INSERT INTO epg_programs (source_id, channel_id, title, start_time, end_time, gen) VALUES (?, 'B.uk', 'Old', 1, 2, 0)`).run(backup.id);
        const purge = guideWrite.purgeEpgRows, parse = sync._parseGuide;
        let deleted = false, resume, half;
        const go = new Promise(r => { resume = r; }), written = new Promise(r => { half = r; });
        const inPlace = () => promotion.currentPrimary() === backup.id && !sync.isSyncing(backup.id) && q('SELECT 1 FROM epg_live WHERE source_id = ?', backup.id).length > 0;
        replaceExport(guideWrite, 'purgeEpgRows', async (id, ...rest) => {
            if (!deleted && id === primary.id && q('SELECT active_gen AS g FROM epg_state WHERE source_id = ?', backup.id)[0]?.g === -1) {
                deleted = true;
                if (reading) sync._parseGuide = async function* (...args) { for await (const b of parse.apply(sync, args)) { yield b; half(); await go; } }; // what it has read is written, and it waits
                await removed(primary.id);
                await (reading ? written : until('the backup has taken its place, with its guide', inPlace));
            }
            return purge(id, ...rest);
        });
        try {
            await sync.syncSource(primary.id);
            assert.ok(deleted);
            resume();
            await until('the backup has taken its place', () => promotion.currentPrimary() === backup.id && !sync.isSyncingAny());
        } finally { resume(); sync._parseGuide = parse; replaceExport(guideWrite, 'purgeEpgRows', purge); }
        assert.deepEqual(q('SELECT title FROM epg_live WHERE source_id = ? ORDER BY start_time', backup.id).map(r => r.title), ['On now', 'Up next']);
        assert.deepEqual(q(`SELECT 1 FROM epg_programs WHERE title = 'Old'`), [], 'the old one is gone all the same');
    });
}
