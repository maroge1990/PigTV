const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FakeEvent } = require('./helpers/fakeDom');

// #323 step 1: the web Sport front page on C-R (GET /api/sports/front), ported from the Apple apps (SportFrontTVPage on a
// computer, SportFrontPhonePage on a phone) to the mocks Mark approved on 14 Nov 2026. Rendered with the real modules.
// The rule that must hold (#192, #278): with scores hidden, no score, result or score-revealing word is anywhere in the
// markup, its attributes included; hidden is the OR of the account's choice (unknown or unread counts as hidden) and the
// answer's own spoilerFree.
const { browser, answer, NOW, team, assertNoScores, ctx, js, root } = require('./helpers/sportWeb');
const golden = JSON.parse(fs.readFileSync(path.join(root, 'test/golden/sports-front.json'), 'utf8'));


test('hidden is the OR of the account\'s choice and the answer\'s own switch; an unknown choice is hidden', () => {
    const { V } = browser();
    assert.equal(V.hidden({ known: true, preference: false, answer: false }), false, 'both say shown: shown');
    assert.equal(V.hidden({ known: false, preference: false, answer: false }), true, 'the choice not read yet');
    assert.equal(V.hidden({}), true, 'nothing known');
    assert.equal(V.hidden({ known: true, preference: true, answer: false }), true, 'the account hides');
    assert.equal(V.hidden({ known: true, preference: false, answer: true }), true, 'the answer hides');
    assert.equal(V.hidden({ known: true, preference: false, answer: false, page: true }), true, 'a parent page hides');
});

test('scores shown: the cards, the hero line and the phone rows carry them', () => {
    const { V } = browser();
    const front = answer();
    const desk = V.front(ctx(V, front));
    assert.match(desk, /<span class="xsc pig-amount"><span>47<\/span><\/span>/);
    assert.match(desk, /<span class="xsc pig-amount"><span>31<\/span><\/span>/);
    assert.match(desk, /<div class="line pig-amount">47–31 · Second half · 67&#39; · Stan Sport 1<\/div>/);
    assert.match(V.front(ctx(V, front, { heroId: 'nfl' })), /71–72 · Quarter 2 · 5:00 · Down 3 · 8 yards · Yard line 33/, 'the NFL hero\'s situation, shown');
    const phone = V.front(ctx(V, front, { phone: true }));
    assert.match(phone, /<span class="fscore pig-amount">47–31<\/span>/);
    assert.match(phone, /<span class="sc pig-amount">287\/6–312<\/span>/);
});

for (const phone of [false, true]) {
    test(`scores hidden (${phone ? 'phone' : 'computer'}): no score, result or revealing word anywhere in the markup or its attributes`, () => {
        const { V } = browser();
        const html = V.front(ctx(V, answer(), { hide: true, phone }));
        assertNoScores(html, phone ? 'phone' : 'computer');
        // rule 52: a hidden score is "–", never a figure
        assert.match(html, phone ? /<span class="fscore v pig-amount">v<\/span>/ : /<span class="xn">Arsenal<\/span>[\s\S]*?<span class="xsc pig-amount"><span>–<\/span><\/span>/, 'the score space is blank');
        // the hero follows a different follow, and the NFL hero: still nothing
        for (const heroId of ['nfl', 'pen', 'cri']) assertNoScores(V.front(ctx(V, answer(), { hide: true, phone, heroId })), `hero ${heroId}`);
    });
}

test('the answer\'s own spoilerFree hides even when the account reads shown (the page decides with both)', async () => {
    const front = answer({ spoilerFree: true });
    const b = browser({ request: async (m, url) => (url === '/sports/pages/preferences' ? { spoilerFree: false } : url === '/sports/front' ? front : { sports: [] }) });
    const page = new b.context.window.SportsPage({ currentUser: { role: 'admin' } });
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    await page.show();
    assertNoScores(page.root.innerHTML, 'answer spoilerFree');
    assert.match(page.root.innerHTML, /Scores hidden/);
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
    assert.match(page.root.innerHTML, /Scores shown/);
    prefs = () => ({ spoilerFree: true });
    await page.refresh();
    assertNoScores(page.root.innerHTML, 'the account hides');
    // leaving and coming back forgets the choice: the cached answer is drawn hidden until it is read again
    prefs = () => new Promise(() => {});
    page.hide();
    page.show();
    assertNoScores(page.root.innerHTML, 'shown again before the read answers');
});

test('the front page as drawn: the banner (hero, follows list), four sport sections of rows, "More sports" tiles (rule 48)', () => {
    const { V } = browser();
    const html = V.front(ctx(V, answer()));
    assert.match(html, /<section class="banner" aria-label="Arsenal v Chelsea">/);
    assert.match(html, /<div class="kicker live"><span class="dot" aria-hidden="true"><\/span><span>Live · Football · Premier League · Your team<\/span>/);
    assert.match(html, /<button type="button" class="pill primary" data-act="watch" data-id="ars" data-key="hero:watch">[\s\S]*?Watch<\/button><button type="button" class="pill" data-act="record-menu" aria-haspopup="menu"/);
    assert.equal((html.match(/pill primary/g) || []).length, 1, 'one rose button');
    assert.match(html, /<span class="up">Following<\/span> · your order, playing now on top/);
    assert.match(html, /class="brow sel" data-act="follow" data-index="0"[^>]*aria-current="true">[\s\S]*?<span class="t">Arsenal<\/span><span class="tr live">Live · v Chelsea<\/span>/);
    assert.match(html, /<span class="t">Collingwood<\/span><span class="tr">Nothing in 3 days<\/span>/);
    assert.match(html, /<div class="fsecs"><section class="fsec" aria-label="Football"><h3 class="sec-title"><span class="fsec-h"><span class="s">Football<\/span><span class="lv"><span class="dot" aria-hidden="true"><\/span>2 live<\/span>/);
    assert.equal((html.match(/<section class="fsec" /g) || []).length, 4, 'four sections');
    assert.match(html, /<div class="xrow fol live"><button type="button" class="xb" data-act="game" data-id="ars"/, 'your team: the pink tint (S4)');
    assert.match(html, /<div class="xrow live"><button type="button" class="xb" data-act="game" data-id="pen"/);
    assert.match(html, /<span class="xn">Arsenal<\/span><span class="star" aria-hidden="true">★<\/span><span class="visually-hidden">Your team, <\/span>/, 'S4: the star after the name');
    assert.match(html, /<img class="badge" src="\/api\/logo\/ars" alt=""/);
    assert.match(html, /<span class="rdot will" role="img" aria-label="Set to record"><\/span>/, '#310: the record mark, with its words');
    assert.match(html, /<span class="xk">Las Vegas Grand Prix<\/span><span class="xs"><span class="lbadge lg-f1" aria-hidden="true">F1<\/span><span class="xn">Race<\/span><span class="star"/, 'a session row: its event, session, star');
    assert.match(html, /<section class="xmore" aria-label="More sports"><h3 class="sec-title">More sports<\/h3><div class="xtiles"><span class="xtile lg-afl"><span class="s">Australian football<\/span><\/span><\/div><\/section>/);
    assert.doesNotMatch(html, /Also in your sports|data-rail=/);
});

test('the phone front page: the follows carousel with its dots, then a card of rows per sport', () => {
    const { V } = browser();
    const html = V.front(ctx(V, answer(), { phone: true }));
    assert.match(html, /<div class="carousel" data-carousel="follows" aria-label="Your follows">/);
    assert.match(html, /<div class="kicker k live"><span class="dot" aria-hidden="true"><\/span><span>Live · Premier League<\/span>/);
    assert.match(html, /<div class="fline">Nothing in the next three days<\/div>/, 'a follow with nothing on');
    assert.match(html, /<div class="dots" aria-hidden="true"><i class="on"><\/i><i><\/i><i><\/i><span>1 of 3 follows<\/span><\/div>/);
    assert.match(html, /<section class="grp" aria-label="Football">[\s\S]*?<div class="rows"><button type="button" class="row" data-act="game" data-id="ars"/);
    assert.match(html, /<span class="lv"><span class="dot" aria-hidden="true"><\/span>2nd half 67&#39;<\/span>/, 'S1: the dot and the clock, no LIVE');
    assert.doesNotMatch(html, /class="banner"/);
});

test('every server string is escaped, and only same-server logo-cache paths are drawn', () => {
    const { V } = browser();
    const front = answer();
    front.games[0].competitors[1] = team('<img src=x onerror=alert(1)>', 'https://provider.example/logo.png');
    front.games[0].title = '"><script>x</script>';
    front.follows[2].name = '<b>bold</b>';
    const html = V.front(ctx(V, front)) + V.front(ctx(V, front, { phone: true }));
    assert.doesNotMatch(html, /<img src=x|<script>|<b>bold/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.doesNotMatch(html, /provider\.example/, 'a provider address never reaches the page');
    assert.equal(V.logo('/api/logo/../secret'), null);
    assert.equal(V.logo('/api/logo/a?size=1'), null);
});

test('the hero: kept while its game is under way, a follow gone live takes it, a flip in the list wins', () => {
    const { V } = browser();
    const a = answer();
    assert.equal(V.resolveHero({ current: null, front: a }), 'ars', 'the server\'s hero');
    const b = answer({ hero: { reason: 'league-live', followIndex: null, gameId: 'nfl' } });
    assert.equal(V.resolveHero({ current: 'ars', front: b }), 'ars', 'kept while under way');
    assert.equal(V.resolveHero({ current: 'ars', front: b, selectedFollow: 1 }), 'f1', 'a flip to a follow');
    const before = answer(); before.follows[1].state = 'next';
    const after = answer(); after.follows[1].state = 'live';
    assert.deepEqual(V.followsGoneLive(before, after), [1]);
    assert.equal(V.resolveHero({ current: 'ars', front: after, wentLive: [1] }), 'f1', 'a follow gone live takes it');
    assert.equal(V.heroFollowIndex(a, 'f1', null), 1);
    // Server 1085 (Codex R1): a Test at stumps no longer holds the hero against the server's pick; Tea still does
    const stumps = answer({ hero: { reason: 'league-live', followIndex: null, gameId: 'nfl' } });
    Object.assign(stumps.games.find(g => g.id === 'ars'), { status: 'break', breakLabel: 'Stumps', format: 'test' });
    assert.equal(V.resolveHero({ current: 'ars', front: stumps }), 'nfl', 'the server\'s pick at stumps');
    assert.equal(V.resolveHero({ current: 'ars', front: stumps, pinned: 'ars' }), 'ars', 'a pin still wins');
    stumps.games.find(g => g.id === 'ars').breakLabel = 'Tea';
    assert.equal(V.resolveHero({ current: 'ars', front: stumps }), 'ars', 'a break inside the day still holds');
    // Codex 1086 check: the same rule lets a follow chosen in the list go when its Test reaches stumps (SportsPage.apply)
    assert.equal(V.holdsHero({ status: 'break', breakLabel: 'Tea', format: 'test' }), true);
    assert.equal(V.holdsHero({ status: 'break', breakLabel: 'Stumps', format: 'test' }), false);
    assert.equal(V.holdsHero({ status: 'break', breakLabel: 'Stumps', format: 't20' }), true, 'only a multi-day match');
});

test('states: loading, the error with Try again, nothing followed (everyone chooses their own sports)', async () => {
    let front = () => { throw new Error('down'); };
    const b = browser({ request: async (m, url) => (url === '/sports/front' ? front() : url === '/sports/pages/preferences' ? { spoilerFree: false } : { sports: [] }) });
    const page = new b.context.window.SportsPage({ currentUser: { role: 'admin' }, navigateTo: (...a) => { page.went = a; } });
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    page.active = true; page.render();
    assert.match(page.root.innerHTML, /<div class="sp-ph" role="status" aria-busy="true" data-ph="front">/, '#326: placeholders, not a spinner');
    await page.show();
    assert.match(page.root.querySelector('.sp-state').innerHTML, /role="alert"[\s\S]*Sport didn’t load[\s\S]*Try again/);
    front = () => answer({ sports: [], follows: [], rails: [], games: [] });
    await page.refresh();
    assert.match(page.root.innerHTML, /<h2>Sport<\/h2>/);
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
    assert.equal((page.root.innerHTML.match(/The scores feed isn’t available right now/g) || []).length, 1);
    assertNoScores(page.root.innerHTML, 'no scores feed');
    fail = true;
    await page.refresh();
    assert.match(page.root.innerHTML, /Couldn’t update. Showing what you had at [^<]+\.<\/span><button type="button" class="btn btn-secondary btn-sm" data-act="retry">Try again/);
    assert.match(page.root.innerHTML, /Arsenal v Chelsea/, 'what was shown stays');
});

test('pressing a card: Watch while its channel airs it; the hero\'s Watch plays the channel found by identity; a game\'s menu', async () => {
    const front = answer();
    const b = browser({ request: async (m, url) => (url === '/sports/front' ? front : { spoilerFree: false }) });
    const played = [];
    const app = { currentUser: { role: 'admin' }, navigateTo: (p) => played.push(['nav', p]),
        channelList: { channels: [{ sourceId: 1, stableId: 's1', id: 'pos_9', name: 'Stan Sport 1' }], loadSources: async () => {}, loadChannels: async () => {},
            selectChannel: async (d) => played.push(['play', d.sourceId, d.channelId]) },
        openPlayer: async (load) => { played.push(['nav', 'live']); await load(); return true; } };
    const page = new b.context.window.SportsPage(app);
    page.root = b.document.createElement('div'); b.document.body.appendChild(page.root); page.wire(page.root);
    await page.show();
    page.received = Date.now() - 0; page.front.now = NOW;
    await page.act('game', { getAttribute: () => 'ars' });
    assert.deepEqual(played, [['nav', 'live'], ['play', 1, 'pos_9']], 'by its stable identity, never a stored position');
    const anchor = b.document.createElement('button'); b.document.body.appendChild(anchor);
    page.openMenu(page.game('nxt'), anchor);
    const menu = b.document.body.querySelector('.sp-menu');
    assert.ok(menu, 'a game to come opens its menu');
    assert.equal(menu.getAttribute('role'), 'menu');
    assert.match(menu.innerHTML, /<div class="mh"><b>Newcastle v Tottenham<\/b><span>Stan Sport 2 · /);
    assert.match(menu.innerHTML, /data-act="remind" data-id="nxt">[\s\S]*?<b>Remind me<\/b>/);
    assert.match(menu.innerHTML, /<div class="ms" aria-hidden="true">Record<\/div><button type="button" class="mi" role="menuitem" tabindex="-1" data-act="change-recording" data-id="nxt">/, 'set to record already: Change recording (#323 step 5)');
    menu.dispatchEvent(new FakeEvent('keydown', { key: 'Escape' }));
    assert.equal(b.document.body.querySelector('.sp-menu'), null, 'Escape closes it');
    assert.equal(b.document.activeElement, anchor, 'focus goes back to the card');
    page.openMenu(page.game('nxt'), anchor);
    const outside = b.document.createElement('div'); b.document.body.appendChild(outside);
    outside.dispatchEvent(new FakeEvent('pointerdown'));
    assert.equal(b.document.body.querySelector('.sp-menu'), null, 'a click outside closes it (the old Sport dialog\'s test, #323)');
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

test('the golden C-R answer renders in both layouts, hidden and shown', () => {
    const { V } = browser();
    for (const phone of [false, true]) for (const hide of [false, true]) {
        const html = V.front({ front: golden, hide, now: golden.now, labels: {}, phone, heroId: golden.hero.gameId, followIndex: 0 });
        assert.match(html, /Packers/);
        if (hide) assert.doesNotMatch(html, /7–3|>7<|>3<|Down 3/); else assert.match(html, /7–3/);
    }
});
