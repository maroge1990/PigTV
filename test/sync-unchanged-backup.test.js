const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { sqlCount } = require('./helpers/sqlCount');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #273 I-7: a scheduled sync skipped an unchanged M3U primary but still rewrote every backup provider's channels,
// refetched its raw rows and forced one full relink (2-3 s) per run; an Xtream primary was never skipped; and the
// shrunken-list hold (#42) protected primaries only. The real sync in a sandbox against local fake providers.
const sandbox = serverSandbox('unchanged-backup');
const load = p => require(path.join(sandbox, 'server', p));
process.env.PIGTV_DB_BACKUPS = '0';
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;
const channelWrite = load('services/channelWrite.mts');

const streamsOf = (prefix, ids) => ids.map(i => ({ stream_id: i, name: `${prefix} ${i}`, category_id: '1',
    epg_channel_id: `${prefix}${i}.x`, stream_icon: '', tv_archive: 0 }));
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
// What each fake login lists. `m3uIds`: the channels the M3U backup's playlist carries; `own.bk`: all the provider has.
const state = {
    own: { main: streamsOf('Main', range(1, 100)), xb: streamsOf('Xb', range(1, 100)), bk: streamsOf('Bk', range(1, 100)) },
    m3uIds: range(1, 100)
};
const provider = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = v => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
    if (u.pathname === '/player_api.php') {
        const list = state.own[u.searchParams.get('username')] || [];
        const a = u.searchParams.get('action');
        if (a === 'get_live_categories') return json([{ category_id: '1', category_name: 'News' }]);
        if (a === 'get_live_streams') return json(list);
        if (!a) return json({ user_info: { auth: 1, status: 'Active', max_connections: '1' }, server_info: {} });
        return json([]);
    }
    if (u.pathname === '/bk.m3u') {
        res.setHeader('content-type', 'audio/x-mpegurl');
        return res.end('#EXTM3U\n' + state.m3uIds.map(i =>
            `#EXTINF:-1 tvg-id="Bk${i}.x" group-title="News",Bk ${i}\nhttp://${req.headers.host}/live/bk/pw/${i}.ts\n`).join(''));
    }
    res.statusCode = 404; res.end('');
});
let main, backupM3u, backupXt, c;
const realLog = console.log, realWarn = console.warn;
let lines = [];

before(async () => {
    console.log = (...a) => { lines.push(a.join(' ')); }; console.warn = (...a) => { lines.push(a.join(' ')); };
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    const base = `http://127.0.0.1:${provider.address().port}`;
    main = await db.sources.create({ type: 'xtream', name: 'Main', url: base, username: 'main', password: 'pw' });
    backupM3u = await db.sources.create({ type: 'm3u', name: 'Backup M3U', role: 'backup', url: `${base}/bk.m3u` });
    backupXt = await db.sources.create({ type: 'xtream', name: 'Backup Xt', role: 'backup', url: base, username: 'xb', password: 'pw' });
    c = sqlCount(sqlite.getDb());
});
after(async () => {
    console.log = realLog; console.warn = realWarn;
    c.restore();
    provider.closeAllConnections(); await new Promise(r => provider.close(r));
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

const d = () => sqlite.getDb();
// INSERT only: a primary's sync also runs a no-op DELETE of its (absent) backup rows.
const BACKUP_WRITES = /INSERT INTO backup_channels/;
// INSERT only: dropLibraryRows runs a no-op DELETE for each backup; the rowids below show no row was replaced.
const MAIN_WRITES = /INSERT INTO (playlist_items|categories)/;
const mainRowids = () => d().prepare(`SELECT group_concat(rowid) AS r FROM playlist_items WHERE source_id = ? AND type = 'live'`).get(main.id).r;
const relinks = () => lines.filter(l => l.startsWith('[Links] Relinked')).length;
const backupRows = (id) => d().prepare('SELECT COUNT(*) AS n FROM backup_channels WHERE source_id = ?').get(id).n;
const status = (id) => d().prepare(`SELECT status, error, last_sync FROM sync_status WHERE source_id = ? AND type = 'all'`).get(id);
const scheduled = () => { lines = []; c.reset(); return sync.syncAll({ retry: true, ifChanged: true }); };
function failOnce(pattern) {
    const conn = d();
    const prepare = conn.prepare;
    conn.prepare = function (sql) {
        if (pattern.test(sql)) { conn.prepare = prepare; throw new Error('disk I/O error (test)'); }
        return prepare.call(this, sql);
    };
    return () => { conn.prepare = prepare; };
}

test('a scheduled sync where nothing changed writes nothing and relinks ZERO times', async () => {
    await sync.syncAll(); // the first sync writes everything (and relinks once)
    assert.equal(backupRows(backupM3u.id), 100);
    assert.equal(backupRows(backupXt.id), 100);
    const before = { m: status(backupM3u.id).last_sync, x: status(backupXt.id).last_sync };
    const rowids = mainRowids();
    await new Promise(r => setTimeout(r, 5));

    await scheduled();
    assert.equal(mainRowids(), rowids, 'no channel row of the primary was replaced');
    assert.equal(c.runs(BACKUP_WRITES), 0, 'no backup_channels write');
    assert.equal(c.runs(MAIN_WRITES), 0, 'the Xtream primary rewrote no channel or category either');
    assert.equal(relinks(), 0, lines.join('\n'));
    assert.equal(lines.filter(l => /Backup .* unchanged/.test(l)).length, 2, lines.join('\n'));
    assert.equal(lines.filter(l => /Playlist for Main unchanged/.test(l)).length, 1, lines.join('\n'));
    for (const [s, was] of [[backupM3u, before.m], [backupXt, before.x]]) {
        assert.equal(status(s.id).status, 'success');
        assert.ok(status(s.id).last_sync > was, 'the sync row still says when it last checked');
    }
});

test('"Sync now" on an unchanged backup goes over the whole list, and writes only a row that is not as it should be', async () => {
    d().prepare("UPDATE backup_channels SET name = 'Damaged' WHERE source_id = ? AND stream_id = (SELECT MIN(stream_id) FROM backup_channels WHERE source_id = ?)").run(backupXt.id, backupXt.id);
    lines = []; c.reset();
    await sync.syncSource(backupXt.id);
    assert.equal(c.runs(BACKUP_WRITES), 1); // #635
    assert.equal(d().prepare("SELECT COUNT(*) AS n FROM backup_channels WHERE name = 'Damaged'").get().n, 0);
    assert.equal(relinks(), 1);
});

test('a backup that changed by one channel is written and relinked; so is a changed Xtream primary', async () => {
    state.own.xb = streamsOf('Xb', range(1, 101));
    state.own.main = streamsOf('Main', range(1, 101));
    await scheduled();
    assert.equal(backupRows(backupXt.id), 101);
    assert.equal(c.runs(/INSERT INTO backup_channels/), 1, 'the new one alone');
    assert.ok(c.runs(/INSERT INTO playlist_items/) >= 101, 'the Xtream primary wrote its channels');
    assert.equal(d().prepare(`SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ? AND type = 'live'`).get(main.id).n, 101);
    assert.equal(relinks(), 1, lines.join('\n'));
    await scheduled();
    assert.equal(c.runs(MAIN_WRITES) + c.runs(BACKUP_WRITES), 0, 'and now it is the last good one');
    assert.equal(relinks(), 0);
});

test('an unchanged M3U whose provider gains an unlisted channel is not skipped', async () => {
    assert.equal(backupRows(backupM3u.id), 100);
    state.own.bk = streamsOf('Bk', range(1, 101)); // the playlist still lists 1..100; the provider's own list has 101
    await scheduled();
    assert.equal(backupRows(backupM3u.id), 101, lines.join('\n'));
    assert.equal(relinks(), 1);
});

test('a failed backup import is not remembered: the next scheduled sync writes', async () => {
    state.own.xb = streamsOf('Xb', range(1, 102));
    c.reset();
    const restore = failOnce(/INSERT INTO backup_channels/);
    try { await scheduled(); } finally { restore(); }
    assert.equal(status(backupXt.id).status, 'error');
    assert.equal(backupRows(backupXt.id), 101, 'the previous rows stay');
    await scheduled(); // the same feed again
    assert.equal(backupRows(backupXt.id), 102, 'written, not taken for the last good one');
    assert.equal(status(backupXt.id).status, 'success');
});

test('a backup list that shrinks past the threshold is held; acceptSmaller writes it', async () => {
    state.own.xb = streamsOf('Xb', range(1, 60));
    await scheduled();
    assert.equal(c.runs(BACKUP_WRITES), 0, 'nothing written');
    assert.equal(backupRows(backupXt.id), 102, 'the last good rows stay');
    assert.equal(status(backupXt.id).status, 'held');
    assert.match(status(backupXt.id).error, /^Held: the provider's list had 60 of the usual 102 channels/);
    assert.equal(relinks(), 0, 'nothing relinked');
    lines = []; c.reset();
    await sync.syncSource(backupXt.id, { acceptSmaller: true });
    assert.equal(backupRows(backupXt.id), 60);
    assert.equal(status(backupXt.id).status, 'success');
    assert.equal(relinks(), 1);
    await scheduled(); // 60 is the usual size now
    assert.equal(status(backupXt.id).status, 'success');
    assert.equal(c.runs(BACKUP_WRITES), 0);
});

test('#636: a backup whose own list cannot be read is held for that, not for a list that shrank', async () => {
    const all = state.own.bk;
    state.m3uIds = range(1, 20);
    state.own.bk = null; // it answers, with nothing that is a list
    try {
        await sync.syncSource(backupM3u.id);
        assert.equal(status(backupM3u.id).status, 'held');
        assert.match(status(backupM3u.id).error, /^Held: the provider's full list could not be read \(no channel list\); its playlist alone has 20 of the usual 101 channels/);
        assert.doesNotMatch(status(backupM3u.id).error, /https?:|pw/);
        state.own.bk = all.slice(0, 25); // read, and really that much shorter
        await sync.syncSource(backupM3u.id);
        assert.match(status(backupM3u.id).error, /^Held: the provider's list had 25 of the usual 101/);
    } finally { state.m3uIds = range(1, 100); state.own.bk = all; }
    await sync.syncSource(backupM3u.id);
    assert.equal(status(backupM3u.id).status, 'success');
});

// I-7 review: the fingerprint is remembered before the relink, and a scheduled sync of unchanged lists relinks nothing.
// A relink that failed (or a restart before a global sync's deferred relink) must still be retried by the next sync:
// a durable "relink owed" marker. The backup lists the primary's own names from here on, so the links can be counted.
const links = load('services/channelLinks.mts');
const linked = (backupId) => d().prepare(`SELECT COUNT(*) AS n FROM channel_links WHERE backup_source_id = ?
    AND status IN ('auto', 'approved', 'manual')`).get(backupId).n;
// The marker as stored ({ seq, all, ids }, or null before the first debt) and whether anything is owed by it.
const owedRow = () => { const r = d().prepare('SELECT value FROM meta WHERE key = ?').get(sync.RELINK_OWED_KEY ?? 'relink_owed'); return r ? JSON.parse(r.value) : null; };
const owed = () => { const o = owedRow(); return !!o && (!!o.all || Object.keys(o.ids || {}).length > 0); };
function failRelinkOnce(name) {
    const restore = () => { delete sync._links; };
    sync._links = () => ({ ...links, [name]: async () => { restore(); throw new Error('SQLITE_BUSY (test)'); } });
    return restore;
}

test('I-7: a global relink that failed after the backup changed is retried by the next scheduled sync, once', async () => {
    state.own.xb = streamsOf('Main', range(1, 101)); // the primary's 101 channels, under the same names
    const restore = failRelinkOnce('relinkAll');
    try { await scheduled(); } finally { restore(); }
    assert.equal(backupRows(backupXt.id), 101, 'the backup was written');
    assert.equal(linked(backupXt.id), 0, 'its relink failed: no link yet');
    await scheduled(); // nothing changed since
    assert.equal(relinks(), 1, lines.join('\n'));
    assert.equal(linked(backupXt.id), 101, 'every primary channel has its backup');
    assert.equal(owed(), false, 'nothing owed any more');
    await scheduled();
    assert.equal(relinks(), 0, 'paid: the saving of 0561 stays');
});

test('I-7: a single-source scheduled sync of a backup retries its own failed relink', async () => {
    state.own.main = streamsOf('Main', range(1, 102));
    await sync.syncSource(main.id); // the primary gains channel 102 (relinked: the backup has no partner yet)
    state.own.xb = streamsOf('Main', range(1, 102));
    lines = [];
    const restore = failRelinkOnce('relinkSource');
    try { await sync.syncSource(backupXt.id, { ifChanged: true }); } finally { restore(); }
    assert.equal(backupRows(backupXt.id), 102);
    assert.equal(linked(backupXt.id), 101, 'its relink failed: channel 102 has no backup');
    assert.equal(relinks(), 0);
    lines = [];
    await sync.syncSource(backupXt.id, { ifChanged: true }); // unchanged
    assert.ok(lines.some(l => /Backup Backup Xt unchanged/.test(l)), lines.join('\n'));
    assert.equal(relinks(), 1, lines.join('\n'));
    assert.equal(linked(backupXt.id), 102);
    lines = [];
    await sync.syncSource(backupXt.id, { ifChanged: true });
    assert.equal(relinks(), 0);
});

test('I-7: a restart between the backup\'s write and the deferred relink is repaired by the next scheduled sync', async () => {
    state.own.main = streamsOf('Main', range(1, 103));
    await sync.syncSource(main.id);
    state.own.xb = streamsOf('Main', range(1, 103));
    sync.relink = async () => {}; // the server stops before the relink: it neither runs nor pays
    try { await scheduled(); } finally { delete sync.relink; }
    assert.equal(backupRows(backupXt.id), 103);
    assert.equal(linked(backupXt.id), 102);
    await scheduled();
    assert.equal(relinks(), 1, lines.join('\n'));
    assert.equal(linked(backupXt.id), 103);
    await scheduled();
    assert.equal(relinks(), 0);
});

test('I-7: a changed Xtream primary whose relink failed is relinked by the next scheduled sync', async () => {
    state.own.xb = streamsOf('Main', range(1, 104)); // the backup has 104 first
    await sync.syncSource(backupXt.id);
    state.own.main = streamsOf('Main', range(1, 104));
    const restore = failRelinkOnce('relinkAll');
    try { await scheduled(); } finally { restore(); }
    assert.equal(linked(backupXt.id), 103, 'the primary\'s channel 104 is not linked yet');
    await scheduled();
    assert.equal(relinks(), 1, lines.join('\n'));
    assert.equal(linked(backupXt.id), 104);
    await scheduled();
    assert.equal(relinks(), 0);
});

test('I-7: a change in how rows are derived (the fingerprint version) rewrites an otherwise unchanged list', async () => {
    await scheduled();
    assert.equal(c.runs(MAIN_WRITES) + c.runs(BACKUP_WRITES), 0, 'unchanged');
    const was = sync.resultFingerprintVersion;
    sync.resultFingerprintVersion = (was ?? 1) + 1;
    try {
        await scheduled();
        assert.ok(!lines.some(l => /Backup .* unchanged/.test(l)), 'gone over again');
        assert.ok(c.runs(/INSERT INTO playlist_items/) >= 104, 'the Xtream primary wrote its channels');
    } finally { sync.resultFingerprintVersion = was; }
    await scheduled(); // back to the build's version: written once more, then settled
    await scheduled();
    assert.equal(c.runs(MAIN_WRITES) + c.runs(BACKUP_WRITES), 0);
});

test('I-7: a backup that became a primary forgets its size: back as a backup, a smaller list is not held', async () => {
    channelWrite.dropBackupRows(backupXt.id);
    assert.equal(d().prepare('SELECT value FROM meta WHERE key = ?').get(`backup_lines:${backupXt.id}`), undefined);
    state.own.xb = streamsOf('Main', range(1, 60));
    await sync.syncSource(backupXt.id, { ifChanged: true });
    assert.equal(status(backupXt.id).status, 'success', status(backupXt.id).error || '');
    assert.equal(backupRows(backupXt.id), 60);
});

test('I-7: a changed M3U primary whose relink failed is relinked by the next scheduled sync of it', async () => {
    const base = `http://127.0.0.1:${provider.address().port}`;
    const p = await db.sources.create({ type: 'm3u', name: 'Main M3U', url: `${base}/bk.m3u` });
    lines = [];
    const restore = failRelinkOnce('relinkAll');
    try { await sync.syncSource(p.id, { ifChanged: true }); } finally { restore(); }
    assert.ok(owed(), 'a relink is owed');
    lines = [];
    await sync.syncSource(p.id, { ifChanged: true }); // the same bytes
    assert.ok(lines.some(l => /Playlist for Main M3U unchanged/.test(l)), lines.join('\n'));
    assert.equal(relinks(), 1, lines.join('\n'));
    assert.equal(owed(), false);
    lines = [];
    await sync.syncSource(p.id, { ifChanged: true });
    assert.equal(relinks(), 0);
});

// Review of 0565 (Codex, high): deleting the row once everything was paid reset `seq` to zero, so a relink that took its
// snapshot earlier (and read the channels before a newer write) could pay the newer debt.
test('I-7: an older relink that finishes late does not pay a debt recorded after it read the channels', async () => {
    await scheduled(); await scheduled(); // settled
    state.own.xb = streamsOf('Main', range(1, 61));
    let restore = failRelinkOnce('relinkSource');
    try { await sync.syncSource(backupXt.id, { ifChanged: true }); } finally { restore(); }
    assert.ok(owed(), 'a debt to start with, so the snapshots below are above zero');

    // Two relinks overlap: A is held before it reads anything; B reads and links now, and is held before it pays.
    let openA, openB;
    const gateA = new Promise(r => { openA = r; }), gateB = new Promise(r => { openB = r; });
    let n = 0;
    sync._links = () => ({ ...links, relinkAll: async () => {
        if (n++ === 0) { await gateA; return links.relinkAll(); }
        const r = await links.relinkAll(); await gateB; return r;
    } });
    let pB;
    try {
        const pA = sync.relink(null);
        pB = sync.relink(null); // both took their snapshot
        openA(); await pA; // A ran to the end and paid everything
        assert.equal(owed(), false);
        delete sync._links;
        // A sync now writes the backup's channels; its own relink fails.
        state.own.xb = streamsOf('Main', range(1, 62));
        restore = failRelinkOnce('relinkSource');
        try { await sync.syncSource(backupXt.id, { ifChanged: true }); } finally { restore(); }
        assert.equal(backupRows(backupXt.id), 62);
        assert.ok(owed(), 'the new write is owed');
    } finally { delete sync._links; openA(); openB(); }
    await pB; // B, which read the 61 rows, pays now
    assert.ok(owed(), 'the newer debt is still owed: B never saw channel 62');
    assert.equal(linked(backupXt.id), 61);
    await scheduled();
    assert.equal(relinks(), 1, lines.join('\n'));
    assert.equal(linked(backupXt.id), 62, 'the links are complete');
    await scheduled();
    assert.equal(relinks(), 0);
});

test('I-7: the debt sequence never goes down: paid in full, the row stays with nothing owed', async () => {
    const before = owedRow();
    assert.ok(before, 'the row exists after the debts above');
    state.own.xb = streamsOf('Main', range(1, 63));
    await sync.syncSource(backupXt.id, { ifChanged: true }); // owed, written, relinked and paid
    const paid = owedRow();
    assert.ok(paid, 'the row is kept once everything is paid');
    assert.equal(owed(), false);
    assert.ok(paid.seq > before.seq, `${paid.seq} > ${before.seq}`);
    await scheduled();
    assert.equal(relinks(), 0, 'nothing owed: an unchanged scheduled sync relinks nothing');
    state.own.xb = streamsOf('Main', range(1, 64));
    const restore = failRelinkOnce('relinkSource');
    try { await sync.syncSource(backupXt.id, { ifChanged: true }); } finally { restore(); }
    const again = owedRow();
    assert.ok(owed());
    assert.ok(again.seq > paid.seq, `${again.seq} > ${paid.seq}`);
    assert.ok(again.ids[String(backupXt.id)] > paid.seq);
    await scheduled();
    assert.equal(relinks(), 1);
    assert.equal(owed(), false);
});

test('I-7: a channel write that throws part-way stays owed, though a relink ran during it', async () => {
    state.own.main = streamsOf('Main', range(1, 105));
    const real = channelWrite.saveStreams;
    let ran = false;
    replaceExport(channelWrite, 'saveStreams', async (sourceId, type, ...rest) => {
        if (sourceId !== main.id || type !== 'live' || ran) return real(sourceId, type, ...rest);
        ran = true;
        await sync.relink(null); // a relink starts during the write, reads the old rows, runs to the end and pays
        await real(sourceId, type, ...rest); // then the rows change
        throw new Error('disk I/O error (test)');
    });
    lines = [];
    const realError = console.error;
    console.error = (...a) => { lines.push(a.join(' ')); };
    try { await sync.syncSource(main.id, { ifChanged: true }); } finally { replaceExport(channelWrite, 'saveStreams', real); console.error = realError; }
    assert.ok(ran);
    assert.equal(relinks(), 1, lines.join('\n'));
    assert.ok(owed(), 'the rows written after that relink read the channels are still owed');
});
