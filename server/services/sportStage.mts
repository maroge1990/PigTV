/**
 * 1.4.0 (D3, C-Z `stage`): the stage of one ESPN game, in the words a banner shows ("Round 20", "Week 5",
 * "Semifinals - 1st Leg", "3rd Test"), or null when ESPN does not say. Read from a scoreboard or team schedule event `e`
 * and its competition `c`; `path` is the ESPN path it was read under ("australian-football/afl", "soccer/eng.fa").
 *   1. a note's headline (cups, finals: ESPN's own words for the tie);
 *   2. cricket: the match description ("3rd Test", "1st Match");
 *   3. football: the season type's name when it names a knockout stage ("Round of 16"), never a league season;
 *   4. NFL postseason: the round by its week (Wild Card, Divisional Round, Conference Championship, Super Bowl);
 *   5. a numbered week or round: "Week n" (American football), else "Finals week n" in the finals, else "Round n" (AFL,
 *      NRL, rugby).
 * Plain words only: anything that is not short text (a URL, markup) is dropped.
 */
type Raw = any; // an untrusted feed's JSON, checked where it is read
const MAX = 60;
// Codex round 1 on 1.4.0 (medium): whole round names too ("Semifinals", "Quarter-finals", "Finals"), so no end boundary
const KNOCKOUT = /\b(final|semi|quarter|round of \d+|play-?off|knockout|elimination|qualif|group [a-z0-9]\b|leg\b)/i;
const NFL_POST: Record<number, string> = { 1: 'Wild Card', 2: 'Divisional Round', 3: 'Conference Championship', 5: 'Super Bowl' };

function clean(v: unknown): string | null {
    if (typeof v !== 'string') return null;
    const s = v.replace(/\s+/g, ' ').trim();
    // Codex round 1 on 1.4.0 (low): no address of any form (scheme, protocol-relative, a bare domain with a path)
    // Codex fix check on 1.4.0 (low): any word.word (a domain of any suffix), not a fixed list
    // (and the next check: an IP or a host in any script): no slash, no dot between two characters
    // (fix check 3: an IPv6 literal, a full-width or ideographic dot)
    if (!s || s.length > MAX || /[<>/\[\]]|www\.|\S[.\u3002\uFF0E\uFF61]\S|::|[0-9a-f]{1,4}:[0-9a-f]{1,4}:/iu.test(s)) return null;
    return s;
}

function stageOf(e: Raw, c: Raw, path: unknown): string | null {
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
    // the NRL's finals are its season type 2, by the name "2026 FINAL NRL" or the slug "2026-final-nrl": the words count too
    const words = [e?.seasonType, e?.season, e?.boardSeason].flatMap(t => [t?.slug, t?.name]).filter(w => typeof w === 'string').join(' ');
    const post = Number(type?.type) === 3 || /post|final|play-?off/i.test(words);
    const pre = Number(type?.type) === 1 || /pre/i.test(String(type?.slug || ''));
    if (pre) return null;
    if (p.startsWith('football/')) return post ? NFL_POST[week] || null : `Week ${week}`;
    return post ? `Finals week ${week}` : `Round ${week}`;
}

/** The followed side's ground: 'home' | 'away', or null on a neutral ground or when ESPN does not say. */
function homeAwayOf(c: Raw, competitor: Raw): 'home' | 'away' | null {
    if (c?.neutralSite === true) return null;
    const v = competitor?.homeAway;
    return v === 'home' || v === 'away' ? v : null;
}

export {
    stageOf, homeAwayOf, clean
};
