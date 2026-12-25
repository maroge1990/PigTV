const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #545: a one-word rule's competition is read. Its games were stored before the whole window was answered, so the last
// answer changed no game: nothing rebuilt the list or looked at the rules, and a listing still shown as a replay waited for
// the next quarter hour's look.
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
const sandbox = serverSandbox('rule-window-read');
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

test('the listing is booked as soon as its competition\'s whole window is read, though no game changed', async () => {
    dashboard.store().ingest([game], NOW - 1000);
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(booked(), [], 'a replay until the window is read');
    const event = { id: '1', name: 'Storm at Broncos', date: new Date(AT).toISOString(), status: { type: { state: 'pre', name: 'STATUS_SCHEDULED' } },
        competitions: [{ id: '1', date: new Date(AT).toISOString(), timeValid: true, status: { type: { state: 'pre', name: 'STATUS_SCHEDULED' } },
            competitors: ['Broncos', 'Storm'].map((name, i) => ({ id: name.toLowerCase(), homeAway: i ? 'away' : 'home', team: { id: name.toLowerCase(), displayName: name } })) }] };
    dashboard.start({ clock: () => NOW, enabled: () => true, leagues: () => new Set(['NRL']), followed: () => new Map(), season: false,
        fetchJson: async () => ({ events: [event] }), busy: () => false, windowDemand: () => false, every: () => null, onReads: () => {} });
    for (let i = 0; i < 100 && !booked().length; i++) await new Promise(r => setTimeout(r, 100));
    dashboard.stop();
    assert.deepEqual(booked(), [AT]);
});
