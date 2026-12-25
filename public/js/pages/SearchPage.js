/**
 * #57 (D-66): Search, a page of its own (web design, Dec 2026), opened by the magnifier in the top bar of every page or by "/".
 * GET /api/library/search (C-Y) answers. A wide window has the iPad's: pills with counts and one ranked list; a phone has
 * the iPhone's: a group for each kind, and Done. A row has no button of its own: a press opens it or plays it, ⋯ (or a
 * right-click) is its menu. Before anything is typed it shows this browser's recent searches (at most 8).
 *
 * A game that is on Sport too is drawn and pressed as Sport does (its badges, its clock, its record window), from Sport's
 * own answer; any other game is a programme of its best channel. No score is ever shown here.
 */
'use strict';

class SearchPage {
    constructor(app) {
        this.app = app;
        this.root = document.getElementById('page-search');
        this.active = false;
        this.answer = null;
        this.seq = 0;
        this.turn = 0;            // the latest press; leaving ends it too
        this.query = '';
        this.error = '';
        this.kind = 'all';        // the pill chosen
        this.deleted = new Set(); // recordings deleted since the last question was asked
        this.over = false;        // opened over another page: Done goes back to it
        this._wanted = false;     // a draw that waits for a menu or a pop-up to close
        this.phoneQuery = window.matchMedia ? window.matchMedia('(max-width: 767.98px)') : null;
        this.phoneQuery?.addEventListener?.('change', () => this.render());
        document.addEventListener('close', () => setTimeout(() => this.drawWaiting(), 0), true);
        document.addEventListener('visibilitychange', () => { if (this.active && !document.hidden) this.readAround(); });
    }

    // ---- recent searches (this browser only) ----

    static recent() {
        try {
            const list = JSON.parse(localStorage.getItem(SearchPage.RECENT_KEY) || '[]');
            return Array.isArray(list) ? list.filter((q) => typeof q === 'string' && q.trim()).slice(0, SearchPage.RECENT_MAX) : [];
        } catch (e) { return []; }
    }

    static remember(q) {
        const text = String(q || '').trim();
        if (text.length < SearchPage.MIN_CHARS) return SearchPage.recent();
        const list = [text, ...SearchPage.recent().filter((x) => x.toLowerCase() !== text.toLowerCase())].slice(0, SearchPage.RECENT_MAX);
        try { localStorage.setItem(SearchPage.RECENT_KEY, JSON.stringify(list)); } catch (e) { /* private window: not kept */ }
        return list;
    }

    static forget() {
        try { localStorage.removeItem(SearchPage.RECENT_KEY); } catch (e) { /* nothing kept */ }
    }

    // ---- the page ----

    /** The magnifier, or "/": the page, with the field ready to type in. */
    open() {
        if (this.app.currentPage !== 'search') {
            this.over = true;
            this.app.navigateTo('search');
            // kept on the history entry too: one opened by its address has nothing to go back to, whatever came since (#574)
            window.history.replaceState?.({ ...window.history.state, over: true }, '');
        }
        this.input?.focus();
        this.input?.select?.();
    }

    /** Done, on a phone: back to the page it was opened over. */
    done() {
        const entry = window.history.state;
        if (entry ? entry.over : this.over) history.back();
        else this.app.navigateTo('sports', 'replace');
    }

    show() {
        this.active = true;
        if (!this.input) this.build();
        this.render();
        const recordings = this.recordings();
        recordings?.loadNames?.().then(() => this.redraw());
        this.app.channelList?.loadFavorites?.();
        this.readAround();
        if (this.query.trim().length >= SearchPage.MIN_CHARS) this.run(this.query);
    }

    hide() {
        this.active = false;
        this.turn++;
        clearTimeout(this._boundary);
        clearTimeout(this._around);
        this._boundary = this._around = null;
        const sports = this.sports();
        if (sports) { sports.lookup++; sports.closeWindow(); sports.closePopUps(); }
    }

    build() {
        this.root.innerHTML = `
      <div class="search-page">
        <h2 class="visually-hidden">Search</h2>
        <div class="search-top">
          <label class="search-field">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon" aria-hidden="true"><path d="M15.5 14h-.79l-.28-.27A6.47 6.47 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>
            <span class="visually-hidden">Search</span>
            <input type="search" id="global-search-input" autocomplete="off" enterkeyhint="search" maxlength="${SearchPage.MAX_CHARS}">
          </label>
          <button type="button" class="search-done" data-done>Done</button>
        </div>
        <p class="visually-hidden" id="global-search-status" role="status"></p>
        <div id="global-search-results"></div>
      </div>`;
        this.input = this.root.querySelector('#global-search-input');
        this.resultsEl = this.root.querySelector('#global-search-results');
        this.statusEl = this.root.querySelector('#global-search-status');
        this.input.value = this.query;
        this.input.addEventListener('input', () => this.searchSoon());
        this.input.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            SearchPage.remember(this.input.value);
            this.run(this.input.value);
        });
        this.root.addEventListener('click', (e) => this.onClick(e));
        this.root.addEventListener('contextmenu', (e) => {
            const more = e.target?.closest?.('.search-row')?.querySelector?.('.gcard-more');
            if (!more) return;
            e.preventDefault();
            more.click();
        });
        this.root.addEventListener('load', (e) => { if (e.target?.matches?.('img.badge')) GameCard.checkInk(e.target); }, true);
        this.root.addEventListener('error', (e) => {
            const img = e.target;
            if (img?.matches?.('.search-tile img')) img.replaceWith(SearchPage.tileWords(img.getAttribute('data-name')));
            else if (img?.matches?.('img.badge')) this.sports()?.badgeFallback(e);
        }, true);
    }

    get phone() { return !!this.phoneQuery?.matches; }
    sports() { return this.app.pages?.sports || null; }
    recordings() { return this.app.pages?.recordings || null; }

    // ---- what is asked ----

    searchSoon() {
        if (!this._soon) this._soon = UI.debounce(() => this.run(this.input ? this.input.value : ''), SearchPage.PAUSE_MS);
        this.query = this.input ? this.input.value : '';
        if (this.query.trim().length < SearchPage.MIN_CHARS) { this.clear(); return; }
        this._soon();
    }
    clear() {
        this.seq++;
        this.answer = null; this.error = ''; this.kind = 'all';
        this.render();
    }

    /** Ask the server for `q`; an answer to an older question than the latest is dropped. The answer before stays until then. */
    async run(q) {
        const text = String(q || '').trim();
        this.query = String(q || '');
        if (text.length < SearchPage.MIN_CHARS) { this.clear(); return; }
        const seq = ++this.seq, deleted = this.deleted = new Set();
        this.render();
        let answer = null, error = '';
        try { answer = await API.library.search(text); } catch (err) { error = UI.errorText(err, 'Search did not answer. Try again.'); }
        if (seq !== this.seq) return;
        if (!this.answer || this.answer.q !== answer?.q) this.kind = 'all';
        this.answer = answer;
        for (const id of deleted) this.forgetRecording(id);
        this.error = error;
        this.render();
    }

    /** What the rows say beside the answer: today's games, what is set to record, the recordings; again each minute. */
    async readAround() {
        clearTimeout(this._around);
        await Promise.all([this.sports()?.readBehind?.(), this.app.epgGuide?.loadSchedules?.(), this.recordings()?.fetchRecordings?.()]);
        this.redraw();
        clearTimeout(this._around);
        if (this.active && !document.hidden) this._around = setTimeout(() => this.readAround(), SearchPage.AROUND_MS);
    }

    /** A recording has been deleted (its Undo is over): the answer held, or one on its way, no longer has it. */
    forgetRecording(id) {
        this.deleted.add(id);
        if (this.answer?.recordings) this.answer.recordings = this.answer.recordings.filter((r) => String(r.id) !== String(id));
    }

    /** Something here was changed by another page's window: a recording set or cancelled, a name followed. */
    redraw() { if (this.active) this.render(); }
    async changed() { if (this.active) await this.readAround(); }
    /** What is followed was read or changed (Settings › Sport, whose pop-up a team's row opens). */
    followsRead(follows) {
        const names = new Set((follows?.sports || []).flatMap((s) => (s.teams || []).map((n) => `${s.sport}|${n.toLowerCase()}`)));
        const sportOf = (league) => this.app.pages.settings.sportFollow?.sportOf(league);
        let any = false;
        for (const t of this.answer?.teams || []) {
            const on = names.has(`${sportOf(t.league)}|${t.name.toLowerCase()}`);
            if (on !== t.followed) { t.followed = on; any = true; }
        }
        if (any) this.redraw();
    }

    // ---- drawing ----

    /** The clock the rows are drawn by (a test sets it). */
    static now() { return Date.now(); }

    /** Drawn again, the focused control kept; a menu or a pop-up has the page's buttons to go back to, so it is waited for. */
    render() {
        if (!this.resultsEl) return;
        if (UI.menu?.isOpen() || document.querySelector?.('dialog[open]')) { this._wanted = true; return; }
        this._wanted = false;
        // Codex 10 (sign-off): one clock reading draws the rows and finds the next boundary, so none is skipped between
        const drawnAt = SearchPage.now(), el = document.activeElement;
        const key = el && this.resultsEl.contains(el) ? el.getAttribute('data-key') : null;
        this.resultsEl.innerHTML = this.html(drawnAt);
        const typed = this.query.trim().length >= SearchPage.MIN_CHARS, n = typed && this.answer && !this.error ? this.rows(drawnAt).length : null;
        const words = n === null ? '' : `${n || 'No'} ${n === 1 ? 'result' : 'results'}`;
        if (this.statusEl.textContent !== words) this.statusEl.textContent = words;
        for (const btn of this.resultsEl.querySelectorAll('[data-more]')) {
            const row = btn.getAttribute('data-more');
            UI.menu.attach(btn, () => this.menuItems(row), { label: btn.getAttribute('aria-label'), onClose: () => this.drawWaiting() });
        }
        this.scheduleBoundary(drawnAt);
        if (key) ([...this.resultsEl.querySelectorAll('[data-key]')].find((b) => b.getAttribute('data-key') === key) || this.input).focus({ preventScroll: true });
    }
    drawWaiting() { if (this._wanted && this.active) this.render(); }

    /** Codex 10: the next time a row's on-air state changes (an airing starts or ends) after `now`, or null. */
    nextBoundary(now) {
        const a = this.answer;
        if (!a) return null;
        const times = [...(a.events || []).map(SearchPage.airing), ...(a.programmes || [])].flatMap((x) => [x.start, x.end]);
        const next = times.filter((t) => Number.isFinite(t) && t > now);
        return next.length ? Math.min(...next) : null;
    }

    /** While the page is shown, redraw the rows at the next boundary, so what is live and what a press does never go stale. */
    scheduleBoundary(drawnAt = SearchPage.now()) {
        clearTimeout(this._boundary);
        this._boundary = null;
        if (!this.active || !this.answer) return;
        const at = this.nextBoundary(drawnAt); // the first boundary after the rows' own clock reading
        if (at === null) return;
        // the wait counts from now: a boundary crossed since the rows were drawn redraws at once
        this._boundary = setTimeout(() => this.redraw(), Math.min(Math.max(0, at - SearchPage.now()) + 50, 2147483647));
    }

    html(now) {
        if (this.query.trim().length < SearchPage.MIN_CHARS) return this.recentHtml(SearchPage.recent());
        if (this.error) return UI.stateBlock('error', this.error, null, { className: 'search-state' });
        if (!this.answer) return UI.stateBlock('loading', 'Searching…', null, { className: 'search-state' });
        const rows = this.rows(now), list = (some) => `<ul class="search-list">${some.map((r) => this.rowHtml(r, now)).join('')}</ul>`;
        if (this.phone) {
            return SearchPage.GROUPS.map(([kind, title]) => [title, rows.filter((r) => r.kind === kind)]).filter(([, some]) => some.length)
                .map(([title, some]) => `<section aria-label="${title}"><h3 class="search-heading">${title} <span class="pig-amount">${some.length}</span></h3>${list(some)}</section>`).join('');
        }
        const pills = SearchPage.PILLS.map(([id, words, kinds]) => ({ id, words, some: rows.filter((r) => !kinds || kinds.includes(r.kind)) }))
            .filter((p) => p.id === 'all' || p.some.length);
        const chosen = pills.find((p) => p.id === this.kind) || pills[0];
        return `<div class="search-pills" role="group" aria-label="Show">${pills.map((p) => `<button type="button" class="rec-pill" data-pill="${p.id}" data-key="pill:${p.id}" aria-pressed="${p === chosen}">`
            + `${p.words} <span class="pig-amount">${p.some.length}</span></button>`).join('')}</div>${list(chosen.some)}`;
    }

    recentHtml(list) {
        if (!list.length) return '';
        return `<section aria-label="Recent searches"><div class="search-recent-head"><h3 class="search-heading">Recent searches</h3>`
            + `<button type="button" class="rec-pill" data-recent-clear data-key="clear">Clear</button></div><ul class="search-list">`
            + list.map((q, i) => `<li><button type="button" class="search-recent" data-recent="${i}" data-key="recent:${i}">${UI.escape(q)}</button></li>`).join('') + '</ul></section>';
    }

    /** An event on its best channel: that channel's own airing. */
    static airing(ev) {
        const channel = (ev.channels || [])[0] || null;
        return { channel, start: channel?.start ?? ev.start, end: channel?.end ?? ev.end };
    }

    /** Every result, the likeliest first: games (on now, then by start), teams, recordings, channels named so, programmes, the other channels. */
    rows(now) {
        const a = this.answer || {}, q = this.query.trim().toLowerCase(), sports = this.sports(), recordings = this.recordings();
        const games = [], seen = new Set();
        for (const ev of a.events || []) {
            // the same game listed on several channels is one card of Sport's
            const card = sports?.cardOfEvent?.(ev.id) || null, id = card ? card.id : ev.id;
            if (seen.has(id)) continue;
            seen.add(id);
            const at = SearchPage.airing(ev);
            games.push({ kind: 'game', id: `game:${id}`, item: ev, card, ...at, live: card ? SportView.showsLive(card) : at.start <= now && at.end > now });
        }
        games.sort((x, y) => y.live - x.live || x.start - y.start);
        const teams = (a.teams || []).map((item) => ({ kind: 'team', id: `team:${item.league}:${item.id}`, item }));
        const kept = recordings?.visible ? recordings.visible(a.recordings || [], 'recording') : a.recordings || [];
        const recorded = kept.map((item) => ({ kind: 'recording', id: `recording:${item.id}`, item: this.freshRecording(item) }));
        const place = (c) => `${c?.sourceId}:${c?.stableId || c?.id}`;
        const channels = (a.channels || []).map((item) => ({ kind: 'channel', id: `channel:${place(item)}:${item.id}`, item }));
        const programmes = (a.programmes || []).filter((p) => p.end > now).map((item) => ({ kind: 'programme', id: `programme:${place(item.channel)}:${item.start}:${item.title}`, item, channel: item.channel, start: item.start, end: item.end }));
        const named = (r) => r.item.name.toLowerCase().startsWith(q);
        return [...games, ...teams, ...recorded, ...channels.filter(named), ...programmes, ...channels.filter((r) => !named(r))];
    }
    /** The recording as the Recordings page last read it (how far it was watched, whether it still records). */
    freshRecording(item) { return (this.recordings()?.data?.recordings || []).find((r) => String(r.id) === String(item.id)) || item; }
    rowOf(id) { return this.rows(SearchPage.now()).find((r) => r.id === id) || null; }

    static tileWords(name) {
        const el = document.createElement('span');
        el.textContent = SearchPage.shortName(name);
        return el;
    }
    static shortName(name) { return String(name || '').replace(/^[A-Z]{2,3}\s*[|:]\s*/, '').split(/\s+/)[0].slice(0, 8); }
    static tile(src, name) {
        const e = UI.escape;
        return `<span class="search-tile" aria-hidden="true">${src ? `<img src="${e(src)}" alt="" loading="lazy" data-name="${e(name)}">` : `<span>${e(SearchPage.shortName(name))}</span>`}</span>`;
    }

    /** What a row shows: { art, title, mark (markup), name, sub, when, said }. `when`: when it starts, or how long it is. */
    face(row, now) {
        const e = UI.escape, V = SportView, { kind, item } = row, star = '<span class="star" aria-hidden="true">★</span>';
        const badges = (teams, league) => teams.map((t) => V.pageBadge(t.name, t.logo, 38, league)).join('');
        const names = (look) => look.teams.map((t, i) => `${e(t.name)}${look.followed.includes(i) ? star : ''}`).join(' v ');
        const ring = (mark) => (mark ? `<span class="rec-ring${mark === 'recording' ? ' is-on' : ''}" aria-hidden="true"></span>` : '');
        const live = (words) => `<span class="search-live"><span class="live-dot" aria-hidden="true"></span>${e(words)}</span>`;
        const booked = (r) => {
            const s = r.channel && this.app.epgGuide?.scheduleFor?.(r.channel.sourceId, r.channel.id, r.start, r.channel.stableId, item.title, r.channel.tvgId);
            return s ? (s.status === 'recording' ? 'recording' : 'set') : null;
        };
        const said = (mark) => (mark ? (mark === 'recording' ? 'recording' : 'set to record') : '');
        if (kind === 'game') {
            const g = row.card, look = g && this.sports().lookOfGame(g), mark = g ? V.markOf([g]) : booked(row);
            const words = row.live ? (g ? V.liveWord(g, true) : 'Live') : '';
            return { art: look?.teams ? badges(look.teams, g.league) : SearchPage.tile(look?.image || row.channel?.logo, row.channel?.name || item.league),
                title: look?.teams ? names(look) : e(item.title), name: item.title, sub: look ? look.from : item.league || 'Sport',
                when: row.live ? '' : UI.dateTime(g ? g.start : row.start), mark: ring(mark) + (words && live(words)), said: [words && `live, ${words}`, said(mark)] };
        }
        if (kind === 'team') {
            return { art: V.pageBadge(item.name, item.logo, 38, item.league), title: e(item.name) + (item.followed ? star : ''), name: `${item.name}${item.followed ? ', followed' : ''}`,
                sub: `Team · ${V.label(item.league, this.sports()?.labels || {})}` };
        }
        if (kind === 'recording') {
            const rec = this.recordings(), look = rec.look(item), on = item.status === 'recording';
            return { art: look.teams ? badges(look.teams, item.league) : SearchPage.tile(look.image, item.channel_name || item.title), title: look.teams ? names(look) : e(item.title), name: item.title,
                sub: on ? 'Recording now' : `Recorded · ${UI.date(item.started_at)}`, when: on ? '' : rec.lengthOf(item), mark: ring(on && 'recording') };
        }
        if (kind === 'channel') return { art: SearchPage.tile(item.logo, item.name), title: e(item.name), name: item.name, sub: 'Channel' };
        // N7: a provider's live flag counts only once the programme is on air
        const on = item.start <= now, mark = booked(row), flagged = on && item.live;
        return { art: SearchPage.tile(item.channel?.logo, item.channel?.name), title: e(item.title), name: item.title,
            sub: [on ? `On now until ${UI.clock(item.end)}` : UI.dateTime(item.start), item.channel?.name, item.episode, item.subtitle, item.new ? 'New' : ''].filter(Boolean).join(' · '),
            mark: ring(mark) + (flagged ? live('Live') : ''), said: [flagged ? 'live' : '', said(mark)] };
    }

    rowHtml(row, now) {
        const e = UI.escape, { art, title, mark = '', name, sub, when = '', said = [] } = this.face(row, now), under = this.phone && when;
        return `<li class="search-row"><button type="button" class="search-hit" data-row="${e(row.id)}" data-key="${e(row.id)}" aria-label="${e([name, sub, when, ...said].filter(Boolean).join(', '))}"></button>`
            + `<span class="search-art">${art}</span><span class="search-words"><span class="search-title">${title}</span><span class="search-sub pig-amount">${e(under ? `${sub} · ${when}` : sub)}</span></span>`
            + `<span class="search-end pig-amount">${mark}${when && !under ? `<span>${e(when)}</span>` : ''}</span>`
            + (!this.menuItems(row).length ? '' : `<button type="button" class="gcard-more" data-more="${e(row.id)}" data-key="${e(`more ${row.id}`)}" aria-haspopup="menu" aria-expanded="false" aria-label="${e(`More for ${row.item.title || row.item.name}`)}">⋯</button>`) + '</li>';
    }

    // ---- presses ----

    onClick(e) {
        const t = e.target;
        if (!t || !t.closest) return;
        const at = (name) => t.closest(`[data-${name}]`)?.getAttribute(`data-${name}`);
        if (t.closest('[data-done]')) { this.done(); return; }
        if (t.closest('[data-recent-clear]')) { SearchPage.forget(); this.render(); this.input.focus(); return; }
        if (at('recent')) {
            const q = SearchPage.recent()[Number(at('recent'))];
            if (q) { this.input.value = q; this.run(q); this.input.focus(); }
        } else if (at('pill')) { this.kind = at('pill'); this.render(); } else if (at('row')) this.press(at('row'), t);
    }

    /**
     * A press is taken: it ends what an earlier one, here or a recording being looked up for Sport's card, is still loading.
     * Answers whether it is still the latest one, on this page.
     */
    take() {
        const turn = ++this.turn, sports = this.sports();
        if (sports) sports.lookup++;
        return () => this.active && turn === this.turn;
    }

    /** What a press of a row does: watch what is on, play a recording, else open what can be done with it. */
    press(id, el = null) {
        const row = this.rowOf(id);
        if (!row) return this.gone();
        SearchPage.remember(this.query);
        const { kind, item } = row, still = this.take();
        if (kind === 'game' && row.card) return this.sports().press(row.card.id, el);
        if (kind === 'team') return this.app.pages.settings.sportFollow?.openTeam(item, still);
        if (kind === 'recording') return this.recordings().openRecording(item);
        if (kind === 'channel') return this.watch(item);
        const now = SearchPage.now();
        // Codex 10: the row may have been drawn before its airing ended: still on now, or nothing tunes
        if (row.end <= now) return this.gone(item.title);
        return row.start <= now && row.channel ? this.watch(row.channel) : this.details(row, still);
    }
    gone(title) {
        if (title) UI.toast(`${title} isn’t on now.`);
        this.render();
    }
    watch(channel) { return this.app.epgGuide.playChannel(channel.name, channel.id, channel.sourceId, channel.stableId); }

    /** A row's ⋯ menu; `of`: its id, or the row. Empty for a team. */
    menuItems(of) {
        const row = typeof of === 'string' ? this.rowOf(of) : of;
        if (!row || row.kind === 'team') return [];
        const { kind, item } = row, now = SearchPage.now();
        const own = kind === 'game' && row.card ? this.sports().gameMenu(row.card.id) : [];
        if (own.length) return own; // none for a game that is over but still listed: its channel's airing
        if (kind === 'recording') return this.recordings().menuItems(`continue:${item.id}`, { home: true });
        if (kind === 'channel') {
            const list = this.app.channelList, on = list.isFavorite(item.sourceId, item.id, item);
            return [{ label: 'Watch', run: () => this.watch(item) },
                { label: on ? 'Remove from favourites' : 'Add to favourites', run: async () => {
                    if (!await list.toggleFavorite(item.sourceId, item.id, item)) UI.toast('Could not change the favourite. Try again.', { kind: 'error' });
                } }];
        }
        return [...(row.channel && row.start <= now && row.end > now ? [{ label: 'Watch', run: () => this.watch(row.channel) }] : []),
            { label: 'Programme details', run: () => this.details(row) }];
    }

    /** The Guide's window for this airing (Record, Record every episode, Cancel). */
    async details({ item, channel, start, end }, still = this.take()) {
        const guide = this.app.epgGuide;
        if (!channel) return undefined;
        await guide.loadSchedules();
        if (!still()) return undefined;
        return guide.showProgramDetails({
            title: item.title || '', description: [item.episode, item.subtitle].filter(Boolean).join(' · '),
            start: new Date(start).toISOString(), stop: new Date(end).toISOString(), recordable: String(end > SearchPage.now()),
            sourceId: String(channel.sourceId), channelId: String(channel.id), stableId: channel.stableId || '', guideId: channel.tvgId || '',
            channelName: channel.name || '', channelLogo: channel.logo || ''
        });
    }
}

SearchPage.MIN_CHARS = 2;
SearchPage.MAX_CHARS = 100;
SearchPage.PAUSE_MS = 250;
SearchPage.AROUND_MS = 60000;
SearchPage.RECENT_MAX = 8;
SearchPage.RECENT_KEY = 'pigtvRecentSearches';
/** The pills of a wide window: [id, words, the kinds it shows]. */
SearchPage.PILLS = [['all', 'All', null], ['teams', 'Teams', ['team']], ['games', 'Games', ['game']], ['recordings', 'Recordings', ['recording']], ['channels', 'Channels', ['channel', 'programme']]];
/** A phone's groups, in order. */
SearchPage.GROUPS = [['game', 'Games'], ['team', 'Teams'], ['recording', 'Recordings'], ['programme', 'Programmes'], ['channel', 'Channels']];

window.SearchPage = SearchPage;
