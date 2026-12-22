const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { settingsSource, newSettingsPage } = require('./helpers/settingsPage');

// Settings › Providers › Groups never imported: what is ticked on screen is saved as the provider's whole list. Save
// with no list on screen (still loading, or the load failed) sent an empty one, which cleared every group excluded
// before; with a slow answer, one provider's groups could be shown, and saved, under another.
const settled = () => new Promise(resolve => setImmediate(resolve));

function panel({ groups }) {
    const els = {};
    const el = (id) => (els[id] ||= {
        id, value: '', textContent: '', innerHTML: '', listeners: {}, style: {}, classList: { toggle() {}, add() {}, remove() {} },
        querySelector: () => null, addEventListener(t, fn) { this.listeners[t] = fn; }
    });
    const saved = [];
    const context = vm.createContext({
        console: { ...console, error() {}, log() {} },
        document: {
            getElementById: el, addEventListener() {},
            querySelectorAll: (s) => (s.startsWith('#import-exclusions-list')
                ? [...el('import-exclusions-list').innerHTML.matchAll(/value="([^"]+)" checked/g)].map(m => ({ value: m[1] })) : [])
        },
        API: { sources: {
            providers: async () => [{ id: 1, name: 'Main' }, { id: 2, name: 'Backup' }],
            importExclusions: groups,
            setImportExclusions: async (id, ids) => { saved.push([String(id), [...ids]]); return { ok: true }; }
        } }
    });
    context.window = context;
    loadUi(context);
    vm.runInContext(settingsSource(), context);
    el('import-exclusions-provider').value = '1';
    return { settings: newSettingsPage(context.window).importExclusions, el, saved };
}
const group = (id) => ({ id, name: `Group ${id}`, imported: 0, excluded: true, skippedAtLastSync: 3 });

test('Save after the groups failed to load, or while they load, saves nothing and says so', async () => {
    let answer;
    const { settings, el, saved } = panel({ groups: () => new Promise((resolve, reject) => { answer = { resolve, reject }; }) });
    const loading = settings.loadImportExclusions();
    await settled();
    await settings.saveImportExclusions();
    assert.deepEqual(saved, [], 'still loading');
    answer.reject(new Error('no answer'));
    await loading;
    await settings.saveImportExclusions();
    assert.deepEqual(saved, [], 'the load failed');
    assert.match(el('import-exclusions-status').textContent, /^Nothing was saved/);

    const again = settings.loadImportExclusions();
    await settled();
    answer.resolve({ groups: [group('10')] });
    await again;
    await settings.saveImportExclusions();
    assert.deepEqual(saved, [['1', ['10']]], 'with the groups on screen it saves them');
});

test('a slow answer for the provider picked before is not shown under the one picked now', async () => {
    const answers = {};
    const { settings, el, saved } = panel({ groups: (id) => new Promise(resolve => { answers[id] = resolve; }) });
    const first = settings.renderImportExclusions('1');
    el('import-exclusions-provider').value = '2';
    const second = settings.renderImportExclusions('2');
    answers[2]({ groups: [group('20')] });
    await second;
    answers[1]({ groups: [group('10')] });
    await first;
    assert.match(el('import-exclusions-list').innerHTML, /Group 20/);
    await settings.saveImportExclusions();
    assert.deepEqual(saved, [['2', ['20']]]);
});
