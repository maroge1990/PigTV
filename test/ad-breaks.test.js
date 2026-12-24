const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Watcher, judge, WIDTH: W, HEIGHT: H } = require('../server/services/adBreaks.mts');

// The advert-break finder on made-up television: one small grey picture every 2 seconds, and its sound.
const EVERY = 2;

/** A repeatable random number, 0 to 1. */
const random = (seed) => { let s = seed; return () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; }; };
const inside = (spans, t) => spans.some(([a, b]) => t >= a && t < b);

/**
 * `seconds` of a programme with a logo at the top right. `ads`: there the logo is gone, every picture is a new one and each
 * 30 s advert ends in half a second of silence. `stay`: a second mark that is always there. `shrink`: adverts between black sides.
 * `calm`: stretches without the logo where the picture stays (an interview on a white wall).
 */
function* television({ seconds, ads = [], calm = [], logo = true, stay = false, shrink = false }) {
    const rnd = random(7);
    let scene = null;
    for (let t = 0; t < seconds; t += EVERY) {
        const ad = inside(ads, t);
        if (!scene || ad || t % 40 === 0) scene = { dx: Math.floor(rnd() * 96), dy: Math.floor(rnd() * 72), grey: Array.from({ length: 20 }, () => 40 + Math.floor(rnd() * 170)) };
        const p = Buffer.alloc(W * H);
        for (let y = 0; y < H; y++) for (let x = -scene.dx, k = Math.floor((y + scene.dy) / 72) * 5; x < W; x += 96) p.fill(scene.grey[k++], y * W + Math.max(x, 0), y * W + Math.min(x + 96, W));
        const mark = (x0, y0) => { for (let y = y0; y < y0 + 14; y++) for (let x = x0; x < x0 + 30; x++) p[y * W + x] = (x - x0) % 10 < 5 ? 255 : 0; };
        if (logo && !ad && !inside(calm, t)) mark(330, 14);
        if (stay) mark(20, 190);
        if (ad && shrink) for (let y = 0; y < H; y++) { p.fill(0, y * W, y * W + 11); p.fill(0, (y + 1) * W - 11, (y + 1) * W); }
        yield { t, p };
    }
}
function sound({ seconds, ads = [] }) {
    const b = Buffer.alloc(seconds * 8000 * 2);
    const quiet = ads.flatMap(([a, z]) => Array.from({ length: (z - a) / 30 + 1 }, (_, k) => [a + k * 30 - 0.25, a + k * 30 + 0.25]));
    for (let i = 0; i < seconds * 8000; i++) if (!inside(quiet, i / 8000)) b.writeInt16LE(i % 16 < 8 ? 6000 : -6000, i * 2);
    return b;
}
function look(tv) {
    const w = new Watcher();
    for (const { t, p } of television(tv)) w.picture(t, p);
    const s = sound(tv);
    for (let i = 0; i < s.length; i += 1600) w.sound(i / 16000, s.subarray(i, i + 1600));
    return w.verdict();
}
const near = (breaks, ads) => {
    assert.equal(breaks.length, ads.length, JSON.stringify(breaks));
    breaks.forEach((b, i) => assert.ok(Math.abs(b.start - ads[i][0]) <= 3 && Math.abs(b.end - ads[i][1]) <= 3, `${JSON.stringify(b)} for ${ads[i]}`));
};
const ADS = [[300, 420], [840, 1020]];

test('breaks are the stretches without the logo, from their first silence to their last', () => {
    const v = look({ seconds: 1200, ads: ADS });
    assert.equal(v.judged, true);
    near(v.breaks, ADS);
});

test('a second mark that stays on through adverts does not hide them', () => {
    near(look({ seconds: 1200, ads: ADS, stay: true }).breaks, ADS);
});

test('a mark that stays on is known for one also when it was learned twice', () => {
    // A 4K match (24 Dec 2026): two boxes for the one small mark at the bottom right, each vouching for the other.
    const n = 600, ad = (i) => inside(ADS, i * EVERY);
    const each = (f) => Array.from({ length: n }, (_, i) => f(i));
    const seen = { times: each(i => i * EVERY), changed: each(i => (ad(i) ? 1 : 0)), black: each(() => 0), shrunk: each(() => 0),
        level: Array.from({ length: n * EVERY * 10 }, (_, k) => (inside(ADS, k / 10) && k % 300 < 5 ? 0 : 70)) };
    const on = Uint8Array.from(each(() => 1)); on.fill(0, 0, 25); // most of the recording, not all of it
    const marks = [Uint8Array.from(each(i => (ad(i) ? 0 : 1))), on, on];
    assert.equal(judge(seen, marks).breaks.length, 2);
});

test('the logo is not taken for a mark that stays on because the score box goes more often', () => {
    const n = 600, times = Array.from({ length: n }, (_, i) => i * EVERY), ad = (t) => inside(ADS, t), replay = (t) => t % 200 >= 100;
    const seen = { times, changed: times.map(t => (ad(t) || replay(t) ? 1 : 0)), black: times.map(() => 0), shrunk: times.map(() => 0),
        level: Array.from({ length: n * EVERY * 10 }, (_, k) => (inside(ADS, k / 10) && k % 300 < 5 ? 0 : 70)) };
    const logo = Uint8Array.from(times, t => (ad(t) ? 0 : 1)), score = Uint8Array.from(times, t => (ad(t) || replay(t) ? 0 : 1));
    assert.equal(judge(seen, [logo, score]).breaks.length, 2);
});

test('talk without the logo just before the adverts is not skipped: a pause in it is not the silence between adverts', () => {
    // Half-time studio talk (24 Dec 2026): no logo, many cuts, short pauses, then the adverts.
    const n = 600, times = Array.from({ length: n }, (_, i) => i * EVERY), talk = [ADS[1][0] - 60, ADS[1][0]];
    const bare = (t) => inside([...ADS, talk], t);
    const seen = { times, changed: times.map(t => (bare(t) ? 1 : 0)), black: times.map(() => 0), shrunk: times.map(() => 0),
        level: Array.from({ length: n * EVERY * 10 + 10 }, (_, k) => (ADS.some(([a, b]) => k >= a * 10 && k <= b * 10 + 5) && k % 300 < 5 ? 5 : inside([talk], k / 10) && k % 200 < 4 ? 45 : 70)) };
    near(judge(seen, [Uint8Array.from(times, t => (bare(t) ? 0 : 1))]).breaks, ADS);
});

/** What was seen and heard, made straight from the times: `quiet` where the sound goes for half a second, `black` a black picture. */
function made({ seconds = 3600, busy, quiet = [], pauses = [], black = [], shrunk = () => 0, marks }) {
    const times = Array.from({ length: seconds / EVERY }, (_, i) => i * EVERY);
    const level = Array.from({ length: seconds * 10 }, () => 70);
    for (const q of quiet) for (let k = 0; k < 5; k++) if (q * 10 + k < level.length) level[Math.round(q * 10) + k] = 0;
    for (const q of pauses) for (let k = 0; k < 3; k++) level[Math.round(q * 10) + k] = 45;
    const seen = { times, changed: times.map(t => (busy(t) ? 1 : 0)), black: times.map(t => (black.includes(t) ? 1 : 0)), shrunk: times.map(shrunk), level };
    return judge(seen, marks.map(m => Uint8Array.from(times, t => (m(t) ? 1 : 0))));
}
const every30 = ([a, b]) => Array.from({ length: (b - a) / 30 + 1 }, (_, k) => a + k * 30);

test('an old 4:3 film between black sides is not a break, and neither is one shrunk stretch alone', () => {
    const film = (t) => t >= 1500 && t < 1800;
    for (const width of [48, 11]) {
        assert.deepEqual(made({ busy: film, quiet: every30([1500, 1800]), shrunk: t => (film(t) ? width : 0), marks: [() => true] }).breaks, []);
    }
    // And from the pictures themselves: twice, with cuts and silences, but sides as wide as 4:3 has them.
    const w = new Watcher(), tv = { seconds: 1200, ads: ADS, logo: false };
    for (const { t, p } of television(tv)) {
        if (inside(ADS, t)) for (let y = 0; y < H; y++) { p.fill(0, y * W, y * W + 48); p.fill(0, (y + 1) * W - 48, (y + 1) * W); }
        w.picture(t, p);
    }
    const s = sound(tv);
    for (let i = 0; i < s.length; i += 1600) w.sound(i / 16000, s.subarray(i, i + 1600));
    assert.deepEqual(w.verdict().breaks, []);
});

test('adverts in a shrunk picture need no more than one pause in the sound', () => {
    // A break of 24 Dec 2026 had a single silence, just long enough to count on some readings.
    const ads = [[900, 1080], [2400, 2520]], ad = (t) => inside(ads, t);
    near(made({ busy: ad, pauses: [1070, 2410], shrunk: t => (ad(t) ? 11 : 0), marks: [() => true] }).breaks, ads);
});

test('with a logo that never goes, the score box alone does not make a break of half-time or of talk after the match', () => {
    const studio = [1500, 2036], after = [3000, 3600], ads = [2400, 2580];
    const play = (t) => !inside([studio, after, ads], t);
    const v = made({ busy: t => !play(t), black: [1502, 1700, 2034, 3002, 3300], quiet: every30(ads), marks: [() => true, play] });
    near(v.breaks, [ads]); // real adverts under that logo are still found: silences all the way through
});

test('at the end of the file too a break ends at a silence', () => {
    const ads = [3300, 3480], bare = (t) => t >= ads[0];
    near(made({ busy: bare, quiet: every30(ads), marks: [t => !bare(t)] }).breaks, [ads]);
});

test('the logo hidden while the picture hardly changes is not a break', () => {
    const v = look({ seconds: 1200, ads: ADS, calm: [[500, 700]] });
    near(v.breaks, ADS);
});

test('adverts shown in a shrunk picture are found with no mark to go by', () => {
    const v = look({ seconds: 1200, ads: ADS, logo: false, shrink: true });
    assert.equal(v.judged, true);
    near(v.breaks, ADS);
});

test('it does not judge what it has nothing to go by', () => {
    assert.deepEqual(look({ seconds: 300, ads: [[100, 190]] }).judged, false, 'too short to learn the logo');
    assert.deepEqual(look({ seconds: 1200, logo: false }).judged, false, 'no logo');
    assert.deepEqual(look({ seconds: 1200 }).judged, false, 'a logo that never goes: a channel without adverts looks the same as one that keeps it up');
    const silent = new Watcher();
    for (const { t, p } of television({ seconds: 1200, ads: ADS })) silent.picture(t, p);
    assert.deepEqual(silent.verdict(), { judged: false, why: 'no sound', breaks: [] });
});

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('from a file: ffmpeg reads the key frames and the sound once, and the verdict is the same', { skip: !ffmpeg && 'no ffmpeg' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-ad-breaks-'));
    try {
        const tv = { seconds: 1200, ads: ADS };
        fs.writeFileSync(path.join(dir, 's.raw'), sound(tv));
        const file = path.join(dir, 'tv.mkv');
        const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${W}x${H}`, '-r', `1/${EVERY}`, '-i', 'pipe:0',
            '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', path.join(dir, 's.raw'), '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', '-q:v', '2', '-g', '1', '-c:a', 'aac', file],
        { input: Buffer.concat([...television(tv)].map(f => f.p)), maxBuffer: 1e9 });
        assert.equal(made.status, 0, String(made.stderr));
        // As the server starts it: its standard input stays open, and closing that (the server ended) ends it.
        const child = (job, { left = false } = {}) => new Promise((resolve) => {
            const proc = spawn(process.execPath, [require.resolve('../server/services/adBreaksChild.mts'), JSON.stringify({ ffmpeg: 'ffmpeg', seconds: 1200, ...job })]);
            const said = { out: '', err: '' };
            proc.stdout.on('data', d => { said.out += d; });
            proc.stderr.on('data', d => { said.err += d; });
            proc.on('close', code => resolve({ code, ...said }));
            if (left) proc.stdin.end();
        });
        const run = await child({ file });
        assert.equal(run.code, 0, run.err);
        near(JSON.parse(run.out).breaks, ADS);
        // The adverts in stereo, the programme in 5.1, and the sound beginning 6 s after the picture.
        const parts = [[6, ...ADS[0]], [ADS[0][1], ...ADS[1]], [ADS[1][1], 1200, 1200]].flatMap(([from, ad, to]) => [[from, ad, 6], [ad, to, 2]]).filter(([a, b]) => b > a);
        const raw = sound(tv);
        parts.forEach(([a, b, channels], k) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0', '-ar', '48000', '-ac', String(channels),
            '-c:a', 'ac3', '-output_ts_offset', String(a), '-f', 'mpegts', path.join(dir, `a${k}.ts`)], { input: raw.subarray(a * 16000, b * 16000) }).status, 0));
        const joined = path.join(dir, 'a.ts'), mixed = path.join(dir, 'mixed.mkv');
        fs.writeFileSync(joined, Buffer.concat(parts.map((_, k) => fs.readFileSync(path.join(dir, `a${k}.ts`)))));
        const mux = spawnSync('ffmpeg', ['-v', 'error', '-copyts', '-i', file, '-i', joined, '-map', '0:v', '-map', '1:a', '-c', 'copy', mixed]);
        assert.equal(mux.status, 0, String(mux.stderr));
        const changing = await child({ file: mixed });
        assert.equal(changing.code, 0, changing.err);
        near(JSON.parse(changing.out).breaks, ADS);
        const bad = await child({ file: path.join(dir, 'none.mkv') });
        assert.equal(bad.code, 1);
        assert.match(bad.err, /No such file|Error opening/);
        assert.deepEqual(await child({ file }, { left: true }), { code: 1, out: '', err: '' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pictures and times that do not match up are a failure, never breaks at wrong times; a mixed-up log line is still read', { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-ad-breaks-'));
    const run = (name, lines, pictures) => new Promise((resolve) => {
        const fake = path.join(dir, name);
        fs.writeFileSync(fake, `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(lines.join(''))});process.stdout.write(Buffer.alloc(${pictures * W * H}));\n`, { mode: 0o755 });
        const proc = spawn(process.execPath, [require.resolve('../server/services/adBreaksChild.mts'), JSON.stringify({ ffmpeg: fake, file: 'x', seconds: 60 })]);
        let err = '';
        proc.stderr.on('data', d => { err += d; });
        proc.on('close', code => resolve({ code, err: err.trim() }));
    });
    const line = (n, more = '\n') => `[Parsed_showinfo_3 @ 0x1] n:${String(n).padStart(4)} pts:${String(n * 2).padStart(7)} pts_time:${n * 2}  duration:1${more}`;
    try {
        assert.deepEqual(await run('fine', [line(0), line(1, '[h264 @ 0x2] something else\n'), line(2, ''), line(3)], 4), { code: 0, err: '' });
        for (const pictures of [2, 4]) assert.deepEqual(await run(`off${pictures}`, [line(0), line(1), line(2)], pictures), { code: 1, err: 'the pictures and their times do not match' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
