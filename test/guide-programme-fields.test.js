const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// #56: guide programmes carry, additively, `live` (the guide's live flag or a live sport game's airing, never a
// replay), `new` (new/premiere true, previously shown false, else absent), `subtitle`, `episode` ("S2 E5") and `image`
// (/api/logo/<key>, never the provider's address). Before #56 they carried title, description and times only.
const sandbox = serverSandbox('progfields');
process.env.JWT_SECRET = 'test-only-signing-key-not-used-outside-fixtures-12345';
process.chdir(sandbox);

const load = p => require(path.join(sandbox, 'server', p));
load('services/sportsEvents.mts')._buildInline(true); // this thread's LIVE_HOURS change (below) must apply to the build
const db = load('db.mts');
const auth = load('auth.mts');
const sqlite = load('db/sqlite.mts');
const sync = load('services/syncService.mts').default;
const { keyForUrl } = load('services/logoCache.mts');

const H = 3600000;
const M = 60000;
const NOW = Date.now();
let server, base, token;

const PLAYLIST = '#EXTM3U\n'
    + '#EXTINF:-1 tvg-id="ent" group-title="Entertainment",Entertainment One\nhttp://provider.invalid/live/u/p/1.ts\n'
    + '#EXTINF:-1 tvg-id="espn" group-title="US Sports",ESPN\nhttp://provider.invalid/live/u/p/2.ts\n'
    + '#EXTINF:-1 tvg-id="bare" group-title="Other",Bare\nhttp://provider.invalid/live/u/p/3.ts\n';

before(async () => {
    const admin = await db.users.create({ username: 'owner', role: 'admin' });
    token = auth.generateToken(admin);
    const source = await db.sources.create({ type: 'm3u', name: 'Household', url: 'http://provider.invalid/list.m3u' });
    const originalFetch = global.fetch;
    global.fetch = async () => new Response(PLAYLIST);
    try { await sync.syncSource(source.id); } finally { global.fetch = originalFetch; }

    const ins = sqlite.getDb().prepare(`INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, description, categories, flags, data)
        VALUES (?, 99, ?, ?, ?, '', ?, ?, ?)`);
    const data = (o) => JSON.stringify(o);
    ins.run('ent', NOW - 10 * M, NOW + 20 * M, 'Doctor Who', null, 4, data({ sub: 'The Star Beast', ep: '1.4.0/1', img: 'https://images.provider.invalid/dw.jpg?user=secret' }));
    ins.run('ent', NOW + 20 * M, NOW + 80 * M, 'Doctor Who', null, 1, data({ sub: 'Wild Blue Yonder', ep: 'S2E5' }));
    ins.run('ent', NOW + 80 * M, NOW + 140 * M, 'News at Ten', null, 8, null);
    ins.run('ent', NOW + 140 * M, NOW + 200 * M, 'Late Film', null, null, data({ img: 'javascript:alert(1)' }));
    ins.run('ent', NOW + 200 * M, NOW + 230 * M, null, null, null, data({ sub: 'Nameless Hour' }));
    ins.run('ent', NOW + 230 * M, NOW + 260 * M, ' ', null, null, null);
    ins.run('bare', NOW - 10 * M, NOW + 20 * M, null, null, null, null);
    ins.run('bare', NOW + 20 * M, NOW + 80 * M, '', null, null, null);
    ins.run('espn', NOW - 10 * M, NOW + 2 * H, 'NBA: Lakers v Celtics', JSON.stringify(['Basketball']), null, null);
    ins.run('espn', NOW + 3 * H, NOW + 5 * H, 'Classic: Lakers v Celtics 2019', JSON.stringify(['Sport', 'Basketball']), null, null);
    const { LIVE_HOURS } = load('services/sportsClassify.mts');
    for (const league of Object.keys(LIVE_HOURS)) delete LIVE_HOURS[league];

    const app = express();
    app.use('/api/auth', load('routes/auth.mts').default);
    app.use('/api/library', load('routes/library.mts').default);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
    try { load('services/sportsEvents.mts').shutdown(); } catch { /* never loaded */ }
    server?.closeAllConnections?.();
    server?.close();
    try { sqlite.getDb().close(); } catch { /* already closed */ }
    removeSandbox(sandbox);
});

async function guide() {
    const r = await fetch(`${base}/api/library/guide?start=${NOW - H}&end=${NOW + 6 * H}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200);
    const body = await r.json();
    return { body, raw: JSON.stringify(body), byName: Object.fromEntries(body.channels.map(c => [c.name, c.programmes])) };
}

test('#56: subtitle, episode, new and image where the guide knows them; absent where it does not', async () => {
    const { byName, raw } = await guide();
    const [dw1, dw2, news, film] = byName['Entertainment One'];
    assert.equal(dw1.subtitle, 'The Star Beast');
    assert.equal(dw1.episode, 'S2 E5', 'xmltv_ns 1.4.0/1 is season 2, episode 5');
    assert.equal(dw1.new, true);
    assert.equal(dw1.image, `/api/logo/${keyForUrl('https://images.provider.invalid/dw.jpg?user=secret')}`);
    assert.equal(dw2.episode, 'S2 E5');
    assert.equal(dw2.new, false, 'previously shown');
    assert.equal(dw2.image, undefined);
    assert.equal(news.live, true, 'the guide flags it live');
    for (const key of ['new', 'subtitle', 'episode', 'image']) assert.ok(!(key in news), `${key} absent when unknown`);
    assert.ok(!('live' in dw1), 'live absent when not known to be live');
    assert.ok(!('image' in film), 'only an http(s) image');
    assert.doesNotMatch(raw, /images\.provider\.invalid|secret/, 'never the provider address');
});

test('#638: a programme listed without a title has one wherever clients get it, and no series rule', async () => {
    const { byName } = await guide();
    assert.deepEqual(byName['Entertainment One'].slice(4).map(p => p.title), ['No title in the guide', 'No title in the guide'], 'null and only spaces');
    assert.deepEqual(byName.Bare.map(p => p.title), ['No title in the guide', 'No title in the guide'], 'null and empty');
    const get = async (p, init) => { const r = await fetch(`${base}/api/library${p}`, { ...init, headers: { Authorization: `Bearer ${token}` } }); return { status: r.status, body: await r.json() }; };
    const bare = (await get('/channels?limit=50')).body.channels.find(c => c.name === 'Bare');
    assert.equal(bare.now.title, 'No title in the guide');
    assert.equal(bare.next.title, 'No title in the guide');
    const found = (await get('/search?q=Nameless')).body.programmes;
    assert.deepEqual(found.map(p => [p.title, p.subtitle]), [['No title in the guide', 'Nameless Hour']], 'found by its subtitle');
    const { validate } = load('services/recordingRules.mts');
    const made = validate({ kind: 'series', match: 'No title in the guide', sourceId: bare.sourceId, channelId: bare.id });
    assert.match(made.error, /has no title/);
    const real = validate({ kind: 'series', match: 'No title', sourceId: bare.sourceId, channelId: bare.id });
    assert.equal(real.rule?.match, 'No title', 'a programme really called that keeps its rule');
});

test('#56: a live sport game\'s airing is live, its replay is not (from the built event list, never building one)', async () => {
    const events = load('services/sportsEvents.mts');
    events.reset();
    assert.equal(events.liveAirings?.(), null, 'nothing built: nothing known');
    let espn = (await guide()).byName.ESPN;
    assert.ok(!('live' in espn[0]), 'no event list: not marked');
    await events.eventsFor({ hours: 72 });
    espn = (await guide()).byName.ESPN;
    assert.equal(espn[0].title, 'NBA: Lakers v Celtics');
    assert.equal(espn[0].live, true);
    assert.equal(espn[1].title, 'Classic: Lakers v Celtics 2019');
    assert.ok(!('live' in espn[1]), 'a replay is not live');
});

test('#638: sport listings without a title leave the event list whole', async () => {
    const events = load('services/sportsEvents.mts'), d = sqlite.getDb();
    const ins = d.prepare('INSERT INTO epg_programs (channel_id, source_id, start_time, end_time, title, categories) VALUES (?, 99, ?, ?, ?, ?)');
    const rows = [null, '', '  '].map((title, i) => ins.run('espn', NOW + (5 + i) * H, NOW + (6 + i) * H, title, JSON.stringify(['Sport', 'Basketball'])).lastInsertRowid);
    try {
        events.reset();
        const listed = (await events.eventsFor({ hours: 72, include: 'all' })).events;
        assert.ok(listed.some(e => /Lakers/.test(e.title)), 'the game is listed');
        assert.ok(listed.every(e => e.title.trim() && e.aliases.every(a => a.trim())), 'no nameless one');
    } finally { for (const id of rows) d.prepare('DELETE FROM epg_programs WHERE id = ?').run(id); events.reset(); }
});

test('#458: a sport listing its channel flags live is not live when it is a replay, or when the fixtures read for its time have no such game', async () => {
    const events = load('services/sportsEvents.mts'), d = sqlite.getDb();
    d.prepare('UPDATE epg_programs SET flags = 8 WHERE channel_id = ?').run('espn'); // the channel flags both, the 2019 classic too
    const store = load('services/sportsDashboard.mts').store();
    load('services/sportPagePrefs.mts').setFollows((await db.users.getAll())[0].id, { sports: [{ sport: 'Basketball', leagues: ['NBA'], teams: [] }] });
    d.prepare(`INSERT INTO sport_fixture_teams (league, data, updated_at) VALUES ('NBA', ?, ?)`).run(JSON.stringify([
        { id: '13', displayName: 'Los Angeles Lakers', shortDisplayName: 'Lakers', name: 'Lakers' }, { id: '2', displayName: 'Boston Celtics', shortDisplayName: 'Celtics', name: 'Celtics' }]), NOW);
    const marks = async () => { events.reset(); await events.eventsFor({ hours: 72 }); return (await guide()).byName.ESPN.map(p => p.live === true); };
    assert.deepEqual(await marks(), [true, false], 'no fixtures read yet: the game as listed; a replay never');
    const side = (id, name) => ({ id, name, aliases: [name, name.split(' ').pop()], logo: null });
    const covered = (listed) => store.putCoverage('NBA', { from: NOW - 24 * H, to: NOW + 72 * H, at: Date.now(), listed, teams: [] });
    covered([]);
    assert.deepEqual(await marks(), [false, false], 'the fixtures have no Lakers v Celtics now');
    store.ingest([{ id: 'espn:basketball/nba:1', league: 'NBA', start: NOW, end: null, title: 'Los Angeles Lakers v Boston Celtics', session: null, circuit: null,
        format: null, competitors: [side('13', 'Los Angeles Lakers'), side('2', 'Boston Celtics')], snapshot: { state: 'live', progress: {}, scores: null, situation: null } }], Date.now());
    covered(['espn:basketball/nba:1']);
    assert.deepEqual(await marks(), [true, false]);
    d.prepare("UPDATE epg_programs SET title = 'NBA: Lakers v Green Team' WHERE title = 'NBA: Lakers v Celtics'").run();
    assert.deepEqual(await marks(), [true, false], 'the game in the guide\'s own words');
    assert.equal((await guide()).byName['Entertainment One'][2].live, true, 'the news keeps its own flag');
    const built = () => events.status().builds;
    await events.eventsFor({ hours: 72 }); const before = built();
    store.ingestBatch([{ game: { ...store.game('espn:basketball/nba:1'), snapshot: { state: 'postponed', progress: {}, scores: null, situation: null } }, observedAt: Date.now() + 1000, asked: store.nextRead() }]);
    await events.eventsFor({ hours: 72 }); await events.idle();
    assert.equal(built(), before + 1, 'a changed fixture has the list built again');
    assert.equal((await guide()).byName.ESPN[0].live === true, false, 'called off: not live');
});

test('#56: episode text from the forms <episode-num> takes', () => {
    const { episodeText } = load('services/programmeFields.mts');
    assert.equal(episodeText('S02E05'), 'S2 E5');
    assert.equal(episodeText('S2 E5'), 'S2 E5');
    assert.equal(episodeText('Season 3 Episode 12'), 'S3 E12');
    assert.equal(episodeText('0.0.'), 'S1 E1');
    assert.equal(episodeText('.11/20.'), 'E12');
    assert.equal(episodeText('E7'), 'E7');
    assert.equal(episodeText('EP0123456'), null, 'a dd_progid is not an episode');
    assert.equal(episodeText('1.'), null, 'no episode number');
    assert.equal(episodeText(''), null);
    assert.equal(episodeText(null), null);
});
