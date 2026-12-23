// The hung recordings share of the share-hang tests (share-hang, share-hang-prepare, share-hang-serve): a server in a
// sandbox, a share that never answers and one that answers only the helper process, and what the tests do with them.
// Loading it changes the working folder and `fs`, and starts the test server before the file's tests: one per process.
'use strict';

const assert = require('node:assert/strict');
const { before, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./sandbox');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue, until: untilTicked } = require('./fakeSegmentFfmpeg');

// #8: a hung recordings share must not freeze the server. Its file calls run in a helper process with a deadline
// (services/shareFs.mts), so the event loop that serves every stream keeps going. The hang is simulated twice over:
// the helper waits forever on the share folder (PIGTV_TEST_SHARE_HANG), and any synchronous call this process still
// makes on it blocks for 3 s, which is what a frozen SMB server does to Node.
const sandbox = serverSandbox('share-hang');
process.chdir(sandbox);

const share = path.join(sandbox, 'share');
const recordingsPath = path.join(share, 'Recordings');
fs.mkdirSync(recordingsPath, { recursive: true });
// A share that answers the helper but would block any synchronous call this process makes on it (#144).
const slowShare = path.join(sandbox, 'slow-share');
fs.mkdirSync(path.join(slowShare, 'Recordings'), { recursive: true });
process.env.PIGTV_TEST_SHARE_HANG = share;

const { replaceExport } = require('./replaceExport'); // before any server module
const load = p => require(path.join(sandbox, 'server', p));
const express = require(path.join(sandbox, 'node_modules', 'express'));
const db = load('db.mts');
const auth = load('auth.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false); // no background MP4 preparation of the recordings these tests finish
const segments = load('services/recordingSegments.mts');
let shareFs = null; // absent before #8: the proof runs this file against the old server too
try { shareFs = load('services/shareFs.mts'); } catch { /* old server */ }

// Every recording is segmented (D-48): captured into appdata, its MP4 published to the share at the end.
const fake = createFakeSegmentFfmpeg(sandbox);
const slowRecordings = path.join(slowShare, 'Recordings');
const healthy = path.join(sandbox, 'healthy', 'Recordings'); // a share that answers, to finish what a test left
fs.mkdirSync(healthy, { recursive: true });

// Any synchronous call on the share from this process blocks, as on a hung mount.
const blocked = [];
const state = {
    bypass: false, // a stand-in helper's own calls (deferringHelper) are not this process's
    hangMs: 3000, // how long a synchronous call on the share blocks; a test may shorten it
    base: null, token: null // the server the hooks below start
};
/** Real file calls on the share, from this process, for a test's own setup and checks. */
const real = (fn) => { const was = state.bypass; state.bypass = true; try { return fn(); } finally { state.bypass = was; } };
const onShare = (p) => !state.bypass && (String(p).startsWith(share) || String(p).startsWith(slowShare));
const hang = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.hangMs);
// The remux is ffmpeg, a process of its own: its writes to the share are not this process's.
const remuxed = stubNativeTools(engine);
const stubRemux = engine._nativeTools.ffmpeg;
engine._nativeTools.ffmpeg = (...a) => real(() => stubRemux(...a));
// #287: and the calls that name a second path (link, rename, copy: either end on the share blocks).
const twoPaths = new Set(['linkSync', 'renameSync', 'copyFileSync']);
for (const name of ['existsSync', 'statSync', 'statfsSync', 'mkdirSync', 'writeFileSync', 'readdirSync', 'unlinkSync', 'linkSync',
    'renameSync', 'copyFileSync', 'appendFileSync']) {
    const real = fs[name];
    fs[name] = function (p, ...rest) {
        const to = twoPaths.has(name) ? rest[0] : null;
        if (onShare(p) || (to !== null && onShare(to))) { blocked.push(`${name} ${p}${to !== null ? ` -> ${to}` : ''}`); hang(); }
        return real.call(this, p, ...rest);
    };
}

// #289: and any asynchronous call this process opens on the share (a stream, an open): each holds a libuv pool thread
// that playback needs, for as long as a hung share keeps it. Recorded (the call goes on) for a test to check.
const pooled = [];
for (const [where, name] of [[fs, 'createReadStream'], [fs, 'createWriteStream'], [fs, 'open'], [fs, 'copyFile'], [fs.promises, 'open'],
    [fs.promises, 'copyFile'], [fs.promises, 'readFile'], [fs.promises, 'writeFile']]) {
    const realCall = where[name];
    where[name] = function (p, ...rest) {
        if (onShare(p) || (name === 'copyFile' && onShare(rest[0]))) pooled.push(`${name} ${p}`);
        return realCall.call(this, p, ...rest);
    };
}

/** The longest gap between 20 ms timer ticks while `work` runs: how long the event loop was frozen. */
async function loopFreeze(work) {
    let last = Date.now();
    let worst = 0;
    const timer = setInterval(() => { const now = Date.now(); worst = Math.max(worst, now - last); last = now; }, 20);
    try { return { result: await work(), worst: () => worst }; } finally { clearInterval(timer); }
}

let server;
before(async () => {
    if (shareFs) shareFs.tuning.timeoutMs = 1500;
    await db.settings.update({ recordingsPath, minFreeSpaceGB: 0 });
    state.token = auth.generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    load('db/recordingsDb.mts').initSchema();
    const app = express();
    app.use(express.json());
    app.use('/api/status', load('routes/status.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    state.base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.close();
    shareFs?.reset();
    removeSandbox(sandbox);
});

/** The provider, the channel and a due schedule (the engine runs the segment fake; the tests drive tick() themselves). */
async function recordingSetup(title) {
    const { scheduled, recordings } = load('db/recordingsDb.mts');
    let source = (await db.sources.getAll()).find(s => s.name === 'Provider');
    if (!source) {
        source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
        load('db/sqlite.mts').getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
            VALUES (?, ?, 'pos_1', 'live', 'Fox Footy', 'Sport', 0, 1, 'ff', 'http://provider.invalid/ff.ts')`).run(`${source.id}:pos_1`, source.id);
    }
    engine.init({ ffmpegPath: fake.path, ffprobePath: 'ffprobe' });
    engine.shutdown();
    const now = Date.now();
    const s = scheduled.create({ title, description: null, source_id: source.id, channel_item_id: 'pos_1', channel_stable_id: 'ff',
        channel_name: 'Fox Footy', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    return { s, scheduled, recordings };
}

/** Whatever a test left to finish is finished on a share that answers, so the next test's queue starts empty. */
async function finishLeftovers() {
    await engine.stopAllActive(3000);
    await db.settings.update({ recordingsPath: healthy });
    shareFs.reset();
    state.bypass = true;
    try { await drainSegmentQueue(segments, load('db/recordingsDb.mts').recordings); } finally { state.bypass = false; }
    fake.reset();
    remuxed.length = 0;
    await db.settings.update({ recordingsPath });
}

/** Captured until at least one segment is written; its row. */
async function capturing(s, recordings) {
    await untilTicked(engine, () => recordings.listBySchedule(s.id)[0]?.segment_state === 'capturing', 'started');
    const rec = recordings.listBySchedule(s.id)[0];
    await untilTicked(engine, () => fs.existsSync(path.join(rec.work_dir, 'e1', 'a000000.ts')), 'a segment written');
    return rec;
}

const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 50)); } return false; };

const cleanupRow = (p) => load('db/sqlite.mts').getDb().prepare('SELECT kind, identity FROM recording_cleanup WHERE path = ?').get(p);

function completedRecording(file, title) {
    const { recordings } = load('db/recordingsDb.mts');
    real(() => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(4000)); });
    const rec = recordings.create({ scheduled_id: null, title, channel_name: 'Fox Footy', channel_logo: null, source_id: null,
        channel_item_id: null, file_path: file, started_at: Date.now() - 60000 });
    recordings.finish(rec.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 4000, duration_sec: 60, error: null });
    return rec;
}

const foxFooty = path.join(slowRecordings, 'Fox Footy');

/** A capture on the slow share, ended: its row waits for its MP4 ('finishing'); the queue is held meanwhile. */
async function captured(title) {
    db.settings._fixedForTests({ sharedIngestEnabled: false }); await db.settings.update({ recordingsPath: slowRecordings, maxConcurrentRecordings: 3, maxProviderStreams: 3 });
    const { s, scheduled, recordings } = await recordingSetup(title);
    const realQueue = segments.processQueue;
    replaceExport(segments, 'processQueue', async () => {});
    try {
        const rec = await capturing(s, recordings);
        await engine.cancelScheduled(s.id);
        await untilTicked(engine, () => recordings.getById(rec.id).segment_state === 'finishing', 'the capture ended');
        return { rec: recordings.getById(rec.id), s, scheduled, recordings };
    } finally {
        replaceExport(segments, 'processQueue', realQueue);
    }
}

/** Run the segment queue (as of `at()`) until `cond`; fails with `label` after `ms`. */
async function queueUntil(cond, label, { at = () => Date.now(), ms = 30000 } = {}) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (cond()) return;
        await segments.processQueue(at());
        await new Promise(r => setTimeout(r, 25));
    }
    assert.fail(`timed out waiting for: ${label}`);
}

const later = () => Date.now() + 16 * 60 * 1000; // past the 15-minute retry of a move

/** The files in the channel folder whose names start with the recording's own name. */
const filesOf = (rec) => real(() => (fs.existsSync(foxFooty) ? fs.readdirSync(foxFooty) : [])).filter(n => n.startsWith(rec.segment_name)).sort();

/** Finish the recording in appdata (the share's folder unplugged): its row waits to move ('moving'). */
async function leftInAppdata(rec, recordings) {
    await db.settings.update({ recordingsPath: path.join(sandbox, 'unplugged', 'Recordings') });
    try {
        await queueUntil(() => recordings.getById(rec.id).segment_state === 'moving', 'finished in appdata');
    } finally {
        await db.settings.update({ recordingsPath: slowRecordings });
    }
    const waiting = recordings.getById(rec.id);
    assert.equal(waiting.file_path, path.join(rec.work_dir, 'final.mp4'));
    return waiting;
}

/**
 * Stand-in share helpers, a fresh one per fork (as after a kill), that answer at once from this process, except for a
 * call on the slow share that `hold(op, file)` picks: held past its deadline until release(), when it completes - late,
 * after its caller has given up on it. A share that stalls mid-publish and comes back.
 */
function stallingHelpers(hold, { exitOnRelease = false } = {}) {
    const { EventEmitter } = require('node:events');
    const { run } = load('services/shareFsWorker.mts');
    const held = [];
    const dying = []; // exitOnRelease: killed while stuck in the kernel, they exit only once their held call has run
    const exit = (helper) => { helper.signalCode = 'SIGKILL'; helper.emit('exit', null, 'SIGKILL'); };
    const fork = () => {
        const helper = Object.assign(new EventEmitter(), {
            pid: 1, connected: true, exitCode: null, signalCode: null, unref() {}, channel: { ref() {}, unref() {} },
            kill() { this.connected = false; if (exitOnRelease) dying.push(this); else exit(this); },
            send(msg) {
                const { id, op, file, ...rest } = msg;
                const answer = () => {
                    let result;
                    // The helper's calls are not this process's: run with the real (unblocked) fs. Extra fields (a
                    // second path) are passed on.
                    try { result = real(() => run(op, String(file), rest)); } catch (err) {
                        if (helper.connected) helper.emit('message', { id, error: err.message, code: err.code || 'SHARE_ERROR' });
                        return;
                    }
                    if (helper.connected) helper.emit('message', { id, result }); // a killed helper sends nothing back
                };
                if (String(file).startsWith(slowShare) && hold(op, String(file))) held.push(answer); else setImmediate(answer);
            }
        });
        return helper;
    };
    return { fork, release: () => { for (const a of held.splice(0)) a(); for (const h of dying.splice(0)) exit(h); }, heldCount: () => held.length };
}

const journalOf = (id) => load('db/sqlite.mts').getDb().prepare('SELECT path, kind FROM recording_cleanup WHERE recording_id = ?').all(id);

const journal = (p, id, kind, identity) => load('db/sqlite.mts').getDb()
    .prepare('INSERT OR REPLACE INTO recording_cleanup (path, recording_id, created_at, kind, identity) VALUES (?, ?, ?, ?, ?)').run(p, id, Date.now(), kind, identity);

module.exports = {
    sandbox, share, recordingsPath, slowShare, load, express, db, auth, engine, segments, shareFs, fake,
    slowRecordings, healthy, blocked, pooled, real, onShare, remuxed, loopFreeze, state,
    recordingSetup, finishLeftovers, capturing, until, cleanupRow, completedRecording, foxFooty, captured,
    queueUntil, later, filesOf, leftInAppdata, stallingHelpers, journalOf, journal
};
