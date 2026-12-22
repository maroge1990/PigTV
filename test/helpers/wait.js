// Waiting for a condition instead of for a length of time: a fixed sleep is too short on a loaded CI box and too long
// everywhere else.
'use strict';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Resolve with the first truthy value of `cond()` (it may be async); fail naming `label` after `ms`, 15 s by default. Timed on
 * the monotonic clock, so a test that mocks Date can use it.
 */
async function until(cond, label, ms = 15000, every = 5) {
    const end = performance.now() + ms;
    for (;;) {
        const value = await cond();
        if (value) return value;
        if (performance.now() >= end) throw new Error(`timed out after ${ms} ms waiting for: ${label}`);
        await sleep(every);
    }
}

/** A closed gate: `await gate.opened` holds whoever reaches it until the test calls `gate.open()`. */
function closedGate() {
    let open;
    const opened = new Promise(r => { open = r; });
    return { opened, open };
}

module.exports = { until, closedGate, sleep };
