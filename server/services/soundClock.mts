import { Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';
/**
 * #549: Dolby sound stamped by a clock of its own is timed by the picture instead, before ffmpeg reads the feed. One provider's
 * 9 Gem (raw capture, 23 Dec 2026) stamps its sound 26 hours from the picture and at two thirds of its speed. ffmpeg keeps one
 * offset per input, so it pulls every sound packet back to the one before it: a recording's sound came out a third as long as
 * its picture, and no -dts_delta_threshold cures that. Only the frames' own length and their place in the stream can be trusted.
 *
 * So each sound packet (PES) starts where the frames before it end. That alone slips when frames are lost (0.5% of them in a
 * 4-minute recording, 1.3 s), so the sound is also held against the picture that arrives beside it: more than SLIP away, over a
 * few seconds, and it is moved: later when sound is missing, and packets are left out when there is too much of it. A jump
 * of the picture's clock, or a gap in the sound, moves it at once.
 *
 * A feed whose clocks agree passes byte for byte. 188-byte packets; Dolby is private stream 1 whose payload starts with 0x0b77.
 */

const TS_PACKET = 188, SYNC = 0x47, HZ = 90000, WRAP = 2 ** 33;
/**
 * Clocks this far apart are two clocks (a feed's sound and picture sit within a second or two of each other). So are two that part by DRIFT
 * within SPAN of picture without a jump: they run at different speeds. A wrong clock can come near the right one and pass it (this one does
 * 38 minutes in), so they are one again only when they stay as they are, this near each other, for a whole SPAN.
 */
const APART = 60 * HZ, TOGETHER = 10 * HZ, SPAN = 20 * HZ, DRIFT = 2 * HZ, STEADY = 0.5 * HZ;
/** A sound this far from the picture is not taken for how the feed sends it. */
const USUAL_MOST = 3 * HZ;
/** How long they must stay apart once both have run together: at a splice one of them jumps before the other. */
const SETTLE = 3 * HZ;
/** The slip that is corrected, measured as the middle of the last WINDOW packets, and the one that is a jump. */
const SLIP = 0.15 * HZ, WINDOW = 31, JUMP = 1.5 * HZ;
const AC3_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
const RATES = [48000, 44100, 32000];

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
function frameAt(b: Buffer, i: number): { size: number; ticks: number } | null {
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

/** The latest decode time of the picture, and how much of it has gone by (jumps left out). */
interface Picture { time: number | null; gone: number }

/** One Dolby stream (a packet id): a feed can carry two, and can change ids. */
class Sound {
    declare picture: Picture; declare found: () => void;
    /** Since when (`gone`) its clock has been apart from the picture's; how far from the picture it was while they agreed. */
    declare apartSince: number | null; declare agreed: number | null;
    /** Its distance from the picture at the start of a SPAN, when that was, and the latest. */
    declare mark: { said: number; gone: number } | null; declare last: number;
    declare near: boolean; declare timing: boolean; declare next: number; declare frames: Frames; declare slips: number[]; declare usual: number | null;
    /** Packets are being left out until the picture has caught up, from no further than `most` ahead of it. */
    declare dropping: boolean; declare most: number; declare dropped: number;
    constructor(picture: Picture, found: () => void) {
        this.picture = picture; this.found = found; this.apartSince = null; this.agreed = null; this.mark = null; this.last = 0;
        this.near = false; this.timing = false; this.next = 0; this.frames = new Frames(); this.slips = []; this.usual = null;
        this.dropping = false; this.most = JUMP; this.dropped = 0;
    }

    /** One of its packets, its payload from `data`; false when it is to be left out. */
    packet(b: Buffer, i: number, data: number, end: number): boolean {
        if (this.timing && this.dropping) { this.dropped++; return false; }
        if (this.timing) this.next += this.frames.add(b.subarray(Math.min(data, end), end));
        if (this.dropped) b[i + 3] = (b[i + 3]! & 0xf0) | ((b[i + 3]! - this.dropped) & 0x0f); // the count of packets goes on without a hole
        return true;
    }

    /** A packet with a time starts at `at`: is its clock the picture's, and if not, when does it really play? */
    start(b: Buffer, at: number): void {
        const picture = this.picture.time;
        if (picture === null) return;
        const said = apart(readTime(b, at + 9), picture), off = Math.abs(said);
        const speed = this.compare(said);
        if (this.timing ? off < TOGETHER && speed === 'same' : off < APART && speed !== 'other') {
            if (speed === 'same') this.agreed = Math.abs(said) < USUAL_MOST ? said : null; // proven over a whole SPAN
            this.near = true; this.apartSince = null; this.timing = false; this.dropping = false;
            return;
        }
        if (!this.timing) {
            this.apartSince ??= this.picture.gone;
            if (this.near && speed !== 'other' && this.picture.gone - this.apartSince < SETTLE) return;
            this.timing = true;
            this.usual = this.agreed; // it stays as far from the picture as it was
            this.next = picture + (this.usual ?? 0); this.frames = new Frames(); this.slips = [];
            // ffmpeg takes sound that steps back a little for a jump of the whole feed, and the picture moves with it: wait for the picture instead
            if (this.near && off < APART && said > (this.usual ?? 0)) { this.next = picture + said; this.dropping = true; this.most = said + JUMP; }
            this.found();
        }
        const slip = apart(this.next, picture);
        this.dropping = this.dropping && slip > this.usual! && slip - this.usual! <= this.most; // until the picture has caught up
        if (this.dropping) return;
        if (Math.abs(slip - (this.usual ?? 0)) > JUMP) this.move(this.usual ?? 0);
        else {
            this.slips.push(slip);
            if (this.slips.length === WINDOW) {
                const middle = [...this.slips].sort((x, y) => x - y)[WINDOW >> 1]!;
                this.slips.shift();
                this.usual ??= middle; // how far ahead of the sound this feed sends its picture
                if (this.usual - middle > SLIP) this.move(slip + this.usual - middle);
                else if (middle - this.usual > SLIP) { this.dropping = true; this.most = JUMP; this.slips = []; return; }
            }
        }
        writeTime(b, at + 9, this.next);
        if (b[at + 7]! & 0x40) writeTime(b, at + 14, this.next);
    }

    /** Does its clock run at the picture's speed? 'other' as soon as it is clear, 'same' at the end of each SPAN without a jump. */
    compare(said: number): 'same' | 'other' | null {
        const { gone } = this.picture, jumped = Math.abs(apart(said, this.last)) > STEADY;
        this.last = said;
        if (!this.mark || jumped) { this.mark = { said, gone }; return null; }
        const parted = Math.abs(apart(said, this.mark.said));
        if (parted > DRIFT) { this.mark = { said, gone }; return 'other'; }
        if (gone - this.mark.gone < SPAN) return null;
        this.mark = { said, gone };
        return parted < STEADY ? 'same' : null;
    }

    /** It plays from here on `slip` from the picture beside it. */
    move(slip: number): void {
        this.next = this.picture.time! + slip;
        this.slips = [];
    }
}

export class SoundClock extends Transform {
    declare carry: Buffer; declare broken: boolean; declare picture: Picture;
    declare sounds: Map<number, Sound>; declare found: () => void;

    /** `onFound` is called once, when sound is first timed by the picture. */
    constructor(onFound?: () => void) {
        super({ highWaterMark: 16 * 1024 }); // what ffmpeg has not read waits in the feed, which counts and bounds it
        this.carry = Buffer.alloc(0); this.broken = false; this.picture = { time: null, gone: 0 }; this.sounds = new Map();
        let told = false;
        this.found = () => { if (!told) { told = true; onFound?.(); } };
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
        if (this.broken) return done(null, chunk);
        try { this.read188(chunk); } catch (err) { // never costs the recording
            this.broken = true;
            console.warn(`[Recordings] The sound's clock could not be followed (${(err as Error).message}); the feed goes on as it is`);
            this.push(this.carry); // the chunk is in it
        }
        done();
    }
    override _flush(done: TransformCallback): void {
        if (!this.broken) this.push(this.carry);
        done();
    }

    read188(chunk: Buffer): void {
        const data = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
        let from = 0;
        while (from + TS_PACKET < data.length && !(data[from] === SYNC && data[from + TS_PACKET] === SYNC)) from++;
        const end = from + Math.floor((data.length - from) / TS_PACKET) * TS_PACKET;
        this.carry = data; // all of it goes on as it is should pass() fail
        const ready = this.pass(Buffer.from(data.subarray(0, end)), from); // a copy: the feed's other readers share these bytes
        this.carry = Buffer.from(data.subarray(end)); // what is not a whole packet waits
        this.push(ready);
    }

    /** `b` with its Dolby sound's times set right; the packets of sound that is too much are taken out. */
    pass(b: Buffer, from: number): Buffer {
        const keep: Buffer[] = [];
        let kept = 0;
        for (let i = from; i + TS_PACKET <= b.length;) {
            if (b[i] !== SYNC) { i++; continue; }
            if (!this.packet(b, i)) { keep.push(b.subarray(kept, i)); kept = i + TS_PACKET; }
            i += TS_PACKET;
        }
        return keep.length ? Buffer.concat([...keep, b.subarray(kept)]) : b;
    }

    /** One packet; false when it is to be left out. */
    packet(b: Buffer, i: number): boolean {
        const head = b[i + 3]!, pid = ((b[i + 1]! & 0x1f) << 8) | b[i + 2]!, end = i + TS_PACKET;
        const at = head & 0x20 ? i + 5 + b[i + 4]! : i + 4;
        if (!(head & 0x10) || (head & 0xc0) || at >= end) return true; // no payload, or a scrambled one
        const starts = (b[i + 1]! & 0x40) !== 0 && at + 14 <= end && b[at] === 0 && b[at + 1] === 0 && b[at + 2] === 1;
        if (starts && (b[at + 3]! & 0xf0) === 0xe0) this.seePicture(b, at, end);
        let sound = this.sounds.get(pid), data = at;
        if (starts && b[at + 3] === 0xbd) {
            const flags = b[at + 7]! >> 6;
            data = at + 9 + b[at + 8]!;
            if (!sound && data + 2 <= end && b[data] === 0x0b && b[data + 1] === 0x77) this.sounds.set(pid, sound = new Sound(this.picture, this.found));
            if (sound && (flags === 2 || (flags === 3 && at + 19 <= end))) sound.start(b, at);
        }
        return sound ? sound.packet(b, i, data, end) : true;
    }

    seePicture(b: Buffer, at: number, end: number): void {
        const flags = b[at + 7]! >> 6;
        if (flags < 2 || (flags === 3 && at + 19 > end)) return;
        const time = readTime(b, flags === 3 ? at + 14 : at + 9), step = this.picture.time === null ? 0 : apart(time, this.picture.time);
        if (step > 0 && step < HZ) this.picture.gone += step;
        this.picture.time = time;
    }
}
