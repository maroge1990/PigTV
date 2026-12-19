/**
 * #21 (0340, C-P): the Formula 1 sport page's data, from ESPN's free F1 feeds, on demand.
 *
 * What the page shows (PRODUCT.md › Sport, the F1 mock-up reviewed 30 Oct): the current race weekend (else the next
 * one) with its circuit and every session, the last race's top ten (a starting grid during a weekend once qualifying
 * is done), the top ten of both championships, and the whole grid to follow a driver from (#202). Sessions carry
 * PigTV's own C-I channels for their airing.
 *
 * Sources (verified 30 Oct 2026, no key):
 *   site …/racing/f1/scoreboard                 the season calendar (round order, event ids) and the next event
 *   site …/racing/f1/scoreboard?dates=A-B       one weekend's sessions: times, status, finishing order
 *   site (apis/v2) …/racing/f1/standings        drivers' and constructors' championships
 *   core …/f1/events/{id} -> circuits/{id}      length, laps, turns, lap record, circuit map images
 *   core …/competitions/{c}/competitors/{a}     a driver's car: manufacturer and team colour (one request each)
 * The calendar's own dates are not the sessions' (they disagree by hours); they only order the season.
 *
 * Nothing is fetched until the page is asked for; an answer is kept 10 min on a race weekend, 1 h otherwise, and a
 * stale one is served while a single refresh runs. Unofficial feed: every field is read defensively, a missing one
 * is null, and nothing here throws.
 */
const { createPageCache } = require('./sportPageCache');
const espn = require('./sportsFixturesEspn');
const { f1Session } = require('./sportsFixtures');
const overrun = require('./sportOverrun');
const onAir = require('./sportOnAir');
const { espnState, edgeKey } = require('./espnState');

const SOURCE = 'racing/f1'; // the score collector's source for F1 (sportsFixtures.ESPN_LEAGUE_PATHS), its card ids'
const SITE = 'https://site.api.espn.com/apis/site/v2/sports/racing/f1';
const STANDINGS = 'https://site.api.espn.com/apis/v2/sports/racing/f1/standings';
const CORE = 'https://sports.core.api.espn.com/v2/sports/racing/leagues/f1';
const TIMEOUT_MS = 10000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKEND_TTL_MS = 10 * 60 * 1000;
const QUIET_TTL_MS = 60 * 60 * 1000;
// A session's length when ESPN gives no end: practice and qualifying an hour, a sprint 45 min, a race two hours.
const SESSION_MS = { 'practice 1': 3600e3, 'practice 2': 3600e3, 'practice 3': 3600e3, practice: 3600e3,
    'sprint qualifying': 2700e3, sprint: 2700e3, qualifying: 3600e3, race: 7200e3 };
// #272 (0548): C-P's three words for espnState's (as C-Q's).
const STATUS = { scheduled: 'scheduled', live: 'live', break: 'live', suspended: 'live', 'suspended-over': 'done', postponed: 'done', cancelled: 'done', finished: 'done',
    unknown: 'scheduled' };
const TOP_KIND = { qualifying: 'pole', 'sprint qualifying': 'pole', race: 'winner', sprint: 'winner' };

// #156: team lookups are optional (a few at a time, under a deadline: what answered is used, a partial map is not
// kept), and a cold request waits only so long for the first build before answering { available: false }.
const TUNING = Object.freeze({ teamConcurrency: 6, teamDeadlineMs: 6000, coldWaitMs: 8000 });
const tuning = { ...TUNING };

// Test seam: `get(url) -> { ok, json } | { ok: false, error }`, as sportsFixturesEspn.getJson.
const fetcher = { get: (url) => espn.getJson(url, TIMEOUT_MS) };

// The ESPN part, kept stale-while-refreshing (sportPageCache.js): a weekend's page is kept WEEKEND_TTL_MS, else QUIET_TTL_MS.
const cache = createPageCache({ label: 'F1', coldWaitMs: () => tuning.coldWaitMs, ttlOf: (value, now) =>
    (value.weekend.sessions.some(s => s.start - DAY_MS < now && s.end + DAY_MS > now) ? WEEKEND_TTL_MS : QUIET_TTL_MS) });
const teamsByCompetition = new Map(); // finished session's competition id -> Map(driver id -> { team, teamColor })
// #297: what page() lays the collector's state over, per built value: each session's collector card id, and which of this
// weekend's sessions the results block is (the race once it is over, qualifying for the grid), never sent.
const META = new WeakMap();

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
const ms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };
/** The numeric id after `/events/` or `/circuits/` in a core `$ref`, or null. */
const idFromRef = (ref, kind) => (new RegExp(`/${kind === 'circuit' ? 'circuits' : 'events'}/(\\d+)`).exec(String(ref || '')) || [])[1] || null;
/** A session's C-R card id: the score collector's (sportsScoresEspn.normalize: `espn:racing/f1:<competition id>`), or null. */
const cardOf = (s) => require('./sportsScoresEspn').cardId(SOURCE, s.rawCompetitionId); // ESPN's id as given, as the collector reads it
const colour = (v) => (/^[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toUpperCase() : null);
const ymd = (t) => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
// ESPN's names carry the title sponsor ("MSC Cruises United States Grand Prix"); the page shows the race's own name.
// The 2026 season's sponsors; a new one shows until it is added here.
const SPONSOR_RE = /^(?:Qatar Airways|Heineken|Aramco|Gulf Air|STC|Crypto\.com|Lenovo|MSC Cruises|Pirelli|Moët & Chandon|AWS|Tag Heuer|Singapore Airlines|Etihad Airways)\s+/i;
const raceName = (name) => { const n = str(name); return n ? n.replace(SPONSOR_RE, '') : null; };

/** The season's race weekends in order: [{ label, eventId, start, end }]. */
function calendarOf(json) {
    const cal = json?.leagues?.[0]?.calendar;
    if (!Array.isArray(cal)) return [];
    return cal.map(c => ({ label: str(c?.label), eventId: idFromRef(c?.event?.$ref, 'event'), start: ms(c?.startDate), end: ms(c?.endDate) }))
        .filter(c => c.eventId && Number.isFinite(c.start) && Number.isFinite(c.end));
}

/** The weekend the page leads with: one not yet a day past its end (the current one, else the next), else the last. */
function weekendIndex(calendar, now) {
    const i = calendar.findIndex(c => c.end + DAY_MS > now);
    return i >= 0 ? i : calendar.length - 1;
}

async function weekendEvent(entry) {
    // The calendar's dates are hours out: ask a day either side, and pick the event by id.
    const url = `${SITE}/scoreboard?dates=${ymd(entry.start - DAY_MS)}-${ymd(entry.end + DAY_MS)}`;
    const r = await fetcher.get(url);
    if (!r.ok) return null;
    return (r.json?.events || []).find(e => String(e?.id) === entry.eventId) || null;
}

function sessionsOf(event) {
    const out = [];
    for (const c of event?.competitions || []) {
        const session = f1Session(c?.type?.abbreviation);
        const start = ms(c?.date);
        if (!session || !Number.isFinite(start)) continue;
        const status = STATUS[edgeKey(espnState(c?.status))];
        const order = (c?.competitors || []).filter(x => Number.isFinite(num(x?.order))).sort((a, b) => a.order - b.order);
        out.push({ competitionId: str(String(c?.id ?? '')), rawCompetitionId: c?.id, id: session.id, name: session.label, start,
            end: ms(c?.endDate) ?? start + (SESSION_MS[session.id] || 3600e3), status, order });
    }
    return out.sort((a, b) => a.start - b.start);
}

/** Driver id -> { team, teamColor } for a finished session (a request per driver, once per session, at most 22). */
async function teamsFor(eventId, session) {
    if (!session?.competitionId || session.status !== 'done') return new Map();
    const known = teamsByCompetition.get(session.competitionId);
    if (known) return known;
    const map = new Map();
    let failed = false;
    const queue = session.order.slice(0, 22);
    let next = 0;
    const worker = async () => {
        while (next < queue.length) {
            const x = queue[next++];
            const r = await fetcher.get(`${CORE}/events/${eventId}/competitions/${session.competitionId}/competitors/${x.id}?lang=en&region=us`);
            if (!r.ok) { failed = true; continue; }
            const team = str(r.json?.vehicle?.manufacturer);
            if (team) map.set(String(x.id), { team, teamColor: colour(r.json?.vehicle?.teamColor) });
        }
    };
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(() => { failed = true; resolve(); }, tuning.teamDeadlineMs); });
    await Promise.race([Promise.all(Array.from({ length: Math.min(tuning.teamConcurrency, queue.length) }, worker)), deadline]);
    clearTimeout(timer);
    if (!failed) {
        if (teamsByCompetition.size >= 8) teamsByCompetition.delete(teamsByCompetition.keys().next().value);
        teamsByCompetition.set(session.competitionId, map);
    }
    return new Map(map); // what had answered by now; a late answer changes nothing returned
}

async function circuitInfo(eventId, registerImage) {
    const ev = await fetcher.get(`${CORE}/events/${eventId}?lang=en&region=us`);
    const circuitId = ev.ok ? idFromRef(ev.json?.circuit?.$ref, 'circuit') : null;
    if (!circuitId) return null;
    const r = await fetcher.get(`${CORE}/circuits/${circuitId}?lang=en&region=us`);
    if (!r.ok) return null;
    const c = r.json || {};
    // #201: the plain circuit diagram (not the circuit-info one) as ESPN's SVG, which the logo cache draws to a
    // transparent PNG 3840 px wide (`?size=3840`; the Apple TV cannot draw SVG, and ESPN's JPEG is only 320 px), light
    // and dark (`circuit-dark`, SVG only). Without an SVG, the raster diagram, never upscaled.
    const diagrams = Array.isArray(c.diagrams) ? c.diagrams : [];
    const find = (rel, ext) => diagrams.find(d => Array.isArray(d?.rel) && d.rel.includes(rel) && ext.test(String(d?.href || '')));
    const SVG = /\.svg(?:$|\?)/i, RASTER = /\.(?:jpe?g|png)(?:$|\?)/i;
    const sized = (d) => {
        if (!d) return null;
        const path = registerImage(d.href);
        return typeof path === 'string' && path.startsWith('/api/logo/') ? `${path}?size=3840` : null;
    };
    return {
        length: str(c.length), laps: num(c.laps), turns: num(c.turns),
        lapRecord: str(c.fastestLapTime), lapRecordYear: num(c.fastestLapYear),
        map: sized(find('circuit', SVG) || find('circuit', RASTER)),
        mapDark: sized(find('circuit-dark', SVG))
    };
}

function standingsOf(json, teams) {
    const children = json?.children;
    if (!Array.isArray(children)) return null;
    const list = (name) => children.find(c => new RegExp(name, 'i').test(String(c?.name || '')))?.standings?.entries || [];
    const stat = (e, ...names) => { for (const n of names) { const s = (e?.stats || []).find(x => x?.name === n); if (s) return num(s.value ?? s.displayValue); } return null; };
    const byName = new Map([...teams.values()].map(t => [t.team.toLowerCase(), t.teamColor]));
    const drivers = list('driver').slice(0, 10).map((e, i) => {
        const t = teams.get(String(e?.athlete?.id)) || null;
        return { pos: stat(e, 'rank') ?? i + 1, name: str(e?.athlete?.displayName), team: t?.team ?? null, teamColor: t?.teamColor ?? null,
            points: stat(e, 'championshipPts', 'points') };
    });
    const constructors = list('constructor').slice(0, 10).map((e, i) => {
        const name = str(e?.team?.displayName);
        return { pos: stat(e, 'rank') ?? i + 1, name, team: null, teamColor: name ? byName.get(name.toLowerCase()) ?? null : null,
            points: stat(e, 'championshipPts', 'points') };
    });
    if (!drivers.length && !constructors.length) return null;
    return { drivers, constructors };
}

/**
 * #202 (C-P `drivers`): the whole grid, every car in the newest finished session (the one the team map is for), as
 * { name, team, teamColor } in a neutral order (by team, then name; an unknown team last), never the standings' order
 * (#164). Null when no session has a finishing order.
 */
function gridOf(session, teams) {
    const seen = new Set();
    const out = [];
    for (const x of session?.order || []) {
        const name = str(x?.athlete?.displayName);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const t = teams.get(String(x.id)) || null;
        out.push({ name, team: t?.team ?? null, teamColor: t?.teamColor ?? null });
    }
    if (!out.length) return null;
    return out.sort((a, b) => (a.team === null) - (b.team === null) || (a.team || '').localeCompare(b.team || '') || a.name.localeCompare(b.name));
}

/** #158: points only as the feed gives them (the scoreboard's results carry none today: null), never a guessed scale. */
function rowsOf(session, teams) {
    return session.order.slice(0, 10).map((x, i) => {
        const t = teams.get(String(x.id)) || null;
        const given = (x?.statistics || []).find(st => /^(?:points|championshipPts)$/.test(String(st?.name || '')));
        return { pos: i + 1, driver: str(x?.athlete?.displayName), team: t?.team ?? null, teamColor: t?.teamColor ?? null,
            points: given ? num(given.value ?? given.displayValue) : null };
    });
}

const SESSION_GRACE_MS = 30 * 60 * 1000;
/**
 * C-I's channels for each session (Map session id -> [channel]): an F1 event (C-I `league` "F1", kind event) naming the
 * session ("Practice 1", "Qualifying"; the race also as "Grand Prix"/"GP" without another session's name), on a channel
 * whose own airing (C-I channel start/end, 0337) covers the session's start within 30 min either way. Best first,
 * once each.
 */
function channelsForSessions(sessions, events, { now, observedAt } = {}) {
    const f1 = (events || []).filter(e => e.league === 'F1' && e.kind === 'event');
    const out = new Map();
    for (const s of sessions) {
        const named = new RegExp(`\\b${s.name.replace(/\s+/g, '\\s+')}\\b`, 'i');
        const seen = new Set();
        const list = [];
        for (const e of f1) {
            const race = s.id === 'race' && /\b(?:grand prix|gp)\b/i.test(e.title) && !/practice|qualifying|sprint/i.test(e.title);
            if (!named.test(e.title) && !race) continue;
            for (const ch of e.channels || []) {
                const start = ch.start ?? e.start;
                const end = ch.end ?? e.end;
                if (!(start <= s.start + SESSION_GRACE_MS && end > s.start - SESSION_GRACE_MS)) continue;
                const key = `${ch.sourceId}:${ch.id}`;
                if (seen.has(key)) continue;
                const kept = overrun.keep(ch, e, s.status === 'live', now, observedAt);
                if (!kept) continue;
                seen.add(key);
                list.push(kept);
            }
        }
        if (list.length) out.set(s.id, list);
    }
    return out;
}

/** The page's ESPN part, built at `now` (sessions with `channels: []`; page() attaches them). Never rejects. */
async function build(now, { registerImage = (u) => u } = {}) {
    const sb = await fetcher.get(`${SITE}/scoreboard`);
    if (!sb.ok) return null;
    const calendar = calendarOf(sb.json);
    if (!calendar.length) return null;
    const index = weekendIndex(calendar, now);
    const entry = calendar[index];
    const [event, standingsAnswer, info] = await Promise.all([
        weekendEvent(entry), fetcher.get(STANDINGS), circuitInfo(entry.eventId, registerImage)
    ]);
    // #161: a weekend that cannot be fetched fails the refresh (the last good page stays), never an empty "before" page.
    if (!event) return null;
    const sessions = sessionsOf(event);
    const race = sessions.find(s => s.id === 'race');
    const started = sessions.some(s => s.status !== 'scheduled');
    const phase = race?.status === 'done' ? 'after' : started ? 'during' : 'before';

    // Results: this weekend's grid once qualifying is done (until the race finishes), else the last finished race.
    let results = null;
    let lastRace = null; // { eventId, event, session }
    const qualifying = sessions.find(s => s.id === 'qualifying');
    if (phase === 'after') lastRace = { eventId: entry.eventId, event, session: race };
    else if (index > 0) {
        const prev = calendar[index - 1];
        const prevEvent = await weekendEvent(prev);
        const prevRace = prevEvent ? sessionsOf(prevEvent).find(s => s.id === 'race' && s.status === 'done') : null;
        if (prevRace) lastRace = { eventId: prev.eventId, event: prevEvent, session: prevRace };
    }
    // One team map for the page: the newest finished session's cars (the latest line-up).
    const teamSource = phase === 'during' && qualifying?.status === 'done' ? { eventId: entry.eventId, session: qualifying } : lastRace;
    const teams = teamSource ? await teamsFor(teamSource.eventId, teamSource.session) : new Map();
    if (phase === 'during' && qualifying?.status === 'done' && race?.status !== 'done') {
        results = { kind: 'grid', title: 'Starting grid · Qualifying', date: qualifying.start, rows: rowsOf(qualifying, teams) };
    } else if (lastRace) {
        const name = raceName(lastRace.event?.shortName) || raceName(lastRace.event?.name);
        results = { kind: 'race', title: `Last race · ${name}`, date: lastRace.session.start, rows: rowsOf(lastRace.session, teams) };
    }

    const standings = standingsAnswer.ok ? standingsOf(standingsAnswer.json, teams) : null;
    if (standings) standings.afterRound = phase === 'after' ? index + 1 : index;

    const tops = (s) => {
        if (s.status !== 'done' || !s.order.length) return null;
        return { kind: TOP_KIND[s.id] || 'fastest', driver: str(s.order[0]?.athlete?.displayName) };
    };
    const value = {
        available: true,
        updatedAt: now,
        weekend: {
            round: index + 1, rounds: calendar.length,
            name: raceName(event?.name) || raceName(entry.label),
            circuit: str(event?.circuit?.fullName),
            city: str(event?.circuit?.address?.city), country: str(event?.circuit?.address?.country),
            phase, info,
            // #347: `card` the session's C-R card id (the collector's), what a recording of it carries as `gameId`
            sessions: sessions.map(s => ({ id: s.id, name: s.name, start: s.start, end: s.end, status: s.status, top: tops(s),
                card: cardOf(s), channels: [] }))
        },
        results,
        standings,
        drivers: teamSource ? gridOf(teamSource.session, teams) : null
    };
    META.set(value, {
        cards: new Map(sessions.map(s => [s.id, cardOf(s)])),
        resultsFrom: results?.kind === 'grid' ? 'qualifying' : results && phase === 'after' ? 'race' : null,
        // #21 (front page banners, never sent on C-P): the last finished race, its card id and every driver's finishing place
        lastRace: lastRace ? { card: cardOf(lastRace.session), name: raceName(lastRace.event?.name) || raceName(lastRace.event?.shortName),
            start: lastRace.session.start, end: lastRace.session.end,
            order: lastRace.session.order.map(x => str(x?.athlete?.displayName)) } : null,
        // Mark (9 Dec, on Apple 423): the banner's bar lists the coming weekends too: the calendar's later rounds, by name
        // and the calendar's (approximate) start, which only orders them
        ahead: calendar.slice(index + 1).map(c => ({ eventId: c.eventId, name: raceName(c.label), start: c.start })).filter(c => c.name),
        // #377 (Codex round 8 on r50-mainfix, high): the season's races, for the spoiler guard's bare "Grand Prix" titles,
        // kept with the page (its results and standings), so a refresh that fails after a new season's calendar never
        // judges the cached season by it
        // round 11: `title` ESPN's own (sponsored) name, as the guide join compares a card's title; `name` the display one
        calendar: calendar.map(c => ({ name: raceName(c.label), title: c.label, start: c.start, end: c.end })).filter(c => c.name)
    });
    return value;
}

/**
 * C-P's answer at `now`: the cached ESPN part (refreshed in the background once stale), or, the first time, the result
 * of a refresh; `{ available: false }` while nothing has been fetched. #157: the sessions' channels are this request's
 * (`deps.channelsFor`: the current guide, this user's order), never kept with the page.
 */
async function page(now = Date.now(), deps = {}) {
    const value = await pageOf(now, deps);
    if (!value.available) return value;
    const out = { ...value, ...require('./sportPeriods').f1Strip(value) }; // #377: the period strip
    const meta = META.get(value);
    if (meta) META.set(out, meta); // facts() of the answer are its read's
    return out;
}

async function pageOf(now = Date.now(), deps = {}) {
    let value = await espnPart(now, deps);
    if (value.available && deps.state) value = await withState(value, now, deps);
    if (!value.available || !deps.channelsFor) return value;
    let channels = new Map();
    try { channels = await deps.channelsFor(value.weekend.sessions, value.updatedAt); } catch (err) { console.warn('[Sport] F1 page channels:', err.message); }
    // #203 (D-42 point 5): a scheduled session whose coverage is on air, starting within 30 min, is `onAir` (sportOnAir.js).
    const out = { ...value, weekend: { ...value.weekend, sessions: value.weekend.sessions.map(s => {
        const list = channels.get(s.id) || [];
        return { ...s, channels: list, ...(onAir.onAir({ status: s.status, start: s.start, now, airings: list }) ? { onAir: true } : {}) };
    }) } };
    // Codex round 8 (high): C-P's spoiler guard reads the calendar from the page it guards (facts()), channels or not
    const meta = META.get(value);
    if (meta) META.set(out, meta);
    return out;
}

/**
 * #297: each session's status from the score collector's store for this account (`deps.state`, sportPageState: its delay;
 * only a fresh or final snapshot), as the front page shows the same session. The collector further on than the page's
 * read (a session it has seen start or finish): the read is renewed at once (sportPageCache.renew: one build, at most
 * every 30 s, landing for the next request), as a finished session's order, teams and results come only from it; a
 * finish the read still lacks after that keeps the page's own status (never a finished session without its result). The
 * page's read newer than the account's delayed view: the collector's status, without the session's top line, and without
 * the results block when it is that session's (the race's result, the grid from qualifying), and without the standings
 * when it is the race or the sprint (their points may be in the read's table: never ahead of the view). The weekend's phase
 * follows the statuses shown. A session the collector holds nothing usable for keeps the page's own.
 */
// The sessions that score championship points: while one is behind the account's delayed view, the read's table (which
// may count it) is held back.
const POINTS = new Set(['race', 'sprint']);

async function withState(value, now, deps) {
    let view = overlay(value, deps.state);
    if (view.renew) {
        const entry = await cache.renew('page', now, () => build(now, deps));
        if (entry?.value?.available && entry.value !== value) view = overlay(entry.value, deps.state);
    }
    return view.value;
}

function overlay(value, state) {
    const { rank } = require('./sportPageState');
    const meta = META.get(value);
    if (!meta) return { value, renew: false };
    let renew = false, changed = false, dropResults = false, dropStandings = false;
    const sessions = value.weekend.sessions.map(s => {
        let seen = null;
        try { seen = state(meta.cards.get(s.id)); } catch { seen = null; }
        const word = seen ? STATUS[seen.snapshot.espn?.key] : null;
        const theirs = rank(word), ours = rank(s.status);
        if (theirs === null || theirs === ours) return s;
        if (theirs > ours) { renew = true; if (word === 'done') return s; }
        changed = true;
        if (theirs < ours && meta.resultsFrom === s.id) dropResults = true;
        if (theirs < ours && POINTS.has(s.id)) dropStandings = true;
        return { ...s, status: word, top: null };
    });
    if (!changed) return { value, renew };
    const race = sessions.find(s => s.id === 'race');
    const phase = race?.status === 'done' ? 'after' : sessions.some(s => s.status !== 'scheduled') ? 'during' : 'before';
    const next = { ...value, weekend: { ...value.weekend, phase, sessions }, results: dropResults ? null : value.results,
        standings: dropStandings ? null : value.standings };
    META.set(next, meta); // #21 (front page banners): facts() of the account's view are its read's
    return { value: next, renew };
}

async function espnPart(now, deps) {
    // #21 (front page banners): `deps.coldWaitMs` waits less for a first build (it carries on for the next request)
    const entry = await cache.get('page', now, () => build(now, deps), { waitMs: deps.coldWaitMs });
    return entry ? entry.value : { available: false };
}

/** #21 (front page banners): what a built page knows beside its answer (the last race), or null. Never sent on C-P. */
function facts(value) {
    const meta = META.get(value);
    return meta ? { lastRace: meta.lastRace || null, ahead: meta.ahead || [], calendar: meta.calendar || [] } : null;
}
/** Tests: a page answer with these facts (the calendar, the last race). */
function withFacts(value, f = {}) { META.set(value, { cards: new Map(), ...f }); return value; }

/** Tests: forget everything. */
function reset() { cache.reset(); teamsByCompetition.clear(); }

module.exports = { withFacts, page, build, reset, facts, fetcher, tuning, TUNING, calendarOf, weekendIndex, sessionsOf, channelsForSessions, gridOf, raceName };
