const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// 1.16.0: follows and team rules carry ESPN team ids beside their names. A team rule with an id books the games of that
// team only (two teams of one name, Sydney FC in the A-League and the A-League Women, are told apart); the start-up
// migration (services/sportTeamIds.mts) adds ids to older rows from the league rosters, and books exactly the same games as
// before for every fixture here (the golden test). The old code has no ids: its Sydney FC rule books both teams' games.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-team-ids-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
delete process.env.PIGTV_SPORT_FIXTURES;
const realFetch = global.fetch; // no ESPN: rosters come from the kept table only
global.fetch = async (url, opts) => { if (!/^http:\/\/127\.0\.0\.1:/.test(String(url))) throw new Error('offline'); return realFetch(url, opts); };
process.chdir(sandbox);

const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');
const sportsEvents = load('services/sportsEvents.mts');
const dashboard = load('services/sportsDashboard.mts');
const prefs = load('services/sportPagePrefs.mts');
const teamIds = load('services/sportTeamIds.mts');
const { scheduled, initSchema } = load('db/recordingsDb.mts');

const H = 60 * 60 * 1000;
const NOW = Date.now();
let source, server, base, token, user;

const side = (id, name, short) => ({ id, name, aliases: [...new Set([name, short].filter(Boolean))], logo: null });
const game = (id, league, start, a, b) => ({ id, league, start, end: null, title: `${a.name} v ${b.name}`, session: null, circuit: null, format: null,
    competitors: [a, b], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } });
const MU = side('360', 'Manchester United', 'Man United');
const MC = side('382', 'Manchester City', 'Man City');
const ARS = side('359', 'Arsenal', 'Arsenal');
const CHE = side('363', 'Chelsea', 'Chelsea');
const SYD = side('11001', 'Sydney FC', 'Sydney');
const MV = side('11002', 'Melbourne Victory', 'Melbourne V');
const SYDW = side('21001', 'Sydney FC', 'Sydney');
const WSW = side('21002', 'Western Sydney Wanderers', 'WS Wanderers');
const WOK = side('99901', 'Woking', 'Woking'); // not in any roster: stays matched by name
const roster = (...teams) => teams.map(t => ({ id: t.id, displayName: t.name, shortDisplayName: t.aliases[1] || t.name, name: t.name, logo: `https://a.espncdn.com/i/teamlogos/${t.id}.png` }));

const GAMES = [
    [game('espn:soccer/eng.1:1', 'EPL', NOW + 2 * H, MU, MC), 'EPL: Manchester United v Manchester City', 'ff'],
    [game('espn:soccer/eng.1:2', 'EPL', NOW + 8 * H, ARS, CHE), 'EPL: Arsenal v Chelsea', 'ff'],
    [game('espn:soccer/eng.1:3', 'EPL', NOW + 14 * H, MC, ARS), 'EPL: Manchester City v Arsenal', 'ff2'],
    [game('espn:soccer/eng.fa:4', 'FA Cup', NOW + 20 * H, WOK, MU), 'FA Cup: Woking v Manchester United', 'ff'],
    [game('espn:soccer/aus.1:5', 'A-League', NOW + 26 * H, SYD, MV), 'A-League: Sydney FC v Melbourne Victory', 'ff2'],
    [game('espn:soccer/aus.w.1:6', 'A-League Women', NOW + 32 * H, SYDW, WSW), 'A-League Women: Sydney FC v Western Sydney Wanderers', 'ff']
];

async function call(method, url, body) {
    const r = await fetch(base + url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
}
function keepRoster(league, teams) {
    sqlite.getDb().prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run(league, JSON.stringify(teams), Date.now());
}
/** What each rule has booked: rule id -> its schedules' game ids, sorted. */
function booked() {
    const out = {};
    for (const s of scheduled.listUpcoming().filter(x => x.rule_id)) (out[s.rule_id] ||= []).push(s.sport_game_id);
    for (const k of Object.keys(out)) out[k].sort();
    return out;
}
function clearBookings() {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM scheduled_recordings WHERE rule_id IS NOT NULL').run();
    d.prepare('DELETE FROM recording_rule_hits').run();
}
const FOLLOW = { sport: 'Football', leagues: ['EPL', 'FA Cup', 'A-League', 'A-League Women'], teams: ['Man United', 'Manchester City', 'Arsenal', 'Woking', 'Sydney FC'] };

before(async () => {
    initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    item.run(`${source.id}:pos_1`, source.id, 'pos_1', 'Optus 1', 1, 'ff', 'ff', 'http://provider.invalid/1.ts');
    item.run(`${source.id}:pos_2`, source.id, 'pos_2', 'Optus 2', 2, 'ff2', 'ff2', 'http://provider.invalid/2.ts');
    const prog = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [g, title, ch] of GAMES) prog.run(ch, source.id, g.start - 10 * 60000, g.start + 2 * H, title, '["Sport"]', 8, null);
    user = await db.users.create({ username: 'mark', role: 'admin' });
    token = auth.generateToken(user);
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    dashboard.store().ingest(GAMES.map(x => x[0]), NOW - 1000);
    keepRoster('EPL', roster(MU, MC, ARS, CHE));
    keepRoster('FA Cup', roster(MU, MC, ARS, CHE));
    keepRoster('A-League', roster(SYD, MV));
    keepRoster('A-League Women', roster(SYDW, WSW));
    sportsEvents.reset();
    const app = express();
    app.use(express.json());
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    app.use('/api/sports', auth.streamAuth, load('routes/sports.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sportsEvents.shutdown(); } catch { /* never started */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

/** Name-only team rules as an older server made them (no espn_id). */
function oldRules() {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM recording_rules').run();
    const ins = d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', ?, 1, ?, ?, 'Football')`);
    return Object.fromEntries(['Man United', 'Manchester City', 'Arsenal', 'Woking', 'Sydney FC'].map(m => [m, Number(ins.run(m, user.id, NOW).lastInsertRowid)]));
}

test('GOLDEN: the migration adds ids and books exactly the same games for every fixture (similar names, an unmatched name)', async () => {
    const rules = load('services/recordingRules.mts');
    const ids = oldRules();
    clearBookings();
    await rules.evaluate({ fresh: true });
    const beforeMigration = booked();
    assert.deepEqual(Object.values(beforeMigration).flat().sort(), GAMES.map(x => x[0].id).sort(), 'every fixture joined and booked once');
    assert.ok(!(beforeMigration[ids['Manchester City']] || []).includes('espn:soccer/eng.fa:4'), 'Man City is not Man United');
    const logs = [];
    const result = await teamIds.migrate({ db: sqlite.getDb(), log: (l) => logs.push(l) });
    const d = sqlite.getDb();
    const row = (m) => d.prepare('SELECT match, espn_id, espn_league FROM recording_rules WHERE id = ?').get(ids[m]);
    assert.deepEqual(row('Man United'), { match: 'Man United', espn_id: '360', espn_league: 'EPL' });
    assert.deepEqual(row('Manchester City'), { match: 'Manchester City', espn_id: '382', espn_league: 'EPL' });
    assert.equal(row('Woking').espn_id, null, 'in no roster: kept by name');
    assert.equal(row('Sydney FC').espn_id, null, 'two teams of the name: kept by name (it books both, as before)');
    assert.ok(result.matched >= 3 && result.unmatched >= 2, JSON.stringify(result));
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^\[Sports\] Team ids: \d+ matched, \d+ kept by name$/, 'counts only, never a name');
    clearBookings();
    await rules.evaluate({ fresh: true });
    assert.deepEqual(booked(), beforeMigration, 'the same games are booked after the migration');
});

test('migration: idempotent, names untouched, follows gain teamIds beside their names; a row changed meanwhile is left', async () => {
    const d = sqlite.getDb();
    oldRules();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    const rawBefore = JSON.parse(prefs.readRow(d, user.id));
    await teamIds.migrate({ db: d, log: () => {} });
    const once1 = { rules: d.prepare('SELECT * FROM recording_rules ORDER BY id').all(), follows: prefs.readRow(d, user.id) };
    const second = await teamIds.migrate({ db: d, log: () => {} });
    assert.equal(second.written, 0, 'a second run writes nothing');
    assert.deepEqual({ rules: d.prepare('SELECT * FROM recording_rules ORDER BY id').all(), follows: prefs.readRow(d, user.id) }, once1);
    const raw = JSON.parse(once1.follows);
    assert.deepEqual(raw.sports[0].teams, rawBefore.sports[0].teams, 'names never rewritten or removed');
    assert.deepEqual(raw.sports[0].leagues, rawBefore.sports[0].leagues);
    const f = prefs.follows(user.id).sports[0];
    assert.deepEqual(f.teamIds, [
        { name: 'Man United', espnId: '360', league: 'EPL' }, { name: 'Man United', espnId: '360', league: 'FA Cup' },
        { name: 'Manchester City', espnId: '382', league: 'EPL' }, { name: 'Manchester City', espnId: '382', league: 'FA Cup' },
        { name: 'Arsenal', espnId: '359', league: 'EPL' }, { name: 'Arsenal', espnId: '359', league: 'FA Cup' },
        { name: 'Sydney FC', espnId: '11001', league: 'A-League' }, { name: 'Sydney FC', espnId: '21001', league: 'A-League Women' }],
        'a follow is every team of its name in its leagues (both Sydney FCs); Woking has none');
    // rollback-safe: the stored value read as an older build reads it (sports/leagues/teams) is unchanged
    const older = (v) => v.sports.map(s => ({ sport: s.sport, leagues: s.leagues, teams: s.teams }));
    assert.deepEqual(older(raw), older(rawBefore));
    // a plan whose row changed before it was applied leaves that row for the next run
    oldRules();
    const plan = teamIds.plan(d, (league) => JSON.parse(d.prepare('SELECT data FROM sport_fixture_teams WHERE league = ?').get(league)?.data || '[]'));
    d.prepare(`UPDATE recording_rules SET match = 'Arsenal FC' WHERE match = 'Arsenal'`).run();
    teamIds.apply(d, plan);
    assert.equal(d.prepare(`SELECT espn_id FROM recording_rules WHERE match = 'Arsenal FC'`).get().espn_id, null);
    assert.equal(d.prepare(`SELECT espn_id FROM recording_rules WHERE match = 'Man United'`).get().espn_id, '360');
});

test('a team rule with an espnId books that team only: the A-League Sydney FC, never the A-League Women one (old code: both)', async () => {
    const rules = load('services/recordingRules.mts');
    sqlite.getDb().prepare('DELETE FROM recording_rules').run();
    clearBookings();
    const bad = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '11001' });
    assert.equal(bad.status, 400, 'an id needs its league');
    assert.equal((await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: 'x1', league: 'A-League' })).status, 400);
    assert.equal((await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '11001', league: 'NBA' })).status, 400);
    const men = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '11001', league: 'A-League' });
    assert.equal(men.status, 201, JSON.stringify(men.body));
    assert.equal(men.body.espnId, '11001');
    const women = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '21001', league: 'A-League Women' });
    assert.equal(women.status, 201, 'another team of the same name is its own rule');
    assert.notEqual(women.body.id, men.body.id);
    await rules.evaluate({ fresh: true });
    const b = booked();
    assert.deepEqual(b[men.body.id], ['espn:soccer/aus.1:5']);
    assert.deepEqual(b[women.body.id], ['espn:soccer/aus.w.1:6']);
    // a name-only rule made by an older app is adopted by the first id rule of its name, not doubled
    sqlite.getDb().prepare('DELETE FROM recording_rules').run();
    const named = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Arsenal', sport: 'Football' });
    assert.equal(named.body.espnId, null);
    const adopt = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Arsenal', sport: 'Football', espnId: '359', league: 'EPL' });
    assert.equal(adopt.body.id, named.body.id);
    assert.equal(adopt.body.espnId, '359');
    const again = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'arsenal', sport: 'Football' });
    assert.notEqual(again.body.id, named.body.id, 'an older app asking by name gets a rule that books by name, never the one-team rule');
    assert.equal(again.body.espnId, null);
});

test('teamMatcher: by id (a side without one falls back to its name); without an id by name, as before', () => {
    const { teamMatcher } = load('services/recordingRules.mts');
    const byId = teamMatcher({ match: 'Sydney FC', espn_id: '11001', espn_source: 'chosen' });
    assert.equal(byId({ name: 'Sydney FC', aliases: [] }, { id: 'espn:soccer/aus.1:5' }), true, 'a side with no id: by name');
    assert.equal(byId(SYDW, { id: 'espn:soccer/aus.w.1:6' }), false, 'the other Sydney FC, in an ESPN game');
    assert.equal(byId(SYD, { id: 'espn:soccer/aus.1:5' }), true);
    assert.equal(byId({ id: '77', name: 'Sydney FC', aliases: [] }, { id: 'cd:123' }), true,
        'another feed\'s game: its sides\' ids are not ESPN\'s, so by name');
    const byName = teamMatcher({ match: 'Man United' });
    assert.equal(byName(MU, { id: 'espn:soccer/eng.1:1' }), true);
    assert.equal(byName(MC, { id: 'espn:soccer/eng.1:1' }), false);
});

test('PUT /follows: teamIds checked and saved; a save without teamIds keeps the ids of the names it still follows', async () => {
    const put = (body) => call('PUT', '/api/sports/follows', body);
    const sport = { sport: 'Football', leagues: ['A-League', 'A-League Women'], teams: ['Sydney FC'] };
    assert.equal((await put({ sports: [{ ...sport, teamIds: [{ name: 'Arsenal', espnId: '359', league: 'EPL' }] }] })).status, 400, 'a name not followed');
    assert.equal((await put({ sports: [{ ...sport, teamIds: [{ name: 'Sydney FC', espnId: '11001', league: 'NBA' }] }] })).status, 400, 'a league of another sport');
    assert.equal((await put({ sports: [{ ...sport, teamIds: [{ name: 'Sydney FC', espnId: 'abc', league: 'A-League' }] }] })).status, 400);
    assert.equal((await put({ sports: [{ ...sport, teamIds: [{ name: 'Sydney FC', espnId: '1', league: 'A-League', x: 1 }] }] })).status, 400);
    const saved = await put({ sports: [{ ...sport, teamIds: [{ name: 'sydney fc', espnId: '11001', league: 'A-League' }] }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    // #431 (1.19.0): an answer's entries may also carry the roster's logo and shortName (GET/PUT add them)
    const ids = list => list?.map(({ name, espnId, league }) => ({ name, espnId, league }));
    assert.deepEqual(ids(saved.body.sports[0].teamIds), [{ name: 'Sydney FC', espnId: '11001', league: 'A-League' }]);
    // an older app saves names only: the ids of the names kept stay; a name dropped loses its ids
    const older = await put({ sports: [{ sport: 'Football', leagues: ['A-League'], teams: ['Sydney FC', 'Arsenal'] }] });
    assert.deepEqual(ids(older.body.sports[0].teamIds), [{ name: 'Sydney FC', espnId: '11001', league: 'A-League' }]);
    const dropped = await put({ sports: [{ sport: 'Football', leagues: ['A-League'], teams: ['Arsenal'] }] });
    assert.equal(dropped.body.sports[0].teamIds, undefined, 'no ids: the field is left out (older apps read the frozen shape)');
});

test('GET /names/search: 2-60 characters, across leagues, teams before people, one row per team (same name, two leagues), ids and logo handles', async () => {
    assert.equal((await call('GET', '/api/sports/names/search?q=s')).status, 400);
    assert.equal((await call('GET', '/api/sports/names/search?q=%20s%20')).status, 400, 'trimmed');
    assert.equal((await call('GET', `/api/sports/names/search?q=${'x'.repeat(61)}`)).status, 400);
    const r = await call('GET', '/api/sports/names/search?q=sydney');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rows = r.body.results.map(x => [x.name, x.league, x.espnId, x.kind, x.sport]);
    assert.deepEqual(rows.slice(0, 3), [
        ['Sydney FC', 'A-League', '11001', 'team', 'Football'],
        ['Sydney FC', 'A-League Women', '21001', 'team', 'Football'],
        ['Western Sydney Wanderers', 'A-League Women', '21002', 'team', 'Football']], 'names starting with the text first');
    assert.match(r.body.results[0].logo, /^\/api\/logo\//, 'an opaque same-origin handle, never the ESPN address');
    const man = await call('GET', '/api/sports/names/search?q=man%20u');
    assert.deepEqual(man.body.results.map(x => [x.name, x.league]), [['Manchester United', 'EPL'], ['Manchester United', 'FA Cup']]);
});

test('GET /names/search: people after teams, capped at 40; tennis players withheld while results are hidden', async () => {
    const t1 = { id: 'espn:tennis/atp:1', league: 'ATP Tour', start: NOW - H, end: null, title: 'Zverev v Sinner', session: null, circuit: null, format: null,
        competitors: [{ id: '3001', name: 'Alexander Zverev', aliases: ['Alexander Zverev'] }, { id: '3002', name: 'Jannik Sinner', aliases: ['Jannik Sinner'] }],
        snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } };
    dashboard.store().ingest([t1], Date.now());
    const many = Array.from({ length: 50 }, (_, i) => ({ id: String(500 + i), displayName: `Zed United ${String(i).padStart(2, '0')}`, shortDisplayName: `Zed ${i}` }));
    keepRoster('Championship', many);
    const r = await call('GET', '/api/sports/names/search?q=ze');
    assert.equal(r.body.results.length, 40, 'capped');
    assert.ok(r.body.results.every(x => x.kind === 'team'), 'teams fill the cap before people');
    const p = await call('GET', '/api/sports/names/search?q=zverev');
    assert.deepEqual(p.body.results.map(x => [x.name, x.kind]), [['Alexander Zverev', 'person']]);
    // the same spoiler rule as /names: who a tennis card lists is only what was known before any result (playersFor)
    const withheld = dashboard.playersFor(t1, true) || [];
    const shown = (await call('GET', '/api/sports/names/search?q=sinner')).body.results.map(x => x.name);
    for (const n of shown) assert.ok(t1.competitors.some(c => c.name === n) || withheld.includes(n), 'never a name /names would withhold');
});

// ---- Codex round 1 on 1091 -------------------------------------------------------------------------------------------

test('Codex R1 high: a roster that is missing (or an id that would change the games booked) never narrows a name rule', async () => {
    const d = sqlite.getDb();
    oldRules();
    d.prepare('DELETE FROM sport_follows').run(); // ids kept from the tests above would stay (a names-only save keeps them)
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    const rosterRow = (league) => JSON.parse(d.prepare('SELECT data FROM sport_fixture_teams WHERE league = ?').get(league)?.data || '[]');
    const women = d.prepare('SELECT data FROM sport_fixture_teams WHERE league = ?').get('A-League Women').data;
    d.prepare('DELETE FROM sport_fixture_teams WHERE league = ?').run('A-League Women'); // unreadable for now
    await teamIds.migrate({ db: d, log: () => {}, fetchRoster: async () => [] });
    const idOf = (m) => d.prepare('SELECT espn_id FROM recording_rules WHERE match = ?').get(m).espn_id;
    assert.equal(idOf('Sydney FC'), null, 'one Sydney FC in the rosters it could read is no proof: both teams stay, by name');
    assert.equal(idOf('Arsenal'), null, 'a rule whose competitions are not all covered waits for a later run');
    assert.equal(prefs.follows(user.id).sports[0].teamIds, undefined, 'nor a follow');
    d.prepare('INSERT INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run('A-League Women', women, Date.now());
    await teamIds.migrate({ db: d, log: () => {} });
    assert.equal(idOf('Arsenal'), '359', 'migrated once covered');
    // an id that would drop a game the name books today (a side of the name under another id) is not added
    oldRules();
    const g = game('espn:soccer/eng.1:9', 'EPL', NOW + 40 * H, { ...ARS, id: '77777' }, CHE);
    const plan = teamIds.plan(d, rosterRow, [...GAMES.map(x => x[0]), g]);
    assert.ok(!plan.rules.some(r => r.match === 'Arsenal'), 'Arsenal by id would lose a game: kept by name');
    assert.ok(plan.rules.some(r => r.match === 'Man United'));
});

test('Codex R1 high + medium: an id rule never takes over another viewer\'s rule; one rule per id whatever its name', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM recording_rules').run();
    const other = await db.users.create({ username: 'jo', role: 'user' });
    d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', 'Sydney FC', 1, ?, ?, 'Football')`).run(other.id, NOW);
    const mine = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '21001', league: 'A-League Women' });
    assert.equal(mine.status, 201, 'a rule of its own');
    assert.equal(d.prepare('SELECT espn_id FROM recording_rules WHERE created_by = ?').get(other.id).espn_id, null, 'the other viewer\'s rule is untouched');
    const full = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney Football Club', sport: 'Football', espnId: '21001', league: 'A-League Women' });
    assert.equal(full.body.id, mine.body.id, 'the same ESPN team under another name is the same rule');
});

test('Codex R1 medium: ids a client cleared stay cleared at the next start', async () => {
    const d = sqlite.getDb();
    oldRules();
    const put = await call('PUT', '/api/sports/follows', { sports: [{ ...FOLLOW, teamIds: [] }] });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    await teamIds.migrate({ db: d, log: () => {} });
    assert.equal(prefs.follows(user.id).sports[0].teamIds, undefined, 'the chosen (empty) list is kept');
    // an older app saving names only keeps the choice too
    await call('PUT', '/api/sports/follows', { sports: [FOLLOW] });
    await teamIds.migrate({ db: d, log: () => {} });
    assert.equal(prefs.follows(user.id).sports[0].teamIds, undefined);
    assert.equal('idsChosen' in prefs.follows(user.id).sports[0], false, 'the marker is stored, never answered');
});

// ---- Codex round 2 on 1092 -------------------------------------------------------------------------------------------

test('Codex R2 high: an inferred id never narrows a rule: it still books by name after its follows or the teams change', async () => {
    const d = sqlite.getDb();
    oldRules();
    d.prepare('DELETE FROM sport_follows').run();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    await teamIds.migrate({ db: d, log: () => {} });
    const r = d.prepare('SELECT * FROM recording_rules WHERE match = ?').get('Man United');
    assert.deepEqual([r.espn_id, r.espn_source], ['360', 'migrated'], 'kept for the apps');
    const { teamMatcher } = load('services/recordingRules.mts');
    assert.equal(teamMatcher(r)({ id: '999', name: 'Man United', aliases: [] }, { id: 'espn:soccer/eng.1:77' }), true,
        'a side of the name under another id is still the rule\'s (an unseen team of the name, a league added later)');
    assert.equal(load('services/recordingRules.mts').get(r.id).espnId, null, 'an inferred id is the server\'s only: the rule books by name');
    // the migration leaves off an id another rule of the sport already has
    oldRules();
    d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport, espn_id, espn_league, espn_source)
        VALUES ('team', 'Manchester United', 1, ?, ?, 'Football', '360', 'EPL', 'chosen')`).run(user.id, NOW);
    await teamIds.migrate({ db: d, log: () => {} });
    assert.equal(d.prepare('SELECT espn_id FROM recording_rules WHERE match = ?').get('Man United').espn_id, null, 'one rule per team');
    // an id rule asked by its maker takes over their migrated rule of that team, whatever its name
    oldRules();
    await teamIds.migrate({ db: d, log: () => {} });
    const migrated = d.prepare('SELECT id FROM recording_rules WHERE match = ?').get('Man United').id;
    const chosen = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Manchester United', sport: 'Football', espnId: '360', league: 'EPL' });
    assert.equal(chosen.body.id, migrated);
    assert.equal(d.prepare('SELECT espn_source FROM recording_rules WHERE id = ?').get(migrated).espn_source, 'chosen');
});

test('Codex R2 medium: a name-only request is never answered by a one-team rule (one or two Sydney FCs)', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM recording_rules').run();
    const men = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '11001', league: 'A-League' });
    const byName1 = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football' });
    assert.notEqual(byName1.body.id, men.body.id);
    assert.equal(byName1.body.espnId, null);
    const women = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '21001', league: 'A-League Women' });
    const byName2 = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football' });
    assert.ok(![men.body.id, women.body.id].includes(byName2.body.id), 'with two Sydney FC rules, still a rule by name');
    assert.equal(byName2.body.espnId, null);
});

test('Codex R2 medium: search keeps two ids of one name in one league as two rows (a roster team and a card side)', async () => {
    keepRoster('FA Cup', [...roster(MU, MC, ARS, CHE), { id: '101', displayName: 'United FC', shortDisplayName: 'United' }]);
    dashboard.store().ingest([game('espn:soccer/eng.fa:50', 'FA Cup', NOW + 50 * H, side('202', 'United FC', 'United'), CHE)], Date.now());
    const r = await call('GET', '/api/sports/names/search?q=united%20fc');
    assert.deepEqual(r.body.results.filter(x => x.league === 'FA Cup').map(x => x.espnId).sort(), ['101', '202']);
});

// ---- Codex fix check on 1093 -----------------------------------------------------------------------------------------

test('1093 fix check: choosing a team lets another account\'s inferred id go; a same-name rule is adopted whatever id was inferred', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM recording_rules').run();
    const jo = d.prepare('SELECT id FROM app_users WHERE id != ? ORDER BY id LIMIT 1').get(user.id)?.id ?? (await db.users.create({ username: 'jo2', role: 'user' })).id;
    const ins = d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport, espn_id, espn_league, espn_source)
        VALUES ('team', ?, 1, ?, ?, 'Football', ?, ?, 'migrated')`);
    const theirs = Number(ins.run('Arsenal', jo, NOW, '359', 'EPL').lastInsertRowid);
    const mine = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Arsenal', sport: 'Football', espnId: '359', league: 'EPL' });
    assert.equal(mine.status, 201);
    assert.deepEqual(d.prepare('SELECT match, espn_id, espn_source FROM recording_rules WHERE id = ?').get(theirs), { match: 'Arsenal', espn_id: null, espn_source: null },
        'their rule still books by name; the id is stored once');
    assert.equal(d.prepare(`SELECT COUNT(*) AS n FROM recording_rules WHERE espn_id = '359'`).get().n, 1);
    // the migration inferred the A-League Sydney FC; its maker then chooses the A-League Women one under the same name
    const broad = Number(ins.run('Sydney FC', user.id, NOW, '11001', 'A-League').lastInsertRowid);
    const women = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney FC', sport: 'Football', espnId: '21001', league: 'A-League Women' });
    assert.equal(women.body.id, broad, 'that rule becomes the chosen team\'s, no second rule left booking both');
    assert.equal(women.body.espnId, '21001');
});

// ---- Codex fix check on 1094 -----------------------------------------------------------------------------------------

test('1094 fix check: a refused create leaves another account\'s id as it was; asking again for a chosen team tidies an older duplicate', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM recording_rules').run();
    const jo = d.prepare('SELECT id FROM app_users WHERE id != ? ORDER BY id LIMIT 1').get(user.id).id;
    const ins = d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport, espn_id, espn_league, espn_source)
        VALUES ('team', ?, 1, ?, ?, 'Football', ?, ?, ?)`);
    const theirs = Number(ins.run('Arsenal', jo, NOW, '359', 'EPL', 'migrated').lastInsertRowid);
    const filler = d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at) VALUES ('sport', ?, 1, ?, ?)`);
    for (let i = 0; d.prepare('SELECT COUNT(*) AS n FROM recording_rules').get().n < 100; i++) filler.run(`word ${i}`, jo, NOW);
    const refused = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Arsenal', sport: 'Football', espnId: '359', league: 'EPL' });
    assert.equal(refused.status, 400, 'at the cap');
    assert.equal(d.prepare('SELECT espn_id FROM recording_rules WHERE id = ?').get(theirs).espn_id, '359', 'nothing changed');
    d.prepare(`DELETE FROM recording_rules WHERE kind = 'sport'`).run();
    // a chosen rule beside another account's migrated one of the same id (as 1093 could leave them): asking again tidies it
    const chosen = Number(ins.run('Arsenal', user.id, NOW, '359', 'EPL', 'chosen').lastInsertRowid);
    const again = await call('POST', '/api/recordings/rules', { kind: 'team', match: 'Arsenal', sport: 'Football', espnId: '359', league: 'EPL' });
    assert.equal(again.body.id, chosen);
    assert.equal(d.prepare('SELECT espn_id FROM recording_rules WHERE id = ?').get(theirs).espn_id, null);
    assert.equal(d.prepare(`SELECT COUNT(*) AS n FROM recording_rules WHERE espn_id = '359'`).get().n, 1);
});

// ---- Codex fix checks on the Apple R2 fixes and on 1096: a stopped sport books nothing ----------------------------------

test('a team rule whose maker follows none of its sport\'s competitions books nothing; following one again resumes it (old code: every competition)', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    d.prepare('DELETE FROM sport_follows').run();
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] }); // Football stopped
    const ins = d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', ?, 1, ?, ?, 'Football')`);
    const id = Number(ins.run('Arsenal', user.id, NOW).lastInsertRowid);
    await rules.evaluate({ fresh: true });
    assert.equal(booked()[id], undefined, 'nothing booked while the maker follows no football competition');
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['FA Cup'], teams: ['Arsenal'] }] });
    sportsEvents.reset();
    await rules.evaluate({ fresh: true });
    assert.deepEqual(booked()[id], undefined, 'Arsenal has no FA Cup game here: still nothing (never the EPL ones)');
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    sportsEvents.reset();
    await rules.evaluate({ fresh: true });
    assert.deepEqual(booked()[id], ['espn:soccer/eng.1:2', 'espn:soccer/eng.1:3']);
});

test('a rule switched off while its evaluation awaited the guide makes no schedule', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    sportsEvents.reset();
    const id = Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', 'Arsenal', 1, ?, ?, 'Football')`)
        .run(user.id, NOW).lastInsertRowid);
    const real = sportsEvents.stubs.eventsFor;
    sportsEvents.stubs.eventsFor = async (...args) => {
        const out = await real.apply(sportsEvents, args);
        d.prepare('UPDATE recording_rules SET enabled = 0 WHERE id = ?').run(id); // another device, mid-pass
        return out;
    };
    try { await rules.evaluate({ fresh: true }); } finally { sportsEvents.stubs.eventsFor = real; }
    assert.equal(booked()[id], undefined);
    d.prepare('UPDATE recording_rules SET enabled = 1 WHERE id = ?').run(id);
    await rules.evaluate({ fresh: true });
    assert.ok(booked()[id]?.length, 'the same rule left on books (the guard, not the fixture, held it back)');
});

// ---- Codex fix check on 1097 --------------------------------------------------------------------------------------------

test('1097 fix check: a one-game request books its game for an account that follows none of the sport (old 1097: nothing)', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Collingwood'] }] });
    sportsEvents.reset();
    const made = rules.create({ kind: 'game', gameId: 'espn:soccer/eng.1:2' }, user.id);
    assert.ok(made.rule, JSON.stringify(made));
    await rules.evaluate({ fresh: true });
    assert.deepEqual(booked()[made.rule.id], ['espn:soccer/eng.1:2']);
    prefs.setFollows(user.id, { sports: [FOLLOW] });
});

test('1097 fix check: a pass that awaited the guide while its maker stopped the sport books nothing; one league off, none of it', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    const real = sportsEvents.stubs.eventsFor;
    const run = async (id, follows) => {
        sportsEvents.reset();
        sportsEvents.stubs.eventsFor = async (...args) => {
            const out = await real.apply(sportsEvents, args);
            prefs.setFollows(user.id, follows); // another device, mid-pass
            return out;
        };
        try { await rules.evaluate({ fresh: true }); } finally { sportsEvents.stubs.eventsFor = real; }
        return booked()[id];
    };
    const ins = d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', ?, 1, ?, ?, 'Football')`);
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    let id = Number(ins.run('Arsenal', user.id, NOW).lastInsertRowid);
    assert.equal(await run(id, { sports: [{ sport: 'Tennis', leagues: ['ATP'], teams: [] }] }), undefined);
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    id = Number(ins.run('Manchester United', user.id, NOW).lastInsertRowid);
    assert.deepEqual(await run(id, { sports: [{ sport: 'Football', leagues: ['FA Cup'], teams: ['Manchester United'] }] }), ['espn:soccer/eng.fa:4'],
        'the EPL game is dropped, the FA Cup one booked');
    prefs.setFollows(user.id, { sports: [FOLLOW] });
});

test('1097 fix check: a rule switched off mid-pass keeps its booking when the guide moved the game to another channel', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    sportsEvents.reset();
    const id = Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', 'Arsenal', 1, ?, ?, 'Football')`)
        .run(user.id, NOW).lastInsertRowid);
    await rules.evaluate({ fresh: true });
    const first = scheduled.listUpcoming().find(s => s.rule_id === id && s.sport_game_id === 'espn:soccer/eng.1:2');
    assert.ok(first);
    d.prepare(`UPDATE scheduled_recordings SET channel_item_id = 'pos_2', channel_stable_id = 'ff2' WHERE id = ?`).run(first.id); // the guide moved it
    const real = sportsEvents.stubs.eventsFor;
    sportsEvents.reset();
    sportsEvents.stubs.eventsFor = async (...args) => {
        const out = await real.apply(sportsEvents, args);
        d.prepare('UPDATE recording_rules SET enabled = 0 WHERE id = ?').run(id);
        return out;
    };
    try { await rules.evaluate({ fresh: true }); } finally { sportsEvents.stubs.eventsFor = real; }
    const kept = d.prepare('SELECT status, rule_id FROM scheduled_recordings WHERE id = ?').get(first.id);
    assert.equal(kept.status, 'scheduled');
    assert.equal(kept.rule_id, id);
});

test('1097 fix check: another account\'s team rule that books nothing becomes the asker\'s when the asker follows the sport', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    const other = await db.users.create({ username: `away-${Date.now()}`, role: 'user' });
    prefs.setFollows(other.id, { sports: [{ sport: 'Tennis', leagues: ['ATP'], teams: [] }] }); // stopped football
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    const theirs = Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', 'Arsenal', 1, ?, ?, 'Football')`)
        .run(other.id, NOW).lastInsertRowid);
    const made = rules.create({ kind: 'team', match: 'Arsenal', sport: 'Football' }, user.id);
    assert.equal(made.rule.id, theirs);
    assert.equal(d.prepare('SELECT created_by FROM recording_rules WHERE id = ?').get(theirs).created_by, user.id);
    sportsEvents.reset();
    await rules.evaluate({ fresh: true });
    assert.deepEqual(booked()[theirs], ['espn:soccer/eng.1:2', 'espn:soccer/eng.1:3']);
    // a rule whose maker still follows the sport stays theirs
    prefs.setFollows(other.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] });
    d.prepare('UPDATE recording_rules SET created_by = ? WHERE id = ?').run(other.id, theirs);
    rules.create({ kind: 'team', match: 'Arsenal', sport: 'Football' }, user.id);
    assert.equal(d.prepare('SELECT created_by FROM recording_rules WHERE id = ?').get(theirs).created_by, other.id);
});

test('Apple fix check: Record on for a team adopts the asker\'s switched-off name rule and turns it on (old: stayed off)', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    const id = Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', 'Arsenal', 0, ?, ?, 'Football')`)
        .run(user.id, NOW).lastInsertRowid);
    const made = rules.create({ kind: 'team', match: 'Arsenal', sport: 'Football', espnId: '359', league: 'EPL' }, user.id);
    assert.equal(made.rule.id, id);
    assert.equal(made.rule.enabled, true);
    assert.equal(made.rule.espnId, '359');
});

// ---- Independent review and the 1098 fix check ------------------------------------------------------------------------

test('review high: basketball ids are per league (NBA 5 Cavaliers, WNBA 5 Fever); soccer ids span competitions', () => {
    const rules = load('services/recordingRules.mts');
    const cavs = side('5', 'Cleveland Cavaliers', 'Cavaliers'), fever = side('5', 'Indiana Fever', 'Fever'), bulls = side('4', 'Chicago Bulls', 'Bulls');
    const nba = game('espn:basketball/nba:1', 'NBA', NOW, cavs, bulls), wnba = game('espn:basketball/wnba:2', 'WNBA', NOW, fever, side('3', 'Dallas Wings', 'Wings'));
    const m = rules.teamMatcher({ match: 'Cleveland Cavaliers', espn_id: '5', espn_source: 'chosen', sport: 'Basketball', espn_league: 'NBA' });
    assert.equal(m(cavs, nba), true);
    assert.equal(m(fever, wnba), false, 'never the WNBA team of the same number');
    const ars = rules.teamMatcher({ match: 'Arsenal', espn_id: '359', espn_source: 'chosen', sport: 'Football', espn_league: 'EPL' });
    assert.equal(ars(side('359', 'Arsenal FC', 'Arsenal'), game('espn:soccer/eng.fa:9', 'FA Cup', NOW, side('359', 'Arsenal FC', 'Arsenal'), WOK)), true, 'one Arsenal across competitions');
});

test('review high: a Fever rule is its own rule beside a Cavaliers rule of the same number', () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    prefs.setFollows(user.id, { sports: [FOLLOW, { sport: 'Basketball', leagues: ['NBA', 'WNBA'], teams: ['Cleveland Cavaliers', 'Indiana Fever'] }] });
    const a = rules.create({ kind: 'team', match: 'Cleveland Cavaliers', sport: 'Basketball', espnId: '5', league: 'NBA' }, user.id);
    const b = rules.create({ kind: 'team', match: 'Indiana Fever', sport: 'Basketball', espnId: '5', league: 'WNBA' }, user.id);
    assert.ok(a.rule && b.rule, JSON.stringify([a, b]));
    assert.notEqual(a.rule.id, b.rule.id);
    assert.equal(b.existing, undefined);
    prefs.setFollows(user.id, { sports: [FOLLOW] });
});

test('review medium: a team rule says when it books nothing (its maker follows none of its sport)', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    const other = await db.users.create({ username: `dormant-${Date.now()}`, role: 'user' });
    prefs.setFollows(other.id, { sports: [{ sport: 'Tennis', leagues: ['ATP'], teams: [] }] });
    const ins = d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', ?, 1, ?, ?, 'Football')`);
    const theirs = Number(ins.run('Arsenal', other.id, NOW).lastInsertRowid);
    const mine = Number(ins.run('Chelsea', user.id, NOW).lastInsertRowid);
    assert.equal(rules.get(theirs).dormant, true);
    assert.equal(rules.get(mine).dormant, false);
});

test('1098 fix check: a rule handed to another account mid-pass books nothing that pass; a dormant disabled rule taken over is on', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    const other = await db.users.create({ username: `handed-${Date.now()}`, role: 'user' });
    prefs.setFollows(other.id, { sports: [{ sport: 'Football', leagues: ['FA Cup'], teams: [] }] });
    const id = Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport) VALUES ('team', 'Arsenal', 1, ?, ?, 'Football')`)
        .run(user.id, NOW).lastInsertRowid);
    const real = sportsEvents.stubs.eventsFor;
    sportsEvents.reset();
    sportsEvents.stubs.eventsFor = async (...args) => {
        const out = await real.apply(sportsEvents, args);
        d.prepare('UPDATE recording_rules SET created_by = ? WHERE id = ?').run(other.id, id);
        return out;
    };
    try { await rules.evaluate({ fresh: true }); } finally { sportsEvents.stubs.eventsFor = real; }
    assert.equal(booked()[id], undefined, 'no EPL game booked from the former maker\'s follows');

    d.prepare('DELETE FROM recording_rules').run();
    prefs.setFollows(other.id, { sports: [{ sport: 'Tennis', leagues: ['ATP'], teams: [] }] });
    const off = Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport, espn_id, espn_league, espn_source)
        VALUES ('team', 'Arsenal', 0, ?, ?, 'Football', '359', 'EPL', 'chosen')`).run(other.id, NOW).lastInsertRowid);
    const made = rules.create({ kind: 'team', match: 'Arsenal', sport: 'Football', espnId: '359', league: 'EPL' }, user.id);
    assert.equal(made.rule.id, off);
    assert.equal(made.rule.enabled, true);
    assert.equal(made.rule.dormant, false);
});

test('1099 + 1100 fix checks: a rule handed over while the engine writes books nothing and leaves a viewer\'s recording; rules answer espnLeague', async () => {
    const d = sqlite.getDb();
    const rules = load('services/recordingRules.mts');
    const engine = load('services/recordingEngine.mts');
    d.prepare('DELETE FROM recording_rules').run();
    clearBookings();
    prefs.setFollows(user.id, { sports: [FOLLOW] });
    const other = await db.users.create({ username: `late-${Date.now()}`, role: 'user' });
    prefs.setFollows(other.id, { sports: [{ sport: 'Football', leagues: ['FA Cup'], teams: [] }] });
    const id = Number(d.prepare(`INSERT INTO recording_rules (kind, match, enabled, created_by, created_at, sport, espn_id, espn_league, espn_source)
        VALUES ('team', 'Arsenal', 1, ?, ?, 'Football', '359', 'EPL', 'chosen')`).run(user.id, NOW).lastInsertRowid);
    assert.equal(rules.get(id).espnLeague, 'EPL');
    // a viewer's own recording of the EPL game's listing (no game id): never touched by the rule's pass
    const ep = d.prepare(`SELECT start_time, end_time FROM epg_programs WHERE title = 'EPL: Arsenal v Chelsea'`).get();
    const manual = await engine.scheduleFromProgram({ sourceId: source.id, channelItemId: 'pos_1', channelName: 'Optus 1', title: 'EPL: Arsenal v Chelsea',
        programStart: ep.start_time, programEnd: ep.end_time, createdBy: user.id });
    const real = engine.scheduleFromProgram;
    let moved = false;
    replaceExport(engine, 'scheduleFromProgram', async (args) => real.call(engine, { ...args, guard: () => {
        if (!moved) { moved = true; d.prepare('UPDATE recording_rules SET created_by = ? WHERE id = ?').run(other.id, id); } // during the settings await
        return args.guard ? args.guard() : true;
    } }));
    sportsEvents.reset();
    try { await rules.evaluate({ fresh: true }); } finally { replaceExport(engine, 'scheduleFromProgram', real); }
    assert.equal(booked()[id], undefined);
    assert.equal(scheduled.listUpcoming().filter(x => x.sport_game_id?.startsWith('espn:soccer/eng.1') && x.status === 'scheduled' && !x.rule_id).length, 0,
        'nothing made for the former maker');
    assert.equal(d.prepare('SELECT status FROM scheduled_recordings WHERE id = ?').get(manual.id).status, 'scheduled', 'the viewer\'s recording stays');
    d.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(manual.id);
});

// ---- 1.19.0 ---------------------------------------------------------------------------------------------------------------

// #430: ESPN's AFL roster lists a second "Sydney Swans" (abbreviation GCFC, the Gold Coast badge, #281): the search showed
// it as its own row with the Gold Coast logo. Fails before 1.19.0: two Sydney Swans rows in AFL, one with the GC badge.
test('#430 names/search: a roster entry whose abbreviation does not fit its name (beside one that does) is no row; two clubs of one name stay', async () => {
    const SWANS = 'https://a.espncdn.com/i/teamlogos/afl/500/syd.png', SUNS = 'https://a.espncdn.com/i/teamlogos/afl/500/gcfc.png';
    keepRoster('AFL', [
        { id: '9', displayName: 'Sydney Swans', shortDisplayName: 'Sydney Swans', abbreviation: 'SYD', logo: SWANS },
        { id: '19', displayName: 'Sydney Swans', shortDisplayName: 'Sydney Swans', abbreviation: 'GCFC', logo: SUNS },
        { id: '4', displayName: 'Collingwood', shortDisplayName: 'Collingwood', abbreviation: 'COLL', logo: SWANS }]);
    // an ESPN game naming the misfit id under that name brings no row back; another feed's game (no id) joins the roster row
    dashboard.store().ingest([
        game('espn:australian-football/afl:430', 'AFL', NOW + 30 * H, side('19', 'Sydney Swans', 'Swans'), side('4', 'Collingwood', 'Pies')),
        game('aflfeed:430', 'AFL', NOW + 31 * H, { ...side('x1', 'Sydney Swans', 'Swans'), logo: SUNS }, side('x2', 'Collingwood', 'Pies'))], Date.now());
    const r = await call('GET', '/api/sports/names/search?q=sydney%20sw');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const afl = r.body.results.filter(x => x.league === 'AFL');
    assert.deepEqual(afl.map(x => [x.name, x.espnId]), [['Sydney Swans', '9']], 'one Sydney Swans, the roster\'s own');
    assert.equal(afl[0].logo, load('services/logoCache').registerLogo(SWANS), 'the roster\'s badge, never the game feed\'s');
    // no abbreviations to judge by: two clubs of one name are two teams (the A-League rows stay as they were)
    const syd = (await call('GET', '/api/sports/names/search?q=sydney%20fc')).body.results.map(x => [x.league, x.espnId]);
    assert.deepEqual(syd.filter(([l]) => l.startsWith('A-League')), [['A-League', '11001'], ['A-League Women', '21001']]);
});

// #431: a new favourite had no badge until the front page listed it under the same name. GET /follows now gives each
// team id its roster badge and ESPN's short name. Fails before 1.19.0: teamIds entries carried name, espnId, league only.
test('#431 GET/PUT /follows: each team id carries its roster badge and short name; sent back as got, nothing extra is stored', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM sport_follows').run();
    const SWANS = 'https://a.espncdn.com/i/teamlogos/afl/500/syd.png';
    keepRoster('AFL', [{ id: '9', displayName: 'Sydney Swans', shortDisplayName: 'Swans', abbreviation: 'SYD', logo: SWANS }]);
    keepRoster('EPL', roster(MU, MC, ARS, CHE));
    keepRoster('FA Cup', roster(MU, MC, ARS, CHE));
    const put = await call('PUT', '/api/sports/follows', { sports: [
        { sport: 'Australian football', leagues: ['AFL'], teams: ['Sydney Swans', 'Collingwood'], teamIds: [{ name: 'Sydney Swans', espnId: '9', league: 'AFL' }, { name: 'Collingwood', espnId: '4', league: 'AFL' }] },
        { sport: 'Football', leagues: ['FA Cup'], teams: ['Arsenal'], teamIds: [{ name: 'Arsenal', espnId: '359', league: 'Champions League' }] }] });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const got = await call('GET', '/api/sports/follows');
    const afl = got.body.sports.find(s => s.sport === 'Australian football').teamIds;
    const swans = afl.find(t => t.espnId === '9');
    assert.equal(swans.logo, load('services/logoCache').registerLogo(SWANS), 'the roster badge as a logo handle');
    assert.equal(swans.shortName, 'Swans');
    const pies = afl.find(t => t.espnId === '4');
    assert.ok(!('logo' in pies) && !('shortName' in pies), 'not in the roster: nothing added');
    // Football numbers a club once across competitions: an id stored under a league with no kept roster finds it in another
    const ars = got.body.sports.find(s => s.sport === 'Football').teamIds[0];
    assert.match(ars.logo, /^\/api\/logo\//);
    assert.equal(ars.shortName, 'Arsenal');
    assert.deepEqual(put.body.sports.find(s => s.sport === 'Australian football').teamIds.find(t => t.espnId === '9').shortName, 'Swans', 'PUT answers the same');
    // a client that sends entries back as it got them is not refused; only name, espnId and league are kept
    const again = await call('PUT', '/api/sports/follows', { sports: got.body.sports.map(({ sport, leagues, teams, teamIds }) => ({ sport, leagues, teams, ...(teamIds ? { teamIds } : {}) })) });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    const stored = JSON.stringify(prefs.follows(user.id));
    assert.ok(!stored.includes('shortName') && !stored.includes('/api/logo/'), 'never stored');
    assert.equal((await call('PUT', '/api/sports/follows', { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Sydney Swans'],
        teamIds: [{ name: 'Sydney Swans', espnId: '9', league: 'AFL', colour: 'red' }] }] })).status, 400, 'any other field is still a 400');
});

// ---- Codex round 1 on 1.19.0 -------------------------------------------------------------------------------------------

const R1_SWANS = 'https://a.espncdn.com/i/teamlogos/afl/500/syd.png';
const R1_SUNS = 'https://a.espncdn.com/i/teamlogos/afl/500/gcfc.png';
const r1Roster = () => keepRoster('AFL', [
    { id: '9', displayName: 'Sydney Swans', shortDisplayName: 'Swans', abbreviation: 'SYD', logo: R1_SWANS },
    { id: '19', displayName: 'Sydney Swans', shortDisplayName: 'Swans', abbreviation: 'GCFC', logo: R1_SUNS }]);

// medium: a favourite saved under ESPN's misnamed entry (id 19, before #430) got the Gold Coast badge from the follows answer.
// Fails before the fix: the follows enrichment read the unfiltered roster.
test('Codex R1 #431: a favourite saved under ESPN\'s misnamed entry gets no badge or name from it; its id stays', async () => {
    sqlite.getDb().prepare('DELETE FROM sport_follows').run();
    r1Roster();
    const put = await call('PUT', '/api/sports/follows', { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Sydney Swans'],
        teamIds: [{ name: 'Sydney Swans', espnId: '19', league: 'AFL' }] }] });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const [entry] = (await call('GET', '/api/sports/follows')).body.sports.find(s => s.sport === 'Australian football').teamIds;
    assert.equal(entry.espnId, '19', 'the saved id is kept');
    assert.ok(!('logo' in entry) && !('shortName' in entry), 'no Gold Coast badge, no name from the misnamed entry');
});

// medium: a game side found only by a game alias brought the game feed's badge though the roster has one for that id.
// Fails before the fix: roster entries the text did not match never reached the results, so the game's logo stood.
test('Codex R1 #430: a row found only by a game alias shows its roster badge, not the game feed\'s', async () => {
    r1Roster();
    dashboard.store().ingest([game('espn:australian-football/afl:431', 'AFL', NOW + 33 * H,
        { ...side('9', 'Sydney Swans', 'Swans'), aliases: ['Sydney Swans', 'Bloods'], logo: R1_SUNS }, side('4', 'Collingwood', 'Pies'))], Date.now());
    const r = await call('GET', '/api/sports/names/search?q=bloods');
    const row = r.body.results.find(x => x.league === 'AFL' && x.espnId === '9');
    assert.ok(row, JSON.stringify(r.body));
    assert.equal(row.logo, load('services/logoCache').registerLogo(R1_SWANS));
});

// medium: a follow tile with no card in range took a catalogue game's default crest before the roster's dark one.
// Fails before the fix: followLogos asked the catalogue first.
test('Codex R1 #425: a follow tile with no card prefers the roster\'s dark badge to a catalogue game\'s default crest', () => {
    const DEFAULT = 'https://a.espncdn.com/i/teamlogos/soccer/500/318.png', DARK = 'https://a.espncdn.com/i/teamlogos/soccer/500-dark/318.png';
    keepRoster('Championship', [{ id: '318', displayName: 'Swansea City', shortDisplayName: 'Swansea', abbreviation: 'SWA', logo: DARK, logoDark: true }]);
    const store = { catalog: () => [game('espn:soccer/eng.2:1', 'Championship', NOW - 3 * 24 * H,
        { ...side('318', 'Swansea City', 'Swansea'), logo: DEFAULT }, side('331', 'Leeds United', 'Leeds'))] };
    const logoFor = load('services/sportFront.mts').followLogos(store);
    assert.equal(logoFor(['Championship'], 'Swansea City'), load('services/logoCache').registerLogo(DARK));
    // a roster badge that is not a dark one still comes after the catalogue's, as before
    keepRoster('Championship', [{ id: '318', displayName: 'Swansea City', abbreviation: 'SWA', logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/x.png' }]);
    assert.equal(load('services/sportFront.mts').followLogos(store)(['Championship'], 'Swansea City'), load('services/logoCache').registerLogo(DEFAULT));
});

// ---- Codex round 2 on 1.19.0 -------------------------------------------------------------------------------------------

// medium: the start-up migration read the raw roster, so a name-only "Sydney Swans" follow gained ESPN's misnamed GCFC id
// (19) beside the real one (9), and an id inferred that way by an earlier start stayed. Fails before the fix: teamIds holds
// both ids, and the inferred 19 is never taken off.
test('Codex R2 #430: the start-up migration infers no id from the misnamed entry and takes an inferred one off; chosen ids stay', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM recording_rules').run();
    r1Roster();
    const swans = { sport: 'Australian football', leagues: ['AFL'], teams: ['Sydney Swans'] };
    const raw = value => {
        prefs.setFollows(user.id, { sports: [swans] });
        d.prepare('UPDATE sport_follows SET value = ? WHERE user_id = ?').run(JSON.stringify(value), user.id);
    };
    const ids = () => (JSON.parse(prefs.readRow(d, user.id)).sports[0].teamIds || []).map(t => t.espnId);
    raw({ sports: [swans] });
    await teamIds.migrate({ db: d, log: () => {} });
    assert.deepEqual(ids(), ['9'], 'only the real Swans id is inferred');
    // an earlier start inferred both: the misnamed one is taken off, the real one kept
    raw({ sports: [{ ...swans, teamIds: [{ name: 'Sydney Swans', espnId: '9', league: 'AFL' }, { name: 'Sydney Swans', espnId: '19', league: 'AFL' }] }] });
    const repaired = await teamIds.migrate({ db: d, log: () => {} });
    assert.equal(repaired.repaired, 1);
    assert.deepEqual(ids(), ['9']);
    // a client's own choice is never rewritten
    raw({ sports: [{ ...swans, idsChosen: true, teamIds: [{ name: 'Sydney Swans', espnId: '19', league: 'AFL' }] }] });
    await teamIds.migrate({ db: d, log: () => {} });
    assert.deepEqual(ids(), ['19'], 'a chosen id stays');
});

// medium: a follow tile with no card took its badge from any catalogue side of its name, so ESPN's misnamed side (id 19
// as "Sydney Swans", the Gold Coast crest) lent its badge. Fails before the fix: the tile shows the Gold Coast crest.
test('Codex R2 #430: a follow tile takes no badge from a catalogue side under the misnamed entry\'s id and name', () => {
    r1Roster();
    const store = { catalog: () => [game('espn:australian-football/afl:900', 'AFL', NOW - 2 * 24 * H,
        { ...side('19', 'Sydney Swans', 'Swans'), logo: R1_SUNS }, side('4', 'Collingwood', 'Pies'))] };
    const logoFor = load('services/sportFront.mts').followLogos(store);
    assert.equal(logoFor(['AFL'], 'Sydney Swans'), load('services/logoCache').registerLogo(R1_SWANS), 'the roster\'s Swans badge');
    // the same id under its own name is a real club and keeps its catalogue badge
    const suns = { catalog: () => [game('espn:australian-football/afl:901', 'AFL', NOW - 2 * 24 * H,
        { ...side('19', 'Gold Coast Suns', 'Suns'), logo: R1_SUNS }, side('4', 'Collingwood', 'Pies'))] };
    assert.equal(load('services/sportFront.mts').followLogos(suns)(['AFL'], 'Gold Coast Suns'), load('services/logoCache').registerLogo(R1_SUNS));
});

// Codex R2 fix check (medium): the misnamed-entry test knew only ESPN's display name, but the old migration matched a
// follow by the short name too ("Swans"), and game sides carry either. Fails before the fix: a legacy "Swans" follow keeps
// its inferred id 19, and a catalogue side "Swans" with id 19 lends the Gold Coast crest.
test('Codex R2 fix check #430: the misnamed entry is caught under its short name too; the id under its own name is not', async () => {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM recording_rules').run();
    r1Roster();
    const swans = { sport: 'Australian football', leagues: ['AFL'], teams: ['Swans'] };
    prefs.setFollows(user.id, { sports: [swans] });
    d.prepare('UPDATE sport_follows SET value = ? WHERE user_id = ?').run(JSON.stringify({ sports: [{ ...swans,
        teamIds: [{ name: 'Swans', espnId: '9', league: 'AFL' }, { name: 'Swans', espnId: '19', league: 'AFL' }] }] }), user.id);
    await teamIds.migrate({ db: d, log: () => {} });
    assert.deepEqual(JSON.parse(prefs.readRow(d, user.id)).sports[0].teamIds.map(t => t.espnId), ['9']);
    const store = { catalog: () => [game('espn:australian-football/afl:902', 'AFL', NOW - 2 * 24 * H,
        { ...side('19', 'Swans', 'Swans'), logo: R1_SUNS }, side('4', 'Collingwood', 'Pies'))] };
    assert.equal(load('services/sportFront.mts').followLogos(store)(['AFL'], 'Swans'), load('services/logoCache').registerLogo(R1_SWANS));
    const misnamed = load('services/sportsFixtures.mts').misnamed(JSON.parse(d.prepare('SELECT data FROM sport_fixture_teams WHERE league = ?').get('AFL').data));
    assert.equal(misnamed('19', 'Swans'), true);
    assert.equal(misnamed('19', 'Gold Coast Suns'), false);
    assert.equal(misnamed('9', 'Swans'), false);
});
