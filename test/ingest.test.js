const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { Writable } = require('node:stream');

// Wave 5 (R2, phase 5a): the shared ingest on its own, against a fake provider over local HTTP that
// sends real-looking MPEG-TS (188-byte packets, a PAT every 20). docs/SHARED-INGEST.md has the
// design; these are its promises: one connection for any number of subscribers, the provider's own
// bytes from a PAT, reconnect then give up, eviction of a slow reader, the linger, redirects,
// MPEG-TS only, a bounded buffer. The old code has no ingest.
const ingest = require('../server/services/ingest.mts');
const T = ingest.tuning;
const TUNING = { ...T };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function packet(pid, n) {
    const p = Buffer.alloc(188, 0xff);
    p[0] = 0x47;
    p[1] = (pid === 0 ? 0x40 : 0) | ((pid >> 8) & 0x1f);
    p[2] = pid & 0xff;
    p[3] = 0x10 | (n & 0x0f);
    p.writeUInt32BE(n, 4); // a counter, so bytes can be followed
    return p;
}
let seq = 0;
const nextPackets = (count) => Buffer.concat(Array.from({ length: count }, () => { const n = seq++; return packet(n % 20 === 0 ? 0 : 256, n); }));

// behaviour per path: 'ts' streams forever; 'html' is a web page; 'drop' sends a little then cuts
// once (then streams); 'dead' answers nothing after the first connection; 'redirect' -> /ts.
let connections = {};
let dropDone = false;
let server, base;
before(async () => {
    server = http.createServer((req, res) => {
        const path = req.url.split('?')[0];
        connections[path] = (connections[path] || 0) + 1;
        if (path === '/redirect') { res.writeHead(302, { Location: '/ts' }); return res.end(); }
        if (path === '/html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html>' + 'x'.repeat(2000) + '</html>'); }
        if (path === '/dead' && connections[path] > 1) { req.socket.destroy(); return; }
        // I1: answers 200 and then nothing (or less than three packets); '/reheaders' streams on its
        // first connection, cuts, and every reconnect is headers only.
        if (path === '/headers' || (path === '/reheaders' && connections[path] > 1)) { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.flushHeaders(); return; }
        if (path === '/partial') { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); res.write(nextPackets(2)); return; }
        res.writeHead(200, { 'Content-Type': 'video/mp2t' });
        if (path === '/burst') res.write(nextPackets(2000)); // 376 kB at once, then as /ts
        const timer = setInterval(() => {
            if (res.destroyed) return clearInterval(timer);
            res.write(nextPackets(40));
        }, 10);
        if ((path === '/drop' && !dropDone) || path === '/dead' || path === '/reheaders') {
            setTimeout(() => { dropDone = true; clearInterval(timer); req.socket.destroy(); }, 150);
        }
        res.on('close', () => clearInterval(timer));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => {
    ingest.closeAll('test over');
    Object.assign(T, TUNING);
    connections = {};
    dropDone = false;
});
after(() => { server.closeAllConnections?.(); server.close(); });

async function until(cond, label, ms = 10000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) return; await sleep(25); }
    assert.fail(`timed out waiting for: ${label}`);
}
const collect = (sub) => { const parts = []; sub.on('data', d => parts.push(d)); return () => Buffer.concat(parts); };

test('MPEG-TS only: a web page is refused, and the caller uses its usual path', async () => {
    await assert.rejects(ingest.subscribe({ pool: 'p', url: `${base}/html`, purpose: 'recording' }), (err) => err.ingestRefused === true);
    assert.equal(ingest.list().length, 0);
    await assert.rejects(ingest.subscribe({ pool: 'p', url: 'rtmp://example.invalid/x' }), (err) => err.ingestRefused === true);
});

test('two subscribers, one provider connection; each starts at a PAT with the provider\'s own bytes', async () => {
    const a = await ingest.subscribe({ pool: 'p', url: `${base}/ts`, purpose: 'recording' });
    const gotA = collect(a);
    await until(() => gotA().length > 188 * 100, 'A has data');
    const b = await ingest.subscribe({ pool: 'p', url: `${base}/ts`, purpose: 'viewer' });
    const gotB = collect(b);
    await until(() => gotB().length > 188 * 100, 'B has data');
    assert.equal(connections['/ts'], 1, 'one connection for both');
    const bufA = gotA(), bufB = gotB();
    assert.equal(bufB.length % 188, 0);
    assert.equal(bufB[0], 0x47);
    assert.equal(((bufB[1] & 0x1f) << 8) | bufB[2], 0, 'the late joiner starts at a PAT');
    // B's bytes are a run of A's: the same packets, in order, nothing re-muxed.
    const firstB = bufB.readUInt32BE(4);
    const at = bufA.indexOf(bufB.subarray(0, 188));
    assert.ok(at >= 0, `packet ${firstB} is in A's stream`);
    const common = Math.min(bufA.length - at, bufB.length);
    assert.ok(bufA.subarray(at, at + common).equals(bufB.subarray(0, common)), 'identical bytes from there');
    assert.ok(ingest.liveFor('p', `${base}/ts`), 'live: joining it needs no new connection');
    assert.equal(ingest.liveFor('other-pool', `${base}/ts`), null, 'another pool is another connection');
    a.leave(); b.leave();
});

test('a dropped connection is reconnected and the subscribers carry on', async () => {
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/drop` });
    const got = collect(sub);
    let ended = false;
    sub.on('ingest-end', () => { ended = true; });
    await until(() => connections['/drop'] === 2 && ingest.list()[0]?.state === 'live', 'reconnected');
    assert.equal(ended, false);
    const before = got().length;
    await until(() => got().length > before, 'bytes flow again');
    assert.equal(ingest.list()[0].reconnects, 1);
    sub.leave();
});

test('#588: the waits before a reconnect start again once a feed has brought data for a good while; one that keeps dropping waits longer each time', async () => {
    Object.assign(T, { backoffMs: [20, 400, 800], reconnectMs: 5000, placeholderCheck: false });
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/ts` });
    collect(sub);
    const feed = sub.ingest, gaps = [], real = Date.now;
    sub.on('reconnected', (i) => gaps.push(i.gapSec * 1000));
    let ahead = 0;
    Date.now = () => real() + ahead;
    // `seconds` pass with a packet every `every` seconds, then the connection is lost.
    const playsFor = async (seconds, every = 1, packets = 60) => {
        for (let t = every; t <= seconds; t += every) { ahead += every * 1000; feed.onData(nextPackets(packets)); }
        ahead += (seconds % every) * 1000;
        const n = gaps.length;
        feed.dropRequest();
        feed.onUpstreamGone('a test');
        await until(() => gaps.length > n, 'reconnected');
    };
    try {
        for (let i = 0; i < 3; i++) await playsFor(310);
        assert.ok(gaps.every(g => g < 350), `steady in between: the first wait each time (${gaps})`);
        await playsFor(31); await playsFor(31);
        assert.ok(gaps[3] >= 390 && gaps[4] >= 790, `dropped every 31 s: longer each time (${gaps})`);
        await playsFor(400, 20);
        assert.ok(gaps[5] >= 790, `mostly silent: not steady (${gaps})`);
        await playsFor(400, 4.9, 1);
        assert.ok(gaps[6] >= 790, `one packet every 4.9 s: not steady (${gaps})`);
        // With a clock of its own, that counts as well: here it stands still.
        let clock = 0;
        const withClock = (step) => { const p = Buffer.alloc(188, 0xff); p[0] = 0x47; p[1] = 1; p[3] = 0x30; p[4] = 7; p[5] = 0x10;
            clock += step * 90000; p.writeUInt32BE(Math.floor(clock / 2), 6); p[10] = (clock % 2) << 7; p[11] = 0; return p; };
        const ticks = (step) => { const real = feed.onData; feed.onData = function (b) { real.call(this, Buffer.concat([withClock(step), b])); }; return () => { delete feed.onData; }; };
        let off = ticks(0);
        await playsFor(310);
        off();
        assert.ok(gaps[7] >= 790, `its clock stands still: not steady (${gaps})`);
        off = ticks(1);
        await playsFor(310);
        off();
        assert.ok(gaps[8] < 350, `it moves: steady (${gaps})`);
        await playsFor(31); await playsFor(31); await playsFor(310);
        assert.ok(gaps[11] < 350, `steady again (${gaps})`);
        assert.equal(ingest.list()[0].reconnects, 12, 'the count on Status is of its whole life');
    } finally { Date.now = real; }
    sub.leave();
});

test('a provider that cannot be had back: every subscriber ends with upstream-lost, the provider to blame', async () => {
    T.reconnectMs = 400;
    T.backoffMs = [50, 100, 200];
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/dead` });
    collect(sub);
    const [end] = await once(sub, 'ingest-end');
    assert.deepEqual(end, { reason: 'upstream-lost', providerReason: true });
    assert.ok(connections['/dead'] >= 2, 'it tried again first');
    assert.equal(ingest.list().length, 0);
    assert.equal(ingest.status().recent[0].state, 'closed');
});

test('a subscriber that does not read is evicted; the others are not slowed', async () => {
    Object.assign(T, { slowBytes: 64 * 1024, slowMs: 300 });
    const reader = await ingest.subscribe({ pool: 'p', url: `${base}/ts` });
    const got = collect(reader);
    const idle = await ingest.subscribe({ pool: 'p', url: `${base}/ts` });
    idle.pause();
    const [end] = await once(idle, 'ingest-end');
    assert.deepEqual(end, { reason: 'slow-consumer', providerReason: false });
    const n = got().length;
    await until(() => got().length > n, 'the reader still gets bytes');
    reader.leave();
});

/** Packets of the feed in what a reader got, by the counter in each: whole only when none is missing. */
const countersOf = (buf) => Array.from({ length: Math.floor(buf.length / 188) }, (_, i) => buf.readUInt32BE(i * 188 + 4));
const LIMIT = { slowBytes: 128 * 1024, slowMs: 1500 };

test('#568: a recording reads its way through a burst, every packet of it, and is not ended', async () => {
    Object.assign(T, LIMIT);
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/burst`, purpose: 'recording' });
    let end = null;
    sub.on('ingest-end', (e) => { end = e; });
    await until(() => sub.readableLength > 376000, 'the burst waits unread'); // ffmpeg is starting
    assert.notEqual(sub.slowSince, null, 'it is over the limit');
    const got = collect(sub);
    await sleep(1700); // past slowMs
    assert.equal(end, null);
    assert.equal(sub.slowSince, null, 'back under the limit');
    const n = countersOf(got());
    assert.ok(n.length > 2000);
    assert.ok(n.every((x, i) => i === 0 || x === n[i - 1] + 1), 'nothing of it is missing');
    sub.leave();
});

test('#585: a viewer and a standby read their way through a burst too, every packet of it', async () => {
    for (const purpose of ['viewer', 'standby']) {
        Object.assign(T, LIMIT);
        const sub = await ingest.subscribe({ pool: `burst-${purpose}`, url: `${base}/burst`, purpose });
        await until(() => sub.readableLength > 376000, 'the burst waits unread'); // ffmpeg is starting
        assert.equal(sub.endReason, null, `${purpose}: not ended while it starts`);
        const got = collect(sub);
        await until(() => sub.slowSince === null, 'back under the limit');
        await sleep(200);
        assert.equal(sub.endReason, null);
        const n = countersOf(got());
        assert.ok(n.length > 2000 && n.every((x, i) => i === 0 || x === n[i - 1] + 1), `${purpose}: nothing of it is missing`);
        sub.leave();
        ingest.closeAll('next reader'); // its feed would go on counting packets
    }
});

test('#585: a viewer that stays behind is ended after a while, and the log says why', async () => {
    Object.assign(T, LIMIT);
    const said = [], real = console.log;
    console.log = (...a) => { said.push(a.join(' ')); };
    try {
        const stuck = await ingest.subscribe({ pool: 'stuck', url: `${base}/burst`, purpose: 'viewer' });
        const at = Date.now();
        assert.deepEqual((await once(stuck, 'ingest-end'))[0], { reason: 'slow-consumer', providerReason: false });
        assert.ok(Date.now() - at >= 1000, 'not at once');
        assert.equal(said.filter(l => /a reader \(viewer\) is ended as too slow: [\d.]+ MB unread/.test(l)).length, 1, said.join('\n'));
        stuck.leave();
    } finally { console.log = real; }
});

test('#585: viewers that use up their allowance leave the recordings theirs', async () => {
    Object.assign(T, { ...LIMIT, slowMs: 60000, burstBytes: 1024 * 1024 });
    const viewers = [];
    for (const pool of ['v1', 'v2', 'v3']) viewers.push(await ingest.subscribe({ pool, url: `${base}/burst`, purpose: 'viewer' }));
    await until(() => viewers.some(v => v.endReason), 'the viewers used theirs up', 5000);
    const rec = await ingest.subscribe({ pool: 'rec', url: `${base}/burst`, purpose: 'recording' });
    await until(() => rec.slowSince !== null, 'the recording is over the limit');
    await sleep(100);
    assert.equal(rec.endReason, null);
    for (const s of [...viewers, rec]) s.leave();
});

test('#585: a viewer ended as too slow lets go of what it had not read, and what it is piped into ends', async () => {
    Object.assign(T, LIMIT);
    const stuck = await ingest.subscribe({ pool: 'p', url: `${base}/burst`, purpose: 'viewer' });
    let taken = 0;
    const ffmpeg = new Writable({ highWaterMark: 1024, write(chunk, enc, done) { taken += chunk.length; this.goOn = done; } }); // hangs
    stuck.pipe(ffmpeg);
    const read = stuck.read;
    let most = 0;
    stuck.read = function (n) { const chunk = read.call(this, n); if (this.endReason && chunk) most = Math.max(most, chunk.length); return chunk; };
    await once(stuck, 'ingest-end');
    const had = taken;
    await until(() => stuck.readableLength === 0, 'nothing of it is kept');
    assert.ok(most <= 64 * 1024, `never copied whole (${most})`);
    const ended = once(ffmpeg, 'finish');
    for (let i = 0; i < 100 && !ffmpeg.writableFinished; i++) { ffmpeg.goOn?.(); await sleep(10); }
    await ended;
    assert.ok(taken - had < 256 * 1024, `only what the pipe already held is written (${taken - had})`);
});

test('#585: stuck viewers never cost a healthy one its stream', async () => {
    Object.assign(T, { ...LIMIT, slowMs: 60000, burstBytes: 1024 * 1024 });
    const stuck = [];
    for (const pool of ['s1', 's2']) stuck.push(await ingest.subscribe({ pool, url: `${base}/burst`, purpose: 'viewer' }));
    await until(() => stuck[0].slowSince !== null && stuck[1].slowSince !== null, 'both are stuck');
    const healthy = await ingest.subscribe({ pool: 'h', url: `${base}/burst`, purpose: 'viewer' });
    await until(() => stuck[0].endReason, 'the one stuck the longest is ended', 5000);
    await sleep(300);
    assert.equal(healthy.endReason, null);
    collect(healthy);
    await until(() => healthy.slowSince === null, 'it catches up');
    assert.equal(healthy.endReason, null);
    for (const s of [...stuck, healthy]) s.leave();
});

test('#568: a recording that stays behind is ended after a while', async () => {
    Object.assign(T, LIMIT);
    const stuck = await ingest.subscribe({ pool: 'p', url: `${base}/burst`, purpose: 'recording' });
    const at = Date.now();
    assert.deepEqual((await once(stuck, 'ingest-end'))[0], { reason: 'slow-consumer', providerReason: false });
    assert.ok(Date.now() - at >= 1000, 'not at once');
    stuck.leave(); // unread, it would keep its share of the allowance in the next test
});

test('#568: recordings share one allowance; a second one over the limit is ended at once when it is used up', async () => {
    Object.assign(T, { ...LIMIT, slowMs: 60000, burstBytes: 2 * 1024 * 1024 });
    const first = await ingest.subscribe({ pool: 'one', url: `${base}/burst`, purpose: 'recording' });
    const second = await ingest.subscribe({ pool: 'two', url: `${base}/burst`, purpose: 'recording' });
    await until(() => first.endReason || second.endReason, 'one is ended', 5000);
    assert.ok(first.readableLength + second.readableLength <= 2.2 * 1024 * 1024, `together ${first.readableLength + second.readableLength} B`);
    // the one that has ended and is never read still holds its share
    const third = await ingest.subscribe({ pool: 'three', url: `${base}/burst`, purpose: 'recording' });
    await until(() => third.endReason, 'the third is ended', 2000);
    assert.ok(third.readableLength < 1024 * 1024);
    for (const s of [first, second, third]) s.leave();
    const after = await ingest.subscribe({ pool: 'four', url: `${base}/burst`, purpose: 'recording' });
    await sleep(300);
    assert.equal(after.endReason, null, 'what they held is given back');
    after.leave();
});

test('#568: caught up during a silence, a recording has the whole time again at the next burst', async () => {
    Object.assign(T, LIMIT);
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/ts`, purpose: 'recording' });
    sub.ingest.request?.destroy?.(); // the feed is silent from here: what comes is handed over below
    sub.deliver(nextPackets(1000));
    assert.notEqual(sub.slowSince, null);
    while (sub.read() !== null) { /* all of it */ }
    assert.equal(sub.slowSince, null, 'known without new data');
    await sleep(1600);
    sub.deliver(nextPackets(1000));
    assert.equal(sub.endReason, null);
    sub.leave();
});

test('the last subscriber leaving lingers; a rejoin in time reuses the connection, then it closes', async (t) => {
    T.lingerMs = 2000;
    const first = await ingest.subscribe({ pool: 'p', url: `${base}/ts` });
    // The lingers run on a clock of our own, so just before and just after their end are both seen.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    first.leave();
    t.mock.timers.tick(T.lingerMs - 1);
    assert.equal(ingest.list().length, 1, 'still lingering');
    const again = await ingest.subscribe({ pool: 'p', url: `${base}/ts` });
    assert.equal(connections['/ts'], 1, 'rejoined within the linger');
    again.leave();
    t.mock.timers.tick(T.lingerMs - 1);
    assert.equal(ingest.list().length, 1, 'left a second time, it lingers again, to the last moment');
    t.mock.timers.tick(1);
    assert.equal(ingest.list().length, 0, 'closed after the linger');
});

test('a redirect is followed; the buffer stays under its byte cap', async () => {
    T.bufferBytes = 100 * 1024;
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/redirect` });
    const got = collect(sub);
    await until(() => got().length > 200 * 1024, 'past the cap');
    assert.equal(connections['/ts'], 1);
    const [state] = ingest.list();
    assert.ok(state.bufferBytes <= 100 * 1024 + 40 * 188, `buffer ${state.bufferBytes} bytes`);
    assert.ok(state.kbps > 0);
    sub.leave();
});

test('the subscriber that opened the ingest gets everything its connection brought, from the first PAT', async () => {
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/ts` });
    const got = collect(sub);
    await until(() => got().length > 188 * 200, 'data');
    const first = got();
    assert.equal(((first[1] & 0x1f) << 8) | first[2], 0, 'a PAT');
    // The provider's first PAT on this connection is within its first 20 packets.
    assert.ok(first.readUInt32BE(4) % 20 === 0);
    sub.leave();
});

// ---- I1 (0230): every wait has an absolute end ---------------------------------------------

const settles = (promise) => promise.then(() => ({ ok: true }), (err) => ({ ok: false, err }));

for (const [label, path] of [['headers and then nothing', '/headers'], ['two packets and then nothing', '/partial']]) {
    test(`I1: ${label} - the caller settles at the first-bytes deadline, refused for the provider, nothing left open`, async () => {
        T.firstBytesMs = 200;
        const started = Date.now();
        const result = await settles(ingest.subscribe({ pool: 'p', url: `${base}${path}`, purpose: 'probe' }));
        assert.equal(result.ok, false);
        assert.equal(result.err.ingestRefused, true);
        assert.equal(result.err.providerReason, true);
        assert.ok(Date.now() - started < 4000, 'bounded');
        assert.equal(ingest.list().length, 0);
        assert.match(ingest.status().recent[0].state, /closed/);
    });
}

test('I1: a reconnect that gets headers but no MPEG-TS gives up at the reconnect bound; subscribers end upstream-lost', async () => {
    T.reconnectMs = 400;
    T.backoffMs = [50, 100, 200];
    const sub = await ingest.subscribe({ pool: 'p', url: `${base}/reheaders` });
    collect(sub);
    const started = Date.now();
    const [end] = await once(sub, 'ingest-end');
    assert.deepEqual(end, { reason: 'upstream-lost', providerReason: true });
    assert.ok(Date.now() - started < 5000, 'bounded');
    assert.ok(connections['/reheaders'] >= 2, 'it did reconnect');
    assert.equal(ingest.list().length, 0);
});

test('I1: closing an ingest that is still connecting settles every waiter as a cancellation, not a provider failure', async () => {
    const a = settles(ingest.subscribe({ pool: 'p', url: `${base}/headers`, purpose: 'viewer' }));
    const b = settles(ingest.subscribe({ pool: 'p', url: `${base}/headers`, purpose: 'recording' }));
    await until(() => connections['/headers'] === 1, 'connecting');
    ingest.closeKey(ingest.keyOf('p', `${base}/headers`), 'released');
    for (const r of await Promise.all([a, b])) {
        assert.equal(r.ok, false);
        assert.equal(r.err.ingestCancelled, true);
        assert.equal(r.err.providerReason, false);
        assert.notEqual(r.err.ingestRefused, true, 'not a refusal: a caller must not open its own connection instead');
    }
    const c = settles(ingest.subscribe({ pool: 'p', url: `${base}/headers` }));
    await until(() => connections['/headers'] === 2, 'connecting again');
    ingest.closeAll('shutdown');
    assert.equal((await c).err.ingestCancelled, true, 'shutdown too');
});

test('I1: a connecting ingest is not idle - another stream in the pool does not close it from under its caller', async () => {
    const waiting = settles(ingest.subscribe({ pool: 'p', url: `${base}/headers` }));
    await until(() => connections['/headers'] === 1, 'connecting');
    const other = await ingest.subscribe({ pool: 'p', url: `${base}/ts` });
    assert.equal(ingest.list().filter(i => i.state === 'connecting').length, 1, 'still connecting for its caller');
    other.leave();
    ingest.closeAll('test over');
    assert.equal((await waiting).ok, false);
});
