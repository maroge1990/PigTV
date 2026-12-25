/**
 * #458 (Mark, 22 Dec 2026: "ESPN should initiate when a game is, and who is playing"): what the official fixtures say of a
 * game, in one table (`sport_games`), a row per ESPN id. Both readers write it, by take() alone: the score collector (the
 * next days, read often) and the season store (every game to come, read daily). Everything that decides about a game (a
 * recording rule, the recorder's start, Search, the Guide's live marks) reads it here, so no two parts go by different
 * answers (Codex on 4.4.0, rounds 2 and 3). Score cards and pages read the collector's catalogue: they show scores.
 *
 * A row holds three facts, each with the number of the request it came from (nextRead: a count, not the clock): when the
 * game is and whether that is settled, its state, and who plays. An answer changes a fact only with a higher number, so the
 * order answers arrive or are looked at in does not matter. A fact an answer cannot give (a postponed game with no date, a
 * state nobody could read) leaves the row's own, and so does a game missing from an answer: rows go by age only. A game is
 * its ESPN id: two ids are two games, even of the same sides on one day.
 */
import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import { noHour } from './sportIndividual.mts';
import type { Competitor, FeedGame, GameMeta } from './sportsDashboardStore.mts';

const HOUR = 3600e3, DAY = 24 * HOUR;
/** The collector reads this far ahead often: a start inside it that ESPN does not flag is settled. */
const OFTEN_MS = 72 * HOUR;
/** A game goes this long after its end (its start, where it has none), and one never dated this long after it was last heard of. */
const KEEP_MS = 8 * DAY, UNDATED_KEEP_MS = 60 * DAY;
/** The longest an end is believed to be after the start: a Grand Slam runs over two weeks, a wrong date for ever. */
const LONGEST_MS = 30 * DAY;
/** A change to a game this near is told at once, and raises the revision: as far ahead as a recording rule and the event list look. */
const NEAR_MS = 8 * DAY;
/** A start moved by less is the same start. */
const SAME_MS = 60e3;
/** Former starts this close are kept as one (a delay that creeps). */
const WAS_MS = 15 * 60e3;

/** `startKnown` false: listed, but its time (or a side) is not settled: nothing goes by that time (games()). `was`: the settled starts it had before this one. */
export interface OfficialGame extends GameMeta { state: string; startKnown: boolean; was: number[] }
/** What one answer says of a game. `asked`: its request's number; `settled` undefined: it cannot tell (the row's own holds while the start does; another start is not settled). */
export interface Fact { id: string; league: string; asked: number; start?: number; settled?: boolean | undefined; state?: string | undefined; data?: string }
/** Games and the starts to suppose for them. */
export type Moves = [id: string, start: number][];
/** What changed, among the games near enough: `on`: a new game, or one on again, or with another start, or sides; `off`: one is off now; `appeared`: ids not known before, however far ahead. */
export interface News { on: boolean; off: boolean; appeared: string[] }
interface Row {
    id: string; league: string; start: number | null; settled: number; was: string; start_asked: number;
    state: string; state_asked: number; data: string | null; data_asked: number; seen_at: number;
}

/** A side no team is known for yet. */
const undecided = (name: unknown): boolean => /^(?:TB[ACD]|to be (?:announced|confirmed|decided|determined))\b/i.test(String(name ?? '').trim());
const isOff = (state: string | null | undefined): boolean => state === 'postponed' || state === 'cancelled';
const isPlayed = (state: string): boolean => !isOff(state) && state !== 'scheduled' && state !== 'unknown';

/** What `KEEP_MS` counts from. A tournament of two weeks must not go while it is played. (As LAST_SQL, for a row.) */
const lastOf = (start: number, end: unknown): number => (typeof end === 'number' ? Math.max(start, Math.min(end, start + LONGEST_MS)) : start);
const LAST_SQL = `MAX(start, MIN(COALESCE(json_extract(data, '$.end'), start), start + ${LONGEST_MS}))`;

const ready = new WeakSet<Db>();
/** The database, with the tables here ready: for a query that joins them to another module's. */
function getDb(): Db {
    const db = sqlite.getDb();
    if (!ready.has(db)) prepare(db);
    return db;
}

/**
 * The tables, and the games the collector's catalogue has that they lack (an upgrade: as the oldest word) or an older build
 * has heard of since (after a rollback: as the newest). `sport_cards`: the catalogue's rows this build wrote (noteCard), by
 * their own time, so what is not among them is an older build's: no comparing of clocks (4.4.0, independent review).
 */
function prepare(db: Db): void {
    db.exec(`CREATE TABLE IF NOT EXISTS sport_counters (name TEXT PRIMARY KEY, n INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sport_games (
            id TEXT PRIMARY KEY, league TEXT NOT NULL,
            start INTEGER, settled INTEGER NOT NULL, was TEXT NOT NULL, start_asked INTEGER NOT NULL,
            state TEXT NOT NULL, state_asked INTEGER NOT NULL,
            data TEXT, data_asked INTEGER NOT NULL, seen_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sport_cards (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS sport_games_start ON sport_games(start);`);
    ready.add(db);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sports_dashboard_catalog'").get()) return;
    const missing = db.prepare<[], { id: string; data: string; observed_at: number; state: string | null; held: number; start: number | null }>(`SELECT c.id, c.data, c.observed_at, g.start, g.id IS NOT NULL AND s.at IS NOT c.observed_at AS held,
            (SELECT json_extract(h.data, '$.state') FROM sports_score_history h WHERE h.game_id = c.id ORDER BY h.observed_at DESC LIMIT 1) AS state
        FROM sports_dashboard_catalog c LEFT JOIN sport_games g ON g.id = c.id LEFT JOIN sport_cards s ON s.id = c.id
        WHERE g.start IS NULL OR s.at IS NOT c.observed_at`).all();
    if (!missing.length) return;
    const later = missing.some(m => m.held) ? nextRead(db) : 0;
    db.transaction(() => {
        for (const m of missing) {
            const game = JSON.parse(m.data) as GameMeta, same = m.start !== null && Math.abs(m.start - game.start) < SAME_MS; // (it cannot tell whether that start is settled)
            take(db, [factOf({ ...game, snapshot: { state: m.state || 'unknown' } } as FeedGame, m.held ? later : 0, noHour(game.league, game.start) ? false : same ? undefined : game.start <= m.observed_at + OFTEN_MS)], m.observed_at);
            noteCard(db, m.id, m.observed_at);
        }
        db.prepare('DELETE FROM sport_cards WHERE id NOT IN (SELECT id FROM sports_dashboard_catalog)').run();
    })();
}

/** The collector's catalogue row of a game is this build's, written with this time. */
const noteCard = (db: Db, id: string, at: number): void => { db.prepare('INSERT OR REPLACE INTO sport_cards (id, at) VALUES (?, ?)').run(id, at); };

/** One more on a stored counter: 'asked' (nextRead), 'revision' (a game changed). -> its new value */
function count(db: Db, name: 'asked' | 'revision'): number {
    return db.prepare<[string], { n: number }>('INSERT INTO sport_counters (name, n) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET n = n + 1 RETURNING n').get(name)!.n;
}
/** The number of a request about to be sent: a later one has a higher number, whatever the clock did meanwhile. */
const nextRead = (db: Db): number => count(db, 'asked');

/** All an answer says of a game it lists in full. */
function factOf(game: FeedGame, asked: number, settled?: boolean): Fact {
    const { end, title, session, circuit, venue, format, stage, players, safePlayers, competition } = game;
    return { id: game.id, league: game.league, asked, start: game.start, settled, state: game.snapshot.state,
        data: JSON.stringify({ title, end: end ?? null, competitors: game.competitors.map(({ id, name, aliases, abbreviation, shortName, logo }) => ({ id, name, aliases, abbreviation, shortName, logo: logo ?? undefined })),
            session, circuit, venue, format, stage, players, safePlayers, competition }) };
}
/** The collector's: a start its answer does not flag (`open`: not set), and that is not only a day (noHour), is settled once inside the days it reads often. */
const cardFact = (game: FeedGame, asked: number, open: boolean, now: number): Fact => factOf(game, asked, open || noHour(game.league, game.start) ? false : game.start <= now + OFTEN_MS || undefined);

const sideIds = (data: string | null): string => (data ? (JSON.parse(data).competitors as Competitor[]).map(c => c.id ?? c.name).join('|') : '');

/**
 * Write what answers say, each fact only over an older one, in one transaction. The one place a game changes, so the one
 * place that sees it: the revision goes up, and what is near is told to the listener once it is written (tell()).
 */
function take(db: Db, facts: Fact[], now: number): News {
    return db.transaction((): News => {
        const news: News = { on: false, off: false, appeared: [] };
        const held = db.prepare<[string], Row>('SELECT * FROM sport_games WHERE id = ?');
        const put = db.prepare(`INSERT OR REPLACE INTO sport_games (id, league, start, settled, was, start_asked, state, state_asked, data, data_asked, seen_at)
            VALUES (@id, @league, @start, @settled, @was, @start_asked, @state, @state_asked, @data, @data_asked, @seen_at)`);
        let changed = false;
        for (const f of facts) {
            const old = held.get(f.id);
            if (!old && f.start !== undefined && f.start <= now - KEEP_MS && lastOf(f.start, f.data === undefined ? null : JSON.parse(f.data).end) <= now - KEEP_MS) continue; // long over (a season's answer has them all)
            const row: Row = old ? { ...old } : { id: f.id, league: f.league, start: null, settled: 0, was: '[]', start_asked: 0, state: 'unknown', state_asked: 0, data: null, data_asked: 0, seen_at: now };
            let newer = false;
            if (f.start !== undefined && (row.start === null || f.asked > row.start_asked)) {
                newer = true;
                const same = row.start !== null && Math.abs(row.start - f.start) < SAME_MS;
                if (row.start !== null && !same && row.settled) {
                    const was = JSON.parse(row.was) as number[]; // all of them: a second correction must not make the first slot bookable again
                    if (!was.some(w => Math.abs(w - row.start!) < WAS_MS)) row.was = JSON.stringify([...was, row.start]);
                }
                row.settled = Number(f.settled ?? (same && Boolean(row.settled))); // (a new date nothing vouches for is not one to go by)
                row.start = f.start;
                row.start_asked = f.asked;
            }
            // a game played or over is not "to come" again by one answer's word, unless it has a new date (abandoned)
            const undone = f.state === 'scheduled' && isPlayed(row.state) && !(row.start !== null && (row.start > now || (old && old.start !== null && row.start >= old.start + SAME_MS)));
            if (f.state && f.state !== 'unknown' && !undone && (row.state === 'unknown' || f.asked > row.state_asked)) { row.state = f.state; row.state_asked = f.asked; newer = true; }
            if (f.data !== undefined && (row.data === null || f.asked > row.data_asked)) { row.data = f.data; row.data_asked = f.asked; row.league = f.league; newer = true; }
            if (!newer) continue;
            row.seen_at = Math.max(now, row.seen_at);
            put.run(row);

            const whole = row.start !== null && row.data !== null, had = Boolean(old && old.start !== null && old.data !== null);
            const moved = had && (Math.abs(old!.start! - row.start!) >= SAME_MS || old!.settled !== row.settled);
            const sides = had && old!.data !== row.data && sideIds(old!.data) !== sideIds(row.data);
            const wasOff = isOff(old?.state), off = isOff(row.state);
            if (whole && !off && (!had || (old!.state === 'unknown' && row.state !== 'unknown'))) news.appeared.push(row.id);
            if (Math.min(row.start ?? now, old?.start ?? Infinity) >= now + NEAR_MS) continue;
            if ((whole && (!had || moved || sides)) || wasOff !== off) changed = true;
            if (off && old?.state !== row.state) news.off = true;
            if (!off && (wasOff || (!isPlayed(row.state) && whole && (!had || moved || sides)))) news.on = true;
        }
        if (changed) count(db, 'revision');
        return news;
    })();
}

/** A game as stored, with what an answer must be newer than: `asked`, its start's request; `seenAt`, when anything newer was last said of it. */
export interface Held { game: OfficialGame; asked: number; seenAt: number }
const held = (db: Db, league: string): Held[] => db.prepare<[string], Row>('SELECT * FROM sport_games WHERE league = ? AND start IS NOT NULL AND data IS NOT NULL').all(league)
    .map(r => ({ game: gameOf(r), asked: r.start_asked, seenAt: r.seen_at }));

/**
 * #532: another list's time for a game while its own fixtures are out of reach (fixtureBackup.mts), unless they have
 * answered since (`asked` is no longer the row's). The row keeps its number and its age, so whatever they say next wins,
 * even an answer to a request already on its way. null: nothing changed.
 */
function correct(db: Db, { id, asked, start }: { id: string; asked: number; start: number }, now: number): News | null {
    return db.transaction((): News | null => {
        const row = db.prepare<[string], Row>('SELECT * FROM sport_games WHERE id = ?').get(id);
        if (!row || row.start === null || row.start_asked !== asked || isOff(row.state) || isPlayed(row.state)) return null;
        const was = JSON.parse(row.was) as number[], moved = Math.abs(row.start - start) >= SAME_MS;
        if (moved && row.settled && !was.some(w => Math.abs(w - row.start!) < WAS_MS)) was.push(row.start);
        db.prepare('UPDATE sport_games SET start = ?, settled = 1, was = ? WHERE id = ?').run(start, JSON.stringify(was), id);
        const near = Math.min(row.start, start) < now + NEAR_MS;
        if (near) count(db, 'revision');
        return { on: near, off: false, appeared: [] };
    })();
}

/** Those of `ids` (a JSON list) ESPN has not set the time of. */
function unsettled(db: Db, ids: string): Set<string> {
    try { return new Set(db.prepare<[string], { id: string }>('SELECT id FROM sport_games WHERE settled = 0 AND id IN (SELECT value FROM json_each(?))').all(ids).map(r => r.id)); } catch { return new Set(); }
}

let listener: ((news: News) => void) | null = null;
/**
 * #545: a competition's whole window is read for the first time this run. What its listings are (live or replay) can
 * change though no game did, so the event list is rebuilt and the rules look again, as for a changed game.
 */
function windowRead(): void {
    count(getDb(), 'revision');
    tell({ on: true, off: false, appeared: [] });
}
/** `heard(news)`, once written: recordingRules acts on it then, not only at the recorder's next look (one listener). */
function onChange(heard: ((news: News) => void) | null): void { listener = heard; }
function tell(news: News): void {
    if (!listener || !(news.on || news.off || news.appeared.length)) return;
    try { listener(news); } catch (err) { console.warn('[Sports] changed games not passed to the recorder:', (err as Error).message); }
}

/** Forget what is long over, and (`wanted`) the competitions nobody has needed for two days. Never a game because an answer lacks it. */
function prune(db: Db, now: number, wanted: Set<string> | null = null): void {
    db.prepare(`DELETE FROM sport_games WHERE (start < ? AND ${LAST_SQL} < ? AND (state NOT IN ('postponed', 'cancelled') OR seen_at < ?)) OR (start IS NULL AND seen_at < ?)`).run(now - KEEP_MS, now - KEEP_MS, now - DAY, now - UNDATED_KEEP_MS);
    if (!wanted) return;
    for (const { league } of db.prepare<[], { league: string }>('SELECT DISTINCT league FROM sport_games').all()) {
        if (!wanted.has(league)) db.prepare('DELETE FROM sport_games WHERE league = ? AND seen_at < ?').run(league, now - 2 * DAY);
    }
}
/** Cards that turned out not to be their competition's (#212). */
const forget = (db: Db, ids: string[]): void => { for (const id of ids) db.prepare('DELETE FROM sport_games WHERE id = ?').run(id); };

const gameOf = (r: Row): OfficialGame => ({ ...(JSON.parse(r.data!) as Omit<GameMeta, 'id' | 'league' | 'start'>), id: r.id, league: r.league, start: r.start!, state: r.state, startKnown: r.settled === 1, was: JSON.parse(r.was) as number[] });

/** One game by its id, or null when the fixtures do not have it (or not yet when it is, or who plays). */
function game(id: string | null | undefined): OfficialGame | null {
    const row = id ? getDb().prepare<[string], Row>('SELECT * FROM sport_games WHERE id = ? AND start IS NOT NULL AND data IS NOT NULL').get(id) : null;
    return row ? gameOf(row) : null;
}

/**
 * The games of a league with a settled start from `from` to `to`, and those of `ids` wherever they are now: by plain reads,
 * for the event list's build, which has a read-only connection (sportsFixtures.snapshot). None before the table is there.
 * `moves`: games as they would be at other starts, nothing stored (#532).
 */
function settledGames(db: Db, league: string, from: number, to: number, ids: string, moves: Moves = []): OfficialGame[] {
    const at = new Map(moves);
    try {
        return db.prepare<unknown[], Row>(`SELECT * FROM sport_games WHERE league = ? AND data IS NOT NULL AND ((settled = 1
            AND ((start BETWEEN ? AND ? AND state NOT IN ('postponed', 'cancelled')) OR id IN (SELECT value FROM json_each(?)))) OR id IN (SELECT value FROM json_each(?)))`)
            .all(league, from, to, ids, JSON.stringify([...at.keys()])).map(gameOf).map(g => (at.has(g.id) ? { ...g, start: at.get(g.id)!, startKnown: true } : g));
    } catch { return []; }
}

/**
 * #544: the games of `leagues` not seen to have begun that start from `from` up to `to` (null: as far as they are stored),
 * in start order, one whose time is not settled among them (`startKnown` false). `unknown` too: a tournament before its
 * draw. A game ESPN has dropped is still here: seasonStore.coming leaves those out.
 */
function coming(leagues: string[], from: number, to: number | null): { game: OfficialGame; seenAt: number }[] {
    return getDb().prepare<[string, number, number], Row>(`SELECT * FROM sport_games WHERE league IN (SELECT value FROM json_each(?))
        AND start >= ? AND start < ? AND state IN ('scheduled', 'unknown') AND data IS NOT NULL ORDER BY start, id`)
        .all(JSON.stringify(leagues), from, to ?? Number.MAX_SAFE_INTEGER).map(r => ({ game: gameOf(r), seenAt: r.seen_at }));
}
/** When anything was last said of any game of each of `leagues`: for one with its own feed, whose answer has every game, its last good read. */
const lastSeen = (leagues: string[]): Map<string, number> => new Map(getDb().prepare<[string], { league: string; at: number }>(
    'SELECT league, MAX(seen_at) AS at FROM sport_games WHERE league IN (SELECT value FROM json_each(?)) GROUP BY league').all(JSON.stringify(leagues)).map(r => [r.league, r.at]));

/** Every name a side of a league's stored games has. */
const sidesOf = (league: string): string[] => getDb().prepare<[string], { name: string }>(`SELECT DISTINCT n.value AS name FROM sport_games g, json_each(g.data, '$.competitors') c,
        json_each(json_insert(COALESCE(json_extract(c.value, '$.aliases'), '[]'), '$[#]', json_extract(c.value, '$.name'))) n
    WHERE g.league = ? AND g.data IS NOT NULL AND n.type = 'text'`).all(league).map(r => r.name);

/** What the fixtures last said of a game's state, though nothing else may be known of it; null when they do not have it (or cannot be read). */
function stateOf(id: string | null | undefined): string | null {
    if (!id) return null;
    try { return getDb().prepare<[string], { state: string }>('SELECT state FROM sport_games WHERE id = ?').get(id)?.state ?? null; } catch { return null; }
}

/**
 * The games up to `aheadMs` ahead, those of the last days, and any the collector's catalogue holds (a followed team's next
 * one may be months off): what a guide listing is joined to. One that is off is among them, so its listing is not taken for
 * a game nobody knows. One whose time is not settled only with `open`, or once it is a match of two known sides within
 * OFTEN_MS: ESPN says it is played about then, so a listing that names both sides is its own (fixtureListings; a
 * doubleheader's second game often has no time of its own until the first is over).
 * `db`: another connection to read by (a worker's read-only one).
 */
function games(now: number, aheadMs: number, { open = false, db = getDb() }: { open?: boolean; db?: Db } = {}): OfficialGame[] {
    const far = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sports_dashboard_catalog'").get() ? ' OR id IN (SELECT id FROM sports_dashboard_catalog)' : '';
    return db.prepare<[number, number, number], Row>(`SELECT * FROM sport_games WHERE start > ? AND (start < ?${far}) AND data IS NOT NULL AND ${LAST_SQL} > ? ORDER BY start, id`).all(now - KEEP_MS - LONGEST_MS, now + aheadMs, now - KEEP_MS)
        .map(gameOf).filter(g => open || g.startKnown || isOff(g.state)
            || (g.start < now + OFTEN_MS && !isPlayed(g.state) && g.competitors.length === 2 && !g.competitors.some(c => undecided(c.name))));
}

/** Another number each time a game of the days the event list covers appears, changes its start or sides, or goes off or on: a list made from the fixtures is out of date then. */
function revision(): number {
    try { return getDb().prepare<[], { n: number }>("SELECT n FROM sport_counters WHERE name = 'revision'").get()?.n ?? 0; } catch { return 0; }
}

export { WAS_MS, getDb, game, stateOf, games, settledGames, unsettled, coming, lastSeen, sidesOf, isOff, undecided, revision, onChange, windowRead, tell, take, held, correct, factOf, cardFact, nextRead, noteCard, prepare, prune, forget };
