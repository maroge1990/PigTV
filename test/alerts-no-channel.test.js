const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http2 = require('node:http2');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// Mark, 24 Dec 2026: a rule wants a game and no channel lists it: say so the day before (C-AD, gameNoChannel). The real rules'
// pass over fixtures written by the store's own writer, the real alerts, a push key made here and a stand-in for Apple.
process.env.TZ = 'Australia/Melbourne';
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_PUSH_KEY_FILE; delete process.env.PIGTV_PUSH_TOPIC;
const sandbox = serverSandbox('alerts-no-channel');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts'), official = load('services/officialGames.mts');
const alerts = load('services/alerts.mts'), alertDevices = load('services/alertDevices.mts'), pushSend = load('services/pushSend.mts');
const rules = load('services/recordingRules.mts'), events = load('services/sportsEvents.mts').stubs, prefs = load('services/sportPagePrefs.mts');
Object.assign(load('services/alertSystem.mts').probes, { disk: () => [], guide: () => [], backup: () => [] });

const MIN = 60e3, HOUR = 60 * MIN;
const log = console.log, warn = console.warn;
// the coming days, so that nothing here is in the past for what reads the real clock
const t = (d, h, m = 0) => { const x = new Date(); x.setDate(x.getDate() + d); x.setHours(h, m, 0, 0); return x.getTime(); };
const NOW = t(1, 12), ID = 'espn:soccer/eng.1:1';
let apple, asked = [], mark, anna, source, guide = [], broken = false;
const texts = () => asked.map(a => a.aps.alert);
const pass = at => alerts.pass(() => at);
const look = async at => { await rules.evaluate({ now: at, fresh: true }); await pass(at); };

before(async () => {
    console.log = console.warn = () => {};
    apple = http2.createServer();
    apple.on('stream', stream => {
        let text = '';
        stream.setEncoding('utf8'); stream.on('data', d => { text += d; });
        stream.on('end', () => { const push = JSON.parse(text); if (push.pigtv.kind === 'gameNoChannel') asked.push(push); // not the weekend's, or a move's
            stream.respond({ ':status': 200 }); stream.end(); });
    });
    await new Promise(r => apple.listen(0, '127.0.0.1', r));
    pushSend.tuning.origin = `http://127.0.0.1:${apple.address().port}`;
    fs.mkdirSync(path.join(sandbox, 'data/push'), { recursive: true });
    fs.writeFileSync(path.join(sandbox, 'data/push/AuthKey_ABCDE12345.p8'), crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    process.env.PIGTV_PUSH_TEAM_ID = 'TEAM123456';
    mark = await db.users.create({ username: 'mark', passwordHash: 'x', role: 'admin' });
    anna = await db.users.create({ username: 'anna', passwordHash: 'x', role: 'viewer' });
    load('db/recordingsDb.mts').initSchema(); rules.list(); official.getDb();
    source = await db.sources.create({ type: 'm3u', name: 'P', url: 'http://provider.invalid/l.m3u' });
    sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, stream_url)
        VALUES (?, ?, 'pos_one', 'live', 'one', 'Sport', 1, 'one', 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_one`, source.id);
    // a guide is on screen: with none, nothing is said of what is listed
    sqlite.getDb().prepare("INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES ('other', ?, 0, 1, 'News', 0)").run(source.id);
    sqlite.getDb().prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, 0)').run(source.id);
    events.eventsFor = events.dvrEvents = async () => { if (broken) throw new Error('no guide'); return { events: guide }; };
});
after(() => { console.log = log; console.warn = warn; apple.close(); try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });
beforeEach(async () => {
    asked = []; guide = []; broken = false; alerts._reset();
    for (const table of ['push_devices', 'alert_prefs', 'alert_facts', 'alerts', 'alert_sends', 'alert_games', 'recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sport_games']) sqlite.getDb().exec(`DELETE FROM ${table}`);
    for (const user of [mark, anna]) { prefs.setFollows(user.id, { sports: user === mark ? [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] : [] }); prefs.setFollows(user.id, { spoilerFree: false }); }
    await rules.evaluate({ now: NOW, fresh: true }); // what the test before left
    device(mark, 1); device(anna, 2); await pass(NOW);
    assert.deepEqual(asked, []);
});
const device = (user, n) => alertDevices.register({ installId: `i${n}`, userId: user.id, epoch: 0, deviceId: null, token: `${n}`.padStart(4, '0'), name: null, platform: 'iPhone', on: true });
const espn = (start, { id = ID, sides = ['Arsenal', 'Chelsea'], state = 'scheduled', settled = true, stage, league = 'EPL' } = {}) => official.take(official.getDb(), [{ id, league, asked: official.nextRead(official.getDb()), start, settled, state,
    data: JSON.stringify({ title: sides.join(' v '), end: null, stage, competitors: sides.map(name => ({ id: name, name, aliases: [name] })) }) }], NOW);
const listing = start => ({ id: `one|${start}`, kind: 'event', league: 'EPL', title: 'Arsenal v Chelsea', aliases: [], start, end: start + 2 * HOUR, channels: [{ id: 'pos_one', sourceId: source.id, stableId: 'one', name: 'Secret Channel' }] });
const rule = (kind, match, { sport = null, game = null, by = mark.id } = {}) => sqlite.getDb().prepare('INSERT INTO recording_rules (kind, match, sport, game_id, enabled, created_at, created_by) VALUES (?, ?, ?, ?, 1, 1, ?)').run(kind, match, sport, game, by).lastInsertRowid;
const arsenal = more => rule('team', 'Arsenal', { sport: 'Football', ...more });

for (const [kind, match, more] of [['team', 'Arsenal', { sport: 'Football' }], ['game', 'Arsenal v Chelsea', { game: ID }]])
    test(`a ${kind} rule's game that no channel lists is told a day before, once, to who made the rule`, async () => {
        rule(kind, match, more); espn(t(2, 15));
        await look(t(1, 14, 59)); assert.deepEqual(asked, []);
        await look(t(1, 15)); await look(t(1, 15, 1)); await look(t(2, 9));
        assert.deepEqual(texts(), [{ title: 'No channel found', body: 'Arsenal v Chelsea, tomorrow 3:00 pm. No channel lists it yet, so your record rule can’t record it. It will if one does in time.' }]);
        assert.deepEqual(asked[0].pigtv, { kind: 'gameNoChannel', gameId: ID, to: 'i1' });
        assert.equal(asked[0].aps.category, 'GAME'); assert.equal(asked[0].aps['thread-id'], 'recordings'); assert.equal(asked[0].aps['interruption-level'], 'active');
    });

test('one a channel lists is booked, and not told; nor one the viewer then said no to', async () => {
    arsenal(); espn(t(2, 15)); guide = [listing(t(2, 15))];
    await look(t(1, 15));
    assert.equal(sqlite.getDb().prepare("SELECT COUNT(*) AS n FROM scheduled_recordings WHERE status = 'scheduled'").get().n, 1);
    sqlite.getDb().exec("UPDATE scheduled_recordings SET status = 'cancelled'"); guide = [];
    await look(t(1, 16));
    assert.deepEqual(asked, []);
});

for (const [h, m, when] of [[23, 59, 'tomorrow 11:59 pm'], [22, 0, 'tomorrow 10:00 pm'], [0, 0, 'tomorrow 12:00 am'], [4, 0, 'tomorrow 4:00 am'], [7, 59, 'tomorrow 7:59 am']])
    test(`a game at ${h}:${m} is told at 6 pm the day before, not in the night`, async () => {
        arsenal(); espn(t(3, h, m));
        await look(t(2, 17, 59)); assert.deepEqual(asked, []);
        await look(t(2, 18)); await look(t(3, 3));
        assert.deepEqual(texts().map(x => x.body.split('.')[0]), [`Arsenal v Chelsea, ${when}`]);
    });

test('a daytime game is told 24 hours before, from 8 am to 10 pm', async () => {
    arsenal(); espn(t(3, 8)); espn(t(3, 21, 59), { id: 'espn:soccer/eng.1:2' });
    await look(t(2, 7, 59)); assert.equal(asked.length, 0);
    await look(t(2, 8)); assert.equal(asked.length, 1);
    await look(t(2, 21, 58)); assert.equal(asked.length, 1);
    await look(t(2, 21, 59)); assert.equal(asked.length, 2);
});

test('with no quiet hours, as it is unless switched on, one found late is told at once', async () => {
    arsenal(); espn(t(2, 23)); await look(t(1, 23)); assert.equal(asked.length, 1);
});

test('held through quiet hours, and not told if a channel lists it meanwhile', async () => {
    alertDevices.setPrefs(mark.id, { quietHours: { on: true } });
    arsenal(); espn(t(2, 23));
    await look(t(1, 23)); assert.deepEqual(asked, []);
    await look(t(2, 7)); assert.equal(texts()[0].body.startsWith('Arsenal v Chelsea, today 11:00 pm.'), true);
    asked = []; espn(t(3, 23), { id: 'espn:soccer/eng.1:2' });
    await look(t(2, 23)); guide = [listing(t(3, 23))];
    await look(t(3, 7)); assert.deepEqual(asked, []);
});

test('not one with no settled time, off, or followed only as a whole competition; nor after the rule is off', async () => {
    rule('sport', 'EPL'); espn(t(2, 11)); await look(NOW); assert.deepEqual(asked, []);
    const id = arsenal();
    for (const more of [{ settled: false }, { state: 'postponed' }, { state: 'cancelled' }]) { sqlite.getDb().exec('DELETE FROM sport_games'); espn(t(2, 11), more); await look(NOW); }
    sqlite.getDb().exec('DELETE FROM sport_games'); espn(t(2, 11));
    await rules.evaluate({ now: NOW, fresh: true });
    sqlite.getDb().prepare('UPDATE recording_rules SET enabled = 0 WHERE id = ?').run(id);
    await pass(NOW);
    assert.deepEqual(asked, []);
});

test('a guide that could not be read says nothing of what is listed', async () => {
    arsenal(); espn(t(2, 11)); broken = true;
    await look(NOW); assert.deepEqual(asked, []);
    broken = false; await look(NOW + MIN); assert.equal(asked.length, 1);
    // what the last good read found stands: one held through the night is still told
    alertDevices.setPrefs(mark.id, { quietHours: { on: true } });
    asked = []; espn(t(2, 23), { id: 'espn:soccer/eng.1:2' }); await look(t(1, 23)); broken = true;
    await look(t(2, 7)); assert.equal(asked.length, 1);
});

test('several at once are one alert; a rule nobody made is for admins; put off to another day it is told again', async () => {
    arsenal({ by: null }); espn(t(2, 11)); espn(t(2, 11, 30), { id: 'espn:soccer/eng.1:2', sides: ['Arsenal', 'Leeds United'] });
    await look(NOW);
    assert.deepEqual(asked.map(a => a.pigtv), [{ kind: 'gameNoChannel', count: 2, to: 'i1' }]);
    assert.deepEqual(texts()[0], { title: '2 games with no channel', body: 'Arsenal v Chelsea, tomorrow 11:00 am and Arsenal v Leeds United, tomorrow 11:30 am. Your record rules will record any that a channel lists in time.' });
    asked = []; espn(t(5, 11)); await look(t(4, 12));
    assert.deepEqual(asked.map(a => a.pigtv.gameId), [ID]);
});

test('with results hidden a final names nobody', async () => {
    prefs.setFollows(mark.id, { spoilerFree: true });
    arsenal(); espn(t(2, 11), { stage: 'Final' }); await look(NOW);
    assert.equal(asked.length, 1);
    assert.doesNotMatch(JSON.stringify(asked), /Arsenal|Chelsea|Secret/);
});

test('a game whose only listing is a long block already on air is not told: it is booked nearer the time', async () => {
    arsenal(); espn(t(1, 18)); guide = [{ ...listing(t(1, 11)), title: 'Football: Arsenal v Chelsea and more', end: t(1, 23) }];
    await look(NOW);
    assert.deepEqual(asked, []);
});

test('nothing is said of what is listed while a guide is being replaced, or there is none', async () => {
    const d = sqlite.getDb();
    arsenal(); espn(t(2, 11)); guide = [listing(t(2, 11))];
    await rules.evaluate({ now: NOW, fresh: true });
    d.exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits'); // a provider deleted takes its bookings
    guide = [];
    d.prepare("INSERT OR REPLACE INTO sync_status (source_id, type, last_sync, status) VALUES (?, 'all', ?, 'syncing')").run(source.id, NOW);
    try { await look(NOW); assert.deepEqual(asked, []); } finally { d.exec('DELETE FROM sync_status'); }
    d.exec('UPDATE epg_state SET active_gen = -1'); // no guide on screen
    try { await look(NOW + MIN); assert.deepEqual(asked, []); } finally { d.exec('UPDATE epg_state SET active_gen = 0'); }
    await look(NOW + 2 * MIN);
    assert.equal(asked.length, 1);
});
