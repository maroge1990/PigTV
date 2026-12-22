import express from 'express';
const router = express.Router();
import * as dbApi from '../db.mts';
import type { Source } from '../services/providerFields.mts';
import * as sqlite from '../db/sqlite.mts';
import * as recordingsDb from '../db/recordingsDb.mts';
import syncService from '../services/syncService.mts';
import * as m3uParser from '../services/m3uParser.mts';
import * as auth from '../auth.mts';
import { bumpLibraryRev } from '../services/libraryRev.mts';
import { NUMBER_JOIN } from '../services/channelNumbers.mts';
import sportCategories from '../services/sportCategories.js';
import * as providerFields from '../services/providerFields.mts';
import * as providerAccounts from '../services/providerAccounts.mts';
import * as redactApi from '../redact.mts';
import * as sourceTest from '../services/sourceTest.mts';
import * as backupChannels from '../services/backupChannels.mts';
import * as importFilters from '../services/importFilters.mts';
import * as providerPromotion from '../services/providerPromotion.mts';
import * as epgMapping from '../services/epgMapping.mts';
import * as libraryRev from '../services/libraryRev.mts';
import * as rawChannels from '../services/rawChannels.mts';
import * as channelLinks from '../services/channelLinks.mts';
import { createRequire } from 'node:module';

const { sources } = dbApi;
const { getDb } = sqlite;
const { requireAuth, requireAdmin } = auth;
const { stripUrls } = redactApi;

// Modules loaded when first needed, not at start-up, as before (they are not converted yet).
const lazyRequire = createRequire(import.meta.url);

router.use(requireAuth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Browsing clients need identity and availability, never subscription URLs or
// credentials. Use an allowlist so future source fields are private by default.
function sourceSummary(source: Source) {
    return { id: source.id, type: source.type, name: source.name, enabled: source.enabled };
}

// What an admin sees of a source: the summary plus its provider settings (0168). The guide and
// ID overlay addresses can carry a login, so only the single-source edit form gets them
// (GET /:id); the provider list says only whether one is set. The lists everyone can read
// (GET /, GET /type/:type) and the create/update replies stay the plain summary.
const adminSummary = (source: Source) => ({ ...sourceSummary(source), ...providerFields.adminView(source) });

// Does this source have live channels? (for "one enabled primary with streams")
const hasStreams = (id: number) => Boolean(getDb().prepare(`SELECT 1 FROM playlist_items WHERE source_id = ? AND type = 'live' LIMIT 1`).get(id));

// Get all sources
router.get('/', async (req, res) => {
    try {
        const allSources = await sources.getAll();
        res.json(allSources.map(sourceSummary));
    } catch (err) {
        console.error('Error getting sources:', err);
        res.status(500).json({ error: 'Failed to get sources' });
    }
});

// Get sync status for all sources
router.get('/status', requireAdmin, async (req, res) => {
    try {
        const db = getDb();
        const statuses = db.prepare('SELECT * FROM sync_status').all();
        res.json(statuses);
    } catch (err) {
        console.error('Error getting sync status:', err);
        res.status(500).json({ error: 'Failed to get sync status' });
    }
});

// The providers with their settings (admin; 0168): every non-EPG source, role and all.
router.get('/providers', requireAdmin, async (req, res) => {
    try {
        const all = (await sources.getAll()).filter(s => s.type !== 'epg');
        // 0181: which other providers are the same account (same server and login): ids only,
        // the key behind it is a hash that is never returned.
        const { accountKeyFor } = lazyRequire('../services/accountKey');
        const keys = new Map(all.map(s => [s.id, accountKeyFor(s)]));
        const sharing = (s: Source) => keys.get(s.id)
            ? all.filter(o => o.id !== s.id && keys.get(o.id) === keys.get(s.id)).map(o => o.id)
            : [];
        // 0184: whether an Xtream login is known for it (an M3U's is read out of its playlist):
        // the account check and the provider's full channel list both need one.
        const hasLogin = (s: Source) => { try { return Boolean(providerAccounts.deriveLogin(s)); } catch { return false; } };
        res.json(all.map(s => ({
            ...adminSummary(s), ...(s.role === 'backup' ? { backupChannels: backupChannels.count(s.id) } : {}),
            hasLogin: hasLogin(s), sharesAccountWith: sharing(s) })));
    } catch (err) {
        console.error('Error getting providers:', err);
        res.status(500).json({ error: 'Failed to get providers' });
    }
});

// Get single source
router.get('/:id', requireAdmin, async (req, res) => {
    try {
        const source = await sources.getById(req.params.id as string);
        if (!source) {
            return res.status(404).json({ error: 'Source not found' });
        }
        // Only the admin edit form needs the URL/username. Passwords remain
        // write-only: an omitted password on update preserves the saved value.
        res.json({ ...adminSummary(source), url: source.url, username: source.username,
            hasPassword: Boolean(source.password),
            ...(source.type !== 'epg' ? { epgUrl: source.epgUrl ?? null, idOverlayUrl: source.idOverlayUrl ?? null } : {}) });
    } catch (err) {
        console.error('Error getting source:', err);
        res.status(500).json({ error: 'Failed to get source' });
    }
});

// Create source
// Every remaining endpoint administers sources or initiates upstream work.
router.use(requireAdmin);

/**
 * GET /api/sources/:id/catalogue?type=live   (admin; 0120)
 *
 * Everything the Sources screen's category/channel picker needs, straight from
 * SQLite, hidden items included (the picker is where they are unhidden):
 *   { categories: [{id, name, hidden, channelCount, sport}],
 *     channels:   [{id, name, categoryId, hidden, number}] }
 * both in the provider's order. `hidden` is the item's own flag; `channelCount`
 * counts every channel in the category, hidden or not; `number` is the channel
 * number (0117), null when it has none. Replaces the picker's use of the
 * Xtream-emulation routes (roadmap W2.1); the web moves onto it separately.
 * Movies and series are not supported: those pages are being removed.
 */
router.get('/:id/catalogue', async (req, res) => {
    try {
        const type = req.query.type === undefined ? 'live' : String(req.query.type);
        if (type === 'movie' || type === 'series') {
            return res.status(400).json({ error: `type=${type} is not supported` });
        }
        if (type !== 'live') return res.status(400).json({ error: 'type must be live' });

        const sourceId = parseInt(req.params.id as string, 10);
        const source = Number.isInteger(sourceId) ? await sources.getById(sourceId) : null;
        if (!source) return res.status(404).json({ error: 'Source not found' });

        const db = getDb();
        const categories = db.prepare(`
            SELECT c.category_id, c.name, c.is_hidden,
                   (SELECT COUNT(*) FROM playlist_items p
                     WHERE p.source_id = c.source_id AND p.type = c.type
                       AND p.category_id = c.category_id) AS channel_count
            FROM categories c
            WHERE c.source_id = ? AND c.type = 'live'
            ORDER BY CASE WHEN c.sort_order IS NULL THEN 1 ELSE 0 END, c.sort_order ASC, c.name ASC
        `).all(sourceId).map((c: any) => ({
            id: c.category_id,
            name: c.name,
            hidden: c.is_hidden === 1,
            channelCount: c.channel_count,
            sport: sportCategories.isSport(sourceId, c.category_id) // 0146 (C-H)
        }));
        const channels = db.prepare(`
            SELECT p.item_id, p.name, p.category_id, p.is_hidden, n.number
            FROM playlist_items p
            ${NUMBER_JOIN}
            WHERE p.source_id = ? AND p.type = 'live'
            ORDER BY CASE WHEN p.sort_order IS NULL THEN 1 ELSE 0 END, p.sort_order ASC, p.name ASC
        `).all(sourceId).map((ch: any) => ({
            id: ch.item_id,
            name: ch.name,
            categoryId: ch.category_id,
            hidden: ch.is_hidden === 1,
            number: ch.number ?? null
        }));
        res.json({ categories, channels });
    } catch (err) {
        console.error('Error getting source catalogue:', err);
        res.status(500).json({ error: 'Failed to get source catalogue' });
    }
});

/**
 * R8 (pilot): live groups this source's sync never imports.
 * GET  /api/sources/:id/import-exclusions -> { groups: [{ id, name, imported, excluded, skippedAtLastSync }] }
 * PUT  /api/sources/:id/import-exclusions { categoryIds: [...] } -> { ok } | 409 { blocked: [{ id, reason }] }
 * Takes effect at the next sync. A group with a favourite or a scheduled recording's channel is refused.
 */
router.get('/:id/import-exclusions', requireAdmin, async (req, res) => {
    const sourceId = parseInt(req.params.id as string, 10);
    if (!Number.isInteger(sourceId) || !(await sources.getById(sourceId))) return res.status(404).json({ error: 'Source not found' });
    res.json({ groups: await importFilters.overview(sourceId) });
});

router.put('/:id/import-exclusions', requireAdmin, async (req, res) => {
    const sourceId = parseInt(req.params.id as string, 10);
    if (!Number.isInteger(sourceId) || !(await sources.getById(sourceId))) return res.status(404).json({ error: 'Source not found' });
    if (!Array.isArray(req.body?.categoryIds)) return res.status(400).json({ error: 'categoryIds must be a list' });
    const filters = importFilters;
    const result = await filters.setExcluded(sourceId, req.body.categoryIds);
    if (!result.ok) {
        const names = new Map((await filters.overview(sourceId)).map(g => [g.id, g.name]));
        const why = result.blocked.map(b => `${names.get(b.id) || b.id} (${b.reason})`).join('; ');
        return res.status(409).json({ error: `Not changed. These groups can't be excluded: ${why}`, blocked: result.blocked });
    }
    res.json({ ok: true });
});

/** The rules a new source's type and address meet: creating one and testing one (#330) share them. */
function newSourceError({ type, name, url }: { type?: string; name?: string; url?: string } = {}, { needName = true } = {}) {
    if (!type || (needName && !name) || !url) return needName ? 'Type, name, and URL are required' : 'Type and URL are required';
    if (!['xtream', 'm3u', 'epg'].includes(type)) return 'Invalid source type';
    return null;
}

router.post('/', async (req, res) => {
    try {
        const { type, name, url, username, password } = req.body;

        const invalid = newSourceError(req.body);
        if (invalid) return res.status(400).json({ error: invalid });

        const all = await sources.getAll();
        const checked = providerFields.validate(req.body, { type, others: all, hasStreams, enabled: true });
        if (checked.error) return res.status(400).json({ error: checked.error });

        // 0182: a provider added after the first is a backup, at the end of the failover order,
        // unless the request says otherwise.
        const providers = all.filter(s => s.type !== 'epg');
        const place: { role?: string; priority?: number } = {};
        if (type !== 'epg' && providers.length) {
            if (!checked.fields!.role) place.role = 'backup';
            if ((checked.fields!.role || place.role) === 'backup' && checked.fields!.priority == null) {
                place.priority = Math.min(99, Math.max(0, ...providers.filter(s => s.role === 'backup').map(s => s.priority || 0)) + 1);
            }
        }

        const source = await sources.create({ type, name, url, username, password, ...checked.fields, ...place });
        // Trigger Sync
        syncService.syncSource(source.id).catch(console.error);
        res.status(201).json(sourceSummary(source));
    } catch (err) {
        console.error('Error creating source:', err);
        res.status(500).json({ error: 'Failed to create source' });
    }
});

/**
 * Save the providers in this order (first = primary, then backups 1..n) and sync the ones
 * whose role changed, in the background. Returns whether any role changed.
 */
async function applyOrder(providers: Source[], ids: number[]) {
    const before = new Map(providers.map(s => [s.id, s]));
    const places = ids.map((id: number, i: number) => ({ id, role: i === 0 ? 'primary' : 'backup', priority: i === 0 ? null : i }));
    if (!places.some(p => before.get(p.id)!.role !== p.role || (before.get(p.id)!.priority ?? null) !== p.priority)) return false;
    await sources.setOrder(places);
    const changed = places.filter(p => before.get(p.id)!.role !== p.role);
    // The demoted provider first, so its channels are out of the library before the new primary's arrive.
    changed.sort((a: { role: string }, b: { role: string }) => (a.role === 'backup' ? 0 : 1) - (b.role === 'backup' ? 0 : 1));
    (async () => { for (const p of changed) await syncService.syncSource(p.id); })().catch(console.error);
    return changed.length > 0;
}

/** The refusal while a deleted primary's lineup still waits for its successor's first sync: `code` lets the web offer to give it up. */
const stillMoving = (providers: Source[], toId: number) => ({
    code: 'lineup-moving',
    error: `The deleted provider's favourites, channel numbers and scheduled recordings are still waiting to move to ${providers.find(s => s.id === toId)?.name || 'the new primary'}. `
        + 'Try again once it has synced, or reload this page to go ahead without them.'
});

/** Primary first, then the backups by priority (empty last), then id. */
const inOrder = (providers: Source[]) => [...providers].sort((a, b) =>
    (a.role === 'backup' ? 1 : 0) - (b.role === 'backup' ? 1 : 0) || (a.priority ?? 999) - (b.priority ?? 999) || a.id - b.id);

/**
 * GET /api/sources/:id/promotion-preview   (admin; #15, 0373)
 *
 * The dry run of making this backup the primary: of the current primary's shown channels, numbers, favourites,
 * guide matches, series rules and pending recordings, how many would carry over through its links, and the
 * names of (up to 50) shown channels that would not. Changes nothing.
 */
router.get('/:id/promotion-preview', requireAdmin, async (req, res) => {
    try {
        const target = await sources.getById(req.params.id as string);
        if (!target || target.type === 'epg') return res.status(404).json({ error: 'Provider not found' });
        if (target.role !== 'backup') return res.status(400).json({ error: 'This provider is already the primary' });
        const promotion = providerPromotion;
        const fromId = promotion.currentPrimary();
        if (fromId == null) return res.status(400).json({ error: 'There is no primary provider' });
        res.json(promotion.plan(fromId, target.id).report);
    } catch (err) {
        console.error('Error previewing a promotion:', (err as Error).message);
        res.status(500).json({ error: 'Could not preview the change' });
    }
});

/**
 * GET /api/sources/:id/disable-preview   (admin)   { bookings }
 *
 * What the admin is told before the main provider is disabled: how many recordings booked on its channels are still to
 * record. They do, disabled or not (Mark, 22 Dec); only new bookings stop, with its channels out of the lists.
 */
router.get('/:id/disable-preview', requireAdmin, async (req, res) => {
    try {
        const source = await sources.getById(req.params.id as string);
        if (!source || source.type === 'epg') return res.status(404).json({ error: 'Provider not found' });
        res.json({ bookings: recordingsDb.scheduled.countPending(source.id) });
    } catch (err) {
        console.error('Error counting a provider\'s bookings:', (err as Error).message);
        res.status(500).json({ error: 'Could not count the bookings' });
    }
});

/**
 * PUT /api/sources/order   (admin; 0182)   body: { ids: [providerId, ...] }
 *
 * The order of the provider cards is the whole of their roles: the first is the primary
 * (its channels and guide are shown), the rest are backups tried in that order. Every
 * provider must be named once. Saved in one go; a provider whose role changed is synced
 * (the old primary leaves the library, the new one fills it).
 */
router.put('/order', async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : null;
        const providers = (await sources.getAll()).filter(s => s.type !== 'epg');
        const known = new Set(providers.map(s => s.id));
        if (!ids || ids.length !== providers.length || new Set(ids).size !== ids.length || !ids.every((id: number) => known.has(id))) {
            return res.status(400).json({ error: 'ids must list every provider exactly once' });
        }
        // #15 (0374): a backup made the primary takes the lineup over (providerPromotion.mts).
        // #180: until the new primary's first complete sync has used the plan, the lineup is still the old primary's:
        // an order that keeps the new one first keeps the plan, the old one back first drops it, and any other
        // primary would be built from a list not written yet, so it waits.
        const promotion = providerPromotion;
        const waiting = promotion.pending();
        let carried = null;
        if (waiting) {
            // A deleted old primary cannot be moved back: then only giving up what was to move (`abandon`) frees the order.
            const fromDeleted = !known.has(waiting.fromId);
            if (ids[0] === waiting.fromId || (fromDeleted && ids[0] !== waiting.toId && req.body.abandon === true)) promotion.clear();
            else if (ids[0] !== waiting.toId && fromDeleted) return res.status(409).json(stillMoving(providers, waiting.toId));
            else if (ids[0] !== waiting.toId) {
                const name = (id: number | undefined) => providers.find(s => s.id === id)?.name || 'The new primary';
                return res.status(409).json({ error: `${name(waiting.toId)} is still becoming the primary (its channels are being synced). `
                    + `Try again once that has finished, or move ${name(waiting.fromId)} back to the top first.` });
            }
        } else {
            const fromId = promotion.currentPrimary();
            if (fromId != null && ids[0] !== fromId && providers.find(s => s.id === ids[0])?.role === 'backup') {
                carried = promotion.store(fromId, ids[0]);
            }
        }
        res.json({ success: true, primaryChanged: await applyOrder(providers, ids), ...(carried ? { promotion: carried } : {}) });
    } catch (err) {
        console.error('Error saving the provider order:', err);
        res.status(500).json({ error: 'Failed to save the provider order' });
    }
});

// Update source
router.put('/:id', async (req, res) => {
    try {
        const existing = await sources.getById(req.params.id as string);
        if (!existing) {
            return res.status(404).json({ error: 'Source not found' });
        }

        const { name, url, username, password } = req.body;
        const checked = providerFields.validate(req.body, {
            existing, type: existing.type, enabled: existing.enabled,
            others: (await sources.getAll()).filter(o => o.id !== existing.id), hasStreams
        });
        if (checked.error) return res.status(400).json({ error: checked.error });
        const updated = await sources.update(req.params.id, {
            name: name || existing.name,
            url: url || existing.url,
            username: username !== undefined ? username : existing.username,
            password: password !== undefined ? password : existing.password,
            ...checked.fields
        });
        // Trigger Sync (if critical fields changed? safely just trigger it). 0172: except when the
        // request only touched the failover order; that changes nothing a sync reads, and a
        // backup's sync is a big one.
        const keys = Object.keys(req.body || {});
        const settingsOnly = keys.length > 0 && keys.every(k => k === 'priority');
        if (!settingsOnly) syncService.syncSource(parseInt(req.params.id as string)).catch(console.error);
        res.json(sourceSummary(updated!));
    } catch (err) {
        console.error('Error updating source:', err);
        res.status(500).json({ error: 'Failed to update source' });
    }
});

// Delete source
router.delete('/:id', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.id);
        const existing = await sources.getById(sourceId);
        if (!existing) {
            return res.status(404).json({ error: 'Source not found' });
        }

        // A provider that is still taking over a lineup keeps it from being lost: it goes once the move is done, the old
        // primary is back first, or (that one deleted) the lineup is given up (`abandon`).
        const all = (await sources.getAll()).filter(s => s.type !== 'epg');
        const waiting = providerPromotion.pending();
        if (waiting?.toId === sourceId) {
            const from = all.find(s => s.id === waiting.fromId);
            if (from) return res.status(409).json({ error: `${existing.name} is still becoming the primary (its channels are being synced). Try again once that has finished, or move ${from.name} back to the top first.` });
            if (req.query.abandon !== '1') return res.status(409).json(stillMoving(all, sourceId));
            providerPromotion.clear();
        }

        // With the primary gone the first backup that is on takes its place, and the lineup goes with it as when the order
        // is changed (#15): planned now, while the primary's channels and their links are still here to plan from.
        const others = inOrder(all.filter(s => s.id !== sourceId));
        const wasPrimary = providerPromotion.currentPrimary() === sourceId;
        const heir = wasPrimary ? others.find(s => s.enabled) || others[0] : undefined;
        if (heir?.role === 'backup' && !providerPromotion.pending()) providerPromotion.store(sourceId, heir.id);

        // Cascade delete: Clean up SQLite data for this source
        const db = getDb();
        const deleteCategories = db.prepare('DELETE FROM categories WHERE source_id = ?');
        const deleteItems = db.prepare('DELETE FROM playlist_items WHERE source_id = ?');
        const deleteEpg = db.prepare('DELETE FROM epg_programs WHERE source_id = ?');
        const deleteEpgState = db.prepare('DELETE FROM epg_state WHERE source_id = ?');
        const deleteSyncStatus = db.prepare('DELETE FROM sync_status WHERE source_id = ?');
        // 0117: a deleted source's channels will not come back; free their numbers.
        const deleteNumbers = db.prepare('DELETE FROM channel_numbers WHERE source_id = ?');

        const catResult = deleteCategories.run(sourceId);
        const itemResult = deleteItems.run(sourceId);
        const epgResult = deleteEpg.run(sourceId);
        deleteEpgState.run(sourceId);
        epgMapping.reset(); // its guide is gone
        deleteSyncStatus.run(sourceId);
        // A plan from it moves its numbers when the new primary's channels are written, and frees the rest then.
        if (providerPromotion.pending()?.fromId !== sourceId) deleteNumbers.run(sourceId);
        libraryRev.bumpLineupRev(); // 0894: gone from the guide before the awaits below
        providerAccounts.remove(sourceId); // 0168
        backupChannels.removeFor(sourceId); // 0170
        rawChannels.removeFor(sourceId); // 0178
        channelLinks.removeFor(sourceId); // 0171

        console.log(`[Source] Cascade delete for source ${sourceId}: ${catResult.changes} categories, ${itemResult.changes} items, ${epgResult.changes} EPG programs`);

        // Delete the config row (favourites, guide matches, rules and bookings stay: the plan above moves them)
        await sources.delete(sourceId);

        // 0182: the cards close up. With the primary gone, its heir takes its place.
        if (existing.type !== 'epg') {
            const rest = inOrder((await sources.getAll()).filter(s => s.type !== 'epg'));
            const left = [...rest.filter(s => s.id === heir?.id), ...rest.filter(s => s.id !== heir?.id)];
            if (left.length) await applyOrder(left, left.map(s => s.id));
        }

        // Its channels are gone from the guide too, and nothing else here
        // triggers a sync (which would otherwise bump this on its own).
        bumpLibraryRev();
        res.json({ success: true });
    } catch (err) {
        console.error('Error deleting source:', err);
        res.status(500).json({ error: 'Failed to delete source' });
    }
});

// Toggle source enabled/disabled
router.post('/:id/toggle', async (req, res) => {
    try {
        const updated = await sources.toggleEnabled(req.params.id);
        if (!updated) {
            return res.status(404).json({ error: 'Source not found' });
        }

        // Its channels leave the lists at once, or are back in them as they were; enabling then reads them again.
        bumpLibraryRev();
        if (updated.enabled) syncService.syncSource(parseInt(req.params.id as string)).catch(console.error);

        res.json(sourceSummary(updated));
    } catch (err) {
        console.error('Error toggling source:', err);
        res.status(500).json({ error: 'Failed to toggle source' });
    }
});

/**
 * GET /api/sources/:id/account   (admin; 0168)
 *   { account: { status, expiresAt, maxConnections, activeCons, isTrial, checkedAt, ok, error } | null,
 *     effective: { expiresAt, expirySource: 'account'|null, limit, expired } }
 * POST /api/sources/:id/account/check   reads the provider's player_api.php now, answers the same.
 */
/**
 * GET /api/sources/:id/backup-channels?search=&limit=   (admin; 0170)
 * A backup provider's channels for the manual pick: up to 200 rows of
 * { stream_id, name, category_name, tvg_id, overlay_tvg_id }. Never the stream URL.
 */
router.get('/:id/backup-channels', async (req, res) => {
    try {
        const source = await sources.getById(req.params.id as string);
        if (!source || source.type === 'epg') return res.status(404).json({ error: 'Provider not found' });
        res.json(backupChannels.search(source.id, req.query.search as string, req.query.limit as unknown as number));
    } catch (err) {
        console.error('Error searching backup channels:', err);
        res.status(500).json({ error: 'Failed to search the backup channels' });
    }
});

router.get('/:id/account', async (req, res) => {
    try {
        const source = await sources.getById(req.params.id as string);
        if (!source || source.type === 'epg') return res.status(404).json({ error: 'Provider not found' });
        res.json(providerAccounts.describe(source));
    } catch (err) {
        console.error('Error getting provider account:', err);
        res.status(500).json({ error: 'Failed to get the provider account' });
    }
});

router.post('/:id/account/check', async (req, res) => {
    try {
        const source = await sources.getById(req.params.id as string);
        if (!source || source.type === 'epg') return res.status(404).json({ error: 'Provider not found' });
        await providerAccounts.refresh(source.id);
        res.json(providerAccounts.describe(source));
    } catch (err) {
        console.error('Error checking provider account:', err);
        res.status(500).json({ error: 'Failed to check the provider account' });
    }
});

// Manual Sync
router.post('/:id/sync', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const source = await sources.getById(id);
        if (!source) return res.status(404).json({ error: 'Source not found' });

        // Trigger sync (async). #42: `acceptSmaller` applies a list much smaller than the last good one.
        const acceptSmaller = req.body && req.body.acceptSmaller === true;
        syncService.syncSource(id, { acceptSmaller }).catch(console.error);

        res.json({ success: true, message: 'Sync started' });
    } catch (err) {
        console.error('Error starting sync:', err);
        res.status(500).json({ error: 'Failed to start sync' });
    }
});

/**
 * POST /api/sources/test   (admin; #330)
 *
 * Tests `{ type, url, username, password }` before anything is saved: the add form calls it first and saves (and syncs)
 * only after a pass, or after the admin's "Save anyway". Writes nothing. The same rules as creating a source, the same
 * reply as testing a saved one (sourceTest.mts).
 */
router.post('/test', async (req, res) => {
    const body = req.body || {};
    const invalid = newSourceError(body, { needName: false });
    if (invalid) return res.status(400).json({ error: invalid });
    const result = await sourceTest.testSource({ type: body.type, url: body.url, username: body.username, password: body.password });
    if (!result.success && result.error) console.warn(`[Sources] Test of a new provider failed: ${result.error}`);
    res.json(result);
});

// Test source connection
router.post('/:id/test', async (req, res) => {
    try {
        const source = await sources.getById(req.params.id as string);
        if (!source) {
            return res.status(404).json({ error: 'Source not found' });
        }
        const result = await sourceTest.testSource(source as Parameters<typeof sourceTest.testSource>[0]);
        if (!result.success && result.error) console.warn(`[Sources] Test of ${source.name} failed: ${result.error}`);
        res.json(result);
    } catch (err) {
        console.error('Error testing source:', stripUrls(err && (err as Error).message));
        res.json({ success: false, error: 'The connection test failed' }); // never a library's or provider's own text
    }
});

// Estimate M3U playlist size (for large playlist warning)
const M3U_LARGE_THRESHOLD = 50000;

// Estimate by URL (for new sources before creation)
router.post('/estimate', async (req, res) => {
    try {
        const { url, type } = req.body;

        if (!url) {
            return res.status(400).json({ error: 'URL is required' });
        }

        // Only M3U sources need estimation
        if (type !== 'm3u') {
            return res.json({ count: 0, needsWarning: false, threshold: M3U_LARGE_THRESHOLD });
        }

        console.log(`[Sources] Estimating M3U size for URL...`);
        const count = await m3uParser.countEntries(url);
        console.log(`[Sources] M3U estimate: ${count} entries`);

        res.json({
            count,
            needsWarning: (count as number) > M3U_LARGE_THRESHOLD,
            threshold: M3U_LARGE_THRESHOLD
        });
    } catch (err) {
        // #330: the error can quote the address and its login: neither is logged nor returned.
        const message = stripUrls(err && (err as Error).message, [req.body && req.body.url]);
        console.error('Error estimating M3U size:', message);
        res.status(500).json({ error: 'Failed to estimate playlist size', message });
    }
});

export default router;
