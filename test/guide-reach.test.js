const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #629: how far a guide reaches is what one in twenty of its channels reaches, not its very last programme.
const sandbox = serverSandbox('guide-reach');
const load = p => require(path.join(sandbox, 'server', p));
const { getDb } = load('db/sqlite.mts');
const { reachOf, reach, remember } = load('services/guideReach.mts');
after(() => { try { getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const ends = (...groups) => groups.flatMap(([n, end]) => Array(n).fill(end));

test('up to one channel in twenty listing further ahead does not count', () => {
    assert.equal(reachOf([]), 0);
    assert.equal(reachOf([5]), 5);
    assert.equal(reachOf(ends([4, 9000], [16131, 48])), 48, "production's guide, 24 Dec");
    assert.equal(reachOf(ends([1, 9000], [39, 48])), 48);
    assert.equal(reachOf(ends([5, 72], [35, 48])), 72, 'more than that is how far the guide reaches');
});

test('kept for its own generation only; worked out from the rows when it is not', () => {
    const add = getDb().prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES (?, 7, 0, ?, ?, 3)');
    for (let i = 0; i < 40; i++) add.run(`c${i}`, i ? 48 : 9000, 'Show');
    assert.equal(reach(7, 2), null, 'no programmes');
    assert.equal(reach(7, 3), 48);
    getDb().prepare('DELETE FROM epg_programs WHERE source_id = 7').run();
    assert.equal(reach(7, 3), 48, 'not read again');
    assert.equal(reach(7, 4), null);
    remember(7, 4, 60);
    assert.equal(reach(7, 4), 60);
    assert.equal(reach(7, 3), null, 'an earlier generation is not answered for it');
});
