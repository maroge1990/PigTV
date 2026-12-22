// #318: the child process that reads a recording's bytes on the share for playback or a download (recordingReader.mts).
// Arguments: the file, the first and the last byte (inclusive), and (#374) the version (identity and change time) the answer's ETag was made from.
// The bytes go to stdout; exit 0 once all are written, 2 when the file cannot be read, 3 (nothing written) when the file
// opened is no longer the one that identity names (it was replaced after the server looked). If the share hangs, only this process waits: the server kills it once no bytes have
// come for its stall time, and no thread of the server's pool is held.
import fs from 'node:fs';
import { sameVersion } from './shareFsWorker.mts';
import type { ShareError } from './shareFs.mts';

const [file, first, last, expected] = process.argv.slice(2) as [file: string, first: string, last: string, expected?: string];
const start = Number(first), end = Number(last);
// Tests only: once this many bytes are out, the read waits forever (a share that hangs mid-stream).
const STALL_AFTER = Number(process.env.PIGTV_TEST_READ_STALL_AFTER) || 0;

let sent = 0;
let fd: number;
try {
    fd = fs.openSync(file, 'r');
    if (expected && !sameVersion(fs.fstatSync(fd, { bigint: true }), expected)) process.exit(3);
} catch (e) { process.exit(expected && (e as ShareError).code === 'ENOENT' ? 3 : 2); } // #374: a name gone since the look is a changed file
const input = fs.createReadStream(null as unknown as string, { fd, start, end, highWaterMark: 256 * 1024, autoClose: false });
input.on('error', () => process.exit(2));
// Codex sign-off of the #374 fixes: chunks go one behind; the last goes only once the open file is checked again after
// every byte was read (D-83: nothing writes a finished recording in place; this catches one that grew or shrank): exit 3
// short of the end, and the server cuts the answer. A move meanwhile (its change time) counts as a change too (Codex sign-off of round 10).
let held: Buffer | null = null;
const send = (chunk: Buffer) => {
    sent += chunk.length;
    if (!process.stdout.write(chunk)) {
        input.pause();
        process.stdout.once('drain', () => input.resume());
    }
};
input.on('data', (chunk) => {
    if (STALL_AFTER && sent >= STALL_AFTER) { input.pause(); return Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
    if (held) send(held);
    held = chunk as Buffer;
});
input.on('end', () => {
    try {
        if (expected && !sameVersion(fs.fstatSync(fd, { bigint: true }), expected)) process.exit(3);
    } catch (e) { process.exit(2); }
    if (held) send(held);
    process.stdout.end(() => process.exit(0));
});
// The server went away (the response closed): nothing left to write to.
process.stdout.on('error', () => process.exit(0));
