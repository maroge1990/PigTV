const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webSource } = require('./helpers/webSource');

// #64: one way to make a signed-in request. Before, there were four: API.request, API.streamFetch, a hand-built
// Authorization header on six raw fetches in VideoPlayer.js, and another two in app.js (the sign-in check and
// sign-out). Now API.authFetch (api.js) is the one place the header is made; everything else goes through it.
const PUBLIC = path.join(__dirname, '../public');
const read = (f) => webSource(f);
const walk = (dir) => fs.readdirSync(path.join(PUBLIC, dir), { withFileTypes: true }).flatMap((d) => {
    const rel = `${dir}/${d.name}`;
    return d.isDirectory() ? (d.name === 'vendor' ? [] : walk(rel)) : d.name.endsWith('.js') ? [rel] : [];
});

test('only api.js builds the sign-in header or calls fetch for /api (the version badge needs no sign-in)', () => {
    const hits = [];
    for (const f of walk('js').filter((f) => f !== 'js/api.js')) {
        read(f).split('\n').forEach((line, i) => {
            if (/^\s*(\/\/|\*)/.test(line)) return;
            if (/Bearer/.test(line)) hits.push(`${f}:${i + 1} header: ${line.trim()}`);
            const raw = line.match(/(?<![.\w])fetch\(\s*([`'"])([^`'"]*)/);
            if (raw && raw[2] !== '/api/version') hits.push(`${f}:${i + 1} fetch: ${line.trim()}`);
        });
    }
    assert.deepEqual(hits, []);
    assert.doesNotMatch(read('js/api.js'), /streamFetch/, 'one name for it');
});

test('no page writes the address of a request itself: each is a named call in api.js', () => {
    const hits = [];
    for (const f of walk('js').filter((f) => f !== 'js/api.js')) {
        fs.readFileSync(path.join(PUBLIC, f), 'utf8').split('\n').forEach((line, i) => { if (/\bAPI\.request\(/.test(line)) hits.push(`${f}:${i + 1} ${line.trim()}`); });
    }
    assert.deepEqual(hits, []);
});

test('every named call is used by some page', () => {
    const { ctx } = context();
    const pages = ['index.html', ...walk('js')].map((f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8')).join('\n');
    const names = Object.entries(vm.runInContext('API', ctx)).flatMap(([group, calls]) => (typeof calls === 'object' ? Object.keys(calls).map((c) => `${group}.${c}`) : []));
    assert.ok(names.length > 60, `${names.length} calls`);
    assert.deepEqual(names.filter((n) => !new RegExp(`\\bAPI\\.${n.replace('.', '\\.')}\\b`).test(pages)), []);
});

function context(extra = {}) {
    const calls = [];
    const ctx = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        localStorage: { getItem: (k) => (k === 'authToken' ? 'tok' : null), removeItem() {}, setItem() {} },
        fetch: async (url, init) => { calls.push(['fetch', url, init]); return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) }; },
        ...extra
    });
    ctx.window = ctx;
    vm.runInContext(read('js/api.js'), ctx);
    return { ctx, calls };
}

test('API.authFetch adds the header and passes keepalive and signal through; API.request is built on it', async () => {
    const { ctx, calls } = context();
    const signal = { aborted: false };
    await vm.runInContext('API', ctx).authFetch('/api/transcode/s1', { method: 'DELETE', keepalive: true, signal, headers: { 'X-Test': '1' } });
    assert.equal(calls[0][1], '/api/transcode/s1');
    assert.equal(calls[0][2].keepalive, true);
    assert.equal(calls[0][2].signal, signal);
    assert.deepEqual({ ...calls[0][2].headers }, { 'X-Test': '1', Authorization: 'Bearer tok' });

    const via = [];
    vm.runInContext('API', ctx).authFetch = async (url, init) => { via.push([url, init.method, init.keepalive]); return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) }; };
    await vm.runInContext('API', ctx).request('DELETE', '/recordings/4', null, { keepalive: true });
    assert.deepEqual(via, [['/api/recordings/4', 'DELETE', true]]);
});

test('the player gives a session back through API.authFetch, with keepalive on pagehide (#320)', async () => {
    const via = [];
    const ctx = vm.createContext({
        console: { ...console, log() {}, warn() {}, error() {} },
        fetch: () => { throw new Error('a raw fetch'); },
        localStorage: { getItem: () => 'tok' },
        API: { authFetch: (url, init = {}) => { via.push([url, init.method, init.keepalive]); return Promise.resolve({ ok: true, status: 200, json: async () => ({}) }); } }
    });
    ctx.window = ctx;
    vm.runInContext(webSource('js/components/VideoPlayer.js'), ctx);
    const player = Object.create(vm.runInContext('VideoPlayer', ctx).prototype);
    player.currentSessionId = 'abc';
    await player.stopTranscodeSession({ keepalive: true });
    player.currentSessionId = 'def';
    await player.stopTranscodeSession();
    player.releaseSession('late');
    assert.deepEqual(via, [['/api/transcode/abc', 'DELETE', true], ['/api/transcode/def', 'DELETE', undefined], ['/api/transcode/late', 'DELETE', undefined]]);
    assert.equal(await player.sessionWasTakenOver('x y'), false);
    assert.equal(via[3][0], '/api/playback/x%20y/terminal-status');
});

test('the app checks the sign-in through API.authFetch', async () => {
    const via = [];
    const { ctx } = context({ document: { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] }, location: { replace() {} } });
    vm.runInContext(read('js/app.js'), ctx);
    vm.runInContext('API', ctx).authFetch = async (url) => { via.push(url); return { ok: true, status: 200, json: async () => ({ id: 1, role: 'admin' }) }; };
    const app = Object.create(vm.runInContext('App', ctx).prototype);
    app.addLogoutButton = () => {};
    await app.checkAuth();
    assert.deepEqual(via, ['/api/auth/me']);
    assert.equal(app.currentUser.role, 'admin');
});

/** checkAuth against a server that gives `answers` in turn ('down' = no connection); no real waiting. */
async function signInCheck(answers, { press = false } = {}) {
    const store = new Map([['authToken', 'tok']]);
    const went = [];
    const splash = { textContent: 'Loading PigTV…', lines: [], appendChild(line) { this.lines.push(line); } };
    const element = () => ({ children: [], appendChild(x) { this.children.push(x); }, addEventListener(type, run) { this[type] = run; } });
    const { ctx } = context({
        document: { addEventListener() {}, querySelector: (s) => (s === '#app-splash .splash-text' ? splash : null), querySelectorAll: () => [], createElement: element },
        localStorage: { getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k) },
        AbortSignal: { timeout: (ms) => ({ ms }) },
        setTimeout: (run) => setImmediate(run), location: { replace: (u) => went.push(u) }
    });
    vm.runInContext(read('js/app.js'), ctx);
    const left = [...answers];
    const signals = [];
    vm.runInContext('API', ctx).authFetch = async (url, options) => {
        signals.push(options?.signal?.ms);
        if (press && splash.lines.length) splash.lines[0].children[0].click();
        const status = left.shift();
        if (status === 'down') throw new TypeError('Failed to fetch');
        if (typeof status === 'object') return { ok: false, status: status.status, json: async () => { if (!status.body) throw new SyntaxError('not JSON'); return status.body; } };
        return { ok: status === 200, status, json: async () => ({ id: 1, role: 'viewer' }) };
    };
    const app = Object.create(vm.runInContext('App', ctx).prototype);
    app.addLogoutButton = () => {};
    await app.checkAuth();
    return { app, signedIn: store.has('authToken'), went, splash: splash.textContent, left, offers: splash.lines.map(l => l.children[0].textContent), signals };
}

test('a page opened while the server restarts keeps the sign-in and goes on once the server answers', async () => {
    const r = await signInCheck(['down', 502, 503, 200]);
    assert.equal(r.signedIn, true, 'the sign-in is still there');
    assert.deepEqual(r.went, [], 'and nobody is sent to the sign-in page');
    assert.equal(r.app.currentUser.role, 'viewer');
    assert.match(r.splash, /isn’t answering/, 'the splash said what it was waiting for');
    assert.deepEqual(r.left, []);
});

test('a sign-in the server refuses still ends at the sign-in page', async () => {
    for (const answer of [{ status: 401, body: { error: 'Invalid token' } }, { status: 404, body: { error: 'User not found' } }]) {
        const r = await signInCheck([answer]);
        assert.equal(r.signedIn, false, `${answer.status}`);
        assert.deepEqual(r.went, ['/login.html'], `${answer.status}`);
    }
});

test('a proxy that answers for the server while it restarts signs nobody out', async () => {
    const r = await signInCheck([{ status: 404 }, { status: 403 }, { status: 404, body: { error: 'no such service' } }, 200]);
    assert.equal(r.signedIn, true);
    assert.deepEqual(r.went, []);
    assert.deepEqual(r.left, []);
});

test('a server that never gives a usable answer: each try has a limit, and signing in again is offered after a few', async () => {
    const short = await signInCheck(['down', 502, 200]);
    assert.deepEqual(short.offers, [], 'not for a short restart');
    const long = await signInCheck([500, 500, 500, 500, 500, 200]);
    assert.deepEqual(long.offers, ['Sign in again'], 'offered once');
    assert.equal(long.signedIn, true, 'the sign-in is kept until it is pressed');
    assert.deepEqual(new Set(long.signals), new Set([10000]));
    const pressed = await signInCheck([500, 500, 500, 401], { press: true });
    assert.equal(pressed.signedIn, false);
    assert.equal(pressed.went[0], '/login.html');
});
