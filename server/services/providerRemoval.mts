/**
 * Deleting a provider (#15). It is always the admin's own action: nothing here runs on a timer. `report` says what is on it and
 * nowhere else; `remove` deletes it, and all of its rows, in one transaction.
 *
 * A provider that was the primary keeps its own copy of what moved to the next one (providerPromotion.mts), so its rows alone do
 * not say what would be lost. Series rules and bookings move, so one still on it is only on it. A favourite is copied: it is only
 * on it when its owner has none for the same channel on the primary. One taken off there since is counted too, as nothing tells
 * the two apart: the admin sees its name.
 *
 * `token` stands for exactly what the report lists. What would be lost is only deleted with the token of the present report, so
 * a booking made while the question was on screen is asked about, never lost. A provider that is recording is not deleted.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import * as sqlite from '../db/sqlite.mts';
import { sources } from '../db.mts';
import * as recordingsDb from '../db/recordingsDb.mts';
import type { Db } from '../db/types.mts';
import type { Source } from './providerFields.mts';
import * as providerPromotion from './providerPromotion.mts';
import * as providerAccounts from './providerAccounts.mts';
import * as backupChannels from './backupChannels.mts';
import * as rawChannels from './rawChannels.mts';
import * as channelLinks from './channelLinks.mts';
import { rawNameKey } from './channelMatch.mts';
import { bumpLineupRev } from './libraryRev.mts';

const { getDb } = sqlite;
const lazyRequire = createRequire(import.meta.url); // the recorder: loaded when first needed

const NAMES = 20;
const LEFT_KEPT_MS = 30 * 24 * 60 * 60 * 1000; // providerPromotion.mts

/** How many, and the names of the first of them. */
export interface Items { count: number; names: string[] }
export interface RemovalReport {
    role: 'primary' | 'backup';
    /** Who is the primary once this one is deleted: null when it is a backup, or the only provider. */
    next: { id: number; name: string } | null;
    /** What records from it now: it can't be deleted until these end. */
    recording: string[];
    favourites: Items; seriesRules: Items; bookings: Items;
    /** Channels of the lineup the primary has not listed yet: each comes with its number when it does. */
    channels: Items;
    /** Its guide is on screen, as the primary's is not in. */
    guide: boolean;
    /** Nothing is lost with it. */
    clear: boolean;
    token: string;
}

/** Primary first, then the backups by priority (empty last), then id. */
const inOrder = (list: Source[]) => [...list].sort((a, b) =>
    (a.role === 'backup' ? 1 : 0) - (b.role === 'backup' ? 1 : 0) || (a.priority ?? 999) - (b.priority ?? 999) || a.id - b.id);
const providers = () => inOrder(sources.listParsed().filter(s => s.type !== 'epg'));

/** The backup that takes the place of this primary: the one that was to, else the first. */
function successor(sourceId: number, db: Db): Source | null {
    const all = providers(), rest = all.filter(s => s.id !== sourceId);
    if (all.find(s => s.id === sourceId)?.role === 'backup' || !rest.length) return null;
    const wanted = providerPromotion.pending(db)?.toId;
    return rest.find(s => s.id === wanted) || rest[0]!;
}

interface Row { id: number; name: string | null }

/** The favourites on `sourceId` whose owner has none for the same channel on `mainId`. */
function onlyHere(db: Db, sourceId: number, mainId: number | null): Row[] {
    const names = new Map<string, string>();
    for (const r of db.prepare<[number], { k: string; name: string }>('SELECT stream_id AS k, name FROM backup_channels WHERE source_id = ?').all(sourceId)) names.set(providerPromotion.keyOf(r.k), r.name);
    const onList = (id: number) => db.prepare<[number], { k: string; name: string }>(`SELECT COALESCE(stable_id, item_id) AS k, name FROM playlist_items WHERE source_id = ? AND type = 'live'`).all(id);
    for (const r of onList(sourceId)) names.set(r.k, r.name);
    const starsOn = (id: number) => db.prepare<[number], { id: number; user: number; k: string }>(`SELECT f.id, f.user_id AS user, COALESCE(f.stable_id, f.item_id) AS k FROM favorites f
        JOIN app_users u ON u.id = f.user_id WHERE f.source_id = ? AND f.item_type = 'channel' ORDER BY f.id`).all(id);
    const mine = starsOn(sourceId);
    if (!mine.length) return [];
    const kept = new Set<string>(); // `<user>|<channel on the primary>`, by identity and by name
    const same = new Map<string, string[]>(); // its channel -> the primary's
    if (mainId !== null && mainId !== sourceId) {
        const mainNames = new Map(onList(mainId).map(r => [r.k, r.name]));
        for (const s of starsOn(mainId)) {
            kept.add(`${s.user}|${s.k}`);
            const name = mainNames.get(s.k);
            if (name) kept.add(`${s.user}|name:${rawNameKey(name)}`);
        }
        // Matched as its backup now, or as the primary it was until this one's list is read again.
        const links = db.prepare<[number, number], { k: string; stream: string }>(`SELECT primary_key AS k, backup_stream_id AS stream FROM channel_links
            WHERE primary_source_id = ? AND backup_source_id = ? AND status IN ('auto', 'approved', 'manual')`);
        const pair = (its: string, mains: string) => { same.set(its, [...(same.get(its) || []), mains]); };
        for (const l of links.all(mainId, sourceId)) pair(providerPromotion.keyOf(l.stream), l.k);
        for (const l of links.all(sourceId, mainId)) pair(l.k, providerPromotion.keyOf(l.stream));
    }
    return mine.filter(s => {
        const name = names.get(s.k);
        return !(name && kept.has(`${s.user}|name:${rawNameKey(name)}`)) && !(same.get(s.k) || []).some(k => kept.has(`${s.user}|${k}`));
    }).map(s => ({ id: s.id, name: names.get(s.k) ?? null }));
}

const items = (rows: { name: string | null }[]): Items => ({ count: rows.length, names: [...new Set(rows.map(r => r.name).filter((n): n is string => !!n))].slice(0, NAMES) });

/** What deleting this provider would lose. Changes nothing. Null when there is no such provider (a guide source is not one). */
export function report(sourceId: number, db: Db = getDb(), now = Date.now()): RemovalReport | null {
    const source = providers().find(s => s.id === sourceId);
    if (!source) return null;
    recordingsDb.initSchema();
    providerPromotion.ensure(db);
    const role = source.role === 'backup' ? 'backup' : 'primary', mainId = providerPromotion.currentPrimary(db), next = successor(sourceId, db);
    const recording = db.prepare<{ id: number }, Row>(`SELECT s.id, s.title AS name FROM scheduled_recordings s
        LEFT JOIN recordings r ON r.id = s.recording_id LEFT JOIN recording_moves m ON m.schedule_id = s.id
        WHERE s.status = 'recording' AND @id IN (s.source_id, COALESCE(m.source_id, 0), COALESCE(r.provider_id, 0)) ORDER BY s.id`).all({ id: sourceId });
    const favourites = onlyHere(db, sourceId, mainId);
    const rules = db.prepare<[number], Row>('SELECT id, match AS name FROM recording_rules WHERE source_id = ? ORDER BY id').all(sourceId);
    const bookings = db.prepare<[number, number], Row>(`SELECT id, title AS name FROM scheduled_recordings WHERE source_id = ? AND status IN ('scheduled', 'waiting')
        AND COALESCE(cancelling, 0) = 0 AND program_end + post_buffer_min * 60000 >= ? ORDER BY program_start, id`).all(sourceId, now);
    const channels = mainId === null || mainId === sourceId ? [] : db.prepare<[number, number, number], { k: string; name: string | null }>(`SELECT l.old_key AS k, l.name FROM lineup_left l
        WHERE l.to_source_id = ? AND l.from_source_id = ? AND l.user_id = 0 AND l.created_at >= ?
        AND (l.show = 1 OR EXISTS (SELECT 1 FROM channel_numbers n WHERE n.source_id = l.from_source_id AND n.channel_key = l.old_key)) ORDER BY l.old_key`).all(mainId, sourceId, now - LEFT_KEPT_MS);
    const guide = role === 'backup' && !!db.prepare('SELECT 1 FROM epg_state WHERE source_id = ? AND active_gen >= 0').get(sourceId);
    const lost = [role, next?.id ?? 0, favourites.map(r => r.id), rules.map(r => r.id), bookings.map(r => r.id), channels.map(r => r.k), guide];
    return {
        role, next: next && { id: next.id, name: next.name }, recording: recording.map(r => r.name || 'A recording'),
        favourites: items(favourites), seriesRules: items(rules), bookings: items(bookings), channels: items(channels), guide,
        clear: !recording.length && !next && !favourites.length && !rules.length && !bookings.length && !channels.length && !guide,
        token: createHash('sha256').update(JSON.stringify(lost)).digest('hex').slice(0, 16)
    };
}

/** Every row a provider or guide source has of its own. Also after a sync of it that was still writing when it was deleted. */
export function dropRows(sourceId: number, db: Db = getDb()): void {
    const gone = db.transaction(() => {
        const n = ['categories', 'playlist_items', 'epg_programs'].map(t => db.prepare(`DELETE FROM ${t} WHERE source_id = ?`).run(sourceId).changes);
        // 0117: a deleted source's channels will not come back: their numbers are free.
        for (const t of ['epg_state', 'sync_status', 'channel_numbers']) db.prepare(`DELETE FROM ${t} WHERE source_id = ?`).run(sourceId);
        providerAccounts.remove(sourceId); // 0168
        backupChannels.removeFor(sourceId); // 0170
        rawChannels.removeFor(sourceId); // 0178
        channelLinks.removeFor(sourceId); // 0171
        providerPromotion.forget(db, sourceId); // #180: a change from or to it has nothing left to carry, or nowhere to go
        return n;
    })();
    bumpLineupRev(); // 0894: gone from the guide at once
    console.log(`[Source] Removed the rows of source ${sourceId}: ${gone[0]} categories, ${gone[1]} items, ${gone[2]} EPG programs`);
}

export type Removal = { removed: true; next: number | null } | { removed: false; reason: 'recording' | 'left'; report: RemovalReport };

/**
 * Delete it, unless it records now, or something would be lost that `token` does not stand for. In one go: its series rules and
 * bookings are ended as a viewer would, and the other providers close up, the successor as the primary (`next`: to be synced).
 */
export function remove(sourceId: number, token: string | null, saveOrder: (ids: number[]) => void, db: Db = getDb()): Removal {
    const ending: Promise<unknown>[] = [];
    try {
        return db.transaction((): Removal => {
            const now = report(sourceId, db);
            if (now?.recording.length) return { removed: false, reason: 'recording', report: now };
            if (now && !now.clear && token !== now.token) return { removed: false, reason: 'left', report: now };
            if (now) {
                const rules = db.prepare<[number], Row>('SELECT id, match AS name FROM recording_rules WHERE source_id = ?').all(sourceId);
                for (const r of rules) lazyRequire('./recordingRules.mts').remove(r.id);
                for (const b of db.prepare<[number], { id: number }>(`SELECT id FROM scheduled_recordings WHERE source_id = ? AND status IN ('scheduled', 'waiting')`).all(sourceId)) {
                    ending.push(lazyRequire('./recordingEngine.mts').cancelScheduled(b.id)); // one not started is cancelled before this returns
                }
                db.prepare('DELETE FROM favorites WHERE source_id = ?').run(sourceId);
                db.prepare('DELETE FROM epg_mappings WHERE source_id = ?').run(sourceId);
            }
            dropRows(sourceId, db);
            sources.delete(sourceId);
            if (now) {
                const rest = providers().map(s => s.id), next = now.next?.id ?? null;
                if (rest.length) saveOrder(next === null ? rest : [next, ...rest.filter(id => id !== next)]);
                return { removed: true, next };
            }
            return { removed: true, next: null };
        })();
    } finally {
        for (const e of ending) e.catch(err => console.error('[Source] A booking on the deleted provider was not ended:', (err as Error).message));
    }
}
