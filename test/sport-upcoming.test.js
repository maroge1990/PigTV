const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #437 (C-AC): GET /api/sports/upcoming, the account's coming games to the end of each followed season, paged: the near
// window (C-R's own cards) merged with each followed team's ESPN season schedule and each followed driver's or player's
// series calendar, the cursor, the filters, ESPN failing, and the contract's shapes. ESPN only through the fetcher seams.
const sandbox = serverSandbox('sport-upcoming');
const load = p => require(path.join(sandbox, 'server', p));
process.env.JWT_SECRET = 'test-only-sport-upcoming-key-at-least-32-characters';
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORT_FIXTURES;
const H = 3600000, DAY = 24 * H;
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const HORIZON = NOW + 72 * H;
let server, base, token;

before(async () => {
    const auth = load('auth.mts'), db = load('db.mts');
    token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    load('services/sportsEvents.mts').stubs.eventsResponse= async () => ({ body: Buffer.from(JSON.stringify({ events: [] })) });
    load('db/recordingsDb.mts').initSchema();
    const app = express(); app.use(express.json());
    app.use('/api/info', load('routes/info.mts').default);
    app.use('/api/sports', load('routes/sports.mts').default);
    server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', err => err ? reject(err) : resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    load('services/sportsDashboard.mts').stop();
    load('services/sportsEvents.mts').shutdown();
    if (server?.listening) await new Promise(r => server.close(r));
    load('db/sqlite.mts').getDb().close();
    removeSandbox(sandbox);
});
beforeEach(() => { load('services/sportUpcoming.mts').reset(); });

// ---- ESPN fixtures ------------------------------------------------------------------------------------------------------

const JETS = { id: '20', displayName: 'New York Jets', abbreviation: 'NYJ', logos: [{ href: 'https://a.espncdn.com/i/teamlogos/nfl/500/nyj.png' }] };
const opp = (n) => ({ id: String(900 + n), displayName: `Opponent ${n}`, abbreviation: `OP${n}`, logos: [{ href: `https://a.espncdn.com/i/teamlogos/nfl/500/op${n}.png` }] });
const iso = (t) => new Date(t).toISOString();
/** An ESPN NFL team-schedule event, the Jets away (as ESPN's team schedule gives it). */
function nflEvent(n, start, { state = 'pre', name = 'STATUS_SCHEDULED', timeValid = true } = {}) {
    const done = state === 'post';
    return { id: String(n), date: iso(start), name: `New York Jets at Opponent ${n}`, timeValid,
        competitions: [{ id: String(n), date: iso(start), timeValid, venue: { fullName: `Stadium ${n}`, address: { city: 'Town' } },
            status: { type: { name, state, completed: done, description: name === 'STATUS_POSTPONED' ? 'Postponed' : 'Scheduled' } },
            competitors: [
                { id: String(900 + n), homeAway: 'home', team: opp(n), ...(done ? { score: { value: 20, displayValue: '20' } } : {}) },
                { id: '20', homeAway: 'away', team: JETS, ...(done ? { score: { value: 17, displayValue: '17' } } : {}) }] }] };
}
const JETS_SEASON = () => ({ team: { id: '20', displayName: 'New York Jets' }, events: [
    nflEvent(406, NOW - 7 * DAY, { state: 'post', name: 'STATUS_FINAL' }), // played
    nflEvent(403, NOW + 30 * H), // before the horizon: the near window's
    nflEvent(401, NOW + 73 * H), // the near window holds it (at an older time): near wins
    nflEvent(402, NOW + 4 * DAY),
    nflEvent(404, NOW + 10 * DAY, { name: 'STATUS_POSTPONED' }), // postponed: dropped
    nflEvent(405, NOW + 20 * DAY, { timeValid: false }) // time to be decided
] });
/** ESPN's F1 scoreboard calendar (labels with their sponsor, ids in each event's $ref). */
const F1_SCOREBOARD = () => ({ leagues: [{ logos: [{ href: 'https://a.espncdn.com/i/teamlogos/leagues/500/f1.png', rel: ['full', 'default'] }], calendar: [
    { label: 'Etihad Airways Abu Dhabi Grand Prix', startDate: '2026-12-04T09:00Z', endDate: '2026-12-06T15:00Z',
        event: { $ref: 'http://sports.core.api.espn.com/v2/sports/racing/leagues/f1/events/600041220?lang=en&region=us' } },
    { label: 'Qatar Airways Australian Grand Prix', startDate: '2027-03-05T01:00Z', endDate: '2027-03-08T05:00Z',
        event: { $ref: 'http://sports.core.api.espn.com/v2/sports/racing/leagues/f1/events/600052114?lang=en&region=us' } },
    { label: 'Chinese Grand Prix', startDate: '2027-03-12T03:00Z', endDate: '2027-03-15T08:00Z' }] }] });
/** ESPN's PGA Tour scoreboard calendar (entries with their own id). */
const PGA_SCOREBOARD = () => ({ leagues: [{ logos: [{ href: 'https://a.espncdn.com/i/teamlogos/leagues/500/pga.png', rel: ['full', 'default'] }], calendar: [
    { id: '401811900', label: 'The Sentry', startDate: '2027-01-08T05:00Z', endDate: '2027-01-11T05:00Z',
        event: { $ref: 'http://sports.core.api.espn.com/v2/sports/golf/leagues/pga/events/401811900?lang=en&region=us' } },
    { id: '401811926', label: 'Masters Tournament', startDate: '2027-04-08T04:00Z', endDate: '2027-04-11T04:00Z',
        event: { $ref: 'http://sports.core.api.espn.com/v2/sports/golf/leagues/pga/events/401811926?lang=en&region=us' } },
    { id: '401811901', label: 'Sony Open in Hawaii', startDate: '2027-01-15T05:00Z', endDate: '2027-01-18T05:00Z' }] }] });

// ---- stubbed sources --------------------------------------------------------------------------------------------------

const near = (id, start, extra = {}) => ({ id, league: 'NFL', title: 'Opponent v New York Jets', start, end: null, status: 'scheduled', freshness: 'fresh',
    competitors: [{ id: '1', name: 'Opponent', logo: '/api/logo/o' }, { id: '20', name: 'New York Jets', logo: '/api/logo/nyj' }],
    followed: true, followedSides: [1], channels: [], competitionLogo: '/api/logo/nfl', ...extra });
const NEAR_GAMES = () => [
    near('espn:football/nfl:500', NOW + 10 * H, { channels: [{ name: 'ESPN', sourceId: 1, id: 'x' }] }),
    near('espn:football/nfl:501', NOW - 2 * H, { status: 'live' }), // live: not upcoming
    near('espn:football/nfl:401', NOW + 71 * H),
    near('espn:football/nfl:502', NOW + 20 * H, { followed: false, followedSides: undefined, title: 'Bills v Dolphins' })];
const NEAR_MATCHES = { 'espn:football/nfl:500': [{ name: 'New York Jets', competitor: 1 }], 'espn:football/nfl:401': [{ name: 'New York Jets', competitor: 1 }],
    'espn:football/nfl:501': [{ name: 'New York Jets', competitor: 1 }] };
const PREFS = () => ({ spoilerFree: false, sports: [
    { sport: 'American football', leagues: ['NFL'], teams: ['New York Jets'], teamIds: [{ name: 'New York Jets', espnId: '20', league: 'NFL' }] },
    { sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] },
    { sport: 'Golf', leagues: ['PGA Tour'], teams: ['Scottie Scheffler'] }] });

function espnSeam({ schedule = () => ({ ok: true, json: JETS_SEASON() }), scoreboard } = {}) {
    const asked = [];
    load('services/sportFrontBanners.mts').fetcher.get = async (url) => { asked.push(url); return schedule(url); };
    load('services/sportUpcoming.mts').fetcher.get = async (url) => {
        asked.push(url);
        if (scoreboard) return scoreboard(url);
        if (url.endsWith('racing/f1/scoreboard')) return { ok: true, json: F1_SCOREBOARD() };
        if (url.endsWith('golf/pga/scoreboard')) return { ok: true, json: PGA_SCOREBOARD() };
        return { ok: false, error: 'HTTP 404' };
    };
    return asked;
}
function upcoming({ query = {}, games = NEAR_GAMES(), matches = NEAR_MATCHES, prefs = PREFS(), front, now = NOW, ...rest } = {}) {
    const U = load('services/sportUpcoming.mts');
    return U.upcoming({ userId: 1, now, query: U.parseQuery(query), sources: {
        follows: () => prefs,
        front: front || (async (out) => { Object.assign(out, matches); return { now: NOW, timezone: 'Australia/Sydney', spoilerFree: false, games }; }),
        fixturesOn: () => true, rosterId: () => null, registerImage: (u) => `/api/logo/${u.split('/').pop().replace(/\W/g, '')}`, ...rest } });
}
const ids = (out) => out.items.map(i => i.id);

// ---- tests ------------------------------------------------------------------------------------------------------------

test('merge: the near window\'s scheduled cards first, then the season past the horizon; near wins a shared id, far games before the horizon, played or postponed are dropped', async () => {
    const asked = espnSeam();
    const out = await upcoming({ query: { limit: '100' } });
    assert.equal(out.horizon, HORIZON);
    assert.equal(out.complete, true);
    assert.deepEqual(ids(out), ['espn:football/nfl:500', 'espn:football/nfl:401', 'espn:football/nfl:402',
        'cal:PGA Tour:401811900', 'espn:football/nfl:405', 'cal:PGA Tour:401811901', 'cal:F1:600052114', 'cal:F1:d20270312-chinese-grand-prix']);
    const shared = out.items.find(i => i.id === 'espn:football/nfl:401');
    assert.equal(shared.source, 'scoreboard', 'the near window wins');
    assert.equal(shared.start, NOW + 71 * H);
    assert.equal(out.items.filter(i => i.id === 'espn:football/nfl:401').length, 1);
    assert.ok(!ids(out).includes('espn:football/nfl:403'), 'a far game before the horizon is dropped');
    assert.ok(!ids(out).includes('espn:football/nfl:404'), 'a postponed game is dropped');
    assert.ok(!ids(out).includes('espn:football/nfl:406'), 'a played game is dropped');
    assert.ok(!ids(out).includes('espn:football/nfl:501'), 'a live card is not upcoming');
    assert.equal(out.items[0].listed, true);
    assert.equal(out.items[0].source, 'scoreboard');
    const far = out.items.find(i => i.id === 'espn:football/nfl:402');
    assert.equal(far.source, 'schedule');
    assert.equal(far.listed, false);
    assert.equal(far.title, 'Opponent 402 v New York Jets');
    assert.deepEqual(far.followedSides, [1]);
    assert.deepEqual(far.competitors[1], { name: 'New York Jets', abbreviation: 'NYJ', logo: '/api/logo/nyjpng', homeAway: 'away' });
    assert.deepEqual(far.venue, { name: 'Stadium 402', city: 'Town' });
    assert.equal(far.competitionLogo, '/api/logo/nfl', 'a near card\'s logo of the same league');
    assert.equal('timeValid' in far, false, 'a known time: no timeValid');
    assert.equal(out.items.find(i => i.id === 'espn:football/nfl:405').timeValid, false);
    // the schedule is read by the follow's ESPN team id, the calendar from the scoreboards
    assert.ok(asked.includes('https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/20/schedule'), asked.join(' '));
    assert.ok(asked.every(u => u.startsWith('https://site.api.espn.com/')), asked.join(' '));
});

// #458: ESPN's plain team schedule in December is the AFL season played, with nothing ahead; the 2027 fixture is under ?season=2027
test('between seasons: a team with nothing ahead gets the next season\'s fixture; an unpublished one is a whole answer, a failed read is not', async () => {
    const PLAYED = { events: [nflEvent(601, NOW - 120 * DAY, { state: 'post' })] };
    const NEXT = { events: [nflEvent(701, NOW + 88 * DAY), nflEvent(702, NOW + 93 * DAY)] };
    const prefs = { spoilerFree: false, sports: [PREFS().sports[0]] };
    const run = async (next) => {
        const asked = espnSeam({ schedule: (url) => (url.endsWith('?season=2027') ? next : { ok: true, json: PLAYED }) });
        load('services/sportUpcoming.mts').reset();
        return { out: await upcoming({ prefs, games: [], matches: {}, query: { limit: '100' } }), asked };
    };
    const listed = await run({ ok: true, json: NEXT });
    assert.deepEqual(ids(listed.out), ['espn:football/nfl:701', 'espn:football/nfl:702']);
    assert.equal(listed.out.complete, true);
    const unpublished = await run({ ok: false, error: 'HTTP 404', status: 404 });
    assert.deepEqual(ids(unpublished.out), []);
    assert.equal(unpublished.out.complete, true, 'no next season yet: nothing is missing');
    const failed = await run({ ok: false, error: 'HTTP 503', status: 503 });
    assert.deepEqual(ids(failed.out), []);
    assert.equal(failed.out.complete, false, 'the games ahead are not known');
    const refused = await run({ ok: false, error: 'HTTP 403', status: 403 });
    assert.equal(refused.out.complete, false, 'an error is not "not published yet"');
    PLAYED.events.push(nflEvent(602, NOW + 3 * DAY, { name: 'STATUS_POSTPONED' }));
    assert.deepEqual(ids((await run({ ok: true, json: NEXT })).out), ['espn:football/nfl:701', 'espn:football/nfl:702'], 'a postponed game is nothing ahead');
    const during = espnSeam();
    load('services/sportUpcoming.mts').reset();
    await upcoming({ prefs, games: [], matches: {}, query: { limit: '100' } });
    assert.ok(!during.some(u => u.includes('season=')), 'a season with games ahead is one request');
});

test('calendars: F1 (event ids from $ref, the sponsor dropped, a fallback id without one) and golf (the entry\'s own id, majors only under Majors)', async () => {
    const U = load('services/sportUpcoming.mts');
    const f1 = U.calendarOf(F1_SCOREBOARD());
    assert.deepEqual(f1.map(e => e.espnId), ['600041220', '600052114', null]);
    assert.equal(f1[1].start, Date.parse('2027-03-05T01:00Z'));
    assert.equal(f1[1].end, Date.parse('2027-03-08T05:00Z'));
    assert.equal(U.calendarId('F1', f1[2]), 'cal:F1:d20270312-chinese-grand-prix');
    assert.deepEqual(U.calendarOf({ leagues: [{ calendar: ['2026-12-19T08:00Z'] }] }), [], 'a team league\'s calendar of days is none');
    assert.deepEqual(U.calendarOf({}), []);
    espnSeam();
    const out = await upcoming({ query: { limit: '100' } });
    const race = out.items.find(i => i.id === 'cal:F1:600052114');
    assert.deepEqual(race, { id: 'cal:F1:600052114', league: 'F1', title: 'Australian Grand Prix', start: Date.parse('2027-03-05T01:00Z'),
        end: Date.parse('2027-03-08T05:00Z'), status: 'scheduled', competitors: [], venue: null, followed: true, competitionLogo: '/api/logo/f1png',
        channels: [], source: 'calendar', listed: false });
    assert.ok(!ids(out).includes('cal:F1:600041220'), 'a past race is not upcoming');
    assert.ok(!ids(out).includes('cal:PGA Tour:401811926'), 'the Masters is the Majors\' event, not the PGA Tour\'s');
    const majors = await upcoming({ query: { limit: '100' }, prefs: { spoilerFree: false, sports: [{ sport: 'Golf', leagues: ['Majors'], teams: ['Scottie Scheffler'] }] }, games: [], matches: {} });
    assert.deepEqual(ids(majors), ['cal:Majors:401811926']);
    assert.equal(majors.items[0].title, 'Masters Tournament');
    assert.equal(majors.items[0].competitionLogo, '/api/logo/pgapng');
});

test('paging: the cursor walks every item once, in order; the last page has no cursor; limit is clamped to 1-100', async () => {
    espnSeam();
    const whole = await upcoming({ query: { limit: '100' } });
    assert.equal(whole.nextCursor, null);
    const seen = [];
    let cursor, pages = 0;
    do {
        const page = await upcoming({ query: { limit: '3', ...(cursor ? { cursor } : {}) } });
        assert.ok(page.items.length <= 3);
        seen.push(...ids(page));
        cursor = page.nextCursor;
        pages++;
        assert.ok(pages < 10);
        if (cursor) assert.equal(typeof cursor, 'string');
    } while (cursor);
    assert.deepEqual(seen, ids(whole));
    assert.equal(pages, Math.ceil(whole.items.length / 3));
    const sorted = [...whole.items].sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
    assert.deepEqual(ids(whole), sorted.map(i => i.id));
    const U = load('services/sportUpcoming.mts');
    assert.equal(U.parseQuery({ limit: '0' }).limit, 1);
    assert.equal(U.parseQuery({ limit: '500' }).limit, 100);
    assert.equal(U.parseQuery({ limit: 'lots' }).limit, 40);
    assert.equal(U.parseQuery({}).limit, 40);
    assert.equal((await upcoming({ query: { limit: '1' } })).items.length, 1);
    for (const bad of ['nope', '1', '2' + Buffer.from('[1,"a"]').toString('base64url'), '1' + Buffer.from('{"a":1}').toString('base64url'), '1!!!']) {
        assert.throws(() => U.parseQuery({ cursor: bad }), (err) => err.status === 400 && err.code === 'badCursor', bad);
    }
    assert.throws(() => U.parseQuery({ cursor: ['a', 'b'] }), (err) => err.code === 'badCursor');
});

test('filters: scope following by default, all adds the unfollowed cards; league; team (a team\'s games, a driver\'s series calendar)', async () => {
    espnSeam();
    const following = await upcoming({ query: { limit: '100' } });
    assert.ok(!ids(following).includes('espn:football/nfl:502'));
    assert.ok(following.items.every(i => i.followed === true));
    const all = await upcoming({ query: { limit: '100', scope: 'all' } });
    assert.ok(ids(all).includes('espn:football/nfl:502'));
    assert.equal(all.items.length, following.items.length + 1);
    const nfl = await upcoming({ query: { limit: '100', league: 'NFL' } });
    assert.deepEqual(ids(nfl), ['espn:football/nfl:500', 'espn:football/nfl:401', 'espn:football/nfl:402', 'espn:football/nfl:405']);
    const jets = await upcoming({ query: { limit: '100', team: 'New York Jets' } });
    assert.deepEqual(ids(jets), ids(nfl));
    const piastri = await upcoming({ query: { limit: '100', team: 'Oscar Piastri' } });
    assert.deepEqual(ids(piastri), ['cal:F1:600052114', 'cal:F1:d20270312-chinese-grand-prix']);
    assert.deepEqual(ids(await upcoming({ query: { team: 'Nobody' } })), []);
});

test('ESPN failing: that follow\'s far items are missing and complete is false; the near window and the other follows still answer', async () => {
    espnSeam({ schedule: () => ({ ok: false, error: 'HTTP 503' }) });
    const out = await upcoming({ query: { limit: '100' } });
    assert.equal(out.complete, false);
    assert.deepEqual(ids(out).filter(id => id.startsWith('espn:')), ['espn:football/nfl:500', 'espn:football/nfl:401']);
    assert.ok(ids(out).includes('cal:F1:600052114'), 'the calendars still answer');
    load('services/sportUpcoming.mts').reset();
    espnSeam({ scoreboard: () => { throw new Error('socket hang up'); } });
    const cal = await upcoming({ query: { limit: '100' } });
    assert.equal(cal.complete, false);
    assert.ok(ids(cal).includes('espn:football/nfl:402'));
    assert.ok(!ids(cal).some(id => id.startsWith('cal:')));
    // a team whose ESPN id is not known (no teamIds, not in a stored roster) cannot be read: incomplete
    load('services/sportUpcoming.mts').reset();
    espnSeam();
    const unknown = await upcoming({ prefs: { spoilerFree: false, sports: [{ sport: 'American football', leagues: ['NFL'], teams: ['New York Jets'] }] } });
    assert.equal(unknown.complete, false);
    // fixtures off: the near window alone, nothing asked of ESPN
    load('services/sportUpcoming.mts').reset();
    const asked = espnSeam();
    const off = await upcoming({ fixturesOn: () => false });
    assert.equal(off.complete, true);
    assert.deepEqual(ids(off), ['espn:football/nfl:500', 'espn:football/nfl:401']);
    assert.deepEqual(asked, []);
    // the near window failing fails the answer (the route answers 500, as /front)
    await assert.rejects(() => upcoming({ front: async () => { throw new Error('worker gone'); } }), /worker gone/);
});

test('football: every competition the club plays in that the account follows, each under its own path (the scoreboard\'s ids)', async () => {
    const club = { id: '359', displayName: 'Arsenal', abbreviation: 'ARS', logos: [{ href: 'https://a.espncdn.com/i/teamlogos/soccer/500/359.png' }] };
    const game = (n, start, slug) => ({ id: String(n), date: iso(start), league: { slug },
        competitions: [{ id: String(n), date: iso(start), status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } },
            competitors: [{ id: '359', homeAway: 'home', team: club }, { id: String(900 + n), homeAway: 'away', team: opp(n) }] }] });
    espnSeam({ schedule: (url) => (url.includes('fixture=true')
        ? { ok: true, json: { events: [game(701, NOW + 5 * DAY, 'eng.1'), game(702, NOW + 9 * DAY, 'uefa.champions'), game(703, NOW + 12 * DAY, 'eng.league_cup')] } }
        : { ok: true, json: { events: [] } }) });
    const out = await upcoming({ games: [], matches: {}, query: { limit: '100' }, prefs: { spoilerFree: false, sports: [
        { sport: 'Football', leagues: ['EPL', 'Champions League'], teams: ['Arsenal'], teamIds: [{ name: 'Arsenal', espnId: '359', league: 'EPL' }] }] } });
    assert.deepEqual(ids(out), ['espn:soccer/eng.1:701', 'espn:soccer/uefa.champions:702']);
    assert.deepEqual(out.items.map(i => i.league), ['EPL', 'Champions League']);
    assert.deepEqual(out.items[0].followedSides, [0]);
    assert.equal(out.complete, true);
});

// Codex on 1114 (medium): a football read whose games ahead failed is retried soon, and never replaces a complete one
const ARSENAL = { id: '359', displayName: 'Arsenal', abbreviation: 'ARS', logos: [{ href: 'https://a.espncdn.com/i/teamlogos/soccer/500/359.png' }] };
const arsenalGame = (n, start) => ({ id: String(n), date: iso(start), league: { slug: 'eng.1' },
    competitions: [{ id: String(n), date: iso(start), status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } },
        competitors: [{ id: '359', homeAway: 'home', team: ARSENAL }, { id: String(900 + n), homeAway: 'away', team: opp(n) }] }] });
const ARSENAL_PREFS = () => ({ spoilerFree: false, sports: [
    { sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'], teamIds: [{ name: 'Arsenal', espnId: '359', league: 'EPL' }] }] });
const arsenalSeam = (state) => espnSeam({ schedule: (url) => (url.includes('fixture=true')
    ? (state.ahead ? { ok: true, json: { events: [arsenalGame(801, NOW + 6 * DAY), arsenalGame(802, NOW + 9 * DAY)] } } : { ok: false, error: 'HTTP 503' })
    : { ok: true, json: { events: [] } }) });
const arsenal = (now) => upcoming({ now, games: [], matches: {}, query: { limit: '100' }, prefs: ARSENAL_PREFS() });
const settle = () => new Promise(r => setTimeout(r, 20));

test('football: a read whose games ahead failed is retried within the hour, not kept a day', async () => {
    const state = { ahead: false };
    arsenalSeam(state);
    const first = await arsenal(NOW);
    assert.equal(first.complete, false);
    assert.deepEqual(ids(first), []);
    state.ahead = true;
    await arsenal(NOW + 16 * 60000); // stale: answered from the partial read, the retry lands for the next request
    await settle();
    const later = await arsenal(NOW + 17 * 60000);
    assert.equal(later.complete, true, 'the games ahead were read again');
    assert.deepEqual(ids(later), ['espn:soccer/eng.1:801', 'espn:soccer/eng.1:802']);
});

test('football: a refresh whose games ahead fail keeps the last complete read (and retries soon)', async () => {
    const state = { ahead: true };
    arsenalSeam(state);
    assert.deepEqual(ids(await arsenal(NOW)), ['espn:soccer/eng.1:801', 'espn:soccer/eng.1:802']);
    state.ahead = false;
    const t = NOW + 25 * H; // past the day: refreshed, the games ahead fail
    await arsenal(t);
    await settle();
    const kept = await arsenal(t + 60000);
    assert.equal(kept.complete, false, 'a read failed: incomplete, though the last complete read answers');
    assert.deepEqual(ids(kept), ['espn:soccer/eng.1:801', 'espn:soccer/eng.1:802'], 'the last complete read is kept');
    // retried soon, not a day later: the games ahead answer again and a new one shows
    state.ahead = true;
    load('services/sportFrontBanners.mts').fetcher.get = async (url) => (url.includes('fixture=true')
        ? { ok: true, json: { events: [arsenalGame(801, NOW + 6 * DAY), arsenalGame(802, NOW + 9 * DAY), arsenalGame(803, NOW + 12 * DAY)] } }
        : { ok: true, json: { events: [] } });
    await arsenal(t + 20 * 60000);
    await settle();
    const back = await arsenal(t + 21 * 60000);
    assert.deepEqual(ids(back), ['espn:soccer/eng.1:801', 'espn:soccer/eng.1:802', 'espn:soccer/eng.1:803']);
    assert.equal(back.complete, true);
});

test('football: a kept complete read is dropped 7 days after it was read; the partial read alone answers', async () => {
    const far = { ok: true, json: { events: [arsenalGame(811, NOW + 20 * DAY), arsenalGame(812, NOW + 30 * DAY)] } };
    let ahead = true;
    espnSeam({ schedule: (url) => (url.includes('fixture=true') ? (ahead ? far : { ok: false, error: 'HTTP 503' }) : { ok: true, json: { events: [] } }) });
    assert.deepEqual(ids(await arsenal(NOW)), ['espn:soccer/eng.1:811', 'espn:soccer/eng.1:812']);
    ahead = false;
    // refreshed (and failing) every 15 minutes or so from day 1: kept while within 7 days of the complete read
    for (const t of [NOW + 25 * H, NOW + 3 * DAY, NOW + 6 * DAY + 23 * H]) { await arsenal(t); await settle(); }
    const day7 = await arsenal(NOW + 6 * DAY + 23 * H + 60000);
    assert.deepEqual(ids(day7), ['espn:soccer/eng.1:811', 'espn:soccer/eng.1:812'], 'still within 7 days of the read');
    assert.equal(day7.complete, false);
    await arsenal(NOW + 7 * DAY + H); await settle();
    const late = await arsenal(NOW + 7 * DAY + H + 60000);
    assert.deepEqual(ids(late), [], 'past 7 days the kept games ahead are dropped');
    assert.equal(late.complete, false);
});

// The app sends `league` and `team` together: they combine (AND), for the near window and the season alike
test('filters: league and team together, the same name followed in two leagues, answer only that league\'s games', async () => {
    const side = (id, name) => ({ id, displayName: name, abbreviation: name.slice(0, 3).toUpperCase(), logos: [] });
    const game = (n, start, teamId) => ({ id: String(n), date: iso(start), name: `Seattle at Opponent ${n}`,
        competitions: [{ id: String(n), date: iso(start), status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } },
            competitors: [{ id: String(900 + n), homeAway: 'home', team: side(String(900 + n), `Opponent ${n}`) }, { id: teamId, homeAway: 'away', team: side(teamId, 'Seattle') }] }] });
    espnSeam({ schedule: (url) => (url.includes('basketball/nba/teams/25/') ? { ok: true, json: { events: [game(1001, NOW + 5 * DAY, '25')] } }
        : url.includes('basketball/wnba/teams/14/') ? { ok: true, json: { events: [game(2001, NOW + 6 * DAY, '14')] } } : { ok: false, error: 'HTTP 404' }) });
    const card = (id, league, start) => near(id, start, { league, title: 'Opponent v Seattle', competitors: [{ id: '1', name: 'Opponent' }, { id: '2', name: 'Seattle' }] });
    const games = [card('espn:basketball/nba:1000', 'NBA', NOW + 10 * H), card('espn:basketball/wnba:2000', 'WNBA', NOW + 20 * H)];
    const matches = { 'espn:basketball/nba:1000': [{ name: 'Seattle', competitor: 1 }], 'espn:basketball/wnba:2000': [{ name: 'Seattle', competitor: 1 }] };
    const prefs = { spoilerFree: false, sports: [{ sport: 'Basketball', leagues: ['NBA', 'WNBA'], teams: ['Seattle'],
        teamIds: [{ name: 'Seattle', espnId: '25', league: 'NBA' }, { name: 'Seattle', espnId: '14', league: 'WNBA' }] }] };
    const both = await upcoming({ games, matches, prefs, query: { limit: '100', team: 'Seattle' } });
    assert.deepEqual(ids(both), ['espn:basketball/nba:1000', 'espn:basketball/wnba:2000', 'espn:basketball/nba:1001', 'espn:basketball/wnba:2001']);
    const wnba = await upcoming({ games, matches, prefs, query: { limit: '100', league: 'WNBA', team: 'Seattle' } });
    assert.deepEqual(ids(wnba), ['espn:basketball/wnba:2000', 'espn:basketball/wnba:2001']);
    const nba = await upcoming({ games, matches, prefs, query: { limit: '100', league: 'NBA', team: 'Seattle' } });
    assert.deepEqual(ids(nba), ['espn:basketball/nba:1000', 'espn:basketball/nba:1001']);
    assert.deepEqual(ids(await upcoming({ games, matches, prefs, query: { league: 'NFL', team: 'Seattle' } })), []);
});

// Codex R2 on 1117 (medium): a failed refresh of any season read (a team schedule, a calendar) says incomplete; the last
// good read answers for up to 7 days from that read, then its items are dropped; a good read again is complete
for (const kind of ['team schedule (NFL)', 'calendar (PGA Tour)']) {
    test(`failed refreshes, ${kind}: complete false with the last good read kept, retried every 15 minutes, dropped past 7 days, complete again on recovery`, async () => {
        const nfl = kind.startsWith('team');
        const state = { up: true };
        const asked = espnSeam({
            schedule: (url) => (nfl && !state.up ? { ok: false, error: 'HTTP 503' } : { ok: true, json: JETS_SEASON() }),
            scoreboard: (url) => (!nfl && !state.up ? { ok: false, error: 'HTTP 503' } : url.endsWith('golf/pga/scoreboard') ? { ok: true, json: PGA_SCOREBOARD() } : { ok: false, error: 'HTTP 404' })
        });
        const prefs = { spoilerFree: false, sports: [nfl ? PREFS().sports[0] : PREFS().sports[2]] };
        const at = (now) => upcoming({ now, prefs, games: [], matches: {}, query: { limit: '100' } });
        const mine = nfl ? 'espn:football/nfl:405' : 'cal:PGA Tour:401811900';
        const reads = () => asked.filter(u => (nfl ? u.includes('/teams/20/schedule') : u.endsWith('golf/pga/scoreboard'))).length;
        const good = await at(NOW);
        assert.equal(good.complete, true);
        assert.ok(ids(good).includes(mine));
        state.up = false;
        const t = NOW + 25 * H; // past the day: refreshed, and the refresh fails
        const stale = await at(t);
        assert.equal(stale.complete, false, 'a read over a day old is not complete');
        await settle();
        const n = reads();
        const kept = await at(t + 60000);
        assert.equal(kept.complete, false, 'the latest refresh failed');
        assert.ok(ids(kept).includes(mine), 'the last good read still answers');
        assert.equal(reads(), n, 'a failed refresh is not retried at once');
        await at(t + 16 * 60000); await settle();
        assert.equal(reads(), n + 1, 'retried after 15 minutes, not a day');
        for (const later of [NOW + 3 * DAY, NOW + 6 * DAY + 23 * H]) { await at(later); await settle(); }
        const day7 = await at(NOW + 6 * DAY + 23 * H + 60000);
        assert.equal(day7.complete, false);
        assert.ok(ids(day7).includes(mine), 'still within 7 days of the good read');
        const past = await at(NOW + 7 * DAY + H);
        assert.equal(past.complete, false);
        assert.ok(!ids(past).includes(mine), 'over 7 days old: dropped, even before its refresh lands');
        await settle();
        const after = await at(NOW + 7 * DAY + H + 60000);
        assert.equal(after.complete, false);
        assert.ok(!ids(after).includes(mine), 'no good read within 7 days: dropped');
        state.up = true;
        await at(NOW + 7 * DAY + H + 17 * 60000); await settle();
        const back = await at(NOW + 7 * DAY + H + 18 * 60000);
        assert.equal(back.complete, true, 'a good read again: complete');
        assert.ok(ids(back).includes(mine));
    });
}

// Codex check on 1120 (medium): a 200 without its season data (a scoreboard with no calendar, a team schedule with no
// events) is a failed read: the last good read kept, complete false, retried after 15 minutes. An explicitly empty
// calendar or events list is a good read: complete, nothing left.
for (const kind of ['team schedule (NFL)', 'calendar (PGA Tour)']) {
    test(`malformed refresh, ${kind}: a body without its list keeps the last good read; an empty list is a complete read`, async () => {
        const nfl = kind.startsWith('team');
        const state = { body: null };
        const asked = espnSeam({
            schedule: () => ({ ok: true, json: nfl && state.body ? state.body : JETS_SEASON() }),
            scoreboard: (url) => (!url.endsWith('golf/pga/scoreboard') ? { ok: false, error: 'HTTP 404' }
                : { ok: true, json: !nfl && state.body ? state.body : PGA_SCOREBOARD() })
        });
        const prefs = { spoilerFree: false, sports: [nfl ? PREFS().sports[0] : PREFS().sports[2]] };
        const at = (now) => upcoming({ now, prefs, games: [], matches: {}, query: { limit: '100' } });
        const mine = nfl ? 'espn:football/nfl:405' : 'cal:PGA Tour:401811900';
        const reads = () => asked.filter(u => (nfl ? u.includes('/teams/20/schedule') : u.endsWith('golf/pga/scoreboard'))).length;
        const good = await at(NOW);
        assert.equal(good.complete, true);
        assert.ok(ids(good).includes(mine));
        // the refresh answers 200 but without the list: `{"events":[]}` for a scoreboard, `{}` for a schedule
        state.body = nfl ? {} : { events: [] };
        const t = NOW + 25 * H;
        await at(t); await settle();
        const n = reads();
        const kept = await at(t + 60000);
        assert.equal(kept.complete, false, 'a read without its list is not a complete read');
        assert.ok(ids(kept).includes(mine), 'the last good read still answers');
        assert.equal(reads(), n, 'not retried at once');
        await at(t + 16 * 60000); await settle();
        assert.equal(reads(), n + 1, 'retried after 15 minutes, not a day');
        // an explicitly empty list is a good read: the season has nothing left
        state.body = nfl ? { events: [] } : { events: [], leagues: [{ calendar: [] }] };
        await at(t + 32 * 60000); await settle();
        const empty = await at(t + 33 * 60000);
        assert.equal(empty.complete, true, 'an empty list is a complete read');
        assert.ok(!ids(empty).includes(mine));
    });
}

// Codex on 1114 (medium): /front's next-round cards past the horizon are not the near window
test('horizon: a front next-round card past the horizon gives way to its season card (one schedule card); one in no schedule is left out', async () => {
    espnSeam();
    const games = [near('espn:football/nfl:402', NOW + 4 * DAY), // the Jets' next round, a schedule game past the horizon
        near('espn:football/nfl:405', NOW + 20 * DAY), // past the horizon, time to be decided in the schedule
        near('espn:football/nfl:777', NOW + 5 * DAY, { followed: false, followedSides: undefined, title: 'Bills v Dolphins' }), // in no schedule
        near('espn:football/nfl:500', NOW + 10 * H)];
    const out = await upcoming({ games, query: { limit: '100', scope: 'all', league: 'NFL' } });
    const g402 = out.items.filter(i => i.id === 'espn:football/nfl:402');
    assert.equal(g402.length, 1);
    assert.equal(g402[0].source, 'schedule');
    assert.equal(g402[0].start, NOW + 4 * DAY);
    const g405 = out.items.find(i => i.id === 'espn:football/nfl:405');
    assert.equal(g405.source, 'schedule');
    assert.equal(g405.timeValid, false);
    assert.ok(!ids(out).includes('espn:football/nfl:777'), 'past the horizon only season schedules answer');
    assert.equal(out.items.find(i => i.id === 'espn:football/nfl:500').source, 'scoreboard', 'before the horizon /front\'s card');
    for (const i of out.items) assert.equal(i.source === 'scoreboard', i.start < out.horizon, i.id);
});

test('contract golden (C-AC): the answer\'s keys, a schedule card\'s and a calendar card\'s, exactly', async () => {
    espnSeam();
    const out = await upcoming({ query: { limit: '100' } });
    assert.deepEqual(Object.keys(out).sort(), ['complete', 'horizon', 'items', 'nextCursor', 'now', 'spoilerFree', 'timezone']);
    assert.equal(out.now, NOW);
    assert.equal(out.timezone, 'Australia/Sydney');
    assert.equal(out.spoilerFree, false);
    const schedule = out.items.find(i => i.source === 'schedule' && !('timeValid' in i));
    assert.deepEqual(Object.keys(schedule).sort(), ['channels', 'competitionLogo', 'competitors', 'end', 'followed', 'followedSides', 'freshness',
        'id', 'league', 'listed', 'source', 'start', 'status', 'title', 'venue']);
    assert.deepEqual([schedule.end, schedule.status, schedule.freshness, schedule.channels, schedule.listed, schedule.followed], [null, 'scheduled', 'unavailable', [], false, true]);
    assert.match(schedule.id, /^espn:football\/nfl:\d+$/);
    for (const c of schedule.competitors) assert.deepEqual(Object.keys(c).sort(), ['abbreviation', 'homeAway', 'logo', 'name']);
    const tbd = out.items.find(i => i.source === 'schedule' && 'timeValid' in i);
    assert.deepEqual(Object.keys(tbd).sort(), [...Object.keys(schedule), 'timeValid'].sort());
    const calendar = out.items.find(i => i.source === 'calendar');
    assert.deepEqual(Object.keys(calendar).sort(), ['channels', 'competitionLogo', 'competitors', 'end', 'followed', 'id', 'league', 'listed',
        'source', 'start', 'status', 'title', 'venue']);
    for (const item of out.items) {
        assert.ok(['scoreboard', 'schedule', 'calendar'].includes(item.source));
        assert.equal(item.listed, Array.isArray(item.channels) && item.channels.length > 0);
        for (const k of ['scores', 'situation', 'recording', 'will']) if (item.source !== 'scoreboard') assert.equal(k in item, false, k);
    }
});

// ---- the route ----------------------------------------------------------------------------------------------------------

test('route: signed in only, private no-store, a bad cursor is 400 badCursor, the flag is on', async () => {
    const get = (q = '') => fetch(`${base}/api/sports/upcoming${q}`, { headers: { authorization: `Bearer ${token}` } });
    const r = await get();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /private.*no-store/);
    const body = await r.json();
    assert.deepEqual(Object.keys(body).sort(), ['complete', 'horizon', 'items', 'nextCursor', 'now', 'spoilerFree', 'timezone']);
    assert.equal(body.horizon, body.now + 72 * H);
    assert.deepEqual(body.items, []);
    assert.equal(body.nextCursor, null);
    const bad = await get('?cursor=garbage');
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: 'badCursor' });
    assert.equal((await get('?limit=9999')).status, 200, 'limit is clamped, never refused');
    assert.equal((await fetch(`${base}/api/sports/upcoming`)).status, 401);
    const info = await (await fetch(`${base}/api/info`)).json();
    assert.equal(info.features.sportUpcoming, true);
});

test('route with follows: ESPN failing answers 200 with complete false, ESPN asked only through the seams', async () => {
    const asked = [];
    const no = async (url) => { asked.push(url); return { ok: false, error: 'HTTP 400' }; };
    load('services/sportFrontBanners.mts').fetcher.get = no;
    load('services/sportUpcoming.mts').fetcher.get = no;
    const put = await fetch(`${base}/api/sports/follows`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ sports: [{ sport: 'American football', leagues: ['NFL'], teams: ['New York Jets'], teamIds: [{ name: 'New York Jets', espnId: '20', league: 'NFL' }] },
            { sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] }] }) });
    assert.equal(put.status, 200);
    const r = await fetch(`${base}/api/sports/upcoming`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.complete, false);
    assert.ok(Array.isArray(body.items));
    assert.ok(asked.length > 0);
    assert.ok(asked.every(u => u.startsWith('https://site.api.espn.com/')), asked.join(' '));
});

// ---- #544: All events past the near window: the stored games of every followed competition --------------------------------

const CRICKET = (teams = []) => ({ spoilerFree: false, sports: [{ sport: 'Cricket', leagues: ['Cricket', 'BBL'], teams }] });
/** Stores games as the season store does. `sides`: names, or [ESPN id, name]. */
function store(...games) {
    const official = load('services/officialGames.mts'), db = official.getDb();
    official.take(db, games.map(({ id, league, start, end = null, sides = [], title, state = 'scheduled', settled = true, ...rest }) => {
        const competitors = sides.map((x, i) => (Array.isArray(x) ? { id: x[0], name: x[1], aliases: [x[1]] } : { id: String(i + 1), name: x, aliases: [x] }));
        return official.factOf({ id, league, start, end, title: title || competitors.map(c => c.name).join(' v '), competitors, snapshot: { state }, ...rest }, official.nextRead(db), settled);
    }), NOW);
}
const clearSeason = () => load('services/officialGames.mts').getDb().prepare('DELETE FROM sport_games').run();
const bbl = (n, start, extra = {}) => ({ id: `espn:cricket/8044:${n}`, league: 'BBL', start, sides: [['509668', 'Sydney Sixers'], ['509669', 'Brisbane Heat']], ...extra });
const all = (query = {}, opts = {}) => upcoming({ query: { scope: 'all', limit: '100', ...query }, games: [], matches: {}, prefs: CRICKET(), competitionLogo: () => null, ...opts });

test('#544: All events lists a followed competition\'s stored games 14 days ahead, and to the end of its season when filtered to it; no ESPN request', async (t) => {
    t.after(clearSeason);
    const asked = espnSeam();
    store(bbl(1, NOW + 71 * H), bbl(2, NOW + 5 * DAY, { venue: { name: 'SCG', city: 'Sydney' } }), bbl(3, NOW + 6 * DAY, { settled: false }), bbl(4, NOW + 15 * DAY),
        bbl(5, NOW + 5 * DAY, { state: 'postponed' }), bbl(6, NOW + 200 * DAY), { ...bbl(7, NOW + 5 * DAY), id: 'espn:football/nfl:7', league: 'NFL' });
    const n = out => ids(out).map(i => i.split(':').pop());
    const out = await all({}, { roster: () => [{ id: '509668', logo: 'https://a.espncdn.com/i/teamlogos/cricket/500/six.png' }], competitionLogo: () => '/api/logo/bbl' });
    assert.deepEqual(n(out), ['2', '3'], 'not one before the horizon, past 14 days, postponed, or of a competition nobody follows here');
    assert.deepEqual(out.items[0], { id: 'espn:cricket/8044:2', league: 'BBL', start: NOW + 5 * DAY, end: null, status: 'scheduled', freshness: 'unavailable', title: 'Sydney Sixers v Brisbane Heat',
        competitors: [{ name: 'Sydney Sixers', abbreviation: null, logo: '/api/logo/sixpng', homeAway: null }, { name: 'Brisbane Heat', abbreviation: null, logo: null, homeAway: null }],
        venue: { name: 'SCG', city: 'Sydney' }, followed: false, competitionLogo: '/api/logo/bbl', channels: [], source: 'schedule', listed: false });
    assert.equal(out.items[1].timeValid, false, 'a time not settled: the day alone');
    assert.deepEqual(n(await all({ league: 'BBL' })), ['2', '3', '4', '6']);
    assert.deepEqual(n(await all({ league: 'NFL' })), [], 'a competition not followed is not opened by the filter');
    assert.deepEqual(n(await all({ scope: 'following' })), [], 'Following stays teams and people');
    assert.deepEqual(n(await all({}, { fixturesOn: () => false })), []);
    const first = await all({ league: 'BBL', limit: '3' });
    assert.deepEqual([...n(first), ...n(await all({ league: 'BBL', limit: '3', cursor: first.nextCursor }))], ['2', '3', '4', '6'], 'paged');
    assert.deepEqual(asked, []);
});

test('#544: a followed team\'s game is its schedule\'s card, once; when the schedule cannot be read the stored one is still marked as followed', async (t) => {
    t.after(clearSeason);
    const prefs = { spoilerFree: false, sports: [PREFS().sports[0]] };
    store({ id: 'espn:football/nfl:402', league: 'NFL', start: NOW + 4 * DAY, sides: ['Opponent 402', 'New York Jets'] },
        { id: 'espn:football/nfl:900', league: 'NFL', start: NOW + 5 * DAY, sides: ['Buffalo Bills', 'Miami Dolphins'] });
    espnSeam();
    const out = await all({}, { prefs });
    assert.deepEqual(out.items.map(i => [i.id.split(':').pop(), i.followed]), [['401', true], ['402', true], ['900', false], ['405', true]], 'a followed team keeps its whole season');
    assert.equal(out.items[1].competitors[1].homeAway, 'away', 'the schedule\'s own card');
    load('services/sportUpcoming.mts').reset();
    espnSeam({ schedule: () => ({ ok: false, error: 'HTTP 503' }) });
    const down = await all({}, { prefs });
    assert.equal(down.complete, false);
    assert.deepEqual(down.items.map(i => [i.id.split(':').pop(), i.followed, i.followedSides]), [['402', true, [1]], ['900', false, undefined]]);
    assert.deepEqual(ids(await all({ team: 'New York Jets' }, { prefs })), ['espn:football/nfl:402']);
});

test('#544: following Australia keeps other nations\' tours out past the near window too, never an ICC event or another competition', async (t) => {
    t.after(clearSeason);
    espnSeam();
    const tour = (n, sides, competition) => ({ id: `espn:cricket/${n}:${n}`, league: 'Cricket', start: NOW + 5 * DAY + n, sides, competition });
    store(tour(1, ['Australia', 'England'], 'The Ashes'), tour(2, ['India', 'Sri Lanka'], 'Sri Lanka tour of India'), tour(3, ['India', 'Pakistan'], 'ICC Men\'s T20 World Cup'), bbl(4, NOW + 6 * DAY));
    const n = out => ids(out).map(i => i.split(':').pop());
    // cricket's stored roster is who plays in the next three days: Australia is not among them
    const fixtures = load('services/sportsFixtures.mts');
    assert.ok(!fixtures.teamsOf('Cricket').some(t => t.displayName === 'Australia'));
    assert.deepEqual(n(await all({}, { prefs: CRICKET(['Australia']), roster: () => [] })), ['1', '3', '4']);
    assert.deepEqual(n(await all({}, { prefs: CRICKET(['Sydney Sixers']) })), ['1', '2', '3', '4'], 'a club is no nation');
    assert.deepEqual(n(await all()), ['1', '2', '3', '4'], 'no nation followed: every tour');
});

test('#544: a tournament or a race weekend is one calendar card, its days first to last; a followed person\'s calendar stays the only one of its series', async (t) => {
    t.after(clearSeason);
    espnSeam();
    const f1 = (n, start, session, title = 'Qatar Airways Australian Grand Prix') => ({ id: `espn:racing/f1:${n}`, league: 'F1', start, end: start + H, title, session });
    store(f1(1, NOW + 5 * DAY, 'Practice 1'), f1(2, NOW + 6 * DAY, 'Qualifying'), f1(3, NOW + 7 * DAY, 'Race'),
        f1(4, NOW + 71 * H, 'Practice 1', 'Chinese Grand Prix'), f1(5, NOW + 90 * H, 'Race', 'Chinese Grand Prix'),
        { id: 'espn:golf/pga:401811900', league: 'PGA Tour', start: NOW + 8 * DAY, end: NOW + 12 * DAY, title: 'The Sentry' });
    const prefs = teams => ({ spoilerFree: false, sports: [{ sport: 'Motorsport', leagues: ['F1'], teams }, { sport: 'Golf', leagues: ['PGA Tour'], teams: [] }] });
    const out = await all({}, { prefs: prefs([]) });
    assert.deepEqual(out.items.map(i => [i.id, i.title, i.source, i.start, i.end, i.followed]), [
        ['cal:F1:d20261224-australian-grand-prix', 'Australian Grand Prix', 'calendar', NOW + 5 * DAY, NOW + 7 * DAY, false],
        ['cal:PGA Tour:401811900', 'The Sentry', 'calendar', NOW + 8 * DAY, NOW + 11 * DAY, false]], 'a weekend that starts inside the near window is not listed again');
    assert.deepEqual(ids(await all({ league: 'F1' }, { prefs: prefs(['Oscar Piastri']) })), ['cal:F1:600052114', 'cal:F1:d20270312-chinese-grand-prix']);
});

// ---- #544, the independent review's round 1 ------------------------------------------------------------------------------

const seasonOf = (league, sport = league, teams = []) => ({ spoilerFree: false, sports: [{ sport, leagues: [].concat(league), teams }] });
/** One answer of the season store, as ESPN gives it, asked for at `at`. */
function answer(part, json, at) {
    const official = load('services/officialGames.mts');
    load('services/seasonStore.mts').keep(part, json, at, official.nextRead(official.getDb()));
}
const forgetReads = () => load('db/sqlite.mts').getDb().prepare('DELETE FROM sport_season_reads').run();

test('#544 H2: a tennis tournament is listed before its draw, when ESPN gives it no matches and no status', async (t) => {
    t.after(clearSeason); t.after(forgetReads);
    const start = NOW + 6 * DAY;
    answer({ league: 'Grand Slams', source: 'tennis/atp', dates: '202612', also: ['ATP Tour'] }, { events: [
        { id: '7', date: iso(start), endDate: iso(start + 13 * DAY), major: true, name: 'Australian Open' }, { id: '8', date: iso(start + H), endDate: iso(start + 6 * DAY), major: false, name: 'Brisbane International' }] }, NOW);
    const out = await all({}, { prefs: seasonOf(['Grand Slams', 'ATP Tour'], 'Tennis') });
    assert.deepEqual(out.items.map(i => [i.id, i.title, i.source, i.end]), [['cal:Grand Slams:7', 'Australian Open', 'calendar', start + 13 * DAY], ['cal:ATP Tour:8', 'Brisbane International', 'calendar', start + 6 * DAY]]);
});

test('#544 M1: a game ESPN has dropped goes once a second daily read leaves it out, and stays while ESPN is out of reach', async (t) => {
    t.after(clearSeason); t.after(forgetReads);
    const part = { league: 'NFL', source: 'football/nfl', dates: '2026' }, at = NOW - 3 * DAY, prefs = seasonOf('NFL');
    const n = async () => ids(await all({}, { prefs })).map(i => i.split(':').pop());
    answer(part, { events: [nflEvent(10, NOW + 6 * DAY), nflEvent(12, NOW + 8 * DAY)] }, at);
    answer(part, { events: [] }, at + DAY);
    assert.deepEqual(await n(), ['10', '12'], 'one empty answer');
    answer(part, { events: [nflEvent(11, NOW + 7 * DAY), nflEvent(12, NOW + 8 * DAY)] }, NOW);
    assert.deepEqual(await n(), ['11', '12'], 'the same game under its new id alone');
    // the year's end falls in both years' answers: the next one's has not been read since
    answer({ ...part, dates: '2027' }, { events: [nflEvent(13, Date.UTC(2026, 11, 31, 20))] }, at);
    assert.deepEqual(await n(), ['11', '12', '13']);
});

test('#544 M1: a competition with its own feed goes by that feed\'s last good read', async (t) => {
    t.after(clearSeason);
    const official = load('services/officialGames.mts'), db = official.getDb();
    const take = (n, at) => official.take(db, [official.factOf({ id: `aflw:${n}`, league: 'AFLW', start: NOW + 5 * DAY + n, end: null, title: 'Carlton v Collingwood', snapshot: { state: 'scheduled' },
        competitors: ['Carlton', 'Collingwood'].map((name, i) => ({ id: String(i), name, aliases: [name], logo: `/api/logo/${name}` })) }, official.nextRead(db), true)], at);
    take(1, NOW - 3 * DAY); take(2, NOW);
    const out = await all({}, { prefs: seasonOf('AFLW', 'Australian football') });
    assert.deepEqual(ids(out), ['aflw:2']);
    assert.equal(out.items[0].competitors[0].logo, '/api/logo/Carlton', 'the feed\'s own badge');
});

test('#544 M2-M4: motorsport is one card a round, followed only in its driver\'s series; a day alone is never a time; empty bracket places are left out', async (t) => {
    t.after(clearSeason);
    espnSeam();
    const feeds = load('services/sportFeeds.mts');
    const moto = (n, start, session) => ({ id: `motogp:${n}`, league: 'MotoGP', start, title: `Grand Prix of Qatar · ${session}`, session });
    store(moto('a1', NOW + 80 * H, 'Practice'), moto('a2', NOW + 100 * H, 'Sprint'), moto('a3', NOW + 120 * H, 'Race'),
        { id: 'supercars:sydney-500', league: 'Supercars', start: NOW + 6 * DAY, end: NOW + 8 * DAY, title: 'Sydney 500' },
        { id: 'espn:mma/ufc:600', league: 'UFC', start: NOW + 7 * DAY, end: NOW + 7 * DAY + 9 * H, title: 'UFC 330' });
    const leagues = ['F1', 'MotoGP', 'Supercars', 'UFC'];
    const out = await all({}, { prefs: seasonOf(leagues, 'Motorsport', ['Oscar Piastri']), entryLists: () => [{ league: 'F1', players: ['Oscar Piastri'] }] });
    assert.deepEqual(out.items.filter(i => i.league !== 'F1').map(i => [i.title, i.source, i.start, i.end, i.followed]), [
        ['Grand Prix of Qatar', 'calendar', NOW + 80 * H, NOW + 120 * H, false], ['Sydney 500', 'calendar', NOW + 6 * DAY, NOW + 8 * DAY, false], ['UFC 330', 'calendar', NOW + 7 * DAY, null, false]]);
    const rider = await all({ team: 'Jorge Martin' }, { prefs: seasonOf('MotoGP', 'Motorsport', ['Jorge Martin']), entryLists: () => [] });
    assert.deepEqual(rider.items.map(i => i.followed), [true]);

    clearSeason();
    const afl = (id, status, home, away) => ({ id, status, utcStartTime: iso(NOW + 5 * DAY), home: { team: { id: id * 10, name: home } }, away: { team: { id: id * 10 + 1, name: away } } });
    const [set, final] = feeds.aflwGames({ matches: [afl(1, 'SCHEDULED', 'Carlton', 'Collingwood'), afl(2, 'PLACEHOLDER', 'North Melbourne 4th', 'Geelong Cats 3rd')] });
    assert.deepEqual([set.open, final.open], [undefined, true]);
    store({ ...set, sides: ['Carlton', 'Collingwood'], settled: !set.open }, { ...final, sides: ['North Melbourne 4th', 'Geelong Cats 3rd'], settled: !final.open },
        { id: 'espn:football/nfl:1', league: 'NFL', start: NOW + 5 * DAY, sides: ['TBD', 'TBD'] }, { id: 'espn:football/nfl:2', league: 'NFL', start: NOW + 5 * DAY, sides: ['Buffalo Bills', 'TBD'] });
    const teams = await all({}, { prefs: seasonOf(['AFLW', 'NFL'], 'Australian football') });
    assert.deepEqual(teams.items.map(i => [i.id, i.timeValid]), [['aflw:1', undefined], ['aflw:2', false], ['espn:football/nfl:2', undefined]]);
});

test('#544 L1, L2: months stored without a series name are read again after an upgrade; an unread followed calendar is not stood in for under other ids', async (t) => {
    t.after(clearSeason); t.after(forgetReads);
    const db = load('db/sqlite.mts').getDb(), season = load('services/seasonStore.mts');
    const due = () => db.prepare("SELECT league FROM sport_season_reads WHERE read_at = 0").all().map(r => r.league);
    for (const l of ['Cricket', 'BBL']) db.prepare('INSERT INTO sport_season_reads (league, source, dates, read_at) VALUES (?, ?, ?, ?)').run(l, 'cricket/scorepanel', '202612', NOW);
    store({ id: 'espn:cricket/1:1', league: 'Cricket', start: NOW + 5 * DAY, sides: ['India', 'Pakistan'], competition: null }, bbl(1, NOW + 5 * DAY));
    season.rereadUnnamed();
    assert.deepEqual(due(), [], 'a series ESPN gives no name is read already');
    store({ id: 'espn:cricket/1:2', league: 'Cricket', start: NOW + 5 * DAY, sides: ['India', 'Pakistan'] });
    season.rereadUnnamed();
    assert.deepEqual(due(), ['Cricket']);

    clearSeason();
    espnSeam({ scoreboard: () => ({ ok: false, error: 'HTTP 503' }) });
    store({ id: 'espn:racing/nascar-premier:5', league: 'NASCAR', start: NOW + 5 * DAY, title: 'Daytona 500' });
    const out = await all({}, { prefs: seasonOf('NASCAR', 'Motorsport', ['Kyle Larson']) });
    assert.deepEqual([ids(out), out.complete], [[], false]);
});
