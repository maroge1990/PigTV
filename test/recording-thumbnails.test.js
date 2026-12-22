const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const express = require('express');

// #378: thumbnail strips (sprite sheets) of a finished recording, for the Apple TV's scrubbing preview. The real
// recordings router over a real database in a sandbox copy of the server (its data/ folder is the sandbox's), with
// ffmpeg stood in for by a script that writes sheet files (two tests use the real ffmpeg when there is one).
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-thumbs-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
delete process.env.PIGTV_THUMBS_MAX_MB;

const load = p => require(path.join(sandbox, 'server', p));
const engine = load('services/recordingEngine.mts');
const media = load('services/recordingMedia.mts');
const jobs = load('services/recordingJobs.mts').jobs;
const thumbs = load('services/recordingThumbs.mts');
const auth = load('auth');
const db = load('db');
const sqlite = load('db/sqlite');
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

let clockOffset = 0;
beforeEach(() => {
    setBehaviour({});
    try { fs.unlinkSync(startsFile); } catch { /* none yet */ }
    media.setToolPaths({ ffmpegPath: fake, ffprobePath: FFPROBE });
    clockOffset = 0;
    thumbs._setClock(() => Date.now() + clockOffset);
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

let server, base, token;
before(async () => {
    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken({ ...user, id: 1 });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth'));
    app.use('/api/recordings', load('routes/recordings.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

async function get(route, { withToken = true } = {}) {
    const response = await fetch(`${base}${route}`, { headers: withToken ? { Authorization: `Bearer ${token}` } : {} });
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

test('the interval keeps a recording to at most ~600 thumbnails (10 s minimum), and the arguments tile 10x10 at 320x180', () => {
    assert.equal(thumbs.intervalFor(30), 10);
    assert.equal(thumbs.intervalFor(3600), 10);
    assert.equal(thumbs.intervalFor(5990), 10);
    assert.equal(thumbs.intervalFor(5991), 11);
    assert.equal(thumbs.intervalFor(4 * 3600), 25);
    for (let d = 1; d < 48 * 3600; d += 37) {
        const i = thumbs.intervalFor(d);
        assert.ok(thumbs.thumbsFor(d, i) <= 600, `${d} s gives ${thumbs.thumbsFor(d, i)} thumbnails`);
        assert.ok(thumbs.sheetsFor(d, i) <= 6);
    }
    assert.equal(thumbs.thumbsFor(3600, 10), 361, 'slots 0..360');
    assert.equal(thumbs.sheetsFor(3600, 10), 4);
    assert.equal(thumbs.sheetsFor(4 * 3600, 25), 6);
    const args = thumbs.ffmpegArgs('/in.mp4', '/out', 24, 'abcdef01', 6);
    // #378 (Codex): one filter graph for the whole run (-reinit_filter 0): a resolution change mid-recording never restarts
    // the sampler or the tiles; the scaling comes first and takes any input size itself.
    assert.deepEqual(args.slice(0, 13), ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-skip_frame', 'nokey', '-threads', '2', '-reinit_filter', '0', '-i', '/in.mp4']);
    // #378 (Codex): the last key frame at or before each k * interval (a frame goes to the first slot at or after it).
    assert.equal(args[args.indexOf('-vf') + 1], "setsar=r='if(between(sar,0.25,4),sar,1)':max=1000,scale=w='max(2,trunc(min(320,180*dar)/2)*2)':h='max(2,trunc(min(180,320/dar)/2)*2)':reset_sar=1:eval=frame,pad=320:180:(ow-iw)/2:(oh-ih)/2:eval=frame,setsar=1,fps=fps=1/24:round=up:eof_action=pass:start_time=0,showinfo,tile=10x10");
    // #378 (Codex): one thread for the filters and the encoder as well; the encoder stops at the reserved sheets.
    assert.equal(args[args.indexOf('-filter_threads') + 1], '1');
    assert.deepEqual(args.slice(args.indexOf('-vf') + 2, args.indexOf('-vf') + 6), ['-threads', '1', '-frames:v', '6']);
    assert.equal(args[args.length - 1], path.join('/out', 'sheet-abcdef01-%03d.jpg'));
});

test('404 for an unknown recording, 409 while it records, 401 without a token', async () => {
    assert.equal((await get('/api/recordings/999999/thumbnails')).status, 404);
    const r = makeRecording({ completed: false });
    const busy = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(busy.status, 409);
    assert.equal(busy.body.status, 'unavailable');
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`, { withToken: false })).status, 401);
    const sheet = await get(`/api/recordings/${r.id}/thumbnails/0badf00d/0.jpg`);
    assert.equal(sheet.status, 404);
    assert.equal(sheet.headers.get('cache-control'), 'no-store');
    assert.equal(starts().length, 0);
});

test('202 preparing (a second ask joins the run), then 200 with the manifest; sheets served, past the end 404', async () => {
    const r = makeRecording({ durationSec: 3600 });
    setBehaviour({ delayMs: 400 });
    const first = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(first.status, 202);
    assert.deepEqual(first.body, { status: 'preparing', retryAfterSec: 5 });
    assert.equal(first.headers.get('retry-after'), '5');
    const second = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(second.status, 202);
    const ready = await readyAnswer(r.id);
    assert.equal(starts().length, 1, 'one ffmpeg run');
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), 'utf8'));
    assert.match(manifest.gen, /^[0-9a-f]{8}$/);
    assert.deepEqual(ready.body, {
        status: 'ready', intervalSec: 10, width: 320, height: 180, columns: 10, rows: 10, count: 360,
        sheets: [0, 1, 2, 3].map(k => `/api/recordings/${r.id}/thumbnails/${manifest.gen}/${k}.jpg`)
    });
    for (const url of ready.body.sheets) assert.match(url, SHEET_URL, 'the Apple client takes no query string and a path ending .jpg');
    const args = starts()[0];
    assert.equal(args[args.indexOf('-i') + 1], r.file);
    assert.equal(args[args.indexOf('-frames:v') + 1], '4', 'the encoder stops at the reserved sheets');
    assert.equal(manifest.source.path, r.file);
    assert.equal(manifest.source.version, await thumbs._defaultVersion(r.file));

    const sheet = await get(ready.body.sheets[3]);
    assert.equal(sheet.status, 200);
    assert.equal(sheet.headers.get('content-type'), 'image/jpeg');
    assert.equal(sheet.headers.get('cache-control'), 'private, max-age=86400');
    assert.equal(sheet.body.length, 1000);
    const past = await get(`/api/recordings/${r.id}/thumbnails/${manifest.gen}/4.jpg`);
    assert.equal(past.status, 404, 'past the end');
    assert.equal(past.headers.get('cache-control'), 'no-store');
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails/${manifest.gen}/x.jpg`)).status, 404);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails/nothex00/0.jpg`)).status, 404);
    assert.deepEqual(leftovers(), []);
});

test('count is the pictures ffmpeg made, not what the duration promises (no blank cell is advertised)', async () => {
    const r = makeRecording({ durationSec: 3600 }); // the duration promises 360
    setBehaviour({ sheets: 3, frames: 250 });
    await get(`/api/recordings/${r.id}/thumbnails`);
    const ready = await readyAnswer(r.id);
    assert.equal(ready.body.count, 250);
    assert.equal(ready.body.sheets.length, 3);
    // More sheet files than the pictures fill: only the sheets the count reaches are advertised.
    const s = makeRecording({ durationSec: 3600 });
    setBehaviour({ sheets: 4, frames: 150 });
    await get(`/api/recordings/${s.id}/thumbnails`);
    const two = await readyAnswer(s.id);
    assert.equal(two.body.count, 150);
    assert.equal(two.body.sheets.length, 2);
    // None at all: a failure, never an empty manifest.
    const t = makeRecording({ durationSec: 3600 });
    setBehaviour({ sheets: 1, frames: 0 });
    await get(`/api/recordings/${t.id}/thumbnails`);
    await until(async () => (await get(`/api/recordings/${t.id}/thumbnails`)).status === 500, 'failed');
});

test('a changed source file makes new sheets under new URLs; an old generation\'s URL is a 404 never cached', async () => {
    const r = makeRecording();
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const one = await readyAnswer(r.id);
    // A finished recording is read-only (made so before its snapshot); every writer makes a new file and renames it in.
    fs.writeFileSync(r.file + '.new', 'prepared, a different file now');
    fs.renameSync(r.file + '.new', r.file);
    const stale = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(stale.status, 202, 'stale: made again');
    const meanwhile = await get(one.body.sheets[0]);
    assert.equal(meanwhile.status, 404, 'no stale sheet is served');
    assert.equal(meanwhile.headers.get('cache-control'), 'no-store');
    const two = await readyAnswer(r.id);
    assert.equal(starts().length, 2);
    assert.notEqual(two.body.sheets[0], one.body.sheets[0], 'a new generation has new URLs');
    const old = await get(one.body.sheets[0]);
    assert.equal(old.status, 404, 'the old generation is gone');
    assert.equal(old.headers.get('cache-control'), 'no-store');
    assert.equal((await get(two.body.sheets[0])).status, 200);
    // Same size, another mtime.
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(r.file, later, later);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const three = await readyAnswer(r.id);
    assert.equal(starts().length, 3);
    assert.notEqual(three.body.sheets[0], two.body.sheets[0]);
    // A sheet removed under the manifest (the budget, mid-request): a 404 the client may ask again, never cached.
    const gen = JSON.parse(fs.readFileSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), 'utf8')).gen;
    fs.unlinkSync(path.join(ROOT, `rec-${r.id}`, `sheet-${gen}-001.jpg`));
    const evicted = await get(three.body.sheets[0]);
    assert.equal(evicted.status, 404);
    assert.equal(evicted.headers.get('cache-control'), 'no-store');
});

/** Whole-second times on `file`, so a copy can keep its modification time exactly. */
const wholeSeconds = (file) => { const t = Math.floor(Date.now() / 1000) - 60; fs.utimesSync(file, t, t); };
/** Another file of the same size put in place of `file`, its modification time kept (a copy that preserves times). */
function replaceSameSize(file) {
    const before = fs.statSync(file);
    const next = `${file}.next`;
    fs.writeFileSync(next, Buffer.alloc(before.size, 0x41));
    fs.renameSync(next, file);
    fs.utimesSync(file, before.atime, before.mtime);
    assert.equal(fs.statSync(file).size, before.size);
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
}

test('a same-size replacement with its mtime kept makes the old generation stale', async () => {
    const r = makeRecording();
    wholeSeconds(r.file);
    await get(`/api/recordings/${r.id}/thumbnails`);
    const one = await readyAnswer(r.id);
    replaceSameSize(r.file);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202, 'stale: made again');
    assert.equal((await get(one.body.sheets[0])).status, 404);
    const two = await readyAnswer(r.id);
    assert.notEqual(two.body.sheets[0], one.body.sheets[0]);
    assert.equal(starts().length, 2);
});

test('a source replaced while its run works is not published from the old file; the next ask makes it again', async () => {
    const r = makeRecording();
    wholeSeconds(r.file);
    setBehaviour({ delayMs: 600 });
    await get(`/api/recordings/${r.id}/thumbnails`);
    await until(() => starts().length === 1, 'ffmpeg started');
    replaceSameSize(r.file);
    await until(async () => (await get(`/api/recordings/${r.id}/thumbnails`)).status !== 202 || !fs.existsSync(path.join(ROOT, `rec-${r.id}`)) && starts().length === 1 && leftovers().length === 0, 'the run ended', 4000);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false, 'not published');
    setBehaviour({});
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202, 'not remembered as a failure');
    await readyAnswer(r.id);
    assert.equal(starts().length, 2);
});

test('admission is checked again when a run leaves the queue: a capture (or, for playback\'s, post-processing) begun meanwhile stops it', async () => {
    const capturing = jobs.capturing;
    try {
        setBehaviour({ delayMs: 800 });
        const [a, b] = [makeRecording(), makeRecording()];
        assert.equal((await get(`/api/recordings/${a.id}/thumbnails`)).status, 202);
        assert.equal((await get(`/api/recordings/${b.id}/thumbnails`)).status, 202, 'queued behind a');
        await until(() => starts().length === 1, 'a started');
        jobs.capturing = () => 1;
        await readyAnswer(a.id);
        await wait(300);
        assert.equal(starts().length, 1, 'b did not start under the capture');
        const asked = await get(`/api/recordings/${b.id}/thumbnails`);
        assert.equal(asked.status, 503);
        assert.equal(asked.body.status, 'busy');
        jobs.capturing = capturing;
        assert.equal((await get(`/api/recordings/${b.id}/thumbnails`)).status, 202);
        await readyAnswer(b.id);

        // Playback's (automatic) run queued behind an asked-for one: dropped when post-processing begins meanwhile.
        const [c, d] = [makeRecording(), makeRecording()];
        await get(`/api/recordings/${c.id}/thumbnails`);
        await until(() => starts().length === 3, 'c started');
        thumbs.kick(recordings.getById(d.id));
        await wait(100);
        jobs.detecting = 999999;
        await readyAnswer(c.id);
        await wait(300);
        assert.equal(starts().length, 3, 'd was not started during post-processing');
        assert.equal(fs.existsSync(path.join(ROOT, `rec-${d.id}`)), false);
        assert.equal((await get(`/api/recordings/${d.id}/thumbnails`)).status, 202, 'the next ask starts it');
        await readyAnswer(d.id);
    } finally { jobs.capturing = capturing; jobs.detecting = null; }
});

test('admission is checked again right before ffmpeg: a capture begun while the source was read stops the run', async () => {
    const capturing = jobs.capturing;
    let release;
    const held = new Promise((r) => { release = r; });
    let hold = true;
    thumbs._setVersion(async (p) => { if (hold) { hold = false; await held; } return thumbs._defaultVersion(p); });
    try {
        const r = makeRecording();
        assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
        await wait(150);
        assert.equal(hold, false, 'the run is reading its source');
        jobs.capturing = () => 1;
        release();
        await wait(400);
        assert.equal(starts().length, 0, 'no ffmpeg under the capture');
        assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 503);
        jobs.capturing = capturing;
        assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
        await readyAnswer(r.id);
    } finally { jobs.capturing = capturing; release(); }
});

test('a capture begun while the source was read refuses the run before it makes room: cached previews stay, no 10-minute failure', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    const capturing = jobs.capturing;
    let release;
    const held = new Promise((r) => { release = r; });
    let hold = true;
    try {
        const [a, b] = [makeRecording(), makeRecording()];
        madeFolder(a.id, 400 * 1024, Date.UTC(2020, 0, 1));
        madeFolder(b.id, 400 * 1024, Date.UTC(2021, 0, 1));
        process.env.PIGTV_THUMBS_MAX_MB = '1.5'; // 0.8 MB kept + a 1 MB estimate: room would be made by removing them
        thumbs._setVersion(async (p) => { if (hold) { hold = false; await held; } return thumbs._defaultVersion(p); });
        const r = makeRecording();
        assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
        await wait(150);
        assert.equal(hold, false, 'the run is reading its source');
        jobs.capturing = () => 1;
        release();
        await wait(400);
        assert.equal(fs.existsSync(path.join(ROOT, `rec-${a.id}`)), true, 'nothing removed for a run that does not start');
        assert.equal(fs.existsSync(path.join(ROOT, `rec-${b.id}`)), true);
        assert.equal(starts().length, 0);
        const asked = await get(`/api/recordings/${r.id}/thumbnails`);
        assert.equal(asked.status, 503, 'retryable, not the 10-minute failure');
        assert.equal(asked.body.status, 'busy');
    } finally { jobs.capturing = capturing; release(); }
});

test('an ask for a queued playback run makes it an asked-for one: post-processing beginning meanwhile does not drop it', async () => {
    try {
        setBehaviour({ delayMs: 800 });
        const [c, d] = [makeRecording(), makeRecording()];
        await get(`/api/recordings/${c.id}/thumbnails`);
        await until(() => starts().length === 1, 'c started');
        thumbs.kick(recordings.getById(d.id)); // automatic, queued behind c
        await wait(100);
        assert.equal((await get(`/api/recordings/${d.id}/thumbnails`)).status, 202, 'preparing: the client asked for it');
        jobs.detecting = 999999;
        await readyAnswer(c.id);
        await until(() => starts().length === 2, 'd started although post-processing runs', 3000);
        await readyAnswer(d.id);
    } finally { jobs.detecting = null; }
});

test('deleting a recording while its thumbnails are made kills the run and leaves no folder', async () => {
    const r = makeRecording();
    setBehaviour({ delayMs: 5000 });
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    await until(() => starts().length === 1, 'ffmpeg started');
    const t0 = Date.now();
    await engine.deleteRecording(r.id);
    assert.ok(Date.now() - t0 < 4000, 'ffmpeg was killed, not waited out');
    await wait(100);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false);
    assert.deepEqual(leftovers(), []);
    // A deletion of a recording that has thumbnails removes them too.
    const s = makeRecording();
    setBehaviour({});
    await get(`/api/recordings/${s.id}/thumbnails`);
    await readyAnswer(s.id);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${s.id}`)), true);
    await engine.deleteRecording(s.id);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${s.id}`)), false);
});

test('a run that does not end after SIGKILL frees the queue but keeps its partial until it exits; two such refuse new work', async () => {
    Object.assign(thumbs.tuning, { minTimeoutMs: 200, timeoutPerSec: 0, killGraceMs: 100 });
    const stuck = stuckSpawn({ exitAfterKillMs: 2500 });
    thumbs._setSpawn(stuck);
    const [a, b, c] = [makeRecording(), makeRecording(), makeRecording()];
    assert.equal((await get(`/api/recordings/${a.id}/thumbnails`)).status, 202);
    assert.equal((await get(`/api/recordings/${b.id}/thumbnails`)).status, 202, 'queued behind a');
    await until(() => stuck.procs.length === 2, 'b started while a\'s ffmpeg is still alive', 1500);
    assert.equal(stuck.procs[0].killed, true);
    assert.equal(stuck.procs[0].exited, false);
    const aPartial = () => leftovers().filter(n => n.startsWith(`rec-${a.id}.partial-`));
    assert.equal(aPartial().length, 1, 'its partial stays while its ffmpeg lives');
    await thumbs.sweep();
    assert.equal(aPartial().length, 1, 'and the sweep leaves it');
    await until(() => stuck.procs[1].killed, 'b timed out too');
    await wait(250); // past b's grace: two abandoned and alive
    const refused = await get(`/api/recordings/${c.id}/thumbnails`);
    assert.equal(refused.status, 503, 'at the cap of abandoned runs a new one is refused, not queued');
    assert.equal(refused.headers.get('retry-after'), '10');
    assert.equal(refused.body.status, 'busy');
    assert.equal(stuck.procs.length, 2);
    await until(() => stuck.procs.every(p => p.exited) && leftovers().length === 0, 'partials removed once the children ended', 6000);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${a.id}`)), false, 'never published');
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${b.id}`)), false);
    thumbs._setSpawn?.(null);
    assert.equal((await get(`/api/recordings/${c.id}/thumbnails`)).status, 202, 'room again');
    await readyAnswer(c.id);
});

test('ffprobe has a deadline too: a duration probe that hangs fails the run, and the queue goes on', async () => {
    Object.assign(thumbs.tuning, { probeTimeoutMs: 300 });
    media.setToolPaths({ ffprobePath: hang });
    const r = makeRecording({ durationSec: 0 });
    const s = makeRecording();
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    assert.equal((await get(`/api/recordings/${s.id}/thumbnails`)).status, 202);
    await until(async () => (await get(`/api/recordings/${r.id}/thumbnails`)).status === 500, 'the probe timed out', 5000);
    await readyAnswer(s.id, 5000);
});

test('a share that does not answer the stat is a 503 (Retry-After 10), not a remembered failure: the next ask tries again', async () => {
    const r = makeRecording();
    let answering = false;
    thumbs._setVersion(async (p) => {
        if (!answering) throw Object.assign(new Error('not responding'), { code: 'SHARE_UNRESPONSIVE' });
        return thumbs._defaultVersion(p);
    });
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const down = await until(async () => { const x = await get(`/api/recordings/${r.id}/thumbnails`); return x.status !== 202 && x; }, 'the run ended');
    assert.equal(down.status, 503);
    assert.equal(down.headers.get('retry-after'), '10');
    assert.equal(starts().length, 0);
    answering = true;
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202, 'tried again, not a 10-minute failure');
    await readyAnswer(r.id);
});

test('over PIGTV_THUMBS_MAX_MB room is made before a run; the newest is kept only when it fits', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    setBehaviour({ bytes: 200 * 1024 }); // 4 sheets: 800 KiB a recording; the estimate is 4 x 256 KiB
    const [a, b, c] = [makeRecording(), makeRecording(), makeRecording()];
    for (const r of [a, b]) { await get(`/api/recordings/${r.id}/thumbnails`); await readyAnswer(r.id); }
    const at = (r, t) => fs.utimesSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), new Date(t), new Date(t));
    at(a, Date.UTC(2020, 0, 1)); // b used more recently than a
    at(b, Date.UTC(2021, 0, 1));
    process.env.PIGTV_THUMBS_MAX_MB = '2';
    setBehaviour({ bytes: 200 * 1024, delayMs: 1500 });
    await get(`/api/recordings/${c.id}/thumbnails`);
    await until(() => starts().length === 3, 'c\'s ffmpeg started');
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${a.id}`)), false, 'room made before the run, least recently used first');
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${b.id}`)), true);
    await readyAnswer(c.id);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${c.id}`)), true);
    // A budget smaller than the newest alone: it is not kept either.
    process.env.PIGTV_THUMBS_MAX_MB = '0.1';
    at(c, Date.UTC(2019, 0, 1));
    await thumbs.enforceBudget({ keepId: c.id });
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${b.id}`)), false);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${c.id}`)), false, 'kept only when it fits');
    // An estimate larger than the whole budget: refused before ffmpeg starts.
    const d = makeRecording();
    await get(`/api/recordings/${d.id}/thumbnails`);
    await until(async () => (await get(`/api/recordings/${d.id}/thumbnails`)).status === 500, 'refused');
    assert.equal(starts().length, 3, 'd\'s ffmpeg never started');
});

test('a run whose output outgrows its estimate is stopped and publishes nothing', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    Object.assign(thumbs.tuning, { sheetMaxBytes: 2000, watchEveryMs: 50 });
    setBehaviour({ sheets: 4, bytes: 50 * 1000, holdMs: 6000 });
    const r = makeRecording();
    const t0 = Date.now();
    await get(`/api/recordings/${r.id}/thumbnails`);
    await until(async () => (await get(`/api/recordings/${r.id}/thumbnails`)).status === 500, 'stopped', 5000);
    assert.ok(Date.now() - t0 < 4000, 'stopped while it ran, not after');
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false);
    await until(() => leftovers().length === 0, 'partial removed');
});

test('at start the folders are brought down to the budget (not only orphans)', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    const [a, b, c] = [makeRecording(), makeRecording(), makeRecording()];
    madeFolder(a.id, 400 * 1024, Date.UTC(2020, 0, 1));
    madeFolder(b.id, 400 * 1024, Date.UTC(2021, 0, 1));
    madeFolder(c.id, 400 * 1024, Date.UTC(2022, 0, 1));
    process.env.PIGTV_THUMBS_MAX_MB = '1';
    await engine._reconcileJobsOnStartup();
    assert.deepEqual(fs.readdirSync(ROOT).sort(), [`rec-${b.id}`, `rec-${c.id}`].sort());
});

test('a folder that cannot be removed is not counted as room made: the next ones go instead', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    const [a, b, c] = [makeRecording(), makeRecording(), makeRecording()];
    const stuckDir = madeFolder(a.id, 400 * 1024, Date.UTC(2020, 0, 1));
    madeFolder(b.id, 400 * 1024, Date.UTC(2021, 0, 1));
    madeFolder(c.id, 400 * 1024, Date.UTC(2022, 0, 1));
    process.env.PIGTV_THUMBS_MAX_MB = '0.5';
    thumbs._setRemover((p) => { if (p === stuckDir) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); fs.rmSync(p, { recursive: true, force: true }); });
    const result = await thumbs.enforceBudget();
    assert.equal(result.removed, 2);
    assert.equal(result.fits, true);
    assert.deepEqual(fs.readdirSync(ROOT), [`rec-${a.id}`]);
});

test('the orphan sweep (at start and after each run) removes partials and folders of recordings gone or not completed', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    const kept = makeRecording();
    await get(`/api/recordings/${kept.id}/thumbnails`);
    await readyAnswer(kept.id);
    const recording = makeRecording({ completed: false });
    const made = (name) => { fs.mkdirSync(path.join(ROOT, name), { recursive: true }); fs.writeFileSync(path.join(ROOT, name, 'sheet-001.jpg'), 'x'); };
    made(`rec-${kept.id}.partial-deadbeef`);
    made('rec-987654');
    made(`rec-${recording.id}`);
    await engine._reconcileJobsOnStartup();
    assert.deepEqual(fs.readdirSync(ROOT).sort(), [`rec-${kept.id}`]);
    // And after a run.
    made('rec-987655.partial-0badf00d');
    const other = makeRecording();
    await get(`/api/recordings/${other.id}/thumbnails`);
    await readyAnswer(other.id);
    await until(() => !fs.existsSync(path.join(ROOT, 'rec-987655.partial-0badf00d')), 'swept after the run');
});

test('a failed run answers 500 (no path, no ffmpeg text), is remembered for 10 minutes, then a request tries again', async () => {
    const r = makeRecording();
    setBehaviour({ exitCode: 1 });
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const failed = await until(async () => { const x = await get(`/api/recordings/${r.id}/thumbnails`); return x.status === 500 && x; }, 'failed');
    assert.deepEqual(failed.body, { status: 'failed', error: 'The server could not make previews for this recording' });
    assert.deepEqual(leftovers(), []);
    clockOffset = 9 * 60 * 1000;
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 500, 'still remembered');
    assert.equal(starts().length, 1);
    clockOffset = 10 * 60 * 1000 + 1;
    setBehaviour({});
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202, 'tried again');
    await readyAnswer(r.id);
    assert.equal(starts().length, 2);
});

test('resolving playback starts the thumbnails after a delay, and never while a capture or post-processing runs', async () => {
    engine._nativeTools.codecs = async () => ({ video: 'h264', audio: 'aac' });
    engine._nativeTools.duration = async () => 3600;
    engine._nativeTools.ffmpeg = async (args) => { fs.writeFileSync(args[args.length - 1], 'remuxed'); return { code: 0, tail: [] }; };
    thumbs.tuning.autoDelayMs = 600;
    const r = makeRecording();
    assert.equal((await get(`/api/recordings/${r.id}/playback`)).status, 200);
    await wait(250);
    assert.equal(starts().length, 0, 'the first pictures of playback are not contended');
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'thumbnails made without being asked');
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 200);

    const capturing = jobs.capturing;
    try {
        jobs.capturing = () => 1;
        const s = makeRecording();
        assert.equal((await get(`/api/recordings/${s.id}/playback`)).status, 200);
        await wait(1000);
        assert.equal(starts().length, 1, 'not while a capture runs');
        const asked = await get(`/api/recordings/${s.id}/thumbnails`);
        assert.equal(asked.status, 503, 'an explicit ask waits for the capture too');
        assert.equal(asked.headers.get('retry-after'), '10');
        assert.equal(starts().length, 1);
    } finally { jobs.capturing = capturing; }

    try {
        jobs.detecting = 999999;
        const t = makeRecording();
        assert.equal((await get(`/api/recordings/${t.id}/playback`)).status, 200);
        await wait(1000);
        assert.equal(starts().length, 1, 'not automatically while post-processing runs');
        assert.equal((await get(`/api/recordings/${t.id}/thumbnails`)).status, 202, 'an explicit ask may');
        await readyAnswer(t.id);
    } finally { jobs.detecting = null; }
});

/** The 10x10 cells of a sheet that hold a picture (testsrc is bright; tile's padding is black). */
function populatedCells(file) {
    const raw = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(raw.status, 0);
    const W = 3200, cellW = 320, cellH = 180;
    let filled = 0;
    for (let cell = 0; cell < 100; cell++) {
        const x0 = (cell % 10) * cellW, y0 = Math.floor(cell / 10) * cellH;
        let sum = 0;
        for (let y = y0; y < y0 + cellH; y += 4) for (let x = x0; x < x0 + cellW; x += 4) sum += raw.stdout[y * W + x];
        if (sum / ((cellW / 4) * (cellH / 4)) > 40) filled++;
    }
    return filled;
}

/** A recording whose file ffmpeg makes from `input` (lavfi) with `encode`, its row's duration `durationSec`; made ready. */
async function realSheet(durationSec, {
    input = `testsrc=size=640x360:rate=25:duration=${durationSec}`, encode = ['-c:v', ...X264, '-g', '25', '-pix_fmt', 'yuv420p'],
    videoAfterAudioSec = 0, make = null
} = {}) {
    const r = makeRecording({ durationSec });
    if (make) make(r.file);
    else if (!videoAfterAudioSec) {
        const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', input, ...encode, '-f', 'mp4', r.file]);
        assert.equal(made.status, 0, String(made.stderr));
    } else {
        // Audio from 0, video from `videoAfterAudioSec` (as a broadcast capture often starts).
        const base = `${r.file}.base.mp4`;
        const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', input, '-f', 'lavfi', '-i', `sine=d=${durationSec + 0.2}`,
            '-map', '0:v', '-map', '1:a', ...encode, '-c:a', 'aac', '-f', 'mp4', base]);
        assert.equal(made.status, 0, String(made.stderr));
        const shifted = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-itsoffset', String(videoAfterAudioSec), '-i', base, '-i', base,
            '-map', '0:v', '-map', '1:a', '-c', 'copy', '-f', 'mp4', r.file]);
        assert.equal(shifted.status, 0, String(shifted.stderr));
        fs.unlinkSync(base);
        const starts = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'csv=p=0', r.file], { encoding: 'utf8' }).stdout;
        assert.match(starts, new RegExp(`video,${videoAfterAudioSec.toFixed(6)}`));
        assert.match(starts, /audio,0\.000000/);
    }
    media.setToolPaths({ ffmpegPath: 'ffmpeg' });
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const ready = await readyAnswer(r.id, 30000);
    const folder = path.join(ROOT, `rec-${r.id}`);
    const gen = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8')).gen;
    return { ready, folder, file: path.join(folder, `sheet-${gen}-001.jpg`) };
}

/** The colour of a 10x10 patch of a sheet centred at (x, y), as cellColours names them. */
function patchColour(file, x, y) {
    const raw = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', `crop=10:10:${x - 5}:${y - 5}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1024 * 1024 });
    assert.equal(raw.status, 0);
    const sum = [0, 0, 0];
    for (let i = 0; i < 100; i++) for (let c = 0; c < 3; c++) sum[c] += raw.stdout[i * 3 + c];
    const [r, g, b] = sum.map(v => v / 100);
    return r > 150 && g < 80 && b < 80 ? 'red' : g > 90 && r < 60 && b < 60 ? 'green' : b > 150 && r < 60 && g < 60 ? 'blue'
        : r < 30 && g < 30 && b < 30 ? 'black' : 'other';
}

/** Each cell's colour on a sheet: 'red', 'green', 'blue', 'black' (tile's padding) or 'other', from a patch at its centre. */
function cellColours(file) {
    const raw = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(raw.status, 0);
    const out = [];
    for (let cell = 0; cell < 100; cell++) {
        const cx = (cell % 10) * 320 + 160, cy = Math.floor(cell / 10) * 180 + 90;
        const sum = [0, 0, 0];
        let n = 0;
        for (let y = cy - 10; y < cy + 10; y++) for (let x = cx - 10; x < cx + 10; x++) {
            for (let c = 0; c < 3; c++) sum[c] += raw.stdout[(y * 3200 + x) * 3 + c];
            n++;
        }
        const [r, g, b] = sum.map(v => v / n);
        out.push(r > 150 && g < 80 && b < 80 ? 'red' : g > 90 && r < 60 && b < 60 ? 'green' : b > 150 && r < 60 && g < 60 ? 'blue'
            : r < 30 && g < 30 && b < 30 ? 'black' : 'other');
    }
    return out;
}

test('real ffmpeg: a 30 s clip gives one 10x10 sheet of 320x180 pictures, three of them used', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(30);
    assert.equal(ready.body.intervalSec, 10);
    assert.equal(ready.body.count, 3);
    assert.equal(ready.body.sheets.length, 1);
    const sheet = await get(ready.body.sheets[0]);
    assert.equal(sheet.status, 200);
    assert.equal(sheet.body[0], 0xff); assert.equal(sheet.body[1], 0xd8, 'a JPEG');
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' });
    assert.equal(probe.stdout.trim(), '3200,1800');
    assert.equal(populatedCells(file), 3);
});

test('real ffmpeg: a 14 s clip (not a multiple of the interval) advertises exactly the cells that hold a picture', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(14);
    assert.equal(ready.body.intervalSec, 10);
    assert.equal(ready.body.count, populatedCells(file));
    assert.equal(ready.body.count, 2, 'k = 0 and 1 (the slot at 20 s is past the clip)');
});

test('real ffmpeg: each cell is the last key frame at or before k * interval (key frames at 0, 9, 13, 22 s of 24.5 s)', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // Red from 0, green from 9, blue from 13; key frames only at 0, 9, 13 and 22 s; the clip ends at 24.5 s.
    const { ready, file } = await realSheet(24.5, {
        input: 'color=c=red:s=640x360:r=25:d=9[a];color=c=green:s=640x360:r=25:d=4[b];color=c=blue:s=640x360:r=25:d=11.5[c];[a][b][c]concat=n=3:v=1:a=0',
        encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '1000', '-keyint_min', '1000', '-sc_threshold', '0', '-force_key_frames', '0,9,13,22']
    });
    assert.equal(ready.body.intervalSec, 10);
    const colours = cellColours(file);
    // 0 s: the red at 0 (not the green at 9); 10 s: the green at 9 (not the blue at 13); 20 s: the blue at 13 (not 22).
    assert.deepEqual(colours.slice(0, ready.body.count), ['red', 'green', 'blue']);
    assert.ok(colours.slice(ready.body.count).every(c => c === 'black'), 'nothing past the count');
});

test('real ffmpeg: a file far longer than its stored duration still makes only the reserved sheets', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // The row says 30 s (one sheet reserved); the file runs 1100 s: 111 pictures, two sheets without the encoder's cap.
    thumbs.tuning.sheetMaxBytes = TUNING.sheetMaxBytes; // the real estimate: a real sheet
    const { ready, folder } = await realSheet(30, {
        input: 'testsrc=size=64x36:rate=1:duration=1100', encode: ['-c:v', ...X264, '-g', '10', '-pix_fmt', 'yuv420p']
    });
    assert.equal(ready.body.sheets.length, 1);
    assert.equal(ready.body.count, 100);
    assert.deepEqual(fs.readdirSync(folder).filter(n => n.startsWith('sheet-')).length, 1, 'no second sheet was ever written');
    assert.deepEqual(leftovers(), []);
});

test('real ffmpeg: video starting after the audio is anchored at time zero (multi-slot, coloured key frames)', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // As the at-or-before test, with the video 0.08 s after the audio: cell 0 is still the first picture, not 10 s's.
    const { ready, file } = await realSheet(24.5, {
        input: 'color=c=red:s=640x360:r=25:d=9[a];color=c=green:s=640x360:r=25:d=4[b];color=c=blue:s=640x360:r=25:d=11.5[c];[a][b][c]concat=n=3:v=1:a=0',
        encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '1000', '-keyint_min', '1000', '-sc_threshold', '0', '-force_key_frames', '0,9,13,22'],
        videoAfterAudioSec: 0.08
    });
    assert.equal(ready.body.count, 3);
    assert.deepEqual(cellColours(file).slice(0, 4), ['red', 'green', 'blue', 'black']);
});

test('real ffmpeg: a short clip whose video starts after the audio still has its one picture', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(8, {
        input: 'color=c=red:s=640x360:r=25:d=8', encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '25'], videoAfterAudioSec: 0.08
    });
    assert.equal(ready.body.count, 1);
    assert.deepEqual(cellColours(file).slice(0, 2), ['red', 'black']);
});

/** 24 s of red at 640x360, then 24 s of blue at 1280x720 (a 4:3 one at 640x480 in 4:4:4 for the TS), as `container`. */
function resolutionChange(file, container, { anamorphic = false } = {}) {
    const tmp = fs.mkdtempSync(path.join(sandbox, 'rc-'));
    const part = (name, colour, size, pixFmt, sar = '1') => {
        const out = path.join(tmp, name);
        const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${colour}:s=${size}:r=25:d=24,setsar=${sar}`,
            '-c:v', ...X264, '-pix_fmt', pixFmt, '-g', '25', '-f', 'mpegts', out]);
        assert.equal(made.status, 0, String(made.stderr));
        return out;
    };
    const second = anamorphic ? part('b.ts', 'blue', '720x576', 'yuv420p', '64/45')
        : container === 'mpegts' ? part('b.ts', 'blue', '640x480', 'yuv444p') : part('b.ts', 'blue', '1280x720', 'yuv420p');
    const list = path.join(tmp, 'list.txt');
    fs.writeFileSync(list, `file '${part('a.ts', 'red', '640x360', 'yuv420p')}'\nfile '${second}'\n`);
    const joined = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-f', container, file]);
    assert.equal(joined.status, 0, String(joined.stderr));
    fs.rmSync(tmp, { recursive: true, force: true });
}

for (const container of ['mpegts', 'mp4']) {
    test(`real ffmpeg: a resolution change mid-recording (${container}) keeps one sampler and one sheet: 0-20 s red, 30-40 s blue`, { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
        const { ready, file } = await realSheet(48, { make: (f) => resolutionChange(f, container) });
        assert.equal(ready.body.intervalSec, 10);
        assert.equal(ready.body.count, 5, 'slots 0, 10, 20, 30 and 40 s, once each');
        assert.equal(ready.body.sheets.length, 1);
        assert.deepEqual(cellColours(file).slice(0, 6), ['red', 'red', 'red', 'blue', 'blue', 'black']);
        if (container === 'mpegts') {
            // The 4:3 half is fitted at 240x180 and centred: 40 px of black on each side of cells 3 and 4 (pad
            // evaluated per frame; once, it kept the 16:9 geometry and left the picture against the left edge).
            for (const cell of [3, 4]) {
                const x0 = cell * 320;
                assert.equal(patchColour(file, x0 + 15, 90), 'black', `cell ${cell}: black on the left`);
                assert.equal(patchColour(file, x0 + 305, 90), 'black', `cell ${cell}: black on the right`);
                assert.equal(patchColour(file, x0 + 60, 90), 'blue', `cell ${cell}: the picture starts after the left band`);
            }
        }
    });
}

/** Blue at `x0 + 15` and `x0 + 305` of a cell row's middle: the picture fills the 16:9 cell, no side bars. */
function fillsCell(file, cell) {
    const x0 = (cell % 10) * 320, y = Math.floor(cell / 10) * 180 + 90;
    assert.equal(patchColour(file, x0 + 15, y), 'blue', `cell ${cell}: no bar on the left`);
    assert.equal(patchColour(file, x0 + 305, y), 'blue', `cell ${cell}: no bar on the right`);
}

// Not yet: the ffmpeg command line gives every decoded frame its stream's aspect (the first SPS's), so a switch to
// anamorphic mid-file still arrives at the filters as square pixels (with filter rebuilding on or off). Kept as a todo.
test('real ffmpeg: a switch to anamorphic SD (720x576, SAR 64:45: 16:9 on screen) fills the 16:9 cells, slots intact', {
    skip: !hasFfmpeg && 'no ffmpeg', todo: 'ffmpeg CLI overrides a frame\'s aspect with its stream\'s (#378)'
}, async () => {
    const { ready, file } = await realSheet(48, { make: (f) => resolutionChange(f, 'mpegts', { anamorphic: true }) });
    assert.equal(ready.body.count, 5, 'slots 0, 10, 20, 30 and 40 s, once each');
    assert.deepEqual(cellColours(file).slice(0, 6), ['red', 'red', 'red', 'blue', 'blue', 'black']);
    for (const cell of [3, 4]) fillsCell(file, cell);
});

test('real ffmpeg: a recording anamorphic throughout (720x576, SAR 64:45) fills the 16:9 cells', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(24, {
        input: 'color=c=blue:s=720x576:r=25:d=24,setsar=64/45', encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '25']
    });
    assert.equal(ready.body.count, 3);
    for (const cell of [0, 1, 2]) fillsCell(file, cell);
});

test('real ffmpeg: an outlandish pixel aspect (SAR 65535:128) still makes a fitted picture, never a huge frame', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // On Linux, ffmpeg runs under a 1 GB address-space limit: enough for the fit into the cell (it needs about 600 MB of
    // address space here), not for a 368,634x576 intermediate frame.
    let tool = 'ffmpeg';
    if (process.platform === 'linux') {
        tool = path.join(sandbox, 'ffmpeg-1gb');
        fs.writeFileSync(tool, '#!/bin/sh\nulimit -v 1000000\nexec ffmpeg "$@"\n');
        fs.chmodSync(tool, 0o755);
    }
    const make = (file) => {
        const plain = `${file}.plain.ts`;
        const a = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=720x576:r=25:d=24',
            '-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '25', '-f', 'mpegts', plain]);
        assert.equal(a.status, 0, String(a.stderr));
        const b = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', plain, '-c', 'copy', '-bsf:v', 'h264_metadata=sample_aspect_ratio=65535/128', '-f', 'mpegts', file]);
        assert.equal(b.status, 0, String(b.stderr));
        fs.unlinkSync(plain);
        const sar = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=sample_aspect_ratio', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout;
        assert.match(sar, /65535:128/);
        media.setToolPaths({ ffmpegPath: tool });
    };
    const r = makeRecording({ durationSec: 24 });
    make(r.file);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const ready = await readyAnswer(r.id, 30000);
    assert.equal(ready.body.count, 3);
    const gen = JSON.parse(fs.readFileSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), 'utf8')).gen;
    // An aspect outside 1/4..4 is taken as square: 720x576 fitted at 225x180 and centred, bars at the sides.
    const sheet = path.join(ROOT, `rec-${r.id}`, `sheet-${gen}-001.jpg`);
    assert.equal(patchColour(sheet, 15, 90), 'black');
    assert.equal(patchColour(sheet, 160, 90), 'blue');
});

for (const [label, sar] of [['narrow', '64/65535'], ['wide', '65535/128']]) {
    test(`real ffmpeg: a 1920x1080 file claiming a ${label} pixel aspect (SAR ${sar}) still publishes a sheet`, { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
        // Such an aspect would fit one side to 0 px (pad then fails and the run makes nothing): outside 1/4..4 it is
        // taken as square pixels.
        const make = (file) => {
            const plain = `${file}.plain.ts`;
            const a = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=1920x1080:r=2:d=24',
                '-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '2', '-f', 'mpegts', plain]);
            assert.equal(a.status, 0, String(a.stderr));
            const b = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', plain, '-c', 'copy', '-bsf:v', `h264_metadata=sample_aspect_ratio=${sar}`, '-f', 'mpegts', file]);
            assert.equal(b.status, 0, String(b.stderr));
            fs.unlinkSync(plain);
            assert.match(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=sample_aspect_ratio', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout, new RegExp(sar.replace('/', ':')));
        };
        const { ready, file } = await realSheet(24, { make });
        assert.equal(ready.body.count, 3);
        for (const cell of [0, 1, 2]) fillsCell(file, cell); // 16:9 square pixels: the whole cell
    });
}

test('real ffmpeg: a very wide coded size at an in-range aspect (32768x182 HEVC, SAR 4:1) still publishes a sheet', { skip: !hasX265 && 'no ffmpeg with libx265' }, async () => {
    // Its fit is 320 x 0.44 px: the fitted sides are worked out from the display aspect and never below 2 px.
    // Made without blocking the event loop (a few seconds of encoding would outlast the server's keep-alive).
    const fixture = path.join(sandbox, 'wide-hevc.ts');
    const code = await new Promise((resolve) => {
        const p = require('node:child_process').spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=32768x182:r=2:d=24,setsar=4/1',
            '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error:keyint=2:pools=1:frame-threads=1', '-pix_fmt', 'yuv420p', '-f', 'mpegts', fixture], { stdio: 'ignore' });
        p.on('close', resolve);
    });
    assert.equal(code, 0);
    const { ready } = await realSheet(24, { make: (file) => fs.renameSync(fixture, file) });
    assert.equal(ready.body.count, 3);
    assert.equal(ready.body.sheets.length, 1);
});

// #378 (Mark): previews are made when a recording completes, not on first play; recordings from before this build keep
// the first-play start as their fallback.
test('a recording that completes gets its previews queued by the scheduler tick, without being played', async () => {
    // Earlier tests' start-up reconciles queued old recordings for preparation; the tick would prepare them first.
    sqlite.getDb().prepare("UPDATE recordings SET native_status = NULL WHERE native_status IN ('pending', 'preparing')").run();
    const r = makeRecording({ completed: false });
    await engine.tick();
    assert.equal(starts().length, 0, 'nothing while it records');
    recordings.finish(r.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 9, duration_sec: 3600 });
    await engine.tick();
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made after completion, unasked');
    assert.equal(starts().length, 1);
    await engine.tick();
    await wait(200);
    assert.equal(starts().length, 1, 'once: a later tick does not make them again');
});

test('a recording still capturing: its playback and manifest neither wait for nor start a run', async () => {
    thumbs.tuning.autoDelayMs = 0;
    const r = makeRecording({ completed: false });
    const t0 = Date.now();
    const manifest = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(manifest.status, 409);
    await get(`/api/recordings/${r.id}/playback`);
    assert.ok(Date.now() - t0 < 2000, 'answered at once');
    thumbs.processCompleted();
    await wait(300);
    assert.equal(starts().length, 0);
});

test('a recording completed before this build has no completion run; its first play still starts one', async () => {
    const r = makeRecording(); // completed without this server run seeing it capture
    thumbs.processCompleted();
    await wait(300);
    assert.equal(starts().length, 0, 'no bulk backfill');
    thumbs.tuning.autoDelayMs = 0;
    engine._nativeTools.codecs = async () => ({ video: 'h264', audio: 'aac' });
    engine._nativeTools.duration = async () => 3600;
    engine._nativeTools.ffmpeg = async (args) => { fs.writeFileSync(args[args.length - 1], 'remuxed'); return { code: 0, tail: [] }; };
    assert.equal((await get(`/api/recordings/${r.id}/playback`)).status, 200);
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made on first play');
});

test('a recording completing while post-processing runs (its own or any) gets its run once that ends', async () => {
    const r = makeRecording({ completed: false });
    thumbs.processCompleted(); // seen capturing
    recordings.finish(r.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 9, duration_sec: 3600 });
    const db = sqlite.getDb();
    try {
        db.prepare("UPDATE recordings SET native_status = 'preparing' WHERE id = ?").run(r.id);
        thumbs.processCompleted();
        await wait(300);
        assert.equal(starts().length, 0, 'not before its own preparation');
        db.prepare("UPDATE recordings SET native_status = NULL WHERE id = ?").run(r.id);
        jobs.detecting = 999999;
        thumbs.processCompleted();
        await wait(300);
        assert.equal(starts().length, 0, 'not while any post-processing runs');
        jobs.detecting = null;
        thumbs.processCompleted();
        await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made once post-processing ended');
        assert.equal(starts().length, 1);
    } finally { jobs.detecting = null; }
});

/** A recording a tick saw capturing, now completed: wanted for a completion run. */
async function wantedRecording() {
    const r = makeRecording({ completed: false });
    await thumbs.processCompleted();
    recordings.finish(r.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 9, duration_sec: 3600 });
    return r;
}

test('completion runs: a refusal or a share that does not answer spends no try; only an admitted run that fails does', async () => {
    thumbs.tuning.maxAutoTries = 1;
    const realCapturing = jobs.capturing;
    let call = 0;
    thumbs._setVersion(async () => {
        call++;
        if (call === 1) { jobs.capturing = () => 1; return 'v1'; }  // a capture begins while the source is read: refused
        if (call === 2) throw Object.assign(new Error('x'), { code: 'SHARE_UNRESPONSIVE' });
        return 'v1';
    });
    try {
        const r = await wantedRecording();
        assert.equal(await thumbs.processCompleted(), r.id);
        await until(() => call === 1, 'refused');
        await wait(100);
        jobs.capturing = realCapturing;
        assert.equal(await thumbs.processCompleted(), r.id, 'still wanted: a refusal spent nothing');
        await until(() => call === 2, 'the share did not answer');
        await wait(100);
        assert.equal(await thumbs.processCompleted(), null, 'not straight away after the share did not answer');
        clockOffset += thumbs.tuning.shareRetryMs + 1000;
        setBehaviour({ exitCode: 1 });
        assert.equal(await thumbs.processCompleted(), r.id, 'tried again after its retry time');
        await until(() => starts().length === 1, 'ffmpeg ran');
        await wait(200);
        clockOffset += 11 * 60 * 1000;
        assert.equal(await thumbs.processCompleted(), null, 'its one admitted try is spent');
        assert.equal(starts().length, 1);
    } finally { jobs.capturing = realCapturing; }
});

test('completion runs: a tick looks at a bounded number of wanted recordings, waiting ones last', async () => {
    const waiting = [];
    for (let i = 0; i < thumbs.tuning.autoScanMax + 2; i++) {
        const r = await wantedRecording();
        sqlite.getDb().prepare("UPDATE recordings SET native_status = 'preparing' WHERE id = ?").run(r.id);
        waiting.push(r);
    }
    const ready = await wantedRecording();
    assert.equal(await thumbs.processCompleted(), null, 'only the first few are looked at in one tick');
    assert.equal(await thumbs.processCompleted(), ready.id, 'the next tick reaches the rest');
    await until(() => fs.existsSync(path.join(ROOT, `rec-${ready.id}`, 'manifest.json')), 'made');
    for (const r of waiting) sqlite.getDb().prepare("UPDATE recordings SET native_status = NULL WHERE id = ?").run(r.id);
});

test('completion runs: a minute after the recording ended, never beside a recording in progress or a schedule due soon', async () => {
    thumbs.tuning.settleMs = TUNING.settleMs;
    const { scheduled } = load('db/recordingsDb.mts');
    const r = await wantedRecording();
    assert.equal(await thumbs.processCompleted(), null, 'not straight after it ended');
    sqlite.getDb().prepare('UPDATE recordings SET ended_at = ? WHERE id = ?').run(Date.now() - TUNING.settleMs - 1000, r.id);
    const other = makeRecording({ completed: false });
    await thumbs.processCompleted(); // seen capturing
    assert.equal(await thumbs.processCompleted(), null, 'not while another recording is in progress');
    sqlite.getDb().prepare("UPDATE recordings SET status = 'failed' WHERE id = ?").run(other.id);
    const now = Date.now();
    const s = scheduled.create({ title: 'Soon', description: null, source_id: 1, channel_item_id: 'pos_1', channel_stable_id: null,
        channel_name: 'ABC', channel_logo: null, program_start: now + 2 * 60 * 1000, program_end: now + 60 * 60 * 1000,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    try {
        assert.equal(await thumbs.processCompleted(), null, 'not with a schedule due in 2 minutes');
    } finally { scheduled.setStatus(s.id, 'cancelled'); }
    assert.equal(await thumbs.processCompleted(), r.id, 'then it starts');
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made');
});

// Codex round 2: a completion run gives way to the foreground at once, and never restarts while playback is recent.
const childProcess = require('node:child_process');
function trackSpawns() {
    const procs = [];
    thumbs._setSpawn((cmd, args, opts) => { const p = childProcess.spawn(cmd, args, opts); procs.push(p); return p; });
    return procs;
}
const ended = (p) => p.exitCode !== null || p.signalCode !== null;

test('completion runs: any playback request kills a running completion ffmpeg at once, answers within budget, costs no try', async () => {
    thumbs.tuning.maxAutoTries = 1;
    thumbs.tuning.quietMs = 60 * 1000;
    thumbs.tuning.autoDelayMs = 60 * 60 * 1000; // the run /playback starts (the first-play fallback) is not this test's
    const procs = trackSpawns();
    const healthy = makeRecording();
    const routes = [
        ['stream (range)', `/api/recordings/${healthy.id}/stream`, { Range: 'bytes=0-3' }],
        ['playback', `/api/recordings/${healthy.id}/playback`, {}],
        ['watch (play while recording)', `/api/recordings/${healthy.id}/watch`, {}],
        ['a watch segment', `/api/recordings/${healthy.id}/live/e1/v000000.m4s?token=${token}`, {}],
        ['media.mp4', `/api/recordings/${healthy.id}/media.mp4`, { Range: 'bytes=0-3' }]
    ];
    const r = await wantedRecording();
    for (const [label, route, headers] of routes) {
        setBehaviour({ delayMs: 20000 }); // ffmpeg busy reading
        clockOffset += 61 * 1000; // past the quiet period of the request before
        assert.equal(await until(async () => (await thumbs.processCompleted()) === r.id && 1, `${label}: the run starts`, 3000), 1);
        await until(() => procs.length && !ended(procs[procs.length - 1]) && starts().length > 0, `${label}: its ffmpeg runs`, 3000);
        const ff = procs[procs.length - 1];
        const t0 = Date.now();
        const res = await fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${token}`, ...headers } });
        await res.arrayBuffer();
        assert.ok(Date.now() - t0 < 1500, `${label}: answered in ${Date.now() - t0} ms`);
        await until(() => ended(ff), `${label}: its ffmpeg killed`, 1000);
        assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false, `${label}: nothing published`);
        await until(() => leftovers().length === 0, `${label}: its partial removed`, 2000);
        assert.equal(await thumbs.processCompleted(), null, `${label}: not again while playback is recent`);
        try { fs.unlinkSync(startsFile); } catch { /* none */ }
    }
    setBehaviour({});
    clockOffset += 61 * 1000;
    await until(async () => (await thumbs.processCompleted()) === r.id, 'still wanted, its one try unspent (not a failure)', 3000);
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made once playback is quiet');
});

test('completion runs: admission is checked again after the source is read: a schedule due meanwhile starts no ffmpeg', async () => {
    const { scheduled } = load('db/recordingsDb.mts');
    let s = null;
    thumbs._setVersion(async () => {
        const now = Date.now();
        s = scheduled.create({ title: 'Due', description: null, source_id: 1, channel_item_id: 'pos_1', channel_stable_id: null,
            channel_name: 'ABC', channel_logo: null, program_start: now + 2 * 60 * 1000, program_end: now + 60 * 60 * 1000,
            pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
        return 'v1';
    });
    try {
        const r = await wantedRecording();
        assert.equal(await thumbs.processCompleted(), r.id);
        await until(() => s, 'the source read');
        await wait(400);
        assert.equal(starts().length, 0, 'no ffmpeg with a schedule due');
        scheduled.setStatus(s.id, 'cancelled');
        thumbs._setVersion(async () => 'v1');
        await until(async () => (await thumbs.processCompleted()) === r.id, 'still wanted');
        await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made once nothing is due');
    } finally { if (s) scheduled.setStatus(s.id, 'cancelled'); }
});

test('completion runs: the first byte-range request (which makes the file read-only) leaves the previews and their URLs valid', async () => {
    const r = await wantedRecording();
    fs.chmodSync(r.file, 0o644); // written as a capture leaves it
    assert.equal(await thumbs.processCompleted(), r.id);
    const ready = await readyAnswer(r.id);
    const sheet = ready.body.sheets[0];
    assert.equal((await get(sheet)).status, 200);
    const res = await fetch(`${base}/api/recordings/${r.id}/stream`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-3' } });
    await res.arrayBuffer();
    assert.equal(res.status, 206);
    assert.equal(fs.statSync(r.file).mode & 0o222, 0, 'read-only now');
    const after = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(after.status, 200, 'still ready');
    assert.deepEqual(after.body.sheets, ready.body.sheets, 'the same URLs');
    assert.equal((await get(sheet)).status, 200, 'the original sheet URL still serves');
});

// Codex fix check of round 2.
test('completion runs: playback during the last budget pass stops the eviction and the publication; still wanted', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    thumbs.tuning.quietMs = 60 * 1000;
    thumbs.tuning.sheetMaxBytes = 512 * 1024;           // estimate: 4 sheets, 2 MB
    process.env.PIGTV_THUMBS_MAX_MB = '3.5';
    thumbs._setVersion(async () => 'v1');
    const [x, y, z, w] = [makeRecording(), makeRecording(), makeRecording(), makeRecording()];
    const X = madeFolder(x.id, 600 * 1024, Date.UTC(2020, 0, 1));
    const Y = madeFolder(y.id, 600 * 1024, Date.UTC(2021, 0, 1));
    let removedX = false;
    thumbs._setRemover((p) => {
        if (p === X) { removedX = true; thumbs.foreground(); } // a viewer presses Play while the pass evicts
        fs.rmSync(p, { recursive: true, force: true });
    });
    setBehaviour({ sheets: 4, bytes: 450 * 1024, delayMs: 500 });
    const r = await wantedRecording();
    assert.equal(await thumbs.processCompleted(), r.id);
    await until(() => starts().length === 1, 'its ffmpeg runs');
    // Two more folders while it runs: its result then needs two removed to fit.
    madeFolder(z.id, 600 * 1024, Date.UTC(2022, 0, 1));
    madeFolder(w.id, 600 * 1024, Date.UTC(2022, 6, 1));
    await until(() => removedX, 'the last pass began removing');
    await wait(500);
    assert.ok(fs.existsSync(Y), 'nothing more removed once playback began');
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false, 'not published');
    assert.equal(leftovers().length, 0, 'its partial discarded');
    assert.equal(await thumbs.processCompleted(), null, 'not again while playback is recent');
    clockOffset += 61 * 1000;
    setBehaviour({ sheets: 1, bytes: 1000 });
    await until(async () => (await thumbs.processCompleted()) === r.id, 'still wanted, no try spent', 3000);
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made later');
});

test('source checks: a file whose child has not exited gets no second child (asks and runs); another file still gets a slot', async () => {
    const stalled = makeRecording(), healthy = makeRecording();
    for (const r of [stalled, healthy]) {
        await get(`/api/recordings/${r.id}/thumbnails`);
        await readyAnswer(r.id);
    }
    thumbs.tuning.statTimeoutMs = 150;
    thumbs.tuning.killGraceMs = 150;
    const forStalled = [];
    let spawnedOther = 0;
    thumbs._setStatSpawn((cmd, args, opts) => {
        if (args[3] !== stalled.file) { spawnedOther++; return childProcess.spawn(cmd, args, opts); }
        // A child stuck in the kernel: it never closes, SIGKILL or not, until the test lets it.
        const p = new EventEmitter();
        p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 424242;
        p.kill = () => true;
        forStalled.push(p);
        return p;
    });
    try {
        for (let i = 0; i < 6; i++) {
            const a = await get(`/api/recordings/${stalled.id}/thumbnails`);
            assert.equal(a.status, 503, `ask ${i + 1}`);
        }
        await assert.rejects(thumbs.ensure(stalled.id), (e) => e.busy === true, 'an asked-for run: busy, no child');
        assert.equal(forStalled.length, 1, 'one child for that file, however often it is asked');
        assert.equal((await get(`/api/recordings/${healthy.id}/thumbnails`)).status, 200, 'another file still gets a slot');
        assert.ok(spawnedOther >= 1);
    } finally {
        for (const p of forStalled) p.emit('close', null);
        thumbs._setStatSpawn(null);
    }
    await wait(50);
    assert.equal((await get(`/api/recordings/${stalled.id}/thumbnails`)).status, 200, 'once it closed, the file is checked again');
});

test('completion runs: a source that cannot be made read-only is not snapshotted; after playback protects it, valid previews', async () => {
    const preload = path.join(sandbox, 'no-chmod.js');
    fs.writeFileSync(preload, "require('fs').chmodSync = () => {};\n"); // a share that refuses the change of mode
    let refuse = true;
    thumbs._setStatSpawn((cmd, args, opts) => childProcess.spawn(cmd, refuse ? ['-r', preload, ...args] : args, opts));
    try {
        const r = await wantedRecording();
        fs.chmodSync(r.file, 0o644);
        assert.equal(await thumbs.processCompleted(), r.id);
        await wait(800);
        assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false, 'no snapshot of a file still writable');
        assert.equal(starts().length, 0, 'no ffmpeg');
        refuse = false;
        const res = await fetch(`${base}/api/recordings/${r.id}/stream`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-3' } });
        await res.arrayBuffer();
        assert.equal(fs.statSync(r.file).mode & 0o222, 0, 'playback made it read-only');
        clockOffset += thumbs.tuning.quietMs + 1000;
        await until(async () => (await thumbs.processCompleted()) === r.id, 'still wanted, no try spent', 3000);
        const ready = await readyAnswer(r.id);
        const res2 = await fetch(`${base}/api/recordings/${r.id}/stream`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-3' } });
        await res2.arrayBuffer();
        const after = await get(`/api/recordings/${r.id}/thumbnails`);
        assert.equal(after.status, 200);
        assert.deepEqual(after.body.sheets, ready.body.sheets, 'not stale');
        assert.equal((await get(ready.body.sheets[0])).status, 200);
    } finally { thumbs._setStatSpawn(null); }
});

// Codex fix check of 8622d668.
/** A source-check spawn whose children for `files` never close (stuck in the kernel) until released. */
function stallChecks(files) {
    const stuck = [];
    thumbs._setStatSpawn((cmd, args, opts) => {
        if (!files.includes(args[3])) return childProcess.spawn(cmd, args, opts);
        const p = new EventEmitter();
        p.stdout = new EventEmitter(); p.stderr = new EventEmitter(); p.pid = 434343;
        p.kill = () => true;
        stuck.push(p);
        return p;
    });
    return { stuck, release: () => { for (const p of stuck) p.emit('close', null); thumbs._setStatSpawn(null); } };
}

test('completion runs: playback during a final budget pass that cannot fit is not a remembered failure and spends no try', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    thumbs.tuning.quietMs = 60 * 1000;
    thumbs.tuning.maxAutoTries = 1;
    thumbs.tuning.sheetMaxBytes = 512 * 1024;
    process.env.PIGTV_THUMBS_MAX_MB = '3.5';
    thumbs._setVersion(async () => 'v1');
    const x = makeRecording();
    const X = path.join(ROOT, `rec-${x.id}`);
    let tried = false;
    thumbs._setRemover((p) => {
        if (p !== X) return fs.rmSync(p, { recursive: true, force: true });
        tried = true; thumbs.foreground(); throw Object.assign(new Error('busy'), { code: 'EBUSY' }); // fails, as playback begins
    });
    setBehaviour({ sheets: 4, bytes: 450 * 1024, delayMs: 2500 }); // ffmpeg outlasts a loaded runner's late test step: the folder must exist before the final budget pass
    const r = await wantedRecording();
    assert.equal(await thumbs.processCompleted(), r.id);
    await until(() => starts().length === 1, 'its ffmpeg runs');
    madeFolder(x.id, 2000 * 1024, Date.UTC(2020, 0, 1)); // now the result fits only if this goes, and it cannot
    await until(() => tried, 'the last pass tried a removal');
    await wait(400);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false, 'not published');
    thumbs._setRemover(null);
    clockOffset += 61 * 1000;
    setBehaviour({ sheets: 1, bytes: 1000 });
    await until(async () => (await thumbs.processCompleted()) === r.id, 'no failure remembered, its one try unspent', 3000);
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'made');
});

test('a recording with nothing made whose first source check is stalled answers 503 busy, not 202 forever', async () => {
    thumbs.tuning.statTimeoutMs = 150;
    thumbs.tuning.killGraceMs = 150;
    const r = makeRecording();
    const stall = stallChecks([r.file]);
    try {
        assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202, 'the first ask starts it');
        await wait(600); // its check timed out and was abandoned, still alive
        const answers = [];
        for (let i = 0; i < 4; i++) { answers.push(await get(`/api/recordings/${r.id}/thumbnails`)); await wait(50); }
        const last = answers.slice(1);
        for (const a of last) {
            assert.equal(a.status, 503);
            assert.equal(a.headers.get('retry-after'), '10');
            assert.equal(a.body.status, 'busy');
        }
        assert.equal(stall.stuck.length, 1, 'no second check of that file');
    } finally { stall.release(); }
});

test('stalled source checks on two other files do not block a healthy recording\'s run', async () => {
    thumbs.tuning.statTimeoutMs = 150;
    thumbs.tuning.killGraceMs = 150;
    const [a, b, ok] = [makeRecording(), makeRecording(), makeRecording()];
    const stall = stallChecks([a.file, b.file]);
    try {
        for (const r of [a, b]) await get(`/api/recordings/${r.id}/thumbnails`);
        await wait(800); // both abandoned, never exited
        assert.equal(stall.stuck.length, 2);
        assert.equal((await get(`/api/recordings/${ok.id}/thumbnails`)).status, 202, 'not refused as stuck');
        await readyAnswer(ok.id);
    } finally { stall.release(); }
});

test('the snapshot\'s version is that of the stat that showed it read-only: a writable replacement in between is not snapshotted', async () => {
    const r = await wantedRecording();
    fs.chmodSync(r.file, 0o644);
    const preload = path.join(sandbox, 'swap-after-protect.js');
    // After protect has made the file read-only and checked it (its two stats), a writable file replaces it.
    fs.writeFileSync(preload, `const fs = require('fs'); const f = process.argv[2]; const stat = fs.statSync; let n = 0, done = false;
fs.statSync = function (...a) { const r = stat.apply(fs, a); if (!done && a[0] === f && ++n === 2) { done = true; fs.writeFileSync(f + '.swap', 'replaced'); fs.chmodSync(f + '.swap', 0o644); fs.renameSync(f + '.swap', f); } return r; };
`);
    thumbs._setStatSpawn((cmd, args, opts) => childProcess.spawn(cmd, ['-r', preload, ...args], opts));
    try {
        assert.equal(await thumbs.processCompleted(), r.id);
        await wait(800);
        assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false, 'nothing published from the writable replacement');
        assert.equal(starts().length, 0, 'no ffmpeg');
    } finally { thumbs._setStatSpawn(null); }
});

// Codex fix check of 5432fa4d: a source the protected snapshot cannot confirm (missing for a moment, EACCES) is
// retryable, as an unsuccessful protect is; it was remembered as "file missing" for ten minutes.
test('completion runs: a source missing during the read-only check is retried, not remembered as a failure', async () => {
    const preload = path.join(sandbox, 'stat-missing.js');
    fs.writeFileSync(preload, "const fs=require('fs');const s=fs.statSync;fs.statSync=function(f,...a){if(f===process.argv[2]){const e=new Error('gone');e.code='ENOENT';throw e}return s.call(fs,f,...a)};\n");
    let missing = true;
    thumbs._setStatSpawn((cmd, args, opts) => childProcess.spawn(cmd, missing ? ['-r', preload, ...args] : args, opts));
    try {
        const r = await wantedRecording();
        assert.equal(await thumbs.processCompleted(), r.id);
        await wait(800);
        assert.equal(starts().length, 0, 'no ffmpeg while the source cannot be confirmed');
        // Codex fix check of ab69db8d: it backs off, so it does not take the next tick's run from other recordings.
        assert.notEqual(await thumbs.processCompleted(), r.id, 'backed off');
        const cold = await get(`/api/recordings/${r.id}/thumbnails`);
        assert.notEqual(cold.body && cold.body.status, 'failed', 'not a remembered failure');
        missing = false;
        clockOffset += thumbs.tuning.quietMs + 1000;
        await until(async () => (await thumbs.processCompleted()) === r.id, 'still wanted, no try spent', 3000);
        await readyAnswer(r.id);
    } finally { thumbs._setStatSpawn(null); }
});
