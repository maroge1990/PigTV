/**
 * #554: one MP4 from parts whose pictures differ in format, nothing encoded again. ffmpeg writes one description for a whole
 * track, so a part in another format (HEVC after H.264, another size) was in the file and could not be played. An MP4 may
 * hold several descriptions for a track, each sample naming its own; Apple's players go on across the change (measured on
 * macOS, tvOS and iPadOS: docs/architecture/recording.md). Each part's picture, and the sound of the whole recording, come
 * from ffmpeg as fragmented MP4 on a pipe, stamped with the recording's own clock; the samples are written as they come,
 * picture and sound side by side, and the index at the end into room left for it at the front.
 * Used only by recordingJoinChild.mts, in a process of its own: it reads and writes files on a share that may hang.
 */
import fs from 'node:fs';

export interface Box { type: string; at: number; body: Buffer }
/** The samples of one fragment of one track: times in the track's ticks, offsets into the fragment's data. */
interface Sample { dts: number; shift: number; size: number; duration: number; key: boolean; from: number }
interface TrackHead { id: number; kind: string; ticks: number; trak: Buffer; descriptions: Buffer[] }
export interface Head { moov: Buffer; tracks: TrackHead[] }
interface Fragment { samples: Map<number, Sample[]>; data: Buffer }

/** The boxes directly inside `b`. */
function boxes(b: Buffer): Box[] {
    const found: Box[] = [];
    for (let at = 0; at + 8 <= b.length;) {
        let size = b.readUInt32BE(at), head = 8;
        if (size === 1) { size = Number(b.readBigUInt64BE(at + 8)); head = 16; }
        if (size === 0) size = b.length - at;
        if (size < head || at + size > b.length) throw new Error('an MP4 box is cut short');
        found.push({ type: b.toString('latin1', at + 4, at + 8), at, body: b.subarray(at + head, at + size) });
        at += size;
    }
    return found;
}
function child(b: Buffer, ...types: string[]): Buffer {
    return types.reduce((from, type) => {
        const found = boxes(from).find(x => x.type === type);
        if (!found) throw new Error(`the MP4 has no ${type}`);
        return found.body;
    }, b);
}
const u32 = (...values: number[]): Buffer => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4)); return b; };
const u64 = (v: number): Buffer => { const b = Buffer.alloc(8); b.writeBigInt64BE(BigInt(v)); return b; };
function box(type: string, ...parts: Buffer[]): Buffer {
    const size = parts.reduce((t, p) => t + p.length, 8);
    return Buffer.concat([u32(size), Buffer.from(type, 'latin1'), ...parts]);
}

/** A `moov` as ffmpeg starts a fragmented MP4 with, or a whole file's. */
function readHead(moov: Buffer): Head {
    const tracks = boxes(moov).filter(x => x.type === 'trak').map(({ body: trak }) => {
        const tkhd = child(trak, 'tkhd'), mdhd = child(trak, 'mdia', 'mdhd'), stsd = child(trak, 'mdia', 'minf', 'stbl', 'stsd').subarray(8);
        return { id: tkhd.readUInt32BE(tkhd[0] === 1 ? 20 : 12), kind: child(trak, 'mdia', 'hdlr').toString('latin1', 8, 12), ticks: mdhd.readUInt32BE(mdhd[0] === 1 ? 20 : 12), trak,
            descriptions: boxes(stsd).map(d => stsd.subarray(d.at, d.at + d.body.length + 8)) };
    });
    return { moov, tracks };
}

/** One `moof` and the data after it (`gap`: from the start of the moof to that data). */
function readFragment(moof: Buffer, gap: number, data: Buffer): Fragment {
    const samples: Map<number, Sample[]> = new Map();
    for (const { body: traf } of boxes(moof).filter(x => x.type === 'traf')) {
        const tfhd = child(traf, 'tfhd'), set = tfhd.readUInt32BE(0) & 0xffffff, id = tfhd.readUInt32BE(4);
        if (set & 1) throw new Error('a fragment with an offset of its own');
        let p = 8 + (set & 2 ? 4 : 0);
        const next = (has: number): number => { if (!has) return 0; p += 4; return tfhd.readUInt32BE(p - 4); };
        const duration0 = next(set & 8), size0 = next(set & 16), flags0 = next(set & 32);
        const tfdt = child(traf, 'tfdt');
        let dts = tfdt[0] === 1 ? Number(tfdt.readBigInt64BE(4)) : tfdt.readUInt32BE(4);
        const list: Sample[] = samples.get(id) || [];
        for (const { body: trun } of boxes(traf).filter(x => x.type === 'trun')) {
            const has = trun.readUInt32BE(0) & 0xffffff, count = trun.readUInt32BE(4);
            let at = 8, from = -gap;
            if (has & 1) { from += trun.readInt32BE(at); at += 4; }
            let first: number | null = null;
            if (has & 4) { first = trun.readUInt32BE(at); at += 4; }
            for (let i = 0; i < count; i++) {
                const read = (bit: number, other: number): number => { if (!(has & bit)) return other; at += 4; return trun.readUInt32BE(at - 4); };
                const duration = read(0x100, duration0), size = read(0x200, size0), flags = read(0x400, i === 0 && first !== null ? first : flags0), shift = read(0x800, 0) | 0;
                if (from < 0 || from + size > data.length) throw new Error('a sample outside its fragment');
                list.push({ dts, shift, size, duration, key: !(flags & 0x10000), from });
                dts += duration;
                from += size;
            }
        }
        samples.set(id, list);
    }
    return { samples, data };
}

/** More than any fragment holds (one group of pictures, or a second of sound): a size over it is a damaged stream, and is not waited for. */
const MOST_BYTES = 2 ** 30;

/** More samples than any recording has (days of sound): a count over it is a damaged index. */
const MOST_SAMPLES = 2 ** 25;

/** The fragmented MP4 ffmpeg writes to a pipe: its head, then its fragments one by one (nothing more is read until one is asked for). */
class Fragments {
    #chunks: AsyncIterator<Buffer>;
    #held: Buffer = Buffer.alloc(0);
    head: Head | null = null;
    constructor(stream: AsyncIterable<Buffer>) { this.#chunks = stream[Symbol.asyncIterator](); }
    async #fill(n: number): Promise<boolean> {
        if (this.#held.length >= n) return true;
        const parts = [this.#held];
        let have = this.#held.length;
        while (have < n) {
            const { value, done } = await this.#chunks.next();
            if (done) break;
            parts.push(value);
            have += value.length;
        }
        this.#held = Buffer.concat(parts);
        return have >= n;
    }
    async #box(): Promise<{ type: string; size: number; body: Buffer } | null> {
        if (!(await this.#fill(8))) { if (this.#held.length) throw new Error('ffmpeg\'s output is cut short'); return null; }
        let size = this.#held.readUInt32BE(0), head = 8;
        if (size === 1) { if (!(await this.#fill(16))) throw new Error('ffmpeg\'s output is cut short'); size = Number(this.#held.readBigUInt64BE(8)); head = 16; }
        if (size > MOST_BYTES) throw new Error('ffmpeg\'s output is not readable');
        if (size < head || !(await this.#fill(size))) throw new Error('ffmpeg\'s output is cut short');
        const type = this.#held.toString('latin1', 4, 8), body = this.#held.subarray(head, size);
        this.#held = this.#held.subarray(size);
        return { type, size, body };
    }
    async next(): Promise<Fragment | null> {
        for (let moof: { size: number; body: Buffer } | null = null; ;) {
            const b = await this.#box();
            if (!b) { if (moof) throw new Error('ffmpeg\'s output is cut short'); return null; }
            if (b.type === 'moov') this.head = readHead(b.body);
            else if (b.type === 'moof') moof = b;
            else if (b.type === 'mdat' && moof) return readFragment(moof.body, moof.size + b.size - b.body.length, b.body);
        }
    }
}

/** A track being written: its samples so far, on the recording's clock. */
class Track {
    head: TrackHead;
    descriptions: Buffer[] = [];
    dts: number[] = []; shift: number[] = []; size: number[] = []; key: boolean[] = []; last = 0;
    chunks: { at: number; count: number; description: number }[] = [];
    constructor(head: TrackHead) { this.head = head; }
    /** Which description (from 1) the samples of `head` have here; one that is there already is not written twice. */
    describe(head: TrackHead): number {
        if (head.ticks !== this.head.ticks) throw new Error('two parts keep time differently');
        const own = head.descriptions[0];
        if (!own || head.descriptions.length > 1) throw new Error('a part does not have one format');
        const known = this.descriptions.findIndex(d => d.equals(own));
        return known >= 0 ? known + 1 : this.descriptions.push(Buffer.from(own));
    }
    add(samples: Sample[], at: number, description: number): void {
        for (const s of samples) {
            // Parts can overlap by a frame or so: a sample is never stamped before the one it follows, and is still shown at its time.
            const dts = this.dts.length ? Math.max(s.dts, this.dts.at(-1)! + 1) : s.dts;
            this.dts.push(dts); this.shift.push(s.shift + s.dts - dts); this.size.push(s.size); this.key.push(s.key);
            this.last = s.duration || this.last;
        }
        this.chunks.push({ at, count: samples.length, description });
    }
    /** When its first sample is shown, in seconds: an AAC encoder's lead-in (1024 samples) is not sound. */
    get begins(): number { return (this.dts[0]! + Math.min(...this.shift.slice(0, 32).map((s, i) => s + this.dts[i]! - this.dts[0]!)) + (this.head.kind === 'soun' && this.descriptions[0]?.toString('latin1', 4, 8) === 'mp4a' ? 1024 : 0)) / this.head.ticks; }
}

const full = (type: string, version: number, ...parts: Buffer[]): Buffer => box(type, u32(version << 24), ...parts);
/** [value, value, ...] as [how many, value] pairs. */
function runs(values: number[]): number[] {
    const out: number[] = [];
    for (const v of values) { if (out.length && out.at(-1) === v) out[out.length - 2]!++; else out.push(1, v); }
    return out;
}
const MOVIE_TICKS = 10000;

/** The index box of `t`, whose time zero is `zero` seconds on the recording's clock. */
function trakOf(t: Track, id: number, zero: number): { trak: Buffer; ticks: number } {
    const n = t.dts.length, ticks = t.head.ticks;
    // A part with sound alone leaves the picture before it standing still. Not a gap in the edit list: Chromium shows the still
    // picture all the same, and ffmpeg (its players, our thumbnails) shows the part before the gap over again (23 Dec 2026).
    const durations = t.dts.map((d, i) => (i + 1 < n ? t.dts[i + 1]! - d : t.last || 1));
    // To the end of what is shown last: with pictures out of order that is later than the end of the last one stored.
    let end = 0;
    for (let i = 0; i < n; i++) end = Math.max(end, t.dts[i]! + Math.max(0, t.shift[i]!) + durations[i]!);
    const length = end - t.dts[0]!;
    const starts: number[] = []; // [first chunk, samples in each, description] where either changes
    t.chunks.forEach((c, i) => { const before = t.chunks[i - 1]; if (!before || before.count !== c.count || before.description !== c.description) starts.push(i + 1, c.count, c.description); });
    const keys = t.key.flatMap((k, i) => (k ? [i + 1] : []));
    const offsets = Buffer.alloc(t.chunks.length * 8);
    t.chunks.forEach((c, i) => offsets.writeBigUInt64BE(BigInt(c.at), i * 8));
    const table = (type: string, version: number, width: number, values: number[]): Buffer => full(type, version, u32(values.length / width), ...slices(values));
    const stbl = box('stbl', full('stsd', 0, u32(t.descriptions.length), ...t.descriptions), table('stts', 0, 2, runs(durations)),
        ...(t.shift.some(s => s !== 0) ? [table('ctts', 1, 2, runs(t.shift))] : []), ...(keys.length < n ? [table('stss', 0, 1, keys)] : []),
        table('stsc', 0, 3, starts), full('stsz', 0, u32(0, n), ...slices(t.size)), full('co64', 0, u32(t.chunks.length), offsets));
    // Where its time zero lies: later than its first sample (what comes before is not played: an encoder's lead-in), or earlier (nothing is played until it begins).
    const wait = Math.max(0, Math.round((t.begins - zero) * MOVIE_TICKS));
    // Never below 0: -1 means that nothing is shown, and a track a few ticks late (less than `wait` can say) would give that.
    const into = Math.max(0, Math.round((wait ? t.begins : zero) * ticks) - t.dts[0]!);
    const shown = Math.max(1, Math.round((length - into) / ticks * MOVIE_TICKS));
    const edts = box('edts', full('elst', 1, u32(wait ? 2 : 1), ...(wait ? [u64(wait), u64(-1), u32(0x10000)] : []), u64(shown), u64(into), u32(0x10000)));
    const rebuilt = (b: Buffer): Buffer => Buffer.concat(boxes(b).map(({ type, body }) => {
        if (type === 'edts') return Buffer.alloc(0);
        if (type === 'stbl') return stbl;
        if (type === 'mdia' || type === 'minf') return box(type, rebuilt(body));
        if (type === 'tkhd') {
            const own = Buffer.from(body), wide = own[0] === 1;
            own.writeUInt32BE(id, wide ? 20 : 12);
            if (wide) own.writeBigUInt64BE(BigInt(wait + shown), 28); else own.writeUInt32BE(wait + shown, 20);
            return Buffer.concat([box(type, own), edts]);
        }
        if (type === 'mdhd') { const wide = body[0] === 1; return full(type, 1, u64(0), u64(0), u32(ticks), u64(length), body.subarray(wide ? 32 : 20)); }
        return box(type, body);
    }));
    return { trak: box('trak', rebuilt(t.head.trak)), ticks: wait + shown };
}
/** Numbers as 32-bit values, in pieces (a call takes only so many arguments). */
function slices(values: number[]): Buffer[] {
    const out: Buffer[] = [];
    for (let i = 0; i < values.length; i += 10000) out.push(u32(...values.slice(i, i + 10000)));
    return out;
}

/** Room for the index at the front: 60 pictures a second at 24 bytes, two sound tracks, or it goes to the end of the file. */
const roomFor = (seconds: number): number => 65536 + Math.ceil(seconds * 2200);

/**
 * Write the MP4 `out`. `pictures`: each part's own stream, opened when it is its turn; `sound`: the recording's (null: it has
 * none). `seconds`: its length, for the room its index is given.
 */
async function join(out: string, pictures: (() => Fragments)[], sound: Fragments | null, seconds: number): Promise<void> {
    // Never a blocking write: on a share that hangs, this process must still see that it is to end (recordingJoinChild).
    const fd = await fs.promises.open(out, 'w');
    try {
        let at = 0;
        const write = async (b: Buffer, where = at): Promise<void> => {
            if (where === at) at += b.length;
            for (let done = 0; done < b.length;) done += (await fd.write(b, done, b.length - done, where + done)).bytesWritten;
        };
        await write(box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2mp41', 'latin1')));
        const room = { at, size: roomFor(seconds) };
        await write(box('free', Buffer.alloc(room.size - 8)));
        const data = at;
        await write(Buffer.concat([u32(1), Buffer.from('mdat', 'latin1'), u64(16)]));

        const tracks: Track[] = [];
        let first: Head | null = null;
        const place = async (f: Fragment, head: Head, own: Map<number, Track>): Promise<void> => {
            for (const h of head.tracks) {
                const samples = f.samples.get(h.id);
                if (!samples?.length) continue;
                let track = own.get(h.id);
                if (!track) { track = new Track(h); own.set(h.id, track); tracks.push(track); }
                // One track's samples lie together in a fragment, in order.
                const from = samples[0]!.from, end = samples.at(-1)!.from + samples.at(-1)!.size;
                if (samples.reduce((t, s) => t + s.size, 0) !== end - from) throw new Error('a fragment\'s samples do not lie together');
                const where = at;
                await write(f.data.subarray(from, end));
                track.add(samples, where, track.describe(h));
            }
        };
        const startOf = (f: Fragment, head: Head): number => Math.min(...head.tracks.filter(h => f.samples.get(h.id)?.length).map(h => f.samples.get(h.id)![0]!.dts / h.ticks));
        const soundTracks: Map<number, Track> = new Map(), picture: Map<number, Track> = new Map();
        let heard = sound ? await sound.next() : null;
        const soundUpTo = async (time: number): Promise<void> => {
            while (heard && startOf(heard, sound!.head!) <= time) { await place(heard, sound!.head!, soundTracks); heard = await sound!.next(); }
        };
        let picTrack: Track | null = null;
        for (const open of pictures) {
            const part = open();
            let count = 0;
            for (let f = await part.next(); f; f = await part.next()) {
                const head = part.head!, h = head.tracks[0]!;
                if (picTrack) picture.set(h.id, picTrack); // every part's picture is one track here
                first ??= head;
                await soundUpTo(startOf(f, head));
                await place(f, head, picture);
                picTrack = picture.get(h.id)!;
                picture.clear();
                count++;
            }
            if (!count) throw new Error('a part gave no picture');
        }
        await soundUpTo(Infinity);
        first ??= sound?.head ?? null;
        if (!first || !tracks.length) throw new Error('nothing to join');
        await write(u64(at - data), data + 8);

        tracks.sort((a, b) => Number(b.head.kind === 'vide') - Number(a.head.kind === 'vide'));
        const zero = Math.min(...tracks.map(t => t.begins));
        const made = tracks.map((t, i) => trakOf(t, i + 1, zero));
        const mvhd = Buffer.from(child(first.moov, 'mvhd'));
        const wide = mvhd[0] === 1, length = Math.max(...made.map(m => m.ticks));
        mvhd.writeUInt32BE(MOVIE_TICKS, wide ? 20 : 12);
        if (wide) mvhd.writeBigUInt64BE(BigInt(length), 24); else mvhd.writeUInt32BE(length, 16);
        mvhd.writeUInt32BE(tracks.length + 1, mvhd.length - 4);
        const moov = box('moov', box('mvhd', mvhd), ...made.map(m => m.trak));
        const left = room.size - moov.length;
        if (left === 0 || left >= 8) {
            await write(moov, room.at);
            if (left) await write(Buffer.concat([u32(left), Buffer.from('free', 'latin1')]), room.at + moov.length);
        } else await write(moov);
        await fd.sync();
    } finally { await fd.close(); }
}

/**
 * A few seconds of the picture ('vide') or the first sound track ('soun') of the MP4 `file` around `from`, cut into an MP4 of its own at `out` with only the description
 * those samples name: ffmpeg plays the first format of a track and skips the others, so this is how the rest is checked. (Their sound too: ffmpeg finds its place
 * in a file by the pictures it can play, and would read all that comes after the last of them.)
 * -> where the cut begins on the file's clock (for pictures, the last key one before `from` that is in the same format), or null when nothing is there.
 */
function cut(file: string, out: string, from: number, seconds: number, kind = 'vide'): number | null {
    const fd = fs.openSync(file, 'r');
    try {
        const read = (at: number, n: number): Buffer => { const b = Buffer.alloc(n); if (fs.readSync(fd, b, 0, n, at) !== n) throw new Error('the MP4 is cut short'); return b; };
        let moov: Buffer | null = null;
        for (let at = 0, end = fs.fstatSync(fd).size; at + 8 <= end && !moov;) {
            const h = read(at, 8);
            const size = h.readUInt32BE(0) === 1 ? Number(read(at + 8, 8).readBigUInt64BE(0)) : h.readUInt32BE(0);
            if (size < 8) throw new Error('the MP4 is not readable');
            if (h.toString('latin1', 4) === 'moov' && size > MOST_BYTES) throw new Error('the MP4\'s index is not readable');
            if (h.toString('latin1', 4) === 'moov') moov = read(at + 8, size - 8);
            at += size;
        }
        if (!moov) throw new Error('the MP4 has no moov');
        const head = readHead(moov).tracks.find(t => t.kind === kind);
        if (!head) return null;
        const stbl = child(head.trak, 'mdia', 'minf', 'stbl'), names = boxes(stbl).map(b => b.type);
        const table = (type: string): Buffer => child(stbl, type).subarray(4);
        const sizes = table('stsz'), one = sizes.readUInt32BE(0), count = sizes.readUInt32BE(4);
        // The counts are not taken on trust: a damaged one would have this allocate, or go round, for billions of samples.
        const damaged = (): Error => new Error('the MP4\'s index is not readable');
        if (count > MOST_SAMPLES || (one ? count * one > fs.fstatSync(fd).size : 8 + count * 4 > sizes.length)) throw damaged();
        /** A table of [how many, value] pairs as one value for each sample. */
        const each = (type: string): Int32Array => {
            const rows = table(type), values = new Int32Array(count);
            for (let row = 0, i = 0; row < rows.readUInt32BE(0); i += rows.readUInt32BE(4 + row * 8), row++) values.fill(rows.readInt32BE(8 + row * 8), i, i + rows.readUInt32BE(4 + row * 8));
            return values;
        };
        const durations = each('stts'), shifts = names.includes('ctts') ? each('ctts') : new Int32Array(count);
        const sizeOf = (i: number): number => one || sizes.readUInt32BE(8 + i * 4);
        const keys = new Uint8Array(count).fill(names.includes('stss') ? 0 : 1);
        if (names.includes('stss')) for (let i = 0, rows = table('stss'); i < rows.readUInt32BE(0); i++) keys[rows.readUInt32BE(4 + i * 4) - 1] = 1;
        const elst = child(head.trak, 'edts', 'elst'), wide = elst[0] === 1, row = wide ? 20 : 12, last = 8 + (elst.readUInt32BE(4) - 1) * row;
        const mvhd = child(moov, 'mvhd');
        const wait = last > 8 ? (wide ? Number(elst.readBigUInt64BE(8)) : elst.readUInt32BE(8)) / mvhd.readUInt32BE(mvhd[0] === 1 ? 20 : 12) : 0;
        const into = wide ? Number(elst.readBigInt64BE(last + 8)) : elst.readInt32BE(last + 4);
        const times = new Float64Array(count), places = new Float64Array(count), kinds = new Uint8Array(count);
        for (let i = 0, dts = Math.round(wait * head.ticks) - into; i < count; i++) { times[i] = dts; dts += durations[i]!; }
        const far = names.includes('co64'), chunks = table(far ? 'co64' : 'stco'), starts = table('stsc');
        for (let c = 0, i = 0, run = 0; c < chunks.readUInt32BE(0); c++) {
            if (run + 1 < starts.readUInt32BE(0) && starts.readUInt32BE(4 + (run + 1) * 12) === c + 1) run++;
            let at = far ? Number(chunks.readBigUInt64BE(4 + c * 8)) : chunks.readUInt32BE(4 + c * 4);
            const inChunk = starts.readUInt32BE(8 + run * 12);
            if (inChunk > count - i) throw damaged();
            for (let k = 0; k < inChunk; k++, i++) { places[i] = at; kinds[i] = starts.readUInt32BE(12 + run * 12); at += sizeOf(i); }
        }
        const shown = (i: number): number => (times[i]! + shifts[i]!) / head.ticks;
        // The part is the one the middle of the window is in: its first picture can come a moment after `from`, and what is before it is another's.
        let middle = 0;
        for (let i = 0; i < count; i++) if (shown(i) <= from + seconds / 2) middle = i;
        let begin = middle;
        while (begin > 0 && kinds[begin - 1] === kinds[middle]) begin--;
        let start = -1;
        for (let i = begin; i < count && kinds[i] === kinds[middle]; i++) if (keys[i] && (start < 0 || shown(i) <= from)) start = i;
        if (start < 0) return null;
        const description = kinds[start]!, taken: Sample[] = [], pieces: Buffer[] = [];
        for (let i = start; i < count && kinds[i] === description && times[i]! <= (from + seconds) * head.ticks; i++) {
            pieces.push(read(places[i]!, sizeOf(i)));
            taken.push({ dts: times[i]!, shift: shifts[i]!, size: sizeOf(i), duration: durations[i]!, key: keys[i] === 1, from: 0 });
        }
        const track = new Track({ ...head, descriptions: [head.descriptions[description - 1]!] });
        const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2mp41', 'latin1'));
        let to = ftyp.length + 8;
        track.describe(track.head);
        for (const s of taken) { track.add([s], to, 1); to += s.size; }
        const { trak, ticks } = trakOf(track, 1, track.begins);
        const own = Buffer.from(mvhd);
        own.writeUInt32BE(MOVIE_TICKS, own[0] === 1 ? 20 : 12);
        if (own[0] === 1) own.writeBigUInt64BE(BigInt(ticks), 24); else own.writeUInt32BE(ticks, 16);
        fs.writeFileSync(out, Buffer.concat([ftyp, box('mdat', ...pieces), box('moov', box('mvhd', own), trak)]));
        return track.begins;
    } finally { fs.closeSync(fd); }
}

export { Fragments, join, cut, boxes, readHead };
