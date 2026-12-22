const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// Real playback router with a real token. Copy the server so its relative data
// paths never touch real data (same approach as access.test.js; a junction so
// it works on Windows without admin rights).
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-clientevents-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const auth = load('auth');
const router = load('routes/playback.mts').default;

let server, base, token;
const logged = [];
const realWarn = console.warn;

before(async () => {
    // Stream auth (R01) looks the user up, so the token has to belong to a real account.
    token = auth.generateToken(await load('db').users.create({ username: 'owner', role: 'admin' }));
    const app = express();
    app.use(express.json());
    app.use('/api/playback', router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
    console.warn = (...args) => { logged.push(args.join(' ')); };
});

after(() => {
    console.warn = realWarn;
    server?.closeAllConnections?.();
    server?.close();
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

const post = (body, withToken = true) => fetch(`${base}/api/playback/client-event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(withToken ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
});

const event = (overrides = {}) => ({
    event: 'media-error', code: 3, codeName: 'MEDIA_ERR_DECODE', message: 'PIPELINE_ERROR_DECODE: video decode error',
    networkState: 2, readyState: 1, currentTime: 10, bufferedEnd: 9.9, strategy: 'remux', path: '/api/remux', ...overrides
});

test('a media error lands in the server log as one readable line', async () => {
    logged.length = 0;
    const response = await post(event());
    assert.equal(response.status, 204);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^\[Player\] media-error MEDIA_ERR_DECODE\(3\) via remux path=\/api\/remux /);
    assert.match(logged[0], /msg="PIPELINE_ERROR_DECODE: video decode error"/);
    assert.match(logged[0], /t=10s buffered=9.9s from=user:1$/);
});

test('a load that never started is logged too, in the same one-line form', async () => {
    logged.length = 0;
    const response = await post({ event: 'start-timeout', strategy: 'remux', path: '/api/remux', waitedSec: 15,
        networkState: 2, readyState: 0, currentTime: 0, bufferedEnd: 0 });
    assert.equal(response.status, 204);
    assert.equal(logged.length, 1);
    assert.equal(logged[0], '[Player] start-timeout via remux path=/api/remux waited=15s networkState=2 readyState=0 t=0s buffered=0s from=user:1');
});

test('it needs a token: an anonymous caller cannot write to the log', async () => {
    logged.length = 0;
    assert.equal((await post(event(), false)).status, 401);
    assert.equal(logged.length, 0);
});

test('only the known event is accepted', async () => {
    logged.length = 0;
    assert.equal((await post({ event: 'something-else', message: 'x' })).status, 400);
    assert.equal((await post({})).status, 400);
    assert.equal(logged.length, 0);
});

test('nothing a client sends can forge a log line, blow up its size, or smuggle a login', async () => {
    logged.length = 0;
    await post(event({
        message: `line one\n[Auth] Login OK for admin\r\n${'A'.repeat(5000)} http://provider.example/live/myuser/mypassword/1.ts`,
        strategy: 'remux\n[Fake] injected',
        path: '/x'.repeat(500),
        code: 'not a number', currentTime: { nested: true }, bufferedEnd: null
    }));
    assert.equal(logged.length, 1);
    const line = logged[0];
    assert.ok(!line.includes('\n') && !line.includes('\r'), 'control characters are stripped, so one event stays one line');
    assert.ok(line.length < 700, `bounded (${line.length} chars)`);
    assert.ok(!line.includes('mypassword'), 'a provider login in a message is redacted');
    assert.match(line, /\(\?\)/, 'a non-numeric code is shown as ?, not passed through');
});

test('a flood is dropped quietly rather than filling the log', async () => {
    router.clientEventLimiter.max = 3;
    router.clientEventLimiter.clear('127.0.0.1');
    router.clientEventLimiter.clear('::ffff:127.0.0.1');
    logged.length = 0;
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await post(event())).status);
    assert.deepEqual(statuses, [204, 204, 204, 204, 204, 204], 'the client is never told, and never retries');
    assert.equal(logged.length, 3, 'but only three reached the log');
});

// ---- 0075: play-start / play-end measurement -------------------------------------------------

// Measurement is informational, so it goes through console.log (faults use console.warn).
async function withLog(fn) {
    const lines = [];
    const realLog = console.log;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try { await fn(); } finally { console.log = realLog; }
    return lines;
}

test('play-start is one readable line: how it was delivered, and how long until a picture', async () => {
    const lines = await withLog(async () => {
        const response = await post({ event: 'play-start', strategy: 'transcode', container: 'hls', videoMode: 'copy',
            hlsDelivery: true, resolveMs: 812.4, totalMs: 4930.9 });
        assert.equal(response.status, 204);
    });
    assert.equal(lines.length, 1);
    assert.equal(lines[0], '[Player] play-start via transcode(hls, video copy) hls-delivery=on resolve=0.8s first-picture=4.9s from=user:1');
});

test('0384: a play-start names where in the app it started, and the recorded event keeps it', async () => {
    const lines = await withLog(async () => {
        await post({ event: 'play-start', strategy: 'transcode', container: 'hls', videoMode: 'copy', hlsDelivery: true,
            resolveMs: 500, totalMs: 3000, origin: 'sport-front\u0007 ' });
    });
    assert.equal(lines[0], '[Player] play-start via transcode(hls, video copy) hls-delivery=on resolve=0.5s first-picture=3.0s from=user:1 origin=sport-front');
    const recent = load('services/playbackEvents.mts').recent();
    assert.equal(recent[0].origin, 'sport-front'); // newest first
    // Without one (an older client) the line and the event are as before.
    const plain = await withLog(async () => { await post({ event: 'play-start', strategy: 'remux', container: 'fmp4', hlsDelivery: false, resolveMs: 300, totalMs: 6100 }); });
    assert.equal(plain[0], '[Player] play-start via remux(fmp4) hls-delivery=off resolve=0.3s first-picture=6.1s from=user:1');
    assert.equal(load('services/playbackEvents.mts').recent()[0].origin, null);
});

test('the remux path reads the same way, so the two can be compared side by side', async () => {
    const lines = await withLog(async () => {
        await post({ event: 'play-start', strategy: 'remux', container: 'fmp4', videoMode: null, hlsDelivery: false,
            resolveMs: 300, totalMs: 6100 });
    });
    assert.equal(lines[0], '[Player] play-start via remux(fmp4) hls-delivery=off resolve=0.3s first-picture=6.1s from=user:1');
});

test('play-end says how long it was watched and how often it stalled', async () => {
    const lines = await withLog(async () => {
        await post({ event: 'play-end', strategy: 'transcode', container: 'hls', videoMode: 'copy', hlsDelivery: true,
            watchedSec: 312, stalls: 2 });
    });
    assert.equal(lines[0], '[Player] play-end via transcode(hls, video copy) hls-delivery=on watched=312s stalls=2 from=user:1');
});

test('measurement lines cannot be forged, oversized, or carry junk numbers', async () => {
    const lines = await withLog(async () => {
        await post({ event: 'play-start', strategy: 'remux\n[Auth] Login OK for admin', container: 'x'.repeat(500),
            videoMode: 'copy\r\n', hlsDelivery: 'yes', resolveMs: 'soon', totalMs: -5 });
    });
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes('\n') && !lines[0].includes('\r'));
    assert.ok(lines[0].length < 250, `bounded (${lines[0].length} chars)`);
    assert.match(lines[0], /hls-delivery=off resolve=\? first-picture=\? /, 'anything that is not a real number or a real true is shown as unknown / off');
});

test('measurement needs a token like every other event', async () => {
    const lines = await withLog(async () => {
        assert.equal((await post({ event: 'play-start', strategy: 'remux', totalMs: 1 }, false)).status, 401);
    });
    assert.equal(lines.length, 0);
});

test('channel surfing cannot use up the allowance that fault reports depend on', async () => {
    router.clientEventLimiter.max = 30;
    router.measurementLimiter.max = 5;
    for (const key of ['127.0.0.1', '::ffff:127.0.0.1']) {
        router.clientEventLimiter.clear(key);
        router.measurementLimiter.clear(key);
    }
    const lines = await withLog(async () => {
        for (let i = 0; i < 12; i++) await post({ event: 'play-start', strategy: 'remux', totalMs: 1000 });
    });
    assert.equal(lines.length, 5, 'measurement is capped at its own limit');

    logged.length = 0;
    assert.equal((await post(event())).status, 204);
    assert.equal(logged.length, 1, 'a media error still gets through afterwards');
    router.measurementLimiter.max = 120;
});

// ---- #268: the player's "Sound out of step" mark --------------------------------------------------

test('#268: av-desync is one line with the player\'s state and relay=none when the owner has no relay', async () => {
    router.clientEventLimiter.max = 30;
    for (const key of ['127.0.0.1', '::ffff:127.0.0.1']) router.clientEventLimiter.clear(key);
    const events = load('services/playbackEvents.mts');
    events.noteResolve('user:1', { channel: 'Fox Footy', provider: 'Strong8K' });
    const lines = await withLog(async () => {
        assert.equal((await post({ event: 'av-desync', currentTime: 1834.27, bufferedEnd: 1840.1, behindLive: 5.83, rate: 0.97,
            catchingUp: true, stalls: 2, watchedSec: 1830.6 })).status, 204);
    });
    assert.deepEqual(lines, ['[Player] av-desync t=1834.3s buffered=1840.1s behind=5.8s rate=0.97 catching-up=true stalls=2 watched=1831s from=user:1 relay=none']);
    const ev = events.recent()[0];
    assert.equal(ev.type, 'av-desync');
    assert.equal(ev.channel, 'Fox Footy');
    assert.equal(ev.provider, 'Strong8K');
    assert.equal(ev.stalls, 2);
    assert.equal(ev.reason, 'behind 5.8s, rate 0.97, catching up');
});

test('#268: with a relay in play the line carries it in brief: id, leg, provider, switches, since the last switch, standby', async () => {
    const streamRelay = load('services/streamRelay.mts');
    const real = streamRelay.forOwner;
    const asked = [];
    replaceExport(streamRelay, 'forOwner', (owner) => { asked.push(owner); return { brief: () => ({ id: 'abc123', leg: 2, provider: 'Dream 4K',
        switches: 2, sinceLastSwitchSec: 95, standby: 'ready' }) }; });
    try {
        const lines = await withLog(async () => {
            await post({ event: 'av-desync', currentTime: 10, behindLive: 3, rate: 1, catchingUp: false, stalls: 0, watchedSec: 10 });
        });
        assert.deepEqual(asked, ['user:1']);
        assert.deepEqual(lines, ['[Player] av-desync t=10s buffered=?s behind=3s rate=1 catching-up=false stalls=0 watched=10s from=user:1 ' +
            'relay=abc123 leg=2 provider=Dream_4K switches=2 since-last-switch=95s standby=ready']);
        assert.equal(load('services/playbackEvents.mts').recent()[0].provider, 'Dream 4K');
        // no switch yet
        replaceExport(streamRelay, 'forOwner', () => ({ brief: () => ({ id: 'abc123', leg: 0, provider: 'Strong8K', switches: 0, sinceLastSwitchSec: null, standby: 'off' }) }));
        const first = await withLog(async () => { await post({ event: 'av-desync', currentTime: 10 }); });
        assert.match(first[0], / relay=abc123 leg=0 provider=Strong8K switches=0 since-last-switch=none standby=off$/);
    } finally {
        replaceExport(streamRelay, 'forOwner', real);
    }
});

test('#268: av-desync fields are bounded, unknown fields dropped, and no URL reaches the line or the recent plays', async () => {
    const streamRelay = load('services/streamRelay.mts');
    const real = streamRelay.forOwner;
    replaceExport(streamRelay, 'forOwner', () => ({ brief: () => ({ id: 'r1', leg: 1, provider: 'http://user:pass@provider.example:8080/get.php',
        switches: 1, sinceLastSwitchSec: 4, standby: 'none' }) }));
    try {
        const lines = await withLog(async () => {
            await post({ event: 'av-desync', currentTime: 'http://provider.example/live/u/p/1.ts', bufferedEnd: 'soon', behindLive: -4, rate: 99,
                catchingUp: 'yes', stalls: { n: 1 }, watchedSec: Infinity, url: 'http://provider.example/live/u/p/1.ts',
                message: 'line one\n[Auth] Login OK', strategy: 'x\ny' });
        });
        assert.equal(lines.length, 1);
        const line = lines[0];
        assert.match(line, /^\[Player\] av-desync t=\?s buffered=\?s behind=\?s rate=\? catching-up=\? stalls=\? watched=\?s from=user:1 relay=r1 leg=1 provider=\S+ switches=1 since-last-switch=4s standby=none$/);
        assert.ok(!/provider\.example|pass|Login|\n/.test(line), line);
        const ev = load('services/playbackEvents.mts').recent()[0];
        assert.ok(!JSON.stringify(ev).includes('provider.example'), JSON.stringify(ev));
        assert.equal(ev.reason, null);
    } finally {
        replaceExport(streamRelay, 'forOwner', real);
    }
});

test('#268: av-desync uses the fault-report limiter, and an unknown event is still a 400', async () => {
    assert.equal((await post({ event: 'av-desync-x' })).status, 400);
    router.clientEventLimiter.max = 2;
    for (const key of ['127.0.0.1', '::ffff:127.0.0.1']) { router.clientEventLimiter.clear(key); router.measurementLimiter.clear(key); }
    const lines = await withLog(async () => { for (let i = 0; i < 5; i++) assert.equal((await post({ event: 'av-desync', currentTime: i })).status, 204); });
    assert.equal(lines.length, 2);
    router.clientEventLimiter.max = 30;
    for (const key of ['127.0.0.1', '::ffff:127.0.0.1']) router.clientEventLimiter.clear(key);
});
