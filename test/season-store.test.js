const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #458 (Mark, 22 Dec 2026: "store the whole season", read about once a day): the games to come of every followed
// competition, kept beside the collector's three days, for the recording rules. Shapes measured at ESPN on 22 Dec 2026.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('season-store');
const load = p => require(path.join(sandbox, 'server', p));
load('db');
const sqlite = load('db/sqlite');
const season = load('services/seasonStore.mts');
const espn = load('services/sportsScoresEspn.mts');
const dashboard = load('services/sportsDashboard.mts');

const H = 3600e3, DAY = 24 * H, NOW = Date.UTC(2026, 11, 22, 5);
const AFL = { league: 'AFL', source: 'australian-football/afl', dates: '2027' };
before(() => { dashboard.store(); });
beforeEach(() => {
    season._reset(); load('services/espnRequestPolicy.mts').reset();
    for (const t of ['sport_season_games', 'sport_season_reads', 'sports_dashboard_catalog', 'sports_score_history', 'sports_dashboard_coverage']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
});
after(() => { try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const event = (id, start, { a = 'Collingwood', b = 'Carlton', week, timeValid = true, detail = 'Scheduled', state = 'STATUS_SCHEDULED' } = {}) => ({
    id: String(id), date: new Date(start).toISOString(), ...(week ? { week: { number: week }, season: { year: 2027, type: 2 } } : {}),
    competitions: [{ id: String(id), date: new Date(start).toISOString(), timeValid, status: { type: { name: state, state: 'pre', detail, shortDetail: detail } },
        competitors: [a, b].map((n, i) => ({ id: `${id}${i}`, homeAway: i ? 'away' : 'home', team: { id: `${id}${i}`, displayName: n, name: n } })) }]
});
const save = (events, now = NOW, part = AFL) => season.save(part, { events }, espn.normalize({ events }, part.league, part.source), now);
const id = n => `espn:australian-football/afl:${n}`;
const ahead = (now = NOW, days = 400, catalogue = []) => season.withSeason(catalogue, now, days * DAY).map(g => g.id.split(':').pop());

test('the year now and, from July, the next; the leagues past 1,000 games a year by month', () => {
    const dates = (source, now) => season.partsOf('X', source, now).map(p => p.dates);
    assert.deepEqual(dates('australian-football/afl', NOW), ['2026', '2027']);
    assert.deepEqual(dates('australian-football/afl', Date.UTC(2027, 2, 1)), ['2027']);
    assert.deepEqual(dates('basketball/nba', NOW).slice(0, 3), ['202612', '202701', '202702']);
});

test('each answer is asked for once a day, oldest first, and one that failed again an hour later', () => {
    const sources = [['AFL', 'australian-football/afl']];
    assert.equal(season.nextPart(sources, NOW).dates, '2026');
    assert.equal(season.nextPart(sources, NOW).dates, '2027', 'the first one is not asked twice at once');
    save([event(1, NOW + 90 * DAY)]);
    assert.equal(season.nextPart(sources, NOW), null);
    assert.equal(season.nextPart(sources, NOW + H).dates, '2026', 'never answered: again');
    assert.equal(season.nextPart(sources, NOW + DAY + H).dates, '2026');
    assert.equal(season.nextPart(sources, NOW + DAY + H).dates, '2027');
});

test('a time ESPN has not set is never booked from: flagged, a side not known, or a whole AFL round on one day', () => {
    const monday = Date.UTC(2027, 6, 5, 2);
    const round = Array.from({ length: 9 }, (_, i) => event(100 + i, monday + (i % 3) * H, { week: 17, a: `A${i}`, b: `B${i}` }));
    const real = Array.from({ length: 9 }, (_, i) => event(200 + i, Date.UTC(2027, 5, 24, 9) + i * 5 * H, { week: 16, a: `A${i}`, b: `B${i}` }));
    save([event(1, NOW + 90 * DAY), event(2, NOW + 91 * DAY, { timeValid: false }), event(3, NOW + 92 * DAY, { detail: 'TBD' }), event(4, NOW + 93 * DAY, { a: 'TBC', b: 'TBC2' }), ...round, ...real]);
    assert.deepEqual(ahead(), ['1', ...real.map(e => e.id)]);
});

test('a moved game takes its new time, one dropped goes (left out twice), one postponed is not booked; finals added later appear', () => {
    save([event(1, NOW + 10 * DAY), event(2, NOW + 11 * DAY), event(3, NOW + 12 * DAY)]);
    save([event(1, NOW + 13 * DAY), event(3, NOW + 12 * DAY, { state: 'STATUS_POSTPONED' }), event(9, NOW + 200 * DAY)], NOW + DAY);
    assert.ok(ahead(NOW + DAY).includes('2'), 'left out once');
    save([event(1, NOW + 13 * DAY), event(3, NOW + 12 * DAY, { state: 'STATUS_POSTPONED' }), event(9, NOW + 200 * DAY)], NOW + DAY + H);
    assert.deepEqual(season.withSeason([], NOW + DAY, 400 * DAY).map(g => [g.id, g.start]), [[id(1), NOW + 13 * DAY], [id(9), NOW + 200 * DAY]]);
    save([], NOW + 2 * DAY);
    assert.equal(ahead(NOW + 2 * DAY).length, 2, 'an empty answer removes nothing');
});

// Codex on 4.4.0, round 1 (high)
test('a game ESPN lists without its teams, or an answer that cannot all be read, removes nothing', () => {
    save([event(1, NOW + 10 * DAY), event(2, NOW + 11 * DAY), event(3, NOW + 12 * DAY)]);
    const bare = event(1, NOW + 10 * DAY); bare.competitions[0].competitors = [];
    for (let d = 1; d < 4; d++) save([bare, event(3, NOW + 12 * DAY), { id: '2' }], NOW + d * DAY);
    assert.deepEqual(ahead(NOW + 3 * DAY), ['1', '2', '3']);
    for (let d = 4; d < 7; d++) save([bare, event(3, NOW + 12 * DAY)], NOW + d * DAY);
    assert.deepEqual(ahead(NOW + 6 * DAY), ['1', '3'], 'the second is really gone; the first is still listed');
});

test('an answer that leaves a game out does not make what it said before any newer', () => {
    save([event(1, NOW + 2 * DAY, { state: 'STATUS_POSTPONED' })]);
    const card = { id: id(1), league: 'AFL', start: NOW + 2 * DAY, observedAt: NOW + 12 * H }; // on again, says the collector
    for (const [what, events] of [['empty', []], ['without it', [event(5, NOW + 90 * DAY)]]]) {
        save(events, NOW + DAY);
        assert.deepEqual(season.withSeason([card], NOW + DAY, 8 * DAY).map(g => g.id), [id(1)], what);
    }
});

test('a fresher read wins: the collector\'s over an older season, the season over an old catalogue row', () => {
    const card = (n, start, observedAt) => ({ id: id(n), league: 'AFL', start, observedAt });
    save([event(1, NOW + 2 * DAY), event(2, NOW + 2 * DAY), event(3, NOW + 6 * DAY, { timeValid: false }), event(4, NOW + 5 * DAY, { timeValid: false })]);
    const seen = season.withSeason([card(1, NOW + 2 * DAY + H, NOW + 1), card(2, NOW + DAY, NOW - DAY), card(3, NOW + 6 * DAY, NOW + 1), card(4, NOW + DAY, NOW - DAY)], NOW, 8 * DAY);
    assert.deepEqual(seen.map(g => [g.id, g.start]), [[id(1), NOW + 2 * DAY + H], [id(2), NOW + 2 * DAY]],
        'not the third (a team schedule\'s card, its time not set) nor the fourth (its old time, and no new one yet)');
});

test('a game the collector has since looked for on its day and not found is not taken from the season', () => {
    save([event(1, NOW + DAY), event(2, NOW + 5 * DAY)]);
    dashboard.store().putCoverage('AFL', { from: NOW - 36 * H, to: NOW + 72 * H, at: NOW + H, listed: [] });
    assert.deepEqual(ahead(NOW + H), ['2']);
    // the season read again after that: it is listed after all
    save([event(1, NOW + DAY), event(2, NOW + 5 * DAY)], NOW + 2 * H);
    assert.deepEqual(ahead(NOW + 2 * H), ['1', '2']);
});

test('the collector reads one season answer a pass, stores it, and leaves its own catalogue alone', async () => {
    const asked = [];
    let now = NOW;
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => now, enabled: () => true, leagues: () => new Set(['AFL']), followed: () => new Map(),
        windowDemand: () => false, busy: () => false, season: true, fetchJson: async (url) => {
            const dates = /dates=(\d+)/.exec(url)[1];
            if (dates.length === 8) return { events: [] };
            asked.push(dates);
            return { events: dates === '2027' ? [event(1, NOW + 90 * DAY)] : [] };
        } });
    for (; now < NOW + 6 * H; now += 5 * 60e3) await c.refresh();
    c.stop();
    assert.deepEqual(asked, ['2026', '2027']);
    assert.deepEqual(ahead(), ['1']);
    assert.equal(dashboard.store().catalog().length, 0);
});

test('a competition nobody needs any more is forgotten, and games that are over', () => {
    save([event(1, NOW + DAY), event(2, NOW + 90 * DAY)]);
    season.prune(new Set(['AFL']), NOW + 20 * DAY);
    assert.deepEqual(ahead(NOW + 20 * DAY), ['2']);
    season.prune(new Set(), NOW + 20 * DAY);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM sport_season_games').get().n + sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM sport_season_reads').get().n, 0);
});
