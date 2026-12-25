const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

// 0172 (multi-provider P4): the API client's provider and link calls, the pure helpers behind Settings ->
// Providers and Settings -> Backup links, and the two panels' rendering and error handling, with a stub DOM.
const js = (file) => webSource(`js/${file}`);
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

function harness(replies = {}) {
    const requests = [];
    const el = (id) => ({ id, innerHTML: '', textContent: '', value: '', disabled: false, checked: false,
        classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
    const elements = new Proxy({}, { get: (t, id) => (t[id] ||= el(id)) });
    const context = vm.createContext({
        TextEncoder, // every browser has it (api.js counts a keepalive body in bytes)
        console: { ...console, log() {}, warn() {}, error() {} },
        localStorage: { getItem: () => 'tok', setItem() {}, removeItem() {} },
        document: { getElementById: (id) => elements[id], querySelectorAll: () => [] },
        setTimeout: () => 0, clearTimeout() {}, confirm: () => true,
        fetch: async (url, opts = {}) => {
            const key = `${opts.method || 'GET'} ${url}`;
            requests.push({ key, body: opts.body ? JSON.parse(opts.body) : undefined });
            const reply = typeof replies[key] === 'function' ? replies[key]() : replies[key];
            const status = reply === undefined ? 404 : (reply && reply.__status) || 200;
            const body = reply && reply.__status ? { error: reply.error, code: reply.code } : reply;
            return { ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
        }
    });
    context.window = context;
    loadUi(context);
    for (const f of ['api.js', 'pages/ProvidersSettings.js', 'pages/BackupLinksSettings.js']) vm.runInContext(js(f), context);
    return { context, elements, requests, F: context.ProviderFormat, L: context.LinkFormat };
}
const plain = (v) => JSON.parse(JSON.stringify(v));

test('0182: Providers is the one page for content input; Sources and the Backup links tab are gone', () => {
    assert.match(html, /data-tab="providers"><span class="settings-row-name">Providers</);
    assert.doesNotMatch(html, /data-tab="sources"/);
    assert.doesNotMatch(html, /data-tab="backuplinks"/, 'Backup links opens from a backup card');
    assert.doesNotMatch(html, /id="(add-xtream|add-m3u|add-epg|xtream-list|m3u-list|epg-list)"/);
    assert.match(html, /id="tab-providers"[\s\S]*id="epg-refresh-interval"[\s\S]*id="tab-backuplinks"/, 'the sync interval sits with the providers');
    assert.match(html, /id="tab-backuplinks"[\s\S]*id="links-back"/);
    const tabs = [...html.matchAll(/<button[^>]* class="settings-row" data-tab="(\w+)"/g)].map(m => m[1]);
    assert.deepEqual(tabs, ['sport', 'guide', 'appearance', 'account', 'about', 'status', 'providers', 'channels', 'recording', 'playback', 'devices', 'users'],
        'Yours, then Server');
    assert.deepEqual([...html.matchAll(/class="subtab[^"]*" data-subtab="(\w+)"/g)].map(m => m[1]), ['content', 'lineup', 'epg']);
    assert.doesNotMatch(html, /id="tab-debug"|id="kill-all-streams"|setting-stream-format|Stream Processing/, 'Debug moved to Status; the dead stream format setting is gone');
    assert.match(js('pages/Settings.js'), /panels: \['content', 'lineup', 'epg'\][\s\S]*panels: \['playback'\]/);
    assert.match(html, /pages\/ProvidersSettings\.js/);
    assert.match(html, /pages\/BackupLinksSettings\.js[^>]*>[\s\S]*pages\/Settings\.js/, 'loaded before Settings.js, which builds them');
});

test('API client: the provider and link calls use the admin routes with the right bodies', async () => {
    const { context, requests } = harness({
        'GET /api/sources/providers': [], 'PUT /api/sources/order': {}, 'GET /api/sources/4/account': {}, 'POST /api/sources/4/account/check': {},
        'GET /api/sources/4/backup-channels?search=fox%20501&limit=50': [],
        'GET /api/links/summary': {}, 'PUT /api/links/9': {}, 'POST /api/links': {}, 'POST /api/links/approve-pending': {}, 'POST /api/links/relink': {},
        'GET /api/links?offset=100&limit=100&status=pending&backupSourceId=4&categoryId=c%201&search=fox&unlinked=1': { channels: [] },
        'GET /api/links?offset=0&limit=100': { channels: [] }
    });
    const API = context.API;
    await API.sources.providers(); await API.sources.setOrder([4, 1]); await API.sources.account(4); await API.sources.checkAccount(4);
    await API.sources.backupChannels(4, 'fox 501');
    await API.links.summary(); await API.links.setStatus(9, 'approved');
    await API.links.addManual(1, 'k', 4, 's7');
    await API.links.approvePending('12', 4); await API.links.approvePending('12'); await API.links.relink();
    await API.links.list({ status: 'pending', backupSourceId: 4, categoryId: 'c 1', search: 'fox', unlinked: true }, 100, 100);
    await API.links.list({ search: '', status: '' });
    const keys = requests.map(r => r.key);
    assert.deepEqual(keys, [
        'GET /api/sources/providers', 'PUT /api/sources/order', 'GET /api/sources/4/account', 'POST /api/sources/4/account/check',
        'GET /api/sources/4/backup-channels?search=fox%20501&limit=50',
        'GET /api/links/summary', 'PUT /api/links/9', 'POST /api/links', 'POST /api/links/approve-pending',
        'POST /api/links/approve-pending', 'POST /api/links/relink',
        'GET /api/links?offset=100&limit=100&status=pending&backupSourceId=4&categoryId=c%201&search=fox&unlinked=1',
        'GET /api/links?offset=0&limit=100']);
    assert.deepEqual(plain(requests[1].body), { ids: [4, 1] });
    assert.deepEqual(plain(requests[6].body), { status: 'approved' });
    assert.deepEqual(plain(requests[7].body), { primarySourceId: 1, primaryKey: 'k', backupSourceId: 4, streamId: 's7' });
    assert.deepEqual(plain(requests[8].body), { categoryId: '12', backupSourceId: 4 });
    assert.deepEqual(plain(requests[9].body), { categoryId: '12' });
});

test('expiry reads "Tue 30 Mar 2027" as the account reports it, with how soon', () => {
    const { F } = harness();
    const at = new Date(2027, 2, 30, 12).getTime(); // local noon: the same date in any zone
    const now = new Date(2027, 0, 1).getTime();
    assert.deepEqual(plain(F.formatExpiry({ expiresAt: at, expirySource: 'account' }, now)), { text: 'Tue 30 Mar 2027', level: 'ok' });
    assert.match(F.formatExpiry({ expiresAt: at }, at - 3 * 86400000).text, /· 3 days left$/);
    assert.equal(F.formatExpiry({ expiresAt: at }, at - 86400000).text.endsWith('· 1 day left'), true);
    assert.deepEqual(plain(F.formatExpiry({ expiresAt: at }, at + 86400000)).level, 'expired');
    assert.match(F.formatExpiry({ expiresAt: at }, at + 86400000).text, /· expired$/);
    assert.deepEqual(plain(F.formatExpiry({ expiresAt: null, expirySource: null })), { text: 'Not reported by the provider', level: 'none' });
    assert.deepEqual(plain(F.formatExpiry(undefined)), { text: 'Not reported by the provider', level: 'none' });
});

test('connections say what is in use of the account\'s limit, or that the limit is assumed', () => {
    const { F } = harness();
    assert.equal(F.formatConnections({ maxConnections: 2, activeCons: 1 }, { limit: 2 }), '1 of 2 in use');
    assert.equal(F.formatConnections({ maxConnections: null, activeCons: 0 }, { limit: 1 }), '0 of 1 in use (limit assumed)');
    assert.equal(F.formatConnections({ maxConnections: 3 }, { limit: 3 }), 'limit 3');
    assert.equal(F.formatConnections(null, { limit: 1 }), 'limit 1 (assumed)');
    assert.equal(F.formatConnections(null, undefined), 'limit 1 (assumed)');
});

test('sync status and ages are plain words, and no address ever survives', () => {
    const { F } = harness();
    const now = 1_000_000_000_000;
    assert.equal(F.ago(now - 30_000, now), 'just now');
    assert.equal(F.ago(now - 60_000, now), '1 minute ago');
    assert.equal(F.ago(now - 3 * 3600_000, now), '3 hours ago');
    assert.equal(F.ago(now - 49 * 3600_000, now), '2 days ago');
    assert.equal(F.ago(null, now), 'never');
    assert.equal(F.formatSync(null, now).text, 'Not synced yet');
    assert.equal(F.formatSync({ status: 'syncing', last_sync: now }, now).level, 'busy');
    assert.deepEqual(plain(F.formatSync({ status: 'success', last_sync: now - 120_000 }, now)), { text: 'Synced 2 minutes ago', level: 'ok' });
    const failed = F.formatSync({ status: 'error', last_sync: now, error: 'Could not reach http://user:pw@host.invalid:8080/get.php?username=u&password=p today' }, now);
    assert.equal(failed.level, 'error');
    assert.ok(!/host\.invalid|password|user:pw/.test(failed.text), failed.text);
    assert.ok(failed.text.includes('[address]'));
    // #42 (0348): a held list says so, as a warning, and offers to accept it (not "Synced").
    const held = F.formatSync({ status: 'held', last_sync: now - 120_000, error: "Held: the provider's list had 20 of the usual 200 channels; the last good list is kept" }, now);
    assert.deepEqual(plain(held), { text: "Held: the provider's list had 20 of the usual 200 channels; the last good list is kept (2 minutes ago)", level: 'soon', held: true });
});

test('order: the primary first, backups by priority (empty last); moving a card gives the new id order', () => {
    const { F } = harness();
    const list = [
        { id: 3, role: 'backup', priority: null }, { id: 2, role: 'backup', priority: 2 },
        { id: 1, role: 'primary', priority: null }, { id: 4, role: 'backup', priority: 1 }
    ];
    assert.deepEqual(plain(F.order(list).map(p => p.id)), [1, 4, 2, 3]);
    assert.deepEqual(plain(F.moved(list, 2, -1)), [1, 2, 4, 3]);
    assert.deepEqual(plain(F.moved(list, 4, -1)), [4, 1, 2, 3], 'the first backup moves above the primary');
    assert.deepEqual(plain(F.moved(list, 1, 1)), [4, 1, 2, 3], 'and the primary can move down');
    assert.equal(F.moved(list, 1, -1), null, 'the first cannot move up');
    assert.equal(F.moved(list, 3, 1), null, 'the last cannot move down');
    assert.equal(F.moved(list, 99, 1), null);
    assert.equal(F.roleLabel({ role: 'backup' }, 2), 'Backup 2');
    assert.equal(F.roleLabel({ role: 'primary' }, 0), 'Primary');
});

test('the save body: everything for a new provider, only what changed for a saved one; an empty password is kept', () => {
    const { F } = harness();
    const typed = { name: ' Dream4K ', type: 'xtream', url: ' http://d.invalid ', username: 'u', password: 'p', epgUrl: '', idOverlayUrl: ' http://e.invalid/list.m3u ' };
    assert.deepEqual(plain(F.buildSave(null, typed).body),
        { type: 'xtream', name: 'Dream4K', url: 'http://d.invalid', username: 'u', password: 'p', idOverlayUrl: 'http://e.invalid/list.m3u' });
    assert.deepEqual(plain(F.buildSave(null, { name: 'S', type: 'm3u', url: 'http://s.invalid/a.m3u', username: 'ignored', password: 'ignored', epgUrl: 'http://s.invalid/g.xml' }).body),
        { type: 'm3u', name: 'S', url: 'http://s.invalid/a.m3u', epgUrl: 'http://s.invalid/g.xml' });
    assert.equal('idOverlayUrl' in F.buildSave(null, { name: 'S', type: 'm3u', url: 'http://s.invalid/a.m3u', idOverlayUrl: 'http://e.invalid/x.m3u' }).body, false, '0184: an M3U is its own id list');
    assert.equal(F.buildSave(null, { ...typed, name: ' ' }).error, 'Give the provider a name.');
    assert.equal(F.buildSave(null, { ...typed, url: '' }).error, 'Enter the server address.');
    assert.equal(F.buildSave(null, { ...typed, type: 'm3u', url: '' }).error, 'Enter the M3U address.');
    assert.equal(F.buildSave(null, { ...typed, password: '' }).error, 'Enter the username and password.');

    const saved = { id: 4, type: 'xtream', name: 'Dream4K', url: 'http://d.invalid', username: 'u', hasPassword: true, epgUrl: null, idOverlayUrl: 'http://e.invalid/list.m3u' };
    const same = { name: 'Dream4K', type: 'xtream', url: 'http://d.invalid', username: 'u', password: '', epgUrl: '', idOverlayUrl: 'http://e.invalid/list.m3u' };
    assert.deepEqual(plain(F.buildSave(saved, same).body), {}, 'nothing changed');
    assert.deepEqual(plain(F.buildSave(saved, { ...same, password: 'new' }).body), { password: 'new' });
    assert.deepEqual(plain(F.buildSave(saved, { ...same, epgUrl: 'http://g.invalid/x.xml', idOverlayUrl: '' }).body),
        { epgUrl: 'http://g.invalid/x.xml', idOverlayUrl: '' }, 'an emptied address is removed');
    assert.deepEqual(plain(F.buildSave(saved, { ...same, name: 'D4K', type: 'm3u' }).body), { name: 'D4K' }, 'the type of a saved provider does not change');
});

test('Providers cards are all the same: facts, the same buttons, no address or login until Edit; names escaped', () => {
    const { context } = harness();
    const panel = new context.ProvidersSettings();
    const backup = { id: 4, type: 'm3u', hasLogin: false, name: 'Trex <b>', enabled: true, role: 'backup', priority: 1, hasEpg: true, hasIdOverlay: true,
        url: 'http://host.invalid', password: 'hunter2', backupChannels: 55123 };
    panel.setCoverage({ linkable: 2100, providers: [{ backupSourceId: 4, role: 'backup', linked: 1840 }, { backupSourceId: 1, role: 'sibling', linked: 5 }] });
    panel.providers = [backup, { id: 1, type: 'm3u', hasLogin: true, name: 'Strong8K', enabled: true, role: 'primary', priority: null, hasEpg: true, hasIdOverlay: false }];
    panel.accounts = new Map([[4, { account: { status: 'Active', checkedAt: Date.now() - 60000, activeCons: 0, maxConnections: 2, ok: false,
        error: 'The provider did not answer (http://host.invalid/player_api.php?username=u&password=p)' },
        effective: { expiresAt: new Date(2027, 2, 30, 12).getTime(), expirySource: 'account', limit: 2, expired: false } }]]);
    panel.setSyncRows([{ source_id: 4, type: 'all', status: 'success', last_sync: Date.now() - 5000 },
        { source_id: 1, type: 'epg', status: 'error', last_sync: Date.now() - 5000, error: 'HTTP 502' },
        { source_id: 1, type: 'live', status: 'success', last_sync: 1 }]);
    panel.render();
    const out = context.document.getElementById('providers-list').innerHTML;
    assert.ok(!out.includes('hunter2') && !out.includes('host.invalid'), 'no address, login or password');
    assert.ok(!out.includes('data-field='), 'no form until Edit');
    assert.ok(out.includes('Trex &lt;b&gt;') && !out.includes('Trex <b>'));
    assert.ok(out.indexOf('Strong8K') < out.indexOf('Trex'), 'the primary is the first card');
    assert.ok(out.includes('Backup 1') && out.includes('Primary'));
    assert.ok(out.includes('Tue 30 Mar 2027'));
    assert.ok(out.includes('0 of 2 in use'));
    assert.ok(out.includes('55,123') && out.includes('data-provider-action="links" data-id="4"'), 'backup channel count and the way to its links');
    assert.match(out, /<span class="pig-amount">1,840<\/span> of <span class="pig-amount">2,100<\/span> primary channels/, '0184: how much of the primary this backup covers');
    assert.ok(out.includes('Found in the M3U') && out.includes('Not found in the M3U'), '0184: whether a login could be read from an M3U');
    assert.ok(out.includes('The last good values are kept'));
    assert.ok(out.includes('Failed just now: HTTP 502'), 'the primary shows its guide sync');
    assert.ok(out.includes('Saved; used when this provider is first'), 'a backup keeps its guide address');
    for (const action of ['up', 'down', 'check', 'sync', 'edit']) {
        assert.equal((out.match(new RegExp(`data-provider-action="${action}"`, 'g')) || []).length, 2, `${action} on every card`);
    }
    assert.match(out, /data-provider-action="up" data-id="1"[^>]*disabled/, 'the first cannot go up');
    assert.match(out, /data-provider-action="down" data-id="4"[^>]*disabled/, 'the last cannot go down');
    assert.ok(out.includes('>Add a backup provider<'));
    assert.ok(!out.includes('Purchased') && !out.includes('Connection limit') && !out.includes('Term (months)'), '0182: nothing typed by hand that the account reports');
});

test('0182: with no provider there is one empty card; the form is the same for new and saved, and never shows a password', () => {
    const { context } = harness();
    const panel = new context.ProvidersSettings();
    panel.render();
    const empty = context.document.getElementById('providers-list').innerHTML;
    assert.ok(empty.includes('New provider') && empty.includes('Primary') && empty.includes('data-provider-action="save" data-id="new"'));
    assert.ok(!empty.includes('provider-add'), 'the card is already open');
    const fields = (text) => (text.match(/data-field="[a-zA-Z]+"/g) || []).join();
    const saved = panel.formHtml(3, { id: 3, type: 'xtream', enabled: true, name: '<img onerror=bad()>', url: 'https://example.invalid/?x=" autofocus onfocus="bad()',
        username: '" onfocus="bad()', password: 'must-not-render', hasPassword: true, epgUrl: 'http://g.invalid/x.xml?a=1&b=2', idOverlayUrl: null });
    assert.equal(fields(saved), fields(panel.formHtml('new', null)), 'identical cards');
    assert.equal(fields(saved), 'data-field="name",data-field="type",data-field="url",data-field="username",data-field="password",data-field="epgUrl",data-field="idOverlayUrl"');
    assert.ok(!saved.includes('<img') && saved.includes('&lt;img') && saved.includes('&quot;'));
    assert.ok(!saved.includes('must-not-render'));
    assert.ok(saved.includes('Leave empty to keep the saved password'));
    assert.ok(saved.includes('value="http://g.invalid/x.xml?a=1&amp;b=2"'), 'the guide address is shown to the admin editing it');
    assert.match(saved, /data-field="type" disabled/);
    for (const action of ['test', 'toggle', 'delete', 'cancel']) assert.ok(saved.includes(`data-provider-action="${action}"`), action);
    // An old standalone EPG source is listed until it is deleted.
    panel.guides = [{ id: 9, type: 'epg', name: 'Old <guide>', enabled: true }];
    panel.providers = [{ id: 1, type: 'm3u', name: 'Strong8K', enabled: true, role: 'primary' }];
    panel.render();
    const out = context.document.getElementById('providers-list').innerHTML;
    assert.ok(out.includes('Other guides') && out.includes('Old &lt;guide&gt;') && out.includes('data-provider-action="delete-guide" data-id="9"'));
});

test('0181: a provider that is the same account as another shows a red warning naming it; one that is not shows none', () => {
    const { context } = harness();
    const panel = new context.ProvidersSettings();
    const base = { type: 'xtream', enabled: true, priority: null, hasEpg: false, hasIdOverlay: false };
    panel.providers = [{ ...base, id: 1, name: 'Dream4K', role: 'primary', sharesAccountWith: [2] },
        { ...base, id: 2, name: 'Trex <i>', role: 'backup', priority: 1, sharesAccountWith: [1] },
        { ...base, id: 3, name: 'Strong8K', role: 'backup', priority: 2, sharesAccountWith: [] }];
    panel.accounts = new Map(); panel.syncRows = new Map();
    panel.render();
    const out = context.document.getElementById('providers-list').innerHTML;
    assert.equal((out.match(/count as one connection/g) || []).length, 2, 'both twins are warned, the third is not');
    assert.ok(out.includes("Same server and login as Dream4K: these count as one connection. Check this provider's settings."));
    assert.ok(out.includes('Same server and login as Trex &lt;i&gt;: these'), 'the name is escaped');
    assert.match(out, /class="provider-warning provider-error"/, 'in the error colour');
    assert.ok(Number((html.match(/ProvidersSettings\.js\?v=(\d+)/) || [])[1]) >= 5, 'the script version was bumped (to 5 or later)');
});

const formCard = (values) => ({ querySelector: (sel) => { const m = /data-field="(\w+)"/.exec(sel); return m && m[1] in values ? { value: values[m[1]] } : null; } });

test('Providers: a refused save shows the server\'s sentence on that card', async () => {
    const { context, elements } = harness({
        'PUT /api/sources/1': { __status: 400, error: 'epgUrl must be an http or https address (up to 2000 characters), or empty' }
    });
    const panel = new context.ProvidersSettings();
    panel.providers = [{ id: 1, role: 'primary', type: 'm3u', name: 'S' }];
    panel.open.set(1, { id: 1, type: 'm3u', name: 'S', url: 'http://s.invalid/a.m3u', epgUrl: null, idOverlayUrl: null });
    const button = { closest: () => formCard({ name: 'S', url: 'http://s.invalid/a.m3u', epgUrl: 'guide', idOverlayUrl: '' }), disabled: false };
    await panel.save(panel.providers[0], button);
    assert.equal(elements['provider-status-1'].textContent, 'The provider was not saved. epgUrl must be an http or https address (up to 2000 characters), or empty.', 'what could not be done, then the server\'s sentence');
    assert.equal(button.disabled, false, 'can be tried again');
    assert.equal(panel.open.has(1), true, 'the form stays open');
});

test('Providers: adding posts the form once and never names a role (the server places it)', async () => {
    const { context, requests } = harness({
        'POST /api/sources/test': { success: true }, 'POST /api/sources': { id: 7 }, 'GET /api/sources/providers': [], 'GET /api/sources/status': [], 'GET /api/sources': []
    });
    const panel = new context.ProvidersSettings();
    panel.open.set('new', null);
    const button = { closest: () => formCard({ name: 'Dream4K', type: 'xtream', url: 'http://d.invalid', username: 'u', password: 'p', epgUrl: '', idOverlayUrl: '' }), disabled: false };
    await panel.act('save', 'new', button);
    const posts = requests.filter(r => r.key === 'POST /api/sources');
    assert.equal(posts.length, 1);
    assert.deepEqual(plain(posts[0].body), { type: 'xtream', name: 'Dream4K', url: 'http://d.invalid', username: 'u', password: 'p' });
    assert.equal(panel.open.has('new'), false);
});

test('Providers: moving a backup sends the whole order once; moving a card to the top asks first', async () => {
    const asked = [];
    const { context, requests } = harness({
        'PUT /api/sources/order': () => ({ success: true, primaryChanged: false }),
        'GET /api/sources/providers': [], 'GET /api/sources/status': [], 'GET /api/sources': []
    });
    context.confirm = (m) => { asked.push(m); return false; };
    const panel = new context.ProvidersSettings();
    const list = () => [{ id: 1, role: 'primary', name: 'Strong8K' }, { id: 4, role: 'backup', priority: 1, name: 'Dream4K' }, { id: 2, role: 'backup', priority: 2, name: 'Trex' }];
    panel.providers = list();
    await panel.move(panel.providers[2], -1);
    assert.deepEqual(requests.filter(r => r.key.startsWith('PUT')).map(r => [r.key, plain(r.body)]), [['PUT /api/sources/order', { ids: [1, 2, 4] }]]);
    assert.equal(asked.length, 0, 'reordering backups needs no confirmation');

    requests.length = 0;
    panel.providers = list();
    await panel.move(panel.providers[1], -1);
    assert.equal(asked.length, 1);
    assert.match(asked[0], /Make Dream4K the primary provider\?[\s\S]*Strong8K becomes a backup/);
    assert.equal(requests.filter(r => r.key.startsWith('PUT')).length, 0, 'declined: nothing is sent');

    context.confirm = () => true;
    await panel.move(panel.providers[0], 1);
    assert.deepEqual(plain(requests.find(r => r.key === 'PUT /api/sources/order').body), { ids: [4, 1, 2] }, 'moving the primary down is the same change');
});

// #15 (0375): the question before a backup becomes the primary says what carries over (the server's dry run). On 0374
// it only warned that favourites, numbers and recordings belong to the current primary.
test('Providers: making a backup the primary first shows what of the lineup carries over', async () => {
    const asked = [];
    const report = { visibility: 'carried', shown: { total: 1140, carried: 543 },
        missing: { count: 597, withPendingMatch: 290, names: ['beIN Sports 1', 'Kayo 1'] },
        numbers: { total: 1140, carried: 543 }, favourites: { total: 7, carried: 6 }, guideMatches: { total: 0, carried: 0 },
        seriesRules: { total: 2, carried: 1 }, schedules: { total: 0, carried: 0 }, listingUnknown: false };
    const { context, requests } = harness({
        'GET /api/sources/4/promotion-preview': report,
        'PUT /api/sources/order': () => ({ success: true, primaryChanged: true }),
        'GET /api/sources/providers': [], 'GET /api/sources/status': [], 'GET /api/sources': []
    });
    context.confirm = (m) => { asked.push(m); return false; };
    const panel = new context.ProvidersSettings();
    panel.providers = [{ id: 1, role: 'primary', name: 'Strong8K' }, { id: 4, role: 'backup', priority: 1, name: 'Dream4K' }];
    await panel.move(panel.providers[1], -1);
    assert.ok(requests.some(r => r.key === 'GET /api/sources/4/promotion-preview'), 'the dry run is asked for');
    const text = asked[0];
    assert.match(text, /Of Strong8K's 1,140 shown channels, 543 have a match on Dream4K and stay shown/);
    assert.match(text, /597 have no usable match \(290 have one waiting for approval under Backup links\), for example: beIN Sports 1, Kayo 1/);
    assert.match(text, /Carried over: 543 of 1,140 channel numbers, 6 of 7 favourites, 1 of 2 series rules\./);
    assert.match(text, /Strong8K's own choices are kept for if you move it back/);
    assert.equal(requests.filter(r => r.key.startsWith('PUT')).length, 0, 'declined: nothing is sent');

    assert.match(context.ProvidersSettings.promotionText('Dream4K', 'Strong8K', { ...report, visibility: 'own' }), /Dream4K shows the channels you chose when it was the primary before/);
    assert.match(context.ProvidersSettings.promotionText('Dream4K', 'Strong8K', { ...report, visibility: 'own', seriesRules: { total: 1, carried: 1 } }), /A series rule on a channel you hid there waits until you show it/);
    assert.match(context.ProvidersSettings.promotionText('Dream4K', 'Strong8K', null), /belong to the current primary's channels/, 'no report: the general wording');
    assert.match(context.ProvidersSettings.promotionText('Dream4K', 'Strong8K', { ...report, shown: { total: 5, carried: 0 } }), /No channel on Dream4K is matched yet, so all of its channels are shown/);
    assert.match(context.ProvidersSettings.promotionText('Dream4K', 'Strong8K', { ...report, waiting: { favourites: 1, seriesRules: 2, schedules: 0 } }), /to move to Strong8K, and not matched on Dream4K: 1 favourite, 2 series rules\. They stay where they are/);
});

// A provider is deleted after the admin has been told what is on it and nowhere else (#15), and nothing more is lost than that.
const none = { count: 0, names: [] };
const onlyOn = (more = {}) => ({ role: 'backup', next: null, recording: [], favourites: none, seriesRules: none, bookings: none, channels: none, unsure: false, takingOver: null, guide: false, clear: true, token: 'tok1', ...more });
function deleting(replies, answers = []) {
    const asked = [], h = harness({ 'GET /api/sources/providers': [], ...replies });
    h.context.confirm = (m) => { asked.push(m); return answers.shift() ?? false; };
    const panel = new h.context.ProvidersSettings();
    panel.providers = [{ id: 1, role: 'primary', name: 'Strong8K' }, { id: 4, role: 'backup', priority: 1, name: 'Dream4K' }];
    const status = [];
    panel.cardStatus = (id, text) => status.push(text);
    return { panel, asked, status, sent: () => h.requests.map(r => r.key).filter(k => k.startsWith('DELETE')), text: h.context.ProvidersSettings.removalText };
}

test('Providers: deleting a backup with nothing of its own says so, and one press deletes it', async () => {
    const t = deleting({ 'GET /api/sources/4/delete-preview': onlyOn(), 'DELETE /api/sources/4': { success: true } }, [true]);
    await t.panel.remove(t.panel.providers[1], {});
    assert.equal(t.asked[0], "Delete Dream4K? This can't be undone.\n\nNothing is on Dream4K alone. What you have on Strong8K stays as it is.\n\nStrong8K's channels lose Dream4K as a backup, and Dream4K's own channel numbers, guide matches and hidden channels are forgotten.");
    assert.deepEqual(t.sent(), ['DELETE /api/sources/4']);
});

test('Providers: what only the backup has is named; declined, nothing is sent; what came since is asked about', async () => {
    const report = onlyOn({ clear: false, favourites: { count: 1, names: ['Darts'] }, bookings: { count: 7, names: ['A', 'B', 'C', 'D', 'E', 'F'] }, channels: { count: 2, names: ['Golf', 'Tennis'] }, guide: true });
    const reports = [report, report, { ...report, token: 'tok2', seriesRules: { count: 1, names: ['A series'] } }];
    const t = deleting({ 'GET /api/sources/4/delete-preview': () => reports.shift(), 'DELETE /api/sources/4?losing=tok2': { success: true },
        'DELETE /api/sources/4?losing=tok1': { __status: 409, error: 'Something is still on it', code: 'still_on_it' } }, [false, true, true]);
    const button = {};
    await t.panel.remove(t.panel.providers[1], button);
    assert.equal(button.disabled, false);
    assert.deepEqual(t.sent(), []);
    assert.match(t.asked[0], /Only on Dream4K, and deleted with it:\n• 1 favourite: Darts\n• 7 scheduled recordings: A, B, C, D, E and 1 more\n• 2 channels Strong8K has not listed yet, with their numbers: Golf and Tennis\n/);
    assert.match(t.asked[0], /The guide will be empty until there is\.\n\nTo keep the scheduled recordings, cancel/);
    assert.doesNotMatch(t.asked[0], /Nothing is on/);
    await t.panel.remove(t.panel.providers[1], button);
    assert.equal(t.asked.length, 3);
    assert.match(t.asked[2], /1 series rule: A series/);
    assert.deepEqual(t.sent(), ['DELETE /api/sources/4?losing=tok1', 'DELETE /api/sources/4?losing=tok2']);
});

test('Providers: one that records, or whose things could not be checked, is not deleted and nothing is asked', async () => {
    const t = deleting({ 'GET /api/sources/4/delete-preview': onlyOn({ recording: ['The final'], clear: false }) }, [true, true]);
    await t.panel.remove(t.panel.providers[1], {});
    assert.deepEqual(t.status, ['Dream4K is recording The final. Stop the recording, or wait until it ends, then delete it.']);
    await t.panel.remove(t.panel.providers[0], {});
    assert.match(t.status[1], /Strong8K was not deleted: what is on it could not be checked/);
    assert.deepEqual([t.asked, t.sent()], [[], []]);
});

test('Providers: deleting the primary says to put another provider first to keep what is on its channels', async () => {
    const t = deleting({ 'GET /api/sources/1/delete-preview': onlyOn({ role: 'primary', next: { id: 4, name: 'Dream4K' }, clear: false, favourites: { count: 9, names: ['News'] } }) });
    await t.panel.remove(t.panel.providers[0], {});
    assert.match(t.asked[0], /nothing moves to it\.\n\nDeleted with it:\n• 9 favourites: News\n\nTo keep what has a match on Dream4K, cancel, move Dream4K to the top, and delete Strong8K once Dream4K is the primary\.$/);
    assert.deepEqual(t.sent(), []);
    assert.match(t.text({ name: 'Strong8K' }, 'Strong8K', onlyOn({ role: 'primary' })), /It is your only provider/);
    assert.match(t.text({ id: 1, name: 'Strong8K' }, 'Strong8K', onlyOn({ role: 'primary', next: { id: 4, name: 'Dream4K' }, takingOver: 4, clear: false })), /cancel, and wait: it is taking over/);
    assert.match(t.text({ id: 4, name: 'Dream4K' }, 'Strong8K', onlyOn({ takingOver: 4, clear: false })), /Dream4K is taking over as the primary\. Deleted, it does not/);
    assert.match(t.text({ id: 4, name: 'Dream4K' }, 'Strong8K', onlyOn({ unsure: true, clear: false, favourites: { count: 30, names: Array.from({ length: 20 }, (_, i) => `C${i}`) } })), /C4 and others[^]*may be on Strong8K too/);
});

test('Providers: the one taking over is the first card, and says who is the primary until then', async () => {
    const { context } = harness();
    const panel = new context.ProvidersSettings(), F = context.ProviderFormat;
    panel.providers = [{ id: 1, role: 'primary', name: 'Strong8K', enabled: true }, { id: 4, role: 'backup', priority: 1, name: 'Dream4K', enabled: true, takingOver: 'waiting' }];
    assert.deepEqual(plain(F.order(panel.providers).map(p => p.id)), [4, 1]);
    assert.match(panel.cardHtml(panel.providers[1], 0, 2), /Taking over[\s\S]*Becomes the primary once its channels are in\. Until then Strong8K stays the primary/);
    assert.match(panel.cardHtml(panel.providers[0], 1, 2), />Primary</);
    panel.providers[1].takingOver = 'failed';
    assert.deepEqual(plain(F.order(panel.providers).map(p => p.id)), [1, 4]);
    assert.match(panel.cardHtml(panel.providers[1], 1, 2), /Backup 1[\s\S]*did not become the primary: for 30 days/);
});

test('link helpers: status badges, decision buttons, paging, filters', () => {
    const { L } = harness();
    assert.deepEqual(plain(['auto', 'approved', 'manual', 'pending', 'rejected', 'broken', 'x'].map(L.badgeClass)), ['ok', 'ok', 'ok', 'warn', 'bad', 'bad', 'none']);
    assert.equal(L.statusLabel('pending'), 'Needs review');
    assert.equal(L.methodLabel('exact'), 'same guide id');
    const buttons = (status) => plain(L.actions({ status }).map(a => `${a.label}:${a.status}`));
    assert.deepEqual(buttons('pending'), ['Approve:approved', 'Reject:rejected']);
    assert.deepEqual(buttons('auto'), ['Approve:approved', 'Reject:rejected']);
    assert.deepEqual(buttons('approved'), ['Undo:pending', 'Reject:rejected']);
    assert.deepEqual(buttons('manual'), ['Undo:pending', 'Reject:rejected']);
    assert.deepEqual(buttons('rejected'), ['Undo:pending']);
    assert.deepEqual(buttons('broken'), ['Reject:rejected'], 'a broken link cannot be turned back into a candidate');
    assert.deepEqual(plain(L.actions(null)), []);
    assert.deepEqual(plain(L.pageInfo(987, 100)), { first: 101, last: 200, page: 2, pages: 10, hasPrev: true, hasNext: true });
    assert.deepEqual(plain(L.pageInfo(987, 900)), { first: 901, last: 987, page: 10, pages: 10, hasPrev: true, hasNext: false });
    assert.deepEqual(plain(L.pageInfo(0, 0)), { first: 0, last: 0, page: 1, pages: 1, hasPrev: false, hasNext: false });
    assert.deepEqual(plain(L.apiFilters({ search: ' fox ', categoryId: '', status: 'pending', unlinked: false, backupSourceId: '4' })),
        { search: 'fox', status: 'pending', backupSourceId: '4' });
    assert.deepEqual(plain(L.apiFilters({ search: '  ', unlinked: true })), { unlinked: true });
});

test('link columns: backups by priority, then the primary\'s own backup feeds only when it has some', () => {
    const { L } = harness();
    const counts = (n) => ({ auto: n, pending: 0, approved: 0, manual: 0, rejected: 0, broken: 0 });
    const summary = { providers: [
        { backupSourceId: 3, name: 'Dream4K', role: 'backup', priority: 2, counts: counts(1) },
        { backupSourceId: 2, name: 'Trex', role: 'backup', priority: 1, counts: counts(1) },
        { backupSourceId: 1, name: 'Strong8K', role: 'sibling', counts: counts(4) }
    ] };
    assert.deepEqual(plain(L.columns(summary).map(c => c.name)), ['Trex', 'Dream4K', 'Strong8K']);
    summary.providers[2].counts = counts(0);
    assert.deepEqual(plain(L.columns(summary).map(c => c.name)), ['Trex', 'Dream4K']);
    assert.deepEqual(plain(L.columns(null)), []);
    const channel = { links: [
        { id: 1, backupSourceId: 2, rank: 2, status: 'pending' }, { id: 2, backupSourceId: 2, rank: 1, status: 'auto' },
        { id: 3, backupSourceId: 2, rank: 4, status: 'rejected' }, { id: 4, backupSourceId: 3, rank: 1, status: 'broken' }
    ] };
    const at2 = L.linksAt(channel, 2);
    assert.equal(at2.top.id, 2);
    assert.deepEqual(plain(at2.more.map(l => l.id)), [1, 3]);
    const at3 = L.linksAt(channel, 3);
    assert.equal(at3.top, null, 'a broken rank 1 is not shown as the link');
    assert.deepEqual(plain(at3.more.map(l => l.id)), [4]);
});

function linksPanel(replies) {
    const h = harness(replies);
    const panel = new h.context.BackupLinksSettings();
    panel.summary = { channels: 2, linkable: 2, providers: [
        { backupSourceId: 2, name: 'Trex', role: 'backup', priority: 1, enabled: true, counts: { auto: 1, pending: 1, approved: 0, manual: 0, rejected: 0, broken: 0 }, linked: 1, unlinked: 1 }] };
    panel.categories = [{ sourceId: 1, id: 'c1', name: 'Sport <AU>' }];
    return { ...h, panel };
}
const chan = (extra = {}) => ({ sourceId: 1, key: 'k1', id: 'pos_1', name: 'Fox <Cricket> 501', number: 501, categoryName: 'Sport <AU>', tvgId: 'fox501.au', event: false,
    links: [{ id: 10, backupSourceId: 2, provider: 'Trex', streamId: 's1', name: 'AU| FOX 501 HD', category: 'AU| SPORT', method: 'number', status: 'pending', rank: 1 },
        { id: 11, backupSourceId: 2, provider: 'Trex', streamId: 's2', name: 'AU| FOX 501 SD', method: 'name', status: 'pending', rank: 2 }], ...extra });

test('Backup links table: the rank-1 link with its method, status and buttons; the others under "more"; escaped; no stream address', () => {
    const { panel, context } = linksPanel();
    panel.channels = [chan(), chan({ key: 'k2', name: 'ESPN 06 :', event: true, links: [] })];
    panel.total = 2;
    panel.renderTable();
    const out = context.document.getElementById('links-list').innerHTML;
    assert.ok(out.includes('501 Fox &lt;Cricket&gt; 501') && !out.includes('<Cricket>'));
    assert.ok(out.includes('AU| FOX 501 HD') && out.includes('Needs review') && out.includes('channel number'));
    assert.ok(out.includes('data-links-action="decide" data-id="10" data-status="approved"'));
    assert.ok(out.includes('data-id="10" data-status="rejected"'));
    assert.ok(out.includes('<summary>1 more</summary>') && out.includes('AU| FOX 501 SD'));
    assert.ok(out.includes('Event slot'), 'an event channel says why it has no link');
    assert.equal((out.match(/data-links-action="pick"/g) || []).length, 2);
    assert.ok(!/https?:\/\//.test(out));
    assert.equal(context.document.getElementById('links-head').innerHTML.includes('Trex'), true);
    assert.ok(context.document.getElementById('links-pager').innerHTML.includes('1-2 of 2 channels (page 1 of 1)'));
});

test('Backup links: a renamed copy asks to be approved again, with its old and new name (#581)', () => {
    const { panel, L, context } = linksPanel();
    const link = (extra) => ({ ...chan().links[0], name: 'FOX505', status: 'approved', changedFrom: { name: 'FS <505>', tvgId: 'fs.au' }, tvgId: 'fs.au', ...extra });
    for (const status of ['auto', 'approved', 'manual']) assert.equal(L.actions(link({ status }))[0].action, 'approve');
    assert.deepEqual(plain(L.actions(link({ changedFrom: null })).map(a => a.action)), ['undo', 'reject']);
    assert.equal(L.changeText(link({ name: 'FS <505>', tvgId: null })), 'Guide id was fs.au, now empty');
    assert.equal(L.changeText(link({ changedFrom: null })), '');
    assert.deepEqual(plain(L.countsRow({ counts: { auto: 5, pending: 1 }, changed: 2 })), [5, 3, 0, 0, 0, 0]);
    panel.channels = [chan({ links: [link()] })];
    panel.total = 1;
    panel.renderTable();
    const out = context.document.getElementById('links-list').innerHTML;
    assert.ok(/Was .{1,6}FS &lt;505&gt;.{1,6}, now .{1,6}FOX505/.test(out), out);
    assert.ok(out.includes('Needs review') && out.includes('data-status="approved"'));
});

test('Backup links: approving reloads the page and counts; a refused decision shows the server\'s sentence', async () => {
    let listed = 0;
    const { panel, elements, requests } = linksPanel({
        'PUT /api/links/10': () => ({ id: 10, status: 'approved' }),
        'PUT /api/links/11': { __status: 404, error: 'No such link' },
        'GET /api/links/summary': { channels: 2, linkable: 2, providers: [] },
        'GET /api/links?offset=0&limit=100': () => { listed++; return { total: 1, offset: 0, limit: 100, channels: [chan()] }; }
    });
    await panel.decide(10, 'approved', null);
    assert.deepEqual(requests.map(r => r.key), ['PUT /api/links/10', 'GET /api/links/summary', 'GET /api/links?offset=0&limit=100']);
    assert.equal(listed, 1);
    await panel.decide(11, 'approved', null);
    assert.equal(elements['links-status-text'].textContent, 'The decision was not saved. No such link.');
});

test('Backup links: "approve all pending" needs a category, names the backup, and waits 10 s for Undo instead of asking (C12)', async () => {
    const asked = [];
    const { panel, context, requests } = linksPanel({
        'POST /api/links/approve-pending': { approved: 3 },
        'GET /api/links/summary': { channels: 2, linkable: 2, providers: [] },
        'GET /api/links?offset=0&limit=100': { total: 0, offset: 0, limit: 100, channels: [] }
    });
    context.confirm = (m) => { asked.push(m); return true; };
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
    panel.renderBulk();
    assert.equal(context.document.getElementById('links-bulk').innerHTML, '', 'nothing until a category is chosen');
    panel.filters.categoryId = 'c1';
    panel.renderBulk();
    const bulk = context.document.getElementById('links-bulk').innerHTML;
    assert.ok(bulk.includes('Approve all pending in Sport &lt;AU&gt;') && bulk.includes('data-backup="2"'));
    await panel.approveCategory(2, null);
    assert.deepEqual(asked, [], 'no question');
    assert.equal(requests.length, 0, 'nothing is sent while the notice is open');
    const [message, options] = context.toasts.at(-1);
    assert.match(message, /Sport <AU>.*Trex/);
    assert.equal(options.action.label, 'Undo');
    options.onEnd('timeout');
    await settle();
    assert.deepEqual(plain(requests[0].body), { categoryId: 'c1', backupSourceId: 2 });
    assert.equal(context.document.getElementById('links-status-text').textContent, 'Approved 3 links');
    // Undo: the call is never made
    requests.length = 0;
    await panel.approveCategory(2, null);
    const again = context.toasts.at(-1)[1];
    again.action.run(); again.onEnd('action');
    await settle();
    assert.equal(requests.length, 0, 'Undo cancels it before anything is sent');
});

test('Backup links: the manual pick searches that backup and posts the chosen stream', async () => {
    const { panel, context, requests, elements } = linksPanel({
        'GET /api/sources/2/backup-channels?search=fox&limit=50': [{ stream_id: '77', name: 'AU| FOX <501>', category_name: 'AU| SPORT', tvg_id: 'fox501.au', overlay_tvg_id: null }],
        'POST /api/links': { id: 30, status: 'manual' },
        'GET /api/links/summary': { channels: 2, linkable: 2, providers: [] },
        'GET /api/links?offset=0&limit=100': { total: 0, offset: 0, limit: 100, channels: [] }
    });
    panel.pick = { channel: chan(), provider: panel.summary.providers[0], token: 0 };
    await panel.searchPick('fox');
    const rows = elements['links-pick-results'].innerHTML;
    assert.ok(rows.includes('AU| FOX &lt;501&gt;') && rows.includes('data-stream="77"') && rows.includes('fox501.au'));
    await panel.choose('77');
    const post = requests.find(r => r.key === 'POST /api/links');
    assert.deepEqual(plain(post.body), { primarySourceId: 1, primaryKey: 'k1', backupSourceId: 2, streamId: '77' });
    assert.equal(panel.pick, null);
    void context;
});

test('Backup links: a page emptied by decisions steps back to the last real page', async () => {
    const asked = [];
    const { panel } = linksPanel({
        'GET /api/links?offset=200&limit=100': () => { asked.push(200); return { total: 150, offset: 200, limit: 100, channels: [] }; },
        'GET /api/links?offset=100&limit=100': () => { asked.push(100); return { total: 150, offset: 100, limit: 100, channels: [chan()] }; }
    });
    await panel.reload(200);
    assert.deepEqual(plain(asked), [200, 100]);
    assert.equal(panel.offset, 100);
});

test('0182: the old add/edit source forms are gone from SourceManager (it is the Manage Content browser only)', () => {
    const source = js('components/SourceManager.js');
    for (const gone of ['getSourceForm', 'showAddModal', 'saveNewSource', 'source-role', 'add-xtream']) assert.ok(!source.includes(gone), gone);
    assert.match(source, /initContentBrowser\(\)/);
});

// #330: a new provider's details are tested before anything is saved; it is added (and synced) only after a pass,
// or after "Save anyway", which appears only once a test has failed.
function addHarness(testReply) {
    const h = harness({ 'POST /api/sources/test': testReply, 'POST /api/sources': { id: 7 },
        'GET /api/sources/providers': [], 'GET /api/sources/status': [], 'GET /api/sources': [] });
    const hidden = { value: true };
    h.elements['provider-save-anyway'] = { classList: { toggle: (c, on) => { if (c === 'hidden') hidden.value = on; } } };
    const panel = new h.context.ProvidersSettings();
    panel.open.set('new', null);
    const values = { name: 'Dream4K', type: 'xtream', url: 'http://d.invalid', username: 'u', password: 'p', epgUrl: 'http://g.invalid/x.xml', idOverlayUrl: '' };
    const button = () => ({ closest: () => formCard(values), disabled: false });
    const keys = () => h.requests.map(r => r.key).filter(k => k.startsWith('POST'));
    return { ...h, panel, button, keys, hidden };
}

test('#330: Add provider tests the details first and saves only after a pass', async () => {
    const { panel, button, keys, requests, hidden } = addHarness({ success: true, status: 'Active' });
    await panel.act('save', 'new', button());
    assert.deepEqual(keys(), ['POST /api/sources/test', 'POST /api/sources'], 'tested, then saved');
    assert.deepEqual(plain(requests[0].body), { type: 'xtream', url: 'http://d.invalid', username: 'u', password: 'p' }, 'only the connection details');
    assert.equal(hidden.value, true, 'no Save anyway after a pass');
    assert.equal(panel.open.has('new'), false);
});

test('#330: a failed test saves nothing, says why and offers Save anyway, which saves without testing again', async () => {
    const { panel, button, keys, elements, hidden } = addHarness({ success: false, error: 'The provider rejected the login' });
    const add = button();
    await panel.act('save', 'new', add);
    assert.deepEqual(keys(), ['POST /api/sources/test'], 'nothing saved, no sync');
    assert.equal(elements['provider-status-new'].textContent, 'Connection failed: The provider rejected the login. Check the details, or save anyway.');
    assert.equal(add.disabled, false, 'can be tested again');
    assert.equal(hidden.value, false, 'Save anyway is shown');
    assert.equal(panel.open.has('new'), true, 'the form stays open');

    await panel.act('save-anyway', 'new', button());
    assert.deepEqual(keys(), ['POST /api/sources/test', 'POST /api/sources'], 'saved on the admin\'s word, not tested again');
    assert.equal(panel.open.has('new'), false);
});

test('#330: a test that cannot be run is a failure too: nothing is saved', async () => {
    const { panel, button, keys, hidden } = addHarness({ __status: 500, error: 'Internal error' });
    await panel.act('save', 'new', button());
    assert.deepEqual(keys(), ['POST /api/sources/test']);
    assert.equal(hidden.value, false);
});

test('#330: Save anyway is on the new provider\'s form only, hidden until a test fails; the API client posts to /api/sources/test', async () => {
    const { context, requests } = harness({ 'POST /api/sources/test': { success: true } });
    const panel = new context.ProvidersSettings();
    assert.match(panel.formHtml('new', null), /class="btn btn-secondary btn-sm hidden" data-provider-action="save-anyway"[^>]*>Save anyway</);
    assert.doesNotMatch(panel.formHtml(1, { id: 1, type: 'xtream', name: 'S', url: 'http://s.invalid', enabled: true }), /save-anyway/);
    await context.API.sources.testDetails({ type: 'm3u', url: 'http://s.invalid/a.m3u' });
    assert.deepEqual(requests.map(r => [r.key, plain(r.body)]), [['POST /api/sources/test', { type: 'm3u', url: 'http://s.invalid/a.m3u' }]]);
    assert.ok(Number((html.match(/ProvidersSettings\.js\?v=(\d+)/) || [])[1]) >= 7, 'the script version was bumped');
});

// Mark, 22 Dec: disabling the main provider hides its channels everywhere, so the page says so, and what still records, first.
test('Providers: disabling the main provider asks first, with the recordings still to come; a backup does not', async () => {
    const asked = [];
    const { context, requests } = harness({
        'GET /api/sources/1/disable-preview': { bookings: 3 },
        'POST /api/sources/1/toggle': { success: true }, 'POST /api/sources/4/toggle': { success: true },
        'GET /api/sources/providers': [], 'GET /api/sources/status': [], 'GET /api/sources': []
    });
    context.confirm = (m) => { asked.push(m); return false; };
    const panel = new context.ProvidersSettings();
    const button = { disabled: false };
    const posts = () => requests.filter(r => r.key.startsWith('POST')).map(r => r.key);
    await panel.toggle({ id: 1, role: 'primary', name: 'Strong8K', enabled: true }, button);
    assert.match(asked[0], /Disable Strong8K\?[\s\S]*disappear from the Guide, channel lists, search and Sport[\s\S]*3 recordings are booked on its channels and will still record/);
    assert.deepEqual([posts(), button.disabled], [[], false], 'declined: nothing is sent');

    context.confirm = (m) => { asked.push(m); return true; };
    await panel.toggle({ id: 1, role: 'primary', name: 'Strong8K', enabled: true }, button);
    assert.deepEqual(posts(), ['POST /api/sources/1/toggle']);
    await panel.toggle({ id: 1, role: 'primary', name: 'Strong8K', enabled: false }, button);
    await panel.toggle({ id: 4, role: 'backup', name: 'Dream4K', enabled: true }, button);
    assert.equal(asked.length, 2, 'enabling, or disabling a backup, asks nothing');

    const text = context.ProvidersSettings.disableText;
    assert.match(text('A', 1), /1 recording is booked on its channels and will still record/);
    assert.match(text('A', 0), /No recordings are booked/);
    assert.match(text('A', null), /Recordings already booked on its channels will still record/);
});

// #661: Add, Cancel and Edit draw every card again, and what was typed in an open form went with the old one.
test('#661: what is typed in one provider’s form stays when another card is opened or closed', () => {
    // The list as the browser makes it of the markup: each card with its form's fields.
    const list = { cards: [], querySelectorAll: () => list.cards, set innerHTML(html) {
        list.cards = html.split(/(?=<div class="provider-card)/).slice(1).map((card) => {
            const fields = Object.fromEntries([...card.matchAll(/<(?:input|select)[^>]*data-field="(\w+)"(?:[^>]*?value="([^"]*)")?/g)].map(m => [m[1], { value: m[2] ?? '' }]));
            return { dataset: { id: card.match(/data-id="(\w+)"/)[1] }, fields, querySelectorAll: () => [],
                querySelector: (q) => (q === '.provider-form' ? (card.includes('class="provider-form"') ? {} : null) : fields[q.match(/data-field="(\w+)"/)?.[1]] || null) };
        });
    } };
    const context = vm.createContext({ console, document: { getElementById: (id) => (id === 'providers-list' ? list : null) } });
    context.window = context;
    loadUi(context);
    vm.runInContext(js('pages/ProvidersSettings.js'), context);
    const page = new (vm.runInContext('ProvidersSettings', context))();
    page.providers = [1, 2].map(id => ({ id, name: `P${id}`, type: 'm3u', role: id === 1 ? 'primary' : 'backup', enabled: true }));
    page.open.set(1, { id: 1, type: 'm3u', name: 'P1', url: 'http://a.invalid', enabled: true });
    page.render();
    const field = (id, name) => list.cards.find(c => c.dataset.id === String(id))?.fields[name];
    assert.equal(field(1, 'name').value, 'P1');
    field(1, 'name').value = 'Typed';
    page.act('add', 'new');
    assert.equal(field(1, 'name').value, 'Typed');
    field('new', 'url').value = 'http://b.invalid';
    page.act('cancel', '1');
    assert.equal(field(1, 'name'), undefined);
    assert.equal(field('new', 'url').value, 'http://b.invalid');
    page.providers = [];
    page.act('cancel', 'new'); // with no provider yet the card stays, empty
    assert.equal(field('new', 'url').value, '');
});

test('#661: a provider being tested is added once, though another card draws its form again meanwhile', async () => {
    const list = { innerHTML: '', querySelectorAll: () => [] };
    const context = vm.createContext({ console, setTimeout, clearTimeout, document: { getElementById: (id) => (id === 'providers-list' ? list : null) } });
    context.window = context;
    loadUi(context);
    let answer, tests = 0, added = 0;
    context.API = { sources: { testDetails: () => { tests++; return new Promise(r => { answer = r; }); }, create: async () => { added++; return {}; } } };
    vm.runInContext(js('pages/ProvidersSettings.js'), context);
    const page = new (vm.runInContext('ProvidersSettings', context))();
    page.load = async () => page.render();
    page.largePlaylistOk = async () => true;
    page.refreshChannels = () => {};
    page.readForm = () => ({ type: 'm3u', name: 'New', url: 'http://b.invalid/list.m3u', username: '', password: '', epgUrl: '', idOverlayUrl: '' });
    const button = () => ({ disabled: false, closest: () => ({}) });
    page.open.set('new', {});
    const first = page.create(button());
    page.render();
    assert.match(list.innerHTML, /data-provider-action="save" data-id="new" disabled>/);
    assert.match(list.innerHTML, /Testing the connection/);
    await page.create(button());
    answer({ success: true });
    await first;
    assert.deepEqual([tests, added], [1, 1]);
    page.open.set('new', {});
    page.render();
    assert.doesNotMatch(list.innerHTML, /data-id="new" disabled/);
});
