// What builds before D-87 left in `sport_fixtures`: their fixture refresh stored one record per ESPN competition, and the
// last complete window in `sport_fixture_status`. Nothing writes the table now, but sportsFixtures.snapshot (storedLeague)
// and scheduleGames still read it after an upgrade, so the tests make its rows here, in those builds' shape.
const { teamsFromScoreboard } = require('../../server/services/sportsFixturesEspn.mts');
const H = 3600000;

/** Every competition of an ESPN scoreboard as those builds stored it (F1: one per session); `source` is the ESPN path. */
function oldRecords(json, source) {
    return json.events.flatMap(event => event.competitions.map(comp => {
        const teams = (comp.competitors || []).flatMap(c => teamsFromScoreboard({ teams: [c.team] })).slice(0, 2);
        const end = Date.parse(comp.endDate || event.endDate || '');
        return { id: String(comp.id ?? event.id), eventName: event.name || event.shortName || null, sessionAbbr: comp.type?.abbreviation ?? null,
            start: Date.parse(comp.date || event.date), end: Number.isFinite(end) ? end : null, teams: teams.length === 2 ? teams : null, source };
    }));
}

/** Store `league` as a complete refresh at `now` did: its records, its window (36 h back, 72 h ahead) and, if given, its roster. */
function storeOldFixtures(db, league, records, { now, teams = null }) {
    db.prepare('DELETE FROM sport_fixtures WHERE league = ?').run(league);
    const insert = db.prepare('INSERT INTO sport_fixtures (league, fixture_id, start, data, updated_at) VALUES (?, ?, ?, ?, ?)');
    for (const r of records) insert.run(league, r.sessionAbbr ? `${r.id}#${r.sessionAbbr}` : r.id, r.start, JSON.stringify(r), now);
    db.prepare(`INSERT OR REPLACE INTO sport_fixture_status (league, last_attempt_at, last_success_at, fixture_count, covered_from, covered_to)
        VALUES (?, ?, ?, ?, ?, ?)`).run(league, now, now, records.length, now - 36 * H, now + 72 * H);
    if (teams) db.prepare('INSERT OR REPLACE INTO sport_fixture_teams (league, data, updated_at) VALUES (?, ?, ?)').run(league, JSON.stringify(teams), now);
}

module.exports = { oldRecords, storeOldFixtures };
