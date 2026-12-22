/**
 * Isolated persisted catalog/history/preferences for the opt-in sports dashboard.
 *
 * #272 (I-3, 0549): a history row is written only when a game's observed state changes (the snapshot: status, break,
 * clock/period, scores, situation, and its final time), or when an answer comes after more than CONFIRM_GAP_MS of
 * silence; an unchanged answer moves only the catalogue row's `observed_at`, the game's last-confirmed time. A row a newer
 * one supersedes keeps its `confirmed_at`, the last fetch that still saw it, in `sports_score_confirmed` (0553: a side table,
 * so `sports_score_history` keeps the three columns every earlier build writes positionally, and a rollback works). Readers credit a snapshot with its last
 * confirmation (never later than the delayed time asked for), so freshness reads as it did with a row per fetch: a quiet
 * game stays fresh, one ESPN stops answering for goes stale on time. The gap rule keeps that exact: a confirmation after a
 * silence of more than two minutes (the freshness allowance) is its own row, so it never vouches for the silence.
 *
 * #272 (D-1): `sports_dashboard_coverage`, one row per league: the last complete scoreboard window the collector holds.
 */
import type { Db, Flag } from '../db/types.mts';
import type { Snapshot } from './sportsScoresEspn.mts';

type Raw = any; // untrusted input (a stored blob's JSON, a request body), checked where it is read

/** A side of a game as the score feeds give it and the catalogue keeps it. */
export interface Competitor {
    id?: string | number | null | undefined; name: string; aliases: string[];
    abbreviation?: string | undefined; shortName?: string | undefined; logo?: string | null | undefined; record?: string | undefined;
    color?: string | undefined; alternateColor?: string | undefined;
}
/** What the catalogue keeps of a game (everything but its score snapshot). */
export interface GameMeta {
    id: string; league: string; title: string; start: number; end?: number | null | undefined;
    session?: string | null | undefined; circuit?: { name?: string | null | undefined; city?: string | null | undefined } | null | undefined;
    venue?: { name?: unknown; city?: unknown } | null | undefined; format?: string | null | undefined; stage?: string | null | undefined;
    competitionLogo?: string | null | undefined; competitors: Competitor[];
    players?: string[] | undefined; safePlayers?: string[] | undefined;
}
/** A game's observed state (the collector's snapshot): what a history row stores (with its final time). */
export type { Snapshot };
export type Progress = Snapshot['progress'];
/** A game as a score feed's reader returns it. */
export interface FeedGame extends GameMeta { snapshot: Snapshot }
export interface CatalogGame extends GameMeta { observedAt: number; finishedAt: number | null }
export interface Observation { observedAt: number; finishedAt: number | null; data: Snapshot }
export interface Preferences { avoidSpoilers: boolean; scoreDelaySeconds: number; revision: number }
/** A catalogued game as a dashboard reads it: a schedule store's carries no observation or final time. */
export type SourceGame = GameMeta & { observedAt?: number | undefined; finishedAt?: number | null | undefined };
export interface View { catalog: SourceGame[]; selected: Map<string, Observation>; finals?: Set<string> }
/** A league's last complete scoreboard window. */
export interface Coverage { from: number; to: number; at: number; listed: string[]; teams?: unknown[] | undefined }
/** What a dashboard is built from (the collector's store, or sportsFixtures' schedule store). */
export interface DashboardSource {
    preferences(userId: unknown): { avoidSpoilers: boolean; scoreDelaySeconds: number; revision?: number };
    view(now: number, delay: number): View;
}
export interface ReadStore extends DashboardSource {
    preferences(userId: unknown): Preferences;
    latest(gameId: string): Observation | null;
    catalog(): CatalogGame[];
    game(id: string): CatalogGame | null;
    /** Each game's (or one's) latest state, and the number of the request that last answered for it (nextRead; 0: not known). */
    facts(id?: string): Map<string, { state: string; asked: number }>;
    delayed(gameId: string, now: number, delay: number): Observation | null;
    view(now: number, delay: number): View & { catalog: CatalogGame[]; finals: Set<string> };
}
/** The writable store; a read-only one (the worker's) has only the ReadStore part. */
export interface Store extends ReadStore {
    updatePreferences(userId: unknown, patch: unknown): Preferences;
    ingestBatch(entries: { game: FeedGame; observedAt: number; asked?: number | undefined }[]): void;
    /** The number of a request about to be sent to ESPN: a later one has a higher number, whatever the clock did meanwhile. */
    nextRead(): number;
    ingest(games: FeedGame[], at: number): void;
    putCoverage(league: string, row: Coverage): void;
    forget(ids: string[]): void;
    prune(now: number): void;
}
interface CatalogRow { id: string; league: string; start: number; data: string; observed_at: number; finished_at: number | null }
interface HistoryRow { game_id: string; observed_at: number; data: string; confirmed?: number | null }
interface PreferenceRow { user_id: string; avoid_spoilers: Flag; delay_seconds: number; revision: number }

const HISTORY_MS = 15 * 60000;
const MAX_DELAY_MS = 300000; // scoreDelaySeconds is at most 300
const CONFIRM_GAP_MS = 120000; // sportsDashboard's freshness allowance: an answer after a longer silence is a row
function initSchema(db: Db): void {
    db.exec(`CREATE TABLE IF NOT EXISTS sports_dashboard_catalog (
        id TEXT PRIMARY KEY, league TEXT NOT NULL, start INTEGER NOT NULL, data TEXT NOT NULL, observed_at INTEGER NOT NULL, finished_at INTEGER);
        CREATE INDEX IF NOT EXISTS sports_dashboard_start ON sports_dashboard_catalog(start);
        CREATE TABLE IF NOT EXISTS sports_score_history (
        game_id TEXT NOT NULL, observed_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(game_id, observed_at));
        CREATE TABLE IF NOT EXISTS sports_score_confirmed (
        game_id TEXT NOT NULL, observed_at INTEGER NOT NULL, confirmed_at INTEGER NOT NULL, PRIMARY KEY(game_id, observed_at));
        CREATE INDEX IF NOT EXISTS sports_score_age ON sports_score_history(observed_at);
        CREATE TABLE IF NOT EXISTS sports_user_preferences (
        user_id TEXT PRIMARY KEY, avoid_spoilers INTEGER NOT NULL, delay_seconds INTEGER NOT NULL, revision INTEGER NOT NULL);
        -- #458: which request a catalogue row is from (while observed_at is still the row's: an older build moves only that)
        CREATE TABLE IF NOT EXISTS sport_counters (name TEXT PRIMARY KEY, n INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sport_game_asked (id TEXT PRIMARY KEY, observed_at INTEGER NOT NULL, asked INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sports_dashboard_coverage (
        league TEXT PRIMARY KEY, covered_from INTEGER NOT NULL, covered_to INTEGER NOT NULL, observed_at INTEGER NOT NULL, listed TEXT NOT NULL,
        teams TEXT);`);
    // #272 (0553, review H1): sports_score_history never changes shape: every build before 0549 prepares
    // `INSERT INTO sports_score_history VALUES(?,?,?)`. A database 0549-0552 gave a confirmed_at column moves its values to
    // sports_score_confirmed and drops the column, in one transaction (SQLite >= 3.35; the column has no index or constraint).
    if (db.prepare("SELECT 1 FROM pragma_table_info('sports_score_history') WHERE name='confirmed_at'").get()) {
        db.transaction(() => {
            db.exec(`INSERT OR REPLACE INTO sports_score_confirmed (game_id, observed_at, confirmed_at)
                SELECT game_id, observed_at, confirmed_at FROM sports_score_history WHERE confirmed_at IS NOT NULL;
                ALTER TABLE sports_score_history DROP COLUMN confirmed_at;`);
        })();
    }
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sports_dashboard_coverage') WHERE name='teams'").get()) db.exec('ALTER TABLE sports_dashboard_coverage ADD COLUMN teams TEXT');
    // #377 (Codex round 6 on r50-mainfix, high): the names every team of a competition is known by (`prefix`: its card ids'
    // prefix, "espn:soccer/eng.1:"), kept whatever the catalogue prunes, for the spoiler guard over the account's
    // recordings, which outlive the games (sportDue.catalogWords). Written as the catalogue ingests; never pruned (a few
    // rows a team). Migration: created here, then filled once from the catalogue already held.
    // Codex round 8 (medium): the table and its fill in one transaction, on EVERY writable open: the catalogue held is
    // reconciled into it (INSERT OR IGNORE; bounded by the catalogue's retention), so games an earlier build ingested
    // (a rollback, then this build again) or an interrupted run left out are indexed before they can be pruned
    db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS sports_competition_aliases (prefix TEXT NOT NULL, alias TEXT NOT NULL, seen_at INTEGER NOT NULL,
            PRIMARY KEY (prefix, alias))`);
        const put = db.prepare('INSERT OR IGNORE INTO sports_competition_aliases (prefix, alias, seen_at) VALUES (?, ?, ?)');
        for (const row of db.prepare<[], Pick<CatalogRow, 'id' | 'data' | 'observed_at'>>('SELECT id, data, observed_at FROM sports_dashboard_catalog').all()) {
            let data: Raw = null;
            try { data = JSON.parse(row.data); } catch { data = null; }
            for (const [prefix, alias] of aliasesOf(row.id, data?.competitors)) put.run(prefix, alias, row.observed_at);
        }
    })();
}

/** [prefix, alias] for each competitor name and alias of 4+ characters of game `id` (never a bare code). */
function aliasesOf(id: unknown, competitors: unknown): [string, string][] {
    const i = String(id).lastIndexOf(':');
    if (i <= 0 || !Array.isArray(competitors)) return [];
    const prefix = String(id).slice(0, i + 1);
    const out = new Set<string>();
    for (const c of competitors) for (const n of [c?.name, ...(Array.isArray(c?.aliases) ? c.aliases : [])]) {
        if (typeof n === 'string' && n.trim().length >= 4) out.add(n.trim());
    }
    return [...out].map(a => [prefix, a] as [string, string]);
}
/** One more on a stored counter: 'asked' (nextRead), 'revision' (the fixtures changed: officialGames.revision). -> its new value */
function count(db: Db, name: 'asked' | 'revision'): number {
    return db.prepare<[string], { n: number }>('INSERT INTO sport_counters (name, n) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET n = n + 1 RETURNING n').get(name)!.n;
}
const hasConfirmed = (db: Db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sports_score_confirmed'").get();
function createStore(db: Db, { readOnly = false, onOff = null }: { readOnly?: boolean | undefined; onOff?: ((change: { resumed: boolean; appeared: string[] }) => void) | null | undefined } = {}): Store {
    if (!readOnly) {
        initSchema(db);
        // Upgrade 0309 history once. A final's retention timestamp belongs to that observed
        // snapshot, not to the catalog's latest (possibly corrected) state.
        if (db.prepare("SELECT 1 FROM sports_score_history WHERE json_type(data,'$.finishedAt') IS NULL LIMIT 1").get()) {
            db.transaction(() => {
                const rows = db.prepare<[], HistoryRow>('SELECT game_id,observed_at,data FROM sports_score_history ORDER BY game_id,observed_at').all();
                const catalogFinish = db.prepare<[string | null], { finished_at: number | null }>('SELECT finished_at FROM sports_dashboard_catalog WHERE id=?');
                const update = db.prepare('UPDATE sports_score_history SET data=? WHERE game_id=? AND observed_at=?');
                let id: string | null = null, previous: string | null = null, finishedAt: number | null | undefined = null;
                for (const row of rows) {
                    const data = JSON.parse(row.data);
                    if (id !== row.game_id) { id = row.game_id; previous = null; finishedAt = null; }
                    if (Object.hasOwn(data, 'finishedAt')) finishedAt = data.finishedAt;
                    else if (data.state !== 'finished') finishedAt = null;
                    else if (previous && previous !== 'finished') finishedAt = row.observed_at;
                    else if (!previous) {
                        const known = catalogFinish.get(id)?.finished_at;
                        finishedAt = known !== null && known !== undefined && known <= row.observed_at ? known : null;
                    }
                    if (!Object.hasOwn(data, 'finishedAt')) update.run(JSON.stringify({ ...data, finishedAt }), id, row.observed_at);
                    previous = data.state;
                }
            })();
        }
    }
    // Prepared once per connection, including the worker's read-only connection.
    const prefStmt = db.prepare<[string], PreferenceRow>('SELECT * FROM sports_user_preferences WHERE user_id=?');
    // #272 (0549): a row's last confirmation: its confirmed_at once superseded; the newest row's is the catalogue's
    // last-confirmed time; a row from before 0549 (a row per fetch) its own time. A read-only connection to a database not
    // yet upgraded (the worker's) reads every row as before 0549.
    const confirmedOf = hasConfirmed(db)
        ? '(SELECT k.confirmed_at FROM sports_score_confirmed k WHERE k.game_id=h.game_id AND k.observed_at=h.observed_at)' : 'NULL';
    const confirmed = `MAX(h.observed_at, COALESCE(${confirmedOf},
        CASE WHEN h.observed_at=(SELECT MAX(x.observed_at) FROM sports_score_history x WHERE x.game_id=h.game_id)
            THEN (SELECT c.observed_at FROM sports_dashboard_catalog c WHERE c.id=h.game_id) END, h.observed_at)) AS confirmed`;
    const latestStmt = db.prepare<[string], HistoryRow>(`SELECT h.observed_at,h.data,${confirmed} FROM sports_score_history h WHERE h.game_id=? ORDER BY h.observed_at DESC LIMIT 1`);
    const delayedStmt = db.prepare<[string, number], HistoryRow>(`SELECT h.observed_at,h.data,${confirmed} FROM sports_score_history h WHERE h.game_id=? AND h.observed_at<=? ORDER BY h.observed_at DESC LIMIT 1`);
    const catalogStmt = db.prepare<[], CatalogRow>('SELECT * FROM sports_dashboard_catalog ORDER BY start,id');
    const gameStmt = db.prepare<[string], CatalogRow>('SELECT * FROM sports_dashboard_catalog WHERE id=?');
    // O4 (Codex check on 1050): each game's latest snapshot is final (whatever the delay allows), read with the delayed
    // view: a first observation that is already final has no catalogue finishedAt
    const finalsStmt = db.prepare<[], HistoryRow>(`SELECT h.game_id,h.data FROM sports_score_history h
        JOIN (SELECT game_id,MAX(observed_at) AS at FROM sports_score_history GROUP BY game_id) s ON s.game_id=h.game_id AND s.at=h.observed_at`);
    const finals = () => new Set(finalsStmt.all().filter(r => { try { return JSON.parse(r.data).state === 'finished'; } catch { return false; } }).map(r => r.game_id));
    const selectedStmt = db.prepare<[number], HistoryRow>(`SELECT h.game_id,h.observed_at,h.data,${confirmed} FROM sports_score_history h
        JOIN (SELECT game_id,MAX(observed_at) AS at FROM sports_score_history WHERE observed_at<=? GROUP BY game_id) s
        ON s.game_id=h.game_id AND s.at=h.observed_at`);
    // `observedAt`: when the snapshot was last confirmed, at most `asOf` (the delayed time) when one is asked for.
    const decode = (row: HistoryRow | undefined, asOf = Infinity): Observation | null => {
        if (!row) return null;
        const { finishedAt, ...data } = JSON.parse(row.data);
        return { observedAt: Math.min(row.confirmed ?? row.observed_at, asOf), finishedAt: finishedAt ?? null, data };
    };
    // #343: a final snapshot that lacks its scores (a later read of the same final without them) keeps the last known score of
    // the finals just before it, among the snapshots the account's delay already allows (observed_at <= asOf): never a
    // score from a snapshot that is not yet eligible, and never across a snapshot that was not a final.
    const historyStmt = db.prepare<[string, number], { data: string }>('SELECT data FROM sports_score_history WHERE game_id=? AND observed_at<=? ORDER BY observed_at DESC LIMIT 20');
    const withLastScore = (gameId: string, decoded: Observation | null, asOf: number): Observation | null => {
        if (!decoded || decoded.data.state !== 'finished' || decoded.data.scores !== null && decoded.data.scores !== undefined) return decoded;
        for (const row of historyStmt.all(gameId, asOf === Infinity ? Number.MAX_SAFE_INTEGER : asOf)) {
            const data = JSON.parse(row.data);
            if (data.state !== 'finished') break;
            if (data.scores !== null && data.scores !== undefined) return { ...decoded, data: { ...decoded.data, scores: data.scores } };
        }
        return decoded;
    };
    const preferences: (userId: unknown) => Preferences = userId => {
        const row = prefStmt.get(String(userId));
        return row ? { avoidSpoilers: Boolean(row.avoid_spoilers), scoreDelaySeconds: row.delay_seconds, revision: row.revision }
            : { avoidSpoilers: false, scoreDelaySeconds: 90, revision: 0 };
    };
    const latest: (gameId: string) => Observation | null = gameId => decode(latestStmt.get(gameId));
    const row: (r: CatalogRow) => CatalogGame = r => ({ ...JSON.parse(r.data), observedAt: r.observed_at, finishedAt: r.finished_at });
    const catalog = () => catalogStmt.all().map(row);
    // #380 (1043, Codex round 1 medium): one game by its id, for a recording rule (never a read of the whole catalogue)
    const game: (id: string) => CatalogGame | null = id => { const r = gameStmt.get(id); return r ? row(r) : null; };
    const facts = (id?: string) => new Map(db.prepare<string[], { id: string; state: string | null; asked: number | null }>(`SELECT c.id,
            (SELECT json_extract(h.data, '$.state') FROM sports_score_history h WHERE h.game_id = c.id ORDER BY h.observed_at DESC LIMIT 1) AS state,
            (SELECT a.asked FROM sport_game_asked a WHERE a.id = c.id AND a.observed_at = c.observed_at) AS asked
        FROM sports_dashboard_catalog c${id === undefined ? '' : ' WHERE c.id = ?'}`).all(...(id === undefined ? [] : [id])).map(r => [r.id, { state: r.state || 'unknown', asked: r.asked ?? 0 }]));
    const result = {
        preferences, latest, catalog, game, facts,
        delayed: (gameId: string, now: number, delay: number) => withLastScore(gameId, decode(delayedStmt.get(gameId, now - delay * 1000), now - delay * 1000), now - delay * 1000),
        view: db.transaction((now: number, delay: number) => ({ catalog: catalog(), selected: new Map(selectedStmt.all(now - delay * 1000)
            .map(row => [row.game_id, withLastScore(row.game_id, decode(row, now - delay * 1000), now - delay * 1000)!])), finals: finals() }))
    } as ReadStore as Store;
    if (readOnly) return result;
    const updatePref = db.prepare<[string, number, number, number]>('INSERT OR REPLACE INTO sports_user_preferences VALUES(?,?,?,?)');
    const previousStmt = db.prepare<[string], Pick<CatalogRow, 'observed_at' | 'finished_at' | 'data'>>('SELECT observed_at,finished_at,data FROM sports_dashboard_catalog WHERE id=?');
    // 1.14.0 (Codex R1 on 1089, medium): an accepted observation without a competition logo (a scoreboard answer that
    // lists none, a team schedule) keeps the row's last valid one; a newer valid logo replaces it. Every collector path.
    const keptLogo = (game: FeedGame, previous: { data: string } | undefined): FeedGame => {
        if (typeof game.competitionLogo === 'string' && game.competitionLogo) return game;
        let old: unknown = null;
        try { old = previous ? JSON.parse(previous.data).competitionLogo : null; } catch { old = null; }
        return typeof old === 'string' && old ? { ...game, competitionLogo: old } : game;
    };
    const putCatalog = db.prepare('INSERT OR REPLACE INTO sports_dashboard_catalog VALUES(?,?,?,?,?,?)');
    const putHistory = db.prepare('INSERT INTO sports_score_history(game_id,observed_at,data) VALUES(?,?,?)');
    const putAlias = db.prepare(`INSERT INTO sports_competition_aliases (prefix, alias, seen_at) VALUES (?, ?, ?)
        ON CONFLICT(prefix, alias) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)`);
    const newestStmt = db.prepare<[string], { observed_at: number; data: string; confirmed_at: number | null }>(`SELECT h.observed_at,h.data,${confirmedOf} AS confirmed_at FROM sports_score_history h WHERE h.game_id=? ORDER BY h.observed_at DESC LIMIT 1`);
    const confirmStmt = db.prepare('INSERT OR REPLACE INTO sports_score_confirmed (confirmed_at, game_id, observed_at) VALUES (?, ?, ?)');
    result.updatePreferences = db.transaction((userId: unknown, patch: Raw): Preferences => {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(k => !['avoidSpoilers','scoreDelaySeconds','revision'].includes(k)) ||
            !Number.isSafeInteger(patch.revision) || patch.revision < 0 ||
            (!Object.hasOwn(patch,'avoidSpoilers') && !Object.hasOwn(patch,'scoreDelaySeconds')) ||
            (Object.hasOwn(patch,'avoidSpoilers') && typeof patch.avoidSpoilers !== 'boolean') ||
            (Object.hasOwn(patch,'scoreDelaySeconds') && (!Number.isInteger(patch.scoreDelaySeconds) || patch.scoreDelaySeconds < 0 || patch.scoreDelaySeconds > 300)))
            throw Object.assign(new Error('Invalid sports preferences'), { status: 400 });
        const current = preferences(userId);
        if (current.revision !== patch.revision) throw Object.assign(new Error('Sports preference conflict'), { status: 409 });
        const next = { ...current, ...patch, revision: current.revision + 1 };
        updatePref.run(String(userId), Number(next.avoidSpoilers), next.scoreDelaySeconds, next.revision);
        return next;
    });
    result.nextRead = () => count(db, 'asked');
    const putAsked = db.prepare('INSERT OR REPLACE INTO sport_game_asked (id, observed_at, asked) VALUES (?, ?, ?)');
    const askedStmt = db.prepare<[string, number], { asked: number }>('SELECT asked FROM sport_game_asked WHERE id = ? AND observed_at = ?');
    const OFF = ['postponed', 'cancelled'];
    const ingestAll = db.transaction<(entries: { game: FeedGame; observedAt: number; asked?: number | undefined }[]) => { resumed: boolean; appeared: string[] }>(entries => {
        let resumed = false; // a game that was off is on again, or one to come has another start
        const appeared: string[] = []; // games on, with no score kept: new here, or back after their old date was pruned
        let changed = false; // the fixtures have a game, a start or an on/off they had not (fixtureRevision)
        for (const { game, observedAt: at, asked } of entries) {
            if (!Number.isSafeInteger(at) || at < 0) throw new Error('Invalid score observation');
            const previous = previousStmt.get(game.id);
            if (previous && previous.observed_at >= at) continue;
            if (previous && asked !== undefined && asked < (askedStmt.get(game.id, previous.observed_at)?.asked ?? 0)) continue; // a slow answer to an older request
            const old = latest(game.id);
            // Unknown/partial status cannot revive a completed or cancelled event.
            if (game.snapshot.state === 'unknown' && old && old.data.state !== 'unknown') continue;
            if (old && OFF.includes(old.data.state!) && !OFF.includes(game.snapshot.state!)) resumed = true;
            const moved = Boolean(previous && Math.abs(JSON.parse(previous.data).start - game.start) >= 60000);
            if (moved && game.snapshot.state === 'scheduled') resumed = true;
            if (!previous || moved || OFF.includes(old?.data.state!) !== OFF.includes(game.snapshot.state!)) changed = true;
            // (or known only as `unknown` until now: that look may have been too early to book it)
            if (!OFF.includes(game.snapshot.state!) && (!old || (old.data.state === 'unknown' && game.snapshot.state !== 'unknown'))) appeared.push(game.id);
            const finishedAt = game.snapshot.state === 'finished'
                ? previous?.finished_at ?? (old && old.data.state !== 'finished' ? at : null) : null;
            const { snapshot, ...metadata } = keptLogo(game, previous);
            const record = JSON.stringify({ ...snapshot, finishedAt });
            // #272 (0549): a row only when the state changed, or after a silence longer than the freshness allowance; the
            // superseded row keeps the last fetch that saw it (the catalogue's time until now).
            const newest = newestStmt.get(game.id);
            if (!newest || newest.data !== record || !previous || at - previous.observed_at > CONFIRM_GAP_MS) {
                if (newest && previous && newest.confirmed_at === null && previous.observed_at >= newest.observed_at) confirmStmt.run(previous.observed_at, game.id, newest.observed_at);
                putHistory.run(game.id, at, record);
            }
            putCatalog.run(game.id, game.league, game.start, JSON.stringify(metadata), at, finishedAt);
            if (asked !== undefined) putAsked.run(game.id, at, asked);
            for (const [prefix, alias] of aliasesOf(game.id, game.competitors)) putAlias.run(prefix, alias, at);
        }
        if (changed) count(db, 'revision');
        return { resumed, appeared };
    });
    // #272 (D-1): a league's last complete scoreboard window (every day of it answered): the span it covers, its oldest
    // answer's time and the games it listed. What the guide's classifier reads as "ESPN checked and found..." (sportsFixtures
    // snapshot). Kept apart from sport_fixture_status, which a build before this one reads with its own fixtures.
    const putCoverage = db.prepare<[string, number, number, number, string, string]>(`INSERT INTO sports_dashboard_coverage (league, covered_from, covered_to, observed_at, listed, teams) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(league) DO UPDATE SET covered_from = excluded.covered_from, covered_to = excluded.covered_to,
            observed_at = excluded.observed_at, listed = excluded.listed, teams = excluded.teams`);
    // `teams`: every team those answers name (sportsFixturesEspn.teamsFromScoreboard), a league's roster where ESPN's /teams
    // has none (cricket) or does not answer, as the fixture refresh used its own scoreboards' (sportsFixtures.refreshRoster).
    result.putCoverage = (league: string, { from, to, at, listed, teams = [] }: Coverage) => putCoverage.run(league, from, to, at, JSON.stringify(listed), JSON.stringify(teams));
    // `onOff({ resumed, appeared })`: called once a batch that says a game is postponed or cancelled, on again, or holds one
    // not known before, is written
    result.ingestBatch = (entries: { game: FeedGame; observedAt: number; asked?: number | undefined }[]) => {
        const { resumed, appeared } = ingestAll(entries);
        if (!onOff || !(resumed || appeared.length || entries.some(e => OFF.includes(e.game.snapshot.state!)))) return;
        try { onOff({ resumed, appeared }); } catch (err) { console.warn('[Sports] called-off games not passed to the recorder:', (err as Error).message); }
    };
    result.ingest = (games: FeedGame[], at: number) => result.ingestBatch(games.map(game => ({ game, observedAt: at })));
    // #212: cards that turned out not to be their league's (sportsDashboard's collector), with their history.
    const forgetHistory = db.prepare('DELETE FROM sports_score_history WHERE game_id=?');
    const forgetCatalog = db.prepare('DELETE FROM sports_dashboard_catalog WHERE id=?');
    const forgetAsked = db.prepare('DELETE FROM sport_game_asked WHERE id=?');
    const forgetConfirmed = db.prepare('DELETE FROM sports_score_confirmed WHERE game_id=?');
    result.forget = db.transaction<(ids: string[]) => void>(ids => { for (const id of ids) { forgetHistory.run(id); forgetConfirmed.run(id); forgetAsked.run(id); forgetCatalog.run(id); } });
    // Also keep each game's newest row at or before now - max delay: a slowly polled game's only
    // delayed-eligible snapshot can be older than the window, and losing it buffers or revives a final.
    const pruneHistory = db.prepare(`DELETE FROM sports_score_history WHERE observed_at<? AND (game_id,observed_at) NOT IN
        (SELECT game_id,MAX(observed_at) FROM sports_score_history GROUP BY game_id) AND (game_id,observed_at) NOT IN
        (SELECT game_id,MAX(observed_at) FROM sports_score_history WHERE observed_at<=? GROUP BY game_id) AND (game_id,observed_at) NOT IN
        -- #343: the last scored final of a game's current uninterrupted final state (no later snapshot that is not a final): what a
        -- newer scoreless final falls back to (withLastScore), with its own observation time for the delay check
        (SELECT h.game_id,MAX(h.observed_at) FROM sports_score_history h WHERE json_extract(h.data,'$.state')='finished'
            AND json_extract(h.data,'$.scores') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sports_score_history x
                WHERE x.game_id=h.game_id AND x.observed_at>h.observed_at AND COALESCE(json_extract(x.data,'$.state'),'')<>'finished') GROUP BY h.game_id)`);
    const pruneOrphans = db.prepare('DELETE FROM sports_score_history WHERE game_id IN (SELECT id FROM sports_dashboard_catalog WHERE start<? AND observed_at<?)');
    const pruneCatalog = db.prepare('DELETE FROM sports_dashboard_catalog WHERE start<? AND observed_at<?');
    // A confirmation whose row is gone (pruned here, or by an earlier build after a rollback) goes too.
    const pruneConfirmed = db.prepare(`DELETE FROM sports_score_confirmed WHERE NOT EXISTS
        (SELECT 1 FROM sports_score_history h WHERE h.game_id=sports_score_confirmed.game_id AND h.observed_at=sports_score_confirmed.observed_at)`);
    result.prune = db.transaction<(now: number) => void>(now => {
        pruneHistory.run(now - HISTORY_MS, now - MAX_DELAY_MS);
        pruneOrphans.run(now - 8 * 86400000, now - 86400000);
        pruneCatalog.run(now - 8 * 86400000, now - 86400000);
        pruneConfirmed.run();
        db.exec('DELETE FROM sport_game_asked WHERE id NOT IN (SELECT id FROM sports_dashboard_catalog)');
    });
    return result;
}
export {
    initSchema, createStore, count, HISTORY_MS, CONFIRM_GAP_MS
};
