#!/usr/bin/env node
'use strict';
// Static inventory of every request the web client (public/) can make: method, path template, query, where.
// Usage: node api/prep/web-inventory.js [publicDir] > api/prep/client-inventory-web.json
// Heuristic scan, meant to be cross-checked by a request trace on the fake-provider rig (plan 3.1).
const fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../../public'));
const files = [];
(function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== 'vendor') walk(p); }
        else if (/\.(js|html)$/.test(e.name)) files.push(p);
    }
})(root);

const norm = (s) => s.replace(/\$\{[^}]*\}/g, '{p}');
const out = new Map();
function add(method, raw, file, line, kind) {
    let p = norm(raw);
    if (!p.startsWith('/api')) p = '/api' + (p.startsWith('/') ? '' : '/') + p;
    const [pathOnly, query] = p.split('?');
    const key = `${method} ${pathOnly}`;
    const rec = out.get(key) || { method, path: pathOnly, queries: [], kinds: [], sites: [] };
    if (query && !rec.queries.includes(query)) rec.queries.push(query);
    if (!rec.kinds.includes(kind)) rec.kinds.push(kind);
    rec.sites.push(`${path.relative(path.dirname(root), file)}:${line}`);
    out.set(key, rec);
}
const lit = '([\'"`])((?:(?!\\2)[^\\\\\\n]|\\\\.)*)\\2';
for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const lineOf = (i) => text.slice(0, i).split('\n').length;
    let m;
    // API.request('GET', '/x')
    const reReq = new RegExp(`API\\.request\\(\\s*${lit}\\s*,\\s*([\\'"\`])((?:(?!\\3)[^\\\\\\n]|\\\\.)*)\\3`.replace(/\\2/, '\\1'), 'g');
    const reReq2 = /API\.request\(\s*(['"`])([A-Z]+)\1\s*,\s*(['"`])((?:(?!\3)[^\\\n]|\\.)*)\3/g;
    while ((m = reReq2.exec(text))) add(m[2], m[4], file, lineOf(m.index), 'API.request');
    // authFetch / fetch with a literal /api URL; method from a nearby { method: 'X' }
    const reF = /(?:authFetch|fetch|withStreamToken)\(\s*(['"`])(\/api(?:(?!\1)[^\\\n]|\\.)*)\1(?=([^;]{0,200}))/g; // looked at, not used up: the next request may start in it
    while ((m = reF.exec(text))) {
        const mm = /method:\s*['"]([A-Z]+)['"]/.exec(m[3]);
        const kind = /withStreamToken/.test(m[0]) ? 'media-url' : 'fetch';
        add(kind === 'media-url' ? 'GET' : (mm ? mm[1] : 'GET'), m[2], file, lineOf(m.index), kind);
    }
    // any other /api/ string literal not already seen at that line (media URLs set on elements, hrefs)
    const reL = /(['"`])(\/api\/(?:(?!\1)[^\\\n]|\\.)*)\1/g;
    while ((m = reL.exec(text))) {
        const ln = lineOf(m.index), pth = norm(m[2]).split('?')[0];
        const seen = [...out.values()].some((r) => r.path === pth && r.sites.includes(`${path.relative(path.dirname(root), file)}:${ln}`));
        if (!seen) add('GET?', m[2], file, ln, 'literal');
    }
}
const list = [...out.values()].sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));
process.stdout.write(JSON.stringify({ generatedBy: 'api/prep/web-inventory.js', count: list.length, requests: list }, null, 2) + '\n');
