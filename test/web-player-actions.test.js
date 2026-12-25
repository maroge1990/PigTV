const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeLivePlayer } = require('./helpers/livePlayer');
const { FakeEvent } = require('./helpers/fakeDom');
const { webSource } = require('./helpers/webSource');

// #321 (2): the web player's actions, since 23 Dec 2026 the buttons of its card (docs/DESIGN.md, the player): Favourite toggles through the channel list, Record schedules the programme
// on air now through the Guide's schedule call, Last channel jumps back (button and the L / Backspace key, Live TV
// only), and audio tracks are offered only when the stream has more than one.
// The real VideoPlayer script, built by its constructor over the fake DOM (helpers/livePlayer).

const SEVEN = { id: '7', sourceId: 1, stableId: 's7', name: 'Seven News', tvgLogo: 'https://logos.example/7.png' };
const NINE = { id: '9', sourceId: 1, name: 'Nine' };

function actionsDom(document, { controls, el }) {
    const card = el('div', { id: 'player-card', className: 'pl-card', parent: controls });
    el('div', { id: 'player-what', parent: card });
    const button = (id, cls = 'pl-cell') => el('button', { id, className: cls, parent: card });
    const fav = button('btn-favourite');
    el('svg', { className: 'icon icon-fav-off', parent: fav });
    el('svg', { className: 'icon icon-fav-on hidden', parent: fav });
    button('btn-record');
    button('btn-audio');
    button('btn-last-channel', 'pl-cell hidden');
    const panel = el('div', { id: 'player-list-audio', className: 'pl-list hidden', parent: card });
    panel.style.setProperty = () => {}; // where it opens needs real layout
    const wrapper = el('div', { id: 'player-audio-wrapper', className: 'hidden', parent: panel });
    el('div', { id: 'player-audio-list', parent: wrapper });
    el('div', { id: 'player-captions-list', parent: panel });
}

async function harness({ page = 'live', favourites = [], programme, schedule, resolve } = {}) {
    const h = makeLivePlayer({ page, extraDom: actionsDom, resolve });
    require('node:vm').runInContext(webSource('js/components/ChannelList.js'), h.context); // the card draws a channel's tile
    const favs = new Set(favourites);
    const flags = { failFavourite: false };
    const toggles = [];
    const selected = [];
    const scheduled = [];
    h.context.app.channelList = {
        isFavorite: (sourceId, id) => favs.has(`${sourceId}:${id}`),
        toggleFavorite: async (sourceId, id) => { toggles.push(`${sourceId}:${id}`); if (!flags.failFavourite) { const k = `${sourceId}:${id}`; favs.has(k) ? favs.delete(k) : favs.add(k); } },
        findChannel: (sourceId, id) => [SEVEN, NINE].find(c => c.id === String(id)),
        selectChannel: (d) => { selected.push(d); h.player.play([SEVEN, NINE].find(c => c.id === d.channelId), null); }
    };
    h.context.app.epgGuide = { getProgrammesFor: () => (programme === undefined ? [] : [].concat(programme)) };
    h.context.API.recordings = { schedule: async (body) => { scheduled.push(body); if (schedule) return schedule(body); return { id: 1 }; } };
    await h.ready();
    const $ = (id) => h.document.getElementById(id);
    const notice = () => h.container.querySelector('.player-notice');
    const key = (k) => { const e = new FakeEvent('keydown', { key: k, target: { closest: () => null } }); h.document.listeners.keydown.forEach(fn => fn(e)); return e; };
    return { ...h, flags, favs, toggles, selected, scheduled, $, notice, key };
}

test('the card carries its buttons in the approved order, each with its name under it', () => {
    const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    const cells = html.slice(html.indexOf('<div class="pl-cells">'), html.indexOf('<div class="pl-line">'));
    const found = [...cells.matchAll(/<button type="button" class="pl-cell[^"]*" id="([^"]+)"[\s\S]*?<span class="pl-label">([^<]+)<\/span>/g)].map(m => [m[1], m[2]]);
    assert.deepEqual(found, [['btn-audio', 'Audio &amp; subtitles'], ['btn-favourite', 'Favourite'], ['btn-record', 'Record'], ['btn-last-channel', 'Last channel'],
        ['btn-games', 'Live games'], ['btn-quality', 'Quality'], ['btn-channels', 'Channels']]);
    assert.match(cells, /class="pl-cell hidden" id="btn-last-channel"/, 'Last channel starts hidden');
});

test('Favourite toggles the playing channel through the channel list, and says so', async () => {
    const h = await harness();
    await h.player.play(SEVEN, null);
    const fav = h.$('btn-favourite');
    assert.equal(fav.getAttribute('aria-pressed'), 'false');
    assert.equal(fav.getAttribute('aria-label'), 'Favourite');
    fav.click();
    await h.clock.flush();
    assert.deepEqual(h.toggles, ['1:7']);
    assert.equal(fav.getAttribute('aria-pressed'), 'true');
    assert.equal(fav.getAttribute('aria-label'), 'Unfavourite');
    assert.equal(fav.querySelector('.icon-fav-on').classList.contains('hidden'), false);
    assert.equal(h.notice().textContent, 'Added to favourites');
    assert.equal(h.notice().getAttribute('role'), 'status');
    fav.click();
    await h.clock.flush();
    assert.equal(h.notice().textContent, 'Removed from favourites');
    assert.equal(fav.getAttribute('aria-pressed'), 'false');
    h.flags.failFavourite = true;
    fav.click();
    await h.clock.flush();
    assert.equal(h.notice().textContent, 'Could not update favourites.');
    await h.clock.advance(9000);
    assert.equal(h.notice().classList.contains('hidden'), true, 'the notice goes by itself');
});

test('the Favourite button shows the channel\'s state when it starts playing', async () => {
    const h = await harness({ favourites: ['1:9'] });
    await h.player.play(SEVEN, null);
    assert.equal(h.$('btn-favourite').getAttribute('aria-pressed'), 'false');
    await h.player.play(NINE, null);
    assert.equal(h.$('btn-favourite').getAttribute('aria-pressed'), 'true');
});

test('Record schedules the programme on air now with the Guide\'s call (default buffers), and says nothing', async () => {
    const now = Date.now();
    const footy = { title: 'Footy', description: 'Round 1', startMs: now - 600000, stopMs: now + 3000000 };
    const h = await harness({ programme: footy });
    await h.player.play(SEVEN, null);
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 1);
    assert.deepEqual({ ...h.scheduled[0] }, {
        sourceId: 1, channelItemId: '7', stableId: 's7', channelName: 'Seven News', channelLogo: 'https://logos.example/7.png',
        title: 'Footy', description: 'Round 1', programStart: footy.startMs, programEnd: footy.stopMs
    });
    assert.equal(h.notice()?.textContent || '', '', '#682: a plain success says nothing');
});

test('Record says a clash at once, an error in the server\'s words, and that there is nothing to record with no guide', async () => {
    const now = Date.now();
    const footy = { title: 'Footy', startMs: now - 1000, stopMs: now + 1000000 };
    let h = await harness({ programme: footy, schedule: () => ({ id: 2, conflictsWith: [{ id: 1 }] }) });
    await h.player.play(SEVEN, null);
    h.$('btn-record').click();
    await h.clock.flush();
    assert.match(h.notice().textContent, /^Recording scheduled: Footy\. It clashes with 1 other recording \(see Recordings\)/);

    h = await harness({ programme: footy, schedule: () => { throw Object.assign(new Error('The recordings folder is full.'), { status: 400 }); } });
    await h.player.play(SEVEN, null);
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.notice().textContent, 'Could not schedule the recording. The recordings folder is full.', 'the server\'s own sentence, as the Guide shows it');
    assert.ok(h.notice().classList.contains('player-notice-error'));

    h = await harness();
    await h.player.play(SEVEN, null);
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 0);
    assert.equal(h.notice().textContent, 'No programme information to record.');
});

test('Last channel: hidden until there is one, then jumps back (button, L or Backspace on Live TV), and the two swap', async () => {
    const h = await harness();
    const last = h.$('btn-last-channel');
    await h.player.play(SEVEN, null);
    assert.equal(last.classList.contains('hidden'), true, 'nothing to go back to');
    assert.equal(h.key('l').defaultPrevented, false, 'the key does nothing then');
    await h.player.play(NINE, null);
    assert.equal(last.classList.contains('hidden'), false);
    assert.equal(last.getAttribute('aria-label'), 'Last channel: Seven News');
    last.click();
    await h.clock.flush();
    assert.deepEqual({ ...h.selected[0] }, { channelId: '7', sourceId: 1, stableId: 's7' }, 'selected in the list, so the list and the player agree');
    assert.equal(h.player.currentChannel, SEVEN);
    assert.equal(last.getAttribute('aria-label'), 'Last channel: Nine', 'and the two swap');
    assert.equal(h.key('l').defaultPrevented, true);
    await h.clock.flush();
    assert.equal(h.player.currentChannel, NINE);
    h.key('Backspace');
    await h.clock.flush();
    assert.equal(h.player.currentChannel, SEVEN);
});

test('a reconnect or Try again is not a channel change: Last channel stays the one before', async () => {
    const h = await harness();
    await h.player.play(SEVEN, null);
    await h.player.play(NINE, null);
    await h.plays(1);
    h.fire('ended');
    await h.clock.advance(0);
    assert.equal(h.player.previousChannel(), SEVEN);
});

test('Ctrl/Cmd/Alt+L stay the browser\'s (the address bar): only a bare L is Last channel', async () => {
    const h = await harness();
    await h.player.play(SEVEN, null);
    await h.player.play(NINE, null);
    for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
        const e = new FakeEvent('keydown', { key: 'l', [mod]: true, target: { closest: () => null } });
        h.document.listeners.keydown.forEach(fn => fn(e));
        assert.equal(e.defaultPrevented, false, mod);
    }
    await h.clock.flush();
    assert.equal(h.player.currentChannel, NINE);
});

test('on another page the L key does nothing', async () => {
    const h = await harness({ page: 'guide' });
    await h.player.play(SEVEN, null);
    await h.player.play(NINE, null);
    assert.equal(h.key('l').defaultPrevented, false);
    assert.equal(h.player.currentChannel, NINE);
});

test('Audio & subtitles: no audio choice with one track; with two, the list marks the playing one and switches', async () => {
    const h = await harness();
    await h.player.play(SEVEN, null);
    const hls = h.FakeHls.instances.at(-1);
    const wrapper = h.$('player-audio-wrapper');
    hls.audioTracks = [{ name: 'English' }];
    hls.audioTrack = 0;
    hls.emit('audioTracks');
    assert.equal(wrapper.classList.contains('hidden'), true, 'one track: no choice');
    hls.audioTracks = [{ name: 'English' }, { name: '', lang: 'fr' }];
    hls.emit('audioTracks');
    assert.equal(wrapper.classList.contains('hidden'), false);
    h.$('btn-audio').click();
    assert.equal(h.$('player-list-audio').classList.contains('hidden'), false);
    assert.equal(h.$('btn-audio').getAttribute('aria-expanded'), 'true');
    const options = h.$('player-audio-list').querySelectorAll('button');
    assert.deepEqual(options.map(o => o.textContent), ['English', 'fr']);
    assert.deepEqual(options.map(o => o.getAttribute('aria-pressed')), ['true', 'false']);
    options[1].click();
    assert.equal(hls.audioTrack, 1);
    assert.equal(h.$('player-list-audio').classList.contains('hidden'), true, 'the list closes');
    h.$('btn-audio').click();
    assert.deepEqual(h.$('player-audio-list').querySelectorAll('button').map(o => o.getAttribute('aria-pressed')), ['false', 'true']);
});

test('Codex r8 fix: after a reorder, Try again resolved by identity at the new position: Record this names that position', async () => {
    const now = Date.now();
    const footy = { title: 'Footy', startMs: now - 600000, stopMs: now + 3000000 };
    let position = '7';
    const h = await harness({ programme: footy, resolve: (n, body) => ({ status: 200, body: { strategy: 'transcode', container: 'hls', videoMode: 'copy',
        url: `/api/transcode/s${n}/master.m3u8`, sessionId: `s${n}`, ...(body.stableId ? { channelId: position } : {}) } }) });
    await h.player.play({ ...SEVEN, stableId: 's7' }, null);
    position = '8'; // the provider reorders: Seven is at 8 now, and another channel took 7
    h.player.retry();
    await h.clock.flush();
    assert.equal(h.player.currentChannel.id, '8', 'the player follows the server');
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 1);
    assert.equal(h.scheduled[0].channelItemId, '8', 'never the channel now at 7');
});

/** Codex r8 fix: the real Guide, loaded through its own loader from these library rows, beside the player. */
async function withGuide(h, channels) {
    const vm = require('node:vm');
    vm.runInContext(webSource('js/components/EpgGuide.js'), h.context);
    h.context.API.library = { ...(h.context.API.library || {}), categories: async () => [], favourites: async () => [],
        guide: async () => ({ channels, nextCursor: null }) };
    const guide = Object.create(vm.runInContext('EpgGuide', h.context).prototype);
    Object.assign(guide, { timeOffset: 0, rows: [], favorites: new Set() });
    await guide.fetchEpgData();
    h.context.app.epgGuide = guide;
    return guide;
}
const gRow = (sourceId, id, stableId, name, tvgId, programmes) => ({ sourceId, id, stableId, name, tvgId, category: 'x', number: null, programmes });
const prog = (title, endIn) => [{ title, description: '', startTime: Date.now() - 600000, endTime: Date.now() + endIn }];

test('Codex r8 fix: Record this after a reorder and Try again takes the programme of the channel\'s identity, not a stale guide\'s row at its new position', async () => {
    let position = '7';
    const h = await harness({ resolve: (n, body) => ({ status: 200, body: { strategy: 'transcode', container: 'hls', videoMode: 'copy',
        url: `/api/transcode/s${n}/master.m3u8`, sessionId: `s${n}`, ...(body.stableId ? { channelId: position } : {}) } }) });
    // the guide loaded BEFORE the reorder: Football (sF) at 7, News (sN) at 8
    await withGuide(h, [gRow(1, '7', 'sF', 'Sport', 'sport.tv', prog('Football', 5400000)), gRow(1, '8', 'sN', 'News', 'news.tv', prog('News', 1200000))]);
    await h.player.play({ sourceId: 1, id: '7', stableId: 'sF', name: 'Sport', tvgId: 'sport.tv' }, null);
    position = '8'; // the reorder: Football is at 8 now; the guide still says 8 is News
    h.player.retry();
    await h.clock.flush();
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 1);
    assert.equal(h.scheduled[0].channelItemId, '8', 'the resolved position');
    assert.equal(h.scheduled[0].title, 'Football');
    assert.ok(h.scheduled[0].programEnd > Date.now() + 5000000, 'Football\'s end, not News\'s (which would cut it short)');
});

test('Codex r8 fix: a channel with an identity takes guide data only from its own rows (absent row, recycled position, same name elsewhere)', async () => {
    const football = { sourceId: 1, id: '8', stableId: 'sF', name: 'Sport', tvgId: 'sport.tv' };
    const cases = [
        ['its row absent, News at its position', [gRow(1, '8', 'sN', 'News', 'news.tv', prog('News', 1200000))]],
        ['a recycled position whose row has no identity', [gRow(1, '8', null, 'Sport', 'sport.tv', prog('News', 1200000))]],
        ['a same-name channel from another source', [gRow(2, '3', 'sX', 'Sport', 'sport.tv', prog('Other Sport', 1200000))]]
    ];
    for (const [label, rows] of cases) {
        const h = await harness();
        await withGuide(h, rows);
        await h.player.play({ ...football }, null);
        h.$('btn-record').click();
        await h.clock.flush();
        assert.equal(h.scheduled.length, 0, label);
        assert.equal(h.notice().textContent, 'No programme information to record.', label);
    }
    // a miss with the channel's own now: that is recorded
    const h = await harness();
    await withGuide(h, [gRow(1, '8', 'sN', 'News', 'news.tv', prog('News', 1200000))]);
    await h.player.play({ ...football, now: { title: 'Football', description: '', startTime: Date.now() - 1000, endTime: Date.now() + 5400000 } }, null);
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled[0].title, 'Football');
});

test('Codex r8 fix: a cross-listed channel (two rows, different tvg-ids, one empty): Football still schedules', async () => {
    const h = await harness();
    // the row with programmes first, the empty one at the playing position last (a last-row index would keep the empty one)
    await withGuide(h, [gRow(1, '12', 'sF', 'Sport HD', 'sporthd.tv', prog('Football', 5400000)), gRow(1, '8', 'sF', 'Sport', 'sport.tv', [])]);
    await h.player.play({ sourceId: 1, id: '8', stableId: 'sF', name: 'Sport', tvgId: 'sport.tv' }, null);
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 1);
    assert.equal(h.scheduled[0].title, 'Football');
    assert.equal(h.scheduled[0].channelItemId, '8');
});

test('Codex r8 fix: a moved channel listed twice with the same tvg-id (one schedule) and an expired now: Record this takes that schedule', async () => {
    let position = '7';
    const h = await harness({ resolve: (n, body) => ({ status: 200, body: { strategy: 'transcode', container: 'hls', videoMode: 'copy',
        url: `/api/transcode/s${n}/master.m3u8`, sessionId: `s${n}`, ...(body.stableId ? { channelId: position } : {}) } }) });
    await withGuide(h, [gRow(1, '7', 'sF', 'Sport', 'sport.tv', prog('Football', 5400000)), gRow(1, '12', 'sF', 'Sport', 'sport.tv', prog('Football', 5400000))]);
    const expired = { title: 'Earlier', description: '', startTime: Date.now() - 7200000, endTime: Date.now() - 3600000 };
    await h.player.play({ sourceId: 1, id: '7', stableId: 'sF', name: 'Sport', tvgId: 'sport.tv', now: expired }, null);
    position = '8'; // moved: no guide row at 8
    h.player.retry();
    await h.clock.flush();
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 1, h.notice() && h.notice().textContent);
    assert.equal(h.scheduled[0].title, 'Football');
    assert.equal(h.scheduled[0].channelItemId, '8');
});

test('Codex r8 fix: duplicate rows of the identity with another tvg-id (an older EPG mapping) never override the channel\'s own now', async () => {
    let position = '7';
    const h = await harness({ resolve: (n, body) => ({ status: 200, body: { strategy: 'transcode', container: 'hls', videoMode: 'copy',
        url: `/api/transcode/s${n}/master.m3u8`, sessionId: `s${n}`, ...(body.stableId ? { channelId: position } : {}) } }) });
    await withGuide(h, [gRow(1, '7', 'sF', 'Sport', 'old.tv', prog('News', 1800000)), gRow(1, '12', 'sF', 'Sport', 'old.tv', prog('News', 1800000))]);
    const now = { title: 'Football', description: '', startTime: Date.now() - 600000, endTime: Date.now() + 5400000 };
    await h.player.play({ sourceId: 1, id: '7', stableId: 'sF', name: 'Sport', tvgId: 'sport.tv', now }, null);
    position = '8'; // moved: no guide row at 8
    h.player.retry();
    await h.clock.flush();
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 1, h.notice() && h.notice().textContent);
    assert.equal(h.scheduled[0].title, 'Football');
    assert.equal(h.scheduled[0].channelItemId, '8');
});

test('rewound into the programme before, Record is off and says why (Mark, 22 Dec 2026)', async () => {
    const now = Date.now();
    const h = await harness({ programme: [{ title: 'News', startMs: now - 3600000, stopMs: now - 20000 }, { title: 'Footy', startMs: now - 20000, stopMs: now + 3000000 }] });
    await h.player.play(SEVEN, null);
    let behind = 12; // where hls.js keeps an ordinary live picture
    h.player.hls.targetLatency = 12;
    h.player.getLiveLatency = () => behind;
    h.player.drawCard();
    assert.match(h.$('player-what').innerHTML, /class="pl-title">Footy</);
    assert.equal(h.$('btn-record').getAttribute('aria-disabled'), null);
    behind = 45;
    h.player.drawCard();
    assert.match(h.$('player-what').innerHTML, /class="pl-title">News</, 'the card says what is on the screen');
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled.length, 0);
    behind = 12;
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.scheduled[0].title, 'Footy');
});

test('#682: a Record that works after one that failed leaves no failure line behind', async () => {
    const now = Date.now();
    const footy = { title: 'Footy', startMs: now - 1000, stopMs: now + 1000000 };
    let fail = true;
    const h = await harness({ programme: footy, schedule: () => { if (fail) throw Object.assign(new Error('The recordings folder is full.'), { status: 400 }); return { id: 3 }; } });
    await h.player.play(SEVEN, null);
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.notice().classList.contains('hidden'), false);
    fail = false;
    h.$('btn-record').click();
    await h.clock.flush();
    assert.equal(h.notice().classList.contains('hidden'), true);
});
