const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #409: stopping a sport (or one competition) left the bookings its team rules had already made for it (up to 72 h
// ahead), so games still recorded after "Stopped following". Now the account's own team rules' bookings there that
// have not started are cancelled (never a viewer's booking, another account's rule, or one in a competition still
// followed), and following it again books them afresh on the rules' next pass. The old code cancels none.
const sandbox = serverSandbox('sport-stop');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true);
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sportsEvents = load('services/sportsEvents.mts');
const dashboard = load('services/sportsDashboard.mts');
const prefs = load('services/sportPagePrefs.mts');
const rules = load('services/recordingRules.mts');
const { scheduled, initSchema } = load('db/recordingsDb.mts');

const H = 60 * 60 * 1000;
const NOW = Date.now();
let source, server, base, mark, jo;

const side = (name) => ({ id: name.toLowerCase(), name, aliases: [name], logo: null });
const game = (id, league, start, a, b) => ({ id, league, start, end: null, title: `${a} v ${b}`, session: null, circuit: null, format: null,
    competitors: [side(a), side(b)], snapshot: { state: 'scheduled', progress: {}, scores: null, situation: null } });
const BOTH = { sports: [{ sport: 'Australian football', leagues: ['AFL', 'AFLW'], teams: ['Collingwood'] }] };

before(async () => {
    initSchema();
    source = await db.sources.create({ type: 'm3u', name: 'Strong8K', url: 'http://provider.invalid/get.php?username=u&password=p' });
    const d = sqlite.getDb();
    const item = d.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, sort_order, stable_id, tvg_id, is_hidden, stream_url)
                            VALUES (?, ?, ?, 'live', ?, 'Sport', ?, ?, ?, 0, ?)`);
    item.run(`${source.id}:pos_1`, source.id, 'pos_1', 'Fox Footy', 1, 'ff', 'ff', 'http://provider.invalid/1.ts');
    item.run(`${source.id}:pos_2`, source.id, 'pos_2', 'Fox Footy 2', 2, 'ff2', 'ff2', 'http://provider.invalid/2.ts');
    const prog = d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const sport = '["Sport"]';
    prog.run('ff', source.id, NOW + 2 * H, NOW + 5 * H, 'AFL: Collingwood v Carlton', sport, 8, null);
    prog.run('ff', source.id, NOW + 40 * H, NOW + 43 * H, 'AFLW: Collingwood v Carlton', sport, 8, null);
    prog.run('ff2', source.id, NOW + 60 * H, NOW + 63 * H, 'AFL: Richmond v Geelong', sport, 8, null);
    // Codex on 1113: a channel of their own for the three findings' games
    item.run(`${source.id}:pos_3`, source.id, 'pos_3', 'Fox Footy 3', 3, 'ff3', 'ff3', 'http://provider.invalid/3.ts');
    prog.run('ff3', source.id, NOW + 10 * H, NOW + 13 * H, 'AFL: Essendon v Hawthorn', sport, 8, null);
    prog.run('ff3', source.id, NOW + 30 * H, NOW + 33 * H, 'AFL: Sydney v Fremantle', sport, 8, null);
    prog.run('ff3', source.id, NOW + 50 * H, NOW + 53 * H, 'AFL: Adelaide v Brisbane', sport, 8, null);

    mark = await db.users.create({ username: 'mark', role: 'admin' });
    jo = await db.users.create({ username: 'jo', role: 'user' });
    mark.token = auth.generateToken(mark);
    jo.token = auth.generateToken(jo);
    prefs.setFollows(mark.id, BOTH);
    prefs.setFollows(jo.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Richmond'] }] });
    dashboard.store().ingest([game('espn:australian-football/afl:1', 'AFL', NOW + 2 * H + 10 * 60000, 'Collingwood', 'Carlton'),
        game('aflw:9', 'AFLW', NOW + 40 * H, 'Collingwood', 'Carlton'),
        game('espn:australian-football/afl:3', 'AFL', NOW + 60 * H, 'Richmond', 'Geelong'),
        game('espn:australian-football/afl:4', 'AFL', NOW + 10 * H, 'Essendon', 'Hawthorn'),
        game('espn:australian-football/afl:5', 'AFL', NOW + 30 * H, 'Sydney', 'Fremantle'),
        game('espn:australian-football/afl:6', 'AFL', NOW + 50 * H, 'Adelaide', 'Brisbane')], NOW - 1000);

    const app = express();
    app.use(express.json());
    app.use('/api/recordings', auth.streamAuth, load('routes/recordings.mts').default);
    app.use('/api/sports', auth.streamAuth, load('routes/sports.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    server?.closeAllConnections?.();
    server?.close();
    try { sportsEvents.shutdown(); } catch { /* never started */ }
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

async function call(who, method, route, body) {
    const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${who.token}` },
        body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch { /* none */ }
    return { status: res.status, body: json };
}
// the cancel runs once the follow change has committed: poll (CI runs every file at once)
async function until(check, what) {
    for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(r => setTimeout(r, 20)); }
    assert.fail(`timed out waiting for ${what}`);
}
const status = (id) => scheduled.getById(id)?.status;
// Codex fix check on 1118: which rule's pass inserted the booking (schedule_rule_made), or null
const madeBy = (id) => sqlite.getDb().prepare('SELECT rule_id FROM schedule_rule_made WHERE schedule_id = ?').get(id)?.rule_id ?? null;
const pendingOf = (ruleId) => scheduled.listUpcoming().filter(s => s.rule_id === ruleId && ['scheduled', 'waiting'].includes(s.status));

test('#409: stopping a competition, then the sport, cancels the account\'s own team rules\' pending bookings there; following again rebooks', async () => {
    const markRule = await call(mark, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Collingwood', sport: 'Australian football' });
    assert.equal(markRule.status, 201, JSON.stringify(markRule.body));
    const joRule = await call(jo, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Richmond', sport: 'Australian football' });
    assert.equal(joRule.status, 201, JSON.stringify(joRule.body));
    const [afl, aflw] = pendingOf(markRule.body.id).sort((a, b) => a.program_start - b.program_start);
    assert.deepEqual([afl?.program_start, aflw?.program_start], [NOW + 2 * H, NOW + 40 * H], 'the AFL and the AFLW game are booked');
    const [joGame] = pendingOf(joRule.body.id);
    assert.equal(joGame?.program_start, NOW + 60 * H, 'Jo\'s rule books the Richmond game');
    // a viewer's own booking of an AFL game, made by hand: never a rule's
    const manual = await call(mark, 'POST', '/api/recordings/schedule', { sourceId: source.id, channelItemId: 'pos_2', channelName: 'Fox Footy 2',
        title: 'Footy Classic', programStart: NOW + 20 * H, programEnd: NOW + 22 * H, gameId: 'espn:australian-football/afl:1' });
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
    // Codex fix check on 1118: the rule pass marks the bookings it inserts; a booking made by hand is not marked
    assert.deepEqual([afl, aflw, joGame].map(s => madeBy(s.id)), [markRule.body.id, markRule.body.id, joRule.body.id]);
    assert.equal(madeBy(manual.body.id), null);
    assert.ok(!('rule_made' in scheduled.getById(afl.id)), 'no schedule row (so no answer) changes shape');

    // Mark stops following the AFL (keeps the AFLW)
    const one = await call(mark, 'PUT', '/api/sports/follows', { sports: [{ sport: 'Australian football', leagues: ['AFLW'], teams: ['Collingwood'] }] });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    await until(() => status(afl.id) === 'cancelled', 'the AFL booking to be cancelled');
    await until(() => scheduled.getById(afl.id).rule_id === null, 'the cancelled booking to be let go by its rule');
    assert.equal(status(aflw.id), 'scheduled', 'the AFLW game, a competition still followed, stays');
    assert.equal(status(joGame.id), 'scheduled', 'another account\'s rule\'s AFL booking stays');
    assert.equal(status(manual.body.id), 'scheduled', 'a booking made by hand stays');

    // then the whole sport
    const none = await call(mark, 'PUT', '/api/sports/follows', { sports: [] });
    assert.equal(none.status, 200, JSON.stringify(none.body));
    await until(() => status(aflw.id) === 'cancelled', 'the AFLW booking to be cancelled');
    await until(() => scheduled.getById(aflw.id).rule_id === null, 'the cancelled booking to be let go by its rule');
    assert.equal(status(joGame.id), 'scheduled');
    assert.equal(status(manual.body.id), 'scheduled');
    assert.ok(rules.get(markRule.body.id), 'the rule itself stays (dormant until a competition is followed again)');

    // Undo: following again books both games afresh on the rules' next pass
    assert.equal((await call(mark, 'PUT', '/api/sports/follows', BOTH)).status, 200);
    sportsEvents.reset();
    await rules.evaluate({ fresh: true });
    assert.deepEqual(pendingOf(markRule.body.id).map(s => s.program_start).sort((a, b) => a - b), [NOW + 2 * H, NOW + 40 * H]);
    assert.ok(pendingOf(markRule.body.id).every(s => ![afl.id, aflw.id].includes(s.id)), 'new bookings, the cancelled ones left as they were');
});

test('#409: a recording under way is never stopped by stopping its sport', async () => {
    const markRule = rules.list().find(r => r.kind === 'team' && r.match === 'Collingwood');
    const [first, second] = pendingOf(markRule.id).sort((a, b) => a.program_start - b.program_start);
    assert.ok(first && second);
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'recording' WHERE id = ?`).run(first.id);
    assert.equal((await call(mark, 'PUT', '/api/sports/follows', { sports: [] })).status, 200);
    await until(() => status(second.id) === 'cancelled', 'the pending one to be cancelled');
    assert.equal(status(first.id), 'recording');
    assert.equal(scheduled.getById(first.id).rule_id, markRule.id);
});

// Codex on 1113: an account that follows the AFL, with a token
async function account(username, team) {
    const u = await db.users.create({ username, role: 'user' });
    u.token = auth.generateToken(u);
    prefs.setFollows(u.id, { sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: [team] }] });
    return u;
}
// stops following everything, then lets the sweep (the listener's, and one more run of it) finish
async function stopAll(who) {
    assert.equal((await call(who, 'PUT', '/api/sports/follows', { sports: [] })).status, 200);
    await rules.followsStopped(who.id);
    await new Promise(r => setTimeout(r, 100));
}
const activeOfGame = (gameId) => scheduled.listUpcoming().filter(s => s.sport_game_id === gameId && ['scheduled', 'waiting'].includes(s.status));

test('Codex on 1113 (high): another account\'s booking in the exact slot, found (not made) by a team rule, is never cancelled by its maker\'s unfollow', async () => {
    const kim = await account('kim', 'Hawthorn');
    const sam = await account('sam', 'Essendon');
    // Kim books the slot by hand, without the game
    const manual = await call(kim, 'POST', '/api/recordings/schedule', { sourceId: source.id, channelItemId: 'pos_3', channelName: 'Fox Footy 3',
        title: 'Kim\'s footy', programStart: NOW + 10 * H, programEnd: NOW + 13 * H });
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
    const samRule = await call(sam, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Essendon', sport: 'Australian football' });
    assert.equal(samRule.status, 201, JSON.stringify(samRule.body));
    assert.equal(pendingOf(samRule.body.id).length, 0, 'found, not booked a second time');
    assert.equal(activeOfGame('espn:australian-football/afl:4').length, 0, 'and Kim\'s booking is not linked to the game: its end stays as Kim set it');
    assert.equal(madeBy(manual.body.id), null, 'found, not made: never marked');
    await stopAll(sam);
    assert.equal(status(manual.body.id), 'scheduled', 'Kim\'s booking stays');
});

test('Codex on 1113 (high): a booking another account\'s rule still wants stays (now that rule\'s) when its maker stops following', async () => {
    const ann = await account('ann', 'Sydney');
    const ben = await account('ben', 'Fremantle');
    const annRule = await call(ann, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Sydney', sport: 'Australian football' });
    assert.equal(annRule.status, 201, JSON.stringify(annRule.body));
    const benRule = await call(ben, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Fremantle', sport: 'Australian football' });
    assert.equal(benRule.status, 201, JSON.stringify(benRule.body));
    const [shared] = pendingOf(annRule.body.id);
    assert.equal(shared?.sport_game_id, 'espn:australian-football/afl:5', 'Ann\'s rule books the game; Ben\'s finds it');
    assert.equal(pendingOf(benRule.body.id).length, 0);

    await stopAll(ann);
    assert.equal(status(shared.id), 'scheduled', 'the game still records for Ben');
    assert.equal(scheduled.getById(shared.id).rule_id, benRule.body.id, 'Ben\'s rule\'s now');
    assert.equal(madeBy(shared.id), benRule.body.id, 'made-by moves with it (Codex check on 1121: one transaction)');
    sportsEvents.reset();
    await rules.evaluate({ fresh: true });
    assert.equal(activeOfGame('espn:australian-football/afl:5').length, 1, 'one booking of the game after the next pass');

    // and when Ben stops too, nobody wants it: cancelled
    await stopAll(ben);
    assert.equal(status(shared.id), 'cancelled');
});

test('#547: a rule that is off when a booking is cancelled by an unfollow books the game once it is on', async () => {
    const pat = await account('pat', 'Geelong'), id = 'espn:australian-football/afl:7', start = NOW + 70 * H;
    dashboard.store().ingest([game(id, 'AFL', start, 'Geelong', 'Melbourne')], Date.now() - 1000);
    sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
        SELECT channel_id, source_id, ?, ?, 'AFL: Geelong v Melbourne', categories, flags, data FROM epg_programs WHERE title LIKE 'AFL: Richmond%' LIMIT 1`).run(start, start + 3 * H);
    sportsEvents.reset();
    const team = await call(pat, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Geelong', sport: 'Australian football' });
    const one = await call(pat, 'POST', '/api/recordings/rules', { kind: 'game', gameId: id });
    const [booked] = activeOfGame(id);
    assert.equal(booked?.rule_id, team.body.id);
    await call(pat, 'PUT', `/api/recordings/rules/${one.body.id}`, { enabled: false });
    await stopAll(pat);
    assert.equal(status(booked.id), 'cancelled');
    await call(pat, 'PUT', `/api/recordings/rules/${one.body.id}`, { enabled: true });
    assert.deepEqual(activeOfGame(id).map(s => s.rule_id), [one.body.id]);
    await call(pat, 'DELETE', `/api/recordings/rules/${one.body.id}`);
});

// The scores hold a few days of games: the competition of one they lack was not known, and its booking stayed
test('#547: the booking of a game only the fixtures hold, or nothing does, goes when its own competition is unfollowed', async () => {
    const d = sqlite.getDb(), kay = await account('kay', 'Hobart');
    const follow = (...leagues) => ({ sports: [{ sport: 'Australian football', leagues, teams: ['Hobart'] }] });
    prefs.setFollows(kay.id, follow('AFL', 'AFLW'));
    const games = [['aflw:547', 'AFLW', 12], ['espn:australian-football/afl:547', 'AFL', 16], ['espn:australian-football/afl:548', 'AFL', 25]];
    dashboard.store().ingest(games.map(([id, league, h]) => game(id, league, NOW + h * H, 'Hobart', 'Launceston')), Date.now() - 1000);
    for (const [, league, h] of games) d.prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories, flags, data)
        SELECT channel_id, source_id, ?, ?, ?, categories, flags, data FROM epg_programs WHERE title LIKE 'AFL: Richmond%' LIMIT 1`).run(NOW + h * H, NOW + (h + 3) * H, `${league}: Hobart v Launceston`);
    sportsEvents.reset();
    const rule = await call(kay, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Hobart', sport: 'Australian football' });
    const left = () => games.map(([id]) => activeOfGame(id).length);
    assert.deepEqual(left(), [1, 1, 1]);
    d.prepare(`DELETE FROM sports_dashboard_catalog WHERE id LIKE '%:547'`).run();
    d.prepare(`DELETE FROM sport_games WHERE id = 'espn:australian-football/afl:547'`).run();
    assert.equal(dashboard.store().game('aflw:547'), null);
    const stop = async (...still) => { prefs.setFollows(kay.id, follow(...still)); await rules.followsStopped(kay.id); await new Promise(r => setTimeout(r, 100)); };
    await stop('AFL');
    assert.deepEqual(left(), [0, 1, 1], 'the AFLW game alone');
    await stop('AFLW');
    assert.deepEqual(left(), [0, 0, 0]);
    await call(kay, 'DELETE', `/api/recordings/rules/${rule.body.id}`);
});

test('Codex on 1113 (medium): a booking waiting for a provider past its nominal start, inside its window, is cancelled', async () => {
    const lee = await account('lee', 'Adelaide');
    const leeRule = await call(lee, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Adelaide', sport: 'Australian football' });
    assert.equal(leeRule.status, 201, JSON.stringify(leeRule.body));
    const [booked] = pendingOf(leeRule.body.id);
    assert.ok(booked, 'Lee\'s rule books the game');
    // the game has begun, and the recorder is still waiting for a free provider
    sqlite.getDb().prepare(`UPDATE scheduled_recordings SET status = 'waiting', program_start = ?, program_end = ? WHERE id = ?`)
        .run(NOW - 30 * 60000, NOW + 2 * H, booked.id);
    await stopAll(lee);
    assert.equal(status(booked.id), 'cancelled');
});

// Codex R2 on 1116 (high) and its fix check (high): a build before 1116 that found a booking in the exact slot could take
// it (stamp its rule_id), so a viewer's own booking can carry their own team rule's rule_id and created_by: on a database
// upgraded to 3.14.0, and again on one rolled back to an older build and upgraded once more. Only a row the rule pass
// inserted has an entry in schedule_rule_made naming its rule (written with the insert; never backfilled, never written by
// an older build), and only such a row is cancelled by an unfollow.
test('Codex R2 on 1116 (high): a viewer\'s booking taken by their own team rule (before 3.14.0, or after a rollback) is never cancelled by their unfollow', async () => {
    const viv = await account('viv', 'Melbourne');
    const vivRule = await call(viv, 'POST', '/api/recordings/rules', { kind: 'team', match: 'Melbourne', sport: 'Australian football' });
    assert.equal(vivRule.status, 201, JSON.stringify(vivRule.body));
    // Viv's one-off booking (made by hand), then an older build's rule pass adopts it: rule_id stamped, nothing else
    const adopted = (title, at) => {
        const s = scheduled.create({ title, description: null, source_id: source.id, channel_item_id: 'pos_3', channel_name: 'Fox Footy 3',
            channel_logo: null, program_start: at, program_end: at + 2 * H, pre_buffer_min: 0, post_buffer_min: 0,
            created_by: viv.id, created_at: Date.now() });
        sqlite.getDb().prepare('UPDATE scheduled_recordings SET rule_id = ? WHERE id = ? AND rule_id IS NULL').run(vivRule.body.id, s.id);
        return s.id;
    };
    const beforeUpgrade = adopted('Viv\'s footy', NOW + 15 * H);
    // the upgrade's first start (the schema step runs again: no backfill)
    const recordingsDb = load('db/recordingsDb.mts');
    recordingsDb.__resetInitForTests();
    recordingsDb.initSchema();
    // a rollback to an older build: it adopts another of Viv's one-off bookings, made after the upgrade; then 3.14.0 again
    const afterRollback = adopted('Viv\'s other footy', NOW + 18 * H);
    recordingsDb.__resetInitForTests();
    recordingsDb.initSchema();
    assert.equal(madeBy(beforeUpgrade), null);
    assert.equal(madeBy(afterRollback), null);
    // Codex check on 1121 (high): a booking this build's rule pass made (the insert writes its made-by entry); during a
    // rollback the viewer moves it (the older build clears rule_id) and the rule adopts it again (rule_id stamped back):
    // the database drops the entry on the first change, so it is not the rule's own making any more
    const insert = (title, at) => scheduled.create({ title, description: null, source_id: source.id, channel_item_id: 'pos_3',
        channel_name: 'Fox Footy 3', channel_logo: null, program_start: at, program_end: at + 2 * H, pre_buffer_min: 0,
        post_buffer_min: 0, created_by: viv.id, created_at: Date.now(), rule_id: vivRule.body.id }).id;
    const movedBack = insert('Viv\'s rule\'s footy, moved', NOW + 21 * H);
    const own = insert('Viv\'s rule\'s footy', NOW + 24 * H);
    assert.deepEqual([madeBy(movedBack), madeBy(own)], [vivRule.body.id, vivRule.body.id]);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET rule_id = NULL WHERE id = ?').run(movedBack);
    sqlite.getDb().prepare('UPDATE scheduled_recordings SET rule_id = ? WHERE id = ? AND rule_id IS NULL').run(vivRule.body.id, movedBack);
    assert.equal(madeBy(movedBack), null, 'the move dropped it, and the adoption does not bring it back');
    await stopAll(viv);
    assert.equal(status(movedBack), 'scheduled', 'the viewer\'s moved booking, adopted again by an older build, stays');
    assert.equal(status(own), 'cancelled', 'the rule\'s own booking is cancelled');
    assert.equal(status(beforeUpgrade), 'scheduled', 'the booking adopted before 3.14.0 stays');
    assert.equal(status(afterRollback), 'scheduled', 'the booking adopted by an older build after a rollback stays');
});
