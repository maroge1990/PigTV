const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

// Audit (Dec 2026, 0912): stopping a capture armed a SIGKILL (8 s) and a give-up (9 s) and never cleared them, and the
// wait for its exit handling left its bound running too: each stop held the process open for up to 9 s after the capture
// had closed. A capture here is a stand-in process on a controlled clock, so each path is pinned exactly: it closes when
// asked (no timer left), it ignores "q" (SIGKILL at killAfterMs, then it closes), it never closes (the stop still ends at
// giveUpAfterMs).
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-stop-timers-')));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts'));
const shareFs = require(path.join(sandbox, 'server/services/shareFs.mts'));
const { killAfterMs, giveUpAfterMs } = engine._stopTuning;

/** A capture: `deaf` ignores "q"; `unkillable` ignores SIGKILL too. Closes (emits 'close') when it ends. */
function capture({ deaf = false, unkillable = false } = {}) {
    const proc = new EventEmitter();
    proc.signals = [];
    proc.closed = false;
    const end = () => { if (!proc.closed) { proc.closed = true; queueMicrotask(() => proc.emit('close', 0)); } };
    proc.stdin = { writable: true, destroyed: false, write: (d) => { if (String(d).includes('q') && !deaf) end(); } };
    proc.kill = (sig) => { proc.signals.push(sig); if (!unkillable) end(); };
    return { proc };
}
const settledYet = async (p) => { let done = false; p.then(() => { done = true; }); for (let i = 0; i < 5; i++) await Promise.resolve(); return done; };
/** The controlled clock, with every timer set while it runs: pending() counts those neither fired nor cleared. */
function clock(t) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const timers = new Map();
    const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...a) => {
        const rec = { fired: false, cleared: false };
        const h = set((...x) => { rec.fired = true; fn(...x); }, ms, ...a);
        timers.set(h, rec);
        return h;
    });
    t.mock.method(globalThis, 'clearTimeout', (h) => { const rec = timers.get(h); if (rec) rec.cleared = true; return clear(h); });
    return { pending: () => [...timers.values()].filter(r => !r.fired && !r.cleared).length, count: () => timers.size };
}

test('a capture that closes when asked: the stop resolves on its close and leaves no timer', async (t) => {
    const c = clock(t);
    const entry = capture();
    let closedFirst = null;
    const stopping = engine._closeCapture(entry).then(() => { closedFirst = entry.proc.closed; });
    await settledYet(stopping);
    assert.equal(closedFirst, true, 'resolved by its close');
    assert.deepEqual(entry.proc.signals, []);
    assert.equal(c.pending(), 0, 'the kill and the give-up timers are gone');
    t.mock.timers.tick(giveUpAfterMs + 1000);
    assert.deepEqual(entry.proc.signals, [], 'never killed afterwards');
});

test('a capture that ignores "q" is killed at killAfterMs, and the stop resolves on its close', async (t) => {
    const c = clock(t);
    const entry = capture({ deaf: true });
    const stopping = engine._closeCapture(entry);
    t.mock.timers.tick(killAfterMs - 1);
    assert.equal(await settledYet(stopping), false, 'still waiting for it');
    assert.deepEqual(entry.proc.signals, []);
    t.mock.timers.tick(1);
    assert.deepEqual(entry.proc.signals, ['SIGKILL']);
    assert.equal(await settledYet(stopping), true, 'resolved by the close the kill caused');
    assert.equal(entry.proc.closed, true);
    assert.equal(c.pending(), 0, 'the give-up timer went with it');
});

test('a capture that never closes: the stop still resolves at giveUpAfterMs', async (t) => {
    const c = clock(t);
    const entry = capture({ deaf: true, unkillable: true });
    const stopping = engine._closeCapture(entry);
    t.mock.timers.tick(giveUpAfterMs - 1);
    assert.deepEqual(entry.proc.signals, ['SIGKILL']);
    assert.equal(await settledYet(stopping), false);
    t.mock.timers.tick(1);
    assert.equal(await settledYet(stopping), true, 'callers never hang');
    assert.equal(c.pending(), 0);
});

test('the wait for the exit handling clears its bound once the exit is handled, and still ends at the bound without one', async (t) => {
    const c = clock(t);
    let handled;
    const waiting = engine._exitHandled({ exited: new Promise(r => { handled = r; }) });
    assert.equal(c.count(), 1, 'one bound');
    handled();
    assert.equal(await settledYet(waiting), true);
    assert.equal(c.pending(), 0, 'its bound is cleared');
    const never = engine._exitHandled({ exited: new Promise(() => {}) });
    t.mock.timers.tick(shareFs.tuning.timeoutMs + 999);
    assert.equal(await settledYet(never), false);
    t.mock.timers.tick(1);
    assert.equal(await settledYet(never), true, 'bounded');
});

test.after(() => {
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ }
});
