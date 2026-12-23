const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('livedownmix');
process.chdir(sandbox);
const { TranscodeSession } = require(path.join(sandbox, 'server/services/transcodeSession.mts'));
after(() => removeSandbox(sandbox));

// --- #589: the 5.1 -> stereo mix keeps the surrounds, whichever pair of channels the decoder calls them ---

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const skip = spawnSync('ffmpeg', ['-version']).status !== 0 && 'ffmpeg is not installed here';

test('#589: a sound in only the surround channels is heard in the stereo mix, from Dolby and from AAC', { skip }, () => {
    const args = new TranscodeSession('http://provider.invalid/1.ts', { videoMode: 'copy', segmentType: 'mpegts', videoCodec: 'h264',
        audioCodec: 'ac3', audioChannels: 6 }).buildFFmpegArgs();
    const mix = args[args.indexOf('-af') + 1];
    assert.match(mix, /^pan=stereo/);
    for (const [codec, ext] of [['ac3', 'ac3'], ['eac3', 'eac3'], ['aac', 'aac']]) {
        for (const [what, channel] of [['the centre', 'c2'], ['the left surround', 'c4'], ['the right surround', 'c5']]) {
            const file = path.join(sandbox, `tone.${ext}`);
            const others = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'].map(c => `${c}=${c === channel ? '1' : '0'}*c0`).join('|');
            const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
                '-af', `pan=5.1|${others}`, '-c:a', codec, '-b:a', '384k', file], { encoding: 'utf8' });
            assert.equal(made.status, 0, made.stderr);
            const heard = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-af', `${mix},volumedetect`, '-f', 'null', '-'], { encoding: 'utf8' });
            const mean = Number(/mean_volume: (-?[\d.]+) dB/.exec(heard.stderr)?.[1]);
            assert.ok(mean > -40, `${codec}, ${what}: ${mean} dB`);
            fs.rmSync(file);
        }
    }
});
