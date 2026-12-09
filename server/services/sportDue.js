'use strict';
/**
 * #377 (Codex round 7, on main): the DVR's side of a game's watch state, ONE reading for the sport pages
 * (sportPageRec), the front page's banners (sportFrontBanners) and its cards (sportFront):
 *
 *   due(s, now)        a schedule whose recording window is open: recordingWindow's startsAt (the start-early
 *                      included) to its stopsAt (the scheduler's own stop: a schedule past it records nothing, even
 *                      before it is marked missed)
 *   dueLinked(...)     the games with a due schedule linked to them by game id and no recording of it here yet: a part
 *                      of the game not watched, whatever channels a page still shows and whatever period it returns
 *   stateOf(...)       a begun game's state from EVERY active schedule of it (each linked one that is due, and each
 *                      C-R's channel and airing rules match to its card on its own, never only the one C-R picks): one
 *                      with no recording here or one not fully watched blocks it
 *   upcoming(...)      whether a linked game is known not to have begun (the page's own item, else the score
 *                      collector's catalogue); unknown is not upcoming (protected)
 */
const { recordingWindow } = require('./recordingWindow');

const ACTIVE = new Set(['scheduled', 'waiting', 'recording']);
const gameOf = (s) => s?.gameId ?? s?.sport_game_id ?? null;

function due(s, now) {
    if (!s || !ACTIVE.has(s.status) || !Number.isFinite(s.program_start)) return false;
    const w = recordingWindow(s);
    return w.startsAt <= now && !(Number.isFinite(w.stopsAt) && w.stopsAt <= now);
}

const rowsOf = (index, s, gameId) => (index?.bySchedule?.get(s.id) || []).filter(r => !r.gameId || r.gameId === gameId);

/** Game id -> [schedule]: each due schedule linked to the game with no recording here (`index`: watchIndex; null: none read). */
function dueLinked(schedules, index, now) {
    const out = new Map();
    for (const s of schedules || []) {
        const game = gameOf(s);
        if (!game || !due(s, now) || rowsOf(index, s, game).length) continue;
        if (!out.has(game)) out.set(game, []);
        out.get(game).push(s);
    }
    return out;
}

/** The schedules C-R's card rules (annotateRecordings) match to `target`'s card, each judged on its own. */
function cardSchedules(target, schedules) {
    const card = target?.card;
    const channels = Array.isArray(card?.slots) && card.slots.length ? card.slots : Array.isArray(card?.channels) ? card.channels : [];
    if (!channels.length) return [];
    const start = Number.isFinite(target.start) ? target.start : null;
    const events = Array.isArray(card.events) && card.events.length ? card.events
        : start !== null ? [{ start, end: Number.isFinite(target.end) && target.end > start ? target.end : start + 4 * 3600000 }] : [];
    const annotate = require('./sportFront').annotateRecordings;
    return (schedules || []).filter(s => {
        const pseudo = { id: target.id, channels, ...(card.slots ? { slots: card.slots } : {}), events };
        annotate([pseudo], [{ ...s, gameId: gameOf(s) }]);
        return Boolean(pseudo.recording);
    });
}

/**
 * `base` (the recordings' state, sportFrontBanners.watchOf) made stronger by the target's schedules: 'unwatched' or
 * 'partial' when one blocks a begun game, else `base`.
 */
function stateOf(base, target, { schedules, index, now }) {
    if (!target || typeof target !== 'object' || !target.id || !target.status || target.status === 'scheduled') return base;
    const linked = (schedules || []).filter(s => gameOf(s) === target.id && due(s, now));
    let blocks = false, some = base === 'watched' || base === 'partial';
    for (const s of new Set([...linked, ...cardSchedules(target, (schedules || []).filter(x => ACTIVE.has(x.status)))])) {
        const rows = rowsOf(index, s, target.id);
        if (rows.length && rows.every(r => r.watched)) continue;
        blocks = true;
        if (rows.some(r => r.watched || r.position_sec > 0)) some = true;
    }
    if (!blocks) return base;
    return some ? 'partial' : 'unwatched';
}

/**
 * Whether game `id` is known not to have begun: `status` (the page item's) if given, else `catalog(id)` (catalogRow: the
 * score collector's row, { start, finished_at }); unknown is not upcoming.
 */
function upcoming(id, now, status = undefined, catalog = null) {
    if (status !== undefined && status !== null) return status === 'scheduled';
    let row = null;
    try { row = typeof catalog === 'function' ? catalog(id) : null; } catch { row = null; }
    return Boolean(row) && !row.finished_at && Number.isFinite(row.start) && row.start > now;
}

/** The score collector's catalogue row of game `id` ({ start, finished_at }), or null. */
function catalogRow(id) {
    try { return require('../db/sqlite').getDb().prepare('SELECT start, finished_at FROM sports_dashboard_catalog WHERE id = ?').get(id) || null; } catch { return null; }
}

/** The account's active schedules (recordingsDb). Throws when they cannot be read: callers fail closed. */
function readSchedules() { return require('../db/recordingsDb').scheduled.listUpcoming(); }

module.exports = { due, dueLinked, stateOf, cardSchedules, upcoming, catalogRow, readSchedules, gameOf };
