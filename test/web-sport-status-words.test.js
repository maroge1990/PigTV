'use strict';
// #326: the status words are iOS's (`SportsGame.statusLabel`): capitals ("FINAL", "CANCELLED", "STATUS UNAVAILABLE"), never
// football's "FT".
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { browser } = require('./helpers/sportWeb');

test('statusWord is iOS\'s statusLabel, capitals, no "FT"', () => {
    const { V } = browser();
    const g = (o) => ({ league: 'EPL', sport: 'Football', status: 'finished', freshness: 'fresh', ...o });
    assert.equal(V.statusWord(g()), 'FINAL');
    assert.equal(V.statusWord(g({ league: 'NBA' })), 'FINAL');
    assert.equal(V.statusWord(g({ status: 'cancelled' })), 'CANCELLED');
    assert.equal(V.statusWord(g({ status: 'postponed' })), 'POSTPONED');
    assert.equal(V.statusWord(g({ status: 'live' })), 'Live', 'S1 (round 50): live is red words, never a LIVE badge');
    assert.equal(V.statusWord(g({ status: 'live', freshness: 'stale', broadcastStatus: null })), 'STATUS UNAVAILABLE');
    assert.equal(V.capitalized('STATUS UNAVAILABLE'), 'Status Unavailable');
    assert.equal(V.capitalized('FINAL'), 'Final');
});

