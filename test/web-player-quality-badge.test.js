const { test } = require('node:test');
const assert = require('node:assert/strict');
const { makeLivePlayer } = require('./helpers/livePlayer');
const { webSource } = require('./helpers/webSource');

// D-67 (#265): a game's channels are chosen by quality, not by channel (S17): the server's measurement first. The badges
// over the picture (the quality, "HLS (video copied)") went on 23 Dec 2026 with the new player.
test('quality in words for the Quality list, short for its button', () => {
    const { VideoPlayer } = makeLivePlayer();
    assert.deepEqual([{ label: '4K', fps: 50 }, { label: '1080', fps: 25 }, { label: '720', fps: null }, { label: 'SD', fps: null }, { label: null, fps: null }, undefined]
        .map(q => [VideoPlayer.qualityWords(q), VideoPlayer.qualityShort(q)]).join('|'),
    '4K · 50 fps,4K|HD 1080 · 25 fps,HD|HD 720,HD|SD,SD|Quality unknown,?|Quality unknown,?');
});

test('nothing over the picture names the delivery or the decoded size', () => {
    const html = webSource('index.html');
    assert.doesNotMatch(html, /player-quality-badge|transcode-status|video copied/);
    assert.doesNotMatch(webSource('js/components/VideoPlayer.js'), /video copied|updateQualityBadge/);
});

test('the channel list keeps a library row\'s `measured`, so the channel the player is given carries it', () => {
    const vm = require('node:vm');
    const { browser, js } = require('./helpers/sportWeb');
    const b = browser({ request: async () => ({}) });
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    const ChannelList = vm.runInContext('ChannelList', b.context);
    const from = (row) => ChannelList.prototype.fromLibraryRow.call({}, row, new Map(), new Map([[2, 'xtream']]));
    const row = { id: '1002', sourceId: 2, stableId: 's1002', name: 'UK| SKY SPORTS F1 UHD/4K', category: '101', quality: 'UHD' };
    assert.deepEqual({ ...from({ ...row, measured: { label: '4K', fps: 50 } }).measured }, { label: '4K', fps: 50 });
    assert.equal(from(row).measured, null, 'never measured: none');
});
