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

/**
 * A schedule's effective stop: a listed row's own `stopsAt` (recordingEngine.listScheduled: the event stop through an
 * overrun, which the listed row no longer carries as event_stop), else recordingWindow's from the raw DVR row.
 */
const stopOfRow = (s) => (Number.isFinite(s?.stopsAt) ? s.stopsAt : recordingWindow(s).stopsAt);

/** An active schedule not past its effective stop (one past it records nothing, even before it is marked missed). */
function active(s, now) {
    // Codex round 3 (medium): a raw DVR row whose cancel is under way (cancelling: 1, its status still active) records
    // nothing for this; the listed row's `cancelling` status keeps C-R's marker (annotateRecordings) on its own
    if (!s || !ACTIVE.has(s.status) || s.cancelling) return false;
    const stop = stopOfRow(s);
    return !(Number.isFinite(stop) && stop <= now);
}

function due(s, now) {
    if (!active(s, now) || !Number.isFinite(s.program_start)) return false;
    return recordingWindow(s).startsAt <= now;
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
    for (const s of new Set([...linked, ...cardSchedules(target, (schedules || []).filter(x => active(x, now)))])) {
        const rows = rowsOf(index, s, target.id);
        if (rows.length && rows.every(r => r.watched)) continue;
        blocks = true;
        if (rows.some(r => r.watched || r.position_sec > 0)) some = true;
    }
    if (!blocks) return base;
    return some ? 'partial' : 'unwatched';
}

/**
 * Whether game `id` is known not to have begun. Affirmative evidence only (Codex sign-off, medium): its start ahead, by
 * the shown item (`item`: { status, start }, status 'scheduled') or the score collector's catalogue (`catalog(id)`:
 * catalogRow). Play the catalogue confirmed (finished, or any snapshot not scheduled) overrides a stale or delayed
 * `scheduled`; an item shown begun is begun; anything else (unknown, a start passed) is not upcoming: protected.
 */
function upcoming(id, now, item = null, catalog = null) {
    let row = null;
    try { row = typeof catalog === 'function' ? catalog(id) : null; } catch { row = null; }
    if (row && (row.finished_at || row.played)) return false;
    if (item && item.status && item.status !== 'scheduled') return false;
    if (item && item.status === 'scheduled' && Number.isFinite(item.start) && item.start > now) return true;
    return Boolean(row) && Number.isFinite(row.start) && row.start > now;
}

const PLAYED = ['live', 'break', 'suspended', 'finished'];
/** The score collector's catalogue row of game `id` ({ start, finished_at, played: a snapshot not scheduled }), or null. */
function catalogRow(id) {
    try {
        const db = require('../db/sqlite').getDb();
        const row = db.prepare('SELECT start, finished_at FROM sports_dashboard_catalog WHERE id = ?').get(id);
        if (!row) return null;
        // Codex round 2 (medium): play only by an explicit live or result state, never unknown or any other
        const played = db.prepare(`SELECT 1 FROM sports_score_history WHERE game_id = ? AND json_extract(data, '$.state') IN (${PLAYED.map(() => '?').join(',')}) LIMIT 1`).get(id, ...PLAYED);
        return { ...row, played: Boolean(played) };
    } catch { return null; }
}

/**
 * Codex round 3 (high): the names the score collector's catalogue knows game `id`'s sides by (each competitor's name and
 * aliases: "Spurs" for Tottenham), which a C-R card no longer carries; [] when unknown.
 */
function catalogNames(id) {
    try {
        const row = require('../db/sqlite').getDb().prepare('SELECT data FROM sports_dashboard_catalog WHERE id = ?').get(id);
        const data = row ? JSON.parse(row.data) : null;
        return (Array.isArray(data?.competitors) ? data.competitors : [])
            .flatMap(c => [c?.name, ...(Array.isArray(c?.aliases) ? c.aliases : [])]).filter(n => typeof n === 'string' && n.trim());
    } catch { return []; }
}

/**
 * Codex round 4 (high): THE watch target for a game, shared by C-Z's banners and C-R's cards: `target` (the banners' match,
 * sportFrontBanners.cardTarget for a card) with the catalogue's names of its sides added (`namesOf`: catalogNames).
 */
function enriched(target, namesOf = catalogNames) {
    if (!target || typeof target !== 'object' || !target.id) return target;
    let extra = [];
    try { extra = (typeof namesOf === 'function' ? namesOf(target.id) : []) || []; } catch { extra = []; }
    return extra.length ? { ...target, names: [...new Set([...(target.names || []), ...extra])] } : target;
}

/**
 * Codex round 5 (high): the names the score collector's catalogue knows every team of a competition by (`prefixes`: its
 * card id prefixes): each competitor's name and aliases of 4+ characters (never a bare code), for the competition-wide
 * guard, whatever games a page or banner returns.
 */
function catalogWords(prefixes) {
    const out = new Set();
    // round 6 (high): the durable index first (sportsDashboardStore: sports_competition_aliases, never pruned), so a
    // recording keeps its protection after its game leaves the catalogue
    try {
        const stmt = require('../db/sqlite').getDb().prepare('SELECT alias FROM sports_competition_aliases WHERE prefix = ?');
        for (const p of prefixes || []) for (const r of stmt.all(String(p))) out.add(r.alias);
    } catch { /* no index yet: the catalogue alone */ }
    try {
        const db = require('../db/sqlite').getDb();
        const stmt = db.prepare("SELECT data FROM sports_dashboard_catalog WHERE id LIKE ? ESCAPE '\\'");
        for (const p of prefixes || []) {
            for (const row of stmt.all(`${String(p).replace(/[\\%_]/g, '\\$&')}%`)) {
                let data = null;
                try { data = JSON.parse(row.data); } catch { data = null; }
                for (const c of Array.isArray(data?.competitors) ? data.competitors : []) {
                    for (const n of [c?.name, ...(Array.isArray(c?.aliases) ? c.aliases : [])]) if (typeof n === 'string' && n.trim().length >= 4) out.add(n.trim());
                }
            }
        }
    } catch { /* the index alone */ }
    return [...out];
}

/**
 * Codex round 6 (medium): F1's season title classifier, one for C-AA's F1 page and C-Z's F1 banner: an untagged title
 * counts only when it names F1 itself ("Grand Prix" or "GP" alone is every series': "MotoGP: Qatar Grand Prix - Race"),
 * never when it names another series. The banners' broader replay matching stays for individual sessions only.
 */
// Codex round 10 (medium): THE rival-series predicate, on the title as the guide's place parser normalises it
// (sportsClassify.normText: "Moto-GP", "Formula-2", "Indy-Car" are "moto gp", "formula 2", "indy car"); the season
// guard (competitionBlocked, f1TitleFits) and the session guard (sportFrontBanners.f1Fits) alike.
const RIVAL_RE = / (?:moto ?gp|moto ?[23]|indy ?car|nascar|supercars?|formula ?e|formula ?(?:2|3|two|three)|f[234]|wec|world endurance|le mans|imsa|btcc|dtm|w ?series|f1 academy|extreme e|wrc|rally) /;
function rivalSeries(title) { return RIVAL_RE.test(` ${require('./sportsClassify').normText(title)} `); }
const F1_SEASON = Object.freeze({ words: ['formula 1', 'formula one', 'f1', 'formula1', 'formule 1', 'formule1'], calendarTitles: true,
    exclude: rivalSeries, catalogAliases: false });

const normTitle = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const DAY = 86400000;
/**
 * Codex round 7 (high): F1's season guard for an untagged title naming no F1 word: one naming a Grand Prix ("Grand Prix",
 * "GP") and a race of the season's calendar ("Australian GP": the Australian Grand Prix), aired from three days before
 * that race weekend on, counts; never one naming a rival series (F1_SEASON.exclude). The calendar not read: any such
 * Grand Prix title counts (cautious). `calendar` is the page's own that supplies the results (sportPageF1.facts), never
 * a newer read's (Codex round 8, high). Round 9 (high): the race is named EXACTLY as the guide join names it: each side's
 * location as sportsClassify.parseTitle parses it, compared by sportsClassify.samePlace ("Brazil GP" is the São Paulo
 * Grand Prix, "Barcelona GP" the Barcelona-Catalunya Grand Prix), so the guard is never stricter than the guide; a side
 * naming no place ("Grand Prix Highlights") names no race.
 */
function f1TitleFits(calendar) {
    const { parseTitle, samePlace, f1PlaceWords } = require('./sportsClassify');
    // Codex round 10 (medium): a place is one after samePlace's own sponsor cleanup ("Qatar Airways Grand Prix
    // Highlights" names none), on both sides
    const placed = (location) => f1PlaceWords(location).length > 0;
    const read = Array.isArray(calendar) && calendar.length > 0;
    const races = (read ? calendar : []).map(c => ({ location: parseTitle(String(c?.name || '')).location, start: c?.start }))
        .filter(c => placed(c.location));
    return (r) => {
        if (rivalSeries(r?.title)) return false;
        const title = ` ${normTitle(r?.title)} `;
        if (!/ (grand prix|gp) /.test(title)) return false;
        if (!read) return true;
        const location = parseTitle(String(r?.title || '')).location;
        if (!placed(location)) return false;
        const named = (c) => samePlace('F1', c.location, location);
        const t = Number.isFinite(r.started_at) ? r.started_at : r.program_start;
        return races.some(c => named(c) && (!Number.isFinite(t) || !Number.isFinite(c.start) || t >= c.start - 3 * DAY));
    };
}

/**
 * Codex round 5: THE competition-wide guard, one function for C-AA's sport pages and C-Z's banners (ladder, F1 season):
 * whether this login has, of the competition (`guard`: { prefixes, words, since, exclude }), a recording not fully
 * watched (sportFrontBanners.competitionUnwatched, its words with the catalogue's names of every team: catalogWords) or a
 * due linked schedule with no recording, leaving out only a game known not to have begun (upcoming: `known(id)` the shown
 * item { status, start }, else the catalogue), for recordings and schedules alike.
 */
function competitionBlocked(index, guard, { schedules = [], due: dueMap = null, now, known = () => undefined, catalog = null, catalogWords: wordsOf = null } = {}) {
    if (!index || !guard) return false;
    const prefixes = guard.prefixes || [];
    const ahead = (id) => upcoming(id, now, known(id), catalog);
    const byGame = new Map([...index.byGame].filter(([id]) => !ahead(id)));
    const unnamed = guard.exclude ? index.unnamed.filter(r => !guard.exclude(String(r.title || ''))) : index.unnamed;
    const pending = dueMap || dueLinked(schedules, index, now);
    if ([...pending.keys()].some(id => prefixes.some(p => String(id).startsWith(p)) && !ahead(id))) return true;
    let extra = [];
    // the catalogue's team names, except where the guard names its own words only (F1_SEASON: drivers are no title test)
    if (guard.catalogAliases !== false) { try { extra = typeof wordsOf === 'function' ? wordsOf(prefixes) || [] : []; } catch { extra = []; } }
    const words = [...new Set([...(guard.words || []), ...extra])];
    const fits = guard.calendarTitles ? f1TitleFits(guard.calendar) : null;
    return require('./sportFrontBanners').competitionUnwatched({ ...index, byGame, unnamed }, { ...guard, words, fits });
}

/** The account's active schedules (recordingsDb). Throws when they cannot be read: callers fail closed. */
function readSchedules() { return require('../db/recordingsDb').scheduled.listUpcoming(); }

module.exports = { active, stopOfRow, due, dueLinked, stateOf, cardSchedules, upcoming, catalogRow, catalogNames, catalogWords, enriched, competitionBlocked, F1_SEASON, rivalSeries, f1TitleFits, readSchedules, gameOf };
