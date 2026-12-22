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
import * as sqlite from '../db/sqlite.mts';
import * as textFold from './textFold.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as sportCatalog from './sportCatalog.mts';
import * as recordingRules from './recordingRules.mts';
import * as sportPagePrefs from './sportPagePrefs.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import type { Db } from '../db/types.mts';
import type { TeamId } from './sportPagePrefs.mts';
import type { TeamFields } from './sportsFixturesEspn.mts';
const { getDb } = sqlite;

/** A team of a kept ESPN roster: the feed's JSON, checked where it is read. */
export type RosterTeam = Partial<TeamFields>;
type RosterOf = (league: string) => RosterTeam[] | null | undefined;
export interface LeagueTeamId { espnId: string; league: string }
export interface PlannedRule { id: number; match: string; espnId: string; league: string }
export interface PlannedFollow { userId: number; value: string; next: string }
export interface Counts { matched: number; unmatched: number; repaired: number }
/** What this module reads of a `recording_rules` row. */
interface TeamRule { id: number; match: string; sport: string | null; created_by: number | null }
// eslint-disable-next-line
type Raw = any; // stored JSON, or a collector's card, checked where it is read

const personKey = (s: unknown) => textFold.personKey(s);

/** The roster teams `name` stands for in one league's roster: by ESPN's display name or short display name. Codex R2 on
 * 1.19.0: through sportsFixtures.soundTeams, so ESPN's misnamed entry (the GCFC "Sydney Swans", #281/#430) gives no id. */
function teamsNamed(roster: RosterTeam[] | null | undefined, name: unknown): RosterTeam[] {
    const key = personKey(name);
    if (!key) return [];
    return sportsFixtures.soundTeams(roster || []).filter(t => t && t.id !== undefined && t.id !== null && /^\d{1,20}$/.test(String(t.id))
        && [t.displayName, t.shortDisplayName].some(n => typeof n === 'string' && personKey(n) === key));
}

/** [{ espnId, league }] for `name` across `leagues` (each id once, in league order). */
function idsFor(name: string, leagues: string[], rosterOf: RosterOf): LeagueTeamId[] {
    const out: LeagueTeamId[] = [];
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
function ruleLeagues(rule: TeamRule, followsOf: (userId: number) => { sports?: Array<{ sport: string; leagues: string[] }> } | null | undefined): string[] {
    const offered = sportCatalog.sport(rule.sport)?.leagues || [];
    if (rule.created_by === null || rule.created_by === undefined) return offered;
    try { return (followsOf(rule.created_by)?.sports?.find(s => s.sport === rule.sport)?.leagues || []).filter(l => offered.includes(l)); }
    catch { return []; }
}

/** Every league of `leagues` has a roster (a missing or failed read could hide a second team of the name). */
const covered = (leagues: string[], rosterOf: RosterOf) => leagues.length > 0 && leagues.every(l => (rosterOf(l) || []).length > 0);

/**
 * Whether booking by `espnId` takes exactly the collector's games that booking by name takes now, in `leagues`
 * (recordingRules.teamMatcher on today's catalogue): an id that would add or drop a game is not added.
 */
function sameGames(match: string, espnId: string, leagues: string[], games: Raw[], sport: string | null = null, league: string | null = null): boolean {
    const { teamMatcher } = recordingRules;
    const byName = teamMatcher({ match }), byId = teamMatcher({ match, espn_id: espnId, espn_source: 'chosen', sport, espn_league: league });
    const pick = (m: Raw) => games.filter(g => leagues.includes(g.league) && ((g.competitors || []) as Raw[]).some(c => m(c, g))).map(g => g.id).sort().join('\n');
    return pick(byName) === pick(byId);
}

/** The misnamed-entry test (sportsFixtures.misnamed) of `league`'s roster; never throws. */
function misnamedIn(league: unknown, rosterOf: RosterOf): (id: unknown, name: unknown) => boolean {
    try { return sportsFixtures.misnamed(typeof league === 'string' ? rosterOf(league) || [] : []); } catch { return () => false; }
}

/** Whether some follow holds ids no client chose (inferred at an earlier start), which a repair may need to read. */
function inferredIds(db: Db): boolean {
    try {
        return db.prepare<[], { value: string }>('SELECT value FROM sport_follows').all().some(row => ((parse(row.value)?.sports || []) as Raw[])
            .some(s => s && s.idsChosen !== true && Array.isArray(s.teamIds) && s.teamIds.length));
    } catch { return false; }
}

function parse(value: string): Raw {
    try { const v = JSON.parse(value); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch { return null; }
}

/**
 * Work out the ids (reads only). `rosterOf(league)` -> roster array. Returns { rules: [{ id, match, espnId, league }],
 * follows: [{ userId, value, next }], counts }.
 */
function plan(db: Db, rosterOf: RosterOf, games: Raw[] | null = null) {
    const prefs = sportPagePrefs;
    if (!games) { try { games = sportsDashboard.store().catalog(); } catch { games = []; } }
    const counts: Counts = { matched: 0, unmatched: 0, repaired: 0 };
    const rules: PlannedRule[] = [];
    let ruleRows: TeamRule[] = [];
    try { ruleRows = db.prepare<[], TeamRule>(`SELECT * FROM recording_rules WHERE kind = 'team' AND espn_id IS NULL`).all(); } catch { ruleRows = []; }
    for (const r of ruleRows) {
        const leagues = ruleLeagues(r, (id) => prefs.follows(id, db));
        const ids = idsFor(r.match, leagues, rosterOf);
        const distinct = [...new Set(ids.map(x => x.espnId))];
        if (distinct.length === 1 && covered(leagues, rosterOf) && sameGames(r.match, distinct[0]!, leagues, games, r.sport, ids[0]!.league)) {
            rules.push({ id: r.id, match: r.match, espnId: distinct[0]!, league: ids[0]!.league }); counts.matched++;
        } else counts.unmatched++;
    }
    const follows: PlannedFollow[] = [];
    let rows: Array<{ user_id: number; value: string }> = [];
    try { rows = db.prepare<[], { user_id: number; value: string }>('SELECT user_id, value FROM sport_follows').all(); } catch { rows = []; }
    for (const row of rows) {
        const stored = parse(row.value);
        if (!stored || !Array.isArray(stored.sports)) continue;
        const next = JSON.parse(row.value);
        let view: Array<{ sport: string; leagues: string[] }> = [];
        try { view = prefs.follows(row.user_id, db).sports; } catch { view = []; }
        let changed = false;
        next.sports.forEach((s: Raw, i: number) => {
            if (!s || typeof s !== 'object' || !Array.isArray(s.teams) || !s.teams.length || s.idsChosen === true) return;
            // its followed leagues as the server reads them (sanitised: canonical names, an old name's new leagues)
            const sport = sportCatalog.sport(s.sport)?.sport;
            const leagues = view.find(x => x.sport === sport)?.leagues || [];
            let have: TeamId[] = Array.isArray(s.teamIds) ? (s.teamIds as Raw[]).filter(t => t && typeof t === 'object') : [];
            // Codex R2 on 1.19.0: an id an earlier start inferred from ESPN's misnamed entry (its id under that name) is
            // taken off again; ids a client chose (idsChosen, returned above) are never touched
            const bogus = have.filter(t => misnamedIn(t.league, rosterOf)(t.espnId, t.name));
            if (bogus.length) { have = have.filter(t => !bogus.includes(t)); counts.repaired += bogus.length; next.sports[i] = { ...s, teamIds: have }; changed = true; }
            const add: TeamId[] = [];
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
function apply(db: Db, { rules, follows }: { rules: PlannedRule[]; follows: PlannedFollow[] }): number {
    return db.transaction(() => {
        let written = 0;
        for (const r of rules) {
            // (Codex R2 medium) one rule per team and sport: an id another rule already has is left off (the row stays by name)
            const sport = db.prepare<[number], { sport: string | null }>('SELECT sport FROM recording_rules WHERE id = ?').get(r.id)?.sport ?? null;
            // (independent review, high) per league where ESPN numbers each league apart
            const shared = recordingRules.sharedIds(sport);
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
async function migrate({ db = getDb(), fetchRoster = null, log = console.log }: {
    db?: Db; fetchRoster?: ((league: string) => Promise<RosterTeam[] | null | undefined>) | null; log?: (message: string) => void;
} = {}) {
    try {
        const fixtures = sportsFixtures;
        const fetch = fetchRoster || ((league: string) => fixtures.rosterFor(league, { db }));
        // the leagues any unmigrated row needs, read first so the plan itself is synchronous
        const first = plan(db, () => []);
        if (!first.counts.unmatched && !inferredIds(db)) return { matched: 0, unmatched: 0, repaired: 0, written: 0 };
        const leagues = new Set(sportCatalog.SPORTS.flatMap(s => s.leagues));
        const rosters = new Map<string, RosterTeam[]>();
        for (const league of leagues) {
            let roster: RosterTeam[] = fixtures.teamsOf(league, db);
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
    } catch (err: any) {
        console.warn('[Sports] Team ids not added:', err.message);
        return { matched: 0, unmatched: 0, repaired: 0, written: 0, error: true };
    }
}

/** Whether some unmigrated follow or team rule could read `league` (so its roster is worth fetching). */
function neededLeague(db: Db, league: string): boolean {
    const sport = sportCatalog.sportOf(league);
    try {
        if (db.prepare(`SELECT 1 FROM recording_rules WHERE kind = 'team' AND espn_id IS NULL AND sport = ? LIMIT 1`).get(sport)) return true;
    } catch { /* no rules table */ }
    try {
        for (const row of db.prepare<[], { value: string }>('SELECT value FROM sport_follows').all()) {
            const v = parse(row.value);
            if (((v?.sports || []) as Raw[]).some(s => Array.isArray(s?.leagues) && s.leagues.includes(league) && Array.isArray(s.teams) && s.teams.length)) return true;
        }
    } catch { /* no follows table */ }
    return false;
}

export {
    migrate, plan, apply, idsFor, teamsNamed
};
