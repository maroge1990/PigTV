// #653: the recorder is tried until it runs, and the health check and Status say while it does not. #664: what the start
// itself switches on (server/index.mts), which no test noticed missing. The real server, on a database of its own.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { startServer, stopServer } = require('./helpers/server');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const env = { JWT_SECRET: 'test-only-signing-key-not-used-outside-fixtures-12345', PIGTV_SPORT_FIXTURES: '0', PIGTV_DB_BACKUPS: '0' };
const sandbox = serverSandbox('recorder-start', { web: true });
after(() => removeSandbox(sandbox));

/** Change one thing in the sandbox's copy of a server file. */
function edit(file, from, to) {
    const at = path.join(sandbox, 'server', file), text = fs.readFileSync(at, 'utf8');
    assert.ok(text.includes(from), `${file} still has: ${from}`);
    fs.writeFileSync(at, text.replace(from, () => to));
}
edit('services/recorderStart.mts', 'const RETRY_MS = 30 * 1000;', 'const RETRY_MS = 500;');
edit('services/alerts.mts', 'function start(): void {', "function start(): void {\n    console.log('[test] alerts started');");

edit('db/sqlite.mts', 'export function getDb(): Db {', "export function getDb(): Db {\n    if (fs.existsSync(dataDir + '/broken')) throw new Error('disk I/O error');");

async function until(what, ask, ms = 40000) {
    const end = Date.now() + ms;
    for (;;) {
        const got = await ask();
        if (got) return got;
        if (Date.now() > end) assert.fail(`never happened: ${what}`);
        await new Promise(r => setTimeout(r, 100));
    }
}
const health = async (server) => (await fetch(`${server.base}/api/health`)).json();

test('a start switches on the recorder, the app alerts and the guide update timer', async () => {
    const server = await startServer({ cwd: sandbox, env });
    try {
        await until('the recorder runs', async () => (await health(server)).recorder === true);
        await until('alerts are started', () => server.output().includes('[test] alerts started'));
        await until('the guide timer is set', () => server.output().includes('[Sync] Next scheduled sync at:'));
        // and the health check fails only when the database does not answer
        const broken = path.join(sandbox, 'data/broken');
        fs.writeFileSync(broken, '');
        const answer = await fetch(`${server.base}/api/health`);
        fs.rmSync(broken);
        assert.equal(answer.status, 503);
        assert.equal((await answer.json()).ok, false);
    } finally { await stopServer(server); }
});

test('#653: a database it cannot write to at the first start of a build: said, and the recorder runs once it can', async () => {
    const file = path.join(sandbox, 'data/content.db');
    const other = new Database(file);
    let server;
    try {
        // something this build still has to add, and another program holding the file
        other.exec('DROP INDEX idx_categories_lookup; BEGIN IMMEDIATE');
        server = await startServer({ cwd: sandbox, env });
        await until('health says it is not running', async () => (await health(server)).recorder === false);
        const login = await fetch(`${server.base}/api/health`);
        assert.equal(login.status, 200, 'TV goes on: only a dead database fails the check');
        assert.match(server.output(), /The recorder is NOT running, so nothing records: database is locked/);
        other.exec('COMMIT');
        await until('the recorder runs', async () => (await health(server)).recorder === true);
        assert.ok(other.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_categories_lookup'").get(), 'and the database is whole');
    } finally {
        if (other.inTransaction) other.exec('ROLLBACK');
        other.close();
        await stopServer(server);
    }
});

for (const [table, column] of [['push_devices', 'seq'], ['recording_rules', 'asked_at']]) test(`#653: a column that could not be added is not taken for one that is there (${table})`, async () => {
    const other = new Database(path.join(sandbox, 'data/content.db'));
    const has = () => other.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = '${column}'`).get() !== undefined;
    let server;
    try {
        other.exec(`ALTER TABLE ${table} DROP COLUMN ${column}; BEGIN IMMEDIATE`);
        server = await startServer({ cwd: sandbox, env });
        await until('health says it is not running', async () => (await health(server)).recorder === false);
        other.exec('COMMIT');
        await until('the recorder runs', async () => (await health(server)).recorder === true);
        assert.ok(has(), 'and the database is whole');
    } finally {
        if (other.inTransaction) other.exec('ROLLBACK');
        other.close();
        await stopServer(server);
    }
});
