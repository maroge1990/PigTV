const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { SETTINGS_FILES, settingsSource, newSettingsPage } = require('./helpers/settingsPage');
const { webSource } = require('./helpers/webSource');

// 0149 (contract C-I): Settings -> Sports. The followed leagues (GET /api/sports/follow; read-only since D-42, the
// keyword list retired) and a preview of the recognised events (GET /api/sports/preview) with the rule that matched
// and the channels. Also the Manage Content Sport
// toggle's tooltip now says it helps sport recognition. The old web app has no such tab.
const js = (file) => webSource(`js/${file}`);
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');

function harness(replies) {
    const requests = [];
    const el = () => ({ innerHTML: '', textContent: '', value: '', disabled: false, classList: { toggle() {} }, addEventListener() {} });
    const elements = Object.fromEntries(['sports-follow-chips', 'sports-league-select', 'sports-team-league', 'sports-team-select', 'sports-follow-input', 'sports-follow-add', 'sports-follow-save',
        'sports-status', 'sports-preview-list'].map(id => [id, el()]));
    const context = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        localStorage: { getItem: () => 'tok', setItem() {}, removeItem() {} },
        document: { getElementById: (id) => elements[id] || null, querySelectorAll: () => [] },
        setTimeout, clearTimeout,
        fetch: async (url, opts = {}) => {
            const key = `${opts.method || 'GET'} ${url}`;
            requests.push({ key, body: opts.body ? JSON.parse(opts.body) : undefined });
            const reply = typeof replies[key] === 'function' ? replies[key]() : replies[key];
            const status = reply === undefined ? 404 : 200;
            return { ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => reply, text: async () => JSON.stringify(reply) };
        }
    });
    context.window = context;
    loadUi(context);
    vm.runInContext(js('api.js'), context);
    loadUi(context);
    vm.runInContext(settingsSource(), context);
    const settings = newSettingsPage(context);
    return { settings, elements, requests };
}

const NOW = Date.now();
const event = (title, extra = {}) => ({
    id: 'abc', title, league: 'NFL', start: NOW - 60000, end: NOW + 3600000, live: true, rule: 'keyword', match: 'NFL',
    channels: [{ sourceId: 1, id: 'pos_1', name: 'Sky <Sports> UHD', number: 501, quality: 'UHD' }, { sourceId: 1, id: 'pos_2', name: 'ESPN', number: 502, quality: null }],
    ...extra
});

test('Settings has a Sport page; Status explains what counts as sport', () => {
    assert.match(html, /data-tab="sport"><span class="settings-row-name">Sport</);
    assert.match(html, /<div id="tab-status" class="tab-content">[\s\S]*?counts as sport[\s\S]*?id="sports-preview-list"/);
});

test('D-42 (#195): the followed leagues show read-only (no keyword editing), and the preview lists what matched', async () => {
    const { settings, elements, requests } = harness({
        'GET /api/sports/follow': { keywords: ['NFL', 'F1'], leagues: [] },
        'GET /api/sports/preview': { now: NOW, events: [event('NFL: Chiefs <v> Bills')] }
    });
    settings.sportPreview.initSports();
    await settings.sportPreview.loadSports();
    assert.match(elements['sports-follow-chips'].innerHTML, /NFL[\s\S]*F1/);
    assert.doesNotMatch(elements['sports-follow-chips'].innerHTML, /data-sports-remove/, 'nothing to remove');
    assert.doesNotMatch(html, /id="sports-follow-(?:input|add|save)"|id="sports-league-select"|id="sports-team-league"/, 'no keyword editor');
    assert.match(html, /Leagues that count as sport/);
    assert.equal(requests.some(r => r.key.startsWith('PUT ')), false);
    const rows = elements['sports-preview-list'].innerHTML;
    assert.ok(rows.includes('NFL: Chiefs &lt;v&gt; Bills'), 'escaped');
    assert.ok(rows.includes('>Live<'), 'sentence case, not LIVE');
    assert.ok(rows.includes('Keyword'), 'the matched rule');
    assert.match(rows, /<summary><span class="pig-amount">2<\/span> channels<\/summary>/);
    assert.ok(rows.includes('501 Sky &lt;Sports&gt; UHD'), 'the channel names, expandable');
});

// 0151: the preview is grouped by kind (0150): Events, Replays, then Shows and Placeholders collapsed until
// their heading is clicked; each row shows why it is that kind and the guide titles merged into it.
test('the preview groups by kind: events and replays open, shows and placeholders collapsed; aliases listed', async () => {
    const { settings, elements } = harness({
        'GET /api/sports/follow': { keywords: ['AFLW'] },
        'GET /api/sports/preview': { now: NOW, events: [
            event('NFL Blitz', { kind: 'show', kindRule: 'show: "blitz"', aliases: ['NFL Blitz'] }),
            event('Carlton Blues v Richmond Tigers', { kind: 'event', kindRule: 'event: a match-up', league: 'AFLW',
                aliases: ['Live AFLW: Carlton v Richmond', "Women's AFL - AFLW: Carlton v Richmond"] }),
            event('NBA 06', { kind: 'placeholder', kindRule: 'placeholder: ends in a bare ":"', aliases: ['NBA 06 :'] }),
            event('Packers v Jets', { kind: 'replay', kindRule: 'replay: a game with "re airs"', live: false,
                aliases: ['NFL Game Re-Airs - 2026: Packers vs. Jets - Week 2'] })
        ] }
    });
    settings.sportPreview.initSports();
    await settings.sportPreview.loadSports();
    const html = () => elements['sports-preview-list'].innerHTML;
    const order = ['Events (1)', 'Replays (1)', 'Shows (1)', 'Placeholders (1)'].map(h => html().indexOf(h));
    assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), 'Events, Replays, Shows, Placeholders in that order');
    assert.ok(html().includes('Carlton Blues v Richmond Tigers') && html().includes('Packers v Jets'), 'events and replays open');
    assert.ok(!html().includes('NFL Blitz') && !html().includes('>NBA 06<'), 'shows and placeholders collapsed');
    assert.match(html(), /<summary><span class="pig-amount">2<\/span> guide titles<\/summary>[\s\S]*Live AFLW: Carlton v Richmond[\s\S]*Women&#39;s AFL - AFLW/);
    assert.ok(html().includes('event: a match-up'), 'why it is an event');

    settings.sportPreview.toggleSportsKind('show');
    assert.ok(html().includes('NFL Blitz') && html().includes('show: &quot;blitz&quot;'), 'a click opens the shows');
    assert.match(html(), /data-sports-kind="show" aria-expanded="true"/);
    settings.sportPreview.toggleSportsKind('event');
    assert.ok(!html().includes('Carlton Blues v Richmond Tigers'), 'events collapse too');
});

test('the Manage Content Sport toggle says it helps sport recognition', () => {
    const source = js('components/SourceManager.js');
    assert.doesNotMatch(source, /Sport on now row/);
    assert.match(source, /title="Sport category: [^"]*counts as sport[^"]*"/);
});
