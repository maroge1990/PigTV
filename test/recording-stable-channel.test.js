const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A real database in a sandbox: the schedule resolution is the thing under test,
// and it is a query.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-recstable-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.chdir(sandbox);
const sqlite = require(path.join(sandbox, 'server/db/sqlite'));
// resolveStreamUrl reads the source to decide Xtream vs M3U, so the sandbox needs
// one, with id 2 (the rows below name it). M3U is the case that has positions to lose.
{
    const { sources } = require(path.join(sandbox, 'server/db'));
    sources.create({ name: 'Placeholder', type: 'm3u', url: 'http://provider.invalid/0.m3u' }); // id 1 (a write is synchronous)
    sources.create({ name: 'Test M3U', type: 'm3u', url: 'http://provider.invalid/list.m3u' }); // id 2
    sources.delete(1);
}
const recordingsDb = require(path.join(sandbox, 'server/db/recordingsDb.mts'));

after(() => {
    process.chdir(os.tmpdir());
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

const URL_505 = 'http://pro.speed8k.top/live/u/p/441360.ts';
const URL_SHOP = 'http://pro.speed8k.top/live/u/p/999999.ts';

function channel(pos, name, url, stableId, order) {
    sqlite.getDb().prepare(`
        INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, stream_url, data, sort_order, stable_id)
        VALUES (?, 2, ?, 'live', ?, 'Sport', NULL, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data, stable_id = excluded.stable_id
    `).run(`2:${pos}`, pos, name, JSON.stringify({ url }), order, stableId);
}

const schedule = (channelItemId, stable) => recordingsDb.scheduled.create({
    title: 'The Match', description: null, source_id: 2,
    channel_item_id: channelItemId, channel_stable_id: stable,
    channel_name: 'Fox Sports 505', channel_logo: null,
    program_start: Date.now() + 3600000, program_end: Date.now() + 7200000,
    pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now()
});

test('a schedule records which channel it is for, not only where it sat', () => {
    channel('pos_1187', 'Fox Sports 505', URL_505, 's441360', 1187);
    const row = schedule('pos_1187', 's441360');
    assert.equal(row.channel_stable_id, 's441360');
    assert.equal(row.channel_item_id, 'pos_1187');
});

test('after a reorder the schedule still resolves to the right stream', async () => {
    // The 21 Sept reorder, in the window between scheduling and recording. Before
    // this, the schedule would have resolved by position and recorded whatever had
    // moved into it - the worst form of this bug, because the evidence is a file
    // full of the wrong programme.
    channel('pos_1185', 'Fox Sports 505', URL_505, 's441360', 1185);
    channel('pos_1187', 'Shopping Channel', URL_SHOP, 's999999', 1187);

    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts'));
    const bySchedule = await engine.resolveStreamUrl(2, 'pos_1187', 's441360');
    assert.equal(bySchedule, URL_505, 'the identity wins over the stale position');

    const byPositionOnly = await engine.resolveStreamUrl(2, 'pos_1187', null);
    assert.equal(byPositionOnly, URL_SHOP,
        'and without an identity it still resolves by position - which is the old, wrong answer');
});

test('a channel listed in several categories resolves to the same row every time', async () => {
    channel('pos_28282', 'Fox Sports 505', URL_505, 's441360', 28282);
    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts'));
    const first = await engine.resolveStreamUrl(2, 'pos_1185', 's441360');
    const again = await engine.resolveStreamUrl(2, 'pos_28282', 's441360');
    assert.equal(first, URL_505);
    assert.equal(again, first, 'both listings give one stream, deterministically');
});

test('DVR-2: a channel whose identity has gone is never recorded from whatever now sits at its old position', async () => {
    // The schedule was for s777777 at pos_2000; the provider dropped it and pos_2000 now carries another channel.
    channel('pos_2000', 'Shopping Channel', URL_SHOP, 's999999', 2000);
    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts'));
    await assert.rejects(engine.resolveStreamUrl(2, 'pos_2000', 's777777'), /not found/);
    await assert.rejects(engine.resolveStreamUrl(2, 'm3u_2_pos_2000', 's777777'), /not found/, 'in the composite spelling too');
});

test('a schedule made before identities existed still resolves, the old way', async () => {
    const db = sqlite.getDb();
    db.prepare(`
        INSERT INTO scheduled_recordings (title, source_id, channel_item_id, program_start, program_end,
                                          pre_buffer_min, post_buffer_min, status, created_at)
        VALUES ('Old One', 2, 'pos_1185', ?, ?, 0, 0, 'scheduled', ?)
    `).run(Date.now() + 3600000, Date.now() + 7200000, Date.now());

    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts'));
    const row = db.prepare("SELECT * FROM scheduled_recordings WHERE title = 'Old One'").get();
    assert.equal(await engine.resolveStreamUrl(2, row.channel_item_id, row.channel_stable_id || null), URL_505);
});

test('pending schedules are backfilled at startup; finished ones are left alone', () => {
    const db = sqlite.getDb();
    db.prepare(`
        INSERT INTO scheduled_recordings (title, source_id, channel_item_id, program_start, program_end,
                                          pre_buffer_min, post_buffer_min, status, created_at)
        VALUES ('Done Already', 2, 'pos_1185', 1, 2, 0, 0, 'completed', 1)
    `).run();
    // Re-run the schema step, which is what a restart does.
    recordingsDb.__resetInitForTests();
    recordingsDb.initSchema();

    const pending = db.prepare("SELECT channel_stable_id FROM scheduled_recordings WHERE title = 'Old One'").get();
    const finished = db.prepare("SELECT channel_stable_id FROM scheduled_recordings WHERE title = 'Done Already'").get();
    assert.equal(pending.channel_stable_id, 's441360', 'a pending schedule gets an identity');
    assert.equal(finished.channel_stable_id, null,
        'a finished one does not - rewriting it would be dishonest about what was recorded');
});

// #377: "already booked" went by list position alone, so once the provider reordered its list a request for the channel
// now at A's old position was answered with A's booking (nothing made), and A, asked for again, was booked twice.
test('#377: after a reorder a booking is found by its channel, never by the position it was booked at', async () => {
    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts'));
    const start = Math.ceil(Date.now() / 3600000) * 3600000 + 24 * 3600000;
    const book = (channelItemId, channelName) => engine.scheduleFromProgram({ sourceId: 2, channelItemId, channelName,
        title: `News on ${channelName}`, programStart: start, programEnd: start + 3600000 });
    channel('pos_3001', 'Alpha', URL_505, 'sAlpha', 3001);
    channel('pos_3002', 'Beta', URL_SHOP, 'sBeta', 3002);
    const alpha = await book('pos_3001', 'Alpha');
    // the provider swaps the two
    channel('pos_3001', 'Beta', URL_SHOP, 'sBeta', 3001);
    channel('pos_3002', 'Alpha', URL_505, 'sAlpha', 3002);
    const beta = await book('pos_3001', 'Beta');
    assert.notEqual(beta.id, alpha.id, 'Beta is booked, not answered with Alpha\'s booking');
    assert.equal(beta.channel_stable_id, 'sBeta');
    const again = await book('pos_3002', 'Alpha');
    assert.equal(again.id, alpha.id, 'Alpha at its new position is the booking it has');
    assert.equal(again.reused, true);
    // moving a third booking onto either channel sees the booking that is really there
    channel('pos_3003', 'Gamma', URL_SHOP, 'sGamma', 3003);
    const gamma = await book('pos_3003', 'Gamma');
    const moved = await engine.moveScheduled(gamma.id, { sourceId: 2, channelItemId: 'pos_3002', channelName: 'Alpha', programStart: start, programEnd: start + 3600000 });
    assert.equal(moved.status, 409);
    assert.match(moved.error, /already set to record on Alpha/);
});

test('#377: a booking made before identities existed is still found at its position', async () => {
    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts'));
    channel('pos_3010', 'Delta', URL_505, 'sDelta', 3010);
    const old = schedule('pos_3010', null);
    const found = await engine.scheduleFromProgram({ sourceId: 2, channelItemId: 'pos_3010', channelName: 'Delta', title: 'The Match',
        programStart: old.program_start, programEnd: old.program_end });
    assert.equal(found.id, old.id);
});

test('Record from a page older than the last reorder records the channel it showed, or nothing', async () => {
    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts')), rules = require(path.join(sandbox, 'server/services/recordingRules.mts'));
    channel('pos_2001', 'Now Something Else', URL_SHOP, 's880002', 2001); // where the page still lists Fox Sports 880
    channel('pos_2002', 'Fox Sports 880', URL_505, 's880001', 2002);
    const start = Date.now() + 50 * 3600000;
    const ask = (over) => engine.scheduleFromProgram({ sourceId: 2, channelItemId: 'pos_2001', channelName: 'Fox Sports 880', title: 'Final', programStart: start, programEnd: start + 3600000, ...over });
    const row = await ask({ listedAs: 's880001' });
    assert.deepEqual([row.channel_item_id, row.channel_stable_id], ['pos_2002', 's880001']);
    assert.equal((await ask({ listedAs: 's880001' })).id, row.id, 'asked again: the same one');
    const before = recordingsDb.scheduled.getAll ? recordingsDb.scheduled.getAll().length : null;
    await assert.rejects(ask({ listedAs: 's880009' }), (e) => e.status === 409 && e.code === 'channel_gone' && /Fox Sports 880 is no longer in the channel list/.test(e.message));
    if (before !== null) assert.equal(recordingsDb.scheduled.getAll().length, before, 'nothing made');
    assert.equal((await ask({ programStart: start + 7200000, programEnd: start + 9000000 })).channel_stable_id, 's880002', 'no identity sent: the position, as before');
    const series = (over) => rules.create({ kind: 'series', match: 'Final', sourceId: 2, channelId: 'pos_2001', ...over }, 1);
    assert.equal(series({ stableId: 's880001' }).rule.channelId, 'pos_2002');
    assert.equal(series({ stableId: 's880009' }).error, 'that channel is not in the playlist');
    assert.equal(series({ stableId: 7 }).error, 'stableId must be a channel id');
});

test('#480: one stream listed under two guide ids: a booking keeps the listing it was made on', async () => {
    const engine = require(path.join(sandbox, 'server/services/recordingEngine.mts')), guideEnd = require(path.join(sandbox, 'server/services/recordingGuideEnd.mts'));
    const db = sqlite.getDb();
    const list = (pos, tvg, order) => { channel(pos, 'Twice', URL_505, 'sTwice', order); db.prepare('UPDATE playlist_items SET tvg_id = ? WHERE id = ?').run(tvg, `2:${pos}`); };
    list('pos_4001', 'twice.one', 4001); list('pos_4002', 'twice.two', 4002);
    let start = Date.now() + 100 * 3600000;
    const ask = (over) => engine.scheduleFromProgram({ sourceId: 2, channelName: 'Twice', title: 'Football', programStart: start += 7200000, programEnd: start + 3600000, ...over });
    const made = async (over) => { const r = await ask(over); return [r.channel_item_id, r.guide_id]; };
    assert.deepEqual(await made({ channelItemId: 'pos_4002', listedAs: 'sTwice', guideId: 'twice.two' }), ['pos_4002', 'twice.two']);
    const row = recordingsDb.scheduled.listUpcoming().find((r) => r.program_start === start);
    assert.deepEqual(await made({ channelItemId: 'pos_4001', listedAs: 'sTwice', guideId: 'twice.two' }), ['pos_4002', 'twice.two'], 'a page from before the two swapped places');
    assert.deepEqual(await made({ channelItemId: 'pos_4002', listedAs: 'sTwice' }), ['pos_4002', 'twice.two'], 'no guide id sent: the listing at that position');
    assert.deepEqual(await made({ channelItemId: 'pos_4002' }), ['pos_4002', 'twice.two'], 'nor an identity (the app)');
    assert.deepEqual(await made({ channelItemId: 'pos_99', listedAs: 'sTwice' }), ['pos_4001', null], 'nothing says which: not known');
    assert.deepEqual(await made({ channelItemId: 'pos_4001', listedAs: 'sTwice', guideId: 'twice.old' }), ['pos_4001', 'twice.old'], 'a guide id since gone is kept, never another');
    const other = await ask({ channelItemId: 'pos_4001', guideId: 'twice.one' });
    const at = start + 7200000;
    const moved = engine.moveScheduled(other.id, { sourceId: 2, channelItemId: 'pos_4002', stableId: 'sTwice', programStart: at, programEnd: at + 3600000 });
    assert.equal(moved.row.guide_id, 'twice.two', 'moved to the other listing');

    // its end follows that listing's programme, not the first listing's
    assert.equal(row.guide_id, 'twice.two');
    const airing = db.prepare('INSERT INTO epg_programs (channel_id, title, start_time, end_time, source_id) VALUES (?, ?, ?, ?, 2)');
    airing.run('twice.one', 'Football', row.program_start, row.program_end + 5400000);
    airing.run('twice.two', 'Football', row.program_start, row.program_end + 600000);
    assert.equal(guideEnd.apply().find((c) => c.id === row.id).to, row.program_end + 600000);
});
