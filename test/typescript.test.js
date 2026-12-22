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
    // The checker is TypeScript 7 under an alias: openapi-typescript needs the 5.x compiler API under "typescript".
    assert.match(pkg.devDependencies['typescript-7'] || '', /^npm:typescript@7\.\d+\.\d+$/, 'typescript-7');
});

test('every server module is .mts: one module format, never left to detection, and no JavaScript comes back', () => {
    assert.ok(tsModules.length > 0, 'server/ was read');
    assert.deepEqual(walk(SERVER).filter((f) => /\.(c|m)?(js|ts)$/.test(f) && !f.endsWith('.mts')).map((f) => path.relative(ROOT, f)), []);
});

// A worker or child entry point may need its launch context (workerData, an IPC channel) at load, so it is only parsed
// with --check here; its own tests launch it. An entry point is called <name>Worker or <name>Child (all of today's are).
// Any doubt sends a file to the load check, which fails loudly, never to the weaker syntax check.
// Both must hold to skip the load check: the name, and a module in server/ that resolves the file to start it. So an
// unlaunched library named ...Worker is still required, and a launched file named otherwise fails loudly (rename it).
const ENTRY = /(Worker|Child)\.mts$/;
const launched = new Set(walk(SERVER).filter((x) => /\.(js|mts)$/.test(x)).flatMap((f) =>
    [...fs.readFileSync(f, 'utf8').matchAll(/(?:(?:lazyR|r)equire|import\.meta)\.resolve\(\s*['"](\.\/[\w.-]+)['"]\s*[,)]/g)]
        .map((m) => path.join(path.dirname(f), m[1]))));
// index.mts and start/ are the start itself: loading them starts a server (test/helpers/server.js does).
const START = [path.join(SERVER, 'index.mts'), path.join(SERVER, 'start') + path.sep];
const isEntry = (f) => (ENTRY.test(f) && launched.has(f)) || START.some((s) => f.startsWith(s));

test('every worker and child entry point the server starts is named <name>Worker or <name>Child', () => {
    // What a module hands to new Worker()/fork()/spawn(), it require.resolve()s (test/app-root.test.js): a check on the
    // callers as they are written today, so the naming rule holds for every entry point there is.
    for (const f of walk(SERVER).filter((x) => /\.(js|mts)$/.test(x))) {
        const text = fs.readFileSync(f, 'utf8');
        for (const m of text.matchAll(/(?:(?:lazyR|r)equire|import\.meta)\.resolve\(\s*['"](\.\/[\w.-]+)['"]/g)) {
            const target = path.join(path.dirname(f), m[1]);
            if (!target.startsWith(SERVER)) continue;
            assert.match(path.basename(target), /(Worker|Child)\.(js|mts)$/, `${path.relative(ROOT, f)} starts ${m[1]}`);
        }
    }
});

test('every server TypeScript library module loads from CommonJS with no warning', () => {
    const libraries = tsModules.filter((f) => !isEntry(f));
    const script = `for (const f of JSON.parse(process.argv[1])) require(f);`;
    const run = spawnSync(process.execPath, ['-e', script, JSON.stringify(libraries)], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '', 'no ExperimentalWarning or module-type warning');
});

test('every server TypeScript worker or child entry point parses with no warning', () => {
    for (const f of tsModules.filter(isEntry)) {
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
        const manifest = require.resolve('typescript-7/package.json', { paths: [ROOT] }); // the package exports no bin path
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
