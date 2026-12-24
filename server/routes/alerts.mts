/**
 * The app's own alerts (C-AD): the account's switches and quiet hours, and the devices that get them.
 *
 * GET    /api/alerts                       { available, kinds, quietHours, devices, reminders }
 * PUT    /api/alerts                       { kinds?: { <id>: bool }, quietHours?: { on?, from?, to? } } -> as GET
 * PUT    /api/alerts/devices/:installId    { token, platform, name?, on? } -> as GET   (409 `unavailable`: no push key; `newId`)
 * DELETE /api/alerts/devices/:installId    signing out -> { success }
 * POST   /api/alerts/devices/:installId/test -> { sent, reason? }
 * PUT    /api/alerts/reminders             { gameId, on }: Remind me -> as GET
 *
 * No answer holds a device's address: an app knows its own, and nobody else needs it.
 */
import express from 'express';
import type { Request, Response } from 'express';
import { requireAuth } from '../auth.mts';
import * as alertDevices from '../services/alertDevices.mts';
import type { PushDevice } from '../services/alertDevices.mts';
import * as alertGames from '../services/alertGames.mts';
import * as alerts from '../services/alerts.mts';
import { cleanLabel, isDeviceValid } from '../services/deviceAuth.mts';
import { createLimiter } from '../services/rateLimit.mts';

const router = express.Router();
router.use(requireAuth);

const INSTALL = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Hex bytes, of a length Apple does not promise. */
const TOKEN = /^(?:[0-9a-f]{2}){16,256}$/i;
const PLATFORMS = ['iPhone', 'iPad'];
const testLimiter = createLimiter({ windowMs: 10 * 60 * 1000, max: 10 });

/** This account's, and still signed in: an older server can revoke a device, or change a password, and leave its row. */
const isLive = (d: PushDevice, req: Request): boolean => d.user_id === String(req.user!.id) && d.epoch === (req.user!.sessionEpoch ?? 0) && isDeviceValid(d.device_id);
const view = (req: Request) => {
    const prefs = alertDevices.prefs(req.user!.id);
    return {
        available: alerts.available(),
        kinds: alerts.kindsFor(req.user!).map(k => ({ id: k.id, group: k.group, on: !prefs.off.includes(k.id) })),
        quietHours: prefs.quietHours,
        devices: alertDevices.list(req.user!.id).filter(d => isLive(d, req)).map(d => ({ installId: d.install_id, name: d.name, platform: d.platform, on: d.enabled === 1 })),
        reminders: alertGames.reminders(req.user!.id)
    };
};
/** A write's number: undefined when none is sent, null when it is not one. */
const seqOf = (v: unknown): number | undefined | null => (v === undefined ? undefined : Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null);
const FAR = 'seq is far ahead of this server’s clock: check the date on this device and on the server';
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const bad = (res: Response, error: string) => res.status(400).json({ error });
/** The id in the address, or null once a 400 has been sent. */
function installOf(req: Request<{ installId: string }>, res: Response): string | null {
    if (INSTALL.test(req.params.installId)) return req.params.installId.toLowerCase();
    bad(res, 'installId must be a UUID');
    return null;
}

router.get('/', (req, res) => { res.json(view(req)); });

router.put('/', (req, res) => {
    const { kinds, quietHours } = (isObject(req.body) ? req.body : {}) as { kinds?: unknown; quietHours?: unknown };
    if (kinds === undefined && quietHours === undefined) return bad(res, 'kinds or quietHours is required');
    const known = new Set(alerts.kindsFor(req.user!).map(k => k.id));
    if (kinds !== undefined && !(isObject(kinds) && Object.entries(kinds).every(([k, on]) => known.has(k) && typeof on === 'boolean'))) return bad(res, 'kinds must give true or false for kinds this account has');
    if (quietHours !== undefined && !(isObject(quietHours) && Object.entries(quietHours).every(([k, v]) => (k === 'on' ? typeof v === 'boolean' : (k === 'from' || k === 'to') && alertDevices.isTime(v))))) {
        return bad(res, 'quietHours takes on (true or false), from and to (HH:MM)');
    }
    alertDevices.setPrefs(req.user!.id, { ...(kinds ? { kinds: kinds as Record<string, boolean> } : {}), ...(quietHours ? { quietHours } : {}) }, req.user!.deviceId ?? null);
    res.json(view(req));
});

router.put('/reminders', (req, res) => {
    const { gameId, on } = (isObject(req.body) ? req.body : {}) as { gameId?: unknown; on?: unknown };
    if (typeof gameId !== 'string' || !gameId || gameId.length > 200 || typeof on !== 'boolean') return bad(res, 'gameId, and on (true or false), are required');
    const done = alertGames.remind(req.user!.id, gameId, on);
    if (done === 'unknown') return res.status(404).json({ error: 'That game is not in the fixtures, or is not still to come' });
    if (done === 'full') return res.status(409).json({ error: 'Too many reminders are set', code: 'full' });
    res.json(view(req));
});

router.put('/devices/:installId', async (req, res) => {
    const installId = installOf(req, res);
    if (!installId) return;
    const { token, platform, name, on = true, seq: given } = (isObject(req.body) ? req.body : {}) as { token?: unknown; platform?: unknown; name?: unknown; on?: unknown; seq?: unknown };
    const seq = seqOf(given);
    if (typeof seq !== 'number') return bad(res, 'seq, a whole number higher than the last one sent, is required');
    if (alertDevices.tooFarAhead(seq)) return bad(res, FAR);
    if (typeof token !== 'string' || !TOKEN.test(token)) return bad(res, 'token must be the address Apple gave the app, in hex');
    if (typeof platform !== 'string' || !PLATFORMS.includes(platform)) return bad(res, 'platform must be iPhone or iPad');
    if (typeof on !== 'boolean') return bad(res, 'on must be true or false');
    if (!alerts.available()) return res.status(409).json({ error: 'This server has no push key, so it cannot send alerts', code: 'unavailable' });
    const { id, sessionEpoch = 0, deviceId = null } = req.user!;
    const registered = alertDevices.register({ installId, userId: id, epoch: sessionEpoch, deviceId, token: token.toLowerCase(), name: cleanLabel(name, 64), platform, on, seq });
    if (registered === 'newId') return res.status(409).json({ error: 'Another app is registered with this installId: make a new one and register again', code: 'newId' });
    if (registered !== 'ok') return res.status(409).json({ error: 'A later change of this registration has already arrived', code: 'stale', seq: registered.after });
    await alerts.joined();
    res.json(view(req));
});

router.delete('/devices/:installId', (req, res) => {
    const installId = installOf(req, res);
    if (!installId) return;
    const seq = seqOf(typeof req.query.seq === 'string' && /^\d{1,16}$/.test(req.query.seq) ? Number(req.query.seq) : req.query.seq);
    if (seq === null) return bad(res, 'seq must be a whole number');
    // already gone is as good. A number too far ahead is not kept, but signing out still stops the alerts.
    alertDevices.remove(installId, req.user!.id, seq !== undefined && alertDevices.tooFarAhead(seq) ? undefined : seq);
    res.json({ success: true });
});

router.post('/devices/:installId/test', async (req, res) => {
    const installId = installOf(req, res);
    if (!installId) return;
    const device = alertDevices.get(installId);
    if (!device || !isLive(device, req)) return res.status(404).json({ error: 'This device is not registered for alerts' });
    const key = String(req.user!.id), { blocked, retryAfterSec } = testLimiter.check(key);
    if (blocked) return res.status(429).set('Retry-After', String(retryAfterSec)).json({ error: 'Too many test alerts. Try again in a few minutes.' });
    testLimiter.record(key);
    const outcome = await alerts.sendTest(device);
    res.json(outcome.result === 'sent' ? { sent: true } : { sent: false, reason: outcome.result === 'later' ? 'notReached' : outcome.result === 'gone' ? 'registerAgain' : outcome.result });
});

export default router;
