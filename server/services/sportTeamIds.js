/**
 * 1.16.0: ESPN team ids for the follows and team rules saved by name before 1.16.0. The name stays (display only, never
 * rewritten or removed); the id is added beside it: `teamIds` in a sport_follows value (sportPagePrefs, C-U) and
 * recording_rules.espn_id / espn_league for a 'team' rule, with espn_source 'migrated': kept for the apps, while the rule
 * still books by its name (Codex R2 high: a rule's competitions and the rosters change later, so no inferred id may narrow
 * what it books; only an id a client chose books by id, recordingRules.teamMatcher).
 *
 * A name gets an id only when a league roster (sportsFixtures.teamsOf, else rosterFor) names exactly the teams it
 * stands for: a follow takes every roster team of that name in its followed leagues (one name in two leagues stays both,
 * as its name match was); a rule takes the id only when the name is one team (one id) in the leagues it books from, else
 * it keeps its name match. Unmatched rows are counted, never named, in the log.
 *
 * Safe to run at every start: it only fills what is missing (idempotent); the rosters are read first and every write is
 * one transaction that re-reads each row and changes it only if it is still as read (rollback-safe: older builds ignore
 * the new field and columns and keep matching by name).
 */
const { getDb } = require('../db/sqlite');

const personKey = (s) => require('./textFold.mts').personKey(s);

/** The roster teams `name` stands for in one league's roster: by ESPN's display name or short display name. Codex R2 on
 * 1.19.0: through sportsFixtures.soundTeams, so ESPN's misnamed entry (the GCFC "Sydney Swans", #281/#430) gives no id. */
function teamsNamed(roster, name) {
    const key = personKey(name);
    if (!key) return [];
    return require('./sportsFixtures').soundTeams(roster || []).filter(t => t && t.id !== undefined && t.id !== null && /^\d{1,20}$/.test(String(t.id))
        && [t.displayName, t.shortDisplayName].some(n => typeof n === 'string' && personKey(n) === key));
}

/** [{ espnId, league }] for `name` across `leagues` (each id once, in league order). */
function idsFor(name, leagues, rosterOf) {
    const out = [];
    for (const league of leagues) {
        for (const t of teamsNamed(rosterOf(league), name)) {
            const espnId = String(t.id);
            if (!out.some(x => x.espnId === espnId && x.league === league)) out.push({ espnId, league });
        }
    }
    return out;
}

/** The leagues a team rule books from (teamCandidates): its maker's followed leagues of its sport (none while they follow
 * none), every league of the sport for a rule with no maker. */
function ruleLeagues(rule, followsOf) {
    const offered = require('./sportCatalog').sport(rule.sport)?.leagues || [];
    if (rule.created_by === null || rule.created_by === undefined) return offered;
    try { return (followsOf(rule.created_by)?.sports?.find(s => s.sport === rule.sport)?.leagues || []).filter(l => offered.includes(l)); }
    catch { return []; }
}

/** Every league of `leagues` has a roster (a missing or failed read could hide a second team of the name). */
const covered = (leagues, rosterOf) => leagues.length > 0 && leagues.every(l => (rosterOf(l) || []).length > 0);

/**
 * Whether booking by `espnId` takes exactly the collector's games that booking by name takes now, in `leagues`
 * (recordingRules.teamMatcher on today's catalogue): an id that would add or drop a game is not added.
 */
function sameGames(match, espnId, leagues, games, sport = null, league = null) {
    const { teamMatcher } = require('./recordingRules');
    const byName = teamMatcher({ match }), byId = teamMatcher({ match, espn_id: espnId, espn_source: 'chosen', sport, espn_league: league });
    const pick = (m) => games.filter(g => leagues.includes(g.league) && (g.competitors || []).some(c => m(c, g))).map(g => g.id).sort().join('\n');
    return pick(byName) === pick(byId);
}

/** The misnamed-entry test (sportsFixtures.misnamed) of `league`'s roster; never throws. */
function misnamedIn(league, rosterOf) {
    try { return require('./sportsFixtures').misnamed(typeof league === 'string' ? rosterOf(league) || [] : []); } catch { return () => false; }
}

/** Whether some follow holds ids no client chose (inferred at an earlier start), which a repair may need to read. */
function inferredIds(db) {
    try {
        return db.prepare('SELECT value FROM sport_follows').all().some(row => (parse(row.value)?.sports || [])
            .some(s => s && s.idsChosen !== true && Array.isArray(s.teamIds) && s.teamIds.length));
    } catch { return false; }
}

function parse(value) {
    try { const v = JSON.parse(value); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

/**
 * Work out the ids (reads only). `rosterOf(league)` -> roster array. Returns { rules: [{ id, match, espnId, league }],
 * follows: [{ userId, value, next }], counts }.
 */
function plan(db, rosterOf, games = null) {
    const prefs = require('./sportPagePrefs');
    if (!games) { try { games = require('./sportsDashboard').store().catalog(); } catch { games = []; } }
    const counts = { matched: 0, unmatched: 0, repaired: 0 };
    const rules = [];
    let ruleRows = [];
    try { ruleRows = db.prepare(`SELECT * FROM recording_rules WHERE kind = 'team' AND espn_id IS NULL`).all(); } catch { ruleRows = []; }
    for (const r of ruleRows) {
        const leagues = ruleLeagues(r, (id) => prefs.follows(id, db));
        const ids = idsFor(r.match, leagues, rosterOf);
        const distinct = [...new Set(ids.map(x => x.espnId))];
        if (distinct.length === 1 && covered(leagues, rosterOf) && sameGames(r.match, distinct[0], leagues, games, r.sport, ids[0].league)) {
            rules.push({ id: r.id, match: r.match, espnId: distinct[0], league: ids[0].league }); counts.matched++;
        } else counts.unmatched++;
    }
    const follows = [];
    let rows = [];
    try { rows = db.prepare('SELECT user_id, value FROM sport_follows').all(); } catch { rows = []; }
    for (const row of rows) {
        const stored = parse(row.value);
        if (!stored || !Array.isArray(stored.sports)) continue;
        const next = JSON.parse(row.value);
        let view = [];
        try { view = prefs.follows(row.user_id, db).sports; } catch { view = []; }
        let changed = false;
        next.sports.forEach((s, i) => {
            if (!s || typeof s !== 'object' || !Array.isArray(s.teams) || !s.teams.length || s.idsChosen === true) return;
            // its followed leagues as the server reads them (sanitised: canonical names, an old name's new leagues)
            const sport = require('./sportCatalog').sport(s.sport)?.sport;
            const leagues = view.find(x => x.sport === sport)?.leagues || [];
            let have = Array.isArray(s.teamIds) ? s.teamIds.filter(t => t && typeof t === 'object') : [];
            // Codex R2 on 1.19.0: an id an earlier start inferred from ESPN's misnamed entry (its id under that name) is
            // taken off again; ids a client chose (idsChosen, returned above) are never touched
            const bogus = have.filter(t => misnamedIn(t.league, rosterOf)(t.espnId, t.name));
            if (bogus.length) { have = have.filter(t => !bogus.includes(t)); counts.repaired += bogus.length; next.sports[i] = { ...s, teamIds: have }; changed = true; }
            const add = [];
            if (!covered(leagues, rosterOf)) { counts.unmatched += s.teams.length; return; }
            for (const name of s.teams) {
                if (typeof name !== 'string' || !name.trim()) continue;
                if (have.some(t => typeof t.name === 'string' && t.name.toLowerCase() === name.toLowerCase())) continue;
                const ids = idsFor(name, leagues, rosterOf);
                if (ids.length) { for (const x of ids) add.push({ name, ...x }); counts.matched++; }
                else counts.unmatched++;
            }
            if (add.length) { next.sports[i] = { ...s, teamIds: [...have, ...add] }; changed = true; }
        });
        if (changed) follows.push({ userId: row.user_id, value: row.value, next: JSON.stringify(next) });
    }
    return { rules, follows, counts };
}

/** Apply a plan in one transaction; a row changed since it was read is left for the next run. Returns rows written. */
function apply(db, { rules, follows }) {
    return db.transaction(() => {
        let written = 0;
        for (const r of rules) {
            // (Codex R2 medium) one rule per team and sport: an id another rule already has is left off (the row stays by name)
            const sport = db.prepare('SELECT sport FROM recording_rules WHERE id = ?').get(r.id)?.sport ?? null;
            // (independent review, high) per league where ESPN numbers each league apart
            const shared = require('./recordingRules').sharedIds(sport);
            if (db.prepare(`SELECT 1 FROM recording_rules WHERE kind = 'team' AND COALESCE(sport, '') = COALESCE(?, '') AND espn_id = ?${shared ? '' : ' AND espn_league IS ?'} LIMIT 1`)
                .get(sport, r.espnId, ...(shared ? [] : [r.league]))) continue;
            written += db.prepare(`UPDATE recording_rules SET espn_id = ?, espn_league = ?, espn_source = 'migrated' WHERE id = ? AND kind = 'team' AND espn_id IS NULL AND match = ?`)
                .run(r.espnId, r.league, r.id, r.match).changes;
        }
        for (const f of follows) {
            written += db.prepare('UPDATE sport_follows SET value = ? WHERE user_id = ? AND value = ?').run(f.next, f.userId, f.value).changes;
        }
        return written;
    })();
}

/**
 * Run once (start-up). `fetchRoster(league)` is asked only for a league with no kept roster (default rosterFor, which
 * reads ESPN only while fixtures are on). Never throws.
 */
async function migrate({ db = getDb(), fetchRoster = null, log = console.log } = {}) {
    try {
        const fixtures = require('./sportsFixtures');
        const fetch = fetchRoster || ((league) => fixtures.rosterFor(league, { db }));
        // the leagues any unmigrated row needs, read first so the plan itself is synchronous
        const first = plan(db, () => []);
        if (!first.counts.unmatched && !inferredIds(db)) return { matched: 0, unmatched: 0, repaired: 0, written: 0 };
        const leagues = new Set(require('./sportCatalog').SPORTS.flatMap(s => s.leagues));
        const rosters = new Map();
        for (const league of leagues) {
            let roster = fixtures.teamsOf(league, db);
            if (!roster.length && fixtures.ESPN_LEAGUE_PATHS[league]) {
                if (!neededLeague(db, league)) continue;
                try { roster = await fetch(league) || []; } catch { roster = []; }
            }
            rosters.set(league, roster);
        }
        const p = plan(db, (league) => rosters.get(league) || []);
        const written = apply(db, p);
        if (p.counts.matched || p.counts.unmatched || p.counts.repaired) log(`[Sports] Team ids: ${p.counts.matched} matched, ${p.counts.unmatched} kept by name${p.counts.repaired ? `, ${p.counts.repaired} misnamed removed` : ''}`);
        return { ...p.counts, written };
    } catch (err) {
        console.warn('[Sports] Team ids not added:', err.message);
        return { matched: 0, unmatched: 0, repaired: 0, written: 0, error: true };
    }
}

/** Whether some unmigrated follow or team rule could read `league` (so its roster is worth fetching). */
function neededLeague(db, league) {
    const sport = require('./sportCatalog').sportOf(league);
    try {
        if (db.prepare(`SELECT 1 FROM recording_rules WHERE kind = 'team' AND espn_id IS NULL AND sport = ? LIMIT 1`).get(sport)) return true;
    } catch { /* no rules table */ }
    try {
        for (const row of db.prepare('SELECT value FROM sport_follows').all()) {
            const v = parse(row.value);
            if ((v?.sports || []).some(s => Array.isArray(s?.leagues) && s.leagues.includes(league) && Array.isArray(s.teams) && s.teams.length)) return true;
        }
    } catch { /* no follows table */ }
    return false;
}

module.exports = { migrate, plan, apply, idsFor, teamsNamed };
