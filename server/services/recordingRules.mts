/**
 * Recording rules (R5, Wave 4): "record my team", "record this series". One-off recordings are
 * unchanged; a rule only ever makes ordinary schedules (scheduled_recordings, with rule_id).
 *
 *   sport   a follow-list keyword (a team, "NFL: Arizona Cardinals"; a league, "AFL"; any word):
 *           every Sport EVENT that keyword follows (sportsEvents' own matching, never a replay)
 *           in the next 72 h, recorded on the event's best channel (channels[0]).
 *   series  a programme title on one channel: every airing of it there in the guide (7 days),
 *           or only the ones not flagged "previously shown" (new_only).
 *   team    #198 (D-41 point 11, "Record every game"): a followed team's games from the fixture (the score
 *           collector's cards, never guide titles) in the leagues of `sport` its maker follows (none while they
 *           follow none, since 1.16.0; every league for a rule with no maker), each recorded on the channel the guide airs it on (the dashboard's
 *           game-to-airing join: never a replay) in the next 72 h. Kept until deleted (D-42).
 *
 * De-duplicated three ways, because guides nudge times between syncs: by identity (the Sport
 * event; the series episode - its episode number or subtitle - else the airing's channel and
 * quarter hour), by an existing schedule of the same title on the same channel within 15 minutes
 * (which also stops two rules recording one event twice), and by hits: each identity a rule has
 * acted on is remembered, so a schedule the viewer cancels is not made again - unless this
 * evaluation finds the cancel unsure (pairInstances: the F4 policy records what it might be).
 *
 * Runs after every guide sync and every 15 minutes (recordingEngine's tick). Native: the idea is
 * Dispatcharr's series rules (AGPL, read, not copied).
 */
import { getDb } from '../db/sqlite.mts';
import { bareChannelId } from './channelIds.mts';
import { disabledProviders } from './channelNumbers.mts';
import { scheduled as scheduledDb, initSchema, JOINED } from '../db/recordingsDb.mts';
import { recordingWindow } from './recordingWindow.mts';
import { gameRuleSpent } from './gameRuleLife.mts'; // #234: a game rule is spent 36 h after its game's start
import * as engine from './recordingEngine.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as fixtureListings from './fixtureListings.mts';
import * as officialGames from './officialGames.mts';
import * as sportsClassify from './sportsClassify.mts';
import { ON_AIR_LEAD } from './sportOnAir.mts';
import * as sportDemand from './sportDemand.mts';
import * as textFold from './textFold.mts';
import * as recordingRows from './recordingRows.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { Flag } from '../db/types.mts';
import type { ScoreStore } from './recordingGuideEnd.mts';
import { settleHomes, move, countryOf } from './recordingHome.mts';
import type { HomeAsk } from './recordingHome.mts';
import { isNoTitle } from './programmeFields.mts';
import { tvgIdFor } from './recordingGuideStart.mts';
import { sportCandidates, recordingLeagues, gameCandidates, sharedIds, teamMatcher, teamLeagues, teamCandidates, seriesCandidates, joinRefused, isOfAnother, isLate } from './ruleCandidates.mts';
import type { Pass } from './ruleCandidates.mts';
import { priorHits, pairGames, pairSport, providerOff, notListed, pairEvents, resolveEpisodes, pairAirings, noteFixture } from './rulePairing.mts';
import { usualHours } from './sportCatalog.mts';
import { dashboard, sportPagePrefs, sportCatalog, KINDS, GAME_ID_RE, ESPN_ID_RE, GAME_AHEAD_MS, NEAR_MS, EVALUATE_EVERY_MS, MAX_MATCH, MAX_RULES, db, CLOSED, calledOff, notOfGame, gameIdOfAiring, gameClosed } from './ruleShared.mts';
import type { Rule, NewRule, RuleView, RuleBody, ScheduleGame, AskOptions, AiringCandidate, Pairing, Episodes, Made } from './ruleShared.mts';

function makerName(id: number | null | undefined): string | null {
    if (id === null || id === undefined) return null;
    try { return db().prepare<[number], { username: string }>('SELECT username FROM app_users WHERE id = ?').get(id)?.username || null; } catch (e) { return null; }
}

/**
 * #380 (Apple 1.4.2): a 'game' rule's game's start and end (ms, null when the catalogue does not know them), and whether
 * the rule is still waiting for its game's listing: on, nothing scheduled, never acted (a hit: a schedule made, which
 * the viewer may since have cancelled and which is then not made again), and its game known, still to start and not
 * cancelled or postponed. 1043 (Codex round 1, mediums): `waiting` is the server's word, so a cancelled game or a
 * cancelled schedule is never shown as waiting; the game is read by its id, never the whole catalogue.
 */
function gameState(r: Rule, pending: number, now = Date.now()): { gameStart: number | null; gameEnd: number | null; waiting: boolean } {
    let g: officialGames.OfficialGame | null = null;
    try { g = officialGames.game(r.game_id); } catch (e) { g = null; }
    // 1.4.3 item 19: a rule made from the team schedule has the schedule's start until the catalogue holds its game
    const gameStart = Number.isFinite(g?.start) ? g!.start! : !g && Number.isFinite(r.game_start) ? r.game_start : null;
    const gameEnd = Number.isFinite(g?.end) && g!.end! > g!.start! ? g!.end! : null;
    const acted = Boolean(db().prepare('SELECT 1 FROM recording_rule_hits WHERE rule_id = ? LIMIT 1').get(r.id));
    const waiting = r.enabled === 1 && pending === 0 && !acted && gameStart !== null && gameStart! > now && !CLOSED.includes(g?.state!);
    return { gameStart: gameStart as number | null, gameEnd: gameEnd as number | null, waiting };
}

/** Codex round 2 on 1.4.3 (medium): a postponed or cancelled game's pending schedules made by its rule are cancelled. */
function cancelOffGame(rule: Rule): void {
    const pending = db().prepare<[number], { id: number }>(`SELECT id FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting')
        AND COALESCE(cancelling, 0) = 0`).all(rule.id);
    for (const s of pending) engine.cancelOffBooking(s.id, rule.id);
}

/**
 * #377: what the fixtures last said of the rules' games, acted on as soon as they say one is off (officialGames.onChange)
 * and by the recorder's tick before it starts what is due (evaluate() runs only every 15 minutes):
 *   - a one-game rule notes its game's postponement (notePostponed), and a rule lets go of a recording that is not of its
 *     game after all (releaseHits: a pass, or a change in the fixtures, not every tick; `tick`);
 *   - every booking a rule made (never a series rule) that has not started and whose game is postponed or
 *     cancelled is cancelled. Never a viewer's own booking, one a rule only found, or a recording under way;
 *   - #502: and in its last hour, one of a match that is over by then (isRepeat).
 * -> how many it cancelled
 */
function checkOffGames(now = Date.now(), { tick = false }: { tick?: boolean } = {}): number {
    restorePostponed();
    for (const rule of db().prepare<[], Rule>("SELECT * FROM recording_rules WHERE enabled = 1 AND kind = 'game'").all()) notePostponed(rule, now);
    if (!tick) releaseHits(now);
    return pendingMade().filter(s => (calledOff(s.game) && engine.cancelOffBooking(s.id, s.rule_id))
        || (startsSoon(s, now) && isRepeat(s) && engine.cancelOffBooking(s.id, s.rule_id, 'game is over'))).length;
}

/** A booking a rule made, with its official game and its programme's own guide slot. */
interface MadeBooking { source_id: number; channel_item_id: string; channel_stable_id: string | null; id: number; rule_id: number; game: string; program_start: number; program_end: number; slot_end: number; pre_buffer_min: number; post_buffer_min: number }
const SLOT_END = 'COALESCE(s.program_end_original, s.program_end)'; // not an end moved since (recordingGuideEnd)
const MADE = `SELECT s.id, s.source_id, s.channel_item_id, s.channel_stable_id, s.rule_id, COALESCE(s.sport_game_id, f.game_id) AS game, s.program_start, s.program_end, ${SLOT_END} AS slot_end, s.pre_buffer_min, s.post_buffer_min FROM scheduled_recordings s
    JOIN schedule_rule_made m ON m.schedule_id = s.id AND m.rule_id = s.rule_id LEFT JOIN schedule_fixture f ON f.schedule_id = s.id
    WHERE COALESCE(s.sport_game_id, f.game_id) IS NOT NULL`;
const pendingMade = (): MadeBooking[] => db().prepare<[], MadeBooking>(`${MADE} AND s.status IN ('scheduled', 'waiting') AND COALESCE(s.cancelling, 0) = 0`).all();

const LAST_LOOK_MS = 60 * 60 * 1000, FROM_START_MS = 15 * 60 * 1000;
const startsSoon = (s: MadeBooking, now: number): boolean => s.program_start - s.pre_buffer_min * 60e3 - now <= LAST_LOOK_MS;
/**
 * #502: is there a recording of all of the match, but for this booking's? One that is made, from about the start for as long as such a
 * match takes: not a join, one cut short (by the provider, a viewer's stream or lack of room), nor one still under way, whose end nobody
 * knows. One whose files a viewer has deleted was whole unless its booking says it stopped early.
 */
function hasWhole(game: officialGames.OfficialGame, but: number): boolean {
    const made = db().prepare<[string, number], { began: number | null; sec: number | null; files: number; error: string | null }>(`SELECT s.error, COUNT(r.id) AS files, MIN(r.started_at) AS began,
        SUM(CASE WHEN r.status = 'completed' THEN r.duration_sec END) AS sec FROM scheduled_recordings s LEFT JOIN recordings r ON r.scheduled_id = s.id
        WHERE s.sport_game_id = ? AND s.id <> ? AND s.status = 'completed' AND NOT ${JOINED} GROUP BY s.id`).all(game.id, but);
    const takes = usualHours(game.league, game.format) * 3600e3 * 0.9;
    return made.some(m => (m.files ? (m.began ?? Infinity) <= game.start + FROM_START_MS && Math.min(m.began!, game.start) + (m.sec ?? 0) * 1000 >= game.start + takes
        : !m.error?.startsWith('Stopped early')));
}
/**
 * #502: whether a booking is of a match already played: ESPN has said twice that it is over (seenOver), and the listing starts so long
 * after it that a rule would take it for a repeat (ruleCandidates.joinOf). Only by what ESPN has said: a game it leaves out, or an
 * ESPN that cannot be read, takes nothing back. Never one a viewer chose or changed, nor the only showing: with no recording of the
 * whole match (hasWhole), a delayed broadcast is all there is.
 */
function isRepeat(s: MadeBooking): boolean {
    const game = sportsFixtures.enabled() ? officialGames.game(s.game) : null;
    return Boolean(game && game.state === 'finished' && fixtureListings.oneMatch(game) && isLate(game, s.program_start) && sportsFixtures.seenOver(game.id) && !scheduledDb.isKept(s.id)
        && hasWhole(game, s.id));
}

/** The guide as it is now, or null while a source is being synced or its guide could not be read: what it lists may be old. */
function settledGuide(): string | null {
    const off = disabledProviders(db());
    const sources = db().prepare<[], { source_id: number }>("SELECT source_id FROM sync_status WHERE status = 'syncing' OR (type = 'epg' AND status <> 'success')").all();
    if (sources.some(s => !off.includes(s.source_id))) return null;
    return db().prepare<[], { source_id: number; active_gen: number }>('SELECT source_id, active_gen FROM epg_state ORDER BY source_id').all().map(r => `${r.source_id}:${r.active_gen}`).join(',');
}

/** Is an enabled provider syncing, or is no guide on screen at all (a provider just deleted or switched)? */
function guideBeingReplaced(): boolean {
    try {
        const off = disabledProviders(db());
        return db().prepare<[], { source_id: number }>("SELECT source_id FROM sync_status WHERE status = 'syncing'").all().some(s => !off.includes(s.source_id))
            || !db().prepare('SELECT 1 FROM epg_live LIMIT 1').get();
    } catch { return false; } // no guide tables (a partial test db)
}

/**
 * A booking the viewer keeps, its game booked anew (`to`): the viewer's from now on, a recording of its own slot. It gives up its game,
 * or it would record on until that ends, and its place in a clash to the new one: with one slot for both, the game's is recorded.
 */
function letGo(id: number, ruleId: number, to: number): void {
    db().transaction(() => {
        const left = db().prepare('UPDATE scheduled_recordings SET rule_id = NULL, sport_game_id = NULL, chosen_at = NULL WHERE id = ? AND rule_id = ?').run(id, ruleId).changes;
        if (left) scheduledDb.choose(to);
    })();
}

/**
 * #458: a game that was given another time leaves its booking at one it is not played at. A pass that has its new listing
 * books that in its place at once (pairGames). With none, the booking stays until the last hour before it would begin,
 * so ESPN has the time to correct itself, and is then cancelled as one whose game is off (the pass that sees the new
 * listing books it), by what the fixtures say at that moment and the guide this pass read (`guide`), when that is still
 * the settled one. Never one the pass `found` where it is, one a viewer chose or changed, nor one of a rule whose guide
 * could not be read (`failed`); nor one whose game is only late, and begins before the recording has stopped waiting for
 * it (its end, Finish late and sportOverrun's lead): it records on until the game ends.
 * #594: so is one on a listing this pass knows to be another game's (the women's game of the same clubs).
 */
function cancelMoved(now: number, guide: string | null, found: Set<number>, failed: Set<number>, pass: Pass = {}): void {
    if (!sportsFixtures.enabled() || guide === null || guide !== settledGuide()) return; // off: what is stored says nothing about today
    for (const s of pendingMade()) {
        if (found.has(s.id) || failed.has(s.rule_id) || !startsSoon(s, now)) continue;
        if (isOfAnother(pass, s.game, s)) {
            if (!scheduledDb.isKept(s.id)) engine.cancelOffBooking(s.id, s.rule_id, 'listing is of another game');
            continue;
        }
        const start = officialGames.game(s.game)?.start ?? 0;
        if (start >= s.program_start && start <= s.program_end + s.post_buffer_min * 60e3 + ON_AIR_LEAD) continue;
        if (notOfGame(s.game, s.program_start, s.slot_end) && !scheduledDb.isKept(s.id)) engine.cancelOffBooking(s.id, s.rule_id, 'game is played at another time');
    }
}

/** #377: a schedule a rule made, whose game is off (#502: or over) now: never started (recordingEngine.startStillWanted). */
function offBooking(s: Pick<ScheduledRow, 'id' | 'rule_id'>): boolean {
    const made = s.rule_id ? db().prepare<[number], MadeBooking>(`${MADE} AND s.id = ?`).get(s.id) : null;
    return Boolean(made && (calledOff(made.game) || isRepeat(made)));
}

/**
 * #377: a 'game' rule's postponed_at follows what the collector last said of its game: set when first seen postponed,
 * cleared once the game is on again (or cancelled). A game the collector no longer holds, or whose state it cannot tell,
 * leaves it: the old date's row is pruned about a week on, the new date's may come months later.
 */
function notePostponed(rule: Rule, now: number): void {
    const state = officialGames.stateOf(rule.game_id);
    const at = state === 'postponed' ? rule.postponed_at ?? now : state === null || state === 'unknown' ? rule.postponed_at ?? null : null;
    // already noted: only what is still missing is added (the league, or the copy a rollback needs; Codex's fix check)
    const kept = at === null || Boolean(db().prepare('SELECT 1 FROM postponed_rules WHERE game_id = ?').get(rule.game_id));
    if (at === (rule.postponed_at ?? null) && (at === null || rule.game_league) && kept) return;
    // (Codex round 2, high) its league too: a rule made from the catalogue has none of its own, and once that row is pruned
    // nothing else may ask for the league the new date will appear in (sportsFixtures.ruleLeagues)
    let league = rule.game_league ?? null;
    if (at !== null && !league) { try { league = officialGames.game(rule.game_id)?.league ?? null; } catch (e) { league = null; } }
    // its row already pruned: the league its id's ESPN path belongs to, when that is one league only
    if (at !== null && !league) league = leagueOfId(rule.game_id);
    if (at === (rule.postponed_at ?? null) && league === (rule.game_league ?? null) && kept) return;
    db().transaction(() => {
        db().prepare('UPDATE recording_rules SET postponed_at = ?, game_league = ? WHERE id = ?').run(at, league, rule.id);
        if (at === null) forgetPostponed(rule.game_id);
        else db().prepare('INSERT OR REPLACE INTO postponed_rules (game_id, data) VALUES (?, ?)').run(rule.game_id, JSON.stringify({ ...rule, postponed_at: at, game_league: league }));
    })();
    rule.postponed_at = at;
    rule.game_league = league;
}

/** The league of a collector id ("espn:soccer/eng.1:123"), or null when its path is no league's, or several's. */
function leagueOfId(gameId: string | null): string | null {
    const path = /^espn:([^:]+):/.exec(gameId || '')?.[1];
    if (!path) return null;
    const paths = sportsFixtures.ESPN_LEAGUE_PATHS as Record<string, string | string[]>;
    const of = Object.keys(paths).filter(l => ([] as string[]).concat(paths[l]!).includes(path));
    return of.length === 1 ? of[0]! : null;
}

const forgetPostponed = (gameId: string | null): void => { if (gameId) db().prepare('DELETE FROM postponed_rules WHERE game_id = ?').run(gameId); };

/** A rule this build removes, with its copy, in one transaction: a copy left alone reads as an older build's doing. */
const dropRule = (rule: Rule): void => db().transaction(() => {
    forgetPostponed(rule.game_id);
    db().prepare('DELETE FROM rule_leagues WHERE rule_id = ?').run(rule.id);
    db().prepare('DELETE FROM recording_rules WHERE id = ?').run(rule.id);
})();

/**
 * #377 (Codex round 2, high): a postponed game's rule that an older build deleted while it ran (a rollback) is put back,
 * once, when this build runs again. This build drops the copy whenever it removes the rule itself, so what is missing
 * was dropped by the older one: as spent, or by a viewer there (then it comes back, to be removed again: a recording too
 * many rather than one lost).
 */
let restoredFor: ReturnType<typeof getDb> | null = null; // the database handle it was done for
function restorePostponed(): void {
    if (restoredFor === db()) return;
    restoredFor = db();
    for (const kept of db().prepare<[], { game_id: string; data: string }>('SELECT * FROM postponed_rules').all()) {
        try {
            if (db().prepare("SELECT 1 FROM recording_rules WHERE kind = 'game' AND game_id = ?").get(kept.game_id)) continue;
            const known = new Set(db().prepare<[], { name: string }>('PRAGMA table_info(recording_rules)').all().map(c => c.name));
            const { id, ...data } = JSON.parse(kept.data);
            const cols = Object.keys(data).filter(c => known.has(c));
            db().prepare(`INSERT INTO recording_rules (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => data[c]));
            console.log(`[Rules] "${data.match}": the rule of a postponed game, dropped by an older build, is back`);
        } catch (err) { console.warn('[Rules] a postponed game\'s rule was not put back:', (err as Error).message); }
    }
}

/**
 * #377: a game postponed once its recording had begun (or run, or failed): that schedule recorded nothing of the game, so
 * the rules' hits on it go, and the new date is booked afresh. So do the hits on a viewer's own pending booking (one they
 * moved to another channel, or made: it stays at the old time, theirs) and on a row since deleted. So does the hit on any
 * of these that is not of the game by its start now (notOf; a deleted row was a missed or failed one, so its slot had
 * begun: it is not of a game still well ahead). A cancelled schedule's hit stays (a viewer said no to the
 * game), as does a rule's own pending one (evaluate moves or cancels it).
 */
const DELETED_MS = 3 * 3600 * 1000; // a recording begins at most this long before its game (a pre-game show, its start early)
const RELEASE_BACK_MS = 14 * 24 * 3600 * 1000; // past the collector's own keeping of an old date
function releaseHits(now: number): void {
    initSchema();
    const hits = officialGames.getDb().prepare<[number], { rule_id: number; identity: string; schedule_id: number; program_start: number | null; slot_end: number | null }>(`SELECT h.rule_id, h.identity, h.schedule_id, s.program_start, ${SLOT_END} AS slot_end
        FROM recording_rule_hits h JOIN sport_games g ON g.id = substr(h.identity, 6) LEFT JOIN scheduled_recordings s ON s.id = h.schedule_id
        WHERE h.identity LIKE 'game:%' AND h.schedule_id IS NOT NULL AND h.rule_id IN (SELECT id FROM recording_rules WHERE enabled = 1)
        AND (s.id IS NULL OR (s.status <> 'cancelled' AND (s.status NOT IN ('scheduled', 'waiting') OR s.rule_id IS NULL) AND s.program_end > ?))`).all(now - RELEASE_BACK_MS);
    for (const h of hits) {
        const id = h.identity.slice(5), postponed = officialGames.stateOf(id) === 'postponed';
        if (!postponed && (gameClosed(id) || !notOfGame(id, h.program_start ?? 0, h.slot_end ?? now + DELETED_MS))) continue;
        db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ? AND identity = ? AND schedule_id = ?').run(h.rule_id, h.identity, h.schedule_id);
        console.log(`[Rules] Rule #${h.rule_id}: schedule #${h.schedule_id} is not of its game (${postponed ? 'postponed since' : 'played at another time'}); the game's own listing will be booked`);
    }
}

/** The competition of the game a rule's booking is of, or null when it is not known. */
function leagueOfBooking(s: ScheduledRow, ruleId: number): string | null {
    const hit = db().prepare<[number, number], { identity: string }>('SELECT identity FROM recording_rule_hits WHERE rule_id = ? AND schedule_id = ?').get(ruleId, s.id)?.identity;
    const gameId = scheduledDb.gameOf(s) || (typeof hit === 'string' && hit.startsWith('game:') ? hit.slice(5) : null);
    if (!gameId) return null;
    // the scores hold a few days either side of now, the fixtures the season (as a one-game rule's: notePostponed)
    for (const read of [() => dashboard.store().game(gameId)?.league, () => officialGames.game(gameId)?.league]) {
        try { const league = read(); if (league) return league; } catch (e) { /* unreadable: the next */ }
    }
    return leagueOfId(gameId);
}

/**
 * A booking its rule gives up (`from`) becomes that of another rule that wants it too, as if that one had made it. Codex on 1113 (high): one that is
 * on, whose hit names the booking (a team rule while the game's competition is one it books from). Codex check on 1121 (medium): owner,
 * made-by and hit in one transaction (the rule_id change drops the made-by entry by trigger, written again for the
 * new owner). -> whether there was one
 */
function handOver(s: ScheduledRow, from: number, league: string | null): boolean {
    const wants = (other: Rule): boolean => {
        if (other.kind !== 'team') return true;
        const l = teamLeagues(other);
        return league ? l.includes(league) : l.length > 0;
    };
    const keeper = db().prepare<[number, number], Rule>(`SELECT r.* FROM recording_rule_hits h JOIN recording_rules r ON r.id = h.rule_id
        WHERE h.schedule_id = ? AND h.rule_id <> ? AND r.enabled = 1 ORDER BY r.id`).all(s.id, from).find(wants);
    if (!keeper) return false;
    db().transaction(() => {
        const made = db().prepare<[number], { changed: Flag }>('SELECT changed FROM schedule_rule_made WHERE schedule_id = ?').get(s.id);
        if (!db().prepare('UPDATE scheduled_recordings SET rule_id = ?, created_by = ? WHERE id = ? AND rule_id = ?')
            .run(keeper.id, keeper.created_by ?? null, s.id, from).changes) return;
        if (made) db().prepare('INSERT OR REPLACE INTO schedule_rule_made (schedule_id, rule_id, changed) VALUES (?, ?, ?)').run(s.id, keeper.id, made.changed);
        db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ? AND schedule_id = ?').run(from, s.id);
    })();
    return true;
}

/**
 * #409: an account stopped following a sport or one of its competitions (sportPagePrefs). The bookings its own team
 * rules made there and that have not started are cancelled (the cancel-only path: never a recording under way, never
 * a file), left no longer the rule's and their hits cleared, so following it again books them afresh on the rules'
 * next pass. Only team rules the account made (created_by), never a viewer's booking, a series or a game rule. A
 * booking whose competition is not known is cancelled only when its rule now books from no competition at all.
 * Codex on 1113: only a booking the rule made (never one it found), and not one another enabled rule still wants (that
 * rule takes it over); a booking still waiting for a provider counts as pending until its recording window has passed.
 * Codex R2 on 1116 and its fix check: only a row the rule pass inserted (schedule_rule_made naming its rule_id, written with the insert): a rule_id
 * alone may be a find's (before 1116, or an older build's after a rollback).
 */
async function followsStopped(userId: number | null | undefined, now = Date.now()): Promise<number> {
    if (userId === null || userId === undefined) return 0;
    let follows;
    try { follows = sportPagePrefs.follows(userId); } catch (e) { return 0; } // unreadable: change nothing
    const rules = db().prepare<[number], Rule>(`SELECT * FROM recording_rules WHERE kind = 'team' AND created_by = ?`).all(userId);
    if (!rules.length) return 0;
    const madeStmt = db().prepare('SELECT 1 FROM schedule_rule_made WHERE schedule_id = ? AND rule_id = ?');
    const madeBy = (scheduleId: number, ruleId: number): boolean => Boolean(madeStmt.get(scheduleId, ruleId));
    let cancelled = 0, kept = 0;
    for (const rule of rules) {
        const offered = sportCatalog.sport(rule.sport)?.leagues || [];
        const leagues = (follows.sports.find(s => s.sport === rule.sport)?.leagues || []).filter(l => offered.includes(l));
        // Codex on 1113 (high): only a booking this rule made (rule_id: the rule pass never takes one it found, an exact
        // slot's included) under its present maker (created_by); (medium) not started: pending for the recorder (waiting
        // for a provider too) until its recording window has passed, not by its nominal start
        const pending = db().prepare<[number, number | null], ScheduledRow>(`SELECT * FROM scheduled_recordings WHERE rule_id = ? AND created_by IS ? AND EXISTS (SELECT 1 FROM schedule_rule_made m WHERE m.schedule_id = scheduled_recordings.id AND m.rule_id = scheduled_recordings.rule_id)
            AND status IN ('scheduled', 'waiting') AND COALESCE(cancelling, 0) = 0`)
            .all(rule.id, rule.created_by).filter(s => recordingWindow(s).floor >= now);
        for (const s of pending) {
            const league = leagueOfBooking(s, rule.id);
            if (league ? leagues.includes(league) : leagues.length > 0) continue;
            // read again (an earlier cancel awaited): still pending, still this rule's. From here to cancelScheduled's
            // own mark nothing awaits, so a capture cannot start in between
            const live = scheduledDb.getById(s.id);
            if (!live || !['scheduled', 'waiting'].includes(live.status) || live.cancelling || live.rule_id !== rule.id || !madeBy(s.id, rule.id)) continue;
            if (handOver(s, rule.id, league)) {
                kept++;
                continue;
            }
            try { await engine.cancelScheduled(s.id, { cancelOnly: true }); } catch (err) {
                console.warn(`[Rules] Rule #${rule.id}: schedule #${s.id} not cancelled: ${(err as Error).message}`);
                continue;
            }
            if (!db().prepare(`UPDATE scheduled_recordings SET rule_id = NULL WHERE id = ? AND status = 'cancelled'`).run(s.id).changes) continue;
            // no viewer cancelled it: every rule's hit on it goes (one that is off now too), so one that wants the game again books it afresh
            db().prepare('DELETE FROM recording_rule_hits WHERE schedule_id = ?').run(s.id);
            cancelled++;
        }
    }
    if (cancelled || kept) console.log(`[Rules] Account ${userId} stopped following a sport or competition: ${cancelled} upcoming team-rule schedule(s) cancelled, ${kept} kept for another rule`);
    return cancelled;
}

/**
 * #450 (3.15.0, C-M additive): a team rule's next game, so Recordings' Next column can say when the team plays although the
 * rule itself has booked nothing: production's Arizona Cardinals rule said "No upcoming games" while their next game was
 * booked by a one-game rule made earlier (Record on that game), so the schedule was that rule's, not the team rule's.
 * `{ gameId, start, booked }`: the soonest catalogue game of the team, from the competitions the rule books from now
 * (none while its maker follows none: dormant), still to start and not called off; `booked` when an active schedule (any
 * rule's or a viewer's, never one being cancelled) records that game. null when there is none, or it cannot be read.
 * (Codex 3.15.0 round 1) By the start alone, never the game's finished state: a Next that moved on at the final would
 * tell a spoiler-free viewer the game is over before their score delay ends.
 */
function nextTeamGame(r: Rule, catalogue?: (() => officialGames.OfficialGame[]) | null, now = Date.now()): { gameId: string; start: number; booked: boolean } | null {
    try {
        const leagues = teamLeagues(r);
        if (!leagues.length) return null;
        const isTeam = teamMatcher(r);
        const games = (catalogue ? catalogue() : officialGames.games(now, GAME_AHEAD_MS, { open: true }))
            .filter(g => g && typeof g.id === 'string' && Number.isFinite(g.start) && leagues.includes(g.league)
                && g.start > now && (g.competitors || []).some(c => isTeam(c, g))
                && !officialGames.isOff(g.state))
            .sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
        const g = games[0];
        if (!g) return null;
        // (Codex 3.15.0 round 1) the DVR's own active booking: a schedule being cancelled books nothing
        const booked = Boolean(scheduledDb.findActiveByGame(g.id));
        return { gameId: g.id, start: g.start, booked };
    } catch (e) {
        return null;
    }
}

function shape(r: Rule, catalogue: (() => officialGames.OfficialGame[]) | null = null): RuleView {
    if (!r) return null as unknown as RuleView; // get() of an unknown id
    const pending = db().prepare<[number], { n: number }>(`SELECT COUNT(*) AS n FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting', 'recording')`).get(r.id)!.n;
    return {
        id: r.id, kind: r.kind, match: r.match,
        sourceId: r.source_id ?? null, channelId: r.channel_item_id ?? null, stableId: r.channel_stable_id ?? null,
        channelName: r.channel_name ?? null,
        preBufferMin: r.pre_buffer_min ?? null, postBufferMin: r.post_buffer_min ?? null,
        newOnly: r.new_only === 1, enabled: r.enabled === 1, createdAt: r.created_at, upcoming: pending,
        // #198 (additive): a team rule's sport, and who set the rule (shown in Recordings)
        sport: r.sport ?? null, createdBy: r.created_by ?? null, createdByName: makerName(r.created_by),
        // 1.16.0 (additive): a team rule's ESPN team id, when it books by it (one a client chose); null: by name, as
        // before (also one the migration inferred, kept on the server only: Codex Apple fix check, high)
        ...(r.kind === 'team' ? { espnId: r.espn_source === 'chosen' ? r.espn_id ?? null : null } : {}),
        // (1099 fix check, high; additive) and its league, which tells apart two teams of one id outside the sports that
        // share ids (NBA 5, WNBA 5)
        ...(r.kind === 'team' ? { espnLeague: r.espn_source === 'chosen' ? r.espn_league ?? null : null } : {}),
        // (independent review, medium; additive) a team rule that books nothing now: its maker follows none of its
        // sport's competitions. Another account's dormant rule is no rule to an app (Record on asks, and takes it over)
        ...(r.kind === 'team' ? { dormant: r.created_by !== null && r.created_by !== undefined && teamLeagues(r).length === 0 } : {}),
        // #450 (3.15.0, additive): the team's next game and whether anything books it (nextTeamGame)
        ...(r.kind === 'team' ? { nextGame: nextTeamGame(r, catalogue) } : {}),
        // 4.4.0 (additive): a keyword rule made before such rules were refused, for something PigTV has no fixtures for: it records nothing
        ...(r.kind === 'sport' ? { noFixtures: !sportsFixtures.enabled() || !(sportsFixtures.askedFor(r.id).length || supported(r.match, Date.now())) } : {}),
        // #234 (additive): a 'game' rule's game (the C-R card id); #380 (additive): its start and end, and whether it is
        // waiting for its listing, so the app's Coming up lists it at the game's time as "Waiting for a channel"
        ...(r.kind === 'game' ? { gameId: r.game_id ?? null, ...gameState(r, pending) } : {})
    };
}

function list(): RuleView[] {
    // #450: the games read once for every team rule of the list
    let held: officialGames.OfficialGame[] | undefined;
    const catalogue = (): officialGames.OfficialGame[] => (held ??= officialGames.games(Date.now(), GAME_AHEAD_MS, { open: true }));
    return db().prepare<[], Rule>('SELECT * FROM recording_rules ORDER BY created_at ASC, id ASC').all().map(r => shape(r, catalogue));
}

/** #380 (1043): the game rules by their game, as the Sport banners show them ({ id, waiting }). */
function gameRules(): Map<string, { id: number; waiting: boolean }> {
    return new Map(db().prepare<[], Rule>(`SELECT * FROM recording_rules WHERE kind = 'game'`).all()
        .map(r => shape(r)).map(r => [r.gameId!, { id: r.id, waiting: r.waiting! }]));
}

function get(id: number | string): RuleView | null {
    return shape(db().prepare<[number], Rule>('SELECT * FROM recording_rules WHERE id = ?').get(Number(id))!);
}

const minutes = (v: unknown, max: number): number | null | undefined => (v === undefined || v === null ? null
    : Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? v as number : undefined);

/** A 'game' rule's game id, if the body names a well-formed one (the route reads the team schedule only for these). */
const gameIdOf = (body: RuleBody | null | undefined): string | null => (body && body.kind === 'game' && typeof body.gameId === 'string' && GAME_ID_RE.test(body.gameId) ? body.gameId : null);

/**
 * Mark, 23 Dec 2026 ("Only supported sports"): whether a keyword rule names something PigTV has fixtures for: a competition
 * of the catalogue, a team of one ("NFL: Chiefs"), or a name a side has in the games and teams stored.
 */
function supported(match: string, now: number): boolean {
    const league = sportsClassify.canonicalLeague(match) || sportsClassify.teamFollow(match)?.league;
    if (league) return Boolean(sportCatalog.sportOf(league)) && sportsFixtures.hasFixtures(league);
    const key = textFold.personKey(match);
    const named = (...names: unknown[]): boolean => names.some(n => typeof n === 'string' && textFold.personKey(n) === key);
    return officialGames.games(now, GAME_AHEAD_MS).some(g => (g.competitors || []).some(c => named(c?.name, ...(c?.aliases || []))))
        || [...sportsFixtures.neededLeagues()].some(l => sportsFixtures.teamsOf(l).some(t => named(t.displayName, t.shortDisplayName, t.name)));
}

/**
 * A rule from a request body, or { error } (a 400). `scheduled` (1.4.3 item 19): the game as a followed team's ESPN
 * schedule lists it ({ id, league, start, status, title }, sportFrontBanners.scheduleGame), for a game the catalogue
 * does not hold yet.
 */
function validate(body: RuleBody = {}, { scheduled = null, now = Date.now() }: AskOptions = {}): { rule: NewRule; error?: never } | { error: string; rule?: never } {
    const kind = body.kind;
    if (!KINDS.includes(kind as string)) return { error: 'kind must be "sport", "series", "team" or "game"' };
    let match = typeof body.match === 'string' ? body.match.replace(/\s+/g, ' ').trim() : '';
    let game = null, fromSchedule: ScheduleGame | null = null;
    if (kind === 'game') {
        // #234 (Mark, 4 Nov): Record on a game the guide does not list yet: that one game, scheduled once it is listed,
        // as "Record every game" does. `match` is its readable name (what any client shows), from the card.
        if (!gameIdOf(body)) return { error: 'a game rule needs gameId, a sport card\'s id' };
        game = officialGames.game(body.gameId as string); // 1043: by its id
        if (!game) {
            // 1.4.3 item 19 (Mark, on 1.4.2: Record on a banner game weeks ahead said "Not yet"): a game the catalogue
            // does not reach yet may be one a followed team's schedule lists, still to come; the rule waits for the
            // catalogue and guide as any game rule does. Nothing else: an id in neither source is refused.
            const s = scheduled && scheduled.id === body.gameId ? scheduled : null;
            if (!s) return { error: 'that game is not known (yet): try again once it is on the Sport page' };
            if (s.status !== 'scheduled' || !Number.isFinite(s.start) || !(s.start > now)) return { error: 'that game is not still to come' };
            fromSchedule = s;
        }
        // 1043 (Codex fix check, medium): never a rule for a game the collector says is off
        if (gameClosed(body.gameId as string)) return { error: 'that game is cancelled or postponed' };
        // 0467 (0465 Codex round 1, medium): always the catalogue's title (or the schedule's sides); a game is one rule
        // (by game_id, below)
        match = String((game ? game.title : fromSchedule!.title) || body.gameId).replace(/\s+/g, ' ').trim().slice(0, MAX_MATCH);
    }
    if (!match || match.length > MAX_MATCH) return { error: `match must be 1 to ${MAX_MATCH} characters` };
    const pre = minutes(body.preBufferMin, 60);
    const post = minutes(body.postBufferMin, 180);
    if (pre === undefined || post === undefined) return { error: 'preBufferMin (0-60) and postBufferMin (0-180) must be whole minutes' };
    const rule: NewRule = { kind: kind as Rule['kind'], match, pre_buffer_min: pre, post_buffer_min: post, new_only: body.newOnly === true ? 1 : 0,
        source_id: null, channel_item_id: null, channel_stable_id: null, channel_name: null, sport: null, espn_id: null, espn_league: null, espn_source: null,
        game_id: game ? game.id : fromSchedule ? fromSchedule.id : null,
        game_start: fromSchedule ? fromSchedule.start : null, game_league: fromSchedule ? fromSchedule.league ?? null : null };
    if (game || fromSchedule) rule.sport = sportCatalog.sportOf((game || fromSchedule)!.league);
    if (kind === 'sport' && !supported(match, now)) return { error: `PigTV has no fixtures for "${match}", so it can't record its games. Choose a competition from Settings > Sport, or a team as "NFL: Chiefs".` };
    if (kind === 'team') {
        const sport = sportCatalog.sport(body.sport);
        if (!sport) return { error: 'a team rule needs sport, a catalogue sport' };
        rule.sport = sport.sport;
        // 1.16.0: the team by its ESPN id (the name stays the rule's display name); an id needs its league
        if (body.espnId !== undefined && body.espnId !== null) {
            if (typeof body.espnId !== 'string' || !ESPN_ID_RE.test(body.espnId)) return { error: 'espnId must be an ESPN team id (digits)' };
            const league = typeof body.league === 'string' ? sportsClassify.canonicalLeague(body.league) as string | null : null;
            if (!league || !sport.leagues.includes(league)) return { error: 'a team rule with espnId needs league, one of its sport\'s leagues' };
            rule.espn_id = body.espnId;
            rule.espn_league = league;
            rule.espn_source = 'chosen';
        }
    }
    if (kind === 'series') {
        const sourceId = Number(body.sourceId);
        const channelId = body.channelId === undefined || body.channelId === null ? '' : bareChannelId(body.channelId);
        if (!Number.isInteger(sourceId) || sourceId <= 0 || !channelId) return { error: 'a series rule needs sourceId and channelId' };
        // `stableId` (optional): the channel's identity as the client listed it: it alone decides, never the position, which
        // may be another channel's since a sync
        if (body.stableId !== undefined && body.stableId !== null && !(typeof body.stableId === 'string' && body.stableId.trim())) return { error: 'stableId must be a channel id' };
        const row = body.stableId
            ? db().prepare<unknown[], { item_id: string; stable_id: string | null; name: string }>(`SELECT item_id, stable_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ?
                ORDER BY sort_order IS NULL, sort_order LIMIT 1`).get(sourceId, body.stableId.trim())
            : db().prepare<unknown[], { item_id: string; stable_id: string | null; name: string }>(`SELECT item_id, stable_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND (item_id = ? OR stable_id = ?) LIMIT 1`)
                .get(sourceId, channelId, channelId);
        if (!row) return { error: 'that channel is not in the playlist' };
        // #638, #644: unless one there is really called that
        if (isNoTitle(match) && !isInGuide(sourceId, row, match)) return { error: 'the guide has no title for this programme, so its other episodes cannot be found' };
        Object.assign(rule, { source_id: sourceId, channel_item_id: row.item_id, channel_stable_id: row.stable_id || null,
            channel_name: typeof body.channelName === 'string' && body.channelName.trim() ? body.channelName.trim().slice(0, 200) : row.name });
    }
    return { rule };
}

/** Whether the guide has a programme of this title on the channel. */
function isInGuide(sourceId: number, row: { item_id: string; stable_id: string | null }, title: string): boolean {
    const guide = tvgIdFor(db(), { source_id: sourceId, channel_item_id: row.item_id, channel_stable_id: row.stable_id, guide_id: null });
    return Boolean(guide && db().prepare('SELECT 1 FROM epg_live WHERE channel_id = ? AND lower(trim(title)) = ? LIMIT 1').get(guide, title.trim().toLowerCase()));
}

/** #272: a rule schedules from the sport event list and fixtures: if they sat idle, refresh them now. */
function wakeSportLoops(): void { try { sportDemand.wake('a recording rule is on'); } catch (e) { /* best-effort */ } }

function create(body: RuleBody, userId: number | null = null, { scheduled = null, now = Date.now() }: AskOptions = {}): { rule: RuleView; existing?: true; error?: never } | { error: string; rule?: never; existing?: never } {
    const { rule, error } = validate(body, { scheduled, now });
    if (error) return { error };
    if (rule!.kind === 'game') {
        const one = db().prepare<unknown[], { id: number }>(`SELECT id FROM recording_rules WHERE kind = 'game' AND game_id = ?`).get(rule!.game_id);
        if (one) {
            // 1043 (Codex round 2 on Apple 1.4.2): Record on a game whose rule was switched off switches it on, never a
            // success that leaves it off
            db().prepare('UPDATE recording_rules SET enabled = 1, asked_at = ? WHERE id = ?').run(Date.now(), one.id);
            // 1045 (Apple 1.4.2 Codex fix check, high): Record again on a game whose schedule the viewer cancelled is
            // the viewer asking for it again: the rule's hits (which keep a cancelled schedule from being made again)
            // are cleared while nothing is scheduled, so the rule waits, and records, as it says
            // (independent review, medium: a schedule being cancelled is not one that will record)
            const active = db().prepare<[number], { n: number }>(`SELECT COUNT(*) AS n FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting', 'recording')
                AND COALESCE(cancelling, 0) = 0`).get(one.id)!.n;
            if (active === 0) db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(one.id);
            return { rule: get(one.id)!, existing: true };
        }
    }
    const sameSql = `SELECT id FROM recording_rules WHERE kind = ? AND lower(match) = lower(?) AND
        COALESCE(source_id, 0) = COALESCE(?, 0) AND COALESCE(channel_stable_id, channel_item_id, '') = COALESCE(?, ?, '')
        AND COALESCE(sport, '') = COALESCE(?, '') AND COALESCE(game_id, '') = COALESCE(?, '')`;
    const sameArgs = [rule!.kind, rule!.match, rule!.source_id, rule!.channel_stable_id, rule!.channel_item_id, rule!.sport, rule!.game_id];
    // 1.16.0: a team is one rule per ESPN id (two teams of one name, Sydney FC in two leagues, are two rules). A team rule
    // of that name with no id yet becomes this team's (it matched every team of the name; now the chosen one).
    // (Codex R1 medium) a chosen-id rule is that team's, whatever name it was made under ("Man United", "Manchester
    // United"). (Codex R2 medium) a name-only request is answered only by a rule that books by name (no id, or one the
    // migration inferred), never by a rule for one of the teams of that name.
    // (1094 fix check, medium) the lookups, the cap and the write are one transaction, and an id let go on another
    // account's rule is let go only when this create succeeds
    // (independent review, high) one id space: sport-wide where ESPN shares ids, else that league's
    const space = sharedIds(rule!.sport) ? '' : ' AND espn_league IS ?';
    const spaceArgs = sharedIds(rule!.sport) ? [] : [rule!.espn_league ?? null];
    const outcome = db().transaction(() => {
        // one stored rule per sport and id: an id the migration inferred on another rule is let go (it books by name
        // either way, so what it records is unchanged); `keep` is the rule that holds the id
        const release = (keep: number | null) => db().prepare(`UPDATE recording_rules SET espn_id = NULL, espn_league = NULL, espn_source = NULL WHERE kind = 'team'
            AND COALESCE(sport, '') = COALESCE(?, '') AND espn_id = ?${space} AND espn_source = 'migrated' AND id IS NOT ?`).run(rule!.sport, rule!.espn_id, ...spaceArgs, keep);
        const same = rule!.espn_id
            ? db().prepare<unknown[], { id: number }>(`SELECT id FROM recording_rules WHERE kind = 'team' AND COALESCE(sport, '') = COALESCE(?, '') AND espn_id = ?${space} AND espn_source = 'chosen'`).get(rule!.sport, rule!.espn_id, ...spaceArgs)
            : db().prepare<unknown[], { id: number }>(`${sameSql} AND (kind != 'team' OR espn_id IS NULL OR COALESCE(espn_source, '') != 'chosen')`).get(...sameArgs);
        if (same) {
            if (rule!.espn_id) release(same.id);
            // (1097 fix check, medium) another account's team rule that books nothing (its maker follows none of the
            // sport) becomes the asker's, so it books from the asker's competitions
            if (rule!.kind === 'team') {
                const held = db().prepare<[number], Rule>('SELECT * FROM recording_rules WHERE id = ?').get(same.id);
                if (held!.created_by !== null && held!.created_by !== userId && !teamLeagues(held!).length && teamLeagues({ ...held!, created_by: userId }).length) {
                    // (1098 fix check, medium) and on: it was asked to record
                    db().prepare('UPDATE recording_rules SET created_by = ?, enabled = 1 WHERE id = ?').run(userId, same.id);
                }
            }
            return { existing: same.id };
        }
        if (rule!.espn_id) {
            // (Codex R1 high) only the asker's own rule becomes this team's: another viewer's books from that viewer's
            // competitions. (1093 fix check, medium) its own rule that still books by name, of this name whatever id the
            // migration inferred, else one the migration matched to this id under another name.
            const named = db().prepare<unknown[], { id: number }>(`SELECT id FROM recording_rules WHERE kind = 'team' AND COALESCE(sport, '') = COALESCE(?, '') AND created_by IS ?
                AND COALESCE(espn_source, '') != 'chosen' AND (lower(match) = lower(?) OR (espn_id = ?${space}))
                ORDER BY (lower(match) = lower(?)) DESC, id LIMIT 1`).get(rule!.sport, userId, rule!.match, rule!.espn_id, ...spaceArgs, rule!.match);
            if (named) {
                release(named.id);
                // (Apple e3a74a7 fix check, high) a Record on that adopts a rule switched off turns it on: it is asked to record
                db().prepare(`UPDATE recording_rules SET espn_id = ?, espn_league = ?, espn_source = 'chosen', enabled = 1 WHERE id = ?`)
                    .run(rule!.espn_id, rule!.espn_league, named.id);
                return { existing: named.id };
            }
        }
        if (db().prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM recording_rules').get()!.n >= MAX_RULES) return { error: `at most ${MAX_RULES} rules` };
        if (rule!.espn_id) release(null);
        return { info: db().prepare(`INSERT INTO recording_rules (kind, match, source_id, channel_item_id, channel_stable_id, channel_name,
                pre_buffer_min, post_buffer_min, new_only, enabled, created_by, created_at, sport, game_id, game_start, game_league, espn_id, espn_league, espn_source)
            VALUES (@kind, @match, @source_id, @channel_item_id, @channel_stable_id, @channel_name, @pre_buffer_min, @post_buffer_min,
                @new_only, 1, @created_by, @created_at, @sport, @game_id, @game_start, @game_league, @espn_id, @espn_league, @espn_source)`).run({ ...rule, created_by: userId, created_at: Date.now() }) };
    })();
    if (outcome.error) return { error: outcome.error };
    if (outcome.existing) return { rule: get(outcome.existing)!, existing: true };
    const { info } = outcome;
    wakeSportLoops();
    console.log(`[Rules] Rule #${info!.lastInsertRowid} added: ${rule!.kind} "${rule!.match}"${rule!.channel_name ? ` on ${rule!.channel_name}` : ''}`);
    return { rule: get(info!.lastInsertRowid as number)! };
}

/** enabled / newOnly / buffers. */
function update(id: number | string, body: RuleBody = {}): { rule: RuleView | null; error?: never } | { error: string; rule?: never } | null {
    const current = db().prepare<[number], Rule>('SELECT * FROM recording_rules WHERE id = ?').get(Number(id));
    if (!current) return null;
    const pre = 'preBufferMin' in body ? minutes(body.preBufferMin, 60) : current.pre_buffer_min;
    const post = 'postBufferMin' in body ? minutes(body.postBufferMin, 180) : current.post_buffer_min;
    if (pre === undefined || post === undefined) return { error: 'preBufferMin (0-60) and postBufferMin (0-180) must be whole minutes' };
    if ('enabled' in body && typeof body.enabled !== 'boolean') return { error: 'enabled must be true or false' };
    if ('newOnly' in body && typeof body.newOnly !== 'boolean') return { error: 'newOnly must be true or false' };
    db().prepare('UPDATE recording_rules SET enabled = ?, new_only = ?, pre_buffer_min = ?, post_buffer_min = ? WHERE id = ?').run(
        'enabled' in body ? (body.enabled ? 1 : 0) : current.enabled,
        'newOnly' in body ? (body.newOnly ? 1 : 0) : current.new_only, pre, post, current.id);
    if (body.enabled === true && !current.enabled) wakeSportLoops();
    return { rule: get(current.id) };
}

/**
 * Delete a rule. Its schedules that have not started are cancelled (they were the rule's doing), but for those another rule
 * wants too, which become that rule's; one recording now, and everything recorded, stay. Returns the number cancelled, or null.
 */
function remove(id: number | string): { cancelled: number } | null {
    const rule = db().prepare<[number], Rule>('SELECT * FROM recording_rules WHERE id = ?').get(Number(id));
    if (!rule) return null;
    const pending = db().prepare<[number], ScheduledRow>(`SELECT * FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting')`).all(rule.id);
    let cancelled = 0;
    for (const s of pending) {
        if (!s.cancelling) { // else a viewer is cancelling it: that stands
            if (handOver(s, rule.id, leagueOfBooking(s, rule.id))) continue;
            // no viewer said no to it: a rule that is off now, and had found it, may book it once it is on
            db().prepare('DELETE FROM recording_rule_hits WHERE schedule_id = ?').run(s.id);
        }
        engine.cancelScheduled(s.id).catch(() => {});
        cancelled++;
    }
    // Cancelled by deleting the rule, not by the viewer: no longer the rule's, so a later rule may record them.
    db().prepare(`UPDATE scheduled_recordings SET rule_id = NULL WHERE rule_id = ? AND status IN ('scheduled', 'waiting', 'cancelled')`).run(rule.id);
    db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(rule.id);
    dropRule(rule);
    console.log(`[Rules] Rule #${rule.id} deleted; ${cancelled} upcoming schedule(s) cancelled, ${pending.length - cancelled} kept for another rule`);
    return { cancelled };
}

// ---- the pass ----------------------------------------------------------------------------

let running: Promise<Made[]> | null = null;
let lastRun = 0, retries = 0;
/** By rule: the games starting within a day or so that the last pass that could read its guide found no airing for. */
let unlisted = new Map<number, string[]>();
/** Those of them that are still not booked, nor were (a viewer may have said no), with who made the rule: for the app's alert (alertNoChannel). */
function unlistedGames(): { gameId: string; createdBy: number | null }[] {
    if (!unlisted.size || !sportsFixtures.enabled()) return [];
    const ruleOf = db().prepare<[number], Pick<Rule, 'created_by'>>('SELECT created_by FROM recording_rules WHERE id = ? AND enabled = 1');
    const had = db().prepare(`SELECT 1 FROM scheduled_recordings s WHERE (s.status <> 'cancelled' OR s.rule_id IS NOT NULL)
        AND (s.sport_game_id = @id OR EXISTS (SELECT 1 FROM schedule_fixture f WHERE f.schedule_id = s.id AND f.game_id = @id))
        UNION ALL SELECT 1 FROM recording_rule_hits WHERE identity = 'game:' || @id LIMIT 1`);
    return [...unlisted].flatMap(([id, games]) => {
        const rule = ruleOf.get(id);
        return rule ? games.filter(g => !had.get({ id: g })).map(gameId => ({ gameId, createdBy: rule.created_by ?? null })) : [];
    });
}
const RETRY_MS = 60 * 1000, RETRIES = 5;

/**
 * Turn every enabled rule's candidates into schedules. Never throws; one rule's failure does not
 * stop the others. Returns [{ ruleId, scheduleId, title, start }] for what it scheduled.
 */
function evaluate({ now, fresh = false, starting }: { now?: number | undefined; fresh?: boolean; starting?: (() => void) | undefined } = {}): Promise<Made[]> {
    // 1.6.1 (A7, Codex fix check on 1045): a caller that has just changed a rule (made it, switched it on) waits for an
    // evaluation that starts after its change; one already running read the rules before it.
    if (running && fresh) return running.catch(() => []).then(() => evaluate({ now, starting }));
    if (running) { starting?.(); return running; }
    now = now ?? Date.now();
    starting?.();
    running = (async () => {
        const made: Made[] = [];
        let rules: Rule[] = [];
        let guide: string | null = null;
        const lacking = new Map<number, string[]>(); // unlisted, once this pass is over
        const failed = new Set<number>(), found = new Set<number>(); // rules whose guide could not be read; bookings where the guide has them
        const homes: HomeAsk[] = [], refused: number[] = []; // (refused: broadcasts on air not joined, by when each would have ended)
        const replacing = guideBeingReplaced();
        try { restorePostponed(); releaseHits(now); guide = settledGuide(); } catch (e) { /* no table (a partial test db) */ }
        try { rules = db().prepare<[], Rule>('SELECT * FROM recording_rules WHERE enabled = 1 ORDER BY id').all(); } catch (e) { return made; }
        // #234: a game rule is spent once its game is long over (or gone from the catalogue a week on): removed, its
        // recording kept (nothing pending is left by then). 1.4.3 item 19: a rule made from the team schedule, weeks
        // ahead of the catalogue, is kept until a day and a half after the start the schedule gave (never the week
        // from its making, which would drop it before the catalogue reaches its game).
        for (const r of rules.filter(x => x.kind === 'game')) {
            notePostponed(r, now); // #377: before the check, so a postponed game's rule waits for its new date
            if (gameRuleSpent(r, officialGames.game(r.game_id), now)) {
                db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(r.id);
                dropRule(r);
                console.log(`[Rules] Rule #${r.id} (one game, "${r.match}") is spent: removed`);
            }
        }
        rules = rules.filter(r => r.kind !== 'game' || db().prepare('SELECT 1 FROM recording_rules WHERE id = ?').get(r.id));
        // A hit names the schedule that last acted for its identity (R5-F1: a new one replaces a declined one).
        const hitStmt = db().prepare(`INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (rule_id, identity) DO UPDATE SET schedule_id = excluded.schedule_id`);
        const hit = (ruleId: number, identity: string, scheduleId: number) => hitStmt.run(ruleId, identity, scheduleId, Date.now());
        const priorHit = priorHits(), pass: Pass = {}, pause = fixtureListings.slicer();
        for (const rule of rules) {
            await pause(); // many rules never hold the server for the sum of them
            const byEvent = rule.kind === 'sport' || rule.kind === 'team' || rule.kind === 'game';
            // Codex round 2 on 1.4.3 (medium): the collector says the game is postponed or cancelled: what this rule
            // scheduled and has not started is cancelled (never a viewer's, never a recording under way), and left no
            // longer the rule's with its hits cleared, so a confirmed new slot is scheduled afresh once the game is on again
            if (rule.kind === 'game' && calledOff(rule.game_id)) {
                cancelOffGame(rule);
                continue;
            }
            // no fixtures (PIGTV_SPORT_FIXTURES=0): no game is known to be real, so none is booked; a booking made is kept
            if (byEvent && !sportsFixtures.enabled()) continue;
            let candidates: AiringCandidate[] = [];
            try {
                candidates = rule.kind === 'sport' ? await sportCandidates(rule, now, pass) : rule.kind === 'team' ? await teamCandidates(rule, now, {}, pass)
                    : rule.kind === 'game' ? await gameCandidates(rule, now, {}, pass) : seriesCandidates(rule, now);
            } catch (err) {
                console.warn(`[Rules] Rule #${rule.id} could not be evaluated: ${(err as Error).message}`);
                failed.add(rule.id);
                if (unlisted.has(rule.id)) lacking.set(rule.id, unlisted.get(rule.id)!); // as it was
                continue;
            }
            const aired = new Set(candidates.map(gameIdOfAiring)), soon = pass.soon?.get(rule.id)?.filter(id => !aired.has(id) && !pass.listed?.has(id));
            if (soon?.length) lacking.set(rule.id, soon);
            // An airing of a provider disabled since the lists were read neither pairs with a booking nor moves it.
            candidates = candidates.filter(c => !notListed(c.sourceId));
            // Episodes first (their identity), then everything else by instance (pairInstances).
            const episodes: Episodes = rule.kind === 'series' ? resolveEpisodes(rule.id, candidates, now) : { resolved: new Map(), taken: new Set(), ownerOf: new Map(), namedBy: new Map() };
            // 1.16.0 (Codex 1096 fix check, high): a rule switched off or removed while this pass awaited its reads makes
            // no schedule from them. (1097 fix check, high) checked before pairing; and a team rule books only from the competitions its maker follows now
            // (1098 fix check, high) and a rule whose maker changed meanwhile is left to the next pass (its candidates
            // came from the former maker's competitions)
            // (1099 fix check, high) checked again right before each new schedule, and (1100 fix check, high) inside the
            // engine's write transaction, after its settings await: a rule no longer eligible finds and writes nothing
            const eligible = (c: AiringCandidate | null = null): boolean => {
                const live = db().prepare<[number], Pick<Rule, 'enabled' | 'created_by'>>('SELECT enabled, created_by FROM recording_rules WHERE id = ?').get(rule.id);
                if (!live || live.enabled !== 1 || (live.created_by ?? null) !== (rule.created_by ?? null)) return false;
                if (c && notListed(c.sourceId)) return false; // disabled since this pass read the channels
                if (c?.joins?.held()) return false; // booked, or cancelled by a viewer, since this pass read it
                const its = c && gameIdOfAiring(c);
                if (its && (calledOff(its) || notOfGame(its, c.start, c.end))) return false; // #377: called off, or given another time, since this pass read the game
                return !(c && rule.kind === 'team' && c.league && !teamLeagues(rule).includes(c.league));
            };
            if (!eligible()) continue;
            if (rule.kind === 'team') {
                const now2 = teamLeagues(rule);
                candidates = candidates.filter(c => !c.league || now2.includes(c.league));
            }
            const { pairs: events, declined, replaces, leaves }: Pairing = rule.kind === 'team' || rule.kind === 'game' ? await pairGames(rule, candidates, priorHit)
                : rule.kind === 'sport' ? await pairSport(rule, candidates, now, priorHit) : pairAirings(candidates, now, episodes.taken);
            const paired = (c: AiringCandidate): boolean => (byEvent || !c.episode);
            if (!eligible()) continue;
            for (const c of candidates) {
                // D3 (0253): an existing schedule is reconciled first, so a correction back to a time
                // seen before (A -> B -> A, its identity already a hit) still moves it; the hit only
                // stops a second schedule being made.
                const known = paired(c) ? events.get(c) || null : episodes.resolved.get(c) || null;
                if (known) {
                    // As it is now: a viewer may have moved or cancelled it since this pass read it, and one they moved is theirs.
                    const existing = scheduledDb.getById(known.id);
                    if (!existing) continue;
                    // #377: cancelled since this pass paired it, its game being off (cancelOffBooking): no hit, so the new date is booked
                    if (known.rule_id && known.status !== 'cancelled' && existing.status === 'cancelled' && !existing.rule_id) continue;
                    // F4: a moved programme's pending schedule follows it (the viewer's cancel just holds).
                    // #329 (Codex round 1, high): only this rule's own schedule: one it found already set (a viewer's, or
                    // another rule's, by game or programme) is never changed by it.
                    const own = existing.rule_id === rule.id, still = own && eligible(c);
                    let at = existing.program_start;
                    if (still && ['scheduled', 'waiting'].includes(existing.status) && !existing.cancelling && !providerOff(existing.source_id) && !notListed(c.sourceId)
                        && Math.abs(existing.program_start - c.start) > NEAR_MS && !c.listed?.(existing)) {
                        // #347 (Codex sign-off): one game, one active schedule per airing, as every other path: never moved onto
                        // an airing another active schedule of its game overlaps (it stays where it is, still this rule's)
                        const game = existing.sport_game_id || c.gameId || null;
                        const taken = game ? scheduledDb.findActiveByGame(game, c.start, c.end, existing.id, notOfGame) : null;
                        // nor onto its channel's slot booked for another game (Codex on 4.4.0, round 3)
                        const slot = scheduledDb.findByProgram(existing.source_id, String(existing.channel_item_id), c.start, existing.channel_stable_id), its = slot && slot.id !== existing.id ? scheduledDb.gameOf(slot) : null;
                        if (its && its !== (game || c.fixtureId)) {
                            console.log(`[Rules] Rule #${rule.id}: "${c.title}" moved in the guide onto a slot booked for another game (#${slot!.id}); schedule #${existing.id} stays`);
                        } else if (taken) {
                            console.log(`[Rules] Rule #${rule.id}: "${c.title}" moved in the guide onto an airing schedule #${taken.id} records; schedule #${existing.id} stays`);
                        } else {
                            // the new programme's own guide slot: an end the guide moved for the old one does not go with it
                            db().prepare(`UPDATE scheduled_recordings SET program_start = ?, program_end = ?, program_end_original = NULL
                                WHERE id = ? AND status IN ('scheduled', 'waiting')`).run(c.start, c.end, existing.id);
                            at = c.start;
                            console.log(`[Rules] Rule #${rule.id}: "${c.title}" moved in the guide; schedule #${existing.id} follows it`);
                        }
                    }
                    // #217: a team rule's schedule records until its game ends (an older one is linked now)
                    if (own && c.gameId && !existing.sport_game_id && ['scheduled', 'waiting', 'recording'].includes(existing.status)) {
                        db().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ? AND sport_game_id IS NULL').run(c.gameId, existing.id);
                        recordingRows.saveGameTeams(c.gameId); // Codex fix check on 1.4.3 (high)
                    }
                    if (still && Math.abs(at - c.start) <= NEAR_MS) { found.add(existing.id); noteFixture(existing.id, c); }
                    hit(rule.id, c.identity, existing.id);
                    if (still && c.home) homes.push({ id: existing.id, ruleId: rule.id, ...c.home });
                    continue;
                }
                // R5-F1: a hit holds unless it names a cancelled schedule this pairing found unsure for c,
                // or (Codex review of 0265) a schedule another episode holds now - then c is recorded
                // and its hit names its own schedule.
                const prior = priorHit.get(rule.id, c.identity);
                // Whose a schedule is: its owner in this evaluation if it has one (Codex review of 0269:
                // that outranks an older shared hit, for the owner's repeats too); else any episode
                // other than c whose hit names it.
                const another = (id: number): boolean => (episodes.ownerOf.has(id) ? episodes.ownerOf.get(id) !== c.identity
                    : [...(episodes.namedBy.get(id) || [])].some(i => i !== c.identity));
                const othersNow = c.episode && prior && another(prior.schedule_id);
                // A join holds back no showing still to come, whatever became of it, unless a viewer cancelled it.
                // Nor does what the server ended for lack of space hold back the rest of it (#598: ruleCandidates.held)
                const joined = prior && (c.joins ? scheduledDb.ranOutOfRoom(prior.schedule_id) : scheduledDb.isJoin(prior.schedule_id));
                if (prior && !joined && !(declined.get(c)?.has(prior.schedule_id)) && !othersNow) continue;
                // 0269: an episode's new schedule is never the one another episode has in that slot.
                const exclude = c.episode ? new Set([...episodes.ownerOf.keys(), ...episodes.namedBy.keys()].filter(another)) : null;
                // nor is one booked whose join a viewer cancelled before this rule had noted it, in this pass or since
                const wanted = (): boolean => eligible(c) && !((!prior || joined) && joinRefused(rule, c));
                if (!wanted()) continue;
                // D-101: off a home broadcast the guide has taken away: the same booking, so it keeps its place
                const gone = c.home?.plain && replaces?.has(c) ? scheduledDb.getById(replaces.get(c)!) : null;
                if (gone && countryOf(gone) === c.home!.country && move(gone, c.home!.plain!, rule.id)) {
                    hit(rule.id, c.identity, gone.id);
                    found.add(gone.id);
                    homes.push({ id: gone.id, ruleId: rule.id, ...c.home! });
                    continue;
                }
                try {
                    const schedule = await engine.scheduleFromProgram({
                        sourceId: c.sourceId, channelItemId: c.channelId, channelName: c.channelName, channelLogo: c.channelLogo,
                        title: c.title, description: c.description, programStart: c.start, programEnd: c.end,
                        preBufferMin: rule.pre_buffer_min ?? undefined, postBufferMin: rule.post_buffer_min ?? undefined,
                        createdBy: rule.created_by, exclude, gameId: c.gameId || null, fixtureId: c.fixtureId ?? null, notOf: notOfGame, guard: wanted, ruleId: rule.id, joined: c.joins ?? null,
                        ...(replaces?.has(c) ? { replaces: replaces.get(c)!, listedAs: c.stableId } : {}) // its new channel must still be there
                    });
                    if (schedule.refused) { if (c.joins) refused.push(c.end + (rule.post_buffer_min ?? 0) * 60e3); continue; }
                    // #377: cancelled before this pass resumed, its game being off: no hit, so the new date is booked
                    if (c.gameId && scheduledDb.getById(schedule.id)?.status === 'cancelled') continue;
                    // #329: the game already records on another schedule (a viewer's, or another rule's): that one is the
                    // hit, left as it is (adopting it would let this rule move or cancel someone else's pick).
                    if (schedule.alreadyScheduled) {
                        hit(rule.id, c.identity, schedule.id);
                        console.log(`[Rules] Rule #${rule.id}: "${c.title}" is already set to record (#${schedule.id})`);
                        continue;
                    }
                    // Codex on 1113 (high): so is a booking already in this exact slot that is not this rule's (a viewer's,
                    // another rule's): found, not made, so never taken (its rule_id says "this rule made it": #409's unfollow
                    // cancels by it)
                    if (schedule.reused && schedule.rule_id !== rule.id) {
                        hit(rule.id, c.identity, schedule.id);
                        console.log(`[Rules] Rule #${rule.id}: "${c.title}" is already set to record in its slot (#${schedule.id})`);
                        continue;
                    }
                    // Codex fix check on 1118 (high): made here: its rule_id and its schedule_rule_made entry were written with the insert (a found row
                    // that is already this rule's is left as it is; no row is ever stamped afterwards)
                    hit(rule.id, c.identity, schedule.id);
                    if (leaves?.has(c)) letGo(leaves.get(c)!, rule.id, schedule.id);
                    noteFixture(schedule.id, c);
                    if (c.home) homes.push({ id: schedule.id, ruleId: rule.id, ...c.home });
                    made.push({ ruleId: rule.id, scheduleId: schedule.id, title: c.title, start: c.start });
                    console.log(`[Rules] Rule #${rule.id} scheduled "${c.title}" (${c.channelName}) #${schedule.id}`);
                } catch (err) {
                    console.warn(`[Rules] Rule #${rule.id} could not schedule "${c.title}": ${(err as Error).message}`);
                }
            }
        }
        shareJoins(pass);
        let soon = false;
        try { soon = await settleHomes(homes, refused, now, pause); } catch (err) { console.warn(`[Rules] home broadcasts not looked at: ${(err as Error).message}`); }
        // Codex on 4.4.0 (round 3, high): a rule whose guide could not be read (a game rule's is built apart from the shared
        // list, so that one being there says nothing) is tried again within a minute, a few times, not a quarter of an hour on
        // while a guide is being replaced, or there is none, nothing can be said of what is listed: as it was
        if (!replacing && !guideBeingReplaced()) unlisted = lacking;
        cancelMoved(now, guide, found, failed, pass);
        retries = failed.size ? retries + 1 : 0;
        lastRun = Date.now() - (soon || (failed.size && retries <= RETRIES) ? EVALUATE_EVERY_MS - RETRY_MS : 0);
        return made;
    })().finally(() => { running = null; });
    return running;
}

/**
 * A join is the booking of every rule that follows its game, as any other booking would be: the others find it held and make none, so
 * its hits are theirs too. Else one of them would book a later showing of a game whose join a viewer cancelled.
 */
function shareJoins(pass: Pass): void {
    const share = db().prepare(`INSERT OR IGNORE INTO recording_rule_hits (rule_id, identity, schedule_id, created_at)
        SELECT r.id, h.identity, h.schedule_id, h.created_at FROM recording_rules r, recording_rule_hits h WHERE r.id = ? AND h.schedule_id = ?`);
    for (const id of scheduledDb.joins()) {
        const join = scheduledDb.getById(id)!, game = scheduledDb.gameOf(join);
        if (join.cancelling) continue; // a viewer may have asked for the game again meanwhile: joinRefused knows which came last
        for (const [rule, games] of pass.onAir ?? []) if (game && games.includes(game)) share.run(rule, id);
    }
}

/** recordingEngine's tick: at most every 15 minutes (a guide sync calls evaluate() itself). */
function evaluateIfDue(now = Date.now()): Promise<Made[]> | null {
    if (now - lastRun < EVALUATE_EVERY_MS) return null;
    lastRun = now;
    return evaluate({ now });
}

let followUp = false; // a pass for a changed fixture that has not begun: the next change is read by it too
// #409: an account that stops following a sport or competition has its team rules' pending bookings there cancelled
try { sportPagePrefs.onStopped(followsStopped); } catch (e) { /* no follows here (a worker, a sandbox) */ }
// #377: a game the official fixtures say is postponed or cancelled is acted on then, not only at the recorder's next tick
// (its booking cancelled then), and one on again, or at another time, is booked at once: its airing may start before the next 15-minute pass
try {
    officialGames.onChange(({ on, appeared }) => {
        // one further ahead than `on` tells of: a postponed game whose old date was pruned comes back as a new one, and the rule's own mark says it is on again
        if (appeared.length) {
            const waiting = db().prepare<[], { game_id: string }>("SELECT game_id FROM recording_rules WHERE enabled = 1 AND kind = 'game' AND postponed_at IS NOT NULL").all();
            const ids = new Set(appeared);
            if (waiting.some(r => ids.has(r.game_id))) on = true;
        }
        checkOffGames();
        if (!on || followUp) return;
        followUp = true;
        evaluate({ fresh: true, starting: () => { followUp = false; } }).catch((err: Error) => console.warn('[Rules] a game on again was not looked at:', err.message));
    });
} catch (e) { /* no collector here (a sandbox) */ }

export const _pairGames = (rule: Rule, c: AiringCandidate[]): Promise<Pairing> => pairGames(rule, c, priorHits());
export const _pairEvents = (c: AiringCandidate[], now: number): Pairing => pairEvents(c, now);
export {
    followsStopped, checkOffGames, offBooking, teamMatcher, sharedIds, list, get, gameRules, gameClosed, gameRuleSpent, gameIdOf,
    create, update, remove, validate, evaluate, evaluateIfDue, unlistedGames, teamCandidates, gameCandidates, recordingLeagues, minutes, KINDS, NEAR_MS
};
