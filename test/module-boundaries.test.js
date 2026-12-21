const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Audit of 4 Dec 2026: a 31-module require cycle tied Sport to the playback core (streamCoordinator ->
// recordingGuideEnd -> sportsDashboard -> ... -> sportsEvents -> routes/library -> librarySearch -> recordingEngine ->
// streamCoordinator), so a change on either side reached the other's tests, and loading the playback core loaded the
// score collector. Both lazy (indented) and top-level requires count: a lazy require still joins the two at run time.
const SERVER = path.join(__dirname, '../server');
const SOURCE = /\.(js|mts|ts|cts)$/; // a server module, JavaScript or TypeScript

function graph() {
    const files = [];
    (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p); else if (SOURCE.test(p)) files.push(p);
        }
    })(SERVER);
    const g = new Map();
    for (const f of files) {
        const out = [];
        // CommonJS requires and, in TypeScript modules (docs/architecture/typescript.md), imports and re-exports.
        const text = fs.readFileSync(f, 'utf8');
        const specs = [...text.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g),
            ...(f.endsWith('.js') ? [] : text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g))];
        for (const m of specs) {
            let t = path.join(path.dirname(f), m[1]);
            if (!SOURCE.test(t)) t = fs.existsSync(`${t}.js`) ? `${t}.js` : path.join(t, 'index.js');
            if (fs.existsSync(t)) out.push(t);
        }
        g.set(f, out);
    }
    return g;
}

function reach(g, from) {
    const seen = new Set([from]);
    const todo = [from];
    while (todo.length) for (const n of g.get(todo.pop()) || []) if (!seen.has(n)) { seen.add(n); todo.push(n); }
    return seen;
}

const rel = f => path.relative(SERVER, f).split(path.sep).join('/');
// The playback core: the modules a live play goes through.
const CORE = ['streamCoordinator', 'ingest', 'providerRouting', 'transcodeSession', 'channelWarming', 'playbackStrategy', 'feedLag']
    .map(n => path.join(SERVER, 'services', `${n}.js`));
// Sport's pure helpers the recording window reads (the overrun cap), which load nothing else.
const SPORT_LEAVES = new Set(['services/sportOverrun.js', 'services/sportOnAir.js']);

test('the playback core loads no Sport module, recording rule or router', () => {
    const g = graph();
    for (const core of CORE) {
        const bad = [...reach(g, core)].map(rel).filter(f => f.startsWith('routes/')
            || (/^services\/sport/.test(f) && !SPORT_LEAVES.has(f))
            || ['services/recordingGuideEnd.js', 'services/recordingEngine.js', 'services/recordingRules.js'].includes(f));
        assert.deepEqual(bad, [], `${rel(core)} reaches ${bad.join(', ')}`);
    }
});

test('no Sport module reaches the playback core', () => {
    const g = graph();
    const core = new Set(CORE);
    for (const f of g.keys()) {
        if (!/^services\/sport/.test(rel(f))) continue;
        const hit = [...reach(g, f)].filter(n => core.has(n)).map(rel);
        // Through the recording engine is the one allowed route (Sport schedules recordings); it must not be a cycle.
        if (!hit.length) continue;
        const back = CORE.some(c => reach(g, c).has(f));
        assert.equal(back, false, `${rel(f)} and the playback core (${hit.join(', ')}) are in one require cycle`);
    }
});

test('services never require a router', () => {
    const g = graph();
    for (const [f, deps] of g) {
        if (!rel(f).startsWith('services/')) continue;
        const routers = deps.map(rel).filter(d => d.startsWith('routes/'));
        assert.deepEqual(routers, [], `${rel(f)} requires ${routers.join(', ')}`);
    }
});

// Audit (Dec 2026): the recording engine is split into parts that never load the engine back, so a change to the
// engine's scheduling is not a change to how a capture is watched, which provider it uses, or what a restart does.
test('the recording engine\'s parts never load the engine', () => {
    const g = graph();
    const engine = path.join(SERVER, 'services', 'recordingEngine.js');
    for (const part of ['recordingRoute', 'recordingCapture', 'recordingStartup', 'recordingClash', 'recordingRows', 'recordingFolderHealth']) {
        const f = path.join(SERVER, 'services', `${part}.js`);
        assert.ok(g.has(f), `${part}.js exists`);
        assert.equal(reach(g, f).has(engine), false, `${part}.js reaches recordingEngine.js`);
    }
    const lines = fs.readFileSync(engine, 'utf8').split('\n').length;
    assert.ok(lines < 1800, `recordingEngine.js is ${lines} lines: split it rather than grow it back`);
});
