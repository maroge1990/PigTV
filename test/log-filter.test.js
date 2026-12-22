const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A log line is written without addresses or logins whichever call wrote it: the filter sits on the console itself.
const FILTER = path.join(__dirname, '../server/start/logFilter.mts');
const SECRET = 'hunter2secret';
const URL_ = `http://viewer:${SECRET}@provider.invalid:8080/live/viewer/${SECRET}/441360.ts`;

function printed(code) {
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(FILTER)});\n${code}`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout + r.stderr;
}
const clean = (text) => {
    assert.ok(!text.includes(SECRET), text);
    assert.ok(!text.includes('provider.invalid'), text);
};

test('a program that could not start is logged with its reason and stack, not its arguments', () => {
    const out = printed(`const p = require('node:child_process').spawn('/no/such/program', ['-i', ${JSON.stringify(URL_)}, '-user_agent', '${SECRET}']);
        p.on('error', err => console.error('Could not start:', err));`);
    clean(out);
    assert.match(out, /Could not start: Error: spawn \/no\/such\/program ENOENT/);
    assert.match(out, /\n {4}at /);
});

test('an error handed straight to console.error keeps its code, its cause and where it was thrown', () => {
    const out = printed(`Promise.reject(new TypeError('fetch failed', { cause: Object.assign(new Error('no answer from ${URL_}'), { code: 'ETIMEDOUT' }) })).catch(console.error);`);
    clean(out);
    assert.match(out, /TypeError: fetch failed/);
    assert.match(out, /caused by: Error: no answer from \[url removed\]/);
    assert.match(out, /\[ETIMEDOUT\]/);
    assert.match(printed(`console.warn(new Error('x'))`), /at \[eval\]|at .*:\d+/);
});

test('warnings lose the whole address; ordinary lines keep it without the login', () => {
    clean(printed(`console.warn('read failed: ' + ${JSON.stringify(URL_)}); console.error('x', { url: ${JSON.stringify(URL_)}, token: '${SECRET}' });`));
    const out = printed(`console.log('listening on http://localhost:3000'); console.log(${JSON.stringify(URL_)}); console.error('Bearer ${SECRET}');`);
    assert.match(out, /listening on http:\/\/localhost:3000/);
    assert.ok(!out.includes(SECRET), out);
});

test('lines read as before: placeholders, numbers, a percent sign, an empty line', () => {
    assert.equal(printed(`console.log('%s of %d', 'a', 3); console.log('100%', 5); console.log('50%s'); console.log(7, null, undefined); console.log(); console.log('a\\nb'); console.log('US Basic Television, Fight Pass: Jones v Smith');`),
        'a of 3\n100% 5\n50%s\n7 null undefined\n\na\nb\nUS Basic Television, Fight Pass: Jones v Smith\n');
});

test('the server and its worker threads load the filter before anything else of theirs', () => {
    const imports = (file) => fs.readFileSync(path.join(__dirname, '../server', file), 'utf8').split('\n').filter(l => l.startsWith('import'));
    assert.match(imports('index.mts')[1], /start\/logFilter\.mts/);
    for (const f of ['services/sportsEventsWorker.mts', 'services/sportsDashboardWorker.mts']) assert.match(imports(f)[0], /start\/logFilter\.mts/);
});

test('an error inside an object or a list is described too, and a stack given as text keeps its places', () => {
    const out = printed(`const e = Object.assign(new Error('failed'), { spawnargs: ['${SECRET}'] });
        console.error({ err: e }); console.error('x', [e]); console.log({ deep: { e } });
        console.error('stack: Error: x\\n    at run (file:///app/server/services/a.mts:5:7)');`);
    clean(out);
    assert.equal(out.match(/failed/g).length, 3);
    assert.match(out, /at run \(\/app\/server\/services\/a\.mts:5:7\)/);
});

test('a very long line is looked through at once', () => {
    const { redact, stripUrls } = require('../server/redact.mts');
    for (const text of ['a.'.repeat(100000), 'a-'.repeat(100000), 'a'.repeat(200000)]) {
        const from = performance.now();
        redact(text); stripUrls(text);
        assert.ok(performance.now() - from < 2000, `${Math.round(performance.now() - from)} ms`);
    }
    assert.equal(stripUrls(`${'a'.repeat(60)}://host/x`).includes('host'), false);
});
