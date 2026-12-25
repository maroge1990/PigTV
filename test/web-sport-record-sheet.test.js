'use strict';
// #358 (Mark, 20 Nov 2026), in the pop-ups' look (Mark, 22 Dec 2026): the web Sport Record window. Its coloured heading
// has the game, the league, when, and "Set to record"; then What as a switch, two rows (Quality, Extra time) and one rose
// button, Record game. Quality opens a page (Back) with a row per feed; choosing one returns. Extra time opens Start early
// and Finish late steppers (one minute a press, held: repeats) starting at the usual: Settings' Start early, and Finish
// late 0 for a game ESPN follows (the server's default since #358), else Settings'. Set to record: the same rows, Cancel
// recording, and Save changes once there are some (a PUT of them). While it records Start early is "Started", with no − or +.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { until } = require('./helpers/wait');
const { FakeEvent } = require('./helpers/fakeDom');
const { browser, answer, NOW, page, pressIn, stepTo } = require('./helpers/sportWeb');

const H = 3600000;
const SETTINGS = { defaultPreBufferMin: 3, defaultPostBufferMin: 7 };
async function harness({ scheduled = [], settings = SETTINGS, oneChannel = false } = {}) {
    const calls = [];
    const f = answer();
    const nxt = f.games.find(g => g.id === 'nxt');
    delete nxt.recording;
    nxt.followed = true; nxt.followedSides = [1];
    if (!oneChannel) nxt.channels.push({ sourceId: 2, stableId: 'k5', id: '505', name: 'Kayo 5', measured: { label: '1080', fps: 50 }, start: nxt.start, end: nxt.end || nxt.start + 2 * H });
    f.follows.push({ league: 'EPL', sport: 'Football', name: 'Tottenham', logo: null, state: 'next', gameId: 'nxt', start: nxt.start });
    const b = browser({ request: async (m, url, body) => {
        calls.push([m, url, body]);
        if (url === '/sports/front') return f;
        if (url === '/sports/pages/preferences') return { spoilerFree: false };
        if (url === '/recordings/scheduled') return scheduled;
        if (url === '/settings') return typeof settings === 'function' ? settings() : settings;
        return {};
    }, recordings: { schedule: async (d) => { calls.push(['schedule', d]); return {}; }, addRule: async (r) => { calls.push(['rule', r]); return { id: 7 }; } } });
    const p = page(b, { setLocation() {}, navigateTo() {} });
    await p.show('');
    p.labels = { EPL: 'Premier League' };
    const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(setImmediate); };
    const body = () => b.document.body.querySelector('dialog .ui-dialog-body')?.innerHTML || '';
    const footer = (act) => b.document.body.querySelector(`dialog [data-act="${act}"]`);
    const press = (attrs) => pressIn(b, attrs);
    const value = (id) => { press({ 'data-act': 'r-screen', 'data-to': 'extra' }); const m = new RegExp(`id="${id}" aria-live="polite">([^<]+)<`).exec(body()); press({ 'data-act': 'r-screen', 'data-to': 'main' }); return m && m[1]; };
    return { b, p, f, nxt, calls, settle, body, footer, press, value };
}
const plain = (o) => JSON.parse(JSON.stringify(o));
const row = (o) => ({ id: 4, status: 'scheduled', pre_buffer_min: 2, post_buffer_min: 15, endsWith: 'event', gameId: 'nxt', source_id: 1,
    channel_item_id: '102', channel_stable_id: 's2', channel_name: 'Stan Sport 2', ...o });

test('#358 main page: the date and time once, the two rows and one button; no section of old', async () => {
    const h = await harness();
    h.p.openRecord('nxt');
    await h.settle();
    const html = h.body(), UI = h.b.context.window.UI;
    const head = h.b.document.body.querySelector('dialog .popup-meta').innerHTML;
    assert.match(head, new RegExp(`^<p class="pig-amount">Premier League · ${UI.dateTime(h.nxt.start)}</p><span class="popup-badges">`));
    assert.ok(!html.includes(UI.date(h.nxt.start)) && !html.includes(UI.clock(h.nxt.start)), 'the day and time once, in the heading');
    assert.doesNotMatch(html, /[Ee]very|role="radio/, 'only this game: every game of a team is its own switch in Settings › Sport');
    assert.match(html, /<button type="button" class="popup-row" data-act="r-screen" data-to="quality" data-key="r:row:quality"><span class="popup-words"><span class="popup-label">Quality<\/span><\/span><span class="popup-value pig-amount">Stan Sport 2<\/span><svg class="popup-chevron"/, 'never measured: its channel');
    assert.match(html, /data-to="extra" data-key="r:row:extra"><span class="popup-words"><span class="popup-label">Extra time<\/span><\/span><span class="popup-value pig-amount">Usual<\/span><svg class="popup-chevron"/);
    assert.doesNotMatch(html, /When it stops|Record on|Start early|Finish late|<select|Best channel|Same times/, 'nothing of the old layout');
    assert.deepEqual(h.b.document.body.querySelector('dialog .ui-dialog-footer').querySelectorAll('button').map(b => b.textContent), ['Record game'], 'no Cancel: Escape or a click outside leaves it');
});

test('#358 Quality page: each feed by its quality, then its channel, a tick on the chosen one; no times when the airings agree; a choice returns and names it', async () => {
    const h = await harness();
    h.p.openRecord('nxt');
    h.press({ 'data-act': 'r-screen', 'data-to': 'quality' });
    const html = h.body();
    assert.match(html, /^<button type="button" class="popup-back" data-act="r-screen" data-to="main" data-key="r:back" aria-label="Quality, back"><svg[\s\S]*?<\/svg><span>Quality<\/span><\/button>/);
    assert.match(html, /aria-checked="true" data-act="r-on" data-index="0" data-key="r:on:0">[\s\S]*?>Quality unknown<\/span><span class="popup-sub pig-amount">Stan Sport 2<\/span><\/span><span class="popup-tick" aria-hidden="true">✓<\/span>/);
    assert.match(html, /aria-checked="false" data-act="r-on" data-index="1" data-key="r:on:1">[\s\S]*?>HD 1080 · 50 fps<\/span><span class="popup-sub pig-amount">Kayo 5<\/span><\/span><\/button>/);
    assert.equal(h.footer('r-save'), null, 'no buttons on the page');
    h.press({ 'data-act': 'r-on', 'data-index': '1' });
    assert.match(h.body(), />Quality<\/span><\/span><span class="popup-value pig-amount">HD 1080 · 50 fps<\/span>/, 'back on the main page, the row names it');
    h.footer('r-save').click();
    await h.settle();
    assert.equal(h.calls.find(c => c[0] === 'schedule')[1].channelItemId, '505');
});

test('#358 one channel: the Quality row opens nothing (no ›)', async () => {
    const h = await harness({ oneChannel: true });
    h.p.openRecord('nxt');
    assert.match(h.body(), /<div class="popup-row"><span class="popup-words"><span class="popup-label">Quality<\/span><\/span><span class="popup-value pig-amount">Stan Sport 2<\/span><\/div>/);
    assert.doesNotMatch(h.body(), /data-to="quality"/);
});

test('#358 Extra time: steppers start at the usual (Settings\' Start early; Finish late 0 for a followed game, Settings\' for a league rule), one minute a press, in range', async () => {
    const h = await harness();
    h.p.openRecord('nxt');
    await h.settle();
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    let html = h.body();
    assert.match(html, /<span>Extra time<\/span><\/button><div class="popup-row"><span class="popup-words"><span class="popup-label">Start early<\/span><\/span><button type="button" class="popup-step" data-act="r-step" data-field="pre" data-delta="-1"[^>]*>−<\/button><span class="popup-minutes pig-amount" id="extra-pre" aria-live="polite">3 min<\/span><button type="button" class="popup-step" data-act="r-step" data-field="pre" data-delta="1"[^>]*>\+<\/button><\/div>/);
    assert.match(html, /id="extra-post" aria-live="polite">0 min</, 'ESPN\'s end: 0');
    assert.match(html, /data-field="post" data-delta="-1"[^>]*disabled>−/, 'nothing below 0');
    assert.doesNotMatch(html, /<p /, 'no words besides');
    h.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '-1' });
    h.press({ 'data-act': 'r-step', 'data-field': 'post', 'data-delta': '1' });
    h.press({ 'data-act': 'r-step', 'data-field': 'post', 'data-delta': '1' });
    html = h.body();
    assert.match(html, /id="extra-pre" aria-live="polite">2 min</);
    assert.match(html, /id="extra-post" aria-live="polite">2 min</);
    h.press({ 'data-act': 'r-screen', 'data-to': 'main' });
    assert.match(h.body(), />2 min early, 2 min late</);
    h.footer('r-save').click();
    await h.settle();
    const sent = plain(h.calls.find(c => c[0] === 'schedule')[1]);
    assert.deepEqual([sent.preBufferMin, sent.postBufferMin, sent.gameId], [2, 2, 'nxt'], 'the POST sends them');

    // the server's ranges: Start early 0-60, Finish late 0-180
    const top = await harness();
    top.p.openRecord('nxt');
    await top.settle();
    stepTo(top.b, top.p, 'extra-pre', 60);
    top.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    assert.match(top.body(), /data-field="pre" data-delta="1"[^>]*disabled>\+/, '60 is the most');
    top.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '1' });
    assert.match(top.body(), /id="extra-pre" aria-live="polite">60 min</);
    assert.equal(top.p.window.st.pre, 60);
    stepTo(top.b, top.p, 'extra-post', 180);
    assert.equal(top.p.recordPad(top.p.window.st).post, 180);
    top.p.stepPad(top.p.window.st, 'post', 1);
    assert.equal(top.p.recordPad(top.p.window.st).post, 180, '180 is the most');

    // untouched: Usual, and nothing sent (the server applies its own)
    const lg = await harness();
    lg.p.openRecord('nxt');
    await lg.settle();
    assert.equal(lg.value('extra-post'), '0 min', 'ESPN\'s end');
    lg.footer('r-save').click();
    await lg.settle();
    const usual = plain(lg.calls.find(c => c[0] === 'schedule')[1]);
    assert.ok(!('preBufferMin' in usual) && !('postBufferMin' in usual), JSON.stringify(usual));
});

test('#358 Extra time: a held − or + repeats until let go; the click that ends the hold adds nothing', async () => {
    const h = await harness();
    const ET = h.b.context.window.ExtraTime;
    ET.HOLD_MS = 20; ET.REPEAT_MS = 5;
    h.p.openRecord('nxt');
    await h.settle();
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    const plus = h.b.document.createElement('button');
    plus.setAttribute('data-act', 'r-step'); plus.setAttribute('data-field', 'post'); plus.setAttribute('data-delta', '1');
    h.b.document.body.querySelector('dialog .ui-dialog-body').appendChild(plus);
    plus.dispatchEvent(new FakeEvent('pointerdown'));
    await until(() => h.p.window.st.post >= 3, 'the held button to repeat');
    // let go: the pressed button has been redrawn meanwhile, so the release reaches the document, not it
    h.b.document.dispatchEvent(new FakeEvent('pointerup'));
    const held = h.p.window.st.post;
    h.b.document.body.querySelector('dialog .ui-dialog-body').appendChild(plus);
    plus.click();
    assert.equal(h.p.window.st.post, held, 'the click ending the hold adds nothing');
    await new Promise(r => setTimeout(r, 40));
    assert.equal(h.p.window.st.post, held, 'stops when let go');
    plus.click();
    assert.equal(h.p.window.st.post, held + 1, 'the next press (or a key) does');
});

test('#358 Extra time: a hold ends when the pointer leaves the button; another mouse button starts none', async () => {
    const h = await harness(), doc = h.b.document;
    const ET = h.b.context.window.ExtraTime;
    ET.HOLD_MS = 20; ET.REPEAT_MS = 5;
    h.p.openRecord('nxt');
    await h.settle();
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    const plus = doc.createElement('button');
    for (const [k, v] of [['data-act', 'r-step'], ['data-field', 'post'], ['data-delta', '1']]) plus.setAttribute(k, v);
    plus.getBoundingClientRect = () => ({ left: 100, right: 140, top: 100, bottom: 140 });
    const hold = async (init = {}) => { doc.body.querySelector('dialog .ui-dialog-body').appendChild(plus); plus.dispatchEvent(new FakeEvent('pointerdown', init)); };
    const st = h.p.window.st, wait = (ms) => new Promise(r => setTimeout(r, ms));
    await hold({ button: 2 });
    await wait(60);
    assert.equal(st.post, null, 'the right button steps nothing');
    await hold();
    doc.dispatchEvent(new FakeEvent('pointermove', { clientX: 120, clientY: 130 }));
    await until(() => st.post >= 2, 'it repeats while the pointer is on it');
    doc.dispatchEvent(new FakeEvent('pointermove', { clientX: 120, clientY: 160 }));
    const left = st.post;
    await wait(60);
    assert.equal(st.post, left, 'off it: no more');
});

test('#358 set to record: "Set to record", the same rows (Quality fixed) and Cancel recording; Save changes once there are some PUTs only those', async () => {
    const h = await harness({ scheduled: [row()] });
    h.nxt.recording = { scheduleId: 4, status: 'scheduled' };
    h.p.openRecord('nxt');
    await h.settle();
    const html = h.body();
    assert.match(h.b.document.body.querySelector('dialog .popup-meta').innerHTML, /<p class="pig-amount">Set to record<\/p>/);
    assert.match(html, /<div class="popup-row"><span class="popup-words"><span class="popup-label">Quality<\/span><\/span><span class="popup-value pig-amount">Stan Sport 2</);
    assert.match(html, />2 min early, 15 min late</);
    assert.deepEqual([h.footer('r-cancel').textContent, h.footer('r-save')], ['Cancel recording', null], 'nothing changed: nothing to save');
    stepTo(h.b, h.p, 'extra-pre', 4);
    assert.equal(h.footer('r-save').textContent, 'Save changes');
    h.footer('r-save').click();
    await h.settle();
    assert.deepEqual(plain(h.calls.find(c => c[0] === 'PUT')), ['PUT', '/recordings/scheduled/4', { preBufferMin: 4 }]);

    // a game-linked schedule on the usual padding (Settings' Start early, Finish late 0) reads Usual
    const u = await harness({ scheduled: [row({ pre_buffer_min: 3, post_buffer_min: 0 })] });
    u.nxt.recording = { scheduleId: 4, status: 'scheduled' };
    u.p.openRecord('nxt');
    await u.settle();
    assert.match(u.body(), /<span class="popup-label">Extra time<\/span><\/span><span class="popup-value pig-amount">Usual<\/span>/);
});

test('#358 while it records: Start early greyed "Started" with no − or +; Finish late still changes; Stop recording', async () => {
    const h = await harness({ scheduled: [row({ status: 'recording' })] });
    h.nxt.recording = { scheduleId: 4, status: 'recording' };
    h.p.openRecord('nxt');
    await h.settle();
    assert.match(h.b.document.body.querySelector('dialog .popup-meta').innerHTML, /Recording now<\/p>/);
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    assert.match(h.body(), /<div class="popup-row is-off"><span class="popup-words"><span class="popup-label">Start early<\/span><\/span><span class="popup-minutes pig-amount" id="extra-pre" aria-live="polite">Started<\/span><\/div>/);
    h.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '1' });
    assert.equal(h.p.window.st.pre, 2, 'a press that reaches it changes nothing');
    h.press({ 'data-act': 'r-step', 'data-field': 'post', 'data-delta': '1' });
    assert.match(h.body(), /id="extra-post" aria-live="polite">16 min</);
    h.press({ 'data-act': 'r-screen', 'data-to': 'main' });
    assert.equal(h.footer('r-cancel').textContent, 'Stop recording');
    h.footer('r-save').click();
    await h.settle();
    assert.deepEqual(plain(h.calls.find(c => c[0] === 'PUT')), ['PUT', '/recordings/scheduled/4', { postBufferMin: 16 }]);
});

test('Codex #358: Settings not read yet: the steppers that count from it are off ("—") until this window\'s answer; a failed read leaves them off and sends no padding', async () => {
    let answerIt;
    const h = await harness({ settings: () => new Promise(r => { answerIt = r; }) });
    h.p.openRecord('nxt');
    await h.settle();
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    let html = h.body();
    assert.match(html, /data-field="pre" data-delta="-1"[^>]*disabled>−<\/button><span class="popup-minutes pig-amount" id="extra-pre" aria-live="polite">—<\/span><button[^>]*data-delta="1"[^>]*disabled>\+/);
    assert.match(html, /id="extra-post" aria-live="polite">0 min</, 'Finish late (0, ESPN\'s end) needs no Settings');
    h.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '1' });
    assert.deepEqual([h.p.window.st.pre, h.p.window.st.post], [null, null], 'a press before the answer changes nothing');
    answerIt({ defaultPreBufferMin: 15, defaultPostBufferMin: 15 });
    await h.settle();
    assert.match(h.body(), /id="extra-pre" aria-live="polite">15 min</);
    h.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '1' });
    assert.match(h.body(), /id="extra-pre" aria-live="polite">16 min</, 'counts from Settings\' 15');

    // a failed read: off, and Record sends no padding
    const f = await harness({ settings: async () => { throw new Error('nope'); } });
    f.p.openRecord('nxt');
    await f.settle();
    f.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    assert.match(f.body(), /id="extra-pre" aria-live="polite">—</);
    f.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '1' });
    f.press({ 'data-act': 'r-screen', 'data-to': 'main' });
    f.footer('r-save').click();
    await f.settle();
    const sent2 = plain(f.calls.find(c => c[0] === 'schedule')[1]);
    assert.ok(!('preBufferMin' in sent2) && !('postBufferMin' in sent2), JSON.stringify(sent2));

    // read afresh each time the window opens: a later window shows Settings' new value
    let n = 0;
    const r = await harness({ settings: async () => (++n === 1 ? { defaultPreBufferMin: 3, defaultPostBufferMin: 7 } : { defaultPreBufferMin: 9, defaultPostBufferMin: 7 }) });
    r.p.openRecord('nxt');
    await r.settle();
    assert.equal(r.value('extra-pre'), '3 min');
    r.p.closeWindow();
    r.p.openRecord('nxt');
    await r.settle();
    assert.equal(r.value('extra-pre'), '9 min');
});

test('Codex #358: + then − back to the usual clears the change, so Record sends no padding', async () => {
    const h = await harness({ settings: { defaultPreBufferMin: 3, defaultPostBufferMin: 15 } });
    h.p.openRecord('nxt');
    await h.settle();
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    h.press({ 'data-act': 'r-step', 'data-field': 'post', 'data-delta': '1' });
    h.press({ 'data-act': 'r-step', 'data-field': 'post', 'data-delta': '-1' });
    h.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '1' });
    h.press({ 'data-act': 'r-step', 'data-field': 'pre', 'data-delta': '-1' });
    assert.deepEqual([h.p.window.st.pre, h.p.window.st.post], [null, null], 'back on the usual: no change kept');
    h.press({ 'data-act': 'r-screen', 'data-to': 'main' });
    assert.match(h.body(), /<span class="popup-label">Extra time<\/span><\/span><span class="popup-value pig-amount">Usual<\/span>/);
    h.footer('r-save').click();
    await h.settle();
    const sent = plain(h.calls.find(c => c[0] === 'schedule')[1]);
    assert.ok(!('postBufferMin' in sent) && !('preBufferMin' in sent), JSON.stringify(sent));
});
test('#576 Escape on the Extra time page goes back to the main page, keeping the minutes; a second Escape closes', async () => {
    const h = await harness();
    h.p.openRecord('nxt');
    await h.settle();
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    h.press({ 'data-act': 'r-step', 'data-field': 'post', 'data-delta': '1' });
    const dialog = () => h.b.document.body.querySelector('dialog');
    dialog().escape();
    assert.ok(dialog(), 'still open');
    assert.match(h.body(), />Extra time<\/span><\/span><span class="popup-value pig-amount">3 min early, 1 min late</);
    dialog().escape();
    assert.equal(dialog(), null);
});


test('#576 focus never drops to the page: after a failed save it is back on Record game; at a stepper\'s limit on the other stepper', async () => {
    const h = await harness();
    h.b.context.API.recordings.schedule = async () => { throw new Error('No.'); };
    h.p.openRecord('nxt');
    await h.settle();
    const doc = h.b.document;
    h.footer('r-save').focus();
    h.footer('r-save').click();
    doc.activeElement = doc.body; // what a browser does once the focused button is replaced by one that is off
    await h.settle();
    assert.equal(doc.activeElement.getAttribute('data-key'), 'r:r-save');

    const to = [];
    const button = (key, off) => ({ disabled: off, getAttribute: () => key, focus: () => to.push(key) });
    const at = [button('r:pre:-1', true), button('r:pre:1', false)];
    h.b.context.window.ExtraTime.refocus({ querySelectorAll: () => at }, 'r:pre:-1');
    assert.deepEqual(to, ['r:pre:1']);
});

test('#400: stepping one of Start early and Finish late leaves the other as it was chosen', async () => {
    const h = await harness();
    h.p.openRecord('nxt');
    await h.settle();
    const st = h.p.window.st;
    st.post = h.p.recordUsual(st).post; // carried: a choice equal to the usual
    assert.equal(h.p.stepPad(st, 'pre', 1), true);
    assert.equal(st.post, h.p.recordUsual(st).post);
});
