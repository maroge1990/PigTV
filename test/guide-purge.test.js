// #595: a guide sync removed the old guide 20,000 programmes at a time, holding every stream and page for about 0.8 s a slice
// on production, each slice first reading past the whole live guide; and every programme written also went into an index on
// end_time that made the searches using it slower.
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
const MOST = 3000; // programmes in one step

let d;
before(() => { d = sqlite.getDb(); });
after(() => { d.close(); removeSandbox(sandbox); });

/** The guide of source 1 in generations 3 (old), 4 (live) and 5 (left by a stopped sync), and another provider's. */
function fill() {
    d.exec('DELETE FROM epg_programs');
    const add = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES (?, ?, ?, ?, 'News', ?)`);
    d.transaction(() => {
        for (const [source, gen, rows] of [[1, 3, 7000], [1, 4, 3000], [1, 5, 3500], [2, 3, 50]]) {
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
        plans.push(real.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(1, 1, 1).map(r => r.detail).join(' | '));
        return { run: (...a) => { const r = stmt.run(...a); steps.push(r.changes); return r; } };
    };
    try { return { total: await purgeEpgRows(...args), steps, plans }; } finally { delete d.prepare; }
}

test('#595: all but the live guide goes in short steps, each finding its programmes without reading the live ones', async () => {
    fill();
    const { total, steps, plans } = await watched(1, '<>', 4);
    assert.equal(total, 10500);
    assert.deepEqual(held(), ['1:4=3000', '2:3=50'], 'the live guide and the other provider\'s stay');
    assert.ok(Math.max(...steps) <= MOST, `steps of ${steps}`);
    assert.ok(plans.length);
    for (const plan of plans) assert.match(plan, /idx_epg_source_gen \(source_id=\? AND gen[<>=]\?\)/);
});

test('#595: one generation goes in short steps too', async () => {
    fill();
    const { total, steps } = await watched(1, '=', 5);
    assert.equal(total, 3500);
    assert.deepEqual(held(), ['1:3=7000', '1:4=3000', '2:3=50']);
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

test('#665: where removing a programme is slow, the steps get shorter and each is followed by a pause', async () => {
    fill();
    const real = d.prepare, steps = [];
    let paused = true, timer;
    d.prepare = function (sql) {
        const stmt = real.call(this, sql);
        if (!/DELETE FROM epg_programs/.test(sql)) return stmt;
        return { run: (...a) => {
            if (steps.length) assert.ok(paused, `no pause after step ${steps.length}`);
            const r = stmt.run(...a), from = performance.now();
            while (performance.now() - from < r.changes * 0.06) { /* a slow disk: 3,000 programmes take 180 ms */ }
            paused = false;
            clearTimeout(timer);
            if (r.changes) { steps.push(r.changes); timer = setTimeout(() => { paused = true; }, 1); } else paused = true;
            return r;
        } };
    };
    try { assert.equal(await purgeEpgRows(1, '<>', 4), 10500); } finally { delete d.prepare; clearTimeout(timer); }
    assert.ok(Math.max(...steps.slice(1)) <= 800, `steps of ${steps}`);
});

test('#595: the index on the end time alone is gone, also from a database an older build made', () => {
    const indexes = () => d.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'epg_programs' ORDER BY name`).pluck().all();
    const kept = ['idx_epg_channel_time', 'idx_epg_source_gen'];
    assert.deepEqual(indexes(), kept);
    d.exec('CREATE INDEX idx_epg_cleanup ON epg_programs(end_time)');
    sqlite.initSchema();
    assert.deepEqual(indexes(), kept);
});

test('#595: with another connection writing, the server starts all the same, and removes that index at the next start', () => {
    const has = () => d.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'idx_epg_cleanup'`).get() !== undefined;
    d.exec('CREATE INDEX idx_epg_cleanup ON epg_programs(end_time)');
    const other = new (require('better-sqlite3'))(d.name), warn = console.warn, said = [];
    d.pragma('busy_timeout = 50');
    console.warn = (...a) => said.push(a.join(' '));
    try {
        other.exec('BEGIN IMMEDIATE');
        sqlite.initSchema();
        assert.ok(has());
        assert.ok(said.some(s => /index no longer used was not removed/.test(s)), said.join());
        other.exec('ROLLBACK');
        sqlite.initSchema();
        assert.ok(!has());
    } finally { console.warn = warn; other.close(); d.pragma('busy_timeout = 5000'); }
});
