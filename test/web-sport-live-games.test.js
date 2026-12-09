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

function list({ front = answer(), prefs = { known: true, spoilerFree: false }, playing = true } = {}) {
    const b = browser({ request: async () => front });
    const played = [];
    let cl;
    // the player: it plays what it is given and says so (the lifecycle ChannelList.setPlaying follows)
    b.context.app = { player: { play: (ch) => { played.push(ch.id); cl.setPlaying(ch); } } };
    vm.runInContext(js('components/ChannelList.js'), b.context);
    const ChannelList = vm.runInContext('ChannelList', b.context);
    cl = Object.create(ChannelList.prototype);
    const sw = b.document.createElement('div'); sw.id = 'channel-mode-switch'; sw.hidden = true; b.document.body.appendChild(sw);
    cl.container = b.document.createElement('div');
    b.document.body.appendChild(cl.container);
    Object.assign(cl, { channels: [{ sourceId: 1, stableId: 's1', id: 'p1', name: 'Stan Sport 1' }, { sourceId: 1, stableId: 's9', id: 'p9', name: 'Other' }],
        favoriteKeys: new Set(), favoriteRows: [], renderedChannels: [], categories: [], collapsedGroups: new Set(), sources: [{ id: 1 }],
        searchInput: { value: '' }, observer: { observe() {} } });
    cl.startGames({ gameId: 'ars', front, prefs });
    if (playing) cl.setPlaying(cl.channels[0]); // Sport's Watch: the player plays the game's channel
    return { b, cl, front, played, ChannelList };
}
const rows = (html) => [...html.matchAll(/data-game-id="([^"]+)"/g)].map(m => m[1]);
const stop = (cl) => cl.endGames(false);

test('games mode replaces the channel list with the live games, followed first, the game playing said, not selected', () => {
    const { cl, b } = list();
    const html = cl.container.innerHTML;
    assert.match(html, /class="channel-list-content live-games"/);
    assert.doesNotMatch(html, /gr-tabs/, 'the switch is outside the list (Codex 3)');
    assert.match(b.document.getElementById('channel-mode-switch').innerHTML, /<div class="gr-tabs" role="group" aria-label="Show"><button type="button" class="gr-tab" id="gr-tab-channels" data-gr-tab="channels" aria-pressed="false">Channels<\/button><button type="button" class="gr-tab is-selected" id="gr-tab-games" data-gr-tab="games" aria-pressed="true">Live games<\/button><\/div>/, 'the pills');
    assert.match(html, /<h2 class="live-games-head"><b>Live games<\/b><span> · <span class="pig-amount">4<\/span> live<\/span><\/h2>/, 'the heading counts the live games');
    assert.doesNotMatch(html, /data-channel-id=/, 'no channel rows');
    assert.deepEqual(rows(html), ['ars', 'pen', 'nfl', 'cri'], 'live games only (no result, no upcoming game), the followed one first');
    assert.match(html, /class="gr-row fol" data-game-id="ars"><button type="button" class="gr-b" id="gr-game-ars" data-gr-game="ars" aria-label="[^"]*" aria-current="true">/, 'the game playing: aria-current, no selected style');
    assert.doesNotMatch(html, /\bactive\b/, 'rule 26: no selected row');
    assert.match(html, /class="gr-row" data-game-id="pen"/);
    assert.match(html.slice(html.indexOf('data-game-id="ars"'), html.indexOf('data-game-id="pen"')), /<span class="gr-2">EPL · Watching<\/span>/);
    stop(cl);
});

test('the Channels pill shows the channel list; the games session goes on (Codex 5)', () => {
    const { cl, b } = list();
    let drawn = 0;
    cl.render = () => { drawn++; };
    const tab = { getAttribute: (k) => (k === 'data-gr-tab' ? 'channels' : null) };
    b.document.getElementById('channel-mode-switch').listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-gr-tab]' ? tab : null) } }));
    assert.ok(cl.games, 'the session stays');
    assert.equal(cl.games.view, 'channels');
    assert.equal(drawn, 1);
    stop(cl);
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
    Object.assign(front.games.find(g => g.id === 'f1'), { status: 'live', start: NOW - 600000,
        channels: [{ sourceId: 1, stableId: 's1', id: '101', name: 'Stan Sport 1', start: NOW - 600000, end: NOW + 3600000 }] });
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
    assert.match(cl.container.innerHTML, /data-game-id="nfl"><button type="button" class="gr-b"[^>]* aria-label="[^"]*" aria-current="true">/);
    assert.doesNotMatch(cl.container.innerHTML, /data-game-id="ars"><button [^>]*aria-current/);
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

test('Codex 5: the switch stays in both views; keyboard focus follows the tab and the game across redraws and a refresh', () => {
    const { cl, b } = list();
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    const doc = b.document;
    const sw = doc.getElementById('channel-mode-switch');
    const click = (el) => sw.listeners.click.forEach(fn => fn({ target: el }));
    const tab = (v) => sw.querySelector(`[data-gr-tab="${v}"]`);
    tab('channels').focus();
    click(tab('channels'));
    assert.ok(cl.games, 'the games session goes on');
    assert.equal(cl.games.view, 'channels');
    assert.ok(!sw.hidden, 'the channels view keeps the switch');
    assert.ok(tab('channels').classList.contains('is-selected') && !tab('games').classList.contains('is-selected'), 'Channels shown');
    assert.deepEqual([tab('channels').getAttribute('aria-pressed'), tab('games').getAttribute('aria-pressed')], ['true', 'false']);
    assert.equal(doc.activeElement, tab('channels'), 'focus stays on the Channels pill after the redraw');
    tab('games').focus();
    click(tab('games'));
    assert.equal(cl.games.view, 'games');
    assert.ok(cl.container.querySelector('[data-gr-game="ars"]'), 'back to the games');
    assert.equal(doc.activeElement, tab('games'), 'focus on the Live games pill');
    // a game focused, then the minute refresh redraws the list in another order: the same game keeps focus
    cl.container.querySelector('[data-gr-game="pen"]').focus();
    const next = answer(); next.games.reverse();
    cl.games.front = next; cl.renderGames();
    assert.equal(doc.activeElement && doc.activeElement.getAttribute('data-gr-game'), 'pen');
    // that game gone: the row now at its place
    const gone = answer(); gone.games = gone.games.filter(g => g.id !== 'pen');
    const at = [...cl.container.querySelectorAll('[data-gr-game]')].indexOf(doc.activeElement);
    cl.games.front = gone; cl.renderGames();
    const ids = [...cl.container.querySelectorAll('[data-gr-game]')].map(x => x.getAttribute('data-gr-game'));
    assert.equal(doc.activeElement.getAttribute('data-gr-game'), ids[Math.min(at, ids.length - 1)]);
    stop(cl);
});

test('Codex 6: a competition under way that no channel airs now has no red dot, no count, no Play; it says why', () => {
    const front = answer();
    // the server's shape: live, the channel unavailable, no channels
    Object.assign(front.games.find(g => g.id === 'pen'), { status: 'live', availability: 'unavailable', channels: [] });
    // live, its channel airing later (a delayed broadcast)
    Object.assign(front.games.find(g => g.id === 'cri'), { channels: [{ sourceId: 1, stableId: 's2', id: '102', name: 'Stan Sport 2', start: NOW + 1800000, end: NOW + 9000000 }] });
    const { cl, b, played } = list({ front });
    const toasts = []; b.context.UI.toast = (m) => toasts.push(m);
    const html = cl.container.innerHTML;
    const row = (id) => { const at = html.indexOf(`data-game-id="${id}"`), n = html.indexOf('data-game-id=', at + 1); return html.slice(at, n < 0 ? undefined : n); };
    assert.match(html, /<b>Live games<\/b><span> · <span class="pig-amount">2<\/span> live<\/span>/, 'only the two that air now count');
    assert.doesNotMatch(row('pen'), /live-dot|gr-1 live/);
    assert.match(row('pen'), /<span class="gr-2">EPL · Channel unavailable<\/span>/);
    assert.match(row('pen'), /aria-label="Liverpool v Man City[^"]*, Channel unavailable" aria-disabled="true"/);
    assert.doesNotMatch(row('pen'), /aria-label="Play /);
    assert.doesNotMatch(row('cri'), /live-dot/);
    assert.match(row('cri'), /<span class="gr-2">Cricket · Stan Sport 2 at [^<]+<\/span>/, 'upcoming: the channel and when');
    assert.match(row('nfl'), /live-dot/, 'one airing now keeps its dot');
    // a click on it: says so, plays nothing, the row stays
    const btn = { getAttribute: (k) => (k === 'aria-disabled' ? 'true' : null) }, r = { getAttribute: () => 'pen' };
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? r : sel === '.gr-b' ? btn : null) } }));
    assert.deepEqual(played, []);
    assert.match(toasts[0], /Liverpool v Man City isn’t on air on your channels now\./);
    assert.ok(!cl.games.dropped.has('pen'));
    stop(cl);
});

test('Codex 7: a Record rule waiting for the guide (recordWhenListed, the front feed\'s shape) is a rose ring that says so', () => {
    const front = answer();
    front.games.find(g => g.id === 'pen').recordWhenListed = { ruleId: 7 };
    const { cl } = list({ front });
    const html = cl.container.innerHTML;
    const pen = html.slice(html.indexOf('data-game-id="pen"'), html.indexOf('data-game-id=', html.indexOf('data-game-id="pen"') + 1));
    assert.match(pen, /<span class="gr-rec wait" role="img" aria-label="Records when it’s listed"><\/span>/);
    assert.match(pen, /aria-label="Play Liverpool v Man City, 58 to 59, Records when it’s listed, /, 'said in the row too; scores not hidden');
    const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public/css/sport.css'), 'utf8');
    assert.match(css, /\.live-games \.gr-rec\.wait::after \{ border-style: dashed; \}/, 'the rose ring, dashed as on Sport');
    stop(cl);
});

test('Codex 8: the games follow the answer\'s sportOrder when it differs from the sports tiles\' order', () => {
    const front = answer();
    front.sportOrder = ['Cricket', 'American football', 'Football', 'Motorsport'];
    const { cl } = list({ front });
    assert.deepEqual(rows(cl.container.innerHTML), ['ars', 'cri', 'nfl', 'pen'], 'sportOrder, not sports[] (Football, NFL, Cricket)');
    stop(cl);
});

test('Codex 3 (sign-off): the switch is outside the list, so the empty and error states keep it and the keyboard goes back', async () => {
    const { cl, b } = list();
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    const doc = b.document, sw = doc.getElementById('channel-mode-switch');
    const click = (el) => sw.listeners.click.forEach(fn => fn({ target: el }));
    const tab = (v) => sw.querySelector(`[data-gr-tab="${v}"]`);
    // empty: no channels to show
    cl.channels = [];
    tab('channels').focus(); click(tab('channels'));
    assert.match(cl.container.innerHTML, /state-empty|No channels/);
    assert.ok(!sw.hidden && tab('games'), 'the switch stays over the empty state');
    tab('games').focus(); click(tab('games'));
    assert.equal(cl.games.view, 'games');
    assert.equal(doc.activeElement, tab('games'), 'focus stays on the pill');
    assert.ok(cl.container.querySelector('[data-gr-game="ars"]'), 'the games again');
    // error: the channel list could not be loaded
    tab('channels').focus(); click(tab('channels'));
    Object.assign(cl, { sourceSelect: { value: '' }, loadFavorites: async () => {} });
    b.context.API.library = { categories: async () => { throw new Error('down'); }, allChannels: async () => [] };
    await cl.loadChannels();
    assert.match(cl.container.innerHTML, /could not be loaded/);
    assert.ok(!sw.hidden && tab('games'), 'the switch stays over the error state');
    tab('games').focus(); click(tab('games'));
    assert.equal(cl.games.view, 'games');
    assert.equal(doc.activeElement, tab('games'));
    stop(cl);
    assert.ok(sw.hidden, 'games mode over: the switch goes');
});

test('Codex 4 (sign-off): rows redraw at a known airing start with the feed down, and a click checks the airing at that moment', async () => {
    const front = answer();
    // live, its channel airing a minute from now
    Object.assign(front.games.find(g => g.id === 'cri'), { channels: [{ sourceId: 1, stableId: 's1', id: '101', name: 'Stan Sport 1', start: NOW + 60000, end: NOW + 7200000 }] });
    const { cl, b, played } = list({ front });
    b.context.API.request = async () => { throw new Error('feed unavailable'); };
    const timers = [];
    b.context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const row = (id) => { const h = cl.container.innerHTML, at = h.indexOf(`data-game-id="${id}"`), n = h.indexOf('data-game-id=', at + 1); return h.slice(at, n < 0 ? undefined : n); };
    cl.renderGames();
    assert.doesNotMatch(row('cri'), /live-dot/);
    assert.match(row('cri'), /aria-disabled="true"/);
    const boundary = timers.filter(t => t.ms > 1000 && t.ms < 120000).pop();
    assert.ok(boundary && Math.abs(boundary.ms - 60050) < 2000, `a redraw at the start: ${boundary && boundary.ms}`);
    // a click on the row as drawn (aria-disabled), after the airing began: it plays
    cl.games.received -= 61000;
    const btn = { getAttribute: (k) => (k === 'aria-disabled' ? 'true' : null) }, r = { getAttribute: () => 'cri' };
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? r : sel === '.gr-b' ? btn : null) } }));
    await new Promise(res => setImmediate(res));
    assert.deepEqual(played, ['p1'], 'the airing is checked when chosen, not taken from the drawn row');
    // and the boundary redraw, with no new feed, shows it live
    boundary.fn();
    assert.match(row('cri'), /live-dot/);
    assert.doesNotMatch(row('cri'), /aria-disabled/);
    stop(cl);
});

test('Codex r2: one airing snapshot: a game whose airing starts is listed and playable; the game playing whose airing ended says so, not Play (Sport unavailable)', () => {
    const front = answer();
    // scheduled, not flagged on air: its channel starts airing it in a minute
    Object.assign(front.games.find(g => g.id === 'nxt'), { start: NOW + 60000, recording: null,
        channels: [{ sourceId: 1, stableId: 's9', id: '109', name: 'Other', start: NOW + 60000, end: NOW + 7200000 }] });
    // the game playing: its airing ends in two minutes
    front.games.find(g => g.id === 'ars').channels = [{ sourceId: 1, stableId: 's1', id: '101', name: 'Stan Sport 1', start: NOW - 3600000, end: NOW + 120000 }];
    const { cl, b } = list({ front });
    b.context.API.request = async () => { throw new Error('Sport unavailable'); };
    const timers = [];
    b.context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    const html = () => cl.container.innerHTML;
    const row = (id) => { const h = html(), at = h.indexOf(`data-game-id="${id}"`); if (at < 0) return null; const n = h.indexOf('data-game-id=', at + 1); return h.slice(at, n < 0 ? undefined : n); };
    const fire = () => { const t = timers.filter(x => x.ms > 1000 && x.ms < 600000).pop(); timers.length = 0; cl.games.received -= t.ms; t.fn(); };
    cl.renderGames();
    assert.equal(row('nxt'), null, 'not airing yet: not listed');
    assert.match(html(), /<span class="pig-amount">4<\/span> live/);
    fire(); // its start
    assert.ok(row('nxt'), 'airing now: listed although its cached status is still scheduled');
    assert.match(row('nxt'), /live-dot/);
    assert.match(row('nxt'), /aria-label="Play /);
    assert.match(html(), /<span class="pig-amount">5<\/span> live/, 'and counted');
    fire(); // the game playing's airing ends
    assert.ok(row('ars'), 'the game playing stays listed');
    assert.match(row('ars'), /aria-current="true"/, 'still said to be the one watched');
    assert.match(row('ars'), /<span class="gr-2">EPL · Watching · Ended on your channels<\/span>/);
    assert.match(row('ars'), /aria-disabled="true"/);
    assert.doesNotMatch(row('ars'), /aria-label="Play /, 'not offered as Play');
    assert.doesNotMatch(row('ars'), /live-dot/);
    assert.match(html(), /<span class="pig-amount">4<\/span> live/, 'not counted');
    stop(cl);
});

test('Codex r2: an accepted game choice closes the phone drawer and its scrim; a refused one leaves them open', async () => {
    const front = answer();
    front.games.find(g => g.id === 'pen').channels = [];
    const { cl, b, played } = list({ front });
    const sidebar = b.document.createElement('aside'); sidebar.id = 'channel-sidebar'; sidebar.className = 'channel-sidebar active';
    const scrim = b.document.createElement('div'); scrim.id = 'channel-sidebar-overlay'; scrim.className = 'active';
    b.document.body.appendChild(sidebar); b.document.body.appendChild(scrim);
    b.context.UI.toast = () => {};
    const click = (id) => cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? { getAttribute: () => id } : null) } }));
    click('pen');
    await new Promise(r => setImmediate(r));
    assert.deepEqual(played, []);
    assert.ok(sidebar.classList.contains('active') && scrim.classList.contains('active'), 'refused: the drawer stays open');
    click('nfl');
    await new Promise(r => setImmediate(r));
    assert.equal(played.length, 1);
    assert.ok(!sidebar.classList.contains('active') && !scrim.classList.contains('active'), 'accepted: drawer and scrim closed');
    stop(cl);
});

const rowOf = (cl, id) => { const h = cl.container.innerHTML, at = h.indexOf(`data-game-id="${id}"`); if (at < 0) return null; const n = h.indexOf('data-game-id=', at + 1); return h.slice(at, n < 0 ? undefined : n); };

test('Codex r3: Watching follows the player: not on request, set when the channel plays, cleared on failure, decline and Stop', async () => {
    const { cl, b, played } = list({ playing: false });
    assert.doesNotMatch(rowOf(cl, 'ars'), /aria-current|Watching/, 'Sport asked for it; nothing plays yet');
    cl.setPlaying(cl.channels[0]);
    assert.match(rowOf(cl, 'ars'), /aria-current="true"/);
    assert.match(rowOf(cl, 'ars'), /EPL · Watching/);
    cl.playEnded(); // a terminal failure
    assert.doesNotMatch(rowOf(cl, 'ars'), /aria-current|Watching/, 'failed: not watched');
    // a game chosen, its takeover declined: the player never plays it
    b.context.app.player.play = (ch) => played.push(ch.id);
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? { getAttribute: () => 'nfl' } : null) } }));
    await new Promise(r => setImmediate(r));
    assert.equal(played.length, 1);
    assert.doesNotMatch(rowOf(cl, 'nfl'), /aria-current|Watching/, 'requested is not watching');
    cl.playEnded(); // declined
    assert.equal(cl.games.requested, null);
    cl.setPlaying(cl.channels[0]);
    assert.doesNotMatch(cl.container.innerHTML, /aria-current/, 'a channel playing after the decline is not that game');
    // played, then Stop
    cl.games.requested = { id: 'nfl', channel: { sourceId: 1, stableId: 's1', id: 'p1' } };
    cl.setPlaying(cl.channels[0]);
    assert.match(rowOf(cl, 'nfl'), /aria-current="true"/);
    cl.setPlaying(null);
    assert.doesNotMatch(cl.container.innerHTML, /aria-current|Watching/, 'stopped');
    const player = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public/js/components/VideoPlayer.js'), 'utf8');
    assert.match(player, /abandonPlay\(\) \{\s*window\.app\?\.channelList\?\.playEnded\?\.\(\);/, 'a decline or cancel tells the list');
    assert.match(player, /showError\(message, \{ retry = false \} = \{\}\) \{[\s\S]{0,200}this\._retryGame = window\.app\?\.channelList\?\.playEnded\?\.\(\) \|\| null;/, 'a terminal failure too (kept for Try again, Codex r5)');
    stop(cl);
});

test('Codex r3: a refreshed feed that leaves out the game still playing keeps its row: disabled, no scores, no live marker', () => {
    const { cl } = list();
    assert.match(rowOf(cl, 'ars'), /aria-current="true"/);
    const next = answer(); next.games = next.games.filter(g => g.id !== 'ars');
    cl.games.front = next; cl.renderGames();
    const ars = rowOf(cl, 'ars');
    assert.ok(ars, 'still listed');
    assert.match(ars, /aria-current="true"/);
    assert.match(ars, /aria-disabled="true"/);
    assert.match(ars, /<span class="gr-n">Arsenal<\/span>/);
    assert.doesNotMatch(ars, /gr-sc pig-amount">\d/, 'no cached scores');
    assert.doesNotMatch(ars, /live-dot|gr-1 live/, 'no live marker');
    assert.match(ars, /Watching · Not in the latest scores/);
    cl.setPlaying(null); // a reconnect (Codex r4/r6): asked for again, its snapshot kept, no longer Watching
    assert.doesNotMatch(rowOf(cl, 'ars'), /aria-current|Watching/);
    cl.playEnded();
    assert.equal(rowOf(cl, 'ars'), null, 'playback ended: the snapshot goes');
    stop(cl);
});

test('Codex r3: a Channels source filter does not strand Live games: channels resolve in the whole enabled library; draw and click agree', async () => {
    const front = answer();
    front.games.find(g => g.id === 'pen').channels = [{ sourceId: 3, stableId: 'z1', id: '301', name: 'Elsewhere', start: NOW - 3600000, end: NOW + 3600000 }];
    const { cl, played, b } = list({ front });
    const toasts = []; b.context.UI.toast = (m) => toasts.push(m);
    // the Channels view filtered to another source: only "Other" shows; the library has both
    cl.libraryChannels = cl.channels.slice();
    cl.channels = cl.channels.filter(c => c.id === 'p9');
    cl.renderGames();
    assert.match(rowOf(cl, 'nfl'), /aria-label="Play /, 'its channel is in the library');
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? { getAttribute: () => 'nfl' } : null) } }));
    await new Promise(r => setImmediate(r));
    assert.deepEqual(played.slice(-1), ['p1'], 'and it plays');
    // a channel in no enabled source: drawn disabled, and the click agrees
    assert.match(rowOf(cl, 'pen'), /aria-disabled="true"/);
    assert.match(rowOf(cl, 'pen'), /EPL · Not in your channel list/);
    const before = played.length;
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? { getAttribute: () => 'pen' } : null) } }));
    await new Promise(r => setImmediate(r));
    assert.equal(played.length, before);
    assert.match(toasts.pop(), /isn’t on air on your channels now/);
    // loadChannels keeps the whole enabled library beside the filtered list
    Object.assign(cl, { sourceSelect: { value: 'src:2' }, sources: [{ id: 1, enabled: true, type: 'xtream' }, { id: 2, enabled: true, type: 'm3u' }], loadFavorites: async () => {} });
    b.context.API.library = { categories: async () => [], allChannels: async () => [{ id: 'a', sourceId: 1, stableId: 's1', name: 'A', category: 'x' }, { id: 'b', sourceId: 2, stableId: 's2', name: 'B', category: 'y' }] };
    cl.render = () => {};
    await cl.loadChannels();
    assert.deepEqual(cl.channels.map(c => c.id), ['b']);
    assert.deepEqual(cl.libraryChannels.map(c => c.id), ['a', 'b']);
    stop(cl);
});

test('Codex r4: an automatic reconnect keeps the game watched; Stop does not', () => {
    const { cl } = list();
    assert.match(rowOf(cl, 'ars'), /aria-current="true"/);
    cl.setPlaying(null); // the reconnect's stop
    assert.doesNotMatch(rowOf(cl, 'ars'), /aria-current/, 'not watched while it reconnects');
    cl.setPlaying(cl.channels[0]); // the same channel plays again
    assert.match(rowOf(cl, 'ars'), /aria-current="true"/, 'watched again');
    cl.playEnded(); // explicit Stop
    cl.setPlaying(cl.channels[0]);
    assert.doesNotMatch(cl.container.innerHTML, /aria-current/, 'after Stop the game is not pending');
    stop(cl);
});

test('Codex r4: the snapshot is taken when the game is chosen: a feed replaced before the stream confirms still lists it', async () => {
    const { cl, b } = list();
    b.context.app.player.play = () => {}; // the stream has not confirmed yet
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? { getAttribute: () => 'nfl' } : null) } }));
    await new Promise(r => setImmediate(r));
    const next = answer(); next.games = next.games.filter(g => g.id !== 'nfl');
    cl.games.front = next; // the refresh lands between choosing and confirming
    cl.setPlaying(cl.channels[0]); // confirmed
    const nfl = rowOf(cl, 'nfl');
    assert.ok(nfl, 'listed from the snapshot taken when chosen');
    assert.match(nfl, /aria-current="true"/);
    assert.match(nfl, /<span class="gr-n">Packers<\/span>/);
    assert.doesNotMatch(nfl, /gr-sc pig-amount">\d|live-dot/);
    stop(cl);
});

test('Codex r4: previous / next pass over a game that cannot play to the next that can, wrapping once', async () => {
    const front = answer();
    front.games.find(g => g.id === 'pen').channels = []; // between ars and nfl, and unavailable
    const { cl, played, b } = list({ front });
    b.context.UI.toast = () => {};
    assert.deepEqual([...cl.container.innerHTML.matchAll(/data-game-id="([^"]+)"/g)].map(m => m[1]), ['ars', 'pen', 'nfl', 'cri']);
    cl.stepGame(1);
    await new Promise(r => setImmediate(r));
    assert.equal(cl.games.gameId, 'nfl', 'past pen to nfl');
    cl.stepGame(-1);
    await new Promise(r => setImmediate(r));
    assert.equal(cl.games.gameId, 'ars', 'back past pen to ars');
    cl.stepGame(-1);
    await new Promise(r => setImmediate(r));
    assert.equal(cl.games.gameId, 'cri', 'wrapping to the end');
    assert.ok(played.length >= 3);
    stop(cl);
});

test('Codex r5: a failed game is pending again on Try again, and Watching once it plays', () => {
    const { cl } = list();
    const ended = cl.playEnded(); // a terminal failure
    assert.equal(ended.id, 'ars');
    assert.doesNotMatch(cl.container.innerHTML, /aria-current/);
    assert.equal(cl.resumeGame(ended, cl.channels[0]), true);
    assert.equal(cl.games.requested.id, 'ars');
    assert.doesNotMatch(cl.container.innerHTML, /aria-current/, 'pending, not Watching');
    cl.setPlaying(cl.channels[0]);
    assert.match(rowOf(cl, 'ars'), /aria-current="true"/, 'Watching once it plays');
    assert.equal(cl.resumeGame(ended, cl.channels[1]), false, 'another channel: not that game');
    stop(cl);
});

test('Codex r5: hiding a channel takes it out of the library Live games plays from (a cached sports answer), and Undo puts it back', async () => {
    const { cl, b } = list();
    cl.libraryChannels = cl.channels.slice();
    cl.sourceSelect = { value: '' };
    let undo;
    b.context.API.channels = { hide: async () => {}, show: async () => {} };
    b.context.UI.toast = (m, o) => { if (o && o.action) undo = o.action.run; };
    const ars = cl.games.front.games.find(g => g.id === 'ars');
    assert.equal(cl.gameAiring(ars), true);
    await cl.hideChannel(1, 'p1');
    assert.equal(cl.gameAiring(ars), false, 'hidden: the game cannot tune it');
    assert.equal(cl.libraryChannels.some(c => c.id === 'p1'), false);
    await undo();
    assert.equal(cl.gameAiring(ars), true, 'Undo: it can again');
    assert.deepEqual(cl.libraryChannels.map(c => c.id), ['p1', 'p9']);
    stop(cl);
});

test('Codex r6: a retried game the feed drops stays listed while it buffers (not tunable, not Watching), and the step keys go on from it', async () => {
    const { cl, ChannelList, played } = list();
    const nfl = cl.games.front.games.find(g => g.id === 'nfl');
    cl.playEnded();
    cl.resumeGame({ id: 'nfl', channel: { sourceId: 1, stableId: 's1', id: 'p1' }, game: ChannelList.gameSnapshot(nfl) }, cl.channels[0]); // Try again
    const next = answer(); next.games = next.games.filter(g => g.id !== 'nfl');
    cl.games.front = next; cl.renderGames();
    const row = rowOf(cl, 'nfl');
    assert.ok(row, 'still listed while it buffers');
    assert.match(row, /aria-disabled="true"/);
    assert.doesNotMatch(row, /aria-current|Watching|live-dot|gr-1 live/);
    assert.deepEqual(rows(cl.container.innerHTML), ['ars', 'pen', 'nfl', 'cri']);
    cl.selectNextChannel(); // the channel-down key
    await new Promise(r => setImmediate(r));
    assert.equal(played.pop(), 'p1');
    assert.equal(cl.games.gameId || (cl.games.requested && cl.games.requested.id), 'cri', 'the game after it, not the first');
    stop(cl);
});
