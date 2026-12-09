const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// #377 (round 50, C-AA): the sport pages' 5-chip period strip, its counts and ?period=, from the ESPN captures the page
// tests use (31 Oct 2026). The old pages have no `periods`.
const periods = require('../server/services/sportPeriods');
const lp = require('../server/services/sportPageLeague');
const nfl = require('../server/services/sportPageNFL');
const league = (name) => JSON.parse(JSON.stringify(require(path.join(__dirname, 'fixtures/espn/league', `${name}.json`))));
const nflFixture = (name) => JSON.parse(JSON.stringify(require(path.join(__dirname, 'fixtures/espn/nfl', `${name}.json`))));
const NOW = Date.parse('2026-10-31T07:40:00Z'); // 18:40 in Melbourne
const NFL_NOW = Date.parse('2026-10-30T21:42:00Z');
const H = 3600e3;
let asked;

const ROUTES = [
    [/afl\/scoreboard$/, () => league('afl-scoreboard')], [/afl\/scoreboard\?seasontype=3&week=4&dates=2026$/, () => league('afl-week4')],
    [/afl\/scoreboard\?seasontype=3&week=2&dates=2026$/, () => { const j = league('afl-week4'); for (const e of j.events) e.week = { number: 2 }; return j; }],
    [/afl\/standings$/, () => league('afl-standings')],
    [/eng\.1\/scoreboard$/, () => league('epl-scoreboard')], [/eng\.1\/scoreboard\?dates=(20261029|20261030|20261101)&limit=100$/, (m) => league(`epl-${m[1]}`)],
    [/eng\.1\/scoreboard\?dates=20261107&limit=100$/, () => league('epl-20261101')], [/eng\.1\/standings$/, () => league('epl-standings')],
    [/nfl\/standings/, () => nflFixture('standings')], [/nfl\/scoreboard\?seasontype=2&week=7&dates=2026$/, () => nflFixture('scoreboard-week7')],
    [/nfl\/scoreboard\?seasontype=2&week=10&dates=2026$/, () => nflFixture('scoreboard-week7')], [/nfl\/scoreboard$/, () => nflFixture('scoreboard-week8')]
];
const get = async (url) => {
    asked.push(url);
    for (const [re, answer] of ROUTES) { const m = re.exec(url); if (m) return { ok: true, json: answer(m) }; }
    return { ok: false, error: 'HTTP 400' };
};
beforeEach(() => { asked = []; lp.reset(); nfl.reset(); lp.fetcher.get = get; nfl.fetcher.get = get; process.env.TZ = 'Australia/Melbourne'; });

test('the window: the selected period with two either side, shifted at the season\'s ends; at most 5', () => {
    const all = Array.from({ length: 9 }, (_, i) => periods.period({ key: `k${i}`, label: `P${i}`, state: 'upcoming' }));
    const keys = (key) => periods.strip(all, key).map(p => `${p.key}${p.selected ? '*' : ''}`);
    assert.deepEqual(keys('k4'), ['k2', 'k3', 'k4*', 'k5', 'k6']);
    assert.deepEqual(keys('k0'), ['k0*', 'k1', 'k2', 'k3', 'k4']);
    assert.deepEqual(keys('k8'), ['k4', 'k5', 'k6', 'k7', 'k8*']);
    assert.deepEqual(periods.strip(all.slice(0, 3), 'k1').map(p => p.key), ['k0', 'k1', 'k2']);
    assert.deepEqual(periods.countsOf([{ s: 'live' }, { s: 'done' }, { s: 'pre' }, { s: 'pre' }], x => x.s === 'live', x => x.s === 'done'),
        { live: 1, finished: 1, toCome: 2 });
});

test('league (AFL, rounds): the strip ends at the Grand Final, selected, with its counts; the season over: offSeason', async () => {
    const p = await lp.page('AFL', NOW, {});
    assert.deepEqual(p.periods.map(x => [x.key, x.label, x.state, x.selected]), [['3:1', 'Wildcard Finals', 'finished', false],
        ['3:2', 'Qualifying & Elimination Finals', 'finished', false], ['3:3', 'Semi Finals', 'finished', false],
        ['3:4', 'Preliminary Finals', 'finished', false], ['3:5', 'Grand Final', 'finished', true]]);
    assert.deepEqual(Object.keys(p.periods[0]), ['key', 'label', 'sub', 'state', 'live', 'start', 'end', 'selected']);
    assert.equal(p.periods[4].start, Date.parse('2026-09-23T07:00Z'), 'ESPN\'s calendar dates');
    assert.deepEqual(p.counts, { live: 0, finished: 1, toCome: 0 });
    assert.deepEqual(p.offSeason, { startsAt: null, label: null });
    assert.equal(asked.filter(u => /scoreboard/.test(u)).length, 2, 'no more than the page asked for before');
});

test('league ?period=: a round the page does not hold is fetched alone, once, and selected; an unknown key changes nothing', async () => {
    const before = asked.length;
    const p = await lp.page('AFL', NOW, { period: '3:2' });
    const extra = asked.slice(before).filter(u => /week=2&/.test(u));
    assert.equal(extra.length, 1, 'one request for the period');
    assert.equal(asked.filter(u => /scoreboard/.test(u)).length, 3, 'the page\'s two and the period');
    assert.deepEqual(p.periods.map(x => `${x.key}${x.selected ? '*' : ''}`), ['2:24', '3:1', '3:2*', '3:3', '3:4']);
    const round = p.rounds.find(r => r.key === '3:2');
    assert.equal(round.games.length, 2);
    assert.deepEqual(p.counts, { live: 0, finished: 2, toCome: 0 });
    assert.deepEqual(p.rounds.map(r => r.key), ['3:2', '3:4', '3:5'], 'in calendar order');
    await lp.page('AFL', NOW + 1000, { period: '3:2' });
    assert.equal(asked.filter(u => /week=2&/.test(u)).length, 1, 'kept: not fetched again');
    const n = asked.length;
    const same = await lp.page('AFL', NOW, { period: '9:99' });
    assert.equal(asked.length, n);
    assert.equal(same.periods.find(x => x.selected).key, '3:5');
    // a round the page holds is selected without a request
    const held = await lp.page('AFL', NOW, { period: '3:4' });
    assert.equal(asked.length, n);
    assert.equal(held.periods.find(x => x.selected).key, '3:4');
    assert.deepEqual(held.counts, { live: 0, finished: 2, toCome: 0 });
});

test('league (EPL, days): today between ESPN\'s calendar game days; ?period= of a later day is one request', async () => {
    const p = await lp.page('EPL', NOW, {});
    assert.deepEqual(p.periods.map(x => [x.key, x.label, x.state, x.selected]), [['20261024', 'Sat 24 Oct', 'finished', false],
        ['20261025', 'Sun 25 Oct', 'finished', false], ['2026-10-31', 'Today', 'upcoming', true],
        ['20261101', 'Sun 1 Nov', 'upcoming', false], ['20261102', 'Mon 2 Nov', 'upcoming', false]]);
    assert.deepEqual(p.counts, { live: 0, finished: 0, toCome: 1 });
    assert.equal(p.offSeason, null);
    const n = asked.length;
    const later = await lp.page('EPL', NOW, { period: '20261107' });
    assert.deepEqual(asked.slice(n).map(u => /dates=(\d+)/.exec(u)?.[1]), ['20261107']);
    assert.equal(later.periods.find(x => x.selected).key, '20261107');
    assert.ok(later.rounds.find(r => r.key === '20261107').games.length > 0);
});

test('NFL: weeks 6-10 around week 8 with its counts; ?period= fetches that week alone', async () => {
    const p = await nfl.page(NFL_NOW, {});
    assert.deepEqual(p.periods.map(x => `${x.label}${x.selected ? '*' : ''}:${x.state}`),
        ['Week 6:finished', 'Week 7:finished', 'Week 8*:upcoming', 'Week 9:upcoming', 'Week 10:upcoming']);
    assert.deepEqual(p.weeks.map(w => w.key), ['2:7', '2:8']);
    const w8 = p.weeks[1].games;
    assert.deepEqual(p.counts, { live: 0, finished: w8.filter(g => g.status === 'done').length, toCome: w8.filter(g => g.status === 'scheduled').length });
    assert.equal(p.offSeason, null);
    assert.ok(!('strip' in p), 'the cache\'s own note stays out of the answer');
    const n = asked.length;
    const w10 = await nfl.page(NFL_NOW, { period: '2:10' });
    assert.deepEqual(asked.slice(n), ['https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=2&week=10&dates=2026']);
    assert.deepEqual(w10.weeks.map(w => w.key), ['2:7', '2:8', '2:10']);
    assert.equal(w10.periods.find(x => x.selected).key, '2:10');
    assert.deepEqual(w10.periods.map(x => x.label), ['Week 8', 'Week 9', 'Week 10', 'Week 11', 'Week 12']);
});

test('F1 sessions, cricket Test days, tennis rounds, golf R1-R4 and UFC card parts', () => {
    const now = Date.parse('2026-12-09T01:00:00Z');
    const f1 = periods.f1Strip({ weekend: { sessions: [['practice 1', 'done'], ['practice 2', 'done'], ['practice 3', 'done'], ['qualifying', 'live'], ['race', 'scheduled']]
        .map(([id, status], i) => ({ id, name: id, status, start: now - (4 - i) * 24 * H, end: now - (4 - i) * 24 * H + H })) } });
    assert.deepEqual(f1.periods.map(p => `${p.label}${p.selected ? '*' : ''}:${p.state}`), ['FP1:finished', 'FP2:finished', 'FP3:finished', 'Qualifying*:live', 'Race:upcoming']);
    assert.deepEqual(f1.counts, { live: 1, finished: 0, toCome: 0 });

    const test5 = periods.cricketStrip({ lead: { days: [1, 2, 3, 4, 5].map(n => ({ number: n, date: now + n * 24 * H, state: n < 3 ? 'done' : n === 3 ? 'live' : 'later' })) } });
    assert.deepEqual(test5.periods.map(p => `${p.label}${p.selected ? '*' : ''}`), ['Day 1', 'Day 2', 'Day 3*', 'Day 4', 'Day 5']);
    const series = periods.cricketStrip({ lead: { days: [{ number: 1, date: now, state: 'next' }] }, series: { matches: [
        { id: 'a', label: '1st T20I', status: 'done' }, { id: 'b', label: '2nd T20I', status: 'scheduled', current: true }, { id: 'c', label: '3rd T20I', status: 'scheduled' }] } });
    assert.deepEqual(series.periods.map(p => `${p.label}${p.selected ? '*' : ''}`), ['1st T20I', '2nd T20I*', '3rd T20I']);

    const match = (id, round, status) => ({ id, draw: "Men's Singles", round, status, start: now });
    const tennis = periods.eventsStrip({ events: [{ id: 'e1', status: 'live', followed: [], matches: [match('q', 'Qualifying 1', 'finished'),
        match('1', 'Round 1', 'finished'), match('2', 'Quarterfinal', 'finished'), match('3', 'Semifinal', 'live'), match('4', 'Semifinal', 'scheduled'), match('5', 'Final', 'scheduled')],
    draws: [{ name: "Men's Singles", rounds: [{ name: 'Qualifying 1' }, { name: 'Round 1' }, { name: 'Quarterfinal' }, { name: 'Semifinal' }, { name: 'Final' }] }] }] });
    assert.equal(tennis.periodEvent, 'e1');
    assert.deepEqual(tennis.periods.map(p => `${p.label}${p.selected ? '*' : ''}:${p.state}:${p.live}`), ['Round 1:finished:0', 'Quarters:finished:0', 'Semis*:live:1', 'Final:upcoming:0']);
    assert.deepEqual(tennis.counts, { live: 1, finished: 0, toCome: 1 });

    const row = (r) => ({ name: 'x', rounds: r, status: null });
    const golf = periods.eventsStrip({ events: [{ id: 'g', status: 'live', followed: [], round: 3, start: now, end: now + 4 * 24 * H,
        leaderboard: [row([70, 70, 68, null]), row([70, 71, null, null]), { name: 'cut', rounds: [75, 76, null, null], status: 'cut' }] }] });
    assert.deepEqual(golf.periods.map(p => `${p.label}${p.selected ? '*' : ''}:${p.state}`), ['R1:finished', 'R2:finished', 'R3*:live', 'R4:upcoming']);
    assert.deepEqual(golf.counts, { live: 1, finished: 1, toCome: 0 });

    const bout = (part, status) => ({ part, status, start: now });
    const ufc = periods.eventsStrip({ events: [{ id: 'u', status: 'live', followed: [], bouts: [bout('early', 'finished'), bout('prelims', 'finished'),
        bout('prelims', 'live'), bout('main', 'scheduled'), bout('main', 'scheduled')] }] });
    assert.deepEqual(ufc.periods.map(p => `${p.label}${p.selected ? '*' : ''}:${p.state}`), ['Early prelims:finished', 'Prelims*:live', 'Main card:upcoming']);
    assert.deepEqual(ufc.counts, { live: 1, finished: 1, toCome: 0 });
});
