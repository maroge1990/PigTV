const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #458, independent check of 4.4.0, round 9 (medium): the competitions an older one-word rule ("Broncos") was seen in were
// held in the main thread's memory. The event list is built on a worker, which never knew them, so a real game at an unusual
// hour stayed a replay; and the first collector pass after a restart dropped their stored season. The worker is the real one.
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
const sandbox = serverSandbox('rule-word-leagues');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
load('db/recordingsDb.mts').initSchema();
load('services/recordingEngine.mts')._setPrepareQueue(false);
const dashboard = load('services/sportsDashboard.mts'), events = load('services/sportsEvents.mts'), rules = load('services/recordingRules.mts');
const fixtures = load('services/sportsFixtures.mts');

const H = 3600e3, NOW = Date.now();
const AT = Math.ceil((NOW + 12 * H) / (24 * H)) * 24 * H + 20 * H; // 20:00Z: seven in the morning in Sydney
const ID = 'espn:rugby-league/3:1';
const real = { log: console.log, warn: console.warn, fetch: global.fetch };
let rule;
const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = { id: ID, league: 'NRL', start: AT, end: null, title: 'Broncos v Storm', session: null, circuit: null, format: null, competitors: [side('Broncos'), side('Storm')],
    snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } };

before(async () => {
    console.log = console.warn = () => {};
    global.fetch = async () => { throw new Error('offline'); };
    const source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' }), d = sqlite.getDb();
    dashboard.store(); // the collector's tables
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'One', 'Sport', 1, 'one', 'one', 0, 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_1`, source.id);
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES ('one', ?, ?, ?, 'NRL: Broncos v Storm', '["Sport"]', 0, NULL)`)
        .run(source.id, AT, AT + 2 * H);
    rule = Number(d.prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'Broncos', 1, 1)").run().lastInsertRowid);
});
after(() => {
    Object.assign(console, { log: real.log, warn: real.warn });
    global.fetch = real.fetch;
    try { events.shutdown(); } catch { /* never started */ }
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
const booked = () => sqlite.getDb().prepare("SELECT program_start FROM scheduled_recordings WHERE rule_id = ? AND status = 'scheduled'").all(rule).map(s => s.program_start);

test('a real game at an unusual hour is recorded once its fixture is read: the worker that builds the event list knows the rule\'s competition', async () => {
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual([booked(), fixtures.neededLeagues().has('NRL')], [[], true]);
    dashboard.store().putCoverage('NRL', { from: NOW - 36 * H, to: NOW + 100 * H, at: NOW - 1000, listed: [ID], teams: [] });
    dashboard.store().ingest([game], NOW - 1000);
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual([booked(), events.stats.inlineBuilds], [[AT], 0]);
});

test('a restart in an outage of three days keeps the season stored for it, and the outage\'s clock', async () => {
    const d = sqlite.getDb();
    d.prepare('UPDATE sport_games SET seen_at = ?').run(NOW - 72 * H);
    d.prepare("INSERT INTO sport_fixture_reads (league, read_at, answered) VALUES ('NRL', ?, 1)").run(NOW - 71 * H);
    // the first pass of a new process: a fresh copy of the module that says what is needed
    const file = path.join(sandbox, 'server/services/sportsFixtures');
    require('node:fs').copyFileSync(`${file}.mts`, `${file}-restarted.mts`);
    const { neededLeagues } = load('services/sportsFixtures-restarted.mts');
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => NOW, enabled: () => true, leagues: () => neededLeagues(), fetchJson: async () => { throw new Error('down'); },
        recordFeed: () => {}, followed: () => new Map(), busy: () => false, windowDemand: () => false, season: true, onReads: (m, at) => load('services/fixtureWatch.mts').note(m, at) });
    for (let i = 0; i < 3; i++) await c.refresh();
    c.stop();
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM sport_games WHERE id = ?').get(ID).n, 1);
    assert.equal(d.prepare("SELECT read_at FROM sport_fixture_reads WHERE league = 'NRL'").get()?.read_at, NOW - 71 * H);
});

test('a rule that is deleted takes its competitions with it', () => {
    rules.remove(rule);
    assert.equal(fixtures.neededLeagues().has('NRL'), false);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM rule_leagues').get().n, 0);
});
