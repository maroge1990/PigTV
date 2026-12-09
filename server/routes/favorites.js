const express = require('express');
const router = express.Router();
const { favorites, getDb } = require('../db/sqlite');
const { requireAuth } = require('../auth');

// All favorites routes require authentication
router.use(requireAuth);

// Codex r7 (#377): a bare M3U position id is recycled when the playlist is reordered. A client that knows the channel's
// identity sends it as `stableId` (optional, additive): the write goes to the channel that has that identity NOW, whatever
// bare id came with it. An identity no longer in the lineup is refused (409). Without `stableId` (the Apple apps, older
// web builds) the bare id is used, unchanged.
const GONE = 'That channel is no longer in your channel list. Refresh the list and try again.';
function currentItemId(sourceId, stableId) {
    const row = getDb().prepare('SELECT item_id FROM playlist_items WHERE source_id = ? AND stable_id = ? LIMIT 1').get(sourceId, String(stableId));
    return row ? row.item_id : null;
}

// Add favorite for current user
router.post('/', async (req, res) => {
    try {
        const { sourceId, itemType = 'channel', stableId } = req.body;
        let { itemId } = req.body;
        if (!sourceId || !itemId) {
            return res.status(400).json({ error: 'Source ID and Item ID are required' });
        }
        if (stableId && itemType === 'channel') {
            const current = currentItemId(sourceId, stableId);
            if (!current) return res.status(409).json({ error: GONE, code: 'channel-identity-gone' });
            itemId = current;
        }

        favorites.add(req.user.id, sourceId, itemId, itemType);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Remove favorite for current user
router.delete('/', async (req, res) => {
    try {
        const { sourceId, itemId, itemType = 'channel', stableId } = req.body;
        // A favourite whose channel has vanished has no current id (the library lists it with
        // no current id): it is removed by the identity it was starred with.
        if (sourceId && !itemId && stableId) {
            favorites.removeByIdentity(req.user.id, sourceId, String(stableId), itemType);
            return res.json({ success: true });
        }
        if (!sourceId || !itemId) {
            return res.status(400).json({ error: 'Source ID and Item ID are required' });
        }
        // Codex r7: with the identity, the favourite of THAT channel is removed (never the one now at its old position)
        if (stableId && itemType === 'channel') {
            favorites.removeByIdentity(req.user.id, sourceId, String(stableId), itemType);
            return res.json({ success: true });
        }

        favorites.remove(req.user.id, sourceId, itemId, itemType);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;

