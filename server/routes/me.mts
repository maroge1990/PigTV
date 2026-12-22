/**
 * The signed-in account's own settings (C-AB).
 *
 * PUT /api/me/guide-categories { order: [{sourceId, id}], hidden: [{sourceId, id}] }
 *   The account's order of its Guide categories and the ones it hides: the whole list, last write wins
 *   (services/guideCategories.mts). Answers GET /api/library/categories?all=1's list. Moves the account's guide
 *   version (GET /api/library/guide/version), so its other devices reload.
 */
import express from 'express';
import { requireAuth } from '../auth.mts';
import * as guideCategories from '../services/guideCategories.mts';
import * as sportCategories from '../services/sportCategories.mts';

const router = express.Router();

router.use(requireAuth);

router.put('/guide-categories', (req, res) => {
    try {
        res.json(guideCategories.save(req.user!.id, req.body, { isSport: sportCategories.isSport }));
    } catch (err) {
        if ((err as { status?: number }).status === 400) return res.status(400).json({ error: (err as Error).message });
        console.error('[Me] guide categories failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not save your categories' });
    }
});

export default router;
