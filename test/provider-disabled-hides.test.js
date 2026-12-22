const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// Mark, 21 Dec: disabling the main provider takes its channels out of the guide, the lists, search and sport until it is
// enabled again; favourites, numbers and hidden choices are kept, so everything is back at once. Before this the switch
// only stopped the syncs: every channel stayed listed.
const sandbox = serverSandbox('provider-off');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.env.PIGTV_DB_BACKUPS = '0';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;

const PLAYLIST = '#EXTM3U\n' + [['ent.au', 'Entertainment', 'Entertainment One', 1], ['espn.au', 'Sport', 'ESPN', 2], ['hid', 'Sport', 'Hidden HD', 3]]
    .map(([tvg, group, name, id]) => `#EXTINF:-1 tvg-id="${tvg}" group-title="${group}",${name}\nhttp://provider.invalid/live/u/p/${id}.ts`).join('\n') + '\n';
const originalFetch = global.fetch;
let server, base, token, source, answers = PLAYLIST;

const call = async (method, route, body) => {
    const r = await originalFetch(`${base}${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
};
const get = async route => { const r = await call('GET', route); assert.equal(r.status, 200, `${route}: ${JSON.stringify(r.body)}`); return r.body; };
/** What each list shows, by channel name (and number). */
const lists = async () => ({
    guide: (await get('/api/library/guide?limit=50')).channels.map(c => [c.name, c.number]),
    channels: (await get('/api/library/channels')).channels.map(c => [c.name, c.number, c.favourite]),
    categories: (await get('/api/library/categories')).map(c => c.name),
    favourites: (await get('/api/library/favourites')).map(c => c.name),
    search: (await get('/api/library/search?q=espn')).channels.map(c => c.name),
    lineup: ((l) => (Array.isArray(l) ? l : l.channels))(await get('/api/lineup')).map(c => [c.name, c.number]),
    sport: (await get('/api/sports/events?hours=24')).events.map(e => e.title)
});

before(async () => {
    token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://provider.invalid/list.m3u' });
    global.fetch = async (url, init) => (String(url).includes('provider.invalid') ? (answers ? new Response(answers) : new Response('', { status: 503 })) : originalFetch(url, init));
    await sync.syncSource(source.id);
    const d = sqlite.getDb(), now = Date.now();
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data, gen)
        VALUES ('espn.au', 99, ?, ?, 'NBA: Lakers v Celtics', '["Basketball"]', NULL, NULL, 0)`).run(now - 600e3, now + 7200e3);
    const app = express();
    app.use(express.json());
    for (const r of ['library', 'channels', 'sources', 'lineup', 'favorites', 'sports']) app.use(`/api/${r}`, auth.requireAuth, load(`routes/${r}.mts`).default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
    const hid = d.prepare(`SELECT item_id FROM playlist_items WHERE name = 'Hidden HD'`).get().item_id;
    assert.equal((await call('POST', '/api/channels/hide', { sourceId: source.id, itemType: 'channel', itemId: hid })).status, 200);
    const espn = (await get('/api/library/channels')).channels.find(c => c.name === 'ESPN');
    assert.equal((await call('POST', '/api/favorites', { sourceId: source.id, itemId: espn.id, itemType: 'channel' })).status, 200);
});
after(async () => {
    global.fetch = originalFetch;
    load('services/sportsEvents.mts').shutdown();
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

test('a disabled provider\'s channels leave every list, and all of it is back when it is enabled', async () => {
    const shown = await lists();
    assert.deepEqual(shown.guide.map(([n]) => n), ['Entertainment One', 'ESPN']);
    assert.deepEqual([shown.favourites, shown.search, shown.sport.length], [['ESPN'], ['ESPN'], 1]);
    const version = (await get('/api/library/guide/version')).version;

    assert.equal((await call('POST', `/api/sources/${source.id}/toggle`)).body.enabled, false);
    assert.notEqual((await get('/api/library/guide/version')).version, version, 'the apps are told to look again');
    assert.deepEqual((await get('/api/sports/events?hours=24')).events, [], 'also the first Sport answer, never the list from before');
    assert.deepEqual(await lists(), { guide: [], channels: [], categories: [], favourites: [], search: [], lineup: [], sport: [] });

    // Its numbers are neither given to another channel nor released while it is off, however long.
    const { assignChannelNumbers, RESERVE_MS } = load('services/channelNumbers.mts');
    const later = Date.now() + 2 * RESERVE_MS;
    assert.equal(assignChannelNumbers({ now: later }).released, 1, 'only Hidden HD, which the admin hid');
    assert.equal(assignChannelNumbers({ now: later + 1 }).assigned, 0);

    // Back at once from what is stored, also when the provider does not answer yet.
    answers = null;
    const off = (await get('/api/library/guide/version')).version;
    assert.equal((await call('POST', `/api/sources/${source.id}/toggle`)).body.enabled, true);
    assert.notEqual((await get('/api/library/guide/version')).version, off);
    assert.deepEqual(await lists(), shown, 'the first answers, Sport included');
});

test('what is booked on a disabled provider stays booked, with its backups, and a series rule books nothing new', async () => {
    const d = sqlite.getDb(), now = Date.now(), H = 3600e3;
    const { scheduled } = load('db/recordingsDb.mts');
    const rules = load('services/recordingRules.mts');
    const airing = (days) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data, gen)
        VALUES ('ent.au', 99, ?, ?, 'Quiz Night', NULL, 0, NULL, 0)`).run(now + days * 24 * H, now + days * 24 * H + H);
    const pending = () => scheduled.listUpcoming().map(s => [s.title, s.status]);
    const bookings = async () => (await get(`/api/sources/${source.id}/disable-preview`)).bookings;

    answers = PLAYLIST.replaceAll('/u/p/', '/b/b/');
    const backup = await db.sources.create({ type: 'm3u', name: 'Spare', url: 'http://provider.invalid/spare.m3u', role: 'backup' });
    await sync.syncSource(backup.id);
    const links = load('services/channelLinks.mts');
    await links.relinkSource(backup.id);
    const linked = () => d.prepare(`SELECT primary_key FROM channel_links WHERE backup_source_id = ? AND status IN ('auto', 'pending') ORDER BY 1`).all(backup.id).length;
    const before = linked();
    assert.ok(before > 0, 'the backup is linked');

    assert.equal(await bookings(), 0);
    airing(1);
    const ent = (await get('/api/library/channels')).channels.find(c => c.name === 'Entertainment One');
    assert.ok(rules.create({ kind: 'series', match: 'Quiz Night', sourceId: source.id, channelId: ent.id }, 1).rule);
    await rules.evaluate({ fresh: true });
    assert.deepEqual(pending(), [['Quiz Night', 'scheduled']]);
    assert.equal(await bookings(), 1, 'the number the warning gives');
    // a game in overtime: past its guide end, still recording
    const extra = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_name, program_start, program_end, pre_buffer_min, post_buffer_min, status, created_at)
        VALUES ('Overtime', ?, ?, 'Entertainment One', ?, ?, 0, 0, 'recording', 1)`).run(source.id, ent.id, now - 4 * H, now - H).lastInsertRowid;
    assert.equal(await bookings(), 2);
    d.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(extra);

    await call('POST', `/api/sources/${source.id}/toggle`);
    airing(2);
    await rules.evaluate({ fresh: true });
    await links.relinkSource(backup.id);
    assert.deepEqual(pending(), [['Quiz Night', 'scheduled']], 'the booking stands and nothing new is booked');
    assert.equal(scheduled.findDueToStart(now + 25 * H).length, 1, 'the recorder still starts it');
    assert.equal(linked(), before, 'a sync of the backup keeps the links the booking may need');

    await call('POST', `/api/sources/${source.id}/toggle`);
    await rules.evaluate({ fresh: true });
    assert.equal(pending().length, 2, 'enabled again: the rule books what it held back');
    assert.equal((await call('GET', '/api/sources/9999/disable-preview')).status, 404);
});

test('a number held by a disabled provider\'s channel cannot be given to another channel', async () => {
    answers = PLAYLIST.replace(/provider\.invalid\/live\/u\/p\/(\d)/g, 'provider.invalid/live/u/p/9$1').replace('Entertainment One', 'Other One');
    const other = await db.sources.create({ type: 'm3u', name: 'Second', url: 'http://provider.invalid/second.m3u' });
    await sync.syncSource(other.id);
    const held = (await lists()).lineup.find(([n]) => n === 'Entertainment One')[1];
    await call('POST', `/api/sources/${source.id}/toggle`);
    const mine = (await get('/api/library/channels')).channels.find(c => c.name === 'Other One');
    const put = await call('PUT', '/api/lineup/numbers', { numbers: [{ sourceId: mine.sourceId, id: mine.id, number: held }] });
    assert.deepEqual([put.status, put.body.error], [400, `Duplicate number ${held}`]);
});

test('Sport never answers with the list from before a provider was switched: not when the rebuild fails, nor when it is switched during a build', async () => {
    const sport = load('services/sportsEvents.mts');
    const d = sqlite.getDb();
    const turn = (on) => d.prepare(`UPDATE app_sources SET data = json_set(data, '$.enabled', json(?))`).run(on ? 'true' : 'false');
    const titles = async (decorateChannels = () => {}) => (await sport.eventsFor({ hours: 24, decorateChannels })).events.map(e => e.title);
    turn(true);
    const shown = await titles();
    assert.equal(shown.length, 1);

    turn(false);
    await assert.rejects(titles(() => { throw new Error('no build'); }).then(t => { if (t.length) return t; throw new Error('empty'); }), 'the channels of a disabled provider are not answered');
    turn(true);
    assert.deepEqual(await titles(), shown);

    sport.reset();
    let calls = 0;
    assert.deepEqual(await titles(() => { if (!calls++) turn(false); }), [], 'switched off while the list was built');

    // Switched on again with a failing build: the list from before lacks its channels, but shows none it must not.
    turn(true);
    assert.deepEqual(await titles(() => { throw new Error('no build'); }), []);

    // On when the queued build reads the channels, off when it was asked for and again when it ends.
    turn(true);
    sport.reset();
    let second = null, n = 0;
    await titles(() => {
        n++;
        if (n === 1) { turn(false); second = titles(() => { if (n++ === 1) turn(false); }); turn(true); }
    });
    assert.deepEqual(await second, []);
    turn(true);
});

test('two Sport lists that were never published have different ETags', async () => {
    const sport = load('services/sportsEvents.mts');
    const now = Date.now();
    const tag = async (title) => {
        sport._useBuilt({ from: now - 3600e3, events: title ? [{ id: title, kind: 'event', title, league: 'NBA', aliases: [], start: now - 3600e3, end: now + 3600e3, channels: [], airingTimes: {} }] : [] });
        return (await sport.eventsResponse({ hours: 24, now })).etag;
    };
    assert.notEqual(await tag('Lakers v Celtics'), await tag(null));
    sport.reset();
});

test('Sport is built again when another provider is made the main one, not a quarter of an hour later', async () => {
    const sport = load('services/sportsEvents.mts'), d = sqlite.getDb();
    const role = (r, id) => d.prepare(`UPDATE app_sources SET data = json_set(data, '$.enabled', json('true'), '$.role', ?) WHERE id = ?`).run(r, id);
    const from = async () => [...new Set((await sport.eventsFor({ hours: 24, decorateChannels: () => {} })).events.flatMap(e => e.channels.map(c => c.sourceId)))];
    const other = d.prepare('SELECT DISTINCT source_id AS id FROM playlist_items WHERE source_id <> ?').get(source.id).id;
    role('primary', source.id); role('backup', other);
    sport.reset();
    assert.deepEqual(await from(), [source.id]);
    const spare = d.prepare(`INSERT INTO app_sources (data) VALUES ('{"type":"m3u","name":"New","role":"backup","enabled":true}')`).run().lastInsertRowid;
    const failing = await sport.eventsFor({ hours: 24, decorateChannels: () => { throw new Error('no build'); } });
    assert.equal(failing.events.length, 1, 'a backup just added hides nothing of the list there is');
    d.prepare('DELETE FROM app_sources WHERE id = ?').run(spare);
    role('backup', source.id); role('primary', other);
    assert.deepEqual(await from(), [other]);
});
