/**
 * Finds the advert breaks in a finished recording from its key frames and its sound. Used only by adBreaksChild.mts, in a
 * process of its own; nothing here touches a file.
 *
 * A broadcaster's own marks (its logo, a score box) stay in one place on the screen and go during adverts. So:
 *  1. Marks: edges that lie in the same place, pointing the same way, through a 20 minute stretch, grouped into boxes.
 *  2. How strongly each mark shows in every key frame. One that never goes for adverts itself and shows through those the other
 *     marks tell of (a second logo some channels keep up) says nothing, and is left out.
 *  3. A break: 50 s to 11 min inside a stretch without any useful mark, where most pictures differ from the one before, from the
 *     first to the last of at least 3 cut points (the sound gone altogether, a black picture) that follow each other as adverts
 *     do. The logo gone is not enough: it also goes for a studio, and a score box alone goes for half-time and rain.
 *  4. Or: at least a minute of the picture shrunk a little between narrow black sides, which is how some channels show their
 *     adverts, logo and all. Always the same width, even on both sides, at least 6 times with
 *     3 cut points inside (each needs 2), and a full screen in between: a film has its sides all the time, and most have far wider ones.
 * A missed break costs a press of a button, a wrong one a part of a game: in doubt there is no break.
 *
 * It says "not judged" when it has nothing to go by (too short to learn a mark, no mark that ever goes, no sound): Comskip
 * is asked then. The limits come from six recordings (24 Dec 2026): docs/architecture/recording.md.
 */
import zlib from 'node:zlib';

export interface Span { start: number; end: number }
export interface Verdict { judged: boolean; why?: string; breaks: Span[] }

export const WIDTH = 384;
export const HEIGHT = 216;
export const FRAME_BYTES = WIDTH * HEIGHT;
export const SOUND_RATE = 11025; // the lowest FLV carries as plain samples
export const SOUND_STEP = Math.floor(SOUND_RATE / 10); // one loudness reading per 0.1 s
const MAX_HOURS = 48; // a time past this is a broken stamp
const DIRECTIONS = 15; // with "no edge", half a byte
const BORDER = 4;
const WINDOW_SEC = 1200, WINDOW_STEP = 600, SAMPLE_SEC = 11, MIN_SAMPLES = 40;
const MIN_BREAK = 50, MIN_SHRUNK = 60, MAX_BREAK = 660, MIN_CUT_RATE = 0.4, MIN_CUT_POINTS = 3;
const MIN_SHRINKS = 6, MIN_SHRUNK_CUTS = 2;
const MIN_SIDE = 5, MAX_SIDE = 16;
const MAX_UNTOLD = 30;
const MIN_PROGRAMME = 3.5; // from the first to the last of the pictures that show it: 3, or 2 where they are far apart
const FILM_SEC = 3600; // an hour in which most pictures do not reach the edges is a film with sides of its own, not a channel's adverts
const AD_SPACING = 65; // no advert is longer, so between two of them the sound goes at least this often
const AD_LENGTH = 40;  // and on average they are shorter than this
const MAX_SHARE = 0.5; // more of a recording than this called adverts: the marks were not the broadcaster's
const MAX_FRAME_GAP = 6; // key frames further apart than this cannot place a break

const COS = Float32Array.from({ length: DIRECTIONS + 1 }, (_, k) => Math.cos((k - 1) * 2 * Math.PI / DIRECTIONS));
const SIN = Float32Array.from({ length: DIRECTIONS + 1 }, (_, k) => Math.sin((k - 1) * 2 * Math.PI / DIRECTIONS));
COS[0] = SIN[0] = 0; // 0: no edge there

interface Window { from: number; samples: number; last: number; x: Float32Array; y: Float32Array }
interface Mark { box: [number, number, number, number]; size: number; at: Int32Array; x: Float32Array; y: Float32Array }

export const median = (values: ArrayLike<number>): number => {
    const s = Float64Array.from(values).sort();
    const m = s.length >> 1;
    return s.length === 0 ? 0 : s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** The stretches [from, to) where `on` holds. */
function runs(length: number, on: (i: number) => boolean): [number, number][] {
    const out: [number, number][] = [];
    let from = -1;
    for (let i = 0; i <= length; i++) {
        const now = i < length && on(i);
        if (now && from < 0) from = i;
        if (!now && from >= 0) { out.push([from, i]); from = -1; }
    }
    return out;
}

/** The share of `on` among the `size` values around each place; past an end the values are mirrored. */
function shareAround(on: Uint8Array, size: number): Float32Array {
    const n = on.length, before = size >> 1;
    const at = (i: number): number => { const p = ((i % (2 * n)) + 2 * n) % (2 * n); return on[p < n ? p : 2 * n - 1 - p]!; };
    const out = new Float32Array(n);
    let sum = 0;
    for (let i = -before; i < size - before; i++) sum += at(i);
    for (let i = 0; i < n; i++) { out[i] = sum / size; sum += at(i + size - before) - at(i - before); }
    return out;
}

/** Whether most of the 5 key frames around each one show the mark. */
const steady = (seen: Uint8Array): Uint8Array => Uint8Array.from(shareAround(seen, 5), s => (s > 0.5 ? 1 : 0));

/** Mean brightness of a part of the picture. */
function mean(p: Uint8Array, y0: number, y1: number, x0: number, x1: number, step = 1): number {
    let sum = 0, n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x += step) { sum += p[y * WIDTH + x]!; n++; }
    return sum / n;
}

/**
 * The black strips at the sides of a picture. `shrunk`: how wide they are when narrow and even; 0 when the picture reaches an edge, -1 when
 * it cannot be told (it is dark there, or they are wide). `uneven`: one is narrow and the other clearly wider, as in a split screen: how
 * wide that one is, below 0 for the left; else 0.
 */
function sides(p: Uint8Array): { shrunk: number; uneven: number } {
    const column = (x: number): number => mean(p, 10, 180, x, x + 1);
    const strip = (at: (x: number) => number): number => { let w = 0; while (w < WIDTH / 2 && column(at(w)) < 22) w++; return w; };
    const left = (x: number): number => x, right = (x: number): number => WIDTH - 1 - x;
    const sharp = (at: (x: number) => number, w: number): boolean => w < WIDTH / 2 && column(at(w + 1)) - column(at(w - 2)) >= 12;
    const l = strip(left), r = strip(right), w = Math.min(l, r);
    if (w < MIN_SIDE) return { shrunk: 0, uneven: 0 };
    if (w > MAX_SIDE || !sharp(l <= r ? left : right, w)) return { shrunk: -1, uneven: 0 };
    if (Math.abs(l - r) <= 1) return { shrunk: w, uneven: 0 };
    return { shrunk: -1, uneven: l > r ? (sharp(left, l) ? -l : 0) : sharp(right, r) ? r : 0 };
}

/** Takes the pictures and the sound as they are decoded, keeping only what the verdict needs. */
export class Watcher {
    times: number[] = [];
    changed: number[] = [];   // 1: this picture differs from the one before
    black: number[] = [];
    shrunk: number[] = [];    // both: sides()
    uneven: number[] = [];
    level: number[] = [];     // dB, one per 0.1 s; NaN where the file has no sound, which is not silence
    #now = new Uint8Array(FRAME_BYTES); // used again for every picture, as is #half: new ones pile up faster than they are cleared away
    #half = Buffer.alloc(FRAME_BYTES / 2);
    #edges: Buffer[] = [];    // each picture's edge directions, packed
    #before: Uint8Array | null = null;
    #open: Window[] = [];
    #nextWindow = 0;
    #marks: Mark[] = [];

    picture(t: number, p: Uint8Array): void {
        if (!(t < MAX_HOURS * 3600)) return;
        this.times.push(t);
        // How much of it changed, on every 4th pixel of the middle.
        const grid = new Uint8Array(38 * 84);
        for (let y = 20, k = 0; y < 172; y += 4) for (let x = 24; x < 360; x += 4) grid[k++] = p[y * WIDTH + x]!;
        let diff = 0;
        if (this.#before) for (let k = 0; k < grid.length; k++) diff += Math.abs(grid[k]! - this.#before[k]!);
        this.#before = grid;
        this.changed.push(diff / grid.length > 18 ? 1 : 0);
        this.black.push(mean(p, 8, 190, 0, WIDTH, 7) < 20 ? 1 : 0);
        const { shrunk, uneven } = sides(p);
        this.shrunk.push(shrunk);
        this.uneven.push(uneven);

        const edges = this.#now.fill(0), packed = this.#half;
        for (let y = BORDER; y < HEIGHT - BORDER; y++) {
            for (let i = y * WIDTH + BORDER, end = (y + 1) * WIDTH - BORDER; i < end; i++) {
                const a = p[i - WIDTH - 1]!, b = p[i - WIDTH + 1]!, c = p[i + WIDTH - 1]!, d = p[i + WIDTH + 1]!;
                const gx = b - a + 2 * (p[i + 1]! - p[i - 1]!) + d - c;
                const gy = c - a + 2 * (p[i + WIDTH]! - p[i - WIDTH]!) + d - b;
                if (gx * gx + gy * gy > 3600) edges[i] = 1 + (Math.round(Math.atan2(gy, gx) * DIRECTIONS / (2 * Math.PI)) + DIRECTIONS) % DIRECTIONS;
            }
        }
        for (let i = 0; i < FRAME_BYTES; i += 2) packed[i >> 1] = edges[i]! | (edges[i + 1]! << 4);
        this.#edges.push(Buffer.from(zlib.deflateRawSync(packed, { level: 1 }))); // a copy: no larger than what it holds

        for (; t >= this.#nextWindow; this.#nextWindow += WINDOW_STEP) {
            if (t < this.#nextWindow + WINDOW_SEC) this.#open.push({ from: this.#nextWindow, samples: 0, last: -Infinity, x: new Float32Array(FRAME_BYTES), y: new Float32Array(FRAME_BYTES) });
        }
        this.#open = this.#open.filter(w => { if (t < w.from + WINDOW_SEC) return true; this.#learn(w); return false; });
        for (const w of this.#open) {
            if (t - w.last < SAMPLE_SEC) continue;
            w.last = t;
            w.samples++;
            for (let i = 0; i < FRAME_BYTES; i++) { const e = edges[i]!; if (e) { w.x[i]! += COS[e]!; w.y[i]! += SIN[e]!; } }
        }
    }

    /** 16-bit mono samples at SOUND_RATE that begin at `t`. Placed by their time, never by counting: sound may start late, stop for a while or be cut anew. */
    sound(t: number, samples: Buffer): void {
        const n = samples.length >> 1, slot = Math.round(t * 10);
        if (!n || !(slot >= 0) || slot > MAX_HOURS * 36000) return;
        let sum = 0;
        for (let i = 0; i < n; i++) sum += samples.readInt16LE(i * 2) ** 2;
        while (this.level.length <= slot) this.level.push(NaN);
        const db = 20 * Math.log10(Math.sqrt(sum / n) + 1);
        if (!(this.level[slot]! >= db)) this.level[slot] = db;
    }

    /** The marks of one stretch: groups of edges that stayed where they were. */
    #learn({ samples, x, y }: Window): void {
        if (samples < MIN_SAMPLES) return;
        const held = new Uint8Array(FRAME_BYTES);
        for (let i = 0; i < FRAME_BYTES; i++) if (Math.hypot(x[i]!, y[i]!) / samples > 0.45) held[i] = 1;
        // Held edges with no more than 8 pixels between them are one mark: spread each by 4, then join what touches.
        const near = new Uint8Array(FRAME_BYTES);
        for (let i = 0; i < FRAME_BYTES; i++) if (held[i]) for (let dy = -4; dy <= 4; dy++) near.fill(1, i + dy * WIDTH - 4, i + dy * WIDTH + 5);
        const stack: number[] = [];
        for (let s = 0; s < FRAME_BYTES; s++) {
            if (!near[s]) continue;
            const at: number[] = [];
            near[s] = 0; stack.push(s);
            while (stack.length) {
                const i = stack.pop()!, cx = i % WIDTH;
                if (held[i]) at.push(i);
                for (let dy = -WIDTH; dy <= WIDTH; dy += WIDTH) for (let dx = -1; dx <= 1; dx++) {
                    const j = i + dy + dx;
                    if (cx + dx >= 0 && cx + dx < WIDTH && near[j]) { near[j] = 0; stack.push(j); }
                }
            }
            if (at.length < 25) continue;
            at.sort((a, b) => a - b);
            const xs = at.map(i => i % WIDTH);
            const box: Mark['box'] = [Math.min(...xs), Math.floor(at[0]! / WIDTH), Math.max(...xs), Math.floor(at.at(-1)! / WIDTH)];
            if (this.#marks.some(m => m.box.every((v, k) => Math.abs(v - box[k]!) < 10))) continue; // known from the stretch before
            const use = at.length <= 400 ? at : Array.from({ length: 400 }, (_, k) => at[Math.floor(k * (at.length - 1) / 399)]!);
            this.#marks.push({ box, size: at.length, at: Int32Array.from(use),
                x: Float32Array.from(use, i => x[i]! / Math.hypot(x[i]!, y[i]!)), y: Float32Array.from(use, i => y[i]! / Math.hypot(x[i]!, y[i]!)) });
        }
    }

    verdict(): Verdict { return judge(this, this.shown()); }

    /** For each mark, the pictures it shows in. */
    shown(): Uint8Array[] {
        for (const w of this.#open.splice(0)) this.#learn(w);
        const marks = this.#marks.filter(({ box }) => Math.min(box[2] - box[0], box[3] - box[1]) >= 5);
        const seen = marks.map(() => new Uint8Array(this.times.length));
        if (marks.length) this.#edges.forEach((packed, f) => {
            const edges = zlib.inflateRawSync(packed);
            marks.forEach((m, k) => {
                let sum = 0;
                for (let n = 0; n < m.at.length; n++) { const i = m.at[n]!, e = (edges[i >> 1]! >> (i & 1 ? 4 : 0)) & 15; if (e) sum += COS[e]! * m.x[n]! + SIN[e]! * m.y[n]!; }
                seen[k]![f] = sum / m.at.length > 0.35 ? 1 : 0;
            });
        });
        return seen;
    }
}

export interface Seen { times: number[]; changed: number[]; black: number[]; shrunk: number[]; uneven: number[]; level: number[] }

/** The breaks, from what was seen and heard; `marks[k][f]`: mark k shows in picture f. */
export function judge({ times, changed, black, shrunk, uneven, level }: Seen, marks: Uint8Array[]): Verdict {
    const n = times.length, end = Math.max(level.length / 10, times.at(-1) ?? 0);
    const no = (why: string): Verdict => ({ judged: false, why, breaks: [] });
    if (n < 2) return no('no pictures');
    if (!level.length) return no('no sound');
    const gap = median(times.slice(1).map((t, i) => t - times[i]!));
    if (!(gap > 0) || gap > MAX_FRAME_GAP) return no('key frames too far apart');
    const at = (i: number): number => (i < n ? times[i]! : end);

    const usual = median(level.filter(l => l === l)); // without the NaNs, which are below no limit either
    const silences = (depth: number): number[] => runs(level.length, i => level[i]! < usual - depth).filter(([a, b]) => b - a >= 2).map(([a, b]) => (a + b) / 20);
    const blacks = runs(n, i => black[i] === 1).map(([a]) => times[a]!);
    // Between adverts the sound goes altogether, or the picture is black; somebody talking only pauses.
    const cuts = [...silences(35), ...blacks].sort((a, b) => a - b);
    /** Whether most pictures between a and b differ from the one before. */
    const busy = (a: number, b: number): boolean => {
        let differ = 0, all = 0;
        for (let i = 0; i < n; i++) if (times[i]! > a + 3 && times[i]! < b - 3) { all++; differ += changed[i]!; }
        return all > 0 && differ / all >= MIN_CUT_RATE;
    };
    /**
     * The runs of adverts between a and b: cut points that follow each other as adverts do, from the first to the last. Each run
     * is a break of its own: what lies between two of them (a studio, a clip) is programme.
     */
    const adverts = (a: number, b: number): Span[] => {
        const chains: number[][] = [];
        for (const c of cuts) {
            if (c < a - 3 || c > b + 3) continue;
            const last = chains.at(-1);
            if (!last || c - last.at(-1)! > AD_SPACING) chains.push([c]); else if (c - last.at(-1)! > 5) last.push(c); else if (last.length > 1) last[last.length - 1] = c;
        }
        return chains.filter(c => c.length >= MIN_CUT_POINTS && (c.at(-1)! - c[0]!) / (c.length - 1) <= AD_LENGTH)
            .map(c => ({ start: Math.max(a, c[0]!), end: Math.min(b, c.at(-1)!) }))
            .filter(c => c.end - c.start >= MIN_BREAK && c.end - c.start <= MAX_BREAK && busy(c.start, c.end));
    };
    /** The adverts by one mark, or by several together: where none shows. */
    const without = (on: Uint8Array): Span[] => {
        const gone: Span[] = [];
        for (const [a, b] of runs(n, i => !on[i])) {
            const last = gone.at(-1);
            if (last && at(a) - last.end < 6) last.end = at(b); else gone.push({ start: at(a), end: at(b) });
        }
        return gone.flatMap(g => adverts(g.start, g.end));
    };

    const shown = marks.map(steady).filter(m => { const s = m.reduce((a, b) => a + b, 0) / n; return s > 0.05 && s < 0.97; });
    const own = shown.map(without);
    // A mark with no adverts of its own that shows through the adverts of the others stays on in adverts: no use.
    const useful = shown.filter((m, k) => {
        if (own[k]!.length) return true;
        let during = 0, stays = 0;
        for (let i = 0; i < n; i++) if (own.some(o => o.some(b => times[i]! >= b.start && times[i]! < b.end))) { during++; stays += m[i]!; }
        return stays <= during / 2;
    });
    const any = Uint8Array.from({ length: n }, (_, i) => (useful.some(m => m[i]) ? 1 : 0));
    const known = any.reduce((a, b) => a + b, 0) / n > 0.5;
    const found = known ? without(any) : [];
    const widths = shrunk.filter(w => w > 0);
    const width = median(widths);
    const small = shareAround(Uint8Array.from(shrunk, w => (w > 0 && Math.abs(w - width) <= 1 ? 1 : 0)), Math.floor(31 / gap) | 1);
    const edge = [0]; // how many pictures before each one reach an edge
    for (const w of shrunk) edge.push(edge.at(-1)! + (w === 0 ? 1 : 0));
    const filled = (a: number, b: number): boolean => (edge[b]! - edge[a]!) * 2 >= b - a;
    // A film between black sides is too dark in places to show them, so only pictures that fill the screen end a stretch. When it
    // cannot be told for longer than a moment (a night scene, but also an old clip or dark play between two breaks), none of it counts.
    const stretches: { a: number; b: number; told: boolean }[] = [];
    for (const [a, b] of runs(n, i => small[i]! > 0.5)) {
        const last = stretches.at(-1);
        if (!last || filled(last.b, a)) { stretches.push({ a, b, told: true }); continue; }
        if (at(a) - at(last.b) > MAX_UNTOLD) last.told = false;
        last.b = b;
    }
    let film = false;
    for (let a = 0, b = 0; b < n && !film; a++) {
        while (b < n && times[b]! < times[a]! + FILM_SEC) b++;
        film = !filled(a, b);
    }
    // A full screen, or a split one, is programme, however short: a stretch is cut there.
    const programme: Span[] = [];
    for (let i = 0; i < n;) {
        let j = i + 1;
        // Like the one before it: a camera that moves changes the width slowly, an advert that is dark on one side at once.
        const same = (k: number): boolean => (uneven[i] ? uneven[k]! !== 0 && Math.abs(uneven[k]! - uneven[k - 1]!) <= 5 : shrunk[k] === 0);
        if (!uneven[i] && shrunk[i] !== 0) { i = j; continue; }
        while (j < n && same(j)) j++;
        if (times[j - 1]! - times[i]! >= MIN_PROGRAMME) programme.push({ start: at(i), end: at(j) });
        i = j;
    }
    const points = cuts.filter((c, i) => !i || c - cuts[i - 1]! > 2); // a black picture in a silence is one cut point
    const cutsInside = ({ start, end: stop }: Span): number => points.filter(c => c > start && c < stop).length;
    // Each part must show by itself that it is adverts. A stretch is as long as an advert break before it is cut: a film is not one, however often it is cut.
    const shrinks = film ? [] : stretches.filter(({ a, b, told }) => told && at(b) - at(a) <= MAX_BREAK).map(({ a, b }) => {
        const parts: Span[] = [{ start: at(a), end: at(b) }];
        for (const p of programme) {
            const last = parts.at(-1)!;
            if (p.end <= last.start || p.start >= last.end) continue;
            parts.splice(-1, 1, { start: last.start, end: p.start }, { start: p.end, end: last.end });
        }
        return parts.filter(({ start, end: stop }) => stop - start >= MIN_SHRUNK && busy(start, stop));
    });
    // The channel's way with adverts, not a few old clips: often, and with several cut points. A break cut in two counts once.
    // And most are plainly adverts: a channel that also shows its replays so is left to the marks and Comskip.
    const plain = shrinks.filter(parts => parts.some(p => cutsInside(p) >= MIN_CUT_POINTS)).length;
    if (plain >= MIN_SHRINKS && plain >= shrinks.filter(parts => parts.length).length / 2) found.push(...shrinks.flat().filter(p => cutsInside(p) >= MIN_SHRUNK_CUTS));

    const breaks: Span[] = [];
    for (const f of found.sort((a, b) => a.start - b.start)) {
        const last = breaks.at(-1);
        if (last && f.start <= last.end) last.end = Math.max(last.end, f.end); else breaks.push({ ...f });
    }
    if (!known && !breaks.length) return no('no mark that goes during adverts');
    if (breaks.reduce((s, b) => s + b.end - b.start, 0) > MAX_SHARE * end) return no('too much of it looked like adverts');
    return { judged: true, breaks };
}
