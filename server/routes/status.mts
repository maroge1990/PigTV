/**
 * GET /api/status (admin; 0124, roadmap W2.2)
 *
 * One read of what the server is doing, for the web app's Status page:
 *   build        the build identity (server/version.mts)
 *   sessions     live HLS sessions: id, channel name (looked up from the session's
 *                stream identity, else "unknown"), owner key and its name (#19), video/audio copy or
 *                encode, segment type, uptime, idle seconds, ffmpeg status
 *   recordings   { active: [...], upcoming: [the next 5 scheduled] }
 *   events       the last 50 play-start / play-end / failure events, newest first
 *                (services/playbackEvents.js)
 *   leastReliable up to 10 channels with failed starts or stalls in the last 7 days:
 *                name, attempts, failures, stalls, minutes watched, stalls/hour,
 *                median first picture, health, score (services/channelHealth.js)
 *   sync         per source and feed: status, last sync, error text
 * GET /api/status/backup/latest (#45, admin): the newest backup as a download.
 *
 *   crashes      #44: crash restarts in the last 24 h, the last one's time, kind and error name
 *   disk         free/total bytes of the transcode cache (the tmpfs) and of the
 *                recordings volume
 *
 * Never a provider URL: every field is picked explicitly (no row or session is
 * passed through whole), and the finished document is scrubbed of anything
 * URL-shaped as a last line of defence - a sync error or ffmpeg message can quote
 * the URL it failed on.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pipeline } from 'node:stream';
import express from 'express';
import { requireAuth, requireAdmin } from '../auth.mts';
import { databasePath, getDb } from '../db/sqlite.mts';
import * as db from '../db.mts';
import * as crashLog from '../services/crashLog.mts';
import * as dbBackup from '../services/dbBackup.mts';
import { describeClient } from '../services/deviceAuth.mts';
import * as loopDelay from '../services/loopDelay.mts';
import * as transcodeSession from '../services/transcodeSession.mts';
import * as playbackEvents from '../services/playbackEvents.mts';
import { stableChannelId } from '../services/stableIds.mts';
import * as channelHealth from '../services/channelHealth.mts';
import * as sportsFixtures from '../services/sportsFixtures.mts';
import * as providerRouting from '../services/providerRouting.mts';
import * as providerAccounts from '../services/providerAccounts.mts';
import * as streamCoordinator from '../services/streamCoordinator.mts';
import * as recorderStart from '../services/recorderStart.mts';
import * as recordingEngine from '../services/recordingEngine.mts';

const lazyRequire = createRequire(import.meta.url);
const router = express.Router();

router.use(requireAuth, requireAdmin);

const URLISH = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

/** Every string in `value`, with anything URL-shaped replaced. */
function scrubUrls(value: unknown): unknown {
    if (typeof value === 'string') return value.replace(URLISH, '[url removed]');
    if (Array.isArray(value)) return value.map(scrubUrls);
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value)) out[k] = scrubUrls(v);
        return out;
    }
    return value;
}

/** The channel a session is playing, by the identity of its URL; null when not found. */
function channelNameForUrl(url: string): string | null {
    try {
        const id = stableChannelId(url);
        if (!id) return null;
        const row = getDb().prepare<[string], { name: string }>(`
            SELECT name FROM playlist_items WHERE stable_id = ? AND type = 'live' ORDER BY sort_order LIMIT 1
        `).get(id);
        return row?.name || null;
    } catch (e) {
        return null;
    }
}

/**
 * A live session as transcodeSession keeps it, and a recording as the engine lists it: only what this page reads
 * (those modules are not TypeScript yet).
 */
interface Session {
    process?: { exitCode: number | null; signalCode: string | null; killed: boolean } | null;
    status: string; error?: string | null; purpose?: string;
    options?: { channelName?: string; videoMode?: string; audioMode?: string; segmentType?: string };
}
interface RecordingRow {
    id: number; title: string; channel_name?: string | null; status: string; program_start: number; program_end: number;
    pre_buffer_min?: number | null; post_buffer_min?: number | null; error?: string | null;
    providerId?: number | null; source_id?: number | null; ingestKey?: string | null;
}
/** What holds a provider connection, by itself or on a shared ingest. */
type Holder = { providerId?: number | null; ingestKey?: string | null };

function ffmpegState(session: Session): string {
    const proc = session.process;
    const running = !!proc && proc.exitCode === null && proc.signalCode === null && !proc.killed;
    if (running) return session.status === 'running' ? 'running' : `running (${session.status})`;
    if (session.status === 'error') return 'exited with an error';
    if (session.status === 'stopped') return 'stopped';
    return proc ? 'exited' : 'not started';
}

function providerName(providerId: unknown): string | null {
    if (providerId === null || providerId === undefined) return null;
    try {
        const id = Number(providerId);
        // #299: the name lives in the row's JSON data; read it from the cached parsed list.
        const src = db.sources.listParsed().find(x => Number(x.id) === id);
        return src?.name || null;
    } catch (e) {
        return null;
    }
}

/**
 * #19 (0364): who an owner key (streamCoordinator.ownerKey) is: a paired device by its name and what its app last said
 * it was ("PigTV tvOS (Apple TV, PigTV 84)"), a password login by its username. Read once per status request.
 */
function ownerNamesRead(): Map<string, string> {
    const names = new Map<string, string>();
    try {
        for (const d of getDb().prepare<[], { id: string; name: string | null; platform: string; app_client: string | null }>('SELECT id, name, platform, app_client FROM devices').all()) {
            const app = describeClient(d.app_client);
            const what = app?.build ? [app.kind || app.model, `PigTV ${app.build}`].filter(Boolean).join(', ') : (app?.text || d.platform);
            names.set(`device:${d.id}`, `${d.name || 'Unnamed device'}${what ? ` (${what})` : ''}`);
        }
        for (const u of getDb().prepare<[], { id: number; username: string }>('SELECT id, username FROM app_users').all()) names.set(`user:${u.id}`, u.username);
    } catch (e) { /* the raw key is shown instead */ }
    return names;
}

/**
 * I-6 (#273): the collapsed Status page polls every 5 s; these answers change slowly, so each runs at most once per TTL.
 * `now` is injectable so a test can expire a memo; `.clear()` drops the stored answer.
 */
let memoClock: () => number = Date.now;
function memo<T>(fn: () => T, ttlMs: number): (() => T) & { clear: () => void } {
    let at = -Infinity, value: T | undefined;
    const wrapped = () => {
        const t = memoClock();
        if (t - at >= ttlMs || t < at) { value = fn(); at = t; }
        return value as T;
    };
    wrapped.clear = () => { at = -Infinity; value = undefined; };
    return wrapped;
}
const OWNER_NAMES_TTL_MS = 10000; // short on purpose: a newly paired device should show its name quickly
const SLOW_TTL_MS = 60000;
const ownerNames = memo(ownerNamesRead, OWNER_NAMES_TTL_MS);

const withOwnerName = (names: Map<string, string>) => <R extends { owner?: string | null }>(row: R) => ({ ...row, ownerName: (row.owner && names.get(row.owner)) || null });

function liveSessions() {
    const now = Date.now();
    return transcodeSession.getAllSessions().map((summary: any) => {
        // peek, not get: looking at a stream must not make it look watched (0190).
        const session = transcodeSession.peekSession(summary.id);
        const options = session?.options || {};
        return {
            id: summary.id,
            // 0190: the name the resolve gave it. Guessing from the address only finds a
            // primary channel, so every play on a backup read "unknown".
            channel: options.channelName || channelNameForUrl(summary.url) || 'unknown',
            owner: summary.owner || null,
            providerId: summary.providerId ?? null,
            provider: providerName(summary.providerId),
            video: options.videoMode === 'copy' ? 'copy' : 'encode',
            audio: options.audioMode === 'copy' ? 'copy' : (options.audioMode === 'encode' ? 'encode' : 'auto'),
            segmentType: options.segmentType || null,
            height: options.height || null,
            uptimeSec: Math.round((now - summary.startTime) / 1000),
            idleSec: Math.round(summary.idleMs / 1000),
            status: summary.status,
            ffmpeg: session ? ffmpegState(session) : 'unknown',
            error: session?.error || null
        };
    });
}

function recordingSummary(r: RecordingRow) {
    return {
        id: r.id,
        title: r.title,
        channel: r.channel_name || null,
        status: r.status,
        programStart: r.program_start,
        programEnd: r.program_end,
        preBufferMin: r.pre_buffer_min || 0,
        postBufferMin: r.post_buffer_min || 0
    };
}

function recordings() {
    const engine = lazyRequire('../services/recordingEngine.mts');
    // 0177: a recording now names the provider whose connection it holds.
    const active = engine.listActive().map((r: RecordingRow) => ({ ...recordingSummary(r), provider: providerName(r.providerId) }));
    const activeIds = new Set(active.map((r: RecordingRow) => r.id));
    const upcoming = engine.listScheduled()
        .filter((r: RecordingRow) => !activeIds.has(r.id) && r.status !== 'recording')
        .slice(0, 5)
        .map(recordingSummary);
    return { active, upcoming };
}

/** Missed/failed schedules from the last 7 days (0156), same list the Recordings page shows. */
function recentProblems() {
    const engine = lazyRequire('../services/recordingEngine.mts');
    return engine.listScheduled({ includeRecent: true })
        .filter((r: RecordingRow) => r.status === 'missed' || r.status === 'failed')
        .map((r: RecordingRow) => ({ ...recordingSummary(r), error: r.error || null }));
}

/** The last recordings-folder health check (0157): missing, not writable, an
 *  unmounted share masquerading as a tiny filesystem, or low on space. */
function recordingsFolderHealth() {
    const engine = lazyRequire('../services/recordingEngine.mts');
    const h = engine.getFolderHealth();
    return {
        ok: h.ok, problem: h.problem, root: h.root,
        freeBytes: h.freeBytes, totalBytes: h.totalBytes, checkedAt: h.checkedAt
    };
}

async function syncStatus() {
    const sources = await db.sources.getAll();
    const rows = getDb().prepare<[], { source_id: number; type: string; status: string; last_sync: number | null; error: string | null }>('SELECT source_id, type, status, last_sync, error FROM sync_status').all();
    const reach = lazyRequire('../services/syncService.mts').default.guideAhead(); // #11: how far each live guide reaches
    return sources.map(source => ({
        sourceId: source.id,
        name: source.name,
        type: source.type,
        enabled: !!source.enabled,
        guideUntil: reach.get(source.id) ?? null,
        feeds: rows.filter(r => r.source_id === source.id).map(r => ({
            type: r.type,
            status: r.status,
            lastSync: r.last_sync,
            error: r.error ? String(r.error).slice(0, 300) : null
        }))
    }));
}

function diskAt(dir: string): { available: boolean; freeBytes?: number; totalBytes?: number } {
    try {
        if (!dir || !fs.existsSync(dir)) return { available: false };
        const s = fs.statfsSync(dir);
        return { available: true, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    } catch (e) {
        return { available: false };
    }
}

const leastReliable = memo(() => {
    try {
        return channelHealth.leastReliable({ limit: 10 });
    } catch (e) {
        return [];
    }
}, SLOW_TTL_MS);
/**
 * #653: a part that cannot be read is null and the rest of the page is still there: with a full disk the page failed
 * whole, when it was needed most. Its reason goes to the log (the message only).
 */
function part<T>(name: string, read: () => T): T | null {
    try { return read(); } catch (err) {
        console.warn(`[Status] The ${name} could not be read:`, (err as Error).message);
        return null;
    }
}
/** The recordings' tables may not be there yet while the recorder cannot start: none are listed then, and `recorder` says why. */
function whileStarting<T>(read: () => T, none: T): T {
    if (recorderStart.state().running !== false) return read();
    return part('recordings', read) ?? none;
}
const interruptionsSummary = memo(() => part('interruptions', () => lazyRequire('../services/playbackInterruptions.mts').summary()), SLOW_TTL_MS);
const memos = [ownerNames, leastReliable, interruptionsSummary];

/** For tests: drop every memo (and the clock override). */
function _resetMemo(clock?: () => number): void {
    memoClock = clock || Date.now;
    for (const m of memos) m.clear();
    try { lazyRequire('../services/recordingSegments.mts')._resetFreeBytes?.(clock); } catch (e) { /* not loaded */ }
}

/** A recording's provider: the one it was started on, else its schedule's source. */
const recordingProviderId = (r: RecordingRow): number | null => (r.providerId !== undefined ? r.providerId : (r.source_id ?? null));

/**
 * Bug 9 (0226): the provider connections in use on `id`. Sessions and recordings that read one shared
 * ingest (Wave 5, the same `ingestKey`) hold one connection between them, as the coordinator's pools
 * count them; everything else holds its own.
 */
function connectionsUsed(id: number, sessions: Holder[], recordings: RecordingRow[]): number {
    const ingests = new Set();
    let own = 0;
    const count = (x: Holder): void => { if (x.ingestKey) ingests.add(x.ingestKey); else own++; };
    for (const s of sessions) if (s.providerId === id) count(s);
    for (const r of recordings) if (recordingProviderId(r) === id) count(r);
    return own + ingests.size;
}

/** P8: Provider status for the Status page and admin reminder banner. */
function providersStatus(settings = {}) {
    try {
        const snapshot = providerRouting.snapshot();
        const activeStreams = streamCoordinator.activeStreams();
        const activeRecordings = recordingEngine.listActive();
        // I-4 (#273): the sources' one parsed list, not a SELECT per provider per poll. Read only.
        const sources = db.sources.listParsed();

        return (snapshot.providers || []).map((prov: any) => {
            const id = Number(prov.id);
            const used = connectionsUsed(id, activeStreams, activeRecordings);

            const account = providerAccounts.getAccount(id);
            const source = sources.find(s => Number(s.id) === id) || null;
            const expInfo = providerAccounts.expiryInfo(source, account);
            const limit = streamCoordinator.providerLimit(id, settings);
            const expired = providerAccounts.isExpired(source, account);

            return {
                id,
                name: prov.name,
                role: prov.role || 'primary',
                enabled: source?.enabled !== false,
                state: prov.state || 'up',
                downUntil: prov.downUntil || null,
                connections: { used, limit },
                expiresAt: expInfo.at || null,
                expirySource: expInfo.from || null,
                expired,
                accountCheckedAt: account?.checked_at || null,
                // null until the account was first read (SQLite stores ok as 0/1)
                accountOk: account && account.checked_at ? account.ok === 1 || (account.ok as unknown) === true : null
            };
        });
    } catch (e) {
        return [];
    }
}

/** R16: each provider's connections with what each is for. A new purpose string just flows through. */
function connectionUse(providers: ReturnType<typeof providersStatus>) {
    const out: Record<number, { purpose: string; channel: string | null; ageSec: number | null; shared?: boolean }[]> = {};
    try {
        const sessions = streamCoordinator.activeStreams();
        for (const s of sessions) {
            const id = s.providerId;
            if (id === null || id === undefined) continue;
            const purpose = String(transcodeSession.peekSession(s.id)?.purpose || (s.standby ? 'standby' : 'viewer')).slice(0, 24);
            (out[id] ||= []).push({ purpose, channel: transcodeSession.peekSession(s.id)?.options?.channelName || null, ageSec: Math.round((Date.now() - s.startTime) / 1000),
                ...(s.ingestKey ? { shared: true } : {}) }); // bug 9: on a shared connection (Wave 5)
        }
        for (const r of recordingEngine.listActive()) {
            const id = recordingProviderId(r);
            if (id === null || id === undefined) continue;
            (out[Number(id)] ||= []).push({ purpose: 'recording', channel: r.channel_name || null, ageSec: null,
                ...(r.ingestKey ? { shared: true } : {}) });
        }
    } catch (e) { /* the table just stays empty */ }
    return providers.map((p: any) => ({ ...p, uses: out[p.id] || [] }));
}

function preparationQueue() {
    try { return recordingEngine.nativeQueueStatus(); } catch (e) { return null; }
}

router.get('/', async (req, res) => {
    try {
        const settings = await db.settings.get();
        const names = ownerNames();
        // #129 (0370): ?details=0 (the page with "Show details" closed) skips what only the details draw.
        const full = req.query.details !== '0';
        const detail = <T,>(read: () => T): T | undefined => (full ? read() : undefined);
        const status = {
            generatedAt: Date.now(),
            mediaTools: req.app.locals.mediaTools || null,
            // #44 (0896): crash restarts: { last24h, lastAt, lastName, lastKind } from data/crashes.jsonl (never the message).
            crashes: (() => { try { return crashLog.summary(); } catch (e) { return null; } })(),
            build: lazyRequire('../version.mts').default,
            providers: connectionUse(providersStatus(settings)),
            sessions: liveSessions().map(withOwnerName(names)),
            recordings: whileStarting(recordings, { active: [], upcoming: [] }),
            recentProblems: whileStarting(recentProblems, []),
            recordingsFolder: recordingsFolderHealth(),
            // #653: { running, since, reason }: false while it cannot start, when nothing records
            recorder: recorderStart.state(),
            events: detail(() => playbackEvents.recent().map(withOwnerName(names))),
            // #36 (0487): the median and p90 of each step of a start (the Apple client's phases)
            startTiming: detail(() => lazyRequire('../services/startPhases.mts').summary(playbackEvents.recent())),
            // 0133 (C-G): the channels that failed to start most in the last 7 days.
            leastReliable: leastReliable(),
            // 0188: streams lost mid-play in the last 7 days, and how long they took to come back.
            interruptions: interruptionsSummary(),
            // 0189: streams a relay is keeping going (Settings: In-stream recovery), and their standbys.
            relay: detail(() => { const r = lazyRequire('../services/streamRelay.mts'); return { ...r.modeOf(settings), streams: r.list() }; }),
            // Wave 5: shared ingests (one provider connection each), their subscribers, buffer and rate.
            ingest: detail(() => { try { return { enabled: settings.sharedIngestEnabled === true, ...lazyRequire('../services/ingest.mts').status() }; } catch (e) { return null; } }),
            // R7 data (0287): each channel's worst lag behind real time per provider, last 30 days.
            feedLag: detail(() => {
                try { return { limitSec: lazyRequire('../services/feedLagLimit.mts').baseOf(lazyRequire('../services/ingest.mts').tuning.behindMs) / 1000, channels: lazyRequire('../services/feedLag.mts').summary() }; } catch (e) { return null; }
            }),
            // 0161 (C-I): ESPN fixture coverage, per league - last successful fetch, fixture
            // count, last error. Never a URL (sportsFixtures.statusSummary never puts one in).
            sportFixtures: detail(() => part('fixtures', () => sportsFixtures.statusSummary())),
            // R09: the sport event list's builds (on a worker thread): count, last build time, the
            // worst event-loop stall seen during it, and how long the served list has been stale.
            sportEvents: detail(() => part('sport events', () => lazyRequire('../services/sportsEvents.mts').status())),
            // R16: the recording preparation queue (0193), and the server's own event-loop lateness.
            preparation: detail(preparationQueue),
            // R3: segmented recordings' appdata folder and what is still in it (being recorded, being
            // finished, waiting for the recordings folder, or failed with its segments kept).
            segmentedRecordings: (() => { try { return { enabled: settings.segmentedRecordings === true, ...lazyRequire('../services/recordingSegments.mts').status() }; } catch (e) { return null; } })(),
            loopDelay: detail(() => loopDelay.summary()),
            // #29: the score collector's time on the event loop and bytes per tick (timing and sizes only).
            // #238: and how often it fetches now, and why ({ everySec, why }).
            sportCollector: detail(() => ({ ...lazyRequire('../services/sportCollectorCost.mts').summary(),
                cadence: lazyRequire('../services/sportsDashboard.mts').cadence() })),
            // #272: the event-list rebuild and the fixture refresh: { running, why, idleSince } each (idle = a pass skipped).
            sportLoops: detail(() => part('sport loops', () => lazyRequire('../services/sportDemand.mts').status())),
            sync: await syncStatus(),
            // Plan B1 (0216): catch-up as each provider flags it (tv_archive), from the last raw fetch.
            catchup: detail(() => {
                try {
                    return lazyRequire('../services/rawChannels.mts').archiveSummary()
                        .map((r: { sourceId: number }) => ({ ...r, provider: providerName(r.sourceId) }));
                } catch (e) { return []; }
            }),
            // R12: the database copies in data/backups (file name, why, when, size; never a path).
            backups: (() => {
                try {
                    return dbBackup.list(databasePath())
                        .map(({ file, reason, at, bytes, compressed }) => ({ file, reason, at, bytes, compressed }));
                } catch (e) { return []; }
            })(),
            // #43 (0897): a copy waiting for plays to end, the last nightly run (late or forced), the second copy's state.
            backupState: (() => { try { return dbBackup.status(); } catch (e) { return null; } })(),
            disk: detail(() => ({
                transcodeCache: diskAt(transcodeSession.CACHE_DIR),
                // #8: the share's line is cached and refreshed off the event loop; a request never touches the share.
                recordings: lazyRequire('../services/shareFs.mts').diskInfo(settings.recordingsPath || '/app/recordings')
            }))
        };
        res.set('Cache-Control', 'no-store');
        res.json(scrubUrls(status));
    } catch (err) {
        console.error('[Status] failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not read the server status' });
    }
});

/**
 * #45 (0898): the newest database backup as a download. Admin only, by the same bearer header as every other call here
 * (router.use above; requireAuth never reads a query token). It holds the providers' logins: the web app warns before
 * it asks. One download at a time (429 meanwhile). An audit line names who, when, the file name and its size; never a
 * path or anything in it. No parameter is read: only the newest regular file in data/backups can be sent.
 */
let backupDownloading = false;
router.get('/backup/latest', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (backupDownloading) return res.status(429).set('Retry-After', '30').json({ error: 'A backup download is already in progress' });
    const entry = dbBackup.openNewest(databasePath());
    if (!entry) return res.status(404).json({ error: 'No backup yet' });
    backupDownloading = true;
    let released = false;
    const release = () => { if (!released) { released = true; backupDownloading = false; } };
    res.once('close', release);
    res.set({
        'Content-Type': entry.compressed ? 'application/gzip' : 'application/vnd.sqlite3',
        'Content-Length': String(entry.size),
        'Content-Disposition': `attachment; filename="${entry.file}"`,
        'X-Content-Type-Options': 'nosniff'
    });
    const who = String(req.user?.username || `user ${req.user?.id}`).replace(/[^\w.@ -]/g, '?').slice(0, 64);
    console.log(`[Audit] Backup downloaded by ${who} at ${new Date().toISOString()}: ${entry.file}, ${entry.size} bytes`);
    // pipeline() destroys the file stream (closing its descriptor) when the client goes away mid-download.
    pipeline(fs.createReadStream(null as unknown as string, { fd: entry.fd, autoClose: true }), res, release);
});

export default Object.assign(router, { _scrubUrls: scrubUrls, _resetMemo });
