'use strict';
// #353 (Codex, #347's third sign-off): which recording a Sport card names, and which airings Record can choose.
// 1. [high] annotateRecordings matched a schedule by channel and by its guide-moved `program_end`, whatever game it named:
//    an unrelated programme overrunning into the game's later airing became the card's recording, so More options padded
//    it in place of scheduling the airing chosen, and Change recording edited or cancelled it.
// 2. [medium] a game's `channels` hold each channel once: a Test's day two on day one's channel never reached the picker.
//    The card's `slots` (C-R, additive) list every airing; More options records the one chosen.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { createStore } = require('../server/services/sportsDashboardStore.mts');
const dashboard = require('../server/services/sportsDashboard.mts');
const { annotateRecordings } = require('../server/services/sportFront.mts');
const { browser, answer, NOW, page, stepTo, pressIn } = require('./helpers/sportWeb');

const H = 3600000;
const databases = [];
after(() => databases.forEach(db => db.close()));

/** The web page on a front answer `f`, with the schedules `rows` listed; every request recorded. */
async function harness(f, rows = []) {
    const calls = [];
    const b = browser({ request: async (m, url, body) => {
        calls.push([m, url, body]);
        if (url === '/recordings/scheduled') return rows;
        return url === '/sports/front' ? f : url === '/sports/pages/preferences' ? { spoilerFree: false } : {};
    }, recordings: { schedule: async (d) => { calls.push(['schedule', d]); return {}; } } });
    const p = page(b, { setLocation() {}, navigateTo() {} });
    await p.show('');
    const el = (act, attrs = {}) => { const n = b.document.createElement('button'); n.setAttribute('data-act', act);
        for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
        b.document.body.querySelector('dialog .ui-dialog-body').appendChild(n); return n; };
    const save = async () => { b.document.body.querySelector('dialog [data-act="r-save"]').click(); await new Promise(setImmediate); await new Promise(setImmediate); };
    const choose = (id, v) => stepTo(b, p, id, v);
    const body = () => b.document.body.querySelector('dialog .ui-dialog-body')?.innerHTML || '';
    // #358: the record window's Channel page (opened, read, then Back)
    const channels = () => { pressIn(b, { 'data-act': 'r-screen', 'data-to': 'channel' }); const html = body(); pressIn(b, { 'data-act': 'r-screen', 'data-to': 'main' }); return html; };
    return { b, p, calls, el, save, choose, body, channels };
}

// The game airs first on Stan Sport 2 (A), then again later on Kayo 5 (B).
const START = NOW + 2 * H;
const A = { sourceId: 1, stableId: 's2', id: '102', name: 'Stan Sport 2', start: START, end: START + 2 * H };
const B = { sourceId: 2, stableId: 'k5', id: '505', name: 'Kayo 5', start: START + 3 * H, end: START + 5 * H };
// An unrelated programme on B, made for its guide slot (during the game's airing on A, never B's), since overrunning
// into B's airing by the guide; and another game's recording on A during the airing.
const unrelated = { id: 9, title: 'The News Hour', status: 'scheduled', rule_id: null, gameId: null, source_id: 2, channel_item_id: '505',
    channel_stable_id: 'k5', channel_name: 'Kayo 5', program_start: START + H, program_end: START + 4 * H, program_end_original: START + 2.5 * H,
    pre_buffer_min: 2, post_buffer_min: 15 };
const otherGame = { id: 11, title: 'Arsenal v Chelsea', status: 'scheduled', rule_id: null, gameId: 'espn:soccer/eng.1:2', source_id: 1,
    channel_item_id: '102', channel_stable_id: 's2', channel_name: 'Stan Sport 2', program_start: START, program_end: START + 2 * H,
    program_end_original: null, pre_buffer_min: 2, post_buffer_min: 15 };
const cardOf = () => ({ id: 'nxt', channels: [{ ...A }, { ...B }], events: [{ id: 'e1', start: A.start, end: A.end }, { id: 'e2', start: B.start, end: B.end }] });

test('#353: a card never names a schedule of another game, nor one overlapping its airing only through a guide-moved end', () => {
    const card = cardOf();
    annotateRecordings([card], [unrelated, otherGame]);
    assert.equal(card.recording, undefined);
    // what still is the card's: an untagged schedule of its own guide slot on B; one naming this game, kept to its end
    const own = cardOf();
    annotateRecordings([own], [unrelated, otherGame, { ...unrelated, id: 12, title: 'Newcastle v Tottenham', program_start: B.start,
        program_end: B.end, program_end_original: null }]);
    assert.equal(own.recording?.scheduleId, 12);
    const linked = cardOf();
    annotateRecordings([linked], [unrelated, { ...otherGame, id: 13, gameId: 'nxt', program_end: START + 3 * H, program_end_original: START + 2 * H }]);
    assert.equal(linked.recording?.scheduleId, 13, 'a schedule naming this game comes first');
});

test('#353: the annotated card through the web: Record, not Change recording; More options schedules the airing chosen, the unrelated one untouched', async () => {
    const f = answer();
    const nxt = f.games.find(g => g.id === 'nxt');
    delete nxt.recording;
    Object.assign(nxt, cardOf(), { start: START });
    annotateRecordings([nxt], [unrelated, otherGame]);
    const h = await harness(f, [unrelated]);
    h.p.openMenu(h.p.game('nxt'), (() => { const n = h.b.document.createElement('button'); h.b.document.body.appendChild(n); return n; })());
    const menu = h.b.document.body.querySelector('.sp-menu').innerHTML;
    assert.match(menu, /data-act="record" data-id="nxt"/, 'Record this game');
    assert.doesNotMatch(menu, /change-recording/, 'no Change recording of another programme');
    h.p.closeMenu();
    // More options on A, Finish late 30: a new schedule of A, never a PUT (or DELETE) of the unrelated programme
    h.p.act('record-options', { getAttribute: (k) => ({ 'data-id': 'nxt' })[k] ?? null });
    assert.match(h.channels(), /aria-checked="true" data-act="r-on" data-index="0"/, 'A chosen');
    h.choose('sp-rec-post', '30');
    await h.save();
    assert.equal(h.calls.filter(c => c[0] === 'PUT' || c[0] === 'DELETE').length, 0);
    const made = h.calls.filter(c => c[0] === 'schedule').map(c => c[1]);
    assert.equal(made.length, 1);
    assert.deepEqual([made[0].channelItemId, made[0].programStart, made[0].programEnd, made[0].postBufferMin], ['102', A.start, A.end, 30]);
});

// 2: a Test on Fox Cricket both days, the real dashboard projection.
function testMatchCard(now, at = now) {
    const db = new Database(':memory:'); databases.push(db);
    const s = createStore(db);
    const id = 'espn:cricket/1:9';
    s.ingest([{ id, league: 'Cricket', format: 'test', start: now + H, end: null, title: 'Australia v India', session: null, circuit: null,
        competitors: [{ id: '1', name: 'Australia', aliases: ['Australia', 'AUS'], logo: null }, { id: '2', name: 'India', aliases: ['India', 'IND'], logo: null }],
        snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } }], now - 100000);
    const day = (i, start, end) => ({ id: `ev${i}`, league: 'Cricket', title: 'Australia v India - 1st Test', kind: 'event', start, end, live: false,
        channels: [{ sourceId: 1, id: 'pos_7', stableId: 's7', name: 'Fox Cricket', quality: 'HD', start, end }] });
    const events = [day(1, now + H, now + 8 * H), day(2, now + 25 * H, now + 32 * H)];
    return dashboard.buildDashboard(s, { now: at, userId: '1', timezone: 'Etc/GMT', events, channelTimes: true, upcomingHours: 72 })
        .games.find(g => g.id === id);
}

test('#353: a Test on one channel both days: `channels` as before (once), `slots` both days', () => {
    const card = testMatchCard(NOW);
    assert.deepEqual(card.channels.map(c => [c.stableId, c.start, c.end]), [['s7', NOW + H, NOW + 8 * H]], '`channels` unchanged');
    assert.deepEqual(card.slots.map(c => [c.stableId, c.start, c.end]), [['s7', NOW + H, NOW + 8 * H], ['s7', NOW + 25 * H, NOW + 32 * H]]);
    assert.deepEqual(Object.keys(card.slots[1]).sort(), Object.keys(card.channels[0]).sort(), 'a slot is C-I\'s channel shape');
    // a day-two recording (naming no game) is the card's
    annotateRecordings([card], [{ id: 5, title: 'Australia v India', status: 'scheduled', rule_id: null, gameId: null, source_id: 1,
        channel_item_id: 'pos_7', channel_stable_id: 's7', program_start: NOW + 25 * H, program_end: NOW + 32 * H }]);
    assert.equal(card.recording?.scheduleId, 5);
    // day one over: one airing left, no `slots`
    const one = testMatchCard(NOW, NOW + 9 * H);
    assert.equal(one.slots, undefined);
});

test('#353: More options offers the Test\'s day two on the same channel, and choosing it records day two', async () => {
    const f = answer();
    const card = testMatchCard(NOW);
    f.games.push({ ...card, sport: 'Cricket' });
    f.rails[0].gameIds.push(card.id);
    const h = await harness(f);
    h.p.act('record-options', { getAttribute: (k) => ({ 'data-id': card.id })[k] ?? null });
    assert.match(h.channels(), /data-act="r-on" data-index="1"/, 'day two is a choice');
    h.el('r-on', { 'data-index': '1' }).click();
    await h.save();
    const made = h.calls.filter(c => c[0] === 'schedule').map(c => c[1]);
    assert.equal(made.length, 1);
    assert.deepEqual([made[0].channelItemId, made[0].programStart, made[0].programEnd, made[0].gameId], ['pos_7', NOW + 25 * H, NOW + 32 * H, card.id]);
});

test('#353: in More options a channel row on two airings shows each chip\'s day and time, so the two days differ', async () => {
    const f = answer();
    const card = testMatchCard(NOW);
    f.games.push({ ...card, sport: 'Cricket' });
    f.rails[0].gameIds.push(card.id);
    const h = await harness(f);
    h.p.act('record-options', { getAttribute: (k) => ({ 'data-id': card.id })[k] ?? null });
    const notes = [...h.channels().matchAll(
/class="qb[^"]*qchip[^"]*"[^>]*data-act="r-on"[^>]*>[\s\S]*?<small class="pig-amount">([^<]+)<\/small>/g)].map(m => m[1]);
    const UI = h.b.context.window.UI, at = (ms) => `${UI.date(ms).split(' ')[0]} ${UI.clock(ms)}`;
    assert.deepEqual(notes, [at(NOW + H), at(NOW + 25 * H)].map(t => h.b.context.window.SportView.e(t)));
    assert.notEqual(notes[0], notes[1]);
    assert.match(notes[1], /^\S+ \S/, 'a weekday, then the time');
});

// Codex round 1 (medium): Change recording of a day-two schedule binds to day two, not the first airing on its channel.
test('#353 r1: Change recording of a Test\'s day two on day one\'s channel shows day two, and Cancel recording cancels it', async () => {
    const f = answer();
    const card = testMatchCard(NOW);
    const row = { id: 5, title: 'Australia v India', status: 'scheduled', rule_id: null, gameId: card.id, source_id: 1, channel_item_id: 'pos_7',
        channel_stable_id: 's7', channel_name: 'Fox Cricket', program_start: NOW + 25 * H, program_end: NOW + 33 * H, program_end_original: NOW + 32 * H,
        pre_buffer_min: 2, post_buffer_min: 15 };
    annotateRecordings([card], [row]);
    assert.equal(card.recording?.scheduleId, 5);
    f.games.push({ ...card, sport: 'Cricket' });
    f.rails[0].gameIds.push(card.id);
    const h = await harness(f, [row]);
    h.p.act('change-recording', { getAttribute: (k) => ({ 'data-id': card.id })[k] ?? null });
    await new Promise(setImmediate); await new Promise(setImmediate);
    assert.equal(h.p.window.st.index, 1, 'day two');
    assert.match(h.body(), /class="rmeta pig-amount">Tomorrow · /, 'day two\'s date');
    h.b.document.body.querySelector('dialog [data-act="r-cancel"]').click();
    assert.equal(h.p.cancels.has(5), true, 'Cancel recording is of schedule 5');
});

// Codex round 1 (medium; D-72): a schedule being cancelled elsewhere (another tab or client) is not `recording`, so the
// card said nothing and Record raced the cancellation. C-R `recordingCancelling` names it with its airing.
test('#353 r1: a cancelling schedule of the game is `recordingCancelling`; the web waits ("Cancelling…") on that airing only', async () => {
    const f = answer();
    const card = testMatchCard(NOW);
    const going = { id: 6, title: 'Australia v India', status: 'cancelling', rule_id: null, gameId: card.id, source_id: 1, channel_item_id: 'pos_7',
        channel_stable_id: 's7', channel_name: 'Fox Cricket', program_start: NOW + H, program_end: NOW + 9 * H, program_end_original: NOW + 8 * H };
    const elsewhere = { ...going, id: 7, gameId: 'espn:cricket/1:10' };
    annotateRecordings([card], [going, elsewhere]);
    assert.equal(card.recording, undefined, '`recording` keeps its contract: never a cancelling schedule');
    assert.deepEqual(card.recordingCancelling, [{ scheduleId: 6, start: NOW + H, end: NOW + 8 * H }]);
    f.games.push({ ...card, sport: 'Cricket' });
    f.rails[0].gameIds.push(card.id);
    const h = await harness(f);
    h.p.openMenu(h.p.game(card.id), (() => { const n = h.b.document.createElement('button'); h.b.document.body.appendChild(n); return n; })());
    assert.match(h.b.document.body.querySelector('.sp-menu').innerHTML, /data-act="record" data-id="[^"]+" disabled aria-disabled="true">[\s\S]*?<b>Cancelling…<\/b>/);
    await h.p.record(card.id);
    assert.equal(h.calls.filter(c => c[0] === 'schedule').length, 0, 'Record of day one waits');
    h.p.closeMenu();
    h.p.act('record-options', { getAttribute: (k) => ({ 'data-id': card.id })[k] ?? null });
    const save = () => h.b.document.body.querySelector('dialog [data-act="r-save"]');
    assert.equal(save().textContent, 'Cancelling…');
    assert.equal(save().disabled, true);
    h.el('r-on', { 'data-index': '1' }).click();
    assert.equal(save().textContent, 'Record game', 'day two is not being cancelled');
    await h.save();
    assert.deepEqual(h.calls.filter(c => c[0] === 'schedule').map(c => c[1].programStart), [NOW + 25 * H]);
});

// Codex sign-off 2 (medium): at the press, a cancelling schedule naming no game counts only on its own channel during the
// game's airing there: an unrelated programme being cancelled on B (which shows the game later) never holds Record on A.
test('#353 sign-off 2: an unrelated programme being cancelled on the later channel does not hold Record on the earlier one', async () => {
    const f = answer();
    const nxt = f.games.find(g => g.id === 'nxt');
    delete nxt.recording;
    Object.assign(nxt, cardOf(), { start: START });
    const news = { ...unrelated, id: 41, status: 'cancelling', program_start: START + H, program_end: START + 2 * H, program_end_original: null };
    const h = await harness(f, [news]);
    await h.p.record('nxt');
    h.p.act('record-options', { getAttribute: (k) => ({ 'data-id': 'nxt' })[k] ?? null });
    await h.save();
    assert.deepEqual(h.calls.filter(c => c[0] === 'schedule').map(c => [c[1].channelItemId, c[1].programStart]), [['102', A.start], ['102', A.start]],
        'Record this game and More options both record on A');
    // the game's own airing on B being cancelled still holds B
    const own = { ...news, id: 42, program_start: B.start, program_end: B.end };
    const h2 = await harness(f, [own]);
    h2.p.act('record-options', { getAttribute: (k) => ({ 'data-id': 'nxt' })[k] ?? null });
    h2.el('r-on', { 'data-index': '1' }).click();
    await h2.save();
    assert.equal(h2.calls.filter(c => c[0] === 'schedule').length, 0);
});
