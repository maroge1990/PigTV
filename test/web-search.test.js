const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument, FakeEvent } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');
const { nameCalls } = require('./helpers/webApi');

// #57 (D-66), web design (Dec 2026): Search is a page: pills with counts and one ranked list when wide, a group a kind on a
// phone; a press opens or plays, ⋯ is the menu; recent searches (8, this browser) before typing, and no hint or sentence.
const read = (f) => webSource(f);
const H = 3600000;

function browser({ store = {}, storageThrows = false, phone = false, card = null } = {}) {
    const document = createDocument();
    const root = document.createElement('div');
    root.id = 'page-search';
    document.body.appendChild(root);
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
        document, clearTimeout, setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); if (ms > 1000) t.unref(); return t; }, setInterval: () => 7, clearInterval() {}, API, localStorage, Date, Promise
    });
    context.window = context;
    context.matchMedia = () => ({ matches: phone, addEventListener() {} });
    context.history = { back: () => calls.push(['back']) };
    nameCalls(context);
    loadUi(context);
    vm.runInContext(`${read('js/pages/SportView.js')}\n${read('js/pages/SearchPage.js')}\nwindow.SportView = SportView;`, context);
    const played = [], menus = [], recordings = [], pressed = [], teams = [], went = [];
    const app = {
        currentPage: 'guide',
        navigateTo(page, how) { went.push([page, how]); if (this.currentPage === 'search') pageOf.hide(); this.currentPage = page; if (page === 'search') pageOf.show(); },
        channelList: { loadFavorites: async () => {}, isFavorite: () => false, toggleFavorite: async (...a) => { calls.push(['favourite', ...a.slice(0, 2)]); return true; } },
        epgGuide: {
            playChannel: async (...a) => { played.push(a); },
            loadSchedules: async () => true,
            scheduleFor: (sourceId, channelId, start) => (start === NOW + 2 * H ? { status: 'scheduled' } : null),
            showProgramDetails: async (data) => { menus.push(data); }
        },
        pages: {
            settings: { sportFollow: { openTeam: async (t) => { teams.push(t); }, sportOf: (league) => ({ NBA: 'Basketball' })[league] || null } },
            sports: { front: {}, labels: { NBA: 'Basketball Assoc' }, lookup: 0, closeWindow() {}, closePopUps() {}, readBehind: async () => {},
                cardOfEvent: (id) => (card && card.events.some((x) => x.id === id) ? card : null), lookOfGame: (g) => context.SportView.lookOf(g, { follows: [{ name: 'Whoville Wolves' }] }, { NBA: 'Basketball Assoc' }),
                press: (id) => { pressed.push(id); }, gameMenu: (id) => [{ label: `menu of ${id}` }] },
            recordings: { data: {}, loadNames: async () => {}, fetchRecordings: async () => {}, openRecording: (item) => { recordings.push(item.id); }, menuItems: (key, o) => [{ label: `${key} ${o.home}` }],
                look: (row) => ({ teams: null, followed: [], image: row.image }), lengthOf: (row) => (row.duration_sec ? '1 h 50 min' : '') }
        }
    };
    const pageOf = app.pages.search = new context.SearchPage(app);
    return { context, document, page: pageOf, app, calls, answers, played, menus, recordings, pressed, teams, went, store };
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
    recordings: [{ id: 7, title: 'Doctor Who', status: 'completed', started_at: NOW - 30 * H, duration_sec: 6600, channel_name: 'BBC One', image: null, watch_live: false },
        { id: 8, title: 'Doctor Who', status: 'recording', started_at: NOW - 600000, channel_name: 'BBC One', image: null, watch_live: true }]
};

/** The fake DOM keeps markup as text: `el` gets the elements the page's own (well-formed) markup makes. */
function parsing(el) {
    const plain = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
    let html = '';
    Object.defineProperty(el, 'innerHTML', { get: () => html, set(v) {
        el.replaceChildren();
        html = String(v);
        let at = el;
        for (const [, close, tag, attrs, text] of html.matchAll(/<(\/?)([a-z][a-z0-9]*)([^>]*)>|([^<]+)/gi)) {
            if (text !== undefined) at.append(plain(text));
            else if (close) at = at.parentNode;
            else {
                const child = el.ownerDocument.createElement(tag);
                for (const [, k, value] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) child.setAttribute(k, plain(value ?? ''));
                at.appendChild(child);
                if (!/^(img|input|path)$/i.test(tag) && !/\/$/.test(attrs)) at = child;
            }
        }
    } });
    return el;
}

/** The page open on an answer, without asking the server. */
function shown(options = {}, answer = ANSWER, query = 'who') {
    const b = browser(options);
    b.page.query = query;
    b.page.answer = answer;
    b.page.active = true;
    b.page.build();
    parsing(b.page.resultsEl);
    b.page.render();
    b.results = b.document.getElementById('global-search-results');
    b.rows = () => b.results.querySelectorAll('.search-hit').map((el) => el.getAttribute('data-row'));
    b.html = (id) => { const row = b.page.rowOf(id); return b.page.rowHtml(row, b.context.SearchPage.now()); };
    return b;
}
const CARD = { id: 'NBA:9', league: 'NBA', sport: 'Basketball', title: 'Whoville Wolves v Hawks', start: NOW - H, status: 'live', freshness: 'fresh', progress: { period: 3, clock: '4:12' }, scores: ['71', '64'],
    competitors: [{ name: 'Whoville Wolves', logo: '/api/logo/w' }, { name: 'Hawks' }], followed: true, followedSides: [0], events: [{ id: 'e1' }], channels: [], recording: { scheduleId: 4, status: 'scheduled' } };

test('wide: one ranked list (games, teams, recordings, a channel named so, programmes, other channels) under pills with counts', () => {
    const whoTv = { ...channel, id: '12', stableId: 's12', name: 'Who TV' };
    const b = shown({}, { ...ANSWER, channels: [channel, whoTv] });
    assert.deepEqual(b.rows().map((id) => id.split(':').slice(0, 2).join(':')),
        ['game:e1', 'team:NBA', 'team:NBA', 'recording:7', 'recording:8', 'channel:1', 'programme:1', 'programme:1', 'channel:1']);
    assert.match(b.rows()[5], /s12/, 'the channel whose name starts with it comes before the programmes');
    const pills = () => b.results.querySelectorAll('[data-pill]').map((p) => `${p.textContent}${p.getAttribute('aria-pressed') === 'true' ? '*' : ''}`);
    assert.deepEqual(pills(), ['All 9*', 'Teams 2', 'Games 1', 'Recordings 2', 'Channels 4']);
    b.page.onClick({ target: b.results.querySelector('[data-pill="channels"]') });
    assert.deepEqual(b.rows().map((id) => id.split(':')[0]), ['channel', 'programme', 'programme', 'channel'], 'programmes count under Channels');
    assert.equal(pills()[4], 'Channels 4*');
});

test('phone: a group a kind with its count, in the iPhone design\'s order, the empty ones left out, no pills', () => {
    const b = shown({ phone: true }, { ...ANSWER, channels: [] });
    assert.deepEqual(b.results.querySelectorAll('.search-heading').map((h) => h.textContent), ['Games 1', 'Teams 2', 'Recordings 2', 'Programmes 2']);
    assert.equal(b.results.querySelector('[data-pill]'), null);
    assert.match(b.html('recording:7'), /search-sub pig-amount">Recorded · [^<]+ · 1 h 50 min</, 'how long it is goes under the title');
});

test('a row: what it is in words, escaped, with no button but ⋯; the marks are live, set to record and recording', () => {
    const b = shown();
    const html = b.results.innerHTML;
    assert.doesNotMatch(html, /<Star>|BBC <One>|btn-primary|btn-secondary|>LIVE<|>NEW<|>REC</);
    const [now, later] = b.rows().filter((id) => id.startsWith('programme')).map(b.html);
    assert.match(now, /On now until [^·]+ · BBC &lt;One&gt; · S2 E5 · The &lt;Star&gt; Beast · New</);
    assert.match(now, /search-live"><span class="live-dot" aria-hidden="true"><\/span>Live</);
    assert.match(later, /rec-ring"/, 'set to record: the ring');
    assert.match(later, /set to record"/, 'and said');
    assert.match(b.html('recording:8'), /Recording now<[\s\S]*rec-ring is-on/);
    assert.match(b.html('recording:7'), /search-end pig-amount"><span>1 h 50 min</);
    assert.match(b.html('team:NBA:14'), /Who Hawks<span class="star" aria-hidden="true">★<\/span>/);
    assert.match(b.html('team:NBA:14'), /aria-label="Who Hawks, followed, Team · Basketball Assoc"/);
    assert.doesNotMatch(b.html('team:NBA:13'), /★|gcard-more/);
    assert.equal(b.results.querySelectorAll('.gcard-more').length, 6, 'every row but a team has its menu');
});

test('a game Sport has is drawn as Sport does: badges, the followed side, its clock, its mark; never a score; listed twice, shown once', () => {
    const twice = [ANSWER.events[0], { ...ANSWER.events[0], id: 'e2', title: 'Wolves @ Hawks' }];
    const b = shown({ card: { ...CARD, events: [{ id: 'e1' }, { id: 'e2' }] } }, { ...ANSWER, events: twice });
    assert.deepEqual(b.rows().filter((id) => id.startsWith('game')), ['game:NBA:9']);
    const html = b.html('game:NBA:9');
    assert.match(html, /Whoville Wolves<span class="star" aria-hidden="true">★<\/span> v Hawks/);
    assert.match(html, /<img class="badge"[\s\S]*class="disc/);
    assert.match(html, /Q3 · 4:12/);
    assert.match(html, /rec-ring"/);
    assert.doesNotMatch(html, /71|64/);
    b.page.press('game:NBA:9');
    assert.deepEqual(b.pressed, ['NBA:9'], 'pressed as on Sport');
    assert.equal(b.page.menuItems('game:NBA:9')[0].label, 'menu of NBA:9');
});

test('games on now come first, then by their start', () => {
    const ev = (id, start) => ({ id, title: id, league: 'NBA', start, end: start + 2 * H, channels: [{ ...channel, start, end: start + 2 * H }] });
    const b = shown({}, { q: 'who', events: [ev('later', NOW + 5 * H), ev('soon', NOW + H), ev('on', NOW - H)] });
    assert.deepEqual(b.rows(), ['game:on', 'game:soon', 'game:later']);
});

test('before typing: the recent searches and nothing else; no answer: no sentence, said to a screen reader; a failure is said', () => {
    const b = shown({ store: { pigtvRecentSearches: JSON.stringify(['doctor <b>', 'lakers']) } }, null, '');
    assert.deepEqual(b.results.querySelectorAll('[data-recent]').map((x) => x.textContent), ['doctor <b>', 'lakers']);
    assert.match(b.results.innerHTML, /Recent searches[\s\S]*Clear/);
    assert.equal(shown({}, null, '').results.innerHTML, '', 'none kept: nothing');
    const none = shown({}, { q: 'zzz', channels: [], programmes: [], events: [], teams: [], recordings: [] }, 'zzz');
    assert.equal(none.results.querySelector('[data-pill]').textContent, 'All 0');
    assert.doesNotMatch(none.results.innerHTML, /Nothing/);
    assert.equal(none.document.getElementById('global-search-status').textContent, 'No results');
    none.page.error = 'Search did not answer. Try again.';
    none.page.render();
    assert.match(none.results.innerHTML, /state-error/);
});

test('recent searches: newest first, no repeats (case aside), at most 8, and a blocked store is no failure', () => {
    const { context, store } = browser();
    const S = context.SearchPage;
    for (let i = 1; i <= 10; i++) S.remember(`query ${i}`);
    S.remember('QUERY 9');
    S.remember('x');
    const list = JSON.parse(store.pigtvRecentSearches);
    assert.deepEqual(list, ['QUERY 9', 'query 10', 'query 8', 'query 7', 'query 6', 'query 5', 'query 4', 'query 3']);
    const blocked = browser({ storageThrows: true }).context.SearchPage;
    assert.equal(blocked.recent().length, 0);
    assert.doesNotThrow(() => blocked.remember('doctor'));
});

test('an answer to an older query is dropped; one character asks nothing', async () => {
    const { page: panel, calls, answers } = browser();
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

test('a press: what is on now plays, what is later opens its window, a recording opens, a team opens its pop-up; the search is kept', async () => {
    const b = shown();
    const [on, later] = b.rows().filter((id) => id.startsWith('programme'));
    await b.page.press(on);
    await b.page.press(b.rows().find((id) => id.startsWith('channel')));
    assert.deepEqual(b.played, [['BBC <One>', '11', 1, 's11'], ['BBC <One>', '11', 1, 's11']]);
    await b.page.press(later);
    const [m] = b.menus;
    assert.deepEqual([m.title, m.start, m.stop, m.recordable], ['Who Do You Think', new Date(NOW + 2 * H).toISOString(), new Date(NOW + 3 * H).toISOString(), 'true']);
    assert.deepEqual([m.sourceId, m.channelId, m.stableId, m.guideId, m.channelName], ['1', '11', 's11', 'bbc1', 'BBC <One>']);
    await b.page.press('game:e1');
    assert.deepEqual([b.menus[1].title, b.menus[1].start], ['Who v What', new Date(NOW + H).toISOString()], 'the channel\'s own airing');
    b.page.press('recording:8');
    b.page.press('team:NBA:13');
    assert.deepEqual([b.recordings, b.teams.map((t) => t.name)], [[8], ['Whoville Wolves']]);
    assert.deepEqual(JSON.parse(b.store.pigtvRecentSearches), ['who']);
});

test('the menus: Watch only while it is on, the recording\'s own, and a channel\'s favourite', async () => {
    const b = shown(), labels = (id) => [...b.page.menuItems(id)].map((x) => x.label);
    const [on, later] = b.rows().filter((id) => id.startsWith('programme')), ch = b.rows().find((id) => id.startsWith('channel'));
    assert.deepEqual([labels(on), labels(later)], [['Watch', 'Programme details'], ['Programme details']]);
    assert.deepEqual(labels('recording:7'), ['continue:7 true']);
    assert.deepEqual(labels(ch), ['Watch', 'Add to favourites']);
    await b.page.menuItems(ch)[1].run();
    assert.deepEqual(b.calls.at(-1), ['favourite', 1, '11']);
});

test('a recording deleted here stays gone once its Undo is over, also from an answer still on its way', async () => {
    const b = shown({}, JSON.parse(JSON.stringify(ANSWER)));
    const asked = b.page.run('who');
    b.page.forgetRecording('7');
    b.page.render();
    assert.ok(!b.rows().includes('recording:7'));
    b.answers[0].resolve(JSON.parse(JSON.stringify(ANSWER)));
    await asked;
    assert.ok(!b.rows().includes('recording:7'), 'asked before it was deleted');
    assert.ok(b.rows().includes('recording:8'));
    // one waiting for its Undo is hidden as the Recordings page hides it
    b.app.pages.recordings.visible = (list) => list.filter((r) => r.id !== 8);
    b.page.render();
    assert.ok(!b.rows().includes('recording:8'));
});

test('a row whose menu is empty has no ⋯; a finished game still in its slot has its airing\'s', () => {
    const b = shown({ card: { ...CARD, status: 'finished' } });
    b.app.pages.sports.gameMenu = () => [];
    b.app.pages.recordings.menuItems = () => [];
    b.page.render();
    const more = b.results.querySelectorAll('.gcard-more').map((x) => x.getAttribute('data-more'));
    assert.ok(!more.some((id) => id.startsWith('recording')));
    assert.ok(more.includes('game:NBA:9'));
    assert.deepEqual([...b.page.menuItems('game:NBA:9')].map((x) => x.label), ['Programme details']);
});

test('leaving the page ends a recording lookup still on its way; a shoot-out is never named here', () => {
    const b = shown({ card: { ...CARD, sport: 'Football', league: 'EPL', progress: { period: 5 } } });
    assert.match(b.html('game:NBA:9'), />Live</);
    assert.doesNotMatch(b.html('game:NBA:9'), /Penalties/);
    const before = b.app.pages.sports.lookup;
    b.page.hide();
    assert.equal(b.app.pages.sports.lookup, before + 1);
});

test('what is followed changed (a team\'s pop-up, its Undo): the ★ follows without another search', () => {
    const b = shown({}, JSON.parse(JSON.stringify(ANSWER)));
    b.page.followsRead({ sports: [{ sport: 'Basketball', leagues: ['NBA'], teams: ['whoville wolves'] }, { sport: 'Football', leagues: ['EPL'], teams: ['Who Hawks'] }] });
    const [wolves, hawks] = ['team:NBA:13', 'team:NBA:14'].map((id) => b.results.querySelector(`[data-row="${id}"]`).getAttribute('aria-label'));
    assert.match(wolves, /followed/);
    assert.doesNotMatch(hawks, /followed/, 'another sport\'s team of that name is not this one');
});

test('N7 (D-85): a provider\'s live flag counts only once the programme is on air', () => {
    const b = shown({}, { q: 'who', programmes: [{ channel, title: 'Later Live', start: NOW + H, end: NOW + 2 * H, live: true }] });
    assert.doesNotMatch(b.results.innerHTML, /search-live/);
});

test('the magnifier and "/" open the page with the field ready; Done goes back, or to Sport when it was opened by its address', async () => {
    const { page, document, calls, answers, store, went, app } = browser();
    page.open();
    assert.deepEqual(went, [['search', undefined]]);
    const input = document.getElementById('global-search-input');
    assert.equal(document.activeElement, input);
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
    page.done();
    assert.deepEqual(calls.at(-1), ['back']);
    page.over = false;
    page.done();
    assert.deepEqual(went.at(-1), ['sports', 'replace']);
    assert.equal(app.currentPage, 'sports');
    assert.equal(page.active, false);
});

test('the page is in index.html, its magnifier on every page, and the app opens it (not over the player)', () => {
    const html = read('index.html');
    const nav = html.slice(html.indexOf('<nav class="navbar'), html.indexOf('</nav>'));
    assert.match(nav, /<button type="button" class="nav-search-btn" id="nav-search" aria-label="Search"/);
    assert.match(html, /<div id="page-search" class="page"><\/div>/);
    const app = read('js/app.js');
    assert.match(app, /this\.pages\.search = new SearchPage\(this\)/);
    assert.match(app, /searchBtn\.addEventListener\('click', \(\) => this\.pages\.search\.open\(\)\)/);
    assert.match(app, /e\.key !== '\/'[^\n]*this\.currentPage === 'live'\) return;/);
    assert.match(read('js/api.js'), /search: \(q, limit = 20\) => API\.request\('GET', `\/library\/search\?q=\$\{encodeURIComponent\(q\)\}&limit=\$\{limit\}`\)/);
});

/** The page with its clock and its timers in the test's hands. */
function clocked(answer, now) {
    const b = browser(), timers = [];
    b.context.SearchPage.now = now;
    b.context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
    b.context.clearTimeout = () => {};
    b.toasts = []; b.context.UI.toast = (m) => b.toasts.push(m);
    Object.assign(b.page, { active: true, query: 'news', answer });
    b.page.build();
    parsing(b.page.resultsEl);
    b.page.render();
    b.next = () => timers.pop();
    b.hit = (title) => b.document.getElementById('global-search-results').querySelectorAll('.search-hit').find((x) => x.getAttribute('data-row').endsWith(title));
    b.onNow = (title) => /On now/.test(b.hit(title).getAttribute('aria-label'));
    return b;
}

test('Codex 10: Search redraws at the next airing boundary (focus kept) and checks again before tuning', async () => {
    let clock = Date.UTC(2026, 11, 10, 9, 0);
    const M = 60000, answer = { q: 'news', programmes: [{ channel, title: 'Ending', start: clock - 30 * M, end: clock + 2 * M }, { channel, title: 'Starting', start: clock + M, end: clock + 31 * M }] };
    const b = clocked(answer, () => clock);
    assert.equal(b.onNow('Ending'), true);
    assert.equal(b.onNow('Starting'), false);
    let t = b.next();
    assert.equal(t.ms, M + 50, 'the next boundary: Starting begins in a minute');
    clock += M + 50; t.fn();
    assert.equal(b.onNow('Starting'), true, 'without a new search');
    t = b.next();
    assert.equal(t.ms, M, 'then Ending ends');
    b.hit('Starting').focus();
    clock += M; t.fn();
    assert.equal(b.hit('Ending'), undefined, 'over: gone');
    assert.match(b.document.activeElement.getAttribute('data-row'), /Starting$/, 'the focus stays on its row');
    b.hit('Starting').focus();
    // drawn before the end and chosen after: nothing tunes, and the row goes (its focus to the field)
    const id = b.hit('Starting').getAttribute('data-row');
    clock += 60 * M;
    await b.page.press(id);
    assert.deepEqual(b.played, []);
    assert.equal(b.document.activeElement.id, 'global-search-input');
});

test('Codex 10 (sign-off): a boundary crossed between drawing the rows and scheduling still redraws, at once', () => {
    const t0 = Date.UTC(2026, 11, 10, 9, 0), M = 60000;
    // the clock moves on 2 minutes after the first reading: the start at t0 + 1 min passes between drawing and scheduling
    let reads = 0;
    const b = clocked({ q: 'news', programmes: [{ channel, title: 'Starting', start: t0 + M, end: t0 + 60 * M }] }, () => t0 + (reads++ ? 2 * M : 0));
    assert.equal(b.onNow('Starting'), false, 'drawn before its start');
    const t = b.next();
    assert.equal(t.ms, 50, 'the start is already past: at once, not at the following boundary');
    t.fn();
    assert.equal(b.onNow('Starting'), true);
});

test('#574 leaving Search, or another press, while a programme loads: its window is not opened over what is shown', async () => {
    const b = shown();
    const [, later] = b.rows().filter((id) => id.startsWith('programme'));
    let done = [];
    b.app.epgGuide.loadSchedules = () => new Promise((r) => done.push(r));
    b.page.active = true;
    const left = b.page.press(later);
    b.page.hide();
    done.shift()();
    await left;
    assert.equal(b.menus.length, 0, 'left meanwhile');
    b.page.active = true;
    const first = b.page.press(later), second = b.page.press(later);
    done.forEach((r) => r());
    await Promise.all([first, second]);
    assert.equal(b.menus.length, 1, 'a double press opens one');
    const before = b.app.pages.sports.lookup;
    b.page.press('team:NBA:13');
    assert.equal(b.app.pages.sports.lookup, before + 1, 'a press ends a recording lookup still on its way');
});

test('#574 Done goes by the history entry: one opened by its address is never "gone back" from', () => {
    const { page, context, calls, went } = browser();
    context.history.state = { page: 'search' };
    page.over = true; // left over from a later visit by the magnifier
    page.done();
    assert.ok(!calls.some((c) => c[0] === 'back'));
    assert.deepEqual(went.at(-1), ['sports', 'replace']);
    context.history.state = { page: 'search', over: true };
    page.done();
    assert.deepEqual(calls.at(-1), ['back']);
});

test('#574 a row\'s disc (a team with no logo) has its colour, so its letters can be read in light mode', () => {
    assert.match(read('css/sport.css'), /\.popup, \.rec-art, \.search-art \{ --disc:/);
});
