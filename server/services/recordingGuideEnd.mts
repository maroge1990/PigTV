/**
 * R4 (Plan B1): a recording's end follows the guide (its start, for one booked by hand: recordingGuideStart.mts). A schedule's `program_end` was fixed when
 * it was made; sport overruns (extra time, rain, a red flag) then cut the end off. After each EPG
 * sync (and at start-up) every schedule that is scheduled, waiting or recording is matched to the
 * programme the guide now has in its slot, and its end moves to that programme's end:
 *
 *   - The same programme: the schedule's channel (its tvg-id, honouring an admin's EPG mapping),
 *     a start within MATCH_WINDOW_MS of the schedule's start, and the same title once case,
 *     punctuation and "Live"/"(Live)" are ignored. With no title match, a programme that starts
 *     within SAME_START_MS is taken as the same slot renamed. Nothing else (an adjacent programme
 *     has a different start), and no match means no change. #644: one without a title is matched by its slot alone: at its
 *     start, else the only one without a title near it, when that is on for most of the booking's own time.
 *   - Never before the end the schedule was made with (`program_end_original`, set the first time
 *     an end moves): a guide that shortens a programme does not cut a recording short. A later
 *     correction back down returns it towards that original end.
 *   - At most MAX_EXTENSION_MS past the original end.
 *   - Nothing for a schedule whose stop time has already passed, nor for one that ends before its listing on purpose (schedule_joined's `cut`).
 *
 * An unchanged guide cannot know about an overrun the provider never published: the post-buffer
 * (Settings -> Recording, or per schedule) stays the manual way to add time.
 *
 * #217: a sport recording also follows its event. A schedule is linked to a fixture game (the score collector's id) when
 * it was made from one (`sport_game_id`: a team rule's game, or a client naming `gameId`), else by the dashboard's own
 * game-to-airing join (both teams named in the title, play within 90 min of its start, the league it names if any; never a replay) when its stop is
 * decided. While it records, eventStop() applies sportOverrun.recordingEnd to the collector's stored answer for that
 * game (never a request to ESPN): `event_stop`, when set, is where it stops instead of the guide end + post-padding,
 * which stays the floor. Unlinked, or with no fresh answer: exactly as before.
 * #625: one booked from the guide with neither goes by the game its listing seems to be of (endGame): its end only, never earlier than the floor.
 */
import { createRequire } from 'node:module';
import { getDb } from '../db/sqlite.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import { followStart, normTitle, tvgIdFor, SAME_START_MS } from './recordingGuideStart.mts';
import * as overrun from './sportOverrun.mts';
import { floorOf, stopOf, recordingWindow } from './recordingWindow.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as individual from './sportIndividual.mts';
import * as gameJoin from './gameJoin.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import type { Db } from '../db/types.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { Competitor, ReadStore, SourceGame } from './sportsDashboardStore.mts';

export type { Competitor };
/** A game as the score catalogue holds it (sportsDashboard.store().catalog()). */
export type Game = SourceGame;
/** What the recorder reads of the score store. */
export type ScoreStore = Pick<ReadStore, 'catalog' | 'latest' | 'game'>;
interface Programme { title: string | null; start_time: number; end_time: number }
export interface GuideMove { id: number; from: number; to: number; guideEnd: number | null; start?: number }
/** How a listed schedule ends (C-M, #217). */
export interface EndView { endsWith: 'event' | 'guide'; stopsAt: number; overrun?: boolean }

const lazyRequire = createRequire(import.meta.url);
const MATCH_WINDOW_MS = 30 * 60 * 1000;
const MAX_EXTENSION_MS = 3 * 60 * 60 * 1000;

/**
 * Pure: where `schedule` should end given the programmes on its channel around its start, or
 * null for no change. `schedule` has program_start, program_end, program_end_original, title.
 */
function guideEndFor(schedule: ScheduledRow, programmes: Programme[], untitled = false) {
    const original = schedule.program_end_original ?? schedule.program_end;
    const near = programmes.filter(p => Math.abs(p.start_time - schedule.program_start) <= MATCH_WINDOW_MS && p.end_time > p.start_time);
    const title = normTitle(schedule.title);
    const byTitle = near.filter(p => !untitled && normTitle(p.title) === title)
        .sort((a, b) => Math.abs(a.start_time - schedule.program_start) - Math.abs(b.start_time - schedule.program_start));
    const nameless = untitled ? near.filter(p => !p.title?.trim()) : [];
    const together = (p: Programme): number => Math.min(p.end_time, original) - Math.max(p.start_time, schedule.program_start);
    const match = byTitle[0] || near.find(p => Math.abs(p.start_time - schedule.program_start) <= SAME_START_MS)
        || (nameless.length === 1 && together(nameless[0]!) > (original - schedule.program_start) / 2 ? nameless[0] : undefined);
    if (!match) return null;
    const end = Math.min(Math.max(match.end_time, original), original + MAX_EXTENSION_MS);
    return end === schedule.program_end ? null : { end, original, guideEnd: match.end_time };
}

/** Apply followStart, then guideEndFor, to every pending/running schedule. Returns [{ id, from, to, guideEnd }] (the end), with `start` when that moved. */
function apply({ now = Date.now(), db = getDb() }: { now?: number; db?: Db } = {}): GuideMove[] {
    const schedules = db.prepare<[], ScheduledRow>("SELECT * FROM scheduled_recordings WHERE status IN ('scheduled', 'waiting', 'recording') AND id NOT IN (SELECT schedule_id FROM schedule_joined WHERE cut = 1)")
        .all().filter(s => recordingWindow(s).stopsAt > now);
    const changes: GuideMove[] = [];
    const update = db.prepare(`UPDATE scheduled_recordings SET program_end = ?, program_end_original = COALESCE(program_end_original, ?) WHERE id = ?`);
    for (const booked of schedules) {
        const tvg = tvgIdFor(db, booked);
        if (!tvg) continue;
        let s = booked;
        try { s = followStart(db, booked, tvg, now); } catch (e) { console.warn(`[Recordings] Schedule #${booked.id}: following its programme failed (${(e as Error).message})`); }
        const moved = s.program_start !== booked.program_start ? { start: s.program_start } : {};
        const programmes = db.prepare<[string, number, number], Programme>(`
            SELECT title, start_time, end_time FROM epg_live
            WHERE channel_id = ? AND start_time BETWEEN ? AND ?
        `).all(tvg, s.program_start - MATCH_WINDOW_MS, s.program_start + MATCH_WINDOW_MS);
        const next = guideEndFor(s, programmes, scheduledDb.isUntitled(s.id));
        if (!next) {
            if (moved.start) changes.push({ id: s.id, from: booked.program_end, to: s.program_end, guideEnd: null, ...moved });
            continue;
        }
        update.run(next.end, next.original, s.id);
        changes.push({ id: s.id, from: booked.program_end, to: next.end, guideEnd: next.guideEnd, ...moved });
        console.log(`[Recordings] Schedule #${s.id} "${s.title}": the guide moved its end ${new Date(s.program_end).toISOString()} -> ${new Date(next.end).toISOString()}`);
    }
    return changes;
}

// ---- #217: the event's end ------------------------------------------------------------------

const JOIN_WINDOW_MS = 90 * 60 * 1000;
const EARLY_MS = 60 * 1000; // decided from just before the floor, so the hard stop firing at it finds the answer made
const SESSION_LEAGUES = new Set(['F1', 'MotoGP', 'Supercars']); // sessions and weekends, not two sides


/**
 * The fixture game a schedule records, or null. Its stored link first; else the dashboard's join (matchBroadcasts), only
 * for a game of two sides whose play starts within JOIN_WINDOW_MS of the schedule, and only when exactly one game joins.
 */
function gameFor(schedule: ScheduledRow | null | undefined, catalog: Game[] | null | undefined): Game | null {
    if (!schedule || !Array.isArray(catalog)) return null;
    if (schedule.sport_game_id) return catalog.find(g => g.id === schedule.sport_game_id) || null;
    const parsed = sportsClassify.parseTitle(schedule.title);
    if (!parsed.teams || parsed.replayWord || parsed.highlightsWord) return null;
    // 0443 (0440 Codex round 2, medium): only a game of the schedule's own league ("AFL: ..." never the AFLW game of the
    // same clubs): the league its title names, else its guide programme's categories; unknown, any league.
    const league = scheduleLeague(schedule, sportsClassify);
    const near = catalog.filter(g => Array.isArray(g.competitors) && g.competitors.length === 2 && !individual.has(g.league)
        && !SESSION_LEAGUES.has(g.league) && Number.isFinite(g.start) && Math.abs(g.start - schedule.program_start) <= JOIN_WINDOW_MS
        && (!league || g.league === league));
    if (!near.length) return null;
    const { matchBroadcasts } = gameJoin;
    const hits: Set<string> = new Set();
    for (const league of new Set(near.map(g => g.league))) {
        const airing = { id: `schedule:${schedule.id}`, kind: 'event', league, title: schedule.title,
            start: schedule.program_start, end: schedule.program_end, channels: [] };
        // Codex review of #296 (high): the nickname join sees the league's whole catalogue, not only the nearby games
        for (const [id, on] of matchBroadcasts(near.filter(g => g.league === league), [airing], undefined, undefined, undefined,
            catalog.filter(g => g?.league === league))) if (on.length) hits.add(id);
    }
    return hits.size === 1 ? near.find(g => hits.has(g.id))! : null;
}

/** #625: the game only the end of a guide booking goes by (recordingGameLink), when it is linked to none; null otherwise. Not in gameFor: a start is moved by that. */
function endGame(schedule: ScheduledRow): string | null {
    if (schedule.sport_game_id || !Number.isInteger(schedule.id)) return null;
    try { return scheduledDb.endGameOf(schedule); } catch (e) { return null; }
}

/** The game a schedule's end follows: its own, else the one its title or its listing is of, unless the guide says by now that it is a repeat (#680). */
function followed(schedule: ScheduledRow, games: Game[] | null | undefined): string | null {
    const named = gameFor(schedule, games)?.id ?? null;
    if (schedule.sport_game_id) return named;
    const id = named ?? endGame(schedule);
    return id && Number.isInteger(schedule.id) && isRepeat(schedule, id, !named) ? null : id;
}
function isRepeat(schedule: ScheduledRow, id: string, noted: boolean): boolean {
    try { return (lazyRequire('./recordingGameLink.mts') as typeof import('./recordingGameLink.mts')).isNoLonger(schedule, id, noted); } catch (e) { return false; }
}

const byId = (games: Game[], id: string | null): Game | null => (id ? games.find(g => g.id === id) ?? null : null);

/** The league a schedule names: its title's, else its guide programme's categories' (one league only), else null. */
function scheduleLeague(schedule: ScheduledRow, classify: typeof sportsClassify): string | null {
    const own = classify.detectLeague(schedule.title);
    if (own) return own as string;
    try {
        const db = getDb();
        const tvg = tvgIdFor(db, schedule);
        if (!tvg) return null;
        const row = db.prepare<[string, number, number, number], { categories: string | null }>(`SELECT categories FROM epg_live WHERE channel_id = ? AND start_time BETWEEN ? AND ?
            ORDER BY ABS(start_time - ?) LIMIT 1`).get(tvg, schedule.program_start - SAME_START_MS, schedule.program_start + SAME_START_MS, schedule.program_start);
        let categories = [];
        try { categories = JSON.parse(row?.categories || '[]'); } catch (e) { categories = []; }
        const found = new Set((Array.isArray(categories) ? categories : []).map(c => classify.detectLeague(c)).filter(Boolean));
        return found.size === 1 ? [...found][0] as string : null;
    } catch (e) {
        return null;
    }
}

/**
 * The event stop a recording should have at `now` (the schedule's `event_stop` unchanged when there is nothing new):
 * a number, or null for none (it stops at the floor). Never throws; a failure is no change.
 * `store` is the score collector's store (sportsDashboard.store()); `catalog` its catalog, when already read.
 */
function eventStop(schedule: ScheduledRow, { now = Date.now(), store = null, catalog = null, safetyPostMin = null }: { now?: number; store?: ScoreStore | null; catalog?: Game[] | null; safetyPostMin?: number | null } = {}): number | null {
    const current = Number.isFinite(schedule?.event_stop) ? schedule.event_stop : null;
    try {
        const floor = floorOf(schedule);
        if (current === null && now < floor - EARLY_MS) return null;
        const scores = store || sportsDashboard.store();
        const games = catalog || scores.catalog(), game = byId(games, followed(schedule, games));
        // #358 (Codex high): a game's usual Finish late is 0 (ESPN's end). With no decision from the scores (stale or no
        // answer), or its linked game gone from the catalogue, Settings' Finish late is the safety net past the guide end;
        // a final or a fresh live roll (below) replaces it. Unlinked schedules: unchanged.
        const safety = () => {
            if (!Number.isInteger(safetyPostMin) || safetyPostMin! <= 0) return current;
            const net = schedule.program_end + safetyPostMin! * 60000;
            if (net <= floor) return current;
            return current === null ? net : Math.max(current, net);
        };
        if (!game) return schedule.sport_game_id ? safety() : current;
        const next = overrun.recordingEnd({ floor, postMs: (schedule.post_buffer_min || 0) * 60000, now,
            latest: scores.latest(game.id), gameStart: game.start as unknown as null, individual: individual.has(game.league) });
        return next === undefined ? safety() : next;
    } catch (e) {
        return current;
    }
}

/**
 * C-M (#217, additive): how a listed schedule ends. `endsWith` "event" when it goes by a fixture game, else
 * "guide"; `stopsAt` the effective stop (ms): max(floor, event_stop), at most floor + OVERRUN_MAX; `overrun: true`
 * while it records past the guide end + post-padding because its event has not ended.
 */
function endView(schedule: ScheduledRow, catalog: Game[] | null | undefined, now = Date.now()): EndView {
    let linked = Boolean(schedule.sport_game_id);
    if (!linked) { try { linked = Boolean(followed(schedule, catalog)); } catch (e) { linked = false; } }
    const stopsAt = stopOf(schedule);
    const extended = schedule.status === 'recording' && stopsAt > floorOf(schedule) && stopsAt > now;
    return { endsWith: linked ? 'event' : 'guide', stopsAt, ...(extended ? { overrun: true } : {}) };
}

export {
    apply, guideEndFor, normTitle, gameFor, eventStop, endView, floorOf, stopOf, recordingWindow, MATCH_WINDOW_MS, SAME_START_MS,
    MAX_EXTENSION_MS, JOIN_WINDOW_MS, EARLY_MS
};
