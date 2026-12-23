/**
 * Sport: one home (web design, Dec 2026) of Catch up, Live now and Coming up. It reads C-R (`GET /api/sports/front`); the
 * account's Hide scores choice is read from C-P's `GET /api/sports/pages/preferences` before every answer is drawn (unknown
 * or a failed read counts as hidden: SportView.hidden). What is drawn is SportView's (pure); this file fetches, polls and
 * draws. The pages of single sports are gone: their old addresses (#sports/Football/EPL) open the home.
 *
 * Polling: every 20 s while a game is under way or within an hour of its start, else every 60 s, only while the page is
 * shown and the browser tab visible. A failed refresh keeps what is shown under a slim notice.
 *
 * Its other parts are in pages/sport/, each added to SportsPage and loaded after this file by index.html:
 *   HomePage      the home: its columns, a card's press and its menu, an event's sessions
 *   SportLists    All live games and Upcoming, each in a pop-up
 *   Watch         Watch, a game's recording, and the channel and quality pickers
 *   RecordState   what a game is set to record: its bookings, its team's rule, and which airing is which
 *   RecordWindow  the record window: its pages, its choices, saving and moving a recording
 */
class SportsPage {
    constructor(app) {
        this.app = app;
        this.root = typeof document !== 'undefined' ? document.getElementById('page-sports') : null;
        this.active = false;
        this.lookup = 0; // #345: a recording lookup's token; a newer press, a route change or leaving Sport invalidates it
        this.serial = 0;
        this.front = null; this.failed = false; this.stale = false; this.updatedAt = null; this.received = 0;
        this.prefs = { known: false, spoilerFree: true };
        // #323 review (high): scores are disclosed only by a refresh whose preference read said shown and whose answer has
        // come; a read that hides, fails or has not answered yet takes them off the page at once (cached answer included).
        this.mayShow = false;
        this.labels = {}; this.labelsLoaded = false;
        this.timer = null;
        this.list = null;     // the open list (All live games, Upcoming): pages/sport/SportLists.js
        this.popUp = null;    // the last pop-up of rows this page opened, and an event's sessions when it is one
        this.sessions = null;
        this._renderWanted = false; // a draw that waits for a menu or a pop-up to close
        this.prefsAnswer = null; // the preferences as read (the followed names per league)
        this.cancels = new Map(); // Opus review of #327: recordings cancelled while their Undo is open, by schedule id
        this.phoneQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 767.98px)') : null;
        this.tallQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 1024px)') : null;
        this.phoneQuery?.addEventListener?.('change', () => this.render());
        this.tallQuery?.addEventListener?.('change', () => this.render());
        if (typeof document !== 'undefined' && document.addEventListener) {
            document.addEventListener('visibilitychange', () => {
                if (!this.active) return;
                if (document.hidden) clearTimeout(this.timer);
                else { this.prefs.known = false; this.refresh(); }
            });
        }
        if (typeof document !== 'undefined' && document.addEventListener) {
            // a pop-up closed: what waited for it is drawn (its own close handlers first)
            document.addEventListener('close', () => setTimeout(() => { if (this.active) this.drawWaiting(); }, 0), true);
        }
        if (this.root) this.wire(this.root);
    }

    // ---------- the address (#sports; an old sport page's, #sports/Football/EPL, becomes it) ----------

    /** The app hands every visit, Back and the nav link to openPath. */
    get opensRoot() { return true; }

    async show(sub) {
        this.active = true;
        if (sub) this.app?.setLocation?.('sports', undefined, 'replace'); // a sport page's old address
        this.prefs.known = false; this.mayShow = false; // Apple 90: the choice is forgotten until it is read again
        this.render();
        await this.refresh();
    }
    hide() {
        this.active = false;
        this.lookup++;
        clearTimeout(this.timer); this.timer = null;
        this.closeWindow();
        this.closePopUps();
        this.serial++;
    }
    openPath(sub, history = 'none') {
        if (sub) history = 'replace';
        if (history === 'push' || history === 'replace') this.app?.setLocation?.('sports', undefined, history);
        else if (typeof document !== 'undefined' && this.app?.titleFor) document.title = this.app.titleFor('sports');
        this.lookup++;
        this.render();
        if (this.root?.scrollTo && history !== 'none') this.root.scrollTo(0, 0);
    }

    // ---------- data ----------

    get phone() { return !!this.phoneQuery?.matches; }
    /** Wide: three columns; tall (an upright iPad): the three stacked; phone: one long page. */
    get shape() { return this.phone ? 'phone' : this.tallQuery?.matches ? 'tall' : 'wide'; }
    get hidden() { return !this.mayShow || SportView.hidden({ known: this.prefs.known, preference: this.prefs.spoilerFree, answer: this.front?.spoilerFree === true }); }
    /** The server's now, moved on by the time since its answer came. */
    now() { return this.front ? this.front.now + Math.max(0, Date.now() - this.received) : Date.now(); }

    /** The account's choice, then the answer (drawn only after it). A failed read leaves the choice unknown: hidden. */
    async refresh() {
        // what was done here from Search (a recording set, cancelled or stopped) is Search's to read
        if (!this.active) return this.app?.pages?.search?.changed?.();
        clearTimeout(this.timer);
        const serial = ++this.serial;
        // the choice not known (a first visit, a return, the tab shown again): what is on the page is hidden now
        if (!this.prefs.known) this.conceal();
        try {
            const prefs = await API.sports.pagePreferences();
            if (serial !== this.serial) return;
            this.prefs = { known: typeof prefs?.spoilerFree === 'boolean', spoilerFree: prefs?.spoilerFree !== false };
            this.prefsAnswer = prefs && typeof prefs === 'object' ? prefs : null;
        } catch {
            if (serial !== this.serial) return;
            this.prefs = { known: false, spoilerFree: true };
        }
        // hidden or unread: off the page before the answer is waited for (it may be slow, or never come)
        if (!this.prefs.known || this.prefs.spoilerFree) this.conceal();
        this.loadLabels();
        this.loadCatchUp();
        let answered = false;
        try {
            const answer = await API.sports.front();
            if (serial !== this.serial || !this.active) return;
            if (!answer || typeof answer !== 'object') throw new Error('Invalid sport answer');
            this.apply(answer);
            this.failed = false; this.stale = false; this.updatedAt = Date.now();
            answered = true;
        } catch (err) {
            if (serial !== this.serial || !this.active) return;
            console.warn('Sport could not be loaded:', err && err.message);
            if (this.front) this.stale = true; else this.failed = true;
        }
        // only this refresh's own answer is disclosed; a failed one leaves the page as it was (concealed stays concealed)
        if (answered) this.mayShow = this.prefs.known && !this.prefs.spoilerFree;
        this.render();
        this.sessions?.draw();
        // #353 (Codex sign-off): an open record window follows the new answer (a cancellation begun or finished elsewhere)
        // #357: a refusal is rechecked against the schedule list even when the front could not be read
        const w = this.window;
        if (w && w.kind === 'record' && w.st && !w.st.busy) { if (answered) w.redraw(); if (w.st.refused) this.recheckRefusal(w); }
        this.schedule();
    }
    /** Take every score off the page now: the cached answer is redrawn hidden until a refresh discloses again. */
    conceal() {
        if (!this.mayShow) return;
        this.mayShow = false;
        this.render({ now: true });
    }
    /**
     * Today's games read for Search, which draws and presses them as this page does. Nothing is disclosed by it: the next
     * visit here reads the account's choice first, as always.
     */
    async readBehind() {
        if (this.active) return;
        const serial = ++this.serial;
        this.mayShow = false;
        this.loadLabels();
        try {
            const answer = await API.sports.front();
            if (serial === this.serial && !this.active && answer && typeof answer === 'object') this.apply(answer);
        } catch (err) { console.warn('Search: today’s games could not be read:', err && err.message); }
        this.sessions?.draw();
    }
    /** The game with event `id` (C-I) as one of its airings, on Sport's front page. */
    cardOfEvent(id) { return ((this.front && this.front.games) || []).find(g => (g.events || []).some(x => x.id === id)) || null; }
    lookOfGame(g) { return SportView.lookOf(g, this.front || {}, this.labels); }
    schedule() {
        clearTimeout(this.timer);
        if (!this.active || (typeof document !== 'undefined' && document.hidden)) return;
        const fast = this.front && SportView.fastRefresh(this.front, this.now());
        this.timer = setTimeout(() => this.refresh(), fast ? 20000 : 60000);
    }
    /** The catalogue's league labels ("EPL" -> "Premier League"), once; the codes show until they come. */
    async loadLabels() {
        if (this.labelsLoaded) return;
        this.labelsLoaded = true;
        try {
            const catalog = await API.sports.catalog();
            const labels = {}, sports = {}, leagues = {};
            for (const s of catalog?.sports || []) {
                for (const l of s.leagues || []) {
                    if (l && l.league && l.label) labels[l.league] = l.label;
                    if (l && l.league && s && typeof s.sport === 'string' && s.sport) { sports[l.league] = s.sport; (leagues[s.sport] = leagues[s.sport] || []).push(l.league); }
                }
            }
            this.labels = labels;
            this.leagueSports = sports;
            this.catalog = leagues;
            this.render();
        } catch { this.labelsLoaded = false; }
    }

    /** A new answer. */
    apply(answer) {
        this.front = answer;
        this.received = Date.now();
        this.hideCancelled();
    }

    // ---------- drawing ----------

    /** What a card is drawn from. */
    context() { return { front: this.front, hide: this.hidden, now: this.now(), labels: this.labels }; }

    /** The whole page, keeping the focused control across a redraw. */
    render({ now = false } = {}) {
        if (!this.active) this.app?.pages?.search?.redraw?.();
        if (!this.active || !this.root) return;
        this.list?.draw();
        // a menu or a pop-up has the page's buttons to go back to: the page is drawn when it closes. Hiding scores never waits.
        if (now && UI.menu.isOpen()) UI.menu.close();
        if (!now && (UI.menu.isOpen() || document.querySelector?.('dialog[open]'))) { this._renderWanted = true; return; }
        this._renderWanted = false;
        const focusKey = typeof document !== 'undefined' && this.root.contains?.(document.activeElement) ? document.activeElement?.getAttribute?.('data-key') : null;
        this.root.innerHTML = this.markup();
        this.bindState();
        this.attachMenus(this.root);
        if (focusKey) [...(this.root.querySelectorAll?.('[data-key]') || [])].find(n => n.getAttribute('data-key') === focusKey)?.focus?.({ preventScroll: true });
    }

    /** The markup for what is shown now: the state block, or the home. */
    markup() {
        if (this.failed && !this.front) return '<div class="sport-home"><div class="sp-state" id="sp-state" data-state="error"></div></div>';
        if (this.front && !(this.front.sports || []).length && !(this.catchUp() || []).length) return '<div class="sport-home"><div class="sp-state" id="sp-state" data-state="empty"></div></div>';
        return this.homeMarkup();
    }

    /** The state block (UI.setState): the error with Try again, or nothing followed. */
    bindState() {
        const box = this.root.querySelector?.('.sp-state');
        if (!box) return;
        const kind = box.getAttribute('data-state');
        if (kind === 'error') {
            UI.setState(box, 'error', { title: 'Sport didn’t load', detail: 'PigTV couldn’t get today’s games from your server. The TV Guide and your recordings still work.' },
                { label: 'Try again', run: () => { this.failed = false; this.render(); this.refresh(); } });
        } else if (kind === 'empty') {
            UI.setState(box, 'empty', { title: 'Follow a sport to start',
                detail: 'Choose the sports, leagues and teams you follow. Their games show here, on every device.' },
                { label: 'Choose your sport', primary: true, run: () => this.app.navigateTo('settings', 'push', 'sport') },
                { className: 'sp-empty' });
        }
    }

    // ---------- events (one listener each on the page; the markup carries data-action) ----------

    wire(root) {
        root.addEventListener('click', (e) => {
            const el = e.target?.closest?.('[data-action]');
            if (el && root.contains(el)) this.onAction(el.getAttribute('data-action'), el);
        });
        // Right-click (a long press on a phone) on a game opens its menu, as the ⋯ does.
        root.addEventListener('contextmenu', (e) => this.onContextMenu(e));
        root.addEventListener('load', (e) => { if (e.target?.matches?.('img.badge')) GameCard.checkInk(e.target); }, true);
        // A logo that does not load becomes its monogram disc.
        root.addEventListener('error', (e) => this.onImageError(e), true);
    }

    /** The right button (or a long press) on a card opens its ⋯ menu. */
    onContextMenu(e) {
        const more = e.target?.closest?.('.gcard, .su-row')?.querySelector?.('.gcard-more');
        if (!more) return;
        e.preventDefault();
        more.click();
    }
    /** A picture that fails goes; a badge becomes its disc. */
    onImageError(e) {
        if (e.target?.matches?.('[data-hide-broken]')) e.target.remove(); else this.badgeFallback(e);
    }
    /** The recordings page drew itself: something was watched, deleted or undone there, or from here. */
    recordingsDrawn() { if (this.active) this.render(); }

    /** A badge whose logo does not load becomes its monogram disc. */
    badgeFallback(e) {
        const img = e.target;
        if (!img || img.tagName !== 'IMG' || !img.classList?.contains('badge')) return;
        const disc = document.createElement('span');
        disc.className = `disc ${img.getAttribute('data-tone') || ''}`.trim(); disc.setAttribute('aria-hidden', 'true');
        disc.style.cssText = img.style.cssText;
        disc.textContent = img.getAttribute('data-mono') || '';
        img.replaceWith(disc);
    }

    game(id) {
        let g;
        if (this.list && this.list.items && !(this.front && SportView.game(this.front, id))) g = this.list.items.find(x => x.id === id) || null;
        else g = this.front ? SportView.game(this.front, id) : null;
        // a recording whose cancel waits for its Undo is gone from the game at once (iOS: it leaves the lists at once)
        if (g && g.recording && this.cancels.has(g.recording.scheduleId)) return { ...g, recording: null };
        // a game days away waits for the guide by a rule the front page's answer does not reach
        const rule = g && !g.recording && !g.recordWhenListed ? this.waitingRule(id) : null;
        return rule ? { ...g, recordWhenListed: { ruleId: rule.id } } : g;
    }
    /** The front page's games drop a recording whose cancel waits for its Undo (their cards lose the mark at once). */
    hideCancelled() {
        for (const g of (this.front && this.front.games) || []) if (g && g.recording && this.cancels.has(g.recording.scheduleId)) g.recording = null;
    }
    /**
     * Before a new action on a game, a cancel of its recording still waiting for its Undo is sent now and awaited (iOS:
     * commitPendingUndo): Record then makes a new recording, never one that the waiting cancel would remove later.
     */
    async settleCancels(g) {
        for (const entry of [...this.cancels.values()]) {
            if (entry.gameId !== g.id) continue;
            const sending = entry.send();
            entry.notice?.close?.(); // its Undo is gone
            await sending.catch(() => {});
        }
    }
}

if (typeof window !== 'undefined') window.SportsPage = SportsPage;
