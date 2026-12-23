'use strict';
// #334 (D-67): a game played from Sport gives the player a list of the live games (games mode) in place of its channels:
// scores hidden as the Sport page hides them and while the game records, a row plays its game's preferred channel
// (channels[0]) with no picker, prev/next steps through the games, and a channel chosen elsewhere (the guide) ends it.
// The real ChannelList, SportView and SportsPage in a vm with the fake DOM.
// Since 23 Dec 2026 (Mark's web design) the list opens above the player's card: 72 px rows (sides with badges, names, stars and
// scores; the clock, red while live), rose recording marks, and the game being watched is on the card, not in the list.
// Rule 48: each part (followed, then the rest) follows the account's sport order.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { browser, answer, page, js, assertNoScores, NOW } = require('./helpers/sportWeb');
const { webSource } = require('./helpers/webSource');

function list({ front = answer(), prefs = { known: true, spoilerFree: false }, playing = true } = {}) {
    const b = browser({ request: async () => front });
    const played = [];
    let cl;
    // the player: it plays what it is given and says so (the lifecycle ChannelList.setPlaying follows)
    b.context.app = { player: { play: (ch) => { played.push(ch.id); cl.setPlaying(ch); } } };
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const ChannelList = vm.runInContext('ChannelList', b.context);
    cl = Object.create(ChannelList.prototype);
    cl.container = b.document.createElement('div');
    b.document.body.appendChild(cl.container);
    Object.assign(cl, { channels: [{ sourceId: 1, stableId: 's1', id: 'p1', name: 'Stan Sport 1' }, { sourceId: 1, stableId: 's9', id: 'p9', name: 'Other' }],
        favoriteKeys: new Set(), favoriteRows: [], categories: [], sources: [{ id: 1 }] });
    cl.startGames({ gameId: 'ars', front, prefs });
    if (playing) cl.setPlaying(cl.channels[0]); // Sport's Watch: the player plays the game's channel
    return { b, cl, front, played, ChannelList };
}
const rows = (html) => [...html.matchAll(/data-game-id="([^"]+)"/g)].map(m => m[1]);
const stop = (cl) => cl.endGames(false);
/** Another game played: the one before is a row again. */
const watch = (cl, id) => { cl.games.requested = { id, channel: { sourceId: 1, stableId: 's1', id: 'p1' } }; cl.games.gameId = null; cl.games.watching = null; cl.setPlaying(cl.channels[0]); };

test('games mode: the live games in place of the channels, followed first; the game watched is on the card, not listed', () => {
    const { cl } = list();
    const html = cl.container.innerHTML;
    assert.match(html, /^<div class="live-games">/);
    assert.doesNotMatch(html, /data-channel-row=/, 'no channel rows');
    assert.deepEqual(rows(html), ['pen', 'nfl', 'cri'], 'live games only (no result, no upcoming game), without the one watched');
    assert.equal(cl.shownGame().id, 'ars', 'which the card shows');
    watch(cl, 'nfl');
    assert.deepEqual(rows(cl.container.innerHTML), ['ars', 'pen', 'cri'], 'the followed one first');
    assert.match(cl.container.innerHTML, /class="gr-row fol" data-game-id="ars"/);
    assert.match(cl.container.innerHTML, /class="gr-row" data-game-id="pen"/);
    stop(cl);
});

test('rule 48: followed games first, then the rest, each in the account\'s sport order, then the feed\'s', () => {
    const front = answer();
    front.sports = [{ league: 'Cricket', sport: 'Cricket' }, { league: 'NFL', sport: 'American football' }, { league: 'EPL', sport: 'Football' }];
    const { cl } = list({ front });
    assert.deepEqual(rows(cl.container.innerHTML), ['cri', 'nfl', 'pen'], 'Cricket, NFL, Football');
    stop(cl);
});

test('a row: both names in full with their badge and score, then the clock, red; nothing it need not say', () => {
    const { cl } = list();
    const html = cl.container.innerHTML;
    const nfl = html.slice(html.indexOf('data-game-id="nfl"'), html.indexOf('data-game-id="cri"'));
    assert.match(nfl, /<span class="gr-n">Packers<\/span><span class="gr-sc pig-amount">71<\/span>/);
    assert.match(nfl, /<span class="gr-n">Bears<\/span><span class="gr-sc pig-amount">72<\/span>/);
    assert.equal((nfl.match(/class="gr-s"/g) || []).length, 2);
    assert.match(nfl, /<span class="gr-st"><span class="gr-1 live">Q2 5:00<\/span><\/span>/, 'the clock, red, and nothing under it');
    watch(cl, 'nfl');
    const ars = cl.container.innerHTML.slice(0, cl.container.innerHTML.indexOf('data-game-id="pen"'));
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
    front.games.find(g => g.id === 'nfl').recording = { scheduleId: 9, status: 'recording', ruleId: null };
    delete front.games.find(g => g.id === 'pen').scores; // the server dropped them
    const { cl } = list({ front });
    const html = cl.container.innerHTML;
    const nfl = html.slice(html.indexOf('data-game-id="nfl"'), html.indexOf('data-game-id="cri"'));
    assert.doesNotMatch(nfl, />71<|>72</, 'a recording game shows no score');
    assert.match(nfl, /<\/button><span class="gr-rec on" role="img" aria-label="Recording"><\/span><\/div>/, 'rule 14: the rose recording mark, top-right');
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
    assert.equal(rows(html)[0], 'f1', 'followed: first');
    assert.match(f1, /<span class="gr-n">Las Vegas Grand Prix · Race<\/span>/);
    assert.doesNotMatch(f1, /gr-sc/);
    assert.match(f1, /<span class="gr-1 live">Live<\/span>/);
    stop(cl);
});

test('a row clicked plays its game\'s channels[0] with no picker; the list stays in games mode, that game on the card', async () => {
    const front = answer();
    front.games.find(g => g.id === 'nfl').channels = [{ sourceId: 1, stableId: 's9', id: '109', name: 'Other' }, { sourceId: 1, stableId: 's1', id: '101', name: 'Stan Sport 1' }];
    const { cl, played } = list({ front });
    const row = { getAttribute: () => 'nfl' };
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? row : null) } }));
    await new Promise(r => setImmediate(r));
    assert.deepEqual(played, ['p9'], 'the game\'s first (preferred) channel, found again by its identity');
    assert.ok(cl.games, 'still in games mode');
    assert.equal(cl.games.gameId, 'nfl');
    assert.equal(cl.shownGame().id, 'nfl', 'on the card');
    assert.deepEqual(rows(cl.container.innerHTML), ['ars', 'pen', 'cri'], 'and the one before is a row');
    stop(cl);
});

test('previous/next step through the games; a channel chosen elsewhere (the guide) ends games mode', async () => {
    const { cl, played } = list();
    cl.step(1);
    await new Promise(r => setImmediate(r));
    assert.equal(cl.games.gameId, 'pen');
    cl.step(-1); cl.step(-1);
    await new Promise(r => setImmediate(r));
    assert.equal(cl.games.gameId, 'cri', 'round the start to the last game');
    assert.deepEqual(played, ['p1', 'p1', 'p1']);
    let drawn = 0;
    cl.render = () => { drawn++; };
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

test('every row is 72 px with a one-line name; a followed row tinted, never outlined; recording marks rose', () => {
    const front = answer();
    front.games.find(g => g.id === 'pen').recording = { scheduleId: 9, status: 'scheduled', ruleId: null };
    const { cl } = list({ front });
    const html = cl.container.innerHTML;
    assert.doesNotMatch(html, /gr-2/, 'a game that plays needs no words under its clock');
    assert.match(html, /data-game-id="pen">[\s\S]*?<span class="gr-rec" role="img" aria-label="Set to record"><\/span>/, 'set to record: the rose ring');
    const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public/css/sport.css'), 'utf8');
    const rule = (sel) => { const m = css.match(new RegExp(`\\.live-games ${sel.replace(/\./g, '\\.')} \\{([^}]*)\\}`)); return m ? m[1] : ''; };
    assert.match(rule('.gr-row'), /height: 72px/);
    assert.match(rule('.gr-n'), /white-space: nowrap/);
    assert.match(rule('.gr-n'), /text-overflow: ellipsis/);
    assert.match(rule('.gr-row.fol'), /background: var\(--color-follow-tint\)/);
    assert.doesNotMatch(rule('.gr-row.fol'), /border|outline/);
    assert.match(rule('.gr-1.live'), /color: var\(--color-error-text\)/);
    assert.match(rule('.gr-rec::after'), /border: 2\.5px solid var\(--color-accent\)/, 'a ring');
    assert.match(rule('.gr-rec.on::after'), /background: var\(--color-accent\)/, 'filled while recording');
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

test('Codex 6: a competition under way that no channel airs now is not red, not counted, not playable; it says why', () => {
    const front = answer();
    // the server's shape: live, the channel unavailable, no channels
    Object.assign(front.games.find(g => g.id === 'pen'), { status: 'live', availability: 'unavailable', channels: [] });
    // live, its channel airing later (a delayed broadcast)
    Object.assign(front.games.find(g => g.id === 'cri'), { channels: [{ sourceId: 1, stableId: 's2', id: '102', name: 'Stan Sport 2', start: NOW + 1800000, end: NOW + 9000000 }] });
    const { cl, b, played } = list({ front });
    const toasts = []; b.context.UI.toast = (m) => toasts.push(m);
    const html = cl.container.innerHTML;
    const row = (id) => { const at = html.indexOf(`data-game-id="${id}"`), n = html.indexOf('data-game-id=', at + 1); return html.slice(at, n < 0 ? undefined : n); };
    assert.equal(cl.otherGames().filter(g => cl.gameAiring(g)).length, 1, 'only one of them airs now: the button\'s count');
    assert.doesNotMatch(row('pen'), /gr-1 live/);
    assert.match(row('pen'), /<span class="gr-2">Channel unavailable<\/span>/);
    assert.match(row('pen'), /aria-label="Liverpool v Man City[^"]*, Channel unavailable" aria-disabled="true"/);
    assert.doesNotMatch(row('pen'), /aria-label="Play /);
    assert.doesNotMatch(row('cri'), /gr-1 live/);
    assert.match(row('cri'), /<span class="gr-2">Stan Sport 2 at [^<]+<\/span>/, 'upcoming: the channel and when');
    assert.match(row('nfl'), /gr-1 live/, 'one airing now is live');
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
    assert.deepEqual(rows(cl.container.innerHTML), ['cri', 'nfl', 'pen'], 'sportOrder, not sports[] (Football, NFL, Cricket)');
    stop(cl);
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
    assert.doesNotMatch(row('cri'), /gr-1 live/);
    assert.match(row('cri'), /aria-disabled="true"/);
    const boundary = timers.filter(t => t.ms > 1000 && t.ms < 120000).pop();
    assert.ok(boundary && Math.abs(boundary.ms - 60050) < 2000, `a redraw at the start: ${boundary && boundary.ms}`);
    // a click on the row as drawn (aria-disabled), after the airing began: it plays
    cl.games.received -= 61000;
    const btn = { getAttribute: (k) => (k === 'aria-disabled' ? 'true' : null) }, r = { getAttribute: () => 'cri' };
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? r : sel === '.gr-b' ? btn : null) } }));
    await new Promise(res => setImmediate(res));
    assert.deepEqual(played, ['p1'], 'the airing is checked when chosen, not taken from the drawn row');
    // and the boundary redraw, with no new feed, shows it live (as a row, once another game plays)
    watch(cl, 'ars');
    boundary.fn();
    assert.match(row('cri'), /gr-1 live/);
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
    const airing = () => cl.liveGames().filter(g => cl.gameAiring(g)).length;
    assert.equal(airing(), 4);
    fire(); // its start
    assert.ok(row('nxt'), 'airing now: listed although its cached status is still scheduled');
    assert.match(row('nxt'), /gr-1 live/);
    assert.match(row('nxt'), /aria-label="Play /);
    assert.equal(airing(), 5, 'and counted');
    fire(); // the game playing's airing ends
    assert.equal(cl.shownGame().id, 'ars', 'the game playing stays on the card');
    assert.equal(cl.gameAiring(cl.shownGame()), false, 'no longer live');
    assert.equal(airing(), 4, 'not counted');
    watch(cl, 'nfl');
    assert.match(row('ars'), /<span class="gr-2">Ended on your channels<\/span>/, 'and as a row it says why');
    assert.match(row('ars'), /aria-disabled="true"/);
    assert.doesNotMatch(row('ars'), /aria-label="Play |gr-1 live/, 'not offered as Play');
    stop(cl);
});

const rowOf = (cl, id) => { const h = cl.container.innerHTML, at = h.indexOf(`data-game-id="${id}"`); if (at < 0) return null; const n = h.indexOf('data-game-id=', at + 1); return h.slice(at, n < 0 ? undefined : n); };

test('Codex r3: the game watched follows the player: not on request, set when the channel plays, cleared on failure, decline and Stop', async () => {
    const { cl, b, played } = list({ playing: false });
    assert.equal(cl.games.gameId, null, 'Sport asked for it; nothing plays yet');
    cl.setPlaying(cl.channels[0]);
    assert.equal(cl.games.gameId, 'ars');
    cl.playEnded(); // a terminal failure
    assert.equal(cl.shownGame(), null, 'failed: not watched');
    assert.ok(rowOf(cl, 'ars'), 'a row like the others');
    // a game chosen, its takeover declined: the player never plays it
    b.context.app.player.play = (ch) => played.push(ch.id);
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? { getAttribute: () => 'nfl' } : null) } }));
    await new Promise(r => setImmediate(r));
    assert.equal(played.length, 1);
    assert.equal(cl.games.gameId, null, 'requested is not watching');
    cl.playEnded(); // declined
    assert.equal(cl.games.requested, null);
    cl.setPlaying(cl.channels[0]);
    assert.equal(cl.shownGame(), null, 'a channel playing after the decline is not that game');
    // played, then Stop
    cl.games.requested = { id: 'nfl', channel: { sourceId: 1, stableId: 's1', id: 'p1' } };
    cl.setPlaying(cl.channels[0]);
    assert.equal(cl.games.gameId, 'nfl');
    cl.setPlaying(null);
    assert.equal(cl.games.gameId, null, 'stopped');
    const player = webSource('js/components/VideoPlayer.js');
    assert.match(player, /abandonPlay\(\) \{\s*window\.app\?\.channelList\?\.playEnded\?\.\(\);/, 'a decline or cancel tells the list');
    assert.match(player, /showError\(message, \{ retry = false \} = \{\}\) \{[\s\S]{0,200}this\._retryGame = window\.app\?\.channelList\?\.playEnded\?\.\(\) \|\| null;/, 'a terminal failure too (kept for Try again, Codex r5)');
    stop(cl);
});

test('Codex r3: a refreshed feed that leaves out the game still playing keeps it on the card, from what was kept, never as live', () => {
    const { cl } = list();
    const next = answer(); next.games = next.games.filter(g => g.id !== 'ars');
    cl.games.front = next; cl.renderGames();
    const kept = cl.shownGame();
    assert.equal(kept.id, 'ars');
    assert.equal(kept.snapshot, true, 'the card shows no score or clock for it');
    assert.deepEqual(kept.competitors.map(c => c.name), ['Arsenal', 'Chelsea']);
    assert.equal(cl.gameAiring(kept), false, 'no live marker');
    assert.equal(rowOf(cl, 'ars'), null);
    cl.setPlaying(null); // a reconnect (Codex r4/r6): asked for again, its snapshot kept
    assert.equal(cl.shownGame().id, 'ars');
    cl.playEnded();
    assert.equal(cl.shownGame(), null, 'playback ended: the snapshot goes');
    assert.equal(rowOf(cl, 'ars'), null, 'and it is no row: the feed has no such game');
    stop(cl);
});

test('Codex r4: an automatic reconnect keeps the game watched; Stop does not', () => {
    const { cl } = list();
    assert.equal(cl.games.gameId, 'ars');
    cl.setPlaying(null); // the reconnect's stop
    assert.equal(cl.games.gameId, null, 'not watched while it reconnects');
    assert.equal(cl.shownGame().id, 'ars', 'still on the card');
    cl.setPlaying(cl.channels[0]); // the same channel plays again
    assert.equal(cl.games.gameId, 'ars', 'watched again');
    cl.playEnded(); // explicit Stop
    cl.setPlaying(cl.channels[0]);
    assert.equal(cl.shownGame(), null, 'after Stop the game is not pending');
    stop(cl);
});

test('Codex r4: the snapshot is taken when the game is chosen: a feed replaced before the stream confirms still shows it', async () => {
    const { cl, b } = list();
    b.context.app.player.play = () => {}; // the stream has not confirmed yet
    cl.container.listeners.click.forEach(fn => fn({ target: { closest: (sel) => (sel === '[data-game-id]' ? { getAttribute: () => 'nfl' } : null) } }));
    await new Promise(r => setImmediate(r));
    const next = answer(); next.games = next.games.filter(g => g.id !== 'nfl');
    cl.games.front = next; // the refresh lands between choosing and confirming
    cl.setPlaying(cl.channels[0]); // confirmed
    const nfl = cl.shownGame();
    assert.equal(nfl.id, 'nfl', 'on the card, from the snapshot taken when chosen');
    assert.equal(cl.games.gameId, 'nfl');
    assert.equal(nfl.snapshot, true);
    assert.equal(nfl.competitors[0].name, 'Packers');
    stop(cl);
});

test('Codex r4: previous / next pass over a game that cannot play to the next that can, wrapping once', async () => {
    const front = answer();
    front.games.find(g => g.id === 'pen').channels = []; // between ars and nfl, and unavailable
    const { cl, played, b } = list({ front });
    b.context.UI.toast = () => {};
    assert.deepEqual(Array.from(cl.liveGames(), g => g.id), ['ars', 'pen', 'nfl', 'cri']);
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
    assert.equal(cl.shownGame(), null);
    assert.equal(cl.resumeGame(ended, cl.channels[0]), true);
    assert.equal(cl.games.requested.id, 'ars');
    assert.equal(cl.games.gameId, null, 'pending, not Watching');
    cl.setPlaying(cl.channels[0]);
    assert.equal(cl.games.gameId, 'ars', 'Watching once it plays');
    assert.equal(cl.resumeGame(ended, cl.channels[1]), false, 'another channel: not that game');
    stop(cl);
});

test('Codex r6: a retried game the feed drops stays on the card while it buffers, and the step keys go on from it', async () => {
    const { cl, ChannelList, played } = list();
    const nfl = cl.games.front.games.find(g => g.id === 'nfl');
    cl.playEnded();
    cl.resumeGame({ id: 'nfl', channel: { sourceId: 1, stableId: 's1', id: 'p1' }, game: ChannelList.gameSnapshot(nfl) }, cl.channels[0]); // Try again
    const next = answer(); next.games = next.games.filter(g => g.id !== 'nfl');
    cl.games.front = next; cl.renderGames();
    assert.equal(cl.shownGame().id, 'nfl', 'still on the card while it buffers');
    assert.equal(cl.games.gameId, null, 'not yet watched');
    assert.equal(cl.gameAiring(cl.shownGame()), false);
    assert.deepEqual(rows(cl.container.innerHTML), ['ars', 'pen', 'cri']);
    cl.step(1); // the channel-down key
    await new Promise(r => setImmediate(r));
    assert.equal(played.pop(), 'p1');
    assert.equal(cl.games.gameId || (cl.games.requested && cl.games.requested.id), 'cri', 'the game after it, not the first');
    stop(cl);
});
