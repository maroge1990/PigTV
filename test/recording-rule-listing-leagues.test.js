const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #458, #533, independent check of 4.4.0, round 10 (medium): the event list says what is a game and of which competition before
// a rule sees it. A match of several days with no day in its title and no live flag was a replay every second day, and a listing
// of a competition nobody follows carried only the guide's category, so a rule missed games whose titles name the competition.
// The list is built by the real worker here; nobody follows anything.
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
const sandbox = serverSandbox('rule-listing-leagues');
const load = p => require(path.join(sandbox, 'server', p));
const sources = load('db.mts').sources, db = load('db/sqlite.mts');
load('db/recordingsDb.mts').initSchema();
load('services/recordingEngine.mts')._setPrepareQueue(false);
const dashboard = load('services/sportsDashboard.mts'), events = load('services/sportsEvents.mts'), rules = load('services/recordingRules.mts');

const H = 3600e3, DAY = 24 * H;
// The start of today (UTC), not this moment: how far off the last day's repeat was at the last look hung on the hour the test ran (it failed from 06:00 to 12:00 UTC).
const NOW = Math.floor(Date.now() / DAY) * DAY;
const AT = Math.ceil((NOW + 12 * H) / DAY) * DAY + 10 * H;
const real = { log: console.log, warn: console.warn, fetch: global.fetch };
const DAYS = [0, 1, 2, 3].map(n => AT + n * DAY);
const side = name => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
let ids = 0, source;

before(async () => {
    console.log = console.warn = () => {};
    global.fetch = async () => { throw new Error('offline'); };
    dashboard.store(); // the collector's tables
    const d = db.getDb();
    source = (await sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' })).id;
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'One', 'Sport', 1, 'one', 'one', 0, 'http://provider.invalid/1.ts')`).run(`${source}:pos_1`, source);
});
const clear = () => { for (const t of ['epg_programs', 'sport_games', 'scheduled_recordings', 'recording_rules']) db.getDb().prepare(`DELETE FROM ${t}`).run(); };
beforeEach(clear);
after(() => {
    Object.assign(console, { log: real.log, warn: real.warn });
    global.fetch = real.fetch;
    try { events.shutdown(); } catch { /* never started */ }
    try { db.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

/** The starts a rule for `league` books, from listings { title, at } of one game of `teams`. */
async function booked(league, teams, category, listings, { format = null, days = 1, rule = league, looks = 3 } = {}) {
    const d = db.getDb(), id = `espn:x/${++ids}:1`;
    const programme = (at, hours, title, of) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
        VALUES ('one', ?, ?, ?, ?, ?, 0, NULL)`).run(source, at, at + hours * H, title, JSON.stringify([of]));
    for (const { title, at, hours = 3, alone } of listings) {
        programme(at, hours, title, category);
        if (!alone) programme(at + hours * H, 1, 'The Evening News', 'News'); // the same title alone, over and over, is a channel's loop
    }
    dashboard.store().putCoverage(league, { from: NOW - 36 * H, to: NOW + 200 * H, at: NOW - 1000, listed: [id], teams: [] });
    dashboard.store().ingest([{ id, league, start: AT, end: days > 1 ? AT + (days - 1) * DAY + 8 * H : null, title: teams.join(' v '), session: null, circuit: null, format,
        competitors: teams.map(side), snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } }], NOW - 1000);
    const made = Number(d.prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', ?, 1, 1)").run(rule).lastInsertRowid);
    for (const later of Array.from({ length: looks }, (_, i) => i * DAY)) await rules.evaluate({ now: NOW + later, fresh: true }); // a day's listing is booked once it is within three days
    assert.equal(events.stats.inlineBuilds, 0);
    return d.prepare("SELECT program_start AS at FROM scheduled_recordings WHERE rule_id = ? AND status = 'scheduled' ORDER BY at").all(made).map(s => s.at);
}
const everyDay = (title, day) => DAYS.map((at, n) => ({ title: `${title}${day ? `, Day ${n + 1}` : ''}`, at, hours: 7 }));
const long = { format: 'first-class', days: 4 };

for (const category of ['Cricket', 'Sport']) for (const day of [true, false]) {
    const as = `${category}, ${day ? 'with' : 'without'} the day`;
    test(`other cricket: every day of a match is recorded, though no listing is flagged live (${as})`, async () => {
        assert.deepEqual(await booked('Other cricket', ['Surrey', 'Essex'], category, everyDay('Cricket: Surrey v Essex', day), long), DAYS);
    });
    test(`a competition nobody follows, named by the title: every day is recorded (${as})`, async () => {
        assert.deepEqual(await booked('Sheffield Shield', ['Tasmania', 'Victoria'], category, everyDay('Sheffield Shield: Tasmania v Victoria', day), long), DAYS);
    });
}

test('a competition nobody follows, named by the title, whatever sport the guide\'s category says', async () => {
    for (const category of ['Sport', 'Rugby', 'Rugby League']) {
        clear();
        assert.deepEqual(await booked('NRL', ['Broncos', 'Storm'], category, [{ title: 'NRL: Broncos v Storm', at: AT }]), [AT], category);
    }
});

test('a listing that says only "cricket" is still its competition\'s, and a repeat the same night is not a day of play', async () => {
    assert.deepEqual(await booked('Sheffield Shield', ['Tasmania', 'Victoria'], 'Sport', [{ title: 'Cricket: Tasmania v Victoria', at: AT, hours: 7 }], long), [AT]);
    clear();
    assert.deepEqual(await booked('Other cricket', ['Surrey', 'Essex'], 'Cricket',
        [{ title: 'Cricket: Surrey v Essex', at: AT, hours: 7 }, { title: 'Cricket: Surrey v Essex', at: AT + 12 * H, hours: 7 }, { title: 'Cricket: Surrey v Essex', at: AT + DAY, hours: 7 }], long), [AT, AT + DAY]);
});

test('a one-day match\'s repeat the next night is a repeat, not another day of play', () => {
    const follow = events.compileFollow(['Cricket', 'IPL']);
    const kinds = title => {
        const progs = [AT, AT + DAY].map(at => ({ channel_id: 'one', title, start_time: at, end_time: at + 4 * H, categories: '["Cricket"]', flags: 0 }));
        return events.eventsFromProgrammes([{ key: '1:one', id: 'pos_1', sourceId: 1, order: 1, tvgId: 'one', sportChannel: true, name: 'One' }], progs, follow, undefined, NOW).map(e => e.kind);
    };
    assert.deepEqual(kinds('Cricket: Surrey v Essex'), ['event', 'event']);
    for (const title of ['T20 Cricket: Surrey v Essex', 'One-Day Cricket: Surrey v Essex', 'IPL: Chennai Super Kings v Delhi Capitals']) assert.deepEqual(kinds(title), ['event', 'replay'], title);
});

test('a tournament in its second week: a day of it is recorded, though the guide says only "Sport"', async () => {
    const d = db.getDb(), at = AT, id = 'espn:tennis/atp:1-2027', start = AT - 11 * DAY;
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES ('one', ?, ?, ?, 'Tennis: Australian Open', '["Sport"]', 0, NULL)`).run(source, at, at + 8 * H);
    dashboard.store().putCoverage('Grand Slams', { from: NOW - 36 * H, to: NOW + 200 * H, at: NOW - 1000, listed: [id], teams: [] });
    dashboard.store().ingest([{ id, league: 'Grand Slams', start, end: start + 15 * DAY, title: 'Australian Open', session: null, circuit: null, format: null, competitors: [],
        snapshot: { state: 'break', progress: {}, scores: null, situation: null } }], NOW - 1000);
    const rule = Number(d.prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'Grand Slams', 1, 1)").run().lastInsertRowid);
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(d.prepare('SELECT program_start AS at FROM scheduled_recordings WHERE rule_id = ?').all(rule).map(s => s.at), [at]);
});

// independent check, round 11 (mediums)
test('a repeat of the last day early the next morning, under the same title, does not take the place of that day\'s play', async () => {
    const title = 'Cricket: Surrey v Essex';
    for (const [after, hours] of [[19, 3], [20, 3], [21, 2], [22, 1.5], [23, 0.75]]) { // 05:00 to 09:00, before play at 10:00
        clear();
        const listings = DAYS.flatMap(at => [{ title, at, hours: 7 }, { title, at: at + after * H, hours, alone: true }]); // alone: no news after it
        assert.deepEqual(await booked('Other cricket', ['Surrey', 'Essex'], 'Cricket', listings, { ...long, looks: 4 }), DAYS, `${after} hours after`); // #560: the last look hours before it
    }
});

// independent check, round 12 (medium): lost by the first fix of the repeat above
test('a day\'s play that starts two hours early, and is shown in two parts, is recorded from its start', async () => {
    clear();
    const title = 'Cricket: Surrey v Essex', early = DAYS.map((at, i) => at - (i ? 2 * H : 0));
    const listings = early.flatMap(at => [{ title, at, hours: 3, alone: true }, { title, at: at + 3 * H, hours: 4 }]);
    const got = await booked('Other cricket', ['Surrey', 'Essex'], 'Cricket', listings, long);
    for (const at of early) assert.ok(got.includes(at), `${(at - AT) / H} hours: ${got.map(g => (g - AT) / H)}`);
});

test('another country\'s "One-Day Cup" is other cricket\'s, though Australia\'s has a game then', async () => {
    const fixture = (id, league, start, teams) => dashboard.store().ingest([{ id, league, start, end: null, title: teams.join(' v '), session: null, circuit: null, format: 'list-a', competitors: teams.map(side),
        snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } }], NOW - 1000);
    for (const category of ['Cricket', 'Sport']) for (const later of [0, 3, 24]) {
        clear();
        dashboard.store().putCoverage('One-Day Cup', { from: NOW - 36 * H, to: NOW + 200 * H, at: NOW - 1000, listed: [], teams: [] });
        fixture('espn:cricket/au:1', 'One-Day Cup', AT + later * H, ['Tasmania', 'Victoria']);
        const own = Number(db.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'One-Day Cup', 1, 1)").run().lastInsertRowid);
        assert.deepEqual(await booked('Other cricket', ['Lions', 'Titans'], category, [{ title: 'One-Day Cup: Lions v Titans', at: AT, hours: 8 }], { format: 'list-a' }), [AT], `${category}, ${later}`);
        assert.equal(db.getDb().prepare('SELECT COUNT(*) AS n FROM scheduled_recordings WHERE rule_id = ?').get(own).n, 0, 'not the Australian cup\'s');
    }
});

// #528: the event list took the start ESPN only guesses for the game's, and its live airing for a replay
test('a game whose time ESPN has not set is recorded from the listing that names both its sides', async () => {
    const d = db.getDb(), id = 'espn:australian-football/afl:528', start = AT + 7 * H, official = load('services/officialGames.mts');
    d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES ('one', ?, ?, ?, 'AFL: Collingwood v Carlton', '["Sport"]', 0, NULL)`).run(source, AT, AT + 3 * H);
    dashboard.store().putCoverage('AFL', { from: NOW - 36 * H, to: NOW + 200 * H, at: NOW - 1000, listed: [id], teams: [] });
    const game = { id, league: 'AFL', start, end: null, title: 'Collingwood v Carlton', session: null, circuit: null, format: null, competitors: ['Collingwood', 'Carlton'].map(side),
        snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } };
    dashboard.store().ingest([game], NOW - 1000);
    official.take(d, [official.factOf(game, official.nextRead(d), false)], NOW - 1000);
    assert.equal(official.game(id).startKnown, false);
    const rule = Number(d.prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'AFL', 1, 1)").run().lastInsertRowid);
    await rules.evaluate({ now: NOW, fresh: true });
    assert.deepEqual(d.prepare('SELECT program_start AS at FROM scheduled_recordings WHERE rule_id = ?').all(rule).map(s => s.at), [AT]);
});

test('#503: a one-day match going on the next day, its reserve day, is recorded then too; its repeat is not', async () => {
    const LIVE = 8, d = db.getDb(), next = AT + 24 * H, prefs = load('services/sportPagePrefs.mts');
    const user = await load('db.mts').users.create({ username: 'viewer', passwordHash: 'x', role: 'admin' });
    prefs.setFollows(user.id, { sports: [{ sport: 'Cricket', leagues: ['IPL'] }] });
    const rule = (kind, extra) => Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_at, sport, game_id) VALUES (?, ?, 1, 1, ?, ?)`).run(kind, ...extra).lastInsertRowid);
    const starts = () => d.prepare("SELECT program_start AS at, status FROM scheduled_recordings ORDER BY at").all().map(s => [(s.at - AT) / H, s.status]);
    const game = (id, at, state) => dashboard.store().ingest([{ id, league: 'IPL', start: AT, end: next + 12 * H, title: 'Chennai Super Kings v Delhi Capitals', session: null, circuit: null, format: 't20',
        competitors: ['Chennai Super Kings', 'Delhi Capitals'].map(side), snapshot: { state, progress: {}, scores: null, situation: null } }], at);
    const kinds = { team: () => ['Chennai Super Kings', 'Cricket', null], game: id => ['Chennai Super Kings v Delhi Capitals', 'Cricket', id], sport: () => ['IPL', null, null] };
    for (const [kind, extra] of Object.entries(kinds)) for (const [name, flags, cancelled, state, want] of [
        ['live', LIVE, false, 'suspended', [[0, 'completed'], [24, 'scheduled']]],
        ['a repeat', 0, false, 'suspended', [[0, 'completed']]],
        ['shown before', LIVE | 1, false, 'suspended', [[0, 'completed']]],
        ['not wanted by a viewer', LIVE, true, 'suspended', [[0, 'cancelled']]],
        ['over', LIVE, false, 'finished', [[0, 'completed']]]]) {
        clear();
        d.prepare('DELETE FROM recording_rule_hits').run();
        const id = `espn:cricket/ipl:${++ids}`;
        for (const [at, f] of [[AT, LIVE], [next, flags]]) d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
            VALUES ('one', ?, ?, ?, 'IPL: Chennai Super Kings v Delhi Capitals', '["Cricket"]', ?, NULL)`).run(source, at, at + 4 * H, f);
        dashboard.store().putCoverage('IPL', { from: NOW - 36 * H, to: NOW + 200 * H, at: NOW - 1000, listed: [id], teams: [] });
        game(id, NOW - 1000, 'scheduled');
        rule(kind, extra(id));
        await rules.evaluate({ now: AT - H, fresh: true });
        await rules.evaluate({ now: AT - H / 2, fresh: true });
        assert.deepEqual(starts(), [[0, 'scheduled']], `${kind}, ${name}: before it, only the day it is set for`);
        d.prepare('UPDATE scheduled_recordings SET status = ?').run(cancelled ? 'cancelled' : 'completed');
        game(id, NOW - 500, state);
        await rules.evaluate({ now: AT + 5 * H, fresh: true });
        await rules.evaluate({ now: AT + 14 * H, fresh: true });
        await rules.evaluate({ now: AT + 15 * H, fresh: true });
        assert.deepEqual(starts(), want, `${kind}, ${name}`);
    }
    prefs.setFollows(user.id, { sports: [] });
});
