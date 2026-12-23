const { test, after, afterEach, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStallWatchdog } = require('../server/services/stallWatchdog.mts');

// Mocked clock (node:test mock.timers: setInterval and Date). The behaviour under test is "decides
// after N ms of silence", which the virtual clock states exactly; no wall time passes. The decision is
// async (await getLastActivity), so time is advanced one check interval at a time with a flush between.
const FAST = { checkIntervalMs: 10, stallMs: 150, startupMs: 400 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms)); // real time, for the child-process tests below
const flush = () => new Promise(resolve => setImmediate(resolve));
const T0 = 1_700_000_000_000;
let clockOn = false;
function clock() {
    mock.timers.enable({ apis: ['setInterval', 'Date'], now: T0 });
    clockOn = true;
}
afterEach(() => { if (clockOn) { mock.timers.reset(); clockOn = false; } });
async function advance(ms) {
    for (let t = 0; t < ms; t += FAST.checkIntervalMs) {
        mock.timers.tick(FAST.checkIntervalMs);
        await flush();
    }
}

function watch(opts) {
    const calls = [];
    const watchdog = createStallWatchdog({
        label: 'test',
        ...FAST,
        ...opts,
        onStall: (quietMs, sawOutput) => calls.push({ quietMs, sawOutput })
    });
    return { watchdog, calls };
}

test('a process that never produces output is reaped after the startup grace, not before', async () => {
    clock();
    const { watchdog, calls } = watch({ getLastActivity: () => null });
    try {
        await advance(250); // past stallMs, inside startupMs
        assert.equal(calls.length, 0, 'probing/connecting is allowed to be quiet');
        await advance(600);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].sawOutput, false);
        assert.ok(calls[0].quietMs >= FAST.startupMs);
    } finally { watchdog.stop(); }
});

test('a process that keeps producing output is never reaped', async () => {
    clock();
    const { watchdog, calls } = watch({ getLastActivity: () => Date.now() });
    try {
        await advance(700);
        assert.equal(calls.length, 0);
    } finally { watchdog.stop(); }
});

test('output followed by silence is reaped on the shorter stall limit', async () => {
    clock();
    const started = Date.now();
    // Fixed timestamp just after the watchdog starts: output seen, then nothing.
    const { watchdog, calls } = watch({ getLastActivity: () => started + 30 });
    try {
        await advance(350); // past stallMs, still inside startupMs
        assert.equal(calls.length, 1, 'once output has been seen, the startup grace no longer applies');
        assert.equal(calls[0].sawOutput, true);
    } finally { watchdog.stop(); }
});

test('activity from before the watchdog started is not mistaken for output', async () => {
    clock();
    const { watchdog, calls } = watch({ getLastActivity: () => Date.now() - 60000 });
    try {
        await advance(250);
        assert.equal(calls.length, 0, 'a stale leftover file must not shorten the startup grace');
        await advance(600);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].sawOutput, false);
    } finally { watchdog.stop(); }
});

test('a failing measurement never reaps anything', async () => {
    clock();
    const { watchdog, calls } = watch({ getLastActivity: () => { throw new Error('EIO'); } });
    try {
        await advance(700);
        assert.equal(calls.length, 0);
    } finally { watchdog.stop(); }
});

test('stop() cancels a pending decision, and onStall fires only once', async () => {
    clock();
    const stopped = watch({ getLastActivity: () => null });
    stopped.watchdog.stop();
    await advance(600);
    assert.equal(stopped.calls.length, 0);

    const once = watch({ getLastActivity: () => null });
    try {
        await advance(900);
        assert.equal(once.calls.length, 1);
    } finally { once.watchdog.stop(); }
});

// --- HLS session path, against a real child process standing in for ffmpeg ---

// The session writes into <cwd>/transcode-cache; keep that out of the repo.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-stall-'));
process.chdir(scratch);
const transcodeSession = require('../server/services/transcodeSession.mts');

const SILENT = 'setInterval(() => {}, 1000)';
const PRODUCING = "const fs = require('fs'); setInterval(() => fs.writeFileSync('seg0000.ts', String(Date.now())), 40)";
let fakeScript = SILENT;
// Stand in for ffmpeg: node running a script, so the real start()/exit/cleanup
// plumbing is exercised. Only the argument list is faked.
transcodeSession.TranscodeSession.prototype.buildFFmpegArgs = function () { return ['-e', fakeScript]; };

const SESSION_OPTS = {
    ffmpegPath: process.execPath,
    stallMs: 300,
    startupMs: 300,
    watchdogIntervalMs: 20
};

function alive(pid) {
    try { process.kill(pid, 0); return true; } catch { return false; }
}

test('a silent HLS ffmpeg is killed and its session removed from the registry', async () => {
    fakeScript = SILENT;
    const session = await transcodeSession.createSession('http://provider.invalid/live/user/pw/1.ts', SESSION_OPTS);
    await session.start();
    const pid = session.process.pid;
    assert.ok(transcodeSession.getAllSessions().some(s => s.id === session.id));

    const deadline = Date.now() + 5000;
    while (transcodeSession.getAllSessions().some(s => s.id === session.id) && Date.now() < deadline) await sleep(50);

    assert.ok(!transcodeSession.getAllSessions().some(s => s.id === session.id),
        'a stalled session must stop counting as a provider connection');
    const gone = Date.now() + 5000;
    while (alive(pid) && Date.now() < gone) await sleep(50);
    assert.equal(alive(pid), false, 'the ffmpeg process must actually be gone');
});

// Wider limits than the silent case. That one can only pass by being killed, so tight limits
// are safe there; this one fails on any scheduling pause longer than the limit. With 300 ms,
// CI's two vCPUs running every test file at once starved the 40 ms writer long enough to be
// reaped (Node 20, 23 Sept 2026; reproduced locally under CPU load, 5 runs of 5). 1.5 s is still
// far below the observation window, so a writer that really stopped would be caught.
const PRODUCING_OPTS = { ...SESSION_OPTS, stallMs: 1500, startupMs: 1500 };

test('an HLS ffmpeg that keeps writing files is left alone', async () => {
    fakeScript = PRODUCING;
    const session = await transcodeSession.createSession('http://provider.invalid/live/user/pw/2.ts', PRODUCING_OPTS);
    await session.start();
    try {
        await sleep(2500); // well past one stall limit: a watchdog that missed the output has ended it by then
        assert.ok(transcodeSession.getAllSessions().some(s => s.id === session.id));
        assert.equal(session.status, 'running');
    } finally {
        await transcodeSession.removeSession(session.id);
    }
});

after(() => {
    process.chdir(os.tmpdir());
    fs.rmSync(scratch, { recursive: true, force: true });
});

test('#593: with no limits given, a process is stalled after 20 s of silence, and 30 s after a start that showed nothing', async () => {
    assert.equal(process.env.PIGTV_STALL_TIMEOUT_MS, undefined);
    clock();
    const calls = {};
    const dogs = [['silent', Date.now() + 1], ['never', null]].map(([label, last]) => createStallWatchdog({
        label, checkIntervalMs: 1000, getLastActivity: () => last, onStall: () => { calls[label] = Date.now() - T0; } }));
    try {
        for (let s = 0; s < 40; s++) { mock.timers.tick(1000); await flush(); }
        assert.ok(calls.silent >= 20000 && calls.silent <= 22000, `silent: ${calls.silent} ms`);
        assert.ok(calls.never >= 30000 && calls.never <= 32000, `never: ${calls.never} ms`);
    } finally { for (const d of dogs) d.stop(); }
});
