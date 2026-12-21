'use strict';
/**
 * Codex round 2 on 1.4.3 (medium): a 'game' rule's game's start, one for every reader: the catalogue's (the newer, once
 * it holds the game: a kickoff moved later) else the team schedule's (game_start), and whether the rule is spent (36 h
 * after that start; with neither, a week on from its making; while the game is postponed (`postponed_at`, kept by
 * recordingRules.evaluate, which outlasts the catalogue's own row of the game) not by its old start). recordingRules.evaluate removes a spent rule;
 * sportsFixtures stops reading its league at the same moment. A leaf: it loads nothing (the fixtures and the recording
 * engine's parts must not reach the engine through it).
 */
const GAME_KEEP_MS = 36 * 3600 * 1000; // #234: a game rule is spent this long after its game's start

// #377: a postponed game keeps its rule for its new date, which can be months off, but not for ever: ESPN may list the
// replay as another game, or never play it
const POSTPONED_KEEP_MS = 90 * 24 * 3600 * 1000;

const gameRuleStart = (r, g) => (Number.isFinite(g?.start) ? g.start : Number.isFinite(r?.game_start) ? r.game_start : null);

function gameRuleSpent(r, g, now = Date.now()) {
    if (Number.isFinite(r?.postponed_at)) return r.postponed_at < now - POSTPONED_KEEP_MS;
    const start = gameRuleStart(r, g);
    return start !== null ? start < now - GAME_KEEP_MS : r.created_at < now - 8 * 24 * 3600 * 1000;
}

module.exports = { GAME_KEEP_MS, POSTPONED_KEEP_MS, gameRuleStart, gameRuleSpent };
