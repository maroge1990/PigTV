const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #554: a recording that went on from another provider's copy in another format. The MP4 has one track of each kind, set up
// for the first part, so the later part was in it with the right length and no picture or no sound, and its pieces were
// deleted. Real ffmpeg, made-up parts, the server's own finishing, database and preparation. Skips without ffmpeg.
const has = (name) => new RegExp(`\\b${name}\\b`).test(spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout || '');
const skip = !(has('libx264') && has('libx265') && has('ac3')) && 'no ffmpeg with x264, x265 and ac3';

const sandbox = serverSandbox('parts');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const engine = load('services/recordingEngine.mts');
const segments = load('services/recordingSegments.mts');
const media = load('services/recordingMedia.mts');
const parts = load('services/recordingParts.mts');
const mp4Join = load('services/mp4Join.mts');
const shareFs = load('services/shareFs.mts');
const { recordings } = load('db/recordingsDb.mts');
const share = path.join(sandbox, 'share');
fs.mkdirSync(share);
segments.configure({ recordingsRoot: async () => share, minFreeGB: async () => 0 });

after(() => { shareFs.reset(); removeSandbox(sandbox); });

const ff = (args, input) => {
    const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { input, maxBuffer: 1 << 30 });
    assert.equal(r.status, 0, String(r.stderr));
};
const sources = new Map();
/** MPEG-TS, e.g. 'h264+aac'; `silent`: its sound is silence; `beat`: a flash and a beep every second; `b`: pictures out of order (B-frames). */
function source(kind, { silent = false, beat = false, b = false, channels = null, rate = 48000, seconds = 12, size = '320x180' } = {}) {
    const key = `${kind}${silent}${beat}${b}${channels}${rate}${seconds}${size}`;
    if (!sources.has(key)) {
        const [video, audio] = kind.split('+');
        const file = path.join(sandbox, `${key}.ts`);
        ff(['-f', 'lavfi', '-i', beat ? `color=black:s=${size}:r=25,drawbox=c=white:t=fill:enable='lt(mod(t,1),0.1)'` : `testsrc2=size=${size}:rate=25`,
            '-f', 'lavfi', '-i', silent ? 'anullsrc=r=48000' : beat ? "aevalsrc='if(lt(mod(t,1),0.1),0.8*sin(2*PI*800*t),0)':s=48000" : 'sine=frequency=500:sample_rate=48000', '-t', String(seconds),
            '-map', '0:v', ...(audio ? ['-map', '1:a', '-c:a', audio, '-ar', String(rate), '-ac', String(channels ?? (audio === 'aac' ? 2 : 6))] : []),
            ...(video === 'hevc' ? ['-c:v', 'libx265', '-x265-params', 'log-level=error'] : ['-c:v', 'libx264']), '-preset', 'ultrafast', ...(b ? ['-bf', '3'] : []), '-g', '50', '-pix_fmt', 'yuv420p',
            '-f', 'mpegts', file]);
        sources.set(key, fs.readFileSync(file));
    }
    return sources.get(key);
}
let n = 0;
/** A recording whose capture has ended, its parts captured with the capture's own arguments. */
function captured(parts, error = null) {
    const rec = recordings.create({ scheduled_id: ++n, title: `Parts ${n}`, channel_name: 'Nine', channel_logo: null, source_id: 1, channel_item_id: 'pos_1',
        file_path: '', started_at: Date.now() - 60000, part: 1 });
    const workDir = segments.workDirFor(rec.id);
    for (const part of parts) {
        const epoch = segments.nextEpoch(workDir);
        ff(segments.captureArgs({ epochDir: epoch.dir, offsetSec: epoch.offsetSec, feed: true }).slice(1), part);
    }
    recordings.setSegmentFields(rec.id, { work_dir: workDir, file_path: path.join(workDir, 'recording.m3u8'), segment_state: 'finishing', segment_name: `Parts ${n}`, segment_folder: 'Nine', error });
    const pieces = Buffer.concat(segments.epochs(workDir).flatMap(e => fs.readdirSync(e.dir).filter(f => /^a\d+\.ts$/.test(f)).sort().map(f => fs.readFileSync(path.join(e.dir, f)))));
    return { id: rec.id, workDir, pieces };
}
async function finish(id) {
    for (let i = 0; i < 4 && recordings.getById(id).segment_state === 'finishing'; i++) await segments.finishOne(recordings.getById(id));
    return recordings.getById(id);
}
/** Each part the row lists, taken out of its kept original, is a file that plays: all of `kinds`, in order. */
function partsPlay(rec, kinds) {
    const list = JSON.parse(rec.segment_parts), whole = fs.readFileSync(rec.segment_original);
    assert.equal(list.length, kinds.length);
    assert.equal(list.reduce((at, r) => (assert.equal(r.from, at), at + r.bytes), 0), whole.length, 'every byte is in one of them');
    for (const [i, r] of list.entries()) {
        const file = path.join(sandbox, 'one-part.ts');
        fs.writeFileSync(file, whole.subarray(r.from, r.from + r.bytes));
        assert.ok(Math.abs(r.startSec - i * 12) < 0.2 && Math.abs(r.seconds - 12) < 0.2);
        const codecs = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout;
        for (const codec of kinds[i].split('+')) assert.match(codecs, new RegExp(codec));
        assert.equal(played(file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', 'scale=2:2', '-pix_fmt', 'gray', '-f', 'rawvideo').length / 4, 300, 'all its pictures');
    }
}
/** Run `fn` as before #554's second step: no sound put in another format, no picture with a description for each part. */
async function asBefore(fn) {
    const plain = { oneSound: parts.oneSound, pictures: parts.pictures };
    replaceExport(parts, 'oneSound', async () => null);
    replaceExport(parts, 'pictures', () => null);
    try { return await fn(); } finally { for (const [name, was] of Object.entries(plain)) replaceExport(parts, name, was); }
}
/** Where a value of `b` rises over `loud` after `quiet` values that did not. */
function rises(b, width, rate, loud, quiet) {
    const at = [];
    let since = Infinity;
    for (let i = 0; i < b.length / width; i++) {
        if (Math.abs(width === 2 ? b.readInt16LE(i * 2) : b[i]) > loud) { if (since > quiet) at.push(i / rate); since = 0; } else since++;
    }
    return at;
}
const played = (file, ...args) => {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, ...args, '-'], { maxBuffer: 1 << 28 });
    assert.equal(String(r.stderr), '', file);
    return r.stdout;
};
/** When the sound beeps, and when the picture flashes: each part's cut out of the MP4, as ffmpeg plays only the first format of a track. */
function beats(file, starts) {
    const beeps = rises(played(file, '-map', '0:a:0', '-af', 'aresample=async=1:min_hard_comp=0.01:first_pts=0', '-ac', '1', '-ar', '8000', '-f', 's16le'), 2, 8000, 2000, 2000);
    const flashes = starts.flatMap((start, i) => {
        const out = path.join(sandbox, 'part.mp4'), begins = mp4Join.cut(file, out, start + 0.5, (starts[i + 1] ?? start + 60) - start - 0.8);
        assert.ok(Math.abs(begins - start) < 0.1, `the part from ${start} s begins at ${begins} s`);
        return rises(played(out, '-map', '0:v:0', '-vf', 'fps=25,scale=1:1', '-pix_fmt', 'gray', '-f', 'rawvideo'), 1, 25, 150, 5).map(t => t + begins);
    });
    return { beeps, flashes };
}

/** Is this recording's every piece, byte for byte, still in a file it owns? */
const kept = (rec, pieces) => Boolean(rec.segment_original) && fs.existsSync(rec.segment_original) && fs.readFileSync(rec.segment_original).equals(pieces);

for (const [first, next, lost] of [['h264+aac', 'h264+ac3', 'sound'], ['h264+ac3', 'h264+aac', 'sound'], ['h264+aac', 'hevc+aac', 'picture'], ['hevc+aac', 'h264+aac', 'picture'],
    ['h264', 'h264+aac', 'sound']]) {
    test(`${first} then ${next}, made as one track of one format: the pieces are kept, and the row says what is missing from when`, { skip }, async () => {
        const { id, workDir, pieces } = captured([source(first), source(next)], 'Gaps: 1, 9 s in all (the last: the provider failed).');
        const rec = await asBefore(() => finish(id));
        assert.equal(rec.status, 'completed');
        assert.ok(kept(rec, pieces), `the pieces are gone: ${rec.file_path}, ${rec.segment_keep}`);
        assert.match(rec.error, /^Gaps: 1, 9 s in all \(the last: the provider failed\)\. /, 'what the row said before stays');
        assert.match(rec.error, path.extname(rec.file_path) === '.mp4' ? new RegExp(`no ${lost} from 0:00:12 to 0:00:24`) : /went on in another format, and no file that plays/);
        if (first !== 'h264') partsPlay(rec, [first, next]);
        assert.equal(fs.existsSync(workDir), false, 'they are on the share, not in appdata');
        await engine.deleteRecording(id);
        assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), [], 'deleting the recording deletes them');
    });
}

/** When the picture goes on in another codec: '0:00:12', or null. */
const codecChange = (list) => { const i = list.findIndex(([kind]) => kind.split('+')[0] !== list[0][0].split('+')[0]); return i < 0 ? null : `0:00:${12 * i}`; };
const b = { b: true }, large = { size: '640x360' };
for (const [name, list, sound, formats] of [
    ['HEVC after H.264', [['h264+aac'], ['hevc+aac']], ['aac', 2], 2],
    ['H.264 after HEVC, pictures out of order', [['hevc+aac', b], ['h264+aac', b]], ['aac', 2], 2],
    ['another size, and back', [['h264+aac'], ['h264+aac', large], ['h264+aac']], ['aac', 2], 2],
    ['a short HEVC part in the middle', [['h264+ac3', b], ['hevc+ac3', { ...b, seconds: 3 }], ['h264+ac3', b]], ['ac3', 6], 2],
    ['picture and sound at once', [['h264+aac', b], ['hevc+ac3', b], ['hevc+ac3', b]], ['ac3', 6], 2],
    ['no sound at first, then HEVC with it', [['h264', b], ['hevc+aac', b]], ['aac', 2], 2],
    ['sound only: Dolby is most of it', [['h264+aac'], ['h264+ac3'], ['h264+ac3']], ['ac3', 6], 1],
    ['sound only: AAC is the end', [['h264+ac3'], ['h264+ac3'], ['h264+aac']], ['ac3', 6], 1],
    ['sound only: AAC is most of it', [['h264+aac'], ['h264+aac'], ['h264+ac3']], ['aac', 2], 1],
    ['sound only: none at first', [['h264'], ['h264+aac']], ['aac', 2], 1],
    ['Dolby with fewer channels', [['h264+ac3'], ['h264+ac3', { channels: 2 }]], ['ac3', 6], 1],
    ['Dolby at another rate', [['h264+ac3', { rate: 44100 }], ['h264+ac3']], ['ac3', 6], 1]]) {
    test(`the format changes (${name}): all of it plays, sound in step with the picture, and the pieces are kept`, { skip }, async () => {
        const { id, pieces, workDir } = captured(list.map(([kind, options]) => source(kind, { ...options, beat: true })));
        const stops = codecChange(list);
        const starts = (await parts.partsOf(workDir)).map(p => p.startSec);
        const rec = await finish(id);
        assert.equal(path.extname(rec.file_path), '.mp4');
        assert.equal(rec.error, stops && `The recording went on in another format: in a browser the picture stops at ${stops}; it continues on Apple TV, iPad and iPhone (downloaded, in VLC). The original is kept.`, 'nothing is missing but in a browser');
        assert.ok(kept(rec, pieces));
        assert.equal(fs.existsSync(workDir), false);
        const { audio, audioChannels } = await media.probeCodecs(rec.file_path);
        assert.deepEqual([audio, audioChannels], sound, 'the format most of it has');
        const file = fs.readFileSync(rec.file_path), top = mp4Join.boxes(file);
        assert.ok(top.findIndex(x => x.type === 'moov') < top.findIndex(x => x.type === 'mdat'), 'its index is at the front');
        assert.equal(mp4Join.readHead(top.find(x => x.type === 'moov').body).tracks[0].descriptions.length, formats);
        const { beeps, flashes } = beats(rec.file_path, starts);
        const silent = list.filter(([kind]) => !kind.includes('+')).length * 12;
        assert.equal(flashes.length, list.reduce((t, [, options]) => t + (options?.seconds ?? 12), 0));
        assert.equal(beeps.length, flashes.length - silent);
        // AAC, encoded again, is late by up to a frame or two at each join, and set right at 0.1 s (aresample async=1), as with parts alike.
        for (const [i, beep] of beeps.entries()) assert.ok(Math.abs(beep - flashes[i + silent]) < 0.12, `beep ${beep} s, flash ${flashes[i + silent]} s`);
        await engine.deleteRecording(id);
    });
}

test('a joined MP4 has the hidden stereo copy of its Dolby sound too, and only the web is given it', { skip }, async () => {
    const { id, workDir } = captured([source('h264+ac3', { beat: true }), source('hevc+ac3', { beat: true })]);
    const list = await parts.partsOf(workDir), stitched = segments.stitchArchive(workDir), out = path.join(share, 'stereo.mp4');
    const made = await media.makeMp4(stitched.file, out, { video: 'h264', audio: 'ac3', audioChannels: 6 }, { stereo: true, io: shareFs, join: { pictures: parts.pictures(list), seconds: stitched.durationSec } });
    assert.equal(made.code, 0, made.tail.join());
    const shown = () => mp4Join.readHead(mp4Join.boxes(fs.readFileSync(out)).find(x => x.type === 'moov').body).tracks.map(t => t.descriptions.map(d => d.toString('latin1', 4, 8)).join('+'));
    assert.deepEqual(shown(), ['avc1+hvc1', 'ac-3'], 'every player sees the Dolby sound alone');
    assert.ok((await shareFs.soundOf(out)).stereo, 'the web finds its copy');
    fs.rmSync(out);
    await engine.deleteRecording(id);
});

test('the parts cannot be joined: the third attempt makes the MP4 as before, with what it lacks in the row', { skip }, async () => {
    const { id, pieces } = captured([source('h264+aac'), source('hevc+aac')]);
    const real = media.nativeTools.ffmpeg;
    let tries = 0;
    media.nativeTools.ffmpeg = async (args, opts) => (opts.command ? (tries++, { code: 1, tail: ['no'] }) : real(args, opts));
    let rec;
    try { rec = await finish(id); } finally { media.nativeTools.ffmpeg = real; }
    assert.equal(tries, 2);
    assert.equal(path.extname(rec.file_path), '.mp4');
    assert.match(rec.error, /no picture from 0:00:12 to 0:00:24/);
    assert.ok(kept(rec, pieces));
    await engine.deleteRecording(id);
});

test('deleting the recording stops the joining, its ffmpegs too, and nothing of it is left', { skip: skip || (process.platform === 'win32' && 'a shell script') }, async () => {
    const { id, workDir } = captured([source('h264+aac'), source('hevc+aac')]);
    const real = media.tools.ffmpegPath, slow = path.join(sandbox, 'slow-join'), begun = path.join(sandbox, 'joining');
    fs.writeFileSync(slow, `#!/bin/sh\ncase "$*" in *pipe:1*) echo $$ >> '${begun}'; exec '${real}' -re "$@";; esac\nexec '${real}' "$@"\n`, { mode: 0o755 }); // as slow as it plays
    media.tools.ffmpegPath = slow;
    try {
        const finishing = segments.finishOne(recordings.getById(id));
        for (let i = 0; i < 400 && !fs.existsSync(begun); i++) await new Promise(r => setTimeout(r, 25));
        const at = Date.now();
        await engine.deleteRecording(id);
        await finishing;
        assert.ok(Date.now() - at < 5000, `the deletion took ${Date.now() - at} ms`);
        assert.equal(fs.existsSync(workDir), false);
        assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), []);
        const alive = () => fs.readFileSync(begun, 'utf8').trim().split('\n').filter((pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } });
        for (let i = 0; i < 100 && alive().length; i++) await new Promise(r => setTimeout(r, 50));
        assert.deepEqual(alive(), [], 'no ffmpeg of it outlives it');
    } finally { media.tools.ffmpegPath = real; }
});

test('the last pictures are shown, also when they are stored out of order', { skip }, async () => {
    const { id, workDir } = captured([source('h264+aac', b), source('hevc+aac', b)]);
    const rec = await finish(id);
    assert.equal(fs.existsSync(workDir), false);
    const moov = mp4Join.boxes(fs.readFileSync(rec.file_path)).find(x => x.type === 'moov').body;
    const track = mp4Join.readHead(moov).tracks[0], find = (from, ...types) => types.reduce((x, type) => mp4Join.boxes(x).find(y => y.type === type).body, from);
    const table = (type) => { const t = find(track.trak, 'mdia', 'minf', 'stbl', type), all = []; for (let i = 0; i < t.readUInt32BE(4); i++) for (let k = 0; k < t.readUInt32BE(8 + i * 8); k++) all.push(t.readInt32BE(12 + i * 8)); return all; };
    const lasts = table('stts'), shifts = table('ctts');
    let dts = 0, end = 0;
    lasts.forEach((d, i) => { end = Math.max(end, dts + shifts[i] + d); dts += d; });
    const elst = find(track.trak, 'edts', 'elst'), last = 8 + (elst.readUInt32BE(4) - 1) * 20, shown = Number(elst.readBigInt64BE(last)) / 10000, into = Number(elst.readBigInt64BE(last + 8));
    assert.ok(end > dts, 'the last one stored is not the last one shown');
    assert.ok(shown >= (end - into) / track.ticks - 0.001, `${shown} s of ${(end - into) / track.ticks} s are played`);
    await engine.deleteRecording(id);
});

test('a part with sound alone: its sound is heard and in no other track, the picture before it stands still, and the row says that none was sent', { skip }, async () => {
    const sound = path.join(sandbox, 'sound-only.ts');
    ff(['-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000', '-t', '12', '-c:a', 'aac', '-ac', '2', '-f', 'mpegts', sound]);
    const { id, pieces } = captured([source('h264+aac'), fs.readFileSync(sound), source('hevc+aac')]);
    const rec = await finish(id);
    assert.equal(path.extname(rec.file_path), '.mp4');
    assert.match(rec.error, /: no picture was sent from 0:00:12 to 0:00:24; in a browser the picture stops at 0:00:24; it continues on Apple/);
    assert.ok(kept(rec, pieces));
    await engine.deleteRecording(id);
    // The parts with a picture alike, and at the third attempt too: never one plain track.
    const alike = captured([source('h264+aac', b), fs.readFileSync(sound), source('h264+aac', b)]);
    recordings.setSegmentFields(alike.id, { segment_attempts: 2 });
    const made = await finish(alike.id);
    assert.equal(made.error, 'The recording went on in another format: no picture was sent from 0:00:12 to 0:00:24. The original is kept.');
    assert.equal(played(made.file_path, '-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', 'scale=2:2', '-pix_fmt', 'gray', '-f', 'rawvideo').length / 4, 600, 'every picture once, and nothing that is none');
    const times = String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', made.file_path]).stdout).trim().split('\n').map(parseFloat).sort((x, y) => x - y);
    assert.ok(times[300] - times[299] > 11.9 && times[300] - times[299] < 12.3, 'the last part begins in its place');
    const heard = played(made.file_path, '-map', '0:a:0', '-af', 'atrim=14:22', '-ac', '1', '-ar', '8000', '-f', 's16le');
    assert.ok(Math.sqrt(heard.reduce((t, _, i) => (i % 2 ? t : t + heard.readInt16LE(i) ** 2), 0) / (heard.length / 2)) > 500, 'its sound is there');
    await engine.deleteRecording(alike.id);
});

test('an HEVC part of a few seconds is seen to play', { skip }, async () => {
    for (const seconds of [2, 4, 5]) {
        const { id } = captured([source('h264+aac', b), source('hevc+aac', { ...b, seconds }), source('h264+aac', b)]);
        const rec = await finish(id);
        assert.doesNotMatch(rec.error, /no picture/, `${seconds} s`);
        await engine.deleteRecording(id);
    }
});

/** Everything `ffmpeg` writes for the joining, as a list of pieces to feed to it. */
async function read(pieces) {
    const f = new mp4Join.Fragments((async function* () { yield* pieces; })());
    let count = 0;
    while (await f.next()) count++;
    return count;
}
test('a stream that is cut off or damaged is an error, not an end, and is not read to its end first', async () => {
    const box = (type, size = 8) => { const h = Buffer.alloc(8); h.writeUInt32BE(size); h.write(type, 4, 'latin1'); return h; };
    assert.equal(await read([box('ftyp'), box('free')]), 0);
    await assert.rejects(read([box('ftyp'), box('moof')]), /cut short/, 'a fragment without its data');
    await assert.rejects(read([box('ftyp'), box('mdat', 100)]), /cut short/);
    const huge = Buffer.alloc(16); huge.writeUInt32BE(1); huge.write('mdat', 4, 'latin1'); huge.writeBigUInt64BE(2n ** 40n, 8);
    let asked = 0;
    const f = new mp4Join.Fragments((async function* () { yield huge; for (;;) { if (++asked > 50) throw new Error('it was read on'); yield Buffer.alloc(1024); } })());
    await assert.rejects(f.next(), /not readable/);
    assert.equal(asked, 0);
});

/** ffmpeg's fragments, as recordingMedia.joinJob asks for them, of a source that begins at `at` seconds. */
const fragments = (list, at) => new mp4Join.Fragments(require('node:child_process').spawn('ffmpeg', ['-v', 'error', ...list, '-output_ts_offset', at.toFixed(6), '-avoid_negative_ts', 'disabled', '-use_editlist', '0',
    '-movflags', 'frag_keyframe+empty_moov+delay_moov+default_base_moof+frag_discont', '-f', 'mp4', 'pipe:1'], { stdio: ['ignore', 'pipe', 'inherit'] }).stdout);
const picture = (at, seconds = 12) => () => fragments(['-f', 'lavfi', '-i', `testsrc2=size=320x180:rate=25:duration=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p', '-video_track_timescale', '90000'], at);
const dolby = (seconds, at = 0) => fragments(['-f', 'lavfi', '-i', `sine=frequency=500:sample_rate=48000:duration=${seconds}`, '-c:a', 'ac3'], at);
const packets = (file, entry) => spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', `packet=${entry}`, '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim().split('\n').map(parseFloat);
const framesIn = (file) => played(file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', 'scale=2:2', '-pix_fmt', 'gray', '-f', 'rawvideo').length / 4;

const inTrack = (file, ...path) => path.reduce((x, type) => mp4Join.boxes(x).find(y => y.type === type).body,
    mp4Join.readHead(mp4Join.boxes(fs.readFileSync(file)).find(x => x.type === 'moov').body).tracks[0].trak);

test('a picture that begins a few ticks after the sound is shown', { skip }, async () => {
    for (const ticks of [0, 1, 2, 3, 4, 5, 9]) {
        const out = path.join(sandbox, 'late.mp4');
        await mp4Join.join(out, [picture(ticks / 90000, 2)], dolby(2, 256 / 48000), 2); // its encoder begins 256 samples early: now at 0
        const elst = inTrack(out, 'edts', 'elst');
        assert.ok(elst.readBigInt64BE(8 + (elst.readUInt32BE(4) - 1) * 20 + 8) >= 0n, `${ticks} ticks: its place in the track`);
        assert.equal(framesIn(out), 50, `${ticks} ticks late`);
    }
});

test('an index that does not fit in the room at the front goes to the end, and the file plays', { skip }, async () => {
    const out = path.join(sandbox, 'behind.mp4');
    await mp4Join.join(out, [picture(0)], dolby(12), -29); // room for 1.7 KB
    const order = mp4Join.boxes(fs.readFileSync(out)).map(x => x.type);
    assert.deepEqual(order, ['ftyp', 'free', 'mdat', 'moov']);
    assert.equal(framesIn(out), 300);
});

test('parts that overlap by two frames: each picture is stamped after the one before it, and all are there', { skip }, async () => {
    const out = path.join(sandbox, 'overlap.mp4');
    await mp4Join.join(out, [picture(0, 4), picture(3.92, 4)], null, 8);
    const stts = inTrack(out, 'mdia', 'minf', 'stbl', 'stts'); // read here: ffprobe mends a length below 0 without a word
    for (let i = 0; i < stts.readUInt32BE(4); i++) assert.ok(stts.readInt32BE(12 + i * 8) > 0, 'no picture lasts less than nothing');
    assert.equal(packets(out, 'dts_time').length, 200);
    assert.ok(Math.abs(Math.max(...packets(out, 'pts_time')) - 7.88) < 0.01, 'and the last one at its time');
});

test('a try the server\'s stop cut off does not count; more than three in a row do', { skip }, async () => {
    const { id, workDir } = captured([source('h264+aac'), source('hevc+aac')]);
    const real = media.nativeTools.ffmpeg, mark = path.join(workDir, 'trying');
    let joined = 0;
    media.nativeTools.ffmpeg = async (args, opts) => { if (opts.command) joined++; return { code: 1, tail: ['no'] }; };
    try {
        for (const [cut, counts] of [['0', 2], ['1', 2], ['2', 2]]) { // two tries were begun, and the second was cut off
            recordings.setSegmentFields(id, { segment_attempts: 2 });
            fs.writeFileSync(mark, cut);
            await segments.finishOne(recordings.getById(id));
            assert.equal(recordings.getById(id).segment_attempts, counts);
            assert.equal(fs.existsSync(mark), false, 'it failed: that is no cut');
        }
        assert.equal(joined, 3, 'joined again, not made plainly');
        await segments.finishOne(recordings.getById(id)); // the third that fails
        assert.equal(joined, 3);
        assert.equal(path.extname(recordings.getById(id).file_path), '.ts');
    } finally { media.nativeTools.ffmpeg = real; }
    await engine.deleteRecording(id);
    const other = captured([source('h264+aac')]);
    assert.equal(segments.epochs(other.workDir).length, 1);
    const pieces = load('services/recordingPieces.mts');
    assert.deepEqual([1, 2, 3, 4, 5].map(() => pieces.tryBegins(other.workDir)), [false, true, true, true, false]);
    await engine.deleteRecording(other.id);
});

test('a stall, or the server\'s own end, ends the ffmpegs of a join that write nothing', { skip: process.platform === 'win32' && 'a shell script' }, async () => {
    const real = media.tools.ffmpegPath, stuck = path.join(sandbox, 'stuck-join'), begun = path.join(sandbox, 'stuck-pids');
    fs.writeFileSync(stuck, `#!/bin/sh\necho $$ >> '${begun}'\nexec sleep 60\n`, { mode: 0o755 });
    const job = JSON.stringify({ ffmpeg: stuck, out: path.join(sandbox, 'stuck.mp4'), pictures: [['x']], sound: ['y'], seconds: 10 });
    const until = async (is) => { for (let i = 0; i < 200 && !is(); i++) await new Promise(r => setTimeout(r, 25)); };
    const pids = () => (fs.existsSync(begun) ? fs.readFileSync(begun, 'utf8').trim().split('\n') : []);
    const alive = () => pids().filter((pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } });
    const stalled = media.runFfmpegCollectingTail([media.JOIN_CHILD, job], { command: process.execPath, watchFile: path.join(sandbox, 'stuck.mp4'), stallMs: 2000 });
    await until(() => pids().length);
    assert.ok(alive().length);
    assert.match((await stalled).tail.join(), /did not grow/);
    await until(() => !alive().length);
    assert.deepEqual(alive(), [], 'after a stall');
    fs.rmSync(begun);
    const child = require('node:child_process').spawn(process.execPath, [media.JOIN_CHILD, job], { stdio: ['pipe', 'ignore', 'ignore'] });
    await until(() => pids().length);
    const at = Date.now();
    child.stdin.destroy(); // what the server's end does
    await Promise.race([new Promise(r => child.on('exit', r)), new Promise(r => setTimeout(r, 10000).unref())]);
    const took = Date.now() - at;
    child.kill('SIGKILL');
    assert.ok(took < 5000, `at once, not when its ffmpegs end by themselves: ${took} ms`);
    await until(() => !alive().length);
    assert.deepEqual(alive(), [], 'after the server');
    assert.equal(media.tools.ffmpegPath, real);
});

test('parts in the same format: one MP4 and nothing kept, as before', { skip }, async () => {
    const { id, workDir } = captured([source('h264+ac3'), source('h264+ac3')]);
    const rec = await finish(id);
    assert.equal(path.extname(rec.file_path), '.mp4');
    assert.equal(rec.segment_keep, null);
    assert.equal(rec.error, null);
    assert.equal(fs.existsSync(rec.file_path.replace(/mp4$/, 'ts')), false);
    assert.equal(fs.existsSync(workDir), false);
    await engine.deleteRecording(id);
});

test('a part in the middle that has no picture is found, whatever comes after it, also one shorter than a sample', { skip }, async () => {
    for (const seconds of [12, 3]) {
        const { id, pieces } = captured([source('h264+aac'), source('hevc+aac', { seconds }), source('h264+aac')]);
        const rec = await asBefore(() => finish(id));
        assert.ok(kept(rec, pieces));
        assert.match(rec.error, new RegExp(`: no picture from 0:00:12 to 0:00:${12 + seconds}\\. The original`));
        await engine.deleteRecording(id);
    }
});

test('a change of picture size, or from AC-3 to E-AC-3, keeps the pieces too, though ffmpeg plays all of it', { skip }, async () => {
    for (const [next, options, note] of [['h264+ac3', { size: '640x360' }, null], ['h264+eac3', {}, /: perhaps no sound from 0:00:12 to 0:00:24\./]]) {
        const { id, pieces } = captured([source('h264+ac3'), source(next, options)]);
        const rec = await asBefore(() => finish(id));
        assert.ok(kept(rec, pieces));
        if (note) assert.match(rec.error, note); else assert.equal(rec.error, null, 'nothing was seen to be missing');
        await engine.deleteRecording(id);
    }
});

test('no room for a second copy: nothing of it is written, the MP4 plays and the pieces wait in appdata', { skip }, async () => {
    const { id, workDir, pieces } = captured([source('h264+aac'), source('hevc+aac')]);
    const real = shareFs.statfs, copy = shareFs.copyInto;
    let asked = 0, copied = false;
    replaceExport(shareFs, 'statfs', async (...a) => { const st = await real(...a); return ++asked > 1 ? { ...st, freeBytes: pieces.length - 1 } : st; });
    replaceExport(shareFs, 'copyInto', async () => { copied = true; throw new Error('a copy was begun'); });
    let rec;
    try { rec = await finish(id); } finally { replaceExport(shareFs, 'statfs', real); replaceExport(shareFs, 'copyInto', copy); }
    assert.equal(copied, false);
    assert.equal(rec.segment_state, 'moving');
    assert.equal(rec.status, 'completed');
    assert.ok(fs.existsSync(rec.file_path));
    assert.ok(fs.existsSync(path.join(workDir, 'e2', 'a000000.ts')));
    await segments.moveOne(rec); // room again
    assert.ok(kept(recordings.getById(id), pieces));
    assert.equal(fs.existsSync(workDir), false);
    await engine.deleteRecording(id);
});

test('a part whose format cannot be read counts as different', () => {
    const p = (format) => ({ format });
    assert.equal(parts.differ([p('h264, aac'), p('h264, aac')]), false);
    assert.equal(parts.differ([p('h264, aac'), p('')]), true);
    assert.equal(parts.differ([p(''), p('')]), true);
    assert.equal(parts.differ([p('')]), false, 'one part has nothing to differ from');
});

test('Dolby sound with other channels or another rate is a difference; AAC, which is encoded again, is not', { skip }, async () => {
    const real = media.nativeTools.codecs;
    const { id, workDir } = captured([source('h264+ac3'), source('h264+ac3')]);
    try {
        const like = async (audio, second) => {
            const first = { video: 'h264', audio, audioChannels: 6, audioRate: 48000, picture: '320x180' };
            media.nativeTools.codecs = async (file) => (file.includes(`${path.sep}e2${path.sep}`) ? { ...first, ...second } : first);
            return parts.differ(await parts.partsOf(workDir));
        };
        for (const second of [{ audioChannels: 2 }, { audioRate: 44100 }]) {
            for (const [audio, different] of [['ac3', true], ['eac3', true], ['aac', false]]) assert.equal(await like(audio, second), different, `${audio} ${JSON.stringify(second)}`);
        }
        assert.equal(await like('ac3', {}), false);
    } finally { media.nativeTools.codecs = real; }
    await engine.deleteRecording(id);
});

test('deleting the recording stops the sample that is running, and nothing of it is left', { skip: skip || (process.platform === 'win32' && 'a shell script') }, async () => {
    const { id, workDir } = captured([source('h264+aac'), source('hevc+aac')]);
    const real = media.tools.ffmpegPath, stuck = path.join(sandbox, 'stuck-sample'), begun = path.join(sandbox, 'begun');
    fs.writeFileSync(stuck, `#!/bin/sh\ncase "$*" in *start_at_zero*) echo $$ >> '${begun}'; exec sleep 60;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    media.tools.ffmpegPath = stuck;
    try {
        const finishing = segments.finishOne(recordings.getById(id));
        for (let i = 0; i < 400 && !fs.existsSync(begun); i++) await new Promise(r => setTimeout(r, 25));
        assert.ok(fs.existsSync(begun), 'a sample is running');
        const at = Date.now();
        await engine.deleteRecording(id);
        await finishing;
        assert.ok(Date.now() - at < 5000, `the deletion took ${Date.now() - at} ms`);
        for (const pid of fs.readFileSync(begun, 'utf8').trim().split('\n')) assert.throws(() => process.kill(Number(pid), 0), /ESRCH/, 'no sample outlives it');
        assert.equal(fs.existsSync(workDir), false);
        assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), []);
    } finally { media.tools.ffmpegPath = real; }
});

/** Two parts, and an MP4 of both made with `args` (their sound and picture changed on the way). */
async function against(args, second = {}) {
    const { id, workDir } = captured([source('h264+aac', { seconds: 16 }), source('h264+aac', { seconds: 16, ...second })]);
    const mp4 = path.join(workDir, 'made.mp4');
    ff(['-i', segments.stitchArchive(workDir).file, ...args, '-preset', 'ultrafast', mp4]);
    return { id, mp4, list: await parts.partsOf(workDir) };
}
test('what is said to be missing: silence, a loss near a part\'s end only, and what gives nothing to compare', { skip }, async () => {
    for (const [args, second, said] of [
        [[], {}, null],
        [['-af', "volume=0:enable='gte(t,16)'"], {}, 'no sound from 0:00:16 to 0:00:32'],
        [['-af', "volume=0:enable='between(t,11,16)'"], {}, 'no sound from 0:00:00 to 0:00:16'],
        [['-vf', "select='lt(t,27)'"], {}, 'no picture from 0:00:16 to 0:00:32'],
        [[], { silent: true }, 'perhaps no sound from 0:00:16 to 0:00:32']]) {
        const { id, mp4, list } = await against(args, second);
        assert.equal(await parts.unplayed(list, mp4), said, args.join(' '));
        await engine.deleteRecording(id);
    }
});

test('a sample that takes too long ends the check: one wait, never one per part, and it is said', { skip }, async () => {
    const { id, mp4, list } = await against([]);
    const was = { ...parts.limits }, ffmpeg = media.tools.ffmpegPath;
    const stuck = path.join(sandbox, 'stuck');
    fs.writeFileSync(stuck, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    try {
        media.tools.ffmpegPath = stuck;
        for (const limit of [{ sampleMs: 300 }, { allMs: 300 }]) {
            Object.assign(parts.limits, was, limit);
            const at = Date.now();
            assert.equal(await parts.unplayed(list, mp4), 'not checked from 0:00:00 on');
            assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
        }
    } finally { Object.assign(parts.limits, was); media.tools.ffmpegPath = ffmpeg; }
    await engine.deleteRecording(id);
});

test('the MP4 cannot be made: the .ts holding every piece is never replaced by what preparation makes from it', { skip }, async () => {
    const real = { ...media.nativeTools };
    try {
        for (const [first, next] of [['h264+aac', 'hevc+ac3'], ['h264+aac', 'h264+ac3']]) {
            const { id, pieces } = captured([source(first), source(next)]);
            media.nativeTools.duration = async (file) => (file.endsWith('.partial') ? 1 : real.duration(file));
            let rec = await finish(id);
            Object.assign(media.nativeTools, real);
            assert.equal(path.extname(rec.file_path), '.ts');
            const note = rec.error;
            assert.equal(rec.native_status, 'failed', 'not queued: 4.7.1, after a rollback, would delete it for its MP4');
            recordings.setNativeStatus(id, 'pending'); // and if it is queued all the same
            for (let i = 0; i < 4 && ['pending', 'preparing'].includes(recordings.getById(id).native_status); i++) await media.prepareRecording(recordings.getById(id));
            rec = recordings.getById(id);
            assert.ok(kept(rec, pieces), `the .ts is gone: ${rec.file_path}, ${rec.native_status}`);
            assert.equal(rec.file_path, rec.segment_original);
            // #559: a Play makes nothing of it, as that would lack a part; nor is one an earlier version left beside it played.
            const beside = path.join(path.dirname(rec.file_path), `${path.basename(rec.file_path, '.ts')}.native.mp4`);
            for (const left of [false, true]) {
                if (left) ff(['-i', rec.file_path, '-map', '0:v:0', '-c', 'copy', beside]);
                await assert.rejects(media.ensureNativePlayback(rec), /changes format part-way/);
                const answer = await media.startNativePlaybackAndWait(rec);
                assert.deepEqual([answer.state, answer.reason], ['failed', 'remux-failed']);
                assert.match(answer.why, /downloaded one by one/);
                assert.equal(fs.existsSync(beside), left);
            }
            // One kept by an earlier version has no list of its parts: nobody is sent to downloads that aren't there.
            recordings.setSegmentFields(id, { segment_parts: null });
            const { why } = await media.startNativePlaybackAndWait(recordings.getById(id));
            assert.match(why, /changes format part-way.* It can be downloaded/);
            assert.doesNotMatch(why, /one by one/);
            assert.match(note, /went on in another format, and no file that plays/, '#559: it does not say that it plays');
            partsPlay(rec, [first, next]);
            await engine.deleteRecording(id);
            assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), []);
        }
    } finally { Object.assign(media.nativeTools, real); }
});

test('a .ts from before parts in different formats were looked for is never given up for its MP4; one known to be alike is', { skip }, async () => {
    const real = media.nativeTools.duration;
    for (const [kinds, before] of [[['h264+aac', 'hevc+aac'], true], [['h264+aac', 'h264+aac'], true], [['h264+aac', 'h264+aac'], false]]) {
        const { id, pieces } = captured(kinds.map(k => source(k)));
        media.nativeTools.duration = async (file) => (file.endsWith('.partial') ? 1 : real(file));
        let rec;
        try { rec = await finish(id); } finally { media.nativeTools.duration = real; }
        const ts = rec.file_path;
        assert.equal(path.extname(ts), '.ts');
        if (before) recordings.setSegmentFields(id, { segment_original: null, segment_keep: null, segment_parts: null, error: 'Gaps: 1, 9 s in all.' });
        recordings.setNativeStatus(id, 'pending');
        await media.prepareRecording(recordings.getById(id));
        rec = recordings.getById(id);
        assert.equal(rec.native_status, 'ready');
        assert.equal(fs.existsSync(ts), before);
        assert.equal(rec.file_path, before ? ts : ts.replace(/ts$/, 'mp4'));
        if (before) {
            assert.ok(fs.readFileSync(ts).equals(pieces));
            assert.match(rec.error, /^Gaps: 1, 9 s in all\. The recording may have gone on in another format: some of it may not play here\. The original is kept too, so it takes up space twice/);
        }
        await engine.deleteRecording(id);
        assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), []);
    }
});

test('Dolby with other channels that could not be put in one format: the row says the sound may be missing', { skip }, async () => {
    const { id } = captured([source('h264+ac3'), source('h264+ac3', { channels: 2 })]);
    const rec = await asBefore(() => finish(id));
    assert.match(rec.error, /: perhaps no sound from 0:00:12 to 0:00:24\. The original/);
    await engine.deleteRecording(id);
});

test('the warning about Dolby sound with other channels stays when the checks run out of time, and when the first part has no sound', { skip }, async () => {
    const p = (startSec, channels) => ({ list: 'unused', startSec, seconds: 12, video: 'h264', audio: channels && 'ac3', sound: channels ? `ac3 ${channels} channels 48000 Hz` : '' });
    const was = parts.limits.allMs;
    try {
        parts.limits.allMs = 0;
        assert.equal(await parts.unplayed([p(0, 6), p(12, 2)], 'unused'), 'perhaps no sound from 0:00:12 to 0:00:24; not checked from 0:00:00 on');
        assert.equal(await parts.unplayed([p(0, 0), p(12, 6), p(24, 2)], 'unused'), 'perhaps no sound from 0:00:24 to 0:00:36; not checked from 0:00:00 on');
    } finally { parts.limits.allMs = was; }
    // An MP4 that plays sound all through: only the formats say that the later Dolby may be missing elsewhere.
    const { id, workDir } = captured([source('h264'), source('h264+ac3'), source('h264+ac3', { channels: 2 })]);
    const mp4 = path.join(workDir, 'made.mp4');
    ff(['-i', segments.stitchArchive(workDir).file, '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000', '-t', '36', '-map', '0:v:0', '-map', '1:a', '-c:v', 'copy', '-c:a', 'ac3', '-ac', '6', mp4]);
    assert.equal(await parts.unplayed(await parts.partsOf(workDir), mp4), 'perhaps no sound from 0:00:24 to 0:00:36');
    await engine.deleteRecording(id);
});

test('#555: a .ts is not given a name whose MP4s would be another recording\'s', { skip }, async () => {
    const real = media.nativeTools.duration;
    try {
        for (const ext of ['.mp4', '.native.mp4']) {
            const { id } = captured([source('h264+aac')]);
            const name = path.join(share, 'Nine', recordings.getById(id).segment_name);
            const other = recordings.create({ scheduled_id: ++n, title: 'Other', channel_name: 'Nine', channel_logo: null, source_id: 1, channel_item_id: 'pos_1', file_path: name + ext, started_at: Date.now(), part: 1 });
            media.nativeTools.duration = async (file) => (file.endsWith('.partial') ? 1 : real(file));
            const rec = await finish(id);
            assert.equal(rec.file_path, `${name} (2).ts`);
            await engine.deleteRecording(id);
            recordings.delete(other.id);
        }
    } finally { media.nativeTools.duration = real; }
});

test('a damaged index ends the cutting with an error at once', { skip }, () => {
    const good = path.join(sandbox, 'index-good.mp4'), bad = path.join(sandbox, 'index-bad.mp4'), out = path.join(sandbox, 'index-cut.mp4');
    ff(['-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000', '-t', '4', '-c:a', 'ac3', '-ac', '6', good]);
    const whole = fs.readFileSync(good);
    assert.notEqual(mp4Join.cut(good, out, 0, 2, 'soun'), null);
    /** The file with one number of its index's `type` table overwritten. */
    const damaged = (type, at, value) => {
        const file = Buffer.from(whole), box = file.indexOf(type);
        assert.ok(box > 0, type);
        file.writeUInt32BE(value, box + at);
        fs.writeFileSync(bad, file);
    };
    // Past the box's name: version and flags, then the table's own numbers.
    for (const [type, at, value] of [['stsc', 16, 0xffffffff], ['stsz', 12, 0x7fffffff]]) {
        damaged(type, at, value);
        const began = Date.now();
        assert.throws(() => mp4Join.cut(bad, out, 0, 2, 'soun'), /index is not readable/, type);
        assert.ok(Date.now() - began < 2000, `${type}: ${Date.now() - began} ms`);
    }
});

test('the row says that the original is kept only once it is in its place on the share', { skip }, async () => {
    const { id, pieces } = captured([source('h264+aac'), source('hevc+aac')]);
    const copy = shareFs.copyInto;
    let beside = false;
    // The MP4 goes to the share; the copy of the pieces beside it does not, for now.
    replaceExport(shareFs, 'copyInto', async (target, ...rest) => {
        if (/\.ts(\.|$)/.test(path.basename(target))) { beside = true; throw new Error('the share has no room'); }
        return copy(target, ...rest);
    });
    let rec;
    try { rec = await finish(id); } finally { replaceExport(shareFs, 'copyInto', copy); }
    assert.ok(beside, 'it was tried');
    assert.equal(rec.segment_state, 'moving');
    assert.match(rec.error, /went on in another format/);
    assert.doesNotMatch(rec.error, /original is kept/);
    await segments.moveOne(rec);
    rec = recordings.getById(id);
    assert.ok(kept(rec, pieces));
    assert.match(rec.error, /\. The original is kept\.$/);
    assert.equal(rec.error.match(/original is kept/g).length, 1);
    await engine.deleteRecording(id);
});

test('the look at a capture\'s newest seconds ends at once when it is told to', { skip: skip || (process.platform === 'win32' && 'a shell script') }, async () => {
    const stuck = path.join(sandbox, 'stuck-look'), real = media.tools.ffmpegPath, end = new AbortController();
    fs.writeFileSync(stuck, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
    media.tools.ffmpegPath = stuck;
    try {
        const at = Date.now();
        const looked = parts.lacks(['a.ts'], 4, 5000, { signal: end.signal });
        setTimeout(() => end.abort(), 100);
        assert.equal(await looked, undefined);
        assert.ok(Date.now() - at < 3000, `${Date.now() - at} ms`);
    } finally { media.tools.ffmpegPath = real; }
});
