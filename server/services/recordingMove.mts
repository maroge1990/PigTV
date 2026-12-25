/**
 * #558: a recording that began a part on a stream that had just failed, because no better one was free, looks whether that
 * stream is any good: a picture that is not black, sound that is not silent, in the format of the recording's first part,
 * which the MP4's tracks are made for. A stream that passes is kept (a loop in that format passes: only the shared feed finds
 * those). For one that does not, a free copy is opened beside the recording, which moves there once that has passed the same check.
 *
 * The copy is opened on a standby's lease: only on a connection nobody uses (not a paused viewer's either: with only such
 * a copy the recording stays), and any viewer or recording that wants that connection gets it at once. Never a second
 * connection to the copy: a shared feed stays open for the recording to join, and a connection of the trial's own has
 * closed before the recording opens its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from './childSpawn.mts';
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
import { captureArgs, epochs, epochSeconds, newestPieces } from './recordingEpochs.mts';
import * as media from './recordingMedia.mts';
import { formatOf, lacks } from './recordingParts.mts';
import { SoundClock } from './soundClock.mts';
import type { ScheduledRow } from '../db/recordingsDb.mts';

type StopTime = (schedule: ScheduledRow) => number;

export const tuning = {
    /** How much of a recording must be left for a move to be worth it. */ leftMs: 60 * 1000,
    /** What is looked at of a stream, in seconds of media, and how long a copy must send it. */ seconds: 8, steadyMs: 8 * 1000,
    /** The longest a copy may take over that, its connection included. */ withinMs: 30 * 1000,
    /** A copy that failed is left alone this long; */ restMs: 60 * 1000,
    /** one that was tried this long: it may have been a dark scene, or a refusal that is over. */ againMs: 5 * 60 * 1000,
    /** A stream that is good, or could not be looked at, is looked at again after this. */ everyMs: 60 * 1000,
    /** A capture that grew this recently still records. */ aliveMs: 10 * 1000,
    lookMs: 250, checkMs: 10 * 1000
};
/** Stood in for by tests whose ffmpeg is not one. */
export const checks = { lacks };
/** Until when a copy that was tried is not tried again for a recording, whether it was turned down or moved to. */
const tried: Map<string, number> = new Map();
/** The recordings a copy is being tried for. */
const trying: Set<number> = new Set();

/** Is `until`, noted `ms` before it, still ahead? Further ahead than that, the clock was set back since: that never makes it wait longer. */
const waits = (until: number, ms: number, now: number): boolean => until > now && until - now <= ms;

/** On each tick, for every recording on such a stream. Not waited for: a trial takes some seconds. */
export function moveToCopies(stopTime: StopTime): void {
    for (const entry of active.values()) if (entry.retried && !trying.has(entry.recordingId)) void moveOn(entry, stopTime);
}

/** Its stream is bad and a free copy good: ends the part; onCaptureExit then goes on there (`moveTo`), in the same recording. */
export async function moveOn(entry: CaptureEntry, stopTime: StopTime): Promise<void> {
    const { schedule, recordingId } = entry, own = entry.route.candidates[entry.index]!;
    const stays = (): boolean => !!entry.moveTo || entry.stopRequested || !!entry.leaveForRestart || entry.stalled || !!entry.fastRead || !!entry.feedLost
        || active.get(schedule.id) !== entry || stopTime(schedule) - Date.now() < tuning.leftMs;
    const mark = (c: Candidate): string => `${recordingId}|${streamKey(c)}`;
    if (trying.has(recordingId) || stays() || waits(entry.lookAt ?? 0, tuning.everyMs, Date.now())) return;
    trying.add(recordingId);
    let trial: Trial | null = null;
    // A look at the stream is cut short with its recording: its ffmpeg would go on for up to checkMs.
    const gone = new AbortController();
    const watch = setInterval(() => { if (stays()) gone.abort(); }, tuning.lookMs);
    try {
        const settings = await settingsDb.get(), route = await routeFor(schedule, entry.route.candidates);
        const now = Date.now(), copies = [...route.candidates, ...(route.held ?? [])].filter(c => streamKey(c) !== streamKey(own) && providerRouting.onlyDropped(c) && !hasWrongSound(c)
            && !waits(tried.get(mark(c)) ?? 0, tuning.againMs, now) && !waits(failedAt(c) + tuning.restMs, tuning.restMs, now) && isFree(c, settings));
        if (!copies.length || newestPieces(entry.outputPath, tuning.seconds).length === 0) return;
        const format = await formatOfRecording(entry.segmented.workDir), wrong = format ? await wrongWith(entry.outputPath, format, gone.signal) : undefined;
        if (!wrong) entry.lookAt = Date.now() + tuning.everyMs;
        if (!wrong || stays()) return;
        for (const c of copies) if ((trial = openTrial(c, settings))) break; // null: somebody's after all
        if (!trial) { entry.lookAt = Date.now() + tuning.everyMs; return; }
        const { copy } = trial;
        entry.proc.once('close', () => { if (!entry.moveTo || !trial!.feed) trial!.letGo(); });
        const bad = await tryIt(trial, { entry, route, settings, format, stays, gone: gone.signal });
        if (trial.over() || stays()) return; // stopped, or its connection was wanted: not the copy's doing
        tried.set(mark(copy), Date.now() + tuning.againMs);
        if (bad) {
            console.log(`[Recordings] #${recordingId}: ${copy.providerName} is free but ${bad}; it stays on ${own.providerName}, which ${wrong}`);
            return;
        }
        // Looked at again: what was black or silent some seconds ago may have been a scene that both have, over by now.
        const still = await wrongWith(entry.outputPath, format, gone.signal);
        if (!still) {
            tried.delete(mark(copy)); // nothing is wrong with the copy
            entry.lookAt = Date.now() + tuning.everyMs;
            return;
        }
        await captureActivity(entry);
        if (trial.over() || stays()) return;
        // The gap counts from now: ffmpeg writes in blocks, and what it still holds is written as it ends.
        if (Date.now() - (entry.lastGrowthAt ?? 0) < tuning.aliveMs) entry.lastGrowthAt = Date.now();
        clearInterval(watch);
        entry.moveTo = copy;
        stopStallWatch(entry);
        console.warn(`[Recordings] #${recordingId}: ${copy.providerName} is free and good; it goes on there, as ${own.providerName}, which had dropped out, ${still}`);
        await closeCapture(entry);
        await entry.exited; // the next part has joined the feed
    } catch (err) { console.error(`[Recordings] #${recordingId} could not try another copy: ${(err as Error).message}`); } finally {
        clearInterval(watch);
        trial?.letGo();
        trying.delete(recordingId);
    }
}

/** The format of a recording's first part that recorded something; '' when that cannot be read (yet). */
async function formatOfRecording(workDir: string): Promise<string> {
    const first = epochs(workDir).find(e => newestPieces(e.dir).length);
    return first ? formatIn(first.dir) : '';
}

/** The format of what an epoch records; '' when that cannot be read. */
async function formatIn(epochDir: string): Promise<string> {
    return formatOf(await codecsIn(epochDir));
}
async function codecsIn(epochDir: string): Promise<media.Codecs> {
    const [piece] = newestPieces(epochDir);
    return piece ? media.nativeTools.codecs(piece) : {};
}

/** What is wrong with the newest seconds an epoch recorded; null when nothing, undefined when that cannot be said (now). */
async function wrongWith(epochDir: string, format: string, signal: AbortSignal): Promise<string | null | undefined> {
    const pieces = newestPieces(epochDir, tuning.seconds), codecs = pieces.length ? await codecsIn(epochDir) : {}, has = formatOf(codecs);
    if (!has) return undefined;
    if (has !== format) return `is in another format (${has}, not ${format})`;
    // In the recording's format and without a picture: it is a channel that never had one (radio).
    const lacking = await checks.lacks(pieces, tuning.seconds, tuning.checkMs, { seen: Boolean(codecs.video), signal });
    return lacking ? `has ${lacking}` : lacking;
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
async function tryIt(trial: Trial, { entry, route, settings, format, stays, gone }: { entry: CaptureEntry; route: Route; settings: Settings; format: string; stays: () => boolean; gone: AbortSignal }): Promise<string | null> {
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
        const began = Date.now(), source = feed?.ingest as ingest.Ingest | null | undefined, reconnects = source?.reconnects;
        const lost = (): boolean => !!feed && (!!feed.endReason || source?.reconnects !== reconnects);
        const proc = trial.proc = spawn(media.tools.ffmpegPath, captureArgs({ userAgent: getUserAgent(settings), url: copy.url, epochDir: trial.dir, feed: !!feed, reconnect: false }), { stdio: ['pipe', 'ignore', 'ignore'] });
        const closed = new Promise<void>(resolve => { proc.once('close', () => resolve()); proc.once('error', () => resolve()); });
        proc.stdin!.on('error', () => { /* it exited first */ });
        const clock = feed && new SoundClock(first => { if (first) { wrongSound = true; noteWrongSound(copy); } });
        if (feed) { clock!.pipe(proc.stdin!); feed.pipe(clock!); }
        for (;;) {
            await look();
            if (over()) return null;
            if (wrongSound) return 'has wrong sound';
            if (lost() || proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) return 'broke off';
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
        const wrong = await wrongWith(trial.dir, format, AbortSignal.any([gone, signal]));
        if (over()) return null;
        return wrong === undefined ? 'could not be checked' : wrong ?? (lost() ? 'broke off' : null);
    } finally { clearInterval(watch); }
}
