const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// C-AB: each account orders its Guide categories and hides some from its Guide (Settings › TV Guide › Categories on the
// Apple TV). /api/info advertises `guideCategories`; GET /api/library/categories answers in the account's order without
// the hidden ones (?all=1: all of them, with `hidden` and `position`); PUT /api/me/guide-categories saves the whole list;
// asked with hidden=omit, the Guide's All (/api/library/guide and /channels with no category) leaves out the hidden
// categories' channels, a channel listed in a shown category too staying; without it the feed is whole, because apps filter
// Favourites from it (1026, Codex); the account's guide version moves. The old code has none of it.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-guidecats-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');
const sync = load('services/syncService.mts').default;
const library = load('routes/library.mts').default;

let server, base, markToken, guestToken, source;

async function call(method, route, { token = markToken, body } = {}) {
    const response = await fetch(`${base}${route}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    let json = null;
    try { json = await response.json(); } catch { /* no body */ }
    return { status: response.status, body: json };
}
const get = async (route, token) => (await call('GET', route, { token })).body;

// Fox Sports (stream 304) is listed under both USA and Sport.
const PLAYLIST = [
    [301, 'ABC', 'Australia'],
    [302, 'Seven', 'Australia'],
    [303, 'NBC', 'USA'],
    [304, 'Fox Sports', 'USA'],
    [304, 'Fox Sports', 'Sport'],
    [305, 'Kayo 1', 'Sport']
];
function playlist(channels) {
    return '#EXTM3U\n' + channels.map(([id, name, group]) =>
        `#EXTINF:-1 group-title="${group}",${name}\nhttp://provider.invalid/live/user/pass/${id}.ts`
    ).join('\n') + '\n';
}
async function syncWith(channels) {
    const originalFetch = global.fetch;
    global.fetch = async () => new Response(playlist(channels));
    try { await sync.syncSource(source.id); } finally { global.fetch = originalFetch; }
}
const names = rows => rows.map(r => r.name);
const ref = async (name) => {
    const c = (await get('/api/library/categories?all=1')).find(r => r.name === name);
    return { sourceId: c.sourceId, id: c.id };
};
const guideNames = async (token, query = '') => {
    const body = await get(`/api/library/guide?limit=500${query}`, token);
    return { total: body.total, names: body.channels.map(c => c.name) };
};

before(async () => {
    markToken = auth.generateToken(await db.users.create({ username: 'mark', role: 'admin' }));
    guestToken = auth.generateToken(await db.users.create({ username: 'guest', role: 'viewer' }));
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://provider.invalid/list.m3u' });
    await syncWith(PLAYLIST);

    const app = express();
    app.use(express.json());
    app.use('/api/info', load('routes/info'));
    app.use('/api/library', library);
    app.use('/api/me', load('routes/me'));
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

test('/api/info advertises guideCategories', async () => {
    assert.equal((await get('/api/info')).features.guideCategories, true);
});

test('an account that never chose sees every category in the provider order; ?all=1 adds hidden and position', async () => {
    const rows = await get('/api/library/categories');
    assert.deepEqual(names(rows), ['Australia', 'USA', 'Sport']);
    for (const r of rows) {
        assert.equal('hidden' in r, false, 'the old shape, unchanged');
        assert.equal(typeof r.sport, 'boolean');
    }
    const all = await get('/api/library/categories?all=1');
    assert.deepEqual(all.map(r => [r.name, r.hidden, r.position]), [['Australia', false, 0], ['USA', false, 1], ['Sport', false, 2]]);
});

test('PUT /api/me/guide-categories saves the order and the hidden set for this account only', async () => {
    const v0 = (await get('/api/library/guide/version')).version;
    const guestV0 = (await get('/api/library/guide/version', guestToken)).version;
    const [aus, usa, sport] = [await ref('Australia'), await ref('USA'), await ref('Sport')];
    const res = await call('PUT', '/api/me/guide-categories', { body: { order: [sport, aus, usa], hidden: [usa] } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map(r => [r.name, r.hidden, r.position]), [['Sport', false, 0], ['Australia', false, 1], ['USA', true, 2]]);

    assert.deepEqual(names(await get('/api/library/categories')), ['Sport', 'Australia'], 'hidden left out, the account order');
    assert.deepEqual(names(await get('/api/library/categories', guestToken)), ['Australia', 'USA', 'Sport'], 'another account is untouched');

    assert.notEqual((await get('/api/library/guide/version')).version, v0, 'the account\'s other devices reload');
    assert.equal((await get('/api/library/guide/version', guestToken)).version, guestV0, 'other accounts do not');
});

for (const indexed of [true, false]) {
    test(`the Guide's All leaves out the hidden category's channels, keeping one also listed in a shown one (index ${indexed ? 'on' : 'off'})`, async () => {
        library._setGuideIndexEnabled(indexed);
        try {
            const mine = await guideNames(markToken, '&hidden=omit');
            assert.equal(mine.names.includes('NBC'), false, 'NBC is only in USA, which is hidden');
            assert.ok(mine.names.includes('Fox Sports'), 'Fox Sports is in Sport too');
            assert.ok(mine.names.includes('ABC') && mine.names.includes('Kayo 1'));
            assert.equal(mine.total, mine.names.length);

            const guest = await guideNames(guestToken, '&hidden=omit');
            assert.ok(guest.names.includes('NBC'), 'another account still sees it');

            // 1026 (Codex, high): without hidden=omit the feed is whole: an app's Favourites are filtered from it.
            assert.ok((await guideNames(markToken)).names.includes('NBC'));

            // Paging by cursor and by offset gives the same list.
            const first = await get('/api/library/guide?limit=2&hidden=omit');
            const second = await get(`/api/library/guide?limit=500&hidden=omit&cursor=${encodeURIComponent(first.nextCursor)}`);
            assert.deepEqual([...first.channels, ...second.channels].map(c => c.name), mine.names);
            const byOffset = await get('/api/library/guide?limit=500&offset=2&hidden=omit');
            assert.deepEqual(byOffset.channels.map(c => c.name), mine.names.slice(2));

            // Asked for by name, the category still answers.
            const usa = await ref('USA');
            assert.ok((await guideNames(markToken, `&hidden=omit&category=${encodeURIComponent(usa.id)}`)).names.includes('NBC'));
        } finally {
            library._setGuideIndexEnabled(true);
        }
    });
}

test('/channels: All with hidden=omit leaves the hidden category out; without it, and search, ignore it', async () => {
    const all = (await get('/api/library/channels?limit=200&hidden=omit')).channels.map(c => c.name);
    assert.equal(all.includes('NBC'), false);
    assert.ok(all.includes('Fox Sports'));
    // 1026 (Codex, high): the web's Favourites and Live games read the whole list.
    assert.ok((await get('/api/library/channels?limit=200')).channels.some(c => c.name === 'NBC'));
    const found = (await get('/api/library/channels?search=NBC')).channels.map(c => c.name);
    assert.deepEqual(found, ['NBC']);
});

test('a category new to the account is shown at the end; one the provider drops leaves the list; it keeps the rest', async () => {
    await syncWith([...PLAYLIST.filter(([, , g]) => g !== 'Australia'), [306, 'Carols', 'Christmas']]);
    // A group new to the provider waits for the admin (web Sources); bringing it in shows it.
    const showGroup = (name, hidden) => {
        const d = sqlite.getDb();
        const c = d.prepare(`SELECT category_id FROM categories WHERE source_id = ? AND type = 'live' AND name = ?`).get(source.id, name);
        d.prepare(`UPDATE categories SET is_hidden = ? WHERE source_id = ? AND type = 'live' AND category_id = ?`).run(hidden ? 1 : 0, source.id, c.category_id);
        d.prepare(`UPDATE playlist_items SET is_hidden = ? WHERE source_id = ? AND type = 'live' AND category_id = ?`).run(hidden ? 1 : 0, source.id, c.category_id);
    };
    showGroup('Christmas', false);
    assert.deepEqual(names(await get('/api/library/categories')), ['Sport', 'Christmas']);
    const all = await get('/api/library/categories?all=1');
    assert.deepEqual(all.map(r => [r.name, r.hidden]), [['Sport', false], ['Christmas', false], ['USA', true]]);

    // The admin removes Sport from PigTV: it drops out of the account's list, and comes back in its place.
    showGroup('Sport', true);
    assert.deepEqual(names(await get('/api/library/categories?all=1')), ['Christmas', 'USA']);
    showGroup('Sport', false);

    await syncWith(PLAYLIST);
    assert.deepEqual(names(await get('/api/library/categories')), ['Sport', 'Australia'],
        'Australia comes back in its saved place');
});

test('a hidden category away for a while keeps its choice through a save made meanwhile (1026, Codex)', async () => {
    const [aus, usa, sport] = [await ref('Australia'), await ref('USA'), await ref('Sport')];
    assert.equal((await call('PUT', '/api/me/guide-categories', { body: { order: [aus, usa, sport], hidden: [aus] } })).status, 200);
    await syncWith(PLAYLIST.filter(([, , g]) => g !== 'Australia'));
    assert.deepEqual(names(await get('/api/library/categories?all=1')), ['USA', 'Sport']);
    assert.equal((await call('PUT', '/api/me/guide-categories', { body: { order: [sport, usa], hidden: [] } })).status, 200);
    await syncWith(PLAYLIST);
    const all = await get('/api/library/categories?all=1');
    assert.deepEqual(all.map(r => [r.name, r.hidden]), [['Sport', false], ['USA', false], ['Australia', true]]);
});

test('a category that comes back between the read and the save keeps its choice (1027, Codex round 2)', async () => {
    const [aus, usa, sport] = [await ref('Australia'), await ref('USA'), await ref('Sport')];
    assert.equal((await call('PUT', '/api/me/guide-categories', { body: { order: [usa, aus, sport], hidden: [aus] } })).status, 200);
    await syncWith(PLAYLIST.filter(([, , g]) => g !== 'Australia'));
    const read = await get('/api/library/categories?all=1'); // what Settings shows: Australia is away
    assert.deepEqual(names(read), ['USA', 'Sport']);
    await syncWith(PLAYLIST); // it comes back before the save
    const res = await call('PUT', '/api/me/guide-categories', { body: { order: [sport, usa], hidden: [] } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map(r => [r.name, r.hidden]), [['Sport', false], ['USA', false], ['Australia', true]]);
});

test('two empty lists reset the account to the provider order, everything shown (1028, Codex fix check)', async () => {
    const [aus, usa, sport] = [await ref('Australia'), await ref('USA'), await ref('Sport')];
    assert.equal((await call('PUT', '/api/me/guide-categories', { body: { order: [sport, usa, aus], hidden: [usa] } })).status, 200);
    const res = await call('PUT', '/api/me/guide-categories', { body: { order: [], hidden: [] } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map(r => [r.name, r.hidden]), [['Australia', false], ['USA', false], ['Sport', false]]);
    assert.deepEqual(names(await get('/api/library/categories')), ['Australia', 'USA', 'Sport']);
});

test('a body without both lists is a 400 and changes nothing (1026, Codex)', async () => {
    const before = (await get('/api/library/guide/version')).version;
    const all = await get('/api/library/categories?all=1');
    for (const body of [{}, { order: [] }, { hidden: [] }, { Order: [], Hidden: [] }]) {
        assert.equal((await call('PUT', '/api/me/guide-categories', { body })).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(await get('/api/library/categories?all=1'), all);
    assert.equal((await get('/api/library/guide/version')).version, before);
});

test('two hidden sets never share an index slice, whatever their ids hold (1026, Codex)', () => {
    const { hiddenSliceKey } = load('services/guideIndex.mts');
    assert.notEqual(hiddenSliceKey(new Set(['1:x', '1:y'])), hiddenSliceKey(new Set(['1:x\u00001:y'])));
    assert.notEqual(hiddenSliceKey(new Set(['1:a,b'])), hiddenSliceKey(new Set(['1:a', 'b'])));
    assert.equal(hiddenSliceKey(new Set(['1:b', '1:a'])), hiddenSliceKey(new Set(['1:a', '1:b'])));
});

test('bad bodies are 400s; unknown and repeated categories are dropped; showing everything again', async () => {
    assert.equal((await call('PUT', '/api/me/guide-categories', { body: { order: 'x' } })).status, 400);
    assert.equal((await call('PUT', '/api/me/guide-categories', { body: { order: [{ id: 'x' }], hidden: [] } })).status, 400);
    assert.equal((await call('PUT', '/api/me/guide-categories', { body: [] })).status, 400);
    const [aus, usa, sport] = [await ref('Australia'), await ref('USA'), await ref('Sport')];
    const res = await call('PUT', '/api/me/guide-categories', {
        body: { order: [aus, aus, { sourceId: source.id, id: 'No such' }, usa, sport], hidden: [] }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map(r => [r.name, r.hidden]), [['Australia', false], ['USA', false], ['Sport', false]]);
    assert.ok((await guideNames(markToken, '&hidden=omit')).names.includes('NBC'));
});

test('signed out is a 401', async () => {
    const res = await fetch(`${base}/api/me/guide-categories`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
});
