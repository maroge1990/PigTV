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
const engine = load('services/recordingEngine');
const media = load('services/recordingMedia');
const jobs = load('services/recordingJobs');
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
  setTimeout(() => process.exit(0), b.holdMs);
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
    Object.assign(thumbs.tuning, TUNING, { autoDelayMs: 0, sheetMaxBytes: 256 * 1024 });
    thumbs._setSpawn?.(null);
    thumbs._setStat?.(null);
    thumbs._setRemover?.(null);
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
    assert.equal(thumbs.intervalFor(6000), 10);
    assert.equal(thumbs.intervalFor(6001), 11);
    assert.equal(thumbs.intervalFor(4 * 3600), 24);
    for (let d = 1; d < 48 * 3600; d += 37) {
        const i = thumbs.intervalFor(d);
        assert.ok(Math.ceil(d / i) <= 600, `${d} s gives ${Math.ceil(d / i)} thumbnails`);
    }
    assert.equal(thumbs.sheetsFor(3600, 10), 4);
    assert.equal(thumbs.sheetsFor(4 * 3600, 24), 6);
    const args = thumbs.ffmpegArgs('/in.mp4', '/out', 24, 'abcdef01');
    assert.deepEqual(args.slice(0, 11), ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'info', '-skip_frame', 'nokey', '-threads', '2', '-i', '/in.mp4']);
    // #378 (Codex): the last key frame at or before each k * interval, every slot that starts before the clip ends.
    assert.equal(args[args.indexOf('-vf') + 1], 'fps=fps=1/24:round=down:eof_action=pass,showinfo,scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2,setsar=1,tile=10x10');
    // #378 (Codex): one thread for the filters and the encoder as well.
    assert.equal(args[args.indexOf('-filter_threads') + 1], '1');
    assert.deepEqual(args.slice(args.indexOf('-vf') + 2, args.indexOf('-vf') + 4), ['-threads', '1']);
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
    assert.equal(manifest.source.path, r.file);
    assert.equal(manifest.source.size, fs.statSync(r.file).size);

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
    fs.writeFileSync(r.file, 'prepared, a different file now');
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
    thumbs.sweep();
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
    thumbs._setStat(async (p) => {
        if (!answering) throw Object.assign(new Error('not responding'), { code: 'SHARE_UNRESPONSIVE' });
        return fs.promises.stat(p);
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
    thumbs.enforceBudget({ keepId: c.id });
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
    const result = thumbs.enforceBudget();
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
        jobs.compressing = 999999;
        const t = makeRecording();
        assert.equal((await get(`/api/recordings/${t.id}/playback`)).status, 200);
        await wait(1000);
        assert.equal(starts().length, 1, 'not automatically while post-processing runs');
        assert.equal((await get(`/api/recordings/${t.id}/thumbnails`)).status, 202, 'an explicit ask may');
        await readyAnswer(t.id);
    } finally { jobs.compressing = null; }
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

async function realSheet(durationSec) {
    const r = makeRecording({ durationSec });
    const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=640x360:rate=25:duration=${durationSec}`,
        '-c:v', 'libx264', '-g', '25', '-pix_fmt', 'yuv420p', '-f', 'mp4', r.file]);
    assert.equal(made.status, 0, String(made.stderr));
    media.setToolPaths({ ffmpegPath: 'ffmpeg' });
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const ready = await readyAnswer(r.id, 30000);
    const gen = JSON.parse(fs.readFileSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), 'utf8')).gen;
    return { ready, file: path.join(ROOT, `rec-${r.id}`, `sheet-${gen}-001.jpg`) };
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
    assert.equal(ready.body.count, 2, 'k = 0 and 1: every slot that starts before the clip ends');
});
