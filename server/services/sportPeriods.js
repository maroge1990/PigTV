'use strict';
/**
 * #377 (round 50, C-AA): the sport pages' period strip. Every page answer gains
 *
 *   periods: [{ key, label, sub, state: "finished"|"live"|"upcoming", live, start, end, selected }]   at most 5
 *   counts:  { live, finished, toCome }                                                              the selected period's items
 *   offSeason: { startsAt, label } | null
 *
 * A page lists all of its periods in order (rounds, weeks, sessions, Test days, tennis rounds, golf rounds, card parts),
 * each with its state, and says which is selected; strip() keeps the selected one with two either side, shifting the
 * window at the ends so there are 5 whenever the page has 5. Pure.
 */
const WINDOW = 5;

/** A period as the answer carries it; any field the page does not know is null (`live` 0). */
function period({ key, label, sub = null, state, live = 0, start = null, end = null }) {
    return { key: String(key), label: label ?? String(key), sub: sub ?? null, state, live: Number.isFinite(live) ? live : 0,
        start: Number.isFinite(start) ? start : null, end: Number.isFinite(end) ? end : null };
}

/**
 * The state of a period from its items: `live` while any is on, `finished` when there are some and all are over,
 * else `upcoming`; with no items, from its dates (`end` past: finished; `start` past and `end` ahead: live is not
 * claimed without items, so upcoming).
 */
function stateOf(items, isLive, isOver, { start = null, end = null, now = Date.now() } = {}) {
    if (items.length) {
        if (items.some(isLive)) return 'live';
        if (items.every(isOver)) return 'finished';
        return 'upcoming';
    }
    if (Number.isFinite(end) && end < now) return 'finished';
    if (Number.isFinite(start) && start > now) return 'upcoming';
    return 'upcoming';
}

/** `{ live, finished, toCome }` of a period's items. */
function countsOf(items, isLive, isOver) {
    const live = items.filter(isLive).length, finished = items.filter(i => !isLive(i) && isOver(i)).length;
    return { live, finished, toCome: items.length - live - finished };
}

/** The window of at most 5 around the period keyed `selected` (else the first), each marked `selected`. */
function strip(all, selected) {
    if (!all.length) return [];
    let i = all.findIndex(p => p.key === String(selected));
    if (i < 0) i = 0;
    const from = Math.max(0, Math.min(i - 2, all.length - WINDOW));
    return all.slice(from, from + WINDOW).map((p, j) => ({ ...p, selected: from + j === i }));
}

/** The period to select by default: the first live one, else the first not finished, else the last. */
function defaultKey(all) {
    const p = all.find(x => x.state === 'live') || all.find(x => x.state !== 'finished') || all[all.length - 1];
    return p ? p.key : null;
}

const NO_COUNTS = Object.freeze({ live: 0, finished: 0, toCome: 0 });

/** A one-item period's counts (an F1 session, a Test day, a series match: the period is the item). */
const oneItem = (state) => ({ live: state === 'live' ? 1 : 0, finished: state === 'finished' ? 1 : 0, toCome: state === 'upcoming' ? 1 : 0 });

/** The answer's strip from every period in order: the default selection, its window and the selected one's counts. */
function finish(all, countsFor, offSeason = null) {
    const periods = strip(all, defaultKey(all));
    const chosen = periods.find(p => p.selected);
    return { periods, counts: chosen ? countsFor(chosen) : { ...NO_COUNTS }, offSeason };
}

// ---- F1 (C-P): the weekend's sessions ----
const F1_LABELS = { 'practice 1': 'FP1', 'practice 2': 'FP2', 'practice 3': 'FP3', 'sprint qualifying': 'Sprint Qualifying', sprint: 'Sprint',
    qualifying: 'Qualifying', race: 'Race' };
const F1_STATE = { done: 'finished', live: 'live', scheduled: 'upcoming' };
function f1Strip(value) {
    const sessions = value?.weekend?.sessions || [];
    const all = sessions.map(s => period({ key: s.id, label: F1_LABELS[s.id] || s.name, state: F1_STATE[s.status] || 'upcoming',
        live: s.status === 'live' ? 1 : 0, start: s.start, end: s.end }));
    return finish(all, p => oneItem(p.state), value?.weekend ? null : { startsAt: null, label: null });
}

// ---- Cricket (C-S): the lead Test's days, else the lead's series ----
const DAY_STATE = { done: 'finished', live: 'live', next: 'upcoming', later: 'upcoming' };
const MATCH_STATE = { done: 'finished', live: 'live', break: 'live', scheduled: 'upcoming' };
function cricketStrip(value) {
    const lead = value?.lead;
    let all;
    if (lead && Array.isArray(lead.days) && lead.days.length > 1) {
        all = lead.days.map(d => period({ key: `day${d.number}`, label: `Day ${d.number}`, state: DAY_STATE[d.state] || 'upcoming',
            live: d.state === 'live' ? 1 : 0, start: d.date }));
    } else {
        all = (value?.series?.matches || []).map(m => period({ key: m.id, label: m.label, state: MATCH_STATE[m.status] || 'upcoming',
            live: MATCH_STATE[m.status] === 'live' ? 1 : 0, start: m.start, end: m.end }));
        // the series' current match leads when none is live
        const current = (value?.series?.matches || []).find(m => m.current);
        if (current && !all.some(p => p.state === 'live')) {
            const periods = strip(all, current.id);
            const chosen = periods.find(p => p.selected);
            return { periods, counts: chosen ? oneItem(chosen.state) : { ...NO_COUNTS }, offSeason: null };
        }
    }
    return finish(all, p => oneItem(p.state), lead || value?.series ? null : { startsAt: null, label: null });
}

// ---- C-V events: tennis rounds, golf R1–R4, UFC card parts (the lead event's) ----
const ON = new Set(['live', 'break']);
const OVER = new Set(['finished', 'postponed', 'cancelled']);
const shortRound = (name) => (/^quarter/i.test(name) ? 'Quarters' : /^semi/i.test(name) ? 'Semis' : name);
const PARTS = [['early', 'Early prelims'], ['prelims', 'Prelims'], ['main', 'Main card']];
const OTHER = 'Other';

/** The event the strip is for: the first on now, else the first with a followed name, else the first. */
function leadEvent(events) {
    return events.find(e => ON.has(e.status)) || events.find(e => (e.followed || []).length) || events[0] || null;
}

function eventsStrip(value) {
    const events = value?.events || [];
    const e = leadEvent(events);
    const none = { periodEvent: null, periods: [], counts: { ...NO_COUNTS }, offSeason: events.length ? null : { startsAt: value?.next?.start ?? null, label: value?.next?.name ?? null } };
    if (!e) return none;
    const found = eventPeriods(e);
    if (found) return { periodEvent: e.id, ...finish(found.all, found.countsFor) };
    return { ...none, periodEvent: e.id, offSeason: null };
}

/**
 * One event's every period (before the window): `{ all, itemsOf(key), countsFor(period) }`, or null for an event with
 * no periods (a race). Tennis: each match on one round's chip; UFC: each bout on its part's; golf: R1-R4, the field in each.
 */
function eventPeriods(e) {
    const on = (x) => ON.has(x.status), over = (x) => OVER.has(x.status);
    if (Array.isArray(e.matches)) {
        // #377 (0936): every match on one chip: the draws' rounds in order, qualifying first (as C-V's draws), and a
        // match with no round on its own last chip ("Other")
        const names = [];
        for (const d of e.draws || []) for (const r of d.rounds || []) if (r.name && !names.includes(r.name)) names.push(r.name);
        for (const m of e.matches) if (m.round && !names.includes(m.round)) names.push(m.round);
        if (e.matches.some(m => !m.round)) names.push(OTHER);
        const itemsOf = (name) => e.matches.filter(m => (m.round || OTHER) === name);
        const all = names.map(name => {
            const list = itemsOf(name), starts = list.map(m => m.start).filter(Number.isFinite);
            return period({ key: name, label: shortRound(name), state: stateOf(list, on, over), live: list.filter(on).length,
                start: starts.length ? Math.min(...starts) : null });
        });
        return { all, itemsOf, countsFor: (p) => countsOf(itemsOf(p.key), on, over) };
    }
    if (Array.isArray(e.leaderboard)) {
        const round = Number.isInteger(e.round) ? e.round : null;
        const all = [1, 2, 3, 4].map(n => {
            const state = OVER.has(e.status) ? 'finished' : round === null ? 'upcoming' : n < round ? 'finished'
                : n === round ? (ON.has(e.status) ? 'live' : e.leaderboard.some(r => r.rounds?.[n - 1] === null && !r.status) ? 'upcoming' : 'finished') : 'upcoming';
            return period({ key: `r${n}`, label: `R${n}`, state, live: state === 'live' ? 1 : 0, start: n === 1 ? e.start : null, end: n === 4 ? e.end : null });
        });
        const countsFor = (p) => {
            const n = Number(p.key.slice(1)), rows = e.leaderboard.filter(r => !r.status || r.rounds?.[n - 1] !== null);
            const finished = rows.filter(r => r.rounds?.[n - 1] !== null && r.rounds?.[n - 1] !== undefined).length;
            const live = p.state === 'live' ? rows.length - finished : 0;
            return { live, finished, toCome: rows.length - finished - live };
        };
        return { all, itemsOf: () => e.leaderboard, countsFor };
    }
    if (Array.isArray(e.bouts)) {
        const itemsOf = (key) => e.bouts.filter(b => b.part === key);
        const all = PARTS.filter(([key]) => e.bouts.some(b => b.part === key)).map(([key, label]) => {
            const list = itemsOf(key), starts = list.map(b => b.start).filter(Number.isFinite);
            return period({ key, label, state: stateOf(list, on, over), live: list.filter(on).length, start: starts.length ? Math.min(...starts) : null });
        });
        return { all, itemsOf, countsFor: (p) => countsOf(itemsOf(p.key), on, over) };
    }
    return null;
}

module.exports = { eventPeriods, period, stateOf, countsOf, strip, defaultKey, WINDOW, NO_COUNTS, f1Strip, cricketStrip, eventsStrip, leadEvent };
