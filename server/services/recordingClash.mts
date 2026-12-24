/**
 * #12, D-28, D-42: which scheduled recordings clash and which of them keeps the connection. Split out of
 * recordingEngine.mts (audit, Dec 2026): pure over the rows it is given, reading only which of them are joins, each provider's pool and limit
 * (streamCoordinator), which providers have a channel (its links) and whether recordings share an ingest. recordingEngine.mts uses it for its list, its holds and its starts.
 */
import * as coordinator from './streamCoordinator.mts';
import type { Pool } from './streamCoordinator.mts';
import * as ingest from './ingest.mts';
import * as channelLinks from './channelLinks.mts';
import * as providerRouting from './providerRouting.mts';
import * as accounts from './providerAccounts.mts';
import { sources } from '../db.mts';
import { recordingWindow } from './recordingWindow.mts';
import type { Settings } from '../db.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

/** The settings a clash is worked out from; missing ones have the defaults the readers give them. */
export type ClashSettings = Partial<Settings>;
type Group = Set<ScheduledRow>;

/** One provider connection per recorded channel (D-28): a schedule's channel, for sharing and clashes. */
function channelKeyOf(schedule: ScheduledRow): string {
    return `${schedule.source_id}:${schedule.channel_stable_id || schedule.channel_item_id}`;
}

/** #12, D-93: recordings that can run at once (the cap): every provider's connections, one kept for watching. */
function recordingSlots(settings: ClashSettings): number {
    try { return coordinator.recordingSlots(settings); } catch (e) { return 1; }
}

/**
 * D-93: the pools a schedule's channel can be recorded from: its own provider's, and that of each enabled backup it is
 * linked to (the ones providerRouting.plan would try, whether or not one is held back just now). An expired provider
 * only when there is no other.
 */
function poolsOf(r: ScheduledRow): Set<Pool> {
    const own = coordinator.poolOf(r.source_id);
    const pools = new Set<Pool>();
    try {
        const all = sources.listParsed();
        const usable = (id: number): boolean => { const s = all.find(x => Number(x.id) === id); return !!s && !accounts.isExpired(s, accounts.getAccount(id)); };
        if (usable(Number(r.source_id))) pools.add(own);
        const key = r.channel_stable_id || providerRouting.channelIdentity(r.source_id, r.channel_item_id)?.key;
        for (const link of key ? channelLinks.usableLinks(r.source_id, key) : []) if (usable(link.backupSourceId)) pools.add(coordinator.poolOf(link.backupSourceId));
    } catch (e) { /* its own provider alone */ }
    return pools.size ? pools : new Set([own]);
}

const CLASH_LIST_MAX = 10; // ids per schedule in conflictsWith

/**
 * #12 (D-42: the recording scheduled first wins): which of two clashing schedules keeps the connection. A recording
 * already running keeps it (the rule never stops one); then a schedule someone chose (the latest choice first); then
 * the one scheduled first. A join (recordingsDb.joins: a rule's, of a broadcast that was on air already) comes after them
 * all, running or not: it gives way (recordingEngine.makeWay). -1 when a outranks b.
 */
function outranks(a: ScheduledRow, b: ScheduledRow, joins: Set<number> = scheduledDb.joins()): -1 | 0 | 1 {
    const key = (r: ScheduledRow) => [joins.has(r.id) ? 1 : 0, r.status === 'recording' ? 0 : 1, r.chosen_at ? 0 : 1, -(r.chosen_at || 0), r.created_at || 0, r.id];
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
 * cap, or than the providers that have those channels can give (D-93: each connection is put on a pool its channel is
 * on, own or linked backup), every schedule then wanted lists those on other connections. One sweep over the
 * windows' boundaries (#134), padding included. The advisory list counts a sport event's overrun (`stopsAt`); `hard`
 * stops at the guide end plus padding (`floor`), so a schedule due during another's overrun waits for a free slot and
 * starts late, as before 0567 (D-42's "a loser never records the part after the winner" is for clashes seen when scheduling).
 * A hold must be certain (0411), so `hard` takes a running recording as one that could be on any of its pools: it may
 * have moved to another provider for a while, and the start itself waits for that (requestForRecording). The advisory
 * list takes it where it is. `on`: schedules taken as on that pool (chooseProvider, trying one). Recordings of one channel on two pools
 * are two connections; one not started yet shares an open one of its channel only while that is there.
 */
function clashOutcome(rows: ScheduledRow[], settings: ClashSettings, { hard = false, on = null }: { hard?: boolean; on?: Map<number, Pool> | null } = {}): { conflicts: Map<number, number[]>; beatenBy: Map<number, number[]> } {
    const sharing = ingest.enabled(settings);
    const cap = recordingSlots(settings), joins = scheduledDb.joins();
    // Worked out only when asked: most rows never meet another.
    const placed = new Map(hard ? [] : coordinator.recordingPools());
    for (const [id, pool] of on || []) placed.set(id, pool);
    // The connection each schedule needs: its channel's, on the pool it is on when it is on one.
    const keyOf: Map<number, string> = new Map(), sampleOf: Map<string, ScheduledRow> = new Map(), openOf: Map<string, Set<string>> = new Map();
    for (const r of rows) {
        const channel = sharing ? channelKeyOf(r) : `own:${r.id}`, pool = placed.get(r.id);
        const key = pool === undefined ? channel : `${channel} on ${pool}`;
        keyOf.set(r.id, key);
        if (!sampleOf.has(key)) sampleOf.set(key, r);
        if (pool !== undefined) openOf.set(channel, (openOf.get(channel) || new Set()).add(key));
    }
    const poolsByKey: Map<string, Pool[]> = new Map();
    const poolsOfKey = (key: string): Pool[] => {
        let pools = poolsByKey.get(key);
        if (!pools) {
            const r = sampleOf.get(key)!;
            pools = placed.has(r.id) ? [placed.get(r.id)!] : [...poolsOf(r)];
            poolsByKey.set(key, pools);
        }
        return pools;
    };
    const limitOf: Map<Pool, number> = new Map();
    const limit = (pool: Pool): number => {
        if (!limitOf.has(pool)) {
            let n = 1;
            try { n = Math.max(1, coordinator.providerLimit(pool === 'primary' ? null : pool, settings)); } catch (e) { /* one */ }
            limitOf.set(pool, n);
        }
        return limitOf.get(pool)!;
    };
    /** Can each of these connections be put on a pool its channel is on, none over its limit? (A matching: one already put may move over.) */
    const fits = (keys: string[]): boolean => {
        const held: Map<Pool, string[]> = new Map();
        const put = (key: string, tried: Set<Pool>): boolean => {
            for (const pool of poolsOfKey(key)) {
                if (tried.has(pool)) continue;
                tried.add(pool);
                const on = held.get(pool) || [];
                if (on.length < limit(pool)) { held.set(pool, [...on, key]); return true; }
                for (const other of on) {
                    if (!put(other, tried)) continue;
                    held.set(pool, [...held.get(pool)!.filter(k => k !== other), key]);
                    return true;
                }
            }
            return false;
        };
        return keys.every(key => put(key, new Set()));
    };
    const overloaded = (counts: Map<string, unknown>): boolean => counts.size > cap || !fits([...counts.keys()]);
    const events: [at: number, starts: 0 | 1, row: ScheduledRow][] = [];
    for (const r of rows) {
        const w = recordingWindow(r);
        const start = w.startsAt, end = hard ? w.floor : w.stopsAt; // an overrun is shown as a clash, never held on (see above)
        if (end > start) events.push([start, 1, r], [end, 0, r]);
    }
    events.sort((x, y) => x[0] - y[0] || x[1] - y[1]); // a window ending as another starts does not overlap it
    // Live schedules grouped by the connection they need: a row is only ever compared with other groups (#138).
    const byKey: Map<string, Group> = new Map();
    /** The connections wanted now: one not started yet goes with an open one of its channel. */
    const connections = (): Map<string, Group> => {
        let all = byKey;
        for (const [channel, open] of openOf) {
            const group = byKey.get(channel), key = group && [...open].find(k => byKey.has(k));
            if (!key) continue;
            if (all === byKey) all = new Map(byKey);
            all.set(key, new Set([...byKey.get(key)!, ...group!]));
            all.delete(channel);
        }
        return all;
    };
    const found: Map<number, Set<number>> = new Map();
    const beaten: Map<number, Set<number>> = new Map();
    const bestOf: Map<string, ScheduledRow> = new Map(); // a connection's best schedule now; dropped when it leaves, found again when asked
    const best = (key: string): ScheduledRow => {
        if (!bestOf.has(key)) { let top: ScheduledRow | null = null; for (const r of byKey.get(key)!) if (!top || outranks(r, top, joins) < 0) top = r; bestOf.set(key, top!); }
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
                if (bestOf.has(key!) && outranks(r, bestOf.get(key!)!, joins) < 0) bestOf.set(key!, r);
                continue;
            }
            const group = byKey.get(key!);
            group!.delete(r);
            if (bestOf.get(key!) === r) bestOf.delete(key!);
            if (!group!.size) byKey.delete(key!);
        }
        const wanted = byKey.size < 2 ? byKey : connections();
        if (wanted.size < 2 || !overloaded(wanted)) continue;
        // Each group lists the first CLASH_LIST_MAX schedules of the other groups once, and every member shares it.
        const firstOf = new Map([...wanted].map(([key, group]) => {
            const ids: number[] = [];
            for (const r of group) { ids.push(r.id); if (ids.length >= CLASH_LIST_MAX) break; }
            return [key, ids];
        }));
        for (const [key, group] of wanted) {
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
        const admitted: Map<string, Group> = new Map(); // (one on an open connection is running, so it outranks those that join it: `best` holds)
        for (const key of [...wanted.keys()].sort((a, b) => outranks(best(a), best(b), joins))) {
            admitted.set(key, wanted.get(key)!);
            if (!overloaded(admitted)) continue;
            admitted.delete(key);
            const winners = [...admitted.keys()].map(k => best(k).id).slice(0, CLASH_LIST_MAX);
            for (const r of wanted.get(key)!) {
                const ids = beaten.get(r.id) || new Set();
                for (const id of winners) if (ids.size < CLASH_LIST_MAX) ids.add(id);
                beaten.set(r.id, ids);
            }
        }
    }
    const sorted = (map: Map<number, Set<number>>): Map<number, number[]> => new Map([...map].filter(([, ids]) => ids.size).map(([id, ids]) => [id, [...ids].sort((a, b) => a - b)]));
    return { conflicts: sorted(found), beatenBy: sorted(beaten) };
}

/**
 * The waiting schedules, not in `beatenBy`, that still wait for the winner they already lost to (`clash_winner`), with it: until that one is
 * cancelled, deleted or never started (missed), or their windows no longer overlap (recordingSchedules.holds). One of `lost` holds nobody.
 */
function storedHolds(rows: ScheduledRow[], beatenBy: Map<number, number[]>, getById: (id: number) => ScheduledRow | null | undefined, lost: Set<number> = new Set()): Map<number, number> {
    const out: Map<number, number> = new Map();
    const windowOf = (r: ScheduledRow): [number, number] => { const w = recordingWindow(r); return [w.startsAt, w.floor]; };
    for (const r of rows) {
        if (beatenBy.has(r.id) || !r.clash_winner || r.status !== 'waiting' || lost.has(r.clash_winner)) continue;
        const w = getById(r.clash_winner);
        if (!w || ['cancelled', 'missed'].includes(w.status)) continue;
        // 0412: never a hold back on one this schedule now beats (two waiting on each other would both be missed)
        if ((beatenBy.get(w.id) || (out.has(w.id) ? [out.get(w.id)!] : [])).includes(r.id)) continue;
        const [a0, a1] = windowOf(r), [b0, b1] = windowOf(w);
        if (a0 < b1 && b0 < a1) out.set(r.id, w.id);
    }
    return out;
}

/**
 * Who waits for whom: those beaten now (`clash` of the bookings given), and those held by the winner they already lost to.
 * #575: one whose winner has recorded or failed will not record unless someone chooses it (which clears its winner), so
 * it takes no connection from the others and holds nobody: a booking after it would lose its time to a recording that never comes.
 */
function waitsNow(rows: ScheduledRow[], clash: (rows: ScheduledRow[]) => Map<number, number[]>, getById: (id: number) => ScheduledRow | null | undefined): { beatenBy: Map<number, number[]>; held: Map<number, number> } {
    const lost: Set<number> = new Set();
    for (;;) {
        const beatenBy = clash(lost.size ? rows.filter(r => !lost.has(r.id)) : rows), held = storedHolds(rows, beatenBy, getById, lost);
        const more = [...held].filter(([id, winner]) => !lost.has(id) && ['completed', 'failed'].includes(getById(winner)?.status ?? ''));
        if (!more.length) return { beatenBy, held };
        for (const [id] of more) lost.add(id);
    }
}

/**
 * What a start costs the others: whether any other booking is lost (`any`), the first of those that come before it (`earlier`,
 * outranks), and whether one is lost counting also those held back for now (`some`): enough to prefer another provider, never to wait.
 */
export interface Cost { some: boolean; any: boolean; earlier: ScheduledRow | null }

/**
 * D-93: what recording `schedule` on a pool would cost the other bookings: those beaten once it runs there (a running recording is
 * never stopped, so it then comes before every one of them) that are not beaten with things as they are now (waitsNow, as holds()
 * has it). One that waits for the winner it already lost to will not record as things are, and to wait for it could be to wait for
 * each other. But it may yet record, once what holds it back is missed or cancelled, or someone chooses it: it counts in `some` alone.
 * A join is no cost to any but another join: it gives way.
 */
function costsOf(schedule: ScheduledRow, all: ScheduledRow[], settings: ClashSettings, getById: (id: number) => ScheduledRow | null | undefined): (pool: Pool) => Cost {
    const joins = scheduledDb.joins(), booked = joins.has(schedule.id) ? all : all.filter(r => !joins.has(r.id));
    const running = coordinator.recordingPools();
    const beatenOn = (from: ScheduledRow[], on: Map<number, Pool>) => clashOutcome(from, settings, { hard: true, on }).beatenBy;
    const { beatenBy: listed, held } = waitsNow(booked, from => beatenOn(from, running), getById);
    const rows = booked.filter(r => r.id === schedule.id || !held.has(r.id));
    const anyway = held.size ? beatenOn(rows, running) : listed;
    const started = [...rows.filter(r => r.id !== schedule.id), { ...schedule, status: 'recording' } as ScheduledRow];
    const known: Map<Pool, Cost> = new Map();
    return (pool) => {
        let cost = known.get(pool);
        if (!cost) {
            const on = new Map([...running, [schedule.id, pool]]), beaten = beatenOn(started, on);
            const out = rows.filter(r => r.id !== schedule.id && beaten.has(r.id) && !anyway.has(r.id));
            const lost = out.filter(r => !listed.has(r.id)).sort((a, b) => outranks(a, b, joins));
            const some = out.length > 0 || (held.size > 0 && [...beatenOn([...started, ...booked.filter(r => r.id !== schedule.id && held.has(r.id))], on).keys()].some(id => held.has(id) && !listed.has(id)));
            cost = { some, any: lost.length > 0, earlier: lost.find(r => outranks(r, schedule, joins) < 0) ?? null };
            known.set(pool, cost);
        }
        return cost;
    };
}

/**
 * D-93: the bookings that have no connection to record on, with the running recordings where they are now, and the running ones in
 * their way. Shown, not held on (a recording can end early or move): the start itself waits for the connection.
 */
function shutOut(rows: ScheduledRow[], settings: ClashSettings): Map<number, number[]> {
    const pools = coordinator.recordingPools();
    if (!pools.size) return new Map();
    const running = new Set(rows.filter(r => r.status === 'recording' && pools.has(r.id)).map(r => r.id));
    const out: Map<number, number[]> = new Map();
    for (const [id, winners] of clashOutcome(rows, settings, { hard: true, on: pools }).beatenBy) {
        const row = rows.find(r => r.id === id)!, own = poolsOf(row);
        const holding = winners.filter(w => running.has(w) && own.has(pools.get(w)!));
        if (!running.has(id) && holding.length) out.set(id, holding);
    }
    return out;
}

export {
    channelKeyOf, recordingSlots, costsOf, waitsNow, shutOut, outranks, clashOutcome, CLASH_LIST_MAX
};
