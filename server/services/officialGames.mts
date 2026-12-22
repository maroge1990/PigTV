/**
 * #458 (Mark, 22 Dec 2026: "ESPN should initiate when a game is, and who is playing"): what the official fixtures say of a
 * game. They are kept twice: the score collector's catalogue (three days, read often, with the state of play) and the
 * season store (every game to come, read daily). Everything that decides about a game (a recording rule, the recorder's
 * start, Search, the Guide's live marks) asks here, so no two parts go by different answers (Codex on 4.4.0, round 2).
 * Score cards and pages read the collector alone: they show scores.
 *
 * Of a game both hold, the one asked for last (by the requests' own count, not the clock) says when it is, who plays and
 * whether it is off. Being played or over is the collector's word: a season answer undoes it only with a later start
 * (abandoned, and given a new date). A state nobody could read changes nothing, and neither does a game missing from an
 * answer. A game is its ESPN id: two ids are two games, even of the same sides on one day.
 */
import * as sqlite from '../db/sqlite.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as seasonStore from './seasonStore.mts';
import type { CatalogGame } from './sportsDashboardStore.mts';
import type { SeasonRow } from './seasonStore.mts';

const HOUR = 3600e3;
/** How far ahead the collector itself reads often: past it, only the season says whether a game's time is set. */
const OFTEN_MS = 72 * HOUR;
/** A game this long under way is still among the games ahead. */
const BACK_MS = 12 * HOUR;

/** `startKnown` false: listed, but its time (or a side) is not settled: nothing new is booked from it. */
export interface OfficialGame extends Omit<CatalogGame, 'finishedAt' | 'observedAt'> { state: string; startKnown: boolean }

const isOff = (state: string | null | undefined): boolean => state === 'postponed' || state === 'cancelled';
const toCome = (state: string): boolean => isOff(state) || state === 'scheduled' || state === 'unknown';

const UNKNOWN = { state: 'unknown', asked: 0 };
function decide(c: CatalogGame | null, { state: played, asked }: typeof UNKNOWN, s: SeasonRow | null | undefined, now: number): OfficialGame {
    const season = (): Pick<OfficialGame, 'title' | 'competitors'> => JSON.parse(s!.data);
    if (!c) return { ...season(), id: s!.id, league: s!.league, start: s!.start, state: s!.state, startKnown: Boolean(s!.settled) };
    const { observedAt: _, finishedAt: __, ...game } = c;
    if (!s) return { ...game, state: played, startKnown: true };
    const newer = s.asked > asked;
    if (!toCome(played) && !(newer && s.start > c.start)) return { ...game, state: played, startKnown: true };
    const [state, other] = newer ? [s.state, toCome(played) ? played : 'unknown'] : [played, s.state];
    // a team's schedule can bring the collector a game weeks ahead, its time not set
    const open = !s.settled && s.start === c.start && c.start > now + OFTEN_MS;
    return { ...game, ...(newer ? season() : {}), start: newer ? s.start : c.start, state: state === 'unknown' ? other : state,
        startKnown: newer ? Boolean(s.settled) || (s.start === c.start && !open) : !open };
}

/** One game by its id, or null when neither store has it. */
function game(id: string | null | undefined, now = Date.now()): OfficialGame | null {
    if (!id) return null;
    const store = sportsDashboard.store(), c = store.game(id), s = seasonStore.rowsOf([id])[0];
    return c || s ? decide(c, store.facts(id).get(id) || UNKNOWN, s, now) : null;
}

/** What the fixtures last said of a game's state; null when they do not have it (or cannot be read). */
function stateOf(id: string | null | undefined): string | null {
    try { return game(id)?.state ?? null; } catch { return null; }
}

/**
 * The games of both, from half a day back to `aheadMs` ahead (and all else the collector holds): what a guide listing is
 * joined to. One that is off is among them, so its listing is not taken for a game nobody knows; one whose time is not
 * settled only with `open`.
 */
function games(now: number, aheadMs: number, { open = false } = {}): OfficialGame[] {
    const store = sportsDashboard.store(), catalogue = store.catalog(), facts = store.facts();
    const held = new Set(catalogue.map(g => g.id)), season = new Map(seasonStore.rowsOf([...held]).map(r => [r.id, r]));
    const out = catalogue.map(g => decide(g, facts.get(g.id) || UNKNOWN, season.get(g.id), now));
    for (const s of seasonStore.rowsBetween(now - BACK_MS, now + aheadMs)) {
        if (!held.has(s.id)) out.push(decide(null, UNKNOWN, s, now));
    }
    return out.filter(g => open || g.startKnown || isOff(g.state));
}

/** Another number each time either store has a game, a start or an on/off it had not: a list made from the fixtures is out of date then. */
function revision(): number {
    try { return sqlite.getDb().prepare<[], { n: number }>("SELECT n FROM sport_counters WHERE name = 'revision'").get()?.n ?? 0; } catch { return 0; } // nothing stored yet
}

/** `heard({ on, appeared })`, once stored: a game is off, or is on again or at another time (`on`); `appeared`: ids new to the collector. */
type Heard = (news: { on: boolean; appeared: string[] }) => void;
function onChange(heard: Heard): void {
    sportsDashboard.onOff(({ resumed, appeared }) => heard({ on: resumed, appeared }));
    seasonStore.onChange(() => heard({ on: true, appeared: [] }));
}

export { game, stateOf, games, isOff, revision, onChange };
