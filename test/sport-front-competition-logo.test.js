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
const auth = load('auth'), db = load('db'), dashboard = load('services/sportsDashboard.mts');
const fx = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'espn', name), 'utf8'));
let server, base, token;

const AFL_DEFAULT = 'https://a.espncdn.com/i/leaguelogos/australian-football/500/afl.png';
const AFL_DARK = 'https://a.espncdn.com/i/leaguelogos/australian-football/500-dark/afl.png';

before(async () => {
    token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    load('services/sportsEvents.mts').stubs.eventsResponse= async () => ({ body: Buffer.from(JSON.stringify({ events: [] })) });
    load('db/recordingsDb.mts').initSchema();
    const app = express(); app.use(express.json());
    app.use('/api/sports', load('routes/sports.mts').default);
    server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', err => err ? reject(err) : resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    dashboard.stop();
    load('services/sportsEvents.mts').shutdown();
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
    const espn = load('services/sportsScoresEspn.mts');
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
    const { F1_LOGO } = load('services/sportFrontBanners.mts');
    for (const g of byLeague('F1')) assert.equal(g.competitionLogo, `/api/logo/${keyForUrl(F1_LOGO)}`, 'F1: its series logo');
    // the cache serves the registered address
    const row = load('db/sqlite').getDb().prepare('SELECT url FROM logo_cache WHERE key = ?').get(keyForUrl(AFL_DEFAULT));
    assert.equal(row?.url, AFL_DEFAULT);
});

test('Codex R1 on 1089 (medium): a newer observation without logos keeps the stored logo; a newer valid logo replaces it', async () => {
    const espn = load('services/sportsScoresEspn.mts');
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
    const { leagueLogo } = load('services/sportsFixturesEspn.mts');
    assert.equal(leagueLogo({ leagues: [{ logos: [{ href: AFL_DARK, rel: ['full', 'dark'] }, { href: AFL_DEFAULT, rel: ['full', 'default'] }] }] }), AFL_DEFAULT);
    assert.equal(leagueLogo({ leagues: [{ logos: [{ rel: ['default'] }, { href: AFL_DARK, rel: ['full', 'dark'] }] }] }), AFL_DARK);
    assert.equal(leagueLogo({ leagues: [{ logos: [{ href: 'https://evil.example/x.png', rel: ['default'] }] }] }), null);
    assert.equal(leagueLogo({ leagues: [{}] }), null);
    assert.equal(leagueLogo(null), null);
    // the schedule read (#282, collector off) keeps it on each stored record, as the collector's catalogue does
    const { recordsFromScoreboard } = load('services/sportsFixturesEspn.mts');
    const afl = fx('afl-20260926.json');
    assert.ok(recordsFromScoreboard(afl).every(r => !('competitionLogo' in r)));
    afl.leagues = [{ logos: [{ href: AFL_DEFAULT, rel: ['full', 'default'] }] }];
    assert.ok(recordsFromScoreboard(afl).length && recordsFromScoreboard(afl).every(r => r.competitionLogo === AFL_DEFAULT));
});

// #463 (C-R additive): every follow carries `competitionLogo`, its league's logo as a logo-cache path, so a favourite
// with no badge of its own (an F1 driver) draws the competition's logo rather than line art; null when none is known.
test('#463: follows carry competitionLogo: F1 its series logo with no race in range, a league from its cards, else null; no raw address', async () => {
    const { keyForUrl } = load('services/logoCache');
    const { F1_LOGO } = load('services/sportFrontBanners.mts');
    // the earlier test's race is taken out of the store (Codex fix check: a backdated final could come back as a recent
    // result), so only the fallback can give the F1 logo
    const sql = load('db/sqlite').getDb();
    sql.prepare('DELETE FROM sports_score_history WHERE game_id = ?').run('espn:racing/f1:1');
    sql.prepare('DELETE FROM sports_dashboard_catalog WHERE id = ?').run('espn:racing/f1:1');
    assert.equal((await call('/api/sports/follows', { sports: [
        { sport: 'Motorsport', leagues: ['F1'], teams: ['Max Verstappen'] },
        { sport: 'Australian football', leagues: ['AFL'], teams: ['Fremantle'] },
        { sport: 'Basketball', leagues: ['NBA'], teams: ['Boston Celtics'] }] })).status, 200);
    const r = await call('/api/sports/front');
    assert.equal(r.status, 200, r.text);
    assert.ok(!/espncdn/i.test(r.text), 'no ESPN address in the C-R answer');
    const body = JSON.parse(r.text);
    for (const f of body.follows) assert.ok(Object.hasOwn(f, 'competitionLogo'), `${f.name}: competitionLogo on every follow`);
    const of = name => body.follows.find(f => f.name === name);
    // Codex R1 (low): no race in range, so the logo can only come from the F1 fallback, not a card
    assert.equal(body.games.filter(g => g.league === 'F1').length, 0, 'no F1 card in range');
    assert.equal(of('Max Verstappen').state, 'none');
    assert.equal(of('Max Verstappen').gameId, null);
    assert.equal(of('Max Verstappen').logo, null, 'a driver has no badge of their own');
    assert.equal(of('Max Verstappen').competitionLogo, `/api/logo/${keyForUrl(F1_LOGO)}`, 'F1: its series logo');
    const aflCard = body.games.find(g => g.league === 'AFL' && g.competitionLogo);
    assert.ok(aflCard, 'an AFL card with its competition logo');
    assert.equal(of('Fremantle').competitionLogo, aflCard.competitionLogo, 'a league with cards: their competition logo');
    assert.equal(of('Boston Celtics').competitionLogo, null, 'nothing known: null');
});

test('#463: leagueLogos: F1 always; else the latest stored game of the league with an ESPN competition logo; never another address', () => {
    const { leagueLogos } = load('services/sportFront.mts');
    const { keyForUrl } = load('services/logoCache');
    const { F1_LOGO } = load('services/sportFrontBanners.mts');
    const OLD = 'https://a.espncdn.com/i/leaguelogos/australian-football/500/afl-old.png';
    const store = { catalog: () => [
        { league: 'AFL', start: 1, competitionLogo: OLD },
        { league: 'AFL', start: 2, competitionLogo: AFL_DEFAULT },
        { league: 'NRL', start: 3, competitionLogo: 'https://evil.example/nrl.png' },
        { league: 'NBA', start: 4 }] };
    const of = leagueLogos(store);
    assert.equal(of('F1'), `/api/logo/${keyForUrl(F1_LOGO)}`);
    assert.equal(of('AFL'), `/api/logo/${keyForUrl(AFL_DEFAULT)}`, 'the latest kept logo');
    assert.equal(of('NRL'), null, 'not an ESPN address: none');
    assert.equal(of('NBA'), null);
    assert.equal(leagueLogos(null)('F1'), `/api/logo/${keyForUrl(F1_LOGO)}`, 'no catalogue (collector off): F1 still');
    assert.equal(leagueLogos(null)('AFL'), null);
    assert.equal(leagueLogos({ catalog: () => { throw new Error('closed'); } })('AFL'), null, 'never throws');
});

test('#463: arrange: a follow\'s competition logo is its pick\'s, else a card of its league, else competitionLogoFor; only cache paths', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.now();
    const card = (id, league, start, competitionLogo) => ({ id, league, title: id, start, end: null, status: 'scheduled', competitors: [],
        channels: [], competitionLogo });
    const prefs = { spoilerFree: false, sports: [
        { sport: 'Australian football', leagues: ['AFL'], teams: ['Fremantle', 'Geelong'] },
        { sport: 'Rugby league', leagues: ['NRL'], teams: ['Storm'] },
        { sport: 'Basketball', leagues: ['NBA'], teams: ['Celtics'] }] };
    const games = [card('a1', 'AFL', now + H, null), card('a2', 'AFL', now + 2 * H, '/api/logo/afl'), card('n1', 'NRL', now + H, 'https://a.espncdn.com/x.png')];
    const followMatches = { a1: [{ name: 'Fremantle', competitor: 0 }], n1: [{ name: 'Storm', competitor: 0 }] };
    const f = arrange({ now, timezone: 'Etc/GMT', games, followMatches }, prefs,
        { competitionLogoFor: l => ({ NRL: '/api/logo/nrl', NBA: 'https://a.espncdn.com/nba.png' })[l] ?? null });
    const of = name => f.follows.find(x => x.name === name);
    assert.equal(of('Fremantle').competitionLogo, '/api/logo/afl', 'its pick has none: another card of the league');
    assert.equal(of('Geelong').competitionLogo, '/api/logo/afl', 'no card of its own: a card of its league');
    assert.equal(of('Storm').competitionLogo, '/api/logo/nrl', 'a raw address on a card is never passed on');
    assert.equal(of('Celtics').competitionLogo, null, 'nor from competitionLogoFor');
});

test('#463 Codex R1: a group (Internationals) lends no league-wide logo: only the follow\'s own card\'s', () => {
    const { arrange } = load('services/sportFront.mts');
    const now = Date.now();
    const card = (id, start, competitionLogo) => ({ id, league: 'Internationals', title: id, start, end: null, status: 'scheduled',
        competitors: [], channels: [], competitionLogo });
    const prefs = { spoilerFree: false, sports: [{ sport: 'Football', leagues: ['Internationals'], teams: ['Australia', 'Brazil'] }] };
    const games = [card('wc', now + H, '/api/logo/worldcup'), card('friendly', now + 2 * H, null)];
    const followMatches = { wc: [{ name: 'Brazil', competitor: 0 }], friendly: [{ name: 'Australia', competitor: 0 }] };
    const f = arrange({ now, timezone: 'Etc/GMT', games, followMatches }, prefs, { competitionLogoFor: () => '/api/logo/any' });
    const of = name => f.follows.find(x => x.name === name);
    assert.equal(of('Brazil').competitionLogo, '/api/logo/worldcup', 'its own card\'s');
    assert.equal(of('Australia').competitionLogo, null, 'never the World Cup\'s for a friendly, nor the catalogue\'s');
});
