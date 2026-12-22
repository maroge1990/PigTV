const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #530: cricket tours, tennis, golf, fight nights and races are stored months ahead, so an ESPN outage before one starts
// loses nothing. Before, a tour was known three days before its first match, and the rest only in the week they were
// played. Shapes as ESPN answered on 22 Dec 2026.
process.env.PIGTV_DB_BACKUPS = '0';
const sandbox = serverSandbox('season-tours');
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
load('services/recordingEngine.mts')._setPrepareQueue(false);
const season = load('services/seasonStore.mts'), dashboard = load('services/sportsDashboard.mts');
const official = load('services/officialGames.mts'), rules = load('services/recordingRules.mts');
load('db/recordingsDb.mts').initSchema();

const H = 3600e3, DAY = 24 * H, NOW = Date.now();
const iso = t => new Date(t).toISOString(), ymd = t => iso(t).slice(0, 10).replaceAll('-', ''), ym = t => ymd(t).slice(0, 6);
let source, events = [];
const realLog = console.log;
before(async () => {
    console.log = () => {};
    dashboard.store();
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'One', 'Sport', 1, 'one', 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_1`, source.id);
    const guide = load('services/sportsEvents.mts').stubs;
    guide.eventsFor = guide.dvrEvents = async () => ({ events });
});
beforeEach(() => {
    events = []; season._reset(); load('services/espnRequestPolicy.mts').reset();
    for (const t of ['recording_rule_hits', 'recording_rules', 'scheduled_recordings', 'sports_dashboard_catalog', 'sports_score_history', 'sport_games', 'sport_season_reads', 'sports_dashboard_coverage']) sqlite.getDb().prepare(`DELETE FROM ${t}`).run();
});
after(() => { console.log = realLog; try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const TEAMS = { India: '6', Australia: '2', England: '1', 'England Lions': '952', Victoria: '30', Tasmania: '31' };
const match = (id, start, a, b, cls = '1', card = 'Test') => ({ id, date: iso(start), name: `${a} v ${b}`, competitions: [{ id, date: iso(start), endDate: iso(start + 5 * DAY), timeValid: true,
    class: { internationalClassId: cls, generalClassCard: card }, status: { type: { id: '0', description: 'Scheduled', state: 'pre' } },
    competitors: [a, b].map((n, i) => ({ id: TEAMS[n], homeAway: i ? 'away' : 'home', score: '', team: { id: TEAMS[n], displayName: n, name: n, location: n } })) }] });
const block = (id, ...list) => ({ leagues: [{ id, name: `Series ${id}` }], events: list });
const tennis = (id, start, days, name, major = false) => ({ id, date: iso(start), endDate: iso(start + days * DAY), major, name }); // no draw yet: no groupings, no status
const golf = (id, start, name) => ({ id, date: iso(start), endDate: iso(start + 3 * DAY), name, status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } },
    competitions: [{ id, date: iso(start), endDate: iso(start + 3 * DAY), timeValid: false, status: { period: 0, type: { name: 'STATUS_SCHEDULED', state: 'pre' } } }] });
const race = (id, start, name) => ({ id, date: iso(start), name, competitions: [{ id, date: iso(start), timeValid: true, status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } } }] });

/** The collector's passes, ESPN answering `answers` by path and dates (`cricket/scorepanel|202703`), nothing of any other; -> what was asked. */
async function read(leagues, answers, { now = NOW, passes = 60 } = {}) {
    const asked = [];
    const c = dashboard.createCollector({ store: dashboard.store(), clock: () => now, enabled: () => true, leagues: () => new Set(leagues), followed: () => new Map(), windowDemand: () => false, busy: () => false, season: true,
        fetchJson: async (url) => {
            const [, at, dates] = /sports\/(.+?)(?:\/scoreboard)?(?:\?dates=(\d+).*)?$/.exec(url);
            asked.push(`${at}|${dates}`);
            return answers[`${at}|${dates}`] || (at === 'cricket/scorepanel' ? { scores: [] } : { events: [] });
        } });
    for (let i = 0; i < passes; i++, now += 60e3) await c.refresh();
    c.stop();
    return asked;
}
const stored = (days = 400) => official.games(NOW, days * DAY, { open: true }).map(g => [g.league, g.id, g.startKnown]);
const panel = (...blocks) => ({ scores: blocks });

test('a cricket tour is stored weeks before its first match, each match under its own competition', async () => {
    const at = NOW + 60 * DAY;
    const asked = await read(['Cricket', 'Other cricket'], { [`cricket/scorepanel|${ym(at)}`]: panel(
        block('24281', match('1', at, 'India', 'Australia')),
        block('24628', match('2', at + DAY, 'England Lions', 'Australia', '0', 'First-class'), match('3', at + 2 * DAY, 'England', 'Australia')),
        block('24700', match('4', at, 'India', 'England', '8')), // a women's Test: nobody follows those
        block('8043', match('5', at, 'Victoria', 'Tasmania', '0', 'First-class')), // the Sheffield Shield has a competition of its own
        block('23079', { leagueId: '23079', isTopEvent: false })) }); // ESPN lists some with nothing in them
    assert.deepEqual(stored().sort(), [['Cricket', 'espn:cricket/24281:1', true], ['Cricket', 'espn:cricket/24628:3', true], ['Other cricket', 'espn:cricket/24628:2', true]]);
    assert.equal(official.game('espn:cricket/24281:1').format, 'test');
    assert.equal(asked.filter(a => a === `cricket/scorepanel|${ym(at)}`).length, 1, 'one answer for both, once a day');
});

test('a month ESPN cuts at 300 matches: the days after the cut are read one by one', async () => {
    const first = new Date(NOW); first.setUTCDate(1); first.setUTCMonth(first.getUTCMonth() + 2); first.setUTCHours(0, 0, 0, 0);
    const start = first.getTime(), cut = start + 15 * DAY, late = start + 25 * DAY;
    const many = Array.from({ length: 300 }, (_, i) => match(`m${i}`, start + Math.floor(i / 20) * DAY + H, 'Victoria', 'Tasmania', '0', 'First-class'));
    many[299].date = many[299].competitions[0].date = iso(cut + 5 * H);
    const answers = { [`cricket/scorepanel|${ym(start)}`]: panel(block('900', ...many)), [`cricket/scorepanel|${ymd(late)}`]: panel(block('24270', match('77', late, 'Australia', 'India'))) };
    const asked = await read(['Cricket'], answers, { passes: 80 });
    assert.deepEqual(stored().map(g => g[1]), ['espn:cricket/24270:77']);
    const days = asked.filter(a => a.startsWith(`cricket/scorepanel|${ym(start)}`) && a.length === 27).map(a => +a.slice(-2)).sort((a, b) => a - b);
    assert.deepEqual([days[0], days.length], [16, new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate() - 15], 'from the day of the last match listed to the month\'s end, once each');
});

test('tennis, golf, fight nights and races months ahead are stored; a race with no hour yet waits for one', async () => {
    const day = Date.parse(`${iso(NOW + 90 * DAY).slice(0, 10)}T00:00Z`), eastern = [4, 5].map(h => day + h * H).find(t => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(t) === '00');
    const month = ym(eastern), bouts = { id: '6', date: iso(day + 22 * H), name: 'UFC 340', competitions: [{ id: '601', date: iso(day + 22 * H), timeValid: true, status: { type: { name: 'STATUS_CANCELED', state: 'post' } }, competitors: [] },
        { id: '602', date: iso(day + 23 * H), timeValid: true, status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } }, competitors: [] }], status: { type: { name: 'STATUS_SCHEDULED', state: 'pre' } } };
    const asked = await read(['Grand Slams', 'ATP Tour', 'Majors', 'UFC', 'NASCAR'], {
        [`tennis/atp|${month}`]: { events: [tennis('154-2027', eastern, 15, 'Australian Open', true), tennis('29-2027', eastern, 7, 'Open Occitanie')] },
        [`golf/pga|${month}`]: { events: [golf('401', eastern, 'Masters Tournament'), golf('402', eastern, 'RBC Heritage'), { ...golf('403', eastern, 'Ryder Cup'), competitions: undefined }] },
        [`mma/ufc|${month}`]: { events: [bouts] },
        [`racing/nascar-premier|${month}`]: { events: [race('1', day + 19.5 * H, 'Daytona 500'), race('2', eastern, 'NASCAR Cup Series at Atlanta')] }
    }, { passes: 80 });
    assert.deepEqual(stored().sort(), [['ATP Tour', 'espn:tennis/atp:29-2027', true], ['Grand Slams', 'espn:tennis/atp:154-2027', true], ['Majors', 'espn:golf/pga:401', true],
        ['NASCAR', 'espn:racing/nascar-premier:1', true], ['NASCAR', 'espn:racing/nascar-premier:2', false], ['UFC', 'espn:mma/ufc:6', true]]);
    assert.equal(official.stateOf('espn:mma/ufc:601'), null, 'a bout called off is no game');
    assert.equal(asked.filter(a => a === `tennis/atp|${month}`).length, 1);
});

test('a competition newly followed has its months read though another of the same list was read today', () => {
    const wanted = ['Cricket'], first = season.nextPart([], NOW, wanted);
    for (let p = first; p; p = season.nextPart([], NOW, wanted)) season.keep(p, panel(), NOW, dashboard.store().nextRead());
    season._reset();
    assert.equal(season.nextPart([], NOW, wanted), null);
    assert.deepEqual(season.nextPart([], NOW, ["Women's Cricket", 'Cricket']), { source: 'cricket/scorepanel', league: "Women's Cricket", dates: first.dates, also: ['Cricket'] });
});

test('an answer that is no list leaves its month due', () => {
    const part = season.nextPart([], NOW, ['Cricket']);
    season.keep(part, { events: [] }, NOW, dashboard.store().nextRead());
    season._reset();
    assert.deepEqual(season.nextPart([], NOW, ['Cricket']), part);
});

const listing = (title, start, league, hours = 7) => ({ id: `${title}|${start}`, kind: 'event', title, league, start, end: start + hours * H, live: true, description: null, aliases: [],
    channels: [{ id: `${source.id}:pos_1`, sourceId: source.id, stableId: 'one', name: 'One', start, end: start + hours * H }] });
test('ESPN down since weeks before: the tour and the tournament are recorded from what was stored', async () => {
    const at = NOW + 60 * DAY, noon = Date.parse(`${iso(at).slice(0, 10)}T05:00Z`);
    await read(['Cricket', 'Grand Slams'], { [`cricket/scorepanel|${ym(at)}`]: panel(block('24281', match('1', at, 'India', 'Australia'))),
        [`tennis/atp|${ym(noon)}`]: { events: [tennis('154-2027', noon, 15, 'Australian Open', true)] } }, { passes: 80 });
    const add = m => sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, pre_buffer_min, post_buffer_min, new_only, enabled, created_at) VALUES ('sport', ?, 0, 0, 0, 1, ?)").run(m, NOW).lastInsertRowid;
    const cricket = add('Cricket'), slams = add('Grand Slams');
    events = [listing('Cricket: India v Australia, 1st Test', at, 'Cricket'), listing('Tennis: Australian Open Day 1', noon + 20 * H, 'Grand Slams'), listing('Cricket: India v England', at + 3 * H, 'Cricket')];
    await rules.evaluate({ now: at - 12 * H, fresh: true });
    const booked = id => sqlite.getDb().prepare("SELECT program_start FROM scheduled_recordings WHERE rule_id = ? AND status = 'scheduled'").all(id).map(s => s.program_start);
    assert.deepEqual([booked(cricket), booked(slams)], [[at], [noon + 20 * H]]);
});
