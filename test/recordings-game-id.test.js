const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Copy the server so its relative data paths never touch real data (same approach as
// native-playback.test.js; a junction so it works on Windows without admin rights).
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-waiting-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const engine = load('services/recordingEngine.mts');
const { scheduled, initSchema } = load('db/recordingsDb.mts');
initSchema(); // the engine does this in init(), which a test has no reason to run
const coordinator = load('services/streamCoordinator');

after(() => {
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

const { recordings, __resetInitForTests } = load('db/recordingsDb.mts');

const inOneHour = Date.now() + 3600 * 1000;
let n = 0;
async function schedule(overrides = {}) {
    return engine.scheduleFromProgram({
        sourceId: 1, channelItemId: `pos_${++n}`, channelName: 'ABC', title: `Show ${n}`,
        programStart: inOneHour + n * 1000, programEnd: inOneHour + 1800 * 1000 + n * 1000, ...overrides
    });
}

test('#345: a recording and its schedule name the sport game they record (gameId), null when none', async () => {
    const GAME = 'nrl-401';
    const withGame = await schedule({ gameId: GAME });
    const without = await schedule();
    const mk = (s) => recordings.create({ scheduled_id: s.id, title: s.title, channel_name: 'ABC', channel_logo: null, source_id: 1, channel_item_id: 'x', file_path: '/x.ts', started_at: Date.now() });
    const r1 = mk(withGame), r2 = mk(without);
    const list = engine.listRecordings();
    assert.equal(list.find(r => r.id === r1.id).gameId, GAME);
    assert.equal(list.find(r => r.id === r2.id).gameId, null);
    const sched = engine.listScheduled();
    assert.equal(sched.find(r => r.id === withGame.id).gameId, GAME);
    assert.equal(sched.find(r => r.id === without.id).gameId, null);
    assert.ok(!('sport_game_id' in sched[0]), 'the internal column stays internal');
});

test('#345: the recording keeps its game when its schedule is dismissed; a continuation part has it too', async () => {
    const s = await schedule({ gameId: 'nrl-777' });
    const r = recordings.create({ scheduled_id: s.id, title: 'x', channel_name: 'ABC', channel_logo: null, source_id: 1, channel_item_id: 'x', file_path: '/x.ts', started_at: 1, part: 1 });
    const r2 = recordings.create({ scheduled_id: s.id, title: 'x', channel_name: 'ABC', channel_logo: null, source_id: 1, channel_item_id: 'x', file_path: '/x2.ts', started_at: 2, part: 2 });
    recordings.finish(r.id, { status: 'completed', ended_at: 3, file_size_bytes: 1, duration_sec: 2, error: null });
    scheduled.setStatus(s.id, 'failed');
    scheduled.delete(s.id); // a failed schedule dismissed from "Recent problems": the recording survives
    const list = engine.listRecordings();
    assert.equal(list.find(x => x.id === r.id).gameId, 'nrl-777');
    assert.equal(list.find(x => x.id === r2.id).gameId, 'nrl-777', 'every part');
});

test('#345: opening an existing database backfills its recordings\' game from their schedules, once, leaving the rest null', async () => {
    const { getDb } = load('db/sqlite');
    const db = getDb();
    const sch = await schedule();
    db.prepare("UPDATE scheduled_recordings SET sport_game_id = 'espn:soccer/eng.1:55' WHERE id = ?").run(sch.id);
    db.prepare("INSERT INTO recordings (id, scheduled_id, title, file_path, status) VALUES (9101, ?, 't', '/a', 'completed')").run(sch.id);
    db.prepare("INSERT INTO recordings (id, scheduled_id, title, file_path, status) VALUES (9102, NULL, 't', '/b', 'completed')").run();
    const val = (id) => db.prepare('SELECT sport_game_id g FROM recordings WHERE id = ?').get(id).g;
    assert.equal(val(9101), null, 'made before the column was filled');
    __resetInitForTests(); initSchema();
    assert.equal(val(9101), 'espn:soccer/eng.1:55');
    assert.equal(val(9102), null);
    db.prepare("UPDATE recordings SET sport_game_id = 'own' WHERE id = 9101").run();
    __resetInitForTests(); initSchema();
    assert.equal(val(9101), 'own', 'idempotent: a value already there is kept');
});

test('#345: a game linked to the schedule after its recording started survives the schedule being dismissed', async () => {
    const { getDb } = load('db/sqlite');
    const s = await schedule();
    const r = recordings.create({ scheduled_id: s.id, title: 'x', channel_name: 'ABC', channel_logo: null, source_id: 1, channel_item_id: 'x', file_path: '/late.ts', started_at: 1 });
    getDb().prepare("UPDATE scheduled_recordings SET sport_game_id = 'espn:soccer/eng.1:99' WHERE id = ?").run(s.id); // linked late: only on the schedule
    scheduled.setStatus(s.id, 'failed');
    scheduled.delete(s.id);
    assert.equal(engine.listRecordings().find(x => x.id === r.id).gameId, 'espn:soccer/eng.1:99');
});

test('#347: a schedule from an F1 session or a cricket match keeps its `card` (C-P, C-S) as gameId, and its recording lists it', async () => {
    for (const GAME of ['espn:racing/f1:401839128', 'espn:cricket/24203:1525661', 'espn:australian-football/afl:1133711']) {
        const s = await schedule({ gameId: GAME });
        const r = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: 'ABC', channel_logo: null, source_id: 1, channel_item_id: 'x', file_path: `/${s.id}.ts`, started_at: Date.now() });
        assert.equal(engine.listScheduled().find(x => x.id === s.id).gameId, GAME);
        assert.equal(engine.listRecordings().find(x => x.id === r.id).gameId, GAME);
    }
});

test("1.3.1: a game recording and its schedule name the game\x27s two sides with badges (teams), kept once the catalogue prunes the game", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    // TestFlight 1.1.0: recording 214 "Arsenal v Real Madrid" drew no Real Madrid badge (the client found only loaded games)
    load("services/sportsDashboardStore.mts").initSchema(db);
    const GAME = "espn:soccer/uefa.champions:401915367";
    const side = (id, name) => ({ id, name, aliases: [name], logo: `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png` });
    db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)")
        .run(GAME, "Champions League", inOneHour, JSON.stringify({ id: GAME, league: "Champions League", start: inOneHour,
            competitors: [side("359", "Arsenal"), { ...side("86", "Real Madrid"), logo: null }] }), Date.now());
    const s = await schedule({ gameId: GAME, title: "Arsenal v Real Madrid" });
    const plain = await schedule();
    const r = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: "ABC", channel_logo: null, source_id: 1, channel_item_id: "x", file_path: "/cl.ts", started_at: Date.now() });
    const teamsOf = list => list.find(x => x.id === r.id).teams;
    const teams = teamsOf(engine.listRecordings());
    assert.equal(teams.length, 2);
    assert.deepEqual(teams.map(t => t.name), ["Arsenal", "Real Madrid"]);
    assert.match(teams[0].logo, /^\/api\/logo\/[\w-]+$/, "through the logo cache, never the feed\x27s address");
    assert.equal(teams[1].logo, null);
    assert.deepEqual(engine.listScheduled().find(x => x.id === s.id).teams, teams);
    assert.equal(engine.listScheduled().find(x => x.id === plain.id).teams, null, "no game: null");
    assert.ok(engine.listRecordings().every(x => "teams" in x), "every row says");
    db.prepare("DELETE FROM sports_dashboard_catalog WHERE id = ?").run(GAME); // pruned 8 days on
    assert.deepEqual(teamsOf(engine.listRecordings()), teams, "kept after the catalogue lets the game go");
});

test("1.3.1 Codex round 1: a badge that arrives later is taken, kept through a later omission; fixture-only games; a failed save still answers", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    load("services/sportsDashboardStore.mts").initSchema(db);
    const GAME = "espn:soccer/eng.1:777", url = id => `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`;
    const put = (logo86) => db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)")
        .run(GAME, "EPL", inOneHour, JSON.stringify({ id: GAME, league: "EPL", start: inOneHour,
            competitors: [{ id: "359", name: "Arsenal", logo: url("359") }, { id: "86", name: "Chelsea", logo: logo86 }] }), Date.now());
    const s = await schedule({ gameId: GAME });
    const logos = () => engine.listScheduled().find(x => x.id === s.id).teams.map(t => t.logo);
    put(null);
    assert.equal(logos()[1], null);
    put(url("86"));
    assert.match(logos()[1], /^\/api\/logo\//, "the badge the catalogue gained later");
    const badge = logos()[1];
    put(null);
    assert.equal(logos()[1], badge, "kept when the catalogue drops it again");
    db.prepare("DELETE FROM sports_dashboard_catalog WHERE id = ?").run(GAME);
    assert.equal(logos()[1], badge, "and once the catalogue prunes the game");

    // With the collector off: a fixture card (#282) of the schedule read, the same id the client recorded
    const FIX = "espn:soccer/eng.1:9001";
    db.prepare("INSERT OR REPLACE INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)").run("EPL", "9001", inOneHour,
        JSON.stringify({ id: "9001", source: "soccer/eng.1", start: inOneHour, teams: [{ id: "1", displayName: "Everton", logo: url("1") },
            { id: "2", displayName: "Fulham", logo: null }] }), Date.now());
    const f = await schedule({ gameId: FIX });
    assert.deepEqual(engine.listScheduled().find(x => x.id === f.id).teams?.map(t => t.name), ["Everton", "Fulham"]);

    // A save that fails (the table gone) still answers with what the catalogue holds
    put(url("86"));
    db.exec("DROP TABLE sport_game_teams");
    try {
        assert.deepEqual(engine.listScheduled().find(x => x.id === s.id).teams.map(t => t.name), ["Arsenal", "Chelsea"]);
    } finally {
        db.exec("CREATE TABLE IF NOT EXISTS sport_game_teams (game_id TEXT PRIMARY KEY, teams TEXT NOT NULL, saved_at INTEGER NOT NULL)");
    }
});

test("1.3.1 Codex fix check: fixtures before a frozen catalogue; badges follow the team through a reorder or rename; one logo write", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    load("services/sportsDashboardStore.mts").initSchema(db);
    const url = id => `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`;
    const put = (game, competitors) => db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)")
        .run(game, "EPL", inOneHour, JSON.stringify({ id: game, league: "EPL", start: inOneHour, competitors }), Date.now());
    const teamsOf = s => engine.listScheduled().find(x => x.id === s.id).teams;

    const MOVED = "espn:soccer/eng.1:9101";
    const moved = await schedule({ gameId: MOVED });
    put(MOVED, [{ id: "9359", name: "Arsenal", logo: url("9359") }, { id: "9363", name: "Chelsea", logo: url("9363") }]);
    const [ars, che] = teamsOf(moved).map(t => t.logo);
    put(MOVED, [{ id: "9363", name: "Chelsea FC", logo: null }, { id: "9359", name: "Arsenal", logo: null }]);
    assert.deepEqual(teamsOf(moved), [{ name: "Chelsea FC", logo: che }, { name: "Arsenal", logo: ars }], "by team, and no id listed");

    const BOTH = "espn:soccer/eng.1:9102";
    put(BOTH, [{ id: "11", name: "Everton", logo: null }, { id: "12", name: "Fulham", logo: null }]);
    db.prepare("INSERT OR REPLACE INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)").run("EPL", "9102", inOneHour,
        JSON.stringify({ id: "9102", source: "soccer/eng.1", start: inOneHour, teams: [{ id: "11", displayName: "Everton", logo: url("11") },
            { id: "12", displayName: "Fulham", logo: url("12") }] }), Date.now());
    const both = await schedule({ gameId: BOTH });
    const was = process.env.PIGTV_SPORTS_DASHBOARD;
    process.env.PIGTV_SPORTS_DASHBOARD = "0";
    try {
        assert.ok(teamsOf(both).every(t => /^\/api\/logo\//.test(t.logo)), "scores off: the fixture's badges, not the frozen catalogue's none");
    } finally {
        if (was === undefined) delete process.env.PIGTV_SPORTS_DASHBOARD; else process.env.PIGTV_SPORTS_DASHBOARD = was;
    }

    // The other way: the fixture has no badge but the catalogue does: taken, and kept once the catalogue prunes the game
    const FILL = "espn:soccer/eng.1:9103";
    put(FILL, [{ id: "22", name: "Leeds", logo: url("22") }, { id: "21", name: "Burnley", logo: url("21") }]);
    db.prepare("INSERT OR REPLACE INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)").run("EPL", "9103", inOneHour,
        JSON.stringify({ id: "9103", source: "soccer/eng.1", start: inOneHour, teams: [{ id: "21", displayName: "Burnley FC", logo: null },
            { id: "22", displayName: "Leeds", logo: null }] }), Date.now());
    const fill = await schedule({ gameId: FILL });
    process.env.PIGTV_SPORTS_DASHBOARD = "0";
    try {
        const filled = teamsOf(fill);
        assert.deepEqual(filled.map(t => t.name), ["Burnley FC", "Leeds"], "the fixture's names and order");
        assert.ok(filled.every(t => /^\/api\/logo\//.test(t.logo)), "the catalogue's badges, by team");
        db.prepare("DELETE FROM sports_dashboard_catalog WHERE id = ?").run(FILL);
        assert.deepEqual(teamsOf(fill), filled);
    } finally {
        if (was === undefined) delete process.env.PIGTV_SPORTS_DASHBOARD; else process.env.PIGTV_SPORTS_DASHBOARD = was;
    }

    // A cold list: the copies in one transaction, every new badge in one more
    for (let i = 0; i < 4; i++) {
        put(`espn:soccer/eng.1:92${i}`, [{ id: `5${i}`, name: `Home ${i}`, logo: url(`cold-h${i}`) }, { id: `6${i}`, name: `Away ${i}`, logo: url(`cold-a${i}`) }]);
        await schedule({ gameId: `espn:soccer/eng.1:92${i}` });
    }
    // logoCache is TypeScript: its exports can't be replaced, so the forwarder its late callers require gets a copy
    load('services/logoCache');
    const forwarder = require.cache[require.resolve(path.join(sandbox, 'server/services/logoCache'))];
    const cache = forwarder.exports, single = [];
    forwarder.exports = { ...cache, registerLogo: u => { if (/cold-/.test(u)) single.push(u); return cache.registerLogo(u); } };
    try {
        const cold = engine.listScheduled().filter(r => /:92\d$/.test(r.gameId));
        assert.equal(cold.length, 4);
        assert.ok(cold.every(r => r.teams.every(t => /^\/api\/logo\//.test(t.logo))));
        assert.deepEqual(single, [], "no badge is written on its own");
    } finally { forwarder.exports = cache; }
});

// #448 (3.15.0): a Catch up card drew the league tint, no line art and the match-up top left once its game left the
// front page: the rows carried each side's name and badge only. They now carry the league, its sport and each side's
// colours, kept with the sides after the catalogue prunes the game.
test("#448: a game recording names its league, sport and each side's colours, kept once the catalogue prunes the game", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    load("services/sportsDashboardStore.mts").initSchema(db);
    __resetInitForTests(); initSchema(); // a test above recreates sport_game_teams as 1.3.1 made it: the open adds the column
    const GAME = "espn:football/nfl:401873135";
    db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)")
        .run(GAME, "NFL", inOneHour, JSON.stringify({ id: GAME, league: "NFL", start: inOneHour, competitors: [
            { id: "22", name: "Arizona Cardinals", aliases: ["ARI"], logo: null, color: "a40227", alternateColor: "ffffff" },
            { id: "20", name: "New York Jets", aliases: ["NYJ"], logo: null, color: "#115740", alternateColor: "nope" }] }), Date.now());
    const s = await schedule({ gameId: GAME, title: "Arizona Cardinals v New York Jets" });
    const plain = await schedule();
    const row = () => engine.listScheduled().find(x => x.id === s.id);
    assert.equal(row().league, "NFL");
    assert.equal(row().sport, "American football");
    assert.deepEqual(row().teams, [{ name: "Arizona Cardinals", logo: null, color: "a40227", alternateColor: "ffffff" },
        { name: "New York Jets", logo: null }], "only six-hex colours, as C-R gives them");
    const none = engine.listScheduled().find(x => x.id === plain.id);
    assert.equal(none.league, null, "no game: null");
    assert.equal(none.sport, null);
    db.prepare("DELETE FROM sports_dashboard_catalog WHERE id = ?").run(GAME); // pruned 8 days on
    assert.equal(row().league, "NFL", "kept after the catalogue lets the game go");
    assert.equal(row().sport, "American football");
    assert.equal(row().teams[0].color, "a40227");
});

test("#448: a race with no two sides names its league while the catalogue holds it", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    load("services/sportsDashboardStore.mts").initSchema(db);
    const GAME = "espn:racing/f1:401839999";
    db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)")
        .run(GAME, "F1", inOneHour, JSON.stringify({ id: GAME, league: "F1", start: inOneHour, competitors: [] }), Date.now());
    const s = await schedule({ gameId: GAME, title: "Australian Grand Prix" });
    const row = engine.listScheduled().find(x => x.id === s.id);
    assert.equal(row.teams, null);
    assert.equal(row.league, "F1");
    assert.equal(row.sport, "Motorsport");
});

// Codex 3.15.0 round 1 (medium): 3.14.0 rewrites sport_game_teams without colours or a league whenever it lists a game
// the catalogue still holds; a rollback then re-upgrade lost them. They are kept in their own table, which it never writes.
test("#448 (Codex): a rollback that rewrites the sides' saved copy loses neither the league nor the colours", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    load("services/sportsDashboardStore.mts").initSchema(db);
    __resetInitForTests(); initSchema();
    const GAME = "espn:football/nfl:401873777";
    db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)")
        .run(GAME, "NFL", inOneHour, JSON.stringify({ id: GAME, league: "NFL", start: inOneHour, competitors: [
            { id: "22", name: "Arizona Cardinals", logo: null, color: "a40227" }, { id: "20", name: "New York Jets", logo: null }] }), Date.now());
    const s = await schedule({ gameId: GAME });
    const row = () => engine.listScheduled().find(x => x.id === s.id);
    assert.equal(row().teams[0].color, "a40227");
    // what 3.14.0's list writes for the game (its own shape: no colours, no league)
    db.prepare("INSERT OR REPLACE INTO sport_game_teams (game_id, teams, saved_at) VALUES (?, ?, ?)").run(GAME,
        JSON.stringify([{ id: "22", name: "Arizona Cardinals", logo: null }, { id: "20", name: "New York Jets", logo: null }]), Date.now());
    db.prepare("DELETE FROM sports_dashboard_catalog WHERE id = ?").run(GAME); // pruned
    assert.equal(row().league, "NFL");
    assert.equal(row().teams[0].color, "a40227");
    const saved = JSON.parse(db.prepare("SELECT teams FROM sport_game_teams WHERE game_id = ?").get(GAME).teams);
    assert.ok(saved.every(t => !("color" in t)), "the sides' copy stays as older builds save it");
});

// Codex 3.15.0 round 1 (medium): with both badges from the preferred source the other was never read, so its colours
// were never taken.
test("#448 (Codex): colours the preferred source lacks are taken from the other, though both badges are known", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    load("services/sportsDashboardStore.mts").initSchema(db);
    __resetInitForTests(); initSchema();
    const url = id => `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`;
    const GAME = "espn:soccer/eng.1:9448";
    // the catalogue (preferred with scores on) has both badges but no colours; the fixture schedule has the colours
    db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)").run(GAME, "EPL", inOneHour,
        JSON.stringify({ id: GAME, league: "EPL", start: inOneHour, competitors: [{ id: "31", name: "Spurs", logo: url("31") },
            { id: "32", name: "Villa", logo: url("32") }] }), Date.now());
    db.prepare("INSERT OR REPLACE INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)").run("EPL", "9448", inOneHour,
        JSON.stringify({ id: "9448", source: "soccer/eng.1", start: inOneHour, teams: [{ id: "31", displayName: "Spurs", logo: null, color: "132257" },
            { id: "32", displayName: "Villa", logo: null, color: "670e36", alternateColor: "95bfe5" }] }), Date.now());
    const s = await schedule({ gameId: GAME });
    const teams = engine.listScheduled().find(x => x.id === s.id).teams;
    assert.ok(teams.every(t => /^\/api\/logo\//.test(t.logo)), "the catalogue's badges");
    assert.deepEqual(teams.map(t => [t.color, t.alternateColor ?? null]), [["132257", null], ["670e36", "95bfe5"]], "the fixture's colours");
});

// Codex 3.15.0 fix check (medium): a kept colour stopped the other source being read, so a corrected colour never arrived.
test("#448 (Codex fix check): a colour corrected in the other source replaces the kept one, and is kept in turn", async () => {
    const { getDb } = load("db/sqlite");
    const db = getDb();
    load("services/sportsDashboardStore.mts").initSchema(db);
    __resetInitForTests(); initSchema();
    const url = id => `https://a.espncdn.com/i/teamlogos/soccer/500/${id}.png`;
    const GAME = "espn:soccer/eng.1:9449";
    db.prepare("INSERT OR REPLACE INTO sports_dashboard_catalog (id, league, start, data, observed_at) VALUES (?, ?, ?, ?, ?)").run(GAME, "EPL", inOneHour,
        JSON.stringify({ id: GAME, league: "EPL", start: inOneHour, competitors: [{ id: "41", name: "Wolves", logo: url("41") },
            { id: "42", name: "Brentford", logo: url("42") }] }), Date.now());
    const fixture = (colour) => db.prepare("INSERT OR REPLACE INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)")
        .run("EPL", "9449", inOneHour, JSON.stringify({ id: "9449", source: "soccer/eng.1", start: inOneHour,
            teams: [{ id: "41", displayName: "Wolves", logo: null, color: colour, alternateColor: "000000" },
                { id: "42", displayName: "Brentford", logo: null, color: "e30613", alternateColor: "ffffff" }] }), Date.now());
    fixture("333333");
    const s = await schedule({ gameId: GAME });
    const first = () => engine.listScheduled().find(x => x.id === s.id).teams[0].color;
    assert.equal(first(), "333333");
    fixture("444444");
    assert.equal(first(), "444444", "the correction, not the kept colour");
    db.prepare("DELETE FROM sport_fixtures WHERE fixture_id = ?").run("9449");
    db.prepare("DELETE FROM sports_dashboard_catalog WHERE id = ?").run(GAME);
    assert.equal(first(), "444444", "and kept once both sources let the game go");
});
