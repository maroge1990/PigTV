// What a sync checks before it replaces a list or a guide: a much smaller one is held (syncService.mts).
import type { Db } from '../db/types.mts';
import * as backupChannels from './backupChannels.mts';

// #237: the heap readings and "so far" progress lines (hundreds a day) only with PIGTV_DEBUG_SYNC=1.
export const debugSync = () => process.env.PIGTV_DEBUG_SYNC === '1';
export const logMemory = () => {
    if (debugSync()) console.log(`[Sync] Memory: ${Math.round(process.memoryUsage().heapUsed / 1024 / 1024)}MB heap`);
};

// #42 (0348): a provider answering with a much smaller list (maintenance, an "account expired" placeholder, a
// region-limited list) is held, not applied: the last good playlist or guide stays until a sync brings the usual
// size back, or the admin accepts the smaller one (POST /api/sources/:id/sync { acceptSmaller: true }).
export const SHRINK = Object.freeze({ playlist: 0.7, guide: 0.5, minPlaylist: 50, minGuide: 1000 });
const linesKey = (sourceId: number) => `playlist_lines:${sourceId}`;

export function heldError(message: string) {
    return Object.assign(new Error(message), { held: true });
}

/** Throws a held error when `count` lines is a shrink against the last good sync's; remembers nothing itself. */
export function checkPlaylistSize(db: Db, sourceId: number, count: number, { acceptSmaller = false }: { acceptSmaller?: boolean } = {}) {
    const previous = Number((db.prepare('SELECT value FROM meta WHERE key = ?').get(linesKey(sourceId)) as any)?.value) || storedLines(db, sourceId)
        // about to be the primary for the first time: against its list as a backup
        || (db.prepare('SELECT COUNT(*) AS n FROM backup_channels WHERE source_id = ? AND COALESCE(listed, 1) = 1').get(sourceId) as { n: number }).n;
    shrinkCheck(previous, count, acceptSmaller);
}

/** #636: `unread` is why the provider's own list could not be read, when it could not: that is the reason, not a list that shrank.
 * I-7: a backup's assembled list against the size it had at its last good sync (its own key, else its rows). */
export const backupLinesKey = (sourceId: number) => `backup_lines:${sourceId}`;
export function checkBackupSize(db: Db, sourceId: number, count: number, { acceptSmaller = false }: { acceptSmaller?: boolean } = {}, unread?: string) {
    const previous = Number((db.prepare('SELECT value FROM meta WHERE key = ?').get(backupLinesKey(sourceId)) as any)?.value)
        || backupChannels.count(sourceId);
    shrinkCheck(previous, count, acceptSmaller, unread);
}
export function rememberBackupSize(db: Db, sourceId: number, count: number) {
    db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(backupLinesKey(sourceId), String(count));
}

function shrinkCheck(previous: number, count: number, acceptSmaller: boolean, unread?: string) {
    if (acceptSmaller || previous < SHRINK.minPlaylist || count >= previous * SHRINK.playlist) return;
    if (unread) throw heldError(`Held: the provider's full list could not be read (${unread}); its playlist alone has ${count.toLocaleString('en-AU')} of the usual ${previous.toLocaleString('en-AU')} channels. The last good list is kept`);
    throw heldError(`Held: the provider's list had ${count.toLocaleString('en-AU')} of the usual `
        + `${previous.toLocaleString('en-AU')} channels; the last good list is kept`);
}

/**
 * #169: an install upgraded from before 0348 has no stored count: the lineup it already holds is the baseline (its
 * rows, plus the lines an older server's list of groups never to import left out, D-92), so its first sync is guarded too.
 */
function storedLines(db: Db, sourceId: number) {
    const rows = (db.prepare(`SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ? AND type = 'live'`).get(sourceId) as any).n;
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'import_exclusion_stats'`).get()) return rows;
    return rows + (db.prepare('SELECT COALESCE(SUM(skipped), 0) AS n FROM import_exclusion_stats WHERE source_id = ?').get(sourceId) as any).n;
}

export function rememberPlaylistSize(db: Db, sourceId: number, count: number) {
    db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(linesKey(sourceId), String(count));
}
