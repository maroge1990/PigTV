/**
 * #272 (D-2): the one fetch every sport feed goes through: ESPN's scoreboards, standings and F1 lookups (the fixture
 * refresh, the score collector, the five sport pages, follow suggestions) and the leagues' own feeds (sportFeeds.mts).
 * Before 0547 there were three, and only the collector's had a size cap, refused redirects and backed off ESPN.
 *
 * One rule for all of them:
 * - only the hosts and path prefixes below, https only, are asked; anything else is refused before a request;
 * - a redirect is never followed (it could lead off the list): the answer is refused;
 * - an answer is read up to `maxBytes` (whatever its length header says) and refused past it;
 * - a timeout (10 s unless the caller says);
 * - ESPN's shared 429/5xx cooldown (espnRequestPolicy) is honoured and recorded for ESPN's hosts while the score
 *   collector is on (sportsDashboard.collectorEnabled, the rule 0542 settled); the other feeds' hosts have none;
 * - (#531) what ESPN's first host refuses or fails is asked once more at its second, same path; espnRequestPolicy says
 *   which goes first. An answer about the thing asked for (a 404, a body too large) is an answer, and a 429 is heeded;
 * - never throws: `{ ok: true, json }` (or `{ ok: true, text }` with `as: 'text'`), else `{ ok: false, error }`, where
 *   an HTTP failure also carries `status`, `retryAfter` and `recorded` (the cooldown saw it). No URL, header or body
 *   is ever put in an error or a log.
 */
import * as requestPolicy from './espnRequestPolicy.mts';
import { createRequire } from 'module';

// Every host and path prefix a sport feed asks today (0547). Adding a feed means adding it here.
const ALLOWED = Object.freeze({
    // scoreboards, teams, team schedules, cricket scorepanel and summary, golf leaderboard (every caller); standings
    // (the NFL, F1 and League pages)
    'site.api.espn.com': ['/apis/site/v2/sports/', '/apis/v2/sports/'],
    // the same paths and ids at ESPN's other address: only fetchFeed turns to it (#531)
    'site.web.api.espn.com': ['/apis/site/v2/sports/', '/apis/v2/sports/'],
    // the F1 page's event, circuit and competitor lookups
    'sports.core.api.espn.com': ['/v2/sports/racing/leagues/f1/'],
    'aflapi.afl.com.au': ['/afl/v2/'],                 // AFLW, and the AFL's (#532)
    'mc.championdata.com': ['/data/'],                 // NRLW, Super Netball
    'api.motogp.pulselive.com': ['/motogp/v1/results/'], // MotoGP
    'www.supercars.com': ['/calendar'],                // Supercars
    'fixturedownload.com': ['/feed/json/'],            // #532: fixtureBackup.mts, while ESPN is out of reach
    'statsapi.mlb.com': ['/api/v1/schedule']           // (the same)
});
const ESPN_HOSTS = new Set([requestPolicy.FIRST, requestPolicy.SECOND, 'sports.core.api.espn.com']);
export type Raw = any; // an untrusted feed's JSON, checked where it is read
export interface FetchOptions {
    as?: 'json' | 'text'; timeoutMs?: number; maxBytes?: number; signal?: AbortSignal | undefined;
    headers?: Record<string, string> | undefined; onParsed?: ((bytes: number, ms: number) => void) | undefined;
    /** #538: a 5xx that names no wait is this list's own fault: the shared cooldown does not rest for it. */
    own5xx?: boolean | undefined;
}
export interface FetchResult {
    ok: boolean; json?: Raw; text?: string; error?: string;
    status?: number; retryAfter?: string | null; recorded?: boolean;
}
type Body = { bytes: number; text?: string; json?: Raw };
const TIMEOUT_MS = 10000;
const MAX_BYTES = 6 * 1024 * 1024; // the largest cap in use before 0547 (a Grand Slam's scoreboard is ~1.9 MB)
/** Statuses that refuse the asker, not the thing asked for (a 404 is ESPN's answer: it has no such list). */
const REFUSED = new Set([401, 403, 407, 408, 421, 451]);
const COOLING = 'Score host cooling down';

/** Is `url` (a URL) on the list? */
function allowed(u: URL) {
    if (u.protocol !== 'https:' || u.username || u.password) return false;
    const prefixes = Object.hasOwn(ALLOWED, u.host) ? ALLOWED[u.host as keyof typeof ALLOWED] : null;
    return !!prefixes && prefixes.some(p => u.pathname.startsWith(p));
}

// Loaded late: sportsDashboard requires the modules that require this one.
const lazyRequire = createRequire(import.meta.url);
const sharedCooldown = () => (lazyRequire('./sportsDashboard.mts') as typeof import('./sportsDashboard.mts')).collectorEnabled();

/** The body as text up to maxBytes, or null past it. A response without a stream (a test double) reads its own text()/json(). */
async function readBody(res: Response, maxBytes: number, controller: AbortController): Promise<Body | null> {
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks: Buffer[] = [];
        let bytes = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > maxBytes) { controller.abort(); try { await reader.cancel(); } catch { /* aborted */ } return null; }
                chunks.push(Buffer.from(value));
            }
        } finally { try { reader.releaseLock(); } catch { /* cancelled */ } }
        return { text: Buffer.concat(chunks, bytes).toString('utf8'), bytes };
    }
    if (typeof res.text === 'function') {
        const text = String(await res.text());
        const bytes = Buffer.byteLength(text);
        return bytes > maxBytes ? null : { text, bytes };
    }
    if (typeof res.json === 'function') return { json: await res.json(), bytes: 0 };
    return { text: '', bytes: 0 };
}

type Asked = FetchResult & { /** no answer about what was asked for: another address may have one */ failed?: boolean };

/** One request to one host. */
async function ask(u: URL, shared: boolean, { as = 'json', timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, signal, headers, onParsed, own5xx }: FetchOptions): Promise<Asked> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
        const res = await fetch(u.href, { signal: controller.signal, redirect: 'manual', ...(headers ? { headers } : {}) });
        if (!res) return { ok: false, error: 'request failed', failed: true };
        const status = res.status;
        const retryAfter = res.headers?.get?.('retry-after') ?? null;
        if (shared && !(own5xx && status >= 500 && !retryAfter)) requestPolicy.observe(status, retryAfter, Date.now(), u.host);
        if (status >= 300 && status < 400) return { ok: false, error: 'redirected', failed: true };
        if (!res.ok) return { ok: false, error: `HTTP ${status ?? '?'}`, status, retryAfter, recorded: shared, failed: REFUSED.has(status) || status >= 500 };
        let body: Body | null;
        try { body = await readBody(res, maxBytes, controller); } catch (err) {
            if (controller.signal.aborted) throw err;
            return { ok: false, error: 'not JSON', failed: true }; // a test double's json() that throws
        }
        if (body === null) return { ok: false, error: 'answer too large' };
        if (as === 'text') return { ok: true, text: body.text ?? JSON.stringify(body.json) };
        if ('json' in body) return { ok: true, json: body.json };
        const started = performance.now();
        let json;
        try { json = JSON.parse(body.text!); } catch { return { ok: false, error: 'not JSON', failed: true }; }
        onParsed?.(body.bytes, performance.now() - started);
        return { ok: true, json };
    } catch (err) {
        if (signal?.aborted) return { ok: false, error: 'aborted' };
        return { ok: false, error: (err as Error | undefined)?.name === 'AbortError' || controller.signal.aborted ? 'timed out' : 'request failed', failed: true };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
    }
}

/**
 * Ask a sport feed. Options: `as` ('json' | 'text'), `timeoutMs` (one address's; a call that waited that long for one of
 * two gives the other half as long), `maxBytes`, `signal` (the caller's own abort), `headers`, `onParsed(bytes, ms)` (the JSON parse's cost, sportCollectorCost).
 */
async function fetchFeed(url: unknown, options: FetchOptions = {}): Promise<FetchResult> {
    const { timeoutMs = TIMEOUT_MS } = options;
    let u: URL;
    try { u = new URL(String(url)); } catch { return { ok: false, error: 'bad URL' }; }
    if (!allowed(u)) return { ok: false, error: 'host not allowed' };
    if (options.signal?.aborted) return { ok: false, error: 'aborted' };
    const espn = ESPN_HOSTS.has(u.host), shared = espn && sharedCooldown();
    const hosts = espn ? requestPolicy.hostsFor(u.host, Date.now(), timeoutMs) : [u.host];
    const started = performance.now();
    let last: Asked = { ok: false, error: COOLING };
    let missing: FetchResult | null = null; // the second address's word that there is no such thing
    for (const host of hosts) {
        if (shared && requestPolicy.blocked(Date.now(), host)) continue; // it rests
        const at = new URL(u);
        at.host = host;
        const { failed, ...result } = await ask(at, shared, { ...options, timeoutMs: Math.min(timeoutMs, Math.max(1, timeoutMs * 1.5 - (performance.now() - started))) });
        // asked before the first, which may have it: not every path was compared (independent review)
        if (host === requestPolicy.SECOND && !last.failed && (result.status === 404 || result.status === 400)) { missing = result; continue; }
        if (!failed) {
            if (host === requestPolicy.FIRST && result.ok && requestPolicy.firstAnswered()) console.log("[Sports] ESPN's first address answers again.");
            if (host === requestPolicy.SECOND && result.ok && last.failed && requestPolicy.passOver()) console.warn(`[Sports] ESPN's first address failed (${last.error}); using its second address.`);
            return result;
        }
        const listsOwn = options.own5xx && result.status! >= 500 && !result.retryAfter; // #538: as in ask
        if (shared && host === requestPolicy.SECOND && !listsOwn) requestPolicy.secondFailed();
        if (!last.failed) last = { ...result, failed }; // the failure to tell of when neither answers
    }
    if (missing && last.failed) return missing;
    if (missing) return { ok: false, error: COOLING }; // the first rests: nobody can say yet
    const { failed: _, ...result } = last;
    return result;
}

const allowedUrl = (url: unknown) => { try { return allowed(new URL(String(url))); } catch { return false; } };
export { allowedUrl as allowed };
export {
    fetchFeed, ALLOWED, TIMEOUT_MS, MAX_BYTES, COOLING
};
