const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// R4 (Plan B1, 0214): a recording's end follows the guide. The real engine in a sandboxed
// database; ffmpeg is a node script that writes until it is told to stop ("q"). On 0213 the end
// was fixed at scheduling and the hard stop fired at it whatever the guide said later.
const sandbox = serverSandbox('rec-guide-end');
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const engine = load('services/recordingEngine.mts');
engine._setPrepareQueue(false);
const guideEnd = load('services/recordingGuideEnd.mts');
const segments = load('services/recordingSegments.mts');
const { scheduled, recordings } = load('db/recordingsDb.mts');
const { createFakeSegmentFfmpeg, stubNativeTools, drainSegmentQueue } = require('./helpers/fakeSegmentFfmpeg');

// The fake ffmpeg writes segments and ends the playlist on "q", as a segmented capture needs; the remux is stood in for.
const fake = createFakeSegmentFfmpeg(sandbox);
const FFMPEG = fake.path;
stubNativeTools(engine);

const realConsole = { log: console.log, warn: console.warn };
console.log = () => {}; console.warn = () => {};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const MIN = 60000, H = 60 * MIN;
let A;

before(async () => {
    A = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://strong.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden, sort_order, stable_id, tvg_id, stream_url)
               VALUES (?, ?, 'pos_1', 'live', 'Fox Cricket 501', 'Sport', 0, 1, 's501', 'fox.au', 'http://strong.invalid/live/u/p/501.ts')`).run(`${A.id}:pos_1`, A.id);
    await db.settings.update({ recordingsPath: path.join(sandbox, 'recordings'), minFreeSpaceGB: 0, maxProviderStreams: 6 });
    engine.init({ ffmpegPath: FFMPEG, ffprobePath: 'ffprobe' });
    engine.shutdown(); // the test drives tick() itself
});

afterEach(async () => {
    await engine.stopAllActive(3000);
    await drainSegmentQueue(segments, recordings);
});

after(async () => {
    await engine.stopAllActive(3000);
    Object.assign(console, realConsole);
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

function guide(rows) {
    const d = sqlite.getDb();
    d.prepare('DELETE FROM epg_programs').run();
    d.prepare('INSERT OR REPLACE INTO epg_state (source_id, active_gen) VALUES (?, 0)').run(A.id);
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, gen) VALUES (?, ?, ?, ?, ?, 0)');
    for (const r of rows) ins.run(r.channel || 'fox.au', A.id, r.start, r.end, r.title);
}

// The segmented life cycle: the schedule completes at the stop, the recording is finished once its MP4 exists.
async function finishedSegmented(scheduleId) {
    await drainSegmentQueue(segments, recordings);
    const rows = recordings.listBySchedule(scheduleId);
    assert.equal(rows.length, 1, 'one recording for the schedule');
    assert.equal(rows[0].status, 'completed');
    assert.equal(rows[0].segment_state, 'done', 'a segmented recording');
}

let n = 0;
function schedule({ start, end, title = 'Australia v South Africa - 1st Test, Day 1' }) {
    return scheduled.create({ title: `${title}`, description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 's501',
        channel_name: 'Fox Cricket 501', channel_logo: null, program_start: start, program_end: end,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now() + n++ });
}

// ---- the rules (pure) --------------------------------------------------------

test('the end moves to the guide programme in the same slot, never before the original, at most +3 h', () => {
    const t = Date.UTC(2026, 11, 18, 0);
    const s = { title: 'Australia v South Africa - 1st Test, Day 1', program_start: t, program_end: t + 7 * H, program_end_original: null };
    const at = (title, start, end) => ({ title, start_time: start, end_time: end });

    assert.equal(guideEnd.guideEndFor(s, [at('Australia v South Africa - 1st Test, Day 1', t, t + 7.5 * H)]).end, t + 7.5 * H, 'an overrun');
    assert.equal(guideEnd.guideEndFor(s, [at('LIVE: Australia v South Africa - 1st Test, Day 1', t + 5 * MIN, t + 8 * H)]).end, t + 8 * H, '"Live" and a nudged start ignored');
    assert.equal(guideEnd.guideEndFor(s, [at('Australia v South Africa - 1st Test, Day 1', t, t + 6 * H)]), null, 'never shorter than scheduled');
    assert.equal(guideEnd.guideEndFor(s, [at('Australia v South Africa - 1st Test, Day 1', t, t + 20 * H)]).end, t + 10 * H, 'capped at +3 h');
    assert.equal(guideEnd.guideEndFor(s, [at('Cricket Post-Match', t + 7 * H, t + 8 * H)]), null, 'the next programme is not this one');
    assert.equal(guideEnd.guideEndFor(s, [at('Test Cricket Day 1', t + MIN, t + 7.25 * H)]).end, t + 7.25 * H, 'the same slot renamed (same start)');
    assert.equal(guideEnd.guideEndFor(s, [at('Something else', t + 20 * MIN, t + 9 * H)]), null, 'a different title at another start');

    // A correction back down returns towards the original, not below it.
    const moved = { ...s, program_end: t + 9 * H, program_end_original: t + 7 * H };
    assert.equal(guideEnd.guideEndFor(moved, [at('Australia v South Africa - 1st Test, Day 1', t, t + 7.5 * H)]).end, t + 7.5 * H);
    assert.equal(guideEnd.guideEndFor(moved, [at('Australia v South Africa - 1st Test, Day 1', t, t + 6 * H)]).end, t + 7 * H);
});

test('#644: a booking of a programme without a title keeps to its own slot, never a neighbour\'s, nor one really called that', async () => {
    const t = Math.ceil(Date.now() / H) * H + 2 * H, NAME = 'No title in the guide', nameless = [{ title: '', start: t, end: t + 0.5 * H }];
    const book = title => engine.scheduleFromProgram({ sourceId: A.id, channelItemId: 'pos_1', title, programStart: t, programEnd: t + 0.5 * H, preBufferMin: 0, postBufferMin: 0, createdBy: 1 });
    for (const [what, first, then, end] of [
        ['put back and longer', nameless, [{ title: '', start: t + 10 * MIN, end: t + 50 * MIN }], t + 50 * MIN],
        ['a neighbour alone', nameless, [{ title: '', start: t + 30 * MIN, end: t + 90 * MIN }], t + 30 * MIN],
        ['two it may be', nameless, [{ title: '', start: t + 10 * MIN, end: t + 50 * MIN }, { title: ' ', start: t - 10 * MIN, end: t + 45 * MIN }], t + 30 * MIN],
        ['one really called that, beside it', nameless, [{ title: NAME, start: t + 5 * MIN, end: t + 90 * MIN }], t + 30 * MIN],
        ['a programme really called that', [{ title: NAME, start: t, end: t + 0.5 * H }], [{ title: NAME, start: t + 5 * MIN, end: t + 50 * MIN }], t + 50 * MIN]
    ]) {
        guide(first);
        const s = await book(NAME);
        guide(then); engine.followGuide();
        assert.equal(scheduled.getById(s.id).program_end, end, what);
        await engine.cancelScheduled(s.id);
    }
});

test('#644: a programme really called "No title in the guide" has its rule and its episode, beside a booking of one without a title', async () => {
    const t = Math.ceil(Date.now() / H) * H + 2 * H, NAME = 'No title in the guide', rules = load('services/recordingRules.mts');
    const make = () => rules.create({ kind: 'series', match: NAME, sourceId: A.id, channelId: 'pos_1' });
    guide([{ title: '', start: t, end: t + 0.5 * H }]);
    assert.match(make().error, /has no title/);
    const own = await engine.scheduleFromProgram({ sourceId: A.id, channelItemId: 'pos_1', title: NAME, programStart: t, programEnd: t + 0.5 * H, preBufferMin: 0, postBufferMin: 0, createdBy: 1 });
    guide([{ title: '', start: t, end: t + 0.5 * H }, { title: NAME, start: t + 10 * MIN, end: t + 40 * MIN }]);
    const { rule } = make();
    await rules.evaluate({ fresh: true });
    const of = scheduled.listUpcoming().filter(s => s.title === NAME).map(s => [s.program_start, s.rule_id]).sort((a, b) => a[0] - b[0]);
    rules.remove(rule.id); await engine.cancelScheduled(own.id);
    assert.deepEqual(of, [[t, null], [t + 10 * MIN, rule.id]]);
});

// ---- the engine --------------------------------------------------------------

test('after a sync, a pending schedule takes the guide end and keeps its original', () => {
    const t = Date.now() + 2 * H;
    const s = schedule({ start: t, end: t + 7 * H });
    guide([{ title: 'Australia v South Africa - 1st Test, Day 1', start: t, end: t + 7.5 * H },
           { title: 'Australia v South Africa - 1st Test, Day 1', channel: 'other.au', start: t, end: t + 9 * H }]);
    const changes = engine.followGuide();
    assert.deepEqual(changes.map(c => [c.id, c.to]), [[s.id, t + 7.5 * H]]);
    const row = scheduled.getById(s.id);
    assert.equal(row.program_end, t + 7.5 * H);
    assert.equal(row.program_end_original, t + 7 * H);
    assert.deepEqual(engine.followGuide(), [], 'idempotent');
    scheduled.setStatus(s.id, 'cancelled');
});

test('DVR-2: a schedule whose channel identity has gone follows no guide, not the channel now at its old position', () => {
    const t = Date.now() + 2 * H;
    // pos_1 is Fox Cricket 501 (s501) now; this schedule was for a channel that has since gone.
    const s = scheduled.create({ title: 'Original Show', description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 'gone',
        channel_name: 'Gone Channel', channel_logo: null, program_start: t, program_end: t + H,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now() + n++ });
    guide([{ title: 'Unrelated replacement show', start: t, end: t + 2 * H }]); // same start: the renamed-slot rule would take it
    assert.deepEqual(engine.followGuide().filter(c => c.id === s.id), []);
    assert.equal(scheduled.getById(s.id).program_end, t + H);
    scheduled.setStatus(s.id, 'cancelled');
});

test('DVR-2: a due schedule whose channel identity has gone waits (#567) and records nothing', async () => {
    const now = Date.now();
    const s = scheduled.create({ title: 'Gone Show', description: null, source_id: A.id, channel_item_id: 'pos_1', channel_stable_id: 'gone',
        channel_name: 'Gone Channel', channel_logo: null, program_start: now - 1000, program_end: now + 60000,
        pre_buffer_min: 0, post_buffer_min: 0, created_by: 1, created_at: Date.now() + n++ });
    for (let i = 0; i < 20 && scheduled.getById(s.id).status === 'scheduled'; i++) { await engine.tick(); await sleep(20); }
    const row = scheduled.getById(s.id);
    assert.deepEqual([row.status, row.error], ['waiting', "The channel is missing from the provider's list."]);
    assert.ok(!engine.listActive().some(r => r.id === s.id), 'nothing captured from the channel now at pos_1');
});

test('a running recording outlives its old end when the guide extends it, and stops at the new one', async () => {
    const now = Date.now();
    const s = schedule({ start: now - 1000, end: now + 1200, title: 'Rain delay special' });
    for (let i = 0; i < 50 && scheduled.getById(s.id).status !== 'recording'; i++) { await engine.tick(); await sleep(40); }
    assert.equal(scheduled.getById(s.id).status, 'recording');

    guide([{ title: 'Rain delay special', start: now - 1000, end: now + 3200 }]);
    engine.followGuide();
    await sleep(2000);
    assert.equal(scheduled.getById(s.id).status, 'recording', 'still recording past the old end');
    for (let i = 0; i < 60 && scheduled.getById(s.id).status === 'recording'; i++) await sleep(50);
    assert.equal(scheduled.getById(s.id).status, 'completed', 'stopped at the new end');
    await finishedSegmented(s.id);
});

test('the hard stop re-reads the end when it fires (an end moved without a re-arm still counts)', async () => {
    const now = Date.now();
    const s = schedule({ start: now - 1000, end: now + 1000, title: 'Extra time' });
    for (let i = 0; i < 50 && scheduled.getById(s.id).status !== 'recording'; i++) { await engine.tick(); await sleep(40); }
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET program_end = ? WHERE id = ?').run(now + 2500, s.id);
    await sleep(1600);
    assert.equal(scheduled.getById(s.id).status, 'recording');
    for (let i = 0; i < 60 && scheduled.getById(s.id).status === 'recording'; i++) await sleep(50);
    assert.equal(scheduled.getById(s.id).status, 'completed');
    await finishedSegmented(s.id);
});

// 0442 (0440 Codex round 1, medium): an event stop decided against a later guide end was read uncapped after the guide
// corrected that end downwards, so with stale scores the hard stop ran past the current guide end + 4 h, and differed
// from the `stopsAt` the list gave.
test('#217: a guide extension, then a correction down while scores are stale: the stop and stopsAt agree, capped at the new end + 4 h', () => {
    const now = Date.now();
    const end = now + H;
    const s = schedule({ start: now - 30 * MIN, end, title: 'AFL: Collingwood v Carlton' });
    scheduled.setStatus(s.id, 'recording');
    guide([{ title: 'AFL: Collingwood v Carlton', start: now - 30 * MIN, end: end + 2 * H }]);
    engine.followGuide();
    assert.equal(scheduled.getById(s.id).program_end, end + 2 * H, 'the guide extended it');
    const OVERRUN_MAX = load('services/sportOverrun.mts').OVERRUN_MAX;
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET sport_game_id = ?, event_stop = ? WHERE id = ?')
        .run('espn:afl:corrected', end + 2 * H + OVERRUN_MAX, s.id); // the cap of the later end
    load('services/sportsDashboard.mts').store().ingest([{ id: 'espn:afl:corrected', league: 'AFL', title: 'Collingwood v Carlton',
        start: now - 30 * MIN, end: null, session: null, circuit: null, format: null, competitors: [],
        snapshot: { state: 'live', progress: {}, scores: null, situation: null } }], now - 20 * MIN); // stale
    guide([{ title: 'AFL: Collingwood v Carlton', start: now - 30 * MIN, end }]);
    engine.followGuide();
    assert.equal(scheduled.getById(s.id).program_end, end, 'the guide corrected it back');
    engine.followEvent(s.id, now);
    const row = scheduled.getById(s.id);
    const listed = engine.listScheduled().find(r => r.id === s.id);
    assert.equal(engine._stopTimeOf(row), end + OVERRUN_MAX, 'the stop: capped at the current end + 4 h');
    assert.equal(listed.stopsAt, engine._stopTimeOf(row), 'stopsAt is the stop');
    scheduled.setStatus(s.id, 'cancelled');
});
