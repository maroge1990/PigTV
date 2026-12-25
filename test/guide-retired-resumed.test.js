// #599: removing a retired guide stops while its provider syncs. A sync that only reads a backup's list left the rows until
// the next guide update; they are now removed when that sync ends.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('guide-retired-resumed');
process.env.PIGTV_DB_BACKUPS = '0';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const { default: sync } = load('services/syncService.mts');
after(() => { sqlite.getDb().close(); removeSandbox(sandbox); });

test('#599: a retired guide left over by a sync of its provider is removed when that sync ends', async () => {
    const log = console.log;
    console.log = () => {};
    try {
        const backup = await db.sources.create({ type: 'm3u', name: 'Other', url: 'http://other.invalid/list.m3u', role: 'backup', priority: 1 });
        const d = sqlite.getDb();
        const add = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES ('c', ?, ?, ?, 'News', 0)`);
        for (let i = 0; i < 50; i++) add.run(backup.id, i, i + 1);
        d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, -1)').run(backup.id);
        sync.syncBackup = async () => {}; // the list only
        await sync.syncSource(backup.id);
        const left = () => d.prepare('SELECT COUNT(*) AS n FROM epg_programs WHERE source_id = ?').get(backup.id).n;
        for (let i = 0; i < 100 && left(); i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(left(), 0);
    } finally { console.log = log; }
});

test('#599: a sync of one that is the primary by now keeps what it said of its guide', async () => {
    const log = console.log;
    console.log = () => {};
    try {
        const main = await db.sources.create({ type: 'm3u', name: 'Main', url: 'http://main.invalid/list.m3u' });
        const d = sqlite.getDb();
        d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, -1)').run(main.id);
        sync.syncM3u = async () => {};
        sync.syncProviderGuide = async () => sync.updateSyncStatus(main.id, 'epg', 'error', 'no guide');
        await sync.syncSource(main.id);
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(d.prepare("SELECT status FROM sync_status WHERE source_id = ? AND type = 'epg'").get(main.id)?.status, 'error');
    } finally { console.log = log; }
});
