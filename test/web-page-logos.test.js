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

test('every place that draws a team\'s badge asks for the logo of the surface it is on', () => {
    const { context, document } = page('light');
    document.getElementById = () => null;
    context.API = {}; context.addEventListener = () => {};
    for (const f of ['js/components/ChannelList.js', 'js/components/PopUp.js', 'js/pages/SportsPage.js', 'js/pages/RecordingsPage.js', 'js/pages/SearchPage.js']) vm.runInContext(webSource(f), context);
    const proto = (name) => vm.runInContext(`${name}.prototype`, context);
    const teams = [{ name: 'Denver Broncos', logo: '/api/logo/den' }, { name: 'New York Jets', logo: '/api/logo/nyj' }];
    const start = Date.now() + 86400000, look = { teams, followed: [], from: 'NFL', league: 'NFL' };
    const game = { id: 'g', league: 'NFL', title: 'Jets at Broncos', start, status: 'scheduled', competitors: teams, channels: [] };
    const logos = (html) => [...html.matchAll(/ src="(\/api\/logo\/[^"]*)"/g)].map(m => m[1]);
    const dark = ['/api/logo/den', '/api/logo/nyj'], light = dark.map(p => `${p}?on=light`);

    const sports = { front: { games: [game] }, labels: {}, lookOfGame: () => look };
    assert.deepEqual(logos(proto('SportsPage').upcomingRow.call(sports, { g: game, sessions: [game] })), dark, 'Upcoming is a pop-up');
    assert.deepEqual(logos(context.GameCard.html({ ...look, key: 'g', label: 'g', title: 'g' })), dark, 'a card');

    const search = { sports: () => sports, recordings: () => ({ look: () => look, lengthOf: () => '' }), app: {} };
    const face = (row) => logos(proto('SearchPage').face.call(search, row, Date.now()).art);
    assert.deepEqual(face({ kind: 'game', item: { title: 'g' }, card: game }), light, 'Search: a game');
    assert.deepEqual(face({ kind: 'recording', item: { title: 'g', league: 'NFL', status: 'completed', started_at: 1 } }), light, 'Search: a recording');
    assert.deepEqual(face({ kind: 'team', item: { ...teams[0], league: 'NFL' } }), [light[0]], 'Search: a team');

    const recordings = proto('RecordingsPage');
    assert.deepEqual(logos(recordings.rowArt(look)), light, 'Recordings: Coming up');
    const rules = { data: { upcoming: [{ teams }] }, nextOf: () => null, coverage: () => '' };
    assert.deepEqual(logos(recordings.ruleHtml.call(rules, { id: 1, kind: 'team', match: 'Denver Broncos', sport: 'NFL' })), [light[0]], 'Recordings: Recurring');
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
