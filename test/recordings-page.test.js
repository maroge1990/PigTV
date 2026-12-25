const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webSource } = require('./helpers/webSource');
const { makeElements, makeContext, recordingsPage, jsonResponse, failResponse, cardsIn, settle } = require('./helpers/recordingsWeb');

// The web Recordings page (23 Dec 2026, the approved web design): Recorded (Continue watching and the Library as
// cards), Scheduled and Recurring behind three buttons; a press acts or opens a pop-up; one that was missed or failed is
// an amber card in its place (0156: never simply gone); deleting and cancelling happen at once with a 10-second Undo
// (#276), stopping asks first. How recordings go together in one card, and the filter: recordings-groups.test.js.
const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const recordingsHtml = indexHtml.match(/<div id="page-recordings"[\s\S]*?<!-- Settings Page/)[0];
/** Everything the page shows: its static markup plus what it drew into each element. */
const allHtml = (elements) => recordingsHtml + Object.values(elements).filter(e => !e.hidden).map(e => e.innerHTML || '').join('\n');
const deletes = (calls) => calls.filter(c => c[0] === 'DELETE').map(c => c[1]);
const cancels = (calls) => calls.filter(c => c[0] === 'POST' && c[1].endsWith('/cancel')).map(c => c[1]); // #417: the cancel-only route
const cancelCalls = (calls) => calls.filter(c => c[0] === 'POST' && c[1].endsWith('/cancel'));
const lastToast = (context) => context.toasts[context.toasts.length - 1];
const cardOf = (html, id) => cardsIn(html)[`recording:${id}`] || '';
const LATER = Date.now() + 26 * 3600e3;
const BOOKING = (extra) => ({ id: 1, title: 'News', channel_name: 'BBC', status: 'scheduled', program_start: LATER, program_end: LATER + 1000, ...extra });
const REC = (extra) => ({ channel_name: 'ABC', status: 'completed', duration_sec: 1000, file_size_bytes: 2 * 1024 ** 3, ...extra });
const LIBRARY = [
    REC({ id: 1, title: 'Newest but watched', started_at: Date.UTC(2026, 10, 9), watched: true, position_sec: 990 }),
    REC({ id: 2, title: 'Half watched', started_at: Date.UTC(2026, 10, 8), position_sec: 500 }),
    REC({ id: 3, title: 'Older, not watched', started_at: Date.UTC(2026, 10, 7), duration_sec: 9600 }),
    REC({ id: 4, title: 'Hard Quiz', status: 'failed', started_at: Date.UTC(2026, 10, 10), error: 'The provider stopped sending the programme', file_size_bytes: 0 }),
    REC({ id: 5, title: 'AFLW', started_at: Date.UTC(2026, 10, 1), is_partial: true, missed_start_ms: 12 * 60000, ad_detect_status: 'failed', ad_detect_error: 'comskip crashed' }),
    REC({ id: 6, title: 'Cut short', started_at: Date.UTC(2026, 10, 2), is_partial: true, missed_start_ms: 0 })
];

test('the three lists sit behind three buttons, Recorded first; choosing one shows it alone', () => {
    const { page, elements } = recordingsPage();
    const shown = () => ['recorded', 'scheduled', 'recurring'].filter(s => !elements[`${s}-section`].hidden).join();
    assert.equal(shown(), 'recorded');
    page.showSection('scheduled');
    assert.equal(shown(), 'scheduled');
    assert.deepEqual(['recorded', 'scheduled', 'recurring'].map(s => elements[`${s}-tab`].attrs['aria-pressed']), ['false', 'true', 'false']);
    page.showSection('nonsense');
    assert.equal(shown(), 'scheduled');
    const order = ['recorded-section', 'scheduled-section', 'recurring-section'].map(id => recordingsHtml.indexOf(`id="${id}"`));
    assert.ok(order.every(i => i > 0));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
});

test('the counts beside Scheduled and Recurring: only what records, nothing while unknown', () => {
    const { page, elements } = recordingsPage();
    assert.equal(elements['scheduled-count'].textContent, '');
    page.renderScheduled([BOOKING(), BOOKING({ id: 2 })]);
    page.renderRules([{ id: 1, kind: 'team', match: 'Arsenal', sport: 'Football', enabled: true }, { id: 2, kind: 'series', match: 'Bluey', enabled: false },
        { id: 3, kind: 'game', match: 'A v B', enabled: true }, { id: 4, kind: 'sport', match: 'AFL', enabled: true, dormant: true }]);
    assert.equal(elements['scheduled-count'].textContent, '2');
    assert.equal(elements['recurring-count'].textContent, '1', 'not one switched off, not one game, not one whose season is over');
});

test('0156: a recent failure is an amber card in the Library with its reason in the pop-up, not among the bookings', async () => {
    const { page, elements, requests, popups } = recordingsPage((url) => jsonResponse(url.includes('/recordings/scheduled') ? [BOOKING(),
        BOOKING({ id: 2, title: 'The Big Game', channel_name: 'Fox Sports 505', status: 'failed', error: 'Only 0.0 GB free at /app/recordings, below the 10 GB minimum' }),
        BOOKING({ id: 3, title: 'Slept in', status: 'missed' })] : []));
    await page.refresh();
    assert.ok(requests.some(u => u.includes('/recordings/scheduled') && u.includes('include=recent')), 'the scheduled list is fetched with include=recent');
    const library = elements['recordings-list'].innerHTML, card = cardsIn(library)['problem:2'];
    assert.match(card, /class="gcard is-warn"/);
    assert.match(card, /is-warn pig-amount">Failed</);
    assert.match(cardsIn(library)['problem:3'], />Missed</);
    assert.ok(!card.includes('gcard-more'), 'its only action is in its pop-up');
    assert.ok(!library.includes('BBC') || !cardsIn(library)['problem:1'], 'the booking to come is not in the Library');
    assert.ok(elements['scheduled-recordings-list'].innerHTML.includes('News'));
    assert.ok(!elements['scheduled-recordings-list'].innerHTML.includes('The Big Game'));
    page.openEntry('problem:2');
    assert.match(popups[0].spec.meta.join('|'), /Fox Sports 505 · .*\|Only 0\.0 GB free/);
    assert.deepEqual(popups[0].labels(), ['Delete']);
});

test('0156: a failed recording whose booking is still listed is one card, not two', () => {
    const { page, elements } = recordingsPage();
    page.renderRecordings([REC({ id: 4, title: 'Hard Quiz', status: 'failed', scheduled_id: 9, started_at: 5 }), REC({ id: 5, title: 'Old', status: 'failed', scheduled_id: 2, started_at: 4 })]);
    page.renderRecentProblems([BOOKING({ id: 9, title: 'Hard Quiz', status: 'failed', program_start: 5 })]);
    assert.deepEqual(Object.keys(cardsIn(elements['recordings-list'].innerHTML)), ['problem:9', 'recording:5']);
});

// #12 (D-28, D-42): a clash is written on each booking involved; the one scheduled first records, the other waits.
test('#12: the clash is written on the winner and on the one that will not record; "Record this one instead" only on the latter', () => {
    const { page, elements, popups } = recordingsPage();
    page.renderScheduled([
        BOOKING({ id: 1, title: 'Derby', channel_name: 'Fox', conflictsWith: [2] }),
        BOOKING({ id: 2, title: 'Final', channel_name: 'ESPN', conflictsWith: [1], beatenBy: [1] }),
        BOOKING({ id: 3, title: 'Live <Game>', channel_name: 'Sky', status: 'recording', program_start: LATER + 1, conflictsWith: [4] }),
        BOOKING({ id: 4, title: 'Other', channel_name: null, program_start: LATER + 2, conflictsWith: [3], beatenBy: [3, 99] })
    ]);
    const rows = elements['scheduled-recordings-list'].innerHTML.split('<li>').slice(1);
    assert.match(rows[0], /rec-clash" data-clash>Clashes with Final \(ESPN\): this one records</);
    assert.match(rows[1], /rec-clash is-warn" data-clash>Will not record: clashes with Derby \(Fox\)</);
    assert.match(rows[2], />Clashes with Other \(unknown channel\): this one records</);
    assert.match(rows[3], />Will not record: clashes with Live &lt;Game&gt; \(Sky\), another recording</, 'escaped, an unknown one named');
    const labels = (id) => { page.openBooking(String(id)); const last = popups[popups.length - 1]; last.close(); return last.labels().join(', '); };
    assert.equal(labels(1), 'Cancel recording');
    assert.equal(labels(2), 'Cancel recording, Record this one instead');
    assert.equal(labels(3), 'Stop recording');
    // what the press may cost is said beside it; one recording now is never stopped by it
    const said = (id) => { page.openBooking(String(id)); const last = popups[popups.length - 1]; last.close(); return JSON.stringify(last.spec); };
    assert.match(said(2), /If you record this one instead, you may lose Derby \(Fox\)\./);
    assert.match(said(2), /Other recordings at the same time may start late or be missed\./);
    assert.doesNotMatch(said(4), /you may lose/, 'one recording now, and one that has finished');
    assert.match(said(4), /Other recordings at the same time may start late or be missed\./);
    assert.doesNotMatch(said(1), /you may lose|start late or be missed/);
});

test('waiting: the reason is written out in the row', () => {
    const { page, elements } = recordingsPage();
    page.renderScheduled([BOOKING({ status: 'waiting', error: "another stream is using the provider's only connection" }), BOOKING({ id: 2, status: 'waiting' })]);
    const html = elements['scheduled-recordings-list'].innerHTML;
    assert.match(html, />Waiting: another stream is using the provider&#39;s only connection</);
    assert.match(html, />Waiting for a provider someone is watching</);
});

test('Scheduled: bookings under their day in time order, one recording since yesterday under Today, a waiting game among them', () => {
    const { page, elements, context, popups } = recordingsPage();
    const midday = new Date(); midday.setHours(12, 0, 0, 0);
    const day = 86400e3, at = (d, h = 0) => midday.getTime() + d * day + h * 3600e3;
    page.data.rules = [{ id: 7, kind: 'game', match: 'Fulham v Everton', sport: 'Football', enabled: true, waiting: true, gameStart: at(1, 1) },
        { id: 8, kind: 'team', match: 'Arsenal', sport: 'Football', enabled: true }, { id: 9, kind: 'series', match: 'Bluey', newOnly: true, enabled: true }];
    page.renderScheduled([BOOKING({ id: 3, title: 'Third', program_start: at(2), rule_id: 9 }), BOOKING({ id: 1, title: 'Now', status: 'recording', program_start: at(-1) }),
        BOOKING({ id: 2, title: 'Second', program_start: at(1), rule_id: 8 })]);
    const html = elements['scheduled-recordings-list'].innerHTML;
    assert.deepEqual([...html.matchAll(/<h3 class="rec-day">([^<]+)</g)].map(m => m[1]), ['Today', 'Tomorrow', context.UI.dayHeading(at(2))]);
    assert.deepEqual([...html.matchAll(/rec-title">([^<]+)</g)].map(m => m[1]), ['Now', 'Second', 'Fulham v Everton', 'Third']);
    assert.match(html, /rec-where">Waiting for a channel</);
    const by = [...html.matchAll(/rec-by"><span>([^<]+)<\/span>(?:<span class="rec-sub">([^<]+))?/g)].map(m => [m[1], m[2]].filter(Boolean).join(': '));
    assert.deepEqual(by, ['One-off', 'Team: Arsenal', 'One-off', 'Series: New episodes']);
    const labels = (open) => { open(); const last = popups[popups.length - 1]; last.close(); return last.labels().join(', '); };
    assert.equal(labels(() => page.openBooking('2')), 'Skip this game');
    assert.equal(labels(() => page.openBooking('3')), 'Skip this episode');
    assert.equal(labels(() => page.openWaitingGame('7')), 'Cancel recording');
});

test('a game shows both sides with a star after a followed one, a booking its competition in words', async () => {
    const teams = [{ name: 'Arsenal', color: '#e20520', logo: null }, { name: 'Chelsea', color: '#144992', logo: null }];
    const { page, elements } = recordingsPage((url) => jsonResponse(url.includes('/sports/follows') || url.includes('/follow') ? { sports: [{ sport: 'Football', teams: ['Arsenal'] }, { sport: 'Netball', teams: ['Chelsea'] }] }
        : url.includes('catalog') ? { sports: [{ leagues: [{ league: 'eng.1', label: 'Premier League' }] }] } : []));
    const game = { sport: 'Football', league: 'eng.1', teams, gameId: 'g1' };
    page.renderRecordings([REC({ id: 1, title: 'Arsenal v Chelsea', started_at: 5, ...game })]);
    page.renderScheduled([BOOKING({ title: 'Arsenal v Chelsea', ...game })]);
    await page.loadNames();
    const card = cardOf(elements['recordings-list'].innerHTML, 1);
    assert.match(card, /gcard-from">Premier League</);
    assert.equal((card.match(/class="star"/g) || []).length, 1, 'only in that sport');
    assert.match(card, /gcard-name">Arsenal<span class="star"/);
    const row = elements['scheduled-recordings-list'].innerHTML;
    assert.match(row, /rec-title">Arsenal<span class="star" aria-hidden="true"> ★<\/span> v Chelsea</);
    assert.match(row, /rec-sub">Premier League</);
});

// 0207, #276: a failed or missed booking can be deleted, at once with an Undo; the server is asked only when the notice
// ends without Undo, then the page is refreshed.
test('0207/#276: Delete on an amber card: gone at once, the request only when the notice ends, then a refresh', async () => {
    const { page, elements, context, requests, calls, asked, popups } = recordingsPage();
    page.renderRecordings(LIBRARY);
    page.renderRecentProblems([BOOKING({ id: 7, title: 'Derby', status: 'failed' })]);
    page.openEntry('problem:7');
    popups[0].press('Delete');
    assert.equal(asked.length, 0, 'no question');
    assert.deepEqual(deletes(calls), [], 'nothing sent yet');
    assert.ok(!elements['recordings-list'].innerHTML.includes('Derby'), 'left at once');
    const [message, options] = lastToast(context);
    assert.equal(message, 'Failed recording deleted');
    assert.equal(options.action.label, 'Undo');
    await options.onEnd('timeout');
    assert.deepEqual(deletes(calls), ['/api/recordings/scheduled/7'], 'DELETE recordings/scheduled/7');
    assert.ok(requests.some(u => u.includes('/recordings/scheduled?include=recent')), 'refreshed after');
});

test('#276: Undo on an amber card sends nothing and puts it back', async () => {
    const { page, elements, context, calls } = recordingsPage();
    page.renderRecordings([]);
    page.renderRecentProblems([BOOKING({ id: 7, title: 'Derby', status: 'failed' })]);
    page.deleteProblem('7');
    const [, options] = lastToast(context);
    options.onEnd('action');
    await options.action.run();
    assert.equal(calls.length, 0, 'no request at all');
    assert.match(elements['recordings-list'].innerHTML, /Derby/);
});

test('0207: how far it was watched is a bar along the foot, none until started, whole once watched; the length at the corner', () => {
    const { page, elements } = recordingsPage();
    page.renderRecordings(LIBRARY);
    const html = elements['recordings-list'].innerHTML, library = html.slice(html.indexOf('id="library-heading"'));
    assert.match(cardOf(library, 2), /gcard-bar"[^>]*><span style="width:50%"/);
    assert.match(cardOf(library, 2), /aria-label="Half watched, ABC, 17 min, [^"]*50% watched"/);
    assert.match(cardOf(library, 1), /width:100%/);
    assert.match(cardOf(library, 1), /, watched"/);
    assert.match(cardOf(library, 3), /width:0%/);
    assert.match(cardOf(library, 3), /gcard-corner pig-amount">2 h 40 min</);
});

test('Continue watching: only what was part watched, newest first, above the Library; it plays on a press', () => {
    const { page, elements } = recordingsPage();
    page.renderRecordings([...LIBRARY, REC({ id: 7, title: 'Newer half', started_at: Date.UTC(2026, 10, 12), position_sec: 100 })]);
    const html = elements['recordings-list'].innerHTML, row = html.slice(0, html.indexOf('id="library-heading"'));
    assert.deepEqual(Object.keys(cardsIn(row)), ['continue:7', 'continue:2']);
    const played = [];
    page.play = (id) => played.push(id);
    page.openEntry('continue:2');
    page.openEntry('recording:3');
    assert.deepEqual(played, [2, 3]);
    page.renderRecordings([LIBRARY[0]]);
    assert.ok(!elements['recordings-list'].innerHTML.includes('Continue watching'), 'no empty row');
});

test('what is missing from a recording is said in its panel; the reason one failed in its pop-up', () => {
    const { page, popups } = recordingsPage();
    assert.equal(page.missingText(LIBRARY[4]), 'Missing the first 12 minutes');
    assert.equal(page.missingText(LIBRARY[5]), 'Stopped before the programme ended');
    assert.equal(page.missingText(LIBRARY[0]), '');
    page.renderRecordings(LIBRARY);
    page.openEntry('recording:4');
    assert.match(popups[0].spec.meta.join('|'), /The provider stopped sending the programme/);
});

test('one rose button at most: none with recordings, "Open the TV Guide" when there are none, and it opens the guide', async () => {
    const went = [];
    const { page, elements } = recordingsPage(undefined, { app: { navigateTo: (p) => went.push(p) } });
    await page.refresh();
    assert.equal((allHtml(elements).match(/btn-primary/g) || []).length, 1);
    assert.match(elements['recordings-list'].innerHTML, /No recordings yet[\s\S]*btn-primary[^>]*>Open the TV Guide</);
    assert.match(elements['scheduled-recordings-list'].innerHTML, /Nothing scheduled/);
    assert.match(elements['recording-rules-list'].innerHTML, /No recurring recordings/);
    page.openGuide();
    assert.deepEqual(went, ['guide']);
    page.renderRecordings(LIBRARY);
    assert.equal((allHtml(elements).match(/btn-primary/g) || []).length, 0);
});

test('#276: the "⋯" menu holds what else can be done; a failed one has none', () => {
    const { page, elements } = recordingsPage();
    page.renderRecordings(LIBRARY);
    const html = elements['recordings-list'].innerHTML;
    assert.match(cardOf(html, 2), /data-action="more" data-id="recording:2" data-key="more:recording:2" aria-haspopup="menu" aria-expanded="false" aria-label="More for Half watched"/);
    const labels = (key) => page.menuItems(key).map(i => `${i.label}${i.danger ? '!' : ''}${i.href ? '@' : ''}`).join(', ');
    assert.equal(labels('recording:2'), 'Start again, Watched, Download@, Find breaks, Delete!, Select several');
    assert.equal(labels('continue:2'), labels('recording:2'));
    assert.equal(labels('recording:1'), 'Unwatched, Download@, Find breaks, Delete!, Select several');
    assert.equal(labels('recording:5'), 'Watched, Download@, Retry finding breaks, Delete!, Select several');
    assert.match(page.menuItems('recording:2').find(i => i.href).href, /^\/api\/recordings\/2\/download/);
    assert.equal(labels('recording:4'), '');
    assert.ok(!cardOf(html, 4).includes('data-action="more"'));
});

test('Watched and Unwatched set every part of a card for this person', async () => {
    const { page, bodies } = recordingsPage((url) => jsonResponse(url.endsWith('/recordings') ? LIBRARY : []));
    page.renderRecordings([REC({ id: 1, title: 'Bluey', started_at: 1, scheduled_id: 1 }), REC({ id: 2, title: 'Bluey', started_at: 2, scheduled_id: 2, watched: true })]);
    await page.menuItems('series:bluey|undefined:ABC').find(i => i.label === 'Watched').run();
    assert.deepEqual(bodies.map(b => b[1]).sort(), ['/recordings/1/position', '/recordings/2/position']);
    assert.ok(bodies.every(b => b[2].watched === true));
});

test('#554: a recording that changed format says so on its card, and is downloaded in parts where a player shows only one', () => {
    const { page, elements, popups } = recordingsPage();
    const items = () => page.menuItems('recording:2');
    /** What the card says in short, and in full behind ⋯ › What is missing. */
    const says = (text) => {
        assert.match(cardOf(elements['recordings-list'].innerHTML, 2), /Changed format · /);
        items().find(i => i.label === 'What is missing').run();
        assert.ok(popups.at(-1).spec.meta.includes(text));
        popups.at(-1).close();
    };
    const row = LIBRARY.find(r => r.id === 2);
    const said = 'The recording went on in another format: in a browser the picture stops at 0:20:00; it continues on Apple TV, iPad and iPhone (downloaded, in VLC). The original is kept.';
    page.renderRecordings([{ ...row, file_path: '/r/a.mp4', segment_original: '/r/a.ts', error: `Gaps: 1, 9 s in all. ${said}` }]);
    says(said);
    const old = 'The recording may have gone on in another format: some of it may not play here. The original is kept too, so it takes up space twice; Download gives the original.';
    page.renderRecordings([{ ...row, file_path: '/r/a.ts', error: `Gaps: 1, 9 s in all. ${old}` }]);
    says(old); // an old .ts kept beside its MP4 says so too
    page.renderRecordings([{ ...row, file_path: '/r/a.mp4', segment_original: '/r/a.ts', error: said }]);
    const links = () => [...items()].filter(i => i.href);
    assert.equal(links().map(l => l.label).join(), 'Download', 'the MP4 holds all of it');
    const segment_parts = JSON.stringify([{ from: 0, bytes: 5, startSec: 0, seconds: 1200 }, { from: 5, bytes: 5, startSec: 1200, seconds: 60 }]);
    page.renderRecordings([{ ...row, file_path: '/r/a.mp4', segment_original: '/r/a.ts', segment_parts }]);
    assert.equal(links().map(l => l.label).join('; '), 'Download; Download part 1, from 0:00:00; Download part 2, from 0:20:00');
    assert.match(links()[2].href, /^\/api\/recordings\/2\/download\?part=2/);
    page.renderRecordings([{ ...row, file_path: '/r/a.ts', segment_original: '/r/a.ts', segment_parts }]);
    assert.equal(links().length, 2, 'not the .ts that shows one of them');
    page.renderRecordings([{ ...row, file_path: '/r/a.mp4', segment_original: null, segment_parts }]);
    assert.equal(links().length, 1, 'not before the original is in its place');
    page.renderRecordings([{ ...row, file_path: '/r/a.ts', segment_original: '/r/a.ts', error: 'Gaps: 1, 9 s in all.' }]);
    assert.doesNotMatch(cardOf(elements['recordings-list'].innerHTML, 2), /Gaps|format/);
    assert.equal(items().filter(i => i.href).length, 1, 'the file is the original');
});

test('#564 the second press of a double click on Delete does not open the filter that takes its place', () => {
    const { page } = recordingsPage();
    let opened = 0;
    page.openFilter = () => opened++;
    const press = (detail) => page.onClick({ detail, target: { closest: () => ({ dataset: { action: 'filter', id: 'filter' } }) } });
    press(2);
    assert.equal(opened, 0);
    press(1);
    press(0); // the keyboard
    assert.equal(opened, 2);
});

test('#276: Delete a recording: gone at once, nothing sent until the notice ends, the refresh does not bring it back', async () => {
    const elements = makeElements();
    const { context, calls, asked } = makeContext(elements, (url) => jsonResponse(url.endsWith('/recordings') ? LIBRARY : []));
    const page = new context.RecordingsPage({});
    await page.refresh();
    page.deleteRecording('2');
    assert.equal(asked.length, 0, 'no question');
    assert.ok(!cardOf(elements['recordings-list'].innerHTML, 2), 'the card left at once');
    const [message, options] = lastToast(context);
    assert.match(message, /^Recording deleted: Half watched, \w/, 'named, with its day (#564)');
    assert.equal(options.action.label, 'Undo');

    await page.refresh();
    assert.ok(!cardOf(elements['recordings-list'].innerHTML, 2), 'the 30 s refresh does not draw a pending item');
    assert.deepEqual(deletes(calls), []);

    await options.onEnd('timeout');
    assert.deepEqual(deletes(calls), ['/api/recordings/2']);
});

test('#276: Undo puts the recording back without a request', async () => {
    const elements = makeElements();
    const { context, calls } = makeContext(elements, () => jsonResponse([]));
    const page = new context.RecordingsPage({});
    page.renderRecordings(LIBRARY);
    page.deleteRecording('3');
    const [, options] = lastToast(context);
    options.onEnd('action');
    await options.action.run();
    assert.ok(cardOf(elements['recordings-list'].innerHTML, 3));
    assert.deepEqual(deletes(calls), []);
});

test('#276: a refused delete brings the recording back and says it could not be deleted', async () => {
    const elements = makeElements();
    const { context, calls } = makeContext(elements, (url, method) => method === 'DELETE' ? failResponse('busy') : jsonResponse(url.endsWith('/recordings') ? LIBRARY : []));
    const page = new context.RecordingsPage({});
    await page.refresh();
    page.deleteRecording('3');
    await lastToast(context)[1].onEnd('timeout');
    assert.deepEqual(deletes(calls), ['/api/recordings/3']);
    assert.ok(cardOf(elements['recordings-list'].innerHTML, 3), 'back on the page');
    const [message, options] = lastToast(context);
    assert.equal(message, 'Could not delete it.', 'a server fault is never printed; the detail goes to the console');
    assert.equal(options.kind, 'error');
});

test('#276: a second delete commits the first (its notice is replaced); the second keeps its own Undo', async () => {
    const elements = makeElements();
    const { context, calls } = makeContext(elements, (url) => jsonResponse(url.endsWith('/recordings') ? LIBRARY : []));
    const page = new context.RecordingsPage({});
    page.renderRecordings(LIBRARY);
    page.deleteRecording('2');
    const first = lastToast(context)[1];
    page.deleteRecording('3');
    const second = lastToast(context)[1];
    await first.onEnd('replaced');
    assert.deepEqual(deletes(calls), ['/api/recordings/2']);
    assert.ok(!cardOf(elements['recordings-list'].innerHTML, 3), 'the second is still pending');
    second.onEnd('action');
    await second.action.run();
    assert.deepEqual(deletes(calls), ['/api/recordings/2']);
    assert.ok(cardOf(elements['recordings-list'].innerHTML, 3));
});

test('#276: leaving the page (pagehide) or hiding the tab sends what is pending at once, with keepalive', async () => {
    const elements = makeElements();
    const { context, calls, fire, document } = makeContext(elements, () => jsonResponse([]));
    const page = new context.RecordingsPage({});
    page.renderRecordings(LIBRARY);
    page.renderRules([{ id: 8, kind: 'sport', match: 'AFL', enabled: true, upcoming: 0 }]);
    page.deleteRecording('2');
    fire('window', 'pagehide');
    await new Promise(setImmediate);
    assert.deepEqual(calls.filter(c => c[0] === 'DELETE'), [['DELETE', '/api/recordings/2', true]]);
    assert.equal(calls.filter(c => c[0] === 'DELETE').length, 1, 'sent once');

    page.deleteRule('8');
    document.hidden = true;
    fire('window', 'visibilitychange'); // fired at the document, it bubbles to the window, where UI.undoable listens
    await new Promise(setImmediate);
    assert.deepEqual(calls.filter(c => c[0] === 'DELETE')[1], ['DELETE', '/api/recordings/rules/8', true]);
});

test('#276: Cancel a scheduled recording: Undo, no question; Stop on one recording asks first, then stops at once', async () => {
    const elements = makeElements();
    const NOW = { id: 6, title: 'Now', status: 'recording', program_start: 1, program_end: 2 };
    const { context, calls, asked } = makeContext(elements, (url) => jsonResponse(url.includes('/scheduled') ? [NOW] : []));
    const page = new context.RecordingsPage({});
    page.renderScheduled([{ id: 5, title: 'Later', status: 'scheduled', program_start: 1, program_end: 2 }, NOW]);
    page.cancelScheduled('5');
    assert.equal(asked.length, 0);
    assert.deepEqual(cancels(calls), []);
    assert.ok(!elements['scheduled-recordings-list'].innerHTML.includes('data-id="5"'));
    const [message, options] = lastToast(context);
    assert.equal(message, 'Recording cancelled');
    await options.onEnd('timeout');
    assert.deepEqual(cancels(calls), ['/api/recordings/scheduled/5/cancel']);
    assert.deepEqual(deletes(calls), [], 'never the DELETE');

    await page.cancelScheduled('6');
    assert.equal(JSON.stringify(asked), '[{"stop":"Now"}]', 'Stop asks first');
    assert.deepEqual(cancels(calls), ['/api/recordings/scheduled/5/cancel', '/api/recordings/scheduled/6/cancel'], 'and stops at once');
});

// #276 review (Opus low 3): a schedule that starts recording inside the 10 s was stopped by the delayed cancel, without
// the confirmation Stop asks for. The cancel is not sent then: the item comes back with a notice saying why.
test('#276 review: a cancel whose recording has started in the 10 s is not sent; the item comes back and the notice says why', async () => {
    const elements = makeElements();
    const later = Date.now() + 3600e3;
    let status = 'scheduled';
    const { context, calls } = makeContext(elements, (url) => jsonResponse(url.includes('/scheduled')
        ? [{ id: 5, title: 'Later', status, program_start: later, program_end: later + 1 }] : []));
    const page = new context.RecordingsPage({});
    await page.refresh();
    page.cancelScheduled('5');
    const [, notice] = lastToast(context);
    status = 'recording'; // the server starts it while the notice is up
    await notice.onEnd('timeout');
    assert.deepEqual(cancels(calls), [], 'nothing stopped');
    assert.ok(elements['scheduled-recordings-list'].innerHTML.includes('data-id="5"'), 'back on the page');
    assert.match(elements['scheduled-recordings-list'].innerHTML, />Recording</);
    assert.equal(lastToast(context)[0], 'Later has started recording, so it was not cancelled.');
});

test('#276 review: leaving the page decides from what the page holds: the shared feed or a start already passed keeps it', async () => {
    for (const how of ['feed', 'time']) {
        const elements = makeElements();
        const start = how === 'time' ? Date.now() + 60e3 : Date.now() + 3600e3; // a 2-minute lead-in has begun
        const { context, calls, fire } = makeContext(elements, () => jsonResponse([]));
        const app = { recordingsFeed: { latest: how === 'feed' ? [{ id: 5 }] : [] } };
        const page = new context.RecordingsPage(app);
        page.renderScheduled([{ id: 5, title: 'Later', status: 'scheduled', program_start: start, program_end: start + 1, pre_buffer_min: 2 }]);
        page.cancelScheduled('5');
        fire('window', 'pagehide');
        await new Promise(setImmediate);
        assert.deepEqual(cancels(calls), [], how);
    }
    // One not started is cancelled as before, with keepalive.
    const elements = makeElements();
    const { context, calls, fire } = makeContext(elements, () => jsonResponse([]));
    const page = new context.RecordingsPage({ recordingsFeed: { latest: [] } });
    const start = Date.now() + 3600e3;
    page.renderScheduled([{ id: 5, title: 'Later', status: 'scheduled', program_start: start, program_end: start + 1, pre_buffer_min: 2 }]);
    page.cancelScheduled('5');
    fire('window', 'pagehide');
    await new Promise(setImmediate);
    assert.deepEqual(cancelCalls(calls), [['POST', '/api/recordings/scheduled/5/cancel', true]]);
});

// Codex sign-off (high): a cancel reading the list fresh before it sends was invisible to sign-out and pagehide.
test('sign-out while a cancel is still reading the list: the cancel is sent at once with the sign-in, and awaited', async () => {
    const elements = makeElements();
    const start = Date.now() + 3600e3;
    let reads = 0;
    const { context, calls } = makeContext(elements, (url, method) => {
        if (method === 'GET' && url.includes('/scheduled')) { reads++; return reads === 1 ? jsonResponse([{ id: 5, title: 'Later', status: 'scheduled', program_start: start, program_end: start + 1 }]) : new Promise(() => {}); }
        return jsonResponse([]);
    });
    Object.assign(context, { setTimeout, clearTimeout }); // the bound sign-out keeps
    const headers = [];
    const fetch = context.fetch;
    context.fetch = (url, opts = {}) => { if (opts.method === 'POST') headers.push(opts.headers.Authorization); return fetch(url, opts); };
    const page = new context.RecordingsPage({ recordingsFeed: { latest: [] } });
    await page.loadScheduled();
    page.cancelScheduled('5');
    lastToast(context)[1].onEnd('timeout'); // the commit starts its fresh read, which never answers
    await new Promise(setImmediate);
    assert.deepEqual(cancels(calls), []);
    await vm.runInContext('UI.flushPending(5000)', context); // what sign-out awaits
    assert.deepEqual(cancelCalls(calls), [['POST', '/api/recordings/scheduled/5/cancel', true]]);
    assert.deepEqual(headers, ['Bearer tok'], 'with the sign-in, before it is revoked');
});

test('#564 a booking waiting for a connection past its start is cancelled when the page goes, not said to have started', async () => {
    const elements = makeElements();
    const start = Date.now() - 600e3;
    const { context, calls, fire } = makeContext(elements, (url, method) => (method === 'GET' && url.includes('/scheduled')
        ? jsonResponse([{ id: 5, title: 'Later', status: 'waiting', program_start: start, program_end: start + 3600e3 }]) : jsonResponse([])));
    const page = new context.RecordingsPage({ recordingsFeed: { latest: [] } });
    await page.loadScheduled();
    page.cancelScheduled('5');
    fire('window', 'pagehide');
    for (let i = 0; i < 5; i++) await new Promise(setImmediate);
    assert.deepEqual(cancelCalls(calls), [['POST', '/api/recordings/scheduled/5/cancel', true]]);
});

test('pagehide while a cancel is reading the list: one keepalive cancel, or none when it has started recording', async () => {
    for (const started of [false, true]) {
        const elements = makeElements();
        const start = Date.now() + 3600e3;
        let reads = 0;
        const { context, calls, fire } = makeContext(elements, (url, method) => {
            if (method === 'GET' && url.includes('/scheduled')) { reads++; return reads === 1 ? jsonResponse([{ id: 5, title: 'Later', status: 'scheduled', program_start: start, program_end: start + 1 }]) : new Promise(() => {}); }
            return jsonResponse([]);
        });
        const page = new context.RecordingsPage({ recordingsFeed: { latest: started ? [{ id: 5 }] : [] } });
        await page.loadScheduled();
        page.cancelScheduled('5');
        lastToast(context)[1].onEnd('timeout');
        await new Promise(setImmediate);
        fire('window', 'pagehide');
        fire('window', 'pagehide');
        for (let i = 0; i < 5; i++) await new Promise(setImmediate);
        assert.deepEqual(cancelCalls(calls), started ? [] : [['POST', '/api/recordings/scheduled/5/cancel', true]], `started=${started}`);
    }
});

test('the normal delete goes with keepalive too, so leaving while it is on its way does not drop it', async () => {
    const elements = makeElements();
    const { context, calls } = makeContext(elements, () => jsonResponse([]));
    const page = new context.RecordingsPage({});
    page.renderRecordings(LIBRARY);
    page.deleteRecording('2');
    await lastToast(context)[1].onEnd('timeout');
    assert.deepEqual(calls.filter(c => c[0] === 'DELETE'), [['DELETE', '/api/recordings/2', true]]);
});

test('#276: declining to stop stops nothing', async () => {
    const elements = makeElements();
    const { context, calls } = makeContext(elements, () => jsonResponse([]), { answer: false });
    const page = new context.RecordingsPage({});
    page.renderScheduled([{ id: 6, title: 'Now', status: 'recording', program_start: 1, program_end: 2 }]);
    await page.cancelScheduled('6');
    assert.deepEqual(calls, []);
});

test('#276: Stop a rule: Undo, the request when the notice ends', async () => {
    const elements = makeElements();
    const { context, calls } = makeContext(elements, () => jsonResponse([]));
    const page = new context.RecordingsPage({});
    page.renderRules([{ id: 1, kind: 'sport', match: 'AFL', enabled: true, upcoming: 2 }]);
    page.deleteRule('1', 'Stopped recording AFL games');
    assert.ok(!elements['recording-rules-list'].innerHTML.includes('AFL'));
    const [message, options] = lastToast(context);
    assert.equal(message, 'Stopped recording AFL games');
    await options.onEnd('closed');
    assert.deepEqual(deletes(calls), ['/api/recordings/rules/1']);
});

test('Delete on a card: one still recording asks first (it stops it), one put together by title asks, a game\'s parts do not', async () => {
    const part = (id, over) => REC({ id, title: 'Test match', gameId: 'g1', sport: 'Cricket', started_at: id, ...over });
    const { page, asked, context } = recordingsPage(undefined, { answer: false });
    page.renderRecordings([part(1), part(2), REC({ id: 3, title: 'Now', status: 'recording', started_at: 3 }), REC({ id: 4, title: 'Bluey', started_at: 4, scheduled_id: 1 }), REC({ id: 5, title: 'Bluey', started_at: 5, scheduled_id: 2 })]);
    const remove = (key) => page.menuItems(key).find(i => i.label === 'Delete').run();
    await remove('recording:3');
    assert.match(asked[0].title, /Stop and delete Now\?/);
    await remove('series:bluey|undefined:ABC');
    assert.match(asked[1].title, /Delete these 2 recordings\?/);
    assert.equal(context.toasts.length, 0, 'both declined');
    await remove('game:g1');
    assert.equal(asked.length, 2);
    assert.equal(lastToast(context)[0], '2 recordings deleted');
});

test('#276: loading: placeholder shapes and a status line, nothing else', () => {
    const { elements } = recordingsPage(() => new Promise(() => {}));
    for (const [id, shape] of [['recordings-list', 'rec-sk-card'], ['scheduled-recordings-list', 'rec-sk-row'], ['recording-rules-list', 'rec-sk-row']]) {
        const html = elements[id].innerHTML;
        assert.match(html, new RegExp(`aria-hidden="true"[\\s\\S]*${shape}`), id);
        assert.equal((html.match(/role="status"/g) || []).length, 1, id);
    }
});

test('#276: one list failing: the others still draw, the failed one says so in place with Try again, never the raw error', async () => {
    const { page, elements } = recordingsPage((url) => url.includes('/rules') ? failResponse('SECRET-BOOM') : jsonResponse(url.endsWith('/recordings') ? LIBRARY : []));
    await page.refresh();
    assert.ok(cardOf(elements['recordings-list'].innerHTML, 2), 'recordings drawn');
    assert.match(elements['recording-rules-list'].innerHTML, /state-error[\s\S]*The recurring recordings could not be loaded\.[\s\S]*>Try again</);
    assert.equal(elements['recordings-page-state'].hidden, true);
    assert.ok(!allHtml(elements).includes('SECRET-BOOM'));
});

test('#276: everything failing: one page-level error with Try again', async () => {
    const { page, elements } = recordingsPage(() => failResponse('SECRET-BOOM'));
    await page.refresh();
    const state = elements['recordings-page-state'];
    assert.equal(state.hidden, false);
    assert.match(state.innerHTML, /Recordings could not be loaded[\s\S]*btn-primary[^>]*>Try again</);
    for (const id of ['recorded-section', 'scheduled-section', 'recurring-section']) assert.equal(elements[id].hidden, true, id);
    assert.ok(!allHtml(elements).includes('SECRET-BOOM'));
});

test('#661: one missed refresh keeps the lists on the screen and says so; the next good one takes the note away', async () => {
    let down = false;
    const { page, elements } = recordingsPage((url) => down ? failResponse('SECRET-BOOM') : jsonResponse(url.endsWith('/recordings') ? LIBRARY : []));
    await page.refresh();
    const before = elements['recordings-list'].innerHTML, note = elements['recordings-page-state'];
    down = true;
    await page.refresh();
    assert.equal(elements['recordings-list'].innerHTML, before);
    assert.match(elements['scheduled-recordings-list'].innerHTML, /Nothing scheduled/);
    assert.equal(elements['recorded-section'].hidden, false);
    assert.equal(note.hidden, false);
    assert.match(note.innerHTML, /Could not be refreshed just now/);
    down = false;
    await page.refresh();
    assert.deepEqual([note.hidden, note.innerHTML], [true, '']);
});

test('#276: every date on the page goes through ui.js (no toLocaleString)', () => {
    const src = webSource('js/pages/RecordingsPage.js');
    assert.doesNotMatch(src, /toLocale(Date|Time)?String/);
    for (const call of ['dateTime', 'date', 'clock', 'dayHeading', 'dayTime']) assert.match(src, new RegExp(`UI\\.${call}\\(`), call);
});

test('UI.dayHeading and UI.dayTime: Today, Tomorrow, then the day and date', () => {
    const { context } = recordingsPage();
    const at = (d, h) => { const t = new Date(2026, 2, 5 + d, h); return t.getTime(); }, now = at(0, 9);
    assert.equal(context.UI.dayHeading(at(0, 23), { now }), 'Today');
    assert.equal(context.UI.dayHeading(at(1, 1), { now }), 'Tomorrow');
    assert.match(context.UI.dayHeading(at(2, 1), { now }), /^Saturday,? 7 March$/);
    assert.match(context.UI.dayTime(at(0, 15), { now }), /^Today 3:00/);
});

test('0207: resume time is shown as H:MM:SS', () => {
    const { page } = recordingsPage();
    assert.equal(page.formatClock(3725), '1:02:05');
    assert.equal(page.formatClock(59.9), '0:00:59');
    assert.equal(page.formatClock(-5), '0:00:00');
});

test('0207: the Recordings page scrolls (the .page clip would hide the rest)', () => {
    assert.match(webSource('css/main.css'), /#page-recordings\s*\{[^}]*overflow-y:\s*auto/);
});

test('Recurring: teams, then series, by name, with what each covers and records next', () => {
    const { page, elements, context } = recordingsPage();
    page.data.upcoming = [BOOKING({ id: 5, title: 'Arsenal v Chelsea', rule_id: 1, program_start: LATER + 9 }), BOOKING({ id: 6, title: 'Everton v Arsenal', rule_id: 1 }), BOOKING({ id: 8, title: 'Bluey', rule_id: 2 })];
    page.renderRules([
        { id: 4, kind: 'sport', match: 'AFL', sport: 'Australian football', enabled: true },
        { id: 1, kind: 'team', match: 'Arsenal', sport: 'Football', enabled: true },
        { id: 2, kind: 'series', match: 'Bluey', channelName: 'ABC', newOnly: true, enabled: true },
        { id: 3, kind: 'series', match: 'Gardening <Australia>', channelName: 'ABC', enabled: true }
    ]);
    const html = elements['recording-rules-list'].innerHTML;
    assert.deepEqual([...html.matchAll(/(?:rec-day|rec-title)">([^<]+)</g)].map(m => m[1]), ['Sports teams', 'AFL', 'Arsenal', 'TV series', 'Bluey', 'Gardening &lt;Australia&gt;']);
    assert.deepEqual([...html.matchAll(/<span class="rec-where">([^<]+)</g)].map(m => m[1]), ['Every game', 'Your football competitions', 'New episodes', 'Every episode']);
    const when = context.UI.dayTime(LATER);
    assert.deepEqual([...html.matchAll(/rec-by"><span>([^<]+)<\/span>(?:<span class="rec-sub pig-amount">([^<]+))?/g)].map(m => [m[1], m[2]].filter(Boolean).join(' | ')),
        ['No upcoming games', `Everton v Arsenal | ${when}`, when, 'No new episodes']);
});

test('a team is stopped from its pop-up, at once with an Undo; a series can also be set to new episodes only (#62)', async () => {
    const { page, popups, bodies, context } = recordingsPage();
    page.renderRules([{ id: 1, kind: 'team', match: 'Arsenal', sport: 'Football', enabled: true }, { id: 2, kind: 'series', match: 'Bluey', channelName: 'ABC', newOnly: false, enabled: true }]);
    page.openRule('1');
    assert.deepEqual(popups[0].labels(), ['Stop recording Arsenal games']);
    popups[0].press('Stop recording Arsenal games');
    assert.equal(lastToast(context)[0], 'Stopped recording Arsenal games');
    assert.deepEqual(bodies, [], 'nothing sent yet');
    page.openRule('2');
    assert.equal(popups[1].rows()[0].on, false);
    await popups[1].press('New episodes only');
    assert.deepEqual(bodies, [['PUT', '/recordings/rules/2', { newOnly: true }]]);
});

// #347: a schedule whose cancel is under way is listed `cancelling`: shown so, with nothing more to do to it.
test('#347: a cancelling booking reads "Cancelling…" and opens nothing', () => {
    const { page, elements, popups } = recordingsPage();
    page.renderScheduled([BOOKING({ id: 5, status: 'cancelling', conflictsWith: [6], beatenBy: [6] }), BOOKING({ id: 6, title: 'Final' })]);
    assert.match(elements['scheduled-recordings-list'].innerHTML, /rec-start pig-amount">Cancelling…</);
    page.openBooking('5');
    assert.equal(popups.length, 0);
});

test('recording now: the rose dot and the red word, on the card and the row; pressed, it can be watched from the start or live', () => {
    const { page, elements, popups } = recordingsPage();
    page.renderRecordings([REC({ id: 1, title: 'Now', status: 'recording', watch_live: true, started_at: 5 }), REC({ id: 2, title: 'Not yet', status: 'recording', watch_live: false, started_at: 4 })]);
    page.renderScheduled([BOOKING({ id: 6, title: 'Now', status: 'recording' })]);
    assert.match(cardOf(elements['recordings-list'].innerHTML, 1), /gcard-corner is-recording[^>]*><span class="rec-dot" aria-hidden="true"><\/span>Recording</);
    assert.match(elements['scheduled-recordings-list'].innerHTML, /rec-now"><span class="rec-dot" aria-hidden="true"><\/span>Recording</);
    const played = [];
    page.play = (...args) => played.push(JSON.stringify(args));
    page.openEntry('recording:1');
    assert.deepEqual(popups[0].labels(), ['Watch from start', 'Watch from live']);
    popups[0].press('Watch from live');
    assert.deepEqual(played, ['[1,{"watch":true,"live":true}]']);
    page.openEntry('recording:2');
    assert.deepEqual(popups[1].labels(), ['Delete'], 'nothing to watch yet');
});

test('a refresh while a pop-up is open waits for it to close, so its button is still there to go back to', () => {
    const { page, elements, popups } = recordingsPage();
    page.renderScheduled([BOOKING({ id: 1 })]);
    page.openBooking('1');
    page.renderScheduled([BOOKING({ id: 2, title: 'Fresh' })]);
    assert.doesNotMatch(elements['scheduled-recordings-list'].innerHTML, /Fresh/);
    popups[0].close();
    assert.match(elements['scheduled-recordings-list'].innerHTML, /Fresh/);
});

test('a part-watched recording asks Resume or Start again before the player opens; leaving the question plays nothing', async () => {
    for (const offline of [false, true]) { // the place is the server's; the page's own when it cannot be read
        const { page, popups, requests } = recordingsPage((url) => !url.includes('/position') ? jsonResponse([]) : offline ? failResponse('x') : jsonResponse({ position_sec: 700, watched: false }));
        page.renderRecordings([REC({ id: 7, title: 'News', started_at: 5, duration_sec: 1800, position_sec: 600 })]);
        page.play(7);
        await settle();
        assert.equal(popups.length, 1);
        assert.deepEqual(popups[0].rows().map(r => [r.label, r.value].filter(Boolean).join(' ')), [`Resume ${offline ? '0:10:00' : '0:11:40'}`, 'Start again']);
        popups[0].close();
        await new Promise(r => setTimeout(r, 5));
        assert.ok(!requests.some(u => u.includes('/playback')), 'nothing is prepared');
    }
});

test('a recording that is not whole says so on its card, in a few words, and in full to a screen reader', () => {
    const { page, html } = recordingsPage();
    page.renderRecordings(LIBRARY);
    assert.match(cardOf(html('recordings-list'), 5), /12 min missing · /);
    assert.match(cardOf(html('recordings-list'), 5), /Missing the first 12 minutes/);
    assert.match(cardOf(html('recordings-list'), 6), /Cut short · /);
    assert.doesNotMatch(cardOf(html('recordings-list'), 3), /missing|Cut short/);
});

test('Delete on a card asks first whichever of its recordings is still being made; from Continue watching only that one goes', async () => {
    const part = (id, over) => REC({ id, title: 'Test match', gameId: 'g1', started_at: id, ...over });
    const { page, asked, context } = recordingsPage(undefined, { answer: false });
    page.renderRecordings([part(1), part(2, { status: 'recording' }), part(3)]);
    await page.menuItems('game:g1').find(i => i.label === 'Delete').run();
    assert.match(asked[0].title, /Stop and delete Test match\?/);
    page.renderRecordings([part(1, { position_sec: 500 }), part(2)]);
    await page.menuItems('continue:1').find(i => i.label === 'Delete').run();
    assert.match(lastToast(context)[0], /^Recording deleted: Test match, /, 'one, not the game');
});

test('choosing several: what a filter hides is let go, and a recording a refresh adds to a chosen card is never deleted with it', async () => {
    const episode = (id, over) => REC({ id, title: 'Bluey', started_at: id, scheduled_id: id, ...over });
    const { page, asked, context } = recordingsPage();
    page.renderRecordings([episode(4), episode(5), REC({ id: 9, title: 'Watched', started_at: 9, watched: true })]);
    page.startSelecting(null);
    page.togglePicked('recording:9');
    page.view.filter.status = 'new';
    page.draw();
    assert.equal(page.view.selected.size, 0, 'a card no longer shown is never deleted with the rest');
    page.togglePicked('series:bluey|undefined:ABC');
    context.PopUp.ask = async (question) => { asked.push(question.title); if (asked.length === 1) page.data.recordings.push(episode(6)); return true; };
    await page.deleteSelected();
    assert.deepEqual(asked, ['Delete these 2 recordings?']);
    assert.equal(lastToast(context)[0], '2 recordings deleted');
    assert.ok(!page.pending.has('recording:6'), 'the one that came while it asked');
});

// A game's card holds every part of it, so a refresh can add one before the page is drawn again (or after it was chosen).
test('Delete, on several or from one card\'s menu, takes only the recordings the person saw on it', async () => {
    const part = (id, over) => REC({ id, title: 'Collingwood v Carlton', gameId: 'espn:australian-football/afl:1', started_at: id, scheduled_id: id, ...over });
    const start = () => {
        const h = recordingsPage();
        h.page.renderRecordings([part(1), part(2)]);
        return { ...h, key: h.page.allEntries()[0].key };
    };
    for (const redrawn of [false, true]) {
        const { page, key } = start();
        page.startSelecting(null);
        page.togglePicked(key);
        page.data.recordings.push(part(3));
        if (redrawn) page.draw();
        await page.deleteSelected();
        assert.deepEqual([...page.pending.keys()].sort(), ['recording:1', 'recording:2'], `chosen, redrawn=${redrawn}`);
    }
    const chosen = start();
    chosen.page.startSelecting(null);
    chosen.page.data.recordings.push(part(3)); // read, not drawn yet: the press is on the card with two parts
    chosen.page.togglePicked(chosen.key);
    await chosen.page.deleteSelected();
    assert.ok(!chosen.page.pending.has('recording:3'));

    const { page, key } = start();
    page.data.recordings.push(part(3, { status: 'recording' }));
    await page.menuItems(key).find(r => r.label === 'Delete').run();
    assert.deepEqual([...page.pending.keys()].sort(), ['recording:1', 'recording:2'], 'from the menu, and the one being recorded goes on');
});

test('Select several from a card\'s menu chooses what the card showed; a booking is cancelled as its pop-up showed it', async () => {
    const part = (id) => REC({ id, title: 'Collingwood v Carlton', gameId: 'espn:australian-football/afl:1', started_at: id, scheduled_id: id });
    const { page } = recordingsPage();
    page.renderRecordings([part(1), part(2)]);
    const { key } = page.allEntries()[0], select = page.menuItems(key).find(r => r.label === 'Select several');
    page.renderRecordings([part(1), part(2), part(3)]); // drawn again behind the open menu
    select.run();
    await page.deleteSelected();
    assert.deepEqual([...page.pending.keys()].sort(), ['recording:1', 'recording:2']);

    const start = Date.now() + 3600e3, row = { id: 5, title: 'Later', status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', program_start: start, program_end: start + 1 };
    const bodies = [];
    let rows = [row];
    const { context } = makeContext(makeElements(), (url) => jsonResponse(url.includes('/scheduled') ? rows : []));
    const fetch = context.fetch;
    context.fetch = (url, opts = {}) => { if (opts.method === 'POST') bodies.push(JSON.parse(opts.body)); return fetch(url, opts); };
    const there = new context.RecordingsPage({ recordingsFeed: { latest: [] } });
    await there.loadScheduled();
    let shown;
    there.popUp = (spec) => { shown = spec; };
    there.openBooking('5');
    rows = [{ ...row, channel_item_id: 'pos_7', channel_stable_id: 's7' }]; // moved elsewhere, and read behind the pop-up
    await there.loadScheduled();
    shown.rows[0].run();
    lastToast(context)[1].onEnd('timeout');
    for (let i = 0; i < 12; i++) await new Promise(setImmediate);
    assert.equal(bodies[0].expect.stableId, 's1');
});

test('each recording in a card\'s pop-up has a menu of its own: what a single one offers, for that one alone', async () => {
    const episode = (id, over) => REC({ id, title: 'Bluey', started_at: id, scheduled_id: id, ...over });
    const { page, asked, popups, context } = recordingsPage();
    page.renderRecordings([episode(4, { ad_detect_status: 'done' }), episode(5, { position_sec: 300 }), episode(6, { status: 'recording' })]);
    page.openEntry(page.allEntries()[0].key);
    const menus = Object.fromEntries(popups[0].spec.rows.map((row, i) => [page.allEntries()[0].items[i].id, row.more()]));
    const labels = (id) => [...menus[id]].map(r => r.label);
    assert.deepEqual(labels(4), ['Watched', 'Download', 'Find breaks again', 'Delete']);
    assert.deepEqual(labels(5), ['Start again', 'Watched', 'Download', 'Find breaks', 'Delete']);
    assert.deepEqual(labels(6), ['Delete']);
    assert.match(menus[4][1].href, /recordings\/4\//);
    await menus[5].find(r => r.label === 'Delete').run();
    assert.deepEqual([...page.pending.keys()], ['recording:5'], 'only that episode');
    assert.equal(asked.length, 0, 'one recording is not the series: Undo is enough');
    assert.match(lastToast(context)[0], /^Recording deleted: Bluey, /);
});

test('Cancel in a pop-up whose booking was moved and has begun meanwhile stops nothing; begun where it was, it asks first', async () => {
    const start = Date.now() + 60000, row = { id: 5, title: 'Later', status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', program_start: start, program_end: start + 3600e3 };
    for (const [now, stops] of [[{ channel_item_id: 'pos_7', channel_stable_id: 's7' }, false], [{ program_start: start - 3600e3 }, false], [{ channel_item_id: 'pos_9' }, true]]) {
        const { page, calls, asked, context } = recordingsPage((url) => jsonResponse(url.includes('/scheduled') ? [{ ...row, ...now, status: 'recording' }] : []));
        page.data.upcoming = [{ ...row, ...now, status: 'recording' }];
        await page.cancelScheduled(5, { shown: row });
        assert.equal(cancels(calls).length, stops ? 1 : 0, JSON.stringify(now));
        assert.equal(asked.length, stops ? 1 : 0);
        if (!stops) assert.equal(lastToast(context)[0], 'Later is no longer set to record there, so nothing was cancelled.');
    }
});

test('a cancel says which channel and airing it is for; refused as started or moved meanwhile, it says so and shows the list again', async () => {
    const start = Date.now() + 3600e3, row = { id: 5, title: 'Later', status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', channel_stable_id: 's1', program_start: start, program_end: start + 1 };
    for (const [code, words] of [['started', 'Later has started recording, so it was not cancelled.'], ['moved', 'Later is no longer set to record there, so nothing was cancelled.']]) {
        const bodies = [];
        let reads = 0;
        const { context } = makeContext(makeElements(), (url, method) => {
            if (method === 'GET' && url.includes('/scheduled')) reads++;
            if (method === 'POST' && url.endsWith('/cancel')) return jsonResponse({ error: 'No.', code, status: 'scheduled' }, 409);
            return jsonResponse(url.includes('/scheduled') ? [row] : []);
        });
        const fetch = context.fetch;
        context.fetch = (url, opts = {}) => { if (opts.method === 'POST') bodies.push(JSON.parse(opts.body)); return fetch(url, opts); };
        const page = new context.RecordingsPage({ recordingsFeed: { latest: [] } });
        await page.loadScheduled();
        page.cancelScheduled('5');
        const [, options] = lastToast(context), before = reads;
        options.onEnd('timeout');
        for (let i = 0; i < 12; i++) await new Promise(setImmediate);
        assert.deepEqual(bodies, [{ notStarted: true, expect: { sourceId: 1, channelItemId: 'pos_4', stableId: 's1', programStart: start } }]);
        assert.equal(lastToast(context)[0], words);
        assert.ok(reads > before + 1, 'read again');
        assert.equal(page.pending.size, 0, 'listed again');
    }
});

test('Undo on several, one of them already on its way: that one stays gone, the others come back', async () => {
    const { page, context } = recordingsPage();
    page.renderRecordings(LIBRARY);
    page.deleteRecordings([1, 2]);
    page.pending.get('recording:1').committing = true;
    lastToast(context)[1].action.run();
    assert.deepEqual([...page.pending.keys()], ['recording:1']);
});
