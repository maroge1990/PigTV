/**
 * Provider account info (0168, multi-provider brief 2.2).
 *
 * Every provider (a source) is an Xtream login underneath, so its player_api.php
 * says when the subscription ends and how many connections it allows. That is read
 * into `provider_accounts` (one row per source). 0182: the account is the only source
 * of both; the dates and limit that used to be typed in by hand are gone.
 *
 *   effectiveExpiry = account exp_date, else unknown (null)
 *   effectiveLimit  = account max_connections, else 1
 *
 * A failed read (Strong8K's player_api.php answered 502 all of 30 Sept) keeps the last
 * good values and never marks a provider expired: only a date in the past does.
 * Refreshed 30 s after startup, every 6 h, after a successful sync of the source, and
 * by an admin's "Check now". Error text is fixed sentences, redacted; never a URL.
 */

import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import * as sqlite from '../db/sqlite.mts';
import { sources, settings, getUserAgent } from '../db.mts';
import type { Source } from '../db.mts';
import type { Db, Flag } from '../db/types.mts';
import { redact } from '../redact.mts';
import { rereadValues } from './logFiles.mts';

const { getDb } = sqlite;

type AccountRow = { source_id: number; status: string | null; exp_date: number | null; max_connections: number | null; active_cons: number | null;
    is_trial: Flag | null; checked_at: number | null; ok: Flag | null; error: string | null; answered_at: number | null };
type Limits = Partial<Pick<AccountRow, 'exp_date' | 'max_connections' | 'ok' | 'answered_at'>> | null | undefined;
export interface Login { url: string; username: string; password: string }
export interface Reminder { id: number; name: string; expiresAt: number; daysLeft: number }

const lazyRequire = createRequire(import.meta.url);

const TIMEOUT_MS = 10000;
const REFRESH_MS = 6 * 60 * 60 * 1000;
const STARTUP_DELAY_MS = 30 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REMINDER_DAYS = 7;

// ------------------------------------------------------------ expiry, limit --

/** { at: ms | null, from: 'account' | null }: when the provider's account says it ends. */
export function expiryInfo(source: unknown, account: Limits): { at: number | null; from: 'account' | null } {
    const exp = Number(account?.exp_date);
    if (Number.isFinite(exp) && exp > 0) return { at: exp, from: 'account' };
    return { at: null, from: null };
}

/** Effective expiry in ms, or null when nothing says. */
export const effectiveExpiry = (source: unknown, account: Limits): number | null => expiryInfo(source, account).at;

/** Effective connection limit: the account's, else 1. */
export function effectiveLimit(source: unknown, account: Limits): number {
    const fromAccount = Number(account?.max_connections);
    if (Number.isInteger(fromAccount) && fromAccount > 0) return fromAccount;
    return 1;
}

/**
 * Expired = the effective expiry is in the past. An unknown expiry is never expired. #632: nor is one that passed while the
 * account could not be read: it may have been renewed, and its channels say so if not.
 */
export function isExpired(source: unknown, account: Limits, now = Date.now()): boolean {
    const at = effectiveExpiry(source, account);
    return at !== null && at < now && !(account?.ok === 0 && !(Number(account.answered_at) >= at));
}

// ------------------------------------------------------------------- login --

const withScheme = (server: string): string => (/^https?:\/\//i.test(server) ? server : `http://${server}`).replace(/\/+$/, '');

/**
 * The login out of a `#EXT-X-CREDENTIALS:[{...}]` header line (an EPGenius M3U names its
 * provider's server and login there), else null. EPGenius writes
 * `{"provider":"trex","dns":"http://host","username":"…","password":"…"}` (seen 30 Sept);
 * other key names are read leniently.
 */
export function parseCredentialsHeader(line: unknown): Login | null {
    const m = /^#EXT-X-CREDENTIALS:\s*(.+)$/i.exec(String(line || '').trim());
    if (!m) return null;
    let list: unknown;
    try { list = JSON.parse(m[1]!); } catch { return null; }
    for (const c of Array.isArray(list) ? list : [list]) {
        if (!c || typeof c !== 'object') continue;
        const server = c.dns ?? c.server ?? c.server_url ?? c.host ?? c.url ?? c.portal;
        const username = c.username ?? c.user;
        const password = c.password ?? c.pass;
        if (server && username && password) return { url: withScheme(String(server)), username: String(username), password: String(password) };
    }
    return null;
}

/** The login out of an Xtream stream URL http://host/live/<user>/<pass>/<id>.ts, else null. */
export function loginFromStreamUrl(url: unknown): Login | null {
    const m = /^(https?:\/\/[^/?#]+)\/live\/([^/?#]+)\/([^/?#]+)\/\d+/i.exec(String(url || ''));
    if (!m) return null;
    try { return { url: m[1]!, username: decodeURIComponent(m[2]!), password: decodeURIComponent(m[3]!) }; } catch { return null; }
}

/** The login from a get.php?username=&password= playlist address, else null. */
function loginFromPlaylistUrl(url: string): Login | null {
    try {
        const u = new URL(url);
        const username = u.searchParams.get('username');
        const password = u.searchParams.get('password');
        return username && password ? { url: u.origin, username, password } : null;
    } catch { return null; }
}

/** The login its playlist's header named, as last saved; null: none, or not its address's any more and the new one names its own (`former`, loginChanged). */
function savedLogin(source: Source): Login | null {
    const saved = getDb().prepare<[number], { m3u_login: string | null }>('SELECT m3u_login FROM provider_accounts WHERE source_id = ?').get(source.id)?.m3u_login;
    if (!saved) return null;
    try {
        const l = JSON.parse(saved);
        const login: Login = { url: l?.url, username: l?.username, password: l?.password };
        return !login.url || !login.username || !login.password || (l.former && loginFromPlaylistUrl(source.url)) ? null : login;
    } catch { return null; }
}

/** How many of a source's channels are looked at for a login: a playlist can begin with lines that are no channel. */
const LOOK_AT = 300;
/** #667: the login in the stream addresses of its stored channels, those of a backup too. Only the first ones: this is asked often. */
function loginInStreams(sourceId: number): Login | null {
    const rows = getDb().prepare<{ id: number; n: number }, { url: string | null }>(`SELECT * FROM (SELECT COALESCE(stream_url, json_extract(data, '$.stream_url')) AS url
            FROM playlist_items INDEXED BY idx_items_source_type WHERE source_id = @id AND type = 'live' ORDER BY rowid LIMIT @n)
        UNION ALL SELECT * FROM (SELECT url_data AS url FROM backup_channels WHERE source_id = @id LIMIT @n)`).all({ id: sourceId, n: LOOK_AT });
    for (const { url } of rows) {
        const login = loginFromStreamUrl(url);
        if (login) return login;
    }
    return null;
}

/**
 * The Xtream login for a source: an xtream source's own; an m3u source's from the
 * playlist header if the last sync saw one, else from its own get.php address, else
 * from its first /live/<u>/<p>/<id> stream URL. null when none can be derived.
 */
export function deriveLogin(source: Source | null | undefined): Login | null {
    if (!source || source.type === 'epg') return null;
    if (source.type === 'xtream') {
        return source.url && source.username && source.password
            ? { url: withScheme(String(source.url)), username: source.username, password: source.password }
            : null;
    }
    return savedLogin(source) ?? loginFromPlaylistUrl(source.url) ?? loginInStreams(source.id);
}

/** The login that goes with a playlist just read, not saved yet: its header line's, else the known one unless that is of the address before.
 * Not that of the stored channels: they are of the playlist before it. */
export function loginOf(source: Source, line: unknown): Login | null {
    const saved = getDb().prepare<[number], { former: number | null }>("SELECT json_extract(m3u_login, '$.former') AS former FROM provider_accounts WHERE source_id = ?").get(source.id);
    return parseCredentialsHeader(line) ?? (saved?.former ? null : savedLogin(source)) ?? loginFromPlaylistUrl(source.url);
}

/**
 * Remember the login a synced M3U's header named (called by the M3U sync). #632: an end date read with another login goes, and so
 * does the login of the address before this one when the new playlist names none.
 */
export function noteM3uHeader(sourceId: number, line: unknown): boolean {
    const login = parseCredentialsHeader(line);
    if (!login) {
        getDb().prepare("UPDATE provider_accounts SET m3u_login = NULL, exp_date = NULL, answered_at = NULL WHERE source_id = ? AND json_extract(m3u_login, '$.former')").run(sourceId);
        return false;
    }
    getDb().prepare(`INSERT INTO provider_accounts (source_id, m3u_login) VALUES (@id, @login)
                     ON CONFLICT(source_id) DO UPDATE SET m3u_login = excluded.m3u_login,
                         exp_date = CASE WHEN json_remove(m3u_login, '$.former') = excluded.m3u_login THEN exp_date END,
                         answered_at = CASE WHEN json_remove(m3u_login, '$.former') = excluded.m3u_login THEN answered_at END`)
        .run({ id: sourceId, login: JSON.stringify(login) });
    rereadValues();
    return true;
}

/**
 * #632: the provider's address or login was changed: what is stored of the old account is not the new one's. Its connection limit
 * stays until the new one is read, and so does the login its playlist named: its channels are still the ones on screen, and which
 * providers are one account (accountKey.mts) goes by it.
 */
export function loginChanged(sourceId: number): void {
    // #667: one known only from the stored channels goes the same way, with them.
    const known = getDb().prepare<[number], { m3u_login: string | null }>('SELECT m3u_login FROM provider_accounts WHERE source_id = ?').get(sourceId)?.m3u_login;
    const login = known ? null : loginInStreams(sourceId);
    if (login) getDb().prepare('INSERT INTO provider_accounts (source_id, m3u_login) VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET m3u_login = excluded.m3u_login').run(sourceId, JSON.stringify(login));
    getDb().prepare("UPDATE provider_accounts SET m3u_login = json_set(m3u_login, '$.former', 1), exp_date = NULL, answered_at = NULL WHERE source_id = ?").run(sourceId);
}
const loginFields = (s: Source): string => JSON.stringify([s.url, s.username, s.password]);
export const sameLogin = (a: Source, b: Source): boolean => loginFields(a) === loginFields(b);

// -------------------------------------------------------------------- read --
/** The provider answered, and refused the login: what is known of the account stands. */
class Refused extends Error {}

const toInt = (v: unknown): number | null => { const n = Number(v); return v !== null && v !== '' && v !== undefined && Number.isFinite(n) ? Math.trunc(n) : null; };

/** The fields of a player_api.php reply that we keep, or throws a plain sentence. */
export function parseAccountReply(body: any) {
    if (Array.isArray(body) && !body.length) throw new Refused('The provider answered with no account for this login');
    const info = body && typeof body === 'object' ? body.user_info : null;
    if (!info || typeof info !== 'object') throw new Error('The provider answered, but not with account information');
    if (info.auth !== undefined && Number(info.auth) === 0) throw new Refused('The provider rejected the login');
    const exp = toInt(info.exp_date);
    return {
        status: info.status == null ? null : String(info.status).slice(0, 40),
        exp_date: exp && exp > 0 ? exp * 1000 : null,   // Xtream sends seconds; null/0 = unlimited
        max_connections: toInt(info.max_connections),
        active_cons: toInt(info.active_cons),
        is_trial: info.is_trial === undefined || info.is_trial === null ? null : ((Number(info.is_trial) ? 1 : 0) as Flag)
    };
}

async function fetchAccount(login: Login, userAgent: string) {
    const url = new URL(`${login.url}/player_api.php`);
    url.searchParams.set('username', login.username);
    url.searchParams.set('password', login.password);
    let response: globalThis.Response;
    try {
        response = await fetch(url, { headers: userAgent ? { 'User-Agent': userAgent } : {}, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
        throw new Error((err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError'
            ? 'The provider did not answer within 10 seconds' : 'Could not connect to the provider');
    }
    if (!response.ok) throw new (response.status === 401 || response.status === 403 ? Refused : Error)(`The provider answered HTTP ${response.status}`);
    let body: unknown;
    try { body = await response.json(); } catch { throw new Error('The provider sent a reply that could not be read'); }
    return parseAccountReply(body);
}

const inflight = new Map<number, Promise<Omit<AccountRow, 'm3u_login'> | null>>();

/**
 * Read one source's account and store it. Resolves the stored row; never rejects for a
 * provider problem (that is recorded as ok = 0 with the last good values kept).
 */
export function refresh(sourceId: number | string): Promise<AccountRow | null> {
    const id = Number(sourceId);
    if (inflight.has(id)) return inflight.get(id)!;
    const job = (async () => {
        let row: AccountRow | null | 'changed';
        do row = await readOnce(id); while (row === 'changed');
        return row;
    })().finally(() => inflight.delete(id));
    inflight.set(id, job);
    return job;
}

/** One read of refresh(). 'changed': the login was changed meanwhile, so what came back is the old account's. */
async function readOnce(id: number): Promise<AccountRow | null | 'changed'> {
    const db: Db = getDb();
    const source = await sources.getById(id);
    if (!source || source.type === 'epg') return null;
    const now = Date.now();
    const login = deriveLogin(source);
    const readAs = login && crypto.createHash('sha256').update(JSON.stringify(login)).digest('hex').slice(0, 16);
    // #667: the playlist names another login than the one its end date was read with: that is the old account's.
    if (readAs) db.prepare('UPDATE provider_accounts SET exp_date = NULL, answered_at = NULL, read_as = NULL WHERE source_id = ? AND read_as <> ?').run(id, readAs);
    try {
        if (!login) throw new Error('No login could be found for this provider (no Xtream address in its playlist)');
        const a = await fetchAccount(login, getUserAgent(await settings.get()));
        const after = await sources.getById(id);
        if (!after) return null; // deleted meanwhile
        if (JSON.stringify(deriveLogin(after)) !== JSON.stringify(login)) return 'changed';
        db.prepare(`INSERT INTO provider_accounts (source_id, status, exp_date, max_connections, active_cons, is_trial, checked_at, ok, error, answered_at, read_as)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)
                    ON CONFLICT(source_id) DO UPDATE SET status = excluded.status, exp_date = excluded.exp_date,
                        max_connections = excluded.max_connections, active_cons = excluded.active_cons,
                        is_trial = excluded.is_trial, checked_at = excluded.checked_at, ok = 1, error = NULL,
                        answered_at = excluded.answered_at, read_as = excluded.read_as`)
            .run(id, a.status, a.exp_date, a.max_connections, a.active_cons, a.is_trial, now, now, readAs);
    } catch (err) {
        const after = await sources.getById(id);
        if (!after) return null;
        if (JSON.stringify(deriveLogin(after)) !== JSON.stringify(login)) return 'changed';
        const message = String(redact((err as Error).message)).slice(0, 200);
        db.prepare(`INSERT INTO provider_accounts (source_id, checked_at, ok, error, answered_at) VALUES (?, ?, 0, ?, ?)
                    ON CONFLICT(source_id) DO UPDATE SET checked_at = excluded.checked_at, ok = 0, error = excluded.error,
                        answered_at = COALESCE(excluded.answered_at, CASE WHEN provider_accounts.ok = 1 THEN provider_accounts.checked_at END, answered_at)`)
            .run(id, now, message, err instanceof Refused ? now : null);
        console.warn(`[Providers] Account check failed for ${source.name}: ${message}`);
    }
    return getAccount(id);
}

/** Refresh every enabled provider, one after another. */
export async function refreshAll() {
    for (const s of await sources.getAll()) {
        if (s.enabled && s.type !== 'epg') {
            try { await refresh(s.id); } catch (err) { console.warn('[Providers] Account refresh failed:', redact((err as Error).message)); }
        }
    }
    // R11: a licence ending within 7 days (or ended) is worth a notification, once per day count.
    try { lazyRequire('./notify.mts').licencesExpiring(reminders(await sources.getAll())); } catch (e) { /* best-effort */ }
}

/** Startup +30 s, then every 6 h. Returns a function that stops both. */
export function startTimers({ delayMs = STARTUP_DELAY_MS, everyMs = REFRESH_MS }: { delayMs?: number; everyMs?: number } = {}): () => void {
    const first = setTimeout(() => { refreshAll().catch(() => {}); }, delayMs);
    const every = setInterval(() => { refreshAll().catch(() => {}); }, everyMs);
    first.unref?.(); every.unref?.();
    return () => { clearTimeout(first); clearInterval(every); };
}

// ------------------------------------------------------------------ stored --

/** The stored row (without the M3U login), or null. */
export function getAccount(sourceId: number | string): AccountRow | null {
    const row = (getDb() as Db).prepare<[number], AccountRow & { m3u_login: string | null; read_as: string | null }>('SELECT * FROM provider_accounts WHERE source_id = ?').get(Number(sourceId));
    if (!row) return null;
    const { m3u_login, read_as, ...rest } = row;
    return rest;
}

/** What GET /api/sources/:id/account returns: the stored info and the effective values. */
export function describe(source: Source, now = Date.now()) {
    const account = getAccount(source.id);
    const info = expiryInfo(source, account);
    return {
        account: account && account.checked_at ? {
            status: account.status,
            expiresAt: account.exp_date,
            maxConnections: account.max_connections,
            activeCons: account.active_cons,
            isTrial: account.is_trial === null ? null : account.is_trial === 1,
            checkedAt: account.checked_at,
            ok: account.ok === 1,
            error: account.error
        } : null,
        effective: {
            expiresAt: info.at,
            expirySource: info.from,
            limit: effectiveLimit(source, account),
            expired: isExpired(source, account, now)
        }
    };
}

/** [{ id, name, expiresAt, daysLeft }] for enabled providers ending within 7 days, or already ended. */
export function reminders(allSources: Source[], now = Date.now()): Reminder[] {
    const out: Reminder[] = [];
    for (const s of allSources) {
        if (!s.enabled || s.type === 'epg') continue;
        const at = effectiveExpiry(s, getAccount(s.id));
        if (at === null || at - now > REMINDER_DAYS * DAY_MS) continue;
        out.push({ id: s.id, name: s.name, expiresAt: at, daysLeft: Math.ceil((at - now) / DAY_MS) || 0 });
    }
    return out.sort((a, b) => a.expiresAt - b.expiresAt);
}

export function remove(sourceId: number | string): void {
    getDb().prepare('DELETE FROM provider_accounts WHERE source_id = ?').run(Number(sourceId));
}
