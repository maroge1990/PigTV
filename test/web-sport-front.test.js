const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Sport's page around its cards (they are test/web-sport-home.test.js's): whether scores are hidden, its states, its address.
// The rule that must hold (#192, #278): with scores hidden, no score, result or score-revealing word is anywhere in the
// markup, its attributes included; hidden is the OR of the account's choice (unknown or unread counts as hidden) and the
// answer's own spoilerFree.
const { browser, answer, NOW, assertNoScores, js, root } = require('./helpers/sportWeb');


test('hidden is the OR of the account\'s choice and the answer\'s own switch; an unknown choice is hidden', () => {
    const { V } = browser();
    assert.equal(V.hidden({ known: true, preference: false, answer: false }), false, 'both say shown: shown');
    assert.equal(V.hidden({ known: false, preference: false, answer: false }), true, 'the choice not read yet');
    assert.equal(V.hidden({}), true, 'nothing known');
    assert.equal(V.hidden({ known: true, preference: true, answer: false }), true, 'the account hides');
    assert.equal(V.hidden({ known: true, preference: false, answer: true }), true, 'the answer hides');
    assert.equal(V.hidden({ known: true, preference: false, answer: false, page: true }), true, 'a parent page hides');
});

test('the answer\'s own spoilerFree hides even when the account reads shown (the page decides with both)', async () => {
    const front = answer({ spoilerFree: true });
    const b = browser({ request: async (m, url) => (url === '/sports/pages/preferences' ? { spoilerFree: false } : url === '/sports/front' ? front : { sports: [] }) });
    const page = new b.context.window.SportsPage({ currentUser: { role: 'admin' } });
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    await page.show();
    assertNoScores(page.root.innerHTML, 'answer spoilerFree');
});

test('a failed or unread preference read keeps the scores out; a read that says shown lets them in', async () => {
    let prefs = () => { throw Object.assign(new Error('offline'), { status: 0 }); };
    const front = answer();
    const b = browser({ request: async (m, url) => (url === '/sports/pages/preferences' ? prefs() : url === '/sports/front' ? front : { sports: [] }) });
    const page = new b.context.window.SportsPage({ currentUser: { role: 'viewer' } });
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    await page.show();
    assertNoScores(page.root.innerHTML, 'preferences failed');
    prefs = () => ({ spoilerFree: false });
    await page.refresh();
    assert.match(page.root.innerHTML, />47</, 'shown once the account says so');
    prefs = () => ({ spoilerFree: true });
    await page.refresh();
    assertNoScores(page.root.innerHTML, 'the account hides');
    // leaving and coming back forgets the choice: the cached answer is drawn hidden until it is read again
    prefs = () => new Promise(() => {});
    page.hide();
    page.show();
    assertNoScores(page.root.innerHTML, 'shown again before the read answers');
});

test('states: loading, the error with Try again, nothing followed (everyone chooses their own sports)', async () => {
    let front = () => { throw new Error('down'); };
    const b = browser({ request: async (m, url) => (url === '/sports/front' ? front() : url === '/sports/pages/preferences' ? { spoilerFree: false } : { sports: [] }) });
    const page = new b.context.window.SportsPage({ currentUser: { role: 'admin' }, navigateTo: (...a) => { page.went = a; } });
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    page.active = true; page.render();
    assert.match(page.root.innerHTML, /data-col="live"[\s\S]*?role="status">Loading…<[\s\S]*?rec-sk-card/, '#326: placeholders, not a spinner');
    await page.show();
    assert.match(page.root.querySelector('.sp-state').innerHTML, /role="alert"[\s\S]*Sport didn’t load[\s\S]*Try again/);
    front = () => answer({ sports: [], follows: [], rails: [], games: [] });
    await page.refresh();
    const empty = page.root.querySelector('.sp-state').innerHTML;
    assert.match(empty, /state-empty sp-empty[\s\S]*Follow a sport to start[\s\S]*btn-primary state-block-action" data-state-action>Choose your sport/);
    page.root.querySelector('.sp-state').querySelector('[data-state-action]');
    page.app.currentUser.role = 'viewer';
    page.render();
    assert.match(page.root.querySelector('.sp-state').innerHTML, /data-state-action>Choose your sport/, 'not only an admin');
});

test('a failed refresh keeps the page under the slim notice; no scores feed is said once', async () => {
    let fail = false;
    const front = answer({ scores: 'unavailable' });
    const b = browser({ request: async (m, url) => { if (url === '/sports/front' && fail) throw new Error('x'); return url === '/sports/front' ? front : { spoilerFree: false }; } });
    const page = new b.context.window.SportsPage({});
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    await page.show();
    assert.equal((page.root.innerHTML.match(/Scores aren’t available right now/g) || []).length, 1);
    assertNoScores(page.root.innerHTML, 'no scores feed');
    fail = true;
    await page.refresh();
    assert.match(page.root.innerHTML, /Couldn’t update. Showing what you had at [^<]+\.<button type="button" class="rec-pill" data-action="retry" data-key="retry">Try again/);
    assert.match(page.root.innerHTML, /Arsenal v Chelsea/, 'what was shown stays');
});

test('Record this game: the best channel\'s own airing, the usual padding, the game\'s id', async () => {
    const front = answer();
    const sent = [];
    const b = browser({ request: async (m, url) => (url === '/sports/front' ? front : { spoilerFree: false }),
        recordings: { schedule: async (d) => { sent.push(d); return { id: 1 }; } } });
    const page = new b.context.window.SportsPage({});
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    await page.show();
    await page.record('nxt');
    assert.deepEqual(JSON.parse(JSON.stringify(sent)), [{ sourceId: 1, channelItemId: '102', stableId: 's2', channelName: 'Stan Sport 2', title: 'Newcastle v Tottenham',
        programStart: NOW + 7200000, programEnd: NOW + 14400000, gameId: 'nxt' }]);
    assert.deepEqual(b.context.toasts.map(t => t[0]), ['Set to record: Newcastle v Tottenham.']);
});

test('the address: Sport is a page with places, so Back and the nav link reach its front page (app.js)', () => {
    const app = js('app.js');
    assert.match(app, /if \(controller\?\.opensRoot\) \{ controller\.openPath\(sub, historyMode\); return; \}/);
    const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
    assert.match(html, /<link rel="stylesheet" href="css\/sport\.css[^"]*">/);
    assert.match(html, /<script src="\/js\/pages\/SportView\.js[^"]*"><\/script>[\s\S]*<script src="\/js\/pages\/SportsPage\.js/);
});


test('read behind for Search: the games come without the page being shown, nothing is drawn or disclosed, and what is done here is told to Search', async () => {
    const told = [];
    const front = answer(), b = browser({ request: async (m, url) => (url === '/sports/front' ? front : { sports: [] }) });
    const page = new b.context.window.SportsPage({ pages: { search: { changed: async () => told.push('changed'), redraw: () => told.push('redraw') } } });
    const root = page.root = b.document.createElement('div');
    page.mayShow = true;
    await page.readBehind();
    assert.equal(page.hidden, true);
    assert.equal(page.mayShow, false, 'the scores wait for Sport\'s own answer');
    assert.equal(page.lookOfGame(page.game('ars')).teams.length, 2);
    page.front.games[0].events = [{ id: 'e7' }];
    assert.equal(page.cardOfEvent('e7').id, 'ars');
    assert.equal(page.cardOfEvent('nope'), null);
    assert.equal(root.innerHTML, '');
    told.length = 0;
    await page.refresh();
    page.render();
    assert.deepEqual(told, ['changed', 'redraw']);
});
