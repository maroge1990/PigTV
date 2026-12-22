const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// #377 (round 50, C-AA): the sport pages' 5-chip period strip, its counts and ?period=, from the ESPN captures the page
// tests use (31 Oct 2026). The old pages have no `periods`.
const periods = require('../server/services/sportPeriods.mts');
const lp = require('../server/services/sportPageLeague.mts');
const nfl = require('../server/services/sportPageNFL.mts');
const league = (name) => JSON.parse(JSON.stringify(require(path.join(__dirname, 'fixtures/espn/league', `${name}.json`))));
const nflFixture = (name) => JSON.parse(JSON.stringify(require(path.join(__dirname, 'fixtures/espn/nfl', `${name}.json`))));
const NOW = Date.parse('2026-10-31T07:40:00Z'); // 18:40 in Melbourne
const NFL_NOW = Date.parse('2026-10-30T21:42:00Z');
const H = 3600e3;
let asked;

const ROUTES = [
    [/afl\/scoreboard$/, () => league('afl-scoreboard')], [/afl\/scoreboard\?seasontype=3&week=4&dates=2026$/, () => league('afl-week4')],
    [/afl\/scoreboard\?seasontype=3&week=2&dates=2026$/, () => { const j = league('afl-week4'); for (const e of j.events) { e.week = { number: 2 }; e.id = `2${e.id}`; e.competitions[0].id = `2${e.competitions[0].id}`; } return j; }],
    [/afl\/standings$/, () => league('afl-standings')],
    [/eng\.1\/scoreboard$/, () => league('epl-scoreboard')], [/eng\.1\/scoreboard\?dates=(20261029|20261030|20261101)&limit=100$/, (m) => league(`epl-${m[1]}`)],
    [/eng\.1\/scoreboard\?dates=20261107&limit=100$/, () => league('epl-20261101')], [/eng\.1\/standings$/, () => league('epl-standings')],
    [/nba\/scoreboard$/, () => league('nba-scoreboard')], [/nba\/scoreboard\?dates=(20261029|20261031|20261101)&limit=100$/, (m) => league(`nba-${m[1]}`)],
    [/nba\/standings$/, () => league('nba-standings')],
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
    assert.deepEqual(p.rounds.map(r => r.key), ['3:2', '3:4'], 'in calendar order; only the rounds on the strip (0936)');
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

const MELBOURNE = 'Australia/Melbourne';
const localDay = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: MELBOURNE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);

test('league (EPL, days): every chip a Melbourne date; Saturday 3 pm London is on the Sunday chip, selected without a request', async () => {
    const p = await lp.page('EPL', NOW, {});
    assert.deepEqual(p.periods.map(x => [x.key, x.label, x.state, x.selected]), [['2026-10-25', 'Sun 25 Oct', 'finished', false],
        ['2026-10-26', 'Mon 26 Oct', 'finished', false], ['2026-10-31', 'Today', 'upcoming', true],
        ['2026-11-01', 'Tomorrow', 'upcoming', false], ['2026-11-02', 'Mon 2 Nov', 'upcoming', false]]);
    assert.deepEqual(p.counts, { live: 0, finished: 0, toCome: 1 });
    assert.equal(p.offSeason, null);
    // the 15:00 London kick-offs of Saturday 31 Oct are 02:00 Sunday 1 Nov in Melbourne: the Sunday chip's
    const n = asked.length;
    for (const key of ['2026-11-01', '20261101']) {
        const sunday = await lp.page('EPL', NOW, { period: key });
        assert.equal(asked.length, n, 'already fetched with the page: no request');
        assert.equal(sunday.periods.find(x => x.selected).key, '2026-11-01');
        const games = sunday.rounds.find(r => r.key === '2026-11-01').games;
        assert.ok(games.some(g => g.start === Date.parse('2026-10-31T15:00:00Z')), 'a 3 pm London kick-off');
        assert.ok(games.every(g => localDay(g.start) === '2026-11-01'));
        assert.deepEqual(sunday.counts, { live: 0, finished: 0, toCome: games.length });
    }
});

test('league (days) ?period= of a Melbourne date not fetched asks for the ESPN (US) days covering it, and keeps only its games', async () => {
    await lp.page('EPL', NOW, {});
    const n = asked.length;
    const p = await lp.page('EPL', NOW, { period: '2026-11-08' });
    assert.deepEqual(asked.slice(n).map(u => /dates=(\d+)/.exec(u)?.[1]), ['20261107', '20261108'],
        'Melbourne\'s Sunday 8 Nov runs from 08:00 Saturday to 08:00 Sunday in New York');
    assert.equal(p.periods.find(x => x.selected).key, '2026-11-08');
    assert.ok(p.rounds.find(r => r.key === '2026-11-08').games.every(g => localDay(g.start) === '2026-11-08'));
});

test('every game in a league or NFL answer is on exactly one chip of its strip (default and ?period=)', async () => {
    const answers = [await lp.page('AFL', NOW, {}), await lp.page('AFL', NOW, { period: '3:2' }), await lp.page('EPL', NOW, {}),
        await lp.page('EPL', NOW, { period: '2026-11-01' }), await lp.page('EPL', NOW, { period: '2026-11-08' }),
        await lp.page('NBA', NOW, {}), await lp.page('NBA', NOW, { period: '2026-11-01' })];
    for (const a of answers) {
        const keys = a.periods.map(p => p.key);
        assert.equal(new Set(keys).size, keys.length);
        for (const r of a.rounds) {
            assert.equal(keys.filter(k => k === r.key).length, 1, `${a.league} ${r.key} on the strip once`);
            if (/^\d{4}-\d{2}-\d{2}$/.test(r.key)) for (const g of r.games) assert.equal(localDay(g.start), r.key, `${a.league} ${g.id} on its Melbourne date`);
        }
        const ids = a.rounds.flatMap(r => r.games.map(g => g.id));
        assert.equal(new Set(ids).size, ids.length, 'no game twice');
    }
    for (const w of [await nfl.page(NFL_NOW, {}), await nfl.page(NFL_NOW, { period: '2:10' })]) {
        const keys = w.periods.map(p => p.key);
        for (const week of w.weeks) assert.equal(keys.filter(k => k === week.key).length, 1, `NFL ${week.key}`);
    }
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
    assert.deepEqual(w10.weeks.map(w => w.key), ['2:8', '2:10'], 'only the weeks on the strip (0936)');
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
    assert.deepEqual(tennis.periods.map(p => `${p.label}${p.selected ? '*' : ''}:${p.state}:${p.live}`), ['Qualifying 1:finished:0', 'Round 1:finished:0', 'Quarters:finished:0', 'Semis*:live:1', 'Final:upcoming:0']);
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

test('every match and bout of an events page is on exactly one period, and every F1 session and series match is its own', async () => {
    const fs = require('node:fs');
    const pe = require('../server/services/sportPageEvents.mts');
    const fx = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'espn-events', name + '.json'), 'utf8'));
    const routes = [[/tennis\/wta\/scoreboard$/, 'tennis-wta-2026-11-01'], [/tennis\/atp\/scoreboard$/, 'tennis-atp-2026-11-01'],
        [/golf\/pga\/scoreboard$/, 'golf-pga-scoreboard-2026-11-01'], [/golf\/leaderboard\?league=pga$/, 'golf-pga-leaderboard-2026-11-01'],
        [/mma\/ufc\/scoreboard\?dates=20261029-20261108$/, 'ufc-2026-10-29-2026-11-08']];
    pe.reset();
    pe.fetcher.get = async (url) => { for (const [re, name] of routes) if (re.test(url)) return { ok: true, json: fx(name) }; return { ok: false, error: 'HTTP 400' }; };
    const at = Date.parse('2026-11-01T09:30:00Z');
    let checked = 0;
    for (const league of ['WTA Tour', 'ATP Tour', 'UFC', 'PGA Tour']) {
        const page = await pe.page(league, at, { names: [] });
        for (const e of page.events) {
            const found = periods.eventPeriods(e);
            if (!found) continue;
            const items = e.matches || e.bouts;
            if (!items) { assert.deepEqual(found.all.map(p => p.key), ['r1', 'r2', 'r3', 'r4']); continue; }
            const placed = found.all.flatMap(p => found.itemsOf(p.key));
            assert.equal(placed.length, items.length, league + ' ' + e.id + ': every item placed once');
            assert.deepEqual(new Set(placed), new Set(items));
            checked += items.length;
        }
        assert.ok(page.periods.length <= 5);
    }
    assert.ok(checked > 10, 'the fixtures have matches and bouts');
    const f1 = periods.f1Strip({ weekend: { sessions: ['practice 1', 'sprint qualifying', 'sprint', 'qualifying', 'race'].map(id => ({ id, status: 'scheduled' })) } });
    assert.deepEqual(f1.periods.map(p => p.key), ['practice 1', 'sprint qualifying', 'sprint', 'qualifying', 'race']);
});
