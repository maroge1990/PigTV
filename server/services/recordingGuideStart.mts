/**
 * A game's recording booked by hand follows it when the guide moves it (Mark, 24 Dec 2026, D-97), but only where the time it was
 * made for cannot be lost by it: a guide has no lasting id for an airing, can be wrong, rename one, or list a repeat. A rule's bookings
 * are moved by their rule (recordingRules), and what is recording already is never moved. After a guide update, with its programme gone from its time,
 * it goes, up to MOVE_WINDOW_MS, to the airing of its title the game is in, once the game itself has left the time it was made for: its
 * official start, not the guide's, which was inside that time (another part of the game, or a delayed showing, never had it). It goes back
 * at once when the guide has its programme at the time it was made for again. Anything else keeps its start; a later end is followed (recordingGuideEnd).
 */
import * as epgMapping from './epgMapping.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as officialGames from './officialGames.mts';
import { active } from './recordingCapture.mts';
import { gameFor, MAX_EXTENSION_MS } from './recordingGuideEnd.mts';
import type { Db } from '../db/types.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

export interface Airing { title: string; start_time: number; end_time: number; description?: string | null; data?: string | null }
interface Episode { ep: string; sub: string }
/** What the guide said of the programme when it last had it at the booking's time (`start`) on this guide id. */
export interface Note { guide: string; start: number; episode: Episode; description: string | null; /** the game that began in its slot */ game: string | null;
    /** Once it moved: the time it was made for, and every start it has had. */ made?: Slot | undefined; places?: number[] | undefined }
interface Slot { start: number; end: number }
interface ItemRow { item_id: string; stable_id: string | null; tvg_id: string | null; data: string | null }

export const MOVE_WINDOW_MS = 6 * 60 * 60 * 1000;
export const SAME_START_MS = 2 * 60 * 1000;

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
export function tvgIdFor(db: Db, schedule: Pick<ScheduledRow, 'source_id' | 'channel_item_id' | 'channel_stable_id' | 'guide_id'>): string | null {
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

/** The programmes on a guide id around a time. */
const around = (db: Db, guide: string, at: number): Airing[] => db.prepare<[string, number, number], Airing>(`
    SELECT title, start_time, end_time, description, data FROM epg_live WHERE channel_id = ? AND start_time BETWEEN ? AND ? ORDER BY start_time`)
    .all(guide, at - MOVE_WINDOW_MS, at + MOVE_WINDOW_MS);

/** The time a booking was made for: its own, until it moves. */
const madeFor = (schedule: ScheduledRow, note: Note): Slot => note.made ?? { start: schedule.program_start, end: schedule.program_end_original ?? schedule.program_end };

const holds = (slot: Slot, at: number): boolean => slot.start <= at && slot.end > at;

/** Pure: where the booking records now, when `programmes` (its channel's) no longer has its programme at its time; null when it stays. `gameStart`: when its game begins, null when not known or for none. */
export function movedTo(schedule: ScheduledRow, programmes: Airing[], note: Note, now: number, gameStart: number | null): Slot | null {
    const made = madeFor(schedule, note);
    if (gameStart === null || holds(made, gameStart) || airingAt(schedule, programmes, note)) return null;
    const to = programmes.find(p => normTitle(p.title) === normTitle(schedule.title) && !otherEpisode(p, note) && holds({ start: p.start_time, end: p.end_time }, gameStart)
        && p.end_time > now && Math.abs(p.start_time - made.start) <= MOVE_WINDOW_MS);
    if (!to || near(to.start_time, schedule.program_start)) return null;
    const end = to.start_time + made.end - made.start;
    // a listing so long that the recording would stop before it does: it stays. One whose game begins past the booking's own length is booked to
    // its end, which is then the booking's own: the guide shortening it later never leaves the game out
    return to.end_time <= end + MAX_EXTENSION_MS ? { start: to.start_time, end: gameStart < end ? end : to.end_time } : null;
}

function readNote(db: Db, schedule: ScheduledRow): Note | null {
    const row = db.prepare<[number], { note: string }>('SELECT note FROM schedule_airing WHERE schedule_id = ?').get(schedule.id);
    if (!row) return null;
    const note = JSON.parse(row.note) as Note;
    return note.start === schedule.program_start ? note : null; // of the time it has now
}

function saveNote(db: Db, id: number, note: Note): void {
    db.prepare('INSERT INTO schedule_airing (schedule_id, note) VALUES (?, ?) ON CONFLICT(schedule_id) DO UPDATE SET note = excluded.note WHERE note != excluded.note').run(id, JSON.stringify(note));
}
function writeNote(db: Db, schedule: ScheduledRow, guide: string, airing: Airing, kept: Note | null): void {
    saveNote(db, schedule.id, { guide, start: schedule.program_start, episode: episodeOf(airing), description: airing.description || null,
        game: kept?.game ?? gameIn(schedule), made: kept?.made, places: kept?.places });
}

/** The game that begins in a booking's time: the one it is linked to, else the one its title and time name (as its end goes by), or null. */
function gameIn(schedule: ScheduledRow): string | null {
    try {
        const id = scheduledDb.gameOf(schedule) ?? gameFor(schedule, sportsDashboard.store().catalog())?.id ?? null, start = startOf(id);
        return start !== null && holds({ start: schedule.program_start, end: schedule.program_end_original ?? schedule.program_end }, start) ? id : null;
    } catch (e) { return null; }
}
/** When a game begins now, or null when that is not known. The fixtures come first: they have every game to come, by the newest answer about it, some without a settled time yet. */
function startOf(game: string | null): number | null {
    if (game === null) return null;
    try {
        const fixture = officialGames.game(game);
        if (!fixture) return sportsDashboard.store().game(game)?.start ?? null;
        return fixture.startKnown && !officialGames.isOff(fixture.state) ? fixture.start : null;
    } catch (e) { return null; }
}

/**
 * A booking just made by hand, or put by a viewer on another airing (`put`): what the guide lists now is noted, so the next sync can tell a move.
 * Where a viewer put it on another guide id, with its programme not listed there, the note of where it was goes: it is no move of the guide's to
 * undo. Another copy at the same time with the same guide id (#609) is the same airing: it goes on following it. Never throws.
 */
export function noteAiring(db: Db, schedule: ScheduledRow, put = false): void {
    try {
        const guide = tvgIdFor(db, schedule);
        const programmes = guide ? around(db, guide, schedule.program_start) : [];
        const airing = airingAt(schedule, programmes);
        const kept = readNote(db, schedule); // found, not made: where it was stays known
        if (airing) writeNote(db, schedule, guide!, airing, kept?.guide === guide ? kept : null);
        else if (put && kept?.guide !== guide) db.prepare('DELETE FROM schedule_airing WHERE schedule_id = ?').run(schedule.id);
    } catch (e) { console.warn(`[Recordings] Schedule #${schedule.id}: its programme could not be noted (${(e as Error).message}); looked at again after the next guide update`); }
}

/**
 * Is its programme at the time it was made for again, when the guide has moved it from there? Not once that has begun, while it is listed where the booking is.
 * Its game may begin in that time again though the guide has it some minutes off: that counts when the guide or the game is not where the booking is now.
 */
function isBack(db: Db, schedule: ScheduledRow, note: Note, here: Airing | null, now: number): boolean {
    if (!note.made || near(note.made.start, schedule.program_start)) return false;
    const game = startOf(note.game);
    if (game !== null && holds(note.made, game) && (!here || !holds({ start: schedule.program_start, end: schedule.program_end_original ?? schedule.program_end }, game))) return note.made.end > now;
    const airing = airingAt({ ...schedule, program_start: note.made.start }, around(db, note.guide, note.made.start), note);
    return !!airing && (here ? airing.start_time : airing.end_time) > now;
}

/**
 * Did the guide move this booking away from `start`? null when not. Else what the guide has of its title there now: nothing (`gone`), the
 * programme again (`back`), or another episode (`other`): an ask for that time may mean either.
 */
export function wasAt(db: Db, schedule: ScheduledRow, start: number): { now: 'gone' | 'back' | 'other'; airing?: Airing | undefined; note: Note } | null {
    const note = schedule.rule_id === null ? readNote(db, schedule) : null;
    if (!note?.places?.some(p => near(p, start)) || near(start, schedule.program_start)) return null;
    const guide = tvgIdFor(db, schedule);
    const there = (guide ? around(db, guide, start) : []).filter(p => near(p.start_time, start) && normTitle(p.title) === normTitle(schedule.title));
    return { now: !there.length ? 'gone' : there.some(p => !otherEpisode(p, note)) ? 'back' : 'other', airing: there[0], note };
}

/**
 * The booking of a programme asked for at a time the guide has moved it from (a request sent twice, or a guide read before), or null.
 * `unclear`: another episode is there now, and the ask does not show by its description that it means that one.
 */
export function followedFrom(db: Db, ask: { sourceId: number; channelItemId: string; stableId: string | null; title: unknown; description: unknown; start: number }): { row: ScheduledRow; unclear: boolean } | null {
    const rows = db.prepare<[number, string | null, string], ScheduledRow>(`
        SELECT s.* FROM scheduled_recordings s JOIN schedule_airing a ON a.schedule_id = s.id
        WHERE s.source_id = ? AND (s.channel_stable_id = ? OR (s.channel_stable_id IS NULL AND s.channel_item_id = ?))
          AND s.status IN ('scheduled', 'waiting', 'recording') AND COALESCE(s.cancelling, 0) = 0 ORDER BY s.id`)
        .all(ask.sourceId, ask.stableId, ask.channelItemId);
    for (const row of rows) {
        const was = normTitle(row.title) === normTitle(ask.title) ? wasAt(db, row, ask.start) : null;
        if (!was) continue;
        const meansOther = was.now === 'other' && !!ask.description && ask.description === was.airing!.description && ask.description !== was.note.description;
        if (!meansOther) return { row, unclear: was.now === 'other' };
    }
    return null;
}

/** After a guide update: the schedule as it is once it has followed its programme (the same one when nothing moved). */
export function followStart(db: Db, schedule: ScheduledRow, guide: string, now: number): ScheduledRow {
    if (schedule.rule_id !== null || schedule.cancelling || !['scheduled', 'waiting'].includes(schedule.status)) return schedule;
    const programmes = around(db, guide, schedule.program_start), kept = readNote(db, schedule);
    const note = kept?.guide === guide ? kept : null; // of the channel it has now
    const airing = airingAt(schedule, programmes, note);
    if (note) {
        const to = isBack(db, schedule, note, airing, now) ? note.made! : movedTo(schedule, programmes, note, now, startOf(note.game));
        const moved = to && moveTo(db, schedule, note, to);
        if (moved) return moved;
    }
    if (airing) writeNote(db, schedule, guide, airing, kept);
    return schedule;
}

/** The booking at its new time, or null when it stays. All of it is written or none: without its note it could not move again. */
function moveTo(db: Db, schedule: ScheduledRow, note: Note, to: Slot): ScheduledRow | null {
    const taken = [scheduledDb.findByProgram(schedule.source_id, String(schedule.channel_item_id), to.start, schedule.channel_stable_id),
        schedule.sport_game_id ? scheduledDb.findActiveByGame(schedule.sport_game_id, to.start, to.end, schedule.id) : null].find(s => s && s.id !== schedule.id);
    if (taken) {
        if (!active.get(taken.id)?.stopRequested) scheduledDb.unjoin(taken.id, schedule.post_buffer_min ?? 0); // now a viewer's too: it no longer gives way
        console.log(`[Recordings] Schedule #${schedule.id} "${schedule.title}": moved in the guide onto what schedule #${taken.id} records; it stays`);
        return null;
    }
    const moved = db.transaction((): ScheduledRow | null => {
        const done = db.prepare(`UPDATE scheduled_recordings SET program_start = ?, program_end = ?, program_end_original = NULL, status = 'scheduled', error = NULL, clash_winner = NULL
            WHERE id = ? AND status IN ('scheduled', 'waiting') AND COALESCE(cancelling, 0) = 0`).run(to.start, to.end, schedule.id).changes;
        if (!done) return null;
        db.prepare('UPDATE scheduled_recordings SET clash_winner = NULL WHERE clash_winner = ?').run(schedule.id); // what lost to it where it was waits for it no more
        saveNote(db, schedule.id, { ...note, start: to.start, made: madeFor(schedule, note), places: [...new Set([...(note.places ?? [schedule.program_start]), to.start])] });
        return scheduledDb.getById(schedule.id)!;
    })();
    if (moved) console.log(`[Recordings] Schedule #${schedule.id} "${schedule.title}": the guide moved its start ${new Date(schedule.program_start).toISOString()} -> ${new Date(to.start).toISOString()}`);
    return moved;
}
