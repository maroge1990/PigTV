'use strict';
// Settings is one menu (web design, Dec 2026): Yours for everyone, Server for admins, Status inside it; on a phone the
// menu is a screen of its own. Settings › TV Guide shows, hides and orders this account's Guide categories (C-AB).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { settingsSource, newSettingsPage } = require('./helpers/settingsPage');

const read = (f) => fs.readFileSync(path.join(__dirname, '../public', f), 'utf8');
const html = read('index.html');
const plain = (v) => JSON.parse(JSON.stringify(v));

function make({ role = 'admin', phone = false, api = {} } = {}) {
    const lines = {}, went = [], shown = [];
    const el = (id) => (lines[id] ||= { textContent: '', classList: { toggle(name, on) { this[name] = on; } } });
    const c = vm.createContext({
        console: { ...console, warn() {}, error() {} }, CSS: { escape: (s) => s }, API: api,
        document: { title: '', getElementById: (id) => (/^settings-state-|^page-settings$/.test(id) ? el(id) : null), querySelectorAll: () => [] },
        matchMedia: () => ({ matches: phone }), localStorage: { getItem: () => c.token }
    });
    c.token = 'mark';
    c.window = c;
    loadUi(c);
    vm.runInContext(settingsSource(), c);
    vm.runInContext(read('js/pages/StatusPage.js'), c);
    const page = newSettingsPage(c);
    const status = { show: () => shown.push('show'), hide: () => shown.push('hide'), attentionLines: c.StatusPage.prototype.attentionLines };
    Object.assign(page, { tabs: [], tabContents: [], loadPanel: (p) => shown.push(p),
        app: { currentUser: { role, username: 'mark' }, status, setLocation: (...a) => went.push(a), titleFor: () => 'PigTV' } });
    return { c, page, lines, went, shown, text: (key) => el(`settings-state-${key}`).textContent };
}

test('the menu: Yours for everyone, Server for admins only', () => {
    const [yours, server] = html.slice(html.indexOf('id="settings-menu"'), html.indexOf('id="settings-body"')).split('id="settings-group-admin"');
    const pages = (s) => [...s.matchAll(/data-tab="(\w+)"/g)].map((m) => m[1]);
    assert.deepEqual(pages(yours), ['sport', 'guide', 'appearance', 'account', 'about']);
    assert.deepEqual(pages(server), ['status', 'providers', 'channels', 'recording', 'playback', 'devices', 'users']);
    assert.match(server, /^ hidden>/, 'hidden until the account is known to be an admin');
    const { c } = make();
    assert.deepEqual(Object.entries(plain(c.SettingsPage.PAGES)).filter(([, p]) => p.admin).map(([p]) => p), pages(server));
});

test('a viewer opens their own pages; an admin page in the address is Sport for them', () => {
    const viewer = make({ role: 'viewer' });
    viewer.page.openPath('guide');
    assert.equal(viewer.page.path, 'guide');
    for (const admin of ['status', 'providers/backup-links', 'channels/lineup', 'users']) {
        viewer.page.openPath(admin);
        assert.equal(viewer.page.path, 'sport', admin);
    }
    assert.ok(!viewer.shown.includes('status') && !viewer.shown.includes('users'), 'nothing of an admin page is asked for');
    const admin = make();
    admin.page.openPath('status');
    assert.equal(admin.page.path, 'status');
});

test('on a phone Settings opens on the menu, a row opens its page, and Back is the menu again', () => {
    const { c, page, lines, went } = make({ phone: true });
    page.menu.load = () => {};
    const onMenu = () => lines['page-settings'].classList['on-menu'];
    page.openPath(undefined);
    assert.equal(onMenu(), true);
    page.switchTab('appearance');
    assert.equal(onMenu(), false);
    assert.deepEqual(went.at(-1), ['settings', 'appearance', 'push']);
    page.openPath(undefined);
    assert.equal(onMenu(), true);
    page.switchTab('sport');
    const before = went.length;
    let back = 0;
    c.history = { back: () => { back++; } };
    c.document.title = 'Sport';
    page.openMenu();
    assert.equal(c.document.title, 'PigTV', 'the tab\'s title follows');
    assert.deepEqual([back, went.length], [1, before], '#557: opened from the menu, Back is the browser\'s own, so it does not reopen the page');
    page.openPath('appearance'); // an address or a link, not from the menu
    page.openMenu();
    assert.deepEqual(went.at(-1), ['settings', undefined, 'push']);
    assert.equal(back, 1);
});

test('#557: an address Settings refuses gives way to the page opened', () => {
    const { page, went } = make({ role: 'viewer' });
    page.openPath('users');
    assert.deepEqual(went, [['settings', 'sport', 'replace']]);
    went.length = 0;
    page.openPath('guide');
    assert.deepEqual(went, []);
});

test('#557: a phone turned wide on the menu opens the page beside it', () => {
    const { c, page, shown } = make({ phone: true });
    page.menu.load = () => {};
    page.app.currentPage = 'settings';
    page.openPath(undefined);
    page.widened({ matches: true });
    assert.deepEqual(shown.filter(x => x !== 'hide'), []);
    c.matchMedia = () => ({ matches: false });
    page.widened({ matches: false });
    assert.ok(shown.includes('sports'), 'a panel is loaded');
});

test('#557: leaving Settings closes its pop-ups', () => {
    const { c, page } = make();
    let closed = 0;
    c.document.querySelectorAll = (s) => (s === 'dialog[open]' ? [{ close: () => { closed++; } }] : []);
    page.hide();
    assert.equal(closed, 1);
});

test('Status stops asking the server when another page, or the phone\'s menu, is opened', () => {
    const { page, shown } = make();
    page.menu.load = () => {};
    page.switchTab('status');
    assert.ok(!shown.includes('hide'));
    page.switchTab('users');
    assert.ok(shown.includes('hide'));
    shown.length = 0;
    page.switchTab('status');
    page.openMenu();
    assert.ok(shown.includes('hide'));
});

test('each line says its page\'s state; one that cannot be read stays empty and holds up no other', async () => {
    const { page, text } = make({ api: {
        sports: { follows: async () => ({ sports: [{ teams: [{}, {}] }, { teams: [{}] }] }) },
        library: { categories: async () => { throw new Error('down'); }, channels: async () => ({ total: 1234 }) },
        devices: { getAll: async () => [{}, { revoked_at: 5 }] }, users: { getAll: async () => [{}] },
        status: { get: async () => ({ providers: [{ state: 'up' }, { state: 'up' }], sessions: [{}], recordings: { active: [], upcoming: [] },
            recordingsFolder: { ok: true, freeBytes: 412 * 1024 ** 3 } }) }
    } });
    await page.menu.load();
    assert.deepEqual(['account', 'sport', 'guide', 'channels', 'devices', 'users', 'status', 'providers', 'recording'].map(text),
        ['mark', '2 sports · 3 follows', '', '1,234 shown', '1 signed in', '1 user', 'All working · 1 watching', '2 providers', '412 GB free']);
    page.menu.fromStatus({ providers: [{ state: 'down' }], sessions: [], recordings: {}, recordingsFolder: { ok: false } });
    assert.equal(text('status'), 'Needs attention');
    assert.equal(text('recording'), 'Folder needs attention');
});

test('a viewer\'s menu asks for nothing only an admin may read', async () => {
    const asked = [];
    const answer = (name, v) => async () => { asked.push(name); return v; };
    const { page } = make({ role: 'viewer', api: {
        sports: { follows: answer('sport', { sports: [] }) }, library: { categories: answer('guide', []), channels: answer('channels', {}) },
        devices: { getAll: answer('devices', []) }, users: { getAll: answer('users', []) }, status: { get: answer('status', {}) } } });
    await page.menu.load();
    assert.deepEqual(asked, ['sport', 'guide']);
});

const cats = () => [{ sourceId: 1, id: 'a', name: 'News' }, { sourceId: 1, id: 'b', name: 'Sport', hidden: true }, { sourceId: 2, id: 'a', name: 'Kids' }];

test('Guide categories: a switch or a move saves the whole list, one save at a time', async () => {
    const saved = [];
    let release;
    const { page } = make({ api: { library: { saveCategories: (b) => { saved.push(plain(b)); return new Promise((r) => { release = r; }); } } } });
    const g = page.guideCategories;
    g.rows = cats();
    g.move(g.rows[2], -1);
    g.rows[0].hidden = true;
    const last = g.save();
    await new Promise(setImmediate);
    assert.deepEqual(saved, [{ order: [{ sourceId: 1, id: 'a' }, { sourceId: 2, id: 'a' }, { sourceId: 1, id: 'b' }], hidden: [{ sourceId: 1, id: 'b' }] }]);
    release();
    await new Promise(setImmediate);
    assert.equal(saved.length, 2);
    assert.deepEqual(saved[1].hidden, [{ sourceId: 1, id: 'a' }, { sourceId: 1, id: 'b' }]);
    release();
    await last;
    g.move(g.rows[0], -1);
    assert.equal(saved.length, 2, 'the first cannot go higher: nothing to save');
});

test('Guide categories: a save that fails says so and shows the server\'s own list again', async () => {
    const { c, page } = make({ api: { library: { saveCategories: async () => { throw Object.assign(new Error('x'), { status: 500 }); }, categories: async () => cats() } } });
    const g = page.guideCategories;
    Object.defineProperty(g, 'root', { value: { innerHTML: '', querySelector: () => null } });
    g.rows = cats().reverse();
    await g.save();
    assert.equal(c.toasts.length, 1);
    assert.match(c.toasts[0][0], /not saved.*back to how it was/);
    assert.deepEqual(plain(g.rows.map((r) => r.name)), ['News', 'Sport', 'Kids']);
});

test('Guide categories: opening the page waits for a change on its way; one waiting in line is not sent for whoever signs in next', async () => {
    const saved = [], waiting = [];
    let stored = cats();
    const { c, page } = make({ api: { library: {
        saveCategories: (b) => { saved.push(plain(b)); return new Promise((r) => waiting.push(() => { stored = cats().map(x => ({ ...x, hidden: b.hidden.some(h => h.id === x.id && h.sourceId === x.sourceId) })); r(); })); },
        categories: async () => plain(stored) } } });
    const g = page.guideCategories;
    Object.defineProperty(g, 'root', { value: { innerHTML: '', querySelector: () => null } });
    g.rows = cats();
    g.rows[0].hidden = true;
    g.save();
    await new Promise(setImmediate);
    const opened = g.loadGuideCategories(); // left and come back while it is being saved
    await new Promise(setImmediate);
    waiting.shift()();
    await opened;
    assert.deepEqual(g.rows.filter(r => r.hidden).map(r => r.name), ['News', 'Sport'], 'the change is in what the page now holds');
    g.rows[2].hidden = true;
    g.save();
    const last = g.save(); // in line behind it
    await new Promise(setImmediate);
    c.token = 'sam'; // signed in as someone else in another tab
    waiting.shift()();
    await last;
    assert.equal(saved.length, 2, 'nothing of mark\'s goes to sam');
});

test('Status says a picture\'s quality in the app\'s words', () => {
    const { quality } = make().c.StatusPage;
    assert.deepEqual([null, 480, 720, 1080, 2160].map(quality), ['–', 'SD', 'HD 720', 'HD 1080', '4K']);
});
