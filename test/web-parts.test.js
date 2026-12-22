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
const scripts = (f) => [...html(f).matchAll(/<script src="\/(js\/[^"?]+)/g)].map(m => m[1]);
const sheets = (f) => [...html(f).matchAll(/<link rel="stylesheet" href="\/?(css\/[^"?]+)/g)].map(m => m[1]);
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
    const linked = [...scripts('index.html'), ...sheets('index.html')];
    assert.deepEqual(linked.filter((f, i) => linked.indexOf(f) !== i), [], 'linked twice');
    const own = [...linked, ...scripts('login.html'), ...sheets('login.html')];
    for (const f of own) assert.ok(fs.existsSync(path.join(PUBLIC, f)), `${f} exists`);
    const files = [...walk('js'), ...walk('css')].filter(f => /\.(js|css)$/.test(f) && !f.startsWith('js/vendor/'));
    assert.deepEqual(files.filter(f => !own.includes(f)), [], 'a file no page loads');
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
