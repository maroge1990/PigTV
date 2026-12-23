const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { restamped, timesOf, handmade } = require('./helpers/dolbyTs');

// #549: one provider's Dolby sound, measured on a raw capture: stamped 26 hours from the picture, three frames (96 ms) to a packet and the
// packets 63 ms apart, now and then a frame missing. Numbered beeps through soundClock and the recording's own ffmpeg arguments.
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const skip = !hasFfmpeg && 'no ffmpeg';
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-sound-clock-'));
const { SoundClock, frameAt } = require('../server/services/soundClock.mts');
const media = require('../server/services/recordingMedia.mts');
const epochs = require('../server/services/recordingEpochs.mts');
const shareFs = require('../server/services/shareFs.mts');
epochs._setWorkRoot?.(path.join(sandbox, 'work'));
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const ff = (args, input) => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { input, maxBuffer: 1 << 30 });
    assert.equal(r.status, 0, String(r.stderr));
    return String(r.stderr);
};
/** `bytes` through soundClock, in chunks of `size`. */
async function clocked(bytes, size = 65000, found = () => {}) {
    const clock = new SoundClock(found), out = [];
    clock.on('data', d => out.push(d));
    for (let i = 0; i < bytes.length; i += size) clock.write(bytes.subarray(i, i + size));
    clock.end();
    await new Promise(r => clock.on('end', r));
    return Buffer.concat(out);
}
/** 40 s of picture and Dolby sound with a beep each second, its number in its pitch. */
let source = null;
function beeping() {
    if (!source) {
        const file = path.join(sandbox, 'beeps.ts');
        ff(['-f', 'lavfi', '-t', '40', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-t', '40', '-i', "aevalsrc='0.8*sin(2*PI*(500+70*floor(t))*t)*lt(mod(t,1),0.1)':s=48000",
            '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p', '-af', 'aformat=channel_layouts=5.1(side)', '-c:a', 'eac3', '-b:a', '192k', '-f', 'mpegts', file]);
        source = fs.readFileSync(file);
    }
    return source;
}
/** The beeps of a file's first sound track: when each starts and its number. */
function beeps(file) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-af', 'aresample=async=1:min_hard_comp=0.01:first_pts=0,aformat=sample_fmts=flt:sample_rates=8000:channel_layouts=mono', '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
    const x = i => r.stdout.readFloatLE(i * 4), count = r.stdout.length / 4, found = [];
    for (let i = 0, last = -9999; i < count; i++) {
        if (Math.abs(x(i)) <= 0.05) continue;
        if (i - last > 2000 && i + 480 < count) {
            let turns = 0;
            for (let k = i + 80; k < i + 480; k++) if (x(k) * x(k + 1) < 0) turns++;
            found.push({ at: i / 8000, n: Math.round((turns / 2 / 0.05 - 500) / 70) });
        }
        last = i;
    }
    return found;
}
/** The recording of a feed: its MP4 with the Dolby sound, and what the web gets. */
let recordings = 0;
async function recorded(feed) {
    const workDir = path.join(sandbox, 'work', `rec-${++recordings}`), epoch = epochs.nextEpoch(workDir);
    ff(epochs.captureArgs({ epochDir: epoch.dir, offsetSec: 0, feed: true }).slice(1), feed);
    const stitched = epochs.stitchArchive(workDir), out = path.join(workDir, 'final.mp4'), web = path.join(workDir, 'web.mp4'), io = shareFs.local;
    assert.equal((await media.makeMp4(stitched.file, out, await media.probeCodecs(stitched.file), { stereo: true, signal: null, io })).code, 0);
    const b = fs.readFileSync(out), { stereo } = await io.soundOf(out);
    b.write('free', stereo.dolbyAt, 'latin1'); b.write('trak', stereo.stereoAt, 'latin1');
    fs.writeFileSync(web, b);
    return [out, web];
}
/** The packets that may go by before a wrong clock is found out: none. */
const FOUND = 0;
const strange = n => 94249 + n * 0.063;
const lossy = every => (n) => (n % every === every - 1 ? null : strange(n));

test('the feed as it is gives the fault: the sound is over in under half of the picture\'s time', { skip }, async () => {
    const [out] = await recorded(restamped(beeping(), strange));
    assert.ok(beeps(out).at(-1).at < 20);
});

for (const [label, sound, least, except = () => false] of [
    ['with every packet there', strange, 39],
    ['one packet in 60 missing (0.6 s in all)', lossy(60), 38],
    ['one packet in 15 missing (2.7 s in all)', lossy(15), 35],
    ['8 s of it missing in the middle', (n, t) => (t > 12 && t < 20 ? null : strange(n)), 30],
    ['one packet in 40 sent twice (1 s too much)', null, 34],
    ['a clock that is right for 12 s first', (n, t) => (t < 12 ? t : strange(n)), 33, at => at > 11 && at < 17.5],
    ['a clock that comes right after 10 s', (n, t) => (t < 10 ? strange(n) : t), 38],
    ['a clock that starts 70 s ahead and closes in', n => 63 + n * 0.0355, 39]
]) {
    test(`Dolby sound stamped by a clock of its own, ${label}: in step with the picture from start to end, in both tracks`, { skip }, async () => {
        let feed = restamped(beeping(), sound ?? strange);
        if (!sound) feed = restamped(restamped(beeping(), n => (n % 40 === 39 ? 'twice' : strange(0))), strange);
        let told = 0;
        for (const file of await recorded(await clocked(feed, 65000, () => told++))) {
            const found = beeps(file).filter(b => !except(b.at)), right = found.filter(({ at, n }) => Math.abs(at - n) < (sound ? 0.3 : 0.4));
            assert.ok(right.length >= least, `${path.basename(file)}: ${found.map(b => `${b.n} at ${b.at.toFixed(2)}`).join(', ')}`);
            // a beep that lost a packet has no pitch to read: it is at a second all the same
            for (const { at } of found) assert.ok(Math.abs(at - Math.round(at)) < (sound ? 0.35 : 0.4), `${path.basename(file)}: a beep at ${at} s`);
        }
        assert.equal(told, 1);
    });
}

test('the picture\'s clock jumps while the sound keeps its own: the sound follows', { skip }, async () => {
    const feed = Buffer.concat([restamped(beeping(), strange), restamped(beeping(), n => strange(n + 417), 5000)]);
    const found = beeps((await recorded(await clocked(feed)))[0]), second = found.filter(b => b.at > 40.5);
    assert.ok(second.length >= 37);
    for (const { at, n } of second) assert.ok(Math.abs(at - 40 - n) < 0.35, `beep ${n} at ${at} s`);
});

test('a feed whose clocks agree passes byte for byte, whatever it carries and however it is cut', { skip }, async () => {
    const make = (name, args) => { const f = path.join(sandbox, name); ff(['-f', 'lavfi', '-t', '6', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-t', '6', '-i', 'sine=f=440:r=48000', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...args, '-f', 'mpegts', f]); return fs.readFileSync(f); };
    const feeds = {
        eac3: beeping(), aac: make('aac.ts', ['-c:a', 'aac']), ac3: make('ac3.ts', ['-c:a', 'ac3']), soundOnly: make('only.ts', ['-map', '1:a', '-c:a', 'ac3']),
        'the sound 8 s late': restamped(beeping(), (n, t) => t + 8), 'a 5 s gap': restamped(beeping(), (n, t) => (t > 5 && t < 10 ? null : t)),
        'both clocks near their end': restamped(beeping(), (n, t) => t + 2 ** 33 / 90000 - 20, 2 ** 33 / 90000 - 20),
        'both clocks jump': Buffer.concat([beeping(), restamped(beeping(), (n, t) => t + 5000, 5000)]),
        noise: crypto.randomBytes(300000), damaged: Buffer.concat([beeping().subarray(0, 100001), beeping().subarray(100500, 400000)])
    };
    for (const [name, feed] of Object.entries(feeds)) for (const size of [65000, 1316, 777]) assert.ok((await clocked(feed, size)).equals(feed), `${name}, by ${size}`);
});

test('what comes out does not depend on how the feed is cut, only the sound\'s own bytes of time change, and the feed\'s other readers see none of it', async () => {
    const feed = handmade(30, strange), was = Buffer.from(feed), whole = await clocked(feed);
    for (const size of [188, 1000, 7]) assert.ok((await clocked(feed, size)).equals(whole), `by ${size}`);
    assert.ok(feed.equals(was));
    assert.equal(whole.length, feed.length);
    assert.deepEqual(timesOf(whole).picture, timesOf(feed).picture);
    const { sound } = timesOf(whole);
    for (const [n, t] of sound.entries()) if (n >= FOUND) assert.ok(Math.abs(t - 10 - n * 0.096) < 0.05, `packet ${n} at ${t}`);
});

test('two Dolby streams are timed each by itself, and one whose id changes goes on in step', async () => {
    const one = handmade(30, strange), feed = [], pid = (p, to) => { const q = Buffer.from(p); q.writeUInt16BE(0x4000 | to, 1); return q; };
    for (let i = 0, n = 0; i < one.length; i += 188) {
        const p = one.subarray(i, i + 188);
        if (p.readUInt16BE(1) !== 0x4101) { feed.push(p); continue; }
        feed.push(n < 150 ? p : pid(p, 300), restamped(pid(p, 258), () => 40000)); // the first stream's id changes at 14.4 s
        n++;
    }
    const out = await clocked(Buffer.concat(feed)), of = id => { const l = []; for (let i = 0; i < out.length; i += 188) if (out.readUInt16BE(i + 1) === (0x4000 | id)) l.push(out.subarray(i, i + 188)); return timesOf(Buffer.concat(l)).sound; };
    for (const times of [[...of(257), ...of(300)], of(258)]) {
        assert.equal(times.length, 313);
        for (const [n, t] of times.entries()) if (n >= FOUND && !(times.length === 313 && n >= 150 && n < 150 + FOUND)) assert.ok(Math.abs(t - 10 - n * 0.096) < 0.1, `packet ${n} at ${t}`);
    }
});

test('a scrambled feed passes untouched', async () => {
    const feed = handmade(10, strange);
    for (let i = 0; i < feed.length; i += 188) feed[i + 3] |= 0x80;
    assert.ok((await clocked(feed)).equals(feed));
});

test('turning on in the middle keeps the sound as far from the picture as it was', async () => {
    const out = timesOf(await clocked(handmade(50, n => (n < 300 ? 9.6 + n * 0.096 : strange(n)))));
    for (const [n, t] of out.sound.entries()) if (n < 300 || n > 335) assert.ok(Math.abs(t - 9.6 - n * 0.096) < 0.12, `packet ${n} at ${t}`);
});

test('sound that is too much is moved earlier, never before the packet in front of it, and nothing is left out', async () => {
    const feed = handmade(60, strange), extra = [];
    for (let i = 0, n = 0, count = 0; i < feed.length; i += 188) { // one sound packet in 20 twice
        const p = feed.subarray(i, i + 188), times = p.readUInt16BE(1) === 0x4101 && n++ % 20 === 19 ? 2 : 1;
        for (let k = 0; k < times; k++) { const q = Buffer.from(p); if (p.readUInt16BE(1) === 0x4101) q[3] = 0x30 | (count++ & 15); extra.push(q); }
    }
    const out = await clocked(Buffer.concat(extra)), { sound } = timesOf(out), counts = [];
    for (let i = 0; i < out.length; i += 188) if (out.readUInt16BE(i + 1) === 0x4101) counts.push(out[i + 3] & 15);
    assert.equal(out.length, 188 * extra.length);
    assert.ok(counts.every((c, i) => c === (counts[0] + i) % 16));
    assert.ok(Math.abs(sound.at(-1) - 70) < 0.4, `ends at ${sound.at(-1)}`);
    for (let i = FOUND + 1; i < sound.length; i++) assert.ok(sound[i] >= sound[i - 1]);
});

test('a fault in the reading costs nothing: the feed goes on as it is', async () => {
    const feed = handmade(5, strange), clock = new SoundClock(), out = [];
    clock.on('data', d => out.push(d));
    clock.write(feed.subarray(0, 5000));
    clock.packet = () => { throw new Error('no'); };
    clock.write(feed.subarray(5000, 20001)); clock.write(feed.subarray(20001)); clock.end();
    await new Promise(r => clock.on('end', r));
    assert.equal(Buffer.concat(out).length, feed.length);
    assert.ok(Buffer.concat(out).subarray(5170).equals(feed.subarray(5170)));
});

test('a wrong clock that the picture\'s catches up and passes never lets go of the sound, for two hours', async () => {
    const { sound } = timesOf(await clocked(handmade(7200, strange)));
    let worst = 0;
    for (const [n, t] of sound.entries()) if (n >= FOUND) worst = Math.max(worst, Math.abs(t - 10 - n * 0.096));
    assert.ok(worst < 0.1, `${worst} s`);
});

const good = n => 10 + n * 0.096;
const same = async (feed, label) => { for (const size of [65000, 1316]) assert.ok((await clocked(feed, size)).equals(feed), `${label}, by ${size}`); };

test('a good feed whose picture stops, or hardly moves, passes byte for byte: no sound is lost', async () => {
    for (const [label, shows] of [
        ['5 s without a picture', ms => ms < 20000 || ms >= 25000], ['70 s without a picture', ms => ms < 20000 || ms >= 90000],
        ['a picture that ends', ms => ms < 20000], ['one still at the start', ms => ms === 0], ['a picture every 5 s', ms => ms % 5000 === 0],
        ['a picture every 80 s', ms => ms % 80000 === 0], ['pictures in blocks of 6 s', ms => ms % 12000 < 6000]
    ]) await same(handmade(180, good, null, { shows }), label);
});

test('a good feed whose sound and picture jump one after the other passes byte for byte', async () => {
    for (const jump of [300, -300]) for (const late of [0.5, 1.5, 2.9]) {
        const picture = after => ({ pictureAt: ms => 400 + ms / 1000 + (ms >= after * 1000 ? jump : 0) }), sound = after => n => 400 + n * 0.096 + (n * 0.096 >= after ? jump : 0);
        await same(handmade(60, sound(30), null, picture(30 + late)), `the sound ${late} s before the picture, by ${jump}`);
        await same(handmade(60, sound(30 + late), null, picture(30)), `the picture ${late} s before the sound, by ${jump}`);
    }
    // the picture gets there in two jumps: neither counts as picture that has gone by
    await same(handmade(60, n => 400 + n * 0.096 + (n * 0.096 >= 30 ? 300 : 0), null, { pictureAt: ms => 400 + ms / 1000 + (ms >= 32000 ? 300 : ms >= 31000 ? 100 : 0) }), 'the picture in two jumps');
});

test('a wrong clock while the picture stops: the sound goes on by its own length and is in step when the picture is back', async () => {
    for (const [label, shows] of [['8 s', ms => ms < 20000 || ms >= 28000], ['70 s', ms => ms < 20000 || ms >= 90000], ['for good', ms => ms < 20000]]) {
        const { sound } = timesOf(await clocked(handmade(120, strange, null, { shows })));
        assert.equal(sound.length, 1250, label);
        for (const [n, t] of sound.entries()) if (n >= FOUND) assert.ok(Math.abs(t - good(n)) < 0.1, `${label}: packet ${n} at ${t}`);
    }
});

test('two programs with different clocks: each sound is held against its own program\'s picture', async () => {
    const table = (program, ids) => () => { // a PMT: the picture (H.264) and the sound (private data)
        const p = Buffer.alloc(188, 0xff);
        p.set([0x47, 0x40, program, 0x10, 0, 2, 0xb0, 23, 0, program, 0xc1, 0, 0, 0xe0 | (ids[0] >> 8), ids[0] & 255, 0xf0, 0, 0x1b, 0xe0 | (ids[0] >> 8), ids[0] & 255, 0xf0, 0, 6, 0xe0 | (ids[1] >> 8), ids[1] & 255, 0xf0, 0]);
        return p;
    };
    const one = [256, 257], two = [512, 513], far = { pictureAt: ms => 5000 + ms / 1000 };
    const both = second => {
        const a = handmade(60, good, table(1, one), { ids: one }), out = [];
        for (let i = 0; i < a.length; i += 188) out.push(a.subarray(i, i + 188), second.subarray(i, i + 188));
        return Buffer.concat(out);
    };
    await same(both(handmade(60, n => 5000 + n * 0.096, table(2, two), { ids: two, ...far })), 'both good');
    const mixed = await clocked(both(handmade(60, strange, table(2, two), { ids: two, ...far }))), of = id => { const l = []; for (let i = 0; i < mixed.length; i += 188) if ((mixed.readUInt16BE(i + 1) & 0x1fff) === id) l.push(mixed.subarray(i, i + 188)); return timesOf(Buffer.concat(l)).sound; };
    for (const [n, t] of of(257).entries()) assert.ok(Math.abs(t - good(n)) < 0.001, `the good one: packet ${n} at ${t}`);
    for (const [n, t] of of(513).entries()) if (n >= FOUND) assert.ok(Math.abs(t - 5000 - n * 0.096) < 0.1, `the wrong one: packet ${n} at ${t}`);
});

test('it says whether the wrong sound is the feed\'s first one, whatever else the table lists', async () => {
    const two = [[256, 257], [256, 258]], good2 = n => 10 + n * 0.096;
    const table = kinds => () => { // the picture, then the others in this order
        const p = Buffer.alloc(188, 0xff), list = [[0x1b, 256], ...kinds];
        p.set([0x47, 0x40, 1, 0x10, 0, 2, 0xb0, 13 + list.reduce((n, l) => n + 3 + l.length, 0), 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, ...list.flatMap(([kind, id, ...about]) => [kind, 0xe0 | (id >> 8), id & 255, 0xf0, about.length, ...about])]);
        return p;
    };
    const said = async (kinds, first, second) => {
        const a = handmade(20, first, table(kinds), { ids: two[0] }), b = handmade(20, second, null, { ids: two[1], shows: () => false }), out = [], found = [];
        for (let i = 0; i < Math.max(a.length, b.length); i += 188) out.push(a.subarray(i, i + 188), b.subarray(i, i + 188));
        await clocked(Buffer.concat(out), 65000, isFirst => found.push(isFirst));
        return found;
    };
    const dolby = [[0x87, 257], [0x87, 258]];
    assert.deepEqual(await said(dolby, strange, good2), [true]);
    assert.deepEqual(await said(dolby, good2, strange), [false]);
    assert.deepEqual(await said([[6, 257], [6, 258]], good2, strange), [false], 'both private data');
    assert.deepEqual(await said([[0x0f, 300], [0x87, 257]], strange, () => null), [false], 'AAC before it');
    assert.deepEqual(await said([[6, 300], [0x87, 257]], strange, () => null), [true], 'only subtitles before it');
    assert.deepEqual((await said(dolby, strange, strange)).sort(), [false, true]);
    // the first track has not begun yet: its table says what it is
    const later = n => (n < 100 ? null : good2(n));
    for (const about of [[0x6a, 1, 0], [0x7a, 1, 0], [5, 4, ...Buffer.from('EAC3')], [5, 4, ...Buffer.from('DTS1')], [0x7b, 1, 0], [0x7c, 1, 0], [0x7f, 2, 0x15, 0], [0x0a, 4, 1, 2, 3, 0, 0x7a, 0]]) assert.deepEqual(await said([[6, 257, ...about], [6, 258]], later, strange), [false], String(about));
    for (const kind of [0x82, 0x83, 0x84, 0x8a]) assert.deepEqual(await said([[kind, 257], [6, 258]], () => null, strange), [false], `kind ${kind}`);
    assert.deepEqual(await said([[0x86, 300], [6, 258]], () => null, strange), [true], 'a splice cue is no sound');
    // found before any table: said once one names it
    const sounds = handmade(20, strange), clock = [], early = await clocked(Buffer.concat([sounds.subarray(0, 188 * 400), table(dolby)(), sounds.subarray(188 * 400)]), 65000, isFirst => clock.push(isFirst));
    assert.ok(early.length);
    assert.deepEqual(clock, [true]);
    const none = [];
    await clocked(sounds, 65000, isFirst => none.push(isFirst));
    assert.deepEqual(none, [], 'never named');
    // a later table leaves the first sound out: the other one is the first now
    const left = [], late = table([[0x0f, 300], [0x87, 257]])();
    await clocked(Buffer.concat([late, table([[0x87, 257]])(), sounds]), 65000, isFirst => left.push(isFirst));
    assert.deepEqual(left, [true]);
});

test('a wrong clock is moved at once when the picture jumps, or the sound has a gap', async () => {
    const jumped = timesOf(await clocked(handmade(60, strange, null, { pictureAt: ms => 10 + ms / 1000 + (ms >= 30000 ? 500 : 0) }))).sound;
    for (const [n, t] of jumped.entries()) if (n >= FOUND) assert.ok(Math.abs(t - good(n) - (n * 0.096 >= 30 ? 500 : 0)) < 0.1, `packet ${n} at ${t}`);
    const lost = n => n >= 200 && n < 260, gap = timesOf(await clocked(handmade(60, n => (lost(n) ? null : strange(n))))).sound;
    const kept = Array.from({ length: 625 }, (_, n) => n).filter(n => !lost(n));
    for (const [k, t] of gap.entries()) if (k >= FOUND) assert.ok(Math.abs(t - good(kept[k])) < 0.1, `packet ${kept[k]} at ${t}`);
});

test('decode times count: the picture is read by its own, and the sound\'s is set with its display time', async () => {
    const out = await clocked(handmade(30, strange, null, { ptsAhead: 5 }));
    let n = 0;
    for (let i = 0; i < out.length; i += 188) {
        const at = i + 5 + out[i + 4];
        if (out[at + 3] !== 0xbd) continue;
        const shown = out.subarray(at + 9, at + 14), decoded = out.subarray(at + 14, at + 19), time = b => (((b[0] >> 1) & 7) * 2 ** 30 + (b[1] << 22) + ((b[2] >> 1) << 15) + (b[3] << 7) + (b[4] >> 1)) / 90000;
        if (n >= FOUND) assert.ok(Math.abs(time(shown) - good(n)) < 0.1, `packet ${n} at ${time(shown)}`);
        if (n >= FOUND) assert.equal(time(decoded), time(shown));
        n++;
    }
    assert.equal(n, 313);
});

test('a wrong clock near the picture\'s is left alone until it is a minute away, then followed', async () => {
    const { sound } = timesOf(await clocked(handmade(300, n => 10 + n * 0.063))), from = sound.findIndex((t, n) => Math.abs(t - (10 + n * 0.063)) > 1);
    assert.ok(from * 0.096 > 170 && from * 0.096 < 185, `from ${from * 0.096} s`);
    for (let n = from + 100; n < sound.length; n++) assert.ok(Math.abs(sound[n] - good(n)) < 0.2, `packet ${n} at ${sound[n]}`);
});

test('the size and length of Dolby frames', () => {
    for (const [head, size, ticks] of [
        [[0x0b, 0x77, 0, 0, 0x24, 0x40], 2560, 2880], [[0x0b, 0x77, 0, 0, 0x1e, 0x40], 1792, 2880], // AC-3, 48 kHz: 640 and 448 kb/s
        [[0x0b, 0x77, 0, 0, 0x54, 0x40], 834, 1536 * 90000 / 44100], [[0x0b, 0x77, 0, 0, 0x55, 0x40], 836, 1536 * 90000 / 44100], // 192 kb/s, 44.1 kHz
        [[0x0b, 0x77, 0x01, 0x7f, 0x34, 0x80], 768, 2880], [[0x0b, 0x77, 0x41, 0x7f, 0x34, 0x80], 768, 0], // E-AC-3, and a dependent one
        [[0x0b, 0x77, 0x01, 0x7f, 0x04, 0x80], 768, 480] // one block
    ]) assert.deepEqual(frameAt(Buffer.from(head), 0), { size, ticks });
    assert.equal(frameAt(Buffer.from([1, 2, 3, 4, 5, 6]), 0), null);
});

/** A PES whose header is split: its first packet holds only `first` bytes of it, the next one the rest. */
const split = (feed, first) => {
    const out = [];
    let count = 0;
    for (let i = 0; i < feed.length; i += 188) {
        const p = feed.subarray(i, i + 188);
        if (p.readUInt16BE(1) !== 0x4101) { out.push(p); continue; }
        const body = p.subarray(5 + p[4]);
        for (const [n, part] of [body.subarray(0, first), body.subarray(first)].entries()) {
            const q = Buffer.alloc(188, 0xff);
            q.writeUInt16BE((n ? 0 : 0x4000) | 257, 1); q[0] = 0x47; q[3] = 0x30 | (count++ & 15); q[4] = 183 - part.length; q[5] = 0;
            part.copy(q, 188 - part.length);
            out.push(q);
        }
    }
    return Buffer.concat(out);
};
/** The same feed with each split header whole again. */
const joined = feed => {
    const out = [];
    for (let i = 0, head = null; i < feed.length; i += 188) {
        const p = feed.subarray(i, i + 188), pid = p.readUInt16BE(1) & 0x1fff;
        if (pid !== 257) { out.push(p); continue; }
        const body = p.subarray(5 + p[4]);
        if (p[1] & 0x40) { head = body; continue; }
        const all = Buffer.concat([head, body]), q = Buffer.alloc(188, 0xff);
        q.writeUInt16BE(0x4101, 1); q[0] = 0x47; q[3] = 0x30; q[4] = 183 - all.length; q[5] = 0;
        all.copy(q, 188 - all.length);
        out.push(q);
    }
    return Buffer.concat(out);
};

test('a sound header split over two packets is timed too, wherever it is split and however the feed is cut', async () => {
    for (const first of [4, 8, 9, 12, 14, 15]) {
        await same(split(handmade(20, good), first), `good, split at ${first}`);
        for (const size of [65000, 188]) {
            const { sound } = timesOf(joined(await clocked(split(handmade(20, strange), first), size)));
            assert.equal(sound.length, 209);
            for (const [n, t] of sound.entries()) if (n >= FOUND) assert.ok(Math.abs(t - good(n)) < 0.1, `split at ${first}, by ${size}: packet ${n} at ${t}`);
        }
    }
});

test('a stray byte in front does not stop it, by chunks of exactly one packet either', async () => {
    const feed = handmade(20, strange), whole = await clocked(feed);
    for (const size of [188, 1316, 65000]) {
        assert.ok((await clocked(Buffer.concat([Buffer.from([0x47]), feed]), size)).subarray(1).equals(whole), `in front, by ${size}`);
        const cut = 188 * 300, out = await clocked(Buffer.concat([feed.subarray(0, cut), Buffer.from([0]), feed.subarray(cut)]), size);
        assert.ok(Buffer.concat([out.subarray(0, cut), out.subarray(cut + 1)]).equals(whole), `in the middle, by ${size}`);
    }
});

test('a packet id that carries something else after a new table starts afresh', async () => {
    const table = kind => () => { const p = Buffer.alloc(188, 0xff); p.set([0x47, 0x40, 1, 0x10, 0, 2, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, 0x1b, 0xe1, 0, 0xf0, 0, kind, 0xe1, 1, 0xf0, 0]); return p; };
    const later = { pictureAt: ms => 40 + ms / 1000 }, second = handmade(20, n => 40 + n * 0.096, table(0x81), later);
    const out = await clocked(Buffer.concat([handmade(30, strange, table(6)), second]));
    assert.ok(out.subarray(-second.length).equals(second));
});

test('a table whose descriptors change does not start the sound afresh', async () => {
    let n = 0;
    const table = () => { // private data, called E-AC-3 in every other table
        const p = Buffer.alloc(188, 0xff), about = n++ % 2 ? [0x7a, 1, 0] : [0x0a, 1, 0];
        p.set([0x47, 0x40, 1, 0x10, 0, 2, 0xb0, 26, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0, 0x1b, 0xe1, 0, 0xf0, 0, 6, 0xe1, 1, 0xf0, 3, ...about]);
        return p;
    };
    const { sound } = timesOf(await clocked(handmade(60, strange, table)));
    for (const [i, t] of sound.entries()) if (i >= FOUND) assert.ok(Math.abs(t - good(i)) < 0.1, `packet ${i} at ${t}`);
});

test('a wrong sign alone changes nothing: stamps that stand still or run slowly near the picture, or a good clock far from it', async () => {
    await same(handmade(60, n => 10 + (n > 200 && n < 240 ? 200 : n) * 0.096), 'one stamp for 4 s');
    await same(handmade(60, n => 5000 + n * 0.096), 'a minute and more away at the right speed');
    await same(handmade(60, n => 10 + n * 0.063), 'too slow, within a minute');
    await same(handmade(60, good, null, { pictureAt: ms => 16 + ms / 1000 }), 'the picture 6 s early');
});

/** One packet of a PMT: program 1, the picture on 256 (H.264) and what `more` lists ([kind, id]). */
const pmt = (more = [], { program = 1, current = 1 } = {}) => {
    const p = Buffer.alloc(188, 0xff), streams = [[0x1b, 256], ...more];
    p.set([0x47, 0x40, program, 0x10, 0, 2, 0xb0, 13 + 5 * streams.length, 0, program, 0xc0 | current, 0, 0, 0xe1, 0, 0xf0, 0, ...streams.flatMap(([kind, id]) => [kind, 0xe0 | (id >> 8), id & 255, 0xf0, 0])]);
    return p;
};

test('the wait for a far sound\'s first steps ends after 2 s, after 2 MB, at lost sync and when it can never tell; no byte is lost', async () => {
    const far = handmade(0.09, strange), quiet = handmade(60, () => null);
    const run = async (feed, tick, size = 1316) => {
        const clock = new SoundClock();
        let at = 0, longest = 0;
        clock.now = () => at;
        clock.resume();
        for (let i = 0; i < feed.length; i += size, at += tick) {
            clock.write(feed.subarray(i, i + size));
            await new Promise(setImmediate);
            longest = Math.max(longest, clock.carry.length);
        }
        return { longest, held: clock.carry.length };
    };
    const slow = await run(Buffer.concat([far, quiet]), 100); // 1,316 bytes every 100 ms
    assert.ok(slow.longest > 1316 * 15 && slow.longest < 1316 * 23, `held ${slow.longest}`);
    assert.ok(slow.held < 188);
    const filler = Buffer.alloc(188 * 20000);
    for (let i = 0; i < filler.length; i += 188) filler.set([0x47, 0x1f, 0xff, 0x10], i);
    const big = await run(Buffer.concat([far, filler]), 0, 65000);
    assert.ok(big.longest > 2 * 1024 * 1024 - 65000 && big.longest < 2 * 1024 * 1024 + 66000, `held ${big.longest}`);
    assert.ok(big.held < 188);
    assert.ok((await run(Buffer.concat([far, Buffer.alloc(188 * 40, 1), quiet]), 0)).longest < 1316 * 6, 'lost sync');
    const dependent = handmade(20, strange);
    for (let i = dependent.indexOf(Buffer.from([0x0b, 0x77, 0])); i >= 0; i = dependent.indexOf(Buffer.from([0x0b, 0x77, 0]), i + 3)) dependent[i + 2] = 0x40;
    assert.ok((await run(dependent, 0)).longest < 188 * 200, 'dependent frames only');
    for (const feed of [Buffer.concat([far, quiet]), Buffer.concat([far, filler]), dependent]) assert.equal((await clocked(feed)).length, feed.length);
});

test('a header whose rest is lost waits no longer than 2 MB, and never takes bytes of the next packet', async () => {
    const feed = split(handmade(20, strange), 12), lost = [];
    let n = 0;
    for (let i = 0; i < feed.length; i += 188) { // the second half of one header is missing
        const p = feed.subarray(i, i + 188);
        if ((p.readUInt16BE(1) & 0x1fff) === 257 && n++ === 101) continue;
        lost.push(p);
    }
    const before = Buffer.concat(lost), after = await clocked(before);
    let seen = 0;
    for (let i = 0; i < before.length; i += 188) if ((before.readUInt16BE(i + 1) & 0x1fff) === 257 && ++seen === 101) assert.ok(after.subarray(i, i + 188).equals(before.subarray(i, i + 188)), 'the cut header stays as it was');
    for (let i = 0; i < before.length; i += 188) if (before.readUInt16BE(i + 1) === 0x4101) assert.equal(after.readUIntBE(i + 5 + after[i + 4], 3), 1, 'every packet of sound still starts as one');
    const filler = Buffer.alloc(188 * 20000);
    for (let i = 0; i < filler.length; i += 188) filler.set([0x47, 0x1f, 0xff, 0x10], i);
    const cut = Buffer.concat([before.subarray(0, before.lastIndexOf(Buffer.from([0x47, 0x41, 0x01])) + 188), filler]), clock = new SoundClock();
    clock.now = () => 0;
    clock.resume();
    let longest = 0;
    for (let i = 0; i < cut.length; i += 65000) { clock.write(cut.subarray(i, i + 65000)); await new Promise(setImmediate); longest = Math.max(longest, clock.carry.length); }
    assert.ok(longest > 1.9 * 1024 * 1024 && longest < 2.2 * 1024 * 1024, `held ${longest}`);
    assert.ok(clock.carry.length < 188);
});

test('each wait has its own 2 s', async () => {
    const feed = split(handmade(20, strange), 12), clock = new SoundClock(), out = [];
    let at = 0;
    clock.now = () => at;
    clock.on('data', d => out.push(d));
    for (let i = 0; i < feed.length; i += 188) { clock.write(feed.subarray(i, i + 188)); await new Promise(setImmediate); at += 20; }
    clock.end();
    await new Promise(r => clock.on('end', r));
    const { sound } = timesOf(joined(Buffer.concat(out)));
    for (const [n, t] of sound.entries()) assert.ok(Math.abs(t - good(n)) < 0.1, `packet ${n} at ${t}`);
});

test('a good feed far from its picture\'s clock stays as it is with packets lost, uneven stamps or a stamp sent several times', async () => {
    const at = n => 5000 + n * 0.096;
    await same(handmade(120, n => ((n * 7919) % 20 === 0 ? null : at(n))), 'one packet in 20 lost');
    await same(handmade(120, n => ((n * 7919) % 5 === 0 ? null : at(n))), 'one packet in 5 lost');
    await same(handmade(120, n => at(n) + ((n * 7919) % 61 - 30) / 1000), 'uneven by 30 ms');
    await same(handmade(120, n => at(n) + ((n * 7919) % 101 - 50) / 1000), 'uneven by 50 ms');
    await same(handmade(120, n => at(n - n % 4)), 'one stamp for four packets');
    await same(handmade(120, n => at(n) + (n * 0.096 > 60 ? 300 : 0), null, { pictureAt: ms => 5005 + ms / 1000 + (ms > 65000 ? 300 : 0) }), 'both jump, the sound 5 s later');
});

test('how far the sound is from the picture is not learnt from one packet at a jump', async () => {
    // right for 20 s; the picture jumps 45 s, a few good packets follow, then the wrong clock
    const { sound } = timesOf(await clocked(handmade(60, n => (n < 213 ? good(n) : strange(n)), null, { pictureAt: ms => 10 + ms / 1000 + (ms >= 20000 ? 45 : 0) })));
    for (const [n, t] of sound.entries()) if (n >= 230) assert.ok(Math.abs(t - good(n) - 45) < 0.2, `packet ${n} at ${t}`);
    const started = timesOf(await clocked(handmade(60, n => (n < 9 ? good(n) : strange(n)), null, { pictureAt: ms => 55 + ms / 1000 }))).sound;
    for (const [n, t] of started.entries()) if (n >= 20) assert.ok(Math.abs(t - good(n) - 45) < 0.2, `from the start: packet ${n} at ${t}`);
});

test('the tables: sound they did not reach has the only picture, a table not in force yet says nothing, a late first table changes nothing', async () => {
    const right = (out, what) => { const { sound } = timesOf(out); assert.ok(sound.length > 200); for (const [n, t] of sound.entries()) assert.ok(Math.abs(t - good(n)) < 0.1, `${what}: packet ${n} at ${t}`); };
    right(await clocked(handmade(30, strange, () => pmt())), 'sound not in the table');
    right(await clocked(handmade(30, strange, () => Buffer.concat([pmt([[6, 257]]), pmt([[6, 257]], { program: 9, current: 0 })]))), 'a table to come');
    let tables = 0;
    right(await clocked(handmade(30, strange, () => (tables++ < 20 ? Buffer.alloc(0) : pmt([[6, 257]])))), 'the first table after 8 s');
    // the picture stands still from before the first table on: what was seen of it still counts
    let late = 0;
    const { sound } = timesOf(await clocked(handmade(30, n => (n < 10 ? null : strange(n)), () => (late++ ? pmt([[6, 257]]) : Buffer.alloc(0)), { shows: ms => ms === 0 })));
    for (const [n, t] of sound.entries()) assert.ok(Math.abs(t - good(n)) < 0.1, `the only picture before the table: packet ${n} at ${t}`);
});
