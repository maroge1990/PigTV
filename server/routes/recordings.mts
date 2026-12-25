import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { requireAuth } from '../auth.mts';
import { askForBreaks } from '../services/recordingPost.mts';
import * as recordingEngine from '../services/recordingEngine.mts';
import * as thumbs from '../services/recordingThumbs.mts'; // #378: scrubbing previews
import { linkFromGuide } from '../services/recordingGameLink.mts';
import { recordings as recordingsDb } from '../db/recordingsDb.mts';
import * as segments from '../services/recordingSegments.mts';
import { isUnresponsive, answerMoved, serveWithRangeSupport, serveDownload, httpDate, entityTags, sendChecked } from '../services/recordingFileServe.mts';
import { recordingSendLog } from '../services/recordingSendLog.mts';
import { listedLogo } from '../services/logoCache.mts';
import * as transcodeSession from '../services/transcodeSession.mts';
import transcode from './transcode.mts';
import syncService from '../services/syncService.mts';
import * as rules from '../services/recordingRules.mts';
import { minutes } from '../services/recordingRules.mts';
import * as sportsDashboard from '../services/sportsDashboard.mts';
import * as sportFrontBanners from '../services/sportFrontBanners.mts';
import type { PartRange } from '../db/recordingsDb.mts';
import type { Request, Response } from 'express';
import type { RecordingRow, ScheduledRow } from '../db/recordingsDb.mts';
import type { ExpectedBooking } from '../services/recordingRemoval.mts';
import type { ScheduleGame } from '../services/ruleShared.mts';

/** What the errors this router answers carry (shareFs, recordingEngine and recordingThumbs set them). */
type RouteError = Error & { code?: string; status?: number; scheduleId?: number; scheduleStatus?: string; busy?: boolean };

const { buildMasterPlaylist } = transcodeSession;
const { withStreamToken } = transcode as unknown as { withStreamToken(playlist: string, token: unknown): string };
const router = express.Router();

// NOTE: /:id/stream, /:id/media.mp4 and /:id/download are deliberately
// registered BEFORE the requireAuth middleware. requireAuth reads only a
// Bearer header (server/auth.mts), and a <video src> / <a href> / AVURLAsset
// request cannot send that header, so these would always 401. The existing
// live-stream routes (/api/proxy, /api/transcode, /api/remux) are the same
// way; /api/recordings is wrapped in the same streamAuth middleware they use
// (see server/index.mts), which accepts the token as ?token= instead and is
// always enforced (R01), so these are never open.

// #289: a file on the recordings share is checked through shareFs (a helper with a deadline), never on the event loop or
// libuv's pool: a share that does not answer is a 503, not a request that hangs.
const NOT_RESPONDING = 'The recordings folder is not responding';
// #374: the file was replaced between the look that made the answer's ETag and the read: nothing was sent; ask again.
const changedWhileRead = (err: unknown, res: Response): unknown => Boolean(err && (err as RouteError).code === 'FILE_CHANGED' && !res.headersSent
    && res.status(503).set('Retry-After', '1').json({ error: 'The recording changed while it was read. Try again.' }));
// #374 (Codex round 9): a recording moved (appdata to the share) between reading its row and opening its file: its old
// file is gone, but the recording is not. A 503 the client retries (it then gets the new file), never a 404 or 500.
const moved = (rec: RecordingRow): boolean => { const now = recordingsDb.getById(rec.id); return Boolean(now && now.file_path && now.file_path !== rec.file_path); };
/** Is there a file at `p`? Rejects with SHARE_UNRESPONSIVE when the share does not answer. */
async function fileThere(p: string): Promise<boolean> { return Boolean(await segments.ioFor(p).stat(p)); }

// Stream a recording for playback, with HTTP Range support for seeking
router.get('/:id/stream', recordingSendLog, async (req, res) => {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec || !rec.file_path) {
            return res.status(404).json({ error: 'Recording file not found' });
        }
        // R3: a segmented recording has no single file until its MP4 is made (watch it from the start instead).
        if (rec.status === 'recording' && rec.work_dir) {
            return res.status(409).json({ error: 'Recording is not finished yet' });
        }
        if (!(await fileThere(rec.file_path))) return moved(rec) ? answerMoved(res) : res.status(404).json({ error: 'Recording file not found' });
        // 0192: once prepared (audit R06) the recording itself is an MP4.
        const isMp4 = path.extname(rec.file_path).toLowerCase() === '.mp4';
        const ext = path.extname(rec.file_path).toLowerCase();
        await serveWithRangeSupport(req, res, rec.file_path, isMp4 ? 'video/mp4' : ext === '.ts' ? 'video/mp2t' : 'video/x-matroska',
            { finished: rec.status === 'completed', movedAway: () => moved(rec) });
    } catch (err) {
        if (isUnresponsive(err)) return res.status(503).json({ error: NOT_RESPONDING });
        if (changedWhileRead(err, res)) return;
        console.error('[Recordings] Stream error:', err);
        if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
    }
});

// Native-client playback: an H.264/HEVC + AAC/AC-3 MP4 remux of the
// recording (see recordingEngine.ensureNativePlayback), for a player with
// no Matroska demuxer — real Range support, since a finished recording is
// a complete, seekable file, unlike a live stream. Resolved via
// /:id/playback below; served here directly too so a client that already
// has the URL cached doesn't need a resolve round-trip on every play.
// #514: stereo.mp4 is the same file for a browser, which cannot play Dolby: its hidden stereo copy in the Dolby track's
// place. An address of its own, so no cache or range ever joins the two. /:id/playback?audio=1 says when there is one.
router.get('/:id/media.mp4', recordingSendLog, (req, res) => sendMp4(req, res));
router.get('/:id/stereo.mp4', recordingSendLog, (req, res) => sendMp4(req, res, { stereo: true }));

async function sendMp4(req: Request, res: Response, { stereo = false } = {}): Promise<unknown> {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    let rec: RecordingRow | null | undefined = null;
    try {
        rec = recordingsDb.getById(parseInt(String(req.params.id)));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        if (rec.status !== 'completed') {
            return res.status(409).json({ error: 'Recording is not finished yet' });
        }

        const filePath = await recordingEngine.ensureNativePlayback(rec);
        await serveWithRangeSupport(req, res, filePath, 'video/mp4', { movedAway: () => moved(rec!), stereo });
    } catch (err) {
        if (isUnresponsive(err)) return res.status(503).json({ error: NOT_RESPONDING });
        if (changedWhileRead(err, res)) return;
        if (rec && !res.headersSent && moved(rec)) return answerMoved(res);
        // A file the share does not have is a 404, as for /stream and /download (not a server error).
        if ((err as Error).message === 'Recording file is missing' && !res.headersSent) return res.status(404).json({ error: (err as Error).message });
        console.error('[Recordings] Native media error:', (err as Error).message);
        if (!res.headersSent) res.status(500).json({ error: stereo ? 'The stereo sound of this recording could not be read' : (err as Error).message });
    }
}

// --- Watch from the start while recording (R3) -------------------------
// A segmented recording in progress, as HLS: a one-variant master playlist (VIDEO-RANGE and
// FRAME-RATE, so the Apple TV switches to HDR and 50 Hz), the media playlist of its fMP4 watch
// copy, and that copy's files. Token on every URI (withStreamToken), names allow-listed, never a
// path. 404 once the recording is finished: the client plays its MP4 from then on.

function watchableRecording(req: Request): RecordingRow | null {
    const rec = recordingsDb.getById(parseInt(req.params.id as string));
    return segments.isWatchable(rec) ? rec : null;
}

router.get('/:id/live/master.m3u8', async (req, res) => {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    const rec = watchableRecording(req);
    if (!rec) return res.status(404).json({ error: 'Not being recorded' });
    const info = (await segments.probeVideoInfo(rec)) || { videoRange: 'SDR', fps: null, width: null, height: null };
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(withStreamToken(buildMasterPlaylist(info), req.query.token));
});

router.get('/:id/live/stream.m3u8', async (req, res) => {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    const rec = watchableRecording(req);
    if (!rec) return res.status(404).json({ error: 'Not being recorded' });
    await segments.ensureView(rec); // after a restart the watch copy starts again here
    const { text } = segments.viewPlaylist(rec.work_dir!, { captureOver: rec.segment_state !== 'capturing' });
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(withStreamToken(text, req.query.token));
});

router.get('/:id/live/:epoch/:file', async (req, res) => {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    const { epoch, file } = req.params;
    if (!/^e\d{1,4}$/.test(epoch) || !/^(init(\d{1,3})?\.mp4|v(\d{1,3}-)?\d{6,}\.m4s)$/.test(file)) { // #34: a part's files
        return res.status(404).json({ error: 'Invalid segment' });
    }
    const rec = watchableRecording(req);
    if (!rec) return res.status(404).json({ error: 'Not being recorded' });
    const filePath = path.join(rec.work_dir!, epoch, file);
    try { await fsp.access(filePath, fs.constants.F_OK); } catch (e) { return res.status(404).json({ error: 'Segment not found' }); }
    // As the live routes serve them (proven on the Apple TV); see blueprint §3 "HLS file names".
    res.setHeader('Content-Type', 'video/MP2T');
    res.setHeader('Cache-Control', 'public, max-age=31536000'); // a written segment never changes
    res.sendFile(filePath, { dotfiles: 'allow' });
});

// Download a recording
router.get('/:id/download', recordingSendLog, async (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec || !rec.file_path) {
            return res.status(404).json({ error: 'Recording file not found' });
        }
        // As /stream: until its MP4 is made, a segmented recording's file is its playlist, not something to keep.
        if (rec.status === 'recording' && rec.work_dir) {
            return res.status(409).json({ error: 'Recording is not finished yet' });
        }
        // #554: ?part=2: that part of the kept original as a file of its own, where a player shows only one of them.
        if (req.query.part !== undefined) {
            const parts = JSON.parse(rec.segment_parts || '[]') as PartRange[], part = parts[Number(req.query.part) - 1];
            if (!part || !rec.segment_original) return res.status(404).json({ error: 'This recording has no such part' });
            const whole = parts.reduce((n, p) => n + p.bytes, 0); // every byte of the original is in one of them
            return await serveWithRangeSupport(req, res, rec.segment_original, 'video/mp2t', { part: { ...part, whole, name: `${rec.title || 'recording'} (part ${Number(req.query.part)} of ${parts.length}).ts` } });
        }
        const downloadName = `${rec.title || 'recording'}${path.extname(rec.file_path)}`;
        await serveDownload(req, res, rec.file_path, downloadName, { finished: rec.status === 'completed', movedAway: () => moved(rec) });
    } catch (err) {
        if (res.headersSent) return;
        if (isUnresponsive(err)) return res.status(503).json({ error: NOT_RESPONDING });
        if (changedWhileRead(err, res)) return;
        res.status(500).json({ error: (err as Error).message });
    }
});

// Everything below this line requires a valid JWT.
router.use(requireAuth);

// --- Scheduling -------------------------------------------------------

// Schedule a recording from an EPG program
const SYNCING = 'The channel list is being updated. Try again in a moment.';
const syncing = (body: { sourceId?: unknown } | null | undefined): boolean => syncService.isSyncing((body && body.sourceId) as number);

router.post('/schedule', async (req, res) => {
    try {
        const {
            sourceId, channelItemId, stableId, guideId, channelName, channelLogo,
            title, description, programStart, programEnd,
            preBufferMin, postBufferMin, gameId
        } = req.body;

        if (!sourceId || !channelItemId || !programStart || !programEnd) {
            return res.status(400).json({ error: 'sourceId, channelItemId, programStart and programEnd are required' });
        }
        // Optional, as POST /scheduled/:id/move takes it: the channel's identity, wherever a sync has listed it since
        if (stableId !== undefined && stableId !== null && !(typeof stableId === 'string' && stableId.trim())) {
            return res.status(400).json({ error: 'stableId must be a channel id' });
        }

        // Optional: the guide id of the listing it was asked on (one stream can be listed under several)
        if (guideId !== undefined && guideId !== null && typeof guideId !== 'string') {
            return res.status(400).json({ error: 'guideId must be a guide id' });
        }

        const made = await recordingEngine.scheduleFromProgram({
            sourceId: parseInt(sourceId),
            channelItemId,
            listedAs: stableId ? stableId.trim() : null,
            guideId: guideId || null,
            channelName,
            channelLogo: listedLogo(channelLogo),
            title,
            description,
            programStart: Number(programStart),
            programEnd: Number(programEnd),
            preBufferMin: preBufferMin !== undefined ? Number(preBufferMin) : undefined,
            postBufferMin: postBufferMin !== undefined ? Number(postBufferMin) : undefined,
            createdBy: req.user?.id,
            // #217 (C-M, additive): the fixture game (a C-O/C-R card's `id`) it records: it then stops when that game ends
            gameId: typeof gameId === 'string' ? gameId : null
        }) as ScheduledRow & { alreadyScheduled?: true }; // refused is a rule's answer only (guard)
        // #625: booked from the guide, with no game named: its end follows the one its listing is of
        const schedule: typeof made = (made.sport_game_id || made.rule_id !== null ? null : await linkFromGuide(made.id)) ?? made;

        // #12 (D-28): a clash is said when scheduling (additive `conflictsWith`, as on the schedule list).
        const listed = schedule && recordingEngine.listScheduled().find(r => r.id === schedule.id);
        const answer = { ...recordingEngine.withImage(schedule), ...(listed ? { endsWith: listed.endsWith, stopsAt: listed.stopsAt } : {}) };
        // #329: a game already set to record answers 200 with that schedule and `alreadyScheduled: true` (nothing made).
        res.status(schedule.alreadyScheduled ? 200 : 201).json(listed && listed.conflictsWith ? { ...answer, conflictsWith: listed.conflictsWith } : answer);
    } catch (err) {
        // A sync writes its list in batches, so a channel can be missing for a moment: that is "try again", not "gone"
        if ((err as RouteError).code === 'channel_gone' && syncing(req.body)) return res.status(503).set('Retry-After', '10').json({ error: SYNCING });
        // #347 (C-M): refused, nothing made: `cancelling` (this airing's recording is still stopping) or `channel_gone`
        if ((err as RouteError).status === 409 && (err as RouteError).code) return res.status(409).json({ error: (err as Error).message, code: (err as RouteError).code, scheduleId: (err as RouteError).scheduleId });
        console.error('[Recordings] Schedule error:', err);
        res.status(500).json({ error: (err as Error).message });
    }
});

// In-progress recordings only. Polled by the UI to warn about stream
// contention, so it is deliberately cheap.
router.get('/active', (req, res) => {
    try {
        // R6: the artwork's address stays on the server (the other lists give /api/logo/<key>).
        res.json(recordingEngine.listActive().map(recordingEngine.withImage));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// List upcoming / in-progress scheduled recordings. `?include=recent` (0156) also
// lists schedules that ended up missed or failed in the last 7 days, each with
// its status and error - otherwise identical to the plain response, so an older
// Apple client decoding this route unchanged sees no difference.
router.get('/scheduled', async (req, res) => {
    try {
        const includeRecent = req.query.include === 'recent';
        res.json(recordingEngine.listScheduled({ includeRecent }));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// 1.18.0 (C-M, flag `recordingChooseChecked`; Codex fix checks): the choice with `{ beatenBy: [ids] }`, the winners
// the viewer was asked about. If they changed meanwhile nothing is chosen: 409 `{ error, code: "clashChanged",
// beatenBy }` (the current winners). Its own route, so an older server (which would ignore the body) answers 404 and
// chooses nothing; "not started or gone" here is 410 `gone`.
router.post('/scheduled/:id/choose/checked', async (req, res) => {
    try {
        const asked = req.body && Array.isArray(req.body.beatenBy) && req.body.beatenBy.every(Number.isInteger) ? req.body.beatenBy : null;
        if (!asked) return res.status(400).json({ error: 'beatenBy must be a list of schedule ids' });
        const chosen = await recordingEngine.chooseChecked(parseInt(req.params.id), asked);
        if (!chosen) return res.status(410).json({ error: 'No upcoming schedule with that id', code: 'gone' });
        if (chosen.changed) return res.status(409).json({ error: 'That clash has changed. Look at it again, then choose.', code: 'clashChanged', beatenBy: chosen.beatenBy });
        res.json(chosen);
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// #49 (0444, C-M): "Change recording": `{ preBufferMin?, postBufferMin? }` (whole minutes, 0-60 and 0-180, as a rule's).
// Not started: both; recording: only postBufferMin (409 for preBufferMin, and for a stop at or before now). 404 when
// unknown or finished, failed, cancelled or missed. Answers the row as GET /scheduled lists it.
router.put('/scheduled/:id', async (req, res) => {
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const pre = minutes(body.preBufferMin, 60);
        const post = minutes(body.postBufferMin, 180);
        if (pre === undefined || post === undefined) {
            return res.status(400).json({ error: 'preBufferMin (0-60) and postBufferMin (0-180) must be whole minutes' });
        }
        const result = recordingEngine.editScheduled(parseInt(req.params.id), { pre, post });
        if (result.error) return res.status(result.status).json({ error: result.error });
        res.json(result.row);
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// #329 (C-M; web, and Apple from 1.6.2): "Record on B instead": `{ sourceId, channelItemId, stableId?, channelName?,
// channelLogo?, programStart, programEnd }` as POST /schedule takes them; 1080: with `stableId` that channel wherever a sync
// has listed it since (409, nothing changed, when it is gone). The schedule (not started) moves, atomically, keeping its id, game and
// padding -> 200 the row as GET /scheduled lists it; 400 a bad target, 404 unknown, 409 recording or finished (nothing
// changes), or another schedule has that programme.
router.post('/scheduled/:id/move', async (req, res) => {
    try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const result = recordingEngine.moveScheduled(parseInt(req.params.id), { ...body, channelLogo: listedLogo(body.channelLogo) });
        if (result.error) return res.status(result.status).json({ error: result.error });
        // #625: on another listing: its end goes by the game that one is of
        const id = parseInt(req.params.id), linked = await linkFromGuide(id);
        res.json((linked && recordingEngine.listScheduled().find(s => s.id === id)) || result.row);
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Cancel (or stop, if currently recording) a scheduled recording. 0207: for a failed or
// missed one (the "Recent problems" list) this deletes it instead, with its failed
// recordings and their files, and answers { deleted: true }.
router.delete('/scheduled/:id', async (req, res) => {
    try {
        const result = await recordingEngine.cancelScheduled(parseInt(req.params.id), { byViewer: true });
        res.json(result);
    } catch (err) {
        res.status((err as RouteError).status === 404 ? 404 : 500).json({ error: (err as Error).message });
    }
});

/** The channel and airing a cancel was shown for, from its body; null when it does not say all of it. */
function expectedBooking(body: Record<string, unknown>): ExpectedBooking | null {
    const sourceId = Number(body.sourceId), programStart = Number(body.programStart), { channelItemId, stableId } = body;
    if (!Number.isInteger(sourceId) || !(programStart > 0) || typeof channelItemId !== 'string' || !channelItemId) return null;
    return { sourceId, channelItemId, stableId: typeof stableId === 'string' && stableId ? stableId : null, programStart };
}

// 1.18.0 (C-M "Cancel only", flag `recordingCancelOnly`; Codex R1, R2 and fix checks, high): a cancel (or stop) that
// never deletes. An app sends it after its Undo (and replays it later); one that has failed or been missed meanwhile
// answers 409 `{ error, code: "ended", status }` and nothing changes, where the DELETE above would remove it with its
// failed files. Its own route, so an older or rolled-back server answers 404 and changes nothing. Unknown: 410 `gone`.
// Optional conditions (additive): `notStarted` (true) and `expect` (the channel and airing the viewer saw). One that does
// not hold answers 409 `started` or `moved` and nothing changes.
router.post('/scheduled/:id/cancel', async (req, res) => {
    const { notStarted, expect } = req.body || {};
    if (notStarted !== undefined && typeof notStarted !== 'boolean') return res.status(400).json({ error: 'notStarted must be true or false' });
    const conditional = expect !== undefined && expect !== null;
    const booking = conditional ? expectedBooking(expect) : null;
    if (conditional && !booking) return res.status(400).json({ error: 'expect must have sourceId, channelItemId and programStart' });
    try {
        res.json(await recordingEngine.cancelScheduled(parseInt(req.params.id), { byViewer: true, cancelOnly: true, notStarted: notStarted === true, expect: booking }));
    } catch (err) {
        if ((err as RouteError).status === 409) return res.status(409).json({ error: (err as Error).message, code: (err as RouteError).code, status: (err as RouteError).scheduleStatus });
        if ((err as RouteError).status === 404) return res.status(410).json({ error: (err as Error).message, code: 'gone' });
        res.status(500).json({ error: (err as Error).message });
    }
});

// --- Recorded files -----------------------------------------------------

// List all recordings (completed / recording / failed)
router.get('/', (req, res) => {
    try {
        res.json(recordingEngine.listRecordings(req.user?.id));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// --- Resume position (0207), per login ------------------------------------
// req.user!.id is the login's user id for a browser token and for a paired device's token
// alike (a device token names the user who approved the pairing), so a TV and a phone on one
// login share a position.

const NOT_STARTED = { position_sec: 0, watched: false, updated_at: null };

router.get('/:id/position', (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        res.json(recordingsDb.getPosition(rec.id, req.user!.id) || NOT_STARTED);
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Last write wins. `watched` is worked out here unless the client forces it: finished means
// within the last 10 minutes or 5% of the recording, whichever is less (a 4 h film is done
// with 10 minutes left, a 30 min programme only inside the last 90 s).
// 1046 (`recordingWatchedFlag`): `{ watched }` alone, with no `position_sec`, sets only the flag and
// keeps the stored position (0 when there is none), in one statement: Watched / Unwatched never
// overwrites a newer position another device saved.
router.put('/:id/position', (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        const body = req.body || {};
        const { position_sec: position, watched: forced } = body;
        if (!('position_sec' in body) && typeof forced === 'boolean') {
            return res.json(recordingsDb.setWatched(rec.id, req.user!.id, forced));
        }
        if (typeof position !== 'number' || !Number.isFinite(position) || position < 0) {
            return res.status(400).json({ error: 'position_sec must be a number, 0 or more' });
        }
        if (forced !== undefined && typeof forced !== 'boolean') {
            return res.status(400).json({ error: 'watched must be true or false' });
        }
        const duration = Number(rec.duration_sec) || 0;
        const watched = forced !== undefined
            ? forced
            : duration > 0 && (duration - position) <= Math.min(600, 0.05 * duration);
        res.json(recordingsDb.setPosition(rec.id, req.user!.id, position, watched));
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Resolve how a client should play this recording. Native clients have no
// Matroska demuxer, so the plain answer for those is always the same shape
// live playback already uses: a URL, a container, and (here) a duration —
// which /:id/media.mp4 above then actually serves, remuxing on first
// request via recordingEngine.ensureNativePlayback. Kept as its own
// endpoint (rather than just handing out the media URL directly) so a
// client always has something to resolve against, the same as
// /api/playback/resolve for live channels, and so the remux — the only
// part of this with a real, if usually small, cost — is triggered
// explicitly rather than on a bare page load that never plays anything.
router.get('/:id/playback', async (req, res) => {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        if (rec.status !== 'completed') {
            return res.status(409).json({ error: 'Recording is not finished yet' });
        }

        if (req.query.async === '1') {
            // Polling flavour, for a client that cannot wait out a long remux (the Apple
            // client's requests time out after 35 s). Ready -> 200 as below; still working
            // -> 202 and ask again; failed -> 500 once, and asking again starts afresh.
            let status = await recordingEngine.pollNativePlayback(rec);
            if (status.state === 'idle') status = await recordingEngine.startNativePlaybackAndWait(rec);
            if (status.state === 'failed') {
                return res.status(500).json({
                    status: 'failed',
                    reason: status.reason,
                    ...(status.why ? { code: 'parts-only' } : {}), // #559: trying again can't help
                    error: status.why ?? 'The server could not prepare this recording for playback'
                });
            }
            if (status.state !== 'ready') {
                res.set('Retry-After', '3');
                return res.status(202).json({ status: 'preparing', retryAfterSec: 3 });
            }
        } else {
            // Resolving here as well as serving lazily in /media.mp4 means the
            // first real playback request doesn't also pay for the remux.
            await recordingEngine.ensureNativePlayback(rec);
        }

        // #514: ?audio=1 (the web) adds the file's sound tracks and the address with stereo sound, if it has one. The answer without it, and its speed, are as they were.
        const sound = req.query.audio === '1' ? await recordingEngine.playableSound(recordingsDb.getById(rec.id) || rec) : null;
        if (sound === 'reading') { // never answered without it: the web would play a Dolby recording silently
            res.set('Retry-After', '3');
            return res.status(202).json({ status: 'preparing', retryAfterSec: 3 });
        }
        console.log(`[Recordings] #${rec.id} is ready to play`); // #542: one line a play (a client polls until this answer), before any request for its file
        res.json({
            url: `/api/recordings/${rec.id}/media.mp4`,
            container: 'mp4',
            durationSec: rec.duration_sec || null,
            ...(sound ? { audioCodecs: sound.codecs } : {}),
            ...(sound?.stereo ? { stereoUrl: `/api/recordings/${rec.id}/stereo.mp4` } : {})
        });
        // #378: the scrubbing previews, made in the background so they are usually ready by the first scrub.
        thumbs.kick(rec);
    } catch (err) {
        if (isUnresponsive(err) && req.query.audio === '1') return res.status(503).json({ error: NOT_RESPONDING });
        console.error('[Recordings] Playback resolve error:', (err as Error).message);
        res.status(500).json({ error: (err as Error).message });
    }
});

// R3: how to watch a recording from the start while it is still being recorded. 200 with the
// master playlist's URL once the first piece of the watch copy exists; 202 while it is being
// made (ask again); 409 when this recording cannot be watched this way (not segmented, or
// finished: play it with /:id/playback).
router.get('/:id/watch', async (req, res) => {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        if (!segments.isWatchable(rec)) {
            return res.status(409).json({
                error: rec.status === 'completed' ? 'Recording is finished: play it instead' : 'This recording cannot be watched while it records',
                finished: rec.status === 'completed'
            });
        }
        await segments.ensureView(rec);
        const deadline = Date.now() + 4000;
        let view = segments.viewPlaylist(rec.work_dir!);
        while (view.segments === 0 && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 250));
            view = segments.viewPlaylist(rec.work_dir!);
        }
        if (view.segments === 0) {
            res.set('Retry-After', '2');
            return res.status(202).json({ status: 'preparing', retryAfterSec: 2 });
        }
        const info = (await segments.probeVideoInfo(rec)) || {} as Partial<NonNullable<Awaited<ReturnType<typeof segments.probeVideoInfo>>>>;
        res.json({
            url: `/api/recordings/${rec.id}/live/master.m3u8`,
            container: 'hls',
            recording: rec.segment_state === 'capturing',
            videoRange: info.videoRange || 'SDR',
            fps: info.fps || null,
            durationSec: Math.round(segments.recordedSeconds(rec.work_dir!))
        });
    } catch (err) {
        console.error('[Recordings] Watch error:', (err as Error).message);
        res.status(500).json({ error: 'Could not start watching this recording' });
    }
});

// Commercial breaks found in a recording, for a player to skip.
router.get('/:id/markers', (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        res.json({
            status: rec.ad_detect_status || null,
            error: rec.ad_detect_error || null,
            markers: recordingsDb.getMarkers(rec.id).map(m => ({
                id: m.id,
                startMs: m.start_ms,
                endMs: m.end_ms,
                type: m.type,
                source: m.source
            }))
        });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// #378: sprite sheets for the scrubbing preview of a finished recording. 202 while they are made (a request starts
// it), 200 with the manifest once ready; 503 (Retry-After 10) when the share does not answer or a run cannot start now
// (a capture runs, or stopped runs have not ended); never a path or ffmpeg's text. A sheet's URL names its generation:
// a URL is only ever one generation's bytes, and a new generation has new URLs.
const THUMBS_FAILED = 'The server could not make previews for this recording';
const THUMBS_BUSY = 'The server cannot make previews right now. Try again shortly.';
router.get('/:id/thumbnails', async (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        if (rec.status !== 'completed') return res.status(409).json({ status: 'unavailable', error: 'Recording is not finished yet' });
        const s = await thumbs.status(rec);
        if (s.state === 'ready') {
            const m = s.manifest;
            thumbs.touch(rec.id);
            return res.json({
                status: 'ready', intervalSec: m.intervalSec, width: m.width, height: m.height, columns: m.columns, rows: m.rows,
                count: m.count, sheets: Array.from({ length: m.sheets }, (_, n) => `/api/recordings/${rec.id}/thumbnails/${m.gen}/${n}.jpg`)
            });
        }
        if (s.state === 'failed') return res.status(500).json({ status: 'failed', error: THUMBS_FAILED });
        if (s.state === 'idle') {
            if (thumbs.refusal()) { res.set('Retry-After', '10'); return res.status(503).json({ status: 'busy', error: THUMBS_BUSY }); }
            thumbs.ensure(rec.id);
        } else thumbs.ensure(rec.id); // preparing: the client asks for it, so a queued playback run becomes an asked-for one
        res.set('Retry-After', '5');
        res.status(202).json({ status: 'preparing', retryAfterSec: 5 });
    } catch (err) {
        if (isUnresponsive(err)) { res.set('Retry-After', '10'); return res.status(503).json({ error: NOT_RESPONDING }); }
        if ((err as RouteError).busy) { res.set('Retry-After', '10'); return res.status(503).json({ status: 'busy', error: THUMBS_BUSY }); }
        console.warn(`[Thumbs] #${parseInt(req.params.id)}: status error (${(err as RouteError).code || 'error'})`);
        res.status(500).json({ status: 'failed', error: THUMBS_FAILED });
    }
});

// Only a sheet that was opened is answered with the day-long cache header; every other answer is no-store, so a
// sheet removed or replaced mid-request is asked for again, never remembered as missing.
router.get('/:id/thumbnails/:gen/:n.jpg', async (req, res) => {
    const missing = () => res.set('Cache-Control', 'no-store').status(404).json({ error: 'No such preview sheet' });
    let handle: fsp.FileHandle | null = null;
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        const n = /^\d+$/.test(req.params.n) ? Number(req.params.n) : -1;
        if (!rec || rec.status !== 'completed' || n < 0 || !thumbs.GEN.test(req.params.gen)) return missing();
        const s = await thumbs.status(rec);
        const file = s.state === 'ready' ? thumbs.sheetPath(rec.id, s.manifest, req.params.gen, n) : null;
        if (!file) return missing();
        try { handle = await fsp.open(file, 'r'); } catch (e) { return missing(); }
        const { size } = await handle.stat();
        res.set({ 'Cache-Control': 'private, max-age=86400', 'Content-Type': 'image/jpeg', 'Content-Length': String(size) });
        const body = handle.createReadStream();
        handle = null; // the stream closes it
        await pipeline(body, res);
    } catch (err) {
        if (handle) handle.close().catch(() => {});
        if (res.headersSent) { res.destroy(); return; }
        res.set('Cache-Control', 'no-store');
        if (isUnresponsive(err)) { res.set('Retry-After', '10'); return res.status(503).json({ error: NOT_RESPONDING }); }
        if ((err as RouteError).busy) { res.set('Retry-After', '10'); return res.status(503).json({ status: 'busy', error: THUMBS_BUSY }); }
        res.status(500).json({ error: 'Could not read this preview sheet' });
    }
});

// Detect (or re-detect) commercial breaks now.
router.post('/:id/detect-ads', async (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        if (rec.status !== 'completed') {
            return res.status(400).json({ error: 'Only completed recordings can be analysed' });
        }
        if (rec.ad_detect_status === 'running') {
            return res.status(409).json({ error: 'Already analysing' });
        }

        askForBreaks(rec.id).catch(err =>
            console.error('[Recordings] Break detection error:', err.message));

        res.json({ success: true, queued: true });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// --- Recording rules (R5) ------------------------------------------------
// Any signed-in user, as scheduling is. A rule makes ordinary schedules (rule_id on the row).

router.get('/rules', (req, res) => {
    try {
        res.json(rules.list());
    } catch (err) {
        console.error('[Rules] list failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not list the recording rules' });
    }
});

router.post('/rules', async (req, res) => {
    try {
        const body = req.body || {};
        // 1.4.3 item 19: a game the catalogue does not hold yet is looked for in the asking account's followed teams'
        // ESPN schedules (the ones its Sport banners show), so Record works on a banner game weeks ahead
        const gameId = rules.gameIdOf(body);
        let scheduled: ScheduleGame | null = null;
        if (gameId && !sportsDashboard.store().game(gameId)) {
            try { scheduled = await sportFrontBanners.scheduleGame({ userId: req.user?.id ?? null, gameId }); }
            catch (err) {
                // Codex round 2 on 1.4.3 (medium): the schedules did not all answer in time: no rule, and try again (the
                // reads carry on and fill the cache)
                if ((err as RouteError).code === 'SCHEDULE_PENDING') {
                    return res.status(503).set('Retry-After', '5').json({ error: 'The team schedules are still loading. Try again in a moment.' });
                }
                console.warn('[Rules] team schedule unreadable:', (err as Error).message); scheduled = null;
            }
        }
        const result = rules.create(body, req.user?.id ?? null, { scheduled });
        if (result.error && body.stableId && syncing(body)) return res.status(503).set('Retry-After', '10').json({ error: SYNCING });
        if (result.error) return res.status(400).json({ error: result.error });
        // Acted on at once, so the answer can say what it scheduled.
        const made = await rules.evaluate({ fresh: true }); // 1.6.1 A7: one that reads this rule
        res.status(result.existing ? 200 : 201).json({
            ...rules.get(result.rule!.id),
            scheduled: made.filter(m => m.ruleId === result.rule!.id).length
        });
    } catch (err) {
        console.error('[Rules] create failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not add the recording rule' });
    }
});

router.put('/rules/:ruleId', async (req, res) => {
    try {
        const result = rules.update(parseInt(req.params.ruleId, 10), req.body || {});
        if (!result) return res.status(404).json({ error: 'Rule not found' });
        if (result.error) return res.status(400).json({ error: result.error });
        if (result.rule!.enabled) await rules.evaluate({ fresh: true }); // 1.6.1 A7
        res.json(rules.get(result.rule!.id));
    } catch (err) {
        console.error('[Rules] update failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not change the recording rule' });
    }
});

router.delete('/rules/:ruleId', (req, res) => {
    try {
        const result = rules.remove(parseInt(req.params.ruleId, 10));
        if (!result) return res.status(404).json({ error: 'Rule not found' });
        rules.evaluate({ fresh: true }).catch(err => console.error('[Rules] after a delete:', (err as Error).message)); // what the others want of its games, now
        res.json({ success: true, cancelled: result.cancelled });
    } catch (err) {
        console.error('[Rules] delete failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not delete the recording rule' });
    }
});

// Delete a recording (stops it first if still in progress) and its file. `unlessRecording=true` (#572, C-M): one that is
// in progress is left as it is and the answer is 409 `{ error, code: "recording" }`. Any value but "false" says so: a misspelt one deletes nothing.
router.delete('/:id', async (req, res) => {
    try {
        await recordingEngine.deleteRecording(parseInt(req.params.id), { unlessRecording: ![undefined, 'false'].includes(req.query.unlessRecording as string | undefined) });
        res.json({ success: true });
    } catch (err) {
        const { status, code } = err as RouteError;
        res.status(status === 404 || status === 409 ? status : 500).json({ error: (err as Error).message, ...(status === 409 ? { code } : {}) });
    }
});

export default router;
// Tests only: the header parsers, with a clock of the test's own.
export const _test = { httpDate, entityTags, sendChecked };
