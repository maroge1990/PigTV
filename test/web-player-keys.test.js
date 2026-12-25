const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { webSource } = require('./helpers/webSource');

// #320 (2): the player's keys act only while Live TV is the page showing. The real VideoPlayer script, no browser.
const SOURCE = webSource('js/components/VideoPlayer.js');

function harness({ page = 'live', documentExtra = {} } = {}) {
    const context = vm.createContext({
        window: {}, console: { ...console, log() {}, warn() {}, error() {} },
        document: { getElementById: () => null, addEventListener() {}, activeElement: { tagName: 'BODY' }, ...documentExtra },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} }
    });
    context.window.app = { currentPage: page };
    vm.runInContext(SOURCE, context);
    const player = Object.create(context.window.VideoPlayer.prototype);
    const calls = [];
    player.video = { paused: true, muted: false, volume: 0.5, play() { calls.push('play'); }, pause() { calls.push('pause'); } };
    player.settings = {};
    player.toggleFullscreen = () => calls.push('fullscreen');
    player.channelUp = () => calls.push('channelUp');
    player.channelDown = () => calls.push('channelDown');
    return { context, player, calls };
}

const key = (k) => { const e = { key: k, target: { closest: () => null }, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; return e; };

for (const page of ['guide', 'recordings', 'settings', 'sports', 'status']) {
    test(`on ${page} the player keys do nothing to the hidden player`, () => {
        const { player, calls } = harness({ page });
        for (const k of [' ', 'k', 'f', 'm', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'PageUp', 'PageDown']) {
            const e = key(k);
            player.handleKeyboard(e);
            assert.equal(e.defaultPrevented, false, `${k} is left to the page`);
        }
        assert.deepEqual(calls, []);
        assert.equal(player.video.volume, 0.5);
        assert.equal(player.video.muted, false);
    });
}

test('on Live TV the same keys still work', () => {
    const { player, calls } = harness({ page: 'live' });
    player.handleKeyboard(key(' '));
    player.handleKeyboard(key('f'));
    player.handleKeyboard(key('m'));
    player.handleKeyboard(key('ArrowRight'));
    player.handleKeyboard(key('PageUp'));
    assert.deepEqual(calls, ['play', 'fullscreen', 'channelUp']);
    assert.equal(player.video.muted, true);
    assert.ok(Math.abs(player.video.volume - 0.6) < 1e-9);
});

// #660
test('the browser keeps its own shortcuts: with Ctrl, Alt or Cmd no key is the player’s', () => {
    const { context, player, calls } = harness();
    vm.runInContext(webSource('js/pages/LivePage.js'), context);
    const stepped = [], page = Object.create(context.window.LivePage.prototype);
    page.app = { player, channelList: { step: (n) => stepped.push(n) } };
    player.previousChannel = () => ({});
    player.lastChannel = () => calls.push('last');
    for (const held of ['ctrlKey', 'altKey', 'metaKey']) for (const k of ['f', 'm', 'k', 'l', 'ArrowLeft', 'ArrowUp']) {
        const e = Object.assign(key(k), { [held]: true });
        player.handleKeyboard(e);
        page.handleKeydown(e);
        assert.equal(e.defaultPrevented, false, `${held} ${k}`);
    }
    assert.deepEqual([calls, stepped, player.video.muted, player.video.volume], [[], [], false, 0.5]);
    page.handleKeydown(key('ArrowUp'));
    assert.deepEqual(stepped, [-1]);
});

test('with the volume slider focused the arrows are the slider’s and every other key the player’s', () => {
    const { player, calls } = harness({ documentExtra: { activeElement: { tagName: 'INPUT', type: 'range' } } });
    for (const k of ['ArrowLeft', 'ArrowRight', 'PageUp', 'f', 'm', ' ']) player.handleKeyboard(key(k));
    assert.deepEqual(calls, ['fullscreen', 'play']);
    assert.deepEqual([player.video.muted, player.video.volume], [true, 0.5]);
});

test('a text field still keeps its own keys on Live TV', () => {
    const { player, calls } = harness({ page: 'live', documentExtra: { activeElement: { tagName: 'INPUT' } } });
    player.handleKeyboard(key('k'));
    assert.deepEqual(calls, []);
});


test('Page Up and Down change no channel under a question', () => {
    const { player, calls } = harness();
    player._prompt = {};
    for (const k of ['PageUp', 'PageDown', 'ChannelUp', 'ChannelDown']) player.handleKeyboard(key(k));
    assert.deepEqual(calls, []);
});
