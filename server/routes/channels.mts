import express from 'express';
import type { Response } from 'express';
import { requireAdmin } from '../auth.mts';
import * as sqlite from '../db/sqlite.mts';
import * as libraryRev from '../services/libraryRev.mts';
import syncService from '../services/syncService.mts';
import { refreshChannelNumbers } from '../services/channelNumbers.mts';
import * as hiddenChannels from '../services/hiddenChannels.mts';
import { LIST_CHANGED } from '../services/listedChannel.mts';
import type { Db } from '../db/types.mts';

const router = express.Router();
const { getDb } = sqlite;
const { bumpLibraryRev } = libraryRev;

/** One thing to hide or show, as the web sends it (unchecked: a list may hold anything). */
interface Item { sourceId: number | string; itemType: string; itemId: string; categoryId?: string | null; key?: string; name?: string; lines?: number; copies?: number }

/**
 * #656: the items as the list has them now. A channel sent with its group, `key` and name (GET /api/sources/:id/catalogue) is
 * found by those, wherever it sits; its item id is a list position that may hold another channel since the page was
 * read. Null when one is not listed there any more: nothing may be written then.
 */
function asListedNow(db: Db, items: Item[]): Item[] | null {
    const find = hiddenChannels.finder(db);
    const now: Item[] = [];
    for (const i of items) {
        if (i?.itemType !== 'channel' || typeof i.key !== 'string') { now.push(i); continue; }
        const itemId = find(Number(i.sourceId), i.categoryId, i.key, i);
        if (itemId === null) return null;
        now.push({ ...i, itemId });
    }
    return now;
}

/**
 * #167: a sync rewrites a playlist's rows in batches and moves their hidden flags back onto the right channels only at
 * the end, so a visibility change in between would be recorded against rows that are part-way through moving. It is
 * refused, with a message the web shows, until the sync finishes (usually well under a minute).
 */
function refuseWhileSyncing(res: Response, sourceIds: unknown[]): boolean {
    const busy = [...new Set(sourceIds.map(Number))].filter(id => Number.isInteger(id) && syncService.isSyncing(id));
    if (!busy.length) return false;
    res.status(409).json({ error: 'Channels are being updated from the provider. Try again when the sync finishes.' });
    return true;
}

// Helper to map API item types to DB types and tables. #291: live channels and groups only (films and series are
// no longer stored, #270); any other type is refused.
function mapItemType(apiType: unknown): { table: 'playlist_items' | 'categories'; type: 'live' } | null {
    switch (apiType) {
        case 'channel': return { table: 'playlist_items', type: 'live' };
        case 'group': return { table: 'categories', type: 'live' };
        default: return null;
    }
}

// Hide item
/**
 * Keep a category and its items in step.
 *
 * The UI treats a category as one switch, and the stream query filters on both
 * the item's own flag and its category's. If only one side is written they can
 * disagree — a visible channel inside a hidden category simply disappears, with
 * nothing in the interface to explain why. Cascading on write means the two can
 * never drift, including after a sync inserts new rows.
 */
function cascadeCategory(db: Db, sourceId: unknown, type: string, categoryId: unknown, hidden: boolean): number {
    const stmt = db.prepare(`
        UPDATE playlist_items SET is_hidden = ?
        WHERE source_id = ? AND type = ? AND category_id = ?
    `);
    const result = stmt.run(hidden ? 1 : 0, sourceId, type, String(categoryId));
    return result.changes;
}

router.post('/hide', requireAdmin, async (req, res) => {
    try {
        const { sourceId, itemType, itemId } = req.body as Item;
        const mapping = mapItemType(itemType);

        if (!mapping) return res.status(400).json({ error: 'Invalid item type' });
        if (refuseWhileSyncing(res, [sourceId])) return;

        const db: Db = getDb();
        const idCol = mapping.table === 'categories' ? 'category_id' : 'item_id';

        const stmt = db.prepare(`
            UPDATE ${mapping.table} 
            SET is_hidden = 1 
            WHERE source_id = ? AND type = ? AND ${idCol} = ?
        `);

        stmt.run(sourceId, mapping.type, itemId);

        let cascaded = 0;
        if (mapping.table === 'categories') {
            cascaded = cascadeCategory(db, sourceId, mapping.type, itemId, true);
            hiddenChannels.dismiss(db, Number(sourceId), [itemId]); // kept hidden on purpose: reviewed
        }
        hiddenChannels.capture(db, Number(sourceId)); // #10: the record follows the channel

        bumpLibraryRev();
        refreshChannelNumbers(); // 0117: a shown channel gets a number, a hidden one is reserved
        res.json({ success: true, cascaded });
    } catch (err) {
        console.error('Error hiding item:', err);
        res.status(500).json({ error: 'Failed to hide item' });
    }
});

// Show item
router.post('/show', requireAdmin, async (req, res) => {
    try {
        const { sourceId, itemType, itemId } = req.body as Item;
        const mapping = mapItemType(itemType);

        if (!mapping) return res.status(400).json({ error: 'Invalid item type' });
        if (refuseWhileSyncing(res, [sourceId])) return;

        const db: Db = getDb();
        const idCol = mapping.table === 'categories' ? 'category_id' : 'item_id';

        const stmt = db.prepare(`
            UPDATE ${mapping.table} 
            SET is_hidden = 0 
            WHERE source_id = ? AND type = ? AND ${idCol} = ?
        `);

        stmt.run(sourceId, mapping.type, itemId);

        let cascaded = 0;
        if (mapping.table === 'categories') {
            cascaded = cascadeCategory(db, sourceId, mapping.type, itemId, false);
            hiddenChannels.showGroup(db, Number(sourceId), itemId);
            hiddenChannels.dismiss(db, Number(sourceId), [itemId]);
        }
        hiddenChannels.capture(db, Number(sourceId)); // #10: the record follows the channel

        bumpLibraryRev();
        refreshChannelNumbers(); // 0117: a shown channel gets a number, a hidden one is reserved
        res.json({ success: true, cascaded });
    } catch (err) {
        console.error('Error showing item:', err);
        res.status(500).json({ error: 'Failed to show item' });
    }
});

/** A group shown or hidden by the admin has been reviewed: off "New on the provider". */
function dismissGroups(db: Db, items: Item[]): void {
    for (const i of items) {
        if (mapItemType(i && i.itemType)?.table === 'categories') hiddenChannels.dismiss(db, Number(i.sourceId), [i.itemId]);
    }
}

// Bulk Hide
router.post('/hide/bulk', requireAdmin, async (req, res) => {
    try {
        const { items: sent } = req.body as { items: Item[] };
        if (!Array.isArray(sent)) return res.status(400).json({ error: 'items array required' });
        if (refuseWhileSyncing(res, sent.map(i => i && i.sourceId))) return;

        const db: Db = getDb();
        const items = asListedNow(db, sent);
        if (!items) return res.status(409).json(LIST_CHANGED);

        // Prepare statements once
        const hideCat = db.prepare('UPDATE categories SET is_hidden = 1 WHERE source_id = ? AND type = ? AND category_id = ?');
        const hideItem = db.prepare('UPDATE playlist_items SET is_hidden = 1 WHERE source_id = ? AND type = ? AND item_id = ?');

        // Cascading statements (hide all children of a category)
        const hideCatChildren = db.prepare('UPDATE playlist_items SET is_hidden = 1 WHERE source_id = ? AND type = ? AND category_id = ?');

        const runBulk = db.transaction((list: Item[]) => {
            for (const item of list) {
                const mapping = mapItemType(item.itemType);
                if (mapping) {
                    if (mapping.table === 'categories') {
                        // Hide the category
                        hideCat.run(item.sourceId, mapping.type, item.itemId);
                        // Cascade to children
                        hideCatChildren.run(item.sourceId, mapping.type, item.itemId);
                    } else {
                        // Hide individual item
                        hideItem.run(item.sourceId, mapping.type, item.itemId);
                    }
                }
            }
        });

        runBulk(items);
        hiddenChannels.captureAll(db, items.map(i => i && i.sourceId)); // #10
        dismissGroups(db, items); // kept hidden on purpose: reviewed
        bumpLibraryRev();
        refreshChannelNumbers(); // 0117: a shown channel gets a number, a hidden one is reserved
        res.json({ success: true, count: items.length });
    } catch (err) {
        if ((err as { code?: string }).code === 'SQLITE_BUSY') {
            return res.status(503).json({ error: 'Database is busy, please try again' });
        }
        console.error('Error bulk hide:', err);
        res.status(500).json({ error: 'Failed' });
    }
});

// Bulk Show
router.post('/show/bulk', requireAdmin, async (req, res) => {
    try {
        const { items: sent } = req.body as { items: Item[] };
        if (!Array.isArray(sent)) return res.status(400).json({ error: 'items array required' });
        if (refuseWhileSyncing(res, sent.map(i => i && i.sourceId))) return;

        const db: Db = getDb();
        const items = asListedNow(db, sent);
        if (!items) return res.status(409).json(LIST_CHANGED);

        // Prepare statements once
        const showCat = db.prepare('UPDATE categories SET is_hidden = 0 WHERE source_id = ? AND type = ? AND category_id = ?');
        const showItem = db.prepare('UPDATE playlist_items SET is_hidden = 0 WHERE source_id = ? AND type = ? AND item_id = ?');

        // Cascading statements (show all children of a category)
        const showCatChildren = db.prepare('UPDATE playlist_items SET is_hidden = 0 WHERE source_id = ? AND type = ? AND category_id = ?');

        const runBulk = db.transaction((list: Item[]) => {
            for (const item of list) {
                const mapping = mapItemType(item.itemType);
                if (mapping) {
                    if (mapping.table === 'categories') {
                        // Show the category
                        showCat.run(item.sourceId, mapping.type, item.itemId);
                        // Cascade to children
                        showCatChildren.run(item.sourceId, mapping.type, item.itemId);
                        hiddenChannels.showGroup(db, Number(item.sourceId), item.itemId);
                    } else {
                        // Show individual item
                        showItem.run(item.sourceId, mapping.type, item.itemId);
                    }
                }
            }
        });

        runBulk(items);
        hiddenChannels.captureAll(db, items.map(i => i && i.sourceId)); // #10
        dismissGroups(db, items);
        bumpLibraryRev();
        refreshChannelNumbers(); // 0117: a shown channel gets a number, a hidden one is reserved
        res.json({ success: true, count: items.length });
    } catch (err) {
        if ((err as { code?: string }).code === 'SQLITE_BUSY') {
            return res.status(503).json({ error: 'Database is busy, please try again' });
        }
        console.error('Error bulk show:', err);
        res.status(500).json({ error: 'Failed' });
    }
});

// #10 (0347): groups the provider added since the last sync, which arrive hidden ("New on the provider", D-37).
router.get('/new-groups', requireAdmin, (req, res) => {
    try {
        const sourceId = req.query.sourceId === undefined ? undefined : Number(req.query.sourceId);
        if (sourceId !== undefined && !Number.isInteger(sourceId)) return res.status(400).json({ error: 'Invalid sourceId' });
        res.json(hiddenChannels.newGroups(getDb(), sourceId));
    } catch (err) {
        console.error('Error listing new groups:', (err as Error).message);
        res.status(500).json({ error: 'Failed to list new groups' });
    }
});

// Take groups off the review list without showing them (Keep hidden). No categoryIds: the source's whole list.
router.post('/new-groups/dismiss', requireAdmin, (req, res) => {
    try {
        const sourceId = Number(req.body && req.body.sourceId);
        const ids = req.body && req.body.categoryIds;
        if (!Number.isInteger(sourceId)) return res.status(400).json({ error: 'sourceId required' });
        if (ids !== undefined && (!Array.isArray(ids) || ids.some(i => typeof i !== 'string' && typeof i !== 'number'))) {
            return res.status(400).json({ error: 'categoryIds must be a list' });
        }
        res.json({ success: true, dismissed: hiddenChannels.dismiss(getDb(), sourceId, ids) });
    } catch (err) {
        console.error('Error dismissing new groups:', (err as Error).message);
        res.status(500).json({ error: 'Failed to dismiss' });
    }
});

export default router;

