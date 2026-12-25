/**
 * Devices API
 *
 * Pairing is deliberately split: the two endpoints a device calls before it
 * has a token are unauthenticated, and everything else requires a signed-in
 * user. A code on its own grants nothing — it only becomes a token once a
 * user who is already authenticated approves it.
 */

import express from 'express';
import { requireAuth } from '../auth.mts';
import * as alerts from '../services/alerts.mts';
import * as deviceAuth from '../services/deviceAuth.mts';
import { createLimiter, limitRequests } from '../services/rateLimit.mts';

const router = express.Router();

// The two endpoints a device calls before it has a token. Each pairing code is
// one of 29^6 and lives ten minutes, so guessing is hopeless, but every call is
// a database query (start also writes a row), and nothing stopped an anonymous
// client hammering them. The ceilings are far above what a real device does -
// one start, then a poll every couple of seconds for ten minutes.
const pairingLimiter = createLimiter({ windowMs: 10 * 60 * 1000, max: 1500 });
const pairStartLimiter = createLimiter({ windowMs: 10 * 60 * 1000, max: 60 });

/**
 * POST /api/devices/pair/start
 * Called by a device that has no token yet. Unauthenticated by necessity.
 */
router.post('/pair/start', limitRequests(pairStartLimiter, 'Too many pairing requests'), (req, res) => {
    try {
        const { name, platform } = req.body || {};
        res.json(deviceAuth.startPairing({ name, platform, client: deviceAuth.clientHeader(req) }));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * GET /api/devices/pair/poll?code=ABC123
 * Polled by the device until a user approves. Returns the token exactly once.
 */
router.get('/pair/poll', limitRequests(pairingLimiter, 'Too many pairing requests'), (req, res) => {
    try {
        const { code } = req.query;
        if (!code) return res.status(400).json({ error: 'code is required' });
        const client = deviceAuth.clientHeader(req);
        res.json(deviceAuth.pollPairing(code, client && `${req.socket.remoteAddress} ${req.get('x-forwarded-for') ?? ''} ${client}`));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Everything below requires a signed-in user.
router.use(requireAuth);

/**
 * GET /api/devices/pair/pending?code=ABC123 (#19, 0365)
 * Who is asking: { name, platform, app, askedAt } for a code still waiting, else 404.
 */
router.get('/pair/pending', (req, res) => {
    const { code } = req.query;
    if (!code || typeof code !== 'string') return res.status(400).json({ error: 'code is required' });
    const pending = deviceAuth.pendingPairing(code);
    if (!pending) return res.status(404).json({ error: 'That code has expired or was never issued' });
    res.json(pending);
});

/**
 * POST /api/devices/pair/approve  { code, name?, platform? }
 */
router.post('/pair/approve', async (req, res) => {
    try {
        const { code, name, platform } = req.body || {};
        if (!code) return res.status(400).json({ error: 'code is required' });
        const device = deviceAuth.approvePairing(code, req.user!, { name, platform });
        await alerts.paired();
        console.log(`[Devices] Paired a device (${device.platform}) for account #${req.user!.id}`);
        res.json({ success: true, device });
    } catch (err) {
        res.status((err as { status?: number }).status || 500).json({ error: (err as Error).message });
    }
});

/**
 * GET /api/devices
 */
router.get('/', (req, res) => {
    try {
        res.json(deviceAuth.listDevices(req.user!.id));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

/**
 * DELETE /api/devices/:id
 * Takes effect immediately: the token stays cryptographically valid but the
 * strategy rejects it on the next request.
 */
router.delete('/:id', (req, res) => {
    try {
        const ok = deviceAuth.revokeDevice(req.user!.id, req.params.id);
        if (!ok) return res.status(404).json({ error: 'Device not found' });
        console.log(`[Devices] Revoked ${req.params.id}`);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Exposed so tests can lower the ceilings.
export default Object.assign(router, { limiters: { pairStart: pairStartLimiter, pairPoll: pairingLimiter } });
