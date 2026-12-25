const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const {
    sandbox, share, recordingsPath, slowShare, load, express, engine, segments, shareFs, slowRecordings,
    healthy, blocked, pooled, real, onShare, loopFreeze, state, finishLeftovers, until, cleanupRow,
    completedRecording, foxFooty, captured, queueUntil, later, filesOf, leftInAppdata, stallingHelpers,
    journalOf, journal
} = require('./helpers/shareHang');

// #289, #318: no file call on the recordings share from the server's own process: the start-up sweep, playing and
// downloading, ad detection, and the long copies and reads, each on a helper of its own. The share: helpers/shareHang.js.

// ---- #289: no file call on the share from this process, sync or async ----

/** Async fs.promises calls on the share, from this process, while `work` runs (they would sit in libuv's pool on a hung mount). */
async function asyncCallsOnShare(work) {
    const touched = [];
    const originals = {};
    for (const name of ['stat', 'lstat', 'access', 'readdir', 'unlink', 'open', 'readFile', 'rename', 'link', 'copyFile', 'writeFile', 'mkdir']) {
        originals[name] = fs.promises[name];
        fs.promises[name] = function (p, ...rest) {
            if (onShare(p) || (typeof rest[0] === 'string' && onShare(rest[0]))) touched.push(`${name} ${p}`);
            return originals[name].call(this, p, ...rest);
        };
    }
    try { return { result: await work(), touched }; } finally { Object.assign(fs.promises, originals); }
}

test('#289: the start-up sweep makes no call on the share from this process, and a share that does not answer keeps the row', async () => {
    const owners = load('services/recordingOwners.mts');
    const hung = path.join(recordingsPath, 'Sweep', 'Hung.mp4');
    journal(hung, 900101, 'published', '1:2:3:4:5');
    shareFs.reset();
    blocked.length = 0;
    const { result, touched } = await asyncCallsOnShare(async () => {
        const { worst, result: n } = await loopFreeze(() => owners.sweepCleanup());
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        return n;
    });
    assert.equal(typeof result, 'number');
    assert.deepEqual(blocked, [], 'no synchronous call on the share');
    assert.deepEqual(touched, [], 'no asynchronous call on the share from this process');
    assert.ok(cleanupRow(hung), 'the share did not answer: the row waits for the next sweep');
    load('db/sqlite.mts').getDb().prepare('DELETE FROM recording_cleanup WHERE path = ?').run(hung);
    shareFs.reset();
});

test('#289: the sweep through the helper still removes what is still ours and forgets a name that is gone', async () => {
    const owners = load('services/recordingOwners.mts');
    const { identityOfStat } = load('services/shareFsWorker.mts');
    const mine = path.join(healthy, 'Sweep-Mine.mp4');
    const other = path.join(healthy, 'Sweep-Other.mp4');
    const gone = path.join(healthy, 'Sweep-Gone.mp4');
    fs.writeFileSync(mine, 'ours');
    fs.writeFileSync(other, 'replaced');
    journal(mine, 900102, 'published', identityOfStat(fs.statSync(mine, { bigint: true })));
    journal(other, 900102, 'published', '1:2:3:4:5');
    journal(gone, 900102, 'published', '1:2:3:4:5');
    assert.equal(await owners.sweepCleanup(), 1);
    assert.equal(fs.existsSync(mine), false, 'the file this code made is removed');
    assert.equal(fs.existsSync(other), true, 'another file at the name is kept');
    assert.deepEqual([cleanupRow(mine), cleanupRow(other), cleanupRow(gone)], [undefined, undefined, undefined], 'and no row is left for any');
    fs.rmSync(other);
});

test('#289: playing or downloading a recording on a hung share answers 503 within the deadline; a missing file stays 404; a healthy one plays', async () => {
    const app = express();
    app.use('/api/recordings', load('routes/recordings.mts').default);
    const srv = app.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const url = `http://127.0.0.1:${srv.address().port}/api/recordings`;
    try {
        const hung = completedRecording(path.join(recordingsPath, 'Route-Hung.mp4'), 'Route hung');
        const missing = completedRecording(path.join(healthy, 'Route-Missing.mp4'), 'Route missing');
        real(() => fs.rmSync(missing.file_path));
        const missingTs = completedRecording(path.join(healthy, 'Route-Missing.ts'), 'Route missing ts');
        real(() => fs.rmSync(missingTs.file_path));
        const fine = completedRecording(path.join(healthy, 'Route-Fine.mp4'), 'Route fine');
        shareFs.reset();
        blocked.length = 0;
        for (const route of ['stream', 'download']) {
            const began = Date.now();
            const r = await fetch(`${url}/${hung.id}/${route}`, { signal: AbortSignal.timeout(8000) });
            assert.equal(r.status, 503, `${route} on a hung share`);
            assert.equal((await r.json()).error, 'The recordings folder is not responding');
            assert.ok(Date.now() - began < 4000, `${route} answered within the deadline`);
            shareFs.reset();
        }
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.equal((await fetch(`${url}/${missing.id}/stream`)).status, 404);
        assert.equal((await fetch(`${url}/${missing.id}/download`)).status, 404);
        for (const rec of [missing, missingTs]) { // an MP4 is served as it is; a .ts is remuxed first
            const media = await fetch(`${url}/${rec.id}/media.mp4`);
            assert.equal(media.status, 404, `media.mp4 of a missing ${path.extname(rec.file_path)} is 404, not a server error`);
        }
        const ok = await fetch(`${url}/${fine.id}/stream`, { headers: { Range: 'bytes=0-9' } });
        assert.equal(ok.status, 206);
        assert.equal((await ok.arrayBuffer()).byteLength, 10);
    } finally {
        srv.close();
        shareFs.reset();
    }
});

test('#289: ad detection on a file of a hung share answers "not responding" within the deadline, without a call from this process', async () => {
    const adDetect = load('services/adDetect.mts');
    adDetect._setForTests({ available: true });
    shareFs.reset();
    blocked.length = 0;
    try {
        const began = Date.now();
        const { worst, result } = await loopFreeze(() => adDetect.detect(path.join(recordingsPath, 'Ads.mp4')));
        assert.deepEqual({ ok: result.ok, error: result.error }, { ok: false, error: 'The recordings folder is not responding' });
        assert.ok(Date.now() - began < 4000);
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        const missing = await adDetect.detect(path.join(healthy, 'No-Ads.mp4'));
        assert.equal(missing.error, 'Recording file is missing', 'a healthy share still says missing');
    } finally {
        adDetect._setForTests();
        shareFs.reset();
    }
});

// ---- #289: the copies to the share and the comparison with it run on a helper of their own, watched for progress ----

test('#289: a copy to the share is watched for progress, not for its whole length: a slow one finishes, one that stops is killed', async () => {
    const src = path.join(sandbox, 'appdata-source.bin');
    const bytes = require('node:crypto').randomBytes(3 * 1024 * 1024 + 10); // four chunks
    fs.writeFileSync(src, bytes);
    const target = (n) => path.join(slowRecordings, `progress-${n}.bin.partial`);
    const stallWas = shareFs.tuning.copyStallMs;
    shareFs.reset();
    shareFs.tuning.copyStallMs = 2000; // margins of 1 s or more: CI runs every file at once on 2 vCPUs
    blocked.length = 0;
    pooled.length = 0;
    try {
        // 1 s a chunk: 4 s in all, twice the stall time, but never more than half of it without progress.
        process.env.PIGTV_TEST_SHARE_SLOW_CHUNK_MS = '1000';
        const began = Date.now();
        const slow = await loopFreeze(() => shareFs.copyInto(target(1), [src]));
        assert.equal(slow.result.size, bytes.length);
        assert.ok(Date.now() - began >= 3000, 'it took longer than the stall time');
        assert.ok(slow.worst() < 300, `the event loop stalled for ${slow.worst()} ms`);
        assert.ok(real(() => fs.readFileSync(target(1))).equals(bytes), 'copied byte for byte');
        delete process.env.PIGTV_TEST_SHARE_SLOW_CHUNK_MS;
        assert.equal(await shareFs.sameBytes(target(1), [src]), true);
        assert.equal(await shareFs.sameBytes(target(1), [src, src]), false, 'another size');
        await assert.rejects(() => shareFs.copyInto(target(1), [src]), { code: 'EEXIST' }, 'never over a file');
        // A share that stops after the first chunk.
        process.env.PIGTV_TEST_SHARE_STALL_AFTER = '1';
        const at = Date.now();
        const stalled = await loopFreeze(() => assert.rejects(() => shareFs.copyInto(target(2), [src]),
            (err) => err.code === 'SHARE_UNRESPONSIVE' && err.sent === true && err.settled instanceof Promise));
        const took = Date.now() - at;
        assert.ok(took >= 2000 && took < 6000, `rejected after the stall time (${took} ms)`);
        assert.ok(stalled.worst() < 300, `the event loop stalled for ${stalled.worst()} ms`);
        assert.ok(real(() => fs.existsSync(target(2))), 'it stopped mid-copy');
        assert.ok(shareFs.unresponsive(), 'the share counts as unresponsive');
        await assert.rejects(() => shareFs.sameBytes(target(1), [src]), { code: 'SHARE_UNRESPONSIVE' }, 'a comparison is watched the same way');
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.deepEqual(pooled, [], 'no asynchronous one either');
    } finally {
        delete process.env.PIGTV_TEST_SHARE_SLOW_CHUNK_MS;
        delete process.env.PIGTV_TEST_SHARE_STALL_AFTER;
        shareFs.tuning.copyStallMs = stallWas;
        shareFs.reset();
        real(() => { for (const n of [1, 2]) fs.rmSync(target(n), { force: true }); });
    }
});

test('#289: helpers of long calls stuck after a kill are bounded, and an abort rejects only once its helper has exited', async () => {
    const { EventEmitter } = require('node:events');
    const realFork = shareFs._spawner.fork;
    const stallWas = shareFs.tuning.copyStallMs;
    const forks = [];
    shareFs.reset();
    shareFs.tuning.copyStallMs = 100;
    shareFs._spawner.fork = () => {
        const helper = Object.assign(new EventEmitter(), {
            pid: 1, connected: true, exitCode: null, signalCode: null,
            send() {}, kill() { this.connected = false; }, unref() {}, channel: { ref() {}, unref() {} }
        });
        forks.push(helper);
        return helper;
    };
    try {
        await assert.rejects(() => shareFs.copyInto('/anywhere/a.partial', ['/appdata/a']), { code: 'SHARE_UNRESPONSIVE' });
        await assert.rejects(() => shareFs.sameBytes('/anywhere/a.ts', ['/appdata/a']), { code: 'SHARE_UNRESPONSIVE' });
        assert.equal(forks.length, 2);
        const began = Date.now();
        await assert.rejects(() => shareFs.copyInto('/anywhere/b.partial', ['/appdata/a']), { code: 'SHARE_UNRESPONSIVE', sent: false });
        assert.ok(Date.now() - began < 50, 'failed at once');
        assert.equal(forks.length, 2, 'no third helper while two are stuck');
        forks[0].emit('exit', null, 'SIGKILL');
        forks[1].emit('exit', null, 'SIGKILL');
        // A deletion (the writer's signal) kills the helper; its rejection waits for the exit.
        shareFs.tuning.copyStallMs = 10000;
        const controller = new AbortController();
        let outcome = null;
        const copying = shareFs.copyInto('/anywhere/c.partial', ['/appdata/a'], { signal: controller.signal })
            .then(() => { outcome = 'resolved'; }, (err) => { outcome = err.name; });
        assert.equal(forks.length, 3);
        controller.abort();
        await new Promise(r => setTimeout(r, 50));
        assert.equal(forks[2].connected, false, 'killed');
        assert.equal(outcome, null, 'not yet: it has not exited');
        forks[2].emit('exit', null, 'SIGKILL');
        await copying;
        assert.equal(outcome, 'AbortError');
        await assert.rejects(() => shareFs.copyInto('/anywhere/d.partial', ['/appdata/a'], { signal: controller.signal }), { name: 'AbortError' });
        assert.equal(forks.length, 3, 'an aborted signal forks nothing');
    } finally {
        shareFs._spawner.fork = realFork;
        shareFs.tuning.copyStallMs = stallWas;
        shareFs.reset();
    }
});

test('#289: a share that stalls mid-copy: the move gives up after the stall time, the loop goes on, and once the share answers the recording is published exactly once', async () => {
    const { rec, recordings } = await captured('Stalled copy');
    await leftInAppdata(rec, recordings);
    const stallWas = shareFs.tuning.copyStallMs;
    shareFs.reset();
    shareFs.tuning.copyStallMs = 2000; // margins of 1 s or more
    process.env.PIGTV_TEST_SHARE_STALL_AFTER = '1'; // the copy helper stops after its first chunk
    state.hangMs = 1500;
    blocked.length = 0;
    pooled.length = 0;
    try {
        const began = Date.now();
        const { worst } = await loopFreeze(() => segments.processQueue(later()));
        const took = Date.now() - began;
        assert.ok(took >= 2000 && took < 7000, `the move gave up after the stall time (${took} ms)`);
        const waiting = recordings.getById(rec.id);
        assert.equal(waiting.segment_state, 'moving', 'a stall is not a failure: it waits to move');
        assert.equal(waiting.file_path, path.join(rec.work_dir, 'final.mp4'), 'its MP4 stays in appdata, playable');
        assert.ok(filesOf(rec).some(n => n.endsWith('.partial')), 'the copy had begun');
        assert.ok(shareFs.unresponsive(), 'the share counts as unresponsive');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.deepEqual([...pooled], [], 'no asynchronous one either');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
    } finally {
        delete process.env.PIGTV_TEST_SHARE_STALL_AFTER;
        shareFs.tuning.copyStallMs = stallWas;
        state.hangMs = 3000;
    }
    // The share answers again: the next move takes back the stalled partial and publishes the MP4 once.
    shareFs.reset();
    state.bypass = true;
    try {
        await queueUntil(() => recordings.getById(rec.id).segment_state === 'done', 'moved once the share answers', { at: later });
        const moved = recordings.getById(rec.id);
        assert.equal(moved.file_path, path.join(foxFooty, `${rec.segment_name}.mp4`));
        assert.equal(fs.statSync(moved.file_path).size, 5000);
        // The stalled copy's partial goes once its helper has exited (it may still be held when the move runs).
        await until(() => filesOf(rec).length === 1 && journalOf(rec.id).length === 0, 5000);
        assert.deepEqual(filesOf(rec), [`${rec.segment_name}.mp4`], 'published exactly once: no "(2)" copy, no partial left');
        assert.deepEqual(journalOf(rec.id), [], 'nothing of it left in the journal');
    } finally {
        state.bypass = false;
        await finishLeftovers();
    }
});

test('#289: a recording deleted while its MP4 is copied to the share kills the copy helper and leaves no partial', async () => {
    const { rec, recordings } = await captured('Deleted mid-copy');
    await leftInAppdata(rec, recordings);
    const stallWas = shareFs.tuning.copyStallMs;
    const realFork = shareFs._spawner.fork;
    let copier = null;
    shareFs.reset();
    shareFs.tuning.copyStallMs = 20000;
    process.env.PIGTV_TEST_SHARE_STALL_AFTER = '1'; // the copy goes quiet after its first chunk, well within its stall time
    shareFs._spawner.fork = (file) => {
        const helper = realFork(file);
        const send = helper.send.bind(helper);
        helper.send = (msg, ...rest) => { if (msg && msg.op === 'copyInto') copier = helper; return send(msg, ...rest); };
        return helper;
    };
    blocked.length = 0;
    pooled.length = 0;
    try {
        const moving = segments.processQueue(later());
        assert.ok(await until(() => filesOf(rec).some(n => n.endsWith('.partial')), 10000), 'the copy has begun');
        const began = Date.now();
        await engine.deleteRecording(rec.id);
        await moving;
        assert.ok(Date.now() - began < 5000, 'the deletion did not wait for the stall time');
        assert.ok(copier && copier.signalCode === 'SIGKILL', 'the copy helper was killed');
        assert.ok(!recordings.getById(rec.id), 'the recording is gone');
        assert.deepEqual(filesOf(rec), [], 'no partial left on the share');
        assert.deepEqual(journalOf(rec.id), [], 'nor in the journal');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.deepEqual([...pooled], [], 'no asynchronous one either');
    } finally {
        delete process.env.PIGTV_TEST_SHARE_STALL_AFTER;
        shareFs._spawner.fork = realFork;
        shareFs.tuning.copyStallMs = stallWas;
        shareFs.reset();
        await finishLeftovers();
    }
});

test('#289: the comparison with a file on the share runs on its helper: same size, other bytes is not the same file', async () => {
    const parts = [path.join(sandbox, 'cmp-a.ts'), path.join(sandbox, 'cmp-b.ts')];
    fs.writeFileSync(parts[0], Buffer.alloc(1500, 1));
    fs.writeFileSync(parts[1], Buffer.alloc(2500, 2));
    const same = path.join(slowRecordings, 'cmp-same.ts');
    const other = path.join(slowRecordings, 'cmp-other.ts');
    const joined = Buffer.concat([Buffer.alloc(1500, 1), Buffer.alloc(2500, 2)]);
    const flipped = Buffer.from(joined);
    flipped[3999] = 9;
    real(() => { fs.writeFileSync(same, joined); fs.writeFileSync(other, flipped); });
    shareFs.reset();
    blocked.length = 0;
    pooled.length = 0;
    try {
        assert.equal(await shareFs.sameBytes(same, parts), true);
        assert.equal(await shareFs.sameBytes(other, parts), false, 'one byte differs');
        assert.equal(await shareFs.sameBytes(path.join(slowRecordings, 'cmp-missing.ts'), parts), false, 'nothing there');
        assert.deepEqual(blocked, [], 'no synchronous call on the share');
        assert.deepEqual(pooled, [], 'no asynchronous one either');
    } finally {
        real(() => { fs.rmSync(same, { force: true }); fs.rmSync(other, { force: true }); });
        shareFs.reset();
    }
});

test('#289: a copy that misses its stall time and creates the partial late, after the recording is deleted, leaves no partial and no journal row', async () => {
    const owners = load('services/recordingOwners.mts');
    const { rec, recordings } = await captured('Late copy');
    await leftInAppdata(rec, recordings);
    // The share holds the copy (no progress): its helper is killed after the stall time but is stuck in the kernel,
    // and the copy (the partial's creation and its bytes) lands only when the share answers, just before it exits.
    const helpers = stallingHelpers((op) => op === 'copyInto', { exitOnRelease: true });
    const realFork = shareFs._spawner.fork;
    const stallWas = shareFs.tuning.copyStallMs;
    shareFs.reset();
    shareFs.tuning.copyStallMs = 1000;
    shareFs._spawner.fork = helpers.fork;
    owners._setStopWaitMs(200); // the deletion stops waiting for the writer and goes on
    try {
        await segments.processQueue(later());
        assert.equal(helpers.heldCount(), 1, 'the copy went out and missed its stall time');
        assert.equal(recordings.getById(rec.id).segment_state, 'moving', 'a stall: it waits to move');
        await engine.deleteRecording(rec.id);
        assert.ok(!recordings.getById(rec.id), 'the recording is gone');
        helpers.release(); // the share answers: the partial is created now, then the helper exits
        assert.ok(await until(() => filesOf(rec).length === 0 && journalOf(rec.id).length === 0, 5000),
            `nothing of it is left: ${JSON.stringify({ files: filesOf(rec), journal: journalOf(rec.id) })}`);
    } finally {
        helpers.release();
        owners._setStopWaitMs();
        shareFs._spawner.fork = realFork;
        shareFs.tuning.copyStallMs = stallWas;
        shareFs.reset();
        await finishLeftovers();
    }
});

test('#289: a long-call helper that never spawned (no pid) is never counted as stuck, so later calls still fork', async () => {
    const { EventEmitter } = require('node:events');
    const realFork = shareFs._spawner.fork;
    const forks = [];
    shareFs.reset();
    // As fork() when the process cannot start (EMFILE): no pid, an 'error', and never an 'exit'.
    shareFs._spawner.fork = () => {
        const helper = Object.assign(new EventEmitter(), {
            pid: undefined, connected: false, exitCode: null, signalCode: null,
            send() {}, kill() {}, unref() {}, channel: null
        });
        process.nextTick(() => helper.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })));
        forks.push(helper);
        return helper;
    };
    try {
        for (let i = 0; i < 3; i++) {
            const err = await shareFs.copyInto(`/anywhere/${i}.partial`, ['/appdata/a']).then(() => null, e => e);
            assert.equal(err?.code, 'SHARE_UNRESPONSIVE');
            assert.equal(await Promise.race([err.settled.then(() => 'settled'), new Promise(r => setTimeout(() => r('waiting'), 1000))]),
                'settled', 'nothing ran: settled at once');
        }
        assert.equal(forks.length, 3, 'each call forked: none was left stuck');
        assert.equal(shareFs._stuck.size, 0);
    } finally {
        shareFs._spawner.fork = realFork;
        shareFs.reset();
    }
});

// ---- #318: the bytes of a recording played or downloaded from the share are read by a child process ----

test('#318: a share that hangs mid-stream holds no pool thread (a healthy fs call still answers); the reader stops after its stall time; healthy bytes and headers are as before', async () => {
    const { execFileSync } = require('node:child_process');
    let reader = null; // absent before #318: the proof runs this test against the old server too
    try { reader = load('services/recordingReader.mts'); } catch { /* old server */ }
    const app = express();
    app.use('/api/recordings', load('routes/recordings.mts').default);
    // What the download answered before (res.download), for the comparison.
    app.get('/ref/:id', (req, res) => {
        const rec = load('db/recordingsDb.mts').recordings.getById(Number(req.params.id));
        res.download(rec.file_path, `${rec.title}${path.extname(rec.file_path)}`, { dotfiles: 'allow' });
    });
    app.use((err, req, res, next) => res.status(500).json({ error: 'Internal server error' })); // as server/index.mts
    const srv = app.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const base = `http://127.0.0.1:${srv.address().port}`;
    const url = `${base}/api/recordings`;
    const bytes = require('node:crypto').randomBytes(3 * 1024 * 1024 + 7);
    const fine = completedRecording(path.join(healthy, 'Play-Fine.mp4'), 'Play “fine”');
    const stalls = completedRecording(path.join(slowRecordings, 'Play-Stall.mp4'), 'Play stall');
    real(() => { fs.writeFileSync(fine.file_path, bytes); fs.writeFileSync(stalls.file_path, bytes); });
    const local = path.join(sandbox, 'pool-probe.txt');
    fs.writeFileSync(local, 'healthy');

    // The trap for a read in this process: once on, a read of a file on the slow share waits on a pool thread (a FIFO
    // nobody writes to), as a read on a hung mount does. For the reader's child, the same from the first 256 KiB on.
    const fifo = path.join(sandbox, 'hung.fifo');
    execFileSync('mkfifo', [fifo]);
    const fifoFd = fs.openSync(fifo, 'r+');
    const shareFds = new Set();
    let hangReads = false, hungReads = 0;
    const realOpen = fs.open, realRead = fs.read;
    fs.open = function (p, ...rest) {
        const cb = rest.pop();
        return realOpen.call(this, p, ...rest, (err, fd) => { if (!err && String(p).startsWith(slowShare)) shareFds.add(fd); cb(err, fd); });
    };
    fs.read = function (fd, buffer, ...rest) {
        if (!hangReads || !shareFds.has(fd)) return realRead.call(this, fd, buffer, ...rest);
        const cb = rest.pop();
        hungReads++;
        return realRead.call(this, fifoFd, buffer, 0, 1, null, (err) => { hungReads--; cb(err || new Error('released'), 0, buffer); });
    };
    const stallWas = reader?.tuning.stallMs;
    const pool = Number(process.env.UV_THREADPOOL_SIZE) || 4;
    const aborts = [];
    shareFs.reset();
    pooled.length = 0;
    try {
        // A healthy share: /stream, media.mp4 and /download, byte for byte.
        const get = async (route, headers = {}, method = 'GET') => {
            const r = await fetch(`${route}`, { headers, method });
            const body = Buffer.from(await r.arrayBuffer());
            const h = Object.fromEntries([...r.headers].filter(([k]) => !['date', 'connection', 'keep-alive'].includes(k)));
            return { status: r.status, body, h };
        };
        for (const route of [`${url}/${fine.id}/stream`, `${url}/${fine.id}/media.mp4`]) {
            const all = await get(route);
            assert.equal(all.status, 200);
            assert.ok(all.body.equals(bytes), 'the whole file, byte for byte');
            assert.deepEqual([all.h['content-length'], all.h['content-type'], all.h['accept-ranges']], [String(bytes.length), 'video/mp4', 'bytes']);
            for (const [range, from, to] of [['bytes=0-9', 0, 9], ['bytes=-5', bytes.length - 5, bytes.length - 1], ['bytes=1000000-', 1000000, bytes.length - 1],
                ['bytes=5-99999999', 5, bytes.length - 1]]) {
                const part = await get(route, { Range: range });
                assert.equal(part.status, 206, range);
                assert.equal(part.h['content-range'], `bytes ${from}-${to}/${bytes.length}`);
                assert.equal(part.h['content-length'], String(to - from + 1));
                assert.ok(part.body.equals(bytes.subarray(from, to + 1)), `${range}: byte for byte`);
            }
            assert.equal((await get(route, { Range: `bytes=${bytes.length}-` })).status, 416);
            const head = await get(route, {}, 'HEAD');
            assert.deepEqual([head.status, head.h['content-length']], [200, String(bytes.length)]);
        }
        // #563: all but the ETag, which names the very file here (strong), where res.download's is of size and time.
        const etag = (await get(`${base}/ref/${fine.id}`)).h.etag, own = (await get(`${url}/${fine.id}/download`)).h.etag;
        const mine = (headers) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, v === etag ? own : v]));
        const butEtag = ({ etag: _, ...rest }) => rest;
        for (const headers of [{}, { Range: 'bytes=0-9' }, { Range: 'bytes=-5' }, { Range: 'bytes=990-99999999' }, { Range: 'bytes=x' },
            { Range: 'bytes=0-1,5-6' }, { Range: 'bytes=0-1,2-6' }, { 'If-None-Match': etag }, { 'If-Modified-Since': new Date(Date.now() + 3600000).toUTCString() },
            { Range: 'bytes=0-9', 'If-Range': '"nope"' }, { Range: 'bytes=0-9', 'If-Range': etag }]) {
            for (const method of ['GET', 'HEAD']) {
                const before = await get(`${base}/ref/${fine.id}`, headers, method);
                const now = await get(`${url}/${fine.id}/download`, mine(headers), method);
                assert.deepEqual(butEtag(now.h), butEtag(before.h), `${method} ${JSON.stringify(headers)}: the same headers as res.download`);
                assert.equal(now.status, before.status, `${method} ${JSON.stringify(headers)}`);
                assert.ok(now.body.equals(before.body), `${method} ${JSON.stringify(headers)}: the same bytes`);
            }
        }
        const past = await get(`${url}/${fine.id}/download`, { Range: `bytes=${bytes.length}-` });
        assert.deepEqual([past.status, past.h['content-range']], [416, `bytes */${bytes.length}`], 'a range past the end: 416, as /stream (it was a 500)');
        // The slow share answers its first range request, then hangs.
        const first = await get(`${url}/${stalls.id}/stream`, { Range: 'bytes=0-9' });
        assert.ok(first.status === 206 && first.body.equals(bytes.subarray(0, 10)));
        hangReads = true;
        process.env.PIGTV_TEST_READ_STALL_AFTER = String(64 * 1024);
        if (reader) reader.tuning.stallMs = 4000;
        const hanging = [];
        for (let i = 0; i < pool; i++) {
            const ac = new AbortController();
            aborts.push(ac);
            const route = i % 2 ? `${url}/${stalls.id}/download` : `${url}/${stalls.id}/stream`;
            hanging.push(fetch(route, { headers: { Range: 'bytes=0-2000000' }, signal: ac.signal })
                .then(r => r.arrayBuffer()).then(() => 'complete', () => 'cut'));
        }
        const settle = Date.now();
        while (Date.now() - settle < 5000 && hungReads < pool && (reader?._live.size ?? 0) < pool) await new Promise(r => setTimeout(r, 25));
        // A file call of the server's own, on a healthy disk, while those requests hang.
        const at = Date.now();
        const answered = await Promise.race([fs.promises.readFile(local, 'utf8'), new Promise(r => setTimeout(() => r('no answer'), 3000))]);
        assert.equal(answered, 'healthy', `an fs call answered while ${pool} reads hung on the share (${hungReads} pool threads held)`);
        assert.ok(Date.now() - at < 2000, `answered in ${Date.now() - at} ms`);
        assert.equal(hungReads, 0, 'no read of the share on this process\'s pool');
        assert.deepEqual(pooled.filter(p => p.includes('Play-Stall')), [], 'no stream opened on the share by this process');
        // After the stall time the readers are killed and the responses cut.
        assert.deepEqual(await Promise.all(hanging), Array(pool).fill('cut'));
        for (let i = 0; i < 100 && reader._live.size; i++) await new Promise(r => setTimeout(r, 50));
        assert.equal(reader._live.size, 0, 'every reader has exited');
        // A client that goes kills its reader at once.
        reader.tuning.stallMs = 60000;
        const ac = new AbortController();
        const gone = fetch(`${url}/${stalls.id}/stream`, { signal: ac.signal }).then(r => r.arrayBuffer()).catch(() => null);
        for (let i = 0; i < 100 && !reader._live.size; i++) await new Promise(r => setTimeout(r, 20));
        assert.equal(reader._live.size, 1);
        ac.abort();
        await gone;
        for (let i = 0; i < 100 && reader._live.size; i++) await new Promise(r => setTimeout(r, 20));
        assert.equal(reader._live.size, 0, 'killed when the response closed');
    } finally {
        delete process.env.PIGTV_TEST_READ_STALL_AFTER;
        for (const ac of aborts) ac.abort();
        if (reader) reader.tuning.stallMs = stallWas;
        // Free any pool thread the trap holds (the old server's reads), one byte each.
        for (let i = 0; i < 200 && hungReads > 0; i++) { fs.writeSync(fifoFd, Buffer.alloc(1)); await new Promise(r => setTimeout(r, 10)); }
        fs.open = realOpen;
        fs.read = realRead;
        fs.closeSync(fifoFd);
        srv.closeAllConnections?.();
        srv.close();
        shareFs.reset();
    }
});

test('#318 (Codex round 1): at most 8 readers, killed-but-not-exited ones included; then a 503 at once; a slot frees only on an exit', async () => {
    const { EventEmitter } = require('node:events');
    const { PassThrough } = require('node:stream');
    const reader = load('services/recordingReader.mts');
    const realSpawn = reader._spawner.spawn;
    const stallWas = reader.tuning.stallMs;
    const fakes = [];
    // A reader held in the kernel by a hung mount: it sends nothing and SIGKILL does not end it.
    reader._spawner.spawn = () => {
        const child = Object.assign(new EventEmitter(), { pid: 90000 + fakes.length, stdout: new PassThrough(), kill() { this.killed = true; } });
        fakes.push(child);
        return child;
    };
    const app = express();
    app.use('/api/recordings', load('routes/recordings.mts').default);
    const srv = app.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    const url = `http://127.0.0.1:${srv.address().port}/api/recordings`;
    const rec = completedRecording(path.join(healthy, 'Cap.mp4'), 'Cap');
    shareFs.reset();
    reader.tuning.stallMs = 300;
    try {
        const first = await Promise.all(Array.from({ length: 8 }, (_, i) => fetch(`${url}/${rec.id}/${i % 2 ? 'download' : 'stream'}`)));
        assert.deepEqual(first.map(r => r.status), Array(8).fill(503), 'each stalled reader: 503, nothing sent');
        assert.equal(fakes.length, 8);
        assert.ok(fakes.every(f => f.killed), 'each was killed');
        assert.equal(reader._live.size, 8, 'killed but not exited: still counted');
        for (const route of ['stream', 'download', 'media.mp4']) {
            const at = Date.now();
            const r = await fetch(`${url}/${rec.id}/${route}`);
            assert.equal(r.status, 503, route);
            assert.equal((await r.json()).error, 'The recordings folder is not responding');
            assert.ok(Date.now() - at < 250, `${route}: refused at once (${Date.now() - at} ms), not after the stall time`);
        }
        assert.equal(fakes.length, 8, 'no ninth reader');
        fakes[0].emit('exit', null, 'SIGKILL');
        assert.equal(reader._live.size, 7);
        assert.equal((await fetch(`${url}/${rec.id}/stream`)).status, 503);
        assert.equal(fakes.length, 9, 'a slot freed by an exit is used again');
    } finally {
        for (const f of fakes) f.emit('exit', null, 'SIGKILL');
        reader._spawner.spawn = realSpawn;
        reader.tuning.stallMs = stallWas;
        srv.closeAllConnections?.();
        srv.close();
        shareFs.reset();
    }
});
