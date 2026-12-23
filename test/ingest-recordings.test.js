const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');
const { handmade, timesOf } = require('./helpers/dolbyTs');

// Wave 5 (R2, phase 5a): recordings are the shared ingest's first consumer, behind
// `sharedIngestEnabled`. The real engine, coordinator and ingest over a sandboxed database and a
// fake MPEG-TS provider on local HTTP. Every recording is segmented (D-48); ffmpeg is a script that,
// reading pipe:0, writes its stdin into its segment (so the segment is exactly the bytes it was fed).
// With the switch on: the capture reads pipe:0 with the segmented output arguments, the segment is
// the provider's own bytes, two recordings of one channel share ONE connection (even at a limit of
// 1), a different channel still waits, a stream that is not MPEG-TS falls back to its own
// connection. With it off: its own connection, no ingest.
const sandbox = serverSandbox('ingest-rec');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const ingest = load('services/ingest.mts');
const routing = load('services/providerRouting.mts');
const route = load('services/recordingRoute.mts');
const sound = load('services/recordingSound.mts');
const coordinator = load('services/streamCoordinator.mts');
const segments = load('services/recordingSegments.mts');
const owners = load('services/recordingOwners.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');
const { stubNativeTools, drainSegmentQueue } = require('./helpers/fakeSegmentFfmpeg');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(cond, label, ms = 10000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await cond()) return; await engine.tick(); await sleep(50); }
    assert.fail(`timed out waiting for: ${label}`);
}

// ---- the provider: MPEG-TS packets with a running counter, a PAT every 20 ----------------
let connections = {};
const away = new Map(); // #558: a path that refuses, and after how long
const sent = {}; // path -> every byte sent on its FIRST connection
let seq = 0;
function packet(pid, n) {
    const p = Buffer.alloc(188, 0xff);
    p[0] = 0x47; p[1] = (pid === 0 ? 0x40 : 0) | ((pid >> 8) & 0x1f); p[2] = pid & 0xff; p[3] = 0x10 | (n & 0x0f);
    p.writeUInt32BE(n, 4);
    return p;
}
let server, base;
const TABLE = Buffer.alloc(188, 0xff); // a PMT: H.264 (256) and E-AC-3 (257)
TABLE.set([0x47, 0x40, 1, 0x10, 0, 2, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, 0x1b, 0xe1, 0, 0xf0, 0, 0x87, 0xe1, 1, 0xf0, 0]);

// ---- ffmpeg: a segmented capture (-f hls) like ffmpeg's; from pipe:0 every byte of stdin goes into its segment ----
const argsLog = path.join(sandbox, 'ffmpeg-args.log');
const stallFlag = path.join(sandbox, 'ffmpeg-stall'); // while it exists, the fake reads nothing: its input queues up
const deafFlag = path.join(sandbox, 'ffmpeg-deaf'); // #274: while it exists, the fake reads its input and writes none of it
const FFMPEG = path.join(sandbox, 'ffmpeg-fake');
fs.writeFileSync(FFMPEG, `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
const out = args[args.length - 1];
const dir = path.dirname(out);
const putPlaylist = (text) => { fs.writeFileSync(out + '.tmp', text); fs.renameSync(out + '.tmp', out); };
// The watch copy (-live_start_index) is not a capture: it idles until it is stopped.
if (args.includes('-live_start_index')) { setInterval(() => {}, 1000); return; }
let pl = '#EXTM3U\\n#EXT-X-VERSION:3\\n#EXT-X-TARGETDURATION:4\\n#EXT-X-MEDIA-SEQUENCE:0\\n#EXT-X-PLAYLIST-TYPE:EVENT\\n';
if (args[args.indexOf('-i') + 1] === 'pipe:0') {
  // The shared feed: its bytes, exactly as fed, in one segment; the end of input ends the capture (exit 0).
  const file = fs.createWriteStream(path.join(dir, 'a000000.ts'));
  let listed = false;
  const stall = ${JSON.stringify(stallFlag)};
  const reading = () => { if (fs.existsSync(stall)) { process.stdin.pause(); setTimeout(reading, 50); } else process.stdin.resume(); };
  const deaf = ${JSON.stringify(deafFlag)};
  process.stdin.on('data', (d) => {
    if (fs.existsSync(deaf)) return;
    file.write(d);
    if (!listed) { listed = true; pl += '#EXTINF:4.000000,\\na000000.ts\\n'; putPlaylist(pl); }
    if (fs.existsSync(stall)) reading();
  });
  process.stdin.on('end', () => file.end(() => { putPlaylist(pl + '#EXT-X-ENDLIST\\n'); process.exit(0); }));
} else if (args[args.indexOf('-i') + 1].includes('/dead')) {
  process.exit(1); // nothing there
} else {
  // Its own connection: a segment every 60 ms; "q" ends it.
  let n = 0;
  const segment = () => {
    const name = 'a' + String(n++).padStart(6, '0') + '.ts';
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(3000));
    pl += '#EXTINF:4.000000,\\n' + name + '\\n';
    putPlaylist(pl);
  };
  segment();
  setInterval(segment, 60);
  process.stdin.on('data', (d) => { if (String(d).includes('q')) { putPlaylist(pl + '#EXT-X-ENDLIST\\n'); process.exit(0); } });
}
`);
fs.chmodSync(FFMPEG, 0o755);
const captures = () => (fs.existsSync(argsLog) ? fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
    .filter(a => !a.includes('-live_start_index')); // not the watch copy

let A;
before(async () => {
    server = http.createServer((req, res) => {
        const p = req.url;
        connections[p] = (connections[p] || 0) + 1;
        if (p.startsWith('/html')) { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>' + 'x'.repeat(4000)); }
        if (p.startsWith('/dead') || away.has(p)) { if (away.get(p)) setTimeout(() => req.socket.destroy(), away.get(p)); else req.socket.destroy(); return; }
        if (p.startsWith('/dies') && connections[p] > 1) { req.socket.destroy(); return; } // gone for good
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        const first = connections[p] === 1;
        if (first) sent[p] = [];
        if (p.startsWith('/clock') || p.startsWith('/right')) { // #549: sound stamped by a clock of its own (or right), 0.4 s of it every 40 ms
            const feed = handmade(60, k => (p.startsWith('/clock') ? 94249 + k * 0.063 : 10 + k * 0.096), () => TABLE), step = Math.ceil(feed.length / 150 / 188) * 188;
            let at = 0;
            const timer = setInterval(() => { const chunk = feed.subarray(at, at += step); if (chunk.length) { sent[p].push(chunk); res.write(chunk); } }, 40);
            return res.on('close', () => clearInterval(timer));
        }
        // #274: /bursty hands over one burst every 600 ms (a feed the ingest is happy with, quiet between bursts).
        const timer = setInterval(() => {
            const chunk = Buffer.concat(Array.from({ length: 30 }, () => { const n = seq++; return packet(n % 20 === 0 ? 0 : 256, n); }));
            if (first) sent[p].push(chunk);
            res.write(chunk);
        }, p.startsWith('/bursty') ? 600 : 20);
        if (p.startsWith('/dies')) setTimeout(() => { clearInterval(timer); req.socket.destroy(); }, 400);
        // #274: its first connection goes silent after 400 ms and stays open; a reconnect is healthy.
        if (p.startsWith('/quiet') && first) setTimeout(() => clearInterval(timer), 400);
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
    item.run(`${A.id}:pos_5`, A.id, 'pos_5', 'Quiet', 5, 'quiet', `${base}/quiet.ts`);
    item.run(`${A.id}:pos_6`, A.id, 'pos_6', 'Bursty', 6, 'bursty', `${base}/bursty.ts`);
    item.run(`${A.id}:pos_17`, A.id, 'pos_17', 'Clock', 17, 'clock', `${base}/clock.ts`);
    db.settings._fixedForTests({ sharedIngestEnabled: true }); await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0, maxProviderStreams: 1 });
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: 'ffprobe' });
    engine.shutdown();
    stubNativeTools(engine); // the remux and its checks at the end of a recording are stood in for
});

afterEach(async () => {
    await engine.stopAllActive(3000);
    for (const s of scheduled.listUpcoming()) { await engine.cancelScheduled(s.id); scheduled.setStatus(s.id, 'cancelled'); }
    await drainSegmentQueue(segments, recordings); // what a test left to finish is finished before the next
    for (const id of [...coordinator._prompts.keys()]) coordinator.clearPrompt(id);
    ingest.closeAll('test over');
    connections = {};
    try { fs.unlinkSync(argsLog); } catch { /* none */ }
    db.settings._fixedForTests({ sharedIngestEnabled: true });
});

after(() => {
    server?.closeAllConnections?.(); server?.close();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

let n = 0;
function due(item = 'pos_1', stable = 'ff', windowMs = 60000) {
    const now = Date.now();
    return scheduled.create({ title: `Show ${++n}`, description: null, source_id: A.id, channel_item_id: item, channel_stable_id: stable,
        channel_name: item, channel_logo: null, program_start: now - 1000, program_end: now + windowMs,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
}
const rowOf = (s) => recordings.listBySchedule(s.id)[0];
/** The segment the fake writes the feed into, for the recording's epoch `e` (1: its first run). */
const segmentOf = (s, e = 1) => (rowOf(s)?.work_dir ? path.join(rowOf(s).work_dir, `e${e}`, 'a000000.ts') : '');
const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
/** The MP4 is made right after a capture ends (and the work folder removed): held while a test reads the segments. */
async function holdingTheMp4(work) {
    const realQueue = segments.processQueue;
    replaceExport(segments, 'processQueue', async () => {});
    try { return await work(); } finally { replaceExport(segments, 'processQueue', realQueue); }
}

test('switch on: the capture reads pipe:0 with the segmented output arguments, exactly these, and the segment is the provider\'s own bytes', async () => {
    const s = due();
    await until(() => captures().length === 1 && sizeOf(segmentOf(s)) > 20000, 'recording');
    const epoch = path.join(rowOf(s).work_dir, 'e1');
    // The URL form, less the provider-facing input options (the ingest connects and reconnects): pinned whole, so a
    // refactor of the capture arguments is provably identical (recording-segments.test.js pins the URL form).
    assert.deepEqual(captures()[0], ['-y', '-i', 'pipe:0', '-map', '0:v?', '-map', '0:a?', '-ignore_unknown', '-sn', '-dn', '-c', 'copy',
        '-avoid_negative_ts', 'make_non_negative', '-output_ts_offset', '0.000', '-f', 'hls', '-hls_time', '4',
        '-hls_list_size', '0', '-hls_playlist_type', 'event', '-hls_flags', 'independent_segments+temp_file',
        '-hls_segment_type', 'mpegts', '-hls_segment_filename', path.join(epoch, 'a%06d.ts'), path.join(epoch, 'archive.m3u8')]);
    const segment = await holdingTheMp4(async () => {
        await engine.cancelScheduled(s.id);
        await until(() => rowOf(s).segment_state === 'finishing', 'the capture ended by end of input');
        return fs.readFileSync(segmentOf(s));
    });
    assert.equal(segment.length % 188, 0);
    const provider = Buffer.concat(sent['/ff.ts']);
    assert.ok(provider.indexOf(segment.subarray(0, 188 * 50)) >= 0, 'the segment\'s bytes are the provider\'s, in order');
    assert.ok(provider.indexOf(segment.subarray(-188 * 50)) >= 0, 'to its end');
    assert.equal(((segment[1] & 0x1f) << 8) | segment[2], 0, 'it starts at a PAT');
    assert.equal(connections['/ff.ts'], 1);
    await until(() => rowOf(s).status === 'completed', 'its MP4 made');
});

test('#585: a slow recording cut from its feed and then stopped still writes what was waiting for it, for a limited time', async () => {
    const tuning = { ...ingest.tuning }, stop = { ...engine._stopTuning };
    try {
        for (const [what, comesBack] of [['it goes on reading', true], ['it stays stuck', false]]) {
            Object.assign(ingest.tuning, tuning); Object.assign(engine._stopTuning, stop);
            const s = due();
            await until(() => sizeOf(segmentOf(s)) > 20000, 'recording');
            const entry = engine._activeEntry(s.id);
            fs.writeFileSync(stallFlag, '');
            Object.assign(ingest.tuning, { slowBytes: 256 * 1024, slowMs: 300 });
            await until(() => entry.feed.endReason, `${what}: cut from its feed`);
            assert.equal(entry.feed.endReason.reason, 'slow-consumer');
            const handed = entry.feed.bytesOut;
            assert.ok(entry.feed.readableLength > 200 * 1024, 'much of it waits');
            Object.assign(engine._stopTuning, comesBack ? {} : { drainMs: 400, killAfterMs: 200, giveUpAfterMs: 5000 });
            await holdingTheMp4(async () => {
                const file = segmentOf(s), at = Date.now();
                const stopped = engine._closeCapture(entry);
                if (comesBack) { await sleep(300); fs.unlinkSync(stallFlag); }
                await stopped;
                assert.ok(entry.proc.exitCode !== null || entry.proc.signalCode !== null, `${what}: ended`);
                if (comesBack) assert.equal(sizeOf(file), handed, 'every byte it was handed is recorded');
                else assert.ok(Date.now() - at >= 400 && Date.now() - at < 3000, `after a while (${Date.now() - at} ms)`);
            });
            fs.rmSync(stallFlag, { force: true });
            await engine.cancelScheduled(s.id);
        }
    } finally { fs.rmSync(stallFlag, { force: true }); Object.assign(ingest.tuning, tuning); Object.assign(engine._stopTuning, stop); }
});

test('#549: Dolby sound stamped by a clock of its own reaches ffmpeg timed by the picture, and a stop ends it cleanly', async () => {
    const s = due('pos_17', 'clock');
    await holdingTheMp4(async () => {
        await engine.tick();
        await until(() => sizeOf(segmentOf(s)) > 60000, 'some of the feed is recorded');
        const file = segmentOf(s);
        await engine.stopAllActive(5000);
        const got = fs.readFileSync(file), { sound, picture } = timesOf(got), all = Buffer.concat(sent['/clock.ts']);
        assert.equal(got.length % 188, 0);
        assert.ok(got.length > 60000 && got.length <= all.length);
        assert.ok(sound.length > 20 && picture.length > 50);
        for (const [i, t] of sound.entries()) assert.ok(Math.abs(t - picture[0] - i * 0.096) < 0.3, `sound packet ${i} at ${t}, the picture from ${picture[0]}`);
    });
});

/** #549: the Clock channel on a second provider too, only for the tests that ask for it. */
let B = null;
async function withCopy(path) {
    const d = sqlite.getDb();
    if (!B) {
        B = await db.sources.create({ type: 'm3u', name: 'Trex', url: 'http://copy.invalid/list.m3u', role: 'backup', priority: 1 });
        d.prepare("INSERT INTO backup_channels (source_id, stream_id, name, url_data) VALUES (?, '9', 'Clock copy', '')").run(B.id);
        d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
                   VALUES (?, 'clock', ?, '9', 'exact', 'auto', 1, 100, ?)`).run(A.id, B.id, Date.now());
    }
    d.prepare('UPDATE backup_channels SET url_data = ? WHERE source_id = ?').run(`${base}${path}`, B.id);
    await db.sources.update(B.id, { enabled: true });
}
const forget = () => sqlite.getDb().prepare("DELETE FROM meta WHERE key = 'wrong_sound'").run();
afterEach(async () => { if (B) await db.sources.update(B.id, { enabled: false }); forget(); routing.reset(); });
const LONG = 600000;
const onA = () => ({ providerId: A.id, channelKey: 'clock' }), onB = () => ({ providerId: B.id, channelKey: '9' });
const epochsOf = (s) => fs.readdirSync(rowOf(s).work_dir).filter(f => /^e\d+$/.test(f)).length;
const active = (s) => engine._activeEntry(s.id);
const ticks = async (n = 4) => { for (let i = 0; i < n; i++) { await engine.tick(); await sleep(50); } };
/** The copy's provider has no free connection while `busy()` says so. */
function whileBusy(busy) {
    const free = coordinator.canRecordFreely;
    replaceExport(coordinator, 'canRecordFreely', (id, settings) => (id === B.id && busy() ? false : free(id, settings)));
    return () => replaceExport(coordinator, 'canRecordFreely', free);
}
/** A recording on the faulty stream, found out, with the copy busy until `free()`. */
async function onTheFaultyOne(run) {
    let busy = true;
    const restore = whileBusy(() => busy);
    try {
        const s = due('pos_17', 'clock', LONG);
        await until(() => sizeOf(segmentOf(s)) > 60000 && route.hasWrongSound(onA()), 'recording on the faulty one');
        assert.equal(rowOf(s).provider_id, A.id);
        await run(s, () => { busy = false; });
    } finally { restore(); }
}

test('#549: a recording whose sound has a clock of its own begins again on another provider\'s copy, as if chosen first; the next one starts there', async () => {
    await withCopy('/right.ts');
    const asked = [], request = coordinator.requestForRecording;
    replaceExport(coordinator, 'requestForRecording', (s, settings, id) => { asked.push(id); return request(s, settings, id); });
    try {
        const s = due('pos_17', 'clock', LONG);
        await engine.tick();
        const first = rowOf(s);
        const end = Date.now() + 5000;
        while (Date.now() < end && active(s)?.providerId !== B.id) await sleep(20); // no tick: at once
        assert.equal(active(s)?.providerId, B.id);
        await until(() => sizeOf(segmentOf(s)) > 60000, 'recording on the copy');
        const row = rowOf(s);
        assert.equal(recordings.listBySchedule(s.id).length, 1);
        assert.notEqual(row.id, first.id);
        assert.equal(row.provider_id, B.id);
        assert.equal(scheduled.getById(s.id).recording_id, row.id);
        assert.equal(epochsOf(s), 1, 'nothing is joined');
        assert.ok(!row.error && !row.gap_count && !row.partial, 'a whole recording');
        await until(() => !fs.existsSync(first.work_dir), 'the start is thrown away');
        assert.deepEqual(asked, [A.id, B.id], 'its connection is asked for as at any start: a paused or idle viewer there gives way');
        assert.equal(routing.lastFailedAt(onA(), Date.now()), 0, 'not held against its provider');
        await engine.cancelScheduled(s.id);
        ingest.closeAll('next');
        const own = connections['/clock.ts'];
        const next = due('pos_17', 'clock', LONG);
        await until(() => sizeOf(segmentOf(next)) > 20000, 'the next one');
        assert.equal(rowOf(next).provider_id, B.id);
        assert.equal(connections['/clock.ts'], own, 'the wrong one is not opened');
    } finally { replaceExport(coordinator, 'requestForRecording', request); }
});

test('#549: a stream known to have wrong sound that somebody is watching is not joined when another copy is free, and is when none is', async () => {
    await withCopy('/right.ts');
    const viewer = await ingest.subscribe({ pool: coordinator.poolOf(A.id), url: `${base}/clock.ts`, channelKey: 'clock', userAgent: 'x', providerId: A.id, purpose: 'play', channel: null, providerName: null, channelRef: null, schedule: null, joinOnly: null });
    viewer.resume();
    route.noteWrongSound(onA());
    const s = due('pos_17', 'clock', LONG);
    await until(() => sizeOf(segmentOf(s)) > 20000, 'recording');
    assert.equal(rowOf(s).provider_id, B.id);
    await engine.cancelScheduled(s.id);
    await db.sources.update(B.id, { enabled: false });
    const t = due('pos_17', 'clock', LONG);
    await until(() => sizeOf(segmentOf(t)) > 20000, 'recording');
    assert.equal(rowOf(t).provider_id, A.id);
    assert.equal(connections['/clock.ts'], 1, 'it joined');
    viewer.leave();
});

test('#549: with no other copy free it stays to the end, also when one comes free or its stream drops', async () => {
    await withCopy('/right.ts');
    await onTheFaultyOne(async (s, free) => {
        const { id } = rowOf(s);
        free();
        await ticks();
        assert.equal(rowOf(s).id, id);
        assert.equal(epochsOf(s), 1);
        active(s).spawnedAt -= 61000; // a part that ran a minute goes on where it was
        active(s).proc.kill('SIGKILL');
        await until(() => epochsOf(s) === 2 && sizeOf(segmentOf(s, 2)) > 60000, 'it goes on');
        await ticks();
        assert.equal(rowOf(s).id, id);
        assert.equal(rowOf(s).provider_id, A.id, 'on the same stream: two formats don\'t join');
        assert.equal(connections['/right.ts'] ?? 0, 0);
    });
});

test('#549: a copy that turns out dead: it goes back to the faulty one, and stays', async () => {
    await withCopy('/dead.ts');
    const s = due('pos_17', 'clock', LONG);
    await until(() => connections['/dead.ts'] >= 1 && active(s)?.providerId === A.id && active(s).segmented.epoch > 1 && active(s).lastSize > 20000, 'back on the faulty one');
    routing.reset(); // the copy's hold is over
    assert.equal(fs.readFileSync(path.join(rowOf(s).work_dir, 'stream'), 'utf8'), `${A.id}|clock`, 'a restart knows the stream of its latest part');
    const tried = connections['/dead.ts'], { id } = rowOf(s), epochs = epochsOf(s);
    await ticks(6);
    assert.equal(connections['/dead.ts'], tried);
    assert.equal(rowOf(s).id, id);
    assert.equal(epochsOf(s), epochs);
});

test('#549: a copy with the same fault: it begins again once, and stays', async () => {
    await withCopy('/clock-too.ts');
    const s = due('pos_17', 'clock', LONG);
    await until(() => rowOf(s)?.provider_id === B.id && sizeOf(segmentOf(s)) > 60000 && route.hasWrongSound(onB()), 'on the copy');
    const { id } = rowOf(s);
    forget(); // even with the first one thought good again
    await sound.lookForAnother(active(s), () => Date.now() + LONG);
    await ticks();
    assert.equal(rowOf(s).id, id);
    assert.equal(epochsOf(s), 1);
});

test('#549: it begins again only at its start, with time left, when nobody else could lose or take its place', async () => {
    await withCopy('/right.ts');
    await onTheFaultyOne(async (s, free) => {
        const entry = active(s), real = { spawnedAt: entry.spawnedAt, epoch: entry.segmented.epoch }, left = ms => () => Date.now() + ms;
        const stays = async (label, stop = left(LONG)) => { await sound.lookForAnother(entry, stop); assert.ok(!entry.beginAgain, label); };
        await stays('no copy free');
        free();
        entry.stopRequested = true; await stays('stopped'); entry.stopRequested = false;
        entry.leaveForRestart = true; await stays('the server stops'); entry.leaveForRestart = false;
        entry.route.multi = false; await stays('one provider'); entry.route.multi = true;
        entry.segmented.epoch = 2; await stays('it went on after a break'); entry.segmented.epoch = real.epoch;
        entry.spawnedAt = Date.now() - 21000; await stays('later'); entry.spawnedAt = real.spawnedAt;
        await stays('under two minutes left', left(110000));
        routing.quarantine(B.id, '9'); await stays('the copy just failed');
        routing.quarantine(A.id, 'clock'); await stays('both did: the route lists them all'); routing.reset();
        await db.settings.update({ minFreeSpaceGB: 1e6 }); await stays('appdata has no room for a start'); await db.settings.update({ minFreeSpaceGB: 0 });
        sqlite.getDb().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('begun_again', ?)").run(String(s.id)); await stays('it began again before a restart'); sqlite.getDb().prepare("DELETE FROM meta WHERE key = 'begun_again'").run();
        const waits = due('pos_2', 'fl', LONG);
        scheduled.setStatus(waits.id, 'waiting'); await stays('another waits for a turn'); scheduled.setStatus(waits.id, 'cancelled');
        await stays('an error is said, never thrown', () => { throw new Error('database is locked'); });
        const asked = sound.lookForAnother(entry, left(LONG));
        entry.stopRequested = true; await asked; assert.ok(!entry.beginAgain, 'stopped while it looked'); entry.stopRequested = false;
        const t = due('pos_17', 'clock', LONG);
        await until(() => sizeOf(segmentOf(t)) > 1000, 'a second one on the same feed');
        await stays('another recording reads it');
        await engine.cancelScheduled(t.id);
        // Stopped while its ffmpeg ends: what it has is kept, and it does not begin again.
        const { id } = rowOf(s);
        entry.proc.kill('SIGSTOP');
        const again = sound.lookForAnother(entry, left(LONG));
        await sleep(300);
        assert.ok(entry.beginAgain);
        const stopping = engine.cancelScheduled(s.id);
        entry.proc.kill('SIGCONT');
        await Promise.all([again, stopping]);
        await ticks();
        assert.equal(rowOf(s).id, id);
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
        assert.equal(connections['/right.ts'] ?? 0, 0);
    });
});

test('#549: a second track with a wrong clock changes nothing: the finished file leaves it out', async () => {
    const found = (pid) => {
        const clock = sound.soundClockFor({ route: { multi: true } }, onA(), () => 0);
        for (const id of [257, 258]) clock.streams.set(id, { program: 1, kind: 0x87, audio: true });
        clock.found(pid);
        return route.hasWrongSound(onA());
    };
    assert.equal(found(258), false);
});

test('#549: a schedule cancelled as its capture ended is not made due again', async () => {
    await withCopy('/right.ts');
    await onTheFaultyOne(async (s) => {
        const entry = active(s), { id } = rowOf(s);
        scheduled.setStatus(s.id, 'cancelled');
        assert.equal(sound.beginAgain(entry, () => Date.now() + LONG), false);
        assert.equal(rowOf(s).id, id);
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
        scheduled.setStatus(s.id, 'recording');
        assert.equal(sound.beginAgain(entry, () => Date.now() + 110000), false, 'its end was moved near meanwhile');
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET cancelling = 1 WHERE id = ?').run(s.id);
        assert.equal(sound.beginAgain(entry, () => Date.now() + LONG), false, 'being cancelled');
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET cancelling = 0 WHERE id = ?').run(s.id);
        const owned = owners.owned;
        replaceExport(owners, 'owned', () => false);
        assert.equal(sound.beginAgain(entry, () => Date.now() + LONG), false, 'being deleted');
        replaceExport(owners, 'owned', owned);
        assert.equal(rowOf(s).id, id);
    });
});

test('#549: a recording deleted as it begins again is gone, and its schedule records nothing more', async () => {
    await withCopy('/right.ts');
    await onTheFaultyOne(async (s, free) => {
        const { id } = rowOf(s), entry = active(s), stop = owners.stopWriters;
        free();
        let go;
        replaceExport(owners, 'stopWriters', async (x) => { await new Promise(r => { go = r; }); return stop(x); }); // slow
        try {
            const deleted = engine.deleteRecording(id);
            await until(() => go, 'the deletion is under way');
            await sound.lookForAnother(entry, () => Date.now() + LONG);
            await entry.exited;
            go();
            await deleted;
        } finally { replaceExport(owners, 'stopWriters', stop); }
        await ticks();
        assert.equal(recordings.listBySchedule(s.id).length, 0);
        assert.ok(!['scheduled', 'waiting', 'recording'].includes(scheduled.getById(s.id).status));
        assert.equal(active(s), undefined);
    });
});

test('#549: when its end comes near while its start is closing, it goes on at once where it was, and nothing is held against the stream', async () => {
    await withCopy('/right.ts');
    await onTheFaultyOne(async (s, free) => {
        const entry = active(s), { id } = rowOf(s);
        free();
        entry.proc.kill('SIGSTOP');
        const looked = sound.lookForAnother(entry, () => Date.now() + LONG);
        await until(() => entry.beginAgain, 'it closes');
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(Date.now() + 90000, s.id);
        entry.proc.kill('SIGCONT');
        await looked;
        const end = Date.now() + 5000;
        while (Date.now() < end && !(active(s) && active(s) !== entry)) await sleep(20); // no tick
        assert.equal(active(s)?.providerId, A.id);
        assert.equal(active(s).segmented.epoch, 2);
        assert.equal(rowOf(s).id, id);
        assert.equal(routing.lastFailedAt(onA(), Date.now()), 0);
        assert.equal(connections['/right.ts'] ?? 0, 0);
    });
});

test('#549: when its schedule cannot be made due again, the recording keeps what it has and goes on', async () => {
    await withCopy('/right.ts');
    const d = sqlite.getDb();
    await onTheFaultyOne(async (s, free) => {
        const { id } = rowOf(s);
        free();
        d.exec(`CREATE TRIGGER no_due BEFORE UPDATE ON scheduled_recordings WHEN NEW.status = 'scheduled' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
        try {
            await sound.lookForAnother(active(s), () => Date.now() + LONG);
            await until(() => epochsOf(s) === 2 && sizeOf(segmentOf(s, 2)) > 20000, 'it goes on');
        } finally { d.exec('DROP TRIGGER no_due'); }
        assert.equal(rowOf(s).id, id);
        assert.ok(sizeOf(segmentOf(s)) > 60000, 'its start is kept');
        assert.equal(fs.readFileSync(path.join(rowOf(s).work_dir, 'stream'), 'utf8'), `${A.id}|clock`);
    });
});

test('#549: once it begins again its schedule is due, names no recording, and one tick later it records', async () => {
    await withCopy('/right.ts');
    const named = [], getById = scheduled.getById, set = scheduled.setStatus;
    scheduled.setStatus = function (id, status, extra) { const row = set.call(this, id, status, extra); if (status === 'scheduled') named.push(getById.call(this, id).recording_id); return row; };
    try {
        const s = due('pos_17', 'clock', LONG);
        await until(() => active(s)?.providerId === B.id, 'on the copy');
        assert.deepEqual(named, [null]);
        assert.equal(sqlite.getDb().prepare("SELECT value FROM meta WHERE key = 'begun_again'").get().value, String(s.id), 'for a restart in those seconds');
    } finally { scheduled.setStatus = set; }
});

test('#549: a stream is known to have wrong sound for a week, over a restart too; one that just failed is never preferred', async () => {
    await withCopy('/right.ts');
    const day = 24 * 3600 * 1000, both = { candidates: [onA(), onB()], multi: true, primaryKey: 'clock' }, settings = await db.settings.get();
    route.noteWrongSound(onA(), Date.now() - 6.9 * day);
    assert.equal(route.hasWrongSound(onA()), true);
    assert.match(sqlite.getDb().prepare("SELECT value FROM meta WHERE key = 'wrong_sound'").get().value, /^\{"\d+\|clock":\d+\}$/); // no address
    const work_dir = fs.mkdtempSync(path.join(sandbox, 'work-')), rec = (provider_id) => ({ work_dir, provider_id });
    assert.equal(route.nextCandidate(both, settings, rec(B.id)), 1, 'after a break on the good one: not the faulty one');
    assert.equal(route.nextCandidate(both, settings, rec(A.id)), 0, 'after a break on the faulty one: there');
    const second = { providerId: A.id, channelKey: 'clock-hd' }, own = { candidates: [onA(), second], multi: true, primaryKey: 'clock' };
    route.noteStream(work_dir, second);
    assert.equal(route.nextCandidate(own, settings, rec(A.id)), 1, 'on the same provider\'s good copy: it stays there');
    route.noteStream(work_dir, onA());
    assert.equal(route.nextCandidate(own, settings, rec(A.id)), 0);
    route.noteStream(work_dir, onB());
    route.noteStream(work_dir, onA());
    assert.equal(route.nextCandidate({ ...both, candidates: [onB(), onA()] }, settings, rec(A.id)), 1, 'on the faulty one it stays, also when the good one comes first');
    routing.quarantine(A.id, 'clock');
    assert.equal(route.nextCandidate({ ...both, candidates: [onB(), onA()] }, settings, rec(A.id)), 0, 'unless that just failed');
    routing.reset();
    route.noteStream(work_dir, onB());
    routing.quarantine(B.id, '9');
    assert.equal(route.nextCandidate(both, settings, rec(B.id)), 0, 'the good one just failed');
    forget();
    route.noteWrongSound(onA(), Date.now() - 7.1 * day);
    assert.equal(route.hasWrongSound(onA()), false);
    sqlite.getDb().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('wrong_sound', 'not json')").run();
    assert.equal(route.hasWrongSound(onA()), false);
});

test('#558: a recording on a stream with wrong sound goes back to that stream after a dropout while the other copy is busy', async () => {
    await withCopy('/right.ts');
    await onTheFaultyOne(async (s) => {
        const { id } = rowOf(s);
        routing.noteFailure(onA(), 'clock'); // it dropped out
        active(s).proc.kill('SIGKILL');
        await until(() => epochsOf(s) === 2 && sizeOf(segmentOf(s, 2)) > 60000, 'it goes on');
        assert.equal(rowOf(s).id, id);
        assert.equal(rowOf(s).provider_id, A.id);
        assert.equal(connections['/right.ts'] ?? 0, 0);
    });
});

test('#558: a provider still away is asked once per try, and one that answers after the end leaves the note of it', async () => {
    await withCopy('/right.ts');
    const restore = whileBusy(() => true);
    try {
        const s = due('pos_17', 'clock', LONG);
        await until(() => sizeOf(segmentOf(s)) > 20000, 'recording');
        away.set('/clock.ts', 0);
        ingest.closeAll('gone'); // the capture ends; it is not the provider's refusal
        routing.noteFailure(onA(), 'clock');
        await until(() => !active(s), 'it ended');
        const { lostAt } = engine._continuations.get(s.id);
        for (let i = 1; i <= 3; i++) {
            const asked = connections['/clock.ts'], started = captures().length;
            await engine.tick();
            assert.equal(connections['/clock.ts'] - asked, 1, `try ${i}`);
            assert.equal(captures().length, started, 'no capture of its own');
        }
        assert.ok(!engine.listActive().some(r => r.id === s.id));
        assert.equal(coordinator.listLeases().length, 0, 'its connection is given back');
        away.set('/clock.ts', 2500);
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(Date.now() + 1000, s.id);
        await engine.tick(); // answers after the end
        await until(() => rowOf(s).status === 'completed', 'finished');
        const said = /^Gaps: \d+, (\d+) s in all \(the last: its last (\d+) s are missing, /.exec(rowOf(s).error);
        assert.ok(said, rowOf(s).error);
        assert.ok(Math.abs(said[2] - (scheduled.getById(s.id).program_end - lostAt) / 1000) <= 1);
    } finally { restore(); away.clear(); }
});

test('#558: an error right after the feed opened lets it go', async () => {
    const s = due('pos_17', 'clock', LONG);
    await until(() => sizeOf(segmentOf(s)) > 20000, 'recording');
    const subscribe = ingest.subscribe, decided = coordinator.takeoverDecided;
    let feed = null;
    replaceExport(ingest, 'subscribe', async (ask) => (feed = await subscribe(ask)));
    replaceExport(coordinator, 'takeoverDecided', async (l) => { if (feed) throw new Error('database is locked'); return decided(l); });
    try {
        ingest.closeAll('gone');
        const end = Date.now() + 8000;
        while (Date.now() < end && !feed) { await engine.tick(); await sleep(50); }
        assert.ok(feed);
        await sleep(100);
        assert.ok(feed.destroyed, 'let go');
        assert.equal(coordinator.listLeases().length, 0);
        assert.ok(engine._continuations.has(s.id), 'it is tried again');
    } finally { replaceExport(ingest, 'subscribe', subscribe); replaceExport(coordinator, 'takeoverDecided', decided); }
    await until(() => active(s), 'it goes on');
});

test('#558: a feed that opens only after the end is let go, and the end is noted', async () => {
    await withCopy('/right.ts');
    const restore = whileBusy(() => true), subscribe = ingest.subscribe;
    try {
        const s = due('pos_17', 'clock', LONG);
        await until(() => sizeOf(segmentOf(s)) > 20000, 'recording');
        ingest.closeAll('gone');
        routing.noteFailure(onA(), 'clock');
        await until(() => !active(s), 'it ended');
        replaceExport(ingest, 'subscribe', async (ask) => { const feed = await subscribe(ask); await sleep(1500); return feed; });
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(Date.now() + 1000, s.id);
        const epochs = epochsOf(s);
        await holdingTheMp4(async () => {
            await engine.tick();
            assert.equal(epochsOf(s), epochs, 'no part after its end');
            await until(() => rowOf(s).segment_state === 'finishing', 'ended');
        });
        assert.match(rowOf(s).error, /its last \d+ s are missing/);
        await until(() => rowOf(s).status === 'completed', 'finished');
    } finally { restore(); replaceExport(ingest, 'subscribe', subscribe); }
});

test('two recordings of one channel share one connection, even at a limit of 1; a different channel is another connection', async () => {
    const one = due();
    await until(() => recordings.listBySchedule(one.id)[0]?.status === 'recording', 'first');
    const two = due();
    await until(() => recordings.listBySchedule(two.id)[0]?.status === 'recording', 'second, on the same ingest');
    assert.equal(connections['/ff.ts'], 1, 'one provider connection for both');
    const active = engine.listActive().filter(r => r.ingestKey);
    assert.equal(active.length, 2);
    assert.equal(active[0].ingestKey, active[1].ingestKey);
    assert.equal(coordinator.canRecordFreely(A.id, await db.settings.get()), false, 'the connection is in use');
    // Room for another (D-93: three connections, one kept for watching): a different channel records too, on its own
    // connection and ingest.
    await db.settings.update({ maxProviderStreams: 3 });
    const other = due('pos_2', 'fl');
    await until(() => recordings.listBySchedule(other.id)[0]?.status === 'recording', 'the other channel');
    assert.equal(connections['/fl.ts'], 1, 'its own connection');
    const keys = new Set(engine.listActive().map(r => r.ingestKey));
    assert.equal(keys.size, 2, 'its own ingest');
    assert.equal(connections['/ff.ts'], 1, 'still one for the shared channel');
    await db.settings.update({ maxProviderStreams: 1 });
});

test('a stream that is not MPEG-TS falls back to its own connection', async () => {
    const s = due('pos_3', 'odd');
    await until(() => captures().length === 1, 'started');
    const args = captures()[0];
    assert.equal(args[args.indexOf('-i') + 1], `${base}/html`, 'its own connection');
    assert.ok(args.includes('-reconnect'));
    await engine.cancelScheduled(s.id);
});

test('switch off: its own connection, no ingest', async () => {
    db.settings._fixedForTests({ sharedIngestEnabled: false });
    const s = due();
    await until(() => captures().length === 1, 'started');
    const args = captures()[0];
    assert.equal(args[args.indexOf('-i') + 1], `${base}/ff.ts`);
    assert.deepEqual(ingest.list(), []);
    await engine.cancelScheduled(s.id);
});

test('the pool counts recordings on one ingest as one connection', async () => {
    const settings = { ...(await db.settings.get()), maxProviderStreams: 2 };
    const row = (id, ingestKey) => ({ id, source_id: A.id, providerId: A.id, ...(ingestKey ? { ingestKey } : {}) });
    // C-2: the coordinator's one recordings source, set to these rows for the test, the engine's again after.
    const withRows = (rows) => { coordinator.setRecordingsSource(() => rows); return coordinator.canRecordFreely(A.id, settings); };
    try {
        assert.equal(withRows([row(1, 'k'), row(2, 'k')]), true, 'two on one ingest: one of two connections used');
        assert.equal(withRows([row(1, 'k'), row(2, 'j')]), false, 'two ingests: both used');
        assert.equal(withRows([row(1), row(2)]), false, 'without an ingest, as today');
    } finally { coordinator.setRecordingsSource(engine.listActive); }
});

test('a provider that dies for good: the ingest gives up, the recording goes on in the same row on its own connection, and what it captured is kept', async () => {
    ingest.tuning.reconnectMs = 1500;
    try {
        const s = due('pos_4', 'shaky');
        await until(() => sizeOf(segmentOf(s)) > 1024, 'some data');
        const rec = rowOf(s);
        // 0499 (#260): a capture that ends early continues in a second run of the same recording; with the shared feed
        // gone for good it connects by itself (a provider that keeps failing is retried up to 20 times).
        await until(() => captures().length === 2, 'its second run', 15000);
        assert.ok(connections['/dies.ts'] >= 2, 'the ingest tried to reconnect');
        assert.deepEqual(ingest.list(), [], 'and gave up');
        const second = captures()[1];
        assert.equal(second[second.indexOf('-i') + 1], `${base}/dies.ts`, 'its own connection');
        assert.equal(second[second.length - 1], path.join(rec.work_dir, 'e2', 'archive.m3u8'), 'into the same recording');
        assert.deepEqual(recordings.listBySchedule(s.id).map(r => r.id), [rec.id], 'one row');
        await holdingTheMp4(async () => {
            await engine.cancelScheduled(s.id);
            await until(() => !engine.listActive().some(r => r.id === s.id), 'nothing captures');
            assert.equal(recordings.getById(rec.id).segment_state, 'finishing', 'not lost: it waits for its MP4');
            assert.ok(sizeOf(segmentOf(s, 1)) > 1024, 'what the shared feed gave is kept');
        });
        await until(() => recordings.getById(rec.id).status === 'completed', 'finished with it');
        assert.equal(recordings.getById(rec.id).segment_state, 'done');
    } finally {
        ingest.tuning.reconnectMs = 10000;
    }
});

// #274 (D-10): every recording's part is watched for a stall now, with one provider too. A silent shared feed is the
// ingest's to judge (it reconnects, or ends the feed, which ends the part once): the recording's watchdog acting on the
// same silence would end the part and then, its resume joining the same ingest, the next one as well.
test('#274: a single-provider recording on a silent shared feed is left to the ingest, which reconnects; the part goes on', async () => {
    const tuning = engine._failoverTuning;
    const saved = { ...tuning };
    const warned = [];
    const realWarn = console.warn;
    console.warn = (...a) => { warned.push(a.join(' ')); realWarn(...a); };
    const behindMs = ingest.tuning.behindMs;
    tuning.stallMs = 1000; // far shorter than the ingest's own rule below
    tuning.stallCheckMs = 250; // sampled well inside the limit (0576 review L6)
    ingest.tuning.behindMs = 3000;
    try {
        const s = due('pos_5', 'quiet');
        await until(() => sizeOf(segmentOf(s)) > 1024, 'some data');
        await until(() => connections['/quiet.ts'] >= 2, 'the ingest reconnected', 15000);
        const at = sizeOf(segmentOf(s));
        await until(() => sizeOf(segmentOf(s)) > at, 'the same part grows again');
        assert.equal(captures().length, 1, 'one run: the part was not ended for the feed\'s silence');
        assert.ok(!warned.some(l => /has had no data/.test(l)), 'no stall of the recording');
        assert.equal(engine._stallWatchCount(), 1, 'still watched');
        await engine.cancelScheduled(s.id);
    } finally {
        Object.assign(tuning, saved);
        ingest.tuning.behindMs = behindMs;
        console.warn = realWarn;
    }
});

test('#274: a single-provider recording whose ffmpeg stops reading a shared feed that still delivers is ended and continued', async () => {
    const tuning = engine._failoverTuning;
    const saved = { ...tuning };
    tuning.stallMs = 1000;
    tuning.stallCheckMs = 250;
    tuning.endGraceMs = 0;
    try {
        const s = due();
        await until(() => sizeOf(segmentOf(s)) > 1024, 'some data');
        fs.writeFileSync(stallFlag, '1'); // ffmpeg reads nothing more: its segment stops growing while the feed delivers
        try {
            await until(() => captures().length === 2, 'continued after the stall', 15000);
        } finally {
            fs.unlinkSync(stallFlag);
        }
        assert.match(recordings.getById(rowOf(s).id).error || '', /^Gaps: 1, .*no data/);
        assert.equal(recordings.listBySchedule(s.id).length, 1, 'one recording');
        await engine.cancelScheduled(s.id);
    } finally {
        Object.assign(tuning, saved);
    }
});

// 0576 review (Codex, high): the excuse for a silent feed was renewed by any sample that saw no new bytes since the one
// before, so a feed that arrives in bursts kept excusing an ffmpeg that reads its input and writes nothing: neither the
// watchdog nor the ingest (the feed is healthy) ever acted, and the rest of the programme was lost. The excuse now holds
// only while the feed has handed over nothing at all since the capture last grew.
test('#274: a single-provider capture that reads a bursty shared feed and writes nothing is ended within the limit and continued', async () => {
    const tuning = engine._failoverTuning;
    const saved = { ...tuning };
    tuning.stallMs = 1000;
    tuning.stallCheckMs = 250; // bursts every 600 ms: most samples see no new bytes since the last one
    tuning.endGraceMs = 0;
    try {
        const s = due('pos_6', 'bursty');
        await until(() => sizeOf(segmentOf(s)) > 1024, 'some data');
        fs.writeFileSync(deafFlag, '1'); // ffmpeg goes on reading and writes nothing more
        const deafAt = Date.now();
        try {
            await until(() => captures().length === 2, 'continued after the stall', 10000);
        } finally {
            fs.unlinkSync(deafFlag);
        }
        // The limit (1 s) from the last growth, at most one burst gap (0.6 s) and one sample (0.25 s) late, then the
        // exit and the next tick: well under 5 s, where the old excuse never let it stall at all.
        const tookMs = Date.now() - deafAt;
        assert.ok(tookMs < 5000, `continued ${tookMs} ms after it stopped writing`);
        assert.equal(connections['/bursty.ts'], 1, 'the feed was never the ingest\'s to end: one connection');
        assert.match(recordings.getById(rowOf(s).id).error || '', /^Gaps: 1, .*no data/);
        assert.equal(recordings.listBySchedule(s.id).length, 1, 'one recording');
        await engine.cancelScheduled(s.id);
    } finally {
        Object.assign(tuning, saved);
    }
});

test('a feed that ends hands ffmpeg every byte it had queued before stdin closes', async () => {
    const s = due();
    await until(() => engine.listActive().some(r => r.id === s.id && r.ingestKey), 'on the ingest');
    await until(() => sizeOf(segmentOf(s)) > 50000, 'some data');
    const [live] = ingest.list();
    const reader = ingest._registry.values().next().value;
    const [feed] = reader.subs; // the recording's subscription
    const segment = await holdingTheMp4(async () => {
        // ffmpeg falls behind (0224: what is queued when the feed ends must still reach it), then the feed ends.
        fs.writeFileSync(stallFlag, '1');
        try {
            await sleep(1500); // the pipe to ffmpeg and soundClock (#549) fill first
            assert.ok(feed.readableLength > 0, 'bytes are queued for ffmpeg');
            reader.close('test: upstream gone', { providerReason: true, reason: 'upstream-lost' });
        } finally {
            fs.unlinkSync(stallFlag);
        }
        // Its first run's ffmpeg ends with its input (the recording then goes on in a second run).
        await until(() => fs.readFileSync(path.join(rowOf(s).work_dir, 'e1', 'archive.m3u8'), 'utf8').includes('#EXT-X-ENDLIST'), 'the first run ended');
        const bytes = fs.readFileSync(segmentOf(s));
        await engine.cancelScheduled(s.id);
        return bytes;
    });
    assert.equal(segment.length, feed.bytesOut, 'every byte the feed was given reached ffmpeg');
    assert.equal(segment.length % 188, 0, 'whole packets: nothing cut mid-stream');
    assert.ok(live.subscribers.length >= 1);
    await until(() => rowOf(s).status === 'completed', 'its MP4 made');
});

// ---- DVR-4 (0232): a start that awaits its feed can be overtaken, and must then start nothing ----

/** ingest.subscribe held until the test settles it; the start is then waiting inside tick(). */
function holdSubscribe() {
    const real = ingest.subscribe;
    const held = {};
    replaceExport(ingest, 'subscribe', () => new Promise((resolve, reject) => { Object.assign(held, { resolve, reject, asked: true }); }));
    held.restore = () => { replaceExport(ingest, 'subscribe', real); };
    return held;
}
function fakeFeed() {
    const { PassThrough } = require('node:stream');
    const feed = new PassThrough();
    feed.left = 0;
    feed.leave = () => { feed.left++; feed.destroy(); };
    return feed;
}
async function startsWaiting(s, held) {
    const ticking = engine.tick();
    for (let i = 0; i < 200 && !held.asked; i++) await sleep(5);
    assert.ok(held.asked, 'the start is waiting for its feed');
    return { ticking };
}

test('DVR-4: cancelled while its feed is awaited - no ffmpeg, the feed is given back, the cancel stands', async () => {
    const held = holdSubscribe();
    try {
        const s = due();
        const { ticking } = await startsWaiting(s, held);
        await engine.cancelScheduled(s.id);
        assert.equal(scheduled.getById(s.id).status, 'cancelled');
        const feed = fakeFeed();
        held.resolve(feed);
        await ticking;
        await sleep(200);
        assert.equal(captures().length, 0, 'no capture started');
        assert.equal(feed.left, 1, 'the late subscription is released');
        assert.equal(scheduled.getById(s.id).status, 'cancelled', 'not overwritten with recording');
        assert.equal(recordings.listBySchedule(s.id).length, 0, 'no recording row');
        assert.ok(!engine.listActive().some(r => r.id === s.id));
        assert.equal([...coordinator._leases.values()].filter(l => l.scheduleId === s.id).length, 0, 'its lease is released');
    } finally {
        held.restore();
    }
});

test('DVR-4: a viewer takes the connection while the feed is awaited - the recording waits, it does not start', async () => {
    const held = holdSubscribe();
    try {
        const s = due();
        const { ticking } = await startsWaiting(s, held);
        // A forced viewer took the lease (admitViewer releases an unbound recording lease it sacrifices).
        for (const l of coordinator._leases.values()) if (l.scheduleId === s.id) coordinator.releaseLease(l);
        const feed = fakeFeed();
        held.resolve(feed);
        await ticking;
        await sleep(200);
        assert.equal(captures().length, 0);
        assert.equal(feed.left, 1);
        assert.notEqual(scheduled.getById(s.id).status, 'recording');
        assert.equal(recordings.listBySchedule(s.id).length, 0);
    } finally {
        held.restore();
    }
});

// 0445 (Codex 0444 round 1, high): "Change recording" (editScheduled) while a start awaits its feed. The tick started
// from its snapshot of the due row; the start must re-read the row's times and who wins its clashes.
test('0445: start-early cut while the feed is awaited, so the start is in the future - no capture, the feed and lease are given back', async () => {
    const held = holdSubscribe();
    try {
        const now = Date.now();
        const s = scheduled.create({ title: `Show ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 'ff',
            channel_name: 'pos_1', channel_logo: null, program_start: now + 2 * 60000, program_end: now + 60 * 60000,
            pre_buffer_min: 5, post_buffer_min: 0, created_by: 1, created_at: now }); // due: starts 3 min ago with 5 min early
        const { ticking } = await startsWaiting(s, held);
        const edit = engine.editScheduled(s.id, { pre: 0, post: null });
        assert.ok(edit.row, 'the edit is taken');
        const feed = fakeFeed();
        held.resolve(feed);
        await ticking;
        await sleep(200);
        assert.equal(captures().length, 0, 'no capture started');
        assert.equal(feed.left, 1, 'the feed is given back');
        assert.equal(scheduled.getById(s.id).status, 'scheduled', 'still scheduled, for its new start');
        assert.equal(recordings.listBySchedule(s.id).length, 0, 'no recording row');
        assert.equal([...coordinator._leases.values()].filter(l => l.scheduleId === s.id).length, 0, 'its lease is released');
    } finally {
        held.restore();
    }
});

test('0445: finish-late made longer while the feed is awaited, so it now loses a clash - it waits for the winner instead', async () => {
    await db.settings.update({ maxProviderStreams: 1 });
    const held = holdSubscribe();
    try {
        const now = Date.now();
        // The winner: another channel, made first, starting after this one's current end.
        const w = scheduled.create({ title: 'The winner', description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 'fl',
            channel_name: 'pos_2', channel_logo: null, program_start: now + 10 * 60000, program_end: now + 60 * 60000,
            pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now - 60000 });
        const s = due('pos_1', 'ff', 5 * 60000); // ends in 5 min: no clash yet
        const { ticking } = await startsWaiting(s, held);
        assert.ok(engine.editScheduled(s.id, { pre: null, post: 20 }).row, 'the edit is taken'); // now ends after w starts
        const feed = fakeFeed();
        held.resolve(feed);
        await ticking;
        await sleep(200);
        assert.equal(captures().length, 0, 'no capture started');
        assert.equal(feed.left, 1, 'the feed is given back');
        const row = scheduled.getById(s.id);
        assert.equal(row.status, 'waiting');
        assert.equal(row.clash_winner, w.id, 'waiting for the winner');
        assert.match(row.error, /^Clashes with “The winner”/);
        assert.equal([...coordinator._leases.values()].filter(l => l.scheduleId === s.id).length, 0, 'its lease is released');
        scheduled.setStatus(w.id, 'cancelled');
    } finally {
        held.restore();
        await db.settings.update({ maxProviderStreams: 6 });
    }
});

test('DVR-4: shutdown while the feed is awaited - nothing starts after stopAllActive', async () => {
    const held = holdSubscribe();
    try {
        const s = due();
        const { ticking } = await startsWaiting(s, held);
        await engine.stopAllActive(1000);
        const feed = fakeFeed();
        held.resolve(feed);
        await ticking;
        await sleep(200);
        assert.equal(captures().length, 0);
        assert.equal(feed.left, 1);
        assert.notEqual(scheduled.getById(s.id).status, 'recording');
    } finally {
        held.restore();
    }
});

// #329, Codex sign-off (high): a sync hands A's position to channel B; the schedule moves to B with the same source, item
// and start while its start awaits A's feed. The start must see the move (the stable identity) and record nothing of A.
test('#329: moved to B on the same position (a sync reassigned it) while A\'s feed is awaited: the feed and lease go back, nothing of A is recorded', async () => {
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_7', 'live', 'Chan A', 'Sport', 0, 7, 'cha', ?)`).run(`${A.id}:pos_7`, A.id, `${base}/cha.ts`);
    const held = holdSubscribe();
    try {
        const s = due('pos_7', 'cha');
        const stale = scheduled.getById(s.id);
        assert.equal(engine._startStillWanted(stale), true);
        const { ticking } = await startsWaiting(s, held);
        d.prepare(`UPDATE playlist_items SET name = 'Chan B', stable_id = 'chb', stream_url = ? WHERE id = ?`).run(`${base}/chb.ts`, `${A.id}:pos_7`);
        const moved = engine.moveScheduled(s.id, { sourceId: A.id, channelItemId: 'pos_7', channelName: 'Chan B', programStart: s.program_start, programEnd: s.program_end });
        assert.equal(moved.row?.channel_stable_id, 'chb', JSON.stringify(moved));
        assert.equal(engine._startStillWanted(stale), false, 'the stale start (stable id cha) is no longer wanted');
        assert.equal(engine._startStillWanted(scheduled.getById(s.id)), true, 'a start of the moved row is');
        const feed = fakeFeed();
        held.resolve(feed);
        await ticking;
        await sleep(200);
        assert.equal(feed.left, 1, 'the feed of A is given back');
        assert.equal(captures().length, 0, 'no capture of A');
        assert.equal(recordings.listBySchedule(s.id).length, 0, 'no recording row');
        assert.equal([...coordinator._leases.values()].filter(l => l.scheduleId === s.id).length, 0, 'its lease is released');
        assert.equal(scheduled.getById(s.id).channel_stable_id, 'chb');
    } finally {
        held.restore();
        d.prepare('DELETE FROM playlist_items WHERE id = ?').run(`${A.id}:pos_7`);
    }
});

// 1079 (#329, Codex round 2 on 1.6.2, high): the tick lists its due rows once, then awaits each start in turn. A later row
// moved while an earlier start awaits its feed is admitted (asked about, prompted for, marked waiting) as it is now, never
// as the listing had it.
test('1079: a due schedule moved while an earlier start awaits its feed is admitted on its new channel, never the old one', async () => {
    await db.settings.update({ maxProviderStreams: 2 }); // no clash between the two: both reach admission
    const held = holdSubscribe();
    const real = coordinator.requestForRecording;
    const asked = [];
    replaceExport(coordinator, 'requestForRecording', (schedule, ...rest) => { asked.push({ id: schedule.id, item: schedule.channel_item_id }); return real(schedule, ...rest); });
    try {
        const first = due('pos_1', 'ff');
        const second = due('pos_2', 'fl');
        const { ticking } = await startsWaiting(first, held);
        const moved = engine.moveScheduled(second.id, { sourceId: A.id, channelItemId: 'pos_6', channelName: 'Bursty',
            programStart: second.program_start, programEnd: second.program_end });
        assert.ok(moved.row, JSON.stringify(moved));
        await engine.cancelScheduled(first.id); // the first gives its (fake, endless) feed back; the tick goes on to the second
        held.restore();
        held.resolve(fakeFeed());
        await ticking;
        const forSecond = asked.filter(a => a.id === second.id).map(a => a.item);
        assert.ok(!forSecond.includes('pos_2'), `the old channel is never asked about (${forSecond})`);
        assert.equal(scheduled.getById(second.id).channel_item_id, 'pos_6');
    } finally {
        replaceExport(coordinator, 'requestForRecording', real);
        held.restore();
        await db.settings.update({ maxProviderStreams: 1 });
    }
});

// 1077 (#329, Codex round 1 on 1.6.2, high): a due start of an unresolvable channel awaits the coordinator; meanwhile the
// schedule moves to a channel that resolves. The stale start's resolve then fails: that must not fail the moved row, which
// the next tick starts on its new channel.
test('1077: moved while a start of an unresolvable channel awaits admission: not failed, the next tick records the new channel', async () => {
    const real = coordinator.requestForRecording;
    const held = {};
    replaceExport(coordinator, 'requestForRecording', () => new Promise(resolve => Object.assign(held, { resolve, asked: true })));
    try {
        sqlite.getDb().prepare(`INSERT OR REPLACE INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
            VALUES (?, ?, 'pos_99', 'live', 'No address', 'Sport', 0, 99, 'noaddress', NULL)`).run(`${A.id}:pos_99`, A.id);
        const s = due('pos_99', 'noaddress'); // listed without an address: routeFor fails (a channel that is not listed waits: #567)
        const ticking = engine.tick();
        for (let i = 0; i < 200 && !held.asked; i++) await sleep(5);
        assert.ok(held.asked, 'the start is waiting for admission');
        const moved = engine.moveScheduled(s.id, { sourceId: A.id, channelItemId: 'pos_2', channelName: 'Fox League',
            programStart: s.program_start, programEnd: s.program_end });
        assert.ok(moved.row, JSON.stringify(moved));
        replaceExport(coordinator, 'requestForRecording', real);
        held.resolve({ allowed: true, reason: 'test', lease: null });
        await ticking;
        const row = scheduled.getById(s.id);
        assert.notEqual(row.status, 'failed', `the moved schedule is not failed (${row.error})`);
        assert.equal(row.channel_item_id, 'pos_2');
        await until(() => connections['/fl.ts'] >= 1 && rowOf(s), 'the next tick records the new channel');
        assert.equal(scheduled.getById(s.id).status, 'recording');
    } finally {
        replaceExport(coordinator, 'requestForRecording', real);
    }
});
