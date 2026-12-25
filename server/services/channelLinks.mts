/**
 * The channel linker (0171, multi-provider brief 2.4).
 *
 * Every visible live channel of the primary is linked to the same channel at each backup
 * provider (and to the primary's own "(Backup)" feed of it, a *sibling*), so a play that fails
 * on the primary can go somewhere else (P6). Links live in `channel_links`, keyed by the
 * primary channel's identity (source + COALESCE(stable_id, item_id), the favourites' key).
 *
 * Relinking recomputes `auto`/`pending` rows and keeps the admin's decisions (`approved`,
 * `rejected`, `manual`), which rank ahead of computed ones. A kept row whose stream has gone is
 * `broken` (and comes back to what it was if the stream returns); a rejected one is dropped.
 *
 * Nothing here returns a stream URL or a login: `url_data` is never read.
 */
import * as dbApi from '../db.mts';
import * as sqlite from '../db/sqlite.mts';
import { describe, feedsDiffer, fold, plainName, regionOf, siblingCandidatesFor, candidatesFor, indexBackup } from './channelMatch.mts';
import type { Candidate, Features, RawRow, SiblingCandidate, SiblingFeed } from './channelMatch.mts';
import * as epgMapping from './epgMapping.mts';
import * as libraryRev from './libraryRev.mts';
import * as rawChannels from './rawChannels.mts';
import { storedFeed, streamIdOf } from './rawChannels.mts';
import { LISTED_SQL, NUMBER_JOIN, assignChannelNumbers } from './channelNumbers.mts';
import type { Db, Flag } from '../db/types.mts';

const { getDb } = sqlite;

/** What a stored link may be: computed ones are 'auto' and 'pending', the rest an admin's or a relink's verdict. */
export type LinkStatus = 'auto' | 'pending' | 'approved' | 'manual' | 'rejected' | 'broken';
/** A row of channel_links. */
export interface LinkRow {
    id: number; primary_source_id: number; primary_key: string; backup_source_id: number; backup_stream_id: string;
    method: string; status: LinkStatus; rank: number; score: number | null; updated_at: number | null;
    /** #567: what the backup's stream was (identityOf) when it was last matched to the channel, or a person chose it; null when not known. */
    backup_identity?: string | null;
}
/** A link a relink will write, its place in the list being its rank. */
type PlannedLink = Pick<LinkRow, 'backup_stream_id' | 'method' | 'status' | 'score' | 'updated_at' | 'backup_identity'> & { id: number | null };

/** A provider as the linker reads it (db.sources.listParsed). */
interface Provider { id: number; name: string; type: string; role?: string; enabled?: boolean; priority?: number | null }

/** A listed channel of a primary (visibleChannels). */
export interface PrimaryChannel extends Features {
    sourceId: number; key: string; itemId: string; tvgId: string | null; categoryId: string | null; categoryName: string | null;
    number: number | null; categoryIds: Set<string | null>;
}
type StatusCounts = Record<LinkStatus, number>;
/** What a relink did; `skipped` when there is no backup to link to. */
export type RelinkResult = { skipped: true } | { channels: number; siblings: Record<string, StatusCounts>; backups: Record<string, StatusCounts>; ms?: number };

export const MAX_RANK = 3;
const KEPT = new Set<LinkStatus>(['approved', 'rejected', 'manual', 'broken']);
const USABLE = new Set<LinkStatus>(['auto', 'approved', 'manual']);
export const STATUSES: LinkStatus[] = ['auto', 'pending', 'approved', 'manual', 'rejected', 'broken'];

/**
 * What one (primary channel, provider) pair's rows should be after a relink. `existing` are its
 * rows now; `fresh` the computed candidates; `exists(streamId)` whether a stream is still listed.
 * Kept decisions first (the newest first), then computed rows up to MAX_RANK, then broken and
 * rejected rows. Returns rows without rank; the order is the rank.
 */
export function planLinks(existing: LinkRow[], fresh: Pick<Candidate | SiblingCandidate, 'streamId' | 'method' | 'status' | 'score'>[], exists: (streamId: string) => boolean, now: number): PlannedLink[] {
    const kept: LinkRow[] = [];
    for (const r of existing) {
        if (!KEPT.has(r.status)) continue;
        const there = exists(r.backup_stream_id);
        if (r.status === 'rejected') { if (there) kept.push(r); continue; }
        if (r.status === 'broken') {
            kept.push(there ? { ...r, status: r.method === 'manual' ? 'manual' : 'approved', updated_at: now } : r);
        } else {
            kept.push(there ? r : { ...r, status: 'broken', updated_at: now });
        }
    }
    const good = kept.filter(r => r.status === 'approved' || r.status === 'manual')
        .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0) || a.rank - b.rank);
    const taken = new Set(kept.map(r => r.backup_stream_id));
    const previous = new Map(existing.filter(r => !KEPT.has(r.status)).map(r => [r.backup_stream_id, r]));
    const computed = fresh.filter(c => !taken.has(c.streamId)).slice(0, Math.max(0, MAX_RANK - good.length)).map(c => {
        const old = previous.get(c.streamId);
        const same = old && old.method === c.method && old.status === c.status;
        return {
            id: old ? old.id : null, backup_stream_id: c.streamId, method: c.method, status: c.status,
            score: c.score, updated_at: same ? old.updated_at : now
        };
    });
    const tail = kept.filter(r => r.status === 'broken' || r.status === 'rejected').sort((a, b) => a.rank - b.rank);
    return [...good, ...computed, ...tail];
}

// ---- the store ---------------------------------------------------------------

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

/** #610: how long a relink works before it lets waiting requests in; a test makes it 0, a pause at every step. */
export const tuning = { sliceMs: 20 };
type Pace = () => Promise<void> | undefined;
/** Asked between two steps of the work: a promise to await once the slice is used up, else nothing. */
function pacer(): Pace {
    let from = performance.now();
    return () => performance.now() - from < tuning.sliceMs ? undefined : tick().then(() => { from = performance.now(); });
}

function providers(): { all: Provider[]; primaries: Provider[]; backups: Provider[] } {
    // I-4 (#273): the sources' one parsed, frozen list (db.sources.listParsed); read only.
    const all = (dbApi.sources.listParsed() as Provider[]).filter(s => s && s.type !== 'epg');
    return {
        all,
        primaries: all.filter(s => s.role !== 'backup'),
        backups: all.filter(s => s.role === 'backup')
    };
}

/** The listed live channel rows of a primary source. */
function visibleRows(sourceId: number) {
    const db: Db = getDb();
    return db.prepare<[number], { source_id: number; item_id: string; stable_id: string | null; channel_key: string; name: string; tvg_id: string | null;
        category_id: string | null; category_name: string | null; number: number | null }>(`
        SELECT p.source_id, p.item_id, p.stable_id, COALESCE(p.stable_id, p.item_id) AS channel_key,
               p.name, p.tvg_id, p.category_id, c.name AS category_name, n.number
        FROM playlist_items p
        LEFT JOIN categories c ON c.source_id = p.source_id AND c.type = p.type AND c.category_id = p.category_id
        ${NUMBER_JOIN}
        WHERE ${LISTED_SQL} AND p.source_id = ?
        ORDER BY COALESCE(p.sort_order, 999999999), p.name, p.id
    `).all(sourceId);
}

type VisibleRow = ReturnType<typeof visibleRows>[number];

/** One row of them into `byKey`, one channel per identity, describe()'d. */
function addVisible(byKey: Map<string, PrimaryChannel>, r: VisibleRow, rawMap: Map<string | null, RawRow>): void {
    const had = byKey.get(r.channel_key);
    if (had) { had.categoryIds.add(r.category_id); return; }
    const tvgId = epgMapping.effectiveTvgId(r.source_id, r.stable_id, r.item_id, r.tvg_id);
    byKey.set(r.channel_key, {
        ...describe({ name: r.name, group: r.category_name, tvgId, raw: rawMap.get(streamIdOf(r.stable_id)) }),
        sourceId: r.source_id, key: r.channel_key, itemId: r.item_id, tvgId,
        categoryId: r.category_id, categoryName: r.category_name, number: r.number ?? null,
        categoryIds: new Set([r.category_id])
    });
}

/** The listed live channels of a primary source (linked siblings included), one per identity, describe()'d. */
export function visibleChannels(sourceId: number): PrimaryChannel[] {
    const rows = visibleRows(sourceId), rawMap: Map<string | null, RawRow> = rawChannels.loadMap(sourceId);
    const byKey = new Map<string, PrimaryChannel>();
    for (const r of rows) addVisible(byKey, r, rawMap);
    return [...byKey.values()];
}

type NewLink = Omit<LinkRow, 'id'> & { id: number | null };

const COLUMNS = ['primary_source_id', 'primary_key', 'backup_source_id', 'backup_stream_id', 'method', 'status', 'rank', 'score', 'updated_at', 'backup_identity'] as const;

/** Make the rows of one provider (or one primary's siblings), now `existing`, these, in one transaction. #610: only those that differ are written. */
function writeRows(existing: LinkRow[], rows: NewLink[]): void {
    const db: Db = getDb();
    const insert = db.prepare(`
        INSERT INTO channel_links (id, primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at, backup_identity)
        VALUES (@id, @primary_source_id, @primary_key, @backup_source_id, @backup_stream_id, @method, @status, @rank, @score, @updated_at, @backup_identity)
    `);
    const had = new Map(existing.map(r => [r.id, r]));
    const same = new Set<number>();
    for (const r of rows) {
        const was = r.id == null ? undefined : had.get(r.id);
        if (was && COLUMNS.every(c => was[c] === r[c])) same.add(was.id);
    }
    const drop = db.prepare('DELETE FROM channel_links WHERE id = ?');
    db.transaction(() => {
        for (const r of existing) if (!same.has(r.id)) drop.run(r.id);
        for (const r of rows) if (r.id == null || !same.has(r.id)) insert.run(r);
    })();
    libraryRev.bumpLineupRev(); // 0894: siblings decide visibility
}

const OUT_OF_PLAY = new Set<LinkStatus>(['broken', 'rejected']);

/**
 * [row, rank] in order: the candidates rank 1, 2, 3...; broken and rejected rows rank after
 * MAX_RANK (and after every candidate), so rank 1 is always a candidate when there is one.
 */
function rankedOrder<R extends { status: LinkStatus }>(rows: R[]): [R, number][] {
    const live = rows.filter(r => !OUT_OF_PLAY.has(r.status));
    const out = rows.filter(r => OUT_OF_PLAY.has(r.status));
    const start = Math.max(live.length, MAX_RANK);
    return [...live.map((r, i): [R, number] => [r, i + 1]), ...out.map((r, i): [R, number] => [r, start + i + 1])];
}

/** The channels with a recording to come or under way, as commit() names them. */
function bookedChannels(): Set<string> {
    try {
        return new Set(getDb().prepare<[], { source_id: number; k: string }>(`SELECT DISTINCT source_id, channel_stable_id AS k FROM scheduled_recordings
            WHERE channel_stable_id IS NOT NULL AND status IN ('scheduled', 'waiting', 'recording')`).all().map(r => `${r.source_id}\u0000${r.k}`));
    } catch { return new Set(); } // no recordings table yet
}

/** #567: a backup's stream by its name and guide id: a provider can give a stream number to another channel. */
const identityOf = (r: { name: string; tvg_id: string | null }): string => `${r.name}\n${r.tvg_id ?? ''}`;

/** A name to compare: its plain name without the spaces ("FoxSports 505"), but for those between two figures ("Event 1 12" is not "Event 11 2"). */
const spelling = (name: string): string => plainName(name).replace(/(?<!\p{N}) | (?!\p{N})/gu, '');

/**
 * #581: is a stream still the channel it was noted as? The same name and guide id; or the same guide id, and a name that differs
 * only in its region prefix, quality tags, spaces or punctuation ("AU: Fox Sports 505 HD", "Fox Sports 505 FHD"). #631: or the name
 * a playlist's was read as before, only what follows its last comma ("Weather & Sport" for "News, Weather & Sport").
 */
function sameStream(noted: string, now: string): boolean {
    if (noted === now) return true;
    const read = (text: string): { name: string; tvgId: string } => { const cut = text.lastIndexOf('\n'); return { name: text.slice(0, cut), tvgId: text.slice(cut + 1) }; };
    const was = read(noted), is = read(now), name = spelling(was.name);
    if (was.tvgId === is.tvgId && !!was.name && is.name.includes(',') && was.name === is.name.slice(is.name.lastIndexOf(',') + 1).trim()) return true;
    return !!name && !!was.tvgId && was.tvgId === is.tvgId && name === spelling(is.name) && regionOf(was) === regionOf(is);
}

/** The same in SQL, for a link a person has just approved or made: the stream they chose is what it is now. */
const CHOSEN_SQL = `backup_identity = (SELECT b.name || char(10) || COALESCE(b.tvg_id, '') FROM backup_channels b
    WHERE b.source_id = channel_links.backup_source_id AND b.stream_id = channel_links.backup_stream_id)`;

/** #567: the usable links of a channel its own provider doesn't list now: only to a stream that is still what it was when the channel was (sameStream). */
export function linksWhileMissing(primarySourceId: number | string, primaryKey: string): ReturnType<typeof usableLinks> {
    const now = getDb().prepare<[number, string, number, string], { backup_identity: string | null; name: string; tvg_id: string | null }>(`
        SELECT l.backup_identity, b.name, b.tvg_id FROM channel_links l JOIN backup_channels b ON b.source_id = l.backup_source_id AND b.stream_id = l.backup_stream_id
        WHERE l.primary_source_id = ? AND l.primary_key = ? AND l.backup_source_id = ? AND l.backup_stream_id = ?`);
    return usableLinks(primarySourceId, primaryKey).filter(l => {
        const row = now.get(Number(primarySourceId), String(primaryKey), l.backupSourceId, l.streamId);
        return !!row && !!row.backup_identity && sameStream(row.backup_identity, identityOf(row));
    });
}

/**
 * The links whose stream has another name or guide id than when it was matched to the channel or chosen (not sameStream): a recording
 * doesn't use one while the channel is missing (linksWhileMissing), until a person approves it again. By link id, with what it was then.
 */
function changedLinks(): Map<number, { backupSourceId: number; pending: boolean; was: { name: string; tvgId: string | null } }> {
    const rows = getDb().prepare<[], { id: number; backup_source_id: number; status: LinkStatus; backup_identity: string; name: string; tvg_id: string | null }>(`
        SELECT l.id, l.backup_source_id, l.status, l.backup_identity, b.name, b.tvg_id FROM channel_links l
        JOIN backup_channels b ON b.source_id = l.backup_source_id AND b.stream_id = l.backup_stream_id
        WHERE l.rank = 1 AND l.status IN ('auto', 'approved', 'manual', 'pending') AND l.backup_identity != b.name || char(10) || COALESCE(b.tvg_id, '')`).all();
    return new Map(rows.filter(r => !sameStream(r.backup_identity, identityOf(r))).map(r => {
        const cut = r.backup_identity.lastIndexOf('\n');
        return [r.id, { backupSourceId: r.backup_source_id, pending: r.status === 'pending', was: { name: r.backup_identity.slice(0, cut), tvgId: r.backup_identity.slice(cut + 1) || null } }];
    }));
}

/**
 * Does a match rest on the channel's full name, not on its guide id alone? The matching itself leaves words out of the names it compares
 * ("Nine Sydney", "Nine Melbourne"), which is enough for a link but not to say that its stream is still the same channel.
 */
const namesAgree = (p: PrimaryChannel, c: Candidate | SiblingCandidate): boolean => c.method === 'raw-name'
    || (!!plainName(p.name) && spelling(p.name) === spelling(c.row.f.name) && (!p.region || !c.row.f.region || p.region === c.row.f.region));

const noCounts = (): StatusCounts => ({ auto: 0, pending: 0, approved: 0, manual: 0, rejected: 0, broken: 0 });

/** Plan and write the links of one provider. `candidates(p)` gives a channel's fresh candidates. */
async function commit({ where, params, backupSourceId, channels, candidates, exists, identity = () => null, now, pace }: {
    where: string; params: number[]; backupSourceId: number; channels: PrimaryChannel[]; now: number; pace: Pace;
    candidates: (p: PrimaryChannel) => (Candidate | SiblingCandidate)[]; exists: (streamId: string) => boolean;
    identity?: (streamId: string) => string | null;
}): Promise<StatusCounts> {
    // #610: the matching, which takes long, in slices. The stored links are read only after it, and planned and written without
    // a pause: what a person approves, rejects or links meanwhile is read, not overwritten.
    const found: { p: PrimaryChannel; fresh: (Candidate | SiblingCandidate)[]; matched: Set<string> }[] = [];
    for (const p of channels) {
        await pace();
        const fresh = candidates(p);
        found.push({ p, fresh, matched: new Set(fresh.filter(c => c.status === 'auto' && namesAgree(p, c)).map(c => c.streamId)) });
    }
    await tick(); // what follows is one piece: it starts a slice of its own
    // a provider deleted, or given the other role, during a pause: nothing is written for it
    const stands = providers();
    const primaries = new Set(stands.primaries.map(s => s.id));
    if (params.length === 1 && !stands.backups.some(s => s.id === backupSourceId)) return noCounts();
    if (!primaries.size) return noCounts();
    const db: Db = getDb();
    const existing = db.prepare<number[], LinkRow>(`SELECT * FROM channel_links WHERE ${where}`).all(...params);
    const byChannel = new Map<string, LinkRow[]>();
    for (const r of existing) {
        const k = `${r.primary_source_id}\u0000${r.primary_key}`;
        if (!byChannel.has(k)) byChannel.set(k, []);
        byChannel.get(k)!.push(r);
    }
    const out: NewLink[] = [];
    const counts = noCounts();
    const emit = (primarySourceId: number, primaryKey: string, planned: PlannedLink[], said: (r: PlannedLink) => string | null): void => rankedOrder(planned).forEach(([r, rank]) => {
        counts[r.status] = (counts[r.status] || 0) + 1;
        out.push({
            id: r.id ?? null, primary_source_id: primarySourceId, primary_key: primaryKey, backup_source_id: backupSourceId,
            backup_stream_id: r.backup_stream_id, method: r.method, status: r.status, rank,
            score: r.score ?? null, updated_at: r.updated_at ?? now, backup_identity: said(r)
        });
    });
    for (const { p, fresh, matched } of found) {
        if (!primaries.has(p.sourceId)) continue;
        const k = `${p.sourceId}\u0000${p.key}`;
        const rows = byChannel.get(k) || [];
        // What a stream was when it was linked stays noted, whatever it is now, unless it matches by its name too: a person's link
        // outlives the change, and (#581) a provider can give the number to another channel and leave the old guide id on it.
        emit(p.sourceId, p.key, planLinks(rows, fresh, exists, now), r =>
            (!matched.has(r.backup_stream_id) && rows.find(o => o.backup_stream_id === r.backup_stream_id)?.backup_identity) || identity(r.backup_stream_id));
        byChannel.delete(k);
    }
    // Channels not visible now keep their decisions (a hidden category may come back). #567: one with a recording to come
    // keeps its automatic links to other providers too, each while its stream is still the same channel: that is where it
    // records while its own doesn't list it.
    const booked = byChannel.size ? bookedChannels() : new Set<string>();
    for (const [k, rows] of byChannel) {
        const still = booked.has(k) ? rows.filter(r => r.status === 'auto' && r.primary_source_id !== r.backup_source_id && r.backup_identity && sameStream(r.backup_identity, identity(r.backup_stream_id) ?? '')) : [];
        const links = still.sort((a, b) => a.rank - b.rank).map(r => ({ streamId: r.backup_stream_id, method: r.method, status: r.status, score: r.score ?? 0 }));
        emit(rows[0]!.primary_source_id, rows[0]!.primary_key, planLinks(rows, links as Candidate[], exists, now),
            p => rows.find(r => r.backup_stream_id === p.backup_stream_id)?.backup_identity ?? null);
    }
    writeRows(existing, out);
    return counts;
}

const CHUNK = 2000;

interface StoredBackup {
    stream_id: string; name: string; category_name: string | null; tvg_id: string | null; overlay_tvg_id: string | null;
    region: string | null; quality: string | null; is_event: Flag; streamId: string; f: Features;
}

/** A backup's channels, describe()'d, with region/quality/is_event written back where they changed. Read and described in slices. */
async function loadBackup(sourceId: number, pace: Pace): Promise<StoredBackup[]> {
    const db: Db = getDb();
    const page = db.prepare<[number, string, number], StoredBackup>(`
        SELECT stream_id, name, category_name, tvg_id, overlay_tvg_id, region, quality, is_event
        FROM backup_channels WHERE source_id = ? AND stream_id > ? ORDER BY stream_id LIMIT ?
    `);
    const rawMap: Map<string | null, RawRow> = await rawChannels.loadMapInSlices(sourceId, pace);
    const update = db.prepare('UPDATE backup_channels SET region = ?, quality = ?, is_event = ? WHERE source_id = ? AND stream_id = ?');
    const rows: StoredBackup[] = [];
    for (let after = ''; ;) {
        await pace();
        const some = page.all(sourceId, after, CHUNK), changed: StoredBackup[] = [];
        for (const r of some) {
            await pace();
            r.streamId = r.stream_id;
            r.f = describe({ name: r.name, group: r.category_name, tvgId: r.tvg_id, overlayTvgId: r.overlay_tvg_id, raw: rawMap.get(String(r.stream_id)) });
            if (r.region !== r.f.region || r.quality !== r.f.quality || r.is_event !== (r.f.event ? 1 : 0)) changed.push(r);
            rows.push(r);
        }
        if (changed.length) {
            db.transaction(() => { for (const r of changed) update.run(r.f.region, r.f.quality, r.f.event ? 1 : 0, sourceId, r.stream_id); })();
        }
        if (some.length < CHUNK) return rows;
        after = some.at(-1)!.stream_id;
    }
}

function allVisible(primaries: Provider[]): PrimaryChannel[] {
    return primaries.flatMap(s => visibleChannels(s.id));
}

/** allVisible for a relink, in slices. */
async function allVisibleInSlices(primaries: Provider[], pace: Pace): Promise<PrimaryChannel[]> {
    const all: PrimaryChannel[] = [];
    for (const s of primaries) {
        await pace();
        const rows = visibleRows(s.id), rawMap: Map<string | null, RawRow> = await rawChannels.loadMapInSlices(s.id, pace);
        const byKey = new Map<string, PrimaryChannel>();
        for (const r of rows) {
            await pace();
            addVisible(byKey, r, rawMap);
        }
        for (const c of byKey.values()) all.push(c);
    }
    return all;
}

async function linkBackup(backup: Provider, channels: PrimaryChannel[], now: number, pace: Pace): Promise<StatusCounts> {
    const rows = await loadBackup(backup.id, pace);
    const idx = indexBackup([]);
    const listed = new Map<string, string>();
    for (let i = 0; i < rows.length; i += 500) {
        await pace();
        const some = rows.slice(i, i + 500);
        indexBackup(some, idx);
        for (const r of some) listed.set(String(r.stream_id), identityOf(r));
    }
    return commit({
        where: 'backup_source_id = ?', params: [backup.id], backupSourceId: backup.id, channels, now, pace,
        candidates: p => candidatesFor(p, idx), exists: id => listed.has(String(id)), identity: id => listed.get(String(id)) ?? null
    });
}

async function linkSiblings(primary: Provider, channels: PrimaryChannel[], now: number, pace: Pace): Promise<StatusCounts> {
    const db: Db = getDb();
    const rows = db.prepare<[number], { channel_key: string; name: string; tvg_id: string | null; category_id: string | null }>(`SELECT COALESCE(stable_id, item_id) AS channel_key, name, tvg_id, category_id FROM playlist_items WHERE source_id = ? AND type = 'live'`).all(primary.id);
    const keys = new Set(rows.map(r => r.channel_key));
    const groups = new Map(db.prepare<[number], { category_id: string | null; name: string }>(`SELECT category_id, name FROM categories WHERE source_id = ? AND type = 'live'`).all(primary.id)
        .map((c): [string | null, string] => [c.category_id, c.name]));
    const seen = new Set<string>();
    const rawMap: Map<string | null, RawRow> = await rawChannels.loadMapInSlices(primary.id, pace);
    const pool: SiblingFeed[] = [];
    for (const r of rows) {
        await pace();
        if (!/backup|bk|ᴮᴷ/i.test(r.name || '') || seen.has(r.channel_key)) continue;
        const f = describe({ name: r.name, group: groups.get(r.category_id), tvgId: r.tvg_id, raw: rawMap.get(streamIdOf(r.channel_key)) });
        if (!f.sibling || f.event) continue;
        seen.add(r.channel_key);
        pool.push({ key: r.channel_key, f });
    }
    const mine = channels.filter(c => c.sourceId === primary.id);
    return commit({
        where: 'backup_source_id = ? AND primary_source_id = ?', params: [primary.id, primary.id],
        backupSourceId: primary.id, channels: mine, now, pace,
        candidates: p => siblingCandidatesFor(p, pool), exists: id => keys.has(id)
    });
}

/** Rows of providers that no longer exist, or are no longer what the row says they are. */
function dropStale(all: Provider[]): number {
    const db: Db = getDb();
    const primaryIds = new Set(all.filter(s => s.role !== 'backup').map(s => s.id));
    const backupIds = new Set(all.filter(s => s.role === 'backup').map(s => s.id));
    let n = 0;
    for (const r of db.prepare<[], Pick<LinkRow, 'primary_source_id' | 'backup_source_id'>>('SELECT DISTINCT primary_source_id, backup_source_id FROM channel_links').all()) {
        const sibling = r.primary_source_id === r.backup_source_id;
        const ok = primaryIds.has(r.primary_source_id) && (sibling || backupIds.has(r.backup_source_id));
        if (!ok) n += db.prepare('DELETE FROM channel_links WHERE primary_source_id = ? AND backup_source_id = ?').run(r.primary_source_id, r.backup_source_id).changes;
    }
    if (n) libraryRev.bumpLineupRev(); // 0894
    return n;
}

let chain: Promise<unknown> = Promise.resolve();
/** Relinks run one at a time: two syncs finishing together must not interleave their writes. */
function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
}

/** The siblings that are hidden from the guide right now (channelNumbers.LINKED_SIBLING_SQL), as one string. */
function linkedSiblingsKey(): string {
    const db: Db = getDb();
    return db.prepare<[], { k: string }>(`SELECT backup_source_id || ':' || backup_stream_id AS k FROM channel_links
        WHERE method = 'sibling' AND status IN ('auto', 'approved', 'manual') ORDER BY k`).all().map(r => r.k).join(',');
}

/**
 * S7 (0250): run a link mutation and, when it changed which siblings are linked (and so which
 * channels the guide lists, VISIBLE_SQL), bump the library revision - the guide version clients
 * poll - and give a channel that became visible its number. Relinks did this since cb8e339; an
 * admin's approve/reject/undo, a manual link and a bulk approval did not.
 */
function guardMembership<T>(fn: () => T): T {
    const before = linkedSiblingsKey();
    const result = fn();
    membershipChanged(before);
    return result;
}

/** After a write to the links: when it changed what is listed, a new revision, and a number for what became visible. */
function membershipChanged(before: string): void {
    if (linkedSiblingsKey() === before) return;
    libraryRev.bumpLibraryRev();
    try { assignChannelNumbers(); } catch (e) { /* numbers catch up at the next sync */ }
}

async function relink(onlyBackupId: number | string | null): Promise<RelinkResult> {
    const started = Date.now();
    const siblingsBefore = linkedSiblingsKey();
    const { all, primaries, backups } = providers();
    dropStale(all);
    // With no backup provider nothing is linked: everything behaves as before (brief rule 4).
    const targets = backups.filter(b => b.enabled && (onlyBackupId == null || b.id === Number(onlyBackupId)));
    if (!backups.some(b => b.enabled) || (onlyBackupId != null && !targets.length)) return { skipped: true };
    const now = Date.now();
    // A disabled primary's channels too: they are only out of the lists, and what is booked on them still needs its backups.
    const pace = pacer();
    const channels = await allVisibleInSlices(primaries, pace);
    const result: Exclude<RelinkResult, { skipped: true }> = { channels: channels.length, siblings: {}, backups: {} };
    for (const p of primaries) result.siblings[p.id] = await linkSiblings(p, channels, now, pace);
    for (const b of targets) {
        await pace();
        result.backups[b.id] = await linkBackup(b, channels, now, pace);
    }
    result.ms = Date.now() - started;
    const summary = Object.entries(result.backups).map(([id, c]) => `${id}: ${c.auto} auto, ${c.pending} pending`).join('; ');
    console.log(`[Links] Relinked ${channels.length} channels (${summary || 'siblings only'}) in ${result.ms} ms`);
    // A sibling linked or unlinked shows or hides a channel in the guide (channelNumbers'
    // VISIBLE_SQL): only then a new revision, so the clients and the sport build look again.
    membershipChanged(siblingsBefore);
    return result;
}

/** Relink one backup provider (after its sync), and the primaries' siblings. */
export function relinkSource(backupSourceId: number | string): Promise<RelinkResult> {
    return serial(() => relink(backupSourceId));
}

/** Relink every enabled backup provider and the siblings (after a primary sync). */
export function relinkAll(): Promise<RelinkResult> {
    return serial(() => relink(null));
}

/** Every row of a deleted source, on either side. */
export function removeFor(sourceId: number): number {
    const db: Db = getDb();
    const n = db.prepare('DELETE FROM channel_links WHERE primary_source_id = ? OR backup_source_id = ?').run(sourceId, sourceId).changes;
    libraryRev.bumpLineupRev(); // 0894
    return n;
}

/**
 * The links P6's failover may use for a primary channel: rank 1 of each provider with status
 * auto/approved/manual, siblings first, then enabled backups by `priority` (then id).
 * [{ backupSourceId, streamId, method }]; streamId is the sibling's identity for a sibling.
 * #401: an auto link the providers' own names now put on another feed is left out until the next relink settles it; the
 * admin's own (approved, manual) are kept.
 */
export function usableLinks(primarySourceId: number | string, primaryKey: string): { backupSourceId: number; streamId: string; method: string }[] {
    const db: Db = getDb();
    const rows = db.prepare<[number, string], Pick<LinkRow, 'backup_source_id' | 'backup_stream_id' | 'method' | 'status'>>(`
        SELECT backup_source_id, backup_stream_id, method, status FROM channel_links
        WHERE primary_source_id = ? AND primary_key = ? AND rank = 1
    `).all(Number(primarySourceId), String(primaryKey)).filter(r => USABLE.has(r.status));
    if (!rows.length) return [];
    const feed = storedFeed(primarySourceId, streamIdOf(primaryKey));
    const { backups } = providers();
    const order = new Map(backups.filter(b => b.enabled)
        .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999) || a.id - b.id)
        .map((b, i): [number, number] => [b.id, i]));
    const sibling = (r: { backup_source_id: number }): boolean => r.backup_source_id === Number(primarySourceId);
    const streamOf = (r: { backup_source_id: number; backup_stream_id: string }): string | null => (sibling(r) ? streamIdOf(r.backup_stream_id) : r.backup_stream_id);
    return rows.filter(r => sibling(r) || order.has(r.backup_source_id))
        .filter(r => r.status !== 'auto' || !feedsDiffer(feed, storedFeed(r.backup_source_id, streamOf(r))))
        .sort((a, b) => (sibling(b) ? 1 : 0) - (sibling(a) ? 1 : 0) || (order.get(a.backup_source_id) ?? -1) - (order.get(b.backup_source_id) ?? -1))
        .map(r => ({ backupSourceId: r.backup_source_id, streamId: r.backup_stream_id, method: r.method }));
}

// ---- the admin API's side (routes/links.mts) ----------------------------------

/** Re-rank one (channel, provider) after a decision: kept decisions first, as a relink would. */
export function rerank(primarySourceId: number, primaryKey: string, backupSourceId: number, now = Date.now()): number {
    const db: Db = getDb();
    const rows = db.prepare<[number, string, number], LinkRow>('SELECT * FROM channel_links WHERE primary_source_id = ? AND primary_key = ? AND backup_source_id = ?')
        .all(primarySourceId, primaryKey, backupSourceId);
    const group = (s: LinkStatus): number => (s === 'approved' || s === 'manual') ? 0 : s === 'auto' ? 1 : s === 'pending' ? 2 : 3;
    rows.sort((a, b) => group(a.status) - group(b.status)
        || (group(a.status) === 0 ? (b.updated_at || 0) - (a.updated_at || 0) : 0) || a.rank - b.rank);
    const set = db.prepare('UPDATE channel_links SET rank = ? WHERE id = ?');
    db.transaction(() => {
        rows.forEach((r, i) => set.run(-(i + 1), r.id));
        for (const [r, rank] of rankedOrder(rows)) set.run(rank, r.id);
    })();
    return rows.length;
}

export function linkById(id: number | string | bigint): LinkRow | null {
    const db: Db = getDb();
    return db.prepare<[number], LinkRow>('SELECT * FROM channel_links WHERE id = ?').get(Number(id)) || null;
}

/**
 * The admin's decision on one link: 'approved', 'rejected', or 'pending' (undo: a manual link is
 * removed, anything else waits for the next relink to be recomputed). Returns the row or null.
 */
export function setStatus(...args: Parameters<typeof setStatusUnguarded>): ReturnType<typeof setStatusUnguarded> {
    return guardMembership(() => setStatusUnguarded(...args));
}

function setStatusUnguarded(id: number | string, status: LinkStatus, now = Date.now()): LinkRow | (Omit<LinkRow, 'status'> & { status: 'removed' }) | null {
    const row = linkById(id);
    if (!row) return null;
    const db: Db = getDb();
    if (status === 'pending' && row.method === 'manual') {
        db.prepare('DELETE FROM channel_links WHERE id = ?').run(row.id);
    } else {
        db.prepare(`UPDATE channel_links SET status = ?, updated_at = ?${status === 'approved' ? `, ${CHOSEN_SQL}` : ''} WHERE id = ?`).run(status, now, row.id);
    }
    rerank(row.primary_source_id, row.primary_key, row.backup_source_id, now);
    return linkById(row.id) || { ...row, status: 'removed' };
}

/** The primary channel of this identity (any row, hidden or not), or null. */
function primaryChannel(primarySourceId: number, primaryKey: string): { source_id: number; item_id: string; name: string } | null {
    const db: Db = getDb();
    return db.prepare<[number, string], { source_id: number; item_id: string; name: string }>(`SELECT source_id, item_id, name FROM playlist_items
        WHERE source_id = ? AND type = 'live' AND COALESCE(stable_id, item_id) = ? LIMIT 1`).get(Number(primarySourceId), String(primaryKey)) || null;
}

type ManualLink = { row: LinkRow | null } | { status: number; error: string };

/**
 * The admin's own pick: this backup stream for this primary channel, ranked first. Returns
 * { row } or { error, status } (404 for a channel or stream that does not exist).
 */
export function addManual(...args: Parameters<typeof addManualUnguarded>): ReturnType<typeof addManualUnguarded> {
    return guardMembership(() => addManualUnguarded(...args));
}

function addManualUnguarded({ primarySourceId, primaryKey, backupSourceId, streamId }: { primarySourceId: number; primaryKey: string; backupSourceId: number; streamId: string }, now = Date.now()): ManualLink {
    const { primaries, backups } = providers();
    const pid = Number(primarySourceId), bid = Number(backupSourceId);
    if (!primaries.some(s => s.id === pid)) return { status: 400, error: 'primarySourceId is not a primary provider' };
    if (!backups.some(s => s.id === bid)) return { status: 400, error: 'backupSourceId is not a backup provider' };
    if (!primaryKey || !primaryChannel(pid, primaryKey)) return { status: 404, error: 'No such primary channel' };
    const sid = String(streamId ?? '');
    const db: Db = getDb();
    if (!sid || !db.prepare('SELECT 1 FROM backup_channels WHERE source_id = ? AND stream_id = ?').get(bid, sid)) {
        return { status: 404, error: 'That backup provider has no such stream' };
    }
    const existing = db.prepare<[number, string, number, string], { id: number }>('SELECT id FROM channel_links WHERE primary_source_id = ? AND primary_key = ? AND backup_source_id = ? AND backup_stream_id = ?')
        .get(pid, String(primaryKey), bid, sid);
    let id: number | bigint;
    if (existing) {
        db.prepare("UPDATE channel_links SET method = 'manual', status = 'manual', score = NULL, updated_at = ? WHERE id = ?").run(now, existing.id);
        id = existing.id;
    } else {
        const max = db.prepare<[number, string, number], { m: number | null }>('SELECT MAX(rank) AS m FROM channel_links WHERE primary_source_id = ? AND primary_key = ? AND backup_source_id = ?')
            .get(pid, String(primaryKey), bid)!.m || 0;
        id = db.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
            VALUES (?, ?, ?, ?, 'manual', 'manual', ?, NULL, ?)`).run(pid, String(primaryKey), bid, sid, max + 1, now).lastInsertRowid;
    }
    db.prepare(`UPDATE channel_links SET ${CHOSEN_SQL} WHERE id = ?`).run(id);
    rerank(pid, String(primaryKey), bid, now);
    return { row: linkById(id) };
}

/** Approve every rank-1 pending link of the visible channels in a category (optionally one backup). */
export function approvePending(...args: Parameters<typeof approvePendingUnguarded>): ReturnType<typeof approvePendingUnguarded> {
    return guardMembership(() => approvePendingUnguarded(...args));
}

function approvePendingUnguarded({ categoryId, backupSourceId = null }: { categoryId: string; backupSourceId?: number | null }, now = Date.now()): { approved: number } {
    const { primaries } = providers();
    const channels = allVisible(primaries).filter(c => c.categoryIds.has(String(categoryId)) || c.categoryIds.has(categoryId));
    const db: Db = getDb();
    const pick = db.prepare<(string | number)[], { id: number }>(`SELECT id FROM channel_links WHERE primary_source_id = ? AND primary_key = ? AND rank = 1
        AND status = 'pending' AND backup_source_id != primary_source_id ${backupSourceId == null ? '' : 'AND backup_source_id = ?'}`);
    const set = db.prepare(`UPDATE channel_links SET status = 'approved', updated_at = ?, ${CHOSEN_SQL} WHERE id = ?`);
    let approved = 0;
    db.transaction(() => {
        for (const c of channels) {
            const args = backupSourceId == null ? [c.sourceId, c.key] : [c.sourceId, c.key, Number(backupSourceId)];
            for (const r of pick.all(...args)) approved += set.run(now, r.id).changes;
        }
    })();
    return { approved };
}

export interface LinkFilter { status?: LinkStatus | null; backupSourceId?: number | string | null; categoryId?: string | null; search?: string; unlinked?: boolean; offset?: number; limit?: number }

/**
 * One row per visible primary channel with its links (never a URL). Filters: status (the channel
 * has a link with it; 'pending' also finds a link whose stream has changed, see changedLinks), backupSourceId (only that provider's links), categoryId, search (name),
 * unlinked (no usable or pending rank-1 link at that backup, or at any backup). Paged.
 */
export function list({ status = null, backupSourceId = null, categoryId = null, search = '', unlinked = false, offset = 0, limit = 100 }: LinkFilter = {}) {
    const db: Db = getDb();
    const { primaries, backups } = providers();
    let channels = allVisible(primaries);
    if (categoryId != null && categoryId !== '') channels = channels.filter(c => c.categoryIds.has(String(categoryId)));
    const q = fold(search).trim();
    if (q) channels = channels.filter(c => fold(c.name).includes(q));

    const bid = backupSourceId == null || backupSourceId === '' ? null : Number(backupSourceId);
    const rows = db.prepare<number[], LinkRow>(`SELECT id, primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at
        FROM channel_links ${bid == null ? '' : 'WHERE backup_source_id = ?'} ORDER BY rank`).all(...(bid == null ? [] : [bid]));
    const byChannel = new Map<string, LinkRow[]>();
    for (const r of rows) {
        const k = `${r.primary_source_id}\u0000${r.primary_key}`;
        if (!byChannel.has(k)) byChannel.set(k, []);
        byChannel.get(k)!.push(r);
    }
    const linksOf = (c: PrimaryChannel): LinkRow[] => byChannel.get(`${c.sourceId}\u0000${c.key}`) || [];
    const changed = changedLinks();
    if (status) channels = channels.filter(c => linksOf(c).some(l => l.status === status || (status === 'pending' && changed.has(l.id))));
    if (unlinked) {
        channels = channels.filter(c => !c.event && !linksOf(c).some(l =>
            l.rank === 1 && l.backup_source_id !== l.primary_source_id && (USABLE.has(l.status) || l.status === 'pending')));
    }

    const total = channels.length;
    const page = channels.slice(offset, offset + limit);
    const names = new Map(backups.map((b): [number, string] => [b.id, b.name]));
    const streamInfo = db.prepare<[number, string], { name: string; category_name?: string | null; tvg_id?: string | null }>('SELECT name, category_name, tvg_id FROM backup_channels WHERE source_id = ? AND stream_id = ?');
    const siblingInfo = db.prepare<[number, string], { name: string; category_name?: string | null; tvg_id?: string | null }>(`SELECT name FROM playlist_items WHERE source_id = ? AND type = 'live' AND COALESCE(stable_id, item_id) = ? LIMIT 1`);
    return {
        total, offset, limit,
        channels: page.map(c => ({
            sourceId: c.sourceId, key: c.key, id: c.itemId, name: c.name, number: c.number,
            categoryId: c.categoryId, categoryName: c.categoryName, tvgId: c.tvgId, region: c.region,
            quality: c.quality, event: c.event,
            links: linksOf(c).map(l => {
                const sibling = l.backup_source_id === l.primary_source_id;
                const info = sibling ? siblingInfo.get(l.backup_source_id, l.backup_stream_id) : streamInfo.get(l.backup_source_id, l.backup_stream_id);
                return {
                    id: l.id, backupSourceId: l.backup_source_id, provider: sibling ? 'sibling' : (names.get(l.backup_source_id) || null),
                    streamId: l.backup_stream_id, name: info ? info.name : null, category: info ? (info.category_name ?? null) : null,
                    method: l.method, status: l.status, rank: l.rank, score: l.score, updatedAt: l.updated_at,
                    changedFrom: changed.get(l.id)?.was ?? null, ...(changed.has(l.id) ? { tvgId: info?.tvg_id ?? null } : {})
                };
            })
        }))
    };
}

interface ProviderSummary { backupSourceId: number; name: string; role: string; enabled: boolean; counts: Record<string, number>; linked: number; unlinked: number; changed: number; priority?: number | null }

/** Per provider (siblings included): rows per status, how many that are not pending need approving again (changedLinks), and how many visible channels have a usable rank-1 link. */
export function summary(): { channels: number; linkable: number; providers: ProviderSummary[] } {
    const db: Db = getDb();
    const { primaries, backups } = providers();
    const channels = allVisible(primaries);
    const visible = new Set(channels.map(c => `${c.sourceId}\u0000${c.key}`));
    const linkable = channels.filter(c => !c.event).length;
    const out: ProviderSummary[] = [];
    const changed = [...changedLinks().values()].filter(c => !c.pending);
    const one = (id: number, name: string, role: string, where: string, params: number[]): void => {
        const counts: Record<string, number> = Object.fromEntries(STATUSES.map(s => [s, 0]));
        for (const r of db.prepare<number[], { status: LinkStatus; n: number }>(`SELECT status, COUNT(*) AS n FROM channel_links WHERE ${where} GROUP BY status`).all(...params)) counts[r.status] = r.n;
        const linked = new Set(db.prepare<number[], Pick<LinkRow, 'primary_source_id' | 'primary_key' | 'status'>>(`SELECT primary_source_id, primary_key, status FROM channel_links WHERE ${where} AND rank = 1`).all(...params)
            .filter(r => USABLE.has(r.status)).map(r => `${r.primary_source_id}\u0000${r.primary_key}`).filter(k => visible.has(k)));
        out.push({ backupSourceId: id, name, role, enabled: true, counts, linked: linked.size, unlinked: Math.max(0, linkable - linked.size),
            changed: role === 'backup' ? changed.filter(c => c.backupSourceId === id).length : 0 });
    };
    for (const b of backups) {
        one(b.id, b.name, 'backup', 'backup_source_id = ? AND backup_source_id != primary_source_id', [b.id]);
        out[out.length - 1]!.enabled = Boolean(b.enabled);
        out[out.length - 1]!.priority = b.priority ?? null;
    }
    for (const p of primaries) one(p.id, p.name, 'sibling', 'backup_source_id = ? AND primary_source_id = ?', [p.id, p.id]);
    return { channels: channels.length, linkable, providers: out };
}
