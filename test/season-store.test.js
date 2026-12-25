const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #458 (Mark, 22 Dec 2026: "store the whole season", read about once a day): the games to come of every followed
// competition, kept beside the collector's three days, for the recording rules. Shapes measured at ESPN on 22 Dec 2026.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('season-store');
const load = p => require(path.join(sandbox, 'server', p));
load('db.mts');
const sqlite = load('db/sqlite.mts');
const season = load('services/seasonStore.mts');
const espn = load('services/sportsScoresEspn.mts');
const dashboard = load('services/sportsDashboard.mts');
const official = load('services/officialGames.mts');

const H = 3600e3, DAY = 24 * H, NOW = Date.UTC(2026, 11, 22, 5);
const AFL = { league: 'AFL', source: 'australian-football/afl', dates: '2027' };
before(() => { dashboard.store(); });
beforeEach(() => {
    season._reset(); load('services/espnRequestPolicy.mts').reset();
    for (const t of ['sport_games', 'sport_season_reads', 'sports_dashboard_catalog', 'sports_score_history', 'sports_dashboard_coverage']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
});
after(() => { try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const event = (id, start, { a = 'Collingwood', b = 'Carlton', week, timeValid = true, detail = 'Scheduled', state = 'STATUS_SCHEDULED' } = {}) => ({
    id: String(id), date: new Date(start).toISOString(), ...(week ? { week: { number: week }, season: { year: 2027, type: 2 } } : {}),
    competitions: [{ id: String(id), date: new Date(start).toISOString(), timeValid, status: { type: { name: state, state: state === 'STATUS_FINAL' ? 'post' : 'pre', completed: state === 'STATUS_FINAL', detail, shortDetail: detail } },
        competitors: [a, b].map((n, i) => ({ id: `${id}${i}`, homeAway: i ? 'away' : 'home', team: { id: `${id}${i}`, displayName: n, name: n } })) }]
});
const save = (events, now = NOW, part = AFL, asked = dashboard.store().nextRead()) => season.save(part, { events }, espn.normalize({ events }, part.league, part.source), now, asked);
const id = n => `espn:australian-football/afl:${n}`;
const games = (now, days = 400) => official.games(now, days * DAY).filter(g => !official.isOff(g.state)).map(g => [g.id.split(':').pop(), g.start]);
const ahead = (now = NOW, days = 400) => games(now, days).map(g => g[0]);
const card = (n, start, at = NOW, { state = 'scheduled', a = 'Collingwood', b = 'Carlton', asked = dashboard.store().nextRead() } = {}) => dashboard.store().ingestBatch([{ observedAt: at, asked, game: { id: id(n), league: 'AFL', start, end: null, title: `${a} v ${b}`,
    competitors: [a, b].map((name, i) => ({ id: `${n}${i}`, name, aliases: [name] })), snapshot: { state, progress: {}, scores: null, situation: null } } }]);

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
    assert.equal(season.nextPart(sources, NOW + DAY + H).dates, '2027', 'one that keeps failing waits behind one asked for longer ago (#530)');
    assert.equal(season.nextPart(sources, NOW + DAY + H).dates, '2026');
});

test('a list that keeps failing waits twice as long each time, six hours at most, and an hour again once read', () => {
    const sources = [['NBA', 'basketball/nba']];
    const month = dates => season.partsOf('NBA', 'basketball/nba', NOW).find(p => p.dates === dates);
    // every other month is read, so only December is left to ask for
    for (const p of season.partsOf('NBA', 'basketball/nba', NOW)) if (p.dates !== '202612') season.save(p, { events: [] }, [], NOW, dashboard.store().nextRead());
    const due = at => season.nextPart(sources, at)?.dates ?? null;
    let at = NOW;
    assert.equal(due(at), '202612');
    for (const wait of [1, 2, 4, 6, 6]) {
        assert.equal(due(at + wait * H - 1), null, `not before ${wait} h`);
        at += wait * H;
        assert.equal(due(at), '202612', `after ${wait} h`);
    }
    season.save(month('202612'), { events: [] }, [], at, dashboard.store().nextRead());
    sqlite.getDb().prepare('UPDATE sport_season_reads SET read_at = 0').run();
    for (const p of season.partsOf('NBA', 'basketball/nba', NOW)) if (p.dates !== '202612') season.save(p, { events: [] }, [], at, dashboard.store().nextRead());
    assert.equal(due(at), '202612');
    assert.equal(due(at + H), '202612', 'the wait starts again at an hour');
});

test('a time ESPN has not set is never booked from: flagged, a side not known, or a whole AFL round on one day', () => {
    const monday = Date.UTC(2027, 6, 5, 2);
    const round = Array.from({ length: 9 }, (_, i) => event(100 + i, monday + (i % 3) * H, { week: 17, a: `A${i}`, b: `B${i}` }));
    const real = Array.from({ length: 9 }, (_, i) => event(200 + i, Date.UTC(2027, 5, 24, 9) + i * 5 * H, { week: 16, a: `A${i}`, b: `B${i}` }));
    save([event(1, NOW + 90 * DAY), event(2, NOW + 91 * DAY, { timeValid: false }), event(3, NOW + 92 * DAY, { detail: 'TBD' }), event(4, NOW + 93 * DAY, { a: 'TBC', b: 'TBC2' }), ...round, ...real]);
    assert.deepEqual(ahead(), ['1', ...real.map(e => e.id)]);
});

test('a moved game takes its new time, one postponed is off; finals added later appear', () => {
    save([event(1, NOW + 10 * DAY), event(3, NOW + 12 * DAY)]);
    save([event(1, NOW + 13 * DAY), event(3, NOW + 12 * DAY, { state: 'STATUS_POSTPONED' }), event(9, NOW + 200 * DAY)], NOW + DAY);
    assert.deepEqual(games(NOW + DAY), [['1', NOW + 13 * DAY], ['9', NOW + 200 * DAY]]);
    assert.equal(official.stateOf(id(3)), 'postponed');
});

// Codex on 4.4.0, round 2 (high): only what ESPN says of a game changes it
test('a game an answer leaves out stays as it was, however many do and whatever they look like', () => {
    save([event(1, NOW + DAY), event(2, NOW + 11 * DAY), event(3, NOW + 12 * DAY, { state: 'STATUS_POSTPONED' })]);
    const bare = event(1, NOW + DAY); bare.competitions[0].competitors = [];
    for (const events of [[], [{ id: '2' }], [bare], [event(5, NOW + 90 * DAY)], [event(5, NOW + 90 * DAY)], [event(5, NOW + 90 * DAY)]]) save(events, NOW + H);
    dashboard.store().putCoverage('AFL', { from: NOW - 36 * H, to: NOW + 72 * H, at: NOW + H, listed: [] }); // nor when the collector looked on its day
    assert.deepEqual(ahead(NOW + H), ['1', '2', '5']);
    assert.equal(official.stateOf(id(3)), 'postponed');
    save([event(1, NOW + DAY, { state: 'STATUS_FINAL' })], NOW + 2 * H);
    assert.equal(official.stateOf(id(1)), 'finished', 'said to be over');
});

// #548: the collector's list was hidden for a day by one empty answer after a day without any
test('after a missed day one empty answer hides no game to come; one left out by two reads in a row goes', () => {
    const listed = () => season.coming(['AFL'], NOW, null).map(g => g.id.split(':').pop());
    save([event(1, NOW + 90 * DAY), event(2, NOW + 91 * DAY)]);
    save([], NOW + 2 * DAY);
    assert.deepEqual(listed(), ['1', '2']);
    save([event(1, NOW + 90 * DAY)], NOW + 3 * DAY);
    assert.deepEqual(listed(), ['1'], 'the second read without it');
    // read last by an older build, which did not note the read before: as that build decided
    save([event(1, NOW + 90 * DAY)], NOW + 4 * DAY);
    sqlite.getDb().prepare('UPDATE sport_season_reads SET before_at = NULL, read_at = ?').run(NOW + 6 * DAY);
    assert.deepEqual(listed(), []);
});

test('a game is said to be off though its date or a side cannot be read, by the season and the collector', async () => {
    const off = (n) => { const e = event(n, NOW + DAY, { state: 'STATUS_POSTPONED' }); e.date = e.competitions[0].date = 'TBD'; if (n === 2) e.competitions[0].competitors.pop(); return e; };
    save([event(1, NOW + DAY), event(2, NOW + DAY)]);
    save([off(1), off(2)]);
    assert.deepEqual([1, 2].map(n => [official.stateOf(id(n)), official.game(id(n)).start]), [['postponed', NOW + DAY], ['postponed', NOW + DAY]]);
    card(3, NOW + DAY, NOW - H);
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => NOW, enabled: () => true, leagues: () => new Set(['AFL']), followed: () => new Map(),
        windowDemand: () => false, busy: () => false, fetchJson: async () => ({ events: [off(3)] }) });
    await c.refresh(); c.stop();
    assert.equal(official.stateOf(id(3)), 'postponed');
});

test('the one asked for last wins, whichever: of the time, the state and the sides', () => {
    const say = { season: (start, o) => save([event(1, start, o)]), card: (start, o = {}) => card(1, start, NOW + 1, { ...o, state: { STATUS_POSTPONED: 'postponed', STATUS_CANCELED: 'cancelled' }[o.state] || o.state || 'scheduled' }) };
    for (const [first, then] of [['season', 'card'], ['card', 'season']]) for (const state of [undefined, 'STATUS_POSTPONED', 'STATUS_CANCELED']) for (const before of [undefined, 'STATUS_POSTPONED']) {
        for (const t of ['sport_games', 'sports_dashboard_catalog', 'sports_score_history']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
        say[first](NOW + 2 * DAY, before && { state: before }); say[then](NOW + 3 * DAY, { a: 'Sydney', ...(state && { state }) });
        const g = official.game(id(1));
        assert.deepEqual([g.start, g.state, g.competitors[0].name], [NOW + 3 * DAY, { STATUS_POSTPONED: 'postponed', STATUS_CANCELED: 'cancelled' }[state] || 'scheduled', 'Sydney'], `${first} then ${then}: ${before} -> ${state}`);
    }
});

test('a slow answer, or a clock put back, does not make an older word the newer one', () => {
    const slow = dashboard.store().nextRead();
    card(1, NOW + 2 * DAY, NOW);
    save([event(1, NOW + DAY)], NOW + H, AFL, slow); // asked for before, stored after
    assert.equal(official.game(id(1)).start, NOW + 2 * DAY);
    save([event(1, NOW + 4 * DAY)], NOW - 5 * H); // asked for after, the clock five hours back
    assert.equal(official.game(id(1)).start, NOW + 4 * DAY);
    const late = dashboard.store().nextRead();
    card(2, NOW + 2 * DAY, NOW); card(2, NOW + DAY, NOW + 5000, { asked: late }); // two of the collector's own, in reverse
    assert.equal(official.game(id(2)).start, NOW + 2 * DAY);
});

test('played or over is the collector\'s word, until the season gives the game a later date', () => {
    for (const state of ['live', 'finished']) {
        card(1, NOW - 2 * H, NOW, { state });
        save([event(1, NOW - 2 * H)]);
        assert.equal(official.stateOf(id(1)), state);
        save([event(1, NOW + 5 * DAY)]);
        assert.deepEqual([official.stateOf(id(1)), official.game(id(1)).start], ['scheduled', NOW + 5 * DAY]);
        for (const t of ['sport_games', 'sports_dashboard_catalog', 'sports_score_history']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
    }
});

test('a time not settled is not gone by: the season\'s, or a team schedule\'s of a game far ahead', () => {
    save([event(3, NOW + 6 * DAY, { timeValid: false }), event(4, NOW + 5 * DAY, { timeValid: false })]);
    card(3, NOW + 6 * DAY); card(4, NOW + DAY, NOW, { asked: 0 });
    assert.deepEqual(ahead(NOW, 8), []);
    assert.deepEqual(official.games(NOW, 8 * DAY, { open: true }).map(g => g.startKnown), [false, false]);
    save([event(4, NOW + 5 * DAY)]);
    assert.deepEqual(ahead(NOW, 8), ['4']);
});

test('a change of the next days is passed on once stored, and gives the fixtures another number; the same again does not', () => {
    const heard = [];
    official.onChange(() => heard.push(official.stateOf(id(1))));
    const said = (events) => { heard.length = 0; const was = official.revision(); save(events); return [heard.slice(), official.revision() !== was]; };
    assert.deepEqual(said([event(1, NOW + DAY)]), [['scheduled'], true]);
    assert.deepEqual(said([event(1, NOW + DAY)]), [[], false]);
    assert.deepEqual(said([event(1, NOW + DAY, { state: 'STATUS_POSTPONED' })]), [['postponed'], true]);
    assert.deepEqual(said([event(1, NOW + 60 * DAY)]), [['scheduled'], true]);
    assert.deepEqual(said([event(1, NOW + 61 * DAY)]), [[], false], 'far ahead: the daily pass is soon enough');
    official.onChange(null);
    const was = official.revision();
    card(1, NOW + DAY, NOW); assert.notEqual(official.revision(), was);
    const same = official.revision(); card(1, NOW + DAY, NOW + 1000); assert.equal(official.revision(), same);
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

test('a competition nobody needs any more is forgotten, and games a week past', () => {
    save([event(1, NOW + DAY), event(2, NOW + 90 * DAY)]);
    season.prune(new Set(['AFL']), NOW + 20 * DAY);
    assert.deepEqual(ahead(NOW + 20 * DAY), ['2']);
    season.prune(new Set(), NOW + 20 * DAY);
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM sport_games').get().n + sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM sport_season_reads').get().n, 0);
});

// ---- Codex on 4.4.0, round 3: one row a game, each fact by its own request ----

/** One pass of the collector over these scoreboard days ("20261222": events), team schedules and all else empty. */
async function collect(days, { now = NOW, schedule = null, follow = null, passes = 1 } = {}) {
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => now, enabled: () => true, leagues: () => new Set(['AFL']), followed: () => new Map(follow ? [['AFL', new Set([follow])]] : []),
        roster: () => [{ id: '77', displayName: follow }], windowDemand: () => false, busy: () => false,
        fetchJson: async (url) => (url.includes('/teams/') ? { events: schedule || [] } : { events: days[/dates=(\d+)/.exec(url)?.[1]] || [] }) });
    for (let i = 0; i < passes; i++, now += 60e3) await c.refresh();
    return c;
}

test('a newer answer that changes a game is passed on, though the other reader said it last (H3)', () => {
    card(1, NOW + DAY);
    const heard = [], was = official.revision();
    official.onChange(news => heard.push([news.on, news.off]));
    try {
        save([event(1, NOW + DAY, { state: 'STATUS_POSTPONED' })]);
        card(1, NOW + DAY, NOW + 1000);
        save([event(1, NOW + 2 * DAY)]);
    } finally { official.onChange(null); }
    assert.deepEqual(heard, [[false, true], [true, false], [true, false]]);
    assert.equal(official.revision(), was + 3);
});

test('a time the collector\'s own answer flags is not settled; one it says nothing of is, inside its days (H4)', async () => {
    (await collect({ 20261223: [event(1, NOW + DAY, { timeValid: false }), event(2, NOW + DAY, { a: 'Sydney', b: 'Geelong' })] })).stop();
    assert.deepEqual([1, 2].map(n => official.game(id(n)).startKnown), [false, true]);
    save([event(3, NOW + 30 * DAY, { timeValid: false })]);
    card(3, NOW + 30 * DAY);
    assert.equal(official.game(id(3)).startKnown, false, 'a card far ahead cannot tell: the season\'s word on that time stands');
});

test('a game said to be postponed with no date is off, though only the season, or nobody, had it (H5)', async () => {
    const bare = (n) => { const e = event(n, NOW + DAY, { state: 'STATUS_POSTPONED' }); e.date = e.competitions[0].date = 'TBD'; e.competitions[0].competitors = []; return e; };
    save([event(1, NOW + DAY)]);
    (await collect({ 20261223: [bare(1), bare(2)] })).stop();
    assert.deepEqual([1, 2].map(n => official.stateOf(id(n))), ['postponed', 'postponed']);
    assert.equal(official.game(id(2)), null, 'nothing else is known of it');
    save([event(2, NOW + DAY)], NOW, AFL, 0);
    assert.deepEqual([official.game(id(2)).state, official.game(id(2)).start], ['postponed', NOW + DAY], 'the rest comes: its state stays the newer word');
});

test('the newest of the collector\'s own answers decides, whichever day it is of and whatever its clock says (H8)', async () => {
    const store = dashboard.store(), fact = (n, start, asked) => official.cardFact(espn.normalize({ events: [event(n, start)] }, 'AFL', AFL.source)[0], asked, false, NOW);
    const [old, newer] = [store.nextRead(), store.nextRead()];
    for (const facts of [[fact(1, NOW + DAY, old), fact(1, NOW + 2 * DAY, newer)], [fact(1, NOW + 2 * DAY, newer), fact(1, NOW + DAY, old)]]) {
        sqlite.getDb().prepare('DELETE FROM sport_games').run();
        store.ingestBatch([], { facts, now: NOW });
        assert.equal(official.game(id(1)).start, NOW + 2 * DAY);
    }
    // one pass, the game under two days: the page's card is today's; the official game is the later request's
    let last = null;
    const c = dashboard.createCollector({ store, clock: () => NOW, enabled: () => true, leagues: () => new Set(['AFL']), followed: () => new Map(), windowDemand: () => false, busy: () => false,
        fetchJson: async (url) => { const day = /dates=2026122([23])/.exec(url)?.[1]; if (!day) return { events: [] }; last = day === '2' ? NOW + 5 * H : NOW + 26 * H; return { events: [event(5, last)] }; } });
    await c.refresh(); c.stop();
    assert.equal(store.game(id(5)).start, NOW + 5 * H);
    assert.equal(last, NOW + 26 * H, 'asked for last');
    assert.equal(official.game(id(5)).start, last);
});

test('an older season answer changes nothing a newer one said, whatever else it holds (H9)', () => {
    const older = dashboard.store().nextRead();
    save([event(1, NOW + 3 * DAY, { state: 'STATUS_POSTPONED' })]);
    save([event(1, NOW + DAY)], NOW + H, AFL, older);
    assert.deepEqual([official.stateOf(id(1)), official.game(id(1)).start], ['postponed', NOW + 3 * DAY]);
    save([event(1, NOW + DAY, { state: 'STATUS_FINAL' })], NOW + H, AFL, older);
    assert.equal(official.stateOf(id(1)), 'postponed');
});

test('a team schedule that leaves a game out does not take it from the official games (M1)', async () => {
    card(1, NOW + 20 * DAY, NOW - 1000);
    (await collect({}, { passes: 6, follow: 'Collingwood', schedule: [event(2, NOW + 30 * DAY)] })).stop();
    assert.equal(dashboard.store().game(id(1)), null, 'off its team\'s page');
    assert.equal(official.game(id(1))?.start, NOW + 20 * DAY);
});

test('an upgrade starts from the collector\'s catalogue, and what an older build heard since wins', () => {
    const d = sqlite.getDb(), meta = { id: id(1), league: 'AFL', start: NOW + DAY, title: 'Collingwood v Carlton', competitors: [{ id: '10', name: 'Collingwood', aliases: [] }, { id: '11', name: 'Carlton', aliases: [] }] };
    const old = (start, at) => d.prepare('INSERT OR REPLACE INTO sports_dashboard_catalog VALUES (?, ?, ?, ?, ?, NULL)').run(id(1), 'AFL', start, JSON.stringify({ ...meta, start }), at);
    old(NOW + DAY, NOW); official.prepare(d);
    assert.deepEqual([official.game(id(1)).start, official.game(id(1)).startKnown], [NOW + DAY, true]);
    save([event(1, NOW + 2 * DAY)], NOW + H);
    official.prepare(d);
    assert.equal(official.game(id(1)).start, NOW + 2 * DAY, 'the catalogue\'s row is the older word');
    old(NOW + 3 * DAY, NOW + 5 * H); official.prepare(d);
    assert.equal(official.game(id(1)).start, NOW + 3 * DAY, 'a rollback: read by the older build after');
});

// 4.4.0, independent review: an answer comes after its pass began, so a row's own time is no sign of another build
test('a restart changes nothing the fixtures said: not a time not settled, a postponement, nor the newer answer', () => {
    const d = sqlite.getDb(), store = dashboard.store(), late = NOW + 5000;
    const both = (n, start, { open = false, state } = {}) => { const [game] = espn.normalize({ events: [event(n, start, state ? { state } : {})] }, 'AFL', AFL.source), asked = store.nextRead();
        store.ingestBatch([{ game, observedAt: late, asked }], { facts: [official.cardFact(game, asked, open, NOW)], now: NOW }); };
    both(1, NOW + DAY, { open: true });
    both(2, NOW + DAY);
    save([event(2, NOW + 2 * DAY)]);
    both(3, NOW + DAY);
    save([event(3, NOW + DAY, { state: 'STATUS_POSTPONED' })]);
    const all = () => d.prepare('SELECT id, start, settled, was, state FROM sport_games ORDER BY id').all(), was = all(), asked = store.nextRead();
    for (let i = 0; i < 2; i++) official.prepare(d);
    assert.deepEqual(all(), was);
    assert.equal(store.nextRead(), asked + 1, 'and gives nothing a newer number');
    // an older build did run: its row is the newest word, but says nothing of a time held as not settled
    d.prepare('UPDATE sports_dashboard_catalog SET observed_at = observed_at + 1 WHERE id = ?').run(id(1));
    official.prepare(d);
    assert.equal(official.game(id(1)).startKnown, false);
    // a game only the season had, which an older build then heard of: the newest word, for good
    save([event(4, NOW + 2 * DAY)]);
    d.prepare('INSERT INTO sports_dashboard_catalog SELECT ?, league, ?, json_set(data, \'$.id\', ?, \'$.start\', ?), observed_at, NULL FROM sports_dashboard_catalog WHERE id = ?').run(id(4), NOW + DAY, id(4), NOW + DAY, id(2));
    official.prepare(d);
    assert.equal(official.game(id(4)).start, NOW + DAY);
});
