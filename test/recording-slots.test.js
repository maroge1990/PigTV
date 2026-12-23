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
const transcodeSession = load('services/transcodeSession.mts');
const real = { liveFor: ingest.liveFor, openId: ingest.openId };
const { scheduled } = load('db/recordingsDb.mts');

const HOUR = 3600000;
let A, B, C, running = [];
const connections = (id, n, expires = null) => sqlite.getDb().prepare(`INSERT INTO provider_accounts (source_id, max_connections, exp_date) VALUES (?, ?, ?)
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
function book(channel, { startIn = HOUR, status = null, on = null } = {}) {
    const now = Date.now();
    const s = scheduled.create({ title: `Channel ${channel}`, description: null, source_id: A.id, channel_item_id: String(channel), channel_stable_id: `s${channel}`,
        channel_name: `Channel ${channel}`, channel_logo: null, program_start: now + startIn, program_end: now + startIn + HOUR,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now + made++ });
    if (status) scheduled.setStatus(s.id, status);
    if (on) { running.push({ ...s, providerId: on.id }); coordinator.setRecordingsSource(() => running); }
    return s;
}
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
