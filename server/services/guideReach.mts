/**
 * How far ahead a source's guide reaches: what the "much shorter guide" hold (guideWrite.mts) and the "guide running out"
 * alert (syncService.checkGuide) judge it by. #629: it was the last programme's end, so four channels listing a year ahead
 * hid that all the others ran out, and once they were gone every new guide was held.
 */
import { getDb } from '../db/sqlite.mts';

/** The channels listing furthest ahead that do not count: up to one in twenty. */
const STRAY = 0.05;

/** The end that one in twenty of a guide's channels reaches, from each channel's last end. 0 for no channels. */
export function reachOf(lastEnds: Iterable<number>): number {
    const ends = [...lastEnds].sort((a, b) => b - a);
    return ends[Math.ceil(ends.length * STRAY) - 1] ?? 0;
}

/** Each source's last answer: the rows of a generation on screen do not change, and reading them all takes 0.2 s in production. */
const kept = new Map<number, { gen: number; until: number }>();

/** The reach of the generation just written, known without reading it back. */
export function remember(sourceId: number, gen: number, until: number): void {
    kept.set(sourceId, { gen, until });
}

/** The reach of this generation of a source's guide; null when it has no programmes. */
export function reach(sourceId: number, gen: number): number | null {
    const known = kept.get(sourceId);
    if (known?.gen === gen) return known.until;
    const ends = getDb().prepare<[number, number], { stop: number }>(`SELECT MAX(end_time) AS stop FROM epg_programs
        WHERE source_id = ? AND gen = ? GROUP BY channel_id`).all(sourceId, gen).map(r => r.stop);
    if (!ends.length) return null;
    const until = reachOf(ends);
    remember(sourceId, gen, until);
    return until;
}
