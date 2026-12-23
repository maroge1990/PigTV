const { test } = require('node:test');
const assert = require('node:assert/strict');
const { recordingsPage, cardsIn, jsonResponse, settle } = require('./helpers/recordingsWeb');

// Recordings put together as one card, the filter over them, and choosing several (#62), as in the Apple app.
const rec = (id, title, started, over = {}) => ({ id, title, started_at: started, status: 'completed', watched: false, channel_name: 'ABC', duration_sec: 1000, ...over });
const game = (id, started, over = {}) => rec(id, 'Arsenal v Chelsea', started, { gameId: 'g1', sport: 'Football', league: 'eng.1', teams: [{ name: 'Arsenal' }, { name: 'Chelsea' }], ...over });
const plain = (x) => JSON.parse(JSON.stringify(x));
const DAY = 86400e3, T0 = Date.UTC(2026, 10, 1, 2);

test('one game is one card of parts, one series one card of episodes, one booking recorded twice is parts, the rest stand alone', () => {
    const { page } = recordingsPage();
    const found = plain(page.entries([game(1, 10), game(2, 20, { title: 'Arsenal vs Chelsea' }), rec(3, 'Bluey', 30, { scheduled_id: 1 }), rec(4, ' bluey', 40, { scheduled_id: 2 }),
        rec(5, 'News', 50, { scheduled_id: 3 }), rec(6, 'News', 60, { scheduled_id: 3 }), rec(7, 'Bluey', 70, { scheduled_id: 4, channel_name: 'Nine' })]))
        .map(x => [x.kind, x.items.map(i => i.id), x.at]);
    assert.deepEqual(found, [['parts', [1, 2], 20], ['series', [3, 4], 40], ['parts', [5, 6], 60], ['single', [7], 70]]);
});

test('two games with the same title are never one series', () => {
    const { page } = recordingsPage();
    assert.deepEqual(plain(page.entries([game(1, 10), game(2, 20, { gameId: 'g2' })])).map(x => x.kind), ['single', 'single']);
});

test('the parts are named by day, by channel, or by number; a series by episode', () => {
    const { page } = recordingsPage();
    const names = (rows) => plain(page.partNames(page.entries(rows)[0]));
    assert.deepEqual(names([game(1, T0), game(2, T0 + DAY)]), ['Day 1', 'Day 2']);
    assert.deepEqual(names([game(1, T0), game(2, T0 + 1, { channel_name: 'Nine' })]), ['ABC', 'Nine']);
    assert.deepEqual(names([game(1, T0), game(2, T0 + 1)]), ['Part 1', 'Part 2']);
    assert.deepEqual(names([rec(1, 'Bluey', T0, { scheduled_id: 1 }), rec(2, 'Bluey', T0 + 1, { scheduled_id: 1 }), rec(3, 'Bluey', T0 + DAY, { scheduled_id: 2 })]),
        ['Episode 1 · Part 1', 'Episode 1 · Part 2', 'Episode 2']);
});

test('a card of several opens a panel at the side: how far each was watched, the watched dimmed, a press plays it', () => {
    const { page, popups } = recordingsPage();
    page.renderRecordings([rec(1, 'Bluey', T0, { scheduled_id: 1, watched: true }), rec(2, 'Bluey', T0 + DAY, { scheduled_id: 2, position_sec: 300 }), rec(3, 'Bluey', T0 + 2 * DAY, { scheduled_id: 3 })]);
    page.openEntry('series:bluey|undefined:ABC');
    const { spec } = popups[0], rows = popups[0].rows();
    assert.equal(spec.side, true);
    assert.deepEqual(rows.map(r => [r.label, r.dim, r.percent, r.value]), [['Episode 1', true, 0, ''], ['Episode 2', false, 30, ''], ['Episode 3', false, 0, 'Unwatched']]);
    assert.match(rows[1].sub, / · 5 min of 17 min$/);
    const played = [];
    page.play = (id) => played.push(id);
    popups[0].press('Episode 2');
    assert.deepEqual(played, [2]);
});

const SET = [rec(1, 'Gardening Australia', 300), rec(2, 'The News', 100), rec(3, 'Australian Story', 200), rec(4, 'news at ten', 400), rec(5, 'Live Match', 50, { status: 'recording' })];
const titles = (page, rows) => [...page.arrange(page.entries(rows)).map(x => x.title)];

test('#62: newest first with one recording now first; oldest first reverses; A to Z ignores case', () => {
    const { page } = recordingsPage();
    assert.deepEqual(titles(page, SET), ['Live Match', 'news at ten', 'Gardening Australia', 'Australian Story', 'The News']);
    page.view.filter.sort = 'oldest';
    assert.deepEqual(titles(page, SET), ['Live Match', 'The News', 'Australian Story', 'Gardening Australia', 'news at ten']);
    page.view.filter.sort = 'title';
    assert.deepEqual(titles(page, SET), ['Australian Story', 'Gardening Australia', 'Live Match', 'news at ten', 'The News']);
});

test('the filter: a choice narrows the page at once, a row is offered only when there is a choice, a new sport drops the team', () => {
    const { page, popups, elements } = recordingsPage();
    const cricket = (id, team) => rec(id, `${team} v India`, id, { gameId: `c${id}`, sport: 'Cricket', league: 'icc', teams: [{ name: team }, { name: 'India' }] });
    page.renderRecordings([game(1, 10, { watched: true }), cricket(2, 'Australia'), rec(3, 'Bluey', 30, { position_sec: 100 })]);
    assert.match(elements['recordings-actions'].innerHTML, />All · Filter</);
    page.openFilter();
    const panel = popups[0], value = (label) => panel.rows().find(r => r.label === label)?.value;
    assert.deepEqual(panel.labels(), ['Content type', 'Watch status', 'Sport', 'League', 'Team', 'Sort', 'Reset filters']);
    panel.press('Sport');
    assert.deepEqual(panel.rows().map(r => [r.label, r.checked]), [['All sports', true], ['Cricket', false], ['Football', false]]);
    panel.press('Cricket');
    assert.equal(value('Sport'), 'Cricket ›');
    assert.equal(value('League'), undefined, 'only one league left: nothing to choose');
    assert.deepEqual(Object.keys(cardsIn(elements['recordings-list'].innerHTML)), ['recording:2'], 'the page behind follows');
    assert.match(elements['recordings-list'].innerHTML, />Results<[\s\S]*Newest first · 1 match</);
    panel.press('Team'); panel.press('Australia');
    panel.press('Sport'); panel.press('Football');
    assert.equal(page.view.filter.team, 'all');
    assert.deepEqual(Object.keys(cardsIn(elements['recordings-list'].innerHTML)), ['recording:1']);
    panel.press('Reset filters');
    panel.press('Watch status'); panel.press('In progress');
    assert.deepEqual(Object.keys(cardsIn(elements['recordings-list'].innerHTML)), ['recording:3']);
    assert.match(elements['recordings-actions'].innerHTML, />In progress · Filter</);
});

test('the filter keeps its choice when nothing matches any more, and says so', () => {
    const { page, elements } = recordingsPage();
    page.view.filter.status = 'watched';
    page.renderRecordings([rec(1, 'News', 1)]);
    assert.match(elements['recordings-list'].innerHTML, /role="status">No matches</);
    assert.match(elements['recordings-actions'].innerHTML, />Watched · Filter</);
});

// ---- choosing several -------------------------------------------------------
const MANY = [rec(1, 'Gardening Australia', 300), rec(2, 'The News', 100), rec(3, 'Australian Story', 200), rec(4, 'news at ten', 400, { status: 'failed' }), rec(5, 'Live Match', 50, { status: 'recording' })];
const deleted = (calls) => calls.filter(c => c[0] === 'DELETE').map(c => c.slice(1));
function several(options) {
    const h = recordingsPage((url) => jsonResponse(url.endsWith('/recordings') ? MANY : []), options);
    h.page.renderRecordings(MANY.map(r => ({ ...r })));
    return { ...h, left: () => [...h.page.visible(h.page.data.recordings, 'recording')].map(r => r.id) };
}

test('#62: choosing several: a card can be ticked, but never one still being recorded', () => {
    const { page, elements } = several();
    page.menuItems('recording:1').find(i => i.label === 'Select several').run();
    const cards = cardsIn(elements['recordings-list'].innerHTML);
    assert.match(cards['recording:1'], /is-picked[\s\S]*data-action="pick"[^>]*aria-pressed="true"[\s\S]*gcard-tick/);
    assert.match(cards['recording:4'], /data-action="pick"[^>]*aria-pressed="false"/);
    assert.match(cards['recording:5'], /data-action="none"/);
    assert.ok(!elements['recordings-list'].innerHTML.includes('Continue watching'));
    page.togglePicked('recording:3');
    assert.match(elements['recordings-actions'].innerHTML, />Cancel<[\s\S]*>Delete 2</);
    assert.match(elements['recordings-list'].innerHTML, /role="status">2 selected</);
    page.togglePicked('recording:3'); page.togglePicked('recording:1');
    assert.match(elements['recordings-actions'].innerHTML, /disabled>Delete</);
});

test('#62: Delete hides them at once, sends nothing until the one Undo ends, then one DELETE each', async () => {
    const { page, calls, toasts, left, asked } = several();
    const choose = () => { page.startSelecting(); page.togglePicked('recording:1'); page.togglePicked('recording:3'); return page.deleteSelected(); };
    await choose();
    assert.equal(asked.length, 0, 'no question: there is Undo');
    assert.equal(toasts.length, 1, 'one notice');
    assert.equal(toasts[0][0], '2 recordings deleted');
    assert.deepEqual(left(), [2, 4, 5]);
    assert.deepEqual(deleted(calls), [], 'nothing sent yet');
    toasts[0][1].onEnd('action');
    await toasts[0][1].action.run();
    assert.equal(left().length, 5, 'Undo puts them all back');
    await choose();
    await toasts[1][1].onEnd('timeout');
    assert.deepEqual(deleted(calls), [['/api/recordings/1', true], ['/api/recordings/3', true]]);
});

test('#62: one that started recording meanwhile is not sent; a card put together by title asks, and "Keep them" deletes nothing', async () => {
    const h = several({ answer: false });
    h.page.startSelecting('recording:1'); h.page.togglePicked('recording:2');
    h.page.data.recordings.find(r => r.id === 2).status = 'recording';
    await h.page.deleteSelected();
    await h.toasts[0][1].onEnd('timeout');
    assert.deepEqual(deleted(h.calls), [['/api/recordings/1', true]]);
    h.page.renderRecordings([rec(7, 'Bluey', 7, { scheduled_id: 1 }), rec(8, 'Bluey', 8, { scheduled_id: 2 })]);
    h.page.startSelecting('series:bluey|undefined:ABC');
    await h.page.deleteSelected();
    assert.match(h.asked[0].title, /Delete these 2 recordings\?/);
    assert.deepEqual(h.left(), [7, 8]);
    await settle();
});
