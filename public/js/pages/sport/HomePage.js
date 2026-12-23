/**
 * Sport's home: Catch up, Live now and Coming up, a card's press and its menu.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 *
 * Catch up is the Recordings page's own data, cards, pop-ups and menu (its page object holds them whether or not it is
 * shown), so a recording says and does the same in both places.
 */
'use strict';

Object.assign(SportsPage, {
    COLUMNS: {
        catchUp: { title: 'Catch up', all: 'All recordings', act: 'all-recordings', none: 'Nothing to catch up on' },
        live: { title: 'Live now', all: 'All live games', act: 'all-live', none: 'Nothing live right now' },
        coming: { title: 'Coming up', all: 'All coming up', act: 'all-coming', none: 'Nothing coming up' }
    },
    // cards drawn a lane: the fourth shows in a tall window only (css/sport-home.css)
    PER_LANE: 4,
    CATCH_UP_EVERY: 60000
});

Object.assign(SportsPage.prototype, {
    recordingsPage() { return (this.app && this.app.pages && this.app.pages.recordings) || null; },

    // ---------- Catch up ----------

    /** Sport recorded and not watched to its end, newest first, one recording now before them; null while not known. */
    catchUp() {
        const rec = this.recordingsPage();
        if (!rec || !rec.data || !Array.isArray(rec.data.recordings)) return null;
        return rec.entries(rec.visible(rec.data.recordings, 'recording'))
            .filter(x => x.kind !== 'problem' && rec.faceOf(x).gameId && rec.watchStatus(x) !== 'watched')
            .sort((a, b) => (rec.isRecording(b) - rec.isRecording(a)) || b.at - a.at);
    },
    /** The recordings, read with the page and then once a minute at most. */
    async loadCatchUp(force = false) {
        const rec = this.recordingsPage(), now = Date.now();
        if (!rec || !rec.fetchRecordings || (!force && now - (this._catchUpAt || 0) < SportsPage.CATCH_UP_EVERY)) return;
        this._catchUpAt = now;
        if (!this._namesAsked) { this._namesAsked = true; rec.loadNames(); }
        await rec.fetchRecordings();
        if (this.active) this.render();
    },

    // ---------- drawing ----------

    homeMarkup() {
        const V = SportView, P = SportsPage, ctx = this.context(), front = this.front, rec = this.recordingsPage();
        const games = front ? { live: V.liveNow(front, ctx.now), coming: V.comingUp(front) } : null;
        const catchUp = this.catchUp(), failed = !catchUp && !!(rec && rec.failed && rec.failed.recordings);
        const down = this.failed && !front; // today's games could not be read (Catch up is still drawn)
        const lists = { catchUp: failed || !rec ? [] : catchUp, live: down ? [] : games && games.live, coming: down ? [] : games && games.coming };
        const counts = Object.fromEntries(Object.entries(lists).map(([id, list]) => [id, (id === 'catchUp' && failed) || (id !== 'catchUp' && down) ? null : list && list.length]));
        const columns = this.shape === 'wide' ? V.columnsFor(counts) : (this.phone ? ['live', 'coming', 'catchUp'] : ['catchUp', 'live', 'coming']).map(id => ({ id, lanes: 1 }));
        const cards = {
            catchUp: (x) => rec.cardHtml(x, { home: true }),
            live: (g) => V.homeCard({ g }, ctx, { live: true }),
            coming: (row) => V.homeCard(row, ctx)
        };
        const column = ({ id, lanes }) => {
            const col = P.COLUMNS[id], list = lists[id];
            const body = !list ? `<p class="visually-hidden" role="status">Loading…</p>${'<span class="rec-sk rec-sk-card" aria-hidden="true"></span>'.repeat(3)}`
                : list.length ? list.slice(0, P.PER_LANE * lanes).map(cards[id]).join('')
                    : `<p class="sh-none">${UI.escape(id === 'catchUp' && failed ? 'The recordings could not be loaded' : id !== 'catchUp' && down ? 'Today’s games could not be loaded' : col.none)}</p>`;
            const all = (id === 'catchUp' || !down) && (id !== 'live' || (list && list.length)) ? `<button type="button" class="rec-pill sh-all" data-action="${col.act}" data-key="${col.act}">${col.all}</button>` : '';
            return `<section class="sh-col${lanes > 1 ? ' is-wide' : ''}" data-col="${id}"${lanes > 1 ? ` style="--lanes:${lanes}"` : ''} aria-labelledby="sh-${id}"><h3 class="sh-title" id="sh-${id}">${col.title}`
                + `${counts[id] ? ` <span class="sh-count pig-amount">${counts[id]}</span>` : ''}</h3><div class="sh-cards">${body}</div>${all}</section>`;
        };
        const words = down ? 'Sport didn’t load.' : this.stale ? (this.updatedAt ? `Couldn’t update. Showing what you had at ${V.lowClock(this.updatedAt)}.` : 'Couldn’t update.')
            : front && front.scores === 'unavailable' ? 'Scores aren’t available right now.' : '';
        const note = words ? `<p class="sh-note" role="status">${UI.escape(words)}${this.stale || down ? '<button type="button" class="rec-pill" data-action="retry" data-key="retry">Try again</button>' : ''}</p>` : '';
        return `<div class="sport-home" data-shape="${this.shape}"><h2 class="visually-hidden">Sport</h2>${note}<div class="sh-cols">${columns.map(column).join('')}</div></div>`;
    },

    /** The cards' menus, after a draw. `root`: the page, or a list's pop-up. */
    attachMenus(root) {
        for (const btn of root?.querySelectorAll?.('[data-action="more"]') || []) {
            const catchUp = !!btn.closest?.('[data-col="catchUp"]'), id = btn.getAttribute('data-id');
            UI.menu.attach(btn, () => (catchUp ? this.recordingsPage().menuItems(id, { home: true }) : this.gameMenu(id)), {
                label: btn.getAttribute('aria-label'), onClose: () => this.drawWaiting() });
        }
    },
    /** What waited for a menu or a pop-up to close is drawn now. */
    drawWaiting() {
        const rec = this.recordingsPage();
        if (rec && rec._drawWanted) rec.draw();
        if (this._renderWanted) this.render();
    },

    // ---------- presses ----------

    onAction(name, el) {
        const id = el.getAttribute('data-id');
        switch (name) {
            case 'open': return this.recordingsPage()?.openEntry(id);
            case 'game': return this.press(id, el);
            case 'all-recordings': return this.app.navigateTo('recordings');
            case 'all-live': return this.openLive();
            case 'all-coming': return this.openUpcoming();
            case 'retry': return this.refresh();
            default: return undefined;
        }
    },

    /** What a press of a game does now: watch it, play what was recorded of it, or set it to record. */
    press(id, el = null) {
        const V = SportView, g = this.game(id);
        this.lookup++; // a newer press ends a recording lookup still on its way
        if (!g) return undefined;
        const act = V.action(g, this.now());
        if (act === 'watch') { this.closeList(); return this.watch(id); }
        if (V.terminal(g) || act === 'details') { this.closeList(); return this.playRecordingOf(g); }
        if (this.sessionsFor(g).length > 1 && !V.showsLive(g)) return this.openSessions(id);
        if (V.event(g)) return this.openRecord(id, { opener: el });
        return this.openUnlisted(g);
    },
    sessionsFor(g) { return SportView.sessionsOf(g, [...((this.front && this.front.games) || []), ...this.listItems()]).filter((x, i, all) => all.findIndex(y => y.id === x.id) === i); },

    /** A game with no channel yet: it can be recorded once the guide lists it. */
    openUnlisted(g) {
        const V = SportView, waits = this.listedItem(g);
        const when = V.isNextRound(g) || g.timeValid === false || g.source === 'calendar' ? UI.date(g.start) : UI.dateTime(g.start);
        this.popUp = PopUp.open({ careful: true, ...this.popUpHead(g, [`${SportView.label(g.league, this.labels)} · ${when}`, 'Not on your channels yet']), rows: [waits] });
        return this.popUp;
    },
    /** Record when it's listed, or stop waiting for it; null for what can't wait (a race, a game under way). */
    listedItem(g) {
        if (g.status !== 'scheduled' || !SportView.twoSided(g) || g.recording || g.start <= this.now()) return null;
        return g.recordWhenListed && g.recordWhenListed.ruleId != null ? { label: 'Don’t record it', run: () => this.recordListed(g.id, true) }
            : { label: 'Record when it’s listed', run: () => this.recordListed(g.id) };
    },

    /** A game's pop-up heading: its title over its colours, `meta` and its badges. */
    popUpHead(g, meta) {
        const look = SportView.lookOf(g, this.front || {}, this.labels), e = UI.escape;
        return { title: g.title, meta, background: GameCard.background(look),
            badges: look.teams ? look.teams.map(t => SportView.badge(t.name, t.logo, 32, g.league)).join('') : look.image ? `<img class="popup-image" src="${e(look.image)}" alt="">` : '' };
    },

    // ---------- a game's menu ----------

    gameMenu(id) {
        const V = SportView, P = SportsPage, g = this.game(id), now = this.now(), rows = [];
        if (!g) return rows;
        const ev = V.event(g), act = V.action(g, now), rec = P.recordingOf(g);
        if (act === 'watch' && this.channelsOnAir(g).length > 1) rows.push({ label: 'Quality', run: () => this.openQuality(id) });
        const own = rec && rec.status === 'recording' && P.recordingFor(this.recordingsPage()?.data?.recordings, g);
        if (own && own.status === 'recording' && own.watch_live) rows.push({ label: 'Watch from start', run: () => { this.closeList(); this.recordingsPage().play(own.id, { row: own, watch: true }); } });
        if (rec) {
            const st = { g, rec, schedule: null, gone: false };
            rows.push({ label: 'Change recording', run: () => this.openRecord(id) });
            // a Test on for days: the recording is of one of them
            if (ev && P.slotsOf(g).some(c => { const a = this.airing(g, c); return a.end > now && !V.sameDay(a.start, ev.start); })) rows.push({ label: 'Record another day', run: () => this.openRecord(id, { pick: true }) });
            rows.push({ label: rec.status === 'recording' ? 'Stop recording' : 'Cancel recording', danger: true, run: () => this.cancelRecording(st) });
        } else if (ev && !V.terminal(g) && ev.end > now) {
            rows.push(P.cancellingFor(g, ev) ? { label: 'Cancelling…', run: () => UI.toast(P.CANCELLING) } : { label: 'Record', run: () => this.openRecord(id) });
        } else if (!ev) rows.push(this.listedItem(g) || { label: 'Not on your channels yet' });
        return rows;
    },

    /** The feeds showing a game now, best first: the quality, then its channel. */
    openQuality(id) {
        const g = this.game(id);
        if (!g) return;
        this.popUp = PopUp.open({ ...this.popUpHead(g, 'Quality'), rows: SportView.feeds(this.channelsOnAir(g)).map(({ c, q }) => (
            { label: SportView.qualityWords(q), sub: c.name, run: () => { this.closeList(); this.watch(id, SportsPage.channelKey(c)); } })) });
    },

    // ---------- an event's sessions ----------

    /** A race weekend, or another event of several sessions: a press records a session, or takes it off again. */
    openSessions(id) {
        const V = SportView, P = SportsPage, sending = new Set();
        // one at a time for a session: until its answer is in, the row still says what it was
        const once = (sid, run) => async () => {
            if (sending.has(sid)) return;
            sending.add(sid);
            try { await run(); } finally { sending.delete(sid); }
        };
        const spec = () => {
            const g = this.game(id);
            if (!g) return null;
            const sessions = this.sessionsFor(g).map(s => this.game(s.id) || s), now = this.now();
            const first = V.dayWords(sessions[0].start), last = V.dayWords(sessions[sessions.length - 1].start);
            return { side: true, single: true, ...this.popUpHead(g, [`${V.label(g.league, this.labels)} · ${first === last ? first : `${first} – ${last}`}`, typeof g.venue === 'string' ? g.venue : g.venue && g.venue.name]),
                rows: sessions.map((s) => {
                    const ev = V.event(s), over = V.terminal(s) || (ev && ev.end <= now), rec = P.recordingOf(s), mark = V.markOf([s]);
                    const run = over ? undefined : V.action(s, now) === 'watch' ? () => this.press(s.id)
                        : rec ? once(s.id, () => this.cancelRecording({ g: s, rec, schedule: null, gone: false })) : ev ? once(s.id, () => this.record(s.id)) : undefined;
                    return { label: s.session, sub: ev ? [SportView.qualityWords(V.qualityOf(ev.channel)), ev.channel.name].join(' · ') : over ? '' : 'Not on your channels yet',
                        value: `${V.weekday(s.start)} ${V.lowClock(s.start)}`, mark, dim: !!over, stay: true, run };
                }) };
        };
        const first = spec();
        if (!first) return;
        const open = PopUp.open({ ...first, onClose: () => { if (this.sessions && this.sessions.open === open) this.sessions = null; } });
        this.popUp = open;
        this.sessions = { open, draw: () => { const next = spec(); if (next) open.update(next, { focus: Number(document.activeElement?.dataset?.row) || 0 }); else open.close(); } };
    },

    /** A pop-up of this page's left behind when the page goes. */
    closePopUps() {
        this.closeList();
        const open = this.popUp;
        this.popUp = null; this.sessions = null;
        if (open && open.el.open) open.close();
    }
});
