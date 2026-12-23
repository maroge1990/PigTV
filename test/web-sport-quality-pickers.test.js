'use strict';
// #266 (D-65), S17: wherever Sport offers a choice of feeds for a game (the card's Quality, the record pop-up's Quality)
// there is one row per feed: its measured quality and frame rate, then its channel. Feeds of one channel name (quality
// words aside) stand together, best first (4K, 1080, 720, SD, then the higher frame rate), in the server's best-first
// order of channels; one never measured goes by its name's label.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser, answer, NOW, page } = require('./helpers/sportWeb');

const H = 3600000;
const air = { start: NOW - H, end: NOW + 2 * H };
// the server's order (C-I: best first by the name's quality, then health, favourite, guide order)
const SKY = [
    { sourceId: 1, stableId: 'u1', id: '201', name: 'UK| SKY SPORTS F1 ᵁᴴᴰ', quality: 'UHD', measured: { label: '1080', fps: 50 }, ...air },
    { sourceId: 1, stableId: 'u2', id: '202', name: 'UK| SKY SPORTS F1 FHD', quality: 'FHD', measured: { label: '4K', fps: 50 }, ...air },
    { sourceId: 1, stableId: 'u3', id: '203', name: 'UK| SKY SPORTS F1 HD', quality: 'HD', measured: { label: '1080', fps: 50 }, ...air },
    { sourceId: 1, stableId: 'u4', id: '204', name: 'UK| SKY SPORTS F1 HD', quality: 'HD', measured: { label: '1080', fps: 25 }, ...air },
    { sourceId: 1, stableId: 'u5', id: '205', name: 'UK| SKY SPORTS F1 SD', quality: 'SD', ...air },
    { sourceId: 1, stableId: 's1', id: '101', name: 'Stan Sport 1', ...air }
];

async function harness({ phone = false, channels = SKY } = {}) {
    const f = answer();
    f.games.find(g => g.id === 'ars').channels = channels.map(c => ({ ...c }));
    const b = browser({ request: async (m, url) => (url === '/sports/front' ? f : url === '/sports/pages/preferences' ? { spoilerFree: false } : url === '/recordings/scheduled' ? [] : {}),
        recordings: { schedule: async () => ({}) } });
    b.context.matchMedia = (q) => ({ matches: phone && /max-width/.test(q), addEventListener() {} });
    b.context.window.matchMedia = b.context.matchMedia;
    const played = [];
    const app = { currentUser: { role: 'admin' }, navigateTo: () => {}, setLocation() {},
        channelList: { channels: SKY.map(c => ({ sourceId: c.sourceId, stableId: c.stableId, id: `p${c.id}` })),
            loadSources: async () => {}, loadChannels: async () => {}, selectChannel: async (d) => played.push(d.channelId) } };
    const p = page(b, app);
    await p.show('');
    p.labels = { EPL: 'Premier League' };
    const dialog = () => b.document.body.querySelector('dialog');
    const body = () => dialog()?.querySelector('.ui-dialog-body')?.innerHTML || '';
    const press = (attrs) => {
        const el = b.document.createElement('button');
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        dialog().querySelector('.ui-dialog-body').appendChild(el);
        el.click();
        return el;
    };
    return { b, p, played, dialog, body, press, settle: () => new Promise(setImmediate) };
}
const plain = (o) => JSON.parse(JSON.stringify(o));
test('grouping: one row per name (quality words aside), chips best first, same quality and fps folded in server order', () => {
    const { V } = browser();
    const rows = V.channelGroups(SKY);
    assert.deepEqual(plain(rows.map(r => r.name)), ['UK| SKY SPORTS F1', 'Stan Sport 1']);
    assert.deepEqual(plain(rows[0].chips.map(c => [c.q.label, c.q.fps, c.q.measured, c.channels.map(x => x.stableId)])
        ), [['4K', 50, true, ['u2']], ['1080', 50, true, ['u1', 'u3']], ['1080', 25, true, ['u4']], ['SD', null, false, ['u5']]]);
    assert.deepEqual(plain(rows[1].chips.map(c => [c.q.label, c.q.measured])), [[null, false]], 'one copy, nothing measured: no label');
    assert.equal(V.baseName('Sky Sports Main Event 1080p50'), 'Sky Sports Main Event');
    assert.equal(V.baseName('ESPN (720p)'), 'ESPN');
    assert.equal(V.baseName('HDTV Classics'), 'HDTV Classics', 'a word that only starts with HD stays');
    // two quality words joined by a slash (the fake provider's "UHD/4K"): neither, nor the slash, stays in the row's name
    assert.equal(V.baseName('UK| SKY SPORTS F1 UHD/4K'), 'UK| SKY SPORTS F1');
    assert.equal(V.baseName('Sky Sports F1 4K/HDR'), 'Sky Sports F1');
    assert.equal(V.baseName('BBC One/Two'), 'BBC One/Two', 'a slash between other words stays');
    assert.deepEqual(plain(V.channelGroups([{ name: 'UK| SKY SPORTS F1 UHD/4K' }, { name: 'UK| SKY SPORTS F1 FHD' }]).map(r => r.name)), ['UK| SKY SPORTS F1'],
        'without the server\'s nameKey the copies still share one row');
    assert.deepEqual([{ label: '4K', fps: 50 }, { label: '1080', fps: 25 }, { label: '720', fps: null }, { label: 'SD' }, { label: null, fps: null }, undefined].map(q => V.qualityWords(q)),
        ['4K · 50 fps', 'HD 1080 · 25 fps', 'HD 720', 'SD', 'Quality unknown', 'Quality unknown']);
});

/** The Quality page's rows: [index, quality, channel, chosen]. */
const rowsOf = (html) => [...html.matchAll(/aria-checked="(true|false)" data-act="r-on" data-index="(\d)"[\s\S]*?popup-label">([^<]+)<\/span><span class="popup-sub pig-amount">([^<]+)</g)].map(m => [m[2], m[3], m[4], m[1] === 'true']);

test('the record pop-up\'s Quality page, on a computer and a phone: a row per feed, best first within a channel, the chosen one ticked', async () => {
    for (const phone of [false, true]) {
        const h = await harness({ phone });
        h.p.openRecord('ars');
        h.press({ 'data-act': 'r-screen', 'data-to': 'quality' });
        const want = [['1', '4K · 50 fps', 'UK| SKY SPORTS F1 FHD'], ['0', 'HD 1080 · 50 fps', 'UK| SKY SPORTS F1 ᵁᴴᴰ'], ['2', 'HD 1080 · 50 fps', 'UK| SKY SPORTS F1 HD'],
            ['3', 'HD 1080 · 25 fps', 'UK| SKY SPORTS F1 HD'], ['4', 'SD', 'UK| SKY SPORTS F1 SD'], ['5', 'Quality unknown', 'Stan Sport 1']];
        assert.deepEqual(rowsOf(h.body()), want.map(r => [...r, r[0] === '0']), 'the server\'s first is chosen');
        h.press({ 'data-act': 'r-on', 'data-index': '1' });
        assert.match(h.body(), />Quality<\/span><\/span><span class="popup-value pig-amount">4K · 50 fps<\/span>/, 'back on the main page, the feed it records');
        h.press({ 'data-act': 'r-screen', 'data-to': 'quality' });
        assert.deepEqual(rowsOf(h.body()).filter(r => r[3]).map(r => r[0]), ['1']);
    }
});

test('the server\'s nameKey decides the rows when it is sent (both clients group alike)', () => {
    const { V } = browser();
    const rows = V.channelGroups([
        { sourceId: 1, id: '1', name: 'Fox Sports 505', nameKey: 'fox sports' },
        { sourceId: 1, id: '2', name: 'Fox Sports', nameKey: 'fox sports', measured: { label: '720', fps: 60 } },
        { sourceId: 1, id: '3', name: 'Kayo 1 HD', nameKey: 'kayo one' }, { sourceId: 1, id: '4', name: 'Kayo 1', nameKey: 'kayo 1' }
    ]);
    assert.deepEqual(plain(rows.map(r => [r.key, r.chips.flatMap(c => c.channels.map(x => x.id))])), [['fox sports', ['2', '1']], ['kayo one', ['3']], ['kayo 1', ['4']]]);
});

// Codex (medium): copies of one name in the same quality but on different airings (C-I's own start/end per channel)
// were folded into one, so only the first could be recorded.
test('same name and quality on different airings: two rows, each says when, both can be recorded', async () => {
    const h = await harness({ channels: [
        { sourceId: 1, stableId: 'u1', id: '201', name: 'Sky Sports F1 HD', measured: { label: '1080', fps: 50 }, start: NOW - H, end: NOW + 2 * H },
        { sourceId: 1, stableId: 'u2', id: '202', name: 'Sky Sports F1', measured: { label: '1080', fps: 50 }, start: NOW - H / 2, end: NOW + 3 * H }
    ] });
    h.p.openRecord('ars');
    h.press({ 'data-act': 'r-screen', 'data-to': 'quality' });
    const UI = h.b.context.window.UI, st = h.p.window.st;
    assert.deepEqual(rowsOf(h.body()).map(r => r[2]), st.airings.map(a => `${a.c.name} · ${UI.dateRange(a.start, a.end)}`));
    h.press({ 'data-act': 'r-on', 'data-index': '1' });
    assert.equal(st.airings[st.index].c.stableId, 'u2', 'the second airing chosen');
});
