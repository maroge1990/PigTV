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
<<<<<<< HEAD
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
    for (const t of ['schedule_joined', 'recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sport_games']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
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

// What is still to come is booked as if nothing were on air: every way of weighing the two lost a recording PigTV made before.
test('one still to start is always taken, however little of the game it has, and keeps its booking', async () => {
    rule('team', 'Arsenal', { sport: 'Football' });
    for (const start of [20, -20]) for (const later of [[20, 140], [60, 140], [15, 175], [35, 24 * 60], [21, 28]]) {
        again(); sqlite.getDb().exec('DELETE FROM sport_games'); espn(start, { state: start < 0 ? 'live' : 'scheduled' });
        guide = [listing('one', -50, 140), listing('two', ...later)];
        assert.deepEqual(await booked(), [`two ${later[0]}`], `${start}: ${later}`);
        guide = [listing('one', -50, 140)]; // the guide drops it: its booking is not moved to the one on air
        assert.deepEqual(await booked(), [`two ${later[0]}`], `${start}: ${later}, then dropped`);
    }
});

test('a game being played is joined, until ESPN says it is over or off', async () => {
    rule('team', 'Arsenal', { sport: 'Football' });
    guide = [listing('one', -40, 90)];
    for (const [state, settled, found] of [['live', true, 1], ['break', true, 1], ['scheduled', true, 1], ['live', false, 0], ['scheduled', false, 0], ['finished', true, 0], ['postponed', true, 0]]) {
        again(); sqlite.getDb().exec('DELETE FROM sport_games');
        espn(-30, { state, settled });
        assert.equal((await booked()).length, found, `${state} ${settled}`);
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
    assert.deepEqual(await booked(), ['two -1'], 'nor when both are on air');
    again(); espn(-135, { state: 'live' }); guide = [listing('one', -145, 16 * 60)];
    assert.deepEqual(await booked(), ['one -145'], 'with no other, the block is taken');
});

test('of several on air, the one with the most of the game left', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(-30, { state: 'live' });
    guide = [listing('one', -35, 20), listing('two', -60, 90)];
    assert.deepEqual(await booked(), ['two -60']);
    // Codex on 4.21.0: the whole match with its studio, over three hours, was taken for a channel's block, and a part of it recorded
    again(); espn(-20, { state: 'live' }); guide = [listing('one', -50, 135), listing('two', -20, 15)];
    assert.deepEqual(await booked(), ['one -50']);
    again(); guide = [listing('one', -50, 135), listing('two', -25, 105)]; // both have all of it: the one with less after it
    assert.deepEqual(await booked(), ['two -25']);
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

const again = () => sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits; DELETE FROM schedule_fixture; DELETE FROM schedule_rule_made');
const active = () => sqlite.getDb().prepare("SELECT * FROM scheduled_recordings WHERE status = 'scheduled' ORDER BY id").all();

test('a programme that ends as the game gets going is not its broadcast, though no other is listed yet', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); espn(5);
    guide = [listing('one', -10, 10)];
    assert.deepEqual(await booked(), []);
    guide = [listing('one', -10, 10), listing('two', 25, 145)];
    assert.deepEqual(await booked(), ['two 25']);
});

for (const [league, id, title, name, start, session] of [['PGA Tour', 'espn:golf/pga:4', 'The Sentry', 'Golf: The Sentry', -2 * 24 * 60], ['Grand Slams', 'espn:tennis/atp:5', 'Australian Open', 'Tennis: Australian Open', -2 * 24 * 60],
    ['UFC', 'espn:mma/ufc:6', 'UFC 400', 'UFC 400', -10], ['F1', 'espn:racing/f1:9', 'Italian Grand Prix', 'Formula 1: Italian Grand Prix - Race', -10, 'Race']])
    test(`${league}: what is on air is recorded only where nothing still to come overlaps it, in one event or two`, async () => {
        const put = (one, two, merged) => { const a = listing('one', ...one, name, league), b = listing('two', ...two, name, league);
            guide = merged ? [{ ...a, end: b.end, channels: [a, b].map(e => ({ ...e.channels[0], start: e.start, end: e.end })) }] : [a, b]; };
        rule('sport', league); espn(start, { id, league, sides: [], title, session: session ?? null, state: 'live' });
        sqlite.getDb().prepare("UPDATE sport_games SET data = json_set(data, '$.end', ?)").run(NOW + 2 * 24 * H);
        for (const [one, two] of [[[-30, 30], [24, 324]], [[-30, 150], [70, 400]], [[-30, 150], [60, 21 * 60]]]) for (const merged of [true, false]) {
            again(); put(one, two, merged);
            assert.deepEqual(await booked(), [`two ${two[0]}`], `${one} or ${two}`);
        }
        again(); put([-30, 60], [70, 240], false); // a session now, the next one after it
        assert.deepEqual(await booked(), ['two 70', 'one -30']);
        assert.deepEqual(await booked(), ['two 70', 'one -30']);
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
    // Codex on 4.21.0: from the guide on one channel, and the rule recorded it on the other that shows it
    again(); guide = [listing('one', -40, 90), listing('two', -30, 100, 'Arsenal vs Chelsea')];
    await engine.cancelScheduled((await byHand(-40, 90, null)).id, { byViewer: true });
    assert.deepEqual(await booked(), []);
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
    const settings = db.settings.get;
    let asked = 0; // booked by hand and cancelled between the rule's look and its booking
    db.settings.get = async (...a) => { if (!asked++) await engine.cancelScheduled((await byHand(-40, 90)).id, { byViewer: true }); return settings(...a); };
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

test('a broadcast the viewer cancelled or stopped is not started again by another rule', async () => {
    espn(-30, { state: 'live' }); guide = [listing('one', -40, 90)];
    for (const status of ['cancelled', 'completed']) {
        again(); sqlite.getDb().exec('DELETE FROM recording_rules');
        rule('sport', 'EPL'); assert.deepEqual(await booked(), ['one -40']);
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET status = ?').run(status);
        rule('team', 'Arsenal', { sport: 'Football' });
        assert.deepEqual(await booked(), [], status);
    }
    rule('game', 'Arsenal v Chelsea', { game: ID });
    assert.deepEqual(await booked(), []);
});

// The rule every review case came down to: never worse than before, when nothing on air was ever booked. The same guide twice: once
// with a viewer's no to everything on air, so that no rule may join it (and which no other choice of a rule sees), once without.
test('what is on air never changes what else is booked, over random guides', async () => {
    const GAMES = [
        ['EPL', { id: ID }, 'Arsenal v Chelsea', ['sport', 'EPL'], ['team', 'Arsenal', { sport: 'Football' }], ['game', 'Arsenal v Chelsea', { game: ID }]],
        ['Cricket', TEST, 'Test Cricket: Australia v India', ['sport', 'Cricket']],
        ['PGA Tour', { id: 'espn:golf/pga:4', sides: [], title: 'The Sentry' }, 'Golf: The Sentry', ['sport', 'PGA Tour']],
        ['F1', { id: 'espn:racing/f1:9', sides: [], title: 'Italian Grand Prix', session: 'Race' }, 'Formula 1: Italian Grand Prix - Race', ['sport', 'F1']]
    ];
    const rows = () => sqlite.getDb().prepare('SELECT channel_name AS ch, program_start - ? AS start, program_end - ? AS end, status, rule_id IS NULL AS free FROM scheduled_recordings ORDER BY created_at, id').all(NOW, NOW);
    let made = 0, joins = 0;
    const run = async (seed, blind) => {
        let x = seed * 2654435761 >>> 0; // the same numbers for both
        const rnd = n => { x = Math.imul(x ^ x >>> 15, x | 1) + 0x6D2B79F5 >>> 0; return ((x ^ x >>> 14) >>> 0) % n; }, of = list => list[rnd(list.length)];
        again(); sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_games');
        const [league, game, title, ...kinds] = GAMES[seed % GAMES.length], start = of([-120, -40, -10, 5, 20, 45, 240]);
        espn(start, { ...game, league, state: start < 0 ? 'live' : 'scheduled' });
        for (const k of rnd(3) ? [of(kinds)] : kinds) rule(...k);
        const airing = channel => { const from = of([-180, -50, -20, -10, -2, 3, 12, 30, 60, 150, 400]) + rnd(4); return listing(channel, from, from + of([10, 25, 60, 120, 180, 330, 900]), title, league); };
        const draw = () => { // each channel's own showings; some overlapping ones are one event, as the server's list has them
            const list = [];
            for (let n = 1 + rnd(4); n > 0; n--) {
                const a = airing(of(['one', 'two'])), last = list.at(-1);
                if (last && rnd(2) && a.start < last.end && last.start < a.end) { last.channels.push({ ...a.channels[0], start: a.start, end: a.end }); last.start = Math.min(last.start, a.start); last.end = Math.max(last.end, a.end); }
                else list.push({ ...a, id: `${a.id}|${n}`, channels: [{ ...a.channels[0], start: a.start, end: a.end }] });
            }
            return list;
        };
        // what an earlier guide left booked (of showings then still to come), and what became of it
        const old = draw(), now = draw(), fate = of(['none', 'scheduled', 'cancelled', 'completed', 'failed']);
        guide = old.map(e => ({ ...e, channels: e.channels.filter(c => c.start > NOW) })).filter(e => e.channels.length);
        if (fate !== 'none') { await booked(); sqlite.getDb().prepare('UPDATE scheduled_recordings SET status = ?').run(fate); }
        sqlite.getDb().exec('UPDATE scheduled_recordings SET created_at = 1');
        guide = now;
        if (blind) for (const c of guide.flatMap(e => e.channels).filter(c => c.start <= NOW)) {
            const id = sqlite.getDb().prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_name, program_start, program_end, status, created_at)
                VALUES ('No', ?, 'pos_no', 'no', ?, ?, 'cancelled', 1)`).run(source.id, c.start, c.end).lastInsertRowid;
            sqlite.getDb().prepare('INSERT INTO schedule_fixture (schedule_id, game_id) VALUES (?, ?)').run(id, game.id);
            sqlite.getDb().prepare('INSERT INTO schedule_viewer_no (schedule_id) VALUES (?)').run(id);
        }
        await booked();
        return rows().filter(s => s.ch !== 'no');
    };
    for (let seed = 1; seed <= 400; seed++) {
        const before = await run(seed, true), after = await run(seed, false);
        assert.deepEqual(after.filter(s => s.start > 0), before, `seed ${seed}`);
        made += before.length; joins += after.length - before.length;
    }
    assert.ok(made > 100 && joins > 25, `${made} booked, ${joins} joined`);
});

// ---- The check on f86213de: over several passes a join cost a recording made before
const scheduled = load('db/recordingsDb.mts').scheduled, schedules = load('services/recordingSchedules.mts');
const holds = async () => new Map(schedules.holds(scheduled.listUpcoming(), await db.settings.get()));
const raceOn = (channel, from, to) => listing(channel, from, to, 'Formula 1: Italian Grand Prix - Race', 'F1');
const RACE = { id: 'espn:racing/f1:9', league: 'F1', sides: [], title: 'Italian Grand Prix', session: 'Race' };

test('a game is joined only while nothing else is recorded or due before its end, one at a time', async () => {
    rule('team', 'Arsenal', { sport: 'Football' });
    guide = [listing('one', -30, 100)]; espn(-20, { state: 'live' });
    const other = (from, to, status, joined) => { const made = scheduled.create({ title: 'Other', description: null, source_id: source.id, channel_item_id: 'pos_two', channel_stable_id: 'two', channel_name: 'other', channel_logo: null,
        program_start: NOW + from * M, program_end: NOW + to * M, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: 1 }, joined); scheduled.setStatus(made.id, status); return made; };
    for (const [from, to, status, joined, found] of [[-60, -5, 'recording', null, 0], [-10, 20, 'waiting', null, 0], [90, 200, 'scheduled', null, 0], [101, 200, 'scheduled', null, 1], [-90, 5, 'completed', null, 1], [-10, 20, 'recording', { cut: false }, 0]]) {
        again(); const { id } = other(from, to, status, joined);
        assert.equal((await booked()).filter(s => s.startsWith('one')).length, found, `${from} to ${to} ${status}`);
        if (!found) { scheduled.setStatus(id, 'completed'); assert.equal((await booked()).filter(s => s.startsWith('one')).length, 1, 'once it is over'); }
    }
    // it is weighed with no other: none waits for it, nor it for any
    again(); await booked(); other(20, 60, 'scheduled');
    assert.equal((await holds()).size, 0);
    // taken back while something else is due, and made again when nothing is
    const way = load('services/recordingMakeWay.mts'), [join, race] = active();
    way.makeWay(NOW, async () => assert.fail('it was not on'), () => {});
    assert.deepEqual([join, race].map(s => scheduled.getById(s.id).status), ['cancelled', 'scheduled']);
    assert.equal((await booked()).filter(s => s.startsWith('one')).length, 0);
    scheduled.setStatus(race.id, 'cancelled');
    assert.equal((await booked()).filter(s => s.startsWith('one')).length, 1);
});

test('a join holds back no showing still to come, unless the viewer cancelled it', async () => {
    const games = [[() => { rule('team', 'Arsenal', { sport: 'Football' }); espn(-20, { state: 'live' }); }, listing('one', -30, 40), listing('two', 30, 140)],
        [() => { rule('sport', 'F1'); espn(-20, { ...RACE, state: 'live' }); }, { ...raceOn('one', -30, 40), id: 'e' }, { ...raceOn('two', 30, 140), id: 'e' }]];
    for (const [make, on, next] of games) for (const became of ['scheduled', 'waiting', 'recording', 'completed', 'failed', 'missed', 'cancelled']) {
        again(); sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_games'); make();
        guide = [on]; assert.deepEqual(await booked(), ['one -30']);
        scheduled.setStatus(active()[0].id, became);
        guide = [next];
        for (const pass of [1, 2]) assert.deepEqual((await booked()).filter(s => s !== 'one -30'), became === 'cancelled' ? [] : ['two 30'], `${became}, pass ${pass}`);
    }
});

// The Opus check of 5ecb9b92: the second rule found the game held and noted nothing, so it booked what the viewer had said no to
test('a join is the booking of every rule that follows its game: cancelled, none of them books a later showing', async () => {
    for (const kinds of [[['sport', 'EPL'], ['team', 'Arsenal', { sport: 'Football' }], ['game', 'Arsenal v Chelsea', { game: ID }]], [['team', 'Arsenal', { sport: 'Football' }], ['sport', 'EPL']]]) {
        again(); sqlite.getDb().exec('DELETE FROM recording_rules'); espn(-20, { state: 'live' }); for (const k of kinds) rule(...k);
        guide = [listing('one', -30, 40)]; assert.deepEqual(await booked(), ['one -30']);
        await engine.cancelScheduled(active()[0].id, { byViewer: true });
        guide = [listing('two', 30, 140)]; assert.deepEqual(await booked(), []);
    }
    again(); sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_games'); espn(-20, { ...RACE, state: 'live' }); rule('sport', 'F1'); rule('sport', 'Formula 1');
    guide = [{ ...raceOn('one', -30, 40), id: 'e' }]; assert.deepEqual(await booked(), ['one -30']);
    await engine.cancelScheduled(active()[0].id, { byViewer: true });
    guide = [{ ...raceOn('two', 30, 140), id: 'e' }]; assert.deepEqual(await booked(), []);
});

// Codex on 4.22.0: the viewer's word came after the first rule noted the join and before the others did
test('a join cancelled before every rule has noted it holds back their later showing all the same, but not a rule made since', async () => {
    const team = ['team', 'Arsenal', { sport: 'Football' }], race = { ...RACE, state: 'live' };
    for (const [first, second, on, next, facts] of [[['sport', 'EPL'], team, listing('one', -30, 40), listing('two', 30, 140), { state: 'live' }],
        [['sport', 'F1'], ['sport', 'Formula 1'], { ...raceOn('one', -30, 40), id: 'e' }, { ...raceOn('two', 30, 140), id: 'e' }, race]]) for (const since of [false, true]) {
        again(); sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_games'); espn(-20, facts); rule(...first);
        guide = [on]; assert.deepEqual(await booked(), ['one -30']);
        await engine.cancelScheduled(active()[0].id, { byViewer: true });
        rule(...second); // a rule there all along, that has no word of the join
        if (since) sqlite.getDb().prepare('UPDATE recording_rules SET created_at = ? WHERE id = (SELECT MAX(id) FROM recording_rules)').run(Date.now() + 1000);
        guide = [next]; assert.deepEqual(await booked(), since ? ['two 30'] : []);
    }
    // ... and in the pass itself, as the second rule books
    again(); sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_games'); espn(-20, { state: 'live' }); rule('sport', 'EPL');
    guide = [listing('one', -30, 40)]; await booked(); const [join] = active();
    rule(...team); guide = [listing('two', 30, 140)];
    sqlite.getDb().exec("DELETE FROM recording_rules WHERE kind = 'sport'");
    const settings = db.settings.get; let asked = 0;
    db.settings.get = async (...a) => { if (!asked++) await engine.cancelScheduled(join.id, { byViewer: true }); return settings(...a); };
    try { assert.deepEqual(await booked(), []); } finally { db.settings.get = settings; }
    assert.ok(asked);
});

// Codex on 4.22.1: the rule was older than the cancelled join, however lately its game had been asked for
test('Record pressed again on a game whose join was cancelled is a new ask, of that rule alone and until the next cancel', async () => {
    const start = (...more) => { again(); sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_games'); espn(-20, { state: 'live' }); rule('game', 'Arsenal v Chelsea', { game: ID }); more.forEach(k => rule(...k)); guide = [listing('one', -30, 40)]; };
    const cancel = () => engine.cancelScheduled(active()[0].id, { byViewer: true }), press = () => { const r = rules.create({ kind: 'game', gameId: ID }); assert.equal(r.existing, true, r.error); }, wait = () => new Promise(r => setTimeout(r, 5));
    const later = async () => { guide = [listing('two', 30, 140)]; return booked(); };
    start(); assert.deepEqual(await booked(), ['one -30']); await cancel(); await wait(); press();
    assert.deepEqual(await later(), ['two 30']);
    start(); await booked(); await wait(); press(); await wait(); await cancel(); // asked first, cancelled after
    assert.deepEqual(await later(), []);
    start(['sport', 'EPL']); await booked(); await cancel(); await wait(); press();
    sqlite.getDb().exec("UPDATE recording_rules SET enabled = 0 WHERE kind = 'game'; DELETE FROM recording_rule_hits WHERE rule_id = (SELECT id FROM recording_rules WHERE kind = 'sport')");
    assert.deepEqual(await later(), [], 'the other keeps to the cancel');
    // asked for again while the cancelled one is still closing: a pass then does not undo it
    start(['sport', 'EPL']); await booked(); const [join] = active();
    scheduled.setCancelling(join.id, true); scheduled.setViewerNo(join.id, true); await wait(); press();
    await booked(); scheduled.setStatus(join.id, 'cancelled'); scheduled.setCancelling(join.id, false);
    assert.deepEqual(await later(), ['two 30']);
});

test('one day of a game over several, joined and cancelled, holds back no other day for another rule', async () => {
    rule('game', 'Australia v India', { game: TEST.id }); sqlite.getDb().exec('UPDATE recording_rules SET enabled = 0'); rule('sport', 'Cricket');
    espn(-60, { ...TEST, state: 'live' }); guide = [day('one', -10, 180)];
    assert.deepEqual(await booked(), ['one -10']);
    await engine.cancelScheduled(active()[0].id, { byViewer: true });
    rules.remove(sqlite.getDb().prepare("SELECT id FROM recording_rules WHERE kind = 'sport'").get().id);
    sqlite.getDb().exec('UPDATE recording_rules SET enabled = 1'); guide = [day('two', 24 * 60, 30 * 60)];
    assert.deepEqual(await booked(), ['two 1440']);
});

test('no match is joined once it must be over, and a block is recorded until then', async () => {
    rule('team', 'Arsenal', { sport: 'Football' }); // football: 2 hours, half as much again
    const block = listing('one', -400, 960);
    for (const [start, found] of [[-170, 1], [-181, 0], [-300, 0]]) for (const state of ['live', 'scheduled']) {
        again(); sqlite.getDb().exec('DELETE FROM sport_games'); espn(start, { state });
        guide = [block]; assert.equal((await booked()).length, found, `${start} ${state}`);
        guide = [listing('one', start, 120)]; if (!found) assert.deepEqual(await booked(), [], 'nor its own listing');
        if (found) assert.equal(active()[0].program_end, NOW + (start + 180) * M);
    }
    // ... and the guide does not move that end to the block's
    again(); sqlite.getDb().exec('DELETE FROM sport_games'); espn(-10, { state: 'live' }); guide = [block]; await booked();
    const end = load('services/recordingGuideEnd.mts'), d = sqlite.getDb();
    d.prepare("UPDATE playlist_items SET tvg_id = 'one' WHERE item_id = 'pos_one'").run();
    d.prepare("INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES ('one', ?, ?, ?, 'Arsenal v Chelsea', '[]', 0, NULL)").run(source.id, block.start, block.end);
    assert.deepEqual(end.apply({ now: NOW }), []);
    d.exec('DELETE FROM schedule_joined'); assert.equal(end.apply({ now: NOW }).length, 1, 'any other follows it');
    d.exec('DELETE FROM epg_programs');
});

test('a match the viewer stopped on one channel is not joined on another, however little of it they share', async () => {
    espn(-30, { state: 'live' }); rule('team', 'Arsenal', { sport: 'Football' }); guide = [listing('two', -20, 130)];
    await engine.cancelScheduled((await byHand(-90, 30)).id, { byViewer: true });
    assert.deepEqual(await booked(), []);
});

test('a join the viewer then asks for is theirs', async () => {
    espn(-30, { state: 'live' }); rule('team', 'Arsenal', { sport: 'Football' }); guide = [listing('one', -40, 90)]; await booked();
    const [join] = active(); assert.equal(scheduled.isJoin(join.id), true);
    assert.equal((await byHand(-40, 90)).id, join.id);
    assert.equal(scheduled.isJoin(join.id), false);
});

test('... with the minutes after the end they asked for, and never fewer than it had', async () => {
    espn(-30, { state: 'live' }); rule('team', 'Arsenal', { sport: 'Football' }); guide = [listing('one', -40, 90)];
    for (const [had, asked, gets] of [[0, 25, 25], [30, 10, 30]]) {
        again(); sqlite.getDb().prepare('UPDATE recording_rules SET post_buffer_min = ?').run(had); await booked();
        const [join] = active();
        const got = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_one', title: join.title, programStart: join.program_start, programEnd: join.program_end, postBufferMin: asked });
        assert.deepEqual([got.id, got.post_buffer_min, scheduled.getById(join.id).post_buffer_min], [join.id, gets, gets]);
    }
});

// Many passes and one connection, the guide changing between them: whatever was recorded before is recorded just the same, from and
// to the same minute. The engine is a simple one here (recording-join-gives-way.test.js has the real one): who waits is the server's own word.
test('over many passes with one connection, no join costs a recording made before', async () => {
    const way = load('services/recordingMakeWay.mts');
    let made = 0, joined = 0;
    const run = async (seed, blind) => {
        let x = seed * 2654435761 >>> 0;
        const rnd = n => { x = Math.imul(x ^ x >>> 15, x | 1) + 0x6D2B79F5 >>> 0; return ((x ^ x >>> 14) >>> 0) % n; }, of = list => list[rnd(list.length)];
        sqlite.getDb().exec('DELETE FROM schedule_viewer_no'); again(); sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_games');
        const kinds = [[{ id: ID, league: 'EPL' }, 'Arsenal v Chelsea', ['team', 'Arsenal', { sport: 'Football' }]], [RACE, 'Formula 1: Italian Grand Prix - Race', ['sport', 'F1']],
            [{ ...TEST }, 'Test Cricket: Australia v India', ['sport', 'Cricket']]].map(k => ({ k, at: rnd(1000) })).sort((a, b) => a.at - b.at).slice(0, 2).map(e => e.k);
        const all = [], states = [];
        for (const [game, title, r] of kinds) {
            rule(...r);
            const start = of([-60, -20, 10, 60, 120]);
            states.push(t => espn(start, { ...game, state: t >= start ? 'live' : 'scheduled' }));
            for (let n = 1 + rnd(3); n > 0; n--) {
                const from = start + of([-40, -30, -10, 0, 20, 45, 90]) + rnd(5), channel = of(['one', 'two']);
                all.push({ from: of([-999, -999, 15, 30, 60, 90]), until: of([999, 999, 999, 45, 75]), ev: { ...listing(channel, from, from + of([30, 60, 120, 180, 400, 900]), title, game.league), id: `${title}|${n}` } });
            }
            if (blind) {
                const id = sqlite.getDb().prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_name, program_start, program_end, status, created_at)
                    VALUES ('No', ?, 'pos_no', 'no', ?, ?, 'cancelled', 1)`).run(source.id, NOW - 9999 * M, NOW + 9999 * M).lastInsertRowid;
                sqlite.getDb().prepare('INSERT INTO schedule_fixture (schedule_id, game_id) VALUES (?, ?)').run(id, game.id);
                scheduled.setViewerNo(id, true);
            }
        }
        const fails = rnd(4) === 0, began = new Map(), ended = new Map(), wasJoin = new Set();
        const channelOf = s => s.channel_stable_id, over = (s, t, status) => { scheduled.setStatus(s.id, status); ended.set(s.id, t); };
        for (let t = 0; t <= 360; t += 5) {
            const now = NOW + t * M, floor = s => s.program_end + s.post_buffer_min * M;
            if (t % 15 === 0) { for (const s of states) s(t); guide = all.filter(e => e.from <= t && t < e.until && e.ev.end > now).map(e => e.ev); await rules.evaluate({ now, fresh: true }); }
            const rows = () => scheduled.listUpcoming(), running = () => rows().filter(s => s.status === 'recording'), joins = scheduled.joins();
            for (const id of joins) wasJoin.add(id);
            for (const s of running()) if (floor(s) <= now) over(s, t, 'completed');
            way.makeWay(now, async id => over({ id }, t, 'completed'), () => {});
            const held = new Map(schedules.holds(rows(), db.settings.getSync()));
            for (const s of scheduled.findDueToStart(now)) {
                if (held.has(s.id)) { scheduled.setStatus(s.id, 'waiting', { clash_winner: held.get(s.id)[0] }); continue; }
                if (running().some(r => channelOf(r) !== channelOf(s))) { scheduled.setStatus(s.id, 'waiting'); continue; }
                scheduled.setStatus(s.id, 'recording', { clash_winner: null }); began.set(s.id, t);
                if (fails && joins.has(s.id)) over(s, t, 'failed');
            }
            for (const s of scheduled.findMissed(now)) scheduled.setStatus(s.id, 'missed');
        }
        return [...began].map(([id, t]) => { const s = scheduled.getById(id); return { join: wasJoin.has(id), is: `${s.title} on ${s.channel_name}: ${t} to ${ended.get(id) ?? 'the end'}` }; });
    };
    for (let seed = 1; seed <= 40; seed++) {
        const before = await run(seed, true), after = await run(seed, false);
        assert.deepEqual(after.filter(s => !s.join).map(s => s.is).sort(), before.map(s => s.is).sort(), `seed ${seed}`);
        made += before.length; joined += after.filter(s => s.join).length;
    }
    assert.ok(made > 25 && joined > 8, `${made} recorded, ${joined} joined`);
||||||| parent of 18ce2df9 (A record rule records a broadcast already on air, from that moment until its game ends)
=======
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
>>>>>>> 18ce2df9 (A record rule records a broadcast already on air, from that moment until its game ends)
});
