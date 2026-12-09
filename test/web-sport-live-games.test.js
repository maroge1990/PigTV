'use strict';
// #334 (D-67): a game played from Sport turns Live TV's sidebar into a list of the live games (games mode): score bugs
// in the channel list's rows, scores hidden as the Sport page hides them and while the game records, a row plays its
// game's preferred channel (channels[0]) with no picker, prev/next steps through the games, and a channel chosen
// elsewhere (the guide) ends it. The real ChannelList, SportView and SportsPage in a vm with the fake DOM.
// D-85 (Q7 C, rule 47): the rows are the Sport row design, no longer the channel list's look: Channels / Live games
// pills, a "Live games · N live" heading, 92 px rows (sides with badges, names, stars and scores; a status column with the
// red dot and clock, then "League · channel"), the follow tint, rose recording marks and no selected row. Rule 48: each
// part (followed, then the rest) follows the account's sport order.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { browser, answer, page, js, assertNoScores, NOW } = require('./helpers/sportWeb');

function list({ front = answer(), prefs = { known: true, spoilerFree: false } } = {}) {
    const b = browser({ request: async () => front });
    const played = [];
    b.context.app = { player: { play: (ch) => played.push(ch.id) } };
    vm.runInContext(js('components/ChannelList.js'), b.context);
    const ChannelList = vm.runInContext('ChannelList', b.context);
    const cl = Object.create(ChannelList.prototype);
    cl.container = b.document.createElement('div');
    b.document.body.appendChild(cl.container);
    Object.assign(cl, { channels: [{ sourceId: 1, stableId: 's1', id: 'p1', name: 'Stan Sport 1' }, { sourceId: 1, stableId: 's9', id: 'p9', name: 'Other' }],
        favoriteKeys: new Set(), favoriteRows: [], renderedChannels: [], categories: [], collapsedGroups: new Set(), sources: [{ id: 1 }],
        searchInput: { value: '' }, observer: { observe() {} } });
    cl.startGames({ gameId: 'ars', front, prefs });
    return { b, cl, front, played, ChannelList };
}
const rows = (html) => [...html.matchAll(/data-game-id="([^"]+)"/g)].map(m => m[1]);
const stop = (cl) => cl.endGames(false);

test('games mode replaces the channel list with the live games, followed first, the game playing said, not selected', () => {
    const { cl } = list();
    const html = cl.container.innerHTML;
    assert.match(html, /class="channel-list-content live-games"/);
    assert.match(html, /<div class="gr-tabs" role="group" aria-label="Show"><button type="button" class="gr-tab" data-gr-tab="channels">Channels<\/button><button type="button" class="gr-tab is-selected" aria-pressed="true">Live games<\/button><\/div>/, 'the pills');
    assert.match(html, /<h2 class="live-games-head"><b>Live games<\/b><span> · <span class="pig-amount">4<\/span> live<\/span><\/h2>/, 'the heading counts the live games');
    assert.doesNotMatch(html, /data-channel-id=/, 'no channel rows');
    assert.deepEqual(rows(html), ['ars', 'pen', 'nfl', 'cri'], 'live games only (no result, no upcoming game), the followed one first');
    assert.match(html, /class="gr-row fol" data-game-id="ars"><button type="button" class="gr-b" aria-label="[^"]*" aria-current="true">/, 'the game playing: aria-current, no selected style');
    assert.doesNotMatch(html, /\bactive\b/, 'rule 26: no selected row');
    assert.match(html, /class="gr-row" data-game-id="pen"/);
    assert.match(html.slice(html.indexOf('data-game-id="ars"'), html.indexOf('data-game-id="pen"')), /<span class="gr-2">EPL · Watching<\/span>/);
    stop(cl);
});

test('the Channels pill goes back to the channel list', () => {
    const { cl } = list();
    let drawn = 0;
    cl.render = () => { drawn++; };
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-gr-tab="channels"]' ? {} : null) } }));
    assert.equal(cl.games, null);
    assert.equal(drawn, 1);
});

test('rule 48: followed games first, then the rest, each in the account\'s sport order, then the feed\'s', () => {
    const front = answer();
    front.sports = [{ league: 'Cricket', sport: 'Cricket' }, { league: 'NFL', sport: 'American football' }, { league: 'EPL', sport: 'Football' }];
    const { cl } = list({ front });
    assert.deepEqual(rows(cl.container.innerHTML), ['ars', 'cri', 'nfl', 'pen'], 'Arsenal (followed), then Cricket, NFL, Football');
    stop(cl);
});

test('a row: both names in full with their badge and score, then the red dot and clock, then league and channel', () => {
    const { cl } = list();
    const html = cl.container.innerHTML;
    const nfl = html.slice(html.indexOf('data-game-id="nfl"'), html.indexOf('data-game-id="cri"'));
    assert.match(nfl, /<span class="gr-n">Packers<\/span><span class="gr-sc pig-amount">71<\/span>/);
    assert.match(nfl, /<span class="gr-n">Bears<\/span><span class="gr-sc pig-amount">72<\/span>/);
    assert.equal((nfl.match(/class="gr-s"/g) || []).length, 2);
    assert.match(nfl, /<span class="gr-st"><span class="gr-1 live"><span class="live-dot" aria-hidden="true"><\/span>Q2 5:00<\/span><span class="gr-2">NFL · [^<]+<\/span><\/span>/, 'S1: the red dot and clock, then league and channel');
    const ars = html.slice(html.indexOf('data-game-id="ars"'), html.indexOf('data-game-id="pen"'));
    assert.match(ars, /<span class="gr-n">Arsenal<\/span><span class="star" aria-hidden="true">★<\/span><span class="visually-hidden">Your team, <\/span><span class="gr-sc pig-amount">47</, 'S4: a star right after the followed name');
    assert.doesNotMatch(ars.slice(ars.indexOf('gr-n">Chelsea')), /class="star"/, 'not after the other side');
    stop(cl);
});

test('scores hidden: the account\'s choice unknown or hidden, the answer spoiler-free, a game recording, scores dropped', () => {
    for (const prefs of [{ known: false, spoilerFree: false }, { known: true, spoilerFree: true }]) {
        const { cl } = list({ prefs });
        assertNoScores(cl.container.innerHTML, JSON.stringify(prefs));
        stop(cl);
    }
    const { cl: free } = list({ front: answer({ spoilerFree: true }) });
    assertNoScores(free.container.innerHTML, 'spoilerFree answer');
    stop(free);

    const front = answer();
    front.games.find(g => g.id === 'ars').recording = { scheduleId: 9, status: 'recording', ruleId: null };
    delete front.games.find(g => g.id === 'pen').scores; // the server dropped them
    const { cl } = list({ front });
    const html = cl.container.innerHTML;
    const ars = html.slice(html.indexOf('data-game-id="ars"'), html.indexOf('data-game-id="pen"'));
    assert.doesNotMatch(ars, />47<|>31</, 'a recording game shows no score');
    assert.match(ars, /<\/button><span class="gr-rec on" role="img" aria-label="Recording"><\/span><\/div>/, 'rule 14: the rose recording mark, top-right');
    const pen = html.slice(html.indexOf('data-game-id="pen"'), html.indexOf('data-game-id="nfl"'));
    assert.match(pen, /<span class="gr-sc pig-amount"><\/span>/, 'no score from the server: an empty score column');
    assert.doesNotMatch(pen, /gr-rec/);
    stop(cl);
});

test('a game without two competitors (F1) shows its title and clock, no score', () => {
    const front = answer();
    Object.assign(front.games.find(g => g.id === 'f1'), { status: 'live', start: Date.now() - 600000 });
    const { cl } = list({ front });
    const html = cl.container.innerHTML;
    const at = html.indexOf('data-game-id="f1"'), f1 = html.slice(at, html.indexOf('data-game-id=', at + 1));
    assert.deepEqual(rows(html).slice(0, 2), ['ars', 'f1'], 'both followed: first, in the feed\'s order');
    assert.match(f1, /<span class="gr-n">Las Vegas Grand Prix · Race<\/span>/);
    assert.doesNotMatch(f1, /gr-sc/);
    assert.match(f1, /<span class="gr-1 live"><span class="live-dot" aria-hidden="true"><\/span>Live<\/span>/);
    stop(cl);
});

test('a row clicked plays its game\'s channels[0] with no picker; the list stays in games mode, that game marked', async () => {
    const front = answer();
    front.games.find(g => g.id === 'nfl').channels = [{ sourceId: 1, stableId: 's9', id: '109', name: 'Other' }, { sourceId: 1, stableId: 's1', id: '101', name: 'Stan Sport 1' }];
    const { cl, played } = list({ front });
    const row = { getAttribute: () => 'nfl' };
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? row : null) } }));
    await new Promise(r => setImmediate(r));
    assert.deepEqual(played, ['p9'], 'the game\'s first (preferred) channel, found again by its identity');
    assert.ok(cl.games, 'still in games mode');
    assert.equal(cl.games.gameId, 'nfl');
    assert.match(cl.container.innerHTML, /data-game-id="nfl"><button type="button" class="gr-b" aria-label="[^"]*" aria-current="true">/);
    assert.doesNotMatch(cl.container.innerHTML, /data-game-id="ars"><button type="button" class="gr-b" aria-label="[^"]*" aria-current/);
    stop(cl);
});

test('previous/next step through the games; a channel chosen elsewhere (the guide) ends games mode', async () => {
    const { cl, played } = list();
    cl.selectNextChannel();
    await new Promise(r => setImmediate(r));
    assert.equal(cl.games.gameId, 'pen');
    cl.selectPrevChannel(); cl.selectPrevChannel();
    await new Promise(r => setImmediate(r));
    assert.equal(cl.games.gameId, 'cri', 'round the start to the last game');
    assert.deepEqual(played, ['p1', 'p1', 'p1']);
    let drawn = 0;
    cl.render = () => { drawn++; };
    await cl.selectChannel({ sourceId: 1, channelId: 'p9' }, { play: false }); // the Resume offer: no change
    assert.ok(cl.games);
    await cl.selectChannel({ sourceId: 1, channelId: 'p9' }).catch(() => {});
    assert.equal(cl.games, null, 'the guide\'s choice is a channel: back to the channel list');
    assert.ok(drawn >= 1, 'the channels drawn again');
});

test('Sport\'s Watch starts games mode on that game and selects its channel as the game\'s', async () => {
    const f = answer();
    const b = browser({ request: async (m, url) => (url === '/sports/front' ? f : url === '/sports/pages/preferences' ? { spoilerFree: false } : {}) });
    const calls = [];
    const app = { navigateTo() {}, setLocation() {},
        channelList: { channels: [{ sourceId: 1, stableId: 's1', id: 'p1' }], loadSources: async () => {}, loadChannels: async () => {},
            startGames: (o) => calls.push(['start', o.gameId, o.front === f, o.prefs.known, o.prefs.spoilerFree]),
            selectChannel: async (d, o) => calls.push(['select', d.channelId, o && o.game]) } };
    const p = page(b, app);
    await p.show('');
    p.received = Date.now(); p.front.now = NOW;
    await p.watch('nfl');
    assert.deepEqual(calls, [['start', 'nfl', true, true, false], ['select', 'p1', 'nfl']]);
});

test('a long score keeps to its column: cricket\'s overs and AFL\'s goals.behinds move out, as on the Sport cards (#326)', () => {
    const front = answer();
    front.games.find(g => g.id === 'cri').scores = ['245/6 (45.2)', '180/3 (31.4 ov)'];
    front.games.find(g => g.id === 'nfl').scores = ['9.6 (60)', '7.8 (50)'];
    const { cl } = list({ front });
    const html = cl.container.innerHTML;
    const cri = html.slice(html.indexOf('data-game-id="cri"'));
    assert.match(cri, /class="gr-sc pig-amount">245\/6<\/span>/);
    assert.match(cri, /class="gr-sc pig-amount">180\/3<\/span>/);
    assert.match(html, /class="gr-sc pig-amount">60<\/span>/);
    assert.match(html, /class="gr-sc pig-amount">50<\/span>/);
    assert.doesNotMatch(html, /class="gr-sc pig-amount">[^<]*\(/, 'no bracketed detail in the score column');
    assert.match(cri, /aria-label="Play Australia v South Africa, 245\/6 \(45\.2\) to 180\/3 \(31\.4 ov\)/, 'a screen reader hears the whole score');
    stop(cl);
});

test('rule 47: every row is 92 px, a two-line status column, a one-line name; a followed row tinted, never outlined', () => {
    const front = answer();
    Object.assign(front.games.find(g => g.id === 'f1'), { status: 'live', start: Date.now() - 600000 });
    front.games.find(g => g.id === 'pen').recording = { scheduleId: 9, status: 'scheduled', ruleId: null };
    const { cl } = list({ front });
    const html = cl.container.innerHTML;
    for (const id of rows(html)) {
        const at = html.indexOf(`data-game-id="${id}"`), next = html.indexOf('data-game-id=', at + 1);
        const row = html.slice(at, next < 0 ? undefined : next);
        assert.equal((row.match(/<span class="gr-(1|2)[ "]/g) || []).length, 2, `${id}: the clock line and the league line`);
    }
    assert.match(html, /data-game-id="pen">[\s\S]*?<span class="gr-rec" role="img" aria-label="Set to record"><\/span>/, 'set to record: the rose ring');
    const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public/css/sport.css'), 'utf8');
    const rule = (sel) => { const m = css.match(new RegExp(`\\.live-games ${sel.replace(/\./g, '\\.')} \\{([^}]*)\\}`)); return m ? m[1] : ''; };
    assert.match(rule('.gr-row'), /height: 92px/);
    assert.match(rule('.gr-n'), /white-space: nowrap/);
    assert.match(rule('.gr-n'), /text-overflow: ellipsis/);
    assert.match(rule('.gr-row.fol'), /background: var\(--color-follow-tint\)/);
    assert.doesNotMatch(rule('.gr-row.fol'), /border|outline/);
    assert.match(rule('.gr-1.live'), /color: var\(--color-error-text\)/);
    assert.match(rule('.gr-rec::after'), /border: 2\.5px solid var\(--color-accent\)/, 'a ring');
    assert.match(rule('.gr-rec.on::after'), /background: var\(--color-accent\)/, 'filled while recording');
    assert.match(rule('.gr-tab.is-selected'), /background: var\(--color-accent-dim\)/, 'the selected pill is the rose tint');
    stop(cl);
});

test('a row whose channel no longer airs the game: nothing switches, the notice says so, and the row goes', async () => {
    const front = answer();
    const nfl = front.games.find(g => g.id === 'nfl');
    nfl.channels = [{ sourceId: 1, stableId: 's9', id: '109', name: 'Other', start: NOW - 4 * 3600000, end: NOW - 600000 }]; // ended 10 min ago
    const { cl, played, b } = list({ front });
    assert.ok(rows(cl.container.innerHTML).includes('nfl'));
    assert.equal(await cl.playGame('nfl'), false);
    assert.deepEqual(played, [], 'nothing plays');
    assert.equal(cl.games.gameId, 'ars', 'the game playing stays the current one');
    assert.equal(b.context.toasts.at(-1)[0], 'Packers v Bears isn’t on air now.');
    assert.ok(!rows(cl.container.innerHTML).includes('nfl'), 'the row is dropped');
    assert.equal(await cl.playGame('pen'), true, 'a game still on air plays');
    stop(cl);
});
