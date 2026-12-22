const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 0161-0163 (C-I): ESPN's free public scoreboard JSON as the source of truth for real
// kickoff/session times, so sportsClassify.resolveLive does not have to guess live vs replay
// from the guide alone. services/sportsFixturesEspn.mts is the ESPN provider (fetch only);
// services/sportsFixtures.mts fetches only the leagues that matter, stores them in SQLite,
// refreshes every 30 min and after an EPG sync, and turns stored rows into the snapshot
// resolveLive's new first rule (fixtureVerdict) reads. The old code has none of this: no
// sport_fixtures table, no ESPN rule, and every league is on the heuristics regardless of
// what a fixture would say.
//
// The recorded responses in test/fixtures/espn/ are real ESPN answers (28 Sept 2026, trimmed
// to what these tests need), not fabricated - so the shapes this code has to survive (missing
// `location`, no `endDate`, F1's per-session competitions, cricket's embedded `teams`) are the
// real ones, not a convenient guess at them.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-sports-fixtures-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const perf = require('./helpers/perf'); // a speed budget: see helpers/perf.js
const sqlite = load('db/sqlite');
const classify = load('services/sportsClassify.mts');
const espn = load('services/sportsFixturesEspn.mts');
const fixtures = load('services/sportsFixtures.mts');

after(() => {
    fixtures.stopBackgroundRefresh();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

const FX = path.join(__dirname, 'fixtures/espn');
const readFx = (name) => JSON.parse(fs.readFileSync(path.join(FX, `${name}.json`), 'utf8'));
// #195 (D-41): the International cricket groups take a series by its matches' international class; the captured panel
// kept no events, so its first series (24377) is given a men's T20I here, as an international tour's would have.
const intl = (id, classId = 3) => ({ leagues: [{ id, name: `Series ${id}` }], events: [{ competitions: [{ class: { internationalClassId: String(classId) } }] }] });
function cricketPanel() {
    const panel = readFx('cricket-scorepanel');
    panel.scores[0].events = intl('24377').events;
    for (const block of panel.scores.slice(1)) block.events = intl('0', 0).events; // the others: domestic, so neither group's
    return panel;
}
const H = 60 * 60 * 1000;
const M = 60 * 1000;
// #272 (0551): while the score collector is on, snapshot() reads its store (test/sport-facts-from-catalog.test.js); this
// file pins the fixture refresh's own store, which is what snapshot() reads with the collector off (PIGTV_SPORTS_DASHBOARD=0).
function legacySnapshot(leagues) {
    const was = process.env.PIGTV_SPORTS_DASHBOARD;
    process.env.PIGTV_SPORTS_DASHBOARD = '0';
    try { return fixtures.snapshot(leagues); } finally { if (was === undefined) delete process.env.PIGTV_SPORTS_DASHBOARD; else process.env.PIGTV_SPORTS_DASHBOARD = was; }
}

/** Serve `handlers[urlSubstring] = json` (first match wins) from global.fetch, restoring it after `fn`. */
async function withEspn(handlers, fn) {
    // Each scenario is an independent upstream timeline; do not leak a simulated 5xx cooldown into another one.
    load('services/espnRequestPolicy.mts').reset();
    const original = global.fetch;
    global.fetch = async (url) => {
        const key = Object.keys(handlers).find(k => String(url).includes(k));
        if (key === undefined) return { ok: false, status: 404, json: async () => ({ code: 404 }) };
        const v = handlers[key];
        if (v === null) return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => v };
    };
    try { return await fn(); } finally { global.fetch = original; load('services/espnRequestPolicy.mts').reset(); }
}

// ---- the ESPN provider, on real recorded responses -------------------------------------------

test('recordsFromScoreboard: one record per event, several for F1 (one per session)', () => {
    const nfl = espn.recordsFromScoreboard(readFx('nfl-20260927'));
    assert.equal(nfl.length, 4);
    const lacBuf = nfl.find(r => r.id === '401872953');
    assert.equal(lacBuf.start, Date.parse('2026-09-27T17:00Z'));
    assert.equal(lacBuf.sessionAbbr, 'STD', 'stored, but toFixture() ignores it once real teams are present');
    assert.deepEqual(lacBuf.teams.map(t => t.displayName).sort(), ['Buffalo Bills', 'Los Angeles Chargers']);

    const f1 = espn.recordsFromScoreboard(readFx('f1-scoreboard'));
    assert.equal(f1.length, 5, 'FP1, FP2, FP3, Qual, Race');
    assert.deepEqual(f1.map(r => r.sessionAbbr), ['FP1', 'FP2', 'FP3', 'Qual', 'Race']);
    assert.equal(f1[0].eventName, 'Qatar Airways Azerbaijan Grand Prix');
    assert.equal(f1[4].start, Date.parse('2026-09-26T11:00Z'));
    assert.equal(f1[0].teams, null, 'athletes, not teams - never mistaken for a match-up');
});

test('a multi-day cricket match keeps its real endDate; a same-day one has none', () => {
    const [test19] = espn.recordsFromScoreboard(readFx('cricket-24377-20260927'));
    assert.equal(test19.start, Date.parse('2026-09-27T04:00Z'));
    assert.equal(test19.end, Date.parse('2026-10-01T23:59Z'));
    assert.deepEqual(test19.teams.map(t => t.displayName).sort(), ['Australia Under-19s', 'India Under-19s']);

    const [nba] = espn.recordsFromScoreboard(readFx('nba-20261003'));
    assert.equal(nba.end, null);
});

test('teamsFromScoreboard: cricket carries its own team list; other sports are read from the competitors', () => {
    const ipl = espn.teamsFromScoreboard(readFx('ipl-scoreboard'));
    assert.ok(ipl.some(t => t.displayName === 'Chennai Super Kings'));
    const nfl = espn.teamsFromScoreboard(readFx('nfl-20260927'));
    assert.ok(nfl.some(t => t.displayName === 'Buffalo Bills' && t.abbreviation === 'BUF'));
});

test('fetchScoreboard: one request per UTC day the window touches, malformed/missing fields never throw', async () => {
    await withEspn({ 'dates=20260927': readFx('nfl-20260927') }, async () => {
        const r = await espn.fetchScoreboard('football/nfl', Date.parse('2026-09-27T00:00Z'), Date.parse('2026-09-27T23:00Z'));
        assert.equal(r.ok, true);
        assert.equal(r.records.length, 4);
        assert.ok(r.teams.some(t => t.displayName === 'Buffalo Bills'));
    });
    // one day 404s, the other answers: the good day is still returned (defensive: one bad day
    // never loses the others)
    await withEspn({ 'dates=20260927': readFx('nfl-20260927') }, async () => {
        const r = await espn.fetchScoreboard('football/nfl', Date.parse('2026-09-26T00:00Z'), Date.parse('2026-09-27T23:00Z'));
        assert.equal(r.ok, true);
        assert.equal(r.records.length, 4);
    });
    // every day fails
    await withEspn({}, async () => {
        const r = await espn.fetchScoreboard('football/nfl', Date.parse('2026-09-27T00:00Z'), Date.parse('2026-09-27T23:00Z'));
        assert.equal(r.ok, false);
    });
    // garbage shapes: never throws
    await withEspn({ 'dates=20260927': { events: [{ id: 1, competitions: 'nope' }, null, { competitions: [{ date: 'not-a-date' }] }] } }, async () => {
        const r = await espn.fetchScoreboard('football/nfl', Date.parse('2026-09-27T00:00Z'), Date.parse('2026-09-27T23:00Z'));
        assert.equal(r.ok, true);
        assert.deepEqual(r.records, []);
    });
});

test('fetchTeams: the /teams shape; a cricket league 404s there (real ESPN behaviour), reported as a plain failure', async () => {
    await withEspn({ '/football/nfl/teams': readFx('teams-nfl') }, async () => {
        const r = await espn.fetchTeams('football/nfl');
        assert.equal(r.ok, true);
        assert.ok(r.teams.some(t => t.displayName === 'Arizona Cardinals'));
    });
    await withEspn({}, async () => {
        const r = await espn.fetchTeams('cricket/8048');
        assert.equal(r.ok, false);
    });
});

test('discoverCricketSeries: today\'s active series and their league ids, from the scorepanel', async () => {
    await withEspn({ scorepanel: cricketPanel() }, async () => {
        const r = await espn.discoverCricketSeries();
        assert.equal(r.ok, true);
        assert.ok(r.series.some(s => s.id === '24377'));
    });
});

// ---- sportsFixtures.mts: fetching only what matters, storage, failures, the kill switch -------

// What accounts follow decides the leagues (D-42): one account, its sports and their leagues. No arguments: none.
function setFollow(...sports) {
    load('services/sportPagePrefs.mts').setFollows(1, { sports });
}

test('neededLeagues: only the followed leagues that have a feed (ESPN, or #196 their own: AFLW) - never an unfollowed one', () => {
    setFollow({ sport: 'American football', leagues: ['NFL'] }, { sport: 'Australian football', leagues: ['AFLW'] }, { sport: 'Cricket', leagues: ['Cricket'] });
    assert.deepEqual([...fixtures.neededLeagues()].sort(), ['AFLW', 'Cricket', 'NFL']);
    setFollow();
    assert.deepEqual([...fixtures.neededLeagues()], []);
});

test('refreshLeague: stores fixtures and teams, and snapshot() turns them into what resolveLive needs', async () => {
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () =>
        fixtures.refreshLeague('NFL', { now: Date.parse('2026-09-27T12:00Z') }));

    const snap = legacySnapshot(new Set(['NFL']));
    const nfl = snap.get('NFL');
    assert.ok(nfl, 'NFL is in the snapshot');
    assert.equal(nfl.fixtures.length, 4);
    assert.ok(nfl.teamsAliases.length >= 30, 'the full 32-team roster, not just the 8 playing that day');
    const lacBuf = nfl.fixtures.find(f => f.start === Date.parse('2026-09-27T17:00Z'));
    assert.ok(lacBuf.teamsAliases, 'a real match-up carries team aliases');

    const status = fixtures.statusSummary();
    const nflStatus = status.leagues.find(l => l.league === 'NFL');
    assert.equal(nflStatus.fixtureCount, 4);
    assert.equal(nflStatus.lastError, null);
    assert.ok(nflStatus.lastSuccessAt);
});

test('a failed league keeps its last good fixtures, and status carries the error', async () => {
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () =>
        fixtures.refreshLeague('NFL', { now: Date.parse('2026-09-27T12:00Z') }));
    await withEspn({}, () => fixtures.refreshLeague('NFL', { now: Date.parse('2026-09-27T13:00Z') }));

    const snap = legacySnapshot(new Set(['NFL']));
    assert.equal(snap.get('NFL').fixtures.length, 4, 'the last good fetch is still there');
    const status = fixtures.statusSummary().leagues.find(l => l.league === 'NFL');
    assert.ok(status.lastError, 'the failure is recorded');
});

test('F1: sessions from the ESPN abbreviation, location from the event name via the guide\'s own title parser', async () => {
    await withEspn({ 'racing/f1/scoreboard': readFx('f1-scoreboard') }, () =>
        fixtures.refreshLeague('F1', { now: Date.parse('2026-09-25T00:00Z') }));
    const f1 = legacySnapshot(new Set(['F1'])).get('F1');
    assert.equal(f1.fixtures.length, 5);
    const race = f1.fixtures.find(f => f.session.id === 'race');
    assert.equal(race.session.label, 'Race');
    assert.deepEqual(race.location, ['qatar', 'airways', 'azerbaijan']);
    const fp2 = f1.fixtures.find(f => f.session.id === 'practice 2');
    assert.ok(fp2);
});

test('international cricket: series discovered from the scorepanel, merged under the league \'Cricket\'', async () => {
    await withEspn({
        scorepanel: cricketPanel(),
        'cricket/24377/scoreboard': readFx('cricket-24377-20260927'),
        // the other series in the fixture's scorepanel answer 404 (never fetched by this test) or empty
        'cricket/22547/scoreboard': { events: [] }, 'cricket/18479/scoreboard': { events: [] }, 'cricket/8656/scoreboard': { events: [] }
    }, () => fixtures.refreshCricket({ now: Date.parse('2026-09-27T12:00Z') }));
    const cricket = legacySnapshot(new Set(['Cricket'])).get('Cricket');
    assert.ok(cricket, 'Cricket is in the snapshot');
    assert.equal(cricket.fixtures.length, 1);
    assert.equal(cricket.fixtures[0].end, Date.parse('2026-10-01T23:59Z'), 'the real multi-day end is kept');
});

test('PIGTV_SPORT_FIXTURES=0 turns it off completely: no fetch, an empty snapshot, status says so', async () => {
    process.env.PIGTV_SPORT_FIXTURES = '0';
    try {
        assert.equal(fixtures.enabled(), false);
        let fetched = false;
        const original = global.fetch;
        global.fetch = async () => { fetched = true; return { ok: true, json: async () => ({}) }; };
        try { await fixtures.refreshAll(); } finally { global.fetch = original; load('services/espnRequestPolicy.mts').reset(); }
        assert.equal(fetched, false, 'no request went out');
        assert.deepEqual(legacySnapshot(new Set(['NFL'])), new Map());
        assert.equal(fixtures.statusSummary().enabled, false);
    } finally {
        delete process.env.PIGTV_SPORT_FIXTURES;
    }
});

// ---- resolveLive's ESPN rule (0163), on real recorded fixtures --------------------------------

let order = 0;
function airing(title, start, { hours = 3, league, channel = `Channel ${order}` } = {}) {
    const parsed = classify.parseTitle(title);
    const kind = classify.classifyKind({ title, start, parsed, rule: 'keyword', chTokens: new Set() });
    return {
        title, start, end: start + hours * H, parsed, kind: kind.kind, why: kind.why, flags: 0, order: order++,
        league: league || classify.detectLeague(title) || 'Sport', channel: { name: channel }
    };
}
// `now` (0162) is when the caller is asking, for fixtureVerdict to judge the snapshot's coverage
// by - normally right around the refresh that built it, exactly like a real request shortly after
// a background refresh; tests that need to check staleness pass a `now` further from it instead.
const resolve = (snap, now, ...list) => { classify.resolveLive(list, snap, now); return list.map(a => `${a.kind}: ${a.why}`); };

test('matched: live at the real kickoff, replay a long way later, with the ESPN wording', async () => {
    const refreshedAt = Date.parse('2026-09-27T12:00Z');
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () =>
        fixtures.refreshLeague('NFL', { now: refreshedAt }));
    const snap = legacySnapshot(new Set(['NFL']));
    const kickoff = Date.parse('2026-09-27T17:00Z'); // Chargers at Bills

    // NFL's live hours are New York's (LIVE_HOURS); 17:00 UTC on 27 Sept 2026 is EDT 1 pm
    const [live] = resolve(snap, refreshedAt, airing('NFL: Chargers v Bills', kickoff, { league: 'NFL' }));
    assert.equal(live, 'event: a match-up, ESPN: the game started Sun 1:00 pm');

    const [replay] = resolve(snap, refreshedAt, airing('NFL: Bills v Chargers', kickoff + 19 * H, { league: 'NFL' }));
    assert.equal(replay, 'replay: ESPN: the game started Sun 1:00 pm; this airing is 19 h later');

    // a differently-spelled/abbreviated team name in the guide still matches (BUF, "Chargers" alone)
    const [live2] = resolve(snap, refreshedAt, airing('NFL: BUF v Chargers', kickoff, { league: 'NFL' }));
    assert.equal(live2, 'event: a match-up, ESPN: the game started Sun 1:00 pm');

    // pre-game coverage starting early still counts as live
    const [pre] = resolve(snap, refreshedAt, airing('NFL: Chargers v Bills', kickoff - 45 * M, { league: 'NFL', hours: 1 }));
    assert.equal(pre, 'event: a match-up, ESPN: the game started Sun 1:00 pm');

    // a matched fixture may keep deciding on OLDER data (a kickoff time rarely moves) - 2 days
    // after the refresh is well past the 6 h "no such game" cutoff, but this is the matched
    // branch, not the unmatched one, so it is unaffected
    const [stillLive] = resolve(snap, refreshedAt + 2 * 24 * H, airing('NFL: Chargers v Bills', kickoff, { league: 'NFL' }));
    assert.equal(stillLive, 'event: a match-up, ESPN: the game started Sun 1:00 pm');
});

test('not matched, but both teams are known to the league: ESPN says there is no such game now (a replay from last week, inside league hours)', async () => {
    const refreshedAt = Date.parse('2026-09-27T12:00Z');
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () =>
        fixtures.refreshLeague('NFL', { now: refreshedAt }));
    const snap = legacySnapshot(new Set(['NFL']));
    // Cardinals v Cowboys: real NFL teams (in the roster), but not one of this window's fixtures -
    // the old heuristics would call this live if it falls inside NFL's live hours (LIVE_HOURS).
    const insideHours = Date.parse('2026-09-27T18:00Z'); // 2 pm New York, inside NFL hours
    const [replay] = resolve(snap, refreshedAt, airing('NFL: Cardinals v Cowboys', insideHours, { league: 'NFL' }));
    assert.equal(replay, 'replay: ESPN has no such game at this time');
});

test('0162: stale or out-of-window fixture data must never manufacture a replay for a real, unlisted game', async () => {
    const refreshedAt = Date.parse('2026-09-27T12:00Z');
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () =>
        fixtures.refreshLeague('NFL', { now: refreshedAt }));
    const snap = legacySnapshot(new Set(['NFL']));
    const insideHours = Date.parse('2026-09-27T18:00Z'); // inside NFL hours; both teams known; not a fixture

    // ESPN's last successful fetch was 2 days before "now": too stale to trust an ABSENCE of a
    // game, so the ESPN rule stays silent and (d) league hours decides instead, exactly as before
    // 0161 - a whole day of ESPN being unreachable must never quietly turn a real live game into
    // a replay just because yesterday's snapshot didn't happen to list it.
    const [stale] = resolve(snap, refreshedAt + 2 * 24 * H, airing('NFL: Cardinals v Cowboys', insideHours, { league: 'NFL' }));
    assert.equal(stale, 'event: a match-up', 'too stale to claim "no such game"; falls through to league hours');

    // an airing outside the fetch's own covered window ([now-36h, now+72h]) gets no verdict at all,
    // matched or not - ESPN was simply never asked about that moment
    const outsideWindow = refreshedAt + 100 * H; // the fetch only reaches 72 h past its own `now`
    const [beyond] = resolve(snap, refreshedAt, airing('NFL: Chargers v Bills', outsideWindow, { league: 'NFL' }));
    assert.equal(beyond, 'event: a match-up', 'outside the covered window; falls through to the heuristics');

    // fresh data (right after the refresh) still claims "no such game" as before
    const [fresh] = resolve(snap, refreshedAt, airing('NFL: Cardinals v Cowboys', insideHours, { league: 'NFL' }));
    assert.equal(fresh, 'replay: ESPN has no such game at this time');
});

test('not matched, and the teams are not ones ESPN knows for this league: falls through to the heuristics unchanged', async () => {
    const refreshedAt = Date.parse('2026-09-27T12:00Z');
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () =>
        fixtures.refreshLeague('NFL', { now: refreshedAt }));
    const snap = legacySnapshot(new Set(['NFL']));
    const insideHours = Date.parse('2026-09-27T18:00Z');
    const [event] = resolve(snap, refreshedAt, airing('NFL: Rhinos v Sharks', insideHours, { league: 'NFL' }));
    assert.equal(event, 'event: a match-up', 'no ESPN verdict; (d) league hours decides, as before 0161');
});

test('a league fixtures never fetched (or ESPN down): every rule is exactly the pre-0161 heuristics', () => {
    const empty = new Map();
    const morning = Date.parse('2026-09-26T07:00:00-04:00');
    const [replay] = resolve(empty, Date.now(), airing('MLB: Yankees v Red Sox', morning, { league: 'MLB' }));
    assert.equal(replay, 'replay: outside MLB hours (07:00 America/New_York)');
    // resolveLive(airings) with no second/third argument at all (every pre-0161 call site) behaves the same
    const list = [airing('MLB: Yankees v Red Sox', morning, { league: 'MLB' })];
    classify.resolveLive(list);
    assert.equal(list[0].why, 'outside MLB hours (07:00 America/New_York)');
});

test('F1: practice is told from the race by session, matched to the right Grand Prix by location', async () => {
    const refreshedAt = Date.parse('2026-09-25T00:00Z');
    await withEspn({ 'racing/f1/scoreboard': readFx('f1-scoreboard') }, () =>
        fixtures.refreshLeague('F1', { now: refreshedAt }));
    const snap = legacySnapshot(new Set(['F1']));
    const raceStart = Date.parse('2026-09-26T11:00Z');
    const fp2Start = Date.parse('2026-09-24T12:00Z');

    const [race] = resolve(snap, refreshedAt, airing('F1: Azerbaijan GP', raceStart, { league: 'F1' }));
    assert.equal(race, 'event: a session (Race), ESPN: the session started Sat 11:00 am');

    // the practice session, aired a day later than its real time, is a replay - matched to
    // Practice 2 specifically, not the race
    const [practiceReplay] = resolve(snap, refreshedAt, airing('F1: Azerbaijan GP Practice 2', fp2Start + 26 * H, { league: 'F1' }));
    assert.equal(practiceReplay, 'replay: ESPN: the session started Thu 12:00 pm; this airing is 26 h later');

    // a differently-worded location ("Baku", the city, vs ESPN's "Qatar Airways Azerbaijan") -
    // shares "azerbaijan" if named, but a session named only by city with none of ESPN's words
    // in common simply is not matched (falls through) - proven by the qualifying/race split below
    const [qual] = resolve(snap, refreshedAt, airing('Formula 1: Azerbaijan Grand Prix - Qualifying', Date.parse('2026-09-25T12:00Z'), { league: 'F1' }));
    assert.equal(qual, 'event: a session (Qualifying), ESPN: the session started Fri 12:00 pm');
});

test('0185: last weekend\'s grand prix shown again midweek is a replay, when ESPN has no F1 session anywhere near it', async () => {
    // Wednesday after the race: ESPN's window holds no F1 session at all.
    const refreshedAt = Date.parse('2026-09-30T00:00Z');
    await withEspn({ 'racing/f1/scoreboard': { events: [] } }, () => fixtures.refreshLeague('F1', { now: refreshedAt }));
    const quiet = legacySnapshot(new Set(['F1']));
    const midweek = Date.parse('2026-09-30T10:00Z');
    assert.deepEqual(resolve(quiet, refreshedAt, airing('F1: Azerbaijan GP', midweek, { league: 'F1' })),
        ['replay: ESPN has no F1 session at this time']);
    // An old fetch is not trusted to say "nothing": the guide's own rules decide, as before.
    const [stale] = resolve(quiet, refreshedAt + 7 * H, airing('F1: Azerbaijan GP', midweek, { league: 'F1' }));
    assert.match(stale, /^event: /);
    // Nor is the edge of the covered window (less than 12 h of it after the airing).
    const [edge] = resolve(quiet, refreshedAt, airing('F1: Azerbaijan GP', refreshedAt + 65 * H, { league: 'F1' }));
    assert.match(edge, /^event: /);

    // During a race weekend a session named for somewhere else is left alone: ESPN does have
    // F1 on at that time, and the guide may simply word the place differently.
    const weekend = Date.parse('2026-09-25T00:00Z');
    await withEspn({ 'racing/f1/scoreboard': readFx('f1-scoreboard') }, () => fixtures.refreshLeague('F1', { now: weekend }));
    const busy = legacySnapshot(new Set(['F1']));
    const [other] = resolve(busy, weekend, airing('F1: Baku City Circuit Race', Date.parse('2026-09-26T11:00Z'), { league: 'F1' }));
    assert.match(other, /^event: /);
});

test('0185: more leagues have ESPN fixtures; a league with several feeds (#195: Internationals) merges them', async () => {
    for (const league of ['EPL', 'Championship', 'FA Cup', 'Champions League', 'Europa League', 'Conference League', 'League Cup',
        'Scottish Premiership', 'Eredivisie', 'WSL', 'A-League Women', 'Internationals', "Women's Internationals", 'La Liga', 'Bundesliga', 'Serie A', 'Ligue 1', 'MLS', 'A-League', 'NHL', 'WNBA', 'NBL', 'NRL', 'Super Rugby']) {
        assert.ok(fixtures.ESPN_LEAGUE_PATHS[league], league);
        assert.equal(classify.canonicalLeague(league), league, `${league} can be followed by name`);
    }
    const now = Date.parse('2026-09-27T12:00Z');
    const game = (id, home, away) => ({ events: [{ id, date: '2026-09-27T19:00Z', name: `${away} at ${home}`, competitions: [{ id, date: '2026-09-27T19:00Z',
        competitors: [{ team: { displayName: home } }, { team: { displayName: away } }] }] }] });
    const paths = fixtures.ESPN_LEAGUE_PATHS.Internationals;
    const answers = (down = []) => Object.fromEntries(paths.flatMap(p => [[`${p}/scoreboard`, down.includes(p) ? null
        : p === 'soccer/fifa.worldq.afc' ? game('1', 'Australia', 'Japan') : p === 'soccer/fifa.friendly' ? game('2', 'England', 'Wales') : { events: [] }],
        [`${p}/teams`, null]]));
    await withEspn(answers(), () => fixtures.refreshLeague('Internationals', { now }));
    const intl = legacySnapshot(new Set(['Internationals'])).get('Internationals');
    assert.equal(intl.fixtures.length, 2, 'both competitions');
    // One feed down: the others' answers are used, and (S5, 0248) the down feed's games are kept, not
    // dropped as if ESPN had said there were none.
    await withEspn(answers(['soccer/fifa.friendly']), () => fixtures.refreshLeague('Internationals', { now: now + H }));
    const after = legacySnapshot(new Set(['Internationals'])).get('Internationals');
    assert.equal(after.fixtures.length, 2);
    assert.equal(after.coverage.at, now, 'coverage still dates from the last complete refresh');
});

test('a multi-day cricket Test: day 3 of a still-running match is live, not a replay', async () => {
    const refreshedAt = Date.parse('2026-09-27T12:00Z');
    await withEspn({
        scorepanel: cricketPanel(),
        'cricket/24377/scoreboard': readFx('cricket-24377-20260927'),
        'cricket/22547/scoreboard': { events: [] }, 'cricket/18479/scoreboard': { events: [] }, 'cricket/8656/scoreboard': { events: [] }
    }, () => fixtures.refreshCricket({ now: refreshedAt }));
    const snap = legacySnapshot(new Set(['Cricket']));
    // the match: India U19 v Australia U19, 2026-09-27T04:00Z to 2026-10-01T23:59Z
    const day1 = Date.parse('2026-09-27T04:00Z');
    const day3 = Date.parse('2026-09-29T04:00Z');

    const [live1] = resolve(snap, refreshedAt, airing('India U19 v Australia U19', day1, { league: 'Cricket', hours: 6 }));
    assert.match(live1, /^event: a match-up, ESPN: the game started/);

    const [live3] = resolve(snap, refreshedAt, airing('India U19 v Australia U19', day3, { league: 'Cricket', hours: 6 }));
    assert.match(live3, /^event: a match-up, ESPN: the game started/, 'day 3 of a live Test is still live');

    // a later refresh (as if a day had passed) covers a window reaching past the match's real end,
    // so an airing well after it can be told a replay - matched-branch logic, no recency needed
    const laterRefresh = Date.parse('2026-09-30T12:00Z');
    await withEspn({
        scorepanel: cricketPanel(),
        'cricket/24377/scoreboard': readFx('cricket-24377-20260927'),
        'cricket/22547/scoreboard': { events: [] }, 'cricket/18479/scoreboard': { events: [] }, 'cricket/8656/scoreboard': { events: [] }
    }, () => fixtures.refreshCricket({ now: laterRefresh }));
    const laterSnap = legacySnapshot(new Set(['Cricket']));
    const afterEnd = Date.parse('2026-10-02T02:00Z'); // just over 2 h after the match's real end
    const [after] = resolve(laterSnap, laterRefresh, airing('India U19 v Australia U19', afterEnd, { league: 'Cricket', hours: 3 }));
    assert.match(after, /^replay: ESPN: the game started/, 'once the Test has finished, a later airing is a replay');
});

// ---- performance: the fixture rule must not add noticeable time to the sport build -----------

test('performance: matching against a full league of fixtures does not slow resolveLive down', perf, async () => {
    const refreshedAt = Date.parse('2026-09-27T12:00Z');
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () =>
        fixtures.refreshLeague('NFL', { now: refreshedAt }));
    const snap = legacySnapshot(new Set(['NFL']));
    const teamNames = ['Bills', 'Chargers', 'Panthers', 'Browns', 'Jets', 'Lions', 'Texans', 'Colts', 'Cowboys', 'Cardinals'];
    const list = [];
    for (let i = 0; i < 2000; i++) {
        const a = teamNames[i % teamNames.length];
        const b = teamNames[(i + 3) % teamNames.length];
        if (a === b) continue;
        list.push(airing(`NFL: ${a} v ${b}`, Date.parse('2026-09-27T17:00Z') + (i % 40) * H, { league: 'NFL', channel: `Ch ${i}` }));
    }
    const withoutFixtures = performance.now();
    classify.resolveLive(list.map(a => ({ ...a })));
    const withoutMs = performance.now() - withoutFixtures;

    const t0 = performance.now();
    classify.resolveLive(list, snap, refreshedAt);
    const withMs = performance.now() - t0;
    console.log(`# resolveLive, 2000 NFL airings against a ${snap.get('NFL').fixtures.length}-fixture/${snap.get('NFL').teamsAliases.length}-team league: without ESPN ${withoutMs.toFixed(1)} ms, with ${withMs.toFixed(1)} ms`);
    assert.ok(withMs < 200, `resolveLive with fixtures took ${withMs} ms`);
});

// ---- S5 (0248): a partial refresh never becomes complete coverage --------------------------------

const lacBuf = () => ({ league: 'NFL', start: Date.parse('2026-09-27T17:00Z'), end: Date.parse('2026-09-27T20:00Z'), parsed: classify.parseTitle('NFL: Chargers v Bills') });
async function nflKnown(now) {
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl') }, () => fixtures.refreshLeague('NFL', { now }));
    assert.equal(classify.fixtureVerdict(lacBuf(), legacySnapshot(new Set(['NFL'])).get('NFL'), now).live, true);
}

for (const [label, gameDay] of [['the game\'s day fails (503)', null], ['the game\'s day answers without an events list', { nope: true }]]) {
    test(`S5: ${label}, the other days answer empty - the game is kept and is not called a replay`, async () => {
        const now = Date.parse('2026-09-27T12:00Z');
        await nflKnown(now);
        await withEspn({ 'dates=20260927': gameDay, 'football/nfl/scoreboard': { events: [] }, 'football/nfl/teams': readFx('teams-nfl') },
            () => fixtures.refreshLeague('NFL', { now: now + 1000 }));
        const nfl = legacySnapshot(new Set(['NFL'])).get('NFL');
        assert.ok(nfl.fixtures.some(f => f.start === Date.parse('2026-09-27T17:00Z')), 'the game from the last complete answer stays');
        const verdict = classify.fixtureVerdict(lacBuf(), nfl, now + 1000);
        assert.notEqual(verdict && verdict.why, 'ESPN has no such game at this time');
        assert.equal(nfl.coverage.at, now, 'coverage was not renewed by the partial answer');
        assert.match(fixtures.statusSummary().leagues.find(l => l.league === 'NFL').lastError, /partial/);
    });
}

test('S5: a complete answer that no longer lists the game does remove it (a real postponement)', async () => {
    const now = Date.parse('2026-09-27T12:00Z');
    await nflKnown(now);
    await withEspn({ 'football/nfl/scoreboard': { events: [] }, 'football/nfl/teams': readFx('teams-nfl') }, () => fixtures.refreshLeague('NFL', { now: now + 1000 }));
    const nfl = legacySnapshot(new Set(['NFL'])).get('NFL');
    assert.equal(nfl.fixtures.length, 0);
    assert.equal(classify.fixtureVerdict(lacBuf(), nfl, now + 1000).why, 'ESPN has no such game at this time');
});

test('S5: a cricket series that fails keeps its games; the league\'s coverage is not renewed', async () => {
    const at = Date.parse('2026-09-27T12:00Z');
    const handlers = {
        scorepanel: cricketPanel(),
        'cricket/24377/scoreboard': readFx('cricket-24377-20260927'),
        'cricket/22547/scoreboard': { events: [] }, 'cricket/18479/scoreboard': { events: [] }, 'cricket/8656/scoreboard': { events: [] }
    };
    await withEspn(handlers, () => fixtures.refreshCricket({ now: at }));
    assert.equal(legacySnapshot(new Set(['Cricket'])).get('Cricket').fixtures.length, 1);
    await withEspn({ ...handlers, 'cricket/24377/scoreboard': null }, () => fixtures.refreshCricket({ now: at + 1000 }));
    const cricket = legacySnapshot(new Set(['Cricket'])).get('Cricket');
    assert.equal(cricket.fixtures.length, 1, 'the failed series\' match is kept');
    assert.equal(cricket.coverage.at, at);
});

// ---- R-S5 (0255): the discovery step must not turn a bad answer into "no cricket" ----------------

const cricketHandlers = () => ({
    scorepanel: cricketPanel(),
    'cricket/24377/scoreboard': readFx('cricket-24377-20260927'),
    'cricket/22547/scoreboard': { events: [] }, 'cricket/18479/scoreboard': { events: [] }, 'cricket/8656/scoreboard': { events: [] }
});

for (const [label, body] of [['an empty object', {}], ['scores that is not a list', { scores: 'none' }], ['a bare list', []]]) {
    test(`R-S5: a cricket discovery answer of ${label} is a failure - the games and their coverage are kept`, async () => {
        const at = Date.parse('2026-09-27T12:00Z');
        await withEspn(cricketHandlers(), () => fixtures.refreshCricket({ now: at }));
        assert.equal(legacySnapshot(new Set(['Cricket'])).get('Cricket').fixtures.length, 1);
        await withEspn({ ...cricketHandlers(), scorepanel: body }, () => fixtures.refreshCricket({ now: at + 1000 }));
        const cricket = legacySnapshot(new Set(['Cricket'])).get('Cricket');
        assert.equal(cricket.fixtures.length, 1, 'the known match is kept');
        assert.equal(cricket.coverage.at, at, 'coverage is not renewed');
        const status = sqlite.getDb().prepare("SELECT last_success_at, last_error FROM sport_fixture_status WHERE league = 'Cricket'").get();
        assert.equal(status.last_success_at, at);
        assert.match(status.last_error, /scorepanel/);
    });
}

test('R-S5: a well-formed discovery with no active series is a real, complete answer (the games go)', async () => {
    const at = Date.parse('2026-09-27T12:00Z');
    await withEspn(cricketHandlers(), () => fixtures.refreshCricket({ now: at }));
    await withEspn({ ...cricketHandlers(), scorepanel: { scores: [] } }, () => fixtures.refreshCricket({ now: at + 1000 }));
    const cricket = legacySnapshot(new Set(['Cricket'])).get('Cricket');
    assert.equal(cricket.fixtures.length, 0);
    assert.equal(cricket.coverage.at, at + 1000);
});

test('R-S5: more series than are fetched (the cap) is a partial refresh - a series left out keeps its games', async () => {
    const at = Date.parse('2026-09-27T12:00Z');
    await withEspn(cricketHandlers(), () => fixtures.refreshCricket({ now: at }));
    // 20 other series first, so the one that has the known match is past the cap.
    const others = Array.from({ length: 20 }, (_, i) => intl(String(90000 + i)));
    const handlers = { scorepanel: { scores: [...others, ...cricketPanel().scores] } };
    for (let i = 0; i < 20; i++) handlers[`cricket/${90000 + i}/scoreboard`] = { events: [] };
    await withEspn(handlers, () => fixtures.refreshCricket({ now: at + 1000 }));
    const cricket = legacySnapshot(new Set(['Cricket'])).get('Cricket');
    assert.equal(cricket.fixtures.length, 1, 'the series that was not fetched keeps its match');
    assert.equal(cricket.coverage.at, at, 'and the league is not claimed complete');
});

// ---- R4-S1 (0258): an entry of the discovery that cannot say which series it is proves nothing ----

for (const [label, scores] of [
    ['leagues that is not a list', [{ leagues: 'unavailable' }]],
    ['an entry that is not an object', [null]],
    ['a league without an id', [{ leagues: [{ name: 'Australia v South Africa' }] }]]
]) {
    test(`R4-S1: a discovery whose only entry is unreadable (${label}) is a failure - the games and their coverage are kept`, async () => {
        const at = Date.parse('2026-09-27T12:00Z');
        await withEspn(cricketHandlers(), () => fixtures.refreshCricket({ now: at }));
        await withEspn({ ...cricketHandlers(), scorepanel: { scores } }, () => fixtures.refreshCricket({ now: at + 1000 }));
        const cricket = legacySnapshot(new Set(['Cricket'])).get('Cricket');
        assert.equal(cricket.fixtures.length, 1, 'the known match is kept');
        assert.equal(cricket.coverage.at, at, 'coverage is not renewed');
        const status = sqlite.getDb().prepare("SELECT last_success_at, last_error FROM sport_fixture_status WHERE league = 'Cricket'").get();
        assert.equal(status.last_success_at, at);
        assert.match(status.last_error, /unreadable/);
    });
}

test('R4-S1: a discovery with readable and unreadable entries is partial - a series it could not read keeps its games', async () => {
    const at = Date.parse('2026-09-27T12:00Z');
    await withEspn(cricketHandlers(), () => fixtures.refreshCricket({ now: at }));
    // Another series is readable (and empty); the entry that would have been 24377 is not.
    const handlers = { scorepanel: { scores: [{ leagues: [{ id: 90001, name: 'Other' }] }, { leagues: 'unavailable' }] },
        'cricket/90001/scoreboard': { events: [] } };
    await withEspn(handlers, () => fixtures.refreshCricket({ now: at + 1000 }));
    const cricket = legacySnapshot(new Set(['Cricket'])).get('Cricket');
    assert.equal(cricket.fixtures.length, 1, 'the unread series keeps its match');
    assert.equal(cricket.coverage.at, at, 'and the league is not claimed complete');
    const status = sqlite.getDb().prepare("SELECT last_error FROM sport_fixture_status WHERE league = 'Cricket'").get();
    assert.match(status.last_error, /^partial: .*unreadable/);
});


test('#195 (D-41): the International cricket groups split ESPN\'s series by class; a fixed or domestic series is neither\'s', async () => {
    const espn = load('services/sportsFixturesEspn.mts');
    assert.equal(espn.cricketGroupOf(intl('1', 1).events), 'Cricket');
    assert.equal(espn.cricketGroupOf(intl('1', 9).events), "Women's Cricket");
    assert.equal(espn.cricketGroupOf([{ competitions: [{ class: { internationalClassId: '0' } }] }]), null);
    const at = Date.parse('2026-11-01T02:00Z');
    const match = (id, home, away) => ({ events: [{ id, date: '2026-11-02T03:00Z', competitions: [{ id, date: '2026-11-02T03:00Z',
        competitors: [{ team: { displayName: home } }, { team: { displayName: away } }] }] }] });
    const panel = { scores: [intl('24273', 3), intl('24563', 10), intl('21284', 0), intl('8043', 0)] };
    await withEspn({ scorepanel: panel, 'cricket/24273/scoreboard': match('1', 'Australia', 'England'),
        'cricket/24563/scoreboard': match('2', 'Australia Women', 'South Africa Women'), 'cricket/21284/scoreboard': match('3', 'Sydney Thunder Women', 'Brisbane Heat Women') }, async () => {
        await fixtures.refreshCricket({ now: at });
        await fixtures.refreshCricket({ now: at, league: "Women's Cricket" });
    });
    const snap = legacySnapshot(new Set(['Cricket', "Women's Cricket"]));
    assert.equal(snap.get('Cricket').fixtures.length, 1, 'the men\'s tour only: not the WBBL (its own league) nor the Shield');
    assert.equal(snap.get("Women's Cricket").fixtures.length, 1, 'the women\'s tour');
});

// 0400 (0397 Codex round 1, high): a discovery entry without its class made the refresh replace the group's games.
test('0400: a series whose class is missing makes the discovery partial: the group keeps its stored games', async () => {
    const at = Date.parse('2026-11-01T02:00Z');
    const match = (id) => ({ events: [{ id, date: '2026-11-02T03:00Z', competitions: [{ id, date: '2026-11-02T03:00Z',
        competitors: [{ team: { displayName: 'Australia' } }, { team: { displayName: 'England' } }] }] }] });
    await withEspn({ scorepanel: { scores: [intl('24273', 3)] }, 'cricket/24273/scoreboard': match('1') }, () => fixtures.refreshCricket({ now: at }));
    assert.equal(legacySnapshot(new Set(['Cricket'])).get('Cricket').fixtures.length, 1);
    await withEspn({ scorepanel: { scores: [{ leagues: [{ id: '24273', name: 'England tour of Australia' }] }] } },
        () => fixtures.refreshCricket({ now: at + H }));
    const after = legacySnapshot(new Set(['Cricket'])).get('Cricket');
    assert.equal(after.fixtures.length, 1, 'kept');
    assert.equal(after.coverage.at, at, 'coverage not renewed by a partial answer');
});

// #213/#223: a roster an older build saved (no team ids, and before 0433 no badges) is read again at once, not a day later
// (production on 4 Nov: NFL, AFL, NBA, MLB, EPL rosters saved 3 Nov with no badge, so a followed team showed a monogram).
test('#213/#223: a stored roster without team ids is fetched again on the next refresh; the new one keeps ids and badges', async () => {
    const now = Date.parse('2026-09-27T12:00Z');
    const old = readFx('teams-nfl').sports[0].leagues[0].teams.map(e => ({ displayName: e.team.displayName, name: e.team.name, abbreviation: e.team.abbreviation, logo: null }));
    sqlite.getDb().prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run('NFL', JSON.stringify(old), now - H);
    const teams = readFx('teams-nfl');
    for (const e of teams.sports[0].leagues[0].teams) e.team.logos = [{ href: `https://a.espncdn.com/i/teamlogos/nfl/500/${e.team.abbreviation}.png` }];
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': teams }, () => fixtures.refreshLeague('NFL', { now }));
    const roster = fixtures.teamsOf('NFL');
    assert.ok(roster.length >= 30);
    assert.ok(roster.every(t => /^\d+$/.test(t.id)), 'each team has its ESPN id');
    assert.ok(roster.every(t => /^https:\/\/a\.espncdn\.com\//.test(t.logo)), 'and its badge');
    // a roster with ids is kept for its day, as before
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': { sports: [{ leagues: [{ teams: [] }] }] } },
        () => fixtures.refreshLeague('NFL', { now: now + H }));
    assert.equal(fixtures.teamsOf('NFL').length, roster.length);
});

// #259 (0496): production's guide on 8 Nov 2026. ESPN names the race "MSC Cruises São Paulo Grand Prix"; Sky Sports F1
// lists "Live Sao Paulo F1 Grand Prix" at 16:55, and beIN a pre-race show titled like the race at 15:30. ESPN's check
// compared places letter for letter, said nothing, and the first-airing rule made beIN's show the race and Sky's a replay.
test('0496: ESPN\'s F1 session matches a place spelt without accents or by its country; another Grand Prix does not', () => {
    const race = Date.parse('2026-11-08T17:00Z'), at = Date.parse('2026-11-08T08:00Z');
    const fixture = (name, start) => ({ start, end: null, teamsAliases: null, session: { id: 'race', label: 'Race' },
        location: classify.parseTitle(name).location });
    const snap = new Map([['F1', { fixtures: [fixture('MSC Cruises São Paulo Grand Prix', race),
        fixture('Mexico City Grand Prix', race - 7 * 24 * H)], teamsAliases: [],
        coverage: { from: at - 36 * H, to: at + 72 * H, at } }]]);
    const kinds = resolve(snap, at,
        airing('Sunday Msc Cruises Grande Premio De Sao Paulo Grand Prix', race - 90 * 60000, { league: 'F1', channel: 'beIN Sports 1' }),
        airing('Live Sao Paulo F1 Grand Prix', race - 5 * 60000, { league: 'F1', channel: 'Sky Sports F1' }),
        airing('Formula 1: Brazil Grand Prix', race - 5 * 60000, { league: 'F1', channel: 'Fox Sports 506' }));
    assert.doesNotMatch(kinds[1], /aired first/, 'the earlier show is no longer taken for the first airing');
    assert.match(kinds[1], /^event: .*ESPN: the session started/, 'Sky\'s race is live');
    assert.match(kinds[2], /^event: .*ESPN: the session started/, '"Brazil" is the São Paulo weekend');
    assert.equal(classify.samePlace('F1', ['mexico', 'city'], ['sao', 'paulo']), false);
    assert.equal(classify.samePlace('F1', ['são', 'paulo'], ['brazil']), true);
    assert.equal(classify.samePlace('NFL', ['são', 'paulo'], ['brazil']), false, 'other names are F1\'s only');
    // 0496 (Codex round 1, high): a sponsor's name is not the weekend's place
    const place = (t) => classify.parseTitle(t).location;
    assert.equal(classify.samePlace('F1', place('Qatar Airways Azerbaijan Grand Prix'), place('Lusail Grand Prix')), false);
    assert.equal(classify.samePlace('F1', place('Qatar Airways Azerbaijan Grand Prix'), place('Qatar Grand Prix')), false);
    assert.equal(classify.samePlace('F1', place('Qatar Airways British Grand Prix'), place('Formula 1: Silverstone Grand Prix')), true);
    assert.equal(classify.samePlace('F1', place('Qatar Airways Qatar Grand Prix'), place('Lusail Grand Prix')), true);
    assert.equal(classify.samePlace('F1', place('Heineken Silver Las Vegas Grand Prix'), place('United States Grand Prix')), false);
    assert.equal(classify.samePlace('F1', place('Crypto.com Miami Grand Prix'), place('Miami Grand Prix')), true, 'a place not on the list: its words');
    assert.equal(classify.samePlace('F1', place('Qatar Airways Miami Grand Prix'), place('Qatar Grand Prix')), false, 'nor its sponsor\'s');
    assert.equal(classify.samePlace('F1', place('Qatar Airways Miami Grand Prix'), place('Formula 1: Miami Grand Prix')), true);
});

// #377 (0964, Codex validation of 0963, medium): 0963 added the season's other title sponsors to the place cleanup, so
// "Pirelli Grand Prix" is no place at all; ESPN's check must not take that for a wildcard. Flagged previously shown at
// the Barcelona kickoff, it stays the replay it was before 0963 (the guide's flag decides); a bare session title is unchanged.
test('0964: a guide title whose place is only a sponsor ("Pirelli Grand Prix") is no Grand Prix for ESPN\'s check', () => {
    const race = Date.parse('2026-06-14T13:00Z'), at = Date.parse('2026-06-14T08:00Z');
    const fixture = (name, start) => ({ start, end: null, teamsAliases: null, session: { id: 'race', label: 'Race' },
        location: classify.parseTitle(name).location });
    const snap = new Map([['F1', { fixtures: [fixture('MSC Cruises Barcelona-Catalunya Grand Prix', race)], teamsAliases: [],
        coverage: { from: at - 36 * H, to: at + 72 * H, at } }]]);
    const pirelli = airing('Pirelli Grand Prix', race, { league: 'F1', channel: 'Sky Sports F1' });
    pirelli.flags = classify.FLAGS.PREVIOUSLY_SHOWN;
    const [kind] = resolve(snap, at, pirelli);
    assert.doesNotMatch(kind, /ESPN: the session started/, 'not taken for the Barcelona race');
    assert.match(kind, /^replay: /, 'the guide\'s previously-shown flag decides');
    const place = (t) => classify.parseTitle(t).location;
    assert.equal(classify.samePlace('F1', place('Pirelli Grand Prix'), place('MSC Cruises Barcelona-Catalunya Grand Prix')), false);
    assert.equal(classify.samePlace('F1', [], place('MSC Cruises Barcelona-Catalunya Grand Prix')), true, 'a bare title: as before');
    assert.equal(classify.samePlace('F1', place('MSC Cruises Barcelona GP'), place('MSC Cruises Barcelona-Catalunya Grand Prix')), true);
});

test('#282: the schedule read\'s games carry the collector\'s ids, teams with ids and badges, and no state', async () => {
    const now = Date.parse('2026-09-27T12:00Z');
    await withEspn({ 'football/nfl/scoreboard': readFx('nfl-20260927'), 'football/nfl/teams': readFx('teams-nfl'),
        'racing/f1/scoreboard': readFx('f1-scoreboard') }, async () => {
        await fixtures.refreshLeague('NFL', { now });
        await fixtures.refreshLeague('F1', { now: Date.parse('2026-09-25T00:00Z') });
    });
    const db = sqlite.getDb();
    const scores = load('services/sportsScoresEspn.mts');
    const games = fixtures.scheduleGames(db, new Set(['NFL', 'F1']));
    // The same ids the score collector gives the same answers (sportsScoresEspn.normalize), so recording rules and clients match.
    const want = [...scores.normalize(readFx('nfl-20260927'), 'NFL', 'football/nfl'), ...scores.normalize(readFx('f1-scoreboard'), 'F1', 'racing/f1')]
        .map(g => g.id).sort();
    assert.deepEqual(games.map(g => g.id).sort(), want);
    const nfl = games.find(g => g.league === 'NFL');
    assert.equal(nfl.competitors.length, 2);
    assert.ok(nfl.competitors.every(c => /^\d+$/.test(c.id) && c.name && c.aliases.length));
    // L5 (1.6.2): ESPN's short team name rides along as `shortName`, as the score collector's cards carry it.
    const collected = scores.normalize(readFx('nfl-20260927'), 'NFL', 'football/nfl').find(g => g.id === nfl.id);
    assert.ok(nfl.competitors.every(c => typeof c.shortName === 'string' && c.shortName), 'the fixture gives every side one');
    assert.deepEqual(nfl.competitors.map(c => c.shortName), collected.competitors.map(c => c.shortName));
    assert.ok(games.filter(g => g.league === 'F1').every(g => g.session && g.competitors.length === 0));
    assert.ok(games.every(g => !('snapshot' in g) && !('scores' in g)), 'no state');
    const store = fixtures.scheduleStore(db, new Set(['NFL']));
    assert.deepEqual(store.view().selected, new Map());
    assert.equal(store.view().catalog.length, games.filter(g => g.league === 'NFL').length);

    // A row stored before #282 has no path: fine in a league of one path, left out in a league of several.
    const row = db.prepare('SELECT fixture_id, data FROM sport_fixtures WHERE league = ? LIMIT 1').get('NFL');
    const { source, ...old } = JSON.parse(row.data);
    assert.equal(source, 'football/nfl');
    db.prepare('UPDATE sport_fixtures SET data = ? WHERE league = ? AND fixture_id = ?').run(JSON.stringify(old), 'NFL', row.fixture_id);
    assert.ok(fixtures.scheduleGames(db, new Set(['NFL'])).some(g => g.id === `espn:football/nfl:${old.id}`));
    db.prepare('INSERT INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('Internationals', old.id, old.start, JSON.stringify(old), now);
    assert.deepEqual(fixtures.scheduleGames(db, new Set(['Internationals'])), []);
    db.prepare('DELETE FROM sport_fixtures WHERE league = ?').run('Internationals');
});

// 504 (S1): production's NFL roster held 28 of 32 teams (Arizona, Mark's follow, missing), so the Sport banner found no
// team id and never read the team's schedule. A pass whose /teams failed (ESPN's cooldown) had saved the teams of the
// week's games (byes left out) over the full roster. Fails on 1003: the roster becomes the partial one, renewed for a day.
test('504 S1: a failed /teams never replaces a full roster with the teams one window names; it is asked again next pass', async () => {
    const db = sqlite.getDb();
    const full = readFx('teams-nfl');
    const now = Date.parse('2026-12-10T12:00Z');
    db.prepare('DELETE FROM sport_fixture_teams WHERE league = ?').run('NFL');
    await withEspn({ 'football/nfl/teams': full }, () => fixtures.refreshRoster('NFL', { now: now - 2 * 24 * H, db }));
    const before = fixtures.teamsOf('NFL');
    assert.ok(before.some(t => t.displayName === 'Arizona Cardinals') && before.length >= 30);
    const stamp = db.prepare('SELECT updated_at FROM sport_fixture_teams WHERE league = ?').get('NFL').updated_at;
    db.prepare('UPDATE sport_fixture_teams SET updated_at = ? WHERE league = ?').run(now - 2 * 24 * H, 'NFL');
    const week = before.filter(t => t.displayName !== 'Arizona Cardinals').slice(0, 20); // a week's games: no Arizona
    await withEspn({ 'football/nfl/teams': null }, () => fixtures.refreshRoster('NFL', { now, db, fallback: week }));
    const after = fixtures.teamsOf('NFL');
    assert.equal(after.length, before.length, 'the full roster stays');
    assert.ok(after.some(t => t.displayName === 'Arizona Cardinals'));
    assert.equal(db.prepare('SELECT updated_at FROM sport_fixture_teams WHERE league = ?').get('NFL').updated_at, now - 2 * 24 * H,
        'not renewed: /teams is asked again on the next pass');
    assert.ok(stamp > 0);

    // A team the window names that the stored roster lacks is merged in, never at the others' expense.
    const extra = { id: '999001', displayName: 'Expansion Team', name: 'Expansion', abbreviation: 'EXP', logo: null };
    await withEspn({ 'football/nfl/teams': null }, () => fixtures.refreshRoster('NFL', { now, db, fallback: [...week, extra] }));
    const merged = fixtures.teamsOf('NFL');
    assert.equal(merged.length, before.length + 1);
    assert.ok(merged.some(t => t.displayName === 'Arizona Cardinals'));

    // /teams answering again replaces it with ESPN's roster.
    await withEspn({ 'football/nfl/teams': full }, () => fixtures.refreshRoster('NFL', { now: now + H, db }));
    assert.equal(fixtures.teamsOf('NFL').length, before.length);
});
