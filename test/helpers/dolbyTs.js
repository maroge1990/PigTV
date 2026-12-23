// MPEG-TS with Dolby sound whose times a test chooses (#549).
const readTime = (b, q) => ((b[q] >> 1) & 7) * 2 ** 30 + (b[q + 1] << 22) + ((b[q + 2] >> 1) << 15) + (b[q + 3] << 7) + (b[q + 4] >> 1);
function writeTime(b, q, time) {
    const t = ((Math.round(time) % 2 ** 33) + 2 ** 33) % 2 ** 33;
    b[q] = (b[q] & 0xf0) | (Math.floor(t / 2 ** 30) << 1) | 1;
    b[q + 1] = (t >> 22) & 255; b[q + 2] = ((t >> 14) & 0xfe) | 1; b[q + 3] = (t >> 7) & 255; b[q + 4] = ((t << 1) & 0xfe) | 1;
}
/** Where the PES a packet starts begins, or -1. */
function pesAt(b, i) {
    if (!(b[i + 1] & 0x40) || !(b[i + 3] & 0x10)) return -1;
    const at = b[i + 3] & 0x20 ? i + 5 + b[i + 4] : i + 4;
    return at + 14 <= i + 188 && b.readUIntBE(at, 3) === 1 ? at : -1;
}
const isSound = (b, at) => b[at + 3] === 0xbd, isPicture = (b, at) => (b[at + 3] & 0xf0) === 0xe0;

/**
 * `ts` with sound packet n, `t` seconds after the first, at sound(n, t) seconds after it (null: left out; 'twice': as it is, and
 * sent again), and every picture `picture` seconds later. The packets' own counters are kept whole.
 */
function restamped(ts, sound, picture = 0) {
    const b = Buffer.from(ts), out = [];
    let first = null, n = 0, pid = -1, count = 0, mine = [], again = false, drop = false;
    const send = () => { for (const p of again ? [...mine, ...mine.map(p => Buffer.from(p))] : mine) { p[3] = (p[3] & 0xf0) | (count++ & 15); out.push(p); } mine = []; };
    for (let i = 0; i + 188 <= b.length; i += 188) {
        const p = b.subarray(i, i + 188), at = pesAt(p, 0), own = p.readUInt16BE(1) & 0x1fff;
        if (at > 0 && isPicture(p, at)) for (const q of p[at + 7] >> 6 === 3 ? [at + 9, at + 14] : [at + 9]) writeTime(p, q, readTime(p, q) + picture * 90000);
        if (at > 0 && isSound(p, at)) {
            send();
            pid = own;
            const was = readTime(p, at + 9);
            first ??= was;
            const to = sound(n++, (was - first) / 90000);
            drop = to === null; again = to === 'twice';
            if (typeof to === 'number') writeTime(p, at + 9, first + to * 90000);
        }
        if (own !== pid) out.push(p); else if (!drop) { if (again) mine.push(p); else { p[3] = (p[3] & 0xf0) | (count++ & 15); out.push(p); } }
    }
    send();
    return Buffer.concat(out);
}
/** Every time in `ts`, in seconds: { sound, picture }. */
function timesOf(ts) {
    const sound = [], picture = [];
    for (let i = 0; i + 188 <= ts.length; i += 188) {
        const at = pesAt(ts, i);
        if (at > 0 && isSound(ts, at)) sound.push(readTime(ts, at + 9) / 90000);
        else if (at > 0 && isPicture(ts, at)) picture.push(readTime(ts, ts[at + 7] >> 6 === 3 ? at + 14 : at + 9) / 90000);
    }
    return { sound, picture };
}
/**
 * `seconds` of a small feed made by hand: a picture packet every 40 ms, and a sound packet of three 32 ms E-AC-3 frames every 96 ms, at sound(n) seconds
 * (null: left out). `pat` makes a packet to send every 400 ms. `shows(ms)` false leaves a picture out, `pictureAt(ms)` is its time; `ptsAhead`
 * seconds more is its display time, with the decode time beside it, in the sound too; `ids` are the packet ids of picture and sound. */
function handmade(seconds, sound, pat, { shows = () => true, pictureAt = ms => 10 + ms / 1000, ptsAhead = null, ids = [256, 257] } = {}) {
    const out = [], counts = {};
    const pes = (pid, id, time, body) => {
        const p = Buffer.alloc(188, 0xff);
        p[0] = 0x47; p.writeUInt16BE(0x4000 | pid, 1);
        counts[pid] = (counts[pid] ?? -1) + 1;
        const head = Buffer.from(ptsAhead === null ? [0, 0, 1, id, 0, 0, 0x80, 0x80, 5, 0x21, 0, 1, 0, 1] : [0, 0, 1, id, 0, 0, 0x80, 0xc0, 10, 0x31, 0, 1, 0, 1, 0x11, 0, 1, 0, 1]);
        writeTime(head, 9, (time + (id === 0xe0 ? ptsAhead ?? 0 : 0)) * 90000);
        if (ptsAhead !== null) writeTime(head, 14, time * 90000);
        const pad = 184 - head.length - body.length;
        p[3] = 0x30 | (counts[pid] & 15); p[4] = pad - 1; if (pad > 1) p[5] = 0;
        head.copy(p, 4 + pad); body.copy(p, 4 + pad + head.length);
        out.push(p);
    };
    const frame = Buffer.alloc(40); // 48 kHz, six blocks, 40 bytes
    frame.set([0x0b, 0x77, 0, 19, 0x34, 0x80]);
    for (let ms = 0, n = 0; ms < seconds * 1000; ms += 8) {
        if (pat && ms % 400 === 0) out.push(pat());
        if (ms % 40 === 0 && shows(ms)) pes(ids[0], 0xe0, pictureAt(ms), Buffer.alloc(100, 1));
        const at = ms % 96 === 0 ? sound(n++) : null;
        if (at !== null) pes(ids[1], 0xbd, at, Buffer.concat([frame, frame, frame]));
    }
    return Buffer.concat(out);
}
module.exports = { restamped, timesOf, handmade };
