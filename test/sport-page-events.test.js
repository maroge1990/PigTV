const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const express = require('express');

// 0428 (C-V, #197, D-43): the tennis, golf, UFC, IndyCar and NASCAR pages, from ESPN's free feeds as captured on
// 1 Nov 2026 about 09:00 UTC (test/fixtures/espn-events, trimmed to the fields read): the WTA's Guangzhou final in its
// first set (4–5) and Chennai's qualifying; the ATP's Paris Masters; the PGA Tour's Mexico Open after round 3 (its
// scoreboard and its leaderboard); the UFC night of 31 Oct and the next one; NASCAR's Martinsville week; IndyCar's season
// over (its last race 6 Sep). The old code has no such page.
const pe = require('../server/services/sportPageEvents.mts');
const fx = (name, dir = 'espn-events') => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', dir, `${name}.json`), 'utf8'));
const NOW = Date.parse('2026-11-01T09:30:00Z');
const MIN = 60000, H = 60 * MIN;
let asked;

const ROUTES = [
    [/tennis\/wta\/scoreboard$/, 'tennis-wta-2026-11-01'], [/tennis\/atp\/scoreboard$/, 'tennis-atp-2026-11-01'],
    [/golf\/pga\/scoreboard$/, 'golf-pga-scoreboard-2026-11-01'], [/golf\/leaderboard\?league=pga$/, 'golf-pga-leaderboard-2026-11-01'],
    [/mma\/ufc\/scoreboard\?dates=20261029-20261108$/, 'ufc-2026-10-29-2026-11-08'],
    [/nascar-premier\/scoreboard$/, 'nascar-scoreboard-2026-11-01'], [/nascar-premier\/scoreboard\?dates=20261029-20261108$/, 'nascar-2026-10-29-2026-11-08'],
    [/nascar-premier\/scoreboard\?dates=20261024-20261026$/, 'nascar-2026-10-25'], [/nascar-premier\/scoreboard\?dates=20261107-20261109$/, 'nascar-2026-11-08'],
    [/irl\/scoreboard$/, 'irl-scoreboard-2026-11-01'], [/irl\/scoreboard\?dates=20260905-20260907$/, 'irl-2026-09-06']
];
function stub(overrides = {}) {
    asked = [];
    pe.fetcher.get = async (url) => {
        asked.push(url);
        for (const [re, answer] of Object.entries(overrides)) if (new RegExp(re).test(url)) return typeof answer === 'function' ? answer(url) : answer;
        for (const [re, name] of ROUTES) if (re.test(url)) return { ok: true, json: fx(name) };
        if (/irl\/scoreboard\?dates=/.test(url)) return { ok: true, json: { events: [] } };
        return { ok: false, error: 'HTTP 400' };
    };
}
beforeEach(() => { pe.reset(); stub(); });
const KEYS = ['id', 'name', 'start', 'end', 'status', 'venue', 'followed'];

test('leagues: the five sports\' catalogue leagues, any case; anything else is null', () => {
    assert.deepEqual(pe.LEAGUES, ['Grand Slams', 'ATP Tour', 'WTA Tour', 'Majors', 'PGA Tour', 'DP World Tour', 'LIV', 'LPGA', 'UFC', 'IndyCar', 'NASCAR']);
    assert.equal(pe.leagueOf('wta tour'), 'WTA Tour');
    assert.equal(pe.leagueOf(' UFC '), 'UFC');
    for (const no of ['EPL', 'F1', 'MotoGP', 'Tennis', '', null, undefined, ['UFC']]) assert.equal(pe.leagueOf(no), null, String(no));
});

test('tennis: every match flat with its draw, round, court, players in order (seed, country, winner) and set scores; draws by round', async () => {
    const p = await pe.page('WTA Tour', NOW, { names: ['Harriet Dart', 'peangtarn plipuech'] });
    assert.deepEqual(Object.keys(p), ['available', 'league', 'sport', 'kind', 'updatedAt', 'events', 'periodEvent', 'periods', 'counts', 'offSeason']);
    assert.deepEqual([p.available, p.league, p.sport, p.kind, p.updatedAt], [true, 'WTA Tour', 'Tennis', 'tennis', NOW]);
    assert.deepEqual(p.events.map(e => [e.id, e.name, e.status]), [['espn:tennis/wta:232-2026', 'Guangzhou Open', 'live'], ['espn:tennis/wta:889-2026', 'Chennai Open', 'live']],
        'the C-R cards\' ids and states');
    const [gz, chennai] = p.events;
    for (const k of [...KEYS, 'matches', 'draws']) assert.ok(k in gz, k);
    assert.deepEqual(gz.venue, { name: 'Guangzhou, China PR', city: 'Guangzhou', country: 'China PR' });
    const final = gz.matches.find(m => m.round === 'Final');
    // The live check (D-43): the set in play is in the linescores, games so far; no point score or server.
    assert.deepEqual(final, { id: final.id, draw: "Women's Singles", round: 'Final', start: Date.parse('2026-11-01T08:35Z'), status: 'live', court: 'Center Court',
        players: [{ name: 'Lilli Tagger', seed: 4, country: 'Austria', winner: null }, { name: 'Harriet Dart', seed: null, country: 'Great Britain', winner: null }],
        sets: [[5, 4]] });
    const semi = gz.matches.find(m => m.draw === "Women's Singles" && m.round === 'Semifinal');
    assert.deepEqual(semi.sets, [[7, 5], [6, 7], [0, 6]], 'sets by player, in the players\' order');
    assert.deepEqual(semi.players.map(x => [x.name, x.winner]), [['Xinran Sun', false], ['Harriet Dart', true]]);
    const doubles = gz.matches.find(m => m.draw === "Women's Doubles" && m.round === 'Quarterfinal');
    assert.deepEqual(doubles.players[0], { name: 'Mariia Kozyreva / Maia Lumsden', seed: 1, country: null, winner: false }, 'a pair: names joined, the seed; a country only when both share it');
    assert.equal(gz.matches.find(m => m.round === 'Semifinal' && m.draw === "Women's Doubles").players[1].country, 'Chinese Taipei');
    assert.deepEqual(gz.matches.map(m => m.start), gz.matches.map(m => m.start).slice().sort((a, b) => a - b), 'matches by start');
    assert.deepEqual(gz.draws.map(d => [d.name, d.rounds.map(r => r.name)]), [["Women's Singles", ['Round 2', 'Quarterfinal', 'Semifinal', 'Final']], ["Women's Doubles", ['Quarterfinal', 'Semifinal']]]);
    assert.deepEqual(gz.draws[0].rounds[3].matchIds, [final.id]);
    assert.ok(gz.draws.every(d => d.rounds.every(r => r.matchIds.every(id => gz.matches.some(m => m.id === id)))));
    // A walkover: finished, its winner, no sets. A retirement: finished with the sets as they stood. Scheduled: no sets, no
    // winner, the court when ESPN has one.
    const wo = gz.matches.find(m => m.round === 'Round 2');
    assert.deepEqual([wo.status, wo.sets, wo.players.map(x => [x.name, x.winner])], ['finished', null, [['Claire Liu', true], ['Katerina Siniakova', false]]]);
    const ret = chennai.matches.find(m => m.round === 'Qualifying 1st Round');
    assert.deepEqual([ret.status, ret.sets, ret.players.map(x => x.winner)], ['finished', [[1, 6], [1, 2]], [false, true]]);
    const later = chennai.matches.filter(m => m.status === 'scheduled');
    assert.ok(later.length >= 3 && later.every(m => m.sets === null && m.players.every(x => x.winner === null)));
    assert.ok(later.some(m => m.court === null));
    assert.deepEqual(chennai.draws[0].rounds.map(r => r.name), ['Qualifying 1st Round', 'Qualifying Final', 'Round 1'], 'qualifying before the main draw');
    // Followed: the account's names found in the event, as the event spells them (accents and case aside), a doubles player too.
    assert.deepEqual(gz.followed, ['Harriet Dart']);
    assert.deepEqual(chennai.followed, ['Peangtarn Plipuech']);
    assert.equal(JSON.stringify(p).includes('espncdn'), false, 'no ESPN image addresses (flags are country names)');
    assert.equal(JSON.stringify(p).includes('players":["'), false, 'the internal name list never leaves');
});

test('tennis: a player not drawn yet is null; ATP Tour leaves a major out and Grand Slams takes only it', async () => {
    const atp = await pe.page('ATP Tour', NOW);
    const paris = atp.events.find(e => e.name === 'Rolex Paris Masters');
    assert.equal(paris.status, 'break');
    assert.equal(paris.breakLabel, 'Between matches');
    const r2 = paris.matches.find(m => m.draw === "Men's Singles" && m.round === 'Round 2');
    assert.deepEqual(r2.players.map(x => x.name), [null, null], 'TBD is no name');
    assert.equal(paris.matches.find(m => m.draw === "Men's Doubles" && m.round === 'Round 2').players.find(x => x.seed === 1).name, 'Harri Heliovaara / Henry Patten');
    assert.deepEqual(paris.matches.find(m => m.round === 'Qualifying 1st Round').sets, [[1, 6], [6, 7]], 'a tiebreak set is its games');
    assert.deepEqual(paris.draws[0].rounds.map(r => r.name), ['Qualifying 1st Round', 'Round 1', 'Round 2']);
    pe.reset();
    stub({ 'tennis/atp/scoreboard$': () => ({ ok: true, json: fx('tennis-atp-australian-open-2026', 'espn-individual') }) });
    assert.deepEqual((await pe.page('ATP Tour', NOW)).events, []);
    const slams = await pe.page('Grand Slams', NOW);
    assert.deepEqual(slams.events.map(e => e.name), ['Australian Open']);
    assert.deepEqual(slams.events[0].draws.map(d => d.name), ["Women's Singles", "Men's Singles", "Men's Doubles", "Women's Doubles", 'Mixed Doubles'], 'men\'s and women\'s draws together');
});

test('golf: the whole field in position order, positions and cuts from the leaderboard, each round\'s strokes; a round in play is null', async () => {
    const p = await pe.page('PGA Tour', NOW, { names: ['Ben Griffin'] });
    assert.deepEqual([p.sport, p.kind], ['Golf', 'golf']);
    const [mx] = p.events;
    assert.deepEqual([mx.id, mx.name, mx.status, mx.breakLabel, mx.round], ['espn:golf/pga:401850978', 'VidantaWorld Mexico Open', 'break', 'Round 3 complete', 3]);
    for (const k of [...KEYS, 'round', 'leaderboard']) assert.ok(k in mx, k);
    assert.equal(mx.fieldCount, mx.leaderboard.length, '#377: the whole field, for "All N players"');
    assert.deepEqual(mx.leaderboard.slice(0, 4), [
        { pos: '1', name: 'Andrew Novak', country: 'USA', toPar: '-23', rounds: [67, 61, 62, null], status: null },
        { pos: '2', name: 'Matthieu Pavon', country: 'France', toPar: '-17', rounds: [65, 66, 65, null], status: null },
        { pos: '3', name: 'Doug Ghim', country: 'USA', toPar: '-16', rounds: [65, 68, 64, null], status: null },
        { pos: 'T4', name: 'Pierceson Coody', country: 'USA', toPar: '-15', rounds: [65, 69, 64, null], status: null }]);
    assert.deepEqual(mx.leaderboard.slice(-2), [{ pos: null, name: 'Eli Ortego', country: 'USA', toPar: '+4', rounds: [71, 75, null, null], status: 'cut' },
        { pos: null, name: 'Billy Horschel', country: 'USA', toPar: 'E', rounds: [null, null, null, null], status: 'cut' }]);
    assert.deepEqual(mx.followed, ['Ben Griffin']);
    assert.ok(asked.some(u => /golf\/leaderboard\?league=pga$/.test(u)));
    assert.equal(/tee|hole|thru/i.test(JSON.stringify(mx.leaderboard)), false, 'no tee times or hole (D-43)');

    // Round 4 under way: Novak's nine holes so far are not a round's strokes.
    pe.reset();
    const sb = fx('golf-pga-scoreboard-2026-11-01');
    const novak = sb.events[0].competitions[0].competitors[0];
    novak.linescores.push({ value: 33, displayValue: '-3', period: 4, linescores: Array.from({ length: 9 }, (_, i) => ({ value: 4, period: i + 1 })) });
    stub({ 'golf/pga/scoreboard$': { ok: true, json: sb }, 'golf/leaderboard': { ok: false, error: 'HTTP 503' } });
    const without = (await pe.page('PGA Tour', NOW)).events[0];
    assert.deepEqual(without.leaderboard[0].rounds, [67, 61, 62, null]);
    assert.ok(without.leaderboard.every(r => r.pos === null && r.status === null), 'without the leaderboard, no position or cut is worked out');
    assert.equal(without.leaderboard.length, 8, 'the field still');
});

test('UFC: the bouts in the feed\'s order, the main card the ones that start last, each finished bout\'s winner, round and clock', async () => {
    const p = await pe.page('UFC', NOW, { names: ['Lucia Szabova', 'Tom Nolan'] });
    assert.deepEqual([p.sport, p.kind], ['Combat', 'fight']);
    assert.deepEqual(p.events.map(e => [e.id, e.status]), [['espn:mma/ufc:600061420', 'finished'], ['espn:mma/ufc:600061268', 'scheduled']]);
    const [night, next] = p.events;
    for (const k of [...KEYS, 'bouts']) assert.ok(k in night, k);
    assert.deepEqual(night.venue, { name: 'Meta APEX', city: 'Las Vegas', country: 'USA' });
    assert.deepEqual(night.bouts.map(b => [b.weightClass, b.card]), [['W Flyweight', 'prelims'], ['W Strawweight', 'prelims'], ['Welterweight', 'main'], ['Lightweight', 'main']]);
    assert.deepEqual(night.bouts[3], { id: '401921310', start: Date.parse('2026-11-01T00:00Z'), status: 'finished', weightClass: 'Lightweight', card: 'main', part: 'main',
        fighters: [{ name: 'Renato Moicano', winner: false }, { name: 'Tom Nolan', winner: true }], result: { round: 3, clock: '1:28' } });
    assert.deepEqual(night.followed, ['Lucia Szabová', 'Tom Nolan'], 'as the card spells them');
    assert.deepEqual(next.bouts.map(b => [b.card, b.status, b.result, b.fighters.map(f => f.winner)]),
        [['prelims', 'scheduled', null, [null, null]], ['main', 'scheduled', null, [null, null]]]);
    assert.equal(/method|record|decision|kotko/i.test(JSON.stringify(p)), false, 'no method or record (D-43)');
    // One start time for every bout: all of it is the main card.
    pe.reset();
    const one = fx('ufc-2026-10-29-2026-11-08');
    for (const b of one.events[0].competitions) b.date = '2026-11-01T00:00Z';
    stub({ 'mma/ufc/scoreboard': { ok: true, json: one } });
    assert.deepEqual((await pe.page('UFC', NOW)).events[0].bouts.map(b => b.card), ['main', 'main', 'main', 'main']);
});

test('NASCAR: the entry list alphabetical, the last winner from the calendar\'s race by its day, the next race with its own time', async () => {
    const p = await pe.page('NASCAR', NOW, { names: ['Kyle Larson'] });
    assert.deepEqual([p.sport, p.kind], ['Motorsport', 'race']);
    assert.deepEqual(Object.keys(p), ['available', 'league', 'sport', 'kind', 'updatedAt', 'events', 'lastWinner', 'next', 'periodEvent', 'periods', 'counts', 'offSeason']);
    const [mart] = p.events;
    assert.deepEqual([mart.id, mart.status, mart.start], ['espn:racing/nascar-premier:202611010020', 'scheduled', Date.parse('2026-11-01T19:00Z')]);
    assert.deepEqual(mart.entryList, [{ name: 'Austin Cindric' }, { name: 'Denny Hamlin' }, { name: 'Joey Logano' }, { name: 'Kyle Larson' }, { name: 'Ty Gibbs' }]);
    assert.deepEqual(mart.followed, ['Kyle Larson']);
    assert.deepEqual(p.lastWinner, { name: 'Kyle Larson', race: 'NASCAR Cup Series at Talladega', date: Date.parse('2026-10-25T18:00Z') });
    assert.deepEqual(p.next, { name: 'NASCAR Cup Series at Martinsville', start: Date.parse('2026-11-01T19:00Z') }, 'this week\'s, at its own time (the calendar says 22:00)');
    assert.ok(asked.some(u => /dates=20261024-20261026$/.test(u)), 'the last race asked for by its days');

    // The day after: Martinsville won, so it is the last winner, and the next race (Miami) is asked for by its day.
    pe.reset();
    const week = fx('nascar-2026-10-29-2026-11-08');
    const race = week.events[0];
    race.status = race.competitions[0].status = { type: { name: 'STATUS_FINAL', state: 'post', completed: true } };
    race.competitions[0].competitors[2].winner = true;
    stub({ 'nascar-premier/scoreboard\\?dates=20261030-20261109$': { ok: true, json: week } });
    const after = await pe.page('NASCAR', Date.parse('2026-11-02T09:30Z'));
    assert.deepEqual(after.lastWinner, { name: 'Kyle Larson', race: 'NASCAR Cup Series at Martinsville', date: Date.parse('2026-11-01T19:00Z') });
    assert.deepEqual(after.next, { name: 'NASCAR Cup Series at Miami', start: Date.parse('2026-11-08T20:00Z') }, 'the race\'s own time, not the calendar\'s 23:00');
    assert.equal(/running|standing|practice|number|team/i.test(JSON.stringify(after)), false, 'nothing the feed lacks (D-43)');
});

test('IndyCar after its season: no event this week, the last race\'s winner, no next race; quiet, so kept an hour', async () => {
    const p = await pe.page('IndyCar', NOW);
    assert.deepEqual(p.events, []);
    assert.deepEqual(p.lastWinner, { name: 'Scott McLaughlin', race: 'Grand Prix of Monterey', date: Date.parse('2026-09-06T18:30Z') });
    assert.equal(p.next, null);
    const n = asked.length;
    await pe.page('IndyCar', NOW + 30 * MIN);
    assert.equal(asked.length, n, 'kept');
    await pe.page('IndyCar', NOW + 61 * MIN);
    await new Promise(r => setImmediate(r));
    assert.ok(asked.length > n, 'asked again after an hour');
});

test('0428 Codex round 1: a quiet answer is never kept past the next start, so play is not missed for an hour', async () => {
    const first = await pe.page('NASCAR', NOW);
    const start = [...first.events.map(e => e.start), first.next?.start].filter(t => Number.isFinite(t) && t > NOW).sort((a, b) => a - b)[0];
    assert.ok(start, 'the sample has a start to come');
    pe.reset();
    await pe.page('NASCAR', start - MIN);
    const n = asked.length;
    await pe.page('NASCAR', start + 30 * MIN);
    await new Promise(r => setImmediate(r));
    assert.ok(asked.length > n, 'asked again once the event has started');
});

test('cache: 10 min while an event is on; a stale answer is served while one refresh runs; a failed refresh keeps the last good one', async () => {
    await pe.page('WTA Tour', NOW);
    const n = asked.length;
    assert.equal(n, 1);
    await pe.page('WTA Tour', NOW + 9 * MIN);
    assert.equal(asked.length, n, 'fresh for 10 min while a tournament is on');
    let release;
    stub({ 'tennis/wta': () => new Promise(resolve => { release = () => resolve({ ok: false, error: 'HTTP 503' }); }) });
    const stale = await pe.page('WTA Tour', NOW + 11 * MIN);
    assert.equal(stale.updatedAt, NOW, 'the stale answer, at once');
    await pe.page('WTA Tour', NOW + 12 * MIN);
    assert.equal(asked.length, 1, 'one refresh at a time');
    release();
    await new Promise(r => setImmediate(r));
    const kept = await pe.page('WTA Tour', NOW + 13 * MIN);
    assert.equal(kept.available, true);
    assert.equal(kept.events.length, 2, 'the last good answer stays');
    // Leagues are kept apart: the ATP is asked for itself.
    stub();
    await pe.page('ATP Tour', NOW + 13 * MIN);
    assert.deepEqual(asked.map(u => u.replace(/.*sports\//, '')), ['tennis/atp/scoreboard']);
});

test('available: false when ESPN cannot answer and nothing is kept; nothing is fetched until a page is asked for', async () => {
    assert.equal(asked.length, 0);
    stub({ '.': { ok: false, error: 'timed out' } });
    for (const league of ['WTA Tour', 'PGA Tour', 'UFC', 'NASCAR']) assert.deepEqual(await pe.page(league, NOW), { available: false }, league);
    // A cold request waits only so long.
    pe.reset();
    pe.tuning.coldWaitMs = 20;
    try {
        stub({ '.': () => new Promise(() => {}) });
        assert.deepEqual(await pe.page('LPGA', NOW), { available: false });
    } finally { pe.tuning.coldWaitMs = pe.TUNING.coldWaitMs; }
});

test('route: GET /api/sports/pages/events: the flag, signed in only, 400 outside the five sports, the account\'s followed names', async (t) => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-events-page-'));
    fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
    fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
    const load = p => require(path.join(sandbox, 'server', p));
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-events-page-key-at-least-32-characters';
    process.env.PIGTV_DB_BACKUPS = '0';
    delete process.env.PIGTV_SPORT_FIXTURES;
    const auth = load('auth.mts'), db = load('db.mts');
    const token = auth.generateToken(await db.users.create({ username: 'viewer', role: 'viewer' }));
    const sandboxed = load('services/sportPageEvents.mts');
    const urls = [];
    sandboxed.fetcher.get = async (url) => { urls.push(url); return /mma\/ufc\/scoreboard\?dates=/.test(url) ? { ok: true, json: fx('ufc-2026-10-29-2026-11-08') } : { ok: false, error: 'HTTP 404' }; };
    const app = express(); app.use(express.json());
    app.use('/api/info', load('routes/info.mts').default);
    app.use('/api/sports', load('routes/sports.mts').default);
    const server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', err => err ? reject(err) : resolve(s)); });
    t.after(async () => {
        try { load('services/sportsEvents.mts').shutdown(); } catch { /* never started */ }
        await new Promise(r => server.close(r));
        load('db/sqlite.mts').getDb().close();
        fs.rmSync(sandbox, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (route, { auth: withToken = true, body } = {}) => {
        const r = await fetch(base + route, { method: body ? 'PUT' : 'GET', headers: { ...(withToken ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
            ...(body ? { body: JSON.stringify(body) } : {}) });
        return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => null) };
    };
    assert.equal((await call('/api/info')).body.features.sportPageEvents, true);
    assert.equal((await call('/api/sports/pages/events?league=UFC', { auth: false })).status, 401);
    for (const bad of ['', '?league=EPL', '?league=F1', '?league=Tennis', '?league[]=UFC']) {
        const r = await call(`/api/sports/pages/events${bad}`);
        assert.equal(r.status, 400, bad);
        assert.match(r.body.error, /league/);
    }
    assert.equal(urls.length, 0, 'a refused league asks ESPN nothing');
    assert.equal((await call('/api/sports/follows', { body: { sports: [{ sport: 'Combat', leagues: ['UFC'], teams: ['Tom Nolan'] }] } })).status, 200);
    const r = await call('/api/sports/pages/events?league=ufc');
    assert.equal(r.status, 200);
    assert.match(r.cache, /no-store/);
    assert.deepEqual([r.body.available, r.body.league, r.body.kind], [true, 'UFC', 'fight']);
    assert.deepEqual(r.body.events.map(e => e.followed), [['Tom Nolan'], []]);
    // Another account's follows never show: the cached answer carries none.
    const other = auth.generateToken(await db.users.create({ username: 'other', role: 'viewer' }));
    const theirs = await fetch(`${base}/api/sports/pages/events?league=UFC`, { headers: { authorization: `Bearer ${other}` } }).then(x => x.json());
    assert.deepEqual(theirs.events.map(e => e.followed), [[], []]);
    assert.equal(urls.length, 1, 'one ESPN request for both');
    process.env.PIGTV_SPORT_FIXTURES = '0';
    try {
        assert.equal((await call('/api/info')).body.features.sportPageEvents, false);
        assert.equal((await call('/api/sports/pages/events?league=UFC')).status, 404);
    } finally { delete process.env.PIGTV_SPORT_FIXTURES; }
});

// #377 (Codex, high): while results are withheld (an account's score delay, or a page with spoilers hidden) a tennis
// match after its draw's opening round named who had won the round before: the delayed view cleared sets and winners
// only, and the spoiler view took "the draw's first round present" as the opening one, so a week listed from Round 2 on
// named who reached it. Now only a match in an opening round by its name keeps its players, `followed` only names still
// shown, and every withheld event carries `resultsWithheld: true`. A 32 draw in its quarter-finals: Round 1 and Round 2
// over, a quarter-final on; `laterOnly` lists the same draw from its quarter-finals on.
const ESPN_STATUS = {
    pre: { type: { id: '1', name: 'STATUS_SCHEDULED', state: 'pre', completed: false, description: 'Scheduled', detail: 'Scheduled', shortDetail: 'Scheduled' } },
    in: { period: 2, type: { id: '2', name: 'STATUS_IN_PROGRESS', state: 'in', completed: false, description: 'In Progress', detail: 'In Progress', shortDetail: 'In Progress' } },
    post: { period: 3, type: { id: '3', name: 'STATUS_FINAL', state: 'post', completed: true, description: 'Final', detail: 'Final', shortDetail: 'Final' } }
};
const T0 = Date.parse('2026-12-10T10:00:00Z');
function drawWeek({ laterOnly = false, over = false } = {}) {
    const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const match = (id, roundId, round, hoursAgo, state, [a, b], seeds = []) => ({ id, date: iso(T0 - hoursAgo * H), round: { id: roundId, displayName: round },
        status: ESPN_STATUS[state], venue: { court: 'Court 1' },
        competitors: [a, b].map((name, i) => ({ order: i + 1, winner: state === 'post' && i === 0, athlete: { displayName: name, flag: { alt: 'Italy' } },
            ...(seeds[i] ? { curatedRank: { current: seeds[i] } } : {}), linescores: state === 'pre' ? [] : [{ value: i === 0 ? 6 : 3 }] })) });
    const r1 = [['Ann Ash', 'Bea Bell'], ['Cat Cole', 'Dee Dunn'], ['Eva Eve', 'Fay Fox'], ['Gia Gold', 'Hal Hart']]
        // 1001: a Round 1 slot is named only with ESPN's seed (its tennis scoreboard sends no entry field)
        .map((pair, i) => match(`77100${i}`, 1, 'Round 1', 50, 'post', pair, [[1], [], [2], [null, 3]][i]));
    const r2 = [match('771010', 2, 'Round 2', 26, 'post', ['Ann Ash', 'Cat Cole'], [1]), match('771011', 2, 'Round 2', 26, 'post', ['Eva Eve', 'Gia Gold'])];
    const qf = [match('771020', 5, 'Quarterfinal', 0, over ? 'post' : 'in', ['Ann Ash', 'Eva Eve'], [1]), match('771021', 6, 'Semifinal', -24, over ? 'post' : 'pre', over ? ['Ann Ash', 'Gia Gold'] : ['TBD', 'TBD'])]; // `over`: the event over
    return { leagues: [{ id: '850', calendar: [] }], events: [{ id: '771', name: 'Scripted Indoors', date: iso(T0 - 72 * H), endDate: iso(T0 + 48 * H), major: false,
        groupings: [{ grouping: { displayName: "Men's Singles" }, competitions: laterOnly ? qf : [...r1, ...r2, ...qf] }] }] };
}
const named = (e) => e.matches.map(m => [m.round, ...m.players.map(p => p.name)]);
const R1_NAMES = [['Round 1', 'Ann Ash', null], ['Round 1', null, null], ['Round 1', 'Eva Eve', null], ['Round 1', null, 'Hal Hart']];
const UNNAMED = [['Round 2', null, null], ['Round 2', null, null], ['Quarterfinal', null, null], ['Semifinal', null, null]];
const onForThem = () => ({ snapshot: { state: 'live' } }); // the collector's delayed view: the event on

test('#377: a cold delayed read of a tennis event in its quarter-finals names only the opening round\'s players, and is flagged', async () => {
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: drawWeek() } });
    const e = (await pe.page('ATP Tour', T0, { names: ['Eva Eve', 'Hal Hart'], event: onForThem, delay: 90 })).events[0];
    assert.equal(e.resultsWithheld, true);
    assert.deepEqual(named(e), [...R1_NAMES, ...UNNAMED]);
    const qf = e.matches.find(m => m.round === 'Quarterfinal');
    assert.deepEqual(qf.players[0], { name: null, seed: null, country: null, winner: null }, 'no seed or country to tell who either');
    assert.deepEqual(e.matches.filter(m => m.round === 'Round 1').map(m => [m.players[0].seed, m.players[0].country]), [[1, 'Italy'], [null, null], [2, 'Italy'], [null, null]],
        'the opening round keeps its seeds and countries');
    assert.ok(e.matches.every(m => m.sets === null && m.players.every(p => p.winner === null)));
    assert.deepEqual(e.followed, ['Eva Eve', 'Hal Hart'], 'both are in the opening round');
    // the cached read is untouched, and the account with no delay sees it whole and unflagged
    const own = (await pe.page('ATP Tour', T0, { names: [] })).events[0];
    assert.equal('resultsWithheld' in own, false);
    assert.deepEqual(named(own).slice(4, 7), [['Round 2', 'Ann Ash', 'Cat Cole'], ['Round 2', 'Eva Eve', 'Gia Gold'], ['Quarterfinal', 'Ann Ash', 'Eva Eve']]);
});

test('#377: a payload holding only later rounds names nobody while results are withheld, and follows none of them', async () => {
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: drawWeek({ laterOnly: true }) } });
    const e = (await pe.page('ATP Tour', T0, { names: ['Ann Ash'], event: onForThem, delay: 90 })).events[0];
    assert.equal(e.resultsWithheld, true);
    assert.deepEqual(named(e), [['Quarterfinal', null, null], ['Semifinal', null, null]]);
    assert.deepEqual(e.followed, [], 'Ann Ash in the quarter-final says she won twice');
    const own = (await pe.page('ATP Tour', T0, { names: ['Ann Ash'] })).events[0];
    assert.deepEqual([own.followed, 'resultsWithheld' in own], [['Ann Ash'], false]);
});

test('#377: a delayed read with an old enough read shows that read (unflagged); one the read has over shows none of it', async () => {
    let over = false;
    stub({ 'tennis/atp/scoreboard$': () => ({ ok: true, json: drawWeek({ over }) }) });
    await pe.page('ATP Tour', T0); // the read at T0 is kept: the event is on
    const later = T0 + 100000;
    const e = (await pe.page('ATP Tour', later, { names: ['Ann Ash'], event: onForThem, delay: 90 })).events[0];
    assert.equal('resultsWithheld' in e, false, 'the account sees the event as it was 90 s ago, results and all');
    assert.deepEqual(named(e).slice(6, 7), [['Quarterfinal', 'Ann Ash', 'Eva Eve']]);
    assert.deepEqual(e.followed, ['Ann Ash']);
    // the page's read now has the event over; the account's view still on, so that read is ahead of it
    over = true;
    const t = T0 + 11 * MIN;
    await pe.page('ATP Tour', t); // a stale answer, renewed
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    const held = (await pe.page('ATP Tour', t + 100000, { names: ['Ann Ash'], event: onForThem, delay: 90 })).events[0];
    assert.equal(held.status, 'live');
    assert.equal(held.resultsWithheld, true);
    assert.deepEqual(named(held), [...R1_NAMES, ...UNNAMED]);
});

test('#377: a page with spoilers hidden names only opening-round players and flags the event; nothing hidden, no flag', async () => {
    const { apply } = require('../server/services/sportPageRec.mts');
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: drawWeek({ laterOnly: true }) } });
    const page = await pe.page('ATP Tour', T0, { names: ['Ann Ash'] });
    assert.deepEqual(page.events[0].draws[0].rounds.map(r => r.name), ['Quarterfinal', 'Semifinal'], 'the first round present is the quarter-final');
    const free = apply('events', page, { spoilerFree: true, rows: [], schedules: [], rules: [] }, T0);
    assert.deepEqual(free.spoiler, { hidden: true, reason: 'spoilerFree' });
    const e = free.events[0];
    assert.deepEqual([e.hidden, e.resultsWithheld, e.followed], [true, true, []]);
    assert.deepEqual(named(e), [['Quarterfinal', null, null], ['Semifinal', null, null]]);
    assert.ok(!JSON.stringify(free).includes('Ann Ash'));
    // the whole week: Round 1 named, every later round not
    pe.reset(); stub({ 'tennis/atp/scoreboard$': { ok: true, json: drawWeek() } });
    const whole = apply('events', await pe.page('ATP Tour', T0), { spoilerFree: true, rows: [], schedules: [], rules: [] }, T0);
    assert.deepEqual(named(whole.events[0]), [...R1_NAMES, ...UNNAMED]);
    const shown = apply('events', await pe.page('ATP Tour', T0), { spoilerFree: false, rows: [], schedules: [], rules: [] }, T0);
    assert.equal(shown.spoiler, undefined);
    assert.equal('resultsWithheld' in shown.events[0], false);
});

test('#377: the opening round by ESPN\'s round id, its name only without one; golf and UFC withheld events carry the flag too, their names unchanged', () => {
    const { roundClass } = require('../server/services/sportIndividual.mts');
    const opening = (round) => roundClass(round).opening;
    for (const yes of [{ id: '1', displayName: 'Round 1' }, { id: 11, displayName: 'Qualifying 1st Round' }, { id: '1', displayName: 'Primera ronda' },
        { displayName: 'Round 1' }, { displayName: '1st Round' }, { displayName: 'Round Robin' }]) assert.equal(opening(yes), true, JSON.stringify(yes));
    for (const no of [{ id: '2', displayName: 'Round 2' }, { id: '5', displayName: 'Quarterfinal' }, { id: 14, displayName: 'Qualifying Final' },
        { id: '2', displayName: 'Round 1' }, { id: '1', displayName: 'Quarterfinal' }, { displayName: 'Round 16' }, { displayName: 'Primera ronda' }, {}, null])
        assert.equal(opening(no), false, JSON.stringify(no));
    const golf = pe.withoutResults({ id: 'g', leaderboard: [{ pos: '1', name: 'Zed Young', toPar: '-9', rounds: [66, null, null, null], status: null }, { pos: '2', name: 'Abe Ames', toPar: '-3', rounds: [70, null, null, null], status: null }] });
    assert.deepEqual([golf.resultsWithheld, golf.leaderboard.map(r => r.name)], [true, ['Abe Ames', 'Zed Young']]);
    const ufc = pe.withoutResults({ id: 'u', bouts: [{ id: 'b', result: { round: 1 }, fighters: [{ name: 'Eve Ford', winner: true }, { name: 'Gil Hart', winner: false }] }] });
    assert.deepEqual([ufc.resultsWithheld, ufc.bouts[0].result, ufc.bouts[0].fighters], [true, null, [{ name: 'Eve Ford', winner: null }, { name: 'Gil Hart', winner: null }]]);
});

// #377, Codex round 1 on 0997. A tennis week built match by match: `[id, round, state, [a, b], competitor extras]`.
function tennisWeek(comps, { id = '781', name = 'Scripted Masters' } = {}) {
    const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return { leagues: [{ id: '850', calendar: [] }], events: [{ id, name, date: iso(T0 - 72 * H), endDate: iso(T0 + 48 * H), major: false,
        groupings: [{ grouping: { displayName: "Men's Singles" }, competitions: comps.map(([cid, round, state, pair, extra = []], i) => ({ id: cid, date: iso(T0 - (40 - i) * H), round,
            status: ESPN_STATUS[state], competitors: pair.map((n, j) => ({ id: `${n.replace(/\W/g, '')}`, order: j + 1, winner: state === 'post' && j === 0,
                athlete: { displayName: n }, linescores: state === 'pre' ? [] : [{ value: j === 0 ? 6 : 3 }], ...(extra[j] || {}) })) })) }] }] };
}
const Q1 = { id: '11', displayName: 'Qualifying 1st Round' }, QF_ = { id: '14', displayName: 'Qualifying Final' }, R1 = { id: '1', displayName: 'Round 1' };
const withheldNames = async (json) => { pe.reset(); stub({ 'tennis/atp/scoreboard$': { ok: true, json } }); return named(pe.withoutResults((await pe.build('ATP Tour', T0)).events[0])); };

test('#377 H1: a qualifier\'s or lucky loser\'s Round 1 slot names nobody while results are withheld; a direct entrant\'s does', async () => {
    // qualifying over: Quinn qualified, Lucky lost the qualifying final and came in as a lucky loser
    const over = await withheldNames(tennisWeek([['1', Q1, 'post', ['Quinn Quay', 'Ola Out']], ['2', Q1, 'post', ['Lucky Lee', 'Pia Pass']],
        ['3', QF_, 'post', ['Quinn Quay', 'Lucky Lee']], ['4', R1, 'post', ['Dan Direct', 'Quinn Quay'], [{ curatedRank: { current: 3 } }]],
        ['5', R1, 'in', ['Eli Entry', 'Lucky Lee'], [{ curatedRank: { current: 5 } }]]]));
    assert.deepEqual(over, [['Qualifying 1st Round', 'Quinn Quay', 'Ola Out'], ['Qualifying 1st Round', 'Lucky Lee', 'Pia Pass'], ['Qualifying Final', null, null],
        ['Round 1', 'Dan Direct', null], ['Round 1', 'Eli Entry', null]]);
    // qualifying still being played: no Round 1 name is known to be a direct entrant's (fail closed)
    const open = await withheldNames(tennisWeek([['1', Q1, 'post', ['Quinn Quay', 'Ola Out']], ['3', QF_, 'in', ['Quinn Quay', 'Rex Rival']],
        ['4', R1, 'pre', ['Dan Direct', 'Eli Entry']]]));
    assert.deepEqual(open, [['Qualifying 1st Round', 'Quinn Quay', 'Ola Out'], ['Qualifying Final', null, null], ['Round 1', null, null]]);
    // no qualifying listed: ESPN's own marker (an entry "Q" / "LL", or "(Q)" after the name)
    const marked = await withheldNames(tennisWeek([['4', R1, 'post', ['Dan Direct', 'Quinn Quay'], [{ curatedRank: { current: 3 } }, { entry: 'Q' }]], ['5', R1, 'post', ['Eli Entry', 'Lucky Lee (LL)']]]));
    // an unseeded Eli has no direct-entry evidence: not named either
    assert.deepEqual(marked, [['Round 1', 'Dan Direct', null], ['Round 1', null, null]]);
});

test('#377 M2: the opening round from ESPN\'s round id; a localised name is kept, an id and name that disagree are not', async () => {
    const names = await withheldNames(tennisWeek([['1', { id: '1', displayName: 'Primera ronda' }, 'post', ['Ana Uno', 'Bea Dos'], [{ curatedRank: { current: 1 } }, { curatedRank: { current: 8 } }]],
        ['2', { id: '2', displayName: 'Round 1' }, 'post', ['Cai Tres', 'Dia Cuatro']], ['3', { displayName: 'Round 1' }, 'post', ['Eva Cinco', 'Fe Seis'], [{ curatedRank: { current: 2 } }, { curatedRank: { current: 7 } }]],
        ['4', { id: '1', displayName: 'Quarterfinal' }, 'post', ['Gil Siete', 'Hu Ocho']]]));
    assert.deepEqual(names, [['Primera ronda', 'Ana Uno', 'Bea Dos'], ['Round 1', null, null], ['Round 1', 'Eva Cinco', 'Fe Seis'], ['Quarterfinal', null, null]]);
});

test('#377 H3: for a delayed account a final first read less than the delay ago is withheld (tennis names, NASCAR lastWinner), then shown', async () => {
    const noSnapshot = () => null; // the collector holds nothing fresh for the event (as after a restart)
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: drawWeek({ over: true }) } });
    const cold = (await pe.page('ATP Tour', T0, { names: ['Ann Ash'], event: noSnapshot, delay: 90 })).events[0];
    assert.equal(cold.status, 'finished');
    assert.equal(cold.resultsWithheld, true);
    assert.deepEqual(named(cold), [...R1_NAMES, ...UNNAMED]);
    assert.ok(cold.matches.every(m => m.sets === null && m.players.every(p => p.winner === null)));
    const own = (await pe.page('ATP Tour', T0, { names: ['Ann Ash'] })).events[0];
    assert.equal('resultsWithheld' in own, false, 'no delay: the final as read');
    const cleared = (await pe.page('ATP Tour', T0 + 100000, { names: ['Ann Ash'], event: noSnapshot, delay: 90 })).events[0];
    assert.equal('resultsWithheld' in cleared, false, 'its first read is now the delay old');
    assert.deepEqual(named(cleared).at(-1), ['Semifinal', 'Ann Ash', 'Gia Gold']);
    // NASCAR: last week's race, first read now
    const race = await pe.page('NASCAR', NOW, { event: noSnapshot, delay: 90 });
    assert.equal(race.lastWinner, null, 'held back one delay after the final is first read');
    assert.ok((await pe.page('NASCAR', NOW)).lastWinner?.name, 'no delay: the winner as read');
    assert.ok((await pe.page('NASCAR', NOW + 100000, { event: noSnapshot, delay: 90 })).lastWinner?.name, 'then shown');
});

test('#377 M1: with spoilers hidden the period strip is not chosen by a followed player still in a later round', async () => {
    const { apply } = require('../server/services/sportPageRec.mts');
    const a = drawWeek({ over: true }).events[0];
    const b = JSON.parse(JSON.stringify({ ...drawWeek({ laterOnly: true, over: true }).events[0], id: '772', name: 'Other Indoors' }).replaceAll('Gia Gold', 'Zoe Zed'));
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: { leagues: [{ id: '850', calendar: [] }], events: [a, b] } } });
    const page = await pe.page('ATP Tour', T0, { names: ['Zoe Zed'] });
    assert.equal(page.periodEvent, 'espn:tennis/atp:772', 'results shown: the event Zoe Zed plays in');
    const hidden = apply('events', page, { spoilerFree: true, rows: [], schedules: [], rules: [] }, T0);
    assert.equal(hidden.periodEvent, 'espn:tennis/atp:771', 'hidden: not the tournament whose semi-final she is in');
    assert.deepEqual(hidden.periods.map(p => p.key), ['Round 1', 'Round 2', 'Quarterfinal', 'Semifinal']);
    assert.ok(!JSON.stringify(hidden).includes('Zoe Zed'));
});

// 0999, Codex round 2 on 0998.
test('0999 H1: a final first read less than the delay ago is withheld even when the collector holds a delayed final; no delay: unchanged', async () => {
    const finalForThem = () => ({ snapshot: { state: 'finished' } }); // the collector's delayed view: over
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: drawWeek({ over: true }) } });
    const at = async (t, delay) => (await pe.page('ATP Tour', t, { names: ['Ann Ash'], event: finalForThem, ...(delay ? { delay } : {}) })).events[0];
    for (const delay of [90, 300]) {
        const e = await at(T0, delay);
        assert.deepEqual([e.status, e.resultsWithheld, e.followed], ['finished', true, ['Ann Ash']], `${delay} s`);
        assert.deepEqual(named(e), [...R1_NAMES, ...UNNAMED], `${delay} s`);
    }
    const none = await at(T0, 0);
    assert.equal('resultsWithheld' in none, false, 'no delay: the final as read');
    assert.deepEqual(named(none).at(-1), ['Semifinal', 'Ann Ash', 'Gia Gold']);
    assert.equal('resultsWithheld' in await at(T0 + 100000, 90), false, '90 s on: its first read is the delay old');
    assert.equal((await at(T0 + 100000, 300)).resultsWithheld, true, 'still held for a 300 s delay');
});

test('0999 H2 (1001): a qualifier is never named in Round 1, the qualifying listed or not; a qualifying id or name counts', async () => {
    const read = async (json) => { stub({ 'tennis/atp/scoreboard$': { ok: true, json } }); return named(pe.withoutResults((await pe.build('ATP Tour', T0)).events[0])); };
    // read 1: qualifying listed and not begun, Round 1 drawn: an unseeded Round 1 player is still not named (1001)
    assert.deepEqual(await read(tennisWeek([['1', Q1, 'pre', ['Quinn Quay', 'Ola Out']], ['4', R1, 'pre', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 2 } }]]])),
        [['Qualifying 1st Round', 'Quinn Quay', 'Ola Out'], ['Round 1', 'Dan Direct', null]]);
    // read 2: qualifying over; Quinn qualified into Round 1
    assert.deepEqual((await read(tennisWeek([['1', Q1, 'post', ['Quinn Quay', 'Ola Out']], ['3', QF_, 'post', ['Quinn Quay', 'Rex Rival']],
        ['4', R1, 'pre', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 2 } }]], ['5', R1, 'pre', ['Fay New', 'Quinn Quay']]]))).slice(2),
        [['Round 1', 'Dan Direct', null], ['Round 1', null, null]]);
    // read 3: ESPN no longer lists the qualifying: only the seed names a slot
    assert.deepEqual(await read(tennisWeek([['4', R1, 'post', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 2 } }]], ['5', R1, 'post', ['Fay New', 'Quinn Quay']]])),
        [['Round 1', 'Dan Direct', null], ['Round 1', null, null]]);
    // a round whose id says main draw and whose name says qualifying is qualifying evidence
    pe.reset();
    assert.deepEqual(await read(tennisWeek([['1', { id: '1', displayName: 'Qualifying 1st Round' }, 'post', ['Quinn Quay', 'Ola Out']],
        ['4', R1, 'post', ['Dan Direct', 'Quinn Quay'], [{ curatedRank: { current: 2 } }]]])), [['Qualifying 1st Round', null, null], ['Round 1', 'Dan Direct', null]]);
});

test('0999 M1: a draw whose status is unknown, on a cold delayed read, is withheld until a read of it is the delay old', async () => {
    const postponed = { type: { id: '6', name: 'STATUS_POSTPONED', state: 'post', completed: false, description: 'Postponed', detail: 'Postponed', shortDetail: 'Postponed' } };
    const week = tennisWeek([['1', R1, 'post', ['Ann Ash', 'Bea Bell'], [{ curatedRank: { current: 1 } }]], ['2', R1, 'post', ['Cat Cole', 'Dee Dunn'], [{ curatedRank: { current: 2 } }]], ['3', { id: '2', displayName: 'Round 2' }, 'post', ['Ann Ash', 'Cat Cole']]]);
    week.events[0].groupings[0].competitions[2].status = postponed;
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: week } });
    const noSnapshot = () => null;
    const own = (await pe.page('ATP Tour', T0, { names: [] })).events[0];
    assert.equal(own.status, 'unknown');
    assert.deepEqual(named(own).at(-1), ['Round 2', 'Ann Ash', 'Cat Cole']);
    const cold = (await pe.page('ATP Tour', T0, { names: [], event: noSnapshot, delay: 90 })).events[0];
    assert.equal(cold.resultsWithheld, true);
    assert.deepEqual(named(cold), [['Round 1', 'Ann Ash', null], ['Round 1', 'Cat Cole', null], ['Round 2', null, null]]);
    const old = (await pe.page('ATP Tour', T0 + 100000, { names: [], event: noSnapshot, delay: 90 })).events[0];
    assert.equal('resultsWithheld' in old, false, 'the read at T0 is the delay old: shown as it was');
});

// 1000 (Codex fix validation on 0999).
test('1000: a final first read less than the delay ago, the collector still live, no kept read: every match reads scheduled', async () => {
    stub({ 'tennis/atp/scoreboard$': { ok: true, json: drawWeek({ over: true }) } });
    const e = (await pe.page('ATP Tour', T0, { names: [], event: onForThem, delay: 90 })).events[0];
    assert.deepEqual([e.status, e.resultsWithheld], ['live', true]);
    assert.deepEqual(e.matches.map(m => m.status), e.matches.map(() => 'scheduled'), 'no match reads finished early');
    assert.deepEqual(named(e), [...R1_NAMES, ...UNNAMED]);
});

// 1001 (Codex fix validation on 1000): a Round 1 name is shown only with per-player evidence of a direct entry, ESPN's
// seed (its tennis scoreboard sends no entry field), never inferred from the qualifying rounds, nothing remembered.
const readNames = async (json) => { stub({ 'tennis/atp/scoreboard$': { ok: true, json } }); return named(pe.withoutResults((await pe.build('ATP Tour', T0)).events[0])); };
const Q2 = { id: '12', displayName: 'Qualifying 2nd Round' };

test('1001 (a): a partial cold read, a completed qualifying match dropped out and the qualifying final still scheduled, never names the qualifier', async () => {
    pe.reset();
    // Quinn won his qualifying match (no longer listed) and is drawn in Round 1; the other qualifying final is to come
    assert.deepEqual(await readNames(tennisWeek([['3', QF_, 'pre', ['Pat Pend', 'Rex Rival']],
        ['4', R1, 'pre', ['Dan Direct', 'Quinn Quay'], [{ curatedRank: { current: 1 } }]], ['5', R1, 'pre', ['Eli Entry', 'Fay New']]])),
        [['Qualifying Final', null, null], ['Round 1', 'Dan Direct', null], ['Round 1', null, null]]);
});

test('1001 (b): an unknown qualifying status latches nothing: once the feed recovers the draw reads as a cold read of it does', async () => {
    pe.reset();
    const unknown = tennisWeek([['1', Q1, 'pre', ['Quinn Quay', 'Ola Out']], ['4', R1, 'pre', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 1 } }]]]);
    delete unknown.events[0].groupings[0].competitions[0].status; // ESPN sent no status for the qualifying match
    const first = await readNames(unknown);
    const recovered = tennisWeek([['1', Q1, 'pre', ['Quinn Quay', 'Ola Out']], ['4', R1, 'pre', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 1 } }]],
        ['5', R1, 'pre', ['Gus Gone', 'Hal Hart'], [{}, { curatedRank: { current: 6 } }]]]);
    const after = await readNames(recovered);
    pe.reset();
    const cold = await readNames(recovered);
    assert.deepEqual(first, [['Qualifying 1st Round', 'Quinn Quay', 'Ola Out'], ['Round 1', 'Dan Direct', null]]);
    assert.deepEqual(after, cold, 'no history: the same read gives the same names');
    assert.deepEqual(cold, [['Qualifying 1st Round', 'Quinn Quay', 'Ola Out'], ['Round 1', 'Dan Direct', null], ['Round 1', null, 'Hal Hart']],
        'the seeded direct entrants are shown; an unseeded one is withheld whatever the qualifying looks like');
});

test('1002: a Q / LL marker on another match of the draw in the same read withholds the seeded Round 1 slot', async () => {
    pe.reset();
    // Gus is seeded in Round 1, but his Round 2 record says "(Q)" (by id; and by name for a record without one)
    const week = tennisWeek([['4', R1, 'post', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 1 } }]],
        ['5', R1, 'post', ['Gus Gone', 'Fay New'], [{ curatedRank: { current: 4 } }]], ['6', { id: '2', displayName: 'Round 2' }, 'pre', ['Dan Direct', 'Gus Gone'], [{}, { entry: 'Q' }]]]);
    assert.deepEqual(await readNames(week), [['Round 1', 'Dan Direct', null], ['Round 1', null, null], ['Round 2', null, null]]);
    pe.reset();
    const byName = tennisWeek([['5', R1, 'post', ['Gus Gone', 'Fay New'], [{ curatedRank: { current: 4 } }]], ['6', { id: '2', displayName: 'Round 2' }, 'pre', ['Dan Direct', 'Gus Gone (Q)'], [{}, { id: undefined }]]]);
    assert.deepEqual(await readNames(byName), [['Round 1', null, null], ['Round 2', null, null]]);
});

test('1003: a Q marker on a different player of the same name (another ESPN id) never withholds a seeded Round 1 slot', async () => {
    pe.reset();
    // two Alex Lees: the seeded direct entrant (id 901) and a qualifier (id 902) in Round 2; ids decide, not the name
    const week = tennisWeek([['5', R1, 'post', ['Alex Lee', 'Fay New'], [{ id: '901', curatedRank: { current: 4 } }]],
        ['6', { id: '2', displayName: 'Round 2' }, 'pre', ['Dan Direct', 'Alex Lee (Q)'], [{}, { id: '902' }]]]);
    assert.deepEqual(await readNames(week), [['Round 1', 'Alex Lee', null], ['Round 2', null, null]]);
});

test('1001: a cold start names a Round 1 slot only by its seed, even with every qualifying match listed and scheduled', async () => {
    pe.reset();
    assert.deepEqual(await readNames(tennisWeek([['1', Q1, 'pre', ['Quinn Quay', 'Ola Out']], ['2', Q1, 'pre', ['Pat Pend', 'Rex Rival']],
        ['4', R1, 'pre', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 1 } }]], ['5', R1, 'pre', ['Fay New', 'Gus Gone']]])),
        [['Qualifying 1st Round', 'Quinn Quay', 'Ola Out'], ['Qualifying 1st Round', 'Pat Pend', 'Rex Rival'], ['Round 1', 'Dan Direct', null], ['Round 1', null, null]]);
    // no qualifying listed: likewise; a seed with a Q / LL marker, or a seeded player of a qualifying round, is withheld
    pe.reset();
    assert.deepEqual(await readNames(tennisWeek([['4', R1, 'post', ['Dan Direct', 'Eli Entry'], [{ curatedRank: { current: 1 } }]],
        ['5', R1, 'post', ['Fay New', 'Gus Gone (Q)'], [{}, { curatedRank: { current: 4 } }]]])), [['Round 1', 'Dan Direct', null], ['Round 1', null, null]]);
    // the card's safePlayers (the front page's follows and the names route) by the same rule
    const [card] = require('../server/services/sportIndividual.mts').normalize(tennisWeek([['5', R1, 'post', ['Fay New', 'Gus Gone'], [{ curatedRank: { current: 2 } }]]]), 'ATP Tour', 'tennis/atp');
    assert.deepEqual([card.players, card.safePlayers], [['Fay New', 'Gus Gone'], ['Fay New']]);
});
