const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');

// D-87: PIGTV_SPORTS_DASHBOARD, which used to turn the score collector alone off (and run a second reader of ESPN's
// scoreboards into sport_fixtures instead), has no effect. PIGTV_SPORT_FIXTURES=0 is the one switch: the collector never
// starts, and neither it nor the 30-minute pass asks ESPN anything or stores anything.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-sport-scores-off-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
const load = p => require(path.join(sandbox, 'server', p));
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
const H = 3600000;
const fixtures = load('services/sportsFixtures.mts'), dashboard = load('services/sportsDashboard.mts');
const sqlite = load('db/sqlite');

after(() => {
    dashboard.stop();
    fixtures.stopBackgroundRefresh();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    fs.rmSync(sandbox, { recursive: true, force: true });
    delete process.env.PIGTV_SPORTS_DASHBOARD;
    delete process.env.PIGTV_SPORT_FIXTURES;
});

const team = (id, name, abbr) => ({ id, displayName: name, shortDisplayName: name.split(' ').pop(), name: name.split(' ').pop(),
    location: name.split(' ').slice(0, -1).join(' '), abbreviation: abbr, logo: `https://a.espncdn.com/i/teamlogos/nfl/500/${abbr}.png` });
/** An ESPN NFL scoreboard with a game in play. */
function liveBoard(now) {
    return { events: [{ id: '401', name: 'Detroit Lions at Green Bay Packers', date: new Date(now - H).toISOString(), competitions: [{
        id: '401', date: new Date(now - H).toISOString(),
        status: { clock: 412, displayClock: '6:52', period: 2, type: { state: 'in', name: 'STATUS_IN_PROGRESS', detail: '6:52 - 2nd Quarter' } },
        situation: { down: 2, distance: 7, yardLine: 35, possession: '9' },
        competitors: [{ homeAway: 'home', score: '14', team: team('9', 'Green Bay Packers', 'GB') },
            { homeAway: 'away', score: '10', team: team('8', 'Detroit Lions', 'DET') }] }] }] };
}

/** Start the server's two sport loops with `env` and run a pass of each; -> the ESPN paths asked, by who asked. */
async function run(env) {
    const now = Date.now();
    load('services/sportPagePrefs.mts').setFollows(1, { sports: [{ sport: 'American football', teams: ['Green Bay Packers'] }] });
    load('services/espnRequestPolicy.mts').reset();
    Object.assign(process.env, env);
    const asked = { collector: [], pass: [] }, realFetch = globalThis.fetch;
    let by = asked.collector;
    globalThis.fetch = async (url) => {
        const u = new URL(String(url));
        by.push(u.pathname + u.search);
        if (u.pathname.endsWith('/football/nfl/scoreboard')) return new Response(JSON.stringify(liveBoard(now)), { status: 200 });
        return new Response(JSON.stringify({ sports: [], events: [] }), { status: 200 });
    };
    try {
        dashboard.start({ onCoverage: () => {} }); // as the server's start-up does (without the pass a first window runs)
        // its first tick is over when a score is stored; one that never starts asks nothing in that time
        for (let i = 0; i < 40 && !count('sports_dashboard_catalog'); i++) await new Promise(r => setTimeout(r, 50));
        const why = dashboard.cadence().why;
        dashboard.stop();
        by = asked.pass;
        await fixtures.refreshAll(now);
        return { asked, why, on: dashboard.collectorEnabled() };
    } finally {
        dashboard.stop();
        globalThis.fetch = realFetch;
        for (const k of Object.keys(env)) delete process.env[k];
    }
}
function count(table) {
    try { return sqlite.getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; } catch { return 0; } // no table: never written
}

test('PIGTV_SPORT_FIXTURES=0: the collector never starts, nothing is asked, nothing is stored', async () => {
    const got = await run({ PIGTV_SPORT_FIXTURES: '0' });
    assert.deepEqual([got.on, got.why], [false, 'off']);
    assert.deepEqual(got.asked, { collector: [], pass: [] });
    for (const table of ['sports_dashboard_catalog', 'sports_score_history', 'sports_dashboard_coverage', 'sport_fixtures', 'sport_fixture_teams'])
        assert.equal(count(table), 0, `${table} is not written`);
    // PIGTV_SPORTS_DASHBOARD=1 does not turn it on either
    const both = await run({ PIGTV_SPORT_FIXTURES: '0', PIGTV_SPORTS_DASHBOARD: '1' });
    assert.deepEqual([both.on, both.why, both.asked], [false, 'off', { collector: [], pass: [] }]);
});

test('PIGTV_SPORTS_DASHBOARD=0 has no effect: scores are collected, and the 30-minute pass asks for no scoreboard', async () => {
    const got = await run({ PIGTV_SPORTS_DASHBOARD: '0' });
    assert.equal(got.on, true);
    assert.notEqual(got.why, 'off', 'the collector runs');
    assert.ok(got.asked.collector.some(p => p.startsWith('/apis/site/v2/sports/football/nfl/scoreboard?dates=')), 'it asks ESPN for the scores');
    assert.deepEqual(dashboard.store().latest('espn:football/nfl:401')?.data.scores, ['14', '10'], 'and stores them');
    assert.deepEqual(got.asked.pass.filter(p => p.includes('/scoreboard')), [], 'the pass keeps rosters only');
    assert.equal(count('sport_fixtures'), 0, 'nothing writes the old store');
});
