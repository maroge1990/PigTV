const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// 0133 (roadmap S4.1, contract C-G): every start attempt is kept per channel
// identity for 30 days; library/guide and library/channels rows carry `health`
// ("ok" | "flaky" | null over the last 7 days); /api/info advertises
// `channelHealth`; the Status page lists the least reliable channels. The old
// code kept nothing: no table, no `health` field, no flag, no status list.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-channel-health-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const { loadUi } = require('./helpers/webUi');
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');
const strategy = load('services/playbackStrategy.mts');
const recordingEngine = load('services/recordingEngine.mts');
replaceExport(recordingEngine, 'listActive', () => []);
load('services/streamCoordinator.mts').setRecordingsSource(() => []); // C-2: what the coordinator counts as recording

const DAY = 24 * 60 * 60 * 1000;
let server, base, adminToken, admin, source, health;

async function call(method, route, body) {
    const response = await fetch(`${base}${route}`, {
        method,
        headers: { Authorization: `Bearer ${adminToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    let json = null;
    try { json = await response.json(); } catch { /* no body */ }
    return { status: response.status, body: json };
}
const get = async route => (await call('GET', route)).body;

const channels = [
    // item_id, name, stable_id
    ['pos_1', 'Alpha', 's1001'],
    ['pos_2', 'Bravo', 's1002'],
    ['pos_3', 'Charlie', 's1003'],
    ['pos_4', 'Delta', null]
];

function insertAttempt(key, { ago = 0, ok = true, name = null, fps = null, stalls = null, watched = null } = {}) {
    sqlite.getDb().prepare(`INSERT INTO channel_health (source_id, channel_key, name, at, ok, first_picture_sec, reason, stalls, watched_sec)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(source.id, key, name, Date.now() - ago, ok ? 1 : 0, fps, ok ? null : 'refused', stalls, watched);
}
const attempts = () => sqlite.getDb().prepare('SELECT * FROM channel_health ORDER BY id').all();
const clear = () => { sqlite.getDb().prepare('DELETE FROM channel_health').run(); health.reset(); };

before(async () => {
    admin = await db.users.create({ username: 'owner', role: 'admin' });
    adminToken = auth.generateToken(admin);
    source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://provider.invalid/list.m3u' });
    const d = sqlite.getDb();
    const insert = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
                              VALUES (?, ?, ?, 'live', ?, 'News', 0, ?, ?, ?)`);
    channels.forEach(([item, name, stable], i) =>
        insert.run(`${source.id}:${item}`, source.id, item, name, i + 1, stable, `http://provider.invalid/live/u/p/${1001 + i}.ts`));
    health = load('services/channelHealth.mts');
    load('db/recordingsDb.mts').initSchema(); // the status route reads the recording tables

    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth')); // configures the jwt strategy
    app.use('/api/info', load('routes/info'));
    app.use('/api/library', load('routes/library.mts').default);
    app.use('/api/playback', load('routes/playback.mts').default);
    app.use('/api/status', load('routes/status'));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

test('/api/info advertises channelHealth', async () => {
    assert.equal((await get('/api/info')).features.channelHealth, true);
});

test('the thresholds: flaky at 2 failed starts, or more than 30% failed with at least 3 attempts', () => {
    const cases = [
        // attempts, failures, expected
        [0, 0, null],
        [1, 0, 'ok'],
        [1, 1, 'ok'],      // one failure, too few attempts for the rate rule
        [2, 1, 'ok'],      // 50%, but fewer than 3 attempts
        [3, 1, 'flaky'],   // 33% of 3
        [4, 1, 'ok'],      // 25%
        [10, 3, 'flaky'],  // count rule
        [2, 2, 'flaky'],
        [100, 2, 'flaky']  // 2% but two failed starts
    ];
    for (const [a, f, want] of cases) assert.equal(health.classify(a, f), want, `${a} attempts, ${f} failures`);
});

test('guide and channels rows carry health: flaky, ok, or null with no data; only the last 7 days count', async () => {
    clear();
    insertAttempt('s1001', { ok: false });
    insertAttempt('s1001', { ok: false, ago: DAY });          // Alpha: 2 failures -> flaky
    insertAttempt('s1002', { ok: true, watched: 60 });
    insertAttempt('s1002', { ok: false, ago: 8 * DAY });      // Bravo: the failure is too old -> ok
    insertAttempt('s1002', { ok: false, ago: 9 * DAY });
    insertAttempt('pos_4', { ok: true, watched: 60 });        // Delta: no stable id, keyed by item_id
    insertAttempt('pos_4', { ok: true, watched: 60 });
    insertAttempt('pos_4', { ok: false });                    // 1 of 3 = 33% -> flaky
    // Charlie: nothing -> null

    const guide = await get('/api/library/guide?limit=50');
    const byName = rows => Object.fromEntries(rows.map(r => [r.name, r.health]));
    assert.deepEqual(byName(guide.channels), { Alpha: 'flaky', Bravo: 'ok', Charlie: null, Delta: 'flaky' });
    const list = await get('/api/library/channels?limit=50');
    assert.deepEqual(byName(list.channels), { Alpha: 'flaky', Bravo: 'ok', Charlie: null, Delta: 'flaky' });
    for (const row of [...guide.channels, ...list.channels]) assert.ok('health' in row, 'the field is always present');
});

test('pruning removes attempts older than 30 days and keeps the rest', () => {
    clear();
    insertAttempt('s1001', { ago: 31 * DAY });
    insertAttempt('s1001', { ago: 29 * DAY });
    insertAttempt('s1001', { ago: 0 });
    assert.equal(health.prune(), 1);
    assert.equal(attempts().length, 2);
    assert.ok(attempts().every(r => r.at > Date.now() - 30 * DAY));
});

test('the resolve route records a failed start with its reason category, and a started one as ok', async () => {
    clear();
    const real = strategy.resolve;
    try {
        replaceExport(strategy, 'resolve', async () => { throw Object.assign(new Error('The provider refused this channel (HTTP 403). It may be offline.'), { status: 502 }); });
        const failed = await call('POST', '/api/playback/resolve', { sourceId: source.id, channelId: 'pos_3', capabilities: {} });
        assert.equal(failed.status, 502);

        replaceExport(strategy, 'resolve', async () => ({ strategy: 'transcode', reason: 'test', sessionId: 'abc', url: '/api/transcode/abc/stream.m3u8' }));
        const ok = await call('POST', '/api/playback/resolve', { sourceId: source.id, channelId: `m3u_${source.id}_pos_3`, capabilities: {} });
        assert.equal(ok.status, 200);
    } finally { replaceExport(strategy, 'resolve', real); }

    const rows = attempts();
    assert.deepEqual(rows.map(r => [r.channel_key, r.ok, r.reason, r.name]), [
        ['s1003', 0, 'refused', 'Charlie'],
        ['s1003', 1, null, 'Charlie']
    ], 'keyed by identity, whichever id form the client sent');

    // A channel that is not in the playlist is not an attempt on any channel.
    await call('POST', '/api/playback/resolve', { sourceId: source.id, channelId: 'pos_404', capabilities: {} });
    assert.equal(attempts().length, 2);
});

test('client events: play-start sets the first-picture time; an error before it is a failed start, after it is not', async () => {
    clear();
    const real = strategy.resolve;
    replaceExport(strategy, 'resolve', async () => ({ strategy: 'transcode', reason: 'test', sessionId: 'abc', url: '/api/transcode/abc/stream.m3u8' }));
    try {
        // 1: starts, then the picture arrives after 4.2 s; a later media error is a stall, not a failed start.
        await call('POST', '/api/playback/resolve', { sourceId: source.id, channelId: 'pos_1', capabilities: {} });
        assert.equal((await call('POST', '/api/playback/client-event', { event: 'play-start', strategy: 'transcode', totalMs: 4200 })).status, 204);
        await call('POST', '/api/playback/client-event', { event: 'media-error', strategy: 'transcode', code: 3, codeName: 'DECODE' });
        // 2: resolves, then the player gives up before any picture.
        await call('POST', '/api/playback/resolve', { sourceId: source.id, channelId: 'pos_2', capabilities: {} });
        await call('POST', '/api/playback/client-event', { event: 'start-timeout', strategy: 'transcode', waitedSec: 20 });
    } finally { replaceExport(strategy, 'resolve', real); }

    assert.deepEqual(attempts().map(r => [r.channel_key, r.ok, r.first_picture_sec, r.reason]), [
        ['s1001', 1, 4.2, null],
        ['s1002', 0, null, 'player']
    ]);
});

test('library_rev moves when a channel\'s health changes, not on every play', async () => {
    clear();
    const rev = () => sqlite.getDb().prepare(`SELECT value FROM meta WHERE key = 'library_rev'`).get()?.value || '0';
    const r0 = rev();
    health.recordResolve({ sourceId: source.id, channelId: 'pos_1', ok: true, owner: 'device:rev' });
    assert.equal(rev(), r0, '#348: a start not yet watched for 20 s is no health yet');
    health.clientEnded('device:rev', 60, 0);                                                 // null -> ok
    const r1 = rev();
    assert.notEqual(r1, r0);
    health.recordResolve({ sourceId: source.id, channelId: 'pos_1', ok: true, owner: 'device:rev' });
    health.clientEnded('device:rev', 60, 0);                                                 // ok -> ok
    assert.equal(rev(), r1);
    health.recordResolve({ sourceId: source.id, channelId: 'pos_1', ok: false, reason: 'x' });
    health.recordResolve({ sourceId: source.id, channelId: 'pos_1', ok: false, reason: 'x' }); // -> flaky
    assert.notEqual(rev(), r1);
});

test('the status document lists the least reliable channels with attempts, failures and median first picture', async () => {
    clear();
    insertAttempt('s1001', { ok: true, fps: 4 , name: 'Alpha' });
    insertAttempt('s1001', { ok: true, fps: 6, name: 'Alpha' });
    insertAttempt('s1001', { ok: true, fps: 9, name: 'Alpha' });
    insertAttempt('s1001', { ok: false, name: 'Alpha' });
    insertAttempt('s1002', { ok: false, name: 'Bravo' });
    insertAttempt('s1002', { ok: false, name: 'Bravo' });
    insertAttempt('s1003', { ok: true, fps: 3, name: 'Charlie' }); // never failed: not listed

    load('routes/status')._resetMemo(); // I-6: the Status page memoises leastReliable for 60 s
    const { status, body } = await call('GET', '/api/status');
    assert.equal(status, 200);
    assert.deepEqual(body.leastReliable, [
        { name: 'Bravo', attempts: 2, failures: 2, stalls: 0, watchedMin: 0, stallsPerHour: null, medianFirstPictureSec: null, health: 'flaky', blank: false, placeholder: false, score: 2 },
        { name: 'Alpha', attempts: 4, failures: 1, stalls: 0, watchedMin: 0, stallsPerHour: null, medianFirstPictureSec: 6, health: 'ok', blank: false, placeholder: false, score: 1 }
    ]);
});

test('the web Status page shows the least reliable channels', () => {
    const js = fs.readFileSync(path.join(__dirname, '../public/js/pages/StatusPage.js'), 'utf8');
    const vm = require('node:vm');
    const context = vm.createContext({ console, document: { getElementById: () => null } });
    context.window = context;
    loadUi(context);
    vm.runInContext(js, context);
    const page = new context.StatusPage({});
    const html = page.render({ leastReliable: [{ name: 'Seven <Flix>', attempts: 5, failures: 3, stalls: 4, watchedMin: 62, stallsPerHour: 3.9, medianFirstPictureSec: 8.25, health: 'flaky' }] });
    assert.ok(html.includes('4 (3.9/h)'), 'stalls and stalls per hour');
    assert.ok(html.includes('62 min'), 'minutes watched');
    assert.ok(html.includes('Least reliable channels'));
    assert.ok(html.includes('Seven &lt;Flix&gt;'), 'escaped');
    assert.ok(html.includes('8.3s') || html.includes('8.2s'));
    assert.ok(html.includes('Flaky'));
    assert.ok(page.render({}).includes('no failed starts or stalls in the last 7 days'));
});

// 0142: Mark saw a channel with stalls on the Status page that was not in the list: play-end's
// stalls were never tied to a channel. Now a play-end fills its attempt's watched time and stalls.
test('play-end stores watched time and stalls on the owner\'s last attempt, once', async () => {
    clear();
    const real = strategy.resolve;
    replaceExport(strategy, 'resolve', async () => ({ strategy: 'transcode', reason: 'test', sessionId: 'abc', url: '/api/transcode/abc/stream.m3u8' }));
    try {
        await call('POST', '/api/playback/resolve', { sourceId: source.id, channelId: 'pos_3', capabilities: {} });
        await call('POST', '/api/playback/client-event', { event: 'play-start', strategy: 'transcode', totalMs: 5000 });
        assert.equal((await call('POST', '/api/playback/client-event', { event: 'play-end', strategy: 'transcode', watchedSec: 1800, stalls: 4 })).status, 204);
        // A second play-end with no new resolve is not counted again.
        await call('POST', '/api/playback/client-event', { event: 'play-end', strategy: 'transcode', watchedSec: 60, stalls: 9 });
    } finally { replaceExport(strategy, 'resolve', real); }
    assert.deepEqual(attempts().map(r => [r.channel_key, r.ok, r.watched_sec, r.stalls]), [['s1003', 1, 1800, 4]]);

    load('routes/status')._resetMemo(); // I-6: the Status page memoises leastReliable for 60 s
    const { body } = await call('GET', '/api/status');
    assert.deepEqual(body.leastReliable.map(c => [c.name, c.failures, c.stalls, c.watchedMin, c.stallsPerHour, c.health]),
        [['Charlie', 0, 4, 30, 8, 'flaky']], 'a channel that only stalls is listed');
});

test('stalls make a channel flaky at 3 per hour, only over at least 20 minutes watched', () => {
    const cases = [
        // attempts, failures, stalls, watchedSec, expected
        [1, 0, 1, 10, 'ok'],          // one stall in a 10 s play: too little watching
        [1, 0, 2, 19 * 60, 'ok'],     // 6.3/h, but under 20 minutes
        [1, 0, 1, 20 * 60, 'flaky'],  // 1 stall in 20 minutes is 3/h
        [2, 0, 3, 3600, 'flaky'],     // exactly 3/h over an hour
        [2, 0, 2, 3600, 'ok'],        // 2/h
        [3, 0, 0, 0, 'ok']
    ];
    for (const [a, f, st, w, want] of cases) {
        assert.equal(health.classify(a, f, st, w), want, `${a} attempts, ${f} failures, ${st} stalls in ${w}s`);
    }
});

test('the list ranks by failed starts + stalls per hour, with short plays floored at 30 minutes', async () => {
    clear();
    insertAttempt('s1001', { name: 'Alpha', stalls: 1, watched: 10 });          // 1 stall in 10 s: 2/h, not 360/h
    insertAttempt('s1002', { name: 'Bravo', stalls: 6, watched: 3600 });        // 6/h
    insertAttempt('s1003', { name: 'Charlie', ok: false });                     // 1 failed start
    insertAttempt('s1003', { name: 'Charlie', ok: false });                     // 2 failed starts
    insertAttempt('pos_4', { name: 'Delta', ok: false, stalls: 0, watched: 0 }); // 1
    const list = health.leastReliable();
    assert.deepEqual(list.map(c => [c.name, c.score]), [['Bravo', 6], ['Charlie', 2], ['Alpha', 2], ['Delta', 1]], 'a tie goes to failed starts');
    assert.equal(list.find(c => c.name === 'Alpha').stallsPerHour, 360, 'the real rate is still shown');
});

test('a play-end that makes a channel flaky moves library_rev', async () => {
    clear();
    const rev = () => sqlite.getDb().prepare(`SELECT value FROM meta WHERE key = 'library_rev'`).get()?.value || '0';
    health.recordResolve({ sourceId: source.id, channelId: 'pos_2', ok: true, owner: 'device:tv' });
    const r1 = rev();
    assert.equal(health.clientEnded('device:tv', 3600, 5), true);
    assert.notEqual(rev(), r1);
});

// #348: an ok start whose play ended before the 20 s blank check (or never reported an end) is too short to judge: it is
// neither ok nor a failure. The old code counted every ok start, so a 3 s play of a placeholder read "ok".
test('#348: an ok play under 20 s, or with no play-end, is no health; 30 s is ok; a failure counts however short', async () => {
    clear();
    insertAttempt('s1001', { ok: true, watched: 3 });         // Alpha: a 3 s play -> null
    insertAttempt('s1002', { ok: true, watched: 30 });        // Bravo: 30 s -> ok
    insertAttempt('s1003', { ok: true });                     // Charlie: no play-end -> null
    insertAttempt('pos_4', { ok: false, watched: 1 });        // Delta: a failure, however short ...
    insertAttempt('pos_4', { ok: false });                    // ... counts: 2 -> flaky
    const byName = rows => Object.fromEntries(rows.map(r => [r.name, r.health]));
    assert.deepEqual(byName((await get('/api/library/channels?limit=50')).channels), { Alpha: null, Bravo: 'ok', Charlie: null, Delta: 'flaky' });
});

// #348: a blank picture moves library_rev even when the C-G value stays the same, so the sport list (built per library_rev)
// sinks the channel at once; C-G's rows still read ok/flaky/null. The old code moved it only when C-G's value changed.
test('#348: a blank picture moves library_rev though C-G health stays ok', async () => {
    clear();
    const rev = () => sqlite.getDb().prepare(`SELECT value FROM meta WHERE key = 'library_rev'`).get()?.value || '0';
    health.recordResolve({ sourceId: source.id, channelId: 'pos_1', ok: true, owner: 'device:b' });
    health.clientEnded('device:b', 60, 0);
    health.recordResolve({ sourceId: source.id, channelId: 'pos_1', ok: true, owner: 'device:b' });
    const r0 = rev();
    assert.equal(health.sessionBlank('device:b'), true);
    assert.notEqual(rev(), r0);
    const alpha = (await get('/api/library/channels?limit=50')).channels.find(c => c.name === 'Alpha');
    assert.equal(alpha.health, 'ok', 'one judged ok, one failure: C-G says ok, never blank');
});
