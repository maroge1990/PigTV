// 1162: the columns and tables nothing uses are dropped from an existing database at start-up, once a copy of it is
// made, its rows kept; a failure leaves the database as it was and never stops it opening.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const Database = require('better-sqlite3');
const { serverSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('unused-schema');
fs.mkdirSync(path.join(sandbox, 'data'), { recursive: true });
delete process.env.PIGTV_DB_BACKUPS; // the drop needs the copy the start takes

const GONE = { playlist_items: ['parent_id', 'container_extension', 'rating', 'year', 'added_at', 'is_favorite'], categories: ['parent_id'] };

// The tables as releases before 1162 created them (comments included: SQLite rewrites this text to drop a column).
const old = new Database(path.join(sandbox, 'data', 'content.db'));
old.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO meta (key, value) VALUES ('schema_build', '1135'), ('films_series_cleanup', '1');
    CREATE TABLE categories (
        id TEXT PRIMARY KEY, -- Composite key: sourceId:categoryId
        source_id INTEGER NOT NULL,
        category_id TEXT NOT NULL,
        type TEXT NOT NULL, -- 'live', 'movie', 'series'
        name TEXT NOT NULL,
        parent_id TEXT, -- For nested categories
        is_hidden INTEGER DEFAULT 0,
        sort_order INTEGER, -- First-seen position in source file
        data JSON -- Extra provider data
    );
    CREATE TABLE playlist_items (
        id TEXT PRIMARY KEY, -- Composite key: sourceId:itemId
        source_id INTEGER NOT NULL,
        item_id TEXT NOT NULL, -- Original ID from provider
        type TEXT NOT NULL, -- 'live', 'movie', 'series', 'episode'
        name TEXT NOT NULL,
        category_id TEXT, -- maps to categories.category_id (not our composite id)
        parent_id TEXT, -- For episodes -> series_id

        -- Common Media Fields
        stream_icon TEXT,
        stream_url TEXT, -- Direct link if available
        container_extension TEXT,

        -- VOD/Series Specific
        rating REAL,
        year TEXT,
        added_at TEXT,

        -- App State
        is_hidden INTEGER DEFAULT 0,
        is_favorite INTEGER DEFAULT 0,

        sort_order INTEGER, -- Position in source file (M3U line number); NULL for Xtream

        data JSON -- Full original JSON object
    );
    ALTER TABLE playlist_items ADD COLUMN stable_id TEXT;
    ALTER TABLE playlist_items ADD COLUMN tvg_id TEXT;
    INSERT INTO categories VALUES ('1:5', 1, '5', 'live', 'News', 'x', 0, 3, '{"a":1}');
    INSERT INTO playlist_items VALUES ('1:20', 1, '20', 'live', 'BBC One', '5', 'p', 'http://x/i.png', 'http://x/20.ts', 'mkv', 7.5,
        '2020', '1', 1, 1, 4, '{"b":2}', 'st20', 'bbc.one');
    CREATE TABLE sports_follow (position INTEGER PRIMARY KEY, keyword TEXT NOT NULL);
    INSERT INTO sports_follow VALUES (0, 'NFL');
    CREATE TABLE channel_history (user_id TEXT NOT NULL, source_id INTEGER NOT NULL, channel_item_id TEXT NOT NULL, channel_name TEXT,
        watched_at INTEGER NOT NULL, play_count INTEGER DEFAULT 1, PRIMARY KEY (user_id, source_id, channel_item_id));
    CREATE INDEX idx_channel_history_recent ON channel_history(user_id, watched_at DESC);
    INSERT INTO channel_history VALUES ('1', 1, '20', 'BBC One', 1, 1);
`);
old.close();

/**
 * The server as its next start loads it: a second copy of the code on the same data folder, because Node never loads a
 * TypeScript module again (docs/architecture/typescript.md).
 */
let starts = 0;
const nextStart = () => {
    const root = path.join(sandbox, `start-${++starts}`);
    fs.mkdirSync(root);
    fs.cpSync(path.join(sandbox, 'server'), path.join(root, 'server'), { recursive: true });
    fs.copyFileSync(path.join(sandbox, 'package.json'), path.join(root, 'package.json'));
    for (const shared of ['data', 'node_modules']) fs.symlinkSync(path.join(sandbox, shared), path.join(root, shared), 'junction');
    return require(path.join(root, 'server/db/sqlite.mts'));
};
let sqlite = require(path.join(sandbox, 'server/db/sqlite.mts'));
const columns = table => sqlite.getDb().prepare('SELECT name FROM pragma_table_info(?)').all(table).map(c => c.name);
const hasTable = name => !!sqlite.getDb().prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);
const backups = path.join(sandbox, 'data', 'backups');
const copies = () => (fs.existsSync(backups) && fs.statSync(backups).isDirectory() ? fs.readdirSync(backups).filter(f => f.endsWith('.db')) : []);
after(() => { sqlite.getDb().close(); fs.rmSync(sandbox, { recursive: true, force: true }); });

const build = require(path.join(sandbox, 'server/version.mts')).default.build;
const recorded = () => sqlite.getDb().prepare(`SELECT value FROM meta WHERE key = 'schema_build'`).get().value;
const history = () => sqlite.getDb().prepare('SELECT channel_name FROM channel_history').all().map(r => r.channel_name);
/** Close it and open it as the next start does; `from`: as if that build had it last. */
const restart = (from = null) => {
    if (from) sqlite.getDb().prepare(`UPDATE meta SET value = ? WHERE key = 'schema_build'`).run(from);
    sqlite.getDb().close();
    sqlite = nextStart();
    sqlite.getDb();
};

test('Codex round 1: no copy, no drop: a failed backup, or backups switched off, leaves everything there', () => {
    process.env.PIGTV_DB_BACKUPS = '0';
    assert.deepEqual(history(), ['BBC One'], 'backups are off');
    delete process.env.PIGTV_DB_BACKUPS;
    fs.writeFileSync(backups, 'in the way'); // no copy can be written, while the database itself can
    restart('1135');
    assert.deepEqual(history(), ['BBC One'], 'the start whose copy failed kept it');
    assert.ok(columns('playlist_items').includes('rating'));
    assert.equal(recorded(), '1135', 'and the database is not marked with this build, so the next start tries again');
    fs.rmSync(backups);
});

test('the next start takes the copy, drops them, and keeps every row and every other value', () => {
    restart();
    assert.equal(recorded(), build);
    assert.equal(copies().length, 1);
    const copy = new Database(path.join(backups, copies()[0]), { readonly: true });
    assert.equal(copy.prepare('SELECT channel_name FROM channel_history').get().channel_name, 'BBC One', 'the copy has what went');
    copy.close();
    for (const [table, gone] of Object.entries(GONE)) assert.deepEqual(columns(table).filter(c => gone.includes(c)), [], table);
    for (const table of ['sports_follow', 'channel_history']) assert.equal(hasTable(table), false, table);
    assert.deepEqual(sqlite.getDb().prepare('SELECT * FROM playlist_items').all(), [{ id: '1:20', source_id: 1, item_id: '20', type: 'live',
        name: 'BBC One', category_id: '5', stream_icon: 'http://x/i.png', stream_url: 'http://x/20.ts', is_hidden: 1, sort_order: 4,
        data: '{"b":2}', stable_id: 'st20', tvg_id: 'bbc.one' }]);
    assert.deepEqual(sqlite.getDb().prepare('SELECT * FROM categories').all(), [{ id: '1:5', source_id: 1, category_id: '5', type: 'live',
        name: 'News', is_hidden: 0, sort_order: 3, data: '{"a":1}' }]);
    assert.equal(sqlite.getDb().pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(sqlite.dropUnused(), [], 'nothing left for the next start');
});

test('all or nothing: a column that cannot go leaves the others, nothing is thrown, and restarts make no more copies', () => {
    const d = sqlite.getDb();
    d.exec('ALTER TABLE playlist_items ADD COLUMN rating REAL; ALTER TABLE playlist_items ADD COLUMN year TEXT; CREATE INDEX idx_year ON playlist_items(year)');
    assert.deepEqual(sqlite.dropUnused(), [], 'SQLite refuses an indexed column');
    assert.ok(columns('playlist_items').includes('rating') && columns('playlist_items').includes('year'));
    const before = copies();
    for (let i = 0; i < 4; i++) restart();
    assert.deepEqual(copies(), before, 'Codex fix check: retries would push the copy made before the update out');
    sqlite.getDb().exec('DROP INDEX idx_year');
    assert.deepEqual(sqlite.dropUnused(), [], 'a start that made no copy drops nothing');
    restart('1161');
    assert.equal(copies().length, before.length + 1);
    assert.deepEqual(columns('playlist_items').filter(c => ['rating', 'year'].includes(c)), [], 'a later update does it');
});

for (const stamp of ['', `; INSERT INTO meta VALUES ('schema_build', NULL)`]) test(`Codex fix check: a first start that was cut short${stamp && ' (an empty mark)'}, then one whose copy fails, still opens once it holds an account`, () => {
    sqlite.getDb().close();
    const file = path.join(sandbox, 'data', 'content.db');
    for (const f of ['', '-wal', '-shm']) fs.rmSync(file + f, { force: true });
    fs.rmSync(backups, { recursive: true, force: true });
    new Database(file).exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)${stamp}`).close(); // no build in it yet
    fs.writeFileSync(backups, 'in the way');
    const open = () => {
        sqlite = nextStart();
        return sqlite.getDb();
    };
    open().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name) VALUES ('1:1', 1, '1', 'live', 'One')`).run();
    assert.equal(recorded(), build);
    sqlite.getDb().close();
    fs.rmSync(backups);
    assert.equal(open().prepare('SELECT name FROM playlist_items').get().name, 'One');
});

test('#597: the ad markers of deleted recordings and the empty table go, after the copy; a recording\'s own stay, and so does that table with something in it', () => {
    const d = sqlite.getDb();
    d.exec(`DROP TABLE IF EXISTS recordings; DROP TABLE IF EXISTS recording_markers; DROP TABLE IF EXISTS import_exclusion_stats;
        CREATE TABLE recordings (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL);
        CREATE TABLE recording_markers (id INTEGER PRIMARY KEY AUTOINCREMENT, recording_id INTEGER NOT NULL, start_ms INTEGER NOT NULL);
        CREATE TABLE import_exclusion_stats (source_id INTEGER NOT NULL, category_id TEXT NOT NULL, skipped INTEGER NOT NULL);
        INSERT INTO recordings VALUES (7, 'Kept');
        INSERT INTO recording_markers (recording_id, start_ms) VALUES (5, 1), (7, 2), (6, 3), (7, 4);
        INSERT INTO import_exclusion_stats VALUES (1, 'x', 80)`);
    const markers = () => sqlite.getDb().prepare('SELECT recording_id AS r, start_ms AS s FROM recording_markers ORDER BY s').all().map(m => [m.r, m.s]);
    fs.rmSync(backups, { recursive: true, force: true });
    sqlite.dropUnused();
    assert.equal(markers().length, 4, 'no copy made by this start: nothing goes');
    restart('1161');
    assert.equal(copies().length, 1);
    assert.deepEqual(markers(), [[7, 2], [7, 4]]);
    assert.ok(hasTable('import_exclusion_stats'), 'its count is still to be read');
    sqlite.getDb().exec('DELETE FROM import_exclusion_stats');
    restart('1161');
    assert.equal(hasTable('import_exclusion_stats'), false);
    assert.deepEqual(sqlite.dropUnused(), []);
});
