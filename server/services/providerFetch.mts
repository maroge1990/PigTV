/**
 * #106 (0349): every playlist, guide and Xtream API download goes through here, with an overall deadline and the
 * admin's configured User-Agent (Settings → Providers; the same one playback and recordings send).
 *
 * Before, ingest used a bare `fetch()`: only undici's 300 s idle timeouts applied, so a provider trickling a body kept a
 * sync (and `activeSyncs`, so "Sync now" answered "already syncing") alive indefinitely, and the requests carried
 * Node's own User-Agent while playback carried the configured one.
 */
import { createRequire } from 'node:module';

// Modules loaded when first needed, not at start-up, as before (they are not converted yet).
const lazyRequire = createRequire(import.meta.url);
const TIMEOUTS = { playlist: 10 * 60e3, guide: 20 * 60e3, api: 5 * 60e3 };
const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36';

async function userAgent() {
    try {
        const db = lazyRequire('../db.mts');
        return db.getUserAgent(await db.settings.get());
    } catch {
        return FALLBACK_UA; // no database (a parser used on its own): still a browser-like agent
    }
}

/**
 * `kind`: 'playlist' | 'guide' | 'api'. The deadline covers the whole download, body included. `extraHeaders`: #237's
 * conditional request (If-None-Match / If-Modified-Since). `options.timeoutMs`: a shorter deadline (#330's connection test).
 */
async function providerFetch(url: string, kind: keyof typeof TIMEOUTS, extraHeaders: Record<string, string> = {}, options: { timeoutMs?: number } = {}) {
    const timeoutMs = options.timeoutMs || TIMEOUTS[kind] || TIMEOUTS.api;
    return fetch(url, { headers: { ...extraHeaders, 'User-Agent': await userAgent() }, signal: AbortSignal.timeout(timeoutMs) });
}

export { providerFetch, TIMEOUTS, userAgent };
