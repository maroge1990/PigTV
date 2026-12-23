const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0192 (audit R06/R08): recordings are prepared for the Apple client when they
// finish, and the MP4 replaces the .mkv once checked.
// Same sandbox and ffmpeg/ffprobe stand-ins as native-playback.test.js.
const sandbox = serverSandbox('prepare');
process.chdir(sandbox);

const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const load = p => require(path.join(sandbox, 'server', p));
const engine = load('services/recordingEngine.mts');
const { recordings } = load('db/recordingsDb.mts');
const { getDb } = load('db/sqlite.mts');

const dir = path.join(sandbox, 'recordings');
fs.mkdirSync(dir, { recursive: true });

const calls = { ffmpeg: [] };
let behaviour;
beforeEach(() => {
    calls.ffmpeg = [];
    // durations/codecs: by file; a file listed as null is one ffprobe cannot read.
    behaviour = { exitCode: 0, durations: {}, codecs: {}, audioErrors: {} };
    engine._nativeTools.audioErrors = async (file) => (file in behaviour.audioErrors ? behaviour.audioErrors[file] : 0);
    engine._nativeTools.duration = async (file) => (file in behaviour.durations ? behaviour.durations[file] : 60);
    engine._nativeTools.codecs = async (file) => behaviour.codecs[file] || { video: 'h264', audio: 'aac' };
    engine._nativeTools.ffmpeg = async (args) => {
        calls.ffmpeg.push(args);
        const out = args[args.length - 1];
        fs.writeFileSync(out, behaviour.exitCode === 0 ? 'encoded' : 'half');
        return { code: behaviour.exitCode, tail: behaviour.exitCode ? ['Error'] : [] };
    };
});

after(() => {
    removeSandbox(sandbox);
});

let n = 0;
function makeRecording({ bytes = 'x'.repeat(4096) } = {}) {
    const base = `Prep ${++n} - 2026-10-03 19-30`;
    const file = path.join(dir, `${base}.mkv`);
    fs.writeFileSync(file, bytes);
    const row = recordings.create({ scheduled_id: 1000 + n, title: `Prep ${n}`, channel_name: 'ABC', channel_logo: null,
        source_id: 1, channel_item_id: 'pos_1', file_path: file, started_at: Date.now() - 3600e3 });
    recordings.finish(row.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: bytes.length, duration_sec: 3600 });
    return {
        id: row.id, file,
        mp4: path.join(dir, `${base}.mp4`),
        native: path.join(dir, `${base}.native.mp4`),
        compressed: path.join(dir, `${base}.compressed.mp4`)
    };
}
const row = id => recordings.getById(id);
/** 0273: a file's temporary name of its own, "<file>.<pid>-<random>.partial". */
const partialOf = (file) => new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d+-[0-9a-f]{8}\\.partial$`);

// ---- recordings compressed before compression was removed (R08) --------------

test('a recording compressed before compression was removed still plays, whichever file its row names, and is deleted whole', async () => {
    const kept = makeRecording(); // the original kept beside it
    fs.writeFileSync(kept.compressed, 'compressed');
    getDb().prepare("UPDATE recordings SET compress_status = 'done' WHERE id = ?").run(kept.id);
    assert.equal(await engine.ensureNativePlayback(row(kept.id)), kept.compressed);
    const replaced = makeRecording(); // the original replaced
    fs.renameSync(replaced.file, replaced.compressed);
    getDb().prepare("UPDATE recordings SET compress_status = 'done', file_path = ? WHERE id = ?").run(replaced.compressed, replaced.id);
    assert.equal(await engine.ensureNativePlayback(row(replaced.id)), replaced.compressed);
    assert.equal(calls.ffmpeg.length, 0, 'nothing is made again');
    for (const r of [kept, replaced]) {
        await engine.deleteRecording(r.id);
        assert.equal(row(r.id), null);
        assert.ok(!fs.existsSync(r.file) && !fs.existsSync(r.compressed), 'its files went with it');
    }
});

test('compression is gone: no route, no settings, and a row an older version left waiting is cleared at start-up', async () => {
    const waiting = makeRecording();
    getDb().prepare("UPDATE recordings SET compress_status = 'pending' WHERE id = ?").run(waiting.id);
    recordings.requeueInterrupted(); // start-up
    assert.equal(row(waiting.id).compress_status, null);
    assert.ok(fs.existsSync(waiting.file), 'the recording is untouched');
    const router = load('routes/recordings.mts').default;
    assert.equal(router.stack.some(l => l.route && /compress/.test(l.route.path)), false);
    const { settings } = load('db.mts');
    await settings.update({ postRecordCodec: 'hevc', postRecordBitrateKbps: 5000, postRecordKeepOriginal: true }); // an older web page's save
    assert.deepEqual(Object.keys(await settings.get()).filter(k => k.startsWith('postRecord')), []);
});

test('a compressed file that compression has not finished is never served for playback', async () => {
    const r = makeRecording();
    fs.writeFileSync(r.compressed, 'truncated by an older version');
    const served = await engine.ensureNativePlayback(row(r.id));
    assert.equal(served, r.native, 'remuxed instead of serving the unfinished compressed file');
});

// ---- preparation (R06) ------------------------------------------------------

test('a finished recording is prepared, the MP4 replaces the .mkv, and the .mkv is deleted', async () => {
    const r = makeRecording();
    await engine._prepareRecording(row(r.id));
    const after = row(r.id);
    assert.equal(after.native_status, 'ready');
    assert.equal(after.file_path, r.mp4);
    assert.ok(fs.existsSync(r.mp4));
    assert.ok(!fs.existsSync(r.file), '.mkv deleted');
    assert.ok(!fs.existsSync(r.native), 'nothing left under the temporary .native.mp4 name');
    assert.equal((await engine.pollNativePlayback(after)).state, 'ready');
    assert.equal(await engine.ensureNativePlayback(after), r.mp4, 'Play serves it with no further work');
});

test('an original whose length cannot be read is kept; the recording is still ready to play', async () => {
    const r = makeRecording();
    behaviour.durations[r.file] = null;
    await engine._prepareRecording(row(r.id));
    assert.equal(row(r.id).native_status, 'ready');
    assert.match(row(r.id).native_error, /Original kept/);
    assert.ok(fs.existsSync(r.file), '.mkv kept');
    assert.equal(row(r.id).file_path, r.file);
});

test('a short result is discarded and retried, then given up on after three attempts; the .mkv survives', async () => {
    const r = makeRecording();
    behaviour.durations[r.file] = 3600;
    behaviour.durations[r.native] = 1200;
    for (let i = 1; i <= 3; i++) {
        await engine._prepareRecording(row(r.id));
        assert.equal(row(r.id).native_attempts, i);
        assert.equal(row(r.id).native_status, i < 3 ? 'pending' : 'failed');
        assert.match(row(r.id).native_error, /short/);
        assert.ok(!fs.existsSync(r.native), 'the short file is not left to be served');
        assert.ok(fs.existsSync(r.file));
    }
});

test('a result that lost the audio is not accepted', async () => {
    const r = makeRecording();
    behaviour.codecs[r.native] = { video: 'h264', audio: null };
    await engine._prepareRecording(row(r.id));
    assert.equal(row(r.id).native_status, 'pending');
    assert.match(row(r.id).native_error, /audio/);
    assert.ok(fs.existsSync(r.file));
});

test('a restart after the rename finishes the job without remuxing again', async () => {
    const r = makeRecording();
    fs.writeFileSync(r.mp4, 'prepared before the restart');
    await engine._prepareRecording(row(r.id));
    assert.equal(calls.ffmpeg.length, 0, 'no second remux');
    assert.equal(row(r.id).file_path, r.mp4);
    assert.ok(!fs.existsSync(r.file));
});

test('a recording that is already an MP4 is simply marked ready', async () => {
    const r = makeRecording();
    fs.renameSync(r.file, r.mp4);
    getDb().prepare('UPDATE recordings SET file_path = ? WHERE id = ?').run(r.mp4, r.id);
    await engine._prepareRecording(row(r.id));
    assert.equal(row(r.id).native_status, 'ready');
    assert.equal(calls.ffmpeg.length, 0);
});

test('deleting a prepared recording removes the MP4 and any original that was kept', async () => {
    const r = makeRecording();
    behaviour.durations[r.file] = null; // an unreadable length: the original is kept beside the MP4
    await engine._prepareRecording(row(r.id));
    assert.ok(fs.existsSync(r.file) && fs.existsSync(r.native));
    fs.renameSync(r.native, r.mp4);
    getDb().prepare('UPDATE recordings SET file_path = ? WHERE id = ?').run(r.mp4, r.id);
    await engine.deleteRecording(r.id);
    assert.ok(!fs.existsSync(r.mp4) && !fs.existsSync(r.file));
    assert.equal(row(r.id), null);
});

// ---- restart ------------------------------------------------------------------

// Codex round 1 on the Recording conversion (medium): the mark went before the file, so a share that was down at the first
// start kept the leftover for good.
test('a cut-short encode the share would not remove at one start is removed at the next', async () => {
    const shareFs = load('services/shareFs.mts');
    const r = makeRecording();
    getDb().prepare("UPDATE recordings SET compress_status = 'running' WHERE id = ?").run(r.id);
    for (const f of [r.compressed, `${r.compressed}.partial`]) fs.writeFileSync(f, 'cut short');
    const real = shareFs.unlink;
    replaceExport(shareFs, 'unlink', async () => { throw Object.assign(new Error('not responding'), { code: 'SHARE_UNRESPONSIVE' }); });
    try { await engine._reconcileJobsOnStartup(); } finally { replaceExport(shareFs, 'unlink', real); }
    assert.ok(fs.existsSync(r.compressed));
    await engine._reconcileJobsOnStartup(); // the next start, the share back
    for (const f of [r.compressed, `${r.compressed}.partial`]) assert.ok(!fs.existsSync(f), 'removed');
    assert.equal(row(r.id).compress_status, null);
    assert.ok(fs.existsSync(r.file), 'the recording itself stays');
});

test('on startup, interrupted jobs are requeued, a cut-short encode is cleared, and the library is queued', async () => {
    const compressing = makeRecording();
    const preparing = makeRecording();
    const never = makeRecording();
    getDb().prepare("UPDATE recordings SET compress_status = 'running' WHERE id = ?").run(compressing.id);
    fs.writeFileSync(compressing.compressed, 'written in place by an older version');
    recordings.setNativeStatus(preparing.id, 'preparing');
    getDb().prepare('UPDATE recordings SET native_status = NULL WHERE id = ?').run(never.id);

    await engine._reconcileJobsOnStartup(); // #141 (0330): its removals go through shareFs, in the helper process

    assert.equal(row(compressing.id).compress_status, null, 'waiting for nothing: compression was removed');
    assert.ok(!fs.existsSync(compressing.compressed), 'truncated encode removed');
    assert.equal(row(preparing.id).native_status, 'pending');
    assert.equal(row(never.id).native_status, 'pending', 'earlier recordings are queued');
    assert.ok(recordings.findPendingNative().some(x => x.id === never.id));
});

// ---- 0203: decode-checked, and old preparations redone ---------------------------

test('a prepared file whose audio does not decode is refused and the .mkv survives (recording #5, 4 Oct)', async () => {
    const r = makeRecording();
    behaviour.audioErrors[r.file] = 2;          // a broadcast glitch or two in the original
    behaviour.audioErrors[r.native] = 400;      // the copied HE-AAC after an ad break
    await engine._prepareRecording(row(r.id));
    assert.equal(row(r.id).native_status, 'pending');
    assert.match(row(r.id).native_error, /does not decode/);
    assert.ok(fs.existsSync(r.file), '.mkv kept');
    assert.ok(!fs.existsSync(r.native) && !fs.existsSync(r.mp4), 'nothing broken left to be served');
});

test('a few audio errors that the original has too are not a reason to refuse', async () => {
    const r = makeRecording();
    behaviour.audioErrors[r.file] = 3;
    behaviour.audioErrors[r.native] = 5;
    await engine._prepareRecording(row(r.id));
    assert.equal(row(r.id).native_status, 'ready');
    assert.equal(row(r.id).native_version, 2);
});

test('if the audio cannot be decode-checked at all, the original is kept', async () => {
    const r = makeRecording();
    behaviour.audioErrors[r.native] = null;
    await engine._prepareRecording(row(r.id));
    assert.equal(row(r.id).native_status, 'ready');
    assert.ok(fs.existsSync(r.file));
    assert.match(row(r.id).native_error, /decode-checked/);
});

test('on startup, an old preparation beside a surviving .mkv is made again; an adopted one is left', async () => {
    const kept = makeRecording();
    fs.writeFileSync(kept.native, 'copied audio');
    recordings.setNativeStatus(kept.id, 'ready');
    const adopted = makeRecording();
    fs.renameSync(adopted.file, adopted.mp4);
    getDb().prepare('UPDATE recordings SET file_path = ? WHERE id = ?').run(adopted.mp4, adopted.id);
    recordings.setNativeStatus(adopted.id, 'ready');
    const current = makeRecording();
    fs.writeFileSync(current.native, 'new way');
    recordings.setNativeStatus(current.id, 'ready');
    recordings.setNativeVersion(current.id, 2);

    await engine._reconcileJobsOnStartup(); // #141: its removals go through shareFs

    assert.equal(row(kept.id).native_status, 'pending');
    assert.ok(!fs.existsSync(kept.native), 'the copied-audio MP4 is removed');
    assert.equal(row(adopted.id).native_status, 'ready', 'no .mkv left to redo it from');
    assert.equal(row(current.id).native_status, 'ready');
    assert.ok(fs.existsSync(current.native));
});

// ---- R5-D1 (25 Oct review, docs/reviews/2026-10-25/DVR.md): a recording deleted while a job makes its
// MP4 leaves nothing of it on the share. ffmpeg holds its input open across the delete and opens
// its output only afterwards (a child may do that), or the output exists and its check is running.

/** A completed segmented recording delivered as its fallback .ts (DVR-1), as deliverTs leaves it. */
function fallbackTs() {
    const r = makeRecording();
    const ts = r.file.replace(/\.mkv$/, '.ts');
    fs.renameSync(r.file, ts);
    getDb().prepare('UPDATE recordings SET file_path = ?, segment_name = ?, segment_state = ? WHERE id = ?').run(ts, path.basename(ts, '.ts'), 'done', r.id);
    return { ...r, file: ts };
}

/** Settles when `signal` aborts (never without one): a killed ffmpeg. */
const abortOf = (signal) => new Promise(r => { if (!signal) return; if (signal.aborted) r(); else signal.addEventListener('abort', r, { once: true }); });

/** A fake ffmpeg that opens its input, waits for `gate`, then writes its output; killed (0264), it exits without one. */
function heldFfmpeg() {
    let reached, release;
    const arrived = new Promise(x => { reached = x; });
    const gate = new Promise(x => { release = x; });
    engine._nativeTools.ffmpeg = async (args, opts = {}) => {
        const fd = fs.openSync(args[args.indexOf('-i') + 1], 'r');
        reached();
        await Promise.race([gate, abortOf(opts.signal)]);
        fs.closeSync(fd);
        if (opts.signal && opts.signal.aborted) return { code: 255, tail: ['killed'] };
        fs.writeFileSync(args.at(-1), 'y'.repeat(2048));
        return { code: 0, tail: [] };
    };
    return { arrived, release };
}

const leftovers = (r) => fs.readdirSync(dir).filter(f => f.startsWith(path.basename(r.mp4, '.mp4')));

test('R5-D1: native preparation of a fallback .ts deleted before ffmpeg opens its output publishes nothing', async () => {
    const r = fallbackTs();
    const { arrived, release } = heldFfmpeg();
    const job = engine._prepareRecording(row(r.id));
    await arrived;
    try { await engine.deleteRecording(r.id); } finally { release(); }
    await job;
    assert.equal(row(r.id), null);
    assert.deepEqual(leftovers(r), [], 'no late MP4, .native.mp4 or .partial');
});

test('R5-D1: a viewer\'s remux (shared by preparation) of a recording deleted meanwhile publishes nothing', async () => {
    const r = makeRecording();
    const { arrived, release } = heldFfmpeg();
    const play = engine.startNativePlayback(row(r.id));
    const prep = engine._prepareRecording(row(r.id)); // coalesced onto the same remux
    await arrived;
    try { await engine.deleteRecording(r.id); } finally { release(); }
    await Promise.all([play, prep]);
    assert.equal(row(r.id), null);
    assert.deepEqual(leftovers(r), []);
    assert.deepEqual(await engine.pollNativePlayback({ id: r.id, file_path: r.file }), { state: 'failed', reason: 'file-missing' });
});

test('R5-D1: the remux is still shared by playback and preparation of a recording that is kept', async () => {
    const r = makeRecording();
    const { arrived, release } = heldFfmpeg();
    let runs = 0;
    const held = engine._nativeTools.ffmpeg;
    engine._nativeTools.ffmpeg = async (args) => { runs++; return held(args); };
    const play = engine.startNativePlayback(row(r.id));
    const prep = engine._prepareRecording(row(r.id));
    await arrived;
    release();
    await Promise.all([play, prep]);
    assert.equal(runs, 1, 'one ffmpeg for both');
    assert.equal(row(r.id).file_path, r.mp4);
    assert.ok(fs.existsSync(r.mp4));
});

test('R5-D1: a recording deleted while its prepared MP4 is being checked is not adopted and leaves nothing', async () => {
    const r = fallbackTs();
    let reached, release;
    const arrived = new Promise(x => { reached = x; }), gate = new Promise(x => { release = x; });
    engine._nativeTools.duration = async (file) => {
        if (file === r.native) { reached(); await gate; }
        return 60;
    };
    const job = engine._prepareRecording(row(r.id));
    await arrived; // the .native.mp4 is on the share; its check is running
    try { await engine.deleteRecording(r.id); } finally { release(); }
    await job;
    assert.equal(row(r.id), null);
    assert.deepEqual(leftovers(r), []);
});

// ---- Codex adversarial review of 0261 (25 Oct): the deletion stops its writers and waits for them, so
// nothing is still being written - or left - once it has returned (a restart then cannot strand a file).

/** ffmpeg that writes its output at once and holds; killed, it writes once more as it dies, then exits. */
function dyingFfmpeg() {
    let reached, release;
    const arrived = new Promise(x => { reached = x; });
    const gate = new Promise(x => { release = x; });
    const seen = { killed: false };
    engine._nativeTools.ffmpeg = async (args, opts = {}) => {
        const out = args.at(-1);
        fs.writeFileSync(out, 'first bytes');
        reached();
        await Promise.race([gate, abortOf(opts.signal)]);
        if (opts.signal && opts.signal.aborted) {
            seen.killed = true;
            await new Promise(r => setTimeout(r, 30)); // a process does not die instantly
            fs.appendFileSync(out, 'last bytes');
            return { code: 255, tail: ['killed'] };
        }
        fs.appendFileSync(out, 'y'.repeat(2048));
        return { code: 0, tail: [] };
    };
    return { arrived, release, seen };
}

for (const [label, start] of [
    ['native preparation of a fallback .ts', (r) => engine._prepareRecording(row(r.id))],
    ['a remux for playback', (r) => engine.ensureNativePlayback(row(r.id)).catch(() => {})]
]) {
    test(`C2: a deletion during ${label} stops ffmpeg and returns only once its partial is gone`, async () => {
        const r = label.startsWith('native') ? fallbackTs() : makeRecording();
        const ff = dyingFfmpeg();
        const job = start(r);
        await ff.arrived;
        try {
            await engine.deleteRecording(r.id);
            assert.equal(ff.seen.killed, true, 'the deletion stopped the writer');
            assert.equal(row(r.id), null);
            assert.deepEqual(leftovers(r), [], 'nothing of it on the share when the deletion returns');
        } finally { ff.release(); await job; }
        assert.deepEqual(leftovers(r), []);
    });
}

// ---- Codex review of 0271 (26 Oct): what an abandoned writer leaves is removed safely.

/** ffmpeg that writes its output at once and then never exits, even when killed (stuck on the share). */
function stuckFfmpeg() {
    let unstick;
    const stuck = new Promise(r => { unstick = r; });
    const outs = [];
    let reached;
    const arrived = new Promise(r => { reached = r; });
    engine._nativeTools.ffmpeg = async (args) => {
        const out = args.at(-1);
        outs.push(out);
        fs.writeFileSync(out, 'first bytes');
        reached();
        await stuck;
        return { code: 255, tail: ['killed'] };
    };
    return { arrived, unstick: () => unstick(), outs };
}

test('I2: an abandoned remux ending later never removes the file of a new recording of the same name', async () => {
    const r1 = makeRecording();
    const one = stuckFfmpeg();
    engine._owners._setStopWaitMs(100);
    try {
        const job1 = engine.ensureNativePlayback(row(r1.id)).catch(() => {});
        await one.arrived;
        await engine.deleteRecording(r1.id); // gives up on the stuck writer after its wait
        // A new recording of the same name is remuxed while the old writer is still stuck.
        fs.writeFileSync(r1.file, 'x'.repeat(4096));
        const r2 = recordings.create({ scheduled_id: 9000, title: 'Prep again', channel_name: 'ABC', channel_logo: null,
            source_id: 1, channel_item_id: 'pos_1', file_path: r1.file, started_at: Date.now() - 3600e3 });
        recordings.finish(r2.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 4096, duration_sec: 3600 });
        let reached2, release2;
        const arrived2 = new Promise(x => { reached2 = x; });
        const gate2 = new Promise(x => { release2 = x; });
        engine._nativeTools.ffmpeg = async (args) => { fs.writeFileSync(args.at(-1), 'second recording'); reached2(args.at(-1)); await gate2; return { code: 1, tail: ['stop'] }; };
        const job2 = engine.ensureNativePlayback(row(r2.id)).catch(() => {});
        const out2 = await arrived2;
        one.unstick(); // the old writer ends and removes what it made
        await job1;
        await new Promise(r => setTimeout(r, 50));
        assert.equal(fs.existsSync(out2), true, 'the new recording\'s file in progress is untouched');
        assert.equal(fs.readFileSync(out2, 'utf8'), 'second recording');
        release2();
        await job2;
        await engine.deleteRecording(r2.id);
    } finally { one.unstick(); engine._owners._setStopWaitMs(); }
});

test('I1: a removal that fails keeps its record, and the next start removes the file', async () => {
    const sub = path.join(dir, 'locked');
    fs.mkdirSync(sub, { recursive: true });
    const base = path.join(sub, 'Locked - 2026-10-26 19-30');
    const file = `${base}.mkv`;
    fs.writeFileSync(file, 'x'.repeat(4096));
    const rec = recordings.create({ scheduled_id: 9100, title: 'Locked', channel_name: 'ABC', channel_logo: null,
        source_id: 1, channel_item_id: 'pos_1', file_path: file, started_at: Date.now() - 3600e3 });
    recordings.finish(rec.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 4096, duration_sec: 3600 });
    const one = stuckFfmpeg();
    engine._owners._setStopWaitMs(100);
    const listed = () => getDb().prepare('SELECT path FROM recording_cleanup WHERE recording_id = ?').all(rec.id).map(x => x.path);
    try {
        const job = engine.ensureNativePlayback(row(rec.id)).catch(() => {});
        await one.arrived;
        await engine.deleteRecording(rec.id);
        const left = one.outs[0];
        fs.chmodSync(sub, 0o555); // the folder cannot be changed: the writer's own removal will fail
        one.unstick();
        await job;
        await new Promise(r => setTimeout(r, 50));
        assert.equal(fs.existsSync(left), true);
        assert.deepEqual(listed(), [left], 'still listed: its removal failed');
        fs.chmodSync(sub, 0o755);
        await engine._owners.sweepCleanup(); // the next start
        assert.equal(fs.existsSync(left), false);
        assert.deepEqual(listed(), []);
    } finally { fs.chmodSync(sub, 0o755); one.unstick(); engine._owners._setStopWaitMs(); }
});

// ---- Codex review of 0273 (26 Oct): the journal never loses track of a file.

test('J1: a file whose existence cannot be checked (I/O error) stays listed for the next start', async () => {
    const r = makeRecording();
    const p = `${r.file}.j1.partial`;
    const listed = () => getDb().prepare('SELECT path FROM recording_cleanup WHERE path = ?').all(p).length;
    // #289: the writer's end-of-job check goes through shareFs (shareFs.local in appdata), not fs.promises.
    const shareFs = load('services/shareFs.mts');
    const real = [shareFs, shareFs.local].map((io) => [io, io.identity]);
    for (const [io, identity] of real) replaceExport(io, 'identity', async (f, ...a) => { if (f === p) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return identity(f, ...a); });
    try {
        await engine._owners.write(r.id, async (signal, made) => { made(p); fs.writeFileSync(p, 'x'); });
        await new Promise(res => setTimeout(res, 50)); // its rows are checked just after it ends
        assert.equal(listed(), 1, 'still listed: whether it is gone could not be told');
    } finally { for (const [io, identity] of real) replaceExport(io, 'identity', identity); }
    await engine._owners.sweepCleanup();
    assert.equal(fs.existsSync(p), false, 'removed at the next start');
    assert.equal(listed(), 0);
});

test('J2: a writer whose file cannot be journalled does not create it', async () => {
    const r = makeRecording();
    getDb().exec(`CREATE TRIGGER j2_full BEFORE INSERT ON recording_cleanup BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    let started = 0;
    engine._nativeTools.ffmpeg = async (args) => { started++; fs.writeFileSync(args.at(-1), 'y'.repeat(2048)); return { code: 0, tail: [] }; };
    try {
        await engine.ensureNativePlayback(row(r.id)).catch(() => {});
        assert.equal(started, 0, 'ffmpeg never started');
        assert.deepEqual(fs.readdirSync(dir).filter(f => f.startsWith(path.basename(r.native))), [], 'no file it could not track');
    } finally { getDb().exec('DROP TRIGGER IF EXISTS j2_full'); }
});

test('K: a withdrawal that cannot remove its file (I/O error) records it for the next start', async () => {
    const sub = path.join(dir, 'withdraw-locked');
    fs.mkdirSync(sub, { recursive: true });
    const file = path.join(sub, 'Late - 2026-10-26 19-30.ts');
    fs.writeFileSync(file, 'published after the deletion');
    const listed = () => getDb().prepare('SELECT path FROM recording_cleanup WHERE path = ?').all(file).length;
    fs.chmodSync(sub, 0o555); // the removal fails (EACCES), as on a share that refuses it
    try {
        await engine._owners.withdrawBounded(file, 999999, 'recording');
        assert.equal(fs.existsSync(file), true);
        assert.equal(listed(), 1, 'recorded for the start-up sweep');
    } finally { fs.chmodSync(sub, 0o755); }
    await engine._owners.sweepCleanup();
    assert.equal(fs.existsSync(file), false);
    assert.equal(listed(), 0);
});

test('#555: an MP4 at the name it would take that is another recording\'s is neither removed nor taken', async () => {
    for (const seconds of [10, 60]) { // one that fails this recording's check (it was deleted), one that passes it (it was adopted)
        const other = makeRecording(), r = makeRecording();
        fs.writeFileSync(r.mp4, 'the other recording');
        getDb().prepare('UPDATE recordings SET file_path = ? WHERE id = ?').run(r.mp4, other.id);
        behaviour.durations[r.mp4] = seconds;
        await engine._prepareRecording(row(r.id));
        assert.equal(fs.readFileSync(r.mp4, 'utf8'), 'the other recording');
        assert.equal(row(other.id).file_path, r.mp4);
        assert.equal(row(r.id).file_path, r.native, 'its own MP4, under another name');
        assert.equal(row(r.id).native_status, 'ready');
        assert.equal(fs.readFileSync(r.native, 'utf8'), 'encoded');
        await engine.deleteRecording(r.id);
        assert.ok(fs.existsSync(r.mp4), 'nor when this one is deleted');
    }
});

const owners = load('services/recordingOwners.mts');
const pointAt = (id, column, file) => getDb().prepare(`UPDATE recordings SET ${column} = ? WHERE id = ?`).run(file, id);

test('#555: a .native.mp4 that is another recording\'s is not served, taken or deleted; this one\'s MP4 gets a name of its own', async () => {
    for (const passes of [true, false]) {
        const other = makeRecording(), r = makeRecording();
        const own = r.native.replace(/\.native\.mp4$/, `.native-${r.id}.mp4`);
        fs.writeFileSync(r.native, 'the other recording');
        fs.writeFileSync(r.mp4, 'a third one'); // so the MP4 cannot take "<name>.mp4" either
        const third = makeRecording();
        pointAt(other.id, 'file_path', r.native);
        pointAt(third.id, 'file_path', r.mp4);
        if (!passes) behaviour.durations[own] = 10;
        assert.equal(await engine.ensureNativePlayback(row(r.id)), own, 'a Play');
        await engine._prepareRecording(row(r.id));
        assert.equal(row(r.id).file_path, passes ? own : r.file);
        assert.equal(row(r.id).native_status, passes ? 'ready' : 'pending');
        assert.equal(fs.existsSync(own), passes, 'only its own MP4 goes when it fails its check');
        await engine.deleteRecording(r.id);
        assert.equal(fs.existsSync(own), false);
        assert.equal(fs.readFileSync(r.native, 'utf8'), 'the other recording');
        assert.equal(fs.readFileSync(r.mp4, 'utf8'), 'a third one');
    }
});

test('#555: an MP4 given to another recording while it was checked is neither deleted nor taken', async () => {
    for (const passes of [true, false]) {
        const other = makeRecording(), r = makeRecording();
        fs.writeFileSync(r.mp4, 'left there');
        engine._nativeTools.duration = async (file) => {
            if (file !== r.mp4) return 60;
            if (fs.existsSync(r.mp4) && calls.checking) pointAt(other.id, 'file_path', r.mp4); // the first call only looks whether it is whole
            calls.checking = true;
            return passes ? 60 : 10;
        };
        calls.checking = false;
        await engine._prepareRecording(row(r.id));
        assert.equal(row(other.id).file_path, r.mp4, 'it was given away during the check');
        assert.equal(fs.readFileSync(r.mp4, 'utf8'), 'left there');
        assert.equal(row(r.id).file_path, r.file);
        assert.ok(fs.existsSync(r.file), 'its own original stays');
        assert.equal(row(r.id).native_status, 'pending', 'tried again');
    }
});

test('#555: deleting a recording removes its file though another\'s has the same name in other capitals', async (t) => {
    const lower = path.join(dir, 'capitals.ts'), upper = path.join(dir, 'CAPITALS.ts');
    fs.writeFileSync(lower, 'one');
    if (fs.existsSync(upper)) return t.skip('this disk does not tell capitals apart');
    fs.writeFileSync(upper, 'two');
    const a = makeRecording(), b = makeRecording();
    pointAt(a.id, 'file_path', lower);
    pointAt(b.id, 'file_path', upper);
    await engine.deleteRecording(a.id);
    assert.deepEqual([fs.existsSync(lower), fs.existsSync(upper)], [false, true]);
    await engine.deleteRecording(b.id);
    assert.equal(fs.existsSync(upper), false);
});

test('#555: what is another recording\'s: its file, its kept original, or a file being put in place; in any case', () => {
    const a = makeRecording(), b = makeRecording(), file = path.join(dir, 'Whose.mp4');
    assert.equal(owners.anothers(file, a.id), false);
    for (const column of ['file_path', 'segment_original']) {
        const was = row(b.id)[column];
        pointAt(b.id, column, file);
        assert.equal(owners.anothers(file, a.id), true, column);
        assert.equal(owners.anothers(file.toUpperCase(), a.id), true, `${column}, another case`);
        assert.equal(owners.anothers(file, b.id), false, 'its own');
        pointAt(b.id, column, was);
    }
    owners.published(file, b.id, 'identity');
    assert.equal(owners.anothers(file, a.id), true, 'being put in place');
    assert.equal(owners.anothers(file, b.id), false);
    owners.forget(file);
    assert.equal(owners.anothers(file, a.id), false);
});
