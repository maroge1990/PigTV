import * as sportCards from './sportCards.mts';
import * as sportsDashboard from './sportsDashboard.mts';
import * as sqlite from '../db/sqlite.mts';
import type { Db } from '../db/types.mts';
import type { Snapshot } from './sportsScoresEspn.mts';
/**
 * #272 (batch D, owner's call of 11 Nov 2026): a sport page's games take their STATE (status, detail, score) from the
 * score collector's store, as the front page does, so for the same account at the same moment a game reads the same on
 * both. The page's own ESPN answer (its cache) keeps everything else, and is account-independent: this account's view
 * is laid over it per request, after the cache.
 *
 * - The account's score delay (C-O `scoreDelaySeconds`, the front page's) picks the snapshot: the newest at or before
 *   now − delay (sportsDashboardStore.delayed), as the front's card.
 * - A snapshot is used only while it is fresh by the front's rule (confirmed within delay + 2 min), or once final; else,
 *   and whenever the collector holds nothing for the game (collector off, a league or game it does not hold, the first
 *   minutes after start, a 429 cooldown aging it), the page keeps its own answer, exactly as before.
 * - Hiding scores is not applied here: the front leaves scores out when the household's spoiler-free switch is on, and
 *   the pages always send them and the client hides them by that same switch (C-P, C-Q, C-T), unchanged.
 *
 * deps(userId, now) -> { state(cardId) -> { snapshot } | null, event(cardId) -> { snapshot } | null, covered(league) -> boolean,
 * delay } or { delay } with the collector off (0999). `delay`: the account's score delay in seconds (#328: the Events page shows its own
 * read from at least that long ago while the event is on). `event`: a tennis, golf, UFC or racing card (#297), whose snapshot has no page facts (its
 * state is already the Events page's word, C-V), fresh by the front's rule for those leagues (a break, polled every
 * BREAK_POLL, stays fresh that much longer).
 * `covered`: the collector has wholly answered the league's window within the last 30 minutes, so a page need not
 * re-read ESPN's scoreboard every 2 minutes while a game is on (its state comes from here).
 */
const FRESH_ALLOWANCE_MS = 120000; // sportCards.buildDashboard's
const COVERED_MS = 30 * 60000;

export interface Seen { snapshot: Snapshot; observedAt: number }
/** `state`, `event` and `covered` are absent while the collector is off or its store cannot open. */
export interface StateDeps {
    state?: (cardId: string | null | undefined) => Seen | null;
    event?: (cardId: string | null | undefined) => Seen | null;
    covered?: (league: string) => boolean;
    delay: number;
}

/**
 * 0999 (Codex round 2 on 0998, M3): the account's saved score delay in seconds (C-O `scoreDelaySeconds`), read whether
 * or not the collector runs (its preferences are the dashboard store's tables, there either way); 90, the default,
 * when they cannot be read.
 */
function delayOf(userId: unknown): number {
    try {
        const d = sportsDashboard.store().preferences(userId as number).scoreDelaySeconds;
        return Number.isFinite(d) && d >= 0 ? d : 90;
    } catch { return 90; }
}

function deps(userId: unknown, now = Date.now()): StateDeps {
    const dashboard = sportsDashboard;
    // M3: with the collector off there is no state to take, but the Events page still shows its own read the delay old
    if (!dashboard.collectorEnabled()) return { delay: delayOf(userId) };
    let store: ReturnType<typeof dashboard.store>;
    try { store = dashboard.store(); } catch { return { delay: 90 }; }
    const delay = delayOf(userId);
    const state = (cardId: string | null | undefined): Seen | null => {
        if (!cardId) return null;
        let seen;
        try { seen = store.delayed(cardId, now, delay); } catch { return null; }
        if (!seen?.data?.espn) return null; // nothing yet, or a snapshot stored before the page facts were kept
        const fresh = now - seen.observedAt <= delay * 1000 + FRESH_ALLOWANCE_MS;
        return fresh || seen.data.state === 'finished' ? { snapshot: seen.data, observedAt: seen.observedAt } : null;
    };
    // #297: the Events page's cards (sportIndividual), fresh as the front reads them (sportCards.buildDashboard)
    const event = (cardId: string | null | undefined): Seen | null => {
        if (!cardId) return null;
        let seen;
        try { seen = store.delayed(cardId, now, delay); } catch { return null; }
        const s = seen?.data?.state;
        if (typeof s !== 'string' || s === 'unknown') return null;
        const allowance = s === 'break' ? sportCards.BREAK_POLL + FRESH_ALLOWANCE_MS : FRESH_ALLOWANCE_MS;
        const fresh = now - seen!.observedAt <= delay * 1000 + allowance;
        return fresh || s === 'finished' ? { snapshot: seen!.data, observedAt: seen!.observedAt } : null;
    };
    const covered = (league: string) => {
        try {
            const row = (sqlite.getDb() as Db).prepare<[string], { observed_at: number }>('SELECT observed_at FROM sports_dashboard_coverage WHERE league = ?').get(league);
            return Boolean(row) && now - row!.observed_at <= COVERED_MS;
        } catch { return false; }
    };
    return { state, event, covered, delay };
}

/** The score of `side` ('home' | 'away') in a snapshot, as a page's string, or null. */
function scoreOf(snapshot: Snapshot, side: 'home' | 'away' | null) {
    const i = (snapshot.espn?.sides || []).indexOf(side);
    const v = i >= 0 && Array.isArray(snapshot.scores) ? snapshot.scores[i] : null;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** ESPN's status as a page's detail function reads it (`c.status`), rebuilt from the snapshot's page facts. */
function competitionOf(snapshot: Snapshot) {
    const e: Partial<NonNullable<Snapshot['espn']>> = snapshot.espn || {};
    return { status: { type: { shortDetail: e.detail || undefined }, displayClock: e.clock ?? undefined, period: e.period ?? undefined } };
}

/**
 * #297: how far on a status word is: 0 before (scheduled), 1 on (live, a break, suspended in play), 2 over (done,
 * finished, postponed, cancelled); null for a word with no place (unknown). The F1, Cricket and Events pages compare the
 * collector's word for the account with their own read's: further on means their read is older than the collector's,
 * so they renew it (sportPageCache.renew) before showing the collector's word; behind means their read is newer than
 * the account's delayed view, so they show the collector's word without what belongs to the later state (a result).
 */
const RANK = { scheduled: 0, live: 1, break: 1, suspended: 1, done: 2, finished: 2, postponed: 2, cancelled: 2 };
const rank = (word: string) => (Object.hasOwn(RANK, word) ? RANK[word as keyof typeof RANK] : null);

/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { deps };
const depsExport = (...args: Parameters<typeof deps>) => stubs.deps(...args);
export {
    depsExport as deps, delayOf, scoreOf, competitionOf, rank, FRESH_ALLOWANCE_MS, COVERED_MS
};
