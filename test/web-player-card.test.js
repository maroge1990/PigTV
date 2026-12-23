'use strict';
// Mark's web design (23 Dec 2026): the card at the foot of the player. A game shows both sides and the score (hidden as
// Sport hides it), Quality lists the game's feeds quality first, and rewinding stops where hls.js would jump to live.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { browser, answer, assertNoScores } = require('./helpers/sportWeb');
const { webSource } = require('./helpers/webSource');

function card({ front = answer(), gameId = 'ars', prefs = { known: true, spoilerFree: false }, channels } = {}) {
    const b = browser({ request: async () => front });
    vm.runInContext(webSource('js/components/ChannelList.js'), b.context);
    vm.runInContext(webSource('js/components/VideoPlayer.js'), b.context);
    const ChannelList = vm.runInContext('ChannelList', b.context), VideoPlayer = vm.runInContext('VideoPlayer', b.context);
    const player = Object.create(VideoPlayer.prototype), cl = Object.create(ChannelList.prototype);
    cl.container = b.document.createElement('div');
    Object.assign(cl, { channels: channels || [{ sourceId: 1, stableId: 's1', id: 'p1', name: 'Stan Sport 1' }], favoriteKeys: new Set(), favoriteRows: [], categories: [], sources: [{ id: 1 }] });
    b.context.app = { player, channelList: cl };
    if (gameId) cl.startGames({ gameId, front, prefs });
    cl.setPlaying(cl.channels[0]);
    player.currentChannel = cl.channels[0];
    return { b, cl, front, player, VideoPlayer, end: () => gameId && cl.endGames(false) };
}

test('a game on the card: both sides, the score between them and the red clock', () => {
    const { player, end } = card();
    const html = player.gameHtml(player.shownGame());
    assert.match(html, /<span class="pl-side">Arsenal<\/span>[\s\S]*47 – 31[\s\S]*<span class="pl-side">Chelsea<\/span>/);
    assert.match(html, /<span class="pl-clock live"><span class="live-dot"/);
    end();
});

test('scores hidden, or the game recording: no score anywhere on the card, "v" in its place', () => {
    const recorded = answer();
    recorded.games.find(g => g.id === 'ars').recording = { scheduleId: 9, status: 'recording', ruleId: null };
    for (const [why, options] of [['hidden', { prefs: { known: true, spoilerFree: true } }], ['settings not read yet', { prefs: { known: false } }], ['recording', { front: recorded }]]) {
        const { player, end } = card(options);
        const html = player.gameHtml(player.shownGame());
        assertNoScores(html, why);
        assert.match(html, /class="pl-score none pig-amount">v</, why);
        end();
    }
});

test('extra time and penalties say it was level: not on the card or in Live games while scores are hidden or the game records', () => {
    for (const [why, prefs, recording] of [['shown', { known: true, spoilerFree: false }], ['hidden', { known: true, spoilerFree: true }], ['recording', { known: true, spoilerFree: false }, { scheduleId: 9, status: 'recording', ruleId: null }]]) {
        const front = answer(), game = front.games.find(g => g.id === 'ars');
        Object.assign(game, { progress: { period: 5, clock: "120'" }, ...(recording ? { recording } : {}) });
        const { player, cl, end } = card({ front, prefs });
        const says = (html) => /Pens/.test(html);
        assert.equal(says(player.gameHtml(game)), why === 'shown', `the card, ${why}`);
        assert.equal(says(cl.gameItemHtml(game, { hide: prefs.spoilerFree, front, now: front.now })), why === 'shown', `the list, ${why}`);
        end();
    }
});

test('a game the feed no longer has keeps its sides, with no clock and no score', () => {
    const { player, cl, end } = card();
    const next = answer(); next.games = next.games.filter(g => g.id !== 'ars');
    cl.games.front = next;
    const html = player.gameHtml(player.shownGame());
    assert.match(html, /Arsenal[\s\S]*Chelsea/);
    assert.doesNotMatch(html, /pl-clock/);
    assertNoScores(html, 'kept');
    end();
});

test('names on the card are never markup', () => {
    const { player, end } = card({ gameId: null, channels: [{ sourceId: 1, stableId: 's1', id: 'p1', name: '<img src=x onerror=alert(1)>' }] });
    player.watchedProgramme = () => ({ title: '<script>1</script>', detail: '<i>2</i>' });
    const html = player.channelHtml();
    assert.doesNotMatch(html, /<script|<img|<i>/);
    end();
});

test('quality in words, and short for the button', () => {
    const { VideoPlayer, end } = card();
    assert.deepEqual([{ label: '4K', fps: 50 }, { label: '1080', fps: 25 }, { label: '720' }, { label: 'SD' }, null].map(q => VideoPlayer.qualityWords(q)),
        ['4K · 50 fps', 'HD 1080 · 25 fps', 'HD 720', 'SD', 'Quality unknown']);
    assert.deepEqual([{ label: '4K' }, { label: '1080' }, { label: 'SD' }, null].map(q => VideoPlayer.qualityShort(q)), ['4K', 'HD', 'SD', '?']);
    end();
});

test('an episode number in words; anything else as the guide sent it', () => {
    const { VideoPlayer, end } = card();
    assert.deepEqual(['S2 E4', 'S02E04', 'Round 1', '', null].map(t => VideoPlayer.episodeWords(t)), ['Series 2 · Episode 4', 'Series 2 · Episode 4', 'Round 1', '', '']);
    end();
});

test('±10 seconds stay between where hls.js would jump back to live and where it plays live', () => {
    const { player, end } = card();
    player.updateLiveButton = player.drawCard = () => {};
    player.video = { currentTime: 100, seekable: { length: 1, start: () => 0, end: () => 120 } };
    player.hls = { liveSyncPosition: 108, maxLatency: 40 };
    assert.deepEqual({ ...player.rewindRange() }, { from: 84, to: 108 });
    player.skip(-10);
    assert.equal(player.video.currentTime, 90);
    player.skip(-10);
    assert.equal(player.video.currentTime, 84, 'no further back');
    for (let i = 0; i < 4; i++) player.skip(10);
    assert.equal(player.video.currentTime, 108, 'no further than live');
    player.video.seekable = { length: 0 };
    assert.equal(player.rewindRange(), null, 'nothing to move in');
    player.skip(-10);
    assert.equal(player.video.currentTime, 108);
    end();
});
