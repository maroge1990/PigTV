const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { createDocument } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');

// #62: a programme that is scheduled to record (or recording now) carries a record mark on its guide cell, with a text
// alternative, from GET /api/recordings/scheduled. The marks follow the schedules without redrawing the grid.
const js = (f) => webSource(`js/${f}`);

function browser(scheduledRows) {
    const document = createDocument();
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        document, setTimeout, clearTimeout, setInterval: () => 7, clearInterval() {},
        API: { recordings: { getScheduledWithRecent: async () => { if (scheduledRows instanceof Error) throw scheduledRows; return scheduledRows; } } },
        localStorage: { getItem: () => 'tok' }, CSS: { escape: (s) => s }
    });
    context.window = context;
    loadUi(context);
    vm.runInContext(webSource('js/components/EpgGuide.js'), context);
    const guide = Object.create(context.EpgGuide.prototype);
    Object.assign(guide, { schedules: [], cancelled: new Set(), pixelsPerMinute: 1 });
    return { context, document, guide };
}
const HOUR = 3600000;
const at = Date.now() + 2 * HOUR;
const prog = (title, startMs) => ({ title, description: '', start: new Date(startMs).toISOString(), stop: new Date(startMs + HOUR).toISOString(), startMs, stopMs: startMs + HOUR });
const channel = { id: 'pos_4', sourceId: 1, name: 'ABC' };
const row = (over) => ({ id: 9, status: 'scheduled', source_id: 1, channel_item_id: 'pos_4', program_start: at, program_end: at + HOUR, ...over });
const cells = (html) => html.split('<div class="epg-program ').slice(1);

test('a scheduled programme gets a record mark with a text alternative; others get none', async () => {
    const { guide } = browser([row(), row({ id: 10, status: 'cancelled', program_start: at + 5 * HOUR }), row({ id: 11, status: 'completed', program_start: at + 9 * HOUR })]);
    assert.equal(await guide.loadSchedules(), true);
    assert.equal(guide.schedules.length, 1, 'only schedules that are waiting or recording count');
    const html = guide.renderProgrammes([prog('Derby', at), prog('News', at + HOUR)], new Date(at - HOUR), new Date(at + 4 * HOUR), channel);
    const [derby, news] = cells(html);
    assert.match(derby, /class="epg-rec-mark"[^>]*role="img"[^>]*aria-label="Recording scheduled"/);
    assert.match(derby, /aria-label="Derby, [^"]*, recording scheduled: details"/, 'the cell says it too');
    assert.doesNotMatch(news, /epg-rec-mark/);
    assert.doesNotMatch(news, /recording scheduled/);
});

test('a recording in progress says Recording now', async () => {
    const { guide } = browser([row({ status: 'recording', program_start: at - 600000 })]);
    await guide.loadSchedules();
    const html = guide.renderProgrammes([prog('Derby', at - 600000)], new Date(at - HOUR), new Date(at + HOUR), channel);
    assert.match(html, /epg-rec-mark recording-now"[^>]*aria-label="Recording now"/);
});

test('after a reorder the mark follows the channel, not the list position', () => {
    const { guide, document } = browser([]);
    const news = { ...channel, stableId: 's1' }, moved = { id: 'pos_9', sourceId: 1, name: 'Seven', stableId: 's7' };
    guide.schedules = [row({ channel_stable_id: 's7' })]; // booked on Seven while it was at pos_4, where ABC is now
    const draw = (c) => guide.renderProgrammes([prog('Derby', at)], new Date(at - HOUR), new Date(at + HOUR), c);
    assert.doesNotMatch(draw(news), /epg-rec-mark/, 'the channel now at that position is not being recorded');
    assert.match(draw(moved), /epg-rec-mark/);
    assert.match(draw(moved), /data-stable-id="s7"/);
    // The marks put right in place, and the menu's Cancel, go by the same rule.
    guide.container = document.createElement('div');
    for (const c of [news, moved]) {
        const cell = document.createElement('div'), title = document.createElement('div');
        cell.className = 'epg-program'; title.className = 'epg-program-title'; cell.setAttribute('data-start', new Date(at).toISOString());
        cell.dataset = { sourceId: '1', channelId: c.id, stableId: c.stableId, title: 'Derby', start: new Date(at).toISOString() };
        cell.appendChild(title); guide.container.appendChild(cell);
    }
    guide.syncRecordingMarks();
    assert.deepEqual([...guide.container.querySelectorAll('.epg-program-title')].map(t => /epg-rec-mark/.test(t.innerHTML)), [false, true]);
    // A row from before channels had an identity, and a channel without one: by position, as before.
    guide.schedules = [row()];
    assert.match(draw(news), /epg-rec-mark/);
    guide.schedules = [row({ channel_stable_id: 's7' })];
    assert.doesNotMatch(draw(channel), /epg-rec-mark/);
});

test('one stream listed twice under two guide ids: the booking marks the programme it is for, never the other listing\'s', () => {
    const { guide } = browser([]);
    const listing = (id, tvgId, title) => ({ id, sourceId: 1, stableId: 's1', name: 'One', tvgId, programmes: [prog(title, at)] });
    const sport = listing('pos_4', 'one.sport', 'Football'), news = listing('pos_8', 'one.news', 'News');
    guide.byIdentity = new Map([['1:s1', [sport, news]]]);
    const marked = (over) => { guide.schedules = [row({ channel_stable_id: 's1', ...over })];
        return [sport, news].map(c => /epg-rec-mark/.test(guide.renderProgrammes(c.programmes, new Date(at - HOUR), new Date(at + HOUR), c))); };
    assert.deepEqual(marked({ title: 'Football' }), [true, false]);
    assert.deepEqual(marked({ title: 'Football', channel_item_id: 'pos_8' }), [true, false], 'its old position is the other listing\'s now');
    assert.deepEqual(marked({ title: 'Reds v Blues', guide_id: 'one.sport' }), [true, false], 'a name of its own (a sport rule): the listing it was made on');
    assert.deepEqual(marked({ title: 'Reds v Blues' }), [false, false], 'nothing says which: no mark, no Cancel');
    news.programmes = [prog('Football', at)]; // another episode under the same name
    assert.deepEqual(marked({ title: 'Football', guide_id: 'one.news' }), [false, true], 'the same name on both: the listing it was made on, wherever it is listed');
    assert.deepEqual(marked({ title: 'Football' }), [false, false], 'not known: its position is no proof');
    assert.deepEqual(marked({ title: 'Football', guide_id: 'gone' }), [false, false], 'a guide id no longer listed says nothing');
    news.tvgId = 'one.sport';
    assert.deepEqual(marked({ title: 'Football' }), [true, true], 'one guide id: it is the same airing');
    guide.byIdentity.set('1:s1', [sport]);
    assert.equal(marked({ title: 'Reds v Blues', channel_item_id: 'pos_99' })[0], true, 'listed once: it can only be this one');
});

test('#564 two listings under a minute apart on one channel: the booking marks, and is cancelled from, only the one it starts with', () => {
    const { guide } = browser([]);
    const short = prog('Ident', at), next = prog('Derby', at + 30000);
    const one = { id: 'pos_4', sourceId: 1, stableId: 's1', name: 'One', programmes: [short, next] };
    guide.byIdentity = new Map([['1:s1', [one]]]);
    const booked = row({ channel_stable_id: 's1', title: 'Derby', program_start: at + 30000 });
    guide.schedules = [booked];
    assert.equal(guide.scheduleFor(1, 'pos_4', at, 's1', 'Ident'), null);
    assert.equal(guide.scheduleFor(1, 'pos_4', at + 30000, 's1', 'Derby'), booked);
    // a booking whose start the guide has since moved by seconds is still found
    one.programmes = [prog('Derby', at + 40000)];
    assert.equal(guide.scheduleFor(1, 'pos_4', at + 40000, 's1', 'Derby'), booked);
});

test('a programme is told apart by channel and start, not by title', () => {
    const { guide } = browser([]);
    guide.schedules = [row({ source_id: 2 }), row({ id: 12, channel_item_id: 'pos_9' })];
    assert.doesNotMatch(guide.renderProgrammes([prog('Derby', at)], new Date(at - HOUR), new Date(at + HOUR), channel), /epg-rec-mark/, 'another source or channel');
    guide.schedules = [row({ id: 13, program_start: at + 5 * 60000 })];
    assert.doesNotMatch(guide.renderProgrammes([prog('Derby', at)], new Date(at - HOUR), new Date(at + HOUR), channel), /epg-rec-mark/, 'another start');
});

test('a failed read keeps what was known and draws no mark by mistake', async () => {
    const { guide } = browser(new Error('offline'));
    guide.schedules = [row()];
    assert.equal(await guide.loadSchedules(), false);
    assert.equal(guide.schedules.length, 1);
});

test('syncRecordingMarks puts the mark on, and takes it off, a cell already on screen', () => {
    const { guide, document } = browser([]);
    const container = document.createElement('div');
    const cell = document.createElement('div');
    cell.className = 'epg-program'; cell.setAttribute('data-start', new Date(at).toISOString());
    cell.dataset = { sourceId: '1', channelId: 'pos_4', title: 'Der<by', start: new Date(at).toISOString() };
    const title = document.createElement('div'); title.className = 'epg-program-title';
    cell.appendChild(title); container.appendChild(cell);
    guide.container = container;

    guide.schedules = [row()];
    guide.syncRecordingMarks();
    assert.match(title.innerHTML, /^<span class="epg-rec-mark"[^>]*aria-label="Recording scheduled"[^>]*><\/span>Der&lt;by$/);
    assert.match(cell.getAttribute('aria-label'), /recording scheduled: details$/);

    guide.schedules = [];
    guide.syncRecordingMarks();
    assert.equal(title.innerHTML, 'Der&lt;by');
    assert.doesNotMatch(cell.getAttribute('aria-label'), /recording/);
});

test('D-85 (Q5 C): the programme on now carries how much of it has gone (--elapsed) and the CSS shades that part darker', () => {
    const { guide } = browser([]);
    const now = Date.now(), start = now - 15 * 60000; // a quarter of an hour into an hour
    const html = guide.renderProgrammes([prog('Now', start), prog('Next', start + HOUR)], new Date(start - HOUR), new Date(start + 3 * HOUR), channel);
    const [on, next] = cells(html);
    const pct = Number((on.match(/--elapsed: ([\d.]+)%/) || [])[1]);
    assert.ok(pct >= 24 && pct <= 26, `about 25 % gone: ${pct}`);
    assert.doesNotMatch(next, /--elapsed/, 'a later programme has none');
    const css = webSource('css/main.css');
    const rule = (css.match(/\n\.epg-program\.current \{([^}]*)\}/) || [])[1] || '';
    assert.match(rule, /background-image: linear-gradient\(to right, var\(--color-epg-elapsed\) var\(--elapsed, 0%\), var\(--color-epg-now\) var\(--elapsed, 0%\)\);/, 'darker up to --elapsed, a step lighter than the other cells after');
    assert.doesNotMatch(rule, /--color-accent/);
});

test('Codex 1: on the minute clock the cells follow now across a programme boundary, with the guide version unchanged', () => {
    const { guide, document, context } = browser([]);
    const t0 = Date.parse('2026-12-10T03:50:00Z'), end = t0 + 10 * 60000;
    const container = document.createElement('div');
    const mk = (title, s, e, current) => {
        const cell = document.createElement('div');
        cell.className = `epg-program${current ? ' current' : ''}`;
        cell.setAttribute('data-start', new Date(s).toISOString());
        cell.dataset = { title, start: new Date(s).toISOString(), stop: new Date(e).toISOString(), visStart: String(s), visEnd: String(e) };
        const props = {};
        cell.style = { setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; }, props };
        container.appendChild(cell); return cell;
    };
    const a = mk('Now', end - HOUR, end, true), b = mk('Next', end, end + HOUR, false);
    Object.assign(guide, { container, startTime: new Date(t0 - 2 * HOUR), loadedVersion: 'v1' });
    const clock = (ms) => vm.runInContext(`Date.now = () => ${ms}`, context);
    clock(t0); guide.updateNowIndicator();
    assert.ok(a.classList.contains('current'));
    assert.equal(a.style.props['--elapsed'], '83.3%');
    clock(end + 15 * 60000); guide.updateNowIndicator(); // the minute timer, past the boundary; no reload
    assert.equal(guide.loadedVersion, 'v1');
    assert.ok(!a.classList.contains('current'), 'the ended programme is no longer on now');
    assert.equal(a.style.props['--elapsed'], undefined);
    assert.ok(b.classList.contains('current'), 'the next one is');
    assert.equal(b.style.props['--elapsed'], '25%');
});

test('Codex 1: the gone part darkens in both appearances', () => {
    const css = webSource('css/main.css');
    const block = (sel) => { const i = css.indexOf(`\n${sel} {`); return i < 0 ? '' : css.slice(i, css.indexOf('}', i)); };
    const tok = (b, n) => ((b.match(new RegExp(`--${n}: ([^;]+);`)) || [])[1] || '').trim();
    const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return ((n >> 16) & 255) + ((n >> 8) & 255) + (n & 255); };
    const dark = block(':root'), light = block('[data-theme="light"]');
    assert.equal(tok(dark, 'color-epg-elapsed'), 'color-mix(in srgb, var(--color-bg-primary) 70%, var(--color-bg-tertiary))');
    assert.ok(lum(tok(dark, 'color-bg-primary')) < lum(tok(dark, 'color-bg-tertiary')), 'dark: mixed toward the darker page colour');
    assert.equal(tok(light, 'color-epg-elapsed'), 'color-mix(in srgb, var(--color-bg-tertiary) 88%, #000000)', 'light: mixed toward black, darker, not paler');
});

test('The player records the programme of the listing being watched, with its guide id, after its two listings swap places', async () => {
    const { guide, context } = browser([]);
    const now = Date.now(), on = (title) => [prog(title, now - 600000)];
    const listing = (id, tvgId, title) => ({ id, sourceId: 1, stableId: 's1', name: 'One', tvgId, programmes: on(title) });
    guide.rows = [listing('pos_4', 'one.news', 'News'), listing('pos_8', 'one.sport', 'Football')]; // swapped since it was tuned
    guide.byIdentity = new Map([['1:s1', guide.rows]]);
    const sent = [];
    context.app = { epgGuide: guide };
    context.API.recordings.schedule = async (body) => { sent.push(body); return {}; };
    vm.runInContext(webSource('js/components/VideoPlayer.js'), context);
    const record = async (channel) => { await context.VideoPlayer.prototype.recordThis.call(Object.assign(Object.create(context.VideoPlayer.prototype), { currentChannel: channel, video: { seekable: { length: 0 } }, playerNotice() {} }));
        return [sent.at(-1).title, sent.at(-1).guideId]; };
    const tuned = { id: 'pos_4', sourceId: 1, stableId: 's1', name: 'One', tvgId: 'one.sport' };
    assert.deepEqual(await record(tuned), ['Football', 'one.sport']);
    const football = guide.rows[1].programmes;
    guide.rows[1].programmes = []; // nothing in the guide for it: what the channel itself says is on
    assert.deepEqual(await record({ ...tuned, now: { title: 'Cup Final', startTime: now - 60000, endTime: now + HOUR } }), ['Cup Final', 'one.sport']);
    assert.deepEqual(await record(tuned), ['News', 'one.news'], 'nor there: the stream\'s only schedule, as that listing\'s');
    guide.rows.push(listing('pos_9', 'one.film', 'Film'));
    const asked = sent.length;
    await record(tuned);
    assert.equal(sent.length, asked, 'two others: its old position does not choose between them');
    guide.rows.pop();
    guide.rows[1].programmes = football;
    assert.deepEqual(await record({ ...tuned, tvgId: 'one.old' }), ['News', 'one.news'], 'its guide id is no longer listed: the row the programme came from');
});

test('#574 a change to the bookings redraws Search too, whose rows have the ring', () => {
    const { guide, context } = browser([]);
    let redrawn = 0;
    context.window.app = { pages: { search: { redraw: () => redrawn++ } } };
    guide.container = null;
    guide.syncRecordingMarks();
    assert.equal(redrawn, 1);
});

test('#564 a viewer with no channels is not told to add a provider', () => {
    const { guide, context } = browser([]);
    const said = [];
    context.UI.setState = (el, kind, text) => said.push(text.detail);
    Object.assign(guide, { rows: [], container: {}, visibleRows: new Map(), syncClip() {}, focusIdentity() {}, settleGroup() {}, drawBand() {} });
    context.window.app = { currentUser: { role: 'viewer' } };
    guide.render();
    context.window.app = { currentUser: { role: 'admin' } };
    guide.render();
    assert.doesNotMatch(said[0], /provider|Settings/);
    assert.match(said[1], /add a provider/);
});
