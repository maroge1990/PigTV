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
const { getDb } = require('../db/sqlite');
const { bareChannelId } = require('./channelIds');
const { scheduled: scheduledDb, initSchema } = require('../db/recordingsDb');

const KINDS = ['sport', 'series', 'team', 'game'];
const GAME_ID_RE = /^espn:[a-z-]+\/[a-z0-9._-]+:\d{1,15}$/; // #234: a C-R card id
const ESPN_ID_RE = /^\d{1,20}$/; // 1.16.0: an ESPN team id
const { gameRuleSpent } = require('./gameRuleLife'); // #234: a game rule is spent 36 h after its game's start
const SPORT_HOURS = 72;
const SERIES_DAYS = 7;
const NEAR_MS = 15 * 60 * 1000;
const SERIES_MOVE_MS = 3 * 3600 * 1000; // 0259: how far a series airing without episode data may move and stay itself
// F4 (0245) replaces 0237's six-hour window: see pairEvents().
const EVALUATE_EVERY_MS = 15 * 60 * 1000;
const MAX_MATCH = 120;
const MAX_RULES = 100;
const PREVIOUSLY_SHOWN = 1; // epgParser.PROGRAMME_FLAGS

const db = () => { initSchema(); return getDb(); };
const fold = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function makerName(id) {
    if (id === null || id === undefined) return null;
    try { return db().prepare('SELECT username FROM app_users WHERE id = ?').get(id)?.username || null; } catch (e) { return null; }
}

const CLOSED = ['finished', 'cancelled', 'postponed'];

/**
 * #380 (Apple 1.4.2): a 'game' rule's game's start and end (ms, null when the catalogue does not know them), and whether
 * the rule is still waiting for its game's listing: on, nothing scheduled, never acted (a hit: a schedule made, which
 * the viewer may since have cancelled and which is then not made again), and its game known, still to start and not
 * cancelled or postponed. 1043 (Codex round 1, mediums): `waiting` is the server's word, so a cancelled game or a
 * cancelled schedule is never shown as waiting; the game is read by its id, never the whole catalogue.
 */
function gameState(r, pending, now = Date.now()) {
    let g = null, state = null;
    try {
        const store = require('./sportsDashboard').store();
        g = r.game_id ? store.game(r.game_id) : null;
        state = g ? store.latest(r.game_id)?.data?.state ?? null : null;
    } catch (e) { g = null; }
    // 1.4.3 item 19: a rule made from the team schedule has the schedule's start until the catalogue holds its game
    const gameStart = Number.isFinite(g?.start) ? g.start : !g && Number.isFinite(r.game_start) ? r.game_start : null;
    const gameEnd = Number.isFinite(g?.end) ? g.end : null;
    const acted = Boolean(db().prepare('SELECT 1 FROM recording_rule_hits WHERE rule_id = ? LIMIT 1').get(r.id));
    const waiting = r.enabled === 1 && pending === 0 && !acted && gameStart !== null && gameStart > now && !CLOSED.includes(state);
    return { gameStart, gameEnd, waiting };
}

const OFF = ['cancelled', 'postponed'];
const gameStateOf = (gameId) => { try { return require('./sportsDashboard').store().latest(gameId)?.data?.state ?? null; } catch (e) { return null; } };

/** Codex round 2 on 1.4.3 (medium): a postponed or cancelled game's pending schedules made by its rule are cancelled. */
function cancelOffGame(rule) {
    const pending = db().prepare(`SELECT id FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting')
        AND COALESCE(cancelling, 0) = 0`).all(rule.id);
    for (const s of pending) require('./recordingEngine').cancelOffBooking(s.id, rule.id);
}

/**
 * #377: what the collector last said of the rules' games, acted on as soon as it says one is off (sportsDashboard's store)
 * and by the recorder's tick before it starts what is due (evaluate() runs only every 15 minutes):
 *   - a one-game rule notes its game's postponement (notePostponed), and a rule lets go of a recording that had begun
 *     when its game was postponed (releasePostponed);
 *   - every booking a rule made (a one-game or a team rule) that has not started and whose game is postponed or
 *     cancelled is cancelled. Never a viewer's own booking, one a rule only found, or a recording under way.
 * -> how many it cancelled
 */
function checkOffGames(now = Date.now()) {
    restorePostponed();
    for (const rule of db().prepare("SELECT * FROM recording_rules WHERE enabled = 1 AND kind IN ('game', 'team')").all()) {
        if (rule.kind === 'game') notePostponed(rule, now);
        releasePostponed(rule, now);
    }
    const pending = db().prepare(`SELECT s.id, s.rule_id, s.sport_game_id FROM scheduled_recordings s
        JOIN schedule_rule_made m ON m.schedule_id = s.id AND m.rule_id = s.rule_id
        WHERE s.status IN ('scheduled', 'waiting') AND COALESCE(s.cancelling, 0) = 0 AND s.sport_game_id IS NOT NULL`).all();
    return pending.filter(s => OFF.includes(gameStateOf(s.sport_game_id)) && require('./recordingEngine').cancelOffBooking(s.id, s.rule_id)).length;
}

/** #377: a schedule a rule made, whose game is off now: never started (recordingEngine.startStillWanted). */
function offBooking(s) {
    return Boolean(s.rule_id && s.sport_game_id && OFF.includes(gameStateOf(s.sport_game_id))
        && db().prepare('SELECT 1 FROM schedule_rule_made WHERE schedule_id = ? AND rule_id = ?').get(s.id, s.rule_id));
}

/**
 * #377: a 'game' rule's postponed_at follows what the collector last said of its game: set when first seen postponed,
 * cleared once the game is on again (or cancelled). A game the collector no longer holds, or whose state it cannot tell,
 * leaves it: the old date's row is pruned about a week on, the new date's may come months later.
 */
function notePostponed(rule, now) {
    const state = gameStateOf(rule.game_id);
    const at = state === 'postponed' ? rule.postponed_at ?? now : state === null || state === 'unknown' ? rule.postponed_at ?? null : null;
    // already noted: only what is still missing is added (the league, or the copy a rollback needs; Codex's fix check)
    const kept = at === null || Boolean(db().prepare('SELECT 1 FROM postponed_rules WHERE game_id = ?').get(rule.game_id));
    if (at === (rule.postponed_at ?? null) && (at === null || rule.game_league) && kept) return;
    // (Codex round 2, high) its league too: a rule made from the catalogue has none of its own, and once that row is pruned
    // nothing else may ask for the league the new date will appear in (sportsFixtures.ruleLeagues)
    let league = rule.game_league ?? null;
    if (at !== null && !league) { try { league = require('./sportsDashboard').store().game(rule.game_id)?.league ?? null; } catch (e) { league = null; } }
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
function leagueOfId(gameId) {
    const path = /^espn:([^:]+):/.exec(gameId || '')?.[1];
    if (!path) return null;
    const paths = require('./sportsFixtures').ESPN_LEAGUE_PATHS;
    const of = Object.keys(paths).filter(l => [].concat(paths[l]).includes(path));
    return of.length === 1 ? of[0] : null;
}

const forgetPostponed = (gameId) => { if (gameId) db().prepare('DELETE FROM postponed_rules WHERE game_id = ?').run(gameId); };

/** A rule this build removes, with its copy, in one transaction: a copy left alone reads as an older build's doing. */
const dropRule = (rule) => db().transaction(() => {
    forgetPostponed(rule.game_id);
    db().prepare('DELETE FROM recording_rules WHERE id = ?').run(rule.id);
})();

/**
 * #377 (Codex round 2, high): a postponed game's rule that an older build deleted while it ran (a rollback) is put back,
 * once, when this build runs again. This build drops the copy whenever it removes the rule itself, so what is missing
 * was dropped by the older one: as spent, or by a viewer there (then it comes back, to be removed again: a recording too
 * many rather than one lost).
 */
let restoredFor = null; // the database handle it was done for
function restorePostponed() {
    if (restoredFor === db()) return;
    restoredFor = db();
    for (const kept of db().prepare('SELECT * FROM postponed_rules').all()) {
        try {
            if (db().prepare("SELECT 1 FROM recording_rules WHERE kind = 'game' AND game_id = ?").get(kept.game_id)) continue;
            const known = new Set(db().prepare('PRAGMA table_info(recording_rules)').all().map(c => c.name));
            const { id, ...data } = JSON.parse(kept.data);
            const cols = Object.keys(data).filter(c => known.has(c));
            db().prepare(`INSERT INTO recording_rules (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map(c => data[c]));
            console.log(`[Rules] "${data.match}": the rule of a postponed game, dropped by an older build, is back`);
        } catch (err) { console.warn('[Rules] a postponed game\'s rule was not put back:', err.message); }
    }
}

/**
 * #377: a game postponed once its recording had begun (or run, or failed): that schedule recorded nothing of the game, so
 * the rules' hits on it go, and the new date is booked afresh. So do the hits on a viewer's own pending booking (one they
 * moved to another channel, or made: it stays at the old time, theirs) and on a row since deleted. A cancelled schedule's hit
 * stays (a viewer said no to the game), as does a rule's own pending one (cancelOffBooking's).
 */
const RELEASE_BACK_MS = 14 * 24 * 3600 * 1000; // past the collector's own keeping of an old date
function releasePostponed(rule, now) {
    const hits = db().prepare(`SELECT h.identity, h.schedule_id FROM recording_rule_hits h LEFT JOIN scheduled_recordings s ON s.id = h.schedule_id
        WHERE h.rule_id = ? AND h.identity LIKE 'game:%' AND h.schedule_id IS NOT NULL
        AND (s.id IS NULL OR (s.status <> 'cancelled' AND (s.status NOT IN ('scheduled', 'waiting') OR s.rule_id IS NULL) AND s.program_end > ?))`).all(rule.id, now - RELEASE_BACK_MS);
    for (const h of hits) {
        if (gameStateOf(h.identity.slice(5)) !== 'postponed') continue;
        db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ? AND identity = ? AND schedule_id = ?').run(rule.id, h.identity, h.schedule_id);
        console.log(`[Rules] Rule #${rule.id} ("${rule.match}"): a game was postponed after schedule #${h.schedule_id} began; its new date will be booked`);
    }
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
async function followsStopped(userId, now = Date.now()) {
    if (userId === null || userId === undefined) return 0;
    let follows;
    try { follows = require('./sportPagePrefs').follows(userId); } catch (e) { return 0; } // unreadable: change nothing
    const rules = db().prepare(`SELECT * FROM recording_rules WHERE kind = 'team' AND created_by = ?`).all(userId);
    if (!rules.length) return 0;
    let store = null;
    try { store = require('./sportsDashboard').store(); } catch (e) { store = null; }
    const hitOf = db().prepare('SELECT identity FROM recording_rule_hits WHERE rule_id = ? AND schedule_id = ?');
    const madeStmt = db().prepare('SELECT 1 FROM schedule_rule_made WHERE schedule_id = ? AND rule_id = ?');
    const madeBy = (scheduleId, ruleId) => Boolean(madeStmt.get(scheduleId, ruleId));
    const leagueOf = (rule, s) => {
        const hit = hitOf.get(rule.id, s.id)?.identity;
        const gameId = s.sport_game_id || (typeof hit === 'string' && hit.startsWith('game:') ? hit.slice(5) : null);
        try { return (gameId && store?.game(gameId)?.league) || null; } catch (e) { return null; }
    };
    const engine = require('./recordingEngine');
    // Codex on 1113 (high): another enabled rule whose hit names the booking and that still wants it (a team rule while
    // the game's competition is one it books from; any other kind of rule, as long as it is on) keeps it
    const othersOn = db().prepare(`SELECT r.* FROM recording_rule_hits h JOIN recording_rules r ON r.id = h.rule_id
        WHERE h.schedule_id = ? AND h.rule_id <> ? AND r.enabled = 1 ORDER BY r.id`);
    const wants = (other, league) => {
        if (other.kind !== 'team') return true;
        const l = teamLeagues(other);
        return league ? l.includes(league) : l.length > 0;
    };
    let cancelled = 0, kept = 0;
    for (const rule of rules) {
        const offered = require('./sportCatalog').sport(rule.sport)?.leagues || [];
        const leagues = (follows.sports.find(s => s.sport === rule.sport)?.leagues || []).filter(l => offered.includes(l));
        // Codex on 1113 (high): only a booking this rule made (rule_id: the rule pass never takes one it found, an exact
        // slot's included) under its present maker (created_by); (medium) not started: pending for the recorder (waiting
        // for a provider too) until its recording window has passed, not by its nominal start
        const pending = db().prepare(`SELECT * FROM scheduled_recordings WHERE rule_id = ? AND created_by IS ? AND EXISTS (SELECT 1 FROM schedule_rule_made m WHERE m.schedule_id = scheduled_recordings.id AND m.rule_id = scheduled_recordings.rule_id)
            AND status IN ('scheduled', 'waiting') AND COALESCE(cancelling, 0) = 0
            AND program_end + COALESCE(post_buffer_min, 0) * 60000 >= ?`).all(rule.id, rule.created_by, now);
        for (const s of pending) {
            const league = leagueOf(rule, s);
            if (league ? leagues.includes(league) : leagues.length > 0) continue;
            // read again (an earlier cancel awaited): still pending, still this rule's. From here to cancelScheduled's
            // own mark nothing awaits, so a capture cannot start in between
            const live = scheduledDb.getById(s.id);
            if (!live || !['scheduled', 'waiting'].includes(live.status) || live.cancelling || live.rule_id !== rule.id || !madeBy(s.id, rule.id)) continue;
            const keeper = othersOn.all(s.id, rule.id).find(o => wants(o, league));
            if (keeper) {
                // still wanted: the booking becomes the keeper's (as if its rule had made it); this rule lets it go. Codex
                // check on 1121 (medium): owner, made-by and hit in one transaction (the rule_id change drops the made-by
                // entry by trigger, written again for the keeper)
                db().transaction(() => {
                    if (!db().prepare('UPDATE scheduled_recordings SET rule_id = ?, created_by = ? WHERE id = ? AND rule_id = ?')
                        .run(keeper.id, keeper.created_by ?? null, s.id, rule.id).changes) return;
                    db().prepare('INSERT OR REPLACE INTO schedule_rule_made (schedule_id, rule_id) VALUES (?, ?)').run(s.id, keeper.id);
                    db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ? AND schedule_id = ?').run(rule.id, s.id);
                })();
                kept++;
                continue;
            }
            try { await engine.cancelScheduled(s.id, { cancelOnly: true }); } catch (err) {
                console.warn(`[Rules] Rule #${rule.id}: schedule #${s.id} not cancelled: ${err.message}`);
                continue;
            }
            if (!db().prepare(`UPDATE scheduled_recordings SET rule_id = NULL WHERE id = ? AND status = 'cancelled'`).run(s.id).changes) continue;
            db().prepare('DELETE FROM schedule_rule_made WHERE schedule_id = ?').run(s.id);
            // no viewer cancelled it: every team rule's hit on it goes, so one that wants the game again books it afresh
            db().prepare(`DELETE FROM recording_rule_hits WHERE schedule_id = ? AND rule_id IN (SELECT id FROM recording_rules WHERE kind = 'team')`).run(s.id);
            cancelled++;
        }
    }
    if (cancelled || kept) console.log(`[Rules] Account ${userId} stopped following a sport or competition: ${cancelled} upcoming team-rule schedule(s) cancelled, ${kept} kept for another rule`);
    return cancelled;
}

/** 1043 (fix check): the collector says the game is cancelled or postponed. */
function gameClosed(gameId) {
    try { return CLOSED.includes(require('./sportsDashboard').store().latest(gameId)?.data?.state); } catch (e) { return false; }
}

/** 1.6.1 (A6): the collector says the game will not be played as listed: cancelled or postponed (not finished). */
function calledOff(gameId) {
    try { return ['cancelled', 'postponed'].includes(require('./sportsDashboard').store().latest(gameId)?.data?.state); } catch (e) { return false; }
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
function nextTeamGame(r, catalogue, now = Date.now()) {
    try {
        const leagues = teamLeagues(r);
        if (!leagues.length) return null;
        const isTeam = teamMatcher(r);
        const games = (catalogue ? catalogue() : require('./sportsDashboard').store().catalog())
            .filter(g => g && typeof g.id === 'string' && Number.isFinite(g.start) && leagues.includes(g.league)
                && g.start > now && (g.competitors || []).some(c => isTeam(c, g))
                && !OFF.includes(gameStateOf(g.id)))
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

function shape(r, catalogue = null) {
    if (!r) return null;
    const pending = db().prepare(`SELECT COUNT(*) AS n FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting', 'recording')`).get(r.id).n;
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
        // #234 (additive): a 'game' rule's game (the C-R card id); #380 (additive): its start and end, and whether it is
        // waiting for its listing, so the app's Coming up lists it at the game's time as "Waiting for a channel"
        ...(r.kind === 'game' ? { gameId: r.game_id ?? null, ...gameState(r, pending) } : {})
    };
}

function list() {
    // #450: the catalogue read once for every team rule of the list
    let held;
    const catalogue = () => (held ??= require('./sportsDashboard').store().catalog());
    return db().prepare('SELECT * FROM recording_rules ORDER BY created_at ASC, id ASC').all().map(r => shape(r, catalogue));
}

/** #380 (1043): the game rules by their game, as the Sport banners show them ({ id, waiting }). */
function gameRules() {
    return new Map(db().prepare(`SELECT * FROM recording_rules WHERE kind = 'game'`).all()
        .map(r => shape(r)).map(r => [r.gameId, { id: r.id, waiting: r.waiting }]));
}

function get(id) {
    return shape(db().prepare('SELECT * FROM recording_rules WHERE id = ?').get(Number(id)));
}

const minutes = (v, max) => (v === undefined || v === null ? null
    : Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);

/** A 'game' rule's game id, if the body names a well-formed one (the route reads the team schedule only for these). */
const gameIdOf = (body) => (body && body.kind === 'game' && typeof body.gameId === 'string' && GAME_ID_RE.test(body.gameId) ? body.gameId : null);

/**
 * A rule from a request body, or { error } (a 400). `scheduled` (1.4.3 item 19): the game as a followed team's ESPN
 * schedule lists it ({ id, league, start, status, title }, sportFrontBanners.scheduleGame), for a game the catalogue
 * does not hold yet.
 */
function validate(body = {}, { scheduled = null, now = Date.now() } = {}) {
    const kind = body.kind;
    if (!KINDS.includes(kind)) return { error: 'kind must be "sport", "series", "team" or "game"' };
    let match = typeof body.match === 'string' ? body.match.replace(/\s+/g, ' ').trim() : '';
    let game = null, fromSchedule = null;
    if (kind === 'game') {
        // #234 (Mark, 4 Nov): Record on a game the guide does not list yet: that one game, scheduled once it is listed,
        // as "Record every game" does. `match` is its readable name (what any client shows), from the card.
        if (!gameIdOf(body)) return { error: 'a game rule needs gameId, a sport card\'s id' };
        game = require('./sportsDashboard').store().game(body.gameId); // 1043: by its id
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
        if (gameClosed(body.gameId)) return { error: 'that game is cancelled or postponed' };
        // 0467 (0465 Codex round 1, medium): always the catalogue's title (or the schedule's sides); a game is one rule
        // (by game_id, below)
        match = String((game ? game.title : fromSchedule.title) || body.gameId).replace(/\s+/g, ' ').trim().slice(0, MAX_MATCH);
    }
    if (!match || match.length > MAX_MATCH) return { error: `match must be 1 to ${MAX_MATCH} characters` };
    const pre = minutes(body.preBufferMin, 60);
    const post = minutes(body.postBufferMin, 180);
    if (pre === undefined || post === undefined) return { error: 'preBufferMin (0-60) and postBufferMin (0-180) must be whole minutes' };
    const rule = { kind, match, pre_buffer_min: pre, post_buffer_min: post, new_only: body.newOnly === true ? 1 : 0,
        source_id: null, channel_item_id: null, channel_stable_id: null, channel_name: null, sport: null, espn_id: null, espn_league: null, espn_source: null,
        game_id: game ? game.id : fromSchedule ? fromSchedule.id : null,
        game_start: fromSchedule ? fromSchedule.start : null, game_league: fromSchedule ? fromSchedule.league ?? null : null };
    if (game || fromSchedule) rule.sport = require('./sportCatalog').sportOf((game || fromSchedule).league);
    if (kind === 'team') {
        const sport = require('./sportCatalog').sport(body.sport);
        if (!sport) return { error: 'a team rule needs sport, a catalogue sport' };
        rule.sport = sport.sport;
        // 1.16.0: the team by its ESPN id (the name stays the rule's display name); an id needs its league
        if (body.espnId !== undefined && body.espnId !== null) {
            if (typeof body.espnId !== 'string' || !ESPN_ID_RE.test(body.espnId)) return { error: 'espnId must be an ESPN team id (digits)' };
            const league = typeof body.league === 'string' ? require('./sportsClassify').canonicalLeague(body.league) : null;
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
            ? db().prepare(`SELECT item_id, stable_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ?
                ORDER BY sort_order IS NULL, sort_order LIMIT 1`).get(sourceId, body.stableId.trim())
            : db().prepare(`SELECT item_id, stable_id, name FROM playlist_items WHERE source_id = ? AND type = 'live' AND (item_id = ? OR stable_id = ?) LIMIT 1`)
                .get(sourceId, channelId, channelId);
        if (!row) return { error: 'that channel is not in the playlist' };
        Object.assign(rule, { source_id: sourceId, channel_item_id: row.item_id, channel_stable_id: row.stable_id || null,
            channel_name: typeof body.channelName === 'string' && body.channelName.trim() ? body.channelName.trim().slice(0, 200) : row.name });
    }
    return { rule };
}

/** #272: a rule schedules from the sport event list and fixtures: if they sat idle, refresh them now. */
function wakeSportLoops() { try { require('./sportDemand').wake('a recording rule is on'); } catch (e) { /* best-effort */ } }

function create(body, userId = null, { scheduled = null, now = Date.now() } = {}) {
    const { rule, error } = validate(body, { scheduled, now });
    if (error) return { error };
    if (rule.kind === 'game') {
        const one = db().prepare(`SELECT id FROM recording_rules WHERE kind = 'game' AND game_id = ?`).get(rule.game_id);
        if (one) {
            // 1043 (Codex round 2 on Apple 1.4.2): Record on a game whose rule was switched off switches it on, never a
            // success that leaves it off
            db().prepare(`UPDATE recording_rules SET enabled = 1 WHERE id = ? AND enabled = 0`).run(one.id);
            // 1045 (Apple 1.4.2 Codex fix check, high): Record again on a game whose schedule the viewer cancelled is
            // the viewer asking for it again: the rule's hits (which keep a cancelled schedule from being made again)
            // are cleared while nothing is scheduled, so the rule waits, and records, as it says
            // (independent review, medium: a schedule being cancelled is not one that will record)
            const active = db().prepare(`SELECT COUNT(*) AS n FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting', 'recording')
                AND COALESCE(cancelling, 0) = 0`).get(one.id).n;
            if (active === 0) db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(one.id);
            return { rule: get(one.id), existing: true };
        }
    }
    const sameSql = `SELECT id FROM recording_rules WHERE kind = ? AND lower(match) = lower(?) AND
        COALESCE(source_id, 0) = COALESCE(?, 0) AND COALESCE(channel_stable_id, channel_item_id, '') = COALESCE(?, ?, '')
        AND COALESCE(sport, '') = COALESCE(?, '') AND COALESCE(game_id, '') = COALESCE(?, '')`;
    const sameArgs = [rule.kind, rule.match, rule.source_id, rule.channel_stable_id, rule.channel_item_id, rule.sport, rule.game_id];
    // 1.16.0: a team is one rule per ESPN id (two teams of one name, Sydney FC in two leagues, are two rules). A team rule
    // of that name with no id yet becomes this team's (it matched every team of the name; now the chosen one).
    // (Codex R1 medium) a chosen-id rule is that team's, whatever name it was made under ("Man United", "Manchester
    // United"). (Codex R2 medium) a name-only request is answered only by a rule that books by name (no id, or one the
    // migration inferred), never by a rule for one of the teams of that name.
    // (1094 fix check, medium) the lookups, the cap and the write are one transaction, and an id let go on another
    // account's rule is let go only when this create succeeds
    // (independent review, high) one id space: sport-wide where ESPN shares ids, else that league's
    const space = sharedIds(rule.sport) ? '' : ' AND espn_league IS ?';
    const spaceArgs = sharedIds(rule.sport) ? [] : [rule.espn_league ?? null];
    const outcome = db().transaction(() => {
        // one stored rule per sport and id: an id the migration inferred on another rule is let go (it books by name
        // either way, so what it records is unchanged); `keep` is the rule that holds the id
        const release = (keep) => db().prepare(`UPDATE recording_rules SET espn_id = NULL, espn_league = NULL, espn_source = NULL WHERE kind = 'team'
            AND COALESCE(sport, '') = COALESCE(?, '') AND espn_id = ?${space} AND espn_source = 'migrated' AND id IS NOT ?`).run(rule.sport, rule.espn_id, ...spaceArgs, keep);
        const same = rule.espn_id
            ? db().prepare(`SELECT id FROM recording_rules WHERE kind = 'team' AND COALESCE(sport, '') = COALESCE(?, '') AND espn_id = ?${space} AND espn_source = 'chosen'`).get(rule.sport, rule.espn_id, ...spaceArgs)
            : db().prepare(`${sameSql} AND (kind != 'team' OR espn_id IS NULL OR COALESCE(espn_source, '') != 'chosen')`).get(...sameArgs);
        if (same) {
            if (rule.espn_id) release(same.id);
            // (1097 fix check, medium) another account's team rule that books nothing (its maker follows none of the
            // sport) becomes the asker's, so it books from the asker's competitions
            if (rule.kind === 'team') {
                const held = db().prepare('SELECT * FROM recording_rules WHERE id = ?').get(same.id);
                if (held.created_by !== null && held.created_by !== userId && !teamLeagues(held).length && teamLeagues({ ...held, created_by: userId }).length) {
                    // (1098 fix check, medium) and on: it was asked to record
                    db().prepare('UPDATE recording_rules SET created_by = ?, enabled = 1 WHERE id = ?').run(userId, same.id);
                }
            }
            return { existing: same.id };
        }
        if (rule.espn_id) {
            // (Codex R1 high) only the asker's own rule becomes this team's: another viewer's books from that viewer's
            // competitions. (1093 fix check, medium) its own rule that still books by name, of this name whatever id the
            // migration inferred, else one the migration matched to this id under another name.
            const named = db().prepare(`SELECT id FROM recording_rules WHERE kind = 'team' AND COALESCE(sport, '') = COALESCE(?, '') AND created_by IS ?
                AND COALESCE(espn_source, '') != 'chosen' AND (lower(match) = lower(?) OR (espn_id = ?${space}))
                ORDER BY (lower(match) = lower(?)) DESC, id LIMIT 1`).get(rule.sport, userId, rule.match, rule.espn_id, ...spaceArgs, rule.match);
            if (named) {
                release(named.id);
                // (Apple e3a74a7 fix check, high) a Record on that adopts a rule switched off turns it on: it is asked to record
                db().prepare(`UPDATE recording_rules SET espn_id = ?, espn_league = ?, espn_source = 'chosen', enabled = 1 WHERE id = ?`)
                    .run(rule.espn_id, rule.espn_league, named.id);
                return { existing: named.id };
            }
        }
        if (db().prepare('SELECT COUNT(*) AS n FROM recording_rules').get().n >= MAX_RULES) return { error: `at most ${MAX_RULES} rules` };
        if (rule.espn_id) release(null);
        return { info: db().prepare(`INSERT INTO recording_rules (kind, match, source_id, channel_item_id, channel_stable_id, channel_name,
                pre_buffer_min, post_buffer_min, new_only, enabled, created_by, created_at, sport, game_id, game_start, game_league, espn_id, espn_league, espn_source)
            VALUES (@kind, @match, @source_id, @channel_item_id, @channel_stable_id, @channel_name, @pre_buffer_min, @post_buffer_min,
                @new_only, 1, @created_by, @created_at, @sport, @game_id, @game_start, @game_league, @espn_id, @espn_league, @espn_source)`).run({ ...rule, created_by: userId, created_at: Date.now() }) };
    })();
    if (outcome.error) return { error: outcome.error };
    if (outcome.existing) return { rule: get(outcome.existing), existing: true };
    const { info } = outcome;
    wakeSportLoops();
    console.log(`[Rules] Rule #${info.lastInsertRowid} added: ${rule.kind} "${rule.match}"${rule.channel_name ? ` on ${rule.channel_name}` : ''}`);
    return { rule: get(info.lastInsertRowid) };
}

/** enabled / newOnly / buffers. */
function update(id, body = {}) {
    const current = db().prepare('SELECT * FROM recording_rules WHERE id = ?').get(Number(id));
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
 * Delete a rule. Its schedules that have not started are cancelled (they were the rule's doing);
 * one recording now, and everything recorded, stay. Returns the number cancelled, or null.
 */
function remove(id) {
    const rule = db().prepare('SELECT * FROM recording_rules WHERE id = ?').get(Number(id));
    if (!rule) return null;
    const pending = db().prepare(`SELECT * FROM scheduled_recordings WHERE rule_id = ? AND status IN ('scheduled', 'waiting')`).all(rule.id);
    const engine = require('./recordingEngine');
    for (const s of pending) engine.cancelScheduled(s.id).catch(() => {});
    // Cancelled by deleting the rule, not by the viewer: no longer the rule's, so a later rule may record them.
    db().prepare(`UPDATE scheduled_recordings SET rule_id = NULL WHERE rule_id = ? AND status IN ('scheduled', 'waiting', 'cancelled')`).run(rule.id);
    db().prepare('DELETE FROM schedule_rule_made WHERE rule_id = ? AND schedule_id NOT IN (SELECT id FROM scheduled_recordings WHERE rule_id = ?)').run(rule.id, rule.id);
    db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(rule.id);
    dropRule(rule);
    console.log(`[Rules] Rule #${rule.id} deleted; ${pending.length} upcoming schedule(s) cancelled`);
    return { cancelled: pending.length };
}

// ---- what a rule would record ------------------------------------------------------------

/** Sport: each followed event (never a replay), on its best channel. */
async function sportCandidates(rule, now) {
    const sportsEvents = require('./sportsEvents');
    const follow = sportsEvents.compileFollow([rule.match]);
    const { events } = await sportsEvents.eventsFor({ hours: SPORT_HOURS, now });
    const out = [];
    for (const ev of events) {
        if (ev.kind && ev.kind !== 'event') continue;
        const leagues = ev.league ? [ev.league] : [];
        if (!sportsEvents.followedKeyword(follow, ev.title, ev.aliases || [], leagues)) continue;
        // #207 (as teamCandidates since 0417): C-I merges overlapping broadcasts into one event whose bounds are the
        // widest, so each channel goes by its own airing: the best channel whose own airing is still to start, on
        // that airing's times.
        const pick = (ev.channels || []).map(ch => ({ ch, start: Number.isFinite(ch.start) ? ch.start : ev.start,
            end: Number.isFinite(ch.end) ? ch.end : ev.end })).find(a => a.start > now && a.end > a.start);
        if (!pick) continue; // only what is still to start
        const { ch } = pick;
        out.push({ identity: `event:${ev.id}`, title: ev.title, titles: [ev.title, ...(ev.aliases || [])], anyChannel: true, start: pick.start, end: pick.end,
            sourceId: ch.sourceId, channelId: String(ch.id), stableId: ch.stableId || null, channelName: ch.name, channelLogo: ch.logo || null, description: null });
    }
    return out;
}

/**
 * #198 Team: the team's games in the fixture, each on the channel the guide airs it on. Leagues: those of the rule's
 * sport its maker follows, else all of the sport's. A game without a matched airing yet is left for a later evaluation.
 */
/**
 * Codex round 2 on 1.4.3 (high): the leagues of the enabled 'game' rules (the catalogue's league for the game, else the
 * one the team schedule gave), which the DVR reads the guide for (sportsEvents.dvrEvents) though nobody follows them.
 */
function gameRuleLeagues() {
    const out = new Set();
    let store = null;
    try { store = require('./sportsDashboard').store(); } catch (e) { store = null; }
    for (const r of db().prepare(`SELECT game_id, game_league FROM recording_rules WHERE kind = 'game' AND enabled = 1`).all()) {
        const league = (store && r.game_id ? store.game(r.game_id)?.league : null) || r.game_league;
        if (league) out.add(league);
    }
    return out;
}

/** #234: a 'game' rule's one game, joined to its listings exactly as a team rule's games are (teamCandidates). */
async function gameCandidates(rule, now, { games = null, events = null } = {}) {
    const all = games || require('./sportsDashboard').store().catalog();
    const game = all.find(g => g.id === rule.game_id);
    if (!game || game.start <= now - 12 * 3600 * 1000) return [];
    // Codex round 1 on 1.4.3 (medium): a game the collector now says is postponed, cancelled or over is never scheduled,
    // whatever listing the guide still carries for its old time
    if (gameClosed(game.id)) return [];
    // 0467 (0465 Codex round 1, high): joined against its league's whole catalogue (the matcher rejects ambiguous joins
    // and gives a listing to the nearest game only when it sees the others), then only this game is kept.
    const airings = events || (await require('./sportsEvents').dvrEvents({ hours: SPORT_HOURS, now, leagues: [...gameRuleLeagues(), game.league] })).events;
    return teamCandidates(rule, now, { games: all.filter(g => g.league === game.league), events: airings, only: game.id });
}

/**
 * 1.16.0: which side of a game is a team rule's team: `(side, game) -> bool`. With an ESPN id a client chose, in an ESPN game (id
 * `espn:…`, whose sides carry ESPN's team ids): the side of that id, or by name for a side with no id. A game from
 * another feed (AFLW, NRLW, Super Netball: their own ids, sportFeeds.js) and a rule with no id: by name as before (the
 * side's name or an alias, folded as a person's name).
 */
/**
 * 1.16.0 (independent review, high): ESPN numbers a team once across these sports' competitions (soccer, cricket, rugby
 * union: Arsenal is 359 in the EPL and the FA Cup); every other sport numbers each league apart (basketball: NBA 5 is
 * the Cavaliers, WNBA 5 the Indiana Fever), so there an id is that league's only.
 */
const SHARED_IDS = ['Football', 'Cricket', 'Rugby union'];
const sharedIds = (sport) => SHARED_IDS.includes(sport);

function teamMatcher(rule) {
    const person = require('./textFold.mts').personKey;
    const wanted = person(rule.match);
    const byName = (c) => [c?.name, ...(c?.aliases || [])].some(a => typeof a === 'string' && person(a) === wanted);
    // (Codex R2 high) only an id a client chose: an inferred one ('migrated') is kept beside the name, which still books
    const id = typeof rule.espn_id === 'string' && rule.espn_id && rule.espn_source === 'chosen' ? rule.espn_id : null;
    if (!id) return (c) => byName(c);
    const shared = sharedIds(rule.sport);
    return (c, g) => (typeof g?.id === 'string' && g.id.startsWith('espn:') && c?.id !== undefined && c?.id !== null && String(c.id) !== ''
        && (shared || g.league === rule.espn_league)
        ? String(c.id) === id : byName(c));
}

/**
 * 1.16.0 (SPEC Q2: a team rule covers its maker's followed competitions only, never all of them; Codex 1096 fix check,
 * high): the competitions a team rule books from now. A maker who follows none of the sport's competitions (the sport
 * stopped) gets none until they follow one again; a rule with no maker keeps every competition of its sport; follows
 * that cannot be read give none this pass (never every competition).
 */
function teamLeagues(rule) {
    const offered = require('./sportCatalog').sport(rule.sport)?.leagues || [];
    if (rule.created_by === null || rule.created_by === undefined) return offered;
    try {
        const mine = require('./sportPagePrefs').follows(rule.created_by).sports.find(s => s.sport === rule.sport)?.leagues || [];
        return mine.filter(l => offered.includes(l));
    } catch (e) { return []; }
}

async function teamCandidates(rule, now, { games = null, events = null, only = null } = {}) {
    // (1097 fix check, high) one game asked for by id (gameCandidates) is that game, whatever its asker follows
    const leagues = only ? [] : teamLeagues(rule);
    if (!only && !leagues.length) return [];
    const dashboard = require('./sportsDashboard');
    const isTeam = teamMatcher(rule);
    const catalogue = games || (only ? [] : dashboard.store().catalog());
    const mine = only ? catalogue.filter(g => g.start > now - 12 * 3600 * 1000)
        : catalogue.filter(g => leagues.includes(g.league) && g.start > now - 12 * 3600 * 1000 && (g.competitors || []).some(c => isTeam(c, g)));
    if (!mine.length) return [];
    const airings = events || (await require('./sportsEvents').eventsFor({ hours: SPORT_HOURS, now })).events;
    // Codex review of #296 (high): the nickname join sees the whole catalogue's teams, not only this team's games
    const joined = dashboard.matchBroadcasts(mine, airings, undefined, undefined, undefined, catalogue);
    const out = [];
    for (const g of only ? mine.filter(x => x.id === only) : mine) {
        // 1.6.1 (A6, Codex fix check on 1045): a game the collector says is cancelled or postponed is never scheduled
        // or moved by a rule, whatever an older guide listing still says (a finished one still records a later airing:
        // a delayed broadcast)
        if (calledOff(g.id)) continue;
        // 0417 (0416 Codex round 2, high): each channel by its own airing (C-I merges overlapping broadcasts into one
        // event, its bounds the widest): the best channel whose own airing is still to start, on that airing's times.
        const airingsOf = (e) => (e.channels || []).map(ch => ({ e, ch, start: Number.isFinite(ch.start) ? ch.start : e.start,
            end: Number.isFinite(ch.end) ? ch.end : e.end }));
        const pick = (joined.get(g.id) || []).flatMap(airingsOf).filter(a => a.start > now)
            .sort((a, b) => Math.abs(a.start - g.start) - Math.abs(b.start - g.start))[0];
        if (!pick) continue;
        const { e: on, ch } = pick;
        out.push({ identity: `game:${g.id}`, gameId: g.id, league: g.league || null, title: on.title, titles: [on.title, g.title], anyChannel: false, start: pick.start, end: pick.end,
            sourceId: ch.sourceId, channelId: bareChannelId(ch.id), stableId: ch.stableId || null,
            channelName: ch.name, channelLogo: ch.logo || null, description: null });
    }
    return out;
}

/**
 * 0416 (0415 Codex round 1, high): a team rule's game is its schedule by the game's identity alone (the hit), never by
 * title (two leagues' "Collingwood v Carlton" are two games): the schedule its hit names is the game's, cancelled by the
 * viewer or not; moved with the game when it is pending on the same channel, else (a different channel) cancelled and
 * made again. -> { pairs: Map(candidate -> schedule), declined: Map(candidate -> Set(schedule id)) } as pairInstances.
 */
async function pairGames(rule, candidates, priorHit) {
    const pairs = new Map(), declined = new Map();
    for (const c of candidates) {
        const prior = priorHit.get(rule.id, c.identity);
        const s = prior && scheduledDb.getById(prior.schedule_id);
        if (!s || providerOff(c.sourceId)) continue; // its new channel's provider disabled since this pass read it: nothing to move to
        if (['scheduled', 'waiting'].includes(s.status) && s.rule_id === rule.id && !sameChannel(c, s) && !providerOff(s.source_id)) {
            // #377: made again below, or by a later pass should the game be called off before that: no viewer cancelled it, so
            // every rule's hit on it goes with it, in one transaction (a team rule may share a one-game rule's booking)
            if (require('./recordingEngine').cancelOffBooking(s.id, rule.id, 'game moved to another channel')) {
                declined.set(c, new Set([s.id]));
                continue;
            }
            pairs.set(c, scheduledDb.getById(s.id) || s); // started or being cancelled since it was read: left as it is
            continue;
        }
        pairs.set(c, s);
    }
    return { pairs, declined };
}

/** Series: the title's airings on its channel, through the channel's guide id. */
function seriesCandidates(rule, now) {
    const sportsEvents = require('./sportsEvents');
    const channel = sportsEvents.visibleChannels(db()).find(c => c.sourceId === rule.source_id &&
        (rule.channel_stable_id ? c.stableId === rule.channel_stable_id : c.id === rule.channel_item_id));
    if (!channel || !channel.tvgId) return [];
    const rows = db().prepare(`SELECT title, description, start_time, end_time, flags, data FROM epg_live
        WHERE channel_id = ? AND start_time > ? AND start_time < ? AND lower(trim(title)) = ? ORDER BY start_time ASC`)
        .all(channel.tvgId, now, now + SERIES_DAYS * 24 * 3600 * 1000, fold(rule.match));
    const out = [];
    for (const r of rows) {
        if (rule.new_only === 1 && (r.flags & PREVIOUSLY_SHOWN)) continue;
        let data = {};
        try { data = JSON.parse(r.data || '{}') || {}; } catch (e) { data = {}; }
        const episode = fold(data.ep) || fold(data.sub);
        const identity = episode
            ? `ep:${fold(rule.match)}|${episode}`
            : `air:${channel.sourceId}:${channel.stableId || channel.id}|${Math.round(r.start_time / NEAR_MS)}`;
        out.push({ identity, episode: Boolean(episode), title: r.title, start: r.start_time, end: r.end_time, sourceId: channel.sourceId,
            channelId: String(channel.id), stableId: channel.stableId || null, channelName: channel.name, channelLogo: channel.logo || null, description: r.description || null });
    }
    return out;
}

// Schedules a candidate may already be: not cancelled, or cancelled but made by a rule (what the
// viewer cancelled must not come back - from any rule).
const SCHEDULE_COLUMNS = 'id, source_id, channel_item_id, channel_stable_id, title, program_start, program_end, status, rule_id, sport_game_id';
const LIVE_OR_RULE = `(status <> 'cancelled' OR rule_id IS NOT NULL)`;

/**
 * R5-F3: a schedule is on a candidate's channel by the channel's stable identity when it has one
 * (a playlist reorder changes the position, not the channel); only a schedule without one falls
 * back to its stored position.
 */
// D-88: a disabled provider's channels are only out of the lists. What is booked on one stays as it is (the guide no longer
// says anything about it: it has not moved to the channel that is still listed), and nothing new is booked there.
const providerOff = (sourceId) => require('./channelNumbers.mts').disabledProviders(db()).includes(Number(sourceId));
const sameChannel = (c, s) => s.source_id === c.sourceId &&
    (s.channel_stable_id ? s.channel_stable_id === c.stableId : String(s.channel_item_id) === c.channelId);

/**
 * A schedule (not cancelled, unless a rule made it) of the same programme within 15 minutes on the
 * same channel. Series airings with an episode key; Sport events and other airings go through pairInstances().
 */
function alreadyScheduled(c, taken = new Set()) {
    const near = db().prepare(`SELECT ${SCHEDULE_COLUMNS} FROM scheduled_recordings
        WHERE ${LIVE_OR_RULE} AND program_start BETWEEN ? AND ?`).all(c.start - NEAR_MS, c.start + NEAR_MS);
    const titles = new Set((c.titles || [c.title]).map(fold));
    return near.find(s => !taken.has(s.id) && titles.has(fold(s.title)) &&
        (c.anyChannel || sameChannel(c, s))) || null;
}

/**
 * F4 (0245; DVR-3), F4 policy (0259, Mark 25 Oct): which existing schedule, if any, each candidate of
 * this evaluation is. The guide gives no lasting id (a Sport event's id changes with its time; a
 * series airing without episode data is known only by its time), so it is decided by the instances:
 *
 *   1. Present: a schedule of the same title (and, for series, the same channel) within 15 minutes
 *      of a candidate is that candidate - it is still in the guide where it was.
 *   2. Moved: a schedule that has not begun (pending, or cancelled by the viewer), starts within
 *      `horizonMs` (what the guide shows: absence beyond it proves nothing) and is not present, is
 *      the same programme as a same-title candidate that has no schedule, at most `maxMoveMs`
 *      away, nearest first, one to one. A pending one follows it.
 *      Ambiguity: a CANCELLED schedule holds only when its pairing is unambiguous - one vanished
 *      schedule and one candidate between them. With several, the candidates it might be are
 *      recorded instead (a recording too many costs a cancel; one missed cannot be undone).
 *   3. Anything else is new: another match of the same teams beside a scheduled one is recorded.
 *
 * A schedule whose time has come or that is already recording (D4) never takes a successor, and a
 * `reserved` one (R5-F2: an episode's, while that episode is in the guide) is never anyone else's.
 * Returns { pairs: Map(candidate -> schedule), declined: Map(candidate -> Set(schedule id)) }, where
 * declined holds the cancelled schedules a candidate might have been but was not paired with as
 * unsure (R5-F1: a hit left by an earlier, clear pairing with one of them does not hold it back).
 */
const MOVABLE = ['scheduled', 'waiting', 'cancelled'];

function pairInstances(candidates, now, { horizonMs, maxMoveMs = Infinity, sameGroup = () => true, reserved = new Set() }) {
    const pairs = new Map(), declined = new Map();
    if (candidates.length === 0) return { pairs, declined };
    const olds = db().prepare(`SELECT ${SCHEDULE_COLUMNS} FROM scheduled_recordings
        WHERE ${LIVE_OR_RULE} AND program_end > ?`).all(now - NEAR_MS).filter(o => !reserved.has(o.id));
    const titlesOf = (c) => new Set((c.titles || [c.title]).map(fold));
    const used = new Set();
    // 1. Present. 1.6.1 (Codex check of the [W] split): first on the schedule's own channel, so two same-title airings at
    // one time (a senior game and its "[W]" twin, merged into one event before 1.6.1) each keep their own schedule; then
    // on any channel only where one candidate alone could be that schedule (an ambiguous one is left to step 2).
    const present = (c, o) => !used.has(o.id) && sameGroup(c, o) && titlesOf(c).has(fold(o.title)) && Math.abs(o.program_start - c.start) <= NEAR_MS;
    // Its own channel goes by the stable id when the schedule has one: line numbers drift between refreshes.
    const onItsChannel = (c, o) => sameChannel(c, o);
    for (const c of candidates) {
        const s = olds.find(o => present(c, o) && onItsChannel(c, o));
        if (s) { pairs.set(c, s); used.add(s.id); }
    }
    for (const c of candidates) {
        if (pairs.has(c)) continue;
        const s = olds.find(o => present(c, o));
        if (s && candidates.filter(x => !pairs.has(x) && present(x, s)).length === 1) { pairs.set(c, s); used.add(s.id); }
    }
    // 2. Moved. D4 (0254): only a schedule that has not begun can be a moved one.
    const vanished = olds.filter(o => !used.has(o.id) && MOVABLE.includes(o.status)
        && o.program_start > now && o.program_start < now + horizonMs);
    const options = [];
    for (const c of candidates) {
        if (pairs.has(c)) continue;
        const titles = titlesOf(c);
        for (const o of vanished) {
            const gap = Math.abs(o.program_start - c.start);
            if (gap <= maxMoveMs && sameGroup(c, o) && titles.has(fold(o.title))) options.push({ c, o, gap });
        }
    }
    // Unambiguous: the only option of its candidate and of its schedule.
    const perC = new Map(), perO = new Map();
    for (const x of options) {
        perC.set(x.c, (perC.get(x.c) || 0) + 1);
        perO.set(x.o.id, (perO.get(x.o.id) || 0) + 1);
    }
    const sole = (x) => perC.get(x.c) === 1 && perO.get(x.o.id) === 1;
    options.sort((a, b) => a.gap - b.gap);
    for (const x of options) {
        if (pairs.has(x.c) || used.has(x.o.id)) continue;
        if (x.o.status === 'cancelled' && !sole(x)) { // 0259: unsure, so it is recorded
            if (!declined.has(x.c)) declined.set(x.c, new Set());
            declined.get(x.c).add(x.o.id);
            continue;
        }
        pairs.set(x.c, x.o);
        used.add(x.o.id);
    }
    return { pairs, declined };
}

/** Sport: any channel, within the 72 hours the guide shows, a move of any size inside them. */
const pairEvents = (candidates, now) => pairInstances(candidates, now, { horizonMs: SPORT_HOURS * 3600 * 1000 });

/**
 * Which schedule each series airing WITH episode data already is, decided before anything is
 * matched by time (Codex reviews of 0260, 0263, 0265). An episode is that episode wherever the
 * guide moves it, and a schedule belongs to one episode only:
 *   1. the schedule its hit names (this rule's, not yet begun) is the episode's - taken by the airing
 *      of it at that schedule's time if there is one (a repeat elsewhere never takes it), else by its
 *      first airing, which a pending schedule then follows. Should two episodes' hits name one
 *      schedule, an episode with an airing at its time has it first;
 *   2. an episode with no such schedule: its first airing is the one present within 15 minutes of
 *      it, if any - never a schedule another episode's hit names, whether that episode is in the
 *      guide or not. Repeats are never matched by time.
 * Returns { resolved: Map(candidate -> schedule), taken: Set(schedule id), ownerOf: Map(schedule id
 * -> identity), namedBy: Map(schedule id -> Set(identity)) }. ownerOf: whose each resolved schedule
 * is; namedBy: which episodes' hits name each schedule. A hit naming a schedule that another episode
 * holds now, or whose hit names it too (an older build), does not hold its episode back, and a new
 * schedule for an episode is never one of another's (0269); once an episode holds a schedule, the
 * other hits on it are removed (0272). What is taken is never an unidentified airing's (R5-F2).
 */
function resolveEpisodes(ruleId, candidates, now) {
    const resolved = new Map(), taken = new Set(), ownerOf = new Map();
    const scheduleOf = db().prepare(`SELECT ${SCHEDULE_COLUMNS} FROM scheduled_recordings
        WHERE id = ? AND rule_id = ? AND status IN ('scheduled', 'waiting', 'cancelled') AND program_start > ?`);
    // Every schedule an episode's hit names, in the guide or not: never another episode's by time.
    const named = db().prepare(`SELECT identity, schedule_id FROM recording_rule_hits
        WHERE rule_id = ? AND identity LIKE 'ep:%' AND schedule_id IS NOT NULL`).all(ruleId);
    const hitOf = new Map(named.map(h => [h.identity, h.schedule_id]));
    const namedBy = new Map();
    for (const h of named) {
        if (!namedBy.has(h.schedule_id)) namedBy.set(h.schedule_id, new Set());
        namedBy.get(h.schedule_id).add(h.identity);
    }
    const episodes = candidates.filter(c => c.episode);
    const claims = [];
    for (const identity of new Set(episodes.map(c => c.identity))) {
        const id = hitOf.get(identity);
        const s = id !== undefined ? scheduleOf.get(id, ruleId, now) : null;
        if (!s) continue;
        const airings = episodes.filter(c => c.identity === identity);
        const at = airings.find(c => Math.abs(s.program_start - c.start) <= NEAR_MS);
        claims.push({ identity, s, owner: at || airings[0], present: Boolean(at) });
    }
    claims.sort((x, y) => Number(y.present) - Number(x.present));
    for (const { identity, s, owner } of claims) {
        if (taken.has(s.id)) continue;
        resolved.set(owner, s);
        taken.add(s.id);
        ownerOf.set(s.id, identity);
    }
    const settled = new Set([...resolved.keys()].map(c => c.identity));
    for (const c of episodes) {
        if (settled.has(c.identity)) continue;
        settled.add(c.identity); // its first airing only
        const others = new Set(named.filter(h => h.identity !== c.identity).map(h => h.schedule_id));
        const s = alreadyScheduled(c, new Set([...taken, ...others]));
        if (s) { resolved.set(c, s); taken.add(s.id); ownerOf.set(s.id, c.identity); }
    }
    // Codex review of 0271: a schedule an episode holds is that episode's from now on - another
    // episode's hit on it (left by an older build) goes, so the owner's repeats stay skipped after
    // the schedule has run or its time has passed, and the other episode is recorded when it airs.
    const drop = db().prepare(`DELETE FROM recording_rule_hits WHERE rule_id = ? AND schedule_id = ? AND identity LIKE 'ep:%' AND identity <> ?`);
    for (const [id, identity] of ownerOf) {
        if (drop.run(ruleId, id, identity).changes) namedBy.set(id, new Set([identity]));
    }
    return { resolved, taken, ownerOf, namedBy };
}

/** 0259: series airings without episode data: on the rule's (stable) channel, a move of at most SERIES_MOVE_MS. */
const pairAirings = (candidates, now, reserved) => pairInstances(candidates.filter(c => !c.episode), now, {
    horizonMs: SERIES_DAYS * 24 * 3600 * 1000, maxMoveMs: SERIES_MOVE_MS, sameGroup: sameChannel, reserved
});

let running = null;
let lastRun = 0;

/**
 * Turn every enabled rule's candidates into schedules. Never throws; one rule's failure does not
 * stop the others. Returns [{ ruleId, scheduleId, title, start }] for what it scheduled.
 */
function evaluate({ now, fresh = false } = {}) {
    // 1.6.1 (A7, Codex fix check on 1045): a caller that has just changed a rule (made it, switched it on) waits for an
    // evaluation that starts after its change; one already running read the rules before it.
    if (running && fresh) return running.catch(() => []).then(() => evaluate({ now }));
    if (running) return running;
    now = now ?? Date.now();
    running = (async () => {
        const made = [];
        let rules = [];
        try { restorePostponed(); } catch (e) { /* no table (a partial test db) */ }
        try { rules = db().prepare('SELECT * FROM recording_rules WHERE enabled = 1 ORDER BY id').all(); } catch (e) { return made; }
        // #234: a game rule is spent once its game is long over (or gone from the catalogue a week on): removed, its
        // recording kept (nothing pending is left by then). 1.4.3 item 19: a rule made from the team schedule, weeks
        // ahead of the catalogue, is kept until a day and a half after the start the schedule gave (never the week
        // from its making, which would drop it before the catalogue reaches its game).
        const catalog = new Map(require('./sportsDashboard').store().catalog().map(g => [g.id, g]));
        for (const r of rules.filter(x => x.kind === 'game')) {
            notePostponed(r, now); // #377: before the check, so a postponed game's rule waits for its new date
            if (gameRuleSpent(r, catalog.get(r.game_id), now)) {
                db().prepare('DELETE FROM recording_rule_hits WHERE rule_id = ?').run(r.id);
                dropRule(r);
                console.log(`[Rules] Rule #${r.id} (one game, "${r.match}") is spent: removed`);
            }
        }
        rules = rules.filter(r => r.kind !== 'game' || db().prepare('SELECT 1 FROM recording_rules WHERE id = ?').get(r.id));
        const engine = require('./recordingEngine');
        // A hit names the schedule that last acted for its identity (R5-F1: a new one replaces a declined one).
        const hitStmt = db().prepare(`INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (rule_id, identity) DO UPDATE SET schedule_id = excluded.schedule_id`);
        const hit = (ruleId, identity, scheduleId) => hitStmt.run(ruleId, identity, scheduleId, Date.now());
        const priorHit = db().prepare('SELECT schedule_id FROM recording_rule_hits WHERE rule_id = ? AND identity = ?');
        for (const rule of rules) {
            if (rule.kind === 'game' || rule.kind === 'team') releasePostponed(rule, now);
            // Codex round 2 on 1.4.3 (medium): the collector says the game is postponed or cancelled: what this rule
            // scheduled and has not started is cancelled (never a viewer's, never a recording under way), and left no
            // longer the rule's with its hits cleared, so a confirmed new slot is scheduled afresh once the game is on again
            if (rule.kind === 'game' && OFF.includes(gameStateOf(rule.game_id))) {
                cancelOffGame(rule);
                continue;
            }
            let candidates = [];
            try {
                candidates = rule.kind === 'sport' ? await sportCandidates(rule, now) : rule.kind === 'team' ? await teamCandidates(rule, now)
                    : rule.kind === 'game' ? await gameCandidates(rule, now) : seriesCandidates(rule, now);
            } catch (err) {
                console.warn(`[Rules] Rule #${rule.id} could not be evaluated: ${err.message}`);
                continue;
            }
            // An airing of a provider disabled since the lists were read neither pairs with a booking nor moves it.
            candidates = candidates.filter(c => !providerOff(c.sourceId));
            // Episodes first (their identity), then everything else by instance (pairInstances).
            const episodes = rule.kind === 'series' ? resolveEpisodes(rule.id, candidates, now) : { resolved: new Map(), taken: new Set(), ownerOf: new Map(), namedBy: new Map() };
            const byEvent = rule.kind === 'sport' || rule.kind === 'team' || rule.kind === 'game';
            // 1.16.0 (Codex 1096 fix check, high): a rule switched off or removed while this pass awaited its reads makes
            // no schedule from them. (1097 fix check, high) checked before pairing, which can cancel a booking to make it
            // again on another channel; and a team rule books only from the competitions its maker follows now
            // (1098 fix check, high) and a rule whose maker changed meanwhile is left to the next pass (its candidates
            // came from the former maker's competitions)
            // (1099 fix check, high) checked again right before each new schedule, and (1100 fix check, high) inside the
            // engine's write transaction, after its settings await: a rule no longer eligible finds and writes nothing
            const eligible = (c = null) => {
                const live = db().prepare('SELECT enabled, created_by FROM recording_rules WHERE id = ?').get(rule.id);
                if (!live || live.enabled !== 1 || (live.created_by ?? null) !== (rule.created_by ?? null)) return false;
                if (c && providerOff(c.sourceId)) return false; // disabled since this pass read the channels
                if (c && c.gameId && calledOff(c.gameId)) return false; // #377: heard since this pass read the game
                return !(c && rule.kind === 'team' && c.league && !teamLeagues(rule).includes(c.league));
            };
            if (!eligible()) continue;
            if (rule.kind === 'team') {
                const now2 = teamLeagues(rule);
                candidates = candidates.filter(c => !c.league || now2.includes(c.league));
            }
            const { pairs: events, declined } = rule.kind === 'team' || rule.kind === 'game' ? await pairGames(rule, candidates, priorHit)
                : byEvent ? pairEvents(candidates, now) : pairAirings(candidates, now, episodes.taken);
            const paired = (c) => (byEvent || !c.episode);
            if (!eligible()) continue;
            for (const c of candidates) {
                // D3 (0253): an existing schedule is reconciled first, so a correction back to a time
                // seen before (A -> B -> A, its identity already a hit) still moves it; the hit only
                // stops a second schedule being made.
                const existing = paired(c) ? events.get(c) || null : episodes.resolved.get(c) || null;
                if (existing) {
                    // #377: cancelled since this pass paired it, its game being off (cancelOffBooking): no hit, so the new date is booked
                    if (c.gameId && existing.rule_id && existing.status !== 'cancelled') {
                        const live = scheduledDb.getById(existing.id);
                        if (!live || (live.status === 'cancelled' && !live.rule_id)) continue;
                    }
                    // F4: a moved programme's pending schedule follows it (the viewer's cancel just holds).
                    // #329 (Codex round 1, high): only this rule's own schedule: one it found already set (a viewer's, or
                    // another rule's, by game or programme) is never changed by it.
                    const own = existing.rule_id === rule.id;
                    if (own && ['scheduled', 'waiting'].includes(existing.status) && !existing.cancelling && !providerOff(existing.source_id) && !providerOff(c.sourceId)
                        && Math.abs(existing.program_start - c.start) > NEAR_MS) {
                        // #347 (Codex sign-off): one game, one active schedule per airing, as every other path: never moved onto
                        // an airing another active schedule of its game overlaps (it stays where it is, still this rule's)
                        const game = existing.sport_game_id || c.gameId || null;
                        const taken = game ? scheduledDb.findActiveByGame(game, c.start, c.end, existing.id) : null;
                        if (taken) {
                            console.log(`[Rules] Rule #${rule.id}: "${c.title}" moved in the guide onto an airing schedule #${taken.id} records; schedule #${existing.id} stays`);
                        } else {
                            // the new programme's own guide slot: an end the guide moved for the old one does not go with it
                            db().prepare(`UPDATE scheduled_recordings SET program_start = ?, program_end = ?, program_end_original = NULL
                                WHERE id = ? AND status IN ('scheduled', 'waiting')`).run(c.start, c.end, existing.id);
                            console.log(`[Rules] Rule #${rule.id}: "${c.title}" moved in the guide; schedule #${existing.id} follows it`);
                        }
                    }
                    // #217: a team rule's schedule records until its game ends (an older one is linked now)
                    if (own && c.gameId && !existing.sport_game_id && ['scheduled', 'waiting', 'recording'].includes(existing.status)) {
                        db().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ? AND sport_game_id IS NULL').run(c.gameId, existing.id);
                        require('./recordingRows').saveGameTeams(c.gameId); // Codex fix check on 1.4.3 (high)
                    }
                    hit(rule.id, c.identity, existing.id);
                    continue;
                }
                // R5-F1: a hit holds unless it names a cancelled schedule this pairing found unsure for c,
                // or (Codex review of 0265) a schedule another episode holds now - then c is recorded
                // and its hit names its own schedule.
                const prior = priorHit.get(rule.id, c.identity);
                // Whose a schedule is: its owner in this evaluation if it has one (Codex review of 0269:
                // that outranks an older shared hit, for the owner's repeats too); else any episode
                // other than c whose hit names it.
                const another = (id) => (episodes.ownerOf.has(id) ? episodes.ownerOf.get(id) !== c.identity
                    : [...(episodes.namedBy.get(id) || [])].some(i => i !== c.identity));
                const othersNow = c.episode && prior && another(prior.schedule_id);
                if (prior && !(declined.get(c)?.has(prior.schedule_id)) && !othersNow) continue;
                // 0269: an episode's new schedule is never the one another episode has in that slot.
                const exclude = c.episode ? new Set([...episodes.ownerOf.keys(), ...episodes.namedBy.keys()].filter(another)) : null;
                if (!eligible(c)) continue;
                try {
                    const schedule = await engine.scheduleFromProgram({
                        sourceId: c.sourceId, channelItemId: c.channelId, channelName: c.channelName, channelLogo: c.channelLogo,
                        title: c.title, description: c.description, programStart: c.start, programEnd: c.end,
                        preBufferMin: rule.pre_buffer_min ?? undefined, postBufferMin: rule.post_buffer_min ?? undefined,
                        createdBy: rule.created_by, exclude, gameId: c.gameId || null, guard: () => eligible(c), ruleId: rule.id
                    });
                    if (schedule.refused) continue;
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
                    made.push({ ruleId: rule.id, scheduleId: schedule.id, title: c.title, start: c.start });
                    console.log(`[Rules] Rule #${rule.id} scheduled "${c.title}" (${c.channelName}) #${schedule.id}`);
                } catch (err) {
                    console.warn(`[Rules] Rule #${rule.id} could not schedule "${c.title}": ${err.message}`);
                }
            }
        }
        lastRun = Date.now();
        return made;
    })().finally(() => { running = null; });
    return running;
}

/** recordingEngine's tick: at most every 15 minutes (a guide sync calls evaluate() itself). */
function evaluateIfDue(now = Date.now()) {
    if (now - lastRun < EVALUATE_EVERY_MS) return null;
    lastRun = now;
    return evaluate({ now });
}

// #409: an account that stops following a sport or competition has its team rules' pending bookings there cancelled
try { require('./sportPagePrefs').onStopped(followsStopped); } catch (e) { /* no follows here (a worker, a sandbox) */ }
// #377: a game the collector says is postponed or cancelled is acted on then, not only at the recorder's next tick
// (its booking cancelled then), and one on again is booked at once: its airing may start before the next 15-minute pass
try {
    require('./sportsDashboard').onOff(({ resumed, appeared = [] } = {}) => {
        // a postponed game whose old date was pruned comes back as a new one: the rule's own mark says it is on again
        if (appeared.length) {
            const waiting = db().prepare("SELECT game_id FROM recording_rules WHERE enabled = 1 AND kind = 'game' AND postponed_at IS NOT NULL").all();
            const ids = new Set(appeared);
            if (waiting.some(r => ids.has(r.game_id))) resumed = true;
        }
        checkOffGames();
        if (resumed) evaluate({ fresh: true }).catch(err => console.warn('[Rules] a game on again was not looked at:', err.message));
    });
} catch (e) { /* no collector here (a sandbox) */ }

module.exports = { followsStopped, checkOffGames, offBooking, teamMatcher, sharedIds, _pairEvents: (c, now) => pairEvents(c, now), _pairGames: (rule, c) => pairGames(rule, c, db().prepare('SELECT schedule_id FROM recording_rule_hits WHERE rule_id = ? AND identity = ?')), list, get, gameRules, gameClosed, gameRuleSpent, gameIdOf, create, update, remove, validate, evaluate, evaluateIfDue, teamCandidates, gameCandidates, minutes, KINDS, NEAR_MS };
