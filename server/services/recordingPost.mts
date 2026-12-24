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

let detecting = false;

async function detectAdsFor(rec: RecordingRow): Promise<void> {

    if (!(await adDetect.isAvailable())) {
        recordingsDb.setAdDetectStatus(rec.id, 'unavailable', 'Comskip is not installed in this image');
        return;
    }

    recordingsDb.setAdDetectStatus(rec.id, 'running');
    console.log(`[Recordings] Detecting commercial breaks in #${rec.id}`);

    // #322: always the bundled Comskip tuning (the unused comskipIniPath override is retired).
    const result = await adDetect.detect(rec.file_path, {
        // 0207: scaled to the recording, not a flat 30 minutes.
        timeoutMs: adDetect.postTimeoutMs(rec.duration_sec)
    });
    console.log(`[Recordings] Break detection #${rec.id} (post): ${result.elapsedSec}s elapsed for a ${Math.round(rec.duration_sec || 0)}s recording`);

    if (!owners.owned(rec.id)) return; // R5-D1: deleted while Comskip ran: no markers for it
    if (!result.ok) {
        recordingsDb.setAdDetectStatus(rec.id, 'failed', result.error);
        console.error(`[Recordings] Break detection failed for #${rec.id}: ${result.error}`);
        return;
    }

    recordingsDb.replaceMarkers(rec.id, result.breaks);
    recordingsDb.setAdDetectStatus(rec.id, 'done');
    console.log(`[Recordings] #${rec.id}: ${result.breaks.length} break(s) marked`);
}

async function processAdDetectionQueue({ manual = false }: { manual?: boolean } = {}): Promise<void> {
    if (detecting) return;
    if (jobs.capturing() > 0) return; // never compete with an active recording

    const settings = await getSettings();
    if (!manual && settings.adDetectionEnabled !== true) return;

    // 0192: not the one being prepared - its .mkv is about to be replaced.
    const pending = recordingsDb.findPendingAdDetection().filter(r => r.id !== jobs.preparing);
    if (pending.length === 0) return;

    detecting = true;
    jobs.detecting = pending[0]!.id;
    try {
        await detectAdsFor(pending[0]!);
    } catch (err) {
        console.error('[Recordings] Break detection error:', (err as Error).message);
        recordingsDb.setAdDetectStatus(pending[0]!.id, 'failed', (err as Error).message);
    } finally {
        detecting = false;
        jobs.detecting = null;
    }
}

export { processAdDetectionQueue };
