'use strict';
// #327 (Mark, 15 Nov 2026): iOS's game details (SportEventDetails, `presenter.open(event, .details)`) and record page
// (RecordPage, behind "More options…") on the web, so a person can choose the channel to watch or record. Details: every
// channel airing the game, each with Watch (only while it airs, checked at the press) and Record on it. Record page (#358,
// Mark's final design): Quality and Extra time rows that
// open a page of the window (Back); a game already set to record is changed with PUT (0662), never scheduled twice. Hard rule: with scores hidden no score, result or winner
// in either window.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser, answer, NOW, page, assertNoScores, stepTo } = require('./helpers/sportWeb');

const H = 3600000;
function front() {
    const a = answer();
    const ars = a.games.find(g => g.id === 'ars');
    ars.channels.push({ sourceId: 1, stableId: 's9', id: '109', name: 'Stan Sport 3 HD', quality: 'HD', start: NOW - H, end: NOW + 2 * H });
    const nxt = a.games.find(g => g.id === 'nxt');
    delete nxt.recording; nxt.followed = true; nxt.followedSides = [1];
    nxt.channels.push({ sourceId: 2, stableId: 'k5', id: '505', name: 'Kayo 5', start: nxt.start + H, end: nxt.start + 3 * H });
    a.follows.push({ league: 'EPL', sport: 'Football', name: 'Tottenham', logo: null, state: 'next', gameId: 'nxt', start: nxt.start });
    return a;
}
async function harness({ phone = false, scheduled = [], hide = false } = {}) {
    const calls = [];
    const f = front();
    const b = browser({ request: async (m, url, body) => {
        calls.push([m, url, body]);
        if (url === '/sports/front') return f;
        if (url === '/sports/pages/preferences') return { spoilerFree: hide };
        if (url === '/recordings/scheduled') return scheduled;
        // Settings' usual padding (the server's defaults): the Record window waits for it (Codex #358)
        if (url === '/settings') return { defaultPreBufferMin: 1, defaultPostBufferMin: 5 };
        return {};
    },
    recordings: { schedule: async (d) => { calls.push(['schedule', d]); return {}; }, addRule: async (r) => { calls.push(['rule', r]); return { id: 7 }; } } });
    b.context.matchMedia = (q) => ({ matches: phone && /max-width/.test(q), addEventListener() {} });
    b.context.window.matchMedia = b.context.matchMedia;
    const played = [];
    const app = { currentUser: { role: 'admin' }, navigateTo: () => {}, setLocation() {},
        channelList: { channels: [{ sourceId: 1, stableId: 's1', id: 'p1' }, { sourceId: 1, stableId: 's9', id: 'p9' }, { sourceId: 2, stableId: 'k5', id: 'p5' }],
            loadSources: async () => {}, loadChannels: async () => {}, selectChannel: async (d) => played.push(d.channelId) } };
    const p = page(b, app);
    await p.show('');
    p.labels = { EPL: 'Premier League' };
    const dialog = () => b.document.body.querySelector('dialog');
    const body = () => dialog()?.querySelector('.ui-dialog-body')?.innerHTML || '';
    // the windows' controls are markup (the fake DOM parses only ids): a pressed control is made with the same attributes
    const press = (attrs) => {
        const el = b.document.createElement('button');
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        dialog().querySelector('.ui-dialog-body').appendChild(el);
        el.click();
        return el;
    };
    const footer = (act) => dialog().querySelector(`[data-act="${act}"]`);
    const choose = (id, value) => stepTo(b, p, id, value);
    const settle = () => new Promise(setImmediate);
    return { b, p, f, calls, played, dialog, body, press, footer, choose, settle };
}
const plain = (o) => JSON.parse(JSON.stringify(o));

test('Watch on a channel is decided again at the press, on that channel\'s own airing', async () => {
    const h = await harness();
    h.p.received = Date.now() - 1.5 * H; // the page was left open: Stan Sport 1's airing has ended, the HD one's has not
    await h.p.watch('ars', '1:s1');
    assert.deepEqual(h.played, [], 'an airing that ended meanwhile plays nothing');
    assert.match(h.b.context.toasts.at(-1)[0], /That channel isn’t showing the game now/);
    await h.p.watch('ars', '1:s9');
    assert.deepEqual(h.played, ['p9'], 'another channel still airing it plays');
});

test('Record on the second channel opens the record page on it and records it there, with the game\'s id', async () => {
    const h = await harness();
    h.p.openRecord('nxt', { channel: '2:k5' });
    const rec = h.body();
    assert.equal(h.b.document.body.querySelectorAll('dialog').length, 1, 'one window at a time');
    const nxtStart = h.f.games.find(x => x.id === 'nxt').start;
    assert.equal(h.dialog().querySelector('.ui-dialog-title').textContent, 'Newcastle v Tottenham');
    assert.ok(h.dialog().querySelector('.popup-meta').innerHTML.startsWith(`<p class="pig-amount">Premier League · ${h.b.context.window.UI.dateTime(nxtStart + H)}</p>`), 'the league, and when it airs there');
    assert.match(rec, /<button type="button" class="popup-row" data-act="r-screen" data-to="quality" data-key="r:row:quality"><span class="popup-words"><span class="popup-label">Quality<\/span><\/span><span class="popup-value pig-amount">Kayo 5<\/span>/, 'its quality is not known: the Quality row names the channel');
    h.press({ 'data-act': 'r-screen', 'data-to': 'quality' });
    const list = h.body();
    assert.match(list, /role="radio" aria-checked="true" data-act="r-on" data-index="1"[\s\S]*?>Quality unknown<\/span><span class="popup-sub pig-amount">Kayo 5 · [^<]+<\/span><\/span><span class="popup-tick"/);
    assert.match(list, /data-index="0"[^>]*>[\s\S]*?<span class="popup-sub pig-amount">Stan Sport 2 · [^<]+<\/span><\/span><\/button>/, 'the airings differ in time, so each row says when');
    h.press({ 'data-act': 'r-screen', 'data-to': 'main' });
    assert.equal(h.footer('r-save').textContent, 'Record game');
    h.footer('r-save').click();
    await h.settle();
    const sent = h.calls.find(c => c[0] === 'schedule')[1];
    const g = h.f.games.find(x => x.id === 'nxt');
    assert.deepEqual(plain(sent), { sourceId: 2, channelItemId: '505', stableId: 'k5', channelName: 'Kayo 5', title: 'Newcastle v Tottenham',
        programStart: g.start + H, programEnd: g.start + 3 * H, gameId: 'nxt' }, 'that channel, on its own airing, linked to the game (ESPN\'s end)');
    assert.equal(h.dialog(), null);
    assert.match(h.b.context.toasts.at(-1)[0], /^Set to record on Kayo 5: Newcastle v Tottenham\.$/);
});

test('the record page: one game only (every game of a team is Settings › Sport), its padding, and no rule made', async () => {
    const h = await harness();
    h.p.openRecord('nxt', { pick: true });
    const html = h.body();
    assert.doesNotMatch(html, /[Ee]very |When it stops|<select/, '#358 and Q5: no plan choices, no When it stops, no selects');
    assert.match(html, /<span class="popup-label">Extra time<\/span><\/span><span class="popup-value pig-amount">Usual<\/span>/);
    await h.settle();
    h.choose('extra-pre', '5');
    h.choose('extra-post', '30');
    assert.match(h.body(), />5 min early, 30 min late</, 'the Extra time row says what was chosen');
    assert.ok(!h.body().includes('the recording waits'), 'no provider-connection note');
    assert.equal(h.footer('r-save').textContent, 'Record game');
    h.footer('r-save').click();
    await h.settle();
    const sent = plain(h.calls.find(c => c[0] === 'schedule')[1]);
    assert.deepEqual([sent.gameId, sent.preBufferMin, sent.postBufferMin], ['nxt', 5, 30]);
    assert.equal(h.calls.filter(c => c[0] === 'rule').length, 0);
});

test('a failure to record stays in the window with its error', async () => {
    const h = await harness();
    h.b.context.API.recordings.schedule = async () => { throw Object.assign(new Error('nope'), { status: 400, data: { error: 'That time is not valid.' } }); };
    h.p.openRecord('nxt');
    h.footer('r-save').click();
    await h.settle();
    assert.ok(h.dialog(), 'it stays open');
    assert.match(h.body(), /<p class="popup-error" role="alert">[^<]+<\/p>/);
});

// 0662 (#323 Codex review of step 5): a game already set to record is changed, never scheduled a second time.
const row = (o) => ({ id: 4, status: 'scheduled', pre_buffer_min: 2, post_buffer_min: 15, endsWith: 'event', source_id: 1, channel_item_id: '102', channel_stable_id: 's2', channel_name: 'Stan Sport 2', ...o });
for (const [entry, how] of [['the record page on another channel', (h) => { h.p.openRecord('nxt', { channel: '2:k5' }); }]]) {
    test(`Change recording from ${entry}: Set to record, its own padding, Save changes sends only what changed with PUT`, async () => {
        const h = await harness({ scheduled: [row()] });
        h.f.games.find(x => x.id === 'nxt').recording = { scheduleId: 4, status: 'scheduled' };
        how(h);
        await h.settle();
        const html = h.body();
        assert.match(h.dialog().querySelector('.popup-meta').innerHTML, /^<p class="pig-amount">Premier League · [^<]+<\/p><p class="pig-amount">Set to record<\/p>/);
        assert.match(html, /<div class="popup-row"><span class="popup-words"><span class="popup-label">Quality<\/span><\/span><span class="popup-value pig-amount">Stan Sport 2<\/span>/, 'the channel it records on, not a choice');
        assert.doesNotMatch(html, /data-to="quality"/, 'one schedule: no channel to choose');
        assert.match(html, />2 min early, 15 min late</, 'its own padding');
        h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
        assert.match(h.body(), /id="extra-pre" aria-live="polite">2 min</);
        assert.match(h.body(), /id="extra-post" aria-live="polite">15 min</);
        h.press({ 'data-act': 'r-screen', 'data-to': 'main' });
        assert.equal(h.footer('r-cancel').textContent, 'Cancel recording');
        assert.equal(h.footer('r-save'), null, 'nothing changed yet: nothing to save');
        h.choose('extra-post', '30');
        assert.equal(h.footer('r-save').textContent, 'Save changes');
        h.footer('r-save').click();
        await h.settle();
        assert.equal(h.calls.filter(c => c[0] === 'schedule').length, 0, 'no second schedule');
        assert.deepEqual(plain(h.calls.find(c => c[0] === 'PUT')), ['PUT', '/recordings/scheduled/4', { postBufferMin: 30 }]);
    });
}

// #347 (Codex sign-off 2): Record another day (a Test on for days) picks an airing first, even with the game set to record; Save then
// changes the schedule of the airing chosen (0662: never a second schedule of it), or records another airing.
test('Record another day on a game set to record: the airings to choose; the same airing chosen changes its schedule with PUT', async () => {
    const listed = [];
    const h = await harness({ scheduled: listed });
    const nxt = h.f.games.find(x => x.id === 'nxt');
    nxt.recording = { scheduleId: 4, status: 'scheduled' };
    h.p.openRecord('nxt', { pick: true });
    await h.settle();
    assert.doesNotMatch(h.dialog().querySelector('.popup-meta').innerHTML, /Set to record/, 'not the set-to-record window');
    h.press({ 'data-act': 'r-screen', 'data-to': 'quality' });
    assert.match(h.body(), /aria-checked="true" data-act="r-on" data-index="0"/, 'the best airing chosen, the others offered');
    h.press({ 'data-act': 'r-screen', 'data-to': 'main' });
    h.choose('extra-post', '30');
    listed.push(row({ program_start: nxt.channels[0].start, program_end: nxt.channels[0].end, gameId: 'nxt' }));
    h.footer('r-save').click();
    await h.settle();
    assert.equal(h.calls.filter(c => c[0] === 'schedule').length, 0, 'no second schedule');
    assert.deepEqual(plain(h.calls.find(c => c[0] === 'PUT')), ['PUT', '/recordings/scheduled/4', { postBufferMin: 30 }]);
});

test('Change recording while it records: Start early is locked, only Finish late changes; Stop recording; a gone schedule changes nothing', async () => {
    const h = await harness({ scheduled: [row({ status: 'recording' })] });
    h.f.games.find(x => x.id === 'ars').recording = { scheduleId: 4, status: 'recording' };
    h.p.openRecord('ars');
    await h.settle();
    assert.match(h.dialog().querySelector('.popup-meta').innerHTML, /Recording now<\/p>/);
    h.press({ 'data-act': 'r-screen', 'data-to': 'extra' });
    assert.match(h.body(), /<div class="popup-row is-off"><span class="popup-words"><span class="popup-label">Start early<\/span><\/span><span class="popup-minutes pig-amount" id="extra-pre" aria-live="polite">Started<\/span><\/div>/, 'Start early: Started, no − or +');
    assert.match(h.body(), /data-field="post" data-delta="-1"/, 'Finish late still changes');
    assert.doesNotMatch(h.body(), /data-field="pre"/);
    h.press({ 'data-act': 'r-screen', 'data-to': 'main' });
    assert.equal(h.footer('r-cancel').textContent, 'Stop recording');
    h.choose('extra-post', '30');
    h.footer('r-save').click();
    await h.settle();
    assert.deepEqual(plain(h.calls.find(c => c[0] === 'PUT')), ['PUT', '/recordings/scheduled/4', { postBufferMin: 30 }]);

    const gone = await harness({ scheduled: [] });
    gone.f.games.find(x => x.id === 'nxt').recording = { scheduleId: 4, status: 'scheduled' };
    gone.p.openRecord('nxt');
    await gone.settle();
    assert.match(gone.dialog().querySelector('.popup-meta').innerHTML, /<p class="pig-amount">Ended<\/p>/);
    assert.match(gone.body(), /This recording has finished or no longer exists, so it cannot be changed\./);
    assert.doesNotMatch(gone.body(), /data-to="extra"/, 'nothing to change');
    assert.deepEqual([gone.footer('r-cancel'), gone.footer('r-save')], [null, null], 'nothing to press');
    assert.equal(gone.calls.filter(c => c[0] === 'PUT').length, 0);

});

test('Cancel recording closes the window and cancels with Undo', async () => {
    const h = await harness({ scheduled: [row()] });
    h.f.games.find(x => x.id === 'nxt').recording = { scheduleId: 4, status: 'scheduled' };
    let undoable = null;
    h.b.context.UI.undoable = (msg, o) => { undoable = [msg, o]; };
    h.p.openRecord('nxt');
    await h.settle();
    h.footer('r-cancel').click();
    assert.equal(h.dialog(), null);
    assert.equal(undoable[0], 'Recording of Newcastle v Tottenham cancelled.');
    await undoable[1].commit();
    assert.deepEqual(plain(h.calls.find(c => c[0] === 'POST' && String(c[1]).endsWith('/cancel'))).slice(0, 2), ['POST', '/recordings/scheduled/4/cancel']); // #417
    assert.ok(!h.calls.some(c => c[0] === 'DELETE'), 'never the DELETE');
});

test('HARD RULE: with scores hidden the record page holds no score, result or winner (markup, labels, buttons)', async () => {
    const h = await harness({ hide: true });
    assert.equal(h.p.hidden, true);
    for (const id of ['ars', 'pen', 'nfl', 'cri']) {
        for (const open of [(x) => h.p.openRecord(x)]) {
            open(id);
            await h.settle();
            const d = h.dialog();
            const text = [h.body(), d.querySelector('.popup-meta').innerHTML, d.querySelector('.ui-dialog-title').textContent, d.getAttribute('aria-label') || '',
                ...d.querySelectorAll('button').map(btn => `${btn.textContent} ${btn.getAttribute('aria-label') || ''}`)].join('\n');
            assertNoScores(text, `${id} window`);
            assert.doesNotMatch(text, /\bFinal\b|FINAL|won\b|winner/i, `${id}: no result`);
        }
    }
});
