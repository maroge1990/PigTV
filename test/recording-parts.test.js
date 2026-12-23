const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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
/** 12 s of MPEG-TS, e.g. 'h264+aac'; `silent`: its sound is silence; `beat`: a flash and a beep every second. */
function source(kind, { silent = false, beat = false } = {}) {
    const key = `${kind}${silent}${beat}`;
    if (!sources.has(key)) {
        const [video, audio] = kind.split('+');
        const file = path.join(sandbox, `${key}.ts`);
        ff(['-f', 'lavfi', '-i', beat ? "color=black:s=320x180:r=25,drawbox=c=white:t=fill:enable='lt(mod(t,1),0.1)'" : 'testsrc2=size=320x180:rate=25', '-f', 'lavfi', '-i', silent ? 'anullsrc=r=48000' : beat ? "aevalsrc='if(lt(mod(t,1),0.1),0.8*sin(2*PI*800*t),0)':s=48000" : 'sine=frequency=500:sample_rate=48000', '-t', '12',
            '-map', '0:v', ...(audio ? ['-map', '1:a', '-c:a', audio, '-ac', audio === 'aac' ? '2' : '6'] : []),
            ...(video === 'hevc' ? ['-c:v', 'libx265', '-x265-params', 'log-level=error'] : ['-c:v', 'libx264']), '-preset', 'ultrafast', '-g', '50', '-pix_fmt', 'yuv420p',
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
/** Run `fn` while no part's sound can be put in another format. */
async function withoutSound(fn) {
    const real = media.nativeTools.ffmpeg;
    media.nativeTools.ffmpeg = async (args, opts) => (args.at(-1).includes(`${path.sep}sound${path.sep}`) ? { code: 1, tail: ['no'] } : real(args, opts));
    try { return await fn(); } finally { media.nativeTools.ffmpeg = real; }
}
/** When the sound of `file` beeps, in seconds, and when its picture flashes. */
function beats(file) {
    const rises = (args, width, rate, loud, quiet) => {
        const b = spawnSync('ffmpeg', ['-v', 'error', '-i', file, ...args, '-'], { maxBuffer: 1 << 28 }).stdout, at = [];
        let since = Infinity;
        for (let i = 0; i < b.length / width; i++) {
            if (Math.abs(width === 2 ? b.readInt16LE(i * 2) : b[i]) > loud) { if (since > quiet) at.push(i / rate); since = 0; } else since++;
        }
        return at;
    };
    return { flashes: rises(['-map', '0:v:0', '-vf', 'fps=25,scale=1:1', '-pix_fmt', 'gray', '-f', 'rawvideo'], 1, 25, 150, 5),
        beeps: rises(['-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', '8000', '-f', 's16le'], 2, 8000, 2000, 2000) };
}

/** Is this recording's every piece, byte for byte, still in a file it owns? */
const kept = (rec, pieces) => Boolean(rec.segment_original) && fs.existsSync(rec.segment_original) && fs.readFileSync(rec.segment_original).equals(pieces);

for (const [first, next, lost] of [['h264+aac', 'h264+ac3', 'sound'], ['h264+ac3', 'h264+aac', 'sound'], ['h264+aac', 'hevc+aac', 'picture'], ['hevc+aac', 'h264+aac', 'picture'],
    ['h264', 'h264+aac', 'sound']]) {
    test(`${first} then ${next}: the pieces are kept, and the row says what is missing from when`, { skip }, async () => {
        const { id, workDir, pieces } = captured([source(first), source(next)], 'Gaps: 1, 9 s in all (the last: the provider failed).');
        const rec = lost === 'sound' ? await withoutSound(() => finish(id)) : await finish(id);
        assert.equal(rec.status, 'completed');
        assert.ok(kept(rec, pieces), `the pieces are gone: ${rec.file_path}, ${rec.segment_keep}`);
        assert.match(rec.error, /^Gaps: 1, 9 s in all \(the last: the provider failed\)\. /, 'what the row said before stays');
        assert.match(rec.error, path.extname(rec.file_path) === '.mp4' ? new RegExp(`no ${lost} from 0:00:12 to 0:00:24`) : /differ in format/);
        assert.equal(fs.existsSync(workDir), false, 'they are on the share, not in appdata');
        await engine.deleteRecording(id);
        assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), [], 'deleting the recording deletes them');
    });
}

for (const [kinds, codec, channels] of [[['aac', 'ac3', 'ac3'], 'ac3', 6], [['ac3', 'ac3', 'aac'], 'ac3', 6], [['aac', 'aac', 'ac3'], 'aac', 2], [[null, 'aac'], 'aac', 2]]) {
    test(`sound that changes format (${kinds.map(k => k || 'none').join(', ')}): all of it plays, in step with the picture, and nothing is kept`, { skip }, async () => {
        const { id } = captured(kinds.map(k => source(k ? `h264+${k}` : 'h264', { beat: true })));
        const rec = await finish(id);
        assert.equal(path.extname(rec.file_path), '.mp4');
        assert.equal(rec.segment_keep, null, rec.segment_keep);
        assert.equal(rec.error, null);
        const { audio, audioChannels } = await media.probeCodecs(rec.file_path);
        assert.deepEqual([audio, audioChannels], [codec, channels], 'the format most of it has');
        const { flashes, beeps } = beats(rec.file_path);
        const silent = kinds[0] ? 0 : 12;
        assert.equal(flashes.length, kinds.length * 12);
        assert.equal(beeps.length, flashes.length - silent);
        for (const [i, beep] of beeps.entries()) assert.ok(Math.abs(beep - flashes[i + silent]) < 0.08, `beep ${beep} s, flash ${flashes[i + silent]} s`);
        await engine.deleteRecording(id);
    });
}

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

test('parts whose format differs but which all play: nothing is kept', { skip }, async () => {
    const { id } = captured([source('h264+aac'), source('h264')]); // the second has no sound of its own to lose
    const rec = await finish(id);
    assert.equal(path.extname(rec.file_path), '.mp4');
    assert.equal(rec.segment_keep, null, rec.segment_keep);
    await engine.deleteRecording(id);
});

test('a part that is silent throughout proves nothing about its sound: the pieces are kept', { skip }, async () => {
    const { id, pieces } = captured([source('h264+aac'), source('h264+ac3', { silent: true })]);
    const rec = await finish(id);
    assert.ok(kept(rec, pieces));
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
            for (let i = 0; i < 4 && ['pending', 'preparing'].includes(recordings.getById(id).native_status); i++) await media.prepareRecording(recordings.getById(id));
            rec = recordings.getById(id);
            assert.ok(kept(rec, pieces), `the .ts is gone: ${rec.file_path}, ${rec.native_status}`);
            assert.equal(rec.file_path, rec.segment_original);
            assert.match(note, /differ in format \(h264 and aac, then /);
            await engine.deleteRecording(id);
            assert.deepEqual(fs.readdirSync(path.join(share, 'Nine')), []);
        }
    } finally { Object.assign(media.nativeTools, real); }
});
