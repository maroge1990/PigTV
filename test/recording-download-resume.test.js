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

test('media.mp4 and /stream carry a strong ETag and Last-Modified', async () => {
    const content = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const { id } = completedMp4('validators.mp4', content);
    for (const what of ['media.mp4', 'stream']) {
        const whole = await get(id, {}, what);
        assert.equal(whole.status, 200, what);
        assert.match(whole.headers.get('etag') || '', /^"[0-9a-f]+-[0-9a-f]+"$/, what);
        assert.ok(!Number.isNaN(Date.parse(whole.headers.get('last-modified'))), what);
        const part = await get(id, { Range: 'bytes=100-199' }, what);
        assert.equal(part.status, 206, what);
        assert.equal(part.headers.get('etag'), whole.headers.get('etag'), what);
    }
});

test('a resume with a matching If-Range gets the rest; a stale one gets the whole file', async () => {
    const content = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));
    const { id, file } = completedMp4('resume.mp4', content);
    const first = await get(id);
    const etag = first.headers.get('etag'), lastModified = first.headers.get('last-modified');

    let r = await get(id, { Range: 'bytes=600-', 'If-Range': etag });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 600-999/1000');
    assert.deepEqual(r.body, content.subarray(600));
    r = await get(id, { Range: 'bytes=600-', 'If-Range': lastModified });
    assert.equal(r.status, 206);

    // The file is replaced (a longer one, a new time): the old validator no longer names it.
    const changed = Buffer.concat([content, Buffer.alloc(24, 7)]);
    fs.writeFileSync(file, changed);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    for (const stale of [etag, lastModified, `W/${etag}`]) {
        r = await get(id, { Range: 'bytes=600-', 'If-Range': stale });
        assert.equal(r.status, 200, stale);
        assert.equal(r.headers.get('content-range'), null, stale);
        assert.deepEqual(r.body, changed, stale);
    }
});
