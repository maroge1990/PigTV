/**
 * The Guide's categories per account (C-AB, flag `guideCategories`; D-41 style, like sport follows).
 *
 * Each account keeps its own order of the live categories the admin brought in (web Sources), and which of them it hides
 * from its Guide. Stored in `account_guide_categories` (user, source, category, hidden, position), apart from anything a
 * sync writes; `account_guide_category_revs` holds a per-account revision that GET /api/library/guide/version folds in, so
 * the account's other devices reload when it changes.
 *
 * - A new account sees every category, in the provider's order.
 * - A category with no row for the account (new since it last saved) is shown, after the ordered ones.
 * - A row whose category the admin hid or removed is never matched, so it drops out; it comes back if the category does.
 * - Hidden = hidden from this account's Guide only: its row leaves GET /api/library/categories and its channels leave the
 *   Guide's All (/api/library/guide and /channels without a category). Search, Sport, Favourites, recordings and rules
 *   ignore it.
 */
import * as sqlite from '../db/sqlite.mts';
import { LINKED_SIBLING_SQL, PROVIDER_ON_SQL } from './channelNumbers.mts';
import type { Db, Flag } from '../db/types.mts';

const { getDb } = sqlite;

const MAX_ENTRIES = 5000; // a PUT names at most this many categories in all (a provider has about 40)
export const key = (sourceId: number, id: string): string => `${sourceId}:${id}`;
const bad = (message: string): Error & { status: number } => Object.assign(new Error(message), { status: 400 });

interface CategoryRow { source_id: number; category_id: string; name: string; channel_count: number }
interface StoredRow { source_id: number; category_id: string; hidden: Flag; position: number }
type IsSport = (sourceId: number, categoryId: string) => boolean;

/** One category as the API lists it; `hidden` and `position` only in the whole list (`all`). */
export interface GuideCategory { id: string; sourceId: number; name: string; channelCount: number; sport: boolean; hidden?: boolean; position?: number }

/** The admin-visible live categories that have a visible channel, in the provider's order (the old answer). */
function adminCategories(db: Db): CategoryRow[] {
    return db.prepare<[], CategoryRow>(`
        SELECT c.source_id, c.category_id, c.name,
               (SELECT COUNT(*) FROM playlist_items p
                 WHERE p.source_id = c.source_id AND p.type = 'live'
                   AND p.category_id = c.category_id AND p.is_hidden = 0
                   AND NOT ${LINKED_SIBLING_SQL} AND ${PROVIDER_ON_SQL}) AS channel_count
        FROM categories c
        WHERE c.type = 'live' AND c.is_hidden = 0
        ORDER BY CASE WHEN c.sort_order IS NULL THEN 1 ELSE 0 END, c.sort_order ASC, c.name ASC
    `).all().filter(r => r.channel_count > 0);
}

/** The account's stored rows by "source:category". */
function storedRows(db: Db, userId: number | string): Map<string, StoredRow> {
    const out = new Map<string, StoredRow>();
    for (const r of db.prepare<[number], StoredRow>('SELECT source_id, category_id, hidden, position FROM account_guide_categories WHERE user_id = ?')
        .all(Number(userId))) out.set(key(r.source_id, r.category_id), r);
    return out;
}

/**
 * The account's categories: the shown ones in its order (stored position, then new ones in provider order), then the
 * hidden ones in their stored order. Each { row, hidden, position } with position its index in that list.
 */
function personal(db: Db, userId: number | string): { row: CategoryRow; hidden: boolean; position: number }[] {
    const stored = storedRows(db, userId);
    const all = adminCategories(db).map((row, providerIndex) => {
        const s = stored.get(key(row.source_id, row.category_id));
        return { row, providerIndex, hidden: !!(s && s.hidden), position: s ? s.position : null };
    });
    const byStored = (a: (typeof all)[number], b: (typeof all)[number]): number => {
        if (a.position !== null && b.position !== null) return a.position - b.position || a.providerIndex - b.providerIndex;
        if (a.position !== null) return -1;
        if (b.position !== null) return 1;
        return a.providerIndex - b.providerIndex;
    };
    const shown = all.filter(c => !c.hidden).sort(byStored);
    const hidden = all.filter(c => c.hidden).sort(byStored);
    return [...shown, ...hidden].map((c, i) => ({ row: c.row, hidden: c.hidden, position: i }));
}

/**
 * GET /api/library/categories for an account: the shown categories in its order; with `all`, every admin-visible
 * category with `hidden` and `position` (Settings › TV Guide › Categories).
 */
export function list(userId: number | string, { all = false, isSport = () => false }: { all?: boolean; isSport?: IsSport | undefined } = {}): GuideCategory[] {
    const db: Db = getDb();
    return personal(db, userId)
        .filter(c => all || !c.hidden)
        .map(({ row, hidden, position }) => ({
            id: row.category_id,
            sourceId: row.source_id,
            name: row.name,
            channelCount: row.channel_count,
            sport: isSport(row.source_id, row.category_id),
            ...(all ? { hidden, position } : {})
        }));
}

/** The account's hidden categories as a Set of "sourceId:categoryId" (empty when none, or on any failure). */
export function hiddenSet(userId: number | string): Set<string> {
    try {
        const db: Db = getDb();
        return new Set(db.prepare<[number], { source_id: number; category_id: string }>('SELECT source_id, category_id FROM account_guide_categories WHERE user_id = ? AND hidden = 1')
            .all(Number(userId)).map(r => key(r.source_id, r.category_id)));
    } catch { return new Set(); }
}

/** The account's revision (0 when it never saved). */
export function revision(userId: number | string): number {
    try {
        const db: Db = getDb();
        return db.prepare<[number], { rev: number }>('SELECT rev FROM account_guide_category_revs WHERE user_id = ?').get(Number(userId))?.rev || 0;
    } catch { return 0; }
}

interface Ref { sourceId: number; id: string }

/** [{sourceId, id}] from a body field, or a 400. */
function refs(value: unknown, field: string): Ref[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw bad(`${field} must be a list of { sourceId, id }`);
    return value.map(v => {
        const sourceId = Number(v?.sourceId);
        const id = v?.id;
        if (!Number.isInteger(sourceId) || (typeof id !== 'string' && typeof id !== 'number') || String(id) === '') {
            throw bad(`each ${field} entry needs a sourceId and an id`);
        }
        return { sourceId, id: String(id) };
    });
}

/** One category's place in the account's list, as it is stored. */
interface Choice extends Ref { hidden: Flag }

/**
 * PUT /api/me/guide-categories { order: [{sourceId, id}], hidden: [{sourceId, id}] }: the whole list, last write wins.
 * `order` is the account's order of its categories (shown and hidden); `hidden` the ones it hides. A category named in
 * neither is shown, after the ordered ones; a hidden one not in `order` goes after them. Names of categories the admin
 * does not offer are dropped; a stored category the body does not name keeps its choice and place, except that two
 * empty lists reset the account to the provider's order. Bumps the account's revision. Returns list(userId, { all: true }).
 */
export function save(userId: number | string, body: unknown, { isSport }: { isSport?: IsSport } = {}): GuideCategory[] {
    // 1026 (Codex): both lists are required, so an empty or misspelt body never wipes the account's choice.
    const sentBody = body as { order?: unknown; hidden?: unknown } | null | undefined;
    if (!sentBody || typeof sentBody !== 'object' || Array.isArray(sentBody) || !Array.isArray(sentBody.order) || !Array.isArray(sentBody.hidden)) {
        throw bad('Send { order: [...], hidden: [...] }');
    }
    const order = refs(sentBody.order, 'order');
    const hidden = refs(sentBody.hidden, 'hidden');
    if (order.length + hidden.length > MAX_ENTRIES) throw bad('Too many categories');
    const db: Db = getDb();
    const offered = new Set(adminCategories(db).map(r => key(r.source_id, r.category_id)));
    const hiddenKeys = new Set(hidden.map(r => key(r.sourceId, r.id)));
    const sent: Choice[] = [];
    const seen = new Set<string>();
    for (const r of [...order, ...hidden]) {
        const k = key(r.sourceId, r.id);
        if (seen.has(k) || !offered.has(k)) continue;
        seen.add(k);
        sent.push({ ...r, hidden: hiddenKeys.has(k) ? 1 : 0 });
    }
    // 1026 (Codex): a category the admin hid or the provider dropped for now is not on the client's list; its stored row
    // is kept (hidden or not) after the sent category it followed, so it comes back in its place. 1027 (Codex round 2):
    // the same for one the client did not send although it is offered now (it came back after the client read the list):
    // a row is only replaced by what is sent for it. 1028 (Codex fix check): two empty lists are the reset, so nothing
    // stored is kept then.
    const reset = order.length === 0 && hidden.length === 0;
    const sentKeys = new Set(sent.map(r => key(r.sourceId, r.id)));
    const away = new Map<string, Choice[]>(); // anchor key ('' = the start) -> rows
    let anchor = '';
    for (const r of reset ? [] : [...storedRows(db, userId).values()].sort((a, b) => a.position - b.position)) {
        const k = key(r.source_id, r.category_id);
        if (sentKeys.has(k)) { anchor = k; continue; }
        if (!away.has(anchor)) away.set(anchor, []);
        away.get(anchor)!.push({ sourceId: r.source_id, id: r.category_id, hidden: r.hidden ? 1 : 0 });
    }
    const rows: (Choice & { position: number })[] = [];
    const place = (r: Choice): void => { rows.push({ ...r, position: rows.length }); };
    (away.get('') || []).forEach(place);
    for (const r of sent) {
        place(r);
        (away.get(key(r.sourceId, r.id)) || []).forEach(place);
    }

    db.transaction(() => {
        db.prepare('DELETE FROM account_guide_categories WHERE user_id = ?').run(Number(userId));
        const insert = db.prepare(`INSERT INTO account_guide_categories (user_id, source_id, category_id, hidden, position)
                                   VALUES (?, ?, ?, ?, ?)`);
        for (const r of rows) insert.run(Number(userId), r.sourceId, r.id, r.hidden, r.position);
        db.prepare(`INSERT INTO account_guide_category_revs (user_id, rev) VALUES (?, 1)
                    ON CONFLICT(user_id) DO UPDATE SET rev = rev + 1`).run(Number(userId));
    })();
    return list(userId, { all: true, isSport });
}
