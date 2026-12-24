'use strict';
// An ffmpeg that cannot be started at all: the log line gives the reason, and nothing of the command.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { format } = require('node:util');

test('a start whose ffmpeg is missing logs the reason only', async () => {
    const { TranscodeSession } = require('../server/services/transcodeSession.mts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-failure-'));
    const lines = [], real = console.error;
    console.error = (...a) => lines.push(format(...a));
    try {
        const session = new TranscodeSession('http://provider.invalid/live/someone/hidden/3.ts', { ffmpegPath: path.join(dir, 'no-ffmpeg'), videoMode: 'copy' });
        session.dir = dir; session.playlistPath = path.join(dir, 'stream.m3u8');
        // #587: with nobody listening for the session's 'error', as in the server: emitted, it would end the process.
        await Promise.resolve(session.start()).catch(() => {});
        for (let i = 0; i < 100 && session.status !== 'error'; i++) await new Promise(r => setTimeout(r, 20));
        assert.equal(session.status, 'error');
    } finally { console.error = real; fs.rmSync(dir, { recursive: true, force: true }); }
    const text = lines.join('\n');
    assert.match(text, /FFmpeg error: .*ENOENT/);
    assert.doesNotMatch(text, /provider\.invalid|someone|hidden|spawnargs/);
});
