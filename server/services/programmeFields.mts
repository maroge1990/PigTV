/**
 * #56: what a guide programme carries besides its title, description and times (the library guide and #57's search):
 *   live      true when the guide flags the airing live (XMLTV <live/>) or it is the airing of a live sport game
 *             (a C-I event of kind `event`, from the last built event list; never a replay)
 *   new       true when the guide flags it new or a premiere, false when it flags it previously shown (the flag C-M's
 *             newOnly skips); absent when the guide says neither
 *   subtitle  its <sub-title> (the episode's own title)
 *   episode   "S2 E5" (or "E5" with no season) read from its <episode-num> when that names an episode
 *   image     its <icon> through the logo cache (/api/logo/<key>), never the provider's address
 * Each field is absent when unknown. Reads epg_live's `flags` and `data` (guideWrite.programmeData: sub, ep, img).
 */
import { PROGRAMME_FLAGS } from './epgParser.mts';
import * as logoCache from './logoCache.mts';
import { createRequire } from 'node:module';

const { applyLogoCache } = logoCache;

// Modules loaded when first needed, not at start-up, as before (they are not converted yet).
const lazyRequire = createRequire(import.meta.url);

const LIVE = PROGRAMME_FLAGS.live;
const NEW = PROGRAMME_FLAGS.new | PROGRAMME_FLAGS.premiere;
const PREVIOUSLY_SHOWN = PROGRAMME_FLAGS['previously-shown'];

/** A channel as the sport index is asked about it. */
interface Channel { sourceId: number; id: string; stableId?: string | null }
/** sportsEvents.liveAirings(): each channel's sport airings, and whether each is a game played live. */
type LiveIndex = Map<string, [number, number, boolean][]> | null | undefined;

/** "S2 E5" / "E5" from an <episode-num> text (on-screen "S02E05", "S2 E5", xmltv_ns "1.4.0/1"), else null. */
function episodeText(raw: unknown) {
    if (typeof raw !== 'string') return null;
    const s = raw.trim();
    if (!s) return null;
    let m = s.match(/^S(?:eason)?\s*(\d{1,4})\s*[,.:-]?\s*E(?:p(?:isode)?)?\.?\s*(\d{1,5})\b/i);
    if (m) return `S${+m[1]!} E${+m[2]!}`;
    // xmltv_ns: zero-based "season.episode.part", each optionally "n/total", any part may be blank.
    m = s.match(/^(\d{0,4})\s*(?:\/\s*\d+)?\s*\.\s*(\d{0,5})\s*(?:\/\s*\d+)?\s*\.\s*[\d/\s]*$/);
    if (m && m[2] !== '') {
        const ep = +m[2]! + 1;
        return m[1] !== '' ? `S${+m[1]! + 1} E${ep}` : `E${ep}`;
    }
    m = s.match(/^E(?:p(?:isode)?)?\.?\s*(\d{1,5})$/i);
    if (m) return `E${+m[1]!}`;
    return null;
}

/** What a programme the guide lists without a title is called. One may really be called that: a booking of one without a title is marked (recordingsDb.isUntitled). */
const NO_TITLE = 'No title in the guide';

const isNoTitle = (title: unknown): boolean => typeof title === 'string' && title.trim().toLowerCase() === NO_TITLE.toLowerCase();

/** A programme's title as clients get it: never null or empty, as the Apple app then reads none of the answer (#638). */
function titleOf(title: unknown): string {
    return typeof title === 'string' && title.trim() ? title : NO_TITLE;
}

function parseData(data: string | null | undefined) {
    if (!data) return {};
    try { return JSON.parse(data) || {}; } catch (e) { return {}; }
}

/**
 * The #56 fields of one epg_live row ({ flags, data, start_time }) on a channel ({ sourceId, id, stableId }), as an
 * object to spread into the programme, plus `_img` (the raw image address) for applyImages to turn into `image`.
 * `liveIndex` is sportsEvents.liveAirings() (or null).
 */
function extras(row: any, channel: Channel | null | undefined, liveIndex: LiveIndex) {
    const out: { live?: boolean; new?: boolean; subtitle?: string; episode?: string; _img?: string } = {};
    const flags = row.flags | 0;
    // #458: for a game or its replay the event list decides (the official fixtures), else the guide's own flag
    if (sportLive(row, channel, liveIndex) ?? Boolean(flags & LIVE)) out.live = true;
    if (flags & NEW) out.new = true;
    else if (flags & PREVIOUSLY_SHOWN) out.new = false;
    const data = parseData(row.data);
    if (typeof data.sub === 'string' && data.sub.trim()) out.subtitle = data.sub.trim();
    const ep = episodeText(data.ep);
    if (ep) out.episode = ep;
    if (typeof data.img === 'string' && /^https?:\/\//i.test(data.img)) out._img = data.img;
    return out;
}

/** Whether the event list says this airing is a game played live: true, false, or null when it does not hold it. */
function sportLive(row: any, channel: Channel | null | undefined, liveIndex: LiveIndex): boolean | null {
    if (!liveIndex || !channel) return null;
    const spans = liveIndex.get(`${channel.sourceId}:${channel.stableId || channel.id}`);
    let found: boolean | null = null;
    for (const [from, to, live] of spans || []) if (row.start_time >= from && row.start_time < to) { if (live) return true; found = false; }
    return found;
}

/** Each programme's `_img` becomes `image` (/api/logo/<key>), one transaction for the lot; `_img` is removed. */
function applyImages(programmes: any[]) {
    const holders: { p: any; logo: any }[] = [];
    for (const p of programmes) {
        if (!p._img) { delete p._img; continue; }
        holders.push({ p, logo: p._img });
        delete p._img;
    }
    if (!holders.length) return;
    try { applyLogoCache(holders); } catch (e) { return; } // artwork never fails a listing
    for (const h of holders) if (typeof h.logo === 'string' && h.logo.startsWith('/api/logo/')) h.p.image = h.logo;
}

/** The sport index, or null when the event list has not been built (it never builds one). */
function liveIndex() {
    try { return lazyRequire('./sportsEvents.mts').liveAirings(); } catch (e) { return null; }
}

export { NO_TITLE, isNoTitle, titleOf, episodeText, extras, applyImages, liveIndex };
