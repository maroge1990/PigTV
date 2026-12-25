'use strict';
// #673: the server's team logos are drawn for a dark page, so on the web's light theme their white parts were lost (the
// Broncos, the 76ers). A badge on the page's own background takes the light-page version in the light theme; one on a card, a
// pop-up or the player, dark in both themes, never does.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createDocument } = require('./helpers/fakeDom');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

function page(theme) {
    const document = createDocument(), stored = new Map([['pigtv_theme', theme]]);
    const context = vm.createContext({ console, document,
        localStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: (k) => stored.delete(k) } });
    context.window = context;
    vm.runInContext(webSource('js/theme.js'), context);
    loadUi(context);
    for (const f of ['js/components/GameCard.js', 'js/pages/SportView.js', 'js/pages/SportSettings.js']) vm.runInContext(webSource(f), context);
    return { document, context, V: context.window.SportView, Theme: context.window.Theme, Settings: vm.runInContext('SportFollowSettings', context) };
}
const src = (html) => / src="([^"]*)"/.exec(html)?.[1];

test('a badge on the page takes the light-page logo in the light theme only', () => {
    const light = page('light'), dark = page('dark');
    assert.equal(src(light.V.pageBadge('Broncos', '/api/logo/den', 34, 'NFL')), '/api/logo/den?on=light');
    assert.equal(src(dark.V.pageBadge('Broncos', '/api/logo/den', 34, 'NFL')), '/api/logo/den');
    assert.equal(src(light.Settings.badge('/api/logo/den', 'Broncos')), '/api/logo/den?on=light', 'My favourites');
    assert.equal(src(dark.Settings.badge('/api/logo/den', 'Broncos')), '/api/logo/den');
    assert.equal(src(light.V.badge('Broncos', '/api/logo/den', 54, 'NFL')), '/api/logo/den', 'a card is dark in the light theme too');
    assert.match(light.V.pageBadge('Broncos', null, 34, 'NFL'), /^<span class="disc lg-nfl"/, 'no logo: the disc, as before');
});

test('the badges on the page follow a change of theme; a card\'s stays', () => {
    const { document, Theme } = page('dark');
    const img = (attrs) => { const el = document.createElement('img'); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); document.body.appendChild(el); return el; };
    const onPage = img({ src: '/api/logo/den', 'data-page-logo': '/api/logo/den' }), onCard = img({ src: '/api/logo/den' });
    Theme.set('light');
    assert.deepEqual([onPage, onCard].map(i => i.getAttribute('src')), ['/api/logo/den?on=light', '/api/logo/den']);
    Theme.set('dark');
    assert.equal(onPage.getAttribute('src'), '/api/logo/den');
});

test('a light-page logo that cannot be had is the plain one; only when that fails too does the page draw the letters', () => {
    const { document } = page('light');
    const img = document.createElement('img');
    img.setAttribute('src', '/api/logo/den?on=light'); img.setAttribute('data-page-logo', '/api/logo/den');
    let kept = 0;
    const fail = () => document.listeners.error.forEach(fn => fn({ target: img, stopImmediatePropagation: () => { kept++; } }));
    fail();
    assert.deepEqual([img.getAttribute('src'), kept], ['/api/logo/den', 1], 'the page\'s handler does not hear of it');
    fail();
    assert.equal(kept, 1, 'the plain one failed: the page\'s own handler is next');
});

test('dark ink on a light page gets no light disc', () => {
    const { context } = page('light');
    const classes = new Set(['is-dark-ink']);
    context.window.GameCard.checkInk({ getAttribute: () => '/api/logo/den?on=light', classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } });
    assert.deepEqual([...classes], []);
});
