const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// #21 (0340, C-P): the Formula 1 page from ESPN's F1 feeds. The answers are real ESPN responses captured on 30 Oct
// 2026 (between the United States and Mexico City weekends), trimmed: test/fixtures/sport-page-f1.json.
const f1 = require('../server/services/sportPageF1.mts');
const { answers } = require('./fixtures/sport-page-f1.json');

const NOW = Date.parse('2026-10-30T12:00:00Z');
let asked = [];
/** ESPN as the fixture answers it; `down` makes every request fail. */
function fakeEspn({ down = false } = {}) {
    asked = [];
    f1.fetcher.get = async (url) => {
        asked.push(url);
        if (down) return { ok: false, error: 'HTTP 503' };
        const u = new URL(url);
        const p = u.pathname;
        let key;
        if (p.endsWith('/racing/f1/scoreboard')) key = u.searchParams.get('dates') ? `/scoreboard?dates=${u.searchParams.get('dates')}` : '/scoreboard';
        else if (p.endsWith('/racing/f1/standings')) key = 'standings';
        else key = `core${p.split('/leagues/f1')[1]}`;
        return key in answers ? { ok: true, json: answers[key] } : { ok: false, error: 'HTTP 404' };
    };
}
const registerImage = (u) => `/api/logo/${Buffer.from(u).toString('hex').slice(-12)}`;

beforeEach(() => f1.reset());

test('the page leads with the next weekend: Mexico City, round 21 of 25, its circuit and five sessions', async () => {
    fakeEspn();
    const page = await f1.page(NOW, { registerImage });
    assert.equal(page.available, true);
    const w = page.weekend;
    assert.deepEqual([w.round, w.rounds, w.name, w.circuit, w.city, w.country, w.phase],
        [21, 25, 'Mexico City Grand Prix', 'Autodromo Hermanos Rodriguez', 'Mexico city', 'Mexico', 'before']);
    assert.deepEqual(w.sessions.map(s => [s.id, s.name, new Date(s.start).toISOString(), s.status, s.top]), [
        ['practice 1', 'Practice 1', '2026-10-30T18:30:00.000Z', 'scheduled', null],
        ['practice 2', 'Practice 2', '2026-10-30T22:00:00.000Z', 'scheduled', null],
        ['practice 3', 'Practice 3', '2026-10-31T17:30:00.000Z', 'scheduled', null],
        ['qualifying', 'Qualifying', '2026-10-31T21:00:00.000Z', 'scheduled', null],
        ['race', 'Race', '2026-11-01T20:00:00.000Z', 'scheduled', null]
    ]);
    assert.equal(w.sessions[4].end - w.sessions[4].start, 2 * 3600e3, 'no end from ESPN: a race is estimated at two hours');
    assert.deepEqual(w.sessions.map(s => s.channels), [[], [], [], [], []], 'no guide airing given');
    const { map, mapDark, ...info } = w.info;
    assert.deepEqual(info, { length: '4.304 km', laps: 71, turns: 17, lapRecord: '1:17.774', lapRecordYear: 2021 });
    // #201: ESPN's SVG, drawn by the logo cache to a 3840 px PNG (its JPEG is 320 px), light and dark.
    assert.equal(map, `${registerImage('https://a.espncdn.com/i/venues/f1/circuit/50.svg')}?size=3840`);
    assert.equal(mapDark, `${registerImage('https://a.espncdn.com/i/venues/f1/circuit-dark/50.svg')}?size=3840`);
});

test('results are the last race (Austin), with each car\'s team; standings are both top tens after round 20', async () => {
    fakeEspn();
    const { results, standings } = await f1.page(NOW, { registerImage });
    assert.equal(results.kind, 'race');
    assert.equal(results.title, 'Last race · United States GP', 'the sponsor is not part of the name');
    assert.equal(results.rows.length, 10);
    assert.deepEqual(results.rows[0], { pos: 1, driver: 'Kimi Antonelli', team: 'Mercedes', teamColor: '00D2BE', points: null },
        'ESPN gives no awarded points with the results (#158)');
    assert.ok(results.rows.every(r => r.team), 'every top-ten car has its team');
    assert.equal(standings.afterRound, 20);
    assert.equal(standings.drivers.length, 10);
    assert.equal(standings.constructors.length, 10);
    assert.deepEqual(standings.drivers[0], { pos: 1, name: 'Kimi Antonelli', team: 'Mercedes', teamColor: '00D2BE', points: 365 });
    assert.deepEqual(standings.constructors[0], { pos: 1, name: 'Mercedes', team: null, teamColor: '00D2BE', points: 607 });
    assert.deepEqual(standings.drivers.map(d => d.points), [365, 242, 241, 236, 233, 211, 144, 105, 77, 42]);
});

test('kept, then refreshed once stale; nothing at all until it is asked for', async () => {
    fakeEspn();
    assert.equal(asked.length, 0, 'nothing is fetched until the page is asked for');
    await f1.page(NOW, { registerImage });
    const first = asked.length;
    await f1.page(NOW + 5 * 60 * 1000, { registerImage });
    assert.equal(asked.length, first, 'kept: within a day of Practice 1 it is a race weekend, so for 10 minutes');
    const stale = await f1.page(NOW + 15 * 60 * 1000, { registerImage });
    assert.equal(stale.updatedAt, NOW, 'a stale page is served at once while one refresh runs');
    for (let i = 0; i < 50 && asked.length === first; i++) await new Promise(r => setImmediate(r));
    assert.ok(asked.length > first, 'and refreshed in the background');
});

test('ESPN down: not available, and no throw', async () => {
    fakeEspn({ down: true });
    assert.deepEqual(await f1.page(NOW, { registerImage }), { available: false });
});

test('sessions carry the channels their airing is on (C-I, each with its own times)', async () => {
    fakeEspn();
    const ch = { sourceId: 1, id: '7', name: 'Fox Sports 506 UHD', start: Date.parse('2026-10-30T18:15:00Z'), end: Date.parse('2026-10-30T20:00:00Z') };
    const page = await f1.page(NOW, { registerImage, channelsFor: async (sessions) => new Map([[sessions[0].id, [ch]]]) });
    assert.deepEqual(page.weekend.sessions[0].channels, [ch]);
    assert.deepEqual(page.weekend.sessions[1].channels, []);
});

test('a session gets the channels of the F1 event naming it whose own airing covers its start', () => {
    const at = Date.parse('2026-10-31T21:00:00Z');
    const sessions = [{ id: 'practice 3', name: 'Practice 3', start: at - 3.5 * 3600e3 }, { id: 'qualifying', name: 'Qualifying', start: at },
        { id: 'race', name: 'Race', start: at + 23 * 3600e3 }];
    const ch = (id, start, end) => ({ sourceId: 1, id, name: `C${id}`, start, end });
    const events = [
        { league: 'F1', kind: 'event', title: 'Mexico City GP · Qualifying', start: at - 3600e3, end: at + 2 * 3600e3,
            channels: [ch('a', at - 15 * 60e3, at + 3600e3), ch('b', at - 3600e3, at - 40 * 60e3)] },
        { league: 'F1', kind: 'replay', title: 'Mexico City GP · Qualifying', start: at + 6 * 3600e3, end: at + 7 * 3600e3, channels: [ch('r', at + 6 * 3600e3, at + 7 * 3600e3)] },
        { league: 'F1', kind: 'event', title: 'Mexico City Grand Prix', start: at + 22.5 * 3600e3, end: at + 25 * 3600e3, channels: [ch('a', at + 22.5 * 3600e3, at + 25 * 3600e3)] },
        { league: 'F1', kind: 'event', title: 'Mexico City GP · Practice 3', start: at - 3.5 * 3600e3, end: at - 2.5 * 3600e3, channels: [ch('c', at - 3.5 * 3600e3, at - 2.5 * 3600e3)] },
        { league: 'MotoGP', kind: 'event', title: 'Qualifying', start: at, end: at + 3600e3, channels: [ch('m', at, at + 3600e3)] }
    ];
    const got = f1.channelsForSessions(sessions, events, { grandPrix: 'Mexico City Grand Prix' });
    assert.deepEqual(got.get('qualifying').map(c => c.id), ['a'], 'b\'s own airing ended 40 min before; the replay and MotoGP never count');
    assert.deepEqual(got.get('race').map(c => c.id), ['a'], 'the race as "Grand Prix"');
    assert.deepEqual(got.get('practice 3').map(c => c.id), ['c']);
});

// Mark, 22 Dec (the shared join on every page): the page took any Grand Prix's session airing at the time.
test('a session never gets another Grand Prix\'s airing: the page passes its weekend\'s name to the join', async () => {
    fakeEspn();
    const at = Date.parse('2026-10-31T21:00:00Z'); // Mexico City's qualifying
    const airing = (title, id) => ({ id, league: 'F1', kind: 'event', title, start: at, end: at + 3600e3,
        channels: [{ sourceId: 1, id, name: id, start: at, end: at + 3600e3 }] });
    const events = [airing('Formula 1: Qatar Grand Prix - Qualifying', 'qatar'), airing('Formula 1: Mexico City Grand Prix - Qualifying', 'mexico')];
    events.push(airing('Miami GP · Qualifying', 'miami'));
    const page = await f1.page(NOW, { registerImage, channelsFor: async (sessions, observedAt, grandPrix, calendar) => {
        assert.equal(calendar.length, 25, 'the season\'s races, by ESPN\'s titles');
        return f1.channelsForSessions(sessions, events, { now: NOW, observedAt, grandPrix, calendar });
    } });
    assert.deepEqual(page.weekend.sessions.map(s => [s.id, s.channels.map(c => c.id)]),
        [['practice 1', []], ['practice 2', []], ['practice 3', []], ['qualifying', ['mexico']], ['race', []]]);
});

// Mark, 22 Dec: an event without two sides keeps matching by event: a title naming no place is this session's.
test('a session gets an airing naming no place, or only a sponsor, and never one naming another place', () => {
    const at = Date.parse('2026-10-31T21:00:00Z');
    const airing = (title, id) => ({ league: 'F1', kind: 'event', title, start: at, end: at + 3600e3, channels: [{ sourceId: 1, id, name: id, start: at, end: at + 3600e3 }] });
    const got = f1.channelsForSessions([{ id: 'qualifying', name: 'Qualifying', start: at, status: 'scheduled' }],
        [airing('Formula 1: Qualifying', 'bare'), airing('F1 Live: Qualifying - MSC Cruises GP', 'sponsor'), airing('F1: Qualifying - Sao Paulo', 'brazil')],
        { grandPrix: 'Mexico City Grand Prix' });
    assert.deepEqual(got.get('qualifying').map(c => c.id), ['bare', 'sponsor']);
});

// Codex, 22 Dec (high): the place list holds one name per weekend and not Miami or Spain, so those were offered anywhere.
test('a place outside the one-weekend list is still another race: Miami, Spain, Barcelona, or one only the season calendar names', () => {
    const at = Date.parse('2026-10-31T21:00:00Z');
    const airing = (title, id) => ({ league: 'F1', kind: 'event', title, start: at, end: at + 3600e3, channels: [{ sourceId: 1, id, name: id, start: at, end: at + 3600e3 }] });
    const session = [{ id: 'qualifying', name: 'Qualifying', start: at, status: 'scheduled' }];
    const got = (titles, grandPrix, calendar) => f1.channelsForSessions(session, titles.map(t => airing(t, t)), { grandPrix, calendar }).get('qualifying')?.map(c => c.id) || [];
    assert.deepEqual(got(['Miami GP · Qualifying', 'Formula 1: Qualifying'], 'Mexico City Grand Prix'), ['Formula 1: Qualifying']);
    assert.deepEqual(got(['Formula 1 : Spain Race - Qualifying', 'F1: Miami Grand Prix', 'F1: Barcelona GP Qualifying', 'F1: Australian GP Qualifying'],
        'Australian Grand Prix'), ['F1: Australian GP Qualifying']);
    // Codex round 2 (high): a venue decides over the country it shares with another race
    assert.deepEqual(got(['United States Miami GP · Qualifying', 'F1: United States GP Qualifying', 'F1: Qualifying'], 'United States Grand Prix'),
        ['F1: United States GP Qualifying', 'F1: Qualifying']);
    assert.deepEqual(got(['United States Miami GP · Qualifying', 'F1: United States Las Vegas GP Qualifying'], 'Miami Grand Prix'), ['United States Miami GP · Qualifying']);
    assert.deepEqual(got(['Formula 1: Spain Barcelona GP Qualifying'], 'Spanish Grand Prix'), []);
    // a weekend keeps its own name, listed or not
    assert.deepEqual(got(['F1: Miami GP Qualifying'], 'Miami Grand Prix'), ['F1: Miami GP Qualifying']);
    assert.deepEqual(got(['Formula 1 : Spain Race - Qualifying'], 'Spanish Grand Prix'), ['Formula 1 : Spain Race - Qualifying']);
    // a venue no list has: the season's own calendar names it
    const calendar = ['Qatar Airways Australian Grand Prix', 'Singha Thai Grand Prix'];
    assert.deepEqual(got(['F1: Thai Grand Prix Qualifying', 'F1 : GP Australia: Rennen - Qualifying'], 'Australian Grand Prix', calendar), ['F1 : GP Australia: Rennen - Qualifying']);
});

// #156: team lookups are optional; a stalled ESPN core endpoint must not hold a cold request for minutes.
test('#156: a stalled team lookup cannot hold the first request: a bounded wait, the page without those teams', async () => {
    fakeEspn();
    const real = f1.fetcher.get;
    f1.fetcher.get = async (url) => {
        if (/\/competitors\//.test(url)) await new Promise(r => setTimeout(r, 1000)); // each car's request, slow
        return real(url);
    };
    if (f1.tuning) Object.assign(f1.tuning, { teamDeadlineMs: 1500 });
    const began = Date.now();
    const page = await f1.page(NOW, { registerImage });
    const took = Date.now() - began;
    assert.ok(took < 4000, `the first request waited ${took} ms`);
    assert.equal(page.available, true);
    assert.equal(page.results.rows.length, 10, 'the results without waiting for every team');
    if (f1.tuning) Object.assign(f1.tuning, { teamDeadlineMs: f1.TUNING.teamDeadlineMs });
});

// #157: the cache keeps ESPN's data only; each request gets its own user's channels from the current guide.
test('#157: channels are attached per request, never kept with the page', async () => {
    fakeEspn();
    const ch = (id) => ({ sourceId: 1, id, name: id, start: Date.parse('2026-10-30T18:15:00Z'), end: Date.parse('2026-10-30T20:00:00Z') });
    const first = await f1.page(NOW, { registerImage, channelsFor: async (s) => new Map([[s[0].id, [ch('mine')]]]) });
    const second = await f1.page(NOW + 60e3, { registerImage, channelsFor: async (s) => new Map([[s[0].id, [ch('theirs')]]]) });
    assert.deepEqual(first.weekend.sessions[0].channels.map(c => c.id), ['mine']);
    assert.deepEqual(second.weekend.sessions[0].channels.map(c => c.id), ['theirs'], 'another viewer, a newer guide');
});

// #158: points are what the feed says, never a guessed scale (ESPN's results give none, so null).
test('#158: race points are not invented', async () => {
    fakeEspn();
    const { results } = await f1.page(NOW, { registerImage });
    assert.deepEqual(results.rows.map(r => r.points), Array(10).fill(null));
});

// #161: a weekend that cannot be fetched is a failed refresh, never an empty "before" page kept for an hour.
test('#161: a failed weekend fetch keeps the last good page; cold, it is not available', async () => {
    fakeEspn();
    const good = await f1.page(NOW, { registerImage });
    assert.equal(good.weekend.sessions.length, 5);
    const real = f1.fetcher.get;
    f1.fetcher.get = async (url) => (/scoreboard\?dates=/.test(url) ? { ok: false, error: 'timed out' } : real(url));
    await f1.page(NOW + 20 * 60e3, { registerImage }); // stale: a refresh starts, and its weekend fetch fails
    for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
    const after = await f1.page(NOW + 21 * 60e3, { registerImage });
    assert.equal(after.weekend.sessions.length, 5, 'the good page stays');
    f1.reset();
    assert.deepEqual(await f1.page(NOW, { registerImage }), { available: false }, 'cold: not an empty weekend');
    f1.fetcher.get = real;
});

// #377 (Codex round 8 on r50-mainfix, high): the spoiler guard's calendar is the cached page's own. A refresh that reads
// the next season's calendar and then fails its weekend keeps the old page, which is still judged by the old calendar.
test('rollover: the next season\'s calendar read, its weekend failed: an unwatched "Australian GP" of the cached season hides its results', async () => {
    fakeEspn();
    await f1.page(NOW, { registerImage });
    const real = f1.fetcher.get;
    const next = JSON.parse(JSON.stringify(answers['/scoreboard']));
    for (const c of next.leagues[0].calendar) { c.startDate = c.startDate.replace('2026', '2027'); c.endDate = c.endDate.replace('2026', '2027'); }
    f1.fetcher.get = async (url) => {
        const u = new URL(url);
        if (u.searchParams.get('dates')) return { ok: false, error: 'timed out' };
        if (u.pathname.endsWith('/racing/f1/scoreboard')) return { ok: true, json: next };
        return real(url);
    };
    await f1.page(NOW + 20 * 60e3, { registerImage }); // stale: a refresh reads the 2027 calendar, and its weekend fails
    for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
    const page = await f1.page(NOW + 21 * 60e3, { registerImage });
    f1.fetcher.get = real;
    assert.equal(page.updatedAt, NOW, 'the cached 2026 page');
    const at = Date.parse('2026-03-08T04:00:00Z');
    const row = { id: 1, scheduled_id: null, status: 'completed', part: 1, title: 'Australian GP', duration_sec: 7200, started_at: at, ended_at: at + 7200e3,
        source_id: 7, channel_item_id: '5', gameId: null, channel_stable_id: null, program_start: at, program_end: at + 7200e3,
        program_end_original: null, position_sec: 0, watched: false };
    const out = require('../server/services/sportPageRec.mts').apply('f1', page, { spoilerFree: false, schedules: [], rules: [], rows: [row] }, NOW + 21 * 60e3);
    assert.deepEqual(out.spoiler, { hidden: true, reason: 'unwatched' });
    assert.deepEqual(out.standings.drivers, [], 'the standings hidden');
});

// #377 (Codex round 9, round 11 on r50-mainfix, high): the season guard names a race exactly as the guide join does. The
// BUILT page's calendar (facts()) goes to the guard; each race as a card (its ESPN title) goes to matchBroadcasts, the
// guide's real join, with each guide title as an airing of it: the guard counts a title for a race exactly when the join
// joins them.
test('the season guard never drifts from the guide join: the built calendar against matchBroadcasts over guide titles', async () => {
    fakeEspn();
    const page = await f1.page(NOW, { registerImage });
    const calendar = f1.facts(page).calendar;
    assert.equal(calendar.length, 25);
    assert.ok(calendar.some(c => c.title === 'MSC Cruises Barcelona-Catalunya Grand Prix' && c.name === 'Barcelona-Catalunya Grand Prix'), 'ESPN\'s own title kept');
    const { f1TitleFits } = require('../server/services/sportDue.mts');
    const { matchBroadcasts } = require('../server/services/sportsDashboard.mts');
    const C = require('../server/services/sportsClassify.mts');
    const titles = [...calendar.flatMap(c => [c.title, c.name, `${C.parseTitle(c.name).location.join(' ')} GP`]),
        'Brazil Grand Prix', 'Interlagos GP', 'Barcelona GP', 'MSC Cruises Barcelona GP', 'Catalunya Grand Prix', 'Melbourne GP',
        'Silverstone Grand Prix', 'Monza GP', 'Austin Grand Prix', 'Vegas GP', 'Spa Grand Prix', 'Suzuka GP', 'Grand Prix Highlights',
        'Mexico GP Replay', 'Qatar Airways Grand Prix Highlights', 'Heineken Grand Prix Replay', 'MSC Cruises GP', 'Crypto.com GP'];
    let joined = 0;
    for (const race of calendar) {
        const fits = f1TitleFits([race]);
        const card = { id: 'espn:racing/f1:x', league: 'F1', start: race.start, end: race.start + 2 * 3600e3, title: race.title, session: 'Race', competitors: [] };
        for (const title of titles) {
            const airing = { id: 'a', kind: 'event', league: 'F1', title, start: race.start, end: race.start + 2 * 3600e3 };
            const guide = matchBroadcasts([card], [airing]).get(card.id).length === 1;
            joined += guide ? 1 : 0;
            assert.equal(fits({ title, started_at: race.start + 86400e3 }), guide, `${title} ~ ${race.title}`);
        }
    }
    assert.ok(joined >= calendar.length * 3, `the join joins every race to its own titles (${joined})`);
});

// #202: the Follow a driver list held only the top ten (standings and results); the page now sends the whole grid.
test('#202: the whole grid of 22, with teams, in a neutral order (team, then name), from a 10-row standings sample', async () => {
    const grid = structuredClone(answers);
    grid.standings.children.forEach(c => { c.standings.entries = c.standings.entries.slice(0, 10); });
    const race = grid['/scoreboard?dates=20261022-20261026'].events[0].competitions.find(c => c.type.abbreviation === 'Race');
    const extra = [['Zed Rookie', 'Haas', 'B6BABD'], ['Alex Backmarker', 'Sauber', '52E252'], ['Mia Midfield', 'Haas', 'B6BABD'],
        ['Noah Ninth', 'Williams', '64C4FF'], ['Olly Other', 'Alpine', '0093CC'], ['Pat Pace', 'Sauber', '52E252'],
        ['Quinn Quick', 'Williams', '64C4FF'], ['Ray Rapid', 'Alpine', '0093CC'], ['Sam Slow', 'Racing Bulls', '6692FF'],
        ['Tia Tenth', 'Racing Bulls', '6692FF']];
    extra.forEach(([name, team, color], i) => {
        const id = String(9000 + i);
        race.competitors.push({ id, order: race.competitors.length + 1, winner: false, athlete: { displayName: name } });
        grid[`core/events/600057446/competitions/401839122/competitors/${id}`] = { id, vehicle: { manufacturer: team, teamColor: color } };
    });
    assert.equal(race.competitors.length, 22);
    f1.fetcher.get = async (url) => {
        const u = new URL(url), p = u.pathname;
        const key = p.endsWith('/racing/f1/scoreboard') ? (u.searchParams.get('dates') ? `/scoreboard?dates=${u.searchParams.get('dates')}` : '/scoreboard')
            : p.endsWith('/racing/f1/standings') ? 'standings' : `core${p.split('/leagues/f1')[1]}`;
        return key in grid ? { ok: true, json: grid[key] } : { ok: false, error: 'HTTP 404' };
    };
    const page = await f1.page(NOW, { registerImage });
    assert.equal(page.standings.drivers.length, 10);
    assert.equal(page.drivers.length, 22, 'every car on the grid, not the top ten');
    assert.ok(page.drivers.every(d => Object.keys(d).join() === 'name,team,teamColor'));
    assert.ok(page.drivers.every(d => d.team && d.teamColor), 'each with its team');
    for (const d of page.standings.drivers) assert.ok(page.drivers.some(x => x.name === d.name), d.name);
    for (const [name] of extra) assert.ok(page.drivers.some(x => x.name === name), name);
    const key = (d) => `${d.team}\u0000${d.name}`;
    assert.deepEqual(page.drivers.map(key), [...page.drivers].sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name)).map(key),
        'by team, then name');
    assert.notDeepEqual(page.drivers.slice(0, 10).map(d => d.name), page.standings.drivers.map(d => d.name), 'not the standings order (#164)');
    assert.deepEqual(page.drivers.filter(d => d.team === 'Haas').map(d => d.name), ['Mia Midfield', 'Zed Rookie']);
});

test('#202: the grid is null when no session has finished; an unknown team sorts last', async () => {
    assert.equal(f1.gridOf(null, new Map()), null);
    assert.equal(f1.gridOf({ order: [] }, new Map()), null);
    const order = [{ id: '1', athlete: { displayName: 'B Driver' } }, { id: '2', athlete: { displayName: 'A Driver' } }, { id: '3', athlete: { displayName: 'C Driver' } }];
    assert.deepEqual(f1.gridOf({ order }, new Map([['1', { team: 'Mercedes', teamColor: '00D2BE' }], ['3', { team: 'Alpine', teamColor: null }]])), [
        { name: 'C Driver', team: 'Alpine', teamColor: null }, { name: 'B Driver', team: 'Mercedes', teamColor: '00D2BE' },
        { name: 'A Driver', team: null, teamColor: null }]);
});

test('#201: without an SVG the raster diagram, without a dark one mapDark is null; a path the cache did not take is null', async () => {
    fakeEspn();
    const real = f1.fetcher.get;
    f1.fetcher.get = async (url) => {
        const r = await real(url);
        if (!url.includes('/circuits/782')) return r;
        return { ok: true, json: { ...r.json, diagrams: r.json.diagrams.filter(d => !/\.svg$/.test(d.href)) } };
    };
    const { info } = (await f1.page(NOW, { registerImage })).weekend;
    assert.equal(info.map, `${registerImage('https://a.espncdn.com/i/venues/f1/circuit/50.jpg')}?size=3840`);
    assert.equal(info.mapDark, null);
    f1.reset();
    f1.fetcher.get = real;
    assert.equal((await f1.page(NOW, { registerImage: (u) => u })).weekend.info.map, null, 'never a raw ESPN URL');
});
