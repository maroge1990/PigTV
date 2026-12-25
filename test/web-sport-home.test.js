'use strict';
// Sport's home (web design, 22 Dec 2026): Catch up, Live now and Coming up. What is in each, in what order, what a press and
// a menu do, and the rule that must hold (#192, #278): with scores hidden, no score or word that gives one away is anywhere
// in the markup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser, answer, NOW, team, assertNoScores, ctx, page } = require('./helpers/sportWeb');

const H = 3600000, DAY = 24 * H;
const plain = (o) => JSON.parse(JSON.stringify(o));
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };
const session = (id, name, start, extra = {}) => ({ id, league: 'F1', sport: 'Motorsport', title: 'Monaco Grand Prix', competitors: [], session: name, status: 'scheduled',
    start, end: null, channels: [{ sourceId: 3, stableId: 'f', id: '900', name: 'Fox Sports 506 HD', start, end: start + 2 * H }], events: [], progress: {}, broadcastStatus: 'on-tv', ...extra });

/** The page over an answer, its pop-ups kept in `popups`, what it plays in `played`, a stand-in Recordings page. */
async function home({ front = answer(), prefs = { spoilerFree: false }, recordings = [], phone = false, request = () => undefined } = {}) {
    const calls = [], played = [], went = [], popups = [];
    const b = browser({ request: async (m, url, body) => {
        calls.push([m, url, body]);
        const own = request(m, url, body);
        if (own !== undefined) return own;
        return url === '/sports/front' ? plain(front) : url === '/sports/pages/preferences' ? prefs : url === '/recordings' ? recordings : url.startsWith('/recordings/') ? [] : {};
    }, recordings: { schedule: async (d) => { calls.push(['schedule', d]); return { id: 5 }; }, addRule: async (r) => { calls.push(['rule', r]); return { id: 9 }; } } });
    b.context.matchMedia = (q) => ({ matches: phone && /max-width/.test(q), addEventListener() {} });
    b.context.window.VideoPlayer = b.context.VideoPlayer = { qualityWords: (q) => (q && q.label) || 'Unknown quality' };
    b.context.PopUp.open = (spec) => {
        const p = { spec, el: { open: true }, labels: () => Array.from(p.spec.rows.filter(Boolean), r => r.label), press: (label) => p.spec.rows.find(r => r && r.label === label).run(),
            update: (next) => { p.spec = { ...p.spec, ...next }; }, close() { p.el.open = false; p.spec.onClose?.(); } };
        popups.push(p);
        return p;
    };
    const rec = { data: { recordings, rules: [] }, failed: {}, entries: (list) => list.map(row => ({ kind: 'one', key: `r${row.id}`, at: row.started_at, row })), visible: (list) => list,
        faceOf: (x) => ({ gameId: x.row.gameId }), watchStatus: (x) => x.row.watch || 'unwatched', isRecording: (x) => x.row.status === 'recording', async fetchRecordings() {}, loadNames() {},
        cardHtml: (x) => b.context.GameCard.html({ key: x.key, title: x.row.title, label: x.row.title }), openEntry: (key) => went.push(['entry', key]), play: (id, o) => played.push(['recording', id, plain(o)]) };
    const app = { navigateTo: (p) => went.push(p), setLocation: (...a) => went.push(['address', ...a]), openPlayer: async (load) => { await load(); return true; }, pages: { recordings: rec },
        channelList: { channels: [{ sourceId: 1, stableId: 's1', id: 'p1' }, { sourceId: 1, stableId: 's9', id: 'p9' }], loadSources: async () => {}, loadChannels: async () => {}, selectChannel: async (d) => played.push(['channel', d.channelId]) } };
    const p = page(b, app);
    await p.show('');
    await settle();
    const col = (id) => { const m = new RegExp(`data-col="${id}"[\\s\\S]*?</section>`).exec(p.root.innerHTML); return m ? m[0] : null; };
    const ids = (id) => [...(col(id) || '').matchAll(/class="gcard-hit" data-action="[\w-]+" data-id="([^"]+)"/g)].map(m => m[1]);
    const menu = (id) => Array.from(p.gameMenu(id), r => r.label);
    return { b, p, calls, played, went, popups, rec, app, col, ids, menu, html: () => p.root.innerHTML };
}

test('the three lists: live games, your own first; what is to come by its start, your own first; a game that is over is in neither', async () => {
    const h = await home();
    assert.deepEqual(h.ids('live'), ['ars', 'pen', 'nfl', 'cri']);
    assert.deepEqual(h.ids('coming'), ['f1', 'nxt']);
    assert.doesNotMatch(h.html(), /Aston Villa/);
    assert.match(h.col('live'), /Live now <span class="sh-count pig-amount">4<\/span>/);
});

test('Coming up: a race weekend is one card, at its next session; a next round, days away, comes last', async () => {
    const f = answer();
    f.games = f.games.filter(g => g.id !== 'f1');
    f.games.push(session('m3', 'Race', NOW + 2 * DAY, { followed: true, recording: { scheduleId: 8, status: 'scheduled' } }), session('m1', 'Practice 1', NOW + 3 * H, { followed: true }), session('m2', 'Qualifying', NOW + DAY),
        { ...f.games.find(g => g.id === 'nxt'), id: 'round', title: 'Leeds v Wolves', competitors: [team('Leeds'), team('Wolves')], recording: null, nextRound: true, followed: true, start: NOW + 5 * DAY });
    const h = await home({ front: f });
    assert.deepEqual(h.ids('coming'), ['m1', 'nxt', 'round']);
    assert.match(h.col('coming'), /aria-label="Monaco Grand Prix, Practice 1 · Oscar Piastri, F1, [^"]*set to record"/, 'followed and marked for any of its sessions');
});

test('Catch up: sport recordings not watched to their end, one recording now first, then the newest; its count and its button', async () => {
    const row = (id, o = {}) => ({ id, title: `Game ${id}`, gameId: `g${id}`, status: 'completed', started_at: id, ...o });
    const h = await home({ recordings: [row(1), row(2, { status: 'recording' }), row(3), row(4, { watch: 'watched' }), row(5, { gameId: null }), row(6, { watch: 'partial' })] });
    assert.deepEqual(h.ids('catchUp'), ['r2', 'r6', 'r3', 'r1']);
    h.p.onAction('open', { getAttribute: () => 'r3' });
    h.p.onAction('all-recordings', { getAttribute: () => null });
    assert.deepEqual(h.went, [['entry', 'r3'], 'recordings']);
    h.rec.data = null; h.rec.failed = { recordings: true };
    h.p.render();
    assert.match(h.col('catchUp'), /The recordings could not be loaded/);
});

test('an empty column gives its place to one with more cards than its lane; otherwise it stays and says so', () => {
    const { V } = browser();
    const cols = (catchUp, live, coming) => plain(V.columnsFor({ catchUp, live, coming })).map(c => `${c.id}:${c.lanes}`);
    assert.deepEqual(cols(5, 5, 5), ['catchUp:1', 'live:1', 'coming:1']);
    assert.deepEqual(cols(0, 5, 5), ['live:2', 'coming:1']);
    assert.deepEqual(cols(5, 0, 5), ['catchUp:1', 'coming:2']);
    assert.deepEqual(cols(0, 0, 9), ['coming:3']);
    assert.deepEqual(cols(0, 3, 2), ['catchUp:1', 'live:1', 'coming:1'], 'nothing to fill it with');
    assert.deepEqual(cols(null, 5, 5), ['catchUp:1', 'live:1', 'coming:1'], 'not known yet is not empty');
});

test('a phone has Live now, Coming up, Catch up, in that order, all three always', async () => {
    const h = await home({ phone: true });
    assert.deepEqual([...h.html().matchAll(/data-col="(\w+)"/g)].map(m => m[1]), ['live', 'coming', 'catchUp']);
    assert.match(h.col('catchUp'), /Nothing to catch up on/);
});

test('scores shown: each side\'s own, cricket\'s innings now, AFL\'s points with goals and behinds small', async () => {
    const h = await home();
    assert.match(h.col('live'), />47<[\s\S]*>31</);
    assert.match(h.col('live'), /aria-label="Arsenal 47, Chelsea 31, EPL, live, 67&#39;"/);
    const { V } = h.b;
    assert.deepEqual(plain(V.sideScore('312 & 45/2 (10.1 ov, target 200)')), { main: '45/2', detail: '10.1 ov' });
    assert.deepEqual(plain(V.sideScore(null)), { main: '–', detail: '' });
});

test('scores hidden: none on the page, in a label, or in what a game\'s state gives away, on every size and in every sport', async () => {
    const f = answer();
    f.games.push({ ...f.games[0], id: 'ten', league: 'ATP', sport: 'Tennis', title: 'Sinner v Alcaraz', competitors: [team('Sinner'), team('Alcaraz')], scores: ['6-4 3-6', '4-6 6-3'], progress: { period: 3 } },
        { ...f.games[0], id: 'ufc', league: 'UFC', sport: 'Combat', title: 'Volkanovski v Topuria', competitors: [team('Volkanovski'), team('Topuria')], scores: ['W', 'L'], progress: { period: 2, clock: '3:10' } },
        session('gol', 'Round 3', NOW - H, { league: 'PGA', sport: 'Golf', title: 'The Masters', status: 'live', freshness: 'fresh', scores: ['-12'], leaders: [{ name: 'R. McIlroy', score: '-12' }] }),
        session('rac', 'Race', NOW - H, { status: 'live', freshness: 'fresh', progress: { lap: 40 }, scores: ['1:32.111'], leader: 'Verstappen' }));
    for (const phone of [false, true]) for (const prefs of [{ spoilerFree: true }, {}, null]) {
        const h = await home({ front: f, prefs, phone });
        assertNoScores(h.html(), `phone ${phone}, ${JSON.stringify(prefs)}`);
        assert.doesNotMatch(h.html(), /6-4|3-6|-12|1:32|McIlroy|Verstappen/);
        assert.doesNotMatch(h.html(), /gcard-score/);
        assert.match(h.html(), /aria-label="Liverpool v Man City, EPL, live, Live"/, 'a shoot-out is not named');
    }
    const shown = await home({ front: f });
    assert.match(shown.html(), /Penalties/, 'and is when scores show');
    const { V } = browser();
    for (const g of f.games) assertNoScores(V.homeCard({ g }, ctx(V, f, { hide: true }), { live: true }), g.id);
});

test('hiding never waits: an open menu or pop-up keeps the page from being drawn, but not from losing its scores', async () => {
    const h = await home();
    const open = h.b.document.createElement('dialog');
    open.setAttribute('open', ''); h.b.document.body.appendChild(open);
    h.p.front.games = h.p.front.games.filter(g => g.id !== 'pen');
    h.p.render();
    assert.match(h.html(), /Liverpool/, 'a redraw waits');
    h.p.conceal();
    assertNoScores(h.html(), 'concealed under a pop-up');
});

test('a press: a live game plays; one to come opens the record window; one not listed yet can wait for the guide', async () => {
    const f = answer();
    f.games.push({ ...f.games.find(g => g.id === 'nxt'), id: 'far', title: 'Leeds v Wolves', competitors: [team('Leeds'), team('Wolves')], channels: [], recording: null, start: NOW + 3 * DAY });
    const h = await home({ front: f });
    await h.p.press('ars');
    assert.deepEqual(h.played, [['channel', 'p1']]);
    h.p.press('nxt');
    assert.equal(h.p.window.kind, 'record');
    h.p.closeWindow();
    h.p.press('far');
    assert.deepEqual(h.popups[0].labels(), ['Record when it’s listed']);
    await h.popups[0].press('Record when it’s listed');
    assert.deepEqual(plain(h.calls.find(c => c[0] === 'rule')[1]), { kind: 'game', gameId: 'far' });
});

test('a game whose airing is over plays its recording; with none, nothing', async () => {
    const f = answer();
    f.games[0].channels[0].end = NOW - 1000;
    const h = await home({ front: f, recordings: [{ id: 3, gameId: 'ars', status: 'completed', started_at: 1 }] });
    await h.p.press('ars');
    assert.deepEqual(h.played.map(x => x.slice(0, 2)), [['recording', 3]]);
    await h.p.press('avl');
    assert.equal(h.played.length, 1);
});

test('the menu: Quality only with a choice of channel; Record; Change and Cancel when it is set; Don\'t record it while it waits', async () => {
    const f = answer();
    f.games[0].channels.push({ sourceId: 1, stableId: 's9', id: '109', name: 'Stan Sport 1 4K', quality: 'UHD', start: NOW - H, end: NOW + H });
    const wait = { ...f.games.find(g => g.id === 'nxt'), channels: [], recording: null };
    f.games.push({ ...wait, id: 'far', title: 'Leeds v Wolves' }, { ...wait, id: 'set', title: 'Fulham v Everton', recordWhenListed: { ruleId: 42 } });
    const h = await home({ front: f });
    assert.deepEqual(h.menu('ars'), ['Quality', 'Record']);
    assert.deepEqual(h.menu('pen'), ['Record']);
    assert.deepEqual(h.menu('nxt'), ['Change recording', 'Cancel recording']);
    assert.deepEqual(h.menu('far'), ['Record when it’s listed']);
    assert.deepEqual(h.menu('set'), ['Don’t record it']);
    h.p.gameMenu('ars')[0].run();
    assert.equal(h.popups[0].spec.rows[0].sub, 'Stan Sport 1 4K', 'the best first, its channel under it');
    h.popups[0].spec.rows[0].run();
    await settle();
    assert.deepEqual(h.played, [['channel', 'p9']]);
});

test('a game recording now: Stop recording asks first; Watch from start plays what it has', async () => {
    const f = answer();
    f.games[0].recording = { scheduleId: 6, status: 'recording' };
    const h = await home({ front: f, recordings: [{ id: 30, gameId: 'ars', status: 'recording', watch_live: true, started_at: 1 }],
        request: (m, url) => (url === '/recordings/scheduled' ? [{ id: 6, status: 'recording' }] : undefined) });
    const asked = [];
    h.b.context.PopUp.askStop = async (title) => { asked.push(title); return false; };
    assert.deepEqual(h.menu('ars'), ['Watch from start', 'Change recording', 'Stop recording']);
    h.p.gameMenu('ars')[0].run();
    assert.deepEqual(h.played.map(x => [x[0], x[1], x[2].watch]), [['recording', 30, true]]);
    await h.p.gameMenu('ars')[2].run();
    await settle();
    assert.deepEqual(asked, ['Arsenal v Chelsea']);
    assert.ok(!h.calls.some(c => /cancel/.test(String(c[1]))), 'kept: nothing sent');
});

test('a race weekend\'s sessions: a press records one, or takes it off again with Undo; one that is over does nothing', async () => {
    const f = answer();
    f.games = [...f.games.filter(g => g.id !== 'f1'), session('m0', 'Practice 1', NOW - DAY, { status: 'finished' }), session('m1', 'Qualifying', NOW + 3 * H), session('m2', 'Race', NOW + DAY, { recording: { scheduleId: 8, status: 'scheduled' } })];
    const h = await home({ front: f, request: (m, url) => (url === '/recordings/scheduled' ? [{ id: 8, status: 'scheduled', program_start: NOW + DAY }] : undefined) });
    h.p.press('m1');
    const [panel] = h.popups;
    assert.equal(panel.spec.side, true);
    assert.deepEqual(Array.from(panel.spec.rows, r => [r.label, r.mark, !!r.run]), [['Practice 1', null, false], ['Qualifying', null, true], ['Race', 'set', true]]);
    await panel.press('Qualifying');
    await settle();
    assert.equal(h.calls.find(c => c[0] === 'schedule')[1].gameId, 'm1');
    await panel.press('Race');
    await settle();
    assert.equal(h.p.game('m2').recording, null, 'off at once');
    assert.match(h.b.context.toasts.at(-1)[0], /cancelled/);
});

test('a session is one press at a time, and the panel says at once what a press did', async () => {
    const f = answer(), booked = () => f.games.find(g => g.id === 'm1');
    f.games = [...f.games.filter(g => g.id !== 'f1'), session('m1', 'Qualifying', NOW + 3 * H), session('m2', 'Race', NOW + DAY)];
    let read;
    const h = await home({ front: f, request: (m, url) => (url === '/recordings/scheduled' ? new Promise(r => { read = () => r([]); }) : undefined) });
    const row = () => panel.spec.rows.find(r => r.label === 'Qualifying'), writes = () => h.calls.filter(c => c[0] === 'schedule' || c[0] === 'POST').length;
    h.p.press('m1');
    const [panel] = h.popups;
    assert.equal(panel.spec.single, true);
    const first = row().run(), again = row().run();
    await settle();
    booked().recording = { scheduleId: 8, status: 'scheduled' };
    read();
    await Promise.all([first, again]);
    assert.equal(writes(), 1, 'the second press waits for nothing and sends nothing');
    assert.equal(row().mark, 'set');
    await row().run();
    assert.equal(row().mark, null, 'cancelled: the ring goes at once');
    assert.match(h.b.context.toasts.at(-1)[0], /cancelled/);
});

test('a game that is over and was not recorded says so when pressed', async () => {
    const f = answer();
    f.games.push(...['finished', 'postponed'].map(status => ({ ...f.games.find(g => g.id === 'nxt'), id: status, title: status, recording: null, status })));
    const h = await home({ front: f, request: (m, url) => (url === '/recordings' ? [] : undefined) });
    for (const [id, words] of [['finished', 'finished has finished.'], ['postponed', 'postponed was postponed.']]) {
        h.p.press(id);
        await settle();
        assert.equal(h.b.context.toasts.at(-1)[0], words);
    }
});

test('a game not in the guide yet: its pop-up takes no press left over from the one that opened it', async () => {
    const f = answer();
    f.games.push({ ...f.games.find(g => g.id === 'nxt'), id: 'far', recording: null, channels: [], events: [], start: NOW + 2 * DAY });
    const h = await home({ front: f });
    h.p.press('far');
    assert.deepEqual(h.popups[0].labels(), ['Record when it’s listed']);
    assert.equal(h.popups[0].spec.careful, true);
});

test('a Test on one channel: with day 1 set, day 2 can still be recorded, and is the one offered', async () => {
    const f = answer(), g = f.games.find(x => x.id === 'nxt'), c = g.channels[0];
    const slot = (n) => ({ ...c, start: g.start + n * DAY, end: g.start + n * DAY + 7 * H });
    Object.assign(g, { recording: { scheduleId: 4, status: 'scheduled' }, channels: [slot(0)], slots: [slot(0), slot(1)] });
    const h = await home({ front: f });
    assert.ok(h.menu('nxt').includes('Record another day'));
    h.p.gameMenu('nxt').find(r => r.label === 'Record another day').run();
    assert.equal(h.p.window.st.airings[h.p.window.st.index].start, g.start + DAY);
});

test('an old sport page\'s address opens the home and is replaced', async () => {
    const h = await home();
    h.went.length = 0;
    await h.p.show('Football/EPL');
    h.p.openPath('Motorsport');
    assert.deepEqual(plain(h.went), [['address', 'sports', null, 'replace'], ['address', 'sports', null, 'replace']].map(x => plain(x)));
    assert.match(h.html(), /data-col="live"/);
});

test('every server string is escaped, and only same-server logos are drawn', async () => {
    const f = answer();
    f.games[0].competitors[1] = team('<img src=x onerror=alert(1)>', 'https://provider.example/logo.png');
    f.games[0].title = '"><script>x</script>';
    f.games[0].progress = { period: 1, clock: '<b>1</b>' };
    const h = await home({ front: f });
    assert.doesNotMatch(h.html(), /<img src=x|<script>|<b>1<\/b>|provider\.example/);
    assert.match(h.html(), /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('#576 Record another day, with only the second day set to record: it opens on the first', async () => {
    const f = answer(), g = f.games.find(x => x.id === 'nxt'), c = g.channels[0];
    const slot = (n) => ({ ...c, start: g.start + n * DAY, end: g.start + n * DAY + 7 * H });
    Object.assign(g, { recording: { scheduleId: 4, status: 'scheduled' }, channels: [slot(0)], slots: [slot(0), slot(1)] });
    const h = await home({ front: f });
    // the card names the booking; only the list says which day it is
    h.b.context.API.recordings.getScheduled = async () => [{ id: 4, status: 'scheduled', gameId: 'nxt', source_id: c.sourceId, channel_stable_id: c.stableId, channel_item_id: c.id, program_start: slot(1).start, program_end: slot(1).end }];
    h.p.gameMenu('nxt').find(r => r.label === 'Record another day').run();
    for (let i = 0; i < 5; i++) await new Promise(setImmediate);
    assert.equal(h.p.window.st.airings[h.p.window.st.index].start, g.start);
});

test('#573 today\'s games failing to load on the first visit leaves Catch up, with Try again', async () => {
    const h = await home({ recordings: [{ id: 1, title: 'Game', gameId: 'g1', status: 'completed', started_at: 1 }], request: (m, url) => { if (url === '/sports/front') throw new Error('down'); return undefined; } });
    assert.deepEqual(h.ids('catchUp'), ['r1']);
    assert.match(h.col('live'), /Today’s games could not be loaded/);
    assert.match(h.html(), /Sport didn’t load\.<button[^>]*data-action="retry"/);
});

test('#573 a recording of a game with no matched channel can still be changed', async () => {
    const f = answer(), g = f.games.find(x => x.id === 'nxt');
    Object.assign(g, { channels: [], events: [], recording: { scheduleId: 4, status: 'scheduled' } });
    const h = await home({ front: f, request: (m, url) => (url === '/recordings/scheduled' ? [{ id: 4, status: 'scheduled', pre_buffer_min: 2, post_buffer_min: 0, channel_name: 'Stan Sport 2', program_start: g.start, program_end: g.start + 2 * H }] : undefined) });
    h.p.gameMenu('nxt').find(r => r.label === 'Change recording').run();
    await settle();
    assert.equal(h.p.window?.st.loaded, true);
    assert.equal(h.p.window.st.airings[h.p.window.st.index].c.name, 'Stan Sport 2');
});

test('#564 #573 with scores hidden, nothing past regular time is named: no extra time, overtime or extra inning, nor its clock', async () => {
    const h = await home();
    const V = h.b.context.window.SportView;
    const g = (league, period, clock) => ({ league, sport: 'x', status: 'live', freshness: 'fresh', progress: { period, clock, half: 'top' }, competitors: [team('A'), team('B')] });
    for (const [league, period, clock] of [['EPL', 3, "96'"], ['EPL', 4, "112'"], ['EPL', 5, "120'"], ['NBA', 5, '4:00'], ['NFL', 5, '5:00'], ['AFL', 5, '2:00'], ['MLB', 10, null]]) {
        assert.equal(V.liveWord(g(league, period, clock), true), 'Live', `${league} ${period}`);
        assert.equal(V.cardClock(g(league, period, clock), {}, true), 'Live', `${league} ${period}`);
        assert.notEqual(V.cardClock(g(league, period, clock), {}, false), 'Live', `${league} ${period}: shown when scores are`);
    }
    assert.equal(V.cardClock(g('EPL', 2, "67'"), {}, true), "2nd half 67'", 'regular time still says where it is');
    assert.equal(V.liveWord(g('NBA', 4, '0:17'), true), 'Q4 · 0:17');
});

test('#573 three cards across by touch: the corner leaves room for the menu\'s dots, on two lines if it must', () => {
    const css = require('node:fs').readFileSync(require('node:path').join(__dirname, '../public/css/sport-home.css'), 'utf8');
    assert.match(css, /\(max-width: 1024px\) and \(hover: none\) \{\s*\.sh-cards \.gcard:has\(\.gcard-more\) \.gcard-corner \{[^}]*flex-wrap: wrap;[^}]*margin-right: var\(--space-2xl\)/);
});

test('#564 Record another day: Record waits for the schedules, so the day already booked is not the one changed', async () => {
    for (const fails of [false, true]) {
        const f = answer(), g = f.games.find(x => x.id === 'nxt'), c = g.channels[0];
        const slot = (n) => ({ ...c, start: g.start + n * DAY, end: g.start + n * DAY + 7 * H });
        Object.assign(g, { recording: { scheduleId: 4, status: 'scheduled' }, channels: [slot(0)], slots: [slot(0), slot(1)] });
        const h = await home({ front: f });
        let answered;
        h.b.context.API.recordings.getScheduled = () => new Promise((resolve, reject) => { answered = () => (fails ? reject(new Error('offline'))
            : resolve([{ id: 4, status: 'scheduled', gameId: 'nxt', source_id: c.sourceId, channel_stable_id: c.stableId, channel_item_id: c.id, program_start: slot(1).start, program_end: slot(1).end }])); });
        h.p.gameMenu('nxt').find(r => r.label === 'Record another day').run();
        const record = () => h.p.window.d.footer.children.find(b => b.getAttribute('data-act') === 'r-save');
        assert.ok(record().disabled, 'not until the day shown is known to be free');
        answered();
        await settle();
        assert.equal(!!record().disabled, fails, fails ? 'the list not read: a choice is asked for first' : 'read');
    }
});

test('#564 Record another day: a list that never answers asks for a choice before Record', async () => {
    const f = answer(), g = f.games.find(x => x.id === 'nxt'), c = g.channels[0];
    const slot = (n) => ({ ...c, start: g.start + n * DAY, end: g.start + n * DAY + 7 * H });
    Object.assign(g, { recording: { scheduleId: 4, status: 'scheduled' }, channels: [slot(0)], slots: [slot(0), slot(1)] });
    const h = await home({ front: f });
    h.b.context.API.recordings.getScheduled = () => new Promise(() => {});
    h.b.context.SportsPage.CHECK_MS = 10;
    h.p.gameMenu('nxt').find(r => r.label === 'Record another day').run();
    await new Promise((r) => setTimeout(r, 40));
    await settle();
    const record = () => h.p.window.d.footer.children.find(b => b.getAttribute('data-act') === 'r-save');
    assert.ok(record().disabled, 'which day is set is not known: nothing is saved on a guess');
    assert.match(h.p.window.d.body.innerHTML, /Choose a channel to record on/);
    h.p.recordAct('r-on', { getAttribute: () => '1' }, h.p.window.st);
    assert.ok(!record().disabled, 'chosen');
});

test('#573: an open sessions pop-up is redrawn with each refresh', async () => {
    const f = answer();
    f.games = f.games.filter(g => g.id !== 'f1');
    f.games.push(session('m1', 'Practice 1', NOW + 3 * H), session('m2', 'Qualifying', NOW + DAY));
    const h = await home({ front: f });
    h.p.openSessions('m1');
    const popup = h.popups.at(-1);
    assert.equal(popup.spec.rows.length, 2);
    f.games.push(session('m3', 'Race', NOW + 2 * DAY));
    await h.p.refresh();
    await settle();
    assert.deepEqual(popup.labels(), ['Practice 1', 'Qualifying', 'Race']);
});
