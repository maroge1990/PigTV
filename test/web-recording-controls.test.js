const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

// The recordings player's controls (recordings/Controls.js): the line that is dragged, its previews, Auto-skip, the
// keys, and when they fade. The real class in a vm; every part of its page is a small fake, made when it is asked for.
function part(extra = {}) {
    const listeners = {}, attrs = {}, classes = new Set(), props = {};
    const node = {
        hidden: false, disabled: false, textContent: '', value: '', props, attrs, focused: 0,
        style: { setProperty: (k, v) => { props[k] = v; } },
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
        addEventListener: (type, fn, o = {}) => { (listeners[type] ||= []).push(fn); o.signal?.addEventListener('abort', () => { listeners[type] = listeners[type].filter(f => f !== fn); }); },
        setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: (k) => attrs[k] ?? null,
        querySelectorAll: () => [], contains: () => false, focus() { this.focused++; },
        fire: (type, e = {}) => (listeners[type] || []).slice().forEach(fn => fn({ target: node, stopPropagation() {}, preventDefault() {}, ...e })),
        ...extra
    };
    const inner = {};
    node.querySelector ||= (s) => (s === ':focus-visible' ? null : (inner[s] ||= part()));
    return node;
}

function make({ watching = false, duration = 600, thumbs = null, stored = {} } = {}) {
    const timers = [], asked = [], closed = [], parts = {};
    const video = part({ currentTime: 100, duration, paused: false, volume: 1, muted: false, textTracks: [], play() { this.paused = false; }, pause() { this.paused = true; } });
    const overlay = part({ querySelector: (s) => (s === 'video' ? video : (parts[s] ||= part())) });
    const context = vm.createContext({
        console, AbortController, URL: { createObjectURL: () => 'blob:sheet', revokeObjectURL: (u) => asked.push(`revoked ${u}`) },
        localStorage: { getItem: (k) => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; } },
        document: { activeElement: null, getElementById: () => null, addEventListener() {} }, addEventListener() {},
        setTimeout: (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t; }, clearTimeout: (t) => { if (t) t.done = true; },
        API: { recordings: {
            getThumbnails: async (id) => { asked.push(`thumbs ${id}`); return typeof thumbs === 'function' ? thumbs() : thumbs; },
            getThumbnailSheet: async (path) => { asked.push(path); return {}; }
        } }
    });
    context.window = context;
    loadUi(context);
    vm.runInContext(webSource('js/pages/RecordingsPage.js') + ';this.RecordingControls = RecordingControls;', context);
    context.SportView = { badge: (name) => `[${name}]` };
    const $ = (s) => overlay.querySelector(s);
    $('.recording-player-status').hidden = true;
    $('.pl-list').classList.add('hidden');
    $('.rp-scrub').getBoundingClientRect = () => ({ left: 0, width: 600 });
    const controls = new context.RecordingControls(overlay, { id: 7, watching, close: () => closed.push(true), clock: (s) => `${Math.floor(s)}s` });
    const key = (k, more = {}) => controls.key({ key: k, preventDefault() {}, target: part(), ...more });
    const fade = () => timers.filter(t => t.ms === 3000 && !t.done).forEach(t => { t.done = true; t.fn(); });
    return { Controls: context.RecordingControls, controls, video, $, key, fade, asked, closed, stored, timers, shown: () => !$('.pl-controls').classList.contains('hidden') };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
const plain = (x) => JSON.parse(JSON.stringify(x));

test('the line: dragging previews the place, and the picture moves only when it is let go', () => {
    const t = make(), line = t.$('.rp-scrub');
    assert.equal(t.$('.rp-now').textContent, '100s');
    assert.equal(t.$('.rp-end').textContent, '600s');
    line.fire('pointerdown', { button: 0, clientX: 200 });
    line.fire('pointermove', { clientX: 450 });
    assert.equal(t.video.currentTime, 100, 'still playing where it was');
    assert.equal(t.$('.rp-now').textContent, '450s');
    assert.equal(line.attrs['aria-valuetext'], '450s of 600s');
    assert.equal(t.$('.rp-preview').hidden, false);
    line.fire('pointerup');
    assert.equal(t.video.currentTime, 450);
    assert.equal(t.$('.rp-preview').hidden, true);
    line.fire('pointerdown', { button: 0, clientX: 10 });
    line.fire('pointercancel');
    assert.equal(t.video.currentTime, 450, 'a drag the browser takes away moves nothing');
});

test('one still being recorded moves within what has been recorded, and has no Auto-skip', () => {
    const t = make({ watching: true, duration: Infinity });
    t.video.seekable = { length: 1, start: () => 0, end: () => 300 };
    assert.deepEqual(plain(t.controls.range()), { from: 0, to: 300 });
    t.controls.skip(1000);
    assert.equal(t.video.currentTime, 300);
    assert.equal(t.$('.rp-auto').hidden, true);
    t.$('.rp-scrub').fire('pointermove', { clientX: 300 });
    assert.deepEqual(t.asked, [], 'no previews are made until it has finished');
});

test('previews: the picture is drawn as soon as its sheet arrives, with the pointer at rest', async () => {
    const t = make({ thumbs: { status: 'ready', count: 60, intervalSec: 10, columns: 5, rows: 5, sheets: ['/s0', '/s1', '/s2'] } });
    t.$('.rp-scrub').fire('pointermove', { clientX: 372 });
    const picture = t.$('.rp-preview').querySelector('.rp-picture');
    assert.equal(picture.hidden, true, 'the time only, until then');
    await settle();
    assert.deepEqual(t.asked, ['thumbs 7', '/s1']);
    assert.equal(picture.hidden, false);
    assert.equal(picture.style.backgroundPosition, '50% 50%', 'the 38th picture: second sheet, third row, third column');
    t.controls.destroy();
    assert.equal(t.asked.at(-1), 'revoked blob:sheet');
});

test('previews: asked for again only after the wait the server gives', async () => {
    const t = make({ thumbs: { status: 'preparing', retryAfterSec: 4 } }), move = () => t.$('.rp-scrub').fire('pointermove', { clientX: 300 });
    move(); await settle(); move(); await settle();
    assert.equal(t.asked.length, 1);
    t.timers.find(x => x.ms === 4000).fn();
    move(); await settle();
    assert.equal(t.asked.length, 2);
});

test('cellAt: which sheet and where on it, held to the last picture', () => {
    const { Controls } = make(), m = { count: 30, intervalSec: 10, columns: 5, rows: 5 };
    assert.deepEqual(plain(Controls.cellAt(m, 0)), { sheet: 0, column: 0, row: 0 });
    assert.deepEqual(plain(Controls.cellAt(m, 259)), { sheet: 1, column: 0, row: 0 });
    assert.deepEqual(plain(Controls.cellAt(m, 9999)), { sheet: 1, column: 4, row: 0 });
    assert.equal(Controls.cellAt({ ...m, count: 0 }, 5), null);
});

test('Auto-skip reads On or Off and is kept in this browser', () => {
    const t = make(), cell = t.$('.rp-auto');
    assert.equal(cell.querySelector('b').textContent, 'Off');
    cell.fire('click');
    assert.equal(cell.querySelector('b').textContent, 'On');
    assert.equal(cell.attrs['aria-pressed'], 'true');
    assert.equal(t.stored.pigtv_auto_skip, '1');
    assert.equal(make({ stored: t.stored }).$('.rp-auto').querySelector('b').textContent, 'On');
});

test('the keys: 10 seconds either way, play and pause, sound, start and end; not with a modifier or while preparing', () => {
    const t = make();
    t.key('ArrowRight'); assert.equal(t.video.currentTime, 110);
    t.key('ArrowLeft'); t.key('ArrowLeft'); assert.equal(t.video.currentTime, 90);
    t.key(' '); assert.equal(t.video.paused, true);
    t.key('k'); assert.equal(t.video.paused, false);
    t.key('m'); assert.equal(t.video.muted, true);
    t.key('End'); assert.equal(t.video.currentTime, 600);
    t.key('Home'); assert.equal(t.video.currentTime, 0);
    assert.equal(t.key('ArrowRight', { altKey: true }), false, 'the browser\'s own');
    assert.equal(t.key('Escape'), false, 'left to the player, which closes');
    t.$('.recording-player-status').hidden = false;
    assert.equal(t.key('ArrowRight'), false);
    assert.equal(t.video.currentTime, 0);
});

test('the controls fade after 3 seconds of playing, never while paused, with a list open or with Try again on the screen', () => {
    const t = make();
    t.fade(); assert.equal(t.shown(), false);
    t.key('x'); assert.equal(t.shown(), true, 'any key brings them back');
    t.video.paused = true; t.fade(); assert.equal(t.shown(), true, 'paused');
    t.video.paused = false; t.$('.pl-list').classList.remove('hidden'); t.controls.hide(); assert.equal(t.shown(), true, 'a list');
    t.$('.pl-list').classList.add('hidden'); t.$('.recording-player-status').hidden = false; t.controls.hide(); assert.equal(t.shown(), true, 'Try again');
});

test('by touch a tap on the picture shows or hides the controls; with a mouse it pauses', () => {
    const t = make(), box = t.$('.recording-player-box');
    const press = (pointerType) => { box.fire('pointerdown', { pointerType, target: t.video }); box.fire('pointermove', { pointerType }); box.fire('mousemove'); box.fire('click', { target: t.video }); };
    t.fade();
    press('touch'); assert.equal(t.shown(), true);
    press('touch'); assert.equal(t.shown(), false);
    assert.equal(t.video.paused, false);
    press('mouse'); assert.equal(t.video.paused, true);
    t.video.paused = false; t.fade(); box.fire('pointermove', { pointerType: 'mouse' }); assert.equal(t.shown(), true, 'a mouse that moves shows them');
    // a tap on a control that is fading only brings them back
    const button = {}, layer = t.$('.pl-controls'); layer.contains = (n) => n === button;
    button.classList = { contains: () => false };
    const tap = () => { let stopped = false; box.fire('pointerdown', { pointerType: 'touch', target: button }); box.fire('click', { target: button, stopPropagation() { stopped = true; } }); return stopped; };
    t.fade();
    assert.deepEqual([tap(), t.shown(), tap()], [true, true, false]);
    // #564: what a tap left says nothing about a key pressed after it (its click has detail 0)
    t.fade(); box.fire('pointerdown', { pointerType: 'touch', target: button });
    let swallowed = false;
    box.fire('click', { target: button, detail: 0, stopPropagation() { swallowed = true; } });
    assert.equal(swallowed, false);
});

test('the card: a game is both sides with "v" and never a score; names are escaped', () => {
    const { Controls } = make();
    const row = { title: '<b>x</b>', started_at: null };
    const game = Controls.whatHtml(row, { teams: [{ name: '<i>A</i>' }, { name: 'B' }], followed: [1], from: 'EPL' });
    assert.match(game, /&lt;i&gt;A&lt;\/i&gt;<\/span><span class="pl-score none">v<\/span><span class="pl-side">B<\/span><span class="star"/);
    assert.match(Controls.whatHtml(row, { followed: [], from: 'ABC' }), /<p class="pl-title">&lt;b&gt;x&lt;\/b&gt;<\/p><p class="pl-detail">ABC<\/p>/);
    assert.match(Controls.whatHtml(null), />Recording</);
});

test('nothing is left listening once the player has closed', () => {
    const t = make();
    t.controls.destroy();
    t.$('.rp-forward').fire('click');
    assert.equal(t.video.currentTime, 100);
    assert.ok(t.timers.every(x => x.done));
});

test('#564 at 320 px the player\'s top row wraps, so Full screen is not cut off', () => {
    const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/css/player.css'), 'utf8');
    assert.match(css, /@media \(max-width: 359px\) \{\s*\.recording-player-box \.pl-top \{\s*flex-wrap: wrap;/);
});


// A history that moves: back() arrives later, as a browser's does.
function browser() {
    const entries = [{ page: 'recordings' }];
    let at = 0;
    const waiting = [];
    const history = {
        get state() { return entries[at]; },
        pushState(state) { entries.splice(at + 1, Infinity, state); at++; },
        replaceState(state) { entries[at] = state; },
        back() { waiting.push(() => { at--; }); }
    };
    return { history, entries, at: () => at, arrive: () => waiting.splice(0).forEach(go => go()) };
}

function playerPage() {
    const web = browser(), context = vm.createContext({ console });
    context.window = context;
    context.history = web.history;
    context.location = { href: 'http://pig/#recordings' };
    context.RecordingsPage = class {};
    vm.runInContext(webSource('js/pages/recordings/Player.js'), context);
    const page = new context.RecordingsPage(), closed = [];
    page.app = { currentPage: 'recordings' };
    page.closePlayer = function () { closed.push(true); this._playerOverlay = null; this.dropStep(); };
    const open = () => { page._playerOverlay = { hidden: false }; page.takeStep(); };
    // the popstate a traversal sends
    const popped = () => { web.arrive(); return page.steppedBack(web.history.state); };
    return { web, page, closed, open, popped };
}

test('Back closes a player covering the page, which stays; the player has its own history entry, so Back never leaves', () => {
    const t = playerPage();
    t.open();
    assert.equal(t.web.entries.length, 2);
    t.web.history.back();
    assert.equal(t.popped(), true, 'nothing for the app to do');
    assert.equal(t.closed.length, 1);
    assert.equal(t.web.at(), 0);
    t.web.arrive();
    assert.equal(t.web.at(), 0, 'no further step back');
});

test('closed by its button the entry goes with it; floating it has none, and Back is the page\'s', () => {
    const t = playerPage();
    t.open();
    t.page.closePlayer();
    assert.equal(t.popped(), true, 'its own traversal');
    assert.equal(t.web.at(), 0);
    t.open();
    t.page._playerOverlay.hidden = true; // floated
    t.page.dropStep();
    assert.equal(t.popped(), true);
    assert.equal(t.web.at(), 0);
    assert.equal(t.page.steppedBack({ page: 'guide' }), false);
    assert.equal(t.closed.length, 1, 'the floating one is left alone');
    assert.match(webSource('js/app.js'), /if \(this\.pages\.recordings\?\.steppedBack\?\.\(e\.state\)\) return;/);
});

test('the entry of a closed player is its page\'s own once come to, by Forward or Back; a start on one steps back off it', () => {
    const t = playerPage();
    t.open();
    t.web.history.back();
    t.popped();
    t.web.history.pushState({ page: 'recordings', player: true }); // as Forward lands on it
    assert.equal(t.page.steppedBack(t.web.history.state), true, 'the page it is on');
    assert.deepEqual([t.web.at(), Boolean(t.web.history.state.player)], [1, false]);
    t.web.history.pushState({ page: 'recordings', player: true });
    t.page.app.currentPage = 'guide'; // Back from the Guide, gone to by its address with the player open
    assert.equal(t.page.steppedBack(t.web.history.state), false, 'the app shows its page');
    assert.deepEqual([t.web.at(), Boolean(t.web.history.state.player)], [2, false], 'Forward still leads to the Guide');
    assert.match(webSource('js/app.js'), /recordings\?\.dropStep\?\.\(\);[^\n]*\n\s*this\.navigateTo\(route\.page, 'replace'/);
});

test('one opened before the last one\'s entry has gone still has its own', () => {
    const t = playerPage();
    t.open();
    t.page.closePlayer();
    t.open();
    assert.equal(t.popped(), true);
    assert.equal(t.web.at(), 1);
    assert.equal(t.web.history.state.player, true);
});

test('floating: leaving its window, closed or sent back, brings the player back as it was, paused or not', () => {
    for (const paused of [true, false]) {
        const t = make();
        t.controls.floating = true;
        t.video.paused = paused;
        t.video.fire('pause');
        t.video.fire('leavepictureinpicture');
        t.timers.filter(x => x.ms === 0).forEach(x => x.fn());
        assert.equal(t.closed.length, 0);
        assert.equal(t.controls.floating, false);
    }
});

test('Watched and Unwatched send the flag alone, so the place kept for Resume stays', async () => {
    const sent = [];
    const context = vm.createContext({ console, API: { request: async (method, path, body) => { sent.push([path, JSON.parse(JSON.stringify(body))]); } } });
    context.window = context;
    const api = webSource('js/api.js'), line = api.slice(api.indexOf('setPosition:'), api.indexOf('\n', api.indexOf('watched === undefined ?')));
    vm.runInContext(`API.recordings = { ${line} }; class RecordingsPage { async refresh() {} }`, context);
    vm.runInContext(webSource('js/pages/recordings/Recorded.js') + ';this.Page = RecordingsPage;', context);
    const page = new context.Page();
    await page.setWatched([{ id: 7 }], true);
    await page.setWatched([{ id: 7 }], false);
    assert.deepEqual(sent, [['/recordings/7/position', { watched: true }], ['/recordings/7/position', { watched: false }]]);
});
