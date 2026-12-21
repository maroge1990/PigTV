#!/usr/bin/env node
'use strict';
// Generates PUBLIC fixtures from PRIVATE captures. Usage:
//   node api/prep/gen-fixtures.js --captures ~/private/pigtv-captures/<date> --out test/fixtures/real-shaped [--strict]
// Capture layout: <name>.json (raw body) + <name>.meta.json ({method, path, status, capturedAt}).
// Writes <out>/<name>.json, <out>/routes.json and <out>/MANIFEST.json (hashes; check-fixtures.js refuses anything else).
const fs = require('node:fs'), path = require('node:path');
const { Sanitizer, allowedKeys, sha } = require('./fixture-lib');
const arg = (n, d) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1]; };
const capDir = arg('--captures'), outDir = arg('--out'), strict = process.argv.includes('--strict');
if (!capDir || !outDir) { console.error('usage: gen-fixtures.js --captures <dir> --out <dir> [--strict]'); process.exit(2); }
const repo = path.resolve(__dirname, '../..');
const allowed = allowedKeys(path.join(repo, 'test/golden'), path.join(__dirname, 'allowed-extra-keys.json'));
fs.mkdirSync(outDir, { recursive: true });
const routes = {}, manifest = { generator: 'api/prep/gen-fixtures.js', files: {} };
const droppedAll = new Set();
// Ids and synthetic words are mapped per file, never across files: a shared map let a recording's logo id be joined to
// a sport page keyed by real team names, which told which real game was recorded. Relationships within a file stay.
for (const f of fs.readdirSync(capDir).sort()) {
    if (!f.endsWith('.json') || f.endsWith('.meta.json')) continue;
    const name = f.slice(0, -5), metaFile = path.join(capDir, `${name}.meta.json`);
    if (!fs.existsSync(metaFile)) { console.error(`skip ${name}: no meta`); continue; }
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (meta.method !== 'GET') throw new Error(`${name}: only GET captures are allowed`);
    const san = new Sanitizer({ allowed, capturedAt: Date.parse(meta.capturedAt), strict });
    const raw = JSON.parse(fs.readFileSync(path.join(capDir, f), 'utf8'));
    const out = /^recordings/.test(name) && Array.isArray(raw) ? san.walkIsolated(raw) : san.walk(raw);
    san.dropped.forEach((k) => droppedAll.add(k));
    const text = JSON.stringify(out, null, 2) + '\n';
    fs.writeFileSync(path.join(outDir, `${name}.json`), text);
    routes[name] = { method: meta.method, route: meta.path.replace(/\?.*$/, '').replace(/[0-9a-f]{16,}|\/\d+(?=\/|$)/gi, (m) => (m.startsWith('/') ? '/1' : '<id>')) + (meta.path.includes('?') ? '?' + meta.path.split('?')[1].replace(/=[^&]+/g, '=x') : ''), status: meta.status };
    manifest.files[`${name}.json`] = sha(text);
}
const rt = JSON.stringify(routes, null, 2) + '\n';
fs.writeFileSync(path.join(outDir, 'routes.json'), rt); manifest.files['routes.json'] = sha(rt);
fs.writeFileSync(path.join(outDir, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
if (droppedAll.size) {
    console.error(`dropped keys not in the allowlist (review, then add to api/prep/allowed-extra-keys.json if safe): ${[...droppedAll].sort().join(', ')}`);
    if (strict) process.exit(1);
}
console.error(`wrote ${Object.keys(manifest.files).length} files to ${outDir}; now run check-fixtures.js, then READ every file before committing`);
