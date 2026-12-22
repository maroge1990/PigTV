#!/usr/bin/env node
/**
 * Runs the same ordered jobs on two versions of the server, side by side, and compares everything they leave behind
 * (restructure plan, phase 5, R1-H5; docs/TESTING.md). It is the proof that a converted area behaves as before.
 *
 *   node scripts/workflow-replay.js --ref origin/main [--cand .] [--only signin,browse] [--ignore <regex>] [--keep]
 *                                 [--json <file>]
 *
 * --ref / --cand  a commit or branch of this repository, or a folder (`.`: the working tree as it is, uncommitted too)
 * --ignore        a difference meant by the change, by its place (`^db\.channel_history$`); may be repeated. What it
 *                 hides is counted at the end; it never hides an answer's status or a job that did not do its work
 * --json          the verdict and every step, for a script
 *
 * It only ever runs on data it made itself: a copy of a real database names real providers and real folders, which a server
 * started on it would use and clean up. Real data is rehearsed on the test container instead (docs/OPERATIONS.md).
 *
 * Each side has its own copy of the server, its data, its recordings and its own scripts/fake-provider.js; both get the
 * same requests at the same moment, so they share one real clock instead of a faked one. Nothing leaves this machine:
 * scripts/workflow-replay-net.js refuses any other host and answers the sport feeds from test/fixtures; the ffmpeg
 * wrappers refuse one too. After each step it compares: status, headers and body of the answer; every row of every table
 * and the tables' own definitions; the files under data/ (and what is in them) and the recordings folder; the ffmpeg and
 * ffprobe command lines; the providers' connections. A video is fetched and read by ffprobe. After each job, also the
 * server's own log lines, what each provider was asked for, and what was refused outside.
 * State settles in the background: a step is equal once two readings in a row are, a job once three are; a difference
 * counts if it is still there after SETTLE_MS.
 *
 * What may differ is listed in RULES by exact place: a time the server took from its clock, a random id (which must then
 * map one to one between the sides everywhere it appears), a size. Anything else that differs is a fault, a programme's
 * or a booking's time included. Exit 1 on any difference. `known`: a difference in the state stays in every later step,
 * so each is reported once.
 *
 * Not covered: a real provider's behaviour, a day's worth of timers (nightly backup, 24 h sync), and speed.
 */
'use strict';
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const { startServer, stopServer, freePort } = require('../test/helpers/server');

const REPO = path.join(__dirname, '..');
const REPLAY_START = Date.now(); // both sides' games are placed from here (workflow-replay-net.js)
const SETTLE_MS = 15000;
const TIME_MS = 3000; // both sides do the same thing at the same moment (measured: 25 ms apart)
const BIG = 20000; // a table with more rows is compared after each job, not after each step
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- what may differ ---------------------------------------------------------------------------------------------
// By the whole place, array numbers written [] (found by running one build against itself). Kinds: time (both times,
// TIME_MS apart at most), id (random, one to one), near (numbers at most `by` apart), ignore (on both sides, value free).
const at = (kind, where, by) => [new RegExp(`^(?:${where})$`), kind, by];
const RULES = [
    // build identity: the two sides are different builds on purpose
    at('ignore', String.raw`body\.(build|commit|builtAt|display|version)|body\.server\.\w+|db\.meta\.schema_build\.value`),
    at('ignore', String.raw`headers\.(date|etag|content-length|last-modified)`), // the bodies themselves are compared
    at('ignore', String.raw`media(\.variant)*\.headers\.(date|etag|last-modified)`),
    at('id', String.raw`body\.(token|sessionId)|db\.app_users\[\]\.data\.passwordHash`),
    at('time', String.raw`db\.(app_users\[\]\.data\.createdAt|backup_channels\[\]\.updated_at|channel_health\[\]\.at|channel_links\[\]\.updated_at)`),
    at('time', String.raw`db\.(channel_measurements\[\]\.measured_at|channel_numbers\[\]\.last_seen|channel_profiles\[\]\.(last_ok|probed)_at)`),
    at('time', String.raw`db\.(import_exclusion_stats\[\]\.at|provider_accounts\[\]\.checked_at|provider_raw_channels\[\]\.updated_at|sync_status\[\]\.last_sync)`),
    at('time', String.raw`db\.(recording_positions\[\]\.updated_at|recording_rule_hits\[\]\.created_at|recording_rules\[\]\.created_at|scheduled_recordings\[\]\.created_at)`),
    at('time', String.raw`(db\.recordings|body)\[\]\.(started|ended)_at|body\[\]\.created_at|body\.(createdAt|updatedAt|updated_at|created_at)|body\.user\.createdAt`),
    at('time', String.raw`db\.app_sources\[\]\.data\.(created|updated)_at|db\.meta\.(app_data_migrated|segmented_always|films_series_cleanup|hidden_channels_captured:\d+|was_primary:\d+)\.value`),
    at('time', String.raw`db\.(sport_fixture_teams\[\]\.updated_at|sport_fixture_reads\[\]\.read_at|sports_(dashboard_catalog|score_history|score_confirmed|dashboard_coverage)\[\]\.(observed|confirmed)_at|sports_competition_aliases\[\]\.seen_at|sport_cards\[\]\.at|sport_games\[\]\.seen_at)`),
    at('time', String.raw`db\.sports_dashboard_coverage\[\]\.covered_(from|to)`), // a window around the moment it was asked
    at('near', String.raw`db\.feed_lag\[\]\.live_sec`, 2), at('near', String.raw`db\.feed_lag\[\]\.worst_behind_sec`, 1),
    at('time', String.raw`db\.feed_lag\[\]\.(started|ended)_at`),
    at('time', String.raw`body\.(start|end|now|horizon)`), // a guide's or Upcoming's own window, from the clock
    at('time', String.raw`body\.channels\[\]\.links\[\]\.updatedAt`),
    at('near', String.raw`(db\.recordings|body)\[\]\.missed_start_ms`, 3000), // a length, not a time
    at('near', String.raw`(db\.recordings|body)\[\]\.duration_sec|media\.probe\.duration|body\.durationSec`, 2),
    at('near', String.raw`(db\.recordings|body)\[\]\.file_size_bytes|media\.size`, 1200e3), // a fifth of the job's recording: the feed's picture is not equally heavy all along; its length is held to 2 s
    at('near', String.raw`body(\.channels)?\[\]\.now\.progress`, 0.01),
    at('near', String.raw`media(\.variant)*\.playlist\.(longest|typical|each\[\])`, 1), // seconds; the two sides' windows are a moment apart
    at('near', String.raw`media(\.variant)*\.playlist\.total`, 2),
    at('near', String.raw`body\.conflict\.lastActiveSec`, 1),
    at('near', String.raw`body\.ms`, 2000) // how long a relink took
];

const isTime = v => (typeof v === 'number' && v > 1.6e9) || (typeof v === 'string' && !Number.isNaN(Date.parse(v.replace(/^fresh /, ''))) && /^(fresh )?\d{4}-\d\d-\d\d/.test(v))
    || (typeof v === 'string' && /^\d{10,13}$/.test(v));
const toMs = v => { const n = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v).replace(/^fresh /, '')); return n < 1e11 ? n * 1000 : n; };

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

/** What a sign-in token says, its times as how long it lasts; null when it is not one. */
function claims(token) {
    if (!/^eyJ[\w-]+\.[\w-]+\./.test(token)) return null;
    try { const { iat, exp, ...rest } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')); return { ...rest, lasts: exp - iat }; } catch { return null; }
}

/** The differences between two values as `[path, ref, cand]`, by RULES. `pairs` gains the random ids met. */
function diff(a, b, where, pairs, out = []) {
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
    const text = typeof a === 'string' && typeof b === 'string';
    // JSON kept as text is compared as what it holds, by its own rules, also when the two are equal (their ids are pairs too).
    if (text && /^\s*[[{]/.test(a) && /^\s*[[{]/.test(b)) { let ja, jb; try { ja = JSON.parse(a); jb = JSON.parse(b); } catch { /* a text */ } if (ja && jb) return diff(ja, jb, where, pairs, out); }
    if (Object.is(a, b) && !text) return out;
    if (typeof a !== typeof b || a === null || b === null) return bad();
    const place = where.replace(/\[\d+\]/g, '[]').replace(/^\./, '');
    const [, kind, by] = RULES.find(([re]) => re.test(place)) || [];
    if (kind === 'ignore') return out;
    /** The same random id: a pair, and for a sign-in token also the same account, role and lifetime. */
    const same = (x, y) => pairs.bind(x, y) && (!claims(x) && !claims(y) || !diff(claims(x), claims(y), 'token', pairs).length);
    if (kind === 'id' && text) return same(a, b) ? out : bad(); // the same id on both sides is a pair too
    if (kind === 'time' && isTime(a) && isTime(b) && shape(a) === shape(b)) return Math.abs(toMs(a) - toMs(b)) <= TIME_MS ? out : bad();
    if (kind === 'near' && typeof a === 'number') return Math.abs(a - b) <= by ? out : bad();
    // Text that carries random ids (a playlist, a URL, a command line): the same once each side's ids are masked.
    if (text) {
        const [ma, ia] = mask(a), [mb, ib] = mask(b);
        if (ma === mb && ia.length === ib.length && ia.every((x, i) => same(x, ib[i]))) return out;
    }
    return bad();
}
/** How a time is written: a number of seconds is not one of milliseconds, nor an ISO time without them one with. */
const shape = v => typeof v === 'number' ? `n${String(Math.trunc(v)).length}` : v.replace(/\d/g, '0');
// a token, a UUID, or a run of hex with a letter in it (without one it is a number: a time, say, and must be equal)
const RANDOM = /eyJ[\w-]+\.[\w-]+\.[\w-]+|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(?<![0-9a-zA-Z])(?=[0-9]*[a-f])[0-9a-f]{12,64}(?![0-9a-zA-Z])/g;
const GAPS = /(Gaps: \d+, )\d+( s in all)/g; // a recording's note: as long as its restart took
function mask(text) {
    const ids = [];
    return [text.replace(GAPS, '$1<n>$2').replace(RANDOM, id => { ids.push(id); return '<id>'; }), ids];
}

// Tables keyed by a hash of an address, which holds the side's own port: listed in another order that both share.
/** A log line, or a refused address, without what changes from one start to the next. */
const plainLine = line => /^\[dotenv@|watch copy .* stopped \(exit null\)/.test(line) ? '' : mask(line)[0] // (dotenv: a random tip; a watch copy the server itself stopped, unless it had just ended)
    .replace(/(stopped \(exit \w+\)): .*/, '$1') // then what ffmpeg was writing at that moment
    .replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, '<time>').replace(/\d+(\.\d+)?/g, '<n>').trim();

/**
 * A playlist as a player uses it, without the numbers that grow while a stream runs: its tags and kinds of piece; whether
 * the pieces are in order, none missing or twice, and the sequence number goes with the first (`first`: the one less the
 * other); and how long they are (once it is finished, each of them and the `total`; two live windows start at other pieces).
 */
function playlist(text) {
    const lines = text.split(/\r?\n/).filter(Boolean);
    const numbers = lines.filter(l => !l.startsWith('#')).map(l => /(\d+)(?=\.(ts|m4s|mp4))/.exec(l)?.[1]).filter(Boolean).map(Number);
    const each = lines.map(l => /^#EXTINF:([\d.]+)/.exec(l)?.[1]).filter(Boolean).map(Number), secs = [...each].sort((x, y) => x - y);
    const sequence = /^#EXT-X-MEDIA-SEQUENCE:(\d+)/m.exec(text)?.[1];
    const shape = { tags: playlistShape(text), inOrder: numbers.every((n, i) => !i || n === numbers[i - 1] + 1), timed: secs.length === lines.filter(l => !l.startsWith('#')).length };
    if (sequence && numbers.length) shape.first = numbers[0] - Number(sequence);
    if (secs.length) Object.assign(shape, { longest: secs.at(-1), typical: secs[Math.floor(secs.length / 2)] });
    if (lines.includes('#EXT-X-ENDLIST')) shape.each = each;
    if (shape.each) shape.total = Math.round(secs.reduce((n, s) => n + s, 0) * 10) / 10;
    return shape;
}
function playlistShape(text) {
    const lines = text.split(/\r?\n/).filter(Boolean);
    return [...new Set(lines.map(l => l.startsWith('#EXTINF') || /^#EXT-X-(MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|PROGRAM-DATE-TIME)/.test(l) ? l.split(':')[0]
        : mask(l)[0].replace(/\d+(?=\.(ts|m4s|mp4))/g, '<n>').replace(/token=[^&"]+/g, 'token=<t>')))].sort();
}

/** A copied database for a side in another folder: `[from, to]` in every text. */
function moveFolders(file, moves) {
    const db = new (require('better-sqlite3'))(file);
    try {
        const local = v => { if (typeof v !== 'string') return v; let t = v; for (const [from, to] of moves) t = t.replaceAll(from, to); return t; };
        db.function('local', { deterministic: true }, local);
        db.transaction(() => {
            for (const { name, sql } of db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all()) {
                if (SEARCH_INDEX(name, sql)) continue;
                for (const c of db.prepare('SELECT name FROM pragma_table_info(?)').all(name)) {
                    db.prepare(`UPDATE OR REPLACE "${name}" SET "${c.name}" = local("${c.name}") WHERE typeof("${c.name}") = 'text' AND local("${c.name}") <> "${c.name}"`).run();
                }
            }
        })();
    } finally { db.close(); }
}
/**
 * The database as an older build left it: no `favorites.stable_id` (which start-up adds and fills again) and marked with
 * that build, so that every version opening it takes the copy it makes before a migration.
 */
function older(file) {
    const db = new (require('better-sqlite3'))(file);
    try {
        for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'favorites' AND sql LIKE '%stable_id%'`).all()) db.exec(`DROP INDEX "${name}"`);
        db.exec('ALTER TABLE favorites DROP COLUMN stable_id');
        db.prepare(`UPDATE meta SET value = ? WHERE key = 'schema_build'`).run(OLDER_BUILD);
    } finally { db.close(); }
}
const OLDER_BUILD = '0999'; // none that a replay runs: a server takes no copy when the mark is its own build
/** Every table's rows, as one text per table (to compare a database with the copy made of it). */
function contents(file) {
    const db = new (require('better-sqlite3'))(file, { readonly: true });
    try {
        if (db.pragma('integrity_check', { simple: true }) !== 'ok') return { damaged: true };
        return Object.fromEntries(db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().filter(t => !SEARCH_INDEX(t.name, t.sql))
            .map(({ name, sql }) => [name, `${sql} ${crypto.createHash('md5').update(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all())).digest('hex')}`]));
    } finally { db.close(); }
}
const SEARCH_INDEX = (name, sql) => /_fts_|_(data|idx|content|docsize|config)$/.test(name) || /VIRTUAL TABLE/i.test(sql); // its rows are elsewhere

const ORDER = { logo_cache: 'url', channel_profiles: 'probed_at' };

// ---- one side ----------------------------------------------------------------------------------------------------
class Side {
    constructor(name, root) { this.name = name; this.root = root; this.token = {}; this.vars = {}; this.logs = []; this.backups = '0'; }
    get dir() { return path.join(this.root, this.name); }
    get recordings() { return path.join(this.dir, 'recordings'); }
    get netLog() { return path.join(this.dir, 'net.log'); }
    get db() { return path.join(this.dir, 'data', 'content.db'); }
    get toolLog() { return path.join(this.dir, 'tools.log'); }

    /** The server files of `spec`, its own data folder, and wrappers that log each ffmpeg and ffprobe command line. */
    async prepare(spec) {
        fs.mkdirSync(this.recordings, { recursive: true });
        if (fs.existsSync(spec)) {
            for (const p of ['server', 'public']) fs.cpSync(path.join(spec, p), path.join(this.dir, p), { recursive: true });
            fs.copyFileSync(path.join(spec, 'package.json'), path.join(this.dir, 'package.json'));
        } else {
            const tar = execFileSync('git', ['archive', spec, 'server', 'public', 'package.json'], { cwd: REPO, maxBuffer: 1 << 28 });
            execFileSync('tar', ['-x', '-C', this.dir], { input: tar });
        }
        fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(this.dir, 'node_modules'), 'junction');
        fs.writeFileSync(this.netLog, '');
        const bin = path.join(this.dir, 'bin');
        fs.mkdirSync(bin);
        for (const tool of ['ffmpeg', 'ffprobe']) {
            const real = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
            fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\n{ printf '%s' ${tool}; for a in "$@"; do printf '\\037%s' "$a"; done; printf '\\036'; } >> "$REPLAY_TOOL_LOG"\ncase "$*" in *://*) for a in "$@"; do case "$a" in http://127.0.0.1:*|file:*|pipe:*) ;; *://*) echo "refused ${tool}" >> "$REPLAY_NET_LOG"; echo "replay: no outside connections" >&2; exit 1;; esac; done;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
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
            NODE_OPTIONS: `--require ${path.join(REPO, 'scripts/workflow-replay-net.js')}`, REPLAY_NET_LOG: this.netLog, REPLAY_START: String(REPLAY_START), REPLAY_FIXTURES: path.join(REPO, 'test/fixtures'),
            JWT_SECRET: 'workflow-replay-only-secret-32-characters', TZ: 'Australia/Melbourne',
            PIGTV_DB_BACKUPS: this.backups } });
        const chunks = [this.server.output()];
        for (const s of [this.server.child.stdout, this.server.child.stderr]) s.on('data', d => chunks.push(String(d)));
        this.logs.push(chunks);
    }
    /** Stopped as a container is: whatever the server started ends with it (a watch copy left running would race the next start). */
    async stop() {
        await stopServer(this.server);
        this.server = null;
        spawnSync('pkill', ['-9', '-f', `${this.dir}/`]);
    }

    async request(method, url, { body, as = 'admin', raw = false, range } = {}) {
        const r = await fetch(this.server.base + url, { method, redirect: 'manual', headers: {
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(range ? { range } : {}),
            ...(as && this.token[as] ? { authorization: `Bearer ${this.token[as]}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const buf = Buffer.from(await r.arrayBuffer());
        const json = /json/.test(r.headers.get('content-type') || '');
        return { status: r.status, headers: Object.fromEntries(r.headers), body: raw ? buf : json ? JSON.parse(buf) : buf.toString() };
    }

    /** This side's own address, port and folders, so they compare as equal. */
    plain(text) {
        return text.replaceAll(this.dir, '<dir>').replaceAll(`127.0.0.1:${this.providerPort}`, '<provider>')
            .replaceAll(REPO, '<repo>').replaceAll(`127.0.0.1:${this.backupPort}`, '<backup>')
            .replaceAll(this.server ? this.server.base : '\0', '<server>');
    }

    /** What a video address gives: its answer, and, for a playlist, its shape and what its first pieces hold. */
    async media(url, { as, range } = {}) {
        const r = await this.request('GET', url, { as, range, raw: true });
        const out = { status: r.status, headers: { ...r.headers, 'content-length': undefined, 'content-range': r.headers['content-range']?.replace(/\d+$/, '<size>') } };
        if (r.status >= 400) return { ...out, body: r.body.toString().slice(0, 300) };
        const text = r.body.subarray(0, 7).toString() === '#EXTM3U' ? r.body.toString() : null;
        const next = p => { const u = new URL(p, this.server.base + url); return u.pathname + u.search; };
        if (text) {
            out.playlist = playlist(text);
            const listed = text.split(/\r?\n/).filter(l => l && !l.startsWith('#')), first = listed[0];
            const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(text);
            if (first && /\.m3u8(\?|$)/.test(first)) out.variant = await this.media(next(first), { as });
            else if (first) {
                const get = p => this.request('GET', next(p), { as, raw: true });
                const head = init ? [await get(init[1])] : [];
                const parts = [await get(first), await get(listed.at(-1))]; // the oldest and the newest
                out.pieces = [...head, ...parts].map(p => ({ status: p.status, type: p.headers['content-type'] }));
                [out.probe, out.newest] = parts.map(p => this.probe(Buffer.concat([...head, p].map(x => x.body)), false));
            }
            return out;
        }
        if (range) {
            const [, from, to] = /(\d+)-(\d+)/.exec(range).map(Number), whole = (await this.request('GET', url, { as, raw: true })).body;
            out.rightBytes = r.status === 206 && r.headers['content-range'] === `bytes ${from}-${to}/${whole.length}` && r.body.equals(whole.subarray(from, to + 1));
        } else { out.size = r.body.length; out.probe = this.probe(r.body, true); }
        return out;
    }
    /** What ffprobe finds in it (`whole`: its length too, of a finished file). */
    probe(buf, whole) {
        const file = path.join(this.dir, 'probe.tmp');
        fs.writeFileSync(file, buf);
        try {
            const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { encoding: 'utf8' }));
            return { format: j.format.format_name, ...(whole ? { duration: Number(j.format.duration) } : {}), streams: j.streams.map(s => ({ type: s.codec_type, codec: s.codec_name, profile: s.profile, tag: s.codec_tag_string,
                width: s.width, height: s.height, pixels: s.pix_fmt, rate: s.r_frame_rate, sample: s.sample_rate, channels: s.channels })) };
        } catch (err) { return { unreadable: String(err.stderr || err.message).replaceAll(file, '<file>').slice(0, 300) }; } finally { fs.rmSync(file, { force: true }); }
    }

    /** Everything the side holds now. `whole`: the big tables too, and what built up over the job (logs, addresses asked). */
    async state(whole = true) {
        const out = { db: {}, schema: {}, files: [], tools: {}, provider: null };
        const file = this.db;
        if (fs.existsSync(file)) {
            const db = new (require('better-sqlite3'))(file, { readonly: true });
            try {
                db.transaction(() => {
                    for (const o of db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL`).all()) out.schema[`${o.type} ${o.name}`] = o.sql.replace(/--.*$/gm, '').replace(/\s+/g, ' ');
                    for (const { name, sql } of db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()) {
                        if (SEARCH_INDEX(name, sql)) continue;
                        if (!whole && db.prepare(`SELECT COUNT(*) n FROM "${name}"`).get().n > BIG) continue;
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
                // what is in it, unless it is a video (read through the server) or holds addresses or times of its own
                let same = '';
                if (e.name.endsWith('.m3u8')) same = ` ${playlistShape(fs.readFileSync(p, 'utf8')).join(' ')}`;
                else if (!p.startsWith(this.recordings) && !/\.(ts|m4s|mp4)$/.test(e.name)) same = ` ${crypto.createHash('md5').update(this.plain(fs.readFileSync(p, 'latin1'))).digest('base64')}`;
                out.files.push(path.relative(base, p) + same);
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
            .filter(l => !/ -version$/.test(l)).reduce((n, l) => ({ ...n, [l]: (n[l] || 0) + 1 }), {});
        const [main, backup] = await Promise.all([this.providerPort, this.backupPort].map(async p => (await fetch(`http://127.0.0.1:${p}/fake/status`)).json()));
        out.provider = { connections: main.connections, refused: main.requests.refused, backup: { connections: backup.connections, refused: backup.requests.refused } };
        if (whole) {
            // A log line, an address: that it came, not how often (a retry's count depends on the moment).
            const lines = (text, plain = plainLine) => Object.fromEntries(text.split('\n').map(l => plain(this.plain(l))).filter(Boolean).map(l => [l, true]));
            out.log = lines(this.logs.map(c => c.join('')).join('\n'));
            out.outside = lines(fs.readFileSync(this.netLog, 'utf8'), l => l); // with its date and event, as asked
            const once = asked => Object.fromEntries(Object.keys(asked).map(k => [k, true]));
            out.provider.asked = once(main.asked); out.provider.backup.asked = once(backup.asked);
        }
        return JSON.parse(this.plain(JSON.stringify(out)));
    }
}

// ---- the jobs ----------------------------------------------------------------------------------------------------
/**
 * Ordered: each builds on the state the ones before left. `t.call(name, method, url, options)` sends one request to
 * both sides at once and compares the answers and then the state (`refused`: the error status it is meant to get); `url` and `body` may be functions of the side.
 * `t.until(name, fn)` waits until fn(side) is true on both sides. `t.each(fn)` runs fn on both.
 */
const channelNamed = (side, name) => side.vars.channels.find(c => c.sourceId === side.vars.source && c.name.includes(name));
/** Each feed's last sync, by the server: a sync has ended once all of them moved on and none is under way. */
const feedTimes = async (side, id) => Object.fromEntries((await side.request('GET', '/api/sources/status')).body.filter(r => r.source_id === id).map(r => [r.type, r]));
const syncDone = (id, feeds = ['all', 'epg']) => async side => {
    const rows = await feedTimes(side, id(side));
    const before = side.vars.feeds || {};
    return feeds.every(f => rows[f]?.status === 'success' && rows[f].last_sync !== before[f]?.last_sync);
};
const beforeSync = (t, id) => t.each(async side => { side.vars.feeds = id ? await feedTimes(side, id(side)) : {}; });
const JOBS = {
    async signin(t) {
        const cred = { username: 'admin', password: 'replay-pass-1' };
        await t.call('setup needed', 'GET', '/api/auth/setup-required', { as: null });
        await t.call('create the admin', 'POST', '/api/auth/setup', { as: null, body: cred });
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
        await t.until('the first sync', syncDone(side => side.vars.source));
        await beforeSync(t, side => side.vars.source);
        await t.call('sync again', 'POST', side => `/api/sources/${side.vars.source}/sync`, { quiet: true });
        await t.until('it is done', syncDone(side => side.vars.source));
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
            await beforeSync(t, side => side.vars.source);
            await t.call('a sync', 'POST', side => `/api/sources/${side.vars.source}/sync`, { quiet: true, body: {} });
            await t.until('its sync', syncDone(side => side.vars.source));
        };
        await resync('leave a group out', side => [String(side.vars.categories.find(c => /FILLER/.test(c.name)).id)]);
        await t.call('the guide without that group', 'GET', '/api/library/guide?limit=500');
        await resync('take it back', () => []);
        await t.call('the line-up with it back', 'GET', '/api/lineup');
        await t.call('take the favourite away', 'DELETE', '/api/favorites', { as: 'viewer', body: side => item(side, 'BBC ONE') });
    },
    async links(t) {
        await beforeSync(t);
        await t.call('add a backup provider', 'POST', '/api/sources', { quiet: true, keep: (side, r) => { side.vars.backup = r.body.id; },
            body: side => ({ type: 'xtream', name: 'Backup', url: `http://127.0.0.1:${side.backupPort}`, username: 'pigtv', password: 'fake' }) });
        await t.until('its sync', syncDone(side => side.vars.backup, ['all']));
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
        await t.media('the first viewer\'s picture', side => side.vars.play.url);
        await t.media('the second viewer\'s', side => side.vars.play2.url, { as: 'viewer' });
        for (const file of ['master.m3u8', 'stream.m3u8']) await t.media(file, side => `/api/transcode/${side.vars.play.sessionId}/${file}`);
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
        const started = Date.now();
        // Not beside a programme's own start, which is every half hour: the server would take it for that programme and follow its end.
        const edge = (started - 60e3) % 1800e3, begin = started - (edge < 180e3 || edge > 1620e3 ? 420e3 : 60e3);
        await t.call('record a programme on now', 'POST', '/api/recordings/schedule', { quiet: true, body: side => airing(side, 'BBC ONE', begin, started + 75e3), keep: (side, r) => { side.vars.schedule = r.body.id; } });
        await t.until('it is recording', async side => await statusOf(side, side.vars.schedule) === 'recording');
        await sleep(12000);
        await t.each(async side => { side.vars.recording = (await side.request('GET', '/api/recordings')).body.find(r => r.scheduled_id === side.vars.schedule).id; });
        await t.until('it can be watched', async side => (await side.request('GET', `/api/recordings/${side.vars.recording}/watch`)).status === 200);
        await t.call('watch it from the start', 'GET', side => `/api/recordings/${side.vars.recording}/watch`, { quiet: true, keep: (side, r) => { side.vars.watch = r.body.url; } });
        await t.media('its picture so far', side => side.vars.watch);
        await t.each(side => side.stop());
        await t.each(side => side.start());
        await t.until('it records again after the restart', async side => await statusOf(side, side.vars.schedule) === 'recording');
        await t.until('it is finished', async side => (await side.request('GET', '/api/recordings')).body.some(r => r.id === side.vars.recording && r.status === 'completed'), 150000);
        await t.call('the recording', 'GET', '/api/recordings');
        await t.call('how it plays', 'GET', side => `/api/recordings/${side.vars.recording}/playback`);
        await t.media('the finished file', side => `/api/recordings/${side.vars.recording}/media.mp4`);
        await t.media('a part of it', side => `/api/recordings/${side.vars.recording}/media.mp4`, { range: 'bytes=0-1023' });
        await t.call('a resume point', 'PUT', side => `/api/recordings/${side.vars.recording}/position`, { body: { position_sec: 12 } });
        await t.call('and back', 'GET', side => `/api/recordings/${side.vars.recording}/position`);
        await t.call('delete it', 'DELETE', side => `/api/recordings/${side.vars.recording}`);
        const ends = Date.now() + 30e3;
        await t.call('record another', 'POST', '/api/recordings/schedule', { quiet: true, body: side => airing(side, 'BBC ONE', begin, ends), keep: (side, r) => { side.vars.schedule = r.body.id; } });
        await t.until('kept for the upgrade', async side => (await side.request('GET', '/api/recordings')).body.some(r => r.scheduled_id === side.vars.schedule && r.status === 'completed'), 150000);
        await t.each(async side => { side.vars.recording = (await side.request('GET', '/api/recordings')).body.find(r => r.scheduled_id === side.vars.schedule).id; });
    },
    async rules(t) {
        await t.call('a rule', 'POST', '/api/recordings/rules', { body: side => { const c = channelNamed(side, 'BBC ONE'); const p = c.programmes.at(-1);
            return { kind: 'series', match: p.title, title: p.title, sourceId: c.sourceId, channelId: c.id, channelName: c.name }; }, keep: (side, r) => { side.vars.rule = r.body.id; } });
        await t.call('what it made', 'GET', '/api/recordings/scheduled');
        await t.call('switch it off', 'PUT', side => `/api/recordings/rules/${side.vars.rule}`, { body: { enabled: false } });
        await t.call('delete it', 'DELETE', side => `/api/recordings/rules/${side.vars.rule}`);
        await t.call('nothing is left scheduled', 'GET', '/api/recordings/scheduled');
    },
    async sport(t) {
        await t.call('follow', 'PUT', '/api/sports/follows', { as: 'viewer', body: { sports: [
            { sport: 'Australian football', leagues: ['AFL'], teams: ['Brisbane Lions'] }, { sport: 'American football', leagues: ['NFL'], teams: ['Green Bay Packers'] },
            { sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] }] } });
        await t.each(side => side.request('GET', '/api/sports/front', { as: 'viewer' })); // scores are collected while somebody looks
        await t.until('today\'s games are in, with their scores', async side => { const { db } = await side.state(); return db.sports_score_history.length > 0 && db.sports_dashboard_coverage.length >= 3; });
        // An answer without the games (the page's own fallback) would compare as equal and prove nothing.
        const games = (side, r) => {
            const today = (r.body.games || []).find(g => /Brisbane Lions/.test(JSON.stringify(g)) && Math.abs(toMs(g.start) - Date.now()) < 24 * 3600e3);
            if (r.body.scores === 'unavailable' || !today) throw new Error('today\'s followed game is not in it');
        };
        const scored = (side, r) => { if (!/"score":"?\d/.test(JSON.stringify(r.body))) throw new Error('no score in it'); };
        for (const url of ['/api/sports/front', '/api/sports/front/banners', '/api/sports/upcoming', '/api/sports/events?hours=48', '/api/sports/names?league=AFL', '/api/sports/names/search?q=sydney',
            '/api/sports/suggestions', '/api/sports/pages/nfl', '/api/sports/pages/f1', '/api/sports/pages/cricket', '/api/sports/pages/league/AFL', '/api/sports/pages/league/EPL',
            '/api/sports/pages/events?league=UFC', '/api/sports/pages/preferences', '/api/sports/preferences']) await t.call(url, 'GET', url, { as: 'viewer', ...(/front$/.test(url) ? { keep: games } : /pages\/(nfl|league\/AFL)$/.test(url) ? { keep: scored } : {}) });
        await t.call('no scores for this viewer', 'PUT', '/api/sports/follows', { as: 'viewer', body: { spoilerFree: true } });
        for (const url of ['/api/sports/front', '/api/sports/pages/nfl', '/api/sports/upcoming']) await t.call(`${url} without scores`, 'GET', url, { as: 'viewer' });
    },
    /**
     * The new server opens what the old one left, made to look one migration older: both must take a copy of it first that
     * holds exactly what was there, and then hold and do the same.
     */
    async upgrade(t) {
        const [ref, cand] = t.sides;
        const c = (side, name) => channelNamed(side, name), item = (side, name) => ({ sourceId: c(side, name).sourceId, itemId: c(side, name).id, itemType: 'channel' });
        // Something of everything a person makes, for the upgrade to keep.
        await beforeSync(t);
        await t.call('a backup provider', 'POST', '/api/sources', { quiet: true, keep: (side, r) => { side.vars.backup = r.body.id; },
            body: side => ({ type: 'xtream', name: 'Backup', url: `http://127.0.0.1:${side.backupPort}`, username: 'pigtv', password: 'fake' }) });
        await t.until('its sync', syncDone(side => side.vars.backup, ['all']));
        await t.call('its links', 'POST', '/api/links/relink');
        await t.call('a favourite', 'POST', '/api/favorites', { as: 'viewer', body: side => item(side, 'BBC ONE') });
        await t.call('a hidden channel', 'POST', '/api/channels/hide', { body: side => item(side, 'FOX FOOTY') });
        const now = Date.now();
        await t.call('a booking', 'POST', '/api/recordings/schedule', { body: side => ({ sourceId: c(side, 'ABC NEWS').sourceId, channelItemId: c(side, 'ABC NEWS').id, channelName: c(side, 'ABC NEWS').name,
            title: 'Replay kept', programStart: now + 24 * 3600e3, programEnd: now + 25 * 3600e3, preBufferMin: 0, postBufferMin: 0 }), keep: (side, r) => { side.vars.later = r.body.id; } });
        await t.call('a rule', 'POST', '/api/recordings/rules', { body: side => { const p = c(side, 'ITV1').programmes.at(-1);
            return { kind: 'series', match: p.title, title: p.title, sourceId: c(side, 'ITV1').sourceId, channelId: c(side, 'ITV1').id, channelName: c(side, 'ITV1').name }; }, keep: (side, r) => { side.vars.rule = r.body.id; } });
        await t.each(side => side.stop());
        for (const d of ['data', 'recordings']) { fs.rmSync(path.join(cand.dir, d), { recursive: true, force: true }); fs.cpSync(path.join(ref.dir, d), path.join(cand.dir, d), { recursive: true }); }
        fs.rmSync(`${cand.db}-shm`, { force: true }); // the -wal is read on opening
        moveFolders(cand.db, [[ref.dir, cand.dir]]);
        await t.each(side => { older(side.db); side.vars.before = contents(side.db); });
        cand.providerPort = ref.providerPort; cand.backupPort = ref.backupPort; cand.token = { ...ref.token }; cand.vars = { ...structuredClone(ref.vars), before: cand.vars.before };
        // the new side takes the old one's providers: what each did before no longer reads the same
        for (const side of t.sides) { fs.writeFileSync(side.toolLog, ''); fs.writeFileSync(side.netLog, ''); side.logs = []; }
        t.pairs = new Pairs(); // the ids are the old server's on both sides now
        await t.each(side => { side.backups = '1'; return side.start(); });
        const started = Date.now();
        t.check('the copy made before the migration holds all that was there', side => {
            const dir = path.join(side.dir, 'data/backups'), copies = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(f => /-pre-migration\.db$/.test(f));
            if (copies.length !== 1) return `${copies.length} copies`;
            const was = side.vars.before, copy = contents(path.join(dir, copies[0]));
            return [...new Set([...Object.keys(was), ...Object.keys(copy)])].filter(k => was[k] !== copy[k]).join(', ') || null;
        });
        t.check('the start marked the database with its own build', side => { const db = new (require('better-sqlite3'))(side.db, { readonly: true }); try { return db.prepare(`SELECT value FROM meta WHERE key = 'schema_build'`).get().value === OLDER_BUILD ? `still ${OLDER_BUILD}` : null; } finally { db.close(); } });
        for (const [as, password] of [['admin', 'replay-pass-1'], ['viewer', 'replay-pass-2']]) await t.call(`${as} signs in with the old password`, 'POST', '/api/auth/login', { as: null,
            body: { username: as === 'admin' ? 'admin' : 'replay-viewer', password }, keep: (side, r) => { side.token[`${as}, new`] = r.body.token; } });
        for (const as of ['admin, new', 'viewer, new']) await t.call(`${as} sign-in: who it is`, 'GET', '/api/auth/me', { as }); // the rest keeps to the old sign-ins
        await t.call('the guide', 'GET', '/api/library/guide?limit=500');
        for (const url of ['/api/sources', '/api/settings', '/api/lineup', '/api/recordings', '/api/recordings/scheduled?include=recent', '/api/recordings/rules', '/api/auth/users', '/api/sports/follows', '/api/links?limit=500', '/api/links/summary']) await t.call(url, 'GET', url);
        await t.call('the viewer\'s guide', 'GET', '/api/library/guide?limit=500', { as: 'viewer' });
        await t.media('the kept recording', side => `/api/recordings/${side.vars.recording}/media.mp4`);
        await sleep(Math.max(0, started + 40e3 - Date.now())); // start-up work runs on timers of up to 30 s (server/index.mts)
        await t.call('cancel the booking', 'POST', side => `/api/recordings/scheduled/${side.vars.later}/cancel`);
        await t.call('delete the rule', 'DELETE', side => `/api/recordings/rules/${side.vars.rule}`);
        await t.call('delete the recording', 'DELETE', side => `/api/recordings/${side.vars.recording}`);
    }
};

// ---- running them ------------------------------------------------------------------------------------------------
class Run {
    constructor(sides, { ignore = [] }) { this.sides = sides; this.ignore = ignore; this.pairs = new Pairs(); this.steps = []; this.job = ''; this.known = new Set(); this.ignored = new Map(); }
    /** Without the ones the change means (--ignore): counted, so the end can say what was not looked at. */
    wanted(diffs, count = true) {
        return diffs.filter(([where]) => {
            if (!this.ignore.some(re => re.test(where))) return true;
            if (count) { const place = where.replace(/\[\d+\]/g, '[]'); this.ignored.set(place, (this.ignored.get(place) || 0) + 1); }
            return false;
        });
    }
    each(fn) { return Promise.all(this.sides.map(fn)); }
    note(step, answer, state = [], extra = {}) {
        // A difference left in the state shows after every later step: it is reported once, where it appeared.
        // One in an answer is reported each time.
        const fresh = state.filter(d => !this.known.has(JSON.stringify(d)));
        for (const d of fresh) this.known.add(JSON.stringify(d));
        const diffs = [...answer, ...fresh];
        this.steps.push({ job: this.job, step, diffs, ...extra });
        console.log(`${diffs.length ? '✖' : '✓'} ${this.job}: ${step}${extra.status ? ` (${extra.status})` : ''}`);
        const show = v => { const s = JSON.stringify(v) ?? String(v); return s.length > 220 ? `${s.slice(0, 220)}…` : s; };
        for (const [where, a, b] of diffs.slice(0, 12)) console.log(`    ${where}\n      ref  ${show(a)}\n      cand ${show(b)}`);
        if (diffs.length > 12) console.log(`    … and ${diffs.length - 12} more`);
    }
    /** Something each side must have by itself: `fn(side)` says what is wrong, or null. */
    check(step, fn) { this.note(step, this.sides.map(side => [`${side.name}: ${step}`, fn(side)]).filter(([, wrong]) => wrong).map(([where, wrong]) => [where, 'nothing wrong', wrong])); }
    async call(step, method, url, { body, as, keep, refused, quiet = false } = {}) {
        const of = (v, side) => typeof v === 'function' ? v(side) : v;
        const answers = await this.each(side => side.request(method, of(url, side), { body: of(body, side), as }));
        // The reference must answer as the job means it to: a request it refuses by mistake would compare as equal and prove nothing.
        const got = answers[0].status;
        const mistaken = refused ? got !== refused : got >= 400;
        const plain = answers.map((r, i) => JSON.parse(this.sides[i].plain(JSON.stringify(r))));
        const diffs = [...(answers[0].status === answers[1].status ? [] : [['status', answers[0].status, answers[1].status]]),
            ...(mistaken ? [[`the job expects ${refused || 'success'} here`, got, plain[0].body]] : []),
            ...this.wanted([...diff(plain[0].headers, plain[1].headers, 'headers', this.pairs), ...diff(plain[0].body, plain[1].body, 'body', this.pairs)])];
        if (keep) answers.forEach((r, i) => { try { keep(this.sides[i], r); } catch (err) { throw new Error(`${this.sides[i].name}, "${step}": ${err.message}; answered ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); } });
        this.note(step, diffs, quiet ? [] : await this.settled(), { status: answers.map(r => r.status).filter((s, i, all) => all.indexOf(s) === i).join(' / ') });
    }
    /** A video address: both sides must give one that plays (asked again for a while: a stream takes a moment to start). */
    async media(step, url, { as, range, tries = 20 } = {}) {
        const plays = m => m.status < 400 && m.rightBytes !== false && !(m.variant && !plays(m.variant)) && (!m.playlist || m.variant || (m.pieces && m.pieces.every(p => p.status === 200))) && !m.probe?.unreadable && !m.newest?.unreadable;
        const got = await this.each(async side => {
            for (let i = 0; ; i++) { const m = await side.media(url(side), { as, range }); if (plays(m) || i === tries) return JSON.parse(side.plain(JSON.stringify(m))); await sleep(500); }
        });
        const diffs = [...got.flatMap((m, i) => plays(m) ? [] : [[`${this.sides[i].name} gives no picture`, got[0].status, got[1].status]]),
            ...diff(got[0], got[1], 'media', this.pairs)];
        this.note(step, diffs, [], { status: got.map(r => r.status).filter((s, i, all) => all.indexOf(s) === i).join(' / ') });
    }
    /** The state's differences once `readings` in a row show none (or the ones left after SETTLE_MS). */
    async settled({ whole = false, readings = 2, gap = 500, patience = SETTLE_MS } = {}) {
        const until = Date.now() + patience;
        for (let clean = 0; ;) {
            const [a, b] = await this.each(side => side.state(whole));
            const pairs = this.pairs.copy(); // a try that fails must not leave wrong pairs behind
            const all = diff(a, b, '', pairs).map(([where, ...v]) => [where.replace(/^\./, ''), ...v]);
            const diffs = this.wanted(all, false);
            const over = Date.now() > until;
            // one already reported stays: it is not waited for again
            if (!diffs.length || diffs.every(d => this.known.has(JSON.stringify(d)))) {
                if (++clean >= readings) { this.pairs = pairs; this.wanted(all); return diffs; }
            } else { if (over) { this.wanted(all); return diffs; } clean = 0; }
            await sleep(gap);
        }
    }
    /** The end of a job: nothing more may move apart, looked at for two seconds more, with the logs and big tables. */
    async rest() { this.note('at rest, the whole state', [], await this.settled({ whole: true, readings: 3, gap: 1000 })); }
    async until(step, fn, timeoutMs = 60000) {
        await this.each(async side => {
            const end = Date.now() + timeoutMs;
            while (!await fn(side)) {
                if (Date.now() > end) throw new Error(`${side.name}: "${step}" did not happen in ${timeoutMs / 1000} s`);
                await sleep(300);
            }
        });
        this.note(step, [], await this.settled());
    }
}

function options(argv) {
    const o = { ref: null, cand: '.', only: Object.keys(JOBS), keep: false, json: null, ignore: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--keep') o.keep = true;
        else if (a === '--ignore' && argv[i + 1]) o.ignore.push(new RegExp(argv[++i]));
        else if (['--ref', '--cand', '--only', '--json'].includes(a) && argv[i + 1]) o[a.slice(2)] = argv[++i];
        else throw new Error(`Unknown option ${a}`);
    }
    if (!o.ref) throw new Error('--ref <commit or folder> is required');
    if (typeof o.only === 'string') {
        const asked = o.only.split(',');
        const unknown = asked.filter(j => !Object.hasOwn(JOBS, j));
        if (unknown.length) throw new Error(`Unknown job ${unknown.join(', ')}: ${Object.keys(JOBS).join(', ')}`);
        o.only = Object.keys(JOBS).filter(j => asked.includes(j));
    }
    return o;
}

async function main(argv) {
    const o = options(argv);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-replay-'));
    const sides = [new Side('ref', root), new Side('cand', root)];
    const run = new Run(sides, { ignore: o.ignore });
    let failed = null;
    try {
        // The fake guide starts at the last half hour: both providers must start in the same one.
        const left = 1800e3 - Date.now() % 1800e3;
        if (left < 20e3) await sleep(left + 1000);
        await Promise.all(sides.map((side, i) => side.prepare(i ? o.cand : o.ref)));
        await sleep(1000 - Date.now() % 1000); // the account's end date is the second they start in
        await run.each(side => side.startProviders());
        await run.each(side => side.start());
        for (const job of o.only) { run.job = job; await JOBS[job](run); await run.rest(); }
    } catch (err) {
        failed = err;
        console.error(`✖ ${run.job}: ${err.message}`);
        for (const side of sides) if (side.server) console.error(`--- ${side.name} server\n${side.server.output().slice(-1500)}`);
    } finally {
        for (const side of sides) { try { await side.stop(); } catch { /* stopped */ } for (const p of side.providers || []) p.kill(); }
        if (o.keep) console.log(`kept: ${root}`); else fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    const bad = run.steps.filter(s => s.diffs.length).length;
    const ok = !bad && !failed;
    if (run.ignored.size) console.log(`hidden by --ignore: ${[...run.ignored].map(([w, n]) => `${w} ×${n}`).join(', ')}`);
    if (o.json) fs.writeFileSync(o.json, JSON.stringify({ ok, error: failed ? failed.message : null, ref: o.ref, cand: o.cand, jobs: o.only, differences: bad, ignored: Object.fromEntries(run.ignored), steps: run.steps }, null, 1));
    console.log(`${run.steps.length} steps, ${bad} with differences${failed ? ', stopped early' : ''}`);
    return ok ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then(code => process.exit(code), err => { console.error(err.message); process.exit(2); });
module.exports = { diff, mask, Pairs, options, JOBS, playlist, playlistShape, older, contents, Run, Side };
