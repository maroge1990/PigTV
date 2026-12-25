const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test: nodeTest, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue, until: untilWith } = require('./helpers/fakeSegmentFfmpeg');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// R3 (Wave 4): segmented recordings in the real engine, coordinator and routing over a sandboxed
// database. ffmpeg is a node script: as a capture (-f hls) it writes MPEG-TS segments and an
// event playlist like ffmpeg's; as the watch-copy follower it writes init.mp4 and .m4s pieces.
// The remux and its checks (recordingMedia.nativeTools) are stood in for here; the real ffmpeg
// runs the same arguments in recording-segments-media.test.js.
// Audit (Dec 2026): this file took ~100 s, nearly all of it waiting on timers, and set the floor of a full run. Its
// tests run in three processes at once: this file (PART 'main'), recording-segments-failover.test.js and
// recording-segments-stall.test.js, which each pick their part (helpers/testPart.js) and load this file. Each process
// has its own sandbox; a test registers only in its own part (`part(...)` below marks where each part begins).
const PART = require('./helpers/testPart').get() || 'main';
let section = 'main';
const part = (name) => { section = name; };
const test = (...args) => (section === PART ? nodeTest(...args) : undefined);

const sandbox = serverSandbox('rec-segments');
process.chdir(sandbox);
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';

const load = p => require(path.join(sandbox, 'server', p));
let copies = 0;
/** A module with fresh state, as at the server's start: a loaded .mts can't be forgotten, so its file is copied beside it. */
function secondCopy(rel) {
    const copy = rel.replace(/\.mts$/, `-${++copies}.mts`);
    fs.copyFileSync(path.join(sandbox, 'server', rel), path.join(sandbox, 'server', copy));
    return load(copy);
}
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const auth = load('auth.mts');
const transcodeSession = load('services/transcodeSession.mts');
const coordinator = load('services/streamCoordinator.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const routing = load('services/providerRouting.mts');
const segments = load('services/recordingSegments.mts');
const recordingsDbModule = load('db/recordingsDb.mts');
const { scheduled, recordings } = recordingsDbModule;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const tuning = engine._failoverTuning;
const TUNING = { ...tuning };
const workRoot = path.join(sandbox, 'data', 'recordings-work');
// The share sits one folder down, as on Unraid (/app/recordings/SERVER01_Video/Recordings): taking
// its parent away is what an unmounted share looks like (the server never creates more than the last folder).
const mount = path.join(sandbox, 'mnt');
const share = path.join(mount, 'Recordings');

const fake = createFakeSegmentFfmpeg(sandbox);
const FFMPEG = fake.path;
const { setBehaviour, starts, captures } = fake;
const remuxed = stubNativeTools(engine); // the remux and the preparation checks are stood in for

const logLines = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const k of ['log', 'warn', 'error']) console[k] = (...a) => { logLines.push(a.join(' ')); if (process.env.DEBUG_REC_SEGMENTS) realConsole[k](...a); };

let A, B;
const url = { A: 'http://strong.invalid/live/u/p/101.ts', B: 'http://trex.invalid/live/u/p/5001.ts' };
let server, base, token;

before(async () => {
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://strong.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_1', 'live', 'Fox Sports 505', 'Sport', 0, 1, 's101', ?)`).run(`${A.id}:pos_1`, A.id, url.A);
    fs.mkdirSync(share, { recursive: true });
    await db.settings.update({ recordingsPath: share, minFreeSpaceGB: 0, maxProviderStreams: 6 });
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: path.join(sandbox, 'no-ffprobe') });
    engine.shutdown(); // the test drives tick() itself

    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(user);
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth.mts').default);
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    app.use('/api/info', load('routes/info.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
    await engine.stopAllActive(3000);
    for (const s of scheduled.listUpcoming()) {
        await engine.cancelScheduled(s.id);
        scheduled.setStatus(s.id, 'cancelled');
    }
    // Whatever the test left to finish is finished (or moved) before the next one starts.
    await drainSegmentQueue(segments, recordings);
    for (const s of transcodeSession.getAllSessions()) await transcodeSession.removeSession(s.id);
    for (const id of [...coordinator._prompts.keys()]) coordinator.clearPrompt(id);
    routing.reset();
    Object.assign(tuning, TUNING);
    fake.reset();
    remuxed.length = 0;
    fs.mkdirSync(share, { recursive: true });
    await db.settings.update({ recordingsPath: share });
});

after(() => {
    Object.assign(console, realConsole);
    server?.closeAllConnections?.();
    server?.close();
    for (const [, f] of segments._followers) { try { f.proc?.kill?.('SIGKILL'); } catch { /* gone */ } }
    // The share helper's last call can hold the process for its whole deadline after the tests (~9 s a part): ended here.
    try { load('services/shareFs.mts').reset(); } catch { /* none started */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

let n = 0;
function due({ windowMs = 60000, startedAgoMs = 1000 } = {}) {
    const now = Date.now();
    return scheduled.create({ title: `Match ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's101',
        channel_name: 'Fox Sports 505', channel_logo: null, program_start: now - startedAgoMs, program_end: now + windowMs,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
}
const until = (cond, label, ms) => untilWith(engine, cond, label, ms);
const rowsOf = (scheduleId) => recordings.listBySchedule(scheduleId);
/** #288: the schedule's stop time is now (its programme ends here; no padding). */
const endsNow = (scheduleId) => sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(Date.now(), scheduleId);
async function get(route, { auth: withAuth = 'bearer' } = {}) {
    const headers = withAuth === 'bearer' ? { Authorization: `Bearer ${token}` } : {};
    const response = await fetch(`${base}${route}`, { headers });
    const text = await response.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* a playlist */ }
    return { status: response.status, body, type: response.headers.get('content-type') };
}

// ------------------------------------------------------------------ the switch --

test('the capture arguments of a segmented recording are exactly these (a refactor must leave them identical)', async () => {
    const s = due();
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
    const [rec] = rowsOf(s.id);
    const epoch = path.join(rec.work_dir, 'e1');
    const ua = captures()[0][2];
    assert.deepEqual(captures()[0], ['-y', '-user_agent', ua, '-reconnect', '1', '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5', '-i', url.A, '-map', '0:v?', '-map', '0:a?', '-ignore_unknown', '-sn', '-dn', '-c', 'copy',
        '-avoid_negative_ts', 'make_non_negative', '-output_ts_offset', '0.000', '-f', 'hls', '-hls_time', '4',
        '-hls_list_size', '0', '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments+temp_file',
        '-hls_segment_type', 'mpegts', '-hls_segment_filename', path.join(epoch, 'a%06d.ts'), path.join(epoch, 'archive.m3u8')]);
});

test('0508: a capture\'s input is built in one place: from the provider, or from the shared feed on stdin', () => {
    assert.deepEqual(segments.captureInput({ url: 'http://p.example/live/1.ts', userAgent: 'UA/1' }),
        ['-user_agent', 'UA/1', '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5', '-i', 'http://p.example/live/1.ts']);
    assert.deepEqual(segments.captureInput({ url: 'http://p.example/live/1.ts', userAgent: 'UA/1', feed: true }), ['-i', 'pipe:0']);
});

test('0508: a capture from the shared feed never carries the provider URL, its user agent or a reconnect option', () => {
    const url = 'http://p.example/live/1.ts';
    const args = segments.captureArgs({ userAgent: 'UA/1', url, epochDir: '/tmp/e1', offsetSec: 8, feed: true });
    assert.ok(!args.some(a => a.startsWith('-reconnect') || a === '-user_agent' || a === 'UA/1' || a.includes(url)), args.join(' '));
    assert.equal(args[args.indexOf('-i') + 1], 'pipe:0');
});

// ---------------------------------------------------------- recording and finishing --

test('switch on: segments in appdata under one row; watchable while recording; at the end one MP4 on the share and the work folder gone', async () => {
    const onShare = () => fs.readdirSync(share, { recursive: true }).sort();
    const before = onShare();
    const s = due({ windowMs: 1500 });
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
    const [rec] = rowsOf(s.id);
    assert.equal(rec.work_dir, path.join(workRoot, `rec-${rec.id}`));
    assert.equal(rec.segment_state, 'capturing');
    assert.equal(rec.file_path, path.join(rec.work_dir, 'recording.m3u8'));
    assert.equal(rec.part, 1);
    const args = captures()[0];
    assert.equal(args[args.indexOf('-f') + 1], 'hls');
    assert.equal(args[args.length - 1], path.join(rec.work_dir, 'e1', 'archive.m3u8'));
    await until(() => engine.listRecordings().find(r => r.id === rec.id).watch_live === true, 'watchable');
    assert.deepEqual(onShare(), before, 'nothing on the share while recording');

    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
    const done = recordings.getById(rec.id);
    assert.equal(scheduled.getById(s.id).status, 'completed');
    assert.equal(done.segment_state, 'done');
    assert.equal(done.file_path, path.join(share, 'Fox Sports 505', `${done.segment_name}.mp4`));
    assert.match(done.segment_name, /^Match \d+ - \d{4}-\d\d-\d\d \d\d-\d\d$/);
    assert.ok(fs.existsSync(done.file_path), 'the MP4 is on the share');
    assert.equal(fs.readdirSync(path.dirname(done.file_path)).filter(f => f.endsWith('.partial')).length, 0, 'renamed into place');
    // The row points at the MP4 first, then the folder goes (a crash between leaves a spare folder, never a row pointing at nothing).
    await until(() => !fs.existsSync(rec.work_dir), 'the work folder is deleted');
    assert.equal(done.native_status, 'ready', 'no second preparation');
    assert.equal(done.ad_detect_status, 'pending');
    assert.ok(done.duration_sec > 0);
    const remuxArgs = remuxed[0];
    assert.equal(remuxArgs[remuxArgs.indexOf('-i') + 1], path.join(rec.work_dir, 'recording.m3u8'), 'remuxed from every epoch\'s segments');
    const out = remuxArgs[remuxArgs.length - 1];
    assert.ok(out.startsWith(`${done.file_path}.`) && /\.\d+-[0-9a-f]{8}\.partial$/.test(out), 'written to the share under a temporary name of its own');
    assert.equal(engine.listRecordings().find(r => r.id === rec.id).watch_live, false);
});

test('the share is down at the end: the MP4 waits in appdata (playable), then moves when the share is back', async () => {
    const s = due({ windowMs: 1200 });
    await until(() => rowsOf(s.id).length === 1 && captures().length === 1, 'recording');
    const [rec] = rowsOf(s.id);
    const away = `${mount}-away`;
    fs.renameSync(mount, away); // the share is not mounted
    try {
        await until(() => recordings.getById(rec.id).segment_state === 'moving', 'waiting to move', 10000);
        const waiting = recordings.getById(rec.id);
        assert.equal(waiting.status, 'completed', 'playable meanwhile');
        assert.equal(waiting.file_path, path.join(rec.work_dir, 'final.mp4'));
        assert.ok(fs.existsSync(waiting.file_path));
        assert.equal(scheduled.getById(s.id).status, 'completed');
        assert.deepEqual(segments.status().waitingToMove.map(r => r.id), [rec.id]);
    } finally {
        fs.renameSync(away, mount);
    }
    await segments.processQueue(Date.now()); // too soon: not retried yet
    assert.equal(recordings.getById(rec.id).segment_state, 'moving');
    await segments.processQueue(Date.now() + 16 * 60 * 1000);
    const moved = recordings.getById(rec.id);
    assert.equal(moved.segment_state, 'done');
    assert.equal(path.dirname(path.dirname(moved.file_path)), share);
    assert.ok(fs.existsSync(moved.file_path));
    assert.equal(fs.existsSync(rec.work_dir), false);
});

test('an MP4 that fails its check three times: the segments go to the share as one .ts, prepared as usual', async () => {
    const real = engine._nativeTools.duration;
    engine._nativeTools.duration = async (file) => (file.endsWith('.partial') ? 10 : 120); // the MP4 comes out short
    try {
        const s = due({ windowMs: 2400 }); // two segments with at least 1 s of margin when every file runs at once
        await until(() => rowsOf(s.id).length === 1, 'recording');
        const [rec] = rowsOf(s.id);
        await until(() => recordings.getById(rec.id).status === 'completed', 'delivered', 15000);
        const done = recordings.getById(rec.id);
        assert.equal(remuxed.filter(args => args.includes(path.join(rec.work_dir, 'recording.m3u8'))).length, 3, 'three attempts');
        assert.equal(path.extname(done.file_path), '.ts');
        assert.ok(fs.statSync(done.file_path).size >= 3000 * 2, 'every segment joined');
        assert.equal(done.native_status, 'pending', 'preparation takes it from here');
        await until(() => !fs.existsSync(rec.work_dir), "the work folder is deleted");
    } finally {
        engine._nativeTools.duration = real;
    }
});

// --------------------------------------------- DVR-1/DVR-5: the original is never lost --

/** A segmented recording whose capture has ended (two segments of known bytes), ready for finishOne. */
function finishingRow() {
    const s = due({ windowMs: -100 });
    const rec = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: s.channel_name, channel_logo: null,
        source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() - 60000, part: 1 });
    const workDir = segments.workDirFor(rec.id);
    fs.mkdirSync(path.join(workDir, 'e1'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'e1', 'a000000.ts'), Buffer.alloc(3000, 1));
    fs.writeFileSync(path.join(workDir, 'e1', 'a000001.ts'), Buffer.alloc(2000, 2));
    fs.writeFileSync(path.join(workDir, 'e1', 'archive.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n'
        + '#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.000000,\na000000.ts\n#EXTINF:4.000000,\na000001.ts\n#EXT-X-ENDLIST\n');
    const name = `Kept ${rec.id} - 2026-10-22 19-30`;
    recordings.setSegmentFields(rec.id, { work_dir: workDir, file_path: path.join(workDir, 'recording.m3u8'), segment_state: 'finishing',
        segment_name: name, segment_folder: 'Fox Sports 505' });
    scheduled.setStatus(s.id, 'completed', { recording_id: rec.id });
    return { rec: recordings.getById(rec.id), workDir, mp4: path.join(share, 'Fox Sports 505', `${name}.mp4`) };
}
const joined = Buffer.concat([Buffer.alloc(3000, 1), Buffer.alloc(2000, 2)]);

async function withTools(overrides, fn) {
    const saved = { ...engine._nativeTools };
    Object.assign(engine._nativeTools, overrides);
    try { return await fn(); } finally { Object.assign(engine._nativeTools, saved); }
}

for (const [label, tools] of [
    ["the segments' length cannot be read", { duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }],
    ['the audio cannot be decode-checked', { audioErrors: async (f) => (f.endsWith('.partial') ? null : 0) }]
]) {
    test(`DVR-1: ${label} - the MP4 is published and the segments are kept beside it before the work folder goes`, async () => {
        await withTools(tools, async () => {
            const { rec, workDir, mp4 } = finishingRow();
            await segments.finishOne(rec);
            const done = recordings.getById(rec.id);
            assert.equal(done.status, 'completed');
            assert.equal(done.file_path, mp4);
            assert.equal(done.segment_state, 'done');
            assert.match(done.native_error, /^Original kept: /, 'the kept state is visible');
            assert.ok(done.segment_keep);
            assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), joined, 'every segment, in order, beside the MP4');
            assert.equal(fs.existsSync(workDir), false);
            await engine.deleteRecording(rec.id);
            assert.equal(fs.existsSync(segments.keptOriginalPath(mp4)), false, 'deleting the recording deletes its kept original');
        });
    });

    test(`DVR-1: ${label} with the share down - the segments stay in appdata until they are on the share with the MP4`, async () => {
        await withTools(tools, async () => {
            const { rec, workDir, mp4 } = finishingRow();
            const away = `${mount}-away`;
            fs.renameSync(mount, away);
            try {
                await segments.finishOne(rec);
                const waiting = recordings.getById(rec.id);
                assert.equal(waiting.segment_state, 'moving');
                assert.equal(waiting.file_path, path.join(workDir, 'final.mp4'));
                assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000000.ts')), 'segments kept');
            } finally {
                fs.renameSync(away, mount);
            }
            await segments.moveOne(recordings.getById(rec.id));
            const moved = recordings.getById(rec.id);
            assert.equal(moved.segment_state, 'done');
            assert.equal(moved.file_path, mp4);
            assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), joined);
            assert.equal(fs.existsSync(workDir), false);
        });
    });
}

const TS_PARTIAL = /\.ts\.\d+-[0-9a-f]+\.partial$/;
const MP4_PARTIAL = /\.mp4\.\d+-[0-9a-f]+\.partial$/;
const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
/** The copy shareFs.copyInto's helper makes, made here: `to` created exclusively, the sources appended. */
function copyHere(to, sources) {
    const fd = fs.openSync(to, 'wx');
    let size = 0;
    try { for (const src of sources) { const b = fs.readFileSync(src); fs.writeSync(fd, b); size += b.length; } } finally { fs.closeSync(fd); }
    return { size };
}
/**
 * #289: the copies to the share run on a helper process of their own (shareFs.copyInto). For the copy whose partial
 * matches `pattern`, `run(to, sources)` stands in for that helper here (it may copy, fail or wait). An abort (a
 * deletion) kills the helper: the call rejects with an AbortError once `exited()` has settled (at once, unless the
 * helper is stuck in the kernel). `once`: only the next such copy. Returns the restore.
 */
function standInCopy(pattern, run, { exited = () => Promise.resolve(), once = false } = {}) {
    const shareFs = load('services/shareFs.mts');
    const real = shareFs.copyInto;
    replaceExport(shareFs, 'copyInto', (to, sources, opts = {}) => {
        if (!pattern.test(String(to))) return real(to, sources, opts);
        if (once) replaceExport(shareFs, 'copyInto', real);
        const { signal } = opts;
        if (signal && signal.aborted) return Promise.reject(abortError());
        return new Promise((resolve, reject) => {
            const onAbort = () => { exited().then(() => reject(abortError())); };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            Promise.resolve().then(() => run(String(to), sources.map(String))).then(resolve, reject)
                .finally(() => { if (signal) signal.removeEventListener('abort', onAbort); });
        });
    });
    return () => { replaceExport(shareFs, 'copyInto', real); };
}

/** F1: the share's .ts writes fail to open (a share gone read-only), until `restore()` is called. */
function failTsWrites() {
    return standInCopy(TS_PARTIAL, () => { throw Object.assign(new Error('read-only file system'), { code: 'EROFS' }); });
}

test('DVR-1: a kept original that cannot be written keeps the segments in appdata and retries, never deleting them', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, workDir, mp4 } = finishingRow();
        const restore = failTsWrites();
        try { await segments.finishOne(rec); } finally { restore(); }
        let now = recordings.getById(rec.id);
        assert.equal(now.status, 'completed', 'the MP4 plays meanwhile');
        assert.equal(now.file_path, mp4);
        assert.equal(now.segment_state, 'moving');
        assert.ok(fs.existsSync(workDir), 'segments kept');
        await segments.processQueue(Date.now() + 16 * 60 * 1000);
        now = recordings.getById(rec.id);
        assert.equal(now.segment_state, 'done');
        assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), joined);
        assert.equal(fs.existsSync(workDir), false);
    });
});

test('F2: while the kept original is being copied the row waits as moving, so a restart finds and finishes it', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, workDir, mp4 } = finishingRow();
        let seen = null;
        const restore = standInCopy(TS_PARTIAL, () => {
            // The copy starts: this is what a restart now would find in the database.
            seen = { state: recordings.getById(rec.id).segment_state, queued: recordings.findSegmentWork().some(r => r.id === rec.id) };
            // ...and the server dies here: the copy never finishes.
            throw new Error('killed');
        }, { once: true });
        try { await segments.finishOne(rec); } finally { restore(); }
        assert.deepEqual(seen, { state: 'moving', queued: true }, 'durably pending, not done');
        assert.ok(fs.existsSync(workDir));
        // After the restart the queue retries the move and only then is it done.
        await segments.processQueue(Date.now() + 16 * 60 * 1000);
        const done = recordings.getById(rec.id);
        assert.equal(done.segment_state, 'done');
        assert.deepEqual(fs.readFileSync(done.segment_original), joined);
        assert.equal(fs.existsSync(workDir), false);
        assert.equal(fs.readdirSync(path.dirname(mp4)).filter(f => f.endsWith('.partial')).length, 0, 'no partial left behind');
        await engine.deleteRecording(rec.id);
    });
});

test('F1: a file of the same name AND size that is not this recording\'s segments is never taken for its original', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, workDir, mp4 } = finishingRow();
        fs.mkdirSync(path.dirname(mp4), { recursive: true });
        const foreign = Buffer.alloc(joined.length, 99); // same length, other bytes
        fs.writeFileSync(segments.keptOriginalPath(mp4), foreign);
        await segments.finishOne(rec);
        const done = recordings.getById(rec.id);
        assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), foreign, 'the other file is untouched');
        assert.notEqual(done.segment_original, segments.keptOriginalPath(mp4));
        assert.deepEqual(fs.readFileSync(done.segment_original), joined, 'the real original, published under its own name');
        assert.equal(fs.existsSync(workDir), false, 'the segments go only once they are safe');
        await engine.deleteRecording(rec.id);
        assert.equal(fs.existsSync(done.segment_original), false, 'deleting the recording deletes the original it published');
        assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), foreign, '...and never the other file');
        fs.unlinkSync(segments.keptOriginalPath(mp4));
    });
});

test('F1: an identical copy left by an interrupted run is recognised by its bytes (no second copy)', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, workDir, mp4 } = finishingRow();
        fs.mkdirSync(path.dirname(mp4), { recursive: true });
        fs.writeFileSync(segments.keptOriginalPath(mp4), joined);
        await segments.finishOne(rec);
        assert.equal(recordings.getById(rec.id).segment_original, segments.keptOriginalPath(mp4));
        assert.deepEqual(fs.readdirSync(path.dirname(mp4)).filter(f => f.startsWith(path.basename(mp4, '.mp4')) && f.endsWith('.ts')),
            [path.basename(segments.keptOriginalPath(mp4))]);
        assert.equal(fs.existsSync(workDir), false);
        await engine.deleteRecording(rec.id);
    });
});

test('F1: a file appearing at the original\'s name while it is copied is not replaced', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, mp4 } = finishingRow();
        // #287: the link goes through shareFs (off the event loop); the file arrives just before it.
        const shareFs = load('services/shareFs.mts');
        const real = shareFs.link;
        let raced = false;
        replaceExport(shareFs, 'link', (from, to, ...rest) => {
            if (!raced && String(to).endsWith('.ts')) { raced = true; fs.writeFileSync(to, 'arrived meanwhile'); }
            return real(from, to, ...rest);
        });
        try { await segments.finishOne(rec); } finally { replaceExport(shareFs, 'link', real); }
        assert.ok(raced);
        assert.equal(fs.readFileSync(segments.keptOriginalPath(mp4), 'utf8'), 'arrived meanwhile');
        assert.deepEqual(fs.readFileSync(recordings.getById(rec.id).segment_original), joined);
        await engine.deleteRecording(rec.id);
        fs.unlinkSync(segments.keptOriginalPath(mp4));
    });
});

test('D1: deleting a recording whose original could not be published never deletes another file at its name', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, workDir, mp4 } = finishingRow();
        fs.mkdirSync(path.dirname(mp4), { recursive: true });
        const foreign = Buffer.alloc(joined.length, 99);
        fs.writeFileSync(segments.keptOriginalPath(mp4), foreign);
        const restore = failTsWrites();
        try { await segments.finishOne(rec); } finally { restore(); }
        const row = recordings.getById(rec.id);
        assert.equal(row.segment_state, 'moving');
        assert.equal(row.segment_original, null, 'nothing was published, so nothing is owned');
        await engine.deleteRecording(rec.id);
        assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), foreign, 'the other file is untouched');
        assert.equal(fs.existsSync(mp4), false, 'its own MP4 goes');
        assert.equal(fs.existsSync(workDir), false, 'and its segments');
        fs.unlinkSync(segments.keptOriginalPath(mp4));
    });
});

test('D1: deleting a recording while its original is being copied keeps the other file and leaves no copy behind', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, workDir, mp4 } = finishingRow();
        const folder = path.dirname(mp4);
        fs.mkdirSync(folder, { recursive: true });
        const foreign = Buffer.alloc(joined.length, 99);
        fs.writeFileSync(segments.keptOriginalPath(mp4), foreign);
        // The copy writes every byte, then waits at its end (a barrier, not a timer) while the
        // recording is deleted; only then does it close and publish.
        const copy = holdTsCopy();
        const release = copy.release;
        let finishing;
        try {
            finishing = segments.finishOne(rec);
            await copy.atEnd;
        } finally { copy.unhook(); }
        assert.equal(recordings.getById(rec.id).segment_state, 'moving');
        await engine.deleteRecording(rec.id);
        release();
        await finishing;
        assert.equal(recordings.getById(rec.id), null);
        assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), foreign, 'the other file is untouched');
        assert.deepEqual(fs.readdirSync(folder).filter(f => f.startsWith(path.basename(mp4, '.mp4'))),
            [path.basename(segments.keptOriginalPath(mp4))], 'no MP4, copy or partial of the deleted recording is left');
        assert.equal(fs.existsSync(workDir), false);
        fs.unlinkSync(segments.keptOriginalPath(mp4));
    });
});

// R4-D1 (0256): 0227-0242 set 'done' before copying the kept original, so done + kept + no path proves nothing.
function legacyRow({ segmentsKept }) {
    const { rec, workDir, mp4 } = finishingRow();
    fs.mkdirSync(path.dirname(mp4), { recursive: true });
    fs.writeFileSync(mp4, 'mp4');
    recordings.setSegmentFields(rec.id, { status: 'completed', file_path: mp4, segment_state: 'done', segment_keep: 'duration unavailable', segment_original: null });
    if (!segmentsKept) fs.rmSync(workDir, { recursive: true, force: true });
    return { rec: recordings.getById(rec.id), workDir, mp4 };
}

test('R4-D1: a copy 0242 never finished (segments still in appdata) never claims another file at its name; its own original is published', async () => {
    const { rec, workDir, mp4 } = legacyRow({ segmentsKept: true });
    const foreign = Buffer.alloc(joined.length, 99); // the same size, other bytes
    fs.writeFileSync(segments.keptOriginalPath(mp4), foreign);
    await segments.recoverLegacyOriginals();
    let row = recordings.getById(rec.id);
    assert.equal(row.segment_original, null, 'not claimed');
    assert.equal(row.segment_state, 'moving', 'waits for its own copy');
    await segments.moveOne(row);
    row = recordings.getById(rec.id);
    assert.equal(row.segment_state, 'done');
    assert.notEqual(row.segment_original, segments.keptOriginalPath(mp4));
    assert.deepEqual(fs.readFileSync(row.segment_original), joined, 'its real original, under its own name');
    assert.equal(fs.existsSync(workDir), false);
    await engine.deleteRecording(rec.id);
    assert.equal(fs.existsSync(row.segment_original), false, 'its own original goes with it');
    assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), foreign, 'the other file stays');
    fs.unlinkSync(segments.keptOriginalPath(mp4));
});

test('R4-D1: a copy that finished but was never recorded (the same bytes as its segments) is claimed and deleted with it', async () => {
    const { rec, mp4 } = legacyRow({ segmentsKept: true });
    fs.writeFileSync(segments.keptOriginalPath(mp4), joined);
    await segments.recoverLegacyOriginals();
    assert.equal(recordings.getById(rec.id).segment_original, segments.keptOriginalPath(mp4));
    await engine.deleteRecording(rec.id);
    assert.equal(fs.existsSync(segments.keptOriginalPath(mp4)), false);
});

test('R4-D1: an original 0227-0241 finished (segments gone) cannot be proven: it is left in place, also on delete', async () => {
    const { rec, mp4 } = legacyRow({ segmentsKept: false });
    fs.writeFileSync(segments.keptOriginalPath(mp4), joined);
    const seen = logLines.length;
    await segments.recoverLegacyOriginals();
    assert.equal(recordings.getById(rec.id).segment_original, null);
    assert.equal(recordings.getById(rec.id).segment_state, 'done');
    assert.ok(logLines.slice(seen).some(l => l.includes(`#${rec.id}:`) && l.includes('cannot be proven')), 'reported');
    await engine.deleteRecording(rec.id);
    assert.equal(fs.existsSync(mp4), false);
    assert.ok(fs.existsSync(segments.keptOriginalPath(mp4)), 'preserved: it may be another file');
    fs.unlinkSync(segments.keptOriginalPath(mp4));
});

test('R4-D1: reopening the database after 0242 stopped mid-copy, then deleting, keeps another file at the original\'s name', async () => {
    const { rec, mp4 } = legacyRow({ segmentsKept: true });
    const foreign = Buffer.alloc(joined.length, 99);
    fs.writeFileSync(segments.keptOriginalPath(mp4), foreign);
    recordingsDbModule.__resetInitForTests();
    recordingsDbModule.initSchema(); // what a restart does first (0251-0255 claimed "<name>.ts" here)
    await engine.deleteRecording(rec.id);
    assert.deepEqual(fs.readFileSync(segments.keptOriginalPath(mp4)), foreign, 'the other file is never deleted');
    fs.unlinkSync(segments.keptOriginalPath(mp4));
});

// ---- R4-D2 (0257): a publication racing a deletion, in both orders, on every publishing path ----

/** The next .ts copy to the share writes every byte, then waits at its end until released (a barrier). */
function holdTsCopy(pattern = TS_PARTIAL) {
    let reached, release;
    const atEnd = new Promise(r => { reached = r; });
    const gate = new Promise(r => { release = r; });
    const unhook = standInCopy(pattern, async (to, sources) => {
        const done = copyHere(to, sources);
        reached();
        await gate;
        return done;
    }, { once: true });
    return { atEnd, release: () => release(), unhook, restore: () => { unhook(); release(); } };
}

/** deleteRecording's work-folder removal waits until released (the deletion is then still running). */
function holdRemoveWork() {
    const real = segments.removeWork;
    let entered, release;
    const inside = new Promise(r => { entered = r; });
    const gate = new Promise(r => { release = r; });
    replaceExport(segments, 'removeWork', async (r) => { entered(); await gate; return real(r); });
    return { inside, release: () => release(), restore: () => { replaceExport(segments, 'removeWork', real); release(); } };
}

/** Everything of recording `name` left in `folder` (MP4, .ts, partials). */
const leftIn = (folder, name) => (fs.existsSync(folder) ? fs.readdirSync(folder).filter(f => f.startsWith(name)) : []);

test('R4-D2: a kept original that finishes while the deletion is still running is removed, not recorded', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, workDir, mp4 } = finishingRow();
        const copy = holdTsCopy();
        const removal = holdRemoveWork();
        try {
            const finishing = segments.finishOne(rec);
            await copy.atEnd;
            const deleting = engine.deleteRecording(rec.id);
            await removal.inside; // the deletion awaits the work folder: the row is still there
            copy.release();
            await finishing;
            assert.equal(recordings.getById(rec.id).segment_original, null, 'the late copy did not record itself');
            removal.release();
            await deleting;
        } finally { copy.restore(); removal.restore(); }
        assert.equal(recordings.getById(rec.id), null);
        assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), [], 'no MP4, original or partial left');
        assert.equal(fs.existsSync(workDir), false);
    });
});

for (const order of ['after', 'during']) {
    test(`R4-D2: the fallback .ts that finishes ${order} the deletion is removed, not published`, async () => {
        await withTools({ ffmpeg: async () => ({ code: 1, tail: ['failed'] }) }, async () => {
            const { rec, workDir, mp4 } = finishingRow();
            recordings.setSegmentFields(rec.id, { segment_attempts: 2 }); // the last attempt: the .ts fallback
            const copy = holdTsCopy();
            const removal = order === 'during' ? holdRemoveWork() : null;
            try {
                const finishing = segments.finishOne(recordings.getById(rec.id));
                await copy.atEnd;
                const deleting = engine.deleteRecording(rec.id);
                if (removal) await removal.inside; else await deleting;
                copy.release();
                await finishing;
                if (removal) { removal.release(); await deleting; }
            } finally { copy.restore(); if (removal) removal.restore(); }
            assert.equal(recordings.getById(rec.id), null);
            assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), [], 'nothing of it on the share');
            assert.equal(fs.existsSync(workDir), false);
        });
    });
}

test('R4-D2: an MP4 moved to the share while the deletion is still running is removed, not recorded', async () => {
    const { rec, workDir, mp4 } = finishingRow();
    const away = `${mount}-away`;
    fs.renameSync(mount, away);
    try { await segments.finishOne(rec); } finally { fs.renameSync(away, mount); }
    assert.equal(recordings.getById(rec.id).segment_state, 'moving', 'waiting in appdata');
    // 0267, #289: the move's copy (its helper) is held at the end until released.
    const held = holdTsCopy(MP4_PARTIAL);
    const copying = held.atEnd;
    const release = held.release;
    const removal = holdRemoveWork();
    try {
        const moving = segments.moveOne(recordings.getById(rec.id));
        await copying;
        const deleting = engine.deleteRecording(rec.id); // it waits for the copy (0264)
        // #141/#149: retired once the share has answered its check, before anything else of the deletion.
        const owners = load('services/recordingOwners.mts');
        for (let i = 0; i < 100 && owners.owned(rec.id); i++) await new Promise(r => setTimeout(r, 10));
        assert.equal(owners.owned(rec.id), false, 'retired before the copy ends');
        release();
        await removal.inside;
        await moving;
        assert.ok(String(recordings.getById(rec.id).file_path).startsWith(workDir), 'the late move did not record itself');
        removal.release();
        await deleting;
    } finally { held.restore(); release(); removal.restore(); }
    assert.equal(recordings.getById(rec.id), null);
    assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), [], 'no MP4 or partial on the share');
});

test('R4-D2: an MP4 whose remux ends while the deletion is still running is never published', async () => {
    const { rec, mp4 } = finishingRow();
    const realFfmpeg = engine._nativeTools.ffmpeg;
    let reached, release;
    const remuxing = new Promise(r => { reached = r; });
    const gate = new Promise(r => { release = r; });
    // 0264: a deletion kills it (the signal), as it would a real ffmpeg.
    engine._nativeTools.ffmpeg = async (args, opts = {}) => {
        reached();
        await Promise.race([gate, new Promise(r => opts.signal && opts.signal.addEventListener('abort', r, { once: true }))]);
        return opts.signal && opts.signal.aborted ? { code: 255, tail: ['killed'] } : realFfmpeg(args, opts);
    };
    const removal = holdRemoveWork();
    try {
        const finishing = segments.finishOne(rec);
        await remuxing;
        const deleting = engine.deleteRecording(rec.id);
        await removal.inside; // the remux was stopped before the deletion went on
        release();
        await finishing;
        assert.notEqual(recordings.getById(rec.id).status, 'completed', 'not completed by the late remux');
        removal.release();
        await deleting;
    } finally { engine._nativeTools.ffmpeg = realFfmpeg; release(); removal.restore(); }
    assert.equal(recordings.getById(rec.id), null);
    assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), []);
});

test('DVR-1: a fully checked MP4 keeps nothing beside it', async () => {
    const { rec, workDir, mp4 } = finishingRow();
    await segments.finishOne(rec);
    const done = recordings.getById(rec.id);
    assert.equal(done.segment_keep, null);
    assert.equal(done.native_error, null);
    assert.equal(fs.existsSync(segments.keptOriginalPath(mp4)), false);
    assert.equal(fs.existsSync(workDir), false);
});

test('DVR-5: the last-resort .ts cannot be opened on the share - no uncaught error, no completed row, segments kept', async () => {
    const uncaught = [];
    const onUncaught = (err) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
        await withTools({ duration: async (f) => (f.endsWith('.partial') ? 10 : 120) }, async () => { // the MP4 comes out short
            const { rec, workDir } = finishingRow();
            // The .ts cannot be opened for writing, as on a share gone read-only.
            const restore = failTsWrites();
            try { for (let i = 0; i < 3; i++) await segments.finishOne(recordings.getById(rec.id)); } finally { restore(); }
            await sleep(50);
            const now = recordings.getById(rec.id);
            assert.deepEqual([now.status, now.segment_state], ['recording', 'finishing'], 'it waits for the share (#569)');
            assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000001.ts')), 'segments kept');
        });
    } finally {
        process.off('uncaughtException', onUncaught);
    }
    assert.deepEqual(uncaught, []);
});

test('DVR-5: a write that fails part-way removes the partial file and keeps the segments', async () => {
    await withTools({ duration: async (f) => (f.endsWith('.partial') ? 10 : 120) }, async () => {
        const { rec, workDir } = finishingRow();
        // A segment listed in the playlist that cannot be read mid-join (the appdata disk failing).
        fs.unlinkSync(path.join(workDir, 'e1', 'a000001.ts'));
        for (let i = 0; i < 3; i++) await segments.finishOne(recordings.getById(rec.id));
        const now = recordings.getById(rec.id);
        assert.equal(now.status, 'failed');
        assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000000.ts')));
        assert.deepEqual(fs.readdirSync(path.join(share, 'Fox Sports 505')).filter(f => f.startsWith(rec.segment_name)), [], 'no partial left');
    });
});

part('failover');
// ------------------------------------------------------------ failover and restart --

test('provider dies mid-recording with a backup: the same recording continues in a second epoch (no part 2)', async () => {
    B = B || await db.sources.create({ type: 'xtream', name: 'Trex', url: 'http://trex.invalid', username: 'u', password: 'p', role: 'backup', priority: 1 });
    const d = sqlite.getDb();
    if (!d.prepare('SELECT 1 FROM backup_channels WHERE source_id = ?').get(B.id)) {
        d.prepare('INSERT INTO backup_channels (source_id, stream_id, name, url_data) VALUES (?, ?, ?, ?)').run(B.id, '5001', 'Trex 5001', null);
        d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
                   VALUES (?, 's101', ?, '5001', 'exact', 'auto', 1, 100, ?)`).run(A.id, B.id, Date.now());
    }
    try {
        tuning.endGraceMs = 0;
        setBehaviour(url.A, 'dies');
        const s = due({ windowMs: 3000 });
        await until(() => captures().length === 2 && engine.listActive().some(r => r.id === s.id && r.providerId === B.id), 'continued on the backup');
        const rows = rowsOf(s.id);
        assert.equal(rows.length, 1, 'one recording, not parts');
        const rec = rows[0];
        assert.equal(rec.provider_id, B.id);
        assert.equal(rec.segment_state, 'capturing');
        assert.match(rec.error, /^Gaps: 1, \d+ s in all \(the last: the provider dropped out\)\.$/);
        assert.equal(rec.is_partial, 1);
        const second = captures()[1];
        assert.equal(second[second.length - 1], path.join(rec.work_dir, 'e2', 'archive.m3u8'), 'a new epoch in the same folder');
        assert.ok(Number(second[second.indexOf('-output_ts_offset') + 1]) > 0, 'its timeline continues after the first');
        assert.ok(fs.readFileSync(path.join(rec.work_dir, 'e1', 'archive.m3u8'), 'utf8').includes('#EXT-X-ENDLIST'), 'the first epoch is sealed');
        await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
        assert.equal(rowsOf(s.id).length, 1);
        for (const line of logLines) assert.ok(!line.includes('/u/p/'), `a log line carries a stream address: ${line}`);
    } finally {
        await db.sources.update(B.id, { enabled: false });
    }
});

// #284: a recording on a multi-provider route whose providers all refuse at the start started a new capture back to back,
// with no pause, up to 20 times (the cap #288 has since removed). Each provider now gets one immediate try (one pass round the route the run of short
// captures started on); after that a short capture waits for the next tick, as on a single-provider route.
url.C = 'http://third.invalid/live/u/p/7001.ts';
url.Bx = 'http://trex.invalid/live/u/p/5001.ts';
let C;
/** Strong8K (primary) with two backups, Trex then Third, both linked to the channel; disabled again by the returned function. */
async function threeProviders() {
    B = B || await db.sources.create({ type: 'xtream', name: 'Trex', url: 'http://trex.invalid', username: 'u', password: 'p', role: 'backup', priority: 1 });
    C = C || await db.sources.create({ type: 'xtream', name: 'Third', url: 'http://third.invalid', username: 'u', password: 'p', role: 'backup', priority: 2 });
    const d = sqlite.getDb();
    for (const [src, stream, name] of [[B, '5001', 'Trex 5001'], [C, '7001', 'Third 7001']]) {
        await db.sources.update(src.id, { enabled: true });
        if (d.prepare('SELECT 1 FROM backup_channels WHERE source_id = ?').get(src.id)) continue;
        d.prepare('INSERT INTO backup_channels (source_id, stream_id, name, url_data) VALUES (?, ?, ?, ?)').run(src.id, stream, name, null);
        d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
                   VALUES (?, 's101', ?, ?, 'exact', 'auto', 1, 100, ?)`).run(A.id, src.id, stream, Date.now());
    }
    return async () => { await db.sources.update(B.id, { enabled: false }); await db.sources.update(C.id, { enabled: false }); };
}
const inputs = () => captures().map(a => a[a.indexOf('-i') + 1]);
/** Poll without ticking (a tick would start the next capture itself). */
async function settle(cond, label, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await cond()) return; await sleep(40); }
    assert.fail(`timed out waiting for: ${label}`);
}
/** Its capture has ended and the next waits for a tick: nothing active for the schedule. */
const waiting = (id) => !engine.listActive().some(r => r.id === id);

/**
 * Every provider fails each capture early: one immediate try per provider, then one capture per tick, past the 20
 * continuations that used to end it (#288), still recording; then its stop time comes and it ends. Returns the schedule.
 */
async function failingEverywhere(kind) {
    tuning.endGraceMs = 0;
    for (const u of [url.A, url.Bx, url.C]) setBehaviour(u, kind);
    const s = due({ windowMs: 120000 });
    await engine.tick(); // starts it
    await settle(() => captures().length >= 3 && waiting(s.id), 'one capture per provider');
    await sleep(1200);
    assert.deepEqual(inputs(), [url.A, url.Bx, url.C], 'one immediate try per provider, in the route\'s order, then no more until a tick');
    for (let n = 4; n <= 24; n++) {
        await engine.tick();
        await settle(() => captures().length >= n && waiting(s.id), `capture ${n}`);
        await sleep(300);
        assert.equal(captures().length, n, `tick ${n - 3} started one capture, not more`);
    }
    assert.equal(scheduled.getById(s.id).status, 'recording', '#288: not ended by how often it was continued');
    endsNow(s.id);
    await engine.tick();
    await settle(() => scheduled.getById(s.id).status !== 'recording', 'ended at its stop time');
    await engine.tick();
    await sleep(300);
    assert.equal(captures().length, 24, 'none after its stop time');
    return s;
}

test('#284: every provider of a multi-provider route refuses at the start: one immediate try each, then one per tick; failed at its stop time', async () => {
    const done = await threeProviders();
    try {
        const s = await failingEverywhere('refuses');
        logLines.push(`#284 order: ${inputs().map(u => u.split('/')[2]).join(', ')}`);
        // #288: with every provider quarantined, each tick tries the one that failed longest ago: round the providers.
        assert.deepEqual(inputs().slice(3), Array(7).fill([url.A, url.Bx, url.C]).flat(), 'the retries go round every provider');
        const rec = rowsOf(s.id)[0];
        assert.equal(rowsOf(s.id).length, 1, 'one recording');
        await settle(() => recordings.getById(rec.id).status === 'failed', 'failed: nothing recorded');
        assert.equal(scheduled.getById(s.id).status, 'failed');
        assert.match(scheduled.getById(s.id).error, /^Recording failed/);
        assert.ok(!logLines.some(l => l.includes(`#${rec.id} ended early`) && l.includes('it ends here')), 'never ended for its count');
    } finally { await done(); }
});

test('#284: the same pause when each provider drops after writing a segment; completed with its segments at its stop time', async () => {
    const done = await threeProviders();
    try {
        const s = await failingEverywhere('dies');
        const rec = rowsOf(s.id)[0];
        assert.equal(rowsOf(s.id).length, 1, 'one recording');
        await until(() => recordings.getById(rec.id).status === 'completed', 'completed with its segments', 15000);
        assert.equal(scheduled.getById(s.id).status, 'completed');
    } finally { await done(); }
});

test('#284: a capture that ran a minute or more and then lost its provider fails over at once (no tick)', async () => {
    const done = await threeProviders();
    const realNow = Date.now;
    try {
        tuning.endGraceMs = 0;
        setBehaviour(url.A, 'dies'); // drops after 400 ms; the clock below says it ran over a minute
        const s = due({ windowMs: 600000 });
        await engine.tick();
        await settle(() => captures().length === 1, 'the first capture');
        const shift = 61 * 1000;
        Date.now = () => realNow() + shift;
        await settle(() => captures().length === 2, 'continued at once on the next provider');
        assert.deepEqual(inputs(), [url.A, url.Bx]);
        await engine.cancelScheduled(s.id);
    } finally { Date.now = realNow; await done(); }
});

test('#284: a single-provider route that refuses at the start waits for the next tick each time (unchanged)', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A, 'refuses');
    const s = due({ windowMs: 60000 });
    await engine.tick();
    await settle(() => captures().length === 1 && waiting(s.id), 'the first capture ended');
    await sleep(1200);
    assert.equal(captures().length, 1, 'not continued at once');
    await engine.tick();
    await settle(() => captures().length === 2, 'continued on the tick');
    assert.deepEqual(inputs(), [url.A, url.A]);
    await engine.cancelScheduled(s.id);
});

// #288 (Mark, 14 Nov; Opus L4): over a long outage a recording tried its provider every 15 s tick for hours (~960
// connection attempts in 4 h, which some providers flag). After backoffAfterMs of outage (10 min) it now tries at most
// once per backoffEveryMs (1 min), until a part grows again, which puts the pace back. Shortened here.
test('#288: a long outage backs off to one try per backoffEveryMs; a part that grows resets the pace', async () => {
    tuning.endGraceMs = 0;
    tuning.backoffAfterMs = 1500;
    tuning.backoffEveryMs = 2500;
    setBehaviour(url.A, 'refuses');
    const s = due({ windowMs: 60000 });
    await engine.tick();
    await settle(() => captures().length === 1 && waiting(s.id), 'the first try');
    await engine.tick();
    await settle(() => captures().length === 2 && waiting(s.id), 'inside the first stretch: every tick tries');
    await sleep(1600); // the outage is now past backoffAfterMs, the last try 1.6 s ago
    await engine.tick();
    await sleep(300);
    assert.equal(captures().length, 2, 'past backoffAfterMs: no try within backoffEveryMs of the last');
    await sleep(1000);
    await engine.tick();
    await settle(() => captures().length === 3 && waiting(s.id), 'one try once backoffEveryMs has passed');
    await engine.tick();
    await sleep(300);
    assert.equal(captures().length, 3, 'and then none again until the next one is due');
    // The provider is back for a moment: a part that writes, then dies. The outage starts again from there.
    setBehaviour(url.A, 'dies');
    await sleep(2600);
    await engine.tick();
    await settle(() => captures().length === 4 && waiting(s.id), 'a part that grew');
    setBehaviour(url.A, 'refuses');
    await engine.tick();
    await settle(() => captures().length === 5 && waiting(s.id), 'the pace is back to every tick');
    await engine.cancelScheduled(s.id);
});

// #260 (0499): on 8 Nov the São Paulo GP's capture ended 37 minutes into the race, during a guide sync, with no provider
// error and no backup provider configured. The recording was completed with what it had; nothing said why.
test('0499: a capture that ends early for no provider reason, with one provider: the same recording continues, and why is logged', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A, 'ends-once');
    const s = due({ windowMs: 20000 });
    await until(() => captures().length === 2, 'continued after the capture ended');
    const rows = rowsOf(s.id);
    assert.equal(rows.length, 1, 'one recording');
    const rec = rows[0];
    assert.equal(scheduled.getById(s.id).status, 'recording', 'not completed');
    assert.equal(rec.segment_state, 'capturing');
    const second = captures()[1];
    assert.equal(second[second.length - 1], path.join(rec.work_dir, 'e2', 'archive.m3u8'), 'a new epoch of the same recording');
    assert.match(rec.error, /^Gaps: 1, \d+ s in all \(the last: the capture ended \(ffmpeg exit 0\)\)\.$/);
    assert.ok(logLines.some(l => l.includes(`#${rec.id} ended early (ffmpeg exit 0); it continues in the same recording`)), 'why it ended is logged');
    await engine.cancelScheduled(s.id);
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
    assert.equal(captures().length, 2, 'a requested stop is not continued');
});

part('stall');
// #274 (D-10): the stall check skipped every route without a backup, so a single-provider capture whose provider went
// silent without closing sat there until the hard stop. Now every part has its own watchdog; with one provider a stall
// ends the part and 0499's continuation resumes it on the same provider.
test('#274: a single-provider capture that goes silent is noticed, ended, and continues in a new epoch on the same provider', async () => {
    tuning.endGraceMs = 0;
    // 2.5 s, not 1.5: the first test of its process (since the split) on a loaded gate could see its part stall and end
    // before it looked (Mac gate, 8 Dec: "its part is watched", 0 !== 1).
    tuning.stallMs = 2500;
    tuning.stallCheckMs = 250; // sampled well inside the limit (0576 review L6)
    setBehaviour(url.A, 'stall');
    const s = due({ windowMs: 60000 });
    // Looked at as soon as the engine has the part (spawnEpoch starts its watchdog with it), not once the fake ffmpeg
    // has started and written its first segment, which a loaded machine can take most of stallMs to do.
    await until(() => engine.listActive().some(r => r.id === s.id), 'started');
    assert.equal(engine._stallWatchCount(), 1, 'its part is watched');
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
    setBehaviour(url.A, 'ok'); // the next run (the fake reads this when it starts) is healthy
    await until(() => captures().length === 2 && engine.listActive().some(r => r.id === s.id), 'continued after the stall', 15000);
    const rows = rowsOf(s.id);
    assert.equal(rows.length, 1, 'one recording');
    const rec = recordings.getById(rows[0].id);
    assert.equal(rec.segment_state, 'capturing');
    assert.equal(scheduled.getById(s.id).status, 'recording');
    assert.deepEqual(inputs(), [url.A, url.A], 'the same provider');
    assert.equal(captures()[1][captures()[1].length - 1], path.join(rec.work_dir, 'e2', 'archive.m3u8'), 'a new epoch of the same recording');
    assert.match(rec.error, /^Gaps: 1, \d+ s in all \(the last: the capture ended \(no data; .*\)\)\.$/);
    assert.ok(logLines.some(l => new RegExp(`#${rec.id} has had no data for \\d+s; ending this part`).test(l)), 'the stall is logged (no provider name with one)');
    assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 0, '#304: a stall on the only provider stays out of its breaker');
    assert.equal(engine._stallWatchCount(), 1, 'one watchdog: the first part\'s went with it');
    // The first part's watchdog cannot act on the second: two more stall windows pass and it records on.
    const stallLines = logLines.filter(l => /has had no data/.test(l)).length;
    await sleep(2 * tuning.stallMs + 1000);
    assert.equal(captures().length, 2, 'no further run');
    assert.ok(engine.listActive().some(r => r.id === s.id), 'the second part still records');
    assert.equal(logLines.filter(l => /has had no data/.test(l)).length, stallLines, 'no further stall');
    await engine.cancelScheduled(s.id);
    assert.equal(engine._stallWatchCount(), 0, 'a cancel leaves no watchdog');
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
});

// Latent crash behind #274's CI failure: "q" written to a non-feed capture whose ffmpeg had already exited raised EPIPE on
// stdin with no listener (the listener was attached only with a feed), an uncaught exception that takes the server down.
test('#274: asking a capture to stop after its ffmpeg exited does not raise an uncaught EPIPE', async () => {
    tuning.endGraceMs = 0;
    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    const prior = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException'); // node:test would otherwise fail the run on its own handler
    process.on('uncaughtException', onUncaught);
    try {
        const s = due({ windowMs: 60000 });
        await until(() => captures().length === 1 && engine._activeEntry(s.id), 'recording');
        const entry = engine._activeEntry(s.id);
        entry.proc.kill('SIGKILL');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); // blocks the loop: ffmpeg is gone, the server has not noticed
        engine._askToStop(entry); // the pipe is dead but looks open: the write must not become an uncaught error
        await sleep(300);
        assert.deepEqual(uncaught.map(e => e.message), [], 'no uncaught error');
        await engine.cancelScheduled(s.id);
    } finally {
        process.removeListener('uncaughtException', onUncaught);
        for (const l of prior) process.on('uncaughtException', l);
    }
});

// #304 (Mark, 14 Nov): a stall on a channel's only provider counted toward that provider's breaker (#274), so stalls on
// two channels within 5 min showed the provider down on Status and sent the providerDown notice. They no longer count.
test('#304: single-provider stalls on two channels leave the provider up and send no providerDown notice', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 400;
    tuning.stallCheckMs = 100;
    const notify = load('services/notify.mts');
    const realDown = notify.providerDown;
    const notices = [];
    replaceExport(notify, 'providerDown', (...a) => { notices.push(a); });
    const url2 = 'http://strong.invalid/live/u/p/102.ts';
    const d = sqlite.getDb();
    d.prepare(`INSERT OR IGNORE INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_2', 'live', 'Fox Sports 506', 'Sport', 0, 2, 's102', ?)`).run(`${A.id}:pos_2`, A.id, url2);
    try {
        setBehaviour(url.A, 'stall');
        setBehaviour(url2, 'stall');
        const one = due({ windowMs: 60000 });
        const now = Date.now();
        const two = scheduled.create({ title: `Match ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 's102',
            channel_name: 'Fox Sports 506', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
            pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
        const stalls = (id) => logLines.filter(l => l.includes(`#${rowsOf(id)[0]?.id} has had no data`)).length;
        await until(() => stalls(one.id) >= 2 && stalls(two.id) >= 2, 'each channel stalled twice', 20000);
        assert.equal(routing.providerState(A.id), 'up', 'the provider is not down');
        assert.equal(routing.snapshot().providers.find(p => p.id === A.id).state, 'up', 'Status shows it up');
        assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 0, 'nothing counted toward its breaker');
        assert.deepEqual(notices, [], 'no providerDown notice');
        assert.ok(!logLines.some(l => l.includes('Strong8K is down')), 'no "down" line');
        // Regression guard: a real failure noted the multi-route way still counts and still trips it.
        routing.noteFailure({ providerId: A.id, channelKey: 's101' }, 's101');
        routing.noteFailure({ providerId: A.id, channelKey: 's102' }, 's102');
        assert.equal(routing.providerState(A.id), 'down', 'failures noted by noteFailure still trip the breaker');
        assert.equal(notices.length, 1, 'and send the notice');
        await engine.cancelScheduled(one.id);
        await engine.cancelScheduled(two.id);
    } finally {
        replaceExport(notify, 'providerDown', realDown);
        d.prepare("DELETE FROM playlist_items WHERE source_id = ? AND item_id = 'pos_2'").run(A.id);
    }
});

test('#274: a stalled part that ignores "q" is killed; asked to stop meanwhile, it is not continued', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 1000;
    tuning.stallCheckMs = 250;
    setBehaviour(url.A, 'stall-deaf');
    const s = due({ windowMs: 60000 });
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
    const rec = rowsOf(s.id)[0];
    await settle(() => logLines.some(l => l.includes(`#${rec.id} has had no data`)), 'the stall noticed', 10000);
    assert.equal(engine._stallWatchCount(), 0, 'the watchdog has done its work');
    // Still running (it ignores "q"): the cancel arrives before the stall's kill, so the exit is a requested stop.
    assert.ok(engine.listActive().some(r => r.id === s.id), 'not exited yet');
    await engine.cancelScheduled(s.id);
    assert.equal(scheduled.getById(s.id).status, 'cancelled');
    await sleep(1200);
    await engine.tick();
    assert.equal(captures().length, 1, 'a stop that was asked for is never continued');
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished with what it had', 10000);
});

test('#274: a delete or a container stop leaves no watchdog for the part', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 60000 });
    await until(() => engine.listActive().some(r => r.id === s.id), 'recording');
    assert.equal(engine._stallWatchCount(), 1);
    await engine.stopAllActive(3000, { forRestart: true });
    assert.equal(engine._stallWatchCount(), 0, 'left to resume: no watchdog');
    engine._reconcileOnStartup();
    await until(() => captures().length === 2 && engine.listActive().some(r => r.id === s.id), 'resumed');
    assert.equal(engine._stallWatchCount(), 1, 'the resumed part has its own');
    await engine.deleteRecording(rowsOf(s.id)[0].id);
    assert.equal(engine._stallWatchCount(), 0, 'a delete leaves none');
});

// Audit (Dec 2026, 0912; Codex medium): the stop's timers are pinned on a controlled clock in recording-stop-timers.test.js;
// here, on a real capture, a stop resolves only once the capture has closed.
test('a stop resolves once its capture has closed', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 60000 });
    await until(() => engine.listActive().some(r => r.id === s.id), 'recording');
    const { proc } = engine._activeEntry(s.id);
    let closed = false;
    proc.once('close', () => { closed = true; });
    await engine.stopAllActive(3000, { forRestart: true });
    assert.equal(closed, true, 'the capture closed before the stop resolved');
    assert.ok(proc.exitCode !== null || proc.signalCode !== null);
});

// 0576 review (Opus M1): every stall used up one of the recording's 20 resumes, never given back, so a provider that
// pauses now and then over a long event ended the recording for good at its 21st pause (before 0576 the pauses only
// left gaps). #288 removed the cap; this still pins that such a run is continued at once each time.
test('#274: more than 20 stalls, each after a run of at least resumeAtOnceAfterMs, leave the recording recording', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 300;
    tuning.stallCheckMs = 50;
    tuning.resumeAtOnceAfterMs = 200; // below stallMs: every stalled part has run at least this long
    setBehaviour(url.A, 'stall');
    const s = due({ windowMs: 120000 });
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
    const rec = rowsOf(s.id)[0];
    // Ticking as the scheduler does (which would also start a part that waited for one).
    await until(() => captures().length >= 24, '23 stalls continued', 40000);
    assert.ok(!logLines.some(l => l.includes(`#${rec.id} ended early`) && l.includes('it ends here')), 'the cap was not reached');
    assert.equal(scheduled.getById(s.id).status, 'recording');
    assert.equal(recordings.getById(rec.id).segment_state, 'capturing');
    assert.match(recordings.getById(rec.id).error, /^Gaps: (2[3-9]|[3-9]\d),/);
    await engine.cancelScheduled(s.id);
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
});

// #288 (Mark, 14 Nov): a recording whose captures kept ending early was ended for good at its 21st continuation
// (MAX_SEGMENT_RESUMES), however long its window still ran. It now keeps trying, paced as before, until its stop time.
test('#288: a recording whose parts keep failing short is continued more than 20 times and ends only at its stop time', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 300;
    tuning.stallCheckMs = 50; // resumeAtOnceAfterMs stays 1 min: each part is short, continued on the next tick
    setBehaviour(url.A, 'stall');
    const s = due({ windowMs: 120000 });
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
    const rec = rowsOf(s.id)[0];
    await until(() => captures().length >= 24, 'continued past 20 times', 40000);
    assert.equal(scheduled.getById(s.id).status, 'recording', 'still recording');
    assert.equal(recordings.getById(rec.id).segment_state, 'capturing');
    assert.ok(!logLines.some(l => l.includes(`#${rec.id} ended early`) && l.includes('it ends here')), 'never ended for its count');
    endsNow(s.id); // its stop time comes
    await until(() => scheduled.getById(s.id).status !== 'recording', 'ended at its stop time', 10000);
    assert.equal(scheduled.getById(s.id).status, 'completed', 'with its segments');
});

// 0576 review (Opus M2): the stall watch summed the epoch folder (a readdir and a stat per segment) every 5 s for every
// recording, on the event loop that serves live HLS; a 6 h epoch has over 5,000 segments. It now asks a few stats.
test('#274: captureGrowth is captureBytes\' sum, and a sample costs a few stats however many segments the epoch has', () => {
    const dir = fs.mkdtempSync(path.join(sandbox, 'growth-'));
    const name = (i) => `a${String(i).padStart(6, '0')}.ts`;
    const state = {};
    const write = (file, bytes) => fs.writeFileSync(path.join(dir, file), Buffer.alloc(bytes));
    assert.equal(segments.captureGrowth(dir, state), 0, 'nothing yet');
    // As ffmpeg writes with temp_file: the segment grows under .tmp, is renamed, the playlist is rewritten.
    let playlist = '#EXTM3U\n';
    for (let i = 0; i < 3000; i++) {
        write(`${name(i)}.tmp`, 100 + (i % 7));
        if (i % 500 === 0) assert.equal(segments.captureGrowth(dir, state), segments.captureBytes(dir), `while ${i} is written`);
        fs.renameSync(path.join(dir, `${name(i)}.tmp`), path.join(dir, name(i)));
        playlist += `#EXTINF:4.0,\n${name(i)}\n`;
        fs.writeFileSync(path.join(dir, 'archive.m3u8'), playlist);
        if (i % 40 === 0) assert.equal(segments.captureGrowth(dir, state), segments.captureBytes(dir), `after ${i}`);
    }
    assert.equal(segments.captureGrowth(dir, state), segments.captureBytes(dir));
    // A writer without temp_file grows the newest segment in place: still seen.
    write(name(3000), 10);
    const before = segments.captureGrowth(dir, state);
    write(name(3000), 500);
    assert.equal(segments.captureGrowth(dir, state), before + 490, 'the newest segment grew in place');
    assert.equal(segments.captureGrowth(dir, state), segments.captureBytes(dir));
    // The cost of a sample on a 3,001-segment epoch: a handful of stats, no readdir.
    const counted = countFsCalls(dir, () => segments.captureGrowth(dir, state));
    assert.ok(counted <= 4, `${counted} fs calls`);
    write(`${name(3001)}.tmp`, 70);
    assert.equal(segments.captureGrowth(dir, state), segments.captureBytes(dir), 'the next segment being written');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('#274: the stall watch of a recording whose epoch holds thousands of segment files does a few fs calls per sample', async () => {
    tuning.stallCheckMs = 250;
    const s = due({ windowMs: 60000 });
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1 && engine.listActive().some(r => r.id === s.id), 'recording');
    const epoch = path.join(rowsOf(s.id)[0].work_dir, 'e1');
    // Segment-named files a 6 h epoch would hold (numbered out of the capture's way, which goes on writing its own).
    for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(epoch, `a9${String(i).padStart(6, '0')}.ts`), 'x');
    let calls = 0;
    await countFsCallsAsync(epoch, async () => { await sleep(1100); }, (n) => { calls = n; }); // about four samples
    // captureBytes: a readdir and 3,000+ stats per sample. captureGrowth: the newest segment and the few after it
    // (the fake writes one every 60 ms), the one being written, the playlist.
    assert.ok(calls > 0, 'it was sampled');
    assert.ok(calls < 300, `${calls} fs calls in the epoch folder in about four samples`);
    await engine.cancelScheduled(s.id);
});

part('main');
/** fs calls (stat, lstat, readdir, sync or not) on paths inside `dir` while `work` runs. */
const FS_NAMES = ['statSync', 'lstatSync', 'readdirSync', 'existsSync', 'stat', 'lstat', 'readdir'];
function patchFs(dir, onCall) {
    const saved = {};
    const inside = (p) => typeof p === 'string' && (p === dir || p.startsWith(dir + path.sep));
    for (const k of FS_NAMES) {
        saved[k] = fs[k];
        fs[k] = function (p, ...rest) { if (inside(p)) onCall(); return saved[k].call(this, p, ...rest); };
    }
    const savedP = {};
    for (const k of ['stat', 'lstat', 'readdir']) {
        savedP[k] = fs.promises[k];
        fs.promises[k] = function (p, ...rest) { if (inside(p)) onCall(); return savedP[k].call(this, p, ...rest); };
    }
    return () => { Object.assign(fs, saved); Object.assign(fs.promises, savedP); };
}
function countFsCalls(dir, work) {
    let n = 0;
    const restore = patchFs(dir, () => n++);
    try { work(); } finally { restore(); }
    return n;
}
async function countFsCallsAsync(dir, work, done) {
    let n = 0;
    const restore = patchFs(dir, () => n++);
    try { await work(); } finally { restore(); }
    done(n);
}

/** A schedule and a segmented row as a server that stopped mid-recording left them. */
function leftByACrash({ windowMs }) {
    const s = due({ windowMs });
    const rec = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: s.channel_name, channel_logo: null,
        source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() - 60000, part: 1 });
    const workDir = segments.workDirFor(rec.id);
    fs.mkdirSync(path.join(workDir, 'e1'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'e1', 'a000000.ts'), Buffer.alloc(3000));
    fs.writeFileSync(path.join(workDir, 'e1', 'archive.m3u8'),
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.000000,\na000000.ts\n');
    recordings.setSegmentFields(rec.id, { work_dir: workDir, file_path: path.join(workDir, 'recording.m3u8'), segment_state: 'capturing',
        segment_name: `${s.title} - 2026-10-16 19-30`, segment_folder: 'Fox Sports 505' });
    scheduled.setStatus(s.id, 'recording', { recording_id: rec.id });
    return { s, rec: recordings.getById(rec.id), workDir };
}

test('server restart mid-recording: the same recording continues in a new epoch, the gap noted', async () => {
    tuning.endGraceMs = 0;
    const { s, rec, workDir } = leftByACrash({ windowMs: 20000 });
    engine._reconcileOnStartup();
    assert.ok(fs.readFileSync(path.join(workDir, 'e1', 'archive.m3u8'), 'utf8').includes('#EXT-X-ENDLIST'), 'sealed');
    assert.equal(scheduled.getById(s.id).status, 'recording', 'not failed, as it used to be');
    await until(() => captures().length === 1, 'resumed');
    const args = captures()[0];
    assert.equal(args[args.length - 1], path.join(workDir, 'e2', 'archive.m3u8'));
    assert.equal(args[args.indexOf('-output_ts_offset') + 1], '4.000');
    const now = recordings.getById(rec.id);
    assert.equal(now.segment_state, 'capturing');
    assert.match(now.error, /the server restarted/);
    assert.equal(rowsOf(s.id).length, 1);
    await engine.cancelScheduled(s.id);
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
    assert.equal(scheduled.getById(s.id).status, 'cancelled');
});

// 2-RECORDING F4: the recording was marked as ended and its schedule in a write of its own, so a kill between the two
// left the schedule 'recording' for a recording that was fine, and the next start reported a failure.
for (const [label, segments_, ends] of [['with segments', true, 'finishing'], ['with nothing recorded', false, 'failed']]) {
    test(`a recording and its schedule end in one write (${label})`, async () => {
        tuning.endGraceMs = 0;
        const { s, rec, workDir } = leftByACrash({ windowMs: -500 });
        if (!segments_) fs.rmSync(path.join(workDir, 'e1'), { recursive: true });
        const d = sqlite.getDb();
        d.exec(`CREATE TRIGGER killed_between BEFORE UPDATE OF status ON scheduled_recordings WHEN OLD.id = ${s.id}
                BEGIN SELECT RAISE(ABORT, 'killed here'); END`);
        try {
            try { await engine._reconcileOnStartup(); } catch (err) { assert.match(err.message, /killed here/); }
            assert.equal(recordings.getById(rec.id).segment_state, 'capturing', 'the recording is not ended without its schedule');
        } finally { d.exec('DROP TRIGGER killed_between'); }
        engine._reconcileOnStartup(); // the next start ends both
        assert.equal(recordings.getById(rec.id).segment_state, ends);
        assert.equal(scheduled.getById(s.id).status, segments_ ? 'completed' : 'failed');
    });
}

// Codex round 1 on the Recording conversion (high): the schedule was marked recording before its epoch folder was made (and
// a resume left the queue before it), so a folder that could not be made left a recording nobody ran, holding a provider.
async function whileNoEpochFolder(run) {
    const real = fs.mkdirSync;
    let refused = 0;
    fs.mkdirSync = (p, ...a) => { if (/[\\/]rec-\d+[\\/]e\d+$/.test(p)) { refused++; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); } return real(p, ...a); };
    try { await run(); } finally { fs.mkdirSync = real; }
    assert.ok(refused > 0, 'a folder was refused');
}

test('a recording whose folder cannot be made when it starts holds no provider, and records once it can', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 20000 });
    await whileNoEpochFolder(async () => {
        await engine.tick();
        assert.equal(captures().length, 0);
        assert.deepEqual(engine.listActive().map(r => r.id), [], 'no provider connection is counted for it');
        await engine.tick();
        assert.equal(rowsOf(s.id).length, 1, 'one row, however many tries');
    });
    await until(() => captures().length === 1, 'recording once the folder can be made');
    assert.equal(rowsOf(s.id).length, 1);
    assert.ok(engine._activeEntry(s.id));
    await engine.cancelScheduled(s.id);
});

test('a recording that never gets its folder fails at its stop time, and can be cancelled before', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 1500 }), c = due({ windowMs: 20000 });
    await whileNoEpochFolder(async () => {
        await engine.tick();
        await engine.cancelScheduled(c.id);
        assert.equal(scheduled.getById(c.id).status, 'cancelled');
        await until(() => scheduled.getById(s.id).status === 'failed', 'failed at its stop time', 6000);
    });
    for (const id of [s.id, c.id]) assert.equal(rowsOf(id)[0].status, 'failed');
});

test('a recording that goes on after an outage stays queued when its next folder cannot be made', async () => {
    tuning.endGraceMs = 0;
    const { s, rec } = leftByACrash({ windowMs: 20000 });
    engine._reconcileOnStartup();
    await whileNoEpochFolder(async () => {
        await engine.tick();
        assert.ok(engine._continuations.has(s.id), 'still queued');
        assert.deepEqual(engine.listActive().map(r => r.id), []);
        assert.equal(recordings.getById(rec.id).error, null, 'no gap is noted for a try that did not start');
    });
    await until(() => captures().length === 1, 'continued');
    assert.match(recordings.getById(rec.id).error, /^Gaps: 1, /);
    await engine.cancelScheduled(s.id);
});

// Codex round 2 (high): the stop time was read after ffmpeg ran, so a failed read left the capture running and queued at once.
test('a stop time that cannot be read when a part starts: it is never both running and queued', async () => {
    tuning.endGraceMs = 0;
    const { s } = leftByACrash({ windowMs: 20000 });
    engine._reconcileOnStartup();
    const real = scheduled.getById;
    let failed = false;
    scheduled.getById = function (...a) {
        if (!failed && /spawnEpoch/.test(new Error().stack)) { failed = true; throw new Error('database is locked'); }
        return real.apply(this, a);
    };
    try { await engine.tick(); } finally { scheduled.getById = real; }
    assert.ok(failed, 'the read failed');
    assert.ok(!(engine._activeEntry(s.id) && engine._continuations.has(s.id)), 'not both');
    await until(() => captures().length === 1 && engine._activeEntry(s.id), 'it goes on');
    assert.ok(engine._activeEntry(s.id).hardStopTimer, 'with its stop armed');
    assert.ok(!engine._continuations.has(s.id));
    await engine.cancelScheduled(s.id);
});

// Failure tests, d3_full_mid (high): on a full appdata ffmpeg leaves an empty list beside whole pieces, and the recording
// was called empty and deleted.
const pieceNames = (workDir) => fs.existsSync(path.join(workDir, 'e1')) ? fs.readdirSync(path.join(workDir, 'e1')).filter(f => /^a\d+\.ts$/.test(f)).sort() : [];
function withLostList({ list = '', windowMs = 20000 } = {}) {
    const left = leftByACrash({ windowMs });
    for (const i of [1, 2]) fs.writeFileSync(path.join(left.workDir, 'e1', `a00000${i}.ts`), Buffer.alloc(3000));
    fs.writeFileSync(path.join(left.workDir, 'e1', 'archive.m3u8'), list);
    return left;
}
const CUT_LIST = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.000000,\na000000.ts\n#EXTINF:4.0';

for (const [label, list] of [['empty', ''], ['only its first line', '#EXTM3U\n'], ['cut off', CUT_LIST]]) {
    test(`a recording that ends with pieces on disk and a list that is ${label} is finished with every piece`, async () => {
        const { s, rec, workDir } = withLostList({ list });
        scheduled.setStatus(s.id, 'cancelled', { recording_id: rec.id });
        engine._reconcileOnStartup();
        const listed = segments.epochs(workDir).map(e => segments.epochSegmentCount(e.dir));
        await until(() => recordings.getById(rec.id).status !== 'recording', 'finished', 10000);
        assert.deepEqual(listed, [3], 'all three are listed');
        assert.equal(recordings.getById(rec.id).status, 'completed');
        assert.equal(recordings.getById(rec.id).duration_sec, 12);
    });
}

test('pieces whose list cannot be made again (appdata still full) are kept, and finished once it can', async () => {
    const { s, rec, workDir } = withLostList();
    scheduled.setStatus(s.id, 'cancelled', { recording_id: rec.id });
    const real = fs.writeFileSync;
    fs.writeFileSync = (p, ...a) => { if (/archive\.m3u8\.tmp$/.test(p)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return real(p, ...a); };
    try {
        engine._reconcileOnStartup();
        const from = logLines.length;
        await engine._owners.whenSwept();
        for (let i = 0; i < 5; i++) { await segments.processQueue(); await sleep(20); }
        const said = logLines.slice(from).filter(l => /ENOSPC/.test(l));
        assert.equal(said.length, 1, `once, not at every try: ${said.join(' | ')}`); // Codex round 3 (low)
        assert.equal(pieceNames(workDir).length, 3, 'nothing is deleted');
        assert.equal(recordings.getById(rec.id).segment_state, 'finishing', 'it waits');
    } finally { fs.writeFileSync = real; }
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished once there is room', 10000);
    assert.equal(recordings.getById(rec.id).duration_sec, 12);
});

test('a work folder that cannot be read is not taken for an empty one', async () => {
    const { s, rec, workDir } = withLostList();
    scheduled.setStatus(s.id, 'cancelled', { recording_id: rec.id });
    const real = fs.readdirSync;
    fs.readdirSync = (p, ...a) => { if (String(p).startsWith(workDir)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); return real(p, ...a); };
    try { engine._reconcileOnStartup(); await segments.processQueue(); await sleep(50); } finally { fs.readdirSync = real; }
    assert.equal(pieceNames(workDir).length, 3, 'nothing is deleted');
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished once it can be read', 10000);
});

test('a recording that goes on after its list was lost starts where its pieces end', async () => {
    tuning.endGraceMs = 0;
    const { s, workDir } = withLostList();
    engine._reconcileOnStartup();
    await until(() => captures().length === 1, 'resumed');
    const args = captures()[0];
    assert.equal(args[args.indexOf('-output_ts_offset') + 1], '12.000');
    assert.equal(segments.epochSegmentCount(path.join(workDir, 'e1')), 3);
    await engine.cancelScheduled(s.id);
});

test('pieces taken out on purpose (the placeholder) are not listed again, and nothing is taken out by a list made again', () => {
    const { rec, workDir } = withLostList();
    const e1 = path.join(workDir, 'e1');
    segments.sealEpoch(e1);
    assert.equal(segments.epochSegmentCount(e1), 3);
    assert.equal(segments.trimEpoch(e1, 1), false, 'its lengths are estimates');
    assert.equal(segments.discardEpoch(rec.id, e1), false);
    assert.equal(pieceNames(workDir).length, 3);
    const text = fs.readFileSync(path.join(e1, 'archive.m3u8'), 'utf8');
    for (const [take, left] of [[() => segments.trimEpoch(e1, 1), 2], [() => segments.discardEpoch(rec.id, e1), 0]]) {
        fs.writeFileSync(path.join(e1, 'archive.m3u8'), text.replace('#PIGTV-RELISTED\n', ''));
        const unlink = fs.unlinkSync;
        fs.unlinkSync = () => { throw new Error('EBUSY'); };
        try { assert.equal(take(), true); } finally { fs.unlinkSync = unlink; }
        segments.sealEpoch(e1);
        assert.equal(segments.epochSegmentCount(e1), left);
    }
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

// Failure tests, d6_share_fills_while_finishing: a share with room above the minimum but not for the file used up the three
// tries in 40 s, and the recording was failed for good, its pieces left in appdata.
const shareHasRoom = (freeBytes) => {
    const shareFs = load('services/shareFs.mts'), real = shareFs.statfs;
    replaceExport(shareFs, 'statfs', async () => ({ freeBytes: freeBytes(), totalBytes: 1e12 }));
    return () => replaceExport(shareFs, 'statfs', real);
};

test('a share without room for the finished file: it waits, others are finished meanwhile, and it goes there once there is room', async () => {
    let free = 4999; // the pieces are 5000 bytes
    const restore = shareHasRoom(() => free);
    let remuxes = 0;
    await engine._owners.whenSwept(); // the queue's own first run, begun at init, is over
    await sleep(100);
    try {
        await withTools({ ffmpeg: async (args) => { remuxes++; fs.writeFileSync(args[args.length - 1], Buffer.alloc(5000)); return { code: 0, tail: [] }; } }, async () => {
            const { rec, workDir, mp4 } = finishingRow();
            for (let i = 0; i < 6; i++) await segments.processQueue();
            let row = recordings.getById(rec.id);
            assert.equal(row.segment_state, 'finishing', row.error);
            assert.equal(remuxes, 0, 'no remux is begun for nothing');
            assert.equal(row.segment_attempts || 0, 0, 'and none is counted');
            assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000001.ts')));
            const small = finishingRow();
            fs.writeFileSync(path.join(small.workDir, 'e1', 'a000000.ts'), Buffer.alloc(100, 1));
            await segments.processQueue();
            assert.equal(recordings.getById(small.rec.id).status, 'completed', 'a smaller one behind it is finished');
            free = 1e9;
            await segments.processQueue();
            row = recordings.getById(rec.id);
            assert.equal(row.status, 'completed');
            assert.equal(row.file_path, mp4);
        });
    } finally { restore(); }
});

// Codex round 3 (high): with nothing free at all the write test fails, and the share counted as read-only, not as full.
test('a last-resort copy waits for a share with nothing free at all, and goes there once there is room', async () => {
    const { rec, workDir, mp4 } = finishingRow();
    recordings.setSegmentFields(rec.id, { segment_attempts: 3 });
    const shareFs = load('services/shareFs.mts');
    const full = async () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
    for (const op of ['writeProbe', 'mkdir']) {
        const real = shareFs[op], exists = shareFs.exists;
        replaceExport(shareFs, op, full);
        if (op === 'mkdir') replaceExport(shareFs, 'exists', async (f, ...a) => (f === path.dirname(mp4) ? false : exists(f, ...a)));
        try { await segments.finishOne(recordings.getById(rec.id)); } finally { replaceExport(shareFs, op, real); replaceExport(shareFs, 'exists', exists); }
        assert.equal(recordings.getById(rec.id).segment_state, 'finishing', `${op}: ${recordings.getById(rec.id).error}`);
    }
    assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000001.ts')));
    await segments.finishOne(recordings.getById(rec.id));
    assert.equal(recordings.getById(rec.id).status, 'completed');
});

test('a share that fills up during the remux, or during the last-resort copy, does not use up the tries', async () => {
    const full = { code: 1, tail: ['av_interleaved_write_frame(): No space left on device', 'Conversion failed!', 'x', 'y', 'z'] };
    const { rec, workDir, mp4 } = finishingRow();
    await withTools({ ffmpeg: async () => full }, async () => {
        for (let i = 0; i < 5; i++) await segments.finishOne(recordings.getById(rec.id));
    });
    assert.equal(recordings.getById(rec.id).segment_state, 'finishing');
    assert.equal(recordings.getById(rec.id).segment_attempts, 0);
    recordings.setSegmentFields(rec.id, { segment_attempts: 3 }); // its MP4 could not be made: the .ts is next
    const shareFs = load('services/shareFs.mts'), real = shareFs.copyInto;
    replaceExport(shareFs, 'copyInto', async () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); });
    try { for (let i = 0; i < 2; i++) await segments.finishOne(recordings.getById(rec.id)); } finally { replaceExport(shareFs, 'copyInto', real); }
    assert.equal(recordings.getById(rec.id).segment_state, 'finishing', recordings.getById(rec.id).error);
    assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000001.ts')));
    await segments.finishOne(recordings.getById(rec.id));
    assert.equal(recordings.getById(rec.id).status, 'completed');
    assert.equal(recordings.getById(rec.id).file_path, mp4.replace(/mp4$/, 'ts'));
});

// #514: the sandbox is one disk, where no stereo track is made: this says the recordings folder is on `answer` (another one).
const recordingsDisk = (answer = async () => 'another disk') => {
    const shareFs = load('services/shareFs.mts'), real = shareFs.device;
    replaceExport(shareFs, 'device', answer);
    return () => replaceExport(shareFs, 'device', real);
};
const DOLBY = async () => ({ video: 'h264', audio: 'eac3', audioChannels: 6 });

// #514, Codex round 1 (high): where only the Dolby file fits, every try was the bigger one again, for ever.
test('a share with room for a Dolby recording but not for its stereo track too finishes it without that track', async () => {
    const { rec, mp4 } = finishingRow();
    const runs = [], restore = recordingsDisk();
    await withTools({
        codecs: DOLBY,
        ffmpeg: async (args) => {
            const stereo = args.includes('-c:a:1');
            runs.push(stereo);
            fs.writeFileSync(args.at(-1), stereo ? 'cut off' : 'whole');
            return stereo ? { code: 1, tail: ['av_interleaved_write_frame(): No space left on device'] } : { code: 0, tail: [] };
        }
    }, () => segments.finishOne(recordings.getById(rec.id))).finally(restore);
    assert.deepEqual(runs, [true, false]);
    const row = recordings.getById(rec.id);
    assert.equal(row.status, 'completed');
    assert.equal(row.file_path, mp4);
    assert.equal(fs.readFileSync(mp4, 'utf8'), 'whole');
});

// #514, Codex round 2 (high): a full disk and a silent share give the attempt back, so the stereo track was tried again for ever.
for (const [label, fail] of [
    ['a share that never answers the hiding', { hideStereo: 'hang' }],
    ['a share that is full at the publishing link', { link: 'full' }],
    ['a server stopped during the first try', { ffmpeg: 'stopped' }]
]) {
    test(`the stereo track is tried once: ${label} leaves the recording finished with its Dolby sound alone`, async () => {
        const shareFs = load('services/shareFs.mts');
        const { rec, workDir, mp4 } = finishingRow();
        const runs = [], partials = [], restore = recordingsDisk();
        let settle, trouble = true;
        const settled = new Promise(r => { settle = r; });
        const real = { hideStereo: shareFs.hideStereo, link: shareFs.link };
        replaceExport(shareFs, 'hideStereo', async () => {
            if (fail.hideStereo) throw Object.assign(new Error('did not answer'), { code: 'SHARE_UNRESPONSIVE', sent: true, settled });
            return true;
        });
        replaceExport(shareFs, 'link', async (...a) => {
            if (fail.link && runs.at(-1)) throw Object.assign(new Error('ENOSPC: no space left on device, link'), { code: 'ENOSPC' });
            return real.link(...a);
        });
        try {
            await withTools({
                codecs: DOLBY,
                ffmpeg: async (args) => {
                    runs.push(args.includes('-c:a:1'));
                    partials.push(args.at(-1));
                    fs.writeFileSync(args.at(-1), 'an MP4');
                    if (fail.ffmpeg && trouble) throw Object.assign(new Error('stopped'), { code: 'SHARE_UNRESPONSIVE' }); // the attempt is given back, as after a restart
                    return { code: 0, tail: [] };
                }
            }, async () => {
                await segments.finishOne(recordings.getById(rec.id));
                assert.equal(recordings.getById(rec.id).segment_state, 'finishing');
                assert.equal(recordings.getById(rec.id).segment_attempts, 0);
                trouble = false;
                if (fail.hideStereo) assert.ok(fs.existsSync(partials[0]), 'the first file is held while the late call may still write it');
                await segments.finishOne(recordings.getById(rec.id)); // the late call is still out
            });
            assert.deepEqual(runs, [true, false]);
            assert.notEqual(partials[0], partials[1], 'a file of its own');
            assert.equal(recordings.getById(rec.id).status, 'completed', recordings.getById(rec.id).error);
            assert.equal(recordings.getById(rec.id).file_path, mp4);
            assert.equal(fs.existsSync(workDir), false);
            settle();
            await until(() => !fs.existsSync(partials[0]), 'the first file goes', 5000);
            assert.deepEqual(sqlite.getDb().prepare('SELECT path FROM recording_cleanup WHERE path = ?').all(partials[0]), []);
        } finally { settle(); restore(); for (const op of Object.keys(real)) replaceExport(shareFs, op, real[op]); }
    });
}

test('#522: a full share still holding an earlier copy of the recording is said to, until the call that never answered has ended', async () => {
    const shareFs = load('services/shareFs.mts'), hide = shareFs.hideStereo;
    const { rec, workDir, mp4 } = finishingRow();
    let free = 1e9, settle;
    const settled = new Promise(r => { settle = r; }), restore = [recordingsDisk(), shareHasRoom(() => free)], partials = [], from = logLines.length;
    const said = () => logLines.slice(from).filter(l => l.includes(`#${rec.id} waits to be finished`));
    replaceExport(shareFs, 'hideStereo', async () => { throw Object.assign(new Error('did not answer'), { code: 'SHARE_UNRESPONSIVE', sent: true, settled }); });
    try {
        await withTools({ codecs: DOLBY, ffmpeg: async (args) => { partials.push(args.at(-1)); fs.writeFileSync(args.at(-1), 'an MP4'); return { code: 0, tail: [] }; } }, async () => {
            await segments.finishOne(recordings.getById(rec.id));
            free = 100; // the first copy took the rest
            await segments.finishOne(recordings.getById(rec.id));
            assert.equal(recordings.getById(rec.id).segment_state, 'finishing');
            assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000001.ts')), 'its pieces are kept');
            assert.match(said().at(-1), /too little free space for it, and an earlier copy of it stays there until a call the recordings folder never answered has ended;/);
            settle();
            await until(() => !fs.existsSync(partials[0]), 'the first copy goes', 5000);
            await sleep(20);
            await segments.finishOne(recordings.getById(rec.id));
            assert.doesNotMatch(said().at(-1), /earlier copy/);
            free = 1e9;
            await segments.finishOne(recordings.getById(rec.id));
        });
        assert.equal(recordings.getById(rec.id).file_path, mp4);
    } finally { settle(); for (const r of restore) r(); replaceExport(shareFs, 'hideStereo', hide); }
});

// #514, Codex's check of round 2 (high): the default Compose folders are one disk, and the stereo track took the captures' space.
for (const [label, answer] of [
    ["the captures' own disk", null],
    ['a disk that cannot be told', async () => { throw Object.assign(new Error('did not answer'), { code: 'SHARE_UNRESPONSIVE', sent: false }); }],
    ['a disk that is not there', async () => null]
]) {
    test(`no stereo track when the recordings folder is on ${label}`, async () => {
        const { rec, mp4 } = finishingRow();
        const runs = [], restore = answer ? recordingsDisk(answer) : () => {};
        try {
            await withTools({ codecs: DOLBY, ffmpeg: async (args) => { runs.push(args.includes('-c:a:1')); fs.writeFileSync(args.at(-1), 'an MP4'); return { code: 0, tail: [] }; } },
                () => segments.finishOne(recordings.getById(rec.id)));
        } finally { restore(); }
        assert.deepEqual(runs, [false]);
        assert.equal(recordings.getById(rec.id).file_path, mp4);
    });
}

test('no stereo track for a file that goes into appdata: the recordings running now need that space', async () => {
    const { rec, workDir } = finishingRow();
    const runs = [];
    const away = `${mount}-away`, restore = recordingsDisk();
    fs.renameSync(mount, away);
    try {
        await withTools({ codecs: DOLBY,
            ffmpeg: async (args) => { runs.push(args.includes('-c:a:1')); fs.writeFileSync(args.at(-1), 'an MP4'); return { code: 0, tail: [] }; } },
        () => segments.finishOne(recordings.getById(rec.id)));
        assert.equal(recordings.getById(rec.id).file_path, path.join(workDir, 'final.mp4'));
    } finally { restore(); fs.renameSync(away, mount); }
    assert.deepEqual(runs, [false]);
    await segments.moveOne(recordings.getById(rec.id));
});

// Codex round 3: a list that could not be made again, but a shorter one could: the placeholder clean-up marked that one final.
test('nothing is taken out of a part while pieces of it are not listed, or it cannot be read', () => {
    const { rec, workDir } = withLostList({ list: CUT_LIST.replace(/#EXTINF:4\.0$/, '#EXTINF:4.000000,\na000001.ts\n') });
    const e1 = path.join(workDir, 'e1'), list = () => fs.readFileSync(path.join(e1, 'archive.m3u8'), 'utf8');
    const before = list();
    const real = fs.writeFileSync;
    fs.writeFileSync = (p, text, ...a) => { if (/a000002/.test(text)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return real(p, text, ...a); };
    try { segments.sealEpoch(e1); } finally { fs.writeFileSync = real; }
    const readdir = fs.readdirSync;
    for (const unreadable of [false, true]) {
        if (unreadable) fs.readdirSync = (p, ...a) => { if (p === e1) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); return readdir(p, ...a); };
        try {
            assert.equal(segments.trimEpoch(e1, 1), false);
            assert.equal(segments.discardEpoch(rec.id, e1), false);
        } finally { fs.readdirSync = readdir; }
    }
    assert.equal(pieceNames(workDir).length, 3, 'nothing is deleted');
    assert.ok(list().startsWith(before.trimEnd()), 'and its list is as it was');
    segments.sealEpoch(e1);
    assert.equal(segments.epochSegmentCount(e1), 3, 'all are listed once there is room');
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

// Codex round 3 (high): both rows still said recording, so a restart went on with a capture that had been stopped.
test('a capture stopped while the database refused its end is finished after a restart, not gone on with', async () => {
    tuning.endGraceMs = 0;
    const { s, rec, workDir } = leftByACrash({ windowMs: 20000 });
    engine._reconcileOnStartup();
    const accept = refuseWrites('recordings', 'segment_state');
    try {
        await db.settings.update({ minFreeSpaceGB: 1e9 });
        engine._continuations.get(s.id).starting = true; // between its parts, waiting for a provider
        await engine.tick(); // stopped for low space
        assert.equal(recordings.getById(rec.id).segment_state, 'capturing');
        assert.equal(scheduled.getById(s.id).status, 'recording');
    } finally { accept(); await db.settings.update({ minFreeSpaceGB: 0 }); }
    assert.ok(fs.existsSync(workDir));
    const before = captures().length;
    engine._unended?.clear(); // the restart: what was in memory is gone
    engine._reconcileOnStartup();
    assert.ok(!engine._continuations.has(s.id), 'not queued to go on');
    await until(() => recordings.getById(rec.id).status === 'completed', 'its MP4 is made', 10000);
    assert.equal(captures().length, before, 'the provider is not opened again');
    assert.match(scheduled.getById(s.id).error, /^Stopped early: free space in appdata ran low/);
});

// Codex round 4 (high): on a completely full disk no new file can be made either, so the stop was known in memory only.
for (const marked of [true, false]) {
    test(`a capture stopped while neither the database nor the disk takes anything new ${marked ? 'is finished after a restart' : 'by an older version (no mark) goes on, as before'}`, async () => {
        tuning.endGraceMs = 0;
        const s = due({ windowMs: 20000 });
        await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
        await sleep(300);
        const rec = rowsOf(s.id)[0];
        if (!marked) fs.rmSync(path.join(rec.work_dir, 'running'), { force: true });
        const accept = refuseWrites('recordings', 'segment_state');
        const real = { writeFileSync: fs.writeFileSync, openSync: fs.openSync };
        const full = (name) => (p, ...a) => {
            if (String(p).startsWith(rec.work_dir) && !fs.existsSync(p)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
            return real[name](p, ...a);
        };
        for (const k of Object.keys(real)) fs[k] = full(k);
        try {
            await engine.stopAllActive(3000);
            assert.equal(recordings.getById(rec.id).segment_state, 'capturing');
            assert.equal(scheduled.getById(s.id).status, 'recording');
        } finally { Object.assign(fs, real); accept(); }
        engine._unended?.clear(); // the restart: what was in memory is gone
        engine._reconcileOnStartup();
        assert.equal(engine._continuations.has(s.id), !marked, marked ? 'not gone on with' : 'gone on with');
        if (!marked) return engine.cancelScheduled(s.id);
        await until(() => recordings.getById(rec.id).status === 'completed', 'its MP4 is made', 10000);
        assert.equal(captures().length, 1, 'the provider is not opened again');
    });
}

// Codex round 2 (high): an end that could not be saved was kept in memory only, so a restart lost it.
for (const status of ['cancelled', 'completed', 'failed', null]) {
    test(`a recording still capturing at start-up whose schedule is ${status || 'gone'} is finished with what it has`, async () => {
        const { s, rec } = leftByACrash({ windowMs: 20000 });
        if (status) scheduled.setStatus(s.id, status, { recording_id: rec.id });
        else sqlite.getDb().prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(s.id);
        engine._reconcileOnStartup();
        assert.ok(!engine._continuations.has(s.id), 'not resumed');
        await until(() => recordings.getById(rec.id).status === 'completed', 'its MP4 is made', 10000);
        assert.equal(scheduled.getById(s.id)?.status, status || undefined, 'its schedule keeps its status');
    });
}

// Codex round 1 (medium): one failed write at the end of a live capture left it unfinished until a restart.
function refuseWrites(table, column) {
    const d = sqlite.getDb();
    d.exec(`CREATE TRIGGER refused BEFORE UPDATE OF ${column} ON ${table} WHEN NEW.${column} IN ('completed', 'finishing', 'failed')
            BEGIN SELECT RAISE(ABORT, 'refused here'); END`);
    return () => d.exec('DROP TRIGGER refused');
}

for (const [table, column] of [['scheduled_recordings', 'status'], ['recordings', 'segment_state']]) {
    test(`a capture whose end the database refuses (${table}) is finished once it accepts it, without a restart`, async () => {
        const s = due({ windowMs: 1500 });
        await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
        const accept = refuseWrites(table, column);
        try {
            await settle(() => !engine._activeEntry(s.id), 'its capture is over');
            await engine.tick();
            assert.equal(rowsOf(s.id)[0].segment_state, 'capturing');
            assert.deepEqual(engine.listActive().map(r => r.id), [], 'no provider connection is counted for it');
        } finally { accept(); }
        await until(() => rowsOf(s.id)[0].status === 'completed', 'finished', 10000);
        assert.equal(scheduled.getById(s.id).status, 'completed');
    });
}

test('a recording cancelled while its end could not be written stays cancelled, and what it recorded is kept', async () => {
    const s = due({ windowMs: 20000 });
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1, 'recording');
    await sleep(300);
    const accept = refuseWrites('recordings', 'segment_state');
    try {
        assert.equal((await engine.cancelScheduled(s.id)).status, 'cancelled');
        assert.equal(rowsOf(s.id)[0].segment_state, 'capturing');
    } finally { accept(); }
    await until(() => rowsOf(s.id)[0].status === 'completed', 'its MP4 is made', 10000);
    assert.equal(scheduled.getById(s.id).status, 'cancelled');
});

test('a capture whose exit cannot be judged (a database read fails) goes on in the same recording', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 20000 });
    await until(() => captures().length === 1 && engine._activeEntry(s.id), 'recording');
    await sleep(200);
    const entry = engine._activeEntry(s.id), real = scheduled.getById;
    let failed = false;
    scheduled.getById = function (...a) {
        if (!failed && /onCaptureExit/.test(new Error().stack)) { failed = true; throw new Error('database is locked'); }
        return real.apply(this, a);
    };
    try { entry.proc.kill('SIGKILL'); await settle(() => failed, 'its exit failed'); } finally { scheduled.getById = real; }
    await until(() => captures().length === 2, 'it goes on');
    assert.equal(rowsOf(s.id).length, 1);
    await engine.cancelScheduled(s.id);
});

// 2-RECORDING F3: the answer was the work folder's playlist, saved under the recording's name.
test('a recording that is not finished cannot be downloaded: 409, as /stream answers', async () => {
    const { rec } = leftByACrash({ windowMs: 20000 });
    for (const state of ['capturing', 'finishing']) {
        recordings.setSegmentFields(rec.id, { segment_state: state });
        const answer = await get(`/api/recordings/${rec.id}/download?token=${token}`, { auth: null });
        assert.equal(answer.status, 409, state);
    }
});

// #302 (Opus L2): a restart during an outage took the gap from the newest epoch's playlist, which a try refused during
// the outage never writes, so it fell back to the restart time: the outage's time since that try, and the downtime,
// were left out (and the restart counted as a gap of its own).
test('#302: a restart during an outage counts from the last try\'s start, as part of the same gap', async () => {
    tuning.endGraceMs = 0;
    const { s, rec, workDir } = leftByACrash({ windowMs: 20000 });
    const t = Date.now();
    fs.utimesSync(path.join(workDir, 'e1', 'archive.m3u8'), new Date(t - 60000), new Date(t - 60000)); // e1 last grew a minute ago
    fs.mkdirSync(path.join(workDir, 'e2'));                                                         // a try refused 30 s ago
    fs.utimesSync(path.join(workDir, 'e2'), new Date(t - 30000), new Date(t - 30000));
    recordings.markEndedEarly(rec.id, 'Gaps: 1, 30 s in all (the last: the provider dropped out).'); // e1 to e2, noted then
    engine._reconcileOnStartup();
    await until(() => captures().length === 1, 'resumed');
    const args = captures()[0];
    assert.equal(args[args.length - 1], path.join(workDir, 'e3', 'archive.m3u8'));
    const m = /^Gaps: (\d+), (\d+) s in all/.exec(recordings.getById(rec.id).error);
    assert.equal(Number(m[1]), 1, 'the same outage: still one gap');
    assert.ok(Math.abs(Number(m[2]) - 60) <= 2, `the whole minute missing is counted once (${m[2]} s)`);
    await engine.cancelScheduled(s.id);
});

test('#558: a restart after its end says how much of the end is missing', async () => {
    const { s, rec, workDir } = leftByACrash({ windowMs: 20000 });
    const t = Date.now();
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(t - 5000, s.id);
    fs.utimesSync(path.join(workDir, 'e1', 'archive.m3u8'), new Date(t - 65000), new Date(t - 65000));
    engine._reconcileOnStartup();
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished');
    const said = /^Gaps: 1, (\d+) s in all \(the last: its last (\d+) s are missing, the server restarted\)\.$/.exec(recordings.getById(rec.id).error);
    assert.ok(said, recordings.getById(rec.id).error);
    assert.equal(said[1], said[2]);
    assert.ok(Math.abs(Number(said[2]) - 60) <= 1, 'to its end, not to the restart');
});

test('#558: a missing end is counted once, also when its end could not be saved, or its last part started long after its folder was made', async () => {
    const { s, rec, workDir } = leftByACrash({ windowMs: 20000 });
    const t = Date.now(), at = (ms) => [new Date(t - ms), new Date(t - ms)];
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(t - 5000, s.id);
    fs.utimesSync(path.join(workDir, 'e1', 'archive.m3u8'), ...at(65000));
    fs.mkdirSync(path.join(workDir, 'e2'));
    fs.utimesSync(path.join(workDir, 'e2'), ...at(35000));
    fs.writeFileSync(path.join(workDir, 'stream'), 'x');
    fs.utimesSync(path.join(workDir, 'stream'), ...at(25000)); // its feed took 10 s to open
    recordings.markEndedEarly(rec.id, 'Gaps: 1, 40 s in all (the last: the provider dropped out).'); // up to there
    const d = sqlite.getDb();
    d.exec("CREATE TRIGGER no_end BEFORE UPDATE ON recordings WHEN NEW.segment_state = 'finishing' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    try { engine._reconcileOnStartup(); } finally { d.exec('DROP TRIGGER no_end'); }
    assert.equal(recordings.getById(rec.id).error, 'Gaps: 1, 40 s in all (the last: the provider dropped out).', 'the note goes with the end');
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished');
    const said = /^Gaps: 1, (\d+) s in all \(the last: its last (\d+) s are missing, /.exec(recordings.getById(rec.id).error);
    assert.ok(said, recordings.getById(rec.id).error);
    assert.ok(Math.abs(said[1] - 60) <= 1 && Math.abs(said[2] - 60) <= 1, said[0]);
});

test('#558: an end that was missing and could not be saved is still said after a restart', async () => {
    const { rec, workDir } = leftByACrash({ windowMs: 20000 }), t = Date.now();
    require(path.join(sandbox, 'server/services/recordingPieces.mts')).markEnded(workDir, null, { stopsAt: t, lostAt: t - 40000, newGap: true });
    engine._reconcileOnStartup();
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished');
    assert.equal(recordings.getById(rec.id).error, 'Gaps: 1, 40 s in all (the last: its last 40 s are missing, the provider dropped out).');
});

// 0490: on 7 Nov the weekly appdata backup stopped the container (SIGTERM) 6 minutes into a 3-hour F1
// recording. The shutdown finished it as complete, so the restart 7 minutes later had nothing to resume.
test('0490: a container stop before the end leaves the recording to resume at the next start, not finished', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 20000 });
    await until(() => engine.listActive().some(r => r.id === s.id) && captures().length === 1, 'recording');
    const rec = rowsOf(s.id)[0];
    await until(() => fs.existsSync(path.join(rec.work_dir, 'e1', 'archive.m3u8')), 'a segment written');
    await engine.stopAllActive(3000, { forRestart: true });
    assert.equal(scheduled.getById(s.id).status, 'recording', 'not completed by the shutdown');
    assert.equal(recordings.getById(rec.id).segment_state, 'capturing');
    assert.ok(fs.readFileSync(path.join(rec.work_dir, 'e1', 'archive.m3u8'), 'utf8').includes('#EXT-X-ENDLIST'), 'its epoch is sealed');
    engine._reconcileOnStartup(); // the next start
    await until(() => captures().length === 2, 'resumed');
    const args = captures()[1];
    assert.equal(args[args.length - 1], path.join(rec.work_dir, 'e2', 'archive.m3u8'), 'a new epoch of the same recording');
    assert.match(recordings.getById(rec.id).error, /the server restarted/);
    assert.equal(rowsOf(s.id).length, 1);
    await engine.cancelScheduled(s.id);
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
    assert.match(fs.readFileSync(path.join(__dirname, '../server/index.mts'), 'utf8'), /stopAllActive\([^)]*forRestart: true/,
        'the SIGTERM handler asks for it');
});

// 0490 Codex round 1 (medium): a cancel and a shutdown at once. Neither order may leave the recording capturing for ever.
test('0490: a cancel already stopping it when the container stops: it is finished, not left to resume', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 20000 });
    await until(() => engine.listActive().some(r => r.id === s.id), 'recording');
    const rec = rowsOf(s.id)[0];
    await until(() => fs.existsSync(path.join(rec.work_dir, 'e1', 'archive.m3u8')), 'a segment written');
    await Promise.all([engine.cancelScheduled(s.id), engine.stopAllActive(3000, { forRestart: true })]);
    assert.equal(scheduled.getById(s.id).status, 'cancelled');
    assert.notEqual(recordings.getById(rec.id).segment_state, 'capturing');
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
});

test('0490: cancelled after the container stop left it to resume: it is finished, not stranded', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 20000 });
    await until(() => engine.listActive().some(r => r.id === s.id), 'recording');
    const rec = rowsOf(s.id)[0];
    await until(() => fs.existsSync(path.join(rec.work_dir, 'e1', 'archive.m3u8')), 'a segment written');
    await engine.stopAllActive(3000, { forRestart: true });
    assert.equal(recordings.getById(rec.id).segment_state, 'capturing');
    await engine.cancelScheduled(s.id);
    assert.equal(scheduled.getById(s.id).status, 'cancelled');
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
});

test('0490: a container stop after the recording\'s time finishes it as before', async () => {
    tuning.endGraceMs = 0;
    const s = due({ windowMs: 1500 });
    await until(() => engine.listActive().some(r => r.id === s.id), 'recording');
    const rec = rowsOf(s.id)[0];
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ?, post_buffer_min = 0 WHERE id = ?').run(Date.now() - 1000, s.id);
    await engine.stopAllActive(3000, { forRestart: true });
    assert.equal(scheduled.getById(s.id).status, 'completed');
    assert.equal(recordings.getById(rec.id).segment_state, 'finishing');
});

test('DVR-4: cancelled while a resumed segmented recording awaits its shared feed - no new epoch, the feed is given back', async () => {
    const ingest = load('services/ingest.mts');
    const real = ingest.subscribe;
    const held = {};
    replaceExport(ingest, 'subscribe', () => new Promise((resolve) => Object.assign(held, { resolve, asked: true })));
    db.settings._fixedForTests({ sharedIngestEnabled: true });
    try {
        tuning.endGraceMs = 0;
        const { s, rec, workDir } = leftByACrash({ windowMs: 20000 });
        engine._reconcileOnStartup();
        const ticking = engine.tick();
        for (let i = 0; i < 200 && !held.asked; i++) await sleep(5);
        assert.ok(held.asked, 'the continuation is waiting for its feed');
        await engine.cancelScheduled(s.id);
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
        const { PassThrough } = require('node:stream');
        const feed = new PassThrough();
        let left = 0;
        feed.leave = () => { left++; feed.destroy(); };
        held.resolve(feed);
        await ticking;
        await sleep(200);
        assert.equal(captures().length, 0, 'no new epoch');
        assert.equal(left, 1);
        assert.equal(fs.existsSync(path.join(workDir, 'e2')), false);
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
        assert.notEqual(recordings.getById(rec.id).segment_state, 'capturing');
    } finally {
        replaceExport(ingest, 'subscribe', real);
        db.settings._fixedForTests({ sharedIngestEnabled: false });
    }
});

test('server restart after the recording\'s time: what it recorded becomes its MP4', async () => {
    const { s, rec } = leftByACrash({ windowMs: -100 });
    engine._reconcileOnStartup();
    assert.equal(scheduled.getById(s.id).status, 'completed');
    assert.equal(recordings.getById(rec.id).segment_state, 'finishing');
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished');
    assert.equal(captures().length, 0, 'not resumed');
});

// #217 (0440 Codex round 1, high): a restart decided from the stored stop alone, so a sport recording whose last
// extension had just expired was finished while the score feed still said its game was on.
test('#217: server restart after a stored extension has expired, its game still live: it resumes', async () => {
    tuning.endGraceMs = 0;
    const { s, rec } = leftByACrash({ windowMs: -60000 });
    const now = Date.now();
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ?, event_stop = ? WHERE id = ?').run('espn:afl:restart', now - 1000, s.id);
    load('services/sportsDashboard.mts').store().ingest([{ id: 'espn:afl:restart', league: 'AFL', title: 'Collingwood v Carlton', start: now - 60 * 60000,
        end: null, session: null, circuit: null, format: null, competitors: [],
        snapshot: { state: 'live', progress: {}, scores: null, situation: null } }], now);
    engine._reconcileOnStartup();
    assert.equal(scheduled.getById(s.id).status, 'recording', 'resumed, not finished');
    assert.notEqual(recordings.getById(rec.id).segment_state, 'finishing');
    await until(() => captures().length === 1, 'resumed in a new epoch');
    await engine.cancelScheduled(s.id);
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
});

// #358 (Codex sign-off, high): start-up decided a resume before the engine had read the saved settings, so a game's
// safety net past the guide end (Settings' Finish late, post 0 being its usual) was the built-in 5 min: with Finish late
// 15 and a restart 7 min after the guide end, scores stale or the game unknown, it was finished with 8 min left.
for (const why of ['its game unknown to the catalogue', 'its scores stale']) {
    test(`#358: a restart 7 min after the guide end, post 0, ${why}, Settings' Finish late 15: it resumes (the saved settings, through init)`, async () => {
        tuning.endGraceMs = 0;
        const { s, rec } = leftByACrash({ windowMs: -7 * 60000 });
        const now = Date.now();
        const id = why.includes('stale') ? 'espn:afl:stale358' : 'espn:afl:gone358';
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run(id, s.id);
        if (why.includes('stale')) {
            load('services/sportsDashboard.mts').store().ingest([{ id, league: 'AFL', title: 'Sydney v Brisbane', start: now - 3 * 60 * 60000,
                end: null, session: null, circuit: null, format: null, competitors: [],
                snapshot: { state: 'live', progress: {}, scores: null, situation: null } }], now - 30 * 60000);
        }
        await db.settings.update({ defaultPostBufferMin: 15 }); // saved; the engine has not read it since
        try {
            engine.init({ ffmpegPath: FFMPEG, ffprobePath: path.join(sandbox, 'no-ffprobe') });
            engine.shutdown();
            assert.equal(scheduled.getById(s.id).status, 'recording', 'resumed, not finished');
            assert.notEqual(recordings.getById(rec.id).segment_state, 'finishing');
            assert.equal(scheduled.getById(s.id).event_stop, s.program_end + 15 * 60000, 'the safety net: Settings\' Finish late');
            await engine.cancelScheduled(s.id);
            await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
        } finally {
            await db.settings.update({ defaultPostBufferMin: 5 });
        }
    });
}

test('#358 control: a restart after a confirmed final (before the guide end), Settings\' Finish late 15: finished as before', async () => {
    const { s, rec } = leftByACrash({ windowMs: -7 * 60000 });
    const now = Date.now();
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run('espn:afl:final358', s.id);
    const store = load('services/sportsDashboard.mts').store();
    const g = { id: 'espn:afl:final358', league: 'AFL', title: 'Geelong v Hawthorn', start: now - 3 * 60 * 60000, end: null, session: null,
        circuit: null, format: null, competitors: [] };
    store.ingest([{ ...g, snapshot: { state: 'live', progress: {}, scores: null, situation: null } }], now - 40 * 60000);
    store.ingest([{ ...g, snapshot: { state: 'finished', progress: {}, scores: null, situation: null } }], now - 10 * 60000);
    await db.settings.update({ defaultPostBufferMin: 15 });
    try {
        engine.init({ ffmpegPath: FFMPEG, ffprobePath: path.join(sandbox, 'no-ffprobe') });
        engine.shutdown();
        assert.equal(scheduled.getById(s.id).status, 'completed', 'ESPN\'s final decides: no safety net');
        assert.equal(recordings.getById(rec.id).segment_state, 'finishing');
        await until(() => recordings.getById(rec.id).status === 'completed', 'finished');
        assert.equal(captures().length, 0, 'not resumed');
    } finally {
        await db.settings.update({ defaultPostBufferMin: 5 });
    }
});

test('deleting a segmented recording stops it and deletes its appdata folder', async () => {
    const s = due();
    await until(() => rowsOf(s.id).length === 1 && captures().length === 1, 'recording');
    const [rec] = rowsOf(s.id);
    assert.ok(fs.existsSync(rec.work_dir));
    await engine.deleteRecording(rec.id);
    assert.equal(fs.existsSync(rec.work_dir), false);
    assert.equal(recordings.getById(rec.id), null);
    assert.equal(segments.isWorkDir(path.join(workRoot, '..')), false, 'never anything above a recording\'s own folder');
});

// #17 (Mark, 4 Nov: "Copy from the start"): the watch copy started only on the first /watch and read the archive from
// its first segment, about 25x real time (measured: 15 min of 720p in 37 s on 4 cores), so "Play from live" on a game
// two hours in would land minutes behind. Every segmented recording now keeps its watch copy running while it captures.
test('#17: a segmented recording keeps its watch copy running from the start, without anyone watching', async () => {
    const s = due();
    await until(() => rowsOf(s.id).length === 1 && captures().length === 1, 'recording');
    const [rec] = rowsOf(s.id);
    await until(() => starts().some(a => a.includes('-live_start_index') && a.includes(path.join(rec.work_dir, 'e1', 'archive.m3u8'))),
        'its watch copy, with no request');
    await until(() => segments.viewPlaylist(rec.work_dir).segments > 0, 'the copy has pieces');
    await engine.cancelScheduled(s.id);
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
});

// #17 (0456 Codex round 1, medium): the tick awaited each watch copy's start, whose codec probe can take 30 s on a bad
// first segment: no other recording started (and no free-space stop ran) meanwhile. The copies start beside the tick.
test('#17: a watch copy whose codec probe hangs never holds up the next recording', async () => {
    const real = engine._nativeTools.codecs;
    let release;
    engine._nativeTools.codecs = () => new Promise(r => { release = () => r({ video: 'h264', audio: 'aac', audioChannels: 2 }); });
    try {
        const first = due();
        await until(() => rowsOf(first.id).length === 1 && captures().length === 1, 'the first recording');
        engine.tick(); // its watch copy's probe now hangs (not awaited: on the old code it never returns)
        await sleep(100);
        const second = due();
        await until(() => rowsOf(second.id).length === 1 && captures().length === 2, 'the second recording starts anyway');
        await engine.cancelScheduled(first.id);
        await engine.cancelScheduled(second.id);
    } finally {
        engine._nativeTools.codecs = real;
        release?.();
    }
    await until(() => !engine.listActive().length, 'both finished', 10000);
});

// #34 (AUD-PB-6): a watch copy whose ffmpeg died was started again with -y from the archive's first piece, rewriting
// view.m3u8 and the pieces already served (a shrinking EVENT playlist, which AVPlayer refuses). A restart now goes on
// from the first piece not yet copied, into a part of its own behind a discontinuity: what was served never changes.
test('#34: a watch copy that dies goes on from where it stopped; the served playlist only grows and its pieces never change', async () => {
    setBehaviour('follower', 'dies-after-3');
    try {
        const s = due();
        await until(() => rowsOf(s.id).length === 1 && captures().length === 1, 'recording');
        const [rec] = rowsOf(s.id);
        const seen = [];
        const served = new Map();
        await until(() => {
            const pl = segments.viewPlaylist(rec.work_dir).text;
            const names = pl.split('\n').filter(l => l && !l.startsWith('#'));
            seen.push(names);
            for (const n of names) {
                const body = fs.readFileSync(path.join(rec.work_dir, n), 'utf8');
                if (served.has(n)) assert.equal(body, served.get(n), `${n} never rewritten`);
                served.set(n, body);
            }
            return names.length >= 7 && /#EXT-X-DISCONTINUITY/.test(pl);
        }, 'the copy goes on past its first death', 10000);
        for (let i = 1; i < seen.length; i++) assert.deepEqual(seen[i].slice(0, seen[i - 1].length), seen[i - 1], 'the playlist only grows');
        const pl = segments.viewPlaylist(rec.work_dir).text;
        assert.match(pl, /#EXT-X-MAP:URI="e1\/init1\.mp4"/, 'the restarted part has its own init');
        assert.equal(fs.readFileSync(path.join(rec.work_dir, 'e1', 'v1-000000.m4s'), 'utf8'), 'copy of a000003.ts', 'it goes on from the fourth piece');
        await engine.cancelScheduled(s.id);
        await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
    } finally { setBehaviour('follower', 'ok'); }
});

// #34: ffmpeg ignores -live_start_index on a closed playlist (measured with ffmpeg 8: a sealed 225-piece archive was
// copied whole from piece 200), so a part that starts after the archive is sealed reads its own list of the rest.
test('#34: a part started on a sealed archive reads a playlist of the pieces still to copy, closed', () => {
    const dir = fs.mkdtempSync(path.join(sandbox, 'part-'));
    const archive = (ended) => fs.writeFileSync(path.join(dir, 'archive.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n'
        + [0, 1, 2, 3, 4].map(i => `#EXTINF:4.000000,\na00000${i}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : ''));
    archive(true);
    const plan = segments._partInput(dir, { part: 1, from: 3 });
    assert.deepEqual(plan, { part: 1, from: 0, input: 'archive-from1.m3u8', mirrorFrom: 3 });
    const text = fs.readFileSync(path.join(dir, plan.input), 'utf8');
    assert.deepEqual(text.split('\n').filter(l => l && !l.startsWith('#')), ['a000003.ts', 'a000004.ts']);
    assert.match(text, /#EXT-X-ENDLIST/);
    const args = segments.viewArgs(dir, {}, plan);
    assert.equal(args[args.indexOf('-i') + 1], path.join(dir, 'archive-from1.m3u8'));
    assert.equal(args[args.length - 1], path.join(dir, 'view1.m3u8'));
});

// #34 (0471 Codex round 1, two highs): coverage was summed over every part, counting re-copied overlap as new, so a
// second partial death skipped footage; and a restart chose between the archive and a list of the rest when it
// started, so an archive sealed in between was copied whole. Each part now records where it started, and every
// restart reads its own list of the rest, kept up to date while the archive grows and closed when it is.
test('#34: two partial deaths in a row: each restart starts at the first piece the last part has not finished', () => {
    const dir = fs.mkdtempSync(path.join(sandbox, 'parts-'));
    const pieces = (n) => [...Array(n)].map((_, i) => `#EXTINF:4.000000,\na${String(i).padStart(6, '0')}.ts\n`).join('');
    fs.writeFileSync(path.join(dir, 'archive.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n' + pieces(10));
    const part = (k, from, durations) => {
        fs.writeFileSync(path.join(dir, k ? `view${k}.m3u8` : 'view.m3u8'), '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI="init.mp4"\n'
            + durations.map((d, i) => `#EXTINF:${d.toFixed(6)},\nv${k ? `${k}-` : ''}${String(i).padStart(6, '0')}.m4s\n`).join(''));
        if (k) fs.writeFileSync(path.join(dir, `view${k}.from`), String(from));
    };
    part(0, 0, [4, 3]); // [0, 7): died inside piece 1
    assert.deepEqual(segments._nextPart(dir), { part: 1, from: 1 });
    part(1, 1, [4, 3]); // [4, 11): died inside piece 2
    assert.deepEqual(segments._nextPart(dir), { part: 2, from: 2 }, 'from piece 2 (8 s), never 3 (12 s)');
});

test('#34: a restart reads its own list of the rest, kept growing with the archive and closed when it is', () => {
    const dir = fs.mkdtempSync(path.join(sandbox, 'mirror-'));
    const write = (n, ended) => fs.writeFileSync(path.join(dir, 'archive.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n'
        + [...Array(n)].map((_, i) => `#EXTINF:4.000000,\na${String(i).padStart(6, '0')}.ts\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : ''));
    write(5, false);
    const plan = segments._partInput(dir, { part: 1, from: 3 });
    assert.deepEqual(plan, { part: 1, from: 0, input: 'archive-from1.m3u8', mirrorFrom: 3 }, 'open or sealed: its own list');
    const names = () => fs.readFileSync(path.join(dir, plan.input), 'utf8').split('\n').filter(l => l && !l.startsWith('#'));
    assert.deepEqual(names(), ['a000003.ts', 'a000004.ts']);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, plan.input), 'utf8'), /ENDLIST/, 'open: followed like a live list');
    write(7, true); // grows, then is sealed
    segments._refreshPartInput(dir, plan.input, 3);
    assert.deepEqual(names(), ['a000003.ts', 'a000004.ts', 'a000005.ts', 'a000006.ts']);
    assert.match(fs.readFileSync(path.join(dir, plan.input), 'utf8'), /#EXT-X-ENDLIST/);
    assert.equal(fs.readFileSync(path.join(dir, 'view1.from'), 'utf8'), '3', 'the part records where it started');
});

// #34 (0472 Codex round 2, high): a copy that died after its last piece, its archive then sealed, was restarted on an
// empty list, which ffmpeg refuses: the copy never ended and later epochs never showed. Nothing is left to copy: a
// sealed archive's copy is ended there without ffmpeg; an open one waits for its next piece (no failure counted).
test('#34: a copy that died after the last piece ends without ffmpeg once the archive is sealed; open, it waits', async () => {
    const work = fs.mkdtempSync(path.join(sandbox, 'whole-'));
    const e1 = path.join(work, 'e1'), e2 = path.join(work, 'e2');
    fs.mkdirSync(e1); fs.mkdirSync(e2);
    const list = (n, ended, prefix = 'a', ext = 'ts') => '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n'
        + [...Array(n)].map((_, i) => `#EXTINF:4.000000,\n${prefix}${String(i).padStart(6, '0')}.${ext}\n`).join('') + (ended ? '#EXT-X-ENDLIST\n' : '');
    for (let i = 0; i < 3; i++) { fs.writeFileSync(path.join(e1, `a00000${i}.ts`), 'a'); fs.writeFileSync(path.join(e1, `v00000${i}.m4s`), 'v'); }
    fs.writeFileSync(path.join(e1, 'view.m3u8'), list(3, false, 'v', 'm4s')); // every piece copied, then the follower died
    fs.writeFileSync(path.join(e2, 'archive.m3u8'), list(1, true)); fs.writeFileSync(path.join(e2, 'a000000.ts'), 'a');
    fs.writeFileSync(path.join(e2, 'view.m3u8'), list(1, true, 'v', 'm4s')); fs.writeFileSync(path.join(e2, 'v000000.m4s'), 'v');
    const before = starts().length;
    fs.writeFileSync(path.join(e1, 'archive.m3u8'), list(3, false));
    await segments.ensureView({ id: 777001, work_dir: work });
    await sleep(300);
    assert.equal(starts().length, before, 'open, nothing left to copy: no ffmpeg (it waits for the next piece)');
    assert.ok(!segments._followers.get('777001:1')?.failures, 'no failure counted');
    fs.writeFileSync(path.join(e1, 'archive.m3u8'), list(3, true)); // sealed
    await segments.ensureView({ id: 777001, work_dir: work });
    await sleep(300);
    assert.equal(starts().length, before, 'sealed: still no ffmpeg on an empty list');
    const view = segments.viewPlaylist(work, { captureOver: true });
    assert.equal(view.ended, true, 'the copy is ended');
    assert.equal(view.segments, 4, 'and the next epoch shows');
});

// Codex on the file split: the watch copies are stopped while one is still reading its first piece's codecs; it then
// started ffmpeg with nothing left to stop it, on a folder about to be deleted.
test('a watch copy stopped while its codecs are read is never started, nor the next epoch\'s, nor one asked for later', async () => {
    const work = fs.mkdtempSync(path.join(sandbox, 'stopped-')), e1 = path.join(work, 'e1');
    for (const e of [e1, path.join(work, 'e2')]) {
        fs.mkdirSync(e);
        fs.writeFileSync(path.join(e, 'a000000.ts'), 'a');
        fs.writeFileSync(path.join(e, 'archive.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.000000,\na000000.ts\n');
    }
    const real = engine._nativeTools.codecs, before = starts().length;
    let answer;
    engine._nativeTools.codecs = () => (answer ? Promise.resolve({ video: 'h264', audio: 'aac' }) : new Promise(r => { answer = () => r({ video: 'h264', audio: 'aac' }); }));
    try {
        const view = segments.ensureView({ id: 777002, work_dir: work });
        assert.equal(segments._followers.get('777002:1').proc, 'starting');
        segments.stopFollowers(777002);
        answer();
        await view;
        await sleep(300);
        assert.equal(starts().length, before, 'no ffmpeg');
        await segments.ensureView({ id: 777002, work_dir: work }); // asked for while its folder is being removed
        await sleep(300);
        assert.equal(starts().length, before, 'nor one asked for later');
        assert.deepEqual([...segments._followers.keys()].filter(k => k.startsWith('777002:')), []);
    } finally { engine._nativeTools.codecs = real; }
});

// #288 (Opus M3): an epoch whose ffmpeg was refused before its first segment writes no archive.m3u8, so it read as not
// ended and the watch playlist stopped at it: a capturing recording could not be watched past an outage.
test('#288: watching a capturing recording goes on past an epoch that was refused before it wrote anything', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A, 'ends-once');
    const s = due({ windowMs: 60000 });
    await engine.tick();
    await settle(() => captures().length === 1 && waiting(s.id), 'the first capture ended by itself');
    const [rec] = rowsOf(s.id);
    setBehaviour(url.A, 'refuses');
    await engine.tick();
    await settle(() => captures().length === 2 && waiting(s.id), 'refused');
    assert.ok(!fs.existsSync(path.join(rec.work_dir, 'e2', 'archive.m3u8')), 'the refused epoch wrote nothing');
    setBehaviour(url.A, 'ok');
    await engine.tick();
    await settle(() => captures().length === 3 && !waiting(s.id), 'recording again');
    await until(async () => /e3\/v000000\.m4s/.test((await get(`/api/recordings/${rec.id}/live/stream.m3u8?token=${token}`, { auth: 'none' })).body),
        'the watch playlist reaches the epoch after the outage', 8000);
    const body = (await get(`/api/recordings/${rec.id}/live/stream.m3u8?token=${token}`, { auth: 'none' })).body;
    assert.match(body, /e1\/v000000\.m4s/);
    assert.doesNotMatch(body, /e2\//, 'nothing from the empty epoch');
    assert.doesNotMatch(body, /#EXT-X-ENDLIST/, 'still recording');
    await engine.cancelScheduled(s.id);
});

// --------------------------------------------------------------------------- routes --

test('watch from the start: auth, the master and media playlists (token on every URI), the pieces, and the allow-list', async () => {
    const s = due();
    await until(() => rowsOf(s.id).length === 1 && engine.listRecordings().find(r => r.scheduled_id === s.id)?.watch_live, 'watchable');
    const [rec] = rowsOf(s.id);

    assert.equal((await get(`/api/recordings/${rec.id}/watch`, { auth: 'none' })).status, 401);
    const watch = await get(`/api/recordings/${rec.id}/watch`);
    assert.equal(watch.status, 200, JSON.stringify(watch.body));
    assert.equal(watch.body.url, `/api/recordings/${rec.id}/live/master.m3u8`);
    assert.equal(watch.body.container, 'hls');
    assert.equal(watch.body.recording, true);
    assert.equal(watch.body.videoRange, 'SDR');

    assert.equal((await get(`/api/recordings/${rec.id}/live/master.m3u8`, { auth: 'none' })).status, 401);
    const master = await get(`/api/recordings/${rec.id}/live/master.m3u8?token=${token}`, { auth: 'none' });
    assert.equal(master.status, 200);
    assert.match(master.body, /#EXT-X-STREAM-INF:.*VIDEO-RANGE=SDR/);
    assert.match(master.body, new RegExp(`^stream\\.m3u8\\?token=${token}$`, 'm'));

    await until(async () => /v000000\.m4s/.test((await get(`/api/recordings/${rec.id}/live/stream.m3u8?token=${token}`, { auth: 'none' })).body), 'the watch copy');
    const media = await get(`/api/recordings/${rec.id}/live/stream.m3u8?token=${token}`, { auth: 'none' });
    assert.match(media.type, /mpegurl/);
    assert.match(media.body, /#EXT-X-PLAYLIST-TYPE:EVENT/);
    assert.match(media.body, /#EXT-X-START:TIME-OFFSET=0\.0/);
    assert.doesNotMatch(media.body, /#EXT-X-ENDLIST/, 'still recording');
    assert.match(media.body, new RegExp(`#EXT-X-MAP:URI="e1/init\\.mp4\\?token=${token}"`));
    for (const line of media.body.split('\n').filter(l => l && !l.startsWith('#'))) assert.match(line, /^e1\/v\d{6}\.m4s\?token=/);

    const piece = await fetch(`${base}/api/recordings/${rec.id}/live/e1/v000000.m4s?token=${token}`);
    assert.equal(piece.status, 200);
    assert.equal(piece.headers.get('content-type'), 'video/MP2T');
    for (const bad of ['e1/a000000.ts', 'e1/archive.m3u8', 'x1/init.mp4', 'e1/..%2F..%2Frecording.m3u8', '..%2Fe1/init.mp4']) {
        const r = await fetch(`${base}/api/recordings/${rec.id}/live/${bad}?token=${token}`);
        assert.equal(r.status, 404, `${bad} is refused`);
    }
    assert.equal((await fetch(`${base}/api/recordings/${rec.id}/live/e1/init.mp4`)).status, 401, 'no token, no piece');

    // A recording made the usual way cannot be watched like this.
    // (an old-style row, written directly: one .ts file on the share, no work folder, still marked recording)
    const plain = due();
    const plainFile = path.join(share, 'Match', 'Match.ts');
    fs.mkdirSync(path.dirname(plainFile), { recursive: true });
    fs.writeFileSync(plainFile, Buffer.alloc(4000));
    const old = recordings.create({ scheduled_id: plain.id, title: plain.title, channel_name: plain.channel_name, channel_logo: null,
        source_id: A.id, channel_item_id: 'pos_1', file_path: plainFile, started_at: Date.now() - 1000, part: 1 });
    assert.equal(old.work_dir, null);
    const no = await get(`/api/recordings/${old.id}/watch`);
    assert.equal(no.status, 409);
    assert.equal(no.body.finished, false);
    assert.equal((await get(`/api/recordings/${old.id}/live/stream.m3u8?token=${token}`, { auth: 'none' })).status, 404);
    recordings.setSegmentFields(old.id, { status: 'completed', ended_at: Date.now() });

    // Finished: the playlist answers 404 and /watch says to play the recording instead.
    await engine.cancelScheduled(s.id);
    await until(() => recordings.getById(rec.id).status === 'completed', 'finished', 10000);
    const finished = await get(`/api/recordings/${rec.id}/watch`);
    assert.equal(finished.status, 409);
    assert.equal(finished.body.finished, true);
    assert.equal((await get(`/api/recordings/${rec.id}/live/stream.m3u8?token=${token}`, { auth: 'none' })).status, 404);
});

test('/api/info lists recordingWatchLive; Status shows the appdata folder', async () => {
    const info = await get('/api/info');
    assert.equal(info.body.features.recordingWatchLive, true);
    const st = segments.status();
    assert.ok(Number.isFinite(st.freeBytes));
    assert.deepEqual(Object.keys(st).sort(), ['capturing', 'failed', 'finishing', 'freeBytes', 'waitingToMove']);
});

// ---- Codex adversarial review of 0261 (25 Oct): once a deletion has returned nothing of it is being
// written or left on the share, so a restart cannot strand a late partial.

test('C2: a deletion during the MP4 remux stops ffmpeg and returns only once its partial is gone', async () => {
    const { rec, mp4 } = finishingRow();
    const realFfmpeg = engine._nativeTools.ffmpeg;
    let reached, release, killed = false;
    const remuxing = new Promise(r => { reached = r; });
    const gate = new Promise(r => { release = r; });
    engine._nativeTools.ffmpeg = async (args, opts = {}) => {
        fs.writeFileSync(args.at(-1), 'first bytes'); // ffmpeg opens its output at once
        reached();
        await Promise.race([gate, new Promise(r => opts.signal && opts.signal.addEventListener('abort', r, { once: true }))]);
        if (opts.signal && opts.signal.aborted) {
            killed = true;
            await new Promise(r => setTimeout(r, 30));
            fs.appendFileSync(args.at(-1), 'last bytes'); // it writes once more as it dies
            return { code: 255, tail: ['killed'] };
        }
        return realFfmpeg(args, opts);
    };
    let finishing;
    try {
        finishing = segments.finishOne(rec);
        await remuxing;
        await engine.deleteRecording(rec.id);
        assert.equal(killed, true, 'the deletion stopped the writer');
        assert.equal(recordings.getById(rec.id), null);
        assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), [], 'nothing on the share when the deletion returns');
    } finally { release(); await finishing; engine._nativeTools.ffmpeg = realFfmpeg; }
});

test('C2: a deletion during the last-resort .ts copy stops it and returns only once its partial is gone', async () => {
    await withTools({ ffmpeg: async () => ({ code: 1, tail: ['failed'] }) }, async () => {
        const { rec, mp4 } = finishingRow();
        recordings.setSegmentFields(rec.id, { segment_attempts: 2 }); // the last attempt: the .ts fallback
        const copy = holdTsCopy();
        let finishing;
        try {
            finishing = segments.finishOne(recordings.getById(rec.id));
            await copy.atEnd; // every byte written, the partial still open
            await engine.deleteRecording(rec.id);
            assert.equal(recordings.getById(rec.id), null);
            assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), [], 'nothing on the share when the deletion returns');
        } finally { copy.restore(); await finishing; }
        assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), []);
    });
});

test('D2: a deletion during the MP4\'s audio check stops the check and completes', async () => {
    const { rec, mp4 } = finishingRow();
    const realAudio = engine._nativeTools.audioErrors;
    let reached, release, aborted = false;
    const checking = new Promise(r => { reached = r; });
    const gate = new Promise(r => { release = r; });
    // A decode check that never ends by itself (a share that stopped answering), unless it is stopped.
    engine._nativeTools.audioErrors = async (file, opts = {}) => {
        if (!file.endsWith('.partial')) return 0;
        reached();
        await Promise.race([gate, new Promise(r => opts.signal && opts.signal.addEventListener('abort', r, { once: true }))]);
        aborted = Boolean(opts.signal && opts.signal.aborted);
        return null;
    };
    let finishing, deleting;
    try {
        finishing = segments.finishOne(rec);
        await checking;
        deleting = engine.deleteRecording(rec.id);
        const outcome = await Promise.race([deleting.then(() => 'deleted'), new Promise(r => setTimeout(() => r('still waiting'), 5000))]);
        assert.equal(outcome, 'deleted', 'the deletion is not held by a check that cannot finish');
        assert.equal(aborted, true, 'the check was stopped');
        assert.equal(recordings.getById(rec.id), null);
        assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), []);
    } finally { release(); await finishing; await deleting; engine._nativeTools.audioErrors = realAudio; }
});

test('E2: a deletion during the MP4\'s move to a share that stopped answering stops the copy and completes', async () => {
    const { rec, workDir, mp4 } = finishingRow();
    const away = `${mount}-away`;
    fs.renameSync(mount, away);
    try { await segments.finishOne(rec); } finally { fs.renameSync(away, mount); }
    assert.equal(recordings.getById(rec.id).segment_state, 'moving', 'waiting in appdata');
    // The share takes the first bytes, then the next write's callback never comes and the stream can
    // be destroyed (a write stuck in the kernel cannot be: see REPAIR-STATUS, E2 / Codex WriteStream).
    // #289: the copy's helper writes the first bytes and is then silent (a share that stopped answering).
    let reached;
    const copying = new Promise(r => { reached = r; });
    const unhook = standInCopy(MP4_PARTIAL, (to) => { fs.writeFileSync(to, 'first bytes'); reached(); return new Promise(() => {}); });
    let moving, deleting;
    try {
        moving = segments.moveOne(recordings.getById(rec.id));
        await copying;
        deleting = engine.deleteRecording(rec.id);
        const outcome = await Promise.race([deleting.then(() => 'deleted'), new Promise(r => setTimeout(() => r('still waiting'), 5000))]);
        assert.equal(outcome, 'deleted', 'the deletion is not held by a copy that cannot finish');
        assert.equal(recordings.getById(rec.id), null);
        assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), [], 'no MP4 or partial on the share');
        assert.equal(fs.existsSync(workDir), false);
    } finally {
        unhook();
        await Promise.race([Promise.all([moving, deleting]), new Promise(r => setTimeout(r, 1000))]);
    }
});

// ---- Codex reviews of 0266/0269 (26 Oct): a copy to the share stuck in a call no stop can interrupt
// (an fs.WriteStream waits for its pending write before it closes), while the recording's own files are
// local. The deletion waits a bounded time, records what that writer made, and goes on; the file is
// removed when the writer ends or at the next start.

test('H: a deletion whose share copy cannot be stopped completes after its wait, and the partial is removed later', async () => {
    const { rec, workDir, mp4 } = finishingRow();
    const away = `${mount}-away`;
    fs.renameSync(mount, away);
    try { await segments.finishOne(rec); } finally { fs.renameSync(away, mount); }
    assert.equal(recordings.getById(rec.id).segment_state, 'moving');
    let reached, unstick, partial = null;
    const copying = new Promise(r => { reached = r; });
    const stuck = new Promise(r => { unstick = r; });
    // #289: the copy's helper is stuck in the kernel on a share that stopped answering: killed, it exits only once
    // the share answers again.
    const unhook = standInCopy(MP4_PARTIAL, async (to) => {
        partial = to; fs.writeFileSync(partial, 'first bytes'); reached();
        await stuck;
        throw new Error('the share dropped the copy');
    }, { exited: () => stuck });
    engine._owners?._setStopWaitMs?.(200); // absent before 0270: the old code waits as it always did
    let moving, deleting;
    try {
        moving = segments.moveOne(recordings.getById(rec.id));
        await copying;
        deleting = engine.deleteRecording(rec.id);
        const outcome = await Promise.race([deleting.then(() => 'deleted'), new Promise(r => setTimeout(() => r('still waiting'), 5000))]);
        assert.equal(outcome, 'deleted', 'the deletion completes after its bounded wait');
        assert.equal(recordings.getById(rec.id), null);
        assert.equal(fs.existsSync(workDir), false);
        const pending = sqlite.getDb().prepare('SELECT path FROM recording_cleanup WHERE recording_id = ?').all(rec.id).map(x => x.path);
        assert.deepEqual(pending, [partial], 'the stuck writer\'s partial is recorded for removal');
        assert.equal(await engine._owners.sweepCleanup(), 1, 'a start-up sweep removes it');
        assert.equal(fs.existsSync(partial), false);
        unstick(); // the share answers again: the writer ends, and leaves nothing
        await moving;
        assert.deepEqual(leftIn(path.dirname(mp4), path.basename(mp4, '.mp4')), []);
        assert.equal(sqlite.getDb().prepare('SELECT COUNT(*) AS n FROM recording_cleanup').get().n, 0);
    } finally {
        unstick(); unhook(); engine._owners?._setStopWaitMs?.();
        await Promise.race([Promise.all([moving, deleting]), new Promise(r => setTimeout(r, 1000))]);
    }
});

// ---- Mark, 26 Oct ("fix it, carefully"; Codex review of 0274): a finished file published under its final
// name and not yet recorded in the database is still accounted for - the start-up sweep removes it unless a
// recording points at it, and never touches a file this code did not make.

const cleanupRows = () => sqlite.getDb().prepare('SELECT path FROM recording_cleanup').all().map(x => x.path);

test('#287: a move whose copy fails leaves neither its partial nor its journal row, before the move returns', async () => {
    const { rec, mp4 } = finishingRow();
    const away = `${mount}-away`;
    fs.renameSync(mount, away);
    try { await segments.finishOne(rec); } finally { fs.renameSync(away, mount); }
    assert.equal(recordings.getById(rec.id).segment_state, 'moving');
    const shareFs = load('services/shareFs.mts');
    const realStat = shareFs.stat;
    const realUnlink = shareFs.unlink;
    // The copy comes out the wrong size; the share is slow to answer the removal of its partial (well past the writer's end).
    replaceExport(shareFs, 'stat', async (f, ...r) => (String(f).endsWith('.partial') ? { size: 1, mtimeMs: 0 } : realStat(f, ...r)));
    replaceExport(shareFs, 'unlink', async (f, ...r) => { if (String(f).endsWith('.partial')) await sleep(1000); return realUnlink(f, ...r); });
    try {
        await segments.moveOne(recordings.getById(rec.id));
    } finally {
        replaceExport(shareFs, 'stat', realStat);
        replaceExport(shareFs, 'unlink', realUnlink);
    }
    const folder = path.dirname(mp4);
    assert.deepEqual(fs.readdirSync(folder).filter(n => n.startsWith(path.basename(mp4))), [], 'its partial is gone');
    await sleep(100);
    assert.deepEqual(cleanupRows().filter(p => p.startsWith(mp4)), [], 'and so is its journal row');
    assert.equal(recordings.getById(rec.id).segment_state, 'moving', 'it waits for the next move');
    await engine.deleteRecording(rec.id);
});

test('#287: a deletion while a failed MP4\'s partial is being removed returns only once it is gone, and leaves no journal row', async () => {
    const { rec, mp4 } = finishingRow();
    const shareFs = load('services/shareFs.mts');
    const realUnlink = shareFs.unlink;
    let unlinking;
    const atUnlink = new Promise(r => { unlinking = r; });
    // The share is slow to answer the removal of the partial (1 s).
    replaceExport(shareFs, 'unlink', async (f, ...r) => {
        if (/\.mp4\.\d+-[0-9a-f]+\.partial$/.test(String(f))) { unlinking(); await sleep(1000); }
        return realUnlink(f, ...r);
    });
    let left = null;
    try {
        await withTools({ ffmpeg: async (args) => { fs.writeFileSync(args[args.length - 1], Buffer.alloc(5000)); return { code: 1, tail: ['broken output'] }; } }, async () => {
            const finishing = segments.finishOne(recordings.getById(rec.id)).catch(() => {});
            await atUnlink; // the remux failed; its partial is being removed
            await engine.deleteRecording(rec.id);
            left = fs.readdirSync(path.dirname(mp4)).filter(n => n.startsWith(path.basename(mp4)));
            await finishing;
        });
    } finally {
        replaceExport(shareFs, 'unlink', realUnlink);
    }
    assert.deepEqual(left, [], 'the deletion returned only once the partial was gone');
    await sleep(100);
    assert.deepEqual(cleanupRows().filter(p => p.startsWith(mp4)), [], 'no journal row is left');
    assert.equal(recordings.getById(rec.id), null);
});

test('P1: a server stopped between publishing an MP4 and recording it leaves nothing the next start does not remove', async () => {
    const { rec, mp4 } = finishingRow();
    const folder = path.dirname(mp4);
    fs.mkdirSync(folder, { recursive: true });
    // The state a crash right after link() leaves: the writer's journalled partial and its new final name, one file.
    let partial;
    await engine._owners.write(rec.id, async (signal, made) => {
        partial = path.join(folder, `${path.basename(mp4)}.123-abcdef01.partial`);
        made(partial);
        fs.writeFileSync(partial, 'finished MP4');
        fs.linkSync(partial, mp4);
    });
    const someoneElses = path.join(folder, 'Somebody else.mp4');
    fs.writeFileSync(someoneElses, 'not ours');
    await engine._owners.sweepCleanup(); // the next start
    assert.equal(fs.existsSync(mp4), false, 'the unrecorded MP4 is removed with its partial');
    assert.equal(fs.existsSync(partial), false);
    assert.equal(fs.existsSync(someoneElses), true, 'a file this code did not make is never touched');
    assert.deepEqual(cleanupRows(), []);
    fs.unlinkSync(someoneElses);
});

test('P2: an MP4 published when recording it in the database fails is removed at the next start; the recording is made again', async () => {
    const { rec, mp4 } = finishingRow();
    const real = recordings.setSegmentFields;
    recordings.setSegmentFields = (id, fields) => {
        if (id === rec.id && fields.status === 'completed') throw new Error('database or disk is full');
        return real.call(recordings, id, fields);
    };
    try { await segments.finishOne(rec).catch(() => {}); } finally { recordings.setSegmentFields = real; }
    assert.equal(recordings.getById(rec.id).segment_state, 'finishing', 'not recorded as finished');
    assert.ok(fs.existsSync(mp4), 'published before the failure');
    await engine._owners.sweepCleanup();
    assert.equal(fs.existsSync(mp4), false, 'an MP4 no recording points at is removed');
    assert.deepEqual(cleanupRows(), []);
    await segments.finishOne(recordings.getById(rec.id)); // the queue tries again
    assert.equal(recordings.getById(rec.id).file_path, mp4, 'made again under its own name');
});

test('P3: a finished recording\'s MP4 is never removed by the sweep, and leaves no journal rows', async () => {
    const { rec, mp4 } = finishingRow();
    await segments.finishOne(rec);
    assert.equal(recordings.getById(rec.id).file_path, mp4);
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(cleanupRows(), [], 'nothing left listed once it is recorded');
    await engine._owners.sweepCleanup();
    assert.ok(fs.existsSync(mp4));
});

/**
 * #289: the sweep makes its file calls through shareFs (shareFs.local in appdata), not fs.promises. A test that wants one held or
 * failed replaces that call on both; the result restores them.
 */
const shareFsModule = load('services/shareFs.mts');
function patchIo(name, wrap) {
    const saved = [shareFsModule, shareFsModule.local].map((io) => [io, io[name]]);
    for (const [io, real] of saved) replaceExport(io, name, wrap(real));
    return () => { for (const [io, real] of saved) replaceExport(io, name, real); };
}
const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' });

// ---- Codex review of 0276 (26 Oct): the sweep removes only the very file it journalled, and keeps its
// record until every name of that file is gone.

test('Q1: a journalled final file that something else has since replaced at that name is left alone', async () => {
    const { rec, mp4 } = finishingRow();
    const real = recordings.setSegmentFields;
    recordings.setSegmentFields = (id, fields) => {
        if (id === rec.id && fields.status === 'completed') throw new Error('database or disk is full');
        return real.call(recordings, id, fields);
    };
    try { await segments.finishOne(rec).catch(() => {}); } finally { recordings.setSegmentFields = real; }
    assert.ok(fs.existsSync(mp4));
    fs.unlinkSync(mp4);
    fs.writeFileSync(mp4, 'somebody else\'s file, put there since'); // a different file at the journalled name
    await engine._owners.sweepCleanup();
    assert.equal(fs.readFileSync(mp4, 'utf8'), 'somebody else\'s file, put there since', 'not the file it journalled: kept');
    assert.deepEqual(cleanupRows(), [], 'and no longer listed');
    fs.unlinkSync(mp4);
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

test('Q2: a final name the sweep cannot remove keeps its partial listed, and the next start removes both', async () => {
    const { rec, mp4 } = finishingRow();
    const folder = path.dirname(mp4);
    fs.mkdirSync(folder, { recursive: true });
    let partial;
    await engine._owners.write(rec.id, async (signal, made) => {
        partial = path.join(folder, `${path.basename(mp4)}.123-abcdef02.partial`);
        made(partial);
        fs.writeFileSync(partial, 'finished MP4');
        fs.linkSync(partial, mp4); // stopped right after the link
    });
    // #289: the sweep's calls run in the share helper's worker; made in this process here so the failure can be injected.
    const shareFs = load('services/shareFs.mts');
    shareFs._inProcess(true);
    const realUnlink = fs.unlinkSync;
    fs.unlinkSync = (p, ...a) => { if (p === mp4) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return realUnlink(p, ...a); };
    try { await engine._owners.sweepCleanup(); } finally { fs.unlinkSync = realUnlink; shareFs._inProcess(false); }
    assert.ok(fs.existsSync(mp4), 'its removal failed');
    assert.ok(fs.existsSync(partial) && cleanupRows().includes(partial), 'so the partial stays listed - the way back to it');
    await engine._owners.sweepCleanup(); // the next start
    assert.equal(fs.existsSync(mp4), false);
    assert.equal(fs.existsSync(partial), false);
    assert.deepEqual(cleanupRows(), []);
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

test('Q3: a second name the sweep cannot even inspect keeps the partial listed, and the next start removes both', async () => {
    const { rec, mp4 } = finishingRow();
    const folder = path.dirname(mp4);
    fs.mkdirSync(folder, { recursive: true });
    let partial;
    await engine._owners.write(rec.id, async (signal, made) => {
        partial = path.join(folder, `${path.basename(mp4)}.123-abcdef03.partial`);
        made(partial);
        fs.writeFileSync(partial, 'finished MP4');
        fs.linkSync(partial, mp4); // stopped right after the link
    });
    // #289: the sweep's calls run in the share helper's worker; made in this process here so the failure can be injected.
    const shareFs = load('services/shareFs.mts');
    shareFs._inProcess(true);
    const realStat = fs.statSync;
    fs.statSync = (p, ...a) => { if (p === mp4) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return realStat(p, ...a); };
    try { await engine._owners.sweepCleanup(); } finally { fs.statSync = realStat; shareFs._inProcess(false); }
    assert.ok(fs.existsSync(partial) && cleanupRows().includes(partial), 'the partial stays listed');
    await engine._owners.sweepCleanup(); // the next start
    assert.equal(fs.existsSync(mp4), false);
    assert.equal(fs.existsSync(partial), false);
    assert.deepEqual(cleanupRows(), []);
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

// ---- Codex review of the whole journal (26 Oct): the start-up sweep runs before any queue touches a
// recording, the partial stays listed whenever it cannot be inspected, and a failed rollback keeps it.

test('R1: recovery never adopts a kept original the start-up sweep is about to remove - the queues wait for the sweep', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, mp4 } = finishingRow();
        const away = `${mount}-away`;
        fs.renameSync(mount, away);
        try { await segments.finishOne(rec); } finally { fs.renameSync(away, mount); }
        assert.equal(recordings.getById(rec.id).segment_state, 'moving');
        // A previous run published this original and stopped before recording it: journalled, unrecorded.
        const ts = segments.keptOriginalPath(mp4);
        fs.mkdirSync(path.dirname(ts), { recursive: true });
        fs.writeFileSync(ts, joined);
        engine._owners.published(ts, rec.id, load('services/shareFsWorker.mts').identityOfStat(fs.statSync(ts, { bigint: true }))); // #287: with its identity
        // The sweep is held while it inspects that file (a slow share at start-up).
        let reached, release;
        const inspecting = new Promise(r => { reached = r; });
        const gate = new Promise(r => { release = r; });
        const restore = patchIo('identity', (real) => async (p, ...a) => { if (p === ts) { reached(); await gate; } return real(p, ...a); });
        let sweeping, moving;
        try {
            sweeping = engine._owners.sweepCleanup();
            await inspecting;
            moving = segments.moveOne(recordings.getById(rec.id)); // the queue, started at once by init()
            await new Promise(r => setTimeout(r, 100));
        } finally { release(); restore(); }
        await sweeping;
        await moving;
        const done = recordings.getById(rec.id);
        assert.equal(done.segment_state, 'done');
        assert.ok(done.segment_original && fs.existsSync(done.segment_original), 'the recording\'s kept original is on the share');
        assert.deepEqual(fs.readFileSync(done.segment_original), joined);
        await engine.deleteRecording(rec.id);
    });
});

test('R2: a partial the sweep cannot inspect stays listed with its other name, and the next start removes both', async () => {
    const { rec, mp4 } = finishingRow();
    const folder = path.dirname(mp4);
    fs.mkdirSync(folder, { recursive: true });
    let partial;
    await engine._owners.write(rec.id, async (signal, made) => {
        partial = path.join(folder, `${path.basename(mp4)}.123-abcdef04.partial`);
        made(partial);
        fs.writeFileSync(partial, 'finished MP4');
        fs.linkSync(partial, mp4); // stopped right after the link
    });
    const restore = patchIo('nlink', (real) => async (p, ...a) => { if (p === partial) throw eio(); return real(p, ...a); });
    try { await engine._owners.sweepCleanup(); } finally { restore(); }
    assert.ok(fs.existsSync(partial) && cleanupRows().includes(partial), 'the partial stays listed');
    assert.ok(fs.existsSync(mp4));
    await engine._owners.sweepCleanup();
    assert.equal(fs.existsSync(mp4), false);
    assert.equal(fs.existsSync(partial), false);
    assert.deepEqual(cleanupRows(), []);
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

// #287: the finishing queue never runs two finishes of one recording at once. Two of them interleaved let one attempt's
// take-back remove the other's MP4 between its link and its row (the recording lost: completed, no file, no segments).
test('#287: two queue runs at once (one held by the legacy check on a slow share) finish a recording once, and it keeps its MP4', async () => {
    // An unproven kept original from an old build, so the first run awaits the share in the legacy check.
    const s = due({ windowMs: -100 });
    const legacy = recordings.create({ scheduled_id: s.id, title: 'legacy', channel_name: 'x', channel_logo: null,
        source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() - 60000, part: 1 });
    sqlite.getDb().prepare(`UPDATE recordings SET status = 'completed', file_path = ?, segment_state = 'done', segment_keep = 'x', segment_original = NULL WHERE id = ?`)
        .run(path.join(share, 'Fox Sports 505', 'legacy.mp4'), legacy.id);
    const { rec } = finishingRow();
    const shareFs = load('services/shareFs.mts');
    const realExists = shareFs.exists;
    const realStat = shareFs.stat;
    // A fresh queue (its legacy check not yet run), as at start.
    const queue = secondCopy('services/recordingSegments.mts');
    queue.configure({ recordingsRoot: async () => share, minFreeGB: async () => 0 });
    let running = 0;
    let most = 0;
    let remuxes = 0;
    const settled = [];
    try {
        replaceExport(shareFs, 'exists', async (f, ...r) => { if (String(f).includes('legacy')) await sleep(500); return realExists(f, ...r); });
        replaceExport(shareFs, 'stat', async (f, ...r) => { if (String(f).endsWith('.mp4')) await sleep(500); return realStat(f, ...r); });
        await withTools({ ffmpeg: async (args) => {
            remuxes++;
            running++;
            most = Math.max(most, running);
            await sleep(2000); // a remux well past the legacy check's 500 ms
            fs.writeFileSync(args[args.length - 1], Buffer.alloc(5000));
            running--;
            return { code: 0, tail: [] };
        } }, () => Promise.all([queue.processQueue().then(() => settled.push('first')), queue.processQueue().then(() => settled.push('second'))]));
    } finally {
        replaceExport(shareFs, 'exists', realExists);
        replaceExport(shareFs, 'stat', realStat);
    }
    assert.equal(most, 1, 'never two finishes of one recording at once');
    assert.deepEqual(settled, ['second', 'first'], 'the second run returned at once: the first had the queue');
    const row = recordings.getById(rec.id);
    assert.equal(row.segment_state, 'done');
    assert.ok(fs.existsSync(row.file_path), `its MP4 is there: ${row.file_path}`);
    assert.equal(remuxes, 1);
    recordings.setSegmentFields(legacy.id, { segment_state: 'failed', segment_keep: null });
    await engine.deleteRecording(rec.id);
});

test('#287: finishOne called twice at once for one recording runs once', async () => {
    const { rec } = finishingRow();
    let remuxes = 0;
    await withTools({ ffmpeg: async (args) => {
        remuxes++;
        await sleep(1000);
        fs.writeFileSync(args[args.length - 1], Buffer.alloc(5000));
        return { code: 0, tail: [] };
    } }, () => Promise.all([segments.finishOne(rec), segments.finishOne(rec)]));
    assert.equal(remuxes, 1, 'one remux');
    const row = recordings.getById(rec.id);
    assert.equal(row.segment_state, 'done');
    assert.ok(fs.existsSync(row.file_path));
    assert.deepEqual(fs.readdirSync(path.dirname(row.file_path)).filter(n => n.startsWith(row.segment_name)), [path.basename(row.file_path)], 'one copy');
    await engine.deleteRecording(rec.id);
});

// #287 (N1): a link the share refuses with an errno is a failed attempt, not a stall: three remuxes, then the .ts, then
// 'failed' with the segments kept - never a remux every tick.
for (const [code, kept] of [['EOPNOTSUPP', false], ['EIO', true]]) {
    test(`#287: a share whose link always answers ${code} uses up the attempts and waits (#569), its segments kept`, async () => {
        const shareFs = load('services/shareFs.mts');
        const realLink = shareFs.link;
        replaceExport(shareFs, 'link', async () => { throw Object.assign(new Error(code), { code }); });
        const { rec, workDir, mp4 } = finishingRow();
        let remuxes = 0;
        const journal = () => sqlite.getDb().prepare('SELECT path FROM recording_cleanup WHERE recording_id = ? AND kind = \'published\'').all(rec.id).map(r => r.path);
        try {
            await withTools({ ffmpeg: async (args) => { remuxes++; fs.writeFileSync(args[args.length - 1], Buffer.alloc(5000)); return { code: 0, tail: [] }; } }, async () => {
                // As processQueue does: a failed attempt rejects, and is logged.
                await segments.finishOne(recordings.getById(rec.id)).catch(() => {});
                assert.equal(recordings.getById(rec.id).segment_attempts, 1, 'the attempt counts');
                assert.deepEqual(journal(), kept ? [mp4] : [], kept ? 'the name it may have made stays journalled' : 'no link was made: not journalled');
                for (let i = 0; i < 5; i++) await segments.processQueue();
            });
        } finally { replaceExport(shareFs, 'link', realLink); }
        const row = recordings.getById(rec.id);
        assert.equal(remuxes, 3, 'three remuxes, no more');
        assert.equal(row.segment_state, 'finishing');
        assert.equal(row.status, 'recording');
        assert.ok(fs.existsSync(workDir), 'its segments are kept in appdata');
        assert.deepEqual(fs.readdirSync(path.dirname(mp4)).filter(n => n.startsWith(row.segment_name) && !n.endsWith('.partial')), [], 'nothing published');
    });
}

// #287 (Codex round 1): a start-up sweep that has read an old name's identity and is slow to unlink it must never remove
// the recording a later attempt publishes at that name (the queue goes on after the sweep's bounded wait).
test('#287: a sweep still removing an old name never removes the recording published there since', async () => {
    const { rec, mp4 } = finishingRow();
    fs.mkdirSync(path.dirname(mp4), { recursive: true });
    fs.writeFileSync(mp4, 'an earlier attempt, never recorded');
    engine._owners.published(mp4, rec.id, load('services/shareFsWorker.mts').identityOfStat(fs.statSync(mp4, { bigint: true })));
    let reached, resume;
    const atUnlink = new Promise(r => { reached = r; });
    const gate = new Promise(r => { resume = r; });
    const restore = patchIo('unlink', (real) => async (p, ...a) => { if (p === mp4) { reached(); await gate; } return real(p, ...a); });
    engine._owners._setSweepWaitMs(1000);
    let sweeping;
    try {
        sweeping = engine._owners.sweepCleanup(); // checks that file's identity, then waits at its unlink
        await atUnlink;
        await segments.finishOne(recordings.getById(rec.id)); // after the bounded wait: take-back, remux, publish
    } finally {
        resume();
        await sweeping;
        restore();
        engine._owners._setSweepWaitMs();
    }
    const row = recordings.getById(rec.id);
    assert.equal(row.segment_state, 'done');
    assert.ok(fs.existsSync(row.file_path), `its MP4 survives the late sweep: ${row.file_path}`);
    assert.equal(fs.statSync(row.file_path).size, 5000);
    assert.equal(fs.existsSync(mp4) && row.file_path !== mp4, false, 'the earlier attempt is gone');
    await engine.deleteRecording(rec.id);
});

// ---- Codex review of 0279 (26 Oct): exact inode comparison, and a stuck sweep never stalls the queues
// nor lets recovery adopt a file it may still remove.

test('S1: two files whose inode numbers differ only beyond 2^53 are never taken for one file', async () => {
    const { rec, mp4 } = finishingRow();
    const folder = path.dirname(mp4);
    fs.mkdirSync(folder, { recursive: true });
    let partial;
    await engine._owners.write(rec.id, async (signal, made) => {
        partial = path.join(folder, `${path.basename(mp4)}.123-abcdef05.partial`);
        made(partial);
        fs.writeFileSync(partial, 'a partial with a second name somewhere');
    });
    const unrelated = path.join(folder, 'Unrelated.mp4');
    fs.writeFileSync(unrelated, 'not ours');
    const fake = { [partial]: 9007199254740992n, [unrelated]: 9007199254740993n }; // equal as doubles
    const restoreIdentity = patchIo('identity', (real) => async (p, ...a) => (p in fake ? `1:${fake[p]}:5:6:7` : real(p, ...a)));
    const restoreLinks = patchIo('nlink', (real) => async (p, ...a) => (p === partial ? 2 : real(p, ...a)));
    try { await engine._owners.sweepCleanup(); } finally { restoreIdentity(); restoreLinks(); }
    assert.equal(fs.existsSync(unrelated), true, 'a different file is never removed');
    fs.unlinkSync(unrelated);
    await engine._owners.sweepCleanup();
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

test('S2: a sweep stuck on the share holds the queues for a bounded time only, and recovery never adopts what it may remove', async () => {
    await withTools({ duration: async (f) => (f.endsWith('recording.m3u8') ? null : 120) }, async () => {
        const { rec, mp4 } = finishingRow();
        const away = `${mount}-away`;
        fs.renameSync(mount, away);
        try { await segments.finishOne(rec); } finally { fs.renameSync(away, mount); }
        const ts = segments.keptOriginalPath(mp4);
        fs.mkdirSync(path.dirname(ts), { recursive: true });
        fs.writeFileSync(ts, joined); // published by a run that stopped before recording it
        const journalled = load('services/shareFsWorker.mts').identityOfStat(fs.statSync(ts, { bigint: true }));
        engine._owners.published(ts, rec.id, journalled); // #287: with its identity
        let unstick;
        const stuck = new Promise(r => { unstick = r; });
        const restore = patchIo('identity', (real) => async (p, ...a) => { if (p === ts) await stuck; return real(p, ...a); });
        engine._owners._setSweepWaitMs?.(200);
        let sweeping, moving;
        try {
            sweeping = engine._owners.sweepCleanup(); // never ends while the share is stuck
            moving = segments.moveOne(recordings.getById(rec.id));
            let bound;
            const outcome = await Promise.race([moving.then(() => 'moved'), new Promise(r => { bound = setTimeout(() => r('still waiting'), 5000); })]);
            clearTimeout(bound); // left running, it held the file's exit for 5 s
            assert.equal(outcome, 'moved', 'the queue goes on after its bounded wait');
            const done = recordings.getById(rec.id);
            // #287: the move takes that file back first (it is still the journalled one), so the name may be reused by a
            // copy of its own: the file at it is not the journalled one.
            const at = load('services/shareFsWorker.mts').identityOfStat(fs.statSync(done.segment_original, { bigint: true }));
            assert.notEqual(at, journalled, 'the file the sweep may still remove is not adopted');
            assert.ok(done.segment_original && fs.existsSync(done.segment_original));
        } finally { unstick(); restore(); engine._owners._setSweepWaitMs?.(); }
        await sweeping;
        const done = recordings.getById(rec.id);
        assert.ok(fs.existsSync(done.segment_original), 'its own original survives the late sweep');
        assert.deepEqual(fs.readFileSync(done.segment_original), joined);
        await engine.deleteRecording(rec.id);
    });
});

test('Q1b: a replacement that reuses the journalled file\'s inode number (as Linux does) is still left alone', async () => {
    const { rec, mp4 } = finishingRow();
    const real = recordings.setSegmentFields;
    recordings.setSegmentFields = (id, fields) => {
        if (id === rec.id && fields.status === 'completed') throw new Error('database or disk is full');
        return real.call(recordings, id, fields);
    };
    try { await segments.finishOne(rec).catch(() => {}); } finally { recordings.setSegmentFields = real; }
    const ours = fs.statSync(mp4, { bigint: true });
    fs.unlinkSync(mp4);
    fs.writeFileSync(mp4, 'a new file that the filesystem gave the same inode number');
    // The filesystem reuses the freed inode: same device and inode, but a different file.
    const restore = patchIo('identity', (real) => async (p, ...a) => {
        const id = await real(p, ...a);
        if (p !== mp4 || typeof id !== 'string') return id;
        return `${ours.dev}:${ours.ino}:${id.split(':').slice(2).join(':')}`;
    });
    try { await engine._owners.sweepCleanup(); } finally { restore(); }
    assert.equal(fs.readFileSync(mp4, 'utf8'), 'a new file that the filesystem gave the same inode number', 'kept');
    assert.deepEqual(cleanupRows(), []);
    fs.unlinkSync(mp4);
    recordings.setSegmentFields(rec.id, { status: 'failed', segment_state: 'failed' });
});

// ---- #290: the work folder a deleted recording left behind ----

test('#290: the queue removes the rec-<id> folder of a recording that no longer exists, and nothing else', async () => {
    const rec = recordings.create({ scheduled_id: null, title: 'Kept folder', channel_name: 'Fox Sports 505', channel_logo: null,
        source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() - 60000 });
    recordings.finish(rec.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 1, duration_sec: 1, error: null }); // its row exists: its folder must stay
    fs.mkdirSync(path.join(segments.workDirFor(rec.id), 'e1'), { recursive: true });
    fs.utimesSync(segments.workDirFor(rec.id), new Date(Date.now() - 10 * 60 * 1000), new Date(Date.now() - 10 * 60 * 1000));
    const old = new Date(Date.now() - 10 * 60 * 1000);
    const orphan = segments.workDirFor(9000290);
    const young = segments.workDirFor(9000291);
    const stranger = path.join(workRoot, 'not-a-recording-folder');
    for (const d of [orphan, young, stranger]) fs.mkdirSync(path.join(d, 'e1'), { recursive: true });
    fs.utimesSync(orphan, old, old);
    fs.utimesSync(stranger, old, old);
    try {
        assert.equal(await segments.removeOrphanWork(Date.now()), 1);
        assert.equal(fs.existsSync(orphan), false, 'the folder of a deleted recording is removed');
        assert.equal(fs.existsSync(young), true, 'one made in the last minutes may belong to a recording being started');
        assert.equal(fs.existsSync(stranger), true, 'a folder that is not rec-<n> is never touched');
        assert.equal(fs.existsSync(segments.workDirFor(rec.id)), true, 'a folder whose recording exists is never touched');
        // and the finishing queue runs the pass (a call is skipped while another is running: the engine's own tick may be)
        fs.mkdirSync(path.join(orphan, 'e1'), { recursive: true });
        fs.utimesSync(orphan, old, old);
        for (let i = 0; i < 100 && fs.existsSync(orphan); i++) { await segments.processQueue(Date.now() + 60 * 60 * 1000 * (i + 1)); await sleep(25); }
        assert.equal(fs.existsSync(orphan), false, 'the queue removes it');
        assert.equal(fs.existsSync(segments.workDirFor(rec.id)), true);
    } finally {
        fs.rmSync(young, { recursive: true, force: true });
        fs.rmSync(stranger, { recursive: true, force: true });
        fs.rmSync(segments.workDirFor(rec.id), { recursive: true, force: true });
    }
});

test('#578: sealing a part keeps the time of its last growth, which a restart takes the missing end from', () => {
    const dir = fs.mkdtempSync(path.join(sandbox, 'seal-')), epoch = path.join(dir, 'e1'), list = path.join(epoch, 'archive.m3u8');
    fs.mkdirSync(epoch);
    fs.writeFileSync(path.join(epoch, 'a000000.ts'), 'x'.repeat(188));
    fs.writeFileSync(list, '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\na000000.ts\n');
    const grew = new Date(Date.now() - 3600000);
    fs.utimesSync(list, grew, grew);
    // As at an end the database could not save (a full disk): sealed now, read by the start after.
    segments.sealAll(dir);
    assert.match(fs.readFileSync(list, 'utf8'), /#EXT-X-ENDLIST/);
    assert.ok(Math.abs(fs.statSync(list).mtimeMs - grew.getTime()) < 1000, `${new Date(fs.statSync(list).mtimeMs).toISOString()}`);
    // A part whose list is made again keeps it too.
    fs.writeFileSync(path.join(epoch, 'a000001.ts'), 'x'.repeat(188));
    fs.utimesSync(list, grew, grew);
    segments.sealAll(dir);
    assert.match(fs.readFileSync(list, 'utf8'), /a000001\.ts/);
    assert.ok(Math.abs(fs.statSync(list).mtimeMs - grew.getTime()) < 1000, 'listed again');
    fs.rmSync(dir, { recursive: true, force: true });
});
