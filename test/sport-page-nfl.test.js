const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// #21 (0376, C-Q): the NFL page's data from ESPN's free NFL feeds, as captured on 31 Oct 2026 08:42 (Melbourne): week 8
// of the 2026 regular season (Thursday's Panthers at Packers final, the rest to come; Saints, Giants, 49ers and Texans
// on a bye), week 7's finals, and the eight divisions. The old code has no NFL page.
const nfl = require('../server/services/sportPageNFL.mts');
const fixture = (name) => JSON.parse(JSON.stringify(require(path.join(__dirname, 'fixtures/espn/nfl', name))));
const NOW = Date.parse('2026-10-30T21:42:00Z');
let asked;

function stub(overrides = {}) {
    asked = [];
    nfl.fetcher.get = async (url) => {
        asked.push(url);
        for (const [re, answer] of Object.entries(overrides)) if (new RegExp(re).test(url)) return typeof answer === 'function' ? answer(url) : answer;
        if (/standings/.test(url)) return { ok: true, json: fixture('standings.json') };
        if (/week=7/.test(url)) return { ok: true, json: fixture('scoreboard-week7.json') };
        if (/scoreboard$/.test(url)) return { ok: true, json: fixture('scoreboard-week8.json') };
        return { ok: false, error: 'unexpected' };
    };
}
beforeEach(() => { nfl.reset(); stub(); });

test('the page opens on the current week, after the one before it: week 7 finals, then week 8 with its byes', async () => {
    const p = await nfl.build(NOW);
    assert.equal(p.available, true);
    assert.deepEqual(p.season, { year: 2026, type: 'regular' });
    assert.deepEqual(p.weeks.map(w => [w.label, w.current, w.games.length]), [['Week 7', false, 14], ['Week 8', true, 14]]);
    assert.ok(asked.some(u => /seasontype=2&week=7&dates=2026$/.test(u)), 'the previous week by number and season');
    const [w7, w8] = p.weeks;
    assert.deepEqual(w8.byes.sort(), ['HOU', 'NO', 'NYG', 'SF']);
    const thursday = w8.games[0];
    assert.deepEqual([thursday.away.abbr, thursday.away.score, thursday.home.abbr, thursday.home.score, thursday.status, thursday.detail],
        ['CAR', 19, 'GB', 27, 'done', 'Final']);
    assert.equal(thursday.home.record, '5-3');
    assert.deepEqual(thursday.broadcasts, ['Prime Video']);
    const next = w8.games[1];
    assert.equal(next.status, 'scheduled');
    assert.equal(next.detail, null);
    assert.equal(next.home.score, 0, 'ESPN sends 0 before kick-off; the page shows the time instead');
    assert.ok(w8.games.every((g, i, a) => !i || a[i - 1].start <= g.start), 'kick-off order');
    assert.ok(w7.games.every(g => g.status === 'done'));
    assert.equal(w7.games.find(g => g.away.abbr === 'NYG').detail, 'Final · OT', 'ESPN\'s "Final/OT"');
    assert.deepEqual(p.teams.GB, { abbr: 'GB', name: 'Packers', full: 'Green Bay Packers', location: 'Green Bay', color: '204E32',
        logo: 'https://a.espncdn.com/i/teamlogos/nfl/500/scoreboard/gb.png' });
    assert.equal(Object.keys(p.teams).length, 32, 'every team, from the games and the standings');
});

test('standings: eight divisions of four, with records, seeds, streaks and points', async () => {
    const p = await nfl.build(NOW);
    const divs = p.standings.divisions;
    assert.deepEqual(divs.map(d => `${d.conference} ${d.name}`), ['AFC AFC East', 'AFC AFC North', 'AFC AFC South', 'AFC AFC West',
        'NFC NFC East', 'NFC NFC North', 'NFC NFC South', 'NFC NFC West']);
    assert.ok(divs.every(d => d.teams.length === 4));
    const buf = divs[0].teams.find(t => t.abbr === 'BUF');
    assert.deepEqual(buf, { abbr: 'BUF', wins: 5, losses: 1, ties: 0, record: '5-1', seed: 2, streak: 'W2', pointsFor: 197, pointsAgainst: 171 });
    const seeds = divs.filter(d => d.conference === 'AFC').flatMap(d => d.teams.map(t => t.seed)).sort((a, b) => a - b);
    assert.deepEqual(seeds, Array.from({ length: 16 }, (_, i) => i + 1), 'each conference seeded 1-16');
});

test('a live game carries the quarter and clock, and down and distance with who has the ball', () => {
    const json = fixture('scoreboard-week8.json');
    const ev = json.events[0];
    const c = ev.competitions[0];
    c.status = { displayClock: '5:54', period: 1, type: { state: 'in', name: 'STATUS_IN_PROGRESS', shortDetail: '5:54 - 1st' } };
    const car = c.competitors.find(x => x.team.abbreviation === 'CAR');
    car.score = '3'; c.competitors.find(x => x.team.abbreviation === 'GB').score = '0';
    c.situation = { downDistanceText: '3rd & 8 at CAR 12', possession: car.id, isRedZone: true };
    const g = nfl.gameOf(ev, new Map(), (u) => u);
    assert.deepEqual([g.status, g.detail, g.away.score, g.home.score], ['live', 'Q1 5:54', 3, 0]);
    assert.deepEqual(g.situation, { downDistance: '3rd & 8 at CAR 12', possession: 'CAR', redZone: true });
    c.status = { displayClock: '0:00', period: 2, type: { state: 'in', shortDetail: 'Halftime' } };
    assert.equal(nfl.gameOf(ev, new Map(), (u) => u).detail, 'Halftime');
});

test('a game gets the channels of the NFL event naming both teams around its kick-off', async () => {
    const p = await nfl.build(NOW);
    const teams = new Map(Object.entries(p.teams));
    const games = p.weeks[1].games;
    const ravens = games.find(g => g.away.abbr === 'BAL');
    const fox = { sourceId: 8, id: 'pos_7', name: 'Fox Sports 505', start: ravens.start - 1800e3, end: ravens.start + 4 * 3600e3 };
    const events = [
        { league: 'NFL', kind: 'event', title: 'NFL: Baltimore Ravens at Buffalo Bills', start: ravens.start - 1800e3, end: ravens.start + 12600e3, channels: [fox] },
        { league: 'NFL', kind: 'event', title: 'NFL: Tennessee Titans at Cincinnati Bengals', start: ravens.start - 1800e3, end: ravens.start + 12600e3,
            channels: [{ sourceId: 8, id: 'pos_9', name: 'ESPN' }] },
        { league: 'NFL', kind: 'replay', title: 'NFL: Ravens v Bills (replay)', start: ravens.start, end: ravens.start + 1, channels: [{ sourceId: 8, id: 'x' }] },
        { league: 'NFL', kind: 'event', title: 'NFL: Ravens at Bills', start: ravens.start + 7 * 86400e3, end: ravens.start + 7 * 86400e3 + 1, channels: [{ sourceId: 8, id: 'y' }] }
    ];
    const map = nfl.channelsForGames(games, events, teams);
    assert.deepEqual(map.get(ravens.id), [fox], 'by nickname or city, the replay and a game a week later left out');
    assert.deepEqual(map.get(games.find(g => g.away.abbr === 'TEN').id).map(c => c.name), ['ESPN']);
    assert.equal(map.get(games.find(g => g.away.abbr === 'ARI').id), undefined, 'not in the guide yet');
});

test('page(): kept, then refreshed once stale (2 min with a game on); channels per request; ESPN down is not available', async () => {
    let calls = 0;
    const deps = { channelsFor: async (games) => { calls++; return new Map([[games[0].id, [{ sourceId: 1, id: 'a' }]]]); } };
    const first = await nfl.page(NOW, deps);
    assert.deepEqual(first.weeks[0].games[0].channels, [{ sourceId: 1, id: 'a' }]);
    assert.ok(first.weeks[0].games.slice(1).every(g => Array.isArray(g.channels) && !g.channels.length));
    const n = asked.length;
    await nfl.page(NOW + 30 * 60e3, deps);
    assert.equal(asked.length, n, 'within the hour: no ESPN request (no game is on or due within 12 h of 08:42)');
    assert.equal(calls, 2, 'channels are attached to each request');
    assert.equal(nfl.ttlOf({ weeks: [{ games: [{ status: 'live', start: NOW }] }] }, NOW), 2 * 60e3);

    nfl.reset();
    stub({ scoreboard$: { ok: false, error: 'HTTP 503' } });
    assert.deepEqual(await nfl.page(NOW), { available: false });
});

// #183: on 0379 a city was a team identity, so "Los Angeles Rams vs Seattle Seahawks" also matched a Chargers game in
// the same slot, and one "Los Angeles" mention satisfied both sides of Rams v Chargers.
test('#183: a city two teams share names neither; an event naming another team does not match', async () => {
    const p = await nfl.build(NOW);
    const teams = new Map(Object.entries(p.teams));
    const at = Date.parse('2026-11-08T21:05:00Z');
    const game = (id, away, home) => ({ id, start: at, away: { abbr: away }, home: { abbr: home } });
    const ev = (title, id) => ({ league: 'NFL', kind: 'event', title, start: at - 1800e3, end: at + 12600e3, channels: [{ sourceId: 8, id }] });
    const games = [game('a', 'SEA', 'LAR'), game('b', 'KC', 'LAC'), game('c', 'NYJ', 'NYG')];
    let map = nfl.channelsForGames(games, [ev('NFL: Seattle Seahawks at Los Angeles Rams', 'rams')], teams);
    assert.deepEqual(map.get('a').map(c => c.id), ['rams']);
    assert.equal(map.get('b'), undefined, 'the Chargers game is not "Los Angeles"');
    map = nfl.channelsForGames(games, [ev('NFL: New York Jets at New York Giants', 'derby')], teams);
    assert.deepEqual(map.get('c').map(c => c.id), ['derby'], 'by nickname');
    map = nfl.channelsForGames([game('d', 'LAC', 'LAR')], [ev('NFL Live: Los Angeles', 'x')], teams);
    assert.equal(map.get('d'), undefined, 'a bare shared city names no team');
    map = nfl.channelsForGames(games, [ev('NFL: Chiefs v Chargers', 'kc'), ev('Rams Preview Show', 'show')], teams);
    assert.deepEqual(map.get('b').map(c => c.id), ['kc']);
    // Mark, 22 Dec: both teams must be named, on every page (this pinned the page's old one-team fallback: ['show'])
    assert.equal(map.get('a'), undefined, 'one team is not the game, though the only such event around');
    map = nfl.channelsForGames(games, [ev('NFL: Seahawks at Rams, then Chiefs', 'mix')], teams);
    assert.equal(map.get('a'), undefined, 'an event that names a team outside the game is not this game');
    map = nfl.channelsForGames([game('a', 'SEA', 'LAR')], [ev('NFL: Seahawks at Rams, then Chiefs', 'mix')], teams);
    assert.equal(map.get('a'), undefined, 'nor when that team has no game on the page (a bye)');
});

// #191 (0386, Codex round 1): the overrun rule trusts the page's `live` only while its ESPN answer is fresh. A cached
// live game whose refreshes fail must not keep renewing its ended channels: within 15 min of the last good answer it is
// still extended, past that its ended airing is gone.
test('#191: a cached live game keeps an overrun channel only while the last good ESPN answer is at most 15 min old', async () => {
    const live = fixture('scoreboard-week8.json');
    for (const e of live.events) e.competitions[0].status.type = { ...e.competitions[0].status.type, state: 'in', completed: false };
    stub({ scoreboard$: { ok: true, json: live } });
    const g = (await nfl.build(NOW)).weeks[1].games[1];
    assert.equal(g.status, 'live');
    nfl.reset();
    const teams = (await nfl.build(NOW)).teams;
    nfl.reset();
    const at = g.start + 3 * 3600e3; // the game is on past its 2.5 h slot
    const ended = { league: 'NFL', kind: 'event', title: `NFL: ${teams[g.away.abbr].full} at ${teams[g.home.abbr].full}`,
        start: g.start - 15 * 60e3, end: g.start + 2.5 * 3600e3, channels: [{ sourceId: 1, id: 'fox', start: g.start - 15 * 60e3, end: g.start + 2.5 * 3600e3 }] };
    const deps = (now) => ({ channelsFor: async (games, t, observedAt) =>
        nfl.channelsForGames(games, [ended], new Map(Object.entries(t)), { now, observedAt }) });
    const channelsAt = async (now) => (await nfl.page(now, deps(now))).weeks[1].games.find(x => x.id === g.id).channels;
    assert.deepEqual((await channelsAt(at)).map(c => [c.id, c.end, c.overrun]), [['fox', at + 10 * 60e3, true]], 'fresh: extended');
    stub({ scoreboard$: { ok: false, error: 'HTTP 503' } }); // every refresh from here fails; the old answer is served
    const later = at + 14 * 60e3;
    assert.deepEqual((await channelsAt(later)).map(c => [c.id, c.end, c.overrun]), [['fox', later + 10 * 60e3, true]], 'within 15 min');
    await new Promise(resolve => setImmediate(resolve)); // let the failed refresh settle
    assert.deepEqual(await channelsAt(at + 16 * 60e3), [], 'the cached live status is too old to keep renewing Watch');
});

// #343: a finished game lost its score on the NFL page when the collector's snapshot for it had none (its page text was not
// all digits): the null overrode the score ESPN's own page read had. A final cannot change, so the known score stays.
test('#343: a final the collector holds with no score keeps the score ESPN\'s page read has; a live one is the collector\'s', async () => {
    const plain = await nfl.page(NOW, {});
    const thursday = plain.weeks[1].games[0];
    assert.equal(thursday.status, 'done');
    const snap = (key, scores) => ({ snapshot: { espn: { key, sides: ['home', 'away'], detail: 'Final' }, scores } });
    const withNull = await nfl.page(NOW, { state: () => snap('finished', null) });
    const g = withNull.weeks[1].games[0];
    assert.equal(g.status, 'done');
    assert.deepEqual([g.away.score, g.home.score], [thursday.away.score, thursday.home.score], 'not blanked');
    assert.equal(typeof g.home.score, 'number');
    const sideless = await nfl.page(NOW, { state: () => ({ snapshot: { espn: { key: 'finished', detail: 'Final' }, scores: ['1', '2'] } }) });
    assert.equal(sideless.weeks[1].games[0].home.score, thursday.home.score, 'a snapshot without sides says nothing about scores');
    const collected = await nfl.page(NOW, { state: () => snap('finished', ['30', '10']) });
    assert.deepEqual([collected.weeks[1].games[0].home.score, collected.weeks[1].games[0].away.score], [30, 10], 'a collected score still wins');
});

test('#377: each conference by playoff seed, 1 to 16, with records and win percentage; the followed team marked and its conference the focus', async () => {
    const p = await nfl.page(NOW, {});
    const [afc, nfc] = p.standings.conferences;
    assert.deepEqual([afc.name, nfc.name], ['AFC', 'NFC']);
    assert.deepEqual(afc.teams.map(t => t.seed), Array.from({ length: 16 }, (_, i) => i + 1));
    assert.deepEqual(nfc.teams.map(t => t.seed), Array.from({ length: 16 }, (_, i) => i + 1));
    const buf = afc.teams.find(t => t.abbr === 'BUF');
    assert.deepEqual(buf, { abbr: 'BUF', name: 'Bills', wins: 5, losses: 1, ties: 0, pct: 0.833, seed: 2, followed: false });
    assert.equal(p.standings.focus, 'NFC', 'no followed team: NFC');
    assert.equal(p.standings.divisions.length, 8, 'the divisions are still sent');
    const mine = nfl.withFocus(p, ['buffalo bills']);
    assert.equal(mine.standings.focus, 'AFC');
    assert.deepEqual(mine.standings.conferences.flatMap(c => c.teams.filter(t => t.followed).map(t => t.abbr)), ['BUF']);
    assert.equal(nfl.withFocus(p, ['GB']).standings.focus, 'NFC');
    assert.equal(p.standings.conferences[0].teams.find(t => t.abbr === 'BUF').followed, false, 'the shared page is not changed');
});
