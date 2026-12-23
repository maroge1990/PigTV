const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// Mark, 24 Dec 2026: a rule skipped a game whose broadcast was already on air, though play had not begun (a rule just made, a
// listing just in, a server that was off). It is recorded from that moment; so is one being played (his card, the same day).
const sandbox = serverSandbox('rule-on-air');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts'), official = load('services/officialGames.mts');
const rules = load('services/recordingRules.mts'), events = load('services/sportsEvents.mts').stubs;

const M = 60e3, H = 60 * M, NOW = Date.now(), ID = 'espn:soccer/eng.1:1';
const log = console.log, warn = console.warn;
let source, guide = [];
const side = name => ({ id: name, name, aliases: [name] });
/** What ESPN says of a game starting in `mins`. */
const espn = (mins, { state = 'scheduled', settled = true, id = ID, league = 'EPL', sides = ['Arsenal', 'Chelsea'], title = sides.join(' v '), session = null } = {}) => official.take(sqlite.getDb(),
    [official.factOf({ id, league, start: NOW + mins * M, end: null, title, session, circuit: null, competitors: sides.map(side), snapshot: { state } }, official.nextRead(sqlite.getDb()), settled)], NOW);
const listing = (channel, from, to, title = 'Arsenal v Chelsea', league = 'EPL') => ({ id: `${channel}|${from}`, kind: 'event', league, title, aliases: [], start: NOW + from * M, end: NOW + to * M,
    channels: [{ id: `pos_${channel}`, sourceId: source.id, stableId: channel, name: channel }] });
const rule = (kind, match, more = {}) => sqlite.getDb().prepare('INSERT INTO recording_rules (kind, match, sport, game_id, enabled, created_at) VALUES (?, ?, ?, ?, 1, 1)').run(kind, match, more.sport ?? null, more.game ?? null);
const booked = async () => {
    await rules.evaluate({ now: NOW, fresh: true });
    return sqlite.getDb().prepare("SELECT channel_name, program_start FROM scheduled_recordings WHERE status = 'scheduled' ORDER BY id").all().map(s => `${s.channel_name} ${Math.round((s.program_start - NOW) / M)}`);
};

before(async () => {
    console.log = console.warn = () => {};
    load('db/recordingsDb.mts').initSchema();
    rules.list();
    source = await db.sources.create({ type: 'm3u', name: 'P', url: 'http://provider.invalid/l.m3u' });
    for (const [i, c] of ['one', 'two'].entries()) sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, stream_url)
        VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_${c}`, source.id, `pos_${c}`, c, i, c);
    events.eventsFor = events.dvrEvents = async () => ({ events: guide });
});
beforeEach(() => {
    guide = []; official.getDb();
    for (const t of ['recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sport_games']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
});
after(() => { console.log = log; console.warn = warn; try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

for (const [kind, match, more] of [['team', 'Arsenal', { sport: 'Football' }], ['sport', 'EPL'], ['game', 'Arsenal v Chelsea', { game: ID }]])
    test(`a ${kind} rule records a broadcast on air before play begins, once`, async () => {
        espn(20); guide = [listing('one', -10, 140)]; rule(kind, match, more);
        assert.deepEqual(await booked(), ['one -10']);
        assert.deepEqual(await booked(), ['one -10']);
        sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'cancelled'").run(); // the viewer says no
        assert.deepEqual(await booked(), []);
    });

test('one still to start is taken first, unless it starts well into the game', async () => {
    espn(20); rule('team', 'Arsenal', { sport: 'Football' });
    guide = [listing('one', -10, 140), listing('two', 20, 140)];
    assert.deepEqual(await booked(), ['two 20']);
    sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
    guide = [listing('one', -10, 140), listing('two', 60, 140)];
    assert.deepEqual(await booked(), ['one -10']);
});

test('a game being played is joined, until ESPN says it is over or off; a showing still to start goes first', async () => {
    rule('team', 'Arsenal', { sport: 'Football' });
    const again = () => sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
    guide = [listing('one', -40, 90)];
    for (const [state, settled, found] of [['live', true, 1], ['break', true, 1], ['scheduled', true, 1], ['live', false, 0], ['scheduled', false, 0], ['finished', true, 0], ['postponed', true, 0]]) {
        again(); sqlite.getDb().exec('DELETE FROM sport_games');
        espn(-30, { state, settled });
        assert.equal((await booked()).length, found, `${state} ${settled}`);
    }
    again(); sqlite.getDb().exec('DELETE FROM sport_games');
    espn(-30, { state: 'live' }); guide = [listing('one', -40, 90), listing('two', 30, 180)];
    assert.deepEqual(await booked(), ['two 30']);
});

test('one the viewer stopped is not started again', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(-30, { state: 'live' }); guide = [listing('one', -40, 90)];
    assert.deepEqual(await booked(), ['one -40']);
    for (const gone of ["UPDATE scheduled_recordings SET status = 'completed'", "UPDATE scheduled_recordings SET status = 'failed'", 'DELETE FROM scheduled_recordings']) {
        sqlite.getDb().exec(gone);
        assert.deepEqual(await booked(), [], gone);
    }
});

test('not before a game with no settled time, nor a programme over by the start', async () => {
    rule('team', 'Arsenal', { sport: 'Football' });
    guide = [listing('one', -10, 140)]; espn(20, { settled: false });
    assert.deepEqual(await booked(), []);
    sqlite.getDb().exec('DELETE FROM sport_games');
    espn(20); guide = [listing('one', -60, 15)];
    assert.deepEqual(await booked(), []);
});

test('a race under way is joined once, whatever the guide then calls it', async () => {
    const race = title => ({ ...listing('one', -10, 140, title, 'F1'), id: title });
    espn(-5, { id: 'espn:racing/f1:9', league: 'F1', sides: [], title: 'Italian Grand Prix', session: 'Race', state: 'live' });
    guide = [race('Formula 1: Italian Grand Prix - Race')]; rule('sport', 'F1');
    assert.deepEqual(await booked(), ['one -10']);
    guide = [{ ...race('F1 Italian Grand Prix: Race'), start: NOW - 30 * M }];
    assert.deepEqual(await booked(), ['one -10']);
    sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'cancelled'").run();
    assert.deepEqual(await booked(), []);
});

test('a race on air before its start is recorded too', async () => {
    espn(20, { id: 'espn:racing/f1:9', league: 'F1', sides: [], title: 'Italian Grand Prix', session: 'Race' });
    guide = [listing('one', -10, 140, 'Formula 1: Italian Grand Prix - Race', 'F1')]; rule('sport', 'F1');
    assert.deepEqual(await booked(), ['one -10']);
});
