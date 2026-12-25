const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const { haveFfmpeg } = require('./helpers/loopFeeds');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #558: a recording on a stream that had just failed tries a free copy before it goes there. The real engine, coordinator,
// ingest and ffmpeg, over streams served in real time on local HTTP: what the copy sends decides, and the recording's own
// stream is never left for a copy that is silent, black, in another format, refuses or breaks off. Skips without libx264.
const skip = !haveFfmpeg && 'ffmpeg with libx264 is not installed here';
const sandbox = serverSandbox('rec-move');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts'), sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const ingest = load('services/ingest.mts'), routing = load('services/providerRouting.mts'), coordinator = load('services/streamCoordinator.mts');
const move = load('services/recordingMove.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const SEC = 70;
const STREAMS = { // picture, sound, encoder
    good: ['testsrc2=size=320x180:rate=25', 'anoisesrc=amplitude=0.2:sample_rate=48000', 'libx264'],
    black: ['color=black:size=320x180:rate=25', 'anoisesrc=amplitude=0.2:sample_rate=48000', 'libx264'],
    mute: ['testsrc2=size=320x180:rate=25', 'anullsrc=r=48000:cl=stereo', 'libx264'],
    larger: ['testsrc2=size=640x360:rate=25', 'anoisesrc=amplitude=0.2:sample_rate=48000', 'libx264']
};
const data = {}, sends = {}, open = {}, most = {}, asked = {};
const copies = [];
let server, base, A, n = 0;

before(async () => {
    if (skip) return;
    for (const [name, [picture, sound, encoder]] of Object.entries(STREAMS)) {
        const file = path.join(sandbox, `${name}.ts`);
        const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', picture, '-f', 'lavfi', '-i', sound, '-t', String(SEC), '-c:v', encoder, '-preset', 'ultrafast',
            '-pix_fmt', 'yuv420p', '-g', '25', '-b:v', '300k', '-c:a', 'aac', '-ac', '2', '-muxrate', '800k', '-f', 'mpegts', file], { encoding: 'utf8' });
        assert.equal(r.status, 0, r.stderr);
        data[name] = fs.readFileSync(file);
    }
    const radio = path.join(sandbox, 'radio.ts');
    const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'anoisesrc=amplitude=0.2:sample_rate=48000', '-t', String(SEC), '-c:a', 'aac', '-ac', '2', '-muxrate', '300k', '-f', 'mpegts', radio], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    data.radio = fs.readFileSync(radio);
    server = http.createServer((req, res) => {
        const p = req.url.slice(1), kind = sends[p];
        asked[p] = (asked[p] || 0) + 1;
        if (kind === 'refuses') { res.writeHead(502); return res.end(); }
        open[p] = (open[p] || 0) + 1;
        most[p] = Math.max(most[p] || 0, open[p]);
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        const all = data[kind === 'breaks' ? 'good' : kind] || Buffer.alloc(0), step = Math.ceil(all.length / SEC / 10 / 188) * 188;
        let at = 0;
        const timer = setInterval(() => {
            if (at < all.length) res.write(all.subarray(at, at += step));
            if (kind === 'breaks' && at >= step * 30) res.destroy(); // and answers again when asked
        }, 100);
        res.on('close', () => { clearInterval(timer); open[p]--; });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
    A = await db.sources.create({ type: 'm3u', name: 'Main', url: 'http://main.invalid/list.m3u' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_1', 'live', 'Sport', 'Sport', 0, 1, 's1', ?)`).run(`${A.id}:pos_1`, A.id, `${base}/main`);
    for (let i = 0; i < 7; i++) {
        const c = await db.sources.create({ type: 'm3u', name: `Copy ${i}`, url: `http://copy${i}.invalid/list.m3u`, role: 'backup', priority: i + 1 });
        d.prepare("INSERT INTO backup_channels (source_id, stream_id, name, url_data) VALUES (?, '9', 'Sport', ?)").run(c.id, `${base}/copy${i}`);
        d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
                   VALUES (?, 's1', ?, '9', 'exact', 'auto', 1, 100, ?)`).run(A.id, c.id, Date.now());
        copies.push(c);
    }
    fs.mkdirSync(path.join(sandbox, 'recordings'), { recursive: true });
    await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0 });
    engine.init({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' });
    engine.shutdown();
    Object.assign(move.tuning, { seconds: 4, steadyMs: 4000, withinMs: 6500, restMs: 0, lookMs: 50 });
});
afterEach(async () => {
    if (skip) return;
    for (const s of scheduled.listUpcoming()) await engine.cancelScheduled(s.id);
    await engine.stopAllActive(3000);
    ingest.closeAll('test over');
    routing.reset();
    for (const o of [most, asked]) for (const k of Object.keys(o)) delete o[k];
});
after(() => {
    server?.closeAllConnections?.(); server?.close();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

/** A recording on Main, black unless said, while all had just failed: the longest ago comes first. The copies send `kinds`. */
async function onMain(kinds, shared, main = 'black') {
    sends.main = main;
    kinds.forEach((k, i) => { sends[`copy${i}`] = k; });
    for (const [i, c] of copies.entries()) await db.sources.update(c.id, { enabled: i < kinds.length });
    db.settings._fixedForTests({ sharedIngestEnabled: shared });
    for (const [i, c] of [A, ...copies].entries()) routing.noteFailure({ providerId: c.id, channelKey: i ? '9' : 's1' }, 's1', Date.now() - 1000 + i);
    const now = Date.now();
    const s = scheduled.create({ title: `Match ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's1', channel_name: 'Sport',
        channel_logo: null, program_start: now - 1000, program_end: now + 600000, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    await engine.tick();
    const end = Date.now() + 9000;
    while (Date.now() < end && !fs.existsSync(path.join(work(s), 'e1', 'a000000.ts'))) await sleep(50);
    assert.equal(engine._activeEntry(s.id)?.providerId, A.id);
    assert.ok(fs.existsSync(path.join(work(s), 'e1', 'a000000.ts')), 'it records');
    return s;
}
const rowOf = s => recordings.listBySchedule(s.id)[0];
const work = s => rowOf(s)?.work_dir ?? '/none';
const parts = s => fs.readdirSync(work(s)).filter(f => /^e\d+$/.test(f)).length;
async function until(cond, label, ms = 14000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) return; await sleep(50); }
    assert.fail(`timed out waiting for: ${label}`);
}

for (const [shared, bad] of [[true, ['nothing', 'refuses', 'breaks', 'black', 'mute', 'larger']], [false, ['refuses', 'breaks']]]) {
    test(`with ${shared ? 'the shared feed' : 'connections of its own'}: past every bad copy (${bad.join(', ')}), each tried once, to the good one, off a black stream`, { skip }, async () => {
        const kinds = [...bad, 'good'];
        const s = await onMain(kinds, shared);
        const lines = [], log = console.log;
        console.log = (...a) => { lines.push(a.join(' ')); };
        const stayed = () => lines.filter(l => /; it stays on Main/.test(l));
        try {
            for (const [i, kind] of bad.entries()) {
                await engine.tick();
                await until(() => stayed().length === i + 1, `${kind} is turned down`);
                await until(() => !open[`copy${i}`] && coordinator.listLeases().every(l => l.purpose !== 'standby'), 'it is let go', 2000);
                assert.equal(parts(s), 1, `not interrupted for the copy that is ${kind}`);
                sends[`copy${i}`] = 'good'; // too late: it is not asked again
            }
        } finally { console.log = log; }
        const why = { nothing: /gave no stream;/, refuses: shared ? /gave no stream;/ : /broke off;/, breaks: /broke off;/, black: /no picture;/, mute: /no sound;/, larger: /another format \(h264 640x360/ };
        for (const [i, kind] of bad.entries()) assert.match(stayed()[i], why[kind]);
        const before = { ...asked };
        assert.equal(rowOf(s).error, null);
        const good = `copy${bad.length}`;
        await engine.tick();
        await until(() => parts(s) === 2 && open[good] === 1 && (shared || !open.main) && asked[good] === (shared ? 1 : 2), 'moved');
        assert.equal(engine._activeEntry(s.id).providerId, copies[bad.length].id);
        const said = /^Gaps: 1, (\d+) s in all \(the last: it moved to another copy\)\.$/.exec(rowOf(s).error);
        assert.ok(said && Number(said[1]) <= 1, rowOf(s).error);
        await until(() => !fs.existsSync(path.join(work(s), 'trial')) && coordinator.listLeases().every(l => l.purpose !== 'standby'), 'nothing left of the trial');
        for (let i = 0; i < 3; i++) { await engine.tick(); await sleep(100); }
        assert.equal(parts(s), 2, 'and stays');
        for (const i of bad.keys()) assert.equal(asked[`copy${i}`], before[`copy${i}`], 'no bad one was asked again');
        for (const k of Object.keys(most)) assert.equal(most[k], 1, `${k}: one connection at a time`);
    });
}

test('a good stream is kept, and nobody else is asked', { skip }, async () => {
    const s = await onMain(['good'], true, 'good');
    const lookAt = () => engine._activeEntry(s.id).lookAt;
    await engine.tick();
    await until(() => lookAt() > Date.now() + 50000, 'looked at, and good for a minute');
    assert.deepEqual([asked.copy0, parts(s), rowOf(s).error], [undefined, 1, null]);
});

test('radio, which never has a picture, is kept too: no copy is opened for it', { skip }, async () => {
    const s = await onMain(['radio'], true, 'radio');
    await engine.tick();
    await until(() => engine._activeEntry(s.id).lookAt > Date.now() + 50000, 'looked at, and good for a minute');
    assert.deepEqual([asked.copy0, parts(s), rowOf(s).error], [undefined, 1, null]);
});

test('a clock set back an hour delays neither the next look nor the next try of a copy', { skip }, async () => {
    const s = await onMain(['mute'], true);
    const lines = [], log = console.log, now = Date.now;
    console.log = (...a) => { lines.push(a.join(' ')); };
    try {
        await engine.tick();
        await until(() => lines.some(l => /; it stays on Main/.test(l)), 'turned down');
        await until(() => !open.copy0, 'let go', 2000);
        sends.copy0 = 'good';
        const back = now() - 3600000, from = now();
        Date.now = () => back + (now() - from);
        await engine.tick();
        const end = now() + 12000;
        while (parts(s) < 2 && now() < end) await sleep(50);
        assert.equal(parts(s), 2, 'looked, tried again and moved');
    } finally { Date.now = now; console.log = log; }
});

test('a cancel cuts the look at a stream short', { skip }, async () => {
    const s = await onMain(['good'], true);
    const real = move.checks.lacks;
    let began = false, cut = false;
    // A check that answers only once it is cut short (or long after).
    move.checks.lacks = async (pieces, seconds, waitMs, options) => new Promise((resolve) => {
        began = true;
        const late = setTimeout(() => resolve(undefined), 8000);
        options.signal?.addEventListener('abort', () => { clearTimeout(late); cut = true; resolve(undefined); }, { once: true });
    });
    try {
        await engine.tick();
        await until(() => began, 'looking');
        await engine.cancelScheduled(s.id);
        await until(() => cut, 'cut short', 2000);
    } finally { move.checks.lacks = real; }
});

test('a feed somebody else opened and has left is not kept open by a trial', { skip }, async () => {
    const s = await onMain(['good'], true);
    const other = await ingest.subscribe({ pool: coordinator.poolOf(copies[0].id), url: `${base}/copy0`, providerId: copies[0].id, purpose: 'viewer', owner: 'device:x' });
    other.resume();
    await engine.tick();
    await until(() => fs.existsSync(path.join(work(s), 'trial')), 'being tried on it');
    assert.equal(asked.copy0, 1, 'the same connection');
    other.leave();
    await until(() => open.copy0 === 0, 'closed', 1500);
    assert.equal(parts(s), 1);
    await engine.tick();
    await until(() => asked.copy0 === 2, 'nothing was said of the copy: tried again');
});

test('a viewer who wants the connection of a copy being tried on the shared feed gets it at once; the recording goes on where it is', { skip }, async () => {
    const s = await onMain(['good'], true);
    await engine.tick();
    await until(() => open.copy0 === 1 && fs.existsSync(path.join(work(s), 'trial')), 'being tried');
    const verdict = await coordinator.admitViewer({ providerId: copies[0].id, owner: 'device:new', settings: await db.settings.get() });
    assert.equal(verdict.allowed, true, 'without a question');
    await until(() => open.copy0 === 0, 'its connection has closed', 1000);
    await engine.tick();
    await sleep(300);
    assert.equal(asked.copy0, 1, 'the viewer\'s connection is left alone');
    assert.equal(parts(s), 1);
    assert.ok(engine._activeEntry(s.id));
    coordinator.releaseLease(verdict.lease);
});
