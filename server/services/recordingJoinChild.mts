/**
 * #554: makes one MP4 of a recording's parts (mp4Join) in a process of its own, as ffmpeg makes the others: it reads and writes
 * the share, which may hang, and is killed like ffmpeg when its file stops growing or the recording is deleted, its ffmpegs with
 * it (one process group: recordingMedia.runFfmpegCollectingTail). When the server ends, its standard input does, and so do they. Started by recordingMedia.makeMp4 with one argument, the job as JSON.
 */
import { spawn } from 'node:child_process';
import { Fragments, join, cut } from './mp4Join.mts';
import type { ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';

/** `pictures` and `sound`: the ffmpeg arguments that write each to standard output. */
export interface JoinJob { ffmpeg: string; out: string; pictures: string[][]; sound: string[] | null; seconds: number }
export interface CutJob { cut: string; out: string; from: number; seconds: number; kind: 'vide' | 'soun' }

const running: Set<ChildProcess> = new Set();
/** ffmpeg's output as fragments; the end of the stream waits for its exit, and a failed one is an error. */
function run(ffmpeg: string, args: string[]): Fragments {
    const proc = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(proc);
    let said = '';
    proc.stderr.on('data', d => { said = (said + d).slice(-2000); });
    const ended = new Promise<void>((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code) => { running.delete(proc); if (code === 0) resolve(); else reject(new Error(said.trim().split('\n').at(-1) || `ffmpeg exited with code ${code}`)); });
    });
    ended.catch(() => {});
    return new Fragments((async function* () { yield* proc.stdout as AsyncIterable<Buffer>; await ended; })());
}

const stop = (): void => { for (const proc of running) proc.kill('SIGKILL'); };
const job = JSON.parse(process.argv[2]!) as JoinJob | CutJob;
(async () => {
    if ('cut' in job) process.stdout.write(JSON.stringify(cut(job.cut, job.out, job.from, job.seconds, job.kind)));
    else {
        process.stdin.on('close', () => { stop(); process.exit(1); }).resume();
        (process.stdin as Socket).unref();
        await join(job.out, job.pictures.map(args => () => run(job.ffmpeg, args)), job.sound ? run(job.ffmpeg, job.sound) : null, job.seconds);
    }
})().catch((err: Error) => {
    console.error(err.message);
    stop();
    process.exitCode = 1;
});
