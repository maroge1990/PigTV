'use strict';
// #345: a press of a finished game plays PigTV's recording of it (recordings[].gameId = the card's id), else nothing. What a
// press of a game on now or to come does, and the menu: test/web-sport-home.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser, answer, page } = require('./helpers/sportWeb');

const plain = (o) => JSON.parse(JSON.stringify(o));
async function harness({ recordings = [] } = {}) {
    const f = answer();
    const calls = [], played = [], recPlayed = [], recOpts = [];
    const b = browser({ request: async (m, url) => { calls.push([m, url]); return url === '/sports/front' ? f : url === '/sports/pages/preferences' ? { spoilerFree: false } : url === '/recordings' ? recordings : {}; } });
    const app = { currentUser: { role: 'admin' }, navigateTo() {}, setLocation() {},
        pages: { recordings: { play: async (id, o) => { recPlayed.push(id); recOpts.push(o); } } },
        channelList: { channels: [{ sourceId: 1, stableId: 's1', id: 'p1' }, { sourceId: 1, stableId: 's9', id: 'p9' }], loadSources: async () => {}, loadChannels: async () => {}, selectChannel: async (d) => played.push(d.channelId) } };
    const p = page(b, app);
    await p.show('');
    return { b, p, f, calls, played, recPlayed, recOpts };
}

test('finished: a press plays the whole completed recording of the game (not partial, longest, earliest); none: nothing', async () => {
    const rows = [
        { id: 7, gameId: 'avl', status: 'failed', started_at: 5, duration_sec: 9000 },
        { id: 8, gameId: 'avl', status: 'completed', started_at: 10, duration_sec: 3000, is_partial: 1 },
        { id: 9, gameId: 'avl', status: 'completed', started_at: 20, duration_sec: 7000, is_partial: 0 },
        { id: 12, gameId: 'avl', status: 'completed', started_at: 30, duration_sec: 7000, is_partial: 0 },
        { id: 13, gameId: 'avl', status: 'completed', started_at: 40, duration_sec: 6000, is_partial: 0 },
        { id: 10, gameId: 'pen', status: 'recording', started_at: 30, watch_live: false },
        { id: 11, gameId: null, status: 'completed', started_at: 40, title: 'Aston Villa v Brentford' }
    ];
    const h = await harness({ recordings: rows });
    await h.p.press('avl');
    assert.deepEqual(h.recPlayed, [9], 'not partial, longest, then the earliest start');
    await h.p.press('pen');
    assert.deepEqual(h.recPlayed, [9], 'still recording but not watchable: nothing');
    await h.p.press('nfl');
    assert.deepEqual(h.recPlayed, [9], 'no recording: nothing');
    const bad = await harness();
    bad.b.context.API.request = async () => { throw new Error('down'); };
    await bad.p.press('avl');
    assert.deepEqual(bad.recPlayed, []);
});

test('finished game with no completed recording but one still recording that can be watched live: plays it from its start', async () => {
    const h = await harness({ recordings: [{ id: 21, gameId: 'avl', status: 'recording', watch_live: true, started_at: 1 }] });
    await h.p.press('avl');
    assert.deepEqual(h.recPlayed, [21]);
    const [{ row, ...how }] = plain(h.recOpts);
    assert.deepEqual(how, { watch: true, noLive: true }, 'from its start, with no way to the live edge');
    assert.equal(row.id, 21, 'and what it is, for the player\'s card');
    const partialFirst = await harness({ recordings: [{ id: 5, gameId: 'avl', status: 'completed', is_partial: 1, duration_sec: 99999 }, { id: 6, gameId: 'avl', status: 'completed', is_partial: 0, duration_sec: 10 }] });
    await partialFirst.p.press('avl');
    assert.deepEqual(partialFirst.recPlayed, [6], 'a whole recording beats a longer partial one');
    // a partial completed copy ranks below a whole one still finishing; with nothing else it is played (longest first)
    const P = require('node:vm').runInContext('SportsPage', browser({ request: async () => ({}) }).context);
    const rows = [{ id: 1, gameId: 'avl', status: 'completed', is_partial: 1, duration_sec: 5000 }, { id: 2, gameId: 'avl', status: 'recording', watch_live: true },
        { id: 3, gameId: 'avl', status: 'completed', is_partial: 1, duration_sec: 6000 }];
    assert.equal(P.recordingFor(rows, { id: 'avl' }).id, 2, 'a watchable copy still recording beats a partial completed one');
    assert.equal(P.recordingFor(rows.filter(r => r.id !== 2), { id: 'avl' }).id, 3, 'only partial copies: the longest');
});

test('SportsPage.recordingFor ignores rows of other games, unfinished rows and bad input', () => {
    const { vm } = { vm: require('node:vm') };
    const b = browser({ request: async () => ({}) });
    const P = vm.runInContext('SportsPage', b.context);
    assert.equal(P.recordingFor(null, { id: 'a' }), null);
    assert.equal(P.recordingFor([{ id: 1, gameId: 'b', status: 'completed' }], { id: 'a' }), null);
    assert.equal(P.recordingFor([{ id: 1, gameId: 'a', status: 'completed' }], { id: 'a' }).id, 1);
});

test('#345: a recording lookup is invalidated by a newer press or leaving Sport: answers in reverse order play only the newest', async () => {
    const h = await harness();
    const pending = [];
    h.b.context.API.request = (m, url) => (url === '/recordings' ? new Promise(res => pending.push(res)) : Promise.resolve({}));
    h.p.front.games.push({ ...h.p.game('avl'), id: 'avl2', title: 'Second final' });
    const a = h.p.press('avl');          // first press
    const b = h.p.press('avl2');         // a newer press
    pending[1]([{ id: 2, gameId: 'avl2', status: 'completed' }]); await b;
    pending[0]([{ id: 1, gameId: 'avl', status: 'completed' }]); await a;
    assert.deepEqual(h.recPlayed, [2], 'the older answer arriving last plays nothing');
    const c = h.p.press('avl');
    h.p.hide();
    pending[2]([{ id: 1, gameId: 'avl', status: 'completed' }]); await c;
    assert.deepEqual(h.recPlayed, [2], 'left Sport meanwhile: nothing');
});

test('#345: choosing a channel to watch ends an older finished-card lookup still on its way', async () => {
    const h = await harness();
    let answer;
    const real = h.b.context.API.request;
    h.b.context.API.request = (m, url) => (url === '/recordings' ? new Promise(res => { answer = res; }) : real(m, url));
    const lookup = h.p.press('avl');
    const watching = h.p.watch('ars', '1:s1'); // a choice in Quality: watch() directly, before the lookup answers
    answer([{ id: 5, gameId: 'avl', status: 'completed' }]);
    await lookup; await watching;
    assert.deepEqual(h.recPlayed, [], 'no recording opens over the channel the person chose');
});
