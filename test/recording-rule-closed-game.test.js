const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// 1.6.1 (Codex fix check 2 on server 1045, two mediums). A6: a game rule made while its game was on could still schedule
// it from an older guide listing once the collector said it was postponed or cancelled (gameCandidates checked catalogue
// presence and age only). A7: switching a game rule back on joined an evaluation already running, whose rules were read
// before the switch, so its airing waited for the next 15-minute pass. Setup as recording-rule-move-game.test.js.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-rule-closed-game-')));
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
const { initSchema } = load('db/recordingsDb');
const rules = () => load('services/recordingRules');

const H = 60 * 60 * 1000;
const NOW = Date.now();
const ON = 'espn:australian-football/afl:1';
const OFF = 'espn:australian-football/afl:2';
let source, server, base, token, user;

const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = (id, start, a, b, state = 'scheduled') => ({ id, league: 'AFL', start, end: null, title: `${a} v ${b}`, session: null, circuit: null,
    format: null, competitors: [side(a), side(b)], snapshot: { state, progress: {}, scores: null, situation: null } });

before(async () => {
    console.log = () => {};
    initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    item.run(`${source.id}:pos_1`, source.id, 'pos_1', 'Fox Footy', 1, 'ff', 'ff', 'http://provider.invalid/1.ts');
    item.run(`${source.id}:pos_2`, source.id, 'pos_2', 'Kayo 2', 2, 'k2', 'k2', 'http://provider.invalid/2.ts');
    const epg = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    epg.run('ff', source.id, NOW + 2 * H, NOW + 5 * H, 'AFL: Collingwood v Carlton', '["Sport"]', 8, null);
    epg.run('k2', source.id, NOW + 26 * H, NOW + 29 * H, 'AFL: Essendon v Richmond', '["Sport"]', 8, null);
    user = await db.users.create({ username: 'mark', role: 'admin' });
    token = auth.generateToken(user);
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'] }] });
    dashboard.store().ingest([game(ON, NOW + 2 * H + 10 * 60000, 'Collingwood', 'Carlton'),
        game(OFF, NOW + 26 * H + 10 * 60000, 'Essendon', 'Richmond')], NOW - 1000);

    const app = express();
    app.use(express.json());
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings'));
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

async function call(method, route, body) {
    const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch { /* none */ }
    return { status: res.status, body: json };
}
const activeOf = (id) => sqlite.getDb().prepare(`SELECT * FROM scheduled_recordings WHERE sport_game_id = ? AND status IN ('scheduled', 'waiting', 'recording')`).all(id);

test('A6: a game rule whose game the collector then says is postponed never schedules it from the older listing', async () => {
    // the rule is made while the game is on, but switched off before it acts (as a viewer would)
    const made = rules().create({ kind: 'game', gameId: OFF, match: 'Essendon v Richmond' }, user.id);
    assert.ok(made.rule, JSON.stringify(made));
    // the collector now reads the game as postponed; the guide still lists it
    dashboard.store().ingest([game(OFF, NOW + 26 * H + 10 * 60000, 'Essendon', 'Richmond', 'postponed')], NOW);
    assert.equal(rules().gameClosed(OFF), true);
    await rules().evaluate();
    assert.deepEqual(activeOf(OFF), [], 'nothing scheduled for a postponed game');
    assert.equal(rules().get(made.rule.id).upcoming, 0);
});

test('A7: switching a game rule back on waits for an evaluation that reads it, not one already running', async () => {
    const rule = await call('POST', '/api/recordings/rules', { kind: 'game', gameId: ON, match: 'Collingwood v Carlton' });
    assert.equal(rule.status, 201, JSON.stringify(rule.body));
    for (const s of activeOf(ON)) sqlite.getDb().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(s.id);
    sqlite.getDb().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(rule.body.id);
    assert.equal((await call('PUT', `/api/recordings/rules/${rule.body.id}`, { enabled: false })).status, 200);
    // an evaluation starts (a sync's, the tick's) and reads the rules while this one is off; another rule's listing read
    // holds it open while the viewer switches this one back on
    const other = rules().create({ kind: 'sport', match: 'Cricket' }, user.id);
    assert.ok(other.rule, JSON.stringify(other));
    const real = sportsEvents.eventsFor;
    let release;
    const held = new Promise(r => { release = r; });
    let first = true;
    sportsEvents.eventsFor = async (...args) => { if (first) { first = false; await held; } return real(...args); };
    let on;
    try {
        const running = rules().evaluate();
        const put = call('PUT', `/api/recordings/rules/${rule.body.id}`, { enabled: true });
        await new Promise(r => setTimeout(r, 300));
        release();
        on = await put;
        await running;
    } finally { sportsEvents.eventsFor = real; rules().remove(other.rule.id); }
    assert.equal(on.status, 200);
    assert.equal(on.body.upcoming, 1, 'the answer already shows the game scheduled');
    assert.equal(activeOf(ON).length, 1);
});
