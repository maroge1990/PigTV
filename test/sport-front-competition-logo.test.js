const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const express = require('express');

// 1.14.0 (C-R additive): every card of GET /api/sports/front carries `competitionLogo`, the competition's logo from the
// ESPN scoreboard it came from (`leagues[0].logos`, the default light one) or F1's series logo, as an opaque logo-cache
// path (`/api/logo/<key>`), null when none is known; never the ESPN address itself. C-O (/dashboard) stays without it.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-sport-competition-logo-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
const load = p => require(path.join(sandbox, 'server', p));
process.env.JWT_SECRET = 'test-only-sport-competition-logo-key-at-least-32-characters';
process.env.PIGTV_DB_BACKUPS = '0';
delete process.env.PIGTV_SPORTS_DASHBOARD;
delete process.env.PIGTV_SPORT_FIXTURES;
const H = 3600000;
const auth = load('auth'), db = load('db'), dashboard = load('services/sportsDashboard');
const fx = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'espn', name), 'utf8'));
let server, base, token;

const AFL_DEFAULT = 'https://a.espncdn.com/i/leaguelogos/australian-football/500/afl.png';
const AFL_DARK = 'https://a.espncdn.com/i/leaguelogos/australian-football/500-dark/afl.png';

before(async () => {
    token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    load('services/sportsEvents').eventsResponse = async () => ({ body: Buffer.from(JSON.stringify({ events: [] })) });
    load('db/recordingsDb').initSchema();
    const app = express(); app.use(express.json());
    app.use('/api/sports', load('routes/sports'));
    server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', err => err ? reject(err) : resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    dashboard.stop();
    load('services/sportsEvents').shutdown();
    if (server?.listening) await new Promise(r => server.close(r));
    load('db/sqlite').getDb().close();
    fs.rmSync(sandbox, { recursive: true, force: true });
});
async function call(url, body) {
    const r = await fetch(base + url, { method: body ? 'PUT' : 'GET',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, text: await r.text() };
}
const scheduled = { state: 'scheduled', progress: {}, scores: null, situation: null };

test('C-R: a card from a scoreboard with leagues[0].logos carries its logo-cache path, one without null, F1 its series logo; no raw address', async () => {
    const espn = load('services/sportsScoresEspn');
    // ESPN's AFL scoreboard with its league logos (dark first, so the pick is by `rel`, not order)
    const afl = fx('afl-20260926.json');
    afl.leagues = [{ ...(afl.leagues?.[0] || {}), logos: [{ href: AFL_DARK, rel: ['full', 'dark'] }, { href: AFL_DEFAULT, rel: ['full', 'default'] }] }];
    const now = Date.now();
    const at = (g, i) => ({ ...g, start: now + (2 + i) * H, end: null, snapshot: scheduled });
    const aflGames = espn.normalize(afl, 'AFL', 'australian-football/afl').map(at);
    const nfl = fx('nfl-20260927.json');
    assert.equal(nfl.leagues?.[0]?.logos, undefined, 'the NFL sample has no league logos');
    const nflGames = espn.normalize(nfl, 'NFL', 'football/nfl').slice(0, 1).map(at);
    assert.ok(aflGames.length && nflGames.length);
    const f1 = { id: 'espn:racing/f1:1', league: 'F1', title: 'Mexico City Grand Prix', start: now + 5 * H, end: null, session: 'Race',
        circuit: null, competitors: [], snapshot: scheduled };
    dashboard.store().ingest([...aflGames, ...nflGames, f1], now - 60000);
    assert.equal((await call('/api/sports/follows', { sports: [
        { sport: 'Australian football', leagues: ['AFL'], teams: [] },
        { sport: 'American football', leagues: ['NFL'], teams: [] },
        { sport: 'Motorsport', leagues: ['F1'], teams: [] }] })).status, 200);

    const r = await call('/api/sports/front');
    assert.equal(r.status, 200, r.text);
    assert.ok(!/espncdn/i.test(r.text), 'no ESPN address in the C-R answer');
    const body = JSON.parse(r.text);
    const { keyForUrl } = load('services/logoCache');
    const byLeague = league => body.games.filter(g => g.league === league);
    assert.ok(byLeague('AFL').length && byLeague('NFL').length && byLeague('F1').length, JSON.stringify(body.games.map(g => g.id)));
    for (const g of body.games) assert.ok(Object.hasOwn(g, 'competitionLogo'), `${g.id}: competitionLogo on every card`);
    for (const g of byLeague('AFL')) assert.equal(g.competitionLogo, `/api/logo/${keyForUrl(AFL_DEFAULT)}`, 'the default (light) league logo, through the cache');
    for (const g of byLeague('NFL')) assert.equal(g.competitionLogo, null, 'no league logos: null');
    const { F1_LOGO } = load('services/sportFrontBanners');
    for (const g of byLeague('F1')) assert.equal(g.competitionLogo, `/api/logo/${keyForUrl(F1_LOGO)}`, 'F1: its series logo');
    // the cache serves the registered address
    const row = load('db/sqlite').getDb().prepare('SELECT url FROM logo_cache WHERE key = ?').get(keyForUrl(AFL_DEFAULT));
    assert.equal(row?.url, AFL_DEFAULT);
});

test('Codex R1 on 1089 (medium): a newer observation without logos keeps the stored logo; a newer valid logo replaces it', async () => {
    const espn = load('services/sportsScoresEspn');
    const { keyForUrl } = load('services/logoCache');
    const OTHER = 'https://a.espncdn.com/i/leaguelogos/australian-football/500/afl-2027.png';
    const now = Date.now();
    const observe = logos => {
        const afl = fx('afl-20260926.json');
        afl.leagues = [{ ...(afl.leagues?.[0] || {}), ...(logos ? { logos } : {}) }];
        if (!logos) delete afl.leagues[0].logos;
        return espn.normalize(afl, 'AFL', 'australian-football/afl').map(g => ({ ...g, start: now + 2 * H, end: null, snapshot: scheduled }));
    };
    const aflLogo = async () => {
        const r = await call('/api/sports/front');
        assert.equal(r.status, 200, r.text);
        assert.ok(!/espncdn/i.test(r.text));
        const cards = JSON.parse(r.text).games.filter(g => g.league === 'AFL');
        assert.ok(cards.length);
        return cards.map(g => g.competitionLogo);
    };
    assert.equal((await call('/api/sports/follows', { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: [] }] })).status, 200);
    dashboard.store().ingest(observe([{ href: AFL_DEFAULT, rel: ['full', 'default'] }]), now - 30000);
    assert.deepEqual([...new Set(await aflLogo())], [`/api/logo/${keyForUrl(AFL_DEFAULT)}`]);
    dashboard.store().ingest(observe(null), now - 20000); // newer, accepted, no leagues[0].logos
    assert.deepEqual([...new Set(await aflLogo())], [`/api/logo/${keyForUrl(AFL_DEFAULT)}`], 'the stored logo is kept');
    dashboard.store().ingest(observe([{ href: OTHER, rel: ['full', 'default'] }]), now - 10000);
    assert.deepEqual([...new Set(await aflLogo())], [`/api/logo/${keyForUrl(OTHER)}`], 'a newer valid logo replaces it');
});

test('leagueLogo: default light first, else the first with an href; only https a.espncdn.com; else null', () => {
    const { leagueLogo } = load('services/sportsFixturesEspn');
    assert.equal(leagueLogo({ leagues: [{ logos: [{ href: AFL_DARK, rel: ['full', 'dark'] }, { href: AFL_DEFAULT, rel: ['full', 'default'] }] }] }), AFL_DEFAULT);
    assert.equal(leagueLogo({ leagues: [{ logos: [{ rel: ['default'] }, { href: AFL_DARK, rel: ['full', 'dark'] }] }] }), AFL_DARK);
    assert.equal(leagueLogo({ leagues: [{ logos: [{ href: 'https://evil.example/x.png', rel: ['default'] }] }] }), null);
    assert.equal(leagueLogo({ leagues: [{}] }), null);
    assert.equal(leagueLogo(null), null);
    // the schedule read (#282, collector off) keeps it on each stored record, as the collector's catalogue does
    const { recordsFromScoreboard } = load('services/sportsFixturesEspn');
    const afl = fx('afl-20260926.json');
    assert.ok(recordsFromScoreboard(afl).every(r => !('competitionLogo' in r)));
    afl.leagues = [{ logos: [{ href: AFL_DEFAULT, rel: ['full', 'default'] }] }];
    assert.ok(recordsFromScoreboard(afl).length && recordsFromScoreboard(afl).every(r => r.competitionLogo === AFL_DEFAULT));
});
