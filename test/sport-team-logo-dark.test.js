const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const espnFixtures = require('../server/services/sportsFixturesEspn.mts');
const espn = require('../server/services/sportsScoresEspn.mts');
const { createStore } = require('../server/services/sportsDashboardStore.mts');
const dashboard = require('../server/services/sportsDashboard.mts'), sportCards = require('../server/services/sportCards.mts');

// #425 (1.19.0): Swansea's black crest was near invisible on a dark Sport card. ESPN's /teams answer gives each team
// `logos` with a "dark" variant (drawn for dark backgrounds); a scoreboard gives only the default `logo`. The server now
// picks the dark variant wherever ESPN gives one: the roster (teamFields), a team schedule's competitors, and a card's side
// (from its league's kept roster, by ESPN team id). Fails before 1.19.0: every path took `logo` / `logos[0]`, the default.
const evidence = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sports-feed-evidence.json')));
const sample = label => evidence.samples.find(s => s.label === label);
const H = 3600000, NOW = Date.parse('2026-10-29T01:00Z');
const databases = [];
after(() => databases.forEach(db => db.close()));

const DEFAULT = 'https://a.espncdn.com/i/teamlogos/soccer/500/318.png';
const DARK = 'https://a.espncdn.com/i/teamlogos/soccer/500-dark/318.png';
const swansea = (extra = {}) => ({ id: '318', displayName: 'Swansea City', shortDisplayName: 'Swansea', logos: [
    { href: DEFAULT, rel: ['full', 'default'] }, { href: DARK, rel: ['full', 'dark'] }], ...extra });

test('teamLogo: the dark variant first, then logo, then logos[0]; only https a.espncdn.com', () => {
    assert.equal(espnFixtures.teamLogo(swansea()), DARK);
    assert.equal(espnFixtures.teamLogo(swansea({ logo: DEFAULT })), DARK, 'dark beats the default logo field');
    assert.equal(espnFixtures.teamLogo({ logo: DEFAULT }), DEFAULT, 'no logos: the default as before');
    assert.equal(espnFixtures.teamLogo({ logos: [{ href: DEFAULT, rel: ['full', 'default'] }] }), DEFAULT);
    assert.equal(espnFixtures.teamLogo({ logo: DEFAULT, logos: [{ href: 'https://evil.example/x.png', rel: ['dark'] }] }), DEFAULT,
        'a dark variant elsewhere than ESPN is ignored');
    assert.equal(espnFixtures.darkTeamLogo({ logo: DEFAULT }), null);
});

test('a roster entry (ESPN /teams) keeps the dark badge and says so; a scoreboard team does not claim one', async () => {
    const realFetch = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' },
        json: async () => ({ sports: [{ leagues: [{ teams: [{ team: swansea() }, { team: { id: '359', displayName: 'Arsenal', logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/359.png' } }] }] }] }),
        text: async () => JSON.stringify({ sports: [{ leagues: [{ teams: [{ team: swansea() }, { team: { id: '359', displayName: 'Arsenal', logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/359.png' } }] }] }] }) });
    try {
        const r = await espnFixtures.fetchTeams('soccer/eng.2');
        assert.equal(r.ok, true);
        const [s, a] = r.teams;
        assert.equal(s.logo, DARK);
        assert.equal(s.logoDark, true);
        assert.equal(a.logo, 'https://a.espncdn.com/i/teamlogos/soccer/500/359.png');
        assert.ok(!('logoDark' in a));
    } finally { global.fetch = realFetch; }
});

test('a card side takes its league roster\'s dark badge by ESPN id; no roster, or no dark one, keeps the scoreboard\'s', () => {
    const p = structuredClone(sample('EPL-final'));
    const comp = p.events[0].competitions[0];
    const [a, b] = comp.competitors;
    const [g] = espn.normalize(p, 'EPL', 'soccer/eng.1');
    assert.ok(g && g.id.startsWith('espn:'), 'an ESPN game');
    const db = new Database(':memory:'); databases.push(db);
    const s = createStore(db);
    s.ingest([{ ...g, start: NOW - H }], NOW - 1000);
    const card = options => sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [], ...options }).games.find(x => x.id === g.id);
    const before = card({});
    assert.ok(before, 'the game is on the dashboard');
    const idA = String(a.team.id), idB = String(b.team.id);
    const rosterOf = league => league === 'EPL' ? [
        { id: idA, displayName: 'A', logo: DARK, logoDark: true },
        { id: idB, displayName: 'B', logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/1.png' }] : [];
    const after = card({ rosterOf });
    assert.equal(after.competitors[0].logo, DARK, 'the roster\'s dark badge');
    assert.equal(after.competitors[1].logo, before.competitors[1].logo, 'no dark one in the roster: the scoreboard\'s');
    assert.equal(card({ rosterOf: () => { throw new Error('db'); } }).competitors[0].logo, before.competitors[0].logo, 'a failed read changes nothing');
});

test('a team schedule competitor with logos takes the dark one (sportsScoresEspn)', () => {
    const p = structuredClone(sample('EPL-final'));
    const [a] = p.events[0].competitions[0].competitors;
    a.team.logos = [{ href: DEFAULT, rel: ['full', 'default'] }, { href: DARK, rel: ['full', 'dark'] }];
    assert.equal(espn.normalize(p, 'EPL', 'soccer/eng.1')[0].competitors[0].logo, DARK);
});

test('the dashboard worker passes the league rosters (read-only, its own database)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../server/services/sportsDashboardWorker.mts'), 'utf8');
    assert.match(src, /rosterOf(: [^=]+=> [^=]+)? = league => sportsFixtures\.teamsOf\(league, db\)/);
    assert.match(src, /buildDashboard\(source, \{ \.\.\.options, events, rosterOf, stored \}\)/);
});

// ---- Codex round 2 on 1.19.0 -------------------------------------------------------------------------------------------

// medium: the dashboard read the raw roster by id, so a card side ESPN names with its misnamed entry (GCFC id under
// "Sydney Swans") showed the Gold Coast crest. Fails before the fix: that side keeps the crest; the same id under its own
// name (Gold Coast Suns) must still take the roster's dark badge.
test('Codex R2 #425/#430: a card side under the misnamed roster entry\'s id and name gets no badge; the id under its own name does', () => {
    const p = structuredClone(sample('EPL-final'));
    const [a, b] = p.events[0].competitions[0].competitors;
    const [g] = espn.normalize(p, 'EPL', 'soccer/eng.1');
    const idA = String(a.team.id), idB = String(b.team.id);
    const SUNS_DARK = 'https://a.espncdn.com/i/teamlogos/afl/500-dark/gcfc.png';
    const rosterOf = league => league === 'EPL' ? [
        { id: idA, displayName: 'Sydney Swans', abbreviation: 'GCFC', logo: SUNS_DARK, logoDark: true },
        { id: '9', displayName: 'Sydney Swans', abbreviation: 'SYD', logo: 'https://a.espncdn.com/i/teamlogos/afl/500/syd.png' },
        { id: idB, displayName: 'B', logo: 'https://a.espncdn.com/i/teamlogos/soccer/500/1.png' }] : [];
    const card = name => {
        const db = new Database(':memory:'); databases.push(db);
        const s = createStore(db);
        s.ingest([{ ...g, start: NOW - H, competitors: g.competitors.map((c, i) => i === 0 ? { ...c, name } : c) }], NOW - 1000);
        return sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [], rosterOf }).games.find(x => x.id === g.id);
    };
    assert.equal(card('Sydney Swans').competitors[0].logo, null, 'the misnamed side: no Gold Coast crest');
    assert.equal(card('Gold Coast Suns').competitors[0].logo, SUNS_DARK, 'the same id under its own name keeps the dark badge');
});
