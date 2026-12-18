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
 *                     sport's teams listed under each of its leagues; update(userId, patch) writes through it.
 *
 * A new account starts with nothing followed. Only the server's owner (the first admin account) takes over what the
 * household followed before 0391 (the 0381 store in `meta`, else the admin follow list), once, on its first read.
 *
 * Kept apart from the settings object: the web saves that whole object back from a copy (#9).
 */
const { getDb } = require('../db/sqlite');
const { canonicalLeague } = require('./sportsClassify');
const catalog = require('./sportCatalog');

const HOUSEHOLD_KEY = 'sport_page_prefs'; // the 0381 household store, read once for the owner's migration
const PAGES = ['F1', 'NFL']; // C-P / C-Q: the pages whose followed name `following` carries
const MAX_NAME = 80;
const MAX_SPORTS = 20;
const MAX_TEAMS = 20;
const MAX_TEAM_IDS = 2 * MAX_TEAMS;
const ESPN_ID_RE = /^\d{1,20}$/;

// #195: "UEFA" (one league to 0394) is now the Champions League and the Europa League.
const RENAMED = { uefa: ['Champions League', 'Europa League'] };
/** The canonical leagues a stored or sent name stands for: one, or the leagues an old name became. */
function leaguesOf(name) {
    if (typeof name !== 'string') return [];
    const renamed = RENAMED[name.trim().toLowerCase()];
    if (renamed) return renamed;
    const league = canonicalLeague(name);
    return league ? [league] : [];
}
const cleanName = (name) => name.replace(/\s+/g, ' ').trim();
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
function addName(list, name) { if (name && !list.some(n => sameName(n, name))) list.push(name); }
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const empty = () => ({ spoilerFree: false, sports: [] });

// ---- storage ------------------------------------------------------------------------------------

function ensureTable(db) {
    db.exec('CREATE TABLE IF NOT EXISTS sport_follows (user_id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
}
function readRow(db, userId) {
    try { return db.prepare('SELECT value FROM sport_follows WHERE user_id = ?').get(userId)?.value ?? null; }
    catch { return null; } // no table yet (a read-only connection before the first write)
}
/** What decides sport in the guide (sportsEvents): the followed leagues and names, order-free. Null when unreadable. */
function sportKey(state) {
    try {
        const pairs = [];
        for (const s of state?.sports || []) for (const l of s.leagues || []) {
            pairs.push(`L:${l}`);
            for (const t of s.teams || []) pairs.push(`T:${l}:${String(t).toLowerCase()}`);
        }
        return [...new Set(pairs)].sort().join('\n');
    } catch { return null; }
}
function write(db, userId, state) {
    ensureTable(db);
    let before = null;
    try { before = sportKey(JSON.parse(readRow(db, userId))); } catch { before = null; }
    db.prepare('INSERT INTO sport_follows (user_id, value) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET value = excluded.value')
        .run(userId, JSON.stringify(state));
    // D-42: the followed leagues decide which guide programmes are sport (sportsEvents.getFollow). 1.6.1 (A3): a save
    // that changes only the order or Hide scores leaves them as they were, so it starts no rebuild.
    if (before !== null && before === sportKey(state)) return;
    try { require('./sportsEvents').followsChanged(); } catch { /* not loaded here (a worker, a test) */ }
}

/** The server's owner: the admin account with the lowest id, or null. */
function ownerId(db) {
    let rows = [];
    try { rows = db.prepare('SELECT id, data FROM app_users ORDER BY id').all(); } catch { return null; }
    for (const r of rows) {
        try { if (JSON.parse(r.data)?.role === 'admin') return r.id; } catch { /* an unreadable account is not the owner */ }
    }
    return null;
}

// ---- reading -----------------------------------------------------------------------------------

/** Add `league` to `state` under its sport (appending the sport when new). False when the catalogue lacks it. */
function addLeague(state, league) {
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
function keptIds(list, teams, def) {
    const out = [];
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
function sanitise(stored) {
    const state = { spoilerFree: stored?.spoilerFree === true, sports: [] };
    for (const s of Array.isArray(stored?.sports) ? stored.sports : []) {
        const def = catalog.sport(s?.sport);
        if (!def || state.sports.some(x => x.sport === def.sport) || state.sports.length >= MAX_SPORTS) continue;
        const leagues = [...new Set((Array.isArray(s.leagues) ? s.leagues : []).flatMap(leaguesOf))].filter(l => def.leagues.includes(l));
        if (!leagues.length && def.leagues.length === 1) leagues.push(def.leagues[0]);
        if (!leagues.length) continue;
        const teams = [];
        for (const n of Array.isArray(s.teams) ? s.teams : []) {
            if (typeof n === 'string' && teams.length < MAX_TEAMS) addName(teams, cleanName(n).slice(0, MAX_NAME));
        }
        // idsChosen (stored only): a client sent this sport's ids, so the start-up migration leaves them as sent
        state.sports.push({ sport: def.sport, leagues, teams, teamIds: keptIds(s.teamIds, teams, def), ...(s.idsChosen === true ? { idsChosen: true } : {}) });
    }
    return state;
}

/** The household's follows before 0391 (the 0381 store, else the names followed before it), as the owner's first state. */
function fromHousehold(db) {
    let stored = null;
    try { stored = JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(HOUSEHOLD_KEY)?.value ?? 'null'); } catch { stored = null; }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = null;
    const state = { spoilerFree: stored?.spoilerFree === true, sports: [] };
    const addTeam = (league, name) => {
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

function readState(db, userId, migrate = true) {
    const raw = readRow(db, userId);
    if (raw !== null) {
        let stored = null;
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

const copy = (state) => ({ spoilerFree: state.spoilerFree,
    sports: state.sports.map(s => {
        const ids = (s.teamIds || []).filter(t => s.teams.includes(t.name)).map(t => ({ ...t }));
        return { sport: s.sport, leagues: [...s.leagues], teams: [...s.teams], ...(ids.length ? { teamIds: ids } : {}) };
    }) });

/** The C-P / C-R view of a state. */
function view(state) {
    const sports = state.sports.flatMap(s => s.leagues);
    const teams = {};
    for (const s of state.sports) if (s.teams.length) for (const l of s.leagues) teams[l] = [...s.teams];
    return { spoilerFree: state.spoilerFree, sports, teams,
        following: Object.fromEntries(PAGES.map(p => [p, teams[p]?.[0] ?? null])) };
}

function follows(userId, db = getDb()) { return copy(readState(db, userId)); }
function get(userId, db = getDb()) { return view(readState(db, userId)); }

/** Every account's followed sports (the owner's not-yet-migrated follows included, without migrating them). */
function allSports(db) {
    let ids = [];
    try { ids = db.prepare('SELECT user_id FROM sport_follows').all().map(r => r.user_id); } catch { ids = []; }
    const owner = ownerId(db);
    if (owner !== null && !ids.includes(owner)) ids.push(owner);
    // only the owner's own read takes the household's follows over
    return ids.flatMap(id => readState(db, id, false).sports);
}

/** Every league some account follows (the owner's migration included): what the collector and fixtures fetch. */
function allLeagues(db = getDb()) {
    const out = new Set();
    for (const s of allSports(db)) for (const l of s.leagues) out.add(l);
    return out;
}

/** #223: every followed team or name by league, across accounts (as allLeagues): Map league -> Set of names. */
function allTeams(db = getDb()) {
    const out = new Map();
    for (const s of allSports(db)) for (const l of s.leagues) for (const name of s.teams) {
        if (!out.has(l)) out.set(l, new Set());
        out.get(l).add(name);
    }
    return out;
}

// ---- writing -----------------------------------------------------------------------------------

function checkName(name) {
    if (typeof name !== 'string') throw bad('A followed name must be text or null');
    const clean = cleanName(name);
    if (clean.length > MAX_NAME) throw bad('A followed name is too long');
    return clean;
}
function checkNames(names) {
    if (!Array.isArray(names)) throw bad('teams must be a list of names');
    const list = [];
    for (const n of names) {
        const clean = checkName(n);
        if (!clean) throw bad('A followed name must not be empty');
        addName(list, clean);
    }
    if (list.length > MAX_TEAMS) throw bad('Too many teams for one sport');
    return list;
}
/** 1.16.0 (C-U): a sent teamIds list: [{ name, espnId, league }], each name one of the sport's `teams`; else a 400. */
function checkIds(list, teams, def) {
    if (!Array.isArray(list)) throw bad('teamIds must be a list');
    if (list.length > MAX_TEAM_IDS) throw bad('Too many team ids for one sport');
    for (const t of list) {
        if (!t || typeof t !== 'object' || Array.isArray(t)) throw bad('Each team id must be an object');
        if (Object.keys(t).some(k => !['name', 'espnId', 'league'].includes(k))) throw bad('Unknown team id field');
        if (typeof t.espnId !== 'string' || !ESPN_ID_RE.test(t.espnId)) throw bad('espnId must be an ESPN team id (digits)');
        if (typeof t.name !== 'string' || !teams.some(n => sameName(n, cleanName(t.name)))) throw bad('A team id must name one of the sport\'s teams');
        const league = leaguesOf(t.league)[0];
        if (!league || !def.leagues.includes(league)) throw bad('A team id\'s league is not part of its sport');
    }
    return keptIds(list, teams, def);
}
function checkObject(patch) {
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
function setFollows(userId, patch, db = getDb()) {
    checkObject(patch);
    if (Object.keys(patch).some(k => !['spoilerFree', 'sports', 'order', 'stopTeamRules', 'resumeRules'].includes(k))) throw bad('Unknown preference');
    // 1.16.0 (C-U sportTeamIds; Codex Apple fix check, high): a sport stopped and its team rules switched off in one
    // transaction (`stopTeamRules: true`), and Undo's sport restored with them back on (`resumeRules: [id]`), so no lost
    // answer or other device can leave a rule on while its maker follows none of its sport's competitions.
    const stopRules = patch.stopTeamRules === true;
    if ('stopTeamRules' in patch && typeof patch.stopTeamRules !== 'boolean') throw bad('stopTeamRules must be true or false');
    let resume = [];
    if ('resumeRules' in patch) {
        if (!Array.isArray(patch.resumeRules) || patch.resumeRules.length > 100 || patch.resumeRules.some(id => !Number.isInteger(id) || id <= 0)) {
            throw bad('resumeRules must be a list of rule ids');
        }
        resume = [...new Set(patch.resumeRules)];
    }
    if ((stopRules || resume.length) && !('sports' in patch)) throw bad('stopTeamRules and resumeRules go with sports');
    let order = null;
    if ('order' in patch) {
        if (Object.keys(patch).length !== 1) throw bad('order is sent alone');
        if (!Array.isArray(patch.order) || patch.order.some(s => typeof s !== 'string')) throw bad('order must be a list of sports');
        if (patch.order.length > MAX_SPORTS) throw bad('Too many sports');
        if (new Set(patch.order).size !== patch.order.length) throw bad('A sport is listed twice');
        order = patch.order;
    }
    let sports = null;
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
            const leagues = [];
            if ('leagues' in s) {
                if (!Array.isArray(s.leagues)) throw bad('leagues must be a list');
                for (const l of s.leagues) {
                    const named = leaguesOf(l);
                    if (!named.length || named.some(league => !def.leagues.includes(league))) throw bad('A league is not part of its sport');
                    for (const league of named) if (!leagues.includes(league)) leagues.push(league);
                }
            }
            if (!leagues.length && def.leagues.length === 1) leagues.push(def.leagues[0]);
            if (!leagues.length) throw bad('Choose at least one league');
            const teams = 'teams' in s ? checkNames(s.teams) : [];
            sports.push({ sport: def.sport, leagues, teams, teamIds: 'teamIds' in s ? checkIds(s.teamIds, teams, def) : null, idsChosen: 'teamIds' in s });
        }
    }
    return db.transaction(() => {
        const next = readState(db, userId);
        const before = copy(next);
        if ('spoilerFree' in patch) next.spoilerFree = patch.spoilerFree;
        // 1.16.0: a sport sent without teamIds keeps the stored ids of the names it still follows (an older app's save)
        if (sports) next.sports = sports.map(({ idsChosen, ...s }) => {
            const was = next.sports.find(x => x.sport === s.sport);
            const chosen = idsChosen || was?.idsChosen === true;
            return { ...s, teamIds: s.teamIds
                ?? (was?.teamIds || []).filter(t => s.teams.some(n => sameName(n, t.name)))
                    .map(t => ({ ...t, name: s.teams.find(n => sameName(n, t.name)) })), ...(chosen ? { idsChosen: true } : {}) };
        });
        if (order) {
            const named = order.map(name => next.sports.find(s => s.sport === name)).filter(Boolean);
            next.sports = [...named, ...next.sports.filter(s => !named.includes(s))];
        }
        write(db, userId, next);
        const answer = copy(next);
        if (stopRules || resume.length) Object.assign(answer, teamRulesFor(db, userId, before, next, stopRules, resume));
        return answer;
    })();
}

/**
 * 1.16.0: within setFollows' transaction. `stop`: this account's enabled team rules of a sport it followed before and not
 * now are switched off (-> stoppedRules). `resume`: those of the ids that are this account's team rules of a sport it
 * follows now are switched on (-> resumedRules). Only rules switched by this call are listed.
 */
function teamRulesFor(db, userId, before, next, stop, resume) {
    require('../db/recordingsDb').initSchema();
    const had = new Set(before.sports.map(s => s.sport)), has = new Set(next.sports.map(s => s.sport));
    const stoppedRules = [], resumedRules = [];
    for (const r of db.prepare(`SELECT id, sport, enabled FROM recording_rules WHERE kind = 'team' AND created_by = ?`).all(userId)) {
        if (stop && r.enabled === 1 && had.has(r.sport) && !has.has(r.sport)) {
            db.prepare('UPDATE recording_rules SET enabled = 0 WHERE id = ?').run(r.id); stoppedRules.push(r.id);
        } else if (resume.includes(r.id) && r.enabled === 0 && has.has(r.sport)) {
            db.prepare('UPDATE recording_rules SET enabled = 1 WHERE id = ?').run(r.id); resumedRules.push(r.id);
        }
    }
    if (resumedRules.length) { try { require('./sportDemand').wake('a recording rule is on'); } catch { /* best-effort */ } }
    return { stoppedRules, resumedRules };
}

/**
 * C-P / C-R, for the Apple apps up to 90: `{ spoilerFree?, sports?: [league], teams?: { [league]: [name] }, following?:
 * { F1?, NFL? } }`. `sports` replaces the followed leagues (grouped into their sports, in first-seen order; a sport
 * keeps its teams while one of its leagues stays); `teams[league]` replaces the names of that league's sport;
 * `following.X` replaces X's names with that one (null removes them) and follows X when it was not. Answers the view.
 */
function update(userId, patch, db = getDb()) {
    checkObject(patch);
    const keys = Object.keys(patch);
    if (keys.some(k => !['spoilerFree', 'sports', 'teams', 'following'].includes(k))) throw bad('Unknown preference');
    let leagues = null;
    if ('sports' in patch) {
        if (!Array.isArray(patch.sports)) throw bad('sports must be a list of leagues');
        leagues = [];
        for (const s of patch.sports) {
            const named = leaguesOf(s);
            if (!named.length || named.some(l => !catalog.sportOf(l))) throw bad('Unknown sports league');
            for (const league of named) if (!leagues.includes(league)) leagues.push(league);
        }
    }
    let teams = null;
    if ('teams' in patch) {
        const t = patch.teams;
        if (!t || typeof t !== 'object' || Array.isArray(t)) throw bad('teams must be an object');
        teams = [];
        for (const [key, names] of Object.entries(t)) {
            const league = leaguesOf(key)[0];
            if (!league || !catalog.sportOf(league)) throw bad('Unknown sports league');
            if (!Array.isArray(names)) throw bad('A league\'s teams must be a list');
            teams.push([league, checkNames(names)]);
        }
    }
    const following = [];
    if ('following' in patch) {
        const f = patch.following;
        if (!f || typeof f !== 'object' || Array.isArray(f)) throw bad('following must be an object');
        for (const [page, name] of Object.entries(f)) {
            if (!PAGES.includes(page)) throw bad('Unknown sport page');
            following.push([page, name === null ? null : (checkName(name) || null)]);
        }
    }
    return db.transaction(() => {
        const next = readState(db, userId);
        if ('spoilerFree' in patch) next.spoilerFree = patch.spoilerFree;
        if (leagues) {
            const before = next.sports;
            next.sports = [];
            for (const league of leagues) if (!addLeague(next, league)) throw bad('Too many sports');
            for (const s of next.sports) {
                const was = before.find(b => b.sport === s.sport);
                s.teams = was?.teams || [];
                s.teamIds = was?.teamIds || [];
                if (was?.idsChosen) s.idsChosen = true;
            }
        }
        for (const [league, names] of teams || []) {
            const entry = next.sports.find(s => s.leagues.includes(league));
            if (!entry) throw bad('A league with teams must be one of the followed sports');
            entry.teams = names;
        }
        for (const [page, name] of following) {
            if (name === null) { const entry = next.sports.find(s => s.leagues.includes(page)); if (entry) entry.teams = []; continue; }
            if (!next.sports.some(s => s.leagues.includes(page)) && !addLeague(next, page)) throw bad('Too many sports');
            next.sports.find(s => s.leagues.includes(page)).teams = [name];
        }
        // 1.16.0: ids only for the names still followed (a C-P save replaces names; the ids of those kept stay)
        for (const s of next.sports) s.teamIds = (s.teamIds || []).filter(t => s.teams.some(n => sameName(n, t.name)));
        write(db, userId, next);
        return view(next);
    })();
}

module.exports = { get, follows, update, setFollows, allLeagues, allTeams, view, readRow, ensureTable, PAGES, MAX_TEAMS, ESPN_ID_RE };
