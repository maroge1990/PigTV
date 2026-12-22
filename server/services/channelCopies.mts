/** Same-provider copies of a channel (#332): another listing of it that a play may try when this one fails. */
import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import { SMALL_CAPS, SMALL_CAPS_RE, feedsDiffer } from './channelMatch.mts';
import { storedFeed, streamIdOf } from './rawChannels.mts';

const { getDb } = sqlite;

/*
 * A provider often lists one channel more than once with no "(Backup)" marker ("Sky Sports Main Event",
 * "Sky Sports Main Event FHD", "ꜱᴋʏ ꜱᴘᴏʀᴛꜱ ᴍᴀɪɴ ᴇᴠᴇɴᴛ ᴴᴰ"): when one sends the provider's placeholder another often plays.
 * A *copy* of a channel is another live item of the same source with a different identity (stable_id, else item_id) and
 * the same normalised name (copyName). When both have a guide id (the admin's mapping in epg_own, keyed by source +
 * identity, else the row's own tvg_id) and they differ, it is not a copy (a regional variant); a shared guide id alone
 * never makes one ("Sky Sports 1" and "SKY SPORTS +" sit under one id). #401: nor is a channel the provider itself names
 * another feed (rawVariant): a playlist can give an overflow feed the main channel's name and guide id. Hidden items count. In playlist order.
 */

/**
 * A channel name reduced to what makes it that channel: superscript and small-capital letters folded to plain, lower
 * case, "(backup)" and quality words (1080p, 720p50, uhd, 4k, fhd, hd, sd, hdr) removed, punctuation gone, spaces
 * collapsed. "" when nothing is left (never a match).
 * Where it differs from #331's audit (scripts/channel-audit.js normaliseName): the audit deletes superscript and
 * small-capital characters, here they are folded to plain letters first (so "ᴴᴰ" is then removed as "hd" and
 * "ꜱᴋʏ ꜱᴘᴏʀᴛꜱ" reads "sky sports"); and "hdr" is a quality word here, not there.
 */
export function copyName(name: unknown): string {
    return String(name || '')
        .replace(SMALL_CAPS_RE, c => SMALL_CAPS[c]!)
        .normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/\(?\s*backup\s*\)?/g, ' ')
        .replace(/\b\d{3,4}\s*[pi]\s*\d{0,3}\b/g, ' ')
        .replace(/\b(?:uhd|4k|fhd|hd|sd|hdr)\b/g, ' ')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Per source: the index, rebuilt when the library changes (a sync, a hide or show, a mapping: libraryRev) or the
// source's live list does (its row count), so a play costs two small reads.
interface CopyRow { identity: string; itemId: string; name: string; tvg: string | null; nameKey: string; order: number }
interface CopyIndex { stamp: string; byIdentity: Map<string, CopyRow>; byName: Map<string, CopyRow[]> }
const copyIndexes = new Map<number, CopyIndex>(); // sourceId -> { stamp, byIdentity, byName }

function copyIndex(sourceId: number): CopyIndex {
    const dbh: Db = getDb();
    const rev = (() => { try { return dbh.prepare<[], { value: string }>(`SELECT value FROM meta WHERE key = 'library_rev'`).get()?.value || '0'; } catch { return '0'; } })();
    const count = dbh.prepare<[number], { n: number }>(`SELECT COUNT(*) AS n FROM playlist_items WHERE source_id = ? AND type = 'live'`).get(sourceId)!.n;
    const stamp = `${rev}|${count}`;
    const had = copyIndexes.get(sourceId);
    if (had && had.stamp === stamp) return had;
    let mapped = false;
    try { mapped = !!dbh.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'view' AND name = 'epg_own'`).get(); } catch { mapped = false; }
    const rows = dbh.prepare<[number], { item_id: string; stable_id: string | null; identity: string; name: string; tvg: string | null }>(`
        SELECT p.item_id, p.stable_id, COALESCE(p.stable_id, p.item_id) AS identity, p.name,
               ${mapped ? `COALESCE(NULLIF(m.tvg_id, ''), NULLIF(p.tvg_id, ''), i.tvg_id)` : `NULLIF(p.tvg_id, '')`} AS tvg
        FROM playlist_items p
        ${mapped ? 'LEFT JOIN epg_own m ON m.source_id = p.source_id AND m.channel_key = COALESCE(p.stable_id, p.item_id) LEFT JOIN epg_inherited i ON i.source_id = p.source_id AND i.channel_key = COALESCE(p.stable_id, p.item_id) AND i.place = 0' : ''}
        WHERE p.source_id = ? AND p.type = 'live'
        ORDER BY CASE WHEN p.sort_order IS NULL THEN 1 ELSE 0 END, p.sort_order, p.item_id
    `).all(sourceId);
    const byIdentity = new Map<string, CopyRow>();
    const byName = new Map<string, CopyRow[]>();
    const add = (map: Map<string, CopyRow[]>, key: string, row: CopyRow): void => { if (!key) return; if (!map.has(key)) map.set(key, []); map.get(key)!.push(row); };
    for (const r of rows) {
        if (byIdentity.has(r.identity)) continue; // one per identity: its first listing
        const row = { identity: String(r.identity), itemId: String(r.item_id), name: r.name, tvg: r.tvg ? String(r.tvg) : null, nameKey: copyName(r.name), order: byIdentity.size };
        byIdentity.set(row.identity, row);
        add(byName, row.nameKey, row);
    }
    const index = { stamp, byIdentity, byName };
    copyIndexes.set(sourceId, index);
    return index;
}

/**
 * The copies of channel `identity` (COALESCE(stable_id, item_id)) on its own source, in playlist order:
 * [{ identity, itemId, name }]. Never the channel itself; [] when it is not listed.
 */
export function copiesOf(sourceId: number | string, identity: string): Pick<CopyRow, 'identity' | 'itemId' | 'name'>[] {
    const index = copyIndex(Number(sourceId));
    const self = index.byIdentity.get(String(identity));
    if (!self) return [];
    if (!self.nameKey) return [];
    const named = (index.byName.get(self.nameKey) || [])
        .filter(r => r.identity !== self.identity && !(self.tvg && r.tvg && self.tvg !== r.tvg));
    if (!named.length) return [];
    const feed = storedFeed(sourceId, streamIdOf(self.identity));
    return named.filter(r => !feedsDiffer(feed, storedFeed(sourceId, streamIdOf(r.identity))))
        .map(r => ({ identity: r.identity, itemId: r.itemId, name: r.name }));
}
