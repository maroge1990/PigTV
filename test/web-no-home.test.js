const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

// #276 (option C, 11 Nov 2026): the web app has no Home page. It opened on Live TV until 23 Dec 2026, when
// that page went too (Mark, 22 Dec): it opens on Sport, and an old #home or #live link lands there.

const read = (f) => webSource(path.relative('public', f));
const html = read('public/index.html');
const css = webSource('css/main.css');

function appContext(extra = {}) {
    const c = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} }, window: {}, setTimeout, clearTimeout,
        document: { addEventListener() {}, querySelectorAll: () => [], getElementById: () => null }, ...extra
    });
    loadUi(c);
    vm.runInContext(read('public/js/app.js'), c);
    return c;
}

test('navigation has four items, no Home, no Live TV, no Status, and Sport is the one marked current', () => {
    const links = [...html.matchAll(/<a [^>]*class="nav-link[^"]*"[^>]*>/g)].map(m => m[0]);
    assert.deepEqual(links.map(l => /data-page="([^"]+)"/.exec(l)[1]), ['sports', 'guide', 'recordings', 'settings']);
    assert.match(links[0], /class="nav-link active"/);
    assert.match(links[0], /aria-current="page"/);
    assert.equal(links.filter(l => l.includes('aria-current="page"')).length, 1);
});

test('the Home page, its script and its styles are gone', () => {
    assert.ok(!html.includes('id="page-home"'));
    assert.ok(!html.includes('js/pages/HomePage.js'));
    assert.ok(!fs.existsSync(path.join(__dirname, '../public/js/pages/HomePage.js')));
    assert.doesNotMatch(read('public/js/app.js'), /pages\/HomePage|new HomePage|pages\.home/);
    for (const sel of ['#page-home', '.dashboard-content', '.dashboard-section', '.scroll-arrow', '.scroll-wrapper', '.horizontal-scroll', '.channel-tile', '.tile-logo', '.tile-name'])
        assert.ok(!css.includes(sel), `${sel} is still in main.css`);
});

test('the default route, an unknown hash, an old #home and an old #live all open Sport', () => {
    const c = appContext();
    const app = vm.runInContext('Object.create(App.prototype)', c);
    app.pages = { live: {}, guide: {}, sports: {}, recordings: {}, settings: {} };
    assert.equal(app.parseHash('').page, 'sports');
    assert.equal(app.parseHash('home').page, 'sports');
    assert.equal(app.parseHash('live').page, 'sports');
    assert.equal(app.parseHash('nonsense').page, 'sports');
    assert.equal(app.parseHash('guide').page, 'guide');
    assert.equal(app.parseHash('constructor').page, 'sports', 'a prototype name is not a page');
});

test('the start-up route replaces the entry, so Back from Sport does not loop through #home', () => {
    const calls = [];
    const c = appContext({ history: { pushState: (s) => calls.push(['push', s.page]), replaceState: (s, _, u) => calls.push(['replace', s.page, u]) } });
    const app = vm.runInContext('Object.create(App.prototype)', c);
    Object.assign(app, { currentPage: null, currentUser: { role: 'admin' }, pages: { live: {}, sports: {} } });
    app.navigateTo(app.parseHash('home').page, 'replace');
    assert.deepEqual(calls, [['replace', 'sports', '#sports']]);
    // A viewer sent away from Settings lands on Sport.
    calls.length = 0;
    Object.assign(app, { currentPage: 'guide', currentUser: { role: 'viewer' } });
    app.navigateTo('settings', 'none');
    assert.deepEqual(calls, [['replace', 'sports', '#sports']]);
});

test('the brand splash is an app-level element, not inside a page, and says Loading PigTV…', () => {
    const splash = html.match(/<div id="app-splash"[^>]*class="[^"]*pig-splash[^"]*"[^>]*>[\s\S]*?<\/div>\s*<\/div>/);
    assert.ok(splash, '#app-splash with .pig-splash');
    assert.match(splash[0], /Loading PigTV…/);
    assert.ok(!html.includes('Loading Dashboard'));
    const at = html.lastIndexOf('<div', html.indexOf('id="app-splash"'));
    const lastPage = html.lastIndexOf('<div id="page-', at);
    const between = html.slice(lastPage, at);
    assert.ok((between.match(/<div/g) || []).length <= (between.match(/<\/div>/g) || []).length, 'not nested inside a #page-*');
});

test('the splash is removed once the first page is shown, never on a timer', () => {
    let removed = 0;
    const c = appContext({ document: { addEventListener() {}, querySelectorAll: () => [], getElementById: (id) => (id === 'app-splash' ? { remove: () => removed++ } : null) } });
    const app = vm.runInContext('Object.create(App.prototype)', c);
    app.hideSplash();
    assert.equal(removed, 1);
    app.hideSplash(); // a second call (no element left) is harmless
    const src = read('public/js/app.js');
    assert.match(src.slice(src.indexOf('navigateTo(route.page')), /hideSplash\(\)/);
    assert.doesNotMatch(src.slice(src.indexOf('hideSplash()'), src.indexOf('hideSplash()') + 300), /setTimeout/);
});

// #276 review (Opus M1): a tab open before 0535 holds entries the old start-up wrote as {page:'home'}, and they survive
// a reload after the deploy. Back onto one drew no page at all, titled "PigTV · PigTV". Any page that does not exist
// is Sport, replacing the entry.
test('Back onto an old {page:"home"} entry (or any unknown page) shows Sport and replaces the entry', () => {
    const calls = [];
    const pagesShown = [];
    const c = appContext({ history: { pushState: (s) => calls.push(['push', s.page]), replaceState: (s, _, u) => calls.push(['replace', s.page, u]) } });
    c.document.title = '';
    c.document.querySelectorAll = (sel) => (sel === '.page' ? ['sports', 'guide'].map(p => ({ id: `page-${p}`, classList: { toggle: (cls, on) => { if (on) pagesShown.push(p); } } })) : []);
    const app = vm.runInContext('Object.create(App.prototype)', c);
    Object.assign(app, { currentPage: 'guide', currentUser: { role: 'admin' }, pages: { live: {}, guide: {}, sports: {}, recordings: {}, settings: {}, status: {} } });
    for (const page of ['home', 'nonsense', 'constructor']) {
        calls.length = 0; pagesShown.length = 0;
        app.navigateTo(page, 'none'); // what popstate does with e.state.page
        assert.deepEqual(calls, [['replace', 'sports', '#sports']], page);
        assert.deepEqual(pagesShown, ['sports'], `${page}: a page is shown`);
        assert.equal(app.currentPage, 'sports');
        assert.equal(c.document.title, 'Sport · PigTV');
    }
});
