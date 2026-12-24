const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Watcher, judge, WIDTH: W, HEIGHT: H } = require('../server/services/adBreaks.mts');

// The advert-break finder on made-up television: one small grey picture every 2 seconds, and its sound.
const EVERY = 2;
const PICTURE_EVERY = 5; // in made-up pictures, which are slow to make and to look at: judge() is given the long recordings directly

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
    for (let t = 0; t < seconds; t += PICTURE_EVERY) {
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
const TONE = Buffer.from(Int16Array.from({ length: 16 }, (_, i) => (i < 8 ? 6000 : -6000)).buffer);
/** 16-bit mono at 8000 a second: a tone, silent for half a second around each advert's ends. */
function sound({ seconds, ads = [] }) {
    const b = Buffer.alloc(seconds * 16000, TONE);
    for (const [a, z] of ads) for (let q = a; q <= z; q += 30) b.fill(0, Math.max(0, (q - 0.25) * 16000), (q + 0.25) * 16000);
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
    const seen = { times: each(i => i * EVERY), changed: each(i => (ad(i) ? 1 : 0)), black: each(() => 0), shrunk: each(() => 0), uneven: each(() => 0),
        level: Array.from({ length: n * EVERY * 10 }, (_, k) => (inside(ADS, k / 10) && k % 300 < 5 ? 0 : 70)) };
    const on = Uint8Array.from(each(() => 1)); on.fill(0, 0, 25); // most of the recording, not all of it
    const marks = [Uint8Array.from(each(i => (ad(i) ? 0 : 1))), on, on];
    assert.equal(judge(seen, marks).breaks.length, 2);
});

test('the logo is not taken for a mark that stays on because the score box goes more often', () => {
    const n = 600, times = Array.from({ length: n }, (_, i) => i * EVERY), ad = (t) => inside(ADS, t), replay = (t) => t % 200 >= 100;
    const seen = { times, changed: times.map(t => (ad(t) || replay(t) ? 1 : 0)), black: times.map(() => 0), shrunk: times.map(() => 0), uneven: times.map(() => 0),
        level: Array.from({ length: n * EVERY * 10 }, (_, k) => (inside(ADS, k / 10) && k % 300 < 5 ? 0 : 70)) };
    const logo = Uint8Array.from(times, t => (ad(t) ? 0 : 1)), score = Uint8Array.from(times, t => (ad(t) || replay(t) ? 0 : 1));
    assert.equal(judge(seen, [logo, score]).breaks.length, 2);
});

test('talk without the logo just before the adverts is not skipped: a pause in it is not the silence between adverts', () => {
    // Half-time studio talk (24 Dec 2026): no logo, many cuts, short pauses, then the adverts.
    const n = 600, times = Array.from({ length: n }, (_, i) => i * EVERY), talk = [ADS[1][0] - 60, ADS[1][0]];
    const bare = (t) => inside([...ADS, talk], t);
    const seen = { times, changed: times.map(t => (bare(t) ? 1 : 0)), black: times.map(() => 0), shrunk: times.map(() => 0), uneven: times.map(() => 0),
        level: Array.from({ length: n * EVERY * 10 + 10 }, (_, k) => (ADS.some(([a, b]) => k >= a * 10 && k <= b * 10 + 5) && k % 300 < 5 ? 5 : inside([talk], k / 10) && k % 200 < 4 ? 45 : 70)) };
    near(judge(seen, [Uint8Array.from(times, t => (bare(t) ? 0 : 1))]).breaks, ADS);
});

/** What was seen and heard, made straight from the times: `quiet` where the sound goes for half a second, `black` a black picture. */
function made({ seconds = 3600, busy, quiet = [], pauses = [], black = [], shrunk = () => 0, uneven = () => 0, marks }) {
    const times = Array.from({ length: seconds / EVERY }, (_, i) => i * EVERY);
    const level = Array.from({ length: seconds * 10 }, () => 70);
    for (const q of quiet) for (let k = 0; k < 5; k++) if (q * 10 + k < level.length) level[Math.round(q * 10) + k] = 0;
    for (const q of pauses) for (let k = 0; k < 3; k++) level[Math.round(q * 10) + k] = 45;
    const seen = { times, changed: times.map(t => (busy(t) ? 1 : 0)), black: times.map(t => (black.includes(t) ? 1 : 0)), shrunk: times.map(shrunk), uneven: times.map(uneven), level };
    return judge(seen, marks.map(m => Uint8Array.from(times, t => (m(t) ? 1 : 0))));
}
const every30 = ([a, b]) => Array.from({ length: (b - a) / 30 + 1 }, (_, k) => a + k * 30);

test('old film between black sides is not a break: too wide, or too few', () => {
    const clips = (n) => Array.from({ length: n }, (_, k) => [300 + k * 400, 400 + k * 400]);
    const film = (spans, width) => made({ busy: t => inside(spans, t), quiet: spans.flatMap(every30), shrunk: t => (inside(spans, t) ? width : 0), marks: [() => true] }).breaks;
    assert.deepEqual(film(clips(5), 12), []);
    // Often enough, with cuts and silences, but sides as wide as 4:3 or 14:9 has them: these are not told from a dark picture.
    assert.deepEqual(film(clips(8), -1), []);
});

test('the sides of a picture: how wide when narrow, 0 when it fills the screen, -1 when that cannot be told', () => {
    const told = (side, grey, right = side) => { const w = new Watcher(), p = Buffer.alloc(W * H); for (let y = 0; y < H; y++) p.fill(grey, y * W + side, (y + 1) * W - right); w.picture(0, p); return w.uneven[0] ? [w.uneven[0]] : w.shrunk[0]; };
    assert.deepEqual([[0, 120], [3, 120], [8, 120], [12, 120], [16, 120], [24, 120], [48, 120], [12, 12], [0, 12]].map(([side, grey]) => told(side, grey)), [0, 0, 8, 12, 16, -1, -1, -1, -1]);
    assert.deepEqual([told(11, 120, 12), told(11, 120, 40), told(120, 120, 11), told(16, 120, 18)], [11, [40], [-120], [18]], 'a split screen is uneven');
    assert.equal(told(11, 120, 250), -1, 'dark over more than half');
});

test('a film with narrow black sides is not adverts, however its night scenes cut it up', () => {
    // 1.66:1 has sides of 12 or 13 columns, as shrunk adverts do. In a night scene they cannot be told from the picture.
    const part = (spans, dark = () => false, seconds = 18000) => made({ seconds, busy: () => true, quiet: spans.flatMap(every30),
        shrunk: t => (dark(t) ? -1 : inside(spans, t) ? 12 : 0), marks: [() => true] }).breaks;
    // In a five hour recording, and cut into pieces of 9 minutes by adverts that fill the screen.
    const pieces = Array.from({ length: 9 }, (_, k) => [3000 + k * 720, 3540 + k * 720]);
    assert.deepEqual(part(pieces), []);
    // Half an hour of it, too short to fill an hour: only the night scenes cut it up.
    assert.deepEqual(part([[3000, 4700]], t => t >= 3000 && t < 4700 && (t - 3000) % 340 > 240), []);
    // All of a film.
    assert.deepEqual(part([[0, 6600]], t => t % 440 >= 180, 6600), []);
});

test('what lies between two shrunk breaks is not marked with them when its sides cannot be told', () => {
    const ads = [300, 1000, 1700, 2400, 3100, 3800].map(a => [a, a + 120]), pair = [[4500, 4620], [4800, 4920]], all = [...ads, ...pair];
    const seen = (between) => made({ seconds: 6000, busy: () => true, quiet: all.flatMap(every30), marks: [() => true],
        shrunk: t => (inside(all, t) ? 11 : t >= 4620 && t < 4800 ? between(t) : 0) }).breaks;
    near(seen(() => 0), all);
    near(seen(() => -1), ads); // an old clip
    near(seen(t => (t % 10 < 6 ? -1 : 0)), ads); // dark play
});

test('a channel that shrinks its adverts does so at least 6 times; each break needs two silences of its own', () => {
    const at = (n) => Array.from({ length: n }, (_, k) => [300 + k * 500, 420 + k * 500]);
    const tv = (ads, quiet, more = {}) => made({ seconds: 6000, busy: () => true, quiet, shrunk: t => (inside(ads, t) ? 11 : 0), marks: [() => true], ...more }).breaks;
    near(tv(at(6), at(6).flatMap(every30)), at(6));
    assert.deepEqual(tv(at(5), at(5).flatMap(every30)), [], 'five may be old clips');
    const last = [3300, 3420], all = [...at(6), last], proven = at(6).flatMap(every30);
    near(tv(all, [...proven, 3340, 3380]), all);
    near(tv(all, [...proven, 3340]), at(6)); // an interview with one silence
    near(tv(all, [...proven, 3340], { black: [3340] }), at(6)); // the same one, seen and heard
    near(tv(all, proven, { pauses: [3320, 3340, 3360, 3380] }), at(6)); // talk
    near(tv(all, [...proven, 3298, 3422]), at(6)); // around it, not in it
});

test('shrunk replays, with two silences each, are not marked where they are more than the plain adverts', () => {
    const ads = [0, 1, 2, 3, 4, 5].map(i => [300 + 900 * i, 420 + 900 * i]), clips = [0, 1, 2, 3, 4, 5, 6].map(i => [700 + 900 * i, 820 + 900 * i]), all = [...ads, ...clips];
    assert.deepEqual(made({ seconds: 7000, busy: () => true, quiet: [...ads.flatMap(every30), ...clips.flatMap(([a]) => [a + 40, a + 80])].sort((a, b) => a - b),
        shrunk: t => (inside(all, t) ? 11 : 0), marks: [() => true] }).breaks, []);
});

test('a shrunk break cut in two counts once', () => {
    const ads = [300, 800, 1300, 1800].map(a => [a, a + 120]), cut = [2300, 2500], all = [...ads, cut], talk = (t) => t >= 2400 && t < 2410;
    assert.deepEqual(made({ busy: () => true, quiet: all.flatMap(every30), marks: [() => true], uneven: t => (talk(t) ? 40 : 0), shrunk: t => (talk(t) ? -1 : inside(all, t) ? 11 : 0) }).breaks, []);
});

// What is not play and not adverts either, on each kind of channel. A studio changes picture as often as adverts do, its talk pauses
// every few seconds, and a sting (the sound gone, or a black picture) opens and closes each of its items.
const CHANNELS = { 'a logo that goes in adverts': (m) => [m.logo, m.score], 'a logo that never goes': (m) => [() => true, m.score],
    'only the score box': (m) => [m.score], 'the logo gone in the studio too': (m) => [m.score, m.score] };
const PLACES = {
    'half-time': { studio: [[1500, 1620], [1800, 2100], [2280, 2400]], ads: [[1620, 1800], [2100, 2280]] },
    'an innings break': { studio: [[1500, 1680], [1860, 2700]], ads: [[1680, 1860], [2700, 2880]] },
    'a rain delay': { studio: [[1200, 1500], [1650, 2600]], ads: [[1500, 1650]] },
    'before the game': { studio: [[0, 500], [680, 900]], ads: [[500, 680]] },
    'after the game': { studio: [[3000, 3200], [3320, 3600]], ads: [[3200, 3320]] },
    'after the game, without adverts': { studio: [[3000, 3600]], ads: [] },
    'half-time without adverts': { studio: [[1500, 2036]], ads: [] }
};
for (const [channel, marks] of Object.entries(CHANNELS)) {
    test(`programme that is not play is never a break, on a channel with ${channel}`, () => {
        for (const [place, { studio, ads }] of Object.entries(PLACES)) for (const sting of ['quiet', 'black', 'none']) for (const item of [45, 60, 90, 170]) {
            const talk = (t) => inside(studio, t), ad = (t) => inside(ads, t);
            const items = studio.flatMap(([a, b]) => Array.from({ length: Math.floor((b - a) / item) + 1 }, (_, k) => 2 * Math.round((a + k * item) / 2)))
                .filter(t => !ads.some(([a, b]) => t >= a - 66 && t <= b + 66)); // a sting next to adverts cannot be told from them
            const v = made({ busy: t => talk(t) || ad(t), quiet: [...ads.flatMap(every30), ...(sting === 'quiet' ? items : [])], black: sting === 'black' ? items : [],
                pauses: studio.flatMap(([a, b]) => Array.from({ length: Math.floor((b - a) / 7) }, (_, k) => a + 3 + k * 7)),
                marks: marks({ logo: t => !ad(t), score: t => !talk(t) && !ad(t) }) });
            try { near(v.breaks, ads); } catch (err) { err.message = `${place}, sting ${sting} every ${item} s: ${err.message}`; throw err; }
        }
    });
}

test('studio between two breaks, without the logo, is not in either', () => {
    const ads = [[2700, 2790], [3090, 3210]], bare = (t) => t >= 2700 && t < 3210;
    near(made({ busy: bare, quiet: ads.flatMap(every30), marks: [t => !bare(t)] }).breaks, ads);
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
    const ads = Array.from({ length: 6 }, (_, k) => [120 + k * 280, 240 + k * 280]);
    const v = look({ seconds: 1800, ads, logo: false, shrink: true });
    assert.equal(v.judged, true);
    near(v.breaks, ads);
});

test('it does not judge what it has nothing to go by', () => {
    assert.deepEqual(look({ seconds: 300, ads: [[100, 190]] }).judged, false, 'too short to learn the logo');
    assert.deepEqual(look({ seconds: 1200, logo: false }).judged, false, 'no logo');
    assert.deepEqual(look({ seconds: 1200 }).judged, false, 'a logo that never goes: a channel without adverts looks the same as one that keeps it up');
    const silent = new Watcher();
    for (const { t, p } of television({ seconds: 1200, ads: ADS })) silent.picture(t, p);
    assert.deepEqual(silent.verdict(), { judged: false, why: 'no sound', breaks: [] });
});

test('programme of 10 or 24 seconds inside a shrunk break is not marked with it', () => {
    const ads = [100, 500, 900, 1300, 1700, 2100].map(a => [a, a + 120]), long = [2700, 2900], all = [...ads, long];
    for (const [name, seconds, on] of [['split screen', 10, { uneven: 40 }], ['a moving split screen', 10, { uneven: 40, drift: 2 }], ['split screen', 24, { uneven: -120 }], ['full screen', 10, { shrunk: 0 }]]) {
        const talk = (t) => t >= 2800 && t < 2800 + seconds;
        const v = made({ busy: () => true, quiet: all.flatMap(every30), marks: [() => true], uneven: t => (talk(t) && on.uneven ? on.uneven + (t - 2800) * (on.drift ?? 0) : 0),
            shrunk: t => (talk(t) ? on.shrunk ?? -1 : inside(all, t) ? 11 : 0) });
        near(v.breaks, [...ads, [2700, 2800], [2800 + seconds, 2900]]);
        assert.ok(!v.breaks.some(b => b.start < 2800 + seconds && b.end > 2800), name);
    }
    // A single advert may be dark on one side for a moment.
    near(made({ busy: () => true, quiet: all.flatMap(every30), marks: [() => true], uneven: t => (t === 2800 || t === 2802 ? 41 : 0),
        shrunk: t => (t === 2800 || t === 2802 ? -1 : inside(all, t) ? 11 : 0) }).breaks, all);
    // A film that is dark on one side now and then is still no adverts.
    const dark = (t) => t % 300 < 10;
    assert.deepEqual(made({ seconds: 9000, busy: () => true, quiet: every30([3000, 4700]), marks: [() => true], uneven: t => (dark(t) && inside([[3000, 4700]], t) ? 60 : 0),
        shrunk: t => (inside([[3000, 4700]], t) ? (dark(t) ? -1 : 12) : 0) }).breaks, []);
});

test('sound that is missing from the file is not silence', () => {
    // A minute of replay without the score box, and three times half a second of sound lost, 30 s apart.
    const tv = { seconds: 1200, ads: [[600, 670]] }, lost = [605, 635, 665], w = new Watcher();
    for (const { t, p } of television(tv)) w.picture(t, p);
    const s = sound({ seconds: 1200 }), hear = (skip) => { for (let i = 0; i < s.length; i += 1600) if (!skip(i / 16000)) w.sound(i / 16000, s.subarray(i, i + 1600)); };
    hear(t => lost.some(l => t >= l && t < l + 0.5));
    assert.equal(w.level.filter(Number.isNaN).length, 15);
    assert.deepEqual(w.verdict().breaks, []);
    for (const l of lost) for (let k = 0; k < 5; k++) w.sound(l + k / 10, Buffer.alloc(1600));
    near(w.verdict().breaks, [[605, 665]]); // real silence there is
});

test('a time stamp far past any recording is left out, and a jump in time opens no stretches that are over', () => {
    const w = new Watcher(), p = Buffer.alloc(W * H, 120), before = process.memoryUsage().arrayBuffers;
    for (const t of [0, 2, 10_000_000, NaN, 47 * 3600]) w.picture(t, p);
    assert.deepEqual(w.times, [0, 2, 47 * 3600]);
    assert.ok(process.memoryUsage().arrayBuffers - before < 30e6, `${process.memoryUsage().arrayBuffers - before} bytes`);
});

const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
test('from a file: ffmpeg reads the key frames and the sound once, and the verdict is the same', { skip: !ffmpeg && 'no ffmpeg' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-ad-breaks-'));
    try {
        const ads = [[120, 240], [400, 490]], tv = { seconds: 600, ads };
        fs.writeFileSync(path.join(dir, 's.raw'), sound(tv));
        const file = path.join(dir, 'tv.mkv');
        const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${W}x${H}`, '-r', `1/${PICTURE_EVERY}`, '-i', 'pipe:0',
            '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', path.join(dir, 's.raw'), '-pix_fmt', 'yuv420p', '-c:v', 'mpeg4', '-q:v', '2', '-g', '1', '-c:a', 'flac', file],
        { input: Buffer.concat([...television(tv)].map(f => f.p)), maxBuffer: 1e9 });
        assert.equal(made.status, 0, String(made.stderr));
        // As the server starts it: its standard input stays open, and closing that (the server ended) ends it.
        const child = (job, { left = false } = {}) => new Promise((resolve) => {
            const proc = spawn(process.execPath, [require.resolve('../server/services/adBreaksChild.mts'), JSON.stringify({ ffmpeg: 'ffmpeg', seconds: 600, ...job })]);
            const said = { out: '', err: '' };
            proc.stdout.on('data', d => { said.out += d; });
            proc.stderr.on('data', d => { said.err += d; });
            proc.on('close', code => resolve({ code, ...said }));
            if (left) proc.stdin.end();
        });
        const run = await child({ file });
        assert.equal(run.code, 0, run.err);
        near(JSON.parse(run.out).breaks, ads);
        // The adverts in stereo, the programme in 5.1, and the sound beginning 6 s after the picture.
        const parts = [[6, ...ads[0]], [ads[0][1], ...ads[1]], [ads[1][1], 600, 600]].flatMap(([from, ad, to]) => [[from, ad, 6], [ad, to, 2]]).filter(([a, b]) => b > a);
        const raw = sound(tv);
        parts.forEach(([a, b, channels], k) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0', '-ar', '32000', '-ac', String(channels),
            '-c:a', 'ac3', '-output_ts_offset', String(a), '-f', 'mpegts', path.join(dir, `a${k}.ts`)], { input: raw.subarray(a * 16000, b * 16000) }).status, 0));
        const joined = path.join(dir, 'a.ts'), mixed = path.join(dir, 'mixed.mkv');
        fs.writeFileSync(joined, Buffer.concat(parts.map((_, k) => fs.readFileSync(path.join(dir, `a${k}.ts`)))));
        const mux = spawnSync('ffmpeg', ['-v', 'error', '-copyts', '-i', file, '-i', joined, '-map', '0:v', '-map', '1:a', '-c', 'copy', mixed]);
        assert.equal(mux.status, 0, String(mux.stderr));
        const changing = await child({ file: mixed });
        assert.equal(changing.code, 0, changing.err);
        near(JSON.parse(changing.out).breaks, ads);
        const bad = await child({ file: path.join(dir, 'none.mkv') });
        assert.equal(bad.code, 1);
        assert.match(bad.err, /No such file|Error opening/);
        assert.deepEqual(await child({ file }, { left: true }), { code: 1, out: '', err: '' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pictures and times that do not match up are a failure, never breaks at wrong times; a mixed-up log line is still read', { skip: process.platform === 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-ad-breaks-'));
    const run = (name, lines, pictures, { stay = false } = {}) => new Promise((resolve) => {
        const fake = path.join(dir, name);
        fs.writeFileSync(fake, `#!${process.execPath}\nprocess.stderr.write(${JSON.stringify(lines.join(''))});process.stdout.write(Buffer.alloc(${pictures * W * H}));${stay ? 'setTimeout(() => {}, 20000);' : ''}\n`, { mode: 0o755 });
        const proc = spawn(process.execPath, [require.resolve('../server/services/adBreaksChild.mts'), JSON.stringify({ ffmpeg: fake, file: 'x', seconds: 60 })]);
        let err = '';
        proc.stderr.on('data', d => { err += d; });
        proc.on('close', code => resolve({ code, err: err.trim() }));
    });
    const line = (n, more = '\n') => `[Parsed_showinfo_3 @ 0x1] n:${String(n).padStart(4)} pts:${String(n * 2).padStart(7)} pts_time:${n * 2}  duration:1${more}`;
    try {
        assert.deepEqual(await run('fine', [line(0), line(1, '[h264 @ 0x2] something else\n'), line(2, ''), line(3)], 4), { code: 0, err: '' });
        const began = Date.now();
        assert.deepEqual(await run('many', [line(0)], 400, { stay: true }), { code: 1, err: 'the pictures and their times do not match' });
        assert.ok(Date.now() - began < 15000, 'given up at once: pictures without a time do not pile up');
        for (const pictures of [2, 4]) assert.deepEqual(await run(`off${pictures}`, [line(0), line(1), line(2)], pictures), { code: 1, err: 'the pictures and their times do not match' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
