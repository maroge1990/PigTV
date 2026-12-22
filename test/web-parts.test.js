const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PUBLIC, PARTS, webFiles } = require('./helpers/webSource');

// The big pages, components and main.css are cut into parts that the page loads one after another, with no build step. So
// a part that is not linked, or linked in the wrong place, breaks the app without any other test seeing it: the others read
// the parts from helpers/webSource.js. This one holds that list, the folders and the pages together.
const html = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
// Only tags the browser acts on: a link in a comment loads nothing.
const live = (f) => html(f).replace(/<!--[\s\S]*?-->/g, '');
const tags = (f) => [...live(f).matchAll(/<script\b[^>]*\bsrc="\/?(js\/[^"]+)"|<link\b(?=[^>]*\brel="stylesheet")[^>]*\bhref="\/?(css\/[^"]+)"/g)].map(m => m[1] || m[2]);
const bare = (url) => url.split('?')[0];
const scripts = (f) => tags(f).map(bare).filter(u => u.startsWith('js/'));
const sheets = (f) => tags(f).map(bare).filter(u => u.startsWith('css/'));
const walk = (dir) => fs.readdirSync(path.join(PUBLIC, dir), { withFileTypes: true })
    .flatMap(d => (d.isDirectory() ? walk(`${dir}/${d.name}`) : [`${dir}/${d.name}`]));

for (const main of Object.keys(PARTS)) {
    test(`${main}: its parts follow it, in order, with nothing between`, () => {
        for (const page of main.endsWith('.css') ? ['index.html', 'login.html'] : ['index.html']) {
            const linked = main.endsWith('.css') ? sheets(page) : scripts(page);
            const at = linked.indexOf(main);
            assert.ok(at >= 0, `${page} loads ${main}`);
            assert.deepEqual(linked.slice(at, at + webFiles(main).length), webFiles(main), page);
        }
    });
}

test('every script and stylesheet is linked once, and every link has its file', () => {
    for (const page of ['index.html', 'login.html']) {
        const linked = tags(page).map(bare);
        assert.deepEqual(linked.filter((f, i) => linked.indexOf(f) !== i), [], `${page} links it twice`);
        // without one, a browser keeps the old file after an update (#64); a vendor file has its version in its name
        assert.deepEqual(tags(page).filter(u => !/\?v=\d+$/.test(u) && !u.startsWith('js/vendor/')), [], `${page}: a link with no ?v=`);
    }
    const own = [...tags('index.html'), ...tags('login.html')].map(bare);
    for (const f of own) assert.ok(fs.existsSync(path.join(PUBLIC, f)), `${f} exists`);
    const files = [...walk('js'), ...walk('css')].filter(f => /\.(js|css)$/.test(f) && !f.startsWith('js/vendor/'));
    assert.deepEqual(files.filter(f => !own.includes(f)), [], 'a file no page loads');
});

// 4.3.1 to 4.3.7 had pages/sport/PageView.js, which EasyPrivacy's general rule `/pageview.js` blocks: PigTV never started in a browser
// with a blocker on. These are the words such lists stop in a file's own name, wherever the site is.
test('no script has a name that ad and tracking blockers stop', () => {
    const blocked = /^(pageviews?|trackpageview|track(er|ing)?|analytics|stats?|metrics|beacon|telemetry|ads?|adverts?|banners?|fingerprint)\.js$/i;
    for (const page of ['index.html', 'login.html']) {
        assert.deepEqual(scripts(page).filter(f => blocked.test(path.basename(f))), [], page);
    }
});

test('no part defines a method or name that its main file or another part already has', () => {
    const { loadUi } = require('./helpers/webUi');
    const { createDocument } = require('./helpers/fakeDom');
    for (const [main, name] of [['js/components/VideoPlayer.js', 'VideoPlayer'], ['js/components/ChannelList.js', 'ChannelList'], ['js/components/EpgGuide.js', 'EpgGuide'],
        ['js/pages/RecordingsPage.js', 'RecordingsPage'], ['js/pages/SportsPage.js', 'SportsPage'], ['js/pages/SportView.js', 'SportView']]) {
        const twice = [];
        const context = vm.createContext({ console, document: createDocument(), setTimeout, clearTimeout, localStorage: { getItem: () => null }, API: {} });
        context.window = context;
        loadUi(context);
        const [first, ...parts] = webFiles(main).map(f => html(f));
        vm.runInContext(first, context);
        context.Object = Object.assign(Object.create(Object), { assign(target, ...from) {
            for (const o of from) for (const key of Object.keys(o)) if (Object.hasOwn(target, key)) twice.push(key);
            return Object.assign(target, ...from);
        } });
        const whole = vm.runInContext(name, context);
        const target = typeof whole === 'function' ? whole.prototype : whole;
        const before = Object.getOwnPropertyNames(target).length;
        for (const part of parts) vm.runInContext(part, context);
        assert.deepEqual(twice, [], name);
        assert.ok(Object.getOwnPropertyNames(target).length > before, `${name}: its parts add to it`);
    }
});

test('every Settings panel is a class of its own, made by the page', () => {
    const { newSettingsPage, settingsSource } = require('./helpers/settingsPage');
    const context = vm.createContext({ console });
    context.window = context;
    vm.runInContext(settingsSource(), context);
    const page = newSettingsPage(context);
    const panels = Object.values(page).map(p => p.constructor.name);
    const declared = webFiles('js/pages/Settings.js').slice(1).map(f => {
        const source = html(f);
        assert.doesNotMatch(source, /SettingsPage\.prototype/, `${f} adds nothing to the page itself`);
        return (source.match(/^class (\w+) \{\n    constructor\(page\)/m) || [])[1];
    });
    assert.deepEqual(panels, declared, 'one per file of pages/settings/, in order');
    for (const p of Object.values(page)) assert.equal(p.page, page);
});

test('no two scripts of the page declare the same name', () => {
    const seen = new Map(), twice = [];
    for (const f of scripts('index.html').filter(f => !f.startsWith('js/vendor/'))) {
        for (const [, name] of html(f).matchAll(/^(?:class|const|let|var|function|async function) (\w+)/gm)) {
            if (seen.has(name)) twice.push(`${name}: ${seen.get(name)} and ${f}`);
            seen.set(name, f);
        }
    }
    assert.ok(seen.size > 40, `${seen.size} names`);
    assert.deepEqual(twice, []);
});

// Codex on the split (high): the app is many files, and one that does not arrive left the splash up for good.
const compiled = new Map();
async function start(leftOut = null, { arrivesAgain = false } = {}) {
    const { createDocument } = require('./helpers/fakeDom');
    const document = createDocument();
    const splash = document.createElement('div'), text = document.createElement('div');
    splash.id = 'app-splash'; text.className = 'splash-text'; text.textContent = 'Loading PigTV…';
    splash.appendChild(text); document.body.appendChild(splash);
    const ready = [], errors = [];
    let reloads = 0;
    const listen = document.addEventListener.bind(document);
    document.addEventListener = (type, fn, ...rest) => (type === 'DOMContentLoaded' ? ready.push(fn) : listen(type, fn, ...rest));
    document.readyState = 'loading';
    document.scripts = tags('index.html').filter(u => u.startsWith('js/')).map(u => ({ getAttribute: () => `/${u}` }));
    const asked = [];
    const append = document.body.appendChild.bind(document.body);
    document.body.appendChild = (el) => {
        if (String(el.tagName).toLowerCase() !== 'script') return append(el);
        const file = bare(el.src).slice(1);
        asked.push(file);
        if (file === leftOut && !arrivesAgain) { el.onerror(); return el; }
        try { compiled.get(file).runInContext(context); } catch { /* as a browser does */ }
        el.onload();
        return el;
    };
    const context = vm.createContext({ console: { ...console, log() {}, warn() {}, error: (...a) => errors.push(a.join(' ')) }, document, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
        localStorage: { getItem: () => null }, matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener() {}, navigator: {},
        location: { hash: '', reload: () => { reloads++; } }, fetch: async () => ({ json: async () => ({}) }) });
    context.window = context;
    for (const f of scripts('index.html').filter(f => !f.startsWith('js/vendor/'))) {
        if (!compiled.has(f)) compiled.set(f, new vm.Script(html(f), { filename: f }));
        if (f === leftOut) continue;
        try { compiled.get(f).runInContext(context); } catch { /* as a browser does: the next script still runs */ }
        if (f === 'js/app.js') vm.runInContext('App = class extends App { constructor() { window.started = true; return {}; } }', context); // whether it starts, not the start
    }
    await Promise.all(ready.map(fn => fn()));
    return { started: !!context.started, text, errors, asked, reloads: () => reloads };
}

test('the app starts when every script is there', async () => {
    const { started, text, asked } = await start();
    assert.equal(started, true);
    assert.deepEqual(asked, [], 'nothing is asked for twice');
    assert.equal(text.textContent, 'Loading PigTV…');
});

test('a script that did not load: the splash says so, with a Reload button, and names it there and in the console', async () => {
    // theme.js only sets the colours, and says nothing the app waits for; app.js has its own line in index.html
    for (const f of scripts('index.html').filter(f => !f.startsWith('js/vendor/') && !['js/theme.js', 'js/app.js'].includes(f))) {
        const { started, text, errors, reloads } = await start(f);
        assert.equal(started, false, `${f}: the app does not start on half its code`);
        assert.match(text.textContent, /^PigTV didn’t load fully\./, f);
        assert.ok(errors.some(e => e.includes(f.replace(/^js\//, ''))), `${f} is named`);
        assert.ok(text.querySelector('p').textContent.startsWith(`Missing: ${f.replace(/^js\//, '')}`), `${f} is named on screen`);
        text.querySelector('button').click();
        assert.equal(reloads(), 1, f);
    }
    assert.match(live('index.html'), /<script src="\/js\/app\.js\?v=\d+" onerror="[^"]*PigTV didn’t load fully/);
});

test('a script lost once is asked for again, and the app starts', async () => {
    for (const f of scripts('index.html').filter(f => !f.startsWith('js/vendor/') && !['js/theme.js', 'js/app.js'].includes(f))) {
        const { started, text, asked } = await start(f, { arrivesAgain: true });
        assert.equal(started, true, f);
        assert.equal(text.textContent, 'Loading PigTV…', f);
        assert.equal(asked[0], f, 'the main file before the parts that need it');
    }
    assert.match(live('index.html'), /<script src="\/js\/app\.js\?v=(\d+)" onerror="[^"]*\/js\/app\.js\?v=\1&amp;again=1/, 'app.js is asked for again by its own tag');
});
