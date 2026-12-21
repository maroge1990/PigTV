const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

// The server's TypeScript conventions (restructure phase 0 pilot, docs/architecture/typescript.md): ES modules in .mts
// files, run by Node's own type stripping with no build step, required from CommonJS with their extension, and
// checked by tsc --noEmit.
const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}
const tsModules = walk(SERVER).filter((f) => /\.(mts|cts|ts)$/.test(f));

test('this Node strips types, at the version package.json pins', () => {
    assert.equal(process.features.typescript, 'strip');
    const [major, minor] = process.versions.node.split('.').map(Number);
    const [, wantMajor, wantMinor] = /^>=(\d+)\.(\d+)\.\d+$/.exec(pkg.engines.node).map(Number);
    assert.ok(major > wantMajor || (major === wantMajor && minor >= wantMinor), `Node ${process.versions.node} < ${pkg.engines.node}`);
});

test('TypeScript and the Node types are pinned exactly', () => {
    for (const name of ['typescript', '@types/node']) assert.match(pkg.devDependencies[name] || '', /^\d+\.\d+\.\d+$/, name);
});

test('server TypeScript is .mts only: one module format, never left to detection', () => {
    assert.ok(tsModules.length > 0, 'the pilot module is there');
    assert.deepEqual(tsModules.filter((f) => !f.endsWith('.mts')).map((f) => path.relative(ROOT, f)), []);
});

// A worker or child entry point (a file some server module require.resolve()s or import.meta.resolve()s) may need its
// launch context (workerData, an IPC channel) at load, so it is only parsed with --check here; its own tests launch it.
// The literal first argument, whatever follows it (options, a trailing comma) and with comments before it.
const RESOLVE = /(?:require|import\.meta)\.resolve\(\s*(?:(?:\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)\s*)*['"`](\.[^'"`]+)['"`]/g;
const resolvedFrom = (file, text) => [...text.matchAll(RESOLVE)].map((m) => path.join(path.dirname(file), m[1]));
const entryPoints = new Set(walk(SERVER).filter((f) => /\.(js|mts)$/.test(f))
    .flatMap((f) => resolvedFrom(f, fs.readFileSync(f, 'utf8'))));

test('a worker entry is recognised however its resolve() call is written', () => {
    const forms = ["require.resolve('./w.mts')", 'require.resolve(\n    "./w.mts",\n)', "require.resolve('./w.mts', { paths: [x] })",
        "import.meta.resolve(/* the worker */ './w.mts')", 'require.resolve(// the worker\n`./w.mts`)'];
    for (const form of forms) assert.deepEqual(resolvedFrom(path.join(SERVER, 'services/a.js'), form), [path.join(SERVER, 'services/w.mts')], form);
});

test('every server TypeScript library module loads from CommonJS with no warning', () => {
    const libraries = tsModules.filter((f) => !entryPoints.has(f));
    const script = `for (const f of JSON.parse(process.argv[1])) require(f);`;
    const run = spawnSync(process.execPath, ['-e', script, JSON.stringify(libraries)], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '', 'no ExperimentalWarning or module-type warning');
});

test('every server TypeScript worker or child entry point parses with no warning', () => {
    for (const f of tsModules.filter((x) => entryPoints.has(x))) {
        const run = spawnSync(process.execPath, ['--check', f], { cwd: ROOT, encoding: 'utf8' });
        assert.equal(run.status, 0, `${path.relative(ROOT, f)}: ${run.stderr}`);
        assert.equal(run.stderr, '', path.relative(ROOT, f));
    }
});

test('the publish workflow runs the type check before it builds the image (the image has no typescript)', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/docker-publish.yml'), 'utf8');
    const check = wf.indexOf('run: npm run typecheck');
    assert.ok(check > 0, 'docker-publish.yml runs npm run typecheck');
    assert.ok(check < wf.indexOf('docker/build-push-action'), 'before the image is built');
});

test('tsc --noEmit passes', (t) => {
    let tsc;
    try {
        const manifest = require.resolve('typescript/package.json', { paths: [ROOT] }); // the package exports no bin path
        tsc = path.join(path.dirname(manifest), require(manifest).bin.tsc);
    } catch {
        // The image installs no dev dependencies (npm ci --omit=dev) and runs this file too; test.yml and the Mac gate check.
        t.skip('typescript is not installed here (an --omit=dev install)');
        return;
    }
    try {
        execFileSync(process.execPath, [tsc, '-p', path.join(ROOT, 'tsconfig.json')], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
    } catch (e) {
        assert.fail(`tsc found errors:\n${e.stdout}${e.stderr}`);
    }
});
