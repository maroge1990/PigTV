const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 1140: the first open by this build of a database an older one left keeps the logos on disk and forgets the rest; the
// listings register what the server shows again, under the same path. A stored recording row registers nothing.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-relist-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
after(() => {
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

/** Runs `body` in a server process of its own (one open of the database); what it returns, as JSON. */
function open(body) {
    const code = `const fs = require('fs'), path = require('path');
        const load = p => require(path.join(${JSON.stringify(sandbox)}, 'server', p));
        const db = load('db/sqlite').getDb(), cache = load('services/logoCache'), dir = load('appRoot').LOGOS_DIR;
        const out = (() => { ${body} })();
        fs.writeFileSync(${JSON.stringify(path.join(sandbox, 'out.json'))}, JSON.stringify(out ?? null));`;
    execFileSync(process.execPath, ['-e', code], { cwd: sandbox, env: { ...process.env, PIGTV_DB_BACKUPS: '0', DATA_DIR: '' }, stdio: 'pipe' });
    return JSON.parse(fs.readFileSync(path.join(sandbox, 'out.json'), 'utf8'));
}
const seed = (build) => open(`
    db.prepare('DELETE FROM logo_cache').run();
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ['stored', 'lost', 'listed', 'other']) {
        const key = cache.registerLogo('http://logos.invalid/' + name + '.png').split('/').pop();
        if (name === 'stored' || name === 'lost') db.prepare("UPDATE logo_cache SET fetched_at = 1, bytes = 1, original_bytes = 1 WHERE key = ?").run(key);
        if (name === 'stored') for (const s of ['', '.orig']) fs.writeFileSync(path.join(dir, key + s), 'x');
    }
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_build', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run('${build}');`);
const urls = `db.prepare('SELECT url FROM logo_cache ORDER BY url').pluck().all().map(u => path.basename(u, '.png'))`;

test('an older build\'s logos: the ones on disk stay, the rest wait to be listed again', () => {
    seed('1135');
    assert.deepEqual(open(`return ${urls};`), ['stored']);
    const again = open(`
        const { withImage } = load('services/recordingRows');
        const rows = ['other', 'stored'].map(n => withImage({ channel_logo: 'http://logos.invalid/' + n + '.png' }).channel_logo);
        return { rows, key: cache.keyForUrl('http://logos.invalid/stored.png'), left: ${urls},
            listed: cache.registerLogo('http://logos.invalid/listed.png') === '/api/logo/' + cache.keyForUrl('http://logos.invalid/listed.png') };`);
    assert.deepEqual(again.rows, [null, `/api/logo/${again.key}`], 'a stored row is shown its logo, never registers one');
    assert.deepEqual(again.left, ['stored']);
    assert.equal(again.listed, true, 'the same path as before');
    assert.deepEqual(open(`return ${urls};`), ['listed', 'stored'], 'and the next start keeps it');
});

test('a database this build left keeps every logo', () => {
    seed('1140');
    assert.deepEqual(open(`return ${urls};`), ['listed', 'lost', 'other', 'stored']);
});
