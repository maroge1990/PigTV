'use strict';
// Run by test/openapi-contract.test.js in a sandbox copy of server/ (cwd): loads server/index.js with listen() stubbed,
// then writes the app's API routes, in stack order, and where each given operation path dispatches, to argv[3].
// argv[2]: JSON [[method, '/api/path/{param}'], ...].

const fs = require('fs'), path = require('path'), express = require('express');
let app = null;
express.application.listen = function () { app = this; return { close() {}, on() {} }; };
require(path.resolve('server/index.js'));
if (!app) throw new Error('server/index.js never called listen()');
const index = fs.readFileSync('server/index.js', 'utf8');
// Each router on the app is matched to its routes/<name>.js module by identity, and its mount path read from the one
// app.use(...) call that requires that module (a call never spans another app.use).
const mounts = fs.readdirSync('server/routes').filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3)).map((mod) => {
    const m = new RegExp(`app\\.use\\(\\s*'(\\/api[^']*)'(?:(?!app\\.use\\()[\\s\\S])*?require\\('\\.\\/routes\\/${mod}'\\)`).exec(index);
    return m ? { at: m[1], mod, router: require(path.resolve('server/routes', mod)) } : null;
}).filter(Boolean);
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
// Middleware that never calls next() ends every request it matches (the /api 404 fallback does): reaching one
// first is a dispatch to it, not past it (fix check M7). Error handlers (four arguments) never see a request.
const terminal = (l) => {
    if (l.handle.length >= 4) return false;
    const src = Function.prototype.toString.call(l.handle);
    const next = (/^[^(]*\(\s*\w+\s*,\s*\w+\s*,\s*(\w+)/.exec(src) || [])[1];
    if (!next) return true;
    return !new RegExp('\\b' + next + '\\b').test(src.slice(src.indexOf(next) + next.length));
};
function dispatch(method, p) {
    for (const layer of app.router.stack) {
        if (!layer.match(p)) continue;
        if (layer.route) { if (handles(layer.route, method)) return layer.route.path; continue; }
        if (!layer.handle || !layer.handle.stack) { if (terminal(layer)) return 'middleware ' + (layer.name || 'anonymous'); continue; }
        const mount = mounts.find((m) => m.router === layer.handle);
        const sub = p.slice(layer.path.length) || '/';
        for (const l of layer.handle.stack) {
            if (!l.match(sub)) continue;
            if (l.route) { if (handles(l.route, method)) return mount.at + (l.route.path === '/' ? '' : l.route.path); continue; }
            if (!l.handle.stack && terminal(l)) return 'middleware ' + (l.name || 'anonymous') + ' in routes/' + mount.mod;
        }
    }
    return null;
}
for (const [method, p] of JSON.parse(process.argv[2])) out.dispatch[method + ' ' + p] = dispatch(method, p.replace(/\{\w+\}/g, 'x1'));
fs.writeFileSync(process.argv[3], JSON.stringify(out));
process.exit(0);