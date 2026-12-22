const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// Codex on 4.4.0 (high; in every build before it too): a guide sync started the event list's rebuild and a rule pass at
// once, so the pass read the list from before the sync, or was swallowed by one already running. A game first listed
// minutes before it starts then waited for the next 15-minute pass, when it had started and could no longer be booked.
const sandbox = serverSandbox('late-listing');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const sportsEvents = load('services/sportsEvents.mts');
const rules = load('services/recordingRules.mts');
const dashboard = load('services/sportsDashboard.mts');
const sync = load('services/syncService.mts').default;
sync._fetchFeed = async () => ({ unchanged: false, file: null, contentType: '', commit() {}, discard() {} });

const M = 60e3, H = 60 * M;
let source;
const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = (n, start, a, b) => dashboard.store().ingest([{ id: `espn:australian-football/afl:${n}`, league: 'AFL', start, end: null, title: `${a} v ${b}`, session: null, circuit: null, format: null,
    competitors: [side(a), side(b)], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } }], Date.now());
const programme = (title, start) => ({ channelId: 'ff', start: new Date(start), stop: new Date(start + 3 * H), title, category: ['Sport', 'AFL'], flags: 8 });
const sync1 = (...programmes) => {
    sync._parseGuide = async function* () { yield { channels: [], programmes: [programme('Local News', Date.now() - H), ...programmes] }; };
    return sync.syncEpgFromUrl(source.id, 'http://guide.invalid/x.xml', { acceptSmaller: true });
};
const booked = async (title) => {
    const held = () => sqlite.getDb().prepare("SELECT title FROM scheduled_recordings WHERE status = 'scheduled'").all().map(s => s.title);
    for (const end = Date.now() + 10000; !held().includes(title) && Date.now() < end;) await new Promise(r => setTimeout(r, 25));
    return held().includes(title);
};

before(async () => {
    load('db/recordingsDb.mts').initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    sqlite.getDb().prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'Fox Footy', 'Sport', 1, 'ff', 'ff', 0, 'http://provider.invalid/1.ts')`).run(`${source.id}:pos_1`, source.id);
    sqlite.getDb().prepare("INSERT INTO recording_rules (kind, match, enabled, created_at) VALUES ('sport', 'AFL', 1, 1)").run();
});
after(async () => {
    await sportsEvents.idle();
    sportsEvents.shutdown();
    try { sqlite.getDb().close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

test('a game first listed ten minutes before it starts is booked by the sync that brings it', async () => {
    const start = Date.now() + 10 * M;
    game(1, start, 'Collingwood', 'Carlton');
    await sportsEvents.eventsFor({ now: Date.now() }); // the list from before the sync, as a running server has
    await rules.evaluate();
    await sync1(programme('AFL: Collingwood v Carlton', start));
    assert.ok(await booked('Collingwood v Carlton'));
});

test('and when the first rebuild of the list fails: the next one that is made, whoever asks for it', async () => {
    const { stubs } = sportsEvents, build = stubs.computeBuild, waits = stubs.retryList;
    for (const [n, a, b, by] of [[3, 'Fremantle', 'Essendon', 'the retry'], [4, 'Hawthorn', 'Melbourne', 'a request']]) {
        const start = Date.now() + 10 * M;
        game(n, start, a, b);
        let fails = 1;
        stubs.computeBuild = async (...args) => { if (fails-- > 0) throw new Error('the worker died'); return build(...args); };
        stubs.retryList = by === 'the retry' ? [100, 100, 100] : [60 * M, 60 * M, 60 * M];
        try {
            await sync1(programme(`AFL: ${a} v ${b}`, start));
            await sportsEvents.idle();
            if (by === 'a request') { await new Promise(r => setTimeout(r, 200)); await sportsEvents.scheduleRebuild(); }
            assert.ok(await booked(`${a} v ${b}`), by);
        } finally { stubs.computeBuild = build; stubs.retryList = waits; }
    }
});

test('and when a rule pass is already under way as the guide lands', async () => {
    const start = Date.now() + 10 * M;
    game(2, start, 'Sydney', 'Geelong');
    const real = sportsEvents.stubs.eventsFor;
    let first = true, release;
    const held = new Promise(r => { release = r; });
    sportsEvents.stubs.eventsFor = async (...args) => { const out = await real(...args); if (first) { first = false; await held; } return out; };
    try {
        const under = rules.evaluate();
        await sync1(programme('AFL: Sydney v Geelong', start));
        await sportsEvents.idle();
        release();
        await under;
        assert.ok(await booked('Sydney v Geelong'));
    } finally { release(); sportsEvents.stubs.eventsFor = real; }
});

// Codex on 4.4.0, round 4 (6, 8)
test('a game the season alone knows to have moved: its new listing is its game, not a replay, for the first pass after', async () => {
    const official = load('services/officialGames.mts'), d = sqlite.getDb(), old = Date.now() + 5 * H, moved = Date.now() + 40 * H;
    const card = { id: 'espn:australian-football/afl:9', league: 'AFL', start: old, end: null, title: 'Richmond v Brisbane', session: null, circuit: null, format: null,
        competitors: [side('Richmond'), side('Brisbane')], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } };
    const covered = (listed) => dashboard.store().putCoverage('AFL', { from: Date.now() - 36 * H, to: Date.now() + 72 * H, at: Date.now(), listed, teams: [] });
    const starts = () => d.prepare("SELECT program_start FROM scheduled_recordings WHERE status = 'scheduled' AND title LIKE 'Richmond%'").all().map(s => s.program_start);
    const twice = programme('AFL: Richmond v Brisbane', moved);
    for (const listed of [true, false]) { // the collector still has it at its old time; or has it listed no more
        for (const t of ['recording_rule_hits', 'scheduled_recordings', 'sport_games']) d.prepare(`DELETE FROM ${t}`).run();
        dashboard.store().ingest([card], Date.now());
        covered([card.id]);
        await sync1({ ...programme('AFL: Richmond v Brisbane', old), flags: 0 }, { ...twice, flags: 0 });
        await sportsEvents.idle(); await rules.evaluate({ fresh: true });
        assert.deepEqual(starts(), [old]);
        if (!listed) covered([]);
        official.tell(official.take(d, [official.factOf({ ...card, start: moved }, official.nextRead(d), true)], Date.now()));
        await rules.evaluate({ fresh: true });
        assert.deepEqual(starts(), [moved], listed ? 'listed' : 'not listed');
    }
});
