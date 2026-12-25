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
import type { Db } from '../db/types.mts';
import * as alertDevices from './alertDevices.mts';
import type { PushDevice } from './alertDevices.mts';
import * as alertGames from './alertGames.mts';
import * as alertNoChannel from './alertNoChannel.mts';
import * as alertRecorder from './alertRecorder.mts';
import * as alertRecordings from './alertRecordings.mts';
import * as alertSystem from './alertSystem.mts';
import * as deviceAuth from './deviceAuth.mts';
import * as pushKey from './pushKey.mts';
import * as pushSend from './pushSend.mts';
import type { Outcome, Connection } from './pushSend.mts';

/** `about`: what a tap opens and the app shows beside the words: ids, a count, badges. `category`: other buttons than the kind's. */
export interface Words { title: string; body: string; about: Record<string, string | number | string[]>; category?: string }
/** Accounts, by id: the admins, and those with a device that wants alerts. */
export interface Listeners { admins: string[]; users: string[] }
export interface Kind<I = any> {
    id: string; group: 'games' | 'recordings' | 'system'; adminOnly: boolean;
    /** sent in quiet hours too, and with no switch: each was asked for by itself */
    asked?: true;
    /** a second one within this joins the first, which is then replaced on the device */
    mergeMs: number;
    /** the app's name for the buttons it shows */
    category: string;
    /** is it still true, and still news for this account? Asked as it is sent. */
    still(item: I, userId: string, now: number, admin: boolean): boolean;
    /** null: on a closer look there is nothing to say. `alertId`: those before it, to this account, have lower ones */
    words(items: I[], userId: string, now: number, alertId: number): Words | null | Promise<Words | null>;
}
/** One thing to tell. `users` empty: seen, and nobody is told. `expiresAt`: of no use after. */
export interface Fact<I = any> { key: string; kind: string; item: I; users: string[]; expiresAt: number; urgent?: boolean;
    /** when it came to be, if known */ at?: number; /** run in the transaction that writes it down */ done?(): void;
    /** the paired device it is about: not sent there, and never in one alert with another */ notTo?: string }
/** Something alerts are about: its kinds, and everything there is to tell now, told before or not. */
interface Source { id: string; kinds: Kind[]; facts(now: number, listeners: Listeners): Fact[]; /** a new look: forget what the last one worked out, read what takes time */ fresh?(): void | Promise<void> }
interface AlertRow { id: number; uuid: string; user_id: string; kind: string; items: string; rev: number; urgent: number; created_at: number; not_before: number; expires_at: number }
interface SendRow { alert_id: number; install_id: string; attempts: number }

const MIN = 60e3, DAY = 24 * 60 * MIN;
const EVERY_MS = MIN, FIRST_MS = 45e3; // the first after the recorder has settled what the restart interrupted
const KEEP_MS = 30 * DAY, FACT_KEEP_MS = 60 * DAY;
const MAX_ATTEMPTS = 60;
/** In alert_facts: what a source had before anyone listened (or before this build had it) has been noted. */
const baselineOf = (s: Source): string => `baseline:${s.id}`;
/** The same, not noted yet: the time from when what happens is news. */
const sinceOf = (s: Source): string => `since:${s.id}`;
const REPLACES_MS = 2 * DAY;

const sources: Source[] = [alertGames, alertRecordings, alertNoChannel, alertSystem];
const KINDS: Kind[] = [...sources.flatMap(s => s.kinds), ...alertRecorder.kinds];
const kindOf = new Map(KINDS.map(k => [k.id, k]));

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;
let paused: { mark: string; until: number } | null = null; // Apple refuses the key, or cannot be reached
let usedMark = ''; // the key and settings last sent with
let said = ''; // the last fault logged
let prunedAt = 0;

const available = (): boolean => pushKey.read().state === 'ready';
const isAdmin = (u: Pick<User, 'role'>): boolean => u.role === 'admin';
/** The kinds an account can switch. */
const kindsFor = (user: Pick<User, 'role'>): Kind[] => KINDS.filter(k => !k.asked && (!k.adminOnly || isAdmin(user)));

/** The id of this account's last alert about the same game alone: the new one takes its place on the device. */
function shownFor(store: Db, userId: string, fact: Fact, now: number): string | null {
    const game = (fact.item as { game?: unknown }).game;
    if (typeof game !== 'string') return null;
    return store.prepare<[string, number, string], { uuid: string }>(`SELECT uuid FROM alerts WHERE user_id = ? AND created_at > ? AND json_array_length(items) = 1
        AND json_extract(items, '$[0].game') = ? ORDER BY id DESC LIMIT 1`).get(userId, now - REPLACES_MS, game)?.uuid ?? null;
}

/** The account's switches and quiet hours for an alert: what a paired device it is about has changed in them does not count. */
const prefsFor = (alert: AlertRow): alertDevices.Prefs =>
    alertDevices.prefs(alert.user_id, (JSON.parse(alert.items) as { device?: string }[]).flatMap(i => i.device ?? []));

/** Write a new fact down for everyone it is for. */
function tell(fact: Fact, listening: Map<string, PushDevice[]>, users: Map<string, User>, now: number): void {
    const store = sqlite.getDb(), kind = kindOf.get(fact.kind)!;
    store.transaction(() => {
        fact.done?.();
        if (!store.prepare('INSERT OR IGNORE INTO alert_facts (key, at) VALUES (?, ?)').run(fact.key, now).changes) return;
        for (const id of fact.users) {
            const user = users.get(id), devices = listening.get(id);
            if (!user || !devices || (kind.adminOnly && !isAdmin(user))) continue;
            const prefs = alertDevices.prefs(id, fact.notTo ? [fact.notTo] : []), notBefore = kind.asked ? now : alertDevices.afterQuiet(prefs.quietHours, now);
            if (prefs.off.includes(kind.id) || notBefore >= fact.expiresAt) continue;
            // the latest of its kind, while it is fresh or still held back: this joins it
            const last = fact.notTo ? undefined : store.prepare<[string, string, number, number], AlertRow>(`SELECT * FROM alerts WHERE user_id = ? AND kind = ? AND (created_at > ? OR not_before > ?)
                ORDER BY id DESC LIMIT 1`).get(id, kind.id, now - kind.mergeMs, now);
            let alertId: number | bigint;
            if (last) {
                alertId = last.id;
                store.prepare('UPDATE alerts SET items = ?, rev = rev + 1, urgent = MAX(urgent, ?), not_before = ?, expires_at = MAX(expires_at, ?) WHERE id = ?')
                    .run(JSON.stringify([...JSON.parse(last.items) as unknown[], fact.item]), fact.urgent ? 1 : 0, notBefore, fact.expiresAt, last.id);
            } else {
                alertId = store.prepare('INSERT INTO alerts (uuid, user_id, kind, items, urgent, created_at, not_before, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
                    .run(shownFor(store, id, fact, now) ?? crypto.randomUUID(), id, kind.id, JSON.stringify([fact.item]), fact.urgent ? 1 : 0, now, notBefore, fact.expiresAt).lastInsertRowid;
            }
            for (const d of devices) if (!fact.notTo || d.device_id !== fact.notTo) store.prepare("INSERT OR REPLACE INTO alert_sends (alert_id, install_id, state, next_at) VALUES (?, ?, 'pending', ?)").run(alertId, d.install_id, notBefore);
        }
    })();
}

/** `to`: the registration it is for. The app acts on an alert only while it still holds that `installId`. */
function payloadOf(kind: Kind, words: Words, urgent: boolean, installId: string): object {
    return {
        aps: { alert: { title: words.title, body: words.body }, sound: 'default', ...(words.about.badges ? { 'mutable-content': 1 } : {}), 'thread-id': kind.group, category: words.category ?? kind.category, 'interruption-level': urgent ? 'time-sensitive' : 'active' },
        pigtv: { ...words.about, to: installId }
    };
}

/** This device and its account, while the alert is for them and of use. */
async function recipient(alert: AlertRow, kind: Kind, installId: string, now: number): Promise<{ device: PushDevice; user: User } | null> {
    const user = await db.users.getById(alert.user_id), device = alertDevices.get(installId);
    if (!user || !device || !device.enabled || device.user_id !== alert.user_id || alert.expires_at <= now) return null;
    if ((user.sessionEpoch || 0) !== device.epoch || !deviceAuth.isDeviceValid(device.device_id) || (kind.adminOnly && !isAdmin(user))) return null;
    return prefsFor(alert).off.includes(kind.id) ? null : { device, user };
}
/** What to send for this row now, or null: it is out of date, or no longer for this device. */
async function pushFor(alert: AlertRow, installId: string, clock: () => number): Promise<pushSend.Push | null> {
    const kind = kindOf.get(alert.kind), now = clock(), to = kind ? await recipient(alert, kind, installId, now) : null;
    if (!kind || !to) return null;
    const news = (items: unknown[]): unknown[] => items.filter(i => kind.still(i, alert.user_id, clock(), isAdmin(to.user)));
    let items = news(JSON.parse(alert.items) as unknown[]), words: Words | null = null, last: Awaited<ReturnType<typeof recipient>> = null;
    // the words can take a while (the Sport page): someone may have signed out meanwhile, or a game been called off
    for (let left = items; left.length; left = news(items)) {
        if (words && left.length === items.length) break;
        items = left;
        words = await kind.words(items, alert.user_id, clock(), alert.id);
        last = words ? await recipient(alert, kind, installId, clock()) : null;
        if (!last) return null;
    }
    if (!words || !last || !news(items).length) return null;
    return { deviceToken: last.device.token, collapseId: alert.uuid, expiresAt: alert.expires_at, payload: payloadOf(kind, words, alert.urgent === 1, installId) };
}

function fault(outcome: Outcome): void {
    const text = outcome.result === 'sent' ? '' : outcome.result === 'later' ? `App alerts are waiting: Apple's push service said ${outcome.reason}` : `An app alert was not sent: ${outcome.reason}`;
    if (text && text !== said) console.warn(`[Alerts] ${text}`);
    said = text;
}

/** #561: how many devices are sent to at once, so that a slow answer from Apple does not keep the others waiting. */
const AT_ONCE = 4;
/** Send what is due: to each device in order, a few devices at once. */
async function drain(clock: () => number): Promise<void> {
    const { key } = pushKey.read(), store = sqlite.getDb();
    // another key or setting than what Apple refused, or a start: what was put off is asked again now
    if (key && key.mark !== usedMark) { usedMark = key.mark; store.prepare("UPDATE alert_sends SET next_at = MIN(next_at, ?) WHERE state = 'pending' AND attempts > 0").run(clock()); }
    if (!key || (paused && paused.mark === key.mark && clock() < paused.until)) return;
    paused = null;
    const due = store.prepare<[number], SendRow>("SELECT alert_id, install_id, attempts FROM alert_sends WHERE state = 'pending' AND next_at <= ? ORDER BY next_at, alert_id").all(clock());
    if (!due.length) return;
    const line: Connection = pushSend.connect(key);
    const queues = new Map<string, SendRow[]>();
    for (const row of due) queues.set(row.install_id, [...(queues.get(row.install_id) ?? []), row]);
    const waiting = [...queues.values()];
    let reached = false, stopped = false;
    const one = async (row: SendRow): Promise<void> => {
        const now = clock(), alert = store.prepare<[number], AlertRow>('SELECT * FROM alerts WHERE id = ?').get(row.alert_id);
        // only while it is the alert that was read: one that something joined meanwhile is still to be sent
        const settle = (state: string, nextAt = now): void => {
            store.prepare('UPDATE alert_sends SET state = ?, attempts = attempts + 1, next_at = ? WHERE alert_id = ? AND install_id = ? AND ? IS (SELECT rev FROM alerts WHERE id = alert_id)')
                .run(state, nextAt, row.alert_id, row.install_id, alert?.rev ?? null);
        };
        // each time, not only the first: quiet hours may have begun, or been changed, since it was written down
        const hold = alert && !kindOf.get(alert.kind)?.asked ? alertDevices.afterQuiet(prefsFor(alert).quietHours, now) : now;
        if (alert && hold > now && hold < alert.expires_at) {
            store.prepare("UPDATE alert_sends SET next_at = ? WHERE alert_id = ? AND install_id = ?").run(hold, row.alert_id, row.install_id);
            store.prepare('UPDATE alerts SET not_before = ? WHERE id = ?').run(hold, alert.id);
            return;
        }
        if (hold > now) { settle('dropped'); return; }
        let push: pushSend.Push | null = null;
        try { push = alert ? await pushFor(alert, row.install_id, clock) : null; } catch (err) { console.warn('[Alerts] An alert could not be made:', (err as Error).message); }
        if (!push) { settle('dropped'); return; }
        if (stopped) return; // Apple said stop while its words were made: it stays for the next look
        // #561: its words can take a while, and quiet hours may have begun meanwhile: the next look holds it
        if (!kindOf.get(alert!.kind)?.asked && alertDevices.afterQuiet(prefsFor(alert!).quietHours, clock()) > clock()) return;
        const outcome = await line.send(push, now);
        reached = true;
        fault(outcome);
        if (outcome.result === 'gone') alertDevices.removeToken(row.install_id, push.deviceToken);
        if (outcome.result !== 'later') { settle(outcome.result === 'sent' ? 'sent' : 'refused'); return; }
        const wait = Math.min(outcome.waitMs * 2 ** Math.min(row.attempts, 4), Math.max(outcome.waitMs, 15 * MIN));
        settle(row.attempts + 1 >= MAX_ATTEMPTS ? 'dropped' : 'pending', now + wait);
        // sends answered together: the longest pause asked for stands
        if (outcome.stop) { paused = { mark: key.mark, until: Math.max(now + wait, paused?.mark === key.mark ? paused.until : 0) }; stopped = true; }
    };
    const work = async (queue: SendRow[] | undefined): Promise<void> => {
        for (; queue && !stopped; queue = waiting.shift()) while (queue.length && !stopped) await one(queue.shift()!);
    };
    try {
        // by itself until Apple has answered once: a connection that fails, or a refused key, is then tried only once
        while (waiting.length && !reached && !stopped) {
            await one(waiting[0]!.shift()!);
            if (!waiting[0]!.length) waiting.shift();
        }
        const done = await Promise.allSettled(Array.from({ length: AT_ONCE }, () => work(waiting.shift())));
        const failed = done.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
    } finally { line.close(); }
}

/** Note what a source has now as told: whoever starts to listen hears only what is new from then (`late`: from `sinceOf`, since a device has registered before this). */
function begin(source: Source, now: number, late: boolean): void {
    const store = sqlite.getDb(), put = store.prepare('INSERT OR IGNORE INTO alert_facts (key, at) VALUES (?, ?)');
    const since = !late ? Infinity : store.prepare<[string], { at: number }>('SELECT at FROM alert_facts WHERE key = ?').get(sinceOf(source))?.at ?? Infinity;
    const facts = source.facts(now, { admins: [], users: [] }).filter(f => (f.at ?? -Infinity) < since);
    store.transaction(() => { for (const key of [baselineOf(source), ...facts.map(f => f.key)]) put.run(key, now); })();
}
const begun = (source: Source): boolean => Boolean(sqlite.getDb().prepare('SELECT 1 FROM alert_facts WHERE key = ?').get(baselineOf(source)));
/** A device has registered: the first one starts the count now, not at the next look, or what ends in between would never be told. */
async function joined(now = Date.now()): Promise<void> {
    if (!available() || !alertDevices.listening().size) return;
    const late = sources.filter(s => !begun(s)), since = sqlite.getDb().prepare('INSERT OR IGNORE INTO alert_facts (key, at) VALUES (?, ?)');
    for (const source of late) since.run(sinceOf(source), now);
    for (const source of late) {
        try {
            await source.fresh?.();
            if (!begun(source)) begin(source, now, false);
        } catch (err) { console.warn('[Alerts] Not looked at:', (err as Error).message); } // the next look does it
    }
}

/** A device has just been paired: written down now, for the devices there are now, and sent at the next look. */
async function paired(now = Date.now()): Promise<void> {
    try {
        const listening = available() ? alertDevices.listening() : null;
        if (!listening?.size || !begun(alertSystem)) return;
        const users = new Map((await db.users.getAll()).map(u => [String(u.id), u]));
        const listeners = { admins: [...users.values()].filter(isAdmin).map(u => String(u.id)), users: [...listening.keys()] };
        for (const f of alertSystem.paired(now, listeners)) tell(f, listening, users, now);
    } catch (err) { console.warn('[Alerts] A new device was not written down:', (err as Error).message); } // the next look does it
}

async function look(clock: () => number): Promise<void> {
    alertDevices.prune(clock()); // with or without a key, and with nobody listening
    if (!available()) return;
    const store = sqlite.getDb(), now = clock(), listening = alertDevices.listening();
    if (!listening.size) {
        // nobody listens any more: whoever registers next hears only what is new then
        if (store.prepare('SELECT 1 FROM alert_facts LIMIT 1').get()) store.transaction(() => { store.exec('DELETE FROM alert_facts; DELETE FROM alert_sends; DELETE FROM alerts; DELETE FROM alert_episodes; DELETE FROM alert_games;'); })();
        return;
    }
    const users = new Map((await db.users.getAll()).map(u => [String(u.id), u]));
    const listeners: Listeners = { admins: [...users.values()].filter(isAdmin).map(u => String(u.id)), users: [...listening.keys()].filter(id => users.has(id)) };
    // an account that is gone (an older server removed it, which knows nothing of these)
    if (users.size) for (const id of alertDevices.owners()) if (!users.has(id)) alertDevices.forgetUser(id, { account: true });
    const current = new Set<string>();
    for (const source of sources) {
        // one that failed has noted nothing: its next look that works is its first
        let facts: Fact[];
        try {
            await source.fresh?.();
            if (!begun(source)) begin(source, now, true);
            facts = source.facts(now, listeners);
        } catch (err) { console.warn('[Alerts] Not looked at:', (err as Error).message); continue; }
        for (const f of facts) current.add(f.key);
        for (const f of facts) tell(f, listening, users, now);
    }
    if (now - prunedAt > DAY) {
        prunedAt = now;
        // not one there still is to tell: it would be told again (a clash months ahead)
        store.prepare("DELETE FROM alert_facts WHERE at < ? AND key NOT LIKE 'baseline:%' AND key NOT LIKE 'since:%' AND key NOT IN (SELECT value FROM json_each(?))").run(now - FACT_KEEP_MS, JSON.stringify([...current]));
        store.prepare('DELETE FROM alerts WHERE expires_at < ? AND created_at < ?').run(now - KEEP_MS, now - KEEP_MS);
        store.prepare('DELETE FROM alert_sends WHERE alert_id NOT IN (SELECT id FROM alerts)').run();
    }
    await drain(clock);
}

/** One look, and what it found sent. Never two at once, never throws. */
function pass(clock: () => number = Date.now): Promise<void> {
    // the recorder first, and by itself: with a database that cannot be written to the rest of a look fails
    running ??= alertRecorder.look(clock).catch((err: Error) => console.warn('[Alerts] The recorder was not looked at:', err.message)).then(() => look(clock)).catch((err: Error) => console.warn('[Alerts] This look failed:', err.message)).finally(() => { running = null; });
    return running;
}

/** The app's "Send a test": at once, whatever the switches and the hour. */
async function sendTest(device: PushDevice): Promise<Outcome | { result: 'unavailable' }> {
    const { key } = pushKey.read();
    if (!key) return { result: 'unavailable' };
    const line = pushSend.connect(key);
    try {
        const outcome = await line.send({ deviceToken: device.token, collapseId: 'test', expiresAt: Date.now() + 10 * MIN, payload: {
            aps: { alert: { title: 'PigTV test alert', body: 'Alerts from your server reach this device.' }, sound: 'default' }, pigtv: { kind: 'test', to: device.install_id } } });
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

function _reset(): void { paused = null; usedMark = ''; said = ''; prunedAt = 0; alertRecorder._reset(); }

export { start, pass, joined, paired, sendTest, available, kindsFor, _reset };
