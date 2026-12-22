/**
 * R8 (Plan B, pilot, 0217): live groups a provider's sync never imports. Mark selects about
 * 1,000 of the playlist's ~18,000 channels; hiding keeps the rest in the database, the linker's
 * search space and every sync's writes. A group listed here is skipped at the next sync instead:
 * its channels are not written, and the ones already there are purged as stale, exactly as if
 * the provider had dropped them.
 *
 * Reversible: the group itself (its `categories` row) is still saved, so it stays in the
 * catalogue and can be taken off the list; the next sync imports it again with the same
 * identities (stable ids come from the provider's own ids, and M3U positions are counted over
 * every line, skipped ones included, so nothing else moves).
 *
 * Guarded: a group holding a favourite, or the channel of a scheduled or running recording,
 * can't be excluded (it would lose its row). Setting `importExclusions`:
 * { "<sourceId>": ["<categoryId>", ...] }. Each sync records how many rows each excluded group
 * skipped (import_exclusion_stats), so the effect can be measured before anything is promised.
 */
import * as dbApi from '../db.mts';
import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';

const { getDb } = sqlite;

/** Why a group may not be excluded. */
export interface Blocker { id: string; reason: string }
/** A live group as the settings page lists it. */
export interface GroupState { id: string; name: string; imported: number; excluded: boolean; skippedAtLastSync: number | null }

export function ensureTable(db: Db = getDb()): void {
    db.exec(`CREATE TABLE IF NOT EXISTS import_exclusion_stats (
        source_id INTEGER NOT NULL, category_id TEXT NOT NULL, skipped INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (source_id, category_id))`);
}

async function settingsNow(): Promise<{ importExclusions?: Record<string, string[]> }> {
    try { return await dbApi.settings.get(); } catch { return {}; }
}

/** The excluded live category ids of a source, as a Set (empty when none). */
export async function excludedFor(sourceId: number): Promise<Set<string>> {
    const all = (await settingsNow()).importExclusions || {};
    const list = all[String(sourceId)];
    return new Set(Array.isArray(list) ? list.map(String) : []);
}

/**
 * Filter one batch of live items ({ category_id, ... }); `tally` (Map category -> count) is
 * added to. Returns the items to import. Positions and ids are the caller's, untouched.
 */
export function filterItems<T extends { category_id?: unknown } | null | undefined>(items: T[], excluded: Set<string> | null | undefined, tally?: Map<string, number>): T[] {
    if (!excluded || excluded.size === 0) return items;
    const kept: T[] = [];
    for (const it of items) {
        const cat = it && it.category_id != null ? String(it.category_id) : null;
        if (cat !== null && excluded.has(cat)) {
            if (tally) tally.set(cat, (tally.get(cat) || 0) + 1);
        } else {
            kept.push(it);
        }
    }
    return kept;
}

/** After a sync: what each excluded group skipped (0 for a listed group the playlist no longer has). */
export function recordSkipped(sourceId: number, excluded: Set<string> | null | undefined, tally: Map<string, number>, now = Date.now()): void {
    if (!excluded || excluded.size === 0) return;
    const db: Db = getDb();
    ensureTable(db);
    const put = db.prepare(`INSERT OR REPLACE INTO import_exclusion_stats (source_id, category_id, skipped, at) VALUES (?, ?, ?, ?)`);
    db.transaction(() => {
        db.prepare('DELETE FROM import_exclusion_stats WHERE source_id = ?').run(sourceId);
        for (const cat of excluded) put.run(sourceId, cat, tally.get(cat) || 0, now);
    })();
    const total = [...tally.values()].reduce((a, b) => a + b, 0);
    console.log(`[Sync] Source ${sourceId}: ${total} live channels in ${excluded.size} excluded group(s) not imported`);
}

/**
 * Categories of `categoryIds` that may not be excluded, with why: [{ id, reason }]. A favourite
 * (by stable identity or id) or a scheduled/waiting/recording schedule's channel in the group.
 */
export function blockers(sourceId: number, categoryIds: readonly string[]): Blocker[] {
    const db: Db = getDb();
    const out: Blocker[] = [];
    for (const id of categoryIds.map(String)) {
        const fav = db.prepare(`
            SELECT 1 FROM playlist_items p JOIN favorites f ON f.source_id = p.source_id AND f.item_type = 'channel'
              AND ((f.stable_id IS NULL AND f.item_id = p.item_id) OR (f.stable_id IS NOT NULL AND f.stable_id = p.stable_id))
            WHERE p.source_id = ? AND p.type = 'live' AND p.category_id = ? LIMIT 1
        `).get(sourceId, id);
        if (fav) { out.push({ id, reason: 'it has a favourite channel' }); continue; }
        let sched: unknown = null;
        try {
            sched = db.prepare(`
                SELECT 1 FROM scheduled_recordings s JOIN playlist_items p ON p.source_id = s.source_id
                  AND ((s.channel_stable_id IS NULL AND p.item_id = s.channel_item_id) OR (s.channel_stable_id IS NOT NULL AND p.stable_id = s.channel_stable_id))
                WHERE s.source_id = ? AND s.status IN ('scheduled', 'waiting', 'recording') AND p.category_id = ? LIMIT 1
            `).get(sourceId, id);
        } catch { sched = null; } // no recordings table yet
        if (sched) out.push({ id, reason: 'a recording is scheduled on one of its channels' });
    }
    return out;
}

/**
 * S2 (0240): the exclusions a sync may apply NOW. The guard in setExcluded() ran when the list
 * was saved; a favourite or a schedule added since then (from the guide, a rule, another device)
 * protects its group again, so a blocked group is imported as usual this sync and logged. Called
 * when the sync filters and again right before it purges, so one added mid-sync counts too.
 */
export function applicable<E extends Set<string> | null | undefined>(sourceId: number, excluded: E): { excluded: E | Set<string>; blocked: Blocker[] } {
    if (!excluded || excluded.size === 0) return { excluded, blocked: [] };
    const blocked = blockers(sourceId, [...excluded]);
    if (blocked.length === 0) return { excluded, blocked };
    for (const b of blocked) console.warn(`[Sync] Source ${sourceId}: group "${b.id}" stays imported this sync: ${b.reason}`);
    const ids = new Set(blocked.map(b => b.id));
    return { excluded: new Set([...excluded].filter(id => !ids.has(id))), blocked };
}

/** For the settings UI: every live group of a source with its size and exclusion state. */
export async function overview(sourceId: number): Promise<GroupState[]> {
    const db: Db = getDb();
    ensureTable(db);
    const excluded = await excludedFor(sourceId);
    const stats = new Map(db.prepare<[number], { category_id: string; skipped: number; at: number }>('SELECT category_id, skipped, at FROM import_exclusion_stats WHERE source_id = ?')
        .all(sourceId).map(r => [String(r.category_id), r]));
    return db.prepare<[number], { id: string; name: string; imported: number }>(`
        SELECT c.category_id AS id, c.name,
               (SELECT COUNT(*) FROM playlist_items p WHERE p.source_id = c.source_id AND p.type = 'live' AND p.category_id = c.category_id) AS imported
        FROM categories c WHERE c.source_id = ? AND c.type = 'live'
        ORDER BY CASE WHEN c.sort_order IS NULL THEN 1 ELSE 0 END, c.sort_order ASC, c.name ASC
    `).all(sourceId).map(c => ({
        id: String(c.id), name: c.name, imported: c.imported,
        excluded: excluded.has(String(c.id)),
        skippedAtLastSync: stats.get(String(c.id))?.skipped ?? null
    }));
}

/** Save a source's list after the guard. Resolves { ok, blocked? }. Takes effect at the next sync. */
export async function setExcluded(sourceId: number, categoryIds: unknown): Promise<{ ok: true } | { ok: false; blocked: Blocker[] }> {
    const ids = [...new Set((Array.isArray(categoryIds) ? categoryIds : []).map(String))].slice(0, 5000);
    const current = await excludedFor(sourceId);
    const added = ids.filter(id => !current.has(id));
    const blocked = blockers(sourceId, added);
    if (blocked.length) return { ok: false, blocked };
    const all = { ...((await settingsNow()).importExclusions || {}) };
    if (ids.length) all[String(sourceId)] = ids; else delete all[String(sourceId)];
    await dbApi.settings.update({ importExclusions: all });
    return { ok: true };
}
