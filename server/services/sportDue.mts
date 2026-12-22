import * as recordingWindowModule from './recordingWindow.mts';
import * as sportFront from './sportFront.mts';
import * as sqlite from '../db/sqlite.mts';
import * as sportsClassify from './sportsClassify.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as sportFrontBanners from './sportFrontBanners.mts';
import * as recordingsDb from '../db/recordingsDb.mts';
import type { Db } from '../db/types.mts';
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
const { recordingWindow } = recordingWindowModule;

type Raw = any; // a stored blob's or a card's JSON (and annotateRecordings' own objects), checked where it is read

/** A schedule as these rules read it: a listed row (with `stopsAt`) or a raw DVR row. */
export interface Schedule {
    id: number | string; status: string; program_start: number; program_end: number;
    pre_buffer_min?: number | null | undefined; post_buffer_min?: number | null | undefined; event_stop?: number | null | undefined;
    stopsAt?: number | null | undefined; cancelling?: unknown; gameId?: string | null | undefined; sport_game_id?: string | null | undefined;
}
/** A recording row of the watch index (sportFrontBanners.watchIndex). */
export interface WatchRow {
    gameId?: string | null | undefined; watched?: unknown; position_sec?: number | null | undefined; title?: string | null | undefined;
}
export interface Watches<R extends WatchRow = WatchRow> {
    byGame: Map<string, R[]>; bySchedule: Map<number | string, R[]>; unnamed: R[];
}
export type WatchState = 'watched' | 'partial' | 'unwatched';
/** The shown item of a game: what says whether it has begun. */
export interface ShownItem { status?: string | null | undefined; start?: number | null | undefined }
export interface CatalogRow { start: number; finished_at: number | null; played?: boolean | undefined }
/** A competition-wide guard: whose card ids, and which titles name it. */
export interface Guard {
    prefixes?: string[] | undefined; words?: string[] | undefined; since?: number | null | undefined;
    exclude?: unknown; calendarTitles?: unknown; calendar?: unknown[] | null | undefined; catalogAliases?: unknown;
}
export interface CalendarRace { title?: string | null | undefined; name?: string | null | undefined; start?: number | null | undefined }

const ACTIVE = new Set(['scheduled', 'waiting', 'recording']);
const gameOf = (s: Partial<Pick<Schedule, 'gameId' | 'sport_game_id'>> | null | undefined): string | null => s?.gameId ?? s?.sport_game_id ?? null;

/**
 * A schedule's effective stop: a listed row's own `stopsAt` (recordingEngine.listScheduled: the event stop through an
 * overrun, which the listed row no longer carries as event_stop), else recordingWindow's from the raw DVR row.
 */
const stopOfRow = (s: Schedule): number => (Number.isFinite(s?.stopsAt) ? s.stopsAt! : recordingWindow(s).stopsAt);

/** An active schedule not past its effective stop (one past it records nothing, even before it is marked missed). */
function active(s: Schedule | null | undefined, now: number): boolean {
    // Codex round 3 (medium): a raw DVR row whose cancel is under way (cancelling: 1, its status still active) records
    // nothing for this; the listed row's `cancelling` status keeps C-R's marker (annotateRecordings) on its own
    if (!s || !ACTIVE.has(s.status) || s.cancelling) return false;
    const stop = stopOfRow(s);
    return !(Number.isFinite(stop) && stop <= now);
}

function due(s: Schedule, now: number): boolean {
    if (!active(s, now) || !Number.isFinite(s.program_start)) return false;
    return recordingWindow(s).startsAt <= now;
}

const rowsOf = <R extends WatchRow>(index: Watches<R> | null | undefined, s: Schedule, gameId: string): R[] => (index?.bySchedule?.get(s.id) || []).filter(r => !r.gameId || r.gameId === gameId);

/** Game id -> [schedule]: each due schedule linked to the game with no recording here (`index`: watchIndex; null: none read). */
function dueLinked<S extends Schedule>(schedules: S[] | null | undefined, index: Watches | null | undefined, now: number): Map<string, S[]> {
    const out = new Map<string, S[]>();
    for (const s of schedules || []) {
        const game = gameOf(s);
        if (!game || !due(s, now) || rowsOf(index, s, game).length) continue;
        if (!out.has(game)) out.set(game, []);
        out.get(game)!.push(s);
    }
    return out;
}

/** The schedules C-R's card rules (annotateRecordings) match to `target`'s card, each judged on its own. */
function cardSchedules<S extends Schedule>(target: Raw, schedules: S[] | null | undefined): S[] {
    const card = target?.card;
    const channels = Array.isArray(card?.slots) && card.slots.length ? card.slots : Array.isArray(card?.channels) ? card.channels : [];
    if (!channels.length) return [];
    const start = Number.isFinite(target.start) ? target.start : null;
    const events = Array.isArray(card.events) && card.events.length ? card.events
        : start !== null ? [{ start, end: Number.isFinite(target.end) && target.end > start ? target.end : start + 4 * 3600000 }] : [];
    const annotate = sportFront.annotateRecordings;
    return (schedules || []).filter(s => {
        const pseudo: Raw = { id: target.id, channels, ...(card.slots ? { slots: card.slots } : {}), events };
        annotate([pseudo], [{ ...s, gameId: gameOf(s) }] as unknown as Parameters<typeof annotate>[1]);
        return Boolean(pseudo.recording);
    });
}

/**
 * `base` (the recordings' state, sportFrontBanners.watchOf) made stronger by the target's schedules: 'unwatched' or
 * 'partial' when one blocks a begun game, else `base`.
 */
function stateOf<B extends string | null | undefined>(base: B, target: Raw, { schedules, index, now }: { schedules?: Schedule[] | null | undefined; index: Watches | null | undefined; now: number }): B | 'partial' | 'unwatched' {
    if (!target || typeof target !== 'object' || !target.id || !target.status || target.status === 'scheduled') return base;
    const linked = (schedules || []).filter(s => gameOf(s) === target.id && due(s, now));
    let blocks = false, some = base === 'watched' || base === 'partial';
    for (const s of new Set([...linked, ...cardSchedules(target, (schedules || []).filter(x => active(x, now)))])) {
        const rows = rowsOf(index, s, target.id);
        if (rows.length && rows.every(r => r.watched)) continue;
        blocks = true;
        if (rows.some(r => r.watched || r.position_sec! > 0)) some = true;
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
function upcoming(id: string, now: number, item: ShownItem | null | undefined = null, catalog: ((id: string) => CatalogRow | null | undefined) | null = null): boolean {
    let row: CatalogRow | null | undefined = null;
    try { row = typeof catalog === 'function' ? catalog(id) : null; } catch { row = null; }
    if (row && (row.finished_at || row.played)) return false;
    if (item && item.status && item.status !== 'scheduled') return false;
    if (item && item.status === 'scheduled' && Number.isFinite(item.start) && item.start! > now) return true;
    return Boolean(row) && Number.isFinite(row!.start) && row!.start > now;
}

const PLAYED = ['live', 'break', 'suspended', 'finished'];
/** The score collector's catalogue row of game `id` ({ start, finished_at, played: a snapshot not scheduled }), or null. */
function catalogRow(id: string): CatalogRow | null {
    try {
        const db: Db = sqlite.getDb();
        const row = db.prepare<[string], { start: number; finished_at: number | null }>('SELECT start, finished_at FROM sports_dashboard_catalog WHERE id = ?').get(id);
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
function catalogNames(id: string): string[] {
    try {
        const row = (sqlite.getDb() as Db).prepare<[string], { data: string }>('SELECT data FROM sports_dashboard_catalog WHERE id = ?').get(id);
        const data: Raw = row ? JSON.parse(row.data) : null;
        return ((Array.isArray(data?.competitors) ? data.competitors : []) as Raw[])
            .flatMap(c => [c?.name, ...(Array.isArray(c?.aliases) ? c.aliases : [])]).filter(n => typeof n === 'string' && n.trim());
    } catch { return []; }
}

/**
 * Codex round 4 (high): THE watch target for a game, shared by C-Z's banners and C-R's cards: `target` (the banners' match,
 * sportFrontBanners.cardTarget for a card) with the catalogue's names of its sides added (`namesOf`: catalogNames).
 */
function enriched<T extends { id?: string | null | undefined; names?: string[] | undefined } | null | undefined>(target: T, namesOf: ((id: string) => string[] | null | undefined) | null = catalogNames): T {
    if (!target || typeof target !== 'object' || !target.id) return target;
    let extra: string[] = [];
    try { extra = (typeof namesOf === 'function' ? namesOf(target.id!) : []) || []; } catch { extra = []; }
    return extra.length ? { ...target, names: [...new Set([...(target.names || []), ...extra])] } : target;
}

/**
 * Codex round 5 (high): the names the score collector's catalogue knows every team of a competition by (`prefixes`: its
 * card id prefixes): each competitor's name and aliases of 4+ characters (never a bare code), for the competition-wide
 * guard, whatever games a page or banner returns.
 */
function catalogWords(prefixes: string[] | null | undefined): string[] {
    const out = new Set<string>();
    // round 6 (high): the durable index first (sportsDashboardStore: sports_competition_aliases, never pruned), so a
    // recording keeps its protection after its game leaves the catalogue
    try {
        const stmt = (sqlite.getDb() as Db).prepare<[string], { alias: string }>('SELECT alias FROM sports_competition_aliases WHERE prefix = ?');
        for (const p of prefixes || []) for (const r of stmt.all(String(p))) out.add(r.alias);
    } catch { /* no index yet: the catalogue alone */ }
    try {
        const db: Db = sqlite.getDb();
        const stmt = db.prepare<[string], { data: string }>("SELECT data FROM sports_dashboard_catalog WHERE id LIKE ? ESCAPE '\\'");
        for (const p of prefixes || []) {
            for (const row of stmt.all(`${String(p).replace(/[\\%_]/g, '\\$&')}%`)) {
                let data: Raw = null;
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
function rivalSeries(title: unknown): boolean { return RIVAL_RE.test(` ${sportsClassify.normText(title)} `); }
const F1_SEASON: Readonly<{ words: string[]; calendarTitles: boolean; exclude: (title: unknown) => boolean; catalogAliases: boolean }> = Object.freeze({ words: ['formula 1', 'formula one', 'f1', 'formula1', 'formule 1', 'formule1'], calendarTitles: true,
    exclude: rivalSeries, catalogAliases: false });

const normTitle = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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
function f1TitleFits(calendar: CalendarRace[] | null | undefined) {
    // Codex round 11 (high): the race's ESPN title (`title`, sponsored, as a card's) against the guide title by the
    // guide join's own test (sportsDashboard.placeJoinTitles: both name a place once sponsors are dropped, and
    // samePlace joins them), so the guard and the join cannot differ
    const { placeJoinTitles } = sportsDashboard;
    const read = Array.isArray(calendar) && calendar.length > 0;
    const races = (read ? calendar! : []).map(c => ({ title: String(c?.title || c?.name || ''), start: c?.start }));
    return (r: { title?: string | null | undefined; started_at?: number | null | undefined; program_start?: number | null | undefined } | null | undefined): boolean => {
        if (rivalSeries(r?.title)) return false;
        const title = ` ${normTitle(r?.title)} `;
        if (!/ (grand prix|gp) /.test(title)) return false;
        if (!read) return true;
        const named = (c: { title: string }) => placeJoinTitles('F1', c.title, r?.title);
        const t = Number.isFinite(r!.started_at) ? r!.started_at! : r!.program_start!;
        return races.some(c => named(c) && (!Number.isFinite(t) || !Number.isFinite(c.start) || t >= c.start! - 3 * DAY));
    };
}

/**
 * Codex round 5: THE competition-wide guard, one function for C-AA's sport pages and C-Z's banners (ladder, F1 season):
 * whether this login has, of the competition (`guard`: { prefixes, words, since, exclude }), a recording not fully
 * watched (sportFrontBanners.competitionUnwatched, its words with the catalogue's names of every team: catalogWords) or a
 * due linked schedule with no recording, leaving out only a game known not to have begun (upcoming: `known(id)` the shown
 * item { status, start }, else the catalogue), for recordings and schedules alike.
 */
function competitionBlocked<R extends WatchRow>(index: Watches<R> | null | undefined, guard: Guard | null | undefined, { schedules = [], due: dueMap = null, now, known = () => undefined, catalog = null, catalogWords: wordsOf = null }: {
    schedules?: Schedule[] | undefined; due?: Map<string, unknown> | null | undefined; now: number; known?: ((id: string) => ShownItem | null | undefined) | undefined;
    catalog?: ((id: string) => CatalogRow | null | undefined) | null | undefined; catalogWords?: ((prefixes: string[]) => string[] | null | undefined) | null | undefined;
} = {} as { now: number }): boolean {
    if (!index || !guard) return false;
    const prefixes = guard.prefixes || [];
    const ahead = (id: string) => upcoming(id, now, known(id), catalog);
    const byGame = new Map([...index.byGame].filter(([id]) => !ahead(id)));
    const unnamed = guard.exclude ? index.unnamed.filter(r => !(guard.exclude as (title: string) => boolean)(String(r.title || ''))) : index.unnamed;
    const pending = dueMap || dueLinked(schedules, index, now);
    if ([...pending.keys()].some(id => prefixes.some(p => String(id).startsWith(p)) && !ahead(id))) return true;
    let extra: string[] = [];
    // the catalogue's team names, except where the guard names its own words only (F1_SEASON: drivers are no title test)
    if (guard.catalogAliases !== false) { try { extra = typeof wordsOf === 'function' ? wordsOf(prefixes) || [] : []; } catch { extra = []; } }
    const words = [...new Set([...(guard.words || []), ...extra])];
    const fits = guard.calendarTitles ? f1TitleFits(guard.calendar as CalendarRace[] | null | undefined) : null;
    return sportFrontBanners.competitionUnwatched({ ...index, byGame, unnamed } as unknown as Parameters<typeof sportFrontBanners.competitionUnwatched>[0], { ...guard, words, fits } as unknown as Parameters<typeof sportFrontBanners.competitionUnwatched>[1]);
}

/** The account's active schedules (recordingsDb). Throws when they cannot be read: callers fail closed. */
function readSchedules(): Schedule[] { return recordingsDb.scheduled.listUpcoming() as Schedule[]; }

export {
    active, stopOfRow, due, dueLinked, stateOf, cardSchedules, upcoming, catalogRow, catalogNames, catalogWords,
    enriched, competitionBlocked, F1_SEASON, rivalSeries, f1TitleFits, readSchedules, gameOf
};
