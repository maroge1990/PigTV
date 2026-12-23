const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');
const { settingsSource, newSettingsPage } = require('./helpers/settingsPage');

// Mark's review of every web setting (22 Dec 2026): which options stay, and where the ones that moved are now.
const html = webSource('index.html');
const panel = (id) => {
    const at = html.indexOf(`<div id="${id}" class="tab-content"`);
    assert.ok(at > 0, id);
    const next = html.indexOf('class="tab-content', at + id.length + 40);
    return html.slice(at, next < 0 ? undefined : next);
};
const settled = () => new Promise(resolve => setImmediate(resolve));

test('Playback has two switches, and the options with one right value have gone', () => {
    const inputs = [...panel('tab-playback').matchAll(/<(?:input|select)[^>]* id="([^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(inputs, ['setting-relay-enabled', 'setting-standby-enabled']);
    for (const gone of ['setting-arrow-keys', 'setting-shared-ingest', 'setting-ingest-renewal', 'setting-warm-next-channel', 'setting-hw-encoder',
        'setting-vaapi-hw-decode', 'setting-vaapi-cpu-scale', 'dvr-setting-prompt-timeout', 'import-exclusions', 'epg-last-refreshed', 'Only when re-encoding']) {
        assert.ok(!html.includes(gone), gone);
    }
    // Nor does any page still save one of them.
    const js = settingsSource() + webSource('js/components/VideoPlayer.js') + webSource('js/pages/LivePage.js') + webSource('js/api.js');
    assert.doesNotMatch(js, /arrowKeysChangeChannel|sharedIngestEnabled|ingestReconnectRenewal|warmNextChannel|vaapi(HwDecode|CpuScale)|recordingPromptTimeoutMin|import-exclusions/);
});

test('what moved is in its new place, once', () => {
    for (const [id, where] of [['notify-url', 'tab-status'], ['hw-info-container', 'tab-status'], ['setting-user-agent', 'tab-providers'], ['epg-refresh-interval', 'tab-providers']]) {
        assert.ok(panel(where).includes(`id="${id}"`), `${id} in ${where}`);
        assert.equal(html.split(`id="${id}"`).length, 2, `${id} once`);
    }
    assert.match(panel('tab-recording'), /Start early \(minutes\)[\s\S]*Finish late \(minutes\)/, 'the app\'s words');
});

// A panel moved with one closing tag too few put every page after it inside it: only the first few could be seen.
test('every Settings page is beside the others, not inside one', () => {
    const body = html.replace(/<!--[\s\S]*?-->|<script[\s\S]*?<\/script>/g, '');
    let depth = 0;
    const at = {};
    for (const [tag, id] of body.matchAll(/<\/?div\b(?:[^>]*? id="([^"]+)")?[^>]*>/g)) {
        if (tag.startsWith('</')) { depth--; continue; }
        if (/class="tab-content/.test(tag)) at[id] = depth;
        depth++;
    }
    assert.equal(depth, 0, 'every <div> is closed');
    assert.deepEqual([...new Set(Object.values(at))].length, 1, JSON.stringify(at));
});

function page(API) {
    const els = {};
    const el = (id) => (els[id] ||= { id, value: '', checked: false, disabled: false, hidden: false, textContent: '', innerHTML: '', dataset: {}, listeners: {},
        classList: { toggle() {} }, setAttribute() {}, querySelector: () => null, querySelectorAll: () => [], addEventListener(t, fn) { this.listeners[t] = fn; } });
    const context = vm.createContext({ console: { ...console, error() {} }, API, document: { getElementById: el, querySelectorAll: () => [], addEventListener() {} } });
    context.window = context;
    loadUi(context);
    vm.runInContext(settingsSource(), context);
    return { settings: newSettingsPage(context), el, context };
}

test('Providers shows the sync interval the server holds, read when it opens (it could show 24 hours for another value)', async () => {
    const { settings, el } = page({ settings: { get: async () => ({ epgRefreshInterval: '4', userAgentPreset: 'custom', userAgentCustom: 'My TV/1.0' }) } });
    await settings.providerOptions.loadProviderOptions();
    assert.equal(el('epg-refresh-interval').value, '4');
    assert.equal(el('setting-user-agent').value, 'custom');
    assert.equal(el('setting-user-agent-custom').value, 'My TV/1.0');
    assert.equal(el('custom-user-agent-row').hidden, false);
});

test('turning recovery off turns the standby off too, and saves both', async () => {
    const sent = [];
    const { settings, el } = page({ settings: { update: async (body) => { sent.push({ ...body }); return body; } } });
    settings.playback.initPlaybackSettings();
    Object.assign(el('setting-standby-enabled'), { checked: true });
    el('setting-relay-enabled').checked = false;
    el('setting-relay-enabled').listeners.change();
    await settled();
    assert.deepEqual(sent, [{ relayEnabled: false }, { standbyEnabled: false }]);
    assert.equal(el('setting-standby-enabled').checked, false);
    assert.equal(el('setting-standby-enabled').disabled, true);
});

test('notifications are read once when Status opens, and saved together', async () => {
    let reads = 0;
    const sent = [];
    const { settings, el } = page({ settings: { get: async () => { reads++; return { notifyWebhookUrl: 'https://ntfy.example/pig', notifyWebhookFormat: 'text' }; },
        update: async (body) => { sent.push({ ...body }); return body; } } });
    settings.app = { status: { show() {} } };
    settings.loadPanel('status');
    await settled();
    assert.equal(reads, 1);
    assert.equal(el('notify-url').value, 'https://ntfy.example/pig');
    assert.equal(el('notify-format').value, 'text');
    settings.notifications.initNotifications();
    el('notify-url').value = ' https://ntfy.example/other ';
    await el('notify-save').listeners.click();
    assert.deepEqual(sent, [{ notifyWebhookUrl: 'https://ntfy.example/other', notifyWebhookFormat: 'text' }]);
    assert.equal(el('notify-status').textContent, 'Saved');
});

test('Status names an encoder chosen on an older server, and gives it up', async () => {
    const sent = [];
    let encoder = 'vaapi', auto = null;
    const { settings, el } = page({ settings: { get: async () => ({ hwEncoder: encoder }), hardware: async () => ({ recommended: 'nvenc' }),
        update: async (body) => { sent.push({ ...body }); encoder = body.hwEncoder; return {}; } } });
    const box = el('hw-info-container');
    box.querySelector = (s) => (s === '[data-hw-auto]' && box.innerHTML.includes('data-hw-auto') ? { addEventListener: (type, run) => { auto = run; } } : null);
    const { hardware } = settings;
    await hardware.loadHardwareInfo();
    assert.match(box.innerHTML, /Encoder in use: <strong>VAAPI<\/strong>/);
    assert.doesNotMatch(box.innerHTML, /Using software/);
    await auto();
    await new Promise(setImmediate);
    assert.deepEqual(sent, [{ hwEncoder: 'auto' }]);
    assert.doesNotMatch(box.innerHTML, /Encoder in use/);
});

test('Providers reads its sync and User-Agent settings when it opens, and Status its hardware with the details', () => {
    const { settings, context } = page({});
    const read = [];
    settings.providers = { load: () => read.push('providers') };
    settings.providerOptions = { loadProviderOptions: () => read.push('options') };
    settings.loadPanel('providers');
    assert.deepEqual(read, ['providers', 'options']);
    const vm = require('node:vm');
    vm.runInContext(require('./helpers/webSource').webSource('js/pages/StatusPage.js'), context);
    const status = new context.StatusPage({ pages: { settings: { hardware: { loadHardwareInfo: () => read.push('hardware') } } } });
    status.loadEpgCategories = () => {};
    status.loadExtras();
    assert.deepEqual(read.slice(2), ['hardware']);
});
