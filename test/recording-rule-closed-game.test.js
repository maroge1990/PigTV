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
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');
const sportsEvents = load('services/sportsEvents.mts');
const dashboard = load('services/sportsDashboard.mts');
const prefs = load('services/sportPagePrefs.mts');
const { initSchema } = load('db/recordingsDb.mts');
const rules = () => load('services/recordingRules.mts');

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
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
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
    const real = sportsEvents.stubs.eventsFor;
    let release;
    const held = new Promise(r => { release = r; });
    let first = true;
    sportsEvents.stubs.eventsFor = async (...args) => { if (first) { first = false; await held; } return real(...args); };
    let on;
    try {
        const running = rules().evaluate();
        const put = call('PUT', `/api/recordings/rules/${rule.body.id}`, { enabled: true });
        await new Promise(r => setTimeout(r, 300));
        release();
        on = await put;
        await running;
    } finally { sportsEvents.stubs.eventsFor = real; rules().remove(other.rule.id); }
    assert.equal(on.status, 200);
    assert.equal(on.body.upcoming, 1, 'the answer already shows the game scheduled');
    assert.equal(activeOf(ON).length, 1);
});

test("1.6.1 (Codex check of the [W] split): a senior airing never takes its [W] twin s cancelled schedule; each keeps its own", () => {
    const d = sqlite.getDb();
    const at = NOW + 50 * H;
    const row = d.prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, rule_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    // before 1.6.1 the two were one event; the rule had recorded it on the [W] channel, and the viewer cancelled that
    const w = row.run("Lyon v PSG", source.id, "pos_2", "k2", "Kayo 2", at, at + 2 * H, "cancelled", 99, NOW).lastInsertRowid;
    const cand = (channelId, stableId) => ({ identity: `event:${channelId}`, title: "Lyon v PSG", titles: ["Lyon v PSG"], anyChannel: true,
        start: at, end: at + 2 * H, sourceId: source.id, channelId, stableId });
    // the lineup as stored, and after a refresh moved both channels down a line (the senior now sits on the
    // [W] channel s old line number, so only the stable id tells them apart)
    for (const lineup of [{ ff: "pos_1", k2: "pos_2" }, { ff: "pos_2", k2: "pos_3" }]) {
        for (const order of [["ff", "k2"], ["k2", "ff"]]) {
            const list = order.map(stable => cand(lineup[stable], stable));
            const { pairs } = rules()._pairEvents(list, NOW);
            const senior = list.find(c => c.stableId === "ff"), women = list.find(c => c.stableId === "k2");
            const tag = `${JSON.stringify(lineup)} ${order}`;
            assert.equal(pairs.get(women)?.id, Number(w), `${tag}: the [W] airing keeps its cancelled schedule`);
            assert.equal(pairs.has(senior), false, `${tag}: the senior airing is new, never the [W] cancellation`);
        }
    }
    d.prepare("DELETE FROM scheduled_recordings WHERE id = ?").run(w);
});

test('Codex on 4.2.1: one answer saying a game is over does not stop its rule; a second one does', async () => {
    const id = 'espn:australian-football/afl:3', start = NOW - 40 * 60000, on = NOW + 10 * 60000;
    const events = [{ id: 'e', kind: 'event', league: 'AFL', title: 'AFL: Geelong v Sydney', aliases: [], start: on, end: on + 3 * H,
        channels: [{ sourceId: source.id, id: 'pos_1', stableId: 'ff', name: 'Fox Footy' }] }];
    const found = async () => (await rules().gameCandidates({ kind: 'game', game_id: id }, NOW, { events })).length;
    const see = (state, at) => dashboard.store().ingest([game(id, start, 'Geelong', 'Sydney', state)], at);
    see('live', NOW - 60000); see('finished', NOW);
    assert.equal(await found(), 1);
    see('finished', NOW + 6 * 60000);
    assert.equal(await found(), 0);
});
