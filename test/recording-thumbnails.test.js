const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const express = require('express');

// #378: thumbnail strips (sprite sheets) of a finished recording, for the Apple TV's scrubbing preview. The real
// recordings router over a real database in a sandbox copy of the server (its data/ folder is the sandbox's), with
// ffmpeg stood in for by a script that writes sheet files (one test uses the real ffmpeg when there is one).
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-thumbs-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
delete process.env.PIGTV_THUMBS_MAX_MB;

const load = p => require(path.join(sandbox, 'server', p));
const engine = load('services/recordingEngine');
const media = load('services/recordingMedia');
const thumbs = load('services/recordingThumbs');
const auth = load('auth');
const db = load('db');
const sqlite = load('db/sqlite');
const { recordings, initSchema } = load('db/recordingsDb');
initSchema();

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const dir = path.join(sandbox, 'recordings');
fs.mkdirSync(dir, { recursive: true });
const ROOT = path.join(sandbox, 'data', 'recording-thumbs');

// The fake ffmpeg: writes `sheets` sheet files of `bytes` bytes each into the folder of its output pattern after
// `delayMs`, then exits with `exitCode`. Every start is logged.
const behaviourFile = path.join(sandbox, 'thumbs-behaviour.json');
const startsFile = path.join(sandbox, 'thumbs-starts.log');
const fake = path.join(sandbox, 'ffmpeg-thumbs-fake');
fs.writeFileSync(fake, `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(startsFile)}, JSON.stringify(args) + '\\n');
const b = JSON.parse(fs.readFileSync(${JSON.stringify(behaviourFile)}, 'utf8'));
const out = args[args.length - 1];
setTimeout(() => {
  if (b.exitCode) { process.stderr.write('Error opening ' + args[args.indexOf('-i') + 1] + '\\n'); process.exit(b.exitCode); }
  for (let i = 1; i <= b.sheets; i++) fs.writeFileSync(out.replace('%03d', String(i).padStart(3, '0')), Buffer.alloc(b.bytes, 0xff));
  process.exit(0);
}, b.delayMs);
`);
fs.chmodSync(fake, 0o755);
const setBehaviour = (b) => fs.writeFileSync(behaviourFile, JSON.stringify({ sheets: 4, bytes: 1000, delayMs: 50, exitCode: 0, ...b }));
const starts = () => { try { return fs.readFileSync(startsFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };

let clockOffset = 0;
beforeEach(() => {
    setBehaviour({});
    try { fs.unlinkSync(startsFile); } catch { /* none yet */ }
    media.setToolPaths({ ffmpegPath: fake });
    clockOffset = 0;
    thumbs._setClock(() => Date.now() + clockOffset);
    thumbs._reset();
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
    app.use('/api/recordings', load('routes/recordings'));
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

test('the interval keeps a recording to at most ~600 thumbnails (10 s minimum), and the arguments tile 10x10 at 320x180', () => {
    assert.equal(thumbs.intervalFor(30), 10);
    assert.equal(thumbs.intervalFor(3600), 10);
    assert.equal(thumbs.intervalFor(6000), 10);
    assert.equal(thumbs.intervalFor(6001), 11);
    assert.equal(thumbs.intervalFor(4 * 3600), 24);
    for (let d = 1; d < 48 * 3600; d += 37) {
        const i = thumbs.intervalFor(d);
        assert.ok(Math.ceil(d / i) <= 600, `${d} s gives ${Math.ceil(d / i)} thumbnails`);
    }
    assert.equal(thumbs.countFor(3600, 10, 4), 360);
    assert.equal(thumbs.countFor(3600, 10, 3), 300, 'never more than the sheets hold');
    assert.equal(thumbs.countFor(4 * 3600, 24, 6), 600);
    const args = thumbs.ffmpegArgs('/in.mp4', '/out', 24);
    assert.deepEqual(args.slice(0, 9), ['-hide_banner', '-nostdin', '-loglevel', 'error', '-skip_frame', 'nokey', '-threads', '2', '-i']);
    assert.equal(args[args.indexOf('-vf') + 1], 'fps=1/24,scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=10x10');
    assert.equal(args[args.length - 1], path.join('/out', 'sheet-%03d.jpg'));
});

test('404 for an unknown recording, 409 while it records, 401 without a token', async () => {
    assert.equal((await get('/api/recordings/999999/thumbnails')).status, 404);
    const r = makeRecording({ completed: false });
    const busy = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(busy.status, 409);
    assert.equal(busy.body.status, 'unavailable');
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`, { withToken: false })).status, 401);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails/0.jpg`)).status, 404);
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
    assert.deepEqual(ready.body, {
        status: 'ready', intervalSec: 10, width: 320, height: 180, columns: 10, rows: 10, count: 360,
        sheets: [0, 1, 2, 3].map(k => `/api/recordings/${r.id}/thumbnails/${k}.jpg`)
    });
    const args = starts()[0];
    assert.equal(args[args.indexOf('-i') + 1], r.file);
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), 'utf8'));
    assert.equal(manifest.version, 1);
    assert.equal(manifest.source.path, r.file);
    assert.equal(manifest.source.size, fs.statSync(r.file).size);

    const sheet = await get(`/api/recordings/${r.id}/thumbnails/3.jpg`);
    assert.equal(sheet.status, 200);
    assert.equal(sheet.headers.get('content-type'), 'image/jpeg');
    assert.equal(sheet.headers.get('cache-control'), 'private, max-age=86400');
    assert.equal(sheet.body.length, 1000);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails/4.jpg`)).status, 404, 'past the end');
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails/x.jpg`)).status, 404);
    assert.deepEqual(leftovers(), []);
});

test('a changed source file (size or mtime) makes the sheets stale, and they are made again', async () => {
    const r = makeRecording();
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    await readyAnswer(r.id);
    fs.writeFileSync(r.file, 'prepared, a different file now');
    const stale = await get(`/api/recordings/${r.id}/thumbnails`);
    assert.equal(stale.status, 202, 'stale: made again');
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails/0.jpg`)).status, 404, 'no stale sheet is served');
    await readyAnswer(r.id);
    assert.equal(starts().length, 2);
    // Same size, another mtime.
    const later = new Date(Date.now() + 60000);
    fs.utimesSync(r.file, later, later);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    await readyAnswer(r.id);
    assert.equal(starts().length, 3);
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

test('over PIGTV_THUMBS_MAX_MB the least recently used folders go first, never the one just made', async () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    setBehaviour({ bytes: 200 * 1024 }); // 4 sheets: 800 KiB a recording
    const [a, b, c] = [makeRecording(), makeRecording(), makeRecording()];
    for (const r of [a, b]) { await get(`/api/recordings/${r.id}/thumbnails`); await readyAnswer(r.id); }
    const at = (r, t) => fs.utimesSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), new Date(t), new Date(t));
    at(a, Date.UTC(2020, 0, 1)); // b used more recently than a
    at(b, Date.UTC(2021, 0, 1));
    process.env.PIGTV_THUMBS_MAX_MB = '2';
    await get(`/api/recordings/${c.id}/thumbnails`);
    await readyAnswer(c.id);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${a.id}`)), false, 'least recently used: removed');
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${b.id}`)), true);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${c.id}`)), true);
    // A budget smaller than the newest alone: everything else goes, the newest stays.
    process.env.PIGTV_THUMBS_MAX_MB = '0.1';
    at(c, Date.UTC(2019, 0, 1)); // even when it reads as the oldest
    thumbs.enforceBudget(c.id);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${b.id}`)), false);
    assert.equal(fs.existsSync(path.join(ROOT, `rec-${c.id}`)), true);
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

test('resolving playback starts the thumbnails in the background', async () => {
    engine._nativeTools.codecs = async () => ({ video: 'h264', audio: 'aac' });
    engine._nativeTools.duration = async () => 3600;
    engine._nativeTools.ffmpeg = async (args) => { fs.writeFileSync(args[args.length - 1], 'remuxed'); return { code: 0, tail: [] }; };
    const r = makeRecording();
    const res = await get(`/api/recordings/${r.id}/playback`);
    assert.equal(res.status, 200);
    await until(() => fs.existsSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json')), 'thumbnails made without being asked');
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 200);
});

test('real ffmpeg: a 30 s clip gives one 10x10 sheet of 320x180 pictures, three of them used', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const r = makeRecording({ durationSec: 30 });
    const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=30',
        '-c:v', 'libx264', '-g', '25', '-pix_fmt', 'yuv420p', '-f', 'mp4', r.file]);
    assert.equal(made.status, 0, String(made.stderr));
    media.setToolPaths({ ffmpegPath: 'ffmpeg' });
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const ready = await readyAnswer(r.id, 30000);
    assert.equal(ready.body.intervalSec, 10);
    assert.equal(ready.body.count, 3);
    assert.equal(ready.body.sheets.length, 1);
    const sheet = await get(ready.body.sheets[0]);
    assert.equal(sheet.status, 200);
    assert.equal(sheet.body[0], 0xff); assert.equal(sheet.body[1], 0xd8, 'a JPEG');
    const file = path.join(ROOT, `rec-${r.id}`, 'sheet-001.jpg');
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' });
    assert.equal(probe.stdout.trim(), '3200,1800');
});
