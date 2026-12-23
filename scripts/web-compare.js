#!/usr/bin/env node
/**
 * Opens two versions of the web app (public/) in a real browser, does the same things in both and compares what each
 * shows, step by step (restructure plan, phase 5, R1-M6; docs/TESTING.md). It is the proof that a change to how the web
 * code is laid out changes nothing a person sees.
 *
 *   node scripts/web-compare.js --ref origin/main [--cand .] [--only sport,guide] [--sizes wide,phone] [--no-presses]
 *                               [--out <folder>] [--list]
 *
 * --ref / --cand  a commit or branch of this repository, or a folder (`.`: the working tree as it is)
 * --only          only the journeys whose name contains one of these
 * --no-presses    leave out the round that presses every control of every place (the longest part)
 * --out           where a difference leaves its two pictures and pages (default: a new folder under the system's temp)
 *
 * It needs Playwright and its Chromium, which are not dependencies of this repository: install them beside it, or name
 * the folder that holds `playwright` in NODE_PATH. Nothing leaves this machine: one real server (the working tree's) runs on
 * scripts/fake-provider.js and stored sport answers, as scripts/workflow-replay.js starts it, on data made here.
 *
 * Each side is the same server behind its own small front: the front gives the side's own public/ files (with the headers
 * the server gives them) and hands /api on. What the server answered the first side is what the second side is told,
 * until the page changes something: so a difference is the web app's, never the moment's. A request only one side makes is a
 * difference too. The page's clock is this script's: it moves by the same amount on both sides after each step.
 *
 * Compared after each step: the page's address, title and whole markup (with what is typed, ticked, scrolled and focused),
 * the picture, the console, uncaught errors, failed files and the requests made. Files and their order are allowed to
 * differ: that is what a split changes.
 *
 *   journeys   a person's way through each page, at three window sizes, dark and light
 *   presses    every place of the app, and every control in it pressed once, each from a freshly opened page
 *   play       a channel and a recording really played (compared without the picture, whose moment differs)
 *   upgrade    a browser that holds the first side's files, reloaded once the server has the second's: the page must be
 *              the second side's, with no error and no stale file
 */
'use strict';
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path'), zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { Side } = require('./workflow-replay.js');

const REPO = path.join(__dirname, '..');
const WORKERS = 4;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SIZES = { wide: { width: 1440, height: 900 }, tablet: { width: 820, height: 1180 }, phone: { width: 390, height: 844 } };
const ADMIN = { username: 'admin', password: 'compare-pass-1' }, VIEWER = { username: 'compare-viewer', password: 'compare-pass-2' };

// ---- the server, and what is in it ------------------------------------------------------------------------------
/** Accounts, two providers, favourites, followed teams, a finished recording, bookings of every kind and rules. */
async function fill(side) {
    const ask = async (method, url, body, as = 'admin') => {
        const r = await side.request(method, url, { body, as });
        if (r.status >= 400) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
        return r.body;
    };
    const until = async (what, fn, ms = 90000) => {
        for (const end = Date.now() + ms; !await fn();) { if (Date.now() > end) throw new Error(`"${what}" did not happen`); await sleep(400); }
    };
    await ask('POST', '/api/auth/setup', ADMIN, null);
    side.token.admin = (await ask('POST', '/api/auth/login', ADMIN, null)).token;
    await ask('POST', '/api/auth/users', { ...VIEWER, role: 'viewer' });
    side.token.viewer = (await ask('POST', '/api/auth/login', VIEWER, null)).token;
    await ask('PUT', '/api/settings', { recordingsPath: side.recordings, minFreeSpaceGB: 1, maxConcurrentRecordings: 2, maxProviderStreams: 2 });
    const add = async (name, port) => {
        const { id } = await ask('POST', '/api/sources', { type: 'xtream', name, url: `http://127.0.0.1:${port}`, username: 'pigtv', password: 'fake' });
        await until(`${name} synced`, async () => (await ask('GET', '/api/sources/status')).some(r => r.source_id === id && r.type === 'all' && r.status === 'success'));
        return id;
    };
    const source = await add('Main', side.providerPort);
    await add('Backup', side.backupPort);
    await ask('POST', '/api/links/relink', {});
    await until('the guide', async () => (await ask('GET', '/api/library/guide?limit=500')).channels.some(c => c.programmes.length > 3));
    const { channels } = await ask('GET', '/api/library/guide?limit=500');
    const named = name => channels.find(c => c.sourceId === source && c.name.includes(name));
    for (const name of ['BBC ONE', 'FOX FOOTY']) await ask('POST', '/api/favorites', { sourceId: source, itemId: named(name).id, itemType: 'channel', stableId: named(name).stableId });
    const follows = { spoilerFree: false, sports: [{ sport: 'Australian football', leagues: ['AFL'], teams: ['Brisbane Lions'] },
        { sport: 'American football', leagues: ['NFL'], teams: ['Green Bay Packers'] }, { sport: 'Football', leagues: ['EPL'], teams: ['Arsenal'] },
        { sport: 'Motorsport', leagues: ['F1'], teams: ['Oscar Piastri'] }, { sport: 'Cricket', leagues: ['Cricket'], teams: ['Australia'] },
        { sport: 'Tennis', leagues: ['ATP Tour'], teams: [] }, { sport: 'Golf', leagues: ['PGA Tour'], teams: [] }, { sport: 'Combat', leagues: ['UFC'], teams: [] }] };
    await ask('PUT', '/api/sports/follows', follows);
    await ask('PUT', '/api/sports/follows', { sports: follows.sports.slice(0, 1), spoilerFree: true }, 'viewer');
    await until('the scores', async () => { const f = await ask('GET', '/api/sports/front'); return f.scores !== 'unavailable' && (f.games || []).some(g => /Brisbane Lions/.test(JSON.stringify(g))); });
    const book = (name, start, end, extra = {}) => { const c = named(name); return ask('POST', '/api/recordings/schedule', { sourceId: source, channelItemId: c.id, channelName: c.name,
        channelStableId: c.stableId, title: `Compare ${name}`, programStart: start, programEnd: end, preBufferMin: 0, postBufferMin: 0, ...extra }); };
    const now = Date.now(), hour = 3600e3;
    await book('BBC ONE', now - 60e3, now + 40e3); // longer than the recorder's 15 s between looks, or it can be over before it starts
    await until('a recording is finished', async () => (await ask('GET', '/api/recordings')).some(r => r.status === 'completed'), 180000);
    for (const [name, at] of [['ABC NEWS', 24], ['CHANNEL 9', 48], ['ITV1', 48], ['FOX FOOTY', 48.2]]) await book(name, now + at * hour, now + (at + 1) * hour);
    const later = named('BBC ONE').programmes.at(-1);
    await ask('POST', '/api/recordings/rules', { kind: 'series', match: later.title, title: later.title, sourceId: source, channelId: named('BBC ONE').id, channelName: named('BBC ONE').name });
    await sleep(3000);
}

// ---- one side's front -------------------------------------------------------------------------------------------
const PASSED_ON = /^\/api\/(transcode|playback|recordings\/[^/]+\/(playback|watch|media\.mp4|stream|live|download|position|markers|thumb))/;
const media = url => PASSED_ON.test(url);
/** One request as it is compared: method, address and the whole body (a password in it by its length only). */
const wrote = (req, body) => `${req.method} ${req.url} ${/^\/api\/auth\//.test(req.url) ? `(${body.length} bytes)` : body.toString()}`.trim();
/** Lines with how often each came, so one more or one fewer of the same is a difference. A logo counts once: the fakes have none, and
 *  the browser asks again for a picture that failed whenever a card is drawn again, or not, by the moment. */
function tally(lines) {
    const times = new Map();
    for (const l of lines) times.set(l, /GET \/api\/logo\//.test(l) ? 1 : (times.get(l) || 0) + 1);
    return [...times].map(([l, n]) => (n > 1 ? `${l} (${n} times)` : l)).sort();
}
/** What the server answered, by who asked, for what and after which changes: the second side is told the same. */
class Memory {
    constructor() { this.answers = new Map(); }
    key(req, body, epoch) { return `${epoch} ${req.headers.authorization || '-'} ${req.method} ${req.url} ${body}`; }
}
class Front {
    /** `leader`: its answers come from the server and are remembered; else they come from `memory`. */
    constructor(name, dir, server, memory, leader) { Object.assign(this, { name, dir, server, memory, leader, epoch: 0, asked: [], unknown: [], waiting: 0 }); }
    async start() {
        const app = express();
        app.use((req, res, next) => (req.url.startsWith('/api/') ? this.api(req, res) : next()));
        // as server/index.mts serves public/
        app.use((req, res, next) => express.static(this.dir, { setHeaders: (r, file) => { if (file.endsWith('.html')) r.set('Cache-Control', 'no-cache'); else if (this.held && req.query.v) r.set('Cache-Control', 'max-age=31536000'); } })(req, res, next));
        await new Promise(r => { this.http = http.createServer(app).listen(0, '127.0.0.1', r); });
        this.base = `http://127.0.0.1:${this.http.address().port}`;
    }
    stop() { this.http.closeAllConnections(); this.http.close(); }
    async api(req, res) {
        const parts = []; for await (const d of req) parts.push(d);
        const body = Buffer.concat(parts);
        this.asked.push(wrote(req, body));
        if (media(req.url)) return this.forward(req, res, body);
        this.waiting++;
        try {
            const change = req.method !== 'GET' && !/^\/api\/(epg\/auto-map|sources\/(estimate|test))$/.test(req.url);
            const key = this.memory.key(req, body, this.epoch);
            let answer = this.memory.answers.get(key);
            if (!answer) {
                if (!this.leader) this.unknown.push(wrote(req, body));
                answer = (async () => {
                    const r = await fetch(this.server.server.base + req.url, { method: req.method, headers: this.headers(req), ...(body.length ? { body } : {}) });
                    return { status: r.status, headers: Object.fromEntries(['content-type', 'content-disposition', 'retry-after', 'cache-control'].map(h => [h, r.headers.get(h)]).filter(h => h[1])), body: Buffer.from(await r.arrayBuffer()) };
                })();
                this.memory.answers.set(key, answer);
            }
            const a = await answer;
            if (change) this.epoch++;
            res.writeHead(a.status, a.headers); res.end(a.body);
        } catch (err) { res.writeHead(502); res.end(String(err)); } finally { this.waiting--; }
    }
    headers(req) { const h = {}; for (const n of ['authorization', 'content-type', 'range', 'x-pigtv-device', 'user-agent']) if (req.headers[n]) h[n] = req.headers[n]; return h; }
    forward(req, res, body) {
        const to = new URL(this.server.server.base + req.url);
        const up = http.request(to, { method: req.method, headers: { ...req.headers, host: to.host } }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
        up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); up.end(body);
    }
}

// ---- what a page shows ------------------------------------------------------------------------------------------
/** Runs in the page: its whole markup as text, with what markup leaves out. Scripts and stylesheets are the split's own. */
function readPage() {
    const lines = [];
    const walk = (el, depth) => {
        if (el.nodeType === 3) { const t = el.nodeValue.trim(); if (t) lines.push(' '.repeat(depth) + t); return; }
        if (el.nodeType !== 1 || /^(SCRIPT|STYLE)$/.test(el.tagName) || (el.tagName === 'LINK' && el.rel === 'stylesheet')) return;
        const more = [];
        if ('value' in el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) more.push(`value=${JSON.stringify(el.value)}`);
        if (el.checked) more.push('checked');
        if (el.disabled) more.push('off');
        if (el.scrollTop || el.scrollLeft) more.push(`scrolled=${Math.round(el.scrollLeft)},${Math.round(el.scrollTop)}`);
        if (el === document.activeElement && el !== document.body) more.push('focused');
        lines.push(`${' '.repeat(depth)}<${el.tagName.toLowerCase()} ${[...el.attributes].filter(a => a.name !== 'style' || a.value).map(a => `${a.name}=${JSON.stringify(a.value)}`).join(' ')}${more.length ? ` | ${more.join(' ')}` : ''}>`);
        for (const c of el.childNodes) walk(c, depth + 1);
    };
    walk(document.documentElement, 0);
    return `${location.hash}\n${document.title}\n${lines.join('\n')}`;
}
/** Runs in the page: every computed style of everything drawn, as one number per element (which rule wins, wherever it is). */
function readStyles() {
    const out = [];
    for (const el of document.querySelectorAll('body, body *')) {
        if (!el.getClientRects().length) continue;
        for (const pseudo of [null, '::before', '::after']) {
            const s = getComputedStyle(el, pseudo);
            if (pseudo && (s.content === 'none' || s.content === 'normal')) continue;
            let h = 7;
            for (const p of [...s].filter(n => !n.startsWith('--') || (el === document.body && !pseudo)).sort()) { const v = p + s.getPropertyValue(p).replaceAll(location.origin, ''); for (let i = 0; i < v.length; i++) h = (h * 31 + v.charCodeAt(i)) | 0; }
            out.push(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${String(el.className.baseVal ?? el.className).trim().replace(/\s+/g, '.')}${pseudo || ''} ${h}`);
        }
    }
    return out.join('\n');
}
const CONTROLS = 'a[href], button, select, input, textarea, summary, [role="button"], [tabindex="0"], [data-act], .channel-item, .epg-program, .group-header';

/** One browser window on one side. */
class View {
    constructor(front, browser) { this.front = front; this.browser = browser; this.noise = []; }
    async open({ size = 'wide', theme = 'dark', who = 'admin', time, context, real } = {}) {
        this.context = context || await this.browser.newContext({ viewport: SIZES[size], colorScheme: theme, hasTouch: size !== 'wide', isMobile: false, reducedMotion: 'reduce',
            locale: 'en-AU', timezoneId: 'Australia/Melbourne', permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
        await this.context.addInitScript(token => { if (token && !sessionStorage.getItem('compare-set')) { localStorage.setItem('authToken', token); sessionStorage.setItem('compare-set', '1'); } }, who ? this.front.server.token[who] : null);
        await this.context.addInitScript(() => { let n = 1; Math.random = () => { n = (n * 48271) % 2147483647; return n / 2147483647; }; });
        // The browser's own "Please fill out this field" fades in on the browser's clock, not the page's: kept as a console line, and its focus.
        await this.context.addInitScript(() => addEventListener('invalid', e => { e.preventDefault(); console.info(`field notice: ${e.target.id || e.target.name}: ${e.target.validationMessage}`); if (e.target === e.target.form?.querySelector(':invalid')) e.target.focus(); }, true));
        this.context.setDefaultTimeout(2500);
        this.page = await this.context.newPage();
        this.real = !!real; // a play needs real timers
        if (real) await this.page.clock.setFixedTime(time);
        else { await this.page.clock.install({ time }); await this.page.clock.pauseAt(time + 1000); }
        const base = s => String(s).replaceAll(this.front.base, '');
        // the browser's own line for a failed file has no address in it; the response below says which
        this.page.on('console', m => { if (!/^Failed to load resource: the server responded/.test(m.text())) this.noise.push(`${m.type()}: ${base(m.text())}`); });
        this.page.on('pageerror', err => this.noise.push(`uncaught: ${base(err.stack || err).split('\n')[0]}`));
        this.page.on('response', r => { if (r.status() >= 400) this.noise.push(`${r.status()} ${r.request().method()} ${base(r.url())}`); });
        this.page.on('dialog', d => { this.noise.push(`dialog: ${d.message()}`); d.dismiss().catch(() => {}); });
    }
    async go(hash, file = '/index.html') {
        await this.page.goto('about:blank');
        await this.page.goto(`${this.front.base}${file === '/index.html' ? '/' : file}${hash}`, { timeout: 20000 });
        await this.rest();
    }
    /** Until nothing is asked for and nothing moves; then the clock on by a second, and again. */
    async rest() {
        const still = async () => {
            let last = '', same = 0;
            for (let i = 0; i < 100 && same < 2; i++) {
                await sleep(this.real ? 150 : 40);
                const now = await this.page.evaluate(readPage).catch(() => `leaving ${i}`);
                same = now === last && !this.front.waiting ? same + 1 : 0;
                last = now;
            }
            return last;
        };
        await still();
        if (!this.real) for (const ms of [50, 250, 700]) { await this.page.clock.runFor(ms); await still(); }
        return still();
    }
    async look({ picture = true, styles = false, mask = ['video'] } = {}) {
        const markup = await this.rest();
        const out = { markup: markup.replaceAll(this.front.base, '').replace(/blob:\/[\w-]+/g, 'blob:'), noise: tally(this.noise.splice(0)), asked: tally(this.front.asked.splice(0)), unknown: this.front.unknown.splice(0) };
        if (picture) out.picture = await this.page.screenshot({ animations: 'disabled', caret: 'hide', mask: mask.map(m => this.page.locator(m)) });
        if (styles) out.styles = await this.page.evaluate(readStyles);
        return out;
    }
    async close() { await this.context.close(); }
}

/** A screenshot's points (8-bit RGB or RGBA, as Chromium writes them). */
function points(png) {
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20), n = png[25] === 6 ? 4 : 3, parts = [];
    for (let at = 8; at < png.length;) { const size = png.readUInt32BE(at); if (png.toString('latin1', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + size)); at += size + 12; }
    const raw = zlib.inflateSync(Buffer.concat(parts)), line = width * n, out = Buffer.alloc(line * height);
    for (let y = 0; y < height; y++) {
        const how = raw[y * (line + 1)], from = y * (line + 1) + 1, to = y * line;
        for (let x = 0; x < line; x++) {
            const left = x >= n ? out[to + x - n] : 0, up = y ? out[to + x - line] : 0, corner = x >= n && y ? out[to + x - line - n] : 0;
            const p = left + up - corner, a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
            out[to + x] = raw[from + x] + [0, left, up, (left + up) >> 1, a <= b && a <= c ? left : b <= c ? up : corner][how];
        }
    }
    return { width, height, n, out };
}
/** How many points differ in a way that can be seen. The browser itself draws a few edges a shade apart (measured, one version
 *  against itself: under 25 points, nearly all 1 to 3 of 255), so a picture differs from FEW points up. */
const SHADE = 8, FEW = 30;
function apartPoints(a, b) {
    if (a.equals(b)) return 0;
    const p = points(a), q = points(b);
    if (p.width !== q.width || p.height !== q.height) return Infinity;
    let count = 0;
    for (let i = 0; i < p.out.length; i += p.n) if (Math.abs(p.out[i] - q.out[i]) > SHADE || Math.abs(p.out[i + 1] - q.out[i + 1]) > SHADE || Math.abs(p.out[i + 2] - q.out[i + 2]) > SHADE) count++;
    return count;
}

// ---- the two together -------------------------------------------------------------------------------------------
class Compare {
    constructor({ fronts, browser, time, out }) { Object.assign(this, { fronts, browser, time, out }); this.count = { steps: 0 }; this.wrong = []; this.report = []; }
    note(name, diffs, looks) {
        this.count.steps++;
        this.report.push({ name, diffs });
        if (!diffs.length) { console.log(`✓ ${name}`); return; }
        this.wrong.push(name);
        console.log(`✖ ${name}`);
        for (const d of diffs.slice(0, 8)) console.log(`    ${d}`);
        const file = path.join(this.out, name.replace(/[^\w]+/g, '-').slice(0, 100));
        looks.forEach((l, i) => { fs.writeFileSync(`${file}.${this.fronts[i].name}.txt`, `${l.markup}\n\n${l.noise.join('\n')}\n\n${l.asked.join('\n')}\n\n${l.styles || ''}`); if (l.picture) fs.writeFileSync(`${file}.${this.fronts[i].name}.png`, l.picture); });
    }
    differences([a, b]) {
        const out = [];
        const first = (what, x, y) => { const p = x.split('\n'), q = y.split('\n'); const i = p.findIndex((l, n) => l !== q[n]); out.push(`${what}: line ${i + 1}\n      ref  ${(p[i] || '').trim().slice(0, 240)}\n      cand ${(q[i] || '(ends)').trim().slice(0, 240)}`); };
        if (a.markup !== b.markup) first('markup', a.markup, b.markup);
        if (a.styles !== b.styles) first('styles', a.styles, b.styles);
        const far = a.picture ? apartPoints(a.picture, b.picture) : 0;
        if (far >= FEW) out.push(`the picture (${far} points)`);
        if (a.noise.join('\n') !== b.noise.join('\n')) out.push(`console: ref ${JSON.stringify(a.noise).slice(0, 400)}\n      cand ${JSON.stringify(b.noise).slice(0, 400)}`);
        const only = (x, y) => x.asked.filter(l => !y.asked.includes(l));
        for (const [l, side] of [...only(a, b).map(l => [l, 'ref']), ...only(b, a).map(l => [l, 'cand'])]) out.push(`only ${side} asked: ${l.slice(0, 200)}`);
        for (const l of b.unknown) out.push(`the candidate asked what the reference did not, or at another moment: ${l.slice(0, 200)}`);
        return out;
    }
    async views(options) {
        const views = this.fronts.map(f => new View(f, this.browser));
        for (const f of this.fronts) { f.epoch = Math.max(...this.fronts.map(x => x.epoch)); f.asked = []; f.unknown = []; } // both start from the same changes
        for (const v of views) await v.open({ time: this.time, ...options });
        return views;
    }
    /** One step on both, the reference first (its answers are the candidate's). `act(page, view)`. */
    async step(views, name, act, options) {
        const looks = [];
        for (const v of views) {
            let failed = null;
            try { await act(v.page, v); } catch (err) { failed = String(err.message).split('\n')[0]; }
            const look = await v.look(options);
            if (v.page.url() === 'about:blank') failed ||= 'the page has left the app'; // two blank pages are the same
            if (failed) look.failed = failed.replaceAll(v.front.base, '');
            looks.push(look);
        }
        const diffs = this.differences(looks);
        // a step that does nothing on either side would compare as equal and prove nothing
        for (const [i, l] of looks.entries()) if (l.failed) diffs.push(`the step did not work on ${this.fronts[i].name}: ${l.failed}`);
        this.note(name, diffs, looks);
        return looks;
    }
}

// ---- the journeys -----------------------------------------------------------------------------------------------
const PLACES = {
    live: '#live', guide: '#guide', recordings: '#recordings', status: '#status', sport: '#sports',
    'sport AFL': '#sports/Australian%20football', 'sport NFL': '#sports/American%20football', 'sport football': '#sports/Football', 'sport F1': '#sports/Motorsport',
    'sport cricket': '#sports/Cricket', 'sport tennis': '#sports/Tennis', 'sport golf': '#sports/Golf', 'sport UFC': '#sports/Combat', 'sport baseball': '#sports/Baseball',
    'settings providers': '#settings/providers', 'settings backup links': '#settings/providers/backup-links', 'settings content': '#settings/channels/content',
    'settings lineup': '#settings/channels/lineup', 'settings epg': '#settings/channels/epg', 'settings playback': '#settings/playback', 'settings recording': '#settings/recording',
    'settings sport': '#settings/sport', 'settings system': '#settings/system'
};
const press = selector => async page => { await page.locator(selector).locator('visible=true').first().click({ timeout: 2500 }); };
const key = k => page => page.keyboard.press(k);
const type = (selector, text) => async page => { await page.locator(selector).locator('visible=true').first().fill(text); };
const right = selector => async page => { await page.locator(selector).locator('visible=true').first().click({ button: 'right', timeout: 2500 }); };
const narrow = o => o.size === 'phone', roomy = o => !narrow(o), admin = o => o.who === 'admin'; // the viewer here has no Settings, records nothing and follows a team with no game
/** Every ordered way through a page; each line is [what, act, options, where]. */
const JOURNEYS = {
    live: [['open', '#live', { styles: true }], ['the channel drawer', press('#channel-toggle-btn'), { styles: true }, narrow], ['open a group', page => page.locator('.group-header').nth(1).click()], ['its menu', right('.channel-item')], ['close it', key('Escape')], ['fold every group', press('#toggle-groups')], ['open every group', press('#toggle-groups')],
        ['favourite', press('.channel-item .favorite-btn')], ['search', type('#channel-search', 'fox')], ['clear', press('.search-clear')], ['fold the list', press('#sidebar-collapse-btn'), {}, roomy], ['unfold it', page => page.locator('#sidebar-expand-btn').click({ force: true }), {}, roomy]],
    guide: [['open', '#guide', { styles: true }], ['a programme', press('.epg-program:not(.past)'), { styles: true }], ['close it', key('Escape')], ['later', press('#guide-next')], ['a later programme', press('.epg-program[data-recordable="true"]')], ['record it', press('dialog button:has-text("Record")'), {}, admin],
        ['close', key('Escape')], ['earlier', press('#guide-prev')], ['search', type('#epg-search', 'news')], ['a result', press('.epg-hit')], ['close that', key('Escape')], ['one group', page => page.locator('#epg-group-select').selectOption({ index: 2 })]],
    recordings: [['open', '#recordings', { styles: true }], ['a recording\'s menu', press('#recordings-list [data-action="more"]')], ['close', key('Escape')],
        ['the filter', press('[data-action="filter"]'), { styles: true }], ['close it', key('Escape')], ['Scheduled', press('#scheduled-tab'), { styles: true }], ['a booking', press('[data-action="booking"]')], ['cancel or skip it', press('.popup-row')],
        ['undo', press('button:has-text("Undo")')], ['Recurring', press('#recurring-tab'), { styles: true }], ['a rule', press('[data-action="rule"]')], ['stop it', press('.popup-row:not([role])')], ['leave', page => page.evaluate(() => { location.hash = '#guide'; })]],
    sport: [['open', '#sports', { styles: true }], ['a card\'s menu', right('#page-sports [data-act="game"]'), {}, admin], ['close', key('Escape')], ['down the page', page => page.evaluate(() => { const p = document.querySelector('#page-sports'); p.scrollTop = 900; window.scrollTo(0, 900); })],
        ['a sport', page => page.evaluate(() => { location.hash = '#sports/American%20football'; }), { styles: true }], ['back', page => page.goBack()], ['Search', key('/')], ['for a team', type('#global-search-input', 'packers')], ['close Search', key('Escape')]],
    settings: [['open', '#settings', { styles: true }], ...['channels', 'playback', 'recording', 'sports', 'system'].map(t => [t, press(`.tab[data-tab="${t}"]`), { styles: true }, admin]), ['numbers', async page => { await page.click('.tab[data-tab="channels"]'); await page.click('.subtab[data-subtab="lineup"]'); }, { styles: true }, admin],
        ['EPG matching', press('.subtab[data-subtab="epg"]'), { styles: true }, admin], ['light theme', async page => { await page.click('.tab[data-tab="system"]'); await page.locator('#setting-theme').selectOption('light'); }, {}, admin], ['Status', '#status', { styles: true }]]
};

/** Its own fronts and answers, so jobs run side by side without one's changes reaching another's steps. */
async function apart(t, fn) {
    const memory = new Memory(), fronts = [];
    for (const [i, f] of t.fronts.entries()) { const own = new Front(f.name, f.dir, f.server, memory, i === 0); await own.start(); fronts.push(own); }
    try { return await fn(Object.assign(Object.create(t), { fronts })); } finally { for (const f of fronts) f.stop(); }
}
/** Runs the jobs `WORKERS` at a time. */
async function all(t, jobs) {
    let next = 0;
    await Promise.all(Array.from({ length: WORKERS }, async () => { while (next < jobs.length) await apart(t, jobs[next++]); }));
}

/** [what, act, options, where] in one browser window a side. A step that fails is a difference, also when it fails on both sides; one
 *  that a size or person does not have says so in `where` and is left out there. */
async function way(t, name, options, steps) {
    const views = await t.views(options);
    for (const [what, act, looking, where] of steps) if (!where || where(options)) await t.step(views, `${name}: ${what}`, (page, v) => (typeof act === 'string' ? v.go(act) : act(page, v)), looking);
    for (const v of views) await v.close();
}
function journeys({ only, sizes }) {
    const jobs = [];
    for (const [size, theme, who] of [['wide', 'dark', 'admin'], ['wide', 'light', 'admin'], ['tablet', 'dark', 'admin'], ['phone', 'dark', 'admin'], ['phone', 'light', 'viewer']].filter(r => sizes.includes(r[0]))) {
        for (const [name, steps] of Object.entries(JOURNEYS)) if (only(`journey ${name}`)) jobs.push(t => way(t, `${name}, ${size} ${theme} ${who}`, { size, theme, who }, steps));
    }
    if (only('journey signin')) for (const size of sizes) jobs.push(t => way(t, `sign in, ${size}`, { size, who: null }, [
        ['open', (page, v) => v.go('', '/login.html'), { styles: true }],
        ['a wrong password', async page => { await page.fill('#username', 'admin'); await page.fill('#password', 'nope-nope-1'); await page.click('#submit-btn'); }, { styles: true }],
        ['signed in', async page => { await page.fill('#username', ADMIN.username); await page.fill('#password', ADMIN.password); await page.click('#submit-btn'); await page.waitForURL(u => !/login/.test(String(u))); }]]));
    return jobs;
}

/** Every place, opened fresh, and every kind of control in it pressed once, each from the page as it opens. */
function presses({ only }) {
    return Object.entries(PLACES).filter(([name]) => only(`press ${name}`)).map(([name, hash]) => async t => {
        let views = await t.views({ size: 'wide' });
        await t.step(views, `${name}: opened`, (page, v) => v.go(hash), { styles: true });
        // one of each kind: a second channel or programme runs the same code. Leaving the page and playing have their own parts
        const kinds = await views[0].page.evaluate(sel => { const seen = new Set(), out = []; [...document.querySelectorAll(sel)].filter(el => el.checkVisibility({ visibilityProperty: true }) && el.getClientRects().length).forEach((el, i) => {
            const kind = `${el.tagName} ${String(el.className.baseVal ?? el.className).replace(/\s*\b(active|playing|is-\w+|current|btn|btn-\w+)\b/g, '')} ${el.id || el.dataset.act || el.dataset.action || el.dataset.tab || ''} ${el.closest('[id]')?.id || ''}`.trim().replace(/\s+/g, ' ');
            if (seen.has(kind) || /^A nav-link|channel-item|logout|epg-channel-name/.test(kind)) return; seen.add(kind); out.push([i, kind]); }); return out; }, CONTROLS);
        for (const [i, kind] of kinds) {
            for (const v of views) await v.close();
            views = await t.views({ size: 'wide' });
            for (const v of views) { await v.go(hash); v.noise = []; v.front.asked = []; v.front.unknown = []; }
            await t.step(views, `${name}: press ${kind.slice(0, 90)}`, async page => {
                const el = await page.evaluateHandle(([sel, n]) => [...document.querySelectorAll(sel)].filter(e => e.checkVisibility({ visibilityProperty: true }) && e.getClientRects().length)[n], [CONTROLS, i]);
                const tag = await el.evaluate(n => n.tagName);
                if (tag === 'SELECT') await el.evaluate(n => { n.selectedIndex = n.options.length - 1; n.dispatchEvent(new Event('change', { bubbles: true })); });
                else if (tag === 'TEXTAREA' || await el.evaluate(n => n.matches('input[type=text], input[type=search], input:not([type])'))) await el.evaluate(n => { n.focus(); n.value = 'fox'; n.dispatchEvent(new Event('input', { bubbles: true })); });
                else await el.evaluate(n => { n.focus(); n.click(); if (n.matches('.sport-toggle')) n.blur(); }); // that one is off while it saves: the browser takes its focus or not, by the moment
            });
        }
        for (const v of views) await v.close();
    });
}

// A play's own requests are compared too. Ids, tokens and times are its own. What it reads over and over (a piece of video, a playlist,
// the state) falls in one step or the next by the moment, so that is compared once for the whole play; the rest with its step
const OVER = /^(GET|HEAD) \/api\/(transcode\/|playback\/conflict|recordings\/active|library\/guide\/version|recordings\/[^/]+\/(media\.mp4|live|stream))/;
const plain = l => l.replace(/([?&]token=)[^&\s]+/g, '$1<token>').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, '<id>').replace(/\b[0-9a-f]{16,}\b/g, '<session>')
    .replace(/seg\d+/g, 'seg<n>').replace(/"(resolveMs|totalMs|watchedSec|position_sec)":[\d.]+/g, '"$1":<n>');
const each = lines => lines.flatMap(l => { const m = / \((\d+) times\)$/.exec(l); return Array(m ? Number(m[1]) : 1).fill(plain(m ? l.slice(0, m.index) : l)); });
const playAsked = lines => { const all = each(lines); return { asked: tally(all.filter(l => !OVER.test(l))), over: all.filter(l => OVER.test(l)) }; };

/**
 * A channel and a recording really played. What depends on the moment is not compared: the picture, times, ids, how near live
 * the player stands. The reference plays once before it counts: the server knows more of a channel once it has played.
 */
async function play(t) {
    const steady = look => ({ ...look, picture: undefined, noise: look.noise.map(l => l.replace(/\b[0-9a-f]{16}\b/g, '<session>')), ...playAsked(look.asked), unknown: [],
        markup: look.markup.replace(/blob:\S+?"/g, 'blob"').replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/g, '<id>').replace(/\d+:\d\d(:\d\d)?/g, '<time>').replace(/style=\\?"[^"]*(left|width)[^"]*"/g, 'style').replace(/value="[\d.]+"/g, 'value')
            .replace(/ \| scrolled=[\d,]+>/g, '>').replace(/<button class="watch-btn( at-live)?" id="btn-go-live"[^>]*>/, '<live button>') });
    // what a side recorded is stopped and deleted, so the next one starts from the same server
    const tidy = async known => {
        const server = t.fronts[0].server, rows = async () => (await server.request('GET', '/api/recordings')).body.filter(r => !known.has(r.id));
        for (const r of await rows()) await server.request('DELETE', `/api/recordings/${r.id}`);
        for (const r of (await server.request('GET', '/api/recordings/scheduled')).body) await server.request('DELETE', `/api/recordings/scheduled/${r.id}`);
        for (let i = 0; i < 40 && (await server.request('GET', '/api/recordings/active')).body.length; i++) await sleep(500);
        for (const r of await rows()) await server.request('DELETE', `/api/recordings/${r.id}`);
    };
    // nothing starts recording by itself meanwhile: the rule and the bookings go first
    const seeded = t.fronts[0].server;
    for (const r of (await seeded.request('GET', '/api/recordings/rules')).body) await seeded.request('DELETE', `/api/recordings/rules/${r.id}`);
    for (const r of (await seeded.request('GET', '/api/recordings/scheduled')).body) await seeded.request('DELETE', `/api/recordings/scheduled/${r.id}`);
    for (let i = 0; i < 40 && (await seeded.request('GET', '/api/recordings/active')).body.length; i++) await sleep(500);
    const run = async (name, steps, size = 'wide') => {
        const all = [], known = new Set((await t.fronts[0].server.request('GET', '/api/recordings')).body.map(r => r.id));
        for (const f of [t.fronts[0], ...t.fronts]) { // one after the other: they share the provider's connections
            const v = new View(f, t.browser);
            f.memory = new Memory(); f.asked = []; f.unknown = []; // each hears the server itself: what is active changes by itself here
            await v.open({ size, time: t.time, real: true });
            const looks = [];
            for (const [what, act] of steps) {
                let failed = '';
                try { await act(v.page, v); } catch (err) { failed = String(err.message).split('\n')[0]; }
                const look = steady(await v.look({ picture: false }));
                looks.push([what, look, failed]);
            }
            looks.push(['what it read over and over', { markup: '', noise: [], unknown: [], asked: [...new Set(looks.flatMap(l => l[1].over))].sort() }, '']);
            await v.close(); await tidy(known);
            all.push(looks);
        }
        all.shift();
        all[0].forEach(([what, look, failed], i) => t.note(`${name}: ${what}`, [...t.differences([look, all[1][i][1]]), ...[failed, all[1][i][2]].filter(Boolean).map(f => `the step did not work: ${f}`)], [look, all[1][i][1]]));
    };
    const playing = async page => page.waitForFunction(() => [...document.querySelectorAll('video')].some(v => !v.paused && v.currentTime > 0.5 && v.videoWidth), null, { timeout: 40000 });
    const move = async page => { await page.mouse.move(800, 400); await page.mouse.move(820, 420); };
    await run('play a channel', [
        ['open', (p, v) => v.go('#live')],
        ['it plays', async p => { await p.locator('.channel-item', { hasText: 'BBC ONE' }).locator('visible=true').first().click(); await playing(p); await sleep(7000); }],
        ['captions menu', async p => { await move(p); await p.locator('#player-captions-btn').click(); }], ['more menu', async p => { await p.locator('#btn-overflow').click(); }],
        ['favourite, and not', async p => { for (const n of [1, 2]) { await move(p); await p.locator('#btn-favourite').click(); await sleep(300 * n); } }],
        ['mute', async p => { await move(p); await p.locator('#btn-mute').click(); }], ['keys', async p => { for (const k of ['m', 'ArrowLeft', 'i']) await p.keyboard.press(k); await sleep(6000); }],
        ['on the Guide: the bar', async p => { await p.locator('.nav-link[data-page="guide"]').click(); }], ['back', async p => { await p.locator('.nav-link[data-page="live"]').click(); }],
        ['next channel', async p => { await p.keyboard.press('PageDown'); await sleep(1500); await playing(p); await sleep(7000); }],
        ['record', async p => { await move(p); await p.locator('#btn-record').click(); await sleep(500); }], ['stop', async p => { await move(p); await p.locator('#btn-stop').click(); await sleep(500); }]]);
    await run('play a recording', [['open', (p, v) => v.go('#recordings')],
        ['it plays', async p => { await p.locator('#recordings-list button:has-text("Play"), #recordings-list [aria-label^="Play"]').locator('visible=true').first().click(); await playing(p); await sleep(2000); }],
        ['close', async p => { await p.keyboard.press('Escape'); await sleep(500); }]]);
    await run('play from the Guide', [['open', (p, v) => v.go('#guide')], ['a channel', async p => { await p.locator('.epg-channel-info').locator('visible=true').nth(1).click(); await playing(p); await sleep(7000); }], ['stop', async p => { await move(p); await p.locator('#btn-stop').click(); }]]);
}

/** A browser that holds the reference's files, once the server has the candidate's: reloaded, it must be the candidate. */
async function upgrade(t, { only }) {
    if (!only('upgrade')) return;
    const [ref, cand] = t.fronts;
    for (const [from, to, name] of [[ref, cand, 'the new version over the old one\'s files'], [cand, ref, 'back to the old version over the new one\'s files']]) {
        const memory = ref.memory;
        const own = new Front('moving', from.dir, from.server, memory, true);
        own.epoch = Math.max(ref.epoch, cand.epoch);
        own.held = true; // harder than the server: a file is never asked for again until its ?v= changes, as a proxy may keep it
        await own.start();
        const v = new View(own, t.browser), clean = new View(to, t.browser);
        to.epoch = own.epoch;
        await v.open({ time: t.time });
        for (const place of ['#live', '#sports', '#recordings', '#settings/recording']) await v.go(place);
        own.dir = to.dir; // the server now has the other version
        v.noise = []; own.asked = []; own.unknown = [];
        await clean.open({ time: t.time });
        for (const place of ['#live', '#sports', '#recordings', '#settings/recording']) await clean.go(place); // so both pages' clocks say the same
        clean.noise = [];
        for (const place of ['#live', '#sports', '#guide', '#recordings', '#settings/recording']) {
            const got = [], files = [];
            for (const view of [clean, v]) {
                view.front.asked = []; view.front.unknown = [];
                const seen = [];
                const listen = r => { if (/\.(js|css)(\?|$)/.test(r.url())) seen.push(r); };
                view.page.on('response', listen);
                await view.page.goto(`${view.front.base}/${place}`, { timeout: 20000 }); await view.rest();
                view.front.asked = []; view.front.unknown = [];
                await view.page.reload({ timeout: 20000 }); await view.rest();
                view.page.off('response', listen);
                const bodies = {};
                for (const r of seen) { const u = new URL(r.url()); bodies[u.pathname] = await r.body().then(b => b.toString()).catch(() => null); }
                files.push(bodies);
                const look = await view.look({ styles: true });
                got.push({ ...look, asked: look.asked.filter(l => !/\/api\/logo\//.test(l)), unknown: [] }); // a logo already held is not asked for
            }
            const stale = Object.entries(files[1]).filter(([f, text]) => text !== null && text !== fs.readFileSync(path.join(to.dir, f), 'utf8')).map(([f]) => `an old copy of ${f} ran`);
            t.note(`upgrade, ${name}: ${place}`, [...t.differences(got), ...stale], got);
        }
        await v.close(); await clean.close(); own.stop();
    }
}

// ---- running it -------------------------------------------------------------------------------------------------
function options(argv) {
    const o = { ref: null, cand: '.', only: null, sizes: Object.keys(SIZES), presses: true, out: null, list: false, parts: null };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], value = () => { if (argv[i + 1] === undefined) throw new Error(`${a} needs a value`); return argv[++i]; };
        if (a === '--ref') o.ref = value(); else if (a === '--cand') o.cand = value(); else if (a === '--only') o.only = value().split(',').map(s => s.trim()).filter(Boolean);
        else if (a === '--sizes') o.sizes = value().split(','); else if (a === '--no-presses') o.presses = false; else if (a === '--out') o.out = path.resolve(value()); else if (a === '--list') o.list = true;
        else throw new Error(`unknown option ${a}`);
    }
    if (o.sizes.some(s => !SIZES[s])) throw new Error(`--sizes: ${Object.keys(SIZES).join(', ')}`);
    if (!o.ref && !o.list) throw new Error('--ref <commit, branch or folder> is needed');
    return o;
}
/** A version's public/ on its own, so an edit made meanwhile changes nothing. */
function publicOf(spec, to) {
    fs.mkdirSync(to, { recursive: true });
    if (fs.existsSync(spec)) fs.cpSync(path.join(spec, 'public'), path.join(to, 'public'), { recursive: true });
    else execFileSync('tar', ['-x', '-C', to], { input: execFileSync('git', ['archive', spec, 'public'], { cwd: REPO, maxBuffer: 1 << 28 }) });
    return path.join(to, 'public');
}

async function main(argv) {
    const o = options(argv);
    if (o.list) { console.log([...Object.keys(JOURNEYS).map(j => `journey ${j}`), 'journey signin', ...Object.keys(PLACES).map(p => `press ${p}`), 'play', 'upgrade'].join('\n')); return 0; }
    const only = name => !o.only || o.only.some(w => (w === 'play' ? name === w : name.includes(w)));
    const { chromium } = require('playwright');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigtv-web-'));
    const out = o.out || path.join(root, 'differences');
    fs.mkdirSync(out, { recursive: true });
    const sides = { ref: publicOf(o.ref, path.join(root, 'ref')), cand: publicOf(o.cand, path.join(root, 'cand')) };
    const browser = await chromium.launch();
    const t = new Compare({ fronts: [], browser, time: Date.now(), out });
    /** A server of its own, filled, for one part: what the presses switch off or hide is not there to spoil the plays. */
    const on = async (name, part) => {
        const server = new Side(name, root), memory = new Memory();
        try {
            await server.prepare(REPO); await server.startProviders(); await server.start();
            console.log('filling the server…');
            await fill(server);
            t.time = Date.now(); t.fronts = [];
            for (const side of ['ref', 'cand']) { const f = new Front(side, sides[side], server, memory, side === 'ref'); await f.start(); t.fronts.push(f); }
            await part();
        } finally {
            for (const f of t.fronts) f.stop();
            if (server.server) await server.stop();
            for (const p of server.providers || []) p.kill('SIGKILL');
        }
    };
    try {
        const jobs = [...journeys({ only, sizes: o.sizes }), ...(o.presses ? presses({ only }) : [])];
        if (jobs.length || only('upgrade')) await on('server', async () => { await all(t, jobs); await upgrade(t, { only }); });
        if (only('play')) await on('plays', () => play(t));
        console.log(`\n${t.count.steps} steps compared, ${t.wrong.length} differ`);
        fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify({ steps: t.count.steps, differ: t.wrong, report: t.report }, null, 1));
        console.log(`details: ${out}`);
        return t.wrong.length || !t.count.steps ? 1 : 0;
    } finally {
        await browser.close();
        if (o.out) fs.rmSync(root, { recursive: true, force: true });
    }
}

if (require.main !== module) module.exports = { Compare, Front, JOURNEYS, Memory, playAsked, tally, way };
else main(process.argv.slice(2)).then(code => process.exit(code), err => { console.error(err.stack || err.message); process.exit(2); });
