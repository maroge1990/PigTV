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
    const screen = { phone };
    const context = vm.createContext({
        console: { ...console, error() {} }, document, setTimeout, clearTimeout, setInterval: () => 7, clearInterval() {}, CSS: { escape: (s) => s },
        matchMedia: (q) => ({ matches: screen.phone && /max-width/.test(q) }), API: {}
    });
    context.window = context;
    vm.runInContext(`Date.now = () => ${now}`, context);
    loadUi(context);
    context.UI.toast = (text) => { toasts.push(text); };
    context.app = { currentPage: 'guide', visits: [], navigateTo(...a) { this.visits.push(a); } };
    for (const f of ['js/components/PopUp.js', 'js/components/EpgGuide.js']) vm.runInContext(webSource(f), context);
    const guide = new context.EpgGuide();
    const did = [];
    guide.playChannel = (name) => { did.push(['watch', name]); };
    guide.showProgramDetails = (d) => { did.push(['details', d.title]); };
    return { context, document, guide, did, toasts, screen, clock: (t) => vm.runInContext(`Date.now = () => ${t}`, context) };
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
    const dialog = document.body.querySelector('dialog');
    assert.equal(dialog.querySelector('.ui-dialog-title').textContent, 'Channel 7');
    const html = dialog.querySelector('.ui-dialog-body').innerHTML;
    assert.doesNotMatch(html, /Over/);
    assert.match(html, /role="switch" aria-checked="false"[\s\S]*Favourite[\s\S]*Now<\/span>[\s\S]*Later/);
    assert.equal(dialog.querySelector('.ui-dialog-footer').textContent, 'Watch', 'one rose button');
    const press = (i) => { const b = document.createElement('button'); b.dataset = { row: String(i) }; b.setAttribute('data-row', String(i)); dialog.querySelector('.ui-dialog-body').appendChild(b); b.click(); };
    press(2);
    assert.deepEqual(did.splice(0), [['details', 'Later']], 'a later programme opens its own pop-up');
    assert.equal(document.body.querySelector('dialog'), null, 'in place of this one');
    tile.click();
    document.body.querySelector('dialog .ui-dialog-footer button').click();
    assert.deepEqual(did.splice(0), [['watch', 'Channel 7']]);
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
    const send = (type, x, y, buttons = 1) => title.dispatchEvent(new FakeEvent(type, { bubbles: true, pointerType: 'mouse', button: 0, buttons, clientX: x, clientY: y }));
    send('pointerdown', 200, 200); send('pointermove', 150, 180); send('pointerup', 150, 180);
    title.click();
    assert.deepEqual([pane.scrollLeft, pane.scrollTop], [350, 120]);
    assert.deepEqual(did, []);
    send('pointerdown', 200, 200); send('pointermove', 202, 201); send('pointerup', 202, 201);
    title.click();
    assert.deepEqual(did, [['watch', 'Channel 7']]);
    assert.equal(pane.scrollLeft, 350);
    send('pointerdown', 200, 200); send('pointermove', 150, 200);
    assert.equal(pane.scrollLeft, 400);
    send('pointermove', 100, 200, 0); // the button was let go outside the window
    send('pointermove', 50, 200);
    assert.equal(pane.scrollLeft, 400, 'the drag is over');
});

/** A guide that is on screen: its rows drawn, the panes with a size. `load`: what a fetch does. */
function shown(b, load = async () => true) {
    const { guide, document } = b;
    guide.rows = Array.from({ length: 40 }, (_, i) => channel(String(i)));
    guide.categories = [{ sourceId: 1, id: 'a', name: 'News' }];
    guide.selectedGroup = '';
    guide.loaded = true;
    guide.window = guide.renderWindow();
    const asked = [];
    guide.fetchEpgData = async () => { const w = guide.renderWindow(); asked.push(w.start); const ok = await load(w.start); if (ok) guide.window = w; return ok; };
    // the fake document does not parse markup: the three panes render() looks for
    const find = guide.container.querySelector.bind(guide.container);
    let panes = {};
    Object.defineProperty(guide.container, 'innerHTML', { configurable: true, get: () => '', set: () => {
        panes = Object.fromEntries(['.epg-scroll-container', '.epg-spacer', '.epg-channel-rows'].map((sel) => {
            const n = document.createElement('div');
            Object.assign(n, { scrollTop: 0, scrollLeft: 0, clientHeight: 600, clientWidth: 1000 });
            return [sel, n];
        }));
    } });
    guide.container.querySelector = (sel) => panes[sel] || find(sel);
    guide.createChannelRow = () => document.createElement('div');
    guide.updateNowIndicator = () => {};
    guide.render();
    const scroll = (top) => { guide.scrollContainer.scrollTop = top; guide.syncClip(); };
    return { asked, scroll };
}

test('a phone turned upright, or opened upright, after a day was chosen: its list goes back to now', async () => {
    const b = browser(), { guide, screen } = b, { asked } = shown(b);
    const tomorrow = guide.days()[2].start, now = guide.renderWindow().start;
    await guide.goTo(tomorrow);
    assert.deepEqual(asked, [tomorrow]);
    screen.phone = true;
    guide.onResize();
    await new Promise((r) => setImmediate(r));
    assert.equal(guide.jump, null);
    assert.deepEqual(asked, [tomorrow, now], 'the hours around now are fetched again');
    assert.equal(guide.window.start, now);
    screen.phone = false;
    await guide.goTo(tomorrow);
    screen.phone = true;
    vm.runInContext(webSource('js/pages/Guide.js'), b.context);
    guide.setNowIndicatorActive = () => {}; guide.refreshTick = async () => false;
    guide.loadSchedules = async () => false;
    await new b.context.GuidePage({ epgGuide: guide }).show();
    assert.deepEqual([guide.jump, guide.window.start], [null, now]);
});

test('another day, or coming back to the page, keeps the channels in view; another category starts at its top', async () => {
    const b = browser(), { guide, context } = b, { scroll } = shown(b);
    scroll(780);
    await guide.goTo(guide.days()[2].start);
    assert.equal(guide.scrollContainer.scrollTop, 780);
    guide.scrollContainer.scrollTop = 0; guide.scrollContainer.clientHeight = 0; guide.syncClip(); // another page is shown
    vm.runInContext(webSource('js/pages/Guide.js'), context);
    guide.setNowIndicatorActive = () => {}; guide.refreshTick = async () => false; guide.loadSchedules = async () => false;
    await new context.GuidePage({ epgGuide: guide }).show();
    assert.equal(guide.scrollContainer.scrollTop, 780);
    guide.categoryItems().find((i) => i.label === 'News').run();
    assert.equal(guide.scrollContainer.scrollTop, 0);
});

test('a failed day goes back to the one on screen, also when another was pressed on the way; a slow one left behind dims nothing', async () => {
    let answer = {};
    const b = browser(), { guide } = b;
    shown(b, (start) => new Promise((ok, no) => { answer[start] = { ok, no }; }));
    const [, tonight, tomorrow] = guide.days();
    const first = guide.goTo(tonight.start), second = guide.goTo(tomorrow.start);
    answer[tonight.start].ok(false); // overtaken
    answer[tomorrow.start].no(new Error('offline'));
    await Promise.all([first, second]);
    assert.equal(guide.jump, null, 'Now is what the grid shows');
    assert.equal(guide.container.getAttribute('aria-busy'), null);
    const slow = [guide.goTo(tonight.start), guide.goTo(tomorrow.start), guide.goTo(null)];
    answer[tonight.start].ok(false); answer[tomorrow.start].ok(false);
    await Promise.all(slow);
    assert.equal(guide.container.getAttribute('aria-busy'), null);
});

test('a programme another begins in is cut short there, so none is hidden and later ones keep their place', () => {
    const { guide } = browser();
    guide.pixelsPerMinute = 1;
    const html = guide.renderProgrammes([prog('A', T0, T0 + 60 * MIN), prog('B', T0 + 30 * MIN, T0 + 90 * MIN), prog('In B', T0 + 40 * MIN, T0 + 80 * MIN), prog('C', T0 + 90 * MIN, T0 + 120 * MIN)],
        new Date(T0), new Date(T0 + 2 * HOUR), channel('7'));
    assert.deepEqual([...html.matchAll(/width: (\d+)px; --w/g)].map((m) => Number(m[1])), [30, 10, 40, 30]);
    // the reviewed case: a bulletin wholly inside a film can still be opened and recorded
    const inside = guide.renderProgrammes([prog('Film', T0, T0 + 120 * MIN), prog('Bulletin', T0 + 60 * MIN, T0 + 70 * MIN)], new Date(T0), new Date(T0 + 2 * HOUR), channel('7'));
    assert.match(inside, /Bulletin/);
    // both begun before the grid's edge: the bulletin on now, then the rest of the film; a listing with no length takes no room
    const edge = guide.renderProgrammes([prog('Film', T0 - 120 * MIN, T0 + 100 * MIN), prog('Bulletin', T0 - 60 * MIN, T0 + 40 * MIN), prog('Nothing', T0 + 50 * MIN, T0 + 50 * MIN), prog('News', T0 + 90 * MIN, T0 + 120 * MIN)],
        new Date(T0), new Date(T0 + 2 * HOUR), channel('7'));
    assert.deepEqual([...edge.matchAll(/width: (\d+)px; --w[\s\S]*?epg-program-title">([^<]+)</g)].map((m) => [m[2], Number(m[1])]), [['Bulletin', 40], ['Film', 50], ['News', 30]]);
    // both on at the edge, the second going on longer: it has the place from the edge
    const later = guide.renderProgrammes([prog('A', T0 - 60 * MIN, T0 + 20 * MIN), prog('B', T0 - 30 * MIN, T0 + 120 * MIN)], new Date(T0), new Date(T0 + 2 * HOUR), channel('7'));
    assert.deepEqual([...later.matchAll(/width: (\d+)px; --w/g)].map((m) => Number(m[1])), [120]);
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
    guide.selectedGroup = '\u0000favourites'; guide.updateFilteredChannels();
    assert.deepEqual(names(guide), ['2']);
    assert.deepEqual(Array.from(guide.categoryItems(), (i) => i.label), ['All channels', 'Favourites', 'Sport', 'News', 'Edit categories…']);
    guide.selectedGroup = 'Shopping'; guide.settleGroup();
    assert.equal(guide.selectedGroup, '', 'a category hidden meanwhile gives way to All');
    guide.selectedGroup = '\u0000favourites'; guide.favorites.clear(); guide.settleGroup();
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

test('#564: a phone turned upright whose load of now fails shows the error, never the day chosen before', async () => {
    let fail = false;
    const b = browser(), { guide, screen } = b;
    shown(b, async () => { if (fail) throw new Error('offline'); return true; });
    await guide.goTo(guide.days()[2].start);
    const states = [];
    guide.showLoadError = (err) => states.push(err.message);
    fail = true; screen.phone = true;
    guide.onResize();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(states, ['offline']);
    assert.equal(guide.jump, null);
});

test('#564: the day buttons follow the clock while the Guide is open', () => {
    const b = browser(), { guide } = b;
    let drawn = 0;
    guide.drawBand = () => { drawn++; };
    guide.updateNowIndicator(); // what the minute timer calls
    assert.equal(drawn, 1);
});

test('#564: opening the Guide reads the favourites again; a provider category called Favorites is its own', async () => {
    const b = browser(), { guide, context } = b;
    vm.runInContext(webSource('js/favouriteStore.js'), context);
    shown(b);
    let asked = 0;
    context.API.library = { ...context.API.library, favourites: async () => { asked++; return [{ sourceId: 1, stableId: 's3', id: '3' }]; }, guideVersion: async () => ({ version: 'v' }) };
    guide.guideOnScreen = () => true;
    guide.refreshIfChanged = async () => false;
    await guide.refreshTick({ arriving: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(asked, 1);
    assert.ok(guide.favorites.has('1:s3'));
    guide.rows = [channel('1', { groupTitle: 'Favorites' }), channel('2', { groupTitle: 'News' })];
    guide.categories = [{ sourceId: 1, id: 'f', name: 'Favorites' }];
    guide.selectedGroup = 'Favorites'; guide.updateFilteredChannels();
    assert.deepEqual(Array.from(guide.filteredChannels, (c) => c.id), ['1']);
});
