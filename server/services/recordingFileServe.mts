/**
 * A recording's file as an HTTP answer: byte ranges, validators (ETag, Last-Modified) and conditional requests, and the
 * bytes sent only from the very file those validators name. The recordings routes choose the file; this sends it.
 */
import fs, { promises as fsp } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import crypto from 'node:crypto';
import * as segments from './recordingSegments.mts';
import * as shareFs from './shareFs.mts';
import * as recordingReader from './recordingReader.mts';
import { cutting, fileFound } from './recordingSendLog.mts';
import { fileSound } from './recordingMedia.mts';
import { sameVersion } from './shareFsWorker.mts';
import type { Request, Response } from 'express';
import type { Readable } from 'node:stream';

/** What the errors raised here carry (shareFs and recordingReader set it too). */
type RouteError = Error & { code?: string };
/** An HTTP-date's fields in one order: weekday, year, month, day, hour, minute, second. */
type DateParts = [string, string, string, string, string, string, string];

/** Other bytes sent in place of the file's at `at` (a whole-file offset), the same number of them. */
interface Edit { at: number; bytes: Buffer }
/** The chunks of a read that began at `start`, with `edits` put in wherever they fall, also across two chunks. */
function editor(edits: Edit[], start: number): (chunk: Buffer) => Buffer {
    let at = start;
    return (chunk) => {
        for (const e of edits) {
            const from = Math.max(e.at, at), to = Math.min(e.at + e.bytes.length, at + chunk.length);
            if (from < to) e.bytes.copy(chunk, from - at, from - e.at, to - e.at);
        }
        at += chunk.length;
        return chunk;
    };
}

const isUnresponsive = (err: unknown): boolean => Boolean(err && (err as RouteError).code === 'SHARE_UNRESPONSIVE');
const answerMoved = (res: Response) => res.status(503).set('Retry-After', '1').json({ error: 'The recording moved while it was read. Try again.' });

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
async function sendBytes(req: Request, res: Response, filePath: string, start: number, end: number, identity: string | null = null, edits: Edit[] = []): Promise<unknown> {
    if (req.method === 'HEAD' || end < start) return res.end();
    if (segments.ioFor(filePath) !== shareFs.local) {
        try {
            return await recordingReader.pipeRange(filePath, start, end, res, identity, edits.length ? editor(edits, start) : null);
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
            async () => sameVersion(await handle.stat({ bigint: true }), identity), edits.length ? editor(edits, start) : null);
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
async function sendChecked(stream: Readable, res: Response, stillSame: () => Promise<boolean>, edit: ((chunk: Buffer) => Buffer) | null = null): Promise<void> {
    let held: Buffer | null = null, sentAny = false;
    try {
        for await (const chunk of stream) {
            if (res.destroyed || res.closed) return; // the client went (before or between writes): the caller closes the file
            if (held) {
                sentAny = true;
                if (!res.write(held)) await drainedOrClosed(res);
                if (res.destroyed) return; // the client went (a seek): ordinary
            }
            held = edit ? edit(chunk) : chunk;
        }
        if (!(await stillSame())) throw Object.assign(new Error('Recording file changed while it was read'), { code: 'FILE_CHANGED' });
        if (res.destroyed) return;
        res.end(held || undefined);
    } catch (err) {
        stream.destroy();
        if (res.destroyed) return;
        if (sentAny || res.headersSent) { cutting(res, err); res.destroy(); return; }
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
// network shares (SMB); callers must await it. #514: `stereo` sends the file as the web plays it: the hidden stereo copy
// shown and the Dolby track hidden, by the names of two boxes in its index. Another file to HTTP, so with an ETag of its own.
async function serveWithRangeSupport(req: Request, res: Response, filePath: string, contentType: string, { finished = true, movedAway = () => false, stereo = false, part = null }: { finished?: boolean; movedAway?: () => boolean; stereo?: boolean; part?: { from: number; bytes: number; whole: number; name: string } | null } = {}): Promise<unknown> {
    // #289: bounded for a file on the share. #374: which file it is (device, inode, size, times), not only its size: the
    // validators below come from it, and the bytes are read only from that very file (sendBytes).
    // D-83: a finished recording is never written in place (every writer makes a new file and renames it into place); its
    // file is made read-only here too (best effort), so nothing else can change the bytes a strong ETag names.
    if (finished) await segments.ioFor(filePath).protect(filePath).catch((err) => { if (isUnresponsive(err)) throw err; });
    // Codex round 10: with the change time, so a write through a handle opened before the file was made read-only, with
    // its modification time put back, is another version too.
    const identity = await segments.ioFor(filePath).version(filePath);
    if (!identity) return movedAway() ? answerMoved(res) : res.status(404).json({ error: 'Recording file not found' });
    fileFound(res);
    // Read after the identity: a file replaced since is refused by sendBytes, so these offsets are always that very file's.
    const sound = stereo ? (await fileSound(filePath, identity).catch((err) => {
        throw err.code === 'ENOENT' ? Object.assign(new Error('Recording file changed while it was read'), { code: 'FILE_CHANGED' }) : err; // gone since the look
    })).stereo : null;
    if (stereo && !sound) return res.status(404).json({ error: 'This recording has no stereo sound track' });
    const edits: Edit[] = sound ? [{ at: sound.dolbyAt, bytes: Buffer.from('free') }, { at: sound.stereoAt, bytes: Buffer.from('trak') }] : [];
    const [, , size, mtimeNs] = identity.split(':');
    // #554: `part`: only those bytes of the file, as a download of its own (a part of a recording that changed format).
    // #563: its positions fit only the file they were measured on; one replaced by hand has another size.
    if (part && part.whole !== Number(size)) return res.status(404).json({ error: 'Recording file not found' });
    const fileSize = part ? part.bytes : Number(size), base = part?.from ?? 0;
    // Validators, so a client can resume an interrupted download (iPad offline downloads: URLSession keeps resume data
    // only when the answer has an ETag or Last-Modified, and resumes with If-Range).
    const lastModifiedMs = Math.floor(Number(BigInt(mtimeNs!) / 1000000n) / 1000) * 1000; // HTTP dates are whole seconds
    // A file still being written gets a weak ETag: no If-Range ever matches it, so a resume gets the whole file.
    // A file moved to the share (the share was down when it was finished) is another file with another ETag: a download
    // that started before the move starts again from the beginning, never joins two files.
    const strong = strongEtag(stereo ? `${identity}:stereo` : part ? `${identity}:${part.from}-${part.bytes}` : identity);
    const etag = finished ? strong : `W/${strong}`;
    res.set({ ETag: etag, 'Last-Modified': new Date(lastModifiedMs).toUTCString() });
    const condition = preconditionStatus(req, etag, lastModifiedMs);
    if (condition) return res.status(condition).end();
    if (part) res.attachment(part.name);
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
        await sendBytes(req, res, filePath, base + start, base + end, identity, edits);
    } else {
        res.set({
            'Content-Length': fileSize,
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes'
        });
        await sendBytes(req, res, filePath, base, base + fileSize - 1, identity, edits);
    }
}

/**
 * #318: a download as res.download (send) answered it, with the bytes through sendBytes: Content-Disposition, Content-Type
 * by the extension, Accept-Ranges, Cache-Control, Last-Modified and an ETag; 304 for a conditional
 * GET that is fresh; one range (several that overlap are combined; otherwise the whole file), honouring If-Range. Which
 * file it is (version) is the bounded first check (#289). Two error answers send gave through the app's error handler (a 500) are now
 * their own: 416 for a range past the end (with Content-Range, as /stream), 412 for a failed If-Match/If-Unmodified-Since.
 * As /stream (#374): the ETag of a finished recording is strong and names that very file, a range under If-Range is served
 * for that ETag alone, never a date (a replaced file is sent whole), and the bytes come from that file only.
 */
async function serveDownload(req: Request, res: Response, filePath: string, downloadName: string, { finished = true, movedAway = () => false }: { finished?: boolean; movedAway?: () => boolean } = {}): Promise<unknown> {
    if (finished) await segments.ioFor(filePath).protect(filePath).catch((err) => { if (isUnresponsive(err)) throw err; }); // D-83
    const identity = await segments.ioFor(filePath).version(filePath);
    if (!identity) return movedAway() ? answerMoved(res) : res.status(404).json({ error: 'Recording file not found' });
    fileFound(res);
    const [, , bytes, mtimeNs] = identity.split(':');
    const size = Number(bytes);
    const mtime = new Date(Number((BigInt(mtimeNs!) + 500000n) / 1000000n)); // as fs.Stats makes its mtime
    const etag = finished ? strongEtag(identity) : `W/${strongEtag(identity)}`;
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
        if (ifRange !== undefined && !(finished && (ifRange as string).trim() === etag)) ranges = -2;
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
    await sendBytes(req, res, filePath, start, end, finished ? identity : null);
}

export { isUnresponsive, answerMoved, serveWithRangeSupport, serveDownload, httpDate, entityTags, sendChecked, editor };
