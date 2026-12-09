/**
 * #197 (D-41 points 5 and 6): the sports followed by individuals, from ESPN, as the score collector's games (the shape
 * sportsScoresEspn.normalize gives). One card per event, never per match: ESPN lists a tennis tournament as its draws
 * (hundreds of matches), a golf tournament as one leaderboard, a UFC night as its bouts, and an IndyCar or NASCAR Cup
 * weekend as its race only (no practice or qualifying times). Shapes checked on 1 Nov 2026.
 *
 *   Grand Slams      ATP's feed, the events it marks `major` (every draw, men's and women's, is in it)
 *   ATP Tour, WTA Tour  their feeds without the majors (WTA's feed repeats each major: never taken from it)
 *   Majors           PGA Tour's feed, the four men's majors by name; PGA Tour the rest of it
 *   DP World Tour, LIV, LPGA  their feeds (the women's majors stay under LPGA)
 *   UFC              by date, one card per night from the first bout to the last bout's start plus FIGHT_TAIL
 *   IndyCar, NASCAR  by date, one card per race, RACE_LENGTH long
 *
 * A card's `players` are the names in its draw, field, card or entry list, what a followed player, fighter or driver is
 * found by (sportsDashboard.followMatchesFor); they never reach a client. Tennis and golf ask for this week's events
 * (no date): a tournament spans days, and its feed is large (a Grand Slam's is ~1.9 MB), so MAX_BYTES is its own.
 */
const LEAGUES = {
    'Grand Slams': { path: 'tennis/atp', kind: 'tennis', major: true },
    'ATP Tour': { path: 'tennis/atp', kind: 'tennis', major: false },
    'WTA Tour': { path: 'tennis/wta', kind: 'tennis', major: false },
    Majors: { path: 'golf/pga', kind: 'golf', major: true },
    'PGA Tour': { path: 'golf/pga', kind: 'golf', major: false },
    'DP World Tour': { path: 'golf/eur', kind: 'golf' },
    LIV: { path: 'golf/liv', kind: 'golf' },
    LPGA: { path: 'golf/lpga', kind: 'golf' },
    UFC: { path: 'mma/ufc', kind: 'fight', dated: true },
    IndyCar: { path: 'racing/irl', kind: 'race', dated: true },
    NASCAR: { path: 'racing/nascar-premier', kind: 'race', dated: true }
};
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_PLAYERS = 800;
const H = 3600000;
const FIGHT_TAIL = 4 * H;
const RACE_LENGTH = 4 * H;
// ESPN's golf endDate is the start (US Eastern midnight) of the last round's day.
const LAST_ROUND_DAY = 24 * H;
const GOLF_MAJOR = /^(?:Masters Tournament|PGA Championship|U\.S\. Open|The Open(?: Championship)?)$/i;

const has = (league) => Object.hasOwn(LEAGUES, league);
const text = (v, max = 160) => typeof v === 'string' ? v.trim().slice(0, max) : '';
const id = (v) => /^[A-Za-z0-9_-]{1,80}$/.test(String(v ?? '')) ? String(v) : null;
const time = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };

const { personKey } = require('./textFold'); // accents, case, punctuation and the Nordic letters ignored

const { espnState } = require('./espnState');
/** #272 (0548): a match, bout, round or event in C-O/C-V's words: espnState's own, a pause in a match is play (no break of its own). */
function stateOf(status) {
    const { state } = espnState(status);
    return state === 'break' ? 'live' : state;
}

/** The names of one competitor: a player, or a doubles pair's two. */
function namesOf(competitor) {
    const pair = competitor?.roster?.athletes;
    return (Array.isArray(pair) ? pair : [competitor?.athlete]).map(a => text(a?.displayName, 80)).filter(n => n && n !== 'TBD');
}
// A tournament's own status can't be trusted (the Paris Masters said "Final" on its second day): its matches say. Play
// on: live; matches still to come after some were played: a break between them; none to come: finished.
function tennisState(matches) {
    const states = matches.map(c => stateOf(c?.status));
    if (states.includes('live')) return ['live'];
    if (states.includes('scheduled')) return states.includes('finished') ? ['break', 'Between matches'] : ['scheduled'];
    return states.length && states.every(s => ['finished', 'cancelled'].includes(s)) ? ['finished'] : ['unknown'];
}
// A golf round's status says "Play Complete" each evening: the event's says whether the tournament goes on.
function golfState(event, round) {
    const state = stateOf(event?.status || round?.status), played = stateOf(round?.status);
    if (state === 'live' && played === 'finished') {
        const n = round?.status?.period;
        return ['break', Number.isInteger(n) && n > 0 ? `Round ${n} complete` : 'Between rounds'];
    }
    return [state];
}
const snapshot = ([state, breakLabel], progress = {}) => ({ state, ...(breakLabel ? { breakLabel } : {}), progress, scores: null, situation: null });
function playersOf(competitions) {
    const out = new Set();
    for (const c of competitions) for (const x of Array.isArray(c?.competitors) ? c.competitors : []) {
        for (const n of namesOf(x)) if (out.size < MAX_PLAYERS) out.add(n);
    }
    return [...out].sort((a, b) => a.localeCompare(b)); // by name: a leaderboard's or a result's order is never kept
}
/**
 * #377 (Codex round 1 on 0997): while results are withheld (a score delay, spoilers hidden) a tennis name is shown, or a
 * follow matched by it, only when it was known before any result of the event. The one rule, for the events page
 * (sportPageEvents) and the front page's follows (sportsDashboard, through a card's `safePlayers`):
 *  - a round is an opening round by ESPN's round id (1 the main draw's first, 11 qualifying's first); by its name only
 *    when there is no id ("Round 1", "1st Round", "First Round", "Qualifying 1st Round", "Round Robin"); an id and a
 *    name that disagree (an opening id with a later round's name, or the reverse) are not an opening round (fail closed);
 *  - every slot of qualifying's opening round is known before (its entrants);
 *  - (0999, Codex round 2 on 0998, H2; 1000, fix validation) a main-draw opening slot is known before only with
 *    affirmative evidence of a direct entry. Qualifying evidence: a round with a qualifying id (11-15) OR a qualifying
 *    name (either, even when they disagree), or a Q / LL marker (an entry, seed or name "(Q)"/"(LL)"); the draw's
 *    qualifying players are remembered across reads (`draws`, memory, bounded), so a qualifying final that drops out of
 *    a later read still counts, and so is whether its qualifying has begun (any qualifying match ever read live or
 *    over: a finished one may drop out of the feed). Direct-entry evidence: ESPN's seed (qualifiers are never seeded),
 *    an entry of DA / WC / SE / PR, or the player in a Round 1 slot of a read in which the draw's qualifying was listed
 *    and had never been read begun (nobody had qualified yet), remembered likewise. A slot is shown only when it is not
 *    marked, its player is in no qualifying evidence, and it has direct-entry evidence. ESPN's data gives no reliable
 *    proof that a draw has no qualifying, so without that evidence an unmarked Round 1 name is withheld (fail closed:
 *    after a restart a withheld draw loses its unseeded Round 1 names until one of those proofs is read);
 *  - every later round's slots are not.
 */
const OPENING_NAME = /^(?:qualifying\s+)?(?:round\s+1|1st\s+round|first\s+round)$|^round[\s-]+robin$/i;
const LATER_NAME = /^(?:qualifying\s+)?(?:round\s+(?:[2-9]|\d{2,})|(?:2nd|3rd|\d+th)\s+round|(?:second|third|fourth)\s+round|round\s+of\s+\d+|quarter-?finals?|semi-?finals?|finals?)$/i;
const QUALIFYING_IDS = new Set([11, 12, 13, 14, 15]);
/** ESPN round `{ id, displayName }` -> { opening, qualifying } (opening false when the id and the name disagree). */
function roundClass(round) {
    const n = Number(round?.id), name = text(round?.displayName, 60);
    const idKnown = round?.id !== undefined && round?.id !== null && round?.id !== '' && Number.isInteger(n) && n > 0;
    const idOpen = idKnown ? n === 1 || n === 11 : null;
    const nameOpen = OPENING_NAME.test(name) ? true : LATER_NAME.test(name) ? false : null;
    const idQual = idKnown ? QUALIFYING_IDS.has(n) : null, nameQual = name ? /qualif/i.test(name) : null;
    const conflict = (idOpen !== null && nameOpen !== null && idOpen !== nameOpen)
        || (idQual !== null && nameQual !== null && idQual !== nameQual);
    // 0999 (H2): either a qualifying id or a qualifying name is qualifying evidence
    const qualifying = idQual === true || nameQual === true;
    return { opening: !conflict && (idOpen ?? nameOpen ?? false), qualifying };
}
const ENTRY_MARK = /^\(?(?:q|ll|qualifier|lucky[\s-]*loser)\)?$/i;
function marked(x) {
    const fields = [x?.entry, x?.entryStatus, x?.seed, x?.athlete?.entry, x?.curatedRank?.entry,
        x?.qualifier === true ? 'Q' : null, x?.luckyLoser === true ? 'LL' : null];
    if (fields.some(v => typeof v === 'string' && ENTRY_MARK.test(v.trim()))) return true;
    const names = [x?.athlete?.displayName, x?.roster?.displayName, ...(Array.isArray(x?.roster?.athletes) ? x.roster.athletes.map(a => a?.displayName) : [])];
    return names.some(v => typeof v === 'string' && /\((?:q|ll)\)\s*$/i.test(v.trim()));
}
// a competitor's identities: ESPN's id (never a TBD's negative one) and each name
const slotKeys = (x) => [...(x?.id !== undefined && x?.id !== null && !String(x.id).startsWith('-') ? [`id:${x.id}`] : []),
    ...namesOf(x).map(n => `name:${personKey(n)}`)];
const DIRECT_ENTRY = /^\(?(?:da|wc|se|pr|direct(?:\s+acceptance)?|wild\s*card|special\s+exempt|protected\s+ranking)\)?$/i;
const directMarked = (x) => Number.isInteger(x?.curatedRank?.current)
    || [x?.entry, x?.entryStatus, x?.athlete?.entry].some(v => typeof v === 'string' && DIRECT_ENTRY.test(v.trim()));
// 0999 (H2): each draw's evidence across reads, `${event id}|${draw}` -> { qualifying: bool, qual: Set, direct: Set }
// (slotKeys), at most MAX_DRAWS draws (the oldest forgotten first) and MAX_PLAYERS keys a set.
const MAX_DRAWS = 64;
const draws = new Map();
function drawOf(key) {
    let d = draws.get(key);
    if (d) { draws.delete(key); draws.set(key, d); return d; }
    d = { qualifying: false, begun: false, qual: new Set(), direct: new Set() };
    draws.set(key, d);
    while (draws.size > MAX_DRAWS) draws.delete(draws.keys().next().value);
    return d;
}
const addAll = (set, keys) => { for (const k of keys) if (set.size < MAX_PLAYERS * 2) set.add(k); };
const competitorsOf = (c) => (Array.isArray(c?.competitors) ? c.competitors : []);
/** #377: each competition of a tennis event (by object) -> one boolean per competitor in ESPN's array: known before. */
function knownBefore(event) {
    const out = new Map();
    for (const g of Array.isArray(event?.groupings) ? event.groupings : []) {
        const comps = (Array.isArray(g?.competitions) ? g.competitions : []).filter(c => c && typeof c === 'object');
        const classes = new Map(comps.map(c => [c, roundClass(c.round)]));
        const memory = drawOf(`${String(event?.id ?? '')}|${text(g?.grouping?.displayName, 80)}`);
        const qual = comps.filter(c => classes.get(c).qualifying);
        const flagged = comps.flatMap(competitorsOf).filter(marked);
        if (qual.length || flagged.length) memory.qualifying = true;
        addAll(memory.qual, [...qual.flatMap(competitorsOf), ...flagged].flatMap(slotKeys));
        const mainOpening = comps.filter(c => classes.get(c).opening && !classes.get(c).qualifying);
        // 1000: qualifying begun, ever (a match read live or over, or a Q / LL marker: someone has qualified)
        if (flagged.length || qual.some(c => stateOf(c.status) !== 'scheduled')) memory.begun = true;
        // the draw's qualifying listed and never read begun: nobody has qualified, so every named Round 1 player is direct
        if (qual.length && !memory.begun) {
            addAll(memory.direct, mainOpening.flatMap(competitorsOf).filter(x => !slotKeys(x).some(k => memory.qual.has(k))).flatMap(slotKeys));
        }
        const direct = (x) => directMarked(x) || slotKeys(x).some(k => memory.direct.has(k));
        for (const c of comps) {
            const { opening, qualifying } = classes.get(c);
            out.set(c, competitorsOf(c).map(x => opening && (qualifying
                || (!marked(x) && !slotKeys(x).some(k => memory.qual.has(k)) && direct(x)))));
        }
    }
    return out;
}
/** Tests (sportPageEvents.reset): forget every draw's evidence. */
function forgetDraws() { draws.clear(); }
/** #377: a tennis event's names known before any result (knownBefore), sorted as `players`. */
function safePlayersOf(event) {
    const out = new Set();
    for (const [c, keep] of knownBefore(event)) c.competitors.forEach((x, i) => { if (keep[i]) for (const n of namesOf(x)) if (out.size < MAX_PLAYERS) out.add(n); });
    return [...out].sort((a, b) => a.localeCompare(b));
}
function place(venue) {
    const name = text(venue?.fullName || venue?.displayName);
    if (!name) return null;
    const [city, country] = name.includes(',') && !venue?.address ? name.split(',').map(s => s.trim()) : [text(venue?.address?.city), text(venue?.address?.country)];
    return { name, city: city || '', country: country || '' };
}
const card = (fields) => ({ end: null, format: null, session: null, circuit: null, competitors: [], ...fields });

/** The collector's games for `league` from one answer of its ESPN feed (`source` its path). */
function normalize(json, league, source) {
    const spec = LEAGUES[league];
    if (!spec || source !== spec.path || !Array.isArray(json?.events)) return [];
    const out = [];
    for (const e of json.events.slice(0, 200)) {
        const eventId = id(e?.id), title = text(e?.name);
        if (!eventId || !title) continue;
        const base = { id: `espn:${source}:${eventId}`, league, title };
        if (spec.kind === 'tennis') {
            if ((e.major === true) !== spec.major) continue;
            const start = time(e.date), end = time(e.endDate);
            if (start === null) continue;
            const matches = (Array.isArray(e.groupings) ? e.groupings : []).flatMap(g => Array.isArray(g?.competitions) ? g.competitions : []);
            // #377: `safePlayers` (internal, as `players`): the names a follow may match while results are withheld
            out.push(card({ ...base, start, end, circuit: place(e.venue), players: playersOf(matches), safePlayers: safePlayersOf(e), snapshot: snapshot(tennisState(matches)) }));
        } else if (spec.kind === 'golf') {
            if (spec.major !== undefined && GOLF_MAJOR.test(title) !== spec.major) continue;
            const c = Array.isArray(e.competitions) ? e.competitions[0] : null;
            const start = time(c?.date || e.date), last = time(c?.endDate || e.endDate);
            if (start === null) continue;
            const round = Number.isInteger(c?.status?.period) && c.status.period > 0 ? c.status.period : undefined;
            out.push(card({ ...base, start, end: last === null ? null : last + LAST_ROUND_DAY, circuit: place(c?.venue), players: playersOf([c]),
                snapshot: snapshot(golfState(e, c), round ? { period: round } : {}) }));
        } else if (spec.kind === 'fight') {
            const bouts = (Array.isArray(e.competitions) ? e.competitions : []).filter(c => time(c?.date) !== null);
            const starts = bouts.map(c => time(c.date));
            const start = starts.length ? Math.min(...starts) : time(e.date);
            if (start === null) continue;
            const venue = Array.isArray(e.venues) ? e.venues[0] : bouts[0]?.venue;
            out.push(card({ ...base, start, end: (starts.length ? Math.max(...starts) : start) + FIGHT_TAIL, circuit: place(venue),
                players: playersOf(bouts), snapshot: snapshot([stateOf(e.status)]) }));
        } else {
            const c = Array.isArray(e.competitions) ? e.competitions[0] : null;
            const start = time(c?.date || e.date);
            if (start === null) continue;
            out.push(card({ ...base, start, end: start + RACE_LENGTH, session: 'Race', circuit: place(e.circuit || c?.venue), players: playersOf([c]),
                snapshot: snapshot([stateOf(c?.status || e.status)]) }));
        }
    }
    return out;
}

// 0428 (C-V): the events page (sportPageEvents.js) reads the same events with the same helpers, so its ids, dates and
// states are the cards'.
module.exports = { LEAGUES, MAX_BYTES, has, normalize, personKey, stateOf, place, text, time, roundClass, knownBefore, safePlayersOf, forgetDraws };
