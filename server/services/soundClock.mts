import { Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';
/**
 * #549: Dolby sound stamped by a clock of its own is timed by the picture instead, before ffmpeg reads the feed. One provider's
 * 9 Gem (raw capture, 23 Dec 2026) stamps its sound 26 hours from the picture and at two thirds of its speed. ffmpeg keeps one
 * offset per input, so it pulls every sound packet back to the one before it: a recording's sound came out a third as long as
 * its picture, and no -dts_delta_threshold cures that. Only the frames' own length and their place in the stream can be trusted.
 *
 * It takes both signs to touch a sound: it is over a minute from its program's picture, while that moves, and its own stamps do not
 * keep up with the length of its frames. A good feed never has the second, so an uneven, late or missing picture never changes it,
 * and it passes byte for byte. A sound found out stays timed by the picture until the program's table changes: a wrong clock can
 * come near the right one and pass it (this one does 38 minutes in).
 *
 * From then on each sound packet (PES) starts where the frames before it end. That alone slips when frames are lost (0.5% of them in
 * a 4-minute recording, 1.3 s), so the sound is also held against the picture that arrives beside it: more than SLIP away, over a few
 * seconds, and it is moved. A jump of the picture's clock, or a gap in the sound, moves it at once. While the picture stands still it
 * goes on by its frames alone. Only times are written: no packet is ever left out.
 *
 * 188-byte packets; Dolby is private stream 1 whose payload starts with 0x0b77.
 */

const TS_PACKET = 188, SYNC = 0x47, HZ = 90000, WRAP = 2 ** 33;
/** Clocks this far apart are two clocks: a feed's sound and picture sit within a few seconds of each other. */
const APART = 60 * HZ;
/**
 * Its stamps are its own clock's when WRONG of the last STAMPS steps between them, and all of them together, are over a tenth shorter than the
 * frames between them. Lost packets only make steps look longer.
 */
const STAMPS = 8, WRONG = 6;
/** The slip that is corrected, measured as the middle of the last WINDOW packets, and the one that is a jump. */
const SLIP = 0.15 * HZ, WINDOW = 31, JUMP = 1.5 * HZ;
/** How much of the feed, and how long, may wait for the rest of a packet's header, or for a new sound's first STAMPS steps. */
const WAIT_BYTES = 2 * 1024 * 1024, WAIT_MS = 2000;
const AC3_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
const RATES = [48000, 44100, 32000];
/** The kinds a table gives sound: MPEG, AAC, AC-3, E-AC-3, TrueHD and DTS. Not 0x86, which is a splice cue on broadcast feeds. */
const AUDIO = new Set([0x03, 0x04, 0x0f, 0x11, 0x1c, 0x81, 0x82, 0x83, 0x84, 0x85, 0x87, 0x8a]);

/** a - b on the 33-bit clock, the short way round. */
function apart(a: number, b: number): number {
    const d = (((a - b) % WRAP) + WRAP) % WRAP;
    return d >= WRAP / 2 ? d - WRAP : d;
}
const readTime = (b: Buffer, i: number): number => ((b[i]! >> 1) & 7) * 2 ** 30 + (b[i + 1]! << 22) + ((b[i + 2]! >> 1) << 15) + (b[i + 3]! << 7) + (b[i + 4]! >> 1);
function writeTime(b: Buffer, i: number, time: number): void {
    const t = ((Math.round(time) % WRAP) + WRAP) % WRAP;
    b[i] = (b[i]! & 0xf0) | (Math.floor(t / 2 ** 30) << 1) | 1;
    b[i + 1] = (t >> 22) & 0xff; b[i + 2] = ((t >> 14) & 0xfe) | 1; b[i + 3] = (t >> 7) & 0xff; b[i + 4] = ((t << 1) & 0xfe) | 1;
}

/** The Dolby frame at `b[i]` (6 bytes of it at least): its size in bytes and how long it sounds (0 for a dependent one), or null. */
export function frameAt(b: Buffer, i: number): { size: number; ticks: number } | null {
    if (b[i] !== 0x0b || b[i + 1] !== 0x77) return null;
    const fscod = b[i + 4]! >> 6;
    if (b[i + 5]! >> 3 > 10) { // E-AC-3
        const size = ((((b[i + 2]! & 7) << 8) | b[i + 3]!) + 1) * 2, second = (b[i + 4]! >> 4) & 3;
        const rate = fscod === 3 ? RATES[second]! / 2 : RATES[fscod]!, blocks = fscod === 3 ? 6 : [1, 2, 3, 6][second]!;
        const main = (b[i + 2]! >> 6) !== 1 && ((b[i + 2]! >> 3) & 7) === 0;
        return size > 6 && rate ? { size, ticks: main ? blocks * 256 * HZ / rate : 0 } : null;
    }
    const code = b[i + 4]! & 0x3f, kbps = AC3_KBPS[code >> 1], rate = RATES[fscod];
    if (!kbps || !rate) return null;
    const words = rate === 44100 ? Math.floor(kbps * 1000 * 96 / 44100) + (code & 1) : kbps * 96000 / rate;
    return { size: words * 2, ticks: 1536 * HZ / rate };
}

const middleOf = (list: number[]): number => [...list].sort((x, y) => x - y)[list.length >> 1]!;

/** Counts how long the frames that start in a run of bytes sound; a frame may go on in the next packet. */
class Frames {
    declare rest: Buffer;
    declare skip: number;
    constructor() { this.rest = Buffer.alloc(0); this.skip = 0; }
    add(bytes: Buffer): number {
        const b = this.rest.length ? Buffer.concat([this.rest, bytes]) : bytes;
        let i = this.skip, ticks = 0;
        while (i + 6 <= b.length) {
            const frame = frameAt(b, i);
            if (frame) { ticks += frame.ticks; i += frame.size; } else i++;
        }
        this.skip = Math.max(0, i - b.length);
        this.rest = Buffer.from(b.subarray(Math.min(i, b.length)));
        return ticks;
    }
}

/** The latest decode time of a program's picture, and how many times it has moved. */
interface Picture { time: number | null; moves: number }

/** One Dolby stream (a packet id): a feed can carry two, and can change ids. */
class Sound {
    declare found: () => void;
    declare frames: Frames;
    /** Its latest stamp, the length of the frames since, and the last steps between stamps, each with the length of its frames. */
    declare stamp: number | null; declare length: number; declare steps: { by: number; length: number }[];
    /** The picture's `moves` when it was last held against it, how far from the picture it last was, and is while its clock is right. */
    declare judged: number; declare near: number[]; declare agreed: number | null;
    /** Timed by the picture: when the next packet plays, when the last one did, and how far from the picture the latest were and should be. */
    declare timing: boolean; declare next: number; declare written: number; declare slips: number[]; declare usual: number | null;
    constructor(found: () => void) {
        this.found = found; this.frames = new Frames(); this.stamp = null; this.length = 0; this.steps = [];
        this.judged = -1; this.near = []; this.agreed = null; this.timing = false; this.next = 0; this.written = 0; this.slips = []; this.usual = null;
    }

    add(bytes: Buffer): void {
        const ticks = this.frames.add(bytes);
        this.length += ticks; this.next += ticks;
    }

    /** `head` is the header of a packet with a time: is its clock its own, and if so, when does it really play? */
    start(head: Buffer, picture: Picture | undefined): void {
        const stamp = readTime(head, 9);
        const by = this.stamp === null ? 0 : apart(stamp, this.stamp);
        if (by !== 0 && this.length > 0) this.steps = [...this.steps, { by, length: this.length }].slice(-STAMPS);
        this.stamp = stamp; this.length = 0;
        if (picture && picture.time !== null && picture.moves !== this.judged) { // a picture that stands still says nothing
            this.judged = picture.moves;
            if (!this.timing) this.judge(apart(stamp, picture.time), picture.time);
            if (this.timing) this.follow(picture.time);
        }
        if (!this.timing) return;
        this.written = this.next;
        writeTime(head, 9, this.next);
        if (head[7]! & 0x40) writeTime(head, 14, this.next);
    }

    /** The picture is at `picture`, and beside it this sound says it plays `said` from it. */
    judge(said: number, picture: number): void {
        const slow = this.steps.filter(s => s.by < s.length * 0.9).length, sum = (of: 'by' | 'length'): number => this.steps.reduce((n, s) => n + s[of], 0);
        if (Math.abs(said) > APART && slow >= WRONG && sum('by') < sum('length') * 0.9) {
            this.timing = true;
            this.usual = this.agreed; // it stays as far from the picture as it was
            this.next = this.written = picture + (this.usual ?? 0);
            this.found();
            return;
        }
        this.near = Math.abs(said) < APART && slow < WRONG ? [...this.near, said].slice(-WINDOW) : [];
        if (this.near.length === WINDOW) this.agreed = middleOf(this.near); // not from one packet at a jump
    }

    /** Keeps it as far from the picture as this feed sends it. */
    follow(picture: number): void {
        const slip = apart(this.next, picture), usual = this.usual ?? 0;
        if (Math.abs(slip - usual) > JUMP) { this.next = picture + usual; this.slips = []; return; }
        this.slips.push(slip);
        if (this.slips.length < WINDOW) return;
        const middle = middleOf(this.slips);
        this.slips.shift();
        this.usual ??= middle;
        if (Math.abs(this.usual - middle) <= SLIP) return;
        // later at once; earlier only as far as the packet before: ffmpeg takes a step back for a jump of the whole feed
        const by = Math.max(this.usual - middle, Math.min(0, apart(this.written, this.next)));
        this.next += by;
        this.slips = this.slips.map(s => s + by);
    }
}

export class SoundClock extends Transform {
    declare carry: Buffer; declare synced: boolean; declare broken: boolean; declare sounds: Map<number, Sound>; declare found: (pid: number) => void;
    /** Sounds timed by the picture before a table named them: told once one does. */ declare untold: Set<number>;
    /** What the tables say of each packet id: its program and its kind (a feed can carry several programs, each with a clock of its own). */
    declare streams: Map<number, { program: number; kind: number; audio: boolean }>;
    /** Each program's picture; 0 until a table says. */
    declare pictures: Map<number, Picture>;
    /** When the packet that waits for what comes after it began to. */
    declare waitingSince: number | null; declare now: () => number;

    /** `onFound` is called for each sound that is timed by the picture, as it begins; `first`: it is the feed's first sound, the one a finished recording has. */
    constructor(onFound?: (first: boolean) => void) {
        super({ highWaterMark: 16 * 1024 }); // what ffmpeg has not read waits in the feed, which counts and bounds it
        this.carry = Buffer.alloc(0); this.synced = false; this.broken = false; this.sounds = new Map(); this.streams = new Map(); this.pictures = new Map();
        this.waitingSince = null; this.now = () => performance.now();
        this.untold = new Set();
        this.found = pid => { if (this.streams.has(pid)) onFound?.(this.isFirst(pid)); else this.untold.add(pid); };
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
        if (this.broken) return done(null, chunk);
        const data = Buffer.concat([this.carry, chunk]); // a copy: the feed's other readers share the chunk
        try {
            const ready = this.pass(data);
            this.carry = Buffer.from(data.subarray(ready)); // what is not a whole packet waits
            this.push(data.subarray(0, ready));
        } catch (err) { // never costs the recording
            this.broken = true;
            console.warn(`[Recordings] The sound's clock could not be followed (${(err as Error).message}); the feed goes on as it is`);
            this.push(data);
        }
        done();
    }
    override _flush(done: TransformCallback): void {
        if (!this.broken) this.push(this.carry);
        done();
    }

    /** Sets the times of the Dolby sound in `b` right; how much of it is done with. */
    pass(b: Buffer): number {
        let i = 0;
        while (i + TS_PACKET <= b.length) {
            if (!this.synced) { // two in a row: a sync byte can be any byte of a packet
                if (i + TS_PACKET >= b.length) break;
                this.synced = b[i] === SYNC && b[i + TS_PACKET] === SYNC;
            } else this.synced = b[i] === SYNC;
            if (!this.synced) i++;
            else if (this.packet(b, i)) { this.waitingSince = null; i += TS_PACKET; } else break;
        }
        return i;
    }

    /** One packet; false when it has to wait for what comes after it. */
    packet(b: Buffer, i: number): boolean {
        const pid = ((b[i + 1]! & 0x1f) << 8) | b[i + 2]!, at = payloadAt(b, i), end = i + TS_PACKET;
        if (at >= end) return true; // no payload, or a scrambled one
        const starts = (b[i + 1]! & 0x40) !== 0;
        if (starts && b[at] === 0 && b[at + 1] === 2) this.readProgram(b, at + 1, end);
        let sound = this.sounds.get(pid);
        if (!starts) {
            sound?.add(b.subarray(at, end)); // the rest of a split header is skipped like any bytes between frames
            return true;
        }
        if (end - at > 3 && (b[at] !== 0 || b[at + 1] !== 0 || b[at + 2] !== 1)) return true;
        if (end - at > 3 && (b[at + 3]! & 0xf0) === 0xe0) { this.seePicture(b, at, end, pid); return true; }
        if (end - at > 3 ? b[at + 3] !== 0xbd : !sound) return true;

        // a packet of sound: its header, and the first two bytes after it, are nearly always whole in this packet
        const whole = end - at >= 9 && at + 9 + b[at + 8]! + 2 <= end;
        const where = whole ? null : this.gather(b, i, pid);
        if (!whole && !where && this.mayWait(b.length - i)) return false;
        if (!whole && !where?.length) { sound?.add(b.subarray(at, end)); return true; } // its rest was lost
        const head = where ? Buffer.from(where.map(q => b[q]!)) : b.subarray(at, end), length = 9 + head[8]!;
        const picture = this.pictureOf(pid), timed = hasTimes(head);
        if (!sound) {
            if (head[length] !== 0x0b || head[length + 1] !== 0x77) return true;
            sound = new Sound(() => this.found(pid));
            if (timed && picture && picture.time !== null && Math.abs(apart(readTime(head, 9), picture.time)) > APART) { // told apart from its first packet
                const steps = this.lookAhead(b, i, pid);
                if (!steps && this.mayWait(b.length - i)) return false;
                sound.steps = steps ?? [];
            }
            this.sounds.set(pid, sound);
        }
        if (timed) {
            sound.start(head, picture);
            where?.forEach((q, n) => { b[q] = head[n]!; });
        }
        sound.add(b.subarray(Math.min(at + length, end), end));
        return true;
    }

    /** Whether no other sound comes before this one in the tables (as ffmpeg orders them). Private data is sound when the table or its bytes say so. */
    isFirst(pid: number): boolean {
        for (const [id, { audio }] of this.streams) {
            if (id === pid) return true;
            if (audio || this.sounds.has(id)) return false;
        }
        return true;
    }

    mayWait(bytes: number): boolean {
        this.waitingSince ??= this.now();
        return bytes <= WAIT_BYTES && this.now() - this.waitingSince < WAIT_MS;
    }

    /** The picture a stream is held against. One the tables did not reach has the feed's only picture, or none. */
    pictureOf(pid: number): Picture | undefined {
        const stream = this.streams.get(pid);
        if (stream) return this.pictures.get(stream.program);
        return this.pictures.size === 1 ? [...this.pictures.values()][0] : undefined;
    }

    /** The next STAMPS steps between this stream's stamps; none when they cannot be told, null when `b` does not hold them all yet. */
    lookAhead(b: Buffer, i: number, pid: number): Sound['steps'] | null {
        const sound = new Sound(() => {});
        let starts = 0;
        for (let k = i; k + TS_PACKET <= b.length; k += TS_PACKET) {
            if (b[k] !== SYNC || starts > 4 * STAMPS) return [];
            if ((((b[k + 1]! & 0x1f) << 8) | b[k + 2]!) !== pid) continue;
            if (b[k + 1]! & 0x40) {
                const where = this.gather(b, k, pid);
                if (!where) return null;
                starts++;
                const head = Buffer.from(where.map(q => b[q]!));
                if (head.length && hasTimes(head)) sound.start(head, undefined);
                if (sound.steps.length === STAMPS) return sound.steps;
            }
            sound.add(b.subarray(Math.min(payloadAt(b, k), k + TS_PACKET), k + TS_PACKET));
        }
        return null;
    }

    /**
     * Where in `b` each byte is of a header that goes on in the stream's next packets, with two bytes after it; none when some of it
     * was lost, null when it is not all there yet. */
    gather(b: Buffer, i: number, pid: number): number[] | null {
        const where: number[] = [];
        let need = 9;
        for (let k = i; k + TS_PACKET <= b.length; k += TS_PACKET) {
            if (b[k] !== SYNC) return [];
            if ((((b[k + 1]! & 0x1f) << 8) | b[k + 2]!) !== pid) continue;
            if (k > i && b[k + 1]! & 0x40) return [];
            for (let q = payloadAt(b, k); q < k + TS_PACKET; q++) {
                where.push(q);
                if (where.length === 9) need = 9 + b[q]! + 2;
                if (where.length === need) return where;
            }
        }
        return null;
    }

    /** A program's table (PMT) at `t`: which packet ids are its own. What does not fit in its first packet stays unknown. */
    readProgram(b: Buffer, t: number, end: number): void {
        if (t + 12 > end || (b[t + 1]! & 0xc0) !== 0x80 || !(b[t + 5]! & 1)) return;
        const program = (b[t + 3]! << 8) | b[t + 4]!, last = Math.min(end, t + 3 + (((b[t + 1]! & 0x0f) << 8) | b[t + 2]!) - 4);
        const early = this.pictures.get(0);
        if (early && !this.pictures.has(program)) { this.pictures.delete(0); this.pictures.set(program, early); } // seen before the first table
        const listed: Set<number> = new Set();
        let q = t + 12 + (((b[t + 10]! & 0x0f) << 8) | b[t + 11]!);
        while (q + 5 <= last) {
            const pid = ((b[q + 1]! & 0x1f) << 8) | b[q + 2]!, kind = b[q]!, next = q + 5 + (((b[q + 3]! & 0x0f) << 8) | b[q + 4]!), was = this.streams.get(pid);
            if (was && (was.program !== program || was.kind !== kind)) this.sounds.delete(pid); // another stream now: it starts afresh
            this.streams.set(pid, { program, kind, audio: AUDIO.has(kind) || (kind === 0x06 && saysSound(b.subarray(q + 5, Math.min(last, next)))) });
            listed.add(pid);
            q = next;
        }
        if (q === last && last < end) for (const [pid, { program: of }] of this.streams) if (of === program && !listed.has(pid)) this.streams.delete(pid); // the whole table was here
        for (const pid of this.untold) if (this.streams.has(pid)) { this.untold.delete(pid); this.found(pid); }
    }

    seePicture(b: Buffer, at: number, end: number, pid: number): void {
        const flags = at + 14 <= end ? b[at + 7]! >> 6 : 0;
        if (flags < 2 || (flags === 3 && at + 19 > end)) return;
        const program = this.streams.get(pid)?.program ?? 0, time = readTime(b, flags === 3 ? at + 14 : at + 9);
        const picture = this.pictures.get(program) ?? { time: null, moves: 0 };
        if (time !== picture.time) picture.moves++;
        picture.time = time;
        this.pictures.set(program, picture);
    }
}

/** Whether a stream's descriptors in a table say that its private data is sound: AC-3, E-AC-3, DTS, AAC or AC-4. */
function saysSound(d: Buffer): boolean {
    for (let i = 0; i + 2 <= d.length; i += 2 + d[i + 1]!) {
        if ([0x6a, 0x7a, 0x7b, 0x7c].includes(d[i]!) || (d[i] === 0x7f && [0x0e, 0x15].includes(d[i + 2]!))) return true;
        if (d[i] === 0x05 && /^(AC-3|EAC3|AC-4|DTS)/.test(d.toString('latin1', i + 2, i + 6))) return true;
    }
    return false;
}

/** Whether a PES header holds a time, and the decode time beside it when it says so. */
function hasTimes(head: Buffer): boolean {
    const times = head[7]! >> 6;
    return (times === 2 && head[8]! >= 5) || (times === 3 && head[8]! >= 10);
}

/** Where a packet's payload starts; past its end when it has none or is scrambled. */
function payloadAt(b: Buffer, i: number): number {
    const flags = b[i + 3]!;
    if (!(flags & 0x10) || (flags & 0xc0)) return i + TS_PACKET;
    return flags & 0x20 ? i + 5 + b[i + 4]! : i + 4;
}
