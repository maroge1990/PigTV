import express from 'express';
import type { Request } from 'express';
import auth from '../auth.js';
import sqlite from '../db/sqlite.js';
import type { Account } from './types.mts';

const router = express.Router();
const { favorites } = sqlite;
const { requireAuth } = auth;

/** The signed-in account: requireAuth has set it before any route here runs. */
const userId = (req: Request): number => (req.user as Account).id;

// All favorites routes require authentication
router.use(requireAuth);

// Codex r7/r8 (#377): a bare M3U position id is recycled when the playlist is reordered. A client that knows the
// channel's identity sends it as `stableId` (optional, additive): the write goes to the channel that has that identity
// NOW, whatever bare id came with it (favorites.addIdentified / removeIdentified, over the existing columns). An
// identity no longer in the lineup is refused (409). Without `stableId` (the Apple apps, older web builds) the bare id is
// used, unchanged.
const GONE = 'That channel is no longer in your channel list. Refresh the list and try again.';

// Add favorite for current user
router.post('/', async (req, res) => {
    try {
        const { sourceId, itemId, itemType = 'channel', stableId } = req.body;
        if (!sourceId || !itemId) {
            return res.status(400).json({ error: 'Source ID and Item ID are required' });
        }
        if (stableId && itemType === 'channel') {
            const current = favorites.currentItemId(sourceId, stableId);
            if (!current) return res.status(409).json({ error: GONE, code: 'channel-identity-gone' });
            // Codex r8: 200 only when the favourite now exists; a rearrangement that cannot be made is rolled back (409)
            const saved = favorites.addIdentified(userId(req), sourceId, stableId, current, itemType);
            if (!saved.ok) {
                return res.status(409).json({ error: saved.error || 'The favourite could not be saved. Try again.', code: 'favourite-not-saved' });
            }
            return res.json({ success: true });
        }

        favorites.add(userId(req), sourceId, itemId, itemType);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Remove favorite for current user
router.delete('/', async (req, res) => {
    try {
        const { sourceId, itemId, itemType = 'channel', stableId } = req.body;
        // A favourite whose channel has vanished has no current id (the library lists it with
        // no current id): it is removed by the identity it was starred with.
        if (sourceId && !itemId && stableId) {
            favorites.removeByIdentity(userId(req), sourceId, String(stableId), itemType);
            return res.json({ success: true });
        }
        if (!sourceId || !itemId) {
            return res.status(400).json({ error: 'Source ID and Item ID are required' });
        }
        // Codex r7/r8: with the identity, the favourite of THAT channel is removed (never the one now at its old
        // position), a legacy row with no identity included at the position the server resolves for it
        if (stableId && itemType === 'channel') {
            favorites.removeIdentified(userId(req), sourceId, stableId, itemType);
            return res.json({ success: true });
        }

        favorites.remove(userId(req), sourceId, itemId, itemType);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

export default router;

