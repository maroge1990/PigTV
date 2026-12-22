/**
 * R4 (Plan B1): a recording's end follows the guide. A schedule's `program_end` was fixed when
 * it was made; sport overruns (extra time, rain, a red flag) then cut the end off. After each EPG
 * sync (and at start-up) every schedule that is scheduled, waiting or recording is matched to the
 * programme the guide now has in its slot, and its end moves to that programme's end:
 *
 *   - The same programme: the schedule's channel (its tvg-id, honouring an admin's EPG mapping),
 *     a start within MATCH_WINDOW_MS of the schedule's start, and the same title once case,
 *     punctuation and "Live"/"(Live)" are ignored. With no title match, a programme that starts
 *     within SAME_START_MS is taken as the same slot renamed. Nothing else (an adjacent programme
 *     has a different start), and no match means no change.
 *   - Never before the end the schedule was made with (`program_end_original`, set the first time
 *     an end moves): a guide that shortens a programme does not cut a recording short. A later
 *     correction back down returns it towards that original end.
 *   - At most MAX_EXTENSION_MS past the original end.
 *   - Nothing for a schedule whose stop time has already passed.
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
 */
import { getDb } from '../db/sqlite.mts';
import * as epgMapping from './epgMapping.mts';
import * as overrun from './sportOverrun.mts';
import { floorOf, stopOf, recordingWindow } from './recordingWindow.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as individual from './sportIndividual.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import type { Db } from '../db/types.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { Competitor, ReadStore, SourceGame } from './sportsDashboardStore.mts';

export type { Competitor };
/** A game as the score catalogue holds it (sportsDashboard.store().catalog()). */
export type Game = SourceGame;
/** What the recorder reads of the score store. */
export type ScoreStore = Pick<ReadStore, 'catalog' | 'latest' | 'game'>;
interface Programme { title: string; start_time: number; end_time: number }
export interface GuideMove { id: number; from: number; to: number; guideEnd: number }
/** How a listed schedule ends (C-M, #217). */
export interface EndView { endsWith: 'event' | 'guide'; stopsAt: number; overrun?: boolean }
interface ItemRow { item_id: string; stable_id: string | null; tvg_id: string | null; data: string | null }

const MATCH_WINDOW_MS = 30 * 60 * 1000;
const SAME_START_MS = 2 * 60 * 1000;
const MAX_EXTENSION_MS = 3 * 60 * 60 * 1000;

function normTitle(t: unknown): string {
    return String(t || '').toLowerCase()
        .replace(/\(\s*live\s*\)|\blive\s*[:\-|]\s*|\s*[:\-|]\s*live\b/g, ' ')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Pure: where `schedule` should end given the programmes on its channel around its start, or
 * null for no change. `schedule` has program_start, program_end, program_end_original, title.
 */
function guideEndFor(schedule: ScheduledRow, programmes: Programme[]) {
    const original = schedule.program_end_original ?? schedule.program_end;
    const near = programmes.filter(p => Math.abs(p.start_time - schedule.program_start) <= MATCH_WINDOW_MS && p.end_time > p.start_time);
    const title = normTitle(schedule.title);
    const byTitle = near.filter(p => normTitle(p.title) === title)
        .sort((a, b) => Math.abs(a.start_time - schedule.program_start) - Math.abs(b.start_time - schedule.program_start));
    const match = byTitle[0] || near.find(p => Math.abs(p.start_time - schedule.program_start) <= SAME_START_MS);
    if (!match) return null;
    const end = Math.min(Math.max(match.end_time, original), original + MAX_EXTENSION_MS);
    return end === schedule.program_end ? null : { end, original, guideEnd: match.end_time, title: match.title };
}

/**
 * The tvg-id a schedule's channel reads its guide from (an admin's mapping first). DVR-2 (0228): a
 * schedule with a channel identity reads only that channel; when it has gone from the playlist
 * there is no guide to follow (its old position may be another channel's now). The position is
 * for schedules that never had an identity.
 */
function tvgIdFor(db: Db, schedule: ScheduledRow): string | null {
    if (schedule.channel_stable_id) {
        const listed = db.prepare<[number, string], ItemRow>(`
            SELECT item_id, stable_id, tvg_id, data FROM playlist_items
            WHERE source_id = ? AND type = 'live' AND stable_id = ?
            ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC
        `).all(schedule.source_id, schedule.channel_stable_id).map(r => epgMapping.rowTvgId(schedule.source_id, r));
        // #480: listed under several guide ids: the one it was made on, while it is still listed
        return listed.includes(schedule.guide_id) ? schedule.guide_id : listed[0] || null;
    }
    const row = db.prepare<[number, string], ItemRow>(`
            SELECT item_id, stable_id, tvg_id, data FROM playlist_items
            WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
        `).get(schedule.source_id, schedule.channel_item_id);
    if (!row) return null;
    return epgMapping.rowTvgId(schedule.source_id, row);
}

/** Apply guideEndFor to every pending/running schedule. Returns [{ id, from, to, guideEnd }]. */
function apply({ now = Date.now(), db = getDb() }: { now?: number; db?: Db } = {}): GuideMove[] {
    // The SQL below mirrors recordingWindow().stopsAt (and recordingsDb.mts's copies): change one, change both.
    const schedules = db.prepare<[number], ScheduledRow>(`
        SELECT * FROM scheduled_recordings
        WHERE status IN ('scheduled', 'waiting', 'recording')
          AND MAX(program_end + post_buffer_min * 60000,
                  MIN(COALESCE(event_stop, 0), program_end + post_buffer_min * 60000 + ${overrun.OVERRUN_MAX})) > ?
    `).all(now);
    const changes: GuideMove[] = [];
    const update = db.prepare(`UPDATE scheduled_recordings SET program_end = ?, program_end_original = COALESCE(program_end_original, ?) WHERE id = ?`);
    for (const s of schedules) {
        if (s.event_stop === 0) continue; // it makes way for its game's own booking (recordingEngine.endRepeat)
        const tvg = tvgIdFor(db, s);
        if (!tvg) continue;
        const programmes = db.prepare<[string, number, number], Programme>(`
            SELECT title, start_time, end_time FROM epg_live
            WHERE channel_id = ? AND start_time BETWEEN ? AND ?
        `).all(tvg, s.program_start - MATCH_WINDOW_MS, s.program_start + MATCH_WINDOW_MS);
        const next = guideEndFor(s, programmes);
        if (!next) continue;
        update.run(next.end, next.original, s.id);
        changes.push({ id: s.id, from: s.program_end, to: next.end, guideEnd: next.guideEnd });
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
    const { matchBroadcasts } = sportsDashboard;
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
    if (current === 0) return 0; // follows no event (recordingEngine.endRepeat)
    try {
        const floor = floorOf(schedule);
        if (current === null && now < floor - EARLY_MS) return null;
        const scores = store || sportsDashboard.store();
        const game = gameFor(schedule, catalog || scores.catalog());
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
 * C-M (#217, additive): how a listed schedule ends. `endsWith` "event" when it is linked to a fixture game, else
 * "guide"; `stopsAt` the effective stop (ms): max(floor, event_stop), at most floor + OVERRUN_MAX; `overrun: true`
 * while it records past the guide end + post-padding because its event has not ended.
 */
function endView(schedule: ScheduledRow, catalog: Game[] | null | undefined, now = Date.now()): EndView {
    let linked = Boolean(schedule.sport_game_id);
    if (!linked && schedule.event_stop !== 0) { try { linked = Boolean(gameFor(schedule, catalog)); } catch (e) { linked = false; } }
    const stopsAt = stopOf(schedule);
    const extended = schedule.status === 'recording' && stopsAt > floorOf(schedule) && stopsAt > now;
    return { endsWith: linked ? 'event' : 'guide', stopsAt, ...(extended ? { overrun: true } : {}) };
}

export {
    apply, guideEndFor, normTitle, gameFor, eventStop, endView, floorOf, stopOf, recordingWindow, MATCH_WINDOW_MS, SAME_START_MS,
    MAX_EXTENSION_MS, JOIN_WINDOW_MS, EARLY_MS
};
