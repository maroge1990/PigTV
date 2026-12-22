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
import * as providerRemoval from '../services/providerRemoval.mts';
import * as rawChannels from '../services/rawChannels.mts';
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
        const change = providerPromotion.pending();
        res.json(all.map(s => ({
            ...adminSummary(s), ...(s.role === 'backup' ? { backupChannels: backupChannels.count(s.id) } : {}),
            ...(providerRemoval.isRemoving(s) ? { removing: providerRemoval.waitsFor(s.id) } : {}),
            // The next primary: until its channels are in, or not after all (`failed`: 30 days without them).
            ...(change?.toId === s.id ? { takingOver: change.expired ? 'failed' : 'waiting' } : {}),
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
 * The providers in this order: the first is the primary, the rest are backups 1..n. Another primary than now takes over once
 * its channels are in (providerPromotion.request), so its sync starts here. Returns that change's dry run, or null.
 */
function applyOrder(ids: number[], options: { removing?: boolean } = {}): ReturnType<typeof providerPromotion.request> {
    const report = getDb().transaction(() => {
        const change = providerPromotion.request(ids, options);
        const primary = change ? change.fromSourceId : ids[0]!; // until then
        const places = providerRemoval.placesOf([primary, ...ids.filter(id => id !== primary)]);
        const now = new Map(sources.listParsed().map(s => [s.id, s]));
        if (places.some(p => now.get(p.id)!.role !== p.role || (now.get(p.id)!.priority ?? null) !== p.priority)) sources.setOrder(places);
        return change;
    })();
    if (report) syncService.syncSwitched(ids[0]!).catch(console.error);
    return report;
}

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
        const report = providerPromotion.preview(target.id);
        if (!report) return res.status(400).json({ error: 'There is no primary provider' });
        res.json(report);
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
 * provider must be named once. Saved in one go. A new primary takes over once its channel
 * list is in (GET /providers `takingOver`); until then the present one stays.
 */
router.put('/order', async (req, res) => {
    try {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : null;
        const providers = (await sources.getAll()).filter(s => s.type !== 'epg');
        const known = new Set(providers.map(s => s.id));
        if (!ids || ids.length !== providers.length || new Set(ids).size !== ids.length || !ids.every((id: number) => known.has(id))) {
            return res.status(400).json({ error: 'ids must list every provider exactly once' });
        }
        const promotion = applyOrder(ids);
        res.json({ success: true, primaryChanged: !!promotion, ...(promotion ? { promotion } : {}) });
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

/**
 * DELETE /api/sources/:id[?now=1]   { success, removing? }
 *
 * The primary is not deleted at once: the first backup that is on takes its place once its channels are in, and the old one
 * goes when its lineup has moved there (`removing: true`; providerRemoval.mts). `now=1` waits for none of it.
 */
router.delete('/:id', async (req, res) => {
    try {
        const sourceId = parseInt(req.params.id);
        const existing = await sources.getById(sourceId);
        if (!existing) {
            return res.status(404).json({ error: 'Source not found' });
        }
        const now = req.query.now === '1';
        const all = providerRemoval.inOrder((await sources.getAll()).filter(s => s.type !== 'epg'));
        const others = all.filter(s => s.id !== sourceId);
        const staying = others.filter(s => !providerRemoval.isRemoving(s));
        const change = providerPromotion.pending();
        const primary = providerPromotion.currentPrimary();
        // Who is to be the primary after it: the one asked for, else the first backup that is on.
        const heir = change && change.toId !== sourceId && !change.expired ? others.find(s => s.id === change.toId)
            : staying.filter(s => s.id !== primary).find(s => s.enabled) || staying.find(s => s.id !== primary) || others.find(s => s.id !== primary);
        const orderFor = (next: Source) => [next.id, ...all.filter(s => s !== next).map(s => s.id)];
        let removing = false;
        if (primary === sourceId && heir) {
            if (now || providerPromotion.holdsNothing(sourceId)) {
                getDb().transaction(() => { providerPromotion.switchNow(orderFor(heir)); providerRemoval.remove(sourceId); })();
                syncService.syncSwitched(heir.id).catch(console.error);
            } else {
                removing = true;
                if (!providerRemoval.isRemoving(existing)) applyOrder(orderFor(heir), { removing });
            }
        } else if (change?.toId === sourceId && change.removing && heir) { // the one that was to take over: the next does
            applyOrder(orderFor(heir).filter(id => id !== sourceId)); // before its matches are gone: what they covered decides
            providerRemoval.remove(sourceId);
        } else if (!now && providerRemoval.isRemoving(existing)) {
            removing = true;
        } else if (!now && providerRemoval.waitsFor(sourceId).length) { // a backup with some of the lineup, or a recording, still on it
            sources.setOrder(providerRemoval.placesOf(all.map(s => s.id)), { removing: sourceId });
            removing = true;
        } else {
            providerRemoval.remove(sourceId);
        }
        console.log(`[Source] ${existing.name} ${removing ? 'is deleted once its lineup has moved' : 'is deleted'}`);
        res.json({ success: true, ...(removing ? { removing } : {}) });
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
