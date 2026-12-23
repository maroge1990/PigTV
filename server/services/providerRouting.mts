/**
 * Which provider a play goes to (0174, multi-provider brief 2.6).
 *
 * A channel is always the primary's (its guide, its identity); what can change is
 * where its stream comes from. candidatesFor() lists, in order:
 *   1. the primary channel itself - unless the primary is down (the breaker below),
 *      expired, or this channel is quarantined on it;
 *   2. its sibling, the primary's own "(Backup)" feed of the same channel (D5) - only
 *      when the primary is not down (a whole provider down takes its siblings with it);
 *   2b. one same-provider copy (#332: another listing of the channel with the same normalised
 *      name and no different guide id, channelCopies.copiesOf), on the same terms as a sibling;
 *   3. each enabled backup with a usable link (channelLinks.usableLinks: rank 1,
 *      auto/approved/manual), in priority order, skipping expired and down providers and
 *      quarantined links.
 * When everything is skipped the primary is tried anyway, as it always was: with no
 * backup configured the list is the primary alone and nothing changes. A recording asks
 * for `keepTrying` instead (#288): then every skipped candidate is tried, the one that failed
 * longest ago first, so its retries go round the providers.
 *
 * The route (routes/playback.mts) walks the list: admission, start, and on a failure for
 * a provider reason, note it here and try the next. P7 (recordings) uses the same list.
 *
 * Breaker, per provider, in memory: provider-reason failures on >= 2 distinct channels
 * within 5 min -> `down` (skipped). After a cooldown (3 min, doubling to 15 min) it is
 * `half-open`: plays try it again; a success -> `up` (cooldown reset), a failure -> `down`.
 * One log line per state change, with the provider's name.
 *
 * Quarantine, per provider + channel, 10 min: set when a start fails there for a provider
 * reason, and when a session on it that had played ends unrequested with a provider
 * reason (transcodeSession 'lost': ffmpeg's exit, or the stall watchdog). That is what
 * makes the player's own single re-resolve land on the next provider.
 *
 * Stream URLs carry the provider's login: they are handed to playbackStrategy and
 * nowhere else - never logged, never returned. Logs name providers by name.
 */
import * as db from '../db.mts';
import { getDb } from '../db/sqlite.mts';
import * as xtreamApi from './xtreamApi.mts';
import * as providerAccounts from './providerAccounts.mts';
import * as channelCopies from './channelCopies.mts';
import * as channelLinks from './channelLinks.mts';
import { isStreamUrl } from './streamUrl.mts';
import { MESSAGES as FAILURE_TEXT } from './playbackErrors.mts';
import { bareChannelId } from './channelIds.mts';
import * as notify from './notify.mts';
import * as coordinator from './streamCoordinator.mts';
import * as ingest from './ingest.mts';
import type { Settings, Source } from '../db.mts';
import type { Login } from './providerAccounts.mts';
import type { Owner, ProviderId } from './streamCoordinator.mts';
import type { TranscodeSession } from './transcodeSession.mts';

export type ChannelKey = string | null | undefined;
export type ChannelId = string | number;
/** One place a channel can be played from. `url` carries the provider's login: never logged. */
export interface Candidate {
    providerId: number; providerName: string; role: 'primary' | 'backup'; via: 'primary' | 'sibling' | 'backup' | 'copy';
    url: string; channelKey: string; channelName: string | null;
    /** #567: a way found while the channel's own provider doesn't list it (linkedWays). */ unlisted?: boolean;
}
/** What the breaker and the holds read of a candidate. */
type Held = { providerId: ProviderId; channelKey: ChannelKey };
/** The channel a play is of, as its caller named it. */
export interface ChannelRef { sourceId?: number | string | null | undefined; channelId?: ChannelId | null | undefined }
interface Breaker { state: 'up' | 'down' | 'half-open'; failures: { channel: string; at: number }[]; cooldownMs: number; until: number; lastFailedAt?: number }
interface ItemRow { item_id: string; stream_url: string | null; data: string | null }
type UnresolvedKind = 'source' | 'channel' | 'url';

const MINUTE = 60 * 1000;
const BREAKER_WINDOW_MS = 5 * MINUTE;
const BREAKER_CHANNELS = 2;
const COOLDOWN_MS = 3 * MINUTE;
const COOLDOWN_CAP_MS = 15 * MINUTE;
const QUARANTINE_MS = 10 * MINUTE;
// #324 (Opus): a (provider, channel) found repeating the same clip is not somewhere to go for this long, so two
// looping providers of one channel never hand the play back and forth.
const REPEATING_MS = 60 * MINUTE;
const repeating = new Map<string, number>(); // qKey -> until
// #332: a (provider, channel) found sending the provider's placeholder (ingest.mts, feedPlaceholder.mts) is quarantined this
// long, shorter than a failure's: the slate often comes and goes. Never counted toward the provider's breaker.
const PLACEHOLDER_MS = 3 * MINUTE;
const placeholders = new Map<string, number>(); // qKey -> until

// The resolve's own budget when there is somewhere to fail over to: the Apple
// client's request timeout is 35 s. A candidate is not started with less than
// MIN_START_MS left, and one that is not the last must be done NEXT_RESERVE_MS
// before the deadline, so the next still has time for a cold start (7-10 s).
const DEADLINE_MS = 30 * 1000;
const MIN_START_MS = 8 * 1000;
const NEXT_RESERVE_MS = 12 * 1000;
// The refused-connection retries of a candidate that is not the last (the last
// keeps 0143's two, 1.5 s + 3 s).
const EARLY_RETRY_DELAYS_MS = [1000];

const breakers = new Map<number, Breaker>();   // providerId -> { state, failures: [{ channel, at }], cooldownMs, until }
const quarantined = new Map<string, number>(); // `${providerId}|${channelKey}` -> until (ms)
const badUntil = new Map<string, number>(); // #558: the same key -> until when it is held for what it sent (a loop, a placeholder, a blank picture)
const quarantinedAt = new Map<string, number>(); // #288 (Opus M2): the same key -> when it was last quarantined (it last failed)

// ------------------------------------------------------------------ providers --

// I-4 (#273): the map is built once per source list (db.sources.listParsed, frozen, dropped on every
// source write) and shared: read only, nobody may .set on it.
let mapFrom: Source[] | null = null;
let mapBuilt: Map<number, Source> | null = null;

/** Every stream source (not EPG), with its role filled in, by id. Current after every source write. */
function providerMap(): Map<number, Source> {
    let list: Source[];
    try { list = db.sources.listParsed(); } catch { return new Map(); /* no database: nothing to fail over to */ }
    if (mapFrom === list) return mapBuilt!;
    const map = new Map<number, Source>();
    for (const s of list) if (s && s.type !== 'epg') map.set(Number(s.id), s);
    mapFrom = list;
    mapBuilt = map;
    return map;
}

function providerName(id: ProviderId, map = providerMap()): string {
    const s = map.get(Number(id));
    return s ? String(s.name || `Provider ${id}`) : `Provider ${id}`;
}

function isExpired(source: Pick<Source, 'id'>): boolean {
    try { return providerAccounts.isExpired(source, providerAccounts.getAccount(source.id)); } catch { return false; }
}

// -------------------------------------------------------------------- breaker --

function breakerOf(id: ProviderId): Breaker {
    const key = Number(id);
    let b = breakers.get(key);
    if (!b) {
        b = { state: 'up', failures: [], cooldownMs: COOLDOWN_MS, until: 0 };
        breakers.set(key, b);
    }
    return b;
}

/** 'up' | 'down' | 'half-open'. A down provider whose cooldown has passed becomes half-open here. */
function providerState(id: ProviderId, now = Date.now()): Breaker['state'] {
    const b = breakers.get(Number(id));
    if (!b) return 'up';
    if (b.state === 'down' && now >= b.until) {
        b.state = 'half-open';
        console.log(`[Providers] ${providerName(id)} is half-open: the next play tries it again`);
    }
    return b.state;
}

function trip(id: ProviderId, b: Breaker, cooldownMs: number, why: string, now: number): void {
    b.state = 'down';
    b.cooldownMs = cooldownMs;
    b.until = now + cooldownMs;
    console.warn(`[Providers] ${providerName(id)} is down (${why}); skipped for ${Math.round(cooldownMs / MINUTE)} min`);
    try { notify.providerDown(providerName(id), why); } catch (e) { /* best-effort (R11) */ }
}

/**
 * A provider-reason failure of `channel` (the primary identity it was played for) on
 * provider `id`. Returns the provider's state afterwards.
 */
function noteProviderFailure(id: ProviderId, channel: unknown, now = Date.now()): Breaker['state'] {
    if (id === null || id === undefined) return 'up';
    const state = providerState(id, now);
    const b = breakerOf(id);
    b.failures = b.failures.filter(f => now - f.at < BREAKER_WINDOW_MS);
    b.failures.push({ channel: String(channel), at: now });
    b.lastFailedAt = now; // #288 (Opus M2): a recording's rotation orders a down provider by this, not by its cooldown
    if (state === 'half-open') {
        trip(id, b, Math.min(b.cooldownMs * 2, COOLDOWN_CAP_MS), 'failed again after its cooldown', now);
    } else if (state === 'up') {
        const distinct = new Set(b.failures.map(f => f.channel)).size;
        if (distinct >= BREAKER_CHANNELS) trip(id, b, COOLDOWN_MS, `failures on ${distinct} channels within ${BREAKER_WINDOW_MS / MINUTE} min`, now);
    }
    return b.state;
}

/** A start that played on provider `id`: a half-open (or down) provider is up again. */
function noteProviderSuccess(id: ProviderId): void {
    if (id === null || id === undefined) return;
    const b = breakers.get(Number(id));
    if (!b || b.state === 'up') return;
    b.state = 'up';
    b.cooldownMs = COOLDOWN_MS;
    b.until = 0;
    b.failures = [];
    console.log(`[Providers] ${providerName(id)} is up again`);
}

// ----------------------------------------------------------------- quarantine --

const qKey = (id: ProviderId, channelKey: ChannelKey): string => `${Number(id)}|${String(channelKey)}`;

/** Hold this (provider, channel) back for `ms` (QUARANTINE_MS by default) for what it sent; a longer hold already running is kept (#332). */
function quarantine(id: ProviderId, channelKey: ChannelKey, now = Date.now(), ms = QUARANTINE_MS): void {
    noteDropped(id, channelKey, now, ms);
    const k = qKey(id, channelKey);
    badUntil.set(k, Math.max(now + ms, badUntil.get(k) || 0));
}

/** The same, for a connection lost or refused: what it sent was right, so a waiting recording may try it again sooner (#558). */
function noteDropped(id: ProviderId, channelKey: ChannelKey, now = Date.now(), ms = QUARANTINE_MS): void {
    if (id === null || id === undefined || channelKey === null || channelKey === undefined) return;
    const k = qKey(id, channelKey);
    quarantined.set(k, Math.max(now + ms, quarantined.get(k) || 0));
    quarantinedAt.set(k, now);
}

/** #558: is what holds this candidate back only a connection lost or refused, never what it sent? */
function onlyDropped({ providerId, channelKey }: Held, now = Date.now()): boolean {
    return !((badUntil.get(qKey(providerId, channelKey)) || 0) > now) && !isRepeating(providerId, channelKey, now) && !isPlaceholder(providerId, channelKey, now);
}

/** #332: this provider's feed of this channel is the provider's placeholder: quarantined PLACEHOLDER_MS, no breaker count. */
function notePlaceholder(providerId: ProviderId, channelKey: ChannelKey, now = Date.now()): void {
    if (providerId === null || providerId === undefined || channelKey === null || channelKey === undefined) return;
    placeholders.set(qKey(providerId, channelKey), now + PLACEHOLDER_MS);
    quarantine(providerId, channelKey, now, PLACEHOLDER_MS);
}

/** #332: was this feed found sending the placeholder in the last PLACEHOLDER_MS? */
function isPlaceholder(providerId: ProviderId, channelKey: ChannelKey, now = Date.now()): boolean {
    const k = qKey(providerId, channelKey);
    const until = placeholders.get(k);
    if (until === undefined) return false;
    if (until > now) return true;
    placeholders.delete(k);
    return false;
}

function isQuarantined(id: ProviderId, channelKey: ChannelKey, now = Date.now()): boolean {
    const k = qKey(id, channelKey);
    const until = quarantined.get(k);
    if (!until) return false;
    if (now >= until) { quarantined.delete(k); quarantinedAt.delete(k); return false; }
    return true;
}

/**
 * A candidate failed for a provider reason: quarantine it (its provider + its own
 * channel) and count it toward the provider's breaker (keyed by the primary identity,
 * so a channel failing on its primary feed and its sibling is still one channel).
 */
function noteFailure(candidate: Held | null | undefined, primaryKey?: ChannelKey, now = Date.now()): void {
    if (!candidate || candidate.providerId === null || candidate.providerId === undefined) return;
    noteDropped(candidate.providerId, candidate.channelKey, now);
    noteProviderFailure(candidate.providerId, primaryKey ?? candidate.channelKey, now);
}

function noteSuccess(candidate: Pick<Held, 'providerId'> | null | undefined): void {
    if (candidate) noteProviderSuccess(candidate.providerId);
}

/** An error thrown by playbackStrategy.resolve that another provider might not have. */
function isProviderFailure(err: any): boolean {
    return !!err && err.providerReason === true;
}

/**
 * #324: another feed of the channel `channelRef` ({ sourceId, channelId }) that could take over from the shared
 * feed `ingestKey` now, or null: a candidate of the channel's plan (so not quarantined, not on a provider that is
 * down) that is a different feed and that the coordinator would admit for every one of `owners` (else `owner`)
 * without disturbing anybody (a
 * free connection, a standby or other abandoned stream, the viewer's own stream, or a live ingest to join), and
 * that `usable(candidate)` accepts (what the readers of the looping feed would really switch to), and that was not
 * itself found repeating in the last hour (noteRepeating).
 */
/** #324: this provider's feed of this channel was found repeating the same clip (remembered REPEATING_MS). */
function noteRepeating(providerId: ProviderId, channelKey: ChannelKey, now = Date.now()): void {
    if (providerId === null || providerId === undefined) return;
    repeating.set(qKey(providerId, channelKey), now + REPEATING_MS);
}

function isRepeating(providerId: ProviderId, channelKey: ChannelKey, now = Date.now()): boolean {
    const k = qKey(providerId, channelKey);
    const until = repeating.get(k);
    if (until === undefined) return false;
    if (until > now) return true;
    repeating.delete(k);
    return false;
}

/**
 * A start on this candidate failed for a provider reason. Counted toward the breaker (noteFailure), except when the
 * channel's feed there was just found repeating the same clip (#324, Opus): a start in flight on that feed fails as
 * it is ended, and a loop is the channel's alone - quarantined only.
 */
function noteStartFailure(candidate: Held | null | undefined, primaryKey?: ChannelKey): void {
    if (!candidate) return;
    if (isRepeating(candidate.providerId, candidate.channelKey)) quarantine(candidate.providerId, candidate.channelKey);
    // #332: the placeholder is the channel's alone too, and already held back for PLACEHOLDER_MS (notePlaceholder).
    else if (isPlaceholder(candidate.providerId, candidate.channelKey)) return;
    else noteFailure(candidate, primaryKey);
}

async function otherFeedFor({ channelRef, ingestKey, owner = null, owners = null, usable = null }: {
    channelRef?: ChannelRef | null | undefined; ingestKey: string; owner?: Owner; owners?: Owner[] | null; usable?: ((candidate: Candidate) => boolean) | null;
}, settings: Partial<Settings> = {}): Promise<Candidate | null> {
    // Every viewer reading the looping feed (each distinct owner) must be admitted there: ending the feed ends them all.
    const who = Array.isArray(owners) && owners.length ? owners : [owner];
    if (!channelRef || channelRef.sourceId === undefined || channelRef.channelId === undefined) return null;
    const { candidates } = await plan(channelRef.sourceId as number, channelRef.channelId as ChannelId);
    for (const c of candidates || []) {
        if (!c || !isStreamUrl(c.url) || isQuarantined(c.providerId, c.channelKey)) continue;
        if (isRepeating(c.providerId, c.channelKey)) continue; // found looping too in the last hour
        if (isPlaceholder(c.providerId, c.channelKey)) continue; // #332: sending the placeholder a moment ago
        // plan() falls back to the primary even when it is down or expired (Opus #324): never somewhere to go.
        if (providerState(c.providerId) === 'down') continue;
        const source = providerMap().get(Number(c.providerId));
        if (source && isExpired(source)) continue;
        let key: string | null = null;
        try { key = ingest.keyOf(coordinator.poolOf(c.providerId), c.url); } catch { continue; }
        if (key === ingestKey) continue; // the looping feed itself
        if (usable && !usable(c)) continue; // a reader there would not use it (the relay's unusable, a recording's route)
        const joinIngest = ingest.liveFor(coordinator.poolOf(c.providerId), c.url) ? key : null;
        if (who.every(o => coordinator.canAdmitWithoutDisturbing({ providerId: c.providerId, owner: o, settings, joinIngest }))) return c;
    }
    return null;
}

/**
 * Watch a started session: if it ends unrequested after playing, for a provider reason,
 * quarantine the channel there and count it toward the breaker, so the player's
 * re-resolve goes to the next candidate. `label` is the channel's name for the log.
 */
function watchSession(session: TranscodeSession | null | undefined, candidate: Candidate | null | undefined, primaryKey: ChannelKey, label: string | null = null): void {
    if (!session || typeof session.once !== 'function' || !candidate || candidate.providerId == null) return;
    session.once('lost', ({ how, providerReason }: { how?: string; providerReason?: boolean } = {}) => {
        if (!providerReason) return;
        // #324: a feed repeating the same clip is one channel's feed on a provider that is up: quarantined
        // for the channel, like a blank picture, and not counted toward the provider's breaker.
        const repeating = !!session.feedLost && session.feedLost.reason === 'repeating';
        // #332: the provider's placeholder: the channel's alone, held back for the shorter PLACEHOLDER_MS.
        const placeholder = !!session.feedLost && session.feedLost.reason === 'placeholder';
        // #348: noted as the placeholder (not only quarantined), so the player's re-resolve skips it even when it is the
        // channel's only candidate, and may move on to the game's next channel.
        if (placeholder) notePlaceholder(candidate.providerId, candidate.channelKey);
        else if (repeating) quarantine(candidate.providerId, candidate.channelKey);
        else noteFailure(candidate, primaryKey);
        console.warn(`[Playback] ${candidate.providerName} lost ${label ? `"${label}"` : 'a channel'} mid-play ` +
            `(${placeholder ? 'sent its placeholder, not the channel' : repeating ? 'kept repeating the same clip'
                : how === 'stall' ? 'stalled' : how === 'timestamps' ? 'timestamps broke after a reconnect' : 'ffmpeg exited'}); ` +
            `not used for it for ${(placeholder ? PLACEHOLDER_MS : QUARANTINE_MS) / MINUTE} min`);
    });
    // 0191: a blank or placeholder picture. Quarantined, so the next play of the channel
    // tries another provider first, but not counted toward the breaker: the provider is
    // up, it is this one channel that is wrong. The play itself goes on.
    session.once('blank', ({ kbps, placeholder = false }: { kbps?: number; placeholder?: boolean } = {}) => {
        // #332: a blank verdict that is the placeholder ends the feed instead ('lost' above holds it back 3 min).
        if (placeholder) return;
        quarantine(candidate.providerId, candidate.channelKey);
        console.warn(`[Playback] ${candidate.providerName} is sending a blank picture for ${label ? `"${label}"` : 'a channel'} ` +
            `(${kbps} kbps); the next play tries another provider first for ${QUARANTINE_MS / MINUTE} min`);
    });
}

// ------------------------------------------------------------------ candidates --

/**
 * The playlist row a channel names (D-6, #274: the one lookup playback and recording share), or null.
 *
 * With a `stableId` (a schedule's channel identity) ONLY that identity is looked up: DVR-2 (0228) - when
 * that channel has gone, its old position may now be another channel's, and recording that instead is worse
 * than failing. Ordered by position, so a channel listed in several categories resolves to the same row every
 * time. Without one, the id in any spelling in circulation: the bare item_id (the library API, the Apple
 * client), the web's composite (m3u_<source>_<item>), or the fully-qualified `id` column.
 */
function channelRow(sourceId: number | string, channelId: ChannelId | null | undefined, stableId: string | null = null): ItemRow | null {
    if (stableId) {
        return getDb().prepare<[number | string, string], ItemRow>(`
            SELECT item_id, stream_url, data FROM playlist_items
            WHERE source_id = ? AND type = 'live' AND stable_id = ?
            ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC
            LIMIT 1
        `).get(sourceId, stableId) || null;
    }
    const raw = String(channelId);
    const stripped = bareChannelId(raw);
    return getDb().prepare<[number | string, string, string, string], ItemRow>(`
        SELECT item_id, stream_url, data FROM playlist_items
        WHERE source_id = ? AND type = 'live'
          AND (item_id = ? OR item_id = ? OR id = ?)
        LIMIT 1
    `).get(sourceId, raw, stripped, `${sourceId}:${stripped}`) || null;
}

// Why a channel has no address, for a caller that words it its own way (recordingEngine keeps its old texts).
const UNRESOLVED: Readonly<Record<UnresolvedKind, UnresolvedKind>> = Object.freeze({ source: 'source', channel: 'channel', url: 'url' });

function unresolved(kind: UnresolvedKind, message: string, status: number, detail: string) {
    return Object.assign(new Error(message), { status, detail, unresolved: kind });
}

/** Whether this provider's list has the channel now: its own rows, or its list as a backup. */
function lists(sourceId: number, stableId: string): boolean {
    return !!channelRow(sourceId, null, stableId)
        || !!getDb().prepare('SELECT 1 FROM backup_channels WHERE source_id = ? AND stream_id = ?').get(sourceId, stableId.replace(/^s(?=\d+$)/, ''));
}

/**
 * A channel's upstream address: the one owner for playback (plan) and recording (recordingEngine.resolveStreamUrl).
 *
 *   { sourceId, channelId, stableId = null, buildUnlistedXtream = false }
 *
 * - `stableId` (recording's schedule identity): on an M3U source, the identity only (channelRow, DVR-2). An Xtream
 *   address is built from the stream id, so it is found by `channelId` there, as it always was.
 * - `buildUnlistedXtream`: an Xtream id that is not in the channel list. False (playback): refused with a 404,
 *   without contacting the provider - a viewer's tap on a dead id must not reach it (#209). True (recording):
 *   the address is built anyway - a recording scheduled earlier is still attempted when a sync has since dropped
 *   the channel from the list, and the provider gives the answer.
 *   An M3U source that is a backup now is asked for the identity in its backup list, for a recording only.
 * - The Xtream address carries the bare stream id (the matched row's item_id), never the composite spelling.
 *
 * Throws an Error with `status` 404/422 and the client-safe wording (0118, C-B; `detail` says what went wrong,
 * for the log) and `unresolved` (source | channel | url). The address carries the provider's login: never logged.
 */
async function streamUrlFor({ sourceId, channelId, stableId = null, buildUnlistedXtream = false }: {
    sourceId: number | string; channelId: ChannelId; stableId?: string | null; buildUnlistedXtream?: boolean;
}): Promise<string> {
    const source = await db.sources.getById(sourceId);
    if (!source) throw unresolved(UNRESOLVED.source, FAILURE_TEXT.notInPlaylist(), 404, `Source ${sourceId} not found`);

    if (source.type === 'xtream') {
        let item: ItemRow | null;
        if (buildUnlistedXtream) {
            try { item = channelRow(sourceId, channelId); } catch (e) { item = null; } // the list only names the id here
        } else {
            item = channelRow(sourceId, channelId);
        }
        if (!item && !buildUnlistedXtream) {
            throw unresolved(UNRESOLVED.channel, FAILURE_TEXT.notInPlaylist(), 404, `Channel ${channelId} not found`);
        }
        const streamId = item ? item.item_id : bareChannelId(channelId);
        // 1141: an id the list doesn't have goes into the address only when it is an id (one path segment)
        if (!item && !/^[\w-]+$/.test(String(streamId))) {
            throw unresolved(UNRESOLVED.channel, FAILURE_TEXT.notInPlaylist(), 404, 'Not a channel id');
        }
        return xtreamApi.createFromSource(source as Login).buildStreamUrl(streamId, 'live', 'ts');
    }

    const item = channelRow(sourceId, channelId, stableId);
    // A recording booked while this provider was the primary: as a backup it still lists the channel, only elsewhere.
    const kept = !item && stableId && buildUnlistedXtream ? backupUrl(source, stableId.replace(/^s(?=\d+$)/, '')) : null;
    if (kept) return kept;
    if (!item) throw unresolved(UNRESOLVED.channel, FAILURE_TEXT.notInPlaylist(), 404, `Channel ${channelId} not found`);
    const url = urlOfItem(item);
    if (url) return url;
    throw unresolved(UNRESOLVED.url, FAILURE_TEXT.noStreamUrl(), 422, 'Channel has no stream URL');
}

/** A viewer's play (plan): the id must be in the channel list (#209). */
function streamUrlForChannel(sourceId: number | string, channelId: ChannelId): Promise<string> {
    return streamUrlFor({ sourceId, channelId });
}

/** A playlist row's address: the stream_url column, else the stored data's url / stream_url. */
function urlOfItem(item: Partial<ItemRow> | null | undefined): string | null {
    if (!item) return null;
    if (item.stream_url) return item.stream_url;
    try {
        const data = JSON.parse(item.data || '{}');
        if (data.url) return data.url;
        if (data.stream_url) return data.stream_url;
    } catch (e) { /* fall through */ }
    return null;
}

/**
 * The channel a caller named (bare or composite id): `{ key: COALESCE(stable_id, item_id), name, stableId }`
 * (`stableId` null for a row without one), or null when it is not in the playlist. Playback keys failover and
 * quarantine on `key`; recordingEngine stores `stableId` on a schedule.
 */
function channelIdentity(sourceId: number | string, channelId: ChannelId): { key: string; name: string | null; stableId: string | null } | null {
    try {
        const raw = String(channelId);
        const stripped = bareChannelId(raw);
        const row = getDb().prepare<[number, string, string], { channel_key: string; stable_id: string | null; name: string | null }>(`
            SELECT COALESCE(stable_id, item_id) AS channel_key, stable_id, name FROM playlist_items
            WHERE source_id = ? AND type = 'live' AND (item_id = ? OR item_id = ?) LIMIT 1
        `).get(Number(sourceId), raw, stripped);
        return row ? { key: String(row.channel_key), name: row.name || null, stableId: row.stable_id || null } : null;
    } catch { return null; }
}

/** A sibling's URL from its identity (stable_id first, then item_id), as recordingEngine resolves one. */
function siblingUrl(source: Source, identity: string): string | null {
    const dbh = getDb();
    const row = dbh.prepare<[number, string], ItemRow>(`
        SELECT item_id, stream_url, data FROM playlist_items
        WHERE source_id = ? AND type = 'live' AND stable_id = ?
        ORDER BY CASE WHEN sort_order IS NULL THEN 1 ELSE 0 END, sort_order ASC LIMIT 1
    `).get(Number(source.id), String(identity)) || dbh.prepare<[number, string], ItemRow>(`
        SELECT item_id, stream_url, data FROM playlist_items
        WHERE source_id = ? AND type = 'live' AND item_id = ? LIMIT 1
    `).get(Number(source.id), String(identity));
    if (!row) return null;
    if (source.type === 'xtream') return xtreamApi.createFromSource(source as Login).buildStreamUrl(row.item_id, 'live', 'ts');
    return urlOfItem(row);
}

/** A backup channel's URL: built from the login (xtream), or its stored url_data (m3u). */
function backupUrl(source: Source, streamId: string): string | null {
    if (source.type === 'xtream') return xtreamApi.createFromSource(source as Login).buildStreamUrl(streamId, 'live', 'ts');
    const row = getDb().prepare<[number, string], { url_data: string | null }>('SELECT url_data FROM backup_channels WHERE source_id = ? AND stream_id = ?')
        .get(Number(source.id), String(streamId));
    return row && row.url_data ? row.url_data : null;
}

/**
 * #288: when a held-back candidate last failed: its quarantine for this channel, or the last failure of its provider
 * while that is down, whichever is later. Earliest first is the one that failed longest ago (Opus M2: not by when the
 * hold ends, since a breaker's cooldown can run longer than a quarantine and would put a later failure first).
 */
function lastFailedAt(candidate: Pick<Candidate, 'providerId' | 'channelKey'>, now: number): number {
    const k = qKey(candidate.providerId, candidate.channelKey);
    const q = (quarantined.get(k) || 0) > now ? (quarantinedAt.get(k) || 0) : 0;
    const b = breakers.get(Number(candidate.providerId));
    const down = b && b.state === 'down' && now < b.until ? (b.lastFailedAt || 0) : 0;
    return Math.max(q, down);
}

/** A linked channel on a backup provider as a way to play it, or null when that provider cannot be used at all. */
function backupCandidate(id: number, streamId: string, map: ReturnType<typeof providerMap>, channelName: string | null): Candidate | null {
    const source = map.get(id);
    if (!source || source.enabled === false || source.role !== 'backup' || isExpired(source)) return null;
    const url = backupUrl(source, streamId);
    return url ? { providerId: id, providerName: providerName(id, map), role: 'backup', via: 'backup', url, channelKey: streamId, channelName } : null;
}

/**
 * #567: the backups linked to a channel its own provider doesn't list now, which plan() can't be asked about: in their
 * Settings order, those held back too (a recording's caller sorts them). `key`: its stable id, never a list position.
 */
function linkedWays(sourceId: number, key: string): Candidate[] {
    const map = providerMap();
    const out: Candidate[] = [];
    try {
        for (const link of channelLinks.linksWhileMissing(sourceId, key)) {
            const id = Number(link.backupSourceId);
            const c = id === Number(sourceId) ? null : backupCandidate(id, String(link.streamId), map, null);
            if (c && isStreamUrl(c.url)) out.push({ ...c, unlisted: true });
        }
    } catch { /* the ways found so far */ }
    return out;
}

/**
 * Everything the route needs to play a channel with failover:
 *   { candidates: [{ providerId, providerName, role, via, url, channelKey }],
 *     primaryKey, primarySkipped, providerCount, backupsConfigured, held }
 * Throws streamUrlForChannel's 404/422 when the channel itself is not playable.
 *
 * `keepTrying` (#288, recordings only; a viewer's play never sets it): when every candidate is skipped because it is
 * quarantined or its provider down, all of them are returned instead of the primary alone - never an expired,
 * disabled, non-backup or address-less one - ordered by when each last failed, longest ago first, so successive
 * retries (each failed try quarantines its candidate again) go round the providers: A, B, A, B. `held` (#558): with
 * keepTrying and somewhere else to go, the ones left out, in that same order, for a recording none of the others has
 * a free connection for.
 */
async function plan(sourceId: number | string, channelId: ChannelId, now = Date.now(), { keepTrying = false }: { keepTrying?: boolean } = {}) {
    const primaryId = Number(sourceId);
    const primaryUrl = await streamUrlForChannel(primaryId, channelId);
    const map = providerMap();
    const primarySource = map.get(primaryId) || { id: primaryId, name: `Provider ${primaryId}` } as Source;
    const identity = channelIdentity(primaryId, channelId);
    const primaryKey = identity ? identity.key : bareChannelId(channelId);

    const primary: Candidate = {
        providerId: primaryId, providerName: providerName(primaryId, map), role: 'primary', via: 'primary',
        url: primaryUrl, channelKey: primaryKey, channelName: identity ? identity.name : null
    };
    const primaryDown = providerState(primaryId, now) === 'down';
    const primaryExpired = isExpired(primarySource);

    const candidates: Candidate[] = [];
    const held: Candidate[] = []; // #288 (keepTrying): skipped only for a quarantine or a provider down
    let primarySkipped = false;
    if (!primaryDown && !primaryExpired && !isQuarantined(primaryId, primaryKey, now)) candidates.push(primary);
    else {
        primarySkipped = true;
        if (!primaryExpired) held.push(primary);
    }

    let links: { backupSourceId: number; streamId: string; method: string }[] = [];
    try { links = identity ? channelLinks.usableLinks(primaryId, identity.key) : []; } catch { links = []; }
    // #332: the order is the primary, its siblings, one same-provider copy, then the backups. Siblings come first in
    // `links`; the copy goes in where the first backup begins.
    let copyPlaced = false;
    const placeCopy = () => {
        if (copyPlaced) return;
        copyPlaced = true;
        const siblings = new Set(links.filter(l => Number(l.backupSourceId) === primaryId).map(l => String(l.streamId)));
        const copy = copyCandidate(primary, primarySource, { primaryDown, primaryExpired, siblings, keepTrying, now });
        if (copy) (copy.held ? held : candidates).push(copy.candidate);
    };
    for (const link of links) {
        if (Number(link.backupSourceId) !== primaryId) placeCopy();
        const id = Number(link.backupSourceId);
        const streamId = String(link.streamId);
        let candidate: Candidate | null = null;
        try {
            let skip = false;
            if (id === primaryId) {
                // D5: the primary's own backup feed - not when the whole provider is down.
                if (primaryExpired) continue;
                skip = primaryDown || isQuarantined(id, streamId, now);
                if (skip && !keepTrying) continue;
                const url = siblingUrl(primarySource, streamId);
                if (url) candidate = { ...primary, via: 'sibling', url, channelKey: streamId };
            } else {
                skip = providerState(id, now) === 'down' || isQuarantined(id, streamId, now);
                if (skip && !keepTrying) continue;
                candidate = backupCandidate(id, streamId, map, primary.channelName);
            }
            if (candidate && isStreamUrl(candidate.url)) (skip ? held : candidates).push(candidate);
        } catch { /* not a candidate */ }
    }

    placeCopy();

    // Nowhere else to go: the primary, as it always was - or (#288, a recording) every one held back, the one held
    // back longest ago first, by when each last failed (a stable sort: route order breaks a tie).
    const heldBack = !keepTrying ? [] : held.map((c, i) => ({ c, i, at: lastFailedAt(c, now) }))
        .sort((a, b) => a.at - b.at || a.i - b.i).map(x => x.c);
    if (!candidates.length && heldBack.length) {
        candidates.push(...heldBack.splice(0));
        primarySkipped = candidates[0] !== primary;
    } else if (!candidates.length) {
        candidates.push(primary);
        primarySkipped = false;
    }
    const backupsConfigured = [...map.values()].some(s => s.role === 'backup' && s.enabled !== false);
    // #304 (Opus M1): how many providers this channel can be played on at all, those held back now included (complete
    // with keepTrying): one is a channel with no backup link, whose recording's stall stays out of the breaker.
    const channelProviders = new Set([...candidates, ...held].map(c => Number(c.providerId))).size;
    return {
        candidates,
        held: heldBack,
        channelProviders,
        // #332: the channel has a same-provider copy (in the walk or held back): a recording has somewhere else to go.
        hasCopy: [...candidates, ...held].some(c => c.via === 'copy'),
        primaryKey,
        // #348 (Codex): the channel's stable identity as it was when the play was planned (null for a row without one).
        primaryStableId: identity ? identity.stableId : null,
        channelName: identity ? identity.name : null,
        primarySkipped,
        providerCount: new Set(candidates.map(c => c.providerId)).size,
        backupsConfigured
    };
}

/**
 * #332: the channel's same-provider copy for the walk (channelCopies.copiesOf: the same normalised name, no different
 * guide id, a different identity), ranked like a sibling: one per channel, the first in playlist order that is not held back
 * (quarantined, or its provider down); with all held back, the first of them, as `held` (a recording's keepTrying).
 * Never one that is already a sibling, never when the provider has expired. { candidate, held } or null.
 */
function copyCandidate(primary: Candidate, primarySource: Source, { primaryDown, primaryExpired, siblings, keepTrying, now }: {
    primaryDown: boolean; primaryExpired: boolean; siblings: Set<string>; keepTrying: boolean; now: number;
}): { candidate: Candidate; held: boolean } | null {
    if (primaryExpired) return null;
    let copies: { identity: string }[] = [];
    try { copies = channelCopies.copiesOf(primary.providerId, primary.channelKey); } catch { copies = []; }
    let firstHeld: Candidate | null = null;
    for (const copy of copies) {
        if (siblings.has(copy.identity) || copy.identity === String(primary.channelKey)) continue;
        let url: string | null = null;
        try { url = siblingUrl(primarySource, copy.identity); } catch { url = null; }
        if (!url || !isStreamUrl(url)) continue;
        const candidate: Candidate = { ...primary, via: 'copy', url, channelKey: copy.identity };
        const skip = primaryDown || isQuarantined(primary.providerId, copy.identity, now);
        if (!skip) return { candidate, held: false };
        if (!firstHeld) firstHeld = candidate;
    }
    return firstHeld && keepTrying ? { candidate: firstHeld, held: true } : null;
}

/** The ordered candidates for a channel (see plan). */
async function candidatesFor(sourceId: number | string, channelId: ChannelId): Promise<Candidate[]> {
    return (await plan(sourceId, channelId)).candidates;
}

// ------------------------------------------------------------ status, testing --

/** For the Status page (P8): every provider's breaker state and the channels quarantined now. */
function snapshot(now = Date.now()) {
    const map = providerMap();
    const providers = [...map.values()].map(s => {
        const id = Number(s.id);
        const state = providerState(id, now);
        const b = breakers.get(id);
        return {
            id,
            name: providerName(id, map),
            role: s.role,
            state,
            downUntil: state === 'down' && b ? b.until : null,
            recentFailures: b ? b.failures.filter(f => now - f.at < BREAKER_WINDOW_MS).length : 0,
            quarantinedChannels: [...quarantined.entries()].filter(([k, until]) => k.startsWith(`${id}|`) && until > now).length
        };
    });
    return { providers };
}

function reset(): void {
    repeating.clear();
    placeholders.clear();
    breakers.clear();
    quarantined.clear();
    quarantinedAt.clear();
    badUntil.clear();
}

export {
    plan,
    linkedWays,
    candidatesFor,
    streamUrlFor,
    streamUrlForChannel,
    channelRow, lists, backupUrl, siblingUrl,
    urlOfItem,
    channelIdentity,
    UNRESOLVED,
    providerState,
    lastFailedAt,
    noteFailure,
    noteSuccess,
    noteProviderFailure,
    noteProviderSuccess,
    quarantine,
    noteDropped,
    onlyDropped,
    isQuarantined,
    isProviderFailure,
    watchSession,
    otherFeedFor,
    noteRepeating,
    isRepeating,
    noteStartFailure,
    REPEATING_MS,
    notePlaceholder,
    isPlaceholder,
    PLACEHOLDER_MS,
    snapshot,
    reset,
    DEADLINE_MS,
    MIN_START_MS,
    NEXT_RESERVE_MS,
    EARLY_RETRY_DELAYS_MS,
    BREAKER_WINDOW_MS,
    COOLDOWN_MS,
    COOLDOWN_CAP_MS,
    QUARANTINE_MS,
    // Test seam: the breakers, so a test can end a cooldown instead of waiting it out.
    breakers as _breakers
};
