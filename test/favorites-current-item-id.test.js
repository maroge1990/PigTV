const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// 0110: Mark's live test showed the Apple TV starring "Fox Footy 504" while the
// web app starred "Fox Footy 502" for the very same favourite. Cause: the
// favourites list returned the favourite's STORED item_id (the playlist
// position it sat on when it was starred), and the provider had since
// reordered - that position now names a different channel. This test reads
// favourites through /api/library, which joins on stable_id, the way
// favourites-stable.test.js exercises the db layer.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-fav-currentid-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');

let server, base, token, source;

async function get(route) {
    const response = await fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}` } });
    return response.json();
}

function channel(pos, name, url, stableId, sourceId) {
    sqlite.getDb().prepare(`
        INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, stream_url, data, sort_order, stable_id)
        VALUES (?, ?, ?, 'live', ?, 'Sport', NULL, ?, 1, ?)
        ON CONFLICT(id) DO UPDATE SET item_id = excluded.item_id, name = excluded.name, stable_id = excluded.stable_id
    `).run(`${sourceId}:${pos}`, sourceId, pos, name, JSON.stringify({ url }), stableId);
}

before(async () => {
    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken({ ...user, id: 1 });
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'https://provider.invalid/list.m3u' });

    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth'));
    app.use('/api/favorites', load('routes/favorites.mts').default);
    app.use('/api/library', load('routes/library.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

test('the library favourites follow the channel after a provider reorder, not the stored position', async () => {
    const URL_FOOTY = 'http://provider.invalid/live/u/p/504504.ts';
    channel('pos_A', 'Fox Footy 502', URL_FOOTY, 'sFootyStable', source.id);

    const addResp = await fetch(`${base}/api/favorites`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: source.id, itemId: 'pos_A', itemType: 'channel' })
    });
    assert.equal(addResp.status, 200, await addResp.text());

    // The provider reorders: the channel moves to pos_B, and something else
    // (a different stable identity) takes over pos_A.
    sqlite.getDb().prepare('DELETE FROM playlist_items WHERE source_id = ? AND item_id = ?').run(source.id, 'pos_A');
    channel('pos_B', 'Fox Footy 502', URL_FOOTY, 'sFootyStable', source.id);
    channel('pos_A', 'Some Other Channel', 'http://provider.invalid/live/u/p/999999.ts', 'sOtherStable', source.id);

    const library = await get('/api/library/favourites');
    assert.deepEqual(library.map(c => c.id), ['pos_B'],
        'the favourite resolves to the CURRENT position, not the stale pos_A (this is the bug)');
    const flagged = (await get('/api/library/channels')).channels;
    assert.equal(flagged.find(c => c.id === 'pos_B').favourite, true);
    assert.equal(flagged.find(c => c.id === 'pos_A').favourite, false, 'whatever took the old position is not starred');
});

test('a channel cross-listed in two categories shows a star in both current listings and one favourite', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();

    channel('pos_C1', 'Fox Footy 502', 'http://provider.invalid/live/u/p/504504.ts', 'sFootyStable', source.id);
    channel('pos_C2', 'Fox Footy 502', 'http://provider.invalid/live/u/p/504504.ts', 'sFootyStable', source.id);

    await fetch(`${base}/api/favorites`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: source.id, itemId: 'pos_C1', itemType: 'channel' })
    });

    const flagged = (await get('/api/library/channels')).channels;
    assert.deepEqual(flagged.filter(c => c.favourite).map(c => c.id).sort(), ['pos_C1', 'pos_C2'], 'both listings are starred');
    assert.equal((await get('/api/library/favourites')).length, 1, 'and the favourites list shows the one channel once');
});

test('a favourite without a stable_id keeps its stored item_id (no identity to fall back to)', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();

    // An unsynced source: add() finds no playlist row, so no identity is
    // recorded and the favourite must keep working the old way.
    const addResp = await fetch(`${base}/api/favorites`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: 987654, itemId: 'pos_orphan', itemType: 'channel' })
    });
    assert.equal(addResp.status, 200, await addResp.text());

    const rows = sqlite.getDb().prepare('SELECT item_id, stable_id FROM favorites').all();
    assert.deepEqual(rows, [{ item_id: 'pos_orphan', stable_id: null }]);
});

test('a favourite whose channel has vanished never lands on the channel that reuses its position, and is removed by identity', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_V', 'Fox Footy 502', 'http://provider.invalid/live/u/p/504504.ts', 'sVanished', source.id);
    await fetch(`${base}/api/favorites`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: source.id, itemId: 'pos_V', itemType: 'channel' })
    });
    // The provider drops the channel; another channel takes its position.
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_V', 'Shopping Channel', 'http://provider.invalid/live/u/p/999999.ts', 'sReplacement', source.id);

    const stored = sqlite.getDb().prepare('SELECT item_id, stable_id FROM favorites').all();
    assert.equal(stored.length, 1, 'still stored: it can be removed, and returns if the provider restores it');
    assert.equal(stored[0].stable_id, 'sVanished');
    const flagged = (await get('/api/library/channels')).channels;
    assert.equal(flagged.find(c => c.id === 'pos_V').favourite, false, 'the replacement channel is not starred');
    const library = await get('/api/library/favourites');
    assert.equal((library.channels || library).length, 0, 'library/favourites (the Apple list) shows nothing for it');

    const removed = await fetch(`${base}/api/favorites`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceId: source.id, stableId: 'sVanished', itemType: 'channel' })
    });
    assert.equal(removed.status, 200);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM favorites').get().n, 0);
});

async function write(method, body) {
    const response = await fetch(`${base}/api/favorites`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
}
const stars = () => sqlite.getDb().prepare('SELECT stable_id FROM favorites ORDER BY stable_id').all().map(r => r.stable_id);

test('Codex r7: a favourite write with the channel identity goes to the channel that has it now, never the one at its old position', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    // A was at pos_1; a reorder moved it to pos_2, and B now sits at pos_1. Both are favourites.
    channel('pos_2', 'A', 'http://provider.invalid/a.ts', 'sA', source.id);
    channel('pos_1', 'B', 'http://provider.invalid/b.ts', 'sB', source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_2' })).status, 200);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1' })).status, 200);
    assert.deepEqual(stars(), ['sA', 'sB']);
    // a client still holding A at pos_1 unfavourites A: with the identity, B stays
    assert.equal((await write('DELETE', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel', stableId: 'sA' })).status, 200);
    assert.deepEqual(stars(), ['sB'], 'A removed, B kept');
    // and favourites A again from the old position: A, not B (already starred) is written
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel', stableId: 'sA' })).status, 200);
    assert.deepEqual(stars(), ['sA', 'sB']);
    assert.equal(sqlite.getDb().prepare("SELECT item_id FROM favorites WHERE stable_id = 'sA'").get().item_id, 'pos_2', 'under its current id');
    // an identity no longer in the lineup: refused, nothing written
    const gone = await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel', stableId: 'sGone' });
    assert.equal(gone.status, 409);
    assert.equal(gone.body.code, 'channel-identity-gone');
    assert.match(gone.body.error, /no longer in your channel list/);
    assert.deepEqual(stars(), ['sA', 'sB']);
});

test('Codex r7: the Apple apps send the bare id only, and it works unchanged', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_1', 'B', 'http://provider.invalid/b.ts', 'sB', source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' })).status, 200);
    assert.deepEqual(stars(), ['sB']);
    assert.equal((await write('DELETE', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' })).status, 200);
    assert.deepEqual(stars(), []);
});

test('Codex r8: B takes A\'s old position: favouriting B keeps A (re-pointed to its current position) and B is really saved', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_1', 'A', 'http://provider.invalid/a.ts', 'sA', source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel', stableId: 'sA' })).status, 200);
    // the reorder: A moves to pos_2, B takes pos_1 (A's favourite row still says pos_1)
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_2', 'A', 'http://provider.invalid/a.ts', 'sA', source.id);
    channel('pos_1', 'B', 'http://provider.invalid/b.ts', 'sB', source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel', stableId: 'sB' })).status, 200);
    assert.deepEqual(stars(), ['sA', 'sB'], 'both starred');
    const rows = sqlite.getDb().prepare('SELECT stable_id, item_id FROM favorites ORDER BY stable_id').all().map(r => `${r.stable_id}@${r.item_id}`);
    assert.deepEqual(rows, ['sA@pos_2', 'sB@pos_1'], 'A re-pointed to where it is now');
    assert.deepEqual((await get('/api/library/favourites')).map(c => c.id).sort(), ['pos_1', 'pos_2']);
    // A's identity gone from the lineup, B moved back over its old place: A's stale row goes, C is saved
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_2', 'C', 'http://provider.invalid/c.ts', 'sC', source.id);
    channel('pos_1', 'B', 'http://provider.invalid/b.ts', 'sB', source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_2', itemType: 'channel', stableId: 'sC' })).status, 200);
    assert.deepEqual(stars(), ['sB', 'sC']);
});

test('Codex r8: an identified unfavourite removes a bare favourite made before the source first synced, at the position the server resolves', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    // starred before the first sync: no playlist row, so no identity is stored
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_3', itemType: 'channel' })).status, 200);
    assert.equal(sqlite.getDb().prepare('SELECT stable_id FROM favorites').get().stable_id, null);
    channel('pos_3', 'C', 'http://provider.invalid/c.ts', 'sC', source.id); // the sync
    channel('pos_9', 'D', 'http://provider.invalid/d.ts', 'sD', source.id);
    // the caller's position is stale (pos_9): the server's own position for sC is what counts
    assert.equal((await write('DELETE', { sourceId: source.id, itemId: 'pos_9', itemType: 'channel', stableId: 'sC' })).status, 200);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM favorites').get().n, 0, 'the legacy row is gone');
});

test('Codex r8 fix: one channel inserted ahead of 52 consecutive favourites: all 52 are kept, each moved to where it is now', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    for (let i = 1; i <= 52; i++) channel(`pos_${i}`, `S${i}`, `http://provider.invalid/${i}.ts`, `s${i}`, source.id);
    for (let i = 1; i <= 52; i++) assert.equal((await write('POST', { sourceId: source.id, itemId: `pos_${i}`, itemType: 'channel', stableId: `s${i}` })).status, 200);
    // N is inserted at pos_1: every channel moves down one
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_1', 'N', 'http://provider.invalid/n.ts', 'sN', source.id);
    for (let i = 1; i <= 52; i++) channel(`pos_${i + 1}`, `S${i}`, `http://provider.invalid/${i}.ts`, `s${i}`, source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel', stableId: 'sN' })).status, 200);
    const rows = sqlite.getDb().prepare('SELECT stable_id, item_id FROM favorites').all();
    assert.equal(rows.length, 53, 'none of the 52 deleted');
    for (let i = 1; i <= 52; i++) assert.equal(rows.find(r => r.stable_id === `s${i}`)?.item_id, `pos_${i + 1}`, `s${i}`);
    assert.equal(rows.find(r => r.stable_id === 'sN').item_id, 'pos_1');
});

test('Codex r8 fix: an identified unfavourite removes legacy rows at every position the channel is listed at now', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    // starred twice before the first sync (no identity), then the sync lists the one channel at both positions
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_3', itemType: 'channel' })).status, 200);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_7', itemType: 'channel' })).status, 200);
    channel('pos_3', 'C', 'http://provider.invalid/c.ts', 'sC', source.id);
    channel('pos_7', 'C', 'http://provider.invalid/c.ts', 'sC', source.id);
    assert.equal((await write('DELETE', { sourceId: source.id, itemId: 'pos_3', itemType: 'channel', stableId: 'sC' })).status, 200);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM favorites').get().n, 0, 'both legacy rows gone');
});

test('starring from an app that sends the bare id only is saved, also where an older favourite was stored', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_1', 'A', 'http://provider.invalid/a.ts', 'sA', source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' })).status, 200);
    // the provider reorders: B is at pos_1 now, A at pos_2
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    channel('pos_1', 'B', 'http://provider.invalid/b.ts', 'sB', source.id);
    channel('pos_2', 'A', 'http://provider.invalid/a.ts', 'sA', source.id);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' })).status, 200);
    assert.deepEqual(sqlite.getDb().prepare('SELECT stable_id, item_id FROM favorites ORDER BY stable_id').all(),
        [{ stable_id: 'sA', item_id: 'pos_2' }, { stable_id: 'sB', item_id: 'pos_1' }], 'both are favourites');
});

test('starring by position never erases another star whose channel is missing for now', async () => {
    const list = (...rows) => { sqlite.getDb().prepare('DELETE FROM playlist_items').run(); for (const [pos, n] of rows) channel(pos, n, `http://provider.invalid/${n}.ts`, `s${n}`, source.id); };
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    list(['pos_1', 'A']);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' })).status, 200);
    list(['pos_1', 'B']); // A is missing from this update
    const refused = await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' });
    assert.deepEqual([refused.status, refused.body.code], [409, 'favourite-not-saved']);
    assert.deepEqual(stars(), ['sA'], 'kept');
    sqlite.getDb().prepare('UPDATE playlist_items SET stable_id = NULL').run(); // B with no identity: nothing is saved either
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' })).status, 409);
    list(['pos_1', 'B'], ['pos_2', 'A']); // and back
    assert.deepEqual((await get('/api/library/favourites')).map(c => c.name), ['A']);
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_1', itemType: 'channel' })).status, 200);
    assert.deepEqual(stars(), ['sA', 'sB']);
});

test('a favourite listed twice at the same place in the order is always the same copy', async () => {
    sqlite.getDb().prepare('DELETE FROM favorites').run();
    sqlite.getDb().prepare('DELETE FROM playlist_items').run();
    for (const pos of ['pos_9', 'pos_3']) channel(pos, 'Twice', `http://provider.invalid/t.ts`, 'sT', source.id);
    sqlite.getDb().prepare('UPDATE playlist_items SET sort_order = 5').run();
    assert.equal((await write('POST', { sourceId: source.id, itemId: 'pos_9', itemType: 'channel' })).status, 200);
    assert.deepEqual((await get('/api/library/favourites')).map(c => c.id), ['pos_3']);
    // an old star with no identity at the other copy: still that one, once
    sqlite.getDb().prepare("INSERT INTO favorites (user_id, source_id, item_id, item_type) SELECT user_id, source_id, 'pos_9', 'channel' FROM favorites WHERE item_id <> 'pos_9' LIMIT 1").run();
    assert.deepEqual((await get('/api/library/favourites')).map(c => c.id), ['pos_3']);
    sqlite.getDb().prepare('UPDATE favorites SET id = -id WHERE stable_id IS NULL').run(); // whichever is read first
    assert.deepEqual((await get('/api/library/favourites')).map(c => c.id), ['pos_3']);
});
