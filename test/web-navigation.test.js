const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

// 0209: the web app's three navigation/refresh races from the 15 Oct review (F1-F3), run on the
// real page scripts. On 0208 each test fails: an older guide response replaced the newer window,
// and Back pushed a new entry. (The Home-revisit race went with the Home page, #276.)

const js = (file) => webSource(`js/${file}`);

function load(files, globals = {}) {
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        window: {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
        document: { addEventListener() {}, querySelectorAll: () => [], getElementById: () => null },
        ...globals
    });
    loadUi(context);
    for (const f of files) vm.runInContext(js(f), context);
    return context;
}

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = () => new Promise(setImmediate);
/** The player as its page asks it. */
const PLAYER = () => ({ setAway() {}, updateTabTitle() {}, closeList() {}, floating: () => false, userStop() {}, fetchEpgData: async () => {} });

test('F1: an older guide response arriving last does not replace the newer window', async () => {
    const c = load(['components/EpgGuide.js']);
    const slow = deferred();
    const requested = [];
    c.API = { library: {
        categories: async () => [], favourites: async () => [],
        guide: ({ start }) => { requested.push(start); return start === 1000 ? slow.promise : Promise.resolve({ channels: [{ id: 'b', sourceId: 1, name: 'B' }], nextCursor: null }); }
    } };
    const epg = Object.create(c.window.EpgGuide.prototype);
    let start = 1000;
    epg.renderWindow = () => ({ start, end: start + 86400000 });

    const first = epg.fetchEpgData();
    await tick();
    start = 2000;
    assert.equal(await epg.fetchEpgData(), true);
    assert.equal(epg.window.start, 2000);

    slow.resolve({ channels: [{ id: 'a', sourceId: 1, name: 'A' }], nextCursor: null });
    assert.equal(await first, false, 'the superseded load says so');
    assert.equal(epg.window.start, 2000);
    assert.deepEqual([...epg.rows.map(r => r.id)], ['b']);
    assert.deepEqual(requested, [1000, 2000]);
});

test('F1: a refresh for the window already loading shares that request', async () => {
    const c = load(['components/EpgGuide.js']);
    const gate = deferred();
    let calls = 0;
    c.API = { library: { categories: async () => [], favourites: async () => [],
        guide: () => { calls++; return gate.promise; } } };
    const epg = Object.create(c.window.EpgGuide.prototype);
    epg.renderWindow = () => ({ start: 5000, end: 5000 + 86400000 });

    const a = epg.fetchEpgData();
    const b = epg.fetchEpgData();
    gate.resolve({ channels: [], nextCursor: null });
    assert.deepEqual([await a, await b], [true, true]);
    assert.equal(calls, 1);
});

test('F1: a failed load keeps the guide that was already showing', async () => {
    const c = load(['components/EpgGuide.js']);
    let fail = false;
    c.API = { library: { categories: async () => [], favourites: async () => [],
        guide: async () => { if (fail) throw new Error('offline'); return { channels: [{ id: 'kept', sourceId: 1, name: 'K' }], nextCursor: null }; } } };
    const epg = Object.create(c.window.EpgGuide.prototype);
    let start = 1000;
    epg.renderWindow = () => ({ start, end: start + 86400000 });
    await epg.fetchEpgData();
    fail = true; start = 2000;
    await assert.rejects(epg.fetchEpgData(), /offline/);
    assert.equal(epg.window.start, 1000);
    assert.deepEqual([...epg.rows.map(r => r.id)], ['kept']);
});

test('W1: Tomorrow, then Now, which is already loaded - the later answer arriving last is not published', async () => {
    const c = load(['components/EpgGuide.js']);
    const later = deferred();
    c.API = { library: { categories: async () => [], favourites: async () => [], guide: () => later.promise } };
    const g = Object.create(c.window.EpgGuide.prototype);
    g.jump = null; g.drawBand = () => {};
    g.window = { start: 0, end: 86400000 };
    g.rows = [{ id: 'current' }];
    g.renderWindow = () => ({ start: g.jump || 0, end: (g.jump || 0) + 86400000 });
    let renders = 0;
    g.render = () => { renders++; };
    const forward = g.goTo(3 * 3600000);
    await tick();
    await g.goTo(null); // back to the loaded window: no fetch needed
    later.resolve({ channels: [{ id: 'future', sourceId: 1, name: 'Future' }], nextCursor: null });
    await forward;
    assert.equal(g.jump, null);
    assert.equal(g.window.start, 0, 'the window on screen is the one shown');
    assert.deepEqual([...g.rows.map(r => r.id)], ['current'], 'the later window\'s rows never replace it');
    assert.equal(renders, 1, 'only the move back drew');
});

test('W1: two days pressed, then the first again - only the window landed on is published', async () => {
    const c = load(['components/EpgGuide.js']);
    const answers = new Map();
    c.API = { library: { categories: async () => [], favourites: async () => [],
        guide: ({ start }) => { const d = deferred(); answers.set(start, [...(answers.get(start) || []), d]); return d.promise; } } };
    const g = Object.create(c.window.EpgGuide.prototype);
    g.jump = null; g.drawBand = () => {};
    g.window = { start: 0, end: 86400000 };
    g.rows = [{ id: 'now' }];
    g.renderWindow = () => ({ start: g.jump || 0, end: (g.jump || 0) + 86400000 });
    g.render = () => {};
    const one = g.goTo(3 * 3600000); await tick();
    const two = g.goTo(6 * 3600000); await tick();
    const back = g.goTo(3 * 3600000); await tick();
    for (const d of answers.get(6 * 3600000)) d.resolve({ channels: [{ id: 'six', sourceId: 1, name: '6' }], nextCursor: null });
    for (const d of answers.get(3 * 3600000)) d.resolve({ channels: [{ id: 'three', sourceId: 1, name: '3' }], nextCursor: null });
    await Promise.all([one, two, back]);
    assert.equal(g.jump, 3 * 3600000);
    assert.equal(g.window.start, 3 * 3600000);
    assert.deepEqual([...g.rows.map(r => r.id)], ['three']);
});

test('F3: Back/Forward (popstate) changes page without writing history; clicks push; start-up replaces', () => {
    const calls = [];
    const c = load(['app.js'], {
        history: { pushState: (s) => calls.push(['push', s.page]), replaceState: (s) => calls.push(['replace', s.page]) }
    });
    loadUi(c);
    const app = vm.runInContext('Object.create(App.prototype)', c);
    Object.assign(app, { currentPage: 'sports', currentUser: { role: 'admin' }, pages: { live: {}, sports: {}, guide: {}, settings: {} } });

    app.navigateTo('guide');
    app.navigateTo('settings');
    app.navigateTo('guide', 'none'); // Back
    app.navigateTo('sports', 'none');  // Back
    app.navigateTo('guide', 'none'); // Forward
    app.navigateTo('sports', 'replace');
    assert.deepEqual(calls, [['push', 'guide'], ['push', 'settings'], ['replace', 'sports']]);
    assert.equal(app.currentPage, 'sports');

    // Settings is everyone's; an old #status entry in the history is its Status page.
    calls.length = 0;
    Object.assign(app, { currentPage: 'guide', currentUser: { role: 'viewer' } });
    app.navigateTo('status', 'none');
    assert.equal(app.currentPage, 'settings');
    assert.deepEqual(calls, []);
});

test('leaving the player goes back to the page it was opened over; opened by address or a reload, to Sport', () => {
    const calls = [];
    const c = load(['app.js'], { history: { pushState: () => calls.push('push'), replaceState: (s) => calls.push(`replace ${s.page}`), back: () => calls.push('back') } });
    loadUi(c);
    const app = vm.runInContext('Object.create(App.prototype)', c);
    Object.assign(app, { currentPage: 'guide', currentUser: { role: 'viewer' }, pages: { live: {}, sports: {}, guide: {}, settings: {} } });
    app.navigateTo('live');
    app.leavePlayer();
    assert.deepEqual(calls, ['push', 'back']);
    app.navigateTo('guide', 'none'); // what Back then does
    app.leavePlayer();
    assert.deepEqual(calls, ['push', 'back'], 'not on the player: nothing to leave');
    app.player = { _playing: true };
    app.navigateTo('live', 'replace');
    app.leavePlayer();
    assert.deepEqual(calls.slice(2), ['replace live', 'replace sports']);
    assert.equal(app.currentPage, 'sports');
});

test('#564 a double click on Close goes back once; a floating window is closed with what played in it', () => {
    let backs = 0, exits = 0;
    const c = load(['app.js'], { history: { pushState() {}, replaceState() {}, back: () => backs++ } });
    const app = vm.runInContext('Object.create(App.prototype)', c);
    Object.assign(app, { currentPage: 'guide', currentUser: { role: 'viewer' }, pages: { live: {}, sports: {}, guide: {} } });
    app.navigateTo('live');
    app.leavePlayer(); app.leavePlayer(); // Back has not arrived yet
    assert.equal(backs, 1);
    app.navigateTo('guide', 'none');
    app.navigateTo('live');
    app.leavePlayer();
    assert.equal(backs, 2);

    const v = load(['components/VideoPlayer.js'], { document: { addEventListener() {}, getElementById: () => null, exitPictureInPicture: async () => { exits++; } } });
    const player = Object.create(v.window.VideoPlayer.prototype);
    Object.assign(player, { stop() {}, floating: () => true, video: {} });
    player.userStop();
    assert.equal(exits, 1);
});

test('the player closed while the channels were still loading: the channel asked for never starts; the latest one asked for does', async () => {
    const c = load(['app.js', 'components/EpgGuide.js'], { history: { pushState() {}, replaceState() {}, back() {} } });
    const app = vm.runInContext('Object.create(App.prototype)', c);
    let loading = deferred();
    const played = [], list = { channels: [], loadChannels: () => loading.promise.then(() => { list.channels = [{ id: 'a', sourceId: 1 }, { id: 'b', sourceId: 1 }]; }),
        loadFor: () => list.loadChannels(), findChannel: (s, id) => list.channels.find(x => x.id === id), selectChannel: async ({ channelId }) => { played.push(channelId); } };
    Object.assign(app, { currentPage: 'guide', currentUser: {}, pages: { live: {}, guide: {}, sports: {} }, channelList: list });
    c.window.app = app;
    const guide = Object.create(c.window.EpgGuide.prototype);
    const closed = guide.playChannel('A', 'a', 1);
    app.leavePlayer(); // the page before comes back a moment later
    loading.resolve();
    await closed;
    assert.deepEqual(played, []);
    app.navigateTo('guide', 'none');
    list.channels = []; loading = deferred();
    const first = guide.playChannel('A', 'a', 1);
    app.leavePlayer(); app.navigateTo('guide', 'none');
    const second = guide.playChannel('B', 'b', 1);
    loading.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(played, ['b']);
});

test('closing the player gives the focus back to what opened it, also when the page has drawn itself again', () => {
    const c = load(['app.js'], { history: { pushState() {}, replaceState() {}, back() {} } });
    const app = vm.runInContext('Object.create(App.prototype)', c), focused = [];
    const button = { isConnected: true, focus: () => focused.push('button'), getAttribute: () => null };
    Object.assign(app, { currentPage: 'recordings', currentUser: {}, pages: { live: {}, guide: { show: () => focused.push('drawn') }, sports: {}, recordings: {} } });
    c.document.activeElement = button;
    app.navigateTo('live'); app.navigateTo('recordings', 'none');
    assert.deepEqual(focused.splice(0), ['button']);
    app.currentPage = 'guide';
    app.epgGuide = { focusIdentity: () => ({ channelId: '7' }), restoreFocus: (id) => focused.push(id.channelId) };
    app.navigateTo('live'); app.navigateTo('guide', 'none');
    assert.deepEqual(focused.splice(0), ['drawn', '7'], 'the Guide finds the programme again');
    app.currentPage = 'sports';
    c.document.activeElement = { isConnected: false, getAttribute: () => 'card:ars' };
    c.document.querySelectorAll = (sel) => (sel === '[data-key]' ? [{ getAttribute: () => 'card:ars', focus: () => focused.push('card') }] : []);
    app.navigateTo('live'); app.navigateTo('sports', 'none');
    assert.deepEqual(focused, ['card']);
});

test('Forward onto a channel that was closed is Sport, not an empty player', () => {
    const c = load(['app.js'], { history: { pushState() {}, replaceState() {}, back() {} } });
    const app = vm.runInContext('Object.create(App.prototype)', c);
    Object.assign(app, { currentPage: 'guide', currentUser: {}, pages: { live: {}, sports: {}, guide: {} }, player: { _playing: false, _reconnecting: false } });
    app.navigateTo('live', 'none');
    assert.equal(app.currentPage, 'sports');
});

test('\u2191 and \u2193 change the channel, but not under an open list or a waiting question', () => {
    const c = load(['pages/LivePage.js']);
    const steps = [], player = {};
    const page = new c.window.LivePage({ player, channelList: { step: (d) => steps.push(d) } });
    const press = () => page.handleKeydown({ key: 'ArrowDown', target: {}, preventDefault() {} });
    press();
    player._list = 'channels'; press();
    player._list = null; player._prompt = {}; press();
    assert.deepEqual(steps, [1]);
});

// F4: the main viewing actions are reachable and usable from the keyboard.
test('F4: programmes are keyboard buttons, and a row of the player\'s Channels is a button', () => {
    const c = load(['components/ChannelList.js', 'components/EpgGuide.js'], {
        Icons: { favorite: '*', favoriteOutline: 'o', chevronDown: 'v' }
    });
    const tag = (html, cls) => (html.match(new RegExp(`<[a-z]+ class="${cls}[^"]*"[^>]*>`, 's')) || [''])[0];
    const isButton = (t) => /role="button"/.test(t) && /tabindex="0"/.test(t) && /data-key-activate/.test(t);

    const list = Object.create(c.window.ChannelList.prototype);
    Object.assign(list, { favoriteKeys: new Set(['1:s1']), getProgramInfo: () => '' });
    const item = list.channelRowHtml({ id: 'pos_1', sourceId: 1, stableId: 's1', name: 'One', number: 1 }, 0);
    assert.match(item, /^<button type="button" class="pl-row fol"[^>]* aria-label="Watch One, favourite">/, 'one button, its favourite state said');

    const guide = Object.create(c.window.EpgGuide.prototype);
    Object.assign(guide, { pixelsPerMinute: 2 });
    const now = Date.now();
    const cells = guide.renderProgrammes([{ title: 'News', description: '', start: new Date(now).toISOString(), stop: new Date(now + 3600000).toISOString(), startMs: now, stopMs: now + 3600000 }],
        new Date(now - 60000), new Date(now + 7200000), { id: 'pos_1', sourceId: 1, name: 'One' });
    assert.ok(isButton(tag(cells, 'epg-program current')), 'a programme on now plays from the keyboard');
    assert.match(cells, /aria-label="News, [^"]+: watch"/);
});

test('F4: Enter and Space click a keyboard button; other keys and other targets are left alone', () => {
    const c = load(['app.js'], { history: { pushState() {}, replaceState() {} } });
    loadUi(c);
    const app = vm.runInContext('Object.create(App.prototype)', c);
    let clicks = 0, prevented = 0;
    const el = { hasAttribute: (a) => a === 'data-key-activate', click: () => clicks++ };
    const press = (key, target = el, more = {}) => app.activateFromKeyboard({ key, target, preventDefault: () => prevented++, ...more });
    assert.equal(press('Enter'), true);
    assert.equal(press(' '), true);
    assert.equal(press('a'), false);
    assert.equal(press('Enter', { hasAttribute: () => false, click: () => clicks++ }), false);
    assert.deepEqual([clicks, prevented], [2, 2]);
    // held down: a button or a row is pressed once, but − and + keep stepping
    const inside = (...sels) => ({ hasAttribute: () => true, click: () => clicks++, closest: (s) => (sels.some(x => s.includes(x)) ? {} : null) });
    assert.equal(press('Enter', inside('button'), { repeat: true }), true);
    assert.deepEqual([clicks, prevented], [2, 3]);
    assert.equal(press('Enter', inside('button', 'r-step'), { repeat: true }), true);
    assert.equal(clicks, 3);
});

// F7: guide data is refreshed only while it is on screen, and only downloaded again when it changed.
function guideWithServer({ page = 'guide', visibility = 'visible', version = 'v1' } = {}) {
    const calls = [];
    const c = load(['components/EpgGuide.js'], {
        document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], getElementById: () => null, visibilityState: visibility }
    });
    const server = { version };
    c.API = { library: {
        categories: async () => [], favourites: async () => [],
        guideVersion: async () => { calls.push('version'); return { version: server.version }; },
        guide: async () => { calls.push('guide'); return { channels: [], nextCursor: null }; }
    } };
    c.window.app = { currentPage: page };
    const epg = Object.create(c.window.EpgGuide.prototype);
    epg.renderWindow = () => ({ start: 1000, end: 1000 + 86400000 });
    epg.render = () => calls.push('render');
    return { epg, calls, server, c };
}

test('F7: an unchanged guide is not downloaded again; a changed one is, and the Guide redraws', async () => {
    const { epg, calls, server, c } = guideWithServer();
    await epg.refreshIfChanged({ force: true });
    assert.deepEqual(calls, ['version', 'guide']);

    calls.length = 0;
    assert.equal(await epg.refreshTick({ now: Date.now() + c.window.EpgGuide.REFRESH_MS }), false);
    assert.deepEqual(calls, ['version'], 'only the cheap version check');

    calls.length = 0;
    server.version = 'v2';
    assert.equal(await epg.refreshTick({ now: Date.now() + 2 * c.window.EpgGuide.REFRESH_MS }), true);
    assert.deepEqual(calls, ['version', 'guide', 'render']);
});

test('Opening the Guide or the player asks at once whether the guide changed, however recent the last check', async () => {
    const { epg, calls, server, c } = guideWithServer();
    vm.runInContext(js('pages/Guide.js') + '\n' + js('pages/LivePage.js'), c);
    let schedules = 0;
    Object.assign(epg, { setNowIndicatorActive() {}, startBackgroundRefresh() {}, loadSchedules: async () => { schedules++; return false; } });
    await epg.refreshIfChanged({ force: true });
    epg.loaded = true;
    const channelList = { channels: [1], setEpgRefreshActive() {}, updateVisibleEpgInfo() {} };
    const app = { epgGuide: epg, channelList, player: PLAYER() };
    for (const [page, name, version] of [['guide', 'GuidePage', 'v2'], ['live', 'LivePage', 'v3']]) {
        calls.length = 0;
        c.window.app.currentPage = page;
        server.version = version; // the main provider disabled in Settings a moment after the last check
        await new c.window[name](app).show();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls.filter(x => x !== 'render'), ['version', 'guide'], name);
    }
    assert.equal(schedules, 1, 'opening the Guide asks once for what is scheduled');
});

test('a guide load begun before a provider was disabled is not taken for the new guide', async () => {
    const { epg, calls, server, c } = guideWithServer();
    const answers = [];
    c.API.library.guide = () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); });
    Object.assign(epg, { startBackgroundRefresh() {}, loadSchedules: async () => false });
    const answer = (n, id) => answers[n].resolve({ channels: [{ id, sourceId: 1, name: id }], nextCursor: null });
    const settled = () => new Promise(resolve => setImmediate(resolve));

    const opening = epg.loadEpg();                    // the Guide loads...
    await settled();
    server.version = 'v2';                            // ...a provider is disabled, and the Guide opened again
    const again = epg.loadEpg();
    await settled();
    assert.equal(answers.length, 2, 'the guide is asked for again');
    answer(0, 'old');
    await opening;
    assert.ok(!calls.includes('render'), 'the overtaken load draws no empty guide');
    answer(1, 'new');
    await again;
    assert.deepEqual([...epg.rows.map(r => r.id)], ['new']);
    assert.equal(epg.loadedVersion, 'v2');

    server.version = 'v3';
    const third = epg.refreshIfChanged();
    await settled();
    const shared = epg.refreshIfChanged();            // the same version: one download
    await settled();
    assert.equal(answers.length, 3);
    server.version = 'v4';
    const fourth = epg.refreshIfChanged();
    await settled();
    answer(3, 'v4');
    await fourth;
    answers[2].reject(new Error('no answer'));
    assert.deepEqual([await third, await shared], [false, false], 'an overtaken load that fails says nothing');
    assert.deepEqual([...epg.rows.map(r => r.id)], ['v4']);
});

test('The player, left while the guide loads, overtakes the Guide\'s first load: the Guide still draws, or says it failed', async () => {
    for (const works of [true, false]) {
        const { epg, calls, server, c } = guideWithServer({ page: 'live' });
        vm.runInContext(js('pages/Guide.js') + '\n' + js('pages/LivePage.js'), c);
        const answers = [], states = [];
        vm.runInContext('UI', c).setState = (el, kind) => states.push(kind);
        c.API.library.guide = () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); });
        Object.assign(epg, { setNowIndicatorActive() {}, startBackgroundRefresh() {}, loadSchedules: async () => false });
        const settled = () => new Promise(resolve => setImmediate(resolve));
        let channelsIn;
        const app = { epgGuide: epg, player: PLAYER(), channelList: { channels: [], setEpgRefreshActive() {}, updateVisibleEpgInfo() {},
            loadSources: async () => {}, loadChannels: () => new Promise(resolve => { channelsIn = resolve; }) } };
        const livePage = new c.window.LivePage(app);
        const live = livePage.show();                    // the player reads the channels...
        await settled();
        c.window.app.currentPage = 'guide';              // ...the Guide is opened and starts its first load...
        const guide = new c.window.GuidePage(app).show();
        await settled();
        server.version = 'v2';                           // ...the guide changes, and the player's channels arrive
        channelsIn();
        await settled();
        assert.equal(answers.length, 2, 'the player asks for the new guide');
        answers[0].resolve({ channels: [], nextCursor: null });
        await guide;
        assert.ok(!calls.includes('render'));
        if (works) answers[1].resolve({ channels: [], nextCursor: null }); else answers[1].reject(new Error('no answer'));
        await live;
        await settled();
        assert.deepEqual([calls.filter(x => x === 'render').length, states], works ? [1, ['loading']] : [0, ['loading', 'error']], `the newer load ${works ? 'works' : 'fails'}`);
    }
});

test('a day button, overtaken by a check that then fails, still moves the grid to the hours asked for', async () => {
    const { epg, calls, server, c } = guideWithServer();
    Object.assign(epg, { loadSchedules: async () => false, jump: null, drawBand() {}, renderWindow() { const start = 1000 + (this.jump || 0); return { start, end: start + 86400000 }; } });
    epg.render = function () { calls.push('render'); this.startTime = new Date(this.renderWindow().start); };
    await epg.refreshIfChanged({ force: true });
    epg.render();
    const answers = [];
    c.API.library.guide = () => new Promise((resolve, reject) => { answers.push({ resolve, reject }); });
    const settled = () => new Promise(resolve => setImmediate(resolve));
    const later = epg.goTo(3 * 3600000);
    await settled();
    server.version = 'v2';
    const check = epg.refreshTick({ arriving: true });
    await settled();
    answers[0].resolve({ channels: [], nextCursor: null });
    answers[1].reject(new Error('no answer'));
    await Promise.all([later, check]);
    assert.equal(epg.startTime.getTime(), 1000 + 3 * 3600000);
    calls.length = 0;
    c.API.library.guide = async () => { throw new Error('no answer'); };
    await epg.refreshTick({ arriving: true });
    assert.ok(!calls.includes('render'), 'a failed check alone redraws nothing');
});

test('new guide data under somebody scrolling leaves the grid where it was; another redraw starts at the top', async () => {
    const { epg, server, c } = guideWithServer();
    delete epg.render; // the real one
    loadUi(c);
    let start = 3600000;
    epg.renderWindow = () => ({ start, end: start + 86400000 });
    c.API.library.guide = async () => ({ channels: [{ id: 'a', sourceId: 1, name: 'A' }], nextCursor: null });
    let grid = null; // each redraw makes a new one, at the top left
    const node = () => ({ scrollTop: 0, scrollLeft: 0, addEventListener() {}, removeEventListener() {} });
    epg.container = { set innerHTML(html) { grid = node(); }, querySelector: (q) => (q === '.epg-scroll-container' ? grid : node()), contains: () => false };
    Object.assign(epg, { visibleRows: new Map(), selectedGroup: '', favorites: new Set(), categories: [], jump: 1, drawBand() {},
        layout: () => ({ list: false, rowHeight: 78, column: 140, pixelsPerMinute: 5 }), updateVisibleRows() {}, updateNowIndicator() {}, syncNowIndicatorTimer() {}, loadSchedules: async () => false });
    await epg.refreshIfChanged({ force: true });
    epg.render();
    const change = async (version) => { server.version = version; Object.assign(grid, { scrollTop: 5000, scrollLeft: 600 }); assert.equal(await epg.refreshTick({ arriving: true }), true); };
    await change('v2');
    assert.deepEqual([grid.scrollTop, grid.scrollLeft], [5000, 600]);
    start += 3600000;
    await change('v3');
    assert.deepEqual([grid.scrollTop, grid.scrollLeft], [5000, 300], 'the grid starts an hour later: it stays at the time it was showing');
    Object.assign(grid, { scrollTop: 5000 });
    epg.render();
    assert.equal(grid.scrollTop, 0, 'as before for every other redraw');
});

test('F7: nothing runs while another page is showing or the browser tab is hidden', async () => {
    for (const setup of [{ page: 'recordings' }, { page: 'settings' }, { page: 'guide', visibility: 'hidden' }]) {
        const { epg, calls, c } = guideWithServer(setup);
        epg.loaded = true;
        assert.equal(await epg.refreshTick({ now: Date.now() + c.window.EpgGuide.REFRESH_MS }), false);
        assert.deepEqual(calls, [], JSON.stringify(setup));
    }
});

test('F7: start-up does not download the whole guide; the player and the Guide load it when shown', () => {
    const app = js('app.js'), live = js('pages/LivePage.js');
    const init = app.slice(app.indexOf('async init()'), app.indexOf('navigateTo(initialPage'));
    assert.ok(!/epgGuide\.(loadEpg|fetchEpgData|ensureLoaded)\(/.test(init), 'no guide download in App.init');
    assert.match(live.slice(live.indexOf('async show()')), /guide\.ensureLoaded\(\)/);
    const guide = webSource('js/components/EpgGuide.js');
    assert.equal((guide.match(/setInterval\(\(\) => this\.updateNowIndicator\(\)/g) || []).length, 1, 'one minute timer');
});

// F8: one meaning for a favourite on every client: the accent, never the error red; Australian-English copy.
test('F8: the visible copy says favourites and programme', () => {
    const shown = ['components/EpgGuide.js', 'components/ChannelList.js', 'pages/RecordingsPage.js']
        .map(js).join('\n');
    for (const us of ["'Add to Favorites'", "'Remove from Favorites'", 'Favorite Channels', 'Loading favorites', '>Favorites</option>', "'Program Details'", 'Click a program '])
        assert.ok(!shown.includes(us), `still shows ${us}`);
});

test('channels that cannot be loaded: back on the page before, and it is told; not when the player was left meanwhile', async () => {
    const went = [];
    const c = load(['app.js'], { history: { pushState() {}, replaceState() {}, back: () => went.push('back') } });
    const app = vm.runInContext('Object.create(App.prototype)', c);
    Object.assign(app, { currentPage: 'sports', currentUser: {}, pages: { live: {}, sports: {}, settings: {} }, channelList: { channels: [] } });
    await assert.rejects(app.openPlayer(async () => { throw new Error('offline'); }), /offline/);
    assert.deepEqual(went, ['back']);
    app.navigateTo('sports', 'none');
    // the list says so itself: it keeps what it had, and only an empty one stops the player
    app.channelList.loadChannels = async () => { app.channelList.loadFailed = true; };
    await assert.rejects(app.openPlayer(), /could not be loaded/);
    app.navigateTo('sports', 'none');
    app.channelList.channels = [{}];
    assert.equal(await app.openPlayer(app.channelList.loadChannels), true);
    app.channelList.channels = [];
    app.navigateTo('sports', 'none');
    went.length = 1;
    const loading = deferred(), asked = app.openPlayer(() => loading.promise);
    app.navigateTo('settings');
    loading.reject(new Error('offline'));
    assert.equal(await asked, false);
    assert.equal(app.currentPage, 'settings');
    assert.deepEqual(went, ['back']);
});

test('#576 Back or Forward closes the pop-ups that were open over the page left', () => {
    const closed = [], asked = [];
    const c = load(['app.js'], { document: { addEventListener() {}, getElementById: () => null, querySelectorAll: (q) => { asked.push(q); return [{ close: () => closed.push(q) }]; } } });
    const app = vm.runInContext('Object.create(App.prototype)', c);
    app.closePopUps();
    assert.deepEqual([asked, closed.length], [['dialog.popup[open], dialog.sport-sheet[open]'], 1], '#574: a team\'s window too');
    assert.match(webSource('js/app.js'), /addEventListener\('popstate', \(e\) => \{\s*this\.closePopUps\(\);/);
});
