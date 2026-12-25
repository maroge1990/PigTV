const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// D-93 (Mark, 22 Dec 2026): how many recordings run at once is worked out, not set: the enabled providers' connections
// added up, one kept for watching, never below one. A channel records only on its own provider or a backup it is linked
// to, two recordings of one channel share a connection, and a recording is never put on a connection another one holds.
// The real engine's list, the coordinator and the route over a sandboxed database; nothing is captured.
const sandbox = serverSandbox('slots');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
const clash = load('services/recordingClash.mts');
const coordinator = load('services/streamCoordinator.mts');
const accounts = load('services/providerAccounts.mts');
const ingest = load('services/ingest.mts');
const routing = load('services/providerRouting.mts');
const route = load('services/recordingRoute.mts');
const schedules = load('services/recordingSchedules.mts');
const transcodeSession = load('services/transcodeSession.mts');
const real = { liveFor: ingest.liveFor, openId: ingest.openId };
const { scheduled } = load('db/recordingsDb.mts');

const HOUR = 3600000;
let A, B, C, running = [];
const connections = (id, n, expires = null) => sqlite.getDb().prepare(`INSERT INTO provider_accounts (source_id, max_connections, exp_date, ok) VALUES (?, ?, ?, 1)
    ON CONFLICT(source_id) DO UPDATE SET max_connections = excluded.max_connections, exp_date = excluded.exp_date`).run(id, n, expires);
before(async () => {
    const login = (host, username) => ({ type: 'xtream', url: `http://${host}.invalid`, username, password: 'x' });
    A = await db.sources.create({ name: 'Main', ...login('main', 'a') });
    B = await db.sources.create({ name: 'Second', role: 'backup', priority: 1, ...login('second', 'b') });
    C = await db.sources.create({ name: 'Third', role: 'backup', priority: 2, ...login('third', 'c') });
    accounts.getAccount(A.id); // its table
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', 0, ?, ?)`);
    const link = d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
                            VALUES (?, ?, ?, ?, 'exact', ?, 1, 100, 1)`);
    // 1 and 2 are on the main provider alone; 11 is on Second too, 12 on Second and Third; 13's link waits for a review
    for (const [i, on] of [[1, []], [2, []], [11, [B]], [12, [B, C]], [13, []]]) {
        item.run(`${A.id}:${i}`, A.id, String(i), `Channel ${i}`, i, `s${i}`);
        for (const p of on) link.run(A.id, `s${i}`, p.id, `9${i}`, 'auto');
    }
    link.run(A.id, 's13', B.id, '913', 'pending');
    scheduled.setStatus(book(1).id, 'cancelled'); // the first booking makes the recordings tables
});
afterEach(async () => {
    replaceExport(ingest, 'liveFor', real.liveFor);
    replaceExport(ingest, 'openId', real.openId);
    for (const v of transcodeSession.getAllSessions()) await transcodeSession.removeSession(v.id);
    routing.reset();
    running = [];
    for (const s of scheduled.listUpcoming()) scheduled.setStatus(s.id, 'cancelled');
    sqlite.getDb().prepare('DELETE FROM provider_accounts').run();
    for (const s of [A, B, C]) await db.sources.update(s.id, { enabled: true });
    coordinator.setRecordingsSource(engine.listActive);
    coordinator._leases.clear();
    coordinator._prompts.clear();
});
after(() => { try { sqlite.getDb().close(); } catch { /* closed */ } removeSandbox(sandbox); });

const slots = async () => clash.recordingSlots(await db.settings.get());
/** Somebody watching on this provider now. */
async function viewer(on) {
    const v = await transcodeSession.createSession(`http://${on.id}.invalid/live/7.ts`, { owner: `device:${on.id}`, live: true, providerId: on.id });
    v.lastAccess = Date.now();
}
/** Somebody watches this channel on this provider: its shared connection is open. */
function watching(on) {
    const pool = coordinator.poolOf(on.id);
    replaceExport(ingest, 'liveFor', (p) => (p === pool ? { id: 5 } : null));
    replaceExport(ingest, 'openId', () => 5);
}
const choose = async (s) => { const c = await engine._chooseProvider(scheduled.getById(s.id), await db.settings.get()); return { ...c, on: c.route.candidates[c.index].providerId }; };
let made = 0;
function book(channel, { startIn = HOUR, lasts = HOUR, status = null, on = null } = {}) {
    const now = Date.now();
    const s = scheduled.create({ title: `Channel ${channel}`, description: null, source_id: A.id, channel_item_id: String(channel), channel_stable_id: `s${channel}`,
        channel_name: `Channel ${channel}`, channel_logo: null, program_start: now + startIn, program_end: now + startIn + lasts,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now + made++ });
    if (status) scheduled.setStatus(s.id, status);
    if (on) { running.push({ ...s, providerId: on.id }); coordinator.setRecordingsSource(() => running); }
    return s;
}
const holds = async () => new Map(schedules.holds(scheduled.listUpcoming(), await db.settings.get()));
const listed = async () => new Map(engine.listScheduled({ settings: await db.settings.get() }).map(r => [r.id, r]));

test('the connections of the enabled providers added up, one kept for watching, never below one', async () => {
    assert.equal(await slots(), 2, 'three providers of one connection each: two at once');
    connections(B.id, 3);
    assert.equal(await slots(), 4);
    await db.sources.update(C.id, { enabled: false });
    assert.equal(await slots(), 3, 'a provider switched off gives nothing');
    connections(B.id, 1);
    assert.equal(await slots(), 1);
    await db.sources.update(B.id, { enabled: false });
    assert.equal(await slots(), 1, 'one connection in all: a recording still runs');
});

test('an expired provider gives nothing', async () => {
    connections(C.id, 5, Date.now() - HOUR);
    assert.equal(await slots(), 1);
});

test('two sources that are one account count once', async () => {
    const same = await db.sources.create({ name: 'Second again', role: 'backup', priority: 3, type: 'xtream', url: 'http://second.invalid', username: 'b', password: 'x' });
    try { assert.equal(await slots(), 2); } finally { await db.sources.delete(same.id); }
});

test('a saved limit from before counts for nothing', async () => {
    sqlite.getDb().prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run('maxConcurrentRecordings', '7');
    await db.settings.update({ maxConcurrentRecordings: 9 });
    assert.equal('maxConcurrentRecordings' in await db.settings.get(), false);
    assert.equal(await slots(), 2);
});

test('two channels at once fit when a linked backup can take one; a third waits, as one connection is kept for watching', async () => {
    const one = book(1), two = book(12);
    let list = await listed();
    for (const s of [one, two]) assert.equal(list.get(s.id).conflictsWith, undefined, s.title);
    const third = book(11);
    list = await listed();
    assert.deepEqual(list.get(third.id).beatenBy, [one.id, two.id]);
});

test('two channels only the main provider has clash, whatever room the backups have; a link still to be reviewed is no way out', async () => {
    const one = book(1), two = book(2);
    const list = await listed();
    assert.deepEqual(list.get(two.id).beatenBy, [one.id]);
    assert.deepEqual(list.get(two.id).conflictsWith, [one.id]);
    assert.equal(list.get(one.id).beatenBy, undefined);
    scheduled.setStatus(two.id, 'cancelled');
    const unsure = book(13);
    assert.deepEqual((await listed()).get(unsure.id).beatenBy, [one.id]);
});

test('two recordings of one channel share a connection: a third on another channel still fits', async () => {
    const all = [book(1), book(1), book(11)];
    const list = await listed();
    for (const s of all) assert.equal(list.get(s.id).conflictsWith, undefined, s.title);
});

test('three channels are put where each can go: one moves over for another', async () => {
    connections(A.id, 1); connections(B.id, 1); connections(C.id, 2); // four, so three at once
    const all = [book(11), book(12), book(1)]; // 11 must leave the main provider to 1, and 12 Second to 11
    const list = await listed();
    for (const s of all) assert.equal(list.get(s.id).conflictsWith, undefined, s.title);
});

test('a recording starts where it leaves room for one booked on the main provider alone', async () => {
    const only = book(1, { startIn: 60000 });
    const now = book(11, { startIn: -1000 });
    const settings = await db.settings.get();
    const choice = await engine._chooseProvider(scheduled.getById(now.id), settings);
    assert.equal(choice.route.candidates[choice.index].providerId, B.id, 'the backup, though the main provider is free');
    assert.equal(choice.verdict.allowed, true);
    coordinator.releaseLease(choice.verdict.lease);
    // with nobody else booked, the main provider first, as always
    scheduled.setStatus(only.id, 'cancelled');
    const alone = await engine._chooseProvider(scheduled.getById(now.id), settings);
    assert.equal(alone.route.candidates[alone.index].providerId, A.id);
});

test('a recording never takes a connection another recording holds: it waits, and no viewer is asked for nothing', async () => {
    running = [];
    book(11, { startIn: -1000, status: 'recording', on: A }); // went to the main provider meanwhile
    const s = book(1, { startIn: -1000 });
    const settings = await db.settings.get();
    assert.deepEqual((await listed()).get(s.id).conflictsWith?.length, 1, 'said in the list');
    const choice = await engine._chooseProvider(scheduled.getById(s.id), settings);
    assert.equal(choice.verdict.allowed, false);
    assert.equal(choice.verdict.reason, 'Waiting: another recording is using the provider\'s connection');
    assert.equal(coordinator._prompts.has(s.id), false);
    assert.equal(coordinator._leases.size, 0, 'and holds nothing');
    running = [];
});

// Review round 1, H1: the recording booked first can go only on the main provider and starts later; the one booked second is due now.
test('a recording does not join somebody watching its channel where that would cost a booking made first: it goes elsewhere', async () => {
    const first = book(1, { startIn: 60000 });
    const now = book(11, { startIn: -1000 });
    watching(A);
    let c = await choose(now);
    assert.equal(c.on, B.id);
    assert.equal(c.joinId, undefined, 'a connection of its own');
    coordinator.releaseLease(c.verdict.lease);
    watching(B);
    c = await choose(now);
    assert.equal(c.on, B.id);
    assert.equal(c.joinId, 5, 'joined where it costs nobody');
    scheduled.setStatus(first.id, 'cancelled');
    watching(A);
    c = await choose(now);
    assert.equal(c.on, A.id);
    assert.equal(c.joinId, 5, 'and with nobody else booked, as always');
});

test('with a viewer on the only other provider, that viewer is asked: the main provider is left to the booking made first', async () => {
    book(1, { startIn: 60000 });
    const now = book(11, { startIn: -1000 });
    await viewer(B);
    const c = await choose(now);
    assert.equal(c.verdict.allowed, false);
    assert.equal(c.on, B.id);
    assert.equal(coordinator._prompts.get(now.id)?.providerId, B.id);
    assert.equal(coordinator._leases.size, 0);
});

test('with the only other provider held back, it waits and says for which; once that one is back it records there', async () => {
    const first = book(1, { startIn: 60000 });
    const now = book(11, { startIn: -1000 });
    const { candidates } = await route.routeFor(scheduled.getById(now.id));
    routing.quarantine(B.id, candidates.find(c => c.providerId === B.id).channelKey);
    let c = await choose(now);
    assert.equal(c.verdict.allowed, false);
    assert.equal(c.beatenBy?.id, first.id);
    assert.equal(coordinator._leases.size, 0);
    await engine.tick();
    assert.equal(scheduled.getById(now.id).status, 'waiting');
    assert.equal(scheduled.getById(now.id).error, 'Clashes with “Channel 1”, which was scheduled first.');
    assert.equal(scheduled.getById(now.id).clash_winner, null, 'not for good');
    routing.reset();
    c = await choose(now);
    assert.equal(c.on, B.id);
    assert.equal(c.verdict.allowed, true);
});

test('one that waits only to spare a booking made first says so in the list, and can be recorded instead (#575)', async () => {
    const first = book(1, { startIn: 60000 }), now = book(11, { startIn: -1000 });
    const { candidates } = await route.routeFor(scheduled.getById(now.id));
    routing.quarantine(B.id, candidates.find(c => c.providerId === B.id).channelKey);
    await engine.tick();
    let list = await listed();
    assert.deepEqual([list.get(now.id).beatenBy, list.get(now.id).conflictsWith, list.get(first.id).conflictsWith], [[first.id], [first.id], [now.id]]);
    assert.equal(list.get(first.id).beatenBy, undefined);
    assert.equal(scheduled.getById(now.id).clash_winner, null, 'not for good');
    // no longer said once it waits for something else, or the other is gone
    scheduled.setStatus(now.id, 'waiting', { error: 'Waiting: another' });
    assert.equal((await listed()).get(now.id).beatenBy, undefined);
    await engine.tick();
    assert.deepEqual((await listed()).get(now.id).beatenBy, [first.id]);
    assert.deepEqual(engine.chooseScheduled(now.id, { expectBeatenBy: [] }), { changed: true, beatenBy: [first.id] });
    assert.equal(engine.chooseScheduled(now.id, { expectBeatenBy: [first.id] }).status, 'scheduled');
    list = await listed();
    assert.deepEqual([list.get(now.id).beatenBy, list.get(first.id).conflictsWith], [undefined, undefined]);
    const c = await choose(now);
    coordinator.releaseLease(c.verdict.lease);
    assert.deepEqual([c.on, c.verdict.allowed], [A.id, true]);
});

test('the booking named is the one lost on the provider it would really take, worked out again at the choice', async () => {
    const d = sqlite.getDb();
    connections(C.id, 3); // room for all there, but it is held back
    // 21 is on Second alone: another booking needs each of the other two
    d.prepare(`INSERT OR IGNORE INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id) VALUES (?, ?, '21', 'live', 'Channel 21', 'Sport', 0, 21, 's21')`).run(`${B.id}:21`, B.id);
    const onMain = book(1, { startIn: 60000 }), onSecond = book(21, { startIn: 60000 }), now = book(12, { startIn: -1000 });
    d.prepare('UPDATE scheduled_recordings SET source_id = ? WHERE id = ?').run(B.id, onSecond.id);
    const { candidates } = await route.routeFor(scheduled.getById(now.id));
    routing.quarantine(C.id, candidates.find(c => c.providerId === C.id).channelKey);
    const forget = () => d.prepare("DELETE FROM meta WHERE key = 'wrong_sound'").run();
    try {
        await engine.tick();
        assert.deepEqual((await listed()).get(now.id).beatenBy, [onMain.id]);
        // since then its copy on Main was found to have wrong sound: it would take Second
        route.noteWrongSound(candidates.find(c => c.providerId === A.id));
        assert.deepEqual(await engine.chooseChecked(now.id, [onMain.id]), { changed: true, beatenBy: [onSecond.id] });
        assert.deepEqual((await listed()).get(now.id).beatenBy, [onSecond.id]);
        await engine.tick();
        assert.deepEqual((await listed()).get(now.id).beatenBy, [onSecond.id], 'and at the next look');
        assert.equal((await engine.chooseChecked(now.id, [onSecond.id])).status, 'scheduled');
        const c = await choose(now);
        coordinator.releaseLease(c.verdict.lease);
        assert.equal(c.on, B.id, 'the one it takes');
    } finally { forget(); }
});

test('a connection that came free since the last look counts at the choice too', async () => {
    connections(C.id, 2);
    const d = sqlite.getDb(), settings = await db.settings.get();
    await db.settings.update({ sharedIngestEnabled: true });
    d.prepare(`INSERT OR IGNORE INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id) VALUES (?, ?, '21', 'live', 'Channel 21', 'Sport', 0, 21, 's21')`).run(`${B.id}:21`, B.id);
    const onMain = book(1, { startIn: 60000 }), onSecond = book(21, { startIn: 60000 }), now = book(12, { startIn: -1000 });
    d.prepare('UPDATE scheduled_recordings SET source_id = ? WHERE id = ?').run(B.id, onSecond.id);
    const { candidates } = await route.routeFor(scheduled.getById(now.id)), way = (p) => candidates.find(c => c.providerId === p.id);
    // Its channel records on Second for another half a minute, over a shared connection, with wrong sound; Third's two record something else.
    const sharing = book(12, { startIn: -HOUR, lasts: HOUR + 30000, status: 'recording', on: B }), [busy, other] = [2, 1].map(n => book(n, { startIn: -HOUR, lasts: HOUR + 30000, status: 'recording', on: C }));
    watching(B);
    engine._active.set(sharing.id, { schedule: scheduled.getById(sharing.id), providerId: B.id, ingestKey: route.ingestKeyOf(way(B)) });
    for (const s of [busy, other]) engine._active.set(s.id, { schedule: scheduled.getById(s.id), providerId: C.id });
    route.noteWrongSound(way(B));
    routing.quarantine(C.id, way(C).channelKey);
    try {
        await engine.tick();
        assert.deepEqual((await listed()).get(now.id).beatenBy, [onSecond.id], 'no slot is left: it could only join');
        engine._active.delete(busy.id);
        scheduled.setStatus(busy.id, 'completed');
        running = running.filter(r => r.id !== busy.id);
        assert.deepEqual(await engine.chooseChecked(now.id, [onSecond.id]), { changed: true, beatenBy: [onMain.id] });
        assert.equal(scheduled.getById(now.id).chosen_at, null);
    } finally {
        for (const s of [sharing, busy, other]) { engine._active.delete(s.id); scheduled.setStatus(s.id, 'completed'); }
        d.prepare("DELETE FROM meta WHERE key = 'wrong_sound'").run();
        await db.settings.update({ sharedIngestEnabled: settings.sharedIngestEnabled });
    }
});

test('nothing is chosen while what it would cost cannot be worked out', async () => {
    const first = book(1, { startIn: 60000 }), now = book(11, { startIn: -1000 });
    const { candidates } = await route.routeFor(scheduled.getById(now.id));
    routing.quarantine(B.id, candidates.find(c => c.providerId === B.id).channelKey);
    await engine.tick();
    assert.deepEqual((await listed()).get(now.id).beatenBy, [first.id]);
    await db.sources.update(A.id, { type: 'm3u' }); // its address comes from the playlist
    const d = sqlite.getDb(), gone = d.prepare("SELECT * FROM playlist_items WHERE type = 'live' AND stable_id = 's11'").all();
    d.prepare("DELETE FROM playlist_items WHERE type = 'live' AND stable_id = 's11'").run(); // a sync took its channel away
    try {
        assert.deepEqual(await engine.chooseChecked(now.id, [first.id]), { changed: true, beatenBy: [first.id] });
        assert.equal(scheduled.getById(now.id).chosen_at, null);
    } finally {
        for (const row of gone) d.prepare(`INSERT INTO playlist_items (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
        await db.sources.update(A.id, { type: 'xtream' });
    }
});

test('one that need not wait any more is not chosen over a booking it would not cost', async () => {
    const first = book(1, { startIn: 60000 }), now = book(11, { startIn: -1000 });
    const { candidates } = await route.routeFor(scheduled.getById(now.id));
    routing.quarantine(B.id, candidates.find(c => c.providerId === B.id).channelKey);
    await engine.tick();
    routing.reset(); // Second is back
    assert.deepEqual(await engine.chooseChecked(now.id, [first.id]), { changed: true, beatenBy: [] });
    assert.equal(scheduled.getById(now.id).chosen_at, null);
});

test('a booking that is lost whatever this one does holds nobody back', async () => {
    book(12, { startIn: -1000, status: 'recording', on: A }); // the main provider is taken
    book(1, { startIn: 60000 });
    const c = await choose(book(11, { startIn: -1000 }));
    assert.equal(c.on, B.id);
    assert.equal(c.verdict.allowed, true);
});

test('a booking made later costs less than one made first: the main provider is used when nothing else is free', async () => {
    const now = book(11, { startIn: -1000 });
    const later = book(1, { startIn: 60000 });
    let c = await choose(now);
    assert.equal(c.on, B.id, 'room is left for it while there is some');
    coordinator.releaseLease(c.verdict.lease);
    await viewer(B);
    c = await choose(now);
    assert.equal(c.on, A.id, 'and no viewer is asked for it');
    assert.equal(c.verdict.allowed, true);
    assert.ok(later.id);
});

test('a recording that goes on elsewhere leaves the main provider to one booked there, and takes it only when nothing else is free', async () => {
    book(1, { startIn: 60000 });
    const s = scheduled.getById(book(11, { startIn: -1000, status: 'recording' }).id);
    const settings = await db.settings.get();
    const ways = await route.routeFor(s);
    const next = () => ways.candidates[route.nextCandidate(ways, settings, null, s)]?.providerId;
    engine._continuations.set(s.id, { schedule: s }); // between two parts it holds no connection
    try {
        assert.equal(coordinator.canRecordFreely(A.id, settings), true);
        assert.equal(next(), B.id);
        await viewer(B);
        assert.equal(next(), A.id, 'a running recording is never given up for one that has not started');
    } finally { engine._continuations.delete(s.id); }
});

// M3: K records channel 1; L is booked on the same channel and outlasts it; W was booked before L, on another channel only the main provider has.
test('one that lost its clash joins a recording of its channel only when that one lasts as long as it', async () => {
    const W = book(2, { startIn: HOUR / 2 });
    const K = scheduled.getById(book(1, { startIn: -HOUR / 2, status: 'recording' }).id);
    const L = book(1, { startIn: -1000 });
    const url = (await route.routeFor(scheduled.getById(L.id))).candidates[0].url, key = ingest.keyOf(coordinator.poolOf(A.id), url);
    engine._active.set(K.id, { schedule: K, ingestKey: key, providerId: A.id });
    watching(A);
    const started = [];
    replaceExport(ingest, 'subscribe', async () => { started.push(1); throw new Error('nothing is captured here'); });
    try {
        await engine.tick();
        assert.equal(scheduled.getById(L.id).error, 'Clashes with “Channel 2”, which was scheduled first.');
        assert.equal(started.length, 0);
    } finally { engine._active.delete(K.id); }
    assert.ok(W.id);
});

test('a booking whose only provider a running recording holds is said to lose, not to record', async () => {
    book(11, { startIn: -1000, status: 'recording', on: A });
    const s = book(1, { startIn: 60000 });
    assert.deepEqual((await listed()).get(s.id).beatenBy, [running[0].id]);
    scheduled.setStatus(s.id, 'cancelled');
    const roomy = book(12, { startIn: 60000 });
    assert.equal((await listed()).get(roomy.id).beatenBy, undefined, 'one with another way to go is not');
});

test('a viewer is never asked, and no connection taken, on a provider whose only connection a recording holds', async () => {
    running = [];
    const on = book(11, { startIn: -1000, status: 'recording', on: A });
    const s = scheduled.getById(book(1, { startIn: -1000 }).id), settings = await db.settings.get();
    let verdict = await coordinator.requestForRecording(s, settings, A.id);
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.lease, undefined);
    assert.equal(coordinator.leftByRecordings(A.id, settings), 0);
    assert.equal(coordinator.leftByRecordings(A.id, settings, on.id), 1, 'its own is not counted against itself');
    connections(A.id, 2);
    verdict = await coordinator.requestForRecording(s, settings, A.id);
    assert.equal(verdict.allowed, true, 'the second connection is there to take');
    assert.equal(coordinator.leftByRecordings(A.id, settings), 0, 'and counts once it is promised');
});

// Review round 2. K records channel 11 on the main provider; R, booked first, can go only there and starts once K has ended; L is
// booked on K's channel and goes on into R.
test('a recording that would outlast the one it joins is weighed by itself: it opens another provider, or waits, for one booked first', async () => {
    const R = book(1, { startIn: HOUR / 2 + 60000 });
    const K = book(11, { startIn: -HOUR / 2, status: 'recording', on: A });
    const L = book(11, { startIn: -1000 });
    watching(A);
    const key = ingest.keyOf(coordinator.poolOf(A.id), (await route.routeFor(scheduled.getById(L.id))).candidates.find(c => c.providerId === A.id).url);
    const settings = await db.settings.get();
    const joining = async (how) => { const c = await engine._chooseProvider(scheduled.getById(L.id), settings, key, how); return { ...c, on: c.route.candidates[c.index].providerId }; };
    let c = await joining({ outlasts: true });
    assert.equal(c.on, B.id);
    assert.equal(c.verdict.allowed, true);
    assert.equal(c.joinId, undefined, 'a connection of its own');
    coordinator.releaseLease(c.verdict.lease);
    // no slot left for one: it may only join, which would cost R its recording
    c = await joining({ outlasts: true, full: true });
    assert.equal(c.verdict.allowed, false);
    assert.equal(c.beatenBy?.id, R.id);
    c = await joining({});
    assert.equal(c.joinId, 5, 'over before K is: it joins');
    scheduled.setStatus(R.id, 'cancelled');
    c = await joining({ outlasts: true, full: true });
    assert.equal(c.joinId, 5, 'and with nobody to lose by it');
    // the tick asks it that way
    scheduled.setStatus(R.id, 'scheduled');
    engine._active.set(K.id, { schedule: scheduled.getById(K.id), ingestKey: key, providerId: A.id });
    const opened = [];
    replaceExport(ingest, 'subscribe', async ({ providerId }) => { opened.push(providerId); throw new Error('nothing is captured here'); });
    const realRequest = coordinator.requestForRecording;
    replaceExport(coordinator, 'requestForRecording', async (s, set, providerId) => { opened.push(providerId); return { allowed: false, reason: 'stopped here' }; });
    try { await engine.tick(); } finally {
        replaceExport(coordinator, 'requestForRecording', realRequest);
        engine._active.delete(K.id);
        // its own capture, of an address that is not there, is stopped: failing later, it would hold Second back in another test
        for (const id of [...engine._active.keys()]) await engine.cancelScheduled(id);
    }
    assert.equal(opened[0], B.id);
});

test('recordings of one channel on two providers are two connections, and one booked on it shares whichever is there', async () => {
    connections(A.id, 1); connections(B.id, 1); connections(C.id, 1);
    const K = book(11, { startIn: -HOUR / 2, status: 'recording', on: A }), L = book(11, { startIn: -1000, status: 'recording', on: B });
    const next = book(11, { startIn: 60000 }), other = book(12, { startIn: 60000 });
    const list = await listed();
    assert.deepEqual(list.get(other.id).beatenBy, [K.id, L.id], 'the third connection is kept for watching');
    assert.equal(list.get(next.id).beatenBy, undefined, 'shares');
});

test('a booking that waits for the winner it already lost to costs nothing: nobody waits, and no viewer is asked, for it', async () => {
    const W = book(2, { startIn: -HOUR / 2, lasts: HOUR / 2 + 60000 });
    const R = book(1, { startIn: -2000 });
    scheduled.setStatus(R.id, 'waiting', { clash_winner: W.id });
    scheduled.setStatus(W.id, 'completed');
    await viewer(B);
    const c = await choose(book(11, { startIn: -1000 }));
    assert.equal(c.on, A.id);
    assert.equal(c.verdict.allowed, true);
    assert.equal(coordinator._prompts.size, 0);
});

// #575: the first lost to a recording that has ended, so it never records. It held back the second all the same, and that
// one was missed, or started once the first's time was over, on an idle provider.
for (const [channel, watched] of [[1, false], [11, true]]) for (const lasts of [HOUR, 2 * HOUR]) {
    test(`#575: a booking that will not record holds nobody back: the next in line records (then channel ${channel}, ${lasts / HOUR} h)`, async () => {
        const winner = book(2, { startIn: -HOUR / 2, lasts: HOUR / 2 + 60000 });
        const first = book(1, { startIn: -3000, lasts }), second = book(13, { startIn: -2000, lasts });
        scheduled.setStatus(winner.id, 'completed');
        scheduled.setStatus(first.id, 'waiting', { clash_winner: winner.id });
        scheduled.setStatus(second.id, 'waiting', { clash_winner: first.id }); // as noted before, by a server that held it
        if (watched) await viewer(B);
        const last = book(channel, { startIn: -1000 });
        const held = await holds();
        assert.deepEqual(held.get(first.id), [winner.id], 'still not the part after the winner');
        assert.equal(held.has(second.id), false);
        const list = await listed();
        assert.equal(list.get(second.id).beatenBy, undefined, 'nor is it said to lose');
        const c = await choose(last);
        assert.equal(c.verdict.allowed, false, 'the second was booked before this one');
        if (watched) assert.equal(c.on, B.id, 'so the viewer elsewhere is asked');
        else assert.equal(c.beatenBy?.id, second.id);
        const next = await choose(second);
        assert.deepEqual([next.on, next.verdict.allowed, next.beatenBy], [A.id, true, undefined], 'on the main provider, which nobody uses');
    });
}

test('#575: nor does one that lost to a recording that failed, or that only comes to wait for it once another lets it go', async () => {
    const winner = book(2, { startIn: -HOUR / 2, lasts: HOUR / 2 + 60000 });
    const first = book(1, { startIn: -3000 }), second = book(1, { startIn: -2000 }), third = book(13, { startIn: -1000 });
    scheduled.setStatus(first.id, 'waiting', { clash_winner: winner.id });
    scheduled.setStatus(second.id, 'waiting', { clash_winner: winner.id });
    scheduled.setStatus(winner.id, 'failed');
    assert.deepEqual([...await holds()], [[first.id, [winner.id]], [second.id, [winner.id]]]);
    engine.chooseScheduled(first.id); // chosen after all: it records, and holds the third again
    assert.deepEqual((await holds()).get(third.id), [first.id]);
    assert.equal((await holds()).has(first.id), false);
});

// #575: notes of who each one lost to, kept from earlier looks, that now go round in a ring: all three waited, and all were missed.
test('#575: bookings that each wait for the next, in a ring, do not all wait', async () => {
    const [a, b, c] = [-3000, -2000, -1000].map(startIn => book(1, { startIn }));
    for (const [row, winner] of [[a, b], [b, c], [c, a]]) scheduled.setStatus(row.id, 'waiting', { clash_winner: winner.id });
    const held = await holds();
    assert.equal(held.size, 2, `one is let go: ${JSON.stringify([...held])}`);
    const free = [a, b, c].find(r => !held.has(r.id));
    assert.equal((await choose(free)).verdict.allowed, true);
});

// Held back by a booking that will not record, but only until that one is missed: a recording that can go elsewhere leaves its provider to it.
test('a booking held back for now keeps its only provider while another is free, and records there once it is let go', async () => {
    const MIN = 60000;
    const winner = book(2, { startIn: -20 * MIN, lasts: 17 * MIN });
    const holder = book(1, { startIn: -5 * MIN, lasts: 15 * MIN }), held = book(13, { startIn: 5 * MIN, lasts: 50 * MIN });
    scheduled.setStatus(winner.id, 'completed');
    scheduled.setStatus(holder.id, 'waiting', { clash_winner: winner.id });
    const now = book(11, { startIn: -1000, lasts: 85 * MIN }), c = await choose(now);
    assert.deepEqual([c.on, c.verdict.allowed], [B.id, true], 'on the provider that costs nobody');
    coordinator.releaseLease(c.verdict.lease);
    scheduled.setStatus(now.id, 'recording');
    running.push({ ...now, providerId: B.id });
    coordinator.setRecordingsSource(() => running);
    scheduled.setStatus(holder.id, 'missed');
    const later = await choose(held);
    assert.deepEqual([later.on, later.verdict.allowed, later.beatenBy], [A.id, true, undefined]);
});

test('a booking that waits for its winner is left its only provider while another is free, too', async () => {
    const winner = book(2, { startIn: -HOUR / 2, lasts: HOUR / 2 + 60000 }), held = book(1, { startIn: -2000 });
    scheduled.setStatus(held.id, 'waiting', { clash_winner: winner.id });
    scheduled.setStatus(winner.id, 'completed');
    const c = await choose(book(11, { startIn: -1000 }));
    assert.deepEqual([c.on, c.verdict.allowed], [B.id, true]);
});

test('the question moves to another provider: its viewers are asked afresh, with their whole time to answer', async () => {
    const s = scheduled.getById(book(12, { startIn: -1000 }).id), settings = await db.settings.get();
    await viewer(A); await viewer(B);
    await coordinator.requestForRecording(s, settings, A.id);
    const asked = coordinator._prompts.get(s.id);
    Object.assign(asked, { dueSince: Date.now() - HOUR });
    const verdict = await coordinator.requestForRecording(s, settings, B.id);
    assert.equal(verdict.allowed, false, 'nobody on it was asked: their stream is not taken');
    assert.equal(verdict.prompted, true);
    const now = coordinator._prompts.get(s.id);
    assert.equal(now.providerId, B.id);
    assert.ok(Date.now() - now.dueSince < 5000);
    // the same provider again: the same question, its time running on
    Object.assign(now, { dueSince: Date.now() - HOUR });
    assert.equal((await coordinator.requestForRecording(s, settings, B.id)).allowed, true);
});

test('D-98: a good provider comes before one with wrong sound, but never at the cost of another booking', async () => {
    const now = book(11, { startIn: -1000 });
    const { candidates } = await route.routeFor(scheduled.getById(now.id));
    const wrong = (p) => route.noteWrongSound(candidates.find(c => c.providerId === p.id));
    const takes = async (what, on) => { const c = await choose(now); coordinator.releaseLease(c.verdict.lease); assert.equal(c.on, on.id, what); return c; };
    const forget = () => sqlite.getDb().prepare("DELETE FROM meta WHERE key = 'wrong_sound'").run();
    try {
        wrong(B);
        await takes('the good one, with nobody else booked', A);
        watching(B);
        assert.equal((await takes('nor is the open one with wrong sound joined', A)).joinId, undefined);
        const later = book(1, { startIn: 60000 });
        assert.equal((await takes('joined for a later booking', B)).joinId, 5);
        replaceExport(ingest, 'liveFor', real.liveFor);
        await takes('a later booking needs the good one', B);
        const settings = await db.settings.get(), way = await route.routeFor(scheduled.getById(now.id));
        assert.equal(route.hasGoodCopy(way, settings, scheduled.getById(now.id)), false, 'nor does one begun there begin again on the good one');
        await viewer(B);
        await takes('no viewer is asked for it', A);
        for (const v of transcodeSession.getAllSessions()) await transcodeSession.removeSession(v.id);
        scheduled.setStatus(later.id, 'cancelled');
        assert.equal(route.hasGoodCopy(way, settings, scheduled.getById(now.id)), true);
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET created_at = ? WHERE id = ?').run(Date.now() - HOUR, book(1, { startIn: 60000 }).id);
        await takes('nor one booked first', B);
    } finally { forget(); }
});

test('a viewer already asked is asked no more once the recording waits for a booking instead', async () => {
    const now = book(11, { startIn: -1000 });
    await viewer(A); await viewer(B);
    assert.equal((await choose(now)).verdict.prompted, true);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET created_at = ? WHERE id = ?').run(Date.now() - HOUR, book(1, { startIn: 60000 }).id);
    const { candidates } = await route.routeFor(scheduled.getById(now.id));
    routing.quarantine(B.id, candidates.find(c => c.providerId === B.id).channelKey);
    const c = await choose(now);
    assert.ok(c.beatenBy);
    assert.equal(coordinator._prompts.get(now.id).paused, true);
});

test('a linked backup whose account has expired is no way out of a clash', async () => {
    connections(A.id, 1); connections(C.id, 3); connections(B.id, 1, Math.floor((Date.now() - HOUR) / 1000));
    const all = [book(1), book(11)]; // 11 is on Second too, which has expired
    const list = await listed();
    assert.deepEqual(all.map(s => list.get(s.id).conflictsWith?.length), [1, 1]);
});

test('#288: a recording whose providers all dropped tries them in turn, whatever a booking needs later', async () => {
    const st = await db.settings.get(), real = Date.now, t0 = real();
    const R = scheduled.getById(book(11, { startIn: -1000, status: 'recording' }).id);
    book(1, { startIn: 50 * 60000 }); // made later, on Main alone: Main costs it something, Second nothing
    engine._continuations.set(R.id, { schedule: R });
    let clock = t0;
    Date.now = () => clock;
    try {
        const w = await route.routeFor(R), by = p => w.candidates.find(c => c.providerId === p.id), key = w.primaryKey, tried = [];
        routing.noteFailure(by(A), key); clock += 1000; routing.noteFailure(by(B), key);
        for (let i = 0; i < 4; i++) {
            clock += 15000;
            const at = route.nextWay(await route.routeFor(R), st, null, R, { ownFirst: false }), c = at.route.candidates[at.index];
            tried.push(c?.providerName);
            if (c) routing.noteFailure(c, key);
        }
        assert.deepEqual(tried, ['Main', 'Second', 'Main', 'Second']);
    } finally { Date.now = real; engine._continuations.delete(R.id); }
});

test('#567: a booking that waits for its missing channel costs the others nothing', async () => {
    const R = book(1, { startIn: -1000 }), L = book(11, { startIn: -1000 });
    assert.equal((await choose(L)).on, B.id, 'Main is kept for the one that has nothing else');
    coordinator._leases.clear();
    scheduled.setStatus(R.id, 'waiting', { error: route.CHANNEL_GONE });
    assert.equal((await choose(L)).on, A.id);
    assert.deepEqual([...(await listed()).values()].map(r => r.beatenBy), [undefined, undefined], 'neither waits for the other');
});

test('a recording goes on where nothing has just failed, though a later booking wants that one', async () => {
    const st = await db.settings.get(), R = scheduled.getById(book(11, { startIn: -1000, status: 'recording' }).id);
    book(1, { startIn: 10 * 60000 }); // made later, on Main alone
    const w = await route.routeFor(R), a = w.candidates.find(c => c.providerId === A.id), b = w.candidates.find(c => c.providerId === B.id);
    engine._continuations.set(R.id, { schedule: R }); // between two parts, so it holds no connection
    routing.noteFailure(b, w.primaryKey);
    // both in one list, as when its channel has moved to another provider
    assert.equal(route.nextWay({ ...w, candidates: [b, a], held: [] }, st, null, R, null).index, 1);
    engine._continuations.delete(R.id);
});

// ---- #575: three things no test noticed being changed ----
test('a hold is certain: a running recording that may have moved holds nobody for good, wherever it is now', async () => {
    book(11, { startIn: -1000, status: 'recording', on: A }); // it could be on Second as well
    const s = book(1, { startIn: 60000 });
    assert.equal((await holds()).has(s.id), false);
    assert.equal((await listed()).get(s.id).beatenBy?.length, 1, 'the list does say what is in its way now');
});

test('the warning before a recording goes to the viewer who would be asked, not to the first provider\'s', async () => {
    book(1, { startIn: 60000 }); // needs the main provider
    const soon = book(11, { startIn: 60000 });
    await viewer(A);
    await viewer(B);
    assert.equal(await route.announceProviderFor(scheduled.getById(soon.id), await db.settings.get()), B.id);
});

test('a recording that found every connection recording all along is missed with that reason', async () => {
    const s = book(1, { startIn: -HOUR, lasts: HOUR - 1000 });
    for (const error of ['Waiting: another recording is using the provider\'s connection', 'Another recording is using the recording slot.']) {
        scheduled.setStatus(s.id, 'waiting', { error });
        await engine.tick();
        assert.deepEqual([scheduled.getById(s.id).status, scheduled.getById(s.id).error],
            ['missed', 'Other recordings used the connections for recording for the whole programme.']);
    }
});
