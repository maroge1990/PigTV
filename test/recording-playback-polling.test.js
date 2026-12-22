const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// The real recordings and info routers over a real database, with ffmpeg / ffprobe stood in for
// (so this needs neither). A copy of the server keeps its data/ folder away from the real one
// (same approach as native-playback.test.js; a junction so it works on Windows without admin).
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-recpoll-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json')); // routes/info.mts reads it
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';

const load = p => require(path.join(sandbox, 'server', p));
const engine = load('services/recordingEngine.mts');
const auth = load('auth.mts');
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const { recordings, initSchema } = load('db/recordingsDb.mts');
initSchema();

const dir = path.join(sandbox, 'recordings');
fs.mkdirSync(dir, { recursive: true });

const calls = { ffmpeg: 0 };
let behaviour;
beforeEach(() => {
    calls.ffmpeg = 0;
    behaviour = { delayMs: 20, exitCode: 0 };
    engine._nativeTools.startGraceMs = 1500; // the real value unless a test shortens it
    engine._nativeTools.codecs = async () => ({ video: 'h264', audio: 'aac' });
    engine._nativeTools.duration = async () => 60;
    engine._nativeTools.ffmpeg = async (args) => {
        calls.ffmpeg++;
        const out = args[args.length - 1];
        fs.writeFileSync(out, 'work in progress');
        await new Promise(r => setTimeout(r, behaviour.delayMs));
        if (behaviour.exitCode === 0) fs.writeFileSync(out, 'remuxed');
        return { code: behaviour.exitCode, tail: behaviour.exitCode ? [`Error muxing a packet writing ${out}`] : [] };
    };
});

let n = 0;
function makeRecording({ completed = true, createFile = true } = {}) {
    const base = `Show ${++n} - 2026-09-19 19-30`;
    const file = path.join(dir, `${base}.mkv`);
    if (createFile) fs.writeFileSync(file, 'mkv-bytes');
    const row = recordings.create({ scheduled_id: n, title: `Show ${n}`, channel_name: 'ABC', channel_logo: null,
        source_id: 1, channel_item_id: 'pos_1', file_path: file, started_at: Date.now() });
    if (completed) recordings.finish(row.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: 9, duration_sec: 3600 });
    return { id: row.id, file };
}

let server, base, token;
before(async () => {
    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken({ ...user, id: 1 });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth.mts').default); // loading it is what registers the JWT strategy
    app.use('/api/recordings', load('routes/recordings.mts').default);
    app.use('/api/info', load('routes/info.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

async function get(route, { withToken = true } = {}) {
    const response = await fetch(`${base}${route}`, { headers: withToken ? { Authorization: `Bearer ${token}` } : {} });
    let body = null;
    try { body = await response.json(); } catch { /* no body */ }
    return { status: response.status, retryAfter: response.headers.get('retry-after'), body };
}
const wait = (ms) => new Promise(r => setTimeout(r, ms));

test('without ?async the request still waits for the remux and answers 200 - existing clients are unchanged', async () => {
    const r = makeRecording();
    behaviour.delayMs = 120;
    const res = await get(`/api/recordings/${r.id}/playback`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { url: `/api/recordings/${r.id}/media.mp4`, container: 'mp4', durationSec: 3600 });
    assert.equal(calls.ffmpeg, 1);
});

test('#514: ?audio=1 adds the sound of the file that plays; without it, and when it cannot be read, the answer is as before', async () => {
    const shareFs = load('services/shareFs.mts'), real = shareFs.soundOf;
    let sound = async () => ({ codecs: ['eac3'], stereo: { dolbyAt: 1, stereoAt: 2 } });
    replaceExport(shareFs, 'soundOf', (f) => { assert.match(f, /\.mp4$/); return sound(); });
    try {
        const r = makeRecording(), plain = { url: `/api/recordings/${r.id}/media.mp4`, container: 'mp4', durationSec: 3600 };
        const ask = async (q) => (await get(`/api/recordings/${r.id}/playback?async=1${q}`)).body;
        assert.deepEqual(await ask('&audio=1'), { ...plain, audioCodecs: ['eac3'], stereoUrl: `/api/recordings/${r.id}/stereo.mp4` });
        assert.deepEqual(await ask(''), plain);
        fs.utimesSync(r.file.replace(/mkv$/, 'native.mp4'), 1, 1); // another version of the file
        sound = async () => ({ codecs: ['eac3'], stereo: null });
        assert.deepEqual(await ask('&audio=1'), { ...plain, audioCodecs: ['eac3'] });
        fs.utimesSync(r.file.replace(/mkv$/, 'native.mp4'), 2, 2);
        sound = async () => { throw new Error('the MP4 index is not readable'); };
        assert.deepEqual(await ask('&audio=1'), plain);
        // A slow index: asked again, the same read, and an error once it has failed; never "no sound tracks", which plays silently.
        const file = r.file.replace(/mkv$/, 'native.mp4'), media = load('services/recordingMedia.mts');
        let version = 2, reads = 0, end;
        const next = (work) => { version++; fs.utimesSync(file, version, version); reads = 0; sound = () => { reads++; return work(); }; };
        const full = async (q) => get(`/api/recordings/${r.id}/playback?async=1${q}`);
        media.limits.soundWaitMs = 50;
        for (const [ends, status] of [[(ok) => ok({ codecs: ['eac3'], stereo: null }), 200], [(ok, no) => no(Object.assign(new Error('late'), { code: 'SHARE_UNRESPONSIVE' })), 503]]) {
            next(() => new Promise((ok, no) => { end = () => ends(ok, no); }));
            for (let i = 0; i < 2; i++) {
                const res = await full('&audio=1');
                assert.deepEqual([res.status, res.retryAfter, res.body], [202, '3', { status: 'preparing', retryAfterSec: 3 }]);
            }
            end();
            await wait(20); // it ended between two asks
            assert.equal((await full('&audio=1')).status, status);
            assert.equal(reads, 1);
        }
        next(async () => { throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }); });
        assert.deepEqual([(await full('&audio=1')).status, (await full('&audio=1')).body], [503, { error: 'The recordings folder is not responding' }]);
        // #526: a recording deleted between the two looks is not a share that does not answer.
        next(async () => { throw Object.assign(new Error('ENOENT: no such file or directory, open'), { code: 'ENOENT' }); });
        assert.deepEqual([(await full('&audio=1')).status, (await full('&audio=1')).body], [200, plain]);
        assert.ok(media.limits.soundFailedMs >= 3 * 3000, 'a failed read is still known at the web\'s next ask, 3 s later, on a slow round too');
        assert.deepEqual(await ask(''), plain);
        const version0 = shareFs.version;
        replaceExport(shareFs, 'version', async () => { throw Object.assign(new Error('hung'), { code: 'SHARE_UNRESPONSIVE' }); });
        try { assert.equal((await full('&audio=1')).status, 503, 'a share that is down is said at once'); } finally { replaceExport(shareFs, 'version', version0); media.limits.soundWaitMs = 5000; }
    } finally { replaceExport(shareFs, 'soundOf', real); }
});

test('?async=1 on a recording that is quick to prepare answers 200 straight away', async () => {
    const r = makeRecording();
    const res = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(res.status, 200, 'inside the grace period, so the client is not sent round again');
    assert.equal(res.body.url, `/api/recordings/${r.id}/media.mp4`);
    assert.equal(calls.ffmpeg, 1);
});

test('#542: a play leaves one line, at the answer that lets it start, not one for each time a client asks again', async () => {
    const r = makeRecording(), lines = [], log = console.log;
    engine._nativeTools.startGraceMs = 30;
    behaviour.delayMs = 400;
    console.log = (...args) => { lines.push(args.join(' ')); };
    try {
        let asked = 0, status;
        do { asked++; status = (await get(`/api/recordings/${r.id}/playback?async=1`)).status; await new Promise(done => setTimeout(done, 50)); } while (status === 202 && asked < 100);
        assert.equal(status, 200);
        assert.ok(asked > 1, 'it was asked again');
        assert.deepEqual(lines.filter(l => /ready to play/.test(l)), [`[Recordings] #${r.id} is ready to play`]);
    } finally { console.log = log; }
});

test('?async=1 on one that takes a while answers 202 preparing, and the client can keep asking until it is ready', async () => {
    const r = makeRecording();
    engine._nativeTools.startGraceMs = 30;
    behaviour.delayMs = 400;

    const first = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(first.status, 202);
    assert.deepEqual(first.body, { status: 'preparing', retryAfterSec: 3 });
    assert.equal(first.retryAfter, '3');

    const second = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(second.status, 202, 'still working');
    assert.equal(calls.ffmpeg, 1, 'asking again does not start another remux');

    await wait(500);
    const done = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(done.status, 200);
    assert.equal(done.body.container, 'mp4');
    assert.equal(calls.ffmpeg, 1);
});

test('a recording that has been prepared before is ready immediately, with no ffmpeg at all', async () => {
    const r = makeRecording();
    await get(`/api/recordings/${r.id}/playback?async=1`);
    const before = calls.ffmpeg;
    const again = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(again.status, 200);
    assert.equal(calls.ffmpeg, before);
});

test('two clients asking at once share one remux', async () => {
    const r = makeRecording();
    engine._nativeTools.startGraceMs = 30;
    behaviour.delayMs = 300;
    const [a, b] = await Promise.all([get(`/api/recordings/${r.id}/playback?async=1`), get(`/api/recordings/${r.id}/playback?async=1`)]);
    assert.deepEqual([a.status, b.status], [202, 202]);
    assert.equal(calls.ffmpeg, 1);
});

test('a remux that fails is reported once, without paths or ffmpeg output - and asking again starts afresh', async () => {
    const r = makeRecording();
    behaviour.exitCode = 1;
    const first = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(first.status, 500);
    assert.deepEqual(first.body, { status: 'failed', reason: 'remux-failed', error: 'The server could not prepare this recording for playback' });
    assert.ok(!JSON.stringify(first.body).includes(dir) && !JSON.stringify(first.body).includes('muxing'), 'nothing internal in what a client is shown');
    assert.equal(calls.ffmpeg, 1);

    behaviour.exitCode = 0; // the cause has gone away (space freed, share back)
    const retry = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(retry.status, 200, 'the failure was reported once, not remembered against the recording');
    assert.equal(calls.ffmpeg, 2);
});

test('a recording whose file has gone missing says so, distinctly', async () => {
    const r = makeRecording({ createFile: false });
    const res = await get(`/api/recordings/${r.id}/playback?async=1`);
    assert.equal(res.status, 500);
    assert.equal(res.body.reason, 'file-missing');
    assert.equal(calls.ffmpeg, 0);
});

test('the checks that were there before still apply: unfinished 409, unknown 404, no token 401', async () => {
    const unfinished = makeRecording({ completed: false });
    assert.equal((await get(`/api/recordings/${unfinished.id}/playback?async=1`)).status, 409);
    assert.equal((await get('/api/recordings/999999/playback?async=1')).status, 404);
    const r = makeRecording();
    assert.equal((await get(`/api/recordings/${r.id}/playback?async=1`, { withToken: false })).status, 401);
});

test('/api/info advertises what a client can now rely on, as flags it can ask for', async () => {
    const info = await get('/api/info', { withToken: false });
    assert.equal(info.status, 200);
    for (const flag of ['recordingPlaybackPolling', 'scheduledWaiting', 'viewerConflict', 'epgLogoFallback', 'clientEvents']) {
        assert.equal(info.body.features[flag], true, flag);
    }
    // and the flags a client already reads are still there
    for (const flag of ['playbackResolve', 'library', 'guide', 'devicePairing', 'recordings']) {
        assert.equal(info.body.features[flag], true, flag);
    }
    // flags no client reads are not advertised
    for (const flag of ['recordingCompression', 'channelHistory', 'adDetection', 'streamCoordination', 'streamTokenAuth', 'playbackHandles']) {
        assert.equal(flag in info.body.features, false, flag);
    }
});
