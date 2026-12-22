const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument, FakeEvent } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');
const { nameCalls } = require('./helpers/webApi');

// #57 (D-66): Search from the magnifier in the top bar of every page: one window, the query left and the results right
// (stacked when narrow), grouped Teams, Games, Programmes (LIVE / NEW, the episode), Channels, Recordings, with Follow,
// Watch, Record and Play; recent searches (8, this browser) before typing and "Nothing found for …" after.
const PUBLIC = path.join(__dirname, '../public');
const read = (f) => webSource(f);
const H = 3600000;

function browser({ store = {}, storageThrows = false } = {}) {
    const document = createDocument();
    const calls = [];
    const answers = [];
    const API = {
        library: { search: (q) => { calls.push(['search', q]); return new Promise((resolve) => answers.push({ q, resolve })); } },
        request: async (method, route, body) => {
            calls.push([method, route, body]);
            if (route === '/sports/catalog') return { sports: [{ sport: 'Basketball', leagues: [{ league: 'NBA' }, { league: 'NBL' }] }] };
            if (route === '/sports/follows' && method === 'GET') return { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] };
            return {};
        }
    };
    const localStorage = {
        getItem: (k) => { if (storageThrows) throw new Error('blocked'); return k in store ? store[k] : null; },
        setItem: (k, v) => { if (storageThrows) throw new Error('blocked'); store[k] = String(v); },
        removeItem: (k) => { delete store[k]; }
    };
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        document, setTimeout, clearTimeout, setInterval: () => 7, clearInterval() {}, API, localStorage, Date, Promise
    });
    context.window = context;
    nameCalls(context);
    loadUi(context);
    vm.runInContext(read('js/components/SearchPanel.js'), context);
    const played = [], menus = [], recordings = [];
    const app = {
        epgGuide: {
            playChannel: async (...a) => { played.push(a); },
            loadSchedules: async () => true,
            showProgramDetails: async (data) => { menus.push(data); }
        },
        pages: { recordings: { play: async (...a) => { recordings.push(a); } } }
    };
    const panel = new context.SearchPanel(app);
    return { context, document, panel, calls, answers, played, menus, recordings, store };
}

const NOW = Date.now();
const channel = { id: '11', sourceId: 1, name: 'BBC <One>', logo: '/api/logo/abc', number: 1, quality: 'HD', tvgId: 'bbc1', stableId: 's11' };
const ANSWER = {
    q: 'who',
    channels: [channel],
    programmes: [
        { channel, title: 'Doctor Who', subtitle: 'The <Star> Beast', episode: 'S2 E5', start: NOW - 600000, end: NOW + 1200000, live: true, new: true, image: '/api/logo/img' },
        { channel, title: 'Who Do You Think', start: NOW + 2 * H, end: NOW + 3 * H, new: false }
    ],
    events: [{ id: 'e1', kind: 'event', title: 'Who v What', league: 'NBA', start: NOW + H, end: NOW + 3 * H, live: false, aliases: [],
        channels: [{ ...channel, start: NOW + H, end: NOW + 3 * H }] }],
    teams: [{ id: '13', name: 'Whoville Wolves', league: 'NBA', followed: false }, { id: '14', name: 'Who Hawks', league: 'NBA', followed: true, logo: '/api/logo/t' }],
    recordings: [{ id: 7, title: 'Doctor Who', status: 'completed', started_at: NOW - 30 * H, channel_name: 'BBC One', image: null, watch_live: false },
        { id: 8, title: 'Doctor Who', status: 'recording', started_at: NOW - 600000, channel_name: 'BBC One', image: null, watch_live: true }]
};

test('the groups in order (Teams, Games, Programmes, Channels, Recordings), badges, episode, escaped', () => {
    const { panel } = browser();
    panel.query = 'who';
    panel.answer = ANSWER;
    const html = panel.resultsHtml();
    const order = ['Teams', 'Games', 'Programmes', 'Channels', 'Recordings'].map((t) => html.indexOf(`<h3 class="search-group-title">${t}</h3>`));
    assert.ok(order.every((i) => i >= 0), 'every group');
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'in that order');
    // D-85 (S1): live is a red dot and "Live", never a LIVE badge
    assert.match(html, /<span class="search-live"><span class="live-dot" aria-hidden="true"><\/span>Live<\/span> <span class="search-badge search-badge-new">NEW<\/span> Doctor Who/);
    assert.doesNotMatch(html, />LIVE</);
    assert.doesNotMatch(html, /search-badge-live/);
    assert.equal((html.match(/search-badge-new/g) || []).length, 1, 'new: false is no badge');
    assert.match(html, /S2 E5 · The &lt;Star&gt; Beast/);
    assert.match(html, /BBC &lt;One&gt;/);
    assert.doesNotMatch(html, /<Star>|BBC <One>/);
    // actions: Watch only for what is on now; Record for programmes and games; Follow unless followed; Play
    assert.match(html, /data-action="watch" data-kind="programme" data-index="0"/);
    assert.doesNotMatch(html, /data-action="watch" data-kind="programme" data-index="1"/);
    assert.doesNotMatch(html, /data-action="watch" data-kind="event"/, 'a game later: no Watch');
    assert.match(html, /data-action="record" data-kind="event" data-index="0"/);
    assert.match(html, /data-action="follow" data-kind="team" data-index="0"/);
    assert.doesNotMatch(html, /data-action="follow" data-kind="team" data-index="1"/);
    assert.match(html, /Following/);
    assert.match(html, /data-action="watch" data-kind="channel" data-index="0"/);
    assert.match(html, /data-action="play" data-kind="recording" data-index="1"/);
    // D-85 (rule 14): recording now is the rose dot and "Recording", never a REC badge
    assert.match(html, /<span class="search-rec"><span class="rec-dot" aria-hidden="true"><\/span>Recording<\/span> Doctor Who/);
    assert.doesNotMatch(html, />REC</);
    // D-85 (S5): a page of results has no rose button; every row action is secondary
    assert.doesNotMatch(html, /btn-primary/);
    assert.equal((html.match(/class="btn btn-secondary btn-sm"/g) || []).length, (html.match(/data-action=/g) || []).length);
});

test('empty states: a hint before typing, recent searches beside it, and "Nothing found for …"', () => {
    const { panel } = browser({ store: { pigtvRecentSearches: JSON.stringify(['doctor', 'lakers']) } });
    panel.query = '';
    assert.match(panel.resultsHtml(), /Search for a team, a game, a programme, a channel or a recording\./);
    const recent = panel.recentHtml(panel.constructor.recent());
    assert.match(recent, /Recent searches/);
    assert.match(recent, /data-recent="0">doctor</);
    assert.match(recent, /data-recent="1">lakers</);
    assert.equal(panel.recentHtml([]), '', 'none kept: no list');
    panel.query = 'zzz <b>';
    panel.answer = { q: 'zzz', channels: [], programmes: [], events: [], teams: [], recordings: [] };
    assert.match(panel.resultsHtml(), /Nothing found for “zzz &lt;b&gt;”/);
    panel.answer = null;
    panel.error = 'Search did not answer. Try again.';
    assert.match(panel.resultsHtml(), /state-error/);
});

test('recent searches: newest first, no repeats (case aside), at most 8, and a blocked store is no failure', () => {
    const { context, store } = browser();
    const S = context.SearchPanel;
    for (let i = 1; i <= 10; i++) S.remember(`query ${i}`);
    S.remember('QUERY 9');
    S.remember('x');
    const list = JSON.parse(store.pigtvRecentSearches);
    assert.deepEqual(list, ['QUERY 9', 'query 10', 'query 8', 'query 7', 'query 6', 'query 5', 'query 4', 'query 3']);
    const blocked = browser({ storageThrows: true }).context.SearchPanel;
    assert.equal(blocked.recent().length, 0);
    assert.doesNotThrow(() => blocked.remember('doctor'));
});

test('an answer to an older query is dropped; one character asks nothing', async () => {
    const { panel, calls, answers } = browser();
    const first = panel.run('doc');
    const second = panel.run('doctor');
    answers[1].resolve({ ...ANSWER, q: 'doctor' });
    await second;
    answers[0].resolve({ ...ANSWER, q: 'doc' });
    await first;
    assert.equal(panel.answer.q, 'doctor');
    await panel.run('d');
    assert.equal(calls.filter((c) => c[0] === 'search').length, 2);
    assert.equal(panel.answer, null);
});

test('Watch plays the channel; Record opens the guide\'s programme menu for that airing; Play opens the recording', async () => {
    const { panel, played, menus, recordings, store } = browser();
    panel.query = 'who';
    panel.answer = ANSWER;
    await panel.act('watch', 'programme', 0);
    assert.deepEqual(played[0], ['BBC <One>', '11', 1]);
    await panel.act('watch', 'channel', 0);
    assert.equal(played.length, 2);
    await panel.act('record', 'programme', 1);
    assert.equal(menus[0].title, 'Who Do You Think');
    assert.equal(menus[0].start, new Date(NOW + 2 * H).toISOString());
    assert.equal(menus[0].stop, new Date(NOW + 3 * H).toISOString());
    assert.equal(menus[0].recordable, 'true');
    assert.deepEqual([menus[0].sourceId, menus[0].channelId, menus[0].channelName], ['1', '11', 'BBC <One>']);
    await panel.act('record', 'event', 0);
    assert.equal(menus[1].title, 'Who v What');
    assert.equal(menus[1].start, new Date(NOW + H).toISOString(), 'the channel\'s own airing');
    await panel.act('play', 'recording', 0);
    await panel.act('play', 'recording', 1);
    assert.deepEqual(recordings.map((r) => [r[0], r[1].watch]), [[7, false], [8, true]]);
    assert.deepEqual(JSON.parse(store.pigtvRecentSearches), ['who'], 'an action keeps the search');
});

test('Follow adds the team to its sport through C-U (the league too), keeping what else is followed', async () => {
    const { panel, calls } = browser();
    panel.query = 'who';
    panel.answer = JSON.parse(JSON.stringify(ANSWER));
    await panel.act('follow', 'team', 0);
    const put = calls.find((c) => c[0] === 'PUT');
    assert.equal(put[1], '/sports/follows');
    assert.deepEqual(JSON.parse(JSON.stringify(put[2])), { sports: [
        { sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] },
        { sport: 'Basketball', leagues: ['NBA'], teams: ['Whoville Wolves'] }
    ] });
    assert.equal(panel.answer.teams[0].followed, true);
    assert.match(panel.resultsHtml(), /Following/);
});

test('the magnifier is in the top bar of every page and opens the window; the page loads the script before app.js', () => {
    const html = read('index.html');
    const nav = html.slice(html.indexOf('<nav class="navbar'), html.indexOf('</nav>'));
    assert.match(nav, /<button type="button" class="nav-search-btn" id="nav-search" aria-label="Search"/);
    const scripts = [...html.matchAll(/<script src="\/js\/([^"?]+)/g)].map((m) => m[1]);
    assert.ok(scripts.indexOf('components/SearchPanel.js') >= 0 && scripts.indexOf('components/SearchPanel.js') < scripts.indexOf('app.js'));
    const app = read('js/app.js');
    assert.match(app, /this\.search = new SearchPanel\(this\)/);
    assert.match(app, /getElementById\('nav-search'\)[\s\S]{0,120}this\.search\.open\(searchBtn\)/);
    assert.match(read('js/api.js'), /search: \(q, limit = 20\) => API\.request\('GET', `\/library\/search\?q=\$\{encodeURIComponent\(q\)\}&limit=\$\{limit\}`\)/);
    const css = webSource('css/main.css');
    assert.match(css, /\.search-layout \{[^}]*grid-template-columns: minmax\(14rem, 18rem\) minmax\(0, 1fr\)/, 'side by side when wide');
    assert.match(css, /@media \(max-width: 768px\) \{\s*\.search-layout \{ grid-template-columns: minmax\(0, 1fr\)/, 'stacked when narrow');
});

test('opening the window draws the query box and the hint; typing waits for a pause; Enter searches and remembers', async () => {
    const { panel, document, calls, answers, store } = browser();
    panel.open(null);
    const input = document.getElementById('global-search-input');
    assert.ok(input, 'the query box');
    assert.ok(document.getElementById('global-search-results'));
    input.value = 'do';
    input.dispatchEvent(new FakeEvent('input'));
    assert.equal(calls.filter((c) => c[0] === 'search').length, 0, 'not on every key');
    input.value = 'doctor';
    const enter = new FakeEvent('keydown', { key: 'Enter' });
    input.dispatchEvent(enter);
    assert.equal(enter.defaultPrevented, true);
    assert.deepEqual(calls.filter((c) => c[0] === 'search').map((c) => c[1]), ['doctor']);
    answers[0].resolve({ ...ANSWER, q: 'doctor' });
    await new Promise((r) => setTimeout(r, 0));
    assert.match(document.getElementById('global-search-results').innerHTML, /Doctor Who/);
    assert.deepEqual(JSON.parse(store.pigtvRecentSearches), ['doctor']);
    panel.close();
    assert.equal(document.modals.length, 0);
});

test('N7 (D-85): a provider\'s live flag on a programme not yet on air is grey "Live" with no dot; a game on now is red', () => {
    const { panel } = browser();
    panel.query = 'who';
    panel.answer = { q: 'who', programmes: [{ channel, title: 'Later Live', start: NOW + H, end: NOW + 2 * H, live: true }],
        events: [{ id: 'e2', title: 'On Now Game', league: 'NBA', start: NOW - H, end: NOW + H, channels: [{ ...channel, start: NOW - H, end: NOW + H }] }] };
    const html = panel.resultsHtml();
    assert.match(html, /<span class="search-live is-upcoming">Live<\/span> Later Live/);
    assert.doesNotMatch(html.slice(html.indexOf('Programmes')), /live-dot/);
    assert.match(html, /<span class="search-live"><span class="live-dot" aria-hidden="true"><\/span>Live<\/span> On Now Game/);
});

test('Codex 10: an open Search redraws at the next airing boundary (focus kept) and checks again before tuning', async () => {
    const { panel, context, document, played } = browser();
    let clock = Date.UTC(2026, 11, 10, 9, 0);
    context.SearchPanel.now = () => clock;
    const timers = [];
    context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    context.clearTimeout = () => {};
    const toasts = []; context.UI.toast = (m) => toasts.push(m);
    const M = 60000;
    panel.query = 'news';
    panel.answer = { q: 'news', programmes: [
        { channel, title: 'Ending', start: clock - 30 * M, end: clock + 2 * M },
        { channel, title: 'Starting', start: clock + M, end: clock + 31 * M }] };
    panel.open(null);
    const results = () => document.getElementById('global-search-results');
    const watch = (i) => results().querySelector(`[data-action="watch"][data-kind="programme"][data-index="${i}"]`);
    assert.ok(watch(0), 'Ending is on now: Watch');
    assert.equal(watch(1), null, 'Starting is not yet');
    const next = () => timers.filter(t => t.ms > 1000).pop();
    assert.equal(next().ms, M + 50, 'the next boundary: Starting begins in a minute');
    // it starts: Watch appears, without a new search
    clock += M + 50; next().fn();
    assert.ok(watch(1), 'Starting: Watch at its start');
    assert.equal(next().ms, M, 'then Ending ends');
    // Ending ends while its Watch has focus: the row redraws, focus goes to its Record
    watch(0).focus();
    clock += M; next().fn();
    assert.equal(watch(0), null, 'Ending: no Watch after its end');
    assert.equal(document.activeElement.getAttribute('data-action'), 'record');
    assert.equal(document.activeElement.getAttribute('data-index'), '0');
    // drawn before the end and chosen after: nothing tunes
    panel.answer.programmes[1].end = clock - 1;
    await panel.act('watch', 'programme', 1);
    assert.deepEqual(played, []);
    assert.match(toasts[0], /Starting isn’t on now\./);
    panel.close();
});

test('Codex 10 (sign-off): a boundary crossed between drawing the rows and scheduling still redraws, at once', () => {
    const { panel, context, document } = browser();
    const t0 = Date.UTC(2026, 11, 10, 9, 0), M = 60000;
    // every clock reading is 2 minutes later than the one before: the start at t0 + 1 min passes between reads
    let reads = 0;
    context.SearchPanel.now = () => t0 + 2 * M * reads++;
    const timers = [];
    context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    context.clearTimeout = () => {};
    panel.query = 'news';
    panel.answer = { q: 'news', programmes: [{ channel, title: 'Starting', start: t0 + M, end: t0 + 60 * M }] };
    // the window open (one draw, no new search)
    const results = document.createElement('div');
    Object.assign(panel, { dialog: { isOpen: () => true, close() {} }, resultsEl: results });
    panel.render();
    assert.equal(results.querySelector('[data-action="watch"]'), null, 'drawn before its start');
    const next = timers.filter(t => t.ms >= 50).pop();
    assert.ok(next, 'a redraw is scheduled');
    assert.equal(next.ms, 50, 'the start is already past: at once, not at the following boundary');
    next.fn();
    assert.ok(results.querySelector('[data-action="watch"]'), 'Watch after the redraw');
});
