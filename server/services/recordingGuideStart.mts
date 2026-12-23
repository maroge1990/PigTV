/**
 * A recording booked by hand follows its programme when the guide moves it, earlier or later (Mark, 24 Dec 2026, D-97). A rule's
 * bookings are moved by their rule (recordingRules), and what is recording already is never moved.
 *
 * The guide has no lasting id for an airing. So while a booking's programme is at its time, what else the guide lists under
 * that title nearby is noted (`schedule_airing`), with its episode and description. When a sync then no longer has it at that time,
 * it has moved to an airing of the same title on the same channel that was not there before, within MOVE_WINDOW_MS. A repeat that was
 * always listed is no move, nor is another episode. When two fit about as well, or the guide has nothing at the old time, the
 * booking stays as it was made.
 */
import * as epgMapping from './epgMapping.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import type { Db } from '../db/types.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

export interface Airing { title: string; start_time: number; end_time: number; description?: string | null; data?: string | null }
interface Episode { ep: string; sub: string }
/** What the guide listed when it last had the programme at its booked time (`start`) on this guide id. */
export interface Note { guide: string; start: number; others: number[]; episode: Episode; description: string | null }
interface ItemRow { item_id: string; stable_id: string | null; tvg_id: string | null; data: string | null }

export const MOVE_WINDOW_MS = 6 * 60 * 60 * 1000; // less than a day, so a daily programme's next airing is never a move
export const SAME_START_MS = 2 * 60 * 1000;
const NUDGE_MS = 30 * 60 * 1000;

export function normTitle(t: unknown): string {
    return String(t || '').toLowerCase()
        .replace(/\(\s*live\s*\)|\blive\s*[:\-|]\s*|\s*[:\-|]\s*live\b/g, ' ')
        .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * The tvg-id a schedule's channel reads its guide from (an admin's mapping first). DVR-2 (0228): a
 * schedule with a channel identity reads only that channel; when it has gone from the playlist
 * there is no guide to follow (its old position may be another channel's now). The position is
 * for schedules that never had an identity.
 */
export function tvgIdFor(db: Db, schedule: ScheduledRow): string | null {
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

/** The episode the guide says an airing is: its number and subtitle, each '' when it gives none. */
function episodeOf(a: Airing): Episode {
    const text = (v: unknown): string => String(v ?? '').trim().toLowerCase();
    try {
        const { ep, sub } = JSON.parse(a.data || '{}') as { ep?: unknown; sub?: unknown };
        return { ep: text(ep), sub: text(sub) };
    } catch (e) { return { ep: '', sub: '' }; }
}
/** Two episodes by the first of these both have: the number, else the subtitle. Null when there is none to go by. */
const sameEpisode = (a: Episode, b: Episode): boolean | null => (a.ep && b.ep ? a.ep === b.ep : a.sub && b.sub ? a.sub === b.sub : null);
const near = (a: number, b: number): boolean => Math.abs(a - b) <= SAME_START_MS;
const otherEpisode = (a: Airing, note: Note | null): boolean => !!note && sameEpisode(episodeOf(a), note.episode) === false;

/** Pure: the airing at the booking's own time, or null. `note`: when known, never another episode's. */
export function airingAt(schedule: ScheduledRow, programmes: Airing[], note: Note | null = null): Airing | null {
    return programmes.filter(p => near(p.start_time, schedule.program_start) && normTitle(p.title) === normTitle(schedule.title) && !otherEpisode(p, note))
        .sort((a, b) => Math.abs(a.start_time - schedule.program_start) - Math.abs(b.start_time - schedule.program_start))[0] || null;
}

/** Pure: where the booking's programme is now, when `programmes` (its channel's, MOVE_WINDOW_MS around) no longer has it at its time; null when it has, or nothing says where. */
export function movedTo(schedule: ScheduledRow, programmes: Airing[], note: Note, now: number): Airing | null {
    if (airingAt(schedule, programmes, note)) return null;
    const from = schedule.program_start, off = (a: Airing): number => Math.abs(a.start_time - from);
    let fits = programmes.filter(p => normTitle(p.title) === normTitle(schedule.title) && p.end_time > now && p.end_time > p.start_time
        && off(p) <= MOVE_WINDOW_MS && !near(p.start_time, from) && !note.others.some(o => near(o, p.start_time)) && !otherEpisode(p, note));
    for (const same of [(p: Airing) => sameEpisode(episodeOf(p), note.episode) === true, (p: Airing) => !!note.description && p.description === note.description]) {
        if (fits.some(same)) fits = fits.filter(same);
    }
    fits.sort((a, b) => off(a) - off(b));
    const [to] = fits, next = to && fits.find(p => !near(p.start_time, to.start_time)); // one airing can be in two guides
    if (!to || (next && off(to) * 2 >= off(next))) return null;
    // A guide with a hole at the old time says nothing about what was there, unless the programme is only nudged.
    if (off(to) > NUDGE_MS && !programmes.some(p => p.start_time <= from && p.end_time > from)) return null;
    return to;
}

/** The programmes on a guide id around a time. */
const around = (db: Db, guide: string, at: number): Airing[] => db.prepare<[string, number, number], Airing>(`
    SELECT title, start_time, end_time, description, data FROM epg_live WHERE channel_id = ? AND start_time BETWEEN ? AND ? ORDER BY start_time`)
    .all(guide, at - MOVE_WINDOW_MS, at + MOVE_WINDOW_MS);

function readNote(db: Db, schedule: ScheduledRow, guide: string): Note | null {
    const row = db.prepare<[number], { note: string }>('SELECT note FROM schedule_airing WHERE schedule_id = ?').get(schedule.id);
    if (!row) return null;
    const note = JSON.parse(row.note) as Note;
    return note.guide === guide && note.start === schedule.program_start ? note : null; // of the channel and time it has now
}

function writeNote(db: Db, schedule: ScheduledRow, guide: string, airing: Airing, programmes: Airing[]): void {
    const others = programmes.filter(p => normTitle(p.title) === normTitle(schedule.title) && !near(p.start_time, schedule.program_start)).map(p => p.start_time);
    const note = JSON.stringify({ guide, start: schedule.program_start, others, episode: episodeOf(airing), description: airing.description || null } satisfies Note);
    db.prepare('INSERT INTO schedule_airing (schedule_id, note) VALUES (?, ?) ON CONFLICT(schedule_id) DO UPDATE SET note = excluded.note WHERE note != excluded.note').run(schedule.id, note);
}

/** A booking just made by hand, or moved to another airing: what the guide lists now is noted, so the next sync can tell a move. Never throws. */
export function noteAiring(db: Db, schedule: ScheduledRow): void {
    try {
        const guide = tvgIdFor(db, schedule);
        const programmes = guide ? around(db, guide, schedule.program_start) : [];
        const airing = airingAt(schedule, programmes);
        if (airing) writeNote(db, schedule, guide!, airing, programmes);
    } catch (e) { console.warn(`[Recordings] Schedule #${schedule.id}: its programme could not be noted (${(e as Error).message}); looked at again after the next guide update`); }
}

/**
 * After a guide update: the schedule as it is once it has followed its programme (the same one when nothing moved). It keeps at
 * least the length it was booked for, as an end that moves does (recordingGuideEnd).
 */
export function followStart(db: Db, schedule: ScheduledRow, guide: string, now: number): ScheduledRow {
    if (schedule.rule_id !== null || schedule.cancelling || !['scheduled', 'waiting'].includes(schedule.status)) return schedule;
    const programmes = around(db, guide, schedule.program_start), note = readNote(db, schedule, guide);
    const airing = airingAt(schedule, programmes, note);
    if (airing) { writeNote(db, schedule, guide, airing, programmes); return schedule; }
    const to = note && movedTo(schedule, programmes, note, now);
    if (!to) return schedule;
    const end = to.start_time + (schedule.program_end_original ?? schedule.program_end) - schedule.program_start;
    const taken = [scheduledDb.findByProgram(schedule.source_id, String(schedule.channel_item_id), to.start_time, schedule.channel_stable_id),
        schedule.sport_game_id ? scheduledDb.findActiveByGame(schedule.sport_game_id, to.start_time, end, schedule.id) : null].find(s => s && s.id !== schedule.id);
    if (taken) {
        console.log(`[Recordings] Schedule #${schedule.id} "${schedule.title}": moved in the guide onto what schedule #${taken.id} records; it stays`);
        return schedule;
    }
    const done = db.prepare(`UPDATE scheduled_recordings SET program_start = ?, program_end = ?, program_end_original = NULL, status = 'scheduled', error = NULL, clash_winner = NULL
        WHERE id = ? AND status IN ('scheduled', 'waiting') AND COALESCE(cancelling, 0) = 0`).run(to.start_time, end, schedule.id).changes;
    if (!done) return schedule;
    db.prepare('UPDATE scheduled_recordings SET clash_winner = NULL WHERE clash_winner = ?').run(schedule.id); // what lost to it where it was waits for it no more
    console.log(`[Recordings] Schedule #${schedule.id} "${schedule.title}": the guide moved its start ${new Date(schedule.program_start).toISOString()} -> ${new Date(to.start_time).toISOString()}`);
    const moved = scheduledDb.getById(schedule.id)!;
    writeNote(db, moved, guide, to, around(db, guide, moved.program_start));
    return moved;
}
