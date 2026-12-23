const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #532: while ESPN is out of reach, a stored game another free list moves is recorded at its new time, once the guide shows
// it there. Before, its booking stayed at the old time. Shapes as the lists answered on 22 Dec 2026.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('fixture-backup');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
load('services/recordingEngine.mts')._setPrepareQueue(false);
const backup = load('services/fixtureBackup.mts'), official = load('services/officialGames.mts'), rules = load('services/recordingRules.mts');
const dashboard = load('services/sportsDashboard.mts'), watch = load('services/fixtureWatch.mts'), sportFetch = load('services/sportFetch.mts');
load('db/recordingsDb.mts').initSchema();

const MIN = 60e3, H = 3600e3, DAY = 24 * H, NOW = Math.floor(Date.now() / H) * H;
const log = console.log, warn = console.warn;
let source, guide = [];
before(async () => {
    console.log = console.warn = () => {};
    dashboard.store();
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'One', 'Sport', 1, 'one', 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_1`, source.id);
    const events = load('services/sportsEvents.mts').stubs;
    events.eventsFor = events.dvrEvents = async () => ({ events: guide });
});
beforeEach(() => {
    guide = []; watch._reset();
    official.getDb();
    for (const { name } of sqlite.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sport_games', 'sport_backup_games', 'sport_backup_reads', 'sport_fixture_reads')").all()) sqlite.getDb().prepare(`DELETE FROM ${name}`).run();
});
after(() => { console.log = log; console.warn = warn; try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const iso = t => new Date(t).toISOString();
const NAMES = { 'Collingwood Magpies': 5, 'Carlton Blues': 3, 'Boston Celtics': 2, 'Utah Jazz': 26, 'Nottingham Forest': 393, Arsenal: 359 };
/** What ESPN said of a game, `at` a time: by take(), as both of its readers do. */
const espn = (n, league, start, home, away, { at = NOW, settled = true, state = 'scheduled' } = {}) => official.take(sqlite.getDb(), [official.factOf({ id: `espn:x:${n}`, league, start, end: null, title: `${home} v ${away}`,
    competitors: [home, away].map(name => ({ id: String(NAMES[name]), name, aliases: [name] })), snapshot: { state } }, official.nextRead(sqlite.getDb()), settled)], at);
const start = n => official.game(`espn:x:${n}`).start;
const nba = (n, when, home = 'Boston Celtics', away = 'Utah Jazz') => ({ MatchNumber: n, RoundNumber: 1, DateUtc: iso(when).replace('T', ' ').replace('.000', ''), HomeTeam: home, AwayTeam: away });
const listing = (when, league = 'NBA', title = 'Boston Celtics v Utah Jazz', id = `${title}|${when}`) => ({ id, kind: 'event', league, title, start: when, end: when + 3 * H, aliases: [], channels: [{ id: 'pos_1', sourceId: source.id, stableId: 'one', name: 'One' }] });
/** One look `at` hours on, the lists answering `lists` (league or address part -> JSON). -> the addresses asked */
async function look(at, lists, { silent = [], leagues = ['NBA'], listed = guide } = {}) {
    const asked = [];
    await backup.look(leagues, new Set(silent), () => new Set(leagues), NOW + at * H, { guide: async () => listed,
        get: async url => { asked.push(url); assert.ok(sportFetch.allowed(url), `${url} is not an allowed address`); return lists[Object.keys(lists).find(k => url.includes(k))] ?? null; } });
    return asked;
}
/** ESPN and the list agree on a game in 5 days; then ESPN is silent, and the list moves it `by` hours. */
async function agreedThenMoved(by, { silentFor = 25, listed } = {}) {
    const old = NOW + 5 * DAY, now = old + by * H;
    espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(1, old)] });
    await look(silentFor, { nba: [nba(1, now)] }, { silent: ['NBA'], listed: listed || [listing(now)] });
    return { old, now };
}

test('ESPN silent for a day: a game the list moved, and the guide shows there, is moved; ESPN\'s next word wins', async () => {
    const { old, now } = await agreedThenMoved(26);
    assert.equal(start(1), now);
    assert.deepEqual(official.game('espn:x:1').was, [old]);
    // an answer to a request already on its way when the game was moved (its number is older than now, not than ESPN's last)
    espn(1, 'NBA', old + 2 * H, 'Boston Celtics', 'Utah Jazz', { at: NOW + 26 * H });
    assert.equal(start(1), old + 2 * H);
});

test('a correction never outranks an ESPN request already on its way', async () => {
    const old = NOW + 5 * DAY; espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(1, old)] });
    const onItsWay = official.nextRead(sqlite.getDb());
    await look(25, { nba: [nba(1, old + DAY)] }, { silent: ['NBA'], listed: [listing(old + DAY)] });
    assert.equal(start(1), old + DAY);
    official.take(sqlite.getDb(), [{ id: 'espn:x:1', league: 'NBA', asked: onItsWay, start: old + H, settled: true }], NOW + 25 * H);
    assert.equal(start(1), old + H);
});

test('the booking follows the move, and stays one booking', async () => {
    const old = NOW + 3 * DAY, now = old + 20 * H;
    espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz');
    guide = [listing(old)];
    sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'NBA', 1, 1)").run();
    const booked = () => sqlite.getDb().prepare("SELECT program_start FROM scheduled_recordings WHERE status = 'scheduled'").all().map(s => s.program_start);
    await rules.evaluate({ fresh: true });
    assert.deepEqual(booked(), [old]);
    await look(0, { nba: [nba(1, old)] });
    guide = [listing(now)];
    await look(25, { nba: [nba(1, now)] }, { silent: ['NBA'], listed: guide });
    await rules.evaluate({ fresh: true });
    assert.deepEqual(booked(), [now]);
});

test('not moved: ESPN still answers, or was heard of the game within a day', async () => {
    const old = NOW + 5 * DAY, now = old + DAY;
    espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(1, old)] });
    await look(25, { nba: [nba(1, now)] }, { listed: [listing(now)] });
    assert.equal(start(1), old, 'the competition answers');
    espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz', { at: NOW + 26 * H });
    await look(49, { nba: [nba(1, now)] }, { silent: ['NBA'], listed: [listing(now)] });
    assert.equal(start(1), old, 'one day of the competition fails, this game\'s own answers');
    await look(60, { nba: [nba(1, now)] }, { silent: ['NBA'], listed: [listing(now)] });
    assert.equal(start(1), old, 'ESPN repeated its time after the list changed: ESPN knew');
});

test('#592: not moved while ESPN was heard of the game under a day ago, though the list changed since; moved after that', async () => {
    const old = NOW + 5 * DAY, now = old + DAY, silent = { silent: ['NBA'], listed: [listing(now)] };
    espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(1, old)] });
    espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz', { at: NOW + 10 * H });
    await look(25, { nba: [nba(1, now)] }, silent);
    assert.equal(start(1), old, 'heard of 15 hours ago');
    await look(35, { nba: [nba(1, now)] }, silent);
    assert.equal(start(1), now, 'and 25 hours ago');
});

test('#590: a women\'s listing that names no competition does not hold the men\'s game at its old time', async () => {
    const old = NOW + 5 * DAY, now = old + DAY, sides = ['Nottingham Forest', 'Arsenal'], title = 'Nottingham Forest v Arsenal', epl = when => ({ epl: [nba(1, when, "Nott'm Forest", 'Arsenal')] });
    const moved = async women => {
        sqlite.getDb().exec('DELETE FROM sport_games; DELETE FROM sport_backup_games; DELETE FROM sport_backup_reads');
        espn(1, 'EPL', old, ...sides);
        if (women) espn(2, "Women's Super League", old - H, ...sides);
        await look(0, epl(old), { leagues: ['EPL'] });
        await look(25, epl(now), { silent: ['EPL'], leagues: ['EPL'], listed: [listing(old - H, 'Sport', title), listing(now, 'EPL', title)] });
        return start(1) === now;
    };
    assert.deepEqual([await moved(false), await moved(true)], [false, true]); // alone, it may be the men's
});

test('not moved: a list that lagged behind ESPN catches up with an old time', async () => {
    const first = NOW + 5 * DAY, second = first + 30 * H, third = first + 53 * H;
    espn(1, 'NBA', third, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(1, first)] });
    await look(25, { nba: [nba(1, second)] }, { silent: ['NBA'], listed: [listing(second)] });
    assert.equal(start(1), third);
});

test('not moved until the guide shows it at the new time and not at the old', async () => {
    const { old, now } = await agreedThenMoved(26, { listed: [] });
    const next = listed => look(26, {}, { silent: ['NBA'], listed });
    assert.equal(start(1), old);
    for (const listed of [[listing(old)], [listing(old), listing(now)], [listing(now, 'NBA', 'NBA: Live')], [listing(now, 'NBA', 'Boston Celtics v Miami Heat')], [listing(now, 'WNBA')]]) {
        await next(listed);
        assert.equal(start(1), old, JSON.stringify(listed.map(l => [l.title, l.start - old])));
    }
    await next([listing(now)]);
    assert.equal(start(1), now);
});

test('a move of an hour: the guide\'s own time decides', async () => {
    const { old } = await agreedThenMoved(1, { listed: [listing(NOW + 5 * DAY)] });
    assert.equal(start(1), old);
    await look(26, {}, { silent: ['NBA'], listed: [listing(old + H)] });
    assert.equal(start(1), old + H);
});

test('a game missing from the list, or a list that fails or changes shape, changes nothing', async () => {
    const old = NOW + 5 * DAY;
    espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(1, old)] });
    let at = 25;
    for (const answer of [[], null, { error: 1 }, [null, {}, { MatchNumber: 1 }], [nba(2, old + DAY, 'Utah Jazz', 'Arsenal')]]) {
        await look(at += 7, { nba: answer }, { silent: ['NBA'], listed: [listing(old + DAY)] });
        assert.equal(start(1), old);
    }
    assert.equal(official.stateOf('espn:x:1'), 'scheduled');
    assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) n FROM sport_games').get().n, 1, 'and a list never adds a game');
});

test('never a game ESPN called off or that is on, nor into the past', async () => {
    const old = NOW + 26 * H;
    for (const state of ['postponed', 'cancelled', 'live', 'finished']) {
        sqlite.getDb().exec('DELETE FROM sport_games; DELETE FROM sport_backup_games; DELETE FROM sport_backup_reads');
        espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz', { state });
        await look(0, { nba: [nba(1, old)] });
        await look(25, { nba: [nba(1, old + DAY)] }, { silent: ['NBA'], listed: [listing(old + DAY)] });
        assert.equal(start(1), old, state);
    }
});

test('the two sides meet twice within days: each game keeps its own partner', async () => {
    const one = NOW + 5 * DAY, two = one + 2 * DAY, moved = two + 20 * H;
    espn(1, 'NBA', one, 'Boston Celtics', 'Utah Jazz'); espn(2, 'NBA', two, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(7, one), nba(8, two)] });
    await look(25, { nba: [nba(7, one), nba(8, moved)] }, { silent: ['NBA'], listed: [listing(one), listing(moved)] });
    assert.deepEqual([start(1), start(2)], [one, moved]);
});

test('two games of the same sides the list dates otherwise are not guessed at', async () => {
    const one = NOW + 5 * DAY, two = one + DAY;
    espn(1, 'NBA', one, 'Boston Celtics', 'Utah Jazz'); espn(2, 'NBA', two, 'Boston Celtics', 'Utah Jazz');
    await look(0, { nba: [nba(7, one + 5 * H), nba(8, two + 5 * H)] });
    assert.deepEqual(sqlite.getDb().prepare('SELECT DISTINCT espn_id FROM sport_backup_games').all(), [{ espn_id: null }]);
});

test('AFL: a round with no times yet is moved once the league sets them', async () => {
    const guess = NOW + 5 * DAY, set = guess + 2 * DAY;
    const match = (when, status) => ({ matches: [{ id: 9001, status, utcStartTime: iso(when), home: { team: { name: 'Collingwood Magpies' } }, away: { team: { name: 'Carlton Blues' } } }] });
    const seasons = { compSeasons: [{ id: 102, name: '2027 Toyota AFL Premiership' }] }, afl = { leagues: ['AFL'], silent: ['AFL'], listed: [listing(set, 'AFL', 'Collingwood v Carlton'), listing(set, 'AFL', 'Collingwood Magpies v Carlton Blues')] };
    espn(1, 'AFL', guess, 'Collingwood Magpies', 'Carlton Blues', { settled: false });
    await look(0, { compseasons: seasons, matches: match(guess, 'PLACEHOLDER') }, { leagues: ['AFL'] });
    await look(25, { compseasons: seasons, matches: match(set, 'PLACEHOLDER') }, afl);
    assert.equal(start(1), guess, 'still a placeholder');
    const asked = await look(32, { compseasons: seasons, matches: match(set, 'SCHEDULED') }, afl);
    assert.deepEqual(asked.map(u => new URL(u).pathname), ['/afl/v2/competitions/1/compseasons', '/afl/v2/matches']);
    assert.deepEqual([start(1), official.game('espn:x:1').startKnown], [set, true]);
});

test('MLB: only the days ahead, and a time it marks as not set is not followed', async () => {
    const old = NOW + 5 * DAY, mlb = (when, tbd) => ({ dates: [{ games: [{ gamePk: 5, gameDate: iso(when), status: { startTimeTBD: tbd }, teams: { home: { team: { name: 'Boston Celtics' } }, away: { team: { name: 'Utah Jazz' } } } }] }] });
    const opts = { leagues: ['MLB'], silent: ['MLB'], listed: [listing(old + DAY, 'MLB')] };
    espn(1, 'MLB', old, 'Boston Celtics', 'Utah Jazz');
    const [url] = await look(0, { mlb: mlb(old, false) }, { leagues: ['MLB'] });
    const q = new URL(url).searchParams;
    assert.equal((Date.parse(q.get('endDate')) - Date.parse(q.get('startDate'))) / DAY, 11);
    await look(25, { mlb: mlb(old + DAY, true) }, opts);
    assert.equal(start(1), old);
    await look(32, { mlb: mlb(old + DAY, false) }, opts);
    assert.equal(start(1), old + DAY);
});

// Found on the real lists, 22 Dec 2026
test('a time a whole round shares in a list that marks none unset is no time, where ESPN has none', async () => {
    const at = NOW + 5 * DAY, round = n => Array.from({ length: n }, (_, i) => nba(i + 1, at, i ? `Home ${i}` : 'Boston Celtics', i ? `Away ${i}` : 'Utah Jazz'));
    for (const [n, moved] of [[5, false], [4, true]]) {
        sqlite.getDb().exec('DELETE FROM sport_games; DELETE FROM sport_backup_games; DELETE FROM sport_backup_reads');
        espn(1, 'NBA', at + 12 * H, 'Boston Celtics', 'Utah Jazz', { settled: false });
        await look(25, { nba: round(n) }, { silent: ['NBA'], listed: [listing(at + 75 * MIN)] });
        assert.deepEqual([start(1), official.game('espn:x:1').startKnown], moved ? [at, true] : [at + 12 * H, false], `${n} games`);
    }
});

test('MLB: a series with no times at ESPN is paired by the day in the United States; a doubleheader is not', async () => {
    const midnight = Math.floor(NOW / DAY) * DAY + 5 * DAY + 5 * H; // midnight or 1 am in New York
    const mlb = (...games) => ({ dates: [{ games: games.map(([gamePk, when]) => ({ gamePk, gameDate: iso(when), status: { startTimeTBD: false }, teams: { home: { team: { name: 'Boston Celtics' } }, away: { team: { name: 'Utah Jazz' } } } })) }] });
    const pairs = () => sqlite.getDb().prepare('SELECT espn_id FROM sport_backup_games ORDER BY start').all().map(r => r.espn_id && r.espn_id.slice(-1));
    for (const d of [0, 1, 2]) espn(d, 'MLB', midnight + d * DAY, 'Boston Celtics', 'Utah Jazz', { settled: false });
    await look(0, { mlb: mlb(...[0, 1, 2].map(d => [d + 1, midnight + d * DAY + 18 * H])) }, { leagues: ['MLB'] });
    assert.deepEqual(pairs(), ['0', '1', '2']);
    sqlite.getDb().exec('DELETE FROM sport_backup_games; DELETE FROM sport_backup_reads');
    await look(0, { mlb: mlb([1, midnight + 13 * H], [2, midnight + 18 * H]) }, { leagues: ['MLB'] });
    assert.deepEqual(pairs(), [null, null]);
});

// The independent review of cf62a880
test('MLB lists a game put off twice, on its old day and its new: only the new counts', async () => {
    const old = NOW + 5 * DAY, sides = { home: { team: { name: 'Boston Celtics' } }, away: { team: { name: 'Utah Jazz' } } };
    const g = (when, detailedState) => ({ games: [{ gamePk: 5, gameDate: iso(when), status: { startTimeTBD: false, detailedState }, teams: sides }] });
    espn(1, 'MLB', old, 'Boston Celtics', 'Utah Jazz');
    await look(0, { mlb: { dates: [g(old, 'Scheduled')] } }, { leagues: ['MLB'] });
    await look(25, { mlb: { dates: [g(old - DAY, 'Scheduled'), g(old, 'Postponed')] } }, { leagues: ['MLB'], silent: ['MLB'], listed: [listing(old - DAY, 'MLB')] });
    assert.equal(start(1), old - DAY);
});

test('a list that cannot be kept, or is far too long, is asked again in an hour and does not stop the others', async () => {
    const at = NOW + 5 * DAY, kept = () => sqlite.getDb().prepare('SELECT league FROM sport_backup_games GROUP BY league').all().map(r => r.league), both = { leagues: ['NFL', 'NBA'] };
    await look(0, {}, both);
    sqlite.getDb().exec("CREATE TRIGGER no_nfl BEFORE INSERT ON sport_backup_games WHEN NEW.league = 'NFL' BEGIN SELECT RAISE(ABORT, 'no'); END");
    try {
        assert.equal((await look(1, { nfl: [nba(1, at)], nba: [nba(1, at)] }, both)).length, 2);
        assert.deepEqual(kept(), ['NBA']);
    } finally { sqlite.getDb().exec('DROP TRIGGER no_nfl'); }
    assert.equal((await look(2, { nfl: Array.from({ length: 3001 }, (_, i) => nba(i, at)) }, both)).length, 1);
    assert.deepEqual(kept(), ['NBA']);
    assert.equal((await look(3, { nfl: [nba(1, at)] }, both)).length, 1);
    assert.deepEqual(kept(), ['NBA', 'NFL']);
});

test('nothing with an endless id or a date years off is kept, and what a list dropped a month ago goes', async () => {
    const at = NOW + 60 * DAY, left = () => sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM sport_backup_games').get().n;
    await look(0, { nba: [{ ...nba(1, at), MatchNumber: 'x'.repeat(41) }, nba(2, Date.UTC(9999, 0, 1)), nba(3, at)] });
    assert.equal(left(), 1);
    await look(31 * 24, { nba: [nba(4, at)] });
    assert.equal(left(), 1);
});

test('a club the list calls by its short name is ESPN\'s', async () => {
    espn(1, 'EPL', NOW + 5 * DAY, 'Nottingham Forest', 'Arsenal');
    await look(0, { epl: [nba(1, NOW + 5 * DAY, "Nott'm Forest", 'Arsenal')] }, { leagues: ['EPL'] });
    assert.equal(sqlite.getDb().prepare('SELECT espn_id FROM sport_backup_games').get().espn_id, 'espn:x:1');
});

test('each list once a day, four times a day in an outage, an hour after a failure; only for what rules record', async () => {
    const list = { nba: [nba(1, NOW + 5 * DAY)] }, silent = { silent: ['NBA'] };
    const asked = []; for (const [at, lists, opts] of [[0, {}], [0.5, list], [1, list], [20, list], [25, list], [30, list, silent], [31, list, silent]]) asked.push((await look(at, lists, opts)).length);
    assert.deepEqual(asked, [1, 0, 1, 0, 1, 0, 1]);
    await backup.look(['NFL', 'Cricket'], new Set(), () => new Set(), NOW, { get: () => assert.fail('no rule records it') });
    let year; const get = async url => { year = /nfl-(\d+)/.exec(url)[1]; return null; };
    await backup.look(['NFL'], new Set(), () => new Set(['NFL']), Date.UTC(2027, 0, 5), { get });
    assert.equal(year, '2026', 'a season is named by the year it starts in');
});

test('fixtureWatch runs it: silent only after a day, and this server tried for an hour', async () => {
    const seen = [], real = global.fetch, old = NOW + 5 * DAY;
    global.fetch = async url => { seen.push(String(url)); return new Response(JSON.stringify([nba(1, seen.length > 1 ? old + DAY : old)]), { status: 200 }); };
    try {
        sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'NBA', 1, 1)").run();
        load('services/sportPagePrefs.mts').setFollows(1, { sports: [{ sport: 'Basketball', leagues: ['NBA'] }] });
        espn(1, 'NBA', old, 'Boston Celtics', 'Utah Jazz');
        guide = [listing(old + DAY)];
        const note = h => watch.note(new Map([['NBA', NOW]]), NOW + h * H);
        await note(0); await note(23.5);
        assert.equal(start(1), old);
        watch._reset(); // a restart
        await note(24.5); assert.equal(start(1), old, 'just started: not tried for an hour yet');
        await note(25.6); await note(31);
        assert.equal(start(1), old + DAY);
        assert.ok(seen.every(u => u.startsWith('https://fixturedownload.com/feed/json/nba-')));
    } finally { global.fetch = real; }
});
