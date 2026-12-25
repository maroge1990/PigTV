/**
 * #57: programme search. An FTS5 index (`epg_search`: title, subtitle; rowid = epg_programs.id) over the active
 * guide generations' programmes that have not ended, rebuilt whole when a guide swap lands (guideWrite calls
 * scheduleRebuild) and built on the first search when it is missing or behind.
 * #634: only of the guide channels a shown channel has (a third of production's guide): a search shows no others. Those
 * it covers are kept in meta `epg_search_ids`; when a shown channel has another one (a group shown, a guide chosen), only
 * that one's programmes are added. One no longer shown stays until the next guide. Titles are folded (textFold.mts), so
 * "hojgaard" finds "Højgaard" here as it does among the channels.
 *
 * A build writes `epg_search_next` in slices, yielding to the loop between them, then swaps it in with one rename,
 * so a search sees the old index or the new one, never half of one. What the index was built from is kept in
 * meta `epg_search_sig`: each source's active generation and its newest programme id (an index seek each), so a guide
 * written straight into the active generation (a test, an older database) is noticed too, while a sync's next
 * generation, still being written, is not.
 *
 * A query is its words, each a prefix ("doc wh" finds "Doctor Who"), all of them required. A query with no word in it
 * ("%%", "++") falls back to a LIKE on the title with % and _ escaped.
 */
import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import { foldText } from './textFold.mts';
import { createRequire } from 'node:module';

const { getDb } = sqlite;

const SLICE = 5000;
const SIG_KEY = 'epg_search_sig';
const IDS_KEY = 'epg_search_ids';
/** Part of the signature: raised when what is written to the index changes, so an index from before is built again. */
const WRITTEN_AS = 'v2';
/** Guide channels added in one write. */
const ADD_CHANNELS = 100;
const AHEAD_MS = 8 * 24 * 3600 * 1000; // the LIKE fallback looks this far ahead
let building: Promise<void> | null = null; // the running build's promise
const stats = { builds: 0, added: 0, lastBuildMs: 0, lastRows: 0, queries: 0 };

// It imports this module.
const lazyRequire = createRequire(import.meta.url);
/** The guide channels a shown channel has. */
const shownIds = (): string[] => lazyRequire('./librarySearch.mts').shownGuideIds();

const FTS_SQL = (name: string) => `CREATE VIRTUAL TABLE ${name} USING fts5(title, subtitle, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')`;

/** What the index must have been built from to be current. */
function signature(db = getDb()) {
    const sources = [];
    let last = Number.MIN_SAFE_INTEGER;
    // Every source with programmes, by index seeks on idx_epg_source_gen (no scan of the guide).
    const next = db.prepare<unknown[], { source_id: number }>('SELECT source_id FROM epg_programs WHERE source_id > ? ORDER BY source_id LIMIT 1');
    for (;;) {
        const row = next.get(last);
        if (!row) break;
        sources.push(row.source_id);
        last = row.source_id;
    }
    const gen = db.prepare<unknown[], { active_gen: number }>('SELECT active_gen FROM epg_state WHERE source_id = ?');
    const top = db.prepare<unknown[], { id: number | null }>('SELECT MAX(id) AS id FROM epg_programs WHERE source_id = ? AND gen = ?');
    return `${WRITTEN_AS}|` + sources.map(s => {
        const g = gen.get(s)?.active_gen ?? 0;
        return `${s}:${g}:${top.get(s, g)?.id ?? 0}`;
    }).join(',');
}

function hasTable(db: Db, name: string) {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = ? AND type = 'table'`).get(name);
}

function builtSig(db: Db) {
    if (!hasTable(db, 'epg_search')) return null;
    return (db.prepare('SELECT value FROM meta WHERE key = ?').get(SIG_KEY) as { value: string } | undefined)?.value ?? null;
}

/** The guide channels the index covers, read again only when it was written since. */
let covered: { db: Db; text: string; ids: Set<string> } | null = null;
function coveredIds(db: Db): Set<string> {
    const text = (db.prepare('SELECT value FROM meta WHERE key = ?').get(IDS_KEY) as { value: string } | undefined)?.value ?? '[]';
    if (covered?.db !== db || covered.text !== text) covered = { db, text, ids: new Set(JSON.parse(text)) };
    return covered.ids;
}
const saveMeta = (db: Db, key: string, value: string) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

/** The shown channels' guide channels the index does not cover. */
function missingIds(db: Db): string[] {
    const ids = coveredIds(db);
    return shownIds().filter(id => !ids.has(id));
}

function isCurrent(db = getDb()) {
    const built = builtSig(db);
    return built !== null && built === signature(db) && !missingIds(db).length;
}

interface Row { id: number; title: string | null; data: string | null }
/** Text as it is indexed. Most of it is plain ASCII, whose case the tokenizer folds. */
const indexed = (text: string): string => (/[^\x00-\x7f]/.test(text) ? foldText(text) : text);
function writer(db: Db, table: string): (r: Row) => void {
    const insert = db.prepare(`INSERT INTO ${table} (rowid, title, subtitle) VALUES (?, ?, ?)`);
    return (r: Row) => {
        let sub = null;
        if (r.data) { try { sub = JSON.parse(r.data).sub || null; } catch (e) { sub = null; } }
        insert.run(r.id, indexed(r.title || ''), typeof sub === 'string' ? indexed(sub) : null);
    };
}

/** Add the programmes of guide channels that a shown channel has only now. */
async function add(missing: string[]) {
    const db = getDb(), now = Date.now(), write = writer(db, 'epg_search');
    const read = db.prepare<unknown[], Row>('SELECT id, title, data FROM epg_live WHERE channel_id = ? AND end_time > ?');
    for (let i = 0; i < missing.length; i += ADD_CHANNELS) {
        const ids = missing.slice(i, i + ADD_CHANNELS);
        db.transaction(() => {
            ids.flatMap(id => read.all(id, now)).sort((a, b) => a.id - b.id).forEach(write); // in rowid order: FTS5 flushes at each step back
            saveMeta(db, IDS_KEY, JSON.stringify([...coveredIds(db), ...ids]));
        })();
        await new Promise(resolve => setImmediate(resolve));
    }
    stats.added += missing.length;
}

/** Bring the index up to date: whole for another guide, else what it misses. */
async function update() {
    const db = getDb(), built = builtSig(db);
    if (built !== null && built === signature(db)) await add(missingIds(db));
    else await build();
}

async function build() {
    const db = getDb();
    const ids = shownIds(), shown = new Set(ids);
    const t0 = Date.now();
    const sig = signature(db);
    const now = Date.now();
    db.exec('DROP TABLE IF EXISTS epg_search_next');
    db.exec(FTS_SQL('epg_search_next'));
    const read = db.prepare<unknown[], Row & { channel_id: string }>(`SELECT id, channel_id, title, data FROM epg_live WHERE id > ? AND end_time > ? ORDER BY id LIMIT ?`);
    const write = writer(db, 'epg_search_next');
    let after = -1;
    let rows = 0;
    for (;;) {
        const slice = read.all(after, now, SLICE);
        if (!slice.length) break;
        db.transaction(() => {
            for (const r of slice) if (shown.has(r.channel_id)) { write(r); rows++; } // in SQL it took twice as long
        })();
        after = slice[slice.length - 1]!.id;
        if (slice.length < SLICE) break;
        await new Promise(resolve => setImmediate(resolve));
    }
    db.transaction(() => {
        db.exec('DROP TABLE IF EXISTS epg_search');
        db.exec('ALTER TABLE epg_search_next RENAME TO epg_search');
        saveMeta(db, SIG_KEY, sig);
        saveMeta(db, IDS_KEY, JSON.stringify(ids));
    })();
    stats.builds++;
    stats.lastBuildMs = Date.now() - t0;
    stats.lastRows = rows;
}

/** Rebuild now in the background (a guide swap landed). One build at a time; a build behind it runs once it ends. */
function scheduleRebuild() {
    const start = () => {
        building = update().catch(err => { console.warn('[Search] Building the programme index failed:', err.message); })
            .finally(() => { building = null; });
        return building;
    };
    return building ? building.then(() => (isCurrent() ? undefined : (building || start()))) : start();
}

/** Resolves once the index is current, building it when it is missing or behind (the first search after a start). */
async function ensureIndex() {
    for (let i = 0; i < 3; i++) {
        if (building) await building;
        if (isCurrent()) return true;
        if (!building) await scheduleRebuild();
    }
    return hasTable(getDb(), 'epg_search');
}

/** The query's words (letters and digits), folded, at most 8. */
function words(q: unknown) {
    return (foldText(String(q).normalize('NFKC')).match(/[\p{L}\p{N}]+/gu) || []).slice(0, 8);
}

/** `"word"*` for each word, all required. */
function ftsQuery(list: string[]) {
    return list.map((w: string) => `"${w.replace(/"/g, '""')}"*`).join(' ');
}

/** A LIKE pattern for `text` anywhere, with % _ and \ taken literally (ESCAPE '\'). */
function likeAnywhere(text: unknown) {
    return `%${String(text).replace(/[\\%_]/g, c => `\\${c}`)}%`;
}

/**
 * The epg_live rows ({ id, channel_id, source_id, title, start_time, end_time, flags, data }) matching `q` that have not
 * ended at `now`, soonest first, as one statement's iterator: the caller reads only as far as it needs (and a `break`
 * ends the statement). Builds the index first if it has to. `stats.queries` counts the statements run.
 */
interface Match { id: number; channel_id: string; source_id: number; title: string; start_time: number; end_time: number; flags: number | null; data: string | null }
async function matches(q: unknown, { now = Date.now() } = {}) {
    const db = getDb();
    const list = words(q);
    stats.queries++;
    if (!list.length) {
        return db.prepare<unknown[], Match>(`SELECT id, channel_id, source_id, title, start_time, end_time, flags, data FROM epg_live
            WHERE end_time > ? AND start_time < ? AND title LIKE ? ESCAPE '\\'
            ORDER BY start_time ASC, id ASC`).iterate(now, now + AHEAD_MS, likeAnywhere(String(q).trim()));
    }
    await ensureIndex();
    return db.prepare<unknown[], Match>(`SELECT p.id, p.channel_id, p.source_id, p.title, p.start_time, p.end_time, p.flags, p.data
        FROM epg_search s JOIN epg_live p ON p.id = s.rowid
        WHERE epg_search MATCH ? AND p.end_time > ?
        ORDER BY p.start_time ASC, p.id ASC`).iterate(ftsQuery(list), now);
}

const _building = () => building;
export { matches, scheduleRebuild, ensureIndex, isCurrent, signature, words, likeAnywhere, stats, _building };
