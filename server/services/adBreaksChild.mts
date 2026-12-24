/**
 * Runs adBreaks over one recording, in a process of its own (started by adDetect.mts): hours of pictures would hold up the
 * server. One ffmpeg reads the file once: its key frames, small and grey, and its sound. The verdict goes to standard output
 * as JSON. Told to stop (SIGTERM, or its standard input closes: the server ended), it ends its ffmpeg first and waits for it: in
 * the container the server is process 1, which never clears away a process that lost its parent.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { FRAME_BYTES, HEIGHT, SOUND_RATE, SOUND_STEP, WIDTH, Watcher } from './adBreaks.mts';
import type { Readable } from 'node:stream';
import type { Socket } from 'node:net';

export interface BreaksJob { ffmpeg: string; file: string; seconds: number }

const job = JSON.parse(process.argv[2]!) as BreaksJob;
// One picture about every 2 seconds, further apart in a very long recording: each is kept (about 20 KB) until the end.
const every = Math.max(1.8, (job.seconds || 0) / 12000);
let ffmpeg: ChildProcess | null = null, stopped = false;
const stop = (): void => {
    stopped = true;
    process.exitCode = 1;
    if (!ffmpeg?.pid || ffmpeg.exitCode !== null || ffmpeg.signalCode !== null) process.exit(1);
    ffmpeg.once('exit', () => process.exit(1));
    ffmpeg.kill('SIGKILL');
};
process.on('SIGTERM', stop);
process.on('uncaughtException', (err) => { console.error(err.message); stop(); });
const proc = ffmpeg = spawn(job.ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-threads', '1', '-skip_frame', 'nokey', '-i', job.file,
    '-map', '0:v:0', '-vf', `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${every})',scale=${WIDTH}:${HEIGHT},format=gray,showinfo=checksum=0`,
    '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', 'pipe:1',
    // As FLV, which gives each piece of sound its own time. Not on stderr beside the pictures' times: two threads write there and their
    // lines mix. Not aresample's first_pts=0 either: where the sound's format changes (stereo adverts in a 5.1 match) ffmpeg starts
    // the filters again, and each start then writes silence from 0 on (both 24 Dec 2026, on full-size recordings).
    '-map', '0:a:0', '-af', `aresample=${SOUND_RATE},aformat=sample_fmts=s16:channel_layouts=mono,asetnsamples=n=${SOUND_STEP}:p=0`,
    '-c:a', 'pcm_s16le', '-flvflags', 'no_duration_filesize', '-f', 'flv', 'pipe:3'],
{ stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
process.stdin.on('close', stop).resume();
(process.stdin as Socket).unref();

const watcher = new Watcher();
// showinfo tells each picture's time on stderr, in the order the pictures come; either may be ahead of the other.
const times: number[] = [];
const pictures: Buffer[] = [];
const spare: Buffer[] = []; // pictures done with, to be filled again
const MAX_WAITING = 200; // pictures without a time: about 16 MB
const pair = (): void => { while (times.length && pictures.length) { const p = pictures.shift()!; watcher.picture(times.shift()!, p); spare.push(p); } if (pictures.length > MAX_WAITING && !stopped) { fail('the pictures and their times do not match'); stop(); } };

let line = '', said = '';
proc.stderr!.setEncoding('utf8').on('data', (text: string) => {
    const lines = (line + text).split('\n');
    line = lines.pop()!;
    for (const l of lines) {
        // Its line begins with these words in one write; what another thread says may be mixed in after them.
        const t = [...l.matchAll(/n:\s*\d+ pts:\s*\S+ pts_time:\s*(-?[\d.]+)/g)];
        if (t.length) times.push(...t.map(m => Number(m[1]))); else if (l.trim() && !l.includes('Parsed_showinfo')) said = l.trim();
    }
    pair();
});
let part: Buffer = Buffer.alloc(FRAME_BYTES), filled = 0;
proc.stdout!.on('data', (chunk: Buffer) => {
    for (let i = 0; i < chunk.length;) {
        const n = chunk.copy(part, filled, i, i + FRAME_BYTES - filled);
        i += n; filled += n;
        if (filled === FRAME_BYTES) { pictures.push(part); part = spare.pop() ?? Buffer.alloc(FRAME_BYTES); filled = 0; }
    }
    pair();
});
// FLV: a 13 byte start, then tags of 11 bytes (kind, size, time in ms), what they hold (sound: a format byte, then samples) and 4 bytes.
let flv = Buffer.alloc(0), begun = false;
(proc.stdio[3] as Readable).on('data', (chunk: Buffer) => {
    flv = Buffer.concat([flv, chunk]);
    let at = 0;
    if (!begun) { if (flv.length < 13) return; at = 13; begun = true; }
    while (flv.length >= at + 11) {
        const size = flv.readUIntBE(at + 1, 3);
        if (flv.length < at + 15 + size) break;
        if (flv[at] === 8) watcher.sound((flv.readUIntBE(at + 4, 3) + flv[at + 7]! * 0x1000000) / 1000, flv.subarray(at + 12, at + 11 + size));
        at += 15 + size;
    }
    flv = flv.subarray(at);
});

const fail = (why: string): void => { console.error(why); process.exitCode = 1; };
proc.on('error', (err) => fail(err.message));
proc.on('close', (code) => {
    if (stopped) return;
    if (code !== 0) return fail(said || `ffmpeg exited with code ${code}`);
    // A time too many or too few would put every later picture in the wrong place, and the breaks with them.
    if (times.length || pictures.length) return fail('the pictures and their times do not match');
    process.stdout.write(JSON.stringify(watcher.verdict()));
});
