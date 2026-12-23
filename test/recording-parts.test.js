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
function source(kind, { silent = false, beat = false, b = false, seconds = 12, size = '320x180' } = {}) {
    const key = `${kind}${silent}${beat}${b}${seconds}${size}`;
    if (!sources.has(key)) {
        const [video, audio] = kind.split('+');
        const file = path.join(sandbox, `${key}.ts`);
        ff(['-f', 'lavfi', '-i', beat ? `color=black:s=${size}:r=25,drawbox=c=white:t=fill:enable='lt(mod(t,1),0.1)'` : `testsrc2=size=${size}:rate=25`,
            '-f', 'lavfi', '-i', silent ? 'anullsrc=r=48000' : beat ? "aevalsrc='if(lt(mod(t,1),0.1),0.8*sin(2*PI*800*t),0)':s=48000" : 'sine=frequency=500:sample_rate=48000', '-t', String(seconds),
            '-map', '0:v', ...(audio ? ['-map', '1:a', '-c:a', audio, '-ac', audio === 'aac' ? '2' : '6'] : []),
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
        const out = path.join(sandbox, 'part.mp4'), begins = mp4Join.cut(file, out, start + 0.5, (starts[i + 1] ?? start + 60) - start - 0.6);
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
        assert.equal(fs.existsSync(workDir), false, 'they are on the share, not in appdata');
        await engine.deleteRecording(id);
        assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), [], 'deleting the recording deletes them');
    });
}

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
    ['sound only: none at first', [['h264'], ['h264+aac']], ['aac', 2], 1]]) {
    test(`the format changes (${name}): all of it plays, sound in step with the picture, and the pieces are kept`, { skip }, async () => {
        const { id, pieces, workDir } = captured(list.map(([kind, options]) => source(kind, { ...options, beat: true })));
        const starts = (await parts.partsOf(workDir)).map(p => p.startSec);
        const rec = await finish(id);
        assert.equal(path.extname(rec.file_path), '.mp4');
        assert.equal(rec.error, null, 'nothing is missing');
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
            assert.match(note, /went on in another format, and no file that plays/, '#559: it does not say that it plays');
            await engine.deleteRecording(id);
            assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), []);
        }
    } finally { Object.assign(media.nativeTools, real); }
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
