/**
 * What a sport programme IS, and which programmes are the same game (0150, contract C-I).
 *
 * Pure functions, no database: services/sportsEvents.mts recognises a programme as sport
 * (keyword, EPG category, sport channel), then asks this module
 *   - its canonical league (a small alias table: F1 = Formula 1 = Formula One = FIA F1;
 *     AFL and AFLW stay apart; see LEAGUES),
 *   - its kind: "event" | "replay" | "show" | "placeholder" (classifyKind), and
 *   - its event key (teams, session, location), so that differently-worded listings of one
 *     game at overlapping times merge into one item (mergeAirings).
 *
 * Precedence: placeholder > highlights (show) > replay of an identifiable game > show words >
 * a replay signal with no identifiable game (placeholder: a 24/7 replay channel) > event
 * (a match-up or a session) > what EPG categories say > "only matched a keyword" (show).
 *
 * 0152: an event that names a game is then checked across its airings (resolveLive): the
 * guide's flags, the first airing within 36 h, a "Live" title and the league's local live
 * hours (LIVE_HOURS) can make it a replay.
 */
import crypto from 'crypto';
import { foldText } from './textFold.mts';
import * as sportCatalog from './sportCatalog.mts';

// ---- types ------------------------------------------------------------------------

export type Kind = 'event' | 'replay' | 'show' | 'placeholder';
/** How a programme was recognised as sport (sportsEvents.classify). */
export type Rule = 'keyword' | 'category' | 'sportChannel';
/** One side of a match-up, as parseSide reads it. */
export interface Side { tokens: string[]; abbr: boolean; mask: number; name: string; squad: string }
export type Pair = [Side, Side];
export interface Session { id: string; label: string }
/** A date a title mentions; month is 0-11. */
export interface DateMention { year: number | null; month: number; day: number }
export interface ParsedTitle {
    norm: string; teams: Pair | null; session: Session | null; location: string[]; core: string[];
    broadcast: boolean; endsColon: boolean;
    placeholderWord: string | null; highlightsWord: string | null; replayWord: string | null; showWord: string | null;
    live: boolean; dates: DateMention[]; years: number[];
}
export interface League { name: string; aliases: string[]; re: RegExp; not: RegExp | null }
export interface KindVerdict { kind: Kind; why: string; generic?: boolean }
export interface KindInput {
    title: string; channelName?: string; start?: number; categories?: string[]; rule?: Rule; loop?: boolean;
    parsed?: ParsedTitle; chTokens?: Set<string>;
}
export interface Programme { channel_id: string; title: string; start_time: number; end_time: number }
export interface LiveHours { tz: string; from: string; to: string }
/** One programme on one channel, as resolveLive and mergeAirings read it. */
export interface Airing {
    title: string; start: number; end: number; league: string;
    kind: Kind; why: string; parsed: ParsedTitle;
    order?: number; rule?: Rule; generic?: boolean; flags?: number;
    channel?: { name?: string };
    /** Live by the guide's flag alone while ESPN lists no game of its competition at all (FixtureVerdict.unlisted). */
    unlisted?: boolean;
    /** One-day cricket going on the next day, its reserve day (FixtureVerdict.resumed). */
    resumed?: boolean;
}
/** An ESPN game or session (services/sportsFixtures.mts's snapshot); a team is each of its names, parsed. */
export interface Fixture {
    start: number; end?: number | null; teamsAliases?: Side[][] | null; session?: Session | null; location?: string[];
    /** When the game was seen to be over (null or absent: not known to be). */
    over?: number | null;
    /** Cricket: played over several days (a Test, first-class); absent when the feed gives no format. */
    days?: boolean;
    /** Cricket: the most hours after its start it can still be on (sportCatalog.MATCH_HOURS). */
    hours?: number;
    /** ESPN's ids of the two teams, in teamsAliases' order. */
    teamIds?: (string | null)[];
    /** ESPN has not set its time (`start` is about when). */
    unset?: boolean;
}
export interface LeagueFixtures {
    fixtures?: Fixture[]; teamsAliases?: Side[][];
    /** ESPN's id of each team of teamsAliases. */
    teamIds?: (string | null)[];
    coverage?: { from: number; to: number; at: number | null } | null;
}
export type FixturesByLeague = ReadonlyMap<string, LeagueFixtures>;
export interface FixtureVerdict { live: boolean; why: string; absence?: boolean; unlisted?: boolean; resumed?: boolean }
/** Airings of one game, as mergeAirings groups them; `title`, `aliases` and `key` are set by finishItem. */
export interface MergedItem<A extends Airing = Airing> {
    kind: Kind; why: string; league: string; start: number; end: number; airings: A[];
    type: 'matchup' | 'session' | 'title';
    pairs?: Pair[]; session?: Session | null; location?: string[]; squad?: string;
    title: string; aliases: string[]; key: string;
}
interface ClubWords { all: string[]; own: string[]; squad: string }
/** resolveLive's group of airings of one game. */
interface Group<A> { league: string; teams: Pair[]; session: Session | null; location: string[]; list: A[] }
type LeagueRow = [name: string, aliases: string[], not?: RegExp];
type SessionRow = [re: RegExp, id: (m: RegExpExecArray) => string, label: (m: RegExpExecArray) => string];

// ---- text helpers -----------------------------------------------------------------

/** Lower case, apostrophes dropped, every other run of non-letters/digits a single space. */
function normText(s: unknown): string {
    return String(s || '').toLowerCase()
        .replace(/['’‘`]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}
// #222: letters a guide spells plainly and ESPN with marks ("Bodo/Glimt" ~ "Bodø/Glimt", "Malmo" ~ "Malmö"). Team
// names only (parseSide): normText itself is unchanged, since session keys are hashed from it.
const words = (list: string[]) => new RegExp(`(?:^| )(?:${list.join('|')})(?= |$)`);

// ---- leagues ------------------------------------------------------------------------

// [canonical name, aliases as normText() spells them]. Most specific first: AFLW is looked for
// before AFL ("Women's AFL" contains "AFL"), NRLW before NRL.
// 0400 (Codex round 1, medium): a title that names another sport is never football's internationals ("ICC Women's Cricket
// World Cup Qualifier", "Rugby League World Cup qualifier").
const OTHER_SPORT_RE = /(?:^| )(?:cricket|icc|t20i?|odi|rugby|league world cup|hockey|netball|basketball|fiba)(?= |$)/;
const LEAGUES: League[] = ([
    ['F1', ['f1', 'formula 1', 'formula one', 'formula1', 'fia f1']],
    ['AFLW', ['aflw', 'womens afl', 'afl womens', 'afl women', 'afl w']],
    ['AFL', ['afl']],
    ['NRLW', ['nrlw', 'womens nrl', 'nrl womens']],
    ['NRL', ['nrl']],
    ['WNBA', ['wnba']],
    // the NBA's development league is a competition of its own, never the NBA
    ['NBA G League', ['nba g league', 'nba gleague', 'g league']],
    ['NBA', ['nba']],
    ['NFL', ['nfl']],
    ['MLB', ['mlb']],
    ['NHL', ['nhl']],
    ['MLS', ['mls']],
    // 0185: guides say plain "Premier League". 0186: it is the English one only when no other
    // word names whose it is: any word straight before it that is not on the short list below
    // ("Canadian Premier League Soccer", "Scottish Premier League") makes it someone else's, as
    // does another sport after it (third element: a title this matches is not this league).
    ['IPL', ['ipl', 'indian premier league']],
    ['EPL', ['epl', 'english premier league', 'premier league'],
        /(?:^| )(?!(?:english|england|epl|live|the|new|football|soccer|sports?|uk|hd|fhd|uhd|4k|sky|bt|tnt|nbc|usa|peacock|optus|stan|bein|on|of|in) )[^ ]+ premier league(?= |$)|premier league (?:darts|cricket|kabaddi|snooker|2|cup)(?= |$)/],
    ['La Liga', ['la liga', 'laliga']],
    ['Bundesliga', ['bundesliga']],
    ['Serie A', ['serie a']],
    ['Ligue 1', ['ligue 1']],
    ['FA Cup', ['fa cup']],
    // #195 (D-41): the curated football competitions. The women's ones before their men's namesakes ("A-League Women"
    // contains "A-League"); the Conference League before the Europa League's spellings.
    ['League Cup', ['league cup', 'efl cup', 'carabao cup']],
    ['Scottish Premiership', ['scottish premiership', 'spfl', 'spfl premiership', 'cinch premiership', 'william hill premiership']],
    ['Eredivisie', ['eredivisie']],
    ['WSL', ['wsl', 'womens super league', 'barclays wsl', 'barclays womens super league', 'fa wsl']],
    // 504 S6: TNT Sports writes "Live UCoL: <home> v <away>".
    ['Conference League', ['conference league', 'europa conference league', 'uefa conference league', 'uecl', 'ucol']],
    ['Champions League', ['champions league', 'uefa champions league', 'ucl'],
        // other confederations' and other sports' competitions of the same name
        /(?:^| )(?:caf|afc|ofc|concacaf|handball|hockey|volleyball|basketball|futsal)(?: [^ ]+)? champions league(?= |$)/],
    ['Europa League', ['europa league', 'uefa europa league', 'uel']],
    // Groups (D-41): every national-team competition, women's first. Never the bare "world cup" (cricket and rugby
    // have theirs), nor bare "friendly".
    ["Women's Internationals", ['womens internationals', 'fifa womens world cup', 'womens world cup qualifier', 'womens world cup qualifiers',
        'womens international friendly', 'womens nations league', 'uefa womens nations league', 'womens euro', 'uefa womens euro',
        'womens asian cup', 'afc womens asian cup', 'matildas'], OTHER_SPORT_RE],
    ['Internationals', ['internationals', 'fifa world cup', 'world cup qualifier', 'world cup qualifiers', 'world cup qualifying',
        'international friendly', 'uefa nations league', 'nations league', 'euro qualifier', 'euro qualifiers', 'uefa euro',
        'asian cup', 'afc asian cup', 'copa america', 'africa cup of nations', 'afcon', 'gold cup', 'concacaf gold cup', 'socceroos'], OTHER_SPORT_RE],
    // #197 (D-41): tennis and golf, each major under its majors league only. Never the bare "US Open" or "Australian Open"
    // (golf has both), nor a football club's "Wimbledon"; "The Masters" is also snooker's.
    ['Grand Slams', ['grand slam', 'grand slams', 'australian open', 'roland garros', 'french open', 'wimbledon', 'us open tennis'],
        /(?:^| )(?:golf|afc|fc|football|soccer|league)(?= |$)/],
    ['ATP Tour', ['atp', 'atp tour', 'atp tennis', 'atp finals', 'nitto atp finals']],
    ['WTA Tour', ['wta', 'wta tour', 'wta tennis', 'wta finals']],
    ['Majors', ['the masters', 'masters tournament', 'us masters', 'pga championship', 'us open golf', 'the open championship', 'open championship',
        'british open'], /(?:^| )(?:australian|senior|seniors|womens|kpmg|lpga|tennis|atp|wta|snooker|darts|squash)(?= |$)/],
    ['LPGA', ['lpga', 'lpga tour']],
    ['PGA Tour', ['pga tour']],
    ['DP World Tour', ['dp world tour', 'european tour', 'dpwt']],
    ['LIV', ['liv golf']],
    ['UFC', ['ufc']],
    ['MotoGP', ['motogp', 'moto gp']],
    ['NASCAR', ['nascar', 'nascar cup', 'nascar cup series']],
    ['IndyCar', ['indycar']],
    ['Supercars', ['supercars', 'repco supercars', 'supercars championship']],
    ['Super Netball', ['super netball', 'suncorp super netball', 'ssn']],
    // #195 (D-41): the women's Big Bash before the men's ("Women's Big Bash" contains "Big Bash").
    ['WBBL', ['wbbl', 'womens big bash', 'womens big bash league', 'weber wbbl']],
    ['BBL', ['bbl', 'big bash']],
    ['SA20', ['sa20', 'betway sa20']],
    ['The Hundred', ['the hundred', 'hundred mens', 'the hundred mens']],
    ['Sheffield Shield', ['sheffield shield', 'marsh sheffield shield']],
    ['One-Day Cup', ['one day cup', 'marsh one day cup']],
    ['WNCL', ['wncl', 'womens national cricket league']],
    // #230: every cricket match no listed league or International group owns (ESPN's daily list); only its own names.
    ['Other cricket', ['other cricket', 'all other cricket']],
    ['NBL', ['nbl']],
    ['Super Rugby', ['super rugby']],
    // #195 (D-41): the curated rugby union competitions. Never the bare "premiership" (AFL broadcasts say it).
    ['Rugby World Cup', ['rugby world cup', 'rwc']],
    ['Rugby Championship', ['rugby championship', 'the rugby championship']],
    ['Six Nations', ['six nations', 'guinness six nations', '6 nations']],
    ['Premiership Rugby', ['premiership rugby', 'gallagher premiership', 'gallagher prem', 'gallagher premiership rugby']],
    ['Top 14', ['top 14', 'top14']],
    ['Champions Cup', ['champions cup', 'investec champions cup', 'european rugby champions cup', 'heineken champions cup']],
    // 0161: international cricket (Tests, ODIs, T20Is) has no fixed competition name the way
    // IPL/BBL do, so it is caught by the sport itself, most specific spellings first - never the
    // bare word "test" on its own (far too common outside cricket: "screen test", "field test").
    // "Australia v India - 1st Test" needs none of these: its match-up ("Australia v India")
    // already parses without a keyword at all (parseMatchup); this is what gives it a LEAGUE, so
    // sportsFixtures.mts's international-cricket fixtures (services/sportsFixtures.mts) apply.
    ["Women's Cricket", ['womens cricket', 'womens test', 'womens odi', 'womens t20i', 'womens t20 international', 'womens ashes',
        'womens t20 world cup', 'womens cricket world cup', 'icc womens t20 world cup', 'icc womens cricket world cup']],
    ['Cricket', ['test cricket', 'twenty20 international', 't20i', 'odi cricket', 'one day international', 'the ashes', 'cricket']],
    // 0152: leagues the live-hours table (LIVE_HOURS) names
    ['Championship', ['efl championship', 'sky bet championship']],
    ['A-League Women', ['a league women', 'a leagues women', 'aleague women', 'liberty a league', 'alw']],
    ['A-League', ['a league', 'aleague', 'a leagues', 'a league men']]
] as LeagueRow[]).map(([name, aliases, not]) => ({ name, aliases, re: words(aliases), not: not || null }));
// 1.6.1 (#377, A8): the leagues whose every game is a women's side's, though ESPN names its teams as the clubs ("Arsenal")
const WOMENS_LEAGUES = new Set(['WSL', 'A-League Women', "Women's Internationals", 'AFLW', 'NRLW', 'WNBA', 'WBBL', 'WNCL', "Women's Cricket"]);
const ALL_ALIASES_RE =new RegExp(`(?:^| )(?:${LEAGUES.flatMap(l => l.aliases).sort((a, b) => b.length - a.length).join('|')})(?= |$)`, 'g');
const MOTOR = new Set(['F1', 'MotoGP', 'NASCAR', 'IndyCar', 'Supercars']);

/** The canonical league a followed keyword names ("Formula 1" -> "F1"), or null. */
function canonicalLeague(keyword: unknown): string | null {
    const k = normText(keyword);
    for (const l of LEAGUES) if (l.aliases.includes(k) || normText(l.name) === k) return l.name;
    return null;
}

/**
 * 0185: a followed team is written "League: Team" ("NFL: Arizona Cardinals"), the league in any
 * spelling the server knows. -> { league (canonical), team } | null for any other keyword.
 */
function teamFollow(keyword: unknown): { league: string; team: string } | null {
    const m = /^([^:]{1,30}):\s*(\S.*)$/.exec(String(keyword || '').trim());
    if (!m) return null;
    const league = canonicalLeague(m[1]);
    return league ? { league, team: m[2]!.trim() } : null;
}

/** The canonical league a title (or category) mentions, most specific first, or null. */
function detectLeague(text: unknown): string | null {
    const t = normText(text);
    if (!t) return null;
    const format = /^\s*(w\s+)?(?:test|odi|t20i?)(?:\s+(?:mini|classic))?\s*:/i.exec(String(text));
    if (format && parseMatchup(text)) return format[1] || /(?:^| )wom[ae]ns?(?= |$)/.test(t) ? "Women's Cricket" : 'Cricket';
    // An "ODI" anywhere in a match-up's title is cricket (TNT Sports: "Live 3rd ODI: Australia v England", "Australia v
    // England - 3rd ODI"); no other sport plays one-day internationals. A bare "Test" stays out: rugby has Tests too.
    if (/\bodis?\b/.test(t) && parseMatchup(text)) return /\bwom[ae]ns?\b/.test(t) ? "Women's Cricket" : 'Cricket';
    for (const l of LEAGUES) if (l.re.test(t) && !(l.not && l.not.test(t))) {
        // "Women's One-Day International Cricket - South Africa vs. India": the women's group, however the format is spelt
        return l.name === 'Cricket' && /(?:^| )wom[ae]ns?(?= |$)/.test(t) ? "Women's Cricket" : l.name;
    }
    return null;
}

/** #594: every competition a text names ("Arsenal TV: EPL / WSL" names two). */
function leaguesNamed(text: unknown): string[] {
    const t = normText(text);
    return LEAGUES.filter(l => l.re.test(t) && !l.not?.test(t)).map(l => l.name);
}

// ---- word lists (normText spelling) ---------------------------------------------------

const PLACEHOLDER_RE = words(['no events?', 'no games?', 'off air', 'event ends', 'events? ended', 'coming up', 'stay tuned',
    'no stream(?:ing)?', 'channel guide', '24 7']);
// Opus review of #296: other languages' words too (French, Spanish, Portuguese), with and without their accents.
const HIGHLIGHTS_RE = words(['highlights?', 'hls', 'hlts', 'bitesize', 'plays of', 'faits saillants', 'r[eé]sum[eé]', 'resumen',
    'melhores momentos']);
const REPLAY_RE = words(['replays?', 're ?airs?', 're ?airing', 'classics?', 'throwback', 'playback', 'mini', 'condensed',
    'rerun', 'repeat', 'encore', 'full game', 'full match', 'full race', 'rewind', 'rediffusion', 'en diff[eé]r[eé]', 'reprise',
    'repetici[oó]n']);
const SHOW_RE = words(['world series in [0-9]+', 'tonight', 'daily', 'report', 'blitz', 'gameday', 'game ?day', 'films?', 'presents', 'network',
    'fantasy', 'total access', 'pro', '360', 'bounce', 'action', 'today', 'documentar[a-z]*', 'draft', 'plays of', 'explained',
    'academy', 'notebook', 'pre ?game', 'post ?game', 'pre ?show', 'post ?show', 'pre ?race', 'post ?race', 'pre qualifying',
    'previews?', 'review', 'magazine', 'show', 'project', 'talk', 'podcast', 'news', 'best of', 'analysis', 'countdown',
    'test wrap', 'daily wrap', 'keepin it cricket', 'fox box']);
const LIVE_RE = words(['live']);

// EPG categories that say "not an event" (used only when the title has no match-up or session).
const CATEGORY_SHOW_RE = words(['news', 'magazines?', 'previews?', 'talk', 'highlights?', 'documentar[a-z]*']);
/** Opus review of #296: a replay or highlights word in text spelt as normText spells it (accents optional). */
const replayOrHighlights = (norm: string) => REPLAY_RE.test(norm) || HIGHLIGHTS_RE.test(norm);
const CATEGORY_REPLAY_RE = words(['replays?', 'classics?', 'repeat']);

// Tokens that carry no meaning of their own once league and channel are gone.
const FILLER = new Set(['ppv', 'pass', 'ch', 'channel', 'exclusive', 'hd', 'uhd', 'fhd', 'sd', '4k', '8k', 'hdr', 'us', 'usa',
    'uk', 'au', 'ca', 'nz', 'tv', 'feed', 'backup', 'alt', 'vip', 'the', 'stream', 'streaming', 'start', 'stop', 'am', 'pm']);
// ...and those a plain broadcast title is made of ("AFL Premiership Football", "NFL Football").
const BROADCAST = new Set(['football', 'premiership', 'league', 'soccer', 'basketball', 'rugby', 'match', 'game', 'games',
    'baseball', 'series', 'postseason', 'coverage', 'womens', 'women', 'mens', 'grand', 'prix', 'racing', 'motor', 'sport', 'sports', 'championship',
    'world', 'fia', 'season', 'regular', 'on', 'of']);
// Words that are never part of a grand prix location.
const LOCATION_STOP = new Set([...BROADCAST, ...FILLER, 'live', 'gp', 'practice', 'free', 'qualifying', 'sprint', 'shootout', 'race',
    'final', 'finals', 'semi', 'preliminary', 'elimination', 'the', 'round', 'rd', 'week', 'wk', 'day', 'session', 'formula',
    'one', 'at', 'from', 'in', 'and', 'all', 'star']);

// ---- sessions ----------------------------------------------------------------------------

// First match wins, most specific first. [pattern, id (m => string), label (m => string)]
const SESSIONS: SessionRow[] = [
    [/(?:^| )sprint (?:qualifying|shootout)(?= |$)/, () => 'sprint qualifying', () => 'Sprint Qualifying'],
    [/(?:^| )qualifying final(?: ([1-4]))?(?= |$)/, m => `qualifying final${m[1] ? ` ${m[1]}` : ''}`, m => `Qualifying Final${m[1] ? ` ${m[1]}` : ''}`],
    [/(?:^| )qf ?([1-4])(?= |$)/, m => `qualifying final ${m[1]}`, m => `Qualifying Final ${m[1]}`],
    [/(?:^| )elimination final(?: ([1-4]))?(?= |$)/, m => `elimination final${m[1] ? ` ${m[1]}` : ''}`, m => `Elimination Final${m[1] ? ` ${m[1]}` : ''}`],
    [/(?:^| )ef ?([1-4])(?= |$)/, m => `elimination final ${m[1]}`, m => `Elimination Final ${m[1]}`],
    [/(?:^| )semi ?finals?(?: ([1-4]))?(?= |$)/, m => `semi final${m[1] ? ` ${m[1]}` : ''}`, m => `Semi Final${m[1] ? ` ${m[1]}` : ''}`],
    [/(?:^| )sf ?([1-4])(?= |$)/, m => `semi final ${m[1]}`, m => `Semi Final ${m[1]}`],
    [/(?:^| )preliminary final(?: ([1-4]))?(?= |$)/, m => `preliminary final${m[1] ? ` ${m[1]}` : ''}`, m => `Preliminary Final${m[1] ? ` ${m[1]}` : ''}`],
    [/(?:^| )pf ?([1-4])(?= |$)/, m => `preliminary final ${m[1]}`, m => `Preliminary Final ${m[1]}`],
    [/(?:^| )grand final(?= |$)/, () => 'grand final', () => 'Grand Final'],
    [/(?:^| )all star game(?= |$)/, () => 'all star game', () => 'All-Star Game'],
    [/(?:^| )(?:free )?practice ([1-3])(?= |$)/, m => `practice ${m[1]}`, m => `Practice ${m[1]}`],
    [/(?:^| )fp ?([1-3])(?= |$)/, m => `practice ${m[1]}`, m => `Practice ${m[1]}`],
    [/(?:^| )qualifying(?= |$)/, () => 'qualifying', () => 'Qualifying'],
    [/(?:^| )sprint(?: race)?(?= |$)/, () => 'sprint', () => 'Sprint'],
    [/(?:^| )race(?= |$)/, () => 'race', () => 'Race'],
    [/(?:^| )(?:free )?practice(?= |$)/, () => 'practice', () => 'Practice'],
    [/(?:^| )(?:grand prix|gp)(?= |$)/, () => 'race', () => 'Race'],
    [/(?:^| )finals?(?= |$)/, () => 'final', () => 'Final']
];

/** { id, label } of the session a title names ("Practice 3", "Qualifying", "Preliminary Final 2"), or null. */
function parseSession(norm: string): Session | null {
    for (const [re, id, label] of SESSIONS) {
        const m = re.exec(norm);
        if (m) return { id: id(m), label: label(m) };
    }
    return null;
}

// ---- match-ups --------------------------------------------------------------------------

const SEPARATOR_RE = /^(.+?)\s+(?:v|v\.|vs|vs\.|versus|at|@|x|c\.)\s+(.+)$/i;
const SIDE_DROP_RE = /^(?:live|hd|uhd|fhd|4k|8k|hls|hlts|highlights?|(?:pf|qf|sf|ef|gf)\d?|(?:19|20)\d\d|r\d{1,2}|rd\d{1,2}|wk\d{1,2})$/i;
const LEAGUE_TOKENS = new Set(LEAGUES.flatMap(l => l.aliases).filter(a => !a.includes(' ')));

/** One side of a match-up: its tokens (for matching) and its name (for display), or null if it isn't team-like. */
function parseSide(raw: string): Side | null {
    let parts = raw.replace(/[()[\]{}]/g, ' ').split(/\s+/).map(p => p.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.]+$/gu, '')).filter(Boolean);
    // Codex 504 round 1 (high): a women's, youth or reserve squad's word is read before "Womens" and league words are
    // dropped, so the looser club-name rule (clubNameMatch) can still tell the squads apart
    const squad = squadOf(parts.flatMap(p => normText(foldText(p)).split(' ')));
    const kept: string[] = [];
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i]!;
        const low = normText(p);
        if (!low || SIDE_DROP_RE.test(p) || LEAGUE_TOKENS.has(low) || low === 'womens' || low === 'fc' || low === 'the') continue;
        if (/^(?:round|rd|week|wk|game)$/i.test(p) && /^\d{1,2}$/.test(parts[i + 1] || '')) { i++; continue; }
        kept.push(p);
    }
    parts = kept;
    if (parts.length < 1 || parts.length > 5) return null;
    // #222: a slash joins one club's name ("Bodø/Glimt"); its halves are words of it.
    if (!parts.every(p => /^[\p{L}\p{N}.&'’/-]+$/u.test(p)) || !parts.some(p => /\p{L}/u.test(p))) return null;
    const tokens = parts.flatMap(p => normText(foldText(p)).split(' ')).filter(Boolean);
    const abbr = parts.length === 1 && /^[A-Z]{2,4}$/.test(parts[0]!);
    // The first letters of its words as bits: teamMatch() needs one side's within the other's.
    const mask = tokens.reduce((m, t) => m | (1 << (t.charCodeAt(0) % 31)), 0);
    return { tokens, abbr, mask, name: parts.join(' '), squad };
}

/**
 * The squad a whole title names (Codex 504 round 2: words of two letters or more, never "Serie B"; a bracketed "[W]" /
 * "(W)" is the women's): "women", "u21", "reserves"…, or "" for none. 1.6.1 (#377, A8 Codex fix check): shared with
 * mergeAirings, which reads it for a listing with no match-up too ("AFL: Grand Final [W]").
 */
function titleSquad(title: unknown): string {
    return squadOf(normText(foldText(String(title || ''))).split(' ').filter(w => w.length > 1 && w !== 'ii')
        .concat(/[[(]\s*w\s*[\])]/i.test(String(title || '')) ? ['women'] : []));
}

/** [sideA, sideB] of the first segment that reads "A v B" (v, vs, vs., at, @, x), or null. */
function parseMatchup(title: unknown): Pair | null {
    const cleaned = String(title || '')
        .replace(/\[[^\]]*\]/g, ' ')
        // 1.6.1 (#377, A9 Codex round 1): a fullwidth slash ("2026／27") is a season's slash too
        .replace(/\b(?:19|20)\d{2}[/／]\d{2,4}\b/g, ' ')
        .replace(/\b(?:start|stop):\s*\S+(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?/gi, ' ')
        // #222: an event slot's kick-off time ("Lille 8:00pm", "20:00", "7pm") is not part of a team's name, and its
        // colon would split the match-up in two.
        .replace(/(?<![\p{L}\p{N}])\d{1,2}(?::\d{2}){1,2}\s*(?:[ap]\.?m\.?)?(?![\p{L}\p{N}])/giu, ' ')
        .replace(/(?<![\p{L}\p{N}])\d{1,2}\s*[ap]\.?m\.?(?![\p{L}\p{N}])/giu, ' ')
        // Cricket stage labels belong to the game, never to the second team's name ("Day 2 Session 1", and Fox's
        // "D2 S1", #23).
        .replace(/\s+(?:(?:(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth)\s+)?test(?:\s+(?:day\s+\d+|d\d+))?(?:\s+(?:session\s+\d+|s\d+))?|g[1-5])\s*$/i, '');
    for (const segment of cleaned.split(/\s*[|·]\s*|\s+[-–—]+\s+|\s*:\s*/)) {
        const m = SEPARATOR_RE.exec(segment.trim());
        if (!m) continue;
        const a = parseSide(m[1]!);
        const b = parseSide(m[2]!);
        if (a && b) {
            // Codex 504 round 2 (high): a squad the title names outside the match-up ("[Women]", "Womens Football: ...") is
            // both sides' (words of two letters or more only: never "Serie B")
            // independent review of Codex's fix check: a bracketed single "W" ("[W]", "(W)") is the women's squad too
            const squad = titleSquad(title);
            if (squad) for (const side of [a, b]) if (!side.squad) side.squad = squad;
            return [a, b];
        }
    }
    return null;
}

const tokenMatch = (x: string, y: string) => x === y || (x.length === 1 && y[0] === x) || (y.length === 1 && x[0] === y);
/** "FRE" ~ Fremantle, "BRL" ~ Brisbane Lions: the same first letter, and its letters in order. */
function abbrMatch(abbr: string, tokens: string[]): boolean {
    const s = tokens.join('');
    if (!s || s[0] !== abbr[0]) return false;
    let i = 0;
    for (const ch of s) if (ch === abbr[i] && ++i === abbr.length) return true;
    return false;
}
/** Two team names: an abbreviation by its letters, else one's words within the other's ("Carlton" ~ "Carlton Blues", "N Melbourne" ~ "North Melbourne"). */
function teamMatch(a: Side, b: Side): boolean {
    const both = a.mask & b.mask;
    if (both !== a.mask && both !== b.mask) return false; // a quick no (see parseSide)
    if (a.abbr && b.abbr) return a.tokens[0] === b.tokens[0];
    if (a.abbr) return abbrMatch(a.tokens[0]!, b.tokens);
    if (b.abbr) return abbrMatch(b.tokens[0]!, a.tokens);
    const [s, l] = a.tokens.length <= b.tokens.length ? [a.tokens, b.tokens] : [b.tokens, a.tokens];
    return s.every(x => l.some(y => tokenMatch(x, y)));
}
// 504 S6: a club's long and short names, which guides and ESPN mix ("Olympique Lyonnais" ~ ESPN's "Lyon", "Union SG" ~
// "Union St.-Gilloise"). Words every club name may carry are left out, "St"/"Ste" read as "Saint"/"Sainte", and then either
// the same first word with the rest by its initials ("Union SG"), or as many words left on each side, each one the other's
// or its longer form ("lyon" ~ "lyonnais": 4+ letters then 2+ more, so never "Bayer" ~ "Bayern"). Every word must pair: so
// "Manchester United" is never "Manchester City", nor "Union Berlin" "Union SG", and a name inside a longer one (a nickname,
// "Packers de Green Bay", or "Lyon (Replay)") is left to the joins that guard those. No single letters, no abbreviations.
const CLUB_WORDS = new Set(['fc', 'afc', 'sc', 'cf', 'club', 'olympique', 'olympic', 'royale', 'royal', 'union']);
const SAINT = new Map([['st', 'saint'], ['ste', 'sainte']]);
// A women's, youth or reserve side is never the first team by this looser rule.
const SQUAD_WORD_RE = /^(?:women|womens|woman|ladies|femmes?|feminin[ea]?s?|w|u\d\d|reserves?|ii|b)$/;
/** A name's squad: "women", "u19"…, "reserves", or "" for a first team (each word read through SQUAD_WORD_RE). */
function squadOf(words: string[]): string {
    const out = new Set<string>();
    for (const w of words) {
        if (!SQUAD_WORD_RE.test(w)) continue;
        out.add(/^u\d\d$/.test(w) ? w : /^(?:reserves?|ii|b)$/.test(w) ? 'reserves' : 'women');
    }
    return [...out].sort().join(' ');
}
const wordForm = (x: string, y: string) => x === y || (x.length >= 4 && y.length >= x.length + 2 && y.startsWith(x))
    || (y.length >= 4 && x.length >= y.length + 2 && x.startsWith(y));
const clubWordsCache = new WeakMap<Side, ClubWords>(); // alias sides are kept and compared again on every resolve
function clubWords(side: Side): ClubWords {
    let words = clubWordsCache.get(side);
    if (!words) {
        const all = side.tokens.map(t => SAINT.get(t) || t);
        words = { all, own: all.filter(t => !CLUB_WORDS.has(t) && !SQUAD_WORD_RE.test(t)),
            squad: typeof side.squad === 'string' ? side.squad : squadOf(all) };
        clubWordsCache.set(side, words);
    }
    return words;
}
/** "Union SG" ~ "Union Saint Gilloise": the same first word, then a 2-4 letter code that is the rest's initials. */
function initialsMatch(a: string[], b: string[]): boolean {
    if (a.length !== 2 || b.length !== a[1]!.length + 1 || a[1]!.length < 2 || a[1]!.length > 4 || a[0] !== b[0]) return false;
    for (let i = 1; i < b.length; i++) if (b[i]![0] !== a[1]![i - 1]) return false;
    return true;
}
function clubNameMatch(a: Side, b: Side): boolean {
    if (a.abbr || b.abbr) return false;
    const ca = clubWords(a), cb = clubWords(b);
    if (ca.squad !== cb.squad) return false;
    if (initialsMatch(ca.all, cb.all) || initialsMatch(cb.all, ca.all)) return true;
    if (!ca.own.length || ca.own.length !== cb.own.length) return false;
    const used = new Set();
    return ca.own.every(x => {
        if (x.length < 2) return false;
        const i = cb.own.findIndex((y, j) => !used.has(j) && wordForm(x, y));
        return i >= 0 && used.add(i);
    });
}
/** The same pair of teams, in either order. */
function pairMatch(p: Pair, q: Pair): boolean {
    return (teamMatch(p[0], q[0]) && teamMatch(p[1], q[1])) || (teamMatch(p[0], q[1]) && teamMatch(p[1], q[0]));
}
const pairKey = (p: Pair) => p.map(t => t.tokens.join(' ')).sort().join(' | ');

// ---- dates and years -----------------------------------------------------------------------

const MONTHS = ['jan(?:uary)?', 'feb(?:ruary)?', 'mar(?:ch)?', 'apr(?:il)?', 'may', 'june?', 'july?', 'aug(?:ust)?',
    'sep(?:t(?:ember)?)?', 'oct(?:ober)?', 'nov(?:ember)?', 'dec(?:ember)?'];
const MONTH_RE: [RegExp, number][] = MONTHS.map((m, i) => [new RegExp(`^${m}$`), i]);
const monthIndex = (w: string) => { for (const [re, i] of MONTH_RE) if (re.test(w)) return i; return -1; };
const MONTH_ALT = MONTHS.join('|');
const MONTH_DAY_RE = new RegExp(`(?:^|[^a-z])(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)`, 'gi');
const DAY_MONTH_RE = new RegExp(`(?:^|[^\\d])(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_ALT})(?![a-z])`, 'gi');
const ISO_DATE_RE = /(?:^|[^\d])((?:19|20)\d\d)-(\d\d)-(\d\d)(?!\d)/g;
const YEAR_RE = /(?:^|[^\d-])((?:19|20)\d\d)(?![\d-])/g;

/** The dates a title mentions: [{ year|null, month (0-11), day }]. */
function parseDates(title: unknown): DateMention[] {
    const t = String(title || '');
    const out: DateMention[] = [];
    for (const m of t.matchAll(ISO_DATE_RE)) out.push({ year: +m[1]!, month: +m[2]! - 1, day: +m[3]! });
    for (const m of t.matchAll(MONTH_DAY_RE)) out.push({ year: null, month: monthIndex(m[1]!.toLowerCase()), day: +m[2]! });
    for (const m of t.matchAll(DAY_MONTH_RE)) out.push({ year: null, month: monthIndex(m[2]!.toLowerCase()), day: +m[1]! });
    return out.filter(d => d.month >= 0 && d.day >= 1 && d.day <= 31);
}
const parseYears = (title: unknown) => [...String(title || '').matchAll(YEAR_RE)].map(m => +m[1]!);

const DAY_MS = 24 * 60 * 60 * 1000;
/** Is this date more than a day away from the airing (either way, to allow for time zones)? */
function dateIsStale(d: DateMention, start: number): boolean {
    const at = new Date(start);
    const day = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
    const years = d.year ? [d.year] : [at.getUTCFullYear() - 1, at.getUTCFullYear(), at.getUTCFullYear() + 1];
    return years.every(y => Math.abs(Date.UTC(y, d.month, d.day) - day) > DAY_MS);
}
/** The season an airing belongs to: its year, or last year's in January to March (NFL playoffs, AFL off-season). */
function seasonYear(start: number): number {
    const at = new Date(start);
    return at.getUTCMonth() <= 2 ? at.getUTCFullYear() - 1 : at.getUTCFullYear();
}

// ---- one title ------------------------------------------------------------------------------

/**
 * Everything about a title that doesn't depend on where or when it airs (cached by the caller).
 */
function parseTitle(title: unknown): ParsedTitle {
    const raw = String(title || '');
    const norm = normText(raw);
    const teams = parseMatchup(raw);
    const session = parseSession(norm);
    const core = norm.replace(ALL_ALIASES_RE, ' ').split(' ').filter(w => w && !FILLER.has(w) && !/^\d+$/.test(w));
    const location = !teams && session
        ? norm.replace(ALL_ALIASES_RE, ' ').split(' ').filter(w => w && !LOCATION_STOP.has(w) && !/\d/.test(w) && monthIndex(w) < 0
            && !REPLAY_RE.test(w) && !SHOW_RE.test(w) && !HIGHLIGHTS_RE.test(w))
        : [];
    return {
        norm,
        teams,
        session,
        location,
        core,
        // a plain broadcast title: league and broadcast words only ("Live: NFL Football", not "NFL Live")
        broadcast: norm === 'mlb' || core.some(w => w !== 'live') && core.every(w => w === 'live' || BROADCAST.has(w)),
        endsColon: /:\s*$/.test(raw),
        placeholderWord: (PLACEHOLDER_RE.exec(norm) || [])[0]?.trim() || null,
        highlightsWord: (HIGHLIGHTS_RE.exec(norm) || [])[0]?.trim() || null,
        replayWord: (REPLAY_RE.exec(norm) || [])[0]?.trim() || null,
        showWord: (SHOW_RE.exec(norm) || [])[0]?.trim() || null,
        live: LIVE_RE.test(norm),
        dates: parseDates(raw),
        years: parseYears(raw)
    };
}

/** The words of a channel's name, to tell a title that only repeats it. */
const channelTokens = (name: unknown) => new Set(normText(name).split(' ').filter(Boolean));

/**
 * The kind of one recognised sport programme, and why:
 *   -> { kind: 'event'|'replay'|'show'|'placeholder', why, generic }
 * `rule` is how it was recognised ('keyword' | 'category' | 'sportChannel'); `loop` says the
 * channel repeats this title in identical blocks (loopedProgrammes). `generic` marks a plain
 * broadcast title ("AFL Premiership Football") that merges into an overlapping event, and is a
 * show when there is no unique overlapping event.
 */
function classifyKind({ title, channelName = '', start = Date.now(), categories = [], rule = 'keyword', loop = false, parsed, chTokens }: KindInput): KindVerdict {
    const p = parsed || parseTitle(title);
    const game = p.teams || p.session;
    // placeholder
    if (p.placeholderWord) return { kind: 'placeholder', why: `says "${p.placeholderWord}"` };
    if (p.endsColon) return { kind: 'placeholder', why: 'ends in a bare ":"' };
    const stale = p.dates.find(d => dateIsStale(d, start));
    if (stale) return { kind: 'placeholder', why: `dated ${stale.year ? `${stale.year}-` : ''}${String(stale.month + 1).padStart(2, '0')}-${String(stale.day).padStart(2, '0')}, not today` };
    if (loop) return { kind: 'placeholder', why: 'the channel repeats it in identical blocks' };
    if (!game && !p.showWord) {
        const tokens = chTokens || channelTokens(channelName);
        if (p.norm !== 'mlb' && p.core.every(w => tokens.has(w))) return { kind: 'placeholder', why: 'nothing but the league and channel name' };
    }
    // highlights are a show; a replay needs a game
    if (p.highlightsWord) return { kind: 'show', why: `highlights ("${p.highlightsWord}")` };
    const pastYear = p.years.find(y => y < seasonYear(start));
    if (game && (p.replayWord || pastYear)) {
        return { kind: 'replay', why: p.replayWord ? `a game with "${p.replayWord}"` : `a game from ${pastYear}` };
    }
    if (p.showWord) return { kind: 'show', why: `"${p.showWord}"` };
    if (p.replayWord) return { kind: 'placeholder', why: `"${p.replayWord}" with no game named` };
    if (p.live && !game && !p.broadcast) return { kind: 'show', why: '"live" with no game named' };
    // event
    if (p.teams) return { kind: 'event', why: 'a match-up' };
    if (p.session) return { kind: 'event', why: `a session (${p.session.label})` };
    const cats = categories.map(normText);
    if (cats.some(c => CATEGORY_REPLAY_RE.test(c))) return { kind: 'show', why: 'a replay category, no game named' };
    if (cats.some(c => CATEGORY_SHOW_RE.test(c))) return { kind: 'show', why: 'a news or magazine category' };
    if (p.broadcast) return { kind: 'event', why: 'a broadcast title', generic: true };
    if (rule === 'keyword') return { kind: 'show', why: 'only a keyword, no game named' };
    return { kind: 'event', why: rule === 'category' ? 'a sport category' : 'a sport channel, live title' };
}

/**
 * Loop detection: programmes whose channel shows the SAME title in 3 or more consecutive
 * blocks of identical length (a placeholder or loop channel). `programmes` are rows with
 * channel_id, title, start_time, end_time; returns the Set of rows in such runs.
 */
function loopedProgrammes<P extends Programme>(programmes: readonly P[]): Set<P> {
    const byChannel = new Map<string, P[]>();
    for (const p of programmes) {
        if (!byChannel.has(p.channel_id)) byChannel.set(p.channel_id, []);
        byChannel.get(p.channel_id)!.push(p);
    }
    const looped = new Set<P>();
    for (const list of byChannel.values()) {
        if (list.length < 3) continue;
        list.sort((a, b) => a.start_time - b.start_time);
        let runStart = 0;
        for (let i = 1; i <= list.length; i++) {
            const prev = list[i - 1]!;
            const cur = list[i];
            const same = cur && cur.title === prev.title && cur.start_time >= prev.end_time
                && cur.end_time - cur.start_time === prev.end_time - prev.start_time;
            if (same) continue;
            if (i - runStart >= 3) for (let j = runStart; j < i; j++) looped.add(list[j]!);
            runStart = i;
        }
    }
    return looped;
}

// ---- live or replay (0152) ---------------------------------------------------------------------

/**
 * XMLTV programme flags, as services/epgParser.js collects them and epg_programs.flags stores
 * them (a bitmask; NULL/0 when none): <previously-shown/>, <premiere/>, <new/>, and the
 * non-standard <live/> (also set by a <category>Live</category>).
 */
const FLAGS = { PREVIOUSLY_SHOWN: 1, PREMIERE: 2, NEW: 4, LIVE: 8 };

/**
 * When a league's games are played live, in its home time zone: an airing of one of its
 * match-ups that starts outside the window is a rebroadcast (the last-resort rule in
 * resolveLive). To add a league: its canonical name (LEAGUES above, or the text a keyword or
 * category gives it) -> { tz (an IANA zone), from, to ("HH:MM", 24 h, inclusive) }.
 * A league that travels (F1, MotoGP) has no entry, so the rule never applies to it.
 */
const US_EVENING = { tz: 'America/New_York', from: '11:00', to: '23:30' };
const UK_DAY = { tz: 'Europe/London', from: '11:00', to: '22:00' };
const AU_DAY = { tz: 'Australia/Melbourne', from: '11:00', to: '21:30' };
const LIVE_HOURS: Record<string, LiveHours> = {
    MLB: US_EVENING,
    NFL: { ...US_EVENING, from: '09:00' }, // the London games kick off at 9:30 am New York time
    NBA: US_EVENING,
    WNBA: US_EVENING,
    NHL: US_EVENING,
    MLS: US_EVENING,
    EPL: UK_DAY,
    Championship: UK_DAY,
    'Six Nations': { tz: 'Europe/London', from: '11:00', to: '21:30' },
    'Premiership Rugby': UK_DAY,
    'Top 14': { tz: 'Europe/Paris', from: '11:00', to: '22:30' },
    'Champions Cup': UK_DAY,
    'Champions League': UK_DAY,
    'Europa League': UK_DAY,
    'Conference League': UK_DAY,
    'League Cup': UK_DAY,
    'Scottish Premiership': UK_DAY,
    WSL: UK_DAY,
    Eredivisie: { tz: 'Europe/Amsterdam', from: '11:00', to: '22:00' },
    'A-League Women': AU_DAY,
    AFL: AU_DAY,
    AFLW: AU_DAY,
    NRL: AU_DAY,
    NRLW: AU_DAY,
    'A-League': AU_DAY,
    BBL: AU_DAY
};

const clockFormats = new Map<string, Intl.DateTimeFormat>();
/** The local wall-clock time of `ms` in `tz`: { minutes (since midnight), text ("07:00") }. */
function localClock(ms: number, tz: string): { minutes: number; text: string } {
    let f = clockFormats.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
        clockFormats.set(tz, f);
    }
    const parts = f.formatToParts(new Date(ms));
    const h = +parts.find(x => x.type === 'hour')!.value;
    const m = +parts.find(x => x.type === 'minute')!.value;
    return { minutes: h * 60 + m, text: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}` };
}
const hhmm = (s: string) => { const [h, m] = s.split(':').map(Number); return h! * 60 + m!; };

/** The live-hours entry for a league (its canonical name, or text that names one), or null. */
function liveHoursFor(league: string | null | undefined): LiveHours | null {
    if (!league) return null;
    return LIVE_HOURS[league] || LIVE_HOURS[detectLeagueCached(league) as string] || null;
}
const leagueNames = new Map<string, string | null>();
function detectLeagueCached(text: string): string | null {
    if (!leagueNames.has(text)) {
        if (leagueNames.size > 5000) leagueNames.clear();
        leagueNames.set(text, detectLeague(text));
    }
    return leagueNames.get(text) as string | null;
}

/** Does `ms` fall inside the league's live hours? -> { inside, text } (inside is true when the league has none). */
function inLiveHours(ms: number, league: string): { inside: boolean; hours: LiveHours | null; text?: string } {
    const hours = liveHoursFor(league);
    if (!hours) return { inside: true, hours: null };
    const { minutes, text } = localClock(ms, hours.tz);
    return { inside: minutes >= hhmm(hours.from) && minutes <= hhmm(hours.to), hours, text };
}

const FIRST_AIRING_WINDOW_MS = 36 * 60 * 60 * 1000; // an earlier airing this recent is the same game
const SAME_AIRING_MS = 30 * 60 * 1000;             // ...and one starting within 30 min of it is a simulcast
const NEXT_GAME_MS = 20 * 60 * 60 * 1000;           // ...unless it is a day later, in hours: the next game of a series

const minutesText = (ms: number) => {
    const min = Math.round(ms / 60000);
    return min >= 60 ? `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}` : `${min} min`;
};
const flagWhy = (flags: number) => (flags & FLAGS.LIVE ? 'flagged live in the guide'
    : flags & FLAGS.PREMIERE ? 'flagged a premiere in the guide' : 'flagged new in the guide');

/**
 * Index keys for finding a team again without comparing every pair (teamMatch is fuzzy). Of two
 * matching names, one's words of two letters or more are all among the other's (single letters
 * are initials), and an abbreviation starts with the name's first letter. So a name is filed
 * under its whole word set ("=") and every subset of it ("<"), and looked for under its whole
 * set among the subsets (it is the shorter) and each of its subsets among the whole sets (the
 * other is); an abbreviation is filed and found by its first letter ("a:", "f:").
 */
function wordSubsets(t: Side): { whole: string; subsets: string[] } {
    const words = [...new Set(t.tokens.filter(w => w.length > 1))].sort();
    const out: string[] = [];
    for (let m = 0; m < (1 << words.length); m++) out.push(words.filter((_, i) => m & (1 << i)).join(' '));
    return { whole: words.join(' '), subsets: out };
}
function teamIndexKeys(t: Side): string[] {
    if (t.abbr) return [`a:${t.tokens[0]![0]}`];
    const { whole, subsets } = wordSubsets(t);
    return [`=${whole}`, ...subsets.map(x => `<${x}`), `f:${t.tokens[0]![0]}`];
}
function teamLookupKeys(t: Side): string[] {
    if (t.abbr) return [`a:${t.tokens[0]![0]}`, `f:${t.tokens[0]![0]}`];
    const { whole, subsets } = wordSubsets(t);
    return [`<${whole}`, ...subsets.map(x => `=${x}`), `a:${t.tokens[0]![0]}`];
}

/** Can this airing be told live or replay: an event naming a game (teams, or a session of a known league)? */
const decidable = (a: Airing) => a.kind === 'event' && (a.parsed.teams
    || (a.parsed.session && LEAGUES.some(l => l.name === a.league)));

/**
 * Live or replay, for airings that classifyKind called an event and that name a game (0152).
 * A match-up airing at an implausible hour is almost always a rebroadcast titled like the live
 * game (Mark: MLB "being played" at 7 am in the US). Airings of the same game (the merge key:
 * league + teams, or league + session + grand prix) are walked in start order, and the first
 * rule that gives an answer decides:
 *   (0) ESPN (0161, fixtureVerdict): when `fixturesByLeague` covers this airing's league and
 *       either matches its teams/session to a real fixture (near its real start -> live, else
 *       replay, worded with the real kickoff) or recognises both teams as the league's but finds
 *       no such game at this time (-> replay). Checked first - it settles exactly the cases the
 *       rules below have to guess at - and only when it has something to say: not covered, or
 *       covered but inconclusive, falls through unchanged;
 *   (a) the guide's flags: <previously-shown/> -> replay; <live/>, <new/>, <premiere/> (or a
 *       "Live" category) -> live;
 *   (b) the first airing wins: the earliest airing within 36 h is live, and later airings
 *       starting more than 30 min after it are replays - except one 20 h or more later that is
 *       inside its league's live hours (the next game of a series: MLB, NBA and NHL teams meet
 *       on consecutive days), which starts a new first airing. A programme of 75 minutes or less beside
 *       a listing twice as long is about the game (#506): never the first airing, nor the next game;
 *   (c) a title marked "Live" -> live (after (b): a rebroadcast often copies the live title);
 *   (d) the league's live hours (LIVE_HOURS): outside them -> replay.
 * An airing that is a replay, or outside its league's hours, is never the first airing others
 * are measured from. Changes `kind` and `why` in place; returns the airings. `fixturesByLeague`
 * is services/sportsFixtures.mts's pure snapshot (Map of league -> { fixtures, teamsAliases,
 * coverage }), or undefined/null when fixtures are off or nothing has been fetched yet - every
 * existing call site (and every test that predates 0161) keeps working unchanged. `now` (0162)
 * is only used to judge how fresh that snapshot's coverage is (fixtureVerdict); it defaults to
 * the real clock and only needs to be passed explicitly by a test.
 */
function resolveLive<A extends Airing>(airings: A[], fixturesByLeague?: FixturesByLeague | null, now = Date.now()): A[] {
    const games = airings.filter(decidable).sort((a, b) => a.start - b.start || (a.order ?? 0) - (b.order ?? 0));
    const groups: Group<A>[] = [];          // { league, teams: [pair], session, location, list }
    const exact = new Map<string, Group<A>>();    // league + pairKey + session -> group
    const byTeam = new Map<string, Group<A>[]>();   // league + a team's index key -> [group] (candidates for pairMatch)
    const sessionsOf = new Map<string, Group<A>[]>(); // league -> [group] without teams
    for (const a of games) {
        const p = a.parsed;
        let g: Group<A> | null | undefined = null;
        if (p.teams) {
            const key = `${a.league}\u0001${pairKey(p.teams)}\u0001${p.session ? p.session.id : ''}`;
            g = exact.get(key);
            if (!g) {
                const seen = new Set<Group<A>>();
                for (const k of teamLookupKeys(p.teams[0])) {
                    for (const c of byTeam.get(`${a.league}\u0001${k}`) || []) {
                        if (seen.has(c)) continue;
                        seen.add(c);
                        if (sessionMatch(p.session, c.session) && c.teams.some(t => pairMatch(t, p.teams!))) { g = c; break; }
                    }
                    if (g) break;
                }
            }
            if (!g) {
                g = { league: a.league, teams: [], session: p.session, location: [], list: [] };
                groups.push(g);
            }
            if (!g.teams.some(t => pairKey(t) === pairKey(p.teams!))) {
                g.teams.push(p.teams);
                for (const side of p.teams) {
                    for (const k of teamIndexKeys(side)) {
                        const k2 = `${a.league}\u0001${k}`;
                        if (!byTeam.has(k2)) byTeam.set(k2, []);
                        byTeam.get(k2)!.push(g);
                    }
                }
            }
            exact.set(key, g);
        } else {
            if (!sessionsOf.has(a.league)) sessionsOf.set(a.league, []);
            const list = sessionsOf.get(a.league)!;
            g = list.find(c => c.session!.id === p.session!.id && locationMatch(c.location, p.location) && !c.list.some(b => otherVenue(a.league, b.parsed.location, p.location)));
            if (!g) {
                g = { league: a.league, teams: [], session: p.session, location: p.location, list: [] };
                groups.push(g);
                list.push(g);
            }
        }
        g.list.push(a);
    }
    const replay = (a: A, why: string) => { a.kind = 'replay'; a.why = why; };
    for (const g of groups) {
        let first: A | null = null;
        for (const a of g.list) {
            const flags = a.flags! | 0;
            let hoursMemo: ReturnType<typeof inLiveHours> | null = null;
            const hours = () => hoursMemo || (hoursMemo = inLiveHours(a.start, a.league));
            // (0)
            if (fixturesByLeague) {
                const verdict = fixtureVerdict(a, fixturesByLeague.get(a.league), now);
                // #23: "no such game" is an absence; the guide's explicit live flag outweighs it (rule (a) decides).
                // A "Live" title does not: a rebroadcast often copies it.
                if (verdict?.unlisted && (flags & FLAGS.LIVE)) a.unlisted = true; // else it is a replay, and listed as one
                if (verdict && !(verdict.absence && (flags & FLAGS.LIVE))) {
                    if (verdict.live) { a.why = `${a.why}, ${verdict.why}`; first = a; if (verdict.resumed) a.resumed = true; } else { replay(a, verdict.why); }
                    continue;
                }
            }
            // (a)
            if (flags & FLAGS.PREVIOUSLY_SHOWN) { replay(a, 'previously shown, says the guide'); continue; }
            if (flags & (FLAGS.LIVE | FLAGS.NEW | FLAGS.PREMIERE)) { a.why = `${a.why}, ${flagWhy(flags)}`; first = a; continue; }
            // (b)
            if (first && a.start - first.start <= FIRST_AIRING_WINDOW_MS) {
                const gap = a.start - first.start;
                // #533: a match of several days is on again the next day, though no title says which; one whose title names a
                // one-day format is not
                const nextDay = sportCatalog.isLongCricket(a.league) && !ONE_DAY_RE.test(a.title);
                // #560: nor is a day's play a repeat of a much shorter listing: that is the repeat of the day before, which the guide read no longer has
                const before = aboutIt(first, a) || (nextDay && (first.end - first.start) * 2 < a.end - a.start);
                if (gap <= SAME_AIRING_MS) { if (before) first = a; continue; }
                // #506: a short programme on the match is not its next game, nor is the match a repeat of one shown before it
                if (aboutIt(a, first)) { replay(a, `a short programme, ${minutesText(gap)} after the game`); continue; }
                if (!before && gap >= NEXT_GAME_MS && (nextDay || (hours().hours && hours().inside))) {
                    // play starts at about the same time each day: a repeat of the last day shortly before it is not the next one
                    if (nextDay && (nearerADay(g.list, a, first.start) || partOfADay(g.list, a, first))) { replay(a, `aired first ${minutesText(gap)} earlier, before the next day of play`); continue; }
                    a.why = `${a.why}, a day after the last airing${nextDay ? ' (the next day of play)' : ` and within ${a.league} hours (the next game)`}`;
                    first = a;
                    continue;
                }
                if (!before) { replay(a, `aired first ${minutesText(gap)} earlier${first.channel?.name ? ` (${first.channel.name})` : ''}`); continue; }
            }
            // (c)
            if (a.parsed.live) { a.why = `${a.why}, "live" in the title`; first = a; continue; }
            // (d)
            if (!hours().inside) { replay(a, `outside ${a.league} hours (${hours().text} ${hours().hours!.tz})`); continue; }
            first = a;
        }
    }
    return airings;
}

/**
 * Whether play itself follows `a`: a later airing, once `a` is over, at the last day's hour (`from`), which the guide does not
 * call shown before. One further off (play after lunch, a replay in the break) leaves a day that starts early its own start.
 */
function nearerADay(list: { start: number; flags?: number | null | undefined }[], a: { start: number; end: number }, from: number): boolean {
    const off = (start: number): number => Math.abs(start - from - DAY_MS);
    return list.some(b => b.start >= a.end && b.start - a.start > SAME_AIRING_MS && off(b.start) <= SAME_AIRING_MS && !((b.flags! | 0) & FLAGS.PREVIOUSLY_SHOWN) && off(b.start) < off(a.start));
}
/**
 * #560: the repeat of the last day has no play after it. One that starts before the day's hour, is less than half as long as the last
 * day's airing, and that nothing of the match goes on from, is that: a day that starts early is as long, or shown in parts.
 */
function partOfADay<A extends { start: number; end: number }>(list: A[], a: A, first: A): boolean {
    return a.start < first.start + DAY_MS - SAME_AIRING_MS && (a.end - a.start) * 2 < first.end - first.start
        && !list.some(b => b.start > a.start && b.end > a.end && b.start - a.end <= SAME_AIRING_MS);
}
/** #506: no match is over in this long, so beside one listed for twice as long or more it is a programme about it. */
const ABOUT_IT_MS = 75 * 60 * 1000;
const aboutIt = (a: Airing, game: Airing): boolean => Boolean(a.parsed.teams) && a.end - a.start <= ABOUT_IT_MS && game.end - game.start >= 2 * (a.end - a.start);
const ONE_DAY_RE = /\b(?:t20i?s?|twenty ?20|odis?|one[- ]day)\b/i;

// ---- merging --------------------------------------------------------------------------------

const titleCase = (s: string) => s.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');

/** A raw title without channel tags, "LIVE" markers, quality words and dangling punctuation. */
function cleanTitle(title: unknown): string {
    return String(title || '')
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\((?:\s*(?:live|hd|uhd|fhd|4k|hdr|sd|r|rpt|repeat|new|cc)\s*)\)/gi, ' ')
        .replace(/^\s*live\s*[:\-–|]?\s+/i, '')
        .replace(/(?:^|\s)(?:hd|uhd|fhd|4k|hdr)(?=\s|$)/gi, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s:\-–|·]+|[\s:\-–|·]+$/g, '')
        .trim();
}

const overlaps = (a: { start: number; end: number }, c: { start: number; end: number }) => a.start < c.end && a.end > c.start;
const locationMatch = (a: string[], b: string[]) => !a.length || !b.length || a.every(w => b.includes(w)) || b.every(w => a.includes(w));
const sessionMatch = (a: Session | null | undefined, b: Session | null | undefined) => !a || !b || a.id === b.id;

// #248 (0491): the Sao Paulo GP joined few of its airings. ESPN writes "São Paulo"; listings write "Sao Paulo",
// "Brazil", "Brasil", "Brésil" or "Interlagos". Places are compared without accents, and an F1 weekend's other names
// (its country, its circuit) count as its place. One name per weekend only: never a country with two races (Spain,
// the United States).
const F1_PLACES = [
    ['sao paulo', 'brazil', 'brasil', 'bresil', 'brasilien', 'interlagos'], ['mexico city', 'mexico', 'mexique', 'hermanos rodriguez'],
    ['las vegas', 'vegas'], ['abu dhabi', 'yas marina'], ['qatar', 'lusail'], ['great britain', 'british', 'silverstone'],
    ['netherlands', 'dutch', 'zandvoort'], ['belgium', 'belgian', 'spa francorchamps'], ['hungary', 'hungarian', 'hungaroring'],
    ['italy', 'italian', 'monza'], ['japan', 'japanese', 'suzuka'], ['saudi arabia', 'saudi', 'jeddah'],
    ['azerbaijan', 'baku'], ['singapore', 'marina bay'], ['bahrain', 'sakhir'], ['australia', 'australian', 'melbourne', 'albert park'],
    ['china', 'chinese', 'shanghai'], ['canada', 'canadian', 'montreal'], ['austria', 'austrian', 'spielberg', 'red bull ring'],
    ['monaco', 'monte carlo'], ['united states', 'austin', 'circuit of the americas', 'cota']
];
const placeWords = (location: string[]) => location.map(w => foldText(w));
// 0496 (Codex round 1, high): a sponsor is not a place. "Qatar Airways Azerbaijan Grand Prix" is Azerbaijan, never Qatar.
// #377 (Codex round 11 on r50-mainfix): and the season's other title sponsors (as sportPageF1's SPONSOR_RE): "MSC Cruises
// GP" names no place, "MSC Cruises Barcelona GP" Barcelona
const SPONSOR_RE = / (?:\S+ (?:airways|airlines|air)|saudi aramco|aramco|msc cruises|heineken|crypto com|lenovo|pirelli|moet chandon|aws|tag heuer|stc) /g;
const unsponsored = (words: string[]) => ` ${words.join(' ')} `.replace(SPONSOR_RE, '  ').replace(SPONSOR_RE, '  ').split(' ').filter(Boolean);
function placeGroups(words: string[], places: string[][] = F1_PLACES): Set<number> {
    const said = ` ${words.join(' ')} `;
    return new Set(places.flatMap((names, i) => names.some(n => said.includes(` ${n} `)) ? [i] : []));
}
/** #377: an F1 location as samePlace compares it: folded, sponsors dropped ("qatar airways" alone is no place). */
const f1PlaceWords = (location: string[]) => unsponsored(placeWords(location));
/** Every name of the place an F1 weekend's title names (its country, its circuit). */
const f1PlaceNames = (title: string): string[] => [...placeGroups(f1PlaceWords(normText(title).split(' ')))].flatMap(i => F1_PLACES[i]!);
// The F1 page's refusals only, never a join: places F1_PLACES leaves out (two races in a country, or a new venue)
const F1_PAGE_PLACES = [...F1_PLACES, ['miami'], ['spain', 'spanish grand prix', 'spanish gp', 'espana', 'madrid', 'madring'],
    ['barcelona', 'catalunya', 'catalonia'], ['emilia romagna', 'imola'], ['portugal', 'portuguese', 'portimao']];
// the groups that are a country with a second race ("united states" is also Austin's own name)
const F1_SHARED = ['united states', 'italy', 'spain'].map(name => F1_PAGE_PLACES.findIndex(g => g.includes(name)));
/** #483: two F1 locations that share words but are two races' ("United States" is Austin, "United States Miami" Miami): the venue decides over its country. */
function otherVenue(league: string, a: string[], b: string[]): boolean {
    if (league !== 'F1') return false;
    const [ours, theirs] = [a, b].map(words => {
        const groups = placeGroups([...f1PlaceWords(words), 'gp'], F1_PAGE_PLACES);
        if (groups.size > 1) for (const i of F1_SHARED) groups.delete(i);
        return groups;
    }) as [Set<number>, Set<number>];
    return ours.size > 0 && theirs.size > 0 && ![...ours].some(i => theirs.has(i));
}
/**
 * The F1 page: `title` names a Grand Prix place that is not the weekend's (`grandPrix`): a known place, or another race
 * of the season's calendar (`season`, its titles). One naming no place is not another's.
 */
function f1OtherPlace(grandPrix: string | null | undefined, title: unknown, season: readonly string[] = []): boolean {
    if (!grandPrix) return false;
    const groups = (text: unknown) => placeGroups(f1PlaceWords(normText(text).split(' ')), F1_PAGE_PLACES);
    const ours = groups(grandPrix), said = groups(title);
    // a venue decides over the country it shares with another race ("United States Miami GP" is Miami's)
    if (said.size > 1) for (const i of F1_SHARED) said.delete(i);
    if (said.size) return ![...said].some(g => ours.has(g));
    const at = (text: unknown) => parseTitle(text).location, location = at(title);
    return !placeJoin('F1', at(grandPrix), location) && season.some(race => placeJoin('F1', at(race), location));
}
/**
 * #377 (Codex round 11): THE session join's place test (gameJoin.sameGame, and the F1 season guard through
 * gameJoin.placeJoinTitles): both sides name a place once cleaned (F1: sponsors dropped), and samePlace joins them.
 */
function placeJoin(league: string, a: string[], b: string[]): boolean {
    const clean = league === 'F1' ? f1PlaceWords : placeWords;
    return clean(a).length > 0 && clean(b).length > 0 && samePlace(league, a, b);
}
function samePlace(league: string, a: string[], b: string[]): boolean {
    let fa = placeWords(a), fb = placeWords(b);
    if (league === 'F1') {
        // 0497 (0496 Codex round 1 and its check, high): sponsors dropped for both the weekend and the words.
        fa = f1PlaceWords(a); fb = f1PlaceWords(b);
        // #377 (0964, Codex validation of 0963, medium): a place the sponsor cleanup emptied ("Pirelli Grand Prix") is no
        // place, never a wildcard: nothing is concluded from it (ESPN's live check leaves the guide's replay flag to
        // decide). A location empty as given (a bare session title) keeps locationMatch's wildcard as before.
        if ((a.length && !fa.length) || (b.length && !fb.length)) return false;
        // Both name a known weekend: those decide, so a shared stray word never joins two Grands Prix.
        const ga = placeGroups(fa), gb = placeGroups(fb);
        if (ga.size && gb.size) return [...ga].some(g => gb.has(g));
    }
    return locationMatch(fa, fb);
}
// ---- ESPN fixtures (0161): a ground-truth first rule for resolveLive -----------------------

const ESPN_GRACE_MS = 30 * 60 * 1000; // "the airing started at/near the real kickoff"
// 0162: how long ago the last successful fetch can be and still be trusted to say "no such game" -
// the matched-fixture branch may keep using older data (a kickoff time rarely moves once ESPN has
// it), but an ABSENCE of a fixture is only evidence while the data is fresh: a day of ESPN being
// unreachable must never quietly turn a real, unlisted live game into a replay.
const NO_GAME_MAX_AGE_MS = 6 * 60 * 60 * 1000;
// ...and the covered window must reach this far either side of the airing, not just touch its
// start - ESPN saying nothing about the hour before or after is not the same as checking it.
const NO_GAME_HALF_WINDOW_MS = 12 * 60 * 60 * 1000;
/** A round of the season ("Round 23", "Rd 5", "R4"). */
const SEASON_ROUND_RE = /\b(?:round|rd)\s*\d{1,2}\b|\br\d{1,2}\b/i;

/** A weekday + 12-hour time in `tz` ("Sat 1:30 pm"), for the fixture rule's `why`. */
function espnWhen(ms: number, tz?: string): string {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: tz || 'UTC', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true
    }).formatToParts(new Date(ms));
    const get = (t: string) => parts.find(p => p.type === t)?.value || '';
    return `${get('weekday')} ${get('hour')}:${get('minute')} ${get('dayPeriod').toLowerCase()}`;
}

/** Does any of a fixture team's alias "sides" (parseSide of its displayName/shortDisplayName/…) match this airing side? */
const aliasHit = (aliases: Side[], side: Side) => aliases.some(alias => teamMatch(side, alias) || clubNameMatch(side, alias));
/** #22: the same name, word for word (in any order): "South Africa" is ESPN's "South Africa", "RSA" its alias "RSA". */
const sortedWords = new WeakMap<string[], string>(); // a league's names are asked again for every airing; a side's words never change
function sideWords(side: Side): string {
    let words = sortedWords.get(side.tokens);
    if (words === undefined) sortedWords.set(side.tokens, words = side.tokens.slice().sort().join(' '));
    return words;
}
const aliasExact = (aliases: Side[], side: Side) => aliases.some(alias => sideWords(alias) === sideWords(side));
const fixtureTeamsExact = (aliasesA: Side[], aliasesB: Side[], teams: Pair) =>
    (aliasExact(aliasesA, teams[0]) && aliasExact(aliasesB, teams[1])) || (aliasExact(aliasesA, teams[1]) && aliasExact(aliasesB, teams[0]));
/** Is this side one of the league's known teams (any alias), even with no fixture pairing it today? */
const teamIsKnown = (side: Side, teamsAliases: Side[][]) => teamsAliases.some(aliases => aliasHit(aliases, side));

/** The day of a match a title names ("2nd Test Day 5", "3rd Test D2 S1"), or null. */
function matchDay(title: unknown): number | null {
    const m = /\b(?:day\s*|d)([1-5])\b/i.exec(String(title || ''));
    return m ? Number(m[1]) : null;
}

/**
 * live/replay from a real ESPN kickoff, for one candidate fixture already chosen as the closest
 * to the airing's start. "Live" is about the AIRING starting at/near the real kickoff (0161's
 * ESPN_GRACE_MS), not about how long the match runs - a replay days later still starts its own
 * guide block at its own (wrong) time. The one exception is a multi-day Test (league === 'Cricket'
 * only: IPL/BBL are always a single day, whatever ESPN's own `endDate` optimistically claims,
 * because live play only happens once a day but coverage is fresh every day): an airing on a
 * day is live when its airing overlaps that day's estimated eight-hour playing window
 * (with pre-play grace), or with the guide's live flag. Overnight blocks remain replays.
 */
function fixtureLiveVerdict(a: Airing, best: Fixture, kind: string): FixtureVerdict | null {
    const tz = liveHoursFor(a.league)?.tz;
    // An airing that starts once the game is over is a replay, whatever its flags or ESPN's envelope end say (a Test won on
    // its fifth day kept an end a day later, and the next day's replays read as play). A finish seen
    // before the start, or within the half hour an airing of it may start late, is no finish of this game.
    const over = Number.isFinite(best.over) && (best.unset || best.over! > best.start + ESPN_GRACE_MS) && a.start >= best.over!;
    const near = a.start <= best.start + ESPN_GRACE_MS && a.end > best.start;
    // ESPN gives one-day games an envelope end too (a T20's next day): only a match of several days has days of play
    const multiDaySpan = sportCatalog.isCricket(a.league) && best.days !== false && best.end && best.end > best.start + DAY_MS
        && a.start >= best.start && a.start < best.end;
    const dayStart = best.start + Math.round((a.start - best.start) / DAY_MS) * DAY_MS;
    const dailyPlay = a.start < dayStart + 8 * 60 * 60 * 1000 && a.end > dayStart - ESPN_GRACE_MS;
    // "Day 1" shown in the morning of day four is not that day's play
    const titleDay = multiDaySpan ? matchDay(a.title) : null;
    const otherDay = titleDay !== null && titleDay !== Math.round((a.start - best.start) / DAY_MS) + 1;
    const multiDay = multiDaySpan && ((a.flags! & FLAGS.LIVE) || (dailyPlay && !otherDay));
    // One-day cricket the guide flags live and not as shown before: while the match can still be on (a channel joins late, or
    // lists the second innings apart), or on the next day inside ESPN's end (its reserve day). Between the two it is a repeat.
    const oneDay = sportCatalog.isCricket(a.league) && best.days === false && a.start > best.start
        && (a.flags! & FLAGS.LIVE) && !(a.flags! & FLAGS.PREVIOUSLY_SHOWN);
    const stillOn = oneDay && a.start < best.start + (best.hours || 0) * 60 * 60 * 1000;
    const resumed = oneDay && best.end && a.start >= best.start + DAY_MS / 2 && a.start < best.end;
    if (!over && (near || multiDay || stillOn || resumed)) return { live: true, why: `ESPN: the ${kind} started ${espnWhen(best.start, tz)}`, ...(resumed ? { resumed: true } : {}) };
    const deltaMs = a.start - best.start;
    // #528: ESPN has not set its time, only about the day: how far off the airing is says nothing, and the guide decides
    if (!over && best.unset && Math.abs(deltaMs) <= DAY_MS) return null;
    const later = deltaMs >= 0;
    return {
        live: false,
        why: `ESPN: the ${kind} started ${espnWhen(best.start, tz)}; this airing is ${minutesText(Math.abs(deltaMs))} ${later ? 'later' : 'earlier'}`
    };
}

/**
 * The ESPN fixture rule (0161, gated by coverage since 0162): when `fixturesByLeague` (services/sportsFixtures.mts's snapshot)
 * covers this airing's league AND time, its answer is checked FIRST, ahead of the guide's own
 * flags - a replay wrongly flagged <live/> by the provider, or a first-airing walk with no earlier
 * guide entry, is exactly the case ESPN settles. -> { live, why } | null (null: not covered, out of
 * the covered window, or covered but inconclusive - every other rule in resolveLive runs unchanged).
 *
 * `leagueData.coverage` (0162) is the LAST SUCCESSFUL fetch's own [from, to] window and when it
 * happened: stale or out-of-window data must never manufacture a verdict, let alone a replay, for
 * a real live game ESPN simply has not been asked about recently. The airing's start has to fall
 * inside that window for EITHER branch below; the "no such game" branch (an absence, not a
 * presence) is additionally trusted only while the fetch is recent (NO_GAME_MAX_AGE_MS) and the
 * window reaches a full NO_GAME_HALF_WINDOW_MS either side of the airing - a matched fixture's own
 * kickoff time, once seen, rarely moves, but "ESPN found nothing" is only as good as how recently
 * and how widely ESPN was actually asked.
 */
/**
 * #377 (1041): an ESPN fixture of exactly these two teams (fixtureTeamsExact) that an airing from start to end covers live:
 * starting from 90 minutes before kick-off (gameJoin.sameGame's own limit) to a quarter of an hour after it, and
 * still on at kick-off. Null when none.
 */
const FIXTURE_LEAD_MS = 90 * 60000;
const FIXTURE_LATE_MS = 15 * 60000;
function fixtureAt(leagueData: LeagueFixtures | null | undefined, teams: Pair | null | undefined, start: number, end: number): Fixture | null {
    if (!leagueData || !teams || !Number.isFinite(start) || !Number.isFinite(end)) return null;
    return (leagueData.fixtures || []).find(f => f.teamsAliases && Number.isFinite(f.start)
        && start >= f.start - FIXTURE_LEAD_MS && start <= f.start + FIXTURE_LATE_MS && end > f.start
        && fixtureTeamsExact(f.teamsAliases[0]!, f.teamsAliases[1]!, teams)) || null;
}

function fixtureVerdict(a: Airing, leagueData: LeagueFixtures | null | undefined, now: number): FixtureVerdict | null {
    if (!leagueData || !leagueData.coverage) return null;
    const { from, to, at } = leagueData.coverage;
    if (!(Number.isFinite(from) && Number.isFinite(to)) || a.start < from || a.start > to) return null;
    const p = a.parsed;
    if (p.teams) {
        // A side that is exactly one of the league's teams is that team, never another one's abbreviation by its letters
        // ("South Africa" holds the letters of Sri Lanka's "SRI").
        // Two names for one club (Lyon, Olympique Lyonnais) are one team by ESPN's id, whatever each list calls it.
        const roster = (leagueData.teamsAliases || []).map((aliases, i) => ({ aliases, id: leagueData.teamIds?.[i] ?? null }));
        const sides = p.teams.map(side => roster.filter(t => aliasExact(t.aliases, side))), known = sides.filter(teams => teams.length);
        const plays = (f: Fixture, teams: typeof roster) => f.teamsAliases!.some((side, i) => teams.some(t => (t.id !== null && t.id === f.teamIds?.[i])
            || t.aliases.some(alias => aliasExact(side, alias))));
        // #504: and whatever the fixture calls it, when the two names have no word in common
        const isTeam = (f: Fixture, i: number, side: Side): boolean => typeof f.teamIds?.[i] === 'string'
            && sides[p.teams!.indexOf(side)]!.some(t => t.id === f.teamIds![i]);
        const pairs = (f: Fixture, hit: (aliases: Side[], side: Side) => boolean): boolean => [p.teams!, [p.teams![1], p.teams![0]]].some(teams =>
            f.teamsAliases!.every((aliases, i) => hit(aliases, teams[i]!) || isTeam(f, i, teams[i]!)));
        const candidates = (leagueData.fixtures || []).filter(f => f.teamsAliases && pairs(f, aliasHit) && known.every(teams => plays(f, teams)));
        if (candidates.length) {
            // #22: a fixture naming both teams exactly beats a nearer one that only matches loosely (an abbreviation by
            // its letters, a name inside a longer one: South Australia v Western Australia for South Africa v Australia).
            const exact = candidates.filter(f => pairs(f, aliasExact));
            const pool = exact.length ? exact : candidates;
            const best = pool.reduce((b, c) => (Math.abs(c.start - a.start) < Math.abs(b.start - a.start) ? c : b));
            return fixtureLiveVerdict(a, best, 'game');
        }
        const recent = Number.isFinite(at) && Number.isFinite(now) && now - at! <= NO_GAME_MAX_AGE_MS;
        const widelyEnoughCovered = from <= a.start - NO_GAME_HALF_WINDOW_MS && to >= a.start + NO_GAME_HALF_WINDOW_MS;
        if (recent && widelyEnoughCovered) {
            const teamsAliases = leagueData.teamsAliases || [];
            if (teamIsKnown(p.teams[0], teamsAliases) && teamIsKnown(p.teams[1], teamsAliases)) {
                // Off season: a round or a final of a competition with no game at all in the window is most likely an archive
                // game (Fox Footy flags its own live). Codex on 4.2.1 (high): the list may also lack a real one (a final
                // moved, a first round not listed yet), so the guide's live flag still wins: `unlisted` only keeps it off a
                // viewer's list until it starts (sportsEvents), never from a recording rule. Not cricket, listed in part.
                if (!(leagueData.fixtures || []).length && !sportCatalog.isCricket(a.league) && (p.session || SEASON_ROUND_RE.test(a.title))) {
                    return { live: false, absence: true, unlisted: true, why: `ESPN has no ${a.league} game at all around this time` };
                }
                return { live: false, absence: true, why: 'ESPN has no such game at this time' };
            }
        }
        return null;
    }
    if (p.session) {
        // #259 (0496): ESPN writes "São Paulo", a guide "Sao Paulo" or "Brazil": the card's own place rule, not letter for letter.
        const candidates = (leagueData.fixtures || []).filter(f => f.session && sessionMatch(f.session, p.session) && samePlace(a.league, f.location!, p.location));
        if (!candidates.length) {
            // 0185: last weekend's grand prix shown again midweek. ESPN has no session of this
            // league anywhere near this airing, so it cannot be live. Trusted like "no such game":
            // only on a fresh fetch whose window reaches well either side. With any session of the
            // league nearby (a race weekend, perhaps named differently) nothing is concluded.
            const recent = Number.isFinite(at) && Number.isFinite(now) && now - at! <= NO_GAME_MAX_AGE_MS;
            const widelyEnoughCovered = from <= a.start - NO_GAME_HALF_WINDOW_MS && to >= a.start + NO_GAME_HALF_WINDOW_MS;
            const anyNearby = (leagueData.fixtures || []).some(f => Math.abs(f.start - a.start) <= NO_GAME_HALF_WINDOW_MS
                || (f.end && f.start <= a.start && f.end >= a.start));
            if (recent && widelyEnoughCovered && !anyNearby) return { live: false, absence: true, why: `ESPN has no ${a.league} session at this time` };
            return null;
        }
        const best = candidates.reduce((b, c) => (Math.abs(c.start - a.start) < Math.abs(b.start - a.start) ? c : b));
        return fixtureLiveVerdict(a, best, 'session');
    }
    return null;
}

/**
 * Merge airings into items by meaning. Each airing: { title, start, end, league (canonical, for
 * merging), kind, why, generic, parsed, ... }. Only the same kind merges (an event never absorbs
 * a replay), within one league, at overlapping times:
 *   - match-ups: the same pair of teams (in either order; abbreviations and short names allowed),
 *   - sessions with no teams: the same session and a compatible location ("Azerbaijan" ~
 *     "Qatar Airways Azerbaijan"); a session such as "Grand Final" joins the one overlapping
 *     match-up of its league,
 *   - broadcast titles ("AFL Premiership Football"): join only one unambiguous overlapping event,
 *   - anything else: the same normalised title (`normalise`).
 * -> [{ kind, why, title, aliases, start, end, airings }]
 */
function mergeAirings<A extends Airing>(airings: A[], normalise: (a: A) => string): MergedItem<A>[] {
    const sorted = airings.slice().sort((a, b) => a.start - b.start || (a.order ?? 0) - (b.order ?? 0));
    const items: MergedItem<A>[] = [];
    const newItem = (a: A, extra: Pick<MergedItem<A>, 'type' | 'pairs' | 'session' | 'location' | 'squad'>) => {
        const item = { kind: a.kind, why: a.why, league: a.league, start: a.start, end: a.end, airings: [a], ...extra } as MergedItem<A>;
        items.push(item);
        return item;
    };
    const join = (item: MergedItem<A>, a: A) => { item.airings.push(a); item.end = Math.max(item.end, a.end); item.start = Math.min(item.start, a.start); };

    // 1. match-ups
    const games = new Map<string, { active: MergedItem<A>[]; all: MergedItem<A>[]; exact: Map<string, MergedItem<A>> }>(); // `${kind}\u0001${league}` -> { active: [], all: [] }
    const bucket = (a: A) => {
        const k = `${a.kind}\u0001${a.league}`;
        if (!games.has(k)) games.set(k, { active: [], all: [], exact: new Map() });
        return games.get(k)!;
    };
    const gameKind = (a: A) => a.kind === 'event' || a.kind === 'replay';
    // 1.6.1 (#377, A8): a listing's squad: its match-up's sides' (parseMatchup), else its whole title's (titleSquad: a
    // listing with no match-up, "AFL: Grand Final [W]"). In a women's league, women's is the league's own squad ("Live
    // AFLW: Carlton v Richmond" leaves it out).
    const squadFor = (a: A) => [...new Set((a.parsed.teams ? a.parsed.teams.map(t => t.squad) : [titleSquad(a.title)])
        .flatMap(s => String(s || '').split(' ')).filter(w => w && !(w === 'women' && WOMENS_LEAGUES.has(a.league))))].sort().join(' ');
    for (const a of sorted) {
        if (!gameKind(a) || !a.parsed.teams) continue;
        const b = bucket(a);
        const teamsKey = pairKey(a.parsed.teams);
        // 1.6.1 (#377, A8 Codex round 1, high): a listing's squad ("[W]", "Women", "U21": parseMatchup's) is part of its
        // identity: a senior and a "[W]" listing of the same clubs at the same time stay two items, so a game joined by one
        // never takes the other's channels (cards, recording rules)
        const squad = squadFor(a);
        const key = `${teamsKey}\u0002${squad}`;
        let item = b.exact.get(key);
        if (!(item && item.end > a.start && sessionMatch(a.parsed.session, item.session))) {
            b.active = b.active.filter(c => c.end > a.start);
            item = b.active.find(c => c.squad === squad && sessionMatch(a.parsed.session, c.session) && c.pairs!.some(p => pairMatch(p, a.parsed.teams!)));
        }
        if (item) {
            join(item, a);
            if (!item.pairs!.some(p => pairKey(p) === teamsKey)) item.pairs!.push(a.parsed.teams);
            item.session = item.session || a.parsed.session;
        } else {
            item = newItem(a, { type: 'matchup', pairs: [a.parsed.teams], session: a.parsed.session, location: [], squad });
            b.active.push(item);
            b.all.push(item);
        }
        b.exact.set(key, item);
    }

    // 2. sessions without teams
    const sessions = new Map<string, MergedItem<A>[]>();
    for (const a of sorted) {
        if (!gameKind(a) || a.parsed.teams || !a.parsed.session) continue;
        const b = bucket(a);
        // 1.6.1 (#377, A8 Codex fix check, high): only a match-up of the listing's own squad ("AFL: Grand Final [W]" never
        // joins the senior "Carlton v Richmond · Grand Final"), as the match-ups themselves merge
        const squad = squadFor(a);
        const withTeams = b.all.filter(c => overlaps(a, c) && c.squad === squad);
        let item = withTeams.find(c => c.session && c.session.id === a.parsed.session!.id);
        if (!item && withTeams.length === 1 && !withTeams[0]!.session) item = withTeams[0];
        if (item) {
            join(item, a);
            item.session = item.session || a.parsed.session;
            continue;
        }
        const k = `${a.kind}\u0001${a.league}`;
        if (!sessions.has(k)) sessions.set(k, []);
        const list = sessions.get(k)!;
        item = list.find(c => c.end > a.start && c.squad === squad && c.session!.id === a.parsed.session!.id && locationMatch(c.location!, a.parsed.location)
            && !c.airings.some(b => otherVenue(a.league, b.parsed.location, a.parsed.location)));
        if (item) {
            join(item, a);
            if (a.parsed.location.length && (!item.location!.length || a.parsed.location.length < item.location!.length)) item.location = a.parsed.location;
        } else {
            list.push(newItem(a, { type: 'session', session: a.parsed.session, location: a.parsed.location, squad }));
        }
    }

    // 3. broadcast titles join only a single overlapping event of their league/kind
    const rest: A[] = [];
    for (const a of sorted) {
        if (a.kind === 'event' && a.generic) {
            const b = bucket(a);
            const candidates = [...b.all, ...(sessions.get(`${a.kind}\u0001${a.league}`) || [])].filter(c => overlaps(a, c));
            if (candidates.length === 1) {
                // It adds its channel and title, not its (usually longer) coverage times.
                candidates[0]!.airings.push(a);
                continue;
            }
            // A category or sport channel can establish a live broadcast without a named game.
            // Only keyword-only recognition needs a paired event; several candidates stay ambiguous.
            if (candidates.length || a.rule === 'keyword') {
                rest.push({ ...a, kind: 'show', why: candidates.length
                    ? 'a broadcast title, multiple events at that time' : 'a broadcast title, no event at that time' });
                continue;
            }
        }
        if (gameKind(a) && (a.parsed.teams || a.parsed.session)) continue;
        rest.push(a);
    }

    // 4. everything else: the same normalised title at overlapping times
    const byTitle = new Map<string, A[]>();
    for (const a of rest) {
        const k = `${a.kind}\u0001${normalise(a)}`;
        if (!byTitle.has(k)) byTitle.set(k, []);
        byTitle.get(k)!.push(a);
    }
    for (const list of byTitle.values()) {
        let current: MergedItem<A> | null = null;
        for (const a of list) {
            if (current && a.start < current.end) join(current, a);
            else current = newItem(a, { type: 'title' });
        }
    }

    for (const item of items) finishItem(item);
    return items;
}

const LINK_WORDS = new Set(['de', 'du', 'des', 'di', 'del', 'da']); // #231: "Jaguars de Jacksonville"
/** The display title and aliases of a merged item. */
function finishItem<A extends Airing>(item: MergedItem<A>): MergedItem<A> {
    const aliases: string[] = [];
    for (const a of item.airings) if (!aliases.includes(a.title)) aliases.push(a.title);
    item.aliases = aliases;
    if (item.type === 'matchup') {
        // The fullest names, abbreviations last; in the order that listing gave them. #231: another language's linking
        // word ("Jaguars de Jacksonville", RDS) is no fuller a name: it costs a word rather than adding one.
        const score = (p: Pair) => p.reduce((n, t) => n + (t.abbr ? -10 : t.tokens.reduce((m, w) => m + (LINK_WORDS.has(w) ? -1 : 1), 0)), 0);
        const best = item.pairs!.reduce((b, p) => (score(p) > score(b) ? p : b));
        const name = (t: Side) => (t.name === t.name.toUpperCase() && !t.abbr ? titleCase(t.name) : t.name);
        item.title = `${name(best[0])} v ${name(best[1])}${item.session ? ` · ${item.session.label}` : ''}`;
    } else if (item.type === 'session') {
        const place = item.location!.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
        const motor = MOTOR.has(item.league) || item.airings.some(a => / (?:gp|grand prix)(?= |$)/.test(` ${a.parsed.norm}`));
        if (place && motor) item.title = item.session!.id === 'race' ? `${place} Grand Prix` : `${place} GP · ${item.session!.label}`;
        else if (place) item.title = `${place} · ${item.session!.label}`;
        else item.title = `${item.league} ${item.session!.label}`;
        // a replay says which year's ("AFL Grand Final 2025")
        const years = [...new Set(item.airings.flatMap(a => a.parsed.years))];
        if (item.kind === 'replay' && years.length === 1) item.title += ` ${years[0]}`;
    } else {
        item.title = cleanTitle(item.airings[0]!.title) || item.airings[0]!.title;
    }
    // 1.6.1 (#377, A8 Codex fix check, medium): an item of a named squad (a "[W]" listing split from the senior one) keys on
    // its squad too, so the two never share an event id; a senior item's key is exactly as before
    item.key = crypto.createHash('sha1').update(`${item.kind}\u0000${item.league}\u0000${normText(item.title)}${item.squad ? `\u0000${item.squad}` : ''}`).digest('hex');
    return item;
}

export {
    ESPN_GRACE_MS, LEAGUES, normText, canonicalLeague, detectLeague, leaguesNamed, teamFollow, parseTitle, parseSession, parseMatchup, titleSquad,
    parseSide, parseDates, teamMatch, pairMatch, clubNameMatch, classifyKind, channelTokens, loopedProgrammes,
    mergeAirings, cleanTitle, WOMENS_LEAGUES, FLAGS, LIVE_HOURS, liveHoursFor, inLiveHours, localClock,
    resolveLive, sessionMatch, locationMatch, fixtureVerdict, espnWhen, fixtureAt, foldText, samePlace,
    f1PlaceWords, f1PlaceNames, placeJoin, f1OtherPlace, replayOrHighlights
};
