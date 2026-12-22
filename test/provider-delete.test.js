const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');

// A provider is deleted only by the admin, who is told first what is on it and nowhere else (#15, providerRemoval.mts). The real
// routes on rows written here: Old was the primary and is a backup now, Main took over from it.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-provider-delete-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.env.PIGTV_DB_BACKUPS = '0';
const load = p => require(path.join(sandbox, 'server', p));
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;
const promotion = load('services/providerPromotion.mts');

let server, base, token, viewerToken, admin, viewer, provider, providerBase, answer = null, synced = [];
const realLog = console.log, realWarn = console.warn, realError = console.error, realSwitched = sync.syncSwitched;
const HOUR = 3600e3;

before(async () => {
    console.log = () => {}; console.warn = () => {}; console.error = () => {};
    sync.syncSwitched = async (id) => { synced.push(id); };
    provider = http.createServer(async (req, res) => { res.end(await answer()); });
    provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
    providerBase = `http://127.0.0.1:${provider.address().port}`;
    admin = await db.users.create({ username: 'owner', role: 'admin' });
    viewer = await db.users.create({ username: 'viewer', role: 'viewer' });
    token = auth.generateToken(admin); viewerToken = auth.generateToken(viewer);
    load('db/recordingsDb.mts').initSchema();
    promotion.ensure(sqlite.getDb());
    const app = express();
    app.use(express.json());
    app.use('/api/sources', load('routes/sources.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    Object.assign(console, { log: realLog, warn: realWarn, error: realError });
    sync.syncSwitched = realSwitched;
    for (const s of [server, provider]) { s.closeAllConnections(); await new Promise(r => s.close(r)); }
    try { sqlite.getDb().close(); } catch { /* closed */ }
    fs.rmSync(sandbox, { recursive: true, force: true });
});
afterEach(() => {
    synced = [];
    for (const t of ['app_sources', 'playlist_items', 'channel_numbers', 'favorites', 'epg_mappings', 'recording_rules', 'recording_rule_hits', 'scheduled_recordings', 'recordings', 'channel_links',
        'backup_channels', 'lineup_left', 'recording_moves', 'provider_switch', 'sync_status', 'epg_state', 'meta']) run(`DELETE FROM ${t}`);
});

const api = async (method, url, as = token) => {
    const res = await fetch(`${base}/api/sources/${url}`, { method, headers: { Authorization: `Bearer ${as}` } });
    return { status: res.status, body: await res.json() };
};
const run = (sql, ...args) => sqlite.getDb().prepare(sql).run(...args);
const q = (sql, ...args) => sqlite.getDb().prepare(sql).all(...args);
const count = (table, id) => q(`SELECT COUNT(*) AS n FROM ${table} WHERE source_id = ?`, id)[0].n;
const preview = async (id) => (await api('GET', `${id}/delete-preview`)).body;
const ids = async () => (await db.sources.getAll()).map(s => [s.id, s.role]);

const channel = (src, key, name) => run(`INSERT INTO playlist_items (id, source_id, item_id, type, name, stable_id) VALUES (?, ?, ?, 'live', ?, ?)`, `${src}:${key}`, src, key.slice(1), name, key);
const spare = (src, stream, name) => run('INSERT INTO backup_channels (source_id, stream_id, name, url_data, updated_at) VALUES (?, ?, ?, ?, 1)', src, stream, name, '{}');
const star = (src, key, user = admin.id) => run(`INSERT INTO favorites (user_id, source_id, item_id, item_type, stable_id) VALUES (?, ?, ?, 'channel', ?)`, user, src, key.slice(1), key);
const link = (from, key, to, stream) => run(`INSERT INTO channel_links (primary_source_id, primary_key, backup_source_id, backup_stream_id, method, status, rank, score, updated_at) VALUES (?, ?, ?, ?, 'auto', 'auto', 1, 0, 0)`, from, key, to, stream);
const book = (src, title, status = 'scheduled', rule = null) => run(`INSERT INTO scheduled_recordings (title, source_id, channel_item_id, channel_stable_id, channel_name, program_start, program_end, status, rule_id, created_at)
    VALUES (?, ?, '100', 's100', 'Sport 1', ?, ?, ?, ?, 1)`, title, src, Date.now() + HOUR, Date.now() + 2 * HOUR, status, rule).lastInsertRowid;
const rule = (src, match) => run(`INSERT INTO recording_rules (kind, match, source_id, channel_item_id, channel_stable_id, channel_name, created_at) VALUES ('series', ?, ?, '100', 's100', 'Sport 1', 1)`, match, src).lastInsertRowid;

/** Main (s1, s2) is the primary; Old (streams 100, 101, 102) was it before. Sport 1 is starred on both. */
async function changedOver() {
    const main = await db.sources.create({ type: 'xtream', name: 'Main', url: 'http://main.invalid', username: 'u', password: 'p' });
    const old = await db.sources.create({ type: 'xtream', name: 'Old', url: 'http://old.invalid', username: 'u', password: 'p', role: 'backup', priority: 1 });
    channel(main.id, 's1', 'Sport 1'); channel(main.id, 's2', 'News');
    spare(old.id, '100', 'Sport 1'); spare(old.id, '101', 'News HD'); spare(old.id, '102', 'Darts');
    link(main.id, 's1', old.id, '100'); link(main.id, 's2', old.id, '101');
    star(old.id, 's100'); star(main.id, 's1');
    return { main, old };
}

test('nothing is on the old provider alone: it is deleted when asked, with its rows, and what moved stays', async () => {
    const { main, old } = await changedOver();
    book(main.id, 'The final'); rule(main.id, 'A series');
    const report = await preview(old.id);
    assert.deepEqual([report.clear, report.role, report.next, report.favourites.count], [true, 'backup', null, 0]);
    assert.equal((await api('DELETE', `${old.id}`)).status, 200);
    assert.deepEqual(await ids(), [[main.id, 'primary']]);
    for (const t of ['favorites', 'backup_channels']) assert.equal(count(t, old.id), 0, t);
    assert.deepEqual(['favorites', 'recording_rules', 'scheduled_recordings'].map(t => count(t, main.id)), [1, 1, 1]);
    assert.deepEqual(q('SELECT * FROM channel_links'), []);
    assert.deepEqual(synced, [], 'the primary is as it was');
});

test('what is only on the old provider is named, and it is not deleted without the answer to exactly that', async () => {
    const { main, old } = await changedOver();
    star(old.id, 's102'); star(old.id, 's100', viewer.id); // the viewer has it on Old alone
    const series = rule(old.id, 'A series');
    book(old.id, 'The final'); book(old.id, 'A series', 'waiting', series); book(old.id, 'Over', 'completed'); book(old.id, 'Not wanted', 'cancelled');
    run('INSERT INTO channel_numbers (source_id, channel_key, item_id, number, last_seen) VALUES (?, ?, ?, 104, 1)', old.id, 's104', '104');
    run(`INSERT INTO lineup_left (to_source_id, from_source_id, old_key, new_key, user_id, show, created_at, name) VALUES (?, ?, 's104', 's4', 0, 0, ?, 'Golf')`, main.id, old.id, Date.now());
    const report = await preview(old.id);
    assert.deepEqual([report.clear, report.favourites, report.seriesRules, report.bookings, report.channels], [false, { count: 2, names: ['Darts', 'Sport 1'] },
        { count: 1, names: ['A series'] }, { count: 2, names: ['The final', 'A series'] }, { count: 1, names: ['Golf'] }]);

    const unasked = await api('DELETE', `${old.id}`);
    assert.deepEqual([unasked.status, unasked.body.code, unasked.body.report], [409, 'still_on_it', report]);
    const later = book(old.id, 'Booked while the question was open');
    assert.equal((await api('DELETE', `${old.id}?losing=${report.token}`)).status, 409, 'more is on it than was asked about');
    assert.deepEqual([count('favorites', old.id), count('recording_rules', old.id), q(`SELECT id FROM scheduled_recordings WHERE status = 'cancelled'`).length], [3, 1, 1], 'nothing was touched');

    assert.equal((await api('DELETE', `${old.id}?losing=${(await preview(old.id)).token}`)).status, 200);
    assert.deepEqual(await ids(), [[main.id, 'primary']]);
    assert.deepEqual([count('favorites', old.id), count('recording_rules', old.id), q(`SELECT status, COUNT(*) AS n FROM scheduled_recordings GROUP BY status ORDER BY status`)],
        [0, 0, [{ status: 'cancelled', n: 4 }, { status: 'completed', n: 1 }]], 'no booking is left to fail at its time');
    assert.equal(q('SELECT status FROM scheduled_recordings WHERE id = ?', later)[0].status, 'cancelled');
    assert.equal(count('favorites', main.id), 1);
});

test('a favourite counts as carried by its match, either way round, or by its name', async () => {
    const { main, old } = await changedOver();
    star(old.id, 's101'); star(main.id, 's2');
    assert.equal((await preview(old.id)).favourites.count, 0, 'News HD is matched with News');
    run('DELETE FROM channel_links');
    assert.deepEqual((await preview(old.id)).favourites, { count: 1, names: ['News HD'] }, 'Sport 1 has the same name on both');
    link(old.id, 's101', main.id, '2');
    assert.equal((await preview(old.id)).favourites.count, 0, 'matched while Old was still the primary');
    run('DELETE FROM favorites WHERE source_id = ? AND stable_id = ?', main.id, 's2');
    assert.deepEqual((await preview(old.id)).favourites, { count: 1, names: ['News HD'] });
});

test('a rule on the old provider goes; what it had booked on the primary still records', async () => {
    const { main, old } = await changedOver();
    const series = rule(old.id, 'A series');
    run('UPDATE recording_rules SET created_by = ?', viewer.id);
    const moved = book(main.id, 'A series', 'scheduled', series);
    const report = await preview(old.id);
    assert.deepEqual([report.seriesRules.count, report.bookings.count], [1, 0]);
    assert.equal((await api('DELETE', `${old.id}?losing=${report.token}`)).status, 200);
    assert.deepEqual(q('SELECT id, status, rule_id, created_by FROM scheduled_recordings'), [{ id: moved, status: 'scheduled', rule_id: null, created_by: viewer.id }]);
    assert.deepEqual(q('SELECT * FROM recording_rules'), []);
});

test('a booking of a rule that stays is cancelled so that the rule can book the game again', async () => {
    const { main, old } = await changedOver();
    const stays = rule(main.id, 'Every game'), b = book(old.id, 'The derby', 'scheduled', stays);
    run(`INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, 'game:1', ?, 1)`, stays, b);
    assert.equal((await api('DELETE', `${old.id}?losing=${(await preview(old.id)).token}`)).status, 200);
    assert.deepEqual([q('SELECT status, rule_id FROM scheduled_recordings'), q('SELECT * FROM recording_rule_hits')], [[{ status: 'cancelled', rule_id: null }], []]);
});

test('a delete that fails half-way changes nothing, and the next one still asks', async () => {
    const { main, old } = await changedOver();
    book(old.id, 'The final');
    const { remove } = load('services/providerRemoval.mts');
    const token = (await preview(old.id)).token;
    assert.throws(() => remove(old.id, token, () => { throw new Error('disk full'); }), /disk full/);
    assert.deepEqual([db.sources.listParsed().map(s => s.id), (await preview(old.id)).bookings.count], [[main.id, old.id], 1]);
    assert.equal((await api('DELETE', `${old.id}`)).status, 409);
});

test('what moved is known by its note, also when no channels are matched any more; without it the admin is told it is unsure', async () => {
    const { main, old } = await changedOver();
    run('DELETE FROM channel_links'); run('DELETE FROM favorites');
    star(old.id, 's102'); star(old.id, 's101'); star(old.id, 's101', viewer.id);
    let report = await preview(old.id);
    assert.deepEqual([report.favourites.count, report.unsure], [3, true]);
    run('INSERT INTO meta (key, value) VALUES (?, ?)', `stars_moved:${old.id}`, JSON.stringify({ [`${admin.id}|s101`]: [main.id, 's2'] }));
    report = await preview(old.id);
    assert.deepEqual([report.favourites, report.unsure], [{ count: 2, names: ['Darts', 'News HD'] }, false], 'the viewer\'s did not move');
});

test('a favourite that moved to a provider deleted since is only on the first one again, unless it had moved on', async () => {
    const { main, old } = await changedOver();
    const third = await db.sources.create({ type: 'xtream', name: 'Third', url: 'http://third.invalid', username: 'u', password: 'p', role: 'backup', priority: 2 });
    run('DELETE FROM channel_links'); run('DELETE FROM favorites'); run(`UPDATE backup_channels SET name = 'x' || name`);
    const note = (id, stars) => run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', `stars_moved:${id}`, JSON.stringify(stars));
    star(old.id, 's100'); star(old.id, 's102');
    note(old.id, { [`${admin.id}|s100`]: [third.id, 't1'], [`${admin.id}|s102`]: [third.id, 't2'] });
    note(third.id, { [`${admin.id}|t1`]: [main.id, 's1'] });
    assert.equal((await preview(old.id)).favourites.count, 0);
    run('DELETE FROM app_sources WHERE id = ?', third.id); // by a version that knows no notes
    db.sources.delete(999); // the list is read again
    assert.equal((await preview(old.id)).favourites.count, 2);
    run('INSERT INTO app_sources (id, data) VALUES (?, ?)', third.id, JSON.stringify(third)); db.sources.delete(999);
    assert.equal((await api('DELETE', `${third.id}?losing=${(await preview(third.id)).token}`)).status, 200);
    assert.deepEqual((await preview(old.id)).favourites, { count: 1, names: ['xDarts'] });
    // The primary they are on is deleted: Old has the only copies, and is not the primary.
    const last = await db.sources.create({ type: 'xtream', name: 'Last', url: 'http://last.invalid', username: 'u', password: 'p', role: 'backup', priority: 0 });
    assert.equal((await api('DELETE', `${main.id}?losing=${(await preview(main.id)).token}`)).status, 200);
    assert.equal(promotion.currentPrimary(), last.id);
    assert.equal((await preview(old.id)).favourites.count, 2);
    assert.equal((await api('DELETE', `${old.id}`)).status, 409);
});

test('a viewer\'s booking that a rule had found: the rule may book the game again', async () => {
    const { main, old } = await changedOver();
    const team = rule(main.id, 'Every game'), series = rule(old.id, 'A series');
    for (const b of [book(old.id, 'The derby'), book(old.id, 'A series', 'scheduled', series)]) run(`INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, ?, ?, 1)`, team, `game:${b}`, b);
    run(`INSERT INTO recording_rule_hits (rule_id, identity, schedule_id, created_at) VALUES (?, 'game:no', ?, 1)`, team, book(old.id, 'Not wanted', 'cancelled'));
    assert.equal((await api('DELETE', `${old.id}?losing=${(await preview(old.id)).token}`)).status, 200);
    assert.deepEqual(q('SELECT identity FROM recording_rule_hits'), [{ identity: 'game:no' }], 'what the viewer turned down stays so');
});

test('deleting the one that is taking over is asked about', async () => {
    const { main, old } = await changedOver();
    run('DELETE FROM favorites');
    promotion.request([old.id, main.id]);
    const report = await preview(old.id);
    assert.deepEqual([report.takingOver, report.clear], [old.id, false]);
    assert.equal((await api('DELETE', `${old.id}`)).status, 409);
});

test('a booking whose programme has changed since is another booking', async () => {
    const { old } = await changedOver();
    book(old.id, 'The final');
    const { token: was } = await preview(old.id);
    run('UPDATE scheduled_recordings SET program_start = program_start + 60000');
    assert.equal((await api('DELETE', `${old.id}?losing=${was}`)).status, 409);
});

test('a provider that records is not deleted, whatever is sent', async () => {
    const { main, old } = await changedOver();
    const own = book(old.id, 'The final', 'recording');
    const refused = async () => {
        const r = await preview(old.id), { status, body } = await api('DELETE', `${old.id}?losing=${r.token}`);
        assert.deepEqual([status, body.code, r.clear], [409, 'recording', false]);
        assert.equal((await ids()).length, 2);
        return r.recording;
    };
    assert.deepEqual(await refused(), ['The final'], 'its own');
    run('DELETE FROM scheduled_recordings WHERE id = ?', own);
    const failedOver = book(main.id, 'The derby', 'recording');
    const rec = run(`INSERT INTO recordings (title, file_path, started_at, status, provider_id) VALUES ('The derby', '/x.mp4', 1, 'recording', ?)`, old.id).lastInsertRowid;
    run('UPDATE scheduled_recordings SET recording_id = ? WHERE id = ?', rec, failedOver);
    assert.deepEqual(await refused(), ['The derby'], 'the primary\'s, which went on with Old');
    run(`UPDATE scheduled_recordings SET status = 'completed'`);
    assert.equal((await api('DELETE', `${old.id}`)).status, 200);
});

test('the guide of the old provider is still the one on screen: that is asked about', async () => {
    const { old } = await changedOver();
    run('INSERT INTO epg_state (source_id, active_gen) VALUES (?, 3)', old.id);
    assert.deepEqual([(await preview(old.id)).guide, (await api('DELETE', `${old.id}`)).status], [true, 409]);
    run('UPDATE epg_state SET active_gen = -1');
    assert.equal((await api('DELETE', `${old.id}`)).status, 200);
});

test('the primary is never deleted unasked while another provider could take over; deleted, the one that was to does', async () => {
    const { main, old } = await changedOver();
    const third = await db.sources.create({ type: 'xtream', name: 'Third', url: 'http://third.invalid', username: 'u', password: 'p', role: 'backup', priority: 2 });
    run('DELETE FROM favorites');
    let report = await preview(main.id);
    assert.deepEqual([report.role, report.next, report.clear], ['primary', { id: old.id, name: 'Old' }, false]);
    assert.equal((await api('DELETE', `${main.id}`)).status, 409);
    promotion.request([third.id, main.id, old.id]);
    assert.equal((await api('DELETE', `${main.id}?losing=${report.token}`)).status, 409, 'another one takes over than was said');
    report = await preview(main.id);
    assert.equal(report.next.id, third.id);
    assert.equal((await api('DELETE', `${main.id}?losing=${report.token}`)).status, 200);
    assert.deepEqual([await ids(), synced], [[[old.id, 'backup'], [third.id, 'primary']], [third.id]]);
});

test('what was left behind by a provider deleted earlier is not counted, moved or removed', async () => {
    const { old } = await changedOver();
    star(77, 's5'); star(77, 's6');
    assert.equal((await preview(old.id)).clear, true);
    assert.equal((await api('DELETE', `${old.id}`)).status, 200);
    assert.equal(count('favorites', 77), 2);
});

test('the only provider goes unasked while nothing is on it; a guide source as before; both for an admin alone', async () => {
    const only = await db.sources.create({ type: 'xtream', name: 'Only', url: 'http://only.invalid', username: 'u', password: 'p' });
    const guide = await db.sources.create({ type: 'epg', name: 'Guide', url: 'http://guide.invalid' });
    assert.equal((await api('GET', `${only.id}/delete-preview`, viewerToken)).status, 403);
    assert.equal((await api('DELETE', `${only.id}`, viewerToken)).status, 403);
    assert.equal((await api('GET', `${guide.id}/delete-preview`)).status, 404);
    assert.equal((await api('GET', '999/delete-preview')).status, 404);
    assert.equal((await api('DELETE', `${guide.id}`)).status, 200);
    star(only.id, 's1');
    assert.equal((await api('DELETE', `${only.id}`)).status, 409);
    run('DELETE FROM favorites');
    assert.equal((await api('DELETE', `${only.id}`)).status, 200);
    assert.deepEqual(await ids(), []);
});

test('a provider deleted while its channels are read leaves none of them behind', async () => {
    let asked, open;
    const wasAsked = new Promise(r => { asked = r; }), opened = new Promise(r => { open = r; });
    answer = async () => { asked(); await opened; return `#EXTM3U\n#EXTINF:-1 group-title="Sport",Channel A\n${providerBase}/live/u/p/100.ts`; };
    const s = await db.sources.create({ type: 'm3u', name: 'Slow', url: `${providerBase}/p.m3u` });
    const reading = sync.syncSource(s.id);
    await wasAsked;
    assert.equal((await api('DELETE', `${s.id}`)).status, 200);
    open(); await reading;
    assert.deepEqual(['playlist_items', 'categories', 'sync_status', 'channel_numbers'].map(t => count(t, s.id)), [0, 0, 0, 0]);
});
