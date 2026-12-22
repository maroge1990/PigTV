const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

// Restructure plan 3.3 (R2-H2): every data, work, cache and secret root comes from server/appRoot.mts, never from a
// module counting its own folder's steps up from __dirname. Before this, moving a module to another depth would have
// moved its data with it: an empty database, a new signing key, a recordings work root that no longer matches the
// work_dir stored in the database.
//
// Each module below is loaded from a copy placed two folders deeper than it lives, with its own requires still
// resolved from where it really is (what a folder move does to __dirname, and nothing else). Its root must not move.

const REPO = path.join(__dirname, '..');
// Real path: a module's __dirname is one (macOS's /var is /private/var).
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-app-root-')));
fs.cpSync(path.join(REPO, 'server'), path.join(sandbox, 'server'), { recursive: true });
fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(sandbox, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir');
const DATA = path.join(sandbox, 'data');
const MOVED = 'moved-depth'; // the folder the copies go under: no root may end up inside it
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

let preparing = false;
let loads = 0;

/** Compiles server/<rel> as if it lived at server/moved-depth/a/b/<name>, requiring from its real place. */
function loadMoved(rel) {
    if (rel.endsWith('.mts')) return loadMovedModule(rel);
    const real = path.join(sandbox, 'server', rel);
    const moved = path.join(sandbox, 'server', MOVED, 'a', 'b', path.basename(rel));
    preparing = true; // the copy itself is not a data path
    let source;
    try {
        fs.mkdirSync(path.dirname(moved), { recursive: true });
        source = fs.readFileSync(real, 'utf8');
        fs.writeFileSync(moved, source);
    } finally { preparing = false; }
    // The module's own wrapper, with __filename/__dirname at the new place and require (and require.resolve) at the
    // real one: a move whose relative requires were updated.
    const run = vm.compileFunction(source, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: moved });
    const m = { exports: {}, filename: moved };
    run.call(m.exports, m.exports, Module.createRequire(real), m, moved, path.dirname(moved));
    return m.exports;
}

/**
 * The same for a TypeScript module: it is loaded from the moved copy itself (so import.meta is the new place), with its
 * relative imports, and the one allowed late require, pointed at the real one.
 */
function loadMovedModule(rel) {
    const real = path.join(sandbox, 'server', rel);
    const moved = path.join(sandbox, 'server', MOVED, 'a', 'b', `${path.basename(rel, '.mts')}-${++loads}.mts`); // a new name each time: a module is loaded once
    preparing = true;
    try {
        fs.mkdirSync(path.dirname(moved), { recursive: true });
        fs.writeFileSync(moved, fs.readFileSync(real, 'utf8')
            .replace(/(\bfrom\s+|^import\s+)'(\.[^']+)'/gm, (_, lead, spec) => `${lead}'${pathToFileURL(path.resolve(path.dirname(real), spec))}'`)
            .replace('createRequire(import.meta.url)', `createRequire('${pathToFileURL(real)}')`));
    } finally { preparing = false; }
    const loaded = require(moved);
    return loaded.default ?? loaded;
}

/** Every path the fs calls below were given while fn ran. */
function pathsTouched(fn) {
    const names = ['existsSync', 'mkdirSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'openSync', 'renameSync'];
    const saved = names.map(n => fs[n]);
    const seen = [];
    names.forEach((n, i) => { fs[n] = function (p, ...rest) { if (typeof p === 'string' && !preparing) seen.push(path.resolve(p)); return saved[i].call(fs, p, ...rest); }; });
    try { fn(); } finally { names.forEach((n, i) => { fs[n] = saved[i]; }); }
    return seen;
}

function assertNotUnderMoved(seen) {
    const stray = seen.filter(p => p.includes(`${path.sep}${MOVED}${path.sep}`) && !/\.(js|mts)$/.test(p));
    assert.deepEqual(stray, [], 'a data path followed the module to its new depth');
}

test('appRoot sits directly in server/ and its root is the repo/image root', () => {
    const root = require('../server/appRoot.mts').default;
    assert.equal(path.dirname(require.resolve('../server/appRoot.mts')), path.join(REPO, 'server'));
    assert.equal(root.APP_ROOT, REPO);
    assert.ok(fs.existsSync(path.join(root.APP_ROOT, 'package.json')));
    assert.ok(fs.existsSync(path.join(root.PUBLIC_DIR, 'index.html')));
    assert.ok(Object.isFrozen(root));
});

test('every root resolves to exactly the string it did before (recordings.work_dir stores one)', () => {
    const root = require('../server/appRoot.mts').default;
    const server = path.join(REPO, 'server');
    const services = path.join(server, 'services');
    // The old expressions, verbatim from each module.
    assert.equal(root.DATA_DIR, path.join(server, '..', 'data'));                                     // db.js
    assert.equal(root.DB_FILE, path.join(path.join(server, 'db', '..', '..', 'data'), 'content.db')); // db/sqlite.js
    assert.equal(root.AUTH_SECRET_FILE, path.join(path.join(server, '..', 'data'), 'auth-secret'));   // authSecret.js
    assert.equal(root.CRASH_LOG_FILE, path.join(path.join(services, '..', '..'), 'data', 'crashes.jsonl'));
    assert.equal(root.LOGOS_DIR, path.join(server, 'routes', '..', '..', 'data', 'logos'));
    assert.equal(root.RECORDINGS_WORK_DIR, path.join(services, '..', '..', 'data', 'recordings-work'));
    assert.equal(root.RECORDING_THUMBS_DIR, path.join(services, '..', '..', 'data', 'recording-thumbs'));
    assert.equal(root.PUBLIC_DIR, path.join(server, '..', 'public'));                                 // index.js
    assert.equal(require('../server/services/recordingSegments.mts').workRoot(), root.RECORDINGS_WORK_DIR);
    assert.equal(require('../server/services/recordingThumbs.mts').root(), root.RECORDING_THUMBS_DIR);
    assert.equal(require('../server/db/sqlite.mts').databasePath(), root.DB_FILE);
});

test('the database stays at data/content.db when db/sqlite.mts moves', () => {
    let sqlite;
    const seen = pathsTouched(() => { sqlite = loadMoved('db/sqlite.mts'); });
    assert.equal(sqlite.databasePath(), path.join(DATA, 'content.db'));
    assertNotUnderMoved(seen);
});

test('db.js keeps data/ when it moves', () => {
    const seen = pathsTouched(() => loadMoved('db.mts'));
    assert.ok(seen.includes(DATA), 'db.js ensures data/ exists');
    assertNotUnderMoved(seen);
});

test('the installation signing key stays data/auth-secret when authSecret.mts moves', () => {
    const saved = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
        let secret;
        const seen = pathsTouched(() => { secret = loadMoved('authSecret.mts'); });
        assert.equal(fs.readFileSync(path.join(DATA, 'auth-secret'), 'utf8').trim(), secret);
        assertNotUnderMoved(seen);
        // JWT_SECRET still wins over the file.
        process.env.JWT_SECRET = 'explicit-private-key-for-test-only-12345';
        assert.equal(loadMoved('authSecret.mts'), 'explicit-private-key-for-test-only-12345');
    } finally {
        if (saved === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = saved;
    }
});

test('the crash log stays data/crashes.jsonl when crashLog.mts moves', () => {
    const crashLog = loadMoved('services/crashLog.mts');
    const seen = pathsTouched(() => crashLog.read());
    assert.ok(seen.includes(path.join(DATA, 'crashes.jsonl')), 'reads data/crashes.jsonl');
    assertNotUnderMoved(seen);
});

test('the logo cache is data/logos (routes/logo.mts takes its root from appRoot.mts)', () => {
    const seen = pathsTouched(() => require(path.join(sandbox, 'server', 'routes', 'logo.mts')));
    assert.ok(seen.includes(path.join(DATA, 'logos')), 'ensures data/logos exists');
    assertNotUnderMoved(seen);
});

test('the recordings work root stays data/recordings-work when recordingSegments.mts moves', () => {
    const segments = loadMoved('services/recordingSegments.mts');
    assert.equal(segments.workRoot(), path.join(DATA, 'recordings-work'));
    assert.equal(segments.workDirFor(7), path.join(DATA, 'recordings-work', 'rec-7'));
});

test('recording thumbnails stay data/recording-thumbs when recordingThumbs.mts moves', () => {
    const thumbs = loadMoved('services/recordingThumbs.mts');
    assert.equal(thumbs.root(), path.join(DATA, 'recording-thumbs'));
});

test('the transcode cache stays transcode-cache/ under the working directory, wherever transcodeSession is', () => {
    const cwd = process.cwd();
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-app-root-cwd-')));
    process.chdir(scratch);
    try {
        assert.equal(loadMoved('services/transcodeSession.mts').CACHE_DIR, path.join(scratch, 'transcode-cache'));
        assert.equal(require('../server/appRoot.mts').default.transcodeCacheDir(), path.join(scratch, 'transcode-cache'));
    } finally {
        process.chdir(cwd);
        fs.rmSync(scratch, { recursive: true, force: true });
    }
});

test('no server module uses __dirname or process.cwd() but appRoot.mts; workers and children are require.resolve()d', () => {
    const offenders = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { walk(full); continue; }
            if (!/\.[cm]?[jt]s$/.test(e.name) || full === path.join(REPO, 'server', 'appRoot.mts')) continue;
            fs.readFileSync(full, 'utf8').split('\n').forEach((line, i) => {
                if (/^\s*(\/\/|\*)/.test(line)) return;
                // A TypeScript module's late require (docs/architecture/typescript.md): a require, not a data path.
                if (line === 'const lazyRequire = createRequire(import.meta.url);') return;
                if (/__dirname|__filename|import\.meta\.(dirname|filename|url)|process\.cwd\(/.test(line)) {
                    offenders.push(`${path.relative(REPO, full)}:${i + 1}: ${line.trim()}`);
                }
            });
        }
    };
    walk(path.join(REPO, 'server'));
    assert.deepEqual(offenders, [], 'take roots from server/appRoot.mts, and a worker or child file from require.resolve(\'./file.mts\')');
});
