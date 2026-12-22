const { test } = require('node:test');
const assert = require('node:assert/strict');
const { followMatchesFor } = require('../server/services/sportCards.mts');

// #544: Coming up's All events asks this of every stored game of a season for each page: 2,430 MLB games with eight followed
// teams took about 0.8 s of the main thread.
const TEAMS = Array.from({ length: 30 }, (_, i) => ({ name: `City${i} Club${i}`, aliases: [`City${i} Club${i}`, `Club${i}`, `C${i} Club${i}`] }));
const games = Array.from({ length: 2430 }, (_, i) => ({ id: `espn:mlb:${i}`, league: 'MLB', competitors: [TEAMS[i % 30], TEAMS[(i * 7 + 1) % 30]] }));
const follow = { MLB: TEAMS.slice(0, 8).map(t => t.name) };

test('a season of games is matched with eight followed teams well within a page\'s time', { skip: process.env.PIGTV_SKIP_PERF === '1' }, () => {
    const began = performance.now();
    const matched = games.map(g => followMatchesFor(g, follow));
    const took = performance.now() - began;
    assert.ok(took < 200, `${took.toFixed(0)} ms`);
    for (const [i, g] of games.entries()) assert.deepEqual(matched[i].map(m => m.name).sort(), follow.MLB.filter(n => g.competitors.some(c => c.name === n)).sort());
});
