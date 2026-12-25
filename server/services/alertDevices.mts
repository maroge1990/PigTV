/**
 * The iPhones and iPads that asked for PigTV's own alerts (C-AD), and each account's switches and quiet hours.
 *
 * An app registers with an id it makes for itself (`installId`) and the address Apple gave it (`token`), again whenever
 * that address changes and at each launch. One address has one row, and one app has one account: whoever signed in on it
 * last. A new password, a revoked device and a deleted account remove their rows in the same write (deviceAuth.mts);
 * the sender checks the account once more before each alert. An address is never logged or sent to a client.
 *
 * Each write carries the app's `seq`, higher than its last: one that arrives late (a registration overtaken by a
 * sign-out, or by the next account on the phone) is refused, so it cannot take the address back.
 */
import { createHash } from 'node:crypto';
import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';

export interface PushDevice {
    install_id: string; user_id: string; epoch: number; device_id: string | null; token: string;
    name: string | null; platform: string; enabled: number; created_at: number; updated_at: number; seq: number;
}
export interface Registration { installId: string; userId: number | string; epoch: number; deviceId: string | null; token: string; name: string | null; platform: string; on: boolean; seq?: number | undefined }
export interface QuietHours { on: boolean; from: string; to: string }
export interface Prefs { /** the kinds switched off: a kind added later starts on */ off: string[]; quietHours: QuietHours }

/** An account's oldest registrations go past this many: an app deleted and installed again leaves one behind until Apple says so. */
const MAX_DEVICES = 20;
/** How long a removed `installId` is remembered, to refuse a registration of it still on its way. */
const RETIRED_MS = 30 * 24 * 60 * 60 * 1000;
const QUIET: QuietHours = { on: false, from: '22:00', to: '07:00' };

/** Further ahead of this server's clock than any app's clock would put its count: such a number would hold the phone for good. */
const FAR_AHEAD_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const getDb = (): Db => sqlite.getDb();
const tooFarAhead = (seq: number, now = Date.now()): boolean => seq > now + FAR_AHEAD_MS;
/** What is kept of an address once its row has gone: enough to know it again, not to send to it. */
const digest = (token: string): string => createHash('sha256').update(token).digest('hex');

/** A write that is behind, and the highest number seen: an app whose own count has fallen behind goes on from there. */
export interface Behind { after: number }

/**
 * `newId`: another account's app has this `installId`, at another address (only the same phone, which sends both,
 * changes hands). `Behind`: a later write has been here, or the id was removed after this one was made.
 */
function register(r: Registration, now = Date.now()): 'ok' | 'newId' | Behind {
    const db = getDb(), user = String(r.userId);
    return db.transaction(() => {
        const held = db.prepare<[string], PushDevice>('SELECT * FROM push_devices WHERE install_id = ?').get(r.installId);
        if (held && held.user_id !== user && held.token !== r.token) return 'newId';
        if (r.seq !== undefined) {
            // one stored before such numbers were refused counts for nothing
            const kept = (seq = 0): number => (tooFarAhead(seq, now) ? 0 : seq);
            const gone = db.prepare<[string, string], { seq: number }>('SELECT seq FROM push_retired WHERE install_id = ? AND user_id = ?').get(r.installId, user);
            const row = db.prepare<[string, string], { seq: number }>('SELECT COALESCE(MAX(seq), 0) AS seq FROM push_devices WHERE install_id = ? OR token = ?').get(r.installId, r.token)!.seq;
            // the address's highest number outlives its rows: the next account may have come and gone
            const seen = db.prepare<[string], { seq: number }>('SELECT seq FROM push_seen WHERE digest = ?').get(digest(r.token));
            const goneAt = gone && !tooFarAhead(gone.seq, now) ? gone.seq : undefined;
            if ((goneAt !== undefined && goneAt >= r.seq) || kept(row) > r.seq || kept(seen?.seq) > r.seq) return { after: Math.max(kept(goneAt), kept(row), kept(seen?.seq)) };
            db.prepare(`INSERT INTO push_seen (digest, user_id, seq, at) VALUES (?, ?, ?, ?)
                ON CONFLICT (digest) DO UPDATE SET user_id = excluded.user_id, seq = excluded.seq, at = excluded.at`).run(digest(r.token), user, r.seq, now);
        }
        db.prepare('DELETE FROM push_devices WHERE install_id = ? OR token = ?').run(r.installId, r.token);
        // another account's: what was waiting for the last one is not for whoever holds the phone now
        if (held && held.user_id !== user) db.prepare('DELETE FROM alert_sends WHERE install_id = ?').run(r.installId);
        db.prepare(`INSERT INTO push_devices (install_id, user_id, epoch, device_id, token, name, platform, enabled, created_at, updated_at, seq)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(r.installId, user, r.epoch, r.deviceId, r.token, r.name, r.platform, r.on ? 1 : 0, held?.user_id === user ? held.created_at : now, now, r.seq ?? 0);
        db.prepare(`DELETE FROM push_devices WHERE user_id = ? AND install_id NOT IN
            (SELECT install_id FROM push_devices WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT ${MAX_DEVICES})`).run(user, user);
        return 'ok';
    })();
}

/** Signing out: the account's own registration only. With `seq`, an earlier registration of it that arrives later is refused. */
function remove(installId: string, userId: number | string, seq?: number, now = Date.now()): boolean {
    const db = getDb(), user = String(userId);
    return db.transaction(() => {
        if (seq !== undefined) {
            db.prepare('DELETE FROM push_retired WHERE at < ?').run(now - RETIRED_MS);
            db.prepare(`INSERT INTO push_retired (install_id, user_id, seq, at) VALUES (?, ?, ?, ?)
                ON CONFLICT (install_id, user_id) DO UPDATE SET seq = MAX(seq, excluded.seq), at = excluded.at`).run(installId, user, seq, now);
            const held = db.prepare<[string, string], { token: string }>('SELECT token FROM push_devices WHERE install_id = ? AND user_id = ?').get(installId, user);
            if (held) db.prepare('UPDATE push_seen SET seq = MAX(seq, ?), at = ? WHERE digest = ?').run(seq, now, digest(held.token));
        }
        return db.prepare('DELETE FROM push_devices WHERE install_id = ? AND user_id = ?').run(installId, user).changes > 0;
    })();
}
/** What is remembered of ids and addresses with no registration goes after `RETIRED_MS`, whether or not a phone registers again. */
function prune(now = Date.now()): void {
    const db = getDb(), old = now - RETIRED_MS;
    const kept = db.prepare<[], { token: string }>('SELECT token FROM push_devices').all().map(r => digest(r.token));
    db.prepare('DELETE FROM push_seen WHERE at < ? AND digest NOT IN (SELECT value FROM json_each(?))').run(old, JSON.stringify(kept));
    db.prepare('DELETE FROM push_retired WHERE at < ?').run(old);
}
/** Apple says this address is dead: gone, unless the app has registered another since. */
function removeToken(installId: string, token: string): void {
    getDb().prepare('DELETE FROM push_devices WHERE install_id = ? AND token = ?').run(installId, token);
}
const list = (userId: number | string): PushDevice[] =>
    getDb().prepare<[string], PushDevice>('SELECT * FROM push_devices WHERE user_id = ? ORDER BY created_at, install_id').all(String(userId));
const get = (installId: string): PushDevice | undefined =>
    getDb().prepare<[string], PushDevice>('SELECT * FROM push_devices WHERE install_id = ?').get(installId);
/** Every device with alerts on, by account. */
function listening(): Map<string, PushDevice[]> {
    const by = new Map<string, PushDevice[]>();
    for (const d of getDb().prepare<[], PushDevice>('SELECT * FROM push_devices WHERE enabled = 1').all()) by.set(d.user_id, [...(by.get(d.user_id) ?? []), d]);
    return by;
}

/** Every account with a registration, on or off. */
const owners = (): string[] => getDb().prepare<[], { user_id: string }>('SELECT DISTINCT user_id FROM push_devices').all().map(r => r.user_id);

function forgetPaired(deviceId: string): void { getDb().prepare('DELETE FROM push_devices WHERE device_id = ?').run(deviceId); }
/** `account`: it is deleted, so its switches and what it was told go too. */
function forgetUser(userId: number | string, { account = false }: { account?: boolean } = {}): void {
    const db = getDb(), user = String(userId);
    db.prepare('DELETE FROM push_devices WHERE user_id = ?').run(user);
    db.prepare('DELETE FROM alert_sends WHERE alert_id IN (SELECT id FROM alerts WHERE user_id = ?)').run(user);
    if (!account) return;
    // the address's number stays its 30 days, with no account: a late write from before it must still be refused
    db.prepare("UPDATE push_seen SET user_id = '', at = ? WHERE user_id = ?").run(Date.now(), user);
    db.prepare('DELETE FROM push_retired WHERE user_id = ?').run(user);
    db.prepare('DELETE FROM alert_prefs WHERE user_id = ?').run(user);
    db.prepare('DELETE FROM alerts WHERE user_id = ?').run(user);
    db.prepare('DELETE FROM game_reminders WHERE user_id = ?').run(user);
}

/** As kept: `by`, the paired device that switched a kind off, or last changed the quiet hours and what they were before it did. */
interface Held { off: string[]; quietHours: QuietHours; /** the account set the quiet hours: only a choice is kept */ chosen: boolean; by: { kinds: Record<string, string>; quiet?: { device: string; before: QuietHours } } }

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const isTime = (v: unknown): v is string => typeof v === 'string' && TIME.test(v);

const isQuiet = (q: Partial<QuietHours> | undefined): q is QuietHours => Boolean(q && typeof q.on === 'boolean' && isTime(q.from) && isTime(q.to));
function heldPrefs(userId: number | string): Held {
    const row = getDb().prepare<[string], { data: string }>('SELECT data FROM alert_prefs WHERE user_id = ?').get(String(userId));
    let held: Partial<Held> = {};
    try { held = row ? JSON.parse(row.data) as Partial<Held> : {}; } catch { /* unreadable: as never set */ }
    const quiet = held.quietHours;
    return {
        off: Array.isArray(held.off) ? held.off.filter(k => typeof k === 'string') : [],
        quietHours: isQuiet(quiet) ? { on: quiet.on, from: quiet.from, to: quiet.to } : { ...QUIET },
        chosen: isQuiet(quiet),
        by: { kinds: { ...held.by?.kinds }, ...(held.by?.quiet && isQuiet(held.by.quiet.before) ? { quiet: held.by.quiet } : {}) }
    };
}
/** `without`: as they are but for what these paired devices changed. */
function prefs(userId: number | string, without: string[] = []): Prefs {
    const { off, quietHours, by } = heldPrefs(userId);
    return { off: off.filter(k => !without.includes(by.kinds[k] ?? '')), quietHours: by.quiet && without.includes(by.quiet.device) ? { ...by.quiet.before } : quietHours };
}
/** `device`: the paired device that asks for it; null after a password sign-in. */
function setPrefs(userId: number | string, change: { kinds?: Record<string, boolean>; quietHours?: Partial<QuietHours> }, device: string | null = null): void {
    const db = getDb();
    db.transaction(() => {
        const now = heldPrefs(userId), off = new Set(now.off), { by } = now;
        for (const [kind, on] of Object.entries(change.kinds ?? {})) {
            if (on) { off.delete(kind); delete by.kinds[kind]; } else if (!off.has(kind)) { off.add(kind); if (device) by.kinds[kind] = device; }
        }
        const quietHours = { ...now.quietHours, ...change.quietHours };
        if (JSON.stringify(quietHours) !== JSON.stringify(now.quietHours) && by.quiet?.device !== device) {
            if (device) by.quiet = { device, before: now.quietHours }; else delete by.quiet;
        }
        db.prepare('INSERT OR REPLACE INTO alert_prefs (user_id, data) VALUES (?, ?)')
            .run(String(userId), JSON.stringify({ off: [...off].sort(), ...(now.chosen || change.quietHours ? { quietHours } : {}), by }));
    })();
}

/**
 * When an alert made now may go out: now, or the end of the quiet hours it falls in, by the server's clock (TZ). Hours
 * that start and end at the same time are none.
 */
function afterQuiet(quiet: QuietHours, now: number): number {
    if (!quiet.on || quiet.from === quiet.to) return now;
    const at = (time: string, day: number): number => {
        const d = new Date(now), [h, m] = time.split(':').map(Number);
        d.setDate(d.getDate() + day);
        d.setHours(h!, m!, 0, 0);
        return d.getTime();
    };
    // #561: in the hour the clock shows twice, the end is the second time it shows it
    const last = (t: number): number => {
        const again = t + (new Date(t + 2 * 3600e3).getTimezoneOffset() - new Date(t).getTimezoneOffset()) * 60e3;
        return again > t && new Date(again).getHours() === new Date(t).getHours() && new Date(again).getMinutes() === new Date(t).getMinutes() ? again : t;
    };
    for (const day of [-1, 0]) {
        const from = at(quiet.from, day), end = at(quiet.to, quiet.to > quiet.from ? day : day + 1), to = last(end);
        // both in that hour: they come round twice, and the time between is not quiet
        const spans: [number, number][] = quiet.to > quiet.from && last(from) !== from && to !== end ? [[from, end], [last(from), to]] : [[from, to]];
        for (const [a, b] of spans) if (now >= a && now < b) return b;
    }
    return now;
}

export { register, remove, removeToken, list, get, listening, owners, forgetPaired, forgetUser, prefs, setPrefs, isTime, afterQuiet, prune, tooFarAhead, MAX_DEVICES };
