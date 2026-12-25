/** Which booking an airing already has, and which it takes the place of (recordingRules.mts). */
import { disabledProviders } from './channelNumbers.mts';
import { scheduled as scheduledDb, JOINED, NO_ROOM } from '../db/recordingsDb.mts';
import { onNewChannel } from './providerPromotion.mts';
import type { Flag } from '../db/types.mts';
import { SPORT_HOURS, SERIES_DAYS, NEAR_MS, SERIES_MOVE_MS, db, fold, notOfGame, gameIdOfAiring } from './ruleShared.mts';
import type { Rule, AiringCandidate, OldSchedule, Pairing, PairOptions, PairOption, Episodes, PriorHit } from './ruleShared.mts';

/** The schedule a rule's hit on an identity names. */
export const priorHits = (): PriorHit => db().prepare<[number, string], { schedule_id: number }>('SELECT schedule_id FROM recording_rule_hits WHERE rule_id = ? AND identity = ?');

/**
 * 0416 (0415 Codex round 1, high): a team rule's game is its schedule by the game's identity alone (the hit), never by
 * title (two leagues' "Collingwood v Carlton" are two games): the schedule its hit names is the game's, cancelled by the
 * viewer or not; moved with the game when it is pending on the same channel, else (a different channel) made again there
 * in its place (`replaces`). One a viewer chose or changed is never given up for that: the rule lets go of it (`leaves`)
 * and books the new listing too. Nor does a rule wait on another's booking, at a time the game is no longer played, that
 * nobody will move: a viewer's choice, or a rule that is off. -> { pairs: Map(candidate -> schedule), declined: Map(candidate -> Set(schedule id)) } as pairInstances.
 */
export async function pairGames(rule: Rule, candidates: AiringCandidate[], priorHit: PriorHit): Promise<Pairing> {
    const pairs: Pairing['pairs'] = new Map(), declined: Pairing['declined'] = new Map(), replaces = new Map<AiringCandidate, number>(), leaves = new Map<AiringCandidate, number>();
    const isOn = db().prepare<[number | null], { enabled: Flag }>('SELECT enabled FROM recording_rules WHERE id = ?');
    for (const c of candidates) {
        const prior = priorHit.get(rule.id, c.identity);
        const s = prior && scheduledDb.getById(prior.schedule_id);
        if (s && (c.joins ? scheduledDb.ranOutOfRoom(s.id) : scheduledDb.isJoin(s.id))) continue; // what was on air then is not this showing, nor what is on now what the server ended for lack of space (evaluate)
        if (!s || notListed(c.sourceId)) continue; // its new channel's provider disabled since this pass read it: nothing to move to
        const pending = ['scheduled', 'waiting'].includes(s.status);
        if (pending && s.rule_id === rule.id && !sameChannel(c, s) && !providerOff(s.source_id) && !c.listed?.(s)) {
            // #377: no viewer cancelled it, so every rule's hit on it goes with it (a team rule may share a one-game rule's booking)
            declined.set(c, new Set([s.id]));
            (scheduledDb.isKept(s.id) ? leaves : replaces).set(c, s.id);
            continue;
        }
        if (pending && s.rule_id !== rule.id && (scheduledDb.isKept(s.id) || isOn.get(s.rule_id)?.enabled !== 1) && notOfGame(c.gameId!, s.program_start, s.program_end_original ?? s.program_end)) {
            declined.set(c, new Set([s.id]));
            continue;
        }
        pairs.set(c, s);
    }
    return { pairs, declined, replaces, leaves };
}

/**
 * A keyword rule's candidates: a game by its identity (pairGames), its first time and every other listing by the instance
 * (pairEvents): a booking or a cancel made before games had identities here is still that game's. Never a schedule the
 * hit of another of these games names, nor one of another game, whether or not the fixtures or the guide still have that
 * one: an answer may leave it out. The same game under a new ESPN id is a game of its own: recorded twice, never lost
 * (Codex on 4.4.0, round 2). A listing of no known game is such a booking's only in its own slot, or over it on its channel
 * (the guide has rewritten it).
 */
export async function pairSport(rule: Rule, candidates: AiringCandidate[], now: number, priorHit: PriorHit): Promise<Pairing> {
    const games = await pairGames(rule, candidates.filter(c => c.gameId), priorHit);
    const ahead = new Set(candidates.filter(c => c.gameId).map(c => c.identity));
    const hits = db().prepare<[number], { identity: string; schedule_id: number }>("SELECT identity, schedule_id FROM recording_rule_hits WHERE rule_id = ? AND identity LIKE 'game:%' AND schedule_id IS NOT NULL").all(rule.id);
    const gameOf = new Map(hits.map(h => [h.schedule_id, h.identity.slice(5)]));
    const rest = candidates.filter(c => !(c.gameId && priorHit.get(rule.id, c.identity)));
    const sameGame = (c: AiringCandidate, o: OldSchedule): boolean => {
        const its = o.sport_game_id || o.fixture_id || gameOf.get(o.id);
        return !its || (gameIdOfAiring(c) ? its === gameIdOfAiring(c) : Math.abs(o.program_start - c.start) <= NEAR_MS
            || (sameChannel(c, o) && c.start < o.program_end && c.end > o.program_start));
    };
    const events = pairEvents(rest, now, new Set(hits.filter(h => ahead.has(h.identity)).map(h => h.schedule_id)), sameGame);
    return { pairs: new Map([...games.pairs, ...events.pairs]), declined: new Map([...games.declined, ...events.declined]), replaces: games.replaces!, leaves: games.leaves! };
}

// Schedules a candidate may already be: not cancelled, or cancelled but made by a rule (what the
// viewer cancelled must not come back - from any rule).
const SCHEDULE_COLUMNS = `id, source_id, channel_item_id, channel_stable_id, title, program_start, program_end, status, rule_id, sport_game_id, (SELECT game_id FROM schedule_fixture f WHERE f.schedule_id = s.id) AS fixture_id, ${JOINED} AS joined, ${NO_ROOM} AS no_room`;
// #644: never one of a programme without a title, whatever a rule's own is called.
const LIVE_OR_RULE = `((status <> 'cancelled' OR rule_id IS NOT NULL) AND s.id NOT IN (SELECT schedule_id FROM schedule_untitled))`;

// D-88: a disabled provider's channels are only out of the lists. What is booked on one stays as it is (the guide no longer
// says anything about it: it has not moved to the channel that is still listed), and nothing new is booked there.
export const providerOff = (sourceId: number | null | undefined): boolean => disabledProviders(db()).includes(Number(sourceId));
// Nor is anything new booked on a backup: only the primary's channels are in the lists, and a pass that read them before the backups changed
// places would put what has just moved back on the old one.
export const notListed = (sourceId: number | null | undefined): boolean => providerOff(sourceId)
    || !!db().prepare(`SELECT 1 FROM app_sources WHERE id = ? AND json_extract(data, '$.role') = 'backup'`).get(Number(sourceId));

/**
 * R5-F3: a schedule is on a candidate's channel by the channel's stable identity when it has one
 * (a playlist reorder changes the position, not the channel); only a schedule without one falls
 * back to its stored position.
 */
const sameChannel = (c: AiringCandidate, s: OldSchedule): boolean => s.source_id === c.sourceId &&
    (s.channel_stable_id ? s.channel_stable_id === c.stableId : String(s.channel_item_id) === c.channelId);

/**
 * One recorded on the old provider's channel before its own moved to a new primary (onNewChannel) is the airing in the
 * new guide it was on together with for more than half of the shorter one: the next short episode also starts within
 * 15 minutes. (Another episode's schedule is never looked at: resolveEpisodes.)
 */
const onTogether = (c: AiringCandidate, s: OldSchedule): boolean =>
    Math.min(c.end, s.program_end) - Math.max(c.start, s.program_start) > Math.min(c.end - c.start, s.program_end - s.program_start) / 2;

/**
 * A schedule (not cancelled, unless a rule made it) of the same programme within 15 minutes on the
 * same channel. Series airings with an episode key; Sport events and other airings go through pairInstances().
 */
function alreadyScheduled(c: AiringCandidate, taken: Set<number> = new Set()): OldSchedule | null {
    const near = db().prepare<number[], OldSchedule>(`SELECT ${SCHEDULE_COLUMNS} FROM scheduled_recordings s
        WHERE ${LIVE_OR_RULE} AND program_start BETWEEN ? AND ?`).all(c.start - NEAR_MS, c.start + NEAR_MS);
    const titles = new Set((c.titles || [c.title]).map(fold));
    return near.find(s => !taken.has(s.id) && !s.joined && titles.has(fold(s.title)) &&
        (c.anyChannel || sameChannel(c, s) || (sameChannel(c, onNewChannel(s)) && onTogether(c, s)))) || null;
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
const PENDING = ['scheduled', 'waiting'];
const MOVABLE = ['scheduled', 'waiting', 'cancelled'];

function pairInstances(candidates: AiringCandidate[], now: number, { horizonMs, maxMoveMs = Infinity, sameGroup = () => true, reserved = new Set() }: PairOptions): Pairing {
    const pairs: Pairing['pairs'] = new Map(), declined: Pairing['declined'] = new Map();
    if (candidates.length === 0) return { pairs, declined };
    const moved = new Set<number>(); // began before its channel moved to a new primary: that channel's (onTogether)
    const olds = db().prepare<number[], OldSchedule>(`SELECT ${SCHEDULE_COLUMNS} FROM scheduled_recordings s
        WHERE ${LIVE_OR_RULE} AND program_end > ?`).all(now - NEAR_MS).filter(o => !reserved.has(o.id))
        .map(o => { const there = onNewChannel(o); if (there !== o) moved.add(o.id); return there; });
    const titlesOf = (c: AiringCandidate): Set<string> => new Set((c.titles || [c.title]).map(fold));
    const used = new Set();
    // 1. Present. 1.6.1 (Codex check of the [W] split): first on the schedule's own channel, so two same-title airings at
    // one time (a senior game and its "[W]" twin, merged into one event before 1.6.1) each keep their own schedule; then
    // on any channel only where one candidate alone could be that schedule (an ambiguous one is left to step 2).
    const present = (c: AiringCandidate, o: OldSchedule): boolean => !used.has(o.id) && sameGroup(c, o) && !(o.joined && !c.joins) && titlesOf(c).has(fold(o.title)) && Math.abs(o.program_start - c.start) <= NEAR_MS && (!moved.has(o.id) || onTogether(c, o));
    // Its own channel goes by the stable id when the schedule has one: line numbers drift between refreshes.
    const onItsChannel = (c: AiringCandidate, o: OldSchedule): boolean => sameChannel(c, o);
    const later = candidates.filter(c => !c.joins); // one on air (ruleCandidates.onAir) comes after them, and only here: it is no booking's new time
    for (const c of later) {
        const s = olds.find(o => present(c, o) && onItsChannel(c, o));
        if (s) { pairs.set(c, s); used.add(s.id); }
    }
    for (const c of later) {
        if (pairs.has(c)) continue;
        const s = olds.find(o => present(c, o));
        if (s && later.filter(x => !pairs.has(x) && present(x, s)).length === 1) { pairs.set(c, s); used.add(s.id); }
    }
    // 2. Moved. D4 (0254): only a schedule that has not begun can be a moved one.
    const vanished = olds.filter(o => !used.has(o.id) && !o.joined && MOVABLE.includes(o.status)
        && o.program_start > now && o.program_start < now + horizonMs);
    const options: PairOption[] = [];
    for (const c of later) {
        if (pairs.has(c)) continue;
        const titles = titlesOf(c);
        for (const o of vanished) {
            const gap = Math.abs(o.program_start - c.start);
            if (gap <= maxMoveMs && sameGroup(c, o) && titles.has(fold(o.title))) options.push({ c, o, gap });
        }
    }
    // Unambiguous: the only option of its candidate and of its schedule.
    const perC: Map<AiringCandidate, number> = new Map(), perO: Map<number, number> = new Map();
    for (const x of options) {
        perC.set(x.c, (perC.get(x.c) || 0) + 1);
        perO.set(x.o.id, (perO.get(x.o.id) || 0) + 1);
    }
    const sole = (x: PairOption): boolean => perC.get(x.c) === 1 && perO.get(x.o.id) === 1;
    options.sort((a, b) => a.gap - b.gap);
    for (const x of options) {
        if (pairs.has(x.c) || used.has(x.o.id)) continue;
        if (x.o.status === 'cancelled' && !sole(x)) { // 0259: unsure, so it is recorded
            if (!declined.has(x.c)) declined.set(x.c, new Set());
            declined.get(x.c)!.add(x.o.id);
            continue;
        }
        pairs.set(x.c, x.o);
        used.add(x.o.id);
    }
    for (const c of candidates.filter(x => x.joins)) {
        // #598: not one still to come on another channel, nor what the server ended for lack of space
        const s = olds.find(o => present(c, o) && !o.no_room && (sameChannel(c, o) || !(PENDING.includes(o.status) && o.program_start > now)));
        if (s) { pairs.set(c, s); used.add(s.id); }
    }
    return { pairs, declined };
}

/** Sport: any channel, within the 72 hours the guide shows, a move of any size inside them. */
export const pairEvents = (candidates: AiringCandidate[], now: number, reserved: Set<number> = new Set(), sameGroup?: PairOptions['sameGroup']): Pairing =>
    pairInstances(candidates, now, { horizonMs: SPORT_HOURS * 3600 * 1000, reserved, ...(sameGroup ? { sameGroup } : {}) });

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
export function resolveEpisodes(ruleId: number, candidates: AiringCandidate[], now: number): Episodes {
    const resolved: Episodes['resolved'] = new Map(), taken: Episodes['taken'] = new Set(), ownerOf: Episodes['ownerOf'] = new Map();
    const scheduleOf = db().prepare<number[], OldSchedule>(`SELECT ${SCHEDULE_COLUMNS} FROM scheduled_recordings s
        WHERE id = ? AND rule_id = ? AND status IN ('scheduled', 'waiting', 'cancelled') AND program_start > ?`);
    // Every schedule an episode's hit names, in the guide or not: never another episode's by time.
    const named = db().prepare<[number], { identity: string; schedule_id: number }>(`SELECT identity, schedule_id FROM recording_rule_hits
        WHERE rule_id = ? AND identity LIKE 'ep:%' AND schedule_id IS NOT NULL`).all(ruleId);
    const hitOf = new Map(named.map(h => [h.identity, h.schedule_id]));
    const namedBy: Episodes['namedBy'] = new Map();
    for (const h of named) {
        if (!namedBy.has(h.schedule_id)) namedBy.set(h.schedule_id, new Set());
        namedBy.get(h.schedule_id)!.add(h.identity);
    }
    const episodes = candidates.filter(c => c.episode);
    const claims: { identity: string; s: OldSchedule; owner: AiringCandidate; present: boolean }[] = [];
    for (const identity of new Set(episodes.map(c => c.identity))) {
        const id = hitOf.get(identity);
        const s = id !== undefined ? scheduleOf.get(id, ruleId, now) : null;
        if (!s) continue;
        const airings = episodes.filter(c => c.identity === identity);
        const at = airings.find(c => Math.abs(s.program_start - c.start) <= NEAR_MS);
        claims.push({ identity, s, owner: (at || airings[0])!, present: Boolean(at) });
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
export const pairAirings = (candidates: AiringCandidate[], now: number, reserved: Set<number>): Pairing => pairInstances(candidates.filter(c => !c.episode), now, {
    horizonMs: SERIES_DAYS * 24 * 3600 * 1000, maxMoveMs: SERIES_MOVE_MS, sameGroup: sameChannel, reserved
});

/** A Test's day booked by a rule: its game, which its row does not have (gameOf). */
export const noteFixture = (scheduleId: number, c: AiringCandidate): void => {
    if (c.fixtureId) db().prepare('INSERT OR REPLACE INTO schedule_fixture (schedule_id, game_id) VALUES (?, ?)').run(scheduleId, c.fixtureId);
};
