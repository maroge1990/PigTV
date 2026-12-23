/**
 * The EPG's channel icons as a logo fallback, moved out of routes/library.mts so a service (sportsEvents.js) can use it
 * without loading the Library router and everything behind it. routes/library.mts re-exports fillMissingLogos.
 */
import * as sqlite from '../db/sqlite.mts';

const { getDb } = sqlite;

// A playlist often has no logo for a channel that the EPG feed does have one for.
// The Apple client used to make up for that itself: download the whole EPG channel
// list, then match on tvg-id and name. Doing it here means it downloads nothing.
// The index is built once and reused for a few minutes rather than queried per
// page, because matching by name has to look at every EPG channel.
const EPG_ICON_TTL_MS = 5 * 60 * 1000;
let epgIconIndex: { builtAt: number; byName: Map<string, string>; byId: Map<string, string> } | null = null;
const normaliseName = (s: unknown) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function getEpgIconIndex() {
    if (epgIconIndex && Date.now() - epgIconIndex.builtAt < EPG_ICON_TTL_MS) return epgIconIndex;
    const byId = new Map();
    const byName = new Map();
    const rows = getDb().prepare<unknown[], { item_id: string; name: string | null; stream_icon: string }>(`
        SELECT item_id, name, stream_icon FROM playlist_items
        WHERE type = 'epg_channel' AND stream_icon IS NOT NULL AND stream_icon <> ''
        ORDER BY source_id, rowid
    `).all();
    for (const r of rows) { // first source to supply an icon wins
        if (!byId.has(r.item_id)) byId.set(r.item_id, r.stream_icon);
        const name = normaliseName(r.name);
        if (name && !byName.has(name)) byName.set(name, r.stream_icon);
    }
    epgIconIndex = { builtAt: Date.now(), byId, byName };
    return epgIconIndex;
}

/**
 * Fill in a logo for channels the playlist gave none: the EPG's icon for the same
 * tvg-id, else for a channel of the same name (case and spacing aside). A logo the
 * playlist supplied is never replaced. Purely decoration, so it can never be the
 * reason a listing fails.
 */
function fillMissingLogos(channels: any[]) {
    if (!channels.some((c: any) => !c.logo)) return;
    let index;
    try { index = getEpgIconIndex(); } catch (e) { return; }
    for (const ch of channels) {
        if (ch.logo) continue;
        ch.logo = (ch.tvgId && index.byId.get(ch.tvgId)) || index.byName.get(normaliseName(ch.name)) || null;
    }
}

const _reset = () => { epgIconIndex = null; };
export { fillMissingLogos, normaliseName, _reset };
