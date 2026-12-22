const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');

// #272 (D-2, 0547): every sport feed request goes through one fetch (server/services/sportFetch.mts). Before, the fixture
// refresh and the four page builders (sportsFixturesEspn.getJson) had no size cap, followed redirects and only joined
// the shared ESPN cooldown under a rule of their own; the leagues' own feeds (sportFeeds.getUrl) asked ESPN's AFL teams
// list with no cooldown at all. No request here leaves the machine: global.fetch is a stub throughout.
delete process.env.PIGTV_SPORT_FIXTURES; // the collector is on, so the shared cooldown applies
const policy = require('../server/services/espnRequestPolicy.mts');
const sportFetch = require('../server/services/sportFetch.mts');
const fixturesEspn = require('../server/services/sportsFixturesEspn.mts');
const scores = require('../server/services/sportsScoresEspn.mts');
const feeds = require('../server/services/sportFeeds.mts');
const pages = {
    nfl: require('../server/services/sportPageNFL.mts'), f1: require('../server/services/sportPageF1.mts'),
    league: require('../server/services/sportPageLeague.mts'), cricket: require('../server/services/sportPageCricket.mts'),
    events: require('../server/services/sportPageEvents.mts')
};
const realGet = Object.fromEntries(Object.entries(pages).map(([k, m]) => [k, m.fetcher.get]));
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; policy.reset(); });
const fx = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

const SITE = 'https://site.api.espn.com/apis/site/v2/sports';
// Each caller, by the way it asks, with a URL of the shape it asks today. `ok(result)` says whether it got an answer.
const CALLERS = {
    'fixture refresh (getJson)': () => fixturesEspn.getJson(`${SITE}/football/nfl/scoreboard?dates=20261101`, 10000),
    'NFL page': () => realGet.nfl(`${SITE}/football/nfl/scoreboard`),
    'F1 page': () => realGet.f1('https://sports.core.api.espn.com/v2/sports/racing/leagues/f1/events/600057447?lang=en&region=us'),
    'League page': () => realGet.league('https://site.api.espn.com/apis/v2/sports/australian-football/afl/standings'),
    'Cricket page': () => realGet.cricket(`${SITE}/cricket/scorepanel?dates=20261031`),
    'Events page': () => realGet.events(`${SITE}/golf/leaderboard?league=pga`),
    'score collector (fetchJson)': () => scores.fetchJson(`${SITE}/soccer/eng.1/scoreboard?dates=20261101&limit=1000`).then(json => ({ ok: true, json }), err => ({ ok: false, error: err.message })),
    'league feeds (getUrl, ESPN AFL badges)': () => feeds.getUrl(`${SITE}/australian-football/afl/teams`)
};

const FIRST = 'site.api.espn.com', SECOND = 'site.web.api.espn.com', CORE = 'sports.core.api.espn.com';
function counting(answer) {
    const seen = [];
    global.fetch = async (url, opts) => { seen.push({ url: String(url), opts }); return answer(String(url)); };
    return seen;
}

test('a 429 seen by any caller blocks every other caller until the cooldown ends', async () => {
    for (const [first, ask] of Object.entries(CALLERS)) {
        policy.reset();
        counting(() => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }));
        assert.equal((await ask()).ok, false, first);
        assert.equal(policy.blocked(), true, `${first}: its 429 is recorded`);
        for (const [other, askOther] of Object.entries(CALLERS)) {
            const seen = counting(() => new Response('{"events":[]}', { status: 200 }));
            const r = await askOther();
            assert.equal(r.ok, false, `${other} answered during ${first}'s cooldown`);
            assert.equal(seen.length, 0, `${other} asked ESPN during the cooldown ${first} recorded`);
        }
    }
    // when it ends, everyone asks again
    policy.reset();
    for (const [name, ask] of Object.entries(CALLERS)) {
        const seen = counting(() => new Response('{"events":[]}', { status: 200 }));
        assert.equal((await ask()).ok, true, name);
        assert.equal(seen.length, 1, name);
    }
});

test('an answer past the size cap is refused, and reading stops there, for the callers that had no cap', async () => {
    for (const name of ['fixture refresh (getJson)', 'NFL page', 'F1 page', 'League page', 'Cricket page']) {
        let sent = 0;
        const chunk = new Uint8Array(1024 * 1024).fill(0x78);
        counting(() => new Response(new ReadableStream({ pull(c) {
            if (sent === 0) c.enqueue(new TextEncoder().encode('{"a":"'));
            if (sent++ < 8) c.enqueue(chunk); else { c.enqueue(new TextEncoder().encode('"}')); c.close(); }
        } }), { status: 200 }));
        const r = await CALLERS[name]();
        assert.deepEqual([r.ok, r.error], [false, 'answer too large'], name);
        assert.ok(sent <= 8, `${name}: stopped reading at the cap (${sent} MB asked for)`);
    }
});

test('a redirect is never followed, for every caller', async () => {
    for (const [name, ask] of Object.entries(CALLERS)) {
        const seen = counting(() => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } }));
        const r = await ask();
        assert.equal(r.ok, false, name);
        assert.deepEqual(seen.map(s => new URL(s.url).host), name === 'F1 page' ? [CORE] : [FIRST, SECOND], `${name}: each ESPN address once, never the redirect's`);
        assert.ok(seen.every(s => s.opts?.redirect === 'manual'), `${name}: fetch told not to follow`);
    }
});

test('anything off the list is refused before a request: another host, path, scheme or port', async () => {
    const seen = counting(() => new Response('{}', { status: 200 }));
    for (const url of ['https://provider.invalid/get.php?password=x', 'http://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard',
        'https://site.api.espn.com/apis/fantasy/v2/games', 'https://site.api.espn.com:8443/apis/site/v2/sports/x',
        'https://sports.core.api.espn.com/v2/sports/football/leagues/nfl/events', 'https://site.api.espn.com.evil.example/apis/site/v2/sports/x',
        'https://user:pw@site.api.espn.com/apis/site/v2/sports/x']) {
        assert.deepEqual(await fixturesEspn.getJson(url, 1000), { ok: false, error: 'host not allowed' }, url);
    }
    assert.equal(seen.length, 0);
});

// Every URL shape each caller asks today is still asked: the pages are built from ESPN's stored samples through their
// real fetcher and a stub fetch, and every URL a page asked must have reached fetch (a refusal would silently drop
// standings or the F1 circuit data: the page still builds without them).
async function built(name, answers, run) {
    const asked = [], fetched = [];
    const mod = pages[name];
    mod.fetcher.get = async (url) => { asked.push(url); return realGet[name](url); };
    global.fetch = async (url) => {
        fetched.push(String(url));
        const json = answers(new URL(String(url)), String(url));
        return json === undefined ? new Response('{}', { status: 404 }) : new Response(JSON.stringify(json), { status: 200 });
    };
    try { mod.reset(); await run(mod); } finally { mod.fetcher.get = realGet[name]; }
    assert.deepEqual(asked.filter(u => !fetched.includes(u)), [], `${name}: a URL it asked never reached fetch`);
    return asked;
}

test('each page builder\'s URL shapes still reach ESPN: scoreboards, standings and the F1 core lookups', async () => {
    const nfl = await built('nfl', (u, s) => /standings/.test(s) ? fx('espn/nfl/standings.json') : /week=7/.test(s) ? fx('espn/nfl/scoreboard-week7.json')
        : /scoreboard$/.test(s) ? fx('espn/nfl/scoreboard-week8.json') : undefined, (m) => m.build(Date.parse('2026-10-30T21:42:00Z')));
    assert.ok(nfl.includes('https://site.api.espn.com/apis/v2/sports/football/nfl/standings?level=3'), nfl.join('\n'));
    assert.ok(nfl.some(u => /seasontype=2&week=7&dates=2026$/.test(u)));

    const { answers } = fx('sport-page-f1.json');
    const f1 = await built('f1', (u) => {
        const p = u.pathname;
        const key = p.endsWith('/racing/f1/scoreboard') ? (u.searchParams.get('dates') ? `/scoreboard?dates=${u.searchParams.get('dates')}` : '/scoreboard')
            : p.endsWith('/racing/f1/standings') ? 'standings' : `core${p.split('/leagues/f1')[1]}`;
        return answers[key];
    }, async (m) => assert.ok((await m.build(Date.parse('2026-10-30T12:00:00Z'), { registerImage: () => '/api/logo/x' })).weekend.info.map, 'the circuit map came from the core lookups'));
    assert.ok(f1.includes('https://site.api.espn.com/apis/v2/sports/racing/f1/standings'));
    assert.ok(f1.some(u => u.startsWith('https://sports.core.api.espn.com/v2/sports/racing/leagues/f1/circuits/')));
    assert.ok(f1.some(u => /\/competitions\/\d+\/competitors\/\d+/.test(u)));

    const ROUTES = [[/afl\/scoreboard$/, 'afl-scoreboard'], [/afl\/scoreboard\?seasontype=3&week=4&dates=2026$/, 'afl-week4'], [/afl\/standings$/, 'afl-standings'],
        [/eng\.1\/scoreboard$/, 'epl-scoreboard'], [/eng\.1\/standings$/, 'epl-standings']];
    const league = await built('league', (u, s) => { for (const [re, n] of ROUTES) if (re.test(s)) return fx(`espn/league/${n}.json`); return /eng\.1\/scoreboard\?dates=/.test(s) ? { events: [] } : undefined; },
        async (m) => { await m.build('AFL', Date.parse('2026-10-31T07:40:00Z'), { zone: 'Australia/Melbourne' }); await m.build('EPL', Date.parse('2026-10-31T07:40:00Z'), { zone: 'Australia/Melbourne' }); });
    assert.ok(league.includes('https://site.api.espn.com/apis/v2/sports/australian-football/afl/standings'));
    assert.ok(league.includes('https://site.api.espn.com/apis/v2/sports/soccer/eng.1/standings'));
    assert.ok(league.some(u => /eng\.1\/scoreboard\?dates=\d{8}&limit=100$/.test(u)), 'a day league asks by day');

    const days = fx('sport-page-cricket/scoreboard-24203.json');
    const cricket = await built('cricket', (u) => {
        const d = u.searchParams.get('dates');
        if (u.pathname.endsWith('/cricket/scorepanel') && fs.existsSync(path.join(__dirname, 'fixtures/sport-page-cricket', `scorepanel-${d}.json`))) return fx(`sport-page-cricket/scorepanel-${d}.json`);
        if (u.pathname.endsWith('/cricket/24203/scoreboard') && days[d]) return days[d];
        if (u.pathname.endsWith('/cricket/24203/summary')) return fx('sport-page-cricket/summary-1525661.json');
        return undefined;
    }, (m) => m.build(Date.parse('2026-10-31T01:56:00Z'), { followed: ['Australia'] }));
    assert.ok(cricket.some(u => /\/cricket\/24203\/summary\?event=1525661$/.test(u)));
    assert.ok(cricket.some(u => /\/cricket\/scorepanel\?dates=\d{8}$/.test(u)));

    const EV = [[/tennis\/atp\/scoreboard$/, 'tennis-atp-2026-11-01'], [/golf\/pga\/scoreboard$/, 'golf-pga-scoreboard-2026-11-01'],
        [/golf\/leaderboard\?league=pga$/, 'golf-pga-leaderboard-2026-11-01'], [/mma\/ufc\/scoreboard\?dates=20261029-20261108$/, 'ufc-2026-10-29-2026-11-08']];
    const events = await built('events', (u, s) => { for (const [re, n] of EV) if (re.test(s)) return fx(`espn-events/${n}.json`); return undefined; },
        async (m) => { for (const l of ['ATP Tour', 'PGA Tour', 'UFC']) await m.build(l, Date.parse('2026-11-01T09:30:00Z')); });
    assert.ok(events.some(u => /golf\/leaderboard\?league=pga$/.test(u)) && events.some(u => /ufc\/scoreboard\?dates=\d{8}-\d{8}$/.test(u)));
});

test('the fixture refresh, the collector, suggestions and the leagues\' own feeds: each URL shape they ask is allowed', async () => {
    const { allowed } = require('../server/services/sportFetch.mts');
    const asked = [
        // sportsFixturesEspn.fetchTeams, and the collector's scoreboards and cricket panel
        `${SITE}/football/nfl/scoreboard?dates=20261101`, `${SITE}/football/nfl/teams`, `${SITE}/cricket/scorepanel`, `${SITE}/cricket/8048/scoreboard?dates=20261101`,
        // the collector: dated, current (tennis/golf), discovery, a team's schedule (football with ?fixture=true)
        `${scores.BASE}soccer/eng.1/scoreboard?dates=20261101&limit=1000`, `${scores.BASE}tennis/atp/scoreboard`, `${scores.BASE}cricket/scorepanel?dates=20261101`,
        `${scores.BASE}soccer/eng.1/teams/359/schedule?fixture=true`, `${scores.BASE}basketball/nba/teams/13/schedule`,
        // follow suggestions
        `${SITE}/soccer/all/teams/359/schedule?fixture=true`,
        // sportFeeds: AFLW, Champion Data, MotoGP, Supercars, ESPN's AFL badges
        'https://aflapi.afl.com.au/afl/v2/competitions/3/compseasons', 'https://aflapi.afl.com.au/afl/v2/matches?compSeasonId=96&pageSize=250',
        'https://mc.championdata.com/data/competitions.json', 'https://mc.championdata.com/data/12345/fixture.json',
        'https://api.motogp.pulselive.com/motogp/v1/results/seasons', 'https://api.motogp.pulselive.com/motogp/v1/results/events?seasonUuid=x',
        'https://api.motogp.pulselive.com/motogp/v1/results/sessions?eventUuid=x&categoryUuid=y', 'https://www.supercars.com/calendar',
        `${SITE}/australian-football/afl/teams`
    ];
    assert.deepEqual(asked.filter(u => !allowed(u)), []);
    // and through the real callers, with the stub answering
    const seen = counting(() => new Response('{"events":[],"scores":[],"sports":[]}', { status: 200 }));
    assert.equal((await fixturesEspn.getJson(`${SITE}/football/nfl/scoreboard?dates=20261101`)).ok, true);
    assert.equal((await fixturesEspn.fetchTeams('football/nfl')).ok, true);
    await scores.fetchJson(`${scores.BASE}cricket/scorepanel?dates=20261101`);
    await scores.fetchJson(`${scores.BASE}soccer/eng.1/teams/359/schedule?fixture=true`);
    assert.equal((await feeds.getUrl('https://www.supercars.com/calendar', { as: 'text' })).ok, true);
    assert.equal(seen.length, 5);
    assert.equal(seen.at(-1).opts.headers['user-agent'], 'PigTV (self-hosted; fixtures)', 'the feeds keep their user agent');
});

test('a 5xx is recorded like a 429; with the collector off (PIGTV_SPORT_FIXTURES=0) ESPN requests neither record nor honour the cooldown', async () => {
    counting(() => new Response('', { status: 503 }));
    assert.deepEqual((await realGet.nfl(`${SITE}/football/nfl/scoreboard`)).error, 'HTTP 503');
    assert.equal(policy.blocked(), true);
    policy.reset();
    process.env.PIGTV_SPORT_FIXTURES = '0';
    try {
        await realGet.nfl(`${SITE}/football/nfl/scoreboard`);
        assert.equal(policy.blocked(), false);
        policy.observe(429, '60');
        const seen = counting(() => new Response('{}', { status: 200 }));
        assert.equal((await realGet.events(`${SITE}/golf/pga/scoreboard`)).ok, true);
        assert.equal(seen.length, 1);
    } finally { delete process.env.PIGTV_SPORT_FIXTURES; }
});

// #531: ESPN's second address. `hosts(answers)`: a stub that answers by host, and what was asked of it.
function hosts(answers) {
    const seen = [];
    global.fetch = async (url) => {
        const u = new URL(String(url));
        seen.push(u.host);
        const a = answers[u.host];
        if (a instanceof Error) throw a;
        return typeof a === 'number' ? new Response('{}', { status: a }) : new Response(a ?? `{"events":[],"path":${JSON.stringify(u.pathname + u.search)}}`, { status: 200 });
    };
    return seen;
}

test('what the first ESPN address refuses or fails, every caller gets from the second under the same path', async () => {
    const down = Object.assign(new Error('getaddrinfo ENOTFOUND'), { name: 'TypeError' });
    for (const [what, answer] of [['403', 403], ['503', 503], ['no connection', down], ['a block page', '<html>Access denied</html>'], ['a redirect', 302]]) {
        for (const [name, ask] of Object.entries(CALLERS)) {
            if (name === 'F1 page') continue; // the core host has no second address
            policy.reset();
            const seen = hosts({ [FIRST]: answer });
            const r = await ask();
            assert.equal(r.ok, true, `${name}, ${what}`);
            assert.deepEqual(seen, [FIRST, SECOND], `${name}, ${what}`);
            if (r.json) assert.match(r.json.path, /^\/apis\/(?:site\/)?v2\/sports\//, `${name}: the same path`);
            assert.equal(policy.blocked(), false, `${name}, ${what}: ESPN as a whole is not resting`);
        }
    }
});

test('an answer about what was asked is not asked again elsewhere, and a 429 is heeded at both addresses', async () => {
    const ask = CALLERS['League page'];
    for (const status of [404, 400]) {
        const seen = hosts({ [FIRST]: status });
        assert.equal((await ask()).status, status);
        assert.deepEqual(seen, [FIRST], String(status));
    }
    const seen = hosts({ [FIRST]: 429 });
    assert.equal((await ask()).status, 429);
    assert.deepEqual([seen, policy.blocked()], [[FIRST], true]);
});

test('the first address is passed over while the second works, tried again after a growing time, and taken back', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-23T00:00:00Z') });
    const ask = CALLERS['NFL page'], M = 60000;
    let seen = hosts({ [FIRST]: 403 });
    await ask(); await ask();
    assert.deepEqual(seen, [FIRST, SECOND, SECOND]);
    t.mock.timers.tick(M + 1);
    seen.length = 0; await ask(); // tried again: still refused, so passed over for two minutes
    t.mock.timers.tick(M + 1);
    await ask();
    assert.deepEqual(seen, [FIRST, SECOND, SECOND]);
    // passed over, it is still asked when the second fails
    seen = hosts({ [SECOND]: new Error('down') });
    assert.equal((await ask()).ok, true);
    assert.deepEqual(seen, [SECOND, FIRST]);
    seen.length = 0; await ask();
    assert.deepEqual(seen, [FIRST], 'and it leads again once it answers');
});

test('both addresses failing: the first failure is told, 5xx rests both, and nothing is marked for a lost connection', async () => {
    const ask = CALLERS['NFL page'];
    let seen = hosts({ [FIRST]: 503, [SECOND]: 502 });
    assert.deepEqual([(await ask()).error, seen, policy.blocked()], ['HTTP 503', [FIRST, SECOND], true]);
    assert.ok(policy.retryAt() > Date.now());
    assert.equal((await ask()).error, 'Score host cooling down');
    assert.equal(seen.length, 2, 'neither is asked while both rest');
    policy.reset();
    seen = hosts({ [FIRST]: new Error('down'), [SECOND]: new Error('down') });
    await ask(); await ask();
    assert.deepEqual([seen, policy.blocked()], [[FIRST, SECOND, FIRST, SECOND], false]);
});

test("the F1 lookups' host failing never stops the scoreboards", async () => {
    hosts({ [CORE]: 503 });
    assert.equal((await CALLERS['F1 page']()).ok, false);
    assert.equal((await CALLERS['NFL page']()).ok, true);
});

// The independent review of #531 (two mediums, two lows).
test('the second address cannot be reached while the first rests: nobody asks it until that rest ends', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-23T00:00:00Z') });
    const ask = CALLERS['NFL page'];
    for (const second of [new Error('getaddrinfo ENOTFOUND'), 403, '<html>blocked</html>']) {
        policy.reset();
        const seen = hosts({ [FIRST]: 503, [SECOND]: second });
        await ask();
        assert.equal(policy.blocked(), true, 'both rest, so the collector waits');
        for (let i = 0; i < 5; i++) await ask();
        assert.deepEqual(seen, [FIRST, SECOND]);
        t.mock.timers.tick(61000);
        assert.equal(policy.blocked(), false);
        await ask();
        assert.deepEqual(seen.slice(2), [FIRST, SECOND]);
        t.mock.timers.tick(20 * 60000);
    }
});

test('asked before the first, the second address\'s 404 or 400 is only believed when the first has nothing better', async () => {
    const ask = CALLERS['League page'];
    for (const status of [404, 400]) for (const [first, ok, asked] of [['{"events":[1]}', true, [SECOND, FIRST]], [404, false, [SECOND, FIRST]], [403, false, [SECOND, FIRST]]]) {
        policy.reset();
        hosts({ [FIRST]: 403 }); await ask(); // passed over now
        const seen = hosts({ [FIRST]: first, [SECOND]: status }), r = await ask();
        assert.deepEqual([r.ok, seen], [ok, asked], `${status}, ${first}`);
        if (!ok) assert.equal(r.status, first === 404 ? 404 : status, 'the failure of the first is not told in its place');
    }
});

test('due again, the first address is tried by one request; the others stay with the second', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-23T00:00:00Z') });
    const ask = CALLERS['NFL page'];
    hosts({ [FIRST]: 403 }); await ask();
    t.mock.timers.tick(61000);
    const seen = hosts({ [FIRST]: 403 });
    await Promise.all(Array.from({ length: 10 }, ask));
    assert.equal(seen.filter(h => h === FIRST).length, 1);
    seen.length = 0; t.mock.timers.tick(90000); await ask();
    assert.deepEqual(seen, [SECOND], 'and its wait has grown to two minutes');
});

test('two addresses that both hang take half as long again as one, and an abort stops the second try too', async () => {
    const hang = () => { const seen = []; global.fetch = (url, { signal }) => new Promise((_, no) => { seen.push(new URL(String(url)).host); signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'AbortError' }))); }); return seen; };
    let seen = hang(), at = performance.now();
    const url = `${SITE}/football/nfl/scoreboard`, r = await sportFetch.fetchFeed(url, { timeoutMs: 1000 });
    assert.deepEqual([r.error, seen], ['timed out', [FIRST, SECOND]]);
    const took = performance.now() - at;
    assert.ok(took > 1400 && took < 1950, `${took} ms`);
    seen = hang();
    const stop = new AbortController(); setTimeout(() => stop.abort(), 350);
    assert.equal((await sportFetch.fetchFeed(url, { timeoutMs: 300, signal: stop.signal })).error, 'aborted');
    assert.deepEqual(seen, [FIRST, SECOND]);
});

test('a 429 from the second address rests both; with the collector off the second is still turned to', async () => {
    const ask = CALLERS['NFL page'];
    const seen = hosts({ [FIRST]: 403, [SECOND]: 429 });
    await ask(); await ask();
    assert.deepEqual([seen, policy.blocked()], [[FIRST, SECOND], true]);
    policy.reset(); process.env.PIGTV_SPORT_FIXTURES = '0';
    try { hosts({ [FIRST]: 503 }); assert.equal((await ask()).ok, true); } finally { delete process.env.PIGTV_SPORT_FIXTURES; }
});

test('the first address resting after a 5xx: the second\'s 404 is not believed, nobody can say yet', async () => {
    const ask = CALLERS['League page'];
    hosts({ [FIRST]: 503 }); await ask();
    const seen = hosts({ [SECOND]: 404 }), r = await ask();
    assert.deepEqual([r.ok, r.status, r.error, seen], [false, undefined, 'Score host cooling down', [SECOND]]);
});
