const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { SETTINGS_FILES, settingsSource, newSettingsPage } = require('./helpers/settingsPage');
const { webSource } = require('./helpers/webSource');

// #61: facts the server already had that the web never showed. The real Settings.js with a recorded fetch.
const js = (file) => webSource(`js/${file}`);

function settingsPage(elements, routes, calls) {
    const ctx = vm.createContext({
        console: { ...console, error() {} }, localStorage: { getItem: () => 'tok' },
        document: { getElementById: (id) => elements[id] || null, querySelectorAll: () => [], querySelector: () => null },
        fetch: async (url, opts = {}) => {
            const key = `${opts.method || 'GET'} ${String(url).split('?')[0]}`;
            calls.push(key);
            const body = typeof routes[key] === 'function' ? routes[key]() : routes[key];
            const status = body === undefined ? 404 : 200;
            return { ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body ?? { error: 'No such API endpoint' } };
        }
    });
    ctx.window = ctx;
    loadUi(ctx);
    vm.runInContext(js('api.js'), ctx);
    loadUi(ctx);
    vm.runInContext(settingsSource(), ctx);
    return newSettingsPage(ctx);
}

/** An element whose querySelector('[data-hw-redetect]') finds the button drawn into it. */
function box() {
    const el = { innerHTML: '', button: null };
    el.querySelector = (sel) => {
        if (sel !== '[data-hw-redetect]' || !el.innerHTML.includes('data-hw-redetect')) return null;
        el.button = { disabled: false, textContent: 'Re-detect GPU', listeners: {}, addEventListener(t, fn) { this.listeners[t] = fn; } };
        return el.button;
    };
    return el;
}

// 0367: POST /api/settings/hw-info/refresh existed with no button (a GPU passed through after start was never seen).
test('#61: Status has a Re-detect GPU button that probes again and redraws what it found', async () => {
    const container = box();
    const calls = [];
    let probes = 0;
    const page = settingsPage({ 'hw-info-container': container }, {
        'GET /api/settings/hw-info': { nvidia: { available: false }, amf: { available: false }, qsv: { available: false }, vaapi: { available: false }, recommended: 'software' },
        'POST /api/settings/hw-info/refresh': () => { probes++; return { nvidia: { available: false }, amf: { available: false }, qsv: { available: false }, vaapi: { available: true, device: '/dev/dri/renderD128' }, recommended: 'vaapi' }; }
    }, calls);
    await page.hardware.loadHardwareInfo();
    assert.match(container.innerHTML, /No GPU acceleration detected/);
    const button = container.button;
    assert.ok(button, 'the button is drawn');
    button.listeners.click();
    assert.equal(button.disabled, true);
    await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
    assert.equal(probes, 1);
    assert.deepEqual(calls, ['GET /api/settings/hw-info', 'GET /api/settings', 'POST /api/settings/hw-info/refresh', 'GET /api/settings']);
    assert.match(container.innerHTML, /renderD128/);
    assert.match(container.innerHTML, /Detected again just now/);
});

