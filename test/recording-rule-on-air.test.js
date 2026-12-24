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
const espn = (mins, { state = 'scheduled', settled = true, id = ID, league = 'EPL', sides = ['Arsenal', 'Chelsea'], title = sides.join(' v '), session = null, format = null } = {}) => official.take(sqlite.getDb(),
    [official.factOf({ id, league, start: NOW + mins * M, end: null, title, session, circuit: null, format, competitors: sides.map(side), snapshot: { state } }, official.nextRead(sqlite.getDb()), settled)], NOW);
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

test('a game being played is joined, until ESPN says it is over or off; one still to start goes first only with clearly more of it', async () => {
    rule('team', 'Arsenal', { sport: 'Football' });
    const again = () => sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
    guide = [listing('one', -40, 90)];
    for (const [state, settled, found] of [['live', true, 1], ['break', true, 1], ['scheduled', true, 1], ['live', false, 0], ['scheduled', false, 0], ['finished', true, 0], ['postponed', true, 0]]) {
        again(); sqlite.getDb().exec('DELETE FROM sport_games');
        espn(-30, { state, settled });
        assert.equal((await booked()).length, found, `${state} ${settled}`);
    }
    again(); sqlite.getDb().exec('DELETE FROM sport_games');
    espn(-30, { state: 'live' }); guide = [listing('one', -40, 80), listing('two', 30, 180)];
    assert.deepEqual(await booked(), ['two 30']);
});

test('once play has begun, the one on air is joined, not one that joins the game later', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(-10, { state: 'live' });
    const one = listing('one', -20, 110);
    for (const [later, found] of [[listing('two', 35, 110), 'one -20'], [listing('two', 5, 115), 'one -20'], [listing('two', 35, 24 * 60), 'one -20'], [listing('two', 35, 10 * 60), 'one -20']]) {
        sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
        guide = [one, later];
        assert.deepEqual(await booked(), [found]);
        assert.deepEqual(await booked(), [found]);
    }
    // one that ends before the other begins still has what is played meanwhile; a minute of it is not worth the rest
    for (const [end, found] of [[70, 'one -20'], [30, 'two 80'], [6, 'two 80']]) {
        sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
        guide = [listing('one', -20, end), listing('two', 80, 130)];
        assert.deepEqual(await booked(), [found], `until ${end}`);
    }
});

test('late in a game, a full showing still to come goes first, and an all-day block does not', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(-40, { state: 'live' });
    for (const [end, found] of [[175, 'two 15'], [24 * 60, 'one -50']]) {
        sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
        guide = [listing('one', -50, 50), listing('two', 15, end)];
        assert.deepEqual(await booked(), [found], `until ${end}`);
    }
});

test('a very long listing does not take the place of the game\'s own, booked already or not', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(120);
    const own = listing('one', 120, 240);
    for (const [from, to] of [[135, 135 + 24 * 60], [135, 135 + 9 * 60], [135, 135 + 11 * 60], [60, 60 + 24 * 60]]) for (const first of [false, true]) {
        sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
        if (first) { guide = [own]; await booked(); }
        guide = [own, listing('two', from, to)];
        assert.deepEqual(await booked(), ['one 120'], `${from} to ${to}`);
    }
});

test('an all-day block on air is not recorded for hours before the game, whose own listing then comes', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(240);
    const block = listing('one', -60, 24 * 60);
    guide = [block]; assert.deepEqual(await booked(), []);
    guide = [block, listing('two', 240, 360)]; assert.deepEqual(await booked(), ['two 240']);
    // none has come: from half an hour before
    sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits; DELETE FROM sport_games');
    espn(30); guide = [block]; assert.deepEqual(await booked(), ['one -60']);
});

test('an all-day block on air never takes the place of the game\'s own broadcast, booked before the last half hour or not', async () => {
    rule('team', 'Arsenal', { sport: 'Football' });
    const own = listing('two', 51, 171), block = listing('one', -45, 13 * 60); // the game starts in half an hour, its own broadcast 21 minutes later
    espn(31); guide = [own, block]; assert.deepEqual(await booked(), ['two 51']);
    espn(30); assert.deepEqual(await booked(), ['two 51']);
    again(); assert.deepEqual(await booked(), ['two 51']);
    again(); espn(-10, { state: 'live' }); assert.deepEqual(await booked(), ['two 51'], 'nor once play has begun');
    again(); espn(-21, { state: 'live' }); guide = [listing('one', -31, 18 * 60), listing('two', -1, 119)];
    assert.deepEqual(await booked(), ['two -1'], 'nor when both are on air, the block nearer to the start');
    again(); espn(-135, { state: 'live' }); guide = [listing('one', -145, 16 * 60), listing('two', -115, 5)];
    assert.deepEqual(await booked(), ['two -115'], 'nor in its last minutes');
    again(); guide = [listing('one', -145, 16 * 60)];
    assert.deepEqual(await booked(), ['one -145'], 'with no other, the block is taken');
});

test('a short block beside the game itself is never taken for it', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(20);
    for (const from of [-10, 5]) { // on air, or still to start
        sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
        guide = [listing('one', from, 140), listing('two', 21, 28)];
        assert.deepEqual(await booked(), [`one ${from}`]);
    }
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

// ---- Codex round 1 on 18ce2df9: the showing on air must be worth it, keep its place, and be nobody else's
const again = () => sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits; DELETE FROM schedule_fixture; DELETE FROM schedule_rule_made');
const active = () => sqlite.getDb().prepare("SELECT * FROM scheduled_recordings WHERE status = 'scheduled' ORDER BY id").all();

test('one on air that ends before the later one, or shows little of the game, does not take its place', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(5);
    for (const end of [10, 24, 60]) {
        again();
        guide = [listing('two', 25, 145)];
        assert.deepEqual(await booked(), ['two 25']);
        guide = [listing('one', -10, end), listing('two', 25, 145)];
        assert.deepEqual(await booked(), ['two 25'], `on air until ${end}`);
    }
    again(); guide = [listing('one', -10, 60), listing('two', 70, 120)]; // as much of it, but a gap between them
    assert.deepEqual(await booked(), ['two 70']);
    again(); guide = [listing('two', 25, 145)]; await booked();
    guide = [listing('one', -10, 115), listing('two', 25, 145)]; // nearly as much of it
    assert.deepEqual(await booked(), ['one -10']);
});

test('a programme that ends as the game gets going is not its broadcast, though no other is listed yet', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(5);
    guide = [listing('one', -10, 10)];
    assert.deepEqual(await booked(), []);
    guide = [listing('one', -10, 10), listing('two', 25, 145)];
    assert.deepEqual(await booked(), ['two 25']);
});

test('a booking that moves to the showing on air keeps its place among clashes', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(5);
    guide = [listing('two', 25, 145)]; await booked();
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET created_at = ?').run(NOW - H); // before the other one was set
    guide = [listing('one', -10, 145), listing('two', 25, 145)];
    assert.deepEqual(await booked(), ['one -10']);
    assert.equal(active()[0].created_at, NOW - H);
});

test('... but does not push out one the old booking never clashed with', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(5);
    for (const [from, to, first] of [[-5, 10, false], [100, 200, true]]) { // over before the old one began; during both
        again(); guide = [listing('two', 25, 145)]; await booked();
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET created_at = ?, pre_buffer_min = 0').run(NOW - H);
        sqlite.getDb().prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_name, program_start, program_end, pre_buffer_min, post_buffer_min, status, created_at)
            VALUES ('Other', ?, 'pos_two', 'other', ?, ?, 0, 0, 'scheduled', ?)`).run(source.id, NOW + from * M, NOW + to * M, NOW - H / 2);
        guide = [listing('one', -10, 145), listing('two', 25, 145)]; await booked();
        const [other, game] = ['other', 'one'].map(n => active().find(s => s.channel_name === n));
        assert.equal(load('services/recordingClash.mts').outranks(game, other) < 0, first);
    }
});

for (const [league, id, title, name, start, session] of [['PGA Tour', 'espn:golf/pga:4', 'The Sentry', 'Golf: The Sentry', -2 * 24 * 60], ['Grand Slams', 'espn:tennis/atp:5', 'Australian Open', 'Tennis: Australian Open', -2 * 24 * 60],
    ['UFC', 'espn:mma/ufc:6', 'UFC 400', 'UFC 400', -10], ['F1', 'espn:racing/f1:9', 'Italian Grand Prix', 'Formula 1: Italian Grand Prix - Race', -10, 'Race']])
    test(`${league}: a long day still to come goes before the last of what is on air, an all-day block does not`, async () => {
        const put = (one, two) => { const a = listing('one', ...one, name, league), [b] = listing('two', ...two).channels;
            guide = [{ ...a, end: NOW + two[1] * M, channels: [{ ...a.channels[0], start: a.start, end: a.end }, { ...b, start: NOW + two[0] * M, end: NOW + two[1] * M }] }]; };
        rule('sport', league); espn(start, { id, league, sides: [], title, session: session ?? null, state: 'live' });
        sqlite.getDb().prepare("UPDATE sport_games SET data = json_set(data, '$.end', ?)").run(NOW + 2 * 24 * H);
        for (const [one, two, found] of [[[-30, 30], [24, 24 + 300], 'two 24'], [[-30, 150], [144, 144 + 330], session ? 'one -30' : 'two 144'], [[-30, 150], [60, 60 + 20 * 60], 'one -30'], [[-10, 60], [54, 54 + 13 * 60], session ? 'one -10' : 'two 54']]) {
            again(); put(one, two);
            assert.deepEqual(await booked(), [found], `${one} or ${two}`);
        }
    });

test('a race under way is joined on the channel that has it now, not one that joins it later', async () => {
    rule('sport', 'F1'); espn(-10, { id: 'espn:racing/f1:9', league: 'F1', sides: [], title: 'Italian Grand Prix', session: 'Race', state: 'live' });
    const race = (later, end = 110) => { const one = listing('one', -20, end, 'Formula 1: Italian Grand Prix - Race', 'F1'), [two] = listing('two', ...later).channels;
        return [{ ...one, end: NOW + later[1] * M, channels: [{ ...one.channels[0], start: one.start, end: one.end }, { ...two, start: NOW + later[0] * M, end: NOW + later[1] * M }] }]; };
    guide = race([35, 115]);
    assert.deepEqual(await booked(), ['one -20']); assert.deepEqual(await booked(), ['one -20']);
    again(); guide = race([35, 150], 60);
    assert.deepEqual(await booked(), ['two 35']); assert.deepEqual(await booked(), ['two 35']);
});

const engine = load('services/recordingEngine.mts');
const byHand = (from, to, game = ID) => engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_one', channelName: 'one', title: 'Arsenal v Chelsea', programStart: NOW + from * M, programEnd: NOW + to * M, gameId: game });
test('one the viewer booked by hand and cancelled is not started by a rule, whatever else cancelled it is', async () => {
    espn(-30, { state: 'live' }); guide = [listing('one', -40, 90)]; rule('team', 'Arsenal', { sport: 'Football' });
    for (const game of [ID, null]) { // from its card, or from the guide
        again();
        await engine.cancelScheduled((await byHand(-40, 90, game)).id, { byViewer: true });
        assert.deepEqual(await booked(), [], String(game));
    }
    again();
    await engine.cancelScheduled((await byHand(-40, 90)).id); // not a viewer: its provider was removed, its rule deleted
    assert.deepEqual(await booked(), ['one -40']);
});

test('another programme the viewer cancelled on that channel does not hold back the game', async () => {
    espn(-30, { state: 'live' }); rule('team', 'Arsenal', { sport: 'Football' });
    guide = [{ ...listing('one', -40, 90), aliases: ['EPL: Arsenal v Chelsea'] }];
    for (const [title, from, to, found] of [['Preview', -45, -15, 1], ['Snooker', -60, 60, 1], ['EPL:  arsenal v Chelsea', -45, 85, 0]]) {
        again();
        const { id } = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_one', channelName: 'one', title, programStart: NOW + from * M, programEnd: NOW + to * M });
        await engine.cancelScheduled(id, { byViewer: true });
        assert.equal((await booked()).length, found, title);
    }
});

test('a cancel that lands while the rule is booking counts', async () => {
    espn(-30, { state: 'live' }); guide = [listing('one', -40, 90)]; rule('team', 'Arsenal', { sport: 'Football' });
    const { id } = await byHand(-40, 90), settings = db.settings.get;
    let asked = 0;
    db.settings.get = async (...a) => { if (!asked++) await engine.cancelScheduled(id, { byViewer: true }); return settings(...a); };
    try { assert.deepEqual(await booked(), []); } finally { db.settings.get = settings; }
    assert.ok(asked);
});

const TEST = { id: 'espn:cricket/1:7', league: 'Cricket', sides: ['Australia', 'India'], title: 'Australia v India', format: 'test' };
const day = (channel, from, to) => listing(channel, from, to, 'Test Cricket: Australia v India', 'Cricket');
test('a Test session on air never takes the booking of a later session the guide has dropped', async () => {
    rule('sport', 'Cricket'); espn(-60, { ...TEST, state: 'live' });
    guide = [day('two', 24 * 60, 30 * 60)];
    assert.deepEqual(await booked(), ['two 1440']);
    guide = [day('one', -10, 180)];
    assert.deepEqual(await booked(), ['two 1440', 'one -10']);
});

test('a session the viewer said no to holds back only itself, by the time it had', async () => {
    rule('sport', 'Cricket'); espn(-300, { ...TEST, state: 'live' });
    const no = (from, to, original = null) => {
        again();
        const id = sqlite.getDb().prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, program_end_original, pre_buffer_min, post_buffer_min, status, rule_id, created_at)
            VALUES ('Morning', ?, 'pos_two', 'two', 'two', ?, ?, ?, 0, 0, 'cancelled', 99, 1)`).run(source.id, NOW + from * M, NOW + to * M, original === null ? null : NOW + original * M).lastInsertRowid;
        sqlite.getDb().prepare('INSERT INTO schedule_fixture (schedule_id, game_id) VALUES (?, ?)').run(id, TEST.id);
    };
    guide = [day('one', -10, 180)];
    no(-200, -9); assert.deepEqual(await booked(), ['one -10']);
    no(-200, 100, -10); assert.deepEqual(await booked(), ['one -10']);
    no(-30, 180); assert.deepEqual(await booked(), []);
});

test('a broadcast the viewer cancelled or stopped is not started again by another team rule', async () => {
    espn(-30, { state: 'live' }); guide = [listing('one', -40, 90)];
    for (const status of ['cancelled', 'completed']) {
        again(); sqlite.getDb().exec('DELETE FROM recording_rules');
        rule('sport', 'EPL'); assert.deepEqual(await booked(), ['one -40']);
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET status = ?').run(status);
        rule('team', 'Arsenal', { sport: 'Football' });
        assert.deepEqual(await booked(), [], status);
    }
    rule('game', 'Arsenal v Chelsea', { game: ID }); // asked for by itself
    assert.deepEqual(await booked(), ['one -40']);
});
