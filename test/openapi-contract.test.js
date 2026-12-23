'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');

// Restructure phase 1 (plan 3.1): api/openapi.yaml is the contract the Apple client and the web app are generated from.
// This file checks it four ways, none of which reads the spec to decide what the spec must hold:
//   - against the server: every Express route is an operation and every operation a route;
//   - against the clients, both directions: every request a client makes (the web scan, the hand-kept additions in
//     api/client-inventory.json, the Apple inventory, the legacy Apple routes) is an operation that names that client
//     in `x-pigtv-clients`, and every operation that names a client is a request that client makes;
//   - against real answers: every golden (test/golden) and real-shaped fixture (test/fixtures/real-shaped) validates
//     against its operation's response schema;
//   - as a document: valid OpenAPI 3.1, unique operation ids, every operation the Apple app reads JSON from typed.
const ROOT = path.join(__dirname, '..');

// The image installs no dev dependencies (npm ci --omit=dev) and runs this file too: there it is skipped, so
// docker-publish.yml runs it on the runner before the image is built.
test('docker-publish.yml checks the contract before the image is built', () => {
    const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/docker-publish.yml'), 'utf8');
    const check = wf.indexOf('run: node --test test/openapi-contract.test.js');
    assert.ok(check > 0 && check < wf.indexOf('docker/build-push-action'));
});
const missing = ['yaml', 'ajv'].filter((name) => {
    try { require.resolve(`${name}/package.json`); return false; } catch { return true; }
});
if (missing.length) {
    test('the API contract', { skip: `${missing.join(' and ')} not installed here (an --omit=dev install)` }, () => {});
    return;
}
const YAML = require('yaml');
const Ajv2020 = require('ajv/dist/2020').default;
const SPEC_FILE = path.join(ROOT, 'api/openapi.yaml');
const spec = YAML.parse(fs.readFileSync(SPEC_FILE, 'utf8'));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const extra = readJson('api/client-inventory.json');
const webScan = readJson('api/prep/client-inventory-web.json');
const apple = readJson('api/prep/client-inventory-apple.json');
const appleRoutes = require('./helpers/apple-client-routes');

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
const CLIENTS = new Set(['web', 'apple', 'apple-legacy', 'apple-next', 'media', 'ops']);

// One shape for every way a path is written: `{id}`, `:id`, `${x}`, `<key>`, `{p}` are all "one segment's parameter".
const pattern = (p) => p.split('?')[0].replace(/\$\{[^}]*\}|\{[^}]*\}|<[^>]*>|:\w+/g, '{}');
const ops = [];
for (const [p, item] of Object.entries(spec.paths)) {
    for (const m of METHODS) if (item[m]) ops.push({ method: m.toUpperCase(), path: p, pat: pattern(p), op: item[m] });
}
// A literal segment of a request (`master.m3u8`) never stands for a parameter: only a template's own `{}` does, or one of
// the sample values the hand-kept route lists and the stored answers use for ids (round 2: the segment operation must
// not stand in for a missing playlist operation).
const SAMPLE = /^(\d+|[0-9a-f]{8,}|abc|some-session-id|e1|seg_0\.ts|init\.mp4|\d+\.jpg|AFL|EPL)$/;
const segMatch = (specSeg, seg) => {
    if (specSeg === seg) return 2;
    if (!specSeg.includes('{}')) return 0;
    if (!seg.includes('{}') && !SAMPLE.test(seg)) return 0;
    const re = new RegExp('^' + specSeg.split('{}').map((s) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&')).join('[^/]+') + '$');
    return re.test(seg) ? 1 : 0;
};
// The operation a request names: same method, each segment equal or a parameter, the most literal match winning. That
// this is also the route Express dispatches it to is checked against the real routers below.
// A client's request must name its own method: a HEAD the app sends needs a HEAD operation (Codex r1 M6), even though
// Express answers it through the GET route.
function find(method, rawPath) {
    const segs = pattern(rawPath).split('/');
    let best = null, bestScore = -1;
    for (const o of ops) {
        if (o.method !== method) continue;
        const ss = o.pat.split('/');
        if (ss.length !== segs.length) continue;
        let score = 0, ok = true;
        for (let i = 0; i < ss.length && ok; i++) { const s = segMatch(ss[i], segs[i]); if (!s) ok = false; else score += s; }
        if (ok && score > bestScore) { best = o; bestScore = score; }
    }
    return best;
}
const clientsOf = (o) => o.op['x-pigtv-clients'] || [];
const queryNames = (o) => new Set((o.op.parameters || []).filter((p) => p.in === 'query').map((p) => p.name));

// ---- the requests each client makes
const sourceLines = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
// The `?${expr}` and `&${expr}` pieces at a call site, and the `name=` pieces written by the function that holds it (from the nearest
// line above that opens a function, at most 20 lines up).
function queryBuilders(site) {
    const [file, n] = site.split(':');
    return [...sourceLines(file)[n - 1].matchAll(/[?&]\$\{([^}]*)\}/g)].map((m) => m[1]);
}
function queryNamesWritten(site) {
    const [file, n] = site.split(':');
    const lines = sourceLines(file);
    let from = n - 1;
    while (from > Math.max(0, n - 21) && !/=>\s*\{\s*$/.test(lines[from])) from--;
    return new Set(lines.slice(from, n).join('\n').match(/(?<=['"`&])\w+(?==)/g) || []);
}
const webRequests = [], unreadQueries = [];
for (const r of webScan.requests) {
    if (extra.webIgnore.some((i) => i.method === r.method && i.path === r.path)) continue;
    // A bare string literal (`GET?`: an href, a src, a path kept in a variable) is a GET, unless the hand-kept list
    // explains every one of its call sites (Codex r1 M8: never a whole path, which would hide a real GET elsewhere).
    if (r.method === 'GET?' && r.sites.every((site) => extra.web.some((e) => pattern(e.path) === pattern(r.path) && e.sites.includes(site)))) continue;
    let queries = r.queries.flatMap((q) => q.split('&').map((kv) => kv.split('=')[0])).filter((q) => q && q !== '{p}');
    // A query built at run time (`?${params}`) names nothing the scan can read: its names are kept by hand, one entry
    // per builder (fix check 2): the call site, the builder's own text, and the names. Each builder on the line must
    // have its entry, and the entry's names must be exactly the `name=` pieces its function writes.
    if (r.queries.some((q) => q.split('&').includes('{p}'))) {
        const kept = [];
        for (const site of r.sites) {
            const builders = queryBuilders(site);
            for (const fragment of builders) {
                const e = extra.webQueries.find((q) => q.method === r.method && q.path === r.path && q.site === site && q.fragment === fragment);
                if (!e) { unreadQueries.push(`${r.method} ${r.path} (${site}): no webQueries entry for ?\${${fragment}}`); continue; }
                const written = queryNamesWritten(site);
                if ([...e.names].sort().join() !== [...written].sort().join()) unreadQueries.push(`${r.method} ${r.path} (${site}): names ${e.names} but the builder writes ${[...written]}`);
                kept.push(...e.names);
            }
            if (!builders.length) unreadQueries.push(`${r.method} ${r.path} (${site}): no ?\${...} builder on that line`);
        }
        queries = [...queries, ...kept];
    }
    webRequests.push({ method: r.method.replace('?', ''), path: r.path, queries, where: r.sites[0] });
}
for (const e of extra.web) webRequests.push({ method: e.method, path: e.path, queries: e.query || [], where: e.sites[0] });
const appleRequests = apple.map((r) => ({ method: r.method, path: r.path, where: r.callSites[0],
    queries: (r.query || []).map((q) => q.name).filter((n) => /^\w+$/.test(n) && n !== 'token') }));
const legacyRequests = appleRoutes.map(([method, route]) => ({ method, path: route, where: 'test/helpers/apple-client-routes.js',
    queries: [...new URLSearchParams(route.split('?')[1] || '').keys()] }));

// ---- the server's routes, read from the real app in a sandbox copy (loading it opens a database). server/index.mts is
// loaded with listen() stubbed, so nothing starts; its app's stack is then walked in order (Codex r1 M7):
//  - every router mounted on it must be one of the `app.use('<path>', ..., require('./routes/x'))` mounts, at that
//    path, and hold only routes and plain middleware (a nested router could not be listed, and fails);
//  - each operation's path, with its parameters filled in, is requested from the running app with every route's own
//    handlers swapped for a marker (route-lister.js), and must reach that operation's own route: a literal route
//    shadowed by a parameter route, or middleware that ends one method before its route, fails here.
let sandbox, serverRoutes, dispatched;
before(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-openapi-')));
    fs.cpSync(path.join(ROOT, 'server'), path.join(sandbox, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(sandbox, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
    const lister = path.join(__dirname, 'helpers/route-lister.js');
    const env = { ...process.env, JWT_SECRET: 'test-only-openapi-signing-key-at-least-32-chars', PIGTV_DB_BACKUPS: '0' };
    // The answer goes to a file: loading index.js logs to stdout.
    const answer = path.join(sandbox, 'routes.json');
    execFileSync(process.execPath, [lister, JSON.stringify(ops.map((o) => [o.method, o.path])), answer], { cwd: sandbox, env, stdio: 'ignore' });
    const out = JSON.parse(fs.readFileSync(answer, 'utf8'));
    assert.deepEqual(out.problems, [], 'every API route can be listed');
    serverRoutes = out.routes.filter(([, p]) => p.startsWith('/api/'));
    dispatched = out.dispatch;
});
after(() => {
    try { fs.rmSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS temp cleaner */ }
});

test('the spec is a valid OpenAPI 3.1 document', async () => {
    const { Validator } = await import('@seriousme/openapi-schema-validator');
    const result = await new Validator().validate(spec);
    assert.ok(result.valid, JSON.stringify(result.errors, null, 1));
    assert.match(spec.openapi, /^3\.1\./);
});

test('every operation has a unique id, its clients, and declares its path parameters', () => {
    const ids = new Map();
    for (const o of ops) {
        const where = `${o.method} ${o.path}`;
        assert.ok(o.op.operationId, `${where}: operationId`);
        assert.ok(!ids.has(o.op.operationId), `${where}: operationId ${o.op.operationId} also on ${ids.get(o.op.operationId)}`);
        ids.set(o.op.operationId, where);
        const clients = clientsOf(o);
        assert.ok(clients.length, `${where}: x-pigtv-clients names who calls it`);
        for (const c of clients) assert.ok(CLIENTS.has(c), `${where}: unknown client ${c}`);
        if (clients.includes('media') || clients.includes('ops')) assert.ok(o.op['x-pigtv-caller'], `${where}: x-pigtv-caller says what reaches it`);
        for (const p of o.op.parameters || []) assert.match(p.name, /^[A-Za-z_]\w*$/, `${where}: parameter name ${p.name}`);
        const declared = (o.op.parameters || []).filter((p) => p.in === 'path').map((p) => p.name).sort();
        const inPath = [...o.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
        assert.deepEqual(declared, inPath, `${where}: path parameters`);
        assert.ok(o.op.responses && Object.keys(o.op.responses).some((s) => /^2/.test(s)), `${where}: a 2xx response`);
    }
});

test('the spec and the server have the same routes', () => {
    const missing = [], extraOps = [];
    for (const [method, p] of serverRoutes) {
        if (!ops.some((o) => o.method === method && o.pat === pattern(p))) missing.push(`${method} ${p}`);
    }
    for (const o of ops) {
        const reached = serverRoutes.some(([m, p]) => pattern(p) === o.pat && (m === o.method || (o.method === 'HEAD' && m === 'GET')));
        if (!reached) extraOps.push(`${o.method} ${o.path}`);
    }
    assert.ok(serverRoutes.length > 100, 'the routers were read');
    assert.deepEqual(missing, [], 'server routes the spec does not describe');
    assert.deepEqual(extraOps, [], 'operations no server route answers');
});

test('each operation\'s path reaches its own route, in the server\'s order', () => {
    const wrong = [];
    for (const o of ops) {
        const got = dispatched[`${o.method} ${o.path}`];
        if (!got || pattern(got) !== o.pat) wrong.push(`${o.method} ${o.path} -> ${got || 'nothing'}`);
    }
    assert.deepEqual(wrong, []);
});

function checkClient(requests, client, { also = [] } = {}) {
    const problems = [];
    for (const r of requests) {
        const o = find(r.method, r.path);
        if (!o) { problems.push(`${r.method} ${r.path} (${r.where}): no operation`); continue; }
        if (![client, ...also].some((c) => clientsOf(o).includes(c))) problems.push(`${r.method} ${r.path} (${r.where}): ${o.op.operationId} does not list ${client}`);
        const known = queryNames(o);
        for (const q of r.queries) if (!known.has(q)) problems.push(`${r.method} ${r.path} (${r.where}): query "${q}" not declared on ${o.op.operationId}`);
    }
    return problems;
}

test('every request the web app makes is an operation for the web', () => {
    assert.deepEqual(unreadQueries, [], 'queries built at run time need their names in api/client-inventory.json webQueries');
    assert.deepEqual(checkClient(webRequests, 'web'), []);
});

test('every request the Apple app makes is an operation for the Apple app', () => {
    assert.deepEqual(checkClient(appleRequests, 'apple'), []);
    assert.deepEqual(checkClient(legacyRequests, 'apple', { also: ['apple-legacy'] }), []);
});

test('every operation that names a client is a request that client makes', () => {
    const reached = (list, o) => list.some((r) => find(r.method, r.path) === o);
    const problems = [];
    for (const o of ops) {
        const c = clientsOf(o), where = `${o.method} ${o.path} (${o.op.operationId})`;
        if (c.includes('web') && !reached(webRequests, o)) problems.push(`${where}: lists web, which never asks for it`);
        if (c.includes('apple') && !reached(appleRequests, o)) problems.push(`${where}: lists apple, which never asks for it`);
        if (c.includes('apple-next') && (reached(appleRequests, o) || reached(legacyRequests, o))) problems.push(`${where}: lists apple-next, but the app calls it already (apple)`);
        if (c.includes('apple-legacy')) {
            if (!reached(legacyRequests, o)) problems.push(`${where}: lists apple-legacy but is not in apple-client-routes.js`);
            if (reached(appleRequests, o)) problems.push(`${where}: lists apple-legacy, but today's app still calls it (apple)`);
        }
    }
    assert.deepEqual(problems, []);
});

test('the committed web inventory is what the scan finds today', () => {
    const fresh = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'api/prep/web-inventory.js')], { encoding: 'utf8' }));
    assert.deepEqual(fresh, webScan, 'run: node api/prep/web-inventory.js > api/prep/client-inventory-web.json');
});

// ---- real answers against the schemas
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
ajv.addSchema(spec, 'pigtv-openapi');
const ptr = (s) => s.replace(/~/g, '~0').replace(/\//g, '~1');
// A response with its local references followed to the end (fix check 4: an alias of an alias), and the JSON pointer
// of where it ends. A reference that leaves the document, points nowhere or loops throws.
function follow(o, status) {
    let r = o.op.responses[String(status)];
    if (!r) return null;
    let base = `#/paths/${ptr(o.path)}/${o.method.toLowerCase()}/responses/${status}`;
    const seen = new Set();
    while (r.$ref) {
        const m = /^#\/components\/responses\/([^/]+)$/.exec(r.$ref);
        if (!m) throw new Error(`${o.op.operationId} ${status}: unsupported reference ${r.$ref}`);
        if (seen.has(m[1])) throw new Error(`${o.op.operationId} ${status}: reference loop at ${m[1]}`);
        seen.add(m[1]);
        // Own properties only (fix check 5): `constructor` is not a response.
        const all = spec.components.responses || {};
        r = Object.hasOwn(all, m[1]) && all[m[1]] && typeof all[m[1]] === 'object' ? all[m[1]] : null;
        if (!r) throw new Error(`${o.op.operationId} ${status}: ${m[1]} is not a response`);
        base = `#/components/responses/${ptr(m[1])}`;
    }
    return { resp: r, base };
}
function responseSchema(o, status) {
    const f = follow(o, status);
    const json = f && f.resp.content && f.resp.content['application/json'];
    if (!json) return null;
    return { schema: json.schema, ref: `pigtv-openapi${f.base}/content/application~1json/schema` };
}
const resolved = (o, status) => follow(o, status)?.resp;
const typed = (schema) => schema && Object.keys(schema).some((k) => !k.startsWith('x-') && k !== 'description');

function examples(dir) {
    const routes = readJson(`${dir}/routes.json`);
    return Object.entries(routes).map(([name, v]) => ({ name: `${dir}/${name}.json`, ...v, body: readJson(`${dir}/${name}.json`) }));
}
const answers = [...examples('test/golden'), ...examples('test/fixtures/real-shaped')];

test('every golden and real-shaped answer fits its operation\'s schema', () => {
    assert.ok(answers.length > 60, 'the answers were read');
    const problems = [];
    for (const a of answers) {
        const o = find(a.method, a.route);
        if (!o) { problems.push(`${a.name}: no operation for ${a.method} ${a.route}`); continue; }
        const rs = responseSchema(o, a.status);
        if (!rs) { problems.push(`${a.name}: ${o.op.operationId} has no JSON ${a.status} response`); continue; }
        if (!typed(rs.schema)) { problems.push(`${a.name}: ${o.op.operationId} ${a.status} is untyped`); continue; }
        const validate = ajv.getSchema(rs.ref) || ajv.compile({ $ref: rs.ref });
        if (!validate(a.body)) problems.push(`${a.name}: ${ajv.errorsText(validate.errors.slice(0, 5), { dataVar: 'answer' })}`);
    }
    assert.deepEqual(problems, []);
});

test('every JSON answer the Apple app reads is typed', () => {
    const problems = [];
    for (const r of appleRequests) {
        const o = find(r.method, r.path);
        if (!o) continue; // reported above
        for (const [status, resp] of Object.entries(o.op.responses)) {
            if (!/^2/.test(status)) continue;
            const rs = responseSchema(o, status);
            if (rs && !typed(rs.schema)) problems.push(`${o.op.operationId} ${status}`);
            if (!rs && !resolved(o, status).content && status !== '204' && !resolved(o, status)['x-pigtv-no-body']) problems.push(`${o.op.operationId} ${status}: no content and not marked bodyless`);
        }
    }
    assert.deepEqual([...new Set(problems)], []);
});

// Codex r1 H1-H3: an observed shape (x-pigtv-shape: observed) is what the stored answers happened to hold, so it may not
// require a field or refuse a null: a generated client would otherwise reject answers from branches no stored answer
// took. Written shapes (no marker) are checked against the server's own branches below.
test('observed shapes require nothing and refuse no null', () => {
    const problems = [];
    (function walk(node, where, observed) {
        if (!node || typeof node !== 'object') return;
        const obs = observed || node['x-pigtv-shape'] === 'observed';
        if (obs && Array.isArray(node.required) && node.required.length) problems.push(`${where}: required ${node.required.join(', ')}`);
        if (obs && node.properties) for (const [k, v] of Object.entries(node.properties)) {
            // A reference allows null when its component's own type list does (the form the Swift generator keeps).
            const target = v.$ref && spec.components.schemas[v.$ref.split('/').pop()];
            const allowsNull = !Object.keys(v).length || [].concat(v.type || []).includes('null') || (v.anyOf || []).some((x) => x.type === 'null')
                || (target && [].concat(target.type || []).includes('null'));
            if (!allowsNull) problems.push(`${where}.${k}: not nullable`);
        }
        for (const [k, v] of Object.entries(node)) if (v && typeof v === 'object') walk(v, `${where}/${k}`, obs && k !== '$ref');
    })(spec, '#', false);
    assert.deepEqual(problems, []);
});

// Answers from branches no golden covers, shaped as the server code builds them (Codex r1 H1-H5, M9). Each must fit.
const BRANCHES = [
    { op: 'POST /api/playback/resolve', status: 200, why: 'a direct decision (playbackStrategy.directDecision): no session fields',
        body: { strategy: 'direct', url: '/api/proxy/stream?h=abc', container: 'mpegts', info: null, reason: 'Client can play the source directly' } },
    { op: 'POST /api/playback/resolve', status: 409, why: 'sendConflict: the typed conflict the app chooses its prompt from',
        body: { error: 'Provider stream is in use', conflict: { type: 'viewer-in-progress', message: 'Someone is watching', streamId: 's1', lastActiveSec: 4 }, resolution: 'Repeat this request with "force": true to stop the other stream and watch.' } },
    { op: 'GET /api/library/favourites', status: 200, why: 'library decorate(): no health, nameKey or measured',
        body: [{ id: '7', sourceId: 1, name: 'Seven', logo: null, category: '3', tvgId: null, order: 2, stableId: null, number: null, quality: null, now: null, next: null }] },
    { op: 'GET /api/library/guide', status: 200, why: 'guideChannelRow(): an unnumbered channel with no stable identity, last page',
        body: { total: 1, limit: 25, offset: 0, start: 1, end: 2, now: 1, nextCursor: null, channels: [{ id: '7', sourceId: 1, name: 'Seven', logo: null, category: '3', tvgId: null, stableId: null, number: null, quality: null, health: null, programmes: [] }] } },
    { op: 'GET /api/library/favourites', status: 200, why: 'a measured channel with an unknown frame rate (channelMeasurements: fps null)',
        body: [{ id: '7', sourceId: 1, name: 'Seven', logo: null, category: '3', tvgId: null, stableId: 's', number: 7, quality: 'HD', measured: { label: '1080', fps: null } }] },
    { op: 'POST /api/playback/resolve', status: 409, why: 'a recording holds the slot (streamCoordinator: recording-in-progress; its stop time can be fractional)',
        body: { error: 'Provider stream is in use', conflict: { type: 'recording-in-progress', scheduleId: 4, title: 'News', channelName: 'Seven', endsAt: 1766300400.5, message: 'News is recording', providerId: null }, resolution: 'Repeat with force' } },
    { op: 'POST /api/playback/resolve', status: 200, why: '#348 placeholder fallback: another feed of the game plays',
        body: { strategy: 'transcode', url: '/api/transcode/a/master.m3u8', sessionId: 'a', fallback: { reason: 'placeholder', from: { sourceId: 1, id: '7', name: null }, to: { sourceId: 2, id: '9', stableId: null, name: 'Nine' } } } },
    { op: 'GET /api/recordings/{id}/position', status: 200, why: 'a fractional position (stored as REAL)', body: { position_sec: 12.5, watched: false, updated_at: 1 } },
    { op: 'GET /api/recordings', status: 200, why: 'a recording with a fractional position', body: [{ id: 1, title: 'x', position_sec: 12.5, watched: null }] },
    { op: 'POST /api/recordings/schedule', status: 200, why: '#329: the game was already set to record', body: { id: 4, title: 'x', alreadyScheduled: true } },
    { op: 'POST /api/recordings/rules', status: 200, why: 'the same rule already existed', body: { id: 3, kind: 'series', match: 'x', enabled: true, scheduled: 0 } },
];
test('answers from branches no stored answer covers fit their schemas', () => {
    const problems = [];
    for (const b of BRANCHES) {
        const [method, p] = b.op.split(' ');
        const o = ops.find((x) => x.method === method && x.path === p);
        const rs = o && responseSchema(o, b.status);
        if (!rs) { problems.push(`${b.op} ${b.status}: no JSON answer declared (${b.why})`); continue; }
        const validate = ajv.getSchema(rs.ref) || ajv.compile({ $ref: rs.ref });
        if (!validate(b.body)) problems.push(`${b.op} ${b.status} (${b.why}): ${ajv.errorsText(validate.errors.slice(0, 3), { dataVar: 'answer' })}`);
    }
    // The 409's conflict is typed, not left to the generic error (H5).
    const resolve = ops.find((x) => x.method === 'POST' && x.path === '/api/playback/resolve');
    const r409 = resolve && responseSchema(resolve, 409);
    if (!r409 || !JSON.stringify(r409.schema).includes('ResolveConflict')) problems.push('resolve 409 is not the typed ResolveConflict');
    const conflictProps = Object.keys(spec.components.schemas.ResolveConflict?.properties?.conflict?.properties || {});
    for (const k of ['type', 'message', 'streamId', 'scheduleId', 'title', 'channelName', 'endsAt']) if (!conflictProps.includes(k)) problems.push(`ResolveConflict.conflict.${k} is not typed`);
    const fb = spec.components.schemas.PlaybackFallback?.properties?.to?.properties || {};
    for (const k of ['sourceId', 'id', 'stableId']) if (!fb[k]) problems.push(`PlaybackFallback.to.${k} is not typed`);
    // Fields the server refuses a request without (its 400 texts), so a generated request cannot leave them out (round 2).
    const needs = { 'POST /api/recordings/scheduled/{id}/move': ['sourceId', 'channelItemId', 'programStart', 'programEnd'],
        'POST /api/recordings/schedule': ['sourceId', 'channelItemId', 'programStart', 'programEnd'] };
    for (const [k, fields] of Object.entries(needs)) {
        const [method, p] = k.split(' ');
        const req = ops.find((x) => x.method === method && x.path === p)?.op.requestBody?.content?.['application/json']?.schema?.required || [];
        for (const f of fields) if (!req.includes(f)) problems.push(`${k}: request body does not require ${f}`);
    }
    // HEAD sends no body, whatever the GET handler would have (fix check): no HEAD answer may promise one.
    for (const o of ops.filter((x) => x.method === 'HEAD')) for (const [st, r] of Object.entries(o.op.responses)) if (r.content || r.$ref) problems.push(`HEAD ${o.path} ${st} declares a body`);
    assert.deepEqual(problems, []);
});

// Codex r1 M9: requireAuth answers 401 with plain text "Unauthorized"; streamAuth (and requireToken) with JSON; a route
// behind both can send either.
test('each 401 is declared as its middleware sends it', () => {
    const problems = [];
    const text = spec.components.responses.Unauthorized, json = spec.components.responses.StreamUnauthorized;
    assert.ok(text && text.content['text/plain'] && !text.content['application/json'], 'Unauthorized is text/plain');
    assert.ok(json && json.content['application/json'], 'StreamUnauthorized is JSON');
    const expect = { 'GET /api/library/guide': 'Unauthorized', 'GET /api/auth/me': 'Unauthorized', 'GET /api/sports/front': 'Unauthorized',
        'POST /api/playback/resolve': 'StreamUnauthorized', 'GET /api/proxy/stream': 'StreamUnauthorized', 'GET /api/recordings/{id}/media.mp4': 'StreamUnauthorized',
        // streamAuth on the mount, then the router's requireAuth (fix check M9): either answer
        'GET /api/recordings': 'EitherUnauthorized', 'POST /api/recordings/scheduled/{id}/move': 'EitherUnauthorized' };
    for (const [k, want] of Object.entries(expect)) {
        const [method, p] = k.split(' ');
        const got = ops.find((x) => x.method === method && x.path === p).op.responses['401'];
        if (!got || got.$ref !== `#/components/responses/${want}`) problems.push(`${k}: 401 is ${got && got.$ref}, not ${want}`);
    }
    assert.deepEqual(problems, []);
});

// Round 2: the Apple inventory says, apart from the spec, how the app calls each route: auth, whether it sends a body,
// whether it decodes JSON, and which statuses it handles. The spec must keep each, so an operation cannot lose its body,
// its auth or its decoder (or a status the app recovers on) without this failing. A status the app handles only for
// older servers, which this server never sends, is noted in api/client-inventory.json appleStatusNotes.
test('the spec keeps what the Apple app relies on: auth, bodies, JSON answers, handled statuses', () => {
    const problems = [];
    for (const r of apple) {
        const o = find(r.method, r.path);
        if (!o) continue; // reported above
        const where = `${r.method} ${r.path}`;
        // Auth (fix check 2): each way the app authenticates must be one requirement on its own. A requirement that
        // names two schemes needs both at once, which the app never sends. A token sent to an open route is ignored.
        const security = o.op.security || spec.security || [];
        const alone = (scheme) => security.some((s) => Object.keys(s).length === 1 && scheme in s);
        const anonymous = !security.length || security.some((s) => !Object.keys(s).length);
        const ways = r.auth.toLowerCase().split(';').map((w) => w.trim());
        // An open route is allowed only where the app also calls it with no token (fix check 3: an authenticated
        // operation must not lose its security); there, a token the app sends is ignored.
        const sendsNone = ways.some((w) => /^none\b/.test(w) || /unauthenticated/.test(w));
        if (anonymous && !sendsNone) problems.push(`${where}: the app always authenticates, the spec lets it go without`);
        for (const w of ways) {
            if (/^none\b/.test(w) || /unauthenticated/.test(w)) { if (!anonymous) problems.push(`${where}: the app sends no token (${w}), the spec asks for one`); }
            else if (/^bearer header/.test(w)) { if (!alone('bearer') && !(anonymous && sendsNone)) problems.push(`${where}: no requirement of the bearer header alone`); }
            else if (/^token query/.test(w)) { if (!alone('tokenQuery') && !(anonymous && sendsNone)) problems.push(`${where}: no requirement of the token query alone`); }
            else problems.push(`${where}: unknown auth "${w}"`);
        }
        const sendsBody = r.requestBody && !/^none\b/i.test(r.requestBody);
        if (sendsBody && !o.op.requestBody?.content?.['application/json']) problems.push(`${where}: the app sends a JSON body, the spec declares none`);
        // JSON per status (fix check 2, 3): where the inventory names a success status, api/client-inventory.json
        // appleDecodes says which it decodes and which it expects empty; otherwise every success the spec declares is
        // decoded, other than 204 and an answer marked bodyless. Response references are resolved first.
        const readsJson = !/^(media|data\b|httpurlresponse)/i.test(r.responseType) && !/\(ignored\)/.test(r.responseType);
        if (readsJson) {
            const namesSuccess = /\b2\d\d\b/.test(r.responseType + ' ' + r.statusHandling.join(' '));
            const kept = extra.appleDecodes[where];
            if (namesSuccess && !kept) problems.push(`${where}: names a success status; say in appleDecodes which it decodes`);
            const decoded = kept ? kept.json
                : Object.keys(o.op.responses).filter((st) => /^2/.test(st) && st !== '204' && !resolved(o, st)['x-pigtv-no-body']);
            if (!decoded.length) problems.push(`${where}: the app decodes JSON, the spec has no success to decode`);
            for (const st of decoded) {
                const rs = responseSchema(o, st);
                if (!rs || !typed(rs.schema)) problems.push(`${where}: the app decodes JSON from ${st}, the spec has no typed JSON there`);
                const other = Object.keys(resolved(o, st)?.content || {}).filter((t) => t !== 'application/json');
                if (other.length) problems.push(`${where}: ${st} may also answer ${other.join(', ')}, which the app cannot decode`);
            }
            for (const st of kept ? kept.empty : []) if (!o.op.responses[st] || resolved(o, st).content) problems.push(`${where}: the app expects an empty ${st}, the spec ${o.op.responses[st] ? 'declares a body' : 'lacks it'}`);
        }
        const notes = extra.appleStatusNotes[where] || {};
        for (const st of new Set(r.statusHandling.join(' ').match(/\b[1-5]\d\d\b/g) || [])) {
            if (!o.op.responses[st] && !notes[st]) problems.push(`${where}: the app handles ${st}, the spec does not declare it`);
            if (o.op.responses[st] && notes[st]) problems.push(`${where}: ${st} is declared and also noted as never sent`);
        }
    }
    assert.deepEqual(problems, []);
});

// swift-openapi-generator (PigAPI) drops a property whose schema is `anyOf`/`oneOf` with a `{type: 'null'}` branch
// ("Schema null is not supported"), so the Swift client could not read it. Null goes in a `type` list instead: on the
// property, or on a component used only where null is allowed.
test('no schema spells null as a union branch, which the Swift generator drops', () => {
    const found = [];
    (function walk(n, where) {
        if (!n || typeof n !== 'object') return;
        for (const k of ['anyOf', 'oneOf']) if (Array.isArray(n[k]) && n[k].some((x) => x && x.type === 'null')) found.push(where);
        for (const [k, v] of Object.entries(n)) walk(v, `${where}/${k}`);
    })(spec, '#');
    assert.deepEqual(found, []);
});

// Plan 3.1: the web's types are generated from the spec and committed (api/generated/pigtv-api.d.ts, read later by
// `tsc --checkJs`). They must be what the spec generates today.
test('the committed web types are what the spec generates', async () => {
    const { default: openapiTS, astToString } = await import('openapi-typescript');
    const fresh = astToString(await openapiTS(new URL(`file://${SPEC_FILE}`)));
    const committed = fs.readFileSync(path.join(ROOT, 'api/generated/pigtv-api.d.ts'), 'utf8');
    assert.ok(committed.endsWith(fresh), 'run: npm run api:types');
});
