'use strict';
// D-85 (#377): the app-wide standards on the web, outside Sport. One rose button at rest and secondary controls a
// translucent fill with no outline (S5, rule 33); only focus draws a ring (S7, rule 35); quality badges neutral.
// The CSS is read rule by rule (selectors and their declarations), comments removed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webSource } = require('./helpers/webSource');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = (f) => webSource(f);
const noComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** Every rule of a stylesheet as { media, selectors, body } (nested @media/@supports walked, other at-rules skipped). */
function rules(file) {
    const css = noComments(read(file));
    const out = [];
    let i = 0;
    const walk = (media, end) => {
        while (i < end) {
            const open = css.indexOf('{', i);
            if (open < 0 || open >= end) { i = end; return; }
            const head = css.slice(i, open).trim();
            if (head.startsWith('@media') || head.startsWith('@supports')) {
                i = open + 1;
                let depth = 1, j = i;
                while (depth && j < css.length) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; j++; }
                walk(head.startsWith('@media') ? head : media, j - 1);
                i = j;
            } else if (head.startsWith('@')) {
                let depth = 1, j = open + 1;
                while (depth && j < css.length) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; j++; }
                i = j;
            } else {
                const close = css.indexOf('}', open);
                out.push({ media, selectors: head.split(/,(?![^(]*\))/).map(s => s.replace(/\s+/g, ' ').trim()), body: css.slice(open + 1, close) });
                i = close + 1;
            }
        }
    };
    walk('', css.length);
    return out;
}
const SHEETS = { main: rules('css/main.css'), player: rules('css/player.css'), sport: rules('css/sport.css') };
/** The declarations of every rule naming `selector` exactly (outside @media unless `media` is given). */
const body = (sheet, selector, media = '') => SHEETS[sheet].filter(r => r.selectors.includes(selector) && (media === null || r.media === media)).map(r => r.body).join(';');
const decl = (b, prop) => [...b.matchAll(new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;]+)`, 'g'))].map(m => m[1].trim());

test('P4 (Q4 A): the translucent secondary fill is a token: 10 % white on dark, 6 % black on light, with a hover step', () => {
    const dark = body('main', ':root'), light = body('main', '[data-theme="light"]');
    assert.deepEqual(decl(dark, '--color-fill-secondary'), ['rgba(255, 255, 255, 0.10)']);
    assert.deepEqual(decl(light, '--color-fill-secondary'), ['rgba(28, 22, 32, 0.06)']);
    assert.equal(decl(dark, '--color-fill-secondary-hover').length, 1);
    assert.equal(decl(light, '--color-fill-secondary-hover').length, 1);
    assert.equal(decl(dark, '--media-fill-secondary').length, 1, 'and one for controls over video, the same in both themes');
});

test('rule 33: a secondary button is the translucent fill with no visible outline; hover steps the fill', () => {
    const b = body('main', '.btn-secondary');
    assert.deepEqual(decl(b, 'background'), ['var(--color-fill-secondary)']);
    assert.match(decl(b, 'border').join(), /transparent/, 'the border is kept for size but not drawn');
    const hover = body('main', '.btn-secondary:hover:not(:disabled, [aria-disabled="true"])');
    assert.deepEqual(decl(hover, 'background'), ['var(--color-fill-secondary-hover)']);
    const prompt = body('main', '.player-prompt .btn-secondary');
    assert.deepEqual(decl(prompt, 'background'), ['var(--media-fill-secondary)'], 'over video too');
    assert.doesNotMatch(prompt, /border:\s*1px solid var/);
});

test('S5: the mobile channel toggle is not a primary, so its hover is neutral, never rose or glowing', () => {
    const b = body('main', '.channel-toggle-btn:hover');
    assert.doesNotMatch(b, /--color-accent|--shadow-glow/);
    assert.deepEqual(decl(b, 'background'), ['var(--color-hover-raised)']);
});

test('S7 / rule 35: the big play button has no border, and its hover changes the fill only', () => {
    assert.deepEqual(decl(body('main', '.watch-center-play'), 'border'), ['none']);
    const hover = body('main', '.watch-center-play:hover');
    assert.doesNotMatch(hover, /border|outline|box-shadow/);
});

test('S7: state is fill and words, not an outline: tags, the first-run step, error blocks and notices', () => {
    assert.match(decl(body('main', '.rec-tag'), 'border').join(), /transparent/, 'a neutral tag has no drawn border');
    const current = body('main', '.first-run-step.is-current .first-run-mark');
    assert.doesNotMatch(current, /border-color:\s*var\(--color-accent/);
    assert.deepEqual(decl(current, 'background'), ['var(--color-accent-dim)']);
    const error = body('main', '.state-error');
    assert.doesNotMatch(error, /border/);
    assert.match(error, /background:[^;]*--color-error/);
    const notice = body('player', '.player-notice-error');
    assert.doesNotMatch(notice, /border/);
    assert.match(notice, /background:[^;]*--color-error/);
});

test('UHD and SD quality badges are neutral: a measured 4K badge is no longer rose', () => {
    const all = Object.values(SHEETS).flat().filter(r => r.selectors.some(s => /\.quality-badge/.test(s)));
    for (const r of all) assert.doesNotMatch(r.body, /--color-accent/, r.selectors.join());
});

test('S5: no search result row carries a rose button: every row action is secondary', () => {
    const src = read('js/components/SearchPanel.js');
    assert.doesNotMatch(src, /btn-primary/);
});

test('S1: one red live dot; Search draws live as a dot and red "Live", no rose LIVE badge left in the CSS', () => {
    const dot = body('main', '.live-dot');
    assert.deepEqual(decl(dot, 'background'), ['var(--color-error)']);
    assert.match(decl(dot, 'border-radius').join(), /50%/);
    assert.deepEqual(decl(body('main', '.search-live'), 'color'), ['var(--color-error-text)']);
    assert.deepEqual(decl(body('main', '.search-live.is-upcoming'), 'color'), ['var(--color-text-secondary)'], 'N7: not yet on air, grey');
    assert.equal(SHEETS.main.filter(r => r.selectors.some(s => s.includes('search-badge-live'))).length, 0);
});

test('S1: Go to live at the edge is the state, red dot and red "Live", never dimmed; behind, "Go to live" with no dot', () => {
    const at = body('main', '#btn-go-live.at-live');
    assert.doesNotMatch(at, /opacity/, 'not dimmed at the edge');
    assert.deepEqual(decl(at, 'color'), ['var(--media-live-text)']);
    assert.deepEqual(decl(body('main', '#btn-go-live.at-live .live-dot'), 'background'), ['var(--media-live)']);
    assert.deepEqual(decl(body('main', '#btn-go-live'), 'color'), ['var(--media-text)'], 'behind: white');
    const hidden = SHEETS.main.filter(r => /display:\s*none/.test(r.body)).flatMap(r => r.selectors);
    assert.ok(hidden.includes('#btn-go-live .live-dot'), 'behind: no dot');
    assert.ok(hidden.includes('#btn-go-live .live-label') && hidden.includes('#btn-go-live.at-live .go-live-label'), 'one word at a time');
    const html = read('index.html');
    const btn = html.slice(html.indexOf('id="btn-go-live"'), html.indexOf('</button>', html.indexOf('id="btn-go-live"')));
    assert.match(btn, /<span class="live-label">Live<\/span>/);
    assert.match(btn, /<span class="go-live-label">Go to live<\/span>/);
    assert.doesNotMatch(btn, /LIVE/);
});

test('S1 (Q6 A): Settings › Sport preview marks a live event with the red dot and red "Live"', () => {
    const src = read('js/pages/settings/SportPreview.js');
    assert.match(src, /<span class="status-event status-live"><span class="live-dot" aria-hidden="true"><\/span>Live<\/span>/);
    assert.deepEqual(decl(body('main', '.status-live'), 'color'), ['var(--color-error-text)']);
});

test('rules 13, 14, 41: recording marks are rose: tags, the top banner, Search, Status and the Guide (ring = will record)', () => {
    assert.match(body('main', '.rec-tag.is-recording::before'), /background:\s*var\(--color-accent\)/);
    assert.equal(SHEETS.main.filter(r => r.selectors.some(s => s.startsWith('.rec-tag.is-live'))).length, 0, 'no red recording tag left');
    assert.deepEqual(decl(body('main', '.recording-banner-dot'), 'background'), ['var(--color-accent)']);
    assert.equal(decl(body('main', '.provider-reminder-dot'), 'background').at(-1), 'var(--color-warning)', 'the provider reminder is not a recording');
    const html = read('index.html');
    const reminder = html.slice(html.indexOf('id="provider-reminder-banner"'), html.indexOf('id="provider-reminder-text"'));
    assert.match(reminder, /provider-reminder-dot/);
    assert.doesNotMatch(reminder, /recording-banner-dot/);
    assert.deepEqual(decl(body('main', '.rec-dot'), 'background'), ['var(--color-accent)']);
    assert.deepEqual(decl(body('main', '.search-rec'), 'color'), ['var(--color-accent-text)']);
    const status = body('main', '.status-use-recording') + body('main', '.status-use-recording::before');
    assert.doesNotMatch(status, /--color-error/);
    assert.match(body('main', '.status-use-recording::before'), /background:\s*var\(--color-accent\)/);
    assert.match(body('main', '.epg-rec-mark'), /border:\s*2px solid var\(--color-accent\)/, 'scheduled: a ring');
    assert.match(body('main', '.epg-rec-mark'), /background:\s*transparent/);
    assert.match(body('main', '.epg-rec-mark.recording-now'), /background:\s*var\(--color-accent\)/, 'recording now: filled');
});

test('rule 26: no selected rows: the channel playing is not tinted and a picked tile is neutral', () => {
    const tinted = (sel) => SHEETS.main.filter(r => r.media === '' && r.selectors.includes(sel) && /background[^;]*--color-accent/.test(r.body));
    assert.deepEqual(tinted('.channel-item.active'), [], 'the selected channel row');
    assert.deepEqual(tinted('.channel-item.is-playing'), [], 'the playing channel row');
    assert.deepEqual(tinted('.rec-tile.is-picked'), [], 'a picked recording tile');
    const glyph = body('main', '.channel-item.is-playing .channel-name::before');
    assert.equal(body('main', '.channel-item.active .channel-name::before'), '', 'Codex 9: not from the selection');
    assert.match(glyph, /background:\s*var\(--color-accent-text\)/, 'the playing row has the rose play glyph');
    assert.match(glyph, /clip-path:\s*polygon/);
});

test('S4 (Q1 A): a favourite channel has the follow tint and a star right after its name, in Live TV and the Guide; Your sport too', () => {
    const dark = body('main', ':root');
    assert.match(decl(dark, '--color-follow-tint').join(), /color-mix\(in srgb, var\(--color-accent\) 10%/);
    assert.deepEqual(decl(body('main', '.channel-item:has(> .favorite-btn.active)'), 'background'), ['var(--color-follow-tint)']);
    assert.deepEqual(decl(body('main', '.epg-channel-info:has(> .favorite-btn.active)'), 'background'), ['var(--color-follow-tint)']);
    const star = body('main', '.channel-item:has(> .favorite-btn.active) .channel-name::after');
    assert.match(star, /content:\s*"\\2605"/);
    assert.match(star, /color:\s*var\(--color-accent-text\)/);
    assert.match(body('main', '.epg-channel-info:has(> .favorite-btn.active)::after'), /content:\s*"\\2605"/);
    assert.doesNotMatch(star + body('main', '.channel-item:has(> .favorite-btn.active)'), /border|outline/, 'no outline');
    assert.deepEqual(decl(body('main', '.sport-follow-row:has([data-act="name-remove"])'), 'background'), ['var(--color-follow-tint)']);
    assert.match(body('main', '.sport-follow-row:has([data-act="name-remove"]) > span:first-child::after'), /\\2605/);
});

test('rule 26: Live TV says which channel plays with aria-current (no tint); the name sits in its own span so the star stays visible', () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    b.context.Icons = { favorite: '', favoriteOutline: '' };
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const ChannelList = vm.runInContext('ChannelList', b.context);
    const cl = Object.create(ChannelList.prototype);
    Object.assign(cl, { favoriteKeys: new Set(), channels: [] });
    cl.favKey = (c) => `${c.sourceId}:${c.id}`; cl.logoUrl = () => ''; cl.getProgramInfo = () => 'News';
    const ch = { id: '7', sourceId: 1, name: 'Seven <HD>' };
    const playing = cl.channelItemHtml(ch, { isActive: true, isPlaying: true });
    assert.match(playing, /class="channel-info"[^>]*aria-current="true"/);
    assert.doesNotMatch(cl.channelItemHtml(ch, { isActive: true }), /aria-current|is-playing/, 'Codex 9: selected (the Resume offer) is not playing');
    assert.match(playing, /<div class="channel-name"><span class="channel-name-text">Seven &lt;HD&gt;<\/span><\/div>/);
    assert.doesNotMatch(cl.channelItemHtml(ch), /aria-current/);
});

test('Q5 C: the TV Guide programme on now is not rose-tinted; a rose "now" pill heads the now-line', () => {
    const tint = SHEETS.main.filter(r => r.selectors.includes('.epg-program.current') && /background[^;]*--color-accent/.test(r.body));
    assert.deepEqual(tint, [], 'no rose tint on the programme on now');
    const pill = body('main', '.epg-now-line::before');
    assert.match(pill, /content:\s*"Now"/);
    assert.deepEqual(decl(pill, 'background'), ['var(--color-accent)']);
    assert.deepEqual(decl(pill, 'color'), ['var(--color-on-accent)']);
    assert.match(decl(pill, 'border-radius').join(), /--radius-full/);
    assert.deepEqual(decl(pill, 'position'), ['sticky'], 'kept in view under the time header');
});

test('D-85 (Q8 A): a game whose channel is unavailable says so with a grey dot and the words, never red', () => {
    const { V: SV } = require('./helpers/sportWeb').browser();
    const g = { id: 'u1', league: 'EPL', title: 'A v B', status: 'scheduled', start: Date.now() + 3600000, availability: 'unavailable', channels: [] };
    assert.equal(SV.channelLine(g), 'Channel unavailable');
    const html = SV.xrow({ id: 'u1', state: 'upcoming', sides: [{ name: 'A' }, { name: 'B' }], s1: '7:30 pm', s2: SV.channelLine(g) });
    assert.match(html, /<span class="x2"><span class="unav"><span class="adot" aria-hidden="true"><\/span>Channel unavailable<\/span><\/span>/);
    assert.equal(SV.channelLine({ ...g, availability: 'unmatched' }), 'No TV listing found', 'only the unavailable state changes');
    const css = fs.readFileSync(path.join(__dirname, '../public/css/sport.css'), 'utf8');
    const adot = (css.match(/\.sp \.adot \{([^}]*)\}/) || [])[1] || '';
    assert.match(adot, /background: var\(--color-text-secondary\)/);
    assert.doesNotMatch(adot + ((css.match(/\.sp \.unav \{([^}]*)\}/) || [])[1] || ''), /--color-error/);
});

test('Codex 2: the now line and its Now pill let taps through to the programme under them', () => {
    assert.deepEqual(decl(body('main', '.epg-now-line'), 'pointer-events'), ['none']);
    assert.deepEqual(decl(body('main', '.epg-now-line::before'), 'pointer-events'), [], 'the pill inherits it');
});

// WCAG relative luminance and contrast of #rrggbb colours (alpha composited first where given)
const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const rgb = (hex) => [0, 2, 4].map(i => parseInt(hex.replace('#', '').slice(i, i + 2), 16));
const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const over = (fg, alpha, bg) => fg.map((c, i) => Math.round(c * alpha + bg[i] * (1 - alpha)));

test('Codex 4: the player Live words use a media live colour that is >= 4.5:1 on the player scrim in both appearances', () => {
    const css = webSource('css/main.css');
    const root = css.slice(css.indexOf('\n:root {'), css.indexOf('\n}', css.indexOf('\n:root {')));
    const light = css.slice(css.indexOf('\n[data-theme="light"] {'), css.indexOf('\n}', css.indexOf('\n[data-theme="light"] {')));
    const text = (root.match(/--media-live-text: (#[0-9A-Fa-f]{6});/) || [])[1];
    assert.ok(text, 'a --media-live-text token');
    assert.doesNotMatch(light, /--media-live/, 'not changed by the light appearance: the player is dark in both');
    assert.deepEqual(decl(body('main', '#btn-go-live.at-live'), 'color'), ['var(--media-live-text)']);
    // the bottom of the scrim is rgba(0,0,0,0.8): worst case over a white frame, best over a black one
    for (const frame of [[255, 255, 255], [0, 0, 0]]) {
        const scrim = over([0, 0, 0], 0.8, frame);
        assert.ok(contrast(rgb(text), scrim) >= 4.5, `${text} on ${scrim}: ${contrast(rgb(text), scrim).toFixed(2)}`);
    }
    assert.ok(contrast(rgb('#A42E25'), over([0, 0, 0], 0.8, [255, 255, 255])) < 4.5, 'the old light colour failed');
});

test('Codex 3: Go to live words, accessible name and style come from one state; unknown latency is neutral', () => {
    const vm = require('node:vm');
    const { createDocument } = require('./helpers/fakeDom');
    const document = createDocument();
    const btn = document.createElement('button'); btn.id = 'btn-go-live'; document.body.appendChild(btn);
    document.getElementById = (id) => (id === 'btn-go-live' ? btn : null);
    const context = vm.createContext({ document, console: { log() {}, warn() {}, error() {} }, navigator: { userAgent: '' },
        localStorage: { getItem: () => null, setItem() {} }, setTimeout: () => 0, clearTimeout() {}, addEventListener() {} });
    context.window = context;
    vm.runInContext(webSource('js/components/VideoPlayer.js'), context);
    const player = Object.create(vm.runInContext('VideoPlayer', context).prototype);
    const show = (latency) => {
        player.getLiveLatency = () => latency; player.updateLiveButton();
        return { live: btn.classList.contains('at-live'), name: btn.getAttribute('aria-label'), state: btn.getAttribute('data-live-state'), title: btn.title };
    };
    assert.deepEqual(show(3), { live: true, name: 'Live', state: 'live', title: 'Live: at the live edge' }, 'at the edge: "Live" seen and heard');
    assert.deepEqual(show(42.4), { live: false, name: 'Go to live', state: 'behind', title: 'Go to live (42s behind)' }, 'behind');
    assert.deepEqual(show(null), { live: false, name: 'Go to live', state: 'unknown', title: 'Go to live' }, 'unknown: neutral, not live');
    assert.deepEqual(show(NaN).state, 'unknown');
    // the visible word for each state is the accessible name: CSS shows .live-label only with .at-live
    const html = read('index.html');
    const b = html.slice(html.indexOf('id="btn-go-live"'), html.indexOf('</button>', html.indexOf('id="btn-go-live"')));
    assert.match(b, /aria-label="Go to live"/, 'the first paint (no state yet) shows and says "Go to live"');
});

test('Codex 9: the playing glyph and aria-current follow the player, on one row: none while idle after Resume or stopped', () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    cl.container = b.document.createElement('div'); b.document.body.appendChild(cl.container);
    const seven = { sourceId: 1, stableId: 's7', id: '7', name: 'Seven', groupTitle: 'News' }, nine = { sourceId: 1, stableId: 's9', id: '9', name: 'Nine', groupTitle: 'News' };
    Object.assign(cl, { channels: [seven, nine], favoriteKeys: new Set(['1:s7']), favoriteRows: [{ sourceId: 1, stableId: 's7', id: '7' }], renderedChannels: [],
        categories: [], collapsedGroups: new Set(), _userExpandedGroups: new Set(['News']), _hasCollapsedState: true, sources: [{ id: 1 }],
        searchInput: { value: '' }, observer: { observe() {} }, logoUrl: () => '', getProgramInfo: () => '', saveCollapsedState() {} });
    cl.favKey = (c) => `${c.sourceId}:${c.stableId || c.id}`;
    // the rows each redraw draws (the fake DOM does not parse markup into elements)
    let drawn = [];
    const rowsHtml = cl.groupChannelsHtml.bind(cl);
    cl.groupChannelsHtml = (g) => { const h = rowsHtml(g); drawn.push(h); return h; };
    const render = cl.render.bind(cl);
    cl.render = () => { drawn = []; render(); };
    const count = (re) => (drawn.join('').match(re) || []).length;
    cl.render();
    assert.equal(count(/data-channel-id="7"/g), 2, 'Seven is listed twice: Favourites and News');
    // the Resume offer: the remembered channel is selected while the player is idle
    cl.currentChannel = seven;
    cl.render();
    assert.equal(count(/aria-current/g), 0, 'idle after Resume: no aria-current');
    assert.equal(count(/is-playing/g), 0, 'and no playing glyph');
    // the player plays it: one row only, after a redraw too
    cl.setPlaying(seven);
    cl.render();
    assert.equal(count(/aria-current="true"/g), 1, 'one current row, not one per listing');
    assert.equal(count(/ is-playing"/g), 1);
    // stopped
    cl.setPlaying(null);
    cl.render();
    assert.equal(count(/aria-current|is-playing/g), 0, 'stopped: none');
    // the player tells the list: play() and stop() call setPlaying
    const player = webSource('js/components/VideoPlayer.js');
    assert.match(player, /this\._playing = true;[\s\S]{0,200}this\._watchGeneration = this\._playGeneration;/, 'r4: armed at the source');
    assert.match(player, /publishPlaying\(\) \{[\s\S]{0,200}channelList\?\.setPlaying\?\.\(this\.currentChannel\)/, 'published when the media plays');
    assert.match(player, /this\._playing = false;\s*window\.app\?\.channelList\?\.setPlaying\?\.\(null\)/);
});

test('Codex 11: the flex name row is Live TV\'s channel buttons only; Providers\' .channel-name keeps its ellipsis', () => {
    assert.deepEqual(decl(body('main', '.channel-name'), 'display'), [], 'the global rule is not a flex box');
    assert.deepEqual(decl(body('main', '.channel-name'), 'text-overflow'), ['ellipsis']);
    assert.deepEqual(decl(body('main', '.channel-info > .channel-name'), 'display'), ['flex']);
    assert.ok(SHEETS.main.every(r => !r.selectors.some(s => /(^|\s)\.channel-item \.channel-name$/.test(s)) || !/display:\s*flex/.test(r.body)),
        'not .channel-item either: Providers\' rows are .checkbox-label.channel-item');
});

test('Codex 9 (sign-off): the playing mark goes on a row that shows: Favourites collapsed, the provider group; expanded, reconciled', () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    cl.container = b.document.createElement('div'); b.document.body.appendChild(cl.container);
    const seven = { sourceId: 1, stableId: 's7', id: '7', name: 'Seven', groupTitle: 'News' };
    Object.assign(cl, { channels: [seven], favoriteKeys: new Set(['1:s7']), favoriteRows: [{ sourceId: 1, stableId: 's7', id: '7' }], renderedChannels: [],
        categories: [], collapsedGroups: new Set(['Favorites']), _userExpandedGroups: new Set(['News']), _hasCollapsedState: true, sources: [{ id: 1 }],
        searchInput: { value: '' }, observer: { observe() {} }, logoUrl: () => '', getProgramInfo: () => '', saveCollapsedState() {} });
    cl.favKey = (c) => `${c.sourceId}:${c.stableId || c.id}`;
    const drawn = {};
    const rowsHtml = cl.groupChannelsHtml.bind(cl);
    cl.groupChannelsHtml = (g) => { const h = rowsHtml(g); drawn[g] = h; return h; };
    cl.setPlaying(seven);
    cl.render();
    const group = (rid) => cl.renderedChannels.find(c => c._renderId === rid)._renderGroup;
    assert.equal(group(cl.playingRenderId()), 'News', 'Favourites collapsed: the row in News, which shows');
    assert.match(drawn.News, / is-playing"/);
    assert.equal(drawn.Favorites, undefined, 'the collapsed group draws no rows');
    // Favourites expanded by its header: the mark is reconciled on the rows on screen
    let marked = 0; const mark = cl.markPlayingRow.bind(cl); cl.markPlayingRow = () => { marked++; mark(); };
    const groupEl = b.document.createElement('div'), header = b.document.createElement('div');
    header.className = 'group-header collapsed'; header.dataset = { group: 'Favorites' }; groupEl.appendChild(header);
    cl.attachGroupListeners(groupEl);
    header.listeners.click.forEach(fn => fn({}));
    assert.ok(!cl.collapsedGroups.has('Favorites'));
    assert.equal(marked, 1, 'expanding reconciles the mark');
    assert.equal(group(cl.playingRenderId()), 'Favorites', 'both show: the first, with no group selected');
    cl.currentRenderGroup = 'News';
    assert.equal(group(cl.playingRenderId()), 'News', 'the selected group preferred');
});

test('Codex 3 (sign-off): Live needs an established live edge: hls.js startup (latency 0, no sync position) is unknown; a new stream resets it', () => {
    const vm = require('node:vm');
    const { createDocument } = require('./helpers/fakeDom');
    const document = createDocument();
    const btn = document.createElement('button'); btn.id = 'btn-go-live'; document.body.appendChild(btn);
    document.getElementById = (id) => (id === 'btn-go-live' ? btn : null);
    const context = vm.createContext({ document, console: { log() {}, warn() {}, error() {} }, navigator: { userAgent: '' },
        localStorage: { getItem: () => null, setItem() {} }, setTimeout: () => 0, clearTimeout() {}, addEventListener() {} });
    context.window = context;
    vm.runInContext(webSource('js/components/VideoPlayer.js'), context);
    const player = Object.create(vm.runInContext('VideoPlayer', context).prototype);
    const range = (end) => (end === null ? { length: 0, end() { throw new Error('empty'); } } : { length: 1, end: () => end });
    const state = (hls, end, currentTime = 0) => { player.hls = hls; player.video = { seekable: range(end), currentTime }; player.updateLiveButton(); return btn.getAttribute('data-live-state'); };
    // hls.js as it starts: latency reads 0, liveSyncPosition null, nothing seekable yet
    assert.equal(state({ latency: 0, liveSyncPosition: null }, null), 'unknown', 'startup is not Live');
    assert.ok(!btn.classList.contains('at-live'));
    assert.equal(btn.getAttribute('aria-label'), 'Go to live');
    // the playlist loaded but the media not yet buffered: still no seekable range
    assert.equal(state({ latency: 0, liveSyncPosition: 0 }, null), 'unknown');
    assert.equal(state({ latency: 0, liveSyncPosition: null }, 24), 'unknown', 'a seekable range with no sync position');
    // established: a sync position and a seekable range
    assert.equal(state({ latency: 4.1, liveSyncPosition: 117.3 }, 121.3, 117.2), 'live');
    assert.equal(btn.getAttribute('aria-label'), 'Live');
    assert.equal(state({ latency: 42, liveSyncPosition: 117.3 }, 121.3, 79), 'behind');
    // native HLS (no hls.js): an empty or zero-length range is unknown
    assert.equal(state(null, 0), 'unknown');
    assert.equal(state(null, 60, 58), 'live');
    // a stream switch: back to unknown until the new stream shows its edge
    player.resetLiveEdge();
    assert.equal(btn.getAttribute('data-live-state'), 'unknown');
    assert.ok(!btn.classList.contains('at-live'));
    assert.match(webSource('js/components/VideoPlayer.js'), /this\.currentStreamUrl = streamUrl;\s*this\.resetLiveEdge\(\);/, 'play() resets it as it starts');
});

test('Codex 4 (sign-off): the Go to live words sit on a solid dark backing (and hover), >= 4.5:1 whatever the frame', () => {
    const css = webSource('css/main.css');
    const root = css.slice(css.indexOf('\n:root {'), css.indexOf('\n}', css.indexOf('\n:root {')));
    const tok = (n) => (root.match(new RegExp(`--${n}: (#[0-9A-Fa-f]{6});`)) || [])[1];
    assert.deepEqual(decl(body('main', '#btn-go-live'), 'background'), ['var(--media-control-backing)']);
    assert.deepEqual(decl(body('main', '#btn-go-live:hover'), 'background'), ['var(--media-control-backing-hover)']);
    for (const back of ['media-control-backing', 'media-control-backing-hover']) {
        assert.ok(tok(back), `${back} is a solid colour: no frame shows through`);
        for (const text of ['media-live-text', 'media-text']) {
            const c = contrast(rgb(tok(text)), rgb(tok(back)));
            assert.ok(c >= 4.5, `${text} on ${back}: ${c.toFixed(2)}`);
        }
    }
});

test('Codex r2: the playing mark follows the stable identity when a refresh gives the position ids to other channels', () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    cl.container = b.document.createElement('div'); b.document.body.appendChild(cl.container);
    Object.assign(cl, { favoriteKeys: new Set(), favoriteRows: [], renderedChannels: [], categories: [], collapsedGroups: new Set(),
        _userExpandedGroups: new Set(['News']), _hasCollapsedState: true, sources: [{ id: 1 }], searchInput: { value: '' }, observer: { observe() {} },
        logoUrl: () => '', getProgramInfo: () => '', saveCollapsedState() {} });
    cl.favKey = (c) => `${c.sourceId}:${c.stableId || c.id}`;
    let drawn = '';
    const rowsHtml = cl.groupChannelsHtml.bind(cl);
    cl.groupChannelsHtml = (g) => { const h = rowsHtml(g); drawn += h; return h; };
    const playingRow = () => { const at = drawn.indexOf(' is-playing"'); return at < 0 ? null : (drawn.slice(at).match(/data-channel-id="([^"]+)"/) || [])[1]; };
    cl.channels = [{ sourceId: 1, stableId: 's7', id: 'pos_1', name: 'Seven', groupTitle: 'News' }, { sourceId: 1, stableId: 's9', id: 'pos_2', name: 'Nine', groupTitle: 'News' }];
    cl.setPlaying(cl.channels[0]);
    drawn = ''; cl.render();
    assert.equal(playingRow(), 'pos_1');
    // a playlist refresh while Seven plays: the positions are given out again
    cl.channels = [{ sourceId: 1, stableId: 's9', id: 'pos_1', name: 'Nine', groupTitle: 'News' }, { sourceId: 1, stableId: 's7', id: 'pos_2', name: 'Seven', groupTitle: 'News' }];
    drawn = ''; cl.render();
    assert.equal(playingRow(), 'pos_2', 'still Seven, now at pos_2, not Nine at pos_1');
    // no stable identity: the bare id
    cl.setPlaying({ sourceId: 1, id: 'pos_1' });
    drawn = ''; cl.render();
    assert.equal(playingRow(), 'pos_1');
});

test('Codex r2: the collapsed desktop sidebar hides the Channels / Live games switch too (its pills are not tabbable)', () => {
    const hidden = SHEETS.main.filter(r => r.selectors.includes('.channel-sidebar.collapsed #channel-mode-switch'));
    assert.ok(hidden.length && hidden.every(r => /visibility:\s*hidden/.test(r.body)));
});

/** Codex r6: the shared favourite store in a test browser, holding these rows as the server's answer. */
function seedFavourites(b, rows) {
    const vm = require('node:vm');
    const { js } = require('./helpers/sportWeb');
    vm.runInContext(js('favouriteStore.js'), b.context);
    vm.runInContext('FavouriteStore', b.context).shared().applySnapshot(rows);
}

test('Codex r3: unfavouriting (and the rollback) while playing keeps the render index in step; the mark is on a row on screen', async () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    seedFavourites(b, [{ sourceId: 1, stableId: 's7', id: '7' }]); // Codex r6: the shared favourites
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    cl.container = b.document.createElement('div'); b.document.body.appendChild(cl.container);
    const seven = { sourceId: 1, stableId: 's7', id: '7', name: 'Seven', groupTitle: 'News' };
    Object.assign(cl, { channels: [seven], favoriteKeys: new Set(['1:s7']), favoriteRows: [{ sourceId: 1, stableId: 's7', id: '7' }], renderedChannels: [],
        categories: [], collapsedGroups: new Set(), _userExpandedGroups: new Set(['News']), _hasCollapsedState: true, sources: [{ id: 1 }],
        searchInput: { value: '' }, observer: { observe() {} }, logoUrl: () => '', getProgramInfo: () => '', saveCollapsedState() {}, setFavoriteButtons() {} });
    cl.favKey = (c) => `${c.sourceId}:${c.stableId || c.id}`;
    cl.setPlaying(seven);
    cl.render();
    const rid = (group) => (cl.renderedChannels.find(c => c._renderGroup === group) || {})._renderId;
    assert.ok(rid('Favorites') && rid('News'));
    // the rows on screen: the fake DOM cannot parse the list, so the two rows are put in by hand
    const rowEl = (r) => { const el = b.document.createElement('div'); el.className = 'channel-item'; el.setAttribute('data-render-id', r); el.dataset = { renderId: r };
        const info = b.document.createElement('div'); info.className = 'channel-info'; el.appendChild(info); cl.container.appendChild(el); return el; };
    const favEl = rowEl(rid('Favorites')), newsEl = rowEl(rid('News'));
    cl.markPlayingRow();
    assert.ok(favEl.classList.contains('is-playing'), 'Favourites first');
    // unfavourite: the Favourites row goes from the screen and from the index; the mark moves to News
    let fail = false;
    b.context.API.favorites = { remove: async () => { if (fail) throw new Error('offline'); }, add: async () => { if (fail) throw new Error('offline'); } };
    cl.findChannel = () => seven;
    const updates = cl.updateFavoritesGroup.bind(cl);
    cl.updateFavoritesGroup = (ch, added) => { if (!added) favEl.remove(); updates(ch, added); };
    await cl.toggleFavorite(1, '7');
    assert.equal(rid('Favorites'), undefined, 'the index has no Favourites row for it');
    assert.ok(newsEl.classList.contains('is-playing'), 'the mark is on the News row on screen');
    // add it back, the server refuses, and it is taken out again (the rollback): the index follows each step
    fail = true;
    await cl.toggleFavorite(1, '7');
    assert.equal(rid('Favorites'), undefined, 'rolled back: no Favourites row');
    assert.ok(newsEl.classList.contains('is-playing'));
    assert.equal(cl.playingRenderId(), rid('News'));
});

function playerHarness(app) {
    const vm = require('node:vm');
    const { createDocument } = require('./helpers/fakeDom');
    const document = createDocument();
    const byId = {};
    document.getElementById = (id) => (byId[id] ||= (() => { const el = document.createElement('div'); el.id = id; document.body.appendChild(el); return el; })());
    const context = vm.createContext({ document, console: { log() {}, warn() {}, error() {} }, navigator: { userAgent: '' },
        localStorage: { getItem: () => null, setItem() {} }, setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, dispatchEvent() {},
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
        API: { withStreamToken: (u) => u } });
    context.window = context;
    context.app = app;
    vm.runInContext(webSource('js/components/VideoPlayer.js'), context);
    const player = Object.create(vm.runInContext('VideoPlayer', context).prototype);
    return { player, context, document };
}

test('Codex r4: Watching is published when the media plays (this play only), not at the source; explicit Stop ends a pending game', async () => {
    const calls = [];
    const app = { currentPage: 'live', channelList: { setPlaying: (ch) => calls.push(['playing', ch && ch.id]), playEnded: () => calls.push(['ended']) } };
    const { player } = playerHarness(app);
    const ch = { id: '7', sourceId: 1, name: 'Seven' };
    Object.assign(player, { video: { play: () => Promise.reject(Object.assign(new Error('autoplay'), { name: 'NotAllowedError' })), addEventListener() {} },
        _playGeneration: 3, updateQualityBadge() {}, updateTranscodeStatus() {}, elapsedSincePlayStart: () => 0, rememberChannel() {}, updateTabTitle() {},
        updateNowPlaying() {}, showNowPlayingOverlay() {}, fetchEpgData() {}, startConflictWatch() {}, startStallWatch() {}, renderNowPlayingBar() {},
        currentChannel: ch });
    await player.playDecision({ strategy: 'direct', url: '/s' }, ch);
    assert.deepEqual(calls, [], 'source set, autoplay refused: nothing plays yet, no Watching');
    player.publishPlaying(); // the media's `playing`
    assert.deepEqual(calls, [['playing', '7']]);
    player._playGeneration++; // a newer play (or a stop) began: an old play's `playing` says nothing
    player.publishPlaying();
    assert.equal(calls.length, 1);
    // explicit Stop: the button and the Now playing bar end a pending game too
    player.stop = () => calls.push(['stop']);
    player.userStop();
    assert.deepEqual(calls.slice(1), [['stop'], ['ended']]);
    const src = webSource('js/components/VideoPlayer.js');
    assert.match(src, /btnStop\?\.addEventListener\('click', \(e\) => \{\s*e\.stopPropagation\(\);\s*this\.userStop\(\);/);
    assert.match(src, /stop\?\.addEventListener\('click', \(\) => this\.userStop\(\)\);/);
});

test('Codex r4: PageUp / PageDown (and track keys) step channels while a games session shows its Channels view', () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    const seven = { id: '7', sourceId: 1 }, nine = { id: '9', sourceId: 1 };
    const did = [];
    Object.assign(cl, { games: { view: 'channels' }, channels: [seven, nine], stepGame: (d) => did.push(['game', d]),
        selectChannel: (ds) => did.push(['channel', ds.channelId]) });
    const { player } = playerHarness({ currentPage: 'live', channelList: cl });
    Object.assign(player, { currentChannel: seven, video: {}, settings: {} });
    const key = (k) => player.handleKeyboard({ key: k, preventDefault() {}, target: null });
    key('PageDown'); key('PageUp');
    assert.deepEqual(did, [['channel', '9'], ['channel', '9']], 'the channel list, not the games');
    cl.games.view = 'games';
    key('PageDown');
    assert.deepEqual(did.pop(), ['game', 1], 'the games view: the games');
});

test('Codex r4: overlapping favourite changes: a stale failure does not roll back a newer change, and a re-add keeps the render id', async () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    seedFavourites(b, [{ sourceId: 1, stableId: 's7', id: '7' }]); // Codex r6: the shared favourites
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    cl.container = b.document.createElement('div');
    const seven = { sourceId: 1, stableId: 's7', id: '7', name: 'Seven', groupTitle: 'News' };
    Object.assign(cl, { channels: [seven], favoriteKeys: new Set(['1:s7']), favoriteRows: [{ sourceId: 1, stableId: 's7', id: '7' }], renderedChannels: [],
        categories: [], collapsedGroups: new Set(), _userExpandedGroups: new Set(['News']), _hasCollapsedState: true, sources: [{ id: 1 }],
        searchInput: { value: '' }, observer: { observe() {} }, logoUrl: () => '', getProgramInfo: () => '', saveCollapsedState() {}, setFavoriteButtons() {} });
    cl.favKey = (c) => `${c.sourceId}:${c.stableId || c.id}`;
    cl.render();
    const favRid = () => (cl.renderedChannels.find(c => c._renderGroup === 'Favorites') || {})._renderId;
    // remove (its answer slow, then failing), then add (succeeds) before that answer
    let failRemove;
    b.context.API.favorites = { remove: () => new Promise((_, no) => { failRemove = () => no(new Error('offline')); }), add: async () => {} };
    const removing = cl.toggleFavorite(1, '7');
    assert.equal(favRid(), undefined, 'removed at once');
    const adding = cl.toggleFavorite(1, '7'); // Codex r5: queued behind the remove (one write at a time)
    const added = favRid();
    assert.ok(added, 'added back');
    failRemove(); await removing; await adding;
    assert.ok(cl.favoriteKeys.has('1:s7'), 'the stale failure does not undo the newer add');
    assert.equal(favRid(), added, 'and the row keeps its render id');
    assert.equal(cl.renderedChannels.filter(c => c._renderGroup === 'Favorites').length, 1, 'one Favourites row');
    // an add applied to a row already listed (the group drawn, its row on screen) keeps its render id
    const appended = [];
    cl.listContainer = { querySelector: () => ({ nextElementSibling: { querySelector: () => ({}), appendChild: (el) => appended.push(el) },
        querySelector: () => null, classList: { remove() {} }, style: {} }), querySelectorAll: () => [] };
    cl.updateFavoritesGroup(seven, true);
    assert.equal(appended.length, 0, 'no second row');
    assert.equal(favRid(), added);
    assert.equal(cl.renderedChannels.filter(c => c._renderGroup === 'Favorites').length, 1);
});

function favList({ library = null } = {}) {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext('var Icons = new Proxy({}, { get: () => "" })', b.context);
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    seedFavourites(b, [{ sourceId: 1, stableId: 's7', id: '7' }]); // Codex r6: the shared favourites
    vm.runInContext(webSource('js/components/EpgGuide.js'), b.context);
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    cl.container = b.document.createElement('div');
    const seven = { sourceId: 1, stableId: 's7', id: '7', name: 'Seven', groupTitle: 'News' };
    Object.assign(cl, { channels: [seven], libraryChannels: library || [seven], favoriteKeys: new Set(['1:s7']), favoriteRows: [{ sourceId: 1, stableId: 's7', id: '7' }],
        renderedChannels: [], categories: [], collapsedGroups: new Set(), _userExpandedGroups: new Set(['News']), _hasCollapsedState: true, sources: [{ id: 1 }, { id: 2 }],
        searchInput: { value: '' }, observer: { observe() {} }, logoUrl: () => '', getProgramInfo: () => '', saveCollapsedState() {}, setFavoriteButtons() {} });
    cl.render();
    const calls = [], pending = [];
    const call = (op) => (s, id) => new Promise((ok, no) => { calls.push([op, `${s}:${id}`]); pending.push({ ok, no }); });
    b.context.API.favorites = { add: call('add'), remove: call('remove') };
    b.context.app ||= {};
    const settle = async (fail = false) => { const p = pending.shift(); fail ? p.no(new Error('offline')) : p.ok(); for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
    return { b, cl, seven, calls, pending, settle, vm };
}

test('Codex r5: favourite writes are one at a time per channel, Live TV and the Guide alike, and the last click is what persists', async () => {
    const { b, cl, calls, pending, settle, vm } = favList();
    const guide = Object.create(vm.runInContext('EpgGuide', b.context).prototype);
    Object.assign(guide, { favorites: new Set(['1:s7']), rows: [{ sourceId: 1, stableId: 's7', id: '7' }], container: b.document.createElement('div'), selectedGroup: 'All' });
    b.context.app.channelList = cl; b.context.app.epgGuide = guide;
    const done = cl.toggleFavorite(1, '7');           // Live TV: remove
    const g = guide.toggleFavorite(1, '7');           // the Guide: add, while the remove is out
    cl.toggleFavorite(1, '7');                        // Live TV: remove again (the last click)
    assert.deepEqual(calls, [['remove', '1:7']], 'one write in flight');
    assert.equal(cl.favoriteKeys.has('1:s7'), false, 'shown at once');
    assert.equal(guide.favorites.has('1:s7'), false, 'the Guide follows');
    await settle();
    assert.deepEqual(calls, [['remove', '1:7']], 'the server already holds the last click: nothing more');
    await done; await g;
    assert.equal(cl.favoriteKeys.has('1:s7'), false);
    // a failed write with a newer click queued: back to what the server confirmed, then nothing more
    cl.toggleFavorite(1, '7');                        // add (fails)
    cl.toggleFavorite(1, '7');                        // remove: matches the confirmed state
    cl.toggleFavorite(1, '7');                        // add again
    await settle(true);
    assert.equal(pending.length, 0, 'the failure reconciles to the confirmed state: no further write');
    assert.equal(cl.favoriteKeys.has('1:s7'), false, 'and shows it');
    assert.equal(guide.favorites.has('1:s7'), false);
});

test('Codex r5: the player heart works for a game channel outside the source filter; the Favourites group stays the filter\'s', async () => {
    const outside = { sourceId: 2, stableId: 'x5', id: '5', name: 'Five Sport', groupTitle: 'Sport' };
    const { b, cl, seven, calls, settle } = favList();
    cl.libraryChannels = [seven, outside];
    b.context.app.channelList = cl;
    const { player } = playerHarness({ currentPage: 'live', channelList: cl });
    player.currentChannel = { ...outside };
    player.updatePlayerActions = () => {};
    player.playerNotice = () => {};
    assert.equal(cl.isFavorite(2, '5', player.currentChannel), false);
    const heart = player.toggleFavourite();
    assert.deepEqual(calls, [['add', '2:5']], 'the heart writes the playing channel');
    await settle(); await heart;
    assert.equal(cl.isFavorite(2, '5', player.currentChannel), true, 'and reads it back');
    assert.ok(cl.favoriteKeys.has('2:x5'));
    assert.equal(cl.renderedChannels.filter(c => c._renderGroup === 'Favorites').map(c => c.id).join(), '7', 'no row outside the filter');
});

test('Codex r5: Try again asks for the failed game again (pending), Watching only once it plays', () => {
    const calls = [];
    const ended = { id: 'ars', channel: { sourceId: 1, stableId: 's1', id: 'p1' }, game: { id: 'ars' } };
    const app = { currentPage: 'live', channelList: { playEnded: () => ended, resumeGame: (e, ch) => calls.push(['resume', e, ch.id]), setPlaying: (c) => calls.push(['playing', c]) } };
    const { player } = playerHarness(app);
    Object.assign(player, { overlay: { classList: { remove() {} }, querySelector: () => null }, currentChannel: { sourceId: 1, stableId: 's1', id: 'p1' },
        play: () => calls.push(['play']) });
    player.showError('The stream failed', { retry: true });
    player.retry();
    assert.deepEqual(calls, [['resume', ended, 'p1'], ['play']], 'pending again before the play; no Watching yet');
});

test('Codex r6: the player heart after a playlist reorder writes the channel\'s current bare id; an identity gone is refused', async () => {
    const vm = require('node:vm');
    const calls = [];
    const app = { currentPage: 'live', channelList: null };
    const { player, context } = playerHarness(app);
    vm.runInContext(read('js/favouriteStore.js'), context);
    context.API.favorites = { add: async (s, id) => calls.push(['add', `${s}:${id}`]), remove: async (s, id) => calls.push(['remove', `${s}:${id}`]) };
    const store = vm.runInContext('FavouriteStore', context).shared();
    let lineup = [{ sourceId: 1, stableId: 's7', id: 'pos_8', name: 'Seven' }]; // reordered: Seven is now at position 8
    store.addDirectory(() => lineup);
    store.applySnapshot([]);
    const notices = [];
    Object.assign(player, { currentChannel: { sourceId: 1, stableId: 's7', id: 'pos_7', name: 'Seven' }, updatePlayerActions() {}, playerNotice: (m) => notices.push(m) });
    await player.toggleFavourite();
    assert.deepEqual(calls, [['add', '1:pos_8']], 'by stableId, with the bare id it has now');
    assert.equal(store.has({ sourceId: 1, stableId: 's7', id: 'pos_7' }), true);
    lineup = [{ sourceId: 1, stableId: 's9', id: 'pos_7', name: 'Nine' }]; // Seven is gone; pos_7 is another channel now
    await player.toggleFavourite();
    assert.equal(calls.length, 1, 'nothing written for a channel no longer in the lineup');
    assert.equal(notices.pop(), 'Could not update favourites.');
    assert.equal(store.has({ sourceId: 1, stableId: 's7' }), true, 'unchanged');
});

test('Codex r8: Try again asks resolve for the saved channel with its stableId (the server decides; the browser list may be stale)', () => {
    const played = [];
    const { player } = playerHarness({ currentPage: 'live', channelList: {} });
    Object.assign(player, { currentChannel: { sourceId: 1, stableId: 's7', id: 'pos_7', name: 'Seven' }, play: (ch) => played.push(ch) });
    player.retry();
    assert.equal(played.length, 1);
    assert.equal(played[0].stableId, 's7', 'the identity goes with it (resolvePlayback sends it)');
});

test('Codex r8: the Favourites group matches a row with an identity only by it (a stale snapshot against a reordered lineup)', () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const cl = Object.create(vm.runInContext('ChannelList', b.context).prototype);
    // the favourites snapshot says A at pos_1; the lineup now has B at pos_1 and A at pos_2; L (no identity) at pos_5
    cl.channels = [{ sourceId: 1, stableId: 'sB', id: 'pos_1', name: 'B', number: 1 }, { sourceId: 1, stableId: 'sA', id: 'pos_2', name: 'A', number: 2 },
        { sourceId: 1, id: 'pos_5', name: 'L', number: 5 }];
    cl.favoriteRows = [{ sourceId: 1, stableId: 'sA', id: 'pos_1' }, { sourceId: 1, stableId: null, id: 'pos_5' }, { sourceId: 1, stableId: 'sGone', id: 'pos_2' }];
    assert.equal(cl.getFavoriteChannels().map(c => c.name).join(), 'A,L', 'A by identity (not B at its old position), L by position, a gone identity nowhere');
});
