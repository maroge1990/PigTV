const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { loadUi } = require('./helpers/webUi');
const { webSource } = require('./helpers/webSource');

// #62: the Recordings page player. Play resolves the address through /playback?async=1 (or /watch for a recording
// still in progress), says "Preparing…" while the server prepares, plays what it returns (hls.js for HLS, natively
// otherwise) and writes every failure in the player with Try again. The real RecordingsPage and api.js run in a vm
// with a small fake DOM and a fake clock.
const js = (file) => webSource(`js/${file}`);

function el(extra = {}) {
    const listeners = {};
    const attrs = {};
    const node = {
        innerHTML: '', hidden: false, className: '', disabled: false, listeners, attrs,
        addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
        setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: (k) => (k in attrs ? attrs[k] : null),
        removeAttribute: (k) => { delete attrs[k]; },
        pause() { this.paused = true; }, play() { return Promise.resolve(); }, load() {}, focus() {}, remove() { this.removed = true; },
        fire(type) { (listeners[type] || []).slice().forEach(fn => fn({ target: node })); },
        ...extra
    };
    Object.defineProperty(node, 'src', { get: () => attrs.src || '', set: (v) => { attrs.src = v; } });
    return node;
}

function make(respond, { hls = null, nativeHls = false, holdClock = false } = {}) {
    const requests = [], bodies = [];
    const delays = [];
    let overlay;
    const document = {
        hidden: false, activeElement: null, body: { appendChild: () => {} },
        getElementById: () => null,
        addEventListener: () => {}, removeEventListener: () => {},
        makeOverlay() {
            overlay = el({ querySelector: (sel) => overlay.parts[sel] || null });
            const state = el({});
            const retry = el();
            Object.defineProperty(state, 'innerHTML', { get: () => state._html || '', set: (v) => { state._html = v; state._retry = v.includes('data-state-action') ? retry : null; } });
            state.querySelector = () => state._retry;
            state.retry = retry;
            overlay.parts = {
                video: el({ canPlayType: () => (nativeHls ? 'maybe' : ''), currentTime: 0, paused: true }),
                '.recording-player-status': state,
                '.recording-player-close': el(), '.ad-markers': el(), '.skip-ad-btn': el()
            };
            return overlay;
        }
    };
    const context = vm.createContext({
        console: { ...console, error() {}, warn() {} }, localStorage: { getItem: () => 'tok' }, document, AbortController,
        // The fake clock: a wait is recorded and ends at once (nothing in the page is timed in real seconds).
        setTimeout: (fn, ms) => { delays.push(ms); if (!holdClock) Promise.resolve().then(fn); return 0; },
        setInterval: () => 0, clearInterval: () => {}, clearTimeout: () => {},
        fetch: async (url, opts = {}) => { requests.push(String(url)); bodies.push([opts.method || 'GET', String(url), opts.body]); return respond(String(url), opts.method || 'GET'); }
    });
    context.window = context;
    if (hls) context.Hls = hls;
    loadUi(context); // before createElement exists: ui.js builds no toast, and UI.toast is a recorder anyway
    vm.runInContext(js('api.js'), context);
    document.createElement = document.makeOverlay;
    vm.runInContext(webSource('js/pages/RecordingsPage.js'), context);
    const page = new context.RecordingsPage({});
    return { context, page, requests, bodies, delays, get overlay() { return overlay; }, status: () => overlay.parts['.recording-player-status'], video: () => overlay.parts.video };
}

const json = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body });
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
const playbackAnswer = { url: '/api/recordings/7/media.mp4', container: 'mp4', durationSec: 1800 };

test('#62: Play resolves through /playback?async=1, says Preparing while the server prepares, then plays the returned address', async () => {
    let asked = 0;
    const t = make((url) => {
        if (url.includes('/position')) return json({ position_sec: 0 });
        asked++;
        return asked < 3 ? json({ status: 'preparing', retryAfterSec: 3 }, 202) : json(playbackAnswer);
    });
    const playing = t.page.play(7);
    await settle();
    assert.equal(t.requests.filter(u => u.includes('/playback')).length, 3, 'asked again while the server said preparing');
    assert.ok(t.requests.every(u => !u.includes('/stream')), 'never the raw stream');
    assert.ok(t.requests.filter(u => u.includes('/playback')).every(u => u.includes('async=1')));
    assert.deepEqual(t.delays, [3000, 3000], 'waited as the server asked');
    await playing;
    assert.equal(t.video().src, '/api/recordings/7/media.mp4?token=tok');
    assert.equal(t.status().hidden, true, 'the status is gone once it plays');
});

test('#514: "Preparing" ends after 15 minutes of real time, slow answers included', async () => {
    let now = 0;
    const t = make((url) => { if (url.includes('/playback')) now += 60 * 1000; return url.includes('/position') ? json({}) : json({ status: 'preparing', retryAfterSec: 3 }, 202); });
    t.context.Date = { now: () => now };
    await t.page.play(7);
    assert.equal(t.requests.filter(u => u.includes('/playback')).length, 15);
    assert.match(t.status().innerHTML, /Try again/);
});

test('#62: while the server prepares, the player says "Preparing…"', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const t = make((url) => (url.includes('/position') ? json({}) : gate.then(() => json(playbackAnswer))));
    const playing = t.page.play(7);
    await settle();
    assert.equal(t.status().hidden, false);
    assert.match(t.status().innerHTML, /Preparing…/);
    release();
    await playing;
    assert.equal(t.status().hidden, true);
});

test('#559: a recording that can never be played says why, with nothing to try again', async () => {
    const why = 'This recording changes format part-way and can\'t be played here. Its parts can be downloaded one by one in PigTV on the web.';
    const t = make((url) => (url.includes('/position') ? json({}) : json({ status: 'failed', reason: 'remux-failed', code: 'parts-only', error: why }, 500)));
    await t.page.play(7);
    assert.equal(t.status().hidden, false);
    assert.match(t.status().innerHTML.replace(/&#0?39;|&apos;/g, '\''), /changes format part-way and can't be played here\. Its parts/);
    assert.doesNotMatch(t.status().innerHTML, /Try again/);
});

test('#62: a failed preparation is written in the player with Try again, which asks again', async () => {
    let failing = true;
    const t = make((url) => {
        if (url.includes('/position')) return json({});
        return failing ? json({ status: 'failed', error: 'The server could not prepare this recording for playback' }, 500) : json(playbackAnswer);
    });
    await t.page.play(7);
    assert.equal(t.status().hidden, false);
    assert.match(t.status().innerHTML, /could not be prepared for playback/);
    assert.match(t.status().innerHTML, /Try again/);
    assert.ok(!/<video[^>]*src/.test(t.status().innerHTML));
    failing = false;
    t.status().retry.fire('click');
    await settle();
    assert.equal(t.video().src, '/api/recordings/7/media.mp4?token=tok');
    assert.equal(t.status().hidden, true);
});

test('#62: a media error on the element shows the message and Try again instead of a black box', async () => {
    const t = make((url) => (url.includes('/position') ? json({}) : json(playbackAnswer)));
    await t.page.play(7);
    t.video().fire('error');
    assert.equal(t.status().hidden, false);
    assert.match(t.status().innerHTML, /stopped playing/);
    assert.match(t.status().innerHTML, /Try again/);
    assert.equal(t.video().src, '', 'the broken source is dropped');
});

test('#62: an HLS answer plays through hls.js with the token, and a fatal hls.js error is shown', async () => {
    const made = [];
    class FakeHls {
        static isSupported() { return true; }
        constructor(config) { this.config = config; this.handlers = {}; made.push(this); }
        on(event, fn) { this.handlers[event] = fn; }
        loadSource(url) { this.url = url; }
        attachMedia(video) { this.video = video; }
        destroy() { this.destroyed = true; }
    }
    FakeHls.Events = { ERROR: 'error' };
    FakeHls.ErrorTypes = { MEDIA_ERROR: 'mediaError' };
    const t = make((url) => (url.includes('/position') ? json({}) : json({ url: '/api/recordings/7/live/master.m3u8', container: 'hls' })), { hls: FakeHls });
    await t.page.play(7, { watch: true });
    assert.equal(made.length, 1);
    assert.equal(made[0].url, '/api/recordings/7/live/master.m3u8?token=tok');
    assert.equal(made[0].config.startPosition, 0, 'a recording in progress plays from its start');
    assert.equal(t.video().src, '', 'not set as a plain source');
    made[0].handlers.error('error', { fatal: true, type: 'networkError', details: 'manifestLoadError' });
    assert.equal(made[0].destroyed, true);
    assert.match(t.status().innerHTML, /Try again/);
});

test('#62: closing the player while it is still preparing stops asking', async () => {
    const t = make((url) => (url.includes('/position') ? json({}) : json({ status: 'preparing', retryAfterSec: 3 }, 202)), { holdClock: true });
    const playing = t.page.play(7);
    await settle();
    assert.deepEqual(t.delays, [3000], 'waiting for the next ask');
    const before = t.requests.length;
    t.page.closePlayer();
    await settle();
    assert.equal(t.requests.length, before, 'no further ask once closed');
    assert.equal(t.overlay.removed, true);
    void playing;
});

// #62 (C-L): a recording in progress plays from its start through /watch.
function tileOf(page, item) { return page.tileHtml(item, null); }

test('#62: "Watch from start" opens the player on /watch, not /playback or /stream', async () => {
    const t = make((url) => json({ url: '/api/recordings/5/live/master.m3u8', container: 'hls', recording: true, durationSec: 60 }), { nativeHls: true });
    t.page.data.recordings = [{ id: 5, title: 'Match', status: 'recording', watch_live: true, position_sec: 900 }];
    t.page.play(5, { watch: true, live: false });
    await settle();
    assert.deepEqual(t.requests, ['/api/recordings/5/watch'], 'no resume question, no playback, no stream');
    assert.equal(t.video().src, '/api/recordings/5/live/master.m3u8?token=tok', 'Safari plays the playlist natively');
});

test('#62: asking to watch keeps asking while the first piece is made, and plays the finished recording if it finished meanwhile', async () => {
    let n = 0;
    const t = make((url) => {
        if (url.endsWith('/watch')) return n++ === 0 ? json({ status: 'preparing', retryAfterSec: 2 }, 202) : json({ error: 'Recording is finished: play it instead', finished: true }, 409);
        return json(playbackAnswer);
    });
    await t.page.play(7, { watch: true });
    assert.deepEqual(t.requests, ['/api/recordings/7/watch', '/api/recordings/7/watch', '/api/recordings/7/playback?async=1&audio=1']);
    assert.deepEqual(t.delays, [2000]);
    assert.equal(t.video().src, '/api/recordings/7/media.mp4?token=tok');
});

// #62: Find breaks, as the Apple app's per-recording action.
const labels = (page, item) => { page.data.recordings = [item]; return page.menuItems(`recording:${item.id}`).map(i => i.label); };

test('#62: the menu offers Find breaks (or Retry / again) unless a search is running or no detector exists, and never on one still recording', () => {
    const t = make(() => json({}));
    const base = { id: 3, title: 'News', status: 'completed' };
    assert.ok(labels(t.page, base).includes('Find breaks'));
    assert.ok(labels(t.page, { ...base, ad_detect_status: 'done' }).includes('Find breaks again'));
    assert.ok(labels(t.page, { ...base, ad_detect_status: 'failed' }).includes('Retry finding breaks'));
    for (const status of ['running', 'pending', 'unavailable']) {
        assert.ok(!labels(t.page, { ...base, ad_detect_status: status }).some(l => /breaks/.test(l)), status);
    }
    assert.ok(!labels(t.page, { ...base, status: 'recording' }).some(l => /breaks/.test(l)));
});

test('#62: choosing Find breaks posts detect-ads, says so, and refreshes so the card shows it running', async () => {
    const t = make((url, method) => json(method === 'POST' ? { success: true, queued: true } : []));
    t.page.refresh = async () => { t.refreshed = true; };
    t.page.startBreaksWatch = () => { t.watching = true; };
    t.page.data.recordings = [{ id: 3, title: 'News', status: 'completed' }];
    t.page.menuItems('recording:3').find(i => i.label === 'Find breaks').run();
    await settle();
    assert.deepEqual(t.requests, ['/api/recordings/3/detect-ads']);
    assert.match(t.context.toasts[0][0], /Looking for commercial breaks/);
    assert.ok(t.refreshed && t.watching, 'the progress is followed until the search ends');
});

test('#62: a refused Find breaks (already analysing) is told, not lost', async () => {
    const t = make(() => json({ error: 'Already analysing' }, 409));
    t.page.refresh = async () => {};
    t.page.data.recordings = [{ id: 3, title: 'News', status: 'completed' }];
    t.page.menuItems('recording:3').find(i => i.label === 'Find breaks').run();
    await settle();
    assert.match(t.context.toasts[0][0], /Already analysing/);
    assert.equal(t.context.toasts[0][1].kind, 'error');
});

test('#62: how a search this page asked for ended is said once, in a notice', () => {
    const t = make(() => json({}));
    t.page._breaksAsked = new Set(['3', '4', '5']);
    t.page.data.recordings = [{ id: 3, title: 'News', ad_detect_status: 'done' }, { id: 4, title: 'Quiz', ad_detect_status: 'failed', ad_detect_error: 'comskip crashed' }, { id: 5, title: 'Film', ad_detect_status: 'running' }];
    t.page.tellBreaksDone();
    t.page.tellBreaksDone();
    assert.deepEqual(t.context.toasts.map(([m, o]) => [m, o && o.kind]), [['Breaks found in News.', undefined], ['Could not find the breaks in Quiz. comskip crashed', 'error']]);
    assert.deepEqual([...t.page._breaksAsked], ['5']);
});

test('#514: a recording whose only sound is Dolby says so in a browser that cannot play it, and is quiet otherwise', async () => {
    const shown = async (audioCodecs, canPlayDolby = false, stereoUrl = undefined) => {
        const t = make(() => json({ ...playbackAnswer, audioCodecs, stereoUrl }));
        const note = el({ hidden: true });
        const makeOverlay = t.context.document.createElement;
        t.context.document.createElement = () => {
            const overlay = makeOverlay();
            overlay.parts['.recording-sound-note'] = note;
            overlay.parts.video.canPlayType = (type) => (canPlayDolby && /ec-3|ac-3/.test(type) ? 'probably' : '');
            return overlay;
        };
        t.page.play(7);
        await settle();
        assert.equal(t.video().src.startsWith(stereoUrl && !canPlayDolby ? stereoUrl : '/api/recordings/7/media.mp4'), true, 'it plays either way');
        assert.ok(t.requests.some(u => u.includes('/playback?async=1&audio=1')), 'the web asks for the sound tracks');
        return note.hidden ? null : note.textContent;
    };
    assert.match(await shown(['eac3']), /only Dolby sound/);
    assert.match(await shown(['ac3']), /only Dolby sound/);
    assert.equal(await shown(['eac3'], false, '/api/recordings/7/stereo.mp4'), null, 'the stereo version plays');
    assert.equal(await shown(['eac3'], true, '/api/recordings/7/stereo.mp4'), null, 'Safari keeps the Dolby one');
    assert.equal(await shown(['eac3', 'aac']), null);
    assert.equal(await shown(['aac']), null);
    assert.equal(await shown(['eac3'], true), null, 'Safari plays Dolby');
    assert.equal(await shown(undefined), null, 'unknown: nothing is said');
});

test('#514: watching a recording in progress whose Dolby sound the browser cannot decode says why, not "stopped playing"', async () => {
    const handlers = {};
    class Hls {
        static isSupported() { return true; }
        static Events = { ERROR: 'error', LEVEL_UPDATED: 'level' };
        static ErrorTypes = { MEDIA_ERROR: 'mediaError' };
        on(e, fn) { handlers[e] = fn; }
        loadSource() {} attachMedia() {} recoverMediaError() { recovered++; } destroy() {}
        static getMediaSource() { return source(); }
    }
    let recovered = 0;
    const t = make(() => json({ url: '/api/recordings/7/live/master.m3u8', container: 'hls', recording: true }), { hls: Hls, holdClock: true });
    t.page.play(7, { watch: true });
    await settle();
    // any other codec trouble keeps its one recovery, and is not called Dolby
    let playsDolby = true; // then it is the picture it refused
    const asks = { isTypeSupported: (type) => playsDolby || !/ac-3|ec-3/.test(type) };
    let source = () => asks; // the one hls.js uses; the page's own MediaSource, when there is one, says the opposite
    t.context.MediaSource = { isTypeSupported: (type) => !asks.isTypeSupported(type) };
    for (const other of [{ details: 'bufferAddCodecError', mimeType: 'video/mp4;codecs=hvc1.2.4.L153.B0,mp4a.40.2' }, { details: 'bufferIncompatibleCodecsError' },
        { details: 'bufferAddCodecError', mimeType: 'video/mp4;codecs=ec-3,hvc1.2.4.L153.B0' }]) {
        handlers.error({}, { fatal: true, type: 'mediaError', ...other });
        assert.equal(recovered, 1);
        assert.doesNotMatch(t.status().innerHTML, /Dolby/);
    }
    playsDolby = false;
    const again = async () => { t.page.closePlayer(); t.page.play(7, { watch: true }); await settle(); };
    // no media source to ask, or one that fails: not known, so the recovery stays
    for (const unknown of [() => undefined, () => ({ isTypeSupported() { throw new Error('no'); } })]) {
        source = unknown;
        await again();
        recovered = 0;
        handlers.error({}, { fatal: true, type: 'mediaError', details: 'bufferAddCodecError', mimeType: 'video/mp4;codecs=ec-3,avc1.64001E' });
        assert.equal(recovered, 1);
        assert.doesNotMatch(t.status().innerHTML, /Dolby/);
    }
    source = () => asks;
    delete t.context.MediaSource; // ManagedMediaSource alone, as on an iPhone
    await again();
    handlers.error({}, { fatal: true, type: 'mediaError', details: 'bufferAddCodecError', mimeType: 'video/mp4;codecs=ec-3,avc1.64001E' }); // as Edge 159 reports it
    assert.match(t.status().innerHTML, /Dolby sound/);
    assert.doesNotMatch(t.status().innerHTML, /stopped playing/);
});

const at = (t, sec) => { t.video().currentTime = sec; };
const saved = (t) => t.bodies.filter(b => b[0] === 'PUT').map(b => JSON.parse(b[2]).position_sec);

test('a double click on a card opens one player, and only one asks where to start', async () => {
    const waiting = [];
    const t = make((url) => (url.includes('/position') ? new Promise(r => waiting.push(() => r(json({ position_sec: 300 })))) : json(playbackAnswer)));
    let asked = 0, built = 0;
    t.page.askResume = async () => { asked++; return 300; };
    const create = t.context.document.createElement;
    t.context.document.createElement = (...a) => { built++; return create(...a); };
    const plays = [t.page.play(7), t.page.play(7)];
    await settle();
    waiting.forEach(answer => answer());
    await Promise.all(plays);
    assert.deepEqual([asked, built], [1, 1]);
    t.page.closePlayer();
    assert.equal(t.overlay.removed, true);
    assert.equal(t.page._playerOverlay, null);
});

test('a page left while the recording is looked up, or while it asks where to start: nothing opens over the next', async () => {
    let answer, built = 0;
    const t = make(() => new Promise(r => { answer = () => r(json({ position_sec: 300 })); }));
    t.context.document.createElement = () => { built++; return el(); };
    let playing = t.page.play(7);
    await settle();
    t.page.leavePlay();
    answer();
    await playing;
    let choose, closed = 0;
    t.page.askResume = () => { t.page._resumeAsk = { close: () => { closed++; } }; return new Promise(r => { choose = r; }); };
    playing = t.page.play(7);
    await settle(); answer(); await settle();
    t.page.leavePlay();
    choose(300);
    await playing;
    assert.deepEqual([built, closed], [0, 1]);
});

test('the place is kept until the picture has reached it: closed or failed before then, nothing is saved', async () => {
    const t = make((url) => (url.includes('/position') ? json({}) : json(playbackAnswer)));
    await t.page.play(7, { from: 300 });
    at(t, 0);
    t.page.closePlayer();
    assert.deepEqual(saved(t), [], 'closed before it loaded');
    await t.page.play(7, { from: 300 });
    t.video().fire('loadedmetadata');
    assert.equal(t.video().currentTime, 300);
    at(t, 0); t.video().fire('pause');
    assert.deepEqual(saved(t), [], 'the seek has not landed');
    at(t, 300); t.video().fire('seeked'); at(t, 320); t.video().fire('pause');
    assert.deepEqual(saved(t), [320]);
    at(t, 0); t.page.closePlayer(); t.video().fire('pause');
    assert.deepEqual(saved(t), [320, 0], 'the person went back to the start; after closing nothing more');
});

test('Try again goes on from the last place, not from where it was opened', async () => {
    const t = make((url) => (url.includes('/position') ? json({}) : json(playbackAnswer)));
    await t.page.play(7, { from: 300 });
    t.video().fire('error'); // never loaded
    t.status().retry.fire('click');
    await settle();
    t.video().fire('loadedmetadata');
    assert.equal(t.video().currentTime, 300);
    t.video().fire('seeked');
    at(t, 600); t.video().fire('timeupdate');
    t.video().fire('error');
    at(t, 0);
    t.status().retry.fire('click');
    await settle();
    t.video().fire('loadedmetadata');
    assert.equal(t.video().currentTime, 600);
});
