/**
 * #630: what a guide's own faults do to its entries. One that cannot be stored (a time that cannot be read, no channel) is left
 * out and counted, where it used to end the whole update; a programme without an end gets one; and a file that stops part-way
 * is told from a whole one. Used by loadEpgFile (guideWrite.mts).
 */
import crypto from 'node:crypto';
import { getDb } from '../db/sqlite.mts';
import { lessThan } from './guideReach.mts';

const HOUR_MS = 3600e3;
/** A programme without an end, whose channel lists nothing for this long after it starts, is left out: when it ends is not known. */
const LONGEST_MS = 12 * HOUR_MS;
/** Programmes given their end in one write. */
const SLICE = 1000;

const isTime = (d: unknown): d is Date => d instanceof Date && Number.isFinite(d.getTime());
const isId = (id: unknown): boolean => id !== undefined && id !== null && String(id).trim() !== '';

/** A programme that can be stored: it has a channel and a start. */
export const usableProgramme = (p: { channelId?: unknown; start?: unknown }): boolean => isId(p.channelId) && isTime(p.start);
/** A guide channel that can be stored: it has an id. */
export const usableChannel = (ch: { id?: unknown }): boolean => isId(ch.id);
/** A programme's end, or 0 when the guide gives none that can be read (see endProgrammes). */
export const endOf = (p: { stop?: unknown }): number => (isTime(p.stop) ? p.stop.getTime() : 0);

/** A programme written without an end: its row, its channel and when it starts. */
export interface Endless { row: number | bigint; channelId: string; start: number }

/**
 * Give the programmes of a generation that have no end the start of the channel's next one, as XMLTV means it. The last on its
 * channel, or one before a long gap, is deleted. Returns how many were, and tells `ended` each end given.
 */
export async function endProgrammes(sourceId: number, gen: number, endless: Endless[], ended: (channelId: string, end: number) => void): Promise<number> {
    const db = getDb();
    const next = db.prepare<[string, number, number, number], { start: number }>(`SELECT start_time AS start FROM epg_programs INDEXED BY idx_epg_channel_time
        WHERE channel_id = ? AND start_time > ? AND source_id = ? AND gen = ? ORDER BY start_time LIMIT 1`);
    const end = db.prepare('UPDATE epg_programs SET end_time = ? WHERE id = ?'), drop = db.prepare('DELETE FROM epg_programs WHERE id = ?');
    let dropped = 0;
    for (let i = 0; i < endless.length; i += SLICE) {
        db.transaction(() => {
            for (const p of endless.slice(i, i + SLICE)) {
                const start = next.get(p.channelId, p.start, sourceId, gen)?.start;
                if (start && start - p.start <= LONGEST_MS) { end.run(start, p.row); ended(p.channelId, start); }
                else { drop.run(p.row); dropped++; }
            }
        })();
        await new Promise(resolve => setImmediate(resolve));
    }
    return dropped;
}

/** A guide without its closing tag that has this share of the channels and of the time still to come lacks only the tag. */
const NEARLY_ALL = 0.99;
const closedKey = (sourceId: number) => `guide_closed:${sourceId}`;
const addressMark = (url: string) => crypto.createHash('sha256').update(url).digest('hex').slice(0, 16);

/**
 * Whether a guide stops part-way: it has no closing tag, where the last one from this address had. A provider that never sends one
 * is not held for it, nor is one with as many channels listing as far ahead as the one on screen (`after` and `onScreen`: the
 * channels' ends: only the tag is missing), nor is any once that one runs out: part of one is better then.
 * `closed` is undefined when the reader does not say.
 */
export function cutOff(sourceId: number, url: string, closed: boolean | undefined, after: number[], onScreen: () => number[]): boolean {
    if (closed !== false || getDb().prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(closedKey(sourceId))?.value !== addressMark(url)) return false;
    const now = Date.now(), before = onScreen();
    const channels = (ends: number[]) => ends.filter(end => end > now).length;
    return lessThan(before, after, now, NEARLY_ALL) || (channels(after) < channels(before) * NEARLY_ALL && lessThan(before, [], now, 1));
}

/**
 * The guide now on screen: where it came from, if it had its closing tag. One without it changes nothing, so the next is still judged,
 * unless an admin `accepted` it.
 */
export function rememberClosed(sourceId: number, url: string, closed: boolean | undefined, accepted: boolean): void {
    if (closed || (closed === false && accepted)) getDb().prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(closedKey(sourceId), closed ? addressMark(url) : '');
}

/** Its guide is taken away: nothing to hold the next one against. */
export function forgetClosed(sourceId: number): void {
    getDb().prepare('DELETE FROM meta WHERE key = ?').run(closedKey(sourceId));
}
