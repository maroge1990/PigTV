const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// iPad offline downloads: the client downloads a recording's media.mp4 in a background URLSession, which can resume an
// interrupted download only when the answer carries a validator (ETag or Last-Modified), and resumes with If-Range.
// On the old code media.mp4 and /stream sent neither validator, and ignored If-Range (a stale one got a range of the
// changed file).
const sandbox = serverSandbox('dlresume');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');

let server, base, token;

before(async () => {
    const admin = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(admin);
    load('db/recordingsDb.mts').initSchema();
    const app = express();
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

function completedMp4(name, content) {
    const { recordings } = load('db/recordingsDb.mts');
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
    const { httpDate, entityTags } = load('routes/recordings.mts')._test;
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

test('a file replaced between the look that made the ETag and the read sends nothing of it: 503, ask again', async () => {
    const shareFs = load('services/shareFs.mts');
    const segments = load('services/recordingSegments.mts');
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
        replaceExport(io, 'version', async () => stale); // the look saw the old file; the read opens the new one
        try {
            for (const range of [null, 'bytes=0-9']) {
                const r = await get(id, range ? { Range: range } : {});
                assert.equal(r.status, 503, `${file} ${range}`);
                assert.doesNotMatch(r.headers.get('etag') || '', /^"/, `${file} ${range}: not the file's ETag`);
                assert.ok(!r.body.includes(9), `${file} ${range}`);
            }
        } finally { replaceExport(io, 'version', real); }
        assert.equal((await get(id)).status, 200, 'asked again: the new file');
    }
});

test('the share reader refuses a file that is no longer the one named (exit 3, nothing written)', async () => {
    const { execFileSync, spawnSync } = require('node:child_process');
    const file = path.join(sandbox, 'child.bin');
    fs.writeFileSync(file, content);
    const { versionOfStat: identityOfStat } = load('services/shareFsWorker.mts');
    const identity = identityOfStat(fs.statSync(file, { bigint: true }));
    const child = path.join(sandbox, 'server/services/recordingReaderChild.mts');
    assert.deepEqual(execFileSync(process.execPath, [child, file, '0', '9', identity]), content.subarray(0, 10));
    const wrong = spawnSync(process.execPath, [child, file, '0', '9', identity.replace(/^\d+/, '1')]);
    assert.equal(wrong.status, 3);
    assert.equal(wrong.stdout.length, 0);
});

// A finished MP4 moved from appdata to the share while it is being sent (its name removed, which changes its ctime) was
// read to its end (Codex round 5 of #374); since the sign-off of round 10 any change, a move too, cuts it.
const BIG = 32 * 1024 * 1024;
const WHOLE_SECOND = 1_700_000_000;

// The share reader child over a 32 MiB file, paused part-way while `change` is made to the file.
const runChildReader = async (change) => {
    const { spawn } = require('node:child_process');
    const { versionOfStat } = load('services/shareFsWorker.mts');
    const file = path.join(sandbox, `child-big-${Math.random()}.bin`);
    fs.writeFileSync(file, Buffer.alloc(BIG, 1));
    fs.utimesSync(file, WHOLE_SECOND, WHOLE_SECOND); // a time a rewrite can put back exactly (a Date loses the ns)
    const identity = versionOfStat(fs.statSync(file, { bigint: true }));
    const child = spawn(process.execPath, [path.join(sandbox, 'server/services/recordingReaderChild.mts'), file, '0', String(BIG - 1), identity],
        { stdio: ['ignore', 'pipe', 'ignore'] });
    let got = (await new Promise((resolve) => child.stdout.once('data', resolve))).length;
    child.stdout.pause(); // the child blocks on a full pipe, part-way through the file
    await new Promise(r => setTimeout(r, 50));
    change(file);
    child.stdout.on('data', (c) => { got += c.length; });
    child.stdout.resume();
    const [code] = await once(child, 'close');
    return { code, got };
};

test('the share reader stops short of a file moved away meanwhile, or shrunk (exit 3)', async () => {
    // Codex sign-off of round 10: a move is a change too (it could hide a rewrite before it): the answer is cut.
    const moved = await runChildReader((file) => { fs.linkSync(file, `${file}.moved`); fs.unlinkSync(file); });
    assert.equal(moved.code, 3, 'moved');
    assert.ok(moved.got < BIG);
    const shrank = await runChildReader((file) => fs.truncateSync(file, BIG - 1024));
    assert.equal(shrank.code, 3);
    assert.ok(shrank.got < BIG);
});

// Codex round 12 of #374: the rewrite-then-move case on its own, so it shows the old comparator let it through.
test('the share reader stops short of a file rewritten through an open handle, its time put back, then moved (exit 3)', async () => {
    const { identityOfStat: sameFile } = load('services/shareFsWorker.mts');
    let identities = null;
    const rewrittenThenMoved = await runChildReader((file) => {
        const before = fs.statSync(file, { bigint: true });
        const fd = fs.openSync(file, 'r+'); // a handle opened before (the file is not read-only in this test)
        fs.writeSync(fd, Buffer.alloc(4, 2), 0, 4, BIG - 4);
        fs.closeSync(fd);
        fs.utimesSync(file, WHOLE_SECOND, WHOLE_SECOND);
        fs.linkSync(file, `${file}.moved`);
        fs.unlinkSync(file);
        const after = fs.statSync(`${file}.moved`, { bigint: true });
        identities = { same: sameFile(after) === sameFile(before), ctimeChanged: after.ctimeNs !== before.ctimeNs };
    });
    // Only the change time tells this rewrite apart (device, inode, size and times are as they were).
    assert.deepEqual(identities, { same: true, ctimeChanged: true });
    assert.equal(rewrittenThenMoved.code, 3, 'rewritten, then moved');
    assert.ok(rewrittenThenMoved.got < BIG);
});

test('a local read of a file moved away meanwhile is cut short (a move is a change: ask again)', async () => {
    const segments = load('services/recordingSegments.mts');
    fs.mkdirSync(segments.workRoot(), { recursive: true });
    const { id, file } = completedMp4(path.relative(sandbox, path.join(segments.workRoot(), 'local-big.mp4')), Buffer.alloc(BIG, 1));
    const r = await fetch(`${base}/api/recordings/${id}/media.mp4`, { headers: { Authorization: `Bearer ${token}`, Range: 'bytes=0-' } });
    assert.equal(r.status, 206);
    const reader = r.body.getReader();
    let got = (await reader.read()).value.length;
    await new Promise(res => setTimeout(res, 100)); // the server is held by back-pressure, part-way through
    fs.chmodSync(file, 0o644);
    fs.linkSync(file, `${file}.moved`);
    fs.unlinkSync(file); // its name goes (ctime changes), as when the work folder is removed after a move
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; got += value.length; } } catch { /* cut */ }
    assert.ok(got < BIG, 'cut short, never ended as if whole');
});

test('a recording moved to the share is another file: an old If-Range gets the whole file, never a range of it', async () => {
    const segments = load('services/recordingSegments.mts');
    const { recordings } = load('db/recordingsDb.mts');
    fs.mkdirSync(segments.workRoot(), { recursive: true });
    const { id, file: source } = completedMp4(path.relative(sandbox, path.join(segments.workRoot(), 'moving.mp4')), content);
    const etag = (await get(id)).headers.get('etag');
    const target = path.join(sandbox, 'share-moved.mp4');
    fs.copyFileSync(source, target);
    recordings.setSegmentFields(id, { file_path: target });
    fs.unlinkSync(source);
    const resumed = await get(id, { Range: 'bytes=600-', 'If-Range': etag });
    assert.equal(resumed.status, 200);
    assert.notEqual(resumed.headers.get('etag'), etag);
    assert.deepEqual(resumed.body, content);
});

test('a range of one chunk whose file changed before the end check gets a 503 to ask again, not a cut connection', async () => {
    const http = require('node:http');
    const { Readable } = require('node:stream');
    const { sendChecked } = load('routes/recordings.mts')._test;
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

    const { recordings } = load('db/recordingsDb.mts');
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

test('a response the client closed before the first write ends the read at once (the file is closed, nothing waits)', async () => {
    const http = require('node:http');
    const { Readable } = require('node:stream');
    const { sendChecked } = load('routes/recordings.mts')._test;
    let finished;
    const local = http.createServer((req, res) => {
        res.setHeader('Content-Length', String(BIG));
        req.socket.destroy(); // gone before anything was written
        finished = (async () => {
            if (!res.closed) await once(res, 'close'); // its close has been and gone
            const started = Date.now();
            const chunks = (function* () { for (let i = 0; i < 64; i++) yield Buffer.alloc(BIG / 64, 1); })();
            await sendChecked(Readable.from(chunks), res, async () => true);
            return Date.now() - started;
        })();
    });
    local.listen(0, '127.0.0.1');
    await once(local, 'listening');
    await fetch(`http://127.0.0.1:${local.address().port}/`).catch(() => null);
    while (!finished) await new Promise(r => setTimeout(r, 10));
    const took = await Promise.race([finished, new Promise(r => setTimeout(() => r('still waiting'), 3000))]);
    local.close();
    assert.notEqual(took, 'still waiting', 'sendChecked returned');
});

test('the share reader starts nothing for a client that went while the server was still looking (no slot kept)', async () => {
    const http = require('node:http');
    const reader = load('services/recordingReader.mts');
    const realSpawn = reader._spawner.spawn;
    let spawned = 0;
    reader._spawner.spawn = (...args) => { spawned++; return realSpawn(...args); };
    const file = path.join(sandbox, 'gone-client.bin');
    fs.writeFileSync(file, content);
    let done;
    const local = http.createServer((req, res) => {
        req.socket.destroy();
        done = (async () => {
            if (!res.closed) await once(res, 'close');
            await reader.pipeRange(file, 0, content.length - 1, res, '');
        })();
    });
    try {
        local.listen(0, '127.0.0.1');
        await once(local, 'listening');
        await fetch(`http://127.0.0.1:${local.address().port}/`).catch(() => null);
        while (!done) await new Promise(r => setTimeout(r, 10));
        const outcome = await Promise.race([done.then(() => 'resolved'), new Promise(r => setTimeout(() => r('still waiting'), 3000))]);
        assert.equal(outcome, 'resolved');
        assert.equal(spawned, 0, 'no reader started');
        // a slot an earlier test released asynchronously may still be on its way out on a slow runner (CI's 2 vCPUs):
        // poll up to 2 s; a slot this request kept would never go and still fails
        const until = Date.now() + 2000;
        while (reader._live.size && Date.now() < until) await new Promise(r => setTimeout(r, 20));
        assert.equal(reader._live.size, 0, 'no slot kept');
    } finally {
        reader._spawner.spawn = realSpawn;
        local.close();
    }
});

test('a local file moved away between the look and the open is a 503 without its ETag (ask again), not a 500', async () => {
    const shareFs = load('services/shareFs.mts');
    const segments = load('services/recordingSegments.mts');
    fs.mkdirSync(segments.workRoot(), { recursive: true });
    const { id, file } = completedMp4(path.relative(sandbox, path.join(segments.workRoot(), 'moved-before-open.mp4')), content);
    const real = shareFs.local.version;
    shareFs.local.version = async (f) => {
        const identity = await real(f);
        if (f === file) fs.renameSync(file, `${file}.elsewhere`); // the move lands right after the look
        return identity;
    };
    try {
        const r = await get(id, { Range: 'bytes=0-9' });
        assert.equal(r.status, 503);
        assert.equal(r.headers.get('retry-after'), '1');
        assert.doesNotMatch(r.headers.get('etag') || '', /^"/);
        assert.equal(r.headers.get('content-range'), null);
    } finally { shareFs.local.version = real; }
});

// Codex round 9 of #374: a recording moved to the share between reading its row and looking at its file was a 404 (the
// old file is gone) or a 500; the recording is still there, so it is a 503 the client asks again, and then gets the new file.
for (const what of ['media.mp4', 'stream']) {
    test(`a recording moved between reading its row and looking at its file is a 503 to ask again (${what}), then the new file`, async () => {
        const shareFs = load('services/shareFs.mts');
        const segments = load('services/recordingSegments.mts');
        const { recordings } = load('db/recordingsDb.mts');
        fs.mkdirSync(segments.workRoot(), { recursive: true });
        const { id, file } = completedMp4(path.relative(sandbox, path.join(segments.workRoot(), `moving-row-${what}.mp4`)), content);
        const target = path.join(sandbox, `moved-row-${what}.mp4`);
        const real = shareFs.local.protect;
        shareFs.local.protect = async (f) => {
            if (f === file) { // the move lands right after the row was read
                fs.copyFileSync(file, target);
                recordings.setSegmentFields(id, { file_path: target });
                fs.unlinkSync(file);
            }
            return real(f);
        };
        try {
            const r = await get(id, { Range: 'bytes=0-9' }, what);
            assert.equal(r.status, 503);
            assert.equal(r.headers.get('retry-after'), '1');
        } finally { shareFs.local.protect = real; }
        const again = await get(id, {}, what);
        assert.equal(again.status, 200);
        assert.deepEqual(again.body, content);
    });
}

test('a recording whose file is gone and was not moved is still a 404', async () => {
    const { id, file } = completedMp4('gone-for-good.mp4', content);
    fs.unlinkSync(file);
    assert.equal((await get(id, {}, 'stream')).status, 404);
});

test('the share reader treats a named file gone before its open as changed (exit 3), not unreadable', () => {
    const { spawnSync } = require('node:child_process');
    const file = path.join(sandbox, 'child-gone.bin');
    fs.writeFileSync(file, content);
    const identity = load('services/shareFsWorker.mts').versionOfStat(fs.statSync(file, { bigint: true }));
    fs.unlinkSync(file);
    const child = path.join(sandbox, 'server/services/recordingReaderChild.mts');
    const r = spawnSync(process.execPath, [child, file, '0', '9', identity]);
    assert.equal(r.status, 3);
    assert.equal(r.stdout.length, 0);
    assert.equal(spawnSync(process.execPath, [child, file, '0', '9']).status, 2); // no identity named: unreadable, as before
});

// Codex round 10 of #374: a write through a handle opened before the file was made read-only, with its modification time
// put back (same size, device, inode, times), kept the ETag, so a resume joined the old bytes to the new (AAAAbbbb). Its
// change time is now in the ETag (a resume gets the whole new file), and a read of the very file checks it too.
test('a same-size rewrite through an open handle with its time put back is another version: no joined resume, no read of it', async () => {
    const shareFs = load('services/shareFs.mts');
    const segments = load('services/recordingSegments.mts');
    fs.mkdirSync(segments.workRoot(), { recursive: true });
    const places = [
        completedMp4('rewrite-share.mp4', Buffer.alloc(1000, 65)),
        completedMp4(path.relative(sandbox, path.join(segments.workRoot(), 'rewrite-local.mp4')), Buffer.alloc(1000, 65))
    ];
    const rewrite = (file) => {
        const before = fs.statSync(file);
        fs.chmodSync(file, 0o644);
        const fd = fs.openSync(file, 'r+');
        fs.writeSync(fd, Buffer.alloc(1000, 98), 0, 1000, 0);
        fs.closeSync(fd);
        fs.chmodSync(file, before.mode);
        fs.utimesSync(file, WHOLE_SECOND, WHOLE_SECOND); // put back exactly (whole seconds: no ns lost)
    };
    for (const { id, file } of places) {
        fs.utimesSync(file, WHOLE_SECOND, WHOLE_SECOND);
        const first = await get(id, { Range: 'bytes=0-499' });
        assert.equal(first.status, 206);
        const etag = first.headers.get('etag');
        await new Promise(r => setTimeout(r, 20)); // a change time later than the first look's
        rewrite(file);
        const resumed = await get(id, { Range: 'bytes=500-', 'If-Range': etag });
        assert.equal(resumed.status, 200, `${file}: the whole new file, never its second half`);
        assert.notEqual(resumed.headers.get('etag'), etag);
        assert.deepEqual(resumed.body, Buffer.alloc(1000, 98));
        // The read itself: the look saw the version before the rewrite; the file is still there, so it is changed.
        const io = segments.ioFor(file);
        const real = io.version;
        const stale = await real(file);
        rewrite(file);
        replaceExport(io, 'version', async () => stale);
        try { assert.equal((await get(id, { Range: 'bytes=0-9' })).status, 503, file); } finally { replaceExport(io, 'version', real); }
    }
});

test('a resumed plain download of a replaced file gets the whole new file', async () => {
    const { id, file } = completedMp4('download-replaced.ts', content);
    const before = fs.statSync(file);
    const first = await get(id, {}, 'download');
    const etag = first.headers.get('etag'), lastModified = first.headers.get('last-modified');
    const rest = await get(id, { Range: 'bytes=600-', 'If-Range': etag }, 'download');
    assert.equal(rest.status, 206, 'the same file resumes');
    assert.deepEqual(rest.body, content.subarray(600));
    const changed = Buffer.from(content).reverse();
    fs.writeFileSync(`${file}.new`, changed);
    fs.utimesSync(`${file}.new`, before.atime, before.mtime); // the same size and time
    fs.renameSync(`${file}.new`, file);
    for (const ifRange of [etag, lastModified]) {
        const r = await get(id, { Range: 'bytes=600-', 'If-Range': ifRange }, 'download');
        assert.equal(r.status, 200, ifRange);
        assert.deepEqual(r.body, changed, ifRange);
    }
});
