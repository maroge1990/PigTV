const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { until: untilTicked } = require('./helpers/fakeSegmentFfmpeg');
const {
    sandbox, share, recordingsPath, slowShare, load, db, engine, segments, shareFs, fake, slowRecordings,
    blocked, pooled, real, loopFreeze, state, recordingSetup, finishLeftovers, capturing, until, cleanupRow,
    completedRecording, foxFooty, captured, queueUntil, later, filesOf, leftInAppdata, stallingHelpers,
    journalOf
} = require('./helpers/shareHang');

// #8: a hung recordings share must not freeze the server: Status, the folder check, a recording's start and end, deletes,
// and its publication on the share (#287). The share and how it hangs: helpers/shareHang.js. What follows a publication
// is in share-hang-prepare.test.js, playing and copying in share-hang-serve.test.js.

test('GET /api/status answers at once and never touches the share', async () => {
    blocked.length = 0;
    const began = Date.now();
    const r = await fetch(`${state.base}/api/status`, { headers: { Authorization: `Bearer ${state.token}` } });
    const ms = Date.now() - began;
    assert.equal(r.status, 200);
    assert.deepEqual(blocked, [], 'no synchronous call on the share');
    assert.ok(ms < 1000, `answered in ${ms} ms`);
    const body = await r.json();
    assert.equal(JSON.stringify(body).includes('hunter'), false);
});

test('the folder health check reports a hung share as unresponsive without freezing the loop', async () => {
    blocked.length = 0;
    const { result, worst } = await loopFreeze(() => engine.checkFolderHealthNow());
    assert.equal(result.ok, false);
    assert.equal(result.problem, 'unresponsive');
    assert.deepEqual(blocked, []);
    assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
});

test('getRecordingsRoot fails with a clear reason instead of blocking, and the helper comes back for a working folder', async () => {
    blocked.length = 0;
    const { worst } = await loopFreeze(() => assert.rejects(() => engine.getRecordingsRoot(), /not responding/));
    assert.deepEqual(blocked, []);
    assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    const elsewhere = path.join(sandbox, 'local-recordings');
    fs.mkdirSync(elsewhere);
    await db.settings.update({ recordingsPath: elsewhere });
    try {
        assert.equal(await engine.getRecordingsRoot(), elsewhere, 'a fresh helper answers for a healthy folder');
        assert.equal((await engine.checkFolderHealthNow()).ok, true);
    } finally {
        await db.settings.update({ recordingsPath });
    }
});

test('#142: helpers stuck after a kill are bounded; calls then fail at once until one exits', async () => {
    const { EventEmitter } = require('node:events');
    const realFork = shareFs._spawner.fork;
    const forks = [];
    shareFs.reset();
    shareFs.tuning.timeoutMs = 100;
    shareFs._spawner.fork = () => {
        const fake = Object.assign(new EventEmitter(), {
            connected: true, exitCode: null, signalCode: null,
            send() {}, kill() { this.connected = false; }, unref() {}, channel: { ref() {}, unref() {} }
        });
        forks.push(fake);
        return fake;
    };
    try {
        await assert.rejects(() => shareFs.exists('/anywhere'), { code: 'SHARE_UNRESPONSIVE' });
        await assert.rejects(() => shareFs.exists('/anywhere'), { code: 'SHARE_UNRESPONSIVE' });
        assert.equal(forks.length, 2);
        const began = Date.now();
        await assert.rejects(() => shareFs.exists('/anywhere'), { code: 'SHARE_UNRESPONSIVE' });
        assert.ok(Date.now() - began < 50, 'failed at once');
        assert.equal(forks.length, 2, 'no third helper while two are stuck');
        forks[0].emit('exit', null, 'SIGKILL');
        await assert.rejects(() => shareFs.exists('/anywhere'), { code: 'SHARE_UNRESPONSIVE' });
        assert.equal(forks.length, 3, 'one exited: a new helper may try');
    } finally {
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
    }
});

test('#144: a recording starts and its capture ends without a synchronous call on the share', async () => {
    db.settings._fixedForTests({ sharedIngestEnabled: false }); await db.settings.update({ recordingsPath: slowRecordings, maxConcurrentRecordings: 2 });
    const { s, scheduled, recordings } = await recordingSetup('Show');
    // The capture alone: the MP4 (made right after) is the next tests'.
    const realQueue = segments.processQueue;
    replaceExport(segments, 'processQueue', async () => {});
    blocked.length = 0;
    try {
        let rec;
        const { worst } = await loopFreeze(async () => {
            rec = await capturing(s, recordings);
            await engine.cancelScheduled(s.id);
            await untilTicked(engine, () => recordings.getById(rec.id).segment_state !== 'capturing', 'the capture ended');
        });
        const ended = recordings.getById(rec.id);
        assert.equal(ended.segment_state, 'finishing', 'its segments wait for their MP4');
        assert.equal(ended.status, 'recording');
        assert.ok(segments.archiveSegmentCount(rec.work_dir) >= 1, 'what it captured is kept');
        assert.ok(!rec.work_dir.startsWith(slowShare), 'captured into appdata');
        assert.deepEqual(real(() => fs.readdirSync(slowRecordings)), [], 'nothing on the share yet');
        // #146 (the cancel is the last word) for the segmented exit, which reads nothing from the share.
        assert.equal(scheduled.getById(s.id).status, 'cancelled', 'the cancel is the last word');
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        replaceExport(segments, 'processQueue', realQueue);
        await finishLeftovers();
    }
});

test('#144, #287: the MP4 is published to a share that answers its checks without a synchronous call on the share', async () => {
    db.settings._fixedForTests({ sharedIngestEnabled: false }); await db.settings.update({ recordingsPath: slowRecordings, maxConcurrentRecordings: 2 });
    const { s, recordings } = await recordingSetup('Published');
    state.hangMs = 1000; // each synchronous call still freezes the loop far past the 300 ms allowed, but the test ends sooner
    blocked.length = 0;
    const remux = engine._nativeTools.ffmpeg;
    let remuxOpts = null;
    engine._nativeTools.ffmpeg = (args, opts) => { remuxOpts = opts; return remux(args, opts); };
    try {
        let rec;
        const { worst } = await loopFreeze(async () => {
            rec = await capturing(s, recordings);
            await engine.cancelScheduled(s.id);
            await untilTicked(engine, () => recordings.getById(rec.id).status === 'completed', 'finished', 30000);
        });
        const done = recordings.getById(rec.id);
        assert.equal(done.segment_state, 'done');
        assert.ok(done.file_path.startsWith(path.join(slowRecordings, 'Fox Footy') + path.sep), done.file_path);
        assert.equal(done.file_size_bytes, 5000);
        assert.equal(remuxOpts.sizeOf, shareFs.sizeOf, "the remux's stall watchdog reads the share through shareFs");
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        engine._nativeTools.ffmpeg = remux;
        state.hangMs = 3000;
        await finishLeftovers();
    }
});

test('#144: a share that does not answer when the MP4 is due: it waits in appdata, playable; the loop and another recording go on; it moves once the share answers', async () => {
    const hungRecordings = path.join(share, 'Recordings');
    db.settings._fixedForTests({ sharedIngestEnabled: false }); await db.settings.update({ recordingsPath: hungRecordings, maxConcurrentRecordings: 3, maxProviderStreams: 3 });
    shareFs.reset();
    const { s, scheduled, recordings } = await recordingSetup('Hung at the end');
    blocked.length = 0;
    let rec;
    try {
        const { worst } = await loopFreeze(async () => {
            rec = await capturing(s, recordings);
            await engine.cancelScheduled(s.id);
            const now = Date.now();
            const other = scheduled.create({ title: 'Another', description: null, source_id: s.source_id, channel_item_id: 'pos_1', channel_stable_id: 'ff',
                channel_name: 'Fox Footy', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
                pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
            await untilTicked(engine, () => recordings.getById(rec.id).segment_state === 'moving', 'waiting to move', 15000);
            await untilTicked(engine, () => recordings.listBySchedule(other.id)[0]?.segment_state === 'capturing', 'another recording starts meanwhile', 15000);
            await engine.cancelScheduled(other.id);
        });
        const waiting = recordings.getById(rec.id);
        assert.equal(waiting.status, 'completed', 'playable meanwhile');
        assert.equal(waiting.file_path, path.join(rec.work_dir, 'final.mp4'), 'its MP4 waits in appdata');
        assert.ok(fs.existsSync(waiting.file_path));
        assert.ok(segments.status().waitingToMove.some(r => r.id === rec.id), 'listed as waiting to move');
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        await engine.stopAllActive(3000);
    }
    // The share answers again: the next move (its retry is 15 min later) puts the MP4 on it. Its calls on the share are
    // the publish case above; here only the outcome counts.
    const hangWas = process.env.PIGTV_TEST_SHARE_HANG;
    delete process.env.PIGTV_TEST_SHARE_HANG;
    shareFs.reset();
    state.bypass = true;
    try {
        for (let i = 0; i < 20 && recordings.getById(rec.id).segment_state !== 'done'; i++) {
            await segments.processQueue(Date.now() + 16 * 60 * 1000);
            await new Promise(r => setTimeout(r, 25));
        }
        const moved = recordings.getById(rec.id);
        assert.equal(moved.segment_state, 'done', 'moved once the share answers');
        assert.ok(moved.file_path.startsWith(path.join(hungRecordings, 'Fox Footy') + path.sep), moved.file_path);
        assert.ok(fs.existsSync(moved.file_path));
        assert.equal(fs.existsSync(rec.work_dir), false, 'and the work folder is gone');
    } finally {
        state.bypass = false;
        process.env.PIGTV_TEST_SHARE_HANG = hangWas;
        shareFs.reset();
        await finishLeftovers();
    }
});

/**
 * A stand-in share helper that answers from this process (the real calls, unblocked) but holds any call `hold(op,
 * file)` picks until `release()`: a share that answers late at exactly the wrong moment.
 */
function deferringHelper(hold, onHeld = () => {}) {
    const { EventEmitter } = require('node:events');
    const { run } = load('services/shareFsWorker.mts');
    const held = [];
    const fake = Object.assign(new EventEmitter(), {
        connected: true, exitCode: null, signalCode: null, unref() {}, channel: { ref() {}, unref() {} },
        kill() { this.connected = false; this.emit('exit', null, 'SIGKILL'); },
        send(msg) {
            const answer = () => {
                // The helper's calls are not this process's: run them with the real (unblocked) fs.
                let result;
                const { id, op, file, ...extra } = msg;
                try { result = real(() => run(op, file, extra)); } catch (err) { return fake.emit('message', { id, error: err.message, code: err.code }); }
                fake.emit('message', { id: msg.id, result });
            };
            if (hold(msg.op, msg.file, msg)) { held.push(answer); onHeld(); } else setImmediate(answer);
        }
    });
    return { fake, release: () => { for (const a of held.splice(0)) a(); }, heldCount: () => held.length };
}

test('#145: a cancel while the share is checked at the start starts nothing', async () => {
    db.settings._fixedForTests({ sharedIngestEnabled: false }); await db.settings.update({ recordingsPath: slowRecordings });
    const realFork = shareFs._spawner.fork;
    // A segmented start checks the share (its MP4 goes there) before it creates anything: held at its write test.
    let armed = false; // not the folder health check engine.init makes
    const helper = deferringHelper((op, file) => armed && op === 'writeProbe' && file === slowRecordings);
    shareFs.reset();
    shareFs._spawner.fork = () => helper.fake;
    try {
        const { s, scheduled, recordings } = await recordingSetup('Cancelled while checking');
        await engine.checkFolderHealthNow();
        armed = true;
        const ticks = [];
        for (let i = 0; i < 100 && helper.heldCount() === 0; i++) {
            ticks.push(engine.tick());
            await new Promise(r => setTimeout(r, 30));
        }
        assert.equal(helper.heldCount(), 1, 'the share check is waiting on the share');
        await engine.cancelScheduled(s.id);
        helper.release();
        await Promise.all(ticks);
        await new Promise(r => setTimeout(r, 200));
        assert.deepEqual(recordings.listBySchedule(s.id), [], 'no recording was created');
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
        assert.ok(!engine.listActive().some(r => r.id === s.id), 'no capture runs');
        assert.equal(fake.captures().length, 0, 'ffmpeg never started');
    } finally {
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        await finishLeftovers();
    }
});

// ---- #141: deleting recordings and the start-up clean-up ----

test('#141: a delete while the share is not answering is refused, and nothing of the recording is touched', async () => {
    const { recordings } = load('db/recordingsDb.mts');
    const owners = load('services/recordingOwners.mts');
    const rec = completedRecording(path.join(recordingsPath, 'Hung.ts'), 'Hung');
    blocked.length = 0;
    const { worst } = await loopFreeze(() => assert.rejects(() => engine.deleteRecording(rec.id), /not responding/));
    assert.deepEqual(blocked, [], 'no synchronous call on the share');
    assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    assert.ok(recordings.getById(rec.id), 'the recording is still listed');
    assert.ok(real(() => fs.existsSync(rec.file_path)), 'its file is untouched');
    assert.ok(owners.owned(rec.id), '#149: and not retired: its jobs carry on as before');
    shareFs.reset();
});

test('#141: a file the share stops answering on is listed; the recording goes at once, the file once the share answers', async () => {
    await db.settings.update({ recordingsPath: path.join(slowShare, 'Recordings') });
    const { recordings } = load('db/recordingsDb.mts');
    const ts = path.join(slowShare, 'Recordings', 'Gone.ts');
    const mp4 = path.join(slowShare, 'Recordings', 'Gone.mp4');
    const rec = completedRecording(ts, 'Gone');
    real(() => fs.writeFileSync(mp4, 'sidecar'));
    const realFork = shareFs._spawner.fork;
    // The share answers everything but the removal of the recording's own file, which it never answers.
    const helper = deferringHelper((op, file) => op === 'unlink' && file === ts);
    shareFs.reset();
    shareFs.tuning.timeoutMs = 300;
    shareFs._spawner.fork = () => helper.fake;
    blocked.length = 0;
    try {
        const { worst } = await loopFreeze(() => engine.deleteRecording(rec.id));
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        assert.ok(!recordings.getById(rec.id), 'the recording is gone');
        assert.equal(real(() => fs.existsSync(mp4)), false, 'what the share answered for is removed');
        assert.ok(real(() => fs.existsSync(ts)), 'the file it did not answer for is still there');
        const row = cleanupRow(ts);
        assert.equal(row?.kind, 'deleted', 'and listed for removal');
        assert.ok(row.identity, 'as that very file');
    } finally {
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
    }
    // The share answers again: the next folder check removes it.
    await engine.checkFolderHealthNow();
    assert.ok(await until(() => !real(() => fs.existsSync(ts)), 5000), 'removed once the share answers');
    assert.ok(await until(() => !cleanupRow(ts), 2000), 'and no longer listed');
    await db.settings.update({ recordingsPath });
});

test('#141: start-up clean-up of interrupted compressions and old MP4s goes through the helper, before the queues run', async () => {
    await db.settings.update({ recordingsPath: path.join(slowShare, 'Recordings') });
    const { recordings } = load('db/recordingsDb.mts');
    const owners = load('services/recordingOwners.mts');
    const { compressionTargetPath, nativePlaybackTargetPath } = load('services/recordingMedia.mts');
    const sql = load('db/sqlite.mts').getDb();
    const squash = completedRecording(path.join(slowShare, 'Recordings', 'Squash.mkv'), 'Squash');
    const target = compressionTargetPath(squash.file_path);
    real(() => { fs.writeFileSync(target, 'truncated'); fs.writeFileSync(`${target}.partial`, 'old'); });
    sql.prepare(`UPDATE recordings SET compress_status = 'running' WHERE id = ?`).run(squash.id);
    const old = completedRecording(path.join(slowShare, 'Recordings', 'Old.mkv'), 'Old');
    const native = nativePlaybackTargetPath(old.file_path);
    real(() => fs.writeFileSync(native, 'copied audio'));
    sql.prepare(`UPDATE recordings SET native_status = 'ready', native_version = NULL WHERE id = ?`).run(old.id);
    blocked.length = 0;
    try {
        const { worst } = await loopFreeze(async () => { engine._reconcileJobsOnStartup(); await owners.whenSwept(); });
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        assert.equal(real(() => fs.existsSync(target)), false, 'the interrupted compression output is gone before the queue may run');
        assert.equal(real(() => fs.existsSync(`${target}.partial`)), false);
        assert.equal(real(() => fs.existsSync(native)), false, 'the old MP4 is gone');
        assert.equal(recordings.getById(old.id).native_status, 'pending', 'and it is prepared again');
        assert.equal(recordings.getById(squash.id).compress_status, null, 'waiting for nothing: compression was removed');
    } finally {
        sql.prepare(`UPDATE recordings SET compress_status = NULL, native_status = NULL WHERE id IN (?, ?)`).run(squash.id, old.id);
        await db.settings.update({ recordingsPath });
    }
});

test('#141: a recording cut short by a restart is finished with its size read through the helper', async () => {
    await db.settings.update({ recordingsPath: path.join(slowShare, 'Recordings') });
    const { s, scheduled, recordings } = await recordingSetup('Cut short');
    const file = path.join(slowShare, 'Recordings', 'Cut short.ts');
    real(() => fs.writeFileSync(file, Buffer.alloc(5000)));
    const rec = recordings.create({ scheduled_id: s.id, title: 'Cut short', channel_name: 'Fox Footy', channel_logo: null,
        source_id: s.source_id, channel_item_id: 'pos_1', file_path: file, started_at: Date.now() - 60000 });
    load('db/sqlite.mts').getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording', recording_id = ? WHERE id = ?`).run(rec.id, s.id);
    blocked.length = 0;
    try {
        const { worst } = await loopFreeze(() => engine._reconcileOnStartup());
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        assert.ok(await until(() => recordings.getById(rec.id).status !== 'recording', 3000), 'finished');
        assert.equal(recordings.getById(rec.id).status, 'completed');
        assert.equal(recordings.getById(rec.id).file_size_bytes, 5000);
        assert.equal(scheduled.getById(s.id).status, 'failed');
    } finally {
        await db.settings.update({ recordingsPath });
    }
});

test('#151: a second delete of the same recording joins the first, and a path another recording points at is kept', async () => {
    await db.settings.update({ recordingsPath: path.join(slowShare, 'Recordings') });
    const { recordings } = load('db/recordingsDb.mts');
    const dir = path.join(slowShare, 'Recordings');
    const rec = completedRecording(path.join(dir, 'Twice.ts'), 'Twice');
    // Another recording whose own file has a name in this one's family ("<name>.mp4").
    const other = completedRecording(path.join(dir, 'Twice.mp4'), 'Twice, kept');
    try {
        const first = engine.deleteRecording(rec.id);
        const second = engine.deleteRecording(rec.id);
        assert.equal(second, first, 'one deletion, not two interleaving');
        await first;
        assert.ok(!recordings.getById(rec.id));
        assert.ok(recordings.getById(other.id), 'the other recording stays');
        assert.ok(real(() => fs.existsSync(other.file_path)), 'and so does its file');
    } finally {
        await db.settings.update({ recordingsPath });
    }
});

// ---- #287: every way a finished recording reaches the share, and a share that stalls mid-publish ----

/** The recording's segments joined, as the archive lists them (what a kept original must be, byte for byte). */
function segmentBytes(rec) {
    const epochs = fs.readdirSync(rec.work_dir).filter(d => /^e\d+$/.test(d)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    return Buffer.concat(epochs.flatMap((e) => {
        const listed = fs.readFileSync(path.join(rec.work_dir, e, 'archive.m3u8'), 'utf8').match(/^a\d+\.ts$/mg) || [];
        return listed.map(n => fs.readFileSync(path.join(rec.work_dir, e, n)));
    }));
}

test('#287: an MP4 left in appdata moves to a share that answers its checks without a synchronous call on the share', async () => {
    const { rec, recordings } = await captured('Moved later');
    state.hangMs = 400; // each synchronous call still freezes the loop past the 300 ms allowed
    try {
        await leftInAppdata(rec, recordings);
        blocked.length = 0;
    pooled.length = 0;
        const { worst } = await loopFreeze(() => queueUntil(() => recordings.getById(rec.id).segment_state === 'done', 'moved', { at: later }));
        const moved = recordings.getById(rec.id);
        assert.ok(moved.file_path.startsWith(foxFooty + path.sep), moved.file_path);
        assert.equal(real(() => fs.statSync(moved.file_path).size), 5000);
        assert.deepEqual(filesOf(rec), [path.basename(moved.file_path)], 'one file, no partial left');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.deepEqual([...pooled], [], '#289: and no asynchronous one (a pool thread) either');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        state.hangMs = 3000;
        await finishLeftovers();
    }
});

test('#287: a recording that keeps its original adopts the one already on the share without a synchronous call on the share', async () => {
    const { rec, recordings } = await captured('Kept');
    // Its audio cannot be decode-checked: the MP4 plays but is not proven, so the segments are kept beside it (DVR-1).
    engine._nativeTools.audioErrors = async () => null;
    // Its original is already there, byte for byte its segments (a restart after the copy): adopted, not copied again.
    const original = path.join(foxFooty, `${rec.segment_name}.ts`);
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(original, segmentBytes(rec)); });
    state.hangMs = 400;
    blocked.length = 0;
    pooled.length = 0;
    try {
        const { worst } = await loopFreeze(() => queueUntil(() => recordings.getById(rec.id).segment_state === 'done', 'finished'));
        const done = recordings.getById(rec.id);
        assert.ok(done.segment_keep, 'its original is kept');
        assert.equal(done.segment_original, original, 'the file on the share is adopted as its original');
        assert.ok(done.file_path.startsWith(foxFooty + path.sep), done.file_path);
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.deepEqual([...pooled], [], '#289: and no asynchronous one (a pool thread) either');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        engine._nativeTools.audioErrors = async () => 0;
        state.hangMs = 3000;
        await finishLeftovers();
    }
});

test('#287: a recording deleted while its MP4 is made leaves nothing on the share, without a synchronous call on the share', async () => {
    const { rec, recordings } = await captured('Deleted while made');
    const remux = engine._nativeTools.ffmpeg;
    let deletion = null;
    // The deletion lands while ffmpeg writes the MP4: it stops it (the abort), and the partial on the share must go.
    engine._nativeTools.ffmpeg = async (args, opts) => {
        await remux(args, opts);
        deletion = engine.deleteRecording(rec.id);
        if (!opts.signal.aborted) await once(opts.signal, 'abort');
        return { code: -1, tail: ['Stopped: the recording was deleted'] };
    };
    state.hangMs = 400;
    blocked.length = 0;
    try {
        const { worst } = await loopFreeze(async () => {
            await queueUntil(() => deletion !== null, 'the MP4 is being made');
            await deletion;
            await queueUntil(() => !recordings.getById(rec.id), 'deleted');
        });
        assert.deepEqual(filesOf(rec), [], 'nothing of it is left on the share');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        engine._nativeTools.ffmpeg = remux;
        state.hangMs = 3000;
        await finishLeftovers();
    }
});

test('#287: a recording deleted just as its MP4 is published takes that copy back without a synchronous call on the share', async () => {
    const owners = load('services/recordingOwners.mts');
    const { rec, recordings } = await captured('Deleted while published');
    state.hangMs = 400;
    const published = owners.published;
    try {
        await leftInAppdata(rec, recordings);
        // The deletion retires it the moment its MP4 has its final name (once the link waits on the share, that is a
        // window a deletion can land in): the move takes that copy back (withdraw).
        replaceExport(owners, 'published', (p, id, ...rest) => { const ok = published(p, id, ...rest); if (id === rec.id) owners.retire(id); return ok; });
        blocked.length = 0;
        const { worst } = await loopFreeze(() => queueUntil(() => !owners.owned(rec.id) && filesOf(rec).length === 0, 'the move ran and took its copy back', { at: later }));
        replaceExport(owners, 'published', published);
        await new Promise(r => setTimeout(r, 100));
        assert.equal(owners.owned(rec.id), false, 'it was retired');
        assert.deepEqual(filesOf(rec), [], 'the published copy is taken back');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        replaceExport(owners, 'published', published);
        state.hangMs = 3000;
        await engine.deleteRecording(rec.id).catch(() => {});
        await finishLeftovers();
    }
});

test('#287: an MP4 that cannot be made: the segments go to the share as a .ts without a synchronous call on the share', async () => {
    const { rec, recordings } = await captured('Only a ts');
    const joined = segmentBytes(rec).length;
    const remux = engine._nativeTools.ffmpeg;
    engine._nativeTools.ffmpeg = async () => ({ code: 1, tail: ['Invalid data found when processing input'] });
    state.hangMs = 400;
    blocked.length = 0;
    pooled.length = 0;
    try {
        const { worst } = await loopFreeze(() => queueUntil(() => recordings.getById(rec.id).segment_state === 'done', 'delivered as a .ts after three attempts'));
        const done = recordings.getById(rec.id);
        assert.equal(done.file_path, path.join(foxFooty, `${rec.segment_name}.ts`));
        assert.equal(done.file_size_bytes, joined);
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.deepEqual([...pooled], [], '#289: and no asynchronous one (a pool thread) either');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        engine._nativeTools.ffmpeg = remux;
        state.hangMs = 3000;
        await finishLeftovers();
    }
});

test('#287: the stall watchdog of an ffmpeg writing to the share reads its size without a synchronous call on the share', async () => {
    const media = load('services/recordingMedia.mts');
    engine.init({ ffmpegPath: fake.path, ffprobePath: 'ffprobe' });
    engine.shutdown();
    // The fake (no "-f hls") writes one growing file at its last argument, as the remux writes its MP4 to the share; the
    // finishing queue passes the bounded check (shareFs.sizeOf), as the publish test below checks.
    const out = path.join(slowRecordings, 'Watched.mp4.partial');
    const stop = new AbortController();
    state.hangMs = 400;
    blocked.length = 0;
    try {
        const { result, worst } = await loopFreeze(async () => {
            // A 1 s stall window, so the watchdog (every min(30 s, stallMs)) checks the size twice before the stop.
            const run = media.runFfmpegCollectingTail(['-i', 'http://provider.invalid/ff.ts', out], { watchFile: out, stallMs: 1000, signal: stop.signal, sizeOf: shareFs.sizeOf });
            await new Promise(r => setTimeout(r, 2500));
            stop.abort();
            return run;
        });
        assert.ok(result.tail.some(l => /deleted/.test(l)), 'stopped by the signal');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        state.hangMs = 3000;
        real(() => { try { fs.unlinkSync(out); } catch { /* none */ } });
        fake.reset();
    }
});

test('#287: the stall watchdog runs one size check at a time, and a size it cannot read counts as no growth', async () => {
    const media = load('services/recordingMedia.mts');
    media.setToolPaths({ ffmpegPath: process.execPath });
    try {
        // A check that never answers (a share that hangs) is not stacked up by the next ticks (every 300 ms).
        let calls = 0;
        const stop = new AbortController();
        const run = media.runFfmpegCollectingTail(['-e', 'setTimeout(() => {}, 10000)'], { watchFile: path.join(slowRecordings, 'x.partial'), stallMs: 300,
            signal: stop.signal, sizeOf: () => { calls++; return new Promise(() => {}); } });
        await new Promise(r => setTimeout(r, 1500));
        stop.abort();
        await run;
        assert.equal(calls, 1, 'one check at a time');
        // Sizes it cannot read (null): no growth, so it is stopped once the stall window has passed, as before.
        const r = await media.runFfmpegCollectingTail(['-e', 'setTimeout(() => {}, 20000)'], { watchFile: path.join(slowRecordings, 'y.partial'), stallMs: 300,
            sizeOf: async () => null });
        assert.ok(r.tail.some(l => /did not grow/.test(l)), r.tail.join(' | '));
    } finally {
        engine.init({ ffmpegPath: fake.path, ffprobePath: 'ffprobe' });
        engine.shutdown();
    }
});

test('#287: an ffmpeg job on a local file is never stopped because the share is hung (no size check of its own: read here, as before)', async () => {
    const media = load('services/recordingMedia.mts');
    engine.init({ ffmpegPath: fake.path, ffprobePath: 'ffprobe' });
    engine.shutdown();
    // The share's helpers are stuck: every shareFs call fails at once.
    shareFs.reset();
    shareFs._stuck.add({ stuck: 1 });
    shareFs._stuck.add({ stuck: 2 });
    const out = path.join(sandbox, 'local-job', 'Compressed.mp4.partial');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const stop = new AbortController();
    try {
        await assert.rejects(() => shareFs.stat(out), { code: 'SHARE_UNRESPONSIVE' });
        // Preparation passes no size check: a growing local file keeps it running past two stall windows.
        const run = media.runFfmpegCollectingTail(['-i', 'http://provider.invalid/ff.ts', out], { watchFile: out, stallMs: 1000, signal: stop.signal });
        await new Promise(r => setTimeout(r, 3500));
        stop.abort();
        const result = await run;
        assert.ok(!result.tail.some(l => /did not grow/.test(l)), result.tail.join(' | '));
        assert.ok(result.tail.some(l => /deleted/.test(l)), 'it ran until stopped');
    } finally {
        shareFs.reset();
        fs.rmSync(path.dirname(out), { recursive: true, force: true });
        fake.reset();
    }
});

test('#287: a kept original an earlier build left unproven is checked without a synchronous call on the share', async () => {
    const { rec, recordings } = await captured('Legacy');
    const sql = load('db/sqlite.mts').getDb();
    const mp4 = path.join(foxFooty, `${rec.segment_name}.mp4`);
    const conventional = path.join(foxFooty, `${rec.segment_name}.ts`);
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(mp4, Buffer.alloc(5000)); fs.writeFileSync(conventional, segmentBytes(rec)); });
    // R4-D1: 'done' with a kept original but no path for it, its segments still in appdata.
    sql.prepare(`UPDATE recordings SET status = 'completed', file_path = ?, segment_state = 'done', segment_keep = 'the length could not be read',
        segment_original = NULL WHERE id = ?`).run(mp4, rec.id);
    state.hangMs = 400;
    blocked.length = 0;
    pooled.length = 0;
    try {
        const { worst } = await loopFreeze(() => segments.recoverLegacyOriginals());
        assert.equal(recordings.getById(rec.id).segment_original, conventional, 'the same bytes as its segments: claimed');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.deepEqual([...pooled], [], '#289: and no asynchronous one (a pool thread) either');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        state.hangMs = 3000;
        await segments.removeWork(rec);
        sql.prepare(`UPDATE recordings SET work_dir = NULL WHERE id = ?`).run(rec.id);
        await finishLeftovers();
    }
});

test('#287: a share that stalls mid-publish: the loop and another recording go on, and once it answers the recording is published exactly once', async () => {
    const { rec, s, scheduled, recordings } = await captured('Stalled');
    // The share stalls at the link that publishes the MP4: that call and every later one on it are held past their
    // deadline, and complete (late: the link lands) once it answers again.
    let stalled = false;
    const helpers = stallingHelpers((op) => { if (op === 'link') stalled = true; return stalled; });
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1000;
    shareFs._spawner.fork = helpers.fork;
    state.hangMs = 1500; // any synchronous call on it is held as long
    blocked.length = 0;
    let other;
    try {
        const { worst } = await loopFreeze(async () => {
            const finishing = segments.processQueue();
            assert.ok(await until(() => stalled, 30000), 'the link went out');
            const now = Date.now();
            other = scheduled.create({ title: 'Another', description: null, source_id: s.source_id, channel_item_id: 'pos_1', channel_stable_id: 'ff',
                channel_name: 'Fox Footy', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
                pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
            await untilTicked(engine, () => recordings.listBySchedule(other.id)[0]?.segment_state === 'capturing', 'another recording starts while the share stalls', 15000);
            assert.ok(stalled && helpers.heldCount() > 0, 'it started while the share was still hung');
            await finishing;
            const waiting = recordings.getById(rec.id);
            assert.equal(waiting.segment_state, 'finishing', 'a stall is not a failure: it waits for the next tick');
            assert.equal(waiting.segment_attempts || 0, rec.segment_attempts || 0, 'and is not counted as an attempt');
            await engine.cancelScheduled(other.id);
        });
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        await engine.stopAllActive(3000);
        state.hangMs = 3000;
    }
    // The share answers again: what it held completes now - the link lands, after its caller gave up on it - and the
    // queue carries on (the other recording's MP4 too). Only the outcome counts here.
    state.bypass = true;
    stalled = false;
    const name = path.join(foxFooty, `${rec.segment_name}.mp4`);
    helpers.release();
    const landed = fs.existsSync(name); // at once: a call still within its deadline may take it back next
    await new Promise(r => setTimeout(r, 100));
    shareFs._spawner.fork = realFork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1500;
    try {
        assert.ok(landed, 'the late link landed');
        await queueUntil(() => recordings.getById(rec.id).segment_state === 'done', 'published once the share answers', { at: later });
        const done = recordings.getById(rec.id);
        assert.equal(done.status, 'completed', 'not lost');
        assert.equal(done.file_path, name);
        assert.equal(fs.statSync(done.file_path).size, 5000);
        assert.deepEqual(filesOf(rec), [`${rec.segment_name}.mp4`], 'published exactly once: no "(2)" copy, no partial left');
        assert.deepEqual(journalOf(rec.id), [], 'nothing of it left in the journal');
        assert.equal(fs.existsSync(rec.work_dir), false, 'and the work folder is gone');
    } finally {
        state.bypass = false;
        await finishLeftovers();
    }
});

test('#287: a publish the share stalls three times uses up no attempt, so a remux that then fails once is retried, not delivered as a .ts', async () => {
    const { rec, recordings } = await captured('Stalls thrice');
    const helpers = stallingHelpers((op, file) => op === 'link' && file.includes('.mp4.')); // the MP4's link, every time
    const realFork = shareFs._spawner.fork;
    const remux = engine._nativeTools.ffmpeg;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1000;
    shareFs._spawner.fork = helpers.fork;
    try {
        for (let i = 0; i < 3; i++) await segments.processQueue();
        let row = recordings.getById(rec.id);
        assert.equal(helpers.heldCount(), 3, 'three links went out and missed their deadline');
        assert.equal(row.segment_state, 'finishing');
        assert.equal(row.segment_attempts || 0, 0, 'no attempt used up');
        // Then the remux fails once: had the stalls counted, that would be the third failure and the .ts fallback.
        engine._nativeTools.ffmpeg = async () => ({ code: 1, tail: ['Invalid data found when processing input'] });
        await segments.processQueue();
        row = recordings.getById(rec.id);
        assert.equal(row.segment_attempts, 1, 'one attempt used');
        assert.equal(row.segment_state, 'finishing', 'it is tried again');
        assert.deepEqual(filesOf(rec), [], 'no .ts, and nothing left of the stalled attempts');
    } finally {
        engine._nativeTools.ffmpeg = remux;
        helpers.release();
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        await finishLeftovers();
    }
});

test('#287: a recording deleted while its MP4 waits on the link to the share leaves no MP4 there', async () => {
    const { rec, recordings } = await captured('Deleted at the link');
    const helper = deferringHelper((op) => op === 'link');
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 10000; // the link answers (late), well within its deadline
    shareFs._spawner.fork = () => helper.fake;
    blocked.length = 0;
    try {
        const finishing = segments.processQueue();
        assert.ok(await until(() => helper.heldCount() === 1, 10000), 'the link is out');
        const owners = load('services/recordingOwners.mts');
        let leftWhenDeleted = null;
        const deleting = engine.deleteRecording(rec.id).then(() => { leftWhenDeleted = filesOf(rec); });
        assert.ok(await until(() => !owners.owned(rec.id), 5000), 'the deletion has begun');
        helper.release(); // the link answers; the publication sees the deletion and withdraws its MP4
        await deleting;
        await finishing;
        assert.deepEqual(leftWhenDeleted, [], 'the deletion returned only once nothing of it was left (it waits for the publication)');
        assert.ok(!recordings.getById(rec.id), 'the recording is gone');
        assert.deepEqual(filesOf(rec), [], 'and nothing of it is on the share');
        assert.deepEqual(journalOf(rec.id), [], 'nor in the journal');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
    } finally {
        helper.release();
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        await finishLeftovers();
    }
});

test('#287: EEXIST at a name that is the very file (a link that landed late) adopts that name instead of publishing "(2)"', async () => {
    const owners = load('services/recordingOwners.mts');
    const partial = path.join(foxFooty, 'Adopted.mp4.1-ab.partial');
    const dest = path.join(foxFooty, 'Adopted.mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(partial, Buffer.alloc(1234)); fs.linkSync(partial, dest); });
    shareFs.reset();
    blocked.length = 0;
    try {
        const published = await segments._publishNoReplace(partial, foxFooty, 'Adopted.mp4', n => `Adopted (${n}).mp4`, 900001);
        assert.equal(published, dest);
        assert.deepEqual(real(() => fs.readdirSync(foxFooty)).filter(n => n.startsWith('Adopted')), ['Adopted.mp4'], 'one name, the partial gone');
        assert.deepEqual(journalOf(900001), [{ path: dest, kind: 'published' }], 'journalled until the database points at it');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
    } finally {
        owners.committed(dest);
        owners.forget(partial);
        real(() => { for (const f of [partial, dest]) fs.rmSync(f, { force: true }); });
    }
});

test('#287: EEXIST at a name another file holds leaves that file and its name alone and publishes the next name', async () => {
    const owners = load('services/recordingOwners.mts');
    const partial = path.join(foxFooty, 'Foreign.mp4.1-cd.partial');
    const theirs = path.join(foxFooty, 'Foreign.mp4');
    const next = path.join(foxFooty, 'Foreign (2).mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(partial, Buffer.alloc(1234)); fs.writeFileSync(theirs, 'someone else'); });
    shareFs.reset();
    blocked.length = 0;
    try {
        const published = await segments._publishNoReplace(partial, foxFooty, 'Foreign.mp4', n => `Foreign (${n}).mp4`, 900002);
        assert.equal(published, next);
        assert.equal(real(() => fs.readFileSync(theirs, 'utf8')), 'someone else', 'the other file is untouched');
        assert.equal(real(() => fs.statSync(next).size), 1234);
        assert.equal(real(() => fs.existsSync(partial)), false);
        assert.deepEqual(journalOf(900002), [{ path: next, kind: 'published' }], 'its name is not journalled as this recording\'s');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
    } finally {
        owners.committed(next);
        owners.forget(theirs);
        real(() => { for (const f of [partial, theirs, next]) fs.rmSync(f, { force: true }); });
    }
});

test('#287: take-back never removes a name a publication in this process still holds', async () => {
    const owners = load('services/recordingOwners.mts');
    const { identityOfStat } = load('services/shareFsWorker.mts');
    const file = path.join(foxFooty, 'Held.mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(file, Buffer.alloc(1000)); });
    shareFs.reset();
    // Journalled, not yet recorded: what another run of this recording is between its link and its row.
    owners.published(file, 900004, real(() => identityOfStat(fs.statSync(file, { bigint: true }))));
    owners.hold(file);
    try {
        assert.equal(await owners.takeBack(900004), 0);
        assert.ok(real(() => fs.existsSync(file)), 'kept while held');
    } finally {
        owners.release(file);
    }
    assert.equal(await owners.takeBack(900004), 1, 'once released, an uncommitted name is taken back');
    assert.equal(real(() => fs.existsSync(file)), false);
    assert.deepEqual(journalOf(900004), []);
});

test('#287: a link answer that does not prove the link failed (EIO) keeps its name journalled; one that does (EACCES, EOPNOTSUPP) frees it', async () => {
    const owners = load('services/recordingOwners.mts');
    const realLink = shareFs.link;
    real(() => fs.mkdirSync(foxFooty, { recursive: true }));
    shareFs.reset();
    try {
        for (const [code, kept, id] of [['EIO', true, 900005], ['EACCES', false, 900006], ['EOPNOTSUPP', false, 900009]]) {
            const partial = path.join(foxFooty, `Link ${code}.mp4.1-ef.partial`);
            const dest = path.join(foxFooty, `Link ${code}.mp4`);
            real(() => fs.writeFileSync(partial, Buffer.alloc(100)));
            replaceExport(shareFs, 'link', async () => { throw Object.assign(new Error(code), { code }); });
            await assert.rejects(() => segments._publishNoReplace(partial, foxFooty, `Link ${code}.mp4`, n => `Link ${code} (${n}).mp4`, id),
                kept ? { code, keepPartial: true } : { code }); // an errno answer: never a stall
            assert.deepEqual(journalOf(id).map(r => r.path), kept ? [dest] : [], kept ? 'the name may have been made: still journalled' : 'no link was made: not journalled');
            owners.forget(dest);
            real(() => fs.rmSync(partial, { force: true }));
        }
    } finally {
        replaceExport(shareFs, 'link', realLink);
    }
});

test('#287: a withdrawn copy the share does not let go of stays journalled with its identity, and is taken back later', async () => {
    const owners = load('services/recordingOwners.mts');
    const { identityOfStat } = load('services/shareFsWorker.mts');
    const file = path.join(foxFooty, 'Withdrawn.mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(file, Buffer.alloc(1000)); });
    const identity = real(() => identityOfStat(fs.statSync(file, { bigint: true })));
    shareFs.reset();
    const refusing = { identity: shareFs.identity, unlink: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } };
    await owners.withdrawBounded(file, 900007, 'MP4', refusing);
    assert.ok(real(() => fs.existsSync(file)), 'it could not be removed');
    const row = load('db/sqlite.mts').getDb().prepare('SELECT kind, identity FROM recording_cleanup WHERE path = ?').get(file);
    assert.deepEqual({ ...row }, { kind: 'published', identity }, 'journalled as that very file');
    assert.equal(await owners.takeBack(900007), 1);
    assert.equal(real(() => fs.existsSync(file)), false, 'removed once the share lets go');
    assert.deepEqual(journalOf(900007), []);
});

test('#287: once the remux has failed its last attempt, a share that stalls the .ts leaves it waiting: later runs retry only the .ts', async () => {
    const { rec, recordings } = await captured('Last resort');
    load('db/sqlite.mts').getDb().prepare('UPDATE recordings SET segment_attempts = 2 WHERE id = ?').run(rec.id);
    let stalled = true;
    const helpers = stallingHelpers((op, file) => stalled && op === 'link' && file.includes('.ts.')); // the .ts's link
    const realFork = shareFs._spawner.fork;
    const remux = engine._nativeTools.ffmpeg;
    let remuxes = 0;
    engine._nativeTools.ffmpeg = async () => { remuxes++; return { code: 1, tail: ['Invalid data found when processing input'] }; };
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1000;
    shareFs._spawner.fork = helpers.fork;
    try {
        await segments.processQueue(); // the third remux fails; its .ts meets the stall
        let row = recordings.getById(rec.id);
        assert.equal(remuxes, 1);
        assert.equal(row.segment_attempts, 3, 'the failed remux counts');
        assert.equal(row.segment_state, 'finishing', 'not failed: the .ts waits');
        await segments.processQueue(); // the next run: the .ts only
        row = recordings.getById(rec.id);
        assert.equal(remuxes, 1, 'no remux again');
        assert.equal(row.segment_attempts, 3);
        assert.equal(row.segment_state, 'finishing');
        assert.equal(helpers.heldCount(), 2, 'the .ts was tried again');
        stalled = false; // the share answers
        await segments.processQueue();
        row = recordings.getById(rec.id);
        assert.equal(remuxes, 1);
        assert.equal(row.segment_state, 'done');
        assert.equal(row.file_path, path.join(foxFooty, `${rec.segment_name}.ts`));
        assert.deepEqual(filesOf(rec), [`${rec.segment_name}.ts`], 'one .ts, nothing left of the stalled tries');
    } finally {
        engine._nativeTools.ffmpeg = remux;
        helpers.release();
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        await finishLeftovers();
    }
});

test('#287: take-back leaves alone a partial that a writer of the recording names while it runs', async () => {
    const owners = load('services/recordingOwners.mts');
    const id = 900008;
    real(() => fs.mkdirSync(foxFooty, { recursive: true }));
    // An earlier attempt's name, journalled but gone: take-back asks the share about it (held here until the writer has begun).
    owners.published(path.join(foxFooty, 'Earlier.mp4'), id, 'x:1:1:1:1');
    let asked;
    const asking = new Promise(r => { asked = r; });
    let answer;
    const gate = new Promise(r => { answer = r; });
    const slow = { ...shareFs, identity: async (p) => { asked(); await gate; return shareFs.identity(p); }, nlink: shareFs.nlink, unlink: shareFs.unlink };
    shareFs.reset();
    const taking = owners.takeBack(id, () => slow);
    await asking;
    // Meanwhile a writer of the same recording (a remux, say) names and makes its partial.
    const partial = owners.partialFor(path.join(foxFooty, 'Compressing.mp4'));
    let done;
    const writing = owners.write(id, async (signal, made) => {
        made(partial);
        real(() => fs.writeFileSync(partial, 'being written'));
        await new Promise(r => { done = r; });
    });
    await until(() => done, 2000);
    answer();
    await taking;
    try {
        assert.ok(real(() => fs.existsSync(partial)), 'the running writer keeps its partial');
    } finally {
        done();
        await writing;
        real(() => fs.rmSync(partial, { force: true }));
        owners.forget(partial);
    }
});

test('#287: a take-back unlink that misses its deadline and lands late never removes a recording published at that name since', async () => {
    const owners = load('services/recordingOwners.mts');
    const { identityOfStat } = load('services/shareFsWorker.mts');
    const name = path.join(foxFooty, 'Late unlink.mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(name, 'an earlier attempt'); });
    owners.published(name, 900010, real(() => identityOfStat(fs.statSync(name, { bigint: true }))));
    let stuck = true;
    // The share stops answering at that unlink; its helper, killed, stays stuck in the kernel until the call has run.
    const helpers = stallingHelpers((op, file) => stuck && op === 'unlink' && file === name, { exitOnRelease: true });
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1000;
    shareFs._spawner.fork = helpers.fork;
    const partial = path.join(foxFooty, 'Late unlink.mp4.1-ab.partial');
    let published = null;
    try {
        await assert.rejects(() => owners.takeBack(900010), { code: 'SHARE_UNRESPONSIVE' });
        stuck = false; // the share answers again (a fresh helper), while the old one still holds that unlink
        await owners.takeBack(900010);
        // A new recording is published under that name meanwhile.
        real(() => fs.writeFileSync(partial, 'the new recording'));
        published = await segments._publishNoReplace(partial, foxFooty, 'Late unlink.mp4', n => `Late unlink (${n}).mp4`, 900011);
        helpers.release(); // the stuck unlink lands now, then its helper exits
        await new Promise(r => setTimeout(r, 100));
        assert.equal(real(() => fs.readFileSync(published, 'utf8')), 'the new recording', 'the new recording survives');
        // Once that helper is gone the name is free again: nothing stays marked on a share that answers.
        assert.ok(await until(() => !owners.removalPending(name), 2000), 'released once the late call can no longer land');
        await owners.takeBack(900010);
        assert.deepEqual(journalOf(900010), []);
    } finally {
        helpers.release();
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        for (const f of [name, partial, published]) if (f) { owners.forget(f); real(() => fs.rmSync(f, { force: true })); }
    }
});

test('#287: a removal that gets a definite answer frees its name at once: the next publish takes it', async () => {
    const owners = load('services/recordingOwners.mts');
    const { identityOfStat } = load('services/shareFsWorker.mts');
    const name = path.join(foxFooty, 'Freed.mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(name, 'an earlier attempt'); });
    owners.published(name, 900012, real(() => identityOfStat(fs.statSync(name, { bigint: true }))));
    shareFs.reset();
    const partial = path.join(foxFooty, 'Freed.mp4.1-cd.partial');
    let published = null;
    try {
        assert.equal(await owners.takeBack(900012), 1);
        assert.equal(owners.removalPending(name), false, 'not marked once the unlink has answered');
        real(() => fs.writeFileSync(partial, 'the new recording'));
        published = await segments._publishNoReplace(partial, foxFooty, 'Freed.mp4', n => `Freed (${n}).mp4`, 900013);
        assert.equal(published, name, 'the name is used again');
    } finally {
        for (const f of [name, partial]) { owners.forget(f); real(() => fs.rmSync(f, { force: true })); }
    }
});

test('#287: an unlink cut off because another call\'s deadline killed its helper frees its name once that helper is gone', async () => {
    const owners = load('services/recordingOwners.mts');
    const { identityOfStat } = load('services/shareFsWorker.mts');
    const name = path.join(foxFooty, 'Cut off.mp4');
    const other = path.join(foxFooty, 'Something else.mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(name, 'an earlier attempt'); });
    owners.published(name, 900014, real(() => identityOfStat(fs.statSync(name, { bigint: true }))));
    let stuck = true;
    // The share stops answering: take-back's unlink and another caller's check wait on one helper, which, killed for the
    // other call's deadline, exits once its calls have run (in the kernel) without answering them.
    const helpers = stallingHelpers((op, file) => stuck && ((op === 'unlink' && file === name) || file === other), { exitOnRelease: true });
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 20000; // take-back's own deadline is far off
    shareFs._spawner.fork = helpers.fork;
    const partial = path.join(foxFooty, 'Cut off.mp4.1-ef.partial');
    let published = null;
    try {
        const taking = owners.takeBack(900014).catch(e => e);
        assert.ok(await until(() => helpers.heldCount() === 1, 5000), 'the unlink is out');
        await assert.rejects(() => shareFs.exists(other, { timeoutMs: 1000 }), { code: 'SHARE_UNRESPONSIVE' });
        stuck = false;
        helpers.release(); // its calls run (the unlink lands), then it exits
        const err = await taking;
        assert.equal(err.code, 'SHARE_UNRESPONSIVE', 'the unlink went unanswered');
        assert.ok(await until(() => !owners.removalPending(name), 2000), 'its name is free once that helper is gone');
        await owners.takeBack(900014);
        assert.deepEqual(journalOf(900014), [], 'and take-back finishes the job');
        real(() => fs.writeFileSync(partial, 'the new recording'));
        published = await segments._publishNoReplace(partial, foxFooty, 'Cut off.mp4', n => `Cut off (${n}).mp4`, 900015);
        assert.equal(published, name, 'a publish takes that name again, without a restart');
    } finally {
        helpers.release();
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        for (const f of [name, partial]) { owners.forget(f); real(() => fs.rmSync(f, { force: true })); }
    }
});

test('#287: a withdraw while the share fails fast leaves no mark: once the share answers, take-back removes the copy', async () => {
    const owners = load('services/recordingOwners.mts');
    const { identityOfStat } = load('services/shareFsWorker.mts');
    const file = path.join(foxFooty, 'Withdrawn fast.mp4');
    real(() => { fs.mkdirSync(foxFooty, { recursive: true }); fs.writeFileSync(file, Buffer.alloc(1000)); });
    // Its publication journalled it with its identity before the link, as publishNoReplace does.
    owners.published(file, 900016, real(() => identityOfStat(fs.statSync(file, { bigint: true }))));
    shareFs.reset();
    shareFs._stuck.add({ stuck: 1 }); // two helpers stuck: every call fails at once, never sent
    shareFs._stuck.add({ stuck: 2 });
    try {
        await owners.withdrawBounded(file, 900016, 'MP4');
        assert.equal(owners.removalPending(file), false, 'nothing was sent that could land: no mark');
        assert.deepEqual(journalOf(900016), [{ path: file, kind: 'published' }], 'journalled for later');
    } finally {
        shareFs.reset(); // the share answers again
    }
    assert.equal(await owners.takeBack(900016), 1);
    assert.equal(real(() => fs.existsSync(file)), false, 'removed once the share answers');
    assert.deepEqual(journalOf(900016), []);
});
