// A database that ran a build whose push_seen kept the address itself can still take a registration.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const Database = require('better-sqlite3');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('alerts-migrate');
after(() => removeSandbox(sandbox));

test('an older push_seen table is started again with the digest', () => {
    const { DB_FILE } = require(path.join(sandbox, 'server', 'appRoot.mts')).default;
    const sqlite = path.join(sandbox, 'server', 'db', 'sqlite.mts');
    execFileSync(process.execPath, ['-e', `require(${JSON.stringify(sqlite)}).getDb()`]); // a database as this build leaves it
    const old = new Database(DB_FILE);
    old.exec("DROP TABLE push_seen; CREATE TABLE push_seen (token TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL); INSERT INTO push_seen VALUES ('ab', 1, 0)");
    old.close();
    const db = require(sqlite).getDb();
    const columns = db.prepare("SELECT name FROM pragma_table_info('push_seen')").all().map(c => c.name);
    assert.deepEqual(columns, ['digest', 'user_id', 'seq', 'at']);
});
