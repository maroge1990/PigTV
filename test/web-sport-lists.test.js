'use strict';
// Sport's two lists: All live games, and Upcoming (GET /api/sports/upcoming, a page at a time to the end of the season).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser, answer, NOW, team, assertNoScores, page } = require('./helpers/sportWeb');

const DAY = 24 * 3600000;
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
const far = (n, o = {}) => ({ id: `far${n}`, league: 'EPL', sport: 'Football', title: `Arsenal v Leeds ${n}`, competitors: [team('Arsenal'), team('Leeds')], status: 'scheduled',
    start: NOW + (10 + n) * DAY, channels: [], followed: true, followedSides: [0], ...o });

async function lists({ pages = {}, prefs = { spoilerFree: false, teams: { EPL: ['Arsenal', 'Leeds'] } }, rules = [], front = answer() } = {}) {
    const asked = [];
    const b = browser({ request: async (m, url) => {
        if (url.startsWith('/sports/upcoming')) {
            const q = Object.fromEntries(new URLSearchParams(url.split('?')[1]));
            asked.push(q);
            const got = typeof pages === 'function' ? await pages(q, asked.length) : pages[q.cursor || ''];
            return got || { items: [], nextCursor: null, complete: true };
        }
        return url === '/sports/front' ? front : url === '/sports/pages/preferences' ? prefs : {};
    } });
    // the last menu a button was given, by the button's data-key
    const menus = {};
    b.context.UI.menu.attach = (btn, items) => { menus[btn.getAttribute('data-key')] = items; };
    const recordings = { data: { rules }, failed: {}, entries: () => [], visible: () => [], fetchRecordings: async () => {}, fetchRules: async () => {}, loadNames() {} };
    const p = page(b, { setLocation() {}, navigateTo() {}, pages: { recordings } });
    await p.show('');
    const body = () => p.list.d.body.innerHTML;
    const choose = (pill, value) => { const list = p.list; if (list.kind === 'upcoming') p.chooseUpcoming(list, pill, value); };
    return { b, p, asked, menus, body, choose, rows: () => [...body().matchAll(/class="su-hit" data-action="game" data-id="([^"]+)"/g)].map(m => m[1]),
        cards: () => [...body().matchAll(/class="gcard-hit" data-action="game" data-id="([^"]+)"/g)].map(m => m[1]) };
}

test('All live games: every one, your own first or by its start, one sport at a time; hidden scores stay out', async () => {
    const f = answer();
    f.games.find(g => g.id === 'nfl').start = NOW - 9 * 3600000;
    const h = await lists({ front: f });
    h.p.openLive();
    assert.deepEqual(h.cards(), ['ars', 'pen', 'nfl', 'cri']);
    h.p.list.order = 'start'; h.p.list.draw();
    assert.equal(h.cards()[0], 'nfl');
    h.p.list.sport = 'Football'; h.p.list.draw();
    assert.deepEqual(h.cards(), ['ars', 'pen']);
    assert.match(h.p.list.count.textContent, /^2 games$/);
    assert.match(h.body(), />47</);
    h.p.conceal();
    assertNoScores(h.body(), 'the open list, concealed at once');
});

test('Upcoming asks for the next page while few rows are on the screen, then stops at the season\'s end', async () => {
    const h = await lists({ pages: { '': { items: [far(1), far(2)], nextCursor: 'c1' }, c1: { items: [far(2), far(3)], nextCursor: null } } });
    h.p.openUpcoming();
    await settle();
    assert.deepEqual(h.asked.map(q => [q.scope, q.cursor]), [['following', undefined], ['following', 'c1']]);
    assert.deepEqual(h.rows(), ['far1', 'far2', 'far3'], 'a game sent twice is one row');
});

test('Upcoming\'s filters: All events, a league, a team; a sport with one league followed asks for that league', async () => {
    const h = await lists({ pages: () => ({ items: [far(1)], nextCursor: null }) });
    h.p.openUpcoming();
    await settle();
    h.choose('scope', 'all'); h.choose('league', 'EPL'); h.choose('team', 'Arsenal'); await settle();
    assert.deepEqual({ ...h.asked.at(-1), limit: undefined }, { scope: 'all', league: 'EPL', team: 'Arsenal', limit: undefined });
    h.choose('sport', 'Cricket'); await settle();
    assert.equal(h.asked.at(-1).league, 'Cricket');
    assert.equal(h.asked.at(-1).team, undefined, 'another sport lets the team go');
    assert.match(h.body(), /Nothing coming up/, 'a row of another sport is not shown');
});

test('an older answer never replaces a newer choice\'s', async () => {
    let first;
    const h = await lists({ pages: (q, n) => (n === 1 ? new Promise(res => { first = res; }) : { items: [far(5)], nextCursor: null }) });
    h.p.openUpcoming();
    h.choose('scope', 'all');
    await settle();
    first({ items: [far(1)], nextCursor: null });
    await settle();
    assert.deepEqual(h.rows(), ['far5']);
});

test('a page that fails: what was read stays, with Try again; the first one failing says so', async () => {
    const h = await lists({ pages: (q) => { if (q.cursor) throw new Error('down'); return { items: [far(1)], nextCursor: 'c1' }; } });
    h.p.openUpcoming();
    await settle();
    assert.deepEqual(h.rows(), ['far1']);
    assert.match(h.body(), /Couldn’t load any more\.<button[^>]*>Try again/);
    assert.equal(h.asked.length, 2, 'not asked over and over');
    const none = await lists({ pages: () => { throw new Error('down'); } });
    none.p.openUpcoming();
    await settle();
    assert.match(none.body(), /Upcoming could not be loaded/);
});

test('a game months away that waits for the guide has the ring, and can be taken off; pressing one asks how to record it', async () => {
    const h = await lists({ pages: { '': { items: [far(1), far(2)] } }, rules: [{ id: 42, kind: 'game', gameId: 'far2', enabled: true }] });
    h.p.openUpcoming();
    await settle();
    const [one, two] = h.body().split('</li>');
    assert.doesNotMatch(one, /rec-ring/);
    assert.match(two, /aria-label="[^"]*set to record"[\s\S]*rec-ring/);
    assert.deepEqual(Array.from(h.p.gameMenu('far1'), r => r.label), ['Record when it’s listed']);
    assert.deepEqual(Array.from(h.p.gameMenu('far2'), r => r.label), ['Don’t record it']);
    assert.ok(h.menus['more:far1'], 'its row has its ⋯');
});

test('leaving Sport closes the list, and an answer on its way draws nothing', async () => {
    let first;
    const h = await lists({ pages: () => new Promise(res => { first = res; }) });
    h.p.openUpcoming();
    const { d } = h.p.list;
    h.p.hide();
    assert.equal(h.p.list, null);
    assert.equal(d.isOpen(), false);
    first({ items: [far(1)] });
    await settle();
    assert.doesNotMatch(d.body.innerHTML, /far1/);
});

test('#573 a cursor the server refuses is not sent for ever: the list is read again from the first', async () => {
    let restarted = false;
    const h = await lists({ pages: (q) => {
        if (q.cursor === 'c1') { restarted = true; throw Object.assign(new Error('badCursor'), { status: 400 }); }
        return restarted ? { items: [far(1), far(2)], nextCursor: null } : { items: [far(1)], nextCursor: 'c1' };
    } });
    h.p.openUpcoming();
    await settle();
    assert.deepEqual(h.asked.map(q => q.cursor), [undefined, 'c1', undefined]);
    assert.deepEqual(h.rows(), ['far1', 'far2']);
});

const byScope = (following, all) => (q) => ({ items: q.scope === 'all' ? all : following, nextCursor: null, complete: true });

test('#584: nothing under Following and games under All events: Upcoming opens on All events', async () => {
    const h = await lists({ pages: byScope([], [far(1)]) });
    h.p.openUpcoming();
    await settle();
    assert.equal(h.p.list.scope, 'all');
    assert.deepEqual(h.rows(), ['far1']);
});

test('#584: a choice of Following stays Following, empty or not', async () => {
    const h = await lists({ pages: byScope([], [far(1)]) });
    h.p.openUpcoming();
    await settle();
    h.choose('scope', 'following');
    await settle();
    assert.equal(h.p.list.scope, 'following');
    assert.match(h.body(), /Nothing coming up/);
});

test('#584: with games under Following it stays there', async () => {
    const h = await lists({ pages: byScope([far(1)], [far(2)]) });
    h.p.openUpcoming();
    await settle();
    assert.equal(h.p.list.scope, 'following');
});

test('#573: a list redrawn while its menu is open waits, and is drawn when the menu closes', async () => {
    const h = await lists({ pages: { '': { items: [far(1)], nextCursor: null } } });
    h.p.openUpcoming();
    await settle();
    let open = true;
    h.b.context.UI.menu.isOpen = () => open;
    h.p.list.items = [far(1), far(2)];
    h.p.list.draw();
    assert.deepEqual(h.rows(), ['far1'], 'not under the menu');
    open = false;
    h.p.drawWaiting();
    assert.deepEqual(h.rows(), ['far1', 'far2']);
});
