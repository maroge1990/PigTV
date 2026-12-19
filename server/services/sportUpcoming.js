'use strict';
/**
 * #437 (C-AC): GET /api/sports/upcoming, the account's coming games and events to the end of each followed season, in
 * start order, a page at a time.
 *
 *   near window  C-R's own cards (sportFront.front, as GET /front builds them): its games still to start (`status:
 *                "scheduled"`, on air before play included), each `source: "scoreboard"`. It ends at `horizon`, the
 *                collector's 72 hours (a /front card from it on, a next round, is not the near window's). The near window
 *                always wins: a far game with one of its ids is dropped.
 *   schedule     each followed team's ESPN season schedule (sportFrontBanners.scheduleOf: football every competition
 *                PigTV knows), by the follow's ESPN team id (C-U `teamIds`, else the league's stored roster), normalised
 *                as the collector normalises it (sportsScoresEspn.normalize), so a card's id is the scoreboard's. Only
 *                games still scheduled, from the horizon on, in a league the follow's sport follows (the near window
 *                holds only those, so a card keeps its identity as it enters it). `source: "schedule"`.
 *   calendar     a followed driver's or player's series or tour (F1, IndyCar, NASCAR, tennis, golf): the ESPN scoreboard's
 *                `leagues[0].calendar`, one card per event from the horizon on. `source: "calendar"`.
 *
 * Far reads (schedules and calendars) are kept a day (their own cache, never the banners' hour-long one), stale while one
 * refresh runs; a cold one is waited on at most WAIT_MS and carries on for the next request. Only with ESPN fixtures on.
 * A refresh that fails (or, football, misses its games ahead) is retried after 15 minutes and keeps the last good read up
 * to 7 days from that read, with `complete: false`; a read over a day old says `complete: false` too, and one over 7 days
 * old is not used. A read that fails with none kept, or is still pending, leaves that follow's far items out and says
 * `complete: false`; the near window still answers. Only a near-window failure throws (the route answers 500, as /front).
 */
const { createPageCache } = require('./sportPageCache');

const HOUR_MS = 3600000;
const HORIZON_HOURS = 72; // sportFront.front's upcomingHours
const TTL_MS = 24 * HOUR_MS; // read once a day per follow
const PARTIAL_TTL_MS = 15 * 60000; // a football read missing its games ahead
const KEPT_MAX_MS = 7 * 24 * HOUR_MS; // the longest a complete football read stands in for failing refreshes
const WAIT_MS = 2000; // as the banners' cold wait
const TIMEOUT_MS = 10000;
const DEFAULT_LIMIT = 40, MAX_LIMIT = 100;
const CURSOR_VERSION = '1';
const TENNIS_MAJOR = /^(?:Australian Open|Roland[- ]Garros|French Open|Wimbledon|U\.?S\.? Open)\b/i;

// Test seam: `get(url) -> { ok, json } | { ok: false, error }`. The individual leagues' size (a tennis scoreboard is large).
const fetcher = { get: (url) => require('./sportFetch').fetchFeed(url, { timeoutMs: TIMEOUT_MS, maxBytes: require('./sportIndividual').MAX_BYTES }) };
/**
 * Upcoming's far-read cache (schedules and calendars), over sportPageCache. Every value stored carries `readAt`, when its
 * data was read from ESPN. Codex R2 on 1107 (medium): sportPageCache keeps the old value when a refresh fails, so a season
 * read that kept failing still said `complete: true`. Here a refresh that fails (null, or throws) stores the last good
 * read marked `retry` (its `readAt` unchanged) while that read is under KEPT_MAX_MS old, else a `failed` marker with no
 * data; either is retried after PARTIAL_TTL_MS, not a day. Codex on 1104 (medium): a football read missing its games
 * ahead (`aheadKnown: false`) is retried after PARTIAL_TTL_MS too, and keeps the last complete read the same way.
 * farState says what a stored value gives the answer.
 */
function farCache({ label, maxEntries }) {
    const ttlOf = (v) => (v?.failed || v?.retry || v?.aheadKnown === false ? PARTIAL_TTL_MS : TTL_MS);
    const cache = createPageCache({ label, ttlOf, coldWaitMs: WAIT_MS, maxEntries });
    const get = (key, now, build, opts) => cache.get(key, now, async (prior) => {
        let value = null;
        try { value = await build(prior); } catch (err) { console.warn(`[Sports] ${label} read failed:`, err.message); }
        const last = prior?.value && !prior.value.failed ? prior.value : null;
        const lastAt = last ? (Number.isFinite(last.readAt) ? last.readAt : prior.at) : null;
        const keep = last && now - lastAt <= KEPT_MAX_MS;
        if (value && typeof value === 'object') {
            if (value.aheadKnown === false && keep && last.aheadKnown !== false) return { ...last, retry: true, readAt: lastAt };
            return { ...value, retry: false, readAt: now };
        }
        return keep ? { ...last, retry: true, readAt: lastAt } : { failed: true, retry: true, readAt: null };
    }, opts);
    return { ...cache, get };
}
const schedules = farCache({ label: 'upcoming schedule', maxEntries: 256 });
const calendars = farCache({ label: 'upcoming calendar', maxEntries: 32 });

/**
 * What far read `v` gives the answer at `now`: { use, complete }. Not used when unread, failed with no read kept, or its
 * read is over KEPT_MAX_MS old; complete only when its latest refresh read it whole and it is under its day (TTL_MS) old.
 * A value with no `readAt` (a test's own source) is taken as read now.
 */
function farState(v, now) {
    if (!v || v.failed) return { use: false, complete: false };
    const age = Number.isFinite(v.readAt) ? now - v.readAt : 0;
    if (age > KEPT_MAX_MS) return { use: false, complete: false };
    return { use: true, complete: !v.retry && v.aheadKnown !== false && age < TTL_MS };
}

const text = (v, max = 160) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const norm = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const cmp = (a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// ---- calendars --------------------------------------------------------------------------------------------------------

/** Where league `league`'s season calendar is read, and which of its events are the league's; null when it has none. */
function calendarSource(league) {
    if (league === 'F1') return { path: 'racing/f1', keep: () => true };
    const individual = require('./sportIndividual');
    const spec = individual.LEAGUES[league];
    if (!spec || !['tennis', 'golf', 'race'].includes(spec.kind)) return null;
    // a major only under Grand Slams or Majors, as the cards (sportIndividual.normalize), here by its name
    const major = spec.kind === 'tennis' ? TENNIS_MAJOR : spec.kind === 'golf' ? individual.GOLF_MAJOR : null;
    const keep = major && typeof spec.major === 'boolean' ? (e) => major.test(e.label) === spec.major : () => true;
    return { path: spec.path, keep };
}

/**
 * A scoreboard's season calendar (`leagues[0].calendar`): [{ espnId, label, start, end }] in start order. `espnId` is the
 * entry's `id`, else the id in its `event.$ref`, else null; an entry with no name or start is left out.
 */
function calendarOf(json) {
    const cal = json?.leagues?.[0]?.calendar;
    if (!Array.isArray(cal)) return [];
    return cal.slice(0, 400).flatMap((c) => {
        if (!c || typeof c !== 'object') return []; // a team league's calendar is a list of days
        const label = text(c.label), start = Date.parse(c.startDate || ''), end = Date.parse(c.endDate || '');
        if (!label || !Number.isFinite(start)) return [];
        const ref = (/\/events\/(\d{1,15})/.exec(String(c.event?.$ref || '')) || [])[1] || null;
        const espnId = /^\d{1,15}$/.test(String(c.id ?? '')) ? String(c.id) : ref;
        return [{ espnId, label, start, end: Number.isFinite(end) && end >= start ? end : null }];
    }).sort((a, b) => a.start - b.start);
}

/** A calendar entry's id: `cal:<league>:<espnId>`, else (no ESPN id) `cal:<league>:d<YYYYMMDD>-<name>` from its start and name. */
function calendarId(league, e) {
    if (e.espnId) return `cal:${league}:${e.espnId}`;
    const day = new Date(e.start).toISOString().slice(0, 10).replace(/-/g, '');
    return `cal:${league}:d${day}-${norm(e.label).replace(/ /g, '-').slice(0, 40)}`;
}

/**
 * Path `path`'s calendar ({ entries, logo }), from the day-long cache; null when unread (failed, or cold past the wait).
 * Codex check on 1110 (medium): a scoreboard answer with no `leagues[0].calendar` array is a failed read (the last good
 * one kept, retried soon), not an empty season; an explicitly empty calendar is a good read.
 */
async function readCalendar(path, now, { waitMs = WAIT_MS } = {}) {
    const entry = await calendars.get(path, now, async () => {
        const r = await fetcher.get(`${require('./sportsScoresEspn').BASE}${path}/scoreboard`);
        if (!r?.ok || !r.json || typeof r.json !== 'object' || !Array.isArray(r.json.leagues?.[0]?.calendar)) return null;
        return { entries: calendarOf(r.json), logo: require('./sportsFixturesEspn').leagueLogo(r.json) };
    }, { waitMs });
    return entry ? entry.value : null;
}

// ---- schedules --------------------------------------------------------------------------------------------------------

/**
 * A team schedule answer's games as the collector normalises them (football: each under its own competition's path),
 * each with `side` (the followed team's competitor index), `homeAway` per side and `timeValid` (ESPN's flag: false when
 * only the day is known).
 */
function scheduleGames(answer) {
    const espn = require('./sportsScoresEspn');
    const { leagueOfPath } = require('./sportFrontBanners');
    const football = answer.path.startsWith('soccer/');
    const out = [];
    for (const e of Array.isArray(answer.json?.events) ? answer.json.events.slice(0, 400) : []) {
        const slug = text(e?.league?.slug);
        const path = football && slug ? `soccer/${slug}` : answer.path;
        const league = football ? leagueOfPath(path) : answer.league;
        if (!league) continue;
        for (const g of espn.normalize({ events: [e] }, league, path)) {
            const c = (e.competitions || []).find(x => `espn:${path}:${x?.id}` === g.id) || {};
            const side = g.competitors.findIndex(t => String(t.id) === String(answer.teamId));
            if (side < 0) continue;
            const timeValid = c.timeValid === false || (c.timeValid === undefined && e.timeValid === false) ? false : true;
            out.push({ g, side, homeAway: g.snapshot?.espn?.sides || [], timeValid });
        }
    }
    return out;
}

/** Which (league, ESPN team id) pairs a followed team name is: its C-U `teamIds` in team leagues, else the stored roster's. */
function teamsOf(s, name, rosterId) {
    const { teamLeague } = require('./sportFrontBanners');
    const leagues = s.leagues.filter(teamLeague);
    const ids = (s.teamIds || []).filter(t => t && norm(t.name) === norm(name) && leagues.includes(t.league) && /^\d{1,12}$/.test(String(t.espnId ?? '')))
        .map(t => ({ league: t.league, teamId: String(t.espnId) }));
    if (ids.length) return ids;
    for (const league of leagues) {
        const teamId = rosterId(league, name);
        if (teamId) return [{ league, teamId }];
    }
    return [];
}

// ---- the far part -----------------------------------------------------------------------------------------------------

/**
 * Every follow's season items from `horizon` on: { items: Map(id -> { card, names: Set }), complete }. Never throws: a read
 * that fails (or is still pending after the wait) leaves its follow out and makes `complete` false.
 */
async function farItems(prefs, { now, horizon, src }) {
    const items = new Map();
    let complete = true;
    const catalog = require('./sportCatalog');
    const logo = (raw) => { if (!raw) return null; try { const l = src.registerImage(raw); return typeof l === 'string' && l.startsWith('/api/logo/') ? l : null; } catch { return null; } };
    const add = (card, names, side = null) => {
        const had = items.get(card.id);
        if (had) {
            for (const n of names) had.names.add(n);
            if (Number.isInteger(side) && !had.card.followedSides.includes(side)) had.card.followedSides = [...had.card.followedSides, side].sort((a, b) => a - b);
            return;
        }
        items.set(card.id, { card, names: new Set(names) });
    };
    const jobs = [];
    for (const s of prefs.sports || []) {
        if (!s.teams?.length) continue;
        if (catalog.followsOf(s.sport) === 'person') {
            // a driver's or player's series or tour: one read per league's path
            for (const league of s.leagues) {
                const source = calendarSource(league);
                if (!source) continue;
                jobs.push((async () => {
                    let cal = null;
                    try { cal = await src.calendar(source.path); } catch (err) { console.warn('[Sports] upcoming: calendar:', err.message); }
                    const state = farState(cal, now);
                    if (!state.complete) complete = false;
                    if (!state.use) return;
                    const competitionLogo = logo(league === 'F1' ? require('./sportFrontBanners').F1_LOGO : cal.logo);
                    for (const e of cal.entries) {
                        if (!(e.start >= horizon) || !source.keep(e)) continue;
                        const title = league === 'F1' ? require('./sportPageF1').raceName(e.label) || e.label : e.label;
                        add({ id: calendarId(league, e), league, title, start: e.start, end: e.end, status: 'scheduled', competitors: [],
                            venue: null, followed: true, competitionLogo, channels: [], source: 'calendar', listed: false }, s.teams);
                    }
                })());
            }
            continue;
        }
        for (const name of s.teams) {
            const teams = teamsOf(s, name, src.rosterId);
            if (!teams.length) {
                if (s.leagues.some(require('./sportFrontBanners').teamLeague)) complete = false; // a team league, its team not known yet
                continue;
            }
            for (const { league, teamId } of teams) {
                jobs.push((async () => {
                    let answer = null;
                    try { answer = await src.schedule(league, teamId); } catch (err) { console.warn('[Sports] upcoming: team schedule:', err.message); }
                    // a failed or partial latest refresh, or a read over a day old, is incomplete; over 7 days old, unused
                    const state = farState(answer, now);
                    if (!state.complete) complete = false;
                    if (!state.use) return;
                    for (const { g, side, homeAway, timeValid } of scheduleGames(answer)) {
                        if (g.snapshot?.state !== 'scheduled' || !(g.start >= horizon) || !s.leagues.includes(g.league)) continue;
                        add({ id: g.id, league: g.league, start: g.start, end: null, status: 'scheduled', freshness: 'unavailable', title: g.title,
                            competitors: g.competitors.map((t, i) => ({ name: t.name, abbreviation: t.abbreviation ?? null, logo: logo(t.logo),
                                homeAway: homeAway[i] === 'home' || homeAway[i] === 'away' ? homeAway[i] : null })),
                            venue: g.venue ?? null, followed: true, followedSides: [side], competitionLogo: logo(g.competitionLogo),
                            channels: [], source: 'schedule', listed: false, ...(timeValid ? {} : { timeValid: false }) }, [name], side);
                    }
                })());
            }
        }
    }
    await Promise.all(jobs);
    return { items, complete };
}

// ---- paging -----------------------------------------------------------------------------------------------------------

const badRequest = (error) => Object.assign(new Error(error), { status: 400, code: error });

/** An item's cursor: opaque, a version character then base64url of [start, id]. */
const cursorOf = (item) => CURSOR_VERSION + Buffer.from(JSON.stringify([item.start, item.id])).toString('base64url');

/** A cursor's { start, id }; a 400 `badCursor` error when it is not one this server made. */
function readCursor(cursor) {
    if (typeof cursor !== 'string' || cursor.length < 2 || cursor.length > 600 || cursor[0] !== CURSOR_VERSION
        || !/^[A-Za-z0-9_-]+$/.test(cursor.slice(1))) throw badRequest('badCursor');
    let v;
    try { v = JSON.parse(Buffer.from(cursor.slice(1), 'base64url').toString('utf8')); } catch { throw badRequest('badCursor'); }
    if (!Array.isArray(v) || v.length !== 2 || !Number.isFinite(v[0]) || typeof v[1] !== 'string' || !v[1] || v[1].length > 300) throw badRequest('badCursor');
    return { start: v[0], id: v[1] };
}

/**
 * The query as C-AC reads it: { scope, league, team, limit, after }. `limit` is clamped to 1–100 (40 when missing or not
 * a number); a bad cursor throws a 400 (`badCursor`). Unknown `scope` values read as `following`.
 */
function parseQuery(q = {}) {
    const one = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const n = Number.parseInt(typeof q.limit === 'string' ? q.limit : '', 10);
    const limit = Number.isFinite(n) ? Math.min(MAX_LIMIT, Math.max(1, n)) : DEFAULT_LIMIT;
    const after = q.cursor === undefined || q.cursor === '' ? null : readCursor(q.cursor);
    return { scope: q.scope === 'all' ? 'all' : 'following', league: one(q.league), team: one(q.team), limit, after };
}

/** One page of `items` (sorted by start, then id): those strictly after `after`, at most `limit`, and the next cursor. */
function pageOf(items, { after = null, limit = DEFAULT_LIMIT } = {}) {
    const rest = after ? items.filter(x => cmp(x, after) > 0) : items;
    const page = rest.slice(0, limit);
    return { items: page, nextCursor: rest.length > page.length ? cursorOf(page[page.length - 1]) : null };
}

// ---- the answer -------------------------------------------------------------------------------------------------------

function defaultSources({ userId, now, events, ended }) {
    const B = require('./sportFrontBanners');
    return {
        follows: () => require('./sportPagePrefs').follows(userId),
        front: (matches) => require('./sportFront').front({ userId, events, ended, now, matches }),
        fixturesOn: () => { try { return require('./sportsFixtures').enabled(); } catch { return false; } },
        schedule: (league, teamId) => B.scheduleOf(league, teamId, now, { cache: schedules, waitMs: WAIT_MS }),
        calendar: (path) => readCalendar(path, now),
        rosterId: (league, name) => B.rosterId(league, name),
        registerImage: (u) => require('./logoCache').registerLogo(u)
    };
}

/**
 * C-AC's answer for a signed-in user at `now`. `events`/`ended` as sportFront.front takes them; `query` as parseQuery
 * gives it; `sources` (tests) replaces any of defaultSources' reads. Throws only when the near window does.
 */
async function upcoming({ userId, now = Date.now(), events, ended = null, query = parseQuery(), sources = null }) {
    const src = { ...defaultSources({ userId, now, events, ended }), ...(sources || {}) };
    const prefs = src.follows();
    const horizon = now + HORIZON_HOURS * HOUR_MS;
    const matches = {};
    const [front, far] = await Promise.all([
        src.front(matches),
        src.fixturesOn() ? farItems(prefs, { now, horizon, src }) : Promise.resolve({ items: new Map(), complete: true })
    ]);
    // Codex on 1104 (medium): only /front's cards before the horizon are the near window (its next-round cards can be
    // later); past it only the season schedules and calendars answer, so a card there in none of them is left out
    const frontGames = Array.isArray(front.games) ? front.games : [];
    const games = frontGames.filter(g => !(g.start >= horizon));
    const nearIds = new Set(games.map(g => g.id));
    // a far card's competition logo when its read had none: a /front card's of the same league
    const leagueLogos = new Map();
    for (const g of frontGames) if (g.competitionLogo && !leagueLogos.has(g.league)) leagueLogos.set(g.league, g.competitionLogo);
    const all = [];
    for (const g of games) {
        if (g.status !== 'scheduled') continue;
        all.push({ card: { ...g, source: 'scoreboard', listed: Array.isArray(g.channels) && g.channels.length > 0 },
            names: new Set((matches[g.id] || []).map(m => m.name)) });
    }
    for (const { card, names } of far.items.values()) {
        if (nearIds.has(card.id)) continue; // the near window always wins
        if (card.competitionLogo === null && leagueLogos.has(card.league)) card.competitionLogo = leagueLogos.get(card.league);
        all.push({ card, names });
    }
    const { scope, league, team } = query;
    const kept = all.filter(({ card, names }) => (scope === 'all' || card.followed === true)
        && (!league || card.league === league) && (!team || names.has(team))).map(x => x.card).sort(cmp);
    const { items, nextCursor } = pageOf(kept, { after: query.after, limit: query.limit });
    return { now, timezone: front.timezone ?? null, spoilerFree: front.spoilerFree === true, horizon, complete: far.complete, items, nextCursor };
}

/** Tests: forget the cached schedules and calendars. */
function reset() { schedules.reset(); calendars.reset(); }

module.exports = { upcoming, parseQuery, pageOf, cursorOf, readCursor, calendarOf, calendarId, calendarSource, scheduleGames, readCalendar,
    reset, fetcher, HORIZON_HOURS, WAIT_MS, TTL_MS, PARTIAL_TTL_MS };
