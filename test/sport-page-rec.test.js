const { test } = require('node:test');
const assert = require('node:assert/strict');

// #377 (round 50, C-AA): a sport page's per-account `rec` on items and periods, and spoilers, laid over the shared page
// at the route layer. The old pages have no `rec`, no `spoiler`, and send every score.
const { apply } = require('../server/services/sportPageRec');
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
    assert.equal(out.standings.groups.length, 1, 'the table is still sent; clients show "Hidden until you\'ve watched"');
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
    // the schedule C-R matches to the card (still recording, no row of it yet: a part not watched)
    check(apply('league', page(), { spoilerFree: false, rows: [], rules: [], schedules: [{ id: 7, status: 'recording', source_id: 1, channel_item_id: '5',
        channel_stable_id: null, program_start: NOW - 20 * H, program_end: NOW - 18 * H, sport_game_id: null }] }, NOW), 'schedule');
    // a recording of something else on another channel is not the game's
    const other = apply('league', page(), { spoilerFree: false, rows: [row(22, null, { title: 'Film', source_id: 2, channel_item_id: '9' })], schedules: [], rules: [] }, NOW);
    assert.equal('spoiler' in other, false);
    assert.equal(other.rounds[0].games[0].home.score, '2');
});
