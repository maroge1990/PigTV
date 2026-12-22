/**
 * #12, D-28, D-42: which scheduled recordings clash and which of them keeps the connection. Split out of
 * recordingEngine.mts (audit, Dec 2026): pure over the rows it is given, reading only each provider's pool and limit
 * (streamCoordinator) and whether recordings share an ingest. recordingEngine.mts uses it for its list, its holds and its starts.
 */
import * as coordinator from './streamCoordinator.mts';
import type { Pool } from './streamCoordinator.mts';
import * as ingest from './ingest.mts';
import { recordingWindow } from './recordingWindow.mts';
import type { Settings } from '../db.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

/** The settings a clash is worked out from; missing ones have the defaults the readers give them. */
export type ClashSettings = Partial<Settings>;

/** One provider connection per recorded channel (D-28): a schedule's channel, for sharing and clashes. */
function channelKeyOf(schedule: ScheduledRow): string {
    return `${schedule.source_id}:${schedule.channel_stable_id || schedule.channel_item_id}`;
}

/** #12: recordings that can run at once (the cap). */
function recordingSlots(settings: ClashSettings): number {
    const slots = Math.floor(Number(settings.maxConcurrentRecordings)); // a saved value can be text
    return Number.isFinite(slots) && slots >= 1 ? slots : 1; // the default (db.mts) for anything that is not a number of recordings
}

const CLASH_LIST_MAX = 10; // ids per schedule in conflictsWith

/**
 * #12 (D-42: the recording scheduled first wins): which of two clashing schedules keeps the connection. A recording
 * already running keeps it (the rule never stops one); then a schedule someone chose (the latest choice first); then
 * the one scheduled first. -1 when a outranks b.
 */
function outranks(a: ScheduledRow, b: ScheduledRow): -1 | 0 | 1 {
    const key = (r: ScheduledRow) => [r.status === 'recording' ? 0 : 1, r.chosen_at ? 0 : 1, -(r.chosen_at || 0), r.created_at || 0, r.id];
    const x = key(a), y = key(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
    return 0;
}

/**
 * #12 (D-28: clashes are shown when scheduling, never silent): for each schedule, up to CLASH_LIST_MAX ids of the
 * others it clashes with; and (D-42, `beatenBy`) for each that loses a clash, the ids of those that win it: at an
 * overloaded moment the connections are given out in rank order (outranks, by each connection's best schedule), and
 * every schedule on a connection that does not fit is beaten by those given one. Each schedule needs a connection (its channel's, shared by that channel's schedules when
 * recordings share an ingest; its own when they do not, #135); at a moment when more connections are wanted than the
 * cap, or than a provider pool's limit for the schedules on it (#136: a backup is not counted, so this may warn when
 * a backup could have helped), every schedule then wanted lists those on other connections. One sweep over the
 * windows' boundaries (#134), padding included. The advisory list counts a sport event's overrun (`stopsAt`); `hard`
 * stops at the guide end plus padding (`floor`), so a schedule due during another's overrun waits for a free slot and
 * starts late, as before 0567 (D-42's "a loser never records the part after the winner" is for clashes seen when scheduling).
 */
function clashOutcome(rows: ScheduledRow[], settings: ClashSettings, { hard = false }: { hard?: boolean } = {}): { conflicts: Map<number, number[]>; beatenBy: Map<number, number[]> } {
    const sharing = ingest.enabled(settings);
    // 0411 (0410 Codex round 1, high): a hold must be certain, so only the recording limit decides who waits (`hard`),
    // as it alone decides starts between recordings: a backup may carry what the primary has no room for, and the
    // coordinator does not count recordings against a provider's limit. The advisory list stays cautious (#136).
    const poolsBind = !hard;
    const keyOf = new Map(rows.map(r => [r.id, sharing ? channelKeyOf(r) : `own:${r.id}`]));
    const poolOfKey: Map<string, unknown> = new Map();
    const limitOf: Map<unknown, number> = new Map();
    for (const r of rows) {
        let pool: Pool = 'primary';
        try { pool = coordinator.poolOf(r.source_id); } catch (e) { /* one pool */ }
        poolOfKey.set(keyOf.get(r.id)!, pool);
        if (!limitOf.has(pool)) {
            let limit = Infinity;
            try { if (poolsBind) limit = coordinator.providerLimit(r.source_id, settings); } catch (e) { /* unknown: the cap alone */ }
            limitOf.set(pool, Math.max(1, limit));
        }
    }
    const cap = recordingSlots(settings);
    const overloaded = (counts: Map<string, unknown>): boolean => {
        if (counts.size > cap) return true;
        const perPool: Map<unknown, number> = new Map();
        for (const key of counts.keys()) {
            const pool = poolOfKey.get(key);
            const n = (perPool.get(pool) || 0) + 1;
            if (n > limitOf.get(pool)!) return true;
            perPool.set(pool, n);
        }
        return false;
    };
    const events: [at: number, starts: 0 | 1, row: ScheduledRow][] = [];
    for (const r of rows) {
        const w = recordingWindow(r);
        const start = w.startsAt, end = hard ? w.floor : w.stopsAt; // an overrun is shown as a clash, never held on (see above)
        if (end > start) events.push([start, 1, r], [end, 0, r]);
    }
    events.sort((x, y) => x[0] - y[0] || x[1] - y[1]); // a window ending as another starts does not overlap it
    // Live schedules grouped by the connection they need: a row is only ever compared with other groups (#138).
    const byKey: Map<string, Set<ScheduledRow>> = new Map();
    const found: Map<number, Set<number>> = new Map();
    const beaten: Map<number, Set<number>> = new Map();
    const bestOf: Map<string, ScheduledRow> = new Map(); // a connection's best schedule now; dropped when it leaves, found again when asked
    const best = (key: string): ScheduledRow => {
        if (!bestOf.has(key)) { let top: ScheduledRow | null = null; for (const r of byKey.get(key)!) if (!top || outranks(r, top) < 0) top = r; bestOf.set(key, top!); }
        return bestOf.get(key)!;
    };
    for (let i = 0; i < events.length;) {
        const t = events[i]![0];
        for (; i < events.length && events[i]![0] === t; i++) {
            const [, starts, r] = events[i]!;
            const key = keyOf.get(r.id);
            if (starts) {
                if (!byKey.has(key!)) byKey.set(key!, new Set());
                byKey.get(key!)!.add(r);
                if (bestOf.has(key!) && outranks(r, bestOf.get(key!)!) < 0) bestOf.set(key!, r);
                continue;
            }
            const group = byKey.get(key!);
            group!.delete(r);
            if (bestOf.get(key!) === r) bestOf.delete(key!);
            if (!group!.size) byKey.delete(key!);
        }
        if (byKey.size < 2 || !overloaded(byKey)) continue;
        // Each group lists the first CLASH_LIST_MAX schedules of the other groups once, and every member shares it.
        const firstOf = new Map([...byKey].map(([key, group]) => {
            const ids: number[] = [];
            for (const r of group) { ids.push(r.id); if (ids.length >= CLASH_LIST_MAX) break; }
            return [key, ids];
        }));
        for (const [key, group] of byKey) {
            const others: number[] = [];
            for (const [other, ids] of firstOf) {
                if (other === key) continue;
                for (const id of ids) { others.push(id); if (others.length >= CLASH_LIST_MAX) break; }
                if (others.length >= CLASH_LIST_MAX) break;
            }
            for (const r of group) {
                const ids = found.get(r.id) || new Set();
                if (ids.size >= CLASH_LIST_MAX) continue;
                for (const id of others) { ids.add(id); if (ids.size >= CLASH_LIST_MAX) break; }
                found.set(r.id, ids);
            }
        }
        // D-42: connections in rank order while they fit; the rest are beaten by those that got one.
        const admitted: Map<string, Set<ScheduledRow>> = new Map();
        for (const key of [...byKey.keys()].sort((a, b) => outranks(best(a), best(b)))) {
            admitted.set(key, byKey.get(key)!);
            if (!overloaded(admitted)) continue;
            admitted.delete(key);
            const winners = [...admitted.keys()].map(k => best(k).id).slice(0, CLASH_LIST_MAX);
            for (const r of byKey.get(key)!) {
                const ids = beaten.get(r.id) || new Set();
                for (const id of winners) if (ids.size < CLASH_LIST_MAX) ids.add(id);
                beaten.set(r.id, ids);
            }
        }
    }
    const sorted = (map: Map<number, Set<number>>): Map<number, number[]> => new Map([...map].filter(([, ids]) => ids.size).map(([id, ids]) => [id, [...ids].sort((a, b) => a - b)]));
    return { conflicts: sorted(found), beatenBy: sorted(beaten) };
}

export {
    channelKeyOf, recordingSlots, outranks, clashOutcome, CLASH_LIST_MAX
};
