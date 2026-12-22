// The thumbnail tests' server (recording-thumbnails, -ffmpeg and -after): the recordings router in a sandbox with a fake
// ffmpeg, made anew before each test. Loading it changes the working folder and starts the server: one per process.
'use strict';

const { before, after, beforeEach } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./sandbox');

// #378: thumbnail strips (sprite sheets) of a finished recording, for the Apple TV's scrubbing preview. The real
// recordings router over a real database in a sandbox copy of the server (its data/ folder is the sandbox's), with
// ffmpeg stood in for by a script that writes sheet files (recording-thumbnails-ffmpeg.test.js uses the real one).
const sandbox = serverSandbox('thumbs');
process.chdir(sandbox);
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
delete process.env.PIGTV_THUMBS_MAX_MB;

const load = p => require(path.join(sandbox, 'server', p));
const engine = load('services/recordingEngine.mts');
const media = load('services/recordingMedia.mts');
const jobs = load('services/recordingJobs.mts').jobs;
const thumbs = load('services/recordingThumbs.mts');
const auth = load('auth.mts');
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const { recordings, initSchema } = load('db/recordingsDb.mts');
initSchema();

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
// The fixtures' H.264 encode: one thread at the fastest preset. The gate runs every test file at once, the speed budgets
// among them; with x264's default (every core) these encodes slowed the dashboard's budget test from 76 to 110 ms.
const X264 = ['libx264', '-preset', 'ultrafast', '-threads', '1'];
const hasX265 = hasFfmpeg && /libx265/.test(spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || '');
const dir = path.join(sandbox, 'recordings');
fs.mkdirSync(dir, { recursive: true });
const ROOT = path.join(sandbox, 'data', 'recording-thumbs');
const TUNING = { ...thumbs.tuning };
const FFPROBE = media.tools.ffprobePath;

// The fake ffmpeg: writes `sheets` sheet files of `bytes` bytes each into the folder of its output pattern after
// `delayMs`, reports `frames` pictures the way showinfo does, holds on `holdMs` more, then exits with `exitCode`.
// Every start is logged.
const behaviourFile = path.join(sandbox, 'thumbs-behaviour.json');
const startsFile = path.join(sandbox, 'thumbs-starts.log');
const fake = path.join(sandbox, 'ffmpeg-thumbs-fake');
fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(startsFile)}, JSON.stringify(args) + '\\n');
const b = JSON.parse(fs.readFileSync(${JSON.stringify(behaviourFile)}, 'utf8'));
const out = args[args.length - 1];
setTimeout(() => {
  if (b.exitCode) { process.stderr.write('Error opening ' + args[args.indexOf('-i') + 1] + '\\n'); process.exit(b.exitCode); }
  for (let i = 1; i <= b.sheets; i++) fs.writeFileSync(out.replace('%03d', String(i).padStart(3, '0')), Buffer.alloc(b.bytes, 0xff));
  for (let k = 0; k < b.frames; k++) process.stderr.write('[Parsed_showinfo_1 @ 0x55d0] n:' + String(k).padStart(4) + ' pts:' + k + ' pts_time:' + k * 10 + '\\n');
  process.stderr.write('', () => setTimeout(() => process.exit(0), b.holdMs)); // once all of it is sent
}, b.delayMs);
`);
fs.chmodSync(fake, 0o755);
// A stand-in that never ends by itself (a read stalled on the share) but dies at SIGKILL.
const hang = path.join(sandbox, 'tool-hangs');
fs.writeFileSync(hang, `#!${process.execPath}\nsetTimeout(() => {}, 1e9);\n`);
fs.chmodSync(hang, 0o755);
const setBehaviour = (b) => fs.writeFileSync(behaviourFile, JSON.stringify({ sheets: 4, frames: 360, bytes: 1000, delayMs: 50, holdMs: 0, exitCode: 0, ...b }));
const starts = () => { try { return fs.readFileSync(startsFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

const clock = { offset: 0 }; // how far a test has moved the thumbnails' clock on
beforeEach(() => {
    setBehaviour({});
    try { fs.unlinkSync(startsFile); } catch { /* none yet */ }
    media.setToolPaths({ ffmpegPath: fake, ffprobePath: FFPROBE });
    clock.offset = 0;
    thumbs._setClock(() => Date.now() + clock.offset);
    thumbs._reset();
    // What a test left recording is over (a completion run never starts beside a recording in progress).
    sqlite.getDb().prepare("UPDATE recordings SET status = 'failed' WHERE status = 'recording'").run();
    Object.assign(thumbs.tuning, TUNING, { autoDelayMs: 0, settleMs: 0, sheetMaxBytes: 256 * 1024 });
    thumbs._setSpawn?.(null);
    thumbs._setVersion?.(null);
    thumbs._setRemover?.(null);
    thumbs._setStatSpawn?.(null);
    delete process.env.PIGTV_THUMBS_MAX_MB;
});

let n = 0;
function makeRecording({ completed = true, durationSec = 3600 } = {}) {
    const name = `Show ${++n} - 2026-12-12 19-30`;
    const file = path.join(dir, `${name}.mp4`);
    fs.writeFileSync(file, 'mp4-bytes');
    const row = recordings.create({ scheduled_id: n, title: `Show ${n}`, channel_name: 'ABC', channel_logo: null,
        source_id: 1, channel_item_id: 'pos_1', file_path: file, started_at: Date.now() });
    if (completed) recordings.finish(row.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 9, duration_sec: durationSec });
    return { id: row.id, file };
}

let server;
const access = { base: null, token: null }; // of the server below
before(async () => {
    const user = await db.users.create({ username: 'owner', role: 'admin' });
    access.token = auth.generateToken({ ...user, id: 1 });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth.mts').default);
    app.use('/api/recordings', load('routes/recordings.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    access.base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

async function get(route, { withToken = true } = {}) {
    const response = await fetch(`${access.base}${route}`, { headers: withToken ? { Authorization: `Bearer ${access.token}` } : {} });
    const type = response.headers.get('content-type') || '';
    const body = type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, body };
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn(); if (v) return v; await wait(30); }
    throw new Error(`timed out waiting for ${what}`);
}
const readyAnswer = (id, ms) => until(async () => { const r = await get(`/api/recordings/${id}/thumbnails`); return r.status === 200 && r; }, 'ready', ms);
const leftovers = () => { try { return fs.readdirSync(ROOT).filter(n => n.includes('.partial-')); } catch { return []; } };
const SHEET_URL = /^\/api\/recordings\/\d+\/thumbnails\/[0-9a-f]{8}\/\d+\.jpg$/;

/** A finished thumbnail folder for recording `id`, as a run leaves it: one sheet of `bytes`, used at `usedAt`. */
function madeFolder(id, bytes, usedAt) {
    const folder = path.join(ROOT, `rec-${id}`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'sheet-0badf00d-001.jpg'), Buffer.alloc(bytes, 0xff));
    const manifest = path.join(folder, 'manifest.json');
    fs.writeFileSync(manifest, JSON.stringify({ version: 2, gen: '0badf00d', source: { path: '/x', size: 1, mtimeMs: 1 } }));
    fs.utimesSync(manifest, new Date(usedAt), new Date(usedAt));
    return folder;
}

/** A spawn stand-in whose children never end by themselves and end `exitAfterKillMs` after SIGKILL. */
function stuckSpawn({ exitAfterKillMs }) {
    const procs = [];
    const fn = (cmd, args) => {
        const p = new EventEmitter();
        p.pid = 40000 + procs.length; p.args = args; p.exited = false;
        p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
        p.kill = () => {
            if (p.killed) return true;
            p.killed = true;
            setTimeout(() => { p.exited = true; p.emit('close', null, 'SIGKILL'); }, exitAfterKillMs);
            return true;
        };
        procs.push(p);
        return p;
    };
    fn.procs = procs;
    return fn;
}

module.exports = {
    sandbox, load, engine, media, jobs, thumbs, db, sqlite, recordings, hasFfmpeg, X264, hasX265, ROOT, TUNING,
    startsFile, hang, setBehaviour, starts, clock, makeRecording, access, get, wait, until,
    readyAnswer, leftovers, SHEET_URL, madeFolder, stuckSpawn
};
