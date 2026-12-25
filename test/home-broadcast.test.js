const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// D-101 (Mark, 25 Dec 2026): Arsenal v Man Utd was recorded from NBC, whose listing began at kick-off, though Sky Sports Main
// Event had it in 4K, its listing beginning with the build-up. A game's home broadcast now comes first where it is HD or better.
const sandbox = serverSandbox('home-broadcast');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db.mts');
const sqlite = load('db/sqlite.mts');
const sportsEvents = load('services/sportsEvents.mts');
const dashboard = load('services/sportsDashboard.mts');
const prefs = load('services/sportPagePrefs.mts');
const rules = load('services/recordingRules.mts');
const home = load('services/homeBroadcast.mts');
const { scheduled, initSchema } = load('db/recordingsDb.mts');

const M = 60e3, H = 60 * M, KICK = Date.now() + 5 * H;
let source, user, d;
const moves = []; // each time a booking went to a home broadcast, or back
const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = (n, start, a, b, league = 'EPL', slug = 'soccer/eng.1') => dashboard.store().ingest([{ id: `espn:${slug}:${n}`, league, start, end: null, title: `${a} v ${b}`, session: null, circuit: null,
    format: null, competitors: [side(a), side(b)], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } }], Date.now());
const channel = (n, name, tvg, category = null) => d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
    VALUES (?, ?, ?, 'live', ?, ?, ?, ?, ?, 0, ?)`).run(`${source.id}:pos_${n}`, source.id, `pos_${n}`, name, category, n, `s${n}`, tvg, `http://provider.invalid/${n}.ts`);
const list = (tvg, title, from, to) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, '["Sport","Football"]', 8, null)`)
    .run(tvg, source.id, from, to, `Premier League: ${title}`);
const pass = async () => { sportsEvents.reset(); await rules.evaluate({ fresh: true }); };
const booked = (gameId) => scheduled.listUpcoming().filter(s => s.sport_game_id === gameId).map(s => s.channel_name);
const G = n => `espn:soccer/eng.1:${n}`;

before(async () => {
    console.log = line => { if (/home broadcast first/.test(line)) moves.push(line); };
    initSchema();
    d = sqlite.getDb();
    source = await db.sources.create({ type: 'm3u', name: 'Provider', url: 'http://provider.invalid/list.m3u' });
    d.prepare(`INSERT INTO categories (id, source_id, category_id, type, name) VALUES (?, ?, 'us', 'live', 'US| SPORTS')`).run(`${source.id}:us`, source.id);
    channel(1, 'NBC 4', 'nbc.us');
    channel(2, 'Sky Sports Main Event FHD', 'skysportsmainevent.uk', 'us'); // its provider files it under the US
    channel(3, 'Sky Sports Main Event UHD', 'skysportsmainevent.uk');
    channel(4, 'TNT Sports 1 SD', 'tntsports1.uk');
    channel(5, 'Mystery Event 4K', 'mystery');
    channel(6, 'Sky Sports Football HD', 'skysportsfootball.uk');
    user = await db.users.create({ username: 'mark', role: 'admin' });
    prefs.setFollows(user.id, { sports: [{ sport: 'Football', leagues: ['EPL'], teams: ['Arsenal', 'Chelsea', 'Everton', 'Fulham', 'Burnley', 'Brentford', 'Villa'] }] });
    for (const team of ['Arsenal', 'Chelsea', 'Everton', 'Fulham', 'Burnley', 'Brentford', 'Villa']) d.prepare(`INSERT INTO recording_rules (kind, match, sport, enabled, created_by, created_at) VALUES ('team', ?, 'Football', 1, ?, 1)`).run(team, user.id);
});
after(async () => {
    await sportsEvents.idle();
    sportsEvents.shutdown();
    try { d.close(); } catch { /* closed */ }
    removeSandbox(sandbox);
});

test('a Premier League game goes to Sky Sports in its best copy, not to the US channel listed from kick-off', async () => {
    game(1, KICK, 'Arsenal', 'Manchester United');
    list('nbc.us', 'Arsenal v Manchester United', KICK, KICK + 2 * H);
    list('mystery', 'Arsenal v Manchester United', KICK, KICK + 2 * H); // no country known: no preference, never a refusal
    list('skysportsmainevent.uk', 'Arsenal v Manchester United', KICK - 30 * M, KICK + 3 * H);
    await pass();
    assert.deepEqual(booked(G(1)), ['Sky Sports Main Event UHD']);
    const [ev] = (await sportsEvents.eventsFor({ hours: 24 })).events.filter(e => /Arsenal/.test(e.title));
    assert.deepEqual(ev.channels.map(c => c.name).slice(0, 2), ['Sky Sports Main Event UHD', 'Sky Sports Main Event FHD'], 'and is the first offered');
    assert.ok(ev.channels.every(c => !('homeFor' in c) && !('region' in c)), 'nothing new in an answer');
    const wire = JSON.parse((await sportsEvents.eventsResponse({ hours: 24, userId: user.id })).body).events.find(e => /Arsenal/.test(e.title));
    assert.equal(wire.channels[0].name, 'Sky Sports Main Event UHD', 'the answer the clients get is in the same order');
});

test('a home channel in SD, by its name or as measured, is no better than another', async () => {
    const at = KICK + 24 * H;
    game(2, at, 'Chelsea', 'Leeds');
    list('nbc.us', 'Chelsea v Leeds', at, at + 2 * H);
    list('tntsports1.uk', 'Chelsea v Leeds', at - 30 * M, at + 3 * H);
    await pass();
    assert.deepEqual(booked(G(2)), ['NBC 4']);
});

test('a repeat, the build-up alone or highlights on a home channel never take the place of the live game', async () => {
    const at = KICK + 30 * H;
    game(3, at, 'Everton', 'Wolves');
    list('nbc.us', 'Everton v Wolves', at, at + 2 * H);
    list('skysportsfootball.uk', 'Everton v Wolves', at - H, at - 5 * M); // the build-up
    list('skysportsfootball.uk', 'Everton v Wolves', at + H, at + 3 * H); // begins an hour in
    await pass();
    assert.deepEqual(booked(G(3)), ['NBC 4']);
    const next = KICK + 38 * H;
    game(8, next, 'Everton', 'Brighton');
    list('nbc.us', 'Everton v Brighton', next, next + 2 * H);
    list('skysportsmainevent.uk', 'Everton v Brighton', next - 10 * M, next + 50 * M); // over long before the game is
    await pass();
    assert.deepEqual(booked(G(8)), ['NBC 4']);
});

test('a booking moves to the home broadcast once it is listed, but not one a viewer changed, and that is not doubled', async () => {
    for (const [n, a, b, at, changed] of [[4, 'Fulham', 'Sunderland', KICK + 48 * H, false], [5, 'Burnley', 'Bournemouth', KICK + 55 * H, true]]) {
        game(n, at, a, b);
        list('nbc.us', `${a} v ${b}`, at, at + 2 * H);
        await pass();
        assert.deepEqual(booked(G(n)), ['NBC 4']);
        const id = scheduled.listUpcoming().find(s => s.sport_game_id === G(n)).id;
        if (changed) d.prepare('UPDATE schedule_rule_made SET changed = 1 WHERE schedule_id = ?').run(id);
        list('skysportsfootball.uk', `${a} v ${b}`, at - 30 * M, at + 3 * H);
        await pass();
        await pass();
        assert.deepEqual(booked(G(n)), [changed ? 'NBC 4' : 'Sky Sports Football HD']);
    }
});

test('a home broadcast that would clash with another booking is not taken: a preference never costs a recording', async () => {
    const at = KICK + 12 * H;
    game(6, at, 'Brentford', 'Newcastle');
    list('nbc.us', 'Brentford v Newcastle', at, at + 2 * H);
    list('skysportsfootball.uk', 'Brentford v Newcastle', at - 30 * M, at + 3 * H);
    scheduled.create({ title: 'A film', description: null, source_id: source.id, channel_item_id: 'pos_5', channel_stable_id: 's5', channel_name: 'Mystery Event 4K', channel_logo: null,
        program_start: at - 3 * H, program_end: at - 20 * M, pre_buffer_min: 0, post_buffer_min: 0, created_by: user.id, created_at: 5 });
    moves.length = 0;
    await pass();
    assert.deepEqual([booked(G(6)), moves], [['NBC 4'], []]);
});

// The independent review of the first version (four highs, 25 Dec): the preference took room another recording needed. One slot here.
const film = (from, to, at = Date.now()) => scheduled.create({ title: 'A film', description: null, source_id: source.id, channel_item_id: 'pos_5', channel_stable_id: 's5', channel_name: 'Mystery Event 4K',
    channel_logo: null, program_start: from, program_end: to, pre_buffer_min: 0, post_buffer_min: 0, created_by: user.id, created_at: at });
const lost = () => load('services/recordingSchedules.mts').listScheduled().filter(s => s.beatenBy).map(s => s.title);
const fresh = () => { for (const t of ['scheduled_recordings', 'recording_rule_hits', 'schedule_rule_made', 'epg_programs', 'channel_measurements']) d.prepare(`DELETE FROM ${t}`).run(); };
const row = n => scheduled.listUpcoming().find(s => s.sport_game_id === G(n));

test('a game that has no booking yet, of a later rule or later in the pass, keeps its room; one listed later gets it back', async () => {
    for (const late of [false, true]) {
        fresh();
        const at = KICK + (late ? 40 : 10) * H, n = late ? 22 : 20;
        game(n, at, 'Arsenal', 'Spurs');
        game(n + 1, at + 165 * M, 'Chelsea', 'Hull');
        list('nbc.us', 'Arsenal v Spurs', at, at + 2 * H);
        list('skysportsfootball.uk', 'Arsenal v Spurs', at - 30 * M, at + 3 * H);
        if (late) { await pass(); assert.deepEqual(booked(G(n)), ['Sky Sports Football HD']); }
        const id = late && row(n).id;
        list('nbc.us', 'Chelsea v Hull', at + 165 * M, at + 285 * M);
        for (let i = 0; i < 3; i++) await pass();
        assert.deepEqual([booked(G(n)), booked(G(n + 1)), lost()], [['NBC 4'], ['NBC 4'], []], late ? 'listed later' : 'at once');
        if (late) assert.equal(row(n).id, id, 'the same booking, moved back');
    }
});

test('two bookings that could each move, but not both: neither loses', async () => {
    fresh();
    const at = KICK + 15 * H;
    game(24, at, 'Fulham', 'Luton');
    game(25, at + 150 * M, 'Everton', 'Stoke');
    list('nbc.us', 'Fulham v Luton', at, at + 2 * H);
    list('nbc.us', 'Everton v Stoke', at + 150 * M, at + 270 * M);
    await pass();
    const ids = [row(24).id, row(25).id];
    list('skysportsfootball.uk', 'Fulham v Luton', at - 30 * M, at + 140 * M);
    list('skysportsmainevent.uk', 'Everton v Stoke', at + 133 * M, at + 5 * H);
    for (let i = 0; i < 3; i++) await pass();
    assert.deepEqual([row(24).id, row(25).id], ids);
    assert.deepEqual(lost(), []);
    assert.ok([24, 25].some(n => /Sky/.test(booked(G(n))[0])), 'one of them moved');
});

test('a booking on the home channel keeps its place when the guide shifts a little or a lot, or the channel begins to fail', async () => {
    fresh();
    const at = KICK + 34 * H;
    game(26, at, 'Burnley', 'Derby');
    list('nbc.us', 'Burnley v Derby', at, at + 2 * H);
    list('skysportsfootball.uk', 'Burnley v Derby', at - 30 * M, at + 3 * H);
    await pass();
    const { id, created_at: made } = row(26);
    assert.ok(row(26).guide_id !== undefined && row(26).channel_name === 'Sky Sports Football HD');
    film(at + H, at + 4 * H, made + 1000); // booked after it, so it waits for it
    const same = async why => { await pass(); await pass(); assert.deepEqual([booked(G(26)), row(26).id, row(26).created_at, lost()], [['Sky Sports Football HD'], id, made, ['A film']], why); };
    await same('a clash with one booked later');
    d.prepare("UPDATE epg_programs SET start_time = start_time - 300000 WHERE channel_id = 'skysportsfootball.uk'").run();
    await same('5 minutes');
    d.prepare("UPDATE epg_programs SET start_time = start_time - 1500000 WHERE channel_id = 'skysportsfootball.uk'").run();
    await same('30 minutes');
    assert.equal(row(26).program_start, at - 60 * M, 'and follows it');
    load('services/channelMeasurements.mts').record({ sourceId: source.id, key: 's6', height: 480, fps: 25, kbps: 900, measuredAt: Date.now(), source: 'audit' });
    await same('measured in SD since');
});

test('listings that start at the same time: the home one is weighed too, never booked at another game\'s cost', async () => {
    fresh();
    const at = KICK + 20 * H;
    game(30, at, 'Arsenal', 'Watford');
    game(31, at + 165 * M, 'Chelsea', 'Norwich');
    list('mystery', 'Arsenal v Watford', at, at + 2 * H); // in 4K, so the one a rule books first
    list('skysportsfootball.uk', 'Arsenal v Watford', at, at + 3 * H);
    list('nbc.us', 'Chelsea v Norwich', at + 165 * M, at + 285 * M);
    await pass();
    assert.deepEqual([booked(G(30)), booked(G(31)), lost()], [['Mystery Event 4K'], ['NBC 4'], []]);
});

test('a game on air that is recorded only while nothing else is due keeps its time, found before or after the home booking', async () => {
    for (const later of [false, true]) {
        fresh();
        const now = Date.now(), n = later ? 34 : 32, on = () => list('mystery', later ? 'Villa v Reading' : 'Villa v Bolton', now - 60 * M, now + 45 * M);
        game(n, now - 60 * M, 'Villa', later ? 'Reading' : 'Bolton');
        game(n + 1, now + 60 * M, 'Arsenal', later ? 'Millwall' : 'Cardiff');
        if (!later) on();
        list('nbc.us', later ? 'Arsenal v Millwall' : 'Arsenal v Cardiff', now + 60 * M, now + 3 * H);
        list('skysportsfootball.uk', later ? 'Arsenal v Millwall' : 'Arsenal v Cardiff', now + 30 * M, now + 4 * H);
        await pass();
        if (later) { assert.deepEqual(booked(G(n + 1)), ['Sky Sports Football HD']); on(); }
        for (let i = 0; i < 3; i++) await pass();
        assert.deepEqual([booked(G(n)), booked(G(n + 1))], [['Mystery Event 4K'], ['NBC 4']], later ? 'after' : 'before');
    }
});

test('a home broadcast joined on air, not started yet: a small guide shift books it no second time', async () => {
    fresh();
    const now = Date.now();
    game(40, now - 30 * M, 'Villa', 'Oxford');
    list('skysportsfootball.uk', 'Villa v Oxford', now - 60 * M, now + 120 * M);
    await pass();
    const joined = scheduled.listUpcoming().map(s => s.id);
    assert.equal(joined.length, 1);
    assert.ok(scheduled.isJoin(joined[0]));
    d.prepare('UPDATE epg_programs SET start_time = start_time + 300000').run();
    await pass();
    await pass();
    assert.deepEqual(scheduled.listUpcoming().map(s => s.id), joined);
});

test('a broadcast on air that goes on longer than it was to is not cut short by a home booking\'s build-up', async () => {
    fresh();
    const now = Date.now();
    game(41, now - 60 * M, 'Villa', 'Wigan');
    game(42, now + 90 * M, 'Arsenal', 'Barnet');
    list('mystery', 'Villa v Wigan', now - 60 * M, now + 45 * M);
    list('nbc.us', 'Arsenal v Barnet', now + 90 * M, now + 210 * M);
    list('skysportsfootball.uk', 'Arsenal v Barnet', now + 55 * M, now + 4 * H);
    for (let i = 0; i < 2; i++) await pass();
    assert.deepEqual([booked(G(41)), booked(G(42))], [['Mystery Event 4K'], ['Sky Sports Football HD']]);
    d.prepare("UPDATE scheduled_recordings SET status = 'recording', event_stop = ? WHERE sport_game_id = ?").run(now + 65 * M, G(41));
    await pass();
    assert.deepEqual([booked(G(41)), booked(G(42))], [['Mystery Event 4K'], ['NBC 4']]);
});

test('a broadcast being recorded that both listings would cut short is not cut shorter by the home one', async () => {
    for (const later of [false, true]) {
        fresh();
        const now = Date.now(), n = later ? 45 : 43, arsenal = later ? 'Arsenal v Stoke' : 'Arsenal v Hull';
        const sky = () => list('skysportsfootball.uk', arsenal, now + 55 * M, now + 4 * H);
        game(n, now - 60 * M, 'Villa', later ? 'Luton' : 'Walsall');
        game(n + 1, now + 90 * M, 'Arsenal', later ? 'Stoke' : 'Hull');
        list('mystery', later ? 'Villa v Luton' : 'Villa v Walsall', now - 60 * M, now + 45 * M);
        list('nbc.us', arsenal, now + 90 * M, now + 210 * M);
        if (!later) sky();
        await pass();
        assert.equal(booked(G(n)).length, 1);
        d.prepare("UPDATE scheduled_recordings SET status = 'recording', event_stop = ? WHERE sport_game_id = ?").run(now + 100 * M, G(n));
        if (later) sky();
        for (let i = 0; i < 3; i++) await pass();
        assert.deepEqual([booked(G(n)), booked(G(n + 1))], [['Mystery Event 4K'], ['NBC 4']], later ? 'home listed later' : 'home booked first');
    }
});

test('the home listing goes from the guide: the same booking goes back, before one booked since', async () => {
    fresh();
    const at = KICK + 44 * H;
    game(36, at, 'Burnley', 'Preston');
    list('nbc.us', 'Burnley v Preston', at, at + 2 * H);
    list('skysportsfootball.uk', 'Burnley v Preston', at - 30 * M, at + 3 * H);
    await pass();
    const { id, created_at: made } = row(36);
    film(at + H, at + 4 * H, made + 1000);
    d.prepare("DELETE FROM epg_programs WHERE channel_id = 'skysportsfootball.uk'").run();
    await pass();
    assert.deepEqual([booked(G(36)), row(36).id, row(36).created_at, lost()], [['NBC 4'], id, made, ['A film']]);
});

test('a home booking whose listing has begun, still waiting to start, is not taken off it', async () => {
    fresh();
    const now = Date.now();
    game(37, now + 25 * M, 'Fulham', 'Barnsley');
    list('nbc.us', 'Fulham v Barnsley', now + 25 * M, now + 145 * M);
    list('skysportsfootball.uk', 'Fulham v Barnsley', now + 10 * M, now + 3 * H);
    await pass();
    assert.deepEqual(booked(G(37)), ['Sky Sports Football HD']);
    d.prepare("UPDATE scheduled_recordings SET status = 'waiting'").run();
    sportsEvents.reset();
    await rules.evaluate({ fresh: true, now: now + 15 * M });
    assert.deepEqual(booked(G(37)), ['Sky Sports Football HD']);
});

/** Three providers of one connection each while `fn` runs; `link(key, i)`: that channel is on the first or second backup too. */
async function threeProviders(fn) {
    const backups = [];
    for (const n of [1, 2]) backups.push(await db.sources.create({ type: 'm3u', name: `Backup ${n}`, url: `http://backup${n}.invalid/list.m3u`, role: 'backup', priority: n }));
    for (const s of [source, ...backups]) d.prepare('INSERT INTO provider_accounts (source_id, max_connections, ok) VALUES (?, 1, 1) ON CONFLICT(source_id) DO UPDATE SET max_connections = 1').run(s.id);
    try {
        await fn((key, i) => d.prepare(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at)
            VALUES (?, ?, ?, ?, 'exact', 'auto', 1, 100, 1)`).run(source.id, key, backups[i].id, `b${key}`));
    } finally {
        for (const table of ['channel_links', 'provider_accounts']) d.prepare(`DELETE FROM ${table}`).run();
        for (const b of backups) await db.sources.delete(b.id);
    }
}

test('a booking that loses a clash where it is goes to the home broadcast when both then record, and not when it would lose there too', async () => {
    // as on the live server, 25 Dec 2026: the US channels on the first provider alone, Sky on all
    await threeProviders(async (link) => {
        for (const [n, linked] of [[80, false], [81, true]]) {
            fresh();
            const at = KICK + (n - 60) * H;
            if (linked) for (const key of ['s2', 's3']) for (const i of [0, 1]) link(key, i);
            game(n, at, 'Arsenal', 'Palace');
            film(at - H, at + 2 * H, 5);
            list('nbc.us', 'Arsenal v Palace', at, at + 2 * H);
            await pass();
            const { id } = row(n);
            assert.deepEqual([booked(G(n)), lost().length], [['NBC 4'], 1], 'it loses to the one booked first');
            list('skysportsmainevent.uk', 'Arsenal v Palace', at - 15 * M, at + 2 * H);
            for (let i = 0; i < 2; i++) await pass();
            assert.deepEqual([booked(G(n)), row(n).id, lost().length], linked ? [['Sky Sports Main Event UHD'], id, 0] : [['NBC 4'], id, 1], linked ? 'both record' : 'no gain: it stays');
        }
    });
});

test('a booking is not moved over one that is beaten by it only together with another that never records', async () => {
    await threeProviders(async (link) => {
        fresh();
        const at = KICK + 22 * H, book = (title, item, from, to, created) => scheduled.create({ title, description: null, source_id: source.id, channel_item_id: `pos_${item}`, channel_stable_id: `s${item}`, channel_name: title,
            channel_logo: null, program_start: at + from * M, program_end: at + to * M, pre_buffer_min: 0, post_buffer_min: 0, created_by: user.id, created_at: created });
        game(88, at, 'Arsenal', 'Burnley');
        for (const [key, i] of [['s1', 0], ['s5', 1], ['s4', 1]]) link(key, i);
        list('nbc.us', 'Arsenal v Burnley', at, at + 2 * H);
        await pass();
        const later = Date.now() + H;
        book('First', 5, -60, 60, 5);
        book('Never', 4, -90, 110, later); // loses to the first
        book('Last', 2, 60, 240, later + 1); // on the first provider alone, which the game's booking leaves free
        list('skysportsfootball.uk', 'Arsenal v Burnley', at - 5 * M, at + 2 * H); // on that provider alone too
        for (let i = 0; i < 2; i++) await pass();
        assert.deepEqual(booked(G(88)), ['NBC 4']);
    });
});

test('a booking goes back from the home broadcast when that lets another record, whatever else is lost either way', async () => {
    await threeProviders(async (link) => {
        fresh();
        const at = KICK + 24 * H, book = (title, item, from, to, created) => scheduled.create({ title, description: null, source_id: source.id, channel_item_id: `pos_${item}`, channel_stable_id: `s${item}`, channel_name: title,
            channel_logo: null, program_start: at + from * M, program_end: at + to * M, pre_buffer_min: 0, post_buffer_min: 0, created_by: user.id, created_at: created });
        game(89, at, 'Arsenal', 'Sunderland');
        link('s1', 1);
        list('skysportsfootball.uk', 'Arsenal v Sunderland', at - 15 * M, at + 170 * M);
        await pass();
        assert.deepEqual(booked(G(89)), ['Sky Sports Football HD']);
        const later = Date.now() + H;
        book('Freed', 5, 135, 290, later + 2);
        book('Lost', 4, 15, 350, later + 3); // to the game wherever it is
        book('Other', 1, 260, 325, later + 1);
        list('nbc.us', 'Arsenal v Sunderland', at, at + 155 * M);
        for (let i = 0; i < 2; i++) await pass();
        assert.deepEqual([booked(G(89)), lost()], [['NBC 4'], ['Lost']]);
    });
});

test('a booking moves neither home nor back when one that records only because another does not would then be lost', async () => {
    // one connection; times from kick-off. The first show wins each clash it is in, so what it beats never begins and holds nobody (#575)
    const cases = [
        ['one the game itself beats', false, [['Before', -180, -15, 30, 5], ['After', 115, 240, 0, H]], [-15, 120]],
        ['one beaten by another that loses', false, [['Before', -60, 5, 0, 5], ['Middle', -30, 180, 0, H], ['After', 125, 240, 0, 2 * H]], [10, 150]],
        ['one that will lose, but holds the game until then', false, [['Winner', 240, 420, 0, 5], ['Loser', 150, 300, 0, 6]], [-30, 180]],
        ['going back from the home broadcast', true, [['Before', -120, -10, 0, 5], ['After', 130, 240, 0, H]], [-30, 150]]
    ];
    for (const [i, [why, starts, shows, sky]] of cases.entries()) {
        fresh();
        const at = KICK + (25 + 8 * i) * H, n = 82 + i, t = m => at + m * M;
        game(n, at, 'Arsenal', 'Reading');
        const book = ([title, from, to, late, created], j) => scheduled.create({ title, description: null, source_id: source.id, channel_item_id: `pos_${[5, 4, 2][j]}`, channel_stable_id: `s${[5, 4, 2][j]}`, channel_name: title, channel_logo: null,
            program_start: t(from), program_end: t(to), pre_buffer_min: 0, post_buffer_min: late, created_by: user.id, created_at: created < H ? created : Date.now() + created });
        const home = () => list('skysportsfootball.uk', 'Arsenal v Reading', t(sky[0]), t(sky[1]));
        if (starts) home(); else shows.forEach(book);
        list('nbc.us', 'Arsenal v Reading', at, t(starts ? 150 : 120));
        await pass();
        const was = starts ? 'Sky Sports Football HD' : 'NBC 4';
        assert.deepEqual(booked(G(n)), [was], why);
        if (starts) shows.forEach(book); else home();
        assert.ok(lost().length, `${why}: a clash`);
        for (let k = 0; k < 3; k++) await pass();
        assert.deepEqual(booked(G(n)), [was], why);
    }
});

test('a booking is not moved over one that seems lost only to a booking whose own winner has recorded', async () => {
    fresh();
    const at = KICK + 20 * H, t = m => at + m * M;
    game(87, at, 'Arsenal', 'Wrexham');
    list('nbc.us', 'Arsenal v Wrexham', at, t(120));
    await pass();
    const book = (title, item, from, to, created) => scheduled.create({ title, description: null, source_id: source.id, channel_item_id: `pos_${item}`, channel_stable_id: `s${item}`, channel_name: title, channel_logo: null,
        program_start: t(from), program_end: t(to), pre_buffer_min: 0, post_buffer_min: 0, created_by: user.id, created_at: created });
    const later = Date.now() + H, won = book('Won', 5, -300, -240, 5), held = book('Held', 4, -270, -100, 6);
    book('Next', 2, -150, -20, later);
    d.prepare("UPDATE scheduled_recordings SET status = 'completed' WHERE id = ?").run(won.id ?? won);
    d.prepare("UPDATE scheduled_recordings SET status = 'waiting', clash_winner = ? WHERE id = ?").run(won.id ?? won, held.id ?? held);
    list('skysportsfootball.uk', 'Arsenal v Wrexham', t(-60), t(120));
    for (let i = 0; i < 2; i++) await pass();
    assert.deepEqual(booked(G(87)), ['NBC 4']);
});

test('a booking on a provider switched off since stays where it is (D-88)', async () => {
    fresh();
    const at = KICK + 50 * H, p2 = await db.sources.create({ type: 'm3u', name: 'Second', url: 'http://second.invalid/list.m3u' });
    d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, sort_order, stable_id, tvg_id, is_hidden, stream_url)
        VALUES (?, ?, 'pos_1', 'live', 'CBS Event', 9, 'z1', 'cbs.us', 0, 'http://second.invalid/1.ts')`).run(`${p2.id}:pos_1`, p2.id);
    game(38, at, 'Everton', 'Swansea');
    list('cbs.us', 'Everton v Swansea', at, at + 2 * H);
    await pass();
    assert.deepEqual(booked(G(38)), ['CBS Event']);
    d.prepare("UPDATE app_sources SET data = json_set(data, '$.enabled', json('false')) WHERE id = ?").run(p2.id);
    list('skysportsfootball.uk', 'Everton v Swansea', at - 30 * M, at + 3 * H);
    await pass();
    assert.deepEqual(booked(G(38)), ['CBS Event']);
});

test('a home slot that is another game\'s is passed over: the game is still booked elsewhere', async () => {
    fresh();
    const at = KICK + 26 * H;
    game(28, at, 'Brentford', 'Leeds');
    list('nbc.us', 'Brentford v Leeds', at, at + 2 * H);
    list('skysportsfootball.uk', 'Brentford v Leeds', at - 30 * M, at + 3 * H);
    const other = scheduled.create({ title: 'Another game', description: null, source_id: source.id, channel_item_id: 'pos_6', channel_stable_id: 's6', channel_name: 'Sky Sports Football HD', channel_logo: null,
        program_start: at - 30 * M, program_end: at - 5 * M, pre_buffer_min: 0, post_buffer_min: 0, created_by: user.id, created_at: Date.now() });
    d.prepare('UPDATE scheduled_recordings SET sport_game_id = ? WHERE id = ?').run(G(999), other.id);
    await pass();
    await pass();
    assert.deepEqual(booked(G(28)), ['NBC 4']);
});

test('of two showings already on, with as much of the game left, the home one is joined', async () => {
    fresh();
    const at = Date.now() - 30 * M;
    game(7, at, 'Villa', 'Ipswich');
    list('nbc.us', 'Villa v Ipswich', at, at + 2 * H);
    list('skysportsfootball.uk', 'Villa v Ipswich', at - 30 * M, at + 2.5 * H);
    await pass();
    assert.deepEqual(booked(G(7)), ['Sky Sports Football HD']);
});

test('which country is home: only where there is one, and only British clubs in Europe', () => {
    assert.deepEqual(['EPL', 'NFL', 'AFL', 'F1', 'Cricket', 'La Liga', 'Sport', null].map(l => home.homeOf(l, [])), ['UK', 'US', 'AU', null, null, null, null, null]);
    const { stubs } = load('services/sportsFixtures.mts'), real = stubs.teamsOf;
    stubs.teamsOf = league => (league === 'EPL' ? [{ displayName: 'Arsenal', shortDisplayName: 'Arsenal' }] : []);
    try {
        assert.equal(home.homeOf('Champions League', ['Real Madrid v Arsenal']), 'UK');
        assert.equal(home.homeOf('Champions League', ['Real Madrid v Bayern Munich']), null);
    } finally { stubs.teamsOf = real; }
});

test('a channel\'s country: its name, then its guide id, then its groups where they agree; below HD, failing or blank counts for none', () => {
    assert.equal(home.regionFrom('UK: Sky Sports F1', 'x.us', ['US| SPORT']), 'UK');
    assert.equal(home.regionFrom('Sky Sports F1', 'skysportsf1.uk', ['US| SPORT', 'CA| SPORT']), 'UK');
    assert.equal(home.regionFrom('Sky Sports F1', null, ['US| SPORT', 'UK| SPORT']), null);
    assert.equal(home.regionFrom('Sky Sports F1', null, ['UK| SPORT', 'Sport']), 'UK');
    assert.equal(home.regionFrom('Event 12', null, [undefined]), null);
    const uk = { region: 'UK' };
    assert.deepEqual([{ ...uk }, { ...uk, quality: 'SD' }, { ...uk, quality: 'UHD', measured: { label: 'SD' } }, { ...uk, quality: 'SD', measured: { label: '720' } }, { ...uk, health: 'flaky' }, { ...uk, health: 'blank' }]
        .map(home.countsFor), ['UK', null, null, 'UK', null, null]);
});

// Mark, 25 Dec 2026: "the location based selection should work the same for both recording and live play"
const front = load('services/sportFront.mts'), league = load('services/sportPageLeague.mts');
const card = async (id, now = Date.now()) => {
    sportsEvents.reset();
    const page = await front.front({ userId: user.id, now, events: () => sportsEvents.eventsResponse({ reach: true, userId: user.id, now }), ended: leagues => sportsEvents.endedEvents({ leagues, userId: user.id, now }) });
    return page.games.find(g => g.id === id);
};
const onPage = async (g, now = Date.now()) => {
    const events = await sportsEvents.leagueEvents({ league: 'EPL', from: g.start - 6 * H, to: g.start + 6 * H, userId: user.id, now, ended: true });
    return (league.channelsForGames([g], events, { now, observedAt: now }).get(g.id) || []).map(c => c.name);
};
const names = list => list.map(c => c.name);

test('watching and recording choose the same channel for a game, on the front page and the league page', async () => {
    fresh();
    const now = Date.now(), at = now + 20 * M;
    game(50, at, 'Arsenal', 'Ipswich');
    list('nbc.us', 'Arsenal v Ipswich', at, at + 2 * H);
    list('mystery', 'Arsenal v Ipswich', at, at + 2 * H);
    list('skysportsmainevent.uk', 'Arsenal v Ipswich', at - 10 * M, at + 3 * H);
    await pass();
    const c = await card(G(50));
    assert.deepEqual(booked(G(50)), ['Sky Sports Main Event UHD']);
    assert.equal(c.channels[0].name, 'Sky Sports Main Event UHD');
    assert.equal((await onPage({ id: G(50), league: 'EPL', start: at, competitors: [side('Arsenal'), side('Ipswich')] }))[0], 'Sky Sports Main Event UHD');
    assert.ok(c.channels.every(ch => !('region' in ch) && !('homeFor' in ch)), 'no country is sent');
});

test('listings a page joins from several guide events: the home one is still first', async () => {
    fresh();
    const now = Date.now(), at = now + 30 * M;
    game(51, at, 'Arsenal', 'Luton');
    list('mystery', 'Arsenal v Luton', at - 70 * M, at - 5 * M); // the studio, a guide event of its own
    list('nbc.us', 'Arsenal v Luton', at, at + 2 * H);
    list('skysportsfootball.uk', 'Luton Town v Arsenal FC', at, at + 3 * H);
    const c = await card(G(51));
    assert.ok(c && c.channels.length >= 1);
    // what is on air goes first, so there is something to watch; once the game is on, the home broadcast does
    const later = await card(G(51), at + 5 * M);
    assert.equal(later.channels[0].name, 'Sky Sports Football HD');
});

test('a home channel that shows the game only later does not take Watch from the one that has it now', async () => {
    fresh();
    const now = Date.now(), at = now - 10 * M;
    game(52, at, 'Arsenal', 'Derby');
    list('nbc.us', 'Arsenal v Derby', at, at + 2 * H);
    list('skysportsfootball.uk', 'Arsenal v Derby', at + 30 * M, at + 3 * H); // joined late
    assert.equal((await card(G(52), now)).channels[0].name, 'NBC 4');
    fresh();
    game(53, at, 'Arsenal', 'Hull');
    list('mystery', 'Arsenal v Hull', at, at + 2 * H);
    list('skysportsfootball.uk', 'Arsenal v Hull', at + 90 * M, at + 3.5 * H); // a delayed showing
    sportsEvents.reset();
    const { events } = await sportsEvents.eventsFor({ reach: true, now });
    assert.deepEqual(events.filter(e => /Hull/.test(e.title)).map(e => e.channels[0].name)[0], 'Mystery Event 4K', 'in the guide\'s own list too');
});

test('the order a page gives a game\'s channels', () => {
    const at = Date.now(), ch = (id, start, end) => ({ sourceId: 1, id, stableId: id, name: id, start, end });
    home.remember([{ channels: [{ ...ch('sky'), region: 'UK', quality: 'HD' }, { ...ch('sd'), region: 'UK', quality: 'SD' }, { ...ch('nbc'), region: 'US', quality: 'UHD' }] }]);
    const g = { league: 'EPL', start: at, title: 'Arsenal v Leeds' }, order = (channels, now, of = g) => home.forGame(of, channels, now).map(c => c.id);
    const nbc = ch('nbc', at, at + 2 * H), sky = ch('sky', at - 30 * M, at + 3 * H), sd = ch('sd', at, at + 2 * H);
    assert.deepEqual(order([nbc, sd, sky], at - H), ['sky', 'nbc', 'sd'], 'below HD is no home broadcast');
    for (const build of [[nbc, ch('sky', at - 60 * M, at)], [ch('sky', at - 60 * M, at), nbc]]) {
        assert.deepEqual(order(build, at - 90 * M), ['nbc', 'sky'], 'the build-up alone is not the game');
        assert.deepEqual(order(build, at - 30 * M), ['sky', 'nbc'], 'but all there is to watch now');
        assert.deepEqual(order(build.map(c => (c === nbc ? { ...nbc, start: at - 40 * M } : c)), at - 30 * M), ['nbc', 'sky']);
    }
    assert.deepEqual(order([{ ...sky, end: at + 4 * H, guideEnd: at + 2 * H, overrun: true }, { ...nbc, end: at + 5 * H }], at + 3 * H), ['sky', 'nbc'], 'home, gone on past its listing');
    assert.deepEqual(order([{ ...nbc, start: at - 30 * M }, ch('who', at, at + 2 * H), ch('sky', at, at + 2 * H)], at - 20 * M), ['nbc', 'sky', 'who'], 'of those to come, home first');
    assert.deepEqual(order([{ ...nbc, start: at - 40 * M }, ch('sky', at, at + 2 * H)], at - 20 * M), ['nbc', 'sky'], 'on air before still to come');
    assert.deepEqual(order([nbc, sky], at, { ...g, league: 'F1' }), ['nbc', 'sky'], 'no one home');
    assert.deepEqual(order([nbc, ch('who', at, at + 2 * H)], at), ['nbc', 'who'], 'no country known');
});

test('a league page puts the home broadcast first though its listing is a guide event of its own', () => {
    const at = Date.now(), ch = (id, region) => ({ sourceId: 1, id, stableId: id, name: id, quality: 'HD', region, start: at, end: at + 2 * H });
    const nbc = ch('nbc', 'US'), sky = ch('sky', 'UK'), event = (id, title, c) => ({ id, kind: 'event', league: 'EPL', title, aliases: [], start: at, end: at + 2 * H, live: true, channels: [c] });
    const events = [event('a', 'Arsenal v Leeds', nbc), event('b', 'Leeds v Arsenal', sky)];
    home.remember(events);
    const g = { id: G(60), league: 'EPL', start: at, status: 'live', competitors: [side('Arsenal'), side('Leeds')] };
    assert.deepEqual(league.channelsForGames([g], events, { now: at, observedAt: at }).get(G(60)).map(c => c.name), ['sky', 'nbc']);
});

test('a home listing of the build-up alone is not first to watch either, nor one that has ended', async () => {
    fresh();
    const now = Date.now(), at = now + 60 * M;
    game(61, at, 'Arsenal', 'Wolves');
    list('skysportsfootball.uk', 'Arsenal v Wolves', at - 45 * M, at);
    list('mystery', 'Arsenal v Wolves', at - 30 * M, at + 132 * M);
    await pass();
    assert.deepEqual(booked(G(61)), ['Mystery Event 4K']);
    assert.equal((await card(G(61))).channels[0].name, 'Mystery Event 4K', 'the card');
    assert.equal((await onPage({ id: G(61), league: 'EPL', start: at, competitors: [side('Arsenal'), side('Wolves')] }))[0], 'Mystery Event 4K', 'the page');
    const { events } = await sportsEvents.eventsFor({ reach: true, now });
    assert.equal(events.find(e => /Wolves/.test(e.title)).channels[0].name, 'Mystery Event 4K', 'the guide\'s own list');
    fresh();
    const kick = now - 125 * M;
    game(62, kick, 'Arsenal', 'Forest');
    list('skysportsfootball.uk', 'Arsenal v Forest', kick, kick + 120 * M);
    list('mystery', 'Arsenal v Forest', kick, kick + 150 * M);
    assert.equal((await card(G(62))).channels[0].name, 'Mystery Event 4K', 'still on air');
});

test('a home channel that lists the build-up and the game one after the other is on the page with the game', async () => {
    fresh();
    const now = Date.now(), at = now - 30 * M;
    game(63, at, 'Arsenal', 'Bournemouth');
    list('skysportsfootball.uk', 'Arsenal v Bournemouth', at - 60 * M, at);
    list('skysportsfootball.uk', 'Arsenal v Bournemouth', at, at + 150 * M);
    list('nbc.us', 'Arsenal v Bournemouth', at, at + 120 * M);
    sportsEvents.reset();
    const g = { id: G(63), league: 'EPL', start: at, competitors: [side('Arsenal'), side('Bournemouth')] };
    assert.equal((await onPage({ ...g, status: 'live' }))[0], 'Sky Sports Football HD', 'on air');
    assert.equal((await onPage({ ...g, status: 'scheduled' }, at - 90 * M))[0], 'Sky Sports Football HD', 'before');
    assert.equal((await card(G(63))).channels[0].name, 'Sky Sports Football HD', 'the card');
    for (const before of [10 * H, 90 * M, 30 * M]) assert.equal((await card(G(63), at - before)).channels[0].name, 'Sky Sports Football HD', `the card, ${before / M} min before`);
    // half an hour before: its build-up is what there is to watch, in a competition with a home or without
    const events = await sportsEvents.leagueEvents({ league: 'EPL', from: at - 6 * H, to: at + 6 * H, userId: user.id, now: at - 30 * M, ended: true });
    for (const of of ['EPL', 'La Liga']) {
        const first = league.channelsForGames([{ ...g, league: of, status: 'scheduled' }], events.map(e => ({ ...e, league: of })), { now: at - 30 * M, observedAt: at - 30 * M }).get(G(63))
            .find(c => c.name === 'Sky Sports Football HD' || of === 'EPL');
        assert.deepEqual([first.name, first.start, first.end], ['Sky Sports Football HD', at - 60 * M, at], of);
    }
});

test('an event channel\'s long block does not put the home broadcast behind it; a short listing on air can be watched', () => {
    const at = Date.now(), ch = (id, region, from, to) => ({ sourceId: 1, id, stableId: id, name: id, quality: 'HD', region, start: at + from * M, end: at + to * M });
    const sky = ch('sky', 'UK', -30, 150);
    for (const block of [ch('block', null, -5, 360), ch('block', null, -30, 690)]) assert.deepEqual(home.homeFirst('EPL', ['Arsenal v Leeds'], [block, sky], c => c).map(c => c.id), ['sky', 'block']);
    const nbc = ch('nbc', 'US', -30, 80), late = ch('sky', 'UK', 0, 150);
    home.remember([{ channels: [nbc, late] }]);
    assert.deepEqual(home.forGame({ league: 'EPL', start: at, title: 'Arsenal v Leeds' }, [late, nbc], at - 10 * M).map(c => c.id), ['nbc', 'sky']);
});

test('late in a game, a home channel listed for the build-up alone is not taken for the game by its overrun', async () => {
    fresh();
    const now = Date.now(), at = now - 118 * M;
    game(64, at, 'Arsenal', 'Sunderland');
    list('skysportsfootball.uk', 'Arsenal v Sunderland', at - 45 * M, at);
    list('mystery', 'Arsenal v Sunderland', at - 30 * M, at + 135 * M);
    sportsEvents.reset();
    assert.equal((await onPage({ id: G(64), league: 'EPL', start: at, status: 'live', competitors: [side('Arsenal'), side('Sunderland')] }))[0], 'Mystery Event 4K');
});

test('a channel in another language than its country\'s own is no home broadcast, to watch or to record', async () => {
    fresh();
    const now = Date.now(), at = now + 3 * H, id = 'espn:football/nfl:70';
    prefs.setFollows(user.id, { sports: [{ sport: 'American football', leagues: ['NFL'], teams: [] }] });
    channel(20, 'US: FOX DEPORTES HD', 'FoxDeportes.us');
    channel(21, 'US: FOX', 'fox.us');
    const show = (tvg, from) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, 'NFL: Los Angeles Rams at Seattle Seahawks', '["Sport","American Football"]', 8, null)`)
        .run(tvg, source.id, from, at + 4 * H);
    game(70, at, 'Seattle Seahawks', 'Los Angeles Rams', 'NFL', 'football/nfl');
    d.prepare("INSERT INTO recording_rules (kind, match, enabled, created_by, created_at) VALUES ('sport', 'NFL', 1, ?, 1)").run(user.id);
    show('FoxDeportes.us', at - 30 * M);
    show('skysportsmainevent.uk', at); // nearest kick-off, so what a rule books first
    await pass();
    assert.deepEqual(booked(id), ['Sky Sports Main Event UHD'], 'Spanish only: no preference');
    const order = async () => { sportsEvents.reset(); return (await sportsEvents.eventsFor({ reach: true, now })).events.find(e => /Seahawks/.test(e.title)).channels.map(c => c.name); };
    assert.equal((await order())[0], 'Sky Sports Main Event UHD');
    show('fox.us', at - 20 * M);
    await pass();
    assert.deepEqual(booked(id), ['US: FOX'], 'the English one is the home broadcast');
    assert.equal((await order())[0], 'US: FOX');
});

test('a rule\'s booking made on a Spanish channel before that was read keeps its place when it leaves it', async () => {
    channel(22, 'FOX DEPORTES 2 HD', 'foxdeportes2', 'us'); // its country from its group alone
    for (const [n, tvg, name, host, guest] of [[71, 'FoxDeportes.us', 'US: FOX DEPORTES HD', 'Chicago Bears', 'Green Bay Packers'],
        [72, 'foxdeportes2', 'FOX DEPORTES 2 HD', 'Dallas Cowboys', 'New York Giants']]) {
        fresh();
        const at = KICK + (n - 11) * H, id = `espn:football/nfl:${n}`;
        game(n, at, host, guest, 'NFL', 'football/nfl');
        const show = (tvg, from) => d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data) VALUES (?, ?, ?, ?, ?, '["Sport","Football"]', 8, null)`)
            .run(tvg, source.id, from, at + 4 * H, `NFL: ${guest} at ${host}`);
        show(tvg, at - 30 * M);
        await pass();
        assert.deepEqual(booked(id), [name], 'all there is');
        const was = scheduled.listUpcoming().find(s => s.sport_game_id === id);
        film(at + H, at + 4 * H, was.created_at + 1);
        show('skysportsmainevent.uk', at); // nearest kick-off: what the rule wants without a home broadcast
        await pass();
        const is = scheduled.listUpcoming().find(s => s.sport_game_id === id);
        assert.deepEqual([is.channel_name, is.id, is.created_at, lost()], ['Sky Sports Main Event UHD', was.id, was.created_at, ['A film']]);
    }
});

test('which names and guide ids say another language', () => {
    for (const [name, tvg] of [['US: Telemundo 47', null], ['US| NBC UNIVERSO', null], ['US: Univisión', null], ['UniMás HD', null], ['TUDN', 'tudn.us'], ['CBS Sports en Español', null], ['US: FOX', 'FoxDeportes.us'],
        ['beIN Sports Ñ', null], ['ESPNÑ', null], ['US: FOX SAP', null], ['US: FOX [ES]', null], ['TUDNxtra', null], ['US: Azteca America', null], ['US: AZTECA 54', null], ['US: ESPN (ESP)', null], ['MLB Network [Spanish]', null], ['CA: RDS 2', null], ['CA: TVA Sports', null], ['BBC ALBA', null]]) assert.equal(home.otherLanguage(name, tvg), true, name);
    for (const [name, tvg] of [['US: FOX', 'fox.us'], ['NCAA Aztec Athletics', null], ['US: ESPN HD', 'espn.us'], ['US: ESPNU', null], ['Universal Sports', null], ['Sky Sports Main Event', 'skysportsmainevent.uk'], ['CA: TSN 1', null], ['US: NFL Network', null], ['Platinum Sports', null], ['ESPN 2', '']])
        assert.equal(home.otherLanguage(name, tvg), false, name);
});
