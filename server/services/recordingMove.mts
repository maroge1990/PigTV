/**
 * #558: a recording that began a part on a stream that had just failed, because no better one was free, moves on to
 * another copy once one is free. What that stream sends since may be black, silent or a loop nobody recognised, and
 * nothing would say so. But it may also be fine, and the copy may be the bad one: so the copy is opened first, beside the
 * recording, and the recording leaves its stream only for a few seconds of picture and sound in the same format.
 *
 * The copy is opened on a standby's lease: only on a connection nobody uses, and any viewer or recording that wants that
 * connection gets it at once. No second connection to the copy: a shared feed stays open for the recording to join, and
 * a connection of the trial's own has closed before the recording opens its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { settings as settingsDb, getUserAgent } from '../db.mts';
import type { Settings } from '../db.mts';
import * as coordinator from './streamCoordinator.mts';
import * as ingest from './ingest.mts';
import * as providerRouting from './providerRouting.mts';
import { routeFor, feedFor, isFree, failedAt, streamKey, hasWrongSound, noteWrongSound, readsAnyway, liveIngestFor, ingestKeyOf, finiteAnswers } from './recordingRoute.mts';
import type { Candidate, Feed, Route } from './recordingRoute.mts';
import { active, captureActivity, closeCapture, stopStallWatch } from './recordingCapture.mts';
import type { CaptureEntry } from './recordingCapture.mts';
import { captureArgs, epochSeconds, newestPiece } from './recordingEpochs.mts';
import * as media from './recordingMedia.mts';
import { formatOf, lacks } from './recordingParts.mts';
import { SoundClock } from './soundClock.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

type StopTime = (schedule: ScheduledRow) => number;

export const tuning = {
    /** How much of a recording must be left for a move to be worth it. */ leftMs: 60 * 1000,
    /** What a copy must send, in seconds of media and in time, before the recording goes there. */ seconds: 8, steadyMs: 8 * 1000,
    /** The longest it may take over that, its connection included. */ withinMs: 30 * 1000,
    /** A copy that failed is left alone this long. */ restMs: 60 * 1000,
    /** A capture that grew this recently still records. */ aliveMs: 10 * 1000,
    lookMs: 250, checkMs: 10 * 1000
};
/** Stood in for by tests whose ffmpeg is not one. */
export const checks = { lacks };
/** Which copies turned out bad, or were moved to, for which recording: never tried again for it. */
const tried: Set<string> = new Set();
/** The recordings a copy is being tried for. */
const trying: Set<number> = new Set();

/** On each tick: every recording on such a stream looks for a free copy. Not waited for: a trial takes some seconds. */
export function moveToCopies(stopTime: StopTime): void {
    for (const entry of active.values()) if (entry.retried && !trying.has(entry.recordingId)) void moveOn(entry, stopTime);
}

/** Tries a free copy, and ends the part when it is good: onCaptureExit then goes on there (`moveTo`), in the same recording. */
export async function moveOn(entry: CaptureEntry, stopTime: StopTime): Promise<void> {
    const { schedule, recordingId } = entry, own = entry.route.candidates[entry.index]!;
    const stays = (): boolean => !!entry.moveTo || entry.stopRequested || !!entry.leaveForRestart || entry.stalled || !!entry.fastRead || !!entry.feedLost
        || active.get(schedule.id) !== entry || stopTime(schedule) - Date.now() < tuning.leftMs;
    // One still held back for its last failure may be away yet: such a try does not count once that hold is over.
    const always = (c: Candidate): string => `${recordingId}|${streamKey(c)}`, mark = (c: Candidate): string => always(c) + (failedAt(c) ? '|held' : '');
    if (trying.has(recordingId) || stays()) return;
    trying.add(recordingId);
    let trial: Trial | null = null;
    try {
        const settings = await settingsDb.get(), route = await routeFor(schedule, entry.route.candidates);
        const copy = [...route.candidates, ...(route.held ?? [])].find(c => streamKey(c) !== streamKey(own) && providerRouting.onlyDropped(c) && !hasWrongSound(c)
            && !tried.has(mark(c)) && Date.now() - failedAt(c) >= tuning.restMs && isFree(c, settings));
        const format = copy ? await formatIn(entry.outputPath) : '';
        if (!copy || !format || stays()) return;
        const key = mark(copy);
        trial = openTrial(copy, settings);
        if (!trial) return; // somebody's after all
        entry.proc.once('close', () => { if (!entry.moveTo || !trial!.feed) trial!.letGo(); });
        const bad = await tryIt(trial, { entry, route, settings, format, stays });
        if (trial.over() || stays()) return; // stopped, or its connection was wanted: not the copy's doing
        tried.add(key);
        if (bad) {
            console.log(`[Recordings] #${recordingId}: ${copy.providerName} is free but ${bad}; it stays on ${own.providerName}`);
            return;
        }
        await captureActivity(entry);
        if (trial.over() || stays()) return;
        // The gap counts from now: ffmpeg writes in blocks, and what it still holds is written as it ends.
        if (Date.now() - (entry.lastGrowthAt ?? 0) < tuning.aliveMs) entry.lastGrowthAt = Date.now();
        tried.add(always(copy));
        entry.moveTo = copy;
        stopStallWatch(entry);
        console.warn(`[Recordings] #${recordingId}: ${copy.providerName} is free and good; it goes on there, not on ${own.providerName}, which had dropped out`);
        await closeCapture(entry);
        await entry.exited; // the next part has joined the feed
    } catch (err) { console.error(`[Recordings] #${recordingId} could not try another copy: ${(err as Error).message}`); } finally {
        trial?.letGo();
        trying.delete(recordingId);
    }
}

/** The format of what an epoch records; '' when that cannot be read. */
async function formatIn(epochDir: string): Promise<string> {
    const piece = newestPiece(epochDir);
    return piece ? formatOf(await media.nativeTools.codecs(piece)) : '';
}

/** A copy being tried: its connection, and what reads it. */
interface Trial {
    copy: Candidate; signal: AbortSignal; feed: Feed | null; proc: ChildProcess | null; dir: string | null;
    /** The open feed it joins (somebody else's connection), or null. */ joinId: number | null;
    /** Given up, or wanted by somebody: it says nothing about the copy. */ over(): boolean;
    letGo(): void;
}

/** The connection for a trial, or null: one nobody uses, or a shared feed that is open already. */
function openTrial(copy: Candidate, settings: Settings): Trial | null {
    const shared = ingest.enabled(settings), key = shared ? ingestKeyOf(copy) : null;
    const joinId = key && liveIngestFor(copy) ? ingest.openId(key) : null;
    const lease = joinId === null ? coordinator.tryReserveFree(copy.providerId, 'standby', settings) : null;
    const reading = lease && coordinator.beginReading(lease, key);
    if (joinId === null && !reading) return null;
    const end = new AbortController();
    let gone = false;
    const trial: Trial = {
        copy, signal: end.signal, feed: null, proc: null, dir: null, joinId,
        // A feed it joined that everybody else has left is a connection nobody counts.
        over: () => gone || (joinId !== null && !!trial.feed && ((trial.feed.ingest as { subs?: Set<unknown> } | null)?.subs?.size ?? 0) < 2),
        letGo: () => {
            if (gone) return;
            gone = true;
            end.abort();
            trial.feed?.leave();
            if (key) ingest.closeIfIdle(key, 'the copy tried on it is not needed');
            const { proc, dir } = trial;
            const closed = (): void => { // only now is its connection free
                reading?.done();
                if (lease) coordinator.releaseLease(lease);
                if (dir) fs.rm(dir, { recursive: true, force: true }, () => { /* goes with the recording's folder */ });
            };
            if (!proc || proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return closed();
            proc.once('close', closed);
            proc.kill('SIGKILL');
        }
    };
    reading?.signal.addEventListener('abort', trial.letGo, { once: true });
    return trial;
}

/** Reads the copy as a capture would, into a folder of its own; what is wrong with it, or null. */
async function tryIt(trial: Trial, { entry, route, settings, format, stays }: { entry: CaptureEntry; route: Route; settings: Settings; format: string; stays: () => boolean }): Promise<string | null> {
    const { copy, signal } = trial, deadlineAt = Date.now() + tuning.withinMs;
    const over = (): boolean => { if (!trial.over() && stays()) trial.letGo(); return trial.over(); };
    const look = (): Promise<unknown> => new Promise(r => { setTimeout(r, tuning.lookMs); });
    let refused = false, taken = false, wrongSound = false;
    const watch = setInterval(over, tuning.lookMs); // while the feed opens too
    try {
        const feed = await feedFor(settings, copy, route, entry.schedule, trial.joinId, { noteTaken: () => { taken = true; }, noteRefused: () => { refused = true; }, trial: { signal, deadlineAt } });
        if (over()) { feed?.leave(); return null; }
        trial.feed = feed;
        if (!feed) {
            if (finiteAnswers.delete(copy)) return 'sends a file, not the channel';
            if (taken || trial.joinId !== null) { trial.letGo(); return null; }
            if (refused && !readsAnyway(copy)) return 'gave no stream';
        }
        trial.dir = path.join(entry.segmented.workDir, 'trial');
        fs.rmSync(trial.dir, { recursive: true, force: true });
        fs.mkdirSync(trial.dir);
        const began = Date.now();
        const proc = trial.proc = spawn(media.tools.ffmpegPath, captureArgs({ userAgent: getUserAgent(settings), url: copy.url, epochDir: trial.dir, feed: !!feed }), { stdio: ['pipe', 'ignore', 'ignore'] });
        const closed = new Promise<void>(resolve => { proc.once('close', () => resolve()); proc.once('error', () => resolve()); });
        proc.stdin!.on('error', () => { /* it exited first */ });
        const clock = feed && new SoundClock(first => { if (first) { wrongSound = true; noteWrongSound(copy); } });
        if (feed) { clock!.pipe(proc.stdin!); feed.pipe(clock!); }
        for (;;) {
            await look();
            if (over()) return null;
            if (wrongSound) return 'has wrong sound';
            if (feed?.endReason || proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return 'broke off';
            const seconds = epochSeconds(trial.dir) || 0, took = Date.now() - began;
            if (!feed && seconds > 60 && seconds * 1000 > took * 3) return 'sends a file, not the channel';
            if (seconds >= tuning.seconds && took >= tuning.steadyMs) break;
            if (Date.now() >= deadlineAt) return `sent ${Math.round(seconds)} s in ${Math.round(took / 1000)} s`;
        }
        // Enough: ffmpeg ends its file; a shared feed is read on, unused, until the recording has joined it.
        if (feed) { feed.unpipe(clock!); feed.resume(); clock!.end(); } else proc.stdin!.write('q');
        const slow = setTimeout(() => proc.kill('SIGKILL'), 3000);
        await closed;
        clearTimeout(slow);
        const has = await formatIn(trial.dir);
        if (has !== format) return `is in another format (${has || 'unreadable'}, not ${format})`;
        const lacking = await checks.lacks(path.join(trial.dir, 'archive.m3u8'), tuning.seconds, tuning.checkMs);
        if (over()) return null;
        return lacking ? `has ${lacking}` : feed?.endReason ? 'broke off' : null;
    } finally { clearInterval(watch); }
}
