/**
 * Sends one alert to one device through Apple's push service (HTTP/2, a token made with the push key). It knows Apple's
 * rules and nothing of what an alert is about. One connection serves one run of sends (`connect`), then closes: a home
 * server has a handful a day.
 *
 * Nothing it logs or answers names a device's address, the key or the token.
 */
import http2 from 'node:http2';
import * as pushKey from './pushKey.mts';
import type { PushKey } from './pushKey.mts';

export interface Push {
    deviceToken: string; payload: object;
    /** the alert's own: a second send of it replaces the first on the device */
    collapseId: string;
    /** ms; Apple drops it when it could not be delivered by then */
    expiresAt: number;
}
/**
 * `gone`: the address is dead. `later`: try again after `waitMs`; `stop`: and nothing else will work until then either
 * (no connection, or Apple refuses the key). `refused`: this alert can never be sent.
 */
export type Outcome =
    | { result: 'sent' } | { result: 'gone'; reason: string } | { result: 'refused'; reason: string }
    | { result: 'later'; reason: string; waitMs: number; stop: boolean };
export interface Connection { send(push: Push, now?: number): Promise<Outcome>; close(): void }

const MIN = 60e3;
const MAX_BYTES = 4096;
/** Tests point `origin` at a stand-in; `timeoutMs` bounds a connection and each request. */
export const tuning = { origin: 'https://api.push.apple.com', timeoutMs: 15000 };

const DEAD = new Set(['BadDeviceToken', 'Unregistered', 'ExpiredToken']);
/** The key, the team or the app's name is wrong: every alert would be refused the same way. */
const SETUP = new Set(['BadTopic', 'MissingTopic', 'TopicDisallowed']);

function outcomeOf(status: number, reason: string): Outcome {
    if (status === 200) return { result: 'sent' };
    if (status === 410 || DEAD.has(reason)) return { result: 'gone', reason };
    if (reason === 'TooManyProviderTokenUpdates') return { result: 'later', reason, waitMs: 20 * MIN, stop: true };
    // the app's name here is another app's (PIGTV_PUSH_TOPIC), or the device has another build: never the address's fault, so it
    // is kept; the others are still tried
    if (reason === 'DeviceTokenNotForTopic') return { result: 'later', reason, waitMs: 60 * MIN, stop: false };
    if (status === 403 || SETUP.has(reason)) return { result: 'later', reason, waitMs: 60 * MIN, stop: true };
    if (status === 429) return { result: 'later', reason, waitMs: 15 * MIN, stop: false };
    if (status >= 500) return { result: 'later', reason, waitMs: 15 * MIN, stop: true };
    if (reason === 'IdleTimeout') return { result: 'later', reason, waitMs: MIN, stop: true };
    return { result: 'refused', reason };
}

function request(session: http2.ClientHttp2Session, headers: http2.OutgoingHttpHeaders, body: string): Promise<{ status: number; reason: string }> {
    return new Promise((resolve, reject) => {
        const req = session.request(headers);
        let status = 0, text = '';
        const timer = setTimeout(() => { req.close(http2.constants.NGHTTP2_CANCEL); reject(new Error('timeout')); }, tuning.timeoutMs);
        req.setEncoding('utf8');
        req.on('response', h => { status = Number(h[':status']); });
        req.on('data', (d: string) => { if (text.length < 2000) text += d; });
        req.on('error', err => { clearTimeout(timer); reject(err); });
        req.on('close', () => {
            clearTimeout(timer);
            if (!status) return reject(new Error('closed'));
            let reason = '';
            try { reason = String((JSON.parse(text || '{}') as { reason?: unknown }).reason ?? ''); } catch { /* no reason given */ }
            resolve({ status, reason: /^\w{1,60}$/.test(reason) ? reason : `HTTP ${status}` });
        });
        req.end(body);
    });
}

function connect(key: PushKey): Connection {
    let session: http2.ClientHttp2Session | null = null;
    // a request that failed: its connection takes no more, and is dropped once the others on it have had their answers
    const busy = new Map<http2.ClientHttp2Session, number>(), failed = new WeakSet<http2.ClientHttp2Session>();
    const open = (): http2.ClientHttp2Session => {
        if (session && !session.closed && !session.destroyed && !failed.has(session)) return session;
        session = http2.connect(tuning.origin);
        session.on('error', () => { /* each request on it fails and says so */ });
        return session;
    };
    const over = async (headers: http2.OutgoingHttpHeaders, body: string): Promise<{ status: number; reason: string }> => {
        const on = open();
        busy.set(on, (busy.get(on) ?? 0) + 1);
        try { return await request(on, headers, body); } catch (err) { failed.add(on); throw err; } finally {
            busy.set(on, busy.get(on)! - 1);
            if (!busy.get(on)) { busy.delete(on); if (failed.has(on)) on.destroy(); }
        }
    };
    return {
        async send(push, now = Date.now()) {
            const body = JSON.stringify(push.payload);
            if (Buffer.byteLength(body) > MAX_BYTES) return { result: 'refused', reason: 'PayloadTooLarge' };
            const ask = (renew: boolean) => over({
                ':method': 'POST', ':path': `/3/device/${push.deviceToken}`, authorization: `bearer ${pushKey.providerToken(key, now, renew)}`,
                'apns-topic': key.topic, 'apns-push-type': 'alert', 'apns-priority': '10',
                'apns-expiration': String(Math.floor(push.expiresAt / 1000)), 'apns-collapse-id': push.collapseId, 'content-type': 'application/json'
            }, body);
            try {
                let answer = await ask(false);
                if (answer.reason === 'ExpiredProviderToken') answer = await ask(true);
                return outcomeOf(answer.status, answer.reason);
            } catch (err) {
                return { result: 'later', reason: (err as Error).message === 'timeout' ? 'timeout' : 'no connection', waitMs: MIN, stop: true };
            }
        },
        close() { session?.close(); }
    };
}

export { connect };
