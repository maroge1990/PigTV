/**
 * #318: a recording's bytes on the share, for playback (/stream, media.mp4) and a download, read by a short-lived child
 * process (recordingReaderChild.mts) and piped to the response, never by the server process. An fs read on a share that
 * hangs mid-stream holds one of libuv's four pool threads until the mount answers; four such requests took every fs,
 * dns and zlib call the server makes, live TV included. The child is killed when the response closes or finishes, and
 * when no bytes have come from it for `stallMs` while the response was ready for more (a player that stops reading is
 * not a stalled share); the response is then destroyed, or answered 503 when nothing of it was sent yet.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { cutting } from './recordingSendLog.mts';
import type { ChildProcess, ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { Response } from 'express';

type ReaderProcess = ChildProcessByStdio<null, Readable, null>;

const lazyRequire = createRequire(import.meta.url);
const CHILD = lazyRequire.resolve('./recordingReaderChild.mts');
const tuning = { stallMs: 20000 }; // a test may shorten it
// At most this many readers at once, running or killed but not yet exited (a child held in the kernel by a hung
// mount does not die until it answers): beyond it a request is a 503 at once, not one more process into the mount.
// A slot is free only once its child has exited.
const MAX_READERS = 8;
const live: Set<ChildProcess> = new Set(); // the children not yet exited
const spawner: { spawn: (cmd: string, args: string[], opts: { stdio: ['ignore', 'pipe', 'ignore'] }) => ReaderProcess } = { spawn }; // tests stand in a child that never exits

const unresponsive = () => Object.assign(new Error('The recordings folder is not responding'), { code: 'SHARE_UNRESPONSIVE' });

/**
 * Bytes `start`..`end` (inclusive) of `file` to `res`, whose status and headers the caller has set. Resolves once the
 * response has them all or was closed by the client (a seek); rejects, with nothing sent, when the child cannot read the
 * file (or SHARE_UNRESPONSIVE when the share gave nothing before the stall time), so the caller answers as before.
 * `edit` is given each chunk in order and returns what is sent for it, the same length.
 */
function pipeRange(file: string, start: number, end: number, res: Response, identity: string | null = '', edit: ((chunk: Buffer) => Buffer) | null = null): Promise<void> {
    return new Promise((resolve, reject) => {
        const expected = end - start + 1;
        // The client went while the server was still looking (Codex round 8 of #374): no reader is started for nobody.
        if (res.destroyed || res.closed) return resolve();
        if (live.size >= MAX_READERS) {
            console.warn(`[Recordings] ${live.size} readers of the share have not exited; this request is refused`);
            return reject(unresponsive());
        }
        let child: ReaderProcess;
        try {
            child = spawner.spawn(process.execPath, [CHILD, String(file), String(start), String(end), String(identity || '')], { stdio: ['ignore', 'pipe', 'ignore'] });
        } catch (err) {
            return reject(err);
        }
        live.add(child);
        child.on('exit', () => live.delete(child));
        child.on('error', () => { if (!child.pid) live.delete(child); }); // never started: nothing to wait for
        let got = 0, done = false, timer: NodeJS.Timeout | null = null;
        const kill = () => { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } };
        const finish = (err?: Error) => {
            if (done) return;
            done = true;
            clearTimeout(timer!);
            res.off('close', onClose);
            res.off('drain', onDrain);
            kill();
            if (!err) return resolve();
            if (got === 0 && !res.headersSent) return reject(err);
            cutting(res, err);
            res.destroy(); // part of it is out: the player sees a cut connection, as on a read error before
            resolve();
        };
        const arm = () => {
            clearTimeout(timer!);
            timer = setTimeout(() => {
                console.warn(`[Recordings] The share sent nothing for ${Math.round(tuning.stallMs / 1000)} s; the read is stopped`);
                finish(unresponsive());
            }, tuning.stallMs);
        };
        const onClose = () => finish(); // the client went (a seek, a closed player): ordinary
        const onDrain = () => { if (!done) { child.stdout.resume(); arm(); } };
        res.on('close', onClose);
        res.on('drain', onDrain);
        child.on('error', (err) => finish(err));
        child.stdout.on('data', (chunk) => {
            if (done) return;
            got += chunk.length;
            if (res.destroyed || res.closed) return finish(); // the client went: the reader stops, its slot is freed
            if (res.write(edit ? edit(chunk) : chunk)) { arm(); return; }
            clearTimeout(timer!); // the client is slow to read, not the share
            child.stdout.pause();
        });
        child.on('close', (code) => {
            if (done) return;
            if (code === 0 && got === expected) {
                done = true;
                clearTimeout(timer!);
                res.off('close', onClose);
                res.off('drain', onDrain);
                res.end();
                resolve();
                return;
            }
            if (code === 3) return finish(Object.assign(new Error('Recording file changed while it was read'), { code: 'FILE_CHANGED' }));
            finish(Object.assign(new Error(code === 2 ? 'Recording file could not be read' : 'Recording read stopped'), { code: 'READ_FAILED' }));
        });
        arm();
    });
}

export {
    pipeRange, tuning, MAX_READERS, live as _live, spawner as _spawner
};
