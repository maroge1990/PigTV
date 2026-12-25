const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');
const perf = require('./helpers/perf'); // a speed budget: see helpers/perf.js

// #635: a provider's channel list is saved by writing only what changed, a slice at a time. It was deleted and written again whole.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('channel-rows');
const load = p => require(path.join(sandbox, 'server', p));
const { getDb } = load('db/sqlite.mts'), backup = load('services/backupChannels.mts'), raw = load('services/rawChannels.mts'), feedCheck = load('services/feedCheck.mts');
after(() => { try { getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const channel = (i, more = {}) => ({ streamId: String(i), name: `Channel ${i}`, categoryId: 'G', categoryName: 'G', tvgId: `c${i}`, logo: null, urlData: `http://p.invalid/live/u/p/${i}.ts`, ...more });
const rawRow = (i, more = {}) => ({ streamId: String(i), name: `US: ${i}`, epg: null, category: 'Sport', archiveDays: 0, ...more });
const many = (n, make) => Array.from({ length: n }, (_, i) => make(i + 1));
/** How many rows `work` wrote or deleted. */
async function changes(work) {
    const total = () => getDb().prepare('SELECT total_changes() AS n').get().n, before = total();
    await work();
    return total() - before;
}
const stored = (id, table = 'backup_channels') => getDb().prepare(`SELECT * FROM ${table} WHERE source_id = ? ORDER BY CAST(stream_id AS INTEGER)`).all(id);

test('a list ends as the provider sent it, and only what differs is written', async () => {
    const other = [channel(1, { name: 'Another provider' })];
    await backup.replaceAll(2, other, null);
    const list = many(5000, channel);
    await backup.replaceAll(1, list, new Map([['7', 'overlay7']]));
    assert.equal(backup.count(1), 5000);
    assert.equal(stored(1)[6].overlay_tvg_id, 'overlay7');
    getDb().prepare("UPDATE backup_channels SET region = 'AU' WHERE source_id = 1").run(); // the linker's own columns

    assert.equal(await changes(() => backup.replaceAll(1, list, new Map([['7', 'overlay7']]))), 0, 'the same list');
    // one renamed, one gone, one new, one no longer in its playlist, an overlay id gone, one listed twice (the first counts)
    const next = [...list.slice(0, 2999), ...list.slice(3000), channel(9001), channel(9001, { name: 'Twice' })];
    next[4] = channel(5, { name: 'Renamed' });
    next[9] = channel(10, { listed: false });
    assert.equal(await changes(() => backup.replaceAll(1, next, null)), 5);
    const rows = new Map(stored(1).map(r => [r.stream_id, r]));
    assert.equal(rows.size, 5000);
    assert.deepEqual([rows.get('5').name, rows.get('5').region, rows.get('10').listed, rows.get('7').overlay_tvg_id, rows.has('3000'), rows.get('9001').name],
        ['Renamed', 'AU', 0, null, false, 'Channel 9001']);
    assert.equal(stored(2)[0].name, 'Another provider');
});

test('the provider\'s own list too; the same one again notes only when it was read', async () => {
    await raw.replaceAll(1, many(5000, rawRow));
    getDb().prepare('UPDATE provider_raw_channels SET updated_at = 1000').run();
    assert.equal(await changes(() => raw.replaceAll(1, many(5000, rawRow))), 1);
    assert.ok(raw.archiveSummary()[0].checkedAt > 1000);
    assert.equal(await raw.replaceAll(1, [...many(4999, rawRow), rawRow(4999, { archiveDays: 3 })]), 2, 'one gone, one changed: the last of two counts');
    assert.deepEqual([raw.count(1), stored(1, 'provider_raw_channels')[4998].archive_days], [4999, 3]);
});

test('a list hashed in slices: any change shows, wherever it is', async () => {
    const list = many(4500, channel), hash = lists => feedCheck.fingerprintInSlices(lists);
    const seen = new Set([await hash({ rows: list, raw: null }), await hash({ rows: list, raw: [] }), await hash({ rows: [], raw: list }), await hash({ rows: list.slice(1), raw: null }),
        await hash({ rows: [...list.slice(0, -1), channel(4500, { name: 'x' })], raw: null })]);
    assert.equal(seen.size, 5);
    assert.equal(await hash({ rows: many(4500, channel), raw: null }), await hash({ rows: list, raw: null }));
});

test('saving 56,000 channels never holds the server for long', perf, async () => {
    const list = many(56000, channel), rows = many(56000, rawRow);
    for (const [name, work] of [
        ['new', () => backup.replaceAll(3, list, null)], ['the same', () => backup.replaceAll(3, list, null)], ['all renamed', () => backup.replaceAll(3, many(56000, i => channel(i, { name: `New ${i}` })), null)],
        ['raw', () => raw.replaceAll(3, rows)], ['hash', () => feedCheck.fingerprintInSlices({ list, rows })],
    ]) {
        let last = performance.now(), longest = 0, going = true;
        const beat = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; if (going) setImmediate(beat); };
        setImmediate(beat);
        await work();
        beat(); going = false;
        if (process.env.SHOW) console.log(name, Math.round(longest), 'ms');
        assert.ok(longest < 200, `${name}: held for ${Math.round(longest)} ms (budget 200)`);
    }
});
