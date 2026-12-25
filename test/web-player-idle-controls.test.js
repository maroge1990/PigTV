const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createDocument } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');

// #320 (rig, real Chromium): on the idle player, moving the mouse over it showed the controls overlay on top of the
// Resume button, so a click on Resume did nothing. The controls overlay stays hidden while the idle overlay shows.
const SOURCE = webSource('js/components/VideoPlayer.js');

function harness({ userAgent = '' } = {}) {
    const document = createDocument();
    const byId = {};
    document.getElementById = (id) => (byId[id] ||= (() => { const e = document.createElement('div'); e.id = id; document.body.appendChild(e); return e; })());
    document.documentElement.style = { setProperty() {} };
    const context = vm.createContext({
        document, console: { ...console, log() {}, warn() {}, error() {} }, navigator: { userAgent },
        localStorage: { getItem: () => null, setItem() {} }, setTimeout: () => 0, clearTimeout() {},
        addEventListener() {}, innerWidth: 1000, innerHeight: 800, app: { currentPage: 'live', channelList: {} }
    });
    context.window = context;
    vm.runInContext(SOURCE, context);
    const player = Object.create(vm.runInContext('VideoPlayer', context).prototype);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const video = document.createElement('video');
    video.paused = true; video.play = () => Promise.resolve(); video.pause = () => {};
    Object.assign(player, { container, video, settings: {}, overlay: document.getElementById('player-overlay'), nowPlaying: document.createElement('div') });
    return { player, container, document, setTimeout: (fn) => { context.setTimeout = fn; } };
}

test('moving the mouse or touching the idle player does not put the controls over the Resume button', () => {
    const { player, container, document } = harness();
    player.initCustomControls();
    const controls = document.getElementById('player-controls-overlay');
    assert.ok(controls.classList.contains('hidden'), 'hidden at the start');
    for (const type of ['mousemove', 'touchstart']) {
        container.dispatchEvent({ type, target: container, bubbles: false });
        assert.ok(controls.classList.contains('hidden'), `${type} leaves them hidden while idle`);
    }
});

test('with a channel playing (the idle overlay hidden) the controls still appear on mouse move', () => {
    const { player, container, document } = harness();
    player.initCustomControls();
    player.overlay.classList.add('hidden');
    container.dispatchEvent({ type: 'mousemove', target: container, bubbles: false });
    assert.ok(!document.getElementById('player-controls-overlay').classList.contains('hidden'));
});

/** A channel playing, its controls faded. `fire` sends the container an event, `run` ends the fade's wait. */
function playing() {
    const h = harness(), timers = [];
    const { player, container, document } = h;
    h.setTimeout((fn) => { timers.push(fn); return timers.length; });
    player.initCustomControls();
    player.overlay.classList.add('hidden');
    player.video.paused = false;
    const controls = document.getElementById('player-controls-overlay');
    container.appendChild(controls);
    const fire = (type, more = {}) => container.dispatchEvent({ type, target: container, bubbles: false, stopPropagation() {}, ...more });
    const run = () => { timers.splice(0).forEach(fn => fn()); };
    return { ...h, controls, fire, run, shown: () => !controls.classList.contains('hidden') };
}

test('by touch a tap shows the controls and the next hides them, though the browser sends a mouse move before each click', () => {
    const { fire, shown, player } = playing();
    let paused = 0;
    player.video.pause = () => { paused++; };
    const tap = () => { fire('pointerdown', { pointerType: 'touch' }); fire('mousemove'); fire('click'); };
    assert.equal(shown(), false);
    tap();
    assert.equal(shown(), true, 'they came, and stayed');
    tap();
    assert.equal(shown(), false);
    tap();
    assert.equal(shown(), true);
    assert.equal(paused, 0, 'a tap never pauses');
});

test('the controls fade after a while, never with a list open, paused, or the keyboard on one of them; a key brings them back', () => {
    const { fire, run, shown, player, document, controls } = playing();
    fire('mousemove'); run();
    assert.equal(shown(), false);
    player._list = 'channels'; fire('mousemove'); run();
    assert.equal(shown(), true, 'a list is open');
    player._list = null; fire('focusout'); run();
    assert.equal(shown(), false);
    player.handleKeyboard({ key: 'Tab', target: document.body, preventDefault() {} });
    assert.equal(shown(), true, 'a key');
    const button = document.createElement('button');
    controls.appendChild(button); button.focus();
    fire('focusin'); run();
    assert.equal(shown(), true, 'the keyboard is on a control');
    button.blur = () => { document.activeElement = document.body; };
    player.handleKeyboard({ key: 'Escape', target: button, preventDefault() {} });
    assert.equal(shown(), false, 'Escape puts them away');
});

test('a play that failed: its Try again has no controls lying over it, also when they were showing', () => {
    const { fire, shown, player } = playing();
    fire('mousemove');
    assert.equal(shown(), true);
    player.showFailure('This channel could not start playing.');
    assert.equal(shown(), false);
    fire('mousemove');
    assert.equal(shown(), false);
});

// #658: the height was set once from the window, so an iPhone turned with the player open kept the old one. The style
// sheet's 100dvh follows the window by itself.
test('on an iPhone the player keeps the height the style sheet gives it', () => {
    const { player, container } = harness({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
    player.initCustomControls();
    assert.ok(!container.style.height);
});

// #660: the slider shows 0 while muted and the button read the volume back from it: 20%, mute, unmute gave 80%.
test('the mute button takes the sound off and back to the volume it had', () => {
    const { player, document } = harness();
    Object.assign(player.video, { muted: false, volume: 0.2 });
    player.initCustomControls();
    const press = () => document.getElementById('btn-mute').click(), slider = document.getElementById('player-volume');
    press();
    assert.deepEqual([player.video.muted, player.video.volume, Number(slider.value)], [true, 0.2, 0]);
    press();
    assert.deepEqual([player.video.muted, player.video.volume, Number(slider.value)], [false, 0.2, 20]);
    Object.assign(player.video, { muted: true, volume: 0 });
    press();
    assert.deepEqual([player.video.muted, player.video.volume], [false, 0.8], 'turned right down before: heard again');
});
