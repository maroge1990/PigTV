import { createRequire } from 'node:module';
import express from 'express';
import { settings } from '../db.mts';
import syncService from '../services/syncService.mts';
import { requireAuth, requireAdmin } from '../auth.mts';

const lazyRequire = createRequire(import.meta.url);
const router = express.Router();

router.use(requireAuth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

/**
 * Get all settings
 * GET /api/settings
 */
router.get('/', async (req, res) => {
    try {
        const currentSettings = await settings.get();
        // R11: the webhook URL is often a secret (an ntfy topic, a Home Assistant id): admins only.
        if (req.user?.role !== 'admin') {
            const { notifyWebhookUrl, ...rest } = currentSettings;
            return res.json({ ...rest, notifyWebhookSet: Boolean(notifyWebhookUrl) });
        }
        res.json(currentSettings);
    } catch (err) {
        console.error('Error getting settings:', err);
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * Update settings (partial update)
 * PUT /api/settings
 */
/**
 * A recordingsPath the caller is trying to save is refused outright when it is
 * unusable (0157) - before this, a typo'd or unmounted path simply saved, and
 * the only symptom was the Status page quietly saying "unavailable" the next
 * time a recording was due.
 */
router.put('/', requireAdmin, async (req, res) => {
    try {
        const updates = { ...req.body };
        // R8: only through PUT /api/sources/:id/import-exclusions, which guards favourites and schedules.
        delete updates.importExclusions;
        if ('notifyWebhookUrl' in updates) {
            const clean = lazyRequire('../services/notify.mts').cleanUrl(updates.notifyWebhookUrl);
            if (clean === null) return res.status(400).json({ error: 'The notification webhook must be an http or https address.' });
            updates.notifyWebhookUrl = clean;
        }
        if ('notifyWebhookFormat' in updates && !['json', 'text'].includes(updates.notifyWebhookFormat)) {
            return res.status(400).json({ error: 'The notification format must be json or text.' });
        }
        if (typeof updates.recordingsPath === 'string' && updates.recordingsPath.trim()) {
            const { validateRecordingsPathSetting } = lazyRequire('../services/recordingsFolder.mts');
            const check = await validateRecordingsPathSetting(updates.recordingsPath.trim());
            if (!check.ok) return res.status(400).json({ error: check.reason });
        }
        const updatedSettings = await settings.update(updates);

        // If sync interval changed, restart the server-side sync timer
        if (updates.epgRefreshInterval !== undefined) {
            syncService.restartSyncTimer().catch(console.error);
        }

        res.json(updatedSettings);
    } catch (err) {
        console.error('Error updating settings:', err);
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * Get sync status (last sync time)
 * GET /api/settings/sync-status
 */
router.get('/sync-status', async (req, res) => {
    const lastSyncTime = syncService.getLastSyncTime();
    const body: { lastSyncTime: string | null; sources?: unknown } = { lastSyncTime: lastSyncTime ? lastSyncTime.toISOString() : null };
    // #61 (0368): each enabled source's feeds as sync_status keeps them (it survives a restart), for an admin.
    if (req.user?.role === 'admin') {
        try { body.sources = await syncService.lastSyncs(); } catch (e) { body.sources = null; }
    }
    res.json(body);
});

/**
 * Get hardware capabilities (GPU acceleration support)
 * GET /api/settings/hw-info
 */
router.get('/hw-info', requireAdmin, async (req, res) => {
    try {
        const hwDetect = lazyRequire('../services/hwDetect.mts');
        let capabilities = hwDetect.getCapabilities();

        // If not yet detected, run detection now
        if (!capabilities) {
            capabilities = await hwDetect.detect();
        }

        res.json(capabilities);
    } catch (err) {
        console.error('Error getting hardware info:', err);
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * Refresh hardware detection (re-probe GPUs)
 * POST /api/settings/hw-info/refresh
 */
/**
 * R11: send a test notification to the saved webhook.
 * POST /api/settings/notify-test -> { sent, status?, error?, skipped? }
 */
router.post('/notify-test', requireAdmin, async (req, res) => {
    const result = await lazyRequire('../services/notify.mts').send('test', {
        title: 'PigTV test notification', message: 'Notifications from PigTV reach this address.', force: true
    });
    res.json(result);
});

router.post('/hw-info/refresh', requireAdmin, async (req, res) => {
    try {
        const hwDetect = lazyRequire('../services/hwDetect.mts');
        const capabilities = await hwDetect.refresh();
        res.json(capabilities);
    } catch (err) {
        console.error('Error refreshing hardware info:', err);
        res.status(500).json({ error: (err as Error).message });
    }
});

export default router;

