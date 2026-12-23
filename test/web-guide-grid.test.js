const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument, FakeEvent } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');

// The TV Guide of the web design (Mark, 22 Dec 2026): what a click does, the day buttons, the categories an account hides
// (C-AB), the phone's rows, and where the grid stands. The real EpgGuide with its parts; no server.
const MIN = 60000, HOUR = 60 * MIN;
const T0 = new Date(2026, 11, 23, 14, 40).getTime(); // a Wednesday, 2:40 pm here

function browser({ now = T0, phone = false } = {}) {
    const document = createDocument();
    document.body.innerHTML = '<button id="guide-category"></button><div id="guide-days"></div><div id="epg-grid"></div>';
    const toasts = [];
    const context = vm.createContext({
        console: { ...console, error() {} }, document, setTimeout, clearTimeout, setInterval: () => 7, clearInterval() {}, CSS: { escape: (s) => s },
        matchMedia: (q) => ({ matches: phone && /max-width/.test(q) }), API: {}
    });
    context.window = context;
    vm.runInContext(`Date.now = () => ${now}`, context);
    loadUi(context);
    context.UI.toast = (text) => { toasts.push(text); };
    context.app = { currentPage: 'guide', visits: [], navigateTo(...a) { this.visits.push(a); } };
    vm.runInContext(webSource('js/components/EpgGuide.js'), context);
    const guide = new context.EpgGuide();
    const did = [];
    guide.playChannel = (name) => { did.push(['watch', name]); };
    guide.showProgramDetails = (d) => { did.push(['details', d.title]); };
    return { context, document, guide, did, toasts, clock: (t) => vm.runInContext(`Date.now = () => ${t}`, context) };
}
const prog = (title, start, end) => ({ title, description: '', startMs: start, stopMs: end, start: new Date(start).toISOString(), stop: new Date(end).toISOString() });
const channel = (id, over = {}) => ({ id, sourceId: 1, stableId: `s${id}`, name: `Channel ${id}`, category: '1:a', groupTitle: 'News', programmes: [], ...over });
const names = (guide) => Array.from(guide.filteredChannels, (c) => c.id);

/** A row as the page holds it (the fake document does not parse markup). */
function row(document, guide, ch, programme) {
    const el = (cls, parent, data = {}) => { const n = document.createElement('div'); n.className = cls; n.dataset = data; for (const k of Object.keys(data)) n.setAttribute(`data-${k}`, data[k]); parent.appendChild(n); return n; };
    const line = el('epg-channel-row', guide.container, { sourceId: '1', channelId: ch.id, channelName: ch.name, index: '0' });
    const tile = el('epg-channel-info', line);
    const cell = el('epg-program', line, programme ? { title: programme.title, start: programme.start, stop: programme.stop } : {});
    return { tile, cell, title: el('epg-program-title', cell), more: el('epg-more', cell) };
}

test('a click on what is on now watches it; on a later programme opens its window; ⋯ and a right-click always open the window', () => {
    const { guide, document, did } = browser();
    const ch = channel('7'), now = prog('Now', T0 - HOUR, T0 + HOUR), later = prog('Later', T0 + HOUR, T0 + 2 * HOUR);
    guide.rows = [ch];
    const a = row(document, guide, ch, now), b = row(document, guide, ch, later), none = row(document, guide, ch, null);
    a.title.click(); b.title.click(); none.title.click();
    assert.deepEqual(did, [['watch', 'Channel 7'], ['details', 'Later'], ['watch', 'Channel 7']], 'a channel with no guide can be watched');
    did.length = 0;
    a.more.click();
    const right = new FakeEvent('contextmenu', { bubbles: true });
    a.title.dispatchEvent(right);
    assert.deepEqual(did, [['details', 'Now'], ['details', 'Now']]);
    assert.ok(right.defaultPrevented, 'instead of the browser\'s own menu');
});

test('a click after the programme ended goes by the clock, not by how the cell was drawn', () => {
    const { guide, document, did, clock } = browser();
    const ch = channel('7'), cell = row(document, guide, ch, prog('Now', T0 - HOUR, T0 + MIN));
    guide.rows = [ch];
    clock(T0 + 2 * MIN);
    cell.title.click();
    assert.deepEqual(did, [['details', 'Now']]);
});

test('a logo opens that channel\'s programmes; ⋯ or a right-click on it offers the favourite', async () => {
    const { guide, document, did } = browser();
    const ch = channel('7', { programmes: [prog('Over', T0 - 2 * HOUR, T0 - HOUR), prog('Now', T0 - HOUR, T0 + HOUR), prog('Later', T0 + HOUR, T0 + 2 * HOUR)] });
    guide.rows = [ch];
    const { tile } = row(document, guide, ch, null);
    tile.click();
    const dialog = document.body.querySelector('.channel-day');
    assert.ok(dialog);
    const html = dialog.querySelector('.ui-dialog-body').innerHTML;
    assert.doesNotMatch(html, /Over/);
    assert.match(html, /Now<\/span>[\s\S]*Later/);
    const toggled = [];
    guide.toggleFavorite = async (s, id) => { toggled.push(id); guide.favorites.add('1:s7'); return true; };
    tile.dispatchEvent(new FakeEvent('contextmenu', { bubbles: true }));
    const items = document.body.querySelectorAll('[role=menuitem]');
    assert.deepEqual(items.map((i) => i.textContent), ['Watch', 'Programmes', 'Add to favourites']);
    items[2].click();
    assert.deepEqual(toggled, ['7']);
    assert.equal(guide.favouriteText(ch), 'Remove from favourites');
    assert.deepEqual(did, []);
});

test('dragging the grid with the mouse moves it and clicks nothing; a still press is a click', () => {
    const { guide, document, did } = browser();
    const ch = channel('7'), pane = document.createElement('div');
    pane.className = 'epg-scroll-container';
    guide.container.appendChild(pane);
    guide.container.setPointerCapture = () => {};
    Object.assign(pane, { scrollLeft: 300, scrollTop: 100, clientWidth: 500, clientHeight: 500 });
    guide.scrollContainer = pane; guide.rows = [ch];
    const { title } = row(document, guide, ch, prog('Now', T0 - HOUR, T0 + HOUR));
    pane.appendChild(title.parentNode.parentNode);
    const send = (type, x, y) => title.dispatchEvent(new FakeEvent(type, { bubbles: true, pointerType: 'mouse', button: 0, clientX: x, clientY: y }));
    send('pointerdown', 200, 200); send('pointermove', 150, 180); send('pointerup', 150, 180);
    title.click();
    assert.deepEqual([pane.scrollLeft, pane.scrollTop], [350, 120]);
    assert.deepEqual(did, []);
    send('pointerdown', 200, 200); send('pointermove', 202, 201); send('pointerup', 202, 201);
    title.click();
    assert.deepEqual(did, [['watch', 'Channel 7']]);
    assert.equal(pane.scrollLeft, 350);
});

test('the day buttons: Tonight until it begins, always three after Now, the days in full', () => {
    const { guide } = browser();
    const labels = (h) => Array.from(guide.days(new Date(2026, 11, 23, h).getTime()), (d) => d.label);
    assert.deepEqual(labels(14), ['Now', 'Tonight', 'Tomorrow', 'Friday']);
    assert.deepEqual(labels(18), ['Now', 'Tomorrow', 'Friday', 'Saturday']);
    const [, tonight, tomorrow] = guide.days(T0);
    assert.deepEqual([new Date(tonight.start).getHours(), new Date(tomorrow.start).getDate(), new Date(tomorrow.start).getHours()], [18, 24, 6]);
});

test('Now starts at the hour that was on 20 minutes ago; a chosen day starts at its button and becomes Now once it has begun', () => {
    const { guide, clock } = browser();
    const hour = (h) => new Date(2026, 11, 23, h).getTime();
    assert.equal(guide.renderWindow().start, hour(14));
    clock(hour(14) + 10 * MIN);
    assert.equal(guide.renderWindow().start, hour(13));
    guide.jump = hour(18);
    assert.deepEqual({ ...guide.renderWindow() }, { start: hour(18), end: hour(18) + 24 * HOUR });
    clock(hour(18) + 30 * MIN);
    assert.equal(guide.renderWindow().start, hour(18));
    assert.equal(guide.jump, null);
});

test('a day that cannot be loaded says so and stays on the one shown', async () => {
    const { guide, toasts } = browser();
    guide.window = { start: guide.renderWindow().start };
    guide.fetchEpgData = async () => { throw new Error('offline'); };
    let drawn = 0; guide.render = () => { drawn++; };
    await guide.goTo(guide.days()[2].start);
    assert.equal(guide.jump, null);
    assert.equal(drawn, 0);
    assert.deepEqual(toasts, ['That day could not be loaded. Try again.']);
    assert.equal(guide.container.getAttribute('aria-busy'), null);
});

test('C-AB: All and the list leave out the categories this account hides, in its order; Favourites do not', () => {
    const { guide } = browser();
    guide.categories = [{ sourceId: 1, id: 'c', name: 'Sport' }, { sourceId: 1, id: 'a', name: 'News' }, { sourceId: 1, id: 'b', name: 'Shopping', hidden: true }];
    guide.rows = [channel('1'), channel('2', { category: '1:b', groupTitle: 'Shopping' }), channel('3', { category: '1:c', groupTitle: 'Sport' }),
        channel('3', { category: '1:b', groupTitle: 'Shopping' })];
    guide.favorites = new Set(['1:s2']);
    guide.selectedGroup = ''; guide.updateFilteredChannels();
    assert.deepEqual(names(guide), ['1', '3'], 'a channel also listed in a shown category keeps that row');
    guide.selectedGroup = 'Favorites'; guide.updateFilteredChannels();
    assert.deepEqual(names(guide), ['2']);
    assert.deepEqual(Array.from(guide.categoryItems(), (i) => i.label), ['All channels', 'Favourites', 'Sport', 'News', 'Edit categories…']);
    guide.selectedGroup = 'Shopping'; guide.settleGroup();
    assert.equal(guide.selectedGroup, '', 'a category hidden meanwhile gives way to All');
    guide.selectedGroup = 'Favorites'; guide.favorites.clear(); guide.settleGroup();
    assert.equal(guide.selectedGroup, '');
});

test('"Edit categories…" opens Settings › TV Guide', () => {
    const { guide, context } = browser();
    guide.categoryItems().at(-1).run();
    assert.deepEqual(context.app.visits, [['settings', 'push', 'guide']]);
});

test('the phone: a row says what is on now, how far it is, and what is next; no days and no grid', () => {
    const { guide } = browser({ phone: true });
    assert.equal(guide.layout().list, true);
    const ch = channel('7', { name: 'A<b>C' });
    const html = guide.nowNextHtml(ch, [prog('Derby', T0 - HOUR, T0 + 3 * HOUR), prog('Late', T0 + 3 * HOUR, T0 + 4 * HOUR)]);
    assert.match(html, /A&lt;b&gt;C/);
    assert.match(html, /--elapsed: 25%/);
    assert.match(html, /aria-label="Derby, 1:40[^"]*: watch"/);
    assert.match(html, /5:40[\s\S]*Late/);
    assert.match(guide.nowNextHtml(ch, []), /No guide/);
});

test('the line moves the grid with it only while nobody has moved the grid through time', () => {
    const { guide, clock } = browser();
    guide.scrollContainer = { scrollLeft: 0 };
    guide.pixelsPerMinute = 5; guide.startTime = new Date(guide.renderWindow().start);
    guide.scrollToNow();
    assert.equal(guide.scrollContainer.scrollLeft, 100, 'now, 20 minutes in');
    assert.ok(guide.followsNow());
    clock(T0 + 10 * MIN); guide.scrollToNow();
    assert.equal(guide.scrollContainer.scrollLeft, 150);
    guide.scrollContainer.scrollLeft = 900;
    assert.ok(!guide.followsNow());
});
