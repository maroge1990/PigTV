const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The log is kept in data/logs/ for 30 days, past the container it was written by.
const SERVER = path.join(__dirname, '../server');
const { writer } = require(path.join(SERVER, 'services/logWriterChild.mts'));
const { keptText, scrub, providerValues } = require(path.join(SERVER, 'services/logKeep.mts'));
const DAY = 86400000, T = Date.parse('2026-12-23T10:00:00Z');

const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-logs-'));
const names = (dir) => fs.readdirSync(dir).sort();
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const posix = { skip: process.platform === 'win32' };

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

test('a folder that cannot be written loses lines, and is left alone for a minute', () => {
    const file = path.join(folder(), 'in-the-way');
    fs.writeFileSync(file, '');
    const write = writer(file);
    write('z', T);
    fs.rmSync(file);
    write('still paused', T + 1000);
    assert.ok(!fs.existsSync(file));
    write('again', T + 61000);
    assert.match(read(file, 'pigtv-2026-12-23.log'), /again/);
});

test('a folder that is a link is not written to, and nothing behind it is removed', posix, () => {
    const other = folder(), link = path.join(folder(), 'logs');
    fs.writeFileSync(path.join(other, 'pigtv-2020-01-01.log'), 'theirs');
    fs.symlinkSync(other, link);
    writer(link)('z', T);
    assert.deepEqual(names(other), ['pigtv-2020-01-01.log']);
});

test('a folder swapped for a link between two lines is not written to', posix, () => {
    const dir = path.join(folder(), 'logs'), other = folder(), write = writer(dir);
    write('first', T);
    fs.renameSync(dir, `${dir}-old`);
    fs.symlinkSync(other, dir);
    write('second', T + 1000);
    assert.deepEqual(names(other), []);
});

test('a provider\'s own values go whatever their capitals', () => {
    const values = providerValues([{ url: 'http://MyShow.sh:8080', username: 'View.er+7', password: 'x(y' }]);
    const text = scrub(keptText(['no answer from MyShow.sh, myshow.SH or VIEW.ER+7 X(Y']), values);
    assert.ok(!/myshow|view\.er|x\(y/i.test(text), text);
});

test('a paired device is logged by its account\'s number, not its name', () => {
    assert.ok(!/console\.\w+\([^\n]*username/.test(fs.readFileSync(path.join(SERVER, 'routes/devices.mts'), 'utf8')));
});

test('a file that is a link is not written through; an open file is closed to others', posix, () => {
    const dir = folder(), target = path.join(folder(), 'theirs'), file = path.join(dir, 'pigtv-2026-12-23.log');
    fs.writeFileSync(target, 'theirs');
    fs.symlinkSync(target, file);
    writer(dir)('z', T);
    assert.equal(fs.readFileSync(target, 'utf8'), 'theirs');
    fs.rmSync(file);
    fs.writeFileSync(file, '', { mode: 0o644 });
    writer(dir)('z', T);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('what is kept of a logged call holds no address, login or token, however it was said', () => {
    const user = 'viewer77', secret = 'hunter2secret', host = 'provider.example';
    const url = `http://${user}:${secret}@${host}:8080/live/${user}/${secret}/441360.ts`;
    const values = providerValues([{ url: `http://${host}:8080`, username: user, password: secret }, { url: 'http://tvbox:8000' }]);
    const calls = [
        ['account', { username: user, token: secret }],
        [`play ${encodeURIComponent(url)}`],
        [`play http://${host}/x?password=\n${secret}`],
        [`connect to ${host}:8080 failed for ${user}`],
        ['connect ECONNREFUSED [2001:db8::1]:8080 and tvbox:8000 and other.tv'],
        [`getaddrinfo ENOTFOUND %s`, host],
        ['failed:', Object.assign(new Error(`no answer from ${url} ${secret}`), { code: 'ETIMEDOUT' })],
        [`{"username":"someoneelse","password":"${secret}"}`],
    ];
    for (const args of calls) {
        const text = scrub(keptText(args), values);
        for (const bad of [user, secret, host, '2001:db8', 'tvbox', 'other.tv', 'someoneelse']) assert.ok(!text.includes(bad), `${bad} in ${text}`);
    }
    assert.match(keptText(calls[6]), /^failed: Error ETIMEDOUT/);
    assert.equal(keptText(['[FFmpeg abc] half/of/an/address']), null);
    const plain = '[Recordings] #12 "Show" ended at 10:22:33 after 3 restarts, see data/crashes.jsonl (2026-12-24T10:22:33.000Z)';
    assert.equal(keptText([plain]), plain);
});

const run = (dir, body, extra = '') => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(SERVER, 'start/logFilter.mts'))});
    const logs = require(${JSON.stringify(path.join(SERVER, 'services/logFiles.mts'))}); logs.keepIn(${JSON.stringify(dir)}, () => ['mysecretname']);
    ${extra}
    ${body}`], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'ignore', 'pipe'] });
const all = (dir) => names(dir).map(f => read(dir, f)).join('');

test('what is logged is kept, from worker threads too, and is there once the stop has waited', () => {
    const dir = path.join(folder(), 'logs');
    const worker = JSON.stringify(`require(${JSON.stringify(path.join(SERVER, 'start/logFilter.mts'))}); console.log("from a worker for mysecretname")`);
    const r = run(dir, `console.log('started');
        new (require('node:worker_threads').Worker)(${worker}, { eval: true }).on('exit', () => setTimeout(() => logs.drain(), 100));`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(all(dir), /started/);
    assert.match(all(dir), /from a worker for \*\*\*/);
});

test('a provider saved a moment ago is left out of the very next line', () => {
    const root = folder();
    fs.cpSync(SERVER, path.join(root, 'server'), { recursive: true });
    fs.copyFileSync(path.join(SERVER, '../package.json'), path.join(root, 'package.json'));
    fs.symlinkSync(path.join(SERVER, '../node_modules'), path.join(root, 'node_modules'), 'junction');
    const at = (file) => JSON.stringify(path.join(root, 'server', file));
    const r = spawnSync(process.execPath, ['-e', `require(${at('start/logFilter.mts')}); require(${at('start/keepLogs.mts')});
        const { sources } = require(${at('db.mts')});
        console.log('started'); // the providers have been read once
        sources.create({ type: 'xtream', name: 'n', url: 'http://a.example', username: 'savedname', password: 'savedword' }).then(async (s) => {
            console.log('savedword');
            await sources.update(s.id, { password: 'changedword' });
            console.log('changedword and savedword');
            require(${at('services/providerAccounts.mts')}).noteM3uHeader(s.id, '#EXT-X-CREDENTIALS:[{"dns":"http://b.example","username":"listname","password":"listword"}]');
            console.log('from the list: listname, listword');
            await require(${at('services/logFiles.mts')}).drain();
            process.exit(0);
        });`], { encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    const text = all(path.join(root, 'data', 'logs'));
    assert.match(text, /started/);
    assert.match(text, /\*\*\* and \*\*\*/);
    assert.match(text, /from the list: \*\*\*, \*\*\*/);
    assert.ok(!/savedword|changedword/.test(text), text);
});

test('a start that upgrades the database opens it once and takes one copy of it', () => {
    const root = folder();
    fs.cpSync(SERVER, path.join(root, 'server'), { recursive: true });
    fs.copyFileSync(path.join(SERVER, '../package.json'), path.join(root, 'package.json'));
    fs.symlinkSync(path.join(SERVER, '../node_modules'), path.join(root, 'node_modules'), 'junction');
    const at = (file) => JSON.stringify(path.join(root, 'server', file));
    const start = () => spawnSync(process.execPath, ['-e', `require(${at('start/logFilter.mts')}); require(${at('start/keepLogs.mts')});
        require(${at('db/sqlite.mts')}).getDb();
        require(${at('services/logFiles.mts')}).drain().then(() => process.exit(0));`], { encoding: 'utf8', timeout: 30000 });
    assert.equal(start().status, 0);
    const Database = require('better-sqlite3'), db = new Database(path.join(root, 'data', 'content.db'));
    db.prepare("UPDATE meta SET value = '1200' WHERE key = 'schema_build'").run(); // as an older build left it
    db.close();
    const r = start();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.match(/Opening database/g).length, 1, r.stdout);
    assert.equal(fs.readdirSync(path.join(root, 'data', 'backups')).filter(f => /pre-migration/.test(f)).length, 1);
});

test('a line that arrives after the stop starts no second writer', () => {
    const dir = path.join(folder(), 'logs');
    const cwd = folder();
    const r = spawnSync(process.execPath, ['-e', `const logs = require(${JSON.stringify(path.join(SERVER, 'services/logFiles.mts'))});
        logs.keepIn(${JSON.stringify(dir)});
        logs.keep('before');
        logs.drain().then(() => { new (require('node:worker_threads').BroadcastChannel)('pigtv-kept-log').postMessage('after'); setTimeout(() => process.exit(0), 1000); });`], { encoding: 'utf8', timeout: 30000, cwd });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(cwd), []);
    assert.doesNotMatch(all(dir), /after/);
});

test('logging does not wait for a writer that has stopped answering, and neither does the stop', posix, () => {
    const dir = path.join(folder(), 'logs');
    const r = run(dir, `console.log('one');
        require('node:child_process').execFileSync('pkill', ['-STOP', '-P', String(process.pid), '-f', 'logWriter']);
        const line = 'x'.repeat(1000), t = Date.now();
        for (let i = 0; i < 3000; i++) console.log(line);
        process.stderr.write('MS ' + (Date.now() - t) + '\\n');
        logs.drain(500).then(() => process.exit(0));`);
    assert.equal(r.status, 0, `${r.signal} ${r.error} ${r.stderr.slice(-300)}`);
    assert.ok(Number(/MS (\d+)/.exec(r.stderr)[1]) < 20000, r.stderr.slice(-200));
});

test('the server keeps its log from the start, after the database check, and waits for it when stopped', () => {
    const index = fs.readFileSync(path.join(SERVER, 'index.mts'), 'utf8');
    assert.match(index, /databaseGuard\.mts';\nimport '\.\/start\/keepLogs\.mts';/);
    assert.match(index, /await logFiles\.drain\(\);[^\n]*\n\s*process\.exit\(0\);/);
});
