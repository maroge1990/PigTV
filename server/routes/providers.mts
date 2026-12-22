/**
 * Providers (0168, contract C-K).
 *
 * GET /api/providers/reminders - any signed-in user or paired device. Nothing but
 * what a reminder needs: id, name, when it ends, days left. No role, login or URL.
 */

import express from 'express';
import { sources } from '../db.mts';
import { requireAuth } from '../auth.mts';
import * as providerAccounts from '../services/providerAccounts.mts';

const router = express.Router();

router.use(requireAuth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/reminders', async (req, res) => {
    try {
        res.json(providerAccounts.reminders(await sources.getAll()));
    } catch (err) {
        console.error('Error getting provider reminders:', err);
        res.status(500).json({ error: 'Failed to get provider reminders' });
    }
});

export default router;
