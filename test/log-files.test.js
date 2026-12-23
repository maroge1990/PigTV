const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The log is kept in data/logs/ for 30 days, past the container it was written by.
const SERVER = path.join(__dirname, '../server');
const { writer } = require(path.join(SERVER, 'services/logFiles.mts'));
const DAY = 86400000, T = Date.parse('2026-12-23T10:00:00Z');

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-logs-'));
const names = (dir) => fs.readdirSync(dir).sort();
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

test('a line goes to its day\'s file with its time, readable by its owner only', () => {
    const dir = path.join(folder(), 'logs');
    writer(dir)('one', T);
    writer(dir)('two', T + 1000); // a restart adds to the day
    assert.deepEqual(names(dir), ['pigtv-2026-12-23.log']);
    assert.equal(read(dir, 'pigtv-2026-12-23.log'), '2026-12-23T10:00:00.000Z one\n2026-12-23T10:00:01.000Z two\n');
    assert.equal(fs.statSync(path.join(dir, 'pigtv-2026-12-23.log')).mode & 0o777, 0o600);
});

test('30 days are kept, and nothing else in the folder is touched', () => {
    const dir = folder(), write = writer(dir);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    for (let i = 0; i <= 30; i++) write('x', T + i * DAY);
    const files = names(dir);
    assert.equal(files.length, 31);
    assert.ok(files.includes('notes.txt'));
    assert.ok(!files.includes('pigtv-2026-12-23.log'));
    assert.ok(files.includes('pigtv-2026-12-24.log'));
});

test('a day has a limit and says so, and the oldest days make room', () => {
    const dir = folder(), write = writer(dir, { dayMax: 200, totalMax: 500 });
    for (let i = 0; i < 5; i++) for (let n = 0; n < 20; n++) write('y'.repeat(50), T + i * DAY);
    const files = names(dir);
    assert.ok(files.includes('pigtv-2026-12-27.log'), 'today');
    assert.ok(!files.includes('pigtv-2026-12-23.log'), 'the oldest went');
    const last = read(dir, 'pigtv-2026-12-27.log');
    assert.equal(last.match(/log is full/g).length, 1);
    assert.ok(last.length < 320, String(last.length));
    assert.ok(files.reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0) < 700);
});

test('a folder that cannot be written loses the line and nothing else', () => {
    const file = path.join(folder(), 'in-the-way');
    fs.writeFileSync(file, '');
    writer(file)('z', T);
});

test('what is logged is kept, from worker threads too, with no address or login in it', () => {
    const dir = folder(), secret = 'hunter2secret';
    const url = `http://viewer:${secret}@provider.example:8080/live/viewer/${secret}/441360.ts`;
    const filter = JSON.stringify(path.join(SERVER, 'start/logFilter.mts'));
    const code = `require(${filter}); require(${JSON.stringify(path.join(SERVER, 'services/logFiles.mts'))}).keepIn(${JSON.stringify(dir)});
        console.log('started ' + ${JSON.stringify(url)});
        console.warn('token=${secret}');
        console.log('getaddrinfo ENOTFOUND provider.example');
        const { Worker } = require('node:worker_threads');
        new Worker('require(' + ${JSON.stringify(JSON.stringify(path.join(SERVER, 'start/logFilter.mts')))} + '); console.log("from a worker")', { eval: true });`;
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const text = names(dir).map(f => read(dir, f)).join('');
    assert.match(text, /started \[url removed\]/);
    assert.match(text, /from a worker/);
    assert.match(text, /ENOTFOUND \[host\]/);
    assert.ok(!text.includes(secret) && !text.includes('provider.example'), text);
});

test('the server keeps its log from the start, after the database check', () => {
    const index = fs.readFileSync(path.join(SERVER, 'index.mts'), 'utf8');
    assert.match(index, /databaseGuard\.mts';\nimport '\.\/start\/keepLogs\.mts';/);
    assert.match(fs.readFileSync(path.join(SERVER, 'start/keepLogs.mts'), 'utf8'), /keepIn\(roots\.LOGS_DIR\)/);
});
