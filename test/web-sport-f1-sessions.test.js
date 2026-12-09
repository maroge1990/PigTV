'use strict';
// #377 (Codex high on round 50): the F1 page's sessions are actionable rows again. The old weekend tiles opened each
// session through its `f1s:` game; the round-50 skeleton only highlighted a chip. Now every session of the weekend is a row
// in the main column, the selected one first: a live session with a matched channel plays it, a finished one plays its
// recording, one to come offers Record (its ⋯ menu).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { browser, answer, NOW, page, root } = require('./helpers/sportWeb');

const H = 3600000, D = 86400000;
const settle = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };

function weekend() {
    const p = JSON.parse(fs.readFileSync(path.join(root, 'test/golden/sports-page-f1.json'), 'utf8'));
    p.weekend.sessions = [
        { id: 'qualifying', name: 'Qualifying', start: NOW - 30 * H, end: NOW - 29 * H, status: 'done', channels: [], card: 'espn:racing/f1:401839127' },
        { id: 'sprint', name: 'Sprint', start: NOW - H, end: NOW + H, status: 'live', card: 'espn:racing/f1:401839129',
            channels: [{ sourceId: 1, stableId: 'f', id: '506', name: 'Fox Sports 506', start: NOW - H - 600000, end: NOW + H }] },
        { id: 'race', name: 'Race', start: NOW + D, end: NOW + D + 2 * H, status: 'scheduled', card: 'espn:racing/f1:401839128',
            channels: [{ sourceId: 1, stableId: 'f', id: '506', name: 'Fox Sports 506', start: NOW + D - 600000, end: NOW + D + 2 * H }] }];
    delete p.periods;
    return p;
}
async function harness() {
    const played = [], watched = [];
    const data = weekend();
    const b = browser({ request: async (m, url) => (url === '/sports/front' ? answer() : url === '/sports/pages/preferences' ? { spoilerFree: false }
        : url === '/info' ? { features: { sportPages: true } } : url === '/sports/pages/f1' ? data
            : url === '/recordings' ? [{ id: 9, gameId: 'espn:racing/f1:401839127', status: 'completed', is_partial: 0, duration_sec: 7000, started_at: 1 }] : {}),
    recordings: { schedule: async () => ({}) } });
    const app = { setLocation() {}, navigateTo() {}, pages: { recordings: { play: async (id) => { played.push(id); } } },
        channelList: { channels: [{ sourceId: 1, stableId: 'f', id: 'p506' }], loadSources: async () => {}, loadChannels: async () => {},
            selectChannel: async (d) => watched.push(d.channelId) } };
    const p = page(b, app);
    await p.show('Motorsport/F1');
    await settle();
    return { b, p, played, watched };
}

test('the F1 page lists every session as a row with its game action, the selected (live) one first', async () => {
    const h = await harness();
    const html = h.p.root.innerHTML;
    const ids = [...html.matchAll(/class="xb" data-act="game" data-id="(f1s:[^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(ids, ['f1s:sprint', 'f1s:qualifying', 'f1s:race']);
    assert.match(html, /data-id="f1s:sprint"[\s\S]*?<span class="x1 live pig-amount"><span class="dot" aria-hidden="true"><\/span>Live<\/span><span class="x2">Fox Sports 506<\/span>/);
});

test('a live session with a matched channel plays it; a finished one plays its recording; one to come offers Record', async () => {
    const h = await harness();
    await h.p.select('f1s:sprint', null);
    assert.deepEqual(h.watched, ['p506'], 'live: its channel plays');
    await h.p.select('f1s:qualifying', null);
    assert.deepEqual(h.played, [9], 'finished: its recording plays');
    assert.match(h.p.root.innerHTML, /<button type="button" class="more-btn" data-act="more" data-id="f1s:race"/, 'to come: its ⋯ menu');
    const anchor = h.b.document.createElement('button'); h.b.document.body.appendChild(anchor);
    h.p.openMenu(h.p.game('f1s:race'), anchor);
    assert.match(h.b.document.body.querySelector('.sp-menu').innerHTML, /data-act="record" data-id="f1s:race"/, 'Record this session');
});
