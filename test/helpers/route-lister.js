'use strict';
// Run by test/openapi-contract.test.js in a sandbox copy of server/ (cwd): loads server/index.js with listen() stubbed,
// then writes the app's API routes, in stack order, and the route each given operation path reaches, to argv[3].
// argv[2]: JSON [[method, '/api/path/{param}'], ...].

const fs = require('fs'), path = require('path'), express = require('express');
let app = null;
express.application.listen = function () { app = this; return { close() {}, on() {} }; };
require(path.resolve('server/index.js'));
if (!app) throw new Error('server/index.js never called listen()');
const index = fs.readFileSync('server/index.js', 'utf8');
// Each router on the app is matched to its routes/<name>.js module by identity, and its mount path read from the one
// app.use(...) call that requires that module (a call never spans another app.use).
// a TypeScript route is mounted by require('./routes/<name>.mts').default (docs/architecture/typescript.md)
const names = new Set(fs.readdirSync('server/routes').filter((f) => /\.(js|mts)$/.test(f)).map((f) => f.replace(/\.(js|mts)$/, '')));
const mounts = [...names].map((mod) => {
    const m = new RegExp(`app\\.use\\(\\s*'(\\/api[^']*)'(?:(?!app\\.use\\()[\\s\\S])*?require\\('\\.\\/routes\\/${mod}(\\.mts)?'\\)`).exec(index);
    if (!m) return null;
    const loaded = require(path.resolve('server/routes', mod + (m[2] || '')));
    return { at: m[1], mod, router: m[2] ? loaded.default : loaded };
}).filter(Boolean);
const out = { routes: [], problems: [], dispatch: {} };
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
// Where each operation's path dispatches is asked of the real app (fix check 2 M7): a middleware that ends one method and
// passes another, or that answers before a route, is seen as Express runs it. After a first-run admin is made with the
// real handlers, every route's own handlers (route-level middleware included) are swapped for a marker that names the
// route and ends the request; everything mounted before a route (app and router middleware, mount auth) runs as it
// would in production. Each operation is then requested with the admin's token, as a bearer header and as ?token=,
// and a JSON body for anything but GET and HEAD. No route handler runs, so no provider is touched.
async function realDispatch(list) {
    const http = require('http');
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + server.address().port;
    const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password: 'a-long-enough-password' }) });
    const token = (await setup.json()).token;
    if (!token) out.problems.push('the sandbox admin could not be made (' + setup.status + ')');
    const mark = (route, full) => { for (const l of route.stack) l.handle = (req, res) => { res.set('x-pigtv-route', full); res.status(299).end(); }; };
    for (const layer of app.router.stack) {
        if (layer.route) { mark(layer.route, layer.route.path); continue; }
        const mount = layer.handle && layer.handle.stack && mounts.find((m) => m.router === layer.handle);
        if (mount) for (const l of layer.handle.stack) if (l.route) mark(l.route, mount.at + (l.route.path === '/' ? '' : l.route.path));
    }
    for (const [method, p] of list) {
        const url = base + p.replace(/\{\w+\}/g, 'x1') + '?token=' + encodeURIComponent(token || '');
        const body = method === 'GET' || method === 'HEAD' ? undefined : '{}';
        const r = await fetch(url, { method, redirect: 'manual', body,
            headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) } });
        await r.arrayBuffer().catch(() => {});
        out.dispatch[method + ' ' + p] = r.headers.get('x-pigtv-route') || ('no route: answered ' + r.status + ' before one');
    }
    await new Promise((r) => server.close(r));
}
realDispatch(JSON.parse(process.argv[2])).catch((e) => out.problems.push('dispatch failed: ' + e.message)).finally(() => {
    fs.writeFileSync(process.argv[3], JSON.stringify(out));
    process.exit(0);
});
