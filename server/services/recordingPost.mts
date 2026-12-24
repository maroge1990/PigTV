/**
 * After a recording: commercial-break detection. One at a time, never while a capture is running, and never on the
 * recording preparation is working on. (Compression lived here too; Mark had it removed on 22 Dec 2026.)
 */
import { recordings as recordingsDb } from '../db/recordingsDb.mts';
import { jobs } from './recordingJobs.mts';
import * as owners from './recordingOwners.mts';
import * as db from '../db.mts';
import * as adDetect from './adDetect.mts';
import type { RecordingRow } from '../db/recordingsDb.mts';

async function getSettings() {
    const { settings } = db;
    return settings.get();
}

// ---------------------------------------------------------------------------
// Commercial break detection
//
// Markers are time-based, so they stay valid when the file is prepared as an MP4.
// ---------------------------------------------------------------------------

// Tried this often in all; how long after the first and the second failure.
const MAX_TRIES = 3;
const RETRY_AFTER_MS = [15 * 60 * 1000, 2 * 3600 * 1000];
/** How often a run looks whether it must stop. For tests. */
export const tuning = { yieldEveryMs: 1000, stuckAfterSec: 60 };

const STUCK = 'Waiting: the last search for breaks was stopped but still hangs on the recordings folder. If this stays, restart the server.';
let saidStuck = false;
let detecting = false;
const asked: Set<number> = new Set(); // somebody pressed "Find breaks": looked for even with detection off

async function detectAdsFor(rec: RecordingRow): Promise<void> {
    const before = recordingsDb.adDetectTries(rec.id);
    // Counted before it runs: one that takes the server down with it is not started again for ever (recordingStartup).
    recordingsDb.setAdDetectTries(rec.id, before + 1);
    recordingsDb.setAdDetectStatus(rec.id, 'running');
    console.log(`[Recordings] Detecting commercial breaks in #${rec.id}`);

    // A capture outranks it: a run stops within a second of one starting, and begins again when nothing records.
    const stop = new AbortController();
    const watch = setInterval(() => { if (jobs.capturing() > 0 || !owners.owned(rec.id)) stop.abort(); }, tuning.yieldEveryMs);
    watch.unref();
    let result: adDetect.Detection;
    try {
        // #322: always the bundled Comskip tuning (the unused comskipIniPath override is retired).
        result = await adDetect.detect(rec.file_path, { durationSec: rec.duration_sec, signal: stop.signal });
    } catch (err) {
        result = { ok: false, breaks: [], error: (err as Error).message, elapsedSec: 0 };
    } finally { clearInterval(watch); }

    if (!owners.owned(rec.id)) return; // R5-D1: deleted while it ran: no markers for it
    if (result.stopped) {
        recordingsDb.setAdDetectTries(rec.id, before);
        recordingsDb.setAdDetectStatus(rec.id, 'pending');
        console.log(`[Recordings] Break detection #${rec.id} stopped to give way to a recording; it starts again afterwards`);
        return;
    }
    console.log(`[Recordings] Break detection #${rec.id} (post): ${result.elapsedSec}s elapsed for a ${Math.round(rec.duration_sec || 0)}s recording`);
    asked.delete(rec.id);
    // Without a verdict of our own, Comskip (which finds far fewer) never takes away what our look marked before. A look that
    // broke off, with nothing from Comskip either, tells nothing: older marks stay, and it is tried again.
    if (result.unsure && (recordingsDb.getMarkers(rec.id).some(m => m.source === 'pigtv') || (result.unsure.failed && !result.breaks.length))) {
        result = { ...result, ok: false, error: `Could not tell the breaks apart (${result.unsure.why}); any marked before are kept` };
    }
    if (!result.ok) {
        const tries = result.retry === 'never' ? MAX_TRIES : result.retry === 'free' ? before : before + 1;
        recordingsDb.setAdDetectTries(rec.id, tries, Date.now() + (RETRY_AFTER_MS[Math.max(tries, 1) - 1] ?? 0));
        recordingsDb.setAdDetectStatus(rec.id, 'failed', result.error);
        console.error(`[Recordings] Break detection failed for #${rec.id}${tries < MAX_TRIES ? ' (tried again later)' : ''}: ${result.error}`);
        return;
    }

    recordingsDb.replaceMarkers(rec.id, result.breaks, result.by);
    recordingsDb.setAdDetectTries(rec.id, 0);
    recordingsDb.setAdDetectStatus(rec.id, 'done');
    console.log(`[Recordings] #${rec.id}: ${result.breaks.length} break(s) marked (${result.by})`);
}

/** Somebody asks for this recording's breaks: it goes first, with its tries to use again. */
function askForBreaks(id: number): Promise<void> {
    asked.add(id);
    recordingsDb.setAdDetectTries(id, 0);
    recordingsDb.setAdDetectStatus(id, 'pending', null);
    return processAdDetectionQueue();
}

async function processAdDetectionQueue(): Promise<void> {
    if (detecting) return;
    if (jobs.capturing() > 0) return; // never compete with an active recording

    const all = (await getSettings()).adDetectionEnabled === true;
    if (detecting) return; // another call started meanwhile
    // 0192: not the one being prepared - its .mkv is about to be replaced.
    const waiting = recordingsDb.findPendingAdDetection(Date.now(), MAX_TRIES).filter(r => r.id !== jobs.preparing);
    const next = waiting.find(r => asked.has(r.id)) ?? (all ? waiting[0] : undefined);
    if (!next) return;
    // One at a time, also when the last was stopped and has not gone yet.
    const ending = adDetect.stillEnding();
    if (ending) {
        if (ending < tuning.stuckAfterSec || next.ad_detect_error === STUCK) return;
        recordingsDb.setAdDetectStatus(next.id, 'pending', STUCK);
        if (!saidStuck) console.warn(`[Recordings] ${STUCK}`);
        saidStuck = true;
        return;
    }
    saidStuck = false;

    detecting = true;
    jobs.detecting = next.id;
    try {
        await detectAdsFor(next);
    } catch (err) {
        // The database, not the detector: said, and tried again like any failure.
        console.error(`[Recordings] Break detection error in #${next.id}:`, (err as Error).message);
        try {
            recordingsDb.setAdDetectTries(next.id, recordingsDb.adDetectTries(next.id), Date.now() + RETRY_AFTER_MS[0]!);
            recordingsDb.setAdDetectStatus(next.id, 'failed', (err as Error).message);
        } catch (e) { /* the next start puts it back in the queue */ }
    } finally {
        detecting = false;
        jobs.detecting = null;
    }
}

export { processAdDetectionQueue, askForBreaks, MAX_TRIES };
