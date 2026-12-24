const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #587: Node's answer to EMFILE: a process with no pipes, its 'error' in the next tick.
childProcess.spawn = () => {
    const proc = new EventEmitter();
    process.nextTick(() => proc.emit('error', new Error('spawn EMFILE')));
    return proc;
};
const sandbox = serverSandbox('nohandles');
process.chdir(sandbox);
const { nativeTools } = require(path.join(sandbox, 'server/services/recordingMedia.mts'));
const reader = require(path.join(sandbox, 'server/services/recordingReader.mts'));
after(() => removeSandbox(sandbox));

test('#587: with no file handles left, a recording\'s checks and reads answer as failed and the server goes on', async () => {
    const uncaught = [], onUncaught = (err) => { uncaught.push(err.message); };
    process.on('uncaughtException', onUncaught);
    try {
        assert.equal(await nativeTools.duration('a.mkv'), null);
        assert.equal((await nativeTools.codecs('a.mkv')).video, null);
        assert.equal(await nativeTools.audioErrors('a.mkv'), null);
        assert.equal((await nativeTools.ffmpeg(['-version'])).code, -1);
        const res = new EventEmitter();
        await assert.rejects(reader.pipeRange('a.mkv', 0, 1, res), /could not be started/);
        assert.equal(reader._live.size, 0);
        await new Promise(r => setTimeout(r, 20));
        assert.deepEqual(uncaught, []);
    } finally { process.off('uncaughtException', onUncaught); }
});
