const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const espn = require('../server/services/sportsScoresEspn.mts');
const { createStore } = require('../server/services/sportsDashboardStore.mts');
const dashboard = require('../server/services/sportsDashboard.mts'), sportCards = require('../server/services/sportCards.mts');

// #421 (1.19.0, server part only; the card tint is still being designed): each side of a Sport card carries ESPN's team
// colours, `color` and `alternateColor` (six lower-case hex digits), from the feed to the C-O/C-R card; absent (no key)
// when ESPN gives none or gives something else. Fails before 1.19.0: the sides carried no colour.
const evidence = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/sports-feed-evidence.json')));
const sample = label => evidence.samples.find(s => s.label === label);
const H = 3600000, NOW = Date.parse('2026-10-29T01:00Z');
const databases = [];
after(() => databases.forEach(db => db.close()));

test('#421: sides carry ESPN team colours from the feed to the card; none, blank or malformed = no key', () => {
    const p = structuredClone(sample('NFL-final'));
    const [a, b] = p.events[0].competitions[0].competitors;
    a.team.color = '#97233F'; a.team.alternateColor = '000000';
    b.team.color = 'blue'; delete b.team.alternateColor;
    const [g] = espn.normalize(p, 'NFL', 'football/nfl');
    assert.equal(g.competitors[0].color, '97233f');
    assert.equal(g.competitors[0].alternateColor, '000000');
    assert.ok(!('color' in g.competitors[1]) && !('alternateColor' in g.competitors[1]));
    const db = new Database(':memory:'); databases.push(db);
    const s = createStore(db);
    s.ingest([{ ...g, start: NOW - H }], NOW - 1000);
    const card = sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [] }).games.find(x => x.id === g.id);
    assert.ok(card, 'the game is on the dashboard');
    assert.equal(card.competitors[0].color, '97233f');
    assert.equal(card.competitors[0].alternateColor, '000000');
    assert.ok(!('color' in card.competitors[1]) && !('alternateColor' in card.competitors[1]), 'no key when unknown');
});

test('#421: a stored side colour that is not six hex digits never reaches a card', () => {
    const p = structuredClone(sample('NFL-final'));
    const [g] = espn.normalize(p, 'NFL', 'football/nfl');
    g.competitors[0].color = 'javascript:1'; g.competitors[1].color = 'ABCDEF';
    const db = new Database(':memory:'); databases.push(db);
    const s = createStore(db);
    s.ingest([{ ...g, start: NOW - H }], NOW - 1000);
    const card = sportCards.buildDashboard(s, { now: NOW, userId: '1', events: [] }).games.find(x => x.id === g.id);
    assert.ok(!('color' in card.competitors[0]));
    assert.ok(!('color' in card.competitors[1]), 'upper case is not what the feed stores');
});

// Codex R1 (medium): the records an older build stored (sport_fixtures) came through sportsFixturesEspn.teamFields, which
// dropped the colours; a recording's sides still read them (recordingRows). Fails before the fix: no colours there.
test('#421 Codex R1: a stored fixture game (sport_fixtures) keeps ESPN team colours too', () => {
    const fixtures = require('../server/services/sportsFixtures.mts');
    const p = structuredClone(sample('NFL-final'));
    const [a, b] = p.events[0].competitions[0].competitors;
    a.team.color = '97233F'; a.team.alternateColor = '#000000'; delete b.team.color; delete b.team.alternateColor;
    const [rec] = require('./helpers/oldFixtureStore').oldRecords(p, 'football/nfl');
    assert.equal(rec.teams[0].color, '97233f');
    assert.equal(rec.teams[0].alternateColor, '000000');
    assert.ok(!('color' in rec.teams[1]));
    const db = new Database(':memory:'); databases.push(db);
    db.exec('CREATE TABLE sport_fixtures (league TEXT, fixture_id TEXT, start INTEGER, data TEXT)');
    db.prepare('INSERT INTO sport_fixtures (league, fixture_id, start, data) VALUES (?, ?, ?, ?)')
        .run('NFL', rec.id, rec.start, JSON.stringify(rec));
    const [g] = fixtures.scheduleGames(db, new Set(['NFL']));
    assert.ok(g, 'the schedule game');
    assert.equal(g.competitors[0].color, '97233f');
    assert.equal(g.competitors[0].alternateColor, '000000');
    assert.ok(!('color' in g.competitors[1]));
});
