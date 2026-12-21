#!/usr/bin/env node
/**
 * Runs the same ordered jobs on two versions of the server, side by side, and compares everything they leave behind
 * (restructure plan, phase 5, R1-H5; docs/TESTING.md). It is the proof that a converted area behaves as before.
 *
 *   node scripts/workflow-replay.js --ref origin/main [--cand .] [--only signin,browse] [--data <dir>] [--ignore <regex>] [--keep]
 *                                 [--json <file>]
 *
 * --ref / --cand  a commit or branch of this repository, or a folder (`.`: the working tree as it is, uncommitted too)
 * --data          a folder to copy into both sides as their data/ first (a sanitised production copy); without it both
 *                 start empty and the first job sets them up. With it, sign-in needs REPLAY_USER and REPLAY_PASS.
 * --ignore        a difference meant by the change, by its place (`^db\.channel_history$`); may be repeated
 *
 * Each side has its own copy of the server, its data, its recordings and its own scripts/fake-provider.js; both get the
 * same requests at the same moment, so they share one real clock instead of a faked one. No real provider, no internet
 * (sport fixtures and scores are off). After each step it compares: status, headers and body of the answer; every row of
 * every table; the files under data/ and the recordings folder; the ffmpeg and ffprobe command lines; the provider's
 * connections. State settles in the background, so a difference counts only if it is still there after SETTLE_MS.
 *
 * What may differ is listed in RULES, per field: a time within a few seconds, or a random id (which must then map one to
 * one between the sides everywhere it appears). Anything else that differs is a fault. Exit 1 on any difference.
 * `known`: a difference in the state stays in every later step, so each is reported once.
 */
'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { startServer, stopServer, freePort } = require('../test/helpers/server');

const REPO = path.join(__dirname, '..');
const SETTLE_MS = 15000;
const TIME_MS = 6000; // both sides do the same thing at the same moment, a few seconds apart at worst
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- what may differ ---------------------------------------------------------------------------------------------
// The first rule whose pattern matches `<where>.<field>` decides. Kinds: time (both times, TIME_MS apart at most), id (random, one to one),
// near (numbers: at most `by` apart, or that share of the larger), ignore (must exist on both sides, value free).
const RULES = [
    // build identity: the two sides are different builds on purpose
    [/\.(build|commit|builtAt|display|version)$/, 'ignore'],
    [/(^|\.)db\.meta\.schema_build\.value$/, 'ignore'],
    [/^headers\.(date|etag|content-length|last-modified)$/, 'ignore'], // the bodies themselves are compared
    [/(^|\.)(token|sessionId|session_id|handle|jti|password_hash|passwordHash|work_dir|output_path|outputPath|file_path|filePath)$/, 'id'],
    [/(^|\.)missed_start_ms$/, 'near', 3000, 0], // a length, not a time
    [/(^|\.)\w*(_date|[aA]t|_at|At|[tT]ime|_ms|Ms|start|end|stop|now|lastSync|last_sync|last_seen|lastSeen|expires|since|started|gen|active_gen)$/, 'time'],
    [/(^|\.)(size|bytes|file_size|file_size_bytes|sizeBytes|size_bytes|duration|duration_sec|durationSec|kbps|bitrate|fps)$/, 'near', 3, 0.35],
    [/(^|\.)progress$/, 'near', 0.01, 0],
    [/^body\.ms$/, 'near', 2000, 0], // how long a relink took
    [/(^|\.)(pid|uptime|uptimeSec|memory|rss|load|freeBytes|freeGB|freeSpaceGB)$/, 'ignore']
];

const isTime = v => (typeof v === 'number' && v > 1.6e9) || (typeof v === 'string' && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d\d-\d\d/.test(v))
    || (typeof v === 'string' && /^\d{10,13}$/.test(v));
const toMs = v => { const n = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v); return n < 1e11 ? n * 1000 : n; };

/** Random ids seen on both sides, one to one: `bind` is false when either is already paired with another. */
class Pairs {
    constructor() { this.ab = new Map(); this.ba = new Map(); }
    bind(a, b) {
        if (this.ab.has(a) || this.ba.has(b)) return this.ab.get(a) === b && this.ba.get(b) === a;
        this.ab.set(a, b); this.ba.set(b, a);
        return true;
    }
    copy() { const p = new Pairs(); p.ab = new Map(this.ab); p.ba = new Map(this.ba); return p; }
}

/** The differences between two values as `[path, ref, cand]`, by RULES. `pairs` gains the random ids met. */
function diff(a, b, where, pairs, out = []) {
    if (Object.is(a, b)) return out;
    const rule = RULES.find(([re]) => re.test(where.replace(/\[\d+\]/g, '')));
    const bad = () => { out.push([where, a, b]); return out; };
    if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
        if (Array.isArray(a) && a.length !== b.length) return bad();
        for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
            const at = Array.isArray(a) ? `${where}[${k}]` : `${where}.${k}`;
            if (!(k in a) || !(k in b)) out.push([at, k in a ? a[k] : '(missing)', k in b ? b[k] : '(missing)']);
            else diff(a[k], b[k], at, pairs, out);
        }
        return out;
    }
    if (typeof a !== typeof b || a === null || b === null) return bad();
    if (rule) {
        const [, kind, by, share] = rule;
        if (kind === 'ignore') return out;
        if (kind === 'time' && isTime(a) && isTime(b)) return Math.abs(toMs(a) - toMs(b)) <= TIME_MS ? out : bad();
        if (kind === 'near' && typeof a === 'number') return Math.abs(a - b) <= Math.max(by, share * Math.max(a, b)) ? out : bad();
        if (kind === 'id' && typeof a === 'string') return pairs.bind(a, b) ? out : bad();
    }
    // Text that carries random ids (a playlist, a URL, a command line): the same once each side's ids are masked.
    if (typeof a === 'string') {
        const [ma, ia] = mask(a), [mb, ib] = mask(b);
        const [ta, na] = stamps(ma), [tb, nb] = stamps(mb); // and ISO times inside it: as a time field
        if (ta === tb && na.every((x, i) => Math.abs(x - nb[i]) <= TIME_MS) && ia.length === ib.length && ia.every((x, i) => pairs.bind(x, ib[i]))) return out;
        if (/^\s*[[{]/.test(a) && /^\s*[[{]/.test(b)) { try { return diff(JSON.parse(a), JSON.parse(b), where, pairs, out); } catch { /* text */ } }
    }
    return bad();
}
const RANDOM = /eyJ[\w-]+\.[\w-]+\.[\w-]+|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(?<![0-9a-zA-Z])[0-9a-f]{12,64}(?![0-9a-zA-Z])/g;
const GAPS = /(Gaps: \d+, )\d+( s in all)/g; // a recording's note: as long as its restart took
function mask(text) {
    const ids = [];
    return [text.replace(GAPS, '$1<n>$2').replace(RANDOM, id => { ids.push(id); return '<id>'; }), ids];
}

function stamps(text) {
    const at = [];
    return [text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, t => { at.push(Date.parse(t)); return '<time>'; }), at];
}

// Tables keyed by a hash of an address, which holds the side's own port: listed in another order that both share.
const ORDER = { logo_cache: 'url', channel_profiles: 'probed_at' };

// ---- one side ----------------------------------------------------------------------------------------------------
class Side {
    constructor(name, root) { this.name = name; this.root = root; this.token = {}; this.vars = {}; }
    get dir() { return path.join(this.root, this.name); }
    get recordings() { return path.join(this.dir, 'recordings'); }
    get toolLog() { return path.join(this.dir, 'tools.log'); }

    /** The server files of `spec`, its own data folder, and wrappers that log each ffmpeg and ffprobe command line. */
    async prepare(spec, dataDir) {
        fs.mkdirSync(this.recordings, { recursive: true });
        if (fs.existsSync(spec)) {
            for (const p of ['server', 'public']) fs.cpSync(path.join(spec, p), path.join(this.dir, p), { recursive: true });
            fs.copyFileSync(path.join(spec, 'package.json'), path.join(this.dir, 'package.json'));
        } else {
            const tar = execFileSync('git', ['archive', spec, 'server', 'public', 'package.json'], { cwd: REPO, maxBuffer: 1 << 28 });
            execFileSync('tar', ['-x', '-C', this.dir], { input: tar });
        }
        fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(this.dir, 'node_modules'), 'junction');
        if (dataDir) fs.cpSync(dataDir, path.join(this.dir, 'data'), { recursive: true });
        const bin = path.join(this.dir, 'bin');
        fs.mkdirSync(bin);
        for (const tool of ['ffmpeg', 'ffprobe']) {
            const real = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
            fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n{ printf '%s' ${tool}; for a in "$@"; do printf '\\037%s' "$a"; done; printf '\\036'; } >> "$REPLAY_TOOL_LOG"\nexec ${real} "$@"\n`, { mode: 0o755 });
        }
        fs.writeFileSync(this.toolLog, '');
    }

    /** The provider (profile a) and the backup the links job adds (profile b: the same channels under other names). */
    async startProviders() {
        [this.providerPort, this.backupPort] = [await freePort(), await freePort()];
        this.providers = [[this.providerPort, 'a'], [this.backupPort, 'b']].map(([port, profile]) => spawn(process.execPath,
            [path.join(REPO, 'scripts/fake-provider.js'), '--port', String(port), '--profile', profile, '--max-connections', '2'],
            { stdio: ['ignore', fs.openSync(path.join(this.dir, 'provider.log'), 'a'), 'inherit'] }));
        for (let i = 0; i < 100; i++) {
            try { await Promise.all([this.providerPort, this.backupPort].map(p => fetch(`http://127.0.0.1:${p}/fake/status`))); return; } catch { /* not up yet */ }
            await sleep(100);
        }
        throw new Error('the fake providers did not start');
    }

    async start() {
        this.server = await startServer({ cwd: this.dir, env: {
            PATH: `${path.join(this.dir, 'bin')}${path.delimiter}${process.env.PATH}`, REPLAY_TOOL_LOG: this.toolLog,
            JWT_SECRET: 'workflow-replay-only-secret-32-characters', TZ: 'Australia/Melbourne',
            PIGTV_SPORT_FIXTURES: '0', PIGTV_SPORTS_DASHBOARD: '0', PIGTV_DB_BACKUPS: '0' } });
    }
    async stop() { await stopServer(this.server); this.server = null; }

    async request(method, url, { body, as = 'admin', raw = false } = {}) {
        const r = await fetch(this.server.base + url, { method, redirect: 'manual', headers: {
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(as && this.token[as] ? { authorization: `Bearer ${this.token[as]}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const buf = Buffer.from(await r.arrayBuffer());
        const json = /json/.test(r.headers.get('content-type') || '');
        return { status: r.status, headers: Object.fromEntries(r.headers), body: raw ? { bytes: buf.length } : json ? JSON.parse(buf) : buf.toString() };
    }

    /** This side's own address, port and folders, so they compare as equal. */
    plain(text) {
        return text.replaceAll(this.dir, '<dir>').replaceAll(`127.0.0.1:${this.providerPort}`, '<provider>')
            .replaceAll(`127.0.0.1:${this.backupPort}`, '<backup>')
            .replaceAll(this.server ? this.server.base : '\0', '<server>');
    }

    /** Everything the side holds now. */
    async state() {
        const out = { db: {}, files: [], tools: [], provider: null };
        const file = path.join(this.dir, 'data', 'content.db');
        if (fs.existsSync(file)) {
            const db = new (require('better-sqlite3'))(file, { readonly: true });
            try {
                db.transaction(() => {
                    for (const { name, sql } of db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()) {
                        if (/_fts_|_(data|idx|content|docsize|config)$/.test(name) || /VIRTUAL TABLE/i.test(sql)) continue; // a search index: its rows are elsewhere
                        const cols = db.prepare('SELECT name, pk FROM pragma_table_info(?)').all(name);
                        const pk = ORDER[name] ? [ORDER[name]] : cols.filter(c => c.pk).sort((a, b) => a.pk - b.pk).map(c => `"${c.name}"`);
                        const rows = db.prepare(`SELECT * FROM "${name}" ORDER BY ${pk.length ? pk.join(', ') : 'rowid'}`).all();
                        // meta is one row per setting: keyed by name, so a rule can say which may differ
                        out.db[name] = name === 'meta' ? Object.fromEntries(rows.map(r => [r.key, { value: r.value }])) : rows;
                    }
                })();
            } finally { db.close(); }
        }
        const walk = (dir, base) => {
            for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
                const p = path.join(dir, e.name);
                if (e.isDirectory()) { walk(p, base); continue; }
                if (/\.db(-wal|-shm)?$|\.tmp$|\.log$/.test(e.name)) continue;
                out.files.push(path.relative(base, p));
            }
        };
        walk(path.join(this.dir, 'data'), this.dir);
        walk(this.recordings, this.dir);
        // How many segments a stream wrote depends on the moment it is read: a folder of them counts as one entry.
        out.files = [...new Set(out.files.map(f => mask(f)[0].replace(/\d{3,}(?=\.(ts|m4s|mp4)$)/, '<n>')))].sort();
        out.tools = fs.readFileSync(this.toolLog, 'utf8').split('\x1e').filter(Boolean)
            .map(l => this.plain(l).split('\x1f').join(' ')).map(l => mask(l)[0].replace(/\b1[6-9]\d{8,11}(\.\d+)?\b/g, '<time>'))
            // where a recording picks up again, and a temporary file's name (pid and random part)
            .map(l => l.replace(/(-output_ts_offset )(?!0\.000)\d+\.\d+/g, '$1<offset>').replace(/\.\d+-[0-9a-f]{8}\.partial/g, '.<temp>.partial'))
            .filter(l => !/ -version$/.test(l)).sort();
        const st = await (await fetch(`http://127.0.0.1:${this.providerPort}/fake/status`)).json();
        out.provider = { connections: st.connections, refused: st.requests.refused };
        return JSON.parse(this.plain(JSON.stringify(out)));
    }
}

// ---- the jobs ----------------------------------------------------------------------------------------------------
/**
 * Ordered: each builds on the state the ones before left. `t.call(name, method, url, options)` sends one request to
 * both sides at once and compares the answers and then the state (`refused`: the error status it is meant to get); `url` and `body` may be functions of the side.
 * `t.until(name, fn)` waits until fn(side) is true on both sides. `t.each(fn)` runs fn on both.
 */
const channelNamed = (side, name) => side.vars.channels.find(c => c.name.includes(name));
const synced = async (side, id, feeds = ['all', 'epg']) => {
    const rows = (await side.request('GET', '/api/sources/status')).body;
    return feeds.every(type => rows.some(r => r.source_id === id && r.type === type && r.status === 'success'));
};
const JOBS = {
    async signin(t) {
        const cred = { username: process.env.REPLAY_USER || 'admin', password: process.env.REPLAY_PASS || 'replay-pass-1' };
        if (!t.seeded) {
            await t.call('setup needed', 'GET', '/api/auth/setup-required', { as: null });
            await t.call('create the admin', 'POST', '/api/auth/setup', { as: null, body: cred });
        }
        await t.call('a wrong password', 'POST', '/api/auth/login', { as: null, body: { ...cred, password: 'wrong' }, refused: 401 });
        await t.call('sign in', 'POST', '/api/auth/login', { as: null, body: cred, keep: (side, r) => { side.token.admin = r.body.token; } });
        await t.call('a second account', 'POST', '/api/auth/users', { body: { username: 'replay-viewer', password: 'replay-pass-2', role: 'viewer' } });
        await t.call('its sign-in', 'POST', '/api/auth/login', { as: null, body: { username: 'replay-viewer', password: 'replay-pass-2' },
            keep: (side, r) => { side.token.viewer = r.body.token; } });
        await t.call('what a viewer sees of the providers', 'GET', '/api/sources', { as: 'viewer' });
        await t.call('a viewer is refused the accounts', 'GET', '/api/auth/users', { as: 'viewer', refused: 403 });
        await t.call('signed out is refused', 'GET', '/api/library/guide', { as: null, refused: 401 });
        await t.call('who am I', 'GET', '/api/auth/me', { as: 'viewer' });
    },
    async sync(t) {
        await t.call('the recordings folder', 'PUT', '/api/settings', { body: side => ({ recordingsPath: side.recordings, minFreeSpaceGB: 1 }) });
        await t.call('add the provider', 'POST', '/api/sources', { quiet: true, keep: (side, r) => { side.vars.source = r.body.id; },
            body: side => ({ type: 'xtream', name: 'Replay', url: `http://127.0.0.1:${side.providerPort}`, username: 'pigtv', password: 'fake' }) });
        await t.until('the first sync', side => synced(side, side.vars.source));
        await t.call('sync again', 'POST', side => `/api/sources/${side.vars.source}/sync`, { quiet: true });
        await sleep(3000);
        await t.call('the sources', 'GET', '/api/sources');
    },
    async browse(t) {
        await t.call('the guide', 'GET', '/api/library/guide?limit=500', { keep: (side, r) => { side.vars.channels = r.body.channels; } });
        await t.call('categories', 'GET', '/api/library/categories?all=1', { keep: (side, r) => { side.vars.categories = Array.isArray(r.body) ? r.body : r.body.categories; } });
        for (const url of ['/api/info', '/api/library/channels?limit=50', '/api/library/search?q=sport', '/api/channels/new-groups', '/api/lineup', '/api/links',
            '/api/links/summary', '/api/epg/unmatched', '/api/epg/mappings', '/api/sports/events?hours=24', '/api/sports/front', '/api/sports/catalog', '/api/sports/follows',
            '/api/settings', '/api/recordings', '/api/recordings/scheduled']) await t.call(url, 'GET', url);
    },
    async channels(t) {
        const item = (side, name) => { const c = channelNamed(side, name); return { sourceId: c.sourceId, itemId: c.id, itemType: 'channel' }; };
        await t.call('a favourite', 'POST', '/api/favorites', { as: 'viewer', body: side => item(side, 'BBC ONE') });
        await t.call('the favourites', 'GET', '/api/library/favourites', { as: 'viewer' });
        await t.call('hide a channel', 'POST', '/api/channels/hide', { body: side => item(side, 'CHANNEL 4') });
        await t.call('the guide without it', 'GET', '/api/library/guide?limit=500');
        await t.call('show it again', 'POST', '/api/channels/show', { body: side => item(side, 'CHANNEL 4') });
        await t.call('hide a category', 'POST', '/api/channels/hide', { body: side => ({ sourceId: side.vars.source, itemType: 'group', itemId: String(side.vars.categories[0].categoryId ?? side.vars.categories[0].id) }) });
        await t.call('the categories without it', 'GET', '/api/library/categories');
        await t.call('show it again', 'POST', '/api/channels/show', { body: side => ({ sourceId: side.vars.source, itemType: 'group', itemId: String(side.vars.categories[0].categoryId ?? side.vars.categories[0].id) }) });
        const group = (side, i) => { const c = side.vars.categories[i]; return { sourceId: side.vars.source, itemType: 'group', itemId: String(c.id) }; };
        const some = side => ({ items: [group(side, 1), group(side, 2), item(side, 'FOX FOOTY'), { sourceId: side.vars.source, itemType: 'nothing', itemId: '1' }] });
        await t.call('hide several at once', 'POST', '/api/channels/hide/bulk', { body: some });
        await t.call('the line-up without them', 'GET', '/api/lineup');
        await t.call('show them again', 'POST', '/api/channels/show/bulk', { body: some });
        await t.call('a kind that does not exist', 'POST', '/api/channels/hide', { refused: 400, body: side => ({ ...item(side, 'BBC ONE'), itemType: 'nothing' }) });
        await t.call('clear the new groups', 'POST', '/api/channels/new-groups/dismiss', { body: side => ({ sourceId: side.vars.source }) });
        await t.call('the line-up', 'GET', '/api/lineup', { keep: (side, r) => { side.vars.lineup = r.body; } });
        const number = (side, i, n) => ({ sourceId: side.vars.lineup[i].sourceId, id: side.vars.lineup[i].id, number: n });
        await t.call('swap two numbers, and a new one', 'PUT', '/api/lineup/numbers', { body: side => ({ numbers: [
            number(side, 0, side.vars.lineup[1].number), number(side, 1, side.vars.lineup[0].number), number(side, 2, 900)] }) });
        await t.call('a number in use', 'PUT', '/api/lineup/numbers', { refused: 400, body: side => ({ numbers: [number(side, 3, 900)] }) });
        await t.call('a number that is none', 'PUT', '/api/lineup/numbers', { refused: 400, body: side => ({ numbers: [number(side, 3, 0)] }) });
        const ref = c => ({ sourceId: c.sourceId, id: c.id });
        await t.call('the viewer\'s own categories', 'PUT', '/api/me/guide-categories', { as: 'viewer',
            body: side => ({ order: [...side.vars.categories].reverse().map(ref), hidden: [ref(side.vars.categories[0])] }) });
        await t.call('the guide in that order', 'GET', '/api/library/guide?limit=500', { as: 'viewer' });
        await t.call('back to the provider\'s order', 'PUT', '/api/me/guide-categories', { as: 'viewer', body: { order: [], hidden: [] } });
        await t.call('groups a sync may leave out', 'GET', side => `/api/sources/${side.vars.source}/import-exclusions`);
        await t.call('not one with a favourite', 'PUT', side => `/api/sources/${side.vars.source}/import-exclusions`, { refused: 409,
            body: side => ({ categoryIds: [String(channelNamed(side, 'BBC ONE').category)] }) });
        const resync = async (step, categoryIds) => {
            await t.call(step, 'PUT', side => `/api/sources/${side.vars.source}/import-exclusions`, { body: side => ({ categoryIds: categoryIds(side) }) });
            await t.each(async side => {
                const at = JSON.stringify((await side.request('GET', '/api/sources/status')).body);
                await side.request('POST', `/api/sources/${side.vars.source}/sync`, { body: {} });
                for (let i = 0; i < 100 && JSON.stringify((await side.request('GET', '/api/sources/status')).body) === at; i++) await sleep(100);
            });
            await t.until('its sync', side => synced(side, side.vars.source));
        };
        await resync('leave a group out', side => [String(side.vars.categories.find(c => /FILLER/.test(c.name)).id)]);
        await t.call('the guide without that group', 'GET', '/api/library/guide?limit=500');
        await resync('take it back', () => []);
        await t.call('the line-up with it back', 'GET', '/api/lineup');
        await t.call('take the favourite away', 'DELETE', '/api/favorites', { as: 'viewer', body: side => item(side, 'BBC ONE') });
    },
    async links(t) {
        await t.call('add a backup provider', 'POST', '/api/sources', { quiet: true, keep: (side, r) => { side.vars.backup = r.body.id; },
            body: side => ({ type: 'xtream', name: 'Backup', url: `http://127.0.0.1:${side.backupPort}`, username: 'pigtv', password: 'fake' }) });
        await t.until('its sync', side => synced(side, side.vars.backup, ['all']));
        await t.call('link the channels now', 'POST', '/api/links/relink');
        await t.call('the links', 'GET', '/api/links?limit=500', { keep: (side, r) => { side.vars.links = r.body.channels.flatMap(c => c.links); } });
        await t.call('the channels with none', 'GET', '/api/links?unlinked=1');
        await t.call('how many', 'GET', '/api/links/summary');
        await t.call('the guide, siblings linked', 'GET', '/api/library/guide?limit=500');
        const linked = side => side.vars.links.map(l => l.id);
        await t.call('turn one down', 'PUT', side => `/api/links/${linked(side)[0]}`, { body: { status: 'rejected' } });
        await t.call('approve one', 'PUT', side => `/api/links/${linked(side)[1]}`, { body: { status: 'approved' } });
        await t.call('approve a category', 'POST', '/api/links/approve-pending', { body: side => ({ categoryId: String(channelNamed(side, 'SKY SPORTS F1').category) }) });
        await t.call('find a channel of the backup', 'GET', side => `/api/sources/${side.vars.backup}/backup-channels?search=fox`, {
            keep: (side, r) => { side.vars.stream = r.body[0].stream_id; } });
        await t.call('link by hand', 'POST', '/api/links', { body: side => { const c = channelNamed(side, 'BBC ONE');
            return { primarySourceId: c.sourceId, primaryKey: c.stableId || c.id, backupSourceId: side.vars.backup, streamId: side.vars.stream }; } });
        await t.call('link again: the choices stay', 'POST', '/api/links/relink');
        await t.call('the links after', 'GET', '/api/links?limit=500');
        await t.call('remove the backup', 'DELETE', side => `/api/sources/${side.vars.backup}`);
        await t.call('nothing of it is left', 'GET', '/api/links/summary');
    },
    async play(t) {
        const resolve = (name, extra = {}) => side => { const c = channelNamed(side, name); return { sourceId: c.sourceId, channelId: c.id, stableId: c.stableId, capabilities: { hls: true, h264: true, aac: true }, ...extra }; };
        await t.call('a play', 'POST', '/api/playback/resolve', { body: resolve('BBC ONE'), keep: (side, r) => { side.vars.play = r.body; } });
        await t.call('a second viewer: the one stream is in use', 'POST', '/api/playback/resolve', { as: 'viewer', body: resolve('ITV1'), refused: 409 });
        await t.call('two streams allowed', 'PUT', '/api/settings', { body: { maxProviderStreams: 2 } });
        await t.call('the second viewer plays', 'POST', '/api/playback/resolve', { as: 'viewer', body: resolve('ITV1'), keep: (side, r) => { side.vars.play2 = r.body; } });
        await t.call('a channel the provider does not have', 'POST', '/api/playback/resolve', { as: 'viewer', body: resolve('TEST OFFLINE'), refused: 500 });
        await t.call('the second viewer changes channel', 'POST', '/api/playback/resolve', { as: 'viewer', body: resolve('CHANNEL 9'), keep: (side, r) => { side.vars.play2 = r.body; } });
        await t.each(side => side.request('GET', side.vars.play.url || side.vars.play.playbackUrl || '/api/info')); // the player fetches its playlist
        await t.call('stop the first', 'DELETE', side => `/api/playback/${side.vars.play.sessionId}`);
        await t.call('stop the second', 'DELETE', side => `/api/playback/${side.vars.play2.sessionId}`, { as: 'viewer' });
        await t.until('no connection is left', async side => (await side.state()).provider.connections === 0);
    },
    async record(t) {
        const now = Date.now();
        const airing = (side, name, start, end) => { const c = channelNamed(side, name); return { sourceId: c.sourceId, channelItemId: c.id, channelName: c.name, title: `Replay ${name}`,
            programStart: start, programEnd: end, preBufferMin: 0, postBufferMin: 0 }; };
        const statusOf = async (side, id) => ((await side.request('GET', '/api/recordings/scheduled?include=recent')).body.find(s => s.id === id) || { status: 'gone' }).status;
        await t.call('schedule one for tomorrow', 'POST', '/api/recordings/schedule', { body: side => airing(side, 'ABC NEWS', now + 24 * 3600e3, now + 25 * 3600e3), keep: (side, r) => { side.vars.later = r.body.id; } });
        await t.call('change its padding', 'PUT', side => `/api/recordings/scheduled/${side.vars.later}`, { body: { preBufferMin: 2, postBufferMin: 5 } });
        await t.call('cancel it', 'POST', side => `/api/recordings/scheduled/${side.vars.later}/cancel`);
        await t.call('record a programme on now', 'POST', '/api/recordings/schedule', { quiet: true, body: side => airing(side, 'BBC ONE', now - 60e3, now + 55e3), keep: (side, r) => { side.vars.schedule = r.body.id; } });
        await t.until('it is recording', async side => await statusOf(side, side.vars.schedule) === 'recording');
        await sleep(12000);
        await t.each(side => side.stop());
        await t.each(side => side.start());
        await t.until('it records again after the restart', async side => await statusOf(side, side.vars.schedule) === 'recording');
        await t.until('it is finished', async side => (await side.request('GET', '/api/recordings')).body.some(r => /^(completed|partial|ready)$/.test(r.status)), 150000);
        await t.call('the recording', 'GET', '/api/recordings', { keep: (side, r) => { side.vars.recording = r.body[0].id; } });
        await t.call('how it plays', 'GET', side => `/api/recordings/${side.vars.recording}/playback`);
        await t.call('a resume point', 'PUT', side => `/api/recordings/${side.vars.recording}/position`, { body: { position_sec: 12 } });
        await t.call('and back', 'GET', side => `/api/recordings/${side.vars.recording}/position`);
        await t.call('delete it', 'DELETE', side => `/api/recordings/${side.vars.recording}`);
    },
    async rules(t) {
        await t.call('a rule', 'POST', '/api/recordings/rules', { body: side => { const c = channelNamed(side, 'BBC ONE'); const p = c.programmes.at(-1);
            return { kind: 'series', match: p.title, title: p.title, sourceId: c.sourceId, channelId: c.id, channelName: c.name }; }, keep: (side, r) => { side.vars.rule = r.body.id; } });
        await t.call('what it made', 'GET', '/api/recordings/scheduled');
        await t.call('switch it off', 'PUT', side => `/api/recordings/rules/${side.vars.rule}`, { body: { enabled: false } });
        await t.call('delete it', 'DELETE', side => `/api/recordings/rules/${side.vars.rule}`);
        await t.call('nothing is left scheduled', 'GET', '/api/recordings/scheduled');
    }
};

// ---- running them ------------------------------------------------------------------------------------------------
class Run {
    constructor(sides, { seeded, ignore = [] }) { this.sides = sides; this.seeded = seeded; this.ignore = ignore; this.pairs = new Pairs(); this.steps = []; this.job = ''; this.known = new Set(); }
    wanted(diffs) { return diffs.filter(([where]) => !this.ignore.some(re => re.test(where))); }
    each(fn) { return Promise.all(this.sides.map(fn)); }
    note(step, all, extra = {}) {
        // A difference left in the state shows after every later step: it is reported once, where it appeared.
        const diffs = all.filter(d => !this.known.has(JSON.stringify(d)));
        for (const d of diffs) this.known.add(JSON.stringify(d));
        this.steps.push({ job: this.job, step, diffs, ...extra });
        console.log(`${diffs.length ? '✖' : '✓'} ${this.job}: ${step}${extra.status ? ` (${extra.status})` : ''}`);
        const show = v => { const s = JSON.stringify(v) ?? String(v); return s.length > 220 ? `${s.slice(0, 220)}…` : s; };
        for (const [where, a, b] of diffs.slice(0, 12)) console.log(`    ${where}\n      ref  ${show(a)}\n      cand ${show(b)}`);
        if (diffs.length > 12) console.log(`    … and ${diffs.length - 12} more`);
    }
    async call(step, method, url, { body, as, raw, keep, refused, quiet = false } = {}) {
        const of = (v, side) => typeof v === 'function' ? v(side) : v;
        const answers = await this.each(side => side.request(method, of(url, side), { body: of(body, side), as, raw }));
        // The reference must answer as the job means it to: a request it refuses by mistake would compare as equal and prove nothing.
        const got = answers[0].status;
        const mistaken = refused ? got !== refused : got >= 400;
        const plain = answers.map((r, i) => JSON.parse(this.sides[i].plain(JSON.stringify(r))));
        const diffs = [...diff(plain[0].status, plain[1].status, 'status', this.pairs), ...diff(plain[0].headers, plain[1].headers, 'headers', this.pairs),
            ...diff(plain[0].body, plain[1].body, 'body', this.pairs),
            ...(mistaken ? [[`the job expects ${refused || 'success'} here`, got, plain[0].body]] : [])].filter(d => this.wanted([d]).length);
        if (keep) answers.forEach((r, i) => { try { keep(this.sides[i], r); } catch (err) { throw new Error(`${this.sides[i].name}, "${step}": ${err.message}; answered ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); } });
        if (!quiet) diffs.push(...await this.settled());
        this.note(step, diffs, { status: answers.map(r => r.status).filter((s, i, all) => all.indexOf(s) === i).join(' / ') });
    }
    /** The state's differences once both sides have come to rest (none, or the ones left after SETTLE_MS). */
    async settled() {
        const until = Date.now() + SETTLE_MS;
        for (;;) {
            const [a, b] = await this.each(side => side.state());
            const pairs = this.pairs.copy(); // a try that fails must not leave wrong pairs behind
            const diffs = this.wanted(diff(a, b, '', pairs).map(([where, ...v]) => [where.replace(/^\./, ''), ...v]));
            if (!diffs.length) { this.pairs = pairs; return diffs; }
            // one already reported stays: it is not waited for again
            if (Date.now() > until || diffs.every(d => this.known.has(JSON.stringify(d)))) return diffs;
            await sleep(700);
        }
    }
    async until(step, fn, timeoutMs = 60000) {
        await this.each(async side => {
            const end = Date.now() + timeoutMs;
            while (!await fn(side)) {
                if (Date.now() > end) throw new Error(`${side.name}: "${step}" did not happen in ${timeoutMs / 1000} s`);
                await sleep(300);
            }
        });
        this.note(step, await this.settled());
    }
}

function options(argv) {
    const o = { ref: null, cand: '.', only: Object.keys(JOBS), data: null, keep: false, json: null, ignore: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--keep') o.keep = true;
        else if (a === '--ignore' && argv[i + 1]) o.ignore.push(new RegExp(argv[++i]));
        else if (['--ref', '--cand', '--only', '--data', '--json'].includes(a) && argv[i + 1]) o[a.slice(2)] = argv[++i];
        else throw new Error(`Unknown option ${a}`);
    }
    if (!o.ref) throw new Error('--ref <commit or folder> is required');
    if (typeof o.only === 'string') {
        const asked = o.only.split(',');
        const unknown = asked.filter(j => !JOBS[j]);
        if (unknown.length) throw new Error(`Unknown job ${unknown.join(', ')}: ${Object.keys(JOBS).join(', ')}`);
        o.only = Object.keys(JOBS).filter(j => asked.includes(j));
    }
    return o;
}

async function main(argv) {
    const o = options(argv);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-replay-'));
    const sides = [new Side('ref', root), new Side('cand', root)];
    const run = new Run(sides, { seeded: !!o.data, ignore: o.ignore });
    let failed = null;
    try {
        // The fake guide starts at the last half hour: both providers must start in the same one.
        const left = 1800e3 - Date.now() % 1800e3;
        if (left < 20e3) await sleep(left + 1000);
        await Promise.all(sides.map((side, i) => side.prepare(i ? o.cand : o.ref, o.data)));
        await run.each(side => side.startProviders());
        await run.each(side => side.start());
        for (const job of o.only) { run.job = job; await JOBS[job](run); }
    } catch (err) {
        failed = err;
        console.error(`✖ ${run.job}: ${err.message}`);
        for (const side of sides) if (side.server) console.error(`--- ${side.name} server\n${side.server.output().slice(-1500)}`);
    } finally {
        for (const side of sides) { try { await side.stop(); } catch { /* stopped */ } for (const p of side.providers || []) p.kill(); }
        if (o.json) fs.writeFileSync(o.json, JSON.stringify(run.steps, null, 1));
        if (o.keep) console.log(`kept: ${root}`); else fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    const bad = run.steps.filter(s => s.diffs.length).length;
    console.log(`${run.steps.length} steps, ${bad} with differences${failed ? ', stopped early' : ''}`);
    return bad || failed ? 1 : 0;
}

if (require.main === module) main(process.argv.slice(2)).then(code => process.exit(code), err => { console.error(err.message); process.exit(2); });
module.exports = { diff, mask, Pairs, options, JOBS };
