/**
 * D-101 (Mark, 25 Dec 2026): a game's home broadcast comes first where its picture is HD or better: the channel of the country
 * its competition is played in (Sky Sports for the Premier League, not NBC). A channel whose country is not known, and a
 * competition with no one home, change nothing: the choice is then as it was before.
 */
import { regionOf } from './channelMatch.mts';
import { qualityRank } from './channelQuality.mts';
import { usualHours } from './sportCatalog.mts';
import * as sportsFixtures from './sportsFixtures.mts';

/** Only competitions with one home whose own broadcasts are in English. Not the NHL (two countries), a tour, a grand prix or an international. */
const HOMES: Record<string, string[]> = {
    UK: ['EPL', 'Championship', 'FA Cup', 'League Cup', 'Scottish Premiership', 'WSL', 'Premiership Rugby', 'The Hundred'],
    US: ['NFL', 'NBA', 'WNBA', 'MLB', 'MLS', 'NASCAR', 'IndyCar'],
    AU: ['AFL', 'AFLW', 'NRL', 'NRLW', 'NBL', 'A-League', 'A-League Women', 'Super Netball', 'Supercars', 'BBL', 'WBBL', 'Sheffield Shield', 'One-Day Cup', 'WNCL'],
    ZA: ['SA20']
};
const HOME_OF = new Map(Object.entries(HOMES).flatMap(([country, leagues]) => leagues.map(l => [l, country] as [string, string])));
/** Played all over Europe: at home in the UK for a British club's games only. */
const EUROPE = ['Champions League', 'Europa League', 'Conference League'];
const BRITISH = ['EPL', 'Championship', 'Scottish Premiership'];

const plain = (s: unknown): string => ` ${String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
const CLUBS_MS = 10 * 60e3;
let clubs: { at: number; names: string[] } | null = null;
/** The British clubs' names, from the stored rosters (none stored: none known). */
function britishClubs(): string[] {
    if (clubs && Math.abs(Date.now() - clubs.at) < CLUBS_MS) return clubs.names;
    const names = new Set<string>();
    for (const league of BRITISH) {
        try { for (const t of sportsFixtures.teamsOf(league)) for (const n of [t.displayName, t.shortDisplayName]) if (plain(n).length > 5) names.add(plain(n)); }
        catch (e) { /* no rosters here (a sandbox) */ }
    }
    if (names.size) clubs = { at: Date.now(), names: [...names] }; // not read yet: asked again
    return [...names];
}

/** The country a game is at home in, or null. `names`: its title, its sides. */
export function homeOf(league: string | null | undefined, names: unknown[]): string | null {
    if (!league) return null;
    if (!EUROPE.includes(league)) return HOME_OF.get(league) ?? null;
    const said = names.map(plain);
    return britishClubs().some(club => said.some(s => s.includes(club))) ? 'UK' : null;
}

/** What is read of a channel. `region`: regionOf's answer, null when nothing says. */
export interface Broadcaster { region?: string | null; quality?: string | null; measured?: { label: string } | null | undefined; health?: string | null }
/**
 * The country a channel counts as a home broadcast for: null when it is not known, when the picture is below HD (as
 * measured, else by its name; a name that says nothing is nearly always HD) or when it has lately failed or been blank.
 */
export function countsFor(ch: Broadcaster): string | null {
    if ((ch.measured ? ch.measured.label : ch.quality) === 'SD' || ch.health === 'flaky' || ch.health === 'blank') return null;
    return ch.region ?? null;
}

/** A copy listed this long after the first is another showing (a delayed one, a repeat), not the game's own broadcast. */
const LATER_MS = 45 * 60e3;
/**
 * A guide event's channels, best first already, its home broadcasts before the rest. `airing`: a channel's own. The guide says nothing of
 * the game's start, so a home copy counts if it begins with the others and runs past the middle of the longest of them (not a build-up alone),
 * a block for no longer than a game.
 */
export function homeFirst<C extends Broadcaster>(league: string | null | undefined, names: unknown[], channels: C[], airing: (ch: C) => { start: number; end: number }): C[] {
    const home = homeOf(league, names), others = home ? channels.filter(ch => countsFor(ch) !== home).map(airing) : [];
    if (!others.length || others.length === channels.length) return channels;
    const latest = Math.min(...channels.map(ch => airing(ch).start)) + LATER_MS;
    const longest = others.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a)), middle = longest.start + Math.min(longest.end - longest.start, playHours({ league: league! }) * 3600e3) / 2;
    const first = (ch: C): boolean => countsFor(ch) === home && airing(ch).start <= latest && airing(ch).end >= middle;
    return [...channels.filter(first), ...channels.filter(ch => !first(ch))];
}

/** A game as its official fixture has it. */
export interface Played { league: string | null; start: number; format?: string | null | undefined; title?: string | null | undefined; competitors?: { name?: string | null | undefined; aliases?: string[] | undefined }[] | null | undefined }
export const playHours = (g: Pick<Played, 'league' | 'format'>): number => Math.min(usualHours(g.league ?? '', g.format), 8);
/**
 * Whether an airing shows the game itself, live: on from its start (a build-up before it is part of the broadcast, so its start
 * alone, which chose NBC over Sky Sports, says nothing) for most of the time it takes. So a repeat, a round-up or a listing of the
 * build-up alone never takes the place of a live showing. The one test of it for recording and for watching.
 */
export const showsGame = (g: Played, a: { start: number; end: number }): boolean =>
    a.start <= g.start + 15 * 60e3 && a.end >= g.start + playHours(g) * 0.75 * 3600e3;
/** The country a fixture is at home in, or null. */
export const homeOfGame = (g: Played): string | null => homeOf(g.league, [g.title, ...(g.competitors || []).flatMap(c => [c?.name, ...(c?.aliases || [])])]);

interface Offered { sourceId: unknown; id: unknown; stableId?: string | null | undefined; start?: number | null | undefined; end?: number | null | undefined; guideEnd?: number | undefined; overrun?: boolean | undefined }
const keyOf = (ch: Offered): string => `${ch.sourceId}:${ch.stableId || ch.id}`;
let read: { events: { channels: (Broadcaster & Offered)[] }[]; byKey: Map<string, Broadcaster> | null } = { events: [], byKey: null };
/** The guide events the cards and pages are made from: their channels' countries are read here, as none is sent to a client. */
export function remember(events: { channels: (Broadcaster & Offered)[] }[]): void { read = { events, byKey: null }; }
/**
 * A fixture's channels as a card or a page offers them (the first is what Watch plays and Record opens on), with its home broadcasts
 * first, by the rule recordings follow (showsGame). Its listings may be several guide events, each ordered on its own. While one has
 * it, those on air go before those still to begin, so there is something to watch; an overrunning broadcast is still on air
 * (`listedTo`: its end in the guide).
 */
export function forGame<C extends Offered>(g: Played, channels: C[], now: number, listedTo: (ch: C) => number | null | undefined = ch => ch.guideEnd ?? ch.end): C[] {
    const home = channels.length > 1 ? homeOfGame(g) : null;
    if (!home) return channels;
    const byKey = read.byKey ??= new Map(read.events.flatMap(e => e.channels.map(ch => [keyOf(ch), ch] as const)));
    const all = channels.map(ch => {
        const start = ch.start ?? g.start, end = ch.end ?? Infinity, known = byKey.get(keyOf(ch));
        return { ch, home: Boolean(known) && countsFor(known!) === home, ended: end <= now, on: start <= now && now < end, shows: showsGame(g, { start, end: listedTo(ch) ?? Infinity }) };
    });
    if (!all.some(a => a.home)) return channels;
    const some = all.some(a => a.on && (a.shows || !a.home)), any = all.some(a => a.shows && !a.ended);
    const buildUp = !some && all.some(a => a.on && !a.ch.overrun);
    const place = (a: typeof all[number]): number => {
        if (a.ended) return 5;
        if (a.home && !a.shows) return any && (some || !a.on || a.ch.overrun) ? 4 : 1; // a build-up or a repeat: first only as all there is to watch now
        if ((some || buildUp) && !a.on) return a.home ? 2 : 3;
        return a.home ? 0 : 1;
    };
    return all.sort((a, b) => place(a) - place(b)).map(a => a.ch);
}

// a channel in another language than its country's own: words that may be run together in a guide id ("FoxDeportes.us"), and those that must stand alone
const OTHER_LANGUAGE = /deportes|telemundo|universo|univision|unimas|galavision|estrellatv|aztecaamerica|telexitos|tudn|espanol|spanish|francais|bbcalba/;
const OTHER_LANGUAGE_WORD = / (sap|azteca|latin|latino|latina|rds ?[12]?|tva sports|french|s4c) /;
/** Whether a channel's name or guide id says it is not in its country's own language (FOX Deportes is no home broadcast of the NFL). */
export function otherLanguage(name: string, tvgId: string | null | undefined): boolean {
    return [name, tvgId].some(s => {
        if (!s) return false;
        const said = plain(s);
        return OTHER_LANGUAGE.test(said.replace(/ /g, '')) || OTHER_LANGUAGE_WORD.test(said) || /[([](esp?|spa)[)\]]|ñ($|[^\p{L}])/iu.test(s.normalize('NFC'));
    });
}

/** A channel's country from its name or guide id, else from its groups where they agree (providers file one channel under several countries). */
export function regionFrom(name: string, tvgId: string | null | undefined, groups: (string | null | undefined)[]): string | null {
    const own = regionOf({ name, tvgId });
    if (own) return own;
    const said = new Set(groups.map(group => regionOf({ group })).filter(Boolean));
    return said.size === 1 ? [...said][0]! : null;
}

// #348: a channel PigTV has measured ranks by what it measured, not by its name's tag ("Sportsnet Event 4K" measured
// at 1080p is FHD here); an unmeasured one keeps the name rule. Only the order: C-I's `quality` stays the name's.
const MEASURED_QUALITY: Record<string, string> = { '4K': 'UHD', '1080': 'FHD', '720': 'HD', SD: 'SD' };
/** A channel's picture, best first (channelQuality.qualityRank). */
export const pictureRank = (ch: Broadcaster): number => qualityRank((ch.measured && MEASURED_QUALITY[ch.measured.label]) || ch.quality);
