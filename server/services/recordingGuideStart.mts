/**
 * A recording booked by hand follows its programme when the guide moves it, earlier or later (Mark, 24 Dec 2026, D-97). A rule's
 * bookings are moved by their rule (recordingRules), and what is recording already is never moved.
 *
 * The guide has no lasting id for an airing. So while a booking's programme is at its time, what else the guide lists under
 * that title nearby is noted (`schedule_airing`), with its episode and description. When a sync then no longer has it at that time,
 * it has moved to an airing of the same title on the same channel that was not there before, within MOVE_WINDOW_MS. A repeat that was
 * always listed is no move, even when its own time shifts, nor is another episode. When two fit about as well, or the guide has nothing at
 * the old time, the booking stays as it was made. A guide can be wrong for one update, so where a booking was is kept (`places`): it goes
 * back once the guide has its programme there again, and an ask for an old time is answered with it (followedFrom).
 */
import * as epgMapping from './epgMapping.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import type { Db } from '../db/types.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

export interface Airing { title: string; start_time: number; end_time: number; description?: string | null; data?: string | null }
interface Episode { ep: string; sub: string }
/** What the guide listed when it last had the programme at its booked time (`start`) on this guide id. */
export interface Note { guide: string; start: number; others: number[]; episode: Episode; description: string | null;
    /** Every start it has had here once it moved, this one too, the one to go back to first. */ places?: number[] }
interface ItemRow { item_id: string; stable_id: string | null; tvg_id: string | null; data: string | null }

export const MOVE_WINDOW_MS = 6 * 60 * 60 * 1000; // less than a day, so a daily programme's next airing is never a move
export const SAME_START_MS = 2 * 60 * 1000;
const NUDGE_MS = 30 * 60 * 1000;
const PLACES_MAX = 10;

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
    const titled = programmes.filter(p => normTitle(p.title) === normTitle(schedule.title) && !near(p.start_time, from));
    const added = titled.filter(p => !note.others.some(o => near(o, p.start_time)));
    // Another airing gone from its time has gone to the new one nearest to it, unless that is nearer to the booking's own time.
    const theirs = new Set(note.others.filter(o => !titled.some(p => near(p.start_time, o))).map(o => {
        const apart = (p: Airing): number => Math.abs(p.start_time - o), [to] = [...added].sort((a, b) => apart(a) - apart(b));
        return to && apart(to) <= off(to) ? to.start_time : null;
    }));
    let fits = added.filter(p => p.end_time > now && p.end_time > p.start_time && off(p) <= MOVE_WINDOW_MS && !theirs.has(p.start_time) && !otherEpisode(p, note));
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

/** The programmes on a guide id around a time: twice as far as a move goes, so another airing that comes within reach was known. */
const around = (db: Db, guide: string, at: number): Airing[] => db.prepare<[string, number, number], Airing>(`
    SELECT title, start_time, end_time, description, data FROM epg_live WHERE channel_id = ? AND start_time BETWEEN ? AND ? ORDER BY start_time`)
    .all(guide, at - 2 * MOVE_WINDOW_MS, at + 2 * MOVE_WINDOW_MS);

function readNote(db: Db, schedule: ScheduledRow): Note | null {
    const row = db.prepare<[number], { note: string }>('SELECT note FROM schedule_airing WHERE schedule_id = ?').get(schedule.id);
    if (!row) return null;
    const note = JSON.parse(row.note) as Note;
    return note.start === schedule.program_start ? note : null; // of the time it has now
}

function writeNote(db: Db, schedule: ScheduledRow, guide: string, airing: Airing, programmes: Airing[], places?: number[]): void {
    const others = programmes.filter(p => normTitle(p.title) === normTitle(schedule.title) && !near(p.start_time, schedule.program_start)).map(p => p.start_time);
    const note = JSON.stringify({ guide, start: schedule.program_start, others, episode: episodeOf(airing), description: airing.description || null, ...(places ? { places } : {}) } satisfies Note);
    db.prepare('INSERT INTO schedule_airing (schedule_id, note) VALUES (?, ?) ON CONFLICT(schedule_id) DO UPDATE SET note = excluded.note WHERE note != excluded.note').run(schedule.id, note);
}

/** A booking just made by hand, or moved to another airing: what the guide lists now is noted, so the next sync can tell a move. Never throws. */
export function noteAiring(db: Db, schedule: ScheduledRow): void {
    try {
        const guide = tvgIdFor(db, schedule);
        const programmes = guide ? around(db, guide, schedule.program_start) : [];
        const airing = airingAt(schedule, programmes);
        const kept = readNote(db, schedule); // found, not made: where it was stays known
        if (airing) writeNote(db, schedule, guide!, airing, programmes, kept?.guide === guide ? kept?.places : undefined);
    } catch (e) { console.warn(`[Recordings] Schedule #${schedule.id}: its programme could not be noted (${(e as Error).message}); looked at again after the next guide update`); }
}

/** The airing at a time it had before, one to go back to: the guide has its programme there again. Not one that has begun, while it is listed where the booking is. */
function backTo(db: Db, schedule: ScheduledRow, note: Note, here: Airing | null, now: number): Airing | null {
    const places = note.places ?? [];
    for (const start of places.slice(0, Math.max(0, places.findIndex(p => near(p, schedule.program_start))))) {
        const airing = airingAt({ ...schedule, program_start: start }, around(db, note.guide, start), note);
        if (airing && (here ? airing.start_time : airing.end_time) > now) return airing;
    }
    return null;
}

/** The places of a booking that goes `from` one `to` another: a new one is less sure than the one it leaves. */
function placesWith(places: number[] = [], from: number, to: number): number[] {
    const all = places.length ? [...places] : [from];
    if (!all.some(p => near(p, to))) all.splice(all.findIndex(p => near(p, from)) + 1, 0, to);
    return all.slice(0, PLACES_MAX);
}

/** Did the guide move this booking away from `start`? null when not, or when another episode is there now; `listed`: the guide has its programme there again. */
export function wasAt(db: Db, schedule: ScheduledRow, start: number): { listed: boolean } | null {
    const note = schedule.rule_id === null ? readNote(db, schedule) : null;
    if (!note?.places?.some(p => near(p, start)) || near(start, schedule.program_start)) return null;
    const guide = tvgIdFor(db, schedule);
    const there = (guide ? around(db, guide, start) : []).filter(p => near(p.start_time, start) && normTitle(p.title) === normTitle(schedule.title));
    return there.length && there.every(p => otherEpisode(p, note)) ? null : { listed: there.length > 0 };
}

/** The booking of a programme asked for at a time the guide has moved it from (a request sent twice, or a guide read before), or null. */
export function followedFrom(db: Db, ask: { sourceId: number; channelItemId: string; stableId: string | null; title: unknown; start: number }): ScheduledRow | null {
    return db.prepare<[number, string | null, string], ScheduledRow>(`
        SELECT s.* FROM scheduled_recordings s JOIN schedule_airing a ON a.schedule_id = s.id
        WHERE s.source_id = ? AND (s.channel_stable_id = ? OR (s.channel_stable_id IS NULL AND s.channel_item_id = ?))
          AND s.status IN ('scheduled', 'waiting', 'recording') AND COALESCE(s.cancelling, 0) = 0 ORDER BY s.id`)
        .all(ask.sourceId, ask.stableId, ask.channelItemId).find(s => normTitle(s.title) === normTitle(ask.title) && wasAt(db, s, ask.start)) ?? null;
}

/**
 * After a guide update: the schedule as it is once it has followed its programme (the same one when nothing moved). It keeps at
 * least the length it was booked for, as an end that moves does (recordingGuideEnd).
 */
export function followStart(db: Db, schedule: ScheduledRow, guide: string, now: number): ScheduledRow {
    if (schedule.rule_id !== null || schedule.cancelling || !['scheduled', 'waiting'].includes(schedule.status)) return schedule;
    const programmes = around(db, guide, schedule.program_start), kept = readNote(db, schedule);
    const note = kept?.guide === guide ? kept : null; // of the channel it has now
    const airing = airingAt(schedule, programmes, note);
    const to = note && (backTo(db, schedule, note, airing, now) ?? (airing ? null : movedTo(schedule, programmes, note, now)));
    const moved = to && moveTo(db, schedule, guide, to, placesWith(note.places, schedule.program_start, to.start_time));
    if (moved) return moved;
    if (airing) writeNote(db, schedule, guide, airing, programmes, kept?.places);
    return schedule;
}

/** The booking at its programme's new time, or null when it stays. All of it is written or none: without its note it could not move again. */
function moveTo(db: Db, schedule: ScheduledRow, guide: string, to: Airing, places: number[]): ScheduledRow | null {
    const end = to.start_time + (schedule.program_end_original ?? schedule.program_end) - schedule.program_start;
    const taken = [scheduledDb.findByProgram(schedule.source_id, String(schedule.channel_item_id), to.start_time, schedule.channel_stable_id),
        schedule.sport_game_id ? scheduledDb.findActiveByGame(schedule.sport_game_id, to.start_time, end, schedule.id) : null].find(s => s && s.id !== schedule.id);
    if (taken) {
        console.log(`[Recordings] Schedule #${schedule.id} "${schedule.title}": moved in the guide onto what schedule #${taken.id} records; it stays`);
        return null;
    }
    const moved = db.transaction((): ScheduledRow | null => {
        const done = db.prepare(`UPDATE scheduled_recordings SET program_start = ?, program_end = ?, program_end_original = NULL, status = 'scheduled', error = NULL, clash_winner = NULL
            WHERE id = ? AND status IN ('scheduled', 'waiting') AND COALESCE(cancelling, 0) = 0`).run(to.start_time, end, schedule.id).changes;
        if (!done) return null;
        db.prepare('UPDATE scheduled_recordings SET clash_winner = NULL WHERE clash_winner = ?').run(schedule.id); // what lost to it where it was waits for it no more
        const row = scheduledDb.getById(schedule.id)!;
        writeNote(db, row, guide, to, around(db, guide, row.program_start), places);
        return row;
    })();
    if (moved) console.log(`[Recordings] Schedule #${schedule.id} "${schedule.title}": the guide moved its start ${new Date(schedule.program_start).toISOString()} -> ${new Date(to.start_time).toISOString()}`);
    return moved;
}
