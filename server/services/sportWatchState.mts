/**
 * Which of a login's recordings are of a game, and how much of it they have watched: what the Sport pages hold results,
 * scores and ladders back by (the front page's banners and cards, the sport pages, sportDue).
 */
import * as sportsClassify from './sportsClassify.mts';
import * as sportFront from './sportFront.mts';
import * as sportDue from './sportDue.mts';
import { norm } from './sportTeamSchedule.mts';
import type { Card, CardChannel } from './sportFront.mts';

/** A recording row, as recordingsDb.recordings.watchRows gives it. */
export interface WatchRow {
    id: number;
    scheduled_id: number | null;
    status: string;
    part: number | null;
    title: string | null;
    duration_sec: number | null;
    started_at: number | null;
    ended_at: number | null;
    source_id: number;
    channel_item_id: string;
    gameId: string | null;
    channel_stable_id: string | null;
    program_start: number | null;
    program_end: number | null;
    program_end_original: number | null;
    position_sec: number;
    watched: boolean;
}
export interface WatchIndex {
    byGame: Map<string, WatchRow[]>;
    bySchedule: Map<number, WatchRow[]>;
    unnamed: WatchRow[];
    guideNamed: WatchRow[];
}
export interface F1Spans { spans?: number[][] | undefined; wide?: boolean | undefined }
/** What a game's recordings are matched to. */
export interface WatchTarget {
    id: string;
    card?: (Pick<Card, 'id' | 'channels' | 'slots' | 'recording'>) | null | undefined;
    start: number;
    end?: number | null | undefined;
    status?: string | null | undefined;
    names?: string[] | undefined;
    sides?: string[][] | null | undefined;
    f1?: F1Spans | undefined;
    fromSchedule?: boolean | undefined;
}
export interface Watch {
    state: 'none' | 'unwatched' | 'partial' | 'watched';
    recordingId: number | null;
    positionSec: number | null;
    durationSec: number | null;
}

const HOUR_MS = 3600000;
const F1_TITLE_WORDS = ['formula 1', 'formula one', 'f1', 'grand prix'];

/**
 * Recording rows (as recordingsDb.recordings.watchRows gives them), failed ones left out: by the game they record, by
 * their schedule, and those that name no game (a guide recording, matched to a game by its airing).
 */
function watchIndex(rows: WatchRow[] | null | undefined): WatchIndex {
    const byGame = new Map<string, WatchRow[]>(), bySchedule = new Map<number, WatchRow[]>(), unnamed: WatchRow[] = [], guideNamed: WatchRow[] = [];
    const add = <K,>(map: Map<K, WatchRow[]>, key: K, r: WatchRow) => { if (!map.has(key)) map.set(key, []); map.get(key)!.push(r); };
    for (const r of rows || []) {
        if (!r || r.status === 'failed') continue;
        if (r.gameId) add(byGame, r.gameId, r); else unnamed.push(r);
        if (String(r.gameId || '').startsWith('guide:')) guideNamed.push(r); // Codex 504 round 2: heldFor
        if (r.scheduled_id !== null && r.scheduled_id !== undefined) add(bySchedule, r.scheduled_id, r);
    }
    return { byGame, bySchedule, unnamed, guideNamed };
}

const GAME_HOURS = 4; // a game with no end of its own: the airing it may be in (generous: more recordings match, fewer spoilers)
/** A recording row's airing: its schedule's guide slot, else when it ran. */
function airingOf(r: WatchRow, now: number): { start: number; end: number } | null {
    const start = Number.isFinite(r.program_start) ? r.program_start : r.started_at;
    const end = Number.isFinite(r.program_end_original) ? r.program_end_original! : Number.isFinite(r.program_end) ? r.program_end!
        : Number.isFinite(r.ended_at) ? r.ended_at! : Number.isFinite(r.started_at) && Number.isFinite(r.duration_sec) ? r.started_at! + r.duration_sec! * 1000 : now;
    return Number.isFinite(start) ? { start, end: Math.max(end, start!) } as { start: number; end: number } : null;
}

/**
 * Codex round 1 (high): a recording naming no game is the game's when it is the schedule C-R matched to the game's card
 * (`card.recording.scheduleId`), or its airing overlaps the game's on one of the card's channels (as C-R's
 * annotateRecordings), or, for a game with no card, overlaps the game's time with a title naming one of its sides.
 * 1.6.1 (#377, A8): one found only by a title naming one side of a game known by side (titleSides) still counts for the
 * watch state, but is never the game's recording: its id goes in `oneSide` (a Set) when one is given.
 */
function unnamedFor(index: WatchIndex, { card, start, end, names, sides, f1 }: WatchTarget, now: number, oneSide: Set<number> | null = null) {
    const { onChannel } = sportFront;
    const channels: CardChannel[] = card ? (Array.isArray(card.slots) && card.slots.length ? card.slots : card.channels || []) : [];
    const gameEnd = Number.isFinite(end) && end! > start ? end! : start + GAME_HOURS * HOUR_MS;
    // Codex sign-off round 11 (high): two-letter codes ("GB") count, as whole words
    const keys = (names || []).map(norm).filter(k => k.length >= 2);
    return index.unnamed.filter(r => {
        const a = airingOf(r, now);
        if (!a || !Number.isFinite(start)) return false;
        const onCh = channels.some(c => {
            if (!onChannel(c, r)) return false;
            const cEnd = c.guideEnd ?? c.end;
            return Number.isFinite(c.start) && Number.isFinite(cEnd) ? a.start < cEnd! && a.end > c.start! : a.start < gameEnd && a.end > start;
        });
        if (onCh) return true;
        if (f1 && f1Fits(r, f1, a, start, gameEnd)) return true;
        if (!keys.length || !(a.start < gameEnd && a.end > start)) return false;
        const named = titleSides(r.title, keys, sides);
        if (named === 'one' && oneSide) oneSide.add(r.id);
        return named !== 'none';
    });
}

/** A two-sided target's names by side (`sides`: [[names of one], [names of the other]]), normalised; null when not two-sided. */
function sideKeys(sides: unknown): string[][] | null {
    if (!Array.isArray(sides) || sides.length !== 2) return null;
    const out = (sides as unknown[]).map(list => (Array.isArray(list) ? list : []).map(norm).filter(k => k.length >= 2));
    return out.every(l => l.length) ? out : null;
}

/**
 * 1.6.1 (#377, A8): how many of a game's sides a recording's title names: 'none', 'one' or 'both'. `keys` are every name
 * of the target (the catalogue's aliases too, not known by side), `sides` its names by side. A title read as a match-up
 * ("A v B") names both when each of its two sides is a different side of the game (by that side's names, or by a
 * catalogue alias when it names neither by its own); any other title names both when it names each side by its own
 * names. A target not known by side ('both' when the title names any of its names) is read as before.
 */
function titleSides(title: unknown, keys: string[], sides: unknown) {
    const hit = (text: string, list: string[]) => list.some(k => text.includes(` ${k} `));
    const whole = ` ${norm(title)} `;
    if (!hit(whole, keys)) return 'none';
    const bySide = sideKeys(sides);
    if (!bySide) return 'both';
    const extra = keys.filter(k => !bySide[0]!.includes(k) && !bySide[1]!.includes(k));
    const matchup = sportsClassify.parseMatchup(title as string);
    if (matchup) {
        const [x, y] = matchup.map(s => ` ${norm(s.name)} `) as [string, string];
        const can = (text: string, i: number) => hit(text, bySide[i]!) || (!hit(text, bySide[1 - i]!) && hit(text, extra));
        return (can(x, 0) && can(y, 1)) || (can(x, 1) && can(y, 0)) ? 'both' : 'one';
    }
    return hit(whole, bySide[0]!) && hit(whole, bySide[1]!) ? 'both' : 'one';
}

/**
 * Codex 504 rounds 1 and 2 (high): recordings that only hold a game's result back, never its playback: they are not
 * `watch.recordingId`. Over the game's time, a recording naming no game whose title's match-up names a side by another
 * long or short form ("Inter v ..." for ESPN's Internazionale: a final of a competition not followed, from the
 * all-competition schedule, with no card), and a guide recording (`guide:` game id, which no ESPN game carries) whose title
 * names a side by any of its names or forms. Cautious: either side is enough.
 */
function heldFor(index: WatchIndex, { start, end, names }: WatchTarget, now: number) {
    if (!Number.isFinite(start)) return [];
    const gameEnd = Number.isFinite(end) && end! > start ? end! : start + GAME_HOURS * HOUR_MS;
    const keys = (names || []).map(norm).filter(k => k.length >= 2);
    if (!keys.length) return [];
    return [...index.unnamed, ...index.guideNamed].filter(r => {
        const a = airingOf(r, now);
        if (!a || !(a.start < gameEnd && a.end > start)) return false;
        const title = ` ${norm(r.title)} `;
        return (String(r.gameId || '').startsWith('guide:') && keys.some(k => title.includes(` ${k} `))) || clubSidesHit(r.title, names);
    });
}

const F1_GUIDE_WORDS = [...F1_TITLE_WORDS, 'gp', 'formula1'];
const F1_GRACE_MS = 30 * 60 * 1000; // sportPageF1's SESSION_GRACE_MS: an airing may start this far before the session
// a guide recording of F1: its weekend and week. Codex sign-off round 7 (high): the last race's weekend sessions are not
// known once the page has moved on, so five days before (a Friday practice before a Monday race, with margin) count for it
const F1_AFTER_MS = 7 * 24 * HOUR_MS, F1_BEFORE_MS = 5 * 24 * HOUR_MS;
/**
 * Codex sign-off (high): a guide recording naming no game is an F1 session's (`f1: { spans }`, spans every session of
 * its weekend as [start, end]), C-R's channels gone from a finished card, when its title is F1's (F1, Formula 1, Grand
 * Prix, GP) and its airing overlaps the session's (half an hour's grace), or it overlaps no other session of the weekend
 * and began within five days before to a week after the session. Sign-off rounds 3 to 6 (high): titles name places and
 * sessions in too many ways ("Interlagos", "Full Race Replay", "Grand Prix and Quali Replays") for the title to rule a
 * recording out, so only its time does (cautious: a replay counts for every session of its weekend).
 */
function f1Fits(r: WatchRow, f1: F1Spans, a: { start: number; end: number }, start: number, end: number) {
    const title = ` ${norm(r.title)} `;
    if (!F1_GUIDE_WORDS.some(k => title.includes(` ${k} `))) return false;
    // Codex round 7 (medium): never a title naming a rival series ("MotoGP: ... Grand Prix"), as the season guard
    if (sportDue.rivalSeries(r.title)) return false; // round 10: the one shared predicate
    const overlaps = (s: number, e: number) => a.start < e && a.end > s - F1_GRACE_MS;
    if (overlaps(start, end)) return true;
    if ((f1.spans || []).some(([s, e]) => s !== start && overlaps(s!, e!))) return false;
    return a.start >= start - F1_BEFORE_MS && a.start <= end + F1_AFTER_MS;
}

/** Does a guide title's match-up name one of `names` by a long or short form (sportsClassify.clubNameMatch)? */
function clubSidesHit(title: unknown, names: unknown[] | undefined) {
    const classify = sportsClassify;
    const sides = classify.parseMatchup(title as string);
    if (!sides) return false;
    const named = (names || []).map(n => (typeof n === 'string' ? classify.parseSide(n) : null)).filter(Boolean);
    return sides.some(t => named.some(n => classify.clubNameMatch(t, n!)));
}

const NO_WATCH: Readonly<Watch> = Object.freeze({ state: 'none', recordingId: null, positionSec: null, durationSec: null });
/**
 * A game's watch state for this login: none, unwatched (no position), partial (some watched), watched (every part).
 * `target` is `{ id, card, start, end, status, names }` (or a game id alone). A recording C-R says the card has, that has
 * no row here yet (it cannot be resolved), is a part not watched (alone: `unwatched`; beside a watched airing: `partial`):
 * its result is withheld.
 */
function watchOf(index: WatchIndex | null | undefined, target: WatchTarget | string | null | undefined, now = Date.now()): Watch {
    const t = typeof target === 'string' ? { id: target } as WatchTarget : target || {} as WatchTarget;
    if (!index || !t.id) return { ...NO_WATCH };
    const found = new Map<number, WatchRow>();
    for (const r of index.byGame.get(t.id) || []) found.set(r.id, r);
    const scheduleId = t.card?.recording?.scheduleId;
    let fromSchedule = 0;
    if (scheduleId !== null && scheduleId !== undefined) {
        for (const r of index.bySchedule.get(scheduleId) || []) if (!r.gameId || r.gameId === t.id) { found.set(r.id, r); fromSchedule++; }
    }
    // 1.6.1 (#377, A8): a recording found only by a title naming one side counts for the state, never as the one played
    const oneSide = new Set<number>();
    if (Number.isFinite(t.start)) for (const r of unnamedFor(index, t, now, oneSide)) if (!found.has(r.id)) found.set(r.id, r); else oneSide.delete(r.id);
    // Codex sign-off round 7 (high): a race whose weekend's sessions are no longer known (the page moved on to the next
    // weekend): every F1 session recorded by game id in its span counts too (a Friday practice not finished hides it)
    if (t.f1?.wide && Number.isFinite(t.start)) {
        const end = Number.isFinite(t.end) ? t.end! : t.start + GAME_HOURS * HOUR_MS;
        for (const [id, rows] of index.byGame) {
            if (!String(id).startsWith('espn:racing/f1:')) continue;
            for (const r of rows) {
                const a = airingOf(r, now);
                if (a && a.start >= t.start - F1_BEFORE_MS && a.start <= end + F1_AFTER_MS) found.set(r.id, r);
            }
        }
    }
    const list = [...found.values()].sort((a, b) => (a.part ?? 1) - (b.part ?? 1) || a.id - b.id);
    // Codex 504 round 2 (high): recordings that only hold the result back (heldFor) are never the one played
    const holding = heldFor(index, t, now).some(r => !found.has(r.id) && !r.watched);
    // Codex sign-off (high): C-R's recording for the card, begun (the game not scheduled), resolved on its own: no eligible
    // row for its schedule (or none for a recording C-R names without one) is a part not watched, whatever else matched
    const unresolved = Boolean(t.card?.recording) && Boolean(t.status) && t.status !== 'scheduled'
        && (scheduleId !== null && scheduleId !== undefined ? fromSchedule === 0 : !list.length);
    if (!list.length) return unresolved || holding ? { ...NO_WATCH, state: 'unwatched' } : { ...NO_WATCH };
    const anyWatched = list.some(r => r.watched || r.position_sec > 0);
    const state = !unresolved && !holding && list.every(r => r.watched) ? 'watched' : anyWatched ? 'partial' : 'unwatched';
    const first = list.find(r => !oneSide.has(r.id));
    if (!first) return { ...NO_WATCH, state };
    return { state, recordingId: first.id, positionSec: Number.isFinite(first.position_sec) ? first.position_sec : 0,
        durationSec: Number.isFinite(first.duration_sec) ? first.duration_sec : null };
}

/**
 * Codex round 1 (high): a recording this login has not fully watched of the ladder's competition: one naming a game of
 * it (its card id under one of `prefixes`), or one naming no game whose title names one of its teams (`words`). Codex
 * sign-off (high): within the ladder's season (`since`: F1 the last race's calendar year; a team none, sign-off round 3:
 * any age, its season's start not known here); a recording whose time is unknown counts.
 */
function competitionUnwatched(index: WatchIndex, { prefixes = [], words = [], since = null, fits = null }: {
    prefixes?: string[]; words?: unknown[]; since?: number | null; fits?: ((r: WatchRow) => unknown) | null;
}) {
    const keys = words.map(norm).filter(k => k.length >= 2);
    const recent = (r: WatchRow) => { const t = Number.isFinite(r.started_at) ? r.started_at : r.program_start; return !Number.isFinite(t) || !Number.isFinite(since) || t! >= since!; };
    const named = [...index.byGame.entries()].filter(([id]) => prefixes.some(p => String(id).startsWith(p))).flatMap(([, list]) => list);
    // `fits` (sportDue.f1TitleFits): a title the guard's own rule counts beside its words (F1: a calendar race's Grand Prix)
    const titled = index.unnamed.filter(r => { const t = ` ${norm(r.title)} `; return keys.some(k => t.includes(` ${k} `)) || (typeof fits === 'function' && fits(r)); });
    return [...named, ...titled].some(r => !r.watched && recent(r));
}

export { NO_WATCH, watchIndex, watchOf, airingOf, competitionUnwatched, F1_GUIDE_WORDS };
