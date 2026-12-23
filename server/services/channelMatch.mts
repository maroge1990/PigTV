/**
 * What makes two channels the same: the pure rules of the channel linker (channelLinks.mts) and of the copies (channelCopies.mts).
 * Nothing here reads the database.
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
 */
import * as channelQuality from './channelQuality.mts';

const { qualityLabel } = channelQuality;

/** How a candidate matched, strongest first (METHOD_ORDER). */
type Method = 'raw-name' | 'raw-epg' | 'exact' | 'number' | 'name';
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

/**
 * A name without its region prefix, quality tags and punctuation, every other word kept (a city, a state, what is in brackets),
 * in any script: two names of one stream that differ only in how they are written.
 */
export function plainName(name: unknown): string {
    let s = fold(name);
    for (let i = 0; i < 2; i++) {
        const m = PREFIX.exec(s);
        if (!m || !country(m[1])) break;
        s = s.slice(m[0].length);
    }
    return s.replace(/\+/g, ' plus ').split(/[^\p{L}\p{N}]+/u).filter(t => t && !QUALITY_WORD.test(t)).join(' ');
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
export const SMALL_CAPS: Readonly<Record<string, string>> = { 'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h', 'ɪ': 'i', 'ᴊ': 'j',
    'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm', 'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p', 'ꞯ': 'q', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v',
    'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z' };
export const SMALL_CAPS_RE = new RegExp(`[${Object.keys(SMALL_CAPS).join('')}]`, 'g');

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
export const rawFeed = (raw: RawRow | null | undefined): string | null => (raw && raw.name && !isEventSlot({ name: channelPart(raw.name), group: raw.category }) ? rawVariant(raw.name) : null);

/** Two channels the providers' own names put on different feeds. An unknown one (null) never differs. */
export const feedsDiffer = (a: string | null, b: string | null): boolean => a !== null && b !== null && a !== b;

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
