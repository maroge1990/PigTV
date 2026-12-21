/**
 * The signed-in account's own settings (C-AB).
 *
 * PUT /api/me/guide-categories { order: [{sourceId, id}], hidden: [{sourceId, id}] }
 *   The account's order of its Guide categories and the ones it hides: the whole list, last write wins
 *   (services/guideCategories.mts). Answers GET /api/library/categories?all=1's list. Moves the account's guide
 *   version (GET /api/library/guide/version), so its other devices reload.
 */
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../auth');
const guideCategories = require('../services/guideCategories.mts');
const sportCategories = require('../services/sportCategories');

router.use(requireAuth);

router.put('/guide-categories', (req, res) => {
    try {
        res.json(guideCategories.save(req.user.id, req.body, { isSport: sportCategories.isSport }));
    } catch (err) {
        if (err.status === 400) return res.status(400).json({ error: err.message });
        console.error('[Me] guide categories failed:', err.message);
        res.status(500).json({ error: 'Could not save your categories' });
    }
});

module.exports = router;
