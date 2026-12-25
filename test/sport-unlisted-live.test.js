const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #458, Codex on 4.2.1 (high): between seasons ESPN lists no AFL game at all. A round or final the guide flags live is
// nearly always an archive game (Fox Footy flags them so), but it may be a final moved or a first round not listed yet: it
// stays off a viewer's list until it starts, and is an event a recording rule can book. Before, it was a replay everywhere.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('sport-unlisted-live');
const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite.mts');
const db = load('db.mts');
const events = load('services/sportsEvents.mts');
events._buildInline(true);
const dashboard = load('services/sportsDashboard.mts');
const { FLAGS } = load('services/sportsClassify.mts');

const H = 3600e3, NOW = Date.now(), AIRS = NOW + 6 * H, TITLE = 'AFL : Grand Final, Sydney v Richmond', SHOWN = 'Grand Final Sydney v Richmond · Grand Final';
let source;
before(async () => {
    load('db/recordingsDb.mts').initSchema();
    const d = sqlite.getDb();
    await db.users.create({ username: 'owner', role: 'admin' });
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'Footy', 'Sport', 1, 'footy', 'footy', 0, 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_1`, source.id);
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags) VALUES ('footy', ?, ?, ?, ?, '["Sport","AFL"]', ?)`)
        .run(source.id, AIRS, AIRS + 3 * H, TITLE, FLAGS.LIVE);
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags) VALUES ('footy', ?, ?, ?, ?, '["Sport","AFL"]', 0)`)
        .run(source.id, AIRS + 24 * H, AIRS + 27 * H, 'AFL : Round 9, Sydney v Richmond');
    const team = (id, name, displayName) => ({ id, displayName, shortDisplayName: name, name, location: name, abbreviation: null, logo: null });
    dashboard.store().putCoverage('AFL', { from: NOW - 36 * H, to: NOW + 72 * H, at: NOW, listed: [], teams: [] });
    d.prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)')
        .run('AFL', JSON.stringify([team('1', 'Sydney', 'Sydney Swans'), team('2', 'Richmond', 'Richmond Tigers')]), NOW);
    load('services/sportPagePrefs.mts').setFollows(1, { sports: [{ sport: 'Australian football', leagues: ['AFL'] }] });
});
after(() => { try { events.shutdown(); } catch { /* never started */ } try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const titles = (list) => list.map(e => [e.title, e.kind]);

test('a final ESPN does not list: off the viewer\'s list until it starts, then on it', async () => {
    const served = async (now, more = {}) => titles(JSON.parse((await events.eventsResponse({ hours: 12, now, ...more })).body).events);
    assert.deepEqual(await served(NOW), []);
    assert.deepEqual(titles((await events.eventsFor({ hours: 24, now: NOW })).events), [], 'both readings of the list');
    assert.deepEqual(await served(NOW, { include: 'all' }), [[SHOWN, 'event']], 'the admin\'s preview has it');
    assert.deepEqual(await served(AIRS + 60e3), [[SHOWN, 'event']], 'on now, says the guide');
});

test('#505: a competition\'s page leaves it out until it starts too, also one beside a listing of the broadcast alone', async () => {
    const page = async now => titles(await events.leagueEvents({ league: 'AFL', from: NOW, to: NOW + 48 * H, now }));
    assert.deepEqual(await page(NOW), []);
    assert.deepEqual(await page(AIRS + 60e3), [[SHOWN, 'event']]);
    const d = sqlite.getDb(), id = 'also';
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_2', 'live', 'Also', 'Sport', 2, ?, ?, 0, 'http://provider.invalid/2.ts')`).run(`${source.id}:pos_2`, source.id, id, id);
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags) VALUES (?, ?, ?, ?, 'AFL Premiership Football', '["Sport","AFL"]', ?)`)
        .run(id, source.id, AIRS, AIRS + 3 * H, FLAGS.LIVE);
    events.reset();
    try {
        assert.deepEqual(await page(NOW), []);
        assert.deepEqual(titles((await events.eventsFor({ hours: 12, now: NOW })).events), []);
        assert.deepEqual(await page(AIRS + 60e3), [[SHOWN, 'event']]);
        const at = events.liveAirings().get(`${source.id}:also`);
        assert.deepEqual(at?.map(([start]) => start), [AIRS], 'the Guide still marks that channel');
    } finally {
        d.prepare("DELETE FROM playlist_items WHERE item_id = 'pos_2'").run();
        d.prepare("DELETE FROM epg_programs WHERE channel_id = 'also'").run();
        events.reset();
    }
});

test('one the guide does not flag live is an ordinary repeat, and stays on the list', async () => {
    const list = JSON.parse((await events.eventsResponse({ hours: 48, now: NOW })).body).events;
    assert.deepEqual(list.map(e => [e.kind, e.start]), [['replay', AIRS + 24 * H]]);
});

test('...and a recording rule records it once ESPN has the game, though its last whole list does not name it yet', async () => {
    const rules = load('services/recordingRules.mts');
    const booked = () => sqlite.getDb().prepare('SELECT title, program_start FROM scheduled_recordings').all();
    rules.create({ kind: 'sport', match: 'AFL' });
    await rules.evaluate({ now: NOW });
    assert.deepEqual(booked(), [], 'the fixture says which games are real');
    const side = (id, name) => ({ id, name, aliases: [name], logo: null });
    dashboard.store().ingest([{ id: 'espn:australian-football/afl:9', league: 'AFL', start: AIRS + 10 * 60e3, end: null, title: 'Sydney v Richmond', session: null, circuit: null, format: null,
        competitors: [side('1', 'Sydney'), side('2', 'Richmond')], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } }], NOW);
    await rules.evaluate({ now: NOW });
    assert.deepEqual(booked(), [{ title: SHOWN, program_start: AIRS }]);
});
