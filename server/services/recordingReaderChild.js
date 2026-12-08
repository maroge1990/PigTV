// #318: the child process that reads a recording's bytes on the share for playback or a download (recordingReader.js).
// Arguments: the file, the first and the last byte (inclusive), and (#374) the version (identity plus ctime) the answer's ETag was made from.
// The bytes go to stdout; exit 0 once all are written, 2 when the file cannot be read, 3 (nothing written) when the file
// opened is no longer the one that version names (it was replaced or rewritten after the server looked). If the share hangs, only this process waits: the server kills it once no bytes have
// come for its stall time, and no thread of the server's pool is held.
const fs = require('fs');

const { versionOfStat } = require('./shareFsWorker');
const [file, first, last, expected] = process.argv.slice(2);
const start = Number(first), end = Number(last);
// Tests only: once this many bytes are out, the read waits forever (a share that hangs mid-stream).
const STALL_AFTER = Number(process.env.PIGTV_TEST_READ_STALL_AFTER) || 0;

let sent = 0;
let fd;
try {
    fd = fs.openSync(file, 'r');
    if (expected && versionOfStat(fs.fstatSync(fd, { bigint: true })) !== expected) process.exit(3);
} catch (e) { process.exit(2); }
const input = fs.createReadStream(null, { fd, start, end, highWaterMark: 256 * 1024, autoClose: false });
input.on('error', () => process.exit(2));
// Codex sign-off of the #374 fixes: chunks go one behind; the last goes only once the open file is checked again after
// every byte was read. A file rewritten in place meanwhile exits 3 short of the end (the server cuts the answer), so a
// download never joins two versions.
let held = null;
const send = (chunk) => {
    sent += chunk.length;
    if (!process.stdout.write(chunk)) {
        input.pause();
        process.stdout.once('drain', () => input.resume());
    }
};
input.on('data', (chunk) => {
    if (STALL_AFTER && sent >= STALL_AFTER) { input.pause(); return Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
    if (held) send(held);
    held = chunk;
});
input.on('end', () => {
    try {
        if (expected && versionOfStat(fs.fstatSync(fd, { bigint: true })) !== expected) process.exit(3);
    } catch (e) { process.exit(2); }
    if (held) send(held);
    process.stdout.end(() => process.exit(0));
});
// The server went away (the response closed): nothing left to write to.
process.stdout.on('error', () => process.exit(0));
