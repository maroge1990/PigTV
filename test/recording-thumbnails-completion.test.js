const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { once } = require('node:events');
const express = require('express');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue, until: untilWith } = require('./helpers/fakeSegmentFfmpeg');

// #378 (Mark): previews are made when a recording completes, and never block or delay playback. Real segmented
// completions (recordingSegments.finishOne / moveOne) in a sandbox copy of the server, the share helper real; the
// recording's ffmpeg is the segment fake and the previews' ffmpeg a script that writes one sheet.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-thumbs-done-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
delete process.env.PIGTV_THUMBS_MAX_MB;
delete process.env.PIGTV_TEST_SHARE_HANG;

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db');
const sqlite = load('db/sqlite');
const auth = load('auth');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const segments = load('services/recordingSegments.mts');
const shareFs = load('services/shareFs.mts');
const thumbs = load('services/recordingThumbs.mts');
const jobs = load('services/recordingJobs.mts').jobs;
const { scheduled, recordings } = load('db/recordingsDb.mts');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const mount = path.join(sandbox, 'mnt');
const share = path.join(mount, 'Recordings');
const ROOT = path.join(sandbox, 'data', 'recording-thumbs');
const fake = createFakeSegmentFfmpeg(sandbox);
stubNativeTools(engine);
thumbs.tuning.settleMs = 0; // runs straight after completion here (the minute after it is tested elsewhere)
const TUNING = { ...thumbs.tuning };

// The previews' ffmpeg: one sheet, `frames` pictures reported as showinfo does.
const sheetsFake = path.join(sandbox, 'thumbs-fake.js');
const holdFile = path.join(sandbox, 'thumbs-hold');
fs.writeFileSync(sheetsFake, `const fs = require('fs');
if (fs.existsSync(${JSON.stringify(path.join(sandbox, 'thumbs-hold'))})) setInterval(() => {}, 1e9); // reading, for as long as it is let
else {
const args = process.argv.slice(2);
const out = args[args.length - 1];
fs.writeFileSync(out.replace('%03d', '001'), Buffer.alloc(500, 0xff));
for (let k = 0; k < 13; k++) process.stderr.write('[Parsed_showinfo_1 @ 0x55d0] n:' + String(k).padStart(4) + ' pts:' + k + '\\n');
}
`);
const sheetStarts = [];
const sheetProcs = [];
thumbs._setSpawn((cmd, args, opts) => {
    sheetStarts.push(args);
    const p = childProcess.spawn(process.execPath, [sheetsFake, ...args], opts);
    sheetProcs.push(p);
    return p;
});
const ended = (p) => p.exitCode !== null || p.signalCode !== null;

let A, server, base, token;
before(async () => {
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://strong.invalid/get.php?username=u&password=p' });
    sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'Fox Sports 505', 'Sport', 0, 1, 's101', ?)`).run(`${A.id}:pos_1`, A.id, 'http://strong.invalid/live/u/p/101.ts');
    fs.mkdirSync(share, { recursive: true });
    await db.settings.update({ recordingsPath: share, minFreeSpaceGB: 0, maxConcurrentRecordings: 5, adDetectionEnabled: false });
    engine.init({ ffmpegPath: fake.path, ffprobePath: path.join(sandbox, 'no-ffprobe') });
    engine.shutdown(); // the tests drive tick() themselves
    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(user);
    const app = express();
    app.use(express.json());
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
    delete process.env.PIGTV_TEST_SHARE_HANG;
    await engine.stopAllActive(3000);
    for (const s of scheduled.listUpcoming()) { await engine.cancelScheduled(s.id); scheduled.setStatus(s.id, 'cancelled'); }
    await drainSegmentQueue(segments, recordings);
    shareFs.reset();
    await until(() => thumbs.refusal() === null || thumbs.refusal() === 'capturing', 'no preview child left', 15000).catch(() => {});
    thumbs._reset();
    Object.assign(thumbs.tuning, TUNING);
    fake.reset();
    sheetStarts.length = 0;
    sheetProcs.length = 0;
    try { fs.unlinkSync(holdFile); } catch { /* none */ }
    thumbs._setStatSpawn(null);
    await db.settings.update({ recordingsPath: share, adDetectionEnabled: false });
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    for (const [, f] of segments._followers) { try { f.proc?.kill?.('SIGKILL'); } catch { /* gone */ } }
    try { shareFs.reset(); } catch { /* none started */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

let n = 0;
function due({ windowMs = 60000 } = {}) {
    const now = Date.now();
    return scheduled.create({ title: `Match ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's101',
        channel_name: 'Fox Sports 505', channel_logo: null, program_start: now - 1000, program_end: now + windowMs,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
}
const until = (cond, label, ms) => untilWith(engine, cond, label, ms);
const manifestOf = (id) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, `rec-${id}`, 'manifest.json'), 'utf8')); } catch { return null; } };

/** A segmented recording whose capture has ended (two segments), seen capturing by a tick, ready for finishOne. */
async function finishingRow() {
    const s = due({ windowMs: -100 });
    const rec = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: s.channel_name, channel_logo: null,
        source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() - 60000, part: 1 });
    const workDir = segments.workDirFor(rec.id);
    fs.mkdirSync(path.join(workDir, 'e1'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'e1', 'a000000.ts'), Buffer.alloc(3000, 1));
    fs.writeFileSync(path.join(workDir, 'e1', 'a000001.ts'), Buffer.alloc(2000, 2));
    fs.writeFileSync(path.join(workDir, 'e1', 'archive.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n'
        + '#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.000000,\na000000.ts\n#EXTINF:4.000000,\na000001.ts\n#EXT-X-ENDLIST\n');
    const name = `Done ${rec.id} - 2026-12-12 19-30`;
    recordings.setSegmentFields(rec.id, { work_dir: workDir, file_path: path.join(workDir, 'recording.m3u8'), segment_state: 'finishing',
        segment_name: name, segment_folder: 'Fox Sports 505' });
    scheduled.setStatus(s.id, 'completed', { recording_id: rec.id });
    await thumbs.processCompleted(); // a tick sees it capturing (status 'recording')
    return { rec: recordings.getById(rec.id), mp4: path.join(share, 'Fox Sports 505', `${name}.mp4`) };
}
/** A recording completed through the real segmented finish. */
async function playable() {
    const { rec, mp4 } = await finishingRow();
    await segments.finishOne(rec);
    return { rec: recordings.getById(rec.id), mp4 };
}

test('segmented completion with break detection off (the default): its "pending" detection never holds the run back', async () => {
    const { rec, mp4 } = await finishingRow();
    await segments.finishOne(rec);
    const done = recordings.getById(rec.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.ad_detect_status, 'pending', 'what a segmented completion writes');
    await until(async () => { await thumbs.processCompleted(); return manifestOf(rec.id); }, 'previews made without being asked');
    assert.equal(manifestOf(rec.id).source.path, mp4, 'from the final file');
});

test('segmented completion with break detection on: the run waits for detection, then follows it', async () => {
    await db.settings.update({ adDetectionEnabled: true });
    const { rec } = await finishingRow();
    await segments.finishOne(rec);
    for (let i = 0; i < 5; i++) { await thumbs.processCompleted(); await sleep(60); }
    assert.equal(manifestOf(rec.id), null, 'not before its detection');
    assert.equal(sheetStarts.length, 0);
    recordings.setAdDetectStatus(rec.id, 'done');
    await until(async () => { await thumbs.processCompleted(); return manifestOf(rec.id); }, 'made once detection is done');
    assert.equal(sheetStarts.length, 1);
});

test('a recording completed while the share is away waits in appdata (moving): its run uses the file moved to the share', async () => {
    const { rec, mp4 } = await finishingRow();
    const away = `${mount}-away`;
    fs.renameSync(mount, away);
    try { await segments.finishOne(rec); } finally { fs.renameSync(away, mount); }
    const waiting = recordings.getById(rec.id);
    assert.equal(waiting.status, 'completed');
    assert.equal(waiting.segment_state, 'moving');
    for (let i = 0; i < 5; i++) { await thumbs.processCompleted(); await sleep(60); }
    assert.equal(manifestOf(rec.id), null, 'not from the copy in appdata');
    await segments.moveOne(recordings.getById(rec.id));
    const moved = recordings.getById(rec.id);
    assert.equal(moved.file_path, mp4);
    assert.equal(moved.segment_state, 'done');
    await until(async () => { await thumbs.processCompleted(); return manifestOf(rec.id); }, 'made after the move');
    assert.equal(manifestOf(rec.id).source.path, mp4);
    assert.equal(sheetStarts.length, 1, 'once');
});

/** B: completed, its preview run's source check stalled on the share (the worker's stall hook) and running. */
async function stalledRun() {
    const { rec, mp4 } = await finishingRow();
    await segments.finishOne(rec);
    process.env.PIGTV_TEST_SHARE_HANG = mp4;
    shareFs.reset(); // the share helper is forked again, with the hook, as a fresh helper would be
    thumbs.tuning.statTimeoutMs = 2500;
    const done = thumbs.ensure(rec.id, { automatic: true }); // the run its completion queues
    await sleep(300);
    return { rec, done };
}

test('a preview run stalled on the share never blocks or fails another recording\'s byte-range playback', async () => {
    const { rec: healthy } = await playable();
    const { rec: stalled, done } = await stalledRun();
    for (let i = 0; i < 3; i++) {
        const t0 = Date.now();
        const r = await fetch(`${base}/api/recordings/${healthy.id}/stream`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-99' } });
        const body = Buffer.from(await r.arrayBuffer());
        assert.equal(r.status, 206, `range answered (try ${i + 1})`);
        assert.equal(body.length, 100);
        assert.ok(Date.now() - t0 < 1500, `within its latency budget: ${Date.now() - t0} ms`);
        await sleep(200);
    }
    await assert.rejects(done, (err) => err.code === 'SHARE_UNRESPONSIVE', 'the stalled check ends as the share not answering');
    assert.equal(manifestOf(stalled.id), null, 'the stalled one made nothing');
});

test('watching a recording while it records: /watch and its first piece answer at once while a preview run is stalled', async () => {
    const { done } = await stalledRun();
    const s = due();
    const t0 = Date.now();
    await until(() => recordings.listBySchedule(s.id).length === 1
        && engine.listRecordings().find(r => r.scheduled_id === s.id)?.watch_live, 'watchable', 8000);
    assert.ok(Date.now() - t0 < 4000, `capture started without waiting on the stalled run: ${Date.now() - t0} ms`);
    const [rec] = recordings.listBySchedule(s.id);
    const t1 = Date.now();
    const watch = await fetch(`${base}/api/recordings/${rec.id}/watch`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(watch.status, 200);
    await until(async () => /v000000\.m4s/.test(await (await fetch(`${base}/api/recordings/${rec.id}/live/stream.m3u8?token=${token}`)).text()), 'the watch copy');
    const piece = await fetch(`${base}/api/recordings/${rec.id}/live/e1/v000000.m4s?token=${token}`);
    assert.equal(piece.status, 200);
    assert.ok((await piece.arrayBuffer()).byteLength > 0);
    assert.ok(Date.now() - t1 < 3000, `first piece within ${Date.now() - t1} ms`);
    assert.equal(jobs.capturing() > 0, true, 'still recording');
    await engine.cancelScheduled(s.id);
    await done.catch(() => {});
});

test('a capture starting kills a running completion ffmpeg within moments; the recording stays wanted', async () => {
    const { rec } = await finishingRow();
    await segments.finishOne(rec);
    fs.writeFileSync(holdFile, '1');
    assert.equal(await thumbs.processCompleted(), rec.id);
    await until(() => sheetProcs.length === 1, 'its ffmpeg runs');
    const ff = sheetProcs[0];
    await sleep(200);
    assert.equal(ended(ff), false, 'reading');
    const s = due();
    await until(() => jobs.capturing() > 0, 'the capture started', 8000);
    const t0 = Date.now();
    await until(() => ended(ff), 'its ffmpeg killed', 2000);
    assert.ok(Date.now() - t0 < 1000, `killed ${Date.now() - t0} ms after the capture began`);
    assert.equal(manifestOf(rec.id), null);
    await engine.cancelScheduled(s.id);
    fs.unlinkSync(holdFile);
    await engine.stopAllActive(3000);
    await drainSegmentQueue(segments, recordings);
    for (const r of recordings.listBySchedule(s.id)) sqlite.getDb().prepare("UPDATE recordings SET ended_at = ? WHERE id = ?").run(Date.now() - 120000, r.id);
    await until(async () => { await thumbs.processCompleted(); return manifestOf(rec.id); }, 'made later, still wanted', 8000);
});

test('source checks: one child per file for concurrent asks, a hard cap on children alive (stalled ones too), 503 busy beyond it', async () => {
    const made = [];
    for (let i = 0; i < 6; i++) {
        const { rec } = await finishingRow();
        await segments.finishOne(rec);
        await until(async () => { await thumbs.processCompleted(); return manifestOf(rec.id); }, 'its previews');
        made.push(recordings.getById(rec.id));
    }
    const spawned = [];
    thumbs._setStatSpawn((cmd, args, opts) => { spawned.push(args[3]); return childProcess.spawn(cmd, args, opts); });
    thumbs.tuning.statTimeoutMs = 1500;
    process.env.PIGTV_TEST_SHARE_HANG = share; // every file on the share stalls
    shareFs.reset();
    const ask = (id) => fetch(`${base}/api/recordings/${id}/thumbnails`, { headers: { Authorization: `Bearer ${token}` } })
        .then(async (r) => ({ status: r.status, body: await r.json() }));
    const t0 = Date.now();
    const answers = await Promise.all([...made.map(r => ask(r.id)), ask(made[0].id), ask(made[0].id), ask(made[0].id)]);
    assert.ok(Date.now() - t0 < 4000, `all answered in ${Date.now() - t0} ms`);
    assert.ok(spawned.length <= thumbs.tuning.maxStatChildren, `${spawned.length} children`);
    assert.equal(spawned.filter(f => f === made[0].file_path).length, 1, 'one child for the same file');
    for (const a of answers) assert.equal(a.status, 503);
    assert.ok(answers.filter(a => a.body.status === 'busy').length >= 2, 'beyond the cap: busy');
    delete process.env.PIGTV_TEST_SHARE_HANG;
    shareFs.reset();
    await sleep(thumbs.tuning.killGraceMs + 500); // the stalled children are gone
    const again = await ask(made[1].id);
    assert.equal(again.status, 200, 'slots given back once they exited');
});
