const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { plan, buildOnlyChange, MAP_VERSION } = require('../scripts/test-impact');
const { repoPath } = require('../scripts/test-impact-trace');

// D-82: the test impact map picks the test files a change needs, and fails open.
const ALL = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/new.test.js'];
const MAP = {
    version: MAP_VERSION,
    passed: true,
    clean: true,
    tests: {
        'test/a.test.js': ['server/db.js', 'server/services/x.js', 'docs/CLIENT-CONTRACT.md'],
        'test/b.test.js': ['server/db.js', 'public/js/app.js', 'server/version.mts'],
        'test/c.test.js': ['public/js/', 'test/fixtures/clip.ts'],
    },
};
const EXISTS = new Set(['server/db.js', 'server/services/x.js', 'public/js/app.js', 'public/js/new.js', 'server/version.mts',
    'test/a.test.js', 'test/new.test.js', 'scripts/relay-rig.js', 'docs/PRODUCT.md', 'README.md', 'test/fixtures/clip.ts']);
const opts = (extra = {}) => ({ allTests: ALL, exists: (f) => EXISTS.has(f), ...extra });

test('a changed file runs exactly the test files that read it', () => {
    const p = plan(['server/services/x.js'], MAP, opts());
    assert.equal(p.mode, 'selected');
    assert.deepEqual(p.run, ['test/a.test.js']);
    assert.deepEqual(plan(['server/db.js'], MAP, opts()).run, ['test/a.test.js', 'test/b.test.js']);
    assert.deepEqual(plan(['test/fixtures/clip.ts'], MAP, opts()).run, ['test/c.test.js']);
});

test('a changed test file runs itself, also one the map has never seen; a deleted one runs nothing', () => {
    assert.deepEqual(plan(['test/new.test.js'], MAP, opts()).run, ['test/new.test.js']);
    assert.deepEqual(plan(['test/a.test.js', 'server/services/x.js'], MAP, opts()).run, ['test/a.test.js']);
    assert.equal(plan(['test/gone.test.js'], MAP, opts()).mode, 'none');
});

test('a changed, added or deleted test file also runs the tests that read it or list its folder (Codex high)', () => {
    // test/c pins the test files (like ci-test-plan.test.js): it reads test/a and lists test/
    const map = { ...MAP, tests: { ...MAP.tests, 'test/c.test.js': [...MAP.tests['test/c.test.js'], 'test/a.test.js', 'test/'] } };
    assert.deepEqual(plan(['test/a.test.js'], map, opts()).run, ['test/a.test.js', 'test/c.test.js'], 'edited');
    assert.deepEqual(plan(['test/new.test.js'], map, opts()).run, ['test/c.test.js', 'test/new.test.js'], 'added');
    assert.deepEqual(plan(['test/gone.test.js'], map, opts()).run, ['test/c.test.js'], 'deleted');
});

test('a map from a failed run, or from a dirty tree, is not trusted (Codex high)', () => {
    assert.equal(plan(['server/db.js'], { ...MAP, passed: false }, opts()).mode, 'full');
    assert.equal(plan(['server/db.js'], { ...MAP, clean: false }, opts()).mode, 'full');
    const { passed, clean, ...old } = MAP;   // a map recorded before these fields existed
    assert.equal(plan(['server/db.js'], old, opts()).mode, 'full');
    assert.equal(plan(['server/db.js'], MAP, opts()).mode, 'selected');
});

test('docs and a build-number-only version.js need no test, unless a test reads them', () => {
    assert.equal(plan(['docs/PRODUCT.md', 'README.md'], MAP, opts()).mode, 'none');
    assert.equal(plan(['server/version.mts'], MAP, opts({ buildOnly: true })).mode, 'none');
    assert.deepEqual(plan(['server/version.mts'], MAP, opts()).run, ['test/b.test.js'], 'any other change to it runs its readers');
    assert.deepEqual(plan(['docs/CLIENT-CONTRACT.md'], MAP, opts()).run, ['test/a.test.js'], 'a doc a test reads runs that test');
});

test('a new file in a folder a test lists runs that test, and still fails open', () => {
    // public/js/new.js: no test read it, but test c lists the folder. A new file may be loaded by more than c.
    const p = plan(['public/js/new.js'], MAP, opts());
    assert.equal(p.mode, 'full');
    assert.match(p.reason, /no test read public\/js\/new\.js/);
});

test('it fails open: no map, an old map, no diff, an unread file, package files, the selector itself', () => {
    const full = (changed, map = MAP) => plan(changed, map, opts()).mode;
    assert.equal(full(['server/db.js'], null), 'full');
    assert.equal(full(['server/db.js'], { ...MAP, version: MAP_VERSION + 1 }), 'full');
    assert.equal(full(null), 'full');
    assert.equal(full(['scripts/relay-rig.js']), 'full', 'a file no test reads is not judged');
    for (const f of ['package.json', 'package-lock.json', 'Dockerfile', '.github/workflows/test.yml', 'scripts/test-impact.js',
        'scripts/test-impact-trace.js']) {
        assert.equal(full([f, 'server/db.js']), 'full', f);
    }
    assert.equal(full(['../outside.js']), 'full');
    assert.equal(full(['/etc/passwd']), 'full');
});

test('a removed file no test read runs nothing; one that was read runs its readers', () => {
    assert.equal(plan(['server/services/removed.js'], MAP, opts()).mode, 'none');
    const map = { ...MAP, tests: { ...MAP.tests, 'test/a.test.js': [...MAP.tests['test/a.test.js'], 'server/services/removed.js'] } };
    assert.deepEqual(plan(['server/services/removed.js'], map, opts()).run, ['test/a.test.js']);
});

test('a sandbox copy maps back to the repo; node_modules and builtins are not noted', () => {
    const repo = '/home/me/PigTV';
    assert.equal(repoPath('/home/me/PigTV/server/db.js', repo), 'server/db.js');
    assert.equal(repoPath('/tmp/pigtv-access-abc/server/services/x.js', repo), 'server/services/x.js');
    assert.equal(repoPath('/tmp/pigtv-x/public/js/app.js', repo), 'public/js/app.js');
    assert.equal(repoPath('/home/me/PigTV/node_modules/express/index.js', repo), null);
    assert.equal(repoPath('/tmp/s/node_modules/server/x.js', repo), null);
    assert.equal(repoPath('node:fs', repo), null);
    assert.equal(repoPath('/tmp/elsewhere/file.txt', repo), null);
});

test('the tracer notes what each test file and its node children read, even a child given its own environment', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-impact-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-impact-out-'));
    try {
        fs.mkdirSync(path.join(repo, 'test'));
        fs.mkdirSync(path.join(repo, 'server'));
        fs.mkdirSync(path.join(repo, 'public'));
        fs.writeFileSync(path.join(repo, 'server', 'mod.js'), 'module.exports = 1;\n');
        fs.writeFileSync(path.join(repo, 'public', 'page.css'), 'body {}\n');
        fs.writeFileSync(path.join(repo, 'server', 'child.js'),
            "require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'page.css'));\n");
        fs.writeFileSync(path.join(repo, 'server', 'other.js'), 'module.exports = 2;\n');
        // a second file in the same run: the runner is no test file, so each file keeps its own list
        fs.writeFileSync(path.join(repo, 'test', 'second.test.js'), "require('../server/other.js');\n");
        fs.writeFileSync(path.join(repo, 'test', 'probe.test.js'), [
            "require('../server/mod.js');",
            "const { spawnSync } = require('child_process');",
            // a minimal environment and its own NODE_OPTIONS: the child must still be traced
            "const r = spawnSync(process.execPath, [require('path').join(__dirname, '..', 'server', 'child.js')], { env: { NODE_OPTIONS: '--no-warnings' } });",
            "if (r.status !== 0) throw new Error('child failed');",
            '',
        ].join('\n'));
        const tracer = path.join(__dirname, '..', 'scripts', 'test-impact-trace.js');
        const env = { ...process.env, PIGTV_IMPACT_REPO: repo, PIGTV_IMPACT_DIR: out, NODE_OPTIONS: `--require "${tracer}"` };
        delete env.PIGTV_IMPACT_TEST;
        delete env.NODE_TEST_CONTEXT;   // this file runs under the test runner: the inner run is a run of its own
        const res = spawnSync(process.execPath, ['--test', 'test/probe.test.js', 'test/second.test.js'], { cwd: repo, env, encoding: 'utf8' });
        assert.equal(res.status, 0, res.stdout + res.stderr);
        const noted = fs.readFileSync(path.join(out, 'test_probe.test.js.txt'), 'utf8').split('\n').filter(Boolean);
        assert.ok(noted.includes('server/mod.js'), noted.join(','));
        assert.ok(noted.includes('server/child.js'), 'what a child is started on');
        assert.ok(noted.includes('public/page.css'), 'what the child read');
        assert.ok(!noted.includes('server/other.js'), 'what another test file read is not this one\'s');
        const second = fs.readFileSync(path.join(out, 'test_second.test.js.txt'), 'utf8').split('\n').filter(Boolean);
        assert.ok(second.includes('server/other.js'), second.join(','));
        assert.ok(!second.includes('server/mod.js'));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
    }
});

// A throwaway git repo holding copies of the selector and tracer: what they do against real commits,
// independent of this checkout's history (GitHub's checkout is shallow).
// The candidate image has no git (CI runs the suite there): the tests that build a git repo skip without one.
const NO_GIT = spawnSync('git', ['--version']).status !== 0 && 'git is not installed';

function gitRepo() {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-impact-git-')));
    for (const d of ['scripts', 'test', 'server']) fs.mkdirSync(path.join(repo, d));
    for (const f of ['test-impact.js', 'test-impact-trace.js']) {
        fs.copyFileSync(path.join(__dirname, '..', 'scripts', f), path.join(repo, 'scripts', f));
    }
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('GIT_') || k.startsWith('PIGTV_IMPACT_') || k === 'NODE_TEST_CONTEXT') delete env[k];
    Object.assign(env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
    const git = (...a) => spawnSync('git', ['-c', 'commit.gpgsign=false', ...a], { cwd: repo, env, encoding: 'utf8' }).stdout.trim();
    const impact = (...a) => spawnSync(process.execPath, ['scripts/test-impact.js', ...a], { cwd: repo, env, encoding: 'utf8' });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'server', 'x.js'), 'module.exports = 1;\n');
    return { repo, env, git, impact, done: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

test('--head plans from the commit the gate exports, not whatever HEAD is by then (Codex high)', { skip: NO_GIT }, () => {
    const r = gitRepo();
    try {
        fs.writeFileSync(path.join(r.repo, 'test', 'a.test.js'), "require('../server/x.js');\n");
        r.git('add', '-A'); r.git('commit', '-qm', 'A');
        const a = r.git('rev-parse', 'HEAD');
        const mapFile = path.join(r.repo, '..', `${path.basename(r.repo)}-map.json`);
        fs.writeFileSync(mapFile, JSON.stringify({ version: MAP_VERSION, passed: true, clean: true, commit: a,
            tests: { 'test/a.test.js': ['server/x.js'] } }));
        try {
            fs.writeFileSync(path.join(r.repo, 'server', 'x.js'), 'module.exports = 2;\n');
            r.git('commit', '-qam', 'B (lands after the export of A)');
            assert.match(r.impact('select', '--map', mapFile).stdout, /^mode: selected/, 'HEAD is B: x.js changed');
            assert.match(r.impact('select', '--map', mapFile, '--head', a).stdout, /^mode: none/, 'the export is A: nothing changed');
            assert.match(r.impact('select', '--map', mapFile, '--head', a.slice(0, 7)).stdout, /^mode: full/, 'only a full sha');
        } finally { fs.rmSync(mapFile, { force: true }); }
    } finally { r.done(); }
});

test('only the gate makes a trusted map: a local record is never clean, whatever the tree did (Codex high)', { skip: NO_GIT }, () => {
    const cases = {
        'nothing changes': '',
        'a commit lands during the run': "require('child_process').execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'during']);",
    };
    for (const [name, body] of Object.entries(cases)) {
        const r = gitRepo();
        const mapFile = path.join(r.repo, '..', `${path.basename(r.repo)}-map.json`);
        try {
            fs.writeFileSync(path.join(r.repo, 'test', 'a.test.js'), `require('../server/x.js');\n${body}\n`);
            r.git('add', '-A'); r.git('commit', '-qm', 'A');
            const before = r.git('rev-parse', 'HEAD');
            const res = r.impact('record', '--map', mapFile);
            assert.equal(res.status, 0, name + ': ' + res.stdout + res.stderr);
            const map = JSON.parse(fs.readFileSync(mapFile, 'utf8'));
            assert.equal(map.clean, false, name);
            assert.equal(map.commit, before, `${name}: stamped with the commit the run started from`);
            assert.match(r.impact('select', '--map', mapFile).stdout, /^mode: full/, `${name}: select does not trust it`);
        } finally { fs.rmSync(mapFile, { force: true }); r.done(); }
    }
});

test('a --head plan takes the test files and what exists from that commit, not the checkout (Codex high)', { skip: NO_GIT }, () => {
    const r = gitRepo();
    const mapFile = path.join(r.repo, '..', `${path.basename(r.repo)}-map.json`);
    try {
        fs.writeFileSync(path.join(r.repo, 'test', 'a.test.js'), "require('../server/x.js');\n");
        r.git('add', '-A'); r.git('commit', '-qm', 'A');
        const a = r.git('rev-parse', 'HEAD');
        fs.writeFileSync(mapFile, JSON.stringify({ version: MAP_VERSION, passed: true, clean: true, commit: a,
            tests: { 'test/a.test.js': ['server/x.js'] } }));
        fs.writeFileSync(path.join(r.repo, 'test', 'new.test.js'), '// new in B\n');
        r.git('add', '-A'); r.git('commit', '-qm', 'B adds a test');
        const b = r.git('rev-parse', 'HEAD');
        r.git('checkout', '-q', a);   // the checkout moved back after the gate pinned B
        const out = r.impact('select', '--map', mapFile, '--head', b).stdout;
        assert.match(out, /^mode: selected/, out);
        assert.match(out, /test\/new\.test\.js/);
        // and the other way: a test B deleted is not run because the checkout still has it
        fs.writeFileSync(mapFile, JSON.stringify({ version: MAP_VERSION, passed: true, clean: true, commit: a,
            tests: { 'test/a.test.js': ['server/x.js'] } }));
        r.git('checkout', '-q', b);
        r.git('rm', '-q', 'test/a.test.js'); r.git('commit', '-qm', 'C deletes a');
        const c = r.git('rev-parse', 'HEAD');
        r.git('checkout', '-q', a);
        const out2 = r.impact('select', '--map', mapFile, '--head', c, '--format', 'list').stdout.trim();
        assert.equal(out2, 'test/new.test.js', 'a deleted test file is not run');
    } finally { fs.rmSync(mapFile, { force: true }); r.done(); }
});

test('the MacBook gate resolves HEAD once and exports, plans and stamps that one commit (Codex high)', () => {
    const gate = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'mac-gate.sh'), 'utf8');
    assert.equal((gate.match(/git rev-parse/g) || []).length, 1, 'one read of HEAD');
    assert.match(gate, /^SHA="\$\(git rev-parse HEAD\)"/m);
    assert.match(gate, /git archive "\$SHA"/);
    assert.doesNotMatch(gate, /git archive HEAD/);
    assert.match(gate, /IMPACT_COMMIT=\$SHA/);
    assert.match(gate, /select \$WT \$HEADARG/, 'the --changed plan diffs to the exported commit');
    assert.match(gate, /set -o pipefail; git archive/, 'a failed export fails the gate');
});

test('paths git would quote (not ASCII) still count: the test list and the diff are read NUL-separated (Codex medium)', { skip: NO_GIT }, () => {
    const r = gitRepo();
    const mapFile = path.join(r.repo, '..', `${path.basename(r.repo)}-map.json`);
    try {
        fs.writeFileSync(path.join(r.repo, 'server', 'é.js'), 'module.exports = 1;\n');
        fs.writeFileSync(path.join(r.repo, 'test', 'café.test.js'), "require('../server/x.js');\n");
        fs.writeFileSync(path.join(r.repo, 'test', 'a.test.js'), "require('../server/é.js');\n");
        r.git('add', '-A'); r.git('commit', '-qm', 'A');
        const a = r.git('rev-parse', 'HEAD');
        fs.writeFileSync(mapFile, JSON.stringify({ version: MAP_VERSION, passed: true, clean: true, commit: a,
            tests: { 'test/café.test.js': ['server/x.js'], 'test/a.test.js': ['server/é.js'] } }));
        fs.writeFileSync(path.join(r.repo, 'server', 'x.js'), 'module.exports = 2;\n');
        fs.writeFileSync(path.join(r.repo, 'server', 'é.js'), 'module.exports = 2;\n');
        r.git('commit', '-qam', 'B');
        const b = r.git('rev-parse', 'HEAD');
        const out = r.impact('select', '--map', mapFile, '--head', b, '--format', 'list').stdout.trim();
        assert.equal(out, 'test/a.test.js test/café.test.js', 'both readers, from the pinned tree and the diff');
    } finally { fs.rmSync(mapFile, { force: true }); r.done(); }
});

test('in commit mode the gate plans with the pinned commit\'s own selector, not the checkout\'s (Codex high)', { skip: NO_GIT }, () => {
    const r = gitRepo();
    const mapFile = path.join(r.repo, '.test-impact.json');
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-fake-ssh-'));
    try {
        fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'mac-gate.sh'), path.join(r.repo, 'scripts', 'mac-gate.sh'));
        fs.writeFileSync(path.join(r.repo, '.gitignore'), '.test-impact.json\n.gate-logs/\n.gate-log\n');
        fs.writeFileSync(path.join(r.repo, 'test', 'a.test.js'), "require('../server/x.js');\n");
        r.git('add', '-A'); r.git('commit', '-qm', 'A');
        fs.writeFileSync(mapFile, JSON.stringify({ version: MAP_VERSION, passed: true, clean: true, commit: r.git('rev-parse', 'HEAD'),
            tests: { 'test/a.test.js': ['server/x.js'] } }));
        fs.writeFileSync(path.join(r.repo, 'server', 'x.js'), 'module.exports = 2;\n');
        r.git('commit', '-qam', 'B');
        // the checkout's selector is not the pinned commit's (a checkout that moved, or an edit)
        fs.writeFileSync(path.join(r.repo, 'scripts', 'test-impact.js'), "console.log('mode: none (the checkout\\'s selector)');\n");
        // a fake Mac: reachable, and its gate lock is taken, so the gate prints its plan and stops there
        fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nfor a; do last="$a"; done\n[ "$last" = true ] && exit 0\nexit 1\n', { mode: 0o755 });
        const env = { ...r.env, PATH: `${bin}${path.delimiter}${r.env.PATH}`, PIGTV_MAC_HOST: 'fake' };
        const res = spawnSync('bash', ['scripts/mac-gate.sh', '--changed'], { cwd: r.repo, env, encoding: 'utf8' });
        assert.equal(res.status, 4, res.stdout + res.stderr);
        assert.match(res.stdout, /^mode: selected/m, res.stdout);
        assert.doesNotMatch(res.stdout, /checkout's selector/);
        assert.deepEqual(fs.readdirSync(path.join(r.repo, 'scripts')).filter((f) => f.startsWith('.')), [], 'its temp copy is removed');
    } finally { fs.rmSync(bin, { recursive: true, force: true }); r.done(); }
});

// #375: the four mediums Codex left on D-82.
test('a build-number change counts only where the number was: a moved BUILD declaration runs the tests (#375)', () => {
    const v = (build, moved) => moved
        ? `const pkg = require('../package.json');\nconst build = process.env.PIGTV_BUILD || BUILD;\nconst BUILD = '${build}';\n`
        : `const pkg = require('../package.json');\nconst BUILD = '${build}';\nconst build = process.env.PIGTV_BUILD || BUILD;\n`;
    assert.equal(buildOnlyChange(v('0927'), v('0928')), true);
    assert.equal(buildOnlyChange(v('0927'), v('0928', true)), false, 'moved below its first use');
    assert.equal(buildOnlyChange(v('0927'), v('0927', true)), false, 'moved, number unchanged');
    assert.equal(buildOnlyChange(v('0927'), v('0927')), false, 'no change at all');
    assert.equal(buildOnlyChange(v('0927'), v('0928') + "const BUILD = '0929';\n"), false, 'a second declaration');
});

test('the build-number exemption is judged on the two files, through the selector (#375)', { skip: NO_GIT }, () => {
    const r = gitRepo();
    const mapFile = path.join(r.repo, '..', `${path.basename(r.repo)}-map.json`);
    try {
        const ver = (b, moved) => moved ? `const x = BUILD;\nconst BUILD = '${b}';\n` : `const BUILD = '${b}';\nconst x = BUILD;\n`;
        fs.writeFileSync(path.join(r.repo, 'server', 'version.mts'), ver('0001'));
        fs.writeFileSync(path.join(r.repo, 'test', 'a.test.js'), "require('../server/version.mts');\n");
        r.git('add', '-A'); r.git('commit', '-qm', 'A');
        fs.writeFileSync(mapFile, JSON.stringify({ version: MAP_VERSION, passed: true, clean: true, commit: r.git('rev-parse', 'HEAD'),
            tests: { 'test/a.test.js': ['server/version.mts'] } }));
        fs.writeFileSync(path.join(r.repo, 'server', 'version.mts'), ver('0002'));
        assert.match(r.impact('select', '--map', mapFile, '--worktree').stdout, /^mode: none/);
        fs.writeFileSync(path.join(r.repo, 'server', 'version.mts'), ver('0002', true));
        assert.match(r.impact('select', '--map', mapFile, '--worktree').stdout, /^mode: selected/);
        r.git('commit', '-qam', 'B (moved)');
        assert.match(r.impact('select', '--map', mapFile).stdout, /^mode: selected/);
    } finally { fs.rmSync(mapFile, { force: true }); r.done(); }
});

test('a selected test file with a space in its name runs the full suite rather than being dropped by the gate (#375)', () => {
    const all = [...ALL, 'test/two words.test.js'];
    const map = { ...MAP, tests: { ...MAP.tests, 'test/two words.test.js': ['server/services/x.js'] } };
    const p = plan(['server/services/x.js'], map, opts({ allTests: all }));
    assert.equal(p.mode, 'full', p.reason);
    assert.equal(plan(['server/db.js'], map, opts({ allTests: all })).mode, 'selected', 'unaffected when it is not picked');
});

test('a selected test file whose name the shell would expand (a glob) runs the full suite, never its look-alike (#375, Codex)', () => {
    for (const odd of ['test/a[1].test.js', 'test/a*.test.js', 'test/a?.test.js', "test/a'b.test.js", 'test/a$b.test.js']) {
        const all = [...ALL, odd, 'test/a1.test.js'];
        const map = { ...MAP, tests: { ...MAP.tests, [odd]: ['server/services/x.js'] } };
        assert.equal(plan(['server/services/x.js'], map, opts({ allTests: all })).mode, 'full', odd);
    }
});

test('the tracer: a child given a copy of the environment with its own NODE_OPTIONS is still traced, and a promisified execFile keeps its shape (#375)', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-impact-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-impact-out-'));
    try {
        for (const d of ['test', 'server', 'public']) fs.mkdirSync(path.join(repo, d));
        fs.writeFileSync(path.join(repo, 'public', 'page.css'), 'body {}\n');
        fs.writeFileSync(path.join(repo, 'server', 'child.js'),
            "require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'page.css')); process.stdout.write('ok');\n");
        fs.writeFileSync(path.join(repo, 'test', 'probe.test.js'), [
            "const cp = require('child_process'); const util = require('util'); const path = require('path');",
            "const child = path.join(__dirname, '..', 'server', 'child.js');",
            // like crash-record.test.js: all of process.env (which carries the run's marker) and NODE_OPTIONS of its own
            "const r = cp.spawnSync(process.execPath, ['--no-warnings', child], { env: { ...process.env, NODE_OPTIONS: '--no-deprecation' } });",
            "if (r.status !== 0) throw new Error('child failed');",
            "util.promisify(cp.execFile)(process.execPath, ['-e', '1']).then((res) => {",
            "  if (typeof res !== 'object' || res.stdout !== '' || res.stderr !== '') throw new Error('promisified execFile resolved to ' + JSON.stringify(res));",
            "});",
            '',
        ].join('\n'));
        const tracer = path.join(__dirname, '..', 'scripts', 'test-impact-trace.js');
        const env = { ...process.env, PIGTV_IMPACT_REPO: repo, PIGTV_IMPACT_DIR: out, NODE_OPTIONS: `--require "${tracer}"` };
        delete env.PIGTV_IMPACT_TEST;
        delete env.NODE_TEST_CONTEXT;
        const res = spawnSync(process.execPath, ['--test', 'test/probe.test.js'], { cwd: repo, env, encoding: 'utf8' });
        assert.equal(res.status, 0, res.stdout + res.stderr);
        const noted = fs.readFileSync(path.join(out, 'test_probe.test.js.txt'), 'utf8').split('\n').filter(Boolean);
        assert.ok(noted.includes('public/page.css'), 'what the child read: ' + noted.join(','));
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
        fs.rmSync(out, { recursive: true, force: true });
    }
});

test('every test file has a plain name: node --test and the gate read their arguments as globs (#375, Codex sign-off)', () => {
    // npm test, the gate's full run (record) and its --changed list all hand file names to node --test, which treats
    // them as glob patterns: test/a[1].test.js would run test/a1.test.js instead. So no such name may exist.
    const odd = fs.readdirSync(path.join(__dirname)).filter((f) => f.endsWith('.test.js') && !/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.test\.js$/.test(f));
    assert.deepEqual(odd, [], `rename: ${odd.join(', ')}`);
});

test("1.6.1 B3: a client-visible or stylesheet change always runs contract-golden and web-css-tokens, whatever the map says", () => {
    const all = [...ALL, "test/contract-golden.test.js", "test/web-css-tokens.test.js"];
    const o = opts({ allTests: all });
    assert.deepEqual(plan(["server/services/x.js"], MAP, o).run, ["test/a.test.js", "test/contract-golden.test.js"]);
    assert.deepEqual(plan(["docs/CLIENT-CONTRACT.md"], MAP, o).run, ["test/a.test.js", "test/contract-golden.test.js"]);
    assert.deepEqual(plan(["public/js/app.js"], MAP, o).run, ["test/b.test.js", "test/c.test.js", "test/web-css-tokens.test.js"]);
    const css = plan(["public/css/main.css"], { ...MAP, tests: { ...MAP.tests, "test/c.test.js": ["public/css/main.css"] } }, o);
    assert.deepEqual(css.run, ["test/c.test.js", "test/web-css-tokens.test.js"]);
    assert.equal(plan(["server/version.mts"], MAP, { ...o, buildOnly: true }).mode, "none", "a build number alone still needs nothing");
    assert.equal(plan(["docs/PRODUCT.md"], MAP, o).mode, "none");
});
