/**
 * GET /api/logo/:key - the logo cache (0112, roadmap S1.4).
 *
 * Fetches a channel/EPG logo once, downscales it if ffmpeg is around, and
 * serves it from disk forever after with a long cache lifetime - instead of
 * every client re-fetching a slow (or dead) provider URL on every guide load.
 *
 * Unauthenticated on purpose: an image carries no secret, and a plain web
 * `<img src>` (or the Apple client's image loader) cannot attach a bearer
 * header, so gating this behind requireAuth would just break every logo. It
 * is not an open proxy, though: `key` has to already be registered in
 * `logo_cache` (services/logoCache.mts, called wherever a library response
 * builds a `logo` field) - a key that was never registered because it never
 * actually appeared as a channel or EPG logo is a plain 404, not a fetch of
 * whatever URL a caller feels like naming.
 *
 * 0154 (Top Shelf): `?size=full` answers the logo exactly as fetched (kept
 * beside the resized copy as `<key>.orig`), `?size=640` a copy at most 640 px
 * wide (made from the original on first request, `<key>.640`). No size is the
 * <=320 px copy, as before; any other size is a 400. The same allow-list,
 * cache lifetime and cache-version handling apply; each size has its own ETag.
 *
 * #201: `?size=3840` is a copy at most 3840 px wide (`<key>.3840`) for a 4K screen; an SVG original (ESPN's circuit
 * maps) is drawn to a transparent PNG 3840 px wide (services/svgRaster.mts). A draw that fails (a broken SVG, one
 * too large to draw, or past the deadline) is remembered for a day (`<key>.3840.fail`) and answered 404, so it is not
 * drawn again on every request; with too many draws waiting, 503 and nothing remembered.
 *
 * #673: `?on=light` answers the logo drawn for a light page: ESPN's light-background version of a team logo registered as its
 * dark-background one, else the same logo. Alone or with `size`; any other value is a 400. A light version that cannot be
 * fetched is a 502, never the dark one: a client keeps what it is given for good, and shows the plain path's logo instead.
 */
import express from 'express';
import type { Request, Response } from 'express';
const router = express.Router();
import fs from 'fs';
import path from 'path';
import { spawn } from '../services/childSpawn.mts';
import * as sqlite from '../db/sqlite.mts';
import * as logoCache from '../services/logoCache.mts';

// data/logos at the repo/image root, not inside server/ (server/appRoot.mts).
import appRoot from '../appRoot.mts';
import crypto from 'crypto';
import * as svgRaster from '../services/svgRaster.mts';

const { getDb } = sqlite;
const { LOGO_CACHE_VERSION } = logoCache;
const { LOGOS_DIR } = appRoot;
if (!fs.existsSync(LOGOS_DIR)) fs.mkdirSync(LOGOS_DIR, { recursive: true });

// S6 (0249): one deadline for the whole download, headers AND body (it used to end at the headers,
// so a body that stalled held the request for ever), and one for the conversion's ffmpeg. Settable
// for tests through the module's `timeouts`.
const timeouts = { fetchMs: 10000, convertMs: 10000 };
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_WIDTH = 320;
const SIZES = { full: '.orig', 640: '.640', 3840: '.3840' }; // 0154, #201: ?size= -> the file beside the default copy
const DRAW_RETRY_MS = 24 * 60 * 60 * 1000; // #201: a failed SVG draw is tried again after this

/** A logo_cache row. */
interface LogoRow { key: string; url: string; bytes?: number | null; content_type?: string | null; fetched_at?: number | null; original_bytes?: number | null; original_type?: string | null }
/** One upstream fetch that requests are waiting on. */
interface Job {
    key: string; waiters: number; started: boolean; settled: boolean; timer: ReturnType<typeof setTimeout> | null | undefined; deadline?: number;
    promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (err: unknown) => void; run: () => void;
}

const logoFile = (key: string, suffix = '') => path.join(LOGOS_DIR, key + suffix);

/**
 * 0895 (#361): a stored file is replaced, never rewritten in place: the bytes go to a temporary file beside it (a unique
 * name, so two writers cannot collide), which is then renamed over it. An answer already streaming from the old file's
 * open descriptor (serveFile) keeps reading the old bytes to their end; the next request opens the new file.
 */
function writeFileAtomic(file: string, bytes: Buffer | string) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
        fs.writeFileSync(tmp, bytes);
        fs.renameSync(tmp, file);
    } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
    }
}

// Every answer here is an image (or a short JSON error): the browser is told not to
// guess another type, and a logo opened on its own, an SVG especially, gets no
// scripts, frames, forms or connections.
const IMAGE_ONLY_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
router.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', IMAGE_ONLY_CSP);
    next();
});

// Keys are always our own sha256-derived hex strings (services/logoCache.mts);
// reject anything else before it can be used to build a path or query a row.
const isSafeKey = (key: string) => /^[a-f0-9]{16,64}$/i.test(key);

/**
 * Drop every stored logo once when LOGO_CACHE_VERSION changes (0141): the
 * files 0112 wrote from palette PNGs lost their transparency, and a row with
 * `fetched_at` set would otherwise keep serving them. Rows stay registered
 * (an old path still resolves, and is fetched again with the fixed code);
 * only their files and fetch state go. Runs on the first logo request.
 */
let versionChecked = false;
function ensureCacheVersion() {
    if (versionChecked) return;
    const db = getDb();
    const stored = db.prepare<unknown[], { value: string }>("SELECT value FROM meta WHERE key = 'logo_cache_version'").get();
    if (!stored || stored.value !== String(LOGO_CACHE_VERSION)) {
        let removed = 0;
        for (const name of fs.readdirSync(LOGOS_DIR)) {
            try { fs.rmSync(path.join(LOGOS_DIR, name), { force: true }); removed++; } catch { /* next request overwrites it */ }
        }
        db.prepare('UPDATE logo_cache SET content_type = NULL, fetched_at = NULL, bytes = NULL, original_type = NULL, original_bytes = NULL').run();
        db.prepare(`INSERT INTO meta (key, value) VALUES ('logo_cache_version', ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(String(LOGO_CACHE_VERSION));
        console.log(`[Logo] Cache version ${stored ? stored.value : 1} -> ${LOGO_CACHE_VERSION}: dropped ${removed} stored logos; each is fetched again on its next request`);
    }
    versionChecked = true;
}

/** For tests: forget that the cache version was checked, as a restart would. */
function _resetVersionCheck() { versionChecked = false; }

function etagFor(row: LogoRow) {
    return `"${row.key}-${row.bytes || 0}-v${LOGO_CACHE_VERSION}"`;
}

function serveFromDisk(req: Request, res: Response, file: string, row: LogoRow) {
    serveFile(req, res, file, etagFor(row), row.content_type);
}

/**
 * 0892 (#361): 30 days, then revalidated by ETag (a 304). Not `immutable`: a path's key is the cache version and the
 * upstream URL, not the bytes, and the bytes behind a path can change (a lost file, or a logo stored before 0154, is
 * fetched again from an upstream that may have changed it). A deliberate change of every stored logo bumps
 * LOGO_CACHE_VERSION, which changes every path. With Content-Length, so a client's URL cache can store the answer as
 * it is. 0894: the length is the open file's own (fstat), and the bytes are streamed from that same descriptor with
 * backpressure, at most that many; the descriptor closes on the end, an error or the client going away.
 */
const LOGO_CACHE_CONTROL = 'public, max-age=2592000';
function serveFile(req: Request, res: Response, file: string, etag: string, contentType: string | null | undefined) {
    res.set('Cache-Control', LOGO_CACHE_CONTROL);
    res.set('ETag', etag);
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    fs.open(file, 'r', (err, fd) => {
        if (err) { if (!res.headersSent) res.status(500).end(); return; }
        fs.fstat(fd, (statErr, st) => {
            const gone = res.destroyed || res.writableEnded;
            if (statErr || gone) {
                fs.close(fd, () => {});
                if (statErr && !res.headersSent) res.status(500).end();
                return;
            }
            res.set('Content-Type', contentType || 'image/png');
            res.set('Content-Length', String(st.size));
            if (st.size === 0) { fs.close(fd, () => {}); return res.end(); }
            const stream = fs.createReadStream(null as unknown as string, { fd, autoClose: true, start: 0, end: st.size - 1 });
            stream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.destroy(); });
            res.on('close', () => stream.destroy()); // the client went away: the descriptor closes with the stream
            stream.pipe(res);
        });
    });
}

const isPng = (buf: Buffer) => buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47;

/**
 * The pixel width from the image's own header, for the formats logos come in;
 * null when it can't be read (ffmpeg then decides). Only used to skip the
 * conversion for a logo that is already small enough.
 */
function imageWidth(buf: Buffer) {
    if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('latin1', 12, 16) === 'IHDR') {
        return buf.readUInt32BE(16);
    }
    if (buf.length >= 10 && buf.toString('latin1', 0, 4) === 'GIF8') return buf.readUInt16LE(6);
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xff) { i++; continue; }
            const marker = buf[i + 1];
            if (marker === 0xff) { i++; continue; }
            if (marker === 0xd8 || marker === 0x01 || (marker! >= 0xd0 && marker! <= 0xd7)) { i += 2; continue; }
            // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC)
            if (marker! >= 0xc0 && marker! <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker!)) return buf.readUInt16BE(i + 7);
            i += 2 + buf.readUInt16BE(i + 2);
        }
    }
    return null;
}

/** An SVG (by type, or by content that starts like markup) is served as is. */
function isSvg(buf: Buffer, contentType: string | null | undefined) {
    if (/svg/i.test(contentType!)) return true;
    const head = buf.toString('utf8', 0, Math.min(buf.length, 256)).replace(/^\uFEFF/, '').trimStart();
    return head.startsWith('<');
}

/**
 * Downscale to <=320px wide via ffmpeg, as an RGBA PNG. The explicit rgba
 * format before and after the scale is the 0141 fix: without it, a palette
 * PNG (pal8 + tRNS) was scaled into ffmpeg's fixed 3-3-2 palette with no
 * transparency at all - the logo's clear background came out solid - and the
 * encoder kept whatever format the decoder chose (pal8, ya8, rgba64be).
 */
function downscale(ffmpegPath: string, buffer: Buffer, maxWidth = MAX_WIDTH): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const args = ['-y', '-i', 'pipe:0',
            '-vf', `format=rgba,scale='min(${maxWidth},iw)':-1,format=rgba`,
            '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-pix_fmt', 'rgba', 'pipe:1'];
        const proc = spawn(ffmpegPath, args);
        const out: Buffer[] = [];
        let settled = false;
        // S6: an ffmpeg that never finishes is killed; the caller keeps the original.
        const killer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { proc.kill('SIGKILL'); } catch (e) { /* gone */ }
            reject(new Error('conversion timed out'));
        }, timeouts.convertMs);
        killer.unref?.();
        proc.on('close', () => clearTimeout(killer));
        proc.stdout.on('data', d => out.push(d));
        proc.stderr.on('data', () => { /* discarded - not an error signal on its own */ });
        proc.on('error', (err: Error) => { if (!settled) { settled = true; reject(err); } });
        proc.on('close', code => {
            if (settled) return;
            settled = true;
            if (code !== 0 || !out.length) return reject(new Error(`ffmpeg exited ${code}`));
            resolve(Buffer.concat(out));
        });
        proc.stdin.on('error', () => { /* ffmpeg closed stdin early on a bad input - close() above still fires */ });
        proc.stdin.write(buffer);
        proc.stdin.end();
    });
}

/**
 * What to store for a fetched logo: the original bytes unless a conversion is
 * both needed and clearly worked. Already <=320px wide, an SVG, a failed or
 * unrecognisable conversion, or one that came out no smaller: the original.
 */
async function storableLogo(ffmpegPath: string | null | undefined, buffer: Buffer, contentType: string, maxWidth = MAX_WIDTH) {
    const original = { buffer, type: contentType };
    if (!ffmpegPath || isSvg(buffer, contentType)) return original;
    const width = imageWidth(buffer);
    if (width !== null && width <= maxWidth) return original;
    try {
        const resized = await downscale(ffmpegPath, buffer, maxWidth);
        if (!isPng(resized) || resized.length >= buffer.length) return original;
        return { buffer: resized, type: 'image/png' };
    } catch {
        // Downscaling is an optimisation, not a requirement for serving the logo.
        return original;
    }
}

/** Fetch the logo's URL, store it on disk, and update its logo_cache row. */
async function fetchAndStore(req: Request, row: LogoRow) {
    const fetched = await download(row.url);
    const contentType = fetched.contentType;
    const { buffer, type: finalType } = await storableLogo(req.app.locals.ffmpegPath, fetched.bytes, contentType);

    // 0154: the original beside the resized copy (?size=full); a stale ?size=640 goes.
    writeFileAtomic(logoFile(row.key, SIZES.full), fetched.bytes);
    fs.rmSync(logoFile(row.key, SIZES[640]), { force: true });
    fs.rmSync(logoFile(row.key, SIZES[3840]), { force: true });
    fs.rmSync(logoFile(row.key, `${SIZES[3840]}.fail`), { force: true });
    writeFileAtomic(logoFile(row.key), buffer);
    getDb().prepare('UPDATE logo_cache SET content_type = ?, fetched_at = ?, bytes = ?, original_type = ?, original_bytes = ? WHERE key = ?')
        .run(finalType, Date.now(), buffer.length, contentType, fetched.bytes.length, row.key);
}

/**
 * 0891 (#361): cold logos. A guide page names hundreds of logos at once, so the upstream fetches are
 *   - shared: one fetch per key at a time; every request for that key waits on it (`inflight`);
 *   - limited: at most `limits.concurrent` at once, the rest queued in order, at most `limits.queue` waiting
 *     (beyond that a 503 and nothing remembered);
 *   - remembered when they fail: a key whose fetch failed is answered 502 for `limits.failMs` without asking the
 *     upstream again (`failures`, at most `limits.failMax` keys, the oldest dropped first).
 * Keyed by the logo's key, never its URL, and nothing here logs a URL. Settable for tests.
 */
const limits = { concurrent: 6, queue: 96, queueWaitMs: 8000, failMs: 5 * 60 * 1000, failMax: 5000 };
const inflight = new Map<string, Job>(); // key -> job { waiters, started, promise }
const failures = new Map();
const waiting: Job[] = []; // jobs queued for a slot, oldest first
let active = 0;

function busyError(message = 'too many logos waiting to be fetched') {
    const err: Error & { code?: string } = new Error(message);
    err.code = 'BUSY';
    return err;
}
function rememberFailure(key: string) {
    failures.delete(key);
    while (failures.size >= limits.failMax) failures.delete(failures.keys().next().value);
    failures.set(key, Date.now() + limits.failMs);
}
function unqueue(job: Job) {
    const i = waiting.indexOf(job);
    if (i >= 0) waiting.splice(i, 1);
    clearTimeout(job.timer!);
    if (inflight.get(job.key) === job) inflight.delete(job.key);
}
/** 0895: the clock queue deadlines are measured on (monotonic; tests set it). */
const clock = { now: () => performance.now() };
function expire(job: Job) {
    unqueue(job);
    job.settled = true;
    job.reject(busyError('waited too long for a logo fetch'));
}
function startNext() {
    while (active < limits.concurrent && waiting.length) {
        const job = waiting.shift()!;
        clearTimeout(job!.timer!);
        // 0895: a job whose wait ran out before its timer got to run is refused here, before any upstream work
        if (clock.now() >= job.deadline!) { expire(job); continue; }
        job.run();
    }
}
/**
 * fetchAndStore, shared per key, limited, and not tried again soon after it failed. 0894: a job waits at most
 * `limits.queueWaitMs` for a slot (then its waiters get 503, nothing remembered), and a queued job whose waiters have
 * all gone away is dropped before it starts. `queue` 96: what 6 slots serve in 8 s at about half a second a logo.
 */
function fetchShared(req: Request, res: Response | null | undefined, row: LogoRow): Promise<unknown> {
    if (!row.url) { // 1144: waiting to be listed again (sqlite.js relistLogos): not a failure to remember
        const err: Error & { code?: string } = new Error('this logo has no address yet');
        err.code = 'RECENT_FAILURE';
        return Promise.reject(err);
    }
    const until = failures.get(row.key);
    if (until !== undefined) {
        if (until > Date.now()) {
            const err: Error & { code?: string } = new Error('this logo failed recently');
            err.code = 'RECENT_FAILURE';
            return Promise.reject(err);
        }
        failures.delete(row.key);
    }
    let job = inflight.get(row.key);
    if (!job) {
        if (active >= limits.concurrent && waiting.length >= limits.queue) return Promise.reject(busyError());
        job = { key: row.key, waiters: 0, started: false, settled: false, timer: null } as unknown as Job;
        job.promise = new Promise((resolve, reject) => { job!.resolve = resolve; job!.reject = reject; });
        job.promise.catch(() => { /* each waiter handles it */ });
        job.run = () => {
            job!.started = true;
            active++;
            Promise.resolve().then(() => fetchAndStore(req, row)).then(
                (v) => { job!.settled = true; job!.resolve(v); },
                (err) => { if (err.code !== 'BUSY') rememberFailure(row.key); job!.settled = true; job!.reject(err); }
            ).finally(() => {
                if (inflight.get(row.key) === job) inflight.delete(row.key);
                active--;
                startNext();
            });
        };
        inflight.set(row.key, job);
        if (active < limits.concurrent) job.run();
        else {
            job.deadline = clock.now() + limits.queueWaitMs;
            waiting.push(job);
            job.timer = setTimeout(() => { if (!job!.started) expire(job!); }, limits.queueWaitMs);
            job.timer.unref?.();
        }
    }
    job.waiters++;
    let done = false;
    job.promise.then(() => { done = true; }, () => { done = true; });
    res?.once?.('close', () => {
        if (done || job.settled) return;
        job.waiters--;
        if (job.waiters <= 0 && !job.started) { // nobody is waiting for it any more: never fetched
            unqueue(job);
            job.settled = true;
            job.reject(busyError('every request for it went away'));
        }
    });
    return job.promise;
}
/** For tests: forget fetches in flight and failures. */
function _resetFetches() { inflight.clear(); failures.clear(); for (const j of waiting.splice(0)) clearTimeout(j.timer!); }

/**
 * S6 (0249): the logo's bytes, within one absolute deadline from request to last byte. On the
 * deadline, an error response, a wrong type or too many bytes the request is aborted and its body
 * cancelled - nothing is left reading. -> { bytes, contentType }.
 */
async function download(url: string): Promise<{ bytes: Buffer; contentType: string }> {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('logo download timed out')); }, timeouts.fetchMs);
    });
    let response = null as globalThis.Response | null;
    const read = (async () => {
        response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(`upstream responded ${response.status}`);
        const contentType = (response.headers.get('content-type') || '').split(';')[0]!.trim();
        if (!contentType.startsWith('image/')) throw new Error(`not an image (${contentType || 'no content-type'})`);
        const chunks = [];
        let total = 0;
        for await (const chunk of response.body!) {
            total += chunk.length;
            if (total > MAX_BYTES) throw new Error('logo exceeds the 2 MB limit');
            chunks.push(chunk);
        }
        return { bytes: Buffer.concat(chunks), contentType };
    })();
    read.catch(() => { /* settled by the race below */ });
    try {
        return await Promise.race([read, deadline]);
    } catch (err) {
        controller.abort();
        try { await response?.body?.cancel?.(); } catch (e) { /* already closed */ }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 0154: `?size=full` or `?size=640` for a registered key. The original is fetched
 * again if this logo was stored before 0154 kept originals; the 640 px copy is made
 * from the original once (ffmpeg, through rgba as the default copy), or is the
 * original when it is no wider, an SVG, or doesn't convert.
 */
async function serveSize(req: Request, res: Response, row: LogoRow, size: string) {
    const db = getDb();
    const orig = logoFile(row.key, SIZES.full);
    if (!(row.fetched_at && row.original_bytes && fs.existsSync(orig))) {
        await fetchShared(req, res, row);
        row = db.prepare<unknown[], LogoRow>('SELECT * FROM logo_cache WHERE key = ?').get(row.key)!;
        if (!row || !row.fetched_at || !fs.existsSync(orig)) return res.status(502).json({ error: 'Could not fetch logo' });
    }
    if (size === 'full') {
        return serveFile(req, res, orig, `"${row.key}-full-${row.original_bytes}-v${LOGO_CACHE_VERSION}"`, row.original_type);
    }
    const file = logoFile(row.key, SIZES[size as keyof typeof SIZES]);
    if (!fs.existsSync(file)) {
        const original = fs.readFileSync(orig);
        if (size === '3840' && isSvg(original, row.original_type)) {
            const failed = logoFile(row.key, `${SIZES[3840]}.fail`);
            if (fs.existsSync(failed) && Date.now() - fs.statSync(failed).mtimeMs < DRAW_RETRY_MS) {
                return res.status(404).json({ error: 'Could not draw the image' });
            }
            try {
                // 0425: bounded (size, heap, deadline), one at a time, a second request for this key sharing the first.
                const png = await svgRaster.draw(row.key, original, 3840);
                if (!isPng(png)) throw new Error('not a PNG');
                writeFileAtomic(file, png);
                fs.rmSync(failed, { force: true });
            } catch (err) {
                if ((err as { code?: string }).code === 'BUSY') return res.status(503).json({ error: 'Busy drawing other images; try again shortly' });
                fs.writeFileSync(failed, '');
                console.warn('[Logo] Could not draw an SVG:', (err as Error).message);
                return res.status(404).json({ error: 'Could not draw the image' });
            }
        } else {
            const { buffer } = await storableLogo(req.app.locals.ffmpegPath, original, row.original_type!, Number(size));
            writeFileAtomic(file, buffer);
        }
    }
    const head = Buffer.alloc(8);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, head, 0, 8, 0); } finally { fs.closeSync(fd); }
    const type = isPng(head) ? 'image/png' : row.original_type;
    return serveFile(req, res, file, `"${row.key}-${size}-${fs.statSync(file).size}-v${LOGO_CACHE_VERSION}"`, type);
}

router.get('/:key', async (req, res) => {
    try {
        let { key } = req.params;
        if (!isSafeKey(key)) return res.status(404).json({ error: 'Not found' });

        ensureCacheVersion();
        const db = getDb();
        const rowFor = db.prepare<unknown[], LogoRow>('SELECT * FROM logo_cache WHERE key = ?');
        let row = rowFor.get(key);
        if (!row) return res.status(404).json({ error: 'Not found' });

        const on = req.query.on;
        if (on !== undefined && on !== 'light') return res.status(400).json({ error: 'on must be light' });
        // An address blanked by relistLogos (db/sqlite.mts) may be a dark logo: say so rather than answer it as the light one.
        if (on === 'light' && !row.url) return res.status(502).json({ error: 'Could not fetch logo' });
        const light = on === 'light' ? logoCache.lightLogoUrl(row.url) : null;
        if (light) {
            logoCache.registerLogo(light);
            key = logoCache.keyForUrl(light);
            row = rowFor.get(key)!;
        }

        const size = req.query.size;
        if (size !== undefined) {
            if (typeof size !== 'string' || !Object.hasOwn(SIZES, size)) {
                return res.status(400).json({ error: 'size must be full, 640 or 3840' });
            }
            return await serveSize(req, res, row, size);
        }

        const file = logoFile(key);
        if (row.fetched_at && fs.existsSync(file)) {
            return serveFromDisk(req, res, file, row);
        }

        await fetchShared(req, res, row);
        const updated = rowFor.get(key);
        if (!updated || !updated.fetched_at || !fs.existsSync(file)) {
            return res.status(502).json({ error: 'Could not fetch logo' });
        }
        serveFromDisk(req, res, file, updated);
    } catch (err) {
        if ((err as { code?: string }).code === 'BUSY') return res.status(503).json({ error: 'Busy fetching other logos; try again shortly' });
        if ((err as { code?: string }).code !== 'RECENT_FAILURE') console.error('[Logo]', (err as Error).message);
        res.status(502).json({ error: 'Could not fetch logo' });
    }
});

export default router;
// For tests (0141).
// Also on the router, which is what `require(...).default` gives a caller.
Object.assign(router, { storableLogo, timeouts, imageWidth, limits, LOGO_CACHE_CONTROL, _resetFetches, _resetVersionCheck, clock });
export { storableLogo, timeouts, imageWidth, limits, LOGO_CACHE_CONTROL, _resetFetches, _resetVersionCheck, clock };
