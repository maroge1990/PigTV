import Database from 'better-sqlite3';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { isMainThread, workerData } from 'node:worker_threads';
import roots from '../appRoot.mts';
import { bareChannelId, COMPOSITE } from '../services/channelIds.mts';
import * as dbBackup from '../services/dbBackup.mts';
import * as minimum from '../services/dbMinimum.mts';
import { stableChannelId } from '../services/stableIds.mts';
import type { Db } from './types.mts';

const { DATA_DIR: dataDir, DB_FILE: dbPath } = roots;
const lazyRequire = createRequire(import.meta.url);

// Ensure data directory exists
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

let db: Db;
let unfinished: { build: string | null; failed: boolean } | null = null; // finishOpening has not got through yet
let copied = false; // a verified copy of the database was taken by this start, before anything was changed (dropUnused)

// R09: a worker thread that only reads (services/sportsEventsWorker.js builds the sport event
// list there, so the build cannot block the event loop that serves live HLS) opens its OWN
// read-only connection to the same file. WAL lets it read while the main thread writes. It never
// runs the schema or migrations (the main thread owns those) and never changes a pragma that
// writes to the file.
const READ_ONLY = !isMainThread && Boolean(workerData && workerData.pigtvReadOnlyDb);

export function getDb(): Db {
    if (!db && READ_ONLY) {
        db = new Database(dbPath, { readonly: true, fileMustExist: true });
        db.pragma('busy_timeout = 5000');
        return db;
    }
    if (!db) {
        // D-57: a database older than this version supports is refused before anything touches it (the copy
        // below included). Every opener comes through here; server/index.mts also runs it first thing, to exit.
        const verdict = minimum.check(dbPath);
        if (!verdict.ok) throw Object.assign(new Error(minimum.message(verdict)), { code: 'PIGTV_DB_UNSUPPORTED' });
        if (verdict.warning) console.warn(verdict.warning);
        // R12: a copy before this build's migrations touch a database another build left.
        // Best effort: nothing here may stop the database opening.
        let build: string | null = null;
        copied = false;
        let failed = false;
        try {
            build = lazyRequire('../version.mts').default.build as string; // late: a sandbox without package.json has no version
            if (process.env.PIGTV_DB_BACKUPS !== '0') {
                const copy = dbBackup.beforeMigrations(dbPath, build);
                copied = copy.taken === true;
                failed = copy.why === 'failed';
            }
        } catch (err) {
            console.warn('[Backup] Skipped the pre-migration check:', (err as Error).message);
        }
        console.log('[SQLite] Opening database at', dbPath);
        db = new Database(dbPath);
        unfinished = { build, failed };
        finishOpening();
    }
    return db;
}

/**
 * What an opened database still needs before this build can use all of it. #653: a full disk, or another program holding the
 * file, can stop this part-way. The database is then still used for what works, and recorderStart.mts calls this again until
 * it is through (every step of it is safe to repeat, as at each start). Throws while it cannot be done.
 */
export function finishOpening(): void {
    if (!db) { getDb(); return; }
    if (!unfinished) return;
    const { build, failed } = unfinished;
    // Optimize performance
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    initSchema();
    relistLogos();
    // 1162: not after a copy that failed: the next start then still sees a build change, and tries that copy again. A
    // database no build ever marked (a first start cut short) is always marked: dbMinimum refuses one with data in it.
    const marked = !!db.prepare(`SELECT 1 FROM meta WHERE key = 'schema_build' AND value IS NOT NULL`).get();
    if (build && !(failed && marked)) { try { dbBackup.recordBuild(db, build); } catch (err) { console.warn('[Backup] Could not record the build:', (err as Error).message); } }
    unfinished = null;
}

/** Run `fn` (nothing in it is waited for) with a busy database given up on after a moment instead of 5 s, which would hold up every stream. */
export function withShortWait<T>(fn: () => T): T {
    const open = getDb(), usual = open.pragma('busy_timeout', { simple: true }) as number;
    open.pragma('busy_timeout = 200');
    try { return fn(); } finally { open.pragma(`busy_timeout = ${usual}`); }
}

/**
 * Whether the database has been opened (and not closed) by now. For a caller that must not be
 * the one to open it: the stream coordinator reads the providers only from an open database, so
 * a unit test that never touches one keeps today's single-provider behaviour (0173).
 */
/** Where the database file is (backups live beside it, in backups/). */
export function databasePath(): string {
    return dbPath;
}

export function isOpen(): boolean {
    return !!db && db.open === true;
}

/**
 * 1140: a database last opened by an older build forgets every logo that is not on disk: the listings register the ones
 * the server shows again, under the same path, and a request can no longer add one (logoCache.listedLogo). By build, so
 * it also runs after a rollback or a restored copy. 1143: one with its usual file but no original (`.orig`) is still
 * served from that file; its address is blank, so nothing is fetched for another size until a listing gives it again.
 */
function relistLogos(): void {
    const last = db.prepare<[], { value: string | null }>("SELECT value FROM meta WHERE key = 'schema_build'").get()?.value;
    if (minimum.buildNumber(last)! >= 1140) return;
    let files = new Set<string>();
    try { files = new Set(fs.readdirSync(roots.LOGOS_DIR)); } catch { /* none stored */ }
    const drop = db.prepare('DELETE FROM logo_cache WHERE key = ?');
    const blank = db.prepare("UPDATE logo_cache SET url = '' WHERE key = ?");
    db.transaction(() => {
        for (const { key, fetched_at: fetched } of db.prepare<[], { key: string; fetched_at: number | null }>('SELECT key, fetched_at FROM logo_cache').all()) {
            if (!fetched || !files.has(key)) drop.run(key);
            else if (!files.has(`${key}.orig`)) blank.run(key);
        }
    })();
}

export function initSchema(): void {
    if (!db) throw new Error('Database not initialized');

    // Categories (Groups)
    db.exec(`
        CREATE TABLE IF NOT EXISTS categories (
            id TEXT PRIMARY KEY, -- Composite key: sourceId:categoryId
            source_id INTEGER NOT NULL,
            category_id TEXT NOT NULL,
            type TEXT NOT NULL, -- 'live', 'movie', 'series'
            name TEXT NOT NULL,
            is_hidden INTEGER DEFAULT 0,
            sort_order INTEGER, -- First-seen position in source file
            data JSON -- Extra provider data
        );
        CREATE INDEX IF NOT EXISTS idx_categories_source_type ON categories(source_id, type);
        -- #518: "is this channel's category hidden", asked for every channel by every channel list (channelNumbers.LISTED_SQL).
        CREATE INDEX IF NOT EXISTS idx_categories_lookup ON categories(source_id, type, category_id, is_hidden);
    `);

    // Playlist Items (Channels, Movies, Series, Episodes)
    db.exec(`
        CREATE TABLE IF NOT EXISTS playlist_items (
            id TEXT PRIMARY KEY, -- Composite key: sourceId:itemId
            source_id INTEGER NOT NULL,
            item_id TEXT NOT NULL, -- Original ID from provider
            type TEXT NOT NULL, -- 'live', 'movie', 'series', 'episode'
            name TEXT NOT NULL,
            category_id TEXT, -- maps to categories.category_id (not our composite id)
            stream_icon TEXT,
            stream_url TEXT, -- Direct link if available
            -- App State
            is_hidden INTEGER DEFAULT 0,

            sort_order INTEGER, -- Position in source file (M3U line number); NULL for Xtream
            
            data JSON -- Full original JSON object
        );
        CREATE INDEX IF NOT EXISTS idx_items_source_type ON playlist_items(source_id, type);
        CREATE INDEX IF NOT EXISTS idx_items_category ON playlist_items(source_id, category_id);
        -- Lookups by item id: resolving a channel to its URL, the favourites join,
        -- recording resolution. Without it each one scans the source's rows.
        CREATE INDEX IF NOT EXISTS idx_items_source_item ON playlist_items(source_id, item_id);
        -- A lookup that names the type too needs an index with all three columns: SQLite may otherwise take
        -- (source_id, type, stable_id) and read every live channel (test/lookup-plans.test.js).
        CREATE INDEX IF NOT EXISTS idx_items_type_category ON playlist_items(source_id, type, category_id);
        CREATE INDEX IF NOT EXISTS idx_items_type_item ON playlist_items(source_id, type, item_id);
    `);

    // Migration: add sort_order column to existing databases.
    // CREATE TABLE IF NOT EXISTS won't alter a table that already exists,
    // so this handles upgrades from pre-2.3 databases.
    try {
        db.exec('ALTER TABLE playlist_items ADD COLUMN sort_order INTEGER');
    } catch (e) {
        // Column already exists — expected on fresh installs or repeat starts.
    }
    try {
        db.exec('ALTER TABLE categories ADD COLUMN sort_order INTEGER');
    } catch (e) {
        // Column already exists.
    }

    // What a channel IS, as opposed to where it currently sits in the playlist.
    // item_id is pos_N - the line number - which shifts whenever the provider
    // inserts channels, taking every favourite and scheduled
    // recording after the insertion with it. See services/stableIds.mts.
    // Nullable and NOT unique on purpose: a placeholder row has no URL and so no
    // identity, and a channel cross-listed in two categories is two rows with one
    // identity, which is the right answer for a favourite.
    try {
        db.exec('ALTER TABLE playlist_items ADD COLUMN stable_id TEXT');
    } catch (e) {
        // Column already exists.
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_playlist_items_stable ON playlist_items(source_id, type, stable_id)');

    // The tvg-id (EPG channel id), in its own column rather than buried in the
    // `data` JSON blob. The guide (0111) reads it for every row on every page,
    // and JSON.parse-ing `data` per row does not scale to the several thousand
    // channels a page can now ask for. Filled at ingest (syncService.js, both
    // the M3U and Xtream paths).
    try {
        db.exec('ALTER TABLE playlist_items ADD COLUMN tvg_id TEXT');
    } catch (e) {
        // Column already exists.
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_playlist_items_tvg ON playlist_items(tvg_id)');

    // A small persisted key/value store. Its first use is `library_rev`
    // (services/libraryRev.js), a counter bumped whenever something that
    // affects the guide changes, so a client can ask "did anything change?"
    // without depending on the current time.
    db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`);

    // The logo cache's lookup table (0112, roadmap S1.4). A row here is what
    // makes GET /api/logo/:key answer anything at all - the route is
    // unauthenticated, so this is what keeps it from being an open image
    // proxy. `key` is a hash of `url`; `content_type`/`fetched_at`/`bytes`
    // stay NULL until the logo has actually been fetched once.
    db.exec(`
        CREATE TABLE IF NOT EXISTS logo_cache (
            key TEXT PRIMARY KEY,
            url TEXT NOT NULL,
            content_type TEXT,
            fetched_at INTEGER,
            bytes INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_logo_cache_url ON logo_cache(url);
    `);
    // 0154: the logo as fetched is kept beside the resized copy (routes/logo.js,
    // `?size=full` for the Apple TV Top Shelf): its type and size, NULL until then.
    for (const col of ['original_type TEXT', 'original_bytes INTEGER']) {
        try {
            db.exec(`ALTER TABLE logo_cache ADD COLUMN ${col}`);
        } catch (e) {
            // Column already exists.
        }
    }

    // Channel profiles (0114, roadmap S1.1): the resolve probe's analysis of a
    // channel, so a repeat play can skip ffprobe (services/channelProfiles.js).
    // `key` is a hash of URL + user agent + the client's capability key - the URL
    // carries provider credentials, so it is never stored here. `info` is the
    // analysis as JSON; `probed_at` decides its age, `last_ok_at` is the last
    // time a session played from it.
    db.exec(`
        CREATE TABLE IF NOT EXISTS channel_profiles (
            key TEXT PRIMARY KEY,
            info TEXT NOT NULL,
            probed_at INTEGER NOT NULL,
            last_ok_at INTEGER
        );
    `);

    // #265 step 2 (D-65): what a channel's stream measured (the channel audit's import, or a play's probe), keyed on
    // the favourites' identity (source + COALESCE(stable_id, item_id)); one row per channel, the newest measurement
    // (services/channelMeasurements.js). No URL is stored.
    db.exec(`
        CREATE TABLE IF NOT EXISTS channel_measurements (
            source_id INTEGER NOT NULL,
            channel_key TEXT NOT NULL,
            height INTEGER NOT NULL,
            fps REAL,
            kbps INTEGER,
            measured_at INTEGER NOT NULL,
            source TEXT NOT NULL,
            PRIMARY KEY (source_id, channel_key)
        );
    `);

    // Channel numbers (0117, roadmap X2.1, contract C-A): one persisted number
    // per channel IDENTITY (source + stable_id, else item_id - the same key the
    // favourites use), so a number survives the provider reordering its playlist
    // and a channel cross-listed in two categories has one number.
    // `last_seen` is the last time the channel was visible; a channel that
    // disappears keeps its number for 30 days (services/channelNumbers.mts).
    // `number` is UNIQUE across the server, whatever the source.
    db.exec(`
        CREATE TABLE IF NOT EXISTS channel_numbers (
            source_id INTEGER NOT NULL,
            channel_key TEXT NOT NULL,
            item_id TEXT,
            number INTEGER NOT NULL UNIQUE,
            last_seen INTEGER NOT NULL,
            PRIMARY KEY (source_id, channel_key)
        );
    `);

    // Sources, settings and users (0135, roadmap S4.3a), formerly data/db.json.
    // Objects are kept as JSON so their shape stays exactly what db.json held;
    // server/db.mts owns them.
    // `username` is a column only for the lookup.
    db.exec(`
        CREATE TABLE IF NOT EXISTS app_sources (
            id INTEGER PRIMARY KEY,
            data TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS app_users (
            id INTEGER PRIMARY KEY,
            username TEXT NOT NULL,
            data TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_app_users_username ON app_users(username);
        CREATE TABLE IF NOT EXISTS app_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    `);

    // Provider account info (0168, multi-provider brief 2.2): what a provider's
    // player_api.php said about the login, one row per source. `exp_date` is in ms.
    // A failed read updates only ok/error/checked_at, so the last good values stay.
    // `m3u_login` is the login an M3U source's playlist header named (JSON), if any.
    db.exec(`
        CREATE TABLE IF NOT EXISTS provider_accounts (
            source_id INTEGER PRIMARY KEY,
            status TEXT,
            exp_date INTEGER,
            max_connections INTEGER,
            active_cons INTEGER,
            is_trial INTEGER,
            checked_at INTEGER,
            ok INTEGER NOT NULL DEFAULT 0,
            error TEXT,
            m3u_login TEXT
        );
    `);

    // A backup provider's live channels (0170, multi-provider brief 2.3). Never read by the
    // library, guide or numbers: those only see playlist_items. `stream_id` is the provider's
    // numeric stream id (an M3U entry with none gets a hash of its credential-stripped URL).
    // `url_data` holds an M3U backup's stream URL, which contains the login: it is never
    // returned by an API or logged. It is NULL for an Xtream backup (the URL is built at
    // resolve time). `region`, `quality` and `is_event` are the linker's (channelLinks.mts).
    db.exec(`
        CREATE TABLE IF NOT EXISTS backup_channels (
            source_id INTEGER NOT NULL,
            stream_id TEXT NOT NULL,
            name TEXT,
            category_id TEXT,
            category_name TEXT,
            tvg_id TEXT,
            overlay_tvg_id TEXT,
            logo TEXT,
            url_data TEXT,
            region TEXT,
            quality TEXT,
            is_event INTEGER,
            updated_at INTEGER,
            PRIMARY KEY (source_id, stream_id)
        );
        CREATE INDEX IF NOT EXISTS idx_backup_channels_tvg ON backup_channels(source_id, tvg_id);
        CREATE INDEX IF NOT EXISTS idx_backup_channels_overlay ON backup_channels(source_id, overlay_tvg_id);
    `);
    // #15 (0372): 1 when the channel is in the backup's own playlist (an Xtream backup's whole list is), 0 when it was
    // added from the provider's full list (0183): only a listed channel is one the provider would have as the primary.
    // NULL on rows written before this build, until the next backup sync.
    try { db.exec('ALTER TABLE backup_channels ADD COLUMN listed INTEGER'); } catch (e) { /* present */ }

    // A provider's own raw Xtream rows (0178, multi-provider P9, services/rawChannels.js): the raw
    // name, epg_channel_id and category of each stream id, for every provider whatever its role, so
    // the linker can compare raw with raw (Strong8K and Trex resell one upstream).
    db.exec(`
        CREATE TABLE IF NOT EXISTS provider_raw_channels (
            source_id INTEGER NOT NULL,
            stream_id TEXT NOT NULL,
            name TEXT,
            epg_channel_id TEXT,
            category_name TEXT,
            updated_at INTEGER,
            PRIMARY KEY (source_id, stream_id)
        );
    `);
    // Plan B1 (0216): the provider's own catch-up flag per stream (Xtream tv_archive, in days;
    // 0 = none), kept so it is known whether any provider offers catch-up/start-over at all.
    try { db.exec('ALTER TABLE provider_raw_channels ADD COLUMN archive_days INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* present */ }

    // Links from a primary channel to the same channel elsewhere (0171, multi-provider brief 2.4,
    // services/channelLinks.mts). `primary_key` is the channel's identity (COALESCE(stable_id,
    // item_id), the favourites' key). `backup_source_id` is a backup provider, or the primary's own
    // id for a sibling "(Backup)" feed, whose `backup_stream_id` is then that sibling's identity.
    // method: exact | number | name | sibling | manual. status: auto | pending | approved |
    // rejected | manual | broken. Only rank 1 with auto/approved/manual is used for playback.
    db.exec(`
        CREATE TABLE IF NOT EXISTS channel_links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            primary_source_id INTEGER NOT NULL,
            primary_key TEXT NOT NULL,
            backup_source_id INTEGER NOT NULL,
            backup_stream_id TEXT NOT NULL,
            method TEXT NOT NULL,
            status TEXT NOT NULL,
            rank INTEGER NOT NULL,
            score INTEGER,
            updated_at INTEGER,
            backup_identity TEXT, -- #567: what the backup's stream was when last matched, or chosen by a person
            UNIQUE (primary_source_id, primary_key, backup_source_id, rank)
        );
        CREATE INDEX IF NOT EXISTS idx_channel_links_backup ON channel_links(backup_source_id, status);
        -- Simplification build: the guide's "is this a linked sibling" lookup (channelNumbers.mts).
        CREATE INDEX IF NOT EXISTS idx_channel_links_stream ON channel_links(backup_source_id, backup_stream_id);
    `);

    try { db.exec('ALTER TABLE channel_links ADD COLUMN backup_identity TEXT'); } catch (e) { /* present */ }

    // Channel health (0133, roadmap S4.1, contract C-G): one row per start
    // attempt, keyed like channel_numbers (source + stable_id, else item_id).
    // `ok` is 0 for a failed start; `reason` is its category (refused,
    // no-response, unavailable, player, error); `first_picture_sec` comes from
    // the client's play-start. Kept 30 days (services/channelHealth.js).
    db.exec(`
        CREATE TABLE IF NOT EXISTS channel_health (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_id INTEGER NOT NULL,
            channel_key TEXT NOT NULL,
            name TEXT,
            at INTEGER NOT NULL,
            ok INTEGER NOT NULL,
            first_picture_sec REAL,
            reason TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_channel_health_at ON channel_health(at);
        CREATE INDEX IF NOT EXISTS idx_channel_health_key ON channel_health(source_id, channel_key, at);
    `);
    // 0142: the play-end that closed the attempt - how long it was watched and
    // how many times it stalled. NULL until (unless) the client reports it.
    for (const col of ['stalls INTEGER', 'watched_sec REAL']) {
        try {
            db.exec(`ALTER TABLE channel_health ADD COLUMN ${col}`);
        } catch (e) {
            // Column already exists.
        }
    }
    // 0174 (multi-provider failover): the provider that served the attempt (or the
    // last one tried, for a failure). NULL for rows before 0174.
    try {
        db.exec('ALTER TABLE channel_health ADD COLUMN provider_id INTEGER');
    } catch (e) {
        // Column already exists.
    }

    // Feed lag (R7 data, 0287, services/feedLag.js): one row per shared ingest that read live for a
    // minute or more - how far behind real time its feed fell at worst, and its reconnects. 30 days.
    db.exec(`
        CREATE TABLE IF NOT EXISTS feed_lag (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            channel TEXT,
            provider_id INTEGER,
            provider_name TEXT,
            started_at INTEGER NOT NULL,
            ended_at INTEGER NOT NULL,
            live_sec INTEGER NOT NULL,
            worst_behind_sec REAL NOT NULL,
            reconnects INTEGER NOT NULL DEFAULT 0,
            lag_reconnects INTEGER NOT NULL DEFAULT 0,
            why TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_feed_lag_ended ON feed_lag(ended_at);
    `);

    // 0292: adaptive headroom survives a redeploy; history gains the same stable identity.
    try { db.exec('ALTER TABLE feed_lag ADD COLUMN channel_key TEXT'); } catch (e) { /* exists */ }
    db.exec(`CREATE TABLE IF NOT EXISTS feed_lag_limits (
        channel_key TEXT NOT NULL,
        provider_id INTEGER NOT NULL,
        limit_ms INTEGER NOT NULL,
        clean_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (channel_key, provider_id)
    )`);

    // EPG matching (0134, roadmap S4.2): the admin's choice of EPG channel for a
    // playlist channel, keyed by identity like channel_numbers. Read at query
    // time over playlist_items.tvg_id (services/epgMapping.js); a sync never
    // writes here, so it cannot wipe a mapping.
    db.exec(`
        CREATE TABLE IF NOT EXISTS epg_mappings (
            source_id INTEGER NOT NULL,
            channel_key TEXT NOT NULL,
            tvg_id TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (source_id, channel_key)
        );
    `);
    // R10: a mapping made by "Auto-map" carries its batch (null = the admin's own), so a batch can
    // be undone without touching anything chosen by hand.
    try { db.exec('ALTER TABLE epg_mappings ADD COLUMN batch TEXT'); } catch (e) { /* already present */ }
    // The matches a new primary took over from the ones before it, the latest first by `place` (services/providerPromotion.mts).
    // The first with programmes counts, only while the channel's own guide id has none (services/epgMapping.mts).
    db.exec(`
        CREATE TABLE IF NOT EXISTS epg_inherited (
            source_id INTEGER NOT NULL,
            channel_key TEXT NOT NULL,
            tvg_id TEXT NOT NULL,
            place INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            batch TEXT,
            mirrored INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (source_id, channel_key, tvg_id)
        );
    `);
    // For a version before this one, which reads epg_mappings alone, the one in use is written there too (epgMapping.mirror).
    // Such a row is no choice of the admin's while `mirrored` is still its updated_at; epg_own is the rest.
    try { db.exec('ALTER TABLE epg_mappings ADD COLUMN mirrored INTEGER'); } catch (e) { /* already present */ }
    db.exec('CREATE VIEW IF NOT EXISTS epg_own AS SELECT source_id, channel_key, tvg_id, updated_at, batch FROM epg_mappings WHERE mirrored IS NULL OR mirrored <> updated_at');

    // Sport categories (0146, contract C-H): the live categories an admin marked
    // as sport, for the Apple Home screen's "Sport on now" row. A row present =
    // sport. No sync writes here (services/sportCategories.js).
    db.exec(`
        CREATE TABLE IF NOT EXISTS sport_categories (
            source_id INTEGER NOT NULL,
            category_id TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (source_id, category_id)
        );
    `);

    // Guide categories per account (C-GC, D-41 style): the order and hidden set of the live categories each account
    // sees in its Guide, kept apart from anything a sync writes (services/guideCategories.mts). A category with no row
    // is shown, after the ordered ones; a row whose category the admin removed is simply never matched.
    db.exec(`
        CREATE TABLE IF NOT EXISTS account_guide_categories (
            user_id INTEGER NOT NULL,
            source_id INTEGER NOT NULL,
            category_id TEXT NOT NULL,
            hidden INTEGER NOT NULL DEFAULT 0,
            position INTEGER NOT NULL,
            PRIMARY KEY (user_id, source_id, category_id)
        );
        CREATE TABLE IF NOT EXISTS account_guide_category_revs (
            user_id INTEGER PRIMARY KEY,
            rev INTEGER NOT NULL
        );
    `);

    // Sport fixtures (0161, C-I): ESPN's real kickoff/session times, so live-vs-replay does not
    // have to guess from the guide alone (services/sportsFixtures.js). One row per competition
    // (an event, or one of an F1 event's sessions); `data` is the provider-shaped JSON record.
    // Kept in SQLite, not just memory, so a restart or an ESPN outage does not lose the last good
    // fetch - a stale row is still better than none until the next refresh succeeds.
    db.exec(`
        CREATE TABLE IF NOT EXISTS sport_fixtures (
            league TEXT NOT NULL,
            fixture_id TEXT NOT NULL,
            start INTEGER NOT NULL,
            data TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (league, fixture_id)
        );
        CREATE INDEX IF NOT EXISTS idx_sport_fixtures_league_start ON sport_fixtures(league, start);
    `);
    // A league's team roster (names, for fuzzy matching against the guide), cached a day.
    db.exec(`
        CREATE TABLE IF NOT EXISTS sport_fixture_teams (
            league TEXT PRIMARY KEY,
            data TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );
    `);
    // One row per league: the Status page's "Sport fixtures" panel, and why a league's fixtures
    // stopped updating. A failure keeps the league's last good fixtures/teams rows untouched.
    db.exec(`
        CREATE TABLE IF NOT EXISTS sport_fixture_status (
            league TEXT PRIMARY KEY,
            last_attempt_at INTEGER,
            last_success_at INTEGER,
            last_error TEXT,
            last_error_at INTEGER,
            fixture_count INTEGER
        );
    `);
    // #458: the competitions a keyword recording rule was seen in (sportsFixtures.askFor): read while the rule is on
    db.exec('CREATE TABLE IF NOT EXISTS rule_leagues (rule_id INTEGER NOT NULL, league TEXT NOT NULL, PRIMARY KEY (rule_id, league)) WITHOUT ROWID');
    // #458: when each league's days ahead were last read, and when their being out of reach was last told (fixtureWatch.mts)
    db.exec(`
        CREATE TABLE IF NOT EXISTS sport_fixture_reads (
            league TEXT PRIMARY KEY,
            read_at INTEGER NOT NULL,   -- when never answered: since when it is wanted
            warned_at INTEGER,
            answered INTEGER NOT NULL DEFAULT 0
        );
    `);
    // #458: when each answer of a competition's whole season was read (seasonStore.mts; its games are officialGames' own table)
    db.exec(`
        CREATE TABLE IF NOT EXISTS sport_season_reads (
            league TEXT NOT NULL,
            source TEXT NOT NULL,
            dates TEXT NOT NULL,
            read_at INTEGER NOT NULL,
            PRIMARY KEY (league, source, dates)
        );
    `);
    // 0162: the [from, to) window the LAST SUCCESSFUL fetch actually covered, so
    // sportsClassify.fixtureVerdict can tell "ESPN checked this exact moment and found no game"
    // from "ESPN has not checked this moment at all" (a fetch that never ran, or one that covered
    // a different window while today's has been failing) - stale or out-of-window data must never
    // manufacture a replay for a real live game. Only moves on a successful fetch.
    for (const col of ['covered_from INTEGER', 'covered_to INTEGER']) {
        try {
            db.exec(`ALTER TABLE sport_fixture_status ADD COLUMN ${col}`);
        } catch (e) {
            // Column already exists.
        }
    }

    // EPG Programs
    // Optimized for range queries
    db.exec(`
        CREATE TABLE IF NOT EXISTS epg_programs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            channel_id TEXT NOT NULL, -- matches playlist_items.id if possible, or mapping key
            source_id INTEGER NOT NULL,
            start_time INTEGER NOT NULL, -- Unix timestamp (ms)
            end_time INTEGER NOT NULL,   -- Unix timestamp (ms)
            title TEXT,
            description TEXT,
            data JSON
        );
        CREATE INDEX IF NOT EXISTS idx_epg_channel_time ON epg_programs(channel_id, start_time, end_time);
    `);

    // #595: an index on end_time alone, gone. Nearly every programme ends later than now, so it only slowed the searches that
    // took it, and the guide is not stored in its order: removing an old guide wrote five times as much. Best-effort, since
    // it changes no answer: another connection may be writing, and the next start tries again. (An older build makes it again.)
    try {
        db.exec('DROP INDEX IF EXISTS idx_epg_cleanup');
    } catch (e) {
        console.warn('[SQLite] An index no longer used was not removed; the next start tries again:', (e as Error).message);
    }

    // Atomic EPG swaps. A sync used to DELETE the source's programmes and then
    // stream the new feed in, so the guide was empty (and, if the feed failed
    // half-way, stayed partly empty) for the whole of every sync. Instead each
    // sync writes a new generation of rows that nothing reads, then flips
    // epg_state.active_gen in one tiny statement. Readers go through the
    // epg_live view, which only shows each source's active generation. A source
    // with no epg_state row is on generation 0, which is what every row written
    // before generations existed (or inserted directly) has - so those are live
    // without any migration step.
    try {
        db.exec('ALTER TABLE epg_programs ADD COLUMN gen INTEGER NOT NULL DEFAULT 0');
    } catch (e) {
        // Column already exists.
    }
    // 0147: the programme's XMLTV <category> values, as a JSON array of the
    // provider's own strings (trimmed, de-duplicated), NULL when it has none.
    // JSON so SQLite's json_each() can count them (GET /api/sports/categories)
    // and sport recognition (services/sportsEvents.js) reads them as a list.
    try {
        db.exec('ALTER TABLE epg_programs ADD COLUMN categories TEXT');
    } catch (e) {
        // Column already exists.
    }
    // 0152: the programme's XMLTV flags as a bitmask (services/epgParser.js
    // PROGRAMME_FLAGS: previously-shown 1, premiere 2, new 4, live 8), NULL when
    // it has none. Sport events use them to tell a live game from a replay.
    try {
        db.exec('ALTER TABLE epg_programs ADD COLUMN flags INTEGER');
    } catch (e) {
        // Column already exists.
    }
    // A view keeps the column list it was created with, so an epg_live made
    // before 0147 has no `categories` (before 0152 no `flags`): drop it and let
    // it be created again below.
    const liveView = db.prepare<[], { sql: string }>(`SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'epg_live'`).get();
    if (liveView && !(/p\.categories/.test(liveView.sql) && /p\.flags\b/.test(liveView.sql))) db.exec('DROP VIEW epg_live');
    db.exec(`
        CREATE TABLE IF NOT EXISTS epg_state (
            source_id INTEGER PRIMARY KEY,
            active_gen INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_epg_source_gen ON epg_programs(source_id, gen);
        CREATE VIEW IF NOT EXISTS epg_live AS
            SELECT p.id, p.channel_id, p.source_id, p.start_time, p.end_time, p.title, p.description, p.data, p.categories, p.flags
            FROM epg_programs p
            LEFT JOIN epg_state s ON s.source_id = p.source_id
            WHERE p.gen = COALESCE(s.active_gen, 0);
    `);

    // Sync Status
    db.exec(`
        CREATE TABLE IF NOT EXISTS sync_status (
            source_id INTEGER NOT NULL,
            type TEXT NOT NULL, -- 'live', 'vod', 'series', 'epg'
            last_sync INTEGER NOT NULL,
            status TEXT, -- 'success', 'error', 'syncing'
            error TEXT,
            PRIMARY KEY (source_id, type)
        );
    `);

    // Devices
    //
    // A TV cannot reasonably have a password typed into it with a remote, so
    // clients pair instead: the device shows a short code, an already
    // signed-in user approves it, and the device receives a long-lived token.
    // The token is an ordinary JWT carrying a deviceId, so the existing auth
    // path validates it unchanged; the row here exists so devices can be
    // listed and revoked.
    db.exec(`
        CREATE TABLE IF NOT EXISTS devices (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            name TEXT,
            platform TEXT,
            created_at INTEGER NOT NULL,
            last_seen_at INTEGER,
            revoked_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

        CREATE TABLE IF NOT EXISTS pairing_codes (
            code TEXT PRIMARY KEY,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            name TEXT,
            platform TEXT,
            device_id TEXT,      -- set once approved
            token TEXT,          -- collected once by the device, then cleared
            approved_at INTEGER
        );
    `);
    // #19 (0363): what the device's app says it is (X-PigTV-Client), on its last request and when it asked to pair.
    for (const table of ['devices', 'pairing_codes']) {
        try { db.exec(`ALTER TABLE ${table} ADD COLUMN app_client TEXT`); } catch (e) { /* present */ }
    }

    // An unreleased version of `push_seen` kept the address itself: a database that ran it starts that table again.
    const seen = db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('push_seen')").all();
    if (seen.length && !seen.some(c => c.name === 'digest')) db.exec('DROP TABLE push_seen');

    // App alerts (services/alerts.mts). `push_devices`: where Apple reaches an app that asked for alerts, by the id the app
    // made for itself. `alert_prefs`: an account's switches and quiet hours. `alert_facts`: what has been looked at, so
    // nothing is told twice. `alerts` and `alert_sends`: what is told to whom, written before it is sent.
    db.exec(`
        CREATE TABLE IF NOT EXISTS push_devices (
            install_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            epoch INTEGER NOT NULL,       -- the account's sign-in epoch when it registered
            device_id TEXT,               -- the paired device it signed in as; null after a password sign-in
            token TEXT NOT NULL UNIQUE,   -- Apple's address for it: never logged, never sent to a client
            name TEXT,
            platform TEXT NOT NULL,
            enabled INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            seq INTEGER NOT NULL DEFAULT 0  -- the app's number for that write
        );
        CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices(user_id);
        -- an app's id it has removed, and the number it did so with: a registration from before it is refused
        CREATE TABLE IF NOT EXISTS push_retired (install_id TEXT NOT NULL, user_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (install_id, user_id));
        -- the highest number each address has registered with, kept after its row has gone: a digest, not the address
        CREATE TABLE IF NOT EXISTS push_seen (digest TEXT PRIMARY KEY, user_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS alert_prefs (user_id TEXT PRIMARY KEY, data TEXT NOT NULL);
        -- "Remind me": a game an account asked to be told of, by its ESPN id
        CREATE TABLE IF NOT EXISTS game_reminders (user_id TEXT NOT NULL, game_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, game_id));
        CREATE TABLE IF NOT EXISTS alert_facts (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
        -- a problem of the server's own that an alert is, or will be, about: open, or over and still to be told as such
        CREATE TABLE IF NOT EXISTS alert_episodes (key TEXT PRIMARY KEY, kind TEXT NOT NULL, since INTEGER NOT NULL, text TEXT NOT NULL,
            good INTEGER,                 -- since when it looks mended, until it has for long enough
            over INTEGER NOT NULL);
        -- a game that changed: what was last told of it (or was so all along), how it is now and since when (JSON: start, settled, state)
        CREATE TABLE IF NOT EXISTS alert_games (game_id TEXT PRIMARY KEY, known TEXT NOT NULL, at INTEGER NOT NULL, seen TEXT NOT NULL, since INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS alerts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            uuid TEXT NOT NULL,           -- what lets Apple replace an alert already shown
            user_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            items TEXT NOT NULL,          -- JSON: what it is about; its words are made when it is sent
            rev INTEGER NOT NULL DEFAULT 1,
            urgent INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            not_before INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_alerts_user ON alerts(user_id, kind, created_at);
        CREATE TABLE IF NOT EXISTS alert_sends (
            alert_id INTEGER NOT NULL,
            install_id TEXT NOT NULL,
            state TEXT NOT NULL,          -- pending | sent | dropped | refused
            attempts INTEGER NOT NULL DEFAULT 0,
            next_at INTEGER NOT NULL,
            PRIMARY KEY (alert_id, install_id)
        );
        CREATE INDEX IF NOT EXISTS idx_alert_sends_due ON alert_sends(state, next_at);
    `);
    try { db.exec('ALTER TABLE push_devices ADD COLUMN seq INTEGER NOT NULL DEFAULT 0'); } catch (e) { /* present */ }

    // User Favorites (per-user)
    db.exec(`
        CREATE TABLE IF NOT EXISTS favorites (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            source_id INTEGER NOT NULL,
            item_id TEXT NOT NULL,
            item_type TEXT NOT NULL, -- 'channel', 'movie', 'series'
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, source_id, item_id, item_type)
        );
        CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id);
        CREATE INDEX IF NOT EXISTS idx_favorites_user_type ON favorites(user_id, item_type);
    `);

    // Which channel this favourite is FOR, as opposed to which line of the playlist
    // it sat on when it was made. item_id stays, both as the fallback for a row whose
    // channel cannot be resolved and as a record of what was originally favourited.
    try {
        db.exec('ALTER TABLE favorites ADD COLUMN stable_id TEXT');
    } catch (e) {
        // Column already exists.
    }

    normalizeFavoriteIds();
    dropFilmsAndSeries();
    dropUnused();
    backfillStableIds();
    backfillFavoriteIdentities();

    console.log('[SQLite] Schema initialized');
}

/**
 * #270: films and series are no longer downloaded, and nothing read what earlier syncs stored. Once per
 * database (meta `films_series_cleanup`): their rows, their category rows and the unused watch_history table
 * go. Favourites are left alone.
 */
export function dropFilmsAndSeries(): number {
    if (db.prepare(`SELECT 1 FROM meta WHERE key = 'films_series_cleanup'`).get()) return 0;
    let removed = 0;
    db.transaction(() => {
        // Per source, so the (source_id, type) indexes serve each delete on a large table.
        const items = db.prepare(`DELETE FROM playlist_items WHERE source_id = ? AND type IN ('movie', 'series')`);
        const cats = db.prepare(`DELETE FROM categories WHERE source_id = ? AND type IN ('movie', 'series')`);
        for (const { source_id: sourceId } of db.prepare<[], { source_id: number }>('SELECT DISTINCT source_id FROM playlist_items').all()) removed += items.run(sourceId).changes;
        for (const { source_id: sourceId } of db.prepare<[], { source_id: number }>('SELECT DISTINCT source_id FROM categories').all()) removed += cats.run(sourceId).changes;
        db.exec('DROP INDEX IF EXISTS idx_history_user_updated; DROP INDEX IF EXISTS idx_history_user_item; DROP TABLE IF EXISTS watch_history;');
        db.prepare(`INSERT INTO meta (key, value) VALUES ('films_series_cleanup', ?)`).run(String(Date.now()));
    })();
    if (removed) console.log(`[SQLite] Removed ${removed} stored film and series row(s)`);
    return removed;
}

// 1162: what no code reads or writes (films and series left them behind); Mark, 21 Dec: "drop anything that's not used".
const UNUSED_COLUMNS: Record<string, string[]> = {
    playlist_items: ['parent_id', 'container_extension', 'rating', 'year', 'added_at', 'is_favorite'],
    categories: ['parent_id']
};
// The admin keyword list D-57 retired, and the plays noted for "recently watched" (its last reader went in 1161; Mark
// chose "Drop it", 21 Dec). A release before 1162 makes channel_history again, empty, and works.
const UNUSED_TABLES = ['sports_follow', 'channel_history'];
// #597: only while it is empty: what an older server left out of a list counts as part of it at that list's next sync
// (syncChecks.storedLines, which works without the table).
const UNUSED_WHEN_EMPTY = ['import_exclusion_stats'];

/**
 * Drop UNUSED_COLUMNS and UNUSED_TABLES (and what #597 found) from a database that still has them. Looks at the schema on every start instead of a done mark, so it finds nothing on a new database and works again
 * after a rollback and a return. The previous releases never name the columns, so they run on the result. All or nothing, and
 * a failure (a full disk) only leaves them there: it never stops the database opening.
 *
 * Codex round 1: nothing goes without a copy of the database taken by this same start, which is the pre-migration one the
 * first start on a new build makes (dbBackup.beforeMigrations; one that failed is tried again at the next start). With
 * backups off (PIGTV_DB_BACKUPS=0), or when the drop itself fails, everything stays until a later build's first start.
 */
export function dropUnused(): string[] {
    const columns = Object.entries(UNUSED_COLUMNS).flatMap(([table, unused]) => {
        const present = new Set(db.prepare<[string], { name: string }>('SELECT name FROM pragma_table_info(?)').all(table).map(c => c.name));
        return unused.filter(c => present.has(c)).map((column): [string, string] => [table, column]);
    });
    const has = (name: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
    const tables = [...UNUSED_TABLES.filter(has), ...UNUSED_WHEN_EMPTY.filter(name => has(name) && !db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get())];
    // #597: the ad markers of recordings deleted before a deletion took them along. A recording's number is never given again.
    const lost = 'FROM recording_markers WHERE recording_id NOT IN (SELECT id FROM recordings)';
    const markers = has('recording_markers') && has('recordings') ? db.prepare<[], { n: number }>(`SELECT COUNT(*) AS n ${lost}`).get()!.n : 0;
    const dropped = [...columns.map(c => c.join('.')), ...tables, ...(markers ? [`${markers} ad markers of deleted recordings`] : [])];
    if (!dropped.length) return dropped;
    if (!copied) {
        console.log(`[SQLite] Kept, though nothing uses them, because this start made no copy of the database: ${dropped.join(', ')}`);
        return [];
    }
    try {
        db.transaction(() => {
            for (const [table, column] of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
            for (const table of tables) db.exec(`DROP TABLE ${table}`);
            if (markers) db.exec(`DELETE ${lost}`);
        })();
    } catch (err) {
        console.warn('[SQLite] Could not drop what nothing uses; they stay for now:', (err as Error).message);
        return [];
    }
    console.log(`[SQLite] Dropped what nothing uses: ${dropped.join(', ')}`);
    return dropped;
}

/**
 * Fill stable_id for rows that predate the column, so the identity is available
 * without waiting for the next provider sync.
 *
 * Only touches rows where it is still NULL, so it costs one indexed scan on an
 * already-migrated database and runs on every start rather than being tracked
 * as a one-off. It derives from stream_url and the data blob exactly as the
 * sync does - an M3U sync leaves stream_url empty and keeps the URL in the blob.
 *
 * Kept by D-57 (#270): not one-time. An EPG sync writes its `epg_channel` rows with no stable_id and the
 * XMLTV <url> in the blob, and this fills them at the next start.
 */
export function backfillStableIds(): void {
    const rows = db.prepare<[], { id: number; stream_url: string | null; data: string | null }>('SELECT id, stream_url, data FROM playlist_items WHERE stable_id IS NULL').all();
    if (!rows.length) return;

    const update = db.prepare('UPDATE playlist_items SET stable_id = ? WHERE id = ?');
    let filled = 0;
    db.transaction(() => {
        for (const r of rows) {
            let url = r.stream_url;
            if (!url) {
                try { const d = JSON.parse(r.data || '{}'); url = d.url || d.stream_url || null; } catch { url = null; }
            }
            const stable = stableChannelId(url);
            if (stable === null) continue;   // a placeholder row with no URL keeps NULL
            update.run(stable, r.id);
            filled++;
        }
    })();
    // Rows with no URL stay NULL and are re-examined on every start; there are
    // few of them and they are cheap. Only say something when something changed.
    if (filled) console.log(`[SQLite] Derived a stable id for ${filled} of ${rows.length} channel row(s)`);
}

/**
 * Point existing channel favourites at a channel identity rather than a playlist
 * position, by looking up the row they currently name.
 *
 * What this cannot do is undo drift that has already happened. A favourite made
 * before a reorder now names whatever moved into that position, and this records
 * exactly that - there is nothing left to say what was originally meant. It stops
 * the drift; it does not repair it. Worth re-checking favourites once after this
 * first runs.
 *
 * Only touches rows where stable_id is still NULL, so it is cheap on every start.
 * Kept by D-57 (#270): not one-time. favorites.add() writes NULL for a channel the playlist does not (yet)
 * list with an identity, which this fills once it does.
 */
export function backfillFavoriteIdentities(): void {
    const rows = db.prepare<[], { id: number; stable_id: string }>(`
        SELECT f.id, p.stable_id
        FROM favorites f
        JOIN playlist_items p ON p.source_id = f.source_id AND p.item_id = f.item_id
        WHERE f.stable_id IS NULL AND p.stable_id IS NOT NULL
    `).all();
    if (!rows.length) return;

    const update = db.prepare('UPDATE favorites SET stable_id = ? WHERE id = ?');
    db.transaction(() => {
        for (const r of rows) update.run(r.stable_id, r.id);
    })();
    console.log(`[SQLite] Pointed ${rows.length} favourite(s) at a channel identity instead of a playlist position`);
}

/**
 * Rewrite channel favourites stored under the web app's composite id
 * (m3u_<src>_<item>) to the canonical bare id, merging with a bare row that
 * already exists. Idempotent and cheap - it only looks at rows that still carry
 * a prefix - so it runs on every start rather than being tracked as a one-off.
 * Kept by D-57 (#270): favorites.add() strips one prefix, so an id sent with two still arrives with one.
 */
function normalizeFavoriteIds(): void {
    const rows = db.prepare<[], { id: number; user_id: number; source_id: number; item_id: string }>(`
        SELECT id, user_id, source_id, item_id FROM favorites
        WHERE item_type = 'channel' AND (substr(item_id, 1, 4) = 'm3u_' OR substr(item_id, 1, 7) = 'xtream_')
    `).all().filter(r => COMPOSITE.test(r.item_id));
    if (!rows.length) return;

    const insertBare = db.prepare(`
        INSERT OR IGNORE INTO favorites (user_id, source_id, item_id, item_type, created_at)
        SELECT user_id, source_id, ?, item_type, created_at FROM favorites WHERE id = ?
    `);
    const remove = db.prepare('DELETE FROM favorites WHERE id = ?');
    db.transaction(() => {
        for (const r of rows) {
            insertBare.run(bareChannelId(r.item_id), r.id);
            remove.run(r.id);
        }
    })();
    console.log(`[SQLite] Normalised ${rows.length} channel favourite id(s) to the bare form`);
}

// ============================================================
// Favorites CRUD Operations
// ============================================================
/**
 * The identity of the channel a caller is naming, from whichever id it used.
 * Null when the channel is not in the playlist (an unknown id, or a source that
 * has not synced), in which case callers fall back to matching on item_id - the
 * behaviour before identities existed.
 */
function identityOf(sourceId: Id, itemId: string, itemType = 'channel'): string | null {
    if (itemType !== 'channel') return null;
    const row = db.prepare<[Id, string], { stable_id: string | null }>(
        'SELECT stable_id FROM playlist_items WHERE source_id = ? AND item_id = ? LIMIT 1'
    ).get(sourceId, bareChannelId(itemId));
    return row?.stable_id || null;
}

/** A row id as a route or a stored row gives it. */
type Id = number | string;

export const favorites = {
    add(userId: Id, sourceId: Id, itemId: string, itemType = 'channel'): boolean {
        const db = getDb();
        if (itemType === 'channel') itemId = bareChannelId(itemId);
        const stable = identityOf(sourceId, itemId, itemType);
        // item_id is still written: it says what was favourited at the time, and it
        // is what matching falls back to when the channel has no identity.
        const stmt = db.prepare(`
            INSERT OR IGNORE INTO favorites (user_id, source_id, item_id, item_type, stable_id)
            VALUES (?, ?, ?, ?, ?)
        `);
        const result = stmt.run(userId, sourceId, itemId, itemType, stable);
        return result.changes > 0;
    },

    remove(userId: Id, sourceId: Id, itemId: string, itemType = 'channel'): boolean {
        const db = getDb();
        if (itemType === 'channel') itemId = bareChannelId(itemId);
        const stable = identityOf(sourceId, itemId, itemType);
        // Unfavouriting a channel listed in two categories removes it from both:
        // they are one channel, and leaving the other copy starred would be a
        // button that visibly does nothing.
        const stmt = stable
            ? db.prepare(`DELETE FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = ?
                            AND ((stable_id IS NOT NULL AND stable_id = ?) OR (stable_id IS NULL AND item_id = ?))`)
            : db.prepare('DELETE FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = ? AND stable_id IS NULL AND item_id = ?');
        const result = stable
            ? stmt.run(userId, sourceId, itemType, stable, itemId)
            : stmt.run(userId, sourceId, itemType, itemId);
        return result.changes > 0;
    },

    /** What a write by position answers when it would have taken another favourite's place. */
    HELD: 'Another favourite, missing from the channel list right now, still holds this place. Try again after the next channel update.',

    /** Whether the position itself is a favourite: a row there with no identity (one with an identity is another channel's). */
    savedAt(userId: Id, sourceId: Id, itemId: string): boolean {
        return !!getDb().prepare("SELECT 1 FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = 'channel' AND item_id = ? AND stable_id IS NULL")
            .get(userId, sourceId, bareChannelId(itemId));
    },

    /** The identity of the channel at a (bare or composite) position now, or null when it has none or nothing is there. */
    identityAt(sourceId: Id, itemId: string): string | null {
        return identityOf(sourceId, bareChannelId(itemId), 'channel');
    },

    /** Codex r7/r8 (#377): where the channel with this identity sits in the lineup now (its bare id), or null. */
    currentItemId(sourceId: Id, stableId: string | number): string | null {
        const row = getDb().prepare<[Id, string], { item_id: string }>("SELECT item_id FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ? LIMIT 1").get(sourceId, String(stableId));
        return row ? row.item_id : null;
    },

    /**
     * Codex r8 (#377): an identified favourite: the channel with `stableId`, at `itemId` (its current position, which the
     * route resolved). A reorder recycles positions, so another identified row of this user and source may still hold
     * that position: it is re-pointed to its own identity's current position first (deleted when that identity has
     * gone). A legacy row at the position with no identity is the same favourite and takes the identity. Existing
     * columns only: no schema change. Returns whether the favourite exists afterwards.
     * `keepUnlisted` (a client that sent the position only): a favourite in the way whose channel is not listed now is
     * kept, and the write refused, since the channel may only be missing for a while.
     */
    addIdentified(userId: Id, sourceId: Id, identity: string | number, itemId: string, itemType = 'channel', { keepUnlisted = false } = {}): { ok: boolean; error?: string } {
        const db = getDb();
        const stableId = String(identity);
        const rowAt = (pos: string) => db.prepare<[Id, Id, string, string], { id: number; stable_id: string | null }>('SELECT id, stable_id FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = ? AND item_id = ?')
            .get(userId, sourceId, itemType, pos);
        const has = (sid: string, except = -1): boolean => !!db.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = ? AND stable_id = ? AND id <> ?')
            .get(userId, sourceId, itemType, sid, except);
        const drop = (id: number) => db.prepare('DELETE FROM favorites WHERE id = ?').run(id);
        try {
            db.transaction(() => {
                if (has(stableId)) return;
                // Codex r8 fix: free the position iteratively (one row per position: a chain). Each favourite still listed
                // under another identity moves to where its channel is now; the moves run from the far end of the chain.
                // No depth cap; a cycle (or a favourite that cannot move) rolls the whole write back.
                const moves: [id: number, to: string][] = [];
                const visited = new Set([itemId]);
                let pos = itemId, owner: string = stableId;
                for (;;) {
                    const row = rowAt(pos);
                    if (!row || row.stable_id === owner) break;
                    if (row.stable_id === null || row.stable_id === undefined) {
                        if (pos !== itemId) drop(row.id); // a position favourite of the channel moving here: one row for it
                        break; // at the target itself: adopted below
                    }
                    if (has(row.stable_id, row.id)) { drop(row.id); break; } // a duplicate of a favourite already kept
                    const moved = favorites.currentItemId(sourceId, row.stable_id);
                    if (!moved && keepUnlisted) throw Object.assign(new Error(favorites.HELD), { favouriteConflict: true });
                    if (!moved) { drop(row.id); break; } // its channel is no longer listed: the library cannot show it here
                    if (visited.has(moved)) throw Object.assign(new Error('Your favourites could not be rearranged. Refresh the list and try again.'), { favouriteConflict: true });
                    visited.add(moved);
                    moves.push([row.id, moved]);
                    pos = moved;
                    owner = row.stable_id;
                }
                for (let i = moves.length - 1; i >= 0; i--) db.prepare('UPDATE favorites SET item_id = ? WHERE id = ?').run(moves[i]![1], moves[i]![0]);
                const legacy = rowAt(itemId);
                if (legacy && (legacy.stable_id === null || legacy.stable_id === undefined)) db.prepare('UPDATE favorites SET stable_id = ? WHERE id = ?').run(stableId, legacy.id);
                else db.prepare('INSERT OR IGNORE INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, ?, ?)')
                    .run(userId, sourceId, itemId, itemType, stableId);
                if (!has(stableId)) throw Object.assign(new Error('The favourite could not be saved. Try again.'), { favouriteConflict: true });
            })();
        } catch (err) {
            if ((err as { favouriteConflict?: boolean }).favouriteConflict) return { ok: false, error: (err as Error).message };
            throw err;
        }
        return { ok: has(stableId) };
    },

    /**
     * Codex r8 (#377): an identified unfavourite: the rows with that identity, and legacy rows with no identity at EVERY
     * position the server lists that channel at now (a channel can be listed twice), in one transaction; never the
     * caller's position.
     */
    removeIdentified(userId: Id, sourceId: Id, stableId: string | number, itemType = 'channel'): boolean {
        const db = getDb();
        let changes = 0;
        db.transaction(() => {
            changes += db.prepare('DELETE FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = ? AND stable_id = ?')
                .run(userId, sourceId, itemType, String(stableId)).changes;
            const positions = db.prepare<[Id, string], { item_id: string }>("SELECT DISTINCT item_id FROM playlist_items WHERE source_id = ? AND type = 'live' AND stable_id = ?").all(sourceId, String(stableId));
            const legacy = db.prepare('DELETE FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = ? AND stable_id IS NULL AND item_id = ?');
            for (const p of positions) changes += legacy.run(userId, sourceId, itemType, p.item_id).changes;
        })();
        return changes > 0;
    },

    /** A favourite by the identity it was starred with (its channel may have no current row). */
    removeByIdentity(userId: Id, sourceId: Id, stableId: string, itemType = 'channel'): boolean {
        return getDb().prepare('DELETE FROM favorites WHERE user_id = ? AND source_id = ? AND item_type = ? AND stable_id = ?')
            .run(userId, sourceId, itemType, stableId).changes > 0;
    }
};
