'use strict';
/**
 * 1.4.0 (D3, C-Z `stage`): the stage of one ESPN game, in the words a banner shows ("Round 20", "Week 5",
 * "Semifinals - 1st Leg", "3rd Test"), or null when ESPN does not say. Read from a scoreboard or team schedule event `e`
 * and its competition `c`; `path` is the ESPN path it was read under ("australian-football/afl", "soccer/eng.fa").
 *   1. a note's headline (cups, finals: ESPN's own words for the tie);
 *   2. cricket: the match description ("3rd Test", "1st Match");
 *   3. football: the season type's name when it names a knockout stage ("Round of 16"), never a league season;
 *   4. NFL postseason: the round by its week (Wild Card, Divisional Round, Conference Championship, Super Bowl);
 *   5. a numbered week or round: "Week n" (American football), else "Round n" (AFL, NRL, rugby).
 * Plain words only: anything that is not short text (a URL, markup) is dropped.
 */
const MAX = 60;
const KNOCKOUT = /\b(final|semi|quarter|round of \d+|play-?offs?|knockout|elimination|qualif|group [a-z0-9]|leg)\b/i;
const NFL_POST = { 1: 'Wild Card', 2: 'Divisional Round', 3: 'Conference Championship', 5: 'Super Bowl' };

function clean(v) {
    if (typeof v !== 'string') return null;
    const s = v.replace(/\s+/g, ' ').trim();
    if (!s || s.length > MAX || /[<>]|:\/\/|www\./i.test(s)) return null;
    return s;
}

function stageOf(e, c, path) {
    const p = String(path || '');
    for (const n of Array.isArray(c?.notes) ? c.notes : []) {
        const h = clean(n?.headline);
        if (h) return h;
    }
    if (p.startsWith('cricket')) return clean(c?.description) || clean(e?.description);
    const type = e?.seasonType || e?.season;
    if (p.startsWith('soccer/')) {
        const name = clean(type?.name);
        return name && KNOCKOUT.test(name) && !/season/i.test(name) ? name : null;
    }
    const week = Number(e?.week?.number);
    if (!Number.isInteger(week) || week < 1 || week > 60) return null;
    const post = Number(type?.type) === 3 || /post/i.test(String(type?.slug || type?.name || ''));
    const pre = Number(type?.type) === 1 || /pre/i.test(String(type?.slug || ''));
    if (pre) return null;
    if (p.startsWith('football/')) return post ? NFL_POST[week] || null : `Week ${week}`;
    return post ? `Finals week ${week}` : `Round ${week}`;
}

/** The followed side's ground: 'home' | 'away', or null on a neutral ground or when ESPN does not say. */
function homeAwayOf(c, competitor) {
    if (c?.neutralSite === true) return null;
    const v = competitor?.homeAway;
    return v === 'home' || v === 'away' ? v : null;
}

module.exports = { stageOf, homeAwayOf, clean };
