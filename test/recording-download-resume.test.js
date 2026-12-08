const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// iPad offline downloads: the client downloads a recording's media.mp4 in a background URLSession, which can resume an
// interrupted download only when the answer carries a validator (ETag or Last-Modified), and resumes with If-Range.
// On the old code media.mp4 and /stream sent neither validator, and ignored If-Range (a stale one got a range of the
// changed file).
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-dlresume-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db');
const auth = load('auth');
const sqlite = load('db/sqlite');

let server, base, token;

before(async () => {
    const admin = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(admin);
    load('db/recordingsDb').initSchema();
    const app = express();
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings'));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

function completedMp4(name, content) {
    const { recordings } = load('db/recordingsDb');
    const file = path.join(sandbox, name);
    fs.writeFileSync(file, content);
    const rec = recordings.create({ scheduled_id: 1, title: 'Game', channel_name: 'ABC', channel_logo: null,
        source_id: 1, channel_item_id: 'pos_1', file_path: file, started_at: Date.now() });
    recordings.finish(rec.id, { status: 'completed', ended_at: Date.now(), file_size_bytes: content.length, duration_sec: 60, error: null });
    return { id: rec.id, file };
}

async function get(id, headers = {}, what = 'media.mp4') {
    const r = await fetch(`${base}/api/recordings/${id}/${what}`, { headers: { Authorization: `Bearer ${token}`, ...headers } });
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
}

const content = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

test('media.mp4 and /stream carry a strong ETag and Last-Modified', async () => {
    const { id } = completedMp4('validators.mp4', content);
    for (const what of ['media.mp4', 'stream']) {
        const whole = await get(id, {}, what);
        assert.equal(whole.status, 200, what);
        assert.match(whole.headers.get('etag') || '', /^"[0-9a-f]{32}"$/, what);
        assert.ok(!Number.isNaN(Date.parse(whole.headers.get('last-modified'))), what);
        const part = await get(id, { Range: 'bytes=100-199' }, what);
        assert.equal(part.status, 206, what);
        assert.equal(part.headers.get('etag'), whole.headers.get('etag'), what);
    }
});

test('a resume with the matching ETag in If-Range gets the rest; a date or another tag gets the whole file', async () => {
    const { id } = completedMp4('resume.mp4', content);
    const first = await get(id);
    const etag = first.headers.get('etag'), lastModified = first.headers.get('last-modified');

    let r = await get(id, { Range: 'bytes=600-', 'If-Range': etag });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 600-999/1000');
    assert.deepEqual(r.body, content.subarray(600));
    // A date is a weak validator (two files can share a second): never a range on it (Codex review of 0910).
    for (const other of [lastModified, `W/${etag}`, '"0123456789abcdef0123456789abcdef"']) {
        r = await get(id, { Range: 'bytes=600-', 'If-Range': other });
        assert.equal(r.status, 200, other);
        assert.equal(r.headers.get('content-range'), null, other);
        assert.deepEqual(r.body, content, other);
    }
});

test('a file replaced by one of the same size and time has another ETag, so an old resume gets the whole new file', async () => {
    const { id, file } = completedMp4('replaced.mp4', content);
    const before = fs.statSync(file);
    const etag = (await get(id)).headers.get('etag');
    const changed = Buffer.from(content).reverse();
    const temp = `${file}.new`;
    fs.writeFileSync(temp, changed);
    fs.utimesSync(temp, before.atime, before.mtime);
    fs.renameSync(temp, file); // published as the server does: written whole, renamed into place
    assert.equal(fs.statSync(file).size, before.size);
    const r = await get(id, { Range: 'bytes=600-', 'If-Range': etag });
    assert.notEqual(r.headers.get('etag'), etag);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, changed);
});

test('the other conditions come first: a stale If-Match is 412 and a matching If-None-Match 304, with a Range', async () => {
    const { id } = completedMp4('conditions.mp4', content);
    const first = await get(id);
    const etag = first.headers.get('etag'), lastModified = first.headers.get('last-modified');
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': '"0123456789abcdef0123456789abcdef"' })).status, 412);
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': `W/${etag}` })).status, 412, 'If-Match compares strongly');
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': etag })).status, 206);
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-None-Match': etag })).status, 304);
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-None-Match': `W/${etag}` })).status, 304, 'If-None-Match compares weakly');
    assert.equal((await get(id, { 'If-Modified-Since': lastModified })).status, 304);
    assert.equal((await get(id, { 'If-Unmodified-Since': 'Thu, 01 Jan 1970 00:00:00 GMT' })).status, 412);
    // Not an HTTP-date: ignored.
    assert.equal((await get(id, { 'If-Modified-Since': new Date(Date.now() + 86400000).toISOString() })).status, 200);
    // Codex sign-off of 0910: the two older HTTP-date forms count; an impossible date does not.
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Unmodified-Since': 'Saturday, 01-Jan-77 00:00:00 GMT' })).status, 412);
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Unmodified-Since': 'Thu Jan  1 00:00:00 1970' })).status, 412);
    assert.equal((await get(id, { 'If-Modified-Since': 'Fri, 31 Feb 2099 00:00:00 GMT' })).status, 200, 'no 31 February');
    assert.equal((await get(id, { 'If-Modified-Since': 'Fri, 01 Jan 2099 25:00:00 GMT' })).status, 200, 'no hour 25');
    assert.equal((await get(id, { 'If-Modified-Since': 'Friday, 01-Jan-99 00:00:00 GMT' })).status, 200, '99 is 1999: modified since');
    // A comma or an asterisk inside a quoted tag is part of the tag, never a wildcard.
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': '"other,*,tag"' })).status, 412);
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-None-Match': '"other,*,tag"' })).status, 206);
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': `"x", ${etag}` })).status, 206, 'a list');
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': 'garbage' })).status, 412, 'not a tag list: matches nothing');
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': '*' })).status, 206);
    assert.equal((await get(id, { 'If-None-Match': '*' })).status, 304);
    // Codex final check: empty list members are skipped, not a reason to ignore the list.
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': `, ${etag}` })).status, 206, 'a leading comma');
    assert.equal((await get(id, { Range: 'bytes=0-9', 'If-Match': `"x", , ${etag}` })).status, 206, 'two commas');
    assert.equal((await get(id, { 'If-None-Match': `, ${etag}` })).status, 304, 'a leading comma');
    assert.equal((await get(id, { 'If-None-Match': `"x", , ${etag}` })).status, 304, 'two commas');
    // A date on the wrong weekday is not a date: ignored (1 Jan 2099 is a Thursday).
    assert.equal((await get(id, { 'If-Modified-Since': 'Mon, 01 Jan 2099 00:00:00 GMT' })).status, 200);
});

test('HTTP-dates: a two-digit year within 50 years ahead is this century, a wrong weekday is no date', () => {
    const { httpDate, entityTags } = load('routes/recordings')._test;
    const now = Date.UTC(2026, 11, 8);
    assert.equal(httpDate('Wednesday, 01-Jan-76 00:00:00 GMT', now), Date.UTC(2076, 0, 1));
    assert.equal(httpDate('Saturday, 01-Jan-77 00:00:00 GMT', now), Date.UTC(1977, 0, 1), 'more than 50 years ahead: the century before');
    assert.equal(httpDate('Sunday, 06-Nov-94 08:49:37 GMT', now), Date.UTC(1994, 10, 6, 8, 49, 37));
    assert.equal(httpDate('Monday, 05-Dec-76 00:00:00 GMT', Date.UTC(2026, 11, 5)), NaN, '5 Dec 2076 is a Saturday');
    assert.equal(httpDate('Saturday, 05-Dec-76 00:00:00 GMT', Date.UTC(2026, 11, 5)), Date.UTC(2076, 11, 5));
    assert.ok(Number.isNaN(httpDate('Mon, 01 Jan 2099 00:00:00 GMT', now)));
    assert.equal(httpDate('Thu, 01 Jan 2099 00:00:00 GMT', now), Date.UTC(2099, 0, 1));
    assert.equal(httpDate('Thu Jan  1 00:00:00 1970', now), 0);
    assert.ok(Number.isNaN(httpDate('Wed Jan  1 00:00:00 1970', now)));
    assert.deepEqual(entityTags(', "a"'), ['"a"']);
    assert.deepEqual(entityTags('"x", , "a",'), ['"x"', '"a"']);
    assert.equal(entityTags(' , '), null, 'no tag at all');
    assert.equal(entityTags('"a" "b"'), null, 'not a list');
    assert.deepEqual(entityTags('"o,*,t"'), ['"o,*,t"'], 'a comma or * inside a tag');
});

test('a file rewritten in place, keeping its size and modified time, gets a new ETag: an old If-Range gets the whole file', async () => {
    const { id, file } = completedMp4('in-place.mp4', content);
    const stamp = new Date('2026-12-01T10:00:00Z'); // whole seconds, so setting it back is exact to the nanosecond
    fs.utimesSync(file, stamp, stamp);
    const first = await get(id);
    const etag = first.headers.get('etag');
    const before = fs.statSync(file);
    await new Promise(r => setTimeout(r, 20)); // ctime moves on the rewrite
    const changed = Buffer.alloc(content.length, 7);
    fs.chmodSync(file, 0o644); // served, it was made read-only (D-83): this stands for a writer that ignores that
    const fd = fs.openSync(file, 'r+'); // the same inode, written over
    fs.writeSync(fd, changed, 0, changed.length, 0);
    fs.closeSync(fd);
    fs.utimesSync(file, stamp, stamp);
    const after = fs.statSync(file, { bigint: true });
    assert.equal(after.ino, BigInt(before.ino));
    assert.equal(after.mtimeNs, BigInt(stamp.getTime()) * 1000000n, 'the modified time is back to the nanosecond');
    assert.equal(Number(after.size), before.size);
    const r = await get(id, { Range: 'bytes=600-', 'If-Range': etag });
    assert.notEqual(r.headers.get('etag'), etag);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, changed);
});

test('a file replaced between the look that made the ETag and the read sends nothing of it: 503, ask again', async () => {
    const shareFs = load('services/shareFs');
    const segments = load('services/recordingSegments');
    // On the share (read by the reader child) and in appdata (read in this process).
    fs.mkdirSync(segments.workRoot(), { recursive: true });
    const places = [
        { io: shareFs, file: completedMp4('race-share.mp4', content) },
        { io: shareFs.local, file: completedMp4(path.relative(sandbox, path.join(segments.workRoot(), 'race-local.mp4')), content) }
    ];
    for (const { io, file: { id, file } } of places) {
        assert.equal(segments.ioFor(file), io);
        const real = io.version;
        const stale = await real(file);
        fs.writeFileSync(`${file}.new`, Buffer.alloc(1000, 9));
        fs.renameSync(`${file}.new`, file);
        io.version = async () => stale; // the look saw the old file; the read opens the new one
        try {
            for (const range of [null, 'bytes=0-9']) {
                const r = await get(id, range ? { Range: range } : {});
                assert.equal(r.status, 503, `${file} ${range}`);
                assert.doesNotMatch(r.headers.get('etag') || '', /^"/, `${file} ${range}: not the file's ETag`);
                assert.ok(!r.body.includes(9), `${file} ${range}`);
            }
        } finally { io.version = real; }
        assert.equal((await get(id)).status, 200, 'asked again: the new file');
    }
});

test('the share reader refuses a file that is no longer the one named (exit 3, nothing written)', async () => {
    const { execFileSync, spawnSync } = require('node:child_process');
    const file = path.join(sandbox, 'child.bin');
    fs.writeFileSync(file, content);
    const { versionOfStat } = load('services/shareFsWorker');
    const stamp = new Date('2026-12-01T10:00:00Z'); // whole seconds, so setting it back is exact
    fs.utimesSync(file, stamp, stamp);
    const identity = versionOfStat(fs.statSync(file, { bigint: true }));
    const child = path.join(sandbox, 'server/services/recordingReaderChild.js');
    assert.deepEqual(execFileSync(process.execPath, [child, file, '0', '9', identity]), content.subarray(0, 10));
    const wrong = spawnSync(process.execPath, [child, file, '0', '9', identity.replace(/^\d+/, '1')]);
    assert.equal(wrong.status, 3);
    assert.equal(wrong.stdout.length, 0);
    // Codex final check: rewritten in place with its size and modified time kept, only ctime tells.
    await new Promise(r => setTimeout(r, 20));
    fs.writeFileSync(file, Buffer.alloc(content.length, 5));
    fs.utimesSync(file, stamp, stamp);
    assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, BigInt(stamp.getTime()) * 1000000n);
    const rewritten = spawnSync(process.execPath, [child, file, '0', '9', identity]);
    assert.equal(rewritten.status, 3);
    assert.equal(rewritten.stdout.length, 0);
});

// Codex sign-off of the #374 fixes: a file rewritten in place (size and modified time kept) while its bytes are being read
// never reaches the client whole: the last chunk is held until the file is checked again after the read, so the answer is
// cut short and a resumed download never joins two versions.
const BIG = 32 * 1024 * 1024;
function rewriteInPlace(file, stamp, byte) {
    fs.chmodSync(file, 0o644); // served, it was made read-only (D-83): this stands for a writer that ignores that
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, Buffer.alloc(BIG, byte), 0, BIG, 0);
    fs.closeSync(fd);
    fs.utimesSync(file, stamp, stamp);
}

test('the share reader checks the file again after the read: rewritten meanwhile, it stops short (exit 3)', async () => {
    const { spawn } = require('node:child_process');
    const { versionOfStat } = load('services/shareFsWorker');
    const file = path.join(sandbox, 'child-big.bin');
    const stamp = new Date('2026-12-01T10:00:00Z');
    fs.writeFileSync(file, Buffer.alloc(BIG, 1));
    fs.utimesSync(file, stamp, stamp);
    const version = versionOfStat(fs.statSync(file, { bigint: true }));
    const child = spawn(process.execPath, [path.join(sandbox, 'server/services/recordingReaderChild.js'), file, '0', String(BIG - 1), version],
        { stdio: ['ignore', 'pipe', 'ignore'] });
    const first = await new Promise((resolve) => child.stdout.once('data', resolve));
    child.stdout.pause(); // the child blocks on a full pipe, part-way through the file
    await new Promise(r => setTimeout(r, 50));
    rewriteInPlace(file, stamp, 2);
    assert.equal(fs.statSync(file, { bigint: true }).mtimeNs, BigInt(stamp.getTime()) * 1000000n);
    let got = first.length;
    child.stdout.on('data', (c) => { got += c.length; });
    child.stdout.resume();
    const [code] = await once(child, 'close');
    assert.equal(code, 3);
    assert.ok(got < BIG, `stopped short (${got} of ${BIG})`);
});

test('a local read checks the file again after the read: rewritten meanwhile, the answer is cut short', async () => {
    const segments = load('services/recordingSegments');
    fs.mkdirSync(segments.workRoot(), { recursive: true });
    const { id, file } = completedMp4(path.relative(sandbox, path.join(segments.workRoot(), 'local-big.mp4')), Buffer.alloc(BIG, 1));
    const stamp = new Date('2026-12-01T10:00:00Z');
    fs.utimesSync(file, stamp, stamp);
    const r = await fetch(`${base}/api/recordings/${id}/media.mp4`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-' } });
    assert.equal(r.status, 206);
    const reader = r.body.getReader();
    let got = (await reader.read()).value.length;
    await new Promise(res => setTimeout(res, 100)); // the server is held by back-pressure, part-way through
    rewriteInPlace(file, stamp, 2);
    let cut = false;
    try {
        for (;;) { const { done, value } = await reader.read(); if (done) break; got += value.length; }
    } catch { cut = true; }
    assert.ok(cut || got < BIG, `cut short (${got} of ${BIG})`);
    assert.ok(got < BIG, `never the whole file (${got} of ${BIG})`);
});

test('a range of one chunk whose file changed before the end check gets a 503 to ask again, not a cut connection', async () => {
    const http = require('node:http');
    const { Readable } = require('node:stream');
    const { sendChecked } = load('routes/recordings')._test;
    const local = http.createServer(async (req, res) => {
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Length', '10');
        try {
            await sendChecked(Readable.from([Buffer.alloc(10, 1)]), res, async () => req.url !== '/changed');
        } catch (err) {
            assert.equal(err.code, 'FILE_CHANGED');
            res.removeHeader('Content-Type');
            res.removeHeader('Content-Length');
            res.writeHead(503, { 'Retry-After': '1' }).end();
        }
    });
    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    const at = `http://127.0.0.1:${local.address().port}`;
    try {
        const same = await fetch(`${at}/same`);
        assert.equal(same.status, 200);
        assert.deepEqual(Buffer.from(await same.arrayBuffer()), Buffer.alloc(10, 1));
        const changed = await fetch(`${at}/changed`);
        assert.equal(changed.status, 503);
        assert.equal(changed.headers.get('retry-after'), '1');
        assert.equal((await changed.arrayBuffer()).byteLength, 0);
    } finally { local.close(); }
});

// D-83 (Mark, 8 Dec 2026): a finished recording is never written in place; its file is made read-only when served, and only
// a finished one gets a strong ETag (a file still being written can change under any validator, so it never resumes).
test('a finished recording is served read-only with a strong ETag; one still being written gets a weak ETag and no resume', async () => {
    const { id, file } = completedMp4('protected.mp4', content);
    fs.chmodSync(file, 0o644);
    const first = await get(id, {}, 'stream');
    assert.equal(first.status, 200);
    assert.match(first.headers.get('etag'), /^"/);
    assert.equal(fs.statSync(file).mode & 0o222, 0, 'no write bits once served');
    assert.equal((await get(id, { Range: 'bytes=10-19', 'If-Range': first.headers.get('etag') }, 'stream')).status, 206);

    const { recordings } = load('db/recordingsDb');
    const growing = path.join(sandbox, 'growing.ts');
    fs.writeFileSync(growing, content);
    fs.chmodSync(growing, 0o644);
    const rec = recordings.create({ scheduled_id: 2, title: 'Live', channel_name: 'ABC', channel_logo: null,
        source_id: 1, channel_item_id: 'pos_1', file_path: growing, started_at: Date.now() });
    assert.equal(recordings.getById(rec.id).status, 'recording');
    const live = await get(rec.id, {}, 'stream');
    assert.equal(live.status, 200);
    const weak = live.headers.get('etag');
    assert.match(weak, /^W\/"/);
    assert.notEqual(fs.statSync(growing).mode & 0o222, 0, 'a file being written keeps its write bits');
    const resumed = await get(rec.id, { Range: 'bytes=10-19', 'If-Range': weak }, 'stream');
    assert.equal(resumed.status, 200, 'a weak validator never resumes');
    assert.equal(resumed.body.length, content.length);
});
