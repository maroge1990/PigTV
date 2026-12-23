const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

// #292 (1): ChannelList.loadChannels ignored a load asked for while another was in flight and drew the earlier one's
// rows. The real loader, with API calls that are answered when the test says so.
const read = (f) => webSource(f);

function setup() {
    const pending = [];
    let asked = 0;
    const API = { library: {
        categories: () => new Promise(res => pending.push(() => res([]))),
        allChannels: () => { const n = ++asked; return Promise.resolve([{ sourceId: 1, id: `c${n}`, name: `Load ${n}`, category: 'x' }]); },
        favourites: () => Promise.resolve([])
    } };
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        window: {}, API,
        document: { addEventListener() {}, getElementById: () => null, createElement: () => ({ dataset: {}, style: {}, className: '', querySelector: () => null, querySelectorAll: () => [], addEventListener() {} }) },
        Icons: { favorite: '', favoriteOutline: '' }, localStorage: { getItem: () => null, setItem() {} }
    });
    loadUi(context);
    vm.runInContext(webSource('js/components/ChannelList.js'), context);
    const ChannelList = vm.runInContext('ChannelList', context);
    const list = Object.create(ChannelList.prototype);
    const drawn = [];
    Object.assign(list, {
        sources: [{ id: 1, enabled: true, type: 'm3u' }],
        container: {}, favoriteKeys: new Set(), favoriteRows: [],
        render() { drawn.push(this.channels.map(c => c.name)); }
    });
    return { list, pending, drawn };
}
const settle = () => new Promise(r => setImmediate(r));

test('a load asked for while another is in flight is the one drawn, not the earlier one', async () => {
    const { list, pending, drawn } = setup();
    const first = list.loadChannels();
    const second = list.loadChannels();
    await settle();
    assert.equal(pending.length, 2, 'the second started its own load');
    pending[1](); // the newer load answers first
    await second;
    pending[0](); // the earlier one answers late
    await first;
    assert.deepEqual(drawn, [['Load 2']], 'only the latest is drawn');
    assert.equal(list.isLoading, false);
});

test('an earlier load that answers first is dropped too', async () => {
    const { list, pending, drawn } = setup();
    const first = list.loadChannels();
    const second = list.loadChannels();
    await settle();
    pending[0]();
    await first;
    assert.deepEqual(drawn, [], 'the stale rows are not drawn');
    pending[1]();
    await second;
    assert.deepEqual(drawn, [['Load 2']]);
});

