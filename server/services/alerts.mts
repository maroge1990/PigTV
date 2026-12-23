/**
 * PigTV's own alerts on the iPhone and iPad (C-AD): what is told, to whom, once.
 *
 * Once a minute (pass): with no push key, or no device that wants alerts, nothing at all. Else each source (today
 * alertRecordings.mts) says what there is to tell. What was not there before is written down for each account it is for, in
 * one transaction with the note that it has been seen, and only then sent (drain). So a restart loses nothing and tells
 * nothing twice; one that falls between Apple's answer and the note of it sends the same alert again under the same id,
 * which Apple puts in the first one's place.
 *
 * What was already there when the first device registered is never told. An alert's words are made as it is sent, so one
 * held through quiet hours is about what is still true. Nothing here is awaited by what it reports on.
 */
import crypto from 'node:crypto';
import * as db from '../db.mts';
import * as sqlite from '../db/sqlite.mts';
import type { User } from '../db.mts';
import * as alertDevices from './alertDevices.mts';
import type { PushDevice } from './alertDevices.mts';
import * as alertRecordings from './alertRecordings.mts';
import * as deviceAuth from './deviceAuth.mts';
import * as pushKey from './pushKey.mts';
import * as pushSend from './pushSend.mts';
import type { Outcome, Connection } from './pushSend.mts';

/** `about`: what a tap opens; ids and a count only. */
export interface Words { title: string; body: string; about: Record<string, string | number> }
export interface Kind<I = any> {
    id: string; group: 'recordings'; adminOnly: boolean;
    /** a second one within this joins the first, which is then replaced on the device */
    mergeMs: number;
    /** the app's name for the buttons it shows */
    category: string;
    /** is it still true, and still news for this account? Asked as it is sent. */
    still(item: I, userId: string, now: number, admin: boolean): boolean;
    words(items: I[], userId: string, now: number): Words;
}
/** One thing to tell. `users` empty: seen, and nobody is told. `expiresAt`: of no use after. */
export interface Fact<I = any> { key: string; kind: string; item: I; users: string[]; expiresAt: number; urgent?: boolean }
interface AlertRow { id: number; uuid: string; user_id: string; kind: string; items: string; rev: number; urgent: number; created_at: number; not_before: number; expires_at: number }
interface SendRow { alert_id: number; install_id: string; attempts: number }

const MIN = 60e3, DAY = 24 * 60 * MIN;
const EVERY_MS = MIN, FIRST_MS = 45e3; // the first after the recorder has settled what the restart interrupted
const KEEP_MS = 30 * DAY, FACT_KEEP_MS = 60 * DAY;
const MAX_ATTEMPTS = 60;
const BASELINE = 'baseline'; // in alert_facts: what was there before anyone listened has been noted

const sources = [alertRecordings];
const KINDS: Kind[] = sources.flatMap(s => s.kinds);
const kindOf = new Map(KINDS.map(k => [k.id, k]));

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;
let paused: { mark: string; until: number } | null = null; // Apple refuses the key, or cannot be reached
let said = ''; // the last fault logged
let prunedAt = 0;

const available = (): boolean => pushKey.read().state === 'ready';
const isAdmin = (u: Pick<User, 'role'>): boolean => u.role === 'admin';
/** The kinds an account can switch. */
const kindsFor = (user: Pick<User, 'role'>): Kind[] => KINDS.filter(k => !k.adminOnly || isAdmin(user));

/** Write a new fact down for everyone it is for. */
function tell(fact: Fact, listening: Map<string, PushDevice[]>, users: Map<string, User>, now: number): void {
    const store = sqlite.getDb(), kind = kindOf.get(fact.kind)!;
    store.transaction(() => {
        if (!store.prepare('INSERT OR IGNORE INTO alert_facts (key, at) VALUES (?, ?)').run(fact.key, now).changes) return;
        for (const id of fact.users) {
            const user = users.get(id), devices = listening.get(id);
            if (!user || !devices || (kind.adminOnly && !isAdmin(user))) continue;
            const prefs = alertDevices.prefs(id), notBefore = alertDevices.afterQuiet(prefs.quietHours, now);
            if (prefs.off.includes(kind.id) || notBefore >= fact.expiresAt) continue;
            // the latest of its kind, while it is fresh or still held back: this joins it
            const last = store.prepare<[string, string, number, number], AlertRow>(`SELECT * FROM alerts WHERE user_id = ? AND kind = ? AND (created_at > ? OR not_before > ?)
                ORDER BY id DESC LIMIT 1`).get(id, kind.id, now - kind.mergeMs, now);
            let alertId: number | bigint;
            if (last) {
                alertId = last.id;
                store.prepare('UPDATE alerts SET items = ?, rev = rev + 1, urgent = MAX(urgent, ?), not_before = ?, expires_at = MAX(expires_at, ?) WHERE id = ?')
                    .run(JSON.stringify([...JSON.parse(last.items) as unknown[], fact.item]), fact.urgent ? 1 : 0, notBefore, fact.expiresAt, last.id);
            } else {
                alertId = store.prepare('INSERT INTO alerts (uuid, user_id, kind, items, urgent, created_at, not_before, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                    .run(crypto.randomUUID(), id, kind.id, JSON.stringify([fact.item]), fact.urgent ? 1 : 0, now, notBefore, fact.expiresAt).lastInsertRowid;
            }
            for (const d of devices) store.prepare("INSERT OR REPLACE INTO alert_sends (alert_id, install_id, state, next_at) VALUES (?, ?, 'pending', ?)").run(alertId, d.install_id, notBefore);
        }
    })();
}

function payloadOf(kind: Kind, words: Words, urgent: boolean): object {
    return {
        aps: { alert: { title: words.title, body: words.body }, sound: 'default', 'thread-id': kind.group, category: kind.category, 'interruption-level': urgent ? 'time-sensitive' : 'active' },
        pigtv: words.about
    };
}

/** What to send for this row now, or null: it is out of date, or no longer for this device. */
async function pushFor(alert: AlertRow, device: PushDevice | undefined, now: number): Promise<pushSend.Push | null> {
    const kind = kindOf.get(alert.kind);
    if (!kind || !device || !device.enabled || device.user_id !== alert.user_id || alert.expires_at <= now) return null;
    const user = await db.users.getById(alert.user_id);
    if (!user || (user.sessionEpoch || 0) !== device.epoch || !deviceAuth.isDeviceValid(device.device_id) || (kind.adminOnly && !isAdmin(user))) return null;
    if (alertDevices.prefs(alert.user_id).off.includes(kind.id)) return null;
    const items = (JSON.parse(alert.items) as unknown[]).filter(i => kind.still(i, alert.user_id, now, isAdmin(user)));
    if (!items.length) return null;
    return { deviceToken: device.token, collapseId: alert.uuid, expiresAt: alert.expires_at, payload: payloadOf(kind, kind.words(items, alert.user_id, now), alert.urgent === 1) };
}

function fault(outcome: Outcome): void {
    const text = outcome.result === 'sent' ? '' : outcome.result === 'later' ? `App alerts are waiting: Apple's push service said ${outcome.reason}` : `An app alert was not sent: ${outcome.reason}`;
    if (text && text !== said) console.warn(`[Alerts] ${text}`);
    said = text;
}

/** Send what is due, one at a time. */
async function drain(clock: () => number): Promise<void> {
    const { key } = pushKey.read(), store = sqlite.getDb();
    if (!key || (paused && paused.mark === key.mark && clock() < paused.until)) return;
    paused = null;
    const due = store.prepare<[number], SendRow>("SELECT alert_id, install_id, attempts FROM alert_sends WHERE state = 'pending' AND next_at <= ? ORDER BY next_at, alert_id").all(clock());
    if (!due.length) return;
    const line: Connection = pushSend.connect(key);
    try {
        for (const row of due) {
            const now = clock(), alert = store.prepare<[number], AlertRow>('SELECT * FROM alerts WHERE id = ?').get(row.alert_id), device = alertDevices.get(row.install_id);
            // only while it is the alert that was read: one that something joined meanwhile is still to be sent
            const settle = (state: string, nextAt = now): void => {
                store.prepare('UPDATE alert_sends SET state = ?, attempts = attempts + 1, next_at = ? WHERE alert_id = ? AND install_id = ? AND ? IS (SELECT rev FROM alerts WHERE id = alert_id)')
                    .run(state, nextAt, row.alert_id, row.install_id, alert?.rev ?? null);
            };
            // each time, not only the first: quiet hours may have begun, or been changed, since it was written down
            const hold = alert ? alertDevices.afterQuiet(alertDevices.prefs(alert.user_id).quietHours, now) : now;
            if (alert && hold > now && hold < alert.expires_at) {
                store.prepare("UPDATE alert_sends SET next_at = ? WHERE alert_id = ? AND install_id = ?").run(hold, row.alert_id, row.install_id);
                store.prepare('UPDATE alerts SET not_before = ? WHERE id = ?').run(hold, alert.id);
                continue;
            }
            if (hold > now) { settle('dropped'); continue; }
            let push: pushSend.Push | null = null;
            try { push = alert ? await pushFor(alert, device, now) : null; } catch (err) { console.warn('[Alerts] An alert could not be made:', (err as Error).message); }
            if (!push) { settle('dropped'); continue; }
            const outcome = await line.send(push, now);
            fault(outcome);
            if (outcome.result === 'gone') alertDevices.removeToken(device!.install_id, device!.token);
            if (outcome.result !== 'later') { settle(outcome.result === 'sent' ? 'sent' : 'refused'); continue; }
            const wait = Math.min(outcome.waitMs * 2 ** Math.min(row.attempts, 4), Math.max(outcome.waitMs, 15 * MIN));
            settle(row.attempts + 1 >= MAX_ATTEMPTS ? 'dropped' : 'pending', now + wait);
            if (outcome.stop) { paused = { mark: key.mark, until: now + wait }; return; }
        }
    } finally { line.close(); }
}

/** Note what a source has now as told: whoever starts to listen hears only what is new from then. */
function begin(facts: Fact[], now: number): void {
    const store = sqlite.getDb(), put = store.prepare('INSERT OR IGNORE INTO alert_facts (key, at) VALUES (?, ?)');
    store.transaction(() => { for (const key of [BASELINE, ...facts.map(f => f.key)]) put.run(key, now); })();
}
const begun = (): boolean => Boolean(sqlite.getDb().prepare('SELECT 1 FROM alert_facts WHERE key = ?').get(BASELINE));
/** A device has registered: the first one starts the count now, not at the next look, or what ends in between would never be told. */
function joined(now = Date.now()): void {
    if (!available() || begun() || !alertDevices.listening().size) return;
    try { begin(sources.flatMap(s => s.facts(now, [])), now); } catch (err) { console.warn('[Alerts] Not looked at:', (err as Error).message); } // the next look does it
}

async function look(clock: () => number): Promise<void> {
    if (!available()) return;
    const store = sqlite.getDb(), now = clock(), listening = alertDevices.listening();
    if (!listening.size) {
        // nobody listens any more: whoever registers next hears only what is new then
        if (begun()) store.transaction(() => { store.exec('DELETE FROM alert_facts; DELETE FROM alert_sends; DELETE FROM alerts;'); })();
        return;
    }
    const users = new Map((await db.users.getAll()).map(u => [String(u.id), u])), admins = [...users.values()].filter(isAdmin).map(u => String(u.id));
    // an account that is gone (an older server removed it, which knows nothing of these)
    if (users.size) for (const id of alertDevices.owners()) if (!users.has(id)) alertDevices.forgetUser(id, { account: true });
    let facts: Fact[] | null = null;
    for (const s of sources) s.fresh();
    try { facts = sources.flatMap(s => s.facts(now, admins)); } catch (err) { console.warn('[Alerts] Not looked at:', (err as Error).message); }
    // a look that failed has noted nothing: the next one that works is the first
    if (!facts) { /* what was written down before is still sent */ } else if (!begun()) begin(facts, now);
    else for (const f of facts) tell(f, listening, users, now);
    if (now - prunedAt > DAY) {
        prunedAt = now;
        store.prepare('DELETE FROM alert_facts WHERE at < ? AND key <> ?').run(now - FACT_KEEP_MS, BASELINE);
        store.prepare('DELETE FROM alerts WHERE expires_at < ? AND created_at < ?').run(now - KEEP_MS, now - KEEP_MS);
        store.prepare('DELETE FROM alert_sends WHERE alert_id NOT IN (SELECT id FROM alerts)').run();
    }
    await drain(clock);
}

/** One look, and what it found sent. Never two at once, never throws. */
function pass(clock: () => number = Date.now): Promise<void> {
    running ??= look(clock).catch((err: Error) => console.warn('[Alerts] This look failed:', err.message)).finally(() => { running = null; });
    return running;
}

/** The app's "Send a test": at once, whatever the switches and the hour. */
async function sendTest(device: PushDevice): Promise<Outcome | { result: 'unavailable' }> {
    const { key } = pushKey.read();
    if (!key) return { result: 'unavailable' };
    const line = pushSend.connect(key);
    try {
        const outcome = await line.send({ deviceToken: device.token, collapseId: 'test', expiresAt: Date.now() + 10 * MIN, payload: {
            aps: { alert: { title: 'PigTV test alert', body: 'Alerts from your server reach this device.' }, sound: 'default' }, pigtv: { kind: 'test' } } });
        if (outcome.result === 'gone') alertDevices.removeToken(device.install_id, device.token);
        return outcome;
    } finally { line.close(); }
}

function start(): void {
    if (timer) return;
    setTimeout(() => { void pass(); }, FIRST_MS).unref();
    timer = setInterval(() => { void pass(); }, EVERY_MS);
    timer.unref();
}

function _reset(): void { paused = null; said = ''; prunedAt = 0; }

export { start, pass, joined, sendTest, available, kindsFor, _reset };
