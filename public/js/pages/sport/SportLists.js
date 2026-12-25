/**
 * Sport's two lists, each in a pop-up over the home: All live games, and Upcoming (to the end of the season, a page at a
 * time from GET /api/sports/upcoming).
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(SportsPage, {
    LIVE_ORDERS: [['following', 'Following first'], ['start', 'Start time']],
    UPCOMING_PAGE: 40,
    // rows wanted on the screen before it stops asking for more by itself (a filter can leave few of a page)
    UPCOMING_ENOUGH: 12
});

Object.assign(SportsPage.prototype, {
    /** Upcoming's own games: those past the front page's window are only here. */
    listItems() { return (this.list && this.list.items) || []; },

    /** A list's pop-up: its title and count, its filters (`pills`: [{ id, words, choices }]) and a body drawn by `draw`. */
    openList({ kind, title, draw, state = {} }) {
        this.closeList();
        const d = UI.dialog.create({ title, className: `popup popup-wide is-${kind}`, onClose: () => { if (this.list && this.list.d === d) { this.list = null; this.drawWaiting(); } } });
        const count = document.createElement('p'), pills = document.createElement('div');
        count.className = 'popup-meta pig-amount'; pills.className = 'popup-pills';
        d.titleEl.parentNode.appendChild(count); d.titleEl.parentNode.appendChild(pills);
        const list = this.list = { kind, d, count, pills, ...state };
        list.draw = () => {
            if (UI.menu.isOpen()) { this._renderWanted = true; return; }
            const key = d.el.contains?.(document.activeElement) ? document.activeElement?.getAttribute?.('data-key') : null, top = d.body.scrollTop;
            draw(list);
            this.attachMenus(d.body);
            d.body.scrollTop = top;
            if (key) [...d.el.querySelectorAll('[data-key]')].find(n => n.getAttribute('data-key') === key)?.focus?.({ preventScroll: true });
        };
        d.el.addEventListener('click', (e) => {
            const el = e.target?.closest?.('[data-action]');
            if (el && el.getAttribute('data-action') !== 'more') this.onAction(el.getAttribute('data-action'), el);
        });
        d.el.addEventListener('contextmenu', (e) => this.onContextMenu(e));
        d.el.addEventListener('load', (e) => { if (e.target?.matches?.('img.badge')) GameCard.checkInk(e.target); }, true);
        d.el.addEventListener('error', (e) => this.onImageError(e), true);
        list.draw();
        d.open();
        return list;
    },
    closeList() {
        const list = this.list;
        this.list = null;
        if (list) { list.serial = -1; list.d.close(); }
    },

    /** The filters: a button each, its choices in a menu; `choose(id, value)`. `before`: markup ahead of them. */
    drawPills(list, pills, choose, before = '') {
        const html = pills.map(p => `<button type="button" class="rec-pill has-menu" data-pill="${p.id}" data-key="pill:${p.id}">${UI.escape((p.choices.find(([v]) => v === p.value) || p.choices[0])[1])}</button>`).join('');
        list.pills.innerHTML = before + html;
        for (const btn of list.pills.querySelectorAll('[data-pill]')) {
            const p = pills.find(x => x.id === btn.getAttribute('data-pill'));
            UI.menu.attach(btn, () => p.choices.map(([value, label]) => ({ label, checked: value === p.value, run: () => choose(p.id, value) })), { label: p.name, onClose: () => this.drawWaiting() });
        }
    },
    /** [value, words] of each sport among `sports`, in the order they come. */
    sportChoices(sports) { return [['all', 'All sports'], ...[...new Set(sports.filter(Boolean))].map(s => [s, s])]; },

    // ---------- All live games ----------

    openLive() {
        return this.openList({ kind: 'live', title: 'Live now', state: { sport: 'all', order: 'following' }, draw: (list) => {
            const V = SportView, ctx = this.context(), front = this.front || {}, sportOf = (g) => g.sport || V.sportOf(g.league, null, front);
            const all = V.liveNow(front, ctx.now, list.order), choices = this.sportChoices(all.map(sportOf));
            if (!choices.some(([v]) => v === list.sport)) list.sport = 'all';
            const shown = all.filter(g => list.sport === 'all' || sportOf(g) === list.sport);
            list.count.textContent = `${shown.length} ${shown.length === 1 ? 'game' : 'games'}`;
            this.drawPills(list, [{ id: 'sport', name: 'Sport', value: list.sport, choices }, { id: 'order', name: 'Order', value: list.order, choices: SportsPage.LIVE_ORDERS }],
                (id, value) => { list[id] = value; list.draw(); });
            list.d.body.innerHTML = shown.length ? `<div class="sh-grid">${shown.map(g => V.homeCard({ g }, ctx, { live: true })).join('')}</div>` : '<p class="sh-none">Nothing live right now</p>';
        } });
    },

    // ---------- Upcoming ----------

    openUpcoming() {
        const list = this.openList({ kind: 'upcoming', title: 'Upcoming', draw: (l) => this.drawUpcoming(l),
            state: { scope: 'following', auto: true, sport: 'all', league: 'all', team: 'all', items: [], cursor: null, loading: false, failed: false, partial: false, serial: 0 } });
        list.d.body.addEventListener('scroll', () => this.moreUpcoming(list));
        this.loadUpcoming(list, true);
        this.loadWaiting();
        return list;
    },
    /** The games waiting to be listed: the answer marks those of the next days, the rules name the rest. */
    async loadWaiting() {
        const rec = this.recordingsPage();
        if (!rec || !rec.fetchRules) return;
        await rec.fetchRules();
        this.list?.draw();
        this.sessions?.draw();
    },
    waitingRule(id) {
        const rules = this.recordingsPage()?.data?.rules;
        return Array.isArray(rules) ? rules.find(r => r && r.kind === 'game' && r.gameId === id && r.enabled !== false) || null : null;
    },

    /** The next page, or (`fresh`) the first; `upTo` reads again as many as were shown. */
    async loadUpcoming(list, fresh = false, upTo = 0) {
        if (this.list !== list || (list.loading && !fresh)) return;
        const serial = ++list.serial, leagues = this.leaguesOf(list.sport);
        // a sport of one league followed is that league, which the server reads to the end of its season
        const league = list.league !== 'all' ? list.league : list.sport !== 'all' && leagues.length === 1 ? leagues[0] : undefined;
        Object.assign(list, { loading: true, failed: false });
        if (fresh && !upTo) Object.assign(list, { items: [], cursor: null, partial: false });
        list.draw();
        try {
            const limit = Math.min(100, Math.max(upTo, SportsPage.UPCOMING_PAGE));
            const page = await API.sports.upcoming({ scope: list.scope, league, team: list.team === 'all' ? undefined : list.team, limit, cursor: fresh ? undefined : list.cursor });
            if (this.list !== list || serial !== list.serial) return;
            list.items = fresh ? page.items || [] : [...list.items, ...(page.items || []).filter(x => !list.items.some(y => y.id === x.id))];
            list.cursor = page.nextCursor || null;
            list.partial = list.partial || page.complete === false;
        } catch (err) {
            if (this.list !== list || serial !== list.serial) return;
            // #573: a cursor the server refuses would be refused for ever: read again from the first, as many as were shown
            if (err && err.status === 400 && !fresh && list.cursor) { list.cursor = null; return this.loadUpcoming(list, true, list.items.length); }
            console.warn('Upcoming could not be loaded:', err && err.message);
            list.failed = true;
        }
        list.loading = false;
        list.draw();
        // #584: opened on Following with nothing there (no team followed, say): All events, once, unless a choice was made
        if (list.auto && !list.cursor && !list.failed && !UI.menu.isOpen()) {
            list.auto = false;
            if (!list.rows) return this.chooseUpcoming(list, 'scope', 'all');
        }
        this.moreUpcoming(list);
    },
    /** More when the end is near, or while a filter leaves few on the screen. */
    moreUpcoming(list) {
        if (this.list !== list || !list.cursor || list.loading || list.failed) return;
        const b = list.d.body, near = (b.scrollHeight || 0) - (b.scrollTop || 0) - (b.clientHeight || 0) < 600;
        if (list.rows < SportsPage.UPCOMING_ENOUGH || near) this.loadUpcoming(list);
    },

    leaguesOf(sport) {
        return ((this.front && this.front.sports) || []).filter(s => sport === 'all' || (s.sport || s.league) === sport).map(s => s.league);
    },
    upcomingPills(list) {
        const front = this.front || {}, leagues = this.leaguesOf(list.sport), teams = (this.prefsAnswer && this.prefsAnswer.teams) || {};
        const names = [...new Set((list.league === 'all' ? leagues : [list.league]).flatMap(l => teams[l] || []))].sort((a, b) => a.localeCompare(b));
        return [
            { id: 'sport', name: 'Sport', value: list.sport, choices: this.sportChoices((front.sports || []).map(s => s.sport || s.league)) },
            { id: 'league', name: 'League', value: list.league, choices: [['all', 'All leagues'], ...leagues.map(l => [l, SportView.label(l, this.labels)])] },
            { id: 'team', name: 'Team', value: list.team, choices: [['all', 'All teams'], ...names.map(n => [n, n])] }
        ].filter(p => p.choices.length > 2 || p.value !== 'all');
    },
    chooseUpcoming(list, id, value) {
        list.auto = false;
        list[id] = value;
        if (id === 'sport') { list.league = 'all'; list.team = 'all'; }
        if (id === 'league') list.team = 'all';
        list.d.body.scrollTop = 0;
        this.loadUpcoming(list, true);
    },

    drawUpcoming(list) {
        const V = SportView, front = this.front || {};
        const scope = [['following', 'Following'], ['all', 'All events']].map(([v, words]) => `<button type="button" class="rec-pill" data-scope="${v}" data-key="scope:${v}" aria-pressed="${list.scope === v}">${words}</button>`).join('');
        this.drawPills(list, this.upcomingPills(list), (id, value) => this.chooseUpcoming(list, id, value), scope);
        for (const b of list.pills.querySelectorAll('[data-scope]')) b.addEventListener('click', () => { if (list.scope !== b.getAttribute('data-scope')) this.chooseUpcoming(list, 'scope', b.getAttribute('data-scope')); });
        list.count.textContent = SportsPage.zoneWords();
        const games = list.items.map(x => this.game(x.id) || x).filter(g => g.status === 'scheduled' && !V.isOnAir(g) && (list.sport === 'all' || (g.sport || V.sportOf(g.league, null, front)) === list.sport));
        const rows = V.rowsOf(games, [...(front.games || []), ...games]);
        list.rows = rows.length;
        const box = list.d.body;
        if (!rows.length && list.failed) { UI.setState(box, 'error', { title: 'Upcoming could not be loaded' }, { run: () => this.loadUpcoming(list, true) }); return; }
        if (!rows.length) { if (list.loading || list.cursor) UI.setState(box, 'loading', 'Loading…'); else box.innerHTML = '<p class="sh-none">Nothing coming up</p>'; return; }
        const foot = list.failed ? '<p class="sh-note">Couldn’t load any more.<button type="button" class="rec-pill" data-again data-key="again">Try again</button></p>'
            : list.loading ? '<p class="sh-none" role="status">Loading…</p>' : list.partial ? '<p class="sh-none">Some games could not be loaded.</p>' : '';
        box.innerHTML = '<div class="su-columns" aria-hidden="true"><span>Date</span><span>Start</span><span>Fixture or event</span><span>Competition</span></div>'
            + `<ul class="su-rows">${rows.map(r => this.upcomingRow(r)).join('')}</ul>${foot}`;
        box.querySelector('[data-again]')?.addEventListener('click', () => this.loadUpcoming(list));
    },

    upcomingRow({ g, sessions }) {
        const V = SportView, e = UI.escape, look = V.lookOf(g, this.front || {}, this.labels), { sub, subStar } = look.teams ? { sub: '', subStar: false } : V.eventSub(g, this.front || {});
        const star = '<span class="star" aria-hidden="true">★</span>', mark = V.markOf(sessions);
        const title = look.teams ? look.teams.map((t, i) => `${e(t.name)}${look.followed.includes(i) ? star : ''}`).join(' v ') : e(g.title);
        const art = look.teams ? look.teams.map(t => V.badge(t.name, t.logo, 34, g.league)).join('') : look.image ? `<img src="${e(look.image)}" alt="" loading="lazy" data-hide-broken>` : '';
        const time = g.timeValid === false || g.source === 'calendar' ? '' : V.lowClock(g.start);
        const words = [g.title, sub, look.from, UI.date(g.start), time, mark ? (mark === 'recording' ? 'recording' : 'set to record') : ''].filter(Boolean).join(', ');
        return `<li class="su-row"><button type="button" class="su-hit" data-action="game" data-id="${e(g.id)}" data-key="${e(`row:${g.id}`)}" aria-label="${e(words)}"></button>`
            + `<span class="su-date pig-amount">${e(V.dayWords(g.start))}</span><span class="su-start pig-amount">${e(time)}</span><span class="su-art">${art}</span>`
            + `<span class="su-what"><span class="su-title">${title}</span>${sub ? `<span class="su-sub">${e(sub)}${subStar ? star : ''}</span>` : ''}</span><span class="su-from">${e(look.from)}</span>`
            + `<span class="su-mark">${mark ? `<span class="rec-ring${mark === 'recording' ? ' is-on' : ''}" aria-hidden="true"></span>` : ''}</span>`
            + `<button type="button" class="gcard-more su-more" data-action="more" data-id="${e(g.id)}" data-key="${e(`more:${g.id}`)}" aria-haspopup="menu" aria-expanded="false" aria-label="${e(`More for ${g.title}`)}">⋯</button></li>`;
    }
});

/** "Melbourne time": whose clock the times are on. */
SportsPage.zoneWords = () => {
    try { return `${Intl.DateTimeFormat().resolvedOptions().timeZone.split('/').pop().replace(/_/g, ' ')} time`; } catch { return ''; }
};
