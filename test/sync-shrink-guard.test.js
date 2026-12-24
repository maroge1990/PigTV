const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #42 (0348): a provider answering 200 with a much smaller playlist or guide (maintenance, an expired-account
// placeholder) no longer replaces the full one. The real sync in a sandbox against a local provider. On 0347 the
// playlist lost every channel past the short list and the guide was swapped for the short one.
const sandbox = serverSandbox('shrink');
const load = p => require(path.join(sandbox, 'server', p));
process.env.PIGTV_DB_BACKUPS = '0';
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;

const playlist = (n) => ['#EXTM3U', ...Array.from({ length: n }, (_, i) =>
    [`#EXTINF:-1 tvg-id="ch${i}" group-title="Group ${i % 5}",Channel ${i}`, `http://p.invalid/live/u/p/${1000 + i}.ts`]).flat()].join('\n');
const fmt = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
/** `per` programmes on each of 40 channels, back to back, `minutes` each from an hour ago. */
const guide = (per, minutes = 30, extra = []) => {
    const step = minutes * 60e3;
    const start = Date.now() - 3600e3;
    const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv>'];
    for (let c = 0; c < 40; c++) out.push(`<channel id="ch${c}"><display-name>Channel ${c}</display-name></channel>`);
    for (let c = 0; c < 40; c++) for (let i = 0; i < per; i++) {
        out.push(`<programme start="${fmt(start + i * step)}" stop="${fmt(start + (i + 1) * step)}" channel="ch${c}"><title>Show ${i}</title></programme>`);
    }
    out.push(...extra, '</tv>');
    return out.join('\n');
};
let M3U = playlist(200);
let XML = guide(100); // 4,000 programmes reaching ~49 h ahead
const provider = http.createServer((req, res) => {
    if (req.url.startsWith('/xmltv')) { res.setHeader('content-type', 'application/xml'); return res.end(XML); }
    res.setHeader('content-type', 'audio/x-mpegurl'); res.end(M3U);
});
let source;
const realLog = console.log, realWarn = console.warn;

before(async () => {
    console.log = () => {}; console.warn = () => {};
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    const base = `http://127.0.0.1:${provider.address().port}`;
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: `${base}/get.php?username=u&password=p`, epgUrl: `${base}/xmltv.php` });
});
after(async () => {
    console.log = realLog; console.warn = realWarn;
    provider.closeAllConnections(); await new Promise(r => provider.close(r));
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

const d = () => sqlite.getDb();
const channels = () => d().prepare(`SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ? AND type = 'live'`).get(source.id).n;
const programmes = () => d().prepare(`SELECT COUNT(*) AS n FROM epg_programs p JOIN epg_state s ON s.source_id = p.source_id AND s.active_gen = p.gen
    WHERE p.source_id = ?`).get(source.id).n;
const status = (type) => d().prepare('SELECT status, error FROM sync_status WHERE source_id = ? AND type = ?').get(source.id, type);

test('a playlist 90% smaller is held: the 200 channels stay, and Status says why', async () => {
    await sync.syncSource(source.id);
    assert.equal(channels(), 200);
    assert.equal(programmes(), 4000);
    M3U = playlist(20);
    await sync.syncSource(source.id);
    assert.equal(channels(), 200, 'the last good list is kept');
    assert.equal(status('all').status, 'held');
    assert.match(status('all').error, /^Held: the provider's list had 20 of the usual 200 channels/);
    assert.equal(programmes(), 4000, 'the guide still synced, unchanged');
});

test('the usual size back: the sync applies as normal', async () => {
    M3U = playlist(190); // a 5% drop is an ordinary change
    await sync.syncSource(source.id);
    assert.equal(channels(), 190);
    assert.equal(status('all').status, 'success');
});

test('the admin accepts the smaller list', async () => {
    M3U = playlist(20);
    await sync.syncSource(source.id, { acceptSmaller: true });
    assert.equal(channels(), 20);
    assert.equal(status('all').status, 'success');
    // ... which is now the baseline: 20 again is no shrink.
    await sync.syncSource(source.id);
    assert.equal(status('all').status, 'success');
});

test('a guide with far fewer programmes, or reaching far less ahead, is held; accepted on request', async () => {
    XML = guide(20); // 800 programmes, ~9 h ahead
    await sync.syncSource(source.id);
    assert.equal(programmes(), 4000, 'the last good guide is kept');
    assert.equal(status('epg').status, 'held');
    assert.match(status('epg').error, /^Held: the guide had 800 programmes against 4,000 last time/);
    // The same 4,000 programmes squeezed into ~7 h instead of ~49 h: held by how far ahead it reaches.
    XML = guide(100, 5);
    await sync.syncSource(source.id);
    assert.equal(status('epg').status, 'held');
    assert.match(status('epg').error, /^Held: the guide reached \d+ h ahead against \d+ h/);
    XML = guide(100);
    await sync.syncSource(source.id);
    assert.equal(status('epg').status, 'success', 'the usual guide applies');
    XML = guide(20);
    await sync.syncSource(source.id, { acceptSmaller: true });
    assert.equal(programmes(), 800);
    assert.equal(status('epg').status, 'success');
});

test('#629: channels listing months ahead do not count: once they are gone an ordinary guide still lands', async () => {
    const DAY = 24 * 3600e3, now = Date.now();
    const far = `<programme start="${fmt(now + 400 * DAY)}" stop="${fmt(now + 420 * DAY)}" channel="ch0"><title>Next event</title></programme>`;
    const reach = () => sync.guideReach().get(source.id) - Date.now();
    const forget = () => load('services/guideReach.mts').forget(source.id); // as after a restart: read from the rows
    for (const restarted of [false, true]) {
        XML = guide(100, 30, [far]);
        await sync.syncSource(source.id, { acceptSmaller: true });
        assert.equal(programmes(), 4001);
        if (restarted) forget();
        assert.ok(reach() < 3 * DAY, `39 of 40 channels end in two days; the guide is said to reach ${Math.round(reach() / DAY)} days ahead`);
        if (restarted) forget();
        XML = guide(101);
        await sync.syncSource(source.id);
        assert.equal(status('epg').status, 'success', status('epg').error);
        assert.equal(programmes(), 4040);
    }
    // Most channels left out, by a guide that keeps most of its programmes: held.
    const part = (from, to, step, hours) => Array.from({ length: to - from }, (_, c) => Array.from({ length: hours * 60 / step }, (_, i) =>
        `<programme start="${fmt(now + i * step * 60e3)}" stop="${fmt(now + (i + 1) * step * 60e3)}" channel="ch${from + c}"><title>Show</title></programme>`)).flat(2);
    const rest = part(24, 40, 15, 24);
    XML = guide(0, 30, [...part(0, 24, 240, 72), ...rest]);
    await sync.syncSource(source.id, { acceptSmaller: true });
    const full = programmes();
    XML = guide(0, 30, rest);
    assert.ok(rest.length > full / 2);
    await sync.syncSource(source.id);
    assert.equal(status('epg').status, 'held');
    assert.equal(programmes(), full);
    XML = guide(101);
    await sync.syncSource(source.id, { acceptSmaller: true });
    // Every channel cut short is still held, whatever one of them lists.
    XML = guide(100, 5, [far]);
    await sync.syncSource(source.id);
    assert.match(status('epg').error, /^Held: the guide reached \d+ h ahead against \d+ h/);
    assert.equal(programmes(), 4040);
});

test('#629: a guide taken away leaves nothing a later, shorter one is held against', async () => {
    XML = guide(100);
    await sync.syncSource(source.id, { acceptSmaller: true });
    sync.guideReach();
    const { epgUrl } = await db.sources.getById(source.id);
    await load('services/guideWrite.mts').dropGuide(source.id);
    assert.equal(sync.guideReach().get(source.id), undefined);
    XML = guide(20);
    await db.sources.update(source.id, { epgUrl });
    await sync.syncSource(source.id);
    assert.equal(status('epg').status, 'success', status('epg').error);
    assert.ok(sync.guideReach().get(source.id) - Date.now() < 10 * 3600e3);
});

test('a source synced for the first time has no baseline: nothing is held', async () => {
    const fresh = await db.sources.create({ type: 'm3u', name: 'New', url: `http://127.0.0.1:${provider.address().port}/new.m3u` });
    M3U = playlist(5);
    await sync.syncSource(fresh.id);
    assert.equal(d().prepare(`SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ?`).get(fresh.id).n, 5);
});

test('#169: an install upgraded from before 0348 (no stored count) is guarded by the lineup it already has', async () => {
    const upgraded = await db.sources.create({ type: 'm3u', name: 'Upgraded', url: `http://127.0.0.1:${provider.address().port}/upgraded.m3u` });
    M3U = playlist(150);
    await sync.syncSource(upgraded.id);
    d().prepare('DELETE FROM meta WHERE key = ?').run(`playlist_lines:${upgraded.id}`); // as 0347 left it
    M3U = playlist(10);
    await sync.syncSource(upgraded.id);
    assert.equal(d().prepare(`SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ? AND type = 'live'`).get(upgraded.id).n, 150);
    assert.equal(d().prepare('SELECT status FROM sync_status WHERE source_id = ? AND type = ?').get(upgraded.id, 'all').status, 'held');
});
