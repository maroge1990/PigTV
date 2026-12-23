const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webSource } = require('./helpers/webSource');

// #65 (0360): settings that misled or set traps. The page's own text, read from the files the browser loads.
const read = (f) => webSource(f);

test('cross-references name where things are now', () => {
    assert.match(read('js/pages/StatusPage.js'), /Settings → Playback\. A change applies/);
    assert.doesNotMatch(read('js/pages/StatusPage.js'), /Settings, Transcoding/);
    assert.match(read('js/pages/BackupLinksSettings.js'), /the first card is the primary, every card below it is a backup/);
    assert.doesNotMatch(read('js/pages/BackupLinksSettings.js'), /set its role to Backup/);
});
