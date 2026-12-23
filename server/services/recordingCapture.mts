/**
 * A running capture (one part of a recording): the registry of what is capturing, its stall watchdog and fast-read
 * check (0177, #274, #333), and how it is asked to stop (stopTuning). Split out of recordingEngine.mts (audit,
 * Dec 2026): the engine spawns a part and decides what its exit means; this module watches it while it runs.
 */
import fs from 'node:fs';
import { stripUrls } from '../redact.mts';
import * as providerRouting from './providerRouting.mts';
import { recordingWindow } from './recordingWindow.mts';
import * as shareFs from './shareFs.mts';
import * as segments from './recordingSegments.mts';
import { recordings as recordingsDb } from '../db/recordingsDb.mts';
import * as stallWatchdog from './stallWatchdog.mts';
import * as feedPlaceholder from './feedPlaceholder.mts';
import type { Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import type { ScheduledRow } from '../db/recordingsDb.mts';
import type { Candidate, Choice, Feed, Lease, Route } from './recordingRoute.mts';
import type { Growth } from './recordingSegments.mts';

type StallWatchdog = ReturnType<typeof createStallWatchdog>;
/** What a fast read measured (#333): media seconds read in how many seconds of wall time. */
export interface FastRead { mediaSec: number; wallSec: number; finiteAnswer: boolean }
/** Why, when and with what a start goes on: `mustJoin` (#133) the shared feed it must get, `joinId` the open feed it was let in to join without a lease, `epoch` (0411) the clash choices it was admitted under. */
export interface StartOptions { lease?: Lease | null; mustJoin?: string | null; joinId?: number | null; epoch?: number | undefined }
export interface StartOwner { lease: Lease | null; generation: number; mustJoin?: string | null; epoch?: number | undefined }
export type StartChoice = Choice & { mustJoin?: string; epoch?: number };
export interface EpochStart { recordingId: number; workDir: string; route: Route; index: number; lease?: Lease | null | undefined; resumes?: number; shortRun?: ShortRun | null | undefined; feed?: Feed | null; outageSince?: number | null; folder?: ReturnType<typeof segments.nextEpoch> }
/** One running part of a recording (the engine's spawnEpoch makes it). */
export interface CaptureEntry {
    proc: ChildProcess; recordingId: number; schedule: ScheduledRow; route: Route; index: number; outputPath: string;
    /** What the feed is written to (soundClock, which ffmpeg reads). */ input?: Writable;
    feed: Feed | null; spawnedAt: number; finiteAnswer: boolean; stopRequested: boolean; stalled: boolean; played: boolean;
    lastSize: number; lastGrowthAt: number | null; feedBytesAtGrowth: number | null; feedExcusedAt?: number;
    growth?: Growth; fastRead: FastRead | null; segmented: EpochState; stallWatchdog?: StallWatchdog | null; exited?: Promise<unknown>;
    stderrTail: string[]; hardStopTimer: NodeJS.Timeout | null; providerId: number | null; inputUrl: string; lease: Lease | null;
    ingestKey: string | null; feedLost: FeedLost | null; leaveForRestart?: boolean;
    /** #549: it ends to start afresh on another copy (recordingSound.mts). */ beginAgain?: boolean;
    /** #558: it began on a stream that had just failed (onFailed). */ retried?: boolean;
    /** #558: that stream is not looked at again before then (recordingMove.mts). */ lookAt?: number;
    /** #558: it ends to go on from this copy (recordingMove.mts). */ moveTo?: Candidate;
    /** #585: until when a stopped one may write out what waited for it (askToStop). */ drainUntil?: number;
}
/** Which epoch a part is, and what the next one inherits: short failed-over runs in a row (#284), the outage it began in (#288). */
export interface EpochState { workDir: string; epoch: number; offsetSec: number; resumes: number; shortRun: ShortRun | null; outageSince: number | null }
export interface ShortRun { count: number; of: number }
/** How a capture ended, for its recording and schedule. */
export interface CaptureEnd { exitCode?: number | null; stderrTail?: string[]; why?: string | null; inputUrl?: string | null; /** #558 */ missing?: MissingEnd | undefined }
/** Why the shared ingest ended a feed. */
export interface FeedLost { reason?: string; providerReason?: boolean; onlyPlaceholder?: boolean }
/** #302: a recording between parts: what continues, since when nothing was recorded, and whether its gap is a new one. */
export interface Continuation {
    schedule: ScheduledRow; lostAt: number; starting: boolean; waitingLogged: boolean; newGap?: boolean;
    outageSince?: number | null; lastTryAt?: number;
    /** Its first part never ran: it takes a recording slot only when one is free, as a start does. */
    notStarted?: boolean;
    /** #558: the provider that dropped out refused it again: its own stream no longer comes first. */
    refused?: boolean;
    /** #558: the copy it moves to (recordingMove.mts), for one try: then any way will do. */
    moveTo?: Candidate | undefined;
    /** `before`: the ways the part before had (#527). */
    resume: { recordingId: number; workDir: string; resumes: number; why?: string; shortRun?: ShortRun | null; before?: Candidate[] };
}

const { createStallWatchdog } = stallWatchdog;

// Provider failover for recordings (0177, multi-provider brief 2.7). Tunable so a test need
// not wait them out.
const failoverTuning = {
    // An ffmpeg that ends early continues the same recording (onCaptureExit); not within this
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
    backoffEveryMs: 60 * 1000,
    // #558: how often a provider that dropped out is tried again while the others are busy (5 s under a minute: a tick is never early).
    retryOftenMs: 2 * 60 * 1000,
    retryEveryMs: 55 * 1000
};

// #333: a direct capture (not the shared ingest) that reads media this many times faster than real time is reading a
// file, not the live channel (the provider's 10-minute placeholder read at 216x). A live stream is never ahead of real
// time by more than its connect burst, so the floor of media read (minMediaSec; minMediaSecFinite once the shared ingest
// saw an answer with a length on this candidate) keeps a burst out. Codex #333 high: a buffered live start can still
// run ahead (60 s in 10 s), so a fast read is a file only at a blank picture's rate (the part's own rate under the
// placeholder rule's lower threshold, feedPlaceholder.destructiveKbps: never above 250 kbps; the slate file is 71 kbps) or when it runs aheadSec beyond real time,
// which no live buffer does. Checked while the part runs, from checkAfterMs to checkUntilMs of it, and once more over
// the whole part when it ends. A fast read only ends the part as an outage: what is deleted is decided per segment
// (trailingLowRate in onCaptureExit).
const fastReadTuning = { ratio: 3, minMediaSec: 60, minMediaSecFinite: 12, aheadSec: 300, checkAfterMs: 10 * 1000, checkUntilMs: 60 * 1000 };

// scheduledId -> { proc, recordingId, hardStopTimer, stderrTail: [] }
// (0177: also the schedule, its provider route, which candidate this is, and whether a
// stop was asked for - see the engine's spawnEpoch.)
const active: Map<number, CaptureEntry> = new Map();
// #274 (D-10): the live stall watchdogs, one per running part (a count for tests: _stallWatchCount).
const stallWatchdogs: Set<StallWatchdog> = new Set();

/**
 * End a capture gracefully: "q" on stdin, or (on a shared feed, where stdin is the data) end of input. #585: a feed that has
 * ended because this capture was slow still holds what it did not get to: that is written first, for up to stopTuning.drainMs.
 * Returns how long that may still take, which a caller that kills the capture waits as well.
 */
function askToStop(entry: CaptureEntry): number {
    if (entry.feed) {
        if (entry.feedLost?.reason === 'slow-consumer' && entry.feed.readableLength > 0) {
            if (entry.drainUntil === undefined) {
                entry.drainUntil = Date.now() + stopTuning.drainMs;
                const cut = setTimeout(() => askToStop(entry), stopTuning.drainMs + 1); // its end, if it came, has ended the input already
                entry.proc.once('close', () => clearTimeout(cut));
            }
            const left = entry.drainUntil - Date.now();
            if (left > 0) return left;
        }
        const input = entry.input ?? entry.proc.stdin; // what is still in soundClock goes to ffmpeg first
        try { entry.feed.unpipe(input!); } catch (e) { /* already */ }
        try { input?.end(); } catch (e) { /* gone */ }
        entry.feed.leave();
        return 0;
    }
    // The capture may have exited already (an EPIPE comes back through the 'error' listener attached at spawn).
    const stdin = entry.proc.stdin;
    if (stdin && stdin.writable && !stdin.destroyed) stdin.write('q');
    return 0;
}

/**
 * How much a capture has written: its current epoch's segments (R3), in appdata (#8: local). Asked every stallCheckMs
 * of every part, so through captureGrowth (a few stats, whatever the epoch's length; 0576 review M2), not the
 * readdir + stat of every segment captureBytes does. entry.growth is its memory of the epoch's final segments.
 */
async function captureSize(entry: CaptureEntry): Promise<number> {
    if (!entry.growth) entry.growth = {};
    return segments.captureGrowth(entry.outputPath, entry.growth);
}

/**
 * 0177, #274 (D-10): a recording whose file has stopped growing has stalled - its provider went silent without closing
 * the connection. Every running part is watched (stallWatchdog, one per part, from its start to its exit); what follows
 * depends on the route, not whether it is noticed. It is stopped the way a stop is, but marked stalled and not asked
 * for, so onCaptureExit continues it: with a backup (route multi) on the next provider, as since 0177; with one
 * provider in a new epoch on the same one, through 0499's early-end continuation (until its stop time, the gap noted),
 * without counting toward that provider's breaker (#304). The sampling is also where a part that is recording counts as
 * a success for its provider's breaker (a half-open provider is up again).
 */
function watchForStall(entry: CaptureEntry): void {
    stopStallWatch(entry);
    entry.stallWatchdog = createStallWatchdog({
        label: `Recordings #${entry.recordingId}`,
        getLastActivity: () => captureActivity(entry),
        onStall: (quietMs: number) => onCaptureStall(entry, quietMs),
        stallMs: failoverTuning.stallMs,
        startupMs: failoverTuning.stallMs, // as before: before any growth, measured from the part's start
        checkIntervalMs: Math.min(failoverTuning.stallCheckMs, failoverTuning.stallMs)
    });
    stallWatchdogs.add(entry.stallWatchdog!);
}

/**
 * #333: is this direct capture reading a file rather than the live channel? Its epoch's listed media against the wall
 * time since its spawn: { mediaSec, wallSec, finiteAnswer } when it ran at least fastReadTuning.ratio times real time
 * over at least the floor of media, else null (also when nothing could be measured: fail closed). A shared feed is the
 * ingest's to judge (#332).
 */
function fastReadOf(entry: CaptureEntry, now = Date.now()): FastRead | null {
    if (entry.feed) return null;
    const mediaSec = segments.epochSeconds(entry.outputPath);
    const wallSec = (now - entry.spawnedAt) / 1000;
    if (!Number.isFinite(mediaSec) || !(wallSec > 0)) return null;
    const floor = entry.finiteAnswer ? fastReadTuning.minMediaSecFinite : fastReadTuning.minMediaSec;
    if (mediaSec! < floor || mediaSec! < fastReadTuning.ratio * wallSec) return null;
    const kbps = segments.epochKbps(entry.outputPath);
    const blankRate = Number.isFinite(kbps) && kbps! < feedPlaceholder.destructiveKbps();
    if (!blankRate && mediaSec! - wallSec < fastReadTuning.aheadSec) return null; // a live buffer at a programme's rate
    return { mediaSec: Math.round(mediaSec!), wallSec: Math.round(wallSec * 10) / 10, finiteAnswer: entry.finiteAnswer === true };
}

/** #333: the watchdog's sample, early in a direct capture: one reading a file is ended at once (onCaptureExit drops it). */
function checkFastRead(entry: CaptureEntry, now: number): void {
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
function stopStallWatch(entry: CaptureEntry): void {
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
async function captureActivity(entry: CaptureEntry): Promise<number | null> {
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
function feedSilentSinceGrowth(entry: CaptureEntry): boolean {
    const feed = entry.feed;
    if (!feed || entry.route.multi || feed.endReason || feed.destroyed || feed.ingest?.closed) return false;
    return feed.bytesOut === entry.feedBytesAtGrowth;
}

function onCaptureStall(entry: CaptureEntry, quietMs: number): void {
    stopStallWatch(entry);
    if (entry.stopRequested || entry.stalled || active.get(entry.schedule.id) !== entry) return;
    entry.stalled = true;
    // The provider is named only when there is more than one to choose from.
    const from = entry.route.multi ? ` from ${entry.route.candidates[entry.index]!.providerName}` : '';
    console.warn(`[Recordings] #${entry.recordingId} has had no data for ${Math.round(quietMs / 1000)}s${from}; ending this part`);
    let draining = 0;
    try { draining = askToStop(entry); } catch (e) { /* killed below */ }
    const proc = entry.proc;
    // A stalled ffmpeg may be blocked reading the input and never see the "q".
    setTimeout(() => { if (proc.exitCode === null && proc.signalCode === null) { try { proc.kill('SIGKILL'); } catch (e) { /* gone */ } } }, 5000 + draining).unref?.();
}

// Asking a capture to stop (stopRecording): "q" (or the feed's end), SIGKILL after killAfterMs if it has not closed,
// and never waiting past giveUpAfterMs. Audit (Dec 2026): both timers are cleared once it closes, so a stopped capture
// holds the process open for nothing (each stop used to keep it up to 9 s).
const stopTuning = { killAfterMs: 8000, giveUpAfterMs: 9000, drainMs: 15000 };

/** Resolves when the capture has closed, or at giveUpAfterMs. */
function closeCapture(entry: CaptureEntry): Promise<void> {
    return new Promise((resolve) => {
        let resolved = false;
        let killTimer: NodeJS.Timeout | null = null, safetyTimer: NodeJS.Timeout | null = null;
        const done = () => { if (!resolved) { resolved = true; clearTimeout(killTimer!); clearTimeout(safetyTimer!); resolve(); } };

        entry.proc.once('close', done);

        let draining = 0;
        try {
            // Graceful stop: ffmpeg treats "q" on stdin as a request to finish
            // the output file cleanly (flushes the last packets; an older .mkv got its trailer).
            draining = askToStop(entry);
        } catch (e) {
            try { entry.proc.kill('SIGINT'); } catch (e2) { /* ignore */ }
        }
        if (resolved) return; // closed while being asked to stop

        killTimer = setTimeout(() => {
            if (!resolved) {
                try { entry.proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
            }
        }, stopTuning.killAfterMs + draining);
        safetyTimer = setTimeout(done, stopTuning.giveUpAfterMs + draining); // safety net so callers never hang forever
    });
}

/** #146: wait for the capture's exit handling (onCaptureExit; bounded), so the cancel after it is the last word. */
async function exitHandled(entry: CaptureEntry): Promise<void> {
    if (!entry.exited) return;
    let bound: NodeJS.Timeout | null = null;
    await Promise.race([entry.exited, new Promise(r => { bound = setTimeout(r, shareFs.tuning.timeoutMs + 1000); })]);
    clearTimeout(bound!);
}

/** An epoch folder made for a part that did not start: only ever an empty one. */
function removeEmpty(dir: string): void { try { fs.rmdirSync(dir); } catch (e) { /* not empty, or gone */ } }

/** #260 (0499): why a capture ended, for the log: the feed's reason, the exit, ffmpeg's last line (redacted). */
function captureEndWhy(entry: CaptureEntry, exitCode: number | null | undefined): string {
    const parts: string[] = [];
    if (entry.stalled) parts.push('no data');
    if (entry.fastRead) parts.push(`the provider sent a file, not the live channel (${entry.fastRead.mediaSec} s of media in ${entry.fastRead.wallSec} s)`);
    if (entry.feedLost?.reason) parts.push(`the shared feed ended: ${entry.feedLost.reason}`);
    parts.push(exitCode === null || exitCode === undefined ? 'ffmpeg was stopped' : `ffmpeg exit ${exitCode}`);
    const last = (entry.stderrTail || []).filter(l => l.trim()).slice(-1)[0];
    if (last) parts.push(`"${stripUrls(last.trim(), [entry.inputUrl]).slice(0, 160)}"`);
    return parts.join('; ');
}

/** #558, #586: did a capture end for want of room here, or because it was too slow for its feed? Never its provider's doing. Other write errors are not taken for it: bad input causes them too. */
const localFault = (entry: CaptureEntry): boolean => entry.feedLost?.reason === 'slow-consumer' || (entry.stderrTail || []).some(l => /No space left on device|Disk quota exceeded|Read-only file system/i.test(l));

/**
 * What a capture that ended early is held against (#304, #288, #324): 'channel' (quarantined on its provider only),
 * 'provider' (quarantined and counted toward the provider's breaker) or null. A stall on a channel's only provider and
 * a feed repeating the same clip (#324: one channel's feed, the provider is up) are the channel's alone.
 */
function heldAgainst(entry: CaptureEntry, { failover, ranLong }: { failover: boolean; ranLong: boolean }): 'channel' | 'provider' | null {
    if (entry.beginAgain || entry.moveTo || localFault(entry)) return null; // #549, #558: it was ended here, whatever came of it
    // #332: the provider's placeholder is one channel's feed on a provider that is up, like a loop; so is its file (#333).
    const repeating = entry.feedLost?.reason === 'repeating' || entry.feedLost?.reason === 'placeholder' || !!entry.fastRead;
    if (failover && (repeating || (entry.route.oneProvider && entry.stalled))) return 'channel';
    if (failover) return 'provider';
    if (entry.route.multi && !ranLong) return 'channel';
    return null;
}

/**
 * #333 (Codex high): a part read as the provider's placeholder file loses only the trailing run of segments each
 * measured on its own under feedPlaceholder.destructiveKbps (at most 250 kbps): the programme before the file always
 * stays, and a segment that cannot be measured, or is at a programme's rate, ends the run (fail closed). Every segment
 * in the run: the part is emptied like #332's (discardEpoch). True when nothing of the part is left.
 */
function dropFileTail(entry: CaptureEntry): boolean {
    const { trailing, total } = segments.trailingLowRate(entry.outputPath, feedPlaceholder.destructiveKbps());
    const part = `#${entry.recordingId}: part ${entry.segmented.epoch}`;
    if (trailing === 0) {
        console.log(`[Recordings] ${part} read as a file, but no segment at its end is at the placeholder's rate; all of it is kept`);
        return false;
    }
    if (trailing === total) {
        if (!segments.discardEpoch(entry.recordingId, entry.outputPath)) return false;
        console.log(`[Recordings] ${part} held only the provider's placeholder (a file); not kept`);
        return true;
    }
    if (segments.trimEpoch(entry.outputPath, trailing)) {
        console.log(`[Recordings] ${part}: its last ${trailing} of ${total} segments were the provider's placeholder (a file); the programme before them is kept`);
    }
    return false;
}

/**
 * #332 (Codex high): did this part record nothing but the provider's placeholder? Its feed ended as one with every
 * connection of the part in the placeholder's run, and its recorded rate is under feedPlaceholder.destructiveKbps (at most 250 kbps, whatever PIGTV_BLANK_KBPS says).
 */
function slatePart(entry: CaptureEntry): boolean {
    // #333 (Codex high): a part read as a file is not emptied whole here: its segments are judged one by one
    // (fileTail in onCaptureExit).
    if (entry.fastRead) return false;
    if (entry.feedLost?.reason !== 'placeholder' || entry.feedLost.onlyPlaceholder !== true) return false;
    // Codex sign-off (high): fail closed - only a finite measured rate deletes; one that could not be measured (no
    // playlist, no duration, a stat error) keeps the part.
    const kbps = segments.epochKbps(entry.outputPath);
    return Number.isFinite(kbps) && kbps! < feedPlaceholder.destructiveKbps();
}

/**
 * R3: a note on a segmented recording for each gap a failover or restart left. #302 (Opus L3): `newGap` false (the part
 * before wrote nothing: the same outage) adds to the total without counting another gap.
 */
function noteSegmentGap(recordingId: number, gapMs: number, why: string, { newGap = true, endSec = null }: { newGap?: boolean; endSec?: number | null } = {}): void {
    const rec = recordingsDb.getById(recordingId);
    if (!rec) return;
    const prior = /^Gaps: (\d+), (\d+) s in all/.exec(rec.error || '');
    const count = (prior ? Number(prior[1]) : 0) + (newGap || !prior ? 1 : 0);
    const total = (prior ? Number(prior[2]) : 0) + Math.round(gapMs / 1000);
    recordingsDb.markEndedEarly(recordingId, `Gaps: ${count}, ${total} s in all (the last: ${endSec === null ? '' : `its last ${endSec} s are missing, `}${why}).`);
}

/** #558: a recording's time was over (`stopsAt`) with nothing recorded since `lostAt`. `outageSince`: where that outage began, when parts that wrote nothing already noted some of it. */
export interface MissingEnd { stopsAt: number; lostAt: number; outageSince?: number | null | undefined; newGap?: boolean | undefined; why?: string | undefined }

/** Its row says that the end is missing. Written with the end itself, so a restart never counts it twice; never the reason an end is not saved. */
function noteMissingEnd(recordingId: number, { stopsAt, lostAt, outageSince, newGap, why }: MissingEnd): void {
    const since = Math.min(lostAt, outageSince ?? lostAt);
    if (stopsAt <= since) return;
    try {
        noteSegmentGap(recordingId, Math.max(0, stopsAt - lostAt), why || 'the provider dropped out', { newGap: newGap !== false, endSec: Math.round((stopsAt - since) / 1000) });
    } catch (err) { console.error(`[Recordings] #${recordingId}: its missing end could not be noted: ${(err as Error).message}`); }
}

/** #558: the missing end of a recording whose last try to go on wrote nothing before its time was over, if so. */
function endInOutage(entry: CaptureEntry, stopsAt: number, now: number): MissingEnd | undefined {
    const { outageSince } = entry.segmented;
    if (outageSince == null || now < stopsAt - failoverTuning.endGraceMs || segments.epochSegmentCount(entry.outputPath) > 0) return undefined;
    return { stopsAt, lostAt: entry.spawnedAt, outageSince, newGap: false };
}

/** #558: may a waiting recording try a provider that dropped out now? Every tick for retryOftenMs of an outage, then once a minute (a clock set back never makes it wait longer). */
function retryDue(cont: Continuation, now: number): boolean {
    return now - (cont.outageSince ?? cont.lostAt) < failoverTuning.retryOftenMs || now - (cont.lastTryAt ?? 0) >= failoverTuning.retryEveryMs || now < (cont.lastTryAt ?? 0);
}

/** How much of the recording was missed before it started (a viewer held it back). */
function noteLateStart(schedule: ScheduledRow, recordingId: number): void {
    const intendedStart = recordingWindow(schedule).startsAt;
    const lateBy = Date.now() - intendedStart;
    if (lateBy > 30000) {
        recordingsDb.markPartial(recordingId, lateBy);
        console.log(`[Recordings] #${recordingId} starts ${Math.round(lateBy / 60000)} min into the programme`);
    }
}

/** #329: does the schedule row as it is now name another channel or programme than the one a start began for? */
function movedFrom(now: ScheduledRow, schedule: ScheduledRow): boolean {
    return now.source_id !== schedule.source_id || now.channel_item_id !== schedule.channel_item_id || now.program_start !== schedule.program_start
        || (now.channel_stable_id ?? null) !== (schedule.channel_stable_id ?? null);
}

export {
    failoverTuning, fastReadTuning, stopTuning, active, stallWatchdogs, askToStop, watchForStall, stopStallWatch, fastReadOf,
    checkFastRead, closeCapture, captureActivity, exitHandled, captureEndWhy, heldAgainst, localFault, removeEmpty, dropFileTail, slatePart, noteSegmentGap, noteMissingEnd, endInOutage, retryDue, noteLateStart, movedFrom
};
