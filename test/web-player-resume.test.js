const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');

// #320 (5): the player remembers the last channel per signed-in user in this browser, a page reloaded (or a tab closed and restored) while a channel played offers it once
// with a one-click Resume over whichever page opens (never auto-play), the tab says what is playing, and Media Session carries the channel and programme.
// The real VideoPlayer and ChannelList scripts over a fake DOM.
const read = (f) => webSource(f);

const SEVEN = { id: '7', sourceId: 's1', stableId: 's7', name: 'Seven News', tvgLogo: 'https://logos.example/seven.png' };
const NINE = { id: '9', sourceId: 's1', name: 'Nine', tvgLogo: '' };

function harness({ user = { id: 5, username: 'mark' }, storage = new Map(), session = new Map(), blocked = false, mediaSession = true } = {}) {
    const document = createDocument();
    document.title = 'Live TV · PigTV';
    const overlay = document.createElement('div');
    const content = document.createElement('div');
    content.className = 'overlay-content';
    overlay.appendChild(content);
    document.body.appendChild(overlay);
    const selected = [];
    const played = [];
    const channelList = {
        findChannel: (sourceId, id) => [SEVEN, NINE].find(c => c.id === String(id) && c.sourceId === sourceId),
        selectChannel: (dataset, opts) => { selected.push([dataset, opts]); }
    };
    const handlers = {}, navigations = [], toasts = [];
    const navigator = mediaSession ? { mediaSession: { metadata: null, setActionHandler: (a, fn) => { handlers[a] = fn; } } } : {};
    const context = vm.createContext({
        document, navigator, console: { ...console, log() {}, warn() {}, error() {} },
        MediaMetadata: class { constructor(init) { Object.assign(this, init); } },
        sessionStorage: {
            getItem: (k) => { if (blocked) throw new Error('blocked'); return session.has(k) ? session.get(k) : null; },
            setItem: (k, v) => { if (blocked) throw new Error('blocked'); session.set(k, String(v)); },
            removeItem: (k) => session.delete(k)
        },
        localStorage: {
            getItem: (k) => { if (blocked) throw new Error('blocked'); return storage.has(k) ? storage.get(k) : null; },
            setItem: (k, v) => { if (blocked) throw new Error('blocked'); storage.set(k, String(v)); },
            removeItem() {}
        }
    });
    context.window = context;
    context.app = { currentUser: user, currentPage: 'live', channelList, pages: {}, titleFor: (page) => `${page === 'live' ? 'Live TV' : page} · PigTV` };
    Object.assign(context.app, { openPlayer: async () => { navigations.push('live'); return true; }, leavePlayer: () => navigations.push('left') });
    loadUi(context);
    vm.runInContext('UI', context).toast = (text, opts) => toasts.push([text, opts]);
    vm.runInContext(webSource('js/components/VideoPlayer.js'), context);
    const player = Object.create(vm.runInContext('VideoPlayer', context).prototype);
    Object.assign(player, {
        overlay, container: null, settings: {}, currentChannel: null,
        video: { paused: true, pause() {}, play: () => Promise.resolve(), load() {}, src: '' },
        nowPlaying: { classList: { add() {}, remove() {} } },
        play: (c) => { played.push(c); },
        reportPlayEnd() {}, clearStartWatch() {}, stopTranscodeSession() {}, stopConflictWatch() {},
        channelUp: () => played.push('up'), channelDown: () => played.push('down')
    });
    return { context, document, player, storage, session, navigations, toasts, selected, played, handlers, overlay, content, navigator };
}

test('the last channel is kept per signed-in user, in this browser', () => {
    const storage = new Map();
    const a = harness({ user: { id: 5 }, storage });
    a.player.rememberChannel(SEVEN);
    assert.deepEqual(JSON.parse(storage.get('pigtv_last_channel:5')), { sourceId: 's1', id: '7', stableId: 's7' });
    assert.deepEqual({ ...a.player.recallChannel() }, { sourceId: 's1', id: '7', stableId: 's7' });
    const b = harness({ user: { id: 6 }, storage });
    assert.equal(b.player.recallChannel(), null, 'another user on the same browser sees nothing');
});

test('blocked storage: nothing is remembered and nothing throws', () => {
    const { player } = harness({ blocked: true });
    assert.doesNotThrow(() => player.rememberChannel(SEVEN));
    assert.equal(player.recallChannel(), null);
    assert.doesNotThrow(() => { player.rememberForReload(SEVEN); player.offerAfterReload(); });
});

test('a reload with a channel playing: the next start offers it once, over whichever page opens, and plays nothing unasked', async () => {
    const session = new Map();
    harness({ session }).player.rememberForReload(SEVEN);
    const h = harness({ session });
    h.player.offerAfterReload();
    assert.deepEqual([h.played, h.selected, h.navigations], [[], [], []], 'nothing plays unasked');
    const [text, { action }] = h.toasts[0];
    assert.equal(text, 'Last watched: Seven News');
    assert.equal(action.label, 'Resume');
    await action.run();
    assert.deepEqual(h.navigations, ['live']);
    assert.deepEqual({ ...h.selected[0][0] }, { sourceId: 's1', channelId: '7', stableId: 's7' });
    h.player.offerAfterReload();
    assert.equal(h.toasts.length, 1, 'once');
});

test('no offer to another account, over a channel already playing, or with nothing left behind', () => {
    const session = new Map();
    harness({ session }).player.rememberForReload(SEVEN);
    const other = harness({ session, user: { id: 6 } });
    other.player.offerAfterReload();
    assert.equal(other.toasts.length, 0);
    harness({ session }).player.rememberForReload(SEVEN);
    const busy = harness({ session });
    busy.player._playing = true;
    busy.player.offerAfterReload();
    assert.equal(busy.toasts.length, 0);
    const none = harness();
    none.player.offerAfterReload();
    assert.equal(none.toasts.length, 0);
});

test('Resume on a channel gone from the line-up says so and leaves the player', async () => {
    const session = new Map();
    harness({ session }).player.rememberForReload({ ...SEVEN, id: 'gone' });
    const h = harness({ session });
    h.player.offerAfterReload();
    await h.toasts[0][1].action.run();
    assert.match(h.toasts[1][0], /isn’t in your channel list any more/);
    assert.deepEqual(h.navigations, ['live', 'left']);
});

test('the tab says what is playing on Live TV, and goes back to the page name when it stops or another page shows', () => {
    const { player, document, context } = harness();
    player.currentChannel = SEVEN;
    player._playing = true;
    player.updateTabTitle();
    assert.equal(document.title, 'Seven News · PigTV');
    context.app.currentPage = 'guide';
    player.updateTabTitle();
    assert.equal(document.title, 'guide · PigTV', 'another page names itself');
    context.app.currentPage = 'live';
    player.updateTabTitle();
    assert.equal(document.title, 'Seven News · PigTV');
    player.stop();
    assert.equal(document.title, 'Live TV · PigTV', 'stopped: the page title is back');
});

test('Media Session: programme as title, channel as artist, logo as artwork, and the keys change channel', () => {
    const { player, handlers, navigator, played } = harness();
    player.initMediaSessionHandlers();
    assert.deepEqual(Object.keys(handlers).sort(), ['nexttrack', 'pause', 'play', 'previoustrack']);
    player._playing = true;
    player.updateNowPlaying = undefined; // the real one touches the page; the session is what is under test
    player.updateMediaSession(SEVEN, null);
    assert.equal(navigator.mediaSession.metadata.title, 'Seven News', 'no programme known: the channel name');
    player.updateMediaSession(SEVEN, { current: { title: 'Evening News' } });
    assert.equal(navigator.mediaSession.metadata.title, 'Evening News');
    assert.equal(navigator.mediaSession.metadata.artist, 'Seven News');
    assert.equal(navigator.mediaSession.metadata.artwork[0].src, SEVEN.tvgLogo);
    player.updateMediaSession(NINE, null);
    assert.equal(navigator.mediaSession.metadata.artwork, undefined, 'no logo, no artwork');
    handlers.previoustrack();
    handlers.nexttrack();
    assert.deepEqual(played, ['up', 'down']);
    player.stop();
    assert.equal(navigator.mediaSession.metadata, null, 'stopped: the card goes');
});

test('a browser without Media Session is left alone', () => {
    const { player } = harness({ mediaSession: false });
    assert.doesNotThrow(() => { player.initMediaSessionHandlers(); player.updateMediaSession(SEVEN, null); });
});

test('the Media Session play key with nothing loaded resumes the remembered channel, and plays the video when something is loaded', () => {
    const { player, handlers, storage, selected } = harness();
    storage.set('pigtv_last_channel:5', JSON.stringify({ sourceId: 's1', id: '7' }));
    let videoPlays = 0;
    player.video.play = () => { videoPlays++; return Promise.resolve(); };
    player.initMediaSessionHandlers();
    handlers.play();
    assert.equal(videoPlays, 0, 'no empty source is played');
    assert.equal(selected.length, 1);
    assert.equal(selected[0][0].channelId, '7');
    player._playing = true;
    handlers.play();
    assert.equal(videoPlays, 1);
    assert.equal(selected.length, 1);
});

test('Resume when the channels cannot be loaded says that, not that the channel has gone', async () => {
    const h = harness();
    h.context.app.openPlayer = async () => { throw new Error('offline'); };
    await h.player.watchAgain({ sourceId: 1, id: '7' });
    assert.deepEqual(h.toasts.map(t => t[0]), ['The channels could not be loaded. Try again.']);
    assert.deepEqual(h.navigations, []);
});

// #659: what is on was said when the channel started and never again, so the bar and the media keys named an old programme.
test('when a programme ends, the next one is named, with no request; after Stop nothing more is said', async () => {
    const { context, player, navigator } = harness();
    let now = 1_000_000, timer = null;
    context.Date = class extends Date { static now() { return now; } };
    context.setTimeout = (fn, ms) => { timer = { fn, at: now + ms }; return 1; };
    context.clearTimeout = () => { timer = null; };
    const programme = (title, from, to) => ({ title, startMs: from, stopMs: to });
    context.app.epgGuide = { getProgrammesFor: () => [programme('News', 900_000, 1_060_000), programme('Weather', 1_060_000, 1_120_000), programme('Film', 1_300_000, 1_900_000)] };
    context.fetch = () => assert.fail('no request');
    const later = async () => { now = timer.at; const { fn } = timer; timer = null; await fn(); };
    const said = () => [player._programmeTitle, navigator.mediaSession.metadata.title];
    Object.assign(player, { _playing: true, currentChannel: SEVEN });
    await player.fetchEpgData(SEVEN);
    assert.deepEqual(said(), ['News', 'News']);
    await later();
    assert.deepEqual(said(), ['Weather', 'Weather']);
    await later();
    assert.deepEqual(said(), ['', 'Seven News'], 'nothing listed for a while: the channel');
    await later();
    assert.deepEqual(said(), ['Film', 'Film']);
    player.stop();
    await timer?.fn();
    assert.equal(navigator.mediaSession.metadata, null);
});

test('before the guide is read, the channel’s own next programme takes over from its now', async () => {
    const { context, player } = harness();
    let now = 1000;
    context.Date = class extends Date { static now() { return now; } };
    let wait = null;
    context.setTimeout = (fn, ms) => { wait = { fn, ms }; return 1; };
    context.clearTimeout = () => {};
    const channel = { ...SEVEN, now: { title: 'News', startTime: 0, endTime: 5000 }, next: { title: 'Weather', startTime: 5000, endTime: 9000 } };
    Object.assign(player, { _playing: true, currentChannel: channel });
    await player.fetchEpgData(channel);
    assert.equal(player._programmeTitle, 'News');
    now += wait.ms;
    await wait.fn();
    assert.equal(player._programmeTitle, 'Weather');
});
