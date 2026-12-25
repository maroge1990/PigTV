/**
 * R11 (Plan B1): one webhook for the things worth a phone notification without opening the
 * Status page: a provider going down, a recording failing, a provider licence about to end, the
 * official fixtures out of reach (fixtureWatch.mts).
 *
 * Settings (System): `notifyWebhookUrl` (http/https; empty = off) and `notifyWebhookFormat`:
 *   'json'  POST {event, title, message, at, server} (Home Assistant, most automation tools)
 *   'text'  POST the message as text/plain with a `Title` header (ntfy)
 *
 * Fire and forget: a send never blocks or fails what caused it, times out after 10 s, and the
 * same event key is sent at most once per DEDUPE_MS. Messages carry names and fixed sentences
 * only, never a provider URL or login (redact() on anything that came from elsewhere), and the
 * webhook URL itself is never logged (it is often a secret: an ntfy topic, a Home Assistant id).
 */
import { redact } from '../redact.mts';
import * as db from '../db.mts';
import type { Settings } from '../db.mts';
import type { Reminder } from './providerAccounts.mts';

interface Notice { title?: string; message?: string; key?: string; force?: boolean; everyMs?: number; retryMs?: number; now?: number; fetchImpl?: typeof fetch }
interface Sent { sent: boolean; status?: number; error?: string; skipped?: string }

const DEDUPE_MS = 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10000;
const EVENTS = ['provider-down', 'recording-failed', 'licence-expiring', 'guide-stale', 'disk-low', 'fixtures-stale', 'fixtures-back', 'test']; // #11: guide-stale
const lastSent: Map<string, number> = new Map(); // key -> ms

/** '' or a usable http(s) URL, else null (invalid). */
function cleanUrl(value: unknown): string | null {
    if (value === undefined || value === null) return '';
    const s = String(value).trim();
    if (!s) return '';
    if (s.length > 500 || /\s/.test(s)) return null;
    try {
        const u = new URL(s);
        return u.protocol === 'http:' || u.protocol === 'https:' ? s : null;
    } catch { return null; }
}

async function currentSettings(): Promise<Partial<Settings>> {
    try { return await db.settings.get(); } catch { return {}; }
}

/**
 * Send `event` unless it was sent under the same `key` within `everyMs` (`force` skips that,
 * for the Settings test). #655: one that did not arrive is held for `retryMs` only. Resolves { sent, status?, error?, skipped? }; never rejects.
 */
async function send(event: string, { title, message, key = event, force = false, everyMs = DEDUPE_MS, retryMs = RETRY_MS, now = Date.now(), fetchImpl = fetch }: Notice = {}): Promise<Sent> {
    if (!EVENTS.includes(event)) return { sent: false, skipped: 'unknown event' };
    const settings = await currentSettings();
    const url = cleanUrl(settings.notifyWebhookUrl);
    if (!url) return { sent: false, skipped: 'no webhook' };
    if (!force && lastSent.has(key) && now - lastSent.get(key)! < everyMs) return { sent: false, skipped: 'duplicate' };
    lastSent.set(key, now); // before it goes, so two at once are one
    const notSent = (): void => { if (lastSent.get(key) === now) lastSent.set(key, now - Math.max(0, everyMs - retryMs)); };
    const safeTitle = redact(String(title || 'PigTV'));
    const safeMessage = redact(String(message || ''));
    const text = settings.notifyWebhookFormat === 'text';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const res = await fetchImpl(url, {
            method: 'POST',
            signal: controller.signal,
            headers: text
                ? { 'Content-Type': 'text/plain; charset=utf-8', Title: safeTitle.replace(/[^\x20-\x7e]/g, '') || 'PigTV', Tags: event }
                : { 'Content-Type': 'application/json' },
            body: text ? safeMessage : JSON.stringify({ event, title: safeTitle, message: safeMessage, at: now, server: 'PigTV' })
        });
        if (!res.ok) {
            notSent();
            console.warn(`[Notify] ${event}: the webhook answered HTTP ${res.status}`);
            return { sent: false, status: res.status };
        }
        return { sent: true, status: res.status };
    } catch (err) {
        notSent();
        console.warn(`[Notify] ${event}: the webhook could not be reached (${(err as Error).name === 'AbortError' ? 'timed out' : 'network error'})`);
        return { sent: false, error: (err as Error).name === 'AbortError' ? 'timeout' : 'network' };
    } finally {
        clearTimeout(timer);
    }
}

/** Fire and forget (the callers are hot paths that must not wait). */
function emit(event: string, details: Notice): void {
    send(event, details).catch(() => {});
}

function providerDown(name: string, why: string): void {
    emit('provider-down', {
        title: `PigTV: ${name} is down`,
        message: `${name} is down (${why}). Plays and recordings use a backup provider where one carries the channel.`,
        key: `provider-down:${name}`
    });
}

function recordingFailed(schedule: { id?: number; title?: string | null; channel_name?: string | null } | null | undefined, error: string | null | undefined): void {
    const title = schedule?.title || 'A recording';
    const channel = schedule?.channel_name ? ` on ${schedule.channel_name}` : '';
    emit('recording-failed', {
        title: 'PigTV: recording failed',
        message: `"${title}"${channel} failed${error ? `: ${error}` : '.'}`,
        key: `recording-failed:${schedule?.id ?? title}`
    });
}

/** #286: recordings were stopped because appdata ran low on space; one message per stop pass (deduped hourly). */
function recordingsStoppedLowDisk(count: number, freeGB: number | null): void {
    emit('disk-low', {
        title: 'PigTV: recordings stopped, disk nearly full',
        message: `Free space in appdata ran low (${Number(freeGB).toFixed(1)} GB free); ${count} recording(s) stopped early. Anything they had recorded is kept.`,
        key: 'disk-low'
    });
}

/** A recording is due and appdata cannot take it: it waits, and starts once there is room. */
function recordingWaitsForDisk(title: string | null | undefined, why: string): void {
    emit('disk-low', {
        title: 'PigTV: a recording is waiting for disk space',
        message: `"${title || 'A recording'}" is due but has not started. ${why} It starts as soon as that is put right.`,
        key: 'disk-low-waiting'
    });
}

const ONCE_MS = 400 * 24 * 60 * 60 * 1000;
/** `reminders` from providerAccounts.reminders(), read every few hours: one message per provider per day count, and one when it has ended. */
function licencesExpiring(reminders: Reminder[] | null | undefined): void {
    for (const r of reminders || []) {
        const when = r.daysLeft <= 0 ? 'has expired' : r.daysLeft === 1 ? 'expires tomorrow' : `expires in ${r.daysLeft} days`;
        emit('licence-expiring', {
            title: `PigTV: ${r.name} ${when}`,
            message: `The ${r.name} subscription ${when}. Renew it with the provider.`,
            key: `licence:${r.id}:${r.expiresAt}:${Math.max(0, r.daysLeft)}`, everyMs: ONCE_MS
        });
    }
}

function _reset() { lastSent.clear(); }

export {
    send, emit, cleanUrl, providerDown, recordingFailed, recordingsStoppedLowDisk, recordingWaitsForDisk, licencesExpiring, EVENTS, DEDUPE_MS, _reset
};
