const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// #458 (Mark, 22 Dec 2026: "ESPN should initiate when a game is, and who is playing, it is far more reliable than the tv
// guide by itself"): "Record every game" of a competition (a `sport` rule) records the official fixtures' games; the guide
// only says where they air. Setup as recording-rules-events.test.js: the real rules and engine, the guide's events and the
// collector's games given.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-rule-fixtures-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const dashboard = load('services/sportsDashboard.mts');
const rules = load('services/recordingRules.mts');
const { initSchema } = load('db/recordingsDb.mts');

const H = 3600000, NOW = Date.now();
let source, events = [], stamp = NOW - 60000;
const realLog = console.log;

before(async () => {
    console.log = () => {};
    initSchema();
    dashboard.store(); // its tables
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    const item = sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, stream_url)
        VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, 'http://provider.invalid/1.ts')`);
    item.run(`${source.id}:pos_1`, source.id, 'pos_1', 'One', 1, 'one');
    item.run(`${source.id}:pos_2`, source.id, 'pos_2', 'Two', 2, 'two');
    const guide = load('services/sportsEvents.mts').stubs;
    guide.eventsFor = guide.dvrEvents = async () => ({ events });
});
beforeEach(() => {
    const d = sqlite.getDb();
    for (const t of ['recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sports_dashboard_catalog', 'sports_score_history', 'sport_games', 'sport_season_reads', 'sports_dashboard_coverage', 'schedule_fixture', 'rule_leagues']) d.prepare(`DELETE FROM ${t}`).run();
    events = [];
    for (const league of ['AFL', 'Cricket', 'NRL', 'EPL', 'BBL', 'NFL', 'MLB']) read(league);
});
/** The collector has read a league's days ahead. */
const read = (league) => dashboard.store().putCoverage(league, { from: NOW - 36 * H, to: NOW + 400 * H, at: NOW - 1000, listed: [], teams: [] });
after(() => {
    console.log = realLog;
    try { sqlite.getDb().close(); } catch { /* closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
/** The collector reads a game (again, moved or with a new state). */
const fixture = (id, start, a, b, { state = 'scheduled', league = 'AFL', format = null, end = null } = {}) => dashboard.store().ingestBatch([{ observedAt: stamp += 1000, asked: dashboard.store().nextRead(), game: { id, league, start, end,
    title: `${a} v ${b}`, session: null, circuit: null, format, competitors: [side(a), side(b)],
    snapshot: { state, progress: {}, scores: null, situation: null } } }]);
const listing = (title, start, { league = 'AFL', channel = 'one', hours = 3 } = {}) => ({ id: `${title}@${start}@${channel}`, kind: 'event', title, aliases: [], league, start, end: start + hours * H,
    channels: [{ sourceId: source.id, id: channel === 'one' ? 'pos_1' : 'pos_2', stableId: channel, name: channel }] });
const AFL = 'espn:australian-football/afl:1';
const every = (match = 'AFL') => rules.create({ kind: 'sport', match }).rule;
const booked = (id) => sqlite.getDb().prepare("SELECT * FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting') ORDER BY program_start").all(id);
const starts = (id) => booked(id).map(s => s.program_start);

test('a listing no fixture has (a replay marked live, a show) is not recorded; the fixture\'s game is, and is linked to it', async () => {
    const r = every();
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Sydney v Richmond', NOW + 20 * H), listing('AFL: The Grand Final', NOW + 40 * H), listing('AFL: Collingwood v Carlton', NOW + 29.5 * H)];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.title, s.program_start, s.sport_game_id]), [['AFL: Collingwood v Carlton', NOW + 29.5 * H, AFL]]);
    assert.deepEqual(await rules.evaluate({ now: NOW + H, fresh: true }), [], 'once');
});

// #594: a listing that names the clubs and no competition may be of their men's or their women's game
const EPL = 'espn:soccer/eng.1:594', WSL = 'espn:soccer/eng.w.1:594', CLUBS = 'Arsenal v Chelsea';
const clubs = (men, women) => { fixture(EPL, NOW + men * H, 'Arsenal', 'Chelsea', { league: 'EPL' }); fixture(WSL, NOW + women * H, 'Arsenal', 'Chelsea', { league: 'WSL' }); };
const named = (at, { name, league = 'Sport', channel = 'one' } = {}) => { const e = listing(CLUBS, NOW + at * H, { league, channel, hours: 2 }); return { ...e, channels: e.channels.map(c => ({ ...c, name: name ?? c.name })) }; };
const RULES = { game: id => ({ id: Number(sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, game_id, enabled, created_at) VALUES ('game', ?, ?, 1, 1)").run(CLUBS, id).lastInsertRowid) }), sport: id => every(id === EPL ? 'EPL' : 'WSL') };

for (const kind of ['game', 'sport']) for (const league of ['Sport', 'EPL']) test(`#594: a men's ${kind} rule never books the women's game of the same clubs, nor misses its own (the guide says ${league})`, async () => {
    const r = RULES[kind](EPL);
    clubs(30, 31);
    events = [named(31, { league }), named(30, { league, channel: 'two' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.channel_stable_id, s.program_start]), [['two', NOW + 30 * H]], 'each starts with one of the games');
    sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
    events = [named(31, { league })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [], 'the women\'s alone');
});

test('#594: the times do not settle it: the channel\'s name does, never one that names both competitions', async () => {
    const r = RULES.game(EPL);
    clubs(30, 30);
    for (const [name, want] of [['Sky WSL', []], ['Premier League 1', ['one']], ['EPL / WSL', ['one']], ['Sky 1', ['one']]]) {
        sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
        events = [named(29.75, { name })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id).map(s => s.channel_stable_id), want, name);
    }
    sqlite.getDb().exec('DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
    events = [named(30, { name: 'Sky 1' }), named(29.5, { name: 'Premier League 1', channel: 'two' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => s.channel_stable_id), ['two'], 'one that is surely its own before a doubtful one');
});

test('#594: a listing that starts with the women\'s game and runs on through the men\'s is booked for it, and stays so', async () => {
    for (const kind of ['game', 'sport']) for (const [women, from, hours, name] of [[29, 29, 3.5], [29.5, 29.5, 2.5], [29, 28.9, 3.6, 'Sky WSL']]) {
        for (const t of ['scheduled_recordings', 'recording_rule_hits', 'recording_rules', 'sport_games']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
        const r = RULES[kind](EPL), e = named(from, { league: 'EPL', name });
        events = [{ ...e, end: e.start + hours * H }];
        clubs(30, women);
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [NOW + from * H], `${kind} ${women}`);
        await rules.evaluate({ now: NOW + (from - 0.5) * H, fresh: true });
        assert.deepEqual(starts(r.id), [NOW + from * H], `${kind} ${women}: in its last hour`);
    }
});

test('#594: the women\'s game first, on a listing that starts a few minutes early on a men\'s channel, is booked for theirs', async () => {
    const r = RULES.sport(WSL);
    clubs(30, 29);
    const e = named(28.9, { league: 'WSL', name: 'Premier League 1' });
    events = [{ ...e, end: NOW + 31 * H }];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 28.9 * H]);
});

test('#594: a booking an older build made on the women\'s listing gives way to the men\'s own, or is cancelled in its last hour', async () => {
    for (const kind of ['game', 'sport']) {
        for (const t of ['scheduled_recordings', 'recording_rule_hits', 'recording_rules', 'sport_games']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
        const r = RULES[kind](EPL);
        fixture(EPL, NOW + 30 * H, 'Arsenal', 'Chelsea', { league: 'EPL' }); // the women's fixture not known yet: as an older build read it
        events = [named(31)];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [NOW + 31 * H]);
        clubs(30, 31);
        await rules.evaluate({ now: NOW + H, fresh: true });
        assert.deepEqual(starts(r.id), [NOW + 31 * H], 'kept while ESPN may correct itself');
        const [was] = booked(r.id);
        events = [named(31), named(30, { channel: 'two' })];
        await rules.evaluate({ now: NOW + 2 * H, fresh: true });
        assert.deepEqual(booked(r.id).map(s => [s.channel_stable_id, s.program_start]), [['two', NOW + 30 * H]], `${kind}: its own listing came`);
        sqlite.getDb().prepare('DELETE FROM scheduled_recordings WHERE id <> ?').run(was.id);
        sqlite.getDb().exec("UPDATE scheduled_recordings SET status = 'scheduled'");
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET rule_id = ?').run(r.id);
        sqlite.getDb().prepare('INSERT OR REPLACE INTO schedule_rule_made (schedule_id, rule_id, changed) VALUES (?, ?, 0)').run(was.id, r.id);
        events = [named(31)];
        await rules.evaluate({ now: NOW + 30.5 * H, fresh: true });
        assert.deepEqual(starts(r.id), [], `${kind}: none came`);
    }
});

test('#502: a booking of a later showing goes in its last hour once ESPN has said twice that the match is over; not on one word, nor without ESPN, nor one a viewer chose', async () => {
    const at = NOW + 40 * H, say = state => fixture(AFL, at, 'Collingwood', 'Carlton', { state }), late = at + 3 * H;
    const other = () => sqlite.getDb().prepare("INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_name, program_start, program_end, status, created_at, sport_game_id) VALUES ('Own', ?, 'pos_2', 'Two', ?, ?, 'completed', 1, ?)").run(source.id, at, at + 3 * H, AFL);
    const run = sql => sqlite.getDb().exec(sql), OWN = "(SELECT id FROM scheduled_recordings WHERE title = 'Own')", began = (ms, hours = 3, status = 'completed') => run(`INSERT INTO recordings (scheduled_id, title, file_path, started_at, duration_sec, status) VALUES (${OWN}, 'Own', '/x', ${ms}, ${hours * 3600}, '${status}')`);
    const start = async (from = late) => {
        for (const t of ['scheduled_recordings', 'recordings', 'recording_rule_hits', 'recording_rules', 'sport_games', 'sports_dashboard_catalog', 'sports_score_history']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
        const r = every(); say('scheduled'); events = [listing('AFL: Collingwood v Carlton', from)];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.equal(booked(r.id).length, 1);
        other(); began(at - H / 4);
        return r;
    };
    const over = () => { say('finished'); stamp += 700e3; say('finished'); };
    stamp = at + 2.5 * H; // seen over then, not at its start
    let r = await start();
    say('finished'); rules.checkOffGames(late - 0.5 * H);
    assert.equal(booked(r.id).length, 1, 'said once');
    stamp += 700e3; say('finished'); rules.checkOffGames(late - 3 * H);
    assert.equal(booked(r.id).length, 1, 'hours before');
    const [s] = booked(r.id);
    assert.equal(rules.offBooking(s), true, 'nor started');
    rules.checkOffGames(late - 0.5 * H);
    assert.deepEqual(starts(r.id), []);
    r = await start(at - 0.25 * H); over(); rules.checkOffGames(at);
    assert.equal(booked(r.id).length, 1, 'the game\'s own listing');
    r = await start(); rules.checkOffGames(late - 0.5 * H); // ESPN not heard again
    assert.equal(booked(r.id).length, 1, 'nothing said');
    r = await start(); load('db/recordingsDb.mts').scheduled.choose(booked(r.id)[0].id); over(); rules.checkOffGames(late - 0.5 * H);
    assert.equal(booked(r.id).length, 1, 'chosen');
    r = await start(); over(); sqlite.getDb().exec("UPDATE scheduled_recordings SET status = 'failed' WHERE title = 'Own'"); rules.checkOffGames(late - 0.5 * H);
    assert.equal(booked(r.id).length, 1, 'a delayed broadcast, with no other recording of it');
    const only = (...parts) => () => { run('DELETE FROM recordings'); parts.forEach(p => p()); }, own = set => run(`UPDATE scheduled_recordings SET ${set} WHERE title = 'Own'`);
    for (const [part, left, why] of [[() => run(`INSERT INTO schedule_joined (schedule_id) VALUES (${OWN})`), 1, 'joined under way'],
        [() => own("error = 'Stopped early: free space in appdata ran low'"), 1, 'out of room'], [() => own("error = 'Stopped early: the provider stream was needed for live viewing.'"), 1, 'a viewer took its stream'],
        [() => own("status = 'recording'"), 1, 'still under way'], [() => run('UPDATE recordings SET is_partial = 1'), 1, 'a gap in it'], [only(), 1, 'its file deleted: what it held is not known'],
        [only(() => began(at + H)), 1, 'its second half'], [only(() => began(at + H / 4)), 1, 'without its start'], [only(() => began(at, 0.4)), 1, 'its first 24 minutes'], [only(() => began(at, 3, 'failed')), 1, 'its file lost'],
        [only(() => began(at - H / 4, 1.5), () => began(at + 1.3 * H, 1.6)), 0, 'all of it, in two parts'], [() => {}, 0, 'all of it']]) {
        r = await start(); part(); over(); rules.checkOffGames(late - 0.5 * H);
        assert.equal(booked(r.id).length, left, why);
    }
});

test('#502: a later showing in one event with the match is not booked and cancelled in turn', async () => {
    const at = NOW - 4 * H, say = () => fixture(AFL, at, 'Collingwood', 'Carlton', { state: 'finished' });
    stamp = NOW - 1.5 * H; say(); stamp += 700e3; say();
    const a = listing('AFL: Collingwood v Carlton', at, { hours: 4.5 }), b = { ...listing('AFL: Collingwood v Carlton', at + 4.4 * H, { channel: 'two' }).channels[0], start: at + 4.4 * H, end: at + 7 * H };
    events = [{ ...a, end: b.end, channels: [{ ...a.channels[0], start: a.start, end: a.end }, b] }];
    every(); await rules.evaluate({ now: NOW, fresh: true });
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM scheduled_recordings').get().n, 0);
});

test('a repeat of the same game later is not a second recording', async () => {
    const r = every();
    fixture(AFL, NOW + 2 * H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', NOW + 2 * H), listing('AFL: Collingwood v Carlton', NOW + 3 * H, { channel: 'two' }), listing('AFL: Collingwood v Carlton', NOW + 26 * H)];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 2 * H]);
});

test('the fixtures unreachable: a game read before the outage is still recorded, and a booking made is kept', async () => {
    const r = every();
    fixture(AFL, NOW + 60 * H, 'Collingwood', 'Carlton');
    // nothing more is read; the guide lists the game two days later
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), []);
    events = [listing('AFL: Collingwood v Carlton', NOW + 60 * H)];
    await rules.evaluate({ now: NOW + 50 * H, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 60 * H]);
    // even with the game gone from what the server holds, no booking is cancelled for it
    sqlite.getDb().prepare('DELETE FROM sports_dashboard_catalog').run();
    await rules.evaluate({ now: NOW + 51 * H, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 60 * H]);
});

test('a game that is moved: with no new listing its booking goes in the last hour before it, and the game is booked once there is one', async () => {
    const r = every();
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', NOW + 30 * H)];
    await rules.evaluate({ now: NOW, fresh: true });
    fixture(AFL, NOW + 50 * H, 'Collingwood', 'Carlton');
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 30 * H], 'the guide has not moved it yet');
    await rules.evaluate({ now: NOW + 29.5 * H, fresh: true });
    assert.deepEqual(starts(r.id), [], 'nor by now');
    events = [listing('AFL: Collingwood v Carlton', NOW + 50 * H)];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 50 * H], 'booked again, there');
    fixture(AFL, NOW + 50 * H, 'Collingwood', 'Carlton', { state: 'postponed' });
    rules.checkOffGames(NOW);
    assert.deepEqual(starts(r.id), [], 'postponed: cancelled');
});

test('a fixture with a placeholder time takes no listing; once its time is known the game is recorded', async () => {
    const r = every();
    events = [listing('AFL: Collingwood v Carlton', NOW + 30 * H)];
    fixture(AFL, NOW + 60 * H, 'Collingwood', 'Carlton');
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), []);
    fixture(AFL, NOW + 30 * H + 600000, 'Collingwood', 'Carlton');
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 30 * H]);
});

test('a Test: every day still to play is recorded, and nothing once it is over', async () => {
    const r = older('Australia');
    const test1 = { league: 'Cricket', format: 'test', end: NOW + 60 * H };
    fixture('espn:cricket/1:1', NOW - 40 * H, 'Australia', 'New Zealand', { ...test1, state: 'live' });
    events = [listing('Cricket: Australia v New Zealand', NOW + 8 * H, { league: 'Cricket', hours: 7 }), listing('Cricket: Australia v New Zealand', NOW + 32 * H, { league: 'Cricket', hours: 7 })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [NOW + 8 * H, NOW + 32 * H]);
    sqlite.getDb().prepare('DELETE FROM recording_rule_hits').run();
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    fixture('espn:cricket/1:1', NOW - 40 * H, 'Australia', 'New Zealand', { ...test1, state: 'finished' });
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [], 'a repeat of a finished Test');
});

test('a match ESPN lists under two series is one game: recorded once', async () => {
    const r = every('Cricket');
    const t20 = { league: 'Cricket', format: 't20' };
    fixture('espn:cricket/11:7', NOW + 20 * H, 'Thailand', 'Philippines', t20);
    fixture('espn:cricket/12:7', NOW + 20 * H, 'Thailand', 'Philippines', t20);
    events = [listing('Cricket: Thailand v Philippines', NOW + 20 * H, { league: 'Cricket' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => s.sport_game_id), ['espn:cricket/11:7']);
    assert.deepEqual(await rules.evaluate({ now: NOW, fresh: true }), []);
});

test('upgrade: a game the viewer cancelled when rules went by the guide\'s listing stays cancelled, and one booked then is not booked twice', async () => {
    const r = every();
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    fixture('espn:australian-football/afl:2', NOW + 50 * H, 'Essendon', 'Richmond');
    events = [listing('AFL: Collingwood v Carlton', NOW + 30 * H), listing('AFL: Essendon v Richmond', NOW + 50 * H)];
    const old = sqlite.getDb().prepare(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, rule_id, created_at)
        VALUES (?, ?, 'pos_1', 'one', 'One', ?, ?, ?, ?, ?)`);
    for (const [ev, status] of [[events[0], 'cancelled'], [events[1], 'scheduled']]) {
        const id = old.run(ev.title, source.id, ev.start, ev.end, status, r.id, NOW).lastInsertRowid;
        sqlite.getDb().prepare('INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, ?)').run(r.id, `event:${ev.id}`, id, NOW);
    }
    assert.deepEqual(await rules.evaluate({ now: NOW, fresh: true }), []);
    assert.deepEqual(starts(r.id), [NOW + 50 * H]);
    assert.equal(booked(r.id)[0].sport_game_id, 'espn:australian-football/afl:2', 'linked, so it stops with its game');
    assert.deepEqual(await rules.evaluate({ now: NOW, fresh: true }), []);
});

const booking = async (match, list, at = NOW) => { const r = every(match); events = list; await rules.evaluate({ now: at, fresh: true }); return booked(r.id).map(s => s.title); };

/** A rule made before 4.4.0, when any words were taken. */
const older = (match) => rules.get(sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', ?, 1, 1)").run(match).lastInsertRowid);
const needed = () => load('services/sportsFixtures.mts').neededLeagues();

// Mark, 23 Dec 2026: "Only supported sports"
test('a rule for something PigTV has no fixtures for is refused, and an older one records nothing and says so', async () => {
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    for (const match of ['Darts', 'NBA G League', 'NBA G League: Westchester Knicks', 'Grand Final', 'Broncos', 'Woods'])
        assert.match(rules.create({ kind: 'sport', match }).error, /^PigTV has no fixtures for ".*", so it can't record its games\. Choose/, match);
    for (const match of ['AFL', 'afl', 'Premier League', 'NRL: Broncos', 'Collingwood', 'collingwood', 'All other cricket']) assert.equal(rules.create({ kind: 'sport', match }).rule?.noFixtures, false, match);
    forget();
    for (const [match, league] of [['Darts', 'Darts'], ['NBA G League', 'NBA G League']]) {
        const r = older(match);
        events = [listing('World Darts Championship', NOW + 20 * H, { league }), listing('NBA G League: Knicks v Legends', NOW + 20 * H, { league, channel: 'two' })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [], match);
        assert.equal(rules.get(r.id).noFixtures, true);
    }
});

test('PIGTV_SPORT_FIXTURES=0: no rule for sport books anything, and a booking made before the switch is kept', async () => {
    const r = every(), t = team('Essendon', 'Australian football'), list = [listing('AFL: Collingwood v Carlton', NOW + 30 * H), listing('AFL: Essendon v Richmond', NOW + 50 * H)];
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    events = list;
    await rules.evaluate({ now: NOW, fresh: true });
    fixture('espn:australian-football/afl:2', NOW + 50 * H, 'Essendon', 'Richmond');
    const g = oneGame('espn:australian-football/afl:2');
    process.env.PIGTV_SPORT_FIXTURES = '0';
    try {
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual([r, t, g].map(x => starts(x.id)), [[NOW + 30 * H], [], []]);
        assert.equal(rules.get(r.id).noFixtures, true);
    } finally { delete process.env.PIGTV_SPORT_FIXTURES; }
});

test('a competition with fixtures is read for its rule though nobody follows it, and stays with them', async () => {
    assert.equal(needed().has('NRL'), false);
    assert.deepEqual(await booking('NRL', [listing('NRL: Broncos v Storm', NOW + 20 * H, { league: 'NRL' })]), [], 'no fixture has it');
    assert.equal(needed().has('NRL'), true);
});

test('a word the fixtures know a team by records its games alone, never a listing without one', async () => {
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    assert.deepEqual(await booking('Collingwood', [listing('Collingwood: The Classic Matches', NOW + 10 * H, { league: 'Sport' }), listing('Super Netball: Collingwood v Giants', NOW + 20 * H, { league: 'Super Netball' }),
        listing('G League: Collingwood v Giants', NOW + 24 * H, { league: 'NBA G League' }), listing('AFL: Collingwood v Carlton', NOW + 30 * H)]), ['AFL: Collingwood v Carlton']);
});

// independent check of the outage rule (medium): the word names no competition, so nothing was ever read for it
test('an older rule for a word: the competition the guide lists it in is read though nobody follows it, and its game is then recorded', async () => {
    const r = older('Broncos'), at = NOW + 20 * H;
    events = [listing('NRL: Broncos v Storm', at, { league: 'NRL' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual([starts(r.id), needed().has('NRL'), rules.recordingLeagues().has('NRL'), rules.get(r.id).noFixtures], [[], true, true, false]);
    fixture('espn:rugby-league/3:1', at, 'Broncos', 'Storm', { league: 'NRL' });
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [at]);
    assert.equal(needed().has('NRL'), true, 'and it stays read');
    rules.update(r.id, { enabled: false });
    assert.equal(needed().has('NRL'), false, 'while the rule is on');
});

// ---- 4.4.0, the first review: a real game is not lost because the guide words it differently ----

const ALIASES = { 'Tottenham Hotspur': ['Tottenham', 'TOT'], 'Manchester United': ['Man United', 'MAN'], Arsenal: ['ARS'], Everton: ['EVE'], 'Sydney Sixers': ['SIX'], 'Melbourne Renegades': ['REN'],
    'Kansas City Chiefs': ['Chiefs', 'KC'], 'Seattle Seahawks': ['Seahawks', 'SEA'], 'New York Yankees': ['Yankees', 'NYY'], 'Boston Red Sox': ['Red Sox', 'BOS'] };
/** One game of `league`, its teams with the names ESPN gives them. */
const real = (n, league, start, a, b, { format = null, end = null, state = 'scheduled' } = {}) => {
    const team = (name) => ({ ...side(name), aliases: [name, ...(ALIASES[name] || [])] });
    dashboard.store().ingest([{ id: `espn:x/${league.toLowerCase()}:${n}`, league, start, end, title: `${a} v ${b}`, session: null, circuit: null, format, competitors: [team(a), team(b)],
        snapshot: { state, progress: {}, scores: null, situation: null } }], stamp += 1000);
};
const T = NOW + 20 * H;
for (const [name, league, fixtures, listed] of [
    ['Spurs', 'EPL', [[T, 'Tottenham Hotspur', 'Arsenal']], [['Premier League: Spurs v Arsenal', T]]],
    ['Man Utd', 'EPL', [[T, 'Manchester United', 'Arsenal'], [T, 'Everton', 'Tottenham Hotspur']], [['Premier League: Man Utd v Arsenal', T]]],
    ['two nicknames', 'BBL', [[T, 'Sydney Sixers', 'Melbourne Renegades', { format: 't20' }]], [['BBL: Sixers v Renegades', T]]],
    ['the days of a Test', 'Cricket', [[T, 'Australia', 'South Africa', { format: 'test', end: T + 104 * H }]], [1, 2, 3].map(d => [`Test Cricket: Australia v South Africa, Day ${d}`, T + (d - 1) * 24 * H])],
    ['a national nickname', 'Cricket', [[T, 'Australia', 'New Zealand', { format: 'test' }]], [['Test Cricket: Australia v Blackcaps', T]]],
    ['96 minutes of pre-game', 'AFL', [[T, 'Collingwood', 'Carlton']], [['AFL: Collingwood v Carlton', T - 1.6 * H]]],
    ['two hours of pre-game', 'AFL', [[T, 'Collingwood', 'Carlton']], [['AFL: Collingwood v Carlton', T - 2 * H]]],
    ['no sides named', 'AFL', [[T, 'Collingwood', 'Carlton']], [['AFL: Grand Final', T - 0.5 * H]]],
    ['a Super Bowl, two hours early', 'NFL', [[T, 'Kansas City Chiefs', 'Seattle Seahawks']], [['Super Bowl LXI: Chiefs v Seahawks', T - 2 * H]]],
    ['a doubleheader ESPN times six minutes apart', 'MLB', [[T, 'New York Yankees', 'Boston Red Sox'], [T + 0.1 * H, 'New York Yankees', 'Boston Red Sox']], [['MLB: Yankees v Red Sox', T], ['MLB: Yankees v Red Sox', T + 3.5 * H]]],
    ['a doubleheader whose second game ESPN has 6.5 h late', 'MLB', [[T, 'New York Yankees', 'Boston Red Sox'], [T + 10 * H, 'New York Yankees', 'Boston Red Sox']], [['MLB: Yankees v Red Sox', T], ['MLB: Yankees v Red Sox', T + 3.5 * H]]]
]) test(`recorded: ${name}`, async () => {
    fixtures.forEach(([start, a, b, more], i) => real(i + 1, league, start, a, b, more));
    const r = every(league);
    events = listed.map(([title, start]) => listing(title, start, { league }));
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), listed.map(([, start]) => start));
    if (league !== 'Cricket') assert.equal(new Set(booked(r.id).map(s => s.sport_game_id)).size, fixtures.length === 1 || league === 'EPL' ? 1 : 2, 'each linked to its game');
    assert.deepEqual(await rules.evaluate({ now: NOW, fresh: true }), [], 'once');
});

test('not taken for a game: other teams, a women\'s side, a show, the same sides next day, a repeat once it is over', async () => {
    real(1, 'EPL', T, 'Tottenham Hotspur', 'Arsenal'); real(2, 'EPL', T, 'Manchester United', 'Everton');
    real(3, 'AFL', NOW - 4 * H, 'Collingwood', 'Carlton', { state: 'live' });
    real(3, 'AFL', NOW - 4 * H, 'Collingwood', 'Carlton', { state: 'finished' });
    dashboard.store().ingest([{ id: 'espn:x/afl:3', league: 'AFL', start: NOW - 4 * H, end: null, title: 'Collingwood v Carlton', session: null, circuit: null, format: null,
        competitors: [side('Collingwood'), side('Carlton')], snapshot: { state: 'finished', progress: {}, scores: null, situation: null } }], stamp += 6 * 60000);
    const said = [], log = console.log;
    console.log = (...a) => said.push(a.join(' '));
    try {
        assert.deepEqual(await booking('EPL', [listing('Premier League: Everton v Arsenal', T, { league: 'EPL' }), listing('Premier League: Spurs v Arsenal [W]', T, { league: 'EPL' }),
            { ...listing('Premier League: Goal Rush', T, { league: 'EPL' }), kind: 'show' }, listing('Premier League: Tottenham v Arsenal', T + 24 * H, { league: 'EPL' })]), []);
        assert.match(said.find(l => /not recorded/.test(l)) || '', /: 3 listing\(s\) not recorded/, 'and the log says so');
        assert.deepEqual(await booking('AFL', [listing('AFL: Collingwood v Carlton', NOW + 2 * H)]), []);
    } finally { console.log = log; }
});

for (const [name, league, fixtures, title] of [
    ['the next final starts three hours later', 'AFL', [[T, 'Collingwood', 'Carlton'], [T + 3 * H, 'Sydney', 'Geelong']], 'AFL: Qualifying Final'],
    ['two ties 15 minutes apart', 'EPL', [[T, 'Tottenham Hotspur', 'Arsenal'], [T + H / 4, 'Manchester United', 'Everton']], 'FA Cup: Quarter-Final'],
    ['a postponed fixture has the same start', 'AFL', [[T, 'Collingwood', 'Carlton'], [T, 'Sydney', 'Geelong', { state: 'postponed' }]], 'AFL: Semi Final']
]) test(`a final listed without its teams is recorded by its listing though ${name}`, async () => {
    fixtures.forEach(([start, a, b, more], i) => real(i + 1, league, start, a, b, more));
    assert.deepEqual(await booking(league, [listing(title, T, { league, hours: 3.5 })]), [title]);
});

test('a repeat over before the game starts never takes it from its own listing, named or not', async () => {
    real(1, 'AFL', T, 'Collingwood', 'Carlton');
    const repeat = listing('AFL: Collingwood v Carlton', T - 6 * H, { channel: 'two' });
    const r = every();
    events = [repeat, listing('AFL: Grand Final', T - H / 2)];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.title, s.sport_game_id]), [['AFL: Grand Final', 'espn:x/afl:1']]);
    real(2, 'AFL', T + H, 'Sydney', 'Geelong'); // and with a second final on, when the listing is linked to neither
    for (const t of ['recording_rule_hits', 'scheduled_recordings']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => s.title), ['AFL: Grand Final']);
});

test('a repeat hours after the start never takes the game from its own listing', async () => {
    real(1, 'AFL', T, 'Collingwood', 'Carlton');
    const r = every();
    events = [listing('AFL: Grand Final', T - H / 2), listing('AFL: Collingwood v Carlton', T + 5 * H, { channel: 'two' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.title, s.sport_game_id]), [['AFL: Grand Final', 'espn:x/afl:1']]);
});

test('a doubleheader\'s second game, hours before ESPN\'s time, is not lost to another game\'s listing then', async () => {
    real(1, 'MLB', T, 'New York Yankees', 'Boston Red Sox'); real(2, 'MLB', T + 10 * H, 'New York Yankees', 'Boston Red Sox'); real(3, 'MLB', T + 10 * H, 'Kansas City Royals', 'Seattle Mariners');
    const r = every('MLB');
    events = [listing('MLB: Yankees v Red Sox', T, { league: 'MLB' }), listing('MLB: Yankees v Red Sox', T + 3.5 * H, { league: 'MLB' }), listing('MLB: Sunday Night Baseball', T + 10 * H, { league: 'MLB' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id).slice(0, 2), [T, T + 3.5 * H]);
    assert.equal(booked(r.id)[1].sport_game_id, null, 'over before ESPN has the second one start: a game, not known which');
});

test('sides no team is known by, with several games on: recorded by the listing, linked to none', async () => {
    real(1, 'EPL', T, 'Tottenham Hotspur', 'Arsenal'); real(2, 'EPL', T, 'Manchester United', 'Everton');
    const r = every('EPL');
    events = [listing('Premier League: Spurs v Gunners', T, { league: 'EPL' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.title, s.sport_game_id]), [['Premier League: Spurs v Gunners', null]]);
});

test('a word rule takes a listing with no competition only for the game it is, once', async () => {
    real(1, 'EPL', T, 'Arsenal', 'Everton');
    assert.deepEqual(await booking('Arsenal', [listing('Football: Arsenal v Everton', T, { league: 'Football' }), listing('Premier League: Arsenal v Everton', T, { league: 'EPL', channel: 'two' }),
        listing('Soccer: Arsenal v PSG', T + 30 * H, { league: 'Soccer' }), listing('Arsenal: Classic Matches', T + 10 * H, { league: 'Sport' })]), ['Premier League: Arsenal v Everton']);
});

test('a competition whose fixtures were never read records nothing by the guide; its games once they are', async () => {
    sqlite.getDb().prepare("DELETE FROM sports_dashboard_coverage WHERE league = 'NRL'").run();
    const list = [listing('NRL: Broncos v Storm', T, { league: 'NRL' })];
    assert.deepEqual(await booking('NRL', list), []);
    fixture('espn:rugby-league/3:1', T, 'Broncos', 'Storm', { league: 'NRL' });
    assert.deepEqual(await booking('NRL', list), ['NRL: Broncos v Storm']);
});

test('a booked game whose listing shifts stays one booking: its competition no longer read', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = every();
    events = [listing('AFL: Collingwood v Carlton', T)];
    await rules.evaluate({ now: NOW, fresh: true });
    for (const table of ['sports_dashboard_catalog', 'sports_dashboard_coverage']) sqlite.getDb().prepare(`DELETE FROM ${table}`).run();
    events = [listing('AFL: Collingwood v Carlton', T + H / 3)];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [T + H / 3]);
});

const team = (match, sport) => ({ id: Number(sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, sport, enabled, created_at) VALUES ('team', ?, ?, 1, 1)").run(match, sport).lastInsertRowid) });
const oneGame = (id) => rules.create({ kind: 'game', gameId: id }).rule;
const forget = () => { for (const t of ['recording_rule_hits', 'recording_rules', 'scheduled_recordings']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run(); };
// Codex on 4.4.0, round 2: one official answer, and a game missing from one changes nothing
const id = n => `espn:australian-football/afl:${n}`;
const dayBookings = (r) => booked(r.id).map(s => [s.program_start, s.sport_game_id]);
test('a booking is its own game\'s for good: the same sides again, or a new ESPN id, book their own', async () => {
    for (const [gap, back] of [[1.2 * H, true], [30 * H, true], [H / 3, false]]) {
        for (const t of ['recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sports_dashboard_catalog', 'sports_score_history', 'sport_games']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
        const r = every();
        fixture(id(1), T, 'Collingwood', 'Carlton');
        events = [listing('AFL: Collingwood v Carlton', T)];
        await rules.evaluate({ now: NOW, fresh: true });
        sqlite.getDb().prepare('DELETE FROM sport_games').run(); // left out of an answer
        fixture(id(2), T + gap, 'Collingwood', 'Carlton');
        events = [listing('AFL: Collingwood v Carlton', T + gap, { channel: 'two' })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(dayBookings(r), [[T, id(1)], [T + gap, id(2)]], `${gap / H} hours`);
        if (!back) continue;
        fixture(id(1), T, 'Collingwood', 'Carlton');
        events.push(listing('AFL: Collingwood v Carlton', T));
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(dayBookings(r), [[T, id(1)], [T + gap, id(2)]], 'and back');
    }
});

test('the season and the collector: the one asked last says whether a booked game is off, and on again', async () => {
    const r = every(), off = () => { const s = booked(r.id)[0]; return s ? rules.offBooking(s) : 'no booking'; };
    const card = (state) => fixture(AFL, T, 'Collingwood', 'Carlton', { state }), season = (state) => seasonGame(1, T, 'Collingwood', 'Carlton', { state });
    events = [listing('AFL: Collingwood v Carlton', T)];
    card('scheduled'); await rules.evaluate({ now: NOW, fresh: true });
    assert.equal(off(), false);
    season('postponed'); // (heard at once, as the collector's)
    assert.deepEqual(booked(r.id), []);
    season('scheduled'); await rules.evaluate({ now: NOW, fresh: true });
    assert.equal(off(), false, 'booked again');
    card('cancelled'); // (heard at once)
    assert.deepEqual(booked(r.id), []);
    season('unknown'); await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id), [], 'a state nobody could read puts nothing back');
    season('scheduled'); await rules.evaluate({ now: NOW, fresh: true });
    assert.equal(booked(r.id).length, 1);
});

test('a game given another date: its old slot goes, the new one is booked; not for a delay, nor a time not settled', async () => {
    for (const [what, days] of [['later', 2], ['earlier', -0.5]]) for (const [kind, make] of everyKind) {
        clean();
        const start = NOW + 40 * H, moved = start + days * 24 * H, pass = () => rules.evaluate({ now: NOW, fresh: true }), why = `${kind}, ${what}`;
        fixture(AFL, start, 'Collingwood', 'Carlton');
        const r = make();
        events = [listing('AFL: Collingwood v Carlton', start)];
        await pass();
        const [first] = booked(r.id);
        fixture(AFL, start + 2 * H, 'Collingwood', 'Carlton');
        await pass();
        assert.deepEqual(booked(r.id).map(s => s.id), [first.id], `${why}: two hours late, still on this programme`);
        fixture(AFL, start, 'Collingwood', 'Carlton');
        seasonGame(1, moved, 'Collingwood', 'Carlton', { settled: 0 });
        await pass();
        assert.deepEqual(booked(r.id).map(s => s.id), [first.id], `${why}: a time not settled`);
        seasonGame(1, moved, 'Collingwood', 'Carlton');
        await pass();
        assert.deepEqual(booked(r.id).map(s => s.id), [first.id], `${why}: the guide has the old time alone`);
        events.push(listing('AFL: Collingwood v Carlton', moved, { channel: 'two' }));
        await pass();
        assert.deepEqual(dayBookings(r), [[moved, AFL]], why);
        assert.deepEqual(await pass(), [], 'once');
    }
});

// Codex on 4.4.0, round 3 (H10)
test('a rule whose guide could not be read is tried again within a minute, not at the next quarter of an hour', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = oneGame(AFL), guide = load('services/sportsEvents.mts').stubs, read = guide.dvrEvents;
    events = [listing('AFL: Collingwood v Carlton', T)];
    guide.dvrEvents = async () => { throw new Error('the list was not made'); };
    try { await rules.evaluate({ now: NOW, fresh: true }); } finally { guide.dvrEvents = read; }
    assert.deepEqual(booked(r.id), []);
    assert.equal(rules.evaluateIfDue(Date.now() + 30e3), null);
    await rules.evaluateIfDue(Date.now() + 61e3);
    assert.equal(booked(r.id).length, 1);
    assert.equal(rules.evaluateIfDue(Date.now() + 61e3), null, 'all read: a quarter of an hour again');
});

test('a Test put back a day keeps the days its old listings still fit', async () => {
    const day = (d) => listing(`Test Cricket: Australia v South Africa, Day ${d + 1}`, T + d * 24 * H, { league: 'Cricket', hours: 7 }), at = (start) => fixture('espn:cricket/1:9', start, 'Australia', 'South Africa', { league: 'Cricket', format: 'test' });
    at(T);
    const r = every('Cricket');
    events = [0, 1, 2].map(day);
    await rules.evaluate({ now: NOW, fresh: true });
    at(T + 24 * H);
    await rules.evaluate({ now: T - H / 2, fresh: true });
    assert.deepEqual(starts(r.id), [T + 24 * H, T + 48 * H]);
});

test('a recording under way when its game is given another date is left alone, and the new date is booked', async () => {
    const r = every();
    fixture(AFL, NOW + H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', NOW + H)];
    await rules.evaluate({ now: NOW, fresh: true });
    const [first] = booked(r.id);
    sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?").run(first.id);
    seasonGame(1, NOW + 50 * H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', NOW + 50 * H)];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(dayBookings(r), [[NOW + 50 * H, AFL]]);
    assert.equal(sqlite.getDb().prepare('SELECT status FROM scheduled_recordings WHERE id = ?').get(first.id).status, 'recording');
});

test('a Test day\'s booking goes with its Test', async () => {
    const r = every('Cricket'), test = (state) => fixture('espn:cricket/1:9', NOW + 5 * H, 'Australia', 'New Zealand', { league: 'Cricket', format: 'test', state });
    test('scheduled');
    events = [listing('Cricket: Australia v New Zealand', NOW + 5 * H, { league: 'Cricket' }), listing('Cricket: Australia v New Zealand', NOW + 29 * H, { league: 'Cricket' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.equal(booked(r.id).length, 2);
    test('postponed');
    assert.deepEqual(booked(r.id), []);
});

// Codex on 4.4.0, round 1
const rowsOf = (id) => sqlite.getDb().prepare('SELECT * FROM scheduled_recordings WHERE rule_id = ? OR status = ? ORDER BY id').all(id, 'cancelled').map(s => [s.channel_item_id, s.status]);
test('a game that changes channel: its booking goes only once the new one is made', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = every();
    events = [listing('AFL: Collingwood v Carlton', T)];
    await rules.evaluate({ now: NOW, fresh: true });
    events = [listing('AFL: Collingwood v Carlton', T, { channel: 'two' })];
    const recordings = load('db/recordingsDb.mts').scheduled, create = recordings.create;
    recordings.create = () => { throw new Error('disk full'); };
    try { await rules.evaluate({ now: NOW, fresh: true }); } finally { recordings.create = create; }
    assert.deepEqual(rowsOf(r.id), [['pos_1', 'scheduled']], 'the new one could not be made: the old one stays');
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(rowsOf(r.id), [['pos_1', 'cancelled'], ['pos_2', 'scheduled']]);
    assert.deepEqual(await rules.evaluate({ now: NOW, fresh: true }), [], 'once');
});

test('a game that changes channel onto a slot booked for another game, or a channel that is gone, keeps its booking', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = every(), d = sqlite.getDb();
    events = [listing('AFL: Collingwood v Carlton', T)];
    await rules.evaluate({ now: NOW, fresh: true });
    const [first] = booked(r.id), hits = () => d.prepare('SELECT identity, schedule_id FROM recording_rule_hits WHERE rule_id = ?').all(r.id), before = hits();
    const other = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_2', title: 'Sydney v Geelong', programStart: T, programEnd: T + 3 * H, gameId: 'espn:australian-football/afl:2' });
    events = [listing('AFL: Collingwood v Carlton', T, { channel: 'two' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual([booked(r.id).map(s => s.id), hits()], [[first.id], before], 'the slot is another game\'s');
    d.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(other.id);
    const row = d.prepare("SELECT * FROM playlist_items WHERE stable_id = 'two'").get();
    d.prepare("DELETE FROM playlist_items WHERE stable_id = 'two'").run();
    try { await rules.evaluate({ now: NOW, fresh: true }); } finally { const c = Object.keys(row); d.prepare(`INSERT INTO playlist_items (${c.join()}) VALUES (${c.map(() => '?').join()})`).run(...Object.values(row)); }
    assert.deepEqual([booked(r.id).map(s => s.id), hits()], [[first.id], before], 'the channel is gone');
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.channel_item_id, s.sport_game_id]), [['pos_2', AFL]], 'free again: moved');
});

// Codex on 4.4.0, round 3 (H6): whose a slot is goes by the game a Test's day is booked for too, and for a booking that only moves in time
test('a slot booked for a day of a Test is not given to another game; nor is one a booking would move onto', async () => {
    const test = 'espn:cricket/1:9', d = sqlite.getDb();
    fixture(test, T, 'Australia', 'New Zealand', { league: 'Cricket', format: 'test' });
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const cricket = every('Cricket'), afl = every();
    events = [listing('Cricket: Australia v New Zealand', T, { league: 'Cricket', channel: 'two' }), listing('AFL: Collingwood v Carlton', T)];
    await rules.evaluate({ now: NOW, fresh: true });
    const day = booked(cricket.id)[0], [match] = booked(afl.id);
    assert.equal(day.sport_game_id, null);
    events = [events[0], listing('AFL: Collingwood v Carlton', T, { channel: 'two' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual([booked(cricket.id).map(s => s.id), booked(afl.id).map(s => [s.id, s.channel_item_id])], [[day.id], [[match.id, 'pos_1']]], 'another channel');
    // in time, on its own channel: the Test's day is there
    d.prepare("UPDATE scheduled_recordings SET channel_item_id = 'pos_1', channel_stable_id = 'one', program_start = ?, program_end = ? WHERE id = ?").run(T + H, T + 4 * H, day.id);
    events = [listing('Cricket: Australia v New Zealand', T + H, { league: 'Cricket' }), listing('AFL: Collingwood v Carlton', T + H)];
    fixture(AFL, T + H, 'Collingwood', 'Carlton');
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual([booked(cricket.id).map(s => s.program_start), booked(afl.id).map(s => s.program_start)], [[T + H], [T]], 'another time');
});

// Codex on 4.4.0, round 3 (M2)
test('a viewer\'s own booking a rule finds in the slot stays as they made it: not linked to the game, so it ends as they asked', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const mine = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_1', title: 'AFL: Collingwood v Carlton', programStart: T, programEnd: T + 3 * H });
    events = [listing('AFL: Collingwood v Carlton', T)];
    for (const make of [() => team('Carlton', 'Australian football'), () => oneGame(AFL)]) {
        const r = make();
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual([booked(r.id), sqlite.getDb().prepare('SELECT id, rule_id, sport_game_id FROM scheduled_recordings').all()], [[], [{ id: mine.id, rule_id: null, sport_game_id: null }]]);
    }
});

test('a replay that runs on into the second game of a day does not take it from the listing that starts with it', async () => {
    const mlb = (title, start, channel = 'one') => listing(title, start, { league: 'MLB', channel });
    const at = async (...list) => { const r = every('MLB'); events = [mlb('MLB: Yankees v Red Sox', T), ...list]; await rules.evaluate({ now: NOW, fresh: true }); const out = booked(r.id).map(s => [s.program_start - T, s.sport_game_id]);
        for (const t of ['recording_rule_hits', 'recording_rules', 'scheduled_recordings']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run(); return out; };
    real(1, 'MLB', T, 'New York Yankees', 'Boston Red Sox'); real(2, 'MLB', T + 8 * H, 'New York Yankees', 'Boston Red Sox');
    const early = mlb('MLB: Yankees v Red Sox', T + 6.75 * H, 'two'), night = mlb('MLB: Sunday Night Baseball', T + 7.75 * H);
    assert.deepEqual(await at(early, night), [[0, 'espn:x/mlb:1'], [6.75 * H, null], [7.75 * H, 'espn:x/mlb:2']]);
    assert.deepEqual(await at(early), [[0, 'espn:x/mlb:1'], [6.75 * H, 'espn:x/mlb:2']], 'alone it is the game, with its pre-game');
    assert.deepEqual(await at(early, mlb('MLB: Yankees v Red Sox', T + 8 * H)), [[0, 'espn:x/mlb:1'], [8 * H, 'espn:x/mlb:2']], 'one that names both and starts with it');
});

test('what a rule leaves out is logged by rule, count and time', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = every(), lines = [], start = NOW + 21 * H;
    events = [listing('AFL: Sydney v Richmond', start)];
    console.log = (...a) => lines.push(a.join(' '));
    try { await rules.evaluate({ now: NOW, fresh: true }); await rules.evaluate({ now: NOW, fresh: true }); } finally { console.log = () => {}; }
    assert.deepEqual(lines.filter(l => l.includes('not recorded')), [`[Rules] Rule #${r.id}: 1 listing(s) not recorded, no official game of their own, starting ${new Date(start).toISOString().slice(0, 16)}Z`]);
});

test('two teams meet twice: a booked game missing from the guide for a while never gives its booking to the other', async () => {
    real(1, 'MLB', T, 'New York Yankees', 'Boston Red Sox'); real(2, 'MLB', T + 24 * H, 'New York Yankees', 'Boston Red Sox');
    const r = every('MLB'), one = listing('MLB: Yankees v Red Sox', T, { league: 'MLB' }), two = listing('MLB: Yankees v Red Sox', T + 24 * H, { league: 'MLB' });
    const now = () => booked(r.id).map(s => [s.program_start, s.sport_game_id]);
    events = [one];
    await rules.evaluate({ now: NOW, fresh: true });
    events = [two];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(now(), [[T, 'espn:x/mlb:1'], [T + 24 * H, 'espn:x/mlb:2']]);
    events = [one, two];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.equal(now().length, 2);
});

test('a replay between two games of a day never takes the second one from the listing on air at its start', async () => {
    real(1, 'MLB', T, 'New York Yankees', 'Boston Red Sox'); real(2, 'MLB', T + 8 * H, 'New York Yankees', 'Boston Red Sox');
    const r = every('MLB');
    events = [listing('MLB: Yankees v Red Sox', T, { league: 'MLB' }), listing('MLB: Yankees v Red Sox', T + 4 * H, { league: 'MLB', channel: 'two' }), listing('MLB: Sunday Night Baseball', T + 7.75 * H, { league: 'MLB' })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.program_start, s.sport_game_id]), [[T, 'espn:x/mlb:1'],
        [T + 4 * H, null], // the second game's, or a replay: not known, so it is recorded too
        [T + 7.75 * H, 'espn:x/mlb:2']]);
});

// The same join for "record my team" and "record this game" rules (team rule: no maker, so every competition of its sport).
for (const [name, league, sport, sides, title, before] of [
    ['a nickname', 'EPL', 'Football', ['Tottenham Hotspur', 'Arsenal'], 'Premier League: Spurs v Arsenal', 0],
    ['two hours of pre-game', 'AFL', 'Australian football', ['Collingwood', 'Carlton'], 'AFL: Collingwood v Carlton', 2],
    ['no sides named', 'AFL', 'Australian football', ['Collingwood', 'Carlton'], 'AFL: Grand Final', 0.5]
]) test(`a team's rule and a one-game rule record: ${name}`, async () => {
    real(1, league, T, ...sides);
    events = [listing(title, T - before * H, { league })];
    const id = `espn:x/${league.toLowerCase()}:1`;
    for (const make of [() => team(sides[1], sport), () => oneGame(id)]) {
        const r = make();
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id).map(s => [s.program_start, s.sport_game_id]), [[T - before * H, id]]);
        assert.deepEqual(await rules.evaluate({ now: NOW, fresh: true }), [], 'once');
        forget();
    }
});

test('a team\'s rule and a one-game rule take no listing that may be another game\'s', async () => {
    real(1, 'AFL', T, 'Collingwood', 'Carlton'); real(2, 'AFL', T + H, 'Sydney', 'Geelong');
    events = [listing('AFL: Qualifying Final', T - H / 2), listing('AFL: Sydney v Geelong', T + H, { channel: 'two' })];
    for (const make of [() => team('Collingwood', 'Australian football'), () => oneGame('espn:x/afl:1')]) {
        const r = make();
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id), []);
        forget();
    }
});

// Codex on 4.4.0, round 3 (H7)
test('a team\'s rule and a one-game rule: a replay that runs on into a day\'s second game does not take it', async () => {
    const mlb = (title, start, channel = 'one') => listing(title, start, { league: 'MLB', channel });
    real(1, 'MLB', T, 'New York Yankees', 'Boston Red Sox'); real(2, 'MLB', T + 8 * H, 'New York Yankees', 'Boston Red Sox');
    events = [mlb('MLB: Yankees v Red Sox', T), mlb('MLB: Yankees v Red Sox', T + 6.75 * H, 'two'), mlb('MLB: Sunday Night Baseball', T + 7.75 * H)];
    for (const [make, want] of [[() => team('Boston Red Sox', 'Baseball'), [[0, 'espn:x/mlb:1'], [7.75 * H, 'espn:x/mlb:2']]], [() => oneGame('espn:x/mlb:2'), [[7.75 * H, 'espn:x/mlb:2']]]]) {
        const r = make();
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id).map(s => [s.program_start - T, s.sport_game_id]), want);
        forget();
    }
});

test('a team\'s rule on a Test: the days after the first never move or repeat its booking', async () => {
    real(1, 'Cricket', T, 'Australia', 'South Africa', { format: 'test', end: T + 104 * H });
    events = [1, 2, 3].map(d => listing(`Test Cricket: Australia v South Africa, Day ${d}`, T + (d - 1) * 24 * H, { league: 'Cricket', hours: 7 }));
    const r = team('Australia', 'Cricket'), all = () => sqlite.getDb().prepare('SELECT program_start, status FROM scheduled_recordings WHERE rule_id = ?').all(r.id).map(s => [s.program_start, s.status]);
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(all(), [[T, 'scheduled']]);
    for (const status of ['recording', 'completed']) {
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET status = ?').run(status);
        await rules.evaluate({ now: T + 8 * H, fresh: true });
        assert.deepEqual(all(), [[T, status]]);
    }
});

test('five rules of each kind over 3,000 listings and 700 games never hold the server for long', { skip: process.env.PIGTV_SKIP_PERF === '1' }, async () => {
    const leagues = ['AFL', 'NRL', 'EPL', 'NFL', 'MLB'], word = (n) => String.fromCharCode(...[n / 676, n / 26, n].map(x => 97 + Math.floor(x) % 26)) + 'ton';
    const teams = (l, i) => [`${l} ${word(i * 2)}`, `${l} ${word(i * 2 + 1)}`];
    leagues.forEach((league, l) => dashboard.store().ingest(Array.from({ length: 140 }, (_, i) => ({ id: `espn:x/${league.toLowerCase()}:${i}`, league, start: NOW + (1 + i % 70) * H, end: null, title: teams(l, i % 20).join(' v '),
        session: null, circuit: null, format: null, competitors: teams(l, i % 20).map(side), snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } })), stamp += 1000));
    events = Array.from({ length: 3000 }, (_, i) => ({ ...listing(`${leagues[i % 5]}: ${i % 3 ? teams(i % 5, i % 20).join(' v ') : `Foo ${word(i)} v Bar`}`, NOW + (1 + i % 100) * H, { league: leagues[i % 5] }), id: `e${i}`, aliases: [`Live ${i}`] }));
    for (const league of leagues) sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', ?, 1, 1)").run(league);
    for (let i = 0; i < 5; i++) { team(teams(i, 3)[0], ['Australian football', 'Rugby league', 'Football', 'American football', 'Baseball'][i]); oneGame(`espn:x/${leagues[i].toLowerCase()}:9`); }
    const began = performance.now();
    let last = began, worst = 0, on = true;
    const tick = () => { const at = performance.now(); worst = Math.max(worst, at - last); last = at; if (on) setImmediate(tick); };
    setImmediate(tick);
    await rules.evaluate({ now: NOW, fresh: true });
    on = false;
    worst = Math.max(worst, performance.now() - last);
    realLog(`# longest hold: ${worst.toFixed(0)} ms, ${(performance.now() - began).toFixed(0)} ms in all`);
    assert.ok(booked(sqlite.getDb().prepare('SELECT MIN(id) AS id FROM recording_rules').get().id).length > 5, 'and books');
    assert.ok(worst < 150, `held for ${worst.toFixed(0)} ms`);
});

/** The stored season (seasonStore.mts) says this of a game, asked for after all else so far. */
function seasonGame(n, start, a, b, { settled = 1, state = 'scheduled' } = {}) {
    const d = sqlite.getDb(), official = load('services/officialGames.mts');
    official.tell(official.take(d, [official.factOf({ id: `espn:australian-football/afl:${n}`, league: 'AFL', start, end: null, title: `${a} v ${b}`, competitors: [side(a), side(b)], session: null, circuit: null, format: null,
        snapshot: { state } }, official.nextRead(d), Boolean(settled))], NOW));
    d.prepare('INSERT OR REPLACE INTO sport_season_reads (league, source, dates, read_at) VALUES (?, ?, ?, ?)').run('AFL', 'australian-football/afl', '2027', NOW);
}

test('a five-day outage: a game the collector never read is recorded from the stored season', async () => {
    const r = every(), later = NOW + 5 * 24 * H;
    seasonGame(7, later + 10 * H, 'Collingwood', 'Carlton');
    seasonGame(8, later + 80 * H, 'Sydney', 'Geelong', { settled: 0 });
    events = [listing('AFL: Collingwood v Carlton', later + 10 * H), listing('AFL: Sydney v Geelong', later + 76 * H, { channel: 'two' })];
    await rules.evaluate({ now: later, fresh: true });
    assert.deepEqual(booked(r.id).map(s => [s.program_start, s.sport_game_id]), [[later + 10 * H, 'espn:australian-football/afl:7']], 'and not one days off whose time is not set');
});

test('a listing five days out is booked at once, once, and stays the same booking when the collector reads the game', async () => {
    const r = every(), start = NOW + 5 * 24 * H;
    seasonGame(1, start, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', start)];
    await rules.evaluate({ now: NOW, fresh: true });
    const [first] = booked(r.id);
    assert.equal(first?.program_start, start);
    fixture(AFL, start + H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', start + H)];
    await rules.evaluate({ now: NOW + 3 * 24 * H, fresh: true });
    assert.deepEqual(booked(r.id).map(s => s.program_start), [start + H], 'moved with the game, never doubled');
});

// Mark, 23 Dec 2026: "We should never match from guide without espn fixture ... we should then just use the record we still had"
test('an outage of any length: the games last stored are recorded, a listing with no fixture never is', async () => {
    const at = (d) => NOW + d * 24 * H;
    for (const days of [1, 2.5, 4, 10]) {
        clean();
        seasonGame(5, at(days) + 5 * H, 'Geelong', 'Essendon');
        const r = every();
        events = [listing('AFL: Sydney v Richmond', at(days) + 4 * H), listing('AFL: Geelong v Essendon', at(days) + 5 * H, { channel: 'two' }), listing('AFL: Sydney v Essendon', at(days) + 30 * H)];
        for (const cover of [at(2), null]) { // what was read before it, or nothing at all
            sqlite.getDb().prepare("DELETE FROM sports_dashboard_coverage WHERE league = 'AFL'").run();
            if (cover) dashboard.store().putCoverage('AFL', { from: NOW - 36 * H, to: cover, at: NOW - 1000, listed: [], teams: [] });
            await rules.evaluate({ now: at(days), fresh: true });
            assert.deepEqual(dayBookings(r), [[at(days) + 5 * H, id(5)]], `day ${days}`);
        }
    }
});

test('a one-game rule whose game only the stored season knows to have moved waits for the new date, and its league stays read', async () => {
    fixture(AFL, NOW + 2 * H, 'Collingwood', 'Carlton');
    const r = rules.create({ kind: 'game', gameId: AFL }).rule, moved = NOW + 6 * 24 * H;
    sqlite.getDb().prepare("UPDATE recording_rules SET game_league = 'AFL', game_start = ? WHERE id = ?").run(NOW + 2 * H, r.id);
    seasonGame(1, moved, 'Collingwood', 'Carlton');
    const later = NOW + 3 * 24 * H; // well past a day and a half after the old start
    await rules.evaluate({ now: later, fresh: true });
    assert.ok(rules.get(r.id), 'the rule is still there');
    assert.deepEqual([rules.get(r.id).gameStart, rules.get(r.id).waiting], [moved, true]);
    assert.ok(load('services/sportsFixtures.mts').neededLeagues(sqlite.getDb(), { now: later }).has('AFL'));
    events = [listing('AFL: Collingwood v Carlton', moved)];
    await rules.evaluate({ now: later, fresh: true });
    assert.deepEqual(booked(r.id).map(s => s.program_start), [moved]);
    await rules.evaluate({ now: moved + 37 * H, fresh: true });
    assert.equal(rules.get(r.id), null, 'spent after the new date');
});

// 4.4.0, independent review
const clean = () => { forget(); for (const t of ['sport_games', 'schedule_fixture', 'sports_dashboard_catalog', 'sports_score_history']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run(); };
const everyKind = [['every game', () => every()], ['a team', () => team('Carlton', 'Australian football')], ['one game', () => oneGame(AFL)]];

test('a second correction of a moved start does not make the first slot bookable again', async () => {
    for (const steps of [[4, 4 + 5 / 60], [1.3, 2.6, 4]]) for (const [what, make] of everyKind) {
        clean();
        fixture(AFL, T, 'Collingwood', 'Carlton');
        for (const h of steps) fixture(AFL, T + h * H, 'Collingwood', 'Carlton');
        const r = make();
        events = [listing('AFL: Collingwood v Carlton', T, { hours: 2 })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id), [], what);
        events.push(listing('AFL: Collingwood v Carlton', T + steps.at(-1) * H, { channel: 'two' }));
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [T + steps.at(-1) * H], what);
    }
});

test('a listing over by the start of its game is never booked for it, nor does it keep a later one from being booked', async () => {
    for (const [what, make] of everyKind) for (const [hours, long] of [[6, 2], [2, 2]]) { // a repeat; a show that ends as it starts
        clean();
        fixture(AFL, T, 'Collingwood', 'Carlton');
        const r = make(), before = listing('AFL: Collingwood v Carlton', T - hours * H, { hours: long });
        events = [before];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id), [], `${what}: all the guide has`);
        events = [before, listing('AFL: Collingwood v Carlton', T, { channel: 'two' })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(dayBookings(r), [[T, AFL]], what);
    }
});

// Codex on 4.4.0, round 4 (3)
test('a recording begun at a time ESPN has since put back leaves the game its own listing, though the two overlap', async () => {
    for (const [what, make] of everyKind) {
        clean();
        fixture(AFL, T, 'Collingwood', 'Carlton');
        const r = make();
        events = [listing('AFL: Collingwood v Carlton', T, { hours: 2 })];
        await rules.evaluate({ now: NOW, fresh: true });
        const [first] = booked(r.id);
        sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording'").run();
        fixture(AFL, T + 2 * H, 'Collingwood', 'Carlton');
        events.push(listing('AFL: Collingwood v Carlton', T + 2 * H - 600e3, { channel: 'two' }));
        for (let i = 0; i < 2; i++) await rules.evaluate({ now: T + H, fresh: true });
        assert.deepEqual(dayBookings(r), [[T + 2 * H - 600e3, AFL]], what);
        const old = sqlite.getDb().prepare('SELECT status, program_end FROM scheduled_recordings WHERE id = ?').get(first.id);
        assert.deepEqual(old, { status: 'recording', program_end: T + 2 * H }, 'the one under way is left alone');
    }
    // one still of its game is its only one
    clean();
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = every();
    events = [listing('AFL: Collingwood v Carlton', T - H / 2)];
    await rules.evaluate({ now: NOW, fresh: true });
    sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording'").run();
    events.push(listing('AFL: Collingwood v Carlton', T + H, { channel: 'two' }));
    await rules.evaluate({ now: T, fresh: true });
    assert.deepEqual(starts(r.id), []);
});

// Codex on 4.4.0, round 4 (7)
test('a game brought forward: a listing that fitted the start it had is not taken for a late showing', async () => {
    for (const [what, make] of everyKind) for (const [at, hours] of [[-3, 3], [-3, 2.8], [0, 3]]) { // over as it was to start, or just before; at that start
        clean();
        fixture(AFL, T, 'Collingwood', 'Carlton');
        fixture(AFL, T - 8 * H, 'Collingwood', 'Carlton');
        const r = make();
        events = [listing('AFL: Collingwood v Carlton', T + at * H, { hours })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id), [], `${what}, ${at} h`);
    }
});

test('a booking a viewer chose or changed is not cancelled for its game\'s new time, and the game is booked when it has begun', async () => {
    const touch = { chosen: (s) => load('db/recordingsDb.mts').scheduled.choose(s.id, NOW), changed: (s) => engine.editScheduled(s.id, { post: 30 }) };
    for (const [what, make] of everyKind) for (const [how, by] of Object.entries(touch)) {
        clean();
        fixture(AFL, T, 'Collingwood', 'Carlton');
        const r = make();
        events = [listing('AFL: Collingwood v Carlton', T)];
        await rules.evaluate({ now: NOW, fresh: true });
        by(booked(r.id)[0]);
        fixture(AFL, T + 5 * H, 'Collingwood', 'Carlton');
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [T], `${what}: ${how}`);
        sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording'").run();
        events.push(listing('AFL: Collingwood v Carlton', T + 5 * H, { channel: 'two' }));
        await rules.evaluate({ now: T + H, fresh: true });
        assert.deepEqual(starts(r.id), [T + 5 * H], `${what}: ${how}`);
    }
});

// Codex on 4.4.0, round 4 (9)
test('a new date the collector cannot vouch for is not gone by', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = every();
    events = [listing('AFL: Collingwood v Carlton', T)];
    await rules.evaluate({ now: NOW, fresh: true });
    const far = NOW + 7 * 24 * H;
    fixture(AFL, far, 'Collingwood', 'Carlton'); // further ahead than it reads often, so it cannot tell a real time from a stand-in
    await rules.evaluate({ now: T - H / 2, fresh: true });
    assert.deepEqual(starts(r.id), [T]);
    seasonGame(1, far, 'Collingwood', 'Carlton'); // the season says it is one
    await rules.evaluate({ now: T - H / 2, fresh: true });
    assert.deepEqual(starts(r.id), []);
});

// Codex on 4.4.0, round 4 (11)
test('a game not known before is looked for in the guide at once', async () => {
    const r = every();
    events = [listing('AFL: Collingwood v Carlton', T)];
    fixture(AFL, T, 'Collingwood', 'Carlton');
    for (const end = Date.now() + 5000; !booked(r.id).length && Date.now() < end;) await new Promise(done => setTimeout(done, 20)); // (no pass asked for here)
    assert.deepEqual(starts(r.id), [T]);
});

test('a game whose time ESPN has not set takes a listing that names both its sides, within three days', async () => {
    const both = 'AFL: Collingwood v Carlton', unset = (n, start, a = 'Collingwood', b = 'Carlton', more = {}) => seasonGame(n, start, a, b, { settled: 0, ...more });
    for (const [what, make] of everyKind) { // a doubleheader: the guess is before the first game, or long after
        for (const guess of [-1, 0.5, 9]) {
            clean();
            fixture(AFL, T, 'Collingwood', 'Carlton'); unset(2, T + guess * H);
            const r = what === 'one game' ? oneGame(id(2)) : make();
            events = [listing(both, T), listing(both, T + 4 * H)];
            await rules.evaluate({ now: NOW, fresh: true });
            assert.deepEqual(dayBookings(r), [...(what === 'one game' ? [] : [[T, AFL]]), [T + 4 * H, id(2)]], `${what}, guessed ${guess} h on`);
        }
    }
    const none = async (why, now = NOW) => { const r = every(); await rules.evaluate({ now, fresh: true }); assert.deepEqual(booked(r.id).map(s => s.sport_game_id).filter(Boolean), [], why); clean(); };
    clean(); unset(1, T); events = [listing('AFL: Grand Final', T), listing('AFL: Collingwood v Foo', T)]; await none('both sides, not one or none');
    unset(1, T, 'TBD', 'Carlton'); events = [listing('AFL: TBD v Carlton', T)]; await none('a side not known');
    unset(1, T, 'Collingwood', 'Carlton', { state: 'finished' }); events = [listing(both, T + H)]; await none('over: a repeat');
    unset(1, NOW + 80 * H); events = [listing(both, NOW + 71 * H)]; await none('days off');
});

test('the guess of a game whose time is not set moves and cancels nothing; the guide does, and the time once set', async () => {
    const both = 'AFL: Collingwood v Carlton', guess = (h) => seasonGame(1, T + h * H, 'Collingwood', 'Carlton', { settled: 0 });
    for (const [what, make] of everyKind) for (const channel of ['one', 'two']) {
        clean();
        guess(0);
        const r = make(), late = listing(both, T + 6 * H, { channel });
        events = [listing(both, T)];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [T], what);
        events.push(late); guess(6);
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [T], `${what}: the guide still has it`);
        events = [listing(both, T + 2 * H, { channel })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [T + 2 * H], `${what}: the guide moved it`);
        events.push(late); seasonGame(1, T + 6 * H, 'Collingwood', 'Carlton');
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [T + 6 * H], `${what}: ESPN has set it`);
    }
});

test('a game moved to another date is booked there though a viewer had recorded its old slot themselves', async () => {
    for (const [what, make] of everyKind) for (const status of ['scheduled', 'completed']) {
        clean();
        fixture(AFL, T, 'Collingwood', 'Carlton');
        const mine = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_1', channelName: 'One', title: 'mine', programStart: T, programEnd: T + 3 * H });
        const r = make();
        events = [listing('AFL: Collingwood v Carlton', T)];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(booked(r.id), []);
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET status = ?').run(status);
        fixture(AFL, T + 24 * H, 'Collingwood', 'Carlton');
        events = [listing('AFL: Collingwood v Carlton', T + 24 * H)];
        for (let i = 0; i < 2; i++) await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(dayBookings(r), [[T + 24 * H, AFL]], `${what}, ${status}`);
        assert.equal(sqlite.getDb().prepare('SELECT program_start FROM scheduled_recordings WHERE id = ?').get(mine.id).program_start, T, 'theirs stays');
    }
});

test('a one-day match booked on its second session is not taken for a moved one', async () => {
    const ODI = 'espn:cricket/1:7', at = (start) => fixture(ODI, start, 'Australia', 'New Zealand', { league: 'Cricket', format: 'odi' });
    at(T);
    const r = every('Cricket');
    events = [listing('Cricket: Australia v New Zealand', T + 4 * H, { league: 'Cricket', hours: 4 })];
    for (let i = 0; i < 2; i++) await rules.evaluate({ now: NOW, fresh: true });
    assert.equal(booked(r.id).length, 1);
    at(T + 48 * H);
    await rules.evaluate({ now: T + 3.5 * H, fresh: true });
    assert.deepEqual(booked(r.id), [], 'one that is');
});

test('a moved booking stays while its rule\'s guide cannot be read', async () => {
    fixture(AFL, T, 'Collingwood', 'Carlton');
    const r = every(), guide = load('services/sportsEvents.mts').stubs, read = guide.eventsFor;
    events = [listing('AFL: Collingwood v Carlton', T)];
    await rules.evaluate({ now: NOW, fresh: true });
    guide.eventsFor = async () => { throw new Error('the list was not made'); };
    try {
        fixture(AFL, T + 5 * H, 'Collingwood', 'Carlton');
        await rules.evaluate({ now: T - H / 2, fresh: true });
        assert.deepEqual(starts(r.id), [T]);
    } finally { guide.eventsFor = read; }
    events = [listing('AFL: Collingwood v Carlton', T + 5 * H)];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [T + 5 * H]);
});

// Codex on 4.4.0, round 5
const both = 'AFL: Collingwood v Carlton', at = (h, more) => fixture(AFL, T + h * H, 'Collingwood', 'Carlton', more);
const row = (id) => sqlite.getDb().prepare('SELECT * FROM scheduled_recordings WHERE id = ?').get(id);
const pass = (now = NOW) => rules.evaluate({ now, fresh: true });

test('A: a start ESPN gets wrong for a while costs a game nothing: its booking stays, the same one', async () => {
    for (const [what, make] of everyKind) {
        clean(); at(0);
        const r = make();
        events = [listing(both, T)];
        await pass();
        const [first] = booked(r.id);
        for (const h of [30, 0, 30]) { at(h); await pass(); assert.deepEqual(booked(r.id).map(s => s.id), [first.id], `${what}: ${h} h`); }
        await pass(T - 1.1 * H);
        at(0); await pass(T - H / 2);
        assert.deepEqual(booked(r.id).map(s => s.id), [first.id], `${what}: right again by its last hour`);
        at(30); await pass(T - H / 2);
        assert.deepEqual(booked(r.id), [], `${what}: still elsewhere then`);
    }
});

test('A: the last look trusts only a guide that is settled: not one being read, one that failed, nor one replaced meanwhile', async () => {
    const d = sqlite.getDb(), guide = load('services/sportsEvents.mts').stubs, read = guide.eventsFor;
    const status = (type, s) => d.prepare('INSERT OR REPLACE INTO sync_status (source_id, type, last_sync, status) VALUES (?, ?, 1, ?)').run(source.id, type, s);
    try {
        at(0);
        const r = every(), last = () => pass(T - H / 2);
        events = [listing(both, T)];
        await pass(); at(30);
        for (const [type, s] of [['epg', 'syncing'], ['epg', 'error'], ['epg', 'held'], ['all', 'syncing']]) {
            status(type, s); await last(); assert.deepEqual(starts(r.id), [T], `${type}: ${s}`);
            status(type, 'success');
        }
        let gen = 1;
        guide.eventsFor = async () => { d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, ?)').run(source.id, gen++); return { events }; };
        await last();
        assert.deepEqual(starts(r.id), [T], 'a new guide landed during the pass');
        guide.eventsFor = read;
        await last();
        assert.deepEqual(starts(r.id), []);
    } finally { guide.eventsFor = read; d.exec('DELETE FROM sync_status; DELETE FROM epg_state'); }
});

const touches = { chosen: (s) => load('db/recordingsDb.mts').scheduled.choose(s.id, NOW), changed: (s) => engine.editScheduled(s.id, { post: 30 }) };
test('B: a booking a viewer chose or changed stays when the new listing is on another channel, and the rule books that too', async () => {
    for (const [what, make] of everyKind) for (const [how, by] of Object.entries(touches)) {
        clean(); at(0);
        const r = make();
        events = [listing(both, T)];
        await pass();
        const [mine] = booked(r.id);
        by(mine); at(5);
        events = [listing(both, T + 5 * H, { channel: 'two' })];
        for (let i = 0; i < 2; i++) await pass();
        assert.deepEqual(dayBookings(r), [[T + 5 * H, AFL]], `${what}: ${how}`);
        assert.deepEqual([row(mine.id).status, row(mine.id).program_start, row(mine.id).rule_id], ['scheduled', T, null], `${what}: ${how}: the viewer's`);
        await pass(T - H / 2);
        assert.equal(row(mine.id).status, 'scheduled');
    }
});

test('B: a choice made while the pass is about to replace the booking holds', async () => {
    at(0);
    const r = every();
    events = [listing(both, T)];
    await pass();
    const [mine] = booked(r.id);
    touches.changed(mine);
    const made = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_2', channelName: 'Two', title: both, programStart: T + 5 * H, programEnd: T + 8 * H, gameId: AFL, ruleId: r.id, replaces: mine.id, listedAs: 'two' });
    assert.equal(made.refused, true);
    assert.equal(row(mine.id).status, 'scheduled');
});

test('B: a rule books its game\'s new time though the booking it relied on is another rule\'s that is off', async () => {
    at(0);
    const a = every(), b = oneGame(AFL);
    events = [listing(both, T)];
    await pass();
    assert.deepEqual([booked(a.id).length, booked(b.id).length], [1, 0]);
    rules.update(a.id, { enabled: false });
    at(5); events = [listing(both, T + 5 * H)];
    await pass();
    assert.deepEqual(starts(b.id), [T + 5 * H]);
});

test('D: a day\'s second game that was put back does not leave its old listing to be recorded', async () => {
    fixture(id(1), T, 'New York Yankees', 'Boston Red Sox', { league: 'MLB' });
    for (const h of [4, 10]) fixture(id(2), T + h * H, 'New York Yankees', 'Boston Red Sox', { league: 'MLB' });
    const r = every('MLB');
    events = [0, 4].map(h => listing('MLB: New York Yankees v Boston Red Sox', T + h * H, { league: 'MLB' }));
    await pass();
    assert.deepEqual(starts(r.id), [T]);
});

test('E: an end the guide has moved since does not make a booking over by its game\'s start one of it', async () => {
    for (const status of ['scheduled', 'recording']) for (const [what, make] of everyKind) {
        clean(); at(0);
        const r = make();
        events = [listing(both, T, { hours: 2 })];
        await pass();
        const [first] = booked(r.id);
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET status = ?, program_end_original = program_end, program_end = ? WHERE id = ?').run(status, T + 2.5 * H, first.id);
        at(2);
        events.push(listing(both, T + 2 * H, { channel: 'two' }));
        for (let i = 0; i < 2; i++) await pass(status === 'recording' ? T + H : NOW);
        assert.deepEqual(dayBookings(r), [[T + 2 * H, AFL]], `${what}: ${status}`);
    }
});

test('F: a missed recording the viewer deleted does not keep its game\'s new date from being booked; a repeat stays out', async () => {
    for (const [what, make] of everyKind) for (const status of ['missed', 'failed']) {
        clean(); at(0);
        const r = make();
        events = [listing(both, T)];
        await pass();
        const [first] = booked(r.id);
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET status = ? WHERE id = ?').run(status, first.id);
        await engine.cancelScheduled(first.id);
        events.push(listing(both, T + 3 * H, { channel: 'two' }));
        await pass(T + H / 2);
        assert.deepEqual(booked(r.id), [], `${what}, ${status}: the same date`);
        at(30); events.push(listing(both, T + 30 * H));
        await pass(T + H);
        assert.deepEqual(dayBookings(r), [[T + 30 * H, AFL]], `${what}, ${status}`);
    }
});

// the independent check of round 5's fixes
test('with one slot, a booking the viewer keeps gives way to its moved game\'s new one, and ends with its own slot', async () => {
    const clash = load('services/recordingClash.mts'), ends = load('services/recordingGuideEnd.mts'), { scheduled } = load('db/recordingsDb.mts');
    for (const [what, make] of everyKind) for (const how of ['chosen', 'changed']) {
        clean(); at(0);
        const r = make();
        events = [listing(both, T)];
        await pass();
        const [mine] = booked(r.id);
        touches.changed(mine); // half an hour more: over the new listing's start
        if (how === 'chosen') touches.chosen(mine);
        at(3.2);
        events = [listing(both, T + 3.2 * H, { channel: 'two' })];
        for (let i = 0; i < 2; i++) await pass();
        const [next] = booked(r.id), why = `${what}: ${how}`;
        assert.deepEqual([next.program_start, next.sport_game_id], [T + 3.2 * H, AFL], why);
        assert.deepEqual([row(mine.id).status, row(mine.id).sport_game_id, row(mine.id).chosen_at], ['scheduled', null, null], why);
        const { beatenBy } = clash.clashOutcome(scheduled.listUpcoming(), { maxProviderStreams: 1 }, { hard: true });
        assert.deepEqual([beatenBy.get(mine.id), beatenBy.get(next.id) || []], [[next.id], []], why);
        fixture(AFL, T + 3.2 * H, 'Collingwood', 'Carlton', { state: 'live' });
        sqlite.getDb().prepare("UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?").run(mine.id);
        assert.equal(ends.eventStop(row(mine.id), { now: T + 3.5 * H }), null, `${why}: it does not record on with the game`);
    }
});

test('a game a little later than its booking lasts keeps the booking, which waits for it; one later still does not', async () => {
    for (const [what, make] of everyKind) for (const [late, post, kept] of [[2.3, 0, true], [2.5, 0, true], [2.6, 0, false], [2.9, 30, true], [3.1, 30, false], [-9, 0, false]]) {
        clean(); at(0);
        const r = make();
        events = [listing(both, T, { hours: 2 })];
        await pass();
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET post_buffer_min = ?').run(post); // (the rule's own Finish late)
        at(late);
        await pass(T - H / 2);
        assert.deepEqual(starts(r.id), kept ? [T] : [], `${what}: ${late} h, finish late ${post}`);
    }
});

test('the last look never cancels a booking a viewer chose or changed', async () => {
    for (const [what, make] of everyKind) for (const [how, by] of Object.entries(touches)) {
        clean(); at(0);
        const r = make();
        events = [listing(both, T)];
        await pass();
        const [mine] = booked(r.id);
        by(mine); at(30);
        await pass(T - H / 2);
        assert.deepEqual(booked(r.id).map(s => s.id), [mine.id], `${what}: ${how}`);
    }
});

test('#533: other cricket is recorded by its fixtures, and an international\'s rule leaves it alone, though the guide calls its listings only cricket', async () => {
    const OTHER = 'espn:cricket/8880:1550287', T20 = 'espn:cricket/1:1';
    for (const league of ['Other cricket', 'Cricket', 'Sport']) {
        forget();
        fixture(OTHER, T, 'Auckland', 'Wellington', { league: 'Other cricket', format: 't20' });
        fixture(T20, T + H, 'Australia', 'India', { league: 'Cricket', format: 't20' });
        const r = every('Other cricket');
        events = [listing('Cricket: Auckland v Wellington', T, { league }), listing('Cricket: Australia v India', T + H, { league: 'Cricket', channel: 'two' })];
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(dayBookings(r), [[T, OTHER]], league);
        forget();
        const intl = every('Cricket');
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(dayBookings(intl), [[T + H, T20]], league);
    }
});

// independent check, round 9 (medium)
test('#533: every day of a match of several days in other cricket is recorded, with the day in the title or without', async () => {
    fixture('espn:cricket/8052:1', T, 'Surrey', 'Essex', { league: 'Other cricket', format: 'first-class', end: T + 80 * H });
    for (const day of [(n) => `, Day ${n}`, () => '']) {
        forget();
        const r = every('All other cricket'), days = [0, 1, 2].map(n => T + n * 24 * H);
        events = days.map((at, n) => listing(`Cricket: Surrey v Essex${day(n + 1)}`, at, { league: 'Cricket', hours: 7 }));
        for (const at of [0, 24, 48]) await rules.evaluate({ now: NOW + at * H, fresh: true });
        assert.deepEqual(starts(r.id), days);
    }
    forget();
    fixture('espn:cricket/8052:2', T, 'Kent', 'Sussex', { league: 'Other cricket', format: 'list-a' });
    const r = every('All other cricket');
    events = [listing('Cricket: Kent v Sussex', T - 2 * H, { league: 'Cricket', hours: 9 })];
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(starts(r.id), [T - 2 * H], 'two hours of pre-game');
});

// independent check, round 9 (low)
test('PIGTV_SPORT_FIXTURES=0: the booking of a game moved just before the switch is not cancelled', async () => {
    const r = every();
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', NOW + 30 * H)];
    await rules.evaluate({ now: NOW, fresh: true });
    fixture(AFL, NOW + 50 * H, 'Collingwood', 'Carlton');
    process.env.PIGTV_SPORT_FIXTURES = '0';
    try { await rules.evaluate({ now: NOW + 29.5 * H, fresh: true }); } finally { delete process.env.PIGTV_SPORT_FIXTURES; }
    assert.deepEqual(starts(r.id), [NOW + 30 * H]);
});

// independent check of #530 (B2, high; B3, medium)
/** The collector reads what ESPN answers for a competition. */
const collected = async (league, answer) => {
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => NOW, enabled: () => true, leagues: () => new Set([league]), followed: () => new Map(),
        windowDemand: () => false, busy: () => false, recordFeed: () => {}, fetchJson: async () => answer });
    await c.refresh(); c.stop();
};
test('a tournament longer than eight days is recorded to its last day, and one long over is not kept', async () => {
    const official = load('services/officialGames.mts'), DAY = 24 * H, id = 'espn:tennis/atp:1-2027';
    const open = (from, to) => ({ events: [{ id: '1-2027', name: 'Australian Open', major: true, date: new Date(from).toISOString(), endDate: new Date(to).toISOString(),
        groupings: [{ competitions: [{ competitors: [], status: { type: { name: 'STATUS_FINAL', state: 'post', completed: true } } }, { competitors: [], status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } } }] }] }] });
    const start = NOW - 9 * DAY;
    fixture(id, start, 'x', 'y', { league: 'Grand Slams', end: start + 15 * DAY }); // (read since before it began)
    for (const known of [true, false]) {
        if (!known) sqlite.getDb().prepare('DELETE FROM sport_games').run(); // read for the first time in its second week
        await collected('Grand Slams', open(start, start + 15 * DAY));
        official.prune(sqlite.getDb(), NOW);
        forget();
        const r = every('Grand Slams'), days = [10, 11, 12, 14].map(n => start + (n - 1) * DAY + 3 * H);
        events = days.map((at, n) => listing(`Tennis: Australian Open, ${n}`, at, { league: 'Grand Slams', hours: 8 }));
        for (const later of [0, 1, 2]) await rules.evaluate({ now: NOW + later * DAY, fresh: true });
        assert.deepEqual(starts(r.id), days, String(known));
    }
    official.prune(sqlite.getDb(), start + 22 * DAY);
    assert.ok(official.game(id));
    official.prune(sqlite.getDb(), start + 24 * DAY);
    assert.equal(official.game(id), null, 'eight days after its end');
    fixture(id, NOW - 39 * DAY, 'x', 'y', { league: 'Grand Slams', end: NOW + 900 * DAY });
    assert.equal(official.game(id), null, 'an end that cannot be right');
});

test('a race or fight night with no hour yet (midnight US Eastern) is not booked from it; once ESPN gives the hour, it is', async () => {
    const eastern = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' });
    let midnight = Math.ceil((NOW + 30 * H) / H) * H;
    while (eastern.format(midnight) !== '00') midnight += H;
    const iso = t => new Date(t).toISOString(), status = { type: { name: 'STATUS_SCHEDULED', state: 'pre', detail: 'Scheduled' } };
    const race = (start, more = {}) => ({ events: [{ id: '7', name: 'NASCAR Cup Series at Atlanta', date: iso(start), status, competitions: [{ date: iso(start), timeValid: true, competitors: [], status, ...more }] }] });
    const night = (...starts) => ({ events: [{ id: '7', name: 'UFC 400', date: iso(starts[0]), status, competitions: starts.map(at => ({ date: iso(at), timeValid: true, competitors: [], status })) }] });
    const early = midnight - H, real = midnight + 15 * H;
    for (const [league, title, unset, set] of [
        ['NASCAR', 'NASCAR: Atlanta', [race(midnight), race(midnight + 15 * H, { timeValid: false }), race(real, { status: { type: { ...status.type, detail: 'TBD' } } })], race(real)],
        ['UFC', 'UFC 400', [night(midnight + 20 * H, midnight)], night(real, real + H)]
    ]) for (const answer of unset) {
        forget();
        sqlite.getDb().prepare('DELETE FROM sport_games').run();
        const r = every(league);
        events = [listing(title, early, { league }), listing(title, real, { league, channel: 'two', hours: 4 })];
        await collected(league, answer);
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [], league);
        await collected(league, set);
        await rules.evaluate({ now: NOW, fresh: true });
        assert.deepEqual(starts(r.id), [real], league);
    }
});
