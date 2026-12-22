import * as sportPagePrefs from './sportPagePrefs.mts';
import * as recordingsDb from '../db/recordingsDb.mts';
import * as sportDue from './sportDue.mts';
import * as recordingRules from './recordingRules.mts';
import * as sportFrontBanners from './sportFrontBanners.mts';
import * as sportFront from './sportFront.mts';
import * as sportPageEvents from './sportPageEvents.mts';
import * as sportsFixtures from './sportsFixtures.mts';
import * as sportPageF1 from './sportPageF1.mts';
import * as sportPeriods from './sportPeriods.mts';
import type { ScheduleRow } from './sportFront.mts';
import type { CatalogRow, CatalogNames, CatalogWords } from './sportFrontBanners.mts';
import type { F1Spans, WatchIndex, WatchRow, WatchTarget } from './sportWatchState.mts';

type Raw = any; // a sport page's answer (built from an untrusted feed), checked where it is read

export type PageKind = 'league' | 'nfl' | 'f1' | 'cricket' | 'events';
export type Rec = 'unwatched' | 'partial' | 'will' | null;
interface Rule { kind?: string | undefined; enabled?: unknown; gameId?: string | null | undefined }
/** What the states of one account are judged from (sourcesFor). */
export interface RecSources {
    spoilerFree?: boolean | undefined;
    rows: WatchRow[] | null;
    schedules?: ScheduleRow[] | null | undefined;
    rules?: Rule[] | undefined;
    catalog?: CatalogRow | null | undefined;
    catalogNames?: CatalogNames | null | undefined;
    catalogWords?: CatalogWords | null | undefined;
}
interface RecContext {
    index: WatchIndex | null;
    will: Map<string, (number | null)[]>;
    due: ReturnType<typeof sportDue.dueLinked>;
    now: number;
    banners: typeof sportFrontBanners;
    schedules: ScheduleRow[];
    catalog: CatalogRow | null;
    catalogNames: CatalogNames | null;
    catalogWords: CatalogWords | null;
}
/** One item of an answer that can carry a `rec`. */
interface Entry {
    item: Raw;
    period: string | null | undefined;
    card: string | null | undefined;
    status: string;
    names?: string[] | undefined;
    f1?: F1Spans | undefined;
    clear(item: Raw): Raw;
}
/**
 * #377 (round 50, C-AA): a sport page's per-account recording state and spoilers, laid over the shared (cached) page at
 * the route layer, never kept with it.
 *
 *   items    each game, session, match or event with a C-R card id gains `rec`: "unwatched" | "partial" (this login's
 *            recordings of it, matched as the front page's banners match them: sportWatchState.watchOf) | "will" (an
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
const RANK: Record<string, number> = { unwatched: 3, partial: 2, will: 1 };
const BLOCKING = new Set(['unwatched', 'partial']);
const strongest = (list: Rec[]) => list.reduce((best: Rec, r: Rec) => ((RANK[r!] || 0) > (RANK[best!] || 0) ? r : best), null);
const DAY_MS = 24 * 3600 * 1000;

/** The sources for one account: { spoilerFree, rows, schedules, rules } (rows null when the recordings cannot be read). */
function sourcesFor(userId: number): RecSources {
    let spoilerFree = false;
    try { spoilerFree = sportPagePrefs.follows(userId).spoilerFree === true; } catch { spoilerFree = false; }
    let rows: WatchRow[] | null = null, schedules: ScheduleRow[] | null = [], rules: Rule[] = [];
    try { rows = recordingsDb.recordings.watchRows(userId) as WatchRow[]; } catch (err) { console.warn('[Sports] page recordings unreadable, results withheld:', (err as Error).message); }
    // Codex round 7 on main (medium): schedules that cannot be read are an unknown watch state, never none
    try { schedules = sportDue.readSchedules() as ScheduleRow[]; } catch (err) { console.warn('[Sports] page schedules unreadable, results withheld:', (err as Error).message); schedules = null; }
    try { rules = recordingRules.list() as Rule[]; } catch { rules = []; }
    return { spoilerFree, rows, schedules, rules, catalog: sportDue.catalogRow, catalogNames: sportDue.catalogNames,
        catalogWords: sportDue.catalogWords };
}

/** The context the item and period states come from. */
function contextOf({ rows, schedules = [], rules = [], catalog = null, catalogNames = null, catalogWords = null }: RecSources, now: number): RecContext {
    const banners = sportFrontBanners;
    const index = rows ? banners.watchIndex(rows) : null;
    const will = new Map<string, (number | null)[]>(); // card id -> [program_start]
    for (const s of schedules || []) {
        const game = s?.gameId ?? s?.sport_game_id;
        // Codex round 2 on r50-mainfix (medium): never one past its effective stop (sportDue.active)
        if (!game || !['scheduled', 'waiting'].includes(s.status) || !sportDue.active(s, now)) continue;
        if (!will.has(game)) will.set(game, []);
        will.get(game)!.push(Number.isFinite(s.program_start) ? s.program_start : null);
    }
    for (const r of rules || []) if (r?.kind === 'game' && r.enabled && r.gameId && !will.has(r.gameId)) will.set(r.gameId, [null]);
    // Codex round 7 on main: the games with a due schedule linked by game id and no recording of it (sportDue, shared
    // with the front page's banners and cards)
    const due = sportDue.dueLinked(schedules, index, now);
    return { index, will, due, now, banners, schedules: schedules || [], catalog, catalogNames, catalogWords };
}

const HOUR_MS = 3600 * 1000;
/**
 * Codex review of round 50 (high): an item as the banners match it (sportWatchState.watchOf's target, as gameEvent
 * builds one): its card id, its channels and, as C-R's annotateRecordings finds it, the schedule recording it on one
 * of them (`card.recording.scheduleId`), its airing (start, end) and its sides' names, so an untagged guide recording of
 * it (no game id) counts, as on the front page's banners.
 */
function targetOf(x: Entry, ctx: RecContext) {
    const it = x.item || {};
    const channels = Array.isArray(it.channels) ? it.channels : [];
    const start: number | null = Number.isFinite(it.start) ? it.start : null;
    const end: number | null = Number.isFinite(it.end) && start !== null && it.end > start ? it.end : null;
    const card: NonNullable<WatchTarget['card']> = { id: x.card!, channels };
    if (channels.length && start !== null && ctx.schedules.length) {
        const pseudo: Parameters<typeof sportFront.annotateRecordings>[0][number] = { id: x.card!, channels, events: [{ start, end: end ?? start + 4 * HOUR_MS }] };
        // only schedules not past their effective stop mark the card (sportDue.active), as the all-schedules check
        const live = ctx.schedules.filter(r => sportDue.active(r, ctx.now));
        sportFront.annotateRecordings([pseudo], live.map(r => ({ ...r, gameId: r.gameId ?? r.sport_game_id ?? null })));
        if (pseudo.recording) card.recording = pseudo.recording;
    }
    // Codex round 4: through the one target enrichment C-Z's banners and C-R's cards use (the catalogue's side names)
    return sportDue.enriched({ id: x.card!, card, start, end, status: x.status || null, names: x.names || [], ...(x.f1 ? { f1: x.f1 } : {}) } as WatchTarget,
        ctx.catalogNames || (() => []));
}

/** An item's state (`x`: a KINDS entry): this login's recordings of it, matched as the banners match them. */
function recOf(x: Entry, ctx: RecContext): Rec {
    if (!x?.card || !ctx.index) return null;
    const state = ctx.banners.watchOf(ctx.index, targetOf(x, ctx), ctx.now).state;
    if (BLOCKING.has(state)) return state as Rec;
    // every active schedule of a begun item, linked and due or matched to its card, each on its own (sportDue.stateOf)
    if (started(x.status)) {
        const more = sportDue.stateOf(state, targetOf(x, ctx), ctx);
        if (BLOCKING.has(more)) return more as Rec;
    }
    return ctx.will.has(x.card) ? 'will' : null;
}

// the names a recording's title may call a side by (as the banners' ladders: teamAliases, nflAliases)
const sideNames = (t: Raw, fallback?: string | null): string[] => (t ? sportFrontBanners.teamAliases({ ...t, displayName: t.name, shortDisplayName: t.full,
    abbreviation: t.abbr }) : fallback ? [fallback] : []);
const leagueNames = (a: Raw, g: Raw) => [...new Set([g.home, g.away].flatMap(s => sideNames(a.teams?.[s?.id], s?.abbr)))];
const nflNames = (a: Raw, g: Raw) => [...new Set([g.home, g.away].flatMap(s => (a.teams?.[s?.abbr]
    ? sportFrontBanners.nflAliases(a.teams[s.abbr]) : [])))];
const cricketNames = (m: Raw) => [...new Set(((m.teams || []) as Raw[]).flatMap(t => sideNames(t && { ...t, full: null }, null)))];
const f1Spans = (a: Raw): F1Spans => ({ spans: ((a.weekend?.sessions || []) as Raw[]).filter(s => Number.isFinite(s.start))
    .map(s => [s.start, Number.isFinite(s.end) ? s.end : s.start + 2 * HOUR_MS]) });

/** An event's state within [from, to): its recordings whose airing starts there, else a schedule for it starting there. */
function recIn(card: string | null | undefined, from: number, to: number, ctx: RecContext): Rec {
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
const started = (status: string) => ON.has(status) || OVER.has(status);

/** Items of one answer, by kind: [{ item, period, card, status, clear(item) }] (clear: the item without its result). */
const KINDS: Record<string, (a: Raw) => Entry[]> = {
    league: (a) => ((a.rounds || []) as Raw[]).flatMap(r => ((r.games || []) as Raw[]).map(g => ({ item: g, period: r.key, card: g.card, status: g.status, names: leagueNames(a, g),
        clear: (x: Raw) => ({ ...x, home: { ...x.home, score: null }, away: { ...x.away, score: null } }) }))),
    nfl: (a) => ((a.weeks || []) as Raw[]).flatMap(w => ((w.games || []) as Raw[]).map(g => ({ item: g, period: w.key, card: g.card, status: g.status, names: nflNames(a, g),
        clear: (x: Raw) => ({ ...x, home: { ...x.home, score: null }, away: { ...x.away, score: null }, situation: null }) }))),
    f1: (a) => ((a.weekend?.sessions || []) as Raw[]).map(s => ({ item: s, period: s.id, card: s.card, status: s.status, f1: f1Spans(a), clear: (x: Raw) => ({ ...x, top: null }) })),
    cricket: (a) => [
        ...(a.lead ? [{ item: a.lead, period: null, card: a.lead.card, status: a.lead.status, names: cricketNames(a.lead),
            clear: (x: Raw) => ({ ...x, innings: (x.innings || []).map(() => []), summary: null, crease: null }) }] : []),
        ...((a.series?.matches || []) as Raw[]).map(m => ({ item: m, period: m.id, card: m.card, status: m.status, clear: (x: Raw) => ({ ...x, result: null }) })),
        ...((a.others || []) as Raw[]).map(m => ({ item: m, period: null, card: m.card, status: m.status, names: cricketNames(m), clear: (x: Raw) => ({ ...x, scores: null, line: null }) }))],
    events: (a) => ((a.events || []) as Raw[]).map(e => ({ item: e, period: null, card: e.id, status: e.status, names: e.name ? [e.name] : [], clear: (x: Raw) => clearEvent(x) }))
};

/**
 * An event without its results: sportPageEvents' delayed view (withoutResults), so both withheld paths agree: sets,
 * winners, positions, scores to par, bout results; a tennis player nameless unless known before any result (#377:
 * sportIndividual.knownBefore, never "the draw's first round present"); `followed` only names still shown; and
 * `resultsWithheld: true`.
 */
function clearEvent(e: Raw) {
    return sportPageEvents.withoutResults(e);
}

/** Puts each item back where it came from (items are replaced by identity). */
function rebuild(kind: string, a: Raw, swap: Map<Raw, Raw>): Raw {
    const s = (x: Raw) => swap.get(x) || x;
    switch (kind) {
        case 'league': return { ...a, rounds: (a.rounds as Raw[]).map(r => ({ ...r, games: r.games.map(s) })) };
        case 'nfl': return { ...a, weeks: (a.weeks as Raw[]).map(w => ({ ...w, games: w.games.map(s) })) };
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
const object = (v: Raw) => v && typeof v === 'object' && !Array.isArray(v);
function protect(kind: string, out: Raw): Raw {
    const o = { ...out };
    if (kind === 'league' && object(o.standings)) o.standings = { groups: [], hidden: true };
    if (kind === 'nfl') {
        if (object(o.standings)) o.standings = { divisions: [], conferences: [], ...('focus' in o.standings ? { focus: o.standings.focus } : {}), hidden: true };
        const side = (s: Raw) => (object(s) && 'record' in s ? { ...s, record: null } : s);
        o.weeks = ((o.weeks || []) as Raw[]).map(w => ({ ...w, games: ((w.games || []) as Raw[]).map(g => ({ ...g, home: side(g.home), away: side(g.away) })) }));
    }
    if (kind === 'f1') {
        if (object(o.results)) o.results = { kind: o.results.kind ?? null, title: o.results.title ?? null, date: o.results.date ?? null, rows: [], hidden: true };
        if (object(o.standings)) o.standings = { afterRound: o.standings.afterRound ?? null, drivers: [], constructors: [], hidden: true };
        if (Array.isArray(o.drivers)) o.drivers = [...o.drivers].sort((a: Raw, b: Raw) => String(a?.name || '').localeCompare(String(b?.name || '')));
    }
    if (kind === 'cricket') {
        if (object(o.series)) o.series = { ...o.series, matches: ((o.series.matches || []) as Raw[]).map(m => ({ ...m, result: null })), hidden: true };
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
function competitionOf(kind: string, a: Raw) {
    const B = sportFrontBanners;
    if (kind === 'nfl') {
        const year = Number(a.season?.year);
        return { prefixes: ['espn:football/nfl:'], words: ['NFL', 'National Football League', ...Object.values(a.teams || {}).flatMap(B.nflAliases)],
            since: Number.isInteger(year) ? Date.UTC(year, 6, 1) : null };
    }
    if (kind === 'league') {
        const paths = ([] as string[]).concat((sportsFixtures.ESPN_LEAGUE_PATHS as Record<string, string | string[]>)[a.league] || []);
        return { prefixes: paths.map(p => `espn:${p}:`), since: null,
            words: Object.values<Raw>(a.teams || {}).flatMap(t => B.teamAliases({ ...t, displayName: t.name, shortDisplayName: t.full, abbreviation: t.abbr })) };
    }
    if (kind === 'f1') {
        const start = ((a.weekend?.sessions || []) as Raw[]).map(s => s.start).find(Number.isFinite);
        // Codex sign-off (medium): an untagged title counts only when it names F1 itself ("Grand Prix" or "GP" alone is
        // every series': "MotoGP: Qatar Grand Prix - Race"), and never when it names another series (OTHER_SERIES)
        // round 6: the one F1 season classifier, C-Z's F1 banner's too (sportDue.F1_SEASON)
        const { F1_SEASON } = sportDue;
        return { prefixes: ['espn:racing/f1:'], words: F1_SEASON.words, since: Number.isFinite(start) ? Date.UTC(new Date(start).getUTCFullYear(), 0, 1) : null,
            exclude: F1_SEASON.exclude, catalogAliases: F1_SEASON.catalogAliases, calendarTitles: F1_SEASON.calendarTitles,
            calendar: sportPageF1.facts(a)?.calendar || [] }; // round 8: this page's own calendar
    }
    return null;
}

function seasonBlocked(kind: string, answer: Raw, entries: Entry[], ctx: RecContext) {
    const guard = competitionOf(kind, answer);
    if (!guard || !ctx.index) return false;
    // Codex round 5: the one competition-wide guard C-Z's banners use too (sportDue.competitionBlocked): what is left out
    // as not begun by sportDue.upcoming alone, and the catalogue's names of every team, whatever period is returned
    const status = new Map(entries.filter(x => x.card).map(x => [x.card, { status: started(x.status) ? 'begun' : 'scheduled', start: x.item?.start }]));
    return sportDue.competitionBlocked(ctx.index, guard, { due: ctx.due, now: ctx.now, known: (id: string) => status.get(id),
        catalog: ctx.catalog, catalogWords: ctx.catalogWords });
}

/**
 * The answer of page `kind` ('league' | 'nfl' | 'f1' | 'cricket' | 'events') for an account: `sources` as sourcesFor
 * gives them. Pure. An unavailable page is returned as it is.
 */
function apply(kind: string, answer: Raw, sources: RecSources, now = Date.now()): Raw {
    if (!answer || answer.available !== true || !KINDS[kind]) return answer;
    const ctx = contextOf(sources, now);
    const unknown = !ctx.index || sources.schedules === null;
    const entries = KINDS[kind]!(answer).map(x => ({ ...x, rec: unknown ? null : recOf(x, ctx) }));
    const blocked = entries.filter(x => BLOCKING.has(x.rec!) && started(x.status));
    const reason = unknown ? 'unknown' : sources.spoilerFree ? 'spoilerFree' : blocked.length || seasonBlocked(kind, answer, entries, ctx) ? 'unwatched' : null;
    const all = reason === 'spoilerFree' || reason === 'unknown';
    const swap = new Map(entries.map(x => {
        const hidden = reason && (all || blocked.includes(x));
        return [x.item, { ...(hidden ? x.clear(x.item) : x.item), rec: x.rec }];
    }));
    let out = rebuild(kind, answer, swap);
    // #377 (Codex round 1 on 0997, M1): the events page's strip again from the events as hidden: its event was chosen
    // by `followed`, which named a player still in (the tournament where a followed player is in the final)
    if (kind === 'events' && reason && 'periodEvent' in out) out = { ...out, ...sportPeriods.eventsStrip(out) };
    // the periods: the strongest of their items', or (a period of one event) its recordings in the period's time
    if (Array.isArray(out.periods)) {
        const event = kind === 'events' ? ((out.events || []) as Raw[]).find(e => e.id === out.periodEvent) : kind === 'cricket' && !((out.series?.matches || []) as Raw[]).some(m => (out.periods as Raw[]).some(p => p.key === m.id)) ? out.lead : null;
        out.periods = out.periods.map((p: Raw, i: number, list: Raw[]) => {
            let rec: Rec;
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
        if (kind === 'events') out.events = (out.events as Raw[]).map(e => (all || blocked.some(x => x.card === e.id) ? { ...e, hidden: true } : e));
    }
    return out;
}

/** The answer for the signed-in account `userId` (the route layer). */
function forUser(kind: string, answer: Raw, userId: number, now = Date.now()): Raw {
    if (!answer || answer.available !== true) return answer;
    return apply(kind, answer, sourcesFor(userId), now);
}

export {
    apply, forUser, sourcesFor, recOf, strongest
};
