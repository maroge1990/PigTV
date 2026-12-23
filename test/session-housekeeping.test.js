const { test, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #593: the two pieces of housekeeping nothing noticed missing: the timer that ends a stream nobody watches (it holds a
// provider's connection), and the sweep at start of what an earlier process left in the transcode folder.
const sandbox = serverSandbox('housekeeping');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const T0 = 1_700_000_000_000;
mock.timers.enable({ apis: ['setInterval', 'Date'], now: T0 }); // before the route starts the timer, as it is loaded
const transcodeSession = load('services/transcodeSession.mts');
load('routes/transcode.mts');

after(() => {
    mock.timers.reset();
    try { load('db/sqlite.mts').getDb().close(); } catch { /* never opened */ }
    removeSandbox(sandbox);
});
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const open = () => transcodeSession.createSession('http://provider.invalid/1.ts', { live: true, videoMode: 'copy' });

test('a live stream nobody fetches is ended within minutes, by the server\'s own timer; one being watched is not', async () => {
    const left = await open(), watched = await open();
    for (let minute = 0; minute < 7; minute++) {
        watched.touch();
        mock.timers.tick(60 * 1000);
        await settle();
        if (minute < 4) assert.ok(transcodeSession.peekSession(left.id), `still there after ${minute + 1} min`);
    }
    for (let i = 0; i < 2000 && transcodeSession.peekSession(left.id); i++) await settle(); // its folder goes first
    assert.equal(transcodeSession.peekSession(left.id), null);
    assert.ok(transcodeSession.peekSession(watched.id));
    await transcodeSession.removeSession(watched.id);
});

test('what an earlier process left in the transcode folder is removed at start', async () => {
    const cache = load('appRoot.mts').default.transcodeCacheDir();
    const orphan = path.join(cache, 'a1b2c3d4e5f60718');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, 'seg0001.ts'), 'left behind');
    await transcodeSession.sweepOrphanedCache();
    assert.equal(fs.existsSync(orphan), false);
    assert.equal(fs.existsSync(cache), true);
});
