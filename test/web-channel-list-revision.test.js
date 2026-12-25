'use strict';
// #490: the web reads the channel list a page at a time; a list that changes between pages is read again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadApi } = require('./helpers/webApi');

/** A server of `channels` whose list changes (`change(list)`) just before the request numbered `at`. */
function server(channels, at, change) {
    let list = channels, revision = 1, asked = 0;
    const context = vm.createContext({ console, localStorage: { getItem: () => null } });
    loadApi(context);
    context.API.request = async (method, url) => {
        if (++asked >= at && change) { const next = change(list, asked); if (next) { list = next; revision++; } }
        const offset = Number(new URL(url, 'http://x').searchParams.get('offset'));
        return { total: list.length, offset, channels: list.slice(offset, offset + 200), revision: String(revision) };
    };
    return { all: async () => Array.from(await context.API.library.allChannels(), c => c.id), asked: () => asked, list: () => list };
}
const channels = (n) => Array.from({ length: n }, (_, i) => ({ sourceId: 1, id: `c${i}` }));

test('#490: a channel removed before a page already read: the list is read again, nothing skipped', async () => {
    let done = false;
    const s = server(channels(450), 2, (list) => (done ? null : (done = true, list.slice(1))));
    const got = await s.all();
    assert.deepEqual(got, Array.from(s.list(), c => c.id));
});

test('#490: a channel added before a page already read: none is shown twice and the last is read', async () => {
    let done = false;
    const s = server(channels(400), 2, (list) => (done ? null : (done = true, [{ sourceId: 1, id: 'new' }, ...list])));
    const got = await s.all();
    assert.deepEqual(got, Array.from(s.list(), c => c.id));
});

test('#490: a list that keeps changing is given up on after three reads, each channel once', async () => {
    const s = server(channels(400), 2, (list, n) => [{ sourceId: 1, id: `n${n}` }, ...list]);
    const got = await s.all();
    assert.equal(new Set(got).size, got.length);
    assert.equal(s.asked(), 2 + 3 + 3, "three reads, then no more");
});
