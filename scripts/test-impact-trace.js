// Preloaded into every node process of a recording run (scripts/test-impact.js record), through
// NODE_OPTIONS=--require. Notes each repo file the test file loads as a module or reads from disk,
// in its own process and in every node child it starts (the real server, fake ffmpeg scripts,
// worker threads), so the map knows which test files depend on which files (D-82).
//
// It only observes: no output on stdout or stderr, no signal handlers, no change to any result.
// Each new path is appended at once, so a child that is killed still leaves what it read.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');
const util = require('node:util');

const REPO = process.env.PIGTV_IMPACT_REPO;
const DIR = process.env.PIGTV_IMPACT_DIR;
const SELF = __filename;
// The test file is the first process's script; children inherit its name through the environment. The
// runner itself (`node --test a b ...`) is no test file: its children each find their own.
if (process.execArgv.includes('--test')) delete process.env.PIGTV_IMPACT_TEST;
else if (REPO && DIR && !process.env.PIGTV_IMPACT_TEST && process.argv[1]) {
    const rel = path.relative(REPO, path.resolve(process.argv[1]));
    if (/^test\/[^/]+\.test\.js$/.test(rel)) process.env.PIGTV_IMPACT_TEST = rel;
}
const TEST = process.env.PIGTV_IMPACT_TEST;

// A sandbox copy of the tree (a temp folder holding server/, public/, scripts/) maps back to the repo.
const SANDBOXED = /\/(server|public|scripts)\/(.+)$/;

function repoPath(p, repo = REPO) {
    if (p instanceof URL) p = p.protocol === 'file:' ? p.pathname : null;
    else if (Buffer.isBuffer(p)) p = p.toString();
    if (typeof p !== 'string' || !p || p.startsWith('node:')) return null;
    const abs = path.resolve(p);
    if (repo && abs.startsWith(repo + path.sep)) {
        const rel = abs.slice(repo.length + 1).split(path.sep).join('/');
        return rel.startsWith('node_modules/') || rel.startsWith('.git/') ? null : rel;
    }
    if (abs.includes(`${path.sep}node_modules${path.sep}`)) return null;
    const m = abs.split(path.sep).join('/').match(SANDBOXED);
    return m ? `${m[1]}/${m[2]}` : null;
}

function start() {
    const out = path.join(DIR, TEST.replace(/[^A-Za-z0-9._-]/g, '_') + '.txt');
    const seen = new Set();
    const note = (p) => {
        let rel;
        try { rel = repoPath(p); } catch { return; }
        if (!rel || seen.has(rel)) return;
        seen.add(rel);
        try { fs.appendFileSync(out, rel + '\n'); } catch { /* the map is best effort; the run is not */ }
    };

    const load = Module._load;
    Module._load = function (request, parent, isMain) {
        try { note(Module._resolveFilename(request, parent, isMain)); } catch { /* a builtin, or missing: load says so */ }
        return load.apply(this, arguments);
    };
    // A folder listed (readdir) is kept as `folder/`: a new file there matters to the test that lists it.
    for (const name of ['readFileSync', 'readFile', 'createReadStream', 'openSync', 'open', 'existsSync', 'statSync', 'copyFileSync',
        'readdirSync', 'readdir', 'opendirSync']) {
        const orig = fs[name];
        if (typeof orig !== 'function') continue;
        fs[name] = function (p, ...rest) { note(p); return orig.call(this, p, ...rest); };
    }
    for (const name of ['readFile', 'open', 'stat', 'copyFile', 'readdir', 'opendir']) {
        const orig = fs.promises[name];
        fs.promises[name] = function (p, ...rest) { note(p); return orig.call(this, p, ...rest); };
    }

    // A child given its own environment (a test's minimal env, or its own NODE_OPTIONS) is still traced.
    const keep = (env) => {
        if (!env || typeof env !== 'object') return env;
        // A tracing run of its own (the tracer's own test) writes elsewhere. One that only inherited this run's
        // marker (a copy of process.env given its own NODE_OPTIONS) still needs the preload (#375).
        if (env.PIGTV_IMPACT_DIR && env.PIGTV_IMPACT_DIR !== DIR) return env;
        const opt = env.NODE_OPTIONS || '';
        return { ...env, PIGTV_IMPACT_REPO: REPO, PIGTV_IMPACT_DIR: DIR, PIGTV_IMPACT_TEST: TEST,
            NODE_OPTIONS: opt.includes(SELF) ? opt : `${opt} --require "${SELF}"`.trim() };
    };
    for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
        const orig = childProcess[name];
        childProcess[name] = function (file, args, options, ...rest) {
            // What a child is pointed at (ffmpeg -i test/fixtures/x.ts, node scripts/x.js) is read by it.
            note(file);
            if (Array.isArray(args)) for (const a of args) if (typeof a === 'string' && !a.startsWith('-')) note(a);
            if (args && !Array.isArray(args) && typeof args === 'object') return orig.call(this, file, { ...args, env: keep(args.env) }, options, ...rest);
            if (options && typeof options === 'object') return orig.call(this, file, args, { ...options, env: keep(options.env) }, ...rest);
            return orig.call(this, file, args, options, ...rest);
        };
        // util.promisify(execFile) resolves to { stdout, stderr } through the original's custom form: keep that
        // shape, through the traced call, so a test behaves the same traced and untraced (#375).
        const custom = orig[util.promisify.custom];
        if (typeof custom === 'function') {
            const traced = childProcess[name];
            Object.defineProperty(traced, util.promisify.custom, { configurable: true, value(...a) {
                let child;
                const p = new Promise((resolve, reject) => {
                    child = traced(...a, (err, stdout, stderr) => {
                        if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); } else resolve({ stdout, stderr });
                    });
                });
                p.child = child;
                return p;
            } });
        }
    }
}

if (REPO && DIR && TEST) start();

module.exports = { repoPath };
