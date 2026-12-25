const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #532, independent review round 1: the guide's word on a moved game, through the real event list (on its worker), the real
// rules and the real look; only the second list's answer is given. ESPN has been silent for 30 hours, its last window kept.
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
const sandbox = serverSandbox('fixture-backup-guide');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
load('db/recordingsDb.mts').initSchema();
load('services/recordingEngine.mts')._setPrepareQueue(false);
const dashboard = load('services/sportsDashboard.mts'), events = load('services/sportsEvents.mts'), rules = load('services/recordingRules.mts');
const official = load('services/officialGames.mts'), backup = load('services/fixtureBackup.mts');

const H = 3600e3, NOW = Date.now(), T = Math.ceil(NOW / H) * H, SILENT = NOW - 30 * H, ID = 'espn:australian-football/afl:1';
const real = { log: console.log, warn: console.warn, fetch: global.fetch };
let source;
const side = (name, id) => ({ id, name, aliases: [name], logo: null });
const game = (id, start, a = 'Collingwood', b = 'Carlton') => ({ id, league: 'AFL', start, end: null, title: `${a} v ${b}`, session: null, circuit: null, format: null,
    competitors: [side(a, a), side(b, b)], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } });

before(async () => {
    console.log = console.warn = () => {};
    global.fetch = async () => { throw new Error('offline'); };
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    const add = sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, 'http://provider.invalid/1.ts')`);
    for (const n of ['one', 'two']) add.run(`${source.id}:pos_${n}`, source.id, `pos_${n}`, n, n === 'one' ? 1 : 2, n, n);
    dashboard.store();
    load('services/sportPagePrefs.mts').setFollows(1, { sports: [{ sport: 'Australian football', leagues: ['AFL'] }] });
    sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'AFL', 1, 1)").run();
});
beforeEach(() => {
    official.getDb();
    for (const { name } of sqlite.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('recording_rule_hits', 'scheduled_recordings', 'sport_games', 'sport_backup_games', 'sport_backup_reads', 'sports_score_history', 'sports_dashboard_catalog', 'sports_dashboard_coverage', 'epg_programs')").all()) sqlite.getDb().prepare(`DELETE FROM ${name}`).run();
});
after(() => {
    Object.assign(console, { log: real.log, warn: real.warn }); global.fetch = real.fetch;
    try { events.shutdown(); } catch { /* never started */ }
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

/** The guide: [channel, hours from now, hours long, title, flags (8: live)]. */
async function guide(...rows) {
    await events.idle();
    const d = sqlite.getDb(); d.prepare('DELETE FROM epg_programs').run();
    for (const [ch, at, long, title = 'AFL: Collingwood v Carlton', flags = 8] of rows) d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, '["Sport"]', ?, NULL)`)
        .run(ch, source.id, T + at * H, T + (at + long) * H, title, flags);
    events.reset();
}
/** ESPN's last word, 30 hours ago: Collingwood v Carlton at `at` hours from now. */
function espn(at, { settled = true, more = [] } = {}) {
    const d = sqlite.getDb(), games = [game(ID, T + at * H), ...more];
    dashboard.store().ingest(games, SILENT);
    official.take(d, games.map(g => official.factOf(g, official.nextRead(d), settled)), SILENT);
    d.prepare('UPDATE sport_games SET seen_at = ?').run(SILENT);
    dashboard.store().putCoverage('AFL', { from: SILENT - 36 * H, to: SILENT + 72 * H, at: SILENT, listed: games.map(g => g.id), teams: [] });
}
const list = at => ({ compSeasons: [{ id: 102 }], matches: [{ id: 1, status: 'SCHEDULED', utcStartTime: new Date(T + at * H).toISOString(), home: { team: { name: 'Collingwood' } }, away: { team: { name: 'Carlton' } } }] });
const look = (at, now, silent = ['AFL']) => backup.look(['AFL'], new Set(silent), () => new Set(['AFL']), now, { get: async () => list(at) });
const start = () => (official.game(ID).start - T) / H;
async function booked() {
    await events.idle(); // what a move just started
    await rules.evaluate({ fresh: true }); await events.idle();
    return sqlite.getDb().prepare("SELECT s.program_start AS at, i.name FROM scheduled_recordings s JOIN playlist_items i ON i.item_id = s.channel_item_id WHERE s.status = 'scheduled' ORDER BY 1").all().map(s => `${s.name} ${(s.at - T) / H}`);
}

test('a game moved to a time inside ESPN\'s last window is followed, though the guide\'s listing was a replay until then', async () => {
    for (const [from, to] of [[10, 30], [30, 10], [10, 50], [30, 100]]) {
        sqlite.getDb().exec('DELETE FROM sport_games; DELETE FROM scheduled_recordings; DELETE FROM recording_rule_hits');
        for (const t of ['games', 'reads']) try { sqlite.getDb().exec(`DELETE FROM sport_backup_${t}`); } catch { /* not made yet */ }
        espn(from); await look(from, SILENT, []);
        await guide(['one', to, 3]);
        await look(to, NOW);
        assert.equal(start(), to, `${from} to ${to}`);
        assert.deepEqual(await booked(), [`one ${to}`]);
    }
    assert.equal(events.stats.inlineBuilds, 0, 'the event list was built on its worker');
});

// Each is a wrong time in the list, with something of the two sides near it, and a right booking the recorder made
for (const [what, rows, from, wrong, booking, options] of [
    ['on another channel, in the same event', [['one', 50, 3], ['two', 48, 3]], 50, 48, 'one 50'],
    ['whose own listing names no sides', [['one', 50, 3, 'AFL: Qualifying Final'], ['two', 70, 3]], 50, 70, 'one 50'],
    ['ESPN only guesses the time of', [['one', 47, 3], ['two', 90, 3]], 40, 90, 'one 47', { settled: false }]
]) test(`a wrong time never takes the booking of a game ${what}`, async () => {
    espn(from, options); await look(options ? wrong : from, SILENT, []);
    await guide(...rows);
    assert.deepEqual(await booked(), [booking]);
    if (options) sqlite.getDb().prepare('UPDATE sport_backup_games SET espn_id = ?, seen_asked = 99999').run(ID);
    await look(wrong, NOW);
    assert.equal(start(), from);
    assert.deepEqual(await booked(), [booking]);
});

test('the listing at the new time is another game\'s of the same sides: not this one\'s', async () => {
    const other = { ...game('espn:australian-football/afl:2', T + 100 * H) };
    espn(50, { more: [other] }); await look(50, SILENT, []);
    await guide(['one', 100, 3]);
    await look(99, NOW);
    assert.equal(start(), 50);
});

// #594: the clubs' women play too, and the guide need not say which competition a listing is of
const NAMED = 'Collingwood v Carlton', WOMEN = at => ({ ...game('espn:australian-football/aflw:9', T + at * H), league: 'AFLW' });
const womens = at => official.take(sqlite.getDb(), [official.factOf(WOMEN(at), official.nextRead(sqlite.getDb()), true)], NOW);
for (const [what, rows, women, want] of [
    ['a listing at the new time that names both sides and no competition confirms a move', [['one', 48, 3, NAMED]], null, 48],
    ['the women\'s listing near the old time does not hold back a move the guide has', [['one', 48, 3], ['two', 31, 3, NAMED]], 31, 48],
    ['the women\'s listing near the new time confirms nothing', [['one', 48, 3, NAMED]], 48, 30],
    ['one that may be either\'s confirms nothing', [['one', 48.5, 3, NAMED]], 49, 30]
]) test(`#594: ${what}`, async () => {
    espn(30); await look(30, SILENT, []);
    if (women !== null) womens(women);
    await guide(...rows);
    await look(48, NOW);
    assert.equal(start(), want);
});
