const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// Item 1: a scheduled recording's window has one owner, recordingWindow.mts (re-exported by recordingGuideEnd). The clash check and the
// hold check must read the event stop (#217) through it: a schedule that starts while another still records its
// event's overrun is shown as a clash, but is never held for it (it starts late when a slot frees).
const sandbox = serverSandbox('window');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const guideEnd = load('services/recordingGuideEnd.mts');
const { scheduled } = load('db/recordingsDb.mts');

const MIN = 60000, HOUR = 3600000, MAX = 4 * HOUR;
let A;
before(async () => {
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/list.m3u' });
    const item = sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, stream_url)
                                         VALUES (?, ?, ?, 'live', ?, 'Sport', 0, ?, ?, ?)`);
    item.run(`${A.id}:pos_1`, A.id, 'pos_1', 'Fox Footy', 1, 'ff', 'http://provider.invalid/ff.ts');
    item.run(`${A.id}:pos_2`, A.id, 'pos_2', 'Fox League', 2, 'fl', 'http://provider.invalid/fl.ts');
    await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0, maxConcurrentRecordings: 1,
        maxProviderStreams: 1, sharedIngestEnabled: true });
});
after(() => {
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

test('recordingWindow: start with the pre-buffer, floor with the post-buffer, stop with the capped event stop', () => {
    assert.equal(typeof guideEnd.recordingWindow, 'function');
    const base = { program_start: 1000 * HOUR, program_end: 1001 * HOUR };
    const w0 = guideEnd.recordingWindow(base);
    assert.deepEqual(w0, { startsAt: base.program_start, floor: base.program_end, stopsAt: base.program_end }, 'no buffers count as 0');
    const b = { ...base, pre_buffer_min: 2, post_buffer_min: 5 };
    const floor = base.program_end + 5 * MIN;
    assert.deepEqual(guideEnd.recordingWindow(b), { startsAt: base.program_start - 2 * MIN, floor, stopsAt: floor }, 'buffers');
    assert.equal(guideEnd.recordingWindow({ ...b, event_stop: floor - MIN }).stopsAt, floor, 'an event stop below the floor');
    assert.equal(guideEnd.recordingWindow({ ...b, event_stop: floor + HOUR }).stopsAt, floor + HOUR, 'an event stop above the floor');
    assert.equal(guideEnd.recordingWindow({ ...b, event_stop: floor + 9 * HOUR }).stopsAt, floor + MAX, 'capped');
    assert.equal(guideEnd.recordingWindow({ ...b, event_stop: null }).stopsAt, floor, 'a null event stop');
    for (const s of [b, { ...b, event_stop: floor + HOUR }]) {
        assert.equal(guideEnd.recordingWindow(s).floor, guideEnd.floorOf(s));
        assert.equal(guideEnd.recordingWindow(s).stopsAt, guideEnd.stopOf(s));
    }
});

function sched(item, stable, startAt, lengthMs, extra = {}) {
    const now = Date.now();
    const s = scheduled.create({ title: `Game ${startAt}`, description: null, source_id: A.id, channel_item_id: item, channel_stable_id: stable,
        channel_name: item, channel_logo: null, program_start: startAt, program_end: startAt + lengthMs,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: now });
    if (extra.event_stop) sqlite.getDb().prepare('UPDATE scheduled_recordings SET event_stop = ? WHERE id = ?').run(extra.event_stop, s.id);
    if (extra.status) scheduled.setStatus(s.id, extra.status);
    if (extra.clash_winner) sqlite.getDb().prepare('UPDATE scheduled_recordings SET clash_winner = ? WHERE id = ?').run(extra.clash_winner, s.id);
    return s;
}
const listed = async (over = {}) => new Map(engine.listScheduled({ settings: { ...(await db.settings.get()), ...over } }).map(r => [r.id, r]));

test('a schedule that starts inside another recording\'s event overrun clashes with it', async () => {
    const t0 = Date.now() + 10 * HOUR;
    const game = sched('pos_1', 'ff', t0, HOUR, { status: 'recording', event_stop: t0 + 3 * HOUR }); // guide end t0+1h, runs to t0+3h
    const next = sched('pos_2', 'fl', t0 + 2 * HOUR, HOUR);                                          // starts in the overrun
    const list = await listed();
    assert.deepEqual(list.get(game.id).conflictsWith, [next.id]);
    assert.deepEqual(list.get(next.id).conflictsWith, [game.id]);
    // Without the event stop it is finished at its guide end: no clash.
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET event_stop = NULL WHERE id = ?').run(game.id);
    assert.equal((await listed()).get(next.id).conflictsWith, undefined);
    scheduled.setStatus(game.id, 'cancelled'); scheduled.setStatus(next.id, 'cancelled');
});

test('a schedule due during a winner\'s overrun is not held for it: it waits for a free slot and starts late', async () => {
    const roomForBoth = { maxConcurrentRecordings: 2, maxProviderStreams: 2 };
    // At the cap (1), the winner still recording its overrun: the advisory list shows the clash, the hard hold does not.
    const t0 = Date.now() + 20 * HOUR;
    const winner = sched('pos_1', 'ff', t0, HOUR, { status: 'recording', event_stop: t0 + 3 * HOUR });
    const fresh = sched('pos_2', 'fl', t0 + 2 * HOUR, HOUR);
    const atCap = await listed({ maxConcurrentRecordings: 1, maxProviderStreams: 1 });
    assert.deepEqual(atCap.get(fresh.id).conflictsWith, [winner.id], 'shown as a clash');
    assert.equal(atCap.get(fresh.id).beatenBy, undefined, 'but not held by the overrun');
    // A waiting loser that names the overrunning winner as its hold: not held while the winner records ...
    const loser = sched('pos_2', 'fl', t0 + 2 * HOUR, HOUR, { status: 'waiting', clash_winner: winner.id });
    assert.equal((await listed(roomForBoth)).get(loser.id).beatenBy, undefined, 'winner still recording its overrun');
    // ... nor once the winner has completed with its event stop in the past (the guide windows no longer overlap).
    scheduled.setStatus(winner.id, 'completed');
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET event_stop = ? WHERE id = ?').run(Date.now() - MIN, winner.id);
    assert.equal((await listed(roomForBoth)).get(loser.id).beatenBy, undefined, 'winner completed');
    for (const r of [winner, fresh, loser]) scheduled.setStatus(r.id, 'cancelled');
});

test('a real overlap inside the guide window (floor) is still held hard', async () => {
    const t0 = Date.now() + 30 * HOUR;
    const winner = sched('pos_1', 'ff', t0, HOUR, { status: 'recording' });
    const clash = sched('pos_2', 'fl', t0 + 30 * MIN, HOUR);                                   // starts before the winner's guide end
    assert.deepEqual((await listed({ maxConcurrentRecordings: 1, maxProviderStreams: 1 })).get(clash.id).beatenBy, [winner.id], 'at the cap');
    const stored = sched('pos_2', 'fl', t0 + 30 * MIN, HOUR, { status: 'waiting', clash_winner: winner.id });
    assert.deepEqual((await listed({ maxConcurrentRecordings: 2, maxProviderStreams: 2 })).get(stored.id).beatenBy, [winner.id], 'the stored hold');
    for (const r of [winner, clash, stored]) scheduled.setStatus(r.id, 'cancelled');
});

// Codex on the one window (S4): Settings can hold a default as text, and the schedule then was never due.
test('padding is a number once it is saved, and an older row kept as text is made one at the next start', () => {
    const recordingsDb = load('db/recordingsDb.mts'), d = sqlite.getDb(), at = Date.now() + 4 * MIN;
    const make = (pre, post) => scheduled.create({ title: 'Text', description: null, source_id: A.id, channel_item_id: 'pos_2', channel_stable_id: 'fl', channel_name: 'Fox League', channel_logo: null,
        program_start: at, program_end: at + HOUR, pre_buffer_min: pre, post_buffer_min: post, created_by: null, created_at: Date.now() });
    const windowed = (s) => guideEnd.recordingWindow(s), right = { startsAt: at - 5 * MIN, floor: at + HOUR + 7 * MIN, stopsAt: at + HOUR + 7 * MIN };
    const s = make('5 minutes', '7');
    assert.deepEqual([s.pre_buffer_min, s.post_buffer_min], [5, 7]);
    assert.deepEqual(windowed(s), right);
    const old = make(0, 0);
    d.prepare("UPDATE scheduled_recordings SET pre_buffer_min = '5 minutes', post_buffer_min = '7 min' WHERE id = ?").run(old.id);
    assert.equal(typeof scheduled.getById(old.id).pre_buffer_min, 'string');
    recordingsDb.__resetInitForTests();
    recordingsDb.initSchema();
    assert.deepEqual(windowed(scheduled.getById(old.id)), right);
    for (const x of [s, old]) d.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(x.id);
});

// 2-RECORDING S5: nothing else drops the entry when a rule lets go of a booking, so the database must.
test('a schedule stops being a rule\'s own making when its rule_id changes or the row goes', () => {
    const d = sqlite.getDb(), at = Date.now() + 40 * 3600000;
    const make = (n) => {
        const s = scheduled.create({ title: `Made ${n}`, description: null, source_id: 1, channel_item_id: `made_${n}`, channel_name: 'X', channel_logo: null,
            program_start: at, program_end: at + 3600000, pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now() });
        d.prepare('UPDATE scheduled_recordings SET rule_id = 77 WHERE id = ?').run(s.id);
        d.prepare('INSERT INTO schedule_rule_made (schedule_id, rule_id) VALUES (?, 77)').run(s.id);
        return s.id;
    };
    const entry = (id) => d.prepare('SELECT COUNT(*) AS n FROM schedule_rule_made WHERE schedule_id = ?').get(id).n;
    const [cleared, handed, gone, kept] = [1, 2, 3, 4].map(make);
    d.prepare('UPDATE scheduled_recordings SET rule_id = NULL WHERE id = ?').run(cleared);
    d.prepare('UPDATE scheduled_recordings SET rule_id = 78 WHERE id = ?').run(handed);
    d.prepare('DELETE FROM scheduled_recordings WHERE id = ?').run(gone);
    d.prepare("UPDATE scheduled_recordings SET status = 'waiting', rule_id = 77 WHERE id = ?").run(kept);
    assert.deepEqual([cleared, handed, gone, kept].map(entry), [0, 0, 0, 1]);
    for (const id of [cleared, handed, kept]) scheduled.delete(id);
});

// 2-RECORDING S4: the tick's two readings of a pending schedule's window, each with what sets it apart.
test('due counts the start-early and skips one being cancelled; missed is judged to the padded guide end', () => {
    const T = Date.now() + 80 * 3600000, MIN = 60000;
    const make = (over = {}) => scheduled.create({ title: 'Edge', description: null, source_id: 1, channel_item_id: `edge_${Math.random()}`, channel_name: 'X',
        channel_logo: null, program_start: T, program_end: T + 60 * MIN, pre_buffer_min: 5, post_buffer_min: 10, created_by: 1, created_at: Date.now(), ...over }).id;
    const plain = make(), cancelling = make(), overtime = make(), recording = make();
    scheduled.setCancelling(cancelling, true);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET event_stop = ? WHERE id = ?').run(T + 200 * MIN, overtime);
    scheduled.setStatus(recording, 'recording');
    const mine = [plain, cancelling, overtime, recording];
    const ids = (rows) => rows.map(r => r.id).filter(id => mine.includes(id));
    const sooner = make({ program_start: T - MIN });
    mine.push(sooner);
    assert.deepEqual(ids(scheduled.findDueToStart(T)), [sooner, plain, overtime], 'the earliest first');
    scheduled.delete(mine.pop());
    assert.deepEqual(ids(scheduled.findDueToStart(T - 5 * MIN - 1)), []);
    assert.deepEqual(ids(scheduled.findDueToStart(T - 5 * MIN)), [plain, overtime]);
    assert.deepEqual(ids(scheduled.findMissed(T + 70 * MIN)), []);
    assert.deepEqual(ids(scheduled.findMissed(T + 70 * MIN + 1)), [plain, cancelling, overtime]);
    for (const id of mine) scheduled.delete(id);
});
