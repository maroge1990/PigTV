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
/** When the beeps of a sound track start (one a second in the source). */
function beeps(file) {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0,aformat=sample_fmts=flt:sample_rates=8000:channel_layouts=mono', '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
    const found = [];
    for (let i = 0, last = -9999; i < r.stdout.length / 4; i++) if (Math.abs(r.stdout.readFloatLE(i * 4)) > 0.05) { if (i - last > 2000) found.push(i / 8000); last = i; }
    return found;
}
/** A capture of `parts` as the engine makes it, its repair decided and its MP4 made. */
let captures = 0;
async function recorded(parts) {
    const workDir = path.join(sandbox, 'work', `rec-549-${++captures}`);
    for (const part of parts) {
        const epoch = epochs.nextEpoch(workDir);
        ff(epochs.captureArgs({ epochDir: epoch.dir, offsetSec: epoch.offsetSec, feed: true }).slice(1), part);
    }
    const stitched = epochs.stitchArchive(workDir), out = path.join(workDir, 'final.mp4'), web = path.join(workDir, 'web.mp4');
    const repair = await media.soundRepair(stitched.file, stitched.durationSec);
    assert.equal((await media.makeMp4(stitched.file, out, await media.probeCodecs(stitched.file), { stereo: true, retime: repair.retime, signal: null, io })).code, 0);
    fs.writeFileSync(web, await webVersion(out));
    return { repair, picture: stitched.durationSec, files: [out, web] };
}
const beeping = () => {
    const file = path.join(sandbox, 'beeps.ts');
    if (!fs.existsSync(file)) {
        ff(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25', '-f', 'lavfi', '-i', "aevalsrc='0.8*sin(2*PI*1000*t)*lt(mod(t,1),0.05)':s=48000", '-t', '24',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p', '-af', 'aformat=channel_layouts=5.1(side)', '-c:a', 'eac3', '-b:a', '192k', '-f', 'mpegts', file]);
    }
    return file;
};

// #549, measured on a raw capture of the channel: three frames to a packet, the packets stamped 63 ms apart by a clock 26 hours from the picture's.
const strange = (n) => 94249 + n * 0.063;
for (const [label, parts, want] of [
    ['right as it is', [(n, t) => t], false],
    ['stamped by a clock of its own', [strange], true],
    ['stamped one frame apart', [(n) => n * 0.032], true],
    ['stamped by a clock of its own, in a short part before a long right one', [(n, t) => (t < 6 ? n * 0.032 : t)], true],
    ['stamped by a clock of its own in one part, right in the next', [strange, (n, t) => t], true],
    ['right in one part, stamped by a clock of its own in the next', [(n, t) => t, strange], true]
]) {
    test(`#549: Dolby sound ${label} plays in step with the picture, in both tracks`, { skip }, async () => {
        const { repair, picture, files } = await recorded(parts.map(at => restamped(beeping(), at)));
        assert.equal(repair.retime, want);
        assert.equal(Boolean(repair.keep), want, 'the segments of a recording that was timed again are kept');
        for (const [i, file] of files.entries()) {
            const what = i ? 'stereo' : 'Dolby', [{ seconds }] = tracks(file), at = beeps(file);
            assert.ok(Math.abs(seconds - picture) < 0.3, `${what}: ${seconds} s of sound, ${picture} s of picture`);
            assert.ok(at.length >= 24 * parts.length - 1, `${what}: ${at.length} beeps`);
            for (const t of at) assert.ok(Math.abs(t - Math.round(t)) < 0.15, `${what}: a beep at ${t} s`);
        }
    });
}

test('#549: a gap in sound that was timed again is said, and the segments are kept', { skip }, async () => {
    const { repair } = await recorded([restamped(beeping(), (n, t) => (t > 8 && t < 14 ? null : strange(n)))]);
    assert.equal(repair.retime, true);
    assert.match(repair.keep, /timed again \(18 s of sound, 24 s recorded\)/);
});

test('#549: what is timed again, and what is kept', async () => {
    const real = media.nativeTools.soundTimes;
    try {
        for (const [times, retime, keep] of [
            [{ lost: 0, laidOut: 100 }, false, null],
            [{ lost: 0.9, laidOut: 100 }, false, null],
            [{ lost: 5, laidOut: 100 }, true, /timed again/],
            [{ lost: 5, laidOut: 106 }, false, null], // sent twice after a reconnect: its times are right
            [null, false, /could not be read/]
        ]) {
            media.nativeTools.soundTimes = async () => times;
            const got = await media.soundRepair('in', 100);
            assert.equal(got.retime, retime);
            if (keep) assert.match(got.keep, keep); else assert.equal(got.keep, null);
        }
    } finally { media.nativeTools.soundTimes = real; }
    assert.equal(await media.nativeTools.soundTimes(path.join(sandbox, 'not-there.ts')), null);
});
