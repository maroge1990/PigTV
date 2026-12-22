const { test } = require('node:test');
const assert = require('node:assert/strict');

// #377 (round 50, C-AA): a sport page's per-account `rec` on items and periods, and spoilers, laid over the shared page
// at the route layer. The old pages have no `rec`, no `spoiler`, and send every score.
const { apply } = require('../server/services/sportPageRec.mts');
const H = 3600e3, NOW = Date.parse('2026-12-09T01:40:00Z');

const game = (id, status, start, scores = ['2', '1']) => ({ id, card: `espn:soccer/eng.1:${id}`, start, status,
    home: { id: 'h', abbr: 'CHE', score: scores[0] }, away: { id: 'a', abbr: 'NEW', score: scores[1] }, channels: [] });
const leaguePage = () => ({ available: true, league: 'EPL', rounds: [
    { key: '2026-12-08', label: 'Yesterday', current: false, games: [game('1', 'done', NOW - 20 * H), game('2', 'done', NOW - 18 * H)] },
    { key: '2026-12-09', label: 'Today', current: true, games: [game('3', 'scheduled', NOW + 5 * H, [null, null])] }],
    standings: { groups: [{ name: null, columns: [], rows: [{ id: 'h', abbr: 'CHE', rank: 1, values: {} }] }] },
    periods: [{ key: '2026-12-08', label: 'Yesterday', sub: null, state: 'finished', live: 0, start: NOW - 20 * H, end: NOW - 16 * H, selected: false },
        { key: '2026-12-09', label: 'Today', sub: null, state: 'upcoming', live: 0, start: NOW + 5 * H, end: NOW + 8 * H, selected: true }],
    counts: { live: 0, finished: 0, toCome: 1 }, offSeason: null });
const row = (id, gameId, extra = {}) => ({ id, scheduled_id: null, status: 'completed', part: 1, title: 'Football', duration_sec: 7200,
    started_at: NOW - 20 * H, ended_at: NOW - 18 * H, source_id: 1, channel_item_id: '5', gameId, channel_stable_id: null,
    program_start: NOW - 20 * H, program_end: NOW - 18 * H, program_end_original: null, position_sec: 0, watched: false, ...extra });

test('rec: unwatched and partial from this login\'s recordings, will from an upcoming schedule, watched is null; a period takes its strongest', () => {
    const page = leaguePage();
    const before = JSON.stringify(page);
    const out = apply('league', page, { spoilerFree: false, rows: [row(10, 'espn:soccer/eng.1:1'), row(11, 'espn:soccer/eng.1:2', { watched: true })],
        schedules: [{ id: 5, status: 'scheduled', sport_game_id: 'espn:soccer/eng.1:3', program_start: NOW + 5 * H }], rules: [] }, NOW);
    assert.equal(JSON.stringify(page), before, 'the shared (cached) page is never changed');
    const games = out.rounds.flatMap(r => r.games);
    assert.deepEqual(games.map(g => g.rec), ['unwatched', null, 'will']);
    assert.deepEqual(out.periods.map(p => p.rec), ['unwatched', 'will']);
    // the unwatched final: its score hidden, the table marked; the watched one and the one to come keep theirs
    assert.deepEqual(out.spoiler, { hidden: true, reason: 'unwatched' });
    assert.deepEqual([games[0].home.score, games[0].away.score], [null, null]);
    assert.deepEqual([games[1].home.score, games[1].away.score], ['2', '1']);
    assert.equal(out.standings.hidden, true);
    assert.deepEqual(out.standings.groups, [], 'the table is not sent (H2); clients show "Hidden until you\'ve watched"');
    const partial = apply('league', leaguePage(), { spoilerFree: false, rows: [row(10, 'espn:soccer/eng.1:1', { position_sec: 600 })], schedules: [], rules: [] }, NOW);
    assert.equal(partial.rounds[0].games[0].rec, 'partial');
    assert.equal(partial.periods[0].rec, 'partial');
});

test('spoilers: none without an unwatched result; every score hidden when spoiler-free or when the recordings cannot be read', () => {
    const clean = apply('league', leaguePage(), { spoilerFree: false, rows: [], schedules: [], rules: [] }, NOW);
    assert.equal('spoiler' in clean, false);
    assert.equal(clean.standings.hidden, undefined);
    assert.deepEqual(clean.rounds[0].games.map(g => [g.rec, g.home.score]), [[null, '2'], [null, '2']]);
    const free = apply('league', leaguePage(), { spoilerFree: true, rows: [], schedules: [], rules: [] }, NOW);
    assert.deepEqual(free.spoiler, { hidden: true, reason: 'spoilerFree' });
    assert.ok(free.rounds[0].games.every(g => g.home.score === null && g.away.score === null));
    const unknown = apply('league', leaguePage(), { spoilerFree: false, rows: null, schedules: [], rules: [] }, NOW);
    assert.deepEqual(unknown.spoiler, { hidden: true, reason: 'unknown' });
    assert.ok(unknown.rounds[0].games.every(g => g.home.score === null && g.rec === null));
    // a recording of a game still to come is not a spoiler
    const ahead = apply('league', leaguePage(), { spoilerFree: false, rows: [row(12, 'espn:soccer/eng.1:3', { status: 'recording' })], schedules: [], rules: [] }, NOW);
    assert.equal('spoiler' in ahead, false);
    assert.equal(ahead.rounds[1].games[0].rec, 'unwatched');
});

test('NFL standings, F1 results and standings, and a UFC card part from the recording that aired in it', () => {
    const nfl = apply('nfl', { available: true, weeks: [{ key: '2:14', number: 14, games: [{ id: '9', card: 'espn:football/nfl:9', status: 'done',
        home: { abbr: 'GB', score: 27 }, away: { abbr: 'CHI', score: 20 }, situation: null }] }], standings: { divisions: [], conferences: [] },
    periods: [{ key: '2:14', start: NOW, selected: true }] }, { spoilerFree: false, rows: [row(1, 'espn:football/nfl:9')], schedules: [], rules: [] }, NOW);
    assert.equal(nfl.weeks[0].games[0].home.score, null);
    assert.equal(nfl.standings.hidden, true);
    assert.equal(nfl.periods[0].rec, 'unwatched');

    const f1 = apply('f1', { available: true, weekend: { sessions: [{ id: 'race', card: 'espn:racing/f1:601', status: 'done', top: { kind: 'winner', driver: 'X' } }] },
        results: { kind: 'race', rows: [] }, standings: { drivers: [] }, periods: [{ key: 'race', start: NOW }] },
    { spoilerFree: false, rows: [row(1, 'espn:racing/f1:601', { position_sec: 30 })], schedules: [], rules: [] }, NOW);
    assert.equal(f1.weekend.sessions[0].top, null);
    assert.equal(f1.results.hidden, true);
    assert.equal(f1.standings.hidden, true);
    assert.equal(f1.periods[0].rec, 'partial');

    const ufc = { available: true, periodEvent: 'espn:mma/ufc:1', events: [{ id: 'espn:mma/ufc:1', status: 'live', bouts: [
        { part: 'prelims', status: 'finished', start: NOW - 3 * H, result: { round: 1 }, fighters: [{ name: 'A', winner: true }] },
        { part: 'main', status: 'scheduled', start: NOW, result: null, fighters: [] }] }],
    periods: [{ key: 'prelims', start: NOW - 3 * H, end: null }, { key: 'main', start: NOW, end: null }] };
    const out = apply('events', ufc, { spoilerFree: false, schedules: [], rules: [],
        rows: [row(1, 'espn:mma/ufc:1', { program_start: NOW - 3 * H, program_end: NOW - H, started_at: NOW - 3 * H, ended_at: NOW - H })] }, NOW);
    assert.deepEqual(out.periods.map(p => p.rec), ['unwatched', null], 'the prelims recorded and unwatched; the main card not');
    assert.equal(out.events[0].rec, 'unwatched');
    assert.equal(out.events[0].hidden, true);
    assert.equal(out.events[0].bouts[0].result, null);
    assert.equal(out.events[0].bouts[0].fighters[0].winner, null);
});

test('an unavailable page is answered as it is', () => {
    assert.deepEqual(apply('league', { available: false }, { spoilerFree: true, rows: null }, NOW), { available: false });
});

// Codex review of round 50 (high, H1): the page matched a recording by game id only, so an untagged guide recording of a
// game (no game id: recorded from the guide) counted as unwatched on the front pages

// Codex review of round 50 (high, H1): the page matched a recording by game id only, so an untagged guide recording of a
// game (no game id: recorded from the guide) counted as unwatched on the front page's banners but not on the league
// page, which sent both final scores. Items are now matched as the banners match them (watchOf's whole target).
test('rec: an untagged guide recording counts, by its channel and airing, by a side named in its title, or by its schedule', () => {
    const ch = { sourceId: 1, id: '5', stableId: null, name: 'Sky Sports', start: NOW - 20 * H, end: NOW - 18 * H };
    const page = () => {
        const p = leaguePage();
        p.teams = { h: { id: 'h', abbr: 'ARS', name: 'Arsenal', full: 'Arsenal' }, a: { id: 'a', abbr: 'CHE', name: 'Chelsea', full: 'Chelsea' } };
        p.rounds[0].games[0] = { ...p.rounds[0].games[0], home: { id: 'h', abbr: 'ARS', score: '2' }, away: { id: 'a', abbr: 'CHE', score: '1' }, channels: [ch] };
        return p;
    };
    const check = (out, why) => {
        const g = out.rounds[0].games[0];
        assert.equal(g.rec, 'unwatched', why);
        assert.deepEqual(out.spoiler, { hidden: true, reason: 'unwatched' }, why);
        assert.deepEqual([g.home.score, g.away.score], [null, null], why);
    };
    // on the game's channel during its airing, titled as the guide titles it
    check(apply('league', page(), { spoilerFree: false, rows: [row(20, null, { title: 'Premier League Live' })], schedules: [], rules: [] }, NOW), 'channel');
    // on another channel, its title naming a side, overlapping the game
    check(apply('league', page(), { spoilerFree: false, rows: [row(21, null, { title: 'Arsenal v Chelsea', source_id: 2, channel_item_id: '9' })],
        schedules: [], rules: [] }, NOW), 'title');
    // the schedule C-R matches to the card (still recording, no row of it yet: a part not watched; since 0953 never one past its stop)
    check(apply('league', page(), { spoilerFree: false, rows: [], rules: [], schedules: [{ id: 7, status: 'recording', source_id: 1, channel_item_id: '5',
        channel_stable_id: null, program_start: NOW - 20 * H, program_end: NOW + H, sport_game_id: null }] }, NOW), 'schedule');
    // a recording of something else on another channel is not the game's
    const other = apply('league', page(), { spoilerFree: false, rows: [row(22, null, { title: 'Film', source_id: 2, channel_item_id: '9' })], schedules: [], rules: [] }, NOW);
    assert.equal('spoiler' in other, false);
    assert.equal(other.rounds[0].games[0].home.score, '2');
});

// Codex review of round 50 (high, H2): hidden side data was flagged `hidden: true` but still sent, and a pre-round-50
// client ignores the flag (the old NFL decoder reads standings.divisions). The serialized answer now holds none of it.
test('spoilers: the serialized answer for an account with an unwatched recording holds no protected score or standings number', () => {
    const rows = (card) => [row(1, card)];
    const league = leaguePage();
    league.rounds[0].games[0] = { ...league.rounds[0].games[0], home: { id: 'h', abbr: 'CHE', score: '83' }, away: { id: 'a', abbr: 'NEW', score: '71' } };
    league.standings = { groups: [{ name: null, columns: [{ key: 'points', label: 'Pts' }], rows: [{ id: 'h', abbr: 'CHE', rank: 1,
        values: { played: '23', points: '76', percentage: '137.200' } }] }] };
    const l = JSON.stringify(apply('league', league, { spoilerFree: false, rows: rows('espn:soccer/eng.1:1'), schedules: [], rules: [] }, NOW));
    for (const v of ['"83"', '"71"', '"76"', '"137.200"', '"rank"']) assert.ok(!l.includes(v), `league: ${v}`);
    assert.ok(l.includes('"standings":{"groups":[],"hidden":true}'));

    const nfl = apply('nfl', { available: true, teams: {}, weeks: [{ key: '2:14', games: [{ id: '9', card: 'espn:football/nfl:9', status: 'done',
        home: { abbr: 'GB', score: 327, record: '11-2' }, away: { abbr: 'CHI', score: 320, record: '9-4' }, situation: null },
    { id: '10', card: 'espn:football/nfl:10', status: 'scheduled', home: { abbr: 'SF', score: null, record: '10-3' }, away: { abbr: 'NE', score: null, record: '8-5' } }] }],
    standings: { divisions: [{ name: 'NFC North', conference: 'NFC', teams: [{ abbr: 'GB', wins: 911, losses: 902, record: '11-2', pointsFor: 397, seed: 1 }] }],
        conferences: [{ name: 'NFC', teams: [{ abbr: 'GB', wins: 911, losses: 902, pct: 0.846, seed: 1 }] }], focus: 'NFC' } },
    { spoilerFree: false, rows: rows('espn:football/nfl:9'), schedules: [], rules: [] }, NOW);
    const n = JSON.stringify(nfl);
    for (const v of [':327', ':320', ':911', ':902', ':397', ':0.846', '11-2', '9-4', '10-3']) assert.ok(!n.includes(v), `nfl: ${v}`);
    assert.deepEqual(nfl.standings, { divisions: [], conferences: [], focus: 'NFC', hidden: true });

    const f1 = JSON.stringify(apply('f1', { available: true, weekend: { sessions: [{ id: 'race', card: 'espn:racing/f1:601', status: 'done', start: NOW - 20 * H,
        top: { kind: 'winner', driver: 'Kimi Antonelli' } }] },
    results: { kind: 'race', title: 'Last race', date: NOW, rows: [{ pos: 1, driver: 'Kimi Antonelli', points: 25 }] },
    standings: { afterRound: 20, drivers: [{ pos: 1, name: 'Kimi Antonelli', points: 365 }], constructors: [{ pos: 1, name: 'Mercedes', points: 607 }] },
    drivers: [{ name: 'Lando Norris' }, { name: 'Alex Albon' }] }, { spoilerFree: false, rows: rows('espn:racing/f1:601'), schedules: [], rules: [] }, NOW));
    for (const v of [':365', ':607', '"pos"', 'Antonelli']) assert.ok(!f1.includes(v), `f1: ${v}`);
    assert.ok(f1.indexOf('Alex Albon') < f1.indexOf('Lando Norris'), 'the grid by name, not by place');

    const cricket = JSON.stringify(apply('cricket', { available: true, lead: { id: '1', card: 'espn:cricket:1', status: 'done', innings: [[{ runs: 329 }]],
        summary: 'India won by 41 runs', seriesLine: 'India lead 2-1' }, series: { id: 's', name: 'Test series', matches: [{ id: '0', status: 'done', result: 'Australia won by 7 wickets' }] },
    others: [] }, { spoilerFree: false, rows: rows('espn:cricket:1'), schedules: [], rules: [] }, NOW));
    for (const v of [':329', 'won by', 'lead 2-1']) assert.ok(!cricket.includes(v), `cricket: ${v}`);

    const tennis = JSON.stringify(apply('events', { available: true, events: [{ id: 'espn:tennis/atp:1', name: 'Paris', status: 'live',
        draws: [{ name: "Men's Singles", rounds: [{ name: 'Round 1', matchIds: ['a'] }, { name: 'Round 2', matchIds: ['b'] }] }],
        matches: [{ id: 'a', draw: "Men's Singles", round: 'Round 1', status: 'finished', sets: [[6, 4]], players: [{ name: 'Tommy Paul', winner: false }, { name: 'Holger Rune', winner: true }] },
            { id: 'b', draw: "Men's Singles", round: 'Round 2', status: 'scheduled', sets: null, players: [{ name: 'Holger Rune', seed: 9, winner: null }, { name: null, winner: null }] }] }],
    lastWinner: { name: 'Holger Rune' } }, { spoilerFree: false, rows: rows('espn:tennis/atp:1'), schedules: [], rules: [] }, NOW));
    // #377 (0998): these matches were not read from ESPN (no round id or entry evidence): nobody is named (fail closed)
    assert.equal(tennis.split('Holger Rune').length - 1, 0, 'neither round nor lastWinner names him');
    assert.ok(!tennis.includes('[6,4]') && !tennis.includes('"winner":true'));
});

// Codex freeze review (high): protection was decided from the returned items alone, so `?period=` to a week without the
// recorded game sent the whole table with no spoiler. The side data is the competition's: judged over its recordings.
test('spoilers: the table stays protected after ?period= to a week without the partly watched recording (NFL and a league)', () => {
    const nflGame = (id, week, status, score) => ({ id, card: `espn:football/nfl:${id}`, status, start: NOW - week * H,
        home: { abbr: 'GB', score, record: '9-4' }, away: { abbr: 'CHI', score, record: '6-7' }, situation: null });
    const standings = () => ({ divisions: [{ name: 'NFC North', conference: 'NFC', teams: [{ abbr: 'GB', wins: 9, losses: 4 }] }], conferences: [], focus: 'NFC' });
    const nflPage = (weeks) => ({ available: true, season: { year: 2026, type: 'regular' }, teams: { GB: { abbr: 'GB', name: 'Packers', full: 'Green Bay Packers' } },
        weeks, standings: standings(), periods: weeks.map(w => ({ key: w.key, start: NOW })) });
    const week7 = { key: '2:7', games: [nflGame('7', 200, 'done', 21)] }, week16 = { key: '2:16', games: [nflGame('16', 2, 'done', 30)] };
    const src = { spoilerFree: false, rows: [row(1, 'espn:football/nfl:7', { position_sec: 900 })], schedules: [], rules: [] };
    const all = apply('nfl', nflPage([week7, week16]), src, NOW);
    assert.deepEqual(all.spoiler, { hidden: true, reason: 'unwatched' });
    assert.deepEqual(all.standings.divisions, []);
    const one = apply('nfl', nflPage([week16]), src, NOW);
    assert.deepEqual(one.spoiler, { hidden: true, reason: 'unwatched' }, 'week 16 alone: still the season of the partly watched week 7');
    assert.deepEqual(one.standings.divisions, []);
    assert.equal(one.weeks[0].games[0].home.score, 30, 'the returned game (no recording of it) keeps its score');
    // an untagged guide recording naming a team counts too; one of something else does not
    const titled = apply('nfl', nflPage([week16]), { ...src, rows: [row(2, null, { title: 'Green Bay Packers at Chicago Bears', source_id: 3 })] }, NOW);
    assert.deepEqual(titled.standings.divisions, []);
    const clean = apply('nfl', nflPage([week16]), { ...src, rows: [row(3, null, { title: 'Film', source_id: 3 })] }, NOW);
    assert.equal('spoiler' in clean, false);
    assert.equal(clean.standings.divisions.length, 1);

    const league = (rounds) => ({ ...leaguePage(), rounds });
    const lsrc = { spoilerFree: false, rows: [row(4, 'espn:soccer/eng.1:old', { position_sec: 60 })], schedules: [], rules: [] };
    const today = leaguePage().rounds[1];
    const l = apply('league', league([today]), lsrc, NOW);
    assert.deepEqual(l.spoiler, { hidden: true, reason: 'unwatched' });
    assert.deepEqual(l.standings.groups, []);
    // another competition's recording is not this one's
    const other = apply('league', league([today]), { ...lsrc, rows: [row(5, 'espn:basketball/nba:1')] }, NOW);
    assert.equal('spoiler' in other, false);
    assert.equal(other.standings.groups.length, 1);
});

// Codex sign-off of 0946 (medium): the F1 season guard took "Grand Prix" or "GP" anywhere in an untagged title as F1, so
// a MotoGP race recording hid F1's results and standings all season. A title must name F1 and no other series.
test('spoilers: an untagged MotoGP Grand Prix recording does not hide F1; one naming Formula 1 does', () => {
    const f1Page = () => ({ available: true, weekend: { sessions: [{ id: 'race', card: 'espn:racing/f1:700', status: 'scheduled', start: NOW + 50 * H, top: null }] },
        results: { kind: 'race', title: 'Last race', date: NOW - 7 * 24 * H, rows: [{ pos: 1, driver: 'Kimi Antonelli', points: 25 }] },
        standings: { afterRound: 20, drivers: [{ pos: 1, name: 'Kimi Antonelli', points: 365 }], constructors: [] } });
    const untagged = (title) => ({ spoilerFree: false, schedules: [], rules: [], rows: [row(30, null, { title, source_id: 7 })] });
    const moto = apply('f1', f1Page(), untagged('MotoGP: Qatar Grand Prix - Race'), NOW);
    assert.equal('spoiler' in moto, false);
    assert.equal(moto.standings.drivers.length, 1);
    for (const t of ['IndyCar: Grand Prix of Long Beach', 'Formula E: Mexico City E-Prix', 'F2 Feature Race - Monaco Grand Prix']) {
        assert.equal('spoiler' in apply('f1', f1Page(), untagged(t), NOW), false, t);
    }
    // 0959 (Codex round 7 on r50-mainfix): a bare Grand Prix title counts when it names a race of the season's calendar
    // 0960 (round 8): the calendar is the page's own (sportPageF1.facts), and a race is named by the guide join's place rule
    const f1Mod = require('../server/services/sportPageF1.mts');
    const dated = () => f1Mod.withFacts(f1Page(), { calendar: [{ name: 'Australian Grand Prix', start: NOW - 270 * 24 * H, end: NOW - 268 * 24 * H },
        { name: 'São Paulo Grand Prix', start: NOW - 40 * 24 * H, end: NOW - 38 * 24 * H },
        { name: 'Barcelona-Catalunya Grand Prix', title: 'MSC Cruises Barcelona-Catalunya Grand Prix', start: NOW - 180 * 24 * H, end: NOW - 178 * 24 * H }] });
    // 0963 (round 11): ESPN's own title, against the guide title as the join compares them
    assert.deepEqual(apply('f1', dated(), untagged('MSC Cruises Barcelona GP'), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'MSC Cruises Barcelona GP');
    assert.equal('spoiler' in apply('f1', dated(), untagged('MSC Cruises GP'), NOW), false, 'a sponsor alone: no race');
    // 0961 (round 9): the guide's own location and place rule; a title naming no place names no race
    assert.deepEqual(apply('f1', dated(), untagged('Barcelona GP'), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'Barcelona: the Barcelona-Catalunya GP');
    assert.equal('spoiler' in apply('f1', dated(), untagged('Grand Prix Highlights'), NOW), false, 'no place: no calendar race');
    assert.deepEqual(apply('f1', f1Page(), untagged('Grand Prix Highlights'), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'calendar not read: cautious');
    // 0962 (round 10): a sponsor alone is no place (samePlace's own cleanup); Barcelona and São Paulo still named
    for (const t of ['Qatar Airways Grand Prix Highlights', 'MSC Cruises GP']) assert.equal('spoiler' in apply('f1', dated(), untagged(t), NOW), false, t);
    for (const t of ['Qatar Airways Barcelona GP', 'Qatar Airways Brazil Grand Prix']) {
        assert.deepEqual(apply('f1', dated(), untagged(t), NOW).spoiler, { hidden: true, reason: 'unwatched' }, t);
    }
    // round 10: the one rival-series predicate, on the normalised title (calendar not read, so any other GP title counts)
    for (const t of ['Moto-GP: Qatar Grand Prix', 'MotoGP Qatar GP', 'Moto GP: Qatar Grand Prix', 'Formula-2 Monaco Grand Prix', 'F2 Monaco GP',
        'Formula 3 Monaco Grand Prix', 'IndyCar Grand Prix of Long Beach', 'Indy-Car: Long Beach Grand Prix']) {
        assert.equal('spoiler' in apply('f1', f1Page(), untagged(t), NOW), false, t);
    }
    assert.equal('spoiler' in apply('f1', dated(), untagged('Qatar Grand Prix'), NOW), false, 'a race not on the calendar: not F1');
    assert.deepEqual(apply('f1', dated(), untagged('Australian GP'), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'a calendar race');
    assert.deepEqual(apply('f1', dated(), untagged('Brazil Grand Prix'), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'Brazil: the São Paulo GP');
    assert.equal('spoiler' in apply('f1', dated(), untagged('MotoGP: Brazil Grand Prix'), NOW), false, 'a rival series: not F1');
    const f1 = apply('f1', f1Page(), untagged('Formula 1 Mexico City Grand Prix - Race'), NOW);
    assert.deepEqual(f1.spoiler, { hidden: true, reason: 'unwatched' });
    assert.deepEqual(f1.standings.drivers, []);
    assert.deepEqual(f1.results.rows, []);
    // sign-off of 0947 (medium): the French broadcast title the Sao Paulo feed test uses (sport-feeds.test.js) is F1 too
    for (const t of ['Formule 1 - Grand Prix du Brésil', 'Formula One: Abu Dhabi Grand Prix']) {
        assert.deepEqual(apply('f1', f1Page(), untagged(t), NOW).spoiler, { hidden: true, reason: 'unwatched' }, t);
    }
});

// Codex freeze round 7, checked on main (no freeze): a DVR schedule linked to a game by id, its recording window open
// (recordingWindow(s).startsAt, pre-padding included) and no recording row yet, is a part of that game not watched.
const nflPage = (games) => ({ available: true, season: { year: 2026 }, teams: {},
    standings: { divisions: [{ name: 'AFC East', teams: [{ abbr: 'BUF', wins: 711 }] }], conferences: [], focus: 'AFC' },
    weeks: [{ key: '2:9', games }] });
const nflGame = (id, status, start, scores) => ({ id, card: `espn:football/nfl:${id}`, status, start, channels: [],
    home: { abbr: 'BUF', score: scores[0] }, away: { abbr: 'MIA', score: scores[1] } });
const linked = (gameId, programStart, extra = {}) => ({ id: 61, status: 'waiting', title: 'NFL Replay: Dolphins at Bills', source_id: 4,
    channel_item_id: '44', program_start: programStart, program_end: programStart + 3 * H, pre_buffer_min: 10, sport_game_id: gameId, ...extra });

test('spoilers: a game-linked schedule with its window open and no recording hides the NFL table on ?period= to another week', () => {
    const other = nflPage([nflGame('W', 'scheduled', NOW + 30 * H, [null, null])]);
    const out = apply('nfl', other, { spoilerFree: false, rows: [], schedules: [linked('espn:football/nfl:G', NOW - 2 * H)], rules: [] }, NOW);
    assert.deepEqual(out.spoiler, { hidden: true, reason: 'unwatched' });
    assert.equal(out.standings.hidden, true);
    assert.ok(!JSON.stringify(out).includes('711'));
    // a league page the same way
    const league = leaguePage();
    const lout = apply('league', league, { spoilerFree: false, rows: [], schedules: [linked('espn:soccer/eng.1:99', NOW - 2 * H)], rules: [] }, NOW);
    assert.deepEqual(lout.spoiler, { hidden: true, reason: 'unwatched' });
    // its window not open yet: nothing to protect
    const ahead = apply('nfl', other, { spoilerFree: false, rows: [], schedules: [linked('espn:football/nfl:G', NOW + 2 * H)], rules: [] }, NOW);
    assert.equal('spoiler' in ahead, false);
});

test('spoilers: a finished game whose linked replay is inside its pre-padding, no channel shown, no recording: score hidden', () => {
    const page = nflPage([nflGame('G', 'done', NOW - 6 * H, [30, 10])]);
    const due = apply('nfl', page, { spoilerFree: false, rows: [], schedules: [linked('espn:football/nfl:G', NOW + 5 * 60e3)], rules: [] }, NOW);
    const g = due.weeks[0].games[0];
    assert.equal(g.rec, 'unwatched');
    assert.deepEqual([g.home.score, g.away.score], [null, null]);
    assert.equal(due.standings.hidden, true);
    // an hour away: still `will`, as before
    const later = apply('nfl', page, { spoilerFree: false, rows: [], schedules: [linked('espn:football/nfl:G', NOW + H)], rules: [] }, NOW);
    assert.equal(later.weeks[0].games[0].rec, 'will');
});

// Codex on r50-mainfix (medium): a linked game's status is its own, never the returned period's. The same DVR state: an
// upcoming game in its pre-padding (known not begun: the catalogue) protects nothing in either period; a finished
// game's due schedule protects the table in both.
test('spoilers: a due schedule of an upcoming game hides nothing in any period; a finished game\'s hides the table in every one', () => {
    const upcomingGame = nflGame('U', 'scheduled', NOW + 5 * 60e3, [null, null]);
    const dvr = { spoilerFree: false, rows: [], rules: [], schedules: [linked('espn:football/nfl:U', NOW + 5 * 60e3)],
        catalog: (id) => (id === 'espn:football/nfl:U' ? { start: NOW + 5 * 60e3, finished_at: null } : null) };
    const withIt = apply('nfl', nflPage([upcomingGame]), dvr, NOW);
    const without = apply('nfl', nflPage([nflGame('W', 'scheduled', NOW + 30 * H, [null, null])]), dvr, NOW);
    assert.equal('spoiler' in withIt, false, 'its own period');
    assert.equal('spoiler' in without, false, 'another period');
    const finished = { ...dvr, schedules: [linked('espn:football/nfl:F', NOW - H)], catalog: () => ({ start: NOW - 5 * H, finished_at: NOW - 2 * H }) };
    assert.deepEqual(apply('nfl', nflPage([nflGame('F', 'done', NOW - 5 * H, [30, 10])]), finished, NOW).spoiler, { hidden: true, reason: 'unwatched' });
    assert.deepEqual(apply('nfl', nflPage([nflGame('W', 'scheduled', NOW + 30 * H, [null, null])]), finished, NOW).spoiler, { hidden: true, reason: 'unwatched' });
});

// Codex on r50-mainfix (medium): a schedule past the scheduler's stop (stopsAt) records nothing, even while it is not yet
// marked missed: it hides neither the score nor the table.
test('spoilers: a linked schedule past its stopsAt, still waiting, hides no score and no table', () => {
    const page = nflPage([nflGame('G', 'done', NOW - 6 * H, [30, 10])]);
    const expired = linked('espn:football/nfl:G', NOW - 5 * H, { program_end: NOW - 2 * H, post_buffer_min: 10 });
    const out = apply('nfl', page, { spoilerFree: false, rows: [], schedules: [expired], rules: [] }, NOW);
    assert.notEqual(out.weeks[0].games[0].rec, 'unwatched');
    assert.deepEqual([out.weeks[0].games[0].home.score, out.weeks[0].games[0].away.score], [30, 10]);
    assert.equal('spoiler' in out, false);
});

// Codex on r50-mainfix (medium): schedules that cannot be read are an unknown watch state (logged, every result
// withheld), even when the recordings read fine and are empty.
test('spoilers: the schedules unreadable, the recordings read and empty: unknown, every score hidden', () => {
    const rec = require('../server/services/sportPageRec.mts');
    const rdb = require('../server/db/recordingsDb.mts'), prefs = require('../server/services/sportPagePrefs.mts'), rules = require('../server/services/recordingRules.mts');
    const real = [rdb.recordings.watchRows, rdb.scheduled.listUpcoming, prefs.stubs.follows, rules.list];
    rdb.recordings.watchRows = () => [];
    rdb.scheduled.listUpcoming = () => { throw new Error('database is locked'); };
    prefs.stubs.follows = () => ({ spoilerFree: false, sports: [] });
    rules.list = () => [];
    try {
        const out = rec.forUser('nfl', nflPage([nflGame('G', 'done', NOW - 6 * H, [30, 10])]), 'u1', NOW);
        assert.deepEqual(out.spoiler, { hidden: true, reason: 'unknown' });
        assert.deepEqual([out.weeks[0].games[0].home.score, out.weeks[0].games[0].away.score], [null, null]);
        assert.equal(out.standings.hidden, true);
    } finally { [rdb.recordings.watchRows, rdb.scheduled.listUpcoming, prefs.stubs.follows, rules.list] = real; }
});

// Codex sign-off on r50-mainfix (medium): a schedule past its effective stop, not yet marked missed, matched to the card
// by channel and airing: neither the card's mark lookup nor the all-schedules check blocks on it.
test('spoilers: an expired schedule on the game\'s channel during its airing blocks nothing', () => {
    const T = NOW - 8 * H;
    const g = { ...nflGame('G', 'done', T, [30, 10]), end: T + 3 * H, channels: [{ sourceId: 4, id: '44', stableId: null, name: 'Sports 1', start: T, end: T + 3 * H }] };
    const expired = { id: 62, status: 'waiting', title: 'Dolphins at Bills', source_id: 4, channel_item_id: '44', program_start: T, program_end: T + 3 * H,
        pre_buffer_min: 0, post_buffer_min: 10, sport_game_id: null };
    const out = apply('nfl', nflPage([g]), { spoilerFree: false, rows: [], schedules: [expired], rules: [] }, NOW);
    assert.equal(out.weeks[0].games[0].rec, null);
    assert.deepEqual([out.weeks[0].games[0].home.score, out.weeks[0].games[0].away.score], [30, 10]);
    assert.equal('spoiler' in out, false);
    // the same schedule before its stop still blocks
    const open = apply('nfl', nflPage([g]), { spoilerFree: false, rows: [], schedules: [{ ...expired, program_end: NOW + H }] , rules: [] }, NOW);
    assert.equal(open.weeks[0].games[0].rec, 'unwatched');
});

// Codex sign-off on r50-mainfix (medium): "upcoming" needs affirmative evidence. A stale `scheduled` on the page, its
// start passed, with play the catalogue confirmed: the due replay protects the table in both periods.
test('spoilers: a stale scheduled status the catalogue contradicts never exempts a due replay, in either period', () => {
    const stale = nflGame('S', 'scheduled', NOW - H, [null, null]);
    const dvr = (catalog) => ({ spoilerFree: false, rows: [], rules: [], schedules: [linked('espn:football/nfl:S', NOW - 30 * 60e3)], catalog });
    const played = () => ({ start: NOW - H, finished_at: null, played: true });
    assert.deepEqual(apply('nfl', nflPage([stale]), dvr(played), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'its own period');
    assert.deepEqual(apply('nfl', nflPage([nflGame('W', 'scheduled', NOW + 30 * H, [null, null])]), dvr(played), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'another');
    // a start passed with no play confirmed is no evidence either
    assert.deepEqual(apply('nfl', nflPage([stale]), dvr(() => null), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'no evidence');
    // affirmative evidence: its start ahead, nothing played
    const ahead = nflGame('S', 'scheduled', NOW + 5 * 60e3, [null, null]);
    const fresh = () => ({ start: NOW + 5 * 60e3, finished_at: null, played: false });
    assert.equal('spoiler' in apply('nfl', nflPage([ahead]), { ...dvr(fresh), schedules: [linked('espn:football/nfl:S', NOW + 5 * 60e3)] }, NOW), false);
});

// Codex round 2 on r50-mainfix (medium): a linked schedule past its effective stop, still listed as scheduled, is no
// `will`: no game badge and no period badge.
test('rec: an expired linked schedule gives no will badge to its game or period', () => {
    const expired = { id: 63, status: 'scheduled', sport_game_id: 'espn:soccer/eng.1:3', program_start: NOW - 10 * H, program_end: NOW - 8 * H, post_buffer_min: 0 };
    const out = apply('league', leaguePage(), { spoilerFree: false, rows: [], schedules: [expired], rules: [] }, NOW);
    assert.equal(out.rounds[1].games[0].rec, null);
    assert.deepEqual(out.periods.map(p => p.rec), [null, null]);
    const open = apply('league', leaguePage(), { spoilerFree: false, rows: [], schedules: [{ ...expired, program_start: NOW + 5 * H, program_end: NOW + 7 * H }], rules: [] }, NOW);
    assert.equal(open.rounds[1].games[0].rec, 'will');
});

// Codex round 3 on r50-mainfix (medium): a raw DVR row whose cancel is under way (cancelling: 1, status still active)
// protects nothing on a sport page.
test('spoilers: a raw linked schedule being cancelled (cancelling: 1) protects nothing', () => {
    const page = nflPage([nflGame('G', 'done', NOW - 6 * H, [30, 10])]);
    const raw = linked('espn:football/nfl:G', NOW - H, { status: 'recording', cancelling: 1 });
    const out = apply('nfl', page, { spoilerFree: false, rows: [], schedules: [raw], rules: [] }, NOW);
    assert.notEqual(out.weeks[0].games[0].rec, 'unwatched');
    assert.equal('spoiler' in out, false);
    assert.equal(apply('nfl', page, { spoilerFree: false, rows: [], schedules: [{ ...raw, cancelling: 0 }], rules: [] }, NOW).weeks[0].games[0].rec, 'unwatched');
});

// Codex round 4 on r50-mainfix (medium): the same stale `scheduled` item (catalogue: played), before and after the DVR's
// first unwatched recording row: protected both times (one upcoming rule for schedules and recordings).
test('spoilers: a stale scheduled item the catalogue says is played stays protected once its first recording row exists', () => {
    const stale = nflGame('S', 'scheduled', NOW - H, [null, null]);
    const sched = linked('espn:football/nfl:S', NOW - 30 * 60e3);
    const played = () => ({ start: NOW - H, finished_at: null, played: true });
    const src = (rows) => ({ spoilerFree: false, rows, rules: [], schedules: [sched], catalog: played });
    assert.deepEqual(apply('nfl', nflPage([stale]), src([]), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'no row yet');
    const first = row(40, 'espn:football/nfl:S', { scheduled_id: sched.id, status: 'recording', started_at: NOW - 30 * 60e3, ended_at: null,
        program_start: NOW - 30 * 60e3, program_end: NOW + 3 * H });
    assert.deepEqual(apply('nfl', nflPage([stale]), src([first]), NOW).spoiler, { hidden: true, reason: 'unwatched' }, 'its first row');
    // affirmative evidence (start ahead, nothing played): the same row protects nothing
    const ahead = nflGame('S', 'scheduled', NOW + 5 * 60e3, [null, null]);
    assert.equal('spoiler' in apply('nfl', nflPage([ahead]), { ...src([first]), catalog: () => ({ start: NOW + 5 * 60e3, finished_at: null, played: false }) }, NOW), false);
});

// Codex round 4 on r50-mainfix: the sport pages judge an item by the same catalogue-enriched target as the banners and
// C-R's cards: a recording naming a side only by a catalogue alias ("Spurs") blocks it.
test('rec: a recording naming a side only by a catalogue alias blocks the item', () => {
    const spurs = row(52, null, { title: 'Spurs Replay', source_id: 9, channel_item_id: 'q' });
    const names = (gid) => (gid === 'espn:soccer/eng.1:1' ? ['Tottenham Hotspur', 'Spurs'] : []);
    const out = apply('league', leaguePage(), { spoilerFree: false, rows: [spurs], schedules: [], rules: [], catalogNames: names }, NOW);
    assert.equal(out.rounds[0].games[0].rec, 'unwatched');
    assert.deepEqual([out.rounds[0].games[0].home.score, out.rounds[0].games[0].away.score], [null, null]);
    assert.equal(apply('league', leaguePage(), { spoilerFree: false, rows: [spurs], schedules: [], rules: [], catalogNames: () => [] }, NOW).rounds[0].games[0].rec, null);
});

// Codex round 5 on r50-mainfix (high): the competition-wide guard reads the catalogue's names of every team, whatever
// period is returned: an unwatched "Spurs Replay" hides the table on a period without that match.
test('spoilers: an alias-only recording ("Spurs") hides the table on ?period= to a round without its match', () => {
    const spurs = row(53, null, { title: 'Spurs Replay', source_id: 9, channel_item_id: 'q', program_start: NOW - 40 * H, program_end: NOW - 38 * H,
        started_at: NOW - 40 * H, ended_at: NOW - 38 * H });
    const words = (prefixes) => (prefixes.some(p => p.startsWith('espn:soccer/eng.1')) ? ['Tottenham Hotspur', 'Spurs'] : []);
    const out = apply('league', leaguePage(), { spoilerFree: false, rows: [spurs], schedules: [], rules: [], catalogWords: words }, NOW);
    assert.deepEqual(out.spoiler, { hidden: true, reason: 'unwatched' });
    assert.equal(out.standings.hidden, true);
    assert.equal('spoiler' in apply('league', leaguePage(), { spoilerFree: false, rows: [spurs], schedules: [], rules: [], catalogWords: () => [] }, NOW), false);
});
