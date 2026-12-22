const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #458 (Mark, 22 Dec 2026): the official fixtures say which games are real, so a long spell without them is told through
// the notification address, once, and so is their return. Before, nothing said that recording rules had gone stale.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('fixture-watch');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
const notify = load('services/notify.mts');
const watch = load('services/fixtureWatch.mts');
load('db/recordingsDb.mts').initSchema();
const dashboard = load('services/sportsDashboard.mts');

const H = 3600e3, T0 = Date.UTC(2026, 11, 22, 0);
const hooks = [];
let hookStatus = 200, url;
const hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { hooks.push(JSON.parse(body)); res.statusCode = hookStatus; res.end('ok'); });
});
const realWarn = console.warn;
before(async () => {
    console.warn = () => {};
    hook.listen(0, '127.0.0.1'); await once(hook, 'listening');
    url = `http://127.0.0.1:${hook.address().port}/hook`;
    dashboard.store(); // the collector's tables
});
after(async () => {
    console.warn = realWarn;
    hook.closeAllConnections(); await new Promise(r => hook.close(r));
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
const rule = (sport, enabled = 1) => sqlite.getDb().prepare(`INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', ?, ?, 1)`).run(sport, enabled);
beforeEach(async () => {
    hooks.length = 0; hookStatus = 200; watch._reset(); notify._reset();
    sqlite.getDb().exec('DELETE FROM recording_rules; DELETE FROM sport_fixture_reads;');
    await db.settings.update({ notifyWebhookUrl: url });
    load('services/sportPagePrefs.mts').setFollows(1, { sports: [{ sport: 'Basketball', leagues: ['NBA'] }, { sport: 'Australian football', leagues: ['AFL'] }] });
});
/** The collector's passes from `from` to `to` hours, every half hour, with the last answers `reads(hour)` gives. */
async function pass(from, to, reads) {
    for (let h = from; h <= to; h += 0.5) await watch.note(new Map(Object.entries(reads(h))), T0 + h * H);
}
const events = () => hooks.map(h => h.event);

test('fixtures out of reach for a day: a notice, a critical one after three days, and one when they are back', async () => {
    rule('NBA');
    await pass(0, 23.5, () => ({ NBA: T0 }));
    assert.deepEqual(events(), [], 'a shorter spell says nothing');
    await pass(24, 71.5, () => ({ NBA: T0 }));
    assert.deepEqual(events(), ['fixtures-stale'], 'once, not every hour');
    assert.match(hooks[0].message, /^PigTV has .* fixtures for NBA for 24 hours\. Recording rules go by the fixtures as last stored/);
    await pass(72, 200, () => ({ NBA: T0 }));
    assert.deepEqual(events(), ['fixtures-stale', 'fixtures-stale'], 'once');
    assert.match(hooks[1].title, /^CRITICAL/);
    assert.match(hooks[1].message, /^Critical: .* for 72 hours.* needs a change to the server/);
    await pass(200.5, 210, h => ({ NBA: T0 + h * H }));
    assert.deepEqual(events().slice(2), ['fixtures-back'], 'and once when they are read again');
    await pass(210.5, 235, () => ({ NBA: T0 + 210 * H }));
    assert.deepEqual(events().slice(3), ['fixtures-stale'], 'the next outage is told from its start');
});

test('leagues that failed minutes apart share the notice', async () => {
    rule('NBA'); rule('AFL');
    await pass(0, 80, () => ({ NBA: T0, AFL: T0 + 40 * 60e3 }));
    assert.equal(hooks.length, 2, 'both the first and the critical one');
    assert.match(hooks[1].message, /for AFL and NBA for/);
    assert.match(hooks[0].message, /for AFL and NBA for/);
});

test('only a league an enabled rule records from is worth a notice', async () => {
    rule('NBA', 0);
    await pass(0, 72, () => ({ NBA: T0, AFL: T0 }));
    assert.deepEqual(events(), []);
});

test('a server that was off for days tries for an hour before it says so', async () => {
    rule('NBA');
    await pass(0, 1, h => ({ NBA: T0 + h * H }));
    watch._reset(); // started again three days on, its first read still under way
    await pass(73, 73, () => ({ NBA: null }));
    assert.deepEqual(events(), []);
    await pass(73.5, 90, h => ({ NBA: T0 + h * H }));
    assert.deepEqual(events(), []);
});

test('the notice survives a restart, and one that did not get out is tried again', async () => {
    rule('NBA');
    hookStatus = 500; // the outage may be this server's own connection
    await pass(0, 26, () => ({ NBA: T0 }));
    const tried = hooks.length;
    assert.ok(tried >= 2 && tried <= 3, `at most hourly (${tried} tries in two hours)`);
    hookStatus = 200;
    await pass(26.5, 28, () => ({ NBA: T0 }));
    assert.equal(hooks.length, tried + 1);
    watch._reset(); notify._reset();
    await pass(28.5, 36, () => ({ NBA: T0 }));
    assert.equal(hooks.length, tried + 1, 'not told again after a restart');
});

test('the collector reports when each league was last read: never while ESPN fails', async () => {
    const reads = [];
    let up = true, now = T0;
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => now, enabled: () => true, leagues: () => new Set(['NBA', 'AFLW']),
        fetchJson: async () => { if (!up) throw new Error('down'); return { events: [] }; }, recordFeed: () => {}, followed: () => new Map(),
        feedGames: async () => (up ? { ok: true, observedAt: now, games: [] } : { ok: false, error: 'down', games: [] }),
        busy: () => false, windowDemand: () => false, onReads: (m, at) => reads.push([Object.fromEntries(m), at]) });
    await c.refresh();
    assert.deepEqual(reads[0], [{ NBA: T0, AFLW: T0 }, T0]);
    up = false; now = T0 + 2 * H;
    await c.refresh();
    assert.deepEqual(reads[1], [{ NBA: null, AFLW: null }, T0 + 2 * H]);
    c.stop();
});

// Codex on 4.4.0, round 1 (medium)
test('one day, path or series list that answers never hides another that does not', async () => {
    const day = (n) => new Date(T0 + n * 24 * H).toISOString().slice(0, 10).replaceAll('-', '');
    let down = () => false, now = T0;
    const last = {}, series = { scores: [{ leagues: [{ id: '777' }], events: [{ competitions: [{ id: '9', class: { internationalClassId: '1', generalClassCard: 'Test' } }] }] }] };
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => now, enabled: () => true, leagues: () => new Set(['NBA', 'Cricket']), recordFeed: () => {}, followed: () => new Map(),
        fetchJson: async (url) => { if (down(url)) throw new Error('down'); return url.includes('scorepanel') ? series : { events: [] }; },
        busy: () => false, windowDemand: () => false, onReads: (m) => { for (const [l, at] of m) if (at !== null) last[l] = at; } });
    const run = async (hours) => { for (const end = now + hours * H; now < end; now += 10 * 60e3) await c.refresh(); };
    await run(1);
    assert.ok(last.NBA >= T0 && last.Cricket >= T0, 'all answered');
    const from = now;
    down = (url) => url.includes('/nba/') ? url.includes(`dates=${day(2)}`) : url.includes('cricket/777/');
    await run(12);
    assert.ok(last.NBA <= from, 'one NBA day has not answered since');
    assert.ok(last.Cricket <= from, 'nor a series, though the daily lists have');
    down = () => false;
    await run(3);
    assert.ok(last.NBA > from + 12 * H && last.Cricket > from + 12 * H, 'and back');
    // an independent check: a series ESPN gives no class is listed for days, and is no outage
    const plain = now;
    series.scores = [...series.scores, { leagues: [{ id: '778' }], events: [{ competitions: [{ id: '10' }] }] }];
    await run(6);
    assert.ok(last.Cricket > plain + 4 * H, 'a series without a class');
    series.scores = series.scores.slice(0, 1);
    // Codex, round 2: every series known here answers, but which series there are is not known
    const whole = series.scores, many = Array.from({ length: 41 }, (_, i) => ({ leagues: [{ id: String(1000 + i) }], events: whole[0].events }));
    for (const [what, scores] of [['a list that cannot be read', [...whole, { leagues: null }]], ['more series than are read', many]]) {
        const good = now;
        series.scores = scores;
        await run(6);
        assert.ok(last.Cricket <= good + H, what);
        series.scores = whole;
        sqlite.getDb().prepare('DELETE FROM sports_dashboard_catalog').run();
        await run(6);
        assert.ok(last.Cricket > good + 7 * H, `${what}: and back`);
    }
    c.stop();
});

test('a league never answered: not counted as read, and the notice says its games are not recorded', async () => {
    rule('NBA');
    const read = (at = T0 + 2 * H) => load('services/sportsFixtures.mts').covered()('NBA', at);
    await pass(0, 23, () => ({ NBA: null }));
    dashboard.store().putCoverage('NBA', { from: T0 - 91 * 24 * H, to: T0 - 87 * 24 * H, at: T0 - 90 * 24 * H, listed: [], teams: [] }); // left from last season
    assert.equal(read(), false);
    await pass(23.5, 26, () => ({ NBA: null }));
    assert.match(hooks[0]?.message || '', /never been read, so recording rules record none of their games/);
    await pass(26.5, 26.5, () => ({ NBA: T0 + 26.5 * H }));
    dashboard.store().putCoverage('NBA', { from: T0, to: T0 + 72 * H, at: T0, listed: [], teams: [] });
    assert.deepEqual([read(), read(T0 + 80 * H)], [true, false], 'for the days it answered, no others');
});

test('the second lists\' own record cannot be read: the outage is told all the same (#532, independent review)', async () => {
    rule('NBA');
    await pass(0, 12, () => ({ NBA: T0 }));
    load('services/fixtureBackup.mts').covered(['NBA'], T0);
    sqlite.getDb().exec('DROP TABLE sport_backup_reads');
    await pass(12.5, 24, () => ({ NBA: T0 }));
    assert.deepEqual(events(), ['fixtures-stale']);
});
