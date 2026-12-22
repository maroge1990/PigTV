const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

// #12 (D-28: one connection, one stream; same-channel recordings share it; clashes are shown, never silent).
// The real engine, coordinator and shared ingest over a sandboxed database and a fake MPEG-TS provider on local
// HTTP; ffmpeg is a script that copies its input. At the default cap of one recording: a second recording of the
// same channel joins the first's connection instead of being held; another channel waits with the slot as its
// reason and, if never started, is missed with that reason; the schedule list and the schedule answer name clashes.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-clash-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db');
const sqlite = load('db/sqlite');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const ingest = load('services/ingest.mts');
const coordinator = load('services/streamCoordinator.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');
const perf = require(path.join(__dirname, 'helpers', 'perf'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(cond, label, ms = 10000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await cond()) return; await engine.tick(); await sleep(50); }
    assert.fail(`timed out waiting for: ${label}`);
}

// ---- the provider: MPEG-TS packets with a running counter, a PAT every 20 ----------------
let connections = {};
const sent = {}; // path -> every byte sent on its FIRST connection
let seq = 0;
function packet(pid, n) {
    const p = Buffer.alloc(188, 0xff);
    p[0] = 0x47; p[1] = (pid === 0 ? 0x40 : 0) | ((pid >> 8) & 0x1f); p[2] = pid & 0xff; p[3] = 0x10 | (n & 0x0f);
    p.writeUInt32BE(n, 4);
    return p;
}
let server, base;

// ---- ffmpeg: stdin to the output file when reading pipe:0; else a growing file -----------
const argsLog = path.join(sandbox, 'ffmpeg-args.log');
const FFMPEG = path.join(sandbox, 'ffmpeg-fake');
fs.writeFileSync(FFMPEG, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
const out = args[args.length - 1];
if (args[args.indexOf('-i') + 1] === 'pipe:0') {
  const file = fs.createWriteStream(out);
  process.stdin.pipe(file);
  process.stdin.on('end', () => file.end(() => process.exit(0)));
} else {
  fs.writeFileSync(out, Buffer.alloc(4000));
  setInterval(() => fs.appendFileSync(out, Buffer.alloc(500)), 50);
  process.stdin.on('data', d => { if (String(d).includes('q')) process.exit(0); });
}
`);
fs.chmodSync(FFMPEG, 0o755);
const captures = () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);

let A;
before(async () => {
    server = http.createServer((req, res) => {
        const p = req.url;
        connections[p] = (connections[p] || 0) + 1;
        if (p.startsWith('/html')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>' + 'x'.repeat(4000)); }
        if (p.startsWith('/dies') && connections[p] > 1) { req.socket.destroy(); return; } // gone for good
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        const first = connections[p] === 1;
        if (first) sent[p] = [];
        const timer = setInterval(() => {
            const chunk = Buffer.concat(Array.from({ length: 30 }, () => { const n = seq++; return packet(n % 20 === 0 ? 0 : 256, n); }));
            if (first) sent[p].push(chunk);
            res.write(chunk);
        }, 20);
        if (p.startsWith('/dies')) setTimeout(() => { clearInterval(timer); req.socket.destroy(); }, 400);
        res.on('close', () => clearInterval(timer));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;

    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/list.m3u' });
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', 0, ?, ?, ?)`);
    item.run(`${A.id}:pos_1`, A.id, 'pos_1', 'Fox Footy', 1, 'ff', `${base}/ff.ts`);
    item.run(`${A.id}:pos_2`, A.id, 'pos_2', 'Fox League', 2, 'fl', `${base}/fl.ts`);
    item.run(`${A.id}:pos_3`, A.id, 'pos_3', 'Odd', 3, 'odd', `${base}/html`);
    item.run(`${A.id}:pos_4`, A.id, 'pos_4', 'Shaky', 4, 'shaky', `${base}/dies.ts`);
    await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0, maxConcurrentRecordings: 1,
        maxProviderStreams: 1, sharedIngestEnabled: true });
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: 'ffprobe' });
    engine.shutdown();
});

afterEach(async () => {
    await engine.stopAllActive(3000);
    for (const s of scheduled.listUpcoming()) { await engine.cancelScheduled(s.id); scheduled.setStatus(s.id, 'cancelled'); }
    for (const id of [...coordinator._prompts.keys()]) coordinator.clearPrompt(id);
    ingest.closeAll('test over');
    connections = {};
    try { fs.unlinkSync(argsLog); } catch { /* none */ }
    await db.settings.update({ sharedIngestEnabled: true, maxConcurrentRecordings: 1, maxProviderStreams: 1 });
});

after(() => {
    server?.closeAllConnections?.(); server?.close();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});

let n = 0;
function schedule(item = 'pos_1', stable = 'ff', { startIn = -1000, lengthMs = 60000, pre = 0, post = 0 } = {}) {
    const now = Date.now();
    return scheduled.create({ title: `Show ${++n}`, description: null, source_id: A.id, channel_item_id: item, channel_stable_id: stable,
        channel_name: item, channel_logo: null, program_start: now + startIn, program_end: now + startIn + lengthMs,
        pre_buffer_min: pre, post_buffer_min: post, created_by: 1, created_at: now });
}
const statusOf = (s) => scheduled.getById(s.id).status;

test('at the default cap of one, a second recording of the same channel joins the first\'s connection', async () => {
    const one = schedule();
    await until(() => recordings.listBySchedule(one.id)[0]?.status === 'recording', 'first');
    const two = schedule();
    await until(() => recordings.listBySchedule(two.id)[0]?.status === 'recording', 'second, not held by the cap', 5000);
    assert.equal(connections['/ff.ts'], 1, 'one provider connection for both');
});

test('another channel at the cap waits, naming the recording it clashes with', async () => {
    const one = schedule();
    await until(() => recordings.listBySchedule(one.id)[0]?.status === 'recording', 'first');
    const other = schedule('pos_2', 'fl');
    await until(() => statusOf(other) === 'waiting', 'waiting, not silently scheduled', 3000);
    // D-42 (0410): the reason names the one that wins (before 0410: "Another recording is using the recording slot.")
    assert.equal(scheduled.getById(other.id).error, `Clashes with “${one.title}”, which is recording.`);
    assert.equal(connections['/fl.ts'] || 0, 0);
    await engine.cancelScheduled(one.id);
    await until(() => recordings.listBySchedule(other.id)[0]?.status === 'recording', 'starts once the slot is free');
});

// 2-RECORDING F6: a saved 0 or blank counted as two, though one is the default everywhere else.
test('a recording limit saved as 0 or blank is the default of one', async () => {
    const a = schedule('pos_1', 'ff', { startIn: 3600000, lengthMs: 3600000 });
    const b = schedule('pos_2', 'fl', { startIn: 3600000, lengthMs: 3600000 });
    for (const maxConcurrentRecordings of [1, 0, null, '0', ' ', '', '1', -2, 'two', 'Infinity', '1e309']) {
        const settings = { ...await db.settings.get(), maxConcurrentRecordings, maxProviderStreams: 3 };
        assert.deepEqual(engine.listScheduled({ settings }).find(r => r.id === a.id).conflictsWith, [b.id], JSON.stringify(maxConcurrentRecordings));
    }
});

test('a recording limit saved as the text 0 or a blank still records one at a time', async () => {
    for (const maxConcurrentRecordings of ['0', ' ']) {
        await db.settings.update({ maxConcurrentRecordings });
        const one = schedule();
        await until(() => recordings.listBySchedule(one.id)[0]?.status === 'recording', JSON.stringify(maxConcurrentRecordings), 5000);
        await engine.cancelScheduled(one.id);
    }
});

// Codex round 2 (mediums): a first part whose folder could not be made was tried again as a resume is: at once, and past the limit.
async function whileNoEpochFolder(run) {
    const real = fs.mkdirSync;
    let refused = 0;
    fs.mkdirSync = (p, ...a) => { if (/[\\/]rec-\d+[\\/]e\d+$/.test(p)) { refused++; throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); } return real(p, ...a); };
    try { await run(() => refused); } finally { fs.mkdirSync = real; }
}

// Codex round 3 (medium): a first start still opened the feed before it knew that its folder could be made.
test('a recording whose folders cannot be made waits without opening the provider, and starts once they can', async () => {
    const s = schedule();
    const real = fs.mkdirSync;
    fs.mkdirSync = (p, ...a) => { if (/[\\/]e1$/.test(p)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return real(p, ...a); };
    try { await engine.tick(); await engine.tick(); } finally { fs.mkdirSync = real; }
    assert.equal(connections['/ff.ts'] || 0, 0, 'the provider is not opened');
    assert.equal(scheduled.getById(s.id).error, 'Appdata is full.');
    await until(() => engine._activeEntry(s.id), 'it starts');
});

test('a first part that could not start is tried again in a later tick, its folder made before its feed is opened', async () => {
    const one = schedule();
    await whileNoEpochFolder(async (refused) => {
        await engine.tick();
        assert.equal(refused(), 1, 'one try in a tick');
        assert.equal(connections['/ff.ts'], 1);
        ingest.closeAll('gone');
        await sleep(5);
        await engine.tick();
        assert.equal(refused(), 2, 'tried again in the next');
        assert.equal(connections['/ff.ts'], 1, 'without opening the provider first');
    });
    await until(() => engine._activeEntry(one.id), 'recording once it can');
});

test('a first part that could not start waits for a slot at the limit, or joins the recording of its channel', async () => {
    await db.settings.update({ maxConcurrentRecordings: 2, maxProviderStreams: 2 });
    const one = schedule();
    await until(() => engine._activeEntry(one.id), 'first');
    const other = schedule('pos_2', 'fl'), same = schedule();
    await whileNoEpochFolder(() => engine.tick());
    for (const s of [other, same]) assert.ok(engine._continuations.has(s.id), 'queued');
    await db.settings.update({ maxConcurrentRecordings: 1 });
    await sleep(5);
    await engine.tick();
    assert.ok(engine._activeEntry(same.id), 'the same channel joins');
    assert.ok(!engine._activeEntry(other.id), 'another channel waits');
    await engine.cancelScheduled(one.id);
    await engine.cancelScheduled(same.id);
    await until(() => engine._activeEntry(other.id), 'and records once the slot is free');
});

// Codex round 3 (medium): the folder is made before the feed is awaited; a crash in that wait left an empty one, taken for a start.
test('after a restart, a recording with only an empty part folder still waits for a slot', async () => {
    const segments = load('services/recordingSegments.mts');
    const s = schedule('pos_2', 'fl');
    const rec = recordings.create({ scheduled_id: s.id, title: s.title, channel_name: s.channel_name, channel_logo: null, source_id: A.id,
        channel_item_id: 'pos_2', file_path: '', started_at: Date.now(), part: 1 });
    const workDir = segments.workDirFor(rec.id);
    fs.mkdirSync(path.join(workDir, 'e1'), { recursive: true });
    recordings.setSegmentFields(rec.id, { work_dir: workDir, file_path: path.join(workDir, 'recording.m3u8'), segment_state: 'capturing' });
    scheduled.setStatus(s.id, 'recording', { recording_id: rec.id });
    engine._reconcileOnStartup();
    assert.equal(engine._continuations.get(s.id).notStarted, true);
    fs.writeFileSync(path.join(workDir, 'e1', 'a000000.ts.tmp'), 'x');
    engine._reconcileOnStartup();
    assert.equal(engine._continuations.get(s.id).notStarted, false, 'one that wrote something had started');
});

test('a recording held for the slot all programme is missed with that reason', async () => {
    const one = schedule('pos_1', 'ff', { lengthMs: 120000 });
    await until(() => recordings.listBySchedule(one.id)[0]?.status === 'recording', 'first');
    const other = schedule('pos_2', 'fl', { lengthMs: 1500 });
    await until(() => statusOf(other) === 'waiting', 'waiting');
    await until(() => statusOf(other) === 'missed', 'missed when its window passes', 6000);
    assert.equal(scheduled.getById(other.id).error, `Not recorded. Clashes with “${one.title}”, which is recording.`);
});

test('the schedule list names clashes: other channels at once over the limit, back-to-back padding too; not one channel', async () => {
    const a = schedule('pos_1', 'ff', { startIn: 3600000, lengthMs: 3600000 });
    const sameChannel = schedule('pos_1', 'ff', { startIn: 3600000, lengthMs: 2400000 }); // with a: one channel, one connection
    const b = schedule('pos_2', 'fl', { startIn: 5400000, lengthMs: 3600000 });
    // Back-to-back on two channels: 1 min before and 5 min after overlap by 6 minutes.
    const c = schedule('pos_1', 'ff', { startIn: 4 * 3600000, lengthMs: 3600000, pre: 1, post: 5 });
    const d = schedule('pos_2', 'fl', { startIn: 5 * 3600000, lengthMs: 3600000, pre: 1, post: 5 });
    const list = new Map(engine.listScheduled({ settings: await db.settings.get() }).map(r => [r.id, r]));
    assert.deepEqual(list.get(a.id).conflictsWith, [b.id]);
    assert.deepEqual(list.get(sameChannel.id).conflictsWith, [b.id]);
    assert.deepEqual(list.get(b.id).conflictsWith, [a.id, sameChannel.id]);
    assert.deepEqual(list.get(c.id).conflictsWith, [d.id]);
    assert.deepEqual(list.get(d.id).conflictsWith, [c.id]);
    // Room for two channels: no clash.
    await db.settings.update({ maxConcurrentRecordings: 2, maxProviderStreams: 2 });
    const roomy = engine.listScheduled({ settings: await db.settings.get() });
    assert.ok(roomy.every(r => r.conflictsWith === undefined), 'two connections and two slots: nothing clashes');
    // The cap alone still limits it.
    await db.settings.update({ maxConcurrentRecordings: 1, maxProviderStreams: 2 });
    assert.deepEqual(engine.listScheduled({ settings: await db.settings.get() }).find(r => r.id === a.id).conflictsWith, [b.id]);
});

test('scheduling answers with the clash (POST /api/recordings/schedule)', async () => {
    const express = require(path.join(sandbox, 'node_modules', 'express'));
    const app = express();
    app.use(express.json());
    app.use('/api/recordings', load('routes/recordings.mts').default);
    const token = load('auth').generateToken(await db.users.create({ username: 'owner', role: 'admin' }));
    const web = app.listen(0, '127.0.0.1');
    await once(web, 'listening');
    try {
        const at = Date.now() + 7200000;
        const post = async (channelItemId) => {
            const r = await fetch(`http://127.0.0.1:${web.address().port}/api/recordings/schedule`, {
                method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
                body: JSON.stringify({ sourceId: A.id, channelItemId, channelName: channelItemId, title: channelItemId,
                    programStart: at, programEnd: at + 3600000, preBufferMin: 0, postBufferMin: 0 })
            });
            assert.equal(r.status, 201);
            return r.json();
        };
        const first = await post('pos_1');
        assert.equal(first.conflictsWith, undefined, 'nothing to clash with yet');
        const second = await post('pos_2');
        assert.deepEqual(second.conflictsWith, [first.id]);
    } finally {
        web.close();
    }
});

test('#133: after the channel\'s URL changes, a second recording at the cap waits instead of opening a connection', async () => {
    const one = schedule();
    await until(() => recordings.listBySchedule(one.id)[0]?.status === 'recording', 'first');
    sqlite.getDb().prepare('UPDATE playlist_items SET stream_url = ? WHERE id = ?').run(`${base}/ff2.ts`, `${A.id}:pos_1`);
    try {
        const two = schedule();
        await until(() => statusOf(two) === 'waiting', 'waiting for the slot', 3000);
        assert.equal(scheduled.getById(two.id).error, 'Another recording is using the recording slot.');
        for (let i = 0; i < 5; i++) { await engine.tick(); await sleep(50); }
        assert.equal(connections['/ff2.ts'] || 0, 0, 'no second provider connection');
        assert.equal(statusOf(two), 'waiting');
    } finally {
        sqlite.getDb().prepare('UPDATE playlist_items SET stream_url = ? WHERE id = ?').run(`${base}/ff.ts`, `${A.id}:pos_1`);
    }
});

test('#135: with shared ingest off, two overlapping recordings of one channel clash (each needs a connection)', async () => {
    await db.settings.update({ sharedIngestEnabled: false });
    const a = schedule('pos_1', 'ff', { startIn: 3600000, lengthMs: 3600000 });
    const b = schedule('pos_1', 'ff', { startIn: 5400000, lengthMs: 3600000 });
    const list = new Map(engine.listScheduled({ settings: await db.settings.get() }).map(r => [r.id, r]));
    assert.deepEqual(list.get(a.id).conflictsWith, [b.id]);
    assert.deepEqual(list.get(b.id).conflictsWith, [a.id]);
});

test('#136: an enabled backup that carries neither channel does not hide a clash on a one-connection primary', async () => {
    await db.settings.update({ maxConcurrentRecordings: 2, maxProviderStreams: 1 });
    const backup = await db.sources.create({ type: 'm3u', name: 'Unrelated', url: 'http://backup.invalid/list.m3u', role: 'backup' });
    try {
        const a = schedule('pos_1', 'ff', { startIn: 3600000, lengthMs: 3600000 });
        const b = schedule('pos_2', 'fl', { startIn: 3600000, lengthMs: 3600000 });
        const list = new Map(engine.listScheduled({ settings: await db.settings.get() }).map(r => [r.id, r]));
        assert.deepEqual(list.get(a.id).conflictsWith, [b.id]);
        assert.deepEqual(list.get(b.id).conflictsWith, [a.id]);
    } finally {
        await db.sources.delete(backup.id);
    }
});

test('#134: the clash list over 800 heavily overlapping schedules is quick', perf, async () => {
    const d = sqlite.getDb();
    const now = Date.now() + 86400000;
    const insert = d.transaction(() => {
        for (let i = 0; i < 800; i++) {
            const channel = i % 2 ? ['pos_1', 'ff'] : [`pos_x${i % 40}`, `x${i % 40}`];
            scheduled.create({ title: `Bulk ${i}`, description: null, source_id: A.id, channel_item_id: channel[0], channel_stable_id: channel[1],
                channel_name: channel[0], channel_logo: null, program_start: now + i * 1000, program_end: now + 7200000 + i * 1000,
                pre_buffer_min: 1, post_buffer_min: 5, created_by: 1, created_at: now });
        }
    });
    insert();
    const settings = await db.settings.get();
    const began = process.hrtime.bigint();
    const list = engine.listScheduled({ settings });
    const ms = Number(process.hrtime.bigint() - began) / 1e6;
    assert.ok(list.filter(r => r.conflictsWith).length > 700, 'they clash');
    assert.ok(list.every(r => !r.conflictsWith || r.conflictsWith.length <= 10), 'at most ten ids each');
    assert.ok(ms < 400, `800 schedules took ${ms.toFixed(0)} ms`);
});

test('#138: 799 overlapping schedules on one channel and one on another: the clash list is quick', perf, async () => {
    const d = sqlite.getDb();
    const now = Date.now() + 3 * 86400000;
    d.transaction(() => {
        for (let i = 0; i < 799; i++) {
            scheduled.create({ title: `Same ${i}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 'ff',
                channel_name: 'pos_1', channel_logo: null, program_start: now + i * 1000, program_end: now + 7200000 + i * 1000,
                pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
        }
    })();
    const lone = schedule('pos_2', 'fl', { startIn: 3 * 86400000, lengthMs: 9000000 });
    const began = process.hrtime.bigint();
    const list = engine.listScheduled({ settings: await db.settings.get() });
    const ms = Number(process.hrtime.bigint() - began) / 1e6;
    assert.equal(list.find(r => r.id === lone.id).conflictsWith.length, 10);
    assert.ok(list.filter(r => r.title.startsWith('Same ') && r.conflictsWith?.[0] === lone.id).length > 790, 'each lists the lone one');
    assert.ok(ms < 400, `800 schedules took ${ms.toFixed(0)} ms`);
});

test('#137: a join-only start is given the running recording\'s ingest, not a viewer\'s on another provider', async () => {
    const B = await db.sources.create({ type: 'm3u', name: 'Backup', url: 'http://backup.invalid/list.m3u', role: 'backup', priority: 1 });
    const d = sqlite.getDb();
    d.prepare('INSERT INTO backup_channels (source_id, stream_id, name, url_data) VALUES (?, ?, ?, ?)').run(B.id, '5001', 'Backup Footy', `${base}/ff-backup.ts`);
    d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
               VALUES (?, 'ff', ?, '5001', 'exact', 'auto', 1, 100, ?)`).run(A.id, B.id, Date.now());
    const subs = [];
    try {
        const settings = await db.settings.get();
        const s = schedule();
        const sub = async (providerId, url) => {
            const feed = await ingest.subscribe({ pool: coordinator.poolOf(providerId), url, channelKey: null, userAgent: 'test',
                providerId, purpose: 'test', channel: 'Fox Footy', providerName: null });
            subs.push(feed);
            await until(() => ingest.liveFor(coordinator.poolOf(providerId), url), 'live');
        };
        await sub(A.id, `${base}/ff.ts`);            // a viewer on the primary
        await sub(B.id, `${base}/ff-backup.ts`);     // the running recording's ingest on the backup
        const backupKey = ingest.keyOf(coordinator.poolOf(B.id), `${base}/ff-backup.ts`);
        const choice = await engine._chooseProvider(s, settings, backupKey);
        const given = choice.route.candidates[choice.index];
        assert.equal(given.url, `${base}/ff-backup.ts`, 'the promised ingest');
        assert.equal(choice.verdict.allowed, true);
        await engine.cancelScheduled(s.id);
    } finally {
        for (const f of subs) { try { f.leave(); } catch { /* gone */ } }
        d.prepare('DELETE FROM channel_links WHERE backup_source_id = ?').run(B.id);
        await db.sources.delete(B.id);
    }
});

// #12 (D-42, 0410): in a clash the recording scheduled first wins and keeps the connection; the other waits, flagged,
// until someone chooses it instead or cancels the winner. Before 0410 whichever started first took the connection.
test('D-42: the one scheduled first wins, even when the other one starts earlier', async () => {
    const first = schedule('pos_1', 'ff', { startIn: 1500 });
    const later = schedule('pos_2', 'fl', { startIn: -1000 });
    await engine.tick();
    assert.equal(statusOf(later), 'waiting', 'a free connection now is not taken from the one scheduled first');
    assert.equal(scheduled.getById(later.id).error, `Clashes with “${first.title}”, which was scheduled first.`);
    assert.equal(connections['/fl.ts'] || 0, 0);
    const listed = new Map(engine.listScheduled({ settings: await db.settings.get() }).map(r => [r.id, r]));
    assert.deepEqual(listed.get(later.id).beatenBy, [first.id]);
    assert.equal(listed.get(first.id).beatenBy, undefined);
    await until(() => recordings.listBySchedule(first.id)[0]?.status === 'recording', 'the first one records when due');
    assert.equal(statusOf(later), 'waiting');
});

test('D-42: choosing the other one makes it win; a running recording is never stopped by a choice', async () => {
    const first = schedule('pos_1', 'ff', { startIn: 1500 });
    const later = schedule('pos_2', 'fl', { startIn: -1000 });
    await engine.tick();
    assert.equal(statusOf(later), 'waiting');
    const chosen = engine.chooseScheduled(later.id, await db.settings.get());
    assert.equal(chosen.beatenBy, undefined);
    assert.equal(chosen.status, 'scheduled', 'no longer waiting on the clash');
    await until(() => recordings.listBySchedule(later.id)[0]?.status === 'recording', 'the chosen one records');
    await until(() => statusOf(first) === 'waiting', 'the first one now waits', 4000);
    assert.equal(scheduled.getById(first.id).error, `Clashes with “${later.title}”, which is recording.`);
    assert.equal(engine.chooseScheduled(later.id), null, 'a started recording cannot be chosen');
    // choosing the waiting one back does not stop the one recording
    engine.chooseScheduled(first.id, await db.settings.get());
    await engine.tick();
    assert.equal(recordings.listBySchedule(later.id)[0]?.status, 'recording');
    assert.equal(statusOf(first), 'waiting');
});

test('D-42: a schedule that loses its clash all programme is missed, saying which one won', async () => {
    const first = schedule('pos_1', 'ff', { startIn: 500, lengthMs: 120000 });
    const later = schedule('pos_2', 'fl', { startIn: -1000, lengthMs: 2500 });
    await until(() => statusOf(later) === 'missed', 'missed when its window passes', 8000);
    assert.equal(scheduled.getById(later.id).error, `Not recorded. Clashes with “${first.title}”, which is recording.`, 'the reason follows the winner');
    assert.equal(connections['/fl.ts'] || 0, 0);
});

// 1.18.0 (Codex fix check, medium): the choice names the winners the viewer was asked about; if another device changed
// them meanwhile nothing is chosen (409 clashChanged with the current winners), and the right ones are chosen at once.
test('1.18.0: POST choose/checked { beatenBy } chooses only over the winners named; changed winners answer 409 clashChanged', async () => {
    const express = require(path.join(sandbox, 'node_modules', 'express'));
    const app = express();
    app.use(express.json());
    app.use('/api/recordings', load('routes/recordings.mts').default);
    const token = load('auth').generateToken(await db.users.create({ username: `checker${n}`, role: 'admin' }));
    const web = app.listen(0, '127.0.0.1');
    await once(web, 'listening');
    try {
        const first = schedule('pos_1', 'ff', { startIn: 3600000 });
        const later = schedule('pos_2', 'fl', { startIn: 3600000 });
        const post = (id, beatenBy) => fetch(`http://127.0.0.1:${web.address().port}/api/recordings/scheduled/${id}/choose/checked`, {
            method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ beatenBy }) });
        const stale = await post(later.id, [first.id + 1000]);
        assert.equal(stale.status, 409);
        assert.deepEqual(await stale.json(), { error: 'That clash has changed. Look at it again, then choose.', code: 'clashChanged', beatenBy: [first.id] });
        const settings = await db.settings.get();
        assert.deepEqual(engine.listScheduled({ settings }).find(x => x.id === later.id).beatenBy, [first.id], 'nothing chosen');
        const ok = await post(later.id, [first.id]);
        assert.equal(ok.status, 200);
        assert.deepEqual(engine.listScheduled({ settings }).find(x => x.id === first.id).beatenBy, [later.id], 'chosen over the one named');
        assert.equal((await post(999999, [])).status, 410, 'unknown: gone');
    } finally {
        web.close();
    }
});

// 0411 (0410 Codex round 1, three high).
test('0411: with a backup enabled, the provider limit alone never holds a recording (a backup may carry it)', async () => {
    await db.settings.update({ maxConcurrentRecordings: 2, maxProviderStreams: 1 });
    const backup = await db.sources.create({ type: 'm3u', name: 'Spare', url: 'http://backup.invalid/list.m3u', role: 'backup' });
    try {
        const first = schedule('pos_1', 'ff', { startIn: 3600000 });
        const later = schedule('pos_2', 'fl', { startIn: 3600000 });
        const list = new Map(engine.listScheduled({ settings: await db.settings.get() }).map(r => [r.id, r]));
        assert.deepEqual(list.get(later.id).conflictsWith, [first.id], 'still said, as a warning (#136)');
        assert.equal(list.get(later.id).beatenBy, undefined, 'but never held: the backup may have room');
        // the recording limit still holds it
        await db.settings.update({ maxConcurrentRecordings: 1 });
        const capped = engine.listScheduled({ settings: await db.settings.get() }).find(r => r.id === later.id);
        assert.deepEqual(capped.beatenBy, [first.id]);
    } finally {
        await db.sources.delete(backup.id);
    }
});

test('0411: a winner that finishes before the loser\'s window ends does not release it into a part recording', async () => {
    const first = schedule('pos_1', 'ff', { startIn: -1000, lengthMs: 1800 });
    const later = schedule('pos_2', 'fl', { startIn: -500, lengthMs: 5000 });
    await until(() => recordings.listBySchedule(first.id)[0]?.status === 'recording', 'the first one records');
    await until(() => statusOf(later) === 'waiting', 'the later one waits');
    await until(() => ['completed', 'failed'].includes(statusOf(first)), 'the first one ends', 8000);
    await engine.tick();
    assert.equal(statusOf(later), 'waiting', 'still waiting: it never records the part after the winner');
    assert.equal(connections['/fl.ts'] || 0, 0);
    assert.match(scheduled.getById(later.id).error, /^Clashes with “Show \d+”, which (?:recorded instead|was scheduled first)\.$/);
    await until(() => statusOf(later) === 'missed', 'missed when its window passes', 8000);
    assert.equal(connections['/fl.ts'] || 0, 0);
});

test('0411: choosing the other schedule while one is starting stops that start; the chosen one records', async () => {
    const first = schedule('pos_1', 'ff', { startIn: -1000 });
    const later = schedule('pos_2', 'fl', { startIn: 1000 });
    // choose `later` at the moment `first`'s start reads the settings inside startLeased (after the tick decided)
    const real = db.settings.get;
    let chose = false;
    db.settings.get = async function (...a) {
        if (!chose && /startLeased/.test(new Error().stack)) { chose = true; engine.chooseScheduled(later.id); }
        return real.apply(this, a);
    };
    try {
        await engine.tick();
    } finally { db.settings.get = real; }
    assert.ok(chose, 'the start was paused where intended');
    assert.equal(recordings.listBySchedule(first.id).length, 0, 'the start was abandoned');
    assert.equal(statusOf(first), 'waiting');
    assert.equal(scheduled.getById(first.id).error, `Clashes with “${later.title}”, which was chosen instead.`);
    await until(() => recordings.listBySchedule(later.id)[0]?.status === 'recording', 'the chosen one records', 6000);
    assert.equal(statusOf(first), 'waiting');
});

// 0412 (0411 Codex round 2, high): both due in one tick, the second chosen while the first starts: the tick's earlier
// decision was reused and the two held each other, so neither recorded.
test('0412: both due, the other chosen during a start: the chosen one records; they never hold each other', async () => {
    const first = schedule('pos_1', 'ff', { startIn: -2000 });
    const later = schedule('pos_2', 'fl', { startIn: -1000 });
    const real = db.settings.get;
    let chose = false;
    db.settings.get = async function (...a) {
        if (!chose && /startLeased/.test(new Error().stack)) { chose = true; engine.chooseScheduled(later.id); }
        return real.apply(this, a);
    };
    try { await engine.tick(); } finally { db.settings.get = real; }
    assert.ok(chose);
    await until(() => recordings.listBySchedule(later.id)[0]?.status === 'recording', 'the chosen one records', 6000);
    assert.equal(statusOf(first), 'waiting');
    assert.equal(scheduled.getById(later.id).clash_winner ?? null, null, 'no hold left on the chosen one');
});

// 0569 (the owner's call): an event's overrun is shown as a clash, but never held on: a schedule due while the winner
// runs over waits for a free slot (not "Clashes with", no hold) and starts late once the winner stops.
test('a schedule due during another\'s event overrun waits for a slot and starts when it stops', async () => {
    const first = schedule('pos_1', 'ff', { startIn: -1000, lengthMs: 1500 });          // guide end in 0.5 s ...
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET event_stop = ? WHERE id = ?').run(Date.now() + 3000, first.id); // ... runs over, to its event stop
    await until(() => recordings.listBySchedule(first.id)[0]?.status === 'recording', 'the first one records');
    const later = schedule('pos_2', 'fl', { startIn: 800, lengthMs: 20000 });           // due in its overrun
    await until(() => statusOf(later) === 'waiting', 'the second one is due and waits', 4000);
    const row = scheduled.getById(later.id);
    assert.ok(!String(row.error).startsWith('Clashes with'), `waits for a slot, not a clash hold: ${row.error}`);
    assert.equal(row.clash_winner ?? null, null);
    await until(() => recordings.listBySchedule(later.id)[0]?.status === 'recording', 'the second one starts once the first stops at its event stop', 8000);
    assert.equal(recordings.listBySchedule(first.id)[0]?.status === 'recording', false, 'the first has stopped');
});

// #458 (4.4.0, independent review): a show before the game, recorded as the game while the guide had nothing else, held the
// one slot or connection: the game's own booking lost its clash with it and was never recorded.
test('a show or repeat recorded before its game makes way for the game\'s own booking; a viewer\'s own never does', async () => {
    const rules = load('services/recordingRules.mts'), dashboard = load('services/sportsDashboard.mts'), guide = load('services/sportsEvents.mts').stubs;
    const d = sqlite.getDb(), GAME = 'espn:australian-football/afl:1', side = name => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
    let events = [];
    guide.eventsFor = guide.dvrEvents = async () => ({ events });
    dashboard.store();
    for (const [what, cap, mine] of [['one slot', 1, false], ['one connection', 5, false], ['a viewer\'s own', 1, true]]) {
        for (const t of ['recording_rule_hits', 'recording_rules', 'schedule_rule_made', 'schedule_fixture', 'sport_games']) d.prepare(`DELETE FROM ${t}`).run();
        await db.settings.update({ maxConcurrentRecordings: cap, maxProviderStreams: 1 });
        const now = Date.now(), start = now + 69000; // the game's booking starts a minute early: in 9 s, while the show is still on
        dashboard.store().ingestBatch([{ observedAt: now, asked: dashboard.store().nextRead(), game: { id: GAME, league: 'AFL', start, end: null, title: 'Collingwood v Carlton', session: null, circuit: null, format: null,
            competitors: [side('Collingwood'), side('Carlton')], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } } }]);
        const show = schedule('pos_1', 'ff', { startIn: -2000, lengthMs: 70500 }), rule = rules.create({ kind: 'game', gameId: GAME, preBufferMin: 1, postBufferMin: 0 }).rule.id;
        d.prepare('UPDATE scheduled_recordings SET sport_game_id = ?, rule_id = ? WHERE id = ?').run(GAME, mine ? null : rule, show.id);
        if (!mine) d.prepare('INSERT OR REPLACE INTO schedule_rule_made (schedule_id, rule_id) VALUES (?, ?)').run(show.id, rule);
        d.prepare('INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, ?)').run(rule, `game:${GAME}`, show.id, now);
        await until(() => recordings.listBySchedule(show.id)[0]?.status === 'recording', `${what}: the show records`);
        assert.equal(scheduled.getById(show.id).sport_game_id, GAME, `${what}: it follows the game while nothing else is booked`);
        events = [{ id: 'game', kind: 'event', title: 'AFL: Collingwood v Carlton', aliases: [], league: 'AFL', start, end: start + 3600000, channels: [{ sourceId: A.id, id: 'pos_2', stableId: 'fl', name: 'Fox League' }] }];
        await rules.evaluate({ fresh: true });
        const own = scheduled.listUpcoming().find(s => s.rule_id === rule && s.id !== show.id);
        assert.equal(own?.program_start, start, `${what}: the game is booked`);
        await engine.tick();
        if (mine) {
            assert.deepEqual([scheduled.getById(show.id).sport_game_id, scheduled.getById(show.id).program_end], [GAME, show.program_end]);
        } else {
            assert.deepEqual([scheduled.getById(show.id).sport_game_id, recordings.listBySchedule(show.id)[0].sport_game_id], [null, null], `${what}: no recording of the game`);
            assert.equal(recordings.listBySchedule(show.id)[0].status, 'recording', `${what}: it goes on until the game's booking needs its place`);
            assert.equal(engine.followEvent(show.id, show.program_end - 1000), false, `${what}: and follows the game no more`);
            await until(() => recordings.listBySchedule(own.id)[0]?.status === 'recording', `${what}: the game records`, 14000);
            assert.ok(Date.now() < start - 45000, `${what}: from its own start`);
            assert.notEqual(recordings.listBySchedule(show.id)[0].status, 'recording');
            assert.equal(connections['/fl.ts'], 1, `${what}: asked for once`);
        }
        await engine.stopAllActive(3000);
        for (const s of scheduled.listUpcoming()) { await engine.cancelScheduled(s.id); scheduled.setStatus(s.id, 'cancelled'); }
        ingest.closeAll('next'); connections = {};
    }
});
