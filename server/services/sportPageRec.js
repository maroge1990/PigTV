'use strict';
/**
 * #377 (round 50, C-AA): a sport page's per-account recording state and spoilers, laid over the shared (cached) page at
 * the route layer, never kept with it.
 *
 *   items    each game, session, match or event with a C-R card id gains `rec`: "unwatched" | "partial" (this login's
 *            recordings of it, matched as the front page's banners match them: sportFrontBanners.watchOf) | "will" (an
 *            upcoming schedule or a waiting game rule naming it) | null ("watched" and nothing are null)
 *   periods  each gains `rec`: the strongest of its items' (unwatched > partial > will); a period of one event (a Test
 *            day, a tennis or golf round, a UFC card part) from the event's recordings whose airing falls in the period
 *   spoiler  { hidden: true, reason: "spoilerFree" | "unwatched" | "unknown" } when the account is spoiler-free, has a
 *            finished or live item here `unwatched` or `partial`, or its recordings cannot be read. Then those items'
 *            results and scores are null (every item's when spoiler-free or unknown), and the side data (table,
 *            standings, results, series) is emptied and carries `hidden: true` (protect, below). Absent otherwise.
 *
 * A true freeze at the last fully watched point is not done here (round 50's OPEN-QUESTIONS Q1).
 */
const RANK = { unwatched: 3, partial: 2, will: 1 };
const BLOCKING = new Set(['unwatched', 'partial']);
const strongest = (list) => list.reduce((best, r) => ((RANK[r] || 0) > (RANK[best] || 0) ? r : best), null);
const DAY_MS = 24 * 3600 * 1000;

/** The sources for one account: { spoilerFree, rows, schedules, rules } (rows null when the recordings cannot be read). */
function sourcesFor(userId) {
    let spoilerFree = false;
    try { spoilerFree = require('./sportPagePrefs').follows(userId).spoilerFree === true; } catch { spoilerFree = false; }
    let rows = null, schedules = [], rules = [];
    try { rows = require('../db/recordingsDb').recordings.watchRows(userId); } catch (err) { console.warn('[Sports] page recordings unreadable, results withheld:', err.message); }
    // Codex round 7 on main (medium): schedules that cannot be read are an unknown watch state, never none
    try { schedules = require('./sportDue').readSchedules(); } catch (err) { console.warn('[Sports] page schedules unreadable, results withheld:', err.message); schedules = null; }
    try { rules = require('./recordingRules').list(); } catch { rules = []; }
    return { spoilerFree, rows, schedules, rules, catalog: require('./sportDue').catalogRow, catalogNames: require('./sportDue').catalogNames };
}

/** The context the item and period states come from. */
function contextOf({ rows, schedules = [], rules = [], catalog = null, catalogNames = null }, now) {
    const banners = require('./sportFrontBanners');
    const index = rows ? banners.watchIndex(rows) : null;
    const will = new Map(); // card id -> [program_start]
    for (const s of schedules || []) {
        const game = s?.gameId ?? s?.sport_game_id;
        // Codex round 2 on r50-mainfix (medium): never one past its effective stop (sportDue.active)
        if (!game || !['scheduled', 'waiting'].includes(s.status) || !require('./sportDue').active(s, now)) continue;
        if (!will.has(game)) will.set(game, []);
        will.get(game).push(Number.isFinite(s.program_start) ? s.program_start : null);
    }
    for (const r of rules || []) if (r?.kind === 'game' && r.enabled && r.gameId && !will.has(r.gameId)) will.set(r.gameId, [null]);
    // Codex round 7 on main: the games with a due schedule linked by game id and no recording of it (sportDue, shared
    // with the front page's banners and cards)
    const due = require('./sportDue').dueLinked(schedules, index, now);
    return { index, will, due, now, banners, schedules: schedules || [], catalog, catalogNames };
}

const HOUR_MS = 3600 * 1000;
/**
 * Codex review of round 50 (high): an item as the banners match it (sportFrontBanners.watchOf's target, as gameEvent
 * builds one): its card id, its channels and, as C-R's annotateRecordings finds it, the schedule recording it on one
 * of them (`card.recording.scheduleId`), its airing (start, end) and its sides' names, so an untagged guide recording of
 * it (no game id) counts, as on the front page's banners.
 */
function targetOf(x, ctx) {
    const it = x.item || {};
    const channels = Array.isArray(it.channels) ? it.channels : [];
    const start = Number.isFinite(it.start) ? it.start : null;
    const end = Number.isFinite(it.end) && start !== null && it.end > start ? it.end : null;
    const card = { id: x.card, channels };
    if (channels.length && start !== null && ctx.schedules.length) {
        const pseudo = { id: x.card, channels, events: [{ start, end: end ?? start + 4 * HOUR_MS }] };
        // only schedules not past their effective stop mark the card (sportDue.active), as the all-schedules check
        const live = ctx.schedules.filter(r => require('./sportDue').active(r, ctx.now));
        require('./sportFront').annotateRecordings([pseudo], live.map(r => ({ ...r, gameId: r.gameId ?? r.sport_game_id ?? null })));
        if (pseudo.recording) card.recording = pseudo.recording;
    }
    // Codex round 4: through the one target enrichment C-Z's banners and C-R's cards use (the catalogue's side names)
    return require('./sportDue').enriched({ id: x.card, card, start, end, status: x.status || null, names: x.names || [], ...(x.f1 ? { f1: x.f1 } : {}) },
        ctx.catalogNames || (() => []));
}

/** An item's state (`x`: a KINDS entry): this login's recordings of it, matched as the banners match them. */
function recOf(x, ctx) {
    if (!x?.card || !ctx.index) return null;
    const state = ctx.banners.watchOf(ctx.index, targetOf(x, ctx), ctx.now).state;
    if (BLOCKING.has(state)) return state;
    // every active schedule of a begun item, linked and due or matched to its card, each on its own (sportDue.stateOf)
    if (started(x.status)) {
        const more = require('./sportDue').stateOf(state, targetOf(x, ctx), ctx);
        if (BLOCKING.has(more)) return more;
    }
    return ctx.will.has(x.card) ? 'will' : null;
}

// the names a recording's title may call a side by (as the banners' ladders: teamAliases, nflAliases)
const sideNames = (t, fallback) => (t ? require('./sportFrontBanners').teamAliases({ ...t, displayName: t.name, shortDisplayName: t.full,
    abbreviation: t.abbr }) : fallback ? [fallback] : []);
const leagueNames = (a, g) => [...new Set([g.home, g.away].flatMap(s => sideNames(a.teams?.[s?.id], s?.abbr)))];
const nflNames = (a, g) => [...new Set([g.home, g.away].flatMap(s => (a.teams?.[s?.abbr]
    ? require('./sportFrontBanners').nflAliases(a.teams[s.abbr]) : [])))];
const cricketNames = (m) => [...new Set((m.teams || []).flatMap(t => sideNames(t && { ...t, full: null }, null)))];
const f1Spans = (a) => ({ spans: (a.weekend?.sessions || []).filter(s => Number.isFinite(s.start))
    .map(s => [s.start, Number.isFinite(s.end) ? s.end : s.start + 2 * HOUR_MS]) });

/** An event's state within [from, to): its recordings whose airing starts there, else a schedule for it starting there. */
function recIn(card, from, to, ctx) {
    if (!card || !ctx.index || !Number.isFinite(from)) return null;
    const rows = (ctx.index.byGame.get(card) || []).filter(r => {
        const a = ctx.banners.airingOf(r, ctx.now);
        return a && a.end > from && a.start < to;
    });
    if (rows.length) return rows.every(r => r.watched) ? null : rows.some(r => r.watched || r.position_sec > 0) ? 'partial' : 'unwatched';
    return (ctx.will.get(card) || []).some(t => t === null ? false : t >= from && t < to) ? 'will' : null;
}

const ON = new Set(['live', 'break', 'suspended']);
const OVER = new Set(['done', 'finished']);
const started = (status) => ON.has(status) || OVER.has(status);

/** Items of one answer, by kind: [{ item, period, card, status, clear(item) }] (clear: the item without its result). */
const KINDS = {
    league: (a) => (a.rounds || []).flatMap(r => (r.games || []).map(g => ({ item: g, period: r.key, card: g.card, status: g.status, names: leagueNames(a, g),
        clear: (x) => ({ ...x, home: { ...x.home, score: null }, away: { ...x.away, score: null } }) }))),
    nfl: (a) => (a.weeks || []).flatMap(w => (w.games || []).map(g => ({ item: g, period: w.key, card: g.card, status: g.status, names: nflNames(a, g),
        clear: (x) => ({ ...x, home: { ...x.home, score: null }, away: { ...x.away, score: null }, situation: null }) }))),
    f1: (a) => (a.weekend?.sessions || []).map(s => ({ item: s, period: s.id, card: s.card, status: s.status, f1: f1Spans(a), clear: (x) => ({ ...x, top: null }) })),
    cricket: (a) => [
        ...(a.lead ? [{ item: a.lead, period: null, card: a.lead.card, status: a.lead.status, names: cricketNames(a.lead),
            clear: (x) => ({ ...x, innings: (x.innings || []).map(() => []), summary: null, crease: null }) }] : []),
        ...(a.series?.matches || []).map(m => ({ item: m, period: m.id, card: m.card, status: m.status, clear: (x) => ({ ...x, result: null }) })),
        ...(a.others || []).map(m => ({ item: m, period: null, card: m.card, status: m.status, names: cricketNames(m), clear: (x) => ({ ...x, scores: null, line: null }) }))],
    events: (a) => (a.events || []).map(e => ({ item: e, period: null, card: e.id, status: e.status, names: e.name ? [e.name] : [], clear: (x) => clearEvent(x) }))
};

/**
 * An event without its results (as sportPageEvents' delayed view): sets, winners, positions, scores to par, bout results.
 * Codex review of round 50 (high, H2): a tennis match after its draw's first round names who won the round before, so
 * its players are nameless there (as a match still to be decided).
 */
function clearEvent(e) {
    const out = { ...e };
    const first = new Map((Array.isArray(e.draws) ? e.draws : []).map(d => [d?.name, d?.rounds?.[0]?.name]));
    const later = (m) => first.has(m.draw) && m.round !== first.get(m.draw);
    if (Array.isArray(e.matches)) out.matches = e.matches.map(m => ({ ...m, sets: null, players: (m.players || []).map(p => (later(m)
        ? { ...p, name: null, country: null, seed: null, winner: null } : { ...p, winner: null })) }));
    if (Array.isArray(e.leaderboard)) out.leaderboard = e.leaderboard.map(r => ({ ...r, pos: null, toPar: null, rounds: (r.rounds || []).map(() => null), status: null }))
        .sort((a, b) => (a.name === null) - (b.name === null) || String(a.name || '').localeCompare(String(b.name || '')));
    if (Array.isArray(e.bouts)) out.bouts = e.bouts.map(b => ({ ...b, result: null, fighters: (b.fighters || []).map(f => ({ ...f, winner: null })) }));
    return out;
}

/** Puts each item back where it came from (items are replaced by identity). */
function rebuild(kind, a, swap) {
    const s = (x) => swap.get(x) || x;
    switch (kind) {
        case 'league': return { ...a, rounds: a.rounds.map(r => ({ ...r, games: r.games.map(s) })) };
        case 'nfl': return { ...a, weeks: a.weeks.map(w => ({ ...w, games: w.games.map(s) })) };
        case 'f1': return a.weekend ? { ...a, weekend: { ...a.weekend, sessions: a.weekend.sessions.map(s) } } : a;
        case 'cricket': return { ...a, lead: a.lead ? s(a.lead) : a.lead, ...(a.series ? { series: { ...a.series, matches: a.series.matches.map(s) } } : {}),
            others: (a.others || []).map(s) };
        case 'events': return { ...a, events: a.events.map(s) };
        default: return a;
    }
}

/**
 * Codex review of round 50 (high, H2): the side data, hidden, is not sent: a pre-round-50 client ignores `hidden` and
 * would draw it. Kept: what draws the hidden state, in shapes the old decoders take (empty lists; nulls where optional).
 *   league   standings { groups: [], hidden }
 *   nfl      standings { divisions: [], conferences: [], focus, hidden }; every game side's `record` null
 *   f1       results { kind, title, date, rows: [], hidden }, standings { afterRound, drivers: [], constructors: [],
 *            hidden }, the grid (`drivers`) by name
 *   cricket  series { …, matches' `result` null, hidden }, the lead's `seriesLine` null
 *   events   `lastWinner` null
 */
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
function protect(kind, out) {
    const o = { ...out };
    if (kind === 'league' && object(o.standings)) o.standings = { groups: [], hidden: true };
    if (kind === 'nfl') {
        if (object(o.standings)) o.standings = { divisions: [], conferences: [], ...('focus' in o.standings ? { focus: o.standings.focus } : {}), hidden: true };
        const side = (s) => (object(s) && 'record' in s ? { ...s, record: null } : s);
        o.weeks = (o.weeks || []).map(w => ({ ...w, games: (w.games || []).map(g => ({ ...g, home: side(g.home), away: side(g.away) })) }));
    }
    if (kind === 'f1') {
        if (object(o.results)) o.results = { kind: o.results.kind ?? null, title: o.results.title ?? null, date: o.results.date ?? null, rows: [], hidden: true };
        if (object(o.standings)) o.standings = { afterRound: o.standings.afterRound ?? null, drivers: [], constructors: [], hidden: true };
        if (Array.isArray(o.drivers)) o.drivers = [...o.drivers].sort((a, b) => String(a?.name || '').localeCompare(String(b?.name || '')));
    }
    if (kind === 'cricket') {
        if (object(o.series)) o.series = { ...o.series, matches: (o.series.matches || []).map(m => ({ ...m, result: null })), hidden: true };
        if (object(o.lead) && 'seriesLine' in o.lead) o.lead = { ...o.lead, seriesLine: null };
    }
    if (kind === 'events' && 'lastWinner' in o) o.lastWinner = null;
    return o;
}

/**
 * Codex freeze review (high): the side data (table, standings, results) is the whole competition's, not the returned
 * period's: `?period=` to a week without the recorded game still sent the table. It is protected when this login has a
 * recording of the competition not fully watched, as the banners' ladder guard judges it (competitionUnwatched): a
 * recording naming a game of it (card id under the league's ESPN paths), or naming none whose title names one of its
 * teams (the NFL from its season's start, F1 its calendar year). A recording of an item here not begun does not count.
 * Per-item scores stay scoped to the returned items.
 */
function competitionOf(kind, a) {
    const B = require('./sportFrontBanners');
    if (kind === 'nfl') {
        const year = Number(a.season?.year);
        return { prefixes: ['espn:football/nfl:'], words: ['NFL', 'National Football League', ...Object.values(a.teams || {}).flatMap(B.nflAliases)],
            since: Number.isInteger(year) ? Date.UTC(year, 6, 1) : null };
    }
    if (kind === 'league') {
        const paths = [].concat(require('./sportsFixtures').ESPN_LEAGUE_PATHS[a.league] || []);
        return { prefixes: paths.map(p => `espn:${p}:`), since: null,
            words: Object.values(a.teams || {}).flatMap(t => B.teamAliases({ ...t, displayName: t.name, shortDisplayName: t.full, abbreviation: t.abbr })) };
    }
    if (kind === 'f1') {
        const start = (a.weekend?.sessions || []).map(s => s.start).find(Number.isFinite);
        // Codex sign-off (medium): an untagged title counts only when it names F1 itself ("Grand Prix" or "GP" alone is
        // every series': "MotoGP: Qatar Grand Prix - Race"), and never when it names another series (OTHER_SERIES)
        return { prefixes: ['espn:racing/f1:'], words: F1_OWN_WORDS, since: Number.isFinite(start) ? Date.UTC(new Date(start).getUTCFullYear(), 0, 1) : null,
            exclude: OTHER_SERIES };
    }
    return null;
}

const F1_OWN_WORDS = ['formula 1', 'formula one', 'f1', 'formula1', 'formule 1', 'formule1'];
const OTHER_SERIES = /\b(moto ?gp|moto ?[23]|indy ?car|nascar|supercars?|formula ?e|formula (?:2|3|two|three)|f[234]|wec|world endurance|le mans|imsa|btcc|dtm|w ?series|f1 academy|extreme e|wrc|rally)\b/i;

function seasonBlocked(kind, answer, entries, ctx) {
    const guard = competitionOf(kind, answer);
    if (!guard || !ctx.index) return false;
    // Codex round 4 (medium): ONE rule for what is left out as not begun, for recordings and due linked schedules alike:
    // sportDue.upcoming's affirmative evidence (its start ahead, by its item here or the catalogue, and no play the
    // catalogue confirmed), never a shown `scheduled` alone
    const status = new Map(entries.filter(x => x.card).map(x => [x.card, { status: started(x.status) ? 'begun' : 'scheduled', start: x.item?.start }]));
    const { upcoming } = require('./sportDue');
    const ahead = (id) => upcoming(id, ctx.now, status.get(id), ctx.catalog);
    const byGame = new Map([...ctx.index.byGame].filter(([id]) => !ahead(id)));
    const unnamed = guard.exclude ? ctx.index.unnamed.filter(r => !guard.exclude.test(String(r.title || ''))) : ctx.index.unnamed;
    // a due linked schedule of the competition's game with no recording, whatever period is returned (Codex round 7 on main)
    if ([...ctx.due.keys()].some(id => guard.prefixes.some(p => String(id).startsWith(p)) && !ahead(id))) return true;
    return require('./sportFrontBanners').competitionUnwatched({ ...ctx.index, byGame, unnamed }, guard);
}

/**
 * The answer of page `kind` ('league' | 'nfl' | 'f1' | 'cricket' | 'events') for an account: `sources` as sourcesFor
 * gives them. Pure. An unavailable page is returned as it is.
 */
function apply(kind, answer, sources, now = Date.now()) {
    if (!answer || answer.available !== true || !KINDS[kind]) return answer;
    const ctx = contextOf(sources, now);
    const unknown = !ctx.index || sources.schedules === null;
    const entries = KINDS[kind](answer).map(x => ({ ...x, rec: unknown ? null : recOf(x, ctx) }));
    const blocked = entries.filter(x => BLOCKING.has(x.rec) && started(x.status));
    const reason = unknown ? 'unknown' : sources.spoilerFree ? 'spoilerFree' : blocked.length || seasonBlocked(kind, answer, entries, ctx) ? 'unwatched' : null;
    const all = reason === 'spoilerFree' || reason === 'unknown';
    const swap = new Map(entries.map(x => {
        const hidden = reason && (all || blocked.includes(x));
        return [x.item, { ...(hidden ? x.clear(x.item) : x.item), rec: x.rec }];
    }));
    let out = rebuild(kind, answer, swap);
    // the periods: the strongest of their items', or (a period of one event) its recordings in the period's time
    if (Array.isArray(out.periods)) {
        const event = kind === 'events' ? (out.events || []).find(e => e.id === out.periodEvent) : kind === 'cricket' && !(out.series?.matches || []).some(m => out.periods.some(p => p.key === m.id)) ? out.lead : null;
        out.periods = out.periods.map((p, i, list) => {
            let rec;
            if (event) {
                const to = Number.isFinite(list[i + 1]?.start) ? list[i + 1].start : Number.isFinite(p.end) ? p.end : Number.isFinite(p.start) ? p.start + DAY_MS : NaN;
                rec = unknown ? null : recIn(kind === 'events' ? event.id : event.card, p.start, to, ctx);
            } else rec = strongest(entries.filter(x => x.period === p.key).map(x => x.rec));
            return { ...p, rec };
        });
    }
    if (reason) {
        out = protect(kind, out);
        out.spoiler = { hidden: true, reason };
        if (kind === 'events') out.events = out.events.map(e => (all || blocked.some(x => x.card === e.id) ? { ...e, hidden: true } : e));
    }
    return out;
}

/** The answer for the signed-in account `userId` (the route layer). */
function forUser(kind, answer, userId, now = Date.now()) {
    if (!answer || answer.available !== true) return answer;
    return apply(kind, answer, sourcesFor(userId), now);
}

module.exports = { apply, forUser, sourcesFor, recOf, strongest };
