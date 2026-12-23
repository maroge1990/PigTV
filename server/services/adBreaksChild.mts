/**
 * Runs adBreaks over one recording, in a process of its own (started by adDetect.mts): hours of pictures would hold up the
 * server. One ffmpeg reads the file once: its key frames, small and grey, and its sound. The verdict goes to standard output
 * as JSON. When the server ends or kills this process, its ffmpeg ends with it.
 */
import { spawn } from 'node:child_process';
import { FRAME_BYTES, HEIGHT, SOUND_RATE, WIDTH, Watcher } from './adBreaks.mts';
import type { Readable } from 'node:stream';
import type { Socket } from 'node:net';

export interface BreaksJob { ffmpeg: string; file: string; seconds: number }

const job = JSON.parse(process.argv[2]!) as BreaksJob;
// No closer than this: a channel that sends a key frame twice a second would otherwise fill the memory over a long night.
const every = Math.max(0.9, (job.seconds || 0) / 15000);
const proc = spawn(job.ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-threads', '1', '-skip_frame', 'nokey', '-i', job.file,
    '-map', '0:v:0', '-vf', `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${every})',scale=${WIDTH}:${HEIGHT},format=gray,showinfo=checksum=0`,
    '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', 'pipe:1',
    '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(SOUND_RATE), '-f', 's16le', 'pipe:3'],
{ stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
process.stdin.on('close', () => { proc.kill('SIGKILL'); process.exit(1); }).resume();
(process.stdin as Socket).unref();

const watcher = new Watcher();
// showinfo tells each picture's time on stderr, in the order the pictures come; either may be ahead of the other.
const times: number[] = [];
const pictures: Buffer[] = [];
const pair = (): void => { while (times.length && pictures.length) watcher.picture(times.shift()!, pictures.shift()!); };

let line = '', said = '';
proc.stderr!.setEncoding('utf8').on('data', (text: string) => {
    const lines = (line + text).split('\n');
    line = lines.pop()!;
    for (const l of lines) {
        const t = /Parsed_showinfo.* pts_time:\s*(-?[\d.]+)/.exec(l);
        if (t) times.push(Number(t[1])); else if (l.trim() && !l.includes('Parsed_showinfo')) said = l.trim();
    }
    pair();
});
let part = Buffer.alloc(FRAME_BYTES), filled = 0;
proc.stdout!.on('data', (chunk: Buffer) => {
    for (let i = 0; i < chunk.length;) {
        const n = chunk.copy(part, filled, i, i + FRAME_BYTES - filled);
        i += n; filled += n;
        if (filled === FRAME_BYTES) { pictures.push(part); part = Buffer.alloc(FRAME_BYTES); filled = 0; }
    }
    pair();
});
(proc.stdio[3] as Readable).on('data', (chunk: Buffer) => watcher.sound(chunk));

const fail = (why: string): void => { console.error(why); process.exitCode = 1; };
proc.on('error', (err) => fail(err.message));
proc.on('close', (code) => {
    if (code !== 0) return fail(said || `ffmpeg exited with code ${code}`);
    process.stdout.write(JSON.stringify(watcher.verdict()));
});
