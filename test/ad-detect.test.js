const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { until } = require('./helpers/wait');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// Break detection after a recording finishes, with fakes standing in for our own look (adBreaksChild) and Comskip.
// Same sandbox as recording-prepare.test.js.
const sandbox = serverSandbox('addetect');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const adDetect = load('services/adDetect.mts');
const db = load('db.mts');
const { recordings } = load('db/recordingsDb.mts');

recordings.listAll(); // makes the tables
const dir = path.join(sandbox, 'recordings');
fs.mkdirSync(dir, { recursive: true });

const post = load('services/recordingPost.mts');
const { jobs } = load('services/recordingJobs.mts');
const owners = load('services/recordingOwners.mts');

let procs;   // every fake detector started, in order: `own` (our look) or Comskip
function fakeSpawn(cmd, args) {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.cmd = [cmd, ...args].join(' ');
    proc.args = args;
    proc.own = args.some(a => a.endsWith('adBreaksChild.mts'));
    proc.killed = false;
    proc.kill = () => { proc.killed = true; };
    const arg = (name) => (args.find(a => a.startsWith(`--${name}=`)) || '').slice(name.length + 3);
    proc.outDir = arg('output');
    // Comskip's own end: an EDL (or not) and an exit code.
    proc.exit = (edl, code = 1) => {
        if (edl !== null) fs.writeFileSync(path.join(proc.outDir, 'x.edl'), edl);
        proc.emit('close', code);
    };
    // Our look's: its verdict, or an error.
    proc.says = (verdict) => { proc.stdout.emit('data', Buffer.from(JSON.stringify(verdict))); proc.emit('close', 0); };
    proc.breaks = (why) => { proc.stderr.emit('data', Buffer.from(`${why}\n`)); proc.emit('close', 1); };
    procs.push(proc);
    return proc;
}
const started = async (n) => { await until(() => procs.length === n, `detector ${n} started`); return procs[n - 1]; };
const FOUND = { judged: true, breaks: [{ start: 1, end: 90 }] };
const NOT_JUDGED = { judged: false, why: 'no mark that goes during adverts', breaks: [] };

beforeEach(async () => {
    procs = [];
    adDetect._setForTests({ available: true, spawn: fakeSpawn });
    post.tuning.yieldEveryMs = 10;
    jobs.capturing = () => 0;
    sql(`UPDATE recordings SET ad_detect_status = 'done'`);
    await db.settings.update({ adDetectionEnabled: true });
});
function sql(text, ...args) { return load('db/sqlite.mts').getDb().prepare(text).run(...args); }

after(() => {
    adDetect._setForTests();
    removeSandbox(sandbox);
});

let n = 0;
function makeRecording() {
    const file = path.join(dir, `rec-${++n}.ts`);
    fs.writeFileSync(file, 'x'.repeat(4096));
    const row = recordings.create({ scheduled_id: 2000 + n, title: `Recording ${n}`, channel_name: 'ABC', channel_logo: null,
        source_id: 1, channel_item_id: 'x', file_path: file, started_at: Date.now() - 600e3 });
    recordings.finish(row.id, { status: 'completed', ended_at: Date.now() + n, file_size_bytes: 4096, duration_sec: 600 });
    recordings.setAdDetectStatus(row.id, 'pending');
    return row.id;
}
const status = (id) => recordings.getById(id).ad_detect_status;
const marks = (id) => recordings.getMarkers(id).map(m => [m.start_ms, m.end_ms, m.source]);

test('the time allowed scales with the recording, never below 30 minutes', () => {
    const MIN = 30 * 60 * 1000;
    assert.equal(adDetect.postTimeoutMs(0), MIN);
    assert.equal(adDetect.postTimeoutMs(3600), MIN);            // half of 1 h is exactly 30 min
    assert.equal(adDetect.postTimeoutMs(4 * 3600), 2 * 3600 * 1000);
    assert.equal(adDetect.postTimeoutMs(null), MIN);
});

test('our own look comes first: what it finds replaces every older mark, and Comskip is not run', async () => {
    const id = makeRecording();
    recordings.replaceMarkers(id, [{ startMs: 1, endMs: 2 }], 'comskip');
    const run = post.processAdDetectionQueue();
    const own = await started(1);
    assert.ok(own.own);
    assert.match(own.cmd, /^nice -n 19 /, 'at the lowest priority');
    own.says({ judged: true, breaks: [{ start: 100.5, end: 220 }] });
    await run;
    assert.equal(status(id), 'done');
    assert.deepEqual(marks(id), [[100500, 220000, 'pigtv']]);
    assert.equal(procs.length, 1);
});

test('it found none: Comskip gives a second opinion, and a Comskip that fails leaves it at none', async () => {
    for (const edl of ['5\t65\t0\n', null]) {
        const id = makeRecording();
        procs = [];
        const run = post.processAdDetectionQueue();
        (await started(1)).says({ judged: true, breaks: [] });
        (await started(2)).exit(edl);
        await run;
        assert.deepEqual([status(id), marks(id)], ['done', edl ? [[5000, 65000, 'comskip']] : []]);
    }
});

for (const [name, end] of [['has nothing to go by', p => p.says(NOT_JUDGED)], ['fails', p => p.breaks('Invalid data')]]) {
    test(`Comskip is the backup when our look ${name}`, async () => {
        const id = makeRecording();
        const run = post.processAdDetectionQueue();
        end(await started(1));
        const comskip = await started(2);
        assert.match(comskip.cmd, /^nice -n 19 comskip .*--threads=4/);
        comskip.exit('1\t2\t0\n');
        await run;
        assert.equal(status(id), 'done');
        assert.deepEqual(marks(id), [[1000, 2000, 'comskip']]);
    });
}

test('without Comskip in the image our own look still works', async () => {
    adDetect._setForTests({ available: false, spawn: fakeSpawn });
    const id = makeRecording();
    const run = post.processAdDetectionQueue();
    (await started(1)).says({ judged: true, breaks: [{ start: 1, end: 90 }] });
    await run;
    assert.equal(status(id), 'done');
});

test('a recording that starts stops a run at once, with no try spent; it begins again when nothing records', async () => {
    for (const comskip of [false, true]) {
        const id = makeRecording();
        procs = [];
        const run = post.processAdDetectionQueue();
        let running = await started(1);
        if (comskip) { running.says(NOT_JUDGED); running = await started(2); }
        jobs.capturing = () => 1;
        await run; // ends though the detector never says it has
        assert.ok(running.killed);
        assert.equal(status(id), 'pending');
        assert.equal(recordings.adDetectTries(id), 0);
        if (comskip) assert.equal(fs.existsSync(running.outDir), false, 'its folder is removed');
        const before = procs.length;
        await post.processAdDetectionQueue();
        assert.equal(procs.length, before, 'not while it records');
        jobs.capturing = () => 0;
        const again = post.processAdDetectionQueue();
        (await started(before + 1)).says(FOUND);
        await again;
        assert.equal(status(id), 'done');
    }
});

/** A run of the real worker on an ffmpeg that never ends, stopped by a recording that starts. -> how the worker ended, and ffmpeg's process id. */
async function stopReal({ killAfter, before = () => {} } = {}) {
    const media = load('services/recordingMedia.mts');
    const pidFile = path.join(sandbox, 'ffmpeg.pid'), endless = path.join(sandbox, 'endless-ffmpeg');
    fs.rmSync(pidFile, { force: true });
    fs.writeFileSync(endless, `#!/bin/sh\necho $$ > '${pidFile}.part'; mv '${pidFile}.part' '${pidFile}'\nexec sleep 600\n`, { mode: 0o755 });
    const real = media.tools.ffmpegPath;
    media.setToolPaths({ ffmpegPath: endless });
    let ended;
    adDetect._setForTests({ available: false, killAfter, spawn: (...args) => {
        const proc = require('node:child_process').spawn(...args);
        ended = new Promise(resolve => proc.on('exit', (code, signal) => resolve({ code, signal })));
        procs.push(proc);
        return proc;
    } });
    try {
        const id = makeRecording();
        const run = post.processAdDetectionQueue();
        const pid = Number(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), 'ffmpeg started'));
        before(procs[0]);
        jobs.capturing = () => 1;
        await run;
        assert.equal(status(id), 'pending');
        return { ...await ended, pid };
    } finally { media.setToolPaths({ ffmpegPath: real }); }
}

test('stopping a run: the worker ends its ffmpeg, clears it away, and only then ends itself', { skip: process.platform === 'win32' }, async () => {
    // In the container the server is process 1: an ffmpeg that outlives the worker would stay a dead entry there (24 Dec 2026).
    const { code, signal, pid } = await stopReal();
    assert.deepEqual({ code, signal }, { code: 1, signal: null }, 'it ended itself');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'no ffmpeg, not a dead one either');
});

test('a worker that does not end when told is killed, with its ffmpeg', { skip: process.platform === 'win32' }, async () => {
    const { signal, pid } = await stopReal({ killAfter: 200, before: proc => process.kill(proc.pid, 'SIGSTOP') });
    assert.equal(signal, 'SIGKILL');
    await until(() => { try { process.kill(pid, 0); return /^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return true; } }, 'ffmpeg gone');
});

test('no search starts while something of the one before still runs', { skip: process.platform !== 'linux' }, async () => {
    // As after a read stuck on the share: the worker is gone, a process of its group is not.
    const group = require('node:child_process').spawn('sh', ['-c', 'sleep 600 & exec sleep 600'], { detached: true, stdio: 'ignore' });
    try {
        adDetect._setForTests({ available: true, killAfter: 10, spawn: (...args) => Object.assign(fakeSpawn(...args), { pid: group.pid, kill: () => {} }) });
        const realKill = process.kill;
        process.kill = (pid, signal) => (pid === -group.pid ? true : realKill.call(process, pid, signal)); // stuck: no kill helps
        try {
            const id = makeRecording();
            const run = post.processAdDetectionQueue();
            await started(1);
            jobs.capturing = () => 1;
            await run;
            jobs.capturing = () => 0;
            const next = post.processAdDetectionQueue();
            await Promise.race([next, until(() => procs.length > 1, 'or a second one')]);
            assert.deepEqual([procs.length, status(id), recordings.getById(id).ad_detect_error], [1, 'pending', null]);
            // It stays: said on the recording, and once in the log.
            const warn = console.warn, said = [];
            console.warn = (text) => said.push(text);
            post.tuning.stuckAfterSec = 0;
            try { for (let k = 0; k < 3; k++) await post.processAdDetectionQueue(); makeRecording(); sql(`UPDATE recordings SET ad_detect_status = 'done' WHERE id = ?`, id); await post.processAdDetectionQueue(); } finally { console.warn = warn; post.tuning.stuckAfterSec = 60; }
            assert.match(recordings.getById(id + 1).ad_detect_error, /hangs on the recordings folder/);
            assert.deepEqual([procs.length, said.length, status(id + 1)], [1, 1, 'pending']);
        } finally { process.kill = realKill; }
        process.kill(-group.pid, 'SIGKILL');
        await until(() => !adDetect.stillEnding(), 'it is gone');
        const run = post.processAdDetectionQueue();
        (await started(2)).says(FOUND);
        await run;
    } finally { try { process.kill(-group.pid, 'SIGKILL'); } catch { /* gone */ } }
});

test('looking again without a verdict of our own never takes away what our look marked', async () => {
    const OURS = [[100000, 220000, 'pigtv']], old = [{ startMs: 100000, endMs: 220000 }];
    const again = async (source, own, edl) => {
        const id = makeRecording();
        if (source) recordings.replaceMarkers(id, old, source);
        procs = [];
        const run = post.askForBreaks(id);
        own(await started(1));
        (await started(2)).exit(edl);
        await run;
        return [status(id), marks(id), recordings.adDetectTries(id)];
    };
    const fails = p => p.breaks('Invalid data'), unjudged = p => p.says(NOT_JUDGED);
    assert.deepEqual(await again('pigtv', fails, ''), ['failed', OURS, 1], 'tried again later');
    assert.deepEqual(await again('pigtv', fails, '5\t65\t0\n'), ['failed', OURS, 1]);
    assert.deepEqual(await again('pigtv', unjudged, ''), ['failed', OURS, post.MAX_TRIES], 'looking again would say the same');
    assert.deepEqual(await again('comskip', unjudged, ''), ['done', [], 0], 'its own, taken back by itself');
    assert.deepEqual(await again('comskip', fails, ''), ['failed', [[100000, 220000, 'comskip']], 1]);
    assert.deepEqual(await again(null, fails, ''), ['failed', [], 1], 'not "none": nobody could tell');
    assert.deepEqual(await again(null, unjudged, ''), ['done', [], 0]);
    assert.deepEqual(await again('pigtv', p => p.says({ judged: true, breaks: [] }), ''), ['done', [], 0], 'a verdict of our own does');
});

test('a recording deleted while it is looked at: the run stops and marks nothing', async () => {
    const id = makeRecording();
    const run = post.processAdDetectionQueue();
    const own = await started(1);
    owners.retire(id);
    await run;
    assert.ok(own.killed);
    assert.deepEqual(marks(id), []);
});

test('a failed run is tried again after 15 minutes, then after 2 hours, then no more; asking for it starts afresh', async () => {
    const id = makeRecording();
    const fail = async () => {
        procs = [];
        const run = post.processAdDetectionQueue();
        (await started(1)).breaks('x');
        (await started(2)).exit(null);
        await run;
        assert.equal(status(id), 'failed');
    };
    const due = (min) => recordings.findPendingAdDetection(Date.now() + min * 60e3).some(r => r.id === id);
    const now = () => sql('UPDATE ad_detect_tries SET retry_at = 0 WHERE recording_id = ?', id);
    await fail();
    assert.deepEqual([due(14), due(16)], [false, true]);
    now(); await fail();
    assert.deepEqual([due(119), due(121)], [false, true]);
    now(); await fail();
    assert.equal(due(1e6), false, 'three tries in all');
    procs = [];
    const run = post.askForBreaks(id);
    (await started(1)).says(FOUND);
    await run;
    assert.equal(status(id), 'done');
});

test('a failure from before this build is tried again, and so is a file that was missing', async () => {
    const old = makeRecording();
    recordings.setAdDetectStatus(old, 'failed', 'Timed out after 105 minutes');
    const run = post.processAdDetectionQueue();
    (await started(1)).says(FOUND);
    await run;
    assert.equal(status(old), 'done');

    const gone = makeRecording(); // or on a share that is away for a moment
    const { file_path: file } = recordings.getById(gone);
    fs.renameSync(file, `${file}-away`);
    await post.processAdDetectionQueue();
    assert.equal(status(gone), 'failed');
    fs.renameSync(`${file}-away`, file);
    procs = [];
    sql('UPDATE ad_detect_tries SET retry_at = 0 WHERE recording_id = ?', gone);
    const again = post.processAdDetectionQueue();
    (await started(1)).says(FOUND);
    await again;
    assert.equal(status(gone), 'done');
});

test('a database error does not leave the recording "running"', async () => {
    const id = makeRecording();
    const { getDb } = load('db/sqlite.mts');
    getDb().exec(`CREATE TRIGGER no_marks BEFORE INSERT ON recording_markers BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    try {
        const run = post.processAdDetectionQueue();
        (await started(1)).says(FOUND);
        await run;
    } finally { getDb().exec('DROP TRIGGER no_marks'); }
    assert.equal(status(id), 'failed');
    assert.equal(recordings.findPendingAdDetection().some(r => r.id === id), false, 'not at once');
    assert.equal(recordings.findPendingAdDetection(Date.now() + 16 * 60e3).some(r => r.id === id), true);
});

test('new recordings go before one that is tried again, and the one asked for before all', async () => {
    const failed = makeRecording(), first = makeRecording(), second = makeRecording();
    recordings.setAdDetectStatus(failed, 'failed', 'x');
    assert.deepEqual(recordings.findPendingAdDetection().map(r => r.id), [first, second, failed]);
    const run = post.askForBreaks(second);
    (await started(1)).says(FOUND);
    await run;
    assert.equal(status(second), 'done');
    assert.equal(status(first), 'pending');
});

test('with detection off only what was asked for is looked at, also after giving way to a recording', async () => {
    await db.settings.update({ adDetectionEnabled: false });
    const other = makeRecording(), id = makeRecording();
    await post.processAdDetectionQueue();
    assert.equal(procs.length, 0);
    const run = post.askForBreaks(id);
    await started(1);
    jobs.capturing = () => 1;
    await run;
    jobs.capturing = () => 0;
    const again = post.processAdDetectionQueue(); // the next tick
    (await started(2)).says(FOUND);
    await again;
    assert.deepEqual([status(id), status(other)], ['done', 'pending']);
    await post.processAdDetectionQueue();
    assert.equal(procs.length, 2);
});

test('a run the server never survives is not started for ever', async () => {
    const twice = makeRecording(), spent = makeRecording();
    for (const [id, tries] of [[twice, 2], [spent, 3]]) { recordings.setAdDetectStatus(id, 'running'); recordings.setAdDetectTries(id, tries); }
    await load('services/recordingEngine.mts')._reconcileOnStartup();
    assert.deepEqual([status(twice), status(spent)], ['pending', 'failed']);
});

// #322: `comskipIniPath` (an override of the bundled Comskip tuning, with no control anywhere) is retired: a stored
// path is never handed to Comskip.
test('a stored Comskip tuning path is not used: detection runs with the bundled tuning', async () => {
    const custom = path.join(sandbox, 'custom-comskip.ini');
    fs.writeFileSync(custom, '[x]\n');
    sql('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', 'comskipIniPath', JSON.stringify(custom));
    await db.settings.update({ adDetectionEnabled: true }); // a write: the next read sees the stored path
    makeRecording();
    const run = post.processAdDetectionQueue();
    (await started(1)).says(NOT_JUDGED);
    const comskip = await started(2);
    assert.equal(comskip.args.includes(`--ini=${custom}`), false);
    comskip.exit('');
    await run;
});
