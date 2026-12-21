'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const YAML = require('yaml');
const Ajv2020 = require('ajv/dist/2020').default;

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
const SPEC_FILE = path.join(ROOT, 'api/openapi.yaml');
const spec = YAML.parse(fs.readFileSync(SPEC_FILE, 'utf8'));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const extra = readJson('api/client-inventory.json');
const webScan = readJson('api/prep/client-inventory-web.json');
const apple = readJson('api/prep/client-inventory-apple.json');
const appleRoutes = require('./helpers/apple-client-routes');

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options'];
const CLIENTS = new Set(['web', 'apple', 'apple-legacy', 'media', 'ops']);

// One shape for every way a path is written: `{id}`, `:id`, `${x}`, `<key>`, `{p}` are all "one segment's parameter".
const pattern = (p) => p.split('?')[0].replace(/\$\{[^}]*\}|\{[^}]*\}|<[^>]*>|:\w+/g, '{}');
const ops = [];
for (const [p, item] of Object.entries(spec.paths)) {
    for (const m of METHODS) if (item[m]) ops.push({ method: m.toUpperCase(), path: p, pat: pattern(p), op: item[m] });
}
const segMatch = (specSeg, seg) => {
    if (specSeg === seg) return 2;
    if (!specSeg.includes('{}')) return 0;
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
const webRequests = [], unreadQueries = [];
for (const r of webScan.requests) {
    if (extra.webIgnore.some((i) => i.method === r.method && i.path === r.path)) continue;
    // A bare string literal (`GET?`: an href, a src, a path kept in a variable) is a GET, unless the hand-kept list
    // explains every one of its call sites (Codex r1 M8: never a whole path, which would hide a real GET elsewhere).
    if (r.method === 'GET?' && r.sites.every((site) => extra.web.some((e) => pattern(e.path) === pattern(r.path) && e.sites.includes(site)))) continue;
    let queries = r.queries.flatMap((q) => q.split('&').map((kv) => kv.split('=')[0])).filter((q) => q && q !== '{p}');
    // A query built at run time (`?${params}`) names nothing the scan can read: its names are kept by hand.
    if (r.queries.includes('{p}')) {
        const kept = extra.webQueries[`${r.method} ${r.path}`];
        if (!kept) unreadQueries.push(`${r.method} ${r.path} (${r.sites[0]})`);
        else queries = [...queries, ...kept.names];
    }
    webRequests.push({ method: r.method.replace('?', ''), path: r.path, queries, where: r.sites[0] });
}
for (const e of extra.web) webRequests.push({ method: e.method, path: e.path, queries: e.query || [], where: e.sites[0] });
const appleRequests = apple.map((r) => ({ method: r.method, path: r.path, where: r.callSites[0],
    queries: (r.query || []).map((q) => q.name).filter((n) => /^\w+$/.test(n) && n !== 'token') }));
const legacyRequests = appleRoutes.map(([method, route]) => ({ method, path: route, where: 'test/helpers/apple-client-routes.js',
    queries: [...new URLSearchParams(route.split('?')[1] || '').keys()] }));

// ---- the server's routes, read from the real app in a sandbox copy (loading it opens a database). server/index.js is
// loaded with listen() stubbed, so nothing starts; its app's stack is then walked in order (Codex r1 M7):
//  - every router mounted on it must be one of the `app.use('<path>', ..., require('./routes/x'))` mounts, at that
//    path, and hold only routes and plain middleware (a nested router could not be listed, and fails);
//  - each operation's path, with its parameters filled in, is dispatched as Express would (first matching layer in
//    order), and must reach that operation's own route: a literal route shadowed by a parameter route fails here.
let sandbox, serverRoutes, dispatched;
before(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-openapi-')));
    fs.cpSync(path.join(ROOT, 'server'), path.join(sandbox, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(sandbox, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
    const lister = `
        const fs = require('fs'), path = require('path'), express = require('express');
        let app = null;
        express.application.listen = function () { app = this; return { close() {}, on() {} }; };
        require(path.resolve('server/index.js'));
        if (!app) throw new Error('server/index.js never called listen()');
        const index = fs.readFileSync('server/index.js', 'utf8');
        const mounts = [...index.matchAll(/app\\.use\\(\\s*'(\\/api[^']*)'[\\s\\S]*?\\)\\s*;/g)]
            .map((m) => ({ at: m[1], mod: (/require\\('\\.\\/routes\\/(\\w+)'\\)/.exec(m[0]) || [])[1] }))
            .filter((m) => m.mod).map((m) => ({ ...m, router: require(path.resolve('server/routes', m.mod)) }));
        const out = { routes: [], problems: [], dispatch: {} };
        const handles = (route, method) => route._handlesMethod ? route._handlesMethod(method) : !!route.methods[method.toLowerCase()];
        for (const layer of app.router.stack) {
            if (layer.route) { for (const m of Object.keys(layer.route.methods)) if (m !== '_all') out.routes.push([m.toUpperCase(), layer.route.path]); continue; }
            if (!layer.handle || !layer.handle.stack) continue;
            const mount = mounts.find((m) => m.router === layer.handle);
            if (!mount) { out.problems.push('a router mounted on the app that no app.use(...require(./routes/x)) names'); continue; }
            if (!layer.match(mount.at + '/x') || layer.path !== mount.at) out.problems.push(mount.mod + ' is not mounted at ' + mount.at);
            for (const l of layer.handle.stack) {
                if (l.route) { for (const m of Object.keys(l.route.methods)) if (m !== '_all') out.routes.push([m.toUpperCase(), mount.at + (l.route.path === '/' ? '' : l.route.path)]); }
                else if (l.handle && l.handle.stack) out.problems.push('a nested router in routes/' + mount.mod + ' cannot be listed');
            }
        }
        for (const m of mounts) if (!app.router.stack.some((l) => l.handle === m.router)) out.problems.push('routes/' + m.mod + ' is named in index.js but not on the app');
        function dispatch(method, p) {
            for (const layer of app.router.stack) {
                if (!layer.match(p)) continue;
                if (layer.route) { if (handles(layer.route, method)) return layer.route.path; continue; }
                if (!layer.handle || !layer.handle.stack) continue;
                const mount = mounts.find((m) => m.router === layer.handle);
                const sub = p.slice(layer.path.length) || '/';
                for (const l of layer.handle.stack) if (l.route && l.match(sub) && handles(l.route, method)) return mount.at + (l.route.path === '/' ? '' : l.route.path);
            }
            return null;
        }
        for (const [method, p] of JSON.parse(process.argv[1])) out.dispatch[method + ' ' + p] = dispatch(method, p.replace(/\\{\\w+\\}/g, 'x1'));
        fs.writeFileSync(process.argv[2], JSON.stringify(out));
        process.exit(0);`;
    const env = { ...process.env, JWT_SECRET: 'test-only-openapi-signing-key-at-least-32-chars', PIGTV_DB_BACKUPS: '0' };
    // The answer goes to a file: loading index.js logs to stdout.
    const answer = path.join(sandbox, 'routes.json');
    execFileSync(process.execPath, ['-e', lister, JSON.stringify(ops.map((o) => [o.method, o.path])), answer], { cwd: sandbox, env, stdio: 'ignore' });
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
function responseSchema(o, status) {
    const r = o.op.responses[String(status)];
    if (!r) return null;
    const resolved = r.$ref ? spec.components.responses[r.$ref.split('/').pop()] : r;
    const json = resolved.content && resolved.content['application/json'];
    if (!json) return null;
    const base = r.$ref ? `#/components/responses/${ptr(r.$ref.split('/').pop())}` : `#/paths/${ptr(o.path)}/${o.method.toLowerCase()}/responses/${status}`;
    return { schema: json.schema, ref: `pigtv-openapi${base}/content/application~1json/schema` };
}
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
            if (!rs && !resp.content && status !== '204' && !resp['x-pigtv-no-body']) problems.push(`${o.op.operationId} ${status}: no content and not marked bodyless`);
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
            const allowsNull = !Object.keys(v).length || [].concat(v.type || []).includes('null') || (v.anyOf || []).some((x) => x.type === 'null');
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
    assert.deepEqual(problems, []);
});

// Codex r1 M9: requireAuth answers 401 with plain text "Unauthorized"; streamAuth (and requireToken) with JSON.
test('each 401 is declared as its middleware sends it', () => {
    const problems = [];
    const text = spec.components.responses.Unauthorized, json = spec.components.responses.StreamUnauthorized;
    assert.ok(text && text.content['text/plain'] && !text.content['application/json'], 'Unauthorized is text/plain');
    assert.ok(json && json.content['application/json'], 'StreamUnauthorized is JSON');
    const expect = { 'GET /api/library/guide': 'Unauthorized', 'GET /api/auth/me': 'Unauthorized', 'GET /api/sports/front': 'Unauthorized',
        'POST /api/playback/resolve': 'StreamUnauthorized', 'GET /api/recordings': 'StreamUnauthorized', 'GET /api/proxy/stream': 'StreamUnauthorized' };
    for (const [k, want] of Object.entries(expect)) {
        const [method, p] = k.split(' ');
        const got = ops.find((x) => x.method === method && x.path === p).op.responses['401'];
        if (!got || got.$ref !== `#/components/responses/${want}`) problems.push(`${k}: 401 is ${got && got.$ref}, not ${want}`);
    }
    assert.deepEqual(problems, []);
});
