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
    load('services/sportsEvents.mts').stubs.eventsFor = async () => ({ events });
});
beforeEach(() => {
    const d = sqlite.getDb();
    for (const t of ['recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sports_dashboard_catalog', 'sports_score_history', 'sport_season_games', 'sport_season_reads']) d.prepare(`DELETE FROM ${t}`).run();
    events = [];
});
after(() => {
    console.log = realLog;
    try { sqlite.getDb().close(); } catch { /* closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
/** The collector reads a game (again, moved or with a new state). */
const fixture = (id, start, a, b, { state = 'scheduled', league = 'AFL', format = null, end = null } = {}) => dashboard.store().ingest([{ id, league, start, end,
    title: `${a} v ${b}`, session: null, circuit: null, format, competitors: [side(a), side(b)],
    snapshot: { state, progress: {}, scores: null, situation: null } }], stamp += 1000);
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
    await rules.evaluate({ now: NOW });
    assert.deepEqual(booked(r.id).map(s => [s.title, s.program_start, s.sport_game_id]), [['AFL: Collingwood v Carlton', NOW + 29.5 * H, AFL]]);
    assert.deepEqual(await rules.evaluate({ now: NOW + H }), [], 'once');
});

test('a repeat of the same game later is not a second recording', async () => {
    const r = every();
    fixture(AFL, NOW + 2 * H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', NOW + 2 * H), listing('AFL: Collingwood v Carlton', NOW + 3 * H, { channel: 'two' }), listing('AFL: Collingwood v Carlton', NOW + 26 * H)];
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), [NOW + 2 * H]);
});

test('the fixtures unreachable: a game read before the outage is still recorded, and a booking made is kept', async () => {
    const r = every();
    fixture(AFL, NOW + 60 * H, 'Collingwood', 'Carlton');
    // nothing more is read; the guide lists the game two days later
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), []);
    events = [listing('AFL: Collingwood v Carlton', NOW + 60 * H)];
    await rules.evaluate({ now: NOW + 50 * H });
    assert.deepEqual(starts(r.id), [NOW + 60 * H]);
    // even with the game gone from what the server holds, no booking is cancelled for it
    sqlite.getDb().prepare('DELETE FROM sports_dashboard_catalog').run();
    await rules.evaluate({ now: NOW + 51 * H });
    assert.deepEqual(starts(r.id), [NOW + 60 * H]);
});

test('a game that is moved: its booking follows the new listing, and waits where it is until the guide has one', async () => {
    const r = every();
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', NOW + 30 * H)];
    await rules.evaluate({ now: NOW });
    fixture(AFL, NOW + 50 * H, 'Collingwood', 'Carlton');
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), [NOW + 30 * H], 'the guide has not moved it yet');
    events = [listing('AFL: Collingwood v Carlton', NOW + 50 * H)];
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), [NOW + 50 * H], 'one booking, moved');
    fixture(AFL, NOW + 50 * H, 'Collingwood', 'Carlton', { state: 'postponed' });
    rules.checkOffGames(NOW);
    assert.deepEqual(starts(r.id), [], 'postponed: cancelled');
});

test('a fixture with a placeholder time takes no listing; once its time is known the game is recorded', async () => {
    const r = every();
    events = [listing('AFL: Collingwood v Carlton', NOW + 30 * H)];
    fixture(AFL, NOW + 60 * H, 'Collingwood', 'Carlton');
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), []);
    fixture(AFL, NOW + 30 * H + 600000, 'Collingwood', 'Carlton');
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), [NOW + 30 * H]);
});

test('a Test: every day still to play is recorded, and nothing once it is over', async () => {
    const r = every('Australia');
    const test1 = { league: 'Cricket', format: 'test', end: NOW + 60 * H };
    fixture('espn:cricket/1:1', NOW - 40 * H, 'Australia', 'New Zealand', { ...test1, state: 'live' });
    events = [listing('Cricket: Australia v New Zealand', NOW + 8 * H, { league: 'Cricket', hours: 7 }), listing('Cricket: Australia v New Zealand', NOW + 32 * H, { league: 'Cricket', hours: 7 })];
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), [NOW + 8 * H, NOW + 32 * H]);
    sqlite.getDb().prepare('DELETE FROM recording_rule_hits').run();
    sqlite.getDb().prepare('DELETE FROM scheduled_recordings').run();
    fixture('espn:cricket/1:1', NOW - 40 * H, 'Australia', 'New Zealand', { ...test1, state: 'finished' });
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), [], 'a repeat of a finished Test');
});

test('a match ESPN lists under two series is one game: recorded once', async () => {
    const r = every('Cricket');
    const t20 = { league: 'Cricket', format: 't20' };
    fixture('espn:cricket/11:7', NOW + 20 * H, 'Thailand', 'Philippines', t20);
    fixture('espn:cricket/12:7', NOW + 20 * H, 'Thailand', 'Philippines', t20);
    events = [listing('Cricket: Thailand v Philippines', NOW + 20 * H, { league: 'Cricket' })];
    await rules.evaluate({ now: NOW });
    assert.deepEqual(booked(r.id).map(s => s.sport_game_id), ['espn:cricket/11:7']);
    assert.deepEqual(await rules.evaluate({ now: NOW }), []);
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
    assert.deepEqual(await rules.evaluate({ now: NOW }), []);
    assert.deepEqual(starts(r.id), [NOW + 50 * H]);
    assert.equal(booked(r.id)[0].sport_game_id, 'espn:australian-football/afl:2', 'linked, so it stops with its game');
    assert.deepEqual(await rules.evaluate({ now: NOW }), []);
});

const booking = async (match, list, at = NOW) => { const r = every(match); events = list; await rules.evaluate({ now: at }); return booked(r.id).map(s => s.title); };

test('a sport no fixtures are read for goes by the guide, as before: darts, and never a replay', async () => {
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    assert.deepEqual(await booking('Darts', [listing('World Darts Championship', NOW + 20 * H, { league: 'Darts' }), { ...listing('World Darts Championship', NOW + 40 * H, { league: 'Darts' }), kind: 'replay' },
        listing('AFL: Sydney v Richmond', NOW + 50 * H)]), ['World Darts Championship']);
});

test('PIGTV_SPORT_FIXTURES=0: every rule goes by the guide, and a game booked before the switch is not booked twice', async () => {
    const r = every(), list = [listing('AFL: Collingwood v Carlton', NOW + 30 * H), listing('AFL: Essendon v Richmond', NOW + 50 * H)];
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    events = list;
    await rules.evaluate({ now: NOW });
    assert.deepEqual(starts(r.id), [NOW + 30 * H], 'with fixtures, only the game they have');
    process.env.PIGTV_SPORT_FIXTURES = '0';
    try {
        await rules.evaluate({ now: NOW });
        assert.deepEqual(starts(r.id), [NOW + 30 * H, NOW + 50 * H]);
    } finally { delete process.env.PIGTV_SPORT_FIXTURES; }
});

test('a competition with fixtures is read for its rule though nobody follows it, and stays with them', async () => {
    const needed = () => load('services/sportsFixtures.mts').neededLeagues();
    assert.equal(needed().has('NRL'), false);
    assert.deepEqual(await booking('NRL', [listing('NRL: Broncos v Storm', NOW + 20 * H, { league: 'NRL' })]), [], 'no fixture has it');
    assert.equal(needed().has('NRL'), true);
});

test('a word the fixtures know a team by: no listing without a competition, but one of a competition that is not read', async () => {
    fixture(AFL, NOW + 30 * H, 'Collingwood', 'Carlton');
    assert.deepEqual(await booking('Collingwood', [listing('Collingwood: The Classic Matches', NOW + 10 * H, { league: 'Sport' }),
        listing('Super Netball: Collingwood v Giants', NOW + 20 * H, { league: 'Super Netball' })]), ['Super Netball: Collingwood v Giants']);
});

/** The stored season (seasonStore.mts) holds a game, read at `at`. */
function seasonGame(n, start, a, b, { at = NOW, settled = 1 } = {}) {
    const d = sqlite.getDb();
    d.prepare('INSERT OR REPLACE INTO sport_season_games VALUES (?, ?, ?, ?, ?, ?, ?)').run(`espn:australian-football/afl:${n}`, 'AFL', 'australian-football/afl', '2027', start, settled,
        JSON.stringify({ end: null, title: `${a} v ${b}`, competitors: [side(a), side(b)].map(({ id, name, aliases }) => ({ id, name, aliases })), session: null, circuit: null, format: null }));
    d.prepare('INSERT OR REPLACE INTO sport_season_reads VALUES (?, ?, ?, ?)').run('AFL', 'australian-football/afl', '2027', at);
}

test('a five-day outage: a game the collector never read is recorded from the stored season', async () => {
    const r = every(), later = NOW + 5 * 24 * H;
    seasonGame(7, later + 10 * H, 'Collingwood', 'Carlton');
    seasonGame(8, later + 12 * H, 'Sydney', 'Geelong', { settled: 0 });
    events = [listing('AFL: Collingwood v Carlton', later + 10 * H), listing('AFL: Sydney v Geelong', later + 12 * H, { channel: 'two' })];
    await rules.evaluate({ now: later });
    assert.deepEqual(booked(r.id).map(s => [s.program_start, s.sport_game_id]), [[later + 10 * H, 'espn:australian-football/afl:7']], 'and not one whose time is not set');
});

test('a listing five days out is booked at once, once, and stays the same booking when the collector reads the game', async () => {
    const r = every(), start = NOW + 5 * 24 * H;
    seasonGame(1, start, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', start)];
    await rules.evaluate({ now: NOW });
    const [first] = booked(r.id);
    assert.equal(first?.program_start, start);
    fixture(AFL, start + H, 'Collingwood', 'Carlton');
    events = [listing('AFL: Collingwood v Carlton', start + H)];
    await rules.evaluate({ now: NOW + 3 * 24 * H });
    assert.deepEqual(booked(r.id).map(s => s.program_start), [start + H], 'moved with the game, never doubled');
});
