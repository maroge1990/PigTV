/**
 * How far ahead a source's guide reaches, for the "guide running out" alert (syncService.checkGuide), and whether a new one
 * lists much less of what is to come, for the hold on it (guideWrite.mts). #629: both went by the last programme's end, so
 * four channels listing a year ahead hid that all the others ran out, and once they were gone every new guide was held.
 * Both work from `ends`: the last programme end of each guide channel, in no order.
 */
import { getDb } from '../db/sqlite.mts';

const HOUR_MS = 3600e3;
/** The channels listing furthest ahead that do not count for the alert: up to one in twenty. */
const STRAY = 0.05;
/** What a channel lists beyond three days counts for nothing in the hold. */
const FAR_MS = 72 * HOUR_MS;
/** A new guide with less than this share of the hours still to come is held... */
const LESS = 0.7;
/** ... unless the one on screen has less than this left on the average channel: it is not worth keeping. */
const RUN_OUT_MS = 6 * HOUR_MS;

/** The end that one in twenty of a guide's channels reaches. 0 for no channels. */
export function reachOf(ends: number[]): number {
    const sorted = [...ends].sort((a, b) => b - a);
    return sorted[Math.ceil(sorted.length * STRAY) - 1] ?? 0;
}

/** The time ahead of all channels added up. */
const aheadOf = (ends: number[], now: number): number => ends.reduce((sum, end) => sum + Math.min(FAR_MS, Math.max(0, end - now)), 0);
/** Whether `after` has under `share` of the time still to come in `before`; never when `before` is hardly worth keeping. */
export function lessThan(before: number[], after: number[], now: number, share: number): boolean {
    const from = aheadOf(before, now);
    return before.length > 0 && from / before.length >= RUN_OUT_MS && aheadOf(after, now) < from * share;
}

/**
 * Whether the guide with `after` has much less to come than the one with `before`, channels it leaves out included: the time
 * ahead of all channels added up. Not channel by channel, so one whose id the provider changes is not lost. Both as the
 * average for a channel of the old guide, or null when it has not.
 */
export function muchLess(before: number[], after: number[], now: number): { from: number; to: number } | null {
    if (!lessThan(before, after, now, LESS)) return null;
    return { from: aheadOf(before, now) / before.length, to: aheadOf(after, now) / before.length };
}

/** Each source's guide on screen: its rows do not change, and reading them all holds the server for about half a second. */
const kept = new Map<number, { gen: number; ends: number[] }>();

/** The generation just written and on screen, known without reading it back. */
export function remember(sourceId: number, gen: number, ends: number[]): void {
    kept.set(sourceId, { gen, ends });
}

/** Its guide is taken away: the next one can have the same generation. */
export function forget(sourceId: number): void {
    kept.delete(sourceId);
}

/** The ends in the generation of a source's guide that is on screen. */
export function endsOf(sourceId: number, gen: number): number[] {
    const known = kept.get(sourceId);
    if (known?.gen === gen) return known.ends;
    const ends = getDb().prepare<[number, number], { stop: number }>(`SELECT MAX(end_time) AS stop FROM epg_programs
        WHERE source_id = ? AND gen = ? GROUP BY channel_id`).all(sourceId, gen).map(r => r.stop);
    if (ends.length) remember(sourceId, gen, ends);
    return ends;
}
