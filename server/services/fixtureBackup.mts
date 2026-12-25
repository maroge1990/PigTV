/**
 * #532 (Mark, 23 Dec 2026: "second address, then free backups"): while ESPN is out of reach, a stored game's new time from
 * another free fixture list. ESPN stays the source of truth: a list only ever moves a game ESPN gave, never adds, cancels
 * or renames one, and ESPN's next answer about the game wins (officialGames.correct).
 *
 * A list can be older than ESPN (Fixture Download was days behind on 26 of 200 Premier League games), so its times are not
 * trusted, only a change it makes after ESPN fell silent, to a game it had at ESPN's own time until then. So each list is
 * read once a day while ESPN answers too, and each game is paired with ESPN's then, not guessed in an outage.
 *
 * A wrong time would lose the game (its real listing would count as another day's), so a change is followed only once
 * the guide, read as the recorder reads it, lists both sides at the new time and has nothing the recorder would take for
 * the game nearer the old one. Nothing could be recorded at the new time before that anyway.
 *
 * Not here: cricket (cricket.com.au does not allow it; seasonTours.mts stores the tours months ahead instead), F1 (a
 * session has no two sides to confirm it by), and everything with no free list.
 */
import { createRequire } from 'node:module';
import type { Db } from '../db/types.mts';
import * as sqlite from '../db/sqlite.mts';
import * as officialGames from './officialGames.mts';
import { personKey } from './textFold.mts';
import { fetchFeed } from './sportFetch.mts';
import type { Raw } from './sportFetch.mts';
import type { GuideEvent } from './gameJoin.mts';

// the guide and the join load this one's callers
const lazyRequire = createRequire(import.meta.url);

const MIN = 60e3, H = 60 * MIN, DAY = 24 * H;
/** ESPN has been silent this long about the competition, and about the game itself (its season is read once a day). */
export const SILENT_MS = 24 * H;
const READ_EVERY_MS = DAY, READ_EVERY_SILENT_MS = 6 * H, RETRY_MS = H;
/** Two starts closer than this are one. */
const SAME_MS = 5 * MIN;
/** A game the lists date differently is still one this close, when it is the only one of its sides; and a move is no longer than this. */
const PAIR_MS = 4 * DAY, MOVE_MS = 10 * DAY;
/** The recorder and the event list look this far ahead: a time beyond it is nothing the guide can confirm yet. */
const AHEAD_MS = 8 * DAY;
/** As the strict join (gameJoin): a listing of the game starts this near it. */
const LISTED_MS = 90 * MIN;
const KEEP_MS = 8 * DAY, UNREAD_KEEP_MS = 30 * DAY;
/** More than a season of any of these, and further ahead: not a list to work through. */
const MOST_GAMES = 3000, FAR_MS = 400 * DAY;
/** MLB's terms allow individual, non-bulk use: only the days a rule can record are read. */
const MLB_DAYS = 10;

/** These lists mark a time that is not set. In another, so many games at one time are taken for that where ESPN has none either (the NFL's last week: all at midnight UTC). */
const MARKS_UNSET = new Set(['AFL', 'MLB']), STAND_IN_GAMES = 5;
/** The day in the United States: a baseball series is the same sides day after day, often with no times yet. */
const usDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });

/** One game of a list. `settled` false: the list itself says the time is not set. */
interface Listed { key: string; home: string; away: string; start: number; settled: boolean }
interface Row extends Omit<Listed, 'settled'> { league: string; settled: number; seen_asked: number; agreed: number | null; espn_id: string | null; read_at: number }
type Get = (url: string) => Promise<Raw | null>;

/** The guide's sport events; with `moves`, as they would read with those games at those starts. */
type Guide = (leagues: string[], now: number, moves?: officialGames.Moves) => Promise<GuideEvent[]>;
export interface Seams { get?: Get; guide?: Guide }

const HEADERS = { 'user-agent': 'PigTV (self-hosted; fixtures)' };
const getJson: Get = async (url) => { const r = await fetchFeed(url, { headers: HEADERS }); return r.ok ? r.json : null; };
const guideNow: Guide = async (leagues, now, moves) =>
    (await (lazyRequire('./sportsEvents.mts') as typeof import('./sportsEvents.mts')).dvrEvents({ reach: true, now, leagues, ...(moves ? { moves } : {}) })).events as unknown as GuideEvent[];

const text = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, 120) : '');
/** A list's row, or none when it lacks an id, a time or a side. */
function listed(id: unknown, home: unknown, away: unknown, when: unknown, settled = true): Listed[] {
    const [h, a] = [text(home), text(away)], start = typeof when === 'string' ? Date.parse(when) : NaN;
    // (the sides are part of the key: a list renumbered then gives other games, not these at other times)
    return (typeof id === 'number' || (typeof id === 'string' && id && id.length <= 40)) && h && a && Number.isFinite(start) ? [{ key: `${id}|${personKey(h)}|${personKey(a)}`, home: h, away: a, start, settled }] : [];
}

/** fixturedownload.com: a whole season, named by the year it starts in. It marks no unset time; the guide is what confirms one. */
const download = (name: string) => async (get: Get, now: number): Promise<Listed[] | null> => {
    const d = new Date(now), json = await get(`https://fixturedownload.com/feed/json/${name}-${d.getUTCFullYear() - Number(d.getUTCMonth() < 6)}`);
    return Array.isArray(json) ? json.flatMap((m: Raw) => listed(m?.MatchNumber, m?.HomeTeam, m?.AwayTeam, text(m?.DateUtc).replace(' ', 'T'))) : null;
};
const AFL = 'https://aflapi.afl.com.au/afl/v2';
/** The AFL's own feed: its newest season with matches. */
async function afl(get: Get): Promise<Listed[] | null> {
    const seasons = (await get(`${AFL}/competitions/1/compseasons`))?.compSeasons;
    for (const s of (Array.isArray(seasons) ? seasons : []).slice(0, 2)) {
        if (!Number.isInteger(s?.id)) continue;
        const matches = (await get(`${AFL}/matches?compSeasonId=${s.id}&pageSize=300`))?.matches;
        if (!Array.isArray(matches)) return null;
        if (matches.length) return matches.flatMap((m: Raw) => listed(m?.id, m?.home?.team?.name, m?.away?.team?.name, m?.utcStartTime, m?.status !== 'PLACEHOLDER'));
    }
    return null;
}
async function mlb(get: Get, now: number): Promise<Listed[] | null> {
    const day = (n: number) => new Date(now + n * DAY).toISOString().slice(0, 10);
    const dates = (await get(`https://statsapi.mlb.com/api/v1/schedule?sportId=1&startDate=${day(-1)}&endDate=${day(MLB_DAYS)}`))?.dates;
    return Array.isArray(dates) ? dates.flatMap((d: Raw) => (Array.isArray(d?.games) ? d.games : []))
        .filter((g: Raw) => !/postponed|cancel/i.test(String(g?.status?.detailedState))) // (one put off is listed on its old day too)
        .flatMap((g: Raw) => listed(g?.gamePk, g?.teams?.home?.team?.name, g?.teams?.away?.team?.name, g?.gameDate, g?.status?.startTimeTBD !== true)) : null;
}
const SOURCES: Record<string, (get: Get, now: number) => Promise<Listed[] | null>> = {
    AFL: afl, MLB: mlb, NFL: download('nfl'), NBA: download('nba'), EPL: download('epl'), Championship: download('championship'),
    'Champions League': download('champions-league'), 'Europa League': download('europa-league')
};

/** UEFA's and the Premier League's short names in those lists that ESPN has no such name for: ESPN's team ids (22 Dec 2026). */
const TEAM_IDS: Record<string, string> = Object.fromEntries(Object.entries({
    "Nott'm Forest": '393', Atleti: '1068', 'B. Dortmund': '124', 'Bayern München': '132', 'Bodø/Glimt': '2980', Fenerbahçe: '436', Inter: '110', LASK: '4411',
    Leipzig: '11420', Paris: '160', Porto: '437', Roma: '104', 'S. Bratislava': '521', 'Slavia Praha': '494', Viking: '510', Celje: '3362', Celta: '85',
    Ferencváros: '622', 'GNK Dinamo': '597', 'H. Beer-Sheva': '13083', Jagiellonia: '11505', Lillestrøm: '987', 'N.E.C.': '147', Salzburg: '2790', 'Sparta Praha': '433'
}).map(([name, id]) => [personKey(name), id]));
const SOCCER = new Set(['EPL', 'Championship', 'Champions League', 'Europa League']);

const ready = new WeakSet<Db>();
function getDb(): Db {
    const db = officialGames.getDb();
    if (ready.has(db)) return db;
    // `agreed`: the last time at which the list and ESPN had the game alike; `seen_asked`: the request (officialGames.nextRead) that first gave `start`
    db.exec(`CREATE TABLE IF NOT EXISTS sport_backup_games (
            league TEXT NOT NULL, key TEXT NOT NULL, home TEXT NOT NULL, away TEXT NOT NULL,
            start INTEGER NOT NULL, settled INTEGER NOT NULL, seen_asked INTEGER NOT NULL,
            agreed INTEGER, espn_id TEXT, read_at INTEGER NOT NULL, PRIMARY KEY (league, key));
        CREATE TABLE IF NOT EXISTS sport_backup_reads (league TEXT PRIMARY KEY, tried_at INTEGER NOT NULL, read_at INTEGER);`);
    ready.add(db);
    return db;
}

const same = (a: number, b: number): boolean => Math.abs(a - b) < SAME_MS;

/** A league's stored games by the names ESPN gives their sides, and by their ids (`#393`). */
function bySide(held: officialGames.Held[]): Map<string, Map<officialGames.Held, number>> {
    const out = new Map<string, Map<officialGames.Held, number>>();
    for (const h of held) if (h.game.competitors.length === 2) h.game.competitors.forEach((c, i) => { // (not a race or a tournament)
        for (const key of new Set([`#${c.id}`, ...[c.name, ...(c.aliases || [])].filter(n => typeof n === 'string').map(personKey)])) {
            const games = out.get(key) || out.set(key, new Map()).get(key)!;
            games.set(h, (games.get(h) ?? 0) | (i + 1)); // which side: 1, 2, or a name both have
        }
    });
    return out;
}
/** The games of a row's two sides, either way round. */
function gamesOf(sides: Map<string, Map<officialGames.Held, number>>, row: Row): officialGames.Held[] {
    const of = (name: string): Map<officialGames.Held, number> => {
        const key = personKey(name), id = SOCCER.has(row.league) ? TEAM_IDS[key] : undefined, named = sides.get(key), known = id === undefined ? undefined : sides.get(`#${id}`);
        return named && known ? new Map([...named, ...known]) : named || known || new Map();
    };
    const home = of(row.home), away = of(row.away);
    return [...home].filter(([h, side]) => ((away.get(h) ?? 0) | side) === 3 && away.has(h)).map(([h]) => h);
}

/**
 * Pair a list's games with ESPN's, for good: first those at the same time (baseball: then on the same day), then the only one left of its sides on either
 * side within PAIR_MS. Anything else (a doubleheader the lists time differently) is left alone. Then note which agree.
 */
function pair(db: Db, league: string, now: number): void {
    const held = officialGames.held(db, league), byId = new Map(held.map(h => [h.game.id, h]));
    const rows = db.prepare<[string, number], Row>('SELECT * FROM sport_backup_games WHERE league = ? AND start > ?').all(league, now - DAY);
    const latest = Math.max(...rows.map(r => r.read_at));
    const taken = new Set<string>(), open: Row[] = [];
    for (const r of rows) {
        if (r.espn_id && !byId.has(r.espn_id)) r.espn_id = null;
        // one the list no longer has (renumbered) gives its game up to the one that took its place; MLB's leaves by age alone
        if (r.espn_id && (r.read_at === latest || league === 'MLB')) taken.add(r.espn_id); else if (r.read_at === latest) open.push(r); else r.espn_id = null;
    }
    const sides = bySide(held), fits = open.map(row => ({ row, games: gamesOf(sides, row).filter(h => !taken.has(h.game.id) && Math.abs(h.game.start - row.start) <= PAIR_MS) }));
    const rivals = new Map<officialGames.Held, Row[]>(); // each game's rows
    for (const { row, games } of fits) for (const h of games) (rivals.get(h) || rivals.set(h, []).get(h)!).push(row);
    const alone = (row: Row, h: officialGames.Held, is: (start: number) => boolean = () => true): boolean => !rivals.get(h)!.some(o => o !== row && !o.espn_id && is(o.start));
    const take = (row: Row, id: string): void => { row.espn_id = id; taken.add(id); };
    const matching = (is: (a: number, b: number) => boolean): void => {
        for (const { row, games } of fits) {
            if (row.espn_id) continue;
            const at = games.filter(h => !taken.has(h.game.id) && is(h.game.start, row.start));
            if (at.length === 1 && alone(row, at[0]!, start => is(at[0]!.game.start, start))) take(row, at[0]!.game.id);
        }
    };
    matching(same);
    if (league === 'MLB') matching((a, b) => usDay.format(a) === usDay.format(b));
    for (const { row, games } of fits) {
        const left = row.espn_id ? [] : games.filter(h => !taken.has(h.game.id));
        if (left.length === 1 && alone(row, left[0]!)) take(row, left[0]!.game.id);
    }
    const put = db.prepare('UPDATE sport_backup_games SET espn_id = ?, agreed = ? WHERE league = ? AND key = ?');
    for (const r of rows) {
        const h = r.espn_id ? byId.get(r.espn_id)! : null;
        put.run(r.espn_id, h && same(h.game.start, r.start) ? h.game.start : r.agreed, league, r.key);
    }
}

/** Keep an answer. A game it lacks stays as it was: absence means nothing. */
function keep(db: Db, league: string, games: Listed[], asked: number, now: number): void {
    db.transaction(() => {
        const put = db.prepare(`INSERT INTO sport_backup_games (league, key, home, away, start, settled, seen_asked, read_at) VALUES (@league, @key, @home, @away, @start, @settled, @asked, @now)
            ON CONFLICT(league, key) DO UPDATE SET read_at = @now, seen_asked = CASE WHEN start = @start AND settled = @settled THEN seen_asked ELSE @asked END, start = @start, settled = @settled`);
        for (const g of games) if (g.start > now - DAY && g.start < now + FAR_MS) put.run({ ...g, league, settled: Number(g.settled), asked, now });
        db.prepare('DELETE FROM sport_backup_games WHERE start < ? OR read_at < ?').run(now - KEEP_MS, now - UNREAD_KEEP_MS);
        pair(db, league, now);
    })();
}

/** The paired games of `leagues` whose list has moved them since ESPN last spoke of them. */
interface Moved { row: Row; held: officialGames.Held }
function movedIn(db: Db, leagues: string[], now: number): Moved[] {
    return leagues.flatMap(league => {
        const byId = new Map(officialGames.held(db, league).map(h => [h.game.id, h]));
        const at = db.prepare<[string, number], { n: number }>('SELECT COUNT(*) AS n FROM sport_backup_games WHERE league = ? AND start = ?');
        const isSet = (row: Row): boolean => MARKS_UNSET.has(league) || at.get(league, row.start)!.n < STAND_IN_GAMES;
        return db.prepare<[string, number], Row>('SELECT * FROM sport_backup_games WHERE league = ? AND settled = 1 AND espn_id IS NOT NULL AND start > ?').all(league, now)
            .filter(row => row.start < now + AHEAD_MS)
            .flatMap(row => { const held = byId.get(row.espn_id!); return held ? [{ row, held }] : []; })
            .filter(({ row, held: { game, asked, seenAt } }) => row.seen_asked > asked && now - seenAt >= SILENT_MS
                && (game.state === 'scheduled' || game.state === 'unknown') && game.start > now && Math.abs(row.start - game.start) <= MOVE_MS
                && (game.startKnown ? row.agreed !== null && same(row.agreed, game.start) && !same(row.start, game.start) : isSet(row)));
    });
}

/** What a listing gives the recorder: each channel's own times, not only the event's (overlapping ones are one event). */
const airings = (e: GuideEvent): { start: number; end: number; name?: string }[] => (e.channels?.length ? e.channels : [e]).map(c => ({ start: c.start ?? e.start, end: c.end ?? e.end, ...('name' in c ? { name: c.name } : {}) }));

/**
 * Those of `moved` the guide confirms, asked as the recorder asks (fixtureListings), twice:
 * - as things stand: nothing it takes for the game is nearer the old time than the new;
 * - as it would be with the games moved (a listing far from ESPN's start is a replay until then): the game has a listing
 *   that names both sides, near the new time.
 * #594: a listing need not name the competition; one that is clearly another competition's game (the women's of the same
 * clubs: fixtureListings.whoseOf) says nothing of this one, and one that may be is no proof that it moved.
 */
async function confirmed(moved: Moved[], now: number, guide: Guide): Promise<Moved[]> {
    const { listingsOf, whoseOf } = lazyRequire('./fixtureListings.mts') as typeof import('./fixtureListings.mts');
    const join = lazyRequire('./gameJoin.mts') as typeof import('./gameJoin.mts');
    const names = (game: officialGames.OfficialGame, e: GuideEvent): boolean => join.sameGame(join.prepareGame({ ...game, start: e.start }), join.prepareEvent(join.withoutDay({ ...e, league: game.league })));
    const newer = ({ row, held: { game } }: Moved, a: { start: number }): boolean => Math.abs(a.start - row.start) < Math.abs(a.start - game.start);
    const inPlace = ({ row, held: { game } }: Moved): boolean => same(row.start, game.start);

    const leagues = [...new Set(moved.map(m => m.row.league))], ids = new Set(moved.map(m => m.held.game.id));
    const all = officialGames.games(now, AHEAD_MS), others = all.filter(g => leagues.includes(g.league) && !ids.has(g.id)), whose = whoseOf(all.filter(g => !ids.has(g.id)));
    const today = await guide(leagues, now), asIs = await listingsOf([...others, ...moved.map(m => m.held.game)], today);
    const left = moved.filter(m => inPlace(m) || ![...asIs.joined.get(m.held.game.id)!, ...[...asIs.loose].filter(e => names(m.held.game, e))].some(e => airings(e).some(a => !newer(m, a) && whose(m.held.game, e, a) !== 'other')));
    if (!left.length) return [];

    const after = left.map(({ row, held: { game } }) => ({ ...game, start: row.start, startKnown: true, was: game.startKnown ? [...game.was, game.start] : game.was }));
    const then = await guide(leagues, now, left.map(m => [m.held.game.id, m.row.start]));
    const moves = await listingsOf([...others, ...moved.filter(m => !left.includes(m)).map(m => m.held.game), ...after], then);
    return left.filter((m, i) => moves.joined.get(m.held.game.id)!.some(e => names(m.held.game, e)
        && airings(e).some(a => whose(after[i]!, e, a) === 'own' && Math.abs(a.start - m.row.start) <= LISTED_MS && a.end > m.row.start && (inPlace(m) || newer(m, a)))));
}

/**
 * One look, from fixtureWatch's: read the lists that are due for the competitions rules record (`recorded`, asked for only
 * then), and move the games of those ESPN has been silent about (`silent`).
 */
async function look(wanted: string[], silent: Set<string>, recorded: () => Set<string>, now: number, { get = getJson, guide = guideNow }: Seams = {}): Promise<void> {
    const known = wanted.filter(league => Object.hasOwn(SOURCES, league));
    if (!known.length) return;
    const db = getDb();
    const reads = new Map(db.prepare<[], { league: string; tried_at: number; read_at: number | null }>('SELECT * FROM sport_backup_reads').all().map(r => [r.league, r]));
    const due = known.filter(league => {
        const r = reads.get(league);
        return !r || (now - r.tried_at >= RETRY_MS && now - (r.read_at ?? 0) >= (silent.has(league) ? READ_EVERY_SILENT_MS : READ_EVERY_MS));
    });
    const wants = due.length ? recorded() : null;
    for (const league of due) {
        if (!wants!.has(league)) continue;
        const asked = officialGames.nextRead(db); // before the request, as ESPN's own readers do
        let games: Listed[] | null = null;
        try { games = await SOURCES[league]!(get, now); } catch { /* not the shape it had */ }
        let good = Boolean(games?.length) && games!.length <= MOST_GAMES;
        if (good) try { keep(db, league, games!, asked, now); } catch (err) { good = false; console.warn(`[Sports] ${league}: the second fixture list was not kept:`, (err as Error).message); }
        db.prepare('INSERT INTO sport_backup_reads (league, tried_at, read_at) VALUES (@league, @now, @read) ON CONFLICT(league) DO UPDATE SET tried_at = @now, read_at = COALESCE(@read, read_at)').run({ league, now, read: good ? now : null });
    }
    const away = known.filter(league => silent.has(league)), moved = movedIn(db, away, now);
    if (!moved.length) return;
    for (const { row, held } of await confirmed(moved, now, guide)) {
        const news = officialGames.correct(db, { id: held.game.id, asked: held.asked, start: row.start }, now); // (null: ESPN has answered since)
        if (!news) continue;
        db.prepare('UPDATE sport_backup_games SET agreed = ? WHERE league = ? AND key = ?').run(row.start, row.league, row.key);
        console.log(`[Sports] ${row.league}: ESPN is out of reach; a game moved to ${new Date(row.start).toISOString().slice(0, 16)}Z by a second fixture list and the guide`);
        officialGames.tell(news);
    }
}

/** Which of `leagues` a second list was read for lately: said in the outage notice. */
function covered(leagues: string[], now: number): string[] {
    const read = getDb().prepare<[string, number], unknown>('SELECT 1 FROM sport_backup_reads WHERE league = ? AND read_at > ?');
    return leagues.filter(league => read.get(league, now - 2 * DAY));
}

export { look, covered, SOURCES };
