const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');
const { nameCalls } = require('./helpers/webApi');

// #63: first run. An admin gets a checklist (components/FirstRun.js) at the top of Settings › Status, each step ticking
// off from what the server says. (Until 23 Dec 2026 it was drawn on Live TV, a page the web no longer has.) The real
// StatusPage.showSetup, FirstRun and ProvidersSettings (for ProviderFormat); API and timers stubbed.
const read = (f) => webSource(f);

function setup({ role = 'admin', replies = {}, stored = null, username = 'mark' } = {}) {
    const timers = [];
    const storage = new Map(stored ? [['pigtv_first_run_tested', stored]] : []);
    const calls = [];
    const navigations = [];
    const reply = (key, fallback) => {
        calls.push(key);
        const r = replies[key];
        if (r instanceof Error) return Promise.reject(r);
        return Promise.resolve(typeof r === 'function' ? r() : r === undefined ? fallback : r);
    };
    const API = {
        sources: {
            providers: () => reply('providers', []),
            getStatus: () => reply('status', []),
            test: (id) => reply(`test ${id}`, { success: true }),
            sync: (id) => reply(`sync ${id}`, { success: true })
        },
        epg: { mappings: () => reply('mappings', []) },
        request: (method, url) => reply(`${method} ${url}`, null),
        library: { categories: async () => [], allChannels: async () => [], favourites: async () => [] }
    };
    const element = () => ({ dataset: {}, style: {}, innerHTML: '', className: '', value: '', querySelector: () => null, querySelectorAll: () => [], addEventListener() {} });
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        window: { app: { currentUser: { role, username }, navigateTo: (...a) => navigations.push(a) } },
        API,
        document: { addEventListener() {}, getElementById: () => null, createElement: element, visibilityState: 'visible' },
        Icons: { favorite: '', favoriteOutline: '' },
        localStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {}
    });
    nameCalls(context);
    loadUi(context);
    for (const f of ['js/pages/ProvidersSettings.js', 'js/components/FirstRun.js', 'js/pages/StatusPage.js']) vm.runInContext(read(f), context);
    const container = Object.assign(element(), { hidden: true });
    context.document.getElementById = (id) => (id === 'status-setup' ? container : null);
    const reloads = [];
    const page = Object.create(vm.runInContext('StatusPage', context).prototype);
    page.app = { channelList: { reload: () => reloads.push(1) } };
    return { context, page, container, timers, calls, navigations, storage, reloads, FirstRun: vm.runInContext('FirstRun', context) };
}
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
const steps = (html) => [...html.matchAll(/class="first-run-step ([a-z- ]+)" data-step="([a-z]+)"/g)].map(m => `${m[2]}:${m[1].trim()}`);

const PRIMARY = { id: 5, type: 'xtream', name: 'Main', role: 'primary', enabled: true };

test('#63: an admin with no provider gets the checklist on Status, opening on Add a provider', async () => {
    const { page, container, navigations } = setup();
    page.showSetup();
    await settle();
    assert.match(container.innerHTML, /Set up PigTV/);
    assert.deepEqual(steps(container.innerHTML),
        ['provider:is-current', 'test:is-waiting', 'sync:is-waiting', 'guide:is-waiting', 'device:is-waiting']);
    assert.match(container.innerHTML, /btn-primary" data-first-run="provider">Add a provider</, 'the one rose button is the first step\'s');
    assert.equal((container.innerHTML.match(/btn-primary/g) || []).length, 1);
    // Its button opens Settings › Providers, whose add form is open while there is no provider.
    const firstRun = page.setup;
    await firstRun.act('provider', container);
    assert.deepEqual(JSON.parse(JSON.stringify(navigations)), [['settings', 'push', 'providers']]);
});

test('#63: someone who is not an admin sees no setup steps, and reads nothing for them', async () => {
    const { page, container, calls } = setup({ role: 'viewer' });
    page.showSetup();
    await settle();
    assert.equal(container.innerHTML, '');
    assert.equal(container.hidden, true);
    assert.deepEqual(calls, []);
});

test('#63: once a provider is added, the next steps are its test and its first sync, with the sync\'s progress', async () => {
    const now = Date.now();
    const { page, container, timers, FirstRun } = setup({ replies: {
        providers: [PRIMARY, { id: 6, type: 'm3u', name: 'Spare', role: 'backup' }],
        status: [{ source_id: 5, type: 'all', status: 'syncing', last_sync: now - 3 * 60000 }]
    } });
    page.showSetup();
    await settle();
    assert.deepEqual(steps(container.innerHTML),
        ['provider:is-done', 'test:is-current', 'sync:is-waiting is-busy', 'guide:is-waiting', 'device:is-waiting']);
    assert.match(container.innerHTML, /Main is added\./);
    assert.match(container.innerHTML, /data-first-run="test">Test connection</);
    assert.match(container.innerHTML, /Syncing… started 3 minutes ago\. A large list can take a while/);
    assert.equal(timers.at(-1).ms, 3000, 'a running sync is read again in 3 s');
    assert.equal(FirstRun.primaryOf([{ id: 6, role: 'backup' }, PRIMARY]).id, 5);
});

test('#63: Test connection runs on the saved provider, and a pass is remembered', async () => {
    const { page, container, storage } = setup({ replies: { providers: [PRIMARY], 'test 5': { success: true } } });
    page.showSetup();
    await settle();
    await page.setup.act('test', container);
    assert.equal(storage.get('pigtv_first_run_tested'), '5');
    assert.match(container.innerHTML, /data-step="test"/);
    assert.deepEqual(steps(container.innerHTML).slice(0, 3), ['provider:is-done', 'test:is-done', 'sync:is-current']);
    assert.match(container.innerHTML, /Connection successful\./);
});

test('#63: a failed test says so and can be run again; a failed sync offers Sync again', async () => {
    const { page, container, calls } = setup({ replies: {
        providers: [PRIMARY], 'test 5': { success: false, error: 'Account expired' },
        status: [{ source_id: 5, type: 'all', status: 'error', error: 'Bad login', last_sync: Date.now() }]
    } });
    page.showSetup();
    await settle();
    await page.setup.act('test', container);
    assert.match(container.innerHTML, /first-run-detail error">Connection failed: Account expired\. Check the address and login/);
    assert.match(container.innerHTML, /data-first-run="test">Test connection</, 'the test can be run again');
    assert.match(container.innerHTML, /data-first-run="sync">Sync again</);
    await page.setup.act('sync', container);
    assert.ok(calls.includes('sync 5'));
});

test('#63: when the first sync finishes, the channels are read and the checklist goes', async () => {
    let state = 'syncing';
    const { page, timers, reloads } = setup({ replies: {
        providers: [PRIMARY], status: () => [{ source_id: 5, type: 'all', status: state, last_sync: Date.now() }]
    } });
    page.showSetup();
    await settle();
    assert.equal(reloads.length, 0);
    state = 'success';
    timers.at(-1).fn();
    await settle();
    assert.equal(reloads.length, 1, 'the channels it brought are read');
});

test('#63: guide matching and pairing tick off from the server, and their buttons open their Settings', async () => {
    const { FirstRun } = setup();
    const done = (facts) => JSON.parse(JSON.stringify(FirstRun.steps(facts).filter(s => s.done).map(s => s.key)));
    const synced = { source_id: 5, type: 'all', status: 'success' };
    assert.deepEqual(done({ primary: PRIMARY, row: synced, tested: false, mappings: 0, unmatched: 12, devices: 0 }), ['provider', 'test', 'sync'],
        'a sync that worked proves the connection');
    assert.deepEqual(done({ primary: PRIMARY, row: synced, mappings: 0, unmatched: 0, devices: 1 }), ['provider', 'test', 'sync', 'guide', 'device']);
    assert.deepEqual(done({ primary: PRIMARY, row: null, mappings: 3, unmatched: null, devices: null }), ['provider', 'guide']);
    assert.equal(FirstRun.shouldShow({ primary: PRIMARY, row: synced }), false, 'after the first sync there is no checklist');
    assert.equal(FirstRun.shouldShow({ primary: null, row: null }), true);

    const { page, container, navigations } = setup({ replies: { providers: [PRIMARY] } });
    page.showSetup();
    await settle();
    await page.setup.act('guide', container);
    await page.setup.act('device', container);
    assert.deepEqual(JSON.parse(JSON.stringify(navigations)), [['settings', 'push', 'channels/epg'], ['settings', 'push', 'devices']]);
});

// Mark, 15 Nov 2026: after the first sync, the steps still open (guide matching, pairing) stay as a slim banner in
// the same place, for admins, until both are done or it is closed (for good, per account).
const SYNCED = { source_id: 5, type: 'all', status: 'success', last_sync: 0 };
async function drawBanner(options) {
    const s = setup(options);
    s.page.showSetup();
    await settle();
    s.banner = s.container.innerHTML;
    return s;
}

test('#63: synced and the guide not matched: the banner offers what is left', async () => {
    const { banner } = await drawBanner({ replies: { providers: [PRIMARY], status: [SYNCED], mappings: [], 'GET /epg/unmatched?limit=1': { total: 40, channels: [] }, 'GET /devices': [] } });
    assert.match(banner, /class="first-run-banner"/);
    assert.match(banner, /data-first-run="guide">Match channels to the guide</);
    assert.match(banner, /data-first-run="device">Pair an Apple TV</);
    assert.match(banner, /aria-label="Close the setup steps"/);
    const { banner: one } = await drawBanner({ replies: { providers: [PRIMARY], status: [SYNCED], mappings: [], 'GET /epg/unmatched?limit=1': { total: 40 }, 'GET /devices': [{ id: 'd' }] } });
    assert.match(one, /data-first-run="guide"/);
    assert.doesNotMatch(one, /data-first-run="device"/, 'a paired device is done');
});

test('#63: both done, or the banner closed, or not an admin: no banner', async () => {
    const done = await drawBanner({ replies: { providers: [PRIMARY], status: [SYNCED], mappings: [{ tvgId: 'x' }], 'GET /devices': [{ id: 'd' }] } });
    assert.equal(done.banner, '');
    const viewer = await drawBanner({ role: 'viewer', replies: { providers: [PRIMARY], status: [SYNCED], mappings: [], 'GET /devices': [] } });
    assert.equal(viewer.banner, '');
    assert.deepEqual(viewer.calls, [], 'nothing is read for a viewer');
    const open = await drawBanner({ replies: { providers: [PRIMARY], status: [SYNCED], mappings: [], 'GET /devices': [] } });
    assert.match(open.banner, /first-run-banner/);
    open.FirstRun.closeBanner();
    assert.equal(open.storage.get('pigtv_first_run_banner_closed:mark'), '1', 'kept per account');
    open.page.showSetup();
    await settle();
    assert.equal(open.container.innerHTML, '', 'closed for good');
    assert.equal(open.container.hidden, true);
});

test('#63: leaving Status stops the reads; a tab in the background waits', async () => {
    const h = setup({ replies: { providers: [] } });
    h.page.showSetup();
    await settle();
    const reads = () => h.calls.filter(c => c === 'providers').length;
    assert.equal(reads(), 1);
    h.context.document.visibilityState = 'hidden';
    h.timers.at(-1).fn(); await settle();
    assert.equal(reads(), 1, 'hidden: no read');
    h.context.document.visibilityState = 'visible';
    h.timers.at(-1).fn(); await settle();
    assert.equal(reads(), 2);
    h.page.setup.stop();
    h.timers.at(-1).fn(); await settle();
    assert.equal(reads(), 2, 'left: nothing is read');
});
