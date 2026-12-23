/**
 * The pieces of a recording's part that its list does not name. ffmpeg writes archive.m3u8 anew with every piece; on a full
 * disk that leaves an empty or cut-off list beside pieces that are whole. The pieces are the recording, so the list is made
 * again from them once the part's ffmpeg is gone (recordingSegments.sealEpoch), and nothing is taken for empty, and deleted,
 * while pieces are there that no list names (footageLeft).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as hlsPlaylist from './hlsPlaylist.mts';

const { parseMediaPlaylist, renderMediaPlaylist } = hlsPlaylist;

/** In a list whose other pieces were taken out on purpose (the provider's placeholder): never made again. */
const FINAL = '#PIGTV-FINAL';
/** In a list made here: its lengths are estimates, so nothing is deleted by them. */
const RELISTED = '#PIGTV-RELISTED';
const PIECE_RE = /^a\d{6}\.ts$/;
const EPOCH_RE = /^e\d{1,4}$/;
const PIECE_SEC = 4;
const PACKET = 188;
const READ_BYTES = 256 * 1024;

const missing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';

interface Part { listed: { name: string; duration: number }[]; unlisted: string[] }

/** What a part holds. Throws when its folder or its list cannot be read (a list or folder that is not there is empty). */
function readPart(epochDir: string): Part {
    let names: string[] = [];
    try { names = fs.readdirSync(epochDir).filter(n => PIECE_RE.test(n)).sort(); } catch (err) { if (!missing(err)) throw err; }
    let text = '';
    try { text = fs.readFileSync(path.join(epochDir, 'archive.m3u8'), 'utf8'); } catch (err) { if (!missing(err)) throw err; }
    const listed: Part['listed'] = parseMediaPlaylist(text).segments;
    const known = new Set(listed.map(s => s.name));
    const unlisted = text.includes(FINAL) ? [] : names.filter(n => !known.has(n) && fs.statSync(path.join(epochDir, n)).size > 0);
    return { listed, unlisted };
}

/** The first (or last) time stamp in a piece, in seconds: its video's, else its audio's; null when none is found. */
function timeIn(file: string, end: 'first' | 'last'): number | null {
    let data: Buffer;
    try {
        const fd = fs.openSync(file, 'r');
        try {
            const size = fs.fstatSync(fd).size;
            const from = end === 'first' ? 0 : Math.max(0, Math.floor((size - READ_BYTES) / PACKET) * PACKET); // on a packet
            data = Buffer.alloc(Math.min(READ_BYTES + PACKET, size - from));
            data = data.subarray(0, fs.readSync(fd, data, 0, data.length, from));
        } finally { fs.closeSync(fd); }
    } catch (e) { return null; }
    let video: number | null = null, audio: number | null = null;
    const pick = (had: number | null, t: number): number => (had === null ? t : end === 'first' ? had : Math.max(had, t));
    for (let at = 0; at + PACKET <= data.length; at += PACKET) {
        if (data[at] !== 0x47 || !(data[at + 1]! & 0x40) || !(data[at + 3]! & 0x10)) continue; // the start of a PES packet
        const p = at + 4 + (data[at + 3]! & 0x20 ? 1 + data[at + 4]! : 0);
        if (p + 14 > at + PACKET || data.readUIntBE(p, 3) !== 1 || !(data[p + 7]! & 0x80)) continue;
        const id = data[p + 3]!;
        const t = ((data[p + 9]! & 0x0e) * 2 ** 29 + data[p + 10]! * 2 ** 22 + (data[p + 11]! & 0xfe) * 2 ** 14 + data[p + 12]! * 2 ** 7 + (data[p + 13]! >> 1)) / 90000;
        if (id >= 0xe0 && id <= 0xef) video = pick(video, t);
        else if (id >= 0xc0 && id <= 0xdf || id === 0xbd) audio = pick(audio, t);
    }
    return video ?? audio;
}

/** Every piece of a part in order with its length: as listed, else its run's time shared out evenly (three reads a run). */
function withLengths(epochDir: string, part: Part): { name: string; duration: number }[] {
    const lengths = new Map(part.listed.map(s => [s.name, s.duration]));
    const lost = new Set(part.unlisted);
    const all = [...new Set([...part.listed.map(s => s.name), ...part.unlisted])].sort();
    for (let i = 0; i < all.length; i++) {
        if (!lost.has(all[i]!)) continue;
        let next = i;
        while (next < all.length && lost.has(all[next]!)) next++;
        const from = timeIn(path.join(epochDir, all[i]!), 'first');
        const to = next < all.length ? timeIn(path.join(epochDir, all[next]!), 'first') : timeIn(path.join(epochDir, all[next - 1]!), 'last');
        const each = from === null || to === null ? 0 : (to - from) / (next - i);
        for (; i < next; i++) lengths.set(all[i]!, each > 0 && each <= 60 ? each : PIECE_SEC);
    }
    return all.map(name => ({ name, duration: lengths.get(name)! }));
}

/** Make a part's list again when pieces are missing from it (its ffmpeg is gone). Throws when that cannot be done now. */
function relist(epochDir: string): void {
    const part = readPart(epochDir);
    if (!part.unlisted.length) return;
    const { text } = renderMediaPlaylist({ segments: withLengths(epochDir, part), mediaSequence: 0, version: 3, playlistType: 'EVENT', endList: true, independentSegments: true });
    const file = path.join(epochDir, 'archive.m3u8');
    fs.writeFileSync(`${file}.tmp`, text.replace('#EXT-X-ENDLIST', `${RELISTED}\n#EXT-X-ENDLIST`));
    fs.renameSync(`${file}.tmp`, file);
    console.warn(`[Recordings] ${path.basename(path.dirname(epochDir))}/${path.basename(epochDir)}: ${part.unlisted.length} recorded piece(s) were missing from its list; listed again`);
}

/** The seconds a part holds, its unlisted pieces included. */
function secondsIn(epochDir: string): number {
    try { return withLengths(epochDir, readPart(epochDir)).reduce((t, s) => t + s.duration, 0); } catch (e) { return 0; }
}

/** Was this part's list made again here? Its lengths are estimates then. One that cannot be read counts as such. */
function isRelisted(epochDir: string): boolean {
    try { return fs.readFileSync(path.join(epochDir, 'archive.m3u8'), 'utf8').includes(RELISTED); } catch (err) { return !missing(err); }
}

/** May nothing be taken out of this part? Its list was made again, lacks pieces that are there, or cannot be read. */
function inDoubt(epochDir: string): boolean {
    try { return isRelisted(epochDir) || readPart(epochDir).unlisted.length > 0; } catch (e) { return true; }
}

// The mark in a work folder of a capture that is over though the database could not be told: a restart must not go on with
// it. Its name alone says so; what it holds, if anything, is why. It is the `running` mark, made before the capture starts,
// under another name: a completely full disk takes no new file, but does take a rename. Without either mark (a capture an
// older version began, one whose folder was never made) nothing is known to have ended.
const RUNNING = 'running';
const ENDED = 'ended';
/** Before a part's capture starts. Throws when it cannot be made: the part is not started then, as without its folder. */
function markRunning(workDir: string): void {
    fs.closeSync(fs.openSync(path.join(workDir, RUNNING), 'a'));
}
/** `missing`: what its row was to say of a missing end (#558), on a line of its own after `why`. */
function markEnded(workDir: string, why: string | null, missing: object | null = null): void {
    const ended = path.join(workDir, ENDED);
    try { fs.renameSync(path.join(workDir, RUNNING), ended); } catch (e) { /* none: made below */ }
    try { fs.mkdirSync(workDir, { recursive: true }); fs.writeFileSync(ended, (why || '') + (missing ? `\n${JSON.stringify(missing)}` : '')); } catch (err) {
        if (!fs.existsSync(ended)) console.error(`[Recordings] ${path.basename(workDir)}: that it ended could not be noted (${(err as Error).message})`);
    }
}
/** Was the capture marked as over? -> { why } (null when it was not said) and what `missing` was, or null. */
function markedEnded(workDir: string): { why: string | null; missing?: unknown } | null {
    const file = path.join(workDir, ENDED);
    if (!fs.existsSync(file)) return null;
    let why: string | null = null;
    try {
        const [first, said] = fs.readFileSync(file, 'utf8').split(/\n(?=\{.*$)/);
        why = first || null;
        return said ? { why, missing: JSON.parse(said) } : { why };
    } catch (e) { return { why }; }
}

/**
 * #514: may the recording's MP4 be made with its stereo track for browsers? Once only: the mark is made before the first try and
 * outlives a restart, so whatever went wrong (a full disk, a share that hangs, a crash) the next try has the Dolby sound alone.
 * The attempt count cannot say it: those give it back. No mark, no stereo track (a full appdata).
 */
function firstStereoTry(workDir: string): boolean {
    try { fs.closeSync(fs.openSync(path.join(workDir, 'stereo-tried'), 'wx')); return true; } catch (e) { return false; }
}

/**
 * #554: a try at the recording's MP4 begins; true when the last one was cut off (the server stopped in the middle), so that it
 * does not count as one that failed. No more than three in a row: a try that takes the server down with it does count.
 */
function tryBegins(workDir: string): boolean {
    const mark = path.join(workDir, 'trying');
    let cutOff = 0;
    try { cutOff = Number(fs.readFileSync(mark, 'utf8')) + 1; } catch (e) { /* the last one ended */ }
    try { fs.writeFileSync(mark, String(cutOff)); } catch (e) { return false; } // no mark (a full appdata): it counts, as before
    return cutOff > 0 && cutOff <= 3;
}
function tryEnded(workDir: string): void { try { fs.rmSync(path.join(workDir, 'trying'), { force: true }); } catch (e) { /* the next one is given back */ } }

/** True while a work folder may hold footage that no list names, or cannot be read: nothing in it may be deleted then. */
function footageLeft(workDir: string): boolean {
    try {
        return fs.readdirSync(workDir).filter(n => EPOCH_RE.test(n)).some(n => readPart(path.join(workDir, n)).unlisted.length > 0);
    } catch (err) { return !missing(err); }
}

export { FINAL, inDoubt, relist, secondsIn, footageLeft, markRunning, markEnded, markedEnded, firstStereoTry, tryBegins, tryEnded };
