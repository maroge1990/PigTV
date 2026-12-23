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

const args = new TranscodeSession('http://provider.invalid/1.ts', { videoMode: 'copy', segmentType: 'mpegts', videoCodec: 'h264',
    audioCodec: 'ac3', audioChannels: 6 }).buildFFmpegArgs();
const mix = args[args.indexOf('-af') + 1];

test('#589: a sound in only the surround channels is heard in the stereo mix, from Dolby and from AAC', { skip }, () => {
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

test('#589: every surround layout comes out at one level, and none is nearer to clipping than in 4.17.1', { skip }, () => {
    assert.match(mix, /^pan=stereo/);
    const before = 'pan=stereo|FL=FL+0.707*FC+0.707*BL+0.5*LFE|FR=FR+0.707*FC+0.707*BR+0.5*LFE';
    // The peak, in dB, of the same tone on `channels` of a layout, as decoded sound (not cut off at 0 dB).
    const peak = (layout, channels, filter) => {
        const from = channels.map(c => `${c}=c0`).join('|');
        const run = spawnSync('ffmpeg', ['-hide_banner', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
            '-af', `aformat=sample_fmts=fltp,volume=8dB,pan=${layout}|${from},${filter},aformat=sample_fmts=fltp,astats=measure_perchannel=none`, '-f', 'null', '-'], { encoding: 'utf8' });
        const db = Number(/Peak level dB: (-?[\d.]+)/.exec(run.stderr)?.[1]);
        assert.ok(Number.isFinite(db), run.stderr);
        return db;
    };
    const LAYOUTS = { '5.1(side)': ['FL', 'FR', 'FC', 'LFE', 'SL', 'SR'], '5.1': ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR'],
        '7.1': ['FL', 'FR', 'FC', 'LFE', 'BL', 'BR', 'SL', 'SR'] };
    for (const [layout, all] of Object.entries(LAYOUTS)) {
        const now = peak(layout, all, mix), was = peak(layout, all, before);
        assert.ok(now <= was + 0.05, `${layout}: ${now} dB, was ${was}`);
    }
    for (const [part, side, back] of [['all of it', LAYOUTS['5.1(side)'], LAYOUTS['5.1']], ['the surrounds', ['SL', 'SR'], ['BL', 'BR']]]) {
        const dolby = peak('5.1(side)', side, mix), aac = peak('5.1', back, mix);
        assert.ok(Math.abs(dolby - aac) < 0.1, `${part}: Dolby ${dolby} dB, AAC ${aac} dB`);
    }
    const speech = Object.keys(LAYOUTS).map(layout => peak(layout, ['FC'], mix));
    assert.ok(Math.max(...speech) - Math.min(...speech) < 0.1, `the voices: ${speech} dB`);
});
