const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// #272 (batch D): a sport page's games take their state from the score collector's store for the asking account
// (services/sportPageState.mts), laid over the page's own cached ESPN answer per request. The cache stays one per league
// and account-independent; where the collector has nothing usable the page answers exactly as before.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-page-state-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
delete process.env.PIGTV_SPORTS_DASHBOARD;
delete process.env.PIGTV_SPORT_FIXTURES;

const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite');
const dashboard = load('services/sportsDashboard.mts');
const espn = load('services/sportsScoresEspn.mts');
const pageState = load('services/sportPageState.mts');
const lp = load('services/sportPageLeague.mts');
const { scriptedGame, scoreboard } = require('../scripts/fake-scores');

after(() => {
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

const MIN = 60000;
const K = Date.parse('2026-11-04T09:00:00Z');
const game = scriptedGame({ at: K, guideMin: 10, finalMin: 25 });
let fetches;
/** The page's own ESPN answer is the game as it was at `pageAt` (an older read than the collector's). */
function pageSees(pageAt) {
    fetches = 0;
    lp.fetcher.get = async url => { if (url.endsWith('/scoreboard')) fetches++; /* one per build: its default scoreboard */ return url.includes('soccer/eng.1/scoreboard') ? { ok: true, json: scoreboard(game, pageAt) } : { ok: false, error: 'HTTP 404' }; };
}
/** The collector's store holds the game as observed at each of `times`. */
function collected(...times) {
    const store = dashboard.store();
    for (const t of times) store.ingest(espn.normalize(scoreboard(game, t), 'EPL', 'soccer/eng.1'), t);
}
const the = page => page.rounds.flatMap(r => r.games).find(g => g.id === '9917001');
const brief = g => `${g.status} ${g.detail} ${g.home.score}-${g.away.score}`;

beforeEach(() => {
    lp.reset();
    const db = sqlite.getDb();
    dashboard.store();
    for (const t of ['sports_dashboard_catalog', 'sports_score_history', 'sports_score_confirmed', 'sports_user_preferences', 'sports_dashboard_coverage']) {
        try { db.prepare(`DELETE FROM ${t}`).run(); } catch { /* not in this build */ }
    }
    dashboard.store().updatePreferences(2, { revision: 0, scoreDelaySeconds: 0 }); // account 1 keeps the default 90 s
    delete process.env.PIGTV_SPORTS_DASHBOARD;
});

test('two accounts with different delays on the same cached page: each sees its own delayed state; the cache is built once and stays neutral', async () => {
    pageSees(K - 30 * MIN);
    for (let t = K - 2 * MIN; t <= K + 4 * MIN; t += 30000) collected(t); // the collector's 30 s pace
    const now = K + 4 * MIN;
    const delayed = await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(1, now) });
    const instant = await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(2, now) });
    const neutral = await lp.page('EPL', now, { zone: 'UTC' });
    assert.equal(fetches, 1, 'one build of the league\'s cached answer for both accounts');
    assert.equal(brief(the(delayed)), "live 1st Half 3' 0-0", 'account 1: the snapshot at or before now - 90 s');
    assert.equal(brief(the(instant)), "live 1st Half 5' 1-0", 'account 2: the newest');
    assert.equal(brief(the(neutral)), 'scheduled null null-null', 'the cached answer itself is the page\'s own read, untouched by either account');
    const again = await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(1, now) });
    assert.equal(brief(the(again)), "live 1st Half 3' 0-0", 'account 1 again, after account 2: nothing of 2\'s view was kept');
});

test('the final: done with the collector\'s result once the account\'s delay has passed it', async () => {
    pageSees(K + 20 * MIN);
    collected(K + 20 * MIN, K + 24 * MIN, K + 25 * MIN + 30000, K + 27 * MIN);
    const now = K + 27 * MIN + 30000;
    assert.equal(brief(the(await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(1, now) }))), 'done FT 1-1');
    assert.equal(brief(the(await lp.page('EPL', now, { zone: 'UTC' }))), "live 1st Half 21' 1-1", 'the page\'s own (older) read');
});

test('where the collector has nothing usable the page answers exactly as before', async () => {
    const now = K + 5 * MIN;
    pageSees(K + 3 * MIN);
    const own = brief(the(await lp.page('EPL', now, { zone: 'UTC' })));
    assert.equal(own, "live 1st Half 4' 1-0");
    // the collector off (PIGTV_SPORTS_DASHBOARD=0): no state at all
    collected(K + 4 * MIN + 30000);
    process.env.PIGTV_SPORTS_DASHBOARD = '0';
    // 0999 (Codex round 2, M3): no state, but the account's saved delay still (the Events page uses it)
    assert.deepEqual(pageState.deps(2, now), { delay: pageState.delayOf(2) });
    assert.equal(brief(the(await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(2, now) }))), own, 'collector off');
    delete process.env.PIGTV_SPORTS_DASHBOARD;
    // a game (or league) the collector does not hold
    dashboard.store().forget(['espn:soccer/eng.1:9917001']);
    assert.equal(brief(the(await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(2, now) }))), own, 'not held');
    // the first minutes after start: held, but nothing yet at or before now - 90 s
    collected(K + 4 * MIN + 30000);
    assert.equal(brief(the(await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(1, now) }))), own, 'nothing old enough for the delay');
    // a 429 cooldown: the collector's last answer ages past the delay plus two minutes
    const later = K + 9 * MIN;
    assert.equal(brief(the(await lp.page('EPL', later, { zone: 'UTC', ...pageState.deps(2, later) }))), own, 'stale: the page\'s own');
    // a snapshot stored before the page facts were kept (an upgrade): the page's own
    const store = dashboard.store();
    const [card] = espn.normalize(scoreboard(game, K + 8 * MIN), 'EPL', 'soccer/eng.1');
    delete card.snapshot.espn;
    store.ingest([card], K + 8 * MIN + 30000);
    assert.equal(brief(the(await lp.page('EPL', later, { zone: 'UTC', ...pageState.deps(2, later) }))), own, 'no page facts');
});

test('a covered league keeps its cached answer 10 minutes while a game is on, not 2: the state comes from the collector', async () => {
    const db = sqlite.getDb();
    pageSees(K + 3 * MIN);
    const now = K + 5 * MIN;
    await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(2, now) });
    await lp.page('EPL', now + 3 * MIN, { zone: 'UTC', ...pageState.deps(2, now + 3 * MIN) });
    await new Promise(r => setImmediate(r));
    assert.equal(fetches, 2, 'not covered: refreshed after 2 minutes, as before');
    lp.reset(); pageSees(K + 3 * MIN);
    dashboard.store().putCoverage('EPL', { from: K - 36 * 60 * MIN, to: K + 72 * 60 * MIN, at: now - MIN, listed: ['espn:soccer/eng.1:9917001'] });
    await lp.page('EPL', now, { zone: 'UTC', ...pageState.deps(2, now) });
    await lp.page('EPL', now + 3 * MIN, { zone: 'UTC', ...pageState.deps(2, now + 3 * MIN) });
    await lp.page('EPL', now + 9 * MIN, { zone: 'UTC', ...pageState.deps(2, now + 9 * MIN) });
    await new Promise(r => setImmediate(r));
    assert.equal(fetches, 1, 'covered: one read in 9 minutes');
    await lp.page('EPL', now + 11 * MIN, { zone: 'UTC', ...pageState.deps(2, now + 11 * MIN) });
    await new Promise(r => setImmediate(r));
    assert.equal(fetches, 2, 'and again after 10');
    db.prepare('DELETE FROM sports_dashboard_coverage').run();
});

test('the NFL page: two accounts on one cached page, the collector\'s state and situation, its own read where the collector has nothing', async () => {
    const nfl = load('services/sportPageNFL.mts');
    nfl.reset();
    const T = K + 2 * 24 * 60 * MIN;
    const g2 = scriptedGame({ at: T, guideMin: 10, finalMin: 25 });
    const withSituation = (json, possession) => ({ ...json, events: json.events.map(e => ({ ...e, competitions: e.competitions.map(c => ({ ...c,
        competitors: c.competitors.map(x => ({ score: '0', ...x })),
        ...(c.status.type.state === 'in' ? { situation: { downDistanceText: '3rd & 4 at KC 35', possession, isRedZone: false } } : {}) })) })) });
    const asNfl = (json) => ({ ...json, season: { type: 2, year: 2026 }, week: { number: 9 }, leagues: [{ calendar: [] }] });
    let builds = 0;
    nfl.fetcher.get = async url => { if (url.endsWith('/football/nfl/scoreboard')) { builds++; return { ok: true, json: asNfl(withSituation(scoreboard(g2, T - 30 * MIN), '368')) }; } return { ok: false, error: 'HTTP 404' }; };
    const store = dashboard.store();
    for (let t = T - 2 * MIN; t <= T + 4 * MIN; t += 30000) store.ingest(espn.normalize(withSituation(scoreboard(g2, t), '370'), 'NFL', 'football/nfl'), t);
    const now = T + 4 * MIN;
    const game = page => page.weeks.flatMap(w => w.games).find(g => g.id === '9917001');
    const delayed = game(await nfl.page(now, pageState.deps(1, now)));
    const instant = game(await nfl.page(now, pageState.deps(2, now)));
    const own = game(await nfl.page(now, {}));
    assert.equal(builds, 1, 'one cached build for both accounts');
    assert.deepEqual([delayed.status, delayed.home.score, delayed.away.score], ['live', 0, 0]);
    assert.deepEqual([instant.status, instant.home.score, instant.away.score], ['live', 1, 0]);
    assert.deepEqual(instant.situation, { downDistance: '3rd & 4 at KC 35', possession: 'FUL', redZone: false }, 'the collector\'s situation, its side by abbreviation');
    assert.deepEqual([own.status, own.home.score, own.away.score, own.detail], ['scheduled', 0, 0, null], 'the page\'s own read, untouched');
    for (const g of [delayed, instant, own]) assert.equal(g.card, 'espn:football/nfl:9917001', '#347: the collector\'s id is sent as the C-R card id, with or without the collector');
    process.env.PIGTV_SPORTS_DASHBOARD = '0';
    assert.deepEqual(game(await nfl.page(now, pageState.deps(2, now))), own, 'collector off: the page\'s own');
    delete process.env.PIGTV_SPORTS_DASHBOARD;
});

test('#297: an Events card\'s state for the page, fresh by the front\'s rule: a break polled every 5 minutes stays fresh that much longer', () => {
    const store = dashboard.store();
    const card = (id, state, extra = {}) => ({ id: `espn:golf/pga:${id}`, league: 'PGA Tour', title: 'Scripted Open', start: K - 24 * 60 * MIN, end: K + 48 * 60 * MIN,
        format: null, session: null, circuit: null, competitors: [], players: [], snapshot: { state, ...extra, progress: {}, scores: null, situation: null } });
    store.ingest([card('1', 'break', { breakLabel: 'Round 2 complete' }), card('2', 'live'), card('3', 'finished')], K);
    const at = (now) => pageState.deps(2, now).event; // account 2: no delay
    assert.equal(at(K + 6 * MIN)('espn:golf/pga:1')?.snapshot.breakLabel, 'Round 2 complete', 'a break 6 minutes old: within 5 min + 2 min');
    assert.equal(at(K + 8 * MIN)('espn:golf/pga:1'), null, 'and not past it');
    assert.equal(at(K + 2 * MIN)('espn:golf/pga:2')?.snapshot.state, 'live');
    assert.equal(at(K + 3 * MIN)('espn:golf/pga:2'), null, 'play is fresh 2 minutes only: then the page\'s own');
    assert.equal(at(K + 60 * MIN)('espn:golf/pga:3')?.snapshot.state, 'finished', 'a final does not go stale');
    assert.equal(at(K)('espn:golf/pga:9'), null, 'not held');
    process.env.PIGTV_SPORTS_DASHBOARD = '0';
    assert.equal(pageState.deps(2, K).event, undefined, 'collector off');
    delete process.env.PIGTV_SPORTS_DASHBOARD;
});

// 0999 (Codex round 2 on 0998, M3): with the collector off (PIGTV_SPORTS_DASHBOARD=0) deps() returned before reading the
// account's saved delay, so the Events page showed its newest read: a delayed account saw who had won through.
test('0999: with the collector off the account\'s saved delay still reaches the Events page, which shows its read the delay old', async () => {
    const ev = load('services/sportPageEvents.mts');
    ev.reset();
    const now = K + 20 * 24 * 60 * MIN;
    const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const on = { period: 1, type: { id: '2', name: 'STATUS_IN_PROGRESS', state: 'in', completed: false, description: 'In Progress', detail: 'In Progress', shortDetail: 'In Progress' } };
    const side = (name, order) => ({ id: name.replace(/\W/g, ''), order, athlete: { displayName: name }, linescores: [{ value: 3 }] });
    ev.fetcher.get = async url => (url.includes('tennis/atp/scoreboard') ? { ok: true, json: { events: [{ id: '995', name: 'Scripted Indoors', date: iso(now - 86400000),
        endDate: iso(now + 86400000), major: false, groupings: [{ grouping: { displayName: "Men's Singles" }, competitions: [{ id: '9951', date: iso(now - 3600000),
            round: { id: '5', displayName: 'Quarterfinal' }, status: on, competitors: [side('Ann Ash', 1), side('Eva Eve', 2)] }] }] }] } } : { ok: false, error: 'HTTP 404' });
    process.env.PIGTV_SPORTS_DASHBOARD = '0';
    try {
        const deps = pageState.deps(1, now);
        assert.equal(deps.delay, 90, 'account 1: the default 90 s');
        const e = (await ev.page('ATP Tour', now, { names: [], event: deps.event, delay: deps.delay })).events[0];
        assert.equal(e.resultsWithheld, true, 'no read 90 s old yet: withheld');
        assert.deepEqual(e.matches[0].players.map(p => p.name), [null, null], 'the quarter-finalists not named');
        assert.equal(pageState.deps(2, now).delay, 0, 'account 2: no delay');
    } finally { delete process.env.PIGTV_SPORTS_DASHBOARD; ev.reset(); }
});
