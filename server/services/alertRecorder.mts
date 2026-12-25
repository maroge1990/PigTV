/**
 * The alert that the recorder is not running (C-AD, `recorderOff`; Mark, 25 Dec 2026): to admins, once it has been off for
 * ten minutes, whether or not a recording is booked, and once more when it runs again.
 *
 * What keeps the recorder from starting is a database that cannot be written to (recorderStart.mts, #653), and an ordinary
 * alert is written down there before it is sent. So this one is sent straight away and remembered here only: a server
 * restarted with the fault still there says it again ten minutes later.
 */
import * as db from '../db.mts';
import * as alertDevices from './alertDevices.mts';
import type { PushDevice } from './alertDevices.mts';
import type { Kind } from './alerts.mts';
import * as deviceAuth from './deviceAuth.mts';
import * as pushKey from './pushKey.mts';
import * as pushSend from './pushSend.mts';
import type { Connection } from './pushSend.mts';
import * as recorderStart from './recorderStart.mts';

const MIN = 60e3, OFF_MS = 10 * MIN, KEEP_MS = 2 * 24 * 60 * MIN;
const TITLE = 'Recorder';

/** For its switch in the app; nothing of it is ever written down, so there is never one to send later. */
const kind: Kind = { id: 'recorderOff', group: 'system', adminOnly: true, mergeMs: 1, category: 'SERVER', still: () => false, words: () => null };
const kinds = [kind];

/** The devices that have been dealt with, for the time off now, each at its address. `heard`: the alert reached it, so its end does too. */
const told = new Map<string, { heard: boolean; token: string }>();
const isDone = (d: PushDevice): boolean => { const t = told.get(d.install_id); return Boolean(t && (t.heard || t.token === d.token)); };
const idOf = (d: PushDevice): string => `${d.install_id} ${d.token}`;
/** Not before then: '' for all (Apple could not be reached, or refuses the key), else one device. */
const waits = new Map<string, number>();

/** Admins' devices that want this alert, and may have it at this hour. */
async function wanted(now: number): Promise<PushDevice[]> {
    const out: PushDevice[] = [];
    for (const [userId, devices] of alertDevices.listening()) {
        const user = await db.users.getById(userId), prefs = alertDevices.prefs(userId);
        if (user?.role !== 'admin' || prefs.off.includes(kind.id) || alertDevices.afterQuiet(prefs.quietHours, now) > now) continue;
        out.push(...devices.filter(d => d.epoch === (user.sessionEpoch || 0) && deviceAuth.isDeviceValid(d.device_id)));
    }
    return out;
}

/** Send `body` to each; `done` for one that needs no other try. */
async function send(devices: PushDevice[], body: string, clock: () => number, done: (d: PushDevice, heard: boolean) => void): Promise<void> {
    const { key } = pushKey.read();
    if (!key || !devices.length) return;
    const line: Connection = pushSend.connect(key);
    try {
        for (const d of devices) {
            const now = clock();
            if ((waits.get(idOf(d)) ?? 0) > now) continue;
            const outcome = await line.send({ deviceToken: d.token, collapseId: kind.id, expiresAt: now + KEEP_MS, payload: {
                aps: { alert: { title: TITLE, body }, sound: 'default', 'thread-id': kind.group, category: kind.category, 'interruption-level': 'active' },
                pigtv: { kind: kind.id, to: d.install_id } } }, now);
            if (outcome.result !== 'later') { done(d, outcome.result === 'sent'); continue; }
            console.warn(`[Alerts] The alert about the recorder waits: Apple's push service said ${outcome.reason}`);
            waits.set(outcome.stop ? '' : idOf(d), now + outcome.waitMs);
            if (outcome.stop) return;
        }
    } finally { line.close(); }
}

/** One look, each minute (alerts.mts). */
async function look(clock: () => number): Promise<void> {
    const { running, since, reason } = recorderStart.state(), now = clock();
    if ((waits.get('') ?? 0) > now) return;
    if (running === false && since !== null && now - since >= OFF_MS) {
        const devices = (await wanted(now)).filter(d => !isDone(d));
        await send(devices, `PigTV’s recorder could not start, so nothing is being recorded. ${reason ?? ''}`.trim(), clock, (d, heard) => { told.set(d.install_id, { heard, token: d.token }); });
    } else if (running && told.size) {
        for (const [id, { heard }] of told) if (!heard) told.delete(id);
        await send((await wanted(now)).filter(d => told.has(d.install_id)), 'PigTV’s recorder is running again.', clock, d => { told.delete(d.install_id); });
    }
}

function _reset(): void { told.clear(); waits.clear(); }
export { kinds, look, _reset };
