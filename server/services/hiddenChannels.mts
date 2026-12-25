/**
 * #10 (0347): a hidden channel stays hidden when the provider reshuffles its playlist.
 *
 * `playlist_items.is_hidden` is what every reader filters on (the library, numbers, sport, Manage content), but an M3U
 * row's key is its line number (`pos_N`, stableIds.mts), so a provider inserting a line moved every later flag onto
 * its neighbour: a shown channel bordering a hidden group disappeared, a channel hidden on its own "moved". The flag
 * now has a record that follows the channel: `hidden_channels` keeps each hidden channel by its identity within its
 * group, and a sync re-applies it to wherever the channel now sits. Every write that hides or shows refreshes the
 * record (`capture`); a source synced for the first time since this build is captured before its rows move.
 *
 * A channel's identity: its stable id (the provider's stream id or URL hash), else its own item id for a playlist
 * that keys rows on the provider's id (Xtream), else its name (M3U placeholder lines, which have no URL). It is
 * paired with the group, because a channel cross-listed in two groups is one identity with two rows, and hiding it
 * in one group must not hide it in the other. A record whose group has no channels left (renamed: an M3U group is its
 * name, and old group rows are never deleted) matches the channel anywhere.
 *
 * New groups: after a source's first sync, a group the provider adds arrives hidden and is listed for review
 * (`new_channel_groups`, "New on the provider", D-37), unless one of its channels was shown before the sync (a
 * renamed group keeps its channels on screen).
 *
 * A former primary put first again (`restore`) goes by the record of its time as the primary, and its first lists can be
 * short: for 30 days no group is hidden for being new, and what is recorded of a channel not listed in its group yet is
 * kept, also when it is listed in another. Shown there by hand meanwhile (`shown_while_restoring`), it stays so.
 */
import * as sqlite from '../db/sqlite.mts';
import * as libraryRev from './libraryRev.mts';
import type { Db, Flag } from '../db/types.mts';

const { getDb } = sqlite;

const IDENTITY = `CASE WHEN p.stable_id IS NOT NULL AND p.stable_id <> '' THEN 's:' || p.stable_id
    WHEN p.item_id LIKE 'pos\\_%' ESCAPE '\\' THEN 'n:' || p.name ELSE 'i:' || p.item_id END`;

export function ensure(db: Db = getDb()): void {
    db.exec(`CREATE TABLE IF NOT EXISTS hidden_channels (
        source_id INTEGER NOT NULL, category_id TEXT NOT NULL, identity TEXT NOT NULL,
        PRIMARY KEY (source_id, category_id, identity));
    CREATE INDEX IF NOT EXISTS idx_hidden_channels_identity ON hidden_channels(source_id, identity);
    CREATE TABLE IF NOT EXISTS new_channel_groups (
        source_id INTEGER NOT NULL, category_id TEXT NOT NULL, name TEXT, channels INTEGER NOT NULL DEFAULT 0,
        found_at INTEGER NOT NULL, PRIMARY KEY (source_id, category_id));
    CREATE TABLE IF NOT EXISTS shown_while_restoring (
        source_id INTEGER NOT NULL, category_id TEXT NOT NULL, identity TEXT NOT NULL, PRIMARY KEY (source_id, category_id, identity))`);
}

const markerKey = (sourceId: number): string => `hidden_channels_captured:${sourceId}`;

const restoreKey = (sourceId: number): string => `hidden_channels_restoring:${sourceId}`;
const RESTORE_MS = 30 * 24 * 60 * 60 * 1000; // as long as a match waits for its channel (providerPromotion.mts)

/** `sourceId` is the primary again and shows what it showed then; `on` false: it is the primary no more, or gone. */
export function restore(db: Db, sourceId: number, on = true): void {
    ensure(db);
    db.prepare('DELETE FROM shown_while_restoring WHERE source_id = ?').run(sourceId);
    if (on) db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(restoreKey(sourceId), String(Date.now()));
    else db.prepare('DELETE FROM meta WHERE key = ?').run(restoreKey(sourceId));
}

function restoring(db: Db, sourceId: number): boolean {
    const row = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(restoreKey(sourceId));
    return !!row && Number(row.value) >= Date.now() - RESTORE_MS;
}

/** A live row and the key its record uses. */
interface KeyedRow { id: string; item_id: string; name: string | null; category_id: string | null; is_hidden: Flag; identity: string; key: string }

/** What a source had before a sync wrote its rows: its groups, the channels on screen, and the groups an older server never imported. */
/** `shownGroups`: by group id (goneGroups.mts). */
export interface BeforeSync { groups: Set<string>; shown: Set<string>; neverImported: Set<string>; shownGroups: Map<string, ShownGroup> }
/** A group on screen, and the identities of its channels there. */
export interface ShownGroup { name: string; channels: string[] }

/** A new group, as a sync lists it for review. */
export interface ListedGroup { categoryId: string; name: string; channels: number }

/**
 * A source's live rows with the key the record uses: the identity, and for the second and later copy of one channel
 * listed again in the same group its place among those copies ("#1", "#2"), so hiding one copy keeps the other shown
 * (production lists some NBA League Pass channels twice; rehearsal, 30 Oct).
 */
function keyedRows(db: Db, sourceId: number): KeyedRow[] {
    const rows = db.prepare<[number], KeyedRow>(`SELECT p.id, p.item_id, p.name, p.category_id, p.is_hidden, ${IDENTITY} AS identity FROM playlist_items p
        WHERE p.source_id = ? AND p.type = 'live' ORDER BY p.sort_order, p.id`).all(sourceId);
    const seen = new Map<string, number>();
    for (const r of rows) {
        const k = `${r.category_id}\u0000${r.identity}`;
        const n = seen.get(k) || 0;
        seen.set(k, n + 1);
        r.key = n ? `${r.identity}#${n}` : r.identity;
    }
    return rows;
}

/** #656: every live row's key by its row id: with its group, what Manage content names a channel by. */
export function keysByRow(db: Db, sourceId: number): Map<string, string> {
    return new Map(keyedRows(db, sourceId).map(r => [r.id, r.key]));
}

/**
 * #656: finds a channel by its group and key where the list has it now (its item id), or null when it is not listed there
 * any more. A page can be older than the list: a position it read may hold another channel since. Each source is read once.
 *
 * Lines of one group can share an address (heading lines with a made-up one), and only their order tells their keys apart.
 * So the `name` the page shows decides among them. Only the page knows what it saw at that address: another name at the key
 * is a rename when it saw one line there (`lines`), and a name found elsewhere is the line when it saw one so named (`copies`);
 * of several copies one is taken only while all are there.
 */
export function finder(db: Db): (sourceId: number, categoryId: unknown, key: string, seen?: { name?: unknown; lines?: unknown; copies?: unknown }) => string | null {
    const at = (category: unknown, key: string) => `${category ?? ''}\u0000${key}`;
    const lists = new Map<number, { byKey: Map<string, KeyedRow>; sharing: Map<string, KeyedRow[]> }>();
    return (sourceId, categoryId, key, { name, lines = 1, copies = 1 } = {}) => {
        let list = lists.get(sourceId);
        if (!list) {
            lists.set(sourceId, list = { byKey: new Map(), sharing: new Map() });
            for (const r of keyedRows(db, sourceId)) {
                list.byKey.set(at(r.category_id, r.key), r);
                const same = at(r.category_id, r.identity), rows = list.sharing.get(same);
                if (rows) rows.push(r); else list.sharing.set(same, [r]);
            }
        }
        const row = list.byKey.get(at(categoryId, key));
        if (row && (typeof name !== 'string' || (row.name === name && copies === 1))) return row.item_id;
        const rows = list.sharing.get(at(categoryId, row ? row.identity : key.replace(/#\d+$/, ''))) ?? [];
        const named = rows.filter(r => r.name === name);
        if (typeof copies === 'number' && copies > 1) return row && row.name === name && named.length >= copies ? row.item_id : null; // which copy went is not known
        if (named[0] && named.length === 1) return named[0].item_id;
        return row && rows.length === 1 && lines === 1 ? row.item_id : null;
    };
}

/** Record a source's hidden live channels as they sit now. Run after every write that hides or shows. */
export function capture(db: Db, sourceId: number): void {
    ensure(db);
    db.transaction(() => {
        const rows = keyedRows(db, sourceId);
        const { kept, elsewhere } = restoring(db, sourceId) ? notListedYet(db, sourceId, rows) : { kept: [], elsewhere: new Set<KeyedRow>() };
        db.prepare('DELETE FROM hidden_channels WHERE source_id = ?').run(sourceId);
        const insert = db.prepare('INSERT OR IGNORE INTO hidden_channels (source_id, category_id, identity) VALUES (?, ?, ?)');
        for (const r of rows) if (r.is_hidden && !elsewhere.has(r)) insert.run(sourceId, r.category_id, r.key);
        for (const r of kept) insert.run(sourceId, r.category_id, r.identity);
        db.prepare('DELETE FROM shown_while_restoring WHERE source_id = ?').run(sourceId);
        const show = db.prepare('INSERT OR IGNORE INTO shown_while_restoring (source_id, category_id, identity) VALUES (?, ?, ?)');
        for (const r of elsewhere) if (!r.is_hidden) show.run(sourceId, r.category_id, r.key);
        db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
            .run(markerKey(sourceId), String(Date.now()));
    })();
}

/** A whole group is about to be shown: that goes for its channels that are not listed yet too. `capture` follows. */
export function showGroup(db: Db, sourceId: number, categoryId: string | number): void {
    ensure(db);
    db.prepare('DELETE FROM hidden_channels WHERE source_id = ? AND category_id = ?').run(sourceId, String(categoryId));
}

/**
 * `kept`: what is recorded of channels not listed in that group. `elsewhere`: the rows of one whose whole group is missing,
 * in groups it is not recorded in: hidden for now, as if its group was renamed (`after`), or shown since by hand.
 */
function notListedYet(db: Db, sourceId: number, rows: KeyedRow[]): { kept: { category_id: string; identity: string }[]; elsewhere: Set<KeyedRow> } {
    const pair = (group: string | null, identity: string) => `${group}\u0000${identity}`;
    const groups = new Set(rows.map(r => r.category_id)), listed = new Set(rows.map(r => pair(r.category_id, r.key)));
    const record = db.prepare<[number], { category_id: string; identity: string }>('SELECT category_id, identity FROM hidden_channels WHERE source_id = ?').all(sourceId);
    const recorded = new Set(record.map(h => pair(h.category_id, h.identity)));
    const kept = record.filter(h => !listed.has(pair(h.category_id, h.identity)));
    const missing = new Set(kept.filter(h => !groups.has(h.category_id)).map(h => h.identity));
    return { kept, elsewhere: new Set(rows.filter(r => missing.has(r.key) && !recorded.has(pair(r.category_id, r.key)))) };
}

/** `capture` for every source named in `sourceIds` (strings or numbers), ignoring anything that is not an id. */
export function captureAll(db: Db, sourceIds: Iterable<unknown>): void {
    for (const id of new Set([...sourceIds].map(Number).filter(Number.isInteger))) capture(db, id);
}

/**
 * D-92: an older server could leave groups out of a playlist (`importExclusions`, { "<sourceId>": [category ids] }). They are
 * imported again, so the first sync that has one hides it, as a group hidden by hand. The list stays in the settings until
 * then, which also covers a restored backup. That server went on importing a listed group that held a favourite or the channel
 * of a coming recording: one like that is on screen today and stays so.
 */
type NeverImported = Record<string, unknown>;

function storedNeverImported(db: Db): NeverImported {
    const row = db.prepare<[], { value: string }>(`SELECT value FROM app_settings WHERE key = 'importExclusions'`).get();
    try {
        const all = JSON.parse(row?.value || '{}');
        return all && typeof all === 'object' ? all : {};
    } catch { return {}; }
}

function neverImported(db: Db, sourceId: number): Set<string> {
    const list = storedNeverImported(db)[String(sourceId)];
    if (!Array.isArray(list)) return new Set();
    const recordings = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_recordings'`).get(); // made on its first use
    const inUse = db.prepare<[number, string], unknown>(`SELECT 1 FROM playlist_items p WHERE p.source_id = ? AND p.type = 'live' AND p.category_id = ? AND (
        EXISTS (SELECT 1 FROM favorites f WHERE f.source_id = p.source_id AND f.item_type = 'channel'
            AND ((f.stable_id IS NULL AND f.item_id = p.item_id) OR f.stable_id = p.stable_id))
        ${recordings ? `OR EXISTS (SELECT 1 FROM scheduled_recordings s WHERE s.source_id = p.source_id AND s.status IN ('scheduled', 'waiting', 'recording')
            AND ((s.channel_stable_id IS NULL AND s.channel_item_id = p.item_id) OR s.channel_stable_id = p.stable_id))` : ''}) LIMIT 1`);
    return new Set(list.map(String).filter(id => !inUse.get(sourceId, id)));
}

/** The whole list was written: only groups it did not have wait for a later sync. */
function settleNeverImported(db: Db, sourceId: number, waiting: string[]): void {
    const all = storedNeverImported(db);
    if (!(String(sourceId) in all)) return;
    if (waiting.length) all[String(sourceId)] = waiting; else delete all[String(sourceId)];
    db.prepare(`UPDATE app_settings SET value = ? WHERE key = 'importExclusions'`).run(JSON.stringify(all));
}

/**
 * Before a playlist sync writes rows: capture once if this source never was (the migration from positional flags),
 * and note the groups that exist and the channels that are shown, for `after`.
 */
export function before(db: Db, sourceId: number): BeforeSync {
    ensure(db);
    if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(markerKey(sourceId))) capture(db, sourceId);
    const groups = new Set(db.prepare<[number], { category_id: string }>(`SELECT category_id FROM categories WHERE source_id = ? AND type = 'live'`)
        .all(sourceId).map(r => r.category_id));
    const shownGroups = shownIn(db, sourceId);
    const shown = new Set([...shownGroups.values()].flatMap(g => g.channels));
    return { groups, shown, neverImported: neverImported(db, sourceId), shownGroups };
}

/** The channels on screen, by group. */
export function shownIn(db: Db, sourceId: number): Map<string, ShownGroup> {
    const groups = new Map<string, ShownGroup>();
    for (const r of db.prepare<[number], { id: string; name: string; identity: string }>(`SELECT c.category_id AS id, c.name, ${IDENTITY} AS identity FROM playlist_items p
        JOIN categories c ON c.source_id = p.source_id AND c.type = p.type AND c.category_id = p.category_id
        WHERE p.source_id = ? AND p.type = 'live' AND p.is_hidden = 0 AND c.is_hidden = 0`).iterate(sourceId)) {
        const group = groups.get(r.id);
        if (group) group.channels.push(r.identity); else groups.set(r.id, { name: r.name, channels: [r.identity] });
    }
    return groups;
}

/**
 * After the rows and groups are written: every row's flag from the record, then new groups hidden and listed.
 * Returns the new groups listed for review. `complete` is false when only part of the list was written.
 */
export function after(db: Db, sourceId: number, state?: BeforeSync | null, complete = true): ListedGroup[] {
    ensure(db);
    const now = Date.now();
    const listed = db.transaction((): ListedGroup[] => {
        // Worked out here, not in one correlated UPDATE: on a 19,000-row playlist that took 22 s (rehearsal on a
        // copy of production, 30 Oct). Only rows whose flag changes are written.
        const record = new Map<string, Set<string | null>>();
        for (const h of db.prepare<[number], { category_id: string; identity: string }>('SELECT category_id, identity FROM hidden_channels WHERE source_id = ?').all(sourceId)) {
            if (!record.has(h.identity)) record.set(h.identity, new Set());
            record.get(h.identity)!.add(h.category_id);
        }
        const rows = keyedRows(db, sourceId);
        const shownHere = new Set(db.prepare<[number], { k: string }>(`SELECT category_id || char(0) || identity AS k FROM shown_while_restoring WHERE source_id = ?`).all(sourceId).map(r => r.k));
        const occupied = new Set(rows.map(r => r.category_id));
        const setFlag = db.prepare('UPDATE playlist_items SET is_hidden = ? WHERE id = ?');
        for (const r of rows) {
            const groups = record.get(r.key);
            const hidden = groups ? (groups.has(r.category_id) || ([...groups].some(g => !occupied.has(g)) && !shownHere.has(`${r.category_id}\u0000${r.key}`))) : false;
            if (Number(hidden) !== r.is_hidden) setFlag.run(hidden ? 1 : 0, r.id);
        }
        const listed: ListedGroup[] = [];
        const hideGroup = db.prepare(`UPDATE categories SET is_hidden = 1 WHERE source_id = ? AND type = 'live' AND category_id = ?`);
        const hideRows = db.prepare(`UPDATE playlist_items SET is_hidden = 1 WHERE source_id = ? AND type = 'live' AND category_id = ?`);
        const excluded = [...(state?.neverImported || [])];
        // Added to the record, never `capture`: this list can be a part of it, and a channel hidden by hand but missing from it
        // would lose its record and come back on screen.
        const keep = db.prepare('INSERT OR IGNORE INTO hidden_channels (source_id, category_id, identity) VALUES (?, ?, ?)');
        const hide = (group: string) => {
            hideGroup.run(sourceId, group);
            hideRows.run(sourceId, group);
            for (const r of rows) if (r.category_id === group) keep.run(sourceId, group, r.key);
        };
        for (const id of excluded.filter(g => occupied.has(g))) hide(id);
        if (complete) settleNeverImported(db, sourceId, excluded.filter(g => !occupied.has(g)));
        // The first sync of a source shows everything, as before: there is nothing yet to keep tidy.
        if (!state || state.groups.size === 0 || restoring(db, sourceId)) return listed;
        const groups = db.prepare<[number], { category_id: string; name: string }>(`SELECT category_id, name FROM categories WHERE source_id = ? AND type = 'live'`).all(sourceId);
        const members = db.prepare<[number, string], { identity: string }>(`SELECT ${IDENTITY} AS identity FROM playlist_items p
            WHERE p.source_id = ? AND p.type = 'live' AND p.category_id = ?`);
        const list = db.prepare(`INSERT INTO new_channel_groups (source_id, category_id, name, channels, found_at)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT(source_id, category_id) DO UPDATE SET name = excluded.name, channels = excluded.channels`);
        for (const g of groups) {
            if (state.groups.has(g.category_id) || state.neverImported.has(g.category_id)) continue;
            const ids = members.all(sourceId, g.category_id).map(r => r.identity);
            if (ids.some(id => state.shown.has(id))) continue; // a renamed group: its channels stay on screen
            hide(g.category_id);
            list.run(sourceId, g.category_id, g.name, ids.length, now);
            listed.push({ categoryId: g.category_id, name: g.name, channels: ids.length });
        }
        return listed;
    })();
    libraryRev.bumpLineupRev(); // 0894: rows' flags changed mid-sync
    return listed;
}

/** A group waiting for review, with how many channels it has now. */
export interface NewGroup { sourceId: number; categoryId: string; name: string | null; foundAt: number; channels: number }

/** The groups waiting for review, newest first, with how many channels each has now. */
export function newGroups(db: Db, sourceId?: number): NewGroup[] {
    ensure(db);
    const where = sourceId === undefined ? '' : 'WHERE n.source_id = ?';
    return db.prepare<number[], NewGroup>(`SELECT n.source_id AS sourceId, n.category_id AS categoryId, n.name, n.found_at AS foundAt,
            (SELECT COUNT(*) FROM playlist_items p WHERE p.source_id = n.source_id AND p.type = 'live'
               AND p.category_id = n.category_id) AS channels
        FROM new_channel_groups n
        JOIN categories c ON c.source_id = n.source_id AND c.type = 'live' AND c.category_id = n.category_id
        ${where} ORDER BY n.found_at DESC, n.name`).all(...(sourceId === undefined ? [] : [sourceId]));
}

/** Take groups off the review list (shown, or kept hidden on purpose). No ids: the source's whole list. */
export function dismiss(db: Db, sourceId: number, categoryIds?: readonly (string | number)[] | null): number {
    ensure(db);
    if (!categoryIds) return db.prepare('DELETE FROM new_channel_groups WHERE source_id = ?').run(sourceId).changes;
    const stmt = db.prepare('DELETE FROM new_channel_groups WHERE source_id = ? AND category_id = ?');
    return db.transaction(() => categoryIds.reduce<number>((n, id) => n + stmt.run(sourceId, String(id)).changes, 0))();
}
