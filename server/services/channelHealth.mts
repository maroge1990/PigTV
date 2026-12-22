/**
 * Channel health (0133, roadmap S4.1, docs/CLIENT-CONTRACT.md C-G).
 *
 * One row per start attempt in `channel_health`, keyed by the channel's
 * identity (source + stable_id, else item_id - the favourites' and channel
 * numbers' key), so a provider reorder does not scatter a channel's history.
 *
 * Where attempts come from:
 *   - the resolve route (routes/playback.mts): a resolve that answered is an
 *     ok attempt; one that failed is a failed attempt with its reason category
 *     (a 409 "someone else is watching" is not an attempt at all);
 *   - the client's events, mapped to the attempt through the owner that made
 *     it (the same owner -> last resolve mapping the status page uses, 0124:
 *     client events carry no session id or channel). A `play-start` fills in
 *     the attempt's first-picture time; a `media-error` or `start-timeout`
 *     BEFORE any play-start turns the attempt into a failed start (`player`).
 *     A media error after the picture started is a stall, not a failed start.
 *     A `play-end` (0142) stores the attempt's watched time and stall count.
 *
 * `health` for a channel, over the last 7 days:
 *   flaky  failed starts >= 2, or failures > 30% with at least 3 attempts,
 *          or (0142) >= 3 stalls per hour watched over at least 20 minutes
 *   ok     any attempt, and not flaky
 *   null   no attempts
 * #348: an ok start counts as an attempt only once its play-end says it was watched for
 * JUDGED_SEC (the blank check's 20 s): a shorter or unreported play is too short to judge, so it is
 * neither ok nor a failure. A failure counts however short.
 * #348: for the sport ranking only (applyHealth's `blank` option), a channel whose latest judged
 * attempt in the last 6 hours was a blank picture or the provider's placeholder reads 'blank'.
 * C-G's rows never carry it.
 * Rows are kept 30 days and pruned daily (startPruneTimer, from index.js).
 * library_rev is bumped only when a channel's health *changes*, so a cached
 * guide learns about a new warning dot without every play invalidating it.
 */
import { getDb } from '../db/sqlite.mts';
import { bareChannelId } from './channelIds.mts';
import { bumpLibraryRev } from './libraryRev.mts';

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 7 * DAY_MS;
const KEEP_MS = 30 * DAY_MS;
const FLAKY_FAILURES = 2;
const FLAKY_RATE = 0.3;
const FLAKY_MIN_ATTEMPTS = 3;
// 0142: stalls make a channel flaky only over enough watching to mean something.
const FLAKY_STALLS_PER_HOUR = 3;
const FLAKY_MIN_WATCH_SEC = 20 * 60;
// #348: an ok start is judged once watched this long. Mirrors transcodeSession.BLANK_CHECK_SEC (not
// required here: this module also runs in the sport build's worker): before it, a placeholder looks ok.
const JUDGED_SEC = 20;
// The attempts that count: every failure, and every ok start watched for JUDGED_SEC.
const JUDGED_ATTEMPTS = `COALESCE(SUM(ok = 0 OR COALESCE(watched_sec, 0) >= ${JUDGED_SEC}), 0)`;
const JUDGED = `(ok = 0 OR COALESCE(watched_sec, 0) >= ${JUDGED_SEC})`;
// #348: how long a blank or placeholder picture keeps a channel at the back of the sport ranking.
const BLANK_RECENT_MS = 6 * 60 * 60 * 1000;
const BLANK_REASONS = new Set(['blank', 'placeholder']);
// Ranking: stalls per hour with the hours floored at 30 minutes, so one stall
// in a 10-second play counts as 2/hour, not 360/hour.
const RANK_MIN_WATCH_SEC = 30 * 60;
// A client event older than this after its resolve is not about that start.
const PENDING_MS = 5 * 60 * 1000;
const MAX_PENDING = 200;
// A play-end longer after its resolve than this is not matched to it.
const ENDED_MS = 24 * 60 * 60 * 1000;

// Aggregates over the window, reused for a short while: a guide load asks for
// many pages in a row. Dropped whenever an attempt is written.
const CACHE_MS = 60 * 1000;
interface Counts { attempts: number; failures: number; stalls: number; watched: number; blank?: boolean }
let cache: { builtAt: number; counts: Map<string, Counts> } | null = null;

// owner -> { rowId, at, started }
type Owner = string | null | undefined;
type SourceId = number | string | null | undefined;
interface Channel { sourceId: number; key: string; name: string | null }
type KeyRow = { source_id: number; channel_key: string };
/** A failed or successful start, as the resolve route reports it. */
export interface ResolveOutcome {
    sourceId?: SourceId; channelId?: SourceId; ok: boolean; reason?: unknown; category?: string | null; owner?: Owner;
    providerId?: number | string | null | undefined; identity?: { sourceId?: SourceId; key?: SourceId; name?: string | null | undefined } | null | undefined; now?: number;
}

const pending = new Map<string, { rowId: number; at: number; started: boolean }>();

/** The reason category stored with a failure, from the client-safe resolve error (C-B wording). */
function reasonCategory(message: unknown): string {
    const m = String(message || '');
    if (m.startsWith('The provider refused this channel')) return 'refused';
    if (m.startsWith('The provider did not respond')) return 'no-response';
    if (m.startsWith('This channel is not available')) return 'unavailable';
    return 'error';
}

/** Health from counts; exported for the tests' threshold table. */
function classify(attempts: number, failures: number, stalls = 0, watchedSec = 0): 'ok' | 'flaky' | null {
    if (!attempts) return null;
    if (failures >= FLAKY_FAILURES) return 'flaky';
    if (attempts >= FLAKY_MIN_ATTEMPTS && failures / attempts > FLAKY_RATE) return 'flaky';
    if (watchedSec >= FLAKY_MIN_WATCH_SEC && stalls / (watchedSec / 3600) >= FLAKY_STALLS_PER_HOUR) return 'flaky';
    return 'ok';
}
const classifyCounts = (c: Counts) => classify(c.attempts, c.failures, c.stalls, c.watched);

/** The identity (and current name) of a channel a client named by source + (bare or composite) id. */
function channelFor(sourceId: SourceId, channelId: SourceId): Channel | null {
    if (sourceId === undefined || sourceId === null || channelId === undefined || channelId === null) return null;
    const stripped = bareChannelId(channelId);
    const row = getDb().prepare<[number, string], KeyRow & { name: string | null }>(`
        SELECT source_id, name, COALESCE(stable_id, item_id) AS channel_key FROM playlist_items
        WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
    `).get(parseInt(sourceId as string, 10), stripped);
    return row ? { sourceId: row.source_id, key: row.channel_key, name: row.name } : null;
}

function countsFor(sourceId: number, key: string, now: number): Counts {
    const c = getDb().prepare<[number, string, number], Counts>(`
        SELECT ${JUDGED_ATTEMPTS} AS attempts, COALESCE(SUM(ok = 0), 0) AS failures,
               COALESCE(SUM(stalls), 0) AS stalls, COALESCE(SUM(watched_sec), 0) AS watched
        FROM channel_health WHERE source_id = ? AND channel_key = ? AND at >= ?
    `).get(sourceId, key, now - WINDOW_MS)!;
    // #348: whether the latest judged attempt of the last 6 h was blank, so that change moves library_rev too.
    const last = getDb().prepare<[number, string, number], { reason: string | null }>(`
        SELECT reason FROM channel_health WHERE source_id = ? AND channel_key = ? AND at >= ? AND ${JUDGED}
        ORDER BY at DESC, id DESC LIMIT 1
    `).get(sourceId, key, now - BLANK_RECENT_MS);
    c.blank = !!last && BLANK_REASONS.has(last.reason!);
    return c;
}

/** Write an attempt, and bump library_rev if it changed the channel's health. */
function writeAttempt(channel: Channel, { ok, reason = null, firstPictureSec = null, providerId = null, now = Date.now() }: {
    ok: boolean; reason?: string | null; firstPictureSec?: number | null; providerId?: number | string | null | undefined; now?: number;
}): number {
    const db = getDb();
    const before = countsFor(channel.sourceId, channel.key, now);
    const info = db.prepare(`
        INSERT INTO channel_health (source_id, channel_key, name, at, ok, first_picture_sec, reason, provider_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(channel.sourceId, channel.key, channel.name || null, now, ok ? 1 : 0, firstPictureSec, ok ? null : reason,
        Number.isInteger(Number(providerId)) && providerId !== null ? Number(providerId) : null);
    afterChange(channel.sourceId, channel.key, before, now);
    return Number(info.lastInsertRowid);
}

function afterChange(sourceId: number, key: string, before: Counts, now: number): void {
    cache = null;
    const after = countsFor(sourceId, key, now);
    if (classifyCounts(before) !== classifyCounts(after) || before.blank !== after.blank) {
        try { bumpLibraryRev(); } catch { /* the dot shows on the next guide change instead */ }
    }
}

/**
 * The resolve route's outcome for a channel. Returns the row id, or null when
 * the channel is not in the playlist (nothing to key it on). Never throws:
 * health is a diagnostic and must not be the reason a play fails.
 */
function recordResolve({ sourceId, channelId, ok, reason, category = null, owner, providerId = null, identity = null, now = Date.now() }: ResolveOutcome): number | null {
    try {
        // #348 (Codex): `identity` ({ sourceId, key, name }) is the channel as the play planned it; its position may since
        // have been given to another station by a sync.
        const channel = identity && identity.key != null && identity.sourceId != null
            ? { sourceId: Number(identity.sourceId), key: String(identity.key), name: identity.name || null }
            : channelFor(sourceId, channelId);
        if (!channel) return null;
        // 0174: always the primary channel's row; provider_id says which provider served
        // (or last failed) it - a play that failed over to a backup is an ok start.
        // Codex (#348): `category` names the cause when the client's text cannot ('placeholder': C-B's "not available
        // right now" is also other causes), so the sport ranking sees a resolve-time placeholder.
        const rowId = writeAttempt(channel, { ok, reason: ok ? null : (category || reasonCategory(reason)), providerId, now });
        if (owner) {
            pending.delete(owner);
            if (ok) pending.set(owner, { rowId, at: now, started: false });
            while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value!);
        }
        return rowId;
    } catch (e: any) {
        console.warn('[Health] Could not record a start:', e.message);
        return null;
    }
}

function pendingFor(owner: Owner, now: number) {
    const p = owner ? pending.get(owner) : null;
    if (!p || now - p.at > PENDING_MS) return null;
    return p;
}

/** A client's play-start: the attempt got a picture after `firstPictureSec`. */
function clientStarted(owner: Owner, firstPictureSec: unknown, now = Date.now()): boolean {
    try {
        const p = pendingFor(owner, now);
        if (!p || p.started) return false;
        p.started = true;
        const sec = typeof firstPictureSec === 'number' && Number.isFinite(firstPictureSec) && firstPictureSec >= 0 ? firstPictureSec : null;
        if (sec !== null) getDb().prepare('UPDATE channel_health SET first_picture_sec = ? WHERE id = ?').run(sec, p.rowId);
        cache = null;
        return true;
    } catch (e) {
        return false;
    }
}

/** A client's media-error / start-timeout: a failed start only if nothing had played yet. */
function clientFailed(owner: Owner, now = Date.now()): boolean {
    try {
        const p = pendingFor(owner, now);
        if (!p || p.started) return false;
        pending.delete(owner!);
        const db = getDb();
        const row = db.prepare<[number], KeyRow & { ok: number }>('SELECT source_id, channel_key, ok FROM channel_health WHERE id = ?').get(p.rowId);
        if (!row || !row.ok) return false;
        const before = countsFor(row.source_id, row.channel_key, now);
        db.prepare(`UPDATE channel_health SET ok = 0, reason = 'player' WHERE id = ?`).run(p.rowId);
        afterChange(row.source_id, row.channel_key, before, now);
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * 0191: the server found the owner's last started play blank (transcodeSession.checkPicture):
 * a black or still placeholder, not the channel. The attempt becomes a failure with reason
 * 'blank' even though it "played". The pending entry stays, so play-end still lands on it.
 */
function sessionBlank(owner: Owner, now = Date.now(), reason: string = 'blank'): boolean {
    try {
        const p = owner ? pending.get(owner) : null;
        if (!p || now - p.at > ENDED_MS) return false;
        const db = getDb();
        const row = db.prepare<[number], KeyRow>('SELECT source_id, channel_key FROM channel_health WHERE id = ?').get(p.rowId);
        if (!row) return false;
        const before = countsFor(row.source_id, row.channel_key, now);
        // #332: 'placeholder' when the feed was the provider's placeholder (ended), else 'blank'.
        db.prepare('UPDATE channel_health SET ok = 0, reason = ? WHERE id = ?').run(reason === 'placeholder' ? 'placeholder' : 'blank', p.rowId);
        afterChange(row.source_id, row.channel_key, before, now);
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * A client's play-end (0142): how long the owner's last started attempt was
 * watched and how often it stalled. Matched like the other client events
 * (owner -> last resolve), once per attempt.
 */
function clientEnded(owner: Owner, watchedSec: unknown, stalls: unknown, now = Date.now()): boolean {
    try {
        const p = owner ? pending.get(owner) : null;
        if (!p || now - p.at > ENDED_MS) return false;
        pending.delete(owner!);
        const watched = typeof watchedSec === 'number' && Number.isFinite(watchedSec) && watchedSec >= 0 ? Math.min(watchedSec, 86400) : null;
        const count = typeof stalls === 'number' && Number.isFinite(stalls) && stalls >= 0 ? Math.min(Math.round(stalls), 10000) : null;
        if (watched === null && count === null) return false;
        const db = getDb();
        const row = db.prepare<[number], KeyRow>('SELECT source_id, channel_key FROM channel_health WHERE id = ?').get(p.rowId);
        if (!row) return false;
        const before = countsFor(row.source_id, row.channel_key, now);
        db.prepare('UPDATE channel_health SET watched_sec = ?, stalls = ? WHERE id = ?').run(watched, count, p.rowId);
        afterChange(row.source_id, row.channel_key, before, now);
        return true;
    } catch (e) {
        return false;
    }
}

/** Map "sourceId:channelKey" -> { attempts, failures, stalls, watched } over the window. */
function windowCounts(now = Date.now()): Map<string, Counts> {
    if (cache && now - cache.builtAt < CACHE_MS && now >= cache.builtAt) return cache.counts;
    const counts = new Map<string, Counts>();
    const rows = getDb().prepare<[number], KeyRow & Counts>(`
        SELECT source_id, channel_key, ${JUDGED_ATTEMPTS} AS attempts, COALESCE(SUM(ok = 0), 0) AS failures,
               COALESCE(SUM(stalls), 0) AS stalls, COALESCE(SUM(watched_sec), 0) AS watched
        FROM channel_health WHERE at >= ? GROUP BY source_id, channel_key
    `).all(now - WINDOW_MS);
    for (const r of rows) counts.set(`${r.source_id}:${r.channel_key}`, { attempts: r.attempts, failures: r.failures, stalls: r.stalls, watched: r.watched });
    // #348: the latest judged attempt of the last 6 h per channel; a blank or placeholder one marks the channel.
    const latest = new Map<string, string | null>();
    for (const r of getDb().prepare<[number], KeyRow & { reason: string | null }>(`SELECT source_id, channel_key, reason FROM channel_health WHERE at >= ? AND ${JUDGED} ORDER BY at, id`)
        .all(now - BLANK_RECENT_MS)) latest.set(`${r.source_id}:${r.channel_key}`, r.reason);
    for (const [k, reason] of latest) if (BLANK_REASONS.has(reason!) && counts.has(k)) counts.get(k)!.blank = true;
    cache = { builtAt: now, counts };
    return counts;
}

/**
 * Give each library row its `health`. A row needs `sourceId` and the identity
 * the SQL key uses (`stableId`, else `id`). With `blank` (#348, the sport ranking
 * only; never C-G's rows) a channel whose latest judged attempt of the last 6 h
 * was a blank or placeholder picture reads 'blank'.
 */
function applyHealth<R extends { sourceId?: unknown; stableId?: unknown; id?: unknown; health?: string | null }>(rows: R[], now = Date.now(), { blank = false }: { blank?: boolean } = {}): R[] {
    let counts: Map<string, Counts>;
    try { counts = windowCounts(now); } catch (e) { counts = new Map(); }
    for (const r of rows) {
        const c = counts.get(`${r.sourceId}:${r.stableId || r.id}`);
        r.health = c ? (blank && c.blank ? 'blank' : classifyCounts(c)) : null;
    }
    return rows;
}

/**
 * The status page's "Least reliable channels" (0133; stalls since 0142): every
 * channel with a failed start or a stall in the window, ranked by
 * failed starts + stalls per hour watched (hours floored at 30 minutes).
 */
interface AttemptRow extends KeyRow {
    name: string | null; ok: number; reason: string | null; first_picture_sec: number | null; stalls: number | null; watched_sec: number | null; at: number;
}
interface Tally {
    name: string | null; attempts: number; judged: number; failures: number; stalls: number; watched: number; pictures: number[]; blank: boolean; placeholder: boolean;
}
function leastReliable({ limit = 10, now = Date.now() }: { limit?: number; now?: number } = {}) {
    const rows = getDb().prepare<[number], AttemptRow>(`
        SELECT source_id, channel_key, name, ok, reason, first_picture_sec, stalls, watched_sec, at FROM channel_health
        WHERE at >= ? ORDER BY at ASC
    `).all(now - WINDOW_MS);
    const byKey = new Map<string, Tally>();
    for (const r of rows) {
        const k = `${r.source_id}:${r.channel_key}`;
        const e = byKey.get(k) || { name: null, attempts: 0, judged: 0, failures: 0, stalls: 0, watched: 0, pictures: [], blank: false, placeholder: false };
        e.name = r.name || e.name; // the latest name wins
        e.blank = r.reason === 'blank'; // 0191: whether the latest attempt was a blank picture
        e.placeholder = r.reason === 'placeholder'; // #332: or the provider's placeholder
        e.attempts++;
        if (!r.ok || (r.watched_sec || 0) >= JUDGED_SEC) e.judged++; // #348: as countsFor
        if (!r.ok) e.failures++;
        e.stalls += r.stalls || 0;
        e.watched += r.watched_sec || 0;
        if (r.first_picture_sec !== null) e.pictures.push(r.first_picture_sec);
        byKey.set(k, e);
    }
    const median = (xs: number[]) => {
        if (!xs.length) return null;
        const s = xs.slice().sort((a, b) => a - b);
        const mid = Math.floor(s.length / 2);
        return Math.round((s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2) * 10) / 10;
    };
    const round1 = (x: number) => Math.round(x * 10) / 10;
    return [...byKey.values()]
        .filter(e => e.failures > 0 || e.stalls > 0)
        .map(e => ({
            name: e.name || 'unknown',
            attempts: e.attempts,
            failures: e.failures,
            stalls: e.stalls,
            watchedMin: round1(e.watched / 60),
            stallsPerHour: e.watched > 0 ? round1(e.stalls / (e.watched / 3600)) : null,
            medianFirstPictureSec: median(e.pictures),
            health: classify(e.judged, e.failures, e.stalls, e.watched),
            blank: e.blank,
            placeholder: e.placeholder,
            score: round1(e.failures + e.stalls / (Math.max(e.watched, RANK_MIN_WATCH_SEC) / 3600))
        }))
        .sort((a, b) => b.score - a.score
            || b.failures - a.failures
            || a.name.localeCompare(b.name))
        .slice(0, limit);
}

/** Delete attempts older than 30 days. Returns how many went. */
function prune(now = Date.now()): number {
    const n = getDb().prepare('DELETE FROM channel_health WHERE at < ?').run(now - KEEP_MS).changes;
    if (n) cache = null;
    return n;
}

let pruneTimer: NodeJS.Timeout | null = null;
/** Prune now and then once a day (index.js, at startup). */
function startPruneTimer(): void {
    const run = () => {
        try {
            const n = prune();
            if (n) console.log(`[Health] Pruned ${n} start record(s) older than 30 days`);
        } catch (e: any) {
            console.warn('[Health] Prune failed:', e.message);
        }
    };
    run();
    clearInterval(pruneTimer!);
    pruneTimer = setInterval(run, DAY_MS);
    pruneTimer.unref?.();
}

function reset(): void {
    pending.clear();
    cache = null;
}

export {
    recordResolve, clientStarted, clientFailed, clientEnded, sessionBlank, applyHealth, leastReliable, prune, startPruneTimer,
    classify, reasonCategory, reset,
    WINDOW_MS, KEEP_MS, JUDGED_SEC
};
