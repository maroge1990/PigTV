const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue, until: untilWith } = require('./helpers/fakeSegmentFfmpeg');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// Recordings audit, December 2026: what a recording does when something it needs is away for a while. The real engine,
// coordinator, routing and links over a sandboxed database; ffmpeg is a script that writes segments and a playlist.
const sandbox = serverSandbox('rec-recovers');
process.chdir(sandbox);
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';

const load = p => require(path.join(sandbox, 'server', p));
let copies = 0;
/** A module with fresh state, as at the server's start: a loaded .mts can't be forgotten, so its file is copied beside it. */
function secondCopy(rel) {
    const copy = rel.replace(/\.mts$/, `-${++copies}.mts`);
    fs.copyFileSync(path.join(sandbox, 'server', rel), path.join(sandbox, 'server', copy));
    return load(copy);
}
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const auth = load('auth.mts');
const transcodeSession = load('services/transcodeSession.mts');
const coordinator = load('services/streamCoordinator.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const routing = load('services/providerRouting.mts');
const segments = load('services/recordingSegments.mts');
const recordingsDbModule = load('db/recordingsDb.mts');
const { scheduled, recordings } = recordingsDbModule;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const tuning = engine._failoverTuning;
const TUNING = { ...tuning };
const workRoot = path.join(sandbox, 'data', 'recordings-work');
// The share sits one folder down, as on Unraid (/app/recordings/SERVER01_Video/Recordings): taking
// its parent away is what an unmounted share looks like (the server never creates more than the last folder).
const mount = path.join(sandbox, 'mnt');
const share = path.join(mount, 'Recordings');

const fake = createFakeSegmentFfmpeg(sandbox);
const FFMPEG = fake.path;
const { setBehaviour, starts, captures } = fake;
const remuxed = stubNativeTools(engine); // the remux and the preparation checks are stood in for

const logLines = [];
const realConsole = { log: console.log, warn: console.warn, error: console.error };
for (const k of ['log', 'warn', 'error']) console[k] = (...a) => { logLines.push(a.join(' ')); if (process.env.DEBUG_REC) realConsole[k](...a); };

let A, B;
const url = { A: 'http://strong.invalid/live/u/p/101.ts', B: 'http://trex.invalid/live/u/p/5001.ts' };
let server, base, token;
const timersAtStart = []; // #577: what engine.init() repeats, and how often

before(async () => {
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://strong.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
               VALUES (?, ?, 'pos_1', 'live', 'Fox Sports 505', 'Sport', 0, 1, 's101', ?)`).run(`${A.id}:pos_1`, A.id, url.A);
    fs.mkdirSync(share, { recursive: true });
    await db.settings.update({ recordingsPath: share, minFreeSpaceGB: 0, maxConcurrentRecordings: 5 });
    const realInterval = global.setInterval;
    global.setInterval = (fn, ms, ...rest) => { timersAtStart.push({ fn, ms }); return realInterval(fn, ms, ...rest); };
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: path.join(sandbox, 'no-ffprobe') });
    global.setInterval = realInterval;
    engine.shutdown(); // the test drives tick() itself

    const user = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(user);
    const app = express();
    app.use(express.json());
    app.use('/api/auth', load('routes/auth.mts').default);
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    app.use('/api/info', load('routes/info.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
    await engine.stopAllActive(3000);
    for (const s of scheduled.listUpcoming()) {
        await engine.cancelScheduled(s.id);
        scheduled.setStatus(s.id, 'cancelled');
    }
    // Whatever the test left to finish is finished (or moved) before the next one starts.
    await drainSegmentQueue(segments, recordings);
    for (const s of transcodeSession.getAllSessions()) await transcodeSession.removeSession(s.id);
    for (const id of [...coordinator._prompts.keys()]) coordinator.clearPrompt(id);
    routing.reset();
    Object.assign(tuning, TUNING);
    fake.reset();
    remuxed.length = 0;
    fs.mkdirSync(share, { recursive: true });
    await db.settings.update({ recordingsPath: share });
});

after(() => {
    Object.assign(console, realConsole);
    server?.closeAllConnections?.();
    server?.close();
    for (const [, f] of segments._followers) { try { f.proc?.kill?.('SIGKILL'); } catch { /* gone */ } }
    // The share helper's last call can hold the process for its whole deadline after the tests (~9 s a part): ended here.
    try { load('services/shareFs.mts').reset(); } catch { /* none started */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

let n = 0;
function due({ windowMs = 60000, startedAgoMs = 1000 } = {}) {
    const now = Date.now();
    return scheduled.create({ title: `Match ${++n}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's101',
        channel_name: 'Fox Sports 505', channel_logo: null, program_start: now - startedAgoMs, program_end: now + windowMs,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
}
const until = (cond, label, ms) => untilWith(engine, cond, label, ms);
const rowsOf = (scheduleId) => recordings.listBySchedule(scheduleId);
/** #288: the schedule's stop time is now (its programme ends here; no padding). */
const endsNow = (scheduleId) => sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(Date.now(), scheduleId);
async function get(route, { auth: withAuth = 'bearer' } = {}) {
    const headers = withAuth === 'bearer' ? { Authorization: `Bearer ${token}` } : {};
    const response = await fetch(`${base}${route}`, { headers });
    const text = await response.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* a playlist */ }
    return { status: response.status, body, type: response.headers.get('content-type') };
}



const d = () => sqlite.getDb();
const waited = async (ticks = 3) => { for (let i = 0; i < ticks; i++) { await engine.tick(); await sleep(60); } };
const hostOf = (args) => new URL(args[args.indexOf('-i') + 1]).hostname;

// ---- #567: the booked channel is missing from its provider's list -------------------------------
/** Take the channel out of the main provider's list, as a sync does; what the call returns puts it back. */
function unlist() {
    const row = d().prepare("SELECT * FROM playlist_items WHERE source_id = ? AND item_id = 'pos_1'").get(A.id);
    d().prepare("DELETE FROM playlist_items WHERE source_id = ? AND item_id = 'pos_1'").run(A.id);
    const cols = Object.keys(row);
    return () => d().prepare(`INSERT INTO playlist_items (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...Object.values(row));
}
async function linkedBackup(primaryId = A.id, key = 's101') {
    if (!B) B = await db.sources.create({ type: 'xtream', name: 'Trex', url: 'http://trex.invalid', username: 'u', password: 'p', role: 'backup', priority: 1 });
    else await db.sources.update(B.id, { enabled: true });
    d().prepare('INSERT OR IGNORE INTO backup_channels (source_id, stream_id, name) VALUES (?, ?, ?)').run(B.id, '5001', 'Fox Sports 505');
    d().prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at, backup_identity)
        VALUES (?, ?, ?, '5001', 'exact', 'auto', 1, 100, ?, 'Fox Sports 505\n')`).run(primaryId, key, B.id, Date.now());
}
const noBackup = async () => { d().prepare('DELETE FROM channel_links').run(); if (B) await db.sources.update(B.id, { enabled: false }); };

test('#567: a booking whose channel its provider dropped records from the linked copy, also after the sync relinked', async () => {
    await linkedBackup();
    const s = due();
    const relist = unlist();
    try {
        await load('services/channelLinks.mts').relinkAll(); // the sync that dropped the channel ends with this
        await until(() => captures().length === 1, 'a capture');
        assert.equal(hostOf(captures()[0]), 'trex.invalid');
        assert.equal(scheduled.getById(s.id).status, 'recording');
        await engine.cancelScheduled(s.id);
        scheduled.setStatus(s.id, 'cancelled');
        await load('services/channelLinks.mts').relinkAll();
        assert.equal(d().prepare("SELECT count(*) n FROM channel_links WHERE primary_key = 's101'").get().n, 0, 'an automatic link stays only for a booking');
    } finally { relist(); await noBackup(); }
});

test('#567: a kept link is never used once the backup gives its stream number to another channel', async () => {
    const links = load('services/channelLinks.mts');
    const tvg = { main: d().prepare("UPDATE playlist_items SET tvg_id = ? WHERE item_id = 'pos_1'"), copy: d().prepare("UPDATE backup_channels SET tvg_id = ? WHERE stream_id = '5001'") };
    await linkedBackup();
    d().prepare('UPDATE channel_links SET backup_identity = NULL').run(); // as after the update that added it
    tvg.main.run('fs505.au'); tvg.copy.run('fs505.au');
    await links.relinkAll(); // the channel is listed: what the stream is, is noted
    assert.equal(d().prepare("SELECT backup_identity AS i FROM channel_links WHERE primary_key = 's101' AND rank = 1").get().i, 'Fox Sports 505\nfs505.au');
    const s = due();
    const relist = unlist();
    const rename = (name) => d().prepare("UPDATE backup_channels SET name = ? WHERE stream_id = '5001'").run(name);
    try {
        await links.relinkAll();
        assert.equal((await engine._routeFor(scheduled.getById(s.id))).candidates.length, 1, 'still the same channel: a way');
        rename('Cartoon Network');
        await assert.rejects(engine._routeFor(scheduled.getById(s.id)), /not found/); // before the relink too
        await links.relinkAll();
        await waited();
        assert.equal(captures().length, 0);
        assert.equal(scheduled.getById(s.id).status, 'waiting');
        assert.equal(d().prepare("SELECT count(*) n FROM channel_links WHERE primary_key = 's101'").get().n, 0);
    } finally { rename('Fox Sports 505'); relist(); tvg.main.run(null); tvg.copy.run(null); await noBackup(); }
});

test('#581: a missing channel\'s copy that was only renamed is still recorded from; one that may be another is not', async () => {
    const links = load('services/channelLinks.mts');
    const copy = d().prepare("UPDATE backup_channels SET name = ?, tvg_id = ? WHERE stream_id = '5001'");
    const count = () => d().prepare("SELECT count(*) n FROM channel_links WHERE primary_key = 's101'").get().n;
    await linkedBackup();
    const s = due({ windowMs: 7200000, startedAgoMs: -3600000 }), relist = unlist();
    const ways = async (was, now, tvg = 'fs505.au', tvgNow = tvg) => {
        d().prepare('DELETE FROM channel_links').run();
        await linkedBackup();
        d().prepare('UPDATE channel_links SET backup_identity = ?').run(`${was}\n${tvg}`);
        copy.run(now, tvgNow);
        const before = await engine._routeFor(scheduled.getById(s.id)).then(r => r.candidates.length, () => 0);
        await links.relinkAll();
        assert.equal(count(), before, `${was} -> ${now}: the relink agrees`);
        return before;
    };
    try {
        for (const now of ['AU: Fox Sports 505 HD', 'FOX SPORTS 505 FHD', '|AU| Fox-Sports 505 [4K]', 'FoxSports 505 HD', 'FoxSports505']) assert.equal(await ways('Fox Sports 505', now), 1, now);
        assert.equal(await ways('Sports 505', 'Fox, Sports 505', ''), 1, '#631: noted when only what follows the last comma was read');
        assert.equal(await ways('Sports 505', 'Fox, Sports 505', '', 'fs505.au'), 0, 'with another guide id');
        for (const [was, now, ...tvg] of [['Fox Sports 505', 'Fox Sports 506'], ['Event 1 12', 'Event 11 2'], ['News ١ ١٢', 'News ١١ ٢'], ['Fox Sports 505', 'NZ: Fox Sports 505'], ['Nine Sydney', 'Nine Melbourne'], ['Seven NSW', 'Seven QLD'],
            ['BT Sport (English)', 'BT Sport (Spanish)'], ['Sky Sports', 'Sky Sports +1'], ['ɴᴇᴡꜱ 1', 'ꜱᴘᴏʀᴛ 1'], ['HD', '4K'],
            ['Fox Sports 505', 'AU: Fox Sports 505', ''], ['Fox Sports 505', 'AU: Fox Sports 505', 'fs505.au', 'other.au']]) assert.equal(await ways(was, now, ...tvg), 0, now);
    } finally { copy.run('Fox Sports 505', null); relist(); scheduled.setStatus(s.id, 'cancelled'); await noBackup(); }
});

test('#581: a guide id alone does not say that a stream whose name changed is still the channel', async () => {
    const links = load('services/channelLinks.mts');
    const guide = d().prepare("UPDATE playlist_items SET tvg_id = ? WHERE item_id = 'pos_1'"), copy = d().prepare("UPDATE backup_channels SET name = ?, tvg_id = ? WHERE stream_id = '5001'");
    const noted = () => d().prepare("SELECT status, backup_identity AS i FROM channel_links WHERE primary_key = 's101' AND rank = 1").get();
    const ways = async (s) => { const relist = unlist(); try { return (await engine._routeFor(scheduled.getById(s.id))).candidates.length; } catch { return 0; } finally { relist(); } };
    const s = due({ windowMs: 7200000, startedAgoMs: -3600000 });
    try {
        await linkedBackup();
        guide.run('fs.au');
        copy.run('Fox Sports 505', 'fs.au');
        d().prepare('UPDATE channel_links SET backup_identity = NULL').run();
        await links.relinkAll();
        assert.equal(noted().i, 'Fox Sports 505\nfs.au');
        // its number goes to another channel, the old guide id still on it; the digits agree, so it goes on matching by that id
        copy.run('Racing 505', 'fs.au');
        await links.relinkAll();
        await links.relinkAll();
        assert.equal(noted().status, 'auto', 'the link itself is as it was');
        assert.equal(noted().i, 'Fox Sports 505\nfs.au');
        assert.equal(await ways(s), 0, 'not recorded from while the channel is missing');
        // named as the channel again, in other words: noted as it is now
        copy.run('AU: Fox Sports 505 HD', 'fs.au');
        await links.relinkAll();
        assert.equal(noted().i, 'AU: Fox Sports 505 HD\nfs.au');
        assert.equal(await ways(s), 1);
    } finally { guide.run(null); copy.run('Fox Sports 505', null); scheduled.setStatus(s.id, 'cancelled'); await noBackup(); }
});

test('#581: nor does a name that differs only in its city, with the guide id left on it', async () => {
    const links = load('services/channelLinks.mts');
    const main = d().prepare("UPDATE playlist_items SET name = ?, tvg_id = ? WHERE item_id = 'pos_1'"), copy = d().prepare("UPDATE backup_channels SET name = ?, tvg_id = ? WHERE stream_id = '5001'");
    const was = d().prepare("SELECT name, tvg_id FROM playlist_items WHERE item_id = 'pos_1'").get();
    const noted = () => d().prepare("SELECT backup_identity AS i FROM channel_links WHERE primary_key = 's101' AND rank = 1").get().i;
    try {
        await linkedBackup();
        main.run('Nine Sydney', 'nine.au');
        copy.run('Nine Sydney', 'nine.au');
        d().prepare('UPDATE channel_links SET backup_identity = NULL').run();
        await links.relinkAll();
        assert.equal(noted(), 'Nine Sydney\nnine.au');
        copy.run('Nine Melbourne', 'nine.au');
        await links.relinkAll();
        await links.relinkAll();
        assert.equal(noted(), 'Nine Sydney\nnine.au');
        const relist = unlist();
        try { assert.deepEqual(links.linksWhileMissing(A.id, 's101'), []); } finally { relist(); }
    } finally { main.run(was.name, was.tvg_id); copy.run('Fox Sports 505', null); await noBackup(); }
});

for (const [status, method] of [['auto', 'exact'], ['approved', 'exact'], ['manual', 'manual']]) test(`#581: a copy renamed in other words (${status}) is refused, and listed for approval with both names until it is approved`, async () => {
    const links = load('services/channelLinks.mts');
    const main = d().prepare("UPDATE playlist_items SET name = ?, tvg_id = ? WHERE item_id = 'pos_1'"), copy = d().prepare("UPDATE backup_channels SET name = ?, tvg_id = ? WHERE stream_id = '5001'");
    const was = d().prepare("SELECT name, tvg_id FROM playlist_items WHERE item_id = 'pos_1'").get();
    const asked = () => links.list({ status: 'pending' }).channels.flatMap(c => c.links).filter(l => l.changedFrom);
    const count = () => links.summary().providers.reduce((n, p) => n + p.changed, 0);
    const usable = () => { const relist = unlist(); try { return links.linksWhileMissing(A.id, 's101').length; } finally { relist(); } };
    try {
        await linkedBackup();
        main.run('FS 505', 'fs.au');
        copy.run('FS 505', 'fs.au');
        d().prepare('UPDATE channel_links SET backup_identity = NULL, status = ?, method = ?').run(status, method);
        await links.relinkAll();
        assert.deepEqual([asked().length, count(), usable()], [0, 0, 1]);
        copy.run('FOX505', 'fs.au');
        await links.relinkAll();
        assert.equal(usable(), 0);
        const [l] = asked();
        assert.deepEqual([l.name, l.tvgId, l.changedFrom], ['FOX505', 'fs.au', { name: 'FS 505', tvgId: 'fs.au' }]);
        assert.equal(l.status, status, 'plays go on as they were');
        assert.equal(count(), 1);
        links.setStatus(l.id, 'approved');
        await links.relinkAll();
        assert.deepEqual([asked().length, count(), usable()], [0, 0, 1]);
    } finally { main.run(was.name, was.tvg_id); copy.run('Fox Sports 505', null); await noBackup(); }
});

test('#567: nor is a link a person approved or made, however many syncs come between, until it is approved again', async () => {
    const links = load('services/channelLinks.mts');
    await linkedBackup();
    const rename = (name) => d().prepare("UPDATE backup_channels SET name = ? WHERE stream_id = '5001'").run(name);
    const link = () => d().prepare("SELECT * FROM channel_links WHERE primary_key = 's101' AND backup_stream_id = '5001'").get();
    const ways = async (s) => { const relist = unlist(); try { return (await engine._routeFor(scheduled.getById(s.id))).candidates.length; } catch { return 0; } finally { relist(); } };
    const s = due();
    try {
        for (const how of ['approved', 'manual', 'approved in bulk']) {
            rename('Fox Sports 505');
            if (how === 'manual') links.addManual({ primarySourceId: A.id, primaryKey: 's101', backupSourceId: B.id, streamId: '5001' });
            else if (how === 'approved') links.setStatus(link().id, 'approved');
            else {
                d().prepare("UPDATE channel_links SET status = 'pending', method = 'name', backup_identity = NULL").run();
                assert.equal(links.approvePending({ categoryId: 'Sport' }).approved, 1);
            }
            assert.equal(await ways(s), 1, how);
            rename('Cartoon Network');
            await links.relinkAll();
            await links.relinkAll();
            assert.equal(link().backup_identity, 'Fox Sports 505\n', how);
            assert.equal(await ways(s), 0, `${how}: another channel now`);
        }
        links.setStatus(link().id, 'approved');
        assert.equal(await ways(s), 1, 'approved as what it is now');
    } finally { rename('Fox Sports 505'); scheduled.setStatus(s.id, 'cancelled'); await noBackup(); }
});

test('#567: a link rejected while the recording gets ready is not recorded from', async () => {
    await linkedBackup();
    const s = due();
    const relist = unlist();
    const real = coordinator.takeoverDecided;
    let rejected = 0;
    replaceExport(coordinator, 'takeoverDecided', async (lease) => {
        if (!rejected++) d().prepare("UPDATE channel_links SET status = 'rejected' WHERE primary_key = 's101'").run();
        return real(lease);
    });
    try {
        await waited();
        assert.ok(rejected > 0, 'it was getting ready');
        assert.equal(captures().length, 0);
        assert.equal(scheduled.getById(s.id).status, 'waiting');
    } finally { replaceExport(coordinator, 'takeoverDecided', real); relist(); await noBackup(); }
});

test('#567: nor is one rejected while a recording goes over to it', async () => {
    await linkedBackup();
    setBehaviour(url.A, 'refuses');
    const s = due();
    const real = coordinator.takeoverDecided;
    let rejected = 0;
    replaceExport(coordinator, 'takeoverDecided', async (lease) => {
        if (captures().length === 1 && !rejected++) d().prepare("UPDATE channel_links SET status = 'rejected' WHERE primary_key = 's101'").run();
        return real(lease);
    });
    try {
        await until(() => rejected > 0, 'it goes over');
        await waited();
        assert.deepEqual(captures().map(hostOf).filter(h => h === 'trex.invalid'), []);
        assert.ok(['recording', 'waiting'].includes(scheduled.getById(s.id).status), 'it goes on trying its own provider');
    } finally { replaceExport(coordinator, 'takeoverDecided', real); await noBackup(); }
});

test('#567: with no copy it waits, asks no viewer, holds nobody back, and records once the channel is listed again', async () => {
    const s = due();
    const relist = unlist();
    let back = false;
    try {
        d().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
            VALUES (?, ?, 'pos_2', 'live', 'Fox League', 'Sport', 0, 2, 's102', 'http://strong.invalid/live/u/p/102.ts')`).run(`${A.id}:pos_2`, A.id);
        await db.settings.update({ maxConcurrentRecordings: 1 });
        const now = Date.now();
        const other = scheduled.create({ title: 'Other', description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 's102', channel_name: 'Fox League',
            channel_logo: null, program_start: now - 500, program_end: now + 60000, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now + 1 });
        const asked = [];
        const real = coordinator.requestForRecording;
        replaceExport(coordinator, 'requestForRecording', (sch, ...rest) => { asked.push(sch.id); return real(sch, ...rest); });
        try { await until(() => scheduled.getById(other.id).status === 'recording', 'the later booking records meanwhile'); } finally { replaceExport(coordinator, 'requestForRecording', real); }
        assert.equal(asked.includes(s.id), false, 'no viewer is asked to make room for it');
        assert.deepEqual([scheduled.getById(s.id).status, scheduled.getById(s.id).error], ['waiting', "The channel is missing from the provider's list."]);
        await engine.cancelScheduled(other.id);
        scheduled.setStatus(other.id, 'cancelled');
        relist(); back = true;
        await until(() => scheduled.getById(s.id).status === 'recording', 'it records');
    } finally {
        if (!back) relist();
        d().prepare("DELETE FROM playlist_items WHERE item_id = 'pos_2'").run();
        await db.settings.update({ maxConcurrentRecordings: 5 });
    }
});

test('#567: still missing when the programme ends: missed, and the row says why', async () => {
    const s = due();
    const relist = unlist();
    try {
        await waited();
        endsNow(s.id);
        await sleep(20);
        await waited();
        assert.deepEqual([scheduled.getById(s.id).status, scheduled.getById(s.id).error], ['missed', "Not recorded. The channel is missing from the provider's list."]);
    } finally { relist(); }
});

test('#567: an Xtream channel no longer listed is tried first, then its linked copy', async () => {
    const X = await db.sources.create({ type: 'xtream', name: 'Main', url: 'http://main.invalid', username: 'u', password: 'p' });
    try {
        await linkedBackup(X.id, 's777');
        const route = await engine._routeFor({ id: 1, source_id: X.id, channel_item_id: '777', channel_stable_id: 's777' });
        assert.deepEqual([route.multi, ...route.candidates.map(c => new URL(c.url).hostname)], [true, 'main.invalid', 'trex.invalid']);
    } finally { await noBackup(); await db.sources.delete(X.id); }
});

// ---- #569: the share fails while the finished file is put there --------------------------------
/** A recording whose capture is over, with its channel's folder on the share unusable. Returns { s, id, mend }. */
async function finishedOnABadShare() {
    const folder = path.join(share, 'Fox Sports 505');
    engine._nativeTools.ffmpeg = async () => ({ code: 1, tail: ['av_interleaved_write_frame(): Input/output error'] });
    const s = due({ windowMs: 1200 });
    await until(() => rowsOf(s.id).length === 1 && captures().length === 1, 'a capture');
    const id = rowsOf(s.id)[0].id;
    fs.rmSync(folder, { recursive: true, force: true });
    fs.writeFileSync(folder, 'not a folder');
    await until(() => recordings.getById(id).segment_state === 'finishing', 'its capture is over');
    return { s, id, mend: () => { fs.unlinkSync(folder); stubNativeTools(engine); } };
}
const LATER = 16 * 60 * 1000; // past the wait after a failed try

test('#569: a share that fails for longer than the tries take: the recording waits, still plays, and is finished afterwards', async () => {
    const { id, mend } = await finishedOnABadShare();
    let mended = false;
    try {
        for (let i = 0; i < 6; i++) await segments.processQueue();
        const row = recordings.getById(id);
        assert.deepEqual([row.status, row.segment_state], ['recording', 'finishing']);
        assert.equal((await get(`/api/recordings/${id}/watch`)).status, 200, 'it plays from its pieces');
        mend(); mended = true;
        const real = Date.now;
        try {
            Date.now = () => real() + LATER;
            // A call returns at once while the engine's own is under way: polled, not counted.
            for (const end = Date.now() + 8000; recordings.getById(id).status !== 'completed' && Date.now() < end; await sleep(20)) await segments.processQueue();
        } finally { Date.now = real; }
        assert.equal(recordings.getById(id).status, 'completed');
        assert.match(recordings.getById(id).file_path, /\.mp4$/, 'the MP4, not only its pieces joined');
        assert.ok(fs.existsSync(recordings.getById(id).file_path));
    } finally { if (!mended) mend(); }
});

test('#569: one an earlier version gave up on is taken up again at the next start; one that lacks a piece is not', async () => {
    const { id, mend } = await finishedOnABadShare();
    mend();
    const said = 'The recording could not be finished (EIO: i/o error); its segments are kept in appdata.';
    recordings.setSegmentFields(id, { status: 'failed', segment_state: 'failed', segment_attempts: 3, error: said });
    const segmentsAfterRestart = secondCopy('services/recordingSegments.mts');
    segmentsAfterRestart.configure({ recordingsRoot: async () => share, minFreeGB: async () => 0 });
    const work = recordings.getById(id).work_dir;
    const piece = path.join(work, 'e1', fs.readdirSync(path.join(work, 'e1')).find(f => f.endsWith('.ts')));
    fs.renameSync(piece, `${piece}.away`);
    await segmentsAfterRestart.processQueue();
    assert.equal(recordings.getById(id).status, 'failed');
    fs.renameSync(`${piece}.away`, piece);
    const again = secondCopy('services/recordingSegments.mts');
    again.configure({ recordingsRoot: async () => share, minFreeGB: async () => 0 });
    await again.processQueue();
    const row = recordings.getById(id);
    assert.deepEqual([row.status, row.error], ['completed', null]);
});

/** A recording's row and pieces, its capture over. */
async function captured() {
    const s = due({ windowMs: 1200 });
    const real = segments.processQueue;
    replaceExport(segments, 'processQueue', async () => {});
    try { await until(() => rowsOf(s.id)[0]?.segment_state === 'finishing', 'its capture is over'); } finally { replaceExport(segments, 'processQueue', real); }
    return rowsOf(s.id)[0].id;
}
const mp4s = () => { try { return fs.readdirSync(path.join(share, 'Fox Sports 505')).filter(f => /\.(mp4|ts)$/.test(f)); } catch { return []; } };

/** The share saves what it is given but answers with an error, and removes nothing. */
function savesButSaysNo() {
    const shareFs = load('services/shareFs.mts');
    const real = { link: shareFs.link, unlink: shareFs.unlink };
    const eio = () => Object.assign(new Error('EIO'), { code: 'EIO' });
    fs.rmSync(path.join(share, 'Fox Sports 505'), { recursive: true, force: true });
    replaceExport(shareFs, 'link', async (...a) => { await real.link(...a); throw eio(); });
    replaceExport(shareFs, 'unlink', async () => { throw eio(); });
    return { linksAgain: () => replaceExport(shareFs, 'link', real.link), mend: () => { for (const k of Object.keys(real)) replaceExport(shareFs, k, real[k]); } };
}
const journalled = (id) => d().prepare("SELECT path FROM recording_cleanup WHERE recording_id = ? AND kind = 'published'").all(id).map(r => r.path);
/** The queue, each round 7 hours after the last, until `done` (or `rounds` of them). */
async function later(rounds, done = () => false) {
    const clock = Date.now;
    try {
        for (let i = 1; i <= rounds && !done(); i++) { Date.now = () => clock() + i * 7 * 3600e3; await segments.processQueue(); await sleep(20); }
    } finally { Date.now = clock; }
}

test('#569: an MP4 the share did save, reported as an error and never removable, is used: no second copy, nothing waits', async () => {
    const id = await captured();
    const bad = savesButSaysNo();
    try {
        await segments.processQueue();
        assert.equal(mp4s().length, 1, 'the share has it');
        assert.equal(journalled(id).length, 1);
        bad.linksAgain();
        const work = recordings.getById(id).work_dir;
        await later(5, () => recordings.getById(id).segment_state === 'done');
        const row = recordings.getById(id);
        assert.deepEqual([row.status, row.segment_state, row.native_status], ['completed', 'done', 'ready']);
        assert.deepEqual(mp4s(), [path.basename(row.file_path)]);
        assert.equal(row.file_size_bytes, fs.statSync(row.file_path).size);
        assert.equal(fs.existsSync(work), false, 'its pieces no longer fill appdata');
        assert.deepEqual(journalled(id), [], 'and no clean-up removes it');
    } finally { bad.mend(); }
    await engine._owners.sweepCleanup();
    assert.equal(mp4s().length, 1);
});

test('#569: so is a .ts left there, when it has every byte of the pieces', async () => {
    const id = await captured();
    engine._nativeTools.ffmpeg = async () => ({ code: 1, tail: ['Invalid data'] });
    const bad = savesButSaysNo();
    try {
        for (const end = Date.now() + 8000; !journalled(id).length && Date.now() < end; await sleep(20)) await segments.processQueue();
        assert.equal(mp4s().length, 1);
        bad.linksAgain();
        await later(5, () => recordings.getById(id).segment_state === 'done');
        const row = recordings.getById(id);
        assert.deepEqual([row.status, row.segment_state], ['completed', 'done']);
        assert.deepEqual(mp4s(), [path.basename(row.file_path)]);
        assert.match(row.file_path, /\.ts$/);
    } finally { bad.mend(); stubNativeTools(engine); }
});

test('#569: one that does not pass its check is waited for three times, then another is made beside it', async () => {
    const id = await captured();
    const bad = savesButSaysNo();
    try {
        await segments.processQueue();
        const [left] = journalled(id);
        bad.linksAgain();
        const real = engine._nativeTools.duration;
        engine._nativeTools.duration = async (f, ...a) => (f === left ? null : real(f, ...a));
        await later(3);
        assert.equal(recordings.getById(id).status, 'recording');
        assert.equal(mp4s().length, 1);
        await later(5, () => recordings.getById(id).status === 'completed');
        assert.equal(recordings.getById(id).status, 'completed');
        assert.notEqual(recordings.getById(id).file_path, left);
    } finally { bad.mend(); stubNativeTools(engine); }
    await engine._owners.sweepCleanup();
    assert.equal(mp4s().length, 1, 'and the bad one goes once it can');
});

for (const [what, breaks] of [
    ['its size cannot be read', (shareFs, left) => { const real = shareFs.stat; replaceExport(shareFs, 'stat', async (p, ...x) => { if (p === left) throw new Error('EIO'); return real(p, ...x); }); return () => replaceExport(shareFs, 'stat', real); }],
    ['comparing it fails', (shareFs) => { const real = shareFs.sameBytes; replaceExport(shareFs, 'sameBytes', async () => { throw new Error('EIO'); }); return () => replaceExport(shareFs, 'sameBytes', real); }]
]) {
    test(`#569: a copy left there is waited for three times, no more, when ${what}`, async () => {
        const id = await captured();
        if (what.startsWith('comparing')) engine._nativeTools.ffmpeg = async () => ({ code: 1, tail: ['Invalid data'] }); // a .ts
        const bad = savesButSaysNo();
        let mend = () => {};
        try {
            for (const end = Date.now() + 8000; !journalled(id).length && Date.now() < end; await sleep(20)) await segments.processQueue();
            const [left] = journalled(id);
            bad.linksAgain();
            mend = breaks(load('services/shareFs.mts'), left);
            await later(3);
            assert.equal(recordings.getById(id).status, 'recording', 'it waits');
            assert.equal(mp4s().length, 1);
            await later(6, () => recordings.getById(id).status === 'completed');
            assert.equal(recordings.getById(id).status, 'completed');
            assert.notEqual(recordings.getById(id).file_path, left);
        } finally { mend(); bad.mend(); stubNativeTools(engine); }
        await engine._owners.sweepCleanup();
    });
}

test('#569: a file put in its place while it is checked is never taken for the recording', async () => {
    const id = await captured();
    const bad = savesButSaysNo();
    const real = engine._nativeTools.duration;
    try {
        await segments.processQueue();
        const [left] = journalled(id);
        bad.linksAgain();
        let swapped = false;
        engine._nativeTools.duration = async (f, ...a) => {
            if (f === left && !swapped) { swapped = true; fs.rmSync(left); fs.writeFileSync(left, 'another program put this here'); }
            return real(f, ...a);
        };
        await later(5, () => recordings.getById(id).status === 'completed');
        assert.ok(swapped);
        const row = recordings.getById(id);
        assert.equal(row.status, 'completed');
        assert.notEqual(row.file_path, left);
        assert.equal(fs.readFileSync(left, 'utf8'), 'another program put this here', 'and it is left alone');
    } finally { engine._nativeTools.duration = real; bad.mend(); }
});

test('#569: moving in from appdata, a copy the share kept is used too', async () => {
    const id = await captured();
    fs.renameSync(mount, `${mount}-away`);
    try { await until(async () => { await segments.processQueue(); return recordings.getById(id).segment_state === 'moving'; }, 'it waits in appdata'); } finally { fs.renameSync(`${mount}-away`, mount); }
    const bad = savesButSaysNo();
    try {
        await later(1);
        assert.equal(journalled(id).length, 1);
        bad.linksAgain();
        await later(5, () => recordings.getById(id).segment_state === 'done');
        const row = recordings.getById(id);
        assert.equal(row.segment_state, 'done');
        assert.deepEqual(mp4s(), [path.basename(row.file_path)]);
        assert.ok(row.file_path.startsWith(share));
        assert.deepEqual(journalled(id), []);
    } finally { bad.mend(); }
});

test('#569: a piece appdata cannot read is not taken for a share fault: no endless tries, and one more at the next start', async () => {
    const id = await captured();
    const shareFs = load('services/shareFs.mts');
    const real = shareFs.copyInto;
    engine._nativeTools.ffmpeg = async () => ({ code: 1, tail: ['Input/output error'] });
    replaceExport(shareFs, 'copyInto', async () => { throw Object.assign(new Error('a piece in appdata cannot be read: EIO'), { code: 'PIECE_UNREADABLE' }); });
    try {
        for (const end = Date.now() + 8000; recordings.getById(id).status !== 'failed' && Date.now() < end; await sleep(20)) await segments.processQueue();
        const row = recordings.getById(id);
        assert.equal(row.status, 'failed');
        assert.match(row.error, /cannot be read in appdata/);
        assert.ok(fs.existsSync(path.join(row.work_dir, 'e1')), 'the pieces are kept');
    } finally { replaceExport(shareFs, 'copyInto', real); stubNativeTools(engine); }
    const again = secondCopy('services/recordingSegments.mts');
    again.configure({ recordingsRoot: async () => share, minFreeGB: async () => 0 });
    await again.processQueue();
    assert.equal(recordings.getById(id).status, 'completed');
});

test('#569: the copy names the side that failed', async () => {
    const worker = load('services/shareFsWorker.mts');
    const run = (to, from) => worker.runLong('copyInto', to, { sources: [from] }, () => {}).then(() => null, e => e.code);
    assert.equal(await run(path.join(sandbox, 'out1'), path.join(sandbox, 'no-such-piece.ts')), 'PIECE_UNREADABLE');
    assert.equal(await run(path.join(sandbox, 'no-such-folder', 'out2'), __filename), 'ENOENT');
});

// ---- #580, #581, #582 ----------------------------------------------------------------------------
/** A second channel of the main provider, one recording at a time; the returned `book` makes a booking from `from` to `to` ms from now. */
async function oneConnection() {
    d().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
        VALUES (?, ?, 'pos_2', 'live', 'Fox League', 'Sport', 0, 2, 's102', 'http://strong.invalid/live/u/p/102.ts'),
               (?, ?, 'pos_3', 'live', 'Fox Footy', 'Sport', 0, 3, 's103', 'http://strong.invalid/live/u/p/103.ts')`).run(`${A.id}:pos_2`, A.id, `${A.id}:pos_3`, A.id);
    await db.settings.update({ maxConcurrentRecordings: 1 });
    const now = Date.now();
    let made = 0;
    return {
        book: (channel, from, to) => scheduled.create({ title: `Channel ${channel}`, description: null, source_id: A.id, channel_item_id: `pos_${channel}`, channel_stable_id: `s10${channel}`,
            channel_name: `Channel ${channel}`, channel_logo: null, program_start: now + from, program_end: now + to, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now + made++ }),
        done: async () => {
            d().prepare("DELETE FROM playlist_items WHERE item_id IN ('pos_2', 'pos_3')").run();
            await db.settings.update({ maxConcurrentRecordings: 5 });
        }
    };
}

test('#582: one that would wait for another booking, but has no channel left, holds nobody back', async () => {
    const { book, done } = await oneConnection();
    const relist = unlist(); // the channel of the middle booking
    try {
        book(2, 30000, 120000);                  // made first, starts later
        const gone = book(1, -1000, 60000);      // loses to it
        const third = book(3, -500, 20000);      // over before the first starts
        await until(() => scheduled.getById(third.id).status === 'recording', 'the third records');
        assert.equal(scheduled.getById(gone.id).error, "The channel is missing from the provider's list.");
    } finally { relist(); await done(); }
});

test('#582: a channel that has just come back keeps its provider from a later booking due in the same tick', async () => {
    const { book, done } = await oneConnection();
    try {
        const first = book(1, -1000, 60000);
        const later = book(2, -2000, 60000); // looked at first
        scheduled.setStatus(first.id, 'waiting', { error: "The channel is missing from the provider's list." });
        await until(() => captures().length === 1, 'a capture');
        await waited();
        assert.deepEqual([scheduled.getById(first.id).status, scheduled.getById(later.id).status], ['recording', 'waiting']);
    } finally { await done(); }
});

test('#581: a link rejected before the feed is opened makes no connection to that provider', async () => {
    await linkedBackup();
    due();
    const relist = unlist();
    const ingest = load('services/ingest.mts');
    const realSubscribe = ingest.subscribe, decided = coordinator.takeoverDecided;
    const asked = [];
    replaceExport(ingest, 'subscribe', (ask) => { asked.push(new URL(ask.url).hostname); return realSubscribe(ask); });
    replaceExport(coordinator, 'takeoverDecided', async (lease) => {
        d().prepare("UPDATE channel_links SET status = 'rejected' WHERE primary_key = 's101'").run();
        return decided(lease);
    });
    try {
        await waited();
        assert.deepEqual(asked.filter(h => h === 'trex.invalid'), []);
    } finally { replaceExport(ingest, 'subscribe', realSubscribe); replaceExport(coordinator, 'takeoverDecided', decided); relist(); await noBackup(); }
});

test('#581: after a restore, a folder holding only a piece still being written is kept', async () => {
    const id = recordings.lastId() + 60;
    const dir = path.join(workRoot, `rec-${id}`, 'e1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a000000.ts.tmp'), 'ANOTHER PROGRAMME');
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.dirname(dir), old, old);
    await segments.removeOrphanWork(Date.now());
    assert.equal(keptOf(id).length, 1);
});

test('#580: a folder with footage and no mark, or an empty one, is kept, though its number was given out here', async () => {
    const taken = () => { const r = recordings.create({ scheduled_id: null, title: 'x', channel_name: 'x', channel_logo: null, source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() }); recordings.delete(r.id); return r.id; };
    const none = taken(), empty = taken();
    strangersFolder(none);
    strangersFolder(empty);
    fs.writeFileSync(path.join(workRoot, `rec-${empty}`, 'identity'), '');
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.join(workRoot, `rec-${empty}`), old, old);
    await segments.removeOrphanWork(Date.now() + 3600e3);
    assert.deepEqual([keptOf(none).length, keptOf(empty).length], [1, 1]);
});

/** B waits for A, which has been booked first; then B's channel leaves the list. */
test('#582: a booking whose channel goes while it waits for another still remembers which', async () => {
    const { book, done } = await oneConnection();
    const first = book(2, -1000, 60000), second = book(1, -500, 120000);
    let relist = null;
    try {
        await until(() => scheduled.getById(second.id).status === 'waiting', 'it waits');
        assert.equal(scheduled.getById(second.id).clash_winner, first.id);
        relist = unlist();
        await waited();
        assert.deepEqual([scheduled.getById(second.id).error, scheduled.getById(second.id).clash_winner], ["The channel is missing from the provider's list.", first.id]);
        await engine.stopAllActive(3000);
        scheduled.setStatus(first.id, 'completed');
        relist(); relist = null;
        await waited();
        assert.equal(scheduled.getById(second.id).status, 'waiting', 'it lost: it does not start late');
    } finally { relist?.(); await done(); }
});

test('#582: nobody waits, not for one check, for a due booking that has no channel', async () => {
    const { book, done } = await oneConnection();
    const relist = unlist();
    try {
        book(1, -900, 120000);  // made first
        const other = book(3, -500, 60000);
        await engine.tick();
        await sleep(60);
        assert.equal(scheduled.getById(other.id).status, 'recording', 'one check');
    } finally { relist(); await done(); }
});

test('#582: a booking not yet due keeps its place while its channel is only just missing, not once it has been gone', async () => {
    const real = Date.now;
    for (const later of [0, 6 * 60000]) {
        const { book, done } = await oneConnection();
        const relist = unlist();
        let back = false;
        try {
            const first = book(1, 20 * 60000, 40 * 60000);  // made first, not due
            const other = book(3, -500, 30 * 60000);
            await waited();
            assert.equal(scheduled.getById(other.id).status, 'waiting', 'a list half written by a sync lacks it too');
            if (later) {
                for (let t = 50000; t <= later; t += 50000) { Date.now = () => real() + t; await waited(1); } // looked at all along
                assert.equal(scheduled.getById(other.id).status, 'recording', 'gone for minutes: it holds nobody');
            } else {
                relist(); back = true;
                await waited();
                assert.equal(scheduled.getById(other.id).status, 'waiting', 'it is back, and kept its place');
            }
            Date.now = real;
            await engine.stopAllActive(3000);
            for (const s of [first, other]) scheduled.setStatus(s.id, 'cancelled');
            await waited(1);
        } finally { Date.now = real; if (!back) relist(); await done(); }
    }
});

test('#582: a channel once missing hours ago is not counted as gone all the while since', async () => {
    const real = Date.now;
    const { book, done } = await oneConnection();
    let relist = unlist(), now = 0;
    Date.now = () => real() + now;
    try {
        const first = book(1, 3 * 3600000, 4 * 3600000);  // made first, hours away
        const early = book(3, -500, 1000);                // due, so channels are looked at
        await waited();
        relist(); relist = null;
        scheduled.setStatus(early.id, 'cancelled');
        await engine.stopAllActive(3000);
        await waited();                                   // nothing is due: nothing is looked at
        now = 3 * 3600000 - 2000;
        relist = unlist();                                // missing again, just before it starts
        const other = book(3, now - 500, 3 * 3600000 + 1800000);
        await waited();
        assert.deepEqual([scheduled.getById(other.id).status, scheduled.getById(first.id).status], ['waiting', 'scheduled']);
    } finally { Date.now = real; relist?.(); await done(); }
});

test('#582: moving a booking frees whatever waited for it', async () => {
    const { book, done } = await oneConnection();
    try {
        const first = book(2, 30 * 60000, 50 * 60000), second = book(1, -500, 60 * 60000);
        await until(() => scheduled.getById(second.id).status === 'waiting', 'it waits');
        const moved = engine.moveScheduled(first.id, { sourceId: A.id, channelItemId: 'pos_3', stableId: 's103', programStart: first.program_start, programEnd: first.program_end, channelName: 'Fox Footy' });
        assert.ok(!moved.error, moved.error);
        assert.equal(scheduled.getById(second.id).clash_winner, null);
    } finally { await done(); }
});

test('#582: how long a channel has been gone is not carried to the channel a booking is moved to', async () => {
    const { book, done } = await oneConnection();
    const relist = unlist(), real = Date.now;
    try {
        const first = book(1, 3 * 3600000, 4 * 3600000), other = book(2, -500, 3 * 3600000 + 1800000);
        for (let t = 0; t <= 6 * 60000; t += 50000) { Date.now = () => real() + t; await waited(1); }
        assert.equal(scheduled.getById(other.id).status, 'recording', 'gone for minutes');
        await engine.cancelScheduled(other.id);
        scheduled.setStatus(other.id, 'cancelled');
        assert.ok(!engine.moveScheduled(first.id, { sourceId: A.id, channelItemId: 'pos_3', stableId: 's103', programStart: first.program_start, programEnd: first.program_end, channelName: 'Fox Footy' }).error);
        d().prepare("DELETE FROM playlist_items WHERE item_id = 'pos_3'").run(); // and the new channel is missing at the next look
        const third = book(2, -500, 3 * 3600000 + 1800000);
        await waited(1);
        assert.equal(scheduled.getById(third.id).status, 'waiting');
    } finally { Date.now = real; relist(); await done(); }
});

test('#582: a booking moved away and back to a missing channel starts its time afresh', async () => {
    const { book, done } = await oneConnection();
    let relist = unlist(); const real = Date.now;
    try {
        const first = book(1, 3 * 3600000, 4 * 3600000), other = book(2, -500, 3 * 3600000 + 1800000);
        for (let t = 0; t <= 6 * 60000; t += 50000) { Date.now = () => real() + t; await waited(1); }
        assert.equal(scheduled.getById(other.id).status, 'recording', 'gone for minutes');
        await engine.cancelScheduled(other.id);
        scheduled.setStatus(other.id, 'cancelled');
        const move = (to) => assert.ok(!engine.moveScheduled(first.id, { sourceId: A.id, programStart: first.program_start, programEnd: first.program_end, ...to }).error);
        move({ channelItemId: 'pos_3', stableId: 's103', channelName: 'Fox Footy' });
        await waited(1);
        relist();
        move({ channelItemId: first.channel_item_id, stableId: first.channel_stable_id, channelName: first.channel_name });
        relist = unlist();
        const third = book(2, -500, 3 * 3600000 + 1800000);
        await waited(1);
        assert.equal(scheduled.getById(third.id).status, 'waiting');
    } finally { Date.now = real; relist(); await done(); }
});

test('#582: a fault in the look at one booking costs the others nothing', async () => {
    const promotion = load('services/providerPromotion.mts'), realWaits = promotion.bookingWaits;
    const { book, done } = await oneConnection();
    const relist = unlist();
    replaceExport(promotion, 'bookingWaits', () => { throw new Error('database is locked'); });
    try {
        book(1, 7200000, 7260000);   // the one that cannot be looked at, hours away
        const other = book(3, -500, 60000);
        await waited();
        assert.equal(scheduled.getById(other.id).status, 'recording');
    } finally { replaceExport(promotion, 'bookingWaits', realWaits); relist(); await done(); }
});

test('#582: a booking that lost to another still remembers it when both channels go', async () => {
    const { book, done } = await oneConnection();
    const first = book(2, 30 * 60000, 50 * 60000), second = book(1, -500, 60 * 60000), real = Date.now;
    let relist = null;
    try {
        await until(() => scheduled.getById(second.id).status === 'waiting', 'it waits');
        relist = unlist();
        d().prepare("DELETE FROM playlist_items WHERE item_id = 'pos_2'").run();
        await waited();
        for (let t = 50000; t <= 6 * 60000; t += 50000) { Date.now = () => real() + t; await waited(1); } // both gone for minutes: neither is waited for
        assert.equal(scheduled.getById(second.id).clash_winner, first.id);
    } finally { Date.now = real; relist?.(); await done(); }
});

test('#580: a folder is its recording\'s by its identity, not its number alone', async () => {
    const made = (title) => segments.newRecording({ scheduled_id: null, title, channel_name: 'x', channel_logo: null, source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() });
    const footage = (dir) => {
        fs.mkdirSync(path.join(dir, 'e1'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'e1', 'a000000.ts'), 'A PROGRAMME');
        const old = new Date(Date.now() - 3600e3);
        fs.utimesSync(dir, old, old);
    };
    const gone = made('deleted'), other = made('of another history');
    for (const r of [gone, other]) { footage(r.workDir); recordings.delete(r.recording.id); }
    // what a restored database holds of it: the number, but not this folder's identity
    d().prepare('DELETE FROM recording_folders WHERE identity = ?').run(fs.readFileSync(path.join(other.workDir, 'identity'), 'utf8'));
    await segments.removeOrphanWork(Date.now() + 3600e3);
    assert.equal(fs.existsSync(gone.workDir), false, 'a deleted recording\'s folder still goes');
    assert.equal(keptOf(gone.recording.id).length, 0);
    assert.equal(fs.existsSync(other.workDir), false);
    assert.equal(keptOf(other.recording.id).length, 1, 'kept for a person to look at');
});

// ---- #580: the folder a restart finds under a recording's number is of another history ----
/** A recording as a server that stopped left it, one 4 s piece in its folder; `its` marks that folder. */
function stopped({ state = 'capturing', windowMs = 60000, its = 'own' } = {}) {
    const s = due({ windowMs, startedAgoMs: 60000 });
    const { recording, workDir } = segments.newRecording({ scheduled_id: s.id, title: s.title, channel_name: s.channel_name, channel_logo: null, source_id: A.id,
        channel_item_id: 'pos_1', file_path: '', started_at: Date.now() - 60000, part: 1 });
    fs.mkdirSync(path.join(workDir, 'e1'));
    fs.writeFileSync(path.join(workDir, 'e1', 'a000000.ts'), its === 'own' ? 'ITS OWN' : 'ANOTHER PROGRAMME');
    fs.writeFileSync(path.join(workDir, 'e1', 'archive.m3u8'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:4.000000,\na000000.ts\n');
    if (its === 'none') fs.rmSync(path.join(workDir, 'identity'));
    else if (its !== 'own') fs.writeFileSync(path.join(workDir, 'identity'), its);
    recordings.setSegmentFields(recording.id, { work_dir: workDir, file_path: path.join(workDir, state === 'moving' ? 'final.mp4' : 'recording.m3u8'), segment_state: state, segment_name: s.title, segment_folder: 'x' });
    if (state === 'capturing') scheduled.setStatus(s.id, 'recording', { recording_id: recording.id });
    else scheduled.setStatus(s.id, 'completed', { recording_id: recording.id });
    return { s, id: recording.id, workDir };
}
const piece = (dir) => fs.readFileSync(path.join(dir, 'e1', 'a000000.ts'), 'utf8');

for (const its of ['of-another-database', 'none']) test(`#580: a recording cut short never goes on in another's folder (its mark: ${its})`, async () => {
    const { s, id, workDir } = stopped({ its });
    await engine._reconcileOnStartup();
    const [kept] = keptOf(id);
    assert.ok(kept, 'kept aside');
    assert.equal(piece(path.join(workRoot, kept)), 'ANOTHER PROGRAMME');
    await until(() => captures().length === 1, 'it goes on');
    assert.match(captures()[0].at(-1), new RegExp(`rec-${id}.e1.archive\\.m3u8$`), 'from the start of a folder of its own');
    assert.match(recordings.getById(id).error, /^Gaps: 1, (?:6|7)\d s in all .*the server restarted/, 'what is missing is said');
    await engine.stopAllActive(3000, { forRestart: true });
    await engine._reconcileOnStartup(); // the next start finds it its own
    assert.equal(keptOf(id).length, 1);
    assert.ok(fs.existsSync(path.join(workDir, 'e1')));
    await engine.deleteRecording(id);
    assert.equal(fs.existsSync(path.join(workRoot, kept)), true, 'deleting the recording leaves it');
    assert.equal(scheduled.getById(s.id).status === 'recording', false);
});

for (const state of ['finishing', 'moving', 'capturing']) test(`#580: nor is a recording made of another's footage (${state}, its time over)`, async () => {
    const { id } = stopped({ state, its: 'of-another-database', windowMs: -1000 });
    await engine._reconcileOnStartup();
    await drainSegmentQueue(segments, recordings);
    assert.deepEqual([recordings.getById(id).status, recordings.getById(id).segment_state], ['failed', 'failed']);
    if (state !== 'capturing') assert.match(recordings.getById(id).error, /its folder held another recording, which was kept/);
    assert.equal(piece(path.join(workRoot, keptOf(id)[0])), 'ANOTHER PROGRAMME');
});

test('#653: a start tried again keeps the length of the gap the first try found', async () => {
    const { id, workDir } = stopped();
    const lost = new Date(Date.now() - 600e3);
    fs.utimesSync(path.join(workDir, 'e1', 'archive.m3u8'), lost, lost);
    await engine._reconcileOnStartup();
    await engine._reconcileOnStartup();
    await until(() => captures().length === 1, 'it goes on');
    assert.match(recordings.getById(id).error, /^Gaps: 1, (?:59|60)\d s in all/);
});

test('#580: a folder that cannot be renamed is left alone, also when its recording is deleted', async () => {
    const { s, id, workDir } = stopped({ its: 'of-another-database' });
    const rename = fs.renameSync;
    fs.renameSync = (from, ...a) => { if (String(from) === workDir) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return rename(from, ...a); };
    try { await engine._reconcileOnStartup(); } finally { fs.renameSync = rename; }
    assert.deepEqual([recordings.getById(id).status, recordings.getById(id).work_dir, scheduled.getById(s.id).status], ['failed', null, 'failed']);
    await engine.deleteRecording(id);
    assert.equal(piece(workDir), 'ANOTHER PROGRAMME');
});

for (const [what, its, change] of [
    ['from before the marks', 'none', 'DELETE FROM recording_folders WHERE recording_id = ?'], // as 4.17.1 leaves one, also after a step back to it
    ['marked before its number was noted beside the mark', 'own', 'UPDATE recording_folders SET recording_id = NULL WHERE recording_id = ?']
]) test(`#580: a recording ${what} goes on in its folder`, async () => {
    const { id, workDir } = stopped({ its });
    d().prepare(change).run(id);
    await engine._reconcileOnStartup();
    assert.equal(keptOf(id).length, 0);
    assert.ok(fs.existsSync(path.join(workDir, 'e1', 'a000000.ts')));
    await until(() => captures().length === 1, 'it goes on');
    assert.match(captures()[0].at(-1), /e2.archive\.m3u8$/);
});

test('#580: a recording whose folder is gone goes on in a new one that is its own at the next start', async () => {
    const { id, workDir } = stopped();
    fs.rmSync(workDir, { recursive: true });
    await engine._reconcileOnStartup();
    await until(() => captures().length === 1, 'it goes on');
    await engine.stopAllActive(3000, { forRestart: true });
    await engine._reconcileOnStartup();
    assert.equal(keptOf(id).length, 0);
});

// Codex round 1 on the marks: what cannot be read or written now.
/** Run `fn` with every read of this folder's mark refused. */
async function unreadable(workDir, fn) {
    const read = fs.readFileSync;
    fs.readFileSync = (file, ...a) => { if (String(file) === path.join(workDir, 'identity')) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return read(file, ...a); };
    try { return await fn(); } finally { fs.readFileSync = read; }
}

for (const state of ['finishing', 'capturing']) test(`#580: with a mark that cannot be read a recording is not finished, nor its folder deleted (${state}, its time over)`, async () => {
    const { id, workDir } = stopped({ state, its: 'of-another-database', windowMs: -1000 });
    const real = Date.now;
    try {
        await unreadable(workDir, async () => {
            await engine._reconcileOnStartup();
            for (let i = 0; i < 5; i++) await segments.processQueue();
            assert.deepEqual([recordings.getById(id).status, recordings.getById(id).segment_state], ['recording', 'finishing']);
            assert.equal(piece(workDir), 'ANOTHER PROGRAMME');
        });
        Date.now = () => real() + 3600e3; // it can be read again when it is next looked at
        await drainSegmentQueue(segments, recordings);
    } finally { Date.now = real; }
    assert.equal(recordings.getById(id).status, 'failed');
    assert.equal(piece(path.join(workRoot, keptOf(id)[0])), 'ANOTHER PROGRAMME');
});

test('#580: with a mark that cannot be read a recording does not go on until it can', async () => {
    const { id, workDir } = stopped();
    await unreadable(workDir, async () => {
        await engine._reconcileOnStartup();
        await waited();
        assert.equal(captures().length, 0);
        assert.equal(recordings.getById(id).segment_state, 'capturing');
    });
    await until(() => captures().length === 1, 'it goes on');
    assert.match(captures()[0].at(-1), new RegExp(`rec-${id}.e2.archive\\.m3u8$`));
    assert.equal(piece(workDir), 'ITS OWN');
});

test('#580: deleting a recording whose mark cannot be read leaves the folder until it can', async () => {
    const { id, workDir } = stopped({ state: 'finishing', its: 'of-another-database' });
    await unreadable(workDir, () => engine.deleteRecording(id));
    assert.equal(recordings.getById(id), null);
    assert.equal(piece(workDir), 'ANOTHER PROGRAMME');
    assert.ok(fs.existsSync(path.join(workDir, 'e1', 'archive.m3u8')));
    await segments.removeOrphanWork(Date.now() + 3600e3);
    assert.equal(keptOf(id).length, 1);
});

test('#580: a database that refuses a write about one folder does not keep the recorder from starting', async () => {
    const bad = stopped({ state: 'finishing', its: 'of-another-database' });
    const good = stopped();
    const set = recordings.setSegmentFields;
    recordings.setSegmentFields = (id, ...a) => { if (id === bad.id) throw new Error('database or disk is full'); return set.call(recordings, id, ...a); };
    try {
        await engine._reconcileOnStartup();
        await until(() => captures().length === 1, 'the other goes on');
        assert.match(captures()[0].at(-1), new RegExp(`rec-${good.id}.e2`));
        assert.equal(piece(bad.workDir), 'ANOTHER PROGRAMME');
    } finally { recordings.setSegmentFields = set; }
    await engine._reconcileOnStartup();
    assert.equal(recordings.getById(bad.id).status, 'failed');
    assert.equal(keptOf(bad.id).length, 1);
});

for (const [what, call] of [['written', 'writeFileSync'], ['given its name', 'renameSync']]) test(`#580: a folder whose mark could not be ${what} stays its recording's, and is marked with the next part`, async () => {
    const real = fs[call];
    let made;
    fs[call] = (file, ...a) => {
        if (/identity(\.new)?$/.test(String(file))) { if (call === 'writeFileSync') real(file, ''); throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); }
        return real(file, ...a);
    };
    try { made = stopped(); } finally { fs[call] = real; }
    assert.equal(fs.existsSync(path.join(made.workDir, 'identity')), false);
    await engine._reconcileOnStartup();
    assert.equal(keptOf(made.id).length, 0);
    await until(() => captures().length === 1, 'it goes on');
    assert.match(captures()[0].at(-1), /e2.archive\.m3u8$/);
    assert.equal(piece(made.workDir), 'ITS OWN');
    assert.equal(recordings.ownsFolder(made.id, fs.readFileSync(path.join(made.workDir, 'identity'), 'utf8')), true);
    assert.equal(recordings.ownsFolder(made.id, null), false, 'noted');
});

for (const [when, ago] of [['before', 3 * 3600e3], ['after', -10 * 3600e3]]) test(`#580: a folder and a recording from before the marks: pieces written ${when} it ran are another's`, async () => {
    const { id, workDir } = stopped({ state: 'finishing', its: 'none' });
    d().prepare('DELETE FROM recording_folders WHERE recording_id = ?').run(id);
    recordings.setSegmentFields(id, { ended_at: Date.now() });
    const at = new Date(Date.now() - ago);
    fs.utimesSync(path.join(workDir, 'e1', 'a000000.ts'), at, at);
    await engine._reconcileOnStartup();
    assert.equal(recordings.getById(id).status, 'failed');
    assert.equal(piece(path.join(workRoot, keptOf(id)[0])), 'ANOTHER PROGRAMME');
});

// ---- #570: an older backup was restored: recordings-work holds what this database does not know ----
function strangersFolder(id) {
    const dir = path.join(workRoot, `rec-${id}`, 'e1');
    fs.mkdirSync(dir, { recursive: true });
    let list = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n';
    for (const n of [0, 1, 2]) { fs.writeFileSync(path.join(dir, `a00000${n}.ts`), 'ANOTHER PROGRAMME'); list += `#EXTINF:4.000000,\na00000${n}.ts\n`; }
    fs.writeFileSync(path.join(dir, 'archive.m3u8'), list);
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.dirname(dir), old, old);
}
/** As this database marks a folder it makes (#580). */
function mark(id) {
    recordings.noteFolder(`own-${id}`);
    fs.writeFileSync(path.join(workRoot, `rec-${id}`, 'identity'), `own-${id}`);
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.join(workRoot, `rec-${id}`), old, old);
}
const keptOf = (id) => fs.readdirSync(workRoot).filter(n => n.startsWith(`kept-rec-${id}-`));

test('#570: pieces of a recording newer than the restored backup are kept aside; a deleted recording\'s still go', async () => {
    const last = recordings.lastId();
    assert.ok(last > 0);
    const deleted = recordings.create({ scheduled_id: null, title: 'x', channel_name: 'x', channel_logo: null, source_id: A.id, channel_item_id: 'pos_1', file_path: '', started_at: Date.now() }).id;
    d().prepare('DELETE FROM recordings WHERE id = ?').run(deleted);
    strangersFolder(deleted);
    mark(deleted);
    strangersFolder(deleted + 40);
    assert.equal(await segments.removeOrphanWork(Date.now()), 1);
    assert.equal(fs.existsSync(path.join(workRoot, `rec-${deleted}`)), false);
    assert.equal(keptOf(deleted).length, 0);
    const [kept] = keptOf(deleted + 40);
    assert.ok(fs.existsSync(path.join(workRoot, kept, 'e1', 'a000002.ts')));
    assert.equal(await segments.removeOrphanWork(Date.now() + 3600e3), 0, 'and stays');
    assert.ok(fs.existsSync(path.join(workRoot, kept)));
});

test('#570: a new recording given the same number never gets another recording\'s pieces', async () => {
    const id = recordings.lastId() + 1;
    strangersFolder(id);
    const s = due();
    await until(() => captures().length === 1, 'a capture');
    const row = rowsOf(s.id)[0];
    assert.equal(row.id, id);
    assert.equal(keptOf(id).length, 1);
    assert.deepEqual(fs.readdirSync(row.work_dir).filter(n => /^e\d+$/.test(n)), ['e1']);
    const first = path.join(row.work_dir, 'e1', 'a000000.ts');
    await until(() => fs.existsSync(first), 'its first piece'); // the fake ffmpeg logs its start before it writes one
    assert.notEqual(fs.readFileSync(first, 'utf8'), 'ANOTHER PROGRAMME');
});

test('#570: a folder that cannot be renamed is passed over, and never deleted', async () => {
    const id = recordings.lastId() + 1;
    strangersFolder(id);
    const real = fs.renameSync;
    let s;
    fs.renameSync = (from, to) => { if (String(to).includes(`kept-rec-${id}-`)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return real(from, to); };
    try {
        s = due();
        await until(() => captures().length === 1, 'a capture');
        assert.equal(rowsOf(s.id)[0].id, id + 1);
        assert.equal(rowsOf(s.id).length, 1);
        await segments.removeOrphanWork(Date.now() + 3600e3);
        assert.ok(fs.existsSync(path.join(workRoot, `rec-${id}`, 'e1', 'a000002.ts')));
    } finally { fs.renameSync = real; }
    await segments.removeOrphanWork(Date.now() + 3600e3);
    assert.equal(keptOf(id).length, 1, 'renamed once it can be');
});

// ---- #577: faults the tests did not notice, each made on purpose in the December 2026 audit ------
test('#577: the engine starts with a timer of 15 s, and that timer is what starts a due recording', async () => {
    const s = due();
    const every15s = timersAtStart.filter(t => t.ms === 15000);
    assert.equal(every15s.length, 1);
    for (let i = 0; i < 100 && !captures().length; i++) { await every15s[0].fn(); await sleep(30); }
    assert.equal(captures().length, 1);
    assert.equal(scheduled.getById(s.id).status, 'recording');
});

test('#577: the recordings folder is looked at again every 15 minutes', async () => {
    const every15min = timersAtStart.filter(t => t.ms === 15 * 60 * 1000);
    assert.equal(every15min.length, 1);
    const health = load('services/recordingFolderHealth.mts');
    fs.rmSync(share, { recursive: true, force: true });
    fs.writeFileSync(share, 'not a folder');
    try {
        every15min[0].fn();
        for (let i = 0; i < 200 && health.get().ok; i++) await sleep(10);
        assert.equal(health.get().ok, false, 'a folder that broke since is noticed');
    } finally { fs.unlinkSync(share); }
});

test('#577: ad detection never starts while a recording is captured, and does once it is over', async () => {
    const adDetect = load('services/adDetect.mts');
    const real = { isAvailable: adDetect.isAvailable, detect: adDetect.detect };
    const ran = [];
    replaceExport(adDetect, 'isAvailable', async () => true);
    replaceExport(adDetect, 'detect', async (file) => { ran.push(file); return { ok: true, breaks: [], elapsedSec: 0 }; });
    try {
        const done = recordings.create({ scheduled_id: null, title: 'Done', channel_name: 'x', channel_logo: null, source_id: A.id, channel_item_id: 'pos_1', file_path: '/x.mp4', started_at: 1 });
        recordings.finish(done.id, { status: 'completed', ended_at: 2, file_size_bytes: 1, duration_sec: 1, error: null });
        recordings.setAdDetectStatus(done.id, 'pending');
        const s = due();
        await until(() => captures().length === 1, 'a capture');
        const post = load('services/recordingPost.mts');
        await post.askForBreaks(done.id);
        assert.deepEqual(ran, []);
        await engine.cancelScheduled(s.id);
        await until(() => rowsOf(s.id)[0].status === 'completed', 'the capture is over');
        for (let i = 0; i < 50 && !ran.includes('/x.mp4'); i++) { await engine.processAdDetectionQueue(); await sleep(10); }
        assert.ok(ran.includes('/x.mp4'));
        d().prepare('DELETE FROM recordings WHERE id = ?').run(done.id);
    } finally { for (const k of Object.keys(real)) replaceExport(adDetect, k, real[k]); }
});

test('#577: an MP4 more than 5% shorter than its source is refused', async () => {
    const media = load('services/recordingMedia.mts');
    const real = { ...engine._nativeTools };
    let made = 0;
    Object.assign(engine._nativeTools, { duration: async (f) => (f === 'source' ? 1000 : made), codecs: async () => ({ video: 'h264', audio: 'aac' }), audioErrors: async () => 0 });
    try {
        made = 940;
        assert.match((await media.checkPrepared('source', 'made')).reason, /is short/);
        made = 960;
        assert.equal((await media.checkPrepared('source', 'made')).ok, true);
    } finally { Object.assign(engine._nativeTools, real); }
});

test('#577: an ffmpeg job whose file stops growing is killed, not only noted', async () => {
    const media = load('services/recordingMedia.mts');
    const pidFile = path.join(sandbox, 'stuck.pid');
    media.setToolPaths({ ffmpegPath: process.execPath });
    let pid = null;
    try {
        const job = media.runFfmpegCollectingTail(['-e', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`],
            { watchFile: path.join(sandbox, 'never-grows'), stallMs: 1500, sizeOf: async () => 0 });
        const result = await Promise.race([job, sleep(8000).then(() => null)]);
        pid = Number(fs.readFileSync(pidFile, 'utf8'));
        assert.ok(result, 'the job ended');
        assert.throws(() => process.kill(pid, 0), /ESRCH/);
        pid = null;
    } finally {
        if (pid) process.kill(pid, 'SIGKILL');
        media.setToolPaths({ ffmpegPath: FFMPEG });
    }
});

test('#577: the limits the server ships with (other tests set their own)', () => {
    assert.equal(TUNING.stallMs, 30 * 1000, 'a capture that writes nothing is noticed after 30 s');
    assert.equal(load('services/recordingMedia.mts').limits.probeMs, 30 * 1000, 'a probe that hangs is given up after 30 s');
});
