// #595: a guide sync removed the old guide 20,000 programmes at a time, holding every stream and page for about 0.8 s a slice
// on production, each slice first reading past the whole live guide; and every programme written also went into an index on
// end_time that no lookup uses.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('guide-purge');
process.env.PIGTV_DB_BACKUPS = '0';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite.mts');
const { purgeEpgRows } = load('services/guideWrite.mts');
const MOST = 2000; // programmes in one step

let d;
before(() => { d = sqlite.getDb(); });
after(() => { d.close(); removeSandbox(sandbox); });

/** The guide of source 1 in generations 3 (old), 4 (live) and 5 (left by a stopped sync), and another provider's. */
function fill() {
    d.exec('DELETE FROM epg_programs');
    const add = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES (?, ?, ?, ?, 'News', ?)`);
    d.transaction(() => {
        for (const [source, gen, rows] of [[1, 3, 4500], [1, 4, 3000], [1, 5, 2500], [2, 3, 50]]) {
            for (let i = 0; i < rows; i++) add.run(`c${i % 50}`, source, i, i + 1, gen);
        }
    })();
}
const held = () => d.prepare('SELECT source_id || \':\' || gen AS k, COUNT(*) AS n FROM epg_programs GROUP BY 1 ORDER BY 1').all().map(r => `${r.k}=${r.n}`);

/** Runs the purge; the programmes each step removed, and each statement's plan. */
async function watched(...args) {
    const real = d.prepare, steps = [], plans = [];
    d.prepare = function (sql) {
        const stmt = real.call(this, sql);
        if (!/DELETE FROM epg_programs/.test(sql)) return stmt;
        plans.push(real.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(1, 1).map(r => r.detail).join(' | '));
        return { run: (...a) => { const r = stmt.run(...a); steps.push(r.changes); return r; } };
    };
    try { return { total: await purgeEpgRows(...args), steps, plans }; } finally { delete d.prepare; }
}

test('#595: all but the live guide goes in short steps, each finding its programmes without reading the live ones', async () => {
    fill();
    const { total, steps, plans } = await watched(1, '<>', 4);
    assert.equal(total, 7000);
    assert.deepEqual(held(), ['1:4=3000', '2:3=50'], 'the live guide and the other provider\'s stay');
    assert.ok(Math.max(...steps) <= MOST, `steps of ${steps}`);
    assert.ok(plans.length);
    for (const plan of plans) assert.match(plan, /idx_epg_source_gen \(source_id=\? AND gen[<>=]\?\)/);
});

test('#595: one generation goes in short steps too', async () => {
    fill();
    const { total, steps } = await watched(1, '=', 5);
    assert.equal(total, 2500);
    assert.deepEqual(held(), ['1:3=4500', '1:4=3000', '2:3=50']);
    assert.ok(Math.max(...steps) <= MOST, `steps of ${steps}`);
});

test('#595: other work runs between the steps', async () => {
    fill();
    let turns = 0, on = true;
    const turn = () => { turns++; if (on) setImmediate(turn); };
    setImmediate(turn);
    await purgeEpgRows(1, '<>', 4);
    on = false;
    assert.ok(turns >= 3, `${turns} turns`);
});

test('#595: the index no lookup uses is gone, also from a database an older build made', () => {
    const indexes = () => d.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'epg_programs' ORDER BY name`).pluck().all();
    const kept = ['idx_epg_channel_time', 'idx_epg_source_gen'];
    assert.deepEqual(indexes(), kept);
    d.exec('CREATE INDEX idx_epg_cleanup ON epg_programs(end_time)');
    sqlite.initSchema();
    assert.deepEqual(indexes(), kept);
});
