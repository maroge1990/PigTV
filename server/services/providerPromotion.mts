/**
 * #15: making a backup provider the primary keeps the curated lineup.
 *
 * The lineup (which channels are shown, their numbers, favourites, guide matches, series rules and pending
 * recordings) is keyed on the primary's channel identities, so a new primary started from nothing: if Strong8K
 * went, ~1,100 chosen channels, their numbers and the rest had to be rebuilt by hand. The linker (channelLinks.mts)
 * already knows, for each shown primary channel, the same channel at each backup. `plan` turns those links into a
 * mapping from the old primary's keys to the keys the backup's channels will have once it is the primary, and
 * reports what would and would not carry over (the dry run). 0374: `switchTo` keeps that mapping when the order makes
 * the backup the primary, and `applyIfPlanned` uses it the moment the new primary's channel list is written
 * (syncService, before channel numbers are refreshed): the carried channels are shown and every other one hidden,
 * and the numbers, favourites, guide matches, series rules and pending recordings move to the new keys. The old
 * primary keeps its own record of hidden channels (hiddenChannels.mts), so moving back restores it.
 *
 * Only a usable link (auto, approved or manual) carries a channel, best rank first, and only to a channel in the
 * backup's own playlist (backup_channels.listed): the channels an M3U backup adds from the provider's whole list
 * (0183) would not be there. Rows synced before 0372 have no listing (`listingUnknown`), and are counted as listed.
 *
 * A backup channel's key as a primary channel follows stableIds.mts: `s<id>` for a provider stream id, else the
 * hash the backup row was keyed by. Nothing here reads a stream URL.
 */
import * as sqlite from '../db/sqlite.mts';
import { sources } from '../db.mts';
import type { Db } from '../db/types.mts';
import { LISTED_SQL } from './channelNumbers.mts';
import { bumpLineupRev } from './libraryRev.mts';
import * as hiddenChannels from './hiddenChannels.mts';
import * as epgMapping from './epgMapping.mts';

const { getDb } = sqlite;

const USABLE = "('auto', 'approved', 'manual')";
const MISSING_LISTED = 50;

/** The key a backup stream has once its provider is the primary. */
const keyOf = (streamId: unknown) => (/^\d+$/.test(String(streamId)) ? `s${streamId}` : String(streamId));

/**
 * What making `toId` the primary in place of `fromId` would carry over. Pure read.
 * Returns { report, mapping } (mapping: old key -> new key, for the shown channels that carry).
 */
function plan(fromId: number, toId: number, db: Db = getDb()) {
    fromId = Number(fromId); toId = Number(toId);
    const listed = new Map();
    // A row with no identity is a `### SECTION ###` line (stableIds.mts): nothing to play, nothing to carry.
    for (const r of db.prepare(`SELECT p.stable_id AS k, p.name FROM playlist_items p
            WHERE ${LISTED_SQL} AND p.source_id = ? AND p.stable_id IS NOT NULL AND p.stable_id <> ''
            ORDER BY COALESCE(p.sort_order, 999999999), p.name, p.id`).all(fromId) as any[]) {
        if (!listed.has(r.k)) listed.set(r.k, r.name);
    }
    const mapping = new Map();
    let listingUnknown = false;
    let notInPlaylist = 0;
    const links = db.prepare(`SELECT l.primary_key AS k, l.backup_stream_id AS stream, b.listed, b.stream_id AS present
        FROM channel_links l
        LEFT JOIN backup_channels b ON b.source_id = l.backup_source_id AND b.stream_id = l.backup_stream_id
        WHERE l.primary_source_id = ? AND l.backup_source_id = ? AND l.status IN ${USABLE}
        ORDER BY l.rank`).all(fromId, toId) as any[];
    const outside = new Set();
    for (const l of links) {
        if (mapping.has(l.k) || !listed.has(l.k) || l.present == null) continue;
        if (l.listed === 0) { outside.add(l.k); continue; }
        if (l.listed == null) listingUnknown = true;
        mapping.set(l.k, keyOf(l.stream));
    }
    for (const k of outside) if (!mapping.has(k)) notInPlaylist++;

    const missing = [...listed.keys()].filter(k => !mapping.has(k));
    const pending = new Set(db.prepare(`SELECT DISTINCT primary_key AS k FROM channel_links
        WHERE primary_source_id = ? AND backup_source_id = ? AND status = 'pending'`).all(fromId, toId).map((r: any) => r.k));
    const carried = (keys: string[]) => keys.filter((k: string) => mapping.has(k)).length;

    const numbered = db.prepare('SELECT channel_key AS k FROM channel_numbers WHERE source_id = ?').all(fromId).map((r: any) => r.k);
    const favourites = db.prepare(`SELECT COALESCE(stable_id, item_id) AS k FROM favorites WHERE source_id = ? AND item_type = 'channel'`).all(fromId).map((r: any) => r.k);
    const guideMatches = db.prepare('SELECT channel_key AS k FROM epg_mappings WHERE source_id = ?').all(fromId).map((r: any) => r.k);
    const rules = tableExists(db, 'recording_rules')
        ? db.prepare(`SELECT COALESCE(channel_stable_id, channel_item_id) AS k FROM recording_rules
            WHERE kind = 'series' AND source_id = ?`).all(fromId).map((r: any) => r.k) : [];
    const schedules = tableExists(db, 'scheduled_recordings')
        ? db.prepare(`SELECT COALESCE(channel_stable_id, channel_item_id) AS k FROM scheduled_recordings
            WHERE source_id = ? AND status IN ('scheduled', 'waiting')`).all(fromId).map((r: any) => r.k) : [];

    const report = {
        fromSourceId: fromId, toSourceId: toId,
        // 0374: a provider that was the primary before keeps its own record of what was shown; that decides.
        visibility: ownRecord(db, toId) ? 'own' : 'carried',
        shown: { total: listed.size, carried: mapping.size },
        missing: {
            count: missing.length,
            withPendingMatch: missing.filter(k => pending.has(k)).length,
            onlyOutsidePlaylist: notInPlaylist,
            names: missing.slice(0, MISSING_LISTED).map(k => listed.get(k))
        },
        numbers: { total: numbered.filter((k: string) => listed.has(k)).length, carried: carried(numbered) },
        favourites: { total: favourites.length, carried: carried(favourites) },
        guideMatches: { total: guideMatches.length, carried: carried(guideMatches) },
        seriesRules: { total: rules.length, carried: carried(rules) },
        schedules: { total: schedules.length, carried: carried(schedules) },
        listingUnknown
    };
    return { report, mapping };
}

const wasPrimaryKey = (sourceId: number) => `was_primary:${sourceId}`;

/**
 * Whether `sourceId` has its own record of what it showed, from an earlier time as the primary (hiddenChannels.mts): one
 * that hid nothing has an empty one. Its hidden rows count for a time before the mark was kept.
 */
function ownRecord(db: Db, sourceId: number) {
    if (db.prepare('SELECT 1 FROM meta WHERE key = ?').get(wasPrimaryKey(Number(sourceId)))) return true;
    return tableExists(db, 'hidden_channels')
        && !!db.prepare('SELECT 1 FROM hidden_channels WHERE source_id = ? LIMIT 1').get(Number(sourceId));
}

function tableExists(db: Db, name: string) {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
}

const backupIds = (db: Db): number[] => db.prepare<[], { id: number }>(`SELECT id FROM app_sources
    WHERE json_extract(data, '$.role') = 'backup' AND json_extract(data, '$.type') <> 'epg' ORDER BY id`).all().map(r => r.id);

/** The current primary provider's id (the first card), or null. */
function currentPrimary(db = getDb()) {
    for (const r of db.prepare<unknown[], { id: number; data: string }>('SELECT id, data FROM app_sources ORDER BY id').all()) {
        try {
            const s = JSON.parse(r.data);
            if (s.type !== 'epg' && s.role !== 'backup') return r.id;
        } catch { /* skip */ }
    }
    return null;
}

const LEFT_KEPT_MS = 30 * 24 * 60 * 60 * 1000; // as long as a channel number is kept for a channel that is gone

/**
 * `provider_promotions` is all that a version before this one reads: a plan is there only until its new primary's first
 * complete import, when applying it in full is right. What only this version knows is in tables of its own:
 * - lineup_plans: while a lineup waits to move, its plan for every backup (the one made the primary is `waiting`), so
 *   another can take over before the first has imported anything. `imported`: it has, with none of its matches listed.
 * - lineup_left: matched channels the new primary did not list yet, and (`user_id`) one person's star that found its
 *   place taken. `show`: the channel is put on screen when it comes.
 * - recording_moves: where a recording that was running at the move can carry on.
 */
function ensure(db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS provider_promotions (
        to_source_id INTEGER PRIMARY KEY, from_source_id INTEGER NOT NULL, mapping TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS lineup_plans (
        from_source_id INTEGER NOT NULL, to_source_id INTEGER NOT NULL, mapping TEXT NOT NULL, report TEXT NOT NULL, own_record INTEGER NOT NULL,
        waiting INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (from_source_id, to_source_id));
    CREATE TABLE IF NOT EXISTS lineup_left (
        to_source_id INTEGER NOT NULL, from_source_id INTEGER NOT NULL, old_key TEXT NOT NULL, new_key TEXT NOT NULL, user_id INTEGER NOT NULL DEFAULT 0,
        show INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (to_source_id, from_source_id, old_key, user_id));
    CREATE TABLE IF NOT EXISTS recording_moves (
        schedule_id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, stable_id TEXT NOT NULL, item_id TEXT NOT NULL)`);
    // #182: whether the target had its own earlier lineup, decided when the plan is stored (an import can make a record).
    try { db.exec('ALTER TABLE provider_promotions ADD COLUMN own_record INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* present */ }
}

type Pairs = [oldKey: string, newKey: string][];
interface PlanRow { fromId: number; toId: number; mapping: string; report: string; own: number; imported: number }
const PLAN_COLUMNS = 'from_source_id AS fromId, to_source_id AS toId, mapping, report, own_record AS own, imported';
/** A lineup still on its old primary: { fromId, toId }, its matches, and whether the new one has imported without any. */
export interface Waiting { fromId: number; toId: number; pairs: Pairs; own: boolean; imported: boolean }

/** #180: the lineup waiting for its new primary's first complete sync, or null. */
function pending(db: Db = getDb()): Waiting | null {
    ensure(db);
    const promoted = db.prepare<[], { fromId: number; toId: number; mapping: string; own: number }>(
        'SELECT from_source_id AS fromId, to_source_id AS toId, mapping, own_record AS own FROM provider_promotions LIMIT 1').get();
    const row = db.prepare<[], PlanRow>(`SELECT ${PLAN_COLUMNS} FROM lineup_plans WHERE waiting = 1`).get();
    if (row) {
        const pairs = JSON.parse(row.mapping) as Pairs;
        // An older version, run in between, may have used the plan or changed the order: then what is kept here is void.
        const sound = currentPrimary(db) === row.toId && (row.imported === 1
            || (pairs.length ? promoted?.fromId === row.fromId && promoted.toId === row.toId : !hasChannels(db, row.toId)));
        if (sound) return { fromId: row.fromId, toId: row.toId, pairs, own: row.own === 1, imported: row.imported === 1 };
        db.transaction(() => {
            db.prepare('DELETE FROM lineup_plans').run();
            if (pairs.length) sources.keep(row.fromId); // what that version left on it does not move by itself any more
        })();
    }
    return promoted ? { fromId: promoted.fromId, toId: promoted.toId, pairs: JSON.parse(promoted.mapping) as Pairs, own: promoted.own === 1, imported: false } : null;
}

const hasChannels = (db: Db, sourceId: number) => !!db.prepare(`SELECT 1 FROM playlist_items WHERE source_id = ? AND type = 'live' LIMIT 1`).get(sourceId);

/** Nothing waits any more: the old primary was put back first, the lineup has moved, or it was given up. */
function clear(db: Db = getDb()) {
    ensure(db);
    db.transaction(() => { db.prepare('DELETE FROM provider_promotions').run(); db.prepare('DELETE FROM lineup_plans').run(); })();
}

/** A dry run's report. `kept`: the providers being deleted that then stay, as what is on them does not go to the new primary. */
type Report = ReturnType<typeof plan>['report'] & { kept?: string[] };

const planFor = (db: Db, fromId: number, toId: number) => db.prepare<[number, number], PlanRow>(`SELECT ${PLAN_COLUMNS} FROM lineup_plans WHERE from_source_id = ? AND to_source_id = ?`).get(fromId, toId);

/** The matches left for a later import of the primary that a star, booking or series rule still waits on, by the provider they are on. */
function awaited(db: Db): { fromId: number; key: string }[] {
    const main = currentPrimary(db);
    if (main === null) return [];
    const left = db.prepare<[number, number], { fromId: number; key: string; userId: number }>(`SELECT from_source_id AS fromId, old_key AS key, user_id AS userId
        FROM lineup_left WHERE to_source_id = ? AND created_at >= ?`).all(main, Date.now() - LEFT_KEPT_MS);
    if (!left.length) return [];
    // Read once into sets: a check per match took 90 ms with 1,200 of them, and this runs every minute.
    const used = new Set<string>(); // `<provider>:<user, 0 for the channel itself>:<key>`
    for (const f of db.prepare<[], { s: number; u: number; k: string }>(`SELECT source_id AS s, user_id AS u, COALESCE(stable_id, item_id) AS k FROM favorites WHERE item_type = 'channel'`).all()) {
        used.add(`${f.s}:${f.u}:${f.k}`).add(`${f.s}:0:${f.k}`);
    }
    for (const [table, where] of [['scheduled_recordings', "status IN ('scheduled', 'waiting')"], ['recording_rules', "kind = 'series'"]] as const) {
        if (!tableExists(db, table)) continue;
        for (const r of db.prepare<[], { s: number; k: string }>(`SELECT source_id AS s, COALESCE(channel_stable_id, channel_item_id) AS k FROM ${table} WHERE ${where}`).all()) used.add(`${r.s}:0:${r.k}`);
    }
    return left.filter(l => used.has(`${l.fromId}:${l.userId}:${l.key}`));
}

/** Whether something of a person's that is to move to the primary is still on this provider and needs it: then it is not deleted. */
function neededBy(sourceId: number, db: Db = getDb()): boolean {
    const waiting = pending(db);
    return (waiting?.fromId === sourceId && waiting.pairs.length > 0) || awaited(db).some(a => a.fromId === sourceId);
}

/**
 * The providers being deleted whose lineup would be stranded if `toId` became the primary: what still had to move from them
 * is matched to the present one, not to `toId`. They are not deleted then. `matched`: the waiting lineup has a plan for `toId`.
 */
function strandedBy(toId: number, waiting: Waiting | null, matched: boolean, db: Db): { id: number; name: string }[] {
    const ids = new Set(awaited(db).map(a => a.fromId));
    if (waiting?.pairs.length && (waiting.imported || !matched)) ids.add(waiting.fromId);
    ids.delete(toId);
    return [...ids].flatMap(id => db.prepare<[number], { id: number; name: string }>(`SELECT id, json_extract(data, '$.name') AS name FROM app_sources
        WHERE id = ? AND json_extract(data, '$.removing') = json_extract(data, '$.updated_at')`).all(id));
}

/**
 * `toId`, a backup, is about to be the primary: keep the plan for it (the caller saves the new roles in the same
 * transaction). A lineup still waiting has not left its old primary, whose channels may be out of the library by now: its
 * plan for `toId` is the one made at the first switch. Once the present primary has imported, though, it has been in use:
 * its own lineup is the one that goes on, and what waited stays where it is. Returns the plan's report, or null when
 * nothing is to move.
 */
function switchTo(toId: number, db: Db = getDb()): Report | null {
    ensure(db);
    const from = currentPrimary(db);
    if (from === null || from === toId || !backupIds(db).includes(toId)) return null;
    const waiting = pending(db);
    const unmoved = waiting && !waiting.imported ? waiting : null;
    return db.transaction(() => {
        const fromId = unmoved ? unmoved.fromId : from;
        const add = (id: number) => {
            const { report, mapping } = plan(fromId, id, db);
            db.prepare('INSERT INTO lineup_plans (from_source_id, to_source_id, mapping, report, own_record) VALUES (?, ?, ?, ?, ?)')
                .run(fromId, id, JSON.stringify([...mapping.entries()]), JSON.stringify(report), report.visibility === 'own' ? 1 : 0);
        };
        if (!unmoved) {
            // Put back first, it still has its own numbers: those given since to the one it takes over from are not carried.
            if (waiting?.fromId === toId) db.prepare('DELETE FROM channel_numbers WHERE source_id = ?').run(from);
            else if (waiting) leave(db, from, waiting.fromId, waiting.pairs, !waiting.own);
            clear(db);
            for (const id of backupIds(db)) add(id);
        } else if (toId !== fromId) {
            // One stored by an older version has no plans beside it: it stays with the provider it was made for.
            if (!db.prepare('SELECT 1 FROM lineup_plans').get()) leave(db, unmoved.toId, fromId, unmoved.pairs, !unmoved.own);
            db.prepare('DELETE FROM provider_promotions').run();
            db.prepare('UPDATE lineup_plans SET waiting = 0, imported = 0').run();
            if (!planFor(db, fromId, toId)) add(toId); // added since the first switch
        }
        const row = toId === fromId ? null : planFor(db, fromId, toId)!;
        hiddenChannels.restore(db, from, false);
        // Whatever the matches do. With none, all of its channels are shown, those that a short first list lacks too.
        if (!row || row.own || row.mapping === '[]') hiddenChannels.restore(db, toId);
        const kept = strandedBy(toId, waiting, !!row && row.mapping !== '[]', db);
        for (const { id } of kept) sources.keep(id);
        if (!row) { clear(db); return null; }
        db.prepare('UPDATE lineup_plans SET waiting = 1 WHERE to_source_id = ?').run(toId);
        // With no channel matched there is nothing to apply: an empty plan would hide every channel of the new primary.
        if (row.mapping !== '[]') db.prepare('INSERT INTO provider_promotions (to_source_id, from_source_id, mapping, created_at, own_record) VALUES (?, ?, ?, ?, ?)')
            .run(toId, fromId, row.mapping, Date.now(), row.own);
        return { ...JSON.parse(row.report), ...(kept.length ? { kept: kept.map(k => k.name) } : {}) };
    })();
}

/** The dry run of `switchTo`: its report, changing nothing. Null for the old primary of a lineup that has not left it. */
function preview(toId: number, db: Db = getDb()): Report | null {
    const waiting = pending(db);
    const unmoved = waiting && !waiting.imported ? waiting : null;
    const fromId = unmoved ? unmoved.fromId : currentPrimary(db);
    if (fromId === null || fromId === toId) return null;
    const row = unmoved && planFor(db, fromId, toId);
    const report: Report = (row && JSON.parse(row.report)) || plan(fromId, toId, db).report;
    if (waiting?.fromId === toId) report.numbers = { total: 0, carried: 0 }; // it has its own
    const kept = strandedBy(toId, waiting, report.shown.carried > 0, db);
    return kept.length ? { ...report, kept: kept.map(k => k.name) } : report;
}

/** Keep matches for a later import of `toId`; `userId`: only that person's star. */
function leave(db: Db, toId: number, fromId: number, pairs: Pairs, show: boolean, userId = 0, since = Date.now()) {
    const insert = db.prepare('INSERT OR REPLACE INTO lineup_left (to_source_id, from_source_id, old_key, new_key, user_id, show, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const [from, to] of pairs) insert.run(toId, fromId, from, to, userId, show ? 1 : 0, since);
}

/** Matches that move no more, with the guide matches a deleted provider kept for them (dropRows). */
function dropLeft(db: Db, where: string, ...args: (string | number)[]) {
    for (const table of ['epg_mappings', 'epg_inherited']) {
        db.prepare(`DELETE FROM ${table} WHERE source_id NOT IN (SELECT id FROM app_sources)
            AND (source_id, channel_key) IN (SELECT from_source_id, old_key FROM lineup_left WHERE user_id = 0 AND ${where})`).run(...args);
    }
    db.prepare(`DELETE FROM lineup_left WHERE ${where}`).run(...args);
}

/** What a deleted provider leaves here: nothing moves to it, and its numbers are free but for those that may still move. */
function forget(db: Db, sourceId: number) {
    ensure(db);
    dropLeft(db, 'to_source_id = ?', sourceId);
    hiddenChannels.restore(db, sourceId, false);
    db.prepare('DELETE FROM meta WHERE key = ?').run(wasPrimaryKey(sourceId));
    db.prepare('DELETE FROM channel_numbers WHERE source_id = ? AND channel_key NOT IN (SELECT old_key FROM lineup_left WHERE from_source_id = ? AND user_id = 0)').run(sourceId, sourceId);
    if (pending(db)?.fromId === sourceId) clear(db);
}

/** The channel a running recording goes on with once its feed ends: where its channel moved to, or the schedule as it is. */
function followMove<T extends { id: number; source_id: number; channel_item_id: string; channel_stable_id?: string | null }>(schedule: T): T {
    try {
        const db = getDb();
        if (!tableExists(db, 'recording_moves')) return schedule;
        const m = db.prepare<[number], { source_id: number; stable_id: string; item_id: string }>(`SELECT m.source_id, m.stable_id, m.item_id FROM recording_moves m
            JOIN scheduled_recordings s ON s.id = m.schedule_id AND s.status = 'recording' WHERE m.schedule_id = ?`).get(schedule.id);
        return m ? { ...schedule, source_id: m.source_id, channel_item_id: m.item_id, channel_stable_id: m.stable_id } : schedule;
    } catch (e) { return schedule; }
}

/** Whether this booking's channel is out of the lists only until an import of the new primary, which moves the booking. */
function bookingWaits(schedule: { source_id: number; channel_item_id: string; channel_stable_id?: string | null }): boolean {
    const db = getDb();
    const waiting = pending(db);
    const key = schedule.channel_stable_id || schedule.channel_item_id;
    return (!!waiting && !waiting.imported && waiting.fromId === schedule.source_id && waiting.pairs.some(([from]) => from === key))
        || awaited(db).some(a => a.fromId === schedule.source_id && a.key === key);
}

/** What a move did. */
interface Moved { visibility: 'own' | 'carried'; shown: number; hidden: number; numbers: number; favourites: number; favouritesLeft: number; seriesRules: number; schedules: number }

/** The new primary's live channels as an import left them. */
interface Listed { toId: number; rows: { id: string; k: string; category_id: string | null; is_hidden: number }[]; itemOf: Map<string, string> }

function listedNow(db: Db, toId: number): Listed {
    const rows = db.prepare<[number], { id: string; item_id: string; k: string; category_id: string | null; is_hidden: number }>(`SELECT id, item_id, COALESCE(stable_id, item_id) AS k, category_id, is_hidden FROM playlist_items
        WHERE source_id = ? AND type = 'live' ORDER BY COALESCE(sort_order, 999999999), id`).all(toId);
    const itemOf = new Map<string, string>();
    for (const r of rows) if (!itemOf.has(r.k)) itemOf.set(r.k, r.item_id);
    return { toId, rows, itemOf };
}

/**
 * Move what belongs to these channels (all listed now). `late`: the new primary has been in use since, so this only adds: a
 * channel that has a number keeps it.
 */
function movePairs(db: Db, fromId: number, { toId, rows, itemOf }: Listed, pairs: Pairs, moved: Moved, { late, show, since }: { late: boolean; show: boolean; since?: Map<string, number> }) {
    const now = Date.now();
    const mapping = new Map(pairs);
    // Numbers: the old channel's number moves; a key that already took one keeps it (two channels linked to one).
    const taken = new Set<string>();
    const numberOf = (sourceId: number, key: string) => db.prepare<[number, string], { number: number }>('SELECT number FROM channel_numbers WHERE source_id = ? AND channel_key = ?').get(sourceId, key)?.number;
    const dropStale = db.prepare('DELETE FROM channel_numbers WHERE source_id = ? AND channel_key = ?');
    const moveNumber = db.prepare(`UPDATE channel_numbers SET source_id = ?, channel_key = ?, item_id = ?, last_seen = ?
        WHERE source_id = ? AND channel_key = ?`);
    for (const { from, to, number } of pairs.map(([from, to]) => ({ from, to, number: numberOf(fromId, from) })).sort((a, b) => (a.number ?? 1e9) - (b.number ?? 1e9))) {
        if (taken.has(to) || number === undefined || (late && numberOf(toId, to) !== undefined)) continue;
        dropStale.run(toId, to);
        moved.numbers += moveNumber.run(toId, to, itemOf.get(to), now, fromId, from).changes;
        taken.add(to);
    }
    for (const f of db.prepare<[number], { user_id: number; k: string }>(`SELECT user_id, COALESCE(stable_id, item_id) AS k FROM favorites WHERE source_id = ? AND item_type = 'channel'`).all(fromId)) {
        if (mapping.has(f.k)) moveStar(db, fromId, { toId, itemOf }, [f.k, mapping.get(f.k)!], f.user_id, moved, since?.get(f.k));
    }
    // Its guide matches, then those it had itself taken over, then any already here: the first with programmes stands in
    // where the new primary's own guide id has none (epgMapping.effectiveTvgId), so nothing here waits for its guide.
    interface Match { tvg_id: string; batch: string | null }
    const matches = (table: string, order: string, sourceId: number, key: string) => db.prepare<[number, string], Match>(`SELECT tvg_id, batch FROM ${table} WHERE source_id = ? AND channel_key = ? ${order}`).all(sourceId, key);
    const inherit = db.prepare('INSERT OR IGNORE INTO epg_inherited (source_id, channel_key, tvg_id, place, updated_at, batch) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [from, to] of pairs) {
        const list = [...matches('epg_mappings', '', fromId, from), ...matches('epg_inherited', 'ORDER BY place', fromId, from)];
        if (!list.length) continue;
        list.push(...matches('epg_inherited', 'ORDER BY place', toId, to));
        db.prepare('DELETE FROM epg_inherited WHERE source_id = ? AND channel_key = ?').run(toId, to);
        list.forEach((m, i) => inherit.run(toId, to, m.tvg_id, i, now, m.batch));
    }
    const repoint = (table: string, where: string) => {
        if (!tableExists(db, table)) return 0;
        let n = 0;
        const update = db.prepare(`UPDATE ${table} SET source_id = ?, channel_stable_id = ?, channel_item_id = ? WHERE id = ?`);
        for (const r of db.prepare<[number], { id: number; k: string }>(`SELECT id, COALESCE(channel_stable_id, channel_item_id) AS k FROM ${table} WHERE source_id = ? AND ${where}`).all(fromId)) {
            const to = mapping.get(r.k);
            if (to) n += update.run(toId, to, itemOf.get(to), r.id).changes;
        }
        return n;
    };
    moved.seriesRules += repoint('recording_rules', "kind = 'series'");
    if (tableExists(db, 'scheduled_recordings')) {
        // A recording under way keeps its own channel; if its feed ends, it goes on with the new one (followMove).
        const goOn = db.prepare('INSERT OR REPLACE INTO recording_moves (schedule_id, source_id, stable_id, item_id) VALUES (?, ?, ?, ?)');
        for (const r of db.prepare<[number], { id: number; k: string }>(`SELECT s.id, COALESCE(m.stable_id, s.channel_stable_id, s.channel_item_id) AS k FROM scheduled_recordings s
                LEFT JOIN recording_moves m ON m.schedule_id = s.id WHERE s.status = 'recording' AND COALESCE(m.source_id, s.source_id) = ?`).all(fromId)) {
            const to = mapping.get(r.k);
            if (to) goOn.run(r.id, toId, to, itemOf.get(to));
        }
    }
    moved.schedules += repoint('scheduled_recordings', "status IN ('scheduled', 'waiting')");
    if (show) {
        // New here, so hidden by nobody. A hidden group is opened for it, with the group's other channels hidden one by one.
        const targets = new Set(mapping.values()), groups = new Set<string>();
        for (const row of rows) if (targets.has(row.k) && row.category_id !== null) groups.add(row.category_id);
        const open = new Set<string | null>();
        for (const group of groups) {
            if (db.prepare(`UPDATE categories SET is_hidden = 0 WHERE source_id = ? AND type = 'live' AND category_id = ? AND is_hidden = 1`).run(toId, group).changes) open.add(group);
            db.prepare('DELETE FROM new_channel_groups WHERE source_id = ? AND category_id = ?').run(toId, group);
        }
        const setFlag = db.prepare('UPDATE playlist_items SET is_hidden = ? WHERE id = ?');
        for (const row of rows) {
            const hidden = targets.has(row.k) ? 0 : open.has(row.category_id) ? 1 : row.is_hidden;
            if (hidden !== row.is_hidden) setFlag.run(hidden, row.id);
            row.is_hidden = hidden;
        }
    }
}

/** One person's star, by identity (another may still be stored at that position from before a reorder); kept for later when its place is taken. */
function moveStar(db: Db, fromId: number, { toId, itemOf }: Pick<Listed, 'toId' | 'itemOf'>, pair: Pairs[number], userId: number, moved: Moved, since?: number) {
    if (sqlite.favorites.addIdentified(userId, toId, pair[1], itemOf.get(pair[1])!, 'channel', { keepUnlisted: true }).ok) { moved.favourites++; return; }
    moved.favouritesLeft++;
    leave(db, toId, fromId, [pair], false, userId, since);
}

/**
 * 0374: `sourceId`'s live channels have been written whole, as the primary: carry over the lineup that waits for it (see
 * the top), and what an earlier import left (lineup_left) that is listed now. With none of the planned channels listed
 * nothing is hidden or moved ({ unmatched }) and the plan goes on waiting; the channels are on screen from then on, so a
 * later import only adds. Returns what moved, or null when nothing did.
 */
function applyIfPlanned(db: Db, sourceId: number | string) {
    const waiting = pending(db);
    const listed = listedNow(db, Number(sourceId));
    const { toId, rows, itemOf } = listed;
    if (!rows.length) return null;
    const mine = waiting?.toId === toId ? waiting : null;
    const isListed = ([, to]: Pairs[number]) => itemOf.has(to);
    if (mine && !mine.pairs.length) clear(db); // nothing was matched: it starts from its own list
    else if (mine && !mine.pairs.some(isListed)) {
        db.transaction(() => {
            if (!db.prepare('UPDATE lineup_plans SET imported = 1 WHERE waiting = 1').run().changes) {
                db.prepare('INSERT INTO lineup_plans (from_source_id, to_source_id, mapping, report, own_record, waiting, imported) VALUES (?, ?, ?, ?, ?, 1, 1)')
                    .run(mine.fromId, toId, JSON.stringify(mine.pairs), 'null', mine.own ? 1 : 0);
            }
            db.prepare('DELETE FROM provider_promotions').run(); // an older version would hide every channel with it
        })();
        return { fromSourceId: mine.fromId, unmatched: mine.pairs.length };
    }
    // It has a lineup of its own from now on, for when it is put first again.
    if (currentPrimary(db) === toId) db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(wasPrimaryKey(toId), String(Date.now()));
    const plan = mine?.pairs.length ? mine : null;
    // Its own record (already re-applied by hiddenChannels.after) decides what a former primary shows: moving back
    // restores it exactly. Otherwise the carried channels are shown and every other one is hidden. #182: decided when
    // the plan was stored, never now: a failed import's retry can have made a record of its own.
    const own = !plan || plan.own || plan.imported;
    const moved: Moved = { visibility: own ? 'own' : 'carried', shown: 0, hidden: 0, numbers: 0, favourites: 0, favouritesLeft: 0, seriesRules: 0, schedules: 0 };
    let fromId = plan?.fromId;
    let changed = !!plan, showed = false;
    db.transaction(() => {
        dropLeft(db, 'created_at < ?', Date.now() - LEFT_KEPT_MS);
        if (tableExists(db, 'scheduled_recordings')) db.prepare(`DELETE FROM recording_moves WHERE schedule_id NOT IN (SELECT id FROM scheduled_recordings WHERE status = 'recording')`).run();
        if (plan && !own) {
            const shown = new Set(plan.pairs.map(([, to]) => to));
            const setFlag = db.prepare('UPDATE playlist_items SET is_hidden = ? WHERE id = ?');
            for (const r of rows) {
                const hidden = shown.has(r.k) ? 0 : 1;
                if (hidden !== r.is_hidden) setFlag.run(hidden, r.id);
                r.is_hidden = hidden;
            }
            db.prepare(`UPDATE categories SET is_hidden = CASE WHEN EXISTS (SELECT 1 FROM playlist_items p
                    WHERE p.source_id = categories.source_id AND p.type = 'live' AND p.category_id = categories.category_id
                    AND p.is_hidden = 0) THEN 0 ELSE 1 END
                WHERE source_id = ? AND type = 'live'`).run(toId);
            db.prepare('DELETE FROM new_channel_groups WHERE source_id = ?').run(toId);
        }
        // What was left before this import; what this one leaves is for the next.
        interface Left { fromId: number; old_key: string; new_key: string; user_id: number; show: number; since: number }
        const left = db.prepare<[number], Left>('SELECT from_source_id AS fromId, old_key, new_key, user_id, show, created_at AS since FROM lineup_left WHERE to_source_id = ?').all(toId).filter(l => itemOf.has(l.new_key));
        if (plan) {
            movePairs(db, plan.fromId, listed, plan.pairs.filter(isListed), moved, { late: plan.imported, show: plan.imported && !plan.own });
            showed = plan.imported && !plan.own;
            leave(db, toId, plan.fromId, plan.pairs.filter(p => !isListed(p)), !plan.own);
            clear(db);
        }
        const channels = new Map<string, { fromId: number; show: boolean; pairs: Pairs; since: Map<string, number> }>(); // moved together: each move reads the whole list
        for (const l of left) {
            if (!l.user_id) {
                const key = `${l.fromId}:${l.show}`;
                if (!channels.has(key)) channels.set(key, { fromId: l.fromId, show: l.show === 1, pairs: [], since: new Map() });
                channels.get(key)!.pairs.push([l.old_key, l.new_key]);
                channels.get(key)!.since.set(l.old_key, l.since);
                continue;
            }
            dropLeft(db, 'to_source_id = ? AND from_source_id = ? AND old_key = ? AND user_id = ?', toId, l.fromId, l.old_key, l.user_id);
            const before = moved.favourites;
            const kept = db.prepare(`SELECT 1 FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = 'channel' AND COALESCE(stable_id, item_id) = ?`).get(l.user_id, l.fromId, l.old_key);
            if (kept) moveStar(db, l.fromId, listed, [l.old_key, l.new_key], l.user_id, moved, l.since); // its 30 days go on
            if (moved.favourites > before) { changed = true; fromId ??= l.fromId; }
        }
        for (const c of channels.values()) {
            movePairs(db, c.fromId, listed, c.pairs, moved, { late: true, show: c.show, since: c.since });
            for (const [key] of c.pairs) dropLeft(db, 'to_source_id = ? AND from_source_id = ? AND old_key = ? AND user_id = 0', toId, c.fromId, key);
            showed ||= c.show;
            changed = true; fromId ??= c.fromId;
        }
        for (const r of db.prepare<[number], { is_hidden: number }>(`SELECT is_hidden FROM playlist_items WHERE source_id = ? AND type = 'live'`).all(toId)) {
            if (r.is_hidden) moved.hidden++; else moved.shown++;
        }
    })();
    if (!changed) return null;
    bumpLineupRev(); // 0894: flags and numbers moved mid-sync
    if (!own || showed) hiddenChannels.capture(db, toId);
    epgMapping.reset();
    return { fromSourceId: fromId!, ...moved };
}

export { plan, preview, neededBy, ensure, keyOf, currentPrimary, switchTo, clear, pending, applyIfPlanned, forget, followMove, bookingWaits };
