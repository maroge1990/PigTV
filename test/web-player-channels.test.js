'use strict';
// Mark's web design (23 Dec 2026): the player's Channels list and channel stepping. Number order, each channel once,
// without the categories hidden from the TV Guide; only the rows near the ones on screen are in the page. The real
// ChannelList in a vm with the fake DOM.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { browser } = require('./helpers/sportWeb');
const { webSource } = require('./helpers/webSource');

const channel = (n, more = {}) => ({ sourceId: 1, id: `p${n}`, stableId: `s${n}`, name: `Channel ${n}`, groupId: 'g', tvgLogo: null, ...more });

function list(channels, { categories = [], playing = channels[0], room = 420 } = {}) {
    const b = browser();
    const played = [], closed = [];
    b.context.app = { player: { play: (c) => played.push(c.id), closeList: () => closed.push(1) } };
    const container = b.document.createElement('div');
    container.id = 'channel-list';
    container.setAttribute('id', 'channel-list');
    b.document.body.appendChild(container);
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const ChannelList = vm.runInContext('ChannelList', b.context);
    const cl = new ChannelList();
    Object.assign(cl, { channels, categories });
    container.clientHeight = room;
    container.scrollTop = 0;
    // the fake page keeps only elements with an id: the box the rows go in
    const box = b.document.createElement('div');
    container.querySelector = (sel) => (sel === '.pl-rows' ? box : null);
    if (playing) { cl.currentChannel = playing; cl.setPlaying(playing); }
    const rows = () => [...box.innerHTML.matchAll(/data-channel-row="(\d+)"/g)].map(m => Number(m[1]));
    return { b, cl, box, container, played, closed, rows, ChannelList };
}
const ids = (cl) => Array.from(cl.getVisibleChannels(), c => c.id);

test('each channel once, in number order, without the hidden categories', () => {
    const channels = [channel(1), channel(2), channel(1, { id: 'p9', groupId: 'other' }), channel(3, { groupId: 'shop' }), channel(4)];
    const { cl } = list(channels, { categories: [{ sourceId: 1, id: 'g', hidden: false }, { sourceId: 1, id: 'shop', hidden: true }] });
    assert.deepEqual(ids(cl), ['p1', 'p2', 'p4']);
    cl.categories = [{ sourceId: 2, id: 'shop', hidden: true }];
    assert.deepEqual(ids(cl), ['p1', 'p2', 'p3', 'p4'], 'the same category id at another provider hides nothing here');
});

test('nothing is drawn until the list opens; it opens at the channel playing, with only the rows near it', () => {
    const channels = Array.from({ length: 500 }, (_, i) => channel(i + 1));
    const { cl, box, container, rows, ChannelList } = list(channels, { playing: channels[250] });
    cl.render();
    assert.equal(box.innerHTML, '');
    cl.setListOpen(true);
    assert.match(container.innerHTML, new RegExp(`height:${500 * ChannelList.ROW}px`), 'the whole list can be scrolled');
    assert.ok(rows().includes(250));
    assert.ok(rows().length < 30, `only what is near: ${rows().length} rows`);
    assert.match(box.innerHTML, /data-channel-row="250" aria-current="true"/);
    assert.equal((box.innerHTML.match(/aria-current/g) || []).length, 1);
    container.scrollTop = 0;
    container.listeners.scroll.forEach(fn => fn({}));
    assert.equal(rows()[0], 0, 'scrolled: the rows there');
    assert.ok(!rows().includes(250));
    cl.setPlaying(channels[1]);
    assert.match(box.innerHTML, /data-channel-row="1" aria-current="true"/, 'the ring follows what plays');
});

test('a row: the logo or the name, a ★ for a favourite, what is on; names are never markup', () => {
    const { cl, box } = list([channel(1, { name: '<b>Nine</b>', tvgLogo: '/api/logo/1', now: { title: 'News & weather', startTime: 0, endTime: 9e15 } }), channel(2)]);
    cl.isFavouriteKey = (key) => key === '1:s1';
    cl.setListOpen(true);
    assert.match(box.innerHTML, /aria-label="Watch &lt;b&gt;Nine&lt;\/b&gt;, favourite, News &amp; weather"/);
    assert.doesNotMatch(box.innerHTML, /<b>Nine/);
    assert.match(box.innerHTML, /<img src="\/api\/logo\/1"/);
    assert.match(box.innerHTML, /class="pl-tile no-logo" aria-hidden="true"><b>Channel 2<\/b>/);
    assert.equal((box.innerHTML.match(/class="star"/g) || []).length, 1);
});

test('choosing a row closes the list and plays it; the one playing is not started again', () => {
    const { cl, played, closed } = list([channel(1), channel(2)]);
    cl.setListOpen(true);
    cl.chooseRow(1);
    assert.deepEqual(played, ['p2']);
    cl.chooseRow(0);
    assert.deepEqual(played, ['p2'], 'still the one playing');
    assert.equal(closed.length, 2);
});

test('↑ and ↓ in the list move between rows and stop at its ends, without changing the channel', () => {
    const { cl, played } = list([channel(1), channel(2), channel(3)]);
    cl.setListOpen(true);
    const focused = [];
    cl.focusRow = (i) => focused.push(i);
    const press = (key, at) => {
        const e = { key, target: { getAttribute: () => at }, preventDefault() {}, stopPropagation() { this.stopped = true; } };
        cl.moveInList(e);
        return e;
    };
    assert.equal(press('ArrowDown', '0').stopped, true, 'the player does not hear it');
    press('ArrowDown', '2');
    press('ArrowUp', '0');
    assert.deepEqual(focused, [1, 2, 0]);
    assert.deepEqual(played, []);
});

test('scrolled past the focused row, the list keeps the keyboard and goes on from what is on screen', () => {
    const channels = Array.from({ length: 500 }, (_, i) => channel(i + 1));
    const { cl, container, b, ChannelList } = list(channels);
    cl.setListOpen(true);
    b.document.activeElement = { getAttribute: (k) => (k === 'data-channel-row' ? '0' : null) };
    container.focus = () => { b.document.activeElement = container; };
    container.scrollTop = 100 * ChannelList.ROW;
    container.listeners.scroll.forEach(fn => fn({}));
    assert.equal(b.document.activeElement, container);
    const focused = [];
    cl.focusRow = (i) => focused.push(i);
    cl.moveInList({ key: 'ArrowDown', target: container, preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(focused, [100]);
});

test('stepping: the next channel of the list, round the end, passing hidden ones', () => {
    const channels = [channel(1), channel(2, { groupId: 'shop' }), channel(3)];
    const { cl, played } = list(channels, { categories: [{ sourceId: 1, id: 'shop', hidden: true }] });
    cl.step(1);
    cl.step(1);
    cl.step(-1);
    assert.deepEqual(played, ['p3', 'p1', 'p3']);
});

test('clock words are sentence case', () => {
    const { ChannelList } = list([channel(1)]);
    assert.equal(ChannelList.clockWords('LIVE'), 'Live');
    assert.equal(ChannelList.clockWords("67'"), "67'");
    assert.equal(ChannelList.clockWords('Q2 5:00'), 'Q2 5:00');
});
