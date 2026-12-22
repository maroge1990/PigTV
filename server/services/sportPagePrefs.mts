/**
 * #193 (D-41): what each account follows, kept per account (table `sport_follows`), synced to every device signed in
 * to it. A sport (sportCatalog) holds the leagues followed inside it, at least one, in the account's order, and the
 * teams or individuals followed in that sport: each name once, highlighted in every followed league it plays in. The
 * spoiler-free switch is the account's too.
 *
 *   follows(userId)   { spoilerFree, sports: [{ sport, leagues: [league], teams: [name], teamIds: [{ name, espnId, league }] }] }
 *                     (C-U). 1.16.0: `teamIds` says which ESPN team (or teams: one name in two leagues) a followed name is;
 *                     a name without one is matched by name, as before. Additive: older builds ignore the stored field.
 *   get(userId)       the C-P / C-R view the Apple apps up to 90 read: { spoilerFree, sports: [league], teams:
 *                     { [league]: [name] }, following: { F1, NFL } }, the leagues flattened in the account's order and a
 *                     sport's teams listed under each of its leagues. (1161: its write, PUT /api/sports/pages/preferences,
 *                     is retired with the builds that sent it; every save goes through setFollows.)
 *
 * A new account starts with nothing followed. Only the server's owner (the first admin account) takes over what the
 * household followed before 0391 (the 0381 store in `meta`, else the admin follow list), once, on its first read.
 *
 * Kept apart from the settings object: the web saves that whole object back from a copy (#9).
 */
const { getDb } = sqlite;
import { canonicalLeague } from './sportsClassify.mts';
import * as catalog from './sportCatalog.mts';
import * as sqlite from '../db/sqlite.mts';
import * as sportsEvents from './sportsEvents.mts';
import type { Db } from '../db/types.mts';

/** Which ESPN team a followed name is (C-U). `logo` and `shortName` are added by GET (routes/sports.mts), never stored. */
export interface TeamId { name: string; espnId: string; league: string; logo?: string; shortName?: string }
export interface SportFollow { sport: string; leagues: string[]; teams: string[]; teamIds: TeamId[]; idsChosen?: boolean }
export interface FollowState { spoilerFree: boolean; sports: SportFollow[] }
/** C-U's answer: a sport without ids carries no `teamIds`. */
export interface Follows {
    spoilerFree: boolean;
    sports: Array<{ sport: string; leagues: string[]; teams: string[]; teamIds?: TeamId[] }>;
}
/** The C-P / C-R view. */
export interface FollowView {
    spoilerFree: boolean; sports: string[]; teams: Record<string, string[] | undefined>; following: Record<string, string | null>;
}
type CatalogSport = NonNullable<ReturnType<typeof catalog.sport>>;
// eslint-disable-next-line
type Raw = any; // stored or sent JSON, checked where it is read

const HOUSEHOLD_KEY = 'sport_page_prefs'; // the 0381 household store, read once for the owner's migration
const PAGES = ['F1', 'NFL']; // C-P / C-Q: the pages whose followed name `following` carries
const MAX_NAME = 80;
const MAX_SPORTS = 20;
const MAX_TEAMS = 20;
const MAX_TEAM_IDS = 2 * MAX_TEAMS;
const ESPN_ID_RE = /^\d{1,20}$/;

// #195: "UEFA" (one league to 0394) is now the Champions League and the Europa League.
const RENAMED: Record<string, string[] | undefined> = { uefa: ['Champions League', 'Europa League'] };
/** The canonical leagues a stored or sent name stands for: one, or the leagues an old name became. */
function leaguesOf(name: unknown): string[] {
    if (typeof name !== 'string') return [];
    const renamed = RENAMED[name.trim().toLowerCase()];
    if (renamed) return renamed;
    const league = canonicalLeague(name);
    return league ? [league] : [];
}
const cleanName = (name: string) => name.replace(/\s+/g, ' ').trim();
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
function addName(list: string[], name: string) { if (name && !list.some(n => sameName(n, name))) list.push(name); }
const bad = (message: string) => Object.assign(new Error(message), { status: 400 });
const empty = (): FollowState => ({ spoilerFree: false, sports: [] });

// ---- storage ------------------------------------------------------------------------------------

function ensureTable(db: Db) {
    db.exec('CREATE TABLE IF NOT EXISTS sport_follows (user_id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
}
function readRow(db: Db, userId: number): string | null {
    try { return db.prepare<[number], { value: string }>('SELECT value FROM sport_follows WHERE user_id = ?').get(userId)?.value ?? null; }
    catch { return null; } // no table yet (a read-only connection before the first write)
}
/** What decides sport in the guide (sportsEvents): the followed leagues and names, order-free. Null when unreadable. */
function sportKey(state: Raw): string | null {
    try {
        const pairs: string[] = [];
        for (const s of state?.sports || []) for (const l of s.leagues || []) {
            pairs.push(`L:${l}`);
            for (const t of s.teams || []) pairs.push(`T:${l}:${String(t).toLowerCase()}`);
        }
        return [...new Set(pairs)].sort().join('\n');
    } catch { return null; }
}
/** #409: called with an account's id after it stops following a competition or a sport. */
const stopListeners: Array<(userId: number) => unknown> = [];
function onStopped(fn: (userId: number) => unknown) { if (typeof fn === 'function' && !stopListeners.includes(fn)) stopListeners.push(fn); }
function write(db: Db, userId: number, state: FollowState) {
    ensureTable(db);
    let before: string | null = null, stopped = false;
    try {
        const prior = JSON.parse(readRow(db, userId)!);
        before = sportKey(prior);
        // #409: a competition (or a whole sport) no longer followed
        const now = new Set((state?.sports || []).flatMap(s => s.leagues || []));
        stopped = ((prior?.sports || []) as Raw[]).some(s => ((s?.leagues || []) as unknown[]).flatMap(leaguesOf).some(l => !now.has(l)));
    } catch { before = null; }
    db.prepare('INSERT INTO sport_follows (user_id, value) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET value = excluded.value')
        .run(userId, JSON.stringify(state));
    // #409: its team rules' pending bookings there are cancelled (recordingRules listens), once the caller's transaction
    // has committed. A listener, so this module never loads the recording engine (test/module-boundaries.test.js).
    if (stopped) for (const fn of stopListeners) Promise.resolve().then(() => fn(userId))
        .catch(err => console.warn(`[Sport] Bookings for a stopped sport not cancelled: ${err.message}`));
    // D-42: the followed leagues decide which guide programmes are sport (sportsEvents.getFollow). 1.6.1 (A3): a save
    // that changes only the order or Hide scores leaves them as they were, so it starts no rebuild.
    if (before !== null && before === sportKey(state)) return;
    try { sportsEvents.followsChanged(); } catch { /* not loaded here (a worker, a test) */ }
}

/** The server's owner: the admin account with the lowest id, or null. */
function ownerId(db: Db): number | null {
    let rows: Array<{ id: number; data: string }> = [];
    try { rows = db.prepare<[], { id: number; data: string }>('SELECT id, data FROM app_users ORDER BY id').all(); } catch { return null; }
    for (const r of rows) {
        try { if (JSON.parse(r.data)?.role === 'admin') return r.id; } catch { /* an unreadable account is not the owner */ }
    }
    return null;
}

// ---- reading -----------------------------------------------------------------------------------

/** Add `league` to `state` under its sport (appending the sport when new). False when the catalogue lacks it. */
function addLeague(state: FollowState, league: string): boolean {
    const sport = catalog.sportOf(league);
    if (!sport) return false;
    let entry = state.sports.find(s => s.sport === sport);
    if (!entry) {
        if (state.sports.length >= MAX_SPORTS) return false;
        entry = { sport, leagues: [], teams: [], teamIds: [] };
        state.sports.push(entry);
    }
    if (!entry.leagues.includes(league)) entry.leagues.push(league);
    return true;
}

/** 1.16.0: a stored or sent teamIds list, read defensively: entries for names in `teams`, in the sport's leagues, once each. */
function keptIds(list: unknown, teams: string[], def: CatalogSport): TeamId[] {
    const out: TeamId[] = [];
    for (const t of Array.isArray(list) ? list : []) {
        if (!t || typeof t !== 'object' || typeof t.name !== 'string' || typeof t.espnId !== 'string' || !ESPN_ID_RE.test(t.espnId)) continue;
        const name = teams.find(n => sameName(n, cleanName(t.name)));
        const league = leaguesOf(t.league)[0];
        if (!name || !league || !def.leagues.includes(league) || out.length >= MAX_TEAM_IDS) continue;
        if (out.some(x => x.espnId === t.espnId && x.league === league)) continue;
        out.push({ name, espnId: t.espnId, league });
    }
    return out;
}

/** A stored value read defensively: anything unreadable is dropped; a sport left without a league goes. */
function sanitise(stored: Raw): FollowState {
    const state: FollowState = { spoilerFree: stored?.spoilerFree === true, sports: [] };
    for (const s of Array.isArray(stored?.sports) ? stored.sports : []) {
        const def = catalog.sport(s?.sport);
        if (!def || state.sports.some(x => x.sport === def.sport) || state.sports.length >= MAX_SPORTS) continue;
        const leagues = [...new Set(((Array.isArray(s.leagues) ? s.leagues : []) as unknown[]).flatMap(leaguesOf))].filter(l => def.leagues.includes(l));
        if (!leagues.length && def.leagues.length === 1) leagues.push(def.leagues[0]!);
        if (!leagues.length) continue;
        const teams: string[] = [];
        for (const n of Array.isArray(s.teams) ? s.teams : []) {
            if (typeof n === 'string' && teams.length < MAX_TEAMS) addName(teams, cleanName(n).slice(0, MAX_NAME));
        }
        // idsChosen (stored only): a client sent this sport's ids, so the start-up migration leaves them as sent
        state.sports.push({ sport: def.sport, leagues, teams, teamIds: keptIds(s.teamIds, teams, def), ...(s.idsChosen === true ? { idsChosen: true } : {}) });
    }
    return state;
}

/** The household's follows before 0391 (the 0381 store, else the names followed before it), as the owner's first state. */
function fromHousehold(db: Db): FollowState {
    let stored: Raw = null;
    try { stored = JSON.parse(db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?').get(HOUSEHOLD_KEY)?.value ?? 'null'); } catch { stored = null; }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = null;
    const state: FollowState = { spoilerFree: stored?.spoilerFree === true, sports: [] };
    const addTeam = (league: string, name: unknown) => {
        const entry = state.sports.find(s => s.leagues.includes(league));
        const clean = typeof name === 'string' ? cleanName(name) : '';
        if (entry && clean && clean.length <= MAX_NAME && entry.teams.length < MAX_TEAMS) addName(entry.teams, clean);
    };
    if (stored && Array.isArray(stored.sports)) {
        for (const l of stored.sports) for (const league of leaguesOf(l)) addLeague(state, league);
        const teams = stored.teams && typeof stored.teams === 'object' ? stored.teams : {};
        for (const [key, names] of Object.entries(teams)) {
            const league = leaguesOf(key)[0];
            if (league && Array.isArray(names)) for (const n of names) addTeam(league, n);
        }
        return state;
    }
    // Before 0381: the legacy followed names. (The admin keyword list, sports_follow, was handed to the owner once by
    // 0394-0521 and emptied; D-57 left it unread.)
    for (const page of PAGES) {
        const name = stored?.following?.[page];
        if (typeof name === 'string' && name) { addLeague(state, page); addTeam(page, name); }
    }
    return state;
}

function readState(db: Db, userId: number, migrate = true): FollowState {
    const raw = readRow(db, userId);
    if (raw !== null) {
        let stored: Raw = null;
        try { stored = JSON.parse(raw); } catch { stored = null; }
        return sanitise(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : null);
    }
    if (userId === ownerId(db)) {
        const state = fromHousehold(db);
        if (migrate) try { write(db, userId, state); } catch { /* a read-only connection migrates again next time */ }
        return state;
    }
    return empty();
}

const copy = (state: FollowState): Follows => ({ spoilerFree: state.spoilerFree,
    sports: state.sports.map(s => {
        const ids = (s.teamIds || []).filter(t => s.teams.includes(t.name)).map(t => ({ ...t }));
        return { sport: s.sport, leagues: [...s.leagues], teams: [...s.teams], ...(ids.length ? { teamIds: ids } : {}) };
    }) });

/** The C-P / C-R view of a state. */
function view(state: FollowState): FollowView {
    const sports = state.sports.flatMap(s => s.leagues);
    const teams: Record<string, string[]> = {};
    for (const s of state.sports) if (s.teams.length) for (const l of s.leagues) teams[l] = [...s.teams];
    return { spoilerFree: state.spoilerFree, sports, teams,
        following: Object.fromEntries(PAGES.map(p => [p, teams[p]?.[0] ?? null])) };
}

function follows(userId: number, db: Db = getDb()) { return copy(readState(db, userId)); }
function get(userId: number, db: Db = getDb()) { return view(readState(db, userId)); }

/** Every account's followed sports (the owner's not-yet-migrated follows included, without migrating them). */
function allSports(db: Db): SportFollow[] {
    let ids: number[] = [];
    try { ids = db.prepare<[], { user_id: number }>('SELECT user_id FROM sport_follows').all().map(r => r.user_id); } catch { ids = []; }
    const owner = ownerId(db);
    if (owner !== null && !ids.includes(owner)) ids.push(owner);
    // only the owner's own read takes the household's follows over
    return ids.flatMap(id => readState(db, id, false).sports);
}

/** Every league some account follows (the owner's migration included): what the collector and fixtures fetch. */
function allLeagues(db: Db = getDb()): Set<string> {
    const out = new Set<string>();
    for (const s of allSports(db)) for (const l of s.leagues) out.add(l);
    return out;
}

/** #223: every followed team or name by league, across accounts (as allLeagues): Map league -> Set of names. */
function allTeams(db: Db = getDb()): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const s of allSports(db)) for (const l of s.leagues) for (const name of s.teams) {
        if (!out.has(l)) out.set(l, new Set());
        out.get(l)!.add(name);
    }
    return out;
}

// ---- writing -----------------------------------------------------------------------------------

function checkName(name: unknown): string {
    if (typeof name !== 'string') throw bad('A followed name must be text or null');
    const clean = cleanName(name);
    if (clean.length > MAX_NAME) throw bad('A followed name is too long');
    return clean;
}
function checkNames(names: unknown): string[] {
    if (!Array.isArray(names)) throw bad('teams must be a list of names');
    const list: string[] = [];
    for (const n of names) {
        const clean = checkName(n);
        if (!clean) throw bad('A followed name must not be empty');
        addName(list, clean);
    }
    if (list.length > MAX_TEAMS) throw bad('Too many teams for one sport');
    return list;
}
/** 1.19.0 (#431): what a sent team id may carry. `logo` and `shortName` are what GET adds (routes/sports.mts): a client
 * that sends an entry back as it got it is not refused; neither is stored (keptIds keeps name, espnId, league). */
const TEAM_ID_FIELDS = ['name', 'espnId', 'league', 'logo', 'shortName'];
/** 1.16.0 (C-U): a sent teamIds list: [{ name, espnId, league }], each name one of the sport's `teams`; else a 400. */
function checkIds(list: unknown, teams: string[], def: CatalogSport): TeamId[] {
    if (!Array.isArray(list)) throw bad('teamIds must be a list');
    if (list.length > MAX_TEAM_IDS) throw bad('Too many team ids for one sport');
    for (const t of list) {
        if (!t || typeof t !== 'object' || Array.isArray(t)) throw bad('Each team id must be an object');
        if (Object.keys(t).some(k => !TEAM_ID_FIELDS.includes(k))) throw bad('Unknown team id field');
        if (typeof t.espnId !== 'string' || !ESPN_ID_RE.test(t.espnId)) throw bad('espnId must be an ESPN team id (digits)');
        if (typeof t.name !== 'string' || !teams.some(n => sameName(n, cleanName(t.name)))) throw bad('A team id must name one of the sport\'s teams');
        const league = leaguesOf(t.league)[0];
        if (!league || !def.leagues.includes(league)) throw bad('A team id\'s league is not part of its sport');
    }
    return keptIds(list, teams, def);
}
function checkObject(patch: Raw) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('Expected an object');
    if (!Object.keys(patch).length) throw bad('Nothing to change');
    if ('spoilerFree' in patch && typeof patch.spoilerFree !== 'boolean') throw bad('spoilerFree must be true or false');
}

/**
 * C-U: `{ spoilerFree?, sports?: [{ sport, leagues?, teams? }], order?: [sport] }`. `sports` replaces the whole list, in
 * its order. Each sport is a catalogue name with at least one of its own leagues (a one-league sport may leave `leagues`
 * out); anything else is a 400 and changes nothing. `order` (since 1022, build 2 D10: Codex high) reorders the account's
 * sports as they are when the change is applied, in one transaction: the named ones first in that order, the rest after
 * in their order; names the account does not follow are ignored; sent alone (Codex on 1022: never with `sports` or `spoilerFree`). Answers the account's follows.
 */
function setFollows(userId: number, patch: Raw, db: Db = getDb()): Follows {
    checkObject(patch);
    if (Object.keys(patch).some(k => !['spoilerFree', 'sports', 'order'].includes(k))) throw bad('Unknown preference');
    let order: string[] | null = null;
    if ('order' in patch) {
        if (Object.keys(patch).length !== 1) throw bad('order is sent alone');
        if (!Array.isArray(patch.order) || (patch.order as unknown[]).some(s => typeof s !== 'string')) throw bad('order must be a list of sports');
        if (patch.order.length > MAX_SPORTS) throw bad('Too many sports');
        if (new Set(patch.order).size !== patch.order.length) throw bad('A sport is listed twice');
        order = patch.order;
    }
    let sports: Array<Omit<SportFollow, 'teamIds' | 'idsChosen'> & { teamIds: TeamId[] | null; idsChosen: boolean }> | null = null;
    if ('sports' in patch) {
        if (!Array.isArray(patch.sports)) throw bad('sports must be a list');
        if (patch.sports.length > MAX_SPORTS) throw bad('Too many sports');
        sports = [];
        for (const s of patch.sports) {
            if (!s || typeof s !== 'object' || Array.isArray(s)) throw bad('Each sport must be an object');
            if (Object.keys(s).some(k => !['sport', 'leagues', 'teams', 'teamIds'].includes(k))) throw bad('Unknown sport field');
            const def = catalog.sport(s.sport);
            if (!def) throw bad('Unknown sport');
            if (sports.some(x => x.sport === def.sport)) throw bad('A sport is listed twice');
            const leagues: string[] = [];
            if ('leagues' in s) {
                if (!Array.isArray(s.leagues)) throw bad('leagues must be a list');
                for (const l of s.leagues) {
                    const named = leaguesOf(l);
                    if (!named.length || named.some(league => !def.leagues.includes(league))) throw bad('A league is not part of its sport');
                    for (const league of named) if (!leagues.includes(league)) leagues.push(league);
                }
            }
            if (!leagues.length && def.leagues.length === 1) leagues.push(def.leagues[0]!);
            if (!leagues.length) throw bad('Choose at least one league');
            const teams = 'teams' in s ? checkNames(s.teams) : [];
            sports.push({ sport: def.sport, leagues, teams, teamIds: 'teamIds' in s ? checkIds(s.teamIds, teams, def) : null, idsChosen: 'teamIds' in s });
        }
    }
    return db.transaction(() => {
        const next = readState(db, userId);
        if ('spoilerFree' in patch) next.spoilerFree = patch.spoilerFree;
        // 1.16.0: a sport sent without teamIds keeps the stored ids of the names it still follows (an older app's save)
        if (sports) next.sports = sports.map(({ idsChosen, ...s }) => {
            const was = next.sports.find(x => x.sport === s.sport);
            const chosen = idsChosen || was?.idsChosen === true;
            return { ...s, teamIds: s.teamIds
                ?? (was?.teamIds || []).filter(t => s.teams.some(n => sameName(n, t.name)))
                    .map(t => ({ ...t, name: s.teams.find(n => sameName(n, t.name))! })), ...(chosen ? { idsChosen: true } : {}) };
        });
        if (order) {
            const named = order.map(name => next.sports.find(s => s.sport === name)).filter(Boolean) as SportFollow[];
            next.sports = [...named, ...next.sports.filter(s => !named.includes(s))];
        }
        write(db, userId, next);
        return copy(next);
    })();
}

/** What a test replaces (a module's own exports cannot be replaced): the exported names call through it. */
export const stubs = { follows };
const followsExport = (...args: Parameters<typeof follows>) => stubs.follows(...args);
export {
    onStopped, get, followsExport as follows, setFollows, allLeagues, allTeams, view, readRow, ensureTable, PAGES, MAX_TEAMS,
    ESPN_ID_RE
};
