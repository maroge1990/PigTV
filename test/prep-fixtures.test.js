const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');

// Restructure phase 0: the generator turns private captures into public fixtures, and the checker refuses anything
// unsanitised (api/prep/). The capture here is fake but plants every kind of thing that must not survive.
const gen = path.join(__dirname, '../api/prep/gen-fixtures.js'), check = path.join(__dirname, '../api/prep/check-fixtures.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-prep-'));
const cap = path.join(tmp, 'cap'), out = path.join(tmp, 'out');
fs.mkdirSync(cap);
const body = [{ id: 7731, title: 'Mark Rogers\u2019s Secret Show ', status: 'finished', league: 'AFL', channel_name: 'AU| Collingwood HD',
    start: 1793487300000, image: '/api/logo/0123456789abcdef0123456789abcdef', password: 'hunter2hunter2',
    stream: 'http://provider.example.net:8080/live/user/pass/123.ts?token=abcdef', host: '192.168.1.235', note: 'caf\u00e9 \ud83d\udc37' }];
fs.writeFileSync(path.join(cap, 'recordings.json'), JSON.stringify(body));
fs.writeFileSync(path.join(cap, 'recordings.meta.json'), JSON.stringify({ method: 'GET', path: '/api/recordings', status: 200, capturedAt: '2026-12-21T07:00:00Z' }));
const run = (script, ...a) => spawnSync(process.execPath, [script, ...a], { encoding: 'utf8' });

test('generator keeps shape and drops what is not allowlisted or real', () => {
    const r = run(gen, '--captures', cap, '--out', out);
    assert.equal(r.status, 0, r.stderr);
    const text = fs.readFileSync(path.join(out, 'recordings.json'), 'utf8');
    const j = JSON.parse(text);
    assert.equal(j.length, 1);
    assert.equal(j[0].status, 'finished');
    assert.equal(j[0].id, 1);
    assert.ok(!('password' in j[0]) && !('host' in j[0]) && !('stream' in j[0]));
    for (const s of ['Rogers', 'Secret', 'Collingwood', 'hunter2', 'provider', '192.168']) assert.ok(!text.includes(s), s);
    assert.doesNotMatch(text, /\b7731\b/); // as a whole number: a randomly shifted time may hold these digits
    assert.equal(j[0].image, '/api/logo/00000000000000000000000000000002', 'an /api/ path keeps its leading slash');
    assert.match(j[0].title, /\s$/, 'trailing-space edge case kept');
    // shifted to the fixture timeline, then back a further random 30-366 days (per file)
    const extra = (1793487300000 + Date.parse('2026-11-01T00:00:00Z') - Date.parse('2026-12-21T07:00:00Z')) - j[0].start;
    assert.ok(extra >= 30 * 86400000 && extra < 367 * 86400000, `extra shift ${extra}`);
    assert.match(r.stderr, /dropped keys.*host.*password|dropped keys.*password.*stream/);
});

test('an id-keyed map keeps its entries under remapped ids', () => {
    const c2 = path.join(tmp, 'cap2'), o2 = path.join(tmp, 'out-map');
    fs.mkdirSync(c2);
    fs.writeFileSync(path.join(c2, 'page.json'), JSON.stringify({ teams: { 4242: { name: 'Collingwood Magpies' }, 9191: { name: 'Carlton Blues' } } }));
    fs.writeFileSync(path.join(c2, 'page.meta.json'), JSON.stringify({ method: 'GET', path: '/api/sports/pages/league/AFL', status: 200, capturedAt: '2026-12-21T07:00:00Z' }));
    assert.equal(run(gen, '--captures', c2, '--out', o2).status, 0);
    const text = fs.readFileSync(path.join(o2, 'page.json'), 'utf8'), j = JSON.parse(text);
    assert.equal(Object.keys(j.teams).length, 2);
    for (const s of ['4242', '9191', 'Collingwood', 'Carlton']) assert.ok(!text.includes(s), s);
    assert.equal(run(check, o2, '--captures', c2).status, 0);
});

test('ids are not joinable across files', () => {
    const c3 = path.join(tmp, 'cap3'), o3 = path.join(tmp, 'out-join');
    fs.mkdirSync(c3);
    const meta = (p) => JSON.stringify({ method: 'GET', path: p, status: 200, capturedAt: '2026-12-21T07:00:00Z' });
    fs.writeFileSync(path.join(c3, 'a.json'), JSON.stringify([{ id: 555 }, { id: 777 }]));
    fs.writeFileSync(path.join(c3, 'a.meta.json'), meta('/api/recordings'));
    fs.writeFileSync(path.join(c3, 'b.json'), JSON.stringify([{ id: 777 }]));
    fs.writeFileSync(path.join(c3, 'b.meta.json'), meta('/api/recordings/rules'));
    assert.equal(run(gen, '--captures', c3, '--out', o3).status, 0);
    const a = JSON.parse(fs.readFileSync(path.join(o3, 'a.json'), 'utf8')), b = JSON.parse(fs.readFileSync(path.join(o3, 'b.json'), 'utf8'));
    assert.notEqual(a[1].id, b[0].id, 'the same real id maps independently in each file');
});

test('team-keyed maps are remapped and per-user rec markers are nulled', () => {
    const c4 = path.join(tmp, 'cap4'), o4 = path.join(tmp, 'out-rec');
    fs.mkdirSync(c4);
    fs.writeFileSync(path.join(c4, 'nfl.json'), JSON.stringify({ teams: { PHI: { abbr: 'PHI' }, DAL: { abbr: 'DAL' } }, weeks: [{ games: [{ rec: 'Recorded: Eagles at Cowboys' }] }] }));
    fs.writeFileSync(path.join(c4, 'nfl.meta.json'), JSON.stringify({ method: 'GET', path: '/api/sports/pages/nfl', status: 200, capturedAt: '2026-12-21T07:00:00Z' }));
    assert.equal(run(gen, '--captures', c4, '--out', o4).status, 0);
    const text = fs.readFileSync(path.join(o4, 'nfl.json'), 'utf8'), j = JSON.parse(text);
    assert.equal(Object.keys(j.teams).length, 2);
    assert.ok(Object.values(j.teams).every((t) => 'abbr' in t), 'entry keys stay schema');
    for (const s of ['PHI', 'DAL', 'Eagles', 'Cowboys']) assert.ok(!text.includes(s), s);
    assert.equal(j.weeks[0].games[0].rec, null);
});

test('recordings are isolated from each other', () => {
    const c5 = path.join(tmp, 'cap5'), o5 = path.join(tmp, 'out-iso');
    fs.mkdirSync(c5);
    const team = { name: 'Collingwood Magpies FC', logo: '/api/logo/0123456789abcdef0123456789abcdef' };
    fs.writeFileSync(path.join(c5, 'recordings.json'), JSON.stringify([
        { id: 1, started_at: 1793487300000, teams: [team] }, { id: 2, started_at: 1793487300000 + 3600000, teams: [team] }]));
    fs.writeFileSync(path.join(c5, 'recordings.meta.json'), JSON.stringify({ method: 'GET', path: '/api/recordings', status: 200, capturedAt: '2026-12-21T07:00:00Z' }));
    assert.equal(run(gen, '--captures', c5, '--out', o5).status, 0);
    const j = JSON.parse(fs.readFileSync(path.join(o5, 'recordings.json'), 'utf8'));
    assert.notEqual(j[0].id, j[1].id);
    assert.notEqual(j[0].teams[0].logo, j[1].teams[0].logo, 'one real team, two unrelated logos');
    assert.notEqual(j[0].teams[0].name, j[1].teams[0].name);
    assert.match(j[0].teams[0].name, /^name \d+$/, "no padding to the real name's length");
    assert.notEqual(j[1].started_at - j[0].started_at, 3600000, 'the real gap is gone');
});

test('strict mode fails on an unknown key', () => {
    assert.equal(run(gen, '--captures', cap, '--out', path.join(tmp, 'o2'), '--strict').status, 1);
});

test('checker accepts the generated set and the leak scan finds nothing', () => {
    const r = run(check, out, '--captures', cap);
    assert.equal(r.status, 0, r.stderr);
});

test('checker refuses hand-edited, hand-added and leaking fixtures', () => {
    const f = path.join(out, 'recordings.json');
    const good = fs.readFileSync(f, 'utf8');
    fs.writeFileSync(f, good.replace('"finished"', '"finished", "x": "http://provider.example.net/live/a.ts"'));
    let r = run(check, out);
    assert.equal(r.status, 1); assert.match(r.stderr, /hash mismatch/); assert.match(r.stderr, /URL outside/);
    fs.writeFileSync(f, good);
    fs.writeFileSync(path.join(out, 'raw.json'), '{"a":1}');
    r = run(check, out);
    assert.equal(r.status, 1); assert.match(r.stderr, /raw\.json: not in MANIFEST/);
    fs.rmSync(path.join(out, 'raw.json'));
    // a real capture string present in a (re-hashed) fixture is caught by the leak scan
    const leaked = JSON.parse(good); leaked[0].title = 'Mark Rogers\u2019s Secret Show ';
    const text = JSON.stringify(leaked, null, 2) + '\n';
    fs.writeFileSync(f, text);
    const man = JSON.parse(fs.readFileSync(path.join(out, 'MANIFEST.json'), 'utf8'));
    man.files['recordings.json'] = require('node:crypto').createHash('sha256').update(text).digest('hex');
    fs.writeFileSync(path.join(out, 'MANIFEST.json'), JSON.stringify(man));
    r = run(check, out, '--captures', cap);
    assert.equal(r.status, 1); assert.match(r.stderr, /real capture string/);
    fs.rmSync(tmp, { recursive: true, force: true });
});
