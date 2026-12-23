const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const express = require('express');

// #514: a recording with Dolby sound gets a stereo AAC copy of it, because browsers have no Dolby decoder. Real ffmpeg and the
// server's own arguments. The copy is hidden from every player but the web's: which of two tracks Apple's player picks differs by
// device (measured: docs/evidence/2026-12-22-dolby-web-sound/README.md).
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const skip = !hasFfmpeg && 'no ffmpeg';
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-web-sound-'));
const media = require('../server/services/recordingMedia.mts');
const segments = require('../server/services/recordingSegments.mts');
const epochs = require('../server/services/recordingEpochs.mts');
const shareFs = require('../server/services/shareFs.mts');
const serve = require('../server/services/recordingFileServe.mts');
segments._setWorkRoot?.(path.join(sandbox, 'work'));
epochs._setWorkRoot?.(path.join(sandbox, 'work'));

const ff = (args, input) => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { input, maxBuffer: 1 << 30 });
    assert.equal(r.status, 0, String(r.stderr));
};
/** 12 s of MPEG-TS; `hz` in every channel. */
function source(name, { codec = 'eac3', layout = '5.1(side)', hz = 440, rate = 48000 } = {}) {
    const file = path.join(sandbox, name);
    ff(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=${rate}`, '-t', '12',
        '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p',
        '-af', `aformat=channel_layouts=${layout}`, '-c:a', codec, '-f', 'mpegts', file]);
    return file;
}
function tracks(file) {
    const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=codec_name,channels,duration:stream_disposition=default', '-of', 'json', file], { encoding: 'utf8' });
    return JSON.parse(r.stdout).streams.map(s => ({ codec: s.codec_name, channels: s.channels, seconds: Number(s.duration), on: s.disposition.default }));
}
const volume = (file, track, from) => Number(/mean_volume: (-?[\d.]+)/.exec(spawnSync('ffmpeg', ['-ss', String(from), '-t', '2', '-i', file, '-map', `0:a:${track}`, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }).stderr)?.[1] ?? -99);
/** The file as stereo.mp4 sends it, made here: the hidden copy's box named `trak`, the Dolby track's `free`. */
async function webVersion(file) {
    const b = fs.readFileSync(file), { stereo } = await io.soundOf(file);
    b.write('free', stereo.dolbyAt, 'latin1'); b.write('trak', stereo.stereoAt, 'latin1');
    return b;
}
const io = shareFs.local;
const make = async (input, out, stereo = true) => {
    const codecs = await media.probeCodecs(input);
    return media.makeMp4(input, out, codecs, { stereo, signal: null, io });
};

let dolby;
before(() => { if (hasFfmpeg) dolby = source('dolby.ts'); });
after(() => { shareFs.reset(); try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ } });

test('every player finds the Dolby track alone; the web\'s version has the same sound in stereo instead', { skip }, async () => {
    for (const [name, input, channels] of [['eac3', dolby, 6], ['ac3', source('ac3.ts', { codec: 'ac3', layout: 'stereo' }), 2]]) {
        for (const [how, call] of [['here', shareFs.local], ['through the share helper', shareFs]]) {
            const out = path.join(sandbox, `${name}-${call === shareFs}.mp4`), web = `${out}.web.mp4`;
            assert.equal((await media.makeMp4(input, out, await media.probeCodecs(input), { stereo: true, signal: null, io: call })).code, 0);
            assert.deepEqual((await call.soundOf(out)).codecs, [name], how);
            fs.writeFileSync(web, await webVersion(out));
            const [a, ...others] = tracks(out), [b, ...more] = tracks(web);
            assert.deepEqual([others, more], [[], []], 'one track each');
            assert.deepEqual([a.codec, a.channels, a.on, b.codec, b.channels, b.on], [name, channels, 1, 'aac', 2, 1], how);
            assert.ok(Math.abs(a.seconds - b.seconds) < 0.2, `${a.seconds} s and ${b.seconds} s`);
            assert.ok(volume(web, 0, 8) > -40, 'the stereo copy has the sound, to the end');
            for (const f of [out, web]) ff(['-xerror', '-i', f, '-map', '0', '-f', 'null', '-']); // every packet where the index says
            assert.equal((await media.checkPrepared(input, out)).ok, true);
        }
    }
});

test('when the stereo copy cannot be hidden, the recording is made with its Dolby sound alone, never with two tracks', { skip }, async () => {
    const out = path.join(sandbox, 'fallback.mp4');
    const broken = { ...io, hideStereo: async () => { throw new Error('no'); } };
    assert.equal((await media.makeMp4(dolby, out, await media.probeCodecs(dolby), { stereo: true, signal: null, io: broken })).code, 0);
    assert.deepEqual(await io.soundOf(out), { codecs: ['eac3'], stereo: null });
    const hung = { ...io, hideStereo: async () => { throw Object.assign(new Error('hung'), { code: 'SHARE_UNRESPONSIVE' }); } };
    await assert.rejects(media.makeMp4(dolby, out, await media.probeCodecs(dolby), { stereo: true, signal: null, io: hung }), { code: 'SHARE_UNRESPONSIVE' }, 'a share that hangs is tried again later');
});

test('hideStereo refuses a file that is not one Dolby track and its stereo copy, and leaves it as it was', { skip }, async () => {
    const plain = path.join(sandbox, 'plain.mp4'), done = path.join(sandbox, 'done.mp4'), junk = path.join(sandbox, 'junk.mp4');
    assert.equal((await make(dolby, plain, false)).code, 0);
    assert.equal((await make(dolby, done)).code, 0);
    fs.writeFileSync(junk, 'not a media file at all');
    for (const file of [plain, done, junk]) {
        const was = fs.readFileSync(file);
        await assert.rejects(io.hideStereo(file));
        assert.ok(was.equals(fs.readFileSync(file)));
    }
    assert.equal((await io.soundOf(plain)).stereo, null);
    await assert.rejects(io.soundOf(junk));
});

test('a short write is gone on with, and one that did not arrive is an error, never two tracks shown', { skip }, async () => {
    const out = path.join(sandbox, 'short.mp4'), codecs = await media.probeCodecs(dolby);
    ff(media.buildNativeRemuxArgs(dolby, out, codecs, { stereo: true }).filter(a => a !== '-y'));
    const real = fs.writeSync;
    fs.writeSync = (fd, buf, at, length, pos) => length; // says it wrote, and did not
    try { await assert.rejects(io.hideStereo(out), /not hidden as written/); } finally { fs.writeSync = real; }
    fs.writeSync = (fd, buf, at, length, pos) => real(fd, buf, at, Math.min(length, 3), pos);
    try { await io.hideStereo(out); } finally { fs.writeSync = real; }
    assert.deepEqual((await io.soundOf(out)).codecs, ['eac3']);
});

test('stereo.mp4 sends the web\'s version by any range, on the share and in appdata, and never mixes with media.mp4', { skip }, async () => {
    const app = express();
    app.get('/:where/:what', (req, res) => serve.serveWithRangeSupport(req, res, files[req.params.where], 'video/mp4', { stereo: req.params.what === 'stereo.mp4' })
        .catch(err => { if (!res.headersSent) res.status(500).end(String(err)); }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const get = async (p, headers = {}) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/${p}`, { headers });
        return { status: r.status, etag: r.headers.get('etag'), body: Buffer.from(await r.arrayBuffer()) };
    };
    const files = { appdata: path.join(sandbox, 'work', 'served.mp4'), share: path.join(sandbox, 'served.mp4'), plain: path.join(sandbox, 'served-plain.mp4') };
    fs.mkdirSync(path.join(sandbox, 'work'), { recursive: true });
    try {
        await make(dolby, files.appdata);
        fs.copyFileSync(files.appdata, files.share);
        await make(dolby, files.plain, false);
        assert.equal(segments.ioFor(files.appdata), shareFs.local);
        assert.equal(segments.ioFor(files.share), shareFs);
        const disk = fs.readFileSync(files.share), web = await webVersion(files.share);
        const { dolbyAt, stereoAt } = (await io.soundOf(files.share)).stereo;
        for (const where of ['appdata', 'share']) {
            const plain = await get(`${where}/media.mp4`), stereo = await get(`${where}/stereo.mp4`);
            assert.ok(plain.body.equals(disk), `${where}: media.mp4 is the file`);
            assert.ok(stereo.body.equals(web), `${where}: stereo.mp4 is the web's version`);
            assert.notEqual(plain.etag, stereo.etag);
            for (const [from, to] of [[0, dolbyAt], [dolbyAt + 1, dolbyAt + 2], [dolbyAt + 3, stereoAt + 1], [stereoAt + 2, web.length - 1]]) {
                const part = await get(`${where}/stereo.mp4`, { Range: `bytes=${from}-${to}`, 'If-Range': stereo.etag });
                assert.equal(part.status, 206);
                assert.ok(part.body.equals(web.subarray(from, to + 1)), `${where}: ${from}-${to}`);
            }
            const mixed = await get(`${where}/stereo.mp4`, { Range: 'bytes=5-', 'If-Range': plain.etag });
            assert.equal(mixed.status, 200, 'a resume of the other version starts again');
            assert.ok(mixed.body.equals(web));
        }
        assert.ok(fs.readFileSync(files.share).equals(disk), 'the file itself is never touched');
        assert.equal((await get('plain/stereo.mp4')).status, 404);
        files.gone = path.join(sandbox, 'gone.mp4');
        await assert.rejects(media.fileSound(files.gone, 'a version it had'), { code: 'ENOENT' });
        fs.copyFileSync(files.share, files.gone);
        const real = shareFs.version;
        replaceExport(shareFs, 'version', async (f) => { const v = await real(f); fs.unlinkSync(f); return v; });
        try { assert.match((await get('gone/stereo.mp4')).body.toString(), /changed while it was read/); } finally { replaceExport(shareFs, 'version', real); }
    } finally { server.close(); }
});

test('a stereo copy that is cut short is not kept', { skip }, async () => {
    const out = path.join(sandbox, 'cut.mp4'), cut = media.buildNativeRemuxArgs(dolby, out, await media.probeCodecs(dolby), { stereo: true })
        .map(a => (/^pan=/.test(a) ? `${a},atrim=end=6` : a));
    ff(cut.filter(a => a !== '-y'));
    await assert.rejects(io.hideStereo(out), /the stereo copy is 6\.\d s long/);
});

test('a share too slow for the index is "no answer", and no other call is lost with it', { skip: skip || (process.platform === 'win32' && 'no FIFO') }, async () => {
    const slow = path.join(sandbox, 'slow.mp4'); // opening a FIFO nobody writes to never returns
    assert.equal(spawnSync('mkfifo', [slow]).status, 0);
    const { soundMs, timeoutMs } = shareFs.tuning;
    Object.assign(shareFs.tuning, { soundMs: 1500, timeoutMs: 1500 });
    try {
        process.env.PIGTV_TEST_SHARE_HANG = path.join(sandbox, 'hung');
        const hiding = assert.rejects(shareFs.hideStereo(path.join(sandbox, 'hung', 'a.partial')), { code: 'SHARE_UNRESPONSIVE', sent: true });
        delete process.env.PIGTV_TEST_SHARE_HANG; // its helper has started with it
        const reading = assert.rejects(shareFs.soundOf(slow), { code: 'SHARE_UNRESPONSIVE' });
        assert.equal(await shareFs.exists(sandbox), true, 'a call made meanwhile is answered');
        await Promise.all([reading, hiding]);
        assert.equal(await shareFs.exists(sandbox), true);
        // Many reads at once, two of them stuck: Settings' folder checks keep their places, and the others wait, none refused.
        const more = ['slow2.mp4', 'slow3.mp4'].map(n => path.join(sandbox, n));
        assert.equal(spawnSync('mkfifo', more).status, 0);
        const fine = path.join(sandbox, 'fine.mp4');
        await make(dolby, fine);
        const stuck = more.map(f => assert.rejects(shareFs.soundOf(f), { code: 'SHARE_UNRESPONSIVE' }));
        const waiting = Array.from({ length: 6 }, () => shareFs.soundOf(fine));
        assert.equal(await shareFs.withOwnHelper((own) => own.exists(sandbox), { path: sandbox, timeoutMs: 5000 }), true);
        await Promise.all(stuck);
        for (const s of await Promise.all(waiting)) assert.deepEqual(s.codecs, ['eac3']);
    } finally { Object.assign(shareFs.tuning, { soundMs, timeoutMs }); }
});

test('the switched names are put in wherever a read is cut', () => {
    const edits = [{ at: 5, bytes: Buffer.from('free') }, { at: 12, bytes: Buffer.from('trak') }];
    const want = '01234freeEFGtrakGH';
    for (let start = 0; start < 18; start++) {
        for (let size = 1; size <= 18; size++) {
            const edit = serve.editor(edits, start), got = [];
            const file = Buffer.from('01234trakEFGfreeGH').subarray(start);
            for (let i = 0; i < file.length; i += size) got.push(edit(Buffer.from(file.subarray(i, i + size))));
            assert.equal(Buffer.concat(got).toString(), want.slice(start), `from ${start} by ${size}`);
        }
    }
});

test('other sound is made as before: one track', { skip }, async () => {
    const aac = source('aac.ts', { codec: 'aac', layout: 'stereo' });
    const out = path.join(sandbox, 'aac.mp4');
    assert.equal((await make(aac, out)).code, 0);
    assert.deepEqual(tracks(out).map(t => t.codec), ['aac']);
    assert.deepEqual(media.buildNativeRemuxArgs('i', 'o', { audio: 'aac' }, { stereo: true }), media.buildNativeRemuxArgs('i', 'o', { audio: 'aac' }));
});

test('a Dolby recording in parts, with the channel count changing between them, keeps both sounds in step', { skip }, async () => {
    const workDir = path.join(sandbox, 'work', 'rec-1');
    const quiet = source('stereo.ts', { layout: 'stereo', hz: 660 });
    for (const file of [dolby, quiet, dolby]) {
        const epoch = epochs.nextEpoch(workDir);
        ff(epochs.captureArgs({ epochDir: epoch.dir, offsetSec: epoch.offsetSec, feed: true }).slice(1), fs.readFileSync(file));
    }
    const stitched = epochs.stitchArchive(workDir);
    const out = path.join(workDir, 'final.mp4');
    assert.equal((await make(stitched.file, out)).code, 0);
    const web = path.join(workDir, 'web.mp4');
    fs.writeFileSync(web, await webVersion(out));
    const [a] = tracks(out), [b] = tracks(web);
    assert.ok(Math.abs(a.seconds - stitched.durationSec) < 0.5 && Math.abs(b.seconds - a.seconds) < 0.2, `${a.seconds} / ${b.seconds} / ${stitched.durationSec}`);
    for (const at of [5, 17, 30]) assert.ok(volume(web, 0, at) > -40, `sound at ${at} s`);
});

/** `file` with the time of its Dolby packet n changed: at(n, its seconds from the first) gives seconds from the first, or null to take it out. */
function restamped(file, at) {
    const b = fs.readFileSync(file), out = [];
    let first = null, n = 0, pid = null, drop = false;
    for (let i = 0; i < b.length; i += 188) {
        const p = b.subarray(i, i + 188), pes = 4 + (p[3] & 0x20 ? p[4] + 1 : 0), own = p.readUInt16BE(1) & 0x1fff;
        if ((p[1] & 0x40) && pes < 170 && p.readUIntBE(pes, 3) === 1 && p[pes + 3] === 0xbd) { // private stream 1: the Dolby sound
            pid = own;
            const q = pes + 9, was = ((p[q] >> 1) & 7) * 2 ** 30 + (p[q + 1] << 22) + ((p[q + 2] >> 1) << 15) + (p[q + 3] << 7) + (p[q + 4] >> 1);
            first ??= was;
            const to = at(n++, (was - first) / 90000);
            drop = to === null;
            const t = first + Math.round((to ?? 0) * 90000);
            p[q] = 0x21 | (Math.floor(t / 2 ** 30) << 1); p[q + 1] = t >> 22; p[q + 2] = ((t >> 15) << 1) | 1; p[q + 3] = t >> 7; p[q + 4] = (t << 1) | 1;
        }
        if (own !== pid || !drop) out.push(p);
    }
    return Buffer.concat(out);
}
/** The beeps of a sound track: when each starts, and its number (its pitch: 500 Hz and 100 more for each second of the source). */
function beeps(file) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-af', 'aresample=async=1:min_hard_comp=0.01:first_pts=0,aformat=sample_fmts=flt:sample_rates=8000:channel_layouts=mono', '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
    const x = i => r.stdout.readFloatLE(i * 4), found = [], count = r.stdout.length / 4;
    for (let i = 0, last = -9999; i < count; i++) {
        if (Math.abs(x(i)) <= 0.05) continue;
        if (i - last > 2000 && i + 400 < count) {
            let turns = 0;
            for (let k = i + 80; k < i + 400; k++) if (x(k) * x(k + 1) < 0) turns++;
            found.push({ at: i / 8000, n: Math.round((turns / 2 / 0.04 - 500) / 100) });
        }
        last = i;
    }
    return found;
}
/** A capture of `parts` as the engine makes it, its repair decided and its MP4 made. */
let captures = 0;
async function recorded(parts, early = 0) {
    const workDir = path.join(sandbox, 'work', `rec-549-${++captures}`);
    for (const [i, part] of parts.entries()) {
        const epoch = epochs.nextEpoch(workDir);
        ff(epochs.captureArgs({ epochDir: epoch.dir, offsetSec: epoch.offsetSec - i * early, feed: true }).slice(1), part);
    }
    const stitched = epochs.stitchArchive(workDir), out = path.join(workDir, 'final.mp4'), web = path.join(workDir, 'web.mp4');
    const repair = await media.soundRepair(epochs.partLists(workDir));
    assert.equal((await media.makeMp4(stitched.file, out, await media.probeCodecs(stitched.file), { stereo: true, retime: repair.retime, signal: null, io })).code, 0);
    fs.writeFileSync(web, await webVersion(out));
    return { repair, picture: stitched.durationSec, files: [out, web] };
}
/** 24 s of picture with a numbered beep each second. */
function beeping() {
    const file = path.join(sandbox, 'beeps.ts');
    if (!fs.existsSync(file)) {
        ff(['-f', 'lavfi', '-t', '24', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-t', '24', '-i', "aevalsrc='0.8*sin(2*PI*(500+100*floor(t))*t)*lt(mod(t,1),0.06)':s=48000",
            '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p', '-af', 'aformat=channel_layouts=5.1(side)', '-c:a', 'eac3', '-b:a', '192k', '-f', 'mpegts', file]);
    }
    return file;
}
/** Every beep is at its own second (of its own 24 s part), to `within` seconds. */
function inStep(file, what, within = 0.15) {
    const found = beeps(file);
    for (const { at, n } of found) {
        const second = Math.round(at);
        assert.ok(Math.abs(at - second) < within && n === second % 24, `${what}: beep ${n} at ${at} s`);
    }
    return found.length;
}

// #549, measured on a raw capture of the channel: three frames to a packet, the packets stamped 63 ms apart by a clock 26 hours from the picture's.
const strange = (n) => 94249 + n * 0.063, right = (n, t) => t;
for (const [label, parts, want] of [
    ['right as it is', [right], 0],
    ['stamped by a clock of its own', [strange], 1],
    ['stamped one frame apart', [(n) => n * 0.032], 1],
    ['stamped one frame apart in a short part before a long right one', [(n, t) => (t < 6 ? n * 0.032 : t)], 1],
    ['stamped by a clock of its own in one part, right in the next', [strange, right], 1],
    ['right in one part, stamped by a clock of its own in the next', [right, strange], 1],
    ['stamped by a clock of its own in two parts with a right one between', [strange, right, strange], 2]
]) {
    test(`#549: Dolby sound ${label} plays in step with the picture, in both tracks`, { skip }, async () => {
        const { repair, picture, files } = await recorded(parts.map(at => restamped(beeping(), at)));
        assert.equal(repair.retime.length, want);
        assert.equal(repair.keep, null, 'sound as long as its picture: the segments may go');
        assert.equal(Boolean(repair.found), want > 0);
        for (const [i, file] of files.entries()) {
            const what = i ? 'stereo' : 'Dolby', [{ seconds }] = tracks(file);
            assert.ok(Math.abs(seconds - picture) < 0.3, `${what}: ${seconds} s of sound, ${picture} s of picture`);
            assert.ok(inStep(file, what) >= 24 * parts.length - 1, `${what}: every beep`);
        }
    });
}

test('#549: a gap in mistimed sound keeps the segments, and the next part starts in step again', { skip }, async () => {
    const { repair, files } = await recorded([restamped(beeping(), (n, t) => (t > 8 && t < 14 ? null : strange(n))), fs.readFileSync(beeping())]);
    assert.equal(repair.retime.length, 1);
    assert.match(repair.keep, /18\.\d s of sound for 24\.0 s of picture in part 1/);
    for (const file of files) {
        const second = beeps(file).filter(b => b.at > 23.5);
        assert.ok(second.length >= 23);
        for (const { at, n } of second) assert.ok(Math.abs(at - 24 - n) < 0.15, `beep ${n} at ${at} s`);
    }
});

test('#549: sound a little longer than its part never adds up from part to part, beside a mistimed part or not', { skip }, async () => {
    const usual = fs.readFileSync(beeping()), short = 0.1; // each part starts 0.1 s before the sound of the one before it ends
    for (const parts of [Array(6).fill(usual), [usual, usual, restamped(beeping(), strange), usual, restamped(beeping(), strange), usual]]) {
        const { repair, files } = await recorded(parts, short);
        assert.equal(repair.retime.length, parts.filter(p => p !== usual).length);
        assert.equal(repair.keep, null);
        for (const file of files) {
            const found = beeps(file);
            for (let part = 0; part < parts.length; part++) {
                const starts = part * (24 - short), own = found.filter(b => b.at > starts + 0.5 && b.at < starts + 23.5);
                assert.equal(own.length, 23, `part ${part + 1}`);
                for (const { at, n } of own) assert.ok(Math.abs(at - starts - n) < 0.25, `${path.basename(file)}, part ${part + 1}: beep ${n} at ${at} s`);
            }
        }
    }
});

test('#549: which parts are timed again, and when the segments are kept', async () => {
    const real = media.nativeTools.soundTimes;
    const decide = async (...times) => {
        const left = [...times];
        media.nativeTools.soundTimes = async () => left.shift();
        return media.soundRepair(times.map(() => ({ file: 'in', durationSec: 100 })));
    };
    try {
        for (const [label, time, retime, keep] of [
            ['right', { first: 1.4, lost: 0, laidOut: 100 }, false, false],
            ['a little behind', { first: 1.4, lost: 0.9, laidOut: 100 }, false, false],
            ['squeezed, whole', { first: 1.4, lost: 50, laidOut: 99.5 }, true, false],
            ['squeezed, with a gap', { first: 1.4, lost: 50, laidOut: 95 }, true, true],
            ['squeezed, and longer than the picture', { first: 1.4, lost: 50, laidOut: 107 }, true, true],
            ['sent twice after a reconnect', { first: 1.4, lost: 5, laidOut: 105 }, false, true]
        ]) {
            const got = await decide(time);
            assert.deepEqual([got.retime.length === 1, Boolean(got.keep)], [retime, keep], label);
        }
        // Codex round 2: seven squeezed parts, each a second longer than its picture, lost their segments.
        const seven = await decide(...Array.from({ length: 7 }, (_, i) => ({ first: 1.4 + i * 100, lost: 2.3, laidOut: 101.1 })));
        assert.ok(seven.keep);
        const none = { first: null, lost: 0, laidOut: 0 }, bad = { lost: 50, laidOut: 100 };
        assert.deepEqual((await decide(none, { first: 101, ...bad }, none, { first: 301, lost: 0, laidOut: 100 })).retime, [{ from: 0, to: 200 }]);
        const unread = await decide({ first: 1.4, ...bad }, null);
        assert.deepEqual(unread.retime, []);
        assert.match(unread.keep, /could not be read/);
        // One limit for all the parts together, not one for each.
        const limits = [], soundReadMs = media.limits.soundReadMs;
        media.limits.soundReadMs = 100;
        media.nativeTools.soundTimes = async (f, { limitMs }) => { limits.push(limitMs); await new Promise(r => setTimeout(r, 60)); return limitMs > 0 ? { first: 1, lost: 0, laidOut: 100 } : null; };
        try { assert.match((await media.soundRepair(Array(9).fill({ file: 'in', durationSec: 100 }))).keep, /could not be read/); } finally { media.limits.soundReadMs = soundReadMs; }
        assert.ok(limits.length < 5, String(limits));
    } finally { media.nativeTools.soundTimes = real; }
    assert.equal(await media.nativeTools.soundTimes(path.join(sandbox, 'not-there.ts')), null);
});

test('#549: a read of the sound\'s times that never ends is stopped, and times that only waver lose nothing', { skip: process.platform === 'win32' }, async () => {
    const probe = media.tools.ffprobePath, fake = path.join(sandbox, 'fake-ffprobe');
    const says = (script) => fs.writeFileSync(fake, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    media.tools.ffprobePath = fake;
    try {
        says('while :; do echo 1,0.032; sleep 0.05; done');
        const from = Date.now();
        assert.equal(await media.nativeTools.soundTimes('x', { limitMs: 300 }), null);
        assert.ok(Date.now() - from < 5000);
        says(Array.from({ length: 200 }, (_, i) => `echo ${(i * 0.032 + (i % 2 ? -0.02 : 0) + 1).toFixed(3)},0.032`).join('\n'));
        const { lost } = await media.nativeTools.soundTimes('x');
        assert.ok(lost < 0.1, `${lost} s`);
        says('echo 1,0.032; echo 1.032,N/A; echo 1.064,N/A');
        assert.equal(await media.nativeTools.soundTimes('x'), null, 'packets without a length: not known');
    } finally { media.tools.ffprobePath = probe; }
});
