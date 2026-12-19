const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// #409: stopping a sport (or one competition) left the bookings its team rules had already made for it (up to 72 h
// ahead), so games still recorded after "Stopped following". Now the account's own team rules' bookings there that
// have not started are cancelled (never a viewer's booking, another account's rule, or one in a competition still
// followed), and following it again books them afresh on the rules' next pass. The old code cancels none.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-sport-stop-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents')._buildInline(true);
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');
const sportsEvents = load('services/sportsEvents');
const dashboard = load('services/sportsDashboard');
const prefs = load('services/sportPagePrefs');
const rules = load('services/recordingRules');
const { scheduled, initSchema } = load('db/recordingsDb');

const H = 60 * 60 * 1000;
const NOW = Date.now();
let source, server, base, mark, jo;

const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = (id, league, start, a, b) => ({ id, league, start, end: null, title: `${a} v ${b}`, session: null, circuit: null, format: null,
    competitors: [side(a), side(b)], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } });
const BOTH = { sports: [{ sport: 'Australian football', leagues: ['AFL', 'AFLW'], teams: ['Collingwood'] }] };

before(async () => {
    initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    item.run(`${source.id}:pos_1`, source.id, 'pos_1', 'Fox Footy', 1, 'ff', 'ff', 'http://provider.invalid/1.ts');
    item.run(`${source.id}:pos_2`, source.id, 'pos_2', 'Fox Footy 2', 2, 'ff2', 'ff2', 'http://provider.invalid/2.ts');
    const prog = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const sport = '["Sport"]';
    prog.run('ff', source.id, NOW + 2 * H, NOW + 5 * H, 'AFL: Collingwood v Carlton', sport, 8, null);
    prog.run('ff', source.id, NOW + 40 * H, NOW + 43 * H, 'AFLW: Collingwood v Carlton', sport, 8, null);
    prog.run('ff2', source.id, NOW + 60 * H, NOW + 63 * H, 'AFL: Richmond v Geelong', sport, 8, null);

    mark = await db.users.create({ username: 'mark', role: 'admin' });
    jo = await db.users.create({ username: 'jo', role: 'user' });
    mark.token = auth.generateToken(mark);
    jo.token = auth.generateToken(jo);
    prefs.setFollows(mark.id, BOTH);
    prefs.setFollows(jo.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Richmond'] }] });
    dashboard.store().ingest([game('espn:australian-football/afl:1', 'AFL', NOW + 2 * H + 10 * 60000, 'Collingwood', 'Carlton'),
        game('aflw:9', 'AFLW', NOW + 40 * H, 'Collingwood', 'Carlton'),
        game('espn:australian-football/afl:3', 'AFL', NOW + 60 * H, 'Richmond', 'Geelong')], NOW - 1000);

    const app = express();
    app.use(express.json());
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings'));
    app.use('/api/sports', auth.streamAuth, load('routes/sports'));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sportsEvents.shutdown(); } catch { /* never started */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

async function call(who, method, route, body) {
    const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${who.token}` },
        body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch { /* none */ }
    return { status: res.status, body: json };
}
// the cancel runs once the follow change has committed: poll (CI runs every file at once)
async function until(check, what) {
    for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(r => setTimeout(r, 20)); }
    assert.fail(`timed out waiting for ${what}`);
}
const status = (id) => scheduled.getById(id)?.status;
const pendingOf = (ruleId) => scheduled.listUpcoming().filter(s => s.rule_id === ruleId && ['scheduled', 'waiting'].includes(s.status));

test('#409: stopping a competition, then the sport, cancels the account\'s own team rules\' pending bookings there; following again rebooks', async () => {
    const markRule = await call(mark, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Collingwood', sport: 'Australian football' });
    assert.equal(markRule.status, 201, JSON.stringify(markRule.body));
    const joRule = await call(jo, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Richmond', sport: 'Australian football' });
    assert.equal(joRule.status, 201, JSON.stringify(joRule.body));
    const [afl, aflw] = pendingOf(markRule.body.id).sort((a, b) => a.program_start - b.program_start);
    assert.deepEqual([afl?.program_start, aflw?.program_start], [NOW + 2 * H, NOW + 40 * H], 'the AFL and the AFLW game are booked');
    const [joGame] = pendingOf(joRule.body.id);
    assert.equal(joGame?.program_start, NOW + 60 * H, 'Jo\'s rule books the Richmond game');
    // a viewer's own booking of an AFL game, made by hand: never a rule's
    const manual = await call(mark, 'POST', '/api/recordings/schedule', { sourceId: source.id, channelItemId: 'pos_2', channelName: 'Fox Footy 2',
        title: 'Footy Classic', programStart: NOW + 20 * H, programEnd: NOW + 22 * H, gameId: 'espn:australian-football/afl:1' });
    assert.equal(manual.status, 201, JSON.stringify(manual.body));

    // Mark stops following the AFL (keeps the AFLW)
    const one = await call(mark, 'PUT', '/api/sports/follows', { sports: [{ sport: 'Australian football', leagues: ['AFLW'], teams: ['Collingwood'] }] });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    await until(() => status(afl.id) === 'cancelled', 'the AFL booking to be cancelled');
    await until(() => scheduled.getById(afl.id).rule_id === null, 'the cancelled booking to be let go by its rule');
    assert.equal(status(aflw.id), 'scheduled', 'the AFLW game, a competition still followed, stays');
    assert.equal(status(joGame.id), 'scheduled', 'another account\'s rule\'s AFL booking stays');
    assert.equal(status(manual.body.id), 'scheduled', 'a booking made by hand stays');

    // then the whole sport
    const none = await call(mark, 'PUT', '/api/sports/follows', { sports: [] });
    assert.equal(none.status, 200, JSON.stringify(none.body));
    await until(() => status(aflw.id) === 'cancelled', 'the AFLW booking to be cancelled');
    await until(() => scheduled.getById(aflw.id).rule_id === null, 'the cancelled booking to be let go by its rule');
    assert.equal(status(joGame.id), 'scheduled');
    assert.equal(status(manual.body.id), 'scheduled');
    assert.ok(rules.get(markRule.body.id), 'the rule itself stays (dormant until a competition is followed again)');

    // Undo: following again books both games afresh on the rules' next pass
    assert.equal((await call(mark, 'PUT', '/api/sports/follows', BOTH)).status, 200);
    sportsEvents.reset();
    await rules.evaluate({ fresh: true });
    assert.deepEqual(pendingOf(markRule.body.id).map(s => s.program_start).sort((a, b) => a - b), [NOW + 2 * H, NOW + 40 * H]);
    assert.ok(pendingOf(markRule.body.id).every(s => ![afl.id, aflw.id].includes(s.id)), 'new bookings, the cancelled ones left as they were');
});

test('#409: a recording under way is never stopped by stopping its sport', async () => {
    const markRule = rules.list().find(r => r.kind === 'team' && r.match === 'Collingwood');
    const [first, second] = pendingOf(markRule.id).sort((a, b) => a.program_start - b.program_start);
    assert.ok(first && second);
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?`).run(first.id);
    assert.equal((await call(mark, 'PUT', '/api/sports/follows', { sports: [] })).status, 200);
    await until(() => status(second.id) === 'cancelled', 'the pending one to be cancelled');
    assert.equal(status(first.id), 'recording');
    assert.equal(scheduled.getById(first.id).rule_id, markRule.id);
});
