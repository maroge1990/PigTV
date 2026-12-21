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
// The operation a request reaches: same method (HEAD also reaches a GET, as Express answers it), each segment equal or
// a parameter; the most literal match wins, as Express's own order puts literal routes first where it matters.
function find(method, rawPath, { anyMethod = false } = {}) {
    const segs = pattern(rawPath).split('/');
    let best = null, bestScore = -1;
    for (const o of ops) {
        if (!anyMethod && o.method !== method && !(method === 'HEAD' && o.method === 'GET' && !ops.some((x) => x.method === 'HEAD' && x.pat === o.pat))) continue;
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
const webRequests = [];
for (const r of webScan.requests) {
    if (extra.webIgnore.some((i) => i.method === r.method && i.path === r.path)) continue;
    // A bare string literal (`GET?`: an href, a src, a path kept in a variable) is a GET unless the hand-kept list
    // says what that path is really asked with.
    if (r.method === 'GET?' && extra.web.some((e) => pattern(e.path) === pattern(r.path))) continue;
    const queries = r.queries.flatMap((q) => q.split('&').map((kv) => kv.split('=')[0])).filter((q) => q && q !== '{p}');
    webRequests.push({ method: r.method.replace('?', ''), path: r.path, queries, where: r.sites[0] });
}
for (const e of extra.web) webRequests.push({ method: e.method, path: e.path, queries: e.query || [], where: e.sites[0] });
const appleRequests = apple.map((r) => ({ method: r.method, path: r.path, where: r.callSites[0],
    queries: (r.query || []).map((q) => q.name).filter((n) => /^\w+$/.test(n) && n !== 'token') }));
const legacyRequests = appleRoutes.map(([method, route]) => ({ method, path: route, where: 'test/helpers/apple-client-routes.js',
    queries: [...new URLSearchParams(route.split('?')[1] || '').keys()] }));

// ---- the server's routes, read from the real routers in a sandbox copy (loading them opens a database)
let sandbox, serverRoutes;
before(() => {
    sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-openapi-')));
    fs.cpSync(path.join(ROOT, 'server'), path.join(sandbox, 'server'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(sandbox, 'package.json'));
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
    const lister = `
        const fs = require('fs'), path = require('path');
        const index = fs.readFileSync('server/index.js', 'utf8');
        const out = [];
        for (const m of index.matchAll(/app\\.use\\('(\\/api\\/[^']+)'[^\\n]*?require\\('\\.\\/routes\\/(\\w+)'\\)/g)) {
            for (const layer of require(path.resolve('server/routes', m[2])).stack) {
                if (!layer.route) continue;
                for (const method of Object.keys(layer.route.methods)) out.push([method.toUpperCase(), m[1] + (layer.route.path === '/' ? '' : layer.route.path)]);
            }
        }
        for (const m of index.matchAll(/app\\.(get|post|put|delete)\\('(\\/api\\/[^']+)'/g)) out.push([m[1].toUpperCase(), m[2]]);
        process.stdout.write(JSON.stringify(out));
        process.exit(0);`;
    const env = { ...process.env, JWT_SECRET: 'test-only-openapi-signing-key-at-least-32-chars', PIGTV_DB_BACKUPS: '0' };
    serverRoutes = JSON.parse(execFileSync(process.execPath, ['-e', lister], { cwd: sandbox, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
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
