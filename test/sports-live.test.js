const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0152 (contract C-I): live or replay needs more than the title. Mark: "it is currently reporting
// MLB games being played, despite being 7am in the US" - a match-up airing at an implausible
// local time is almost always a rebroadcast titled like the live game. Three signals, in order:
//   (a) the guide's XMLTV flags, captured at ingest into epg_programs.flags:
//       <previously-shown/> -> replay; <live/>, <new/>, <premiere/> (or a "Live" category) -> live;
//   (b) the first airing of the same game within 36 h is live, later ones (> 30 min after) replays;
//   (c) a league's live hours in its home time zone (MLB: 11:00-23:30 New York): outside -> replay.
// The old code has no flags column, no resolveLive, and reads no programme that ended before now.
const sandbox = serverSandbox('sports-live');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

// A database as 0147-0151 left it: categories, but no flags, in the table and the view.
fs.mkdirSync(path.join(sandbox, 'data'));
{
    const legacy = new Database(path.join(sandbox, 'data/content.db'));
    legacy.exec(`
        CREATE TABLE epg_programs (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL, source_id INTEGER NOT NULL,
            start_time INTEGER NOT NULL, end_time INTEGER NOT NULL, title TEXT, description TEXT, data JSON,
            gen INTEGER NOT NULL DEFAULT 0, categories TEXT);
        CREATE TABLE epg_state (source_id INTEGER PRIMARY KEY, active_gen INTEGER NOT NULL DEFAULT 0);
        CREATE VIEW epg_live AS
            SELECT p.id, p.channel_id, p.source_id, p.start_time, p.end_time, p.title, p.description, p.data, p.categories
            FROM epg_programs p LEFT JOIN epg_state s ON s.source_id = p.source_id
            WHERE p.gen = COALESCE(s.active_gen, 0);`);
    legacy.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title) VALUES (?, ?, ?, ?, ?)')
        .run('old.1', 99, 1000, 2000, 'Old programme');
    // D-57: a database PigTV still opens was last opened by 0476 or later.
    legacy.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT); INSERT OR REPLACE INTO meta VALUES ('schema_build', '0476')`);
    legacy.close();
}

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;
const epgParser = load('services/epgParser.mts');
const classify = load('services/sportsClassify.mts');
const sportsEvents = load('services/sportsEvents.mts');

const H = 60 * 60 * 1000;
const M = 60 * 1000;
const { FLAGS } = classify;
// New York is on EDT (UTC-4) in late September.
const NY = (iso) => Date.parse(`${iso}-04:00`);
const EVENING = NY('2026-09-25T19:05:00');   // Yankees v Red Sox, live
const MORNING = NY('2026-09-26T07:00:00');   // the same game again at 7 am
const YANKEES = 'MLB: New York Yankees v Boston Red Sox';

after(() => {
    try { load('services/sportsEvents.mts').shutdown(); } catch { /* never loaded */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

// ---- the classifier on its own ------------------------------------------------------------

let order = 0;
/** One airing as sportsEvents builds it, classified by classifyKind first. */
function airing(title, start, { hours = 3, flags = 0, league, channel = `Channel ${order}` } = {}) {
    const parsed = classify.parseTitle(title);
    const kind = classify.classifyKind({ title, start, parsed, rule: 'keyword', chTokens: new Set() });
    return {
        title, start, end: start + hours * H, parsed, kind: kind.kind, why: kind.why, flags, order: order++,
        league: league || classify.detectLeague(title) || 'Sport', channel: { name: channel }
    };
}
const resolve = (...list) => { classify.resolveLive(list); return list.map(a => `${a.kind}: ${a.why}`); };

test('(c) league hours: the MLB 7 am airing with nothing before it is a replay; an afternoon game is live', () => {
    assert.deepEqual(resolve(airing(YANKEES, MORNING)), ['replay: outside MLB hours (07:00 America/New_York)']);
    assert.deepEqual(resolve(airing(YANKEES, NY('2026-09-26T13:05:00'))), ['event: a match-up']);
    assert.deepEqual(resolve(airing(YANKEES, NY('2026-09-26T23:30:00'))), ['event: a match-up'], 'the window is inclusive');
    assert.deepEqual(resolve(airing(YANKEES, NY('2026-09-26T23:45:00'))), ['replay: outside MLB hours (23:45 America/New_York)']);
    // other zones, with their own daylight saving
    assert.deepEqual(resolve(airing('EPL: Arsenal v Chelsea', Date.parse('2026-09-26T05:00:00Z'))), ['replay: outside EPL hours (06:00 Europe/London)']);
    assert.deepEqual(resolve(airing('AFL: Carlton v Richmond', Date.parse('2026-10-10T08:40:00Z'))), ['event: a match-up'], '19:40 AEDT');
    assert.deepEqual(resolve(airing('AFL: Carlton v Richmond', Date.parse('2026-10-10T12:00:00Z'))), ['replay: outside AFL hours (23:00 Australia/Melbourne)']);
    // F1 travels: no hours; an unknown league neither
    assert.deepEqual(resolve(airing('F1: Azerbaijan GP Qualifying', NY('2026-09-26T04:00:00'))), ['event: a session (Qualifying)']);
    assert.deepEqual(resolve(airing('Rugby: Wallabies v All Blacks', MORNING)), ['event: a match-up']);
});

test('the hours table is easy to extend, and names leagues by any spelling', () => {
    assert.equal(classify.liveHoursFor('MLB Baseball').tz, 'America/New_York', 'category text that names a league');
    assert.equal(classify.liveHoursFor('Champions League').tz, 'Europe/London', 'UEFA');
    assert.equal(classify.liveHoursFor('A-League Men').tz, 'Australia/Melbourne');
    assert.equal(classify.liveHoursFor('F1'), null);
    classify.LIVE_HOURS.Rugby = { tz: 'Pacific/Auckland', from: '12:00', to: '21:00' };
    try {
        assert.deepEqual(resolve(airing('Rugby: Wallabies v All Blacks', MORNING, { league: 'Rugby' })),
            ['replay: outside Rugby hours (23:00 Pacific/Auckland)']);
    } finally {
        delete classify.LIVE_HOURS.Rugby;
    }
});

test('(b) the first airing wins: a later airing of the same game is a replay; a simulcast within 30 min is not', () => {
    const [live, simulcast, later] = resolve(
        airing('Rugby: Wallabies v All Blacks', MORNING, { channel: 'Stan Sport' }),
        airing('Wallabies vs All Blacks (Live)', MORNING + 20 * M),
        airing('Rugby Union: All Blacks v Wallabies', MORNING + 5 * H)
    );
    assert.equal(live, 'event: a match-up');
    assert.equal(simulcast, 'event: a match-up', 'the same airing on another channel');
    assert.equal(later, 'replay: aired first 5 h earlier (Stan Sport)', 'either order of the teams, no hours table needed');
    // beyond 36 h it is a new first airing
    assert.deepEqual(resolve(airing('Rugby: Wallabies v All Blacks', MORNING), airing('Rugby: Wallabies v All Blacks', MORNING + 37 * H)),
        ['event: a match-up', 'event: a match-up']);
    // sessions: league + grand prix + session
    assert.deepEqual(resolve(airing('F1: Azerbaijan GP Practice 3', MORNING, { channel: 'Sky Sports F1' }),
        airing('Formula 1 : Azerbaijan Practice 3', MORNING + 26 * H)),
    ['event: a session (Practice 3)', 'replay: aired first 26 h earlier (Sky Sports F1)'], 'F1 has no hours, so no "next game" either');
});

test('(b) a series: the same teams a day later inside league hours are the next game, not a replay', () => {
    const next = NY('2026-09-26T19:05:00');
    const got = resolve(airing(YANKEES, EVENING, { channel: 'MLB Network' }), airing(YANKEES, MORNING),
        airing(YANKEES, next, { channel: 'YES' }), airing(YANKEES, next + 4 * H));
    assert.deepEqual(got, [
        'event: a match-up',
        'replay: aired first 11 h 55 min earlier (MLB Network)',
        'event: a match-up, a day after the last airing and within MLB hours (the next game)',
        'replay: aired first 4 h earlier (YES)'
    ]);
});

test('(a) the guide\'s flags: previously-shown is a replay, live/new/premiere are live', () => {
    assert.deepEqual(resolve(airing(YANKEES, NY('2026-09-26T13:05:00'), { flags: FLAGS.PREVIOUSLY_SHOWN })),
        ['replay: previously shown, says the guide'], 'even inside MLB hours');
    assert.deepEqual(resolve(airing(YANKEES, MORNING, { flags: FLAGS.LIVE })), ['event: a match-up, flagged live in the guide']);
    assert.deepEqual(resolve(airing(YANKEES, MORNING, { flags: FLAGS.NEW })), ['event: a match-up, flagged new in the guide']);
    assert.deepEqual(resolve(airing(YANKEES, MORNING, { flags: FLAGS.PREMIERE })), ['event: a match-up, flagged a premiere in the guide']);
    assert.deepEqual(resolve(airing(YANKEES, MORNING, { flags: FLAGS.PREVIOUSLY_SHOWN | FLAGS.LIVE })), ['replay: previously shown, says the guide']);
});

test('precedence: flags > first airing > a "Live" title > league hours', () => {
    // a flag beats the first airing, both ways
    assert.deepEqual(resolve(airing(YANKEES, EVENING, { flags: FLAGS.PREVIOUSLY_SHOWN }), airing(YANKEES, MORNING)),
        ['replay: previously shown, says the guide', 'replay: outside MLB hours (07:00 America/New_York)'],
        'a replay is never the first airing others are measured from');
    assert.deepEqual(resolve(airing(YANKEES, EVENING), airing(YANKEES, MORNING, { flags: FLAGS.LIVE })),
        ['event: a match-up', 'event: a match-up, flagged live in the guide']);
    // the first airing beats a "Live" title and the hours
    const later = NY('2026-09-25T21:30:00');
    assert.deepEqual(resolve(airing(YANKEES, EVENING, { channel: 'ESPN' }), airing(`LIVE ${YANKEES}`, later)),
        ['event: a match-up', 'replay: aired first 2 h 25 min earlier (ESPN)'], 'inside MLB hours, "Live" in the title, still the second airing');
    // a "Live" title beats the hours
    assert.deepEqual(resolve(airing(`Live: ${YANKEES}`, MORNING)), ['event: a match-up, "live" in the title']);
    // an airing outside hours is not the first airing: the evening game after it is live
    assert.deepEqual(resolve(airing(YANKEES, MORNING), airing(YANKEES, NY('2026-09-26T19:05:00'))),
        ['replay: outside MLB hours (07:00 America/New_York)', 'event: a match-up']);
});

test('only events that name a game are touched: shows, placeholders and replays by title stay as they were', () => {
    assert.deepEqual(resolve(airing('MLB Tonight', MORNING), airing('MLB Classic: Yankees v Red Sox', MORNING),
        airing('MLB: Off Air', MORNING)).map(s => s.split(':')[0]), ['show', 'replay', 'placeholder']);
    assert.equal(resolve(airing('MLB Classic: Yankees v Red Sox', MORNING))[0], 'replay: a game with "classic"');
});

// ---- the MLB 7 am case, end to end ------------------------------------------------------------

const CHANNELS = ['MLB Network', 'ESPN', 'Fox Sports'].map((name, i) => ({ key: `1:c${i}`, order: i, tvgId: `c${i}`, sportChannel: false, name, quality: null }));
const prog = (ch, title, start, flags = null) => ({ channel_id: `c${ch}`, title, start_time: start, end_time: start + 3 * H, categories: '["Baseball"]', flags });
const kindsOf = (progs) => sportsEvents.eventsFromProgrammes(CHANNELS, progs, ['MLB'])
    .filter(e => e.start >= MORNING).map(e => [e.kind, e.kindRule]);

test('Mark\'s MLB 7 am case: an earlier 19:05 airing -> replay; none -> replay by hours; <live/> -> live', () => {
    assert.deepEqual(kindsOf([prog(0, YANKEES, EVENING), prog(1, YANKEES, MORNING)]),
        [['replay', 'replay: aired first 11 h 55 min earlier (MLB Network)']]);
    assert.deepEqual(kindsOf([prog(1, YANKEES, MORNING)]), [['replay', 'replay: outside MLB hours (07:00 America/New_York)']]);
    assert.deepEqual(kindsOf([prog(0, YANKEES, EVENING), prog(1, YANKEES, MORNING, FLAGS.LIVE)]),
        [['event', 'event: a match-up, flagged live in the guide']]);
    // two channels re-airing it at 7 am are one replay item
    const both = sportsEvents.eventsFromProgrammes(CHANNELS, [prog(0, YANKEES, EVENING), prog(1, YANKEES, MORNING), prog(2, 'MLB: Yankees vs Red Sox', MORNING)], ['MLB']);
    assert.deepEqual(both.map(e => [e.kind, e.title, e.channels.length]),
        [['event', 'New York Yankees v Boston Red Sox', 1], ['replay', 'New York Yankees v Boston Red Sox', 2]]);
});

// ---- ingest: the parser, the sync and the database ------------------------------------------

const T = (iso) => new Date(iso).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const XMLTV = `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="mlb"><display-name>MLB Network</display-name><icon src="http://x.invalid/l.png"/></channel>
  <programme start="${T('2026-09-26T11:00:00Z')}" stop="${T('2026-09-26T14:00:00Z')}" channel="mlb">
    <title>${YANKEES}</title><category>Baseball</category><previously-shown start="20260925230500 +0000"/>
  </programme>
  <programme start="${T('2026-09-26T14:00:00Z')}" stop="${T('2026-09-26T15:00:00Z')}" channel="mlb">
    <title>MLB Tonight</title><previously-shown/>
  </programme>
  <programme start="${T('2026-09-26T17:05:00Z')}" stop="${T('2026-09-26T20:05:00Z')}" channel="mlb">
    <title>MLB: Mets v Braves</title><category>Baseball</category><live/>
  </programme>
  <programme start="${T('2026-09-26T20:05:00Z')}" stop="${T('2026-09-26T21:00:00Z')}" channel="mlb">
    <title>Documentary</title><premiere>First showing</premiere><new />
  </programme>
  <programme start="${T('2026-09-26T21:00:00Z')}" stop="${T('2026-09-26T23:00:00Z')}" channel="mlb">
    <title>MLB: Cubs v Cardinals</title><category>Sport</category><category>Live</category>
  </programme>
  <programme start="${T('2026-09-26T23:00:00Z')}" stop="${T('2026-09-27T01:00:00Z')}" channel="mlb">
    <title>Movie</title>
  </programme>
</tv>`;
const EXPECTED = [
    [YANKEES, FLAGS.PREVIOUSLY_SHOWN],
    ['MLB Tonight', FLAGS.PREVIOUSLY_SHOWN],
    ['MLB: Mets v Braves', FLAGS.LIVE],
    ['Documentary', FLAGS.PREMIERE | FLAGS.NEW],
    ['MLB: Cubs v Cardinals', FLAGS.LIVE],
    ['Movie', 0]
];

test('the parser collects the flags, in both the whole-document and the streaming parser', async () => {
    const whole = await epgParser.parse(XMLTV);
    assert.deepEqual(whole.programmes.map(p => [p.title, p.flags]), EXPECTED);
    assert.equal(whole.channels[0].flags, undefined, 'a channel has no flags');
    const { Readable } = require('node:stream');
    const streamed = [];
    for await (const batch of epgParser.parseStreaming(Readable.from([XMLTV]), 2)) streamed.push(...batch.programmes);
    assert.deepEqual(streamed.map(p => [p.title, p.flags]), EXPECTED);
    assert.deepEqual(epgParser.PROGRAMME_FLAGS, { 'previously-shown': FLAGS.PREVIOUSLY_SHOWN, premiere: FLAGS.PREMIERE, new: FLAGS.NEW, live: FLAGS.LIVE });
});

let epgSource, xtreamSource;
before(async () => {
    epgSource = await db.sources.create({ type: 'epg', name: 'Guide', url: 'http://guide.invalid/epg.xml' });
    xtreamSource = await db.sources.create({ type: 'xtream', name: 'Provider', url: 'http://xtream.invalid', username: 'u', password: 'p' });
});
async function withFetch(handler, fn) {
    const originalFetch = global.fetch;
    global.fetch = async (url) => handler(String(url));
    try { return await fn(); } finally { global.fetch = originalFetch; }
}
const stored = (sourceId) => sqlite.getDb().prepare('SELECT title, flags FROM epg_live WHERE source_id = ? ORDER BY start_time')
    .all(sourceId).map(r => [r.title, r.flags ?? 0]);

test('an older database gains the flags column, and its epg_live view is made again with it', () => {
    const d = sqlite.getDb();
    assert.ok(d.prepare('PRAGMA table_info(epg_programs)').all().some(c => c.name === 'flags'));
    const view = d.prepare('PRAGMA table_info(epg_live)').all().map(c => c.name);
    assert.ok(view.includes('flags') && view.includes('categories'));
    assert.deepEqual({ ...d.prepare('SELECT title, flags FROM epg_live WHERE source_id = 99').get() }, { title: 'Old programme', flags: null });
    sqlite.initSchema();
    assert.ok(d.prepare('PRAGMA table_info(epg_live)').all().some(c => c.name === 'flags'), 'opening again leaves it alone');
});

test('an XMLTV source sync and an Xtream sync (xmltv.php) store the flags', async () => {
    await withFetch(() => new Response(XMLTV), () => sync.syncSource(epgSource.id));
    assert.deepEqual(stored(epgSource.id), EXPECTED);
    await withFetch((url) => new Response(url.includes('xmltv.php') ? XMLTV : '[]'), () => sync.syncSource(xtreamSource.id));
    assert.deepEqual(stored(xtreamSource.id), EXPECTED);
    const raw = sqlite.getDb().prepare(`SELECT flags FROM epg_programs WHERE source_id = ? AND title = 'Movie'`).get(epgSource.id);
    assert.equal(raw.flags, null, 'no flags is NULL');
});

test('a build reads the 36 h before now, so a re-air inside MLB hours is told from last night\'s game', async () => {
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden)
               VALUES (?, 600, ?, 'live', ?, 'Sport', ?, ?, ?, 0)`).run('600:a', 'a', 'MLB Network', 1, 'sa', 'live.a');
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 600, ?, ?, ?, ?)');
    const afternoon = NY('2026-09-26T13:00:00');
    ins.run('live.a', EVENING, EVENING + 3 * H, YANKEES, '["Baseball"]');       // ended 15 h before
    ins.run('live.a', afternoon, afternoon + 3 * H, YANKEES, '["Baseball"]');   // inside MLB hours
    sportsEvents.reset();
    const { events } = await sportsEvents.eventsFor({ now: afternoon + 10 * M, hours: 6, withRule: true, include: 'all' });
    const game = events.filter(e => e.title === 'New York Yankees v Boston Red Sox');
    assert.deepEqual(game.map(e => [e.kind, e.kindRule, e.live]),
        [['replay', 'replay: aired first 17 h 55 min earlier (MLB Network)', true]], 'last night\'s game is not listed, but counted');
});

// 0293: guide evidence, including the overnight replay Mark watched.
test('Fox Cricket 501 evidence is live during play and replay overnight', () => {
    const fx = require('./fixtures/sports-export.json').foxCricket501;
    const start = Date.parse('2026-10-27T08:00Z');
    const aliases = name => [classify.parseSide(name)];
    const fixture = { start, end: start + 5 * 24 * H, teamsAliases: [aliases('South Africa'), aliases('Australia')] };
    const data = new Map([['Cricket', { fixtures: [fixture, { start: start - 48 * H, end: start - 42 * H, teamsAliases: [aliases('Pakistan'), aliases('Sri Lanka')] }], teamsAliases: [], coverage: { from: start - 48 * H, to: start + 7 * 24 * H, at: start } }]]);
    const channels = [{ key: '8:fox', order: 0, tvgId: 'fox', name: fx.channel, sportChannel: false }];
    const rows = fx.programmes.map(r => ({ channel_id: 'fox', title: r.title, start_time: Date.parse(r.start), end_time: Date.parse(r.end), flags: r.flags }));
    const events = sportsEvents.eventsFromProgrammes(channels, rows, ['Cricket', "Women's Cricket"], data); // #195: the women's games too
    for (const row of fx.programmes) {
        const event = events.find(e => e.aliases.includes(row.title) && e.start === Date.parse(row.start));
        assert.equal(event?.kind, row.kind, `${row.start}: ${row.title}`);
    }
    for (const [at, flags, expected] of [
        ['2026-10-28T07:50Z', 0, true], ['2026-10-28T07:30Z', 0, true],
        ['2026-10-28T07:29Z', 0, true], ['2026-10-29T08:00Z', 0, true], ['2026-10-29T08:30Z', 0, true],
        ['2026-10-29T08:31Z', 0, true], ['2026-10-29T13:30Z', classify.FLAGS.LIVE, true],
        ['2026-10-28T01:00Z', 0, false], ['2026-10-27T22:00Z', 0, false],
        ['2026-11-02T08:00Z', classify.FLAGS.LIVE, false]
    ]) {
        const a = airing('Test : South Africa v Australia', Date.parse(at), { league: 'Cricket', hours: 1, flags });
        assert.equal(classify.fixtureVerdict(a, data.get('Cricket'), start)?.live, expected, at);
    }
});

/** The Day 2 evidence (#22, #23): Fox Cricket 501's rows of 28 Oct against both stored ESPN fixtures, as the build sees them. */
function foxCricketDay2(issue) {
    const fx = require('./fixtures/sports-export.json').foxCricketDay2;
    const { toFixture, teamAliasSides } = load('services/sportsFixtures.mts');
    const fixtures = fx.fixtures.map(f => toFixture({ start: Date.parse(f.start), end: Date.parse(f.end), teams: f.teams }));
    // The league's known teams, as the stored cricket teams gave them: both sides of each fixture.
    const teamsAliases = fx.fixtures.flatMap(f => f.teams).map(teamAliasSides);
    const at = Date.parse('2026-10-28T00:30Z');
    const data = new Map([['Cricket', { fixtures, teamsAliases, coverage: { from: at - 48 * H, to: at + 7 * 24 * H, at } }]]);
    const channels = [{ key: '8:fox', order: 0, tvgId: 'fox', name: fx.channel, sportChannel: false }];
    const rows = fx.programmes.map(r => ({ channel_id: 'fox', title: r.title, start_time: Date.parse(r.start), end_time: Date.parse(r.end), flags: r.flags }));
    const events = sportsEvents.eventsFromProgrammes(channels, rows, ['Cricket', "Women's Cricket"], data); // #195: the women's games too
    return fx.programmes.filter(r => r.issue === issue).map(row => {
        const event = events.find(e => e.aliases.includes(row.title) && e.start <= Date.parse(row.start) && e.end >= Date.parse(row.end));
        return { row, kind: event?.kind, why: event?.kindRule };
    });
}

// #23 (FR-20): "D2 S1" is a stage, not part of Australia's name; RSA is South Africa; and the guide's live flag beats
// "ESPN has no such game" (an absence, not a presence).
test('#23: Fox Cricket Day 2 sessions flagged live are live, and credited to the Test', () => {
    for (const { row, kind, why } of foxCricketDay2(23)) {
        assert.equal(kind, row.kind, `${row.start} ${row.title}: ${why}`);
        assert.match(why, /ESPN: the game started/, `${row.title}: matched to a fixture (${why})`);
        assert.doesNotMatch(why, /Wed 12:00 am/, `${row.title}: the Test, not the Sheffield Shield game (${why})`);
    }
    for (const [title, second] of [['Test : RSA v AUS 3rd Test D2 S1', 'AUS'], ['RSA v AUS 3rd Test Day 2 Session 1', 'AUS']]) {
        assert.equal(classify.parseMatchup(title)?.[1].name, second, title);
    }
    // ESPN knowing both teams and listing no game is an absence; the guide's explicit live flag outweighs it.
    const at = Date.parse('2026-10-28T08:30Z');
    const known = name => [classify.parseSide(name)];
    const data = new Map([['Cricket', { fixtures: [], teamsAliases: [known('Pakistan'), known('Sri Lanka')],
        coverage: { from: at - 24 * H, to: at + 24 * H, at } }]]);
    const flagged = airing('Pakistan v Sri Lanka', at, { league: 'Cricket', flags: classify.FLAGS.LIVE });
    const unflagged = airing('Pakistan v Sri Lanka', at + 30 * 24 * H, { league: 'Cricket' });
    classify.resolveLive([flagged], data, at);
    assert.equal(flagged.kind, 'event', flagged.why);
    data.get('Cricket').coverage = { from: at, to: at + 32 * 24 * H, at: at + 30 * 24 * H };
    classify.resolveLive([unflagged], data, at + 30 * 24 * H);
    assert.equal(unflagged.kind, 'replay', 'without the flag, "no such game" still decides');
});

// #22 (FR-19): the nearer Sheffield Shield game (South Australia v Western Australia) matched "South Africa v Australia"
// only fuzzily (ESPN's "SOA" by its letters, "Australia" inside "Western Australia"); the Test matches both sides exactly.
test('#22: an exact two-team fixture match beats a nearer fuzzy one (the Test, not the Sheffield Shield game)', () => {
    for (const { row, kind, why } of foxCricketDay2(22)) {
        assert.equal(kind, row.kind, `${row.start} ${row.title}: ${why}`);
        assert.doesNotMatch(why, /Wed 12:00 am/, `${row.start}: the Test, not the Sheffield Shield game (${why})`);
    }
});

test('multi-day cricket fixtures do not label overnight blocks live', () => {
    const firstBall = Date.parse('2026-10-27T08:00Z');
    const aliases = name => [classify.parseSide(name)];
    const data = { fixtures: [{ start: firstBall, end: firstBall + 5 * 24 * H, teamsAliases: [aliases('South Africa'), aliases('Australia')] }],
        coverage: { from: firstBall, to: firstBall + 7 * 24 * H, at: firstBall } };
    for (const time of ['2026-10-27T22:00Z', '2026-10-28T01:00Z', '2026-10-28T04:00Z']) {
        const a = airing('Cricket: South Africa v Australia', Date.parse(time), { league: 'Cricket' });
        assert.equal(classify.fixtureVerdict(a, data, firstBall).live, false, time);
    }
});

test('multi-day Tests keep unflagged lunch, tea and delayed-start blocks live on day one and later days', () => {
    const firstBall = Date.parse('2026-10-27T08:00Z');
    const aliases = name => [classify.parseSide(name)];
    const data = { fixtures: [{ start: firstBall, end: firstBall + 5 * 24 * H,
        teamsAliases: [aliases('South Africa'), aliases('Australia')] }],
        coverage: { from: firstBall - H, to: firstBall + 7 * 24 * H, at: firstBall } };
    for (const day of ['2026-10-27', '2026-10-28', '2026-10-29']) {
        for (const [time, hours, expected] of [['09:15', 2, true], ['10:40', 2, true], ['13:00', 2.5, true],
            ['15:59', 1, true], ['16:00', 1, false], ['18:00', 1, false], ['22:00', 1, false]]) {
            const a = airing('Test : South Africa v Australia', Date.parse(`${day}T${time}Z`), { league: 'Cricket', hours, flags: 0 });
            assert.equal(classify.fixtureVerdict(a, data, firstBall)?.live, expected, `${day} ${time}`);
        }
    }
});

// #231: a merged event took the wordiest team names: RDS's "Jaguars de Jacksonville v Ravens de Baltimore" over the
// "Jacksonville Jaguars at Baltimore Ravens" that most of its listings used. The names most listings give win.
test('#231: a merged game is titled with the team names most of its listings use', () => {
    const at = Date.parse('2026-11-06T01:15:00Z');
    const nfl = (ch, title) => ({ channel_id: `c${ch}`, title, start_time: at, end_time: at + 3 * H, categories: null, flags: null });
    const merged = sportsEvents.eventsFromProgrammes(CHANNELS, [nfl(0, 'NFL Football - Jacksonville Jaguars at Baltimore Ravens'),
        nfl(1, 'NFL Football - Jacksonville Jaguars at Baltimore Ravens'), nfl(2, 'Football NFL - Jaguars de Jacksonville c. Ravens de Baltimore')],
    ['NFL']).filter(e => e.kind === 'event');
    assert.deepEqual(merged.map(e => [e.title, e.channels.length]), [['Jacksonville Jaguars v Baltimore Ravens', 3]]);
});

// #338: Sky Sport NZ titles New Zealand's men "Blackcaps" ("Blackcaps v India", Sky Sport 5, 16 Nov 2026 17:00 UTC, a replay
// of the 5th ODI of 15 Nov). ESPN's aliases are only "New Zealand"/"NZ", so no fixture matched and the airing was a live event.
test('#338: a cricket nickname ESPN lacks (Blackcaps) matches its nation, so a replay is a replay; other sports keep their names', () => {
    const { cardFixture } = load('services/sportsFixtures.mts');
    const card = (league, start, a, b) => ({ league, start, fixture: { end: null, locations: [a, b] },
        competitors: [{ name: a, aliases: [a] }, { name: b, aliases: [b] }] });
    const fixtures = [card('Cricket', Date.parse('2026-11-15T02:00Z'), 'New Zealand', 'India'),
        card('Cricket', Date.parse('2026-11-18T22:00Z'), 'New Zealand', 'India')].map(cardFixture);
    const at = Date.parse('2026-11-16T17:00Z');
    const data = new Map([['Cricket', { fixtures, teamsAliases: fixtures.flatMap(f => f.teamsAliases), coverage: { from: at - 72 * H, to: at + 7 * 24 * H, at } }]]);
    const channels = [{ key: '8:ss5', order: 0, tvgId: 'ss5', name: 'Sky Sport 5', sportChannel: false }];
    const rows = [{ channel_id: 'ss5', title: 'Intl Cricket: Blackcaps v India', start_time: at, end_time: at + 4 * H, flags: 0 }];
    const events = sportsEvents.eventsFromProgrammes(channels, rows, ['Cricket'], data);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'replay', events[0].kindRule);
    assert.match(events[0].kindRule, /ESPN/);
    // White Ferns are New Zealand's women, Proteas South Africa, Windies the West Indies; never outside cricket.
    const side = (league, name, nick) => cardFixture(card(league, at, name, 'India')).teamsAliases[0]
        .some(s => classify.teamMatch(classify.parseSide(nick), s));
    assert.ok(side("Women's Cricket", 'New Zealand Women', 'White Ferns'));
    assert.ok(side('Cricket', 'South Africa', 'Proteas'));
    assert.ok(side('Cricket', 'West Indies', 'Windies'));
    assert.ok(!side('Cricket', 'New Zealand', 'White Ferns'), "the women's nickname is not the men's side");
    assert.ok(!side('Rugby', 'New Zealand', 'Blackcaps'), "another sport's New Zealand is not the Blackcaps");
});

// ---- 22 Dec 2026: Coming up listed a finished Test's repeats, an off-season AFL replay and G League games as the NBA's ----

/** Australia v New Zealand, 2nd Test: over on 21 Dec at 08:15Z, ESPN's end a day and a half later. */
function finishedTest(over = Date.parse('2026-12-21T08:15Z')) {
    const { cardFixture } = load('services/sportsFixtures.mts');
    const team = (name, code) => ({ name, aliases: [name, code] });
    const start = Date.parse('2026-12-17T00:30Z');
    const card = { id: 'espn:cricket/1:1', league: 'Cricket', start, end: null, format: 'test', title: 'Australia v New Zealand',
        fixture: { end: Date.parse('2026-12-22T23:59Z'), locations: [null, null] }, competitors: [team('Australia', 'AUS'), team('New Zealand', 'NZ')] };
    const at = Date.parse('2026-12-22T04:20Z');
    return { at, start, card, data: new Map([['Cricket', { fixtures: [cardFixture(card, over)], teamsAliases: [],
        coverage: { from: at - 6 * 24 * H, to: at + 72 * H, at } }]]) };
}
const kindOf = (title, start, league, data, now, flags = 0, hours = 1) => {
    const a = airing(title, start, { league, flags, hours });
    classify.resolveLive([a], data, now);
    return a.kind;
};

test('a Test\'s repeats after its result are replays, flagged live or not; its last session was live', () => {
    const { at, data } = finishedTest();
    const title = 'Test : Australia v New Zealand 2nd Test Day 5';
    assert.equal(kindOf(title, Date.parse('2026-12-22T04:45Z'), 'Cricket', data, at), 'replay');
    assert.equal(kindOf('Test : Australia v New Zealand 2nd Test Day 4', Date.parse('2026-12-22T03:45Z'), 'Cricket', data, at), 'replay');
    assert.equal(kindOf(title, Date.parse('2026-12-21T08:30Z'), 'Cricket', data, at, FLAGS.LIVE), 'replay', 'starts after the result');
    assert.equal(kindOf(title, Date.parse('2026-12-21T05:30Z'), 'Cricket', data, at, 0, 2.5), 'event', 'the last session was play');
    assert.equal(kindOf(title, Date.parse('2026-12-21T05:30Z'), 'Cricket', finishedTest(null).data, at, 0, 2.5), 'event', 'no result known');
});

test('an earlier day of a Test shown during a later day\'s play is a replay; that day\'s own play and a live flag are not', () => {
    const { start, data } = finishedTest(null);
    const day4 = start + 3 * 24 * H;
    for (const [title, flags, kind] of [
        ['Test : AUS v NZ Second Test Day 1', 0, 'replay'], ['Test : AUS v NZ 2nd Test D2 S1', 0, 'replay'],
        ['Test : AUS v NZ Second Test Day 4', 0, 'event'], ['Test : AUS v NZ Second Test', 0, 'event'],
        ['Test : AUS v NZ Second Test Day 3', FLAGS.LIVE, 'event']
    ]) assert.equal(kindOf(title, day4 + 15 * M, 'Cricket', data, day4, flags), kind, title);
});

test('a one-day match with an ESPN end a day later is not a match of several days', () => {
    const { card, start, at } = finishedTest(null);
    const { cardFixture } = load('services/sportsFixtures.mts');
    const data = format => new Map([['Cricket', { fixtures: [cardFixture({ ...card, format })], teamsAliases: [], coverage: { from: start - 48 * H, to: at, at } }]]);
    const next = start + 24 * H;
    assert.equal(kindOf('Australia v New Zealand', next, 'Cricket', data('t20'), next), 'replay');
    assert.equal(kindOf('Australia v New Zealand', next, 'Cricket', data('test'), next), 'event');
    assert.equal(kindOf('Australia v New Zealand', next, 'Cricket', data(null), next), 'event', 'no format given: as before');
});

test('a side that is one of the league\'s teams is not another team by its letters (South Africa is not SRI)', () => {
    const side = (...names) => names.map(n => classify.parseSide(n));
    const at = Date.parse('2026-12-22T13:30Z');
    const india = side('India', 'IND'), sri = side('Sri Lanka', 'SRI'), africa = side('South Africa', 'RSA');
    const data = { fixtures: [{ start: at, end: null, teamsAliases: [india, sri] }], teamsAliases: [india, sri, africa],
        coverage: { from: at - H, to: at + H, at } };
    const verdict = title => classify.fixtureVerdict(airing(title, at, { league: 'Cricket' }), data, at);
    assert.equal(verdict('South Africa v India'), null, 'not the India v Sri Lanka game');
    assert.equal(verdict('SRI v IND')?.live, true);
    // a roster name the card does not spell ("LA Lakers") is still the same team
    const roster = side('Los Angeles Lakers', 'LA Lakers', 'LAL'), celtics = side('Boston Celtics', 'BOS');
    const nba = { fixtures: [{ start: at, end: null, teamsAliases: [side('Los Angeles Lakers', 'LAL'), celtics] }],
        teamsAliases: [roster, celtics], coverage: data.coverage };
    assert.equal(classify.fixtureVerdict(airing('LA Lakers v Boston Celtics', at, { league: 'NBA' }), nba, at)?.live, true);
});

test('off season, a round or final only the guide\'s flag calls live is a game ESPN does not list, never a certain replay', () => {
    const at = Date.parse('2026-12-23T01:00Z');
    const side = (...names) => names.map(n => classify.parseSide(n));
    const swans = side('Sydney Swans', 'Sydney'), tigers = side('Richmond Tigers', 'Richmond'), cats = side('Geelong Cats'), blues = side('Carlton Blues');
    const data = fixtures => new Map([['AFL', { fixtures, teamsAliases: [swans, tigers, cats, blues], coverage: { from: at - 33 * H, to: at + 51 * H, at } }]]);
    const read = (title, fixtures = [], flags = FLAGS.LIVE) => { const a = airing(title, at, { league: 'AFL', flags }); classify.resolveLive([a], data(fixtures), at); return [a.kind, a.unlisted === true]; };
    assert.deepEqual(read('AFL : Round 23, Sydney v Richmond'), ['event', true]);
    assert.deepEqual(read('AFL : Grand Final, Sydney v Richmond'), ['event', true], 'a final moved is not lost');
    assert.deepEqual(read('AFL : Round 23, Sydney v Richmond', [], 0), ['replay', false], 'no flag: a repeat, listed as one');
    assert.deepEqual(read('AFL : Sydney v Richmond'), ['event', false], 'a practice match ESPN may not list');
    assert.deepEqual(read('AFL : Round 23, Sydney v Richmond', [{ start: at + 24 * H, end: null, teamsAliases: [cats, blues] }]), ['event', false], 'in season the live flag stands');
});

test('competitions that share a name are kept apart, and cricket wrap shows are shows', () => {
    for (const [title, league] of [
        ['NBA G League Basketball - Winter Showcase: Westchester Knicks vs. Texas Legends', 'NBA G League'],
        ['NBA: New York Knicks v Utah Jazz', 'NBA'],
        ['CAF Champions League: ES Tunis v Atletico Petroleos', null],
        ['UEFA Champions League: Arsenal v Inter', 'Champions League'],
        ["Women's One-Day International Cricket - South Africa vs. India", "Women's Cricket"],
        ['T20I : New Zealand Women v Bangladesh Women', "Women's Cricket"], ['T20I : New Zealand v Bangladesh', 'Cricket'],
        ['One-Day International Cricket - South Africa vs. India', 'Cricket']
    ]) assert.equal(classify.detectLeague(title), league, title);
    for (const title of ['Test Wrap : Australia v New Zealand 2nd Test', "Keepin' It Cricket - Australia v New Zealand, 2nd Test Day 5"])
        assert.equal(classify.classifyKind({ title }).kind, 'show', title);
    const follow = ['NBA'];
    const channels = [{ key: '1:n', order: 0, tvgId: 'n', name: 'NBA TV', sportChannel: false }];
    const start = Date.parse('2026-12-22T18:30Z');
    const rows = ['NBA G League Basketball - Winter Showcase: Westchester Knicks vs. Texas Legends', 'NBA: New York Knicks v Utah Jazz']
        .map((title, i) => ({ channel_id: 'n', title, start_time: start + i * 3 * H, end_time: start + (i + 1) * 3 * H, flags: FLAGS.LIVE }));
    assert.deepEqual(sportsEvents.eventsFromProgrammes(channels, rows, follow, new Map()).map(e => e.league), ['NBA'], 'only the NBA game');
});

// ---- 22 Dec 2026, Codex on 4.2.1: a real live game must not be read as a replay ----

test('a finish seen within half an hour of the start is no finish: the game stays live', () => {
    const { start, data } = finishedTest(Date.parse('2026-12-17T00:45Z'));
    assert.equal(kindOf('Australia v New Zealand', start + 20 * M, 'Cricket', data, start), 'event');
});

test('a one-day match resumed on its reserve day is live while it is not finished', () => {
    const { card, start, at } = finishedTest(null);
    const { cardFixture } = load('services/sportsFixtures.mts');
    const kind = (over, flags) => kindOf('Australia v New Zealand', start + 24 * H, 'Cricket',
        new Map([['Cricket', { fixtures: [cardFixture({ ...card, format: 'odi' }, over)], teamsAliases: [], coverage: { from: start - 48 * H, to: at, at } }]]), start + 24 * H, flags);
    assert.equal(kind(null, FLAGS.LIVE), 'event');
    assert.equal(kind(null, 0), 'replay', 'the guide does not say it is live');
    assert.equal(kind(start + 8 * H, FLAGS.LIVE), 'replay', 'finished on its day');
    assert.equal(kind(null, FLAGS.LIVE | FLAGS.PREVIOUSLY_SHOWN), 'replay', 'shown before, says the guide');
    const evening = kindOf('Australia v New Zealand', start + 10 * H, 'Cricket', new Map([['Cricket', { fixtures: [cardFixture({ ...card, format: 'odi' }, null)],
        teamsAliases: [], coverage: { from: start - 48 * H, to: at, at } }]]), start + 10 * H, FLAGS.LIVE);
    assert.equal(evening, 'replay', 'the same evening: a repeat');
});

test('one-day cricket joined late or listed by innings is live while the match can still be on', () => {
    const { card, start, at } = finishedTest(null);
    const { cardFixture } = load('services/sportsFixtures.mts');
    const kind = (format, hours, over = null, flags = FLAGS.LIVE) => kindOf('Australia v New Zealand', start + hours * H, 'Cricket',
        new Map([['Cricket', { fixtures: [cardFixture({ ...card, format }, over)], teamsAliases: [], coverage: { from: start - 48 * H, to: at, at } }]]), start + hours * H, flags);
    assert.equal(kind('odi', 4), 'event', 'the second innings of a one-day match');
    assert.equal(kind('t20', 3.5), 'event', 'a T20 joined late');
    assert.equal(kind('t20', 5), 'replay', 'a T20 is over by then');
    assert.equal(kind('t20', 3.5, start + 3.25 * H), 'replay', 'seen to finish before it');
    assert.equal(kind('odi', 4, null, 0), 'replay', 'not flagged live');
    assert.equal(kind('odi', 4, null, FLAGS.LIVE | FLAGS.PREVIOUSLY_SHOWN), 'replay', 'shown before, says the guide');
});

test('a club the roster and the fixture name differently is one team by its ESPN id', () => {
    const side = (...names) => names.map(n => classify.parseSide(n)), at = Date.parse('2026-12-22T20:00Z');
    const data = ids => ({ fixtures: [{ start: at - 48 * H, end: null, teamIds: [ids, '160'], teamsAliases: [side('Lyonnais', 'Olympique Lyon'), side('Paris Saint-Germain')] }],
        teamsAliases: [side('Lyon', 'OL'), side('Paris Saint-Germain')], teamIds: ['167', '160'], coverage: { from: at - 72 * H, to: at + 72 * H, at } });
    const read = d => classify.fixtureVerdict(airing('Lyon v Paris Saint-Germain', at, { league: 'Champions League', flags: FLAGS.LIVE }), d, at);
    assert.deepEqual([read(data('167')).live, read(data('167')).absence], [false, undefined], 'the game two days ago: a repeat, whatever the flag');
    assert.equal(read(data('999')).absence, true, 'another club: not that game');
});

// #504
test('a club ESPN\'s fixture gives a name with no word of the guide\'s is that team by its id; another club\'s fixture is not', () => {
    const side = (...names) => names.map(n => classify.parseSide(n)), at = Date.parse('2026-12-22T20:00Z');
    const data = id => ({ fixtures: [{ start: at - 48 * H, end: null, teamIds: ['160', id], teamsAliases: [side('Paris Saint-Germain'), side('Internazionale')] }],
        teamsAliases: [side('Milan Nerazzurri', 'Nerazzurri'), side('Paris Saint-Germain')], teamIds: ['110', '160'], coverage: { from: at - 72 * H, to: at + 72 * H, at } });
    const read = (id, title = 'Nerazzurri v Paris Saint-Germain') => classify.fixtureVerdict(airing(title, at, { league: 'Champions League', flags: FLAGS.LIVE }), data(id), at);
    assert.deepEqual([read('110').live, read('110').absence], [false, undefined], 'the game two days ago: a repeat, whatever the flag');
    assert.equal(read('999').absence, true, 'another club\'s');
    assert.equal(read(null).absence, true, 'no id to go by');
    assert.equal(read('110', 'Nerazzurri v Marseille'), null, 'one side is not the game');
});

// #506: NZ v Bangladesh, the guide of 22 Dec 2026
test('a short programme about a match makes the match no repeat, and is no game of its own the day after', () => {
    const title = 'Rugby: Wallabies v All Blacks', match = MORNING + 24 * H;
    for (const league of ['Rugby', "Women's Cricket"]) {
        const got = resolve(airing(title, match - 14 * H, { hours: 1, league }), airing(title, match, { hours: 9, league }), airing(title, match + 23 * H, { hours: 1, league }));
        assert.match(got[1], /^event/, league);
        assert.match(got[2], /^replay: a short programme/, league);
    }
    assert.match(resolve(airing(title, match, { hours: 3 }), airing(title, match + 12 * H, { hours: 9 }))[1], /^replay/, 'a match listed for three hours is no programme about it');
    assert.match(resolve(airing(title, match, { hours: 3 }), airing(title, match + 10 * M, { hours: 1 }))[1], /^event/, 'an event channel\'s short slot at the same time');
});

// #528
test('a game ESPN has not set the time of: how far its airing is from that time does not make it a repeat', () => {
    const side = (...names) => names.map(n => classify.parseSide(n)), at = Date.parse('2026-12-22T09:00Z');
    const data = fixture => new Map([['AFL', { fixtures: [{ end: null, teamsAliases: [side('Collingwood'), side('Carlton')], ...fixture }], teamsAliases: [side('Collingwood'), side('Carlton')],
        coverage: { from: at - 72 * H, to: at + 72 * H, at } }]]);
    const kind = (fixture, flags = 0) => { const a = airing('AFL: Collingwood v Carlton', at, { flags }); classify.resolveLive([a], data(fixture), at); return a.kind; };
    assert.equal(kind({ start: at - 7 * H }), 'replay', 'a time that is set');
    assert.equal(kind({ start: at - 7 * H, unset: true }), 'event');
    assert.equal(kind({ start: at + 7 * H, unset: true }), 'event');
    assert.equal(kind({ start: at - 7 * H, unset: true }, FLAGS.PREVIOUSLY_SHOWN), 'replay', 'the guide says so');
    assert.equal(kind({ start: at - 7 * H, unset: true, over: at - 4 * H }, FLAGS.LIVE), 'replay', 'the game is over');
    assert.equal(kind({ start: at - 48 * H, unset: true }), 'replay', 'another day\'s');
});
