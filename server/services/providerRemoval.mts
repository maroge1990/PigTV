/**
 * Deleting a provider. The primary stays what it is until the next provider's channels are in, which takes its place as in
 * a reorder (providerPromotion.mts). It is then a backup, marked `removing`, until its lineup has moved, no recording runs
 * on it and it is not syncing; `finish` then deletes it. So nothing is lost when the server stops in between, or when the
 * new primary cannot be read yet.
 */
import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import { sources, type Source } from '../db.mts';
import * as providerPromotion from './providerPromotion.mts';
import * as epgMapping from './epgMapping.mts';
import * as providerAccounts from './providerAccounts.mts';
import * as backupChannels from './backupChannels.mts';
import * as rawChannels from './rawChannels.mts';
import * as channelLinks from './channelLinks.mts';
import { bumpLibraryRev, bumpLineupRev } from './libraryRev.mts';
import { createRequire } from 'node:module';

const { getDb } = sqlite;
// The recorder: not started for a settings page.
const lazyRequire = createRequire(import.meta.url);

export type Wait = 'primary' | 'lineup' | 'guide' | 'recording';

/** Being deleted. Void once anything but a reorder (sources.setOrder) has written its row since: an edit, or an older version. */
export function isRemoving(s: Source): boolean {
    if (s.role === 'backup') return !!s.removing && s.removing === s.updated_at;
    const change = providerPromotion.pending();
    return !!change && change.fromId === s.id && change.removing && !change.expired;
}

/** What a provider being deleted still waits for. */
export function waitsFor(sourceId: number, db: Db = getDb()): Wait[] {
    const waits: Wait[] = [];
    const change = providerPromotion.pending(db);
    if (change?.fromId === sourceId && !change.expired) waits.push('primary');
    if (providerPromotion.neededBy(sourceId, db)) waits.push('lineup');
    if (guideFailed(db, sourceId)) waits.push('guide');
    if (records(db, sourceId)) waits.push('recording');
    return waits;
}

/** The new primary's guide could not be read yet, so this one's stands in; for a month at most. */
function guideFailed(db: Db, sourceId: number): boolean {
    const s = sources.listParsed().find(x => x.id === sourceId), primary = providerPromotion.currentPrimary(db);
    if (!s?.removing || primary === null || primary === sourceId || Date.parse(s.removing) < Date.now() - 30 * 24 * 3600e3) return false;
    return !!db.prepare('SELECT 1 FROM epg_programs WHERE source_id = ? LIMIT 1').get(sourceId)
        && !db.prepare('SELECT 1 FROM epg_state WHERE source_id = ?').get(primary)
        && !!db.prepare(`SELECT 1 FROM sync_status WHERE source_id = ? AND type = 'epg' AND status = 'error'`).get(primary);
}

function records(db: Db, sourceId: number): boolean {
    const table = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'scheduled_recordings'`).get();
    if (table && db.prepare(`SELECT 1 FROM scheduled_recordings WHERE source_id = ? AND status = 'recording' LIMIT 1`).get(sourceId)) return true;
    if (providerPromotion.awaitsRecording(sourceId, db)) return true;
    const { active } = lazyRequire('./recordingCapture.mts') as typeof import('./recordingCapture.mts');
    return [...active.values()].some(e => e.providerId === sourceId); // a recording of another provider's channel can run on it
}

/** Primary first, then the backups by priority (empty last), then id. */
export const inOrder = (providers: Source[]): Source[] => [...providers].sort((a, b) =>
    (a.role === 'backup' ? 1 : 0) - (b.role === 'backup' ? 1 : 0) || (a.priority ?? 999) - (b.priority ?? 999) || a.id - b.id);

export const placesOf = (ids: number[]) => ids.map((id, i) => ({ id, role: i === 0 ? 'primary' : 'backup', priority: i === 0 ? null : i }));

/** Everything kept under a source's id, but for the favourites, rules and bookings, which are a person's. */
export function dropRows(db: Db, sourceId: number): void {
    for (const table of ['categories', 'playlist_items', 'epg_programs', 'epg_state', 'sync_status']) {
        db.prepare(`DELETE FROM ${table} WHERE source_id = ?`).run(sourceId);
    }
    providerPromotion.ensure(db);
    for (const table of ['epg_mappings', 'epg_inherited']) { // those of a channel that may still move go with it
        db.prepare(`DELETE FROM ${table} WHERE source_id = ? AND channel_key NOT IN (SELECT old_key FROM lineup_left WHERE from_source_id = ? AND user_id = 0)`).run(sourceId, sourceId);
    }
    providerPromotion.forget(db, sourceId); // 0117: its numbers are free
    providerAccounts.remove(sourceId); // 0168
    backupChannels.removeFor(sourceId); // 0170
    rawChannels.removeFor(sourceId); // 0178
    channelLinks.removeFor(sourceId); // 0171
}

/** Delete a provider now, all of it or nothing, and close up the places of the others. */
export function remove(sourceId: number): void {
    const db = getDb();
    db.transaction(() => {
        const change = providerPromotion.pending(db);
        if (change?.toId === sourceId) providerPromotion.clear(db);
        sources.delete(sourceId, { before: () => dropRows(db, sourceId) });
        const rest = inOrder(sources.listParsed().filter(s => s.type !== 'epg'));
        const places = placesOf(rest.map(s => s.id));
        if (rest.length && rest[0]!.role !== 'backup' && places.some((p, i) => (rest[i]!.priority ?? null) !== p.priority)) {
            sources.setOrder(places.map((p, i) => ({ ...p, role: rest[i]!.role || p.role })));
        }
    })();
    epgMapping.reset(); // its guide is gone
    bumpLineupRev(); // 0894
    bumpLibraryRev(); // nothing else here triggers a sync, which would bump it on its own
}

/** Delete every provider whose turn has come. `busy`: it is syncing, and would write rows after its delete. */
export function finish(busy: (sourceId: number) => boolean): void {
    for (const s of sources.listParsed()) {
        if (!isRemoving(s) || busy(s.id) || waitsFor(s.id).length) continue;
        remove(s.id);
        console.log(`[Source] ${s.name} is deleted: everything that could move has moved`);
    }
}
