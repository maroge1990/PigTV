/**
 * A recording booked by hand follows its programme when the guide moves it, earlier or later (Mark, 24 Dec 2026, D-97). A rule's
 * bookings are moved by their rule (recordingRules), and what is recording already is never moved.
 *
 * One principle: it is moved only when that is certain, else it records the time it was made for, as it would without this. The guide has
 * no lasting id for an airing, and can be wrong for one update. So: while the programme is at its time it is noted (`schedule_airing`)
 * whether it is the only one of its title and episode there, within ONLY_MS. It moves when it is gone from its time, exactly one is
 * listed within ONLY_MS, and two guide updates in a row say so. What is on in its place must be known to be something else, as the guide may only
 * have renamed it and listed a repeat; and a game's booking moves only with the game. It goes back at once when the time it was made for has it again.
 */
import * as epgMapping from './epgMapping.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import type { Db } from '../db/types.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

export interface Airing { title: string; start_time: number; end_time: number; source_id?: number; description?: string | null; data?: string | null }
interface Episode { ep: string; sub: string }
/** What the guide listed when it last had the programme at its booked time (`start`) on this guide id. `only`: no other airing could have been it. */
export interface Note { guide: string; start: number; only: boolean; episode: Episode; description: string | null;
    /** The titles listed around it, but at other times: what these name is not it. */ titles: string[];
    /** Every start it has had once it moved, the one it was made for first. */ places?: number[] | undefined;
    /** Where the last update said it had gone: `gen`, that update of the guide it is in. */ seen?: Seen | undefined }
interface Seen { start: number; source: number; gen: number; at: number }
interface ItemRow { item_id: string; stable_id: string | null; tvg_id: string | null; data: string | null }

export const MOVE_WINDOW_MS = 6 * 60 * 60 * 1000;
const ONLY_MS = 12 * 60 * 60 * 1000; // less than a day, so a daily programme's next airing does not count
const AGAIN_MS = 60 * 60 * 1000; // two updates closer than this most likely read the same file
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

/** The airings that could be the booking's programme somewhere else than at its time. */
const elsewhere = (schedule: ScheduledRow, programmes: Airing[], episode: Episode): Airing[] => programmes.filter(p => normTitle(p.title) === normTitle(schedule.title)
    && !near(p.start_time, schedule.program_start) && sameEpisode(episodeOf(p), episode) !== false);

/** Can this, in the booking's old place, be its programme under another name? Unless its episode is another, or its title was listed beside it and has no main word of its. */
function mayBeRenamed(schedule: ScheduledRow, p: Airing, note: Note): boolean {
    if (otherEpisode(p, note)) return false;
    const title = normTitle(p.title), own = normTitle(schedule.title), words = title.split(' ');
    return !note.titles.includes(title) || title.includes(own) || own.includes(title) || own.split(' ').some(w => w.length > 3 && w !== 'live' && words.includes(w));
}

/** Pure: where the booking's programme is now, when `programmes` (its channel's, ONLY_MS around) no longer has it at its time; null when it has, or that is not certain. `gameStart`: of a game's booking, when that begins now (null: not known). */
export function movedTo(schedule: ScheduledRow, programmes: Airing[], note: Note, now: number, gameStart?: number | null): Airing | null {
    if (!note.only || airingAt(schedule, programmes, note)) return null;
    const found = elsewhere(schedule, programmes, note.episode), from = schedule.program_start;
    const to = found.find(p => p.source_id === note.seen?.source) ?? found[0]; // one airing can be in two guides
    if (!to || found.some(p => !near(p.start_time, to.start_time))) return null;
    const off = Math.abs(to.start_time - from);
    if (off > MOVE_WINDOW_MS || to.end_time <= now || to.end_time <= to.start_time) return null;
    const during = (p: Airing, at: number): boolean => p.start_time <= at && p.end_time > at;
    if (gameStart !== undefined && (gameStart === null || !during(to, gameStart) || (gameStart >= from && gameStart < schedule.program_end))) return null;
    const inPlace = programmes.filter(p => p.start_time < schedule.program_end && p.end_time > from && !near(p.start_time, to.start_time));
    if (inPlace.some(p => mayBeRenamed(schedule, p, note))) return null;
    // A guide with a hole at the old time says nothing about what was there, unless the programme is only nudged.
    return off <= NUDGE_MS || programmes.some(p => during(p, from)) ? to : null;
}

/** The programmes on a guide id around a time. */
const around = (db: Db, guide: string, at: number): Airing[] => db.prepare<[string, number, number], Airing>(`
    SELECT title, start_time, end_time, source_id, description, data FROM epg_live WHERE channel_id = ? AND start_time BETWEEN ? AND ? ORDER BY start_time`)
    .all(guide, at - ONLY_MS, at + ONLY_MS);

function readNote(db: Db, schedule: ScheduledRow): Note | null {
    const row = db.prepare<[number], { note: string }>('SELECT note FROM schedule_airing WHERE schedule_id = ?').get(schedule.id);
    if (!row) return null;
    const note = JSON.parse(row.note) as Note;
    return note.start === schedule.program_start ? note : null; // of the time it has now
}

function saveNote(db: Db, id: number, note: Note): void {
    db.prepare('INSERT INTO schedule_airing (schedule_id, note) VALUES (?, ?) ON CONFLICT(schedule_id) DO UPDATE SET note = excluded.note WHERE note != excluded.note').run(id, JSON.stringify(note));
}
function writeNote(db: Db, schedule: ScheduledRow, guide: string, airing: Airing, programmes: Airing[], places?: number[]): void {
    const episode = episodeOf(airing), beside = programmes.filter(p => p.start_time < schedule.program_end && p.end_time > schedule.program_start).map(p => normTitle(p.title));
    const titles = [...new Set(programmes.map(p => normTitle(p.title)))].filter(t => t && !beside.includes(t));
    saveNote(db, schedule.id, { guide, start: schedule.program_start, only: !elsewhere(schedule, programmes, episode).length, episode, description: airing.description || null, titles, places });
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

/** The airing at the time it was made for, when the guide has moved it from there and now has it there again. Not one that has begun, while it is listed where the booking is. */
function backTo(db: Db, schedule: ScheduledRow, note: Note, here: Airing | null, now: number): Airing | null {
    const start = note.places?.[0];
    if (start === undefined || near(start, schedule.program_start)) return null;
    const airing = airingAt({ ...schedule, program_start: start }, around(db, note.guide, start), note);
    return airing && (here ? airing.start_time : airing.end_time) > now ? airing : null;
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

/**
 * After a guide update: the schedule as it is once it has followed its programme (the same one when nothing moved). It keeps at
 * least the length it was booked for, as an end that moves does (recordingGuideEnd).
 */
export function followStart(db: Db, schedule: ScheduledRow, guide: string, now: number): ScheduledRow {
    if (schedule.rule_id !== null || schedule.cancelling || !['scheduled', 'waiting'].includes(schedule.status)) return schedule;
    const programmes = around(db, guide, schedule.program_start), kept = readNote(db, schedule);
    const note = kept?.guide === guide ? kept : null; // of the channel it has now
    const airing = airingAt(schedule, programmes, note);
    const back = note && backTo(db, schedule, note, airing, now), to = back ?? (note && movedTo(schedule, programmes, note, now, gameStartOf(schedule)));
    if (note && to && (back || saidTwice(db, schedule, note, to, now))) {
        const moved = moveTo(db, schedule, guide, to, [...new Set([...(note.places ?? [schedule.program_start]), to.start_time])]);
        if (moved) return moved;
    }
    if (airing) writeNote(db, schedule, guide, airing, programmes, kept?.places);
    else if (note?.seen && !to) saveNote(db, schedule.id, { ...note, seen: undefined }); // not two in a row
    return schedule;
}

/** When the game a booking is for begins now; null when that is not known, undefined when it is for none. */
function gameStartOf(schedule: ScheduledRow): number | null | undefined {
    const id = scheduledDb.gameOf(schedule);
    if (!id) return undefined;
    try { return sportsDashboard.store().catalog().find(g => g.id === id)?.start ?? null; } catch (e) { return null; }
}

/** Did an update before this one put the programme there too? If not, it is noted that this one does. */
function saidTwice(db: Db, schedule: ScheduledRow, note: Note, to: Airing, now: number): boolean {
    const source = to.source_id!, gen = db.prepare<[number], { active_gen: number }>('SELECT active_gen FROM epg_state WHERE source_id = ?').get(source)?.active_gen ?? 0;
    const { seen } = note;
    if (seen && seen.source === source && near(seen.start, to.start_time)) return seen.gen !== gen && now - seen.at >= AGAIN_MS;
    saveNote(db, schedule.id, { ...note, seen: { start: to.start_time, source, gen, at: now } });
    return false;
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
