const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const {
    sandbox, load, engine, media, jobs, thumbs, db, sqlite, recordings, ROOT, TUNING, startsFile,
    setBehaviour, starts, clock, makeRecording, access, get, wait, until, readyAnswer, leftovers, madeFolder
} = require('./helpers/thumbsServer');

// #378: the thumbnail run a recording gets once it is finished, without being played (completion runs), and the source checks
// playback and those runs share. ffmpeg is a stand-in: helpers/thumbsServer.js.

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
        clock.offset += thumbs.tuning.shareRetryMs + 1000;
        setBehaviour({ exitCode: 1 });
        assert.equal(await thumbs.processCompleted(), r.id, 'tried again after its retry time');
        await until(() => starts().length === 1, 'ffmpeg ran');
        await wait(200);
        clock.offset += 11 * 60 * 1000;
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
        ['a watch segment', `/api/recordings/${healthy.id}/live/e1/v000000.m4s?token=${access.token}`, {}],
        ['media.mp4', `/api/recordings/${healthy.id}/media.mp4`, { Range: 'bytes=0-3' }]
    ];
    const r = await wantedRecording();
    for (const [label, route, headers] of routes) {
        setBehaviour({ delayMs: 20000 }); // ffmpeg busy reading
        clock.offset += 61 * 1000; // past the quiet period of the request before
        assert.equal(await until(async () => (await thumbs.processCompleted()) === r.id && 1, `${label}: the run starts`, 3000), 1);
        await until(() => procs.length && !ended(procs[procs.length - 1]) && starts().length > 0, `${label}: its ffmpeg runs`, 3000);
        const ff = procs[procs.length - 1];
        const t0 = Date.now();
        const res = await fetch(`${access.base}${route}`, { headers: { Authorization: `Bearer ${access.token}`, ...headers } });
        await res.arrayBuffer();
        assert.ok(Date.now() - t0 < 1500, `${label}: answered in ${Date.now() - t0} ms`);
        await until(() => ended(ff), `${label}: its ffmpeg killed`, 1000);
        assert.equal(fs.existsSync(path.join(ROOT, `rec-${r.id}`)), false, `${label}: nothing published`);
        await until(() => leftovers().length === 0, `${label}: its partial removed`, 2000);
        assert.equal(await thumbs.processCompleted(), null, `${label}: not again while playback is recent`);
        try { fs.unlinkSync(startsFile); } catch { /* none */ }
    }
    setBehaviour({});
    clock.offset += 61 * 1000;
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
    const res = await fetch(`${access.base}/api/recordings/${r.id}/stream`, { headers: { Authorization: `Bearer ${access.token}`, Range: 'bytes=0-3' } });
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
    clock.offset += 61 * 1000;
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
        thumbs.tuning.statTimeoutMs = 5000; // a real child from here on: starting one can take a while on a busy machine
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
        const res = await fetch(`${access.base}/api/recordings/${r.id}/stream`, { headers: { Authorization: `Bearer ${access.token}`, Range: 'bytes=0-3' } });
        await res.arrayBuffer();
        assert.equal(fs.statSync(r.file).mode & 0o222, 0, 'playback made it read-only');
        clock.offset += thumbs.tuning.quietMs + 1000;
        await until(async () => (await thumbs.processCompleted()) === r.id, 'still wanted, no try spent', 3000);
        const ready = await readyAnswer(r.id);
        const res2 = await fetch(`${access.base}/api/recordings/${r.id}/stream`, { headers: { Authorization: `Bearer ${access.token}`, Range: 'bytes=0-3' } });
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
    clock.offset += 61 * 1000;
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
        thumbs.tuning.statTimeoutMs = 5000; // real children from here on, in the tests below too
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
        clock.offset += thumbs.tuning.quietMs + 1000;
        await until(async () => (await thumbs.processCompleted()) === r.id, 'still wanted, no try spent', 3000);
        await readyAnswer(r.id);
    } finally { thumbs._setStatSpawn(null); }
});
