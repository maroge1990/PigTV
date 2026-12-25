const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');
const { settingsSource, newSettingsPage } = require('./helpers/settingsPage');

// #656: a Settings page left open while a provider update moves its list. The real panels (Manage content, Channel numbers,
// EPG matching) against the real routes and a real M3U sync. An M3U channel's id is its line, so on the old code a save
// from the page landed on the channel now at that line: hiding Delta hid Charlie.
const sandbox = serverSandbox('list-moved');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.env.PIGTV_DB_BACKUPS = '0';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;

const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'];
const BASE = NAMES.map((name, i) => [name, 'News', 101 + i]);
const HEADING = ['##### NEWS #####', 'News', null]; // its address names no channel: every heading has the same one
let source, server, base, token;

async function syncWith(channels) {
    const text = ['#EXTM3U', ...channels.flatMap(([name, group, id]) => [`#EXTINF:-1 tvg-id="" group-title="${group}",${name}`,
        id === null ? 'http://p.invalid/' : `http://p.invalid/live/u/p/${id}.ts`])].join('\n');
    const original = global.fetch;
    global.fetch = async () => new Response(text);
    try { await sync.syncSource(source.id); } finally { global.fetch = original; }
}

before(async () => {
    token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://p.invalid/list.m3u' });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth.mts').default); // configures the jwt strategy
    app.use('/api/sources', load('routes/sources.mts').default);
    app.use('/api/channels', auth.requireAuth, load('routes/channels.mts').default);
    app.use('/api/lineup', load('routes/lineup.mts').default);
    app.use('/api/epg', load('routes/epg.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
    await syncWith(BASE);
    const d = sqlite.getDb();
    d.prepare('UPDATE playlist_items SET is_hidden = 0').run();
    d.prepare('UPDATE categories SET is_hidden = 0').run();
    d.prepare('DELETE FROM hidden_channels').run();
});
after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

/** The page's own scripts, talking to the test's server. */
function page() {
    const elements = {};
    const el = (id) => (elements[id] ||= { id, innerHTML: '', textContent: '', value: '', disabled: false, hidden: false,
        classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelectorAll: () => [], querySelector: () => null });
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} }, setTimeout: () => 0, clearTimeout() {}, CSS: { escape: s => s }, Icons: { chevronDown: '' },
        localStorage: { getItem: () => token, setItem() {}, removeItem() {} }, confirm: () => true,
        document: { getElementById: (id) => (id === 'content-new-groups' ? null : el(id)), querySelectorAll: () => [], querySelector: () => null },
        fetch: (url, options = {}) => fetch(base + url, { ...options, headers: { ...options.headers, Authorization: `Bearer ${token}` } })
    });
    context.window = context;
    loadUi(context);
    vm.runInContext(`${webSource('js/api.js')}\nwindow.API = API;`, context);
    vm.runInContext(webSource('js/components/SourceManager.js'), context);
    vm.runInContext(settingsSource(), context);
    return { context, elements, settings: newSettingsPage(context) };
}
async function manageContent() {
    const p = page();
    const manager = new p.context.SourceManager();
    await manager.loadContentTree(source.id);
    /** Press the box of the nth channel called `name`. */
    const tick = (name, visible, nth = 0) => {
        const item = manager.treeData.groups.flatMap(g => g.items).filter(i => i.name === name)[nth];
        manager.toggleVisibility({ dataset: { type: item.type, id: item.id }, checked: visible, closest: () => null });
    };
    return { ...p, manager, tick };
}
const hidden = () => sqlite.getDb().prepare(`SELECT name FROM playlist_items WHERE source_id = ? AND is_hidden = 1 ORDER BY sort_order`).all(source.id).map(r => r.name);
const pending = (manager) => manager.treeData.groups.flatMap(g => g.items).filter(i => manager.hiddenSet.has(`channel:${i.id}`) !== manager.originalHiddenSet.has(`channel:${i.id}`)).length;

test('Manage content hides the channel that was unticked, wherever the list has it now, and Undo shows it again', async () => {
    const { manager, tick } = await manageContent();
    await syncWith([['New', 'News', 100], ...BASE]);
    tick('Delta', false);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Delta']);
    await syncWith([...BASE].reverse());
    await manager.undoLastSave();
    assert.deepEqual(hidden(), []);
});

test('Manage content tells two copies of a channel in one group apart, and a heading', async () => {
    const list = [HEADING, ['Alpha', 'News', 101], ['Alpha', 'News', 101], ['Bravo', 'News', 102]];
    await syncWith(list);
    const { manager, tick } = await manageContent();
    await syncWith([['New', 'News', 100], ...list]);
    tick('Alpha', false, 1);
    tick(HEADING[0], false);
    await manager.saveContentChanges();
    const rows = sqlite.getDb().prepare('SELECT name, is_hidden FROM playlist_items WHERE source_id = ? ORDER BY sort_order').all(source.id);
    assert.deepEqual(rows.map(r => `${r.name}:${r.is_hidden}`), ['New:0', '##### NEWS #####:1', 'Alpha:0', 'Alpha:1', 'Bravo:0']);
});

test('Manage content: of the headings that share an address, the one that was unticked is hidden, by its name', async () => {
    const heading = (name) => [name, 'News', null];
    const list = [heading('## ONE ##'), heading('## TWO ##'), ...BASE];
    await syncWith(list);
    const { context, manager, tick } = await manageContent();
    await syncWith([heading('## NEW ##'), ...list]);
    tick('## TWO ##', false);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['## TWO ##']);
    await manager.undoLastSave();
    assert.deepEqual(hidden(), []);
    // One that is gone: nothing is hidden in its place, and the tick on another heading is still that heading's.
    await syncWith([heading('## NEW ##'), heading('## THREE ##'), ...list.slice(1)]);
    tick('## ONE ##', false);
    tick('## TWO ##', false);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), []);
    assert.match(context.toasts.at(-1)[0], /changed its channel list/);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['## TWO ##']);
});

test('Manage content: a line that is gone is never taken for the one left at its address, nor for its last copy', async () => {
    for (const [list, left, name, nth] of [
        [[['## ONE ##', 'News', null], ['## TWO ##', 'News', null]], 1, '## ONE ##', 0],
        [[['Alpha', 'News', 101], ['Alpha', 'News', 101]], 1, 'Alpha', 0],
        [[['Alpha', 'News', 101], ['Alpha', 'News', 101]], 1, 'Alpha', 1]]) {
        await syncWith([...list, ['Bravo', 'News', 102]]);
        const { context, manager, tick } = await manageContent();
        await syncWith([list[left], ['Bravo', 'News', 102]]);
        tick(name, false, nth);
        await manager.saveContentChanges();
        assert.deepEqual(hidden(), []);
        assert.match(context.toasts.at(-1)[0], /changed its channel list/);
        await manager.saveContentChanges();
        assert.deepEqual(hidden(), [], 'nor by a second press');
    }
});

test('Manage content hides a channel the provider has renamed since', async () => {
    const { manager, tick } = await manageContent();
    await syncWith([['New', 'News', 100], ...BASE.map(([name, ...rest]) => [name === 'Delta' ? 'Delta HD' : name, ...rest])]);
    tick('Delta', false);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Delta HD']);
});

test('a channel ticked in Manage content that the provider dropped: nothing is changed, the list is read again, the other ticks stay', async () => {
    const { context, manager, tick } = await manageContent();
    await syncWith([['New', 'News', 100], ...BASE.filter(([name]) => name !== 'Delta')]);
    tick('Delta', false);
    tick('Echo', false);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), [], 'all or nothing');
    assert.match(context.toasts.at(-1)[0], /changed its channel list/);
    assert.deepEqual(Array.from(manager.treeData.groups.flatMap(g => g.items), i => i.name), ['New', 'Alpha', 'Bravo', 'Charlie', 'Echo']);
    assert.equal(pending(manager), 1);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Echo']);
});

const numbers = () => Object.fromEntries(sqlite.getDb().prepare(`SELECT p.name, n.number FROM playlist_items p JOIN channel_numbers n
    ON n.source_id = p.source_id AND n.channel_key = COALESCE(p.stable_id, p.item_id) WHERE p.source_id = ?`).all(source.id).map(r => [r.name, r.number]));

test('Channel numbers gives the number to the channel it was typed for; one that is gone changes nothing and keeps the other', async () => {
    const { settings, elements } = page();
    const lineup = settings.lineup;
    Object.assign(lineup, { lineupEdits: new Map(), lineupQuery: '' });
    await lineup.loadLineup();
    const type = (name, number) => lineup.editLineupNumber(lineup.lineupKey(lineup.lineup.find(r => r.name === name)), number);
    await syncWith([['New', 'News', 100], ...BASE]);
    type('Delta', '777');
    await lineup.saveLineup();
    assert.equal(numbers().Delta, 777);
    assert.equal(numbers().Charlie === 777, false);

    await syncWith(BASE.filter(([name]) => name !== 'Bravo'));
    type('Bravo', '801');
    type('Echo', '802');
    await lineup.saveLineup();
    assert.notEqual(numbers().Echo, 802, 'all or nothing');
    assert.match(elements['lineup-status'].textContent, /changed its channel list/);
    assert.deepEqual([...lineup.lineupEdits.values()], ['802']);
    await lineup.saveLineup();
    assert.equal(numbers().Echo, 802);
});

test('EPG matching maps, and unmaps, the channel that was pressed', async () => {
    const { settings, elements } = page();
    const epg = settings.epgMatching;
    Object.assign(epg, { epgUnmatched: [], epgMappings: [], epgFilter: '', epgSelected: null, epgSearchResults: [] });
    await epg.loadEpgMatching();
    const mapped = () => sqlite.getDb().prepare(`SELECT p.name FROM epg_mappings m JOIN playlist_items p ON p.source_id = m.source_id AND p.stable_id = m.channel_key`).all().map(r => r.name);
    const keyOf = (list, name) => epg.epgKey(list.find(r => r.name === name));
    await syncWith([['New', 'News', 100], ...BASE]);
    await epg.mapEpgChannel(keyOf(epg.epgUnmatched, 'Delta'), 'delta.au');
    assert.deepEqual(mapped(), ['Delta']);
    await syncWith(BASE);
    await epg.mapEpgChannel(keyOf(epg.epgMappings, 'Delta'), null);
    assert.deepEqual(mapped(), []);
    await syncWith(BASE.slice(1));
    await epg.mapEpgChannel(keyOf(epg.epgUnmatched, 'Alpha'), 'alpha.au');
    assert.match(elements['epg-match-status'].textContent, /changed its channel list/);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM epg_mappings').get().n, 0);
});

test('an admin script that names only the position still works', async () => {
    const post = (url, body, method = 'POST') => fetch(base + url, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` } });
    const id = sqlite.getDb().prepare(`SELECT item_id FROM playlist_items WHERE name = 'Bravo'`).get().item_id;
    assert.equal((await post('/api/channels/hide/bulk', { items: [{ sourceId: source.id, itemType: 'channel', itemId: id }] })).status, 200);
    assert.deepEqual(hidden(), ['Bravo']);
    assert.equal((await post('/api/lineup/numbers', { numbers: [{ sourceId: source.id, id, number: 900 }] }, 'PUT')).status, 200);
    assert.equal(numbers().Bravo, 900);
});

// #661: shows go before hides, in separate requests, and showing a group shows every channel in it.
async function halfSaved(fail) {
    const p = await manageContent();
    p.manager.setAllVisibility(false);
    await p.manager.saveContentChanges();
    assert.deepEqual(hidden(), NAMES);
    p.tick('Bravo', true); // shows the group; the other four stay unticked
    const api = p.context.API.channels, saved = { bulkShow: api.bulkShow, bulkHide: api.bulkHide };
    fail(api, saved);
    await p.manager.saveContentChanges();
    assert.deepEqual(hidden(), [], 'the group was shown with every channel in it');
    Object.assign(api, saved);
    return p;
}

test('a save in Manage content that fails half way says so; Save again finishes it, but not during a sync', async () => {
    const flags = (hide) => sqlite.getDb().prepare('UPDATE playlist_items SET is_hidden = ?').run(hide);
    const isSyncing = sync.isSyncing;
    const { context, manager } = await manageContent();
    manager.setAllVisibility(false);
    await manager.saveContentChanges();
    manager.toggleVisibility({ dataset: { type: 'channel', id: manager.treeData.groups[0].items[1].id }, checked: true, closest: () => null });
    const hide = context.API.channels.bulkHide;
    context.API.channels.bulkHide = async (items) => { // a sync begins between the two requests, its rows not yet put right
        flags(1);
        sync.isSyncing = () => true;
        return hide(items);
    };
    try {
        await manager.saveContentChanges();
        assert.match(context.toasts.at(-1)[0], /Only some of the changes were saved\. Channels are being updated/);
        await manager.saveContentChanges();
        assert.match(context.toasts.at(-1)[0], /being updated from the provider\. Press Save again when/);
    } finally { sync.isSyncing = isSyncing; context.API.channels.bulkHide = hide; flags(0); }
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Alpha', 'Charlie', 'Delta', 'Echo']);
});

test('a save whose answer was lost is read again by the next Save, also when the tick was put back', async () => {
    const { manager } = await halfSaved((api, { bulkShow }) => {
        api.bulkShow = async (items) => { await bulkShow(items); throw new TypeError('Failed to fetch'); };
    });
    manager.setAllVisibility(false);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), NAMES);
});

test('Undo after a save that took two goes puts back what was there before the first', async () => {
    const { manager } = await halfSaved((api, { bulkShow }) => {
        api.bulkShow = async (items) => { await bulkShow(items); throw new TypeError('Failed to fetch'); };
    });
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Alpha', 'Charlie', 'Delta', 'Echo']);
    await manager.undoLastSave();
    assert.deepEqual(hidden(), NAMES);
});

test('a save that was all done but never answered: Save again reloads the channels and offers Undo', async () => {
    const { context, manager, tick } = await manageContent();
    let reloads = 0;
    context.app = { channelList: { loadChannels: async () => { reloads++; } } };
    tick('Delta', false);
    const hide = context.API.channels.bulkHide;
    context.API.channels.bulkHide = async (items) => { await hide(items); throw new TypeError('Failed to fetch'); };
    await manager.saveContentChanges();
    context.API.channels.bulkHide = hide;
    assert.equal(reloads, 0);
    await manager.saveContentChanges();
    assert.equal(reloads, 1);
    await manager.undoLastSave();
    assert.deepEqual(hidden(), []);
});

test('EPG matching and Channel numbers take a channel whose id is the provider’s own as it is, renamed or not', () => {
    const { listedNow } = load('services/listedChannel.mts');
    const row = { item_id: 'x-9', stable_id: null, name: 'New name' };
    const db = { prepare: () => ({ get: () => row }) };
    assert.equal(listedNow(db, { sourceId: 1, id: 'x-9', name: 'Old name' }), 'x-9');
    row.item_id = 'pos_9';
    assert.equal(listedNow(db, { sourceId: 1, id: 'pos_9', name: 'Old name' }), null);
});

test('a refused save keeps the tick of a heading that has its address to itself now, and of one that shares it now', async () => {
    const heading = (name) => [name, 'News', null];
    await syncWith([heading('## ONE ##'), heading('## TWO ##'), ...BASE]);
    const { manager, tick } = await manageContent();
    await syncWith([heading('## TWO ##'), ...BASE]);
    for (const name of ['## ONE ##', '## TWO ##', 'Echo']) tick(name, false);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), []);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['## TWO ##', 'Echo']);
    tick('## TWO ##', true);
    tick('Alpha', false);
    await syncWith([heading('## NEW ##'), heading('## TWO ##'), ...BASE.slice(1)]);
    await manager.saveContentChanges(); // Alpha is gone
    await manager.saveContentChanges();
    assert.equal(hidden().includes('## TWO ##'), false);
});

// Undo of a save finished later goes back to before it began, by whatever way it was finished, and leaves what came since.
const failOnce = (api, name, error) => { const real = api[name]; api[name] = async () => { api[name] = real; throw error; }; };

test('Undo leaves a group the provider added since the save as it is: hidden', async () => {
    const { manager } = await halfSaved((api) => failOnce(api, 'bulkHide', new TypeError('Failed to fetch')));
    await syncWith([...BASE, ['Brand New', 'Extra', 300]]);
    assert.deepEqual(hidden(), ['Brand New']);
    await manager.saveContentChanges();
    await manager.undoLastSave();
    assert.deepEqual(hidden(), [...NAMES, 'Brand New']);
});

test('Undo after a save that was declined, or refused for a changed list, on its second go', async () => {
    const declined = await halfSaved((api) => failOnce(api, 'bulkHide', new TypeError('Failed to fetch')));
    const { manager, context } = declined;
    const counts = manager.pendingCounts;
    manager.pendingCounts = function () { return { ...counts.call(this), hide: 51 }; };
    context.confirm = () => false;
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), []);
    context.confirm = () => true;
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Alpha', 'Charlie', 'Delta', 'Echo']);
    await manager.undoLastSave();
    assert.deepEqual(hidden(), NAMES);

    sqlite.getDb().prepare('UPDATE playlist_items SET is_hidden = 0').run();
    const refused = await halfSaved((api) => failOnce(api, 'bulkHide', Object.assign(new Error('changed'), { status: 409, code: 'channel-list-changed' })));
    await refused.manager.saveContentChanges();
    await refused.manager.undoLastSave();
    assert.deepEqual(hidden(), NAMES);
});

test('Undo does nothing while the list could not be read, and works once it is', async () => {
    const { context, manager, tick } = await manageContent();
    tick('Delta', false);
    await manager.saveContentChanges();
    tick('Delta', true);
    tick('Bravo', false);
    failOnce(context.API.channels, 'bulkHide', Object.assign(new Error('changed'), { status: 409, code: 'channel-list-changed' }));
    failOnce(context.API.sources, 'catalogue', new TypeError('Failed to fetch'));
    await manager.saveContentChanges(); // Delta was shown, Bravo refused, and the list not read
    await manager.undoLastSave();
    assert.deepEqual(hidden(), []);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Bravo']);
    await manager.undoLastSave();
    assert.deepEqual(hidden(), ['Delta']);
});

test('copies that were all hidden, or all shown, stay so when their number changes', async () => {
    const twice = [['Alpha', 'News', 101], ...BASE.slice(0, 3)]; // Alpha, Alpha, Bravo, Charlie
    await syncWith(twice);
    const { manager, tick } = await manageContent();
    manager.setAllVisibility(false);
    await manager.saveContentChanges();
    await syncWith(twice.slice(1));
    tick('Bravo', true); // the group is shown, then hiding the others is refused: a copy is gone
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), []);
    await manager.saveContentChanges();
    assert.deepEqual(hidden(), ['Alpha', 'Charlie']);
    tick('Alpha', true);
    await manager.saveContentChanges();
    await syncWith(twice);
    await manager.loadContentTree(source.id);
    await manager.undoLastSave();
    assert.deepEqual(hidden(), ['Alpha', 'Alpha', 'Charlie']);
});
