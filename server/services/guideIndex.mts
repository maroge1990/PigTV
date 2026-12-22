/**
 * The guide's visible-channel index (#361, 0888).
 *
 * GET /api/library/guide used to filter and sort every visible playlist row twice on every page: once to COUNT them
 * for `total`, once to find the page (ORDER BY ... LIMIT, by OFFSET or a keyset cursor). The visible set and its order
 * only change when the guide version changes (services/libraryRev.mts: a sync, a hide or show, a link, a mapping, numbers,
 * a health flip), so this keeps that order in memory - id, sort key, name, category - built once per guide version and
 * database handle. `total` and each page's ids come from it; the route then loads just the page's rows by id.
 * 0894: keyed by the lineup revision too (libraryRev.mts), which moves with each committed sync batch, and the route
 * checks every row it loads is still visible, in the category and at the index's sort key (else SQL answers).
 *
 * The order is SQLite's own (the index is read with the guide's ORDER BY), and a cursor is placed in it with a
 * comparison that matches SQLite's row-value compare for the types the index holds (numbers for the sort key, BINARY
 * text for name and id, which is UTF-8 byte order). An index holding anything else is marked not `comparable`, and the
 * route pages by cursor in SQL as before.
 */
import * as sqlite from '../db/sqlite.mts';
import { currentGuideVersion, currentLineupRev } from './libraryRev.mts';
import { VISIBLE_SQL } from './channelNumbers.mts';

const { getDb } = sqlite;

// The guide's total order (library.js): NULL sort_order (Xtream, unordered) after every M3U position, then name, then
// id, so the order is total and keyset paging lines up exactly with OFFSET paging.
const SORT_SENTINEL = 999999999;
const GUIDE_SORT_KEY = `COALESCE(p.sort_order, ${SORT_SENTINEL})`;
const GUIDE_ORDER_BY = `ORDER BY ${GUIDE_SORT_KEY} ASC, p.name ASC, p.id ASC`;

// One category's slice is kept per category asked for, up to this many (a client cannot grow it without bound).
const CATEGORY_SLICES = 200;

/** A row of the guide's order: id, sort key, name, category, source. */
interface Row { [key: string]: any }
interface Index { [key: string]: any; rows: Row[] }
interface Key { sk: number; name: string; id: string }

let cache: Index | null = null;

/** The index for the current guide version: { version, rows: [{ id, name, category, sk }], comparable, total(cat), slice(cat) }. */
function current() {
    const db = getDb();
    // No version, no index (a sandbox without package.json cannot name the build): the route pages in SQL.
    let version;
    try { version = `${currentGuideVersion()}|${currentLineupRev()}`; } catch { return null; }
    if (cache && cache.db === db && cache.version === version) return cache;
    const rows = db.prepare<unknown[], Row>(`
        SELECT p.id, p.name, p.category_id AS category, p.source_id AS source, ${GUIDE_SORT_KEY} AS sk
        FROM playlist_items p
        WHERE ${VISIBLE_SQL}
        ${GUIDE_ORDER_BY}
    `).all();
    const comparable = rows.every((r: Row) => typeof r.sk === 'number' && typeof r.name === 'string' && typeof r.id === 'string');
    cache = { db, version, rows, comparable, byCategory: new Map() };
    return cache;
}

// C-AB: All without an account's hidden categories, one slice per hidden set asked for, up to this many.
const HIDDEN_SLICES = 50;
/** A hidden set's slice key: its sorted keys as JSON, so no category id (any text) can make two sets share one (1026). */
const hiddenSliceKey = (hidden: Set<string>) => JSON.stringify([...hidden].sort());

/** The index's rows in one category (or all of them for none), in guide order; with `hidden` (a Set of
 * "sourceId:categoryId", C-AB) All leaves those categories out. */
function rowsFor(index: Index, category: string | null | undefined, hidden: Set<string> | null) {
    if (!category && hidden && hidden.size) {
        const sliceKey = hiddenSliceKey(hidden);
        if (!index.byHidden) index.byHidden = new Map();
        let rows = index.byHidden.get(sliceKey);
        if (!rows) {
            rows = index.rows.filter((r: Row) => !hidden.has(`${r.source}:${r.category}`));
            if (index.byHidden.size < HIDDEN_SLICES) index.byHidden.set(sliceKey, rows);
        }
        return rows;
    }
    if (!category) return index.rows;
    let rows = index.byCategory.get(category);
    if (!rows) {
        rows = index.rows.filter((r: Row) => r.category === category);
        if (index.byCategory.size < CATEGORY_SLICES) index.byCategory.set(category, rows);
    }
    return rows;
}

const utf8 = (s: string) => Buffer.from(s, 'utf8');
/** SQLite's BINARY collation: memcmp of the UTF-8 bytes, the shorter first on a common prefix. */
function compareBinary(a: string, b: string) {
    if (a === b) return 0;
    return Buffer.compare(utf8(a), utf8(b));
}
/** (sk, name, id) compared as SQLite compares the guide's row values. */
function compareKey(row: Row, key: Key) {
    if (row.sk !== key.sk) return row.sk < key.sk ? -1 : 1;
    return compareBinary(row.name, key.name) || compareBinary(row.id, key.id);
}

/** The position of the first row after a cursor's key (`(sk, name, id) > key`), by binary search. */
function firstAfter(rows: Row[], key: Key) {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (compareKey(rows[mid]!, key) > 0) hi = mid; else lo = mid + 1;
    }
    return lo;
}

/**
 * One page of the guide's order: { total, rows } with up to `take` index rows ({ id, name, category, sk }), after `cursorKey` (keyset) or from `offset`.
 * Returns null when this index cannot answer it exactly (no guide version, or a cursor against an index that is not
 * `comparable`).
 */
function page({ category, cursorKey, offset, take, hidden = null }: { category?: string | null; cursorKey?: Key | null; offset: number; take: number; hidden?: Set<string> | null }) {
    const index = current();
    if (!index || (cursorKey && !index.comparable)) return null;
    const rows = rowsFor(index, category, hidden);
    const from = cursorKey ? firstAfter(rows, cursorKey) : offset;
    return { total: rows.length, rows: rows.slice(from, from + take) };
}

/** Drop the index (the route found it out of step with the table): the next page builds it again. */
function invalidate() { cache = null; }

export { SORT_SENTINEL, GUIDE_SORT_KEY, GUIDE_ORDER_BY, page, invalidate, compareKey, hiddenSliceKey };
