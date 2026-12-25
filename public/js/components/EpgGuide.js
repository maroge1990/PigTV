/**
 * The TV Guide: channels down, time across (Mark's web design, 22 Dec 2026; /docs/DESIGN.md). Under 768 px it is the
 * iPhone's: one row per channel with what is on now and next.
 * A click on a programme on now watches it, on a later one opens its window, on a logo lists that channel's programmes.
 * ⋯, a right-click, the menu key or a held finger opens a programme's window whatever its time, and a channel's menu on a logo.
 *
 * Its other parts are in components/guide/, each added to EpgGuide and loaded after this file by index.html:
 *   Band           the category list and the day buttons above the grid
 *   ChannelDay     one channel's programmes, and its menu (Favourite)
 *   Recording      record marks, and which booking belongs to which programme
 *   ProgrammeMenu  a programme's own window: what it is, Watch now, Record and Cancel
 */

class EpgGuide {
    constructor() {
        this.container = document.getElementById('epg-grid');
        this.categoryButton = document.getElementById('guide-category');
        this.dayButtons = document.getElementById('guide-days');

        // 0121 (W2.1): the guide reads /api/library/guide - visible channels, in
        // number order, each with its programmes across the loaded window.
        this.rows = [];              // guide rows as channel objects (see fromGuideRow)
        this.programmes = [];        // every loaded programme (flat), for "is anything loaded"
        this.loaded = false;
        this.window = null;          // { start, end } in ms that this.rows covers
        this.categories = [];
        this.byChannel = new Map();  // "sourceId:id" -> programmes
        this.byTvgId = new Map();    // tvgId -> programmes
        this.byName = new Map();     // lower-case channel name -> programmes
        this.jump = null;            // the start (ms) of the day button chosen; null is Now
        this.pixelsPerMinute = 6.67; // set from the window's width by each render (layout)
        this.favorites = new Set(); // Set<"sourceId:identity"> (see favKey)
        this.selectedGroup = EpgGuide.FAVOURITES; // Default to Favorites

        // Virtual scrolling properties
        this.filteredChannels = [];
        this.rowHeight = 78; // each channel's row with the space under it, in pixels (layout)
        this.bufferRows = 5; // Extra rows to render above/below viewport
        this.startTime = null;
        this.endTime = null;
        this.epgContainer = null;
        this.epgSpacer = null;
        this.scrollContainer = null;
        this.visibleRows = new Map(); // Map<index, rowElement>
        this.schedules = [];         // recordings scheduled or running (GET /api/recordings/scheduled)
        this.cancelled = new Set();  // those whose cancel waits for its Undo: not listed meanwhile
        this._lastVisibleStart = -1;
        this._lastVisibleEnd = -1;

        this.init();
    }

    /** A logo from a library row is our own /api/logo/ path (unauthenticated), or none. */
    logoUrl(url) {
        return url ? url : '/img/placeholder.png';
    }

    /** What makes two listings the same channel: its identity, else its id. */
    favKey(channel) {
        return `${channel.sourceId}:${channel.stableId || channel.id}`;
    }

    init() {
        this.initBand();

        // A hidden tab stops the now-line's timer; coming back moves the line at once
        document.addEventListener?.('visibilitychange', () => this.syncNowIndicatorTimer());
        window.addEventListener?.('resize', UI.debounce(() => this.onResize(), 150));

        const grid = this.container;
        if (!grid?.addEventListener) return;
        grid.addEventListener('click', (e) => this.onGridClick(e));
        grid.addEventListener('contextmenu', (e) => {
            if (this.openMenuFor(e.target)) e.preventDefault();
        });
        this.initHold(grid);
        this.initDrag(grid);
    }

    /** A new width: the grid is drawn again for it, at the time and the channels it was showing. */
    onResize() {
        if (!this.loaded || window.app?.currentPage !== 'guide') return;
        const was = this._layout, is = this.layout();
        if (was && was.list === is.list && was.rowHeight === is.rowHeight && was.pixelsPerMinute === is.pixelsPerMinute) return;
        if (this.dropDay()) { this.goTo(null); return; }
        this.render({ keepScroll: true });
    }

    isList() {
        return !!window.matchMedia?.(EpgGuide.PHONE)?.matches;
    }

    /** The phone's list has no days: one chosen before the phone was turned upright is let go. True when there was one. */
    dropDay() {
        if (!this.jump || !this.isList()) return false;
        this.jump = null;
        return true;
    }

    /**
     * What fits this window: `list` under 768 px (the iPhone upright), else the grid: 3 hours across, 2 in a window under
     * 480 px high (a phone on its side), never so narrow that a half hour is unreadable.
     */
    layout() {
        if (this.isList()) return { list: true, rowHeight: 96, column: 0, pixelsPerMinute: this.pixelsPerMinute };
        const low = !!window.matchMedia?.('(max-height: 480px)')?.matches;
        const column = low ? 88 : 140; // the logo tile and the space after it
        const width = (this.container?.clientWidth || 1400) - column;
        return { list: false, rowHeight: low ? 52 : 78, column, pixelsPerMinute: Math.max(4, Math.round(width / (low ? 120 : 186) * 100) / 100) };
    }

    /** What a click or a key on `target` is about: a programme, a channel's logo, or nothing. */
    targetOf(target) {
        const row = target?.closest?.('.epg-channel-row');
        if (!row) return null;
        const cell = target.closest('.epg-program');
        if (cell) return { row, cell };
        return target.closest('.epg-channel-info') ? { row, tile: true } : null;
    }

    onGridClick(e) {
        if (this._ignoreClick) { this._ignoreClick = false; return; } // the end of a drag or a hold
        const at = this.targetOf(e.target);
        if (!at) return;
        const { row, cell } = at;
        if (e.target.closest('.epg-more')) { this.openMenuFor(e.target); return; }
        if (!cell) { this.showChannelDay(this.rowChannel(row)); return; }
        const d = cell.dataset, now = Date.now();
        // A channel with no listings can still be watched.
        if (!d.start || (Date.parse(d.start) <= now && Date.parse(d.stop) > now)) {
            return this.playChannel(row.dataset.channelName, row.dataset.channelId, row.dataset.sourceId, row.dataset.stableId);
        }
        return this.showProgramDetails(d);
    }

    /** ⋯, a right-click, the menu key or a hold: the programme's window, or the channel's menu. False when neither is there. */
    openMenuFor(target) {
        const at = this.targetOf(target);
        if (!at) return false;
        if (at.cell?.dataset.start) this.showProgramDetails(at.cell.dataset);
        else this.showChannelMenu(this.rowChannel(at.row), at.row.querySelector('.epg-channel-info'));
        return true;
    }

    rowChannel(row) {
        return this.findRow(row.dataset.sourceId, row.dataset.channelId) || this.filteredChannels[Number(row.dataset.index)];
    }

    /** A finger held still for half a second is the right-click (Safari on a phone sends none of its own). */
    initHold(grid) {
        let timer = null, from = null;
        const stop = () => { clearTimeout(timer); timer = null; };
        grid.addEventListener('pointerdown', (e) => {
            stop();
            this._ignoreClick = false;
            if (e.pointerType !== 'touch') return;
            from = { x: e.clientX, y: e.clientY };
            timer = setTimeout(() => { timer = null; this._ignoreClick = this.openMenuFor(e.target); }, 500);
        });
        grid.addEventListener('pointermove', (e) => { if (timer && Math.hypot(e.clientX - from.x, e.clientY - from.y) > 10) stop(); });
        for (const type of ['pointerup', 'pointercancel', 'contextmenu']) grid.addEventListener(type, stop);
    }

    /** The mouse drags the grid through time and channels, as a finger does by itself. Under 6 px it is a click. */
    initDrag(grid) {
        let from = null;
        const end = () => {
            if (from?.on) {
                this._ignoreClick = true;
                setTimeout(() => { this._ignoreClick = false; }, 0); // the click, if one comes, comes first
                grid.classList.remove('is-dragging');
            }
            from = null;
        };
        grid.addEventListener('pointerdown', (e) => {
            const pane = this.scrollContainer;
            if (e.pointerType !== 'mouse' || e.button !== 0 || !pane || !e.target.closest?.('.epg-scroll-container')) return;
            // a press on the scroll bar is the browser's
            const box = pane.getBoundingClientRect();
            if (e.clientX - box.left >= pane.clientWidth || e.clientY - box.top >= pane.clientHeight) return;
            from = { x: e.clientX, y: e.clientY, left: pane.scrollLeft, top: pane.scrollTop, id: e.pointerId, on: false };
        });
        grid.addEventListener('pointermove', (e) => {
            const pane = this.scrollContainer;
            if (!from || !pane) return;
            if (!(e.buttons & 1)) { end(); return; } // let go outside the window
            const x = e.clientX - from.x, y = e.clientY - from.y;
            if (!from.on) {
                if (Math.hypot(x, y) < 6) return;
                from.on = true;
                try { grid.setPointerCapture(from.id); } catch { /* it still drags while over the grid */ }
                grid.classList.add('is-dragging');
            }
            pane.scrollLeft = from.left - x;
            pane.scrollTop = from.top - y;
        });
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) grid.addEventListener(type, end);
    }

    /** A day button: `start` in ms, or null for Now. */
    async goTo(jump) {
        let failed = false;
        this.jump = jump;
        this.drawBand();
        // The guide is fetched for the window it shows: moving it fetches again.
        const { start } = this.renderWindow();
        // W1 (0238): every move is the newest intent, also one back to the window already
        // loaded: a load still running for the window just left must not publish over it.
        if (this._guideLoad && this._guideLoad.start !== start) this.supersedeGuideLoad();
        if (!this.window || this.window.start !== start) {
            this.container?.setAttribute?.('aria-busy', 'true');
            try {
                // A newer move (or a refresh for another window) superseded this one:
                // the newer request draws, this one must not.
                if (!(await this.fetchEpgData())) return;
            } catch (err) {
                console.error('Error loading EPG:', err);
                if (this.jump === jump) { // back to the day on screen, which is not always the one pressed before
                    failed = true;
                    // #564: the phone's list has no days, so the one chosen before must not be left on screen as Now
                    if (this.isList()) { this.jump = null; this.drawBand(); this.showLoadError(err); return; }
                    this.jump = this._drawnJump ?? null;
                    this.drawBand();
                    UI.toast('That day could not be loaded. Try again.', { kind: 'error' });
                }
                return;
            } finally {
                if (failed || this.jump === jump) this.container?.removeAttribute?.('aria-busy');
            }
        }
        this.container?.removeAttribute?.('aria-busy'); // of a day left before it came
        this.render({ keepRows: true });
    }

    /** The 24 h the grid shows: from the chosen day's button, or from the hour that was on 20 minutes ago (Now). */
    renderWindow() {
        // Midnight or the evening came while the page was open: a day that has begun is Now.
        this.dropDay();
        if (this.jump && this.jump <= Date.now()) this.jump = null;
        const start = new Date(this.jump || Date.now() - EpgGuide.BEFORE_NOW_MS);
        start.setMinutes(0, 0, 0);
        return { start: start.getTime(), end: start.getTime() + 24 * 60 * 60 * 1000 };
    }

    /**
     * Keep the loaded guide current while somebody is looking at it (review F7). Every five
     * minutes, only when the browser tab is visible and the page on screen shows guide data
     * (Guide, or the player's now/next): ask /api/library/guide/version first, and download the
     * guide again only when that changed or the hour (the window) moved. Elsewhere nothing
     * runs; coming back to the tab catches up at once if a check is due, and opening the page always asks.
     */
    startBackgroundRefresh() {
        if (this._backgroundRefreshTimer) return;
        this._backgroundRefreshTimer = setInterval(() => this.refreshTick(), EpgGuide.REFRESH_MS);
        this._onVisibility = () => { if (document.visibilityState === 'visible') this.refreshTick(); };
        document.addEventListener?.('visibilitychange', this._onVisibility);
    }

    /** Whether guide data is on screen now (a hidden tab or another page needs none). */
    guideOnScreen() {
        if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return false;
        const page = window.app?.currentPage;
        return page === 'guide' || page === 'live';
    }

    /**
     * One refresh check, if one is due and the guide is on screen. Resolves true when new data was drawn.
     * `arriving`: the page was just opened. Always due: a provider may have been disabled or a channel hidden a moment ago.
     */
    async refreshTick({ now = Date.now(), arriving = false } = {}) {
        if (!this.loaded || !this.guideOnScreen()) return false;
        // #564: a favourite changed on another device shows when the Guide is opened, not only after a reload.
        if (arriving) this.refreshFavourites();
        if (!arriving && this._lastCheck && now - this._lastCheck < EpgGuide.REFRESH_MS - 1000) return false;
        // #62: the record marks follow the recordings (only the Guide draws them, and asks for them itself when opened).
        if (!arriving && window.app?.currentPage === 'guide') this.loadSchedules().then((ok) => { if (ok) this.syncRecordingMarks(); });
        try {
            const changed = await this.refreshIfChanged();
            if (!changed) return false;
            if (window.app?.channelList) {
                window.app.channelList.clearProgramInfoCache();
                window.app.channelList.updateVisibleEpgInfo?.();
            }
            if (window.app?.currentPage === 'guide') this.render({ keepScroll: true });
            return true;
        } catch (err) {
            console.error('[EPG] Display refresh failed:', err);
            // This check may have overtaken a move to other hours, which then drew nothing: show the hours asked for.
            if (window.app?.currentPage === 'guide' && this.startTime && this.startTime.getTime() !== this.renderWindow().start) this.render({ keepScroll: true });
            return false;
        }
    }

    /**
     * Reload the guide when the server's guide version or the window changed (or `force`).
     * Resolves true when this call published new data.
     */
    async refreshIfChanged({ force = false } = {}) {
        this._lastCheck = Date.now();
        let version = null;
        try { version = (await API.library.guideVersion())?.version || null; } catch { /* reload as before */ }
        const { start } = this.renderWindow();
        if (!force && version && version === this.loadedVersion && this.window && this.window.start === start) return false;
        const published = await this.fetchEpgData({ version });
        if (published) {
            this.loadedVersion = version;
        }
        return published;
    }

    /**
     * Load EPG data and draw the grid
     */
    async loadEpg() {
        try {
            UI.setState(this.container, 'loading', 'Loading the TV Guide…');
            const published = await this.refreshIfChanged({ force: true });
            await this.loadSchedules();
            if (published || this.loaded) this.render();
            else this.drawWhenLoaded(); // overtaken by a newer load, which may be the player's: that one never draws

            // The channel list's "now" line can use the loaded window from here on
            if (window.app?.channelList) {
                window.app.channelList.clearProgramInfoCache();
                window.app.channelList.updateVisibleEpgInfo?.();
            }

            // Keep the data fresh while the app is open
            this.startBackgroundRefresh();
        } catch (err) {
            this.showLoadError(err);
        }
    }

    showLoadError(err) {
        console.error('Error loading EPG:', err);
        UI.setState(this.container, 'error', 'The TV Guide could not be loaded.', { run: () => this.loadEpg() });
    }

    /** "Loading" is on screen and another load took over: draw what it brings, or say that it failed. */
    async drawWhenLoaded() {
        try {
            while (!this.loaded && this._guideLoad) await this._guideLoad.promise;
            if (!this.loaded) throw new Error('the load that took over brought nothing');
            this.render();
        } catch (err) {
            this.showLoadError(err);
        }
    }

    /**
     * The data without the grid (the player's now/next): loaded once, then kept current by the
     * background refresh while a page that shows it is on screen.
     */
    async ensureLoaded() {
        if (!this.loaded) await this.refreshIfChanged({ force: true });
        this.startBackgroundRefresh();
    }

    /** A programme as the grid and its callers use it (ISO times, like the old feed). */
    toProgramme(p) {
        return {
            title: p.title,
            description: p.description || '',
            start: new Date(p.startTime).toISOString(),
            stop: new Date(p.endTime).toISOString(),
            startMs: p.startTime,
            stopMs: p.endTime,
            // where the guide says them: the player's card
            ...(p.episode ? { episode: p.episode } : {}),
            ...(p.subtitle ? { subtitle: p.subtitle } : {})
        };
    }

    /** A guide row as the channel object the web app passes around (bare library id). */
    fromGuideRow(row, categoryNames) {
        return {
            id: row.id,
            sourceId: row.sourceId,
            stableId: row.stableId || null,
            number: row.number ?? null,
            name: row.name,
            tvgId: row.tvgId || null,
            tvgLogo: row.logo || null,
            groupTitle: categoryNames.get(`${row.sourceId}:${row.category}`) || row.category || 'Uncategorized',
            category: `${row.sourceId}:${row.category}`,
            programmes: (row.programmes || []).map(p => this.toProgramme(p))
        };
    }

    /**
     * Fetch the guide for the window on screen: every visible channel, 500 rows a
     * request, following the cursor. Also the category names and favourites.
     *
     * One load per window: a second call for the window already being fetched shares that
     * request, and only the latest window's answer is published. Clicking Later twice, or a
     * five-minute refresh overlapping a move, used to let the slower, older response replace
     * the newer window. Resolves true when this call's data is what the guide now holds,
     * false when a newer load superseded it. A failure throws and keeps the previous data.
     *
     * `version`: the guide version just read, if one was. A load that began under another version may hold what was there
     * before (a provider disabled meanwhile), so it is superseded, never shared and taken for the new version.
     */
    fetchEpgData({ version = null } = {}) {
        const { start, end } = this.renderWindow();
        const running = this._guideLoad;
        if (running && running.start === start && (!version || running.version === version)) return running.promise;
        const generation = (this._guideGeneration || 0) + 1;
        this._guideGeneration = generation;
        const promise = this.loadGuideWindow(start, end, generation)
            .catch((err) => { if (generation !== this._guideGeneration) return false; throw err; }) // nobody waits for it now
            .finally(() => { if (this._guideLoad?.promise === promise) this._guideLoad = null; });
        this._guideLoad = { start, promise, version: version || this.loadedVersion || null };
        return promise;
    }

    /** W1: the load in flight is no longer wanted (its answer is dropped, its paging stops). */
    supersedeGuideLoad() {
        this._guideGeneration = (this._guideGeneration || 0) + 1;
        this._guideLoad = null;
    }

    async loadGuideWindow(start, end, generation) {
        const asked = this.favStore()?.beginFetch() ?? null;
        const [categories, favourites] = await Promise.all([
            API.library.categories(),
            API.library.favourites()
        ]);

        const rows = [];
        let cursor = null;
        for (let page = 0; page < 100; page++) { // 50,000 channels is far beyond any lineup
            const result = await API.library.guide({ start, end, limit: 500, cursor });
            rows.push(...(result.channels || []));
            cursor = result.nextCursor;
            if (!cursor) break;
            if (generation !== this._guideGeneration) return false; // stop paging a superseded window
        }
        if (generation !== this._guideGeneration) return false;

        this.categories = categories || [];
        const categoryNames = new Map(this.categories.map(c => [`${c.sourceId}:${c.id}`, c.name]));
        this.rows = rows.map(r => this.fromGuideRow(r, categoryNames));
        this.window = { start, end };

        // Indexes for the channel list and the player's now/next
        this.byChannel = new Map();
        this.byIdentity = new Map(); // Codex r8 fix: source + stableId -> EVERY row of that channel (it may be cross-listed)
        this.byTvgId = new Map();
        this.byName = new Map();
        this.programmes = [];
        for (const ch of this.rows) {
            this.byChannel.set(`${ch.sourceId}:${ch.id}`, ch.programmes);
            if (ch.stableId) {
                const key = `${ch.sourceId}:${ch.stableId}`;
                if (!this.byIdentity.has(key)) this.byIdentity.set(key, []);
                this.byIdentity.get(key).push(ch);
            }
            if (ch.tvgId && ch.programmes.length && !this.byTvgId.has(ch.tvgId)) this.byTvgId.set(ch.tvgId, ch.programmes);
            const name = String(ch.name || '').toLowerCase();
            if (name && ch.programmes.length && !this.byName.has(name)) this.byName.set(name, ch.programmes);
            this.programmes.push(...ch.programmes);
        }

        const store = this.favStore();
        if (store) {
            // Codex r6: the shared store, reconciled with writes made since this was asked for (asOf)
            store.applySnapshot(favourites || [], asked); // Codex r7: dropped if a newer answer is already in
            this.favorites = store.keys();
        } else {
            this.favorites = new Set((favourites || []).map(f => this.favKey(f)));
        }
        this.loaded = true;
        return true;
    }

    /** The programmes loaded for a channel: its own row, else one with the same tvg-id or name. */
    getProgrammesFor(channel) {
        if (!channel) return [];
        // Codex r8 fix: a channel with an identity takes guide data ONLY from rows with that identity (source + stableId):
        // never by position (recycled by reorders), tvg-id or name. Of its rows (a channel can be cross-listed): any with
        // its tvg-id (two listings may have swapped positions), else the one at its position, else the populated ones if they share one tvg-id; rows with different
        // tvg-ids are ambiguous, and with none populated there is nothing
        // (the caller falls back to the channel's own now).
        if (channel.stableId) {
            const rows = (this.byIdentity && this.byIdentity.get(`${channel.sourceId}:${channel.stableId}`)) || [];
            const filled = rows.filter(r => r.programmes && r.programmes.length);
            // rows with the channel's tvg-id share its schedule (the guide supplies programmes by tvg-id): any of them
            const byTvg = channel.tvgId ? filled.find(r => r.tvgId === channel.tvgId) : null;
            if (byTvg) return byTvg.programmes;
            // that listing is there, with nothing in it: the channel's own `now` says what is on (the caller reads it), and
            // no other row is taken by position (below: the stream's only populated one, wherever it is listed)
            const own = Boolean(channel.tvgId) && rows.some(r => r.tvgId === channel.tvgId), n = channel.now;
            if (own && n && n.title && n.startTime <= Date.now() && n.endTime > Date.now()) return [];
            const exact = !own && filled.find(r => String(r.id) === String(channel.id));
            if (exact) return exact.programmes;
            // a single populated row is its schedule
            if (filled.length === 1) return filled[0].programmes;
            // several populated rows sharing one tvg-id are one schedule, but only for a channel with no tvg-id of its
            // own: rows whose tvg-id differs from the channel's (an older EPG mapping) are never used for it
            if (!channel.tvgId && filled.length && filled.every(r => r.tvgId === filled[0].tvgId)) return filled[0].programmes;
            return [];
        }
        return this.byChannel.get(`${channel.sourceId}:${channel.id}`)
            || (channel.tvgId && this.byTvgId.get(channel.tvgId))
            || this.byName.get(String(channel.name || '').toLowerCase())
            || [];
    }

    /** What is on a channel now, from the loaded window, or null. */
    getCurrentProgramFor(channel) {
        const now = Date.now();
        return this.getProgrammesFor(channel).find(p => p.startMs <= now && p.stopMs > now) || null;
    }

    /** The guide id of the listing getProgrammesFor(channel) reads, or null. */
    guideIdFor(channel) {
        const from = this.getProgrammesFor(channel);
        const row = from.length ? (this.rows || []).find(r => r.programmes === from) : null;
        return row ? row.tvgId || null : null;
    }

    /** The programme as the menu takes it (the strings a guide cell carries as data-*). */
    programmeData(channel, prog) {
        const canRecord = !!(channel && channel.sourceId && channel.id);
        return {
            title: prog.title || '', description: prog.description || '', start: prog.start, stop: prog.stop,
            recordable: String(canRecord && prog.stopMs > Date.now()),
            ...(canRecord ? { sourceId: String(channel.sourceId), channelId: String(channel.id), stableId: channel.stableId || '', guideId: channel.tvgId || '', channelName: channel.name || '', channelLogo: channel.tvgLogo || '' } : {})
        };
    }

    /** The channels of the chosen category. Favourites are every favourite; the others leave out the categories this account hides (C-AB). */
    updateFilteredChannels() {
        if (this.selectedGroup === EpgGuide.FAVOURITES) {
            // One row per channel, even when it is listed in more than one category.
            const seen = new Set();
            this.filteredChannels = this.rows.filter(ch => {
                const key = this.favKey(ch);
                if (!this.favorites.has(key) || seen.has(key)) return false;
                seen.add(key);
                return true;
            });
            return;
        }
        const hidden = new Set(this.categories.filter(c => c.hidden).map(c => `${c.sourceId}:${c.id}`));
        this.filteredChannels = this.rows.filter(ch => !hidden.has(ch.category)
            && (!this.selectedGroup || (ch.groupTitle || 'Uncategorized') === this.selectedGroup));
    }

    /**
     * Draw the grid. `keepScroll`: new data (or a new window size) under somebody who is looking at it, so it stays at the
     * channels and the time they scrolled to. `keepRows`: at the channels only, for another day or on coming back.
     */
    render({ keepScroll = false, keepRows = keepScroll } = {}) {
        const pane = keepRows ? this.scrollContainer : null, old = this._layout;
        this.syncClip();
        const at = pane && old ? {
            row: this._rowsTop / old.rowHeight, group: this._drawnGroup, following: this.followsNow(),
            time: !keepScroll || old.list || !this.startTime ? null : this.startTime.getTime() + pane.scrollLeft / old.pixelsPerMinute * 60000
        } : null;
        // W2 (0239): the markup is rebuilt; keyboard focus goes back to the same channel or
        // programme (by identity, not by node), or the nearest row if that one has gone.
        const focus = this.focusIdentity();
        this.scrollContainer = this.epgContainer = this.epgSpacer = null;
        this.visibleRows.clear();

        this.settleGroup();
        this.drawBand();
        if (!this.rows.length) {
            UI.setState(this.container, 'empty', { title: 'No channels to show',
                // #564: a viewer has neither of those settings
                detail: window.app?.currentUser?.role === 'viewer' ? 'An administrator of this PigTV chooses the channels.'
                    : 'Choose what to show under Settings → Channels → Manage content, or add a provider in Settings.' });
            return;
        }
        this.updateFilteredChannels();
        if (!this.filteredChannels.length) {
            UI.setState(this.container, 'empty', { title: 'No channels to show', detail: 'Every category is switched off.' },
                { label: 'Edit categories', run: () => this.editCategories() });
            return;
        }

        this._drawnGroup = this.selectedGroup;
        const layout = this._layout = this.layout();
        this.rowHeight = layout.rowHeight;
        this.pixelsPerMinute = layout.pixelsPerMinute;
        const win = this.renderWindow();
        this._drawnJump = this.jump;
        this.startTime = new Date(win.start);
        this.endTime = new Date(win.end); // Show 24 hours of programming
        this.container.classList?.toggle('is-list', layout.list);
        const width = layout.column + (win.end - win.start) / 60000 * layout.pixelsPerMinute;
        // The time header is INSIDE the scroll container, so it moves with the grid
        this.container.innerHTML = `
      <div class="epg-scroll-container">
        <div class="epg-canvas"${layout.list ? '' : ` style="width: ${Math.round(width)}px;"`}>
          ${layout.list ? '' : `<div class="epg-time-header"><div class="epg-times"><div class="epg-slots">${this.timesHtml(win)}</div></div></div>`}
          <div class="epg-spacer" style="height: ${this.filteredChannels.length * this.rowHeight}px;">
            <div class="epg-channel-rows"></div>
            ${layout.list ? '' : '<div class="epg-now-layer" aria-hidden="true"></div>'}
          </div>
        </div>
      </div>`;

        this.scrollContainer = this.container.querySelector('.epg-scroll-container');
        this.epgSpacer = this.container.querySelector('.epg-spacer');
        this.epgContainer = this.container.querySelector('.epg-channel-rows');

        const sameRows = at && at.group === this.selectedGroup;
        if (sameRows) this.scrollContainer.scrollTop = Math.round(at.row * this.rowHeight);
        if (!layout.list) {
            if (at && at.time !== null && !at.following) this.scrollContainer.scrollLeft = Math.max(0, Math.round((at.time - win.start) / 60000 * this.pixelsPerMinute));
            else this.scrollToNow();
        }

        this._lastVisibleStart = -1;
        this._lastVisibleEnd = -1;
        // The tiles and the times stay put while the programmes slide under them: --x and --y say where to cut them off
        // (the page's own background shows between the tiles, so nothing can cover them).
        const drawRows = UI.debounce(() => this.updateVisibleRows(), 16); // ~60fps
        this.scrollContainer.addEventListener('scroll', () => { this.syncClip(); drawRows(); }, { passive: true });

        // Initial render of visible rows
        this.syncClip();
        this.updateVisibleRows();
        this.restoreFocus(focus);

        // Add now indicator; the minute timer that moves it runs only while the Guide is shown
        this.updateNowIndicator();
        this.syncNowIndicatorTimer();
    }

    syncClip() {
        const pane = this.scrollContainer;
        if (!pane) return;
        if (pane.clientHeight !== 0) this._rowsTop = pane.scrollTop; // the pane forgets it while another page is shown
        if (!pane.style?.setProperty) return;
        pane.style.setProperty('--x', `${pane.scrollLeft}px`);
        pane.style.setProperty('--y', `${pane.scrollTop}px`);
    }

    /** Now is drawn 20 minutes in from the left. A day's button starts at its hour. */
    scrollToNow() {
        const left = this.jump ? 0 : Math.round((Date.now() - EpgGuide.BEFORE_NOW_MS - this.startTime.getTime()) / 60000 * this.pixelsPerMinute);
        this.scrollContainer.scrollLeft = left;
        this._nowLeft = this.scrollContainer.scrollLeft;
    }

    /** Whether the grid is where scrollToNow left it: nobody has moved it through time since. */
    followsNow() {
        return !this.jump && !!this.scrollContainer && Math.abs(this.scrollContainer.scrollLeft - (this._nowLeft ?? -99)) < 2;
    }

    /** The Guide is now the page shown (true) or no longer is (false). */
    setNowIndicatorActive(active) {
        this._nowIndicatorWanted = !!active;
        this.syncNowIndicatorTimer();
    }

    /**
     * Keep the now-line's minute timer running only while the Guide page is shown and the tab is visible.
     * Starting it (again) moves the line at once. A redraw never adds a second timer.
     */
    syncNowIndicatorTimer() {
        const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
        const run = !!this._nowIndicatorWanted && !hidden;
        if (run && !this._nowIndicatorInterval) {
            this._nowIndicatorInterval = setInterval(() => this.updateNowIndicator(), 60000);
            this.updateNowIndicator();
        } else if (!run && this._nowIndicatorInterval) {
            clearInterval(this._nowIndicatorInterval);
            this._nowIndicatorInterval = null;
        }
    }

    /** W2: what has keyboard focus in the grid, by identity: it survives a redraw. Null when none. */
    focusIdentity(el = typeof document !== 'undefined' ? document.activeElement : null) {
        if (!el || !this.container || !this.container.contains(el)) return null;
        const row = el.closest('.epg-channel-row');
        if (!row) return null;
        const prog = el.closest('.epg-program');
        return {
            sourceId: row.dataset.sourceId, channelId: row.dataset.channelId, index: Number(row.dataset.index) || 0,
            part: prog ? 'programme' : 'channel',
            start: prog ? prog.dataset.start || null : null, title: prog ? prog.dataset.title || null : null
        };
    }

    /** W2: focus what `id` named, scrolling its row into the rendered range; the row at its old place if it has gone. */
    restoreFocus(id) {
        if (!id || !this.filteredChannels || this.filteredChannels.length === 0) return;
        let index = this.filteredChannels.findIndex(ch => String(ch.sourceId) === id.sourceId && String(ch.id) === id.channelId);
        const same = index >= 0;
        if (!same) index = Math.min(Math.max(id.index, 0), this.filteredChannels.length - 1);
        if (!this.visibleRows.has(index) && this.scrollContainer) {
            this.scrollContainer.scrollTop = Math.max(0, (index - 1) * this.rowHeight);
            this.updateVisibleRows();
        }
        const row = this.visibleRows.get(index);
        if (!row) return;
        let target = null;
        if (same && id.part === 'programme' && id.start) {
            const at = Date.parse(id.start);
            const progs = [...row.querySelectorAll('.epg-program[data-start]')];
            // The same airing; else the same title near it (a corrected time); else whatever is on then.
            target = progs.find(p => p.dataset.start === id.start)
                || progs.find(p => p.dataset.title === id.title && Math.abs(Date.parse(p.dataset.start) - at) < 3 * 3600000)
                || progs.find(p => Date.parse(p.dataset.start) <= at && at < Date.parse(p.dataset.stop)) || null;
        }
        target = target || row.querySelector('.epg-channel-info');
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }

    /**
     * Update visible rows based on scroll position (Virtual Scrolling)
     */
    updateVisibleRows() {
        if (!this.scrollContainer || !this.epgContainer) return;

        const scrollTop = this.scrollContainer.scrollTop;
        const viewportHeight = this.scrollContainer.clientHeight;

        // Calculate visible range
        const startIndex = Math.max(0, Math.floor(scrollTop / this.rowHeight) - this.bufferRows);
        const endIndex = Math.min(
            this.filteredChannels.length - 1,
            Math.ceil((scrollTop + viewportHeight) / this.rowHeight) + this.bufferRows
        );

        // Skip if nothing changed
        if (startIndex === this._lastVisibleStart && endIndex === this._lastVisibleEnd) {
            return;
        }

        this._lastVisibleStart = startIndex;
        this._lastVisibleEnd = endIndex;

        // Determine which rows to add and remove
        const newVisibleSet = new Set();
        for (let i = startIndex; i <= endIndex; i++) {
            newVisibleSet.add(i);
        }

        // Remove rows that are no longer visible
        for (const [index, row] of this.visibleRows) {
            if (!newVisibleSet.has(index)) {
                row.remove();
                this.visibleRows.delete(index);
            }
        }

        // Add new visible rows
        for (let i = startIndex; i <= endIndex; i++) {
            if (!this.visibleRows.has(i) && i < this.filteredChannels.length) {
                const row = this.createChannelRow(i);
                this.visibleRows.set(i, row);
                this.epgContainer.appendChild(row);
            }
        }
    }

    /**
     * Create a channel row element for virtual scrolling
     */
    createChannelRow(index) {
        const channel = this.filteredChannels[index];
        const row = document.createElement('div');
        row.className = `epg-channel-row${this.favorites.has(this.favKey(channel)) ? ' is-favourite' : ''}`;
        row.dataset.channelId = channel.id;
        row.dataset.sourceId = channel.sourceId;
        row.dataset.stableId = channel.stableId || '';
        row.dataset.favKey = this.favKey(channel);
        row.dataset.channelName = channel.name || '';
        row.dataset.index = index;
        // Position absolutely for virtual scrolling
        row.style.top = `${index * this.rowHeight}px`;

        const name = UI.escape(channel.name), logo = channel.tvgLogo;
        // A channel with no logo, or whose logo does not load, shows its name on the tile
        const tile = `
          <div class="epg-channel-info${logo ? '' : ' no-logo'}" role="button" tabindex="0" data-key-activate aria-haspopup="dialog" title="${name}"
               aria-label="${name}: programmes">
            ${logo ? `<img class="epg-channel-logo" src="${UI.escape(this.logoUrl(logo))}" alt="" draggable="false" onerror="this.parentNode.classList.add('no-logo');this.remove()">` : ''}
            <span class="epg-channel-name">${name}</span>
          </div>`;
        const programmes = (channel.programmes || [])
            .filter(p => p.startMs < this.endTime.getTime() && p.stopMs > this.startTime.getTime());
        row.innerHTML = tile + (this._layout?.list ? this.nowNextHtml(channel, programmes)
            : `<div class="epg-programs">${this.renderProgrammes(programmes, this.startTime, this.endTime, channel)}</div>`);
        return row;
    }

    /** The star and tint of this channel's rows, whichever listing each is. */
    setFavoriteButtons(key, isFavorite) {
        const safe = String(key).replace(/"/g, '\\"');
        this.container.querySelectorAll(`.epg-channel-row[data-fav-key="${safe}"]`).forEach(row => row.classList.toggle('is-favourite', isFavorite));
    }

    findRow(sourceId, channelId) {
        return (this.rows || []).find(r => String(r.id) === String(channelId) && String(r.sourceId) === String(sourceId)) || null;
    }

    /**
     * Toggle favorite (bare id; stored and matched on the channel's identity). Codex r6: through the shared favourites,
     * the one write path with the player's Favourite.
     */
    async toggleFavorite(sourceId, channelId) {
        const store = this.favStore();
        if (!store) return false;
        const channel = this.findRow(sourceId, channelId) || window.app?.channelList?.findChannel?.(sourceId, channelId) || { sourceId, id: channelId };
        let ok = true;
        try {
            await store.toggle(channel);
        } catch (err) {
            console.error('Error toggling favorite in EPG:', err);
            ok = false;
        }
        // Re-render if viewing Favorites group (so new favorites appear immediately)
        if (this.selectedGroup === EpgGuide.FAVOURITES) this.render({ keepScroll: true });
        return ok;
    }

    /** Codex r6: the shared favourites (favouriteStore.js), followed here for the stars. */
    favStore() {
        if (typeof FavouriteStore === 'undefined') return null;
        const store = FavouriteStore.shared();
        if (this._favStore !== store) {
            this._favStore = store;
            store.subscribe((e) => this.onFavourite(e));
            store.addDirectory(() => this.rows || []);
        }
        return store;
    }

    async refreshFavourites() {
        const store = this.favStore();
        if (!store) return;
        const asked = store.beginFetch(), before = [...this.favorites].sort().join();
        try {
            if (!store.applySnapshot(await API.library.favourites() || [], asked)) return;
        } catch { return; /* what is shown stays */ }
        if (this.selectedGroup === EpgGuide.FAVOURITES && window.app?.currentPage === 'guide' && [...this.favorites].sort().join() !== before) this.render({ keepScroll: true });
    }

    /** A change in the shared favourites: the stars follow (the Favorites group is drawn from the set when shown). */
    onFavourite(e) {
        if (e.snapshot) { this.favorites = this._favStore.keys(); return; }
        if (e.on) this.favorites.add(e.key);
        else this.favorites.delete(e.key);
        if (this.container) this.setFavoriteButtons(e.key, e.on);
    }

    /** The half hours along the top. */
    timesHtml({ start, end }) {
        let html = '';
        for (let t = start; t < end; t += 30 * 60000) {
            html += `<span class="epg-time-slot pig-amount" data-time="${t}" style="left: ${Math.round((t - start) / 60000 * this.pixelsPerMinute)}px;">${UI.clock(t)}</span>`;
        }
        return html;
    }

    /** What names a programme's channel for its window and its record mark; nothing for a channel that cannot be played. */
    channelAttrs(channel) {
        if (!(channel && channel.sourceId && channel.id)) return '';
        return `data-source-id="${UI.escape(channel.sourceId)}" data-channel-id="${UI.escape(channel.id)}" data-stable-id="${UI.escape(channel.stableId || '')}" data-guide-id="${UI.escape(channel.tvgId || '')}" data-channel-name="${UI.escape(channel.name || '')}" data-channel-logo="${UI.escape(channel.tvgLogo || '')}"`;
    }

    /** The programme as a cell carries it: a grid cell and the phone's row are the same to clicks, marks and focus. */
    cellAttrs(prog, channel, schedule, now) {
        const attrs = this.channelAttrs(channel);
        return `role="button" tabindex="0" data-key-activate
             aria-label="${UI.escape(EpgGuide.cellLabel(prog.title, prog.startMs, prog.stopMs, schedule, now))}"
             data-title="${UI.escape(prog.title || '')}"
             data-description="${UI.escape(prog.description || '')}"
             data-start="${prog.start}"
             data-stop="${prog.stop}"
             data-recordable="${!!attrs && prog.stopMs > now}"
             ${attrs}`;
    }

    /** What a cell is and what a click on it does. */
    static cellLabel(title, startMs, stopMs, schedule, now = Date.now()) {
        const mark = schedule ? `, ${EpgGuide.recordingText(schedule).toLowerCase()}` : '';
        return `${title || 'Unknown'}, ${UI.clock(startMs)}${mark}: ${startMs <= now && stopMs > now ? 'watch' : 'details'}`;
    }

    scheduleOf(prog, channel) {
        return channel && channel.sourceId && channel.id
            ? this.scheduleFor(channel.sourceId, channel.id, prog.startMs, channel.stableId, prog.title, channel.tvgId) : null;
    }

    /**
     * Render programmes for a channel
     */
    renderProgrammes(programmes, startTime, endTime, channel) {
        if (programmes.length === 0) {
            const width = (endTime - startTime) / 60000 * this.pixelsPerMinute;
            return `<div class="epg-program is-empty" role="button" tabindex="0" data-key-activate aria-label="${UI.escape(channel?.name || 'Channel')}, no guide: watch" style="width: ${width}px; --w: ${width}px;"><div class="epg-program-text"><span class="epg-program-title">No guide</span></div></div>`;
        }

        const now = Date.now();
        let html = '';
        let currentPos = startTime.getTime();

        // Where two overlap the first is cut short, so neither is hidden; both begun before the grid's edge, the first has
        // nothing left to show before the second, and goes after it.
        const order = programmes.filter(p => p.stopMs > p.startMs);
        for (let i = 0; i + 1 < order.length; i++) {
            if (order[i].startMs < order[i + 1].startMs && order[i + 1].startMs < currentPos && order[i + 1].stopMs > currentPos) order.splice(i, 2, order[i + 1], order[i]);
        }
        for (const [i, prog] of order.entries()) {
            const progStart = Math.max(prog.startMs, currentPos);
            const next = order.slice(i + 1).find(p => p.startMs > progStart);
            const progEnd = Math.min(prog.stopMs, endTime.getTime(), next ? next.startMs : Infinity);
            if (progEnd <= progStart) continue;

            // Fill gap if needed
            if (progStart > currentPos) {
                const gapWidth = (progStart - currentPos) / 60000 * this.pixelsPerMinute;
                html += `<div class="epg-gap" style="width: ${gapWidth}px;"></div>`;
            }

            const width = (progEnd - progStart) / 60000 * this.pixelsPerMinute;
            const isCurrent = prog.startMs <= now && prog.stopMs > now;
            // D-85 (Q5 C): the part of the programme on now that has gone is shaded darker, up to now within this cell
            const elapsed = isCurrent ? EpgGuide.elapsedPercent(now, progStart, progEnd) : null;
            const schedule = this.scheduleOf(prog, channel);

            html += `
        <div class="epg-program ${isCurrent ? 'current' : ''}" ${this.cellAttrs(prog, channel, schedule, now)}
             style="width: ${width}px; --w: ${width}px;${elapsed !== null ? ` --elapsed: ${elapsed}%;` : ''}"
             data-vis-start="${progStart}" data-vis-end="${progEnd}">
          <div class="epg-program-text">
            <div class="epg-program-title">${EpgGuide.recordingMarkHtml(schedule)}${UI.escape(prog.title || 'Unknown')}</div>
            <div class="epg-program-time pig-amount">${UI.clock(prog.startMs)}</div>
          </div>
          <span class="epg-more" aria-hidden="true">⋯</span>
        </div>
      `;

            currentPos = progEnd;
        }

        return html;
    }

    /** The phone's row: the channel, what is on now with how far it is, and the next programme with its time. */
    nowNextHtml(channel, programmes, now = Date.now()) {
        const on = programmes.find(p => p.startMs <= now && p.stopMs > now);
        const next = programmes.find(p => p.startMs > now);
        const name = `<div class="epg-list-channel">${UI.escape(channel.name)}</div>`;
        const later = next ? `<div class="epg-list-next"><span class="pig-amount">${UI.clock(next.startMs)}</span> ${UI.escape(next.title || 'Unknown')}</div>` : '';
        if (!on) {
            return `<div class="epg-program epg-list-now is-empty" role="button" tabindex="0" data-key-activate aria-label="${UI.escape(channel.name)}: watch">${name}<div class="epg-program-title">No guide</div>${later}</div>`;
        }
        const schedule = this.scheduleOf(on, channel);
        return `<div class="epg-program epg-list-now current" ${this.cellAttrs(on, channel, schedule, now)}
             style="--elapsed: ${EpgGuide.elapsedPercent(now, on.startMs, on.stopMs)}%;">
          ${name}
          <div class="epg-program-title">${EpgGuide.recordingMarkHtml(schedule)}${UI.escape(on.title || 'Unknown')}</div>
          <div class="epg-list-progress"></div>
          ${later}
        </div>`;
    }

    /** How much of a cell's visible span (visStart..visEnd, ms) has gone by `now`, in percent to one decimal. */
    static elapsedPercent(now, visStart, visEnd) {
        return Math.min(100, Math.max(0, Math.round((now - visStart) / Math.max(1, visEnd - visStart) * 1000) / 10));
    }

    /**
     * D-85 (Q5 C): on the minute clock, the cells already on screen follow now: the programme on now is `.current` with
     * its gone part (--elapsed) shaded, and one that has ended (or not begun) is not. No redraw, so it works when the
     * guide version is unchanged.
     */
    syncCurrentCells(now = Date.now()) {
        if (!this.container) return;
        for (const cell of this.container.querySelectorAll('.epg-program[data-start]')) {
            const d = cell.dataset || {};
            const start = Date.parse(d.start), stop = Date.parse(d.stop);
            const on = start <= now && stop > now;
            if (cell.classList.contains('current') !== on) {
                cell.classList.toggle('current', on);
                const row = d.sourceId && d.channelId ? this.scheduleFor(d.sourceId, d.channelId, start, d.stableId, d.title, d.guideId) : null;
                cell.setAttribute('aria-label', EpgGuide.cellLabel(d.title, start, stop, row, now));
            }
            if (on) {
                const vs = Number(d.visStart) || start, ve = Number(d.visEnd) || stop;
                cell.style.setProperty('--elapsed', `${EpgGuide.elapsedPercent(now, vs, ve)}%`);
            } else {
                cell.style.removeProperty('--elapsed');
            }
        }
    }

    /** The minute clock: the cells on now, the rose line and time, and the grid itself while nobody has moved it. */
    updateNowIndicator() {
        this.drawBand?.(); // #564: "Tomorrow" left open past midnight is today
        const now = Date.now();
        if (this._layout?.list) { this.refreshListRows(now); return; }
        this.syncCurrentCells(now);
        const layer = this.container.querySelector('.epg-now-layer'), times = this.container.querySelector('.epg-times');
        if (!layer || !times || !this.startTime) return;
        if (this.followsNow()) this.scrollToNow();
        layer.querySelector('.epg-now-line')?.remove();
        times.querySelector('.epg-now-pill')?.remove();

        const minutes = (now - this.startTime.getTime()) / 60000;
        const shown = minutes >= 0 && minutes <= 1440; // within the 24 h drawn
        // a half hour's label under the pill would show from behind it
        for (const slot of times.querySelectorAll('.epg-time-slot')) {
            const away = (Number(slot.dataset.time) - now) / 60000 * this.pixelsPerMinute;
            slot.classList.toggle('is-under-now', shown && away > -105 && away < 48);
        }
        if (!shown) return;
        const left = `${Math.round(minutes * this.pixelsPerMinute)}px`;
        const line = document.createElement('div'), pill = document.createElement('div');
        line.className = 'epg-now-line';
        pill.className = 'epg-now-pill pig-amount';
        pill.textContent = UI.clock(now);
        line.style.left = pill.style.left = left;
        layer.appendChild(line);
        times.appendChild(pill);
    }

    /** The phone's rows on the minute clock: the progress moves, and a row whose programme has ended is drawn again. */
    refreshListRows(now) {
        const focus = this.focusIdentity();
        let redrawn = false;
        for (const [index, row] of this.visibleRows) {
            const cell = row.querySelector('.epg-program'), start = Date.parse(cell?.dataset.start), stop = Date.parse(cell?.dataset.stop);
            if (start <= now && stop > now) { cell.style.setProperty('--elapsed', `${EpgGuide.elapsedPercent(now, start, stop)}%`); continue; }
            const fresh = this.createChannelRow(index);
            row.replaceWith(fresh);
            this.visibleRows.set(index, fresh);
            redrawn = true;
        }
        if (redrawn) this.restoreFocus(focus);
    }

    /**
     * Play channel from EPG
     */
    async playChannel(channelName, channelId, sourceId, stableId = null) {
        if (!window.app?.channelList) return;

        const cl = window.app.channelList;

        // The player first, so its element is there; it may be closed again while the channels load (openPlayer)
        try { if (!(await window.app.openPlayer(() => cl.loadFor(sourceId, channelId, stableId)))) return; } catch (err) { UI.toast('The channels could not be loaded. Try again.', { kind: 'error' }); return; }

        let channel = cl.findChannel(sourceId, channelId, stableId);
        if (!channel && channelName) {
            const lower = channelName.toLowerCase();
            channel = cl.channels.find(c => (c.name || '').toLowerCase() === lower);
        }

        if (channel) {
            await cl.selectChannel({ channelId: channel.id, sourceId: channel.sourceId, stableId: channel.stableId });
        } else {
            UI.toast('That channel isn’t in your channel list.', { kind: 'error' });
            window.app.leavePlayer();
        }
    }
}

// Export
EpgGuide.REFRESH_MS = 5 * 60 * 1000;
EpgGuide.BEFORE_NOW_MS = 20 * 60 * 1000; // how much of what has gone shows before now
EpgGuide.PHONE = '(max-width: 767px)';
EpgGuide.FAVOURITES = '\u0000favourites'; // not a name a provider's category can have (#564)

window.EpgGuide = EpgGuide;
