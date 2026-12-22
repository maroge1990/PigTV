#!/usr/bin/env node
// The test impact map: which test files a change needs (D-82). One file, runnable dry.
//
//   node scripts/test-impact.js record [--map <file>]           run every test file traced; write the map
//   node scripts/test-impact.js select [--map <file>] [--worktree | --head <sha> | --files a b ...] [--format text|list]
//   node scripts/test-impact.js run    [--map <file>] [--worktree | --files a b ...]
//
// `record` runs `node --test` over test/*.test.js exactly as `npm test` does (same reporter, same exit code),
// with scripts/test-impact-trace.js preloaded into every node process: each repo file a test file loads or
// reads, in itself, the server it starts, its children and workers, is noted. The map says, per test file,
// what it touched, and which commit it was built at. A full run is the only way the map is made.
//
// `select` diffs from the commit the map was built at (never from an older or unrelated base: a test that
// came to read a new file did so through a change made since, which the diff then holds), adds the working
// tree's changes with --worktree, and turns that list of changed files into test files. It FAILS OPEN: anything it cannot judge runs
// every test file (no map, an unreadable diff, a changed file that no test read and that is not on the
// IGNORED list, the runner or its own tracer, package files). It can also run nothing: a change to docs, or
// to the build number alone, needs no test. It never decides for GitHub's gate or a release: those run
// everything (docs/TESTING.md).
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DEFAULT_MAP = path.join(ROOT, '.test-impact.json');
const TRACER = path.join(__dirname, 'test-impact-trace.js');
const MAP_VERSION = 1;
// A map more commits behind HEAD than this is rebuilt by a full run rather than trusted for a long diff.
const MAX_MAP_AGE = 40;

// Changed files no test needs when no test read them. Anything else unread runs the full suite.
const IGNORED = [/^docs\//, /\.md$/, /^\.github\/ISSUE_TEMPLATE\//, /^\.gitignore$/, /^\.env\.example$/, /^LICENSE$/];
// Changed files that always run the full suite: what every test runs on, or the selection itself.
const FULL = [/^package(-lock)?\.json$/, /^Dockerfile$/, /^\.dockerignore$/, /^docker\//, /^\.github\/workflows\//,
    /^scripts\/test-impact(-trace)?\.js$/];

// 1.6.1 (B3; build 2 missed both): a change that can alter what a client decodes, or a stylesheet, always runs the test
// that checks it, whatever the map says read the file (the golden answers come from a sandbox copy of server/).
const ALWAYS = [
    { re: /^(server\/|test\/golden\/|docs\/CLIENT-CONTRACT\.md$)/, test: 'test/contract-golden.test.js' },
    { re: /^public\/.*\.(css|js)$/, test: 'test/web-css-tokens.test.js' },
];

function testFiles(root = ROOT) {
    return fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.js')).sort().map((f) => `test/${f}`);
}

/**
 * changed: repo-relative paths (null when the diff could not be had). map: a recorded map (or null).
 * opts.buildOnly: server/version.mts changed in its build number only. opts.exists(file), opts.allTests.
 * Returns { mode: 'full' | 'selected' | 'none', reason, run: [test files], why: { test: [changed files] } }.
 */
function plan(changed, map, opts = {}) {
    const allTests = opts.allTests || testFiles();
    const exists = opts.exists || ((f) => fs.existsSync(path.join(ROOT, f)));
    const full = (reason) => ({ mode: 'full', reason, run: allTests, why: {} });
    if (!Array.isArray(changed)) return full('no usable list of changed files');
    if (!map || map.version !== MAP_VERSION || !map.tests || typeof map.tests !== 'object') return full('no test impact map (run: node scripts/test-impact.js record)');
    // A failed run may have stopped before a test read what it needs; a dirty tree is not the commit the map names.
    if (map.passed !== true || map.clean !== true) return full('the map is not from a passing run of a clean commit');

    // file -> test files that read it; folder/ -> test files that listed it
    const readers = new Map();
    for (const [test, files] of Object.entries(map.tests)) {
        for (const f of files) {
            if (!readers.has(f)) readers.set(f, []);
            readers.get(f).push(test);
        }
    }
    const pick = new Map();
    const add = (test, because) => {
        if (!allTests.includes(test)) return;
        if (!pick.has(test)) pick.set(test, []);
        pick.get(test).push(because);
    };
    for (const f of changed) {
        if (typeof f !== 'string' || !f || f.startsWith('/') || f.split('/').includes('..')) return full(`not a repo path: ${f}`);
        if (FULL.some((re) => re.test(f))) return full(`${f} changed (every test depends on it)`);
        if (f === 'server/version.mts' && opts.buildOnly) continue;
        for (const a of ALWAYS) if (a.re.test(f)) add(a.test, f);
        if (/^test\/[^/]+\.test\.js$/.test(f)) {
            // It runs itself if it is still there; a test that reads it or lists test/ (one that pins the test
            // files, like ci-test-plan.test.js) runs too, whether it was edited, added or deleted.
            if (exists(f)) add(f, f);
            for (const t of readers.get(f) || []) add(t, f);
            for (const t of readers.get('test/') || []) add(t, f);
            continue;
        }
        const direct = readers.get(f) || [];
        const listed = readers.get(path.posix.dirname(f) + '/') || [];
        for (const t of direct) add(t, f);
        for (const t of listed) add(t, f);
        if (direct.length || IGNORED.some((re) => re.test(f))) continue;
        if (!exists(f) && !listed.length) continue;      // removed, and no test ever read it
        return full(`no test read ${f}${listed.length ? ' (a test lists its folder, but a new file may matter to more)' : ''}`);
    }
    // A test file the map has never seen (new since the map was made) runs if it was changed; it is picked above.
    if (!pick.size) return { mode: 'none', reason: 'no test reads any changed file', run: [], why: {} };
    const run = allTests.filter((t) => pick.has(t));
    // The gate passes the list through the shell unquoted: split on spaces and expanded as globs. A name outside plain
    // letters, digits, dot, dash and underscore could be lost or become another file (#375; Codex: test/a[1].test.js
    // would run test/a1.test.js), so it runs the full suite.
    const unsafe = run.find((t) => !/^test\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.test\.js$/.test(t));
    if (unsafe) return full(`${unsafe}: a test file name the gate cannot pass as it is`);
    return { mode: 'selected', reason: `${run.length} of ${allTests.length} test files read a changed file`, run, why: Object.fromEntries(pick) };
}

function git(args) {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Files changed since `base`, an ancestor of `head` (committed; with --worktree also staged, unstaged and untracked). */
function changedSince(base, worktree, head = 'HEAD') {
    try {
        // -z: NUL-separated and unquoted, so a path git would quote (not ASCII) is read as it is
        const out = new Set(git(['diff', '-z', '--name-only', '--no-renames', base, head]).split('\0').filter(Boolean));
        if (worktree) {
            for (const f of git(['diff', '-z', '--name-only', '--no-renames', 'HEAD']).split('\0').filter(Boolean)) out.add(f);
            for (const f of git(['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean)) out.add(f);
        }
        return [...out].sort();
    } catch { return null; }
}

const BUILD_LINES = /^const BUILD = '\d{4}';$/gm;

/** The two versions of server/version.mts differ in the BUILD number only, on the line it was on (#375: a moved
 *  declaration is a real change: version.js then throws before it). */
function buildOnlyChange(before, after) {
    if (typeof before !== 'string' || typeof after !== 'string' || before === after) return false;
    const one = (s) => (s.match(BUILD_LINES) || []).length === 1;
    return one(before) && one(after) && before.replace(BUILD_LINES, '') === after.replace(BUILD_LINES, '');
}

function buildOnly(base, worktree, head = 'HEAD') {
    try {
        const before = git(['show', `${base}:server/version.mts`]);
        const after = worktree ? fs.readFileSync(path.join(ROOT, 'server', 'version.mts'), 'utf8') : git(['show', `${head}:server/version.mts`]);
        return buildOnlyChange(before, after);
    } catch { return false; }
}

function readMap(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function record(mapFile) {
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pigtv-impact-'));
    const tests = testFiles();
    const env = { ...process.env, PIGTV_IMPACT_REPO: ROOT, PIGTV_IMPACT_DIR: dir,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require "${TRACER}"`.trim() };
    delete env.PIGTV_IMPACT_TEST;
    delete env.NODE_TEST_CONTEXT;
    // Only the MacBook gate's exported commit makes a trusted (clean) map. A local run reads the live tree, which
    // can change under it in more ways than a check can see: its map is for looking at, and select runs everything.
    let localHead = null;
    if (!process.env.PIGTV_IMPACT_COMMIT) try { localHead = git(['rev-parse', 'HEAD']).trim(); } catch { /* stays null */ }
    const started = Date.now();
    const res = spawnSync(process.execPath, ['--test', ...tests], { cwd: ROOT, env, stdio: 'inherit' });
    const map = { version: MAP_VERSION, commit: null, builtAt: new Date().toISOString(), passed: res.status === 0,
        seconds: Math.round((Date.now() - started) / 1000), tests: {} };
    // The MacBook gate runs an exported tree with no .git: it passes the commit it exported.
    if (process.env.PIGTV_IMPACT_COMMIT) {
        map.commit = process.env.PIGTV_IMPACT_COMMIT;
        map.clean = process.env.PIGTV_IMPACT_CLEAN === '1';
    } else {
        map.commit = localHead;
        map.clean = false;
    }
    for (const t of tests) {
        const raw = path.join(dir, t.replace(/[^A-Za-z0-9._-]/g, '_') + '.txt');
        const seen = new Set();
        let lines = [];
        try { lines = fs.readFileSync(raw, 'utf8').split('\n'); } catch { /* touched nothing traced */ }
        for (const rel of lines) {
            if (!rel || rel === t) continue;
            let st;
            try { st = fs.statSync(path.join(ROOT, rel)); } catch { continue; }   // a file made by the test, gone
            seen.add(st.isDirectory() ? rel.replace(/\/?$/, '/') : rel);
        }
        map.tests[t] = [...seen].sort();
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(mapFile, JSON.stringify(map) + '\n');
    console.log(`test-impact: map of ${tests.length} test files written to ${path.relative(ROOT, mapFile) || mapFile}${map.passed ? '' : ' (the run failed; the map is still what each file read)'}`);
    return res.status === null ? 1 : res.status;
}

function arg(argv, name) {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
}

function planFromArgs(argv) {
    const map = readMap(path.resolve(arg(argv, '--map') || DEFAULT_MAP));
    try {
        const fi = argv.indexOf('--files');
        if (fi >= 0) {
            const rest = argv.slice(fi + 1);
            const end = rest.findIndex((a) => a.startsWith('--'));
            return plan(end < 0 ? rest : rest.slice(0, end), map, { buildOnly: argv.includes('--build-only') });
        }
        if (!map || !/^[0-9a-f]{40}$/.test(map.commit || '')) return plan(null, map);
        // --head <sha>: the commit the gate exported (HEAD may have moved since); never with --worktree.
        const worktree = argv.includes('--worktree');
        const head = arg(argv, '--head') === undefined ? 'HEAD' : arg(argv, '--head');
        if (head !== 'HEAD' && (worktree || !/^[0-9a-f]{40}$/.test(head))) {
            return { mode: 'full', reason: '--head takes a full commit sha, and not with --worktree', run: testFiles(), why: {} };
        }
        try { git(['merge-base', '--is-ancestor', map.commit, head]); }
        catch { return { mode: 'full', reason: `the map's commit ${map.commit.slice(0, 7)} is not in this branch's history`, run: testFiles(), why: {} }; }
        const age = Number(git(['rev-list', '--count', `${map.commit}..${head}`]).trim());
        if (age > MAX_MAP_AGE) return { mode: 'full', reason: `the map is ${age} commits old (over ${MAX_MAP_AGE}): a full run rebuilds it`, run: testFiles(), why: {} };
        const changed = changedSince(map.commit, worktree, head);
        const opts = { buildOnly: changed ? buildOnly(map.commit, worktree, head) : false };
        if (head !== 'HEAD') {
            // The exported commit's own tree says which test files there are and which files exist, not the checkout.
            const files = new Set(git(['ls-tree', '-r', '-z', '--name-only', head]).split('\0').filter(Boolean));
            opts.allTests = [...files].filter((f) => /^test\/[^/]+\.test\.js$/.test(f)).sort();
            opts.exists = (f) => files.has(f);
        }
        return plan(changed, map, opts);
    } catch (err) { return { mode: 'full', reason: `error: ${err.message}`, run: testFiles(), why: {} }; }
}

function main(argv) {
    const cmd = argv[0];
    if (cmd === 'record') return record(path.resolve(arg(argv, '--map') || DEFAULT_MAP));
    if (cmd !== 'select' && cmd !== 'run') {
        console.error('usage: node scripts/test-impact.js record|select|run [--map <file>] [--worktree | --files a b ...] [--format text|list]');
        return 2;
    }
    const p = planFromArgs(argv.slice(1));
    if (cmd === 'select') {
        if (arg(argv, '--format') === 'list') console.log(p.run.join(' '));
        else {
            console.log(`mode: ${p.mode} (${p.reason})`);
            if (p.mode === 'selected') for (const t of p.run) console.log(`  ${t}  <- ${[...new Set(p.why[t])].slice(0, 3).join(', ')}`);
        }
        return 0;
    }
    console.log(`test-impact: ${p.mode} (${p.reason})`);
    if (p.mode === 'none') return 0;
    const res = spawnSync(process.execPath, ['--test', ...p.run], { cwd: ROOT, stdio: 'inherit' });
    return res.status === null ? 1 : res.status;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { plan, buildOnlyChange, IGNORED, FULL, ALWAYS, MAP_VERSION, MAX_MAP_AGE, testFiles };
