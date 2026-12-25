import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import { stripBadgeSuffix } from './textCleanup.mts';
import { bumpLibraryRev } from './libraryRev.mts';
import { refreshChannelNumbers } from './channelNumbers.mts';
import { stableChannelId, providerStreamId, summarise } from './stableIds.mts';
import * as dbApi from '../db.mts';
import type { Source } from './providerFields.mts'; // For source config and settings
import * as xtreamApi from './xtreamApi.mts';
import * as redactApi from '../redact.mts'; // #315: logged error texts carry no host or port
import * as providerLabels from '../providerLabel.mts';
import * as m3uParser from './m3uParser.mts';
import * as backupChannels from './backupChannels.mts';
import * as goneGroups from './goneGroups.mts';
import * as hiddenChannels from './hiddenChannels.mts';
import * as epgParser from './epgParser.mts';
import * as feedCheck from './feedCheck.mts';
import * as guideReach from './guideReach.mts';
import * as channelLinks from './channelLinks.mts';
import * as rawChannels from './rawChannels.mts';
import { dropRows } from './providerRemoval.mts';
import * as providerPromotion from './providerPromotion.mts';
import * as epgMapping from './epgMapping.mts';
import { SHRINK, checkBackupSize, checkPlaylistSize, debugSync, heldError, logMemory, rememberBackupSize, rememberPlaylistSize } from './syncChecks.mts';
import { RELINK_OWED_KEY, oweRelink, payRelink, readRelinkOwed, relinkIsOwed } from './relinkDebt.mts';
import { dropGuide, dropRetired, epgCoverageLine, guideGoesLive, loadEpgFile, primaryGuideIsIn, programmeData } from './guideWrite.mts';
import { addUnlistedChannels, dropBackupRows, dropLibraryRows, fetchOverlay, purgeStaleItems, saveCategories, saveStreams } from './channelWrite.mts';
import { createRequire } from 'node:module';

const { getDb } = sqlite;
const { settings } = dbApi;
const sources = dbApi.sources;
const { stripUrls } = redactApi;
const { providerLabel } = providerLabels;

// Modules loaded when first needed, not at start-up, as before (they are not converted yet).
const lazyRequire = createRequire(import.meta.url);

// #237: what a sync that found its playlist or guide unchanged returns.
const UNCHANGED = Object.freeze({ unchanged: true });

// Sync tracking
const activeSyncs = new Set(); // sourceId
const syncEnds = new Map<number, Promise<void>>(); // sourceId -> its running sync, ended or not

// I-7 (#273): mixed into the result fingerprints (a backup's rows, an Xtream primary's answers). Bump it when the way
// channel rows are derived from a provider's answer changes (names, stream ids, guide ids...), so the next scheduled
// sync rewrites an otherwise unchanged list instead of keeping rows the old code derived. Not used by the M3U
// primary's byte fingerprint (feedCheck.fetchFeed).
const RESULT_FINGERPRINT_VERSION = 1;

/** A sync under way: how it was asked for, the settings it reads with, and whether it has begun to write the library's channels. */
interface Running { options: SyncOptions; source: Source | null; wrote?: boolean }

/** What a provider is read with; its name and place in the order do not matter. */
const settingsOf = ({ name, role, priority, enabled, updated_at, created_at, ...rest }: Source): string => JSON.stringify(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b)));

/** Whether a provider is on and has the settings it was read with. */
function asRead(source: Source): boolean {
    const now = sources.listParsed().find(s => s.id === source.id);
    return !!now?.enabled && settingsOf(now) === settingsOf(source);
}

// #11 (0350): the scheduled sync runs at fixed local times (04:30, then every `epgRefreshInterval` hours from it), not
// on an uptime timer that every redeploy reset; a source whose playlist or guide failed (or was held) is retried
// after 15 min, 1 h and 3 h; and a guide that reaches less than 36 h ahead is raised on Status and by webhook.
const SCHEDULE = { hour: 4, minute: 30, retriesMs: [15 * 60e3, 60 * 60e3, 3 * 3600e3],
    guideShortMs: 36 * 3600e3, guideCheckMs: 60 * 60e3 }; // not frozen: tests shorten the retries

/** The next scheduled run after `now`: local 04:30 plus whole multiples of `intervalHours` (DST-safe: local hours). */
function nextRunAt(now: number, intervalHours: number) {
    const d = new Date(now);
    d.setDate(d.getDate() - 1);
    d.setHours(SCHEDULE.hour, SCHEDULE.minute, 0, 0);
    while (d.getTime() <= now) d.setHours(d.getHours() + intervalHours);
    return d.getTime();
}

/** What a caller may ask of a sync. */
interface SyncOptions { ifChanged?: boolean; acceptSmaller?: boolean; retry?: boolean; channelsOnly?: boolean }
interface Held { held?: boolean }
type Publish = (complete?: boolean) => void;

class SyncService {
    declare _syncTimer: NodeJS.Timeout | null;
    declare _currentInterval: number | null;
    declare _retries: Map<number, { attempt: number; timer: NodeJS.Timeout }>;
    declare _guideTimer: NodeJS.Timeout | null;
    declare _guideAhead: Map<number, number>;
    declare _guideAlerted: Set<number>;
    declare resultFingerprintVersion: number;
    declare _relinkRuns: number;
    declare _switching: { id: number; done: Promise<void> } | null;
    declare _waitingForTurn: Set<number>;
    declare _queued: Map<number, { options: SyncOptions; run: Promise<void> }>;
    declare _running: Map<number, Running>;
    declare _relinkDeferred: { pending: boolean } | null | undefined;
    declare _batchDepth: number | undefined;
    declare _globalDepth: number | undefined;

    constructor() {
        this._syncTimer = null;   // Server-side sync timer
        this._currentInterval = null;
        this._retries = new Map(); // #11: sourceId -> { attempt, timer }
        this._guideTimer = null;
        this._guideAhead = new Map(); // #11: sourceId -> how far its live guide reaches (ms)
        this._guideAlerted = new Set();
        this.resultFingerprintVersion = RESULT_FINGERPRINT_VERSION; // I-7: a test may change it
        this._switching = null; // turnToSwitch
        this._waitingForTurn = new Set();
        this._queued = new Map(); // syncSource: held up by another's turn, or by its own sync under way
        this._running = new Map(); // syncSource: how each sync under way was asked for, and the settings it reads with
        this._relinkRuns = 0; // I-7: relinks attempted, so a sync knows whether it already tried one
    }

    /** I-7: a result fingerprint (backup rows, Xtream answers), carrying the version of how rows are derived. */
    resultFingerprint(value: Record<string, unknown>) {
        return feedCheck.fingerprint({ v: this.resultFingerprintVersion, ...value });
    }

    /** #635: the same for whole lists of channels: 56,000 in one piece hold the server for 0.1 s and more. Another hash than resultFingerprint's. */
    async resultFingerprintInSlices(lists: Record<string, unknown[] | null>) {
        return feedCheck.fingerprintInSlices({ v: [this.resultFingerprintVersion], ...lists });
    }

    /**
     * Start the server-side sync timer based on settings
     * Should be called once on server startup after initial sync
     */
    async startSyncTimer() {
        const currentSettings = await settings.get();
        const intervalHours = parseInt(currentSettings.epgRefreshInterval) || 0;
        this.startGuideWatch();

        // If interval is 0, don't start timer (manual only mode)
        if (intervalHours <= 0) {
            console.log('[Sync] Auto-sync disabled (manual only mode)');
            this.stopSyncTimer();
            this._currentInterval = 0;
            return;
        }

        // Don't restart if interval hasn't changed and timer exists
        if (this._currentInterval === intervalHours && this._syncTimer) {
            console.log(`[Sync] Timer already running for ${intervalHours} hours, not restarting`);
            return;
        }

        this.stopSyncTimer();
        this._currentInterval = intervalHours;
        let mine: NodeJS.Timeout | null = null;
        const schedule = () => {
            const next = nextRunAt(Date.now(), intervalHours);
            console.log(`[Sync] Next scheduled sync at: ${new Date(next).toLocaleString()} (every ${intervalHours} h from 04:30)`);
            this._syncTimer = mine = setTimeout(async () => {
                console.log('[Sync] Scheduled sync triggered');
                // #655: only while it is still the timer: an interval changed while this sync ran has started its own
                try { await this.syncAll({ retry: true, ifChanged: true }); } finally { if (mine && this._syncTimer === mine) schedule(); }
            }, Math.max(1000, next - Date.now()));
            if (this._syncTimer.unref) this._syncTimer.unref();
        };
        schedule();
    }

    /**
     * Stop the server-side sync timer
     */
    stopSyncTimer() {
        if (this._syncTimer) {
            clearTimeout(this._syncTimer);
            this._syncTimer = null;
        }
    }

    /** #11: the sync row(s) of a source that failed or were held at its last attempt. */
    failedFeeds(sourceId: number) {
        return getDb().prepare(`SELECT type, status FROM sync_status WHERE source_id = ? AND status IN ('error', 'held')`).all(sourceId);
    }

    /**
     * #11: sync a source; when its playlist or guide failed (or was held), try again after 15 min, 1 h and 3 h.
     * A later success, or a new scheduled run, ends the series.
     */
    async syncWithRetry(sourceId: number, attempt = 0, options: SyncOptions = {}): Promise<void> {
        const pending = this._retries.get(sourceId);
        if (pending) { clearTimeout(pending.timer); this._retries.delete(sourceId); }
        if (!await sources.getById(sourceId)) return; // deleted while it waited to be tried again
        await this.syncSource(sourceId, options);
        const failed = this.failedFeeds(sourceId);
        if (!failed.length || attempt >= SCHEDULE.retriesMs.length) return;
        const delay = SCHEDULE.retriesMs[attempt]!;
        console.warn(`[Sync] Source ${sourceId}: ${failed.map((f: any) => `${f.type} ${f.status}`).join(', ')}; trying again in ${Math.round(delay / 60e3)} min`);
        const timer = setTimeout(() => { this.syncWithRetry(sourceId, attempt + 1, options).catch(console.error); }, delay);
        if (timer.unref) timer.unref();
        clearTimeout(this._retries.get(sourceId)?.timer); // another who waited for the same sync
        this._retries.set(sourceId, { attempt: attempt + 1, timer });
    }

    /** #11: how far each source's live guide reaches (guideReach.mts), re-read after syncs and hourly. */
    guideReach(): Map<number, number> {
        const live = getDb().prepare<[], { id: number; gen: number }>('SELECT source_id AS id, active_gen AS gen FROM epg_state').all();
        return new Map(live.map(s => [s.id, guideReach.endsOf(s.id, s.gen)] as const).filter(([, ends]) => ends.length)
            .map(([id, ends]) => [id, guideReach.reachOf(ends)]));
    }

    /** #11: raise a guide reaching less than 36 h ahead (webhook once per episode); Status reads `guideAhead()`. */
    async checkGuide(now = Date.now()) {
        let reach;
        try { reach = this.guideReach(); } catch (e) { return; }
        this._guideAhead = reach;
        const all = await sources.getAll();
        for (const source of all) {
            if (!source.enabled || !reach.has(source.id)) continue;
            const short = reach.get(source.id)! - now < SCHEDULE.guideShortMs;
            if (!short) { this._guideAlerted.delete(source.id); continue; }
            if (this._guideAlerted.has(source.id)) continue;
            this._guideAlerted.add(source.id);
            const hours = Math.max(0, Math.round((reach.get(source.id)! - now) / 3600e3));
            try {
                lazyRequire('./notify.mts').send('guide-stale', { key: `guide-stale:${source.id}`, title: 'PigTV guide running out',
                    message: `${source.name}'s guide covers only ${hours} hours ahead. Sport pages and recording rules see less until it syncs.` });
            } catch (e) { /* best-effort */ }
        }
    }

    guideAhead() { return this._guideAhead; }

    startGuideWatch() {
        if (this._guideTimer) return;
        this.checkGuide().catch(() => {});
        this.mirrorGuideMatches();
        this._guideTimer = setInterval(() => this.checkGuide().catch(() => {}), SCHEDULE.guideCheckMs);
        if (this._guideTimer.unref) this._guideTimer.unref();
    }

    /**
     * Restart the sync timer with updated settings
     * Called when sync interval setting changes
     */
    async restartSyncTimer() {
        await this.startSyncTimer();
    }

    /**
     * #237: the channel linker runs once, after the last source, however many sources `work` syncs (it ran once per
     * backup and again per primary, 2.4-3.3 s each). A sync that ends after `work` relinks on its own, as before.
     */
    async withOneRelink(work: () => Promise<unknown>) {
        const outer = !this._relinkDeferred;
        if (outer) this._relinkDeferred = { pending: false };
        const deferred = this._relinkDeferred;
        this._batchDepth = (this._batchDepth || 0) + 1; // #273 C-3: counts the final relink too
        try {
            try {
                return await work();
            } finally {
                if (outer) {
                    this._relinkDeferred = null;
                    // I-7: a relink still owed from an earlier run (it failed, or the server stopped before it) runs
                    // too, though every list was unchanged this time.
                    if (deferred!.pending || relinkIsOwed()) await this.relink(null);
                }
            }
        } finally {
            this._batchDepth--;
        }
    }

    /**
     * The turn of a coming primary: from reading it to making it the primary no other source syncs. Each waits here for
     * the other: this one for those under way, and those that come (syncSource) for it. Returns what ends the turn.
     */
    async turnToSwitch(sourceId: number): Promise<() => void> {
        this._waitingForTurn.add(sourceId);
        while (this._switching) await this._switching.done;
        let end = () => {};
        const turn = this._switching = { id: sourceId, done: new Promise<void>(resolve => { end = resolve; }) };
        this._waitingForTurn.delete(sourceId);
        const others = () => ([...activeSyncs] as number[]).filter(id => id !== sourceId && !this._waitingForTurn.has(id));
        while (others().length) await Promise.allSettled(others().map(id => syncEnds.get(id)));
        return () => { if (this._switching === turn) this._switching = null; end(); };
    }

    /** #273 C-3: true while any sync runs: a multi-source run (gaps and final relink included) or a single source. */
    isSyncingAny() {
        return (this._batchDepth || 0) > 0 || (this._globalDepth || 0) > 0 || activeSyncs.size > 0;
    }

    /** The downloader, asked for at each feed; a test puts its own here (as `_links`). */
    _fetchFeed(options: Parameters<typeof feedCheck.fetchFeed>[0]) { return feedCheck.fetchFeed(options); }

    /** The guide and playlist parsers and the provider's API, asked for at each use; a test puts its own here. */
    _parseGuide(file: string, url: string, contentType?: string) { return epgParser.parseFileStreaming(file, url, contentType); }
    _parsePlaylist(file: string) { return m3uParser.parseFileStreaming(file); }
    _xtream(source: Source) { return xtreamApi.createFromSource(source as { url: string; username: string; password: string }); }

    /** The linker, asked for at each relink; a test puts its own here (a TypeScript module's exports can't be replaced). */
    _links() { return channelLinks; }

    /** Relink one backup (`backupId`) or every one (null) now, or once at the end of a global sync (unless `now`). */
    async relink(backupId: number | null, { now = false } = {}) {
        if (this._relinkDeferred && !now) { this._relinkDeferred.pending = true; return; }
        this._relinkRuns++;
        let seq = 0;
        try {
            seq = readRelinkOwed().seq; // only what was owed before this relink started is paid by it
            const links = this._links();
            if (backupId == null && typeof links.relinkAll === 'function') await links.relinkAll();
            else if (backupId != null && typeof links.relinkSource === 'function') await links.relinkSource(backupId);
            payRelink(backupId, seq); // I-7: ran to the end
        } catch (e) {
            if (e && (e as { code?: string }).code !== 'MODULE_NOT_FOUND') {
                console.warn('[Sync] Relink failed:', stripUrls((e as Error).message));
                // I-7: the debt stays recorded; the next sync, scheduled or not, relinks even if nothing changed.
                try { if (relinkIsOwed()) console.warn('[Sync] Failover links are owed: the next sync relinks'); } catch { /* best-effort */ }
            }
        }
    }

    /**
     * I-7: a sync that relinked nothing itself (its list was unchanged) pays a relink still owed from an earlier run.
     * In a global sync this only asks for the one relink at the end.
     */
    async settleRelinkDebt(runsBefore: number) {
        if (this._relinkRuns !== runsBefore) return; // it tried one already: a failure waits for the next sync
        const owed = readRelinkOwed();
        const ids = Object.keys(owed.ids);
        if (!owed.all && !ids.length) return;
        await this.relink(!owed.all && ids.length === 1 ? Number(ids[0]) : null);
    }

    /**
     * Sync all enabled sources. `ifChanged` (#237, the scheduled run): a playlist or guide unchanged since its last
     * good sync is not rewritten. "Sync all" from Settings leaves it off, so it always does the whole work.
     */
    async syncAll({ retry = false, ifChanged = false } = {}) {
        console.log('[Sync] Starting global sync...');
        this._globalDepth = (this._globalDepth || 0) + 1;
        try {
            const allSources = await sources.getAll();
            await this.withOneRelink(async () => {
                for (const source of allSources) {
                    if (source.enabled) {
                        // Run sequentially to not overload
                        if (retry) await this.syncWithRetry(source.id, 0, { ifChanged });
                        else await this.syncSource(source.id, { ifChanged });
                    }
                }
            });
            this.checkGuide().catch(() => {});
            console.log('[Sync] Global sync completed at', new Date().toISOString());
        } catch (err) {
            console.error('[Sync] Global sync failed:', err);
        } finally {
            this._globalDepth--;
        }
    }

    /**
     * Only sync sources whose data is older than their configured interval.
     * Called on server start instead of syncAll to avoid re-downloading
     * the entire EPG (hundreds of thousands of programmes) every time
     * the container restarts.
     */
    async syncIfStale() {
        console.log('[Sync] Checking for stale sources...');
        try {
            const allSources = await sources.getAll();
            const db: Db = getDb();
            let synced = 0;

            await this.withOneRelink(async () => { for (const source of allSources) {
                if (!source.enabled) continue;

                // Check if we have any data at all for this source
                // 0170: a backup provider keeps its channels in backup_channels
                const hasData = source.role === 'backup' && source.type !== 'epg'
                    ? { c: backupChannels.count(source.id) }
                    : db.prepare('SELECT COUNT(*) as c FROM playlist_items WHERE source_id = ?').get(source.id);

                if (!hasData || (hasData as any).c === 0 || providerPromotion.arriving(db) === source.id) {
                    console.log(`[Sync] Source "${source.name}" ${(hasData as any)?.c ? 'is to be the primary' : 'has no data'}, syncing...`);
                    await this.syncWithRetry(source.id, 0, { ifChanged: true });
                    synced++;
                    continue;
                }

                // #11: each feed on its own (the playlist and the provider's guide): one that failed, was held or
                // was cut off mid-sync is stale whatever its age; otherwise the oldest success decides, against the
                // admin's own interval (Settings, "Sync channels and guide every"), not a field nothing ever set.
                const rows = db.prepare('SELECT type, status, last_sync FROM sync_status WHERE source_id = ?').all(source.id);
                const intervalHours = parseInt((await settings.get()).epgRefreshInterval) || 24;
                const bad = rows.find((r: any) => r.status !== 'success');
                const oldest = rows.length ? Math.min(...rows.map((r: any) => r.last_sync || 0)) : 0;
                const age = Date.now() - oldest;

                if (bad || age > intervalHours * 3600e3) {
                    const desc = bad ? `its ${(bad as any).type} sync ${(bad as any).status === 'success' ? 'is old' : `is ${(bad as any).status}`}`
                        : oldest ? `${Math.round(age / 3600000)}h old` : 'never synced';
                    console.log(`[Sync] Source "${source.name}" is stale (${desc}), syncing...`);
                    await this.syncWithRetry(source.id, 0, { ifChanged: true });
                    synced++;
                } else {
                    console.log(`[Sync] Source "${source.name}" is fresh (${Math.round(age / 3600000)}h old), skipping`);
                }
            } });

            if (synced === 0) console.log('[Sync] All sources are fresh, no sync needed');
            else console.log(`[Sync] ${synced} stale source(s) synced`);
        } catch (err) {
            console.error('[Sync] Stale check failed:', err);
        }
    }

    /**
     * Start sync for a source. While another is being made the primary (turnToSwitch) it waits, as one sync however often
     * it is asked for, doing the most that any of them asked; each of them ends when it has run. #633: so does one asked for
     * while the source is syncing, if that sync does not do what is asked (missedBy); one that does, does for both.
     */
    async syncSource(sourceId: number, options: SyncOptions = {}): Promise<void> {
        const waits = this._queued.get(sourceId);
        if (waits) {
            waits.options = { ...waits.options, ...options, ifChanged: !!waits.options.ifChanged && !!options.ifChanged, acceptSmaller: !!waits.options.acceptSmaller || !!options.acceptSmaller };
            return waits.run;
        }
        const running = activeSyncs.has(sourceId), missed = running && this.missedBy(sourceId, options);
        if ((this._switching && this._switching.id !== sourceId) || missed) {
            if (missed) console.log(`[Sync] Source ${sourceId} is syncing: once more after it`);
            const queued: { options: SyncOptions; run: Promise<void> } = { options, run: Promise.resolve() };
            this._queued.set(sourceId, queued);
            return queued.run = (async () => {
                for (;;) {
                    if (this._switching && this._switching.id !== sourceId) await this._switching.done;
                    else if (activeSyncs.has(sourceId)) await syncEnds.get(sourceId); // it began before the turn
                    else break;
                }
                this._queued.delete(sourceId);
                await this.syncSource(sourceId, queued.options);
            })();
        }
        if (running) {
            console.log(`[Sync] Source ${sourceId} is already syncing`);
            return;
        }
        const run = this._syncSource(sourceId, options);
        syncEnds.set(sourceId, run);
        try { await run; } finally { if (syncEnds.get(sourceId) === run) syncEnds.delete(sourceId); }
    }

    /** The login a playlist names, kept for its account (providerAccounts.mts); #632: not that of an address changed since. */
    noteLogin(source: Source, line: unknown) {
        const now = sources.listParsed().find(s => s.id === source.id);
        if (!now || settingsOf(now) !== settingsOf(source)) return;
        try { lazyRequire('./providerAccounts.mts').noteM3uHeader(source.id, line); } catch (e) { /* the stream URLs are the fallback */ }
    }

    /** #636: a sync under way begins to write the library's channels. */
    writing(sourceId: number) {
        const run = this._running.get(sourceId);
        if (run) run.wrote = true;
    }

    /** #633: does the sync under way leave out something of the one asked for: a list to be read in full, a smaller one accepted, or settings changed since it read them? */
    missedBy(sourceId: number, options: SyncOptions): boolean {
        const run = this._running.get(sourceId);
        if (!run) return false;
        const now = sources.listParsed().find(s => s.id === sourceId);
        return (!!run.options.ifChanged && !options.ifChanged) || (!run.options.acceptSmaller && !!options.acceptSmaller)
            || (!!now && !!run.source && settingsOf(now) !== settingsOf(run.source));
    }

    /** Sync a provider whose role has just changed: after a sync already running, which read the role before, and again later if it fails. */
    async syncSwitched(sourceId: number) {
        while (activeSyncs.has(sourceId)) await syncEnds.get(sourceId);
        await this.syncWithRetry(sourceId);
    }

    /** Keep what an older version would read of the inherited guide matches in step (epgMapping.mirror). */
    mirrorGuideMatches() {
        try { epgMapping.mirror(); } catch (e) { console.warn('[Sync] The inherited guide matches were not written for an older version:', (e as Error).message); }
    }

    async _syncSource(sourceId: number, options: SyncOptions) {

        activeSyncs.add(sourceId);
        const running: Running = { options, source: null };
        this._running.set(sourceId, running);
        const relinkRunsBefore = this._relinkRuns;
        let told = false; // it ended as asked, and what it changed is in library_rev
        let outgoing: number | null = null; // the primary this one has taken over from
        let snapshot: Source | null = null; // the settings a coming primary is read with
        let endTurn = () => {};
        let ran = false; // I-7: the sync got past its checks (a missing or disabled source settles nothing)
        let known: (string | null | undefined)[] = []; // #315: the source's addresses, whose hosts a logged or stored error never shows

        try {
            const db: Db = getDb();
            let source = await sources.getById(sourceId);

            if (!source) {
                throw new Error(`Source ${sourceId} not found`);
            }
            known = [source.url, source.epgUrl, source.idOverlayUrl];
            running.source = source;

            console.log(`[Sync] Starting sync for source ${source.name} (ID: ${sourceId})`);

            if (!source.enabled) {
                console.log(`[Sync] Skipping disabled source ${source.name}`);
                activeSyncs.delete(sourceId);
                return;
            }

            // Update status
            this.updateSyncStatus(sourceId, 'all', 'syncing');
            ran = true;

            // A backup that is to be the primary: its list is read as a primary's, and is out again unless that makes it the primary.
            let arriving = providerPromotion.arriving(db) === sourceId;
            if (arriving) {
                endTurn = await this.turnToSwitch(sourceId);
                source = await sources.getById(sourceId); // it may have waited a while
                if (!source) throw new Error(`Source ${sourceId} not found`);
                known.push(source.url, source.epgUrl, source.idOverlayUrl);
                running.source = source;
                arriving = providerPromotion.arriving(db) === sourceId;
                if (!arriving || !source.enabled) endTurn();
                if (!source.enabled) {
                    this.updateSyncStatus(sourceId, 'all', 'held', 'It was disabled before its channels were read');
                    return;
                }
            }
            const isPrimary = () => providerPromotion.currentPrimary(db) === sourceId;
            const isBackup = source.role === 'backup' && source.type !== 'epg' && !arriving;
            // #42: a held playlist keeps the last good one; the rest of the sync (the guide) still runs.
            let held: string | null = null;
            let unchanged = false; // #237: an M3U playlist or a guide source found as it was: nothing moved
            const holding = async (work: () => Promise<unknown>) => {
                try { unchanged = (await work()) === UNCHANGED; } catch (e) { if (!e || !(e as Held).held) throw e; held = (e as Error).message; }
            };
            if (isBackup) {
                await holding(() => this.syncBackup(source, options));
            } else if (arriving) {
                outgoing = providerPromotion.currentPrimary(db);
                snapshot = source;
                try {
                    // Read as a backup first, so its channels are matched as they are now.
                    await holding(() => this.syncBackup(source, options));
                    if (!held && relinkIsOwed()) await this.relink(null, { now: true }); // also within withOneRelink
                    // Not matched is not the same as nothing matched: it would take over with none of the lineup.
                    if (!held && relinkIsOwed()) held = 'Its channels could not be matched with the primary provider\'s: that one stays as it is, and the next sync tries again';
                    if (!held && asRead(source)) providerPromotion.remember(sourceId);
                    if (!held) await holding(() => { const whole = { ...options, ifChanged: false, channelsOnly: true }; return source.type === 'xtream' ? this.syncXtream(source, whole) : this.syncM3u(source, whole); });
                } finally {
                    if (!isPrimary()) { outgoing = null; dropLibraryRows(source.id); }
                    endTurn();
                }
                if (isPrimary()) {
                    dropBackupRows(source.id);
                    if (source.type === 'm3u') await this.syncProviderGuide(source, null, options);
                    else await this.syncXtreamRest(source, this._xtream(source), options);
                }
            } else if (source.type === 'xtream') {
                dropBackupRows(source.id);
                await holding(() => this.syncXtream(source, options));
            } else if (source.type === 'm3u') {
                dropBackupRows(source.id);
                await holding(() => this.syncM3u(source, options));
                await this.syncProviderGuide(source, null, options);
            } else if (source.type === 'epg') {
                await holding(() => this.syncEpg(source, options));
            }

            if (held) {
                console.warn(`[Sync] ${source.name}: ${held}`);
                this.updateSyncStatus(sourceId, 'all', 'held', held);
                return;
            }
            this.updateSyncStatus(sourceId, 'all', 'success');
            // A completed sync (playlist or EPG) can change every guide row, so
            // the guide's "did anything change?" version must move. The EPG
            // generation flip inside syncEpg() also changes epg_state directly,
            // which currentGuideVersion() reads on its own - this bump covers the
            // playlist/category side, which has nothing else recording a change.
            // 0170: a backup provider is not library-facing: nothing it does moves the library.
            if (!isBackup && !unchanged) bumpLibraryRev();
            told = true;
            // 0117: number any channel that is new, refresh the reservations of
            // the ones still here, release numbers reserved for 30 days.
            if (source.type !== 'epg' && !isBackup) refreshChannelNumbers();
            // 0171: the primary's channels may have changed: relink them to the backups (a no-op
            // with no backup provider). After the numbers, so it sees what is visible now.
            if (source.type !== 'epg' && !isBackup) await this.relinkAfterPrimarySync(source, { changed: !unchanged });
            // 0168: the provider's account (expiry, connections) is re-read after a good sync,
            // in the background: it never slows or fails the sync.
            if (source.type !== 'epg') {
                try { lazyRequire('./providerAccounts.mts').refresh(sourceId).catch(() => {}); } catch (e) { /* best-effort */ }
            }
            console.log(`[Sync] Completed sync for source ${source.name}`);

        } catch (err) {
            // #315: a fetch error can quote the provider's address: the log and the stored status carry none of it.
            console.error(`[Sync] Failed sync for source ${sourceId}: ${stripUrls(err && ((err as Error).stack || (err as Error).message), known)}`);
            if (await sources.getById(sourceId)) this.updateSyncStatus(sourceId, 'all', 'error', stripUrls(err && (err as Error).message, known));
        } finally {
            endTurn();
            // #636: held or failed after some of its channels were written: clients have those to read too.
            if (!told && running.wrote) {
                try { bumpLibraryRev(); } catch (e) { console.warn('[Sync] The guide version was not moved:', (e as Error).message); }
            }
            // I-7: a relink owed from an earlier sync runs now if this one relinked nothing (held, failed or unchanged).
            if (ran) {
                try { await this.settleRelinkDebt(relinkRunsBefore); } catch (e) { console.warn('[Sync] Owed relink failed:', stripUrls(e && (e as Error).message)); }
            }
            // Deleted while it was read: what this sync wrote since is no provider's, and would be listed.
            try {
                if (ran && !await sources.getById(sourceId)) { dropRows(sourceId); bumpLibraryRev(); }
            } catch (e) { console.warn(`[Sync] The rows of deleted source ${sourceId} were not removed:`, (e as Error).message); }
            activeSyncs.delete(sourceId);
            this._running.delete(sourceId);
            // #599: a retired guide's removal stops while its provider syncs: taken up again here, never waited for.
            // Only a backup's: one that is the primary by now syncs a guide of its own, whose failure dropGuide would forget.
            if (sources.listParsed().some(s => s.id === sourceId && s.role === 'backup')) {
                dropRetired([sourceId]).catch(e => console.warn('[Sync] An old guide was not removed:', (e as Error).message));
            }
            if (ran) this.mirrorGuideMatches();
            // Edited while it was read as the coming primary: what was read is not used. The edit's own sync waits for this one, if it asked for one.
            if (snapshot && !this._queued.has(sourceId) && !asRead(snapshot) && providerPromotion.arriving() === sourceId) this.syncSwitched(sourceId).catch(console.error);
            // The old primary leaves the library last, once the new one and its guide are in.
            if (outgoing !== null) this.syncSwitched(outgoing).catch(console.error);
        }
    }

    /** #167: whether a source is syncing now (its rows may be part-way through moving). */
    isSyncing(sourceId: number) {
        return activeSyncs.has(Number(sourceId));
    }

    /**
     * Update sync status in DB
     */
    updateSyncStatus(sourceId: number, type: string, status: string, error: string | null = null) {
        const db: Db = getDb();
        const stmt = db.prepare(`
            INSERT INTO sync_status (source_id, type, last_sync, status, error)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(source_id, type) DO UPDATE SET
                last_sync = excluded.last_sync,
                status = excluded.status,
                error = excluded.error
        `);
        stmt.run(sourceId, type, Date.now(), status, error);
    }

    /**
     * Xtream Sync Logic
     */
    async syncXtream(source: Source, options: SyncOptions = {}) {
        return this.withHiddenChannels(source, (publish: Publish) => this.syncXtreamRows(source, options, publish));
    }

    async syncXtreamRows(source: Source, options: SyncOptions = {}, publish: Publish = () => {}) {
        const api = this._xtream(source);
        const db: Db = getDb();

        // 1. Live Categories and Streams, both fetched before anything is written (#42: a shrunken list is held)
        console.log(`[Sync] Fetching Live Categories for ${source.name}`);
        const liveCats = await api.getLiveCategories();
        console.log(`[Sync] Fetching Live Streams for ${source.name}`);
        const liveStreams = await api.getLiveStreams();
        // #168: a held list keeps the lineup, but the rest of the sync (the guide above all) still runs; the hold is
        // reported at the end.
        let held: Error | null = null;
        try { checkPlaylistSize(db, source.id, (liveStreams || []).length, options); } catch (e) { if (!(e as Held).held) throw e; held = e as Error; }
        // I-7 (#273): on a scheduled run, the same answers as the last good write
        // leave the channel rows as they are; the guide below still syncs, as it does for an M3U playlist.
        let same = false;
        if (!held) {
            const hash = this.resultFingerprint({ cats: liveCats, streams: liveStreams });
            const hasRows = !!db.prepare(`SELECT 1 FROM playlist_items WHERE source_id = ? AND type = 'live' LIMIT 1`).get(source.id);
            if (options.ifChanged && hasRows && (liveStreams || []).length > 0 && feedCheck.matches(source.id, 'playlist', hash)) {
                same = true;
                console.log(`[Sync] Playlist for ${source.name} unchanged (the same answers as the last good sync): nothing rewritten`);
            } else {
                feedCheck.forget(source.id, 'playlist'); // a write that dies part-way is never the last good one
                oweRelink(null); // I-7: the channels may move; owed until a relinkAll runs to the end
                this.writing(source.id);
                try { await this.syncXtreamLive(source, liveCats, liveStreams); }
                finally { oweRelink(null); } // again after the write, thrown or not: a relink that started during it does not pay for it
                if ((liveStreams || []).length > 0) feedCheck.remember(source.id, 'playlist', hash);
            }
        }
        if (held && options.channelsOnly) throw held; // the primary stays: no guide to read
        publish(!held); // #173: hidden channels and new groups settled before the rest downloads (#181: a held list is not new)
        if (!options.channelsOnly) await this.syncXtreamRest(source, api, options);
        if (held) throw held;
        return same ? UNCHANGED : undefined;
    }

    /** The live part of an Xtream sync: groups, channels, then stale rows out. */
    async syncXtreamLive(source: Source, liveCats: any, liveStreams: any) {
        const db: Db = getDb();
        await saveCategories(source.id, 'live', liveCats);

        const liveIds = await saveStreams(source.id, 'live', liveStreams || [], { skipPurge: true });
        // S1 (0240): an empty answer (no channels at all) keeps the old rows: it is more likely a provider fault than an empty lineup.
        if ((liveStreams || []).length > 0) {
            await purgeStaleItems(source.id, 'live', liveIds);
            rememberPlaylistSize(db, source.id, liveStreams.length);
        }
    }

    /** The rest of an Xtream sync: the guide. Films and series are not downloaded: nothing in PigTV plays them. */
    async syncXtreamRest(source: Source, api: xtreamApi.XtreamApi, options: SyncOptions = {}) {
        // Try to fetch XMLTV if available
        // 0182: the guide address on the provider's card wins; with none, the provider's own XMLTV.
        let ownUrl = null;
        try { ownUrl = api.getXmltvUrl(); } catch (e) { /* no XMLTV address for this login */ }
        await this.syncProviderGuide(source, ownUrl, options); // #170: acceptSmaller reaches the guide too
    }

    /**
     * 0182: the primary provider's guide, stored under the provider's own id: the address on
     * its card (`epgUrl`), else `ownUrl` (an Xtream login's XMLTV). A failure is recorded as
     * the provider's 'epg' sync status and never fails the channel sync; the guide it had is
     * kept. With no address at all, whatever guide it had is removed.
     */
    async syncProviderGuide(source: Source, ownUrl: string | null = null, options: SyncOptions = {}) {
        const url = source.epgUrl || ownUrl;
        if (!url) {
            await dropGuide(source.id);
            return;
        }
        console.log(`[Sync] Fetching EPG for ${source.name}`);
        this.updateSyncStatus(source.id, 'epg', 'syncing');
        try {
            await this.syncEpgFromUrl(source.id, url, options);
            this.updateSyncStatus(source.id, 'epg', 'success');
        } catch (e) {
            if (e && (e as Held).held) {
                console.warn(`[Sync] Guide for ${source.name}: ${(e as Error).message}`);
                this.updateSyncStatus(source.id, 'epg', 'held', (e as Error).message);
                return;
            }
            // The address can carry a login: it is never stored or logged.
            const message = String(stripUrls(e && (e as Error).message, [url, source.url])).slice(0, 200);
            console.warn(`[Sync] Guide for ${source.name} failed, keeping the previous one: ${message}`);
            this.updateSyncStatus(source.id, 'epg', 'error', message);
        }
    }

    /**
     * 0171: relink every backup after a primary sync. Guarded like the backup side: a failure
     * is logged and never fails the sync.
     */
    async relinkAfterPrimarySync(source: Source, { changed = true } = {}) {
        try {
            // 0178 (P9): with a backup configured, this provider's raw Xtream rows are read too
            // (one more API call); with none, nothing is fetched and nothing changes.
            if (source && (await sources.getAll()).some(s => s.role === 'backup' && s.type !== 'epg' && s.enabled)) {
                await rawChannels.fetchFor(source);
            }
        } catch (e) {
            console.warn('[Sync] Raw list fetch failed:', stripUrls(e && (e as Error).message, [source.url]));
        }
        // #237: an unchanged playlist moved no channel, so there is nothing to relink for it.
        if (changed) await this.relink(null);
    }

    /**
     * 0170 (multi-provider P2): sync a backup provider. List only: the live categories and
     * streams (Xtream) or the live entries (M3U), no VOD, series or guide. Writes
     * backup_channels alone, brought up to date after everything has been fetched,
     * so a failed fetch leaves the previous rows. Then the optional id overlay, then the linker.
     */
    async syncBackup(source: Source, options: SyncOptions = {}) {
        // 0182: only the primary's guide is shown; the last one's stays while the primary has none yet.
        if (primaryGuideIsIn()) await dropGuide(source.id);
        // Its library rows go once its list as a backup is in: no list shows them, and a recording booked on one finds it.
        const leaveLibrary = () => {
            if (!dropLibraryRows(source.id)) return;
            refreshChannelNumbers();
            bumpLibraryRev();
        };

        const rows = [];
        let rawList = null, unread: string | undefined, credentialsLine: unknown = null;
        if (source.type === 'xtream') {
            const api = this._xtream(source);
            console.log(`[Sync] Fetching backup live channels for ${source.name}`);
            const cats = await api.getLiveCategories();
            const streams = await api.getLiveStreams();
            if (!Array.isArray(streams)) throw new Error('The backup provider returned no channel list');
            rawList = rawChannels.toRows(cats, streams);
            const names = new Map((Array.isArray(cats) ? cats : []).map(c => [String(c.category_id), c.category_name]));
            for (const s of streams) {
                if (!s || s.stream_id == null) continue;
                rows.push({
                    streamId: String(s.stream_id),
                    name: stripBadgeSuffix(s.name) || `Channel ${s.stream_id}`,
                    categoryId: s.category_id == null ? null : String(s.category_id),
                    categoryName: names.get(String(s.category_id)) || null,
                    tvgId: s.epg_channel_id || null,
                    logo: s.stream_icon || null,
                    urlData: null
                });
            }
        } else if (source.type === 'm3u') {
            console.log(`[Sync] Fetching backup playlist for ${source.name}`);
            for await (const batch of m3uParser.fetchAndParseStreaming(source.url)) {
                if (batch.credentials) credentialsLine = batch.credentials;
                for (const ch of batch.channels) {
                    const streamId = providerStreamId(ch.url) || stableChannelId(ch.url);
                    if (!streamId) continue;
                    rows.push({
                        streamId,
                        name: ch.name,
                        categoryId: ch.groupTitle || null,
                        categoryName: ch.groupTitle || null,
                        tvgId: backupChannels.realTvgId(ch),
                        logo: ch.tvgLogo || null,
                        urlData: ch.url
                    });
                }
            }
            // 0183: the playlist (an EPGenius M3U is a curated cut) is not all the provider has.
            // With the login the playlist names, the provider's whole list is read too, and the
            // channels the playlist leaves out are added, so they can back the primary up as well.
            ({ raw: rawList, failed: unread } = await addUnlistedChannels(source, rows, credentialsLine));
        } else {
            throw new Error(`A ${source.type} source cannot be a backup`);
        }
        // Nothing listed is a failed fetch, not an empty provider: keep what we had.
        if (!rows.length) throw new Error('The backup provider listed no channels');

        const overlay = source.idOverlayUrl ? await fetchOverlay(source) : null;

        // I-7 (#273): fingerprint the assembled result (rows, overlay ids, raw rows), after the download on purpose: an
        // unchanged playlist must not hide channels the provider's own list newly adds. On a scheduled run, the same
        // result as the last good write is not written, refetched or relinked.
        const db: Db = getDb();
        const hash = await this.resultFingerprintInSlices({ rows, overlay: overlay ? [...overlay.entries()].sort() : null, rawList });
        if (options.ifChanged && backupChannels.count(source.id) > 0 && feedCheck.matches(source.id, 'backup', hash)) {
            this.noteLogin(source, credentialsLine);
            console.log(`[Sync] Backup ${source.name} unchanged (the same ${rows.length} channels as the last good sync): nothing rewritten`);
            leaveLibrary();
            return UNCHANGED;
        }
        checkBackupSize(db, source.id, rows.length, options, unread); // held: the last good rows stay, nothing is relinked
        this.noteLogin(source, credentialsLine); // #632: only now, with the channels it came with
        feedCheck.forget(source.id, 'backup'); // a write that dies part-way is never the last good one
        oweRelink(source.id); // I-7: owed until this backup's relink runs to the end (a restart before it included)
        try { await backupChannels.replaceAll(source.id, rows, overlay); }
        finally { oweRelink(source.id); } // again after the write, thrown or not: a relink that started during it does not pay for it
        leaveLibrary();
        rememberBackupSize(db, source.id, rows.length);
        console.log(`[Sync] Backup ${source.name}: ${rows.length} channels${overlay ? `, ${overlay.size} overlay ids` : ''}`);

        // 0178 (P9): the raw rows of every provider, written the same way whatever its role. An
        // Xtream backup's come from the fetch above; an M3U backup's are fetched; the other
        // providers get theirs now if this is the first backup (they were not fetched before).
        let rawOk = false;
        try {
            if (rawList) await rawChannels.replaceAll(source.id, rawList);
            else await rawChannels.fetchFor(source);
            await rawChannels.fetchMissing(await sources.getAll(), source.id);
            rawOk = true;
        } catch (e) {
            console.warn('[Sync] Raw rows after backup sync failed:', stripUrls(e && (e as Error).message, [source.url]));
        }
        if (rawOk) feedCheck.remember(source.id, 'backup', hash); // only a write that finished whole is the last good one

        await this.relink(source.id);
    }

    /**
     * Sync EPG from URL (Streaming - Memory Efficient)
     * Processes EPG files in batches to avoid OOM on large EPG data
     */
    async syncEpgFromUrl(sourceId: number, url: string, { acceptSmaller = false, ifChanged = false } = {}) {
        console.log(`[Sync] Fetching the guide for ${providerLabel(sourceId)}`);
        logMemory();

        const db: Db = getDb();
        // The guide stays live while the new feed loads. Programmes are written
        // as the *next* generation, which readers (the epg_live view) cannot
        // see, and only once the whole feed is in does epg_state flip to it.
        const activeGen = (db.prepare('SELECT active_gen FROM epg_state WHERE source_id = ?').get(sourceId) as any)?.active_gen ?? 0;
        // #237: downloaded and fingerprinted first; on a scheduled run, a guide as it was is not rewritten.
        const hasRows = !!db.prepare('SELECT 1 FROM epg_programs WHERE source_id = ? AND gen = ? LIMIT 1').get(sourceId, activeGen);
        const feed = await this._fetchFeed({ sourceId, kind: 'guide', url, compare: ifChanged, hasRows });
        if (feed.unchanged) {
            console.log(`[Sync] Guide unchanged (${feed.how}): the current guide is kept, nothing rewritten`);
            await dropRetired(guideGoesLive(sourceId, activeGen));
            return UNCHANGED;
        }
        try {
            // #237 (Codex round 1, high): the last good guide only once every write of it is done, the old generation's
            // removal and the guide channels included, so a scheduled retry repairs a half-finished import.
            if (await loadEpgFile(sourceId, url, feed, activeGen, (file, address, type) => this._parseGuide(file, address, type), { acceptSmaller })) feed.commit!();
        } finally {
            feed.discard!();
        }
    }

    /**
     * M3U Sync Logic (Streaming - Memory Efficient)
     * Processes M3U files in batches to avoid OOM on large playlists
     */
    /**
     * #10 (0347): around a playlist sync, hidden channels follow their channel, not their line (hiddenChannels.mts).
     * The record is re-applied even when the sync fails part-way, since the rows it did write may have moved.
     */
    async withHiddenChannels(source: Source, work: (publish: Publish) => Promise<unknown>) {
        const db: Db = getDb();
        const state = hiddenChannels.before(db, source.id);
        const arriving = providerPromotion.arriving(db) === source.id;
        let published = false;
        // #173: run as soon as the live rows are written (Xtream calls it before films, series and the guide), and
        // with the pre-sync snapshot even when the sync fails later, so a new group is never left on screen.
        // #181: `complete` is false when the live import failed part-way (or was held): the hidden channels are still
        // settled, but a promotion's plan waits for a sync that wrote the whole list.
        const publish = (complete = true) => {
            if (published) return;
            published = true;
            const listed = hiddenChannels.after(db, source.id, state, complete);
            if (listed.length) console.log(`[Sync] ${listed.length} new group(s) on ${source.name} arrive hidden, listed for review: ${listed.map(g => g.name).join(', ')}`);
            if (!complete) return;
            if (arriving && !asRead(source)) throw heldError('It was disabled or edited while its channels were read: the primary provider stays as it is until they are read again');
            // #15 (0374): the backup that is to be the primary is it from here on, with the old one's lineup through its links.
            try {
                const carried = providerPromotion.arrived(db, source.id);
                if (carried && 'unmatched' in carried) {
                    if (arriving) throw heldError(`None of the ${carried.unmatched} channels matched for it is in its list: the primary provider stays as it is, and the next sync tries again`);
                    console.warn(`[Sync] ${source.name}: none of the ${carried.unmatched} channels matched for it is in its list: nothing is hidden or carried over yet, and the next sync tries again`);
                } else if (carried) {
                    console.log(`[Sync] ${source.name} ${carried.switched ? 'is the primary now' : 'has more of the lineup'}: ${carried.shown} channels shown (${carried.visibility === 'own' ? 'its own choice' : 'as on the old primary'}; ${carried.hidden} hidden), ${carried.numbers} numbers, ${carried.favourites} favourites${carried.favouritesLeft ? ` (${carried.favouritesLeft} tried again at the next sync: another favourite holds the place)` : ''}, ${carried.seriesRules} series rules and ${carried.schedules} recordings carried over`);
                    // A pass that began before the move read the rules on their old channels: an airing about to start needs one after it.
                    try { lazyRequire('./recordingRules.mts').evaluate({ fresh: true }).catch(() => {}); } catch (e) { /* best-effort */ }
                }
            } catch (e) {
                if (arriving) throw e; // nothing was switched
                console.error(`[Sync] Carrying the lineup over to ${source.name} failed (kept for the next sync): ${(e as Error).message}`);
            }
            if (arriving && providerPromotion.currentPrimary(db) !== source.id) throw heldError('It is not to be the primary any more: its channels are not shown');
            try {
                const gone = goneGroups.note(db, source.id, state.shownGroups); // #679
                if (gone.length) console.log(`[Sync] ${gone.length} shown group(s) no longer on ${source.name}'s list: ${gone.map(g => `${g.name} (${g.channels})`).join(', ')}`);
            } catch (e) { console.warn('[Sync] The groups gone from the list were not noted:', (e as Error).message); }
        };
        let ok = false;
        try {
            const result = await work(publish);
            ok = true;
            return result;
        } finally {
            publish(ok);
        }
    }

    async syncM3u(source: Source, options: SyncOptions = {}) {
        return this.withHiddenChannels(source, () => this.syncM3uRows(source, options));
    }

    async syncM3uRows(source: Source, options: SyncOptions = {}) {
        console.log(`[Sync] Fetching M3U playlist for ${source.name}`);
        logMemory();

        // #237: downloaded and fingerprinted first; on a scheduled run, a playlist as it was is not rewritten.
        const hasRows = !!getDb().prepare(`SELECT 1 FROM playlist_items WHERE source_id = ? AND type = 'live' LIMIT 1`).get(source.id);
        const feed = await this._fetchFeed({ sourceId: source.id, kind: 'playlist', url: source.url,
            compare: !!options.ifChanged, hasRows });
        if (feed.unchanged) {
            console.log(`[Sync] Playlist for ${source.name} unchanged (${feed.how}): nothing rewritten`);
            return UNCHANGED;
        }
        try {
            await this.loadM3uFile(source, options, feed); // owes a relink (I-7)
            feed.commit!();
        } finally {
            feed.discard!();
        }
    }

    /** The playlist `feed` (downloaded by feedCheck) written; held (#42) when much smaller than the last. */
    async loadM3uFile(source: Source, options: SyncOptions, feed: any) {
        const allGroups = new Set();
        const pending = []; // #42: the parsed batches, written once the size is known
        // Just the URLs, for the identity tally below - not the rows.
        const identityUrls = [];
        const allSyncedIds = new Set(); // Collect IDs across all batches
        let totalChannels = 0;
        let batchCount = 0;
        let credentialsLine = null; // 0168: the playlist's #EXT-X-CREDENTIALS header, if any
        for await (const batch of this._parsePlaylist(feed.file)) {
            batchCount++;
            if (batch.credentials) credentialsLine = batch.credentials;

            // Map M3U channel format to our schema
            const playlistItems = batch.channels.map(ch => ({
                // Use the entry's position in the M3U file as the unique ID.
                // tvg-id collides for regional feeds sharing an EPG ID.
                // URL hash collides for channels cross-listed in multiple
                // categories or placeholder/header entries with no real URL.
                // Position is the only value guaranteed unique per M3U line.
                stream_id: 'pos_' + (totalChannels + ch.position),
                name: ch.name,
                category_id: ch.groupTitle || 'Uncategorized',
                stream_icon: ch.tvgLogo,
                stream_url: ch.url,
                tvgId: ch.tvgId || null,
                sort_order: totalChannels + ch.position,
            }));

            for (const p of playlistItems) identityUrls.push(p.stream_url || null);

            // Kept until the whole list is in (#42: a shrunken list is held before anything is written)
            if (playlistItems.length > 0) {
                pending.push(playlistItems);
                totalChannels += playlistItems.length; // every line counts towards the positions
            }

            // Collect groups for category creation at the end
            batch.groups.forEach(g => allGroups.add(g));

            // Log progress every 10 batches
            if (batchCount % 10 === 0 && debugSync()) {
                console.log(`[Sync] Processed ${totalChannels} channels so far...`);
                logMemory();
            }
        }

        checkPlaylistSize(getDb(), source.id, totalChannels, options);
        oweRelink(null); // I-7: the channels may move; owed until a relinkAll runs to the end
        this.writing(source.id);
        try {
            for (const imported of pending) {
                const batchIds = await saveStreams(source.id, 'live', imported, { skipPurge: true });
                batchIds.forEach(id => allSyncedIds.add(id));
            }
            pending.length = 0;

            if (totalChannels > 0) this.noteLogin(source, credentialsLine);

            console.log(`[Sync] M3U Parsed: ${totalChannels} channels, ${allGroups.size} groups`);
            // Evidence that the identity derivation suits this provider, before anything
            // is keyed on it: a large "no URL" or "listed more than once" count would mean
            // the playlist is not shaped the way stableIds.mts assumes. Counted from the
            // batches as they go by - re-reading every row and its data blob to tally them
            // would be a memory spike in the one place this code is careful about memory.
            const c = summarise(identityUrls);
            console.log(`[Sync] Channel identity: ${c.providerId} from the provider's stream id, ${c.urlHash} from the URL, `
                + `${c.none} with no URL; ${c.distinct} distinct, ${c.shared} listed more than once`);
            logMemory();

            // Purge stale items after all batches are complete; never when the playlist itself had no channels (S1, 0240).
            if (totalChannels > 0) {
                await purgeStaleItems(source.id, 'live', allSyncedIds);
                rememberPlaylistSize(getDb(), source.id, totalChannels);
            }

            // Save Categories (Groups) at the end
            // allGroups is a Set, so iteration order is first-seen order in the
            // M3U. Carry that index through as sort_order so the UI can render
            // categories in the provider's intended sequence (header/placeholder
            // categories sit directly above the categories they introduce).
            const categories = Array.from(allGroups).map((name, idx) => ({
                category_id: name,
                category_name: name,
                sort_order: idx + 1
            }));

            await saveCategories(source.id, 'live', categories);
        } finally {
            oweRelink(null); // I-7: again after the write, thrown or not: a relink that started during it does not pay for it
        }
        console.log(`[Sync] M3U sync complete for ${source.name}`);
    }

    /**
     * EPG Source Sync Logic
     */
    async syncEpg(source: Source, options: SyncOptions = {}) {
        console.log(`[Sync] Fetching standalone EPG for ${source.name}`);
        return this.syncEpgFromUrl(source.id, source.url, options);
    }
}

const syncService = Object.assign(new SyncService(), {
    epgCoverageLine, // 0153, for tests
    programmeData, // R5, for tests
    SHRINK, // #42, for tests
    nextRunAt, // #11, for tests
    SCHEDULE,
    RESULT_FINGERPRINT_VERSION, // I-7, for tests
    RELINK_OWED_KEY // I-7, for tests
});
export default syncService;
