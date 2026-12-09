/**
 * A running capture (one part of a recording): the registry of what is capturing, its stall watchdog and fast-read
 * check (0177, #274, #333), and how it is asked to stop (stopTuning). Split out of recordingEngine.js (audit,
 * Dec 2026): the engine spawns a part and decides what its exit means; this module watches it while it runs.
 */
const providerRouting = require('./providerRouting');
const shareFs = require('./shareFs');
const segments = require('./recordingSegments');
const { createStallWatchdog } = require('./stallWatchdog');

// Provider failover for recordings (0177, multi-provider brief 2.7). Tunable so a test need
// not wait them out.
const failoverTuning = {
    // An ffmpeg that ends early continues the same recording (onSegmentExit); not within this
    // long of the stop time, though - that is simply the end.
    endGraceMs: 10 * 1000,
    // A recording file that has not grown for this long has stalled (the provider went
    // silent without closing the connection; ffmpeg's -reconnect can wait on it for
    // ever). #274 (D-10): each part has its own watchdog (watchForStall), sampling every
    // min(stallCheckMs, stallMs), so noticed within stallMs + 5 s (the tick's check took up to + 15 s).
    stallMs: 30 * 1000,
    // The size read is a few stats in the part's epoch folder in appdata (never the share; captureGrowth),
    // whatever the recording's length.
    stallCheckMs: 5 * 1000,
    // #260 (0499): an epoch that ran at least this long before it ended is continued at once, a shorter one on
    // the next tick (#288: however many times, until the stop time).
    resumeAtOnceAfterMs: 60 * 1000,
    // #288 (Mark, 14 Nov; Opus L4): an outage (nothing grown since the recording last grew) is retried as usual for
    // backoffAfterMs, then at most once per backoffEveryMs, until its stop time or a part grows again.
    backoffAfterMs: 10 * 60 * 1000,
    backoffEveryMs: 60 * 1000
};

// #333: a direct capture (not the shared ingest) that reads media this many times faster than real time is reading a
// file, not the live channel (the provider's 10-minute placeholder read at 216x). A live stream is never ahead of real
// time by more than its connect burst, so the floor of media read (minMediaSec; minMediaSecFinite once the shared ingest
// saw an answer with a length on this candidate) keeps a burst out. Codex #333 high: a buffered live start can still
// run ahead (60 s in 10 s), so a fast read is a file only at a blank picture's rate (the part's own rate under the
// placeholder rule's lower threshold, feedPlaceholder.destructiveKbps: never above 250 kbps; the slate file is 71 kbps) or when it runs aheadSec beyond real time,
// which no live buffer does. Checked while the part runs, from checkAfterMs to checkUntilMs of it, and once more over
// the whole part when it ends. A fast read only ends the part as an outage: what is deleted is decided per segment
// (trailingLowRate in onSegmentExit).
const fastReadTuning = { ratio: 3, minMediaSec: 60, minMediaSecFinite: 12, aheadSec: 300, checkAfterMs: 10 * 1000, checkUntilMs: 60 * 1000 };

// scheduledId -> { proc, recordingId, hardStopTimer, stderrTail: [] }
// (0177: also the schedule, its provider route, which candidate this is, and whether a
// stop was asked for - see the engine's spawnPart.)
const active = new Map();
// #274 (D-10): the live stall watchdogs, one per running part (a count for tests: _stallWatchCount).
const stallWatchdogs = new Set();

/** End a capture gracefully: "q" on stdin, or (on a shared feed, where stdin is the data) end of input. */
function askToStop(entry) {
    if (entry.feed) {
        try { entry.feed.unpipe(entry.proc.stdin); } catch (e) { /* already */ }
        try { entry.proc.stdin?.end(); } catch (e) { /* gone */ }
        entry.feed.leave();
        return;
    }
    // The capture may have exited already (an EPIPE comes back through the 'error' listener attached at spawn).
    const stdin = entry.proc.stdin;
    if (stdin && stdin.writable && !stdin.destroyed) stdin.write('q');
}

/**
 * How much a capture has written: its current epoch's segments (R3), in appdata (#8: local). Asked every stallCheckMs
 * of every part, so through captureGrowth (a few stats, whatever the epoch's length; 0576 review M2), not the
 * readdir + stat of every segment captureBytes does. entry.growth is its memory of the epoch's final segments.
 */
async function captureSize(entry) {
    if (!entry.growth) entry.growth = {};
    return segments.captureGrowth(entry.outputPath, entry.growth);
}

/**
 * 0177, #274 (D-10): a recording whose file has stopped growing has stalled - its provider went silent without closing
 * the connection. Every running part is watched (stallWatchdog, one per part, from its start to its exit); what follows
 * depends on the route, not whether it is noticed. It is stopped the way a stop is, but marked stalled and not asked
 * for, so onSegmentExit continues it: with a backup (route multi) on the next provider, as since 0177; with one
 * provider in a new epoch on the same one, through 0499's early-end continuation (until its stop time, the gap noted),
 * without counting toward that provider's breaker (#304). The sampling is also where a part that is recording counts as
 * a success for its provider's breaker (a half-open provider is up again).
 */
function watchForStall(entry) {
    stopStallWatch(entry);
    entry.stallWatchdog = createStallWatchdog({
        label: `Recordings #${entry.recordingId}`,
        getLastActivity: () => captureActivity(entry),
        onStall: (quietMs) => onCaptureStall(entry, quietMs),
        stallMs: failoverTuning.stallMs,
        startupMs: failoverTuning.stallMs, // as before: before any growth, measured from the part's start
        checkIntervalMs: Math.min(failoverTuning.stallCheckMs, failoverTuning.stallMs)
    });
    stallWatchdogs.add(entry.stallWatchdog);
}

/**
 * #333: is this direct capture reading a file rather than the live channel? Its epoch's listed media against the wall
 * time since its spawn: { mediaSec, wallSec, finiteAnswer } when it ran at least fastReadTuning.ratio times real time
 * over at least the floor of media, else null (also when nothing could be measured: fail closed). A shared feed is the
 * ingest's to judge (#332).
 */
function fastReadOf(entry, now = Date.now()) {
    if (entry.feed) return null;
    const mediaSec = segments.epochSeconds(entry.outputPath);
    const wallSec = (now - entry.spawnedAt) / 1000;
    if (!Number.isFinite(mediaSec) || !(wallSec > 0)) return null;
    const floor = entry.finiteAnswer ? fastReadTuning.minMediaSecFinite : fastReadTuning.minMediaSec;
    if (mediaSec < floor || mediaSec < fastReadTuning.ratio * wallSec) return null;
    const kbps = segments.epochKbps(entry.outputPath);
    const blankRate = Number.isFinite(kbps) && kbps < require('./feedPlaceholder').destructiveKbps();
    if (!blankRate && mediaSec - wallSec < fastReadTuning.aheadSec) return null; // a live buffer at a programme's rate
    return { mediaSec: Math.round(mediaSec), wallSec: Math.round(wallSec * 10) / 10, finiteAnswer: entry.finiteAnswer === true };
}

/** #333: the watchdog's sample, early in a direct capture: one reading a file is ended at once (onSegmentExit drops it). */
function checkFastRead(entry, now) {
    if (entry.fastRead || entry.feed || entry.stopRequested) return;
    const ran = now - entry.spawnedAt;
    if (ran < fastReadTuning.checkAfterMs || ran > fastReadTuning.checkUntilMs) return;
    const fast = fastReadOf(entry, now);
    if (!fast) return;
    entry.fastRead = fast;
    console.warn(`[Recordings] #${entry.recordingId}: part ${entry.segmented?.epoch} is reading a file, not the live channel ` +
        `(${fast.mediaSec} s of media in ${fast.wallSec} s); ending it`);
    askToStop(entry);
}

/** The part has ended, or a stop was asked for: its watchdog goes (it never outlives its part). */
function stopStallWatch(entry) {
    if (!entry.stallWatchdog) return;
    entry.stallWatchdog.stop();
    stallWatchdogs.delete(entry.stallWatchdog);
    entry.stallWatchdog = null;
}

/**
 * The watchdog's sample: when the capture last grew (null before it has), and the breaker's success once it has
 * written more than 1 KB. A single-provider capture on a shared feed that has handed it nothing at all since the
 * capture last grew (or since the part started) is excused for now: a silent feed is the ingest's to judge (it
 * reconnects, or ends the feed, which ends this part once). Acting on it here too would end this part and then, after
 * the resume joins the same dying ingest, the next one as well: two resumes for one silence. The excuse is judged over
 * the whole quiet spell, not per sample (0576 review, Codex high): once the feed has handed over any bytes since the
 * last growth, it is over until the capture grows again, and the limit runs from the last moment it held. So a feed
 * that delivers in bursts cannot keep alive an ffmpeg that reads but writes nothing (caught within the gap before the
 * first burst + stallMs), and the excused spell itself lasts only while the ingest lets a feed be silent (its lag limit,
 * at most 28 s, then reconnectMs, 10 s, before it ends the feed, which ends the excuse). A feed that has ended is this
 * watchdog's. Multi-provider routes are not excused (their resume goes to another provider's ingest).
 */
async function captureActivity(entry) {
    const now = Date.now();
    checkFastRead(entry, now); // #333
    // Read before the size: bytes handed over while it is read count as after the growth (never an excuse).
    const fedBefore = entry.feed ? entry.feed.bytesOut : null;
    const size = await captureSize(entry);
    if (size > entry.lastSize) {
        entry.lastSize = size;
        entry.lastGrowthAt = now;
        entry.feedBytesAtGrowth = fedBefore;
        if (!entry.played && size > 1024) {
            entry.played = true;
            providerRouting.noteSuccess(entry.route.candidates[entry.index]);
        }
    }
    if (feedSilentSinceGrowth(entry)) entry.feedExcusedAt = now;
    const grew = entry.lastSize > 0 ? entry.lastGrowthAt : null;
    return entry.feedExcusedAt ? Math.max(grew ?? 0, entry.feedExcusedAt) : grew;
}

/** A single-provider capture's live shared feed has handed it nothing since the capture last grew (see captureActivity). */
function feedSilentSinceGrowth(entry) {
    const feed = entry.feed;
    if (!feed || entry.route.multi || feed.endReason || feed.destroyed || feed.ingest?.closed) return false;
    return feed.bytesOut === entry.feedBytesAtGrowth;
}

function onCaptureStall(entry, quietMs) {
    stopStallWatch(entry);
    if (entry.stopRequested || entry.stalled || active.get(entry.schedule.id) !== entry) return;
    entry.stalled = true;
    // The provider is named only when there is more than one to choose from.
    const from = entry.route.multi ? ` from ${entry.route.candidates[entry.index].providerName}` : '';
    console.warn(`[Recordings] #${entry.recordingId} has had no data for ${Math.round(quietMs / 1000)}s${from}; ending this part`);
    try { askToStop(entry); } catch (e) { /* killed below */ }
    const proc = entry.proc;
    // A stalled ffmpeg may be blocked reading the input and never see the "q".
    setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) { try { proc.kill('SIGKILL'); } catch (e) { /* gone */ } } }, 5000).unref?.();
}

// Asking a capture to stop (stopRecording): "q" (or the feed's end), SIGKILL after killAfterMs if it has not closed,
// and never waiting past giveUpAfterMs. Audit (Dec 2026): both timers are cleared once it closes, so a stopped capture
// holds the process open for nothing (each stop used to keep it up to 9 s).
const stopTuning = { killAfterMs: 8000, giveUpAfterMs: 9000 };

/** Resolves when the capture has closed, or at giveUpAfterMs. */
function closeCapture(entry) {
    return new Promise((resolve) => {
        let resolved = false;
        let killTimer = null, safetyTimer = null;
        const done = () => { if (!resolved) { resolved = true; clearTimeout(killTimer); clearTimeout(safetyTimer); resolve(); } };

        entry.proc.once('close', done);

        try {
            // Graceful stop: ffmpeg treats "q" on stdin as a request to finish
            // the output file cleanly (flushes the last packets; an older .mkv got its trailer).
            askToStop(entry);
        } catch (e) {
            try { entry.proc.kill('SIGINT'); } catch (e2) { /* ignore */ }
        }
        if (resolved) return; // closed while being asked to stop

        killTimer = setTimeout(() => {
            if (!resolved) {
                try { entry.proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
            }
        }, stopTuning.killAfterMs);
        safetyTimer = setTimeout(done, stopTuning.giveUpAfterMs); // safety net so callers never hang forever
    });
}

/** #146: wait for the capture's exit handling (onPartExit; bounded), so the cancel after it is the last word. */
async function exitHandled(entry) {
    if (!entry.exited) return;
    let bound = null;
    await Promise.race([entry.exited, new Promise(r => { bound = setTimeout(r, shareFs.tuning.timeoutMs + 1000); })]);
    clearTimeout(bound);
}

module.exports = {
    failoverTuning, fastReadTuning, stopTuning, active, stallWatchdogs,
    askToStop, watchForStall, stopStallWatch, fastReadOf, checkFastRead, closeCapture, exitHandled
};
