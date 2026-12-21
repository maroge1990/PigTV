/**
 * Sport (contract C-I). See services/sportsEvents.js for the rules.
 *
 *   GET /api/sports/events?hours=N[&include=all]   (any signed-in user or device, as /api/library; 0148)
 *       -> { now, events: [{ id, kind, title, aliases, league, start, end, live,
 *                            channels: [{ sourceId, id, stableId, name, number, logo, quality, start, end }] }] }
 *          on now or starting within N hours (default 6, 1-72; 0153, was 1-24). 0150: kind "event" and
 *          "replay" by default; include=all adds "show" and "placeholder". Events first
 *          (live, then upcoming, each by start), then replays (on now first), then the
 *          rest; channels best first
 *          Answered from a per-minute cache with an ETag (If-None-Match -> 304); `now` is the minute's start
 *   GET /api/sports/follow           (admin; 0148) -> { keywords, leagues }: since D-42 (0394) the leagues accounts follow, read-only
 *   GET /api/sports/preview          (admin; 0148)
 *       -> { now, events } for the next 72 hours (0153), every kind, each also with `rule`
 *          ("keyword" | "category" | "sportChannel"), `match` (what matched) and
 *          `kindRule` (why it is that kind, e.g. "placeholder: ends in a bare \":\"")
 *   GET/PUT /api/sports/pages/preferences (any user; 0346) -> { spoilerFree, sports, teams, following: { F1, NFL } }, the
 *       account's own since 0391 (#193; the household's before)
 *   GET/PUT /api/sports/follows      (any user; 0391, C-U) -> { spoilerFree, sports: [{ sport, leagues, teams }] }, the account's
 *   GET /api/sports/catalog          (any user; 0391, C-U) -> { sports: [{ sport, leagues: [{ league, label, heading }] }] } what can be followed
 *   GET /api/sports/names/search?q=  (any user; 1.16.0, C-U) -> { query, results: [{ name, espnId, league, sport, logo, kind }] }
 *   GET /api/sports/front            (any user; 0381, D-39) -> the Sport front page (services/sportFront.js)
 *   GET /api/sports/front/banners    (any user; #21, C-Z) -> a banner per follow (services/sportFrontBanners.js)
 *   GET /api/sports/upcoming         (any user; #437, C-AC) -> coming games to the end of each followed season, paged (services/sportUpcoming.js)
 *   GET /api/sports/pages/cricket    (any user; 0383, C-S) -> the Cricket page (services/sportPageCricket.js)
 *   GET /api/sports/pages/league/:league (any user; 0388, C-T) -> any other team league's page (services/sportPageLeague.js)
 *   GET /api/sports/pages/events?league=L (any user; 0428, C-V) -> a tennis, golf, UFC, IndyCar or NASCAR league's week (services/sportPageEvents.js)
 *   GET /api/sports/categories       (admin; 0147)
 *       -> [{category, programmes}] the EPG categories in the live guide with how
 *          many programmes carry each, most used first, at most 200 (web Status page)
 */
const express = require('express');
const router = express.Router();
const { requireAuth, requireAdmin } = require('../auth');
const sportsEvents = require('../services/sportsEvents');
const { applyLogoCache } = require('../services/logoCache');
const channelNumbers = require('../services/channelNumbers');

router.use(requireAuth);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Opt-in additive dashboard API; the existing /events contract is unchanged.
const dashboard = require('../services/sportsDashboard');
// 0381: these legacy routes stay opt-in (PIGTV_SPORTS_DASHBOARD=1); the collector itself runs by default (front page).
const dashboardEnabled = (req, res, next) => dashboard.dashboardEnabled() ? next() : res.status(404).json({ error: 'Sports dashboard disabled' });
// 0446 (#49, Codex Apple batch 6): the front page applies each account's score delay, and it runs by default, so its
// preferences are open whenever the collector is (or the dashboard flag), not only with PIGTV_SPORTS_DASHBOARD=1.
// #238: the pages that show live scores keep the score collector at its 30 s pace for 5 minutes (sportsDashboard.noteLook).
const SCORE_PAGE = /^\/(front(\/banners)?|dashboard|pages\/(?!preferences$)[^/]+(\/[^/]+)?)$/;
router.use((req, res, next) => {
    if (req.method === 'GET' && SCORE_PAGE.test(req.path)) { try { dashboard.noteLook(); } catch { /* never fails a page */ } }
    // #272: the events list keeps the event-list rebuild and the fixture refresh running for 5 minutes, not the score collector
    else if (req.method === 'GET' && req.path === '/events') { try { require('../services/sportDemand').noteAsk(); } catch { /* never fails a page */ } }
    next();
});
const preferencesEnabled = (req, res, next) => dashboard.collectorEnabled() || dashboard.dashboardEnabled() ? next()
    : res.status(404).json({ error: 'Sports dashboard disabled' });
router.get('/preferences', preferencesEnabled, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try { res.json(dashboard.store().preferences(req.user.id)); }
    catch { res.status(500).json({ error: 'Could not read sports preferences' }); }
});
router.put('/preferences', preferencesEnabled, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try { res.json(dashboard.store().updatePreferences(req.user.id, req.body)); }
    catch (err) { res.status([400,409].includes(err.status) ? err.status : 500).json({ error: err.status ? err.message : 'Could not save sports preferences' }); }
});
router.get('/dashboard', dashboardEnabled, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const league = req.query.league === undefined ? null : require('../services/sportsClassify').canonicalLeague(req.query.league);
    if (req.query.league !== undefined && !league) return res.status(400).json({ error: 'Unknown sports league' });
    try {
        channelNumbers.ensureChannelNumbers();
        dashboard.store(); // Ensure opt-in tables exist before the read-only worker opens them.
        const now = Date.now();
        const cached = await sportsEvents.eventsResponse({ hours: 72, userId: req.user.id, now, decorateChannels });
        const fixtures = require('../services/sportsFixtures');
        const leagues = fixtures.neededLeagues(undefined, { rules: false }); // the followed leagues' shelves, never a rule's
        // #191: a live game's airings that ended within the overrun window (sportOverrun.js) keep its channels.
        const endedEvents = await sportsEvents.endedEvents({ leagues, userId: req.user.id, now, decorateChannels });
        const response = await dashboard.response({ eventsBody: cached.body, options: { now,
            userId: req.user.id, league, timezone: dashboard.timezone(), leagues,
            broadLeagues: fixtures.categoryLeagues(), follow: sportsEvents.getFollow(), endedEvents } });
        applyLogoCache(response.games.flatMap(g => g.competitors));
        for (const g of response.games) delete g.competitionLogo; // C-R's only (sportFront), never a raw address here
        res.json(response);
    } catch { res.status(500).json({ error: 'Could not list the sports dashboard' }); }
});

// 0381 (D-39): the Sport front page, from the household's followed sports and teams (sportPagePrefs) and the collector's
// scores. 0503 (D-54): served with the collector off too, then without game cards (sportFront.front).
router.get('/front', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        channelNumbers.ensureChannelNumbers();
        const now = Date.now();
        res.json(await require('../services/sportFront').front({ userId: req.user.id, now,
            // 0459: as far ahead as the guide runs, so a followed game days away shows its channels (cards stay 72 h)
            events: () => sportsEvents.eventsResponse({ reach: true, userId: req.user.id, now, decorateChannels }),
            // #191: the followed sports' airings that ended within the overrun window (sportOverrun.js)
            ended: (leagues) => sportsEvents.endedEvents({ leagues, userId: req.user.id, now, decorateChannels }) }));
    } catch (err) {
        console.error('[Sports] front page failed:', err.message);
        res.status(500).json({ error: 'Could not build the sport front page' });
    }
});

// #21 (C-Z): the Sport front page's banners, one per follow in C-R's order (services/sportFrontBanners.js). Spoilers are
// applied here (the account's spoiler-free switch, this login's recordings); any source that fails is left out.
router.get('/front/banners', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
        channelNumbers.ensureChannelNumbers();
        const now = Date.now();
        res.json(await require('../services/sportFrontBanners').banners({ userId: req.user.id, now,
            events: () => sportsEvents.eventsResponse({ reach: true, userId: req.user.id, now, decorateChannels }),
            ended: (leagues) => sportsEvents.endedEvents({ leagues, userId: req.user.id, now, decorateChannels }) }));
    } catch (err) {
        console.error('[Sports] front page banners failed:', err.message);
        res.status(500).json({ error: 'Could not build the sport front page banners' });
    }
});

// #437 (C-AC): Upcoming to the end of each followed season, paged (services/sportUpcoming.js): the near window is /front's
// own cards (a failure there answers 500, as /front); the season schedules and calendars past it never fail the answer
// (`complete: false`). A bad cursor is a 400 before anything is built.
router.get('/upcoming', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const upcoming = require('../services/sportUpcoming');
    let query;
    try { query = upcoming.parseQuery(req.query); } catch (err) {
        if (err.status === 400) return res.status(400).json({ error: err.code });
        return res.status(500).json({ error: 'Could not list the upcoming games' });
    }
    try {
        channelNumbers.ensureChannelNumbers();
        const now = Date.now();
        res.json(await upcoming.upcoming({ userId: req.user.id, now, query,
            events: () => sportsEvents.eventsResponse({ reach: true, userId: req.user.id, now, decorateChannels }),
            ended: (leagues) => sportsEvents.endedEvents({ leagues, userId: req.user.id, now, decorateChannels }) }));
    } catch (err) {
        console.error('[Sports] upcoming failed:', err.message);
        res.status(500).json({ error: 'Could not list the upcoming games' });
    }
});

// Logos as the library hands them out: the EPG's icon when the playlist has none,
// then our cached /api/logo/<key> path. Run once per build of the event list, on the main
// thread (it writes the logo cache) and over the channels the events name, in slices.
function decorateChannels(channels) {
    try {
        require('./library').fillMissingLogos(channels);
        applyLogoCache(channels);
    } catch (err) {
        console.warn('[Sports] logos:', err.message);
    }
}

router.get('/events', async (req, res) => {
    try {
        channelNumbers.ensureChannelNumbers(); // as /api/library (0117)
        const include = req.query.include === 'all' ? 'all' : undefined;
        // The serialised answer, kept per minute (sportsEvents.eventsResponse): a repeat is a buffer
        // send, and the ETag lets a client that sends If-None-Match have a 304. `no-cache` rather
        // than the router's `no-store` so such a client may keep the body to revalidate; one that
        // never asks gets the 200 it always did.
        // #297: with a game still being played past its guide slot (sportsEvents.overrunning)
        const r = await sportsEvents.eventsResponse({ hours: req.query.hours, userId: req.user.id, include, decorateChannels, pastSlot: true });
        res.set({ 'Cache-Control': 'private, no-cache', ETag: r.etag, Vary: 'Accept-Encoding' });
        if (req.fresh) return res.status(304).end();
        res.type('json');
        if (req.acceptsEncodings('gzip', 'identity') === 'gzip' && r.body.length > 1024) { // 0894: negotiated, gzip;q=0 is no
            // compressed once per cached answer, not per request (the compression middleware
            // leaves a response that already has a Content-Encoding alone)
            const gz = await r.gzip();
            res.set('Content-Encoding', 'gzip');
            return res.send(gz);
        }
        res.send(r.body);
    } catch (err) {
        console.error('[Sports] events failed:', err.message);
        res.status(500).json({ error: 'Could not list the sport events' });
    }
});

// #272 (D-3): the five sport pages share one handler shape. 404 when ESPN fixtures are off; `prepare(req, res)` (optional)
// validates the request before anything is built and either answers it itself (returns false) or returns what the
// handler needs; the channel numbers are ensured unless `channelNumbers: false`; the handler returns the page, which
// goes out as JSON; any throw is logged and answered 500 with the page's own message.
function pageRoute({ name, error, channelNumbers: ensureNumbers = true, prepare, rec = null }, handler) {
    return async (req, res) => {
        if (!require('../services/sportsFixtures').enabled()) return res.status(404).json({ error: 'Sport pages are off on this server' });
        let ctx;
        if (prepare) { ctx = prepare(req, res); if (ctx === false) return undefined; }
        try {
            if (ensureNumbers) channelNumbers.ensureChannelNumbers();
            const page = await handler(req, ctx);
            // #377: this account's recording state and spoilers, laid over the shared page here, never kept with it
            return res.json(rec ? require('../services/sportPageRec').forUser(rec, page, req.user.id) : page);
        } catch (err) {
            console.error(`[Sports] ${name} page failed:`, err.message);
            return res.status(500).json({ error });
        }
    };
}

// #21 (0340, C-P): the Formula 1 page. On whenever ESPN fixtures are (PIGTV_SPORT_FIXTURES).
const HOUR_MS = 60 * 60 * 1000;
router.get('/pages/f1', pageRoute({ name: 'F1', error: 'Could not build the Formula 1 page', rec: 'f1' }, async (req) => {
    const f1 = require('../services/sportPageF1');
    const now = Date.now();
    return f1.page(now, {
        // #297: each session's status from the score collector's store, with this account's score delay
        ...require('../services/sportPageState').deps(req.user.id, now),
        registerImage: require('../services/logoCache').registerLogo,
        // #160: only F1's events around the sessions are ordered and built, not the whole 72 h answer.
        // #191: with the airings ended within the overrun window, which a live session's channels keep (sportOverrun.js).
        channelsFor: async (sessions, observedAt) => !sessions.length ? new Map() : f1.channelsForSessions(sessions,
            await sportsEvents.leagueEvents({ league: 'F1', from: Math.min(...sessions.map(s => s.start)) - HOUR_MS,
                to: Math.max(...sessions.map(s => s.end)) + HOUR_MS, userId: req.user.id, now, decorateChannels, ended: true }), { now, observedAt })
    });
}));

// #21 (0379, C-Q): the NFL page, as the F1 page: on whenever ESPN fixtures are.
router.get('/pages/nfl', pageRoute({ name: 'NFL', error: 'Could not build the NFL page', rec: 'nfl' }, async (req) => {
    const nfl = require('../services/sportPageNFL');
    const now = Date.now();
    // #377: the account's followed team, marked in the conference standings (its conference the `focus`)
    let names = [];
    try { const prefs = require('../services/sportPagePrefs').get(req.user.id); names = [...(prefs.teams?.NFL || []), prefs.following?.NFL].filter(Boolean); } catch { names = []; }
    return nfl.withFocus(await nfl.page(now, {
        // #377: ?period= selects another week (fetched alone)
        period: typeof req.query.period === 'string' ? req.query.period : undefined,
        // #272 (batch D): each game's state from the score collector's store, with this account's score delay
        ...require('../services/sportPageState').deps(req.user.id, now),
        registerImage: require('../services/logoCache').registerLogo,
        // Only the NFL's events around the two weeks' games are ordered and built, as for F1 (#160); #191 as F1.
        channelsFor: async (games, teams, observedAt) => !games.length ? new Map() : nfl.channelsForGames(games,
            await sportsEvents.leagueEvents({ league: 'NFL', ...nfl.spanOf(games), userId: req.user.id, now, decorateChannels, ended: true }),
            new Map(Object.entries(teams || {})), { now, observedAt })
    }), names);
}));

// #21 (0383, C-S): the Cricket page, as the NFL page: on whenever ESPN fixtures are. The lead follows the household's
// followed cricket teams (sportPagePrefs `teams.Cricket`).
router.get('/pages/cricket', pageRoute({ name: 'Cricket', error: 'Could not build the Cricket page', rec: 'cricket' }, async (req) => {
    const cricket = require('../services/sportPageCricket');
    const cricketFollow = require('../services/sportPagePrefs').follows(req.user.id).sports.find(s => s.sport === 'Cricket');
    const now = Date.now();
    return cricket.page(now, {
        // #297: each match's status and score from the score collector's store, with this account's score delay
        ...require('../services/sportPageState').deps(req.user.id, now),
        // The Cricket sport's names, whichever of its leagues are followed (0393, Codex round 1), and those leagues (#195).
        followed: cricketFollow?.teams || [],
        leagues: cricketFollow?.leagues || [],
        registerImage: require('../services/logoCache').registerLogo,
        // Only cricket's events around the matches' days are ordered and built, as for F1 (#160), for each league a
        // cricket programme can be filed under; #191 as F1.
        channelsFor: async (airings, observedAt) => cricket.channelsForMatches(airings, (await Promise.all(cricket.LEAGUES.map(league =>
            sportsEvents.leagueEvents({ league, ...cricket.spanOf(airings), userId: req.user.id, now, decorateChannels, ended: true })))).flat(), { now, observedAt })
    });
}));

// #21 (0388, C-T): the page of any other ESPN team league (sportPageLeague.LEAGUES; /api/info `sportPageLeagues`), as the
// NFL page: on whenever ESPN fixtures are. An unknown league, or one with its own page (F1, NFL, cricket), is a 404.
router.get('/pages/league/:league', pageRoute({ name: 'league', error: 'Could not build the sport page', rec: 'league',
    prepare: (req, res) => {
        const league = require('../services/sportPageLeague').leagueOf(req.params.league);
        if (!league) { res.status(404).json({ error: 'No sport page for that league' }); return false; }
        return league;
    } }, async (req, league) => {
    const leaguePage = require('../services/sportPageLeague');
    const now = Date.now();
    return leaguePage.page(league, now, {
        // #377: ?period= selects another round or day (fetched alone)
        period: typeof req.query.period === 'string' ? req.query.period : undefined,
        // #272 (batch D): each game's state from the score collector's store, with this account's score delay
        ...require('../services/sportPageState').deps(req.user.id, now),
        registerImage: require('../services/logoCache').registerLogo,
        followed: () => require('../services/sportPagePrefs').get(req.user.id).teams[league] || [],
        // Only this league's events around the page's games are ordered and built, as for F1 (#160); #191 as F1.
        channelsFor: async (games, observedAt) => !games.length ? new Map() : leaguePage.channelsForGames(games,
            await sportsEvents.leagueEvents({ league, ...leaguePage.spanOf(games), userId: req.user.id, now, decorateChannels, ended: true }), { now, observedAt })
    });
}));

// 0428 (C-V, #197, D-43): this week's events of a tennis, golf, UFC, IndyCar or NASCAR league, as the other pages: on
// whenever ESPN fixtures are. `followed` names come from the account's follows in the league's sport (C-U). Unlike the
// others it has no channels to number and a bad league is a 400.
router.get('/pages/events', pageRoute({ name: 'events', error: 'Could not build the sport page', channelNumbers: false, rec: 'events',
    prepare: (req, res) => {
        const events = require('../services/sportPageEvents');
        const league = events.leagueOf(req.query.league);
        if (!league) { res.status(400).json({ error: `league must be one of: ${events.LEAGUES.join(', ')}` }); return false; }
        return league;
    } }, async (req, league) => {
    const sport = require('../services/sportCatalog').sportOf(league);
    const names = require('../services/sportPagePrefs').follows(req.user.id).sports.find(s => s.sport === sport)?.teams || [];
    const now = Date.now();
    // #297: each event's status from the score collector's store, with this account's score delay; #328: and the page's
    // own detail (set scores, positions, results) from a read at least that delay old while the event is on
    const { event, delay } = require('../services/sportPageState').deps(req.user.id, now);
    return require('../services/sportPageEvents').page(league, now, { names, event, delay });
}));

// #68, #67 (0346, C-P): the sport pages' spoiler-free switch and followed names; the account's own since 0391 (#193, D-41).
router.get('/pages/preferences', (req, res) => {
    try { res.json(require('../services/sportPagePrefs').get(req.user.id)); }
    catch { res.status(500).json({ error: 'Could not read the sport page preferences' }); }
});
router.put('/pages/preferences', (req, res) => {
    try { res.json(require('../services/sportPagePrefs').update(req.user.id, req.body)); }
    catch (err) { res.status(err.status === 400 ? 400 : 500).json({ error: err.status === 400 ? err.message : 'Could not save the sport page preferences' }); }
});

// #193 (0391, C-U, D-41): what this account follows, sport by sport, and what can be followed.
// #431 (1.19.0, C-U additive): each `teamIds` entry also carries its club's roster badge (`logo`, a logo handle) and
// ESPN's short name (`shortName`) when the kept roster of its league has that ESPN id (Football, Cricket and Rugby union
// number a club once across competitions, so there any of the sport's rosters will do). A new favourite then shows its
// badge at once, whatever name it was stored under. Never asks ESPN; a roster that cannot be read adds nothing.
const SHARED_IDS = new Set(['Football', 'Cricket', 'Rugby union']);
function withTeamDetails(follows) {
    const fixtures = require('../services/sportsFixtures');
    const { registerLogo } = require('../services/logoCache');
    const catalog = require('../services/sportCatalog');
    const rosters = new Map();
    const rosterOf = league => {
        // Codex R1: through soundTeams, so a favourite saved under ESPN's misnamed entry (the GCFC "Sydney Swans") gets no
        // badge or name from it
        if (!rosters.has(league)) { try { rosters.set(league, fixtures.soundTeams(fixtures.teamsOf(league))); } catch { rosters.set(league, []); } }
        return rosters.get(league);
    };
    for (const s of Array.isArray(follows?.sports) ? follows.sports : []) {
        if (!Array.isArray(s.teamIds)) continue;
        const others = SHARED_IDS.has(s.sport) ? (catalog.SPORTS.find(x => x.sport === s.sport)?.leagues || []) : [];
        s.teamIds = s.teamIds.map(t => {
            let team = null;
            for (const league of [t.league, ...others.filter(l => l !== t.league)]) {
                team = rosterOf(league).find(r => r && String(r.id) === t.espnId);
                if (team) break;
            }
            if (!team) return t;
            let logo = null;
            if (typeof team.logo === 'string' && team.logo) { try { logo = registerLogo(team.logo); } catch { logo = null; } }
            const shortName = typeof team.shortDisplayName === 'string' && team.shortDisplayName.trim() ? team.shortDisplayName.trim().slice(0, 60) : null;
            return { ...t, ...(typeof logo === 'string' && logo.startsWith('/api/logo/') ? { logo } : {}), ...(shortName ? { shortName } : {}) };
        });
    }
    return follows;
}

router.get('/follows', (req, res) => {
    try { res.json(withTeamDetails(require('../services/sportPagePrefs').follows(req.user.id))); }
    catch { res.status(500).json({ error: 'Could not read what you follow' }); }
});
router.put('/follows', (req, res) => {
    try { res.json(withTeamDetails(require('../services/sportPagePrefs').setFollows(req.user.id, req.body))); }
    catch (err) { res.status(err.status === 400 ? 400 : 500).json({ error: err.status === 400 ? err.message : 'Could not save what you follow' }); }
});
// 0420 (0419 Codex round 1, medium): a league's roster is asked of ESPN once at a time, and an empty or failed answer is not
// asked again for ROSTER_RETRY (rosterFor keeps only a roster that has teams).
const ROSTER_RETRY = 60 * 60 * 1000;
const rosterAsks = new Map(); // league -> { at, pending }
async function rosterOnce(league, now = Date.now()) {
    const fixtures = require('../services/sportsFixtures');
    const kept = fixtures.teamsOf(league);
    if (kept.length) return kept;
    const ask = rosterAsks.get(league);
    if (ask?.pending) return ask.pending;
    if (ask && now - ask.at < ROSTER_RETRY) return [];
    const pending = fixtures.rosterFor(league).catch(() => []).finally(() => { rosterAsks.set(league, { at: Date.now(), pending: null }); });
    rosterAsks.set(league, { at: now, pending });
    return pending;
}
router._rosterAsks = rosterAsks; // tests

// #199 (C-U): the names that can be followed in one league, for Settings › Sport's search: its teams (ESPN's roster, read
// once and kept; the International groups' stored roster) and whoever the collector's cards list (feed leagues' sides,
// players, fighters and drivers). { league, kind: 'team'|'person', names } in name order.
router.get('/names', async (req, res) => {
    try {
        const catalog = require('../services/sportCatalog');
        const league = typeof req.query.league === 'string' ? req.query.league : '';
        const sport = catalog.sportOf(league);
        if (!sport) return res.status(400).json({ error: 'league must be a catalogue league (GET /api/sports/catalog)' });
        const fixtures = require('../services/sportsFixtures');
        const names = new Set();
        const roster = fixtures.ESPN_LEAGUE_PATHS[league] && !catalog.isCricket(league) ? await rosterOnce(league) : fixtures.teamsOf(league);
        for (const t of roster) if (t?.displayName) names.add(t.displayName);
        // #202: F1's whole grid from its page (kept there; fetched once if cold), not only the drivers the collected
        // sessions list (a session before it runs lists none).
        if (league === 'F1' && fixtures.enabled()) {
            try {
                const page = await require('../services/sportPageF1').page(Date.now(), { registerImage: require('../services/logoCache').registerLogo });
                for (const d of page.drivers || []) if (d?.name) names.add(d.name);
            } catch (err) { console.warn('[Sports] F1 grid for the names:', err.message); }
        }
        // 0999 (Codex round 2 on 0998, M2): with results withheld from this account (spoilers hidden or a score delay) a
        // tennis card adds only the names known before any result (sportsDashboard.playersFor: its `safePlayers`), never
        // who is still in the draw
        let spoilerFree = true;
        try { spoilerFree = require('../services/sportPagePrefs').follows(req.user.id).spoilerFree === true; } catch { spoilerFree = true; }
        const withheld = spoilerFree || require('../services/sportPageState').delayOf(req.user.id) > 0;
        const dashboard = require('../services/sportsDashboard');
        for (const g of dashboard.store().catalog()) {
            if (g.league !== league) continue;
            for (const c of g.competitors || []) if (c.name) names.add(c.name);
            for (const p of dashboard.playersFor(g, withheld) || []) names.add(p);
        }
        res.json({ league, kind: catalog.followsOf(sport), names: [...names].filter(n => n && n !== 'TBD').sort((a, b) => a.localeCompare(b)).slice(0, 2000) });
    } catch (err) {
        console.error('[Sports] names failed:', err.message);
        res.status(500).json({ error: 'Could not list the names' });
    }
});

// 1.16.0 (C-U, Settings › Sport › Add favourite): names that can be followed across every catalogue league, from the
// same sources as /names (the ESPN rosters the server keeps: every followed league's, kept by the fixture refresh, and
// any /names has read; the collector's sides and players, with its spoiler rule), each with its ESPN team id where one
// is known. Never asks ESPN itself: one search would otherwise ask for every catalogue league's roster. Teams first, then
// people; a name starting with the text first.
const SEARCH_MAX = 40;
router.get('/names/search', async (req, res) => {
    try {
        const q = typeof req.query.q === 'string' ? req.query.q.replace(/\s+/g, ' ').trim() : '';
        if (q.length < 2 || q.length > 60) return res.status(400).json({ error: 'q must be 2 to 60 characters' });
        const catalog = require('../services/sportCatalog');
        const fixtures = require('../services/sportsFixtures');
        const { personKey } = require('../services/textFold.mts');
        const { registerLogo } = require('../services/logoCache');
        const wanted = personKey(q);
        if (!wanted) return res.json({ query: q, results: [] });
        const leagues = catalog.SPORTS.flatMap(s => s.leagues);
        const rosters = new Map(leagues.map(league => [league, fixtures.teamsOf(league)]));
        let spoilerFree = true;
        try { spoilerFree = require('../services/sportPagePrefs').follows(req.user.id).spoilerFree === true; } catch { spoilerFree = true; }
        const withheld = spoilerFree || require('../services/sportPageState').delayOf(req.user.id) > 0;
        const found = new Map(); // league + id (or name) -> result
        const rosterLogo = new Map(); // league + ESPN id -> the roster's badge (filled below, before any row is added)
        const add = (league, name, espnId, logo, also = [], fromRoster = false) => {
            if (typeof name !== 'string' || !name.trim() || name === 'TBD') return;
            const clean = name.replace(/\s+/g, ' ').trim();
            const key = personKey(clean);
            // found by its name or ESPN's short name ("Man United"); listed by its name
            const keys = [key, ...also.filter(a => typeof a === 'string').map(personKey)];
            const hit = keys.find(k => k.startsWith(wanted)) || keys.find(k => k.includes(wanted));
            if (!hit) return;
            const id = espnId !== undefined && espnId !== null && /^\d{1,20}$/.test(String(espnId)) ? String(espnId) : null;
            if (id && rosterLogo.has(`${league}\n${id}`)) logo = rosterLogo.get(`${league}\n${id}`);
            const k = `${league}\n${id ?? `n:${key}`}`;
            // one row per team: rows of one name in a league join only when their ids agree or one has none (Codex R2:
            // two ids are two teams, whichever source listed them)
            const had = found.get(k) || [...found.values()].find(r => r.league === league && personKey(r.name) === key
                && (!r.espnId || !id || r.espnId === id));
            if (had) {
                if (!had.espnId && id) { found.delete(`${league}\nn:${key}`); found.set(k, { ...had, espnId: id, logo: had.logo || logo || null }); }
                else if (!had.logo && logo) had.logo = logo;
                return;
            }
            const sport = catalog.sportOf(league);
            found.set(k, { name: clean, espnId: id, league, sport, logo: logo || null, kind: catalog.followsOf(sport), _key: hit, fromRoster });
        };
        // a roster entry soundRoster left out (league, id, name): no row from a game naming that side so either
        const dropped = new Set();
        const kept = new Map();
        for (const [league, roster] of rosters) {
            kept.set(league, fixtures.soundTeams(roster));
            for (const t of roster || []) if (t?.id != null && !kept.get(league).includes(t)) dropped.add(`${league}\n${t.id}\n${personKey(String(t.displayName))}`);
            // Codex R1: each kept roster badge by league and ESPN id, before the text filters anything, so a row a game
            // brings (found only by a game alias) still shows its roster badge rather than the game feed's
            for (const t of kept.get(league)) if (t?.id != null && typeof t.logo === 'string' && t.logo) rosterLogo.set(`${league}\n${t.id}`, t.logo);
        }
        for (const [league, list] of kept) for (const t of list) add(league, t?.displayName, t?.id, t?.logo, [t?.shortDisplayName], true);
        const dashboard = require('../services/sportsDashboard');
        for (const g of dashboard.store().catalog()) {
            if (!catalog.sportOf(g.league)) continue;
            // an ESPN game's sides carry ESPN team ids; another feed's (AFLW, NRLW...) are its own: no espnId
            const espnGame = typeof g.id === 'string' && g.id.startsWith('espn:');
            for (const c of g.competitors || []) {
                if (espnGame && dropped.has(`${g.league}\n${c.id}\n${personKey(String(c.name))}`)) continue;
                add(g.league, c.name, espnGame ? c.id : null, c.logo, Array.isArray(c.aliases) ? c.aliases : []);
            }
            for (const p of dashboard.playersFor(g, withheld) || []) add(g.league, p, null, null);
        }
        const order = new Map(leagues.map((l, i) => [l, i]));
        const results = [...found.values()].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'team' ? -1 : 1)
            || (a._key.startsWith(wanted) ? 0 : 1) - (b._key.startsWith(wanted) ? 0 : 1)
            || a.name.localeCompare(b.name) || (order.get(a.league) ?? 999) - (order.get(b.league) ?? 999))
            .slice(0, SEARCH_MAX)
            .map(({ _key, fromRoster, logo, ...r }) => ({ ...r, logo: logo ? registerLogo(logo) : null }));
        res.json({ query: q, results });
    } catch (err) {
        console.error('[Sports] names search failed:', err.message);
        res.status(500).json({ error: 'Could not search the names' });
    }
});

// #198 (D-41 point 2): the other competitions this account's followed teams play in, and "No thanks".
router.get('/suggestions', async (req, res) => {
    try { res.json({ suggestions: await require('../services/sportSuggestions').suggestions(req.user.id) }); }
    catch (err) { console.error('[Sports] suggestions failed:', err.message); res.status(500).json({ error: 'Could not read the suggestions' }); }
});
router.post('/suggestions/decline', (req, res) => {
    try { require('../services/sportSuggestions').decline(req.user.id, req.body || {}); res.json({ success: true }); }
    catch (err) { res.status(err.status === 400 ? 400 : 500).json({ error: err.status === 400 ? err.message : 'Could not save that' }); }
});
router.get('/catalog', (req, res) => {
    res.json({ sports: require('../services/sportCatalog').publicCatalog() });
});

router.get('/preview', requireAdmin, async (req, res) => {
    try {
        res.json(await sportsEvents.eventsFor({ hours: sportsEvents.MAX_HOURS, userId: req.user.id, withRule: true, include: 'all', decorateChannels }));
    } catch (err) {
        console.error('[Sports] preview failed:', err.message);
        res.status(500).json({ error: 'Could not list the sport events' });
    }
});

router.get('/follow', requireAdmin, (req, res) => {
    try {
        // 0185: the leagues the server knows by name, for the Sports tab's list; `fixtures` says
        // whether real kickoff times are fetched for it (ESPN).
        const { LEAGUES } = require('../services/sportsClassify');
        const { ESPN_LEAGUE_PATHS } = require('../services/sportsFixtures');
        const NO_ROSTER = new Set(['F1', 'IPL', 'BBL']); // sessions, or cricket ids with no team list
        const leagues = LEAGUES.map(l => ({ name: l.name, fixtures: Boolean(ESPN_LEAGUE_PATHS[l.name]) || require('../services/sportCatalog').CRICKET_GROUPS.includes(l.name),
            teams: Boolean(ESPN_LEAGUE_PATHS[l.name]) && !NO_ROSTER.has(l.name) }))
            .sort((a, b) => a.name.localeCompare(b.name));
        res.json({ keywords: sportsEvents.getFollow(), leagues });
    } catch (err) {
        console.error('[Sports] follow list failed:', err.message);
        res.status(500).json({ error: 'Could not read the follow list' });
    }
});

router.get('/categories', requireAdmin, (req, res) => {
    try {
        res.json(sportsEvents.categoryCounts());
    } catch (err) {
        console.error('[Sports] categories failed:', err.message);
        res.status(500).json({ error: 'Could not count the EPG categories' });
    }
});

// #57: the library search decorates the sport events' channels the same way.
router.decorateChannels = decorateChannels;

module.exports = router;
