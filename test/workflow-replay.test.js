// The comparison rules of scripts/workflow-replay.js: what may differ between two servers doing the same jobs, and that
// nothing else passes. The jobs themselves run by hand (docs/TESTING.md).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { diff, mask, Pairs, options, JOBS, playlist, playlistShape, older, contents, Run } = require('../scripts/workflow-replay');

const places = (a, b, pairs = new Pairs()) => diff(a, b, '', pairs).map(([where]) => where);
const UUID = n => `${String(n).repeat(8)}-aaaa-4aaa-8aaa-${String(n).repeat(12)}`;

test('any changed, missing or added value is a difference, named by its place', () => {
    const a = { db: { t: [{ name: 'One', n: 1, on: null }] }, status: 200 };
    assert.deepEqual(places(a, structuredClone(a)), []);
    assert.deepEqual(places(a, { db: { t: [{ name: 'Two', n: 2, on: 0 }] }, status: 404 }), ['.db.t[0].name', '.db.t[0].n', '.db.t[0].on', '.status']);
    assert.deepEqual(places({ x: 1 }, { y: 1 }), ['.x', '.y']);
    assert.deepEqual(places([1, 2], [2, 1]), ['[0]', '[1]'], 'order counts');
    assert.deepEqual(places([1], [1, 2]), [''], 'and how many');
    assert.deepEqual(places({ n: 1 }, { n: '1' }), ['.n'], 'and the type');
});

test('a time the server took from its clock may be a moment off, by its exact place only', () => {
    const t = Date.UTC(2026, 11, 22), row = (table, f, v) => ({ db: { [table]: [{ [f]: v }] } });
    const off = (table, f, a, b) => places(row(table, f, a), row(table, f, b)).length;
    assert.equal(off('recordings', 'started_at', t, t + 2000), 0);
    assert.equal(off('recordings', 'started_at', t, t + 4000), 1);
    assert.equal(off('recordings', 'started_at', t, null), 1);
    assert.equal(off('recordings', 'started_at', t, Math.round(t / 1000)), 1, 'seconds are not milliseconds');
    assert.equal(off('app_users', 'data', { createdAt: '2026-12-21T23:24:00.167Z' }, { createdAt: '2026-12-21T23:24:00Z' }), 1, 'nor is another way of writing it');
    // Planted faults the first version let through (Codex round 1)
    assert.equal(off('scheduled_recordings', 'program_end', t, t + 5000), 1, 'a booking that ends 5 s late');
    assert.equal(off('scheduled_recordings', 'program_end', t, t + 1), 1, 'or 1 ms');
    assert.equal(off('recordings', 'duration_sec', 60, 40), 1, 'a recording a third shorter');
    assert.deepEqual(places({ body: { text: `at ${t}` } }, { body: { text: `at ${t + 1}` } }), ['.body.text'], 'a time in a text is not a random id');
});

test('random ids must match one to one everywhere they appear', () => {
    const pairs = new Pairs();
    assert.deepEqual(places({ body: { sessionId: 'x1' } }, { body: { sessionId: 'y1' } }, pairs), []);
    assert.deepEqual(places({ body: { sessionId: 'x1' } }, { body: { sessionId: 'y2' } }, pairs), ['.body.sessionId'], 'x1 is y1');
    assert.deepEqual(places({ body: { sessionId: 'x2' } }, { body: { sessionId: 'y1' } }, pairs), ['.body.sessionId']);
    assert.deepEqual(places({ url: `/live/${UUID(1)}/a.ts` }, { url: `/live/${UUID(2)}/a.ts` }, pairs), []);
    assert.deepEqual(places({ url: `/live/${UUID(1)}/a.ts` }, { url: `/live/${UUID(3)}/a.ts` }, pairs), ['.url']);
    assert.deepEqual(places({ url: `/live/${UUID(1)}/a.ts` }, { url: `/live/${UUID(2)}/b.ts` }, pairs), ['.url'], 'the rest of the text counts');
    assert.equal(mask(`a ${UUID(1)} b`)[0], 'a <id> b');
    // the same id on both sides is a pair as well: it cannot be another one's partner later
    const same = new Pairs();
    assert.deepEqual(places({ body: { sessionId: 'z' } }, { body: { sessionId: 'z' } }, same), []);
    assert.deepEqual(places({ body: { sessionId: 'q' } }, { body: { sessionId: 'z' } }, same), ['.body.sessionId']);
});

test('the options, and a job list that names real jobs', () => {
    assert.deepEqual(options(['--ref', 'main', '--only', 'play,signin']).only, ['signin', 'play'], 'in their own order');
    assert.ok(options(['--ref', 'main', '--ignore', '^db\\.x']).ignore[0].test('db.x'));
    assert.deepEqual(options(['--ref', 'main']).only, Object.keys(JOBS));
    assert.throws(() => options([]), /--ref/);
    assert.throws(() => options(['--ref', 'main', '--only', 'signin,plya']), /Unknown job plya/);
    assert.throws(() => options(['--ref', 'main', '--only', 'constructor']), /Unknown job constructor/);
    assert.throws(() => options(['--ref', 'main', '--nope']), /Unknown option/);
});

/** Two sides that answer from a script, for the running rules (no server). */
function run(answers, { ignore = [], states = [{}] } = {}) {
    let reading = 0;
    const sides = ['ref', 'cand'].map((name, i) => ({ name, plain: t => t, async request() { return { headers: {}, body: null, ...answers[i] }; },
        async media() { return answers[i]; }, async state() { const s = states[Math.min(Math.floor(reading++ / 2), states.length - 1)]; return i ? s.cand ?? s : s.ref ?? s; } }));
    const r = new Run(sides, { ignore });
    return r;
}
const quietly = async fn => { const log = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = log; } };

test('--ignore hides a difference and counts it, never a status or a job that failed', async () => {
    const hide = { ignore: [/./] };
    const body = run([{ status: 200, body: { a: 1 } }, { status: 200, body: { a: 2 } }], hide);
    await quietly(() => body.call('x', 'GET', '/'));
    assert.deepEqual([body.steps[0].diffs, [...body.ignored]], [[], [['body.a', 1]]]);
    const status = run([{ status: 200 }, { status: 500 }], hide);
    await quietly(() => status.call('x', 'GET', '/'));
    assert.deepEqual(status.steps[0].diffs, [['status', 200, 500]]);
    const both = run([{ status: 500 }, { status: 500 }], hide);
    await quietly(() => both.call('x', 'GET', '/'));
    assert.equal(both.steps[0].diffs.length, 1, 'both refuse what the job needs');
});

test('a write that lands just after the answer is seen', async () => {
    const late = run([{ status: 200 }, { status: 200 }], { states: [{ ref: { n: 1 }, cand: { n: 1 } }, { ref: { n: 1 }, cand: { n: 2 } }] });
    const { settled } = late;
    late.settled = () => settled.call(late, { gap: 1, patience: 20 });
    await quietly(() => late.call('x', 'GET', '/'));
    assert.deepEqual(late.steps[0].diffs, [['n', 1, 2]]);
});

test('a video that fails is a difference, on one side or on both', async () => {
    const good = { status: 206, headers: {}, rightBytes: true };
    for (const [a, b, n] of [[good, good, 0], [good, { status: 500, headers: {} }, 1], [{ status: 500, headers: {} }, { status: 500, headers: {} }, 2],
        [good, { ...good, probe: { unreadable: 'x' } }, 1], [{ ...good, rightBytes: false }, { ...good, rightBytes: false }, 2]]) {
        const r = run([a, b]);
        await quietly(() => r.media('x', () => '/', { tries: 1 }));
        assert.equal(r.steps[0].diffs.filter(([w]) => / gives no picture$/.test(w)).length, n);
    }
    assert.deepEqual(playlistShape('#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-MEDIA-SEQUENCE:4\n#EXTINF:4.0,\nseg_4.ts\n#EXTINF:3.9,\nseg_5.ts\n'),
        ['#EXT-X-MEDIA-SEQUENCE', '#EXT-X-VERSION:6', '#EXTINF', '#EXTM3U', 'seg_<n>.ts']);
});

test('the older database an upgrade starts from is one migration short, and a copy of it is compared table by table', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-replay-test-'));
    try {
        const file = path.join(dir, 'x.db'), copy = path.join(dir, 'copy.db'), Database = require('better-sqlite3');
        let db = new Database(file);
        db.exec(`CREATE TABLE meta (key PRIMARY KEY, value); INSERT INTO meta VALUES ('schema_build', '1160');
            CREATE TABLE favorites (id, item_id, stable_id TEXT); CREATE INDEX fav ON favorites(stable_id); INSERT INTO favorites VALUES (1, '20', 'x')`);
        db.close();
        older(file);
        db = new Database(file);
        assert.deepEqual(db.prepare('SELECT * FROM favorites').all(), [{ id: 1, item_id: '20' }]);
        assert.equal(db.prepare('SELECT value FROM meta').pluck().get(), '0999');
        db.prepare('VACUUM INTO ?').run(copy);
        assert.deepEqual(contents(copy), contents(file));
        db.exec('UPDATE favorites SET item_id = 21');
        db.close();
        assert.deepEqual(Object.keys(contents(file)).filter(t => contents(file)[t] !== contents(copy)[t]), ['favorites']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a sign-in token is compared by what it says, and JSON kept as text by its own rules', () => {
    const token = (o, sig = 'aaaaaaaaaaaaaaaa') => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ id: 1, role: 'admin', iat: 1000, exp: 1000 + 86400, ...o })).toString('base64url')}.${sig}`;
    const off = (a, b) => places({ body: { token: a } }, { body: { token: b } }).length;
    assert.equal(off(token({}), token({ iat: 1001, exp: 1001 + 86400 }, 'b')), 0);
    assert.equal(off(token({}), token({ exp: 1000 + 3600 })), 1, 'one that ends sooner');
    assert.equal(off(token({}), token({ role: 'viewer' })), 1);
    assert.deepEqual(places({ url: `/x?token=${token({})}` }, { url: `/x?token=${token({ role: 'viewer' })}` }), ['.url'], 'in an address too');
    const pairs = new Pairs(), user = hash => ({ db: { app_users: [{ data: JSON.stringify({ passwordHash: hash }) }] } });
    assert.deepEqual(places(user('h1'), user('h1'), pairs), []);
    assert.deepEqual(places(user('h1'), user('h2'), pairs), ['.db.app_users[0].data.passwordHash'], 'equal once is a pair for good');
});

test('a playlist out of order, with a piece missing or of another length, is a difference', () => {
    const list = (...pieces) => playlist(`#EXTM3U\n${pieces.map(([n, s]) => `#EXTINF:${s},\nseg_${n}.ts\n`).join('')}`);
    const off = (a, b) => places({ media: { playlist: a } }, { media: { playlist: b } }).length;
    const good = list([4, '4.0'], [5, '4.0'], [6, '3.9']);
    assert.equal(off(good, list([5, '4.0'], [6, '3.9'])), 0, 'a window a moment later');
    assert.equal(off(good, list([5, '4.0'], [4, '4.0'], [6, '3.9'])), 1);
    assert.equal(off(good, list([4, '4.0'], [6, '3.9'])), 1);
    assert.equal(off(list([4, '4.0'], [5, '4.0']), list([4, '400.0'])), 2);
    assert.equal(off(playlist('#EXTM3U\n#EXTINF:4,\na_1.ts\n#EXT-X-ENDLIST'), playlist('#EXTM3U\n#EXTINF:4,\na_1.ts\n#EXTINF:4,\na_2.ts\n#EXT-X-ENDLIST')), 2);
    const done = (...secs) => playlist(`#EXTM3U\n${secs.map((s, i) => `#EXTINF:${s},\na_${i}.ts\n`).join('')}#EXT-X-ENDLIST`);
    assert.equal(off(done(1, 4, 4), done(4, 1, 4)), 2, 'a length on another piece');
    const live = (sequence, first) => playlist(`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:${sequence}\n#EXTINF:4,\na_${first}.ts\n#EXTINF:4,\na_${first + 1}.ts\n`);
    assert.equal(off(live(4, 4), live(5, 5)), 0);
    assert.equal(off(live(4, 4), live(999, 4)), 1, 'a sequence number that is not its first piece\'s');
});

test('nothing a replayed server starts reaches another host', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-replay-net-'));
    try {
        const log = path.join(dir, 'net.log');
        const code = `const net = require('net'), http = require('http');
            const tcp = (...a) => new Promise(r => { const s = net.connect(...a); s.on('error', e => r(e.message)); s.on('connect', () => { s.destroy(); r('open'); }); });
            (async () => {
                const own = http.createServer((q, s) => s.end('own')).listen(0, '127.0.0.1'); await new Promise(r => own.once('listening', r));
                const { port } = own.address();
                const get = u => new Promise(r => require(u.split(':')[0]).get(u, () => r('open')).on('error', e => r(e.message)));
                const w = new (require('worker_threads').Worker)("fetch('http://203.0.113.4/w').then(r => require('worker_threads').parentPort.postMessage(r.status))", { eval: true });
                console.log(JSON.stringify([await tcp(9, '203.0.113.1'), await tcp({ port: 9, host: '203.0.113.2' }), await get('https://203.0.113.3/x'), (await fetch('https://example.com/a')).status,
                    await new Promise(r => w.on('message', r)), await (await fetch('http://127.0.0.1:' + port)).text(), await tcp(port, '127.0.0.1'),
                    (await (await fetch('https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard')).json()).events.length > 0]));
                own.close();
            })();`;
        const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 20000, env: { ...process.env,
            NODE_OPTIONS: `--require ${path.join(__dirname, '../scripts/workflow-replay-net.js')}`, REPLAY_NET_LOG: log, REPLAY_FIXTURES: path.join(__dirname, 'fixtures') } });
        const got = JSON.parse(r.stdout || 'null') || assert.fail(r.stderr);
        for (const i of [0, 1, 2]) assert.match(got[i], /no outside connections/);
        assert.deepEqual(got.slice(3), [404, 404, 'own', 'open', true]);
        assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter(l => /^refused/.test(l)).length, 5);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
