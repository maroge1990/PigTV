const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { loadApi } = require('./helpers/webApi');
const { webSource } = require('./helpers/webSource');
const { createDocument } = require('./helpers/fakeDom');
const { recordingsPage, jsonResponse, settle } = require('./helpers/recordingsWeb');
const { settingsSource, newSettingsPage } = require('./helpers/settingsPage');

// #662: what could be broken in the web app without a test noticing (deliberate faults, 25 Dec 2026).

/** The recordings player's break skipping (recordings/Player.js) on a video whose time the test sets. Breaks at 60-120 and 300-360 s. */
async function skipping({ autoSkip = false } = {}) {
    const t = recordingsPage((url) => jsonResponse(url.includes('/markers')
        ? { markers: [{ startMs: 60_000, endMs: 120_000 }, { startMs: 300_000, endMs: 360_000 }] } : []));
    t.context.localStorage.getItem = (key) => (key === 'pigtv_auto_skip' ? (autoSkip ? '1' : '0') : 'tok');
    const listeners = {}, node = (extra) => ({ hidden: true, addEventListener: (type, fn) => { listeners[type] = fn; }, ...extra });
    const video = node({ currentTime: 0, duration: 600, readyState: 1 }), button = node(), strip = node({ innerHTML: '' });
    let controls = 0;
    const overlay = { querySelector: (s) => ({ video, '.skip-ad-btn': button, '.ad-markers': strip })[s] || null, focus() {}, _controls: { show: () => { controls++; } } };
    t.page._playerOverlay = overlay;
    await t.page.attachAdSkipping(overlay, 7);
    return { video, button, strip, controls: () => controls, press: () => listeners.click(),
        at(seconds) { video.currentTime = seconds; listeners.timeupdate(); return video.currentTime; } };
}

test('Skip break shows in a break and goes to its end', async () => {
    const t = await skipping();
    assert.equal((t.strip.innerHTML.match(/<span/g) || []).length, 2, 'both breaks are on the line');
    t.at(59);
    assert.equal(t.button.hidden, true);
    assert.equal(t.at(61), 61, 'with Auto-skip off nothing moves by itself');
    assert.equal(t.button.hidden, false);
    assert.equal(t.controls(), 1, 'it brings the controls up');
    t.press();
    assert.equal(t.video.currentTime, 120);
    assert.equal(t.button.hidden, true);
    t.at(310);
    t.press();
    assert.equal(t.video.currentTime, 360, 'the break it is in, not the first');
});

test('Auto-skip goes past each break by itself, once at its end stays there, and shows no button', async () => {
    const t = await skipping({ autoSkip: true });
    assert.equal(t.at(59), 59);
    assert.equal(t.at(60.2), 120);
    assert.equal(t.at(120), 120);
    assert.equal(t.at(301), 360);
    assert.equal(t.button.hidden, true);
});

test('the Recordings page asks again every 30 seconds while it is on the screen, and not in a hidden tab', async () => {
    const t = recordingsPage();
    let timer = null;
    t.context.setInterval = (fn, ms) => { timer = { fn, ms }; return 1; };
    await t.page.show();
    assert.equal(timer.ms, 30_000);
    const asked = () => t.requests.filter(u => u === '/api/recordings').length;
    const before = asked();
    timer.fn();
    await settle();
    assert.equal(asked(), before + 1);
    t.document.hidden = true;
    timer.fn();
    await settle();
    assert.equal(asked(), before + 1);
});

test('the TV Guide checks for a newer guide every five minutes', () => {
    let timer = null;
    const context = vm.createContext({ console, window: {}, document: { addEventListener() {} }, setInterval: (fn, ms) => { timer = { fn, ms }; return 1; } });
    loadUi(context);
    vm.runInContext(webSource('js/components/EpgGuide.js'), context);
    const guide = Object.create(context.window.EpgGuide.prototype);
    let checks = 0;
    guide.refreshTick = () => { checks++; };
    guide.startBackgroundRefresh();
    assert.equal(timer.ms, 5 * 60 * 1000);
    timer.fn();
    assert.equal(checks, 1);
});

test('Settings › Users sends the name, password and role chosen for a new account', async () => {
    const sent = [], fields = { 'new-username': 'sam', 'new-password': 'secret-1', 'new-role': 'admin' };
    let submit = null;
    const context = vm.createContext({
        console, localStorage: { getItem: () => 'tok' }, fetch: async (url, o) => { sent.push([o.method, url, o.body && JSON.parse(o.body)]); return jsonResponse({}); },
        document: { getElementById: (id) => (id === 'add-user-form' ? { addEventListener: (_, fn) => { submit = fn; }, reset() {} } : id in fields ? { value: fields[id] } : null) }
    });
    context.window = context;
    loadUi(context);
    loadApi(context);
    vm.runInContext(settingsSource(), context);
    newSettingsPage(context).users.initUserManagement();
    await submit({ preventDefault() {} });
    assert.deepEqual(sent, [['POST', '/api/auth/users', { username: 'sam', password: 'secret-1', role: 'admin' }]]);
});

/** The sign-in page's own script. `answer(url)` answers each request. */
async function signIn(answer) {
    const document = createDocument(), ids = {}, sent = [], stored = {}, went = [];
    document.getElementById = (id) => (ids[id] ||= document.createElement('div'));
    const context = vm.createContext({
        console: { ...console, error() {} }, document, URLSearchParams, history: { replaceState() {} },
        location: { search: '', pathname: '/login.html', replace: (to) => went.push(to) }, localStorage: { setItem: (k, v) => { stored[k] = v; } },
        fetch: async (url, o = {}) => { if (o.method) sent.push([o.method, url, JSON.parse(o.body)]); return answer(url); }
    });
    context.window = context;
    vm.runInContext(webSource('login.html').match(/<script>([\s\S]*)<\/script>/)[1], context);
    await settle();
    Object.assign(document.getElementById('username'), { value: 'mark' });
    Object.assign(document.getElementById('password'), { value: 'secret-1' });
    document.getElementById('login-form').dispatchEvent({ type: 'submit', preventDefault() {} });
    await settle();
    return { sent, stored, went, error: document.getElementById('error-message').textContent };
}
const BODY = { username: 'mark', password: 'secret-1' };

test('the sign-in page signs in, keeps the token and opens the app; a new server makes its first account instead', async () => {
    let t = await signIn((url) => jsonResponse(url === '/api/auth/setup-required' ? { setupRequired: false } : { token: 'T' }));
    assert.deepEqual(t.sent, [['POST', '/api/auth/login', BODY]]);
    assert.deepEqual([t.stored, t.went], [{ authToken: 'T' }, ['/']]);
    t = await signIn((url) => jsonResponse(url === '/api/auth/setup-required' ? { setupRequired: true } : { token: 'T' }));
    assert.deepEqual(t.sent, [['POST', '/api/auth/setup', BODY]]);
});

test('a refused sign-in says the server’s words and stores nothing', async () => {
    const t = await signIn((url) => (url === '/api/auth/setup-required' ? jsonResponse({}) : jsonResponse({ error: 'Wrong name or password' }, 401)));
    assert.deepEqual([t.error, t.stored, t.went], ['Wrong name or password', {}, []]);
});
