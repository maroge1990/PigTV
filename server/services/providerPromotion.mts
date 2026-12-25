/**
 * #15: making a backup provider the primary keeps the curated lineup.
 *
 * The lineup (which channels are shown, their numbers, favourites, guide matches, series rules and pending
 * recordings) is keyed on the primary's channel identities, so a new primary started from nothing: if Strong8K
 * went, ~1,100 chosen channels, their numbers and the rest had to be rebuilt by hand. The linker (channelLinks.mts)
 * already knows, for each shown primary channel, the same channel at each backup. `plan` turns those links into a
 * mapping from the old primary's keys to the keys the backup's channels will have once it is the primary, and
 * reports what would and would not carry over (the dry run).
 *
 * Import first, then switch: `request` only notes which backup is to be the primary. Until that one's channel list is in,
 * the primary stays the primary, with its channels, guide, links and recordings; the backup's sync writes its channels
 * where no list shows them (channelNumbers.PROVIDER_ON_SQL). `arrived` then does all of it in one transaction (syncService,
 * before channel numbers are refreshed): the roles, the carried channels shown and every other one hidden, and the numbers,
 * favourites, guide matches, series rules and pending recordings moved to the new keys. A list with none of the channels
 * matched for it is refused, and the next sync tries again, for 30 days. The old primary keeps its own record of hidden
 * channels (hiddenChannels.mts), so moving back restores it.
 *
 * Only a usable link (auto, approved or manual) carries a channel, best rank first, and only to a channel in the
 * backup's own playlist (backup_channels.listed): the channels an M3U backup adds from the provider's whole list
 * (0183) would not be there. Rows synced before 0372 have no listing (`listingUnknown`), and are counted as listed.
 *
 * A backup channel's key as a primary channel follows stableIds.mts: `s<id>` for a provider stream id, else the
 * hash the backup row was keyed by. Nothing here reads a stream URL.
 */
import { addColumn } from '../db/addColumn.mts';
import * as sqlite from '../db/sqlite.mts';
import { sources } from '../db.mts';
import type { Db } from '../db/types.mts';
import { LISTED_SQL, VISIBLE_SQL } from './channelNumbers.mts';
import { bumpLineupRev } from './libraryRev.mts';
import * as hiddenChannels from './hiddenChannels.mts';
import * as epgMapping from './epgMapping.mts';
import { rawNameKey } from './channelMatch.mts';

const { getDb } = sqlite;

const USABLE = "('auto', 'approved', 'manual')";
const MISSING_LISTED = 50;

/** The key a backup stream has once its provider is the primary. */
const keyOf = (streamId: unknown) => (/^\d+$/.test(String(streamId)) ? `s${streamId}` : String(streamId));

/**
 * What making `toId` the primary in place of `fromId` would carry over. Pure read.
 * Returns { report, mapping, pairs } (mapping: old key -> new key, for the shown channels that carry; pairs: with the new one's name).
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
    const mapping = new Map(), names = new Map<string, string | null>();
    let listingUnknown = false;
    let notInPlaylist = 0;
    const links = db.prepare(`SELECT l.primary_key AS k, l.backup_stream_id AS stream, b.listed, b.name, b.stream_id AS present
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
        names.set(keyOf(l.stream), l.name);
    }
    for (const k of outside) if (!mapping.has(k)) notInPlaylist++;

    const missing = [...listed.keys()].filter(k => !mapping.has(k));
    const pending = new Set(db.prepare(`SELECT DISTINCT primary_key AS k FROM channel_links
        WHERE primary_source_id = ? AND backup_source_id = ? AND status = 'pending'`).all(fromId, toId).map((r: any) => r.k));
    const carried = (keys: string[]) => keys.filter((k: string) => mapping.has(k)).length;

    const numbered = db.prepare('SELECT channel_key AS k FROM channel_numbers WHERE source_id = ?').all(fromId).map((r: any) => r.k);
    const favourites = db.prepare(`SELECT COALESCE(stable_id, item_id) AS k FROM favorites WHERE source_id = ? AND item_type = 'channel'`).all(fromId).map((r: any) => r.k);
    const guideMatches = db.prepare('SELECT channel_key AS k FROM epg_own WHERE source_id = ?').all(fromId).map((r: any) => r.k);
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
        waiting: stillWaiting(db, fromId, toId, mapping),
        listingUnknown
    };
    return { report, mapping, pairs: [...mapping].map(([from, to]): Pairs[number] => [from, to, names.get(to) ?? null]) };
}

/** What is on a provider before `fromId`, waiting to move there (lineup_left), and has no match on `toId` either. */
function stillWaiting(db: Db, fromId: number, toId: number, mapping: Map<string, string>) {
    const found = { favourites: new Set<number>(), seriesRules: new Set<number>(), schedules: new Set<number>() };
    if (tableExists(db, 'lineup_left')) {
        const on = (table: string, where: string) => (tableExists(db, table) ? db.prepare<(string | number)[], { id: number }>(`SELECT id FROM ${table} WHERE source_id = ? AND ${where}`) : null);
        const stars = on('favorites', `item_type = 'channel' AND COALESCE(stable_id, item_id) = ? AND ? IN (0, user_id)`);
        const rules = on('recording_rules', `kind = 'series' AND COALESCE(channel_stable_id, channel_item_id) = ?`);
        const bookings = on('scheduled_recordings', `status IN ('scheduled', 'waiting') AND COALESCE(channel_stable_id, channel_item_id) = ?`);
        for (const l of leftFor(db, fromId)) {
            if (l.fromId === toId || mapping.has(l.new_key)) continue;
            if (l.user_id !== RULES) for (const r of stars!.all(l.fromId, l.old_key, l.user_id)) found.favourites.add(r.id);
            if (l.user_id <= 0) for (const r of rules?.all(l.fromId, l.old_key) || []) found.seriesRules.add(r.id);
            if (l.user_id === 0) for (const r of bookings?.all(l.fromId, l.old_key) || []) found.schedules.add(r.id);
        }
    }
    return { favourites: found.favourites.size, seriesRules: found.seriesRules.size, schedules: found.schedules.size };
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

const RULES = -1; // lineup_left.user_id: only the series rules on that channel
const LEFT_KEPT_MS = 30 * 24 * 60 * 60 * 1000; // as long as a channel number is kept for a channel that is gone

/**
 * - provider_switch: the backup that is to be the primary (one row). `places`: the order asked for. `promised`: the
 *   channels matched since it was asked for, old key to new and its name: one that a later list lacks is waited for.
 *   `seen`: when the two were last edited (`lastEdits`).
 * - lineup_left: matched channels the new primary did not list yet, and (`user_id`) one person's star that found its
 *   place taken, or (RULES, kept for as long as it takes) the series rules on a channel that is hidden there. `show`: the
 *   channel is put on screen when it comes. `name`: the channel's; its id under another name is another channel.
 * - recording_moves: where a recording that was running at the move can carry on, and until its programme ends what a
 *   series rule goes by, so that it is not booked again there.
 * - provider_promotions: written by versions before this one, for a primary that has not imported yet; only read here.
 */
function ensure(db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS provider_promotions (
        to_source_id INTEGER PRIMARY KEY, from_source_id INTEGER NOT NULL, mapping TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_switch (
        one INTEGER PRIMARY KEY CHECK (one = 1), from_source_id INTEGER NOT NULL, to_source_id INTEGER NOT NULL, places TEXT NOT NULL,
        promised TEXT NOT NULL, created_at INTEGER NOT NULL, seen TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS lineup_left (
        to_source_id INTEGER NOT NULL, from_source_id INTEGER NOT NULL, old_key TEXT NOT NULL, new_key TEXT NOT NULL, user_id INTEGER NOT NULL DEFAULT 0,
        show INTEGER NOT NULL, created_at INTEGER NOT NULL, name TEXT, PRIMARY KEY (to_source_id, from_source_id, old_key, user_id));
    CREATE TABLE IF NOT EXISTS recording_moves (
        schedule_id INTEGER PRIMARY KEY, source_id INTEGER NOT NULL, stable_id TEXT NOT NULL, item_id TEXT NOT NULL)`);
    // #182: whether the target had its own earlier lineup, decided when the plan is stored (an import can make a record).
    addColumn(db, 'ALTER TABLE provider_promotions ADD COLUMN own_record INTEGER NOT NULL DEFAULT 0');
}

/** `name`: the new channel's when it was matched; a move is only onto a channel of that name (`fits`). Without one (an older version's) any is taken. */
type Pairs = [oldKey: string, newKey: string, name?: string | null | undefined][];
type Promised = Record<string, [newKey: string, name: string | null]>;

/** A change of primary that waits for the new one's channel list. `expired`: it was given up, and the primary stays. */
export interface Switch { fromId: number; toId: number; places: number[]; promised: Promised; since: number; expired: boolean }

/** When these two were last edited, as `provider_switch.seen` has it: another time is an edit an older version made, which knows nothing of the change asked for. */
const lastEdits = (db: Db, ...ids: number[]) => JSON.stringify(ids.map(id => db.prepare<[number], { at: string | null }>(`SELECT json_extract(data, '$.updated_at') AS at FROM app_sources WHERE id = ?`).get(id)?.at ?? null));

/** The change of primary asked for, or null. One that no longer fits the providers (an older version changed them) is dropped. */
function pending(db: Db = getDb()): Switch | null {
    ensure(db);
    const row = db.prepare<[], { fromId: number; toId: number; places: string; promised: string; since: number; seen: string }>(
        'SELECT from_source_id AS fromId, to_source_id AS toId, places, promised, created_at AS since, seen FROM provider_switch').get();
    if (!row) return null;
    if (currentPrimary(db) !== row.fromId || !backupIds(db).includes(row.toId) || row.seen !== lastEdits(db, row.fromId, row.toId)) { clear(db); return null; }
    return { ...row, places: JSON.parse(row.places) as number[], promised: JSON.parse(row.promised) as Promised, expired: row.since < Date.now() - LEFT_KEPT_MS };
}

/** The backup whose next complete channel list makes it the primary, or null. */
function arriving(db: Db = getDb()): number | null {
    const change = pending(db);
    return change && !change.expired ? change.toId : null;
}

/**
 * What is matched for the change: as the links are now, and what they were since it was asked for where the new list lacks
 * the channel, or has another under its id. An earlier match alone moves nothing onto one that is listed (`known` counts it).
 */
function matched(db: Db, { fromId, toId, promised }: Switch, listed: Listed): { pairs: Pairs; known: number } {
    const { mapping, pairs } = plan(fromId, toId, db);
    let known = pairs.length;
    const settled = new Set([ // hidden (every copy of it), or the match turned down, since
        ...db.prepare<[number], { k: string }>(`SELECT p.stable_id AS k FROM playlist_items p WHERE p.source_id = ? AND p.type = 'live' AND p.stable_id IS NOT NULL GROUP BY p.stable_id HAVING NOT MAX(${LISTED_SQL})`).all(fromId),
        ...db.prepare<[number, number], { k: string }>(`SELECT primary_key AS k FROM channel_links WHERE primary_source_id = ? AND backup_source_id = ? AND status = 'rejected'`).all(fromId, toId)
    ].map(r => r.k));
    for (const [from, [to, name]] of Object.entries(promised)) {
        if (mapping.has(from) || settled.has(from)) continue;
        known++;
        if (!fits(listed, [from, to, name])) pairs.push([from, to, name]);
    }
    return { pairs, known };
}

/** Whether the channel is listed, and is still the one that was matched. */
const fits = ({ names }: Listed, [, to, name]: Pairs[number]) => !!names.get(to)?.some(n => name == null || rawNameKey(n) === rawNameKey(name));
const toPromised = (pairs: Pairs): Promised => Object.fromEntries(pairs.map(([from, to, name]) => [from, [to, name ?? null]]));

/** The coming primary has been read as a backup and matched: what is matched now is waited for, whatever its next lists lack. */
function remember(toId: number, db: Db = getDb()) {
    const change = pending(db);
    if (change?.toId !== toId) return;
    db.prepare('UPDATE provider_switch SET promised = ?').run(JSON.stringify({ ...change.promised, ...toPromised(plan(change.fromId, toId, db).pairs) }));
}

/** Whose channels each provider lists: at another address or login the same channel id may be another channel. */
const lists = () => new Map(sources.listParsed().map(s => [s.id, JSON.stringify([s.type, s.url, s.username ?? null, s.idOverlayUrl ?? null])]));

/**
 * An edit of the providers made here, in `work` (which writes before it returns): what is asked for stands. What was
 * matched on the channels of one that has another list now does not: it is matched again when that is read.
 */
function keeping<T>(work: () => T, db: Db = getDb()): T {
    const change = pending(db), before = lists(), result = work(), after = lists();
    for (const [id, was] of before) {
        if (!after.has(id) || after.get(id) === was) continue;
        dropLeft(db, 'to_source_id = ?', id);
        if (change && (id === change.fromId || id === change.toId)) db.prepare(`UPDATE provider_switch SET promised = '{}'`).run();
    }
    if (change) db.prepare('UPDATE provider_switch SET seen = ?').run(lastEdits(db, change.fromId, change.toId));
    return result;
}

/** No change of primary is asked for any more. */
function clear(db: Db = getDb()) {
    ensure(db);
    db.prepare('DELETE FROM provider_switch').run();
}

type Report = ReturnType<typeof plan>['report'];

/** The dry run of making `toId` the primary: its report, changing nothing. Null when it is, or there is none. */
function preview(toId: number, db: Db = getDb()): Report | null {
    const fromId = currentPrimary(db);
    if (fromId === null || fromId === toId) return null;
    return plan(fromId, toId, db).report;
}

/**
 * The providers are to be in this order: when the first is a backup, it becomes the primary once its channel list is in
 * (`arrived`), and nothing changes until then. The present primary first: no change is wanted any more. Returns the dry
 * run, or null when the primary stays.
 */
function request(ids: number[], db: Db = getDb()): Report | null {
    ensure(db);
    const fromId = currentPrimary(db), toId = ids[0]!;
    if (fromId === null || fromId === toId || !backupIds(db).includes(toId)) { clear(db); return null; }
    const { report, pairs } = plan(fromId, toId, db), was = pending(db);
    const same = was?.toId === toId && !was.expired;
    db.prepare('INSERT OR REPLACE INTO provider_switch (one, from_source_id, to_source_id, places, promised, created_at, seen) VALUES (1, ?, ?, ?, ?, ?, ?)')
        .run(fromId, toId, JSON.stringify(ids), JSON.stringify({ ...(same ? was.promised : {}), ...toPromised(pairs) }), same ? was.since : Date.now(), lastEdits(db, fromId, toId));
    return report;
}

/** The roles, in the order asked for. `restore`: the new primary goes by its own record, or shows all of its channels. */
function become(db: Db, fromId: number, ids: number[], restore: boolean) {
    const known = [...backupIds(db), fromId], places = ids.filter(id => known.includes(id));
    places.push(...known.filter(id => !places.includes(id))); // added since
    sources.setOrder(places.map((id, i) => ({ id, role: i === 0 ? 'primary' : 'backup', priority: i === 0 ? null : i })));
    if (hasChannels(db, fromId)) db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(wasPrimaryKey(fromId), String(Date.now()));
    hiddenChannels.restore(db, fromId, false);
    if (restore) hiddenChannels.restore(db, ids[0]!);
    clear(db);
}

type MovedTo = [sourceId: number, key: string];
const starName = (userId: number, key: string) => `${userId}|${key}`;
const starsMovedKey = (sourceId: number) => `stars_moved:${sourceId}`;

/**
 * The favourites (`<user>|<channel>`) that have moved from this provider since it was last the primary, and where to, whatever
 * became of them there: it keeps its own copies, and only this tells those from what never moved. Null when it was not kept (a move by an earlier version).
 */
function starsMoved(db: Db, sourceId: number): Map<string, MovedTo> | null {
    const row = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(starsMovedKey(sourceId));
    if (!row) return null;
    const known = new Set(sources.listParsed().map(s => s.id)); // one that an older version deleted has nothing any more
    return new Map(Object.entries(JSON.parse(row.value) as Record<string, MovedTo>).filter(([, [to]]) => known.has(to)));
}

/** `sourceId` is being deleted: a favourite that moved to it is where it went on to from there, or its first copy may be the last. */
function followStars(db: Db, sourceId: number) {
    const onward = currentPrimary(db) === sourceId ? null : starsMoved(db, sourceId); // the primary's own note is of an earlier time
    for (const { id } of sources.listParsed()) {
        const known = id === sourceId ? null : starsMoved(db, id);
        if (!known) continue;
        for (const [star, [to, key]] of known) {
            if (to !== sourceId) continue;
            const next = onward?.get(starName(Number(star.slice(0, star.indexOf('|'))), key));
            if (next && next[0] !== id) known.set(star, next); else known.delete(star);
        }
        noteStarsMoved(db, id, known);
    }
}

function noteStarsMoved(db: Db, sourceId: number, stars: Iterable<[string, MovedTo]>) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(starsMovedKey(sourceId), JSON.stringify(Object.fromEntries(stars)));
}

const hasChannels = (db: Db, sourceId: number) => !!db.prepare(`SELECT 1 FROM playlist_items WHERE source_id = ? AND type = 'live' LIMIT 1`).get(sourceId);

/** Keep matches for a later import of `toId`; `userId`: only that person's star. */
function leave(db: Db, toId: number, fromId: number, pairs: Pairs, show: boolean, userId = 0, since = Date.now()) {
    const insert = db.prepare('INSERT OR REPLACE INTO lineup_left (to_source_id, from_source_id, old_key, new_key, user_id, show, created_at, name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const [from, to, name] of pairs) insert.run(toId, fromId, from, to, userId, show ? 1 : 0, since, name ?? null);
}

interface Left { fromId: number; old_key: string; new_key: string; user_id: number; show: number; since: number; name: string | null }
const leftFor = (db: Db, toId: number) => db.prepare<[number], Left>('SELECT from_source_id AS fromId, old_key, new_key, user_id, show, created_at AS since, name FROM lineup_left WHERE to_source_id = ?').all(toId);

/** The primary is `toId` now, not `fromId`: what still waited to move to that one waits for this one, where its channel is matched here. */
function passOn(db: Db, fromId: number, toId: number, pairs: Pairs) {
    const next = new Map(pairs.map(p => [p[0], p]));
    for (const l of leftFor(db, fromId)) {
        const to = next.get(l.new_key);
        if (!to || l.fromId === toId) continue;
        leave(db, toId, l.fromId, [[l.old_key, to[1], to[2]]], l.show === 1, l.user_id, l.since);
        dropLeft(db, 'to_source_id = ? AND from_source_id = ? AND old_key = ? AND user_id = ?', fromId, l.fromId, l.old_key, l.user_id);
    }
}

/** Matches that move no more. */
const dropLeft = (db: Db, where: string, ...args: (string | number)[]) => { db.prepare(`DELETE FROM lineup_left WHERE ${where}`).run(...args); };

/** A provider is deleted: nothing moves to it or from it any more. */
function forget(db: Db, sourceId: number) {
    ensure(db);
    db.transaction(() => {
        followStars(db, sourceId);
        db.prepare('DELETE FROM provider_switch WHERE ? IN (from_source_id, to_source_id)').run(sourceId);
        db.prepare('DELETE FROM lineup_left WHERE ? IN (from_source_id, to_source_id)').run(sourceId);
        db.prepare('DELETE FROM recording_moves WHERE source_id = ?').run(sourceId);
        db.prepare('DELETE FROM epg_mappings WHERE source_id = ? AND mirrored = updated_at').run(sourceId);
        db.prepare('DELETE FROM epg_inherited WHERE source_id = ?').run(sourceId);
        db.prepare('DELETE FROM provider_promotions WHERE ? IN (from_source_id, to_source_id)').run(sourceId);
        db.prepare('DELETE FROM meta WHERE key IN (?, ?)').run(wasPrimaryKey(sourceId), starsMovedKey(sourceId));
        hiddenChannels.restore(db, sourceId, false);
    })();
}

type OnChannel = { id: number; source_id: number; channel_item_id: string; channel_stable_id?: string | null };

/** The schedule on the channel its own moved to while it recorded (also when it has ended since), or as it is. */
function onNewChannel<T extends OnChannel>(schedule: T): T {
    try {
        const db = getDb();
        if (!tableExists(db, 'recording_moves')) return schedule;
        const m = db.prepare<[number], { source_id: number; stable_id: string; item_id: string }>(`SELECT m.source_id, m.stable_id, m.item_id FROM recording_moves m
            JOIN app_sources p ON p.id = m.source_id WHERE m.schedule_id = ?`).get(schedule.id);
        return m ? { ...schedule, source_id: m.source_id, channel_item_id: m.item_id, channel_stable_id: m.stable_id } : schedule;
    } catch (e) { return schedule; }
}

/** The channel a running recording goes on with once its feed ends: where its channel moved to, or the schedule as it is. */
function followMove<T extends OnChannel>(schedule: T): T {
    try {
        return getDb().prepare(`SELECT 1 FROM scheduled_recordings WHERE id = ? AND status = 'recording'`).get(schedule.id) ? onNewChannel(schedule) : schedule;
    } catch (e) { return schedule; }
}

/** Whether this booking's channel is out of the lists only until an import of the new primary, which moves the booking. */
function bookingWaits(schedule: { source_id: number; channel_item_id: string; channel_stable_id?: string | null }): boolean {
    const db = getDb(), main = currentPrimary(db);
    ensure(db);
    return main !== null && !!db.prepare('SELECT 1 FROM lineup_left WHERE to_source_id = ? AND from_source_id = ? AND old_key = ? AND user_id = 0 AND created_at >= ?')
        .get(main, schedule.source_id, schedule.channel_stable_id || schedule.channel_item_id, Date.now() - LEFT_KEPT_MS);
}

/** What a move did. */
interface Moved { visibility: 'own' | 'carried'; shown: number; hidden: number; numbers: number; favourites: number; favouritesLeft: number; seriesRules: number; schedules: number }

/** The new primary's live channels as an import left them. `starsMoved`: the favourites that came, by the provider they were on. `used`: the bookings that came to it, or took one in: each is one programme already. */
interface Listed { used: Set<number>; starsMoved: Map<number, [star: string, to: MovedTo][]>; names: Map<string, string[]>; toId: number; rows: { id: string; k: string; category_id: string | null; is_hidden: number }[]; itemOf: Map<string, string> }

function listedNow(db: Db, toId: number): Listed {
    const rows = db.prepare<[number], { id: string; item_id: string; k: string; name: string; category_id: string | null; is_hidden: number }>(`SELECT id, item_id, COALESCE(stable_id, item_id) AS k, name, category_id, is_hidden FROM playlist_items
        WHERE source_id = ? AND type = 'live' ORDER BY COALESCE(sort_order, 999999999), id`).all(toId);
    const itemOf = new Map<string, string>();
    const names = new Map<string, string[]>();
    for (const r of rows) {
        if (!itemOf.has(r.k)) { itemOf.set(r.k, r.item_id); names.set(r.k, []); }
        names.get(r.k)!.push(r.name);
    }
    return { toId, rows, itemOf, names, used: new Set(), starsMoved: new Map() };
}

/**
 * Move what belongs to these channels (all listed now). `late`: the new primary has been in use since, so this only adds: a
 * channel that has a number keeps it.
 */
function movePairs(db: Db, fromId: number, listed: Listed, pairs: Pairs, moved: Moved, { late, show, since }: { late: boolean; show: boolean; since?: Map<string, number> }) {
    const now = Date.now(), { toId, rows, itemOf } = listed;
    const mapping = new Map(pairs.map(([from, to]) => [from, to]));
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
        if (mapping.has(f.k)) moveStar(db, fromId, listed, [f.k, mapping.get(f.k)!], f.user_id, moved, since?.get(f.k));
    }
    // Its guide matches, then those it had itself taken over, then any already here: the first with programmes stands in
    // where the new primary's own guide id has none (epgMapping.effectiveTvgId), so nothing here waits for its guide.
    interface Match { tvg_id: string; batch: string | null }
    const matches = (table: string, order: string, sourceId: number, key: string) => db.prepare<[number, string], Match>(`SELECT tvg_id, batch FROM ${table} WHERE source_id = ? AND channel_key = ? ${order}`).all(sourceId, key);
    const inherit = db.prepare('INSERT OR IGNORE INTO epg_inherited (source_id, channel_key, tvg_id, place, updated_at, batch) VALUES (?, ?, ?, ?, ?, ?)');
    for (const [from, to] of pairs) {
        const list = [...matches('epg_own', '', fromId, from), ...matches('epg_inherited', 'ORDER BY place', fromId, from)];
        if (!list.length) continue;
        list.push(...matches('epg_inherited', 'ORDER BY place', toId, to));
        db.prepare('DELETE FROM epg_inherited WHERE source_id = ? AND channel_key = ?').run(toId, to);
        list.forEach((m, i) => inherit.run(toId, to, m.tvg_id, i, now, m.batch));
    }
    if (tableExists(db, 'scheduled_recordings')) {
        // A recording under way keeps its own channel; if its feed ends, it goes on with the new one (followMove).
        const goOn = db.prepare('INSERT OR REPLACE INTO recording_moves (schedule_id, source_id, stable_id, item_id) VALUES (?, ?, ?, ?)');
        for (const r of db.prepare<[number], { id: number; status: string; k: string }>(`SELECT s.id, s.status, COALESCE(m.stable_id, s.channel_stable_id, s.channel_item_id) AS k FROM scheduled_recordings s
                LEFT JOIN recording_moves m ON m.schedule_id = s.id WHERE (s.status = 'recording' OR m.schedule_id IS NOT NULL) AND COALESCE(m.source_id, s.source_id) = ?`).all(fromId)) {
            const to = mapping.get(r.k);
            if (!to) continue;
            goOn.run(r.id, toId, to, itemOf.get(to));
            if (r.status !== 'recording') continue;
            // The same airing, set to record on the new channel as well, is this recording.
            const [running] = bookingsOn(db, 'id = ?', r.id), same = sameAiring(db, running!, bookingsOn(db, `${ON_CHANNEL} AND status IN ('scheduled', 'waiting')`, toId, to));
            if (same) { merge(db, same, running!); listed.used.add(r.id); }
        }
    }
    moved.schedules += moveBookings(db, fromId, listed, mapping);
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
    moveRules(db, fromId, listed, mapping, moved);
}

/** The series rules on these channels, once their channel is on screen: a rule sees no other. One on a hidden channel waits until it is shown. */
function moveRules(db: Db, fromId: number, { toId, names }: Listed, mapping: Map<string, string>, moved: Moved) {
    if (!tableExists(db, 'recording_rules')) return;
    const update = db.prepare('UPDATE recording_rules SET source_id = ?, channel_stable_id = ?, channel_item_id = ? WHERE id = ?');
    // Any copy of the channel that is on screen; each by an indexed column, since this runs per rule.
    const visible = ['p.stable_id = ?', 'p.stable_id IS NULL AND p.item_id = ?'].map(by => db.prepare<[number, string], { id: string }>(
        `SELECT p.item_id AS id FROM playlist_items p WHERE ${VISIBLE_SQL} AND p.source_id = ? AND p.type = 'live' AND ${by} ORDER BY COALESCE(p.sort_order, 999999999), p.id LIMIT 1`));
    for (const r of db.prepare<[number], { id: number; k: string }>(`SELECT id, COALESCE(channel_stable_id, channel_item_id) AS k FROM recording_rules WHERE source_id = ? AND kind = 'series'`).all(fromId)) {
        const to = mapping.get(r.k);
        if (!to) continue;
        const row = visible[0]!.get(toId, to) || visible[1]!.get(toId, to);
        if (row) moved.seriesRules += update.run(toId, to, row.id, r.id).changes;
        else leave(db, toId, fromId, [[r.k, to, names.get(to)?.[0]]], false, RULES);
    }
}

const SAME_AIRING_MS = 15 * 60 * 1000; // ruleShared.NEAR_MS

interface Booking { id: number; k: string; status: string; title: string; start: number; end: number; pre: number; post: number; rule_id: number | null; created_by: number | null; sport_game_id: string | null; cancelling: number | null }

const ON_CHANNEL = 'source_id = ? AND COALESCE(channel_stable_id, channel_item_id) = ? AND COALESCE(cancelling, 0) = 0';
const bookingsOn = (db: Db, where: string, ...args: (string | number)[]) => db.prepare<unknown[], Booking>(`SELECT id, COALESCE(channel_stable_id, channel_item_id) AS k, status, title, program_start AS start, program_end AS end,
    pre_buffer_min AS pre, post_buffer_min AS post, rule_id, created_by, sport_game_id, cancelling FROM scheduled_recordings WHERE ${where} ORDER BY id`).all(...args);

/**
 * The one of these bookings, on the channel `b`'s is matched with, that is certainly of the same airing: the same title (or
 * the same game), starting within 15 minutes, as two guides differ, and on together for more than half of the shorter one
 * (a short programme shown twice in a row is two airings), and series rules do not know them as two episodes. In doubt both
 * stay: one recording too many can be deleted.
 */
function sameAiring(db: Db, b: Booking, others: Booking[]): Booking | undefined {
    const episodesOf = db.prepare<[number], { e: string }>(`SELECT substr(identity, instr(identity, '|') + 1) AS e FROM recording_rule_hits WHERE schedule_id = ? AND identity LIKE 'ep:%|%'`);
    const episodes = (x: Booking) => episodesOf.all(x.id).map(r => r.e), mine = episodes(b);
    const another = (o: Booking) => { const its = episodes(o); return mine.length > 0 && its.length > 0 && !its.some(e => mine.includes(e)); };
    const title = (x: Booking) => x.title.trim().toLowerCase(), gap = (o: Booking) => Math.abs(o.start - b.start);
    const together = (o: Booking) => Math.min(o.end, b.end) - Math.max(o.start, b.start) > Math.min(o.end - o.start, b.end - b.start) / 2;
    return others.filter(o => o.id !== b.id && gap(o) <= SAME_AIRING_MS && together(o) && (b.sport_game_id && o.sport_game_id ? o.sport_game_id === b.sport_game_id : title(o) === title(b) && !another(o))).sort((x, y) => gap(x) - gap(y))[0];
}

/** `b` is the airing `into` records: one is left, for all the time either had, and a viewer's own stays a viewer's. */
function merge(db: Db, b: Booking, into: Booking) {
    const minutes = (ms: number) => Math.ceil(ms / 60000);
    db.prepare(`UPDATE scheduled_recordings SET pre_buffer_min = MAX(pre_buffer_min, ?), post_buffer_min = MAX(post_buffer_min, ?), sport_game_id = COALESCE(sport_game_id, ?) WHERE id = ?`)
        .run(b.pre + minutes(into.start - b.start), b.post + minutes(b.end - into.end), b.sport_game_id, into.id);
    if (b.rule_id === null) db.prepare('UPDATE scheduled_recordings SET rule_id = NULL, created_by = ? WHERE id = ? AND rule_id IS NOT NULL').run(b.created_by, into.id);
    // What a viewer chose (the later choice wins a clash) or changed on either stays kept: no rule cancels it for its game's new time (recordingsDb.isKept).
    db.prepare('UPDATE scheduled_recordings SET chosen_at = NULLIF(MAX(COALESCE(chosen_at, 0), COALESCE((SELECT chosen_at FROM scheduled_recordings WHERE id = ?), 0)), 0) WHERE id = ?').run(b.id, into.id);
    db.prepare('UPDATE schedule_rule_made SET changed = 1 WHERE schedule_id = ? AND EXISTS (SELECT 1 FROM schedule_rule_made WHERE schedule_id = ? AND changed = 1)').run(into.id, b.id);
    // a join (recordingsDb.joins) only when both were
    if (tableExists(db, 'schedule_joined')) db.prepare('DELETE FROM schedule_joined WHERE schedule_id = ? AND NOT EXISTS (SELECT 1 FROM schedule_joined WHERE schedule_id = ?)').run(into.id, b.id);
    db.prepare('UPDATE recording_rule_hits SET schedule_id = ? WHERE schedule_id = ?').run(into.id, b.id);
    // a Test's day: its game is in schedule_fixture alone, and goes with the row deleted below (#547)
    if (tableExists(db, 'schedule_fixture')) db.prepare('INSERT OR IGNORE INTO schedule_fixture (schedule_id, game_id) SELECT ?, game_id FROM schedule_fixture WHERE schedule_id = ?').run(into.id, b.id);
    // #625: the game its end goes by, at the other one's start
    if (tableExists(db, 'schedule_end_game')) {
        db.prepare('DELETE FROM schedule_end_game WHERE schedule_id = ? AND start <> ?').run(into.id, into.start); // #680: one of a time it no longer has is no note
        db.prepare('INSERT OR IGNORE INTO schedule_end_game (schedule_id, game_id, start) SELECT ?, game_id, ? FROM schedule_end_game WHERE schedule_id = ? AND start = ?').run(into.id, into.start, b.id, b.start);
    }
    db.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(b.id);
}

/**
 * The pending bookings, and what a viewer cancelled of a rule's, so it is not booked again on the new channel. One already
 * set to record there for the same airing (`sameAiring`) is left as the one. What
 * a series rule has acted on follows its channel too (recording_rule_hits names it `air:<provider>:<channel>|<time>`).
 */
function moveBookings(db: Db, fromId: number, { toId, itemOf, used }: Listed, mapping: Map<string, string>): number {
    if (!tableExists(db, 'scheduled_recordings')) return 0;
    const update = db.prepare('UPDATE scheduled_recordings SET source_id = ?, channel_stable_id = ?, channel_item_id = ? WHERE id = ?');
    let n = 0;
    for (const b of bookingsOn(db, "source_id = ? AND (status IN ('scheduled', 'waiting') OR (status = 'cancelled' AND rule_id IS NOT NULL AND program_end > ?))", fromId, Date.now())) {
        const to = mapping.get(b.k);
        if (!to) continue;
        const same = b.status === 'cancelled' || b.cancelling ? undefined : sameAiring(db, b, bookingsOn(db, `${ON_CHANNEL} AND status IN ('scheduled', 'waiting', 'recording')`, toId, to).filter(o => !used.has(o.id))); // two channels matched with one: what was booked on each is two programmes
        if (same) merge(db, b, same);
        else update.run(toId, to, itemOf.get(to), b.id);
        used.add(same ? same.id : b.id);
        if (b.status !== 'cancelled') n++;
    }
    const own = `air:${fromId}:`;
    const rename = db.prepare('UPDATE OR IGNORE recording_rule_hits SET identity = ? WHERE rule_id = ? AND identity = ?');
    for (const h of db.prepare<[number, string], { rule_id: number; identity: string }>('SELECT rule_id, identity FROM recording_rule_hits WHERE substr(identity, 1, ?) = ?').all(own.length, own)) {
        const slot = h.identity.lastIndexOf('|'), to = mapping.get(h.identity.slice(own.length, slot));
        if (to) rename.run(`air:${toId}:${to}${h.identity.slice(slot)}`, h.rule_id, h.identity);
    }
    return n;
}

/** One person's star, by identity (another may still be stored at that position from before a reorder); kept for later when its place is taken. */
function moveStar(db: Db, fromId: number, listed: Listed, pair: Pairs[number], userId: number, moved: Moved, since?: number) {
    const { toId, itemOf, names } = listed;
    if (sqlite.favorites.addIdentified(userId, toId, pair[1], itemOf.get(pair[1])!, 'channel', { keepUnlisted: true }).ok) {
        moved.favourites++;
        listed.starsMoved.set(fromId, [...(listed.starsMoved.get(fromId) || []), [starName(userId, pair[0]), [toId, pair[1]]]]);
        return;
    }
    moved.favouritesLeft++;
    leave(db, toId, fromId, [[pair[0], pair[1], names.get(pair[1])?.[0]]], false, userId, since);
}

/** Show these channels of the new primary (`shown`) and hide every other. */
function showOnly(db: Db, { toId, rows }: Listed, shown: Set<string>) {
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

/** What waited in lineup_left for channels that are listed now. Returns the first provider something moved from. */
function moveLeft(db: Db, listed: Listed, moved: Moved): { fromId: number | undefined; showed: boolean } {
    const { toId } = listed;
    let fromId: number | undefined, showed = false;
    const left = leftFor(db, toId).filter(l => fits(listed, [l.old_key, l.new_key, l.name]));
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
        const before = moved.favourites + moved.seriesRules;
        if (l.user_id === RULES) moveRules(db, l.fromId, listed, new Map([[l.old_key, l.new_key]]), moved);
        const kept = db.prepare(`SELECT 1 FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = 'channel' AND COALESCE(stable_id, item_id) = ?`).get(l.user_id, l.fromId, l.old_key);
        if (kept) moveStar(db, l.fromId, listed, [l.old_key, l.new_key], l.user_id, moved, l.since); // its 30 days go on
        if (moved.favourites + moved.seriesRules > before) fromId ??= l.fromId;
    }
    for (const c of channels.values()) {
        movePairs(db, c.fromId, listed, c.pairs, moved, { late: true, show: c.show, since: c.since });
        for (const [key] of c.pairs) dropLeft(db, 'to_source_id = ? AND from_source_id = ? AND old_key = ? AND user_id = 0', toId, c.fromId, key);
        showed ||= c.show;
        fromId ??= c.fromId;
    }
    return { fromId, showed };
}

/**
 * `sourceId`'s live channels have been written whole. When it is the backup that is to be the primary, it is now, with the
 * lineup; a primary gets what an earlier import left (lineup_left). Returns { fromSourceId, switched, ...what moved }, or
 * null when nothing changed, or { unmatched } when the list is refused: channels were matched for it and none is listed.
 */
function arrived(db: Db, sourceId: number | string) {
    const listed = listedNow(db, Number(sourceId));
    const { toId, rows } = listed;
    if (!rows.length) return null;
    const change = arriving(db) === toId ? pending(db) : null;
    if (!change && currentPrimary(db) !== toId) return null;
    const old = change ? undefined : db.prepare<[number], { fromId: number; mapping: string; own: number }>('SELECT from_source_id AS fromId, mapping, own_record AS own FROM provider_promotions WHERE to_source_id = ?').get(toId);
    const match = change ? matched(db, change, listed) : undefined;
    const pairs: Pairs = match ? match.pairs : old ? JSON.parse(old.mapping) : [];
    const isListed = (p: Pairs[number]) => fits(listed, p), known = match ? match.known : pairs.length;
    if (known && !pairs.some(isListed)) return { fromSourceId: (change || old)!.fromId, unmatched: known };
    // Its own record (already re-applied by hiddenChannels.after) decides what a former primary shows: moving back
    // restores it exactly. Otherwise the carried channels are shown and every other one is hidden.
    const own = change ? ownRecord(db, toId) : old ? old.own === 1 : true;
    const moved: Moved = { visibility: own ? 'own' : 'carried', shown: 0, hidden: 0, numbers: 0, favourites: 0, favouritesLeft: 0, seriesRules: 0, schedules: 0 };
    let fromId = (change || old)?.fromId;
    try { db.transaction(() => {
        dropLeft(db, 'created_at < ? AND user_id <> ?', Date.now() - LEFT_KEPT_MS, RULES);
        if (tableExists(db, 'scheduled_recordings')) db.prepare(`DELETE FROM recording_moves WHERE schedule_id NOT IN (SELECT id FROM scheduled_recordings WHERE status = 'recording' OR program_end > ?)`).run(Date.now());
        if (change) become(db, change.fromId, change.places, own || !pairs.length);
        db.prepare('DELETE FROM provider_promotions').run();
        // It has a lineup of its own from now on, for when it is put first again.
        db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(wasPrimaryKey(toId), String(Date.now()));
        const carries = pairs.length > 0 && !own;
        if (carries) showOnly(db, listed, new Set(pairs.filter(isListed).map(([, to]) => to)));
        if (change) { // a new move from the one; what moved from the other in an earlier time is over
            noteStarsMoved(db, change.fromId, []);
            db.prepare('DELETE FROM meta WHERE key = ?').run(starsMovedKey(toId));
        }
        if (change) passOn(db, change.fromId, toId, pairs);
        const left = moveLeft(db, listed, moved); // before this one's: what this import leaves is for the next
        if (pairs.length) {
            movePairs(db, fromId!, listed, pairs.filter(isListed), moved, { late: false, show: false });
            leave(db, toId, fromId!, pairs.filter(p => !isListed(p)), !own);
        }
        for (const [id, stars] of listed.starsMoved) {
            const known = starsMoved(db, id);
            if (known) noteStarsMoved(db, id, [...known, ...stars]);
        }
        fromId ??= left.fromId;
        for (const r of db.prepare<[number], { is_hidden: number }>(`SELECT is_hidden FROM playlist_items WHERE source_id = ? AND type = 'live'`).all(toId)) {
            if (r.is_hidden) moved.hidden++; else moved.shown++;
        }
        if (carries || left.showed) hiddenChannels.capture(db, toId);
        epgMapping.reset();
        if (fromId !== undefined) epgMapping.mirror(); // with the move, or a version put back right after it finds no guide match
    })(); } finally { epgMapping.reset(); }
    if (fromId === undefined) return null;
    bumpLineupRev(); // 0894: flags and numbers moved mid-sync
    return { fromSourceId: fromId, switched: !!change, ...moved };
}

export { plan, preview, ensure, keyOf, currentPrimary, request, clear, pending, keeping, arriving, arrived, remember, starsMoved, starName, forget, followMove, onNewChannel, bookingWaits };
