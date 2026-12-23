const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webSource } = require('./helpers/webSource');

// #241 (0484): the web pages had five headers: a bar on Guide and Recordings (.guide-header, .recordings-header: padding,
// a background, a border), a baseline row on Status, a bare h2 on Settings, and an h1 on Sport
// where every other page has an h2. One .page-header now: the h2 title, the page's controls beside it, no bar.
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const html = read('public/index.html');
const css = webSource('css/main.css').replace(/\/\*[\s\S]*?\*\//g, '');

function page(id) {
    const start = html.indexOf(`id="page-${id}"`);
    assert.ok(start > 0, `#page-${id}`);
    const next = html.indexOf('id="page-', start + 10);
    return html.slice(start, next > 0 ? next : undefined);
}

test('Recordings opens with the one page header; the Guide\'s h2 is for assistive technology (its tab names it)', () => {
    assert.match(page('guide'), /<h2 class="visually-hidden">TV Guide<\/h2>/);
    for (const [id, title] of [['recordings', 'Recordings']]) {
        const markup = page(id);
        const header = markup.match(/<div class="page-header[^"]*">\s*<h2>([^<]+)<\/h2>/);
        assert.ok(header, `#page-${id} has a .page-header with an h2`);
        assert.equal(header[1], title);
        assert.ok(markup.indexOf('page-header') < markup.indexOf('<h3') || !markup.includes('<h3'), `${id}: the header comes first`);
    }
});

test('Settings: the menu and the page each have an h2 title', () => {
    const markup = page('settings');
    assert.match(markup, /<h2 class="settings-menu-title[^"]*">Settings<\/h2>/);
    assert.match(markup, /<h2 [^>]*id="settings-page-title"/);
});

test('Sport draws the one header; no page title is an h1', () => {
    // #323: the Sport pages' header (SportView.header, the Apple SportTabHeader): the h2 title, the date, the scores chip.
    global.window = {}; global.UI = require('../public/js/ui.js');
    const V = require('./helpers/webSource').sportView();
    const head = V.header({ title: 'Sport', now: Date.UTC(2026, 10, 14), hide: true });
    assert.match(head, /^<div class="sp-head"><div class="titles"><h2>Sport<\/h2><span class="date">/);
    for (const f of ['public/js/pages/SportsPage.js', 'public/js/pages/SportView.js']) assert.doesNotMatch(read(f), /<h1[ >]/);
});

test('the header has no bar, and the old per-page header rules are gone', () => {
    const rule = (selector) => {
        const m = css.match(new RegExp(`(^|\\n)${selector.replace(/[.]/g, '\\.')}\\s*\\{([^}]*)\\}`));
        return m ? m[2] : null;
    };
    const header = rule('.page-header');
    assert.ok(header, '.page-header is defined');
    assert.doesNotMatch(header, /background|border-bottom/);
    for (const old of ['.guide-header', '.recordings-header', '.status-header', '.section-header']) {
        const body = rule(old);
        assert.ok(body === null || !/background|border-bottom/.test(body), `${old} draws no bar`);
    }
});
