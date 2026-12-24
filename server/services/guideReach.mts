/**
 * How far ahead a source's guide reaches, for the "guide running out" alert (syncService.checkGuide), and whether a new one
 * was cut short, for the hold on it (guideWrite.mts). #629: both went by the last programme's end, so four channels listing
 * a year ahead hid that all the others ran out, and once they were gone every new guide was held.
 */
import { getDb } from '../db/sqlite.mts';

/** The channels listing furthest ahead that do not count: up to one in twenty. */
const STRAY = 0.05;

/** The end that one in twenty of a guide's channels reaches, from each channel's last end. 0 for no channels. */
export function reachOf(ends: Iterable<number>): number {
    const sorted = [...ends].sort((a, b) => b - a);
    return sorted[Math.ceil(sorted.length * STRAY) - 1] ?? 0;
}

const CUT_FROM_MS = 12 * 3600e3;
const middle = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1]!;

/**
 * Whether most channels lose more than half of what they had ahead: `before` and `after` are the guides' last ends by channel.
 * Each channel is held against itself, and only one in both guides that had 12 h or more ahead, so a channel that comes,
 * goes or lists a year ahead decides nothing (a guide missing many is held by its size). A hold ends by itself: the old
 * guide has less ahead every hour. The middle reach of those channels in the two guides, or null.
 */
export function cutShort(before: Map<string, number>, after: Map<string, number>, now: number): { from: number; to: number } | null {
    const pairs = [...before].filter(([id, end]) => end - now >= CUT_FROM_MS && after.has(id)).map(([id, end]) => [end - now, after.get(id)! - now] as const);
    if (pairs.filter(([from, to]) => to < from / 2).length <= pairs.length / 2) return null;
    return { from: middle(pairs.map(p => p[0])), to: middle(pairs.map(p => p[1])) };
}

/** Each channel's last programme end in a generation of a source's guide. */
export function lastEnds(sourceId: number, gen: number): Map<string, number> {
    return new Map(getDb().prepare<[number, number], { id: string; stop: number }>(`SELECT channel_id AS id, MAX(end_time) AS stop
        FROM epg_programs WHERE source_id = ? AND gen = ? GROUP BY channel_id`).all(sourceId, gen).map(r => [r.id, r.stop]));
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
    const ends = lastEnds(sourceId, gen);
    if (!ends.size) return null;
    const until = reachOf(ends.values());
    remember(sourceId, gen, until);
    return until;
}
