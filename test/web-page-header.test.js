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

test('The Guide and Recordings: the h2 is for assistive technology (their tab names them)', () => {
    assert.match(page('guide'), /<h2 class="visually-hidden">TV Guide<\/h2>/);
    assert.match(page('recordings'), /<h2 class="visually-hidden">Recordings<\/h2>/);
});

test('Settings: the menu and the page each have an h2 title', () => {
    const markup = page('settings');
    assert.match(markup, /<h2 class="settings-menu-title[^"]*">Settings<\/h2>/);
    assert.match(markup, /<h2 [^>]*id="settings-page-title"/);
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
