/**
 * #323: the web Sport section, ported from the Apple apps (D-43, D-44; mocks approved 14 Nov 2026). The front page reads
 * C-R (`GET /api/sports/front`); the account's Hide scores choice is read from C-P's `GET /api/sports/pages/preferences`
 * before every answer is drawn (unknown or a failed read counts as hidden: SportView.hidden). What is drawn is SportView's
 * (pure); this file fetches, polls, keeps the hero, and runs Watch, Remind me and Record.
 *
 * Polling (SportFrontModel): every 20 s while a game is under way or within an hour of its start, else every 60 s, only
 * while the page is shown and the browser tab visible. A failed refresh keeps what is shown under a slim notice.
 * No server change: every route here already exists.
 *
 * The page is one home (Dec 2026 web design): Catch up, Live now and Coming up. The pages of single sports are gone; their
 * old addresses (#sports/Football/EPL) open the home.
 *
 * Its other parts are in pages/sport/, each added to SportsPage and loaded after this file by index.html:
 *   HomePage      the home: its columns, a card's press and its menu, an event's sessions
 *   SportLists    All live games and Upcoming, each in a pop-up
 *   LeaguePages   the league pages' data and choices: which league, its round, table and map
 *   Watch         Watch, Remind me, and the channel and quality pickers
 *   GameMenu      a game's menu: the ⋯, right-click and touch and hold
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
        this.front = null; this.loaded = false; this.failed = false; this.stale = false; this.updatedAt = null; this.received = 0;
        this.prefs = { known: false, spoilerFree: true };
        // #323 review (high): scores are disclosed only by a refresh whose preference read said shown and whose answer has
        // come; a read that hides, fails or has not answered yet takes them off the page at once (cached answer included).
        this.mayShow = false;
        this.labels = {}; this.labelsLoaded = false;
        this.heroId = null; this.selectedFollowKey = null; this.pinned = null;
        this.f1Map = null; this.f1Asked = false;
        this.timer = null; this.waiting = null; this.watchCancelled = false;
        this.menu = null;
        this.list = null;     // the open list (All live games, Upcoming): pages/sport/SportLists.js
        this.popUp = null;    // the last pop-up of rows this page opened, and an event's sessions when it is one
        this.sessions = null;
        this._renderWanted = false; // a draw that waits for a menu or a pop-up to close
        this.path = '';
        this.stack = [];      // the Sport places this visit pushed, so the page's own Back can go back through history
        this.chosen = {};     // a sport page's chosen league, by sport
        this.features = null; // /api/info's flags: which league pages the server has
        this.leaguePages = {}; // a league's own page (C-T, C-Q), by key: { answer, failed, loaded, stale, updatedAt }
        this.fixtureChoice = {}; // its chosen round, standings view and table group, by key
        this.prefsAnswer = null; // the preferences as read (the followed names per league)
        this.cancels = new Map(); // Opus review of #327: recordings cancelled while their Undo is open, by schedule id
        // round 50 (rule 29): three shapes: wide, tall (768 to 1024 px), phone
        this.phoneQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 767.98px)') : null;
        this.tallQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 1024px)') : null;
        this.phoneQuery?.addEventListener?.('change', () => { this.render(); if (this.active && this.shownLeague()) this.loadLeague(); });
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

    // ---------- the address (#sports, #sports/...) ----------

    /** Sport is a page with places in it: the app hands every visit, Back and the nav link to openPath. */
    get opensRoot() { return true; }
    /** "Sport · Football · PigTV", "Sport · Football · Premier League · PigTV". */
    titleParts(sub) {
        const { sport, league } = SportsPage.parse(sub);
        return [sport, league && SportView.label(league, this.labels)].filter(Boolean);
    }
    /** "Football/EPL" -> { sport: 'Football', league: 'EPL' }; each part URL-encoded in the address. */
    static parse(path) {
        const parts = String(path || '').split('/').filter(Boolean).map(p => { try { return decodeURIComponent(p); } catch { return p; } });
        // round 50 (rule 51): "Football/EPL/all/games" is the league's full-list screen for one of its lists
        const list = parts[2] === 'all' && parts[1] ? parts[3] || 'games' : null;
        return { sport: parts[0] || null, league: parts[1] || null, list };
    }
    static path(sport, league, list = null) { return [sport, league, ...(league && list ? ['all', list] : [])].filter(Boolean).map(encodeURIComponent).join('/'); }
    get route() { return SportsPage.parse(this.path); }

    async show(sub) {
        this.active = true;
        this.path = '';
        if (sub) this.app?.setLocation?.('sports', undefined, 'replace'); // a sport page's old address
        this.stack = [];
        this.prefs.known = false; this.mayShow = false; // Apple 90: the choice is forgotten until it is read again
        if (this.watchCancelled) { this.watchCancelled = false; UI.toast('Remind me was cancelled because Sport was closed.'); }
        this.render();
        await this.refresh();
    }
    hide() {
        this.active = false;
        this.lookup++;
        clearTimeout(this.timer); this.timer = null;
        if (this.waiting) { clearTimeout(this.waiting.timer); this.waiting = null; this.watchCancelled = true; }
        this.closeMenu();
        this.closeWindow();
        this.closePopUps();
        this.serial++;
    }
    openPath(sub, history = 'none') {
        const path = '';
        if (sub) history = 'replace';
        if (history === 'push' || history === 'replace') this.app?.setLocation?.('sports', path || undefined, history);
        else {
            // Back or Forward: the browser has moved; a place this visit pushed is popped
            if (this.stack.length && this.stack[this.stack.length - 1] === path) this.stack.pop();
            if (typeof document !== 'undefined' && this.app?.titleFor) document.title = this.app.titleFor('sports', path || undefined);
        }
        if (history === 'push' && path !== this.path) this.stack.push(this.path);
        this.path = path;
        this.lookup++;
        this.closeMenu();
        this.render();
        this.loadMap();
        if (this.shownLeague() && this.active) this.loadLeague();
        if (this.root?.scrollTo && history !== 'none') this.root.scrollTo(0, 0);
    }
    /** A place in Sport: a new history entry, so Back returns. */
    go(path) { this.openPath(path, 'push'); }
    /** The page's own back button: Back through history when this visit came from there, else up one place. */
    back() {
        const { sport, league, list } = this.route;
        const up = list ? SportsPage.path(sport, league) : league ? SportsPage.path(sport) : '';
        if (this.stack.length && this.stack[this.stack.length - 1] === up && typeof history !== 'undefined') history.back();
        else this.openPath(up, 'replace');
    }

    // ---------- data ----------

    get phone() { return !!this.phoneQuery?.matches; }
    /** Rule 29's shape: wide (side beside main), tall (side below in two columns), phone (one column). */
    get shape() { return this.phone ? 'phone' : this.tallQuery?.matches ? 'tall' : 'wide'; }
    get hidden() { return !this.mayShow || SportView.hidden({ known: this.prefs.known, preference: this.prefs.spoilerFree, answer: this.front?.spoilerFree === true }); }
    /** The server's now, moved on by the time since its answer came. */
    now() { return this.front ? this.front.now + Math.max(0, Date.now() - this.received) : Date.now(); }

    /** The account's choice, then the answer (drawn only after it). A failed read leaves the choice unknown: hidden. */
    async refresh() {
        if (!this.active) return;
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
        this.loaded = true;
        // only this refresh's own answer is disclosed; a failed one leaves the page as it was (concealed stays concealed)
        if (answered) this.mayShow = this.prefs.known && !this.prefs.spoilerFree;
        this.render();
        this.sessions?.draw();
        // #353 (Codex sign-off): an open record window follows the new answer (a cancellation begun or finished elsewhere)
        // #357: a refusal is rechecked against the schedule list even when the front could not be read
        const w = this.window;
        if (w && w.kind === 'record' && w.st && !w.st.busy) { if (answered) w.redraw(); if (w.st.refused) this.recheckRefusal(w); }
        this.schedule();
        if (this.shownLeague()) this.loadLeague();
    }
    /** Take every score off the page now: the cached answer is redrawn hidden until a refresh discloses again. */
    conceal() {
        if (!this.mayShow) return;
        this.mayShow = false;
        this.render({ now: true });
    }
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
    /** /api/info's flags, once: which league pages the server has (ESPN fixtures can be off). */
    async loadFeatures() {
        if (this.features) return this.featuresAsked;
        this.features = {};
        this.featuresAsked = (async () => {
            try { this.features = (await API.info())?.features || {}; } catch { this.features = null; }
            this.featuresLoaded = true;
            this.render();
        })();
        return this.featuresAsked;
    }
    /** The game the banner's hero shows here: the front page's hero, or a sport page's. */
    shownHeroId() {
        const { sport } = this.route;
        if (!this.front) return null;
        return sport ? SportView.sportHero(sport, this.front).gameId : this.heroId;
    }

    /** A new answer: a follow gone live takes the hero from a flip; a pinned card that left or finished is let go. */
    apply(answer) {
        const V = SportView, previous = this.front;
        const wentLive = V.followsGoneLive(previous, answer);
        if (wentLive.length) this.selectedFollowKey = null;
        if (this.pinned) { const p = V.game(answer, this.pinned); if (!p || V.terminal(p)) this.pinned = null; }
        if (this.selectedFollowKey) {
            const follows = answer.follows || [];
            const index = follows.findIndex(f => V.followKey(f) === this.selectedFollowKey);
            const was = previous && V.game(previous, this.heroId), is = V.game(answer, this.heroId);
            const finished = index >= 0 && V.game(answer, follows[index].gameId) && V.terminal(V.game(answer, follows[index].gameId));
            if (index < 0 || (was && V.holdsHero(was) && !(is && V.holdsHero(is))) || finished) this.selectedFollowKey = null;
        }
        const selected = this.selectedFollowKey ? (answer.follows || []).findIndex(f => V.followKey(f) === this.selectedFollowKey) : -1;
        this.heroId = V.resolveHero({ current: this.heroId, front: answer, wentLive, selectedFollow: selected >= 0 ? selected : null, pinned: this.pinned });
        this.front = answer;
        this.received = Date.now();
        this.hideCancelled();
    }
    selectFollow(index) {
        const f = this.front?.follows?.[index];
        if (!f) return;
        this.pinned = null;
        this.selectedFollowKey = SportView.followKey(f);
        this.heroId = SportView.resolveHero({ current: this.heroId, front: this.front, selectedFollow: index });
        this.loadMap();
        this.render();
    }
    get followIndex() {
        if (!this.front) return null;
        const selected = this.selectedFollowKey ? this.front.follows.findIndex(f => SportView.followKey(f) === this.selectedFollowKey) : -1;
        return SportView.heroFollowIndex(this.front, this.heroId, selected >= 0 ? selected : null);
    }

    // ---------- drawing ----------

    context() {
        return { front: this.front, hide: this.hidden, now: this.now(), labels: this.labels, catalog: this.catalog || null, phone: this.phone, shape: this.shape,
            heroId: this.heroId, followIndex: this.followIndex, map: this.f1Map, stale: this.stale, staleSince: this.updatedAt,
            links: true, features: this.features || {}, pages: SportsPage.PAGES, chosen: this.chosen[this.route.sport] || null,
            following: this.shownLeague() ? this.followingIn(this.shownLeague()) : [], dark: this.isDark(),
            leaguePage: this.leaguePages[this.leagueKey()] || null, featuresLoaded: !!this.featuresLoaded,
            leagues: this.route.sport && this.front ? SportView.sportLeagues(this.route.sport, this.front).map(x => x.league) : [], ...(this.fixtureChoice[this.choiceKey()] || {}) };
    }

    /** Dark pages draw the dark circuit map. */
    isDark() {
        if (typeof document === 'undefined') return true;
        const t = document.documentElement?.getAttribute?.('data-theme');
        if (t === 'light' || t === 'dark') return t === 'dark';
        return !!(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    }
    /** The whole page, keeping the focused control and each rail's scroll across a redraw. */
    render({ now = false } = {}) {
        if (!this.active || !this.root) return;
        this.list?.draw();
        // a menu or a pop-up has the page's buttons to go back to: the page is drawn when it closes. Hiding scores never waits.
        if (now && UI.menu.isOpen()) UI.menu.close();
        if (!now && (UI.menu.isOpen() || document.querySelector?.('dialog[open]'))) { this._renderWanted = true; return; }
        this._renderWanted = false;
        const focusKey = typeof document !== 'undefined' && this.root.contains?.(document.activeElement) ? document.activeElement?.getAttribute?.('data-key') : null;
        const scrolls = {};
        for (const el of this.root.querySelectorAll?.('[data-rail], [data-carousel]') || []) scrolls[el.getAttribute('data-rail') || el.getAttribute('data-carousel')] = el.scrollLeft;
        this.root.innerHTML = this.markup();
        this.bindState();
        this.attachMenus(this.root);
        for (const el of this.root.querySelectorAll?.('[data-rail], [data-carousel]') || []) {
            const k = el.getAttribute('data-rail') || el.getAttribute('data-carousel');
            if (scrolls[k]) el.scrollLeft = scrolls[k];
        }
        this.updateRails();
        this.showChosenChips();
        if (focusKey) [...(this.root.querySelectorAll?.('[data-key]') || [])].find(n => n.getAttribute('data-key') === focusKey)?.focus?.({ preventScroll: true });
        if (this.menu) { const a = this.anchorFor(this.menu); if (a) { this.menu.anchor = a; a.setAttribute?.('aria-expanded', 'true'); } }
    }

    /** The markup for what is shown now: the header, then the state block or the page. */
    markup() {
        if (this.failed && !this.front) return '<div class="sport-home"><div class="sp-state" id="sp-state" data-state="error"></div></div>';
        if (this.front && !(this.front.sports || []).length && !(this.catchUp() || []).length) return '<div class="sport-home"><div class="sp-state" id="sp-state" data-state="empty"></div></div>';
        return this.homeMarkup();
    }

    /** The state block (UI.setState): loading, the error with Try again, or nothing followed. */
    bindState() {
        const box = this.root.querySelector?.('.sp-state');
        if (!box) return;
        const kind = box.getAttribute('data-state');
        if (kind === 'loading') UI.setState(box, 'loading', 'Loading…');
        else if (kind === 'league-error') {
            UI.setState(box, 'error', { title: box.getAttribute('data-title'), detail: box.getAttribute('data-detail') },
                { label: 'Try again', run: () => { const lp = this.leaguePages[this.leagueKey()]; if (lp) lp.failed = false; this.render(); this.loadLeague(); } });
        }
        else if (kind === 'error') {
            UI.setState(box, 'error', { title: 'Sport didn’t load', detail: 'PigTV couldn’t get today’s games from your server. The TV Guide and your recordings still work.' },
                { label: 'Try again', run: () => { this.failed = false; this.loaded = false; this.render(); this.refresh(); } });
        } else if (kind === 'empty') {
            UI.setState(box, 'empty', { title: 'Follow a sport to start',
                detail: 'Choose the sports, leagues and teams you follow. Their games show here, on every device.' },
                { label: 'Choose your sport', primary: true, run: () => this.app.navigateTo('settings', 'push', 'sport') },
                { className: 'sp-empty' });
        }
    }

    // ---------- a rail's ‹ › (#327: wide windows; a phone swipes) ----------

    /** Rules 32, 42: a strip that scrolls (a phone) shows its selected chip, as the last whole chip; the first chip rests on the margin. */
    showChosenChips() {
        for (const strip of this.root?.querySelectorAll?.('.xstrip') || []) {
            const on = strip.querySelector?.('.xchip.on');
            const over = (strip.scrollWidth || 0) - (strip.clientWidth || 0);
            if (!on || over <= 1) continue;
            const right = (on.offsetLeft || 0) + (on.offsetWidth || 0) + 16 - (strip.clientWidth || 0);
            strip.scrollLeft = Math.max(0, Math.min(over, right));
        }
    }
    /** Every rail's buttons, after a redraw or a resize. */
    updateRails() {
        if (!this.root?.querySelectorAll) return;
        for (const rail of this.root.querySelectorAll('.rail-wrap .rail')) this.updateRail(rail);
    }
    /**
     * A button shows only while the row runs on past its end (more than a pixel: rounding), never on a phone. A focused
     * button that goes (its end reached) hands focus to the other one, else to the row's first card.
     */
    updateRail(rail) {
        const wrap = rail?.parentNode;
        if (!wrap?.classList?.contains('rail-wrap')) return;
        const prev = wrap.querySelector('.rail-arrow.prev'), next = wrap.querySelector('.rail-arrow.next');
        const max = (rail.scrollWidth || 0) - (rail.clientWidth || 0), x = rail.scrollLeft || 0, over = !this.phone && max > 1;
        const focused = typeof document !== 'undefined' ? document.activeElement : null;
        if (prev) prev.hidden = !(over && x > 8); // the rail rests on its 4 px padding (scroll snap)
        if (next) next.hidden = !(over && x < max - 8);
        const lost = [prev, next].find(b => b && b === focused && b.hidden);
        if (lost) {
            const other = lost === prev ? next : prev;
            (other && !other.hidden ? other : rail.querySelector?.('[data-act]'))?.focus?.({ preventScroll: true });
        }
    }
    /** About a page of cards: as many whole cards as the row shows (at least one), smoothly unless motion is reduced. */
    scrollRail(button, dir) {
        const rail = button?.parentNode?.querySelector?.('.rail');
        if (!rail) return;
        const card = rail.firstElementChild || rail.children?.[0];
        const step = card && card.offsetWidth ? card.offsetWidth + 12 : 0;
        const width = rail.clientWidth || 0;
        const by = step ? Math.max(1, Math.floor(width / step)) * step : Math.max(1, width - 48);
        const reduce = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)').matches : false;
        if (typeof rail.scrollBy === 'function') rail.scrollBy({ left: dir * by, behavior: reduce ? 'auto' : 'smooth' });
        else rail.scrollLeft = (rail.scrollLeft || 0) + dir * by;
        this.updateRail(rail);
    }

    // ---------- events (one listener each on the page; the markup carries data-act) ----------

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
        // The carousel's dots follow the card in view; a rail's ‹ › follow its ends.
        root.addEventListener('scroll', (e) => {
            const c = e.target;
            if (c?.classList?.contains?.('rail')) { this.updateRail(c); return; }
            if (!c?.getAttribute || !c.getAttribute('data-carousel')) return;
            const cards = [...c.children], width = cards[0] ? cards[0].offsetWidth + 12 : 1;
            const at = Math.max(0, Math.min(cards.length - 1, Math.round(c.scrollLeft / width)));
            cards.forEach((card, i) => card.classList.toggle('dim', i !== at));
            const d = c.nextElementSibling;
            if (d && d.classList.contains('dots')) d.outerHTML = SportView.dots(cards.length, at);
        }, true);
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
        if (img.getAttribute('data-fill')) disc.style.background = img.getAttribute('data-fill');
        disc.textContent = img.getAttribute('data-mono') || '';
        img.replaceWith(disc);
    }

    act(name, el, ev) {
        const id = el.getAttribute('data-id');
        switch (name) {
            case 'game': return this.select(id, el);
            case 'watch': return this.watch(id);
            case 'remind': return this.remind(id);
            case 'record': return this.record(id);
            case 'more': case 'record-menu': { const g = this.game(id); return g ? this.openMenu(g, el) : undefined; }
            case 'record-every': return this.recordEvery(id);
            // #327: iOS's record page (More options…, Change recording)
            // #347 (Codex): Change recording edits the schedule the card names; More options always picks an airing first
            case 'change-recording': return this.openRecord(id, { opener: this.openerFor(el) });
            case 'record-options': return this.openRecord(id, { opener: this.openerFor(el), pick: true });
            case 'record-listed': return this.recordListed(id);
            case 'unlisted-cancel': return this.recordListed(id, true);
            case 'pin': return this.pin(id);
            case 'rail-prev': return this.scrollRail(el, -1);
            case 'rail-next': return this.scrollRail(el, 1);
            case 'watch-channel': return this.watch(id, el.getAttribute('data-channel'));
            case 'follow': return this.selectFollow(Number(el.getAttribute('data-index')));
            case 'retry': return this.refresh();
            case 'back': return this.back();
            case 'open-sport': return this.go(SportsPage.path(el.getAttribute('data-sport')));
            case 'open-league': return this.go(SportsPage.path(el.getAttribute('data-sport'), el.getAttribute('data-league')));
            case 'league': return this.chooseLeague(el);
            case 'league-page': {
                // an events page's banner list: another of the sport's leagues, in place
                const { sport } = this.route, l = this.front && SportView.sportLeagues(sport, this.front)[Number(el.getAttribute('data-index'))];
                return l ? this.openPath(SportsPage.path(sport, l.league), 'replace') : undefined;
            }
            case 'round': return this.chooseFixture({ round: el.getAttribute('data-round') });
            case 'standings-view': return this.chooseFixture({ standingsView: el.getAttribute('data-view'), tableGroup: null });
            case 'table-group': return this.chooseFixture({ tableGroup: el.getAttribute('data-group') });
            // round 50: the skeleton's pills, strip, "All N ›" rows, NFL conference and Try again
            case 'pill': {
                // a league pill: the league's own address in place, and the sport remembers it
                const { sport } = this.route, league = el.getAttribute('data-league');
                if (!sport || !league) return undefined;
                this.chosen[sport] = league;
                return this.openPath(SportsPage.path(sport, league), 'replace');
            }
            case 'period': return this.choosePeriod(el.getAttribute('data-period'));
            case 'all': { const { sport } = this.route, league = this.shownLeague(); return sport && league ? this.go(SportsPage.path(sport, league, el.getAttribute('data-list') || 'games')) : undefined; }
            case 'conference': return this.chooseFixture({ conference: el.getAttribute('data-conf') });
            case 'retry-all': this.failed = false; this.loaded = false; this.render(); return this.refresh();
            case 'retry-league': { const lp = this.leaguePages[this.leagueKey()]; if (lp) lp.failed = false; this.render(); return this.loadLeague(); }
            default: return undefined;
        }
    }
    game(id) {
        let g;
        if (this.list && this.list.items && !(this.front && SportView.game(this.front, id))) g = this.list.items.find(x => x.id === id) || null;
        else if (typeof id === 'string' && id.startsWith('fx:')) g = this.fixtureById(id);
        else if (typeof id === 'string' && (id.startsWith('f1s:') || id.startsWith('ck:'))) g = this.pageGame(id);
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
        const key = SportsPage.cancelKey(g);
        for (const entry of [...this.cancels.values()]) {
            if (entry.gameId !== key) continue;
            const sending = entry.send();
            entry.notice?.close?.(); // its Undo is gone
            await sending.catch(() => {});
        }
    }
    /**
     * #347 (Codex, high): the one identity a waiting cancel is held and settled by, the same for a front card and the sport
     * page's item for the same game (its `card`): the game's recording id (gameIdOf), else its own id.
     */
    static cancelKey(g) {
        return SportsPage.gameIdOf(g) || (g && g.id) || null;
    }
    /** A league page's game without a C-R card, as a game on its own channels ("fx:<league>:<id>"). */
    fixtureById(id) {
        const kind = this.leagueKind(), lp = this.leaguePages[this.leagueKey()], league = this.shownLeague();
        if (!lp || !lp.answer || (kind !== 'league' && kind !== 'nfl')) return null;
        const fx = kind === 'nfl' ? SportView.nflFixture(lp.answer, [], true) : SportView.leagueFixture(lp.answer, league, [], true);
        for (const r of fx.rounds) for (const g of r.games) if (`fx:${fx.league}:${g.id}` === id) return SportView.fixtureGame(g, fx);
        return null;
    }
    /** A Formula 1 session ("f1s:<id>") or a cricket match ("ck:<id>") on the page shown, as a game on its channels. */
    pageGame(id) {
        const lp = this.leaguePages[this.leagueKey()], a = lp && lp.answer;
        if (!a) return null;
        if (id.startsWith('f1s:') && a.weekend) {
            const s = (a.weekend.sessions || []).find(x => `f1s:${x.id}` === id);
            return s ? SportView.sessionGame(s, a.weekend, this.now()) : null;
        }
        const m = [a.lead, ...(a.others || [])].find(x => x && `ck:${x.id}` === id);
        if (m) return SportView.cricketGame(m);
        // #347: a match of the lead's tour (its series list), with the lead's teams for its title
        const sm = ((a.series && a.series.matches) || []).find(x => x && `ck:${x.id}` === id);
        return sm ? SportView.cricketGame({ teams: a.lead && a.lead.teams, ...sm, channels: [] }) : null;
    }
}

if (typeof window !== 'undefined') window.SportsPage = SportsPage;
