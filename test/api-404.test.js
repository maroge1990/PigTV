const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer, stopServer } = require('./helpers/server');

// The real server (server/index.js), started as a child process in a copy with its own data/
// folder, so what is tested is exactly what the fallback ordering in index.js does.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-api404-'));
fs.cpSync(path.join(__dirname, '../server'), path.join(sandbox, 'server'), { recursive: true });
fs.cpSync(path.join(__dirname, '../public'), path.join(sandbox, 'public'), { recursive: true });
fs.copyFileSync(path.join(__dirname, '../package.json'), path.join(sandbox, 'package.json'));
fs.symlinkSync(path.resolve(__dirname, '../node_modules'), path.join(sandbox, 'node_modules'), 'junction');

let server, base;

before(async () => {
    server = await startServer({ cwd: sandbox, env: { JWT_SECRET: 'test-only-signing-key-not-used-outside-fixtures-12345' } });
    base = server.base;
});

after(async () => {
    await stopServer(server);
    try { fs.rmdirSync(path.join(sandbox, 'node_modules')); } catch { /* junction already gone */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* leave it to the OS temp cleaner */ }
});

const call = async (method, route, token) => {
    const response = await fetch(`${base}${route}`, { method, redirect: 'manual', headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const type = response.headers.get('content-type') || '';
    const text = await response.text();
    let body = null;
    if (type.includes('json')) { try { body = JSON.parse(text); } catch { /* not json */ } }
    return { status: response.status, type, text, body };
};

test('an unknown API path is a JSON 404, not the web app', async () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
        const r = await call(method, '/api/no-such-endpoint');
        assert.equal(r.status, 404, method);
        assert.match(r.type, /json/, method);
        assert.equal(r.body.error, 'No such API endpoint');
        assert.equal(r.body.endpoint, `${method} /api/no-such-endpoint`);
    }
});

test('it also covers a missing path under a real router, and paths the old code answered with HTML', async () => {
    assert.equal((await call('GET', '/api/info/no-such-thing')).body?.error, 'No such API endpoint');
    assert.equal((await call('GET', '/api/hello')).status, 404, 'the removed demo plugin route');
    assert.equal((await call('GET', '/api/auth/oidc/login')).status, 404, 'the removed SSO route');
});

// The first-run admin's token, made once on this sandbox's empty database. Stream auth
// (R01) checks that the user exists, so a token has to belong to a real account.
let adminTokenPromise;
const adminToken = () => adminTokenPromise ||= fetch(`${base}/api/auth/setup`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password: 'a-long-enough-password' }) }).then(r => r.json()).then(b => b.token);

test('the piped remux and the legacy piped transcode are gone - one delivery path (0103)', async () => {
    const token = await adminToken();
    for (const route of ['/api/remux?url=http%3A%2F%2Fx%2F1.ts', '/api/transcode?url=http%3A%2F%2Fx%2F1.ts']) {
        const r = await call('GET', route, token);
        assert.equal(r.status, 404, route);
        assert.equal(r.body?.error, 'No such API endpoint', route);
    }
});

test('a router that needs a token still asks for one first, so an anonymous caller learns nothing about which paths exist', async () => {
    const real = await call('GET', '/api/library/channels');
    const missing = await call('GET', '/api/library/no-such-thing');
    assert.equal(real.status, 401);
    assert.equal(missing.status, 401);
});

test('the reply never echoes a query string, which can carry a token', async () => {
    const r = await call('GET', '/api/no-such-endpoint?token=SECRET-TOKEN&url=http%3A%2F%2Fuser%3Apass%40host');
    assert.equal(r.status, 404);
    assert.ok(!r.text.includes('SECRET-TOKEN') && !r.text.includes('pass@host'));
    assert.equal(r.body.endpoint, 'GET /api/no-such-endpoint');
});

test('a very long path cannot make a very long reply', async () => {
    const r = await call('GET', `/api/${'x'.repeat(5000)}`);
    assert.equal(r.status, 404);
    assert.ok(r.body.endpoint.length <= 200);
});

test('the web app itself is still served for everything that is not /api', async () => {
    for (const route of ['/', '/some/client/side/route', '/live']) {
        const r = await call('GET', route);
        assert.equal(r.status, 200, route);
        assert.match(r.type, /html/, route);
    }
    assert.equal((await call('GET', '/api/version')).status, 200, 'and real API routes are untouched');
});

// Every path the Apple client calls (PigTV-Swift-Client: APIClient.swift and the views that call it),
// with the method it uses. The catch-all above must never swallow one: each has to reach its real
// router, which answers with something of its own (401 without a token, 400 for a missing parameter,
// its own "not found" for an unknown id) - anything except the generic reply. A route that is
// missing, or moved behind the catch-all, fails here instead of on somebody's Apple TV.
// #291 (17 Nov 2026): builds in use in the last 30 days are 101, 149 and 246 (production's devices). No build calls
// `/api/version` or `/api/library/channels` (the web app still does), so they left this list; `/api/sources`,
// `/api/library/recent` and `/api/sports/dashboard` stayed while 101 or 149 was in use (Apple 193 stopped calling them);
// 1136 retired them (REMOVED_ROUTES).
const APPLE_CLIENT_ROUTES = [
    ['GET', '/api/info'], ['GET', '/api/sports/pages/f1'], ['GET', '/api/sports/pages/nfl'], ['GET', '/api/sports/pages/cricket'], ['GET', '/api/sports/pages/league/AFL'], ['GET', '/api/sports/pages/events?league=UFC'], ['GET', '/api/sports/pages/preferences'], ['GET', '/api/sports/follows'], ['PUT', '/api/sports/follows'], ['GET', '/api/sports/catalog'], ['GET', '/api/sports/names/search?q=sydney'],
    ['POST', '/api/auth/login'], ['GET', '/api/auth/me'],
    ['POST', '/api/devices/pair/start'], ['GET', '/api/devices/pair/poll'],
    ['GET', '/api/sources'],
    ['GET', '/api/library/categories'], ['GET', '/api/library/categories?all=1'], ['PUT', '/api/me/guide-categories'],
    ['GET', '/api/library/favourites'], ['GET', '/api/library/guide'], ['GET', '/api/library/guide/version'],
    ['GET', '/api/logo/0123456789abcdef0123456789abcdef'],
    ['POST', '/api/favorites'], ['DELETE', '/api/favorites'],
    ['POST', '/api/playback/resolve'], ['GET', '/api/playback/conflict'], ['POST', '/api/playback/conflict/decline'],
    ['POST', '/api/playback/client-event'],
    ['GET', '/api/playback/some-session-id/terminal-status'],
    ['GET', '/api/recordings'], ['GET', '/api/recordings/scheduled'], ['POST', '/api/recordings/schedule'],
    // #358 (Apple 366): Record's Extra time reads the usual padding.
    ['GET', '/api/settings'],
    ['GET', '/api/recordings/1/playback'], ['GET', '/api/recordings/1/media.mp4'], ['GET', '/api/recordings/1/markers'],
    // #48: what Apple 149 calls that the list had missed (resume position, ad detection, removals, warming, recents).
    ['GET', '/api/recordings/1/position'], ['PUT', '/api/recordings/1/position'],
    ['POST', '/api/recordings/1/detect-ads'], ['DELETE', '/api/recordings/scheduled/1'], ['POST', '/api/recordings/scheduled/1/cancel'], ['POST', '/api/recordings/scheduled/1/choose/checked'], ['DELETE', '/api/recordings/1'],
    ['POST', '/api/playback/warm'],
    // #37 (0468): the player says a live play is paused or resumed.
    ['POST', '/api/playback/abc/pause'],
    ['GET', '/api/proxy/stream'],
    ['GET', '/api/transcode/abc/stream.m3u8'], ['GET', '/api/transcode/abc/master.m3u8'], ['GET', '/api/transcode/abc/seg_0.ts'],
    ['DELETE', '/api/playback/abc'],
    // 0148 (C-I): the Sport tab and the Home screen's "Sport now & next" row.
    ['GET', '/api/sports/events'],
    ['GET', '/api/sports/preferences'], ['PUT', '/api/sports/preferences'], ['GET', '/api/sports/front'],
    // #21 (C-Z): the new Sport front page's banners.
    ['GET', '/api/sports/front/banners'],
    // #437 (C-AC): Upcoming to the end of each followed season, paged.
    ['GET', '/api/sports/upcoming'],
    // 0168 (C-K): licence reminders.
    ['GET', '/api/providers/reminders'],
    // 0218 (C-L, R3): watch a recording from the start while it records.
    ['GET', '/api/recordings/1/watch'], ['GET', '/api/recordings/1/live/master.m3u8'],
    ['GET', '/api/recordings/1/live/stream.m3u8'], ['GET', '/api/recordings/1/live/e1/init.mp4'],
    // 0219 (C-M, R5): recording rules.
    ['GET', '/api/recordings/rules'], ['POST', '/api/recordings/rules'],
    ['PUT', '/api/recordings/rules/1'], ['DELETE', '/api/recordings/rules/1'],
    // Apple 91–92 (#200): Settings › Sport (C-U names, suggestions) and "Record this one instead" (C-M, 0410).
    ['GET', '/api/sports/names'], ['GET', '/api/sports/suggestions'], ['POST', '/api/sports/suggestions/decline'],
    // 0444 (C-M, #49): "Change recording": a schedule's start-early / finish-late minutes.
    ['PUT', '/api/recordings/scheduled/1'],
    // #57 (C-Y): search from the top bar of every page (D-66).
    ['GET', '/api/library/search?q=news'],
    // #378: the scrubbing preview's thumbnail sheets of a finished recording.
    ['GET', '/api/recordings/1/thumbnails'], ['GET', '/api/recordings/1/thumbnails/0123abcd/0.jpg'],
    // 1.6.2 (#329, C-M): "Record on B instead": the Record pop-up moves a game's schedule to another channel or quality.
    ['POST', '/api/recordings/scheduled/1/move']
];

// #48: asked with the sandbox admin's token, as the removed routes below are: without one, a router that authenticates
// first (recordings, library, playback, sports) answered 401 whatever the path, so a removed route still passed. The
// C-E files removed in 0204 (`/api/recordings/1/index.m3u8`, `init.mp4`, `seg00000.m4s`) passed that way; now they fail.
test('every route the Apple client calls still reaches its real handler', async () => {
    const token = await adminToken();
    assert.ok(token, 'the sandbox admin');
    const swallowed = [];
    for (const [method, route] of APPLE_CLIENT_ROUTES) {
        const r = await fetch(`${base}${route}`, { method, redirect: 'manual',
            headers: { Authorization: `Bearer ${token}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
            body: method === 'GET' ? undefined : '{}' });
        const body = await r.json().catch(() => null);
        if (r.status === 404 && body?.error === 'No such API endpoint') swallowed.push(`${method} ${route}`);
    }
    assert.deepEqual(swallowed, []);
});

// 0122: the fork's leftovers, removed once nothing called them. Each must now reach the
// generic reply - with a token, so a router that authenticates first cannot answer 401
// instead. The token is the first-run admin's, made on this sandbox's empty database.
const REMOVED_ROUTES = [
    // Xtream-provider emulation, the whole-EPG dump, M3U-as-JSON and the file cache
    ['GET', '/api/proxy/xtream/1'], ['GET', '/api/proxy/xtream/1/live_categories'], ['GET', '/api/proxy/xtream/1/live_streams'],
    ['GET', '/api/proxy/xtream/1/vod_categories'], ['GET', '/api/proxy/xtream/1/vod_streams'], ['GET', '/api/proxy/xtream/1/series_categories'],
    ['GET', '/api/proxy/xtream/1/series'], ['GET', '/api/proxy/xtream/1/series_info'], ['GET', '/api/proxy/xtream/1/vod_info'],
    ['GET', '/api/proxy/xtream/1/short_epg'], ['GET', '/api/proxy/xtream/1/stream/2/live'], ['GET', '/api/proxy/xtream/1/stream/2'],
    ['GET', '/api/proxy/epg/1'], ['POST', '/api/proxy/epg/1/channels'], ['DELETE', '/api/proxy/epg/1/cache'],
    ['GET', '/api/proxy/m3u/1'], ['DELETE', '/api/proxy/cache/1'], ['GET', '/api/proxy/image?url=http%3A%2F%2Fx%2Fa.png'],
    // what only the movie/series pages used
    ['POST', '/api/transcode/session'], ['GET', '/api/probe?url=http%3A%2F%2Fx%2F1.ts'], ['GET', '/api/subtitle?url=http%3A%2F%2Fx%2F1.ts&index=0'],
    ['GET', '/api/history'], ['POST', '/api/history'], ['DELETE', '/api/history/1'], ['GET', '/api/channels/recent?type=movie'],
    // #270: routes no client called (the web's wrappers went with them)
    ['GET', '/api/channels/hidden'], ['GET', '/api/channels/hidden/check?sourceId=1&itemType=channel&itemId=x'],
    ['POST', '/api/channels/show/all'], ['POST', '/api/channels/hide/all'],
    ['GET', '/api/favorites'], ['GET', '/api/favorites/check?sourceId=1&itemId=x'],
    ['GET', '/api/sources/type/m3u'], ['GET', '/api/sources/1/estimate'], ['POST', '/api/sources/sync-all'],
    ['DELETE', '/api/settings'], ['GET', '/api/settings/defaults'],
    ['GET', '/api/transcode/sessions'], ['DELETE', '/api/recordings/1/markers'],
    // the retired admin Sports keyword list and its team picker
    ['PUT', '/api/sports/follow'], ['GET', '/api/sports/teams?league=NFL'],
    // 1136 (restructure phase 0b, Mark 21 Dec): what only Apple builds before 1.21.0 called (up to 90: the C-P save; 101
    // and 149: recents and the C-O dashboard; before 1.18.0: the unchecked "Record this one instead")
    ['GET', '/api/library/recent'], ['GET', '/api/sports/dashboard'], ['PUT', '/api/sports/pages/preferences'],
    ['POST', '/api/recordings/scheduled/1/choose']
];

test('the removed fork routes answer the generic 404, even with a token (0122)', async () => {
    const token = await adminToken();
    assert.ok(token, 'the sandbox admin');
    const still = [];
    for (const [method, route] of REMOVED_ROUTES) {
        const r = await fetch(`${base}${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: method === 'GET' ? undefined : '{}' });
        const body = await r.json().catch(() => null);
        if (r.status !== 404 || body?.error !== 'No such API endpoint') still.push(`${method} ${route} -> ${r.status}`);
    }
    assert.deepEqual(still, []);
    const stream = await fetch(`${base}/api/proxy/stream?h=${'0'.repeat(32)}`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(stream.status, 404, 'an unknown handle');
    assert.equal((await stream.json()).error, 'Unknown or expired playback handle', 'but /api/proxy/stream itself is still there');
});

// The neighbours of the routes above stay: each answers with its own handler (a 400, a 200, its own not-found),
// never the generic reply.
test('the routes next to the removed ones are still there (#270)', async () => {
    const token = await adminToken();
    const gone = [];
    for (const [method, route] of [
        ['POST', '/api/favorites'], ['DELETE', '/api/favorites'], ['POST', '/api/sources/estimate'], ['GET', '/api/recordings/1/markers'],
        ['GET', '/api/settings'], ['POST', '/api/channels/hide'], ['POST', '/api/channels/show'],
        ['POST', '/api/channels/hide/bulk'], ['POST', '/api/channels/show/bulk'], ['DELETE', '/api/transcode/sessions/all'],
        // 1136: next to the retired legacy routes
        ['GET', '/api/sports/pages/preferences'], ['POST', '/api/recordings/scheduled/1/choose/checked'], ['GET', '/api/library/favourites'],
        ['GET', '/api/sports/front']]) {
        const r = await fetch(`${base}${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: method === 'GET' ? undefined : '{}' });
        const body = await r.json().catch(() => null);
        if (r.status === 404 && body?.error === 'No such API endpoint') gone.push(`${method} ${route}`);
    }
    assert.deepEqual(gone, []);
});

test('nothing in the web app still calls a removed route (0122)', () => {
    const files = [path.join(__dirname, '../public/index.html')];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p);
        }
    };
    walk(path.join(__dirname, '../public/js'));
    const needles = ['/proxy/xtream', '/proxy/epg', '/proxy/m3u', '/proxy/cache', '/proxy/image', 'API.proxy',
        "/transcode/session'", '/transcode/session`', '/api/probe', '/api/subtitle', "'/history", '/channels/recent',
        'MoviesPage', 'SeriesPage', 'WatchPage', 'data-page="movies"', 'data-page="series"', 'data-page="watch"'];
    const found = [];
    for (const f of files) {
        const src = fs.readFileSync(f, 'utf8');
        for (const n of needles) if (src.includes(n)) found.push(`${path.relative(path.join(__dirname, '..'), f)}: ${n}`);
    }
    assert.deepEqual(found, []);
    for (const gone of ['pages/MoviesPage.js', 'pages/SeriesPage.js', 'pages/WatchPage.js']) {
        assert.equal(fs.existsSync(path.join(__dirname, '../public/js', gone)), false, gone);
    }
});
