/**
 * EPG Guide Component
 * Cable TV-style program guide grid
 */

class EpgGuide {
    constructor() {
        this.container = document.getElementById('epg-grid');
        this.dateDisplay = document.getElementById('guide-date');
        this.prevBtn = document.getElementById('guide-prev');
        this.nextBtn = document.getElementById('guide-next');
        this.groupSelect = document.getElementById('epg-group-select');
        this.searchInput = document.getElementById('epg-search');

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
        this.currentDate = new Date();
        this.timeOffset = 0; // Hours offset from now
        this.pixelsPerMinute = 6.67; // Width scaling (30min = 200px)
        this.favorites = new Set(); // Set<"sourceId:identity"> (see favKey)
        this.selectedGroup = 'Favorites'; // Default to Favorites

        // Virtual scrolling properties
        this.filteredChannels = [];
        this.rowHeight = 60; // Height of each channel row in pixels
        this.bufferRows = 5; // Extra rows to render above/below viewport
        this.startTime = null;
        this.endTime = null;
        this.epgContainer = null;
        this.epgSpacer = null;
        this.scrollContainer = null;
        this.visibleRows = new Map(); // Map<index, rowElement>
        this.schedules = [];         // recordings scheduled or running (GET /api/recordings/scheduled)
        this._scrollHandler = null;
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
        this.prevBtn.addEventListener('click', () => this.navigate(-2));
        this.nextBtn.addEventListener('click', () => this.navigate(2));

        // Group filter change
        this.groupSelect?.addEventListener('change', () => {
            this.selectedGroup = this.groupSelect.value;
            this.render();
        });

        // A hidden tab stops the now-line's timer; coming back moves the line at once
        document.addEventListener?.('visibilitychange', () => this.syncNowIndicatorTimer());

        // Search input
        if (this.searchInput) {
            // #276 (C2): the guide's channels are in memory, so a keystroke filters at once.
            this.searchInput.addEventListener('input', () => { this.render(); this.searchProgrammesSoon(); });
        }
        // #321 (5): a programme found by its title opens the programme menu.
        this.container?.addEventListener?.('click', (e) => {
            const hit = e.target?.closest?.('[data-hit]');
            if (!hit) return;
            const found = (this._hits || {}).list?.[Number(hit.dataset.hit)];
            if (found) this.showProgramDetails(this.programmeData(found.channel, found.programme));
        });

        this.initResizer();
    }

    /**
     * Initialize sidebar resizer
     */
    initResizer() {
        // #276 (C9): Pointer Events with capture, so a finger or pen drags it too and the drag cannot stick: the handle
        // keeps every move, and the release, cancel or lost capture ends it.
        let handle = null, startX = 0, startWidth = 0;

        const end = () => {
            if (!handle) return;
            handle.classList.remove('active');
            handle = null;
            document.body.style.cursor = '';
        };

        document.addEventListener('pointerdown', (e) => {
            if (!e.target.classList || !e.target.classList.contains('resize-handle')) return;
            if (e.button !== undefined && e.button > 0) return;
            const sidebar = document.querySelector('.epg-channel-info');
            if (!sidebar) return;
            handle = e.target;
            startX = e.clientX;
            startWidth = sidebar.getBoundingClientRect().width;
            handle.classList.add('active');
            document.body.style.cursor = 'col-resize';
            try { handle.setPointerCapture(e.pointerId); } catch (err) { /* no capture: the move below still works over the handle */ }
            e.preventDefault(); // Prevent text selection
            const move = (m) => {
                if (!handle) return;
                const width = Math.max(150, Math.min(500, startWidth + (m.clientX - startX))); // Min 150px, Max 500px
                document.documentElement.style.setProperty('--epg-sidebar-width', `${width}px`);
                this.updateNowIndicator(); // Update line position
            };
            const done = () => {
                handle?.removeEventListener('pointermove', move);
                handle?.removeEventListener('pointerup', done);
                handle?.removeEventListener('pointercancel', done);
                handle?.removeEventListener('lostpointercapture', done);
                end();
            };
            handle.addEventListener('pointermove', move);
            handle.addEventListener('pointerup', done);
            handle.addEventListener('pointercancel', done);
            handle.addEventListener('lostpointercapture', done);
        });
    }

    /**
     * Navigate time
     */
    async navigate(hours) {
        this.timeOffset += hours;
        // The guide is fetched for the window it shows: moving it fetches again.
        const { start } = this.renderWindow();
        // W1 (0238): every move is the newest intent, also one back to the window already
        // loaded: a load still running for the window just left must not publish over it.
        if (this._guideLoad && this._guideLoad.start !== start) this.supersedeGuideLoad();
        if (!this.window || this.window.start !== start) {
            try {
                // A newer move (or a refresh for another window) superseded this one:
                // the newer request draws, this one must not.
                if (!(await this.fetchEpgData())) return;
            } catch (err) {
                console.error('Error loading EPG:', err);
            }
        }
        this.render();
    }

    /** The 24 h the grid shows: from the top of the hour, moved by timeOffset. */
    renderWindow() {
        const start = new Date();
        start.setHours(start.getHours() + this.timeOffset);
        start.setMinutes(0, 0, 0);
        return { start: start.getTime(), end: start.getTime() + 24 * 60 * 60 * 1000 };
    }

    /**
     * Keep the loaded guide current while somebody is looking at it (review F7). Every five
     * minutes, only when the browser tab is visible and the page on screen shows guide data
     * (Guide, or Live TV's now/next): ask /api/library/guide/version first, and download the
     * guide again only when that changed or the hour (the window) moved. Elsewhere nothing
     * runs; coming back to the tab or the page catches up at once if a check is due.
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

    /** One refresh check, if one is due and the guide is on screen. Resolves true when new data was drawn. */
    async refreshTick({ now = Date.now() } = {}) {
        if (!this.loaded || !this.guideOnScreen()) return false;
        if (this._lastCheck && now - this._lastCheck < EpgGuide.REFRESH_MS - 1000) return false;
        // #62: the record marks follow the recordings (only the Guide draws them).
        if (window.app?.currentPage === 'guide') this.loadSchedules().then((ok) => { if (ok) this.syncRecordingMarks(); });
        try {
            const changed = await this.refreshIfChanged();
            if (!changed) return false;
            if (window.app?.channelList) {
                window.app.channelList.clearProgramInfoCache();
                window.app.channelList.updateVisibleEpgInfo?.();
            }
            if (window.app?.currentPage === 'guide') this.render();
            return true;
        } catch (err) {
            console.error('[EPG] Display refresh failed:', err);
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
        const published = await this.fetchEpgData();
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
            await this.refreshIfChanged({ force: true });
            await this.loadSchedules();
            this.render();

            // The channel list's "now" line can use the loaded window from here on
            if (window.app?.channelList) {
                window.app.channelList.clearProgramInfoCache();
                window.app.channelList.updateVisibleEpgInfo?.();
            }

            // Keep the data fresh while the app is open
            this.startBackgroundRefresh();
        } catch (err) {
            console.error('Error loading EPG:', err);
            UI.setState(this.container, 'error', 'The TV Guide could not be loaded.', { run: () => this.loadEpg() });
        }
    }

    /**
     * The data without the grid (Live TV's now/next): loaded once, then kept current by the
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
            stopMs: p.endTime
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
     */
    fetchEpgData() {
        const { start, end } = this.renderWindow();
        if (this._guideLoad && this._guideLoad.start === start) return this._guideLoad.promise;
        const generation = (this._guideGeneration || 0) + 1;
        this._guideGeneration = generation;
        const promise = this.loadGuideWindow(start, end, generation)
            .finally(() => { if (this._guideLoad?.promise === promise) this._guideLoad = null; });
        this._guideLoad = { start, promise };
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

    /**
     * Get current program for a channel by tvg-id, else by name
     * @returns {object|null} Program object with title, start, stop, description
     */
    getCurrentProgram(tvgId, channelName) {
        return this.getCurrentProgramFor({ tvgId, name: channelName });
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

    /** #321 (5): programmes whose title holds `term`, on air or starting in the next 24 h, soonest first. */
    findProgrammes(term, { limit = 30 } = {}) {
        const needle = String(term || '').toLowerCase().trim();
        if (needle.length < 2) return { list: [], total: 0 };
        const now = Date.now(), horizon = now + 24 * 3600000;
        const found = [];
        for (const channel of this.rows || []) {
            for (const prog of channel.programmes || []) {
                if (prog.stopMs <= now || prog.startMs >= horizon) continue;
                if (String(prog.title || '').toLowerCase().includes(needle)) found.push({ channel, programme: prog });
            }
        }
        found.sort((a, b) => a.programme.startMs - b.programme.startMs);
        return { list: found.slice(0, limit), total: found.length };
    }

    /** The markup of the matching programmes for the search box, or none. */
    programmeHitsHtml() {
        const hits = this._hits;
        if (!hits || !hits.list.length) return '';
        const items = hits.list.map(({ channel, programme }, i) => `
        <li><button type="button" class="epg-hit" data-hit="${i}">
          <span class="epg-hit-title">${UI.escape(programme.title || 'Unknown')}</span>
          <span class="epg-hit-where pig-amount">${UI.escape(channel.name || '')} \u00b7 ${UI.escape(UI.dateRange(new Date(programme.startMs), new Date(programme.stopMs)))}</span>
        </button></li>`).join('');
        const more = hits.total > hits.list.length ? `<p class="epg-hits-more">${hits.total - hits.list.length} more: keep typing to narrow them.</p>` : '';
        return `<section class="epg-hits" id="epg-hits" aria-label="Programmes matching your search"><h3 class="epg-hits-title">Programmes</h3><ul>${items}</ul>${more}</section>`;
    }

    /**
     * Search the programme titles a short pause after the last keystroke (the channel filter above is instant): on a
     * large guide each keystroke does no scan of its own. The panel is drawn in place, without rebuilding the grid.
     */
    searchProgrammesSoon() {
        if (!this._searchProgrammes) this._searchProgrammes = UI.debounce(() => this.searchProgrammes(), EpgGuide.SEARCH_PAUSE_MS);
        const term = this.searchInput ? this.searchInput.value.trim() : '';
        if (!term) this._hits = null; // cleared: the panel goes now
        this._searchProgrammes();
    }

    searchProgrammes() {
        const term = this.searchInput ? this.searchInput.value.trim() : '';
        this._hits = term ? this.findProgrammes(term) : null;
        const panel = this.container?.querySelector?.('#epg-hits');
        const html = this.programmeHitsHtml();
        if (panel) {
            if (html) panel.outerHTML = html; else panel.remove();
        } else if (html) {
            this.container.insertAdjacentHTML?.('afterbegin', html);
        }
    }

    /**
     * Update filtered channels based on search or group
     */
    updateFilteredChannels() {
        const searchTerm = this.searchInput ? this.searchInput.value.toLowerCase().trim() : '';

        // SEARCH MODE: Filter all channels by name (or an exact channel number)
        if (searchTerm) {
            this.filteredChannels = this.allMatchedChannels.filter(ch =>
                String(ch.name || '').toLowerCase().includes(searchTerm) ||
                (ch.number !== null && ch.number !== undefined && String(ch.number) === searchTerm));
            return;
        }

        // GROUP MODE (Default)
        if (this.selectedGroup === 'Favorites') {
            // One row per channel, even when it is listed in more than one category.
            const seen = new Set();
            this.filteredChannels = this.allMatchedChannels.filter(ch => {
                const key = this.favKey(ch);
                if (!this.favorites.has(key) || seen.has(key)) return false;
                seen.add(key);
                return true;
            });
            return;
        }

        if (!this.selectedGroup || this.selectedGroup === 'All') {
            this.filteredChannels = [...this.allMatchedChannels];
        } else {
            this.filteredChannels = this.allMatchedChannels.filter(ch =>
                (ch.groupTitle || 'Uncategorized') === this.selectedGroup);
        }
    }

    /**
     * Render the EPG grid
     */
    render() {
        const allChannels = this.rows || [];
        // W2 (0239): the markup is rebuilt; keyboard focus goes back to the same channel or
        // programme (by identity, not by node), or the nearest row if that one has gone.
        const focus = this.focusIdentity();

        if (allChannels.length === 0) {
            UI.setState(this.container, 'empty', { title: 'No channels to show',
                detail: 'Choose what to show under Settings → Channels → Manage content, or add a provider in Settings.' });
            return;
        }

        // Groups in the provider's category order; any the category list lacks
        // follow in the order they first appear.
        const categoryOrder = new Map();
        this.categories.forEach((c, i) => { if (!categoryOrder.has(c.name)) categoryOrder.set(c.name, i); });
        const groups = [...new Set(allChannels.map(ch => ch.groupTitle || 'Uncategorized'))]
            .map((name, i) => ({ name, i, order: categoryOrder.has(name) ? categoryOrder.get(name) : Infinity }))
            .sort((a, b) => (a.order - b.order) || (a.i - b.i))
            .map(g => g.name);

        // Add Favorites at the top if there are any
        const hasFavorites = this.favorites.size > 0;

        // Only rebuild dropdown if groups have changed (performance optimization)
        const groupsKey = groups.join('|') + (hasFavorites ? '|FAV' : '');
        if (this.groupSelect && this._lastGroupsKey !== groupsKey) {
            this._lastGroupsKey = groupsKey;
            const currentValue = this.selectedGroup;
            let optionsHtml = '';

            if (hasFavorites) {
                optionsHtml += `<option value="Favorites" ${currentValue === 'Favorites' ? 'selected' : ''}>Favourites</option>`;
            }

            optionsHtml += `<option value="" ${currentValue === '' ? 'selected' : ''}>All groups</option>`;
            optionsHtml += groups.map(g => `<option value="${UI.escape(g)}" ${g === currentValue ? 'selected' : ''}>${UI.escape(g)}</option>`).join('');

            this.groupSelect.innerHTML = optionsHtml;
        } else if (this.groupSelect) {
            // Just update the selected value without rebuilding
            this.groupSelect.value = this.selectedGroup;
        }

        // Handle case where we defaulted to Favorites but user has none
        if (this.selectedGroup === 'Favorites' && !hasFavorites) {
            this.selectedGroup = ''; // Fallback to 'All groups'
            if (this.groupSelect) this.groupSelect.value = '';
        }

        // Store all channels for filtering
        this.allMatchedChannels = allChannels;
        this.updateFilteredChannels();

        // Calculate time range and store for batch rendering
        const win = this.renderWindow();
        this.startTime = new Date(win.start);
        this.endTime = new Date(win.end); // Show 24 hours of programming

        // Update date display
        this.updateDateDisplay(this.startTime);

        // Generate time slots
        const timeSlots = this.generateTimeSlots(this.startTime, this.endTime);

        // Calculate total height for virtual scrolling
        const totalHeight = this.filteredChannels.length * this.rowHeight;

        // Build HTML structure - header is INSIDE scroll container for natural sync
        if (!(this.searchInput && this.searchInput.value.trim())) this._hits = null;
        this.container.innerHTML = `
      ${this.programmeHitsHtml()}
      <div class="epg-container" style="position: relative;">
        <div class="epg-scroll-container" style="overflow: auto; max-height: calc(100vh - 200px);">
          <div class="epg-time-header">
            <div class="epg-header-corner"></div>
            <div class="epg-time-slots">
              ${timeSlots.map(slot => `
                <div class="epg-time-slot pig-amount" style="width: ${30 * this.pixelsPerMinute}px;">
                  ${UI.time(slot)}
                </div>
              `).join('')}
            </div>
          </div>
          <div class="epg-spacer" style="height: ${totalHeight}px; position: relative;">
            <div class="epg-channel-rows" style="position: absolute; top: 0; left: 0; right: 0;"></div>
          </div>
        </div>
      </div>
    `;

        // Get references for virtual scrolling
        this.scrollContainer = this.container.querySelector('.epg-scroll-container');
        this.epgSpacer = this.container.querySelector('.epg-spacer');
        this.epgContainer = this.container.querySelector('.epg-channel-rows');

        // Clear visible rows cache
        this.visibleRows.clear();
        this._lastVisibleStart = -1;
        this._lastVisibleEnd = -1;

        // Remove old scroll handler if exists
        if (this._scrollHandler) {
            this.scrollContainer?.removeEventListener('scroll', this._scrollHandler);
        }

        // Get reference to time slots container for horizontal scroll sync
        this.timeSlotsContainer = this.container.querySelector('.epg-time-slots');

        // Set up scroll handler for virtual scrolling (debounced for performance)
        this._scrollHandler = UI.debounce(() => this.updateVisibleRows(), 16); // ~60fps
        this.scrollContainer.addEventListener('scroll', this._scrollHandler);

        // Initial render of visible rows
        this.updateVisibleRows();
        this.restoreFocus(focus);

        // Sync header corner width with actual sidebar width (handles CSS overrides)
        this.syncHeaderCornerWidth();

        // Add now indicator; the minute timer that moves it runs only while the Guide is shown
        this.updateNowIndicator();
        this.syncNowIndicatorTimer();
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
            part: prog ? 'programme' : el.closest('.favorite-btn') ? 'favourite' : 'channel',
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
        if (same && id.part === 'favourite') target = row.querySelector('.favorite-btn');
        if (same && id.part === 'programme' && id.start) {
            const at = Date.parse(id.start);
            const progs = [...row.querySelectorAll('.epg-program[data-start]')];
            // The same airing; else the same title near it (a corrected time); else whatever is on then.
            target = progs.find(p => p.dataset.start === id.start)
                || progs.find(p => p.dataset.title === id.title && Math.abs(Date.parse(p.dataset.start) - at) < 3 * 3600000)
                || progs.find(p => Date.parse(p.dataset.start) <= at && at < Date.parse(p.dataset.stop)) || null;
        }
        target = target || row.querySelector('.epg-channel-name');
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }

    /**
     * Sync header corner width with actual sidebar width
     * This handles cases where CSS variables are overridden on mobile
     */
    syncHeaderCornerWidth() {
        const sidebar = this.container.querySelector('.epg-channel-info');
        const headerCorner = this.container.querySelector('.epg-header-corner');
        if (sidebar && headerCorner) {
            const actualWidth = sidebar.offsetWidth;
            headerCorner.style.width = `${actualWidth}px`;
        }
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
        const isFavorite = this.favorites.has(this.favKey(channel));

        const channelProgrammes = (channel.programmes || [])
            .filter(p => p.startMs < this.endTime.getTime() && p.stopMs > this.startTime.getTime());

        const row = document.createElement('div');
        row.className = 'epg-channel-row';
        row.dataset.channelId = channel.id;
        row.dataset.sourceId = channel.sourceId;
        row.dataset.favKey = this.favKey(channel);
        row.dataset.channelName = channel.name || '';
        row.dataset.index = index;
        // Position absolutely for virtual scrolling
        row.style.position = 'absolute';
        row.style.top = `${index * this.rowHeight}px`;
        row.style.left = '0';
        row.style.right = '0';
        row.style.height = `${this.rowHeight}px`;

        row.innerHTML = `
          <div class="epg-channel-info">
            <button class="favorite-btn ${isFavorite ? 'active' : ''}" title="${isFavorite ? 'Remove from favourites' : 'Add to favourites'}"
                    aria-label="Favourite ${UI.escape(channel.name)}" aria-pressed="${isFavorite}">
              ${isFavorite ? Icons.favorite : Icons.favoriteOutline}
            </button>
            <img class="epg-channel-logo" src="${UI.escape(this.logoUrl(channel.tvgLogo))}"
                 alt="" onerror="this.onerror=null;this.src='/img/placeholder.png'">
            <span class="epg-channel-name" role="button" tabindex="0" data-key-activate
                  aria-label="Play ${UI.escape(channel.name)}">${UI.escape(channel.name)}</span>
            <div class="resize-handle"></div>
          </div>
          <div class="epg-programs">
            ${this.renderProgrammes(channelProgrammes, this.startTime, this.endTime, channel)}
          </div>
        `;

        this.attachRowListeners(row);
        return row;
    }

    /**
     * Attach event listeners to an EPG row
     */
    attachRowListeners(row) {
        // Program click handlers
        row.querySelectorAll('.epg-program').forEach(prog => {
            prog.addEventListener('click', () => this.showProgramDetails(prog.dataset));
        });

        const info = row.querySelector('.epg-channel-info');
        if (info) {
            const channelId = row.dataset.channelId;
            const sourceId = row.dataset.sourceId;
            const channelName = row.dataset.channelName;

            // The whole channel cell tunes the channel, not just the text.
            // Anything with its own click behaviour (favourite star, the
            // column resize handle) is excluded via closest().
            info.addEventListener('click', (e) => {
                if (e.target.closest('.favorite-btn') || e.target.closest('.resize-handle')) return;
                e.stopPropagation();
                this.playChannel(channelName, channelId, sourceId);
            });

            // Favorite click
            const favBtn = info.querySelector('.favorite-btn');
            if (favBtn) {
                favBtn.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    const sourceId = parseInt(row.dataset.sourceId);
                    const channelId = row.dataset.channelId;
                    await this.toggleFavorite(sourceId, channelId);
                });
            }
        }
    }

    /** Every star for this channel in the grid, whichever listing it is. */
    setFavoriteButtons(key, isFavorite) {
        const safe = String(key).replace(/"/g, '\\"');
        this.container.querySelectorAll(`.epg-channel-row[data-fav-key="${safe}"] .favorite-btn`).forEach(btn => {
            btn.classList.toggle('active', isFavorite);
            btn.innerHTML = isFavorite ? Icons.favorite : Icons.favoriteOutline;
            btn.title = isFavorite ? 'Remove from favourites' : 'Add to favourites';
            btn.setAttribute('aria-pressed', String(isFavorite));
        });
    }

    findRow(sourceId, channelId) {
        return (this.rows || []).find(r => String(r.id) === String(channelId) && String(r.sourceId) === String(sourceId)) || null;
    }

    /**
     * Toggle favorite (bare id; stored and matched on the channel's identity). Codex r6: through the shared favourites,
     * the one write path with Live TV and the player heart.
     */
    async toggleFavorite(sourceId, channelId) {
        const store = this.favStore();
        if (!store) return false;
        const channel = this.findRow(sourceId, channelId) || window.app?.channelList?.findLibraryChannel?.(sourceId, channelId) || { sourceId, id: channelId };
        let ok = true;
        try {
            await store.toggle(channel);
        } catch (err) {
            console.error('Error toggling favorite in EPG:', err);
            ok = false;
        }
        // Re-render if viewing Favorites group (so new favorites appear immediately)
        if (this.selectedGroup === 'Favorites') this.render();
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

    /** A change in the shared favourites: the stars follow (the Favorites group is drawn from the set when shown). */
    onFavourite(e) {
        if (e.snapshot) { this.favorites = this._favStore.keys(); return; }
        if (e.on) this.favorites.add(e.key);
        else this.favorites.delete(e.key);
        if (this.container) this.setFavoriteButtons(e.key, e.on);
    }

    /**
     * Generate time slots
     */
    generateTimeSlots(start, end) {
        const slots = [];
        const current = new Date(start);

        while (current < end) {
            slots.push(new Date(current));
            current.setMinutes(current.getMinutes() + 30);
        }

        return slots;
    }

    /**
     * Render programmes for a channel
     */
    renderProgrammes(programmes, startTime, endTime, channel) {
        // Recordable channels must actually map to a playable stream (source + bare id)
        const canRecord = !!(channel && channel.sourceId && channel.id);
        const channelAttrs = canRecord
            ? `data-source-id="${UI.escape(channel.sourceId)}" data-channel-id="${UI.escape(channel.id)}" data-stable-id="${UI.escape(channel.stableId || '')}" data-guide-id="${UI.escape(channel.tvgId || '')}" data-channel-name="${UI.escape(channel.name || '')}" data-channel-logo="${UI.escape(channel.tvgLogo || '')}"`
            : '';

        if (programmes.length === 0) {
            const width = (endTime - startTime) / 60000 * this.pixelsPerMinute;
            return `<div class="epg-program" style="width: ${width}px;"><span class="epg-program-title">No data</span></div>`;
        }

        const now = Date.now();
        let html = '';
        let currentPos = startTime.getTime();

        for (const prog of programmes) {
            const progStart = Math.max(prog.startMs, startTime.getTime());
            const progEnd = Math.min(prog.stopMs, endTime.getTime());

            // Fill gap if needed
            if (progStart > currentPos) {
                const gapWidth = (progStart - currentPos) / 60000 * this.pixelsPerMinute;
                html += `<div class="epg-program" style="width: ${gapWidth}px;"></div>`;
            }

            const width = (progEnd - progStart) / 60000 * this.pixelsPerMinute;
            const isCurrent = prog.startMs <= now && prog.stopMs > now;
            // D-85 (Q5 C): the part of the programme on now that has gone is shaded darker, up to now within this cell
            const elapsed = isCurrent ? EpgGuide.elapsedPercent(now, progStart, progEnd) : null;
            const isRecordable = canRecord && prog.stopMs > now; // can't record something already over
            const schedule = canRecord ? this.scheduleFor(channel.sourceId, channel.id, prog.startMs, channel.stableId, prog.title, channel.tvgId) : null;

            html += `
        <div class="epg-program ${isCurrent ? 'current' : ''}"
             role="button" tabindex="0" data-key-activate
             aria-label="${UI.escape(prog.title || 'Unknown')}, ${UI.time(prog.startMs)}${schedule ? `, ${EpgGuide.recordingText(schedule).toLowerCase()}` : ''}: details"
             style="width: ${width}px;${elapsed !== null ? ` --elapsed: ${elapsed}%;` : ''}"
             data-title="${UI.escape(prog.title || '')}"
             data-description="${UI.escape(prog.description || '')}"
             data-start="${prog.start}"
             data-stop="${prog.stop}"
             data-vis-start="${progStart}" data-vis-end="${progEnd}"
             data-recordable="${isRecordable}"
             ${channelAttrs}>
          <div class="epg-program-title">${EpgGuide.recordingMarkHtml(schedule)}${UI.escape(prog.title || 'Unknown')}</div>
          <div class="epg-program-time pig-amount">
            ${UI.time(prog.startMs)}
          </div>
        </div>
      `;

            currentPos = progEnd;
        }

        return html;
    }

    /**
     * Update date display
     */
    updateDateDisplay(date) {
        const today = new Date();
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        if (date.toDateString() === today.toDateString()) {
            this.dateDisplay.textContent = 'Today';
        } else if (date.toDateString() === tomorrow.toDateString()) {
            this.dateDisplay.textContent = 'Tomorrow';
        } else {
            this.dateDisplay.textContent = UI.date(date);
        }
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
            cell.classList.toggle('current', on);
            if (on) {
                const vs = Number(d.visStart) || start, ve = Number(d.visEnd) || stop;
                cell.style.setProperty('--elapsed', `${EpgGuide.elapsedPercent(now, vs, ve)}%`);
            } else {
                cell.style.removeProperty('--elapsed');
            }
        }
    }

    updateNowIndicator() {
        const now = new Date(Date.now());
        this.syncCurrentCells(now.getTime());
        // Place indicator inside the spacer so it scrolls with content
        const spacer = this.container.querySelector('.epg-spacer');
        if (!spacer) return;

        // Remove existing indicator
        const existing = spacer.querySelector('.epg-now-line');
        if (existing) existing.remove();

        // Calculate position relative to EPG start time
        const minutesFromStart = (now - this.startTime) / 60000;
        if (minutesFromStart < 0 || minutesFromStart > 1440) return; // Not in visible 24h range

        // Get sidebar width to offset the indicator
        const sidebar = this.container.querySelector('.epg-channel-info');
        const sidebarWidth = sidebar ? sidebar.offsetWidth : 150;

        // Position is sidebar + time offset
        const leftPos = sidebarWidth + (minutesFromStart * this.pixelsPerMinute);

        const indicator = document.createElement('div');
        indicator.className = 'epg-now-line';
        indicator.style.left = `${leftPos}px`;
        spacer.appendChild(indicator);
    }

    /** The schedules that still matter to the guide: waiting to start, or recording now. */
    static isActiveSchedule(row) {
        return !!row && ['scheduled', 'waiting', 'recording'].includes(row.status);
    }

    /** What a schedule row says about its programme, for people and for assistive technology. */
    static recordingText(row) {
        return row && row.status === 'recording' ? 'Recording now' : 'Recording scheduled';
    }

    /** #62: the record mark on a guide cell; none when the programme is not scheduled. It has a text alternative. */
    static recordingMarkHtml(row) {
        if (!row) return '';
        const text = EpgGuide.recordingText(row);
        return `<span class="epg-rec-mark${row.status === 'recording' ? ' recording-now' : ''}" role="img" aria-label="${text}" title="${text}"></span>`;
    }

    /** Put the record marks right on the cells on screen, after the schedules changed (no redraw of the grid). */
    syncRecordingMarks() {
        if (!this.container) return;
        for (const cell of this.container.querySelectorAll('.epg-program[data-start]')) {
            const row = cell.dataset.sourceId && cell.dataset.channelId
                ? this.scheduleFor(cell.dataset.sourceId, cell.dataset.channelId, Date.parse(cell.dataset.start), cell.dataset.stableId, cell.dataset.title, cell.dataset.guideId) : null;
            const title = cell.querySelector('.epg-program-title');
            if (title) title.innerHTML = EpgGuide.recordingMarkHtml(row) + UI.escape(cell.dataset.title || 'Unknown');
            const base = `${cell.dataset.title || 'Unknown'}, ${UI.time(Date.parse(cell.dataset.start))}`;
            cell.setAttribute('aria-label', `${base}${row ? `, ${EpgGuide.recordingText(row).toLowerCase()}` : ''}: details`);
        }
    }

    /** The active schedule for this airing (same channel, same start), or null. `startMs` in ms. */
    scheduleFor(sourceId, channelId, startMs, stableId = null, title = null, guideId = null) {
        return (this.schedules || []).find((row) => this.isBooking(row, sourceId, channelId, startMs, stableId, title, guideId)) || null;
    }

    /**
     * Whether `row` books this airing. A row with a stable id is matched by that alone (as SportsPage.rowOnChannel): its
     * list position may be another channel's since a reorder.
     */
    isBooking(row, sourceId, channelId, startMs, stableId, title, guideId = null) {
        if (String(row.source_id) !== String(sourceId) || !(Math.abs(Number(row.program_start) - Number(startMs)) < 60000)) return false;
        if (!row.channel_stable_id) return String(row.channel_item_id) === String(channelId);
        return String(row.channel_stable_id) === String(stableId || '') && this.bookedHere(row, channelId, title, guideId);
    }

    /**
     * One stream can be listed twice under different guide ids, so its two rows show different programmes at one time: whether
     * `row`, a booking on that stream, is for the programme `title` of the listing `channelId`. The guide id it was made on
     * decides while that is listed, else the programme it names when only one listing has it. When neither says, it is not (no
     * Cancel on a guess): its list position may be the other listing's since a reorder.
     */
    bookedHere(row, channelId, title, guideId = null) {
        const listings = (this.byIdentity && this.byIdentity.get(`${row.source_id}:${row.channel_stable_id}`)) || [];
        const mine = listings.find((l) => String(l.id) === String(channelId) && (!guideId || l.tvgId === guideId));
        const here = guideId || (mine && mine.tvgId) || null;
        if (row.guide_id && (here === row.guide_id || listings.some((l) => l.tvgId === row.guide_id))) return here === row.guide_id;
        const at = Number(row.program_start);
        const others = listings.filter((l) => (l.tvgId || null) !== here)
            .map((l) => (l.programmes || []).find((p) => Math.abs(p.startMs - at) < 60000)).filter(Boolean);
        if (!others.length) return true;
        const names = (t) => String(t || '') === String(row.title || '');
        return names(title) && !others.some((p) => names(p.title));
    }

    /** Read the recordings that are scheduled or running (a failure keeps what was known). */
    async loadSchedules() {
        try {
            const rows = await API.recordings.getScheduledWithRecent();
            this.schedules = (Array.isArray(rows) ? rows : []).filter(EpgGuide.isActiveSchedule);
        } catch (err) {
            return false;
        }
        return true;
    }

    /**
     * The programme menu (Apple's ProgrammeMenu): what is on, when and where; Watch now when it is on air; Record or
     * Cancel recording as it already is or not; Record every episode; the buffers under Options.
     */
    async showProgramDetails(data) {
        // W2: where keyboard focus goes back to when the details close (the programme, by identity).
        const origin = this.focusIdentity();
        const opener = document.activeElement;
        const dialog = UI.dialog.create({ title: data.title || 'Programme details', onClose: () => this.restoreFocus(origin) });
        const { body, footer } = dialog;

        const start = new Date(data.start);
        const stop = new Date(data.stop);
        const now = Date.now();
        const hasChannel = !!(data.sourceId && data.channelId);
        const onAir = hasChannel && start.getTime() <= now && stop.getTime() > now;
        const canRecord = data.recordable === 'true' && hasChannel;
        const scheduled = hasChannel ? this.scheduleFor(data.sourceId, data.channelId, start.getTime(), data.stableId, data.title, data.guideId) : null;

        // #276 (C2): the dialog opens at once with the usual buffers; the saved defaults replace them when they arrive
        // (unless they have been typed over by then).
        const defaultPre = 1, defaultPost = 5;

        const where = [data.channelName, UI.dateRange(start, stop)].filter(Boolean).join(' · ');
        const status = scheduled ? (scheduled.status === 'recording' ? 'Recording now' : 'Recording scheduled') : '';
        body.innerHTML = `
      <p class="programme-menu-when pig-amount">${UI.escape(where)}</p>
      ${status ? `<p class="programme-menu-status" id="programme-menu-status" role="status">${UI.escape(status)}</p>` : ''}
      <p>${UI.escape(data.description || 'No description available')}</p>
      ${canRecord && !scheduled ? `
        <details class="record-options" id="record-options">
          <summary>Options</summary>
          <label>Start recording (min before): <input type="number" id="record-pre-buffer" min="0" max="60" value="${defaultPre}" style="width: 60px;"></label>
          <label style="margin-left: var(--space-md);">Stop recording (min after): <input type="number" id="record-post-buffer" min="0" max="120" value="${defaultPost}" style="width: 60px;"></label>
        </details>
      ` : ''}
    `;

        // One rose button: the first action that applies (Watch now when it is on air, else the record action).
        const actions = [];
        if (onAir) actions.push(['modal-watch', 'Watch now']);
        if (scheduled) actions.push(['modal-cancel-recording', scheduled.status === 'recording' ? 'Stop recording' : 'Cancel recording']);
        else if (canRecord) actions.push(['modal-record', 'Record']);
        // #62: as the Apple app's Record page: every new episode (newOnly true) or every episode, repeats too (false).
        if (canRecord) actions.push(['modal-record-series-new', 'Record every new episode'], ['modal-record-series', 'Record every episode']);
        footer.innerHTML = actions.map(([id, label], i) => `<button class="btn ${i === 0 ? 'btn-primary' : 'btn-secondary'}" id="${id}">${label}</button>`).join('')
            + '<button class="btn btn-secondary" id="modal-close" data-dialog-close>Close</button>';

        const close = () => dialog.close();
        dialog.open(opener);

        if (onAir) {
            footer.querySelector('#modal-watch').onclick = () => {
                close();
                return this.playChannel(data.channelName, data.channelId, data.sourceId);
            };
        }
        if (scheduled) {
            // #417: cancels and stops go to the cancel-only route, never the DELETE (which would remove one that failed or
            // was missed meanwhile with its failed recordings and files); nothing left to cancel (409 `ended`, 410) is said
            // plainly and the Guide shows what the server holds.
            const ended = (err) => !!err && (err.status === 410 || (err.status === 409 && err.code === 'ended'));
            const endedText = `${data.title} had already ended, so there was nothing to cancel.`;
            footer.querySelector('#modal-cancel-recording').onclick = async () => {
                if (scheduled.status === 'recording') {
                    // Stopping ends a recording for good: it happens at once with a 10 s Undo (the stop waits for it).
                    const before = this.schedules;
                    this.schedules = before.filter((r) => r !== scheduled);
                    this.syncRecordingMarks?.();
                    close();
                    UI.undoable(`Recording stopped: ${data.title}`, {
                        failText: 'Could not stop the recording.',
                        undo: () => { this.schedules = [...this.schedules, scheduled]; this.syncRecordingMarks?.(); },
                        commit: async () => {
                            try { await API.request('POST', `/recordings/scheduled/${scheduled.id}/cancel`, null, { keepalive: true }); }
                            catch (err) { if (!ended(err)) throw err; UI.toast(endedText); }
                            finally { await this.loadSchedules(); this.syncRecordingMarks?.(); }
                        }
                    });
                    return;
                }
                // Moved to another channel or airing since this menu opened (it keeps its id): not this programme's to cancel.
                // Not known (the read failed): nothing is sent, and the menu stays to try again. Gone from the list: the server says it ended.
                if (!await this.loadSchedules()) { UI.toast('Could not check the recording, so nothing was cancelled. Try again.', { kind: 'error' }); return; }
                const row = this.schedules.find((r) => r.id === scheduled.id);
                if (row && !this.isBooking(row, data.sourceId, data.channelId, start.getTime(), data.stableId, data.title, data.guideId)) {
                    this.syncRecordingMarks?.();
                    close();
                    UI.toast(`${data.title} is no longer set to record here, so nothing was cancelled.`);
                    return;
                }
                try {
                    await API.recordings.cancelScheduled(scheduled.id);
                    UI.toast(`Recording cancelled: ${data.title}`);
                } catch (err) {
                    if (ended(err)) UI.toast(endedText);
                    else UI.toast(UI.errorText(err, 'Could not cancel the recording.'), { kind: 'error' });
                }
                await this.loadSchedules();
                this.syncRecordingMarks?.();
                close();
            };
        }
        if (canRecord) {
            const preInput = body.querySelector('#record-pre-buffer'), postInput = body.querySelector('#record-post-buffer');
            const inputs = [preInput, postInput].filter(Boolean);
            for (const input of inputs) input.addEventListener('input', () => { input.dataset.typed = 'true'; UI.fieldError(input, ''); });
            if (preInput && postInput) {
                API.settings.get().then((settings) => {
                    if (settings.defaultPreBufferMin !== undefined && !preInput.dataset.typed) preInput.value = settings.defaultPreBufferMin;
                    if (settings.defaultPostBufferMin !== undefined && !postInput.dataset.typed) postInput.value = settings.defaultPostBufferMin;
                }).catch(() => { /* the usual buffers stay */ });
            }
            // A bad number is said under its field and nothing is sent (C13); the Options open to show it.
            const buffers = () => {
                if (!preInput || !postInput) return {}; // not shown (already scheduled): the server's defaults
                const preBufferMin = UI.readWholeNumber(preInput), postBufferMin = UI.readWholeNumber(postInput);
                if (preBufferMin === null || postBufferMin === null) { body.querySelector('#record-options').open = true; return null; }
                return { preBufferMin, postBufferMin };
            };
            const recordButton = footer.querySelector('#modal-record');
            if (recordButton) recordButton.onclick = async () => {
                const chosen = buffers();
                if (!chosen) return;
                await this.scheduleRecording({ ...data, ...chosen });
                await this.loadSchedules();
                this.syncRecordingMarks?.();
                close();
            };
            // R5: every airing of this title on this channel; #62: `newOnly` is always sent, as the Apple app sends it.
            const addSeries = (newOnly) => async () => {
                const chosen = buffers();
                if (!chosen) return;
                const { preBufferMin, postBufferMin } = chosen;
                try {
                    const rule = await API.recordings.addRule({ kind: 'series', match: data.title, sourceId: parseInt(data.sourceId, 10),
                        channelId: data.channelId, ...(data.stableId ? { stableId: data.stableId } : {}), channelName: data.channelName, preBufferMin, postBufferMin, newOnly });
                    UI.toast(`Series rule added: ${data.title}${newOnly ? ' (new episodes only)' : ''} (${rule.scheduled || 0} scheduled)`);
                } catch (err) {
                    UI.toast(UI.errorText(err, 'Could not add the series rule.'), { kind: 'error' });
                }
                await this.loadSchedules();
                this.syncRecordingMarks?.();
                close();
            };
            footer.querySelector('#modal-record-series-new').onclick = addSeries(true);
            footer.querySelector('#modal-record-series').onclick = addSeries(false);
        }
    }

    /**
     * Schedule a DVR recording for an EPG program
     */
    async scheduleRecording(data) {
        try {
            const made = await API.recordings.schedule({
                sourceId: parseInt(data.sourceId),
                channelItemId: data.channelId,
                ...(data.stableId ? { stableId: data.stableId } : {}),
                ...(data.guideId ? { guideId: data.guideId } : {}),
                channelName: data.channelName,
                channelLogo: data.channelLogo,
                title: data.title,
                description: data.description,
                programStart: new Date(data.start).getTime(),
                programEnd: new Date(data.stop).getTime(),
                preBufferMin: data.preBufferMin,
                postBufferMin: data.postBufferMin
            });

            // #12: a clash is said now, not discovered when a recording waits or is missed.
            const clashes = Array.isArray(made?.conflictsWith) ? made.conflictsWith.length : 0;
            const message = clashes
                ? `Recording scheduled: ${data.title}. It clashes with ${clashes} other recording${clashes === 1 ? '' : 's'} (see Recordings): one will wait or be missed.`
                : `Recording scheduled: ${data.title}`;
            UI.toast(message);
        } catch (err) {
            console.error('Failed to schedule recording:', err);
            UI.toast(UI.errorText(err, 'Could not schedule the recording.'), { kind: 'error' });
        }
    }

    /**
     * Play channel from EPG
     */
    async playChannel(channelName, channelId, sourceId) {
        if (!window.app?.channelList) return;

        const cl = window.app.channelList;

        // Navigate to the Live TV page FIRST so the player element is in
        // the DOM when selectChannel tries to play.
        // #276 (C2): wait for the page itself (navigateTo hands back what show() is doing, which loads the channels
        // when they are not loaded yet), not for a fixed 100 ms.
        await window.app.navigateTo('live');

        // Ensure channels are loaded (they may not be if the user hasn't visited Live TV yet this session).
        if (cl.channels.length === 0) {
            await cl.loadChannels();
        }

        // The guide and the channel list share the library's ids.
        let channel = cl.findChannel(sourceId, channelId);
        if (!channel && channelName) {
            const lower = channelName.toLowerCase();
            channel = cl.channels.find(c => (c.name || '').toLowerCase() === lower);
        }

        if (channel) {
            await cl.selectChannel({ channelId: channel.id, sourceId: channel.sourceId });
        } else {
            console.warn('[EpgGuide] Could not find channel:', channelName, channelId);
        }
    }
}

// Export
EpgGuide.REFRESH_MS = 5 * 60 * 1000;
EpgGuide.SEARCH_PAUSE_MS = 200;

window.EpgGuide = EpgGuide;
