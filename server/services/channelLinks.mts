/**
 * The channel linker (0171, multi-provider brief 2.4).
 *
 * Every visible live channel of the primary is linked to the same channel at each backup
 * provider (and to the primary's own "(Backup)" feed of it, a *sibling*), so a play that fails
 * on the primary can go somewhere else (P6). Links live in `channel_links`, keyed by the
 * primary channel's identity (source + COALESCE(stable_id, item_id), the favourites' key).
 *
 * What the providers' lists look like (fixtures in test/fixtures/providers/, 30 Sept):
 *   - EPGenius tvg-ids are shared across providers (`skysport1.nz`), except that Strong8K adds
 *     `.alt` (`FoxSports503.alt.au`) and a state-city prefix (`NSW-SydneyFoxFooty.au`).
 *   - A raw Xtream list's epg ids are its own (`FoxSports5.au` for Fox Sports 505).
 *   - Names alone match the wrong country ("ABC" is also US ABC, "beIN Sports 1" also French
 *     beIN), so a name match needs the same, known region on both sides.
 *   - AU Fox channels are the same by number (Fox Cricket 501 = FOX SPORTS 501 HD).
 *   - Event/PPV slots ("NBA 06 :", "AFL TV 01 | ...") are a different game per provider: never linked.
 *
 * Matching, per primary channel and backup provider (candidatesFor):
 *   1. exact: the tvg-id key (backup: overlay id or its own) is equal and the regions agree or one
 *      is unknown -> `auto` (used at once). `pending` instead when the two names carry different
 *      small numbers ("Sky Sports 1" vs "SKY SPORTS +" under one id: EPGenius does that).
 *   2. number: both names have fox/kayo and the same 5xx number, same region -> `pending`.
 *   3. name: equal name keys, same known region -> `pending`.
 *   Ranked: auto first, then exact > number > name, same quality class, equal name, same city,
 *   HD over UHD over SD, the shorter name. Up to 3 per backup; failover uses rank 1 only.
 *
 * Relinking recomputes `auto`/`pending` rows and keeps the admin's decisions (`approved`,
 * `rejected`, `manual`), which rank ahead of computed ones. A kept row whose stream has gone is
 * `broken` (and comes back to what it was if the stream returns); a rejected one is dropped.
 *
 * Nothing here returns a stream URL or a login: `url_data` is never read.
 */
import * as dbApi from '../db.mts';
import * as sqlite from '../db/sqlite.mts';
import * as channelQuality from './channelQuality.mts';
import * as epgMapping from './epgMapping.mts';
import * as libraryRev from './libraryRev.mts';
import * as rawChannels from './rawChannels.mts';
import { LISTED_SQL, NUMBER_JOIN, assignChannelNumbers } from './channelNumbers.mts';
import type { Db, Flag } from '../db/types.mts';

const { getDb } = sqlite;
const { qualityLabel } = channelQuality;

/** How a candidate matched, strongest first (METHOD_ORDER). */
type Method = 'raw-name' | 'raw-epg' | 'exact' | 'number' | 'name';
/** What a stored link may be: computed ones are 'auto' and 'pending', the rest an admin's or a relink's verdict. */
export type LinkStatus = 'auto' | 'pending' | 'approved' | 'manual' | 'rejected' | 'broken';
type Quality = 'uhd' | 'hd' | 'sd' | 'unknown';

/** A provider's own row for a channel (rawChannels), and what the raw rules compare of it. */
export interface RawRow { name?: string | null; epg?: string | null; category?: string | null }
export interface RawFeatures { feed: string | null; nameKey: string; looseKey: string; epg: string | null; region: string | null; event: boolean }

/** A channel of either side as the matcher is given it. */
export interface ChannelInput { name?: string | null | undefined; group?: string | null | undefined; tvgId?: string | null | undefined; overlayTvgId?: string | null | undefined; raw?: RawRow | null | undefined }
/** Everything the matcher compares (describe()). */
export interface Features {
    name: string; tvgKey: string | null; overlayKey: string | null; region: string | null; quality: Quality; event: boolean; sibling: boolean;
    nameKey: string; digits: string; fox: number | null; cities: string[]; raw: RawFeatures | null;
}

/** A backup's row in the index: its stream id under either name, and its features once described. */
export interface BackupRow extends ChannelInput { streamId?: string | number; stream_id?: string | number; f?: Features }
type DescribedRow = BackupRow & { f: Features };
export interface BackupIndex { byTvg: Map<string, DescribedRow[]>; byName: Map<string, DescribedRow[]>; byFox: Map<string, DescribedRow[]>; byRawName: Map<string, DescribedRow[]>; byRawEpg: Map<string, DescribedRow[]> }

interface Match { status: 'auto' | 'pending'; sameQuality: boolean }
export interface Candidate extends Match { streamId: string; method: Method; row: DescribedRow; sameName: boolean; sameCity: boolean; score: number }
/** A provider's own "(Backup)" feed. */
export interface SiblingFeed { key: string; f: Features }
export interface SiblingCandidate extends Match { streamId: string; method: 'sibling'; row: SiblingFeed; score: number }

/** A row of channel_links. */
export interface LinkRow {
    id: number; primary_source_id: number; primary_key: string; backup_source_id: number; backup_stream_id: string;
    method: string; status: LinkStatus; rank: number; score: number | null; updated_at: number | null;
}
/** A link a relink will write, its place in the list being its rank. */
type PlannedLink = Pick<LinkRow, 'backup_stream_id' | 'method' | 'status' | 'score' | 'updated_at'> & { id: number | null };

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

// ---- normalisation (pure) ----------------------------------------------------

// Country codes a prefix, a flag or a tvg-id suffix may name. GB is folded into UK.
const COUNTRIES = new Set(('au nz uk gb us ca ie fr de es it pt nl be ch at se no dk fi pl sg in my za ar br mx ' +
    'ph hk cl pk ae qa sa tr gr ro jp kr cn tw th id vn ng ke il ru ua cz hu hr rs si sk bg lb eg ma co pe').split(' '));
// A country in brackets anywhere in a name ("Sky Sports Cricket (UK)"): only the ones that are
// never also a region abbreviation ("9Gem (Sa)" is South Australia).
const BRACKET_COUNTRIES = new Set(['au', 'nz', 'uk', 'us', 'ca', 'ie']);
const AU_STATES = 'nsw|vic|qld|sa|wa|tas|act|nt';
const AU_CITIES = ['sydney', 'melbourne', 'brisbane', 'adelaide', 'perth', 'canberra', 'hobart', 'darwin',
    'goldcoast', 'lismore', 'newcastle'];
// Words a name key drops: AU feed cities and states, and the 9Now platform name ("AU: 9NOW 9GO!").
const NOISE_WORDS = new Set([...AU_CITIES, 'national', 'nsw', 'vic', 'qld', 'tas', '9now']);
const STATE_CITY_PREFIX = new RegExp(`^(?:${AU_STATES})-(?:${AU_CITIES.join('|')})`);
const QUALITY_WORD = /^(?:uhd|fhd|hd|sd|4k|8k|hevc|hdr|raw|ganja|h26[45]|backup|bk|\d{3,4}[pi]\d{0,3}|\d{2,3}fps)$/;
// A region prefix: `AU:`, `AU|`, `AU |`, `(AU)`, and Dream4K's `|AU|`, `||AU||`, `|AU||`, `|AU|  `, `|✪ AU|`.
const PREFIX = /^[\s|(\[✪]*([a-z]{2})\s*[|:)\]]+\s*/;

const country = (code: unknown): string | null => {
    const c = String(code || '').toLowerCase();
    if (!COUNTRIES.has(c)) return null;
    return c === 'gb' ? 'UK' : c.toUpperCase();
};

/** Lower case, compatibility forms (ᵁᴴᴰ -> UHD, ⁽ᴮᴷ⁾ -> (BK)), no accents. */
export function fold(text: unknown): string {
    return String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/**
 * The comparable form of a tvg-id: lower case, `.alt` and a `<state>-<city>` prefix removed, no
 * punctuation in the body, the country suffix kept. Null when there is no suffix to trust
 * (`447013`, `dummy-857775`, `ABC Kids`).
 */
export function tvgKey(tvgId: unknown): string | null {
    const s = fold(tvgId).trim();
    if (!s || s.includes('dummy')) return null;
    const m = /^(.+)\.([a-z]{2,3}\d?)$/.exec(s);
    if (!m || m[2] === 'epg') return null;
    // `TNT.Sports.1.HD.uk` (a raw list's form) -> `tntsports1.uk`: a dotted quality tag is not the id.
    let body = m[1]!.replace(/\.alt$/, '').replace(/\.(?:hd|fhd|uhd|sd|4k)$/, '').replace(STATE_CITY_PREFIX, '');
    body = body.replace(/[^a-z0-9]+/g, '');
    return body ? `${body}.${m[2]}` : null;
}

/** The region a tvg-id's suffix names (`.au` -> AU, `.us2` -> US), else null. */
function tvgRegion(tvgId: unknown): string | null {
    const m = /\.([a-z]{2})\d?$/.exec(fold(tvgId).trim());
    return m ? country(m[1]) : null;
}

/** A flag emoji's country (🇦🇺 -> AU), else null. */
function flagRegion(text: unknown): string | null {
    const m = /([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/u.exec(String(text || ''));
    if (!m) return null;
    const letter = (ch: string): string => String.fromCharCode(ch.codePointAt(0)! - 0x1F1E6 + 97);
    return country(letter(m[1]!) + letter(m[2]!));
}

/**
 * A channel's region: a `XX|`/`XX:`/`(XX)` prefix on the name, a country in brackets in the name,
 * the tvg-id's suffix, a prefix on the group (`UK| Sky Sports`, `AU SPORTS`), a flag in the group;
 * null when none. The group comes last: providers file channels by audience (Strong8K's
 * "🇦🇺 TV Guide" lists NZ's Sky Sport and a Singapore beIN), which is not where they are from.
 */
export function regionOf({ name, group, tvgId }: ChannelInput = {}): string | null {
    const n = fold(name);
    let m = PREFIX.exec(n);
    if (m && country(m[1])) return country(m[1]);
    for (const b of n.matchAll(/[(\[]\s*([a-z]{2})\s*[)\]]/g)) {
        if (BRACKET_COUNTRIES.has(b[1]!)) return country(b[1]);
    }
    const fromTvg = tvgRegion(tvgId);
    if (fromTvg) return fromTvg;
    const g = String(group || '');
    m = PREFIX.exec(fold(g)) || /^([A-Z]{2})\s/.exec(g.trim());
    if (m && country(m[1])) return country(m[1]);
    return flagRegion(g);
}

/** The words of a name that identify the channel (see nameKey). */
export function nameTokens(name: unknown): string[] {
    let s = fold(name);
    for (let i = 0; i < 2; i++) {
        const m = PREFIX.exec(s);
        if (!m || !country(m[1])) break;
        s = s.slice(m[0].length);
    }
    s = s.replace(/^\s*kayo\s*-?\s*/, ' ')
        .replace(/[(\[{][^)\]}]*[)\]}]/g, ' ')
        .replace(/\b(4k|8k|uhd|hd)\+/g, '$1 ')
        .replace(/&/g, ' and ')
        .replace(/\+/g, ' plus ')
        .replace(/\bgold[\s-]?coast\b/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ');
    const tokens = s.split(' ').filter(t => t && !QUALITY_WORD.test(t) && !NOISE_WORDS.has(t));
    if (tokens[0] === 'channel' && /^\d/.test(tokens[1] || '')) tokens.shift();
    return tokens;
}

/**
 * The comparable form of a name: lower case, no region prefix, bracketed text, quality tags
 * (UHD, 1080p50, ᴿᴬᵂ...), "Kayo -", AU city words or punctuation, spaces removed ("7 Flix" =
 * "7FLIX"). Digits are kept: "Sky Sport 1" is not "Sky Sport 2".
 */
export function nameKey(name: unknown): string {
    return nameTokens(name).join('');
}

/**
 * The comparable form of a *raw* provider name (P9): case, whitespace runs and the country-prefix
 * separator only (`AU:`, `AU|`, `|AU|`, `||AU||`, `AU |` -> `au|`). Superscript tags, brackets,
 * qualities and everything else are kept: two providers of one upstream list a channel under the
 * same raw name character for character, so nothing needs to be guessed.
 */
export function rawNameKey(name: unknown): string {
    let s = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const m = /^[\s|✪]*([a-z]{2})\s*[|:]+\s*/.exec(s);
    if (m && country(m[1])) s = `${m[1]}|${s.slice(m[0].length)}`;
    return s;
}

/** A raw epg_channel_id compared case-insensitively; null for none or a placeholder. */
function rawEpgKey(epg: unknown): string | null {
    const s = String(epg || '').trim().toLowerCase();
    return !s || s.includes('dummy') ? null : s;
}

/**
 * A raw name with any leading label ("NOW:", "VIP:", "UK|", not only a country) dropped, then
 * nameTokens() with a trailing plural "s" removed per word: "VIP: SKY SPORTS ACTION ᴿᴬᵂ" and
 * "UK| SKY SPORT ACTION HD" agree, "SPORTSNET 360" and "SPORTSMAN" do not (0179).
 */
function looseRawKey(name: unknown): string {
    const s = String(name || '').replace(/^[\s|✪]*[A-Za-z0-9]{2,5}\s*[|:]+\s*/, '');
    return nameTokens(s).map(t => (t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t)).join('');
}

// Small capital letters have no compatibility form (NFKD leaves them): folded by hand. Superscripts fold through NFKD.
const SMALL_CAPS: Readonly<Record<string, string>> = { 'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h', 'ɪ': 'i', 'ᴊ': 'j',
    'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p', 'ꞯ': 'q', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v',
    'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z' };
const SMALL_CAPS_RE = new RegExp(`[${Object.keys(SMALL_CAPS).join('')}]`, 'g');

/** A raw name folded to plain lower case, without its country prefix and provider label ("ESPN+ |" stays: it marks an event). */
function channelPart(name: unknown): string {
    let s = fold(String(name || '').replace(SMALL_CAPS_RE, c => SMALL_CAPS[c]!));
    for (let i = 0; i < 2; i++) {
        const m = PREFIX.exec(s);
        if (!m || !country(m[1])) break;
        s = s.slice(m[0].length);
    }
    return s.replace(/^\s*(?!espn\+)[a-z0-9]{1,5}\+\s*[:|]/, ' ');
}

/**
 * #401: which feed of its network the provider's own (raw) name says a channel is, as the words that tell two feeds apart:
 * "CSN CHICAGO PLUS HD" -> "plus", "DISNEY JR WEST HD" -> "west", "CSN CHICAGO HD" -> "". A leading label ("V+:", "US: V+:")
 * is the provider's own, not the channel's, and MGM+ and "TV+" (Bloomberg TV+) are brands; "east" is a US network's
 * standard feed, so it tells nothing apart; numbers are left out (slots, frame rates and station numbers differ between
 * true copies).
 */
const FEED_WORDS = new Map([['plus', 'plus'], ['extra', 'extra'], ['xtra', 'extra'], ['west', 'west'], ['alternate', 'alt'], ['alt', 'alt'], ['overflow', 'overflow']]);
export function rawVariant(name: unknown): string {
    const s = channelPart(name).replace(/\b(mgm|tv)\s*\+/g, '$1 ').replace(/[()[\]{}]/g, ' ');
    return [...new Set(nameTokens(s).map(t => FEED_WORDS.get(t)).filter(Boolean))].sort().join(',');
}

/** rawVariant of a raw row; null when it says nothing: no row, no name, or an event slot (its name is the game's;
 *  asked without the prefix, whose spaced colon, "US : ESPN", reads as a slot's). */
const rawFeed = (raw: RawRow | null | undefined): string | null => (raw && raw.name && !isEventSlot({ name: channelPart(raw.name), group: raw.category }) ? rawVariant(raw.name) : null);

/** Two channels the providers' own names put on different feeds. An unknown one (null) never differs. */
const feedsDiffer = (a: string | null, b: string | null): boolean => a !== null && b !== null && a !== b;

/** rawFeed of a stream as last read from the provider (rawChannels); null when not known. */
function storedFeed(sourceId: number | string, streamId: string | null): string | null {
    if (streamId === null) return null;
    try { return rawFeed(rawChannels.rowOf(sourceId, streamId)); } catch { return null; }
}

/** What the raw rules compare for one channel's raw row ({ name, epg, category }), or null. */
export function describeRaw(raw: RawRow | null | undefined): RawFeatures | null {
    if (!raw || !raw.name) return null;
    return {
        feed: rawFeed(raw),
        nameKey: rawNameKey(raw.name),
        // The loose name (prefixes, quality tags and punctuation gone): what a raw-epg match must
        // also agree on before it is used unreviewed (0179).
        looseKey: looseRawKey(raw.name),
        epg: rawEpgKey(raw.epg),
        region: regionOf({ name: raw.name, group: raw.category, tvgId: raw.epg }),
        event: isEventSlot({ name: raw.name, group: raw.category })
    };
}

/** 'uhd' (UHD/4K/8K/2160/3840/HDR), 'hd' (FHD and HD), 'sd' or 'unknown', from the whole name (#265: channelQuality's rule). */
const QUALITY_CLASS: Record<string, Quality> = { UHD: 'uhd', FHD: 'hd', HD: 'hd', SD: 'sd' };
export function qualityOf(name: unknown): Quality {
    return QUALITY_CLASS[qualityLabel(name) as string] || 'unknown';
}

/** A "(Backup)" / "[Backup]" / "(BK)" feed: the D5 sibling marker. */
export function isSibling(name: unknown): boolean {
    return /[(\[]\s*(?:backup|bk)\s*[)\]]/.test(fold(name));
}

/** A `### SECTION ###` line or an empty name: nothing to watch. */
export function isPlaceholder(name: unknown): boolean {
    const s = String(name || '').trim();
    return !s || /^#{2,}/.test(s) || /#{2,}$/.test(s) || /^dummy category$/i.test(s);
}

const EVENT_WORDS = /\bppv\b|\bpackage\b|league pass|sunday ticket|espn\s*\+|\bflo\b|flosports|\bstan\b|\bdazn\b|24\/7|\breplays?\b|no event|no game|red button/;

/**
 * An event/PPV slot, never linked: the same name carries a different game at each provider.
 * Placeholders count as slots too. "Main Event" is a channel, not an event.
 */
export function isEventSlot({ name, group }: ChannelInput = {}): boolean {
    if (isPlaceholder(name)) return true;
    const g = fold(group);
    if (EVENT_WORDS.test(g) || /\bevents?\b/.test(g)) return true;
    const n = fold(name).trim();
    return EVENT_WORDS.test(n)
        || /(?<!main )\bevents?\b/.test(n)
        || /^[a-z0-9 ]+ \d{1,3} ?[:|]/.test(n)       // "NBA 06 :", "AFL TV 01 | ..."
        || /^(?:next|ended)\s*\|/.test(n)
        || /(?:^|\s):/.test(n)                        // ":Sky Sports UK 12", "... :NBA 01"
        || /\(\d{4}-\d{2}-\d{2}/.test(n)              // "(2026-09-29 22:00:00)"
        || /\s(?:vs?\.?|@)\s/.test(n);                // "Bath v Exeter", "Falcons @ Packers"
}

/** The AU Fox channel number (500-599) of a name with "fox" or "kayo" in it, else null. */
export function foxNumber(name: unknown): number | null {
    const s = fold(name);
    if (!/\b(?:fox|kayo)\b/.test(s)) return null;
    const m = /(?:^|[^0-9])(5\d\d)(?![0-9])/.exec(s);
    return m ? Number(m[1]) : null;
}

// The city (or "national") a feed is for: a tie-break between an AU network's regional feeds.
const citiesOf = (...texts: unknown[]): string[] => {
    const s = texts.map(fold).join(' ').replace(/[^a-z]+/g, '');
    return [...AU_CITIES, 'national'].filter(c => s.includes(c));
};

// What tells two variants of a network apart: the small numbers ("sky sports 1" -> "1") and the
// variant words ("MSG Plus", "Willow Cricket Extra"). Channel numbers (>= 100, "Fox Sports News
// 500") are labels and are left out. Two names under one tvg-id whose variants differ are not
// linked automatically: EPGenius puts `skysports1.uk` on "SKY SPORTS +" too.
const VARIANT_WORDS = new Set(['plus', 'extra', 'xtra', 'east', 'west', 'alternate']);
const digitsOf = (tokens: string[]): string => [
    ...tokens.flatMap(t => t.match(/\d+/g) || []).filter(d => Number(d) < 100),
    ...tokens.filter(t => VARIANT_WORDS.has(t))
].sort().join(',');

/**
 * Everything the matcher compares, for one channel of either side. `overlayTvgId` is a backup's
 * EPGenius id (it wins over its own for the region).
 */
export function describe({ name, group, tvgId, overlayTvgId, raw }: ChannelInput = {}): Features {
    const tokens = nameTokens(name);
    return {
        name: String(name || ''),
        tvgKey: tvgKey(tvgId),
        overlayKey: tvgKey(overlayTvgId),
        region: regionOf({ name, group, tvgId: overlayTvgId || tvgId }),
        quality: qualityOf(name),
        event: isEventSlot({ name, group }),
        sibling: isSibling(name),
        nameKey: tokens.join(''),
        digits: digitsOf(tokens),
        fox: foxNumber(name),
        cities: citiesOf(name, overlayTvgId || tvgId),
        raw: describeRaw(raw)
    };
}

/** Buckets of a backup's channels by tvg key, region + name key and region + Fox number. */
export function indexBackup(rows: BackupRow[]): BackupIndex {
    const idx: BackupIndex = { byTvg: new Map(), byName: new Map(), byFox: new Map(), byRawName: new Map(), byRawEpg: new Map() };
    const push = (map: Map<string, DescribedRow[]>, key: string, row: DescribedRow): void => { const list = map.get(key); if (list) list.push(row); else map.set(key, [row]); };
    for (const row of rows) {
        const f = row.f || (row.f = describe(row));
        const r = row as DescribedRow;
        if (f.event) continue;
        if (f.tvgKey) push(idx.byTvg, f.tvgKey, r);
        if (f.overlayKey && f.overlayKey !== f.tvgKey) push(idx.byTvg, f.overlayKey, r);
        if (f.region && f.nameKey) push(idx.byName, `${f.region}|${f.nameKey}`, r);
        if (f.region && f.fox) push(idx.byFox, `${f.region}|${f.fox}`, r);
        if (f.raw && !f.raw.event) {
            if (f.raw.region) push(idx.byRawName, `${f.raw.region}|${f.raw.nameKey}`, r);
            if (f.raw.epg) push(idx.byRawEpg, f.raw.epg, r);
        }
    }
    return idx;
}

const METHOD_ORDER: Record<Method, number> = { 'raw-name': 0, 'raw-epg': 1, exact: 2, number: 3, name: 4 };
// HD over SD; an unmarked stream is usually HD, so it comes before UHD for a non-UHD channel.
const QUALITY_ORDER: Record<Quality, number> = { hd: 0, unknown: 1, uhd: 2, sd: 3 };

function scoreOf(c: Omit<Candidate, 'score'>): number {
    const base = c.method === 'raw-name' ? 95 : c.method === 'raw-epg' ? (c.status === 'auto' ? 92 : 77) : c.method === 'exact' ? (c.status === 'auto' ? 90 : 75) : c.method === 'number' ? 70 : 60;
    return Math.min(100, base + (c.sameQuality ? 5 : 0) + (c.sameName ? 3 : 0) + (c.sameCity ? 2 : 0));
}

function compareCandidates(a: Candidate, b: Candidate): number {
    return (a.status === 'auto' ? 0 : 1) - (b.status === 'auto' ? 0 : 1)
        || METHOD_ORDER[a.method] - METHOD_ORDER[b.method]
        || (b.sameQuality ? 1 : 0) - (a.sameQuality ? 1 : 0)
        || (b.sameName ? 1 : 0) - (a.sameName ? 1 : 0)
        || (b.sameCity ? 1 : 0) - (a.sameCity ? 1 : 0)
        || QUALITY_ORDER[a.row.f.quality] - QUALITY_ORDER[b.row.f.quality]
        || a.row.f.name.length - b.row.f.name.length
        || String(a.streamId).localeCompare(String(b.streamId), 'en', { numeric: true });
}

/**
 * The ranked candidates for one primary channel at one backup: [{ streamId, method, status,
 * score, row }], best first (not cut to MAX_RANK). `backup` is indexBackup(rows) or the rows.
 * `primary` is describe()'d (or has name/group/tvgId to describe).
 */
export function candidatesFor(primary: Features | ChannelInput, backup: BackupIndex | BackupRow[]): Candidate[] {
    const p = primary && 'nameKey' in primary && primary.nameKey !== undefined && primary.digits !== undefined ? primary : describe(primary as ChannelInput);
    if (p.event) return [];
    const idx = Array.isArray(backup) ? indexBackup(backup) : backup;
    const found = new Map<string, Candidate>();
    const add = (row: DescribedRow, method: Method, status: 'auto' | 'pending'): void => {
        const streamId = String(row.streamId ?? row.stream_id);
        const f = row.f;
        // #401: a match on ids or playlist names is not used unreviewed when the providers' own names say another feed.
        if (status === 'auto' && p.raw && f.raw && feedsDiffer(p.raw.feed, f.raw.feed)) status = 'pending';
        const had = found.get(streamId);
        if (had && (had.status === 'auto' || status !== 'auto')) return;
        const c: Omit<Candidate, 'score'> = {
            streamId, method, status, row,
            sameQuality: p.quality !== 'unknown' && f.quality === p.quality,
            sameName: Boolean(p.nameKey) && f.nameKey === p.nameKey,
            sameCity: p.cities.some(x => f.cities.includes(x))
        };
        found.set(streamId, { ...c, score: scoreOf(c) });
    };
    // The raw rules (P9) come first: the provider's own names and ids, compared raw with raw.
    if (p.raw && !p.raw.event && !p.event) {
        if (p.raw.region) {
            for (const row of idx.byRawName.get(`${p.raw.region}|${p.raw.nameKey}`) || []) add(row, 'raw-name', 'auto');
        }
        if (p.raw.epg) {
            for (const row of idx.byRawEpg.get(p.raw.epg) || []) {
                if (p.region && row.f.region && p.region !== row.f.region) continue;
                const raw = row.f.raw!; // byRawEpg holds only rows that have one
                if (p.raw.region && raw.region && p.raw.region !== raw.region) continue;
                // 0179: a shared raw epg id alone is not enough to play a channel unreviewed - a
                // provider's data error puts one id on two channels (Dream4K lists "SPORTSMAN" under
                // sportsnet360.ca). Auto only when the loose names agree too; otherwise pending.
                const namesAgree = Boolean(p.raw.looseKey) && (p.raw.looseKey === raw.looseKey || p.nameKey === row.f.nameKey);
                add(row, 'raw-epg', row.f.digits === p.digits && namesAgree ? 'auto' : 'pending');
            }
        }
    }
    if (p.tvgKey) {
        for (const row of idx.byTvg.get(p.tvgKey) || []) {
            if (p.region && row.f.region && p.region !== row.f.region) continue;
            add(row, 'exact', row.f.digits === p.digits ? 'auto' : 'pending');
        }
    }
    if (p.fox && p.region) {
        for (const row of idx.byFox.get(`${p.region}|${p.fox}`) || []) add(row, 'number', 'pending');
    }
    if (p.nameKey && p.region) {
        for (const row of idx.byName.get(`${p.region}|${p.nameKey}`) || []) add(row, 'name', 'pending');
    }
    return [...found.values()].sort(compareCandidates);
}

/** Siblings of one primary channel among its provider's "(Backup)" feeds, best first. */
export function siblingCandidatesFor(p: Features & { key: string }, pool: SiblingFeed[]): SiblingCandidate[] {
    if (p.event || p.sibling) return [];
    const out: Omit<SiblingCandidate, 'score'>[] = [];
    for (const s of pool) {
        if (s.key === p.key) continue;
        if (p.raw && s.f.raw && feedsDiffer(p.raw.feed, s.f.raw.feed)) continue; // #401
        const byId = p.tvgKey && s.f.tvgKey === p.tvgKey;
        const byName = !byId && p.nameKey && s.f.nameKey === p.nameKey && (s.f.region || '') === (p.region || '');
        if (byId || byName) out.push({ streamId: s.key, method: 'sibling', status: 'auto', row: s, sameQuality: s.f.quality === p.quality });
    }
    return out.sort((a, b) => (b.sameQuality ? 1 : 0) - (a.sameQuality ? 1 : 0)
        || a.row.f.name.length - b.row.f.name.length
        || String(a.streamId).localeCompare(String(b.streamId), 'en', { numeric: true }))
        .map(c => ({ ...c, score: c.sameQuality ? 100 : 95 }));
}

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

function providers(): { all: Provider[]; primaries: Provider[]; backups: Provider[] } {
    // I-4 (#273): the sources' one parsed, frozen list (db.sources.listParsed); read only.
    const all = (dbApi.sources.listParsed() as Provider[]).filter(s => s && s.type !== 'epg');
    return {
        all,
        primaries: all.filter(s => s.role !== 'backup'),
        backups: all.filter(s => s.role === 'backup')
    };
}

/** The provider's stream id in a stable id (`s1562537` -> `1562537`), else null. */
const streamIdOf = (stableId: unknown): string | null => { const m = /^s(\d+)$/.exec(String(stableId || '')); return m ? m[1]! : null; };

/** The listed live channels of a primary source (linked siblings included), one per identity, describe()'d. */
export function visibleChannels(sourceId: number): PrimaryChannel[] {
    const db: Db = getDb();
    const rows = db.prepare<[number], { source_id: number; item_id: string; stable_id: string | null; channel_key: string; name: string; tvg_id: string | null;
        category_id: string | null; category_name: string | null; number: number | null }>(`
        SELECT p.source_id, p.item_id, p.stable_id, COALESCE(p.stable_id, p.item_id) AS channel_key,
               p.name, p.tvg_id, p.category_id, c.name AS category_name, n.number
        FROM playlist_items p
        LEFT JOIN categories c ON c.source_id = p.source_id AND c.type = p.type AND c.category_id = p.category_id
        ${NUMBER_JOIN}
        WHERE ${LISTED_SQL} AND p.source_id = ?
        ORDER BY COALESCE(p.sort_order, 999999999), p.name, p.id
    `).all(sourceId);
    const rawMap: Map<string | null, RawRow> = rawChannels.loadMap(sourceId);
    const byKey = new Map<string, PrimaryChannel>();
    for (const r of rows) {
        const had = byKey.get(r.channel_key);
        if (had) { had.categoryIds.add(r.category_id); continue; }
        const tvgId = epgMapping.effectiveTvgId(r.source_id, r.stable_id, r.item_id, r.tvg_id);
        byKey.set(r.channel_key, {
            ...describe({ name: r.name, group: r.category_name, tvgId, raw: rawMap.get(streamIdOf(r.stable_id)) }),
            sourceId: r.source_id, key: r.channel_key, itemId: r.item_id, tvgId,
            categoryId: r.category_id, categoryName: r.category_name, number: r.number ?? null,
            categoryIds: new Set([r.category_id])
        });
    }
    return [...byKey.values()];
}

type NewLink = Omit<LinkRow, 'id'> & { id: number | null };

/** Rewrite every row of one provider (or one primary's siblings) in one transaction. */
function writeRows(where: string, params: number[], rows: NewLink[]): void {
    const db: Db = getDb();
    const insert = db.prepare(`
        INSERT INTO channel_links (id, primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
        VALUES (@id, @primary_source_id, @primary_key, @backup_source_id, @backup_stream_id, @method, @status, @rank, @score, @updated_at)
    `);
    db.transaction(() => {
        db.prepare(`DELETE FROM channel_links WHERE ${where}`).run(...params);
        for (const r of rows) insert.run(r);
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

/** Plan and write the links of one provider. `candidates(p)` gives a channel's fresh candidates. */
function commit({ where, params, backupSourceId, channels, candidates, exists, now }: {
    where: string; params: number[]; backupSourceId: number; channels: PrimaryChannel[]; now: number;
    candidates: (p: PrimaryChannel) => (Candidate | SiblingCandidate)[]; exists: (streamId: string) => boolean;
}): StatusCounts {
    const db: Db = getDb();
    const existing = db.prepare<number[], LinkRow>(`SELECT * FROM channel_links WHERE ${where}`).all(...params);
    const byChannel = new Map<string, LinkRow[]>();
    for (const r of existing) {
        const k = `${r.primary_source_id}\u0000${r.primary_key}`;
        if (!byChannel.has(k)) byChannel.set(k, []);
        byChannel.get(k)!.push(r);
    }
    const out: NewLink[] = [];
    const counts: StatusCounts = { auto: 0, pending: 0, approved: 0, manual: 0, rejected: 0, broken: 0 };
    const emit = (primarySourceId: number, primaryKey: string, planned: PlannedLink[]): void => rankedOrder(planned).forEach(([r, rank]) => {
        counts[r.status] = (counts[r.status] || 0) + 1;
        out.push({
            id: r.id ?? null, primary_source_id: primarySourceId, primary_key: primaryKey, backup_source_id: backupSourceId,
            backup_stream_id: r.backup_stream_id, method: r.method, status: r.status, rank,
            score: r.score ?? null, updated_at: r.updated_at ?? now
        });
    });
    for (const p of channels) {
        const k = `${p.sourceId}\u0000${p.key}`;
        emit(p.sourceId, p.key, planLinks(byChannel.get(k) || [], candidates(p), exists, now));
        byChannel.delete(k);
    }
    // Channels not visible now keep their decisions (a hidden category may come back).
    for (const rows of byChannel.values()) {
        emit(rows[0]!.primary_source_id, rows[0]!.primary_key, planLinks(rows, [], exists, now));
    }
    writeRows(where, params, out);
    return counts;
}

const CHUNK = 5000;

interface StoredBackup {
    stream_id: string; name: string; category_name: string | null; tvg_id: string | null; overlay_tvg_id: string | null;
    region: string | null; quality: string | null; is_event: Flag; streamId: string; f: Features;
}

/** A backup's channels, describe()'d, with region/quality/is_event written back where they changed. */
async function loadBackup(sourceId: number): Promise<StoredBackup[]> {
    const db: Db = getDb();
    const rows = db.prepare<[number], StoredBackup>(`
        SELECT stream_id, name, category_name, tvg_id, overlay_tvg_id, region, quality, is_event
        FROM backup_channels WHERE source_id = ?
    `).all(sourceId);
    const rawMap: Map<string | null, RawRow> = rawChannels.loadMap(sourceId);
    const update = db.prepare('UPDATE backup_channels SET region = ?, quality = ?, is_event = ? WHERE source_id = ? AND stream_id = ?');
    for (let i = 0; i < rows.length; i += CHUNK) {
        const changed: StoredBackup[] = [];
        for (const r of rows.slice(i, i + CHUNK)) {
            r.streamId = r.stream_id;
            r.f = describe({ name: r.name, group: r.category_name, tvgId: r.tvg_id, overlayTvgId: r.overlay_tvg_id, raw: rawMap.get(String(r.stream_id)) });
            const ev = r.f.event ? 1 : 0;
            if (r.region !== r.f.region || r.quality !== r.f.quality || r.is_event !== ev) changed.push(r);
        }
        if (changed.length) {
            db.transaction(() => { for (const r of changed) update.run(r.f.region, r.f.quality, r.f.event ? 1 : 0, sourceId, r.stream_id); })();
        }
        await tick();
    }
    return rows;
}

function allVisible(primaries: Provider[]): PrimaryChannel[] {
    return primaries.flatMap(s => visibleChannels(s.id));
}

async function linkBackup(backup: Provider, channels: PrimaryChannel[], now: number): Promise<StatusCounts> {
    const rows = await loadBackup(backup.id);
    const idx = indexBackup(rows);
    const listed = new Set(rows.map(r => String(r.stream_id)));
    return commit({
        where: 'backup_source_id = ?', params: [backup.id], backupSourceId: backup.id, channels, now,
        candidates: p => candidatesFor(p, idx), exists: id => listed.has(String(id))
    });
}

function linkSiblings(primary: Provider, channels: PrimaryChannel[], now: number): StatusCounts {
    const db: Db = getDb();
    const rows = db.prepare<[number], { channel_key: string; name: string; tvg_id: string | null; category_id: string | null }>(`SELECT COALESCE(stable_id, item_id) AS channel_key, name, tvg_id, category_id FROM playlist_items WHERE source_id = ? AND type = 'live'`).all(primary.id);
    const keys = new Set(rows.map(r => r.channel_key));
    const groups = new Map(db.prepare<[number], { category_id: string | null; name: string }>(`SELECT category_id, name FROM categories WHERE source_id = ? AND type = 'live'`).all(primary.id)
        .map((c): [string | null, string] => [c.category_id, c.name]));
    const seen = new Set<string>();
    const rawMap: Map<string | null, RawRow> = rawChannels.loadMap(primary.id);
    const pool: SiblingFeed[] = [];
    for (const r of rows) {
        if (!/backup|bk|ᴮᴷ/i.test(r.name || '') || seen.has(r.channel_key)) continue;
        const f = describe({ name: r.name, group: groups.get(r.category_id), tvgId: r.tvg_id, raw: rawMap.get(streamIdOf(r.channel_key)) });
        if (!f.sibling || f.event) continue;
        seen.add(r.channel_key);
        pool.push({ key: r.channel_key, f });
    }
    const mine = channels.filter(c => c.sourceId === primary.id);
    return commit({
        where: 'backup_source_id = ? AND primary_source_id = ?', params: [primary.id, primary.id],
        backupSourceId: primary.id, channels: mine, now,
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
    const channels = allVisible(primaries);
    const result: Exclude<RelinkResult, { skipped: true }> = { channels: channels.length, siblings: {}, backups: {} };
    for (const p of primaries) result.siblings[p.id] = linkSiblings(p, channels, now);
    for (const b of targets) {
        await tick();
        result.backups[b.id] = await linkBackup(b, channels, now);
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

// ---- same-provider copies (#332) -------------------------------------------------------------------------------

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
        db.prepare('UPDATE channel_links SET status = ?, updated_at = ? WHERE id = ?').run(status, now, row.id);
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
    const set = db.prepare("UPDATE channel_links SET status = 'approved', updated_at = ? WHERE id = ?");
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
 * has a link with it), backupSourceId (only that provider's links), categoryId, search (name),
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
    if (status) channels = channels.filter(c => linksOf(c).some(l => l.status === status));
    if (unlinked) {
        channels = channels.filter(c => !c.event && !linksOf(c).some(l =>
            l.rank === 1 && l.backup_source_id !== l.primary_source_id && (USABLE.has(l.status) || l.status === 'pending')));
    }

    const total = channels.length;
    const page = channels.slice(offset, offset + limit);
    const names = new Map(backups.map((b): [number, string] => [b.id, b.name]));
    const streamInfo = db.prepare<[number, string], { name: string; category_name?: string | null }>('SELECT name, category_name FROM backup_channels WHERE source_id = ? AND stream_id = ?');
    const siblingInfo = db.prepare<[number, string], { name: string; category_name?: string | null }>(`SELECT name FROM playlist_items WHERE source_id = ? AND type = 'live' AND COALESCE(stable_id, item_id) = ? LIMIT 1`);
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
                    method: l.method, status: l.status, rank: l.rank, score: l.score, updatedAt: l.updated_at
                };
            })
        }))
    };
}

interface ProviderSummary { backupSourceId: number; name: string; role: string; enabled: boolean; counts: Record<string, number>; linked: number; unlinked: number; priority?: number | null }

/** Per provider (siblings included): rows per status, and how many visible channels have a usable rank-1 link. */
export function summary(): { channels: number; linkable: number; providers: ProviderSummary[] } {
    const db: Db = getDb();
    const { primaries, backups } = providers();
    const channels = allVisible(primaries);
    const visible = new Set(channels.map(c => `${c.sourceId}\u0000${c.key}`));
    const linkable = channels.filter(c => !c.event).length;
    const out: ProviderSummary[] = [];
    const one = (id: number, name: string, role: string, where: string, params: number[]): void => {
        const counts: Record<string, number> = Object.fromEntries(STATUSES.map(s => [s, 0]));
        for (const r of db.prepare<number[], { status: LinkStatus; n: number }>(`SELECT status, COUNT(*) AS n FROM channel_links WHERE ${where} GROUP BY status`).all(...params)) counts[r.status] = r.n;
        const linked = new Set(db.prepare<number[], Pick<LinkRow, 'primary_source_id' | 'primary_key' | 'status'>>(`SELECT primary_source_id, primary_key, status FROM channel_links WHERE ${where} AND rank = 1`).all(...params)
            .filter(r => USABLE.has(r.status)).map(r => `${r.primary_source_id}\u0000${r.primary_key}`).filter(k => visible.has(k)));
        out.push({ backupSourceId: id, name, role, enabled: true, counts, linked: linked.size, unlinked: Math.max(0, linkable - linked.size) });
    };
    for (const b of backups) {
        one(b.id, b.name, 'backup', 'backup_source_id = ? AND backup_source_id != primary_source_id', [b.id]);
        out[out.length - 1]!.enabled = Boolean(b.enabled);
        out[out.length - 1]!.priority = b.priority ?? null;
    }
    for (const p of primaries) one(p.id, p.name, 'sibling', 'backup_source_id = ? AND primary_source_id = ?', [p.id, p.id]);
    return { channels: channels.length, linkable, providers: out };
}
