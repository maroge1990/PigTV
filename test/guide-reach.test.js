const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #629: how far a guide reaches is what one in twenty of its channels reaches, not its very last programme.
const sandbox = serverSandbox('guide-reach');
const load = p => require(path.join(sandbox, 'server', p));
const { getDb } = load('db/sqlite.mts');
const { reachOf, endsOf, remember, forget, muchLess } = load('services/guideReach.mts');
after(() => { try { getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const ends = (...groups) => groups.flatMap(([n, end]) => Array(n).fill(end));

test('up to one channel in twenty listing further ahead does not count', () => {
    assert.equal(reachOf([]), 0);
    assert.equal(reachOf([5]), 5);
    assert.equal(reachOf(ends([4, 9000], [16131, 48])), 48, "production's guide, 24 Dec");
    assert.equal(reachOf(ends([1, 9000], [39, 48])), 48);
    assert.equal(reachOf(ends([5, 72], [35, 48])), 72, 'more than that is how far the guide reaches');
});

const H = 3600e3;
const held = (before, after) => muchLess(before.map(h => h * H), after.map(h => h * H), 0);

test('a guide with much less to come is held', () => {
    const before = ends([96, 32], [4, 96]);
    assert.ok(held(before, ends([100, 12])), 'every channel cut short, though most had less than 36 h');
    assert.ok(held(ends([60, 72], [40, 24]), ends([40, 24])), 'most channels left out');
    assert.ok(held(ends([49, 72], [51, 24]), ends([100, 24])), 'just under half of them cut short');
    assert.deepEqual(held(ends([10, 48]), ends([10, 12])), { from: 48 * H, to: 12 * H });
});

test('an ordinary guide is not', () => {
    const before = ends([96, 32], [4, 9000]);
    assert.equal(held(before, ends([96, 32])), null, 'a few that listed far ahead are gone');
    assert.equal(held(before, ends([96, 32], [4, 12])), null, 'or list less');
    assert.equal(held(ends([5, 120], [95, 48]), ends([5, 120], [96, 48])), null, 'a channel is added');
    assert.equal(held(ends([99, 10], [1, 30]), ends([100, 10])), null, 'one far-off listing is cancelled');
    assert.equal(held(ends([80, 48]), ends([60, 48])), null, 'a quarter of the channels is gone');
    assert.equal(held(ends([100, 5]), ends([100, 1])), null, 'the one on screen has run out itself');
    assert.equal(held(ends([90, -5], [10, 24]), ends([100, 1.6])), null, 'most of its channels have');
    assert.equal(held(ends([10, -5]), ends([10, -5])), null);
    assert.equal(held([], ends([10, 5])), null);
});

test('kept for its own generation only; worked out from the rows when it is not', () => {
    const add = getDb().prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES (?, 7, 0, ?, ?, 3)');
    for (const end of [20, 48]) for (let i = 0; i < 3; i++) add.run(`c${i}`, end + i, 'Show');
    assert.deepEqual(endsOf(7, 2), [], 'no programmes');
    assert.deepEqual(endsOf(7, 3).sort(), [48, 49, 50]);
    getDb().prepare('DELETE FROM epg_programs WHERE source_id = 7').run();
    assert.equal(endsOf(7, 3).length, 3, 'not read again');
    assert.deepEqual(endsOf(7, 4), []);
    remember(7, 4, [60]);
    assert.deepEqual(endsOf(7, 4), [60]);
    forget(7);
    assert.deepEqual(endsOf(7, 4), []);
});
