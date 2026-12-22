/**
 * The league pages' data and choices: which league, its round, table and map.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(SportsPage.prototype, {
    /**
     * The league whose own page is shown: the route's; on a wide window a sport page's chosen (or opening) league too,
     * embedded under the banner as on iPad (#326). A phone's sport page links the league page instead.
     */
    shownLeague() {
        const { sport, league } = this.route;
        if (league) return league;
        if (!sport || !this.front) return null;
        return SportView.openingLeague(sport, this.front, this.chosen[sport] || null);
    },

    /** What the shown league's page is: 'league', 'nfl', … ('games': its C-R games only). */
    leagueKind() {
        const { sport } = this.route, league = this.shownLeague();
        return league ? SportView.leagueContent(league, sport, this.features || {}) : null;
    },

    leagueKey() {
        const kind = this.leagueKind(), league = this.shownLeague();
        return kind === 'nfl' || kind === 'f1' || kind === 'cricket' ? kind : kind === 'league' || kind === 'events' ? `${kind}:${league}` : null;
    },

    /**
     * The route's league page (C-T or C-Q), asked with every refresh while it is shown (the server keeps ESPN's answer
     * 2 to 60 minutes). A failed read keeps what was shown, marked out of date. One request at a time per page.
     */
    async loadLeague() {
        await this.loadFeatures();
        const key = this.leagueKey(), league = this.shownLeague();
        if (!key || !this.active) return;
        const lp = this.leaguePages[key] || (this.leaguePages[key] = { answer: null, failed: false, loaded: false, stale: false, updatedAt: null });
        if (lp.asking) return lp.asking;
        lp.asking = this.askLeague(key, league, lp).finally(() => { lp.asking = null; });
        return lp.asking;
    },

    async askLeague(key, league, lp) {
        let url = ['nfl', 'f1', 'cricket'].includes(key) ? `/sports/pages/${key}`
            : key.startsWith('events:') ? `/sports/pages/events?league=${encodeURIComponent(league)}` : `/sports/pages/league/${encodeURIComponent(league)}`;
        // round 50 (C-X): a period chosen on the strip is asked for by key, once the server has shown it sends periods
        const period = SportsPage.periodToAsk(key, lp, this.fixtureChoice[key]);
        if (period) url += `${url.includes('?') ? '&' : '?'}period=${encodeURIComponent(period)}`;
        try {
            const answer = await API.request('GET', url);
            if (!answer || typeof answer !== 'object') throw new Error('Invalid league answer');
            // "not ready yet" keeps a page already shown
            if (answer.available === false && lp.answer && lp.answer.available !== false) lp.stale = true;
            else { lp.answer = answer; lp.stale = false; lp.updatedAt = Date.now(); }
            lp.failed = false;
        } catch (err) {
            console.warn('Sport: the league page could not be loaded:', err && err.message);
            if (lp.answer) lp.stale = true; else lp.failed = true;
        }
        lp.loaded = true;
        this.render();
    },

    /** The followed names in a league (the account's teams there; the NFL's older single follow too). */
    followingIn(league) {
        const p = this.prefsAnswer || {};
        const names = [...((p.teams && p.teams[league]) || [])];
        if (league === 'NFL' && p.following && p.following.NFL) names.push(p.following.NFL);
        if (league === 'F1' && p.following && p.following.F1 && !names.includes(p.following.F1)) names.push(p.following.F1);
        return names.filter(n => typeof n === 'string');
    },

    /** The circuit map behind a race hero (C-P `info.map`), asked once. */
    async loadMap() {
        const g = SportView.game(this.front || {}, this.shownHeroId());
        if (!g || g.league !== 'F1' || this.f1Asked) return;
        this.f1Asked = true;
        try {
            const page = await API.request('GET', '/sports/pages/f1');
            const info = page?.weekend?.info;
            const dark = typeof document !== 'undefined' && document.documentElement?.getAttribute?.('data-theme') === 'dark';
            const pick = (dark && info?.mapDark) || info?.map;
            this.f1Map = typeof pick === 'string' && /^\/api\/logo\/[A-Za-z0-9_.-]+(\?size=\d+)?$/.test(pick) ? pick : null;
            this.render();
        } catch { this.f1Asked = false; }
    },

    /** Where a page's choices (round, standings view, conference) are kept: its page key, else its league's games. */
    choiceKey() {
        const league = this.shownLeague();
        return this.leagueKey() || (league ? `games:${league}` : null);
    },

    /** A round, a standings view or a table group chosen on a league page. */
    chooseFixture(choice) {
        const key = this.choiceKey();
        if (!key) return;
        this.fixtureChoice[key] = { ...(this.fixtureChoice[key] || {}), ...choice };
        this.render();
    },

    /**
     * Round 50: a strip chip pressed: that period's games show; a league or NFL period the answer does not hold yet is
     * asked for (`?period=`, C-X) when the server sends periods.
     */
    choosePeriod(key) {
        this.chooseFixture({ round: key });
        const lk = this.leagueKey(), lp = lk && this.leaguePages[lk];
        if (lp && SportsPage.periodToAsk(lk, lp, this.fixtureChoice[lk])) this.loadLeague();
    },

    /** A league chosen on a sport page (the banner's list, or a chip on a phone): its games show below. */
    chooseLeague(el) {
        const { sport } = this.route;
        if (!sport || !this.front) return;
        const index = el.getAttribute('data-index');
        const league = el.getAttribute('data-league') || (index != null ? SportView.sportLeagues(sport, this.front)[Number(index)]?.league : null);
        if (!league) return;
        this.chosen[sport] = league;
        this.render();
        this.loadLeague();
    }
});

Object.assign(SportsPage, {
    /** The period a league or NFL page asks for: the chosen one its answer does not hold, when the answer has periods. */
    periodToAsk(key, lp, choice) {
        const a = lp && lp.answer, round = choice && choice.round;
        if (!round || !a || !Array.isArray(a.periods) || !(key === 'nfl' || String(key).startsWith('league:'))) return null;
        const held = [...(a.rounds || []).map(r => String(r.key)), ...(a.weeks || []).flatMap(w => [String(w.number), ...(w.key != null ? [String(w.key)] : [])])];
        return held.includes(String(round)) ? null : String(round);
    }
});

/** The league pages built so far (#323 steps 3-5); a league whose page is not here shows no "Rounds and standings ›". */
SportsPage.PAGES = ['league', 'nfl', 'f1', 'cricket', 'events'];
