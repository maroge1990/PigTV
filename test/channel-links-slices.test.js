// #610: linking the channels to the backup providers held the server for over a second at the end of every sync. It now pauses
// between channels, and what a person decides during a pause is kept.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

const sandbox = serverSandbox('channel-links-slices');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.env.PIGTV_DB_BACKUPS = '0';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const backupChannels = load('services/backupChannels.mts');
const links = load('services/channelLinks.mts');

const CHANNELS = 300;
let d, backup, log;

before(async () => {
    log = console.log;
    console.log = () => {};
    const primary = await db.sources.create({ type: 'm3u', name: 'Primary', url: 'http://primary.invalid/list.m3u' });
    backup = await db.sources.create({ type: 'xtream', name: 'Other', url: 'http://other.invalid', username: 'u', password: 'p', role: 'backup', priority: 1 });
    d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, stable_id, tvg_id, sort_order, is_hidden)
        VALUES (?, ?, ?, 'live', ?, ?, ?, ?, 0)`);
    d.transaction(() => {
        for (let i = 0; i < CHANNELS; i++) item.run(`${primary.id}:${i}`, primary.id, String(i), `AU| Channel ${i} HD`, `s${i}`, `channel${i}.au`, i);
    })();
    await backupChannels.replaceAll(backup.id, Array.from({ length: CHANNELS }, (_, i) =>
        ({ streamId: String(5000 + i), name: `AU| Channel ${i} HD`, categoryId: '1', categoryName: 'AU', tvgId: `channel${i}.au`, logo: null, urlData: null })), null);
});
after(() => { console.log = log; d.close(); removeSandbox(sandbox); });

/** How many turns the event loop took while `work` ran; `each` is called on every one. */
async function turnsDuring(work, each = () => {}) {
    let turns = 0, on = true;
    const turn = () => { if (!on) return; turns++; each(turns); setImmediate(turn); };
    setImmediate(turn);
    try { await work(); } finally { on = false; }
    return turns;
}

test('#610: a relink lets waiting requests in between channels', async () => {
    if (links.tuning) links.tuning.sliceMs = 0; // a pause at every step
    const turns = await turnsDuring(() => links.relinkSource(backup.id));
    assert.ok(turns > CHANNELS, `${turns} turns for ${CHANNELS} channels`);
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM channel_links WHERE status = 'auto'").get().n, CHANNELS);
});

test('#610: a link a person rejects during a pause stays rejected', async () => {
    links.tuning.sliceMs = 0;
    const last = d.prepare('SELECT id FROM channel_links ORDER BY CAST(substr(primary_key, 2) AS INTEGER) DESC LIMIT 1').get().id;
    let rejected = 0;
    await turnsDuring(() => links.relinkSource(backup.id), turn => {
        if (turn === 100) rejected = d.prepare("UPDATE channel_links SET status = 'rejected', updated_at = 1 WHERE id = ?").run(last).changes;
    });
    assert.equal(rejected, 1, 'rejected while the relink ran');
    assert.equal(d.prepare('SELECT status FROM channel_links WHERE id = ?').get(last)?.status, 'rejected');
});

test('#610: a relink with nothing new writes no rows', async () => {
    const all = () => d.prepare('SELECT * FROM channel_links ORDER BY id').all();
    await links.relinkSource(backup.id);
    const held = all();
    const changes = () => d.prepare('SELECT total_changes() AS n').get().n;
    const from = changes();
    await links.relinkSource(backup.id);
    assert.deepEqual(all(), held);
    assert.ok(changes() - from < 20, `${changes() - from} rows written`);
});

// Last: it adds a second copy of a channel to the primary, which is linked to it as its sibling and hidden from the guide.
test('#610: a sibling a person unlinks during a pause, and the relink links again, still moves the guide version', async () => {
    const libraryRev = load('services/libraryRev.mts');
    const rev = () => d.prepare("SELECT value FROM meta WHERE key = 'library_rev'").get()?.value ?? null;
    const main = d.prepare('SELECT source_id FROM playlist_items LIMIT 1').get().source_id;
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, stable_id, tvg_id, sort_order, is_hidden)
        VALUES (?, ?, 'twin', 'live', 'AU| Channel 0 HD (Backup)', 'stwin', 'channel0.au', 999, 0)`).run(`${main}:twin`, main);
    links.tuning.sliceMs = 0;
    await links.relinkSource(backup.id);
    const sibling = () => d.prepare("SELECT id FROM channel_links WHERE method = 'sibling' AND status = 'auto'").get();
    assert.ok(sibling(), 'the twin is linked');
    let during = null;
    await turnsDuring(() => links.relinkSource(backup.id), turn => {
        if (turn !== 10) return;
        d.prepare('DELETE FROM channel_links WHERE id = ?').run(sibling().id);
        libraryRev.bumpLibraryRev(); // as an unlink does
        during = rev();
    });
    assert.ok(sibling(), 'linked again');
    assert.notEqual(rev(), during);
});
