// #8: the child process that makes shareFs.mts's file calls on the recordings share. Synchronous calls are fine
// here: if the share hangs, only this process waits, and the server kills it after its deadline.
import fs from 'node:fs';
import path from 'node:path';
import type { BigIntStats } from 'node:fs';
import type { ShareError } from './shareFs.mts';

/** A call's further arguments: `to` for link and rename, `sources` for copyInto and sameBytes. */
interface Extra { to?: unknown; sources?: string[] }

/**
 * Which file is at a path: device, inode, size, modification and creation time (a bigint stat). The one format for
 * recording_cleanup's identity column (recordingOwners.mts), wherever the stat is made.
 */
const identityOfStat = (st: BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.birthtimeNs}`;
/**
 * #374 (Codex round 10): a recording's version for its strong ETag: its identity and its change time, which every write
 * sets, even one through a handle opened before the file was made read-only that puts the modification time back.
 */
const versionOfStat = (st: BigIntStats): string => `${identityOfStat(st)}:${st.ctimeNs}`;
/**
 * Is the open file (its fstat `st`) still `version`? Any other change time is a change, a move too (Codex sign-off of
 * round 10: a move could hide a rewrite before it). A download read while its recording moves is cut, and starts again.
 */
const sameVersion = (st: BigIntStats, version: string): boolean => versionOfStat(st) === version;

// Tests only: any call under this folder waits (a hung share).
const HANG = process.env.PIGTV_TEST_SHARE_HANG || null;
// Tests only (#289): a long call waits forever once it has done this many bytes (a share that stalls mid-copy), and
// waits this long after each chunk (a slow share that still makes progress).
const STALL_AFTER = Number(process.env.PIGTV_TEST_SHARE_STALL_AFTER) || 0;
const SLOW_CHUNK_MS = Number(process.env.PIGTV_TEST_SHARE_SLOW_CHUNK_MS) || 0;

// #290: a probe killed on a stalled share can still create its file later, and nothing removes it. After a probe that
// worked, the folder's earlier ones (not this one, and a minute or more older, so one still being written is left) go.
// Their age is the time in their names (".pigtv-write-test-<pid>-<ms>", this server's clock) against this probe's own,
// never the share's file times (a NAS clock that is behind would make a fresh probe look old); one listing, no stat.
const STALE_PROBE_MS = 60 * 1000;
const PROBE_NAME = /^\.pigtv-write-test-\d+-(\d+)$/;
function removeStaleProbes(dir: string, own: string): void {
    const mine = PROBE_NAME.exec(path.basename(own));
    if (!mine) return;
    const at = Number(mine[1]);
    try {
        for (const name of fs.readdirSync(dir)) {
            const probe = PROBE_NAME.exec(name);
            if (!probe || name === path.basename(own)) continue;
            if (at - Number(probe[1]) < STALE_PROBE_MS) continue;
            try { fs.unlinkSync(path.join(dir, name)); } catch (e) { /* best effort */ }
        }
    } catch (e) { /* best effort */ }
}

const under = (f: string, dir: string): boolean => f === dir || f.startsWith(dir + path.sep);
const wait = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const forever = (): never => { for (;;) wait(60000); };

function trap(file: string, extra: Extra): void {
    if (HANG && (under(file, HANG) || (extra && extra.to && under(String(extra.to), HANG)))) forever();
}

// #289: the long calls, as generators that yield the bytes done so far after each chunk (the parent's stall timer
// restarts on each). `sources`: files in appdata, in order.
const CHUNK = 1024 * 1024;
// Opus review of Server 3: a write lands in the page cache, and an SMB share flushes it at close with no progress to
// report; a big file on a slow share then looks stalled. Flushed every `syncBytes` (progress follows each flush), so
// the close has little left to write.
const tuning = { syncBytes: 32 * 1024 * 1024 };

/** `to` created exclusively (never over a file), then each source appended in turn: { size }. */
function* copyInto(to: string, sources: string[]): Generator<number, { size: number }> {
    const out = fs.openSync(to, 'wx');
    const buf = Buffer.allocUnsafe(CHUNK);
    let size = 0;
    let unsynced = 0;
    try {
        for (const src of sources) {
            const fd = fs.openSync(String(src), 'r');
            try {
                for (;;) {
                    const n = fs.readSync(fd, buf, 0, CHUNK, null);
                    if (n === 0) break;
                    for (let off = 0; off < n;) off += fs.writeSync(out, buf, off, n - off);
                    size += n;
                    unsynced += n;
                    if (unsynced >= tuning.syncBytes) { fs.fdatasyncSync(out); unsynced = 0; }
                    yield size;
                }
            } finally { fs.closeSync(fd); }
        }
        if (unsynced > 0) { fs.fdatasyncSync(out); yield size; }
    } finally { fs.closeSync(out); }
    return { size };
}

/** Is `file` byte for byte the sources, joined? Sizes first; a missing file is false. */
function* sameBytes(file: string, sources: string[]): Generator<number, boolean> {
    let total = 0;
    for (const src of sources) total += fs.statSync(String(src)).size;
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch (e) { if ((e as ShareError).code === 'ENOENT') return false; throw e; }
    if (st.size !== total) return false;
    const fh = fs.openSync(file, 'r');
    const mine = Buffer.allocUnsafe(CHUNK);
    const theirs = Buffer.allocUnsafe(CHUNK);
    let at = 0;
    try {
        for (const src of sources) {
            const fd = fs.openSync(String(src), 'r');
            try {
                for (;;) {
                    const n = fs.readSync(fd, mine, 0, CHUNK, null);
                    if (n === 0) break;
                    let got = 0;
                    while (got < n) { const r = fs.readSync(fh, theirs, got, n - got, at + got); if (r === 0) break; got += r; }
                    if (got !== n || !theirs.subarray(0, n).equals(mine.subarray(0, n))) return false;
                    at += n;
                    yield at;
                }
            } finally { fs.closeSync(fd); }
        }
    } finally { fs.closeSync(fh); }
    return true;
}

/** A sound track in an MP4's index: where its box's type is written, whether it is hidden, its codec (ffprobe's name), its length, and
 *  for Dolby how long its frames sound (1,536 samples each), whatever their times say. */
interface SoundTrack { at: number; hidden: boolean; codec: string; seconds: number; sounded: number | null }
/** What an MP4 offers as sound: the codecs a player sees, and where the two types to switch are when a stereo copy is hidden. */
export interface Sound { codecs: string[]; stereo: { dolbyAt: number; stereoAt: number } | null; /** seconds: the picture, and the first Dolby track's times and frames */ lengths?: { picture: number; timed: number; sounded: number } }
/** How much longer or shorter than its Dolby track a stereo copy may be: more, and part of the sound is missing. */
const STEREO_OFF_SEC = 2;
const CODECS: Record<string, string> = { 'ec-3': 'eac3', 'ac-3': 'ac3', mp4a: 'aac' };

/**
 * #514: the sound tracks in an open MP4's index, in order. A hidden one is a whole track whose box is called `free` (space a
 * player skips) instead of `trak`. Throws when the index cannot be read.
 */
function soundTracksOf(fd: number): SoundTrack[] & { picture?: number } {
    const read = (at: number, length: number): Buffer => {
        const buf = Buffer.alloc(length);
        if (fs.readSync(fd, buf, 0, length, at) !== length) throw new Error('the MP4 index is cut short');
        return buf;
    };
    const boxes = (from: number, to: number) => {
        const found: { type: string; at: number; body: number; end: number }[] = [];
        for (let at = from; at + 8 <= to;) {
            const head = read(at, 8);
            let size = head.readUInt32BE(0), body = at + 8;
            if (size === 1) { size = Number(read(at + 8, 8).readBigUInt64BE(0)); body += 8; }
            if (size < body - at || at + size > to) throw new Error('the MP4 index is not readable');
            found.push({ type: head.toString('latin1', 4), at, body, end: at + size });
            at += size;
        }
        return found;
    };
    const inside = (list: ReturnType<typeof boxes>, ...types: string[]) => types.reduce((from, type) => {
        const box = from.find(b => b.type === type);
        if (!box) throw new Error(`the MP4 has no ${type}`);
        return type === types.at(-1) ? [box] : boxes(box.body, box.end);
    }, list)[0]!;
    const moov = inside(boxes(0, fs.fstatSync(fd).size), 'moov');
    const tracks: SoundTrack[] & { picture?: number } = [];
    for (const box of boxes(moov.body, moov.end)) {
        const hidden = box.type === 'free';
        if (hidden ? box.end - box.body < 8 || read(box.body + 4, 4).toString('latin1') !== 'tkhd' : box.type !== 'trak') continue;
        const mdia = inside(boxes(box.body, box.end), 'mdia');
        // mdhd: version and flags (4), two times (4 or 8 bytes each), the ticks a second (4), the length in them (4 or 8)
        const mdhd = inside(boxes(mdia.body, mdia.end), 'mdhd').body, wide = read(mdhd, 1)[0] === 1;
        const perSecond = read(mdhd + (wide ? 20 : 12), 4).readUInt32BE(0);
        const length = wide ? Number(read(mdhd + 24, 8).readBigUInt64BE(0)) : read(mdhd + 16, 4).readUInt32BE(0);
        const kind = read(inside(boxes(mdia.body, mdia.end), 'hdlr').body + 8, 4).toString('latin1');
        if (kind === 'vide') tracks.picture ??= length / perSecond;
        if (kind !== 'soun') continue;
        // stsd: version, flags and the count (8 bytes), then the first entry's size and codec; stsz: the same 4, a size, how many frames
        const type = read(inside(boxes(mdia.body, mdia.end), 'minf', 'stbl', 'stsd').body + 12, 4).toString('latin1'), codec = CODECS[type] || type;
        const sounded = codec === 'eac3' || codec === 'ac3'
            ? read(inside(boxes(mdia.body, mdia.end), 'minf', 'stbl', 'stsz').body + 8, 4).readUInt32BE(0) * 1536 / perSecond : null;
        tracks.push({ at: box.at + 4, hidden, codec, seconds: length / perSecond, sounded });
    }
    return tracks;
}

/**
 * #514: hide the stereo copy in a new MP4 (its Dolby track, then the copy for browsers): its box is renamed `free`, so every
 * player finds the Dolby track alone, as before. Which of two tracks Apple's player picks differs by device, whatever the
 * file says (measured), so it is never given the choice. Four bytes in place, nothing moves. Throws when the file is not as expected.
 */
function hideStereo(file: string): true {
    const fd = fs.openSync(file, 'r+');
    try {
        const [dolby, stereo, ...more] = soundTracksOf(fd);
        if (!dolby || !stereo || more.length || dolby.hidden || stereo.hidden || !['ac3', 'eac3'].includes(dolby.codec) || stereo.codec !== 'aac') {
            throw new Error('its sound is not one Dolby track and one stereo copy');
        }
        if (!(Math.abs(dolby.seconds - stereo.seconds) <= STEREO_OFF_SEC)) throw new Error(`the stereo copy is ${stereo.seconds.toFixed(1)} s long, the Dolby track ${dolby.seconds.toFixed(1)} s`);
        const name = Buffer.from('free', 'latin1'), back = Buffer.alloc(4);
        // A write may take fewer bytes than it was given; then what is there is read back before it counts.
        for (let done = 0; done < name.length;) {
            const n = fs.writeSync(fd, name, done, name.length - done, stereo.at + done);
            if (n <= 0) throw new Error('the stereo copy could not be hidden');
            done += n;
        }
        fs.readSync(fd, back, 0, 4, stereo.at);
        if (!back.equals(name)) throw new Error('the stereo copy was not hidden as written');
        return true;
    } finally { fs.closeSync(fd); }
}

/** #514: the sound an MP4 has: see Sound. */
function soundOf(file: string): Sound {
    const fd = fs.openSync(file, 'r');
    try {
        const tracks = soundTracksOf(fd), seen = tracks.filter(t => !t.hidden), hidden = tracks.filter(t => t.hidden);
        const dolby = seen.find(t => t.sounded !== null);
        return {
            codecs: seen.map(t => t.codec),
            stereo: seen.length === 1 && hidden.length === 1 && hidden[0]!.codec === 'aac' ? { dolbyAt: seen[0]!.at, stereoAt: hidden[0]!.at } : null,
            ...(dolby && tracks.picture ? { lengths: { picture: tracks.picture, timed: dolby.seconds, sounded: dolby.sounded! } } : {})
        };
    } finally { fs.closeSync(fd); }
}

const LONG: Record<string, (file: string, extra: Extra) => Generator<number, unknown>> = {
    copyInto: (file, extra) => copyInto(file, extra.sources || []),
    sameBytes: (file, extra) => sameBytes(file, extra.sources || [])
};

/** A long call made here, in one go (the in-process test mode, a stand-in helper). */
function drain<T>(gen: Generator<number, T>): T { for (;;) { const r = gen.next(); if (r.done) return r.value; } }

/**
 * A long call in the helper: `progress(bytes)` after each chunk, and a turn of this process's event loop between chunks
 * so each progress message goes out at once.
 */
async function runLong(op: string, file: string, extra: Extra, progress: (bytes: number) => void): Promise<unknown> {
    trap(file, extra);
    const gen = LONG[op]!(file, extra);
    for (;;) {
        const r = gen.next();
        if (r.done) return r.value;
        progress(r.value);
        if (STALL_AFTER && r.value >= STALL_AFTER) forever();
        if (SLOW_CHUNK_MS) wait(SLOW_CHUNK_MS);
        await new Promise((resolve) => setImmediate(resolve));
    }
}

/** `extra`: a call's further arguments ({ to } for link and rename, { sources } for copyInto and sameBytes). */
function run(op: string, file: string, extra: Extra = {}): unknown {
    trap(file, extra);
    if (LONG[op]) return drain(LONG[op](file, extra));
    switch (op) {
        case 'exists': return fs.existsSync(file);
        case 'stat': {
            try { const s = fs.statSync(file); return { size: s.size, mtimeMs: s.mtimeMs }; } catch (e) { return null; }
        }
        case 'statfs': {
            if (typeof fs.statfsSync !== 'function') return null;
            const s = fs.statfsSync(file);
            return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
        }
        case 'identity': {
            // #141: null when nothing is there; any other error is the caller's to see.
            try { return identityOfStat(fs.statSync(file, { bigint: true })); } catch (e) { if ((e as ShareError).code === 'ENOENT') return null; throw e; }
        }
        // #514: which file system it is on; null when nothing is there. Two bind mounts of one disk give the same answer.
        case 'device': {
            try { return String(fs.statSync(file, { bigint: true }).dev); } catch (e) { if ((e as ShareError).code === 'ENOENT') return null; throw e; }
        }
        case 'version': {
            // #374: as identity, with the change time (versionOfStat); null when nothing is there.
            try { return versionOfStat(fs.statSync(file, { bigint: true })); } catch (e) { if ((e as ShareError).code === 'ENOENT') return null; throw e; }
        }
        case 'protect': {
            // #374 (D-83): a finished recording's file loses its write bits (best effort: true when it has none now).
            try {
                const mode = fs.statSync(file).mode;
                if (mode & 0o222) fs.chmodSync(file, mode & 0o7555);
                return (fs.statSync(file).mode & 0o222) === 0;
            } catch (e) { return false; }
        }
        case 'unlink': {
            // #141: true when removed, false when it was not there.
            try { fs.unlinkSync(file); return true; } catch (e) { if ((e as ShareError).code === 'ENOENT') return false; throw e; }
        }
        case 'nlink': {
            // #287: how many names the file has (a hard link made), or null when nothing is there.
            try { return Number(fs.statSync(file).nlink); } catch (e) { if ((e as ShareError).code === 'ENOENT') return null; throw e; }
        }
        // #287: a second name for `file`, never over an existing one (EEXIST is the caller's to see).
        case 'link': fs.linkSync(file, String(extra.to)); return true;
        // A file moved to a new name beside it, replacing a file already there (renameSync's own rule); an errno answer keeps its code.
        case 'rename': fs.renameSync(file, String(extra.to)); return true;
        case 'readdir': {
            // #289: the names in a folder, or null when it is not there.
            try { return fs.readdirSync(file); } catch (e) { if ((e as ShareError).code === 'ENOENT') return null; throw e; }
        }
        case 'hideStereo': return hideStereo(file);
        case 'soundOf': return soundOf(file);
        case 'mkdir': fs.mkdirSync(file); return true;
        case 'writeProbe': {
            const probe = path.join(file, `.pigtv-write-test-${process.pid}-${Date.now()}`);
            try { fs.writeFileSync(probe, 'pigtv'); fs.unlinkSync(probe); } catch (e) {
                // A full disk is not a read-only one: said as it is. The write may have made the (empty) file first.
                try { fs.unlinkSync(probe); } catch (gone) { /* never made */ }
                if (['ENOSPC', 'EDQUOT'].includes((e as NodeJS.ErrnoException).code || '')) throw e;
                return false;
            }
            removeStaleProbes(file, probe);
            return true;
        }
        default: throw new Error(`unknown call ${op}`);
    }
}

export const LONG_OPS = Object.keys(LONG);
export {
    run, runLong, identityOfStat, versionOfStat, sameVersion, tuning
};

if (import.meta.main && process.send) { // forked, not required in-process (tests)
    process.on('message', (msg: { id: number; op: string; file: unknown; sources?: string[]; to?: unknown }) => {
        if (!msg || typeof msg.id !== 'number') return;
        const { id, op, file, ...extra } = msg;
        if (LONG[op]) {
            // #289: on a helper of its own (shareFs.long); the parent kills it when its progress stops.
            runLong(op, String(file), extra, (done) => process.send!({ id, progress: done })).then(
                (result) => process.send!({ id, result }),
                (err) => process.send!({ id, error: err.message, code: err.code || 'SHARE_ERROR' }));
            return;
        }
        try {
            process.send!({ id, result: run(op, String(file), extra) });
        } catch (err) {
            process.send!({ id: msg.id, error: (err as Error).message, code: (err as ShareError).code || 'SHARE_ERROR' });
        }
    });
    process.on('disconnect', () => process.exit(0));
}
