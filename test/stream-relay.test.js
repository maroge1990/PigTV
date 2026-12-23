const { replaceExport } = require('./helpers/replaceExport'); // before any server module
const replaceExports = (mod, fakes) => { for (const [name, value] of Object.entries(fakes)) replaceExport(mod, name, value); };
const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { serverSandbox, removeSandbox } = require('./helpers/sandbox');

// 0189: in-stream recovery and the hot standby (blueprint.md §3; history in docs/archive/STANDBY-BRIEF-2026-10-02.md), with stand-in sessions:
// folders of files instead of ffmpeg. The real thing is exercised by scripts/relay-rig.js.
const sandbox = serverSandbox('relay');
process.chdir(sandbox);
const load = p => require(path.join(sandbox, 'server', p));
const sessions = load('services/transcodeSession.mts');
const coordinator = load('services/streamCoordinator.mts');
const routing = load('services/providerRouting.mts');
const strategy = load('services/playbackStrategy.mts');
const interruptions = load('services/playbackInterruptions.mts');
const relay = load('services/streamRelay.mts');
const ingestMod = load('services/ingest.mts');

const real = { getAll: sessions.getAllSessions, remove: sessions.removeSession, get: sessions.getSession,
    plan: routing.plan, resolve: strategy.resolve, noteFailure: routing.noteFailure, watch: routing.watchSession };
const registry = new Map();   // the stand-in session registry
let quarantined, started;

after(async () => {
    await relay.closeAll();
    replaceExports(sessions, { getAllSessions: real.getAll, removeSession: real.remove, getSession: real.get });
    replaceExports(routing, { plan: real.plan, noteFailure: real.noteFailure, watchSession: real.watch });
    replaceExport(strategy, 'resolve', real.resolve);
    try { load('db/sqlite.mts').getDb().close(); } catch { /* never opened */ }
    removeSandbox(sandbox);
});

let n = 0;
/** A stand-in for a TranscodeSession: a folder with a playlist and segment files. */
function fakeSession({ owner = 'device:tv', providerId = 1, segmentType = 'fmp4', videoRange = 'SDR', standby = false } = {}) {
    const s = new EventEmitter();
    s.id = `s${++n}`;
    s.dir = path.join(sandbox, 'cache', s.id);
    fs.mkdirSync(s.dir, { recursive: true });
    s.playlistPath = path.join(s.dir, 'stream.m3u8');
    s.options = { owner, providerId, segmentType, videoRange, standby, width: 1280, height: 720, fps: '25/1' };
    s.status = 'running';
    s.startTime = Date.now();
    s.lastAccess = Date.now();
    s.touch = () => { s.lastAccess = Date.now(); };
    s.getPlaylist = async () => { try { return fs.readFileSync(s.playlistPath, 'utf8'); } catch { return null; } };
    s.cleanup = async () => { s.stopRequested = true; s.status = 'stopped'; if (!s.retainDir) fs.rmSync(s.dir, { recursive: true, force: true }); };
    registry.set(s.id, s);
    return s;
}
/** Write segments first..last (and the init segment) and the playlist ffmpeg would have written. */
function write(s, first, last, { ended = false, duration = 4 } = {}) {
    const ext = s.options.segmentType === 'fmp4' ? 'm4s' : 'ts';
    const lines = ['#EXTM3U', `#EXT-X-VERSION:${ext === 'm4s' ? 7 : 6}`, `#EXT-X-TARGETDURATION:${duration}`, `#EXT-X-MEDIA-SEQUENCE:${first}`, '#EXT-X-INDEPENDENT-SEGMENTS'];
    if (ext === 'm4s') { lines.push('#EXT-X-MAP:URI="init.mp4"'); fs.writeFileSync(path.join(s.dir, 'init.mp4'), 'init'); }
    for (let i = first; i <= last; i++) {
        const name = `seg${String(i).padStart(4, '0')}.${ext}`;
        fs.writeFileSync(path.join(s.dir, name), `${s.id}:${i}`);
        lines.push(`#EXTINF:${duration.toFixed(6)},`, name);
    }
    if (ended) lines.push('#EXT-X-ENDLIST');
    fs.writeFileSync(s.playlistPath, lines.join('\n') + '\n');
}
const A = { providerId: 1, providerName: 'Strong8K', role: 'primary', via: 'primary', url: 'http://a.invalid/1.ts', channelKey: 'k' };
const B = { providerId: 2, providerName: 'Dream4K', role: 'backup', via: 'backup', url: 'http://b.invalid/9.ts', channelKey: '9' };
const withStandby = { maxProviderStreams: 5, ingestReconnectRenewal: true, relayEnabled: true, standbyEnabled: true };
const ctx = (extra = {}) => ({ sourceId: 1, channelId: 'pos_1', capabilities: { fmp4: true }, settings: { maxProviderStreams: 5, ingestReconnectRenewal: true, relayEnabled: true }, ffprobePath: 'ffprobe',
    owner: 'device:tv', channelName: 'Fox Footy', primaryKey: 'k', candidate: A, ...extra });
const silently = async (fn) => { const log = console.log, warn = console.warn; console.log = console.warn = () => {}; try { return await fn(); } finally { console.log = log; console.warn = warn; } };
const segs = (text) => text.split('\n').filter(l => l && !l.startsWith('#'));
const shared = (settings = ctx().settings) => ({ ...settings, sharedIngestEnabled: true });
let feedSeq = 0;
/**
 * #371: the shared ingest a renewal pin holds, as the ingest registry has it for the candidate's key (a renewal joins that
 * very feed or nothing). A stand-in: no connection; the registry is cleared before each test.
 */
function heldFeed(extra = {}, candidate = A) {
    const src = ingestMod.sourceFor(candidate, { sharedIngestEnabled: true });
    const feed = { id: `feed-${++feedSeq}`, key: src.key, pool: src.pool, url: src.url, state: 'live', reconnectedAt: Date.now() - 10000, closed: false, subs: new Set(), ...extra };
    ingestMod._registry.set(feed.key, feed);
    return feed;
}

beforeEach(async () => {
    await silently(() => relay.closeAll());
    registry.clear();
    ingestMod._registry.clear();
    quarantined = []; started = [];
    routing.reset();
    interruptions.reset();
    replaceExport(sessions, 'getAllSessions', () => [...registry.values()].filter(s => s.status === 'running').map(s => ({ id: s.id, url: 'x', status: s.status, startTime: s.startTime,
        lastAccess: s.lastAccess, idleMs: Date.now() - s.lastAccess, owner: s.options.owner, providerId: s.options.providerId, standby: s.options.standby === true })));
    replaceExport(sessions, 'removeSession', async (id) => { const s = registry.get(id); if (s) { registry.delete(id); await s.cleanup(); } });
    replaceExport(sessions, 'getSession', (id) => registry.get(id) || null);
    replaceExport(routing, 'noteFailure', (candidate) => { quarantined.push(candidate.providerName); });
    replaceExport(routing, 'watchSession', () => {});
    replaceExport(routing, 'plan', async () => ({ candidates: [A, B].filter(c => !quarantined.includes(c.providerName) && !routing.isQuarantined(c.providerId, c.channelKey)), primaryKey: 'k', channelName: 'Fox Footy' }));
    // A leg "starts": a new stand-in session on that candidate's provider, with two segments.
    replaceExport(strategy, 'resolve', async (opts) => {
        started.push({ provider: opts.providerId, owner: opts.owner, standby: !!(opts.sessionOptions && opts.sessionOptions.standby) });
        const s = fakeSession({ owner: opts.owner, providerId: opts.providerId, standby: !!(opts.sessionOptions && opts.sessionOptions.standby) });
        write(s, 0, 1);
        return { strategy: 'transcode', sessionId: s.id };
    });
});

test('off by default: nothing is adopted, and the session routes see no relay', () => {
    const db = fs.readFileSync(path.join(sandbox, 'server/db.mts'), 'utf8');
    assert.match(db, /relayEnabled: false,/);
    assert.match(db, /standbyEnabled: false,/);
    const s = fakeSession();
    for (const settings of [{}, undefined, { relayEnabled: false }, { standbyEnabled: true }]) {
        assert.equal(relay.adopt(s, ctx({ settings })), null);
    }
    assert.equal(relay.get(s.id), null);
    assert.equal(s.retainDir, undefined, 'the session is untouched');
    assert.equal(relay.standbyEnabled({ relayEnabled: false, standbyEnabled: true }), false, 'the standby needs the relay');
    assert.deepEqual(relay.modeOf({ relayEnabled: true, standbyEnabled: true }), { enabled: true, standby: true });
    assert.equal(relay.adopt(s, { ...ctx(), sourceId: undefined }), null, 'a bare-url play is never adopted');
});

test('turning recovery on in Settings applies to the next play; turning it off leaves a running relay alone', async () => {
    const settings = { maxProviderStreams: 5, relayEnabled: false };
    const s1 = fakeSession();
    write(s1, 0, 1);
    assert.equal(relay.adopt(s1, ctx({ settings })), null, 'off: the play is not followed');
    registry.delete(s1.id); // that play is over
    const on = { ...settings, relayEnabled: true };
    const s2 = fakeSession();
    write(s2, 0, 1);
    const r = await silently(() => relay.adopt(s2, ctx({ settings: on })));
    assert.ok(r, 'on: the next play is followed, no restart');
    // The admin turns it off; the settings object the next play sees has no relay, this one carries on.
    const s3 = fakeSession();
    assert.equal(relay.adopt(s3, ctx({ settings: { ...on, relayEnabled: false } })), null);
    registry.delete(s3.id); // not a stream of this viewer's for the relay to find
    quarantined.push('Strong8K');
    s2.emit('lost', { how: 'exit', providerReason: true });
    await silently(() => r.tick());
    assert.equal(r.closed, false, 'the running relay still recovered');
    assert.equal(r.switches, 1);
    assert.equal(r.state, 'playing');
});

test('the standby switch is ignored while recovery is off, and a relay keeps the standby mode it began with', async () => {
    assert.equal(relay.standbyEnabled({ relayEnabled: false, standbyEnabled: true }), false);
    assert.equal(relay.adopt(fakeSession(), ctx({ settings: { standbyEnabled: true } })), null);
    const s = fakeSession();
    write(s, 0, 1);
    const plain = await silently(() => relay.adopt(s, ctx()));
    assert.equal(plain.standbyOn, false, 'recovery on, standby off');
    plain.standbyAt = 0;
    await silently(() => plain.tick());
    assert.equal(plain.startingStandby, false);
    assert.deepEqual(started, []);
    const s2 = fakeSession();
    write(s2, 0, 1);
    const both = await silently(() => relay.adopt(s2, ctx({ settings: withStandby })));
    assert.equal(both.standbyOn, true);
});

test('joinable: another codec, size, frame rate, audio codec or channel count is refused; unknown fields are not', async () => {
    const front = fakeSession();
    Object.assign(front.options, { videoCodec: 'h264', audioCodec: 'aac', audioChannels: 2 });
    write(front, 0, 1);
    const r = await silently(() => relay.adopt(front, ctx()));
    const same = (extra) => { const x = fakeSession(); Object.assign(x.options, { videoCodec: 'h264', audioCodec: 'aac', audioChannels: 2 }, extra); return x; };
    assert.equal(r.joinable(same({})), true);
    assert.equal(r.joinable(same({ fps: '24000/1001' })), false, '23.976 against 25 fps');
    assert.equal(r.joinable(same({ fps: '2500/100' })), true, 'the same rate written another way');
    assert.equal(r.joinable(same({ fps: '24.9' })), true, 'within 1%');
    assert.equal(r.joinable(same({ videoCodec: 'hevc' })), false);
    assert.equal(r.joinable(same({ width: 1920, height: 1080 })), false);
    assert.equal(r.joinable(same({ audioCodec: 'ac3' })), false);
    assert.equal(r.joinable(same({ audioChannels: 6 })), false);
    assert.equal(r.joinable(same({ videoCodec: undefined, width: 0, height: 0, fps: undefined, audioCodec: undefined, audioChannels: undefined })), true, 'unknown counts as compatible');
});

test('a standby that cannot join is refused as standby-incompatible, its provider marked unusable, and Status says so', async () => {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    const resolve = strategy.resolve;
    try {
        const s = fakeSession();
        write(s, 0, 2);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        replaceExport(strategy, 'resolve', async (opts) => { const x = fakeSession({ providerId: opts.providerId, owner: opts.owner, standby: true });
            x.options.height = 1080; x.options.width = 1920; write(x, 0, 1); return { strategy: 'transcode', sessionId: x.id }; });
        r.standbyAt = 0;
        await silently(() => r.tick());
        await new Promise(res => setTimeout(res, 30));
        assert.equal(r.standby, null);
        assert.ok(r.unusable.has(2));
        assert.equal(r.lastReason.code, 'standby-incompatible');
        assert.match(r.lastReason.detail, /1920x1080/);
        assert.equal(registry.size, 1, 'the refused feed is stopped');
        const shown = relay.list().find(x => x.id === s.id);
        assert.equal(shown.lastReason.code, 'standby-incompatible');
        assert.equal(shown.standbyMode, true);
        const ev = load('services/playbackEvents.mts').recent().find(e => e.type === 'relay');
        assert.match(ev.reason, /^standby-incompatible:/);
    } finally {
        replaceExport(strategy, 'resolve', resolve);
        replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free);
    }
});

test('status shows each stream\'s state and the reason code, in Status and in Interruptions', async () => {
    const s = fakeSession();
    write(s, 0, 2);
    const r = await silently(() => relay.adopt(s, ctx()));
    assert.equal(relay.list()[0].state, 'starting');
    await silently(() => r.tick());
    assert.equal(relay.list()[0].state, 'playing');
    assert.equal(relay.list()[0].lastReason, null);
    quarantined.push('Strong8K');
    s.emit('lost', { how: 'stall', providerReason: true });
    await silently(() => r.tick());
    const shown = relay.list()[0];
    assert.deepEqual([shown.state, shown.switches, shown.provider, shown.lastReason.code], ['playing', 1, 'Dream4K', 'stalled']);
    assert.ok(shown.lastReason.at > 0);
    // Nothing left to take over: the stream ends and stays on the page as failed.
    replaceExport(strategy, 'resolve', async () => { throw new Error('nope'); });
    r.active.session.emit('lost', { how: 'exit', providerReason: true });
    await silently(() => r.tick());
    assert.equal(r.closed, true);
    const failed = relay.list().find(x => x.id === s.id);
    assert.deepEqual([failed.state, failed.lastReason.code], ['failed', 'no-candidate']);
    // Leg 0's loss is the resolve route's row; this later leg's is the relay's, with the reason.
    assert.equal(interruptions.summary().recent[0].reason, 'lost');
});

test('before anything goes wrong the playlist is ffmpeg\'s own file, less an ENDLIST', async () => {
    const s = fakeSession();
    write(s, 0, 2);
    const r = await silently(() => relay.adopt(s, ctx()));
    assert.equal(r.id, s.id);
    assert.equal(await r.getPlaylist(), fs.readFileSync(s.playlistPath, 'utf8'));
    write(s, 0, 3, { ended: true }); // the provider closed cleanly: ffmpeg ends the list
    const text = await r.getPlaylist();
    assert.ok(!text.includes('ENDLIST'));
    assert.deepEqual(segs(text), ['seg0000.m4s', 'seg0001.m4s', 'seg0002.m4s', 'seg0003.m4s']);
    assert.match(r.getMasterPlaylist(), /VIDEO-RANGE=SDR/);
    assert.equal(await r.getSegment('seg0001.m4s'), path.join(s.dir, 'seg0001.m4s'));
    assert.equal(await r.getSegment('../../etc/passwd'), null);
    assert.equal(await r.getSegment('L7-seg0001.m4s'), null, 'no such leg');
});

test('a cold switch: the lost leg is quarantined by its own listener, the next provider joins on after a discontinuity', async () => {
    const s = fakeSession();
    write(s, 0, 3);
    const r = await silently(() => relay.adopt(s, ctx()));
    await silently(() => r.tick());
    assert.equal(r.entries.length, 4);
    // ffmpeg exits by itself: the route's listeners record it (here: the quarantine and the row).
    quarantined.push('Strong8K');
    interruptions.noteLost({ owner: 'device:tv', channel: 'Fox Footy', provider: 'Strong8K', how: 'exit', providerReason: true });
    write(s, 0, 4, { ended: true, duration: 4 });
    s.emit('lost', { how: 'exit', providerReason: true });
    assert.ok(!(await r.getPlaylist()).includes('ENDLIST'), 'the relay\'s own list from the moment the leg is lost');
    await silently(() => r.tick());

    assert.deepEqual(started, [{ provider: 2, owner: 'device:tv', standby: false }]);
    assert.equal(registry.has(s.id), false, 'the lost leg\'s connection is freed');
    assert.ok(fs.existsSync(path.join(s.dir, 'seg0004.m4s')), 'its segments are kept while they are listed');
    const text = await r.getPlaylist();
    assert.equal(text, [
        '#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-INDEPENDENT-SEGMENTS',
        '#EXT-X-MAP:URI="init.mp4"',
        '#EXTINF:4.000000,', 'seg0000.m4s', '#EXTINF:4.000000,', 'seg0001.m4s', '#EXTINF:4.000000,', 'seg0002.m4s',
        '#EXTINF:4.000000,', 'seg0003.m4s', '#EXTINF:4.000000,', 'seg0004.m4s',
        '#EXT-X-DISCONTINUITY', '#EXT-X-MAP:URI="L1-init.mp4"',
        '#EXTINF:4.000000,', 'L1-seg0000.m4s', '#EXTINF:4.000000,', 'L1-seg0001.m4s', ''
    ].join('\n'));
    const leg1 = r.active.session;
    assert.equal(await r.getSegment('L1-seg0001.m4s'), path.join(leg1.dir, 'seg0001.m4s'));
    assert.equal(await r.getSegment('L1-init.mp4'), path.join(leg1.dir, 'init.mp4'));
    assert.equal(relay.playingSessionId(s.id), leg1.id, 'the coordinator knows the stream by its playing leg');
    const row = interruptions.summary().recent[0];
    assert.equal(row.recoveredProvider, 'Dream4K');
    assert.ok(row.recoverSec !== null);
    // The stream goes on growing from the new leg.
    write(leg1, 0, 3);
    assert.deepEqual(segs(await r.getPlaylist()).slice(-2), ['L1-seg0002.m4s', 'L1-seg0003.m4s']);
});

// #268: the player's "Sound out of step" mark logs the owner's relay in brief: found by its owner, with the playing leg,
// its provider's name, the switches and the time since the last one, and the standby's state. Never an address.
test('#268: forOwner finds the owner\'s relay; brief() names the leg, provider, switches, time since a switch and standby', async () => {
    assert.equal(relay.forOwner('device:tv'), null, 'no relay yet');
    const s = fakeSession();
    write(s, 0, 3);
    const r = await silently(() => relay.adopt(s, ctx()));
    await silently(() => r.tick());
    assert.equal(relay.forOwner('device:tv'), r);
    assert.equal(relay.forOwner('device:other'), null, 'only the owner\'s own');
    assert.equal(relay.forOwner(null), null);
    assert.deepEqual(r.brief(), { id: s.id, leg: 0, provider: 'Strong8K', switches: 0, sinceLastSwitchSec: null, standby: 'off' });
    quarantined.push('Strong8K');
    write(s, 0, 4, { ended: true, duration: 4 });
    s.emit('lost', { how: 'exit', providerReason: true });
    await silently(() => r.tick());
    const b = r.brief(Date.now() + 42000);
    assert.deepEqual({ ...b, sinceLastSwitchSec: undefined }, { id: s.id, leg: 1, provider: 'Dream4K', switches: 1, sinceLastSwitchSec: undefined, standby: 'off' });
    assert.ok(b.sinceLastSwitchSec >= 42 && b.sinceLastSwitchSec <= 43, String(b.sinceLastSwitchSec));
    assert.ok(!JSON.stringify(b).includes('invalid'), 'no provider address');
    await silently(() => relay.close(s.id));
    assert.equal(relay.forOwner('device:tv'), null, 'a closed relay is not the owner\'s');
});

// #37 (0468 Codex round 1, high): a pause was kept on the playing leg only, so a switch to another provider (or a
// renewal) during it dropped the protection. The new leg keeps the original deadline, never a new one.
test('#37: a relay switch during a pause carries the pause deadline to the new leg, unchanged', async () => {
    const s = fakeSession();
    write(s, 0, 3);
    const r = await silently(() => relay.adopt(s, ctx()));
    await silently(() => r.tick());
    const until = Date.now() + 20 * 60000;
    s.pausedUntil = until;
    write(s, 0, 4, { ended: true, duration: 4 });
    s.emit('lost', { how: 'exit', providerReason: true });
    await silently(() => r.tick());
    assert.notEqual(r.active.session.id, s.id, 'switched');
    assert.equal(r.active.session.pausedUntil, until);
    await silently(() => r.close('test'));
});

test('the window slides: media sequence continues, a join that leaves the list is counted, an unlisted leg\'s folder goes', async () => {
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    await silently(() => r.tick());
    s.emit('lost', { how: 'stall', providerReason: true });
    quarantined.push('Strong8K');
    await silently(() => r.tick());
    const leg1 = r.active.session;
    write(leg1, 0, 95); // ffmpeg's own window is 90
    const text = await r.getPlaylist();
    assert.match(text, /#EXT-X-MEDIA-SEQUENCE:8\n/, '2 + 96 segments, the newest 90 listed');
    assert.match(text, /#EXT-X-DISCONTINUITY-SEQUENCE:1\n/);
    assert.ok(!text.includes('#EXT-X-DISCONTINUITY\n'), 'the join itself is no longer in the list');
    assert.equal(segs(text)[0], 'L1-seg0006.m4s');
    await r.filesRemoved(); // removed in the background: its completion, not a timer
    assert.equal(fs.existsSync(s.dir), false, 'leg 0 has nothing listed: its folder is removed');
    assert.equal(await r.getSegment('seg0001.m4s'), null);
});

test('a feed that cannot join (another segment type or video range) is not used; with nothing left the relay ends', async () => {
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    replaceExport(strategy, 'resolve', async (opts) => { const x = fakeSession({ providerId: opts.providerId, segmentType: 'mpegts' }); write(x, 0, 1); return { strategy: 'transcode', sessionId: x.id }; });
    quarantined.push('Strong8K');
    s.emit('lost', { how: 'exit', providerReason: true });
    await silently(() => r.tick());
    assert.equal(r.closed, true);
    assert.equal(relay.get(s.id), null, 'the playlist now answers 404 and the client re-resolves, as without a relay');
    assert.equal(registry.size, 0, 'no leg is left running');
    await r.filesRemoved(); // folders are removed in the background: its completion, not a timer
    assert.equal(fs.existsSync(s.dir), false);
});

test('the play ends with its stream: stopped on request, DELETE, or the viewer watching something else', async () => {
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    await sessions.removeSession(s.id); // the coordinator released it (the viewer changed channel)
    await silently(() => r.tick());
    assert.equal(r.closed, true);
    assert.deepEqual(started, [], 'nothing is restarted');

    const s2 = fakeSession();
    write(s2, 0, 1);
    await silently(() => relay.adopt(s2, ctx()));
    assert.equal(await silently(() => relay.close(s2.id)), true);
    assert.equal(await relay.close(s2.id), false);
    assert.equal(registry.has(s2.id), false);

    // Lost, but by the time the relay acts the viewer has another stream: it must not be replaced.
    const s3 = fakeSession();
    write(s3, 0, 1);
    const r3 = await silently(() => relay.adopt(s3, ctx()));
    s3.emit('lost', { how: 'exit', providerReason: true });
    const other = fakeSession({ owner: 'device:tv', providerId: 2 });
    await silently(() => r3.tick());
    assert.equal(r3.closed, true);
    assert.equal(registry.has(other.id), true, 'the viewer\'s new stream is untouched');
    assert.deepEqual(started, []);
});

test('standby: started on another provider with a free connection, joined on at once when the playing leg goes quiet', async () => {
    process.env.PIGTV_RELAY_SWITCH_MS = '3000';
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', (id) => ![...registry.values()].some(x => x.status === 'running' && x.options.providerId === id));
    try {
        const s = fakeSession();
        write(s, 0, 5);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        await silently(() => r.tick());
        assert.equal(r.standby, null, 'not in the first 20 s of a play');
        r.standbyAt = 0;
        await silently(() => r.tick());
        await new Promise(res => setTimeout(res, 20));
        assert.deepEqual(started, [{ provider: 2, owner: `standby:${s.id}`, standby: true }]);
        const sb = r.standby.session;
        assert.equal(sb.options.standby, true);
        await silently(() => r.tick());
        assert.equal(r.standbyReady(), true);
        assert.equal(await r.getPlaylist(), fs.readFileSync(s.playlistPath, 'utf8'), 'the viewer still sees only the playing leg');

        // The playing leg writes nothing for longer than the switch time; the standby carries on.
        write(sb, 3, 7);
        r.lastProgressAt = Date.now() - 4000;
        await silently(() => r.tick());
        assert.equal(r.active.session, sb);
        assert.equal(sb.options.standby, false);
        assert.equal(sb.options.owner, 'device:tv', 'it is the viewer\'s stream now');
        assert.deepEqual(quarantined, ['Strong8K'], 'the provider that went quiet is quarantined for this channel');
        const text = await r.getPlaylist();
        assert.deepEqual(segs(text).slice(-3), ['seg0005.m4s', 'L1-seg0006.m4s', 'L1-seg0007.m4s'], 'joined on at its newest two segments');
        assert.match(text, /seg0005\.m4s\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="L1-init\.mp4"\n/);
        await new Promise(res => setTimeout(res, 20));
        assert.equal(registry.has(s.id), false, 'the old leg is stopped');
        const row = interruptions.summary().recent[0];
        assert.deepEqual([row.provider, row.how, row.recoveredProvider], ['Strong8K', 'stall', 'Dream4K']);
    } finally {
        replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free);
        delete process.env.PIGTV_RELAY_SWITCH_MS;
    }
});

test('standby: when its connection is taken the relay carries on without it', async () => {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    try {
        const s = fakeSession();
        write(s, 0, 2);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        r.standbyAt = 0;
        await silently(() => r.tick());
        await new Promise(res => setTimeout(res, 20));
        const sb = r.standby.session;
        await sessions.removeSession(sb.id); // a recording or a viewer took the connection
        await silently(() => r.tick());
        assert.equal(r.standby, null);
        assert.equal(r.closed, false);
        await r.filesRemoved();
        assert.equal(fs.existsSync(sb.dir), false);
        assert.ok(r.standbyAt > Date.now() + 30000, 'tried again in a minute, not at once');
    } finally {
        replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free);
    }
});

test('the coordinator treats a standby as abandoned: a viewer and a recording take its connection unasked', async () => {
    const settings = { maxProviderStreams: 1 };
    const sb = fakeSession({ owner: 'standby:s1', standby: true });
    assert.equal(coordinator.hasFreeConnection(null, settings), false, 'a standby holds the connection it runs on');
    assert.equal(coordinator.canRecordFreely(null, settings), true, 'but it does not stop a recording being placed there');
    const verdict = coordinator.requestForViewer({ settings, owner: 'device:ipad' });
    assert.equal(verdict.allowed, true);
    assert.deepEqual(verdict.release.map(x => [x.stream.id, x.cause]), [[sb.id, 'standby']]);
    coordinator.announceUpcoming({ id: 41, title: 'News', channel_name: 'ABC', program_start: Date.now() + 60000 }, settings);
    assert.equal(coordinator._prompts.has(41), false, 'nobody to warn: only a standby is on the provider');
    const rec = await silently(() => coordinator.requestForRecording({ id: 41, title: 'News' }, settings));
    assert.equal(rec.allowed, true);
    assert.equal(registry.has(sb.id), false, 'the standby was released');
    coordinator.releaseLease(rec.lease);

    // A viewer and a standby on a provider with two connections: the recording takes the
    // standby's, and the viewer is not asked.
    const two = { maxProviderStreams: 2 };
    const viewer = fakeSession({ owner: 'device:tv' });
    const sb2 = fakeSession({ owner: 'standby:s9', standby: true });
    const rec2 = await silently(() => coordinator.requestForRecording({ id: 42, title: 'Match' }, two));
    assert.deepEqual([rec2.allowed, rec2.prompted], [true, undefined]);
    coordinator.releaseLease(rec2.lease);
    assert.equal(registry.has(sb2.id), false);
    assert.equal(registry.has(viewer.id), true);
    assert.equal(coordinator._prompts.has(42), false);
});

test('#306: the reclaim log says "a shared feed with no viewer", never "Infinitys silent"', async () => {
    assert.equal(coordinator.silentText(12400), '12s silent');
    assert.equal(coordinator.silentText(Infinity), 'a shared feed with no viewer');
    // A lingering shared ingest (nobody reads it) holds a connection and reports idleMs Infinity.
    const ingest = load('services/ingest.mts');
    const realIdle = ingest.idleInPool, realClose = ingest.closeKey;
    replaceExport(ingest, 'idleInPool', () => [{ id: 'x1', key: 'k-61', startedAt: Date.now(), providerId: null }]);
    replaceExport(ingest, 'closeKey', () => {});
    const lines = [];
    const log = console.log;
    console.log = (...a) => { lines.push(a.join(' ')); };
    try { await coordinator.requestForRecording({ id: 61, title: 'Feed' }, { maxProviderStreams: 1 }); }
    finally { console.log = log; replaceExport(ingest, 'idleInPool', realIdle); replaceExport(ingest, 'closeKey', realClose); }
    const line = lines.find(l => l.includes('Reclaiming'));
    assert.ok(line, 'the reclaim is logged');
    assert.ok(!/Infinity|NaN/.test(line), line);
    assert.match(line, /\(a shared feed with no viewer\)/);
});

test('the session routes: a relay answers for its id, later legs\' names are allowed, DELETE ends it', () => {
    const route = fs.readFileSync(path.join(sandbox, 'server/routes/transcode.mts'), 'utf8');
    assert.match(route, /return relay\.get\(sessionId\) \|\| servable\(transcodeSession\.getSession\(sessionId\)\);/);
    const allow = /^(L\d{1,3}-)?(seg\d{4,}\.(ts|m4s)|init\.mp4)$/;
    assert.ok(route.includes(String(allow).slice(1, -1)));
    for (const ok of ['seg0001.m4s', 'init.mp4', 'L1-seg0042.ts', 'L12-init.mp4']) assert.ok(allow.test(ok), ok);
    for (const bad of ['L1-../x.m4s', 'L-seg0001.ts', 'L1-stream.m3u8', '../seg0001.ts', 'L1234-seg0001.ts']) assert.ok(!allow.test(bad), bad);
    assert.match(route, /if \(!\(await relay\.close\(sessionId\)\)\) await transcodeSession\.removeSession\(sessionId\);/);
    const playback = fs.readFileSync(path.join(sandbox, 'server/routes/playback.mts'), 'utf8');
    assert.match(fs.readFileSync(path.join(sandbox, 'server/services/playbackResolve.mts'), 'utf8'), /streamRelay\.adopt\(played, \{/);
    assert.match(playback, /playingSessionId\(req\.params\.sessionId\)/);
});

// R7 (FINDINGS FR-8): on the shared ingest a pause in the provider's feed is the ingest's to judge;
// the relay switches when the feed is being reconnected, or when it is flowing and the leg writes nothing.
test('R7: a leg whose shared feed is only pausing is not switched away from; once it is reconnecting, it is', async () => {
    process.env.PIGTV_RELAY_SWITCH_MS = '3000';
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', (id) => ![...registry.values()].some(x => x.status === 'running' && x.options.providerId === id));
    try {
        const s = fakeSession();
        let excused = () => Date.now(); // the feed is quiet right now: a provider's pause
        const budgets = [];
        s.feedExcusedUntil = (now, budget) => { budgets.push(budget); return excused(); };
        write(s, 0, 5);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        await silently(() => r.tick());
        r.standbyAt = 0;
        await silently(() => r.tick());
        await new Promise(res => setTimeout(res, 20));
        await silently(() => r.tick());
        assert.equal(r.standbyReady(), true);
        const sb = r.standby.session;

        write(sb, 3, 7);
        r.lastProgressAt = Date.now() - 4000; // no segment for longer than the switch time
        await silently(() => r.tick());
        assert.equal(r.active.session, s, 'the provider is pausing, not failing: no switch');
        assert.deepEqual(quarantined, []);
        // 0283: the leg is excused only while handed less than the switch time's worth of media.
        assert.ok(budgets.length && budgets.every(b => b === 3000), `asked with the switch time (${budgets})`);

        excused = () => null; // handed the switch time's worth of media and still nothing written
        await silently(() => r.tick());
        assert.equal(r.active.session, sb, 'a leg that has had bytes and wrote nothing is switched away from');
    } finally {
        replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free);
        delete process.env.PIGTV_RELAY_SWITCH_MS;
    }
});

test('R7: with the shared connection on, a takeover leg and the standby read through it', async () => {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    const seen = [];
    const resolve = strategy.resolve;
    replaceExport(strategy, 'resolve', async (opts) => { seen.push(opts.ingestSource || null); return resolve(opts); });
    try {
        const s = fakeSession();
        write(s, 0, 5);
        const r = await silently(() => relay.adopt(s, ctx({ settings: { ...withStandby, sharedIngestEnabled: true } })));
        r.standbyAt = 0;
        await silently(() => r.tick());
        await new Promise(res => setTimeout(res, 20));
        assert.equal(seen.length, 1);
        assert.equal(seen[0] && seen[0].url, B.url, 'the standby reads Dream4K through the shared ingest');
        assert.equal(seen[0].providerId, 2);
        assert.ok(seen[0].key && seen[0].pool !== undefined);

        // Off: no ingest source, so the leg opens its own connection, as before.
        assert.equal(load('services/ingest.mts').sourceFor(B, withStandby), null);
    } finally {
        replaceExport(strategy, 'resolve', resolve);
        replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free);
    }
});

// 0284 (Codex review of 0283): a catch-up burst after a long healthy pause hands the leg more than
// the switch time's worth of media at once. That must not switch at once: the leg has the switch
// time again, from then, to write - and only once (later bursts do not renew it).
test('R7: a catch-up burst after a long pause does not switch at once; a leg that still writes nothing then does', async () => {
    process.env.PIGTV_RELAY_SWITCH_MS = '3000';
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', (id) => ![...registry.values()].some(x => x.status === 'running' && x.options.providerId === id));
    try {
        const s = fakeSession();
        // The real session methods, on a stubbed feed and output record.
        const proto = sessions.TranscodeSession.prototype;
        s.feedExcusedUntil = proto.feedExcusedUntil;
        s.feedMediaReceived = proto.feedMediaReceived;
        let media = 50;
        s.feed = { mediaReceived: () => media };
        s.outputSeen = { at: Date.now() - 16_000, media: 50 };
        write(s, 0, 5);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        await silently(() => r.tick());
        r.standbyAt = 0;
        await silently(() => r.tick());
        await new Promise(res => setTimeout(res, 20));
        await silently(() => r.tick());
        assert.equal(r.standbyReady(), true);
        const sb = r.standby.session;
        write(sb, 3, 7);

        r.lastProgressAt = Date.now() - 16_000; // a 16 s healthy pause: nothing handed, nothing written
        await silently(() => r.tick());
        assert.equal(r.active.session, s, 'during the pause: excused');
        media = 66; // the catch-up burst: 16 s of media at once, before ffmpeg has published anything
        await silently(() => r.tick());
        assert.equal(r.active.session, s, 'the burst itself is not a reason to switch');

        // The switch time passes from that moment with nothing written: now it is the leg's silence.
        s.outputSeen.spent[3000] -= 3500;
        media = 70; // another burst renews nothing
        await silently(() => r.tick());
        assert.equal(r.active.session, sb, 'switched once the leg had the switch time to write and did not');
    } finally {
        replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free);
        delete process.env.PIGTV_RELAY_SWITCH_MS;
    }
});


test('FR-22: planned restart never promotes a ready standby or re-plans providers', async () => {
    const s = fakeSession(); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; };
    const r = relay.adopt(s, ctx({ settings: { ...withStandby, sharedIngestEnabled: true } }));
    clearInterval(r.timer);
    await r.ingest();
    const backup = fakeSession({ providerId: 2, standby: true, owner: 'standby:test' }); write(backup, 0, 2);
    r.standby = r.addLeg(backup, B);
    r.standby.tail = [{ seq: 1 }, { seq: 2 }]; r.standby.lastSegAt = Date.now();
    let left = false;
    const pin = { endReason: null, ingest: heldFeed(), leave() { left = true; } };
    const peek = sessions.peekSession;
    replaceExport(sessions, 'peekSession', id => registry.get(id));
    const plan = routing.plan;
    replaceExport(routing, 'plan', () => { throw new Error('planned restart must never re-plan'); });
    try {
        await r.switchOver('reconnected', 'reconnected', pin);
        await r.ingest();
        assert.equal(r.active.candidate, A);
        assert.equal(r.standby.session, backup, 'ready backup remains standby');
        assert.equal(backup.options.standby, true);
        assert.deepEqual(quarantined, []);
        assert.equal(interruptions.summary().count, 0);
        assert.match(r.render(), /#EXT-X-DISCONTINUITY\n/);
        assert.equal(left, true);
    } finally { replaceExport(sessions, 'peekSession', peek); replaceExport(routing, 'plan', plan); }
});


test('R1-H2: sustained reconnects cannot extend settlement past the first renewal deadline', async () => {
    const s = fakeSession(); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; };
    const r = relay.adopt(s, ctx({ settings: shared() })); clearInterval(r.timer); await r.ingest();
    const t = { ...relay.tuning };
    relay.tuning.reconnectSettleMs = 10000;
    relay.tuning.reconnectWaitMaxMs = 150;
    relay.tuning.reconnectTotalMaxMs = 1500;
    const source = heldFeed({ reconnectedAt: Date.now() });
    const pulse = setInterval(() => { source.reconnectedAt = Date.now(); }, 20);
    const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
    const pin = { ingest: source, endReason: null, leave() {} };
    let timeout;
    try {
        await Promise.race([r.switchOver('flapping', 'reconnected', pin), new Promise((_, fail) => { timeout = setTimeout(() => fail(new Error('renewal starved')), 2200); })]);
        await r.ingest();
        assert.equal(r.switches, 1);
        assert.match(r.render(), /#EXT-X-DISCONTINUITY\n/);
        assert.match(r.render(), /L1-seg0000/);
    } finally { clearTimeout(timeout); clearInterval(pulse); Object.assign(relay.tuning, t); replaceExport(sessions, 'peekSession', peek); await r.close('test over'); }
});

test('review M3: a reconnect during cold failover cannot publish an exited startup epoch', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = relay.adopt(front, ctx()); clearInterval(r.timer); await r.ingest();
    replaceExport(strategy, 'resolve', async opts => {
        const s = fakeSession({ providerId: opts.providerId });
        if (opts.sessionOptions.relayTimeline) { s.plannedRestart = {}; s.status = 'stopped'; }
        write(s, 0, 1, { ended: !!s.plannedRestart });
        return { sessionId: s.id };
    });
    front.emit('lost', { how: 'exit', providerReason: true });
    await silently(() => r.switchOver('lost', 'lost'));
    assert.equal(r.active.session.status, 'running', 'cold resolve must not use the pre-ready planned-EOF branch');
    assert.equal(r.active.session.options.relayTimeline, true, 'renewal becomes eligible after resolve is ready');
});

test('review L2: rejected switch calls release a transferred follow-on pin exactly once', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = relay.adopt(front, ctx()); clearInterval(r.timer);
    for (const state of ['switching', 'closed']) {
        let leaves = 0; r[state] = true;
        await r.switchOver('queued follow-on', 'reconnected', { leave() { leaves++; } });
        assert.equal(leaves, 1, `${state} must return the transferred subscriber`);
        r[state] = false;
    }
});

test('review M4: repeated pre-ready epochs exhaust one relay budget and fall back without another renewal', async () => {
    const front = fakeSession(); write(front, 0, 2); front.stop = async () => {};
    const r = relay.adopt(front, ctx({ settings: shared() })); clearInterval(r.timer); await r.ingest();
    const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
    let calls = 0; const notes = [];
    const note = r.note.bind(r); r.note = (...a) => { notes.push(a[0]); note(...a); };
    const source = heldFeed({ subscribe() { return pin(); } });
    const pin = () => ({ ingest: source, endReason: null, resume() {}, leave() {} });
    replaceExport(strategy, 'resolve', async opts => {
        const s = fakeSession(); s.stop = async () => {};
        if (opts.sessionOptions.relayTimeline) s.plannedRestart = {};
        write(s, 0, 1, { ended: !!s.plannedRestart });
        if (++calls >= 7) await r.close('test safety stop');
        return { sessionId: s.id };
    });
    try {
        await silently(async () => {
            await r.switchOver('pulse fixture', 'reconnected', pin());
            const end = Date.now() + 2000;
            while ((r.switching || calls < 4) && !r.closed && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
        });
        assert.equal(calls, 4, 'three renewed epochs, then one non-renewed fallback');
        assert.equal(r.closed, false);
        assert.equal(r.active.session.options.relayTimeline, false);
        assert.equal(r.active.candidate, B, 'normal failover leaves the flapping provider');
        assert.ok(notes.includes('renewal-budget'), 'record why renewal was disabled');
    } finally { replaceExport(sessions, 'peekSession', peek); await r.close('test over'); }
});

for (const unavailable of ['admission', 'start']) test(`N1: an exhausted budget retains the primary if backup ${unavailable} is unavailable`, async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = relay.adopt(front, ctx()); clearInterval(r.timer); await r.ingest();
    r.renewalTimes = [Date.now(), Date.now(), Date.now()];
    let leaves = 0; const pin = { ingest: { state: 'live' }, endReason: null, leave() { leaves++; } };
    const details = new Map(); const note = r.note.bind(r); r.note = (code, detail, ...rest) => { details.set(code, detail); return note(code, detail, ...rest); };
    const admit = coordinator.canAdmitWithoutDisturbing;
    const resolve = strategy.resolve;
    if (unavailable === 'admission') replaceExport(coordinator, 'canAdmitWithoutDisturbing', ask => ask.providerId !== B.providerId && admit(ask));
    else replaceExport(strategy, 'resolve', async opts => { if (opts.providerId === B.providerId) throw Error('backup start refused'); return resolve(opts); });
    try {
        await silently(() => r.switchOver('another reconnect', 'reconnected', pin));
        assert.equal(r.closed, false, 'still-delivering primary must remain usable without renewal');
        assert.equal(r.active.candidate, A);
        assert.equal(r.active.session.options.relayTimeline, false);
        assert.equal(leaves, 1);
        assert.match(await r.getPlaylist(), /L1-/);
        assert.match(details.get('renewal-primary-fallback'), /continuing on Strong8K/, 'names the provider it continues on, which need not be the primary');
    } finally { replaceExport(coordinator, 'canAdmitWithoutDisturbing', admit); replaceExport(strategy, 'resolve', resolve); }
});

test('Codex R1 of 0318: a same-pool backup that reclaims the pinned primary and then fails still falls back to the primary', async () => {
    // One connection: the relay's own sibling feed on the primary's account takes the connection
    // the renewal pin held (0318), then fails to start. The primary must be started again.
    coordinator._leases.clear(); // an earlier test's recording reservations would otherwise hold the one connection
    const front = fakeSession(); write(front, 0, 2);
    const r = relay.adopt(front, ctx({ settings: { maxProviderStreams: 1, ingestReconnectRenewal: true, relayEnabled: true } }));
    clearInterval(r.timer); await r.ingest();
    r.renewalTimes = [Date.now(), Date.now(), Date.now()];
    const ingestModule = load('services/ingest.mts');
    const S = { ...A, channelKey: 'sibling', url: 'http://a.invalid/sibling.ts' };
    const live = { id: 99, key: 'pinned-a', pool: coordinator.poolOf(1), state: 'live', providerId: 1, startedAt: Date.now(), lastByteAt: Date.now(), waiters: 0, closed: false };
    const pin = { ingest: live, endReason: null, info: { purpose: 'renewal-pin', owner: 'device:tv' }, leave() { live.subs.delete(pin); } };
    live.subs = new Set([pin]);
    live.close = () => { live.closed = true; pin.endReason = { reason: 'closed', providerReason: false }; ingestModule._registry.delete(live.key); };
    ingestModule._registry.set(live.key, live);
    const plan = routing.plan; const resolve = strategy.resolve; const notes = [];
    const note = r.note.bind(r); r.note = (code, ...rest) => { notes.push(code); return note(code, ...rest); };
    replaceExport(routing, 'plan', async () => ({ candidates: [S], primaryKey: 'k', channelName: 'Fox Footy' }));
    replaceExport(strategy, 'resolve', async (opts) => { if (opts.url === S.url) throw Error('sibling start refused'); return resolve(opts); });
    try {
        await silently(() => r.switchOver('another reconnect', 'reconnected', pin));
        assert.equal(live.closed, true, 'admitting the sibling reclaimed the pinned connection');
        assert.equal(r.closed, false, 'the primary must be tried again, not the play ended');
        assert.equal(r.active.candidate, A);
        assert.ok(notes.includes('renewal-primary-fallback'));
    } finally { replaceExport(routing, 'plan', plan); replaceExport(strategy, 'resolve', resolve); ingestModule._registry.delete(live.key); await r.close('test over'); }
});

test('Codex R2 of 0320: a newer request from the same device during the backup start ends the relay, never restarts the primary', async () => {
    coordinator._leases.clear();
    const front = fakeSession(); write(front, 0, 2);
    const r = relay.adopt(front, ctx({ settings: { maxProviderStreams: 1, ingestReconnectRenewal: true, relayEnabled: true } }));
    clearInterval(r.timer); await r.ingest();
    r.renewalTimes = [Date.now(), Date.now(), Date.now()];
    const ingestModule = load('services/ingest.mts');
    const S = { ...A, channelKey: 'sibling', url: 'http://a.invalid/sibling.ts' };
    const live = { id: 98, key: 'pinned-b', pool: coordinator.poolOf(1), state: 'live', providerId: 1, startedAt: Date.now(), lastByteAt: Date.now(), waiters: 0, closed: false };
    const pin = { ingest: live, endReason: null, info: { purpose: 'renewal-pin', owner: 'device:tv' }, leave() { live.subs.delete(pin); } };
    live.subs = new Set([pin]);
    live.close = () => { live.closed = true; pin.endReason = { reason: 'closed', providerReason: false }; ingestModule._registry.delete(live.key); };
    ingestModule._registry.set(live.key, live);
    const plan = routing.plan; const resolve = strategy.resolve; const tried = []; let newer = null;
    replaceExport(routing, 'plan', async () => ({ candidates: [S], primaryKey: 'k', channelName: 'Fox Footy' }));
    replaceExport(strategy, 'resolve', async (opts) => {
        tried.push(opts.url);
        // While the backup probes, the same device asks for another channel: its admission reserves the connection.
        newer = coordinator.takeLease(1, 'viewer', { owner: 'device:tv' });
        throw Error('superseded');
    });
    try {
        await silently(() => r.switchOver('another reconnect', 'reconnected', pin));
        assert.deepEqual(tried, [S.url], 'the primary must not be started again');
        assert.equal(r.closed, true, 'a superseded relay ends');
        assert.ok(coordinator.listLeases().some(l => l.id === newer.id), 'the newer request keeps its reserved connection');
    } finally { replaceExport(routing, 'plan', plan); replaceExport(strategy, 'resolve', resolve); ingestModule._registry.delete(live.key); if (newer) coordinator.releaseUnbound(newer); await r.close('test over'); }
});

test('Codex R1 of 0318: a pinned primary ended by something else (not this relay\'s own admission) is not restarted', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = relay.adopt(front, ctx()); clearInterval(r.timer); await r.ingest();
    r.renewalTimes = [Date.now(), Date.now(), Date.now()];
    const pin = { ingest: { key: 'pinned-elsewhere', state: 'live' }, endReason: { reason: 'closed', providerReason: false }, leave() {} };
    const plan = routing.plan; replaceExport(routing, 'plan', async () => ({ candidates: [], primaryKey: 'k', channelName: 'Fox Footy' }));
    try {
        await silently(() => r.switchOver('another reconnect', 'reconnected', pin));
        assert.equal(r.closed, true, 'a viewer replacement or shutdown that ended the pin still ends the play');
    } finally { replaceExport(routing, 'plan', plan); await r.close('test over'); }
});

test('N2: budget exhaustion on two channels quarantines channels without tripping the provider breaker', async () => {
    routing.reset();
    const failure = routing.noteFailure; replaceExport(routing, 'noteFailure', real.noteFailure);
    try {
        for (let i = 0; i < 2; i++) {
            const candidate = { ...A, channelKey: `budget-${i}` };
            const front = fakeSession({ owner: `device:budget-${i}` }); write(front, 0, 2);
            const r = relay.adopt(front, ctx({ owner: `device:budget-${i}`, candidate, primaryKey: candidate.channelKey }));
            clearInterval(r.timer); await r.ingest(); r.renewalTimes = [Date.now(), Date.now(), Date.now()];
            r.startCold = async () => r.addLeg(fakeSession({ providerId: 2 }), B);
            await silently(() => r.switchOver('budget exhausted', 'reconnected', { ingest: { state: 'live' }, endReason: null, leave() {} }));
            assert.equal(routing.isQuarantined(1, candidate.channelKey), true);
            await r.close('test over');
        }
        assert.equal(routing.providerState(1), 'up', 'budget alone must not block the whole provider');
        assert.ok(interruptions.summary().recent.every(item => item.providerReason === false));
    } finally { replaceExport(routing, 'noteFailure', failure); routing.reset(); }
});

// C-2 (#274 item 5): the running recordings cannot be read (a database error). The relay used to swallow that into
// "no recordings" and could start a leg or a standby on a connection a recording holds; now that attempt starts
// nothing, nothing throws out of it, and the next attempt with a readable list starts as usual.
const unreadable = () => { throw new Error('SQLITE_BUSY: database is locked'); };
test('C-2: a cold start with recordings that cannot be read starts nothing; the next attempt does', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = await silently(() => relay.adopt(front, ctx()));
    clearInterval(r.timer);
    coordinator.setRecordingsSource(unreadable);
    let leg;
    const logs = [];
    const log = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try { leg = await r.startCold([B], front.id); } finally { console.log = log; coordinator.setRecordingsSource(null); }
    assert.equal(leg, null, 'not admitted on this attempt');
    assert.equal(logs.filter(l => /could not count the provider's connections/.test(l)).length, 1, 'logged once');
    assert.deepEqual(started, [], 'nothing was started on the backup');
    assert.equal(coordinator.listLeases().filter(l => l.purpose === 'viewer').length, 0, 'no lease left behind');
    leg = await silently(() => r.startCold([B], front.id));
    assert.ok(leg, 'a readable list: the next attempt starts');
    assert.deepEqual(started.map(s => s.provider), [B.providerId]);
    await silently(() => r.close('test over'));
});

test('C-2: a standby with recordings that cannot be read is not started; the next attempt starts it', async () => {
    const samePool = coordinator.samePool;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    const until = async (cond) => { const end = Date.now() + 5000; while (!cond() && Date.now() < end) await new Promise(res => setTimeout(res, 10)); };
    try {
        const s = fakeSession(); write(s, 0, 2);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        clearInterval(r.timer);
        await silently(() => r.tick());
        coordinator.setRecordingsSource(unreadable);
        const warns = [];
        const warn = console.warn;
        console.warn = (...a) => warns.push(a.join(' '));
        try {
            r.standbyAt = 0;
            await r.tendStandby();
            await until(() => !r.startingStandby);
        } finally { console.warn = warn; coordinator.setRecordingsSource(null); }
        assert.equal(r.standby, null, 'no standby');
        assert.deepEqual(started.filter(x => x.standby), [], 'nothing was started for it');
        assert.equal(warns.filter(w => /standby failed/.test(w)).length, 1, 'logged once');
        assert.ok(r.standbyAt > Date.now(), 'tried again on the standby\'s own retry cadence');
        r.standbyAt = 0;
        await silently(async () => { await r.tendStandby(); await until(() => !r.startingStandby); });
        assert.ok(r.standby, 'a readable list: the next attempt starts it');
        assert.deepEqual(started.filter(x => x.standby).map(x => x.provider), [B.providerId]);
        await silently(() => r.close('test over'));
    } finally { replaceExport(coordinator, 'samePool', samePool); }
});

// ---- D-7 (#274 item 4): the cold start's steps that no test above pinned on their own, characterised before the
// walk moved into services/playbackStart.mts (each fails if its step is removed from startCold) ----

test('D-7: a closed relay starts nothing on a cold start', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = await silently(() => relay.adopt(front, ctx()));
    clearInterval(r.timer);
    await silently(() => r.close('test over'));
    const leg = await silently(() => r.startCold([B], front.id));
    assert.equal(leg, null);
    assert.deepEqual(started, []);
    assert.equal(coordinator.listLeases().filter(l => l.purpose === 'viewer').length, 0);
});

test('D-7: a provider marked unusable is passed over by a cold start; the next candidate is tried', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = await silently(() => relay.adopt(front, ctx()));
    clearInterval(r.timer);
    const C3 = { ...B, providerId: 3, providerName: 'Third', url: 'http://c.invalid/3.ts', channelKey: '3' };
    r.unusable.add(B.providerId);
    try {
        const leg = await silently(() => r.startCold([B, C3], front.id));
        assert.ok(leg, 'started on the next candidate');
        assert.deepEqual(started.map(s => s.provider), [3], 'the unusable provider was never started');
    } finally { await silently(() => r.close('test over')); }
});

test('D-7: a cold start that finds the viewer watching something else ends the relay itself, and starts nothing', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = await silently(() => relay.adopt(front, ctx()));
    clearInterval(r.timer);
    const other = fakeSession({ owner: 'device:tv', providerId: 2 });
    const leg = await silently(() => r.startCold([B], front.id));
    assert.equal(leg, null);
    assert.equal(r.closed, true, 'startCold closes the relay, not only its caller');
    assert.deepEqual(started, []);
    assert.equal(registry.has(other.id), true, 'the viewer\'s new stream is untouched');
});

test('D-7: a candidate whose leg cannot start is given up and the next one is started, its lease given back', async () => {
    const front = fakeSession(); write(front, 0, 2);
    const r = await silently(() => relay.adopt(front, ctx()));
    clearInterval(r.timer);
    const C3 = { ...B, providerId: 3, providerName: 'Third', url: 'http://c.invalid/3.ts', channelKey: '3' };
    const resolve = strategy.resolve;
    replaceExport(strategy, 'resolve', async (opts) => { if (opts.url === B.url) throw Error('Server returned 5XX Server Error reply'); return resolve(opts); });
    try {
        const leg = await silently(() => r.startCold([B, C3], front.id));
        assert.ok(leg, 'the second candidate became the leg');
        assert.deepEqual(started.map(s => s.provider), [3]);
        assert.equal(coordinator.listLeases().filter(l => l.purpose === 'viewer' && l.providerId === B.providerId).length, 0, 'the failed start\'s lease was given back');
    } finally { replaceExport(strategy, 'resolve', resolve); await silently(() => r.close('test over')); }
});

// #4 (FOX Kansas City, 29 Oct): a planned renewal whose new leg never produces a playlist ended the play (0903: closed,
// reason no-candidate). A renewal is opportunistic and must never make a healthy play worse: the old leg stopped at the
// reconnect, so the play recovers as from a stall of it (a ready standby, else the provider walk, else the same provider
// without renewal), renewal is off for the rest of the play, and only that ordinary path finding nothing ends it.
async function renewalThatNeverPlays({ settings = { ...withStandby, sharedIngestEnabled: true }, resolveAfter, ingest = null,
    renewalError = () => new Error('FFmpeg ended before producing a playlist'), ctxExtra = {}, setup = null } = {}) {
    const s = fakeSession({ owner: ctxExtra.owner || 'device:tv' }); write(s, 0, 2);
    // As TranscodeSession.handleIngestReconnect: the session stops its own ffmpeg at the reconnect (a planned boundary).
    s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
    const r = relay.adopt(s, ctx({ settings, ...ctxExtra }));
    clearInterval(r.timer);
    await r.ingest();
    if (setup) await setup(r);
    const pin = { endReason: null, ingest: ingest || heldFeed(), left: 0, leave() { this.left++; } };
    const resolve = strategy.resolve;
    const peek = sessions.peekSession;
    replaceExport(sessions, 'peekSession', id => registry.get(id));
    // The renewal leg connects to the same ingest but has no first segment by its deadline: the resolve gives it up.
    replaceExport(strategy, 'resolve', async (opts) => {
        if (opts.sessionOptions?.relayTimeline) { started.push({ provider: opts.providerId, renewal: true }); throw renewalError(); }
        return resolveAfter(opts, resolve);
    });
    const notes = [];
    const note = r.note.bind(r); r.note = (code, ...rest) => { notes.push(code); return note(code, ...rest); };
    try { await silently(() => r.switchOver('reconnected; renewing its timeline', 'reconnected', pin)); } finally { replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); }
    return { r, s, pin, notes };
}

test('#4: a renewal whose new leg never produces a playlist falls back to the ordinary recovery; the play goes on, renewal off', async () => {
    const { r, s, pin, notes } = await renewalThatNeverPlays({ resolveAfter: (opts, resolve) => resolve(opts) });
    try {
        assert.equal(r.closed, false, `the play goes on (0903: ended "${r.lastReason && r.lastReason.code}")`);
        assert.deepEqual(started.map(x => [x.provider, !!x.renewal]), [[1, true], [2, false]], 'the renewal attempt, then the provider walk: the backup, without renewal');
        assert.equal(r.active.candidate, B);
        assert.equal(r.active.session.options.relayTimeline, false);
        assert.equal(r.renewalBlocked, true, 'renewal is off for the rest of this play');
        assert.equal(r.renewalEnabled(), false);
        assert.ok(notes.includes('renewal-failed'), notes.join());
        assert.match(relay.list().find(x => x.id === s.id).lastReason.code, /renewal-failed|promoted/);
        assert.equal(pin.left, 1, 'the renewal pin is given back');
        assert.equal(registry.has(s.id), false, 'the old leg is retired');
        assert.match(await r.getPlaylist(), /#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="L1-init.mp4"/, 'the usual join');
        assert.ok(!JSON.stringify(r.lastReason).includes('invalid'), 'no address');
        const row = interruptions.summary().recent[0];
        assert.deepEqual([row.reason, row.recoveredProvider], ['renewal-failed', 'Dream4K']);
        // A later stall of the new leg is the ordinary path, as if no renewal had been tried.
        r.active.session.emit('lost', { how: 'stall', providerReason: true });
        quarantined.push('Dream4K');
        routing.reset();
        await silently(() => r.tick());
        assert.equal(r.closed, false);
        assert.equal(r.active.candidate, A, 'the primary again, renewal still off');
        assert.equal(r.active.session.options.relayTimeline, false);
    } finally { await silently(() => r.close('test over')); }
});

test('#4: with no backup, a failed renewal continues on the same provider without renewal', async () => {
    const plan = routing.plan;
    replaceExport(routing, 'plan', async () => ({ candidates: [], primaryKey: 'k', channelName: 'Fox Footy' }));
    try {
        const { r, notes } = await renewalThatNeverPlays({ resolveAfter: (opts, resolve) => resolve(opts) });
        assert.equal(r.closed, false);
        assert.equal(r.active.candidate, A);
        assert.equal(r.active.session.options.relayTimeline, false, 'the same feed, without renewal');
        assert.ok(notes.includes('renewal-primary-fallback'), notes.join());
        await silently(() => r.close('test over'));
    } finally { replaceExport(routing, 'plan', plan); }
});

test('#4: a ready standby takes over from a failed renewal', async () => {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    const s = fakeSession(); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
    const r = relay.adopt(s, ctx({ settings: { ...withStandby, sharedIngestEnabled: true } }));
    clearInterval(r.timer);
    await r.ingest();
    const backup = fakeSession({ providerId: 2, standby: true, owner: 'standby:test' }); write(backup, 0, 2);
    r.standby = r.addLeg(backup, B); r.standby.tail = [{ seq: 1 }, { seq: 2 }]; r.standby.lastSegAt = Date.now();
    const resolve = strategy.resolve; const peek = sessions.peekSession;
    replaceExport(sessions, 'peekSession', id => registry.get(id));
    replaceExport(strategy, 'resolve', async () => { throw new Error('FFmpeg ended before producing a playlist'); });
    try {
        await silently(() => r.switchOver('reconnected', 'reconnected', { endReason: null, ingest: { key: 'k-a', state: 'live', reconnectedAt: Date.now() - 10000 }, leave() {} }));
        assert.equal(r.closed, false);
        assert.equal(r.active.session, backup, 'the standby is promoted');
        assert.equal(r.renewalBlocked, true);
    } finally { replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free); await silently(() => r.close('test over')); }
});

test('#4: a renewal whose feed never settles (the renewal deadline) falls back too', async () => {
    const t = { ...relay.tuning };
    relay.tuning.reconnectTotalMaxMs = 250;
    try {
        const { r, notes } = await renewalThatNeverPlays({ ingest: heldFeed({ state: 'reconnecting', reconnectedAt: Date.now() }), resolveAfter: (opts, resolve) => resolve(opts) });
        assert.equal(r.closed, false, 'not "timeline renewal timed out"');
        assert.ok(notes.includes('renewal-failed'));
        assert.equal(r.active.candidate, B);
        await silently(() => r.close('test over'));
    } finally { Object.assign(relay.tuning, t); }
});

test('#4: when the ordinary path after a failed renewal finds nothing either, the play ends with the ordinary reason', async () => {
    const { r, notes } = await renewalThatNeverPlays({ resolveAfter: () => { throw new Error('nope'); } });
    assert.equal(r.closed, true);
    assert.equal(r.failed, true);
    assert.equal(r.lastReason.code, 'no-candidate', 'the ordinary reason, not a renewal-specific one');
    assert.ok(notes.includes('renewal-failed'), 'the failed renewal is recorded on the way');
    assert.equal(registry.size, 0, 'no leg left running');
});

// ---- 0924 (D-81): renewal on by default ------------------------------------------------------------------------------

test('0924: renewal is on by default: a relay play on the default settings opts into renewal; an explicit off does not', async () => {
    const defaults = load('db.mts').getDefaultSettings();
    assert.equal(defaults.ingestReconnectRenewal, true);
    for (const [settings, on] of [[{ ...defaults, relayEnabled: true }, true], [{ ...defaults, relayEnabled: true, ingestReconnectRenewal: false }, false]]) {
        const s = fakeSession(); write(s, 0, 1);
        const r = await silently(() => relay.adopt(s, ctx({ settings })));
        clearInterval(r.timer);
        assert.equal(r.renewalEnabled(), on);
        assert.equal(s.options.relayTimeline, on, on ? 'the default opts the leg into renewal' : 'off: as 0903');
        await silently(() => r.close('test over'));
    }
});

// At its connection limit a planned renewal on the default settings takes no connection: its new leg joins the ingest
// its pin keeps (no lease, nobody released), even when a recording rides that same connection; one that could not join
// is not started, the other viewer is never stopped, and the play goes on to the ordinary recovery (renewal-failed).
function atLimitPlay({ register, extraSetup = null }) {
    coordinator._leases.clear();
    const settings = { ...load('db.mts').getDefaultSettings(), relayEnabled: true, maxProviderStreams: 1 };
    const src = ingestMod.sourceFor(A, settings);
    const live = { id: `feed-${++feedSeq}`, key: src.key, pool: src.pool, url: src.url, state: 'live', providerId: 1, startedAt: Date.now(), lastByteAt: Date.now(),
        reconnectedAt: Date.now() - 10000, waiters: 0, closed: false, subs: new Set(),
        subscribe(info) { const sub = { ingest: live, endReason: null, info, resume() {}, leave() { live.subs.delete(sub); } }; live.subs.add(sub); return sub; } };
    if (register) ingestMod._registry.set(src.key, live);
    const front = fakeSession(); write(front, 0, 2);
    front.stop = async () => { front.stopRequested = true; front.status = 'stopped'; };
    front.feed = { ingest: live };
    if (extraSetup) extraSetup(src.key);
    const r = relay.adopt(front, ctx({ settings }));
    clearInterval(r.timer);
    const verdicts = []; const admit = coordinator.admitViewer;
    replaceExport(coordinator, 'admitViewer', async (opts) => { const v = await admit(opts); verdicts.push({ joining: v.joining === true, lease: !!v.lease, release: (v.release || []).map(x => x.stream.id), sacrificed: v.sacrificed || [] }); return v; });
    const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
    const notes = []; const note = r.note.bind(r); r.note = (code, ...rest) => { notes.push(code); return note(code, ...rest); };
    const restore = () => { replaceExport(coordinator, 'admitViewer', admit); replaceExport(sessions, 'peekSession', peek); };
    return { r, front, live, verdicts, notes, restore, async renew() {
        await r.ingest();
        front.emit('timeline-restart', { feed: front.feed });
        const end = Date.now() + 3000;
        while ((r.switching || r.switches === 0) && !r.closed && Date.now() < end) await new Promise(res => setTimeout(res, 10));
    } };
}

test('0924: at the limit (1) a renewal joins the pinned connection: no lease, nobody released, the recording on it untouched', async () => {
    const play = atLimitPlay({ register: true, extraSetup: (key) => coordinator.setRecordingsSource(() => [{ id: 7, providerId: 1, source_id: 1, ingestKey: key, title: 'Match', channel_name: 'Fox Footy' }]) });
    try {
        await silently(() => play.renew());
        assert.equal(play.r.closed, false);
        assert.equal(play.r.switches, 1, 'the renewal landed');
        assert.equal(play.r.active.candidate, A);
        assert.deepEqual(play.notes, ['reconnected'], 'reconnected (the attempt), then a switch: the renewal landed');
        assert.deepEqual(play.verdicts, [{ joining: true, lease: false, release: [], sacrificed: [] }], 'a join: no connection asked for, nobody stopped');
        assert.equal(coordinator.listLeases().filter(l => l.purpose === 'viewer').length, 0, 'no viewer lease taken');
    } finally { play.restore(); coordinator.setRecordingsSource(null); await silently(() => play.r.close('test over')); }
});

test('0924: at the limit (1) a renewal that would need its own connection is not started; the other viewer keeps it, the play recovers as usual', async () => {
    const plan = routing.plan;
    replaceExport(routing, 'plan', async () => ({ candidates: [A], primaryKey: 'k', channelName: 'Fox Footy' }));
    let kitchen;
    const play = atLimitPlay({ register: false, extraSetup: () => { kitchen = fakeSession({ owner: 'device:kitchen' }); write(kitchen, 0, 2); } });
    const renewalStarts = []; const resolve = strategy.resolve;
    replaceExport(strategy, 'resolve', async (opts) => { if (opts.sessionOptions?.relayTimeline) renewalStarts.push(opts.providerId); return resolve(opts); });
    try {
        await silently(() => play.renew());
        assert.deepEqual(renewalStarts, [], 'no renewal leg was started');
        assert.ok(registry.has(kitchen.id) && kitchen.status === 'running' && !kitchen.stopRequested, 'the other viewer was not stopped');
        assert.deepEqual(play.verdicts, [], 'nobody was admitted, so nobody was released');
        assert.deepEqual(play.notes, ['reconnected', 'renewal-failed', 'no-candidate'], 'the attempt is followed by its failure');
        assert.equal(play.r.switches, 0, 'nothing landed');
        assert.equal(play.r.closed, true, 'with nothing free, the ordinary path ends the play, as a stall would');
        assert.equal(play.r.lastReason.code, 'no-candidate');
        assert.equal(coordinator.listLeases().filter(l => l.purpose === 'viewer').length, 0);
    } finally { play.restore(); replaceExport(strategy, 'resolve', resolve); replaceExport(routing, 'plan', plan); registry.delete(kitchen.id); }
});

// ---- 0905: Codex review of 0904 ---------------------------------------------------------------------------------------

test('0905: a renewal that times out for the provider\'s reason quarantines its channel only; the provider-wide breaker never hears of it', async () => {
    replaceExport(routing, 'noteFailure', real.noteFailure); // the real accounting: quarantine plus the breaker
    try {
        for (const key of ['ch-1', 'ch-2']) {
            const candidate = { ...A, channelKey: key, url: `http://a.invalid/${key}.ts` };
            const { r } = await renewalThatNeverPlays({ renewalError: () => Object.assign(new Error('The provider did not respond in time.'), { providerReason: true }),
                ctxExtra: { owner: `device:${key}`, candidate, primaryKey: key }, ingest: heldFeed({}, candidate), resolveAfter: (opts, resolve) => resolve(opts) });
            assert.equal(routing.isQuarantined(1, key), true, 'the renewal\'s channel is quarantined on that provider');
            await silently(() => r.close('test over'));
        }
        assert.equal(routing.providerState(1), 'up', 'two failed renewals on two channels do not mark the provider down');
        assert.equal(routing.isQuarantined(1, 'k'), false, 'an unrelated channel still uses the provider');
    } finally { replaceExport(routing, 'noteFailure', (candidate) => { quarantined.push(candidate.providerName); }); routing.reset(); }
});

test('0905: the failed feed is tried once, last, even when the plan puts the quarantined primary back', async () => {
    const plan = routing.plan;
    // Production-shaped: with nothing else left, plan() returns the primary although it is quarantined.
    replaceExport(routing, 'plan', async () => ({ candidates: [A], primaryKey: 'k', channelName: 'Fox Footy' }));
    try {
        // The feed still cannot start (a full start deadline each time on a real provider).
        const { r } = await renewalThatNeverPlays({ resolveAfter: (opts) => { started.push({ provider: opts.providerId }); throw new Error('no playlist'); } });
        assert.equal(started.filter(x => x.provider === 1 && !x.renewal).length, 1, 'one start on the failed feed, not two');
        assert.equal(r.closed, true);
        assert.equal(r.lastReason.code, 'no-candidate');
    } finally { replaceExport(routing, 'plan', plan); }
});



// ---- 0907 ------------------------------------------------------------------------------------------------------------

test('0907: renewal off, two tabs of one login in one pool, a stall with a ready standby: the standby is promoted (as at 0903)', async () => {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    coordinator._leases.clear();
    try {
        const settings = { maxProviderStreams: 5, relayEnabled: true, standbyEnabled: true }; // renewal off (the default)
        // The other tab of the same plain login, playing something on the same provider, started earlier.
        const otherTab = fakeSession({ owner: 'user:1', providerId: 1 }); write(otherTab, 0, 1);
        const s = fakeSession({ owner: 'user:1' }); write(s, 0, 3);
        const r = await silently(() => relay.adopt(s, ctx({ settings, owner: 'user:1' })));
        clearInterval(r.timer);
        await silently(() => r.tick());
        const backup = fakeSession({ providerId: 2, standby: true, owner: `standby:${r.id}` }); write(backup, 0, 2);
        r.standby = r.addLeg(backup, B); r.standby.tail = [{ seq: 1 }, { seq: 2 }]; r.standby.lastSegAt = Date.now();
        s.emit('lost', { how: 'stall', providerReason: true });
        await silently(() => r.tick());
        assert.equal(r.closed, false, 'the play goes on');
        assert.equal(r.active.session, backup, 'the standby is promoted');
        assert.equal(registry.has(otherTab.id), true, 'the other tab is untouched');
        await silently(() => r.close('test over'));
    } finally { replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free); }
});

// The known limitation (docs/architecture/playback.md): a failed renewal's fallback has only the cold start's own
// check (0903's predicate). A newer request that already holds its lease when the walk begins still ends the play.
test('0907: a failed renewal whose fallback walk finds a newer request of the device already admitted ends the play, starting nothing', async () => {
    coordinator._leases.clear();
    let newer = null;
    try {
        const { r } = await renewalThatNeverPlays({ resolveAfter: (opts, resolve) => resolve(opts),
            setup: () => { newer = coordinator.takeLease(1, 'viewer', { owner: 'device:tv' }); } });
        assert.equal(r.closed, true);
        assert.equal(r.failed, false, 'quietly: the viewer moved on');
        assert.deepEqual(started.filter(x => !x.renewal), [], 'nothing started for it');
    } finally { if (newer) coordinator.releaseUnbound(newer); }
});

// ---- 0909 (#371): a renewal joins the feed its pin holds or nothing; supersession by play, not by owner ----------------

/** A planned renewal of a play on A (owner `owner`), with its pin on `feed`; `during(r)` runs once the renewal has begun. */
async function renewal({ owner = 'device:tv', settings = shared(ctx().settings), feed = heldFeed(), during = null, spy = null } = {}) {
    const s = fakeSession({ owner }); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
    const r = relay.adopt(s, ctx({ settings, owner }));
    clearInterval(r.timer);
    await r.ingest();
    const pin = { endReason: null, ingest: feed, left: 0, leave() { this.left++; } };
    const peek = sessions.peekSession;
    replaceExport(sessions, 'peekSession', id => registry.get(id));
    const resolve = strategy.resolve;
    replaceExport(strategy, 'resolve', async (opts) => { if (opts.sessionOptions?.relayTimeline) started.push({ provider: opts.providerId, renewal: true, joinOnly: opts.ingestSource?.joinOnly ?? null }); return resolve(opts); });
    if (spy) { const cold = r.startCold.bind(r); r.startCold = async (...a) => { const out = await cold(...a); if (a[3]) spy(out); return out; }; }
    const notes = [];
    const note = r.note.bind(r); r.note = (code, ...rest) => { notes.push(code); return note(code, ...rest); };
    try {
        await silently(async () => {
            const going = r.switchOver('reconnected; renewing its timeline', 'reconnected', pin);
            if (during) { await new Promise(res => setTimeout(res, 20)); await during(r); feed.reconnectedAt = Date.now() - 10000; }
            await going;
        });
    } finally { replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); }
    return { r, s, pin, notes };
}

test('0909 (#371): a renewal whose feed is not the one its key leads to takes no lease and reclaims no idle viewer at a limit of 1', async () => {
    coordinator._leases.clear();
    const settings = { maxProviderStreams: 1, relayEnabled: true, ingestReconnectRenewal: true, sharedIngestEnabled: true };
    // Another device on the same provider, idle long enough to be reclaimed by an ordinary admission.
    const phone = fakeSession({ owner: 'device:phone', providerId: 1 }); write(phone, 0, 1);
    phone.lastAccess = Date.now() - 60 * 60 * 1000;
    // The pin holds a feed the registry no longer has under the candidate's key (a remap, or it went): nothing to join.
    const feed = heldFeed(); ingestMod._registry.delete(feed.key);
    let atRenewal = null;
    const { r, notes } = await renewal({ settings, feed, spy: (out) => {
        atRenewal = { leg: !!out, phone: registry.has(phone.id), leases: coordinator.listLeases().filter(l => l.purpose === 'viewer').length,
            renewalStarts: started.filter(x => x.renewal).length };
    } });
    try {
        assert.ok(atRenewal, 'the renewal walked');
        assert.deepEqual(atRenewal, { leg: false, phone: true, leases: 0, renewalStarts: 0 },
            'no leg, the idle viewer left alone, no lease, nothing started (9a703d1: the phone was reclaimed and a lease issued)');
        assert.ok(notes.includes('renewal-failed'), `abandoned as renewal-failed: ${notes.join()}`);
        assert.equal(r.renewalBlocked, true);
        // The ordinary recovery after it is ordinary admission (it may reclaim the idle viewer, as any stall's would).
        assert.equal(r.closed, false, 'the ordinary recovery carries the play on');
        assert.equal(r.active.candidate, B, 'the provider walk, without the failed feed');
    } finally { await silently(() => r.close('test over')); }
});

test('0909 (#371): a renewal lands on the feed its pin holds: joined, no lease, nothing released', async () => {
    coordinator._leases.clear();
    const settings = { maxProviderStreams: 1, relayEnabled: true, ingestReconnectRenewal: true, sharedIngestEnabled: true };
    const phone = fakeSession({ owner: 'device:phone', providerId: 1 }); write(phone, 0, 1);
    phone.lastAccess = Date.now() - 60 * 60 * 1000;
    const feed = heldFeed();
    const { r, notes } = await renewal({ settings, feed });
    try {
        assert.equal(r.closed, false);
        assert.equal(r.active.candidate, A);
        assert.ok(notes.includes('reconnected') && !notes.includes('renewal-failed'), notes.join());
        assert.deepEqual(started.filter(x => x.renewal).map(x => x.joinOnly), [feed.id], 'the start is bound to that very feed');
        assert.equal(registry.has(phone.id), true, 'the idle viewer is not reclaimed');
        assert.equal(coordinator.listLeases().filter(l => l.purpose === 'viewer').length, 0, 'a join takes no lease');
    } finally { await silently(() => r.close('test over')); }
});

test('0909 (#371): an older tab of the same login is untouched while a renewal lands in another tab, which keeps playing', async () => {
    coordinator._leases.clear();
    // The first tab, playing something on the same provider before the renewal began (a play of the same plain login).
    const olderTab = fakeSession({ owner: 'user:1', providerId: 1 }); write(olderTab, 0, 1);
    // ... and a third tab still probing (its viewer lease not yet bound) when the renewal began.
    const probing = coordinator.takeLease(1, 'viewer', { owner: 'user:1' });
    try {
        const { r, notes } = await renewal({ owner: 'user:1' });
        assert.equal(r.closed, false, `the renewing tab keeps playing (9a703d1: "${r.lastReason && r.lastReason.code}", ended as "watching something else")`);
        assert.equal(r.switches, 1);
        assert.ok(notes.includes('reconnected'), notes.join());
        assert.equal(started.filter(x => x.renewal).length, 1, 'the renewal started');
        assert.equal(r.active.candidate, A);
        assert.equal(registry.has(olderTab.id), true, 'the older tab is untouched');
        assert.equal(olderTab.stopRequested, undefined);
        assert.equal(coordinator.leaseAlive(probing), true, 'the probing tab\'s lease is untouched');
        await silently(() => r.close('test over'));
    } finally { coordinator.releaseUnbound(probing); }
});

test('0909 (#371): a newer play of the same login while the renewal settles still cancels it; an older tab stays untouched', async () => {
    for (const newer of ['session', 'lease']) {
        coordinator._leases.clear();
        registry.clear(); started = [];
        const olderTab = fakeSession({ owner: 'user:1', providerId: 1 }); write(olderTab, 0, 1);
        let made = null;
        const feed = heldFeed({ reconnectedAt: Date.now() }); // not settled yet: the renewal waits
        const { r } = await renewal({ owner: 'user:1', feed, during: () => {
            made = newer === 'session' ? fakeSession({ owner: 'user:1', providerId: 2 }) : coordinator.takeLease(1, 'viewer', { owner: 'user:1' });
        } });
        try {
            assert.equal(r.closed, true, `${newer}: the renewal is cancelled`);
            assert.equal(r.failed, false, `${newer}: quietly, the viewer moved on`);
            assert.deepEqual(started, [], `${newer}: nothing started for it`);
            assert.equal(registry.has(olderTab.id), true, `${newer}: the older tab is untouched`);
            if (newer === 'session') assert.equal(registry.has(made.id), true, 'the newer play is untouched');
        } finally { if (newer === 'lease') coordinator.releaseUnbound(made); }
    }
});

// ---- 0909 (#371), Codex review of a4c2d90 ----------------------------------------------------------------------------

/** A renewal on A with a ready standby on B; `onStart(pin, opts)` runs inside the renewal's start (its first playlist pending). */
async function renewalWithStandby({ owner = 'device:tv', onStart }) {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    const s = fakeSession({ owner }); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
    const r = relay.adopt(s, ctx({ settings: shared(withStandby), owner }));
    clearInterval(r.timer);
    await r.ingest();
    const backup = fakeSession({ providerId: 2, standby: true, owner: `standby:${r.id}` }); write(backup, 0, 2);
    r.standby = r.addLeg(backup, B); r.standby.tail = [{ seq: 1 }, { seq: 2 }]; r.standby.lastSegAt = Date.now();
    const feed = heldFeed();
    const pin = { endReason: null, ingest: feed, left: 0, leave() { this.left++; } };
    const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
    const resolve = strategy.resolve;
    const renewalLegs = [];
    replaceExport(strategy, 'resolve', async (opts) => {
        const out = await resolve(opts);
        if (opts.sessionOptions?.relayTimeline) { renewalLegs.push(out.sessionId); await onStart(pin, feed); }
        return out;
    });
    const notes = [];
    const note = r.note.bind(r); r.note = (code, ...rest) => { notes.push(code); return note(code, ...rest); };
    try { await silently(() => r.switchOver('reconnected; renewing its timeline', 'reconnected', pin)); } finally {
        replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free);
    }
    return { r, backup, notes, renewalLegs };
}

test('0909 (#371, Codex): the pin\'s feed lost for the provider\'s reason while the renewal starts: the ready standby takes over, the loss is counted', async () => {
    const { r, backup, notes, renewalLegs } = await renewalWithStandby({ onStart: (pin, feed) => {
        feed.closed = true; ingestMod._registry.delete(feed.key);
        pin.endReason = { reason: 'upstream-lost', providerReason: true };
    } });
    try {
        assert.equal(r.closed, false, `the play goes on (a4c2d90: ended "${r.lastReason && r.lastReason.code}")`);
        assert.equal(r.active.session, backup, 'the standby is promoted');
        assert.ok(notes.includes('renewal-failed') && notes.includes('promoted'), notes.join());
        assert.equal(registry.has(renewalLegs[0]), false, 'the renewal\'s own leg is retired');
        const row = interruptions.summary().recent[0];
        assert.ok(row, 'the loss is counted');
        assert.equal(row.reason, 'renewal-failed');
    } finally { await silently(() => r.close('test over')); }
});

test('0909 (#371, Codex): the pin\'s feed released (a reclaim) while the renewal starts: the play ends quietly, as before', async () => {
    const { r, backup, notes } = await renewalWithStandby({ onStart: (pin, feed) => {
        feed.closed = true; ingestMod._registry.delete(feed.key);
        pin.endReason = { reason: 'closed', providerReason: false };
    } });
    assert.equal(r.closed, true);
    assert.equal(r.failed, false);
    assert.ok(!notes.includes('renewal-failed') && !notes.includes('promoted'), notes.join());
    assert.equal(registry.has(backup.id), false, 'the standby goes with the play');
    assert.equal(interruptions.summary().count, 0, 'not counted as a lost play');
});

test('0909 (#371, Codex): a newer play arriving while the renewal\'s first playlist is pending: the renewal does not publish', async () => {
    let newer = null;
    const { r, notes, renewalLegs } = await renewalWithStandby({ owner: 'user:1', onStart: () => {
        newer = fakeSession({ owner: 'user:1', providerId: 2 }); write(newer, 0, 1);
    } });
    assert.equal(renewalLegs.length, 1, 'the renewal started');
    assert.equal(r.closed, true, 'the renewal is cancelled');
    assert.equal(r.failed, false);
    assert.equal(r.switches, 0, 'nothing published');
    assert.ok(!notes.includes('promoted'), notes.join());
    assert.equal(registry.has(renewalLegs[0]), false, 'the provisional leg is retired');
    assert.equal(registry.has(newer.id), true, 'the newer play is untouched');
});

// ---- #371, the final sign-off's two mediums ---------------------------------------------------------------------------

test('#371: the pin\'s feed lost for the provider\'s reason during a renewal, no standby and no backup: one fresh try at the same provider', async () => {
    const plan = routing.plan;
    replaceExport(routing, 'plan', async () => ({ candidates: [A], primaryKey: 'k', channelName: 'Fox Footy' })); // no backup at all
    const feed = heldFeed();
    const s = fakeSession(); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
    const r = relay.adopt(s, ctx({ settings: shared(ctx().settings) }));
    clearInterval(r.timer);
    await r.ingest();
    const pin = { endReason: null, ingest: feed, left: 0, leave() { this.left++; } };
    const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
    const resolve = strategy.resolve;
    const renewalLegs = [], fresh = [];
    replaceExport(strategy, 'resolve', async (opts) => {
        const out = await resolve(opts);
        if (opts.sessionOptions?.relayTimeline) {
            renewalLegs.push(out.sessionId);
            // The feed's reconnects ran out while the renewal's first playlist was pending.
            feed.closed = true; ingestMod._registry.delete(feed.key);
            pin.endReason = { reason: 'upstream-lost', providerReason: true };
        } else fresh.push({ provider: opts.providerId, joinOnly: opts.ingestSource?.joinOnly ?? null });
        return out;
    });
    const notes = [];
    const note = r.note.bind(r); r.note = (code, ...rest) => { notes.push(code); return note(code, ...rest); };
    try {
        await silently(() => r.switchOver('reconnected; renewing its timeline', 'reconnected', pin));
        assert.equal(r.closed, false, `the play goes on (0909: closed, "${r.lastReason && r.lastReason.code}")`);
        assert.equal(r.active.candidate, A, 'on the same provider');
        assert.deepEqual(fresh, [{ provider: 1, joinOnly: null }], 'one fresh start, not bound to the lost feed');
        assert.equal(r.active.session.options.relayTimeline, false, 'renewal off for the rest of the play');
        assert.ok(notes.includes('renewal-failed') && notes.includes('renewal-primary-fallback'), notes.join());
        assert.equal(registry.has(renewalLegs[0]), false, 'the renewal\'s own leg is retired');
        assert.equal(interruptions.summary().recent[0].reason, 'renewal-failed', 'the loss is counted');
    } finally {
        replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); replaceExport(routing, 'plan', plan);
        await silently(() => r.close('test over'));
    }
});

test('#371: the pin released (not the provider) during a renewal with no backup still ends the play, with no fresh try', async () => {
    const plan = routing.plan;
    replaceExport(routing, 'plan', async () => ({ candidates: [A], primaryKey: 'k', channelName: 'Fox Footy' }));
    const feed = heldFeed();
    const s = fakeSession(); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
    const r = relay.adopt(s, ctx({ settings: shared(ctx().settings) }));
    clearInterval(r.timer);
    await r.ingest();
    const pin = { endReason: null, ingest: feed, left: 0, leave() { this.left++; } };
    const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
    const resolve = strategy.resolve;
    const fresh = [];
    replaceExport(strategy, 'resolve', async (opts) => {
        const out = await resolve(opts);
        if (opts.sessionOptions?.relayTimeline) {
            feed.closed = true; ingestMod._registry.delete(feed.key);
            pin.endReason = { reason: 'closed', providerReason: false };
        } else fresh.push(opts.providerId);
        return out;
    });
    try {
        await silently(() => r.switchOver('reconnected; renewing its timeline', 'reconnected', pin));
        assert.equal(r.closed, true);
        assert.equal(r.failed, false, 'quietly');
        assert.deepEqual(fresh, [], 'nothing started');
    } finally { replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); replaceExport(routing, 'plan', plan); }
});

test('#371: two tabs of one login renewing together on their shared feed both keep playing', async () => {
    coordinator._leases.clear();
    const feed = heldFeed();
    const tabs = [];
    for (let i = 0; i < 2; i++) {
        const s = fakeSession({ owner: 'user:1' }); write(s, 0, 2);
        s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
        const r = relay.adopt(s, ctx({ settings: shared(ctx().settings), owner: 'user:1' }));
        clearInterval(r.timer);
        await r.ingest();
        tabs.push({ r, pin: { endReason: null, ingest: feed, left: 0, leave() { this.left++; } } });
    }
    const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
    const resolve = strategy.resolve;
    // Each renewal's session exists (registered, its first playlist pending) before either's start returns.
    let made = 0, release;
    const both = new Promise(res => { release = res; });
    replaceExport(strategy, 'resolve', async (opts) => {
        const s = fakeSession({ owner: opts.owner, providerId: opts.providerId }); write(s, 0, 1);
        Object.assign(s.options, opts.sessionOptions || {});
        if (++made === 2) release();
        await both;
        return { strategy: 'transcode', sessionId: s.id };
    });
    try {
        const fallback = setTimeout(() => release(), 500); // on 0909 the second tab never gets that far
        await silently(() => Promise.all(tabs.map(({ r, pin }) => r.switchOver('reconnected; renewing its timeline', 'reconnected', pin))));
        clearTimeout(fallback);
        for (const [i, { r }] of tabs.entries()) {
            assert.equal(r.closed, false, `tab ${i + 1} keeps playing (0909: closed, read the other tab's renewal as a newer play)`);
            assert.equal(r.switches, 1, `tab ${i + 1} renewed`);
        }
    } finally {
        replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek);
        for (const { r } of tabs) await silently(() => r.close('test over'));
    }
});

test('#371 (Codex, 0911): an older tab of the same login does not stop the fresh try after the provider lost the pinned feed; a newer play still does', async () => {
    for (const newer of [false, true]) {
        coordinator._leases.clear();
        registry.clear(); started = [];
        const plan = routing.plan;
        replaceExport(routing, 'plan', async () => ({ candidates: [A], primaryKey: 'k', channelName: 'Fox Footy' }));
        const olderTab = fakeSession({ owner: 'user:1', providerId: 1 }); write(olderTab, 0, 1);
        const feed = heldFeed();
        const s = fakeSession({ owner: 'user:1' }); write(s, 0, 2);
        s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
        const r = relay.adopt(s, ctx({ settings: shared(ctx().settings), owner: 'user:1' }));
        clearInterval(r.timer);
        await r.ingest();
        const pin = { endReason: null, ingest: feed, left: 0, leave() { this.left++; } };
        const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id));
        const resolve = strategy.resolve;
        const fresh = [];
        let made = null;
        replaceExport(strategy, 'resolve', async (opts) => {
            const out = await resolve(opts);
            registry.get(out.sessionId).options.relay = opts.sessionOptions?.relay;
            if (opts.sessionOptions?.relayTimeline) {
                feed.closed = true; ingestMod._registry.delete(feed.key);
                pin.endReason = { reason: 'upstream-lost', providerReason: true };
                if (newer) { made = fakeSession({ owner: 'user:1', providerId: 2 }); write(made, 0, 1); }
            } else fresh.push(opts.providerId);
            return out;
        });
        try {
            await silently(() => r.switchOver('reconnected; renewing its timeline', 'reconnected', pin));
            if (!newer) {
                assert.equal(r.closed, false, `the play goes on (1fc4127: closed, "${r.lastReason && r.lastReason.code}")`);
                assert.deepEqual(fresh, [1], 'one fresh start on A');
                assert.equal(r.active.candidate, A);
            } else {
                assert.equal(r.closed, true, 'a play started during the renewal still ends it');
                assert.equal(r.failed, false, 'quietly');
                assert.deepEqual(fresh, [], 'nothing started for it');
                assert.equal(registry.has(made.id), true, 'the newer play is untouched');
            }
            assert.equal(registry.has(olderTab.id), true, 'the older tab is untouched');
        } finally {
            replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); replaceExport(routing, 'plan', plan);
            await silently(() => r.close('test over'));
        }
    }
});

// ---- #371, Codex sign-off of 0912 (two mediums) ----------------------------------------------------------------------

/** The fixture for a failed renewal of play `owner`'s tab on A (the provider ended the pinned feed), no standby. */
async function failedRenewal({ owner = 'user:1', candidates = [A], onRenewalStart = null, holdFresh = null } = {}) {
    const feed = heldFeed();
    const s = fakeSession({ owner }); write(s, 0, 2);
    s.stop = async () => { s.stopRequested = true; s.status = 'stopped'; };
    const r = relay.adopt(s, ctx({ settings: shared(ctx().settings), owner }));
    clearInterval(r.timer);
    await r.ingest();
    const pin = { endReason: null, ingest: feed, left: 0, leave() { this.left++; } };
    return { r, pin, feed, go: () => r.switchOver('reconnected; renewing its timeline', 'reconnected', pin) };
}

test('#371 (Codex, 0912): a failed renewal\'s fresh try does not replace an older tab of the login on another provider', async () => {
    coordinator._leases.clear();
    const db = load('db.mts');
    const made = [await db.sources.create({ type: 'm3u', name: 'P', role: 'primary', url: 'http://p.invalid/l.m3u' }),
        await db.sources.create({ type: 'm3u', name: 'Q', role: 'backup', url: 'http://q.invalid/l.m3u' })];
    const plan = routing.plan, peek = sessions.peekSession, resolve = strategy.resolve;
    try {
        const ids = db.sources.listParsed().map(x => Number(x.id));
        const primaryId = ids[0], backupId = ids[1];
        const P = { ...A, providerId: primaryId };
        replaceExport(routing, 'plan', async () => ({ candidates: [P], primaryKey: 'k', channelName: 'Fox Footy' }));
        assert.notEqual(coordinator.poolOf(backupId), coordinator.poolOf(primaryId), 'two pools');
        // The older tab plays on the backup's pool; the primary has spare capacity (limit 5).
        const olderTab = fakeSession({ owner: 'user:1', providerId: backupId }); write(olderTab, 0, 1);
        const { r, pin, feed, go } = await failedRenewal({});
        replaceExport(sessions, 'peekSession', id => registry.get(id));
        replaceExport(strategy, 'resolve', async (opts) => {
            const out = await resolve(opts);
            if (opts.sessionOptions?.relayTimeline) {
                feed.closed = true; ingestMod._registry.delete(feed.key);
                pin.endReason = { reason: 'upstream-lost', providerReason: true };
            }
            return out;
        });
        try {
            await silently(go);
            assert.equal(r.closed, false, 'the play goes on');
            assert.equal(registry.has(olderTab.id), true, 'the older tab on the other provider is not replaced (69664ca: released)');
            assert.equal(olderTab.stopRequested, undefined);
        } finally { await silently(() => r.close('test over')); }
    } finally {
        replaceExport(routing, 'plan', plan); replaceExport(sessions, 'peekSession', peek); replaceExport(strategy, 'resolve', resolve);
        for (const m of made) await db.sources.delete(m.id);
    }
});

test('#371 (Codex, 0912): two tabs\' overlapping recoveries: one still probing is not a newer play to the other; a genuinely new lease still is', async () => {
    for (const genuine of [false, true]) {
        coordinator._leases.clear();
        registry.clear(); started = [];
        const plan = routing.plan, peek = sessions.peekSession, resolve = strategy.resolve;
        replaceExport(routing, 'plan', async () => ({ candidates: [A], primaryKey: 'k', channelName: 'Fox Footy' }));
        const one = await failedRenewal({});
        const two = await failedRenewal({});
        // Both pins on the one feed: the same feed both tabs' renewals hold.
        two.pin.ingest = one.feed; ingestMod._registry.set(one.feed.key, one.feed);
        replaceExport(sessions, 'peekSession', id => registry.get(id));
        let renewals = 0, freshOne = null, release;
        const held = new Promise(res => { release = res; });
        let extra = null, releaseRenewal;
        const renewing = new Promise(res => { releaseRenewal = res; });
        replaceExport(strategy, 'resolve', async (opts) => {
            const relayed = async () => { const out = await resolve(opts); registry.get(out.sessionId).options.relay = opts.sessionOptions?.relay; return out; };
            if (opts.sessionOptions?.relayTimeline) {
                const out = await relayed();
                if (++renewals === 2) {
                    one.feed.closed = true; ingestMod._registry.delete(one.feed.key);
                    one.pin.endReason = two.pin.endReason = { reason: 'upstream-lost', providerReason: true };
                    releaseRenewal();
                }
                await renewing; // both renewals' first playlists pending when the feed goes
                return out;
            }
            // Fresh tries: the first one is held while probing (its lease unbound), until the other's has walked.
            if (!freshOne) {
                freshOne = opts;
                if (genuine) extra = coordinator.takeLease(1, 'viewer', { owner: 'user:1' }); // a new play, still probing
                await held;
            } else release();
            return relayed();
        });
        const fallback = setTimeout(() => { release(); releaseRenewal(); }, 1500);
        try {
            // Both renewals in flight before either fails, so both snapshots hold both tabs.
            await silently(() => Promise.all([one.go(), two.go()]));
            clearTimeout(fallback);
            if (!genuine) {
                assert.equal(one.r.closed, false, 'tab one goes on');
                assert.equal(two.r.closed, false, 'tab two goes on (69664ca: closed, read tab one\'s probing lease as a newer play)');
            } else {
                assert.equal(two.r.closed, true, 'a genuinely new play still cancels a recovery');
                assert.equal(two.r.failed, false);
            }
        } finally {
            clearTimeout(fallback);
            replaceExport(strategy, 'resolve', resolve); replaceExport(sessions, 'peekSession', peek); replaceExport(routing, 'plan', plan);
            if (extra) coordinator.releaseUnbound(extra);
            await silently(() => Promise.all([one.r.close('test over'), two.r.close('test over')]));
        }
    }
});

// ---- #371, Codex sign-off of 0913 (two mediums) ----------------------------------------------------------------------

/** A relay of `owner` whose old leg has gone (as in a failed renewal's recovery, before its fresh start). */
function recovering(owner = 'user:1', settings = ctx().settings) {
    const s = fakeSession({ owner }); write(s, 0, 2);
    const r = relay.adopt(s, ctx({ settings, owner }));
    clearInterval(r.timer);
    registry.delete(s.id); s.status = 'stopped';
    return r;
}

test('#371 (Codex, 0913): a recovery never reclaims the lease of another known tab\'s recovery still probing', async () => {
    coordinator._leases.clear();
    const r = recovering('user:1', { maxProviderStreams: 1, relayEnabled: true, ingestReconnectRenewal: true });
    // The other tab's recovery holds the last slot, its lease unbound (probing), naming its relay.
    const other = coordinator.takeLease(1, 'viewer', { owner: 'user:1', relay: 'tab-one' });
    const known = { plays: new Set([r.id, 'tab-one']), leases: new Set() };
    try {
        const next = await silently(() => r.startCold([A], null, null, false, { known }));
        assert.equal(coordinator.leaseAlive(other), true, 'the other recovery keeps its reservation (22394bf: reclaimed as a replacement)');
        assert.equal(next, null, 'no free slot: this recovery is not admitted');
    } finally { coordinator.releaseUnbound(other); await silently(() => r.close('test over')); }
});

test('#371 (Codex, 0913): a tab probing when the renewal began, bound since on another provider, is not replaced by the recovery', async () => {
    coordinator._leases.clear();
    const db = load('db.mts');
    const made = [await db.sources.create({ type: 'm3u', name: 'P', role: 'primary', url: 'http://p.invalid/l.m3u' }),
        await db.sources.create({ type: 'm3u', name: 'Q', role: 'backup', url: 'http://q.invalid/l.m3u' })];
    try {
        const [primaryId, backupId] = db.sources.listParsed().map(x => Number(x.id));
        const P = { ...A, providerId: primaryId };
        const peek = sessions.peekSession; replaceExport(sessions, 'peekSession', id => registry.get(id) || null);
        const r = recovering();
        const lease = coordinator.takeLease(backupId, 'viewer', { owner: 'user:1' });
        const known = { plays: new Set([r.id]), leases: new Set([lease.id]) }; // probing at the snapshot
        const tab = fakeSession({ owner: 'user:1', providerId: backupId }); write(tab, 0, 1);
        coordinator.bindLease(lease, tab.id); // ... and bound since
        try {
            const next = await silently(() => r.startCold([P], null, null, false, { known }));
            assert.ok(next, 'the recovery is admitted (spare capacity)');
            assert.equal(registry.has(tab.id), true, 'the tab on the other provider is not replaced (22394bf: released)');
        } finally { replaceExport(sessions, 'peekSession', peek); await silently(() => r.close('test over')); }
    } finally { for (const m of made) await db.sources.delete(m.id); }
});

test('#371 (Codex, 0914): another tab\'s recovery already probing when the snapshot was taken keeps its reservation', async () => {
    coordinator._leases.clear();
    const r = recovering('user:1', { maxProviderStreams: 1, relayEnabled: true, ingestReconnectRenewal: true });
    // Tab one had retired its old session and was probing (its lease names its relay) before this snapshot: known by id only.
    const other = coordinator.takeLease(1, 'viewer', { owner: 'user:1', relay: 'tab-one' });
    const known = { plays: new Set([r.id]), leases: new Set([other.id]) };
    try {
        const next = await silently(() => r.startCold([A], null, null, false, { known }));
        assert.equal(coordinator.leaseAlive(other), true, 'its reservation is kept (1de540a: reclaimed as a replacement)');
        assert.equal(next, null, 'no free slot: this recovery is not admitted');
    } finally { coordinator.releaseUnbound(other); await silently(() => r.close('test over')); }
});

// ---- the provider's placeholder is never joined on (#332, #348) ----

/** Every start's request, kept beside what the stand-in does with it. */
function keepRequests() {
    const asked = [], start = strategy.resolve;
    replaceExport(strategy, 'resolve', async (opts) => { asked.push(opts); return start(opts); });
    return asked;
}

test('a takeover passes over a provider found sending its placeholder a moment ago', async () => {
    const C3 = { providerId: 3, providerName: 'Third', role: 'backup', via: 'backup', url: 'http://c.invalid/3.ts', channelKey: '3' };
    const asked = keepRequests();
    const s = fakeSession(); write(s, 0, 2);
    const r = await silently(() => relay.adopt(s, ctx()));
    clearInterval(r.timer);
    routing.notePlaceholder(B.providerId, B.channelKey);
    const leg = await silently(() => r.startCold([B, C3], s.id));
    assert.deepEqual(asked.map(x => x.providerId), [3], 'the placeholder\'s provider was not asked');
    assert.equal(leg.candidate.providerId, 3);
    assert.equal(asked[0].liveChannel, C3, 'a placeholder file there would be refused too');
    await silently(() => r.close('test over'));
});

test('#497: a standby that is the placeholder is given back, and the next provider is tried in the same attempt', async () => {
    const C3 = { providerId: 3, providerName: 'Third', role: 'backup', via: 'backup', url: 'http://c.invalid/3.ts', channelKey: '3' };
    const samePool = coordinator.samePool;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(routing, 'plan', async () => ({ candidates: [A, B, C3], primaryKey: 'k', channelName: 'Fox Footy' }));
    const start = strategy.resolve, asked = [];
    let slate = [B];
    replaceExport(strategy, 'resolve', async (opts) => {
        asked.push(opts.providerId);
        const c = slate.find(x => x.providerId === opts.providerId);
        if (!c) return start(opts);
        routing.notePlaceholder(c.providerId, c.channelKey);
        throw Object.assign(new Error('the placeholder'), { placeholder: true });
    });
    const begin = async () => {
        const s = fakeSession(); write(s, 0, 2);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        clearInterval(r.timer);
        return r;
    };
    try {
        let r = await begin();
        await silently(() => r.startStandby());
        assert.deepEqual(asked, [2, 3]);
        assert.equal(r.standby?.candidate.providerId, 3);
        assert.ok(!coordinator.listLeases().some(l => l.providerId === 2), 'the placeholder\'s connection was given back');
        await silently(() => r.close('test over'));

        // The play moves to the third provider while the placeholder is tried: no second connection there.
        routing.reset(); asked.length = 0;
        r = await begin();
        const slated = strategy.resolve;
        replaceExport(strategy, 'resolve', async (opts) => { r.active.candidate = C3; return slated(opts); });
        await silently(() => r.startStandby());
        assert.notEqual(r.standby?.candidate.providerId, 3);
        assert.ok(!asked.includes(3));
        await silently(() => r.close('test over'));
        replaceExport(strategy, 'resolve', slated);

        // Any other failure still waits for the next attempt.
        routing.reset(); asked.length = 0; slate = [];
        const works = strategy.resolve;
        replaceExport(strategy, 'resolve', async (opts) => { asked.push(opts.providerId); throw new Error('no answer'); });
        r = await begin();
        await silently(() => r.startStandby());
        assert.deepEqual([asked, r.standby], [[2], null]);
        await silently(() => r.close('test over'));
        replaceExport(strategy, 'resolve', works);

        // One that turns into the placeholder while it stands by: the next look starts another, not one a minute later.
        routing.reset(); asked.length = 0;
        r = await begin();
        await silently(() => r.startStandby());
        assert.equal(r.standby.candidate.providerId, 2);
        routing.notePlaceholder(B.providerId, B.channelKey);
        r.standby.lost = { how: 'exit', providerReason: true };
        await silently(() => r.tendStandby());
        await silently(() => r.tendStandby());
        for (let i = 0; i < 100 && !r.standby; i++) await new Promise(f => setTimeout(f, 20));
        assert.equal(r.standby?.candidate.providerId, 3);
        await silently(() => r.close('test over'));
    } finally { replaceExport(coordinator, 'samePool', samePool); }
});

test('a standby is never started on a provider found sending its placeholder, nor on its placeholder file', async () => {
    const samePool = coordinator.samePool;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    const asked = keepRequests();
    try {
        const s = fakeSession(); write(s, 0, 2);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        clearInterval(r.timer);
        // The plan gives a held-back provider when nothing else is left.
        replaceExport(routing, 'plan', async () => ({ candidates: [B], primaryKey: 'k', channelName: 'Fox Footy' }));
        routing.notePlaceholder(B.providerId, B.channelKey);
        await silently(() => r.startStandby());
        assert.equal(asked.length, 0);
        assert.equal(r.standby, null);
        routing.reset();
        await silently(() => r.startStandby());
        assert.equal(asked.length, 1, 'no longer the placeholder: it starts');
        assert.equal(asked[0].liveChannel, B);
        await silently(() => r.close('test over'));
    } finally { replaceExport(coordinator, 'samePool', samePool); }
});

// #586: a loss that is not the provider's fault quarantines nothing, so the plan names the same provider first every time.
const loseLeg = async (r, extra = {}) => {
    Object.assign(r.active.session, extra);
    r.active.session.emit('lost', { how: 'exit', providerReason: false });
    await silently(() => r.tick());
};

test('#586: the third quick loss in a row that is not the provider\'s fault goes to another provider, and none is quarantined', async () => {
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    for (let i = 0; i < 3; i++) await loseLeg(r);
    assert.deepEqual(started.map(x => x.provider), [1, 1, 2]);
    await loseLeg(r);
    assert.equal(started.at(-1).provider, 1, 'lost there too: the other one again');
    assert.deepEqual(quarantined, []);
    assert.equal(routing.isQuarantined(A.providerId, A.channelKey), false);
    assert.equal(r.closed, false);
});

test('#586: with three providers all of them are tried before the first comes back', async () => {
    const C = { ...B, providerId: 3, providerName: 'Dream4K', url: 'http://dream.invalid/7.ts', channelKey: '7001' };
    replaceExport(routing, 'plan', async () => ({ candidates: [A, B, C], primaryKey: 'k', channelName: 'Fox Footy' }));
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    for (let i = 0; i < 7; i++) await loseLeg(r);
    assert.deepEqual(started.map(x => x.provider), [1, 1, 2, 3, 1, 2, 3]);
    assert.deepEqual(quarantined, []);
});

test('#586: a full disk or a slow reader seen as a stall is ours too: it counts, and the provider is not blamed', async () => {
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    for (let i = 0; i < 3; i++) {
        // It wrote for 5 s; the stall was noticed a good while later.
        r.active.startedAt = Date.now() - 80 * 1000; r.lastProgressAt = Date.now() - 75 * 1000;
        r.active.session.diskFull = true;
        r.active.session.emit('lost', { how: 'stall', providerReason: false });
        await silently(() => r.tick());
    }
    assert.deepEqual(started.map(x => x.provider), [1, 1, 2]);
    assert.deepEqual(quarantined, []);
    assert.deepEqual([...new Set(interruptions.summary().recent.map(x => x.reason))], ['disk-full']);
});

test('#586: a leg that goes quiet for a reason of our own hands over to the standby without blaming its provider', async () => {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    try {
        for (const own of [true, false]) {
            quarantined.length = 0;
            const s = fakeSession();
            write(s, 0, 3);
            const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
            clearInterval(r.timer);
            await silently(() => r.tick());
            const backup = fakeSession({ providerId: 2, standby: true, owner: `standby:${r.id}` });
            write(backup, 0, 2);
            r.standby = r.addLeg(backup, B); r.standby.tail = [{ seq: 0 }, { seq: 1 }]; r.standby.lastSegAt = Date.now();
            s.ownFault = () => own;
            r.lastProgressAt = Date.now() - 60 * 1000;
            await silently(() => r.tick());
            assert.equal(r.active.session, backup);
            assert.equal(quarantined.length, own ? 0 : 1, `own: ${own}`);
            await silently(() => r.close('next'));
        }
    } finally { replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free); }
});

test('#586: with no other provider the same one is still started again', async () => {
    replaceExport(routing, 'plan', async () => ({ candidates: [A], primaryKey: 'k', channelName: 'Fox Footy' }));
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    for (let i = 0; i < 5; i++) await loseLeg(r);
    assert.deepEqual(started.map(x => x.provider), [1, 1, 1, 1, 1]);
    assert.equal(r.closed, false);
});

test('#586: losses far apart, or of a leg that had played for a while, stay on the first provider', async () => {
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    for (let i = 0; i < 4; i++) { r.active.startedAt = Date.now() - 61 * 1000; await loseLeg(r); }
    for (let i = 0; i < 4; i++) { r.ownLosses = r.ownLosses.map(l => ({ ...l, at: l.at - 5 * 60 * 1000 })); await loseLeg(r); }
    assert.deepEqual([...new Set(started.map(x => x.provider))], [1]);
});

test('#586: the interruption says a slow reader or a full disk ended the leg', async () => {
    const s = fakeSession();
    write(s, 0, 1);
    const r = await silently(() => relay.adopt(s, ctx()));
    await loseLeg(r); // leg 0's row is the resolve route's
    await loseLeg(r, { feedLost: { reason: 'slow-consumer', providerReason: false } });
    await loseLeg(r, { diskFull: true });
    await loseLeg(r);
    assert.deepEqual(interruptions.summary().recent.map(x => x.reason).sort(), ['disk-full', 'lost', 'too-slow']);
    assert.equal(interruptions.reasonOf('exit', { feedLost: { reason: 'slow-consumer' } }), 'too-slow', 'as leg 0\'s row reads');
});

test('#593: a standby that was lost a moment ago is not switched to', async () => {
    const samePool = coordinator.samePool, free = coordinator.hasFreeConnection;
    replaceExport(coordinator, 'samePool', (a, b) => a === b);
    replaceExport(coordinator, 'hasFreeConnection', () => true);
    try {
        const s = fakeSession();
        write(s, 0, 3);
        const r = await silently(() => relay.adopt(s, ctx({ settings: withStandby })));
        clearInterval(r.timer);
        const backup = fakeSession({ providerId: 2, standby: true, owner: `standby:${r.id}` });
        write(backup, 0, 2);
        r.standby = r.addLeg(backup, B); r.standby.tail = [{ seq: 1 }, { seq: 2 }]; r.standby.lastSegAt = Date.now();
        assert.equal(r.standbyReady(), true);
        backup.emit('lost', { how: 'exit', providerReason: false });
        assert.equal(r.standbyReady(), false);
        s.emit('lost', { how: 'stall', providerReason: true });
        await silently(() => r.tick());
        assert.equal(r.closed, false);
        assert.notEqual(r.active.session, backup, 'the viewer gets a stream that is running');
    } finally { replaceExport(coordinator, 'samePool', samePool); replaceExport(coordinator, 'hasFreeConnection', free); }
});
