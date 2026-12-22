const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// #514: a recording with Dolby sound gets a stereo AAC track beside it, because browsers have no Dolby decoder. Real
// ffmpeg, the server's own arguments and labelling. What Apple's player needs of the file was measured with AVPlayer on
// macOS 27: ffmpeg's own layout (two enabled tracks, two alternate groups) plays both at once; one group plays Dolby alone, and
// the fallback link leaves one choice of sound. Each layout and device: docs/evidence/2026-12-22-dolby-web-sound/README.md.
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const skip = !hasFfmpeg && 'no ffmpeg';
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-web-sound-'));
const media = require('../server/services/recordingMedia.mts');
const segments = require('../server/services/recordingSegments.mts');
const epochs = require('../server/services/recordingEpochs.mts');
const shareFs = require('../server/services/shareFs.mts');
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
/** The sound tracks' boxes: enabled, alternate group, the track it falls back to. */
function labels(file) {
    const b = fs.readFileSync(file);
    const boxes = (from, to) => { const l = []; for (let at = from; at < to;) { const n = b.readUInt32BE(at); l.push({ t: b.toString('latin1', at + 4, at + 8), s: at + 8, e: at + n }); at += n; } return l; };
    const top = boxes(0, b.length); // also proves the boxes still add up
    const moov = top.find(x => x.t === 'moov');
    return boxes(moov.s, moov.e).filter(x => x.t === 'trak').map(t => boxes(t.s, t.e)).filter(t => {
        const mdia = t.find(x => x.t === 'mdia');
        return b.toString('latin1', boxes(mdia.s, mdia.e).find(x => x.t === 'hdlr').s + 8).startsWith('soun');
    }).map(t => {
        const k = t.find(x => x.t === 'tkhd').s, tref = t.find(x => x.t === 'tref');
        return { id: b.readUInt32BE(k + 12), enabled: b[k + 3] & 1, group: b.readUInt16BE(k + 34), fallback: tref ? { type: b.toString('latin1', tref.s + 4, tref.s + 8), id: b.readUInt32BE(tref.s + 8) } : null };
    });
}
const io = shareFs.local;
const make = async (input, out, stereo = true) => {
    const codecs = await media.probeCodecs(input);
    return media.makeMp4(input, out, codecs, { stereo, signal: null, io });
};

let dolby;
before(() => { if (hasFfmpeg) dolby = source('dolby.ts'); });
after(() => { shareFs.reset(); try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* left to the OS */ } });

test('a Dolby recording keeps its Dolby track first and gets a stereo AAC one with the same sound', { skip }, async () => {
    for (const [name, input, channels] of [['eac3', dolby, 6], ['ac3', source('ac3.ts', { codec: 'ac3', layout: 'stereo' }), 2]]) {
        const out = path.join(sandbox, `${name}.mp4`);
        assert.equal((await make(input, out)).code, 0);
        const [a, b] = tracks(out);
        assert.deepEqual([a.codec, a.channels, a.on, b.codec, b.channels, b.on], [name, channels, 1, 'aac', 2, 1]);
        assert.ok(Math.abs(a.seconds - b.seconds) < 0.2, `${a.seconds} s and ${b.seconds} s`);
        assert.ok(volume(out, 1, 8) > -40, 'the stereo track has the sound, to the end');
        assert.deepEqual((await media.probeCodecs(out)).audioTracks, [name, 'aac']);
        assert.equal((await media.checkPrepared(input, out)).ok, true);
    }
});

test('Apple is told the two are one sound: one alternate group, the stereo track as the Dolby one\'s fallback, nothing moved', { skip }, async () => {
    for (const [how, call] of [['here', shareFs.local], ['through the share helper', shareFs]]) {
        const out = path.join(sandbox, `labels-${call === shareFs ? 'share' : 'local'}.mp4`);
        const r = await media.makeMp4(dolby, out, await media.probeCodecs(dolby), { stereo: true, signal: null, io: call });
        assert.equal(r.code, 0);
        const [a, b] = labels(out);
        assert.deepEqual([a.enabled, b.enabled], [1, 1], how);
        assert.equal(a.group, b.group, `${how}: two groups would play both at once`);
        assert.ok(a.group > 0);
        assert.deepEqual(a.fallback, { type: 'fall', id: b.id }, how);
        assert.equal(b.fallback, null);
        ff(['-xerror', '-i', out, '-map', '0', '-f', 'null', '-']); // every packet still where the index says
    }
});

test('when the stereo track cannot be labelled, the recording is made with its Dolby sound alone, never with two loose tracks', { skip }, async () => {
    const out = path.join(sandbox, 'fallback.mp4');
    const broken = { ...io, labelSound: async () => { throw new Error('no room to label the sound tracks'); } };
    const r = await media.makeMp4(dolby, out, await media.probeCodecs(dolby), { stereo: true, signal: null, io: broken });
    assert.equal(r.code, 0);
    assert.deepEqual(tracks(out).map(t => t.codec), ['eac3']);
    const hung = { ...io, labelSound: async () => { throw Object.assign(new Error('hung'), { code: 'SHARE_UNRESPONSIVE' }); } };
    await assert.rejects(media.makeMp4(dolby, out, await media.probeCodecs(dolby), { stereo: true, signal: null, io: hung }), { code: 'SHARE_UNRESPONSIVE' }, 'a share that hangs is tried again later');
});

test('labelSound refuses a file that is not one Dolby track and its stereo copy, and leaves it as it was', { skip }, async () => {
    const plain = path.join(sandbox, 'plain.mp4');
    assert.equal((await make(dolby, plain, false)).code, 0);
    assert.deepEqual(tracks(plain).map(t => t.codec), ['eac3'], 'a second attempt makes no stereo track');
    const junk = path.join(sandbox, 'junk.mp4');
    fs.writeFileSync(junk, 'not a media file at all');
    for (const file of [plain, junk]) {
        const was = fs.readFileSync(file);
        await assert.rejects(io.labelSound(file));
        assert.ok(was.equals(fs.readFileSync(file)));
    }
});

test('a short write is gone on with, and one that did not arrive is an error, never a half-labelled file', { skip }, async () => {
    const out = path.join(sandbox, 'short.mp4');
    const args = media.buildNativeRemuxArgs(dolby, out, { video: 'h264', audio: 'eac3' }, { stereo: true });
    ff(args.slice(1));
    const real = fs.writeSync;
    fs.writeSync = (fd, buf, off, len, at) => real(fd, buf, off, Math.min(len, 1), at);
    try { await io.labelSound(out); } finally { fs.writeSync = real; }
    const [a, b] = labels(out);
    assert.deepEqual([a.group === b.group, a.fallback], [true, { type: 'fall', id: b.id }]);
    ff(['-xerror', '-i', out, '-map', '0', '-f', 'null', '-']);

    ff(args.slice(1));
    let n = 0;
    fs.writeSync = (fd, buf, off, len, at) => (++n === 1 ? real(fd, buf, off, len, at) : len); // says it wrote, and did not
    try { await assert.rejects(io.labelSound(out), /not labelled as written/); } finally { fs.writeSync = real; }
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
    const [a, b] = tracks(out);
    assert.ok(Math.abs(a.seconds - stitched.durationSec) < 0.5 && Math.abs(b.seconds - a.seconds) < 0.2, `${a.seconds} / ${b.seconds} / ${stitched.durationSec}`);
    for (const at of [5, 17, 30]) assert.ok(volume(out, 1, at) > -40, `sound at ${at} s`);
});
