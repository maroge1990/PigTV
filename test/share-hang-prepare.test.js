const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const {
    share, recordingsPath, slowShare, load, engine, shareFs, fake, slowRecordings, healthy, blocked, real,
    remuxed, loopFreeze, state, until, completedRecording, later, stallingHelpers, journalOf, journal
} = require('./helpers/shareHang');

// #8, #287: a hung recordings share during what follows a capture: preparing the MP4, its remux, the playback poll, and the
// check of a folder typed in Settings. The share and how it hangs: helpers/shareHang.js.

// ---- the rest of the post-capture pipeline: preparation, the remux, the playback poll, the settings check ----

/** A finished recording with a 20 kB .mkv beside the others in `dirPath` (bigger than the stand-in ffmpeg's 5 kB result). */
function postRecording(dirPath, name) {
    const rec = completedRecording(path.join(dirPath, `${name}.mkv`), name);
    real(() => fs.writeFileSync(rec.file_path, Buffer.alloc(20000)));
    return load('db/recordingsDb.mts').recordings.getById(rec.id);
}

const sqlDb = () => load('db/sqlite.mts').getDb();

test('preparation, the remux and the playback poll make no synchronous call on the share', async () => {
    const { recordings } = load('db/recordingsDb.mts');
    const media = load('services/recordingMedia.mts');
    state.hangMs = 400;
    try {
        const kept = postRecording(slowRecordings, 'Squeezed kept'); // compressed before that was removed, its original kept
        real(() => fs.writeFileSync(media.compressionTargetPath(kept.file_path), 'compressed'));
        sqlDb().prepare(`UPDATE recordings SET compress_status = 'done' WHERE id = ?`).run(kept.id);
        const prepared = postRecording(slowRecordings, 'Prepared');
        const played = postRecording(slowRecordings, 'Played');
        blocked.length = 0;
        const { worst } = await loopFreeze(async () => {
            assert.deepEqual(await engine.pollNativePlayback(recordings.getById(kept.id)), { state: 'ready' }, 'served from the compressed file');

            await engine._prepareRecording(prepared);
            const ready = recordings.getById(prepared.id);
            assert.equal(ready.native_status, 'ready');
            assert.equal(ready.file_path, media.preparedTargetPath(prepared.file_path));

            const served = await engine.ensureNativePlayback(played);
            assert.equal(served, media.nativePlaybackTargetPath(played.file_path));
            assert.deepEqual(await engine.pollNativePlayback(played), { state: 'ready' });
        });
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        real(() => {
            assert.equal(fs.existsSync(prepared.file_path), false, 'the .mkv the MP4 replaced is gone');
            assert.equal(fs.existsSync(kept.file_path), true, 'a kept original stays');
        });
    } finally {
        state.hangMs = 3000;
    }
});

test('with the share hung, preparation, the remux and the poll end within the deadline and delete nothing', async () => {
    const { recordings } = load('db/recordingsDb.mts');
    state.hangMs = 400;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 600;
    try {
        const prep = postRecording(recordingsPath, 'Hung prepare');
        const play = postRecording(recordingsPath, 'Hung play');
        const poll = postRecording(recordingsPath, 'Hung poll');
        sqlDb().prepare(`UPDATE recordings SET compress_status = 'done' WHERE id = ?`).run(poll.id);
        blocked.length = 0;
        const timed = async (work) => { const began = Date.now(); const out = await work(); return { out, ms: Date.now() - began }; };
        const { worst } = await loopFreeze(async () => {
            shareFs.reset();
            let t = await timed(() => engine._prepareRecording(prep));
            assert.ok(t.ms < 3000, `preparation ended in ${t.ms} ms`);
            const row = recordings.getById(prep.id);
            assert.equal(row.native_status, 'pending', 'and is tried again later');
            assert.match(row.native_error, /recordings share|not respond|did not answer/i);
            assert.equal(row.file_path, prep.file_path);
            shareFs.reset();
            t = await timed(() => assert.rejects(() => engine.ensureNativePlayback(play), { code: 'SHARE_UNRESPONSIVE' }));
            assert.ok(t.ms < 3000, `the remux ended in ${t.ms} ms`);
            shareFs.reset();
            t = await timed(() => engine.pollNativePlayback(recordings.getById(poll.id)));
            assert.deepEqual(t.out, { state: 'idle' }, 'a poll that cannot tell is not an error');
            assert.ok(t.ms < 3000, `the poll ended in ${t.ms} ms`);
        });
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        real(() => { for (const r of [prep, play, poll]) assert.equal(fs.existsSync(r.file_path), true, `${path.basename(r.file_path)} is still there`); });
    } finally {
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        state.hangMs = 3000;
    }
});

test('a rename the share does not answer leaves the original and the row alone; the next pass finishes the job', async () => {
    const media = load('services/recordingMedia.mts');
    const { recordings } = load('db/recordingsDb.mts');
    const helpers = stallingHelpers((op) => op === 'rename');
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 500;
    shareFs._spawner.fork = helpers.fork;
    state.hangMs = 400;
    try {
        const prep = postRecording(slowRecordings, 'Late prepare');
        const play = postRecording(slowRecordings, 'Late play');
        blocked.length = 0;
        const { worst } = await loopFreeze(async () => {
            await engine._prepareRecording(prep);
            assert.equal(recordings.getById(prep.id).native_status, 'pending');
            assert.equal(recordings.getById(prep.id).file_path, prep.file_path);
            await assert.rejects(() => engine.ensureNativePlayback(play), { code: 'SHARE_UNRESPONSIVE' });
        });
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        real(() => { for (const r of [prep, play]) assert.equal(fs.existsSync(r.file_path), true, `${path.basename(r.file_path)} was not deleted`); });
        // The share answers again: the renames it held land late. The next pass finds a whole MP4 where it was going.
        helpers.release();
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500; // what must succeed now goes through a freshly forked helper: a full margin
        await engine._prepareRecording(recordings.getById(prep.id));
        const done = recordings.getById(prep.id);
        assert.equal(done.native_status, 'ready');
        assert.equal(done.file_path, media.preparedTargetPath(prep.file_path));
        assert.equal(await engine.ensureNativePlayback(play), media.nativePlaybackTargetPath(play.file_path), 'and a Play finds the remux that landed');
    } finally {
        helpers.release();
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        state.hangMs = 3000;
    }
});

test('saving a recordings folder on a hung share answers with an error within the deadline', async () => {
    const folder = load('services/recordingsFolder.mts');
    shareFs.reset();
    shareFs.tuning.timeoutMs = 600;
    state.hangMs = 400;
    blocked.length = 0;
    try {
        const began = Date.now();
        const { result, worst } = await loopFreeze(() => folder.validateRecordingsPathSetting(path.join(recordingsPath, 'Newly typed')));
        assert.equal(result.ok, false);
        assert.match(result.reason, /not responding/);
        assert.ok(Date.now() - began < 3000, 'answered within the deadline');
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
        assert.ok(worst() < 300, `the event loop stalled for ${worst()} ms`);
        // And a folder on a share that answers is still accepted (through a freshly forked helper: a full margin).
        shareFs.tuning.timeoutMs = 1500;
        assert.deepEqual(await folder.validateRecordingsPathSetting(path.join(slowRecordings, 'Newly typed')), { ok: true });
        assert.deepEqual([...blocked], [], 'no synchronous call on the share');
    } finally {
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
        state.hangMs = 3000;
    }
});

// ---- Codex and Opus reviews of 0568: a publication by rename is a writer's; a missed deadline is retried; Settings ----

/**
 * A stand-in share helper like deferringHelper, except that a call `hold(op, file)` picks is made at once and only its
 * answer is held until release(): a rename that has landed while its caller still waits.
 */
function answerLateHelper(hold) {
    const { EventEmitter } = require('node:events');
    const { run } = load('services/shareFsWorker.mts');
    const held = [];
    const fake = Object.assign(new EventEmitter(), {
        connected: true, exitCode: null, signalCode: null, unref() {}, channel: { ref() {}, unref() {} },
        kill() { this.connected = false; this.emit('exit', null, 'SIGKILL'); },
        send(msg) {
            const { id, op, file, ...extra } = msg;
            let answer;
            try { const result = real(() => run(op, file, extra)); answer = { id, result }; } catch (err) { answer = { id, error: err.message, code: err.code }; }
            const reply = () => { if (fake.connected) fake.emit('message', answer); };
            if (hold(op, String(file))) held.push(reply); else setImmediate(reply);
        }
    });
    return { fake, release: () => { for (const a of held.splice(0)) a(); }, heldCount: () => held.length };
}

/** What is left of a recording made by postRecording: its files beside it, its row, its journal, a verified name. */
function leftOf(rec, name) {
    const media = load('services/recordingMedia.mts');
    const dir = path.dirname(rec.file_path);
    return {
        files: real(() => fs.readdirSync(dir)).filter(n => n.startsWith(`${name}.`)).sort(),
        row: load('db/recordingsDb.mts').recordings.getById(rec.id) || null,
        journal: journalOf(rec.id),
        verified: [...media.verifiedNativeFiles].filter(p => path.basename(p).startsWith(`${name}.`))
    };
}

/** The two jobs that publish by rename, each started on `rec`, and which rename is theirs (the file it moves). */
const renameJobs = {
    remux: { run: (rec) => engine.ensureNativePlayback(rec), from: (rec, file) => file.startsWith(load('services/recordingMedia.mts').nativePlaybackTargetPath(rec.file_path) + '.') },
    adopt: { run: (rec) => engine._prepareRecording(rec), from: (rec, file) => file === load('services/recordingMedia.mts').nativePlaybackTargetPath(rec.file_path) }
};

for (const [job, { run, from }] of Object.entries(renameJobs)) {
    test(`a recording deleted while its ${job} renames the result into place: the deletion waits, and nothing of it is left`, async () => {
        const rec = postRecording(slowRecordings, `Deleted mid ${job}`);
        const name = path.basename(rec.file_path, '.mkv');
        const owners = load('services/recordingOwners.mts');
        // The rename lands at once; its answer comes only after the deletion has begun.
        const helper = answerLateHelper((op, file) => op === 'rename' && from(rec, file));
        const realFork = shareFs._spawner.fork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 10000; // answered (late) well within its deadline
        shareFs._spawner.fork = () => helper.fake;
        try {
            const working = run(rec).catch(e => e);
            assert.ok(await until(() => helper.heldCount() === 1, 10000), 'the rename is out');
            const deleting = engine.deleteRecording(rec.id);
            assert.ok(await until(() => !owners.owned(rec.id), 5000), 'the deletion has begun');
            await new Promise(r => setTimeout(r, 300)); // an old build's deletion completes meanwhile
            helper.release();
            await deleting;
            await working;
            assert.ok(await until(() => leftOf(rec, name).journal.length === 0, 3000), `journal: ${JSON.stringify(leftOf(rec, name).journal)}`);
            assert.deepEqual(leftOf(rec, name), { files: [], row: null, journal: [], verified: [] }, 'no output, no partial, no row, nothing verified');
        } finally {
            helper.release();
            shareFs._spawner.fork = realFork;
            shareFs.reset();
            shareFs.tuning.timeoutMs = 1500;
        }
    });

    test(`a ${job} rename that misses its deadline and lands after the recording is deleted is withdrawn`, async () => {
        const rec = postRecording(slowRecordings, `Late ${job} deleted`);
        const name = path.basename(rec.file_path, '.mkv');
        const owners = load('services/recordingOwners.mts');
        // Held past its deadline; on release it is made (it lands) and the killed helper exits only then.
        const helpers = stallingHelpers((op, file) => op === 'rename' && from(rec, file), { exitOnRelease: true });
        const realFork = shareFs._spawner.fork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1000;
        shareFs._spawner.fork = helpers.fork;
        try {
            await run(rec).catch(e => e);
            assert.equal(helpers.heldCount(), 1, 'the rename went out and missed its deadline');
            const deleting = engine.deleteRecording(rec.id);
            assert.ok(await until(() => !owners.owned(rec.id), 5000), 'the deletion has begun');
            await new Promise(r => setTimeout(r, 300)); // an old build's deletion completes meanwhile
            helpers.release(); // the rename lands now, after the deletion began
            await deleting;
            assert.ok(await until(() => leftOf(rec, name).files.length === 0 && leftOf(rec, name).journal.length === 0, 5000),
                `left: ${JSON.stringify(leftOf(rec, name))}`);
            assert.deepEqual(leftOf(rec, name), { files: [], row: null, journal: [], verified: [] }, 'no output, no partial, no row, nothing verified');
        } finally {
            helpers.release();
            shareFs._spawner.fork = realFork;
            shareFs.reset();
            shareFs.tuning.timeoutMs = 1500;
        }
    });
}

test('preparation stays pending through more deadline misses than its attempts, each pass bounded; then it completes', async () => {
    const { recordings } = load('db/recordingsDb.mts');
    const media = load('services/recordingMedia.mts');
    const rec = postRecording(slowRecordings, 'Prepare retried');
    const native = media.nativePlaybackTargetPath(rec.file_path);
    // The share answers its checks, but every rename of the remux is held past its deadline (and never lands).
    const helpers = stallingHelpers((op, file) => op === 'rename' && file.startsWith(native + '.'));
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1000;
    shareFs._spawner.fork = helpers.fork;
    try {
        for (let pass = 1; pass <= 5; pass++) {
            const remuxes = remuxed.length;
            const began = Date.now();
            await engine._prepareRecording(recordings.getById(rec.id));
            const row = recordings.getById(rec.id);
            assert.equal(row.native_status, 'pending', `pass ${pass}: tried again later, never failed`);
            assert.equal(row.native_attempts || 0, 0, `pass ${pass}: no attempt used`);
            assert.equal(helpers.heldCount(), pass, `pass ${pass}: one deadline missed`);
            assert.equal(remuxed.length - remuxes, 1, `pass ${pass}: one remux`);
            assert.ok(Date.now() - began < 2500, `pass ${pass} took ${Date.now() - began} ms`);
        }
        assert.equal(recordings.getById(rec.id).file_path, rec.file_path);
    } finally {
        shareFs._spawner.fork = realFork;
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
    }
    helpers.release();
    await engine._prepareRecording(recordings.getById(rec.id));
    const done = recordings.getById(rec.id);
    assert.equal(done.native_status, 'ready');
    assert.equal(done.file_path, media.preparedTargetPath(rec.file_path));
    assert.deepEqual(real(() => fs.readdirSync(slowRecordings)).filter(n => n.startsWith('Prepare retried.')), ['Prepare retried.mp4'], 'nothing else left');
    assert.ok(await until(() => journalOf(rec.id).length === 0, 3000), `journal: ${JSON.stringify(journalOf(rec.id))}`);
});

test('a prepared file whose size cannot be read is not adopted: the row and the original stay', async () => {
    const { recordings } = load('db/recordingsDb.mts');
    const media = load('services/recordingMedia.mts');
    const rec = postRecording(slowRecordings, 'Unreadable prepared');
    const native = media.nativePlaybackTargetPath(rec.file_path);
    const target = media.preparedTargetPath(rec.file_path);
    real(() => fs.writeFileSync(target, 'a stray file of that name')); // so the .native.mp4 is adopted under its own name
    const duration = engine._nativeTools.duration;
    const stat = shareFs.stat;
    engine._nativeTools.duration = async (f, o) => (f === target ? null : duration(f, o));
    replaceExport(shareFs, 'stat', async (f, o) => (f === native ? null : stat(f, o)));
    try {
        await engine._prepareRecording(rec);
        const row = recordings.getById(rec.id);
        assert.equal(row.file_path, rec.file_path, 'the row still has the original');
        assert.notEqual(row.native_status, 'ready');
        assert.equal(real(() => fs.existsSync(rec.file_path)), true, 'the original is kept');
    } finally {
        engine._nativeTools.duration = duration;
        replaceExport(shareFs, 'stat', stat);
        real(() => { for (const f of [target, native]) fs.rmSync(f, { force: true }); });
    }
});

test('Settings checks a typed folder on a helper of its own: answered while the share helper is stuck, refused on a hung path', async () => {
    const folder = load('services/recordingsFolder.mts');
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1500;
    try {
        // A job of the shared helper is stuck on the hung share.
        const stuckJob = shareFs.exists(path.join(recordingsPath, 'busy.mkv')).catch(e => e);
        assert.deepEqual(await folder.validateRecordingsPathSetting(path.join(healthy, 'Typed')), { ok: true }, 'a healthy local path is accepted, not refused behind the stuck call');
        assert.equal((await stuckJob).code, 'SHARE_UNRESPONSIVE');
        // Earlier helpers still stuck in the kernel, as many as allowed: the shared helper's calls fail at once.
        shareFs.reset();
        shareFs._stuck.add({ stand: 'in' }).add({ stand: 'in too' });
        await assert.rejects(() => shareFs.exists(healthy), { code: 'SHARE_UNRESPONSIVE' });
        assert.deepEqual(await folder.validateRecordingsPathSetting(path.join(healthy, 'Typed')), { ok: true }, 'still accepted');
        // The hung path itself is refused as not responding, within its deadline.
        const t = Date.now();
        const hung = await folder.validateRecordingsPathSetting(path.join(recordingsPath, 'Typed'));
        assert.equal(hung.ok, false);
        assert.match(hung.reason, /not responding/);
        assert.ok(Date.now() - t < 3000, `refused in ${Date.now() - t} ms`);
    } finally {
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
    }
});

/** Stand-in helpers for the Settings check: one that never answers and ignores kill until released, and one that answers. */
function ownHelperStandIns() {
    const { EventEmitter } = require('node:events');
    const { run } = load('services/shareFsWorker.mts');
    const forks = [];
    const fork = () => {
        const helper = Object.assign(new EventEmitter(), {
            connected: true, exitCode: null, signalCode: null, unref() {}, channel: { ref() {}, unref() {} }, hung: false,
            kill() { this.connected = false; if (!this.hung) this.release(); },
            release() { if (this.exitCode === null && this.signalCode === null) { this.signalCode = 'SIGKILL'; this.emit('exit', null, 'SIGKILL'); } },
            send(msg) {
                const { id, op, file, ...rest } = msg;
                if (String(file).startsWith(slowShare)) { this.hung = true; return; }
                setImmediate(() => {
                    let result;
                    try { result = real(() => run(op, String(file), rest)); } catch (err) { this.emit('message', { id, error: err.message, code: err.code || 'SHARE_ERROR' }); return; }
                    if (this.connected) this.emit('message', { id, result });
                });
            }
        });
        forks.push(helper);
        return helper;
    };
    return { fork, forks, releaseAll: () => { for (const h of forks) h.release(); } };
}

test('Settings: helpers that fail to spawn leave no entry behind, so later checks still fork and answer', async () => {
    const { EventEmitter } = require('node:events');
    const folder = load('services/recordingsFolder.mts');
    const stand = ownHelperStandIns();
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 1500;
    let failing = true;
    // A child that never spawned (EAGAIN): no pid, emits 'error' then 'close', never 'exit'.
    const failedFork = () => {
        const dead = Object.assign(new EventEmitter(), {
            connected: false, exitCode: null, signalCode: null, pid: undefined, unref() {}, channel: null, kill() { return false; }, send() {}
        });
        setImmediate(() => { dead.emit('error', Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' })); dead.emit('close', -1, null); });
        return dead;
    };
    shareFs._spawner.fork = (f) => (failing ? failedFork() : stand.fork(f));
    try {
        for (let i = 0; i < 6; i++) {
            const r = await folder.validateRecordingsPathSetting(path.join(healthy, 'Typed' + i));
            assert.equal(r.ok, false, `failed spawn ${i} answers`);
        }
        assert.equal(shareFs._ownHelpers.size, 0, 'no entry is left by a helper that never spawned');
        failing = false;
        assert.deepEqual(await folder.validateRecordingsPathSetting(path.join(healthy, 'Typed')), { ok: true });
        assert.equal(stand.forks.length, 1, 'a healthy check forked a helper');
    } finally {
        shareFs._spawner.fork = realFork;
        stand.releaseAll();
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
    }
});

test('Settings: a hung typed path forks one helper however often it is saved; hung paths stop forking at the cap; a healthy path still answers; once released it is checked again', async () => {
    const folder = load('services/recordingsFolder.mts');
    const stand = ownHelperStandIns();
    const realFork = shareFs._spawner.fork;
    shareFs.reset();
    shareFs.tuning.timeoutMs = 300;
    shareFs._spawner.fork = stand.fork;
    const refusedAsHung = (r) => r.ok === false && /not responding/.test(r.reason);
    try {
        const hungDir = path.join(slowRecordings, 'Typed');
        assert.ok(refusedAsHung(await folder.validateRecordingsPathSetting(hungDir)));
        assert.equal(stand.forks.length, 1);
        for (let i = 0; i < 5; i++) {
            const t = Date.now();
            assert.ok(refusedAsHung(await folder.validateRecordingsPathSetting(hungDir)));
            assert.ok(Date.now() - t < 100, `answered in ${Date.now() - t} ms`);
        }
        const under = await folder.validateRecordingsPathSetting(path.join(hungDir, 'Deeper'));
        assert.ok(refusedAsHung(under), 'a path under the stuck one counts as the same');
        assert.ok(refusedAsHung(await folder.validateRecordingsPathSetting(slowShare)), 'so does a parent');
        assert.equal(stand.forks.length, 1, 'one helper for six saves');
        // A healthy path is still checked on a helper of its own.
        assert.deepEqual(await folder.validateRecordingsPathSetting(path.join(healthy, 'Typed')), { ok: true });
        assert.equal(stand.forks.length, 2);
        // Distinct hung paths stop forking at the cap (4 un-exited in all, the healthy one having exited).
        for (const n of ['a', 'b', 'c']) assert.ok(refusedAsHung(await folder.validateRecordingsPathSetting(path.join(slowShare, 'x', n))));
        const forked = stand.forks.length;
        const t = Date.now();
        assert.ok(refusedAsHung(await folder.validateRecordingsPathSetting(path.join(slowShare, 'x', 'd'))));
        assert.ok(Date.now() - t < 100);
        assert.equal(stand.forks.length, forked, 'no fork beyond the cap');
        assert.ok(shareFs._ownHelpers.size <= 4);
        // Released (they exit): the path can be checked again.
        stand.releaseAll();
        assert.equal(shareFs._ownHelpers.size, 0);
        assert.deepEqual(await folder.validateRecordingsPathSetting(path.join(healthy, 'Typed')), { ok: true });
        assert.ok(refusedAsHung(await folder.validateRecordingsPathSetting(hungDir)));
        assert.equal(stand.forks.length, forked + 2, 'the hung path forked a new helper once the old one had exited');
    } finally {
        shareFs._spawner.fork = realFork;
        stand.releaseAll();
        shareFs.reset();
        shareFs.tuning.timeoutMs = 1500;
    }
});
