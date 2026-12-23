const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0285: settings left behind by removed features (12 on the live server, 27 Oct) are never saved
// again. (The start-up delete of stored ones went with D-57: every database still opened has had it.)
// A copy of the server with its own data/ folder.
const sandbox = serverSandbox('retired');
fs.mkdirSync(path.join(sandbox, 'data'), { recursive: true });
const sqlite = require(path.join(sandbox, 'server', 'db', 'sqlite.mts'));
const db = require(path.join(sandbox, 'server', 'db.mts'));
const quiet = async (fn) => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

after(() => {
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

const storedKeys = () => sqlite.getDb().prepare('SELECT key FROM app_settings').all().map(r => r.key);

test('a save that still carries a retired setting does not bring it back', async () => {
    await quiet(() => db.settings.update({ forceProxy: true, requireStreamAuth: true, epgRefreshInterval: '12' }));
    assert.equal(storedKeys().includes('forceProxy'), false);
    assert.equal(storedKeys().includes('requireStreamAuth'), false);
    assert.equal((await db.settings.get()).epgRefreshInterval, '12');
});

// #322: a value an older server stored before its key was retired (no start-up delete runs any more, D-57) is not in
// what settings.get() hands out, so no code and no client can read it back.
test('a retired setting still stored from before is never handed out', async () => {
    const put = sqlite.getDb().prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)');
    for (const k of db.RETIRED_SETTINGS) put.run(k, JSON.stringify('stored-before'));
    await quiet(() => db.settings.update({ epgRefreshInterval: '6' })); // a write: the next get() reads the store again
    const s = await db.settings.get();
    for (const k of db.RETIRED_SETTINGS) assert.equal(k in s, false, k);
    assert.equal(s.epgRefreshInterval, '6');
});

test('no retired setting is one the server still has a default for', () => {
    const defaults = db.getDefaultSettings();
    for (const k of db.RETIRED_SETTINGS) assert.equal(k in defaults, false, k);
});

// D-92 (Mark, 22 Dec 2026): settings with one right value. A value an older server stored, a restored backup or a page left open
// since before sends no longer counts: GPU decoding, renewal and the rest are at the fixed values for everyone.
test('a fixed setting is at its value whatever is stored or saved', async () => {
    const FIXED = require(path.join(sandbox, 'server', 'fixedSettings.mts')).default;
    assert.deepEqual({ ...FIXED }, { segmentedRecordings: true, sharedIngestEnabled: true, ingestReconnectRenewal: true, warmNextChannel: false,
        hwEncoder: 'auto', vaapiHwDecode: true, vaapiCpuScale: true, recordingPromptTimeoutMin: 3 }, 'the values of the live server on 22 Dec');
    const other = Object.fromEntries(Object.entries(FIXED).map(([k, v]) => [k, typeof v === 'boolean' ? !v : typeof v === 'number' ? 45 : 'best']));
    const put = sqlite.getDb().prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(other)) put.run(k, JSON.stringify(v));
    const answer = await quiet(() => db.settings.update({ ...other, epgRefreshInterval: '4' }));
    const s = await db.settings.get();
    for (const [k, v] of Object.entries(FIXED)) {
        assert.equal(s[k], v, k);
        assert.equal(k in answer, false, `${k} is not answered as saved`);
        assert.equal(db.getDefaultSettings()[k], v, k);
    }
    assert.equal(s.epgRefreshInterval, '4', 'the rest of the save counts');
    sqlite.getDb().prepare("DELETE FROM app_settings WHERE key IN ('hwEncoder')").run();
    await quiet(() => db.settings.update({ hwEncoder: 'software' }));
    assert.equal(storedKeys().includes('hwEncoder'), false, 'and it is not stored again');
});

// Auto can't fall back to software when the encoder it found fails, so the one chosen on an older server is kept.
test('an encoder an older server stored still counts, also after a restore, but none can be chosen now', async () => {
    const put = sqlite.getDb().prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)');
    const save = (s) => quiet(() => db.settings.update(s));
    for (const encoder of ['software', 'nvenc', 'amf', 'qsv', 'vaapi']) {
        put.run('hwEncoder', JSON.stringify(encoder));
        await save({ epgRefreshInterval: '6' });
        assert.equal((await db.settings.get()).hwEncoder, encoder);
    }
    await save({ hwEncoder: 'software' }); // an old open page
    assert.equal((await db.settings.get()).hwEncoder, 'vaapi', 'the stored one stays');
    await save({ hwEncoder: 'auto' });
    assert.equal((await db.settings.get()).hwEncoder, 'auto', 'the way back');
    assert.equal(storedKeys().includes('hwEncoder'), false);
    for (const none of ['auto', 'best', null, { a: 1 }]) {
        put.run('hwEncoder', JSON.stringify(none));
        await save({ epgRefreshInterval: '6' });
        assert.equal((await db.settings.get()).hwEncoder, 'auto', String(none));
    }
    sqlite.getDb().prepare("DELETE FROM app_settings WHERE key = 'hwEncoder'").run();
    await save({ hwEncoder: 'software' });
    assert.equal((await db.settings.get()).hwEncoder, 'auto');
});

test('only tests can give a fixed setting another value', () => {
    const files = fs.readdirSync(path.join(sandbox, 'server'), { recursive: true }).filter(f => f.endsWith('.mts'));
    const users = files.filter(f => fs.readFileSync(path.join(sandbox, 'server', f), 'utf8').includes('_fixedForTests'));
    assert.deepEqual(users, ['db.mts']);
});
