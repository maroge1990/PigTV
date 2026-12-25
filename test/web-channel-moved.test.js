const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

// #657: a tab left open while a provider update moves its list. The channel list is read once per tab and the guide again
// every few minutes, and an M3U channel's id is its line, so the guide's "pos_4" is not the list's. The real app, channel
// list, guide and player scripts: what is asked of the player is checked. On the old code Delta played Echo.
const rows = (names) => names.map((name, i) => ({ sourceId: 1, id: `pos_${i + 1}`, stableId: `s-${name}`, name, category: 'News' }));
const BEFORE = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo'];
const AFTER = ['New', ...BEFORE];

async function tab({ storage = new Map() } = {}) {
    let listed = rows(BEFORE), reads = 0;
    const store = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) };
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
        document: { addEventListener() {}, querySelectorAll: () => [], getElementById: () => null, querySelector: () => null },
        history: { pushState() {}, replaceState() {}, back() {} }, localStorage: store, sessionStorage: store,
        API: { sources: { getAll: async () => [{ id: 1, type: 'm3u', enabled: true }] },
            library: { categories: async () => [], favourites: async () => [], allChannels: async () => { reads++; return listed; } } }
    });
    context.window = context;
    loadUi(context);
    for (const f of ['app.js', 'components/ChannelList.js', 'components/EpgGuide.js', 'components/VideoPlayer.js']) vm.runInContext(webSource(`js/${f}`), context);
    const make = (name) => Object.create(vm.runInContext(name, context).prototype);
    const played = [], app = make('App'), list = make('ChannelList'), player = make('VideoPlayer');
    Object.assign(list, { channels: [], sources: [], categories: [], favoriteKeys: new Set(), render() {} });
    Object.assign(player, { play: (channel) => { played.push(channel); }, userStop() {} });
    Object.assign(app, { currentPage: 'guide', currentUser: { id: 5 }, pages: { live: {}, guide: {}, sports: {} }, channelList: list, player });
    context.app = app;
    await list.reload();
    return { context, app, list, player, played, storage, toasts: context.toasts, reads: () => reads,
        guide: make('EpgGuide'), move: (names) => { listed = rows(names); return listed; } };
}
const pressed = (guide, row) => guide.playChannel(row.name, row.id, row.sourceId, row.stableId);

test('a channel pressed in a guide newer than the channel list plays, not the one that had its line', async () => {
    const t = await tab();
    const guideRow = t.move(AFTER).find(r => r.name === 'Delta');
    assert.equal(t.list.findChannel(1, guideRow.id).name, 'Echo', 'its line is Echo in the list this tab holds');
    await pressed(t.guide, guideRow);
    assert.deepEqual(t.played.map(c => c.stableId), ['s-Delta']);
    assert.equal(t.reads(), 1, 'known by its identity: nothing is read again');
});

test('a channel added since the tab was opened plays: the list is read again; one that is really gone says so', async () => {
    const t = await tab();
    await pressed(t.guide, t.move(AFTER)[0]);
    assert.deepEqual(t.played.map(c => c.name), ['New']);
    assert.equal(t.reads(), 2);
    await pressed(t.guide, { sourceId: 1, id: 'pos_2', stableId: 's-Gone', name: 'Gone' });
    assert.equal(t.played.length, 1);
    assert.match(t.toasts.at(-1)[0], /isn’t in your channel list/);
});

test('Resume after a reload, and the remembered channel, are the one that was watched', async () => {
    const storage = new Map(), first = await tab({ storage });
    const bravo = first.list.findChannel(1, 'pos_2');
    first.player.rememberForReload(bravo);
    first.player.rememberChannel(bravo);
    const t = await tab({ storage });
    t.move([...BEFORE].reverse());
    await t.list.reload();
    assert.equal(t.player.savedChannel().name, 'Bravo');
    t.player.offerAfterReload();
    await t.toasts.at(-1)[1].action.run();
    assert.deepEqual(t.played.map(c => c.name), ['Bravo']);
});

test('a channel saved before identities were kept is still found by its id', async () => {
    const t = await tab({ storage: new Map([['pigtv_last_channel:5', JSON.stringify({ sourceId: 1, id: 'pos_2' })]]) });
    assert.equal(t.player.savedChannel().name, 'Bravo');
});

test('the previous channel and the remembered sound choice follow the channel when the list has moved', async () => {
    const t = await tab();
    const [alpha, bravo] = t.list.channels;
    t.player.rememberAudioEncode(alpha, true);
    Object.assign(t.player, { currentChannel: bravo, _previousChannel: alpha });
    t.move(AFTER);
    await t.list.reload();
    t.player.lastChannel();
    assert.equal(t.played.at(-1).name, 'Alpha');
    assert.equal(t.player.needsAudioEncode(t.list.findChannel(1, null, 's-Alpha')), true);
    assert.equal(t.player.needsAudioEncode(t.list.findChannel(1, 'pos_1')), false, 'New, on the line that was Alpha’s');
});

test('a live game’s channel in the player’s list is found by its identity too', async () => {
    const t = await tab();
    const delta = { ...t.move(AFTER).find(r => r.name === 'Delta') };
    await t.list.selectChannel({ sourceId: 1, channelId: delta.id, stableId: delta.stableId }, { channel: delta });
    assert.equal(t.played.at(-1).name, 'Delta');
});

test('the favourite of a channel shown by Search is that channel’s, not the one now at its place', async () => {
    const t = await tab(); // pos_2 is Bravo
    const old = { sourceId: 1, id: 'pos_2', stableId: 's-Delta', name: 'Delta' };
    const asked = [];
    t.list.isFavouriteKey = (key) => key;
    t.list.favStore = () => ({ toggle: async (c) => asked.push(c.stableId) });
    assert.equal(t.list.isFavorite(1, 'pos_2', old), t.list.favKey(old));
    await t.list.toggleFavorite(1, 'pos_2', old);
    assert.deepEqual(asked, ['s-Delta']);
});
