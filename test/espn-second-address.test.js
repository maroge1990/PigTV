const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #531: with ESPN's first address refusing, the score collector still fills the fixtures and scores from the second, under
// the same game ids; only when both fail are the fixtures out of reach (what fixtureWatch tells the owner). The real fetch
// (sportFetch.mts) over a stubbed network. Before, one address refusing stopped every score and fixture.
delete process.env.PIGTV_SPORT_FIXTURES;
const sandbox = serverSandbox('espn-second-address');
const load = p => require(path.join(sandbox, 'server', p));
const sqlite = load('db/sqlite.mts'), dashboard = load('services/sportsDashboard.mts');
const official = load('services/officialGames.mts'), policy = load('services/espnRequestPolicy.mts');
load('db/recordingsDb.mts').initSchema();

const H = 3600e3, NOW = Date.UTC(2026, 11, 22, 3), FIRST = 'site.api.espn.com', SECOND = 'site.web.api.espn.com';
const realFetch = global.fetch, realWarn = console.warn;
console.warn = () => {};
after(() => {
    global.fetch = realFetch; console.warn = realWarn;
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});
beforeEach(() => policy.reset());

const side = (id, displayName, homeAway, score) => ({ id, homeAway, score, team: { id, displayName, abbreviation: displayName.slice(0, 3).toUpperCase() } });
const event = (id, start, state, name) => ({ id, name: 'Melbourne v Geelong', date: new Date(start).toISOString(), status: { type: { state, name } },
    competitions: [{ id, date: new Date(start).toISOString(), timeValid: true, status: { type: { state, name } }, competitors: [side('1', 'Melbourne', 'home', '40'), side('2', 'Geelong', 'away', '31')] }] });

/** One pass of the collector with each host answering as `status` says; -> its last read of the AFL's days ahead. */
async function pass(status, now, events = []) {
    global.fetch = async (url) => {
        const s = status[new URL(String(url)).host] ?? 599;
        return new Response(s === 200 ? JSON.stringify({ events }) : '{}', { status: s });
    };
    let reads;
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => now, enabled: () => true, leagues: () => new Set(['AFL']), followed: () => new Map(),
        windowDemand: () => false, busy: () => false, onReads: r => { reads = r; } });
    await c.refresh(); c.stop();
    return reads.get('AFL');
}
const id = n => `espn:australian-football/afl:${n}`;

test('the first address refusing: fixtures and scores come from the second, for the same games', async () => {
    assert.equal(await pass({ [FIRST]: 200, [SECOND]: 200 }, NOW, [event('1', NOW - H, 'in', 'STATUS_IN_PROGRESS'), event('2', NOW + 30 * H, 'pre', 'STATUS_SCHEDULED')]), NOW);
    policy.reset();
    const later = NOW + H; // ESPN has moved the second game since, and its first address now refuses
    assert.equal(await pass({ [FIRST]: 403, [SECOND]: 200 }, later, [event('1', NOW - H, 'post', 'STATUS_FINAL'), event('2', NOW + 33 * H, 'pre', 'STATUS_SCHEDULED')]), later);
    assert.equal(official.game(id(2)).start, NOW + 33 * H);
    assert.equal(dashboard.store().latest(id(1)).data.state, 'finished');
    assert.deepEqual(dashboard.store().latest(id(1)).data.scores !== null, true);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM sport_games').get().n, 2, 'no game twice');
});

test('both addresses failing is an outage, whatever each says', async () => {
    for (const status of [{ [FIRST]: 403, [SECOND]: 403 }, { [FIRST]: 503, [SECOND]: 403 }, { [FIRST]: 403, [SECOND]: 500 }]) {
        policy.reset();
        assert.equal(await pass(status, NOW + 2 * H), null, JSON.stringify(status));
        assert.equal(official.game(id(2)).start, NOW + 33 * H, 'what was stored stays');
    }
});

// Independent review of #531 (medium): the second address blocked on this network, a short 503 from the first lost every held answer.
test('one 503 with the second address out of reach: the pass waits, and what each league holds stays', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW + 40 * H });
    let first = 200, asked = 0, reads;
    global.fetch = async (url) => {
        asked++;
        if (new URL(String(url)).host === SECOND) throw new TypeError('fetch failed');
        return new Response(first === 200 ? JSON.stringify({ events: [] }) : '{}', { status: first });
    };
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => Date.now(), enabled: () => true, leagues: () => new Set(['AFL', 'NFL']), followed: () => new Map(),
        windowDemand: () => false, busy: () => false, onReads: r => { reads = r; } });
    await c.refresh(); await c.refresh();
    const held = new Map(reads);
    assert.ok([...held.values()].every(Number.isFinite), JSON.stringify([...held]));
    first = 503; asked = 0; t.mock.timers.tick(31 * 60e3); // (every held answer is due)
    for (let i = 0; i < 4; i++, t.mock.timers.tick(30e3)) await c.refresh();
    c.stop();
    assert.ok(asked <= 8, `${asked} requests`);
    for (const [league, at] of reads) assert.ok(at >= held.get(league), `${league}: ${at}`);
});

// #538: a season list that keeps answering 5xx is one list's fault. It rested both addresses for a minute or more each hour,
// and no score was read meanwhile. A 429, and a 5xx that says how long to wait, still rest.
test('a season list answering 500 does not stop the scores being asked', async () => {
    const season = url => /[?&]dates=\d{4}(\d\d)?&/.test(url);
    let seasons = 0, retryAfter = null;
    global.fetch = async (url) => {
        if (!season(String(url))) return new Response(JSON.stringify({ events: [] }), { status: 200 });
        seasons++;
        return new Response('{}', { status: 500, headers: retryAfter ? { 'retry-after': retryAfter } : {} });
    };
    const now = Date.now();
    const run = async (at) => {
        const c = dashboard.createCollector({ store: dashboard.store(), clock: () => at, enabled: () => true, leagues: () => new Set(['AFL']), followed: () => new Map(),
            windowDemand: () => false, busy: () => false, season: true });
        await c.refresh(); await c.refresh(); c.stop();
    };
    await run(now);
    assert.ok(seasons >= 2, 'a season list was asked, at both addresses');
    assert.equal(policy.blocked(now + 1000), false);
    policy.reset(); seasons = 0; retryAfter = '120';
    await run(now + 2 * H); // (due again)
    assert.ok(seasons >= 1);
    assert.equal(policy.blocked(Date.now() + 60000), true, 'ESPN asked to be left alone');
});

test('a season list failing at the second address while the first rests does not stop the scores', async () => {
    const fetchFeed = load('services/sportFetch.mts').fetchFeed;
    global.fetch = async () => new Response('{}', { status: 500 });
    policy.observe(503, null, Date.now(), FIRST);
    await fetchFeed(`https://${FIRST}/apis/site/v2/sports/australian-football/afl/scoreboard?dates=2027`, { own5xx: true });
    assert.equal(policy.blocked(Date.now(), SECOND), false);
});

// #538: requests sent together all fail together: one failure, not one for each.
test('several 5xx at once rest an address a minute, not a quarter of an hour', () => {
    for (let i = 0; i < 5; i++) policy.observe(503, null, NOW, FIRST);
    assert.equal(policy.blocked(NOW + 59e3, FIRST), true);
    assert.equal(policy.blocked(NOW + 61e3, FIRST), false);
    policy.observe(503, null, NOW + 61e3, FIRST); // the next one, after the rest, is a second failure
    assert.equal(policy.blocked(NOW + 61e3 + 119e3, FIRST), true);
    policy.reset();
    policy.observe(503, null, NOW, FIRST);
    policy.observe(503, '600', NOW + 1, FIRST); // a longer wait asked for is still taken
    assert.equal(policy.blocked(NOW + 599e3, FIRST), true);
});

// #538: one path failing at the first address among working ones: each success cleared the count, so it was passed over
// for a minute over and over, with the same two log lines each time.
test('a first address that partly fails is left longer each time, and says so once, until it has been quiet', () => {
    const pass = at => policy.passOver(at), back = at => policy.firstAnswered(at);
    assert.equal(pass(NOW), true);
    assert.equal(back(NOW + 61e3), false, 'not yet known to be well');
    assert.deepEqual(policy.hostsFor(FIRST, NOW + 62e3), [FIRST, SECOND], 'but asked first again at once');
    assert.equal(pass(NOW + 90e3), false, 'said already');
    assert.deepEqual(policy.hostsFor(FIRST, NOW + 90e3 + 119e3), [SECOND, FIRST], 'two minutes this time');
    assert.equal(back(NOW + 40 * 60e3), true, 'half an hour without a failure');
    assert.equal(pass(NOW + 41 * 60e3), true);
    assert.deepEqual(policy.hostsFor(FIRST, NOW + 43 * 60e3), [FIRST, SECOND], 'back to a minute');
});

test('a new outage after the first address has been quiet half an hour is logged again', () => {
    assert.equal(policy.passOver(NOW), true);
    assert.equal(policy.firstAnswered(NOW + 61e3), false); // it answers, too soon to call it well
    assert.equal(policy.passOver(NOW + 40 * 60e3), true);
    assert.deepEqual(policy.hostsFor(FIRST, NOW + 42 * 60e3), [FIRST, SECOND], 'and waited for a minute again');
});
