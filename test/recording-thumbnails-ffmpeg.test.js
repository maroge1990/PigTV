const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
    sandbox, media, thumbs, recordings, hasFfmpeg, X264, hasX265, ROOT, TUNING, starts, makeRecording,
    get, readyAnswer, leftovers
} = require('./helpers/thumbsServer');

// #378: the thumbnail strips a real ffmpeg makes: which picture each cell holds, resolution changes, odd pixel aspects.

/** The 10x10 cells of a sheet that hold a picture (testsrc is bright; tile's padding is black). */
function populatedCells(file) {
    const raw = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(raw.status, 0);
    const W = 3200, cellW = 320, cellH = 180;
    let filled = 0;
    for (let cell = 0; cell < 100; cell++) {
        const x0 = (cell % 10) * cellW, y0 = Math.floor(cell / 10) * cellH;
        let sum = 0;
        for (let y = y0; y < y0 + cellH; y += 4) for (let x = x0; x < x0 + cellW; x += 4) sum += raw.stdout[y * W + x];
        if (sum / ((cellW / 4) * (cellH / 4)) > 40) filled++;
    }
    return filled;
}

/** A recording whose file ffmpeg makes from `input` (lavfi) with `encode`, its row's duration `durationSec`; made ready. */
async function realSheet(durationSec, {
    input = `testsrc=size=640x360:rate=25:duration=${durationSec}`, encode = ['-c:v', ...X264, '-g', '25', '-pix_fmt', 'yuv420p'],
    videoAfterAudioSec = 0, make = null
} = {}) {
    const r = makeRecording({ durationSec });
    if (make) make(r.file);
    else if (!videoAfterAudioSec) {
        const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', input, ...encode, '-f', 'mp4', r.file]);
        assert.equal(made.status, 0, String(made.stderr));
    } else {
        // Audio from 0, video from `videoAfterAudioSec` (as a broadcast capture often starts).
        const base = `${r.file}.base.mp4`;
        const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', input, '-f', 'lavfi', '-i', `sine=d=${durationSec + 0.2}`,
            '-map', '0:v', '-map', '1:a', ...encode, '-c:a', 'aac', '-f', 'mp4', base]);
        assert.equal(made.status, 0, String(made.stderr));
        const shifted = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-itsoffset', String(videoAfterAudioSec), '-i', base, '-i', base,
            '-map', '0:v', '-map', '1:a', '-c', 'copy', '-f', 'mp4', r.file]);
        assert.equal(shifted.status, 0, String(shifted.stderr));
        fs.unlinkSync(base);
        const starts = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,start_time', '-of', 'csv=p=0', r.file], { encoding: 'utf8' }).stdout;
        assert.match(starts, new RegExp(`video,${videoAfterAudioSec.toFixed(6)}`));
        assert.match(starts, /audio,0\.000000/);
    }
    media.setToolPaths({ ffmpegPath: 'ffmpeg' });
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const ready = await readyAnswer(r.id, 30000);
    const folder = path.join(ROOT, `rec-${r.id}`);
    const gen = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8')).gen;
    return { ready, folder, file: path.join(folder, `sheet-${gen}-001.jpg`) };
}

/** The colour of a 10x10 patch of a sheet centred at (x, y), as cellColours names them. */
function patchColour(file, x, y) {
    const raw = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-vf', `crop=10:10:${x - 5}:${y - 5}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1024 * 1024 });
    assert.equal(raw.status, 0);
    const sum = [0, 0, 0];
    for (let i = 0; i < 100; i++) for (let c = 0; c < 3; c++) sum[c] += raw.stdout[i * 3 + c];
    const [r, g, b] = sum.map(v => v / 100);
    return r > 150 && g < 80 && b < 80 ? 'red' : g > 90 && r < 60 && b < 60 ? 'green' : b > 150 && r < 60 && g < 60 ? 'blue'
        : r < 30 && g < 30 && b < 30 ? 'black' : 'other';
}

/** Each cell's colour on a sheet: 'red', 'green', 'blue', 'black' (tile's padding) or 'other', from a patch at its centre. */
function cellColours(file) {
    const raw = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(raw.status, 0);
    const out = [];
    for (let cell = 0; cell < 100; cell++) {
        const cx = (cell % 10) * 320 + 160, cy = Math.floor(cell / 10) * 180 + 90;
        const sum = [0, 0, 0];
        let n = 0;
        for (let y = cy - 10; y < cy + 10; y++) for (let x = cx - 10; x < cx + 10; x++) {
            for (let c = 0; c < 3; c++) sum[c] += raw.stdout[(y * 3200 + x) * 3 + c];
            n++;
        }
        const [r, g, b] = sum.map(v => v / n);
        out.push(r > 150 && g < 80 && b < 80 ? 'red' : g > 90 && r < 60 && b < 60 ? 'green' : b > 150 && r < 60 && g < 60 ? 'blue'
            : r < 30 && g < 30 && b < 30 ? 'black' : 'other');
    }
    return out;
}

test('real ffmpeg: a 30 s clip gives one 10x10 sheet of 320x180 pictures, three of them used', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(30);
    assert.equal(ready.body.intervalSec, 10);
    assert.equal(ready.body.count, 3);
    assert.equal(ready.body.sheets.length, 1);
    const sheet = await get(ready.body.sheets[0]);
    assert.equal(sheet.status, 200);
    assert.equal(sheet.body[0], 0xff); assert.equal(sheet.body[1], 0xd8, 'a JPEG');
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8' });
    assert.equal(probe.stdout.trim(), '3200,1800');
    assert.equal(populatedCells(file), 3);
});

test('real ffmpeg: a 14 s clip (not a multiple of the interval) advertises exactly the cells that hold a picture', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(14);
    assert.equal(ready.body.intervalSec, 10);
    assert.equal(ready.body.count, populatedCells(file));
    assert.equal(ready.body.count, 2, 'k = 0 and 1 (the slot at 20 s is past the clip)');
});

test('real ffmpeg: each cell is the last key frame at or before k * interval (key frames at 0, 9, 13, 22 s of 24.5 s)', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // Red from 0, green from 9, blue from 13; key frames only at 0, 9, 13 and 22 s; the clip ends at 24.5 s.
    const { ready, file } = await realSheet(24.5, {
        input: 'color=c=red:s=640x360:r=25:d=9[a];color=c=green:s=640x360:r=25:d=4[b];color=c=blue:s=640x360:r=25:d=11.5[c];[a][b][c]concat=n=3:v=1:a=0',
        encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '1000', '-keyint_min', '1000', '-sc_threshold', '0', '-force_key_frames', '0,9,13,22']
    });
    assert.equal(ready.body.intervalSec, 10);
    const colours = cellColours(file);
    // 0 s: the red at 0 (not the green at 9); 10 s: the green at 9 (not the blue at 13); 20 s: the blue at 13 (not 22).
    assert.deepEqual(colours.slice(0, ready.body.count), ['red', 'green', 'blue']);
    assert.ok(colours.slice(ready.body.count).every(c => c === 'black'), 'nothing past the count');
});

test('real ffmpeg: a file far longer than its stored duration still makes only the reserved sheets', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // The row says 30 s (one sheet reserved); the file runs 1100 s: 111 pictures, two sheets without the encoder's cap.
    thumbs.tuning.sheetMaxBytes = TUNING.sheetMaxBytes; // the real estimate: a real sheet
    const { ready, folder } = await realSheet(30, {
        input: 'testsrc=size=64x36:rate=1:duration=1100', encode: ['-c:v', ...X264, '-g', '10', '-pix_fmt', 'yuv420p']
    });
    assert.equal(ready.body.sheets.length, 1);
    assert.equal(ready.body.count, 100);
    assert.deepEqual(fs.readdirSync(folder).filter(n => n.startsWith('sheet-')).length, 1, 'no second sheet was ever written');
    assert.deepEqual(leftovers(), []);
});

test('real ffmpeg: video starting after the audio is anchored at time zero (multi-slot, coloured key frames)', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // As the at-or-before test, with the video 0.08 s after the audio: cell 0 is still the first picture, not 10 s's.
    const { ready, file } = await realSheet(24.5, {
        input: 'color=c=red:s=640x360:r=25:d=9[a];color=c=green:s=640x360:r=25:d=4[b];color=c=blue:s=640x360:r=25:d=11.5[c];[a][b][c]concat=n=3:v=1:a=0',
        encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '1000', '-keyint_min', '1000', '-sc_threshold', '0', '-force_key_frames', '0,9,13,22'],
        videoAfterAudioSec: 0.08
    });
    assert.equal(ready.body.count, 3);
    assert.deepEqual(cellColours(file).slice(0, 4), ['red', 'green', 'blue', 'black']);
});

test('real ffmpeg: a short clip whose video starts after the audio still has its one picture', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(8, {
        input: 'color=c=red:s=640x360:r=25:d=8', encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '25'], videoAfterAudioSec: 0.08
    });
    assert.equal(ready.body.count, 1);
    assert.deepEqual(cellColours(file).slice(0, 2), ['red', 'black']);
});

/** 24 s of red at 640x360, then 24 s of blue at 1280x720 (a 4:3 one at 640x480 in 4:4:4 for the TS), as `container`. */
function resolutionChange(file, container, { anamorphic = false } = {}) {
    const tmp = fs.mkdtempSync(path.join(sandbox, 'rc-'));
    const part = (name, colour, size, pixFmt, sar = '1') => {
        const out = path.join(tmp, name);
        const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${colour}:s=${size}:r=25:d=24,setsar=${sar}`,
            '-c:v', ...X264, '-pix_fmt', pixFmt, '-g', '25', '-f', 'mpegts', out]);
        assert.equal(made.status, 0, String(made.stderr));
        return out;
    };
    const second = anamorphic ? part('b.ts', 'blue', '720x576', 'yuv420p', '64/45')
        : container === 'mpegts' ? part('b.ts', 'blue', '640x480', 'yuv444p') : part('b.ts', 'blue', '1280x720', 'yuv420p');
    const list = path.join(tmp, 'list.txt');
    fs.writeFileSync(list, `file '${part('a.ts', 'red', '640x360', 'yuv420p')}'\nfile '${second}'\n`);
    const joined = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-f', container, file]);
    assert.equal(joined.status, 0, String(joined.stderr));
    fs.rmSync(tmp, { recursive: true, force: true });
}

for (const container of ['mpegts', 'mp4']) {
    test(`real ffmpeg: a resolution change mid-recording (${container}) keeps one sampler and one sheet: 0-20 s red, 30-40 s blue`, { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
        const { ready, file } = await realSheet(48, { make: (f) => resolutionChange(f, container) });
        assert.equal(ready.body.intervalSec, 10);
        assert.equal(ready.body.count, 5, 'slots 0, 10, 20, 30 and 40 s, once each');
        assert.equal(ready.body.sheets.length, 1);
        assert.deepEqual(cellColours(file).slice(0, 6), ['red', 'red', 'red', 'blue', 'blue', 'black']);
        if (container === 'mpegts') {
            // The 4:3 half is fitted at 240x180 and centred: 40 px of black on each side of cells 3 and 4 (pad
            // evaluated per frame; once, it kept the 16:9 geometry and left the picture against the left edge).
            for (const cell of [3, 4]) {
                const x0 = cell * 320;
                assert.equal(patchColour(file, x0 + 15, 90), 'black', `cell ${cell}: black on the left`);
                assert.equal(patchColour(file, x0 + 305, 90), 'black', `cell ${cell}: black on the right`);
                assert.equal(patchColour(file, x0 + 60, 90), 'blue', `cell ${cell}: the picture starts after the left band`);
            }
        }
    });
}

/** Blue at `x0 + 15` and `x0 + 305` of a cell row's middle: the picture fills the 16:9 cell, no side bars. */
function fillsCell(file, cell) {
    const x0 = (cell % 10) * 320, y = Math.floor(cell / 10) * 180 + 90;
    assert.equal(patchColour(file, x0 + 15, y), 'blue', `cell ${cell}: no bar on the left`);
    assert.equal(patchColour(file, x0 + 305, y), 'blue', `cell ${cell}: no bar on the right`);
}

// Not yet: the ffmpeg command line gives every decoded frame its stream's aspect (the first SPS's), so a switch to
// anamorphic mid-file still arrives at the filters as square pixels (with filter rebuilding on or off). Kept as a todo.
test('real ffmpeg: a switch to anamorphic SD (720x576, SAR 64:45: 16:9 on screen) fills the 16:9 cells, slots intact', {
    skip: !hasFfmpeg && 'no ffmpeg', todo: 'ffmpeg CLI overrides a frame\'s aspect with its stream\'s (#378)'
}, async () => {
    const { ready, file } = await realSheet(48, { make: (f) => resolutionChange(f, 'mpegts', { anamorphic: true }) });
    assert.equal(ready.body.count, 5, 'slots 0, 10, 20, 30 and 40 s, once each');
    assert.deepEqual(cellColours(file).slice(0, 6), ['red', 'red', 'red', 'blue', 'blue', 'black']);
    for (const cell of [3, 4]) fillsCell(file, cell);
});

test('real ffmpeg: a recording anamorphic throughout (720x576, SAR 64:45) fills the 16:9 cells', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    const { ready, file } = await realSheet(24, {
        input: 'color=c=blue:s=720x576:r=25:d=24,setsar=64/45', encode: ['-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '25']
    });
    assert.equal(ready.body.count, 3);
    for (const cell of [0, 1, 2]) fillsCell(file, cell);
});

test('real ffmpeg: an outlandish pixel aspect (SAR 65535:128) still makes a fitted picture, never a huge frame', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
    // On Linux, ffmpeg runs under a 1 GB address-space limit: enough for the fit into the cell (it needs about 600 MB of
    // address space here), not for a 368,634x576 intermediate frame.
    let tool = 'ffmpeg';
    if (process.platform === 'linux') {
        tool = path.join(sandbox, 'ffmpeg-1gb');
        fs.writeFileSync(tool, '#!/bin/sh\nulimit -v 1000000\nexec ffmpeg "$@"\n');
        fs.chmodSync(tool, 0o755);
    }
    const make = (file) => {
        const plain = `${file}.plain.ts`;
        const a = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=720x576:r=25:d=24',
            '-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '25', '-f', 'mpegts', plain]);
        assert.equal(a.status, 0, String(a.stderr));
        const b = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', plain, '-c', 'copy', '-bsf:v', 'h264_metadata=sample_aspect_ratio=65535/128', '-f', 'mpegts', file]);
        assert.equal(b.status, 0, String(b.stderr));
        fs.unlinkSync(plain);
        const sar = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=sample_aspect_ratio', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout;
        assert.match(sar, /65535:128/);
        media.setToolPaths({ ffmpegPath: tool });
    };
    const r = makeRecording({ durationSec: 24 });
    make(r.file);
    assert.equal((await get(`/api/recordings/${r.id}/thumbnails`)).status, 202);
    const ready = await readyAnswer(r.id, 30000);
    assert.equal(ready.body.count, 3);
    const gen = JSON.parse(fs.readFileSync(path.join(ROOT, `rec-${r.id}`, 'manifest.json'), 'utf8')).gen;
    // An aspect outside 1/4..4 is taken as square: 720x576 fitted at 225x180 and centred, bars at the sides.
    const sheet = path.join(ROOT, `rec-${r.id}`, `sheet-${gen}-001.jpg`);
    assert.equal(patchColour(sheet, 15, 90), 'black');
    assert.equal(patchColour(sheet, 160, 90), 'blue');
});

for (const [label, sar] of [['narrow', '64/65535'], ['wide', '65535/128']]) {
    test(`real ffmpeg: a 1920x1080 file claiming a ${label} pixel aspect (SAR ${sar}) still publishes a sheet`, { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
        // Such an aspect would fit one side to 0 px (pad then fails and the run makes nothing): outside 1/4..4 it is
        // taken as square pixels.
        const make = (file) => {
            const plain = `${file}.plain.ts`;
            const a = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=1920x1080:r=2:d=24',
                '-c:v', ...X264, '-pix_fmt', 'yuv420p', '-g', '2', '-f', 'mpegts', plain]);
            assert.equal(a.status, 0, String(a.stderr));
            const b = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', plain, '-c', 'copy', '-bsf:v', `h264_metadata=sample_aspect_ratio=${sar}`, '-f', 'mpegts', file]);
            assert.equal(b.status, 0, String(b.stderr));
            fs.unlinkSync(plain);
            assert.match(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=sample_aspect_ratio', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout, new RegExp(sar.replace('/', ':')));
        };
        const { ready, file } = await realSheet(24, { make });
        assert.equal(ready.body.count, 3);
        for (const cell of [0, 1, 2]) fillsCell(file, cell); // 16:9 square pixels: the whole cell
    });
}

test('real ffmpeg: a very wide coded size at an in-range aspect (32768x182 HEVC, SAR 4:1) still publishes a sheet', { skip: !hasX265 && 'no ffmpeg with libx265' }, async () => {
    // Its fit is 320 x 0.44 px: the fitted sides are worked out from the display aspect and never below 2 px.
    const fixture = path.join(sandbox, 'wide-hevc.ts');
    // 2 s encoded (HEVC at this size is slow), then repeated to 24 s without encoding it again: a key frame each second, as
    // encoding all of it gives (no B-frames, and MP4 first, so that every repeat keeps its times).
    const once2s = path.join(sandbox, 'wide-hevc-once.mp4');
    const made = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=32768x182:r=2:d=2,setsar=4/1',
        '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error:keyint=2:bframes=0:pools=1:frame-threads=1', '-pix_fmt', 'yuv420p', '-f', 'mp4', once2s]);
    assert.equal(made.status, 0, String(made.stderr));
    const repeated = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-stream_loop', '11', '-i', once2s, '-c', 'copy', '-f', 'mpegts', fixture]);
    assert.equal(repeated.status, 0, String(repeated.stderr));
    const { ready } = await realSheet(24, { make: (file) => fs.renameSync(fixture, file) });
    assert.equal(ready.body.count, 3);
    assert.equal(ready.body.sheets.length, 1);
});
