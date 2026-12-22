import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import crypto from 'node:crypto';
import express from 'express';
import { requireAuth } from '../auth.mts';
import * as recordingEngine from '../services/recordingEngine.mts';
import * as thumbs from '../services/recordingThumbs.mts'; // #378: scrubbing previews
import { recordings as recordingsDb } from '../db/recordingsDb.mts';
import * as segments from '../services/recordingSegments.mts';
import * as shareFs from '../services/shareFs.mts';
import * as recordingReader from '../services/recordingReader.mts';
import logoCache from '../services/logoCache.js';
import transcodeSession from '../services/transcodeSession.js';
import transcode from './transcode.js';
import { sameVersion } from '../services/shareFsWorker.mts';
import syncService from '../services/syncService.js';
import * as db from '../db.mts';
import * as rules from '../services/recordingRules.mts';
import { minutes } from '../services/recordingRules.mts';
import sportsDashboard from '../services/sportsDashboard.js';
import sportFrontBanners from '../services/sportFrontBanners.js';
import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';
import type { RecordingRow, ScheduledRow } from '../db/recordingsDb.mts';
import type { ScheduleGame } from '../services/recordingRules.mts';

/** What the errors this router answers carry (shareFs, recordingEngine and recordingThumbs set them). */
type RouteError = Error & { code?: string; status?: number; scheduleId?: number; scheduleStatus?: string; busy?: boolean };
/** An HTTP-date's fields in one order: weekday, year, month, day, hour, minute, second. */
type DateParts = [string, string, string, string, string, string, string];

const { listedLogo } = logoCache;
const { buildMasterPlaylist } = transcodeSession;
const { withStreamToken } = transcode as unknown as { withStreamToken(playlist: string, token: unknown): string };
const router = express.Router();

// NOTE: /:id/stream, /:id/media.mp4 and /:id/download are deliberately
// registered BEFORE the requireAuth middleware. requireAuth reads only a
// Bearer header (server/auth.js), and a <video src> / <a href> / AVURLAsset
// request cannot send that header, so these would always 401. The existing
// live-stream routes (/api/proxy, /api/transcode, /api/remux) are the same
// way; /api/recordings is wrapped in the same streamAuth middleware they use
// (see server/index.js), which accepts the token as ?token= instead and is
// always enforced (R01), so these are never open.

// #289: a file on the recordings share is checked through shareFs (a helper with a deadline), never on the event loop or
// libuv's pool: a share that does not answer is a 503, not a request that hangs.
const NOT_RESPONDING = 'The recordings folder is not responding';
const isUnresponsive = (err: unknown): boolean => Boolean(err && (err as RouteError).code === 'SHARE_UNRESPONSIVE');
// #374: the file was replaced between the look that made the answer's ETag and the read: nothing was sent; ask again.
const changedWhileRead = (err: unknown, res: Response): unknown => Boolean(err && (err as RouteError).code === 'FILE_CHANGED' && !res.headersSent
    && res.status(503).set('Retry-After', '1').json({ error: 'The recording changed while it was read. Try again.' }));
// #374 (Codex round 9): a recording moved (appdata to the share) between reading its row and opening its file: its old
// file is gone, but the recording is not. A 503 the client retries (it then gets the new file), never a 404 or 500.
const moved = (rec: RecordingRow): boolean => { const now = recordingsDb.getById(rec.id); return Boolean(now && now.file_path && now.file_path !== rec.file_path); };
const answerMoved = (res: Response) => res.status(503).set('Retry-After', '1').json({ error: 'The recording moved while it was read. Try again.' });
/** Is there a file at `p`? Rejects with SHARE_UNRESPONSIVE when the share does not answer. */
async function fileThere(p: string): Promise<boolean> { return Boolean(await segments.ioFor(p).stat(p)); }

// Pipe a file to the response, closing the file whatever happens. A player that
// seeks abandons its range request part-way, which is ordinary and not logged;
// anything else (a read error on the share) goes to the caller's error path.
async function sendFileRange(stream: Readable, res: Response): Promise<void> {
    try {
        await pipeline(stream, res);
    } catch (err) {
        if ((err as RouteError).code === 'ERR_STREAM_PREMATURE_CLOSE' || res.destroyed) return;
        throw err;
    }
}

/**
 * #318: bytes `start`..`end` of a recording to the response (its status and headers set). On the share they are read
 * by a child process (recordingReader), so a share that hangs mid-stream holds none of libuv's pool threads; in
 * appdata, which never hangs, as before. A HEAD request (or an empty file) gets the headers alone, as it always did.
 */
async function sendBytes(req: Request, res: Response, filePath: string, start: number, end: number, identity: string | null = null): Promise<unknown> {
    if (req.method === 'HEAD' || end < start) return res.end();
    if (segments.ioFor(filePath) !== shareFs.local) {
        try {
            return await recordingReader.pipeRange(filePath, start, end, res, identity);
        } catch (err) { // nothing sent: the caller answers 503 or 500, without this file's headers
            for (const name of ['Content-Disposition', 'Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Cache-Control',
                'Last-Modified', 'ETag']) res.removeHeader(name);
            throw err;
        }
    }
    if (!identity) return sendFileRange(fs.createReadStream(filePath, { start, end }), res);
    // #374: the bytes come from the file the ETag named: opened, checked, then read from that very handle. Gone since the
    // look (moved to the share: Codex round 8) counts as changed too: a 503, without this file's headers, to ask again.
    let handle: fsp.FileHandle | null = null;
    try {
        handle = await fsp.open(filePath, 'r');
        if (!sameVersion(await handle.stat({ bigint: true }), identity)) {
            throw Object.assign(new Error('Recording file changed while it was read'), { code: 'FILE_CHANGED' });
        }
    } catch (err) {
        if (handle) await handle.close().catch(() => {});
        if ((err as RouteError).code === 'ENOENT') { (err as RouteError).code = 'FILE_CHANGED'; }
        for (const name of ['Content-Disposition', 'Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Cache-Control',
            'Last-Modified', 'ETag']) res.removeHeader(name);
        throw err;
    }
    // Codex sign-off of the #374 fixes: the file is checked again once every byte is read, and the last chunk goes only
    // if it is still that file, whole (D-83: nothing writes a finished recording in place; this catches one that grew or
    // shrank). A move meanwhile counts as a change too (its change time; Codex sign-off of round 10): the answer is cut.
    // Nothing sent yet (the range was one chunk): FILE_CHANGED goes to the caller, which answers 503.
    try {
        await sendChecked(handle.createReadStream({ start, end, autoClose: false }), res,
            async () => sameVersion(await handle.stat({ bigint: true }), identity));
    } catch (err) {
        for (const name of ['Content-Disposition', 'Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Cache-Control',
            'Last-Modified', 'ETag']) res.removeHeader(name);
        throw err;
    } finally {
        await handle.close().catch(() => {});
    }
}

/** The response is ready for more, or it closed. */
const drainedOrClosed = (res: Response): Promise<void> => new Promise((resolve) => {
    if (res.destroyed || res.closed) return resolve(); // already gone: no drain or close is coming
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.on('drain', done);
    res.on('close', done);
});

/**
 * `stream` to `res` one chunk behind; the last goes only once `stillSame()` says the file was not changed meanwhile. A
 * change (or a read error) once bytes are out cuts the response; before any are, it rejects, with the response untouched.
 */
async function sendChecked(stream: Readable, res: Response, stillSame: () => Promise<boolean>): Promise<void> {
    let held: Buffer | null = null, sentAny = false;
    try {
        for await (const chunk of stream) {
            if (res.destroyed || res.closed) return; // the client went (before or between writes): the caller closes the file
            if (held) {
                sentAny = true;
                if (!res.write(held)) await drainedOrClosed(res);
                if (res.destroyed) return; // the client went (a seek): ordinary
            }
            held = chunk;
        }
        if (!(await stillSame())) throw Object.assign(new Error('Recording file changed while it was read'), { code: 'FILE_CHANGED' });
        if (res.destroyed) return;
        res.end(held || undefined);
    } catch (err) {
        stream.destroy();
        if (res.destroyed) return;
        if (sentAny || res.headersSent) { res.destroy(); return; }
        throw err;
    }
}

// #374: the validators of the file serveWithRangeSupport answers with, and the request's conditions on them (RFC 9110).
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HTTP_DATES: [RegExp, (m: RegExpExecArray) => DateParts][] = [
    // IMF-fixdate: Sun, 06 Nov 1994 08:49:37 GMT
    [/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/, (m) => [m[1]!, m[4]!, m[3]!, m[2]!, m[5]!, m[6]!, m[7]!]],
    // RFC 850: Sunday, 06-Nov-94 08:49:37 GMT (a two-digit year)
    [/^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/, (m) => [m[1]!.slice(0, 3), m[4]!, m[3]!, m[2]!, m[5]!, m[6]!, m[7]!]],
    // asctime: Sun Nov  6 08:49:37 1994
    [/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/, (m) => [m[1]!, m[7]!, m[2]!, m[3]!.trim(), m[4]!, m[5]!, m[6]!]]
];
/**
 * An HTTP-date (any of RFC 9110 5.6.7's three forms, a real calendar time on the weekday it names) in ms, else NaN:
 * anything else is ignored. A two-digit year is the one in `now`'s century, or the century before when that would be
 * more than 50 years ahead of `now` (RFC 9110 5.6.7).
 */
function httpDate(value: unknown, now = Date.now()): number {
    if (typeof value !== 'string') return NaN;
    for (const [pattern, parts] of HTTP_DATES) {
        const m = pattern.exec(value.trim());
        if (!m) continue;
        const [weekday, year, mon, day, hour, min, sec] = parts(m);
        const month = MONTHS.indexOf(mon);
        let [y, d, h, mi, se] = [year, day, hour, min, sec].map(Number) as [number, number, number, number, number];
        if (month < 0 || h > 23 || mi > 59 || se > 60) return NaN;
        const at = (fullYear: number): Date => { const t = new Date(Date.UTC(2000, month, d, h, mi, Math.min(se, 59))); t.setUTCFullYear(fullYear); return t; };
        if (year.length === 2) {
            const nowDate = new Date(now);
            const limit = new Date(nowDate); limit.setUTCFullYear(nowDate.getUTCFullYear() + 50);
            y += nowDate.getUTCFullYear() - (nowDate.getUTCFullYear() % 100);
            if (at(y) > limit) y -= 100;
        }
        const back = at(y);
        if (back.getUTCFullYear() !== y || back.getUTCMonth() !== month || back.getUTCDate() !== d) return NaN; // no 31 Feb
        return DAYS[back.getUTCDay()] === weekday ? back.getTime() : NaN; // a weekday that is not that date's: not a date
    }
    return NaN;
}
/**
 * An If-Match/If-None-Match value: '*' alone, or a list of entity-tags (a comma inside a quoted tag is part of it; empty
 * members, up to a few dozen, are skipped as RFC 9110 5.6.1.2 asks). null when the value is neither (it then matches nothing).
 */
function entityTags(value: string): '*' | string[] | null {
    const text = String(value).trim();
    if (text === '*') return '*';
    const tags = [];
    const empty = /[\s,]*/y, item = /((?:W\/)?"[\x21\x23-\x7e\x80-\xff]*")\s*(?:,|$)/y;
    let empties = 0;
    while (true) {
        empty.lastIndex = item.lastIndex;
        const skipped = empty.exec(text)![0];
        empties += (skipped.match(/,/g) || []).length;
        item.lastIndex = empty.lastIndex;
        if (item.lastIndex >= text.length || empties > 32) break;
        const m = item.exec(text);
        if (!m) return null;
        tags.push(m[1]!);
    }
    return item.lastIndex >= text.length && empties <= 32 && tags.length ? tags : null;
}
/** A strong ETag from the file's identity (device, inode, size, times in ns): another file never shares it. */
const strongEtag = (identity: string): string => `"${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 32)}"`;
/**
 * RFC 9110 13.2.2's order: If-Match (strong comparison) or else If-Unmodified-Since, then If-None-Match (weak) or else
 * If-Modified-Since (GET and HEAD). 412, 304 or null (go on). Dates that are not an HTTP-date are ignored.
 */
function preconditionStatus(req: Request, etag: string, lastModifiedMs: number): number | null {
    const h = req.headers;
    const opaque = (t: string): string => t.replace(/^W\//, '');
    if (h['if-match'] !== undefined) {
        const tags = entityTags(h['if-match']);
        if (tags !== '*' && !(tags || []).some(t => !t.startsWith('W/') && t === etag)) return 412;
    } else if (!Number.isNaN(httpDate(h['if-unmodified-since'])) && lastModifiedMs > httpDate(h['if-unmodified-since'])) {
        return 412;
    }
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    if (h['if-none-match'] !== undefined) {
        const tags = entityTags(h['if-none-match']);
        if (tags === '*' || (tags || []).some(t => opaque(t) === opaque(etag))) return readOnly ? 304 : 412;
    } else if (readOnly && !Number.isNaN(httpDate(h['if-modified-since'])) && lastModifiedMs <= httpDate(h['if-modified-since'])) {
        return 304;
    }
    return null;
}

// Serve a local file with HTTP Range support, for seeking. Shared by
// /:id/stream (the original .mkv) and /:id/media.mp4 (the native-playback
// remux) — the byte-range mechanics are identical, only the content type
// and which file differ. Async to avoid blocking the event loop on slow
// network shares (SMB); callers must await it.
async function serveWithRangeSupport(req: Request, res: Response, filePath: string, contentType: string, { finished = true, movedAway = () => false }: { finished?: boolean; movedAway?: () => boolean } = {}): Promise<unknown> {
    // #289: bounded for a file on the share. #374: which file it is (device, inode, size, times), not only its size: the
    // validators below come from it, and the bytes are read only from that very file (sendBytes).
    // D-83: a finished recording is never written in place (every writer makes a new file and renames it into place); its
    // file is made read-only here too (best effort), so nothing else can change the bytes a strong ETag names.
    if (finished) await segments.ioFor(filePath).protect(filePath).catch((err) => { if (isUnresponsive(err)) throw err; });
    // Codex round 10: with the change time, so a write through a handle opened before the file was made read-only, with
    // its modification time put back, is another version too.
    const identity = await segments.ioFor(filePath).version(filePath);
    if (!identity) return movedAway() ? answerMoved(res) : res.status(404).json({ error: 'Recording file not found' });
    const [, , size, mtimeNs] = identity.split(':');
    const fileSize = Number(size);
    // Validators, so a client can resume an interrupted download (iPad offline downloads: URLSession keeps resume data
    // only when the answer has an ETag or Last-Modified, and resumes with If-Range).
    const lastModifiedMs = Math.floor(Number(BigInt(mtimeNs!) / 1000000n) / 1000) * 1000; // HTTP dates are whole seconds
    // A file still being written gets a weak ETag: no If-Range ever matches it, so a resume gets the whole file.
    // A file moved to the share (the share was down when it was finished) is another file with another ETag: a download
    // that started before the move starts again from the beginning, never joins two files.
    const strong = strongEtag(identity);
    const etag = finished ? strong : `W/${strong}`;
    res.set({ ETag: etag, 'Last-Modified': new Date(lastModifiedMs).toUTCString() });
    const condition = preconditionStatus(req, etag, lastModifiedMs);
    if (condition) return res.status(condition).end();
    // RFC 9110 13.1.5: a range only while If-Range names this very file by its strong ETag. A date (a weak validator:
    // two files can share a second) or a tag that no longer matches gets the whole file (200), never a range of another.
    const ifRange = req.headers['if-range'];
    const range = ifRange === undefined || (finished && (ifRange as string).trim() === etag) ? req.headers.range : undefined;

    if (range) {
        // One range (a player never asks for several; only the first is served).
        // 0138: RFC 9110 forms the old parser refused with a 416: a suffix range
        // ("bytes=-500", the last 500 bytes) and a last byte past the end of the
        // file, which means "to the end".
        const parts = range.replace(/bytes=/, '').split(',')[0]!.trim().split('-');
        let start, end;
        if (parts[0] === '' && parts[1]) {
            const suffix = parseInt(parts[1], 10);
            start = Math.max(0, fileSize - suffix);
            end = fileSize - 1;
            if (isNaN(suffix) || suffix <= 0) start = NaN;
        } else {
            start = parseInt(parts[0]!, 10);
            end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : fileSize - 1;
        }

        if (isNaN(start) || isNaN(end) || start > end || start >= fileSize) {
            res.set('Content-Range', `bytes */${fileSize}`);
            return res.status(416).end();
        }

        res.status(206);
        res.set({
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType
        });
        await sendBytes(req, res, filePath, start, end, identity);
    } else {
        res.set({
            'Content-Length': fileSize,
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes'
        });
        await sendBytes(req, res, filePath, 0, fileSize - 1, identity);
    }
}

/**
 * #318: a download as res.download (send) answered it, with the bytes through sendBytes: Content-Disposition, Content-Type
 * by the extension, Accept-Ranges, Cache-Control, Last-Modified and a weak ETag of size and time; 304 for a conditional
 * GET that is fresh; one range (several that overlap are combined; otherwise the whole file), honouring If-Range. Its
 * stat is the bounded first check (#289). Two error answers send gave through the app's error handler (a 500) are now
 * their own: 416 for a range past the end (with Content-Range, as /stream), 412 for a failed If-Match/If-Unmodified-Since.
 */
async function serveDownload(req: Request, res: Response, filePath: string, downloadName: string): Promise<unknown> {
    const stat = await segments.ioFor(filePath).stat(filePath);
    if (!stat) return res.status(404).json({ error: 'Recording file not found' });
    const size = stat.size;
    const mtime = new Date(Math.round(stat.mtimeMs)); // as fs.Stats makes its mtime
    const etag = `W/"${size.toString(16)}-${mtime.getTime().toString(16)}"`;
    const lastModified = mtime.toUTCString();
    res.attachment(downloadName);
    res.set({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=0', 'Last-Modified': lastModified, ETag: etag });
    const h = req.headers;
    const date = (v: string | undefined): number => (v ? Date.parse(v) : NaN);
    if (h['if-match'] || h['if-unmodified-since'] || h['if-none-match'] || h['if-modified-since']) {
        const tokens = (v: unknown): string[] => String(v).split(',').map(t => t.trim()).filter(Boolean);
        const failed = h['if-match']
            ? h['if-match'] !== '*' && tokens(h['if-match']).every(m => m !== etag && m !== `W/${etag}` && `W/${m}` !== etag)
            : !isNaN(date(h['if-unmodified-since'])) && date(lastModified) > date(h['if-unmodified-since']);
        if (failed) return res.status(412).end();
        if (req.fresh) return res.status(304).end();
    }
    let start = 0, end = size - 1;
    if (h.range && /^ *bytes=/.test(h.range)) {
        let ranges = req.range(size, { combine: true })!;
        const ifRange = h['if-range'];
        if (ifRange && !(ifRange.includes('"') ? ifRange.includes(etag) : date(lastModified) <= date(ifRange as string))) ranges = -2;
        if (ranges === -1) {
            res.set('Content-Range', `bytes */${size}`);
            return res.status(416).end();
        }
        if (ranges !== -2 && ranges.length === 1) {
            ({ start, end } = ranges[0]!);
            res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`);
        }
    }
    res.set('Content-Length', String(end - start + 1));
    await sendBytes(req, res, filePath, start, end);
}

// Stream a recording for playback, with HTTP Range support for seeking
router.get('/:id/stream', async (req, res) => {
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
router.get('/:id/media.mp4', async (req, res) => {
    thumbs.foreground(); // #378: a completion preview run gives way at once (never waited for)
    let rec: RecordingRow | null | undefined = null;
    try {
        rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        if (rec.status !== 'completed') {
            return res.status(409).json({ error: 'Recording is not finished yet' });
        }

        const filePath = await recordingEngine.ensureNativePlayback(rec);
        await serveWithRangeSupport(req, res, filePath, 'video/mp4', { movedAway: () => moved(rec!) });
    } catch (err) {
        if (isUnresponsive(err)) return res.status(503).json({ error: NOT_RESPONDING });
        if (changedWhileRead(err, res)) return;
        if (rec && !res.headersSent && moved(rec)) return answerMoved(res);
        // A file the share does not have is a 404, as for /stream and /download (not a server error).
        if ((err as Error).message === 'Recording file is missing' && !res.headersSent) return res.status(404).json({ error: (err as Error).message });
        console.error('[Recordings] Native media error:', (err as Error).message);
        if (!res.headersSent) res.status(500).json({ error: (err as Error).message });
    }
});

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
router.get('/:id/download', async (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec || !rec.file_path) {
            return res.status(404).json({ error: 'Recording file not found' });
        }
        const downloadName = `${rec.title || 'recording'}${path.extname(rec.file_path)}`;
        await serveDownload(req, res, rec.file_path, downloadName);
    } catch (err) {
        if (res.headersSent) return;
        if (isUnresponsive(err)) return res.status(503).json({ error: NOT_RESPONDING });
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

        const schedule = await recordingEngine.scheduleFromProgram({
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

        // #12 (D-28): a clash is said when scheduling (additive `conflictsWith`, as on the schedule list).
        const settings = await db.settings.get();
        const listed = schedule && recordingEngine.listScheduled({ settings }).find(r => r.id === schedule.id);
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
        const settings = await db.settings.get();
        res.json(recordingEngine.listScheduled({ includeRecent, settings }));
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
        const settings = await db.settings.get();
        const chosen = recordingEngine.chooseScheduled(parseInt(req.params.id), settings, { expectBeatenBy: asked });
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
        const settings = await db.settings.get();
        const result = recordingEngine.editScheduled(parseInt(req.params.id), { pre, post }, { settings });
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
        const settings = await db.settings.get();
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const result = recordingEngine.moveScheduled(parseInt(req.params.id), { ...body, channelLogo: listedLogo(body.channelLogo) }, { settings });
        if (result.error) return res.status(result.status).json({ error: result.error });
        res.json(result.row);
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Cancel (or stop, if currently recording) a scheduled recording. 0207: for a failed or
// missed one (the "Recent problems" list) this deletes it instead, with its failed
// recordings and their files, and answers { deleted: true }.
router.delete('/scheduled/:id', async (req, res) => {
    try {
        const result = await recordingEngine.cancelScheduled(parseInt(req.params.id));
        res.json(result);
    } catch (err) {
        res.status((err as RouteError).status === 404 ? 404 : 500).json({ error: (err as Error).message });
    }
});

// 1.18.0 (C-M "Cancel only", flag `recordingCancelOnly`; Codex R1, R2 and fix checks, high): a cancel (or stop) that
// never deletes. An app sends it after its Undo (and replays it later); one that has failed or been missed meanwhile
// answers 409 `{ error, code: "ended", status }` and nothing changes, where the DELETE above would remove it with its
// failed files. Its own route, so an older or rolled-back server answers 404 and changes nothing. Unknown: 410 `gone`.
router.post('/scheduled/:id/cancel', async (req, res) => {
    try {
        res.json(await recordingEngine.cancelScheduled(parseInt(req.params.id), { cancelOnly: true }));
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
                    error: 'The server could not prepare this recording for playback'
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

        res.json({
            url: `/api/recordings/${rec.id}/media.mp4`,
            container: 'mp4',
            durationSec: rec.duration_sec || null
        });
        // #378: the scrubbing previews, made in the background so they are usually ready by the first scrub.
        thumbs.kick(rec);
    } catch (err) {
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

        recordingsDb.setAdDetectStatus(rec.id, 'pending', null);
        recordingEngine.processAdDetectionQueue({ manual: true }).catch(err =>
            console.error('[Recordings] Break detection error:', err.message));

        res.json({ success: true, queued: true });
    } catch (err) {
        res.status(500).json({ error: (err as Error).message });
    }
});

// Queue a completed recording for compression, or run it now.
// Automatic compression only marks recordings finished after the feature was
// enabled, so anything already on disk needs an explicit nudge.
router.post('/:id/compress', async (req, res) => {
    try {
        const rec = recordingsDb.getById(parseInt(req.params.id));
        if (!rec) return res.status(404).json({ error: 'Recording not found' });
        if (rec.status !== 'completed') {
            return res.status(400).json({ error: 'Only completed recordings can be compressed' });
        }
        if (rec.compress_status === 'running') {
            return res.status(409).json({ error: 'Already compressing' });
        }

        recordingsDb.setCompressStatus(rec.id, 'pending', { error: null });
        // Kick the queue rather than waiting up to 15s for the next tick.
        recordingEngine.processCompressionQueue().catch(err =>
            console.error('[Recordings] Compression error:', err.message));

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
        res.json({ success: true, cancelled: result.cancelled });
    } catch (err) {
        console.error('[Rules] delete failed:', (err as Error).message);
        res.status(500).json({ error: 'Could not delete the recording rule' });
    }
});

// Delete a recording (stops it first if still in progress) and its file
router.delete('/:id', async (req, res) => {
    try {
        await recordingEngine.deleteRecording(parseInt(req.params.id));
        res.json({ success: true });
    } catch (err) {
        res.status((err as RouteError).status === 404 ? 404 : 500).json({ error: (err as Error).message });
    }
});

export default router;
// Tests only: the header parsers, with a clock of the test's own.
export const _test = { httpDate, entityTags, sendChecked };
