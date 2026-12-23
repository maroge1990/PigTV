const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const replaceExports = (mod, fakes) => { for (const [name, value] of Object.entries(fakes)) replaceExport(mod, name, value); };
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue, until: untilWith } = require('./helpers/fakeSegmentFfmpeg');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #587: with `noHandles` set, every program gets Node's answer to EMFILE: a process with no pipes, its 'error' in the next tick.
const childProcess = require('node:child_process');
const realSpawn = childProcess.spawn;
let noHandles = false;
childProcess.spawn = (...args) => {
    if (!noHandles) return realSpawn(...args);
    const proc = new (require('node:events').EventEmitter)();
    process.nextTick(() => proc.emit('error', new Error('spawn EMFILE')));
    return proc;
};

// 0177 (multi-provider P7): recordings choose a provider with a free connection, move to the next provider when ffmpeg
// cannot start on one, and continue when their provider dies (or stalls) mid-recording. #271 (D-48): every recording is
// segmented, so a move is a new epoch of the same recording (one row, one work folder), never a part 2. The real engine,
// coordinator and routing in a sandboxed database; ffmpeg is the shared fake (test/helpers/fakeSegmentFfmpeg.js),
// which behaves per stream URL. What one recording's ends do with one provider, and the #284 pace of starts on a route
// whose providers all refuse, are in recording-segments.test.js.
const sandbox = serverSandbox('rec-failover');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const transcodeSession = load('services/transcodeSession.mts');
const coordinator = load('services/streamCoordinator.mts');
const engine = load('services/recordingEngine.mts');
// 0193: background preparation of earlier tests' recordings would run ffmpeg too (recording-prepare.test.js).
engine._setPrepareQueue(false);
const routing = load('services/providerRouting.mts');
const segments = load('services/recordingSegments.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const tuning = engine._failoverTuning;
const TUNING = { ...tuning };
const move = load('services/recordingMove.mts'); // #558: tries a copy before the recording goes there
const MOVE = { ...move.tuning };
const { fastReadTuning } = load('services/recordingCapture.mts'), FAST = { ...fastReadTuning };
// The fake writes 4 s of media every 60 ms: not taken for a file here.
const slowly = () => { fastReadTuning.minMediaSec = 1e9; };
Object.assign(MOVE, { steadyMs: 300, lookMs: 30, everyMs: 0 });
const onlyTheCopyIsGood = async (pieces) => (pieces[0].includes('/trial/') ? null : 'no picture'); // the recording's own stream is black
Object.assign(move.tuning, MOVE);
move.checks.lacks = onlyTheCopyIsGood;

// ---- fake ffmpeg: what each stream URL does (the helper's header has the kinds) ----------------------
// ok (default) writes segments; on "q" (a stop) exits with a provider-looking error, so a requested stop taken
// for a provider failure would show. refuses: an HTTP 502 at once. dies: reset by peer after 400 ms. stall: one
// segment, then nothing.
const fake = createFakeSegmentFfmpeg(sandbox);
const FFMPEG = fake.path;
const { setBehaviour } = fake;
const isTrial = a => path.basename(path.dirname(a[a.length - 1])) === 'trial'; // #558: a copy tried beside a recording
const captures = () => fake.captures().filter(a => !isTrial(a)), trials = () => fake.captures().filter(isTrial).map(a => a[a.indexOf('-i') + 1]);
const remuxed = stubNativeTools(engine); // the remux and the preparation checks are stood in for
const inputs = () => captures().map(a => a[a.indexOf('-i') + 1]);

// ---- logs: kept, so no line this feature writes may carry a URL -------------------
const logLines = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const k of ['log', 'warn', 'error']) console[k] = (...a) => { logLines.push(a.join(' ')); if (process.env.DEBUG_REC_FAILOVER) realConsole[k](...a); };

let A, B, C;
const url = {
    A: (n) => `http://strong.invalid/live/u/p/${n}.ts`,
    B: (n) => `http://trex.invalid/live/u/p/${n}.ts`,
    C: (n) => `http://dream.invalid/live/u/p/${n}.ts`
};

before(async () => {
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://strong.invalid/get.php?username=u&password=p' });
    B = await db.sources.create({ type: 'xtream', name: 'Trex', url: 'http://trex.invalid', username: 'u', password: 'p', role: 'backup', priority: 1 });
    C = await db.sources.create({ type: 'm3u', name: 'Dream4K', url: 'http://dream.invalid/list.m3u', role: 'backup', priority: 2 });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_1', 'live', 'Fox Sports 505', 'Sport', 0, 1, 's101', ?)`).run(`${A.id}:pos_1`, A.id, url.A(101));
    d.prepare('INSERT INTO backup_channels (source_id, stream_id, name, url_data) VALUES (?, ?, ?, ?)').run(B.id, '5001', 'Trex 5001', null);
    d.prepare('INSERT INTO backup_channels (source_id, stream_id, name, url_data) VALUES (?, ?, ?, ?)').run(C.id, '7001', 'Dream 7001', url.C(7001));
    const link = d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
                            VALUES (?, 's101', ?, ?, 'exact', 'auto', 1, 100, ?)`);
    link.run(A.id, B.id, '5001', Date.now());
    link.run(A.id, C.id, '7001', Date.now());

    fs.mkdirSync(path.join(sandbox, 'recordings'), { recursive: true });
    await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0 });
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: path.join(sandbox, 'no-ffprobe') });
    engine.shutdown(); // the test drives tick() itself
});

afterEach(async () => {
    await db.settings.update({ minFreeSpaceGB: 0 }); // first: the MP4 of a recording stopped for low space must be able to move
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
    Object.assign(fastReadTuning, FAST);
    Object.assign(move.tuning, MOVE);
    move.checks.lacks = onlyTheCopyIsGood;
    db.settings._fixedForTests({ sharedIngestEnabled: true });
    fake.reset();
    remuxed.length = 0;
    for (const src of [B, C]) await db.sources.update(src.id, { enabled: true });
});

after(() => {
    Object.assign(console, realConsole);
    for (const [, f] of segments._followers) { try { f.proc?.kill?.('SIGKILL'); } catch { /* gone */ } }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

let n = 0;
function due({ windowMs = 60000 } = {}) {
    const now = Date.now();
    return scheduled.create({ title: `Match ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's101',
        channel_name: 'Fox Sports 505', channel_logo: null, program_start: now - 1000, program_end: now + windowMs,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
}
async function viewerOn(providerId) {
    const s = await transcodeSession.createSession(`http://elsewhere.invalid/live/${Math.random()}.ts`, { owner: `device:${providerId}`, live: true, providerId });
    s.lastAccess = Date.now();
    return s;
}
const until = (cond, label, ms) => untilWith(engine, cond, label, ms);
/** Poll without ticking (a tick would start the next capture itself, or wait on a held start). */
async function settle(cond, label, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await cond()) return; await sleep(40); }
    assert.fail(`timed out waiting for: ${label}`);
}
const rowsOf = (id) => recordings.listBySchedule(id);
const activeFor = (id) => engine.listActive().some(r => r.id === id);
/** The capture of epoch `n` of `rec` writes into its own folder of the recording's work folder. */
const epochOut = (rec, n) => path.join(rec.work_dir, `e${n}`, 'archive.m3u8');
const lastOut = (args) => args[args.length - 1];
const noUrl = (text, label) => {
    assert.ok(!String(text).includes('://'), `${label}: carries a URL: ${text}`);
    assert.ok(!/\.invalid|\/u\/p\//.test(String(text)), `${label}: leaks a stream address: ${text}`);
};

// ------------------------------------------------------------------ choosing --

test('#587: with no file handles left a capture does not start, the server goes on, and the recording starts once there are some', async () => {
    const uncaught = [], onUncaught = (err) => { uncaught.push(err.message); };
    process.on('uncaughtException', onUncaught);
    try {
        const s = due();
        noHandles = true;
        await engine.tick();
        await sleep(50);
        assert.deepEqual(uncaught, [], 'at its start');
        assert.equal(activeFor(s.id), false, 'nothing is held as if it recorded');
        await engine.tick();
        await sleep(50);
        assert.deepEqual(uncaught, [], 'as it goes on');
        assert.equal(coordinator._leases.size, 0, 'no connection is kept for it');
        noHandles = false;
        await until(() => activeFor(s.id) && fs.existsSync(rowsOf(s.id)[0]?.work_dir ?? ''), 'it records');
        assert.equal(rowsOf(s.id).length, 1, 'the same recording');
        const [rec] = rowsOf(s.id);
        await until(() => segments.archiveSegmentCount(rec.work_dir) > 0, 'its first segment');
        noHandles = true;
        await segments.ensureView(rec); // its watch copy
        await sleep(50);
        assert.deepEqual(uncaught, [], 'the watch copy');
        const [follower] = segments._followers.values();
        for (let i = 0; i < 4; i++) { follower.retryAt = 0; await segments.ensureView(rec); }
        assert.ok(follower.retryAt > Date.now() + 5000, 'tried again after a while');
        noHandles = false;
        await segments.ensureView(rec);
        assert.equal(follower.proc, null, 'not before');
        follower.retryAt = 0;
        await segments.ensureView(rec);
        assert.ok(follower.proc, 'and it can be watched, however often that was');
    } finally { noHandles = false; process.off('uncaughtException', onUncaught); }
});

test('primary busy with a viewer, backup free: records on the backup, nobody is asked', async () => {
    await viewerOn(A.id);
    const s = due();
    await until(() => scheduled.getById(s.id).status === 'recording' && captures().length === 1, 'recording');
    assert.deepEqual(inputs(), [url.B(5001)]);
    const [rec] = rowsOf(s.id);
    assert.equal(rec.provider_id, B.id);
    assert.equal(rec.part, 1);
    assert.equal(coordinator._prompts.has(s.id), false, 'no prompt');
    assert.deepEqual(engine.listActive().filter(r => r.id === s.id).map(r => r.providerId), [B.id], 'it holds the backup\'s connection');
    assert.equal(coordinator.activeStreams().length, 1, 'the viewer on the primary is left alone');
});

test('every provider busy: the prompt is put on the first candidate, as before', async () => {
    for (const p of [A, B, C]) await viewerOn(p.id);
    const s = due();
    await engine.tick();
    assert.equal(scheduled.getById(s.id).status, 'waiting');
    assert.equal(coordinator._prompts.get(s.id).providerId, A.id);
    assert.deepEqual(captures(), [], 'nothing started');
});

test('no warning ahead of a recording when a provider has a free connection for it', async () => {
    await viewerOn(A.id);
    const now = Date.now();
    const s = scheduled.create({ title: 'Later', description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's101',
        channel_name: 'Fox Sports 505', channel_logo: null, program_start: now + 60000, program_end: now + 120000,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    await engine.tick();
    assert.equal(coordinator._prompts.has(s.id), false);
    await viewerOn(B.id);
    await viewerOn(C.id);
    await engine.tick();
    assert.equal(coordinator._prompts.get(s.id)?.providerId, A.id, 'every provider busy: announced on the first');
});

// ------------------------------------------------------------ start failover --
// Every provider refusing (one immediate try each, then one per tick, failed at the cap) is recording-segments.test.js's
// "#284: every provider of a multi-provider route refuses at the start".

test('502 on the primary as it starts: the backup takes over the same recording, which carries on there to its end', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'refuses');
    const s = due({ windowMs: 3000 });
    await until(() => captures().length === 2 && engine.listActive().some(r => r.id === s.id && r.providerId === B.id), 'on the backup');
    assert.deepEqual(inputs(), [url.A(101), url.B(5001)]);
    const rows = rowsOf(s.id);
    assert.equal(rows.length, 1, 'one recording, not a failed stub plus the real one');
    const [rec] = rows;
    assert.equal(rec.provider_id, B.id);
    assert.equal(rec.status, 'recording');
    assert.equal(rec.segment_state, 'capturing');
    assert.equal(scheduled.getById(s.id).status, 'recording');
    assert.ok(routing.isQuarantined(A.id, 's101'), 'the primary is skipped for this channel for a while');
    assert.ok(!routing.isQuarantined(B.id, 's101'), 'the backup is not');
    assert.equal(lastOut(captures()[1]), epochOut(rec, 2), 'a new epoch of the same recording');
    await until(() => segments.captureBytes(path.dirname(epochOut(rec, 2))) > 3000, 'the backup writes');
    await until(() => scheduled.getById(s.id).status === 'completed', 'the stop time', 8000);
    assert.equal(captures().length, 2, 'it stayed on the backup to the end');
    await until(() => recordings.getById(rec.id).status === 'completed', 'its MP4', 10000);
    assert.equal(rowsOf(s.id).length, 1);
    assert.equal(recordings.getById(rec.id).provider_id, B.id);
});

// ------------------------------------------------------------ continuation --
// A provider dying mid-recording with a backup (one row, a second epoch on the backup, the gap noted, completed) is
// recording-segments.test.js's "provider dies mid-recording with a backup".

// 0177: an old part-based recording (before D-48) is two rows and two files: each is still listed and deleted on its own.
test('an old two-part recording lists each part with its provider\'s name; deleting one part deletes only that part', async () => {
    const now = Date.now();
    const s = scheduled.create({ title: 'Old match', description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's101',
        channel_name: 'Fox Sports 505', channel_logo: null, program_start: now - 7200e3, program_end: now - 3600e3,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now - 7300e3 });
    const dir = path.join(sandbox, 'recordings', 'Fox Sports 505');
    fs.mkdirSync(dir, { recursive: true });
    const part = (n, provider, name, error) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, Buffer.alloc(3000));
        const r = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: s.channel_name, channel_logo: null,
            source_id: A.id, channel_item_id: 'pos_1', file_path: file, started_at: now - 7200e3, provider_id: provider.id, part: n });
        recordings.finish(r.id, { status: 'completed', ended_at: now - 3600e3, file_size_bytes: 3000, duration_sec: 1800, error });
        recordings.markPartial(r.id, 0);
        return recordings.getById(r.id);
    };
    const one = part(1, A, 'Old match - 2026-10-01 19-30.ts', 'Stopped early: Strong8K lost the stream; the recording continues in part 2.');
    const two = part(2, B, 'Old match - 2026-10-01 19-30 (part 2).ts', null);
    scheduled.setStatus(s.id, 'completed', { recording_id: two.id });

    const listed = engine.listRecordings().filter(r => r.scheduled_id === s.id).sort((a, b) => a.part - b.part);
    assert.deepEqual(listed.map(r => [r.part, r.provider_id, r.provider_name]), [[1, A.id, 'Strong8K'], [2, B.id, 'Trex']]);
    for (const r of listed) noUrl(JSON.stringify(r), 'list item');

    await engine.deleteRecording(two.id);
    assert.ok(fs.existsSync(one.file_path), 'part 1 kept');
    assert.ok(!fs.existsSync(two.file_path), 'part 2 gone');
    assert.deepEqual(rowsOf(s.id).map(r => r.id), [one.id]);
});

test('a stalled recording (no new segments) continues in the same recording on the next provider', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 300;
    tuning.stallCheckMs = 75; // sampled well inside the limit (0576 review L6)
    setBehaviour(url.A(101), 'stall');
    const s = due();
    await until(() => captures().length === 2 && engine.listActive().some(r => r.id === s.id && r.providerId === B.id), 'continued on Trex', 10000);
    const rows = rowsOf(s.id);
    assert.equal(rows.length, 1, 'one recording');
    const [rec] = rows;
    assert.equal(rec.provider_id, B.id);
    assert.equal(rec.segment_state, 'capturing');
    assert.equal(scheduled.getById(s.id).status, 'recording');
    assert.equal(lastOut(captures()[1]), epochOut(rec, 2), 'a new epoch of the same recording');
    assert.match(rec.error, /^Gaps: 1, \d+ s in all \(the last: the provider dropped out\)\.$/);
    assert.ok(logLines.some(l => /no data for \d+s from Strong8K/.test(l)), 'the stall is logged with the provider\'s name');
    assert.ok(routing.isQuarantined(A.id, 's101'), 'the stalled provider is skipped for this channel');
    // #304: only a single-provider stall stays out of the breaker; a failover still counts toward it.
    assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 1, 'the failover counts toward its breaker');
});

// #304 (Opus M1): with any backup source configured, a channel with no link to one got a multi route of one candidate,
// so its stall counted toward its provider's breaker: stalls on two such channels showed it down and sent the notice.
test('#304: a stall on a channel with no backup link (backups configured) stays out of its provider\'s breaker', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 400;
    tuning.stallCheckMs = 100;
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_2', 'live', 'Local News', 'News', 0, 2, 's102', ?)`).run(`${A.id}:pos_2`, A.id, url.A(102));
    try {
        setBehaviour(url.A(102), 'stall');
        const now = Date.now();
        const s = scheduled.create({ title: `News ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 's102',
            channel_name: 'Local News', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
            pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
        const stalls = () => logLines.filter(l => l.includes(`#${rowsOf(s.id)[0]?.id} ended early (no data`)).length;
        await until(() => stalls() >= 2, 'stalled twice', 20000);
        assert.deepEqual([...new Set(inputs())], [url.A(102)], 'only its own provider');
        assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 0, 'nothing counted toward its breaker');
        assert.equal(routing.providerState(A.id), 'up');
        await engine.cancelScheduled(s.id);
    } finally {
        d.prepare("DELETE FROM playlist_items WHERE source_id = ? AND item_id = 'pos_2'").run(A.id);
    }
});

// 0595 (Codex sign-off of 0588): the one-provider exemption is for a stall only; a refused connection on such a channel
// is a real failed connection and still counts toward its provider's breaker (Mark, 14 Nov).
test('#304: a refused connection on a channel with no backup link (backups configured) still counts toward its breaker', async () => {
    tuning.endGraceMs = 0;
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_2', 'live', 'Local News', 'News', 0, 2, 's102', ?)`).run(`${A.id}:pos_2`, A.id, url.A(102));
    try {
        setBehaviour(url.A(102), 'refuses');
        const now = Date.now();
        const s = scheduled.create({ title: `News ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 's102',
            channel_name: 'Local News', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
            pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
        await engine.tick();
        await settle(() => captures().length >= 1 && !activeFor(s.id), 'refused');
        assert.deepEqual([...new Set(inputs())], [url.A(102)], 'only its own provider');
        assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 1, 'the refused connection counts');
        await engine.cancelScheduled(s.id);
    } finally {
        d.prepare("DELETE FROM playlist_items WHERE source_id = ? AND item_id = 'pos_2'").run(A.id);
    }
});

test('#304: a linked channel whose backups are held back right now still counts its stall (a real multi route)', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 400;
    tuning.stallCheckMs = 100;
    routing.quarantine(B.id, '5001');
    routing.quarantine(C.id, '7001');
    setBehaviour(url.A(101), 'stall');
    const s = due();
    await until(() => logLines.some(l => l.includes(`#${rowsOf(s.id)[0]?.id} ended early (no data`)), 'stalled', 20000);
    assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 1, 'the stall counts toward its breaker');
    await engine.cancelScheduled(s.id);
});

// #302: the gap note counted from the stalled part's exit, but a stall is noticed stallMs after the last growth (and a
// shared feed may spend its reconnect first): that silent time was inside the part and never counted (rig: "Gaps: 3,
// 19 s" where ~98 s was missing). The gap now runs from the part's last growth, or its start when it never grew.
const gapTotal = (rec) => { const m = /^Gaps: (\d+), (\d+) s in all/.exec(rec.error || ''); return m ? { count: Number(m[1]), total: Number(m[2]) } : null; };
const firstSegmentAt = (rec, n) => fs.statSync(path.join(rec.work_dir, `e${n}`, 'a000000.ts')).mtimeMs;

test('#302: a stalled part\'s gap is counted from its last growth, not from when the stall ended it', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 2500;
    tuning.stallCheckMs = 100;
    setBehaviour(url.A(101), 'stall');
    const s = due();
    await until(() => captures().length === 2 && activeFor(s.id), 'continued on Trex', 15000);
    const [rec] = rowsOf(s.id);
    await until(() => fs.existsSync(path.join(rec.work_dir, 'e2', 'a000000.ts')), 'the backup writes');
    const missingS = (firstSegmentAt(rec, 2) - firstSegmentAt(rec, 1)) / 1000; // e1 wrote one segment, then nothing
    const gap = gapTotal(recordings.getById(rec.id));
    assert.equal(gap.count, 1);
    assert.ok(missingS >= 2.5, `the stall took its time (${missingS} s)`);
    assert.ok(Math.abs(gap.total - missingS) <= 1.5, `the note says ${gap.total} s; ${missingS.toFixed(1)} s were missing`);
});

test('#302: a chain of parts, one that never grew among them, adds up to the time really missing (nothing twice, nothing dropped)', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 1500;
    tuning.stallCheckMs = 100;
    setBehaviour(url.A(101), 'stall');   // one segment, then silence
    setBehaviour(url.B(5001), 'silent'); // nothing at all: its gap runs from its start
    const s = due();
    await until(() => captures().length === 3 && activeFor(s.id), 'continued on Dream4K', 20000);
    assert.deepEqual(inputs(), [url.A(101), url.B(5001), url.C(7001)]);
    const [rec] = rowsOf(s.id);
    await until(() => fs.existsSync(path.join(rec.work_dir, 'e3', 'a000000.ts')), 'Dream4K writes');
    const missingS = (firstSegmentAt(rec, 3) - firstSegmentAt(rec, 1)) / 1000;
    const gap = gapTotal(recordings.getById(rec.id));
    // #302 (Opus L3): one outage, one gap: the part that never grew adds to the total without counting another.
    assert.equal(gap.count, 1, 'one gap for the one outage, not one per try');
    assert.ok(missingS >= 3, `two stalls took their time (${missingS} s)`);
    assert.ok(Math.abs(gap.total - missingS) <= 1.5, `the note says ${gap.total} s; ${missingS.toFixed(1)} s were missing`);
});

// #302 (Codex round 1): the gap was noted before the next part's feed was awaited, and a shared ingest's subscribe can
// spend ~10 s timing out; the next part's own gap starts at its spawn, so that wait fell between the two gaps.
test('#302: the time spent waiting for a shared feed before the next part is counted in the gap', async () => {
    tuning.endGraceMs = 0;
    tuning.stallMs = 1500;
    tuning.stallCheckMs = 100;
    setBehaviour(url.A(101), 'stall');
    const ingest = load('services/ingest.mts');
    const real = { enabled: ingest.enabled, subscribe: ingest.subscribe };
    try {
        const s = due();
        await until(() => captures().length === 1 && activeFor(s.id), 'recording on Strong8K');
        // From here the shared ingest is on, and its subscribe waits 3 s and then fails (a timed-out connection): the
        // part goes on without it, on its own connection, as feedFor's refusal path does.
        replaceExport(ingest, 'enabled', () => true);
        replaceExport(ingest, 'subscribe', async () => { await sleep(3000); throw new Error('timed out waiting for the stream'); });
        await until(() => captures().length === 2 && activeFor(s.id), 'continued on Trex', 15000);
        const [rec] = rowsOf(s.id);
        await until(() => fs.existsSync(path.join(rec.work_dir, 'e2', 'a000000.ts')), 'the backup writes');
        const missingS = (firstSegmentAt(rec, 2) - firstSegmentAt(rec, 1)) / 1000;
        const gap = gapTotal(recordings.getById(rec.id));
        assert.equal(gap.count, 1);
        assert.ok(missingS >= 4.5, `the stall and the wait took their time (${missingS} s)`);
        assert.ok(Math.abs(gap.total - missingS) <= 1.5, `the note says ${gap.total} s; ${missingS.toFixed(1)} s were missing`);
    } finally {
        replaceExports(ingest, real);
    }
});

test('#274: a failover leaves one watchdog, the new part\'s; a stop leaves none', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    const s = due();
    await until(() => captures().length === 2 && engine.listActive().some(r => r.id === s.id && r.providerId === B.id), 'continued on Trex', 10000);
    assert.equal(engine._stallWatchCount(), 1, 'the dead part\'s watchdog went with it');
    await engine.stopAllActive(3000);
    assert.equal(engine._stallWatchCount(), 0);
});

test('a recording whose provider died, with no other free, waits (no prompt, no connection held), then continues when one frees up', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    const s = due();
    const onB = await viewerOn(B.id);
    const onC = await viewerOn(C.id);
    await engine.tick();
    await settle(() => rowsOf(s.id).length === 1 && !activeFor(s.id), 'its capture ended');
    await viewerOn(A.id); // #558: else the one that died is tried again
    await engine.tick();
    assert.equal(captures().length, 1, 'nothing started: no provider is free');
    const [rec] = rowsOf(s.id);
    assert.equal(rowsOf(s.id).length, 1);
    assert.equal(rec.status, 'recording');
    assert.equal(rec.segment_state, 'capturing', 'the recording is not ended');
    assert.equal(scheduled.getById(s.id).status, 'recording');
    assert.equal(coordinator._prompts.has(s.id), false, 'a continuation never asks');
    assert.ok(!activeFor(s.id), 'it holds no connection while it waits');
    await transcodeSession.removeSession(onC.id);
    await until(() => captures().length === 2, 'continued once Dream4K is free');
    assert.equal(inputs()[1], url.C(7001));
    assert.equal(lastOut(captures()[1]), epochOut(rec, 2), 'in the same recording');
    assert.equal(rowsOf(s.id).length, 1);
    assert.equal(recordings.getById(rec.id).provider_id, C.id);
    void onB;
});

test('stop, a viewer taking the stream, and low disk space never start a continuation', async () => {
    tuning.endGraceMs = 0;
    // "ok" answers a stop with a provider-looking error: only a requested stop is ignored.
    const a = due();
    await until(() => scheduled.getById(a.id).status === 'recording' && captures().length === 1, 'a records');
    await sleep(100);
    await engine.cancelScheduled(a.id);
    assert.equal(scheduled.getById(a.id).status, 'cancelled');
    assert.equal(rowsOf(a.id).length, 1);
    assert.notEqual(rowsOf(a.id)[0].segment_state, 'capturing', 'its capture is over');

    const b = due();
    await until(() => scheduled.getById(b.id).status === 'recording' && captures().length === 2, 'b records');
    await sleep(100);
    assert.equal(await engine.stopForViewer(b.id), true);
    assert.equal(scheduled.getById(b.id).status, 'completed');
    assert.equal(scheduled.getById(b.id).error, 'Stopped early: the provider stream was needed for live viewing.');
    assert.ok(!activeFor(b.id), 'the connection is the viewer\'s');
    await engine.tick();
    assert.equal(rowsOf(b.id).length, 1);
    assert.notEqual(rowsOf(b.id)[0].segment_state, 'capturing', 'its capture is over: what it recorded is kept');
    assert.equal(rowsOf(b.id)[0].is_partial, 1);

    const c = due();
    await until(() => scheduled.getById(c.id).status === 'recording' && captures().length === 3, 'c records');
    await sleep(100);
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    const notify = load('services/notify.mts');
    const realNotice = notify.recordingsStoppedLowDisk;
    const notices = [];
    replaceExport(notify, 'recordingsStoppedLowDisk', (...args) => { notices.push(args); });
    try { await engine.tick(); } finally { replaceExport(notify, 'recordingsStoppedLowDisk', realNotice); }
    assert.equal(notices.length, 1, 'one notice for the pass');
    assert.equal(notices[0][0], 1, 'with the number of recordings stopped');
    assert.ok(Number.isFinite(notices[0][1]), 'and the free space');
    // Segmented (R3): appdata is what fills; the recording ends with what it has, as a completed recording.
    assert.equal(scheduled.getById(c.id).status, 'completed');
    assert.match(scheduled.getById(c.id).error, /^Stopped early: free space in appdata ran low \(\d+\.\d GB free\)$/);
    assert.ok(!activeFor(c.id));
    await engine.tick();
    assert.equal(rowsOf(c.id).length, 1);
    assert.notEqual(rowsOf(c.id)[0].segment_state, 'capturing', 'its capture is over');
    assert.notEqual(rowsOf(c.id)[0].status, 'failed', 'what it recorded is kept');
    assert.equal(captures().length, 3, 'nothing restarted');
    assert.ok(!routing.isQuarantined(A.id, 's101'), 'and nothing was held against the provider');
});

// Failure tests, d1_low_at_start (high): a recording due while appdata was low failed at its first check, for good.
test('a recording due while appdata has too little room waits, asks no viewer, and starts once there is room', async () => {
    const notify = load('services/notify.mts');
    const realWait = notify.recordingWaitsForDisk;
    const told = [];
    replaceExport(notify, 'recordingWaitsForDisk', (...a) => { told.push(a); });
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    for (const src of [A, B, C]) await viewerOn(src.id);
    const s = due();
    try {
        for (let i = 0; i < 3; i++) await engine.tick();
        assert.equal(scheduled.getById(s.id).status, 'waiting');
        assert.equal(scheduled.getById(s.id).error, 'Appdata has less than 1000000000 GB free.');
        assert.equal(told.length, 1, 'told once, not every tick');
        assert.equal(rowsOf(s.id).length, 0);
        assert.equal(coordinator._prompts.has(s.id), false, 'no viewer is asked to stop');
        assert.equal(coordinator.activeStreams().length, 3);
        for (const v of transcodeSession.getAllSessions()) await transcodeSession.removeSession(v.id);
        await db.settings.update({ minFreeSpaceGB: 0 });
        await until(() => activeFor(s.id), 'it starts');
        assert.equal(scheduled.getById(s.id).error, null);
    } finally { replaceExport(notify, 'recordingWaitsForDisk', realWait); }
});

test('a recording that never had room in appdata has failed when its time is over, and says why', async () => {
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    const s = due({ windowMs: 600 });
    await engine.tick();
    assert.equal(scheduled.getById(s.id).status, 'waiting');
    await until(() => scheduled.getById(s.id).status === 'failed', 'failed', 5000);
    assert.equal(scheduled.getById(s.id).error, 'Not recorded. Appdata has less than 1000000000 GB free.');
});

// Codex round 3 (medium): a viewer asked before the disk ran low stayed asked, and a restart after the window said "missed".
test('a viewer already asked is asked no more once a recording waits for appdata, and a restart after its time says why it failed', async () => {
    for (const src of [A, B, C]) await viewerOn(src.id);
    const s = due({ windowMs: 1200 });
    await engine.tick();
    assert.equal(coordinator.pendingPrompt({})?.scheduleId, s.id, 'a viewer is asked');
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    await engine.tick();
    assert.match(scheduled.getById(s.id).error, /^Appdata has less than/);
    assert.equal(coordinator.pendingPrompt({}), null, 'and no more');
    await sleep(1300);
    engine._reconcileOnStartup();
    assert.equal(scheduled.getById(s.id).status, 'failed');
    assert.match(scheduled.getById(s.id).error, /^Not recorded\. Appdata has less than/);
});

// Codex round 4 (high): withdrawing the prompt forgot that the viewer had chosen Keep watching.
test('a viewer who chose Keep watching is not asked again after the recording waited for appdata', async () => {
    for (const src of [A, B, C]) await viewerOn(src.id);
    const s = due();
    await engine.tick();
    coordinator.declinePrompt(s.id);
    assert.ok(coordinator._prompts.get(s.id).declinedAt);
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    await engine.tick();
    assert.match(scheduled.getById(s.id).error, /^Appdata has less than/);
    await db.settings.update({ minFreeSpaceGB: 0 });
    await engine.tick();
    assert.ok(coordinator._prompts.get(s.id)?.declinedAt, 'the choice stands');
    assert.equal(coordinator.activeStreams().length, 3, 'and every viewer keeps watching');
});

// Codex (high): the question could be on a screen when the wait withdrew it, and its Keep watching was then not taken.
test('Keep watching chosen while the recording waits for appdata counts, and without an answer the whole time to answer runs again', async () => {
    for (const src of [A, B, C]) await viewerOn(src.id);
    const s = due();
    await engine.tick();
    coordinator._prompts.get(s.id).dueSince -= 3600000; // asked long ago: its time to answer is all but over
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    await engine.tick();
    assert.equal(coordinator.pendingPrompt({}), null, 'not asked during the wait');
    await db.settings.update({ minFreeSpaceGB: 0 });
    await engine.tick();
    assert.equal(coordinator.pendingPrompt({})?.scheduleId, s.id, 'asked again once there is room');
    assert.equal(coordinator.activeStreams().length, 3, 'with its whole time to answer');
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    await engine.tick();
    assert.equal(coordinator.declinePrompt(s.id), true, 'an answer during the wait is taken');
    await db.settings.update({ minFreeSpaceGB: 0 });
    await engine.tick();
    assert.equal(coordinator.pendingPrompt({}), null, 'not asked again');
    assert.ok(coordinator._prompts.get(s.id)?.declinedAt);
    assert.equal(coordinator.activeStreams().length, 3, 'and every viewer keeps watching');
});

// #286 (Opus L6, L7): the low-disk pass looked only at running captures, so a recording waiting between parts (for hours
// in an outage, #288) was left to start its next part into a full appdata; and the notice gave the count before the stops.
test('#286: low disk space also ends a recording waiting between parts, and the notice counts every one stopped', async () => {
    tuning.endGraceMs = 0;
    const running = due();
    await until(() => activeFor(running.id) && captures().length === 1, 'one records');
    setBehaviour(url.B(5001), 'ends-once'); // the next capture (on Trex: Strong8K's connection is taken) writes, then ends
    const waits = due();
    await engine.tick();
    await settle(() => captures().length === 2 && rowsOf(waits.id).length === 1, 'the other records');
    assert.equal(inputs()[1], url.B(5001));
    const [rec] = rowsOf(waits.id);
    await settle(() => !activeFor(waits.id), 'its capture ended early');
    for (const p of [A, B, C]) await viewerOn(p.id); // nowhere free to go on: it waits between parts
    await engine.tick();
    assert.ok(!activeFor(waits.id) && scheduled.getById(waits.id).status === 'recording', 'waiting for a free provider');
    await db.settings.update({ minFreeSpaceGB: 1e9 });
    const notify = load('services/notify.mts');
    const realNotice = notify.recordingsStoppedLowDisk;
    const notices = [];
    replaceExport(notify, 'recordingsStoppedLowDisk', (...args) => { notices.push(args); });
    try { await engine.tick(); } finally { replaceExport(notify, 'recordingsStoppedLowDisk', realNotice); }
    assert.equal(scheduled.getById(waits.id).status, 'completed', 'the waiting one is ended, with what it has');
    assert.match(scheduled.getById(waits.id).error, /^Stopped early: free space in appdata ran low \(\d+\.\d GB free\)$/);
    assert.notEqual(recordings.getById(rec.id).segment_state, 'capturing');
    assert.equal(scheduled.getById(running.id).status, 'completed');
    assert.deepEqual(notices.map(a => a[0]), [2], 'one notice, counting both');
    for (const s of transcodeSession.getAllSessions()) await transcodeSession.removeSession(s.id);
    const before = captures().length;
    await engine.tick();
    await sleep(300);
    assert.equal(captures().length, before, 'no part started after it');
});

test('low disk space in appdata stops a recording while the recordings share is down, as with it up', async () => {
    const recordingsPath = path.join(sandbox, 'recordings');
    const c = due();
    await until(() => scheduled.getById(c.id).status === 'recording' && captures().length === 1, 'c records');
    await sleep(100);
    try {
        // The share is not mounted: its parent is gone, so getRecordingsRoot() throws (nothing on the share is needed here).
        await db.settings.update({ recordingsPath: path.join(sandbox, 'unmounted', 'recordings'), minFreeSpaceGB: 1e9 });
        await engine.tick();
        assert.equal(scheduled.getById(c.id).status, 'completed', 'stopped by the appdata check');
        assert.match(scheduled.getById(c.id).error, /^Stopped early: free space in appdata ran low/);
        assert.ok(!activeFor(c.id));
        assert.equal(rowsOf(c.id).length, 1);
        assert.notEqual(rowsOf(c.id)[0].segment_state, 'capturing', 'its capture is over');
        assert.notEqual(rowsOf(c.id)[0].status, 'failed', 'what it recorded is kept');
        assert.equal(captures().length, 1, 'nothing restarted');
    } finally {
        await db.settings.update({ recordingsPath, minFreeSpaceGB: 0 }); // the share is back: its MP4 can move
    }
});

test('#305: a schedule that waited records without the reason it waited', async () => {
    const s = due();
    scheduled.setStatus(s.id, 'waiting', { error: 'Another recording is using the recording slot.', clash_winner: 999 });
    await until(() => scheduled.getById(s.id).status === 'recording' && captures().length === 1, 'recording');
    const row = scheduled.getById(s.id);
    assert.equal(row.error, null, 'the old waiting reason is gone');
    assert.equal(row.clash_winner, null);
});

test('#303: one schedule that throws while starting does not stop the others due in the same tick', async () => {
    const a = due();
    const b = due();
    const real = coordinator.requestForRecording;
    replaceExport(coordinator, 'requestForRecording', (schedule, ...rest) => {
        if (schedule.id === a.id) throw new Error('boom for a');
        return real.call(coordinator, schedule, ...rest);
    });
    try {
        await engine.tick();
        await until(() => scheduled.getById(b.id).status === 'recording', 'b records in spite of a');
    } finally {
        replaceExport(coordinator, 'requestForRecording', real);
    }
    assert.equal(scheduled.getById(a.id).status, 'scheduled', 'a is left as it was, to be tried again');
    assert.ok(logLines.some(l => l.includes(`Schedule #${a.id}: boom for a; tried again next tick`)));
});

// #288 (Mark, 14 Nov): with every provider of a channel down, a recording keeps trying every provider until its end.
// Once every candidate was quarantined, plan() fell back to the primary alone, so the recording retried only the
// primary for 10 min (QUARANTINE_MS) even if the backup came back first. A recording's plan (keepTrying) now gives
// every held-back candidate, the one that failed longest ago first (0589: by when each failed); a viewer's play is unchanged.
test('#288: with both providers quarantined, the recording\'s retries go to both in turn, not only the primary', async () => {
    await db.sources.update(C.id, { enabled: false });
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'refuses');
    setBehaviour(url.B(5001), 'refuses');
    const s = due({ windowMs: 120000 });
    await engine.tick();
    await settle(() => captures().length === 2 && !activeFor(s.id), 'one immediate try on each');
    assert.deepEqual(inputs(), [url.A(101), url.B(5001)]);
    assert.ok(routing.isQuarantined(A.id, 's101') && routing.isQuarantined(B.id, '5001'), 'both held back');
    for (let k = 3; k <= 6; k++) {
        await engine.tick();
        await settle(() => captures().length === k && !activeFor(s.id), `retry ${k - 2}`);
    }
    assert.deepEqual(inputs().slice(2), [url.A(101), url.B(5001), url.A(101), url.B(5001)], 'the retries alternate');
    setBehaviour(url.B(5001), 'ok'); // the backup comes back first
    await engine.tick();
    await settle(() => captures().length === 7, 'the next retry');
    assert.equal(inputs()[6], url.A(101), 'the primary\'s turn');
    await engine.tick();
    await until(() => captures().length === 8 && activeFor(s.id), 'recording on the backup', 8000);
    assert.equal(inputs()[7], url.B(5001), 'the backup, which is back, is found within one round');
    assert.equal(scheduled.getById(s.id).status, 'recording');
    await engine.cancelScheduled(s.id);
});

test('#288: everything quarantined: a viewer\'s plan is still the primary alone; a recording\'s is every one, longest held first', async () => {
    const t0 = Date.now();
    routing.quarantine(B.id, '5001', t0 - 2000);   // held back longest ago
    routing.quarantine(A.id, 's101', t0 - 1000);
    routing.quarantine(C.id, '7001', t0);
    const viewer = await routing.plan(A.id, 'pos_1');
    assert.deepEqual(viewer.candidates.map(c => c.providerId), [A.id], 'a play: the primary alone, as always');
    const recording = await routing.plan(A.id, 'pos_1', Date.now(), { keepTrying: true });
    assert.deepEqual(recording.candidates.map(c => c.providerId), [B.id, A.id, C.id], 'a recording: all of them, the longest held first');
    await db.sources.update(C.id, { enabled: false });
    const withoutC = await routing.plan(A.id, 'pos_1', Date.now(), { keepTrying: true });
    assert.deepEqual(withoutC.candidates.map(c => c.providerId), [B.id, A.id], 'never a disabled provider');
    // One not held back is the only candidate, as before.
    routing.reset();
    routing.quarantine(A.id, 's101');
    assert.deepEqual((await routing.plan(A.id, 'pos_1', Date.now(), { keepTrying: true })).candidates.map(c => c.providerId), [B.id]);
});

// #288 (Opus M2): a try that ended without a provider reason was not quarantined again, so the same candidate stayed the
// earliest held (or, once its hold lapsed, the only free one) and every retry went to it: B was never tried.
test('#288: retries that fail without a provider reason still go round the providers: A, B, A, B', async () => {
    await db.sources.update(C.id, { enabled: false });
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'fails');
    setBehaviour(url.B(5001), 'fails');
    const s = due({ windowMs: 120000 });
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id), 'the first try');
    for (let k = 2; k <= 5; k++) {
        await engine.tick();
        await settle(() => captures().length === k && !activeFor(s.id), `retry ${k - 1}`);
    }
    assert.deepEqual(inputs(), [url.A(101), url.B(5001), url.A(101), url.B(5001), url.A(101)], 'they alternate');
    assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 0, 'not the provider\'s fault: no breaker count');
    assert.equal(scheduled.getById(s.id).status, 'recording');
    await engine.cancelScheduled(s.id);
});

test('#288: a provider down for longer than a quarantine is ordered by when it failed, not by when its cooldown ends', async () => {
    const t0 = Date.now();
    routing.noteProviderFailure(A.id, 'x', t0 - 60000);
    routing.noteProviderFailure(A.id, 'y', t0 - 60000); // down, failed a minute ago
    routing._breakers.get(A.id).until = t0 + 14 * 60000; // a long cooldown (it has failed again after earlier ones)
    routing.quarantine(B.id, '5001', t0 - 1000);         // failed a second ago: its hold ends sooner
    routing.quarantine(C.id, '7001', t0);
    const recording = await routing.plan(A.id, 'pos_1', t0, { keepTrying: true });
    assert.deepEqual(recording.candidates.map(c => c.providerId), [A.id, B.id, C.id], 'the one that failed longest ago first');
});

// #558: the provider that dropped out was left out for 10 min while another one had no free connection, so the recording
// waited for that one alone, lost the rest and ended as completed with nothing said.
const heldBack = () => routing.isQuarantined(A.id, 's101');
test('#558: the provider that dropped out is tried again on the next tick, not at once, when the other has no free connection', async () => {
    await db.sources.update(C.id, { enabled: false });
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    const onB = await viewerOn(B.id);
    const s = due();
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    await sleep(300);
    assert.equal(captures().length, 1, 'not at once');
    setBehaviour(url.A(101), 'refuses'); // still away
    await engine.tick();
    await settle(() => captures().length === 2 && !activeFor(s.id), 'the first retry');
    await sleep(300);
    assert.equal(captures().length, 2, 'one try per tick');
    setBehaviour(url.A(101), 'ok');
    await engine.tick();
    await settle(() => captures().length === 3 && activeFor(s.id), 'it goes on');
    assert.deepEqual(inputs(), [url.A(101), url.A(101), url.A(101)]);
    const [rec] = rowsOf(s.id);
    assert.equal(rowsOf(s.id).length, 1);
    assert.equal(lastOut(captures()[2]), epochOut(rec, 3), 'in the same recording');
    assert.equal(coordinator._prompts.has(s.id), false, 'the viewer on the other is not asked');
    assert.ok(coordinator.activeStreams().some(x => Number(x.providerId) === B.id), 'nor stopped');
    assert.match(recordings.getById(rec.id).error, /^Gaps: 1, \d+ s in all \(the last: the provider dropped out\)\.$/);
    await transcodeSession.removeSession(onB.id);
    await engine.cancelScheduled(s.id);
});

test('#558: a provider that has not failed comes before the one that dropped out as soon as it has a free connection', async () => {
    await db.sources.update(C.id, { enabled: false });
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    const onB = await viewerOn(B.id);
    const s = due();
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    await transcodeSession.removeSession(onB.id);
    await engine.tick();
    await settle(() => captures().length === 2 && activeFor(s.id), 'it goes on');
    assert.equal(inputs()[1], url.B(5001));
    await engine.cancelScheduled(s.id);
});

test('#558: of two held back, the recording goes back to its own stream first, then round them', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    await viewerOn(B.id);
    const s = due();
    routing.noteDropped(C.id, '7001', Date.now() - 60000); // failed before A did
    db.settings._fixedForTests({ sharedIngestEnabled: false }); // these addresses answer only the fake ffmpeg
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    for (const u of [url.A(101), url.C(7001)]) setBehaviour(u, 'refuses');
    for (let k = 2; k <= 4; k++) {
        await engine.tick();
        await settle(() => captures().length === k && !activeFor(s.id), `retry ${k - 1}`);
    }
    assert.deepEqual(inputs(), [url.A(101), url.A(101), url.C(7001), url.A(101)]);
    await engine.cancelScheduled(s.id);
    db.settings._fixedForTests({ sharedIngestEnabled: true });
});

test('#558: a viewer\'s plan never names the ones held back; a recording\'s does, apart from the others', async () => {
    routing.quarantine(A.id, 's101');
    assert.deepEqual((await routing.plan(A.id, 'pos_1')).held, []);
    const plan = await routing.plan(A.id, 'pos_1', Date.now(), { keepTrying: true });
    assert.deepEqual([plan.candidates, plan.held].map(l => l.map(c => c.providerId)), [[B.id, C.id], [A.id]]);
});

test('#558: never one held for what it sent, nor another with wrong sound; the good one among those that are free stays first', async () => {
    const route = load('services/recordingRoute.mts'), settings = await db.settings.get();
    const [a, b, c] = [[A, 's101'], [B, '5001'], [C, '7001']].map(([p, channelKey]) => ({ providerId: p.id, channelKey, url: `x:${channelKey}` }));
    const rec = { work_dir: null, provider_id: A.id }, booking = { id: -1, program_start: Date.now(), program_end: Date.now() + 3600e3 };
    const next = (candidates, held) => { const w = route.nextWay({ candidates, held, primaryKey: 's101', multi: true }, settings, rec, booking, { ownFirst: true }); return w.route.candidates[w.index]?.providerId; };
    const onB = await viewerOn(B.id);
    routing.noteFailure(a, 's101');
    assert.equal(next([b], [a]), A.id, 'dropped');
    routing.quarantine(A.id, 's101');
    assert.equal(next([b], [a]), undefined, 'a blank picture or the like');
    routing.noteFailure(a, 's101');
    assert.equal(next([b], [a]), undefined, 'also when it drops after that');
    routing.reset(); routing.noteFailure(a, 's101'); routing.noteRepeating(A.id, 's101');
    assert.equal(next([b], [a]), undefined, 'a loop');
    routing.reset(); routing.noteFailure(a, 's101'); routing.notePlaceholder(A.id, 's101');
    assert.equal(next([b], [a]), undefined, 'the placeholder');
    routing.reset(); routing.noteFailure(c, 's101');
    assert.equal(next([b], [c]), C.id);
    try {
        route.noteWrongSound(c);
        assert.equal(next([b], [c]), undefined, 'another stream with wrong sound');
        await transcodeSession.removeSession(onB.id);
        // It was on A, whose sound is wrong: held back, A must not change which of the others is chosen.
        route.noteWrongSound(a); routing.reset(); routing.noteFailure(a, 's101');
        assert.equal(next([c, b], [a]), B.id, 'the good one of those free, as without A');
    } finally { sqlite.getDb().prepare("DELETE FROM meta WHERE key = 'wrong_sound'").run(); }
});

test('#558: tried again at every tick for two minutes, then once a minute', async () => {
    const { retryDue } = load('services/recordingCapture.mts'), t = 1e9;
    const due = (outage, last) => retryDue({ lostAt: t - outage * 1000, outageSince: null, lastTryAt: t - last * 1000 }, t);
    assert.deepEqual([due(15, 15), due(119, 1), due(121, 15), due(300, 45), due(300, 60)], [true, true, false, false, true]);
    assert.equal(due(300, -3600), true, 'the clock was set back an hour');
});

test('#558: a recording that goes on takes a paused viewer\'s connection and holds it, on a provider that dropped out or not', async () => {
    await db.sources.update(C.id, { enabled: false });
    tuning.endGraceMs = 0;
    for (const back of [A, B]) {
        fake.reset();
        routing.reset();
        setBehaviour(url.A(101), 'dies');
        const onB = await viewerOn(B.id);
        const s = due();
        await engine.tick();
        await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
        setBehaviour(url.A(101), 'ok');
        const paused = back === A ? await viewerOn(A.id) : onB;
        paused.setPaused(true);
        if (back === B) await viewerOn(A.id);
        await engine.tick();
        await settle(() => captures().length === 2 && activeFor(s.id), 'it goes on');
        assert.equal(inputs()[1], back === A ? url.A(101) : url.B(5001));
        assert.ok(!coordinator.activeStreams().some(x => x.id === paused.id), 'the paused one gave way: never two connections');
        const leases = coordinator.listLeases().filter(l => l.purpose === 'recording');
        assert.equal(leases.length, 1);
        assert.equal(leases[0].providerId, back.id);
        await engine.cancelScheduled(s.id);
        assert.equal(coordinator.listLeases().filter(l => l.purpose === 'recording').length, 0, 'given back');
        for (const x of transcodeSession.getAllSessions()) await transcodeSession.removeSession(x.id);
    }
});

/** A recording back on A, which had dropped out, while B is busy (a viewer: call the answer to end it). */
async function backOnA({ windowMs = 300000 } = {}) {
    slowly();
    db.settings._fixedForTests({ sharedIngestEnabled: false }); // made-up addresses: each capture has a connection of its own
    await db.sources.update(C.id, { enabled: false });
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    const onB = await viewerOn(B.id);
    const s = due({ windowMs });
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    setBehaviour(url.A(101), 'ok');
    await engine.tick();
    await settle(() => captures().length === 2 && activeFor(s.id), 'back on it');
    await sleep(250); // some pieces to look at
    return { s, free: () => transcodeSession.removeSession(onB.id) };
}

test('#558: back on a provider that dropped out, a recording moves to the other one as soon as that is free, and not there again for some minutes', async () => {
    const { s, free } = await backOnA({ windowMs: 1200000 });
    for (let i = 0; i < 3; i++) await engine.tick();
    await sleep(300);
    assert.equal(captures().length, 2, 'it stays while the other is busy');
    await free();
    await engine.tick();
    await settle(() => captures().length === 3 && engine._activeEntry(s.id)?.providerId === B.id, 'moved, at once');
    assert.equal(inputs()[2], url.B(5001));
    const [rec] = rowsOf(s.id);
    assert.equal(rowsOf(s.id).length, 1);
    assert.equal(rec.provider_id, B.id);
    assert.equal(lastOut(captures()[2]), epochOut(rec, 3), 'in the same recording');
    assert.match(rec.error, /^Gaps: 2, \d+ s in all \(the last: it moved to another copy\)\.$/);
    assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 1, 'the move is not held against the one it left');
    for (let i = 0; i < 3; i++) await engine.tick();
    assert.equal(captures().length, 3, 'and stays there');
    // The other drops too, and is taken by a viewer: it goes back to the first, which is still black.
    const onB = await viewerOn(B.id);
    routing.noteFailure({ providerId: B.id, channelKey: '5001' }, 's101');
    engine._activeEntry(s.id).stderrTail.push('Connection reset by peer');
    engine._activeEntry(s.id).proc.kill('SIGKILL');
    await until(() => captures().length === 4 && activeFor(s.id), 'back on the first');
    assert.equal(inputs()[3], url.A(101));
    await transcodeSession.removeSession(onB.id);
    routing.reset();
    for (let i = 0; i < 3; i++) { await engine.tick(); await sleep(100); }
    assert.equal(captures().length, 4, 'not at once');
    const now = Date.now;
    Date.now = () => now() + 6 * 60000; // some minutes later
    try { await engine.tick(); await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved again'); } finally { Date.now = now; }
    await settle(() => inputs()[4] === url.B(5001), 'on the copy');
    await engine.cancelScheduled(s.id);
});

test('#558: it does not move with under a minute left, nor to a copy with wrong sound; a stop as it moves ends it', async () => {
    const route = load('services/recordingRoute.mts');
    const short = await backOnA({ windowMs: 55000 });
    await short.free();
    for (let i = 0; i < 2; i++) { await engine.tick(); await sleep(150); }
    assert.equal(captures().length, 2);
    await engine.cancelScheduled(short.s.id);
    fake.reset(); routing.reset();
    const { s, free } = await backOnA();
    route.noteWrongSound({ providerId: B.id, channelKey: '5001' });
    try {
        await free();
        for (let i = 0; i < 2; i++) { await engine.tick(); await sleep(150); }
        assert.equal(captures().length, 2);
    } finally { sqlite.getDb().prepare("DELETE FROM meta WHERE key = 'wrong_sound'").run(); }
    const entry = engine._activeEntry(s.id);
    entry.proc.kill('SIGSTOP');
    await engine.tick();
    await settle(() => entry.moveTo, 'it is about to move');
    const stopped = engine.cancelScheduled(s.id);
    entry.proc.kill('SIGCONT');
    await stopped;
    for (let i = 0; i < 2; i++) await engine.tick();
    assert.equal(captures().length, 2, 'nothing starts again');
    assert.equal(scheduled.getById(s.id).status, 'cancelled');
});

/** A trial of the copy that did not lead to a move is over. */
const turnedDown = (from) => settle(() => logLines.slice(from).some(l => l.includes('it stays on')), 'the copy is turned down');

test('#558: the recording\'s stream is not left for a copy that is silent, refuses, breaks off or has another format or a black picture; none is tried again at once', async () => {
    move.tuning.withinMs = 700;
    const codecs = engine._nativeTools.codecs;
    const cases = { silent: () => setBehaviour(url.B(5001), 'silent'), refuses: () => setBehaviour(url.B(5001), 'refuses'),
        'breaks off': () => { setBehaviour(url.B(5001), 'dies'); move.tuning.steadyMs = 600; },
        'another format': () => { engine._nativeTools.codecs = async f => ({ video: /trial/.test(f) ? 'h264' : 'hevc', audio: 'aac', audioChannels: 2 }); },
        black: () => { move.checks.lacks = async () => 'no picture'; } };
    for (const [name, set] of Object.entries(cases)) {
        const { s, free } = await backOnA();
        set();
        const from = logLines.length;
        await free();
        await engine.tick();
        await turnedDown(from);
        engine._nativeTools.codecs = codecs;
        setBehaviour(url.B(5001), 'ok');
        for (let i = 0; i < 3; i++) { await engine.tick(); await sleep(60); }
        assert.deepEqual([captures().length, activeFor(s.id), trials()], [2, true, [url.B(5001)]], name);
        assert.equal(rowsOf(s.id)[0].error.match(/Gaps: (\d)/)[1], '1', `${name}: only the gap of the dropout`);
        assert.equal(coordinator.listLeases().filter(l => l.purpose === 'standby').length, 0, name);
        await engine.cancelScheduled(s.id);
        fake.reset(); routing.reset();
        for (const x of transcodeSession.getAllSessions()) await transcodeSession.removeSession(x.id);
        Object.assign(move.tuning, MOVE, { withinMs: 700 });
        move.checks.lacks = onlyTheCopyIsGood;
    }
});

test('#558: a copy that had failed shortly before the main one dropped is tried too, a minute later, and again some minutes after it was turned down', async () => {
    await db.sources.update(C.id, { enabled: false });
    db.settings._fixedForTests({ sharedIngestEnabled: false });
    routing.noteFailure({ providerId: A.id, channelKey: 's101' }, 's101', Date.now() - 60000);
    routing.noteFailure({ providerId: B.id, channelKey: '5001' }, 's101', Date.now() - 50000); // both held back: the longest ago comes first
    const s = due({ windowMs: 300000 });
    await engine.tick();
    await settle(() => activeFor(s.id) && engine._activeEntry(s.id).lastSize > 0 || captures().length === 1, 'on the main one');
    assert.equal(inputs()[0], url.A(101));
    await sleep(150);
    await engine.tick();
    await sleep(150);
    assert.deepEqual(trials(), [], 'it failed under a minute ago');
    Object.assign(move.tuning, { restMs: 40000, againMs: 600 });
    setBehaviour(url.B(5001), 'refuses');
    let from = logLines.length;
    await engine.tick();
    await turnedDown(from);
    for (let i = 0; i < 2; i++) { await engine.tick(); await sleep(60); }
    assert.equal(trials().length, 1, 'not at once');
    await sleep(600);
    from = logLines.length;
    await engine.tick();
    await turnedDown(from);
    assert.equal(trials().length, 2);
    await sleep(600);
    setBehaviour(url.B(5001), 'ok');
    await engine.tick();
    await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved');
    assert.equal(trials().length, 3);
    await engine.cancelScheduled(s.id);
});

test('#558: a copy still held back that is good is moved to, once', async () => {
    await db.sources.update(C.id, { enabled: false });
    db.settings._fixedForTests({ sharedIngestEnabled: false });
    routing.noteFailure({ providerId: A.id, channelKey: 's101' }, 's101', Date.now() - 200000);
    routing.noteFailure({ providerId: B.id, channelKey: '5001' }, 's101', Date.now() - 100000);
    const s = due({ windowMs: 300000 });
    await engine.tick();
    await settle(() => captures().length === 1, 'on the main one');
    await sleep(200);
    await engine.tick();
    await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved');
    const [rec] = rowsOf(s.id);
    assert.match(rec.error, /^Gaps: 1, [01] s in all \(the last: it moved to another copy\)\.$/);
    for (let i = 0; i < 3; i++) { await engine.tick(); await sleep(60); }
    assert.deepEqual([captures().length, trials().length], [2, 1], 'and it stays there');
    await engine.cancelScheduled(s.id);
});

/** A recording on A since the start, as every provider had just failed; with B free, and C too when `three`. */
async function startedOnA({ three = false } = {}) {
    slowly();
    await db.sources.update(C.id, { enabled: three });
    db.settings._fixedForTests({ sharedIngestEnabled: false });
    [{ providerId: A.id, channelKey: 's101' }, { providerId: B.id, channelKey: '5001' }, { providerId: C.id, channelKey: '7001' }].slice(0, three ? 3 : 2)
        .forEach((c, i) => routing.noteFailure(c, 's101', Date.now() - 200000 + i * 1000));
    const s = due({ windowMs: 1200000 });
    await engine.tick();
    await settle(() => captures().length === 1 && engine._activeEntry(s.id), 'on the main one');
    assert.equal(inputs()[0], url.A(101));
    await sleep(200);
    return s;
}
const ticks = async (k = 3) => { for (let i = 0; i < k; i++) { await engine.tick(); await sleep(60); } };

test('#558: a stream that is good is kept, whatever is free; it is looked at again later', async () => {
    let looks = 0, good = true;
    move.checks.lacks = async (pieces) => { if (pieces[0].includes('/trial/')) return null; looks++; return good ? null : 'no sound'; };
    move.tuning.everyMs = 60000;
    const s = await startedOnA();
    await ticks(4);
    assert.deepEqual([looks, trials(), captures().length], [1, [], 1], 'looked at once, no copy opened');
    good = false;
    engine._activeEntry(s.id).lookAt = 0; // a minute later
    await engine.tick();
    await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved');
});

test('#558: a dark or silent scene that is over when the copy has been looked at moves nothing', async () => {
    let dark = true;
    move.checks.lacks = async (pieces) => { if (!pieces[0].includes('/trial/')) return dark ? 'no picture' : null; dark = false; return null; };
    const s = await startedOnA();
    move.tuning.everyMs = 60000;
    await engine.tick();
    await settle(() => !dark && coordinator.listLeases().every(l => l.purpose !== 'standby'), 'the copy was tried and let go');
    await sleep(200);
    assert.deepEqual([trials().length, captures().length, engine._activeEntry(s.id)?.providerId], [1, 1, A.id]);
    dark = true; // black a minute later: the copy is not held to anything
    engine._activeEntry(s.id).lookAt = 0;
    const hold = move.checks.lacks;
    move.checks.lacks = async (pieces) => { const was = dark, said = await hold(pieces); dark = was; return said; };
    await engine.tick();
    await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved');
});

test('#558: a stream in another format than the recording began in is left for a copy in that format', async () => {
    const codecs = engine._nativeTools.codecs;
    move.checks.lacks = async () => null; // nothing is black or silent
    engine._nativeTools.codecs = async f => ({ video: 'h264', audio: 'aac', audioChannels: 2, picture: /\/e2\//.test(f) ? '640x360' : '1920x1080' });
    try {
        const { s, free } = await backOnA(); // part 2 is another size
        await free();
        await sleep(200);
        await engine.tick();
        await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved');
    } finally { engine._nativeTools.codecs = codecs; }
});

test('#558: when the copy closes and then refuses, the recording goes back to its own stream; the copy is not out for good', async () => {
    const s = await startedOnA(), hold = move.checks.lacks;
    move.checks.lacks = async (pieces) => { if (pieces[0].includes('/trial/')) setBehaviour(url.B(5001), 'refuses'); return hold(pieces); };
    await engine.tick();
    await settle(() => captures().length >= 2, 'the hand-over');
    assert.equal(inputs()[1], url.B(5001));
    await until(() => captures().length >= 3 && activeFor(s.id), 'going on');
    assert.equal(inputs()[2], url.A(101), 'on its own stream');
    move.checks.lacks = hold;
    setBehaviour(url.B(5001), 'ok');
    move.tuning.restMs = 0;
    await sleep(200);
    await ticks();
    assert.equal(trials().length, 1, 'not at once');
    // Some minutes later:
    const now = Date.now;
    Date.now = () => now() + 6 * 60000;
    try { await engine.tick(); await settle(() => trials().length === 2, 'tried again'); } finally { Date.now = now; }
});

test('#558: a hand-over that finds the shared feed refused asks the copy once, then goes back to its own stream', async () => {
    const s = await startedOnA(), ingest = load('services/ingest.mts'), subscribe = ingest.subscribe;
    const asked = [];
    db.settings._fixedForTests({ sharedIngestEnabled: true });
    load('services/recordingRoute.mts').noteRead({ providerId: B.id, channelKey: '5001' }, false);
    replaceExport(ingest, 'subscribe', async (ask) => {
        asked.push([ask.providerId, ask.purpose]);
        if (ask.providerId === B.id && ask.purpose === 'probe') throw new Error('not MPEG-TS'); // ffmpeg reads it
        throw Object.assign(new Error('refused'), { providerReason: ask.providerId === B.id });
    });
    try {
        await engine.tick();
        await settle(() => asked.filter(a => a[0] === B.id).length === 2, 'the hand-over');
        await until(() => captures().length === 2 && activeFor(s.id), 'going on');
        assert.equal(inputs()[1], url.A(101));
        assert.equal(asked.filter(a => a[0] === B.id).length, 2);
    } finally { replaceExport(ingest, 'subscribe', subscribe); }
});

test('#558: a copy only a paused viewer holds is left to them, and does not hide another that is free', async () => {
    const s = await startedOnA({ three: true });
    const onB = await viewerOn(B.id), onC = await viewerOn(C.id);
    onB.setPaused(true); onC.setPaused(true);
    await ticks();
    assert.deepEqual([trials(), captures().length], [[], 1], 'it stays');
    await transcodeSession.removeSession(onC.id);
    await engine.tick();
    await settle(() => engine._activeEntry(s.id)?.providerId === C.id, 'moved to the free one');
    assert.ok(transcodeSession.getAllSessions().some(x => x.id === onB.id), 'the paused viewer keeps theirs');
});

test('#558: the gap of a move counts from the move, not from the last time its file was seen to grow', async () => {
    const s = await startedOnA(), entry = engine._activeEntry(s.id);
    Object.assign(entry, { lastSize: 1e9, lastGrowthAt: Date.now() - 6000 });
    await engine.tick();
    await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved');
    assert.match(rowsOf(s.id)[0].error, /^Gaps: 1, [01] s in all/);
});

test('#558: a trial ends, and says nothing of the copy, when the recording is nearly over or its stream stalls meanwhile', async () => {
    move.tuning.steadyMs = 1500;
    const s = await startedOnA(), entry = engine._activeEntry(s.id);
    const standby = () => coordinator.listLeases().filter(l => l.purpose === 'standby').length;
    const change = async (set, undo, k) => {
        await engine.tick();
        await settle(() => trials().length === k, 'being tried');
        set();
        await settle(() => standby() === 0, 'the trial is over', 1000);
        await sleep(100);
        assert.deepEqual([captures().length, engine._activeEntry(s.id) === entry], [1, true]);
        undo();
    };
    const end = scheduled.getById(s.id).program_end, setEnd = at => sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(at, s.id);
    await change(() => setEnd(Date.now() + 30000), () => setEnd(end), 1);
    await change(() => { entry.stalled = true; }, () => { entry.stalled = false; }, 2);
    move.tuning.steadyMs = 300;
    await engine.tick();
    await settle(() => engine._activeEntry(s.id)?.providerId === B.id, 'moved after all');
});

test('#558: a look that takes too long says nothing: of its own stream it is stayed on, of a copy it is turned down for a while only', async () => {
    const answers = { own: undefined, trial: null };
    move.checks.lacks = async pieces => (pieces[0].includes('/trial/') ? answers.trial : answers.own);
    await startedOnA();
    await ticks();
    assert.deepEqual([trials(), captures().length], [[], 1]);
    Object.assign(answers, { own: 'no picture', trial: undefined });
    const from = logLines.length;
    await engine.tick();
    await turnedDown(from);
    assert.ok(logLines.slice(from).some(l => /could not be checked; it stays on/.test(l)));
    assert.equal(captures().length, 1);
});

test('#558: only a full or read-only disk is no provider\'s fault; another write error on a channel with a backup still is', () => {
    const { heldAgainst, localFault } = load('services/recordingCapture.mts');
    const entry = (...stderrTail) => ({ route: { multi: true }, stderrTail, feedLost: null, fastRead: null });
    const held = e => heldAgainst(e, { failover: true, ranLong: false });
    for (const line of ['[hls @ 0x1] Error muxing a packet', 'av_interleaved_write_frame(): Invalid data found when processing input', 'Connection reset by peer']) {
        assert.equal(localFault(entry(line)), false, line);
        assert.equal(held(entry(line)), 'provider', line);
    }
    for (const line of ['av_interleaved_write_frame(): No space left on device', 'Disk quota exceeded', 'Read-only file system']) assert.equal(held(entry(line, 'Connection reset by peer')), null, line);
    assert.equal(held({ ...entry('Connection reset by peer'), moveTo: {} }), null, 'nor is a move');
    for (const stalled of [false, true]) {
        const slow = { ...entry('Error writing trailer: Input/output error'), stalled, feedLost: { reason: 'slow-consumer', providerReason: false } };
        assert.equal(localFault(slow), true, '#586: nor a capture too slow for its feed');
        assert.equal(held(slow), null);
    }
});

test('#558: a viewer who wants the copy\'s connection gets it during the trial, and the copy is tried again after them; a stop or delete ends the trial', async () => {
    move.tuning.steadyMs = 1500;
    const { s, free } = await backOnA();
    await free();
    await engine.tick();
    await settle(() => trials().length === 1, 'being tried');
    assert.equal(coordinator.hasFreeConnection(B.id, await db.settings.get()), false, 'its connection is counted');
    const pid = () => { try { return Number(require('node:child_process').execFileSync('pgrep', ['-f', `${path.basename(sandbox)}.*trial/archive`], { encoding: 'utf8' }).split('\n')[0]); } catch { return 0; } };
    assert.ok(pid());
    const verdict = await coordinator.admitViewer({ providerId: B.id, owner: 'device:new', settings: await db.settings.get() });
    assert.equal(verdict.allowed, true, 'at once, without a question');
    assert.equal(pid(), 0, 'the trial had closed its connection');
    await sleep(200);
    assert.deepEqual([captures().length, activeFor(s.id)], [2, true]);
    coordinator.releaseLease(verdict.lease);
    await engine.tick();
    await settle(() => trials().length === 2 && pid(), 'tried again');
    await engine.cancelScheduled(s.id);
    await sleep(100);
    assert.equal(pid(), 0);
    assert.equal(captures().length, 2);
    assert.deepEqual(coordinator.listLeases().filter(l => l.purpose === 'standby'), []);
});

test('#558: a full disk is not held against the provider; a stream read without the shared feed is still asked once', async () => {
    const { heldAgainst } = load('services/recordingCapture.mts');
    const entry = (line) => ({ route: { multi: true }, stderrTail: [line], feedLost: null, fastRead: null });
    assert.equal(heldAgainst(entry('Connection reset by peer'), { failover: true, ranLong: false }), 'provider');
    assert.equal(heldAgainst(entry('av_interleaved_write_frame(): No space left on device'), { failover: true, ranLong: false }), null);
    await db.sources.update(C.id, { enabled: false });
    db.settings._fixedForTests({ sharedIngestEnabled: false });
    load('services/recordingRoute.mts').noteRead({ providerId: A.id, channelKey: 's101' }, false); // nothing known of it
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    await viewerOn(B.id);
    const s = due();
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    // From here the shared feed is on, and refused.
    const ingest = load('services/ingest.mts'), subscribe = ingest.subscribe;
    let asked = 0;
    replaceExport(ingest, 'subscribe', async () => { asked++; throw Object.assign(new Error('refused'), { providerReason: true }); });
    db.settings._fixedForTests({ sharedIngestEnabled: true });
    try { await engine.tick(); } finally { replaceExport(ingest, 'subscribe', subscribe); }
    await sleep(200);
    assert.deepEqual([asked, captures().length], [1, 1]);
    await engine.cancelScheduled(s.id);
});

test('#558: a recording whose provider was still away at its end says that the end is missing', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    for (const p of [B, C]) await viewerOn(p.id);
    const s = due({ windowMs: 4000 });
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    await viewerOn(A.id); // nobody is free until the end
    await until(() => rowsOf(s.id)[0]?.status === 'completed', 'finished', 15000);
    const [rec] = rowsOf(s.id);
    const said = /^Gaps: 1, (\d+) s in all \(the last: its last (\d+) s are missing, the provider dropped out\)\.$/.exec(rec.error);
    assert.ok(said, rec.error);
    assert.equal(said[1], said[2]);
    assert.ok(Number(said[2]) >= 2 && Number(said[2]) <= 4, rec.error);
    assert.equal(rec.is_partial, 1);
});

test('#558: what is noted of an end that could not be saved is the missing time and its reason, nothing else of the recording', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    for (const p of [B, C]) await viewerOn(p.id);
    const s = due({ windowMs: 3000 });
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    await viewerOn(A.id);
    const dir = rowsOf(s.id)[0].work_dir, d = sqlite.getDb();
    const note = () => fs.readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile()).map(f => fs.readFileSync(path.join(dir, f.name), 'utf8')).find(t => t.includes('stopsAt'));
    d.exec(`CREATE TRIGGER refused BEFORE UPDATE OF segment_state ON recordings WHEN NEW.segment_state IN ('completed', 'finishing', 'failed') BEGIN SELECT RAISE(ABORT, 'refused here'); END`);
    try { await until(note, 'the note'); } finally { d.exec('DROP TRIGGER refused'); }
    assert.deepEqual(Object.keys(JSON.parse(note().split('\n').at(-1))).sort(), ['lostAt', 'newGap', 'outageSince', 'stopsAt', 'why']);
    noUrl(note(), 'the note');
    await until(() => rowsOf(s.id)[0].status === 'completed', 'finished', 15000);
});

test('#558: the same when its last try wrote nothing, counted as one gap; a recording that was going at its end says nothing', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    const others = [await viewerOn(B.id), await viewerOn(C.id)];
    const s = due({ windowMs: 5000 });
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id) && heldBack(), 'it dropped out');
    setBehaviour(url.A(101), 'silent');
    await sleep(1000);
    await engine.tick();
    await settle(() => captures().length === 2 && activeFor(s.id), 'the last try');
    await until(() => rowsOf(s.id)[0]?.status === 'completed', 'finished', 15000);
    const said = /^Gaps: 1, (\d+) s in all \(the last: its last (\d+) s are missing, the provider dropped out\)\.$/.exec(rowsOf(s.id)[0].error);
    assert.ok(said, rowsOf(s.id)[0].error);
    assert.ok(Math.abs(said[1] - said[2]) <= 1 && Number(said[2]) >= 3, said[0]);
    for (const o of others) await transcodeSession.removeSession(o.id);
    routing.reset();
    fake.reset();
    const t = due({ windowMs: 2000 });
    await until(() => rowsOf(t.id)[0]?.status === 'completed', 'the good one finished', 15000);
    assert.equal(rowsOf(t.id)[0].error, null);
    assert.ok(!rowsOf(t.id)[0].is_partial);
});

// #527: the links that named the third provider go with the change, so what the recording ran on is carried along.
test('#527: a recording running on a third provider can go back to it after the main provider changed', async () => {
    const d = sqlite.getDb(), links = d.prepare('SELECT * FROM channel_links').all();
    tuning.endGraceMs = 0;
    tuning.stallMs = 400;
    tuning.stallCheckMs = 100;
    setBehaviour(url.A(101), 'refuses');
    setBehaviour(url.B(5001), 'refuses');
    setBehaviour(url.C(7001), 'stall');
    const s = due({ windowMs: 120000 });
    try {
        await until(() => inputs().includes(url.C(7001)) && activeFor(s.id), 'on the third provider');
        // B is made the main provider, and its channel has no link to C.
        load('services/providerPromotion.mts').bookingWaits(scheduled.getById(s.id)); // makes its tables
        d.prepare(`INSERT INTO recording_moves (schedule_id, source_id, stable_id, item_id) VALUES (?, ?, 's5001', '5001')`).run(s.id, B.id);
        d.prepare('DELETE FROM channel_links').run();
        const from = inputs().length;
        for (let k = 1; k <= 3; k++) {
            await until(() => inputs().length >= from + k, `try ${k} after its feed ended`, 10000);
        }
        assert.ok(inputs().slice(from).includes(url.B(5001)), 'the new main provider is tried');
        assert.ok(inputs().slice(from).includes(url.C(7001)), 'and so is the one it ran on');
        const c = { providerId: C.id, providerName: 'Dream4K', role: 'backup', via: 'backup', url: url.C(7001), channelKey: '7001' };
        const ways = async () => (await engine._routeFor(scheduled.getById(s.id), [c])).candidates.map(x => x.providerId);
        assert.ok((await ways()).includes(C.id));
        assert.deepEqual((await engine._routeFor(scheduled.getById(s.id), [{ ...c, url: 'http://old-address.invalid/1.ts' }])).candidates.filter(x => x.providerId === C.id).map(x => x.url), [url.C(7001)], 'at its address now');
        const wrong = d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at) VALUES (?, 's5001', ?, '7001', 'exact', 'rejected', 1, 100, 1)`).run(B.id, C.id);
        assert.ok(!(await ways()).includes(C.id), 'nor one said to be the wrong channel');
        d.prepare('DELETE FROM channel_links WHERE rowid = ?').run(wrong.lastInsertRowid);
        const listed = d.prepare("SELECT * FROM playlist_items WHERE stable_id = 's101'").get(), other = d.prepare("SELECT * FROM backup_channels WHERE stream_id = '5001'").get();
        d.prepare("DELETE FROM playlist_items WHERE stable_id = 's101'").run();
        d.prepare("DELETE FROM backup_channels WHERE stream_id = '5001'").run();
        try { assert.deepEqual(await ways(), [C.id], 'the only one left that has it'); } finally {
            for (const [t, r] of [['playlist_items', listed], ['backup_channels', other]]) d.prepare(`INSERT INTO ${t} (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
        }
        const urls = async (...ran) => (await engine._routeFor(scheduled.getById(s.id), ran)).candidates.map(x => x.url);
        d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
            SELECT 'sibling-102', source_id, 'pos_102', type, name, category_id, 0, 102, 's102', ? FROM playlist_items WHERE stable_id = 's101'`).run(url.A(102));
        const other2 = { ...c, providerId: A.id, via: 'sibling', url: url.A(102), channelKey: 's102' };
        assert.ok((await urls(other2)).includes(url.A(102)), 'another copy on the booked provider');
        const said = d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at) VALUES (?, 's101', ?, 's102', 'exact', 'rejected', 1, 100, 1)`).run(A.id, A.id);
        assert.ok(!(await urls(other2)).includes(url.A(102)), 'unless it was said to be the wrong channel');
        d.prepare('DELETE FROM channel_links WHERE rowid = ?').run(said.lastInsertRowid);
        d.prepare("DELETE FROM playlist_items WHERE id = 'sibling-102'").run();
        assert.ok(!(await urls({ ...c, channelKey: '7999', url: 'http://old-address.invalid/1.ts' })).includes('http://old-address.invalid/1.ts'), 'nor a channel its provider no longer lists');
        assert.ok((await urls({ ...c, via: 'primary', role: 'primary', channelKey: 's7001', url: 'http://old-address.invalid/1.ts' })).includes(url.C(7001)), 'one that was the main provider meanwhile');
        assert.ok((await urls({ ...c, via: 'primary', role: 'primary', channelKey: null })).includes(url.C(7001)), 'also when only its address is known');
        await db.sources.update(C.id, { enabled: false });
        assert.ok(!(await ways()).includes(C.id), 'never a provider that was turned off');
    } finally {
        await engine.cancelScheduled(s.id);
        d.prepare('DELETE FROM recording_moves').run();
        for (const l of links) d.prepare(`INSERT OR IGNORE INTO channel_links (${Object.keys(l).join(', ')}) VALUES (${Object.keys(l).map(() => '?').join(', ')})`).run(...Object.values(l));
    }
});

// ------------------------------------------------------------ no backup --
// One provider refusing waits for the next tick each time (not at once): recording-segments.test.js's "#284: a
// single-provider route that refuses at the start"; one dropping mid-recording continues (0499): its "0499" test.

test('no backup configured: a 502 at start is held against nobody; the recording is tried again, and nothing it stored carries a URL', async () => {
    for (const src of [B, C]) await db.sources.update(src.id, { enabled: false });
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'refuses');
    const s = due();
    await engine.tick();
    await settle(() => captures().length === 1 && !activeFor(s.id), 'the first capture ended');
    const rows = rowsOf(s.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider_id, A.id);
    assert.equal(rows[0].part, 1);
    assert.equal(scheduled.getById(s.id).status, 'recording', 'not failed at once (0499: it is tried again)');
    await engine.tick();
    await settle(() => captures().length === 2 && !activeFor(s.id), 'tried again');
    assert.deepEqual(inputs(), [url.A(101), url.A(101)], 'on the only provider');
    assert.ok(!routing.isQuarantined(A.id, 's101') && !routing.isQuarantined(A.id, null), 'nothing noted');
    assert.equal(routing.snapshot().providers.find(p => p.id === A.id).recentFailures, 0, 'nor counted toward its breaker');
    await engine.cancelScheduled(s.id);
    assert.equal(scheduled.getById(s.id).status, 'cancelled');
    const rec = recordings.getById(rows[0].id);
    assert.equal(rec.status, 'failed', 'nothing was recorded');
    noUrl(rec.error, 'recording error');
    noUrl(scheduled.getById(s.id).error || '', 'schedule error');
});

test('no backup configured: a viewer on the only connection is asked, as before', async () => {
    for (const src of [B, C]) await db.sources.update(src.id, { enabled: false });
    await viewerOn(A.id);
    const s = due();
    await engine.tick();
    assert.equal(scheduled.getById(s.id).status, 'waiting');
    assert.equal(coordinator._prompts.get(s.id).providerId, A.id);
});

// ------------------------------------------------------------ restart --

// An old part-based recording (before D-48) that a server stopped mid-part: the first start after the upgrade meets it.
test('a restart mid-part finishes that part and keeps the earlier ones', async () => {
    const s = due();
    scheduled.setStatus(s.id, 'recording');
    const dir = path.join(sandbox, 'recordings', 'Fox Sports 505');
    fs.mkdirSync(dir, { recursive: true });
    const mk = (part, status) => {
        const file = path.join(dir, `restart ${part}.mkv`);
        fs.writeFileSync(file, Buffer.alloc(3000));
        const r = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: s.channel_name, channel_logo: null,
            source_id: A.id, channel_item_id: 'pos_1', file_path: file, started_at: Date.now() - 60000, provider_id: A.id, part });
        if (status !== 'recording') recordings.finish(r.id, { status, ended_at: Date.now() - 30000, file_size_bytes: 3000, duration_sec: 30, error: 'Stopped early: Strong8K lost the stream; the recording continues in part 2.' });
        return r;
    };
    const one = mk(1, 'completed');
    const two = mk(2, 'recording');
    scheduled.setStatus(s.id, 'recording', { recording_id: two.id });
    await engine.init({ ffmpegPath: FFMPEG, ffprobePath: path.join(sandbox, 'no-ffprobe') }); // #141: the part's size is read through shareFs
    engine.shutdown();
    assert.equal(recordings.getById(one.id).status, 'completed');
    assert.match(recordings.getById(one.id).error, /continues in part 2/, 'part 1 untouched');
    assert.equal(recordings.getById(two.id).status, 'completed');
    assert.equal(recordings.getById(two.id).error, 'Server restarted while this recording was in progress.');
    assert.equal(scheduled.getById(s.id).status, 'failed', 'not resumed');

    // Between parts (the last part already finished): nothing is rewritten.
    const t = due();
    const three = recordings.create({ scheduled_id: t.id, title: t.title, channel_name: t.channel_name, channel_logo: null,
        source_id: A.id, channel_item_id: 'pos_1', file_path: path.join(dir, 'between.mkv'), started_at: Date.now(), provider_id: A.id, part: 1 });
    recordings.finish(three.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 5000, duration_sec: 10, error: 'Stopped early: x' });
    scheduled.setStatus(t.id, 'recording', { recording_id: three.id });
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: path.join(sandbox, 'no-ffprobe') });
    engine.shutdown();
    assert.equal(recordings.getById(three.id).file_size_bytes, 5000);
    assert.equal(recordings.getById(three.id).error, 'Stopped early: x');
});

// ---- F3 (0244), D2: the move to the next provider after a 502 is owned; a cancel, shutdown or delete stops it ----

/** The backup's shared feed held until the test settles it; the primary is not shared (its 502 fails as ever). */
async function holdBackupFeed() {
    const ingest = load('services/ingest.mts');
    const real = ingest.subscribe;
    const held = {};
    replaceExport(ingest, 'subscribe', async ({ url: target }) => {
        if (target === url.B(5001)) return new Promise(resolve => Object.assign(held, { resolve, asked: true }));
        throw Object.assign(new Error('fixture: not shared'), { ingestRefused: true });
    });
    db.settings._fixedForTests({ sharedIngestEnabled: true });
    held.restore = async () => { replaceExport(ingest, 'subscribe', real); db.settings._fixedForTests({ sharedIngestEnabled: false }); };
    return held;
}
function lateFeed() {
    const { PassThrough } = require('node:stream');
    const feed = new PassThrough();
    feed.left = 0;
    feed.leave = () => { feed.left++; feed.destroy(); };
    return feed;
}

for (const how of ['cancel', 'shutdown']) {
    test(`F3: ${how} while the recording moves to the backup - no backup ffmpeg, the late feed is released, nothing is lost`, async () => {
        const held = await holdBackupFeed();
        try {
            setBehaviour(url.A(101), 'refuses');
            const s = due();
            await until(() => held.asked, 'the backup feed is awaited');
            const [rec] = rowsOf(s.id);
            if (how === 'cancel') {
                await engine.cancelScheduled(s.id);
                assert.equal(scheduled.getById(s.id).status, 'cancelled', 'the cancel is seen at once');
            } else {
                await engine.stopAllActive(200, { forRestart: true }); // the container's stop (server/index.mts)
            }
            const feed = lateFeed();
            held.resolve(feed);
            await settle(() => feed.left > 0 || captures().length > 1, 'the move settles');
            await sleep(300);
            assert.deepEqual(inputs(), [url.A(101)], 'nothing started on the backup');
            assert.equal(feed.left, 1, 'the late subscription is given back');
            assert.ok(!activeFor(s.id));
            if (how === 'cancel') {
                assert.notEqual(recordings.getById(rec.id)?.segment_state, 'capturing', 'the recording is not left capturing');
                assert.equal(scheduled.getById(s.id).status, 'cancelled', 'not overwritten later');
            } else {
                // 0490: a stop before the end leaves it to the next start, which continues it in a new epoch.
                assert.equal(recordings.getById(rec.id).segment_state, 'capturing', 'left for the next start to resume');
                assert.equal(scheduled.getById(s.id).status, 'recording');
            }
        } finally {
            await held.restore();
        }
    });
}

test('D2: the recording is deleted while it moves to the backup - nothing starts again, the late feed is released, no row comes back', async () => {
    const held = await holdBackupFeed();
    try {
        setBehaviour(url.A(101), 'refuses');
        const s = due();
        await until(() => held.asked, 'the backup feed is awaited');
        const [rec] = rowsOf(s.id);
        await engine.deleteRecording(rec.id);
        assert.equal(recordings.getById(rec.id), null);
        assert.notEqual(scheduled.getById(s.id).status, 'recording', 'the schedule is settled at once');
        const settled = scheduled.getById(s.id).status;
        const feed = lateFeed();
        held.resolve(feed);
        // The move's outcome is either a release or a spawn: wait for one, not for a time.
        await settle(() => feed.left > 0 || captures().length > 1 || activeFor(s.id), 'the move settles');
        await sleep(300);
        assert.deepEqual(inputs(), [url.A(101)], 'nothing started on the backup');
        assert.equal(feed.left, 1, 'the late subscription is given back');
        assert.ok(!activeFor(s.id));
        assert.deepEqual(rowsOf(s.id), [], 'no row comes back');
        assert.equal(scheduled.getById(s.id).status, settled, 'not overwritten later');
        assert.equal(fs.existsSync(rec.work_dir), false, 'its work folder is gone');
    } finally {
        await held.restore();
    }
});

/** Hold the settings read continuePart makes once the primary has failed; returns the release, once held. */
async function holdTheMovesSettings(real) {
    let release = null;
    db.settings.get = function (...a) {
        if (!release && new Error().stack.includes('continuePart')) {
            return new Promise(resolve => { release = () => resolve(real.apply(this, a)); });
        }
        return real.apply(this, a);
    };
    await engine.tick();
    // Not until(): a tick would await the held continuation itself.
    await settle(() => release, 'the move is reading its settings');
    return release;
}

test('D2: the recording is deleted while its move reads its settings - it starts nothing and no row comes back', async () => {
    const real = db.settings.get;
    setBehaviour(url.A(101), 'refuses');
    const s = due();
    try {
        const release = await holdTheMovesSettings(real);
        const [rec] = rowsOf(s.id);
        await engine.deleteRecording(rec.id);
        const settled = scheduled.getById(s.id).status;
        assert.notEqual(settled, 'recording');
        release();
        await sleep(1000);
        assert.deepEqual(inputs(), [url.A(101)]);
        assert.deepEqual(rowsOf(s.id), []);
        assert.equal(scheduled.getById(s.id).status, settled);
    } finally {
        db.settings.get = real;
    }
});

// #285: a recording deleted while it waits to continue was settled by finishSchedule, which counts only 'completed' rows
// (a segmented row is 'recording' until its MP4): its schedule failed, "no part recorded anything", with a failure notice,
// even with segments recorded. It now ends as deleting it while it captures does (endSegmentCapture).
/** Count the failure notices sent for schedule `id` while `run` runs. */
async function failureNotices(id, run) {
    const notify = load('services/notify.mts');
    const real = notify.recordingFailed;
    let sent = 0;
    replaceExport(notify, 'recordingFailed', (schedule, ...rest) => { if (schedule?.id === id) sent++; return real(schedule, ...rest); });
    try { await run(); } finally { replaceExport(notify, 'recordingFailed', real); }
    return sent;
}
/** A recording on Strong8K that ended early (as `kind`) and now waits for Trex or Dream4K, both busy. */
async function waitingToContinue(kind) {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), kind);
    const s = due();
    await viewerOn(B.id);
    await viewerOn(C.id);
    await until(() => captures().length === 1 && rowsOf(s.id).length === 1 && !activeFor(s.id), 'waiting to continue');
    return { s, rec: rowsOf(s.id)[0] };
}

test('#285: a recording deleted while it waits to continue, with segments, completes its schedule as an active delete does', async () => {
    const { s, rec } = await waitingToContinue('dies');
    assert.ok(segments.archiveSegmentCount(rec.work_dir) > 0, 'it recorded something before its provider died');
    const sent = await failureNotices(s.id, () => engine.deleteRecording(rec.id));
    const now = scheduled.getById(s.id);
    assert.equal(now.status, 'completed', `settled as: ${now.status}, "${now.error}"`);
    assert.equal(now.error, null, 'no failure text');
    assert.equal(sent, 0, 'no failure notice');
    assert.equal(recordings.getById(rec.id), null);
    await sleep(300);
    assert.equal(captures().length, 1, 'nothing continues it');
});

test('#285: a recording deleted while it waits to continue, with nothing recorded, fails as an active delete does', async () => {
    const { s, rec } = await waitingToContinue('refuses');
    assert.equal(segments.archiveSegmentCount(rec.work_dir), 0);
    const sent = await failureNotices(s.id, () => engine.deleteRecording(rec.id));
    const now = scheduled.getById(s.id);
    assert.equal(now.status, 'failed');
    assert.match(now.error, /^Recording failed \(exit code [^)]*\)$/, 'endSegmentCapture\'s wording');
    assert.equal(sent, 1, 'the failure notice, as for any failed recording');
    assert.equal(recordings.getById(rec.id), null);
});

test('F3: cancel while the move reads its settings - it starts nothing', async () => {
    const real = db.settings.get;
    setBehaviour(url.A(101), 'refuses');
    const s = due();
    try {
        const release = await holdTheMovesSettings(real);
        await engine.cancelScheduled(s.id);
        release();
        await sleep(1000);
        assert.deepEqual(inputs(), [url.A(101)]);
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
    } finally {
        db.settings.get = real;
    }
});

// #217 (0440 Codex round 1, high): a recording waiting for a provider ended once its stored stop passed, though the score
// feed still said the game was on (only running captures checked their game). It must check first.
test('#217: a recording waiting for a provider past the guide end keeps waiting while its game is live, then continues', async () => {
    tuning.endGraceMs = 0;
    setBehaviour(url.A(101), 'dies');
    // #358: no Settings padding, so no safety net past the guide end while its game is unknown: only the live game keeps it
    const settingsDb = load('db.mts').settings;
    await settingsDb.update({ defaultPostBufferMin: 0 });
    await engine.tick();
    const now = Date.now();
    const s = due({ windowMs: 2000 });
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run('espn:afl:wait', s.id);
    const scores = load('services/sportsDashboard.mts').store();
    const live = () => scores.ingest([{ id: 'espn:afl:wait', league: 'AFL', title: 'Collingwood v Carlton', start: now - 30 * 60000, end: null,
        session: null, circuit: null, format: null, competitors: [],
        snapshot: { state: 'live', progress: {}, scores: null, situation: null } }], Date.now());
    const onB = await viewerOn(B.id);
    const onC = await viewerOn(C.id);
    await engine.tick();
    await settle(() => rowsOf(s.id).length === 1 && !activeFor(s.id), 'its capture ended');
    await viewerOn(A.id); // #558: else the one that died is tried again
    const [rec] = rowsOf(s.id);
    assert.equal(scheduled.getById(s.id).event_stop, null, 'no answer yet while it ran: the feed is first heard while it waits');
    while (Date.now() < s.program_end + 1500) { live(); await engine.tick(); await sleep(100); }
    assert.equal(scheduled.getById(s.id).status, 'recording', 'still waiting past the guide end: the game is on');
    assert.equal(recordings.getById(rec.id).segment_state, 'capturing', 'its capture is not ended');
    await transcodeSession.removeSession(onC.id);
    await until(() => captures().length === 2, 'continued once Dream4K is free');
    assert.equal(inputs()[1], url.C(7001));
    assert.equal(lastOut(captures()[1]), epochOut(rec, 2), 'in the same recording');
    assert.equal(rowsOf(s.id).length, 1);
    void onB;
    await settingsDb.update({ defaultPostBufferMin: 5 });
});

// 2-RECORDING F8: whatever it first waited for stayed as its reason, also in "Not recorded. ..." when it was missed.
test('a waiting recording gives the reason it waits for now, not its first', async () => {
    const viewers = [await viewerOn(A.id), await viewerOn(B.id), await viewerOn(C.id)];
    const s = due();
    const winner = scheduled.setStatus(due().id, 'cancelled');
    scheduled.setStatus(s.id, 'waiting', { error: 'Clashes with “Another”, which is recording.', clash_winner: winner.id });
    const keepWatching = () => { for (const v of viewers) v.lastAccess = Date.now(); };
    keepWatching();
    await engine.tick();
    assert.equal(scheduled.getById(s.id).status, 'waiting');
    assert.match(scheduled.getById(s.id).error, /a viewer is using/);
    assert.equal(scheduled.getById(s.id).clash_winner, null, 'it no longer waits for that recording');
});

// 2-RECORDING F7: the stop for a viewer noted "nothing missed at the start" over what had been.
test('a recording that started late and is then stopped for a viewer still says how much of the start it missed', async () => {
    const s = due();
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_start = ? WHERE id = ?').run(Date.now() - 12 * 60000, s.id);
    await until(() => rowsOf(s.id).length === 1 && captures().length === 1, 'recording');
    const late = rowsOf(s.id)[0].missed_start_ms;
    assert.ok(late >= 12 * 60000, `noted at the start (${late})`);
    assert.equal(await engine.stopForViewer(s.id), true);
    assert.equal(rowsOf(s.id)[0].missed_start_ms, late);
    assert.equal(rowsOf(s.id)[0].is_partial, 1);
});

test('nothing this feature logged or stored carries a URL', () => {
    for (const line of logLines.filter(l => l.startsWith('[Recordings]') || l.startsWith('[Providers]'))) noUrl(line, 'log');
    for (const r of engine.listRecordings()) noUrl(r.error || '', `recording #${r.id}`);
    for (const s of scheduled.listAll()) noUrl(s.error || '', `schedule #${s.id}`);
});
