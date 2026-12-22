'use strict';
// Every console line of the server passes redact(), whatever it is made of (server/start/logFilter.mts).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const run = (code) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify('file://' + path.join(root, 'server/start/logFilter.mts'))});\n${code}`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout + r.stderr;
};

test('names, objects and errors are printed without what an address carries', () => {
    const out = run(`
        const at = 'http://box.invalid/live/someone/hidden/3.ts';
        console.log('[Playback]', at, 'started');
        console.warn('%s lost "%s"', 'relay', at);
        console.error('failed:', Object.assign(new Error('spawn ENOENT'), { spawnargs: ['-i', at] }));
        console.info({ name: 'http://someone:hidden@box.invalid/x' });
    `);
    assert.doesNotMatch(out, /someone|hidden/);
    assert.match(out, /\[Playback\] http:\/\/box\.invalid\/live\/\*\*\*\/\*\*\*\/3\.ts started/);
    assert.match(out, /relay lost "/);
    assert.match(out, /spawn ENOENT[\s\S]*at .*eval/, 'an error keeps its stack');
});

test('an ordinary line is printed as it was', () => {
    assert.equal(run("console.log('100% of %d', 3); console.log('50%'); console.log(); console.log('x', { a: 1 }, null);"), '100% of 3\n50%\n\nx { a: 1 } null\n');
});

test('it is in place before anything else of the server is loaded', () => {
    const imports = fs.readFileSync(path.join(root, 'server/index.mts'), 'utf8').match(/^import .*$/gm);
    assert.deepEqual(imports.slice(0, 2), ["import 'dotenv/config';", "import './start/logFilter.mts';"]);
});
