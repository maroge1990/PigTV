const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Audit of 4 Dec 2026: a 31-module require cycle tied Sport to the playback core (streamCoordinator ->
// recordingGuideEnd -> sportsDashboard -> ... -> sportsEvents -> routes/library -> librarySearch -> recordingEngine ->
// streamCoordinator), so a change on either side reached the other's tests, and loading the playback core loaded the
// score collector. Both lazy (indented) and top-level requires count: a lazy require still joins the two at run time.
const SERVER = path.join(__dirname, '../server');
const SOURCE = /\.(js|mts|ts|cts)$/; // a server module, JavaScript or TypeScript

/**
 * While areas convert side by side, a converted module that another area still requires by its old name leaves one line
 * under that name (docs/architecture/typescript.md): exactly this, so nothing else can hide in it.
 */
function isForwarder(file) {
    const m = /^(.*)\.js$/.exec(file);
    if (!m || !fs.existsSync(`${m[1]}.mts`)) return false;
    const target = `require('./${path.basename(m[1])}.mts')`;
    return [target, `${target}.default`].some(t => fs.readFileSync(file, 'utf8') === `module.exports = ${t}; // until its last caller is converted\n`);
}

/**
 * The require/import graph, keyed by module id: the path under server/ without its extension, so a module keeps its
 * id (and every rule below keeps guarding it) when it becomes TypeScript (docs/architecture/typescript.md).
 */
function graph(root = SERVER) {
    const files = [];
    (function walk(dir) {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p); else if (SOURCE.test(p)) files.push(p);
        }
    })(root);
    const id = f => path.relative(root, f).split(path.sep).join('/').replace(SOURCE, '');
    const g = new Map();
    for (const f of files) {
        if (isForwarder(f)) continue; // the module itself is the .mts beside it
        assert.ok(!g.has(id(f)), `${id(f)} exists twice (.js and TypeScript)`);
        const out = [];
        // CommonJS requires and, in TypeScript modules, imports and re-exports.
        const text = fs.readFileSync(f, 'utf8');
        const specs = [...text.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g),
            ...(f.endsWith('.js') ? [] : text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g))];
        for (const m of specs) {
            let t = path.join(path.dirname(f), m[1]);
            if (!SOURCE.test(t)) t = fs.existsSync(`${t}.js`) ? `${t}.js` : path.join(t, 'index.js');
            if (fs.existsSync(t)) out.push(id(t));
        }
        g.set(id(f), out);
    }
    return g;
}

function reach(g, from) {
    const seen = new Set([from]);
    const todo = [from];
    while (todo.length) for (const n of g.get(todo.pop()) || []) if (!seen.has(n)) { seen.add(n); todo.push(n); }
    return seen;
}

/** A module a rule names must exist: a missing one would make the rule guard nothing. */
function node(g, id) {
    assert.ok(g.has(id), `${id}: no such module`);
    return id;
}
// The playback core: the modules a live play goes through.
const CORE_IDS = ['streamCoordinator', 'ingest', 'providerRouting', 'transcodeSession', 'channelWarming', 'playbackStrategy', 'feedLag']
    .map(n => `services/${n}`);
// Sport's pure helpers the recording window reads (the overrun cap), which load nothing else.
const SPORT_LEAVES = new Set(['services/sportOverrun', 'services/sportOnAir']);

/** What the playback core reaches that it must not: a Sport module, a recording rule or the engine, a router. */
function coreViolations(g) {
    const bad = [];
    for (const c of CORE_IDS.map(id => node(g, id))) {
        for (const f of reach(g, c)) {
            if (f.startsWith('routes/') || (/^services\/sport/.test(f) && !SPORT_LEAVES.has(f))
                || ['services/recordingGuideEnd', 'services/recordingEngine', 'services/recordingRules'].includes(f)) bad.push(`${c} reaches ${f}`);
        }
    }
    return bad;
}

test('the playback core loads no Sport module, recording rule or router', () => {
    assert.deepEqual(coreViolations(graph()), []);
});

test('the rules still hold when a core module becomes TypeScript (a renamed root guards as before)', () => {
    // A self-contained fixture (not a copy of server/, so it holds whichever files later convert): the core as stubs,
    // streamCoordinator converted, with an import the rules forbid.
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-boundaries-'));
    const put = (rel, text = '') => { fs.mkdirSync(path.dirname(path.join(copy, rel)), { recursive: true }); fs.writeFileSync(path.join(copy, rel), text); };
    try {
        for (const id of CORE_IDS) if (id !== 'services/streamCoordinator') put(`${id}.js`, 'module.exports = {};\n');
        put('services/streamCoordinator.mts', "import sportsDashboard from './sportsDashboard.js';\nexport const x = sportsDashboard;\n");
        put('services/sportsDashboard.js', 'module.exports = {};\n');
        assert.deepEqual(coreViolations(graph(copy)), ['services/streamCoordinator reaches services/sportsDashboard']);
        put('services/ingest.mts', 'export {};\n');
        assert.throws(() => graph(copy), /services\/ingest exists twice/);
        put('services/ingest.js', "module.exports = require('./ingest.mts'); // until its last caller is converted\n");
        put('services/ingest.mts', "import x from './sportsDashboard.js';\nexport default x;\n");
        assert.ok(coreViolations(graph(copy)).includes('services/ingest reaches services/sportsDashboard'), 'a forwarder is not the module');
        put('services/ingest.js', "module.exports = require('./ingest.mts'); // until its last caller is converted\nrequire('./sportsDashboard');\n");
        assert.throws(() => graph(copy), /services\/ingest exists twice/, 'and nothing more fits in one');
        fs.rmSync(path.join(copy, 'services/ingest.mts'));
        fs.rmSync(path.join(copy, 'services/feedLag.js'));
        assert.throws(() => coreViolations(graph(copy)), /services\/feedLag: no such module/);
    } finally { fs.rmSync(copy, { recursive: true, force: true }); }
});

test('no Sport module reaches the playback core', () => {
    const g = graph();
    const CORE = CORE_IDS.map(id => node(g, id));
    const core = new Set(CORE);
    for (const f of g.keys()) {
        if (!/^services\/sport/.test(f)) continue;
        const hit = [...reach(g, f)].filter(n => core.has(n));
        // Through the recording engine is the one allowed route (Sport schedules recordings); it must not be a cycle.
        if (!hit.length) continue;
        const back = CORE.some(c => reach(g, c).has(f));
        assert.equal(back, false, `${f} and the playback core (${hit.join(', ')}) are in one require cycle`);
    }
});

test('services never require a router', () => {
    const g = graph();
    for (const [f, deps] of g) {
        if (!f.startsWith('services/')) continue;
        const routers = deps.filter(d => d.startsWith('routes/'));
        assert.deepEqual(routers, [], `${f} requires ${routers.join(', ')}`);
    }
});

// Audit (Dec 2026): the recording engine is split into parts that never load the engine back, so a change to the
// engine's scheduling is not a change to how a capture is watched, which provider it uses, or what a restart does.
test('the recording engine\'s parts never load the engine', () => {
    const g = graph();
    const engine = node(g, 'services/recordingEngine');
    for (const part of ['recordingRoute', 'recordingCapture', 'recordingStartup', 'recordingClash', 'recordingRows', 'recordingFolderHealth']) {
        assert.equal(reach(g, node(g, `services/${part}`)).has(engine), false, `${part} reaches recordingEngine`);
    }
    const file = ['.js', '.mts'].map(x => path.join(SERVER, `${engine}${x}`)).find(f => fs.existsSync(f));
    const lines = fs.readFileSync(file, 'utf8').split('\n').length;
    assert.ok(lines < 1800, `recordingEngine is ${lines} lines: split it rather than grow it back`);
});
