const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { once, EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { load, express, shareFs, healthy, until: within, completedRecording } = require('./helpers/shareHang');

// #542: a recording that did not start left nothing in the server's log. Each request for its file that goes wrong has a
// line now; ordinary ones, a seek's cut included, have none. The share's reader is a stand-in this test drives.

let srv, base, rec, sendLog = null, lines = [], children = [];
const reader = load('services/recordingReader.mts');
const realSpawn = reader._spawner.spawn, stallWas = reader.tuning.stallMs;
const consoles = { log: console.log, warn: console.warn, error: console.error };
const about = (what) => lines.filter(l => l.includes(`${what} of #${rec.id}:`));

before(async () => {
    try { sendLog = load('services/recordingSendLog.mts'); sendLog.tuning.slowMs = 1000; } catch { /* the server before #542 */ }
    const app = express();
    app.use('/api/recordings', load('routes/recordings.mts').default);
    srv = app.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    base = `http://127.0.0.1:${srv.address().port}/api/recordings`;
    rec = completedRecording(path.join(healthy, 'Send-Log.mp4'), 'A title that stays out of the log'); // 4,000 bytes
});
after(() => { srv.close(); shareFs.reset(); });
beforeEach(() => {
    shareFs.reset();
    lines = [];
    children = [];
    for (const name of Object.keys(consoles)) console[name] = (...args) => { lines.push(args.join(' ')); };
});
afterEach(() => {
    Object.assign(console, consoles);
    reader._spawner.spawn = realSpawn;
    reader.tuning.stallMs = stallWas;
});
const until = async (fn) => assert.ok(await within(fn, 8000), `it never came: ${fn}\n${lines.join('\n')}`);
/** From here the share's reader is `drive`'s: it is given each child, whose stdout and exit it plays. */
function standIn(drive) {
    reader._spawner.spawn = () => {
        const child = Object.assign(new EventEmitter(), { pid: 90000 + children.length, stdout: new PassThrough() });
        child.kill = () => { setImmediate(() => child.emit('exit', null, 'SIGKILL')); };
        child.leave = (code) => { child.stdout.end(); setImmediate(() => { child.emit('exit', code); child.emit('close', code); }); };
        children.push(child);
        drive(child);
        return child;
    };
}
/** One request, as a player's: what came of it, and `req` to leave with. */
function ask(name) {
    const out = { bytes: 0, status: null, ended: false };
    out.req = http.get(`${base}/${rec.id}/${name}?token=SECRETTOKEN`, { agent: false }, (res) => {
        out.status = res.statusCode;
        res.on('data', c => { out.bytes += c.length; });
        res.on('end', () => { out.ended = true; });
        res.on('error', () => { out.failed = true; });
    });
    out.req.on('error', () => { out.failed = true; });
    return out;
}

test('#542: a request that is answered, and one a player leaves part-way (a seek), leave no line', async () => {
    const whole = ask('media.mp4');
    await until(() => whole.ended);
    assert.deepEqual([whole.status, whole.bytes], [200, 4000]);
    standIn(child => child.stdout.write(Buffer.alloc(1000)));
    const seek = ask('media.mp4');
    await until(() => seek.bytes === 1000);
    seek.req.destroy();
    await until(() => reader._live.size === 0);
    await new Promise(r => setTimeout(r, 200));
    assert.deepEqual(about('media.mp4'), []);
});

test('#542: a slow first byte, and a player that left with nothing sent, are named with how long they waited', async () => {
    standIn(child => setTimeout(() => { child.stdout.write(Buffer.alloc(4000)); child.leave(0); }, 1500));
    const slow = ask('media.mp4');
    await until(() => slow.ended);
    assert.equal(about('media.mp4').length, 1, lines.join('\n'));
    assert.match(about('media.mp4')[0], /first byte after [12]\.\d s \(0\.\d s finding the file\)$/);

    lines = [];
    standIn(() => {}); // a share that says nothing, for less than the stall time
    const left = ask('stream');
    await until(() => children.length === 1);
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual(about('stream'), [], 'nothing to say yet');
    left.req.destroy();
    await until(() => about('stream').length === 1);
    assert.match(about('stream')[0], /the player left after [12]\.\d s with nothing sent$/);
});

test('#542: an answer the server cuts says why and how much was sent, for a failed read, a changed file and a silent share', async () => {
    reader.tuning.stallMs = 1000;
    for (const [name, code, why] of [
        ['media.mp4', 2, 'Recording file could not be read'],
        ['stream', 3, 'Recording file changed while it was read'],
        ['download', null, 'The recordings folder is not responding']
    ]) {
        lines = [];
        standIn(child => { child.stdout.write(Buffer.alloc(1000)); if (code !== null) setTimeout(() => child.leave(code), 200); });
        const cut = ask(name);
        await until(() => cut.failed || cut.ended);
        await until(() => about(name).length > 0);
        assert.equal(about(name).length, 1, lines.join('\n'));
        assert.match(about(name)[0], new RegExp(`cut by the server after \\d+\\.\\d s, 1000 bytes sent: ${why}$`));
    }
});

test('#542: a 503 says which it was', async () => {
    standIn(child => child.leave(3)); // replaced between the look and the read
    const changed = ask('media.mp4');
    await until(() => changed.ended);
    assert.equal(changed.status, 503);
    await until(() => about('media.mp4').length > 0);
    assert.match(about('media.mp4')[0], /503 after \d+\.\d s: The recording changed while it was read\. Try again\.$/);

    reader.tuning.stallMs = 300;
    standIn(() => {});
    const silent = ask('stream');
    await until(() => silent.ended);
    assert.equal(silent.status, 503);
    await until(() => about('stream').length > 0);
    assert.match(about('stream')[0], /503 after \d+\.\d s: The recordings folder is not responding$/);
});

test('#542: no line holds the token, the title or the path', async () => {
    standIn(child => child.leave(2));
    const failed = ask('media.mp4');
    await until(() => failed.ended);
    standIn(child => { child.stdout.write(Buffer.alloc(10)); setTimeout(() => child.leave(2), 50); });
    const cut = ask('media.mp4');
    await until(() => cut.failed || cut.ended);
    await until(() => about('media.mp4').length > 0);
    for (const line of about('media.mp4')) assert.doesNotMatch(line, /SECRETTOKEN|A title|Send-Log/);
});

/** The lines of one request to a route of its own behind the log: `handler` answers it, `leave` cuts it from the player's side. */
async function onItsOwn(handler, leave = false) {
    const app = express();
    app.get('/:id/media.mp4', sendLog.recordingSendLog, handler);
    const own = app.listen(0, '127.0.0.1');
    await once(own, 'listening');
    const req = http.get(`http://127.0.0.1:${own.address().port}/7/media.mp4`, { agent: false }, res => { res.on('error', () => {}); res.resume(); });
    req.on('error', () => {});
    if (leave) setTimeout(() => req.destroy(), 1200);
    await until(() => lines.some(l => l.includes('media.mp4 of #7')));
    await new Promise(r => setTimeout(r, 600));
    own.close();
    return lines.filter(l => l.includes('media.mp4 of #7'));
}

test('#542: a player that left has one line, though the route still answers it; a read that fails in the pipe says so, without the path', async () => {
    const late = await onItsOwn((req, res) => { res.on('error', () => {}); setTimeout(() => res.status(404).json({ error: 'gone' }), 1500); }, true);
    assert.equal(late.length, 1, late.join('\n'));
    assert.match(late[0], /the player left after .* with nothing sent$/);

    lines = [];
    const cut = await onItsOwn((req, res) => { res.on('error', () => {}); res.write('abc'); setTimeout(() => res.destroy(Object.assign(new Error("EIO: read '/data/a secret title.mkv'"), { code: 'EIO' })), 50); });
    assert.equal(cut.length, 1, cut.join('\n'));
    assert.match(cut[0], /cut by the server after .*, 3 bytes sent: the read failed \(EIO\)$/);
});
