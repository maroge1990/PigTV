const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { settingsSource, newSettingsPage } = require('./helpers/settingsPage');

// #64: one save model in Settings. A single switch or list saves when changed; if the save fails, the control goes back
// to the value the server holds and a notice says why and that it is back. Before: a switch flipped back with a notice
// that gave no reason, and a list (encoder, User-Agent, guide refresh) kept the refused value with "Try again".

const refused = (message, status = 400) => Object.assign(new Error(message), { status });

const settle = () => new Promise(resolve => setImmediate(resolve));

function page({ update }) {
    const els = {};
    const el = (id) => (els[id] ||= {
        id, type: id.includes('agent') || id.includes('interval') ? 'select-one' : 'checkbox',
        value: '', checked: false, disabled: false, hidden: false, textContent: '', style: {}, listeners: {},
        classList: { toggle() {} },
        addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
    });
    const fire = async (id) => {
        // As a browser does: every listener runs at once, and nothing waits for a save (a test's answer may be held).
        (el(id).listeners.change || []).forEach(fn => fn());
        await new Promise(resolve => setImmediate(resolve));
    };
    const sent = [];
    const context = vm.createContext({
        console: { ...console, error() {}, log() {} },
        document: { getElementById: el, querySelectorAll: () => [], addEventListener() {} },
        API: { settings: { update: async (body) => { sent.push(body); return update(body); } } }
    });
    context.window = context;
    loadUi(context);
    vm.runInContext(settingsSource(), context);
    const settings = newSettingsPage(context.window);
    settings.app = {};
    settings.providerOptions.saved = { userAgentPreset: 'chrome', userAgentCustom: '', epgRefreshInterval: '24' };
    return { settings, el, fire, sent, toasts: context.toasts };
}

test('a switch whose save is refused goes back and the notice gives the server\'s reason', async () => {
    const { settings, el, fire, toasts } = page({ update: async () => { throw refused('Recovery needs a backup provider'); } });
    settings.playback.initPlaybackSettings();
    el('setting-relay-enabled').checked = true;
    await fire('setting-relay-enabled');
    assert.equal(el('setting-relay-enabled').checked, false, 'back to the saved value');
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0][0], 'That setting was not saved. Recovery needs a backup provider. It is back to how it was.');
    assert.equal(toasts[0][1].kind, 'error');
});

test('a save that never reached the server says so, and the switch is back', async () => {
    const { settings, el, fire, toasts } = page({ update: async () => { throw new TypeError('Failed to fetch'); } });
    settings.playback.initPlaybackSettings();
    el('setting-standby-enabled').checked = true;
    await fire('setting-standby-enabled');
    assert.equal(el('setting-standby-enabled').checked, false);
    assert.equal(toasts[0][0], 'That setting was not saved: the server could not be reached. It is back to how it was.');
});

test('a list whose save is refused goes back, closes what it opened, and says why', async () => {
    const { settings, el, fire, toasts, sent } = page({ update: async () => { throw refused('That User-Agent is not allowed'); } });
    settings.providerOptions.initProviderOptions();
    el('setting-user-agent').value = 'custom';
    el('setting-user-agent').listeners.change.forEach(fn => fn());
    assert.equal(el('custom-user-agent-row').hidden, false, 'Custom opens its field at once');
    await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ userAgentPreset: 'custom' }], 'one key, as #9');
    assert.equal(el('setting-user-agent').value, 'chrome', 'the list shows the saved one again');
    assert.equal(toasts[0][0], 'That setting was not saved. That User-Agent is not allowed. It is back to how it was.');
    assert.equal(el('provider-options-status').textContent, '', 'no "Saved"');
    assert.equal(el('custom-user-agent-row').hidden, true, 'the custom field it opened is closed again');
});

test('a saved list says Saved and keeps what the server saved', async () => {
    const { settings, el, fire, toasts } = page({ update: async (body) => ({ ...body }) });
    settings.providerOptions.initProviderOptions();
    el('epg-refresh-interval').value = '12';
    await fire('epg-refresh-interval');
    assert.equal(settings.providerOptions.saved.epgRefreshInterval, '12');
    assert.equal(el('provider-options-status').textContent, 'Saved');
    assert.equal(toasts.length, 0);
});

test('recovery put back after a refused save frees the standby switch again', async () => {
    const { settings, el, fire, toasts } = page({ update: async (body) => { if ('relayEnabled' in body) throw refused('Recovery cannot be turned off while a recording uses it'); return body; } });
    settings.playback.initPlaybackSettings();
    Object.assign(el('setting-relay-enabled'), { checked: false });
    Object.assign(el('setting-standby-enabled'), { checked: true });
    await fire('setting-relay-enabled');
    assert.equal(el('setting-relay-enabled').checked, true, 'recovery is back on');
    assert.equal(el('setting-standby-enabled').disabled, false, 'so the standby is not greyed out');
    assert.equal(toasts.length, 1, 'one notice: the standby was saved off');
});

// Codex review (medium): each save captured the value before it, and saves of one setting overlapped. chrome → vlc →
// tivimate with tivimate saved and vlc then refused put the list back to chrome while the server held tivimate.
// Now saves of a setting go one at a time, and a failure goes back to the last value the server confirmed.
function deferredUpdate() {
    const waiting = [];
    const update = (body) => new Promise((resolve, reject) => waiting.push({ body, ok: () => resolve({ ...body }), no: (m) => reject(refused(m)) }));
    return { update, waiting };
}

test('a later change waits for the earlier save; an earlier failure does not undo a later success', async () => {
    const d = deferredUpdate();
    const { settings, el, fire, toasts } = page({ update: d.update });
    settings.providerOptions.initProviderOptions();
    el('setting-user-agent').value = 'vlc'; await fire('setting-user-agent');
    el('setting-user-agent').value = 'tivimate'; await fire('setting-user-agent');
    assert.equal(d.waiting.length, 1, 'the second save is not sent while the first is on its way');
    d.waiting[0].no('vlc is not available'); await settle();
    assert.equal(el('setting-user-agent').value, 'tivimate', 'a newer change is waiting: the list is left alone');
    assert.match(toasts[0][0], /vlc is not available\.$/, 'it says the earlier one failed, not that the list is back');
    assert.equal(d.waiting.length, 2);
    d.waiting[1].ok(); await settle();
    assert.equal(el('setting-user-agent').value, 'tivimate');
    assert.equal(settings.providerOptions.saved.userAgentPreset, 'tivimate', 'and what the server holds is kept');
    assert.equal(toasts.length, 1);
});

test('a later failure goes back to the last confirmed value, never to one from before a success', async () => {
    const d = deferredUpdate();
    const { settings, el, fire, toasts } = page({ update: d.update });
    settings.providerOptions.initProviderOptions();
    el('setting-user-agent').value = 'vlc'; await fire('setting-user-agent');
    el('setting-user-agent').value = 'tivimate'; await fire('setting-user-agent');
    d.waiting[0].ok(); await settle();
    d.waiting[1].no('tivimate is not available'); await settle();
    assert.equal(el('setting-user-agent').value, 'vlc', 'back to the saved vlc, not to chrome');
    assert.equal(settings.providerOptions.saved.userAgentPreset, 'vlc');
    assert.match(toasts[0][0], /It is back to how it was\.$/);
});

test('two failures in a row go back to the value the server held, not to the first refused one', async () => {
    const d = deferredUpdate();
    const { settings, el, fire, toasts } = page({ update: d.update });
    settings.providerOptions.initProviderOptions();
    el('setting-user-agent').value = 'vlc'; await fire('setting-user-agent');
    el('setting-user-agent').value = 'tivimate'; await fire('setting-user-agent');
    d.waiting[0].no('no vlc'); await settle();
    d.waiting[1].no('no tivimate'); await settle();
    assert.deepEqual(d.waiting.map(w => w.body.userAgentPreset), ['vlc', 'tivimate'], 'sent in the order made');
    assert.equal(el('setting-user-agent').value, 'chrome', 'chrome, as the server holds it, not the refused vlc');
    assert.equal(settings.providerOptions.saved.userAgentPreset, 'chrome');
    assert.equal(toasts.length, 2);
});

test('#557: a settings save outlives a tab closed while it is slow, unless it is too big to be sent that way', async () => {
    const vm = require('node:vm');
    const { loadApi } = require('./helpers/webApi');
    const sent = [];
    const context = vm.createContext({ console, localStorage: { getItem: () => 'tok' }, fetch: async (url, options) => {
        sent.push([url, options.keepalive === true]);
        return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
    } });
    context.window = context;
    loadApi(context);
    const API = context.API;
    await API.settings.update({ a: 1 });
    await API.sports.setFollows({});
    await API.sports.savePreferences({});
    await API.library.saveCategories({ order: [], hidden: [] });
    await API.library.saveCategories({ order: Array.from({ length: 4000 }, (_, i) => ({ sourceId: 1, id: `category-${i}` })), hidden: [] });
    assert.deepEqual(sent.map(x => x[1]), [true, true, true, true, false]);
});

test('#557: the keepalive limit is in bytes, and counts the saves still on their way', async () => {
    const vm = require('node:vm');
    const { loadApi } = require('./helpers/webApi');
    const sent = [], held = [];
    const context = vm.createContext({ console, TextEncoder, localStorage: { getItem: () => 'tok' }, fetch: (url, options) => {
        sent.push(options.keepalive === true);
        return new Promise(r => held.push(() => r({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) })));
    } });
    context.window = context;
    loadApi(context);
    const save = (n, name) => context.API.library.saveCategories({ order: Array.from({ length: n }, (_, i) => ({ sourceId: 1, id: `${name}-${i}` })), hidden: [] });
    const all = [save(1200, 'رياضة العربية'), save(900, 'category'), save(900, 'category')];
    while (held.length < 3) await new Promise(r => setImmediate(r));
    assert.deepEqual(sent, [false, true, false], 'too many bytes; fits; does not fit beside the one in flight');
    held.forEach(r => r());
    await Promise.all(all);
    const after = save(900, 'category');
    while (held.length < 4) await new Promise(r => setImmediate(r));
    held[3]();
    await after;
    assert.equal(sent[3], true);
});
