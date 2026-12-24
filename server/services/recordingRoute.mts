/**
 * Which provider and connection a recording uses: a schedule's stream address, its candidates (0177, #332), the first
 * free one, the shared-ingest feed it joins (Wave 5, #324, #333), and the coordinator's verdict for a due start.
 * Split out of recordingEngine.mts (audit, Dec 2026); the engine re-exports what the API and tests use. It holds no
 * state of the engine's: what it reads is the coordinator, the shared ingest and providerRouting.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sources as sourcesDb, getUserAgent } from '../db.mts';
import * as streamCoordinator from './streamCoordinator.mts';
import * as routing from './providerRouting.mts';
import * as sharedIngest from './ingest.mts';
import { bookingWaits, followMove } from './providerPromotion.mts';
import { getDb } from '../db/sqlite.mts';
import { scheduled as scheduledDb } from '../db/recordingsDb.mts';
import { costsOf } from './recordingClash.mts';
import { recordingWindow } from './recordingWindow.mts';
import type { Pool } from './streamCoordinator.mts';
import { stripUrls } from '../redact.mts'; // #315: logged and stored error texts carry no host or port

// What this module asks of modules not converted yet.
/** The connection coordinator (streamCoordinator.js), as the recordings use it. */
export interface Coordinator {
    poolOf(providerId: number): string; canRecordFreely(providerId: number, settings: Settings): boolean;
    takeLease(providerId: number, purpose: string, opts: { schedule?: ScheduledRow }): Lease | null;
    requestForRecording(schedule: ScheduledRow, settings: Settings, providerId?: number): Promise<Verdict>;
    clearPrompt(scheduleId: number, onlyFor?: ScheduledRow): void; announceUpcoming(schedule: ScheduledRow, settings: Settings, providerId: number): void;
    pausePrompt(scheduleId: number): void; leftByRecordings(providerId: number, settings: Settings, but?: number | null): number; RECORDING_USING: string;
    releaseLease(lease: Lease | null | undefined): void; leaseAlive(lease: Lease): boolean; takeoverDecided(lease: Lease | null): Promise<void>; bindLeaseToRecording(lease: Lease, recordingId: number): void;
    setRecordingsSource(list: () => unknown[]): void; DEFAULT_PROMPT_LEAD_MIN: number;
}
/** Provider routing (providerRouting.js), as the recordings use it. */
export interface Router {
    UNRESOLVED: { source: string; channel: string; url: string };
    channelIdentity(sourceId: number | string, channelItemId: string): { stableId?: string | null } | null;
    channelRow(sourceId: number, channelId: string | null, stableId: string | null): { item_id: string } | null | undefined;
    lists(sourceId: number, stableId: string): boolean;
    linkedWays(sourceId: number, key: string): Candidate[];
    backupUrl(source: { type?: string }, streamId: string): string | null;
    siblingUrl(source: { type?: string }, identity: string): string | null;
    streamUrlFor(ask: { sourceId: number; channelId: string; stableId: string | null; buildUnlistedXtream: boolean }): Promise<string>;
    plan(sourceId: number, channelId: string, now: number, opts: { keepTrying: boolean }): Promise<Plan>;
    lastFailedAt(candidate: Candidate, now: number): number;
    noteSuccess(candidate: Candidate | undefined): void; noteFailure(candidate: Candidate | undefined, primaryKey: string | null): void;
    notePlaceholder(providerId: number | undefined, channelKey: string | null | undefined): void; PLACEHOLDER_MS: number;
    quarantine(providerId: number | undefined, channelKey: string | null | undefined, now?: number, ms?: number): void;
    noteDropped(providerId: number | undefined, channelKey: string | null | undefined): void; onlyDropped(candidate: Candidate): boolean;
}
interface IngestAsk { pool: string; url: string; channelKey: string | null; userAgent: string; providerId: number | null; purpose: string;
    channel: string | null; providerName: string | null; channelRef: Candidate['channelRef'] | null; schedule: ScheduledRow | null; joinOnly: number | null }
/** The shared ingest (ingest.js), as the recordings use it. */
export interface Ingest {
    enabled(settings: Settings): boolean; keyOf(pool: string, url: string): string; liveFor(pool: string, url: string): unknown; openId(key: string): number | null;
    subscribe(ask: IngestAsk): Promise<Feed>;
}
const coordinator = streamCoordinator as unknown as Coordinator;
const providerRouting = routing as unknown as Router;
const ingest = sharedIngest as unknown as Ingest;

// #333: candidates the shared ingest refused as a file with a length (feedFor), read once by the direct capture's spawn.
const finiteAnswers: WeakSet<Candidate> = new WeakSet();
import type { Readable } from 'node:stream';
import type { Settings } from '../db.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { Cost } from './recordingClash.mts';

/** One provider's stream of the channel a recording wants (providerRouting.plan's candidate, plus its address). */
export interface Candidate { providerId: number; providerName: string | null; role: string; via: string; url: string; channelKey: string | null;
    channelName?: string | null; channelRef?: { sourceId: number; channelId: string | null };
    /** #567: found while the channel's own provider doesn't list it (providerRouting.linkedWays). */ unlisted?: boolean }
/** `held` (#558): ways left out because they failed a short while ago (withHeld); `fresh`: how many of `candidates` come before those added back. */
export interface Route { candidates: Candidate[]; primaryKey: string | null; multi: boolean; oneProvider?: boolean; held?: Candidate[]; fresh?: number;
    /** #558: it goes on to a copy that was just tried and found good (recordingMove.mts). */ proven?: boolean }
interface Plan { candidates: Candidate[]; held?: Candidate[]; primaryKey: string | null; backupsConfigured: boolean; hasCopy: boolean; channelProviders: number }
/** A subscription to the shared ingest (ingest.subscribe): the stream's bytes, and why it ended. */
export interface Feed extends Readable { bytesOut: number; endReason: string | null; ingest?: { closed?: boolean; pool: string } | null; loopFilter?: (c: Candidate) => boolean; endOnLoop?: boolean; leave(): void }
/** R11: a provider connection held for a start (streamCoordinator.takeLease); only the coordinator looks inside. */
export type Lease = object;
export interface Verdict { allowed: boolean; reason: string; lease?: Lease | null }
/** `joinId`: let in, with no lease, to join this open feed (ingest id) and nothing else. */
/** `beatenBy`: not let in, as every way it could start would cost this booking, made first. */
export interface Choice { route: Route | null; index: number; verdict: Verdict; joinId?: number | null; beatenBy?: ScheduledRow | null }

/**
 * The identity (stable_id) of the channel a caller named, accepting the composite id the web app sends and the
 * bare one the native client does. Null when the channel is not in the playlist or has no identity, and on any
 * error: never the reason a recording cannot be scheduled. The lookup is providerRouting's (D-6, #274).
 */
function channelIdentity(sourceId: number | string, channelItemId: string): string | null {
    return providerRouting.channelIdentity(sourceId, channelItemId)?.stableId || null;
}

/**
 * A schedule's stream address: providerRouting.streamUrlFor (D-6, #274), the same resolve a play makes, with
 * the schedule's identity (DVR-2: on M3U, that identity only) and `buildUnlistedXtream` - a recording scheduled
 * earlier is still attempted on Xtream when a sync has dropped its stream id from the list.
 * Throws plain Errors with the texts a failed schedule has always shown (its `error`).
 */
async function resolveStreamUrl(sourceId: number, channelItemId: string, stableId: string | null = null): Promise<string> {
    try {
        return await providerRouting.streamUrlFor({ sourceId, channelId: channelItemId, stableId, buildUnlistedXtream: true });
    } catch (err) {
        if (err && (err as { unresolved?: string }).unresolved === providerRouting.UNRESOLVED.source) throw new Error(`Source ${sourceId} not found`);
        if (err && (err as { unresolved?: string }).unresolved === providerRouting.UNRESOLVED.channel) throw Object.assign(new Error(`Channel ${channelItemId} not found for source ${sourceId}`), { channelGone: true });
        if (err && (err as { unresolved?: string }).unresolved === providerRouting.UNRESOLVED.url) throw new Error(`No stream URL available for channel ${channelItemId}`);
        throw err;
    }
}

// ---------------------------------------------------------------------------
// Which provider a recording uses (0177, multi-provider brief 2.7; default path)
//
// The same ordered candidates a play gets (providerRouting.plan: the primary, its
// own "(Backup)" sibling unless the primary is down, then the backups in their
// Settings → Providers order). The primary candidate's stream is still found the way
// it always was (resolveStreamUrl: the schedule's channel identity first), and plan
// is asked about the playlist row that identity names now, so both agree on the
// channel. With no backup configured the route is the primary alone and every
// decision below is exactly the one made before. #288: one difference - with every candidate held back (quarantined
// or down), a recording gets all of them, the one that failed longest ago first, where a play gets the primary alone.
// ---------------------------------------------------------------------------

/**
 * The item_id the schedule's channel has now (by its identity, as resolveStreamUrl finds it), or
 * null when the identity is no longer in the playlist (DVR-2: never its old, possibly reused, position).
 */
function currentItemId(source: { type?: string } | null | undefined, schedule: ScheduledRow): string | null {
    if (!source || source.type === 'xtream' || !schedule.channel_stable_id) return schedule.channel_item_id;
    const row = providerRouting.channelRow(schedule.source_id, null, schedule.channel_stable_id);
    return row ? row.item_id : null;
}

/**
 * { candidates: [{ providerId, providerName, role, via, url, channelKey }], primaryKey, multi }.
 * Throws what resolveStreamUrl throws (the schedule then fails, as before).
 * `before`: the ways its last part had, when it goes on in a new one. Only a channel that moved to another provider needs
 * them: the links that named them are gone (#527). They are kept in memory, so a restart goes by the links there are.
 */
async function routeFor(row: ScheduledRow, before: Candidate[] = []): Promise<Route> {
    const moved = followMove(row); // under way when its channel moved to another provider: it goes on there, unless that one has dropped it
    if (moved === row) return routeOf(row);
    const carried = await stillAWay(before, [row, moved]);
    if (providerRouting.lists(moved.source_id, moved.channel_stable_id!)) {
        let route: Route | null = null;
        try { route = await routeOf(moved); } catch (e) { /* the booked one, below */ }
        // It has not run there yet, so the channel it did run on stays a way to go on: what is not held back first, then the one that failed longest ago.
        if (route) return withAlso(route, [await ownCandidate(row, route), ...carried], moved.channel_stable_id);
    }
    try { return withAlso(await routeOf(row), carried, row.channel_stable_id); } catch (err) {
        if (!carried.length) throw err; // else the booked channel is gone too, and what it ran on is left
        return withAlso({ candidates: [], primaryKey: null, multi: true, oneProvider: false }, carried, row.channel_stable_id);
    }
}

/** The channel the schedule was booked on, or null when it cannot be played now. */
async function ownCandidate(row: ScheduledRow, route: Route): Promise<Candidate | null> {
    try {
        const source = await sourcesDb.getById(row.source_id);
        if (!source?.enabled) return null;
        const ref = route.candidates[0]!.channelRef;
        return { providerId: row.source_id, providerName: source.name, role: 'backup', via: 'backup', channelKey: row.channel_stable_id || row.channel_item_id,
            ...(ref ? { channelRef: ref } : {}), url: await resolveStreamUrl(row.source_id, row.channel_item_id, row.channel_stable_id || null) };
    } catch (e) { return null; }
}

/** Has it been said since this way was found that it is another channel (its link rejected), or (#567) is its stream no longer what was linked? */
function wrongChannel(c: Candidate, channels: ScheduledRow[]): boolean {
    const id = c.channelKey?.replace(/^s(?=\d+$)/, '') ?? null; // an identity names its stream id; a sibling's link names its identity
    const rejected = getDb().prepare("SELECT 1 FROM channel_links WHERE primary_source_id = ? AND primary_key = ? AND backup_source_id = ? AND backup_stream_id IN (?, ?) AND status = 'rejected'");
    if (channels.some(x => rejected.get(x.source_id, x.channel_stable_id ?? x.channel_item_id, c.providerId, c.channelKey, id))) return true;
    return !!c.unlisted && !channels.some(x => x.channel_stable_id && providerRouting.linkedWays(x.source_id, x.channel_stable_id)
        .some(w => w.providerId === c.providerId && w.channelKey === c.channelKey));
}
/** The same, asked just before a capture opens on `c`: its feed and its connection were awaited since the route was made. */
const ruledOut = (row: ScheduledRow, c: Candidate): boolean => c.via !== 'primary' && wrongChannel(c, [row, followMove(row)]);

/**
 * Of the ways a part had, those that can still be taken, at their address now: the provider is on, and nobody has said since
 * that it is the wrong channel. The booked and the new provider have their own way, so of theirs only another copy of the channel.
 */
async function stillAWay(before: Candidate[], channels: ScheduledRow[]): Promise<Candidate[]> {
    const kept: Candidate[] = [];
    for (const c of before) {
        if (c.providerId == null || (c.via !== 'sibling' && c.via !== 'copy' && channels.some(x => x.source_id === c.providerId))) continue;
        try {
            const source = await sourcesDb.getById(c.providerId);
            const id = c.channelKey?.replace(/^s(?=\d+$)/, '') ?? null; // an identity names its stream id
            if (!source?.enabled || wrongChannel(c, channels)) continue;
            const url = id === null ? c.url : providerRouting.siblingUrl(source, c.channelKey!) || providerRouting.backupUrl(source, id);
            if (url) kept.push({ ...c, url });
        } catch (e) { /* not a way to go on */ }
    }
    return kept;
}

/** The route with other ways to go on added, each stream once. */
function withAlso(route: Route, also: (Candidate | null)[], primaryKey: string | null): Route {
    const all = [...route.candidates];
    for (const c of also) if (c && !all.some(o => o.url === c.url)) all.push(c);
    if (all.length === route.candidates.length) return route;
    const now = Date.now(), failedAt = new Map(all.map(c => [c, providerRouting.lastFailedAt(c, now)]));
    return { candidates: all.sort((a, b) => failedAt.get(a)! - failedAt.get(b)!), primaryKey: route.primaryKey ?? primaryKey ?? null, multi: true, oneProvider: false,
        held: (route.held ?? []).filter(h => !all.some(c => c.url === h.url)) };
}

/** #567: why a booking waits whose channel its provider doesn't list, with no other provider linked to it. */
const CHANNEL_GONE = 'The channel is missing from the provider\'s list.';
const isChannelGone = (err: unknown): boolean => !!(err as { channelGone?: boolean } | null)?.channelGone;
/** Such a booking: it holds no connection, so it is never what another recording waits for. */
const waitsForChannel = (row: ScheduledRow): boolean => row.status === 'waiting' && row.error === CHANNEL_GONE;
/** #582: has its channel left the list, with no other way to record it? One that would wait for another must say so: nobody waits for it then. */
async function isChannelMissing(row: ScheduledRow): Promise<boolean> {
    try { await resolveStreamUrl(row.source_id, row.channel_item_id, row.channel_stable_id || null); return false; } catch (e) { if (!isChannelGone(e)) return false; }
    try { await routeFor(row); return false; } catch (e) { return isChannelGone(e) && !bookingWaits(row); } // a link to another provider is a way
}
/** #582: a list half written by a sync lacks a channel too: a booking not yet due keeps its place until it has been gone this long. */
const GONE_MS = 5 * 60 * 1000;
const goneSince: Map<number, { channel: string; since: number }> = new Map(); // one per booking, so a moved one starts afresh
let lookedAt = 0; // channels are looked at only while something is due: after a break, "gone since" is not known
/** #582: a booking moved, so how long its channel was gone is not about where it is now, or where it may go back to. */
const forgetGone = (id: number): void => { goneSince.delete(id); };
/** #582: those the last look found with no channel. Nobody waits for one; nothing is written on it, as it may not be due yet. */
const unlisted: Set<number> = new Set();
const noChannel = (row: ScheduledRow): boolean => unlisted.has(row.id) || waitsForChannel(row);
/** #582: before any booking is weighed against another: which have no channel now. Returns those that waited for one and have it again. */
async function lookForChannels(rows: ScheduledRow[]): Promise<ScheduledRow[]> {
    const gone: number[] = [], back: ScheduledRow[] = [], now = Date.now();
    if (rows.length) { if (now - lookedAt > 60000) goneSince.clear(); lookedAt = now; } // ticks are 15 s apart
    for (const row of rows) {
        if (row.status !== 'scheduled' && row.status !== 'waiting') continue;
        let missing: boolean;
        try { missing = await isChannelMissing(row); } catch (err) { // one booking's fault never stops the others: its channel counts as there
            console.warn(`[Recordings] Schedule #${row.id}: its channel could not be looked for: ${(err as Error).message}`);
            goneSince.delete(row.id);
            continue;
        }
        if (!missing) { goneSince.delete(row.id); if (waitsForChannel(row)) back.push(row); continue; }
        const channel = `${row.source_id} ${row.channel_stable_id || row.channel_item_id}`, kept = goneSince.get(row.id);
        const since = kept?.channel === channel ? kept.since : now;
        goneSince.set(row.id, { channel, since });
        if (recordingWindow(row).startsAt <= now || now - since >= GONE_MS) gone.push(row.id);
    }
    unlisted.clear();
    for (const id of gone) unlisted.add(id);
    return back;
}
/** A schedule as the one another waits for: null for such a booking. */
const openRow = (id: number): ScheduledRow | null | undefined => { const row = scheduledDb.getById(id); return row && noChannel(row) ? null : row; };

/** #567: the same channel on other providers, by the links it had while its own provider listed it. By its identity only (DVR-2). */
function linkedElsewhere(schedule: ScheduledRow, route: Route): Route {
    const key = schedule.channel_stable_id;
    return key ? withAlso(route, providerRouting.linkedWays(schedule.source_id, key), key) : route;
}

async function routeOf(schedule: ScheduledRow): Promise<Route> {
    let primaryUrl: string;
    try { primaryUrl = await resolveStreamUrl(schedule.source_id, schedule.channel_item_id, schedule.channel_stable_id || null); } catch (err) {
        const route = isChannelGone(err) ? linkedElsewhere(schedule, { candidates: [], primaryKey: null, multi: true, oneProvider: false }) : null;
        if (route?.candidates.length) return route;
        throw err;
    }
    const single: Route = {
        candidates: [{ providerId: schedule.source_id, providerName: null, role: 'primary', via: 'primary', url: primaryUrl, channelKey: null }],
        primaryKey: null,
        multi: false
    };
    let plan: Plan;
    let itemId: string | null = null;
    try {
        const source = await sourcesDb.getById(schedule.source_id);
        itemId = currentItemId(source, schedule);
        if (itemId === null) return single; // its channel has gone: resolveStreamUrl has refused it already
        // #288: with every candidate held back, all of them in turn (the one that failed longest ago first), not the primary alone.
        plan = await providerRouting.plan(schedule.source_id, itemId, Date.now(), { keepTrying: true });
    } catch (e) {
        return linkedElsewhere(schedule, single); // an Xtream channel no longer listed is still tried, and so are its links (#567)
    }
    // #332: a channel with a same-provider copy is no longer single-candidate, backups or not.
    if (!plan || (!plan.backupsConfigured && !plan.hasCopy)) return single;
    // #324: the channel each candidate plays, so a looping shared feed can look for another provider of it.
    const asWay = (c: Candidate): Candidate => ({ ...c, ...(c.via === 'primary' ? { url: primaryUrl } : {}), channelRef: { sourceId: schedule.source_id, channelId: itemId } });
    return {
        candidates: plan.candidates.map(asWay),
        held: (plan.held ?? []).map(asWay),
        primaryKey: plan.primaryKey,
        multi: true,
        // #304 (Opus M1): backups exist, but this channel has none of its own (no link to another provider).
        oneProvider: plan.channelProviders <= 1
    };
}

// #549: the streams (a provider's copy of a channel) found stamping their sound with a clock of its own, and when; kept over a restart.
const WRONG_SOUND_KEY = 'wrong_sound', WRONG_SOUND_MS = 7 * 24 * 60 * 60 * 1000;
const streamKey = (c: Candidate): string => `${c.providerId}|${c.channelKey ?? ''}`;
function wrongSounds(now: number): Record<string, number> {
    try {
        const kept = getDb().prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(WRONG_SOUND_KEY);
        return Object.fromEntries(Object.entries(JSON.parse(kept?.value ?? '{}') as Record<string, number>).filter(([, at]) => now - at < WRONG_SOUND_MS));
    } catch (e) { return {}; } // never the reason a recording does not start
}
function noteWrongSound(c: Candidate, now = Date.now()): void {
    try {
        getDb().prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(WRONG_SOUND_KEY, JSON.stringify({ ...wrongSounds(now), [streamKey(c)]: now }));
    } catch (err) { console.warn(`[Recordings] A stream with wrong sound could not be remembered: ${(err as Error).message}`); }
}
const hasWrongSound = (c: Candidate, now = Date.now()): boolean => streamKey(c) in wrongSounds(now);

/** Wave 5: a stream already being read by a shared ingest costs no connection to join. */
function isFree(c: Candidate, settings: Settings): boolean {
    return (ingest.enabled(settings) && !!liveIngestFor(c)) || coordinator.canRecordFreely(c.providerId, settings);
}

type Test = (c: Candidate) => boolean;
const ANY: Test = () => true;
/** The first candidate with a free connection (canRecordFreely) that passes `ok`, or -1. */
function freeCandidate(route: Route, settings: Settings, ok: Test = ANY): number {
    return route.candidates.findIndex(c => isFree(c, settings) && ok(c));
}

/** #549: the first that is free, did not just fail and is not known to have wrong sound; else the first free one: poor sound is better than no recording. */
function bestCandidate(route: Route, settings: Settings, ok: Test = ANY): number {
    const now = Date.now(), wrong = wrongSounds(now);
    const good = route.candidates.findIndex(c => !(streamKey(c) in wrong) && !providerRouting.lastFailedAt(c, now) && isFree(c, settings) && ok(c));
    return good >= 0 ? good : freeCandidate(route, settings, ok);
}
/** Is another copy free that has good sound and costs no other booking (D-98)? */
function hasGoodCopy(route: Route, settings: Settings, schedule: ScheduledRow): boolean {
    const cost = costOn(schedule, settings), c = route.candidates[bestCandidate(route, settings, way => !cost(way).any)];
    return !!c && !hasWrongSound(c) && !providerRouting.lastFailedAt(c, Date.now());
}

// Which stream a recording's last part read, kept in its work folder for a restart too: a provider can have two copies of a channel.
const streamFile = (workDir: string): string => path.join(workDir, 'stream');
function noteStream(workDir: string, c: Candidate): void {
    try { fs.writeFileSync(streamFile(workDir), streamKey(c)); } catch (e) { /* appdata full: judged by its provider */ }
}
type LastPart = { work_dir: string | null; provider_id: number | null } | null | undefined;
/** Whether a candidate is the stream the recording's last part read. */
function lastStream(rec: LastPart): (c: Candidate) => boolean {
    let last: string | null = null;
    try { last = fs.readFileSync(streamFile(rec!.work_dir!), 'utf8'); } catch (e) { /* not noted */ }
    return c => (last ? streamKey(c) === last : c.providerId === rec?.provider_id);
}
/**
 * For a recording that goes on after a break: one that was on a stream with wrong sound stays there while it can; else such a stream comes last.
 * D-93: first of those that leave room for the others booked; it is running, so it goes on where it costs one if there is no other.
 */
function nextCandidate(route: Route, settings: Settings, rec: LastPart, schedule: ScheduledRow): number {
    const wasOn = lastStream(rec);
    const stays = route.candidates.some(c => wasOn(c) && hasWrongSound(c));
    const pick = (ok: Test): number => {
        if (!stays) return bestCandidate(route, settings, ok);
        const same = route.candidates.findIndex(c => wasOn(c) && !providerRouting.lastFailedAt(c, Date.now()) && isFree(c, settings) && ok(c));
        return same >= 0 ? same : freeCandidate(route, settings, ok);
    };
    // One that has just failed only after every one that has not, whatever those cost; then they are tried round in the route's order until one is back (#288).
    const sound: Test = c => !(failedAt(c) > 0);
    for (const ok of [...inOrder(route, costOn(schedule, settings), !stays), ANY]) { const index = pick(c => sound(c) && ok(c)); if (index >= 0) return index; }
    return pick(ANY);
}

/**
 * #558: the route of a recording that waits, with the ways held back added after the others: those whose connection was lost
 * or refused, never one held for what it sent (a loop, a placeholder, a blank picture), nor another stream with wrong
 * sound. The one that failed longest ago comes first, but a part that recorded (`ownFirst`) goes back to its own stream
 * first: another one may have another format (#554).
 */
function withHeld(route: Route, rec: LastPart, ownFirst: boolean): Route {
    const wasOn = lastStream(rec), held = (route.held ?? []).filter(c => providerRouting.onlyDropped(c) && (wasOn(c) || !hasWrongSound(c)));
    const first = ownFirst ? held.filter(wasOn) : [];
    return { ...route, candidates: [...route.candidates, ...first, ...held.filter(c => !first.includes(c))], held: [], fresh: route.candidates.length };
}
/** #558: streams the shared ingest refused last, and those of them ffmpeg read all the same: a retry goes on to a capture of its own there, and only there. */
const refusedShared: Set<string> = new Set(), readDirectly: Set<string> = new Set();
function noteRead(c: Candidate | undefined, direct: boolean): void { if (c) readDirectly[direct && refusedShared.has(streamKey(c)) ? 'add' : 'delete'](streamKey(c)); }
/** #558: a way added back, or just tried, that has refused the shared ingest: asked once, not again by a capture of its own. */
const refusedRetry = (route: Route | null, c: Candidate): boolean => (isRetry(route, c) || !!route?.proven) && !readsAnyway(c);
/** Did ffmpeg read this stream when the shared ingest had refused it? */
const readsAnyway = (c: Candidate): boolean => readDirectly.has(streamKey(c));

/** Is this one of the ways added back? */
const isRetry = (route: Route | null, c: Candidate): boolean => !!route && route.candidates.indexOf(c) >= (route.fresh ?? Infinity);

/** #558: does a part begin on a stream that failed a short while ago, for want of a better one? (recordingMove.mts looks for that one.) */
const onFailed = (route: Route, c: Candidate): boolean => !route.proven && (isRetry(route, c) || failedAt(c) > 0);
/** When it last failed, while it is held back for that; else 0. */
const failedAt = (c: Candidate): number => providerRouting.lastFailedAt(c, Date.now());

/** Where a recording goes on after a break (index -1: nowhere now): as nextCandidate says, and with none of those free, `retry` given, a way held back. `to`: the copy it moves to, while that is free (recordingMove.mts). */
function nextWay(route: Route, settings: Settings, rec: LastPart, schedule: ScheduledRow, retry: { ownFirst: boolean } | null, to: Candidate | null = null): { route: Route; index: number } {
    if (to && isFree(to, settings)) { // it may still be held back for its last failure
        const others = route.candidates.filter(c => streamKey(c) !== streamKey(to));
        return { route: { ...route, candidates: [...others, to], proven: true }, index: others.length };
    }
    const index = nextCandidate(route, settings, rec, schedule);
    if (index >= 0 || !retry) return { route, index };
    const all = withHeld(route, rec, retry.ownFirst);
    return { route: all, index: all.candidates.findIndex(c => isRetry(all, c) && isFree(c, settings)) };
}

/** D-93: what recording `schedule` on a candidate would cost the others booked over the same time. */
function costOn(schedule: ScheduledRow, settings: Settings): (c: Candidate) => Cost {
    const none: Cost = { some: false, any: false, earlier: null };
    let of: ((pool: Pool) => Cost) | null = null;
    return (c) => {
        try {
            of ||= costsOf(schedule, scheduledDb.listUpcoming().filter(r => r.id === schedule.id || !noChannel(r)), settings, openRow);
            return of(coordinator.poolOf(c.providerId) as Pool);
        } catch (e) { return none; } // never the reason a recording does not start
    };
}

/** The order providers are taken in: those that cost no other booking, first of them those that leave room for one held back for now too, then those that cost only
 * later ones; where one has wrong sound (#549), the good ones that did not just fail first, but never at the cost of another booking (D-98). */
function inOrder(route: Route, cost: (c: Candidate) => Cost, soundFirst = true): Test[] {
    const now = Date.now(), wrong = wrongSounds(now), good: Test = (c) => !(streamKey(c) in wrong) && !providerRouting.lastFailedAt(c, now);
    const free: Test[] = [(c) => !cost(c).some, (c) => !cost(c).any], later: Test[] = [(c) => !cost(c).earlier];
    if (!soundFirst || !route.candidates.some(c => streamKey(c) in wrong)) return [...free, ...later];
    return [free, later].flatMap(tests => [...tests.map((ok): Test => (c) => good(c) && ok(c)), ...tests]);
}

/**
 * Can a due booking record now without asking anybody, at no cost to another, as if no join held a connection? `pools`: where it could.
 * What a join holds is in the way until recordingEngine.makeWay stops it.
 */
async function hasFreeWay(schedule: ScheduledRow, settings: Settings): Promise<{ ok: boolean; pools: string[] }> {
    const route = await routeFor(schedule), best = inOrder(route, costOn(schedule, settings))[0]!;
    return { ok: route.candidates.some(c => best(c) && (isFree(c, settings) || (ingest.enabled(settings) && !!liveIngestFor(c)))), pools: route.candidates.map(c => coordinator.poolOf(c.providerId)) };
}

interface Way { join?: number; free?: number; ask?: number }
interface Place extends Way { beatenBy?: ScheduledRow }
/** The first way a due recording can go, by what each candidate costs. */
function wayFor(route: Route, schedule: ScheduledRow, settings: Settings, cost: (c: Candidate) => Cost): Way {
    const joinable = (c: Candidate): boolean => ingest.enabled(settings) && !!liveIngestFor(c);
    for (const ok of inOrder(route, cost)) {
        const join = route.candidates.findIndex(c => joinable(c) && ok(c));
        if (join >= 0) return { join };
        const free = bestCandidate(route, settings, ok);
        if (free >= 0) return { free };
    }
    const ask = askableCandidate(route, schedule, settings, c => !cost(c).earlier);
    return ask >= 0 ? { ask } : {};
}
/**
 * D-93: where a due recording goes. `join`: a shared connection already open for its channel (somebody watches it); `free`: a free
 * connection; `ask`: a provider whose viewer is asked. One that costs no other booking comes first, then one that costs only bookings
 * made later, among those that cost the same one with wrong sound last (inOrder). When every way costs one made first, that one is `beatenBy`: it would
 * find its only provider taken when it is due. It is the one lost on the way this recording takes once someone chooses it, when none comes before it.
 */
function placeFor(route: Route, schedule: ScheduledRow, settings: Settings): Place {
    const cost = costOn(schedule, settings), way = wayFor(route, schedule, settings, cost);
    const index = (w: Way): number => w.join ?? w.free ?? w.ask ?? -1;
    if (index(way) >= 0) return way;
    const chosen = route.candidates[index(wayFor(route, schedule, settings, c => ({ ...cost(c), earlier: null })))];
    const earlier = chosen && cost(chosen).earlier;
    return earlier ? { beatenBy: earlier } : {};
}
/** #137: the candidate whose shared connection a running recording has open under this key, or -1. */
const promisedOn = (route: Route, settings: Settings, joinKey: string | null): number =>
    (joinKey && ingest.enabled(settings) ? route.candidates.findIndex(c => liveIngestFor(c) && ingestKeyOf(c) === joinKey) : -1);
/** What a start is weighed with: the running recording's shared connection it could join, and whether no other slot is left. */
export interface Weighed { joinKey: string | null; full: boolean }
/** Where a due recording that may not simply join `joinKey` goes; with no slot left (`full`) that is its only way. */
function placeOf(route: Route, schedule: ScheduledRow, settings: Settings, { joinKey, full }: Weighed): Place {
    const promised = full ? promisedOn(route, settings, joinKey) : -1;
    if (promised < 0) return placeFor(route, schedule, settings);
    const { earlier } = costOn(schedule, settings)(route.candidates[promised]!);
    return earlier ? { beatenBy: earlier } : { join: promised };
}
/** The booking a due one waits to spare, as things are now (chooseProvider's `beatenBy`); nobody is asked and nothing is taken. */
async function sparedBy(schedule: ScheduledRow, settings: Settings, weighedNow: () => Weighed): Promise<ScheduledRow | null> {
    const route = await routeFor(schedule), weighed = weighedNow();
    return weighed.full && !weighed.joinKey ? null : placeOf(route, schedule, settings, weighed).beatenBy ?? null; // no slot: it waits for that
}

/** The first candidate whose provider has a connection no recording holds: the only kind a viewer can be asked to give up. -1: none. */
function askableCandidate(route: Route, schedule: ScheduledRow, settings: Settings, ok: Test): number {
    return route.candidates.findIndex(c => askable(c, schedule, settings) && ok(c));
}
const askable = (c: Candidate, schedule: ScheduledRow, settings: Settings): boolean => coordinator.leftByRecordings(c.providerId, settings, schedule.id) > 0;

function ingestKeyOf(candidate: Candidate): string | null {
    try { return ingest.keyOf(coordinator.poolOf(candidate.providerId), candidate.url); } catch (e) { return null; }
}

function liveIngestFor(candidate: Candidate): unknown {
    try { return ingest.liveFor(coordinator.poolOf(candidate.providerId), candidate.url); } catch (e) { return null; }
}

/**
 * #324: would this recording, on `route`, move to `c` if its feed ended now? Only a candidate of its own multi-provider
 * route (the same provider and channel), with a free connection for a recording or a live shared feed to join
 * (freeCandidate's rule).
 */
function recordingWouldUse(route: Route | null, c: Candidate | null, settings: Settings): boolean {
    if (!route || !route.multi || !c) return false;
    const mine = route.candidates.find(x => x.providerId === c.providerId && String(x.channelKey) === String(c.channelKey));
    if (!mine) return false;
    if (ingest.enabled(settings) && liveIngestFor(mine)) return true;
    return coordinator.canRecordFreely(mine.providerId, settings);
}

/**
 * Wave 5 (phase 5a, behind `sharedIngestEnabled`): a subscription to the shared ingest of this
 * candidate's stream, or null for today's path (the switch is off, or the ingest was refused:
 * not MPEG-TS, or the first connection failed - the usual path then meets the same answer).
 */
async function feedFor(settings: Settings, candidate: Candidate, route: Route | null, schedule: ScheduledRow, joinOnly: number | null = null,
    { noteTaken = () => {}, noteRefused = () => {}, trial = null }: { noteTaken?: () => void; noteRefused?: () => void; /** #558: only to try it (recordingMove.mts) */ trial?: { signal: AbortSignal; deadlineAt: number } | null } = {}): Promise<Feed | null> {
    if (candidate) refusedShared.delete(streamKey(candidate)); // what it answers now counts, not an earlier refusal
    if (!ingest.enabled(settings) || !candidate || !/^https?:/i.test(String(candidate.url || ''))) return null;
    try {
        const feed = await ingest.subscribe({ pool: coordinator.poolOf(candidate.providerId), url: candidate.url, channelKey: candidate.channelKey ?? null,
            userAgent: getUserAgent(settings), providerId: candidate.providerId ?? null, purpose: trial ? 'probe' : 'recording',
            channel: candidate.channelName ?? null, providerName: candidate.providerName ?? null, channelRef: candidate.channelRef ?? null,
            schedule: trial ? null : schedule, joinOnly, ...(trial ?? {}) });
        if (trial) return feed;
        // #324 (Codex high): a looping feed is ended for this recording only when it would move to that candidate.
        feed.loopFilter = (c) => recordingWouldUse(route, c, settings);
        feed.endOnLoop = isRetry(route, candidate);
        return feed;
    } catch (err) {
        console.warn(`[Recordings] Shared ingest not used for this recording: ${stripUrls((err as Error).message, [candidate.url])}`);
        if ((err as { ingestCancelled?: boolean }).ingestCancelled === true) noteTaken();
        if ((err as { providerReason?: boolean }).providerReason === true) { refusedShared.add(streamKey(candidate)); noteRefused(); }
        if ((err as { finite?: boolean }).finite === true) finiteAnswers.add(candidate); // #333: the direct capture's answer is likely a file too
        return null;
    }
}

/**
 * R11: a lease on a connection of this provider that canRecordFreely says is free, or null. requestForRecording takes it
 * when it allows, after its reclaim of abandoned and paused streams in that pool. When it said no, a connection may be
 * free all the same: counted again now, as what it released may have left a feed open for another recording. Nobody is asked.
 */
async function leaseOn(schedule: ScheduledRow, providerId: number, settings: Settings): Promise<{ verdict: Verdict; lease: Lease | null }> {
    const verdict = await coordinator.requestForRecording(schedule, settings, providerId);
    const lease = verdict.lease || (coordinator.canRecordFreely(providerId, settings) ? coordinator.takeLease(providerId, 'recording', { schedule }) : null);
    if (lease && !verdict.allowed) coordinator.clearPrompt(schedule.id);
    return { verdict, lease };
}

/**
 * #558: the connection a recording goes on with: a live feed to join (`joinId`), which costs none, or a lease, as at a
 * start (a paused viewer counted as free gives way, and nobody else is let in while it opens). null: none after all.
 */
async function connectionFor(schedule: ScheduledRow, candidate: Candidate, settings: Settings): Promise<{ lease: Lease | null; joinId: number | null } | null> {
    const joinId = ingest.enabled(settings) && liveIngestFor(candidate) ? ingest.openId(ingestKeyOf(candidate)!) : null;
    if (joinId !== null) return { lease: null, joinId };
    const { lease } = await leaseOn(schedule, candidate.providerId, settings);
    if (!lease) coordinator.clearPrompt(schedule.id); // a recording that goes on never asks
    return lease && { lease, joinId };
}

/**
 * The provider a due recording starts on, and the coordinator's verdict for it:
 * the first candidate with a free connection, without asking anybody; when none is
 * free, today's prompt flow on the first candidate a viewer holds (the 0158 timeout included).
 * With no backup configured, today's requestForRecording on the schedule's source.
 * `joinKey`: a running recording's shared connection it could join (keyToJoin). When that recording ends first (`outlasts`), this one
 * would then hold the connection by itself, so it is weighed like any other way (placeFor); with no slot left (`full`) it is the only one.
 */
async function chooseProvider(schedule: ScheduledRow, settings: Settings, joinKey: string | null = null,
    { outlasts = false, full = false }: { outlasts?: boolean; full?: boolean } = {}): Promise<Choice> {
    let route: Route;
    try {
        route = await routeFor(schedule);
    } catch (err) {
        // #567: a sync may bring the channel back: it waits, and no viewer is asked to stop for a channel nobody can find.
        if (isChannelGone(err) && !bookingWaits(schedule)) return { route: null, index: 0, verdict: { allowed: false, reason: CHANNEL_GONE } };
        // The channel cannot be resolved: as before, the coordinator is asked first and
        // the recording then fails in startRecording, where the resolve is tried again.
        return { route: null, index: 0, verdict: await coordinator.requestForRecording(schedule, settings, schedule.source_id) };
    }
    // Wave 5: a channel already being read by a shared ingest (somebody is watching it, or it
    // is recording already) is recorded from it: no connection, so nobody is asked anything.
    const joinTo = (index: number): Choice => ({ route, index, joinId: ingest.openId(ingestKeyOf(route.candidates[index]!)!),
        verdict: { allowed: true, reason: 'It joins a shared connection already open', lease: null } });
    // #137: a recording that may only join a running recording's ingest gets that candidate, not the first live one.
    const promised = promisedOn(route, settings, joinKey);
    if (promised >= 0 && !outlasts) return joinTo(promised);
    const place = placeOf(route, schedule, settings, { joinKey, full });
    if (place.join !== undefined) return joinTo(place.join);
    if (place.beatenBy) {
        coordinator.pausePrompt(schedule.id); // a viewer already asked would stop for nothing
        return { route, index: 0, beatenBy: place.beatenBy, verdict: { allowed: false, reason: coordinator.RECORDING_USING } };
    }
    if (!route.multi) {
        return { route, index: 0, verdict: await coordinator.requestForRecording(schedule, settings, schedule.source_id) };
    }
    const index = place.free ?? -1;
    if (index < 0) {
        const ask = place.ask ?? -1;
        if (ask < 0) { // recordings hold every one: nobody to ask
            coordinator.pausePrompt(schedule.id);
            return { route, index: 0, verdict: { allowed: false, reason: coordinator.RECORDING_USING } };
        }
        return { route, index: ask, verdict: await coordinator.requestForRecording(schedule, settings, route.candidates[ask]!.providerId) };
    }
    // Free: requestForRecording is still called, for its reclaim of abandoned streams in
    // that pool. It can only say no when the pool is one live viewer plus abandoned
    // streams at a limit above 1 (there is a free connection, so the recording goes ahead
    // without a prompt either way), or when nothing it released came free.
    const { verdict, lease } = await leaseOn(schedule, route.candidates[index]!.providerId, settings);
    if (!lease) return { route, index, verdict };
    if (index > 0) {
        console.log(`[Recordings] Schedule #${schedule.id} records on ${route.candidates[index]!.providerName}: ` +
            `${route.candidates[0]!.providerName} ${hasWrongSound(route.candidates[0]!) ? 'has wrong sound for it' : 'has no free connection, or another recording needs it'}`);
    }
    return { route, index, verdict: { allowed: true, reason: verdict.allowed ? verdict.reason : 'A provider connection is free', lease } };
}

/**
 * #12, #133: of these ingest keys (the running recordings'), the one this schedule would join: a candidate of its resolved route has a
 * live shared ingest with that key, so recording it costs no connection. null otherwise (sharing off, nothing recording, the
 * channel's URL changed since, or it cannot be resolved).
 */
async function keyToJoin(schedule: ScheduledRow, settings: Settings, keys: Set<string | null | undefined>): Promise<string | null> {
    if (!ingest.enabled(settings) || !keys.size) return null;
    let route: Route;
    try { route = await routeFor(schedule); } catch (e) { return null; }
    for (const candidate of route.candidates) {
        const key = liveIngestFor(candidate) ? ingestKeyOf(candidate) : null;
        if (key && keys.has(key)) return key;
    }
    return null;
}

/** The provider an upcoming recording's viewer warning is about; undefined when none is needed. */
async function announceProviderFor(schedule: ScheduledRow, settings: Settings): Promise<number | undefined> {
    let route: Route;
    try { route = await routeFor(schedule); } catch (e) { return isChannelGone(e) && !bookingWaits(schedule) ? undefined : schedule.source_id; }
    if (!route.multi) return schedule.source_id;
    const { ask } = placeFor(route, schedule, settings);
    return ask === undefined ? undefined : route.candidates[ask]!.providerId;
}

export {
    forgetGone, hasFreeWay,
    bookingWaits, channelIdentity, resolveStreamUrl, routeFor, nextCandidate, nextWay, isFree, onFailed, failedAt, streamKey, noteRead, readsAnyway, refusedRetry, connectionFor, ingestKeyOf, liveIngestFor, recordingWouldUse, feedFor,
    CHANNEL_GONE, GONE_MS, lookForChannels, noChannel, waitsForChannel, openRow, ruledOut, chooseProvider, sparedBy, keyToJoin, announceProviderFor, finiteAnswers, noteStream, noteWrongSound, hasWrongSound, hasGoodCopy
};
