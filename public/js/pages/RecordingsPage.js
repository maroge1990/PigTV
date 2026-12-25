/**
 * Recordings (DVR) Page Controller: three lists behind three buttons. Recorded (Continue watching, then the Library as
 * cards, with a filter), Scheduled (the bookings by day) and Recurring (what records by itself). Each list draws its
 * own loading, empty and load-error state; when all three fail, one page-level block replaces them.
 * A click on anything acts or opens its pop-up (components/PopUp.js). Deleting, cancelling and skipping happen at once
 * with a 10-second Undo (UI.undoable): the item leaves the page, and the request is sent only when the notice ends
 * without Undo (a second one ends the first one's notice, which sends it), or at once, with keepalive, if the browser
 * page is left or hidden or the person signs out first. Stopping a recording in progress asks first, and a cancel
 * whose recording has started meanwhile is not sent.
 *
 * Its other parts are in pages/recordings/, each added to RecordingsPage and loaded after this file by index.html:
 *   Groups    what the Library lists: recordings put together as cards, and the filter over them
 *   Recorded  drawing the cards, their menu, choosing several, the filter panel
 *   ComingUp  the bookings and the clash choice
 *   Rules     what records by itself
 *   Undo      delete and cancel, with their Undo
 *   Player    playing a recording: where to resume, commercial breaks, Go to live
 *   Controls  the controls over it (a class of its own, RecordingControls)
 */
class RecordingsPage {
    static SECTIONS = ['recorded', 'scheduled', 'recurring'];
    // #335: Go to live (a recording still recording): shown when more than NEAR_LIVE_SEC
    // behind the newest point; it lands LIVE_MARGIN_SEC before the end of what can be seeked; Back is offered GO_LIVE_UNDO_MS.
    static NEAR_LIVE_SEC = 30;
    static LIVE_MARGIN_SEC = 3;
    static GO_LIVE_UNDO_MS = 8000;
    static LIVE_CHECK_MS = 30000;

    constructor(app) {
        this.app = app;
        const $ = (id) => document.getElementById(id);
        this.root = $('page-recordings');
        this.pageState = $('recordings-page-state');
        this.actions = $('recordings-actions');
        this.lists = { recorded: $('recordings-list'), scheduled: $('scheduled-recordings-list'), recurring: $('recording-rules-list') };
        this._refreshTimer = null;
        // What each list last answered (null: not yet) and whether its last load failed.
        this.data = { recordings: null, upcoming: null, recent: null, rules: null };
        this.failed = { recordings: false, scheduled: false, rules: false };
        // Deletes waiting for their Undo notice to end, by key: 'recording:3', 'schedule:7' (a cancel, or a missed or
        // failed one: the same request), 'rule:2'. A pending item is never drawn, whatever a refresh brings back.
        this.pending = new Map();
        // How the page is shown. Kept until the browser page is left; not saved.
        this.view = { section: 'recorded', filter: { ...RecordingsPage.NO_FILTER }, selecting: false, selected: new Map(), allContinuing: false };
        this.drawn = new Map(); // each card's key -> the ids of the recordings it was drawn with
        this.follows = []; // [{ sport, names }]: whose names have a star
        this.leagues = {}; // a league's name in words, by its code
        this.init();
    }

    init() {
        this.root?.addEventListener?.('click', (e) => this.onClick(e));
        this.root?.addEventListener?.('contextmenu', (e) => this.onContextMenu(e));
        this.root?.addEventListener?.('error', (e) => this.onImageError(e), true);
        this.root?.addEventListener?.('load', (e) => { if (e.target?.matches?.('img.badge')) GameCard.checkInk(e.target); }, true);
        this.watchContinuing?.();
        this.draw();
    }

    async show() {
        this.loadNames();
        await this.refresh();
        // Keep the list reasonably fresh while the page is open (status changes
        // as scheduled recordings start/finish)
        // #239 (0485): not while the tab is hidden (the breaks watch below likewise)
        this._refreshTimer = setInterval(() => { if (!document.hidden) this.refresh(); }, 30000);
    }

    hide() {
        if (this._refreshTimer) {
            clearInterval(this._refreshTimer);
            this._refreshTimer = null;
        }
    }

    /** Whose names have a star, and the leagues' names: nice to have, so a failure only leaves them out. */
    async loadNames() {
        const [follows, catalog] = await Promise.all([API.sports.follows().catch(() => null), API.sports.catalog().catch(() => null)]);
        if (follows && Array.isArray(follows.sports)) {
            this.follows = follows.sports.map(s => ({ sport: s.sport, names: [...(s.teams || []), ...(s.teamIds || []).flatMap(t => [t.name, t.shortName])].filter(Boolean).map(n => n.toLowerCase()) }));
        }
        if (catalog && Array.isArray(catalog.sports)) {
            this.leagues = Object.fromEntries(catalog.sports.flatMap(s => s.leagues || []).filter(l => l.league && l.label).map(l => [l.league, l.label]));
        }
        this.draw();
    }
    leagueName(code) { return this.leagues[code] || code || ''; }

    /** Which of a row's two sides are followed (their places), in that sport only. */
    followedSides(row) {
        const names = this.follows.filter(f => !row.sport || f.sport === row.sport).flatMap(f => f.names);
        return (row.teams || []).map((t, i) => names.includes(String(t.name).toLowerCase()) ? i : -1).filter(i => i >= 0);
    }

    async refresh() {
        await Promise.all([this.fetchScheduled(), this.fetchRecordings(), this.fetchRules()]);
        this.draw();
    }

    async loadRules() { await this.fetchRules(); this.draw(); }
    async loadScheduled() { await this.fetchScheduled(); this.draw(); }
    async loadRecordings() { await this.fetchRecordings(); this.draw(); }

    async fetchRules() {
        try {
            this.data.rules = await API.recordings.getRules();
            this.failed.rules = false;
        } catch (err) {
            console.error('Failed to load recording rules:', err);
            this.failed.rules = true;
        }
    }

    async fetchScheduled() {
        try {
            // 0156: include=recent also returns missed/failed schedules from the last
            // 7 days, so a silent overnight failure (like schedule #3's "0.0 GB free")
            // stays visible (as an amber card in the Library) instead of simply vanishing.
            const items = await API.recordings.getScheduledWithRecent();
            this.data.upcoming = items.filter(x => x.status !== 'missed' && x.status !== 'failed');
            this.data.recent = items.filter(x => x.status === 'missed' || x.status === 'failed');
            this.failed.scheduled = false;
        } catch (err) {
            console.error('Failed to load scheduled recordings:', err);
            this.failed.scheduled = true;
        }
    }

    async fetchRecordings() {
        try {
            const items = await API.recordings.getAll();
            const wasActive = (this.data.recordings || []).some(
                r => ['running', 'pending'].includes(r.ad_detect_status)
            );
            this.data.recordings = items;
            this.failed.recordings = false;
            if (!wasActive && !this._breaksTimer) this.resumeBreaksWatchIfNeeded();
        } catch (err) {
            console.error('Failed to load recordings:', err);
            this.failed.recordings = true;
        }
    }

    // Draw one list from given rows (also how the tests feed the page).
    renderRecordings(items) { this.data.recordings = items || []; this.failed.recordings = false; this.draw(); }
    renderScheduled(items) { this.data.upcoming = items || []; this.failed.scheduled = false; this.draw(); }
    renderRecentProblems(items) { this.data.recent = items || []; this.draw(); }
    renderRules(rules) { this.data.rules = rules || []; this.failed.rules = false; this.draw(); }

    // ---- drawing -------------------------------------------------------------

    /** Items of a list that are not waiting to be deleted; a rule waiting to go hides its bookings still to start. */
    visible(list, kind) {
        return (list || []).filter(x => !this.pending.has(`${kind}:${x.id}`)
            && !(kind === 'schedule' && x.rule_id && x.status !== 'recording' && this.pending.has(`rule:${x.rule_id}`)));
    }

    /** Open a pop-up; the page is not redrawn under it, so focus has its button to go back to. */
    popUp(spec) {
        this._popUp = PopUp.open({ ...spec, onClose: () => { if (spec.onClose) spec.onClose(); if (this._drawWanted) this.draw(); } });
        return this._popUp;
    }

    draw() {
        // A refresh while a menu or pop-up is open would take its button away: draw when it closes instead.
        if ((UI.menu && UI.menu.isOpen()) || (this._popUp && this._popUp.el.open)) { this._drawWanted = true; return; }
        this._drawWanted = false;
        this.keepingFocus(() => this.drawLists());
        this.app?.pages?.sports?.recordingsDrawn?.(); // Sport's Catch up is these recordings
        this.app?.pages?.search?.redraw?.(); // and so are Search's
    }

    /** #276 review: a redraw replaces the buttons; focus on one goes back to the same button drawn again, never to the page. */
    keepingFocus(draw) {
        const had = typeof document !== 'undefined' ? document.activeElement : null;
        const keep = had && had.dataset && had.dataset.action && had.closest && had.closest('#page-recordings')
            ? { action: had.dataset.action, id: had.dataset.id } : null;
        draw();
        if (!keep || (document.activeElement && document.activeElement !== document.body && document.activeElement.isConnected !== false)) return;
        const again = this.buttonOf(keep.action, keep.id);
        if (again && again.focus) again.focus({ preventScroll: true });
    }

    buttonOf(action, id) {
        return [...(this.root?.querySelectorAll?.(`[data-action="${action}"]`) || [])].find(b => b.dataset.id === id) || null;
    }

    /** A list with nothing to show for a failed load. One read before stays on the screen when a refresh fails (#661). */
    unavailable(list) {
        return this.failed[list] && this.data[list === 'scheduled' ? 'upcoming' : list] === null;
    }

    drawLists() {
        const allFailed = this.unavailable('recordings') && this.unavailable('scheduled') && this.unavailable('rules');
        const old = !allFailed && ['recordings', 'scheduled', 'rules'].some(list => this.failed[list] && !this.unavailable(list));
        for (const section of RecordingsPage.SECTIONS) {
            const box = document.getElementById(`${section}-section`), tab = document.getElementById(`${section}-tab`);
            if (box) box.hidden = allFailed || this.view.section !== section;
            if (tab) tab.setAttribute?.('aria-pressed', String(this.view.section === section));
        }
        if (this.pageState) this.pageState.hidden = !allFailed && !old;
        if (allFailed) {
            if (this.actions) this.actions.innerHTML = '';
            UI.setState(this.pageState, 'error', { title: 'Recordings could not be loaded', detail: 'The server did not answer. Nothing is lost: programmes already recorded are safe, and anything scheduled will still record.' },
                { run: () => this.refresh(), primary: true }, { className: 'rec-empty' });
            return;
        }
        const note = old ? '<p class="setting-hint">Could not be refreshed just now. This is what was here before; it is tried again every 30 seconds.</p>' : '';
        if (this.pageState && this.pageState.innerHTML !== note) this.pageState.innerHTML = note;
        this.drawRecorded();
        this.drawComingUp();
        this.drawRules();
    }

    /** The number beside Scheduled and Recurring: nothing while it is not known. */
    count(section, n) {
        const el = document.getElementById(`${section}-count`);
        if (el) el.textContent = n === null ? '' : String(n);
    }

    showSection(section) {
        if (!RecordingsPage.SECTIONS.includes(section)) return;
        this.stopSelecting();
        this.view.section = section;
        this.draw();
    }

    onClick(e) {
        const button = e.target && e.target.closest && e.target.closest('[data-action]');
        if (!button) return;
        const { action, id } = button.dataset;
        const run = {
            section: () => this.showSection(id),
            open: () => this.openEntry(id),
            pick: () => this.togglePicked(id),
            // not the second press of a double click on Delete, whose place the filter has taken (#564)
            filter: () => { if (!(e.detail > 1)) this.openFilter(); },
            'stop-selecting': () => { this.stopSelecting(); this.draw(); },
            'delete-selected': () => this.deleteSelected(),
            'all-continuing': () => { this.view.allContinuing = true; this.draw(); },
            booking: () => this.openBooking(id),
            'waiting-game': () => this.openWaitingGame(id),
            rule: () => this.openRule(id)
        }[action];
        if (run) run();
    }

    /** The right button (or a long press) on a card opens its ⋯ menu. */
    onContextMenu(e) {
        const card = e.target && e.target.closest && e.target.closest('.gcard');
        const more = card && card.querySelector('.gcard-more');
        if (!more) return;
        e.preventDefault();
        more.click();
    }

    /** A picture that fails goes; a badge that fails becomes its disc. */
    onImageError(e) {
        const img = e.target;
        if (!img || !img.matches) return;
        if (img.matches('[data-hide-broken]')) img.remove();
        else if (img.matches('img.badge')) ChannelList.badgeAsDisc(img);
    }

    /** Placeholder shapes while a list loads: no text, hidden from screen readers (the one status line speaks). */
    skeleton(kind) {
        const shape = kind === 'cards' ? '<span class="rec-sk rec-sk-card"></span>' : '<span class="rec-sk rec-sk-row"></span>';
        return `<p class="visually-hidden" role="status">Loading…</p><div class="${kind === 'cards' ? 'rec-grid' : 'rec-rows'}" aria-hidden="true">${shape.repeat(kind === 'cards' ? 6 : 4)}</div>`;
    }

    openGuide() {
        if (this.app && typeof this.app.navigateTo === 'function') this.app.navigateTo('guide');
    }
}

window.RecordingsPage = RecordingsPage;
