/**
 * Channel List Component
 * Handles the sidebar channel list
 *
 * 0121 (W2.1): reads /api/library - the same browsing API the Apple client uses -
 * instead of the Xtream-emulation routes. A channel is identified by its bare
 * library id (`pos_412`, or the provider stream id) plus its source; favourites
 * are matched on the channel's identity (stableId), so a channel listed in two
 * categories is one star. Only visible channels are listed (hiding is done in
 * Settings -> Manage Content, or with the context menu's Hide).
 *
 * Its other parts are in components/channels/, each added to ChannelList and loaded after this file by index.html:
 *   Favourites   the stars and the Favourites group
 *   ContextMenu  the right-click menu, and hiding a channel
 *   LiveGames    games mode (#334): the live games beside a game played from Sport
 */

class ChannelList {
    constructor() {
        this.container = document.getElementById('channel-list');
        this.searchInput = document.getElementById('channel-search');
        this.sourceSelect = document.getElementById('source-select');
        this.toggleGroupsBtn = document.getElementById('toggle-groups');
        this.contextMenu = document.getElementById('context-menu');

        this.channels = [];            // every visible channel of the selected source(s), in number order
        this.categories = [];          // /api/library/categories, provider order
        this.collapsedGroups = new Set(); // Track collapsed groups
        this._userExpandedGroups = new Set(); // Track groups user has explicitly expanded
        this.favoriteKeys = new Set(); // Set<"sourceId:identity"> (see favKey)
        this.favoriteRows = [];        // /api/library/favourites rows, one per channel
        this.currentChannel = null;      // the channel selected (also the Resume offer's, while idle)
        this.playingChannel = null;      // Codex 9: the channel the player plays now, from its lifecycle (setPlaying)
        this.sources = [];
        this.isLoading = false;
        this.renderedChannels = [];
        this.games = null;             // #334 (D-67): games mode, a game played from Sport ({ gameId, front, prefs })

        this.loadCollapsedState();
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

    /** Codex r5: a channel in the source filter's view, else anywhere in the enabled library; or null. */
    findLibraryChannel(sourceId, channelId) {
        return this.findChannel(sourceId, channelId) || (this.libraryChannels || []).find(c =>
            String(c.id) === String(channelId) && String(c.sourceId) === String(sourceId)) || null;
    }

    findChannel(sourceId, channelId) {
        return this.channels.find(c =>
            String(c.id) === String(channelId) &&
            (sourceId === undefined || sourceId === null || sourceId === '' || String(c.sourceId) === String(sourceId)));
    }

    /**
     * Load collapsed state from localStorage
     */
    loadCollapsedState() {
        try {
            const saved = localStorage.getItem('pigtv_collapsed_groups');
            if (saved) {
                this.collapsedGroups = new Set(JSON.parse(saved));
                this._hasCollapsedState = true;
            } else {
                this._hasCollapsedState = false; // First load - will collapse all by default
            }
        } catch (err) {
            console.error('Error loading collapsed state:', err);
            this._hasCollapsedState = false;
        }
    }

    /**
     * Save collapsed state to localStorage
     */
    saveCollapsedState() {
        try {
            localStorage.setItem('pigtv_collapsed_groups', JSON.stringify([...this.collapsedGroups]));
        } catch (err) {
            console.error('Error saving collapsed state:', err);
        }
    }

    /**
     * Toggle group collapsed state
     */
    toggleGroup(groupName) {
        if (this.collapsedGroups.has(groupName)) {
            this.collapsedGroups.delete(groupName);
            // Track that user explicitly expanded this group
            this._userExpandedGroups.add(groupName);
        } else {
            this.collapsedGroups.add(groupName);
            // User collapsed it, remove from expanded tracking
            this._userExpandedGroups.delete(groupName);
        }
        this.saveCollapsedState();
    }

    /**
     * Expand all groups
     */
    expandAll() {
        this.collapsedGroups.clear();
        this.saveCollapsedState();

        // Expand all and render channels for empty containers
        this.container.querySelectorAll('.group-header.collapsed').forEach(h => {
            h.classList.remove('collapsed');
            const groupName = h.dataset.group;
            const groupEl = h.closest('.channel-group');
            const channelsContainer = groupEl?.querySelector('.group-channels');
            if (channelsContainer && channelsContainer.children.length === 0) {
                this.renderGroupChannels(groupName, channelsContainer);
            }
        });

        this.markPlayingRow();

        // Update toggle button
        if (this.toggleGroupsBtn) {
            this.toggleGroupsBtn.innerHTML = Icons.collapseAll;
            this.toggleGroupsBtn.title = 'Collapse all groups';
        }
    }

    /**
     * Collapse all groups
     */
    collapseAll() {
        this.container.querySelectorAll('.group-header').forEach(h => {
            const groupName = h.dataset.group;
            this.collapsedGroups.add(groupName);
            h.classList.add('collapsed');
        });
        this.saveCollapsedState();
        this.markPlayingRow();

        // Update toggle button
        if (this.toggleGroupsBtn) {
            this.toggleGroupsBtn.innerHTML = Icons.expandAll;
            this.toggleGroupsBtn.title = 'Expand all groups';
        }
    }

    /**
     * Toggle between expand/collapse all
     */
    toggleAllGroups() {
        const allHeaders = this.container.querySelectorAll('.group-header');
        const allCollapsed = [...allHeaders].every(h => h.classList.contains('collapsed'));

        if (allCollapsed) {
            this.expandAll();
        } else {
            this.collapseAll();
        }
    }

    init() {
        // Search handler: the channels are in memory, so every keystroke filters at once (#276, C2)
        // #334: searching for a channel is a channel choice: games mode ends
        this.searchInput.addEventListener('input', () => { if (this.games) this.endGames(false); this.render(); });

        // Source filter handler
        this.sourceSelect.addEventListener('change', () => this.loadChannels());

        // Context menu handlers
        document.addEventListener('click', (e) => {
            // Don't close if clicking inside context menu
            if (!this.contextMenu.contains(e.target)) {
                this.hideContextMenu();
            }
        });

        this.contextMenu.querySelectorAll('.context-item').forEach(item => {
            item.addEventListener('click', (e) => {
                e.stopPropagation(); // Prevent document click from firing
                this.handleContextAction(e);
            });
        });

        // Intersection Observer for lazy loading
        this.observer = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting) {
                this.renderNextBatch();
            }
        }, { rootMargin: '100px' });

        // The now/next text is redrawn every 60 seconds, but only while Live TV is the page shown (LivePage
        // show/hide) and the tab is visible.
        document.addEventListener?.('visibilitychange', () => this.syncEpgRefreshTimer());
    }

    /** Live TV is now the page shown (true) or no longer is (false). */
    setEpgRefreshActive(active) {
        this._epgRefreshWanted = !!active;
        this.syncEpgRefreshTimer();
    }

    /**
     * Run the 60-second redraw of the visible now/next text only while it can be seen; starting it (again)
     * redraws at once, so a return to the page or the tab never shows text up to a minute old.
     */
    syncEpgRefreshTimer() {
        const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
        const run = !!this._epgRefreshWanted && !hidden;
        if (run && !this._epgRefreshTimer) {
            this._epgRefreshTimer = setInterval(() => this.updateVisibleEpgInfo(), 60000);
            this.updateVisibleEpgInfo();
        } else if (!run && this._epgRefreshTimer) {
            clearInterval(this._epgRefreshTimer);
            this._epgRefreshTimer = null;
        }
    }

    /**
     * Update EPG info for visible channel items without full re-render
     * Only updates the program text, not the entire channel item
     */
    updateVisibleEpgInfo() {
        // Clear the cache so we get fresh data
        this.clearProgramInfoCache();

        // Find all visible channel items and update their program info
        const channelItems = this.container.querySelectorAll('.channel-item');
        channelItems.forEach(item => {
            const channel = this.findChannel(item.dataset.sourceId, item.dataset.channelId);
            if (channel) {
                const programInfo = this.getProgramInfo(channel);
                const programElement = item.querySelector('.channel-program');
                if (programElement) {
                    programElement.textContent = programInfo || '';
                }
            }
        });
    }

    /**
     * Current programme title - cached per minute. The guide's data covers the
     * whole window it loaded; the row's own now/next (from /api/library/channels)
     * covers the time before the guide has loaded.
     */
    getProgramInfo(channel) {
        try {
            const currentMinute = Math.floor(Date.now() / 60000);
            const cacheKey = `${channel.sourceId}:${channel.id}:${currentMinute}`;

            if (this._programInfoCache && this._programInfoCache.has(cacheKey)) {
                return this._programInfoCache.get(cacheKey);
            }

            // Clear old cache entries if minute changed
            if (!this._lastCacheMinute || this._lastCacheMinute !== currentMinute) {
                this._programInfoCache = new Map();
                this._lastCacheMinute = currentMinute;
            }

            let result = null;
            const program = window.app?.epgGuide?.getCurrentProgramFor?.(channel);
            if (program) {
                result = program.title;
            } else {
                const now = Date.now();
                const live = (p) => p && p.startTime <= now && p.endTime > now;
                if (live(channel.now)) result = channel.now.title;
                else if (live(channel.next)) result = channel.next.title;
            }

            this._programInfoCache.set(cacheKey, result);
            return result;
        } catch (e) {
            console.warn("Error in getProgramInfo", e);
            return null;
        }
    }

    /**
     * Clear program info cache
     * Useful when EPG data has been updated
     */
    clearProgramInfoCache() {
        if (this._programInfoCache) {
            this._programInfoCache.clear();
        }
    }

    /**
     * The markup of one channel row. `renderId`/`renderGroup` tie it to its place
     * in renderedChannels (for up/down navigation).
     */
    channelItemHtml(channel, { isActive = false, isNavActive = false, isPlaying = false, renderId = '', renderGroup = '' } = {}) {
        const isFavorite = this.favoriteKeys.has(this.favKey(channel));
        return `
          <div class="channel-item ${isActive ? 'active' : ''} ${isNavActive ? 'nav-active' : ''}${isPlaying ? ' is-playing' : ''}"
               data-channel-id="${UI.escape(channel.id)}"
               data-source-id="${UI.escape(channel.sourceId)}"
               data-fav-key="${UI.escape(this.favKey(channel))}"
               data-render-id="${renderId}"
               data-render-group="${UI.escape(renderGroup)}">
            <img class="channel-logo" src="${UI.escape(this.logoUrl(channel.tvgLogo))}"
                 alt="" onerror="this.onerror=null;this.src='/img/placeholder.png'">
            <div class="channel-info" role="button" tabindex="0" data-key-activate
                 aria-label="Play ${UI.escape(channel.name)}"${isPlaying ? ' aria-current="true"' : ''}>
              <div class="channel-name"><span class="channel-name-text">${UI.escape(channel.name)}</span></div>
              <div class="channel-program">${UI.escape(this.getProgramInfo(channel) || '')}</div>
            </div>
            <button class="favorite-btn ${isFavorite ? 'active' : ''}" title="${isFavorite ? 'Remove from favourites' : 'Add to favourites'}"
                    aria-label="Favourite ${UI.escape(channel.name)}" aria-pressed="${isFavorite}">
              ${isFavorite ? Icons.favorite : Icons.favoriteOutline}
            </button>
          </div>
        `;
    }

    /**
     * Render channel list
     */
    render() {
        this.syncGamesSwitch();
        if (this.games && this.games.view !== 'channels') { this.renderGames(); return; }
        const searchTerm = this.searchInput.value.toLowerCase();
        // W2 (0239): the list is rebuilt; keyboard focus returns to the same channel (or group header).
        const focus = this.focusIdentity();

        // Reset batching
        this.currentBatch = 0;
        this.batchSize = 100; // Number of groups to render per batch
        this.container.innerHTML = ''; // Clear container
        this.firstRun?.stop(); // #63: the first-run checklist only redraws itself while the empty state below asks it to

        const groupedChannels = {};

        // 1. Filter
        this.filteredChannels = this.channels;
        if (searchTerm) {
            this.filteredChannels = this.channels.filter(ch =>
                String(ch.name ?? "").toLowerCase().includes(searchTerm) ||
                String(ch.groupTitle ?? "").toLowerCase().includes(searchTerm) ||
                (ch.number !== null && ch.number !== undefined && String(ch.number) === searchTerm.trim())
            );
        }

        // 2. Group (channels arrive in number order, so each group is in number order too)
        this.filteredChannels.forEach(ch => {
            const groupKey = ch.groupTitle || 'Uncategorized';
            if (!groupedChannels[groupKey]) {
                groupedChannels[groupKey] = [];
            }
            groupedChannels[groupKey].push(ch);
        });

        // 3. Groups in the provider's category order (placeholder/header categories
        // sit directly above the ones they introduce); anything not in the category
        // list keeps its first-appearance order after them.
        const categoryOrder = new Map();
        this.categories.forEach((c, i) => { if (!categoryOrder.has(c.name)) categoryOrder.set(c.name, i); });
        const allGroups = Object.keys(groupedChannels)
            .map((name, i) => ({ name, i, order: categoryOrder.has(name) ? categoryOrder.get(name) : Infinity }))
            .sort((a, b) => (a.order - b.order) || (a.i - b.i))
            .map(g => g.name);

        // 4. Favorites first
        const favoritedChannels = this.getFavoriteChannels();
        if (favoritedChannels.length > 0) {
            groupedChannels['Favorites'] = favoritedChannels;
            allGroups.unshift('Favorites');
        }

        this.sortedGroups = allGroups;
        this.groupedChannels = groupedChannels;

        // Collapse all groups by default on first load (for large playlists)
        if (!this._hasCollapsedState && this.sortedGroups.length > 0) {
            this.sortedGroups.forEach(groupName => {
                if (groupName !== 'Favorites') {
                    this.collapsedGroups.add(groupName);
                }
            });
            this._hasCollapsedState = true;
            this.saveCollapsedState();
        }

        // Build rendered channel list for navigation (matches visual order)
        this.renderedChannels = [];
        this._renderedByKey = new Map();
        this.sortedGroups.forEach(groupName => {
            this.groupedChannels[groupName].forEach(ch => {
                const rendered = {
                    ...ch,
                    _renderId: `rid_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                    _renderGroup: groupName // Track visual group for navigation
                };
                this.renderedChannels.push(rendered);
                this._renderedByKey.set(`${groupName}\u0000${ch.sourceId}:${ch.id}`, rendered);
            });
        });

        // Empty State (#276: what belongs here, and where to get it).
        if (this.sortedGroups.length === 0) {
            const text = searchTerm
                ? { title: 'No channels match your search', detail: 'Try a different search term.' }
                : this.sources.length > 0
                    ? { title: 'No channels to show', detail: 'Choose what to show under Settings → Channels → Manage content.' }
                    : window.app?.currentUser?.role === 'admin'
                        ? { title: 'No channels yet', detail: 'Add a provider in Settings to get started.' }
                        : { title: 'No channels yet', detail: 'Ask your admin to add a provider.' };
            // #63: an admin with no channels at all gets the first-run checklist (components/FirstRun.js) until the first
            // provider's first sync has worked; after that, the plain empty state above.
            if (!searchTerm && this.channels.length === 0 && typeof FirstRun !== 'undefined' && FirstRun.isAdmin()) {
                this.firstRun ||= new FirstRun({ onSynced: () => this.reloadAfterFirstSync() });
                this.firstRun.show(this.container, text);
                return;
            }
            UI.setState(this.container, 'empty', text);
            return;
        }

        // Wrap container content in a specific list div to append to
        this.listContainer = document.createElement('div');
        this.listContainer.className = 'channel-list-content';
        this.listContainer.innerHTML = searchTerm ? '' : this.favouritesHintHtml();
        this.container.appendChild(this.listContainer);
        // #63: an admin's setup steps still open after the first sync (guide matching, pairing), as a banner on top.
        if (!searchTerm && typeof FirstRun !== 'undefined' && FirstRun.isAdmin()) {
            this.firstRun ||= new FirstRun({ onSynced: () => this.reloadAfterFirstSync() });
            this.firstRun.banner(this.container);
        }

        // Add loader element at bottom
        this.loader = document.createElement('div');
        this.loader.className = 'batch-loader';
        this.loader.innerHTML = '<span class="state-block-spinner" aria-hidden="true"></span>';
        this.loader.style.opacity = '0'; // Hide initially
        this.container.appendChild(this.loader);

        // Render initial batches - load just enough to fill visible area + buffer
        const maxInitialBatches = 2;
        for (let i = 0; i < maxInitialBatches; i++) {
            if (this.currentBatch * this.batchSize >= this.sortedGroups.length) break;
            this.renderNextBatch();
        }

        // Start observing loader for additional batches
        this.observer.observe(this.loader);
        this.restoreFocus(focus);
    }

    /** W2: what has keyboard focus in the list, by identity. Null when none. */
    focusIdentity(el = typeof document !== 'undefined' ? document.activeElement : null) {
        if (!el || !this.container || !this.container.contains(el)) return null;
        const tab = el.getAttribute && el.getAttribute('data-gr-tab');
        if (tab) return { tab };
        const groupIndex = (g) => (this.sortedGroups || []).indexOf(g);
        const header = el.closest('.group-header');
        if (header) return { group: header.dataset.group, groupIndex: groupIndex(header.dataset.group) };
        const item = el.closest('.channel-item');
        if (!item) return null;
        return { sourceId: item.dataset.sourceId, channelId: item.dataset.channelId, group: item.dataset.renderGroup,
            groupIndex: groupIndex(item.dataset.renderGroup), part: el.closest('.favorite-btn') ? 'favourite' : 'channel' };
    }

    /**
     * F5 (0246): groups are drawn in batches (renderNextBatch, as the list scrolls). The group the
     * focus belongs to may be past the first ones, so its batch is drawn now - or nothing could
     * take the focus back.
     */
    renderThroughGroup(groupName) {
        const index = (this.sortedGroups || []).indexOf(groupName);
        if (index < 0) return false;
        while (this.currentBatch * this.batchSize <= index && this.currentBatch * this.batchSize < this.sortedGroups.length) {
            this.renderNextBatch();
        }
        return true;
    }

    /**
     * W2: focus the same channel in the same group (else in any group it is now in), else its
     * group's header; F5: else (that group gone too) the header now at its old place.
     */
    restoreFocus(id) {
        if (!id || !this.container) return;
        const q = (v) => String(v).replace(/["\\]/g, '\\$&');
        let target = null;
        if (id.tab) target = this.container.querySelector(`[data-gr-tab="${q(id.tab)}"]`);
        if (id.channelId !== undefined) {
            const base = `.channel-item[data-source-id="${q(id.sourceId)}"][data-channel-id="${q(id.channelId)}"]`;
            const find = () => this.container.querySelector(`${base}[data-render-group="${q(id.group)}"]`) || this.container.querySelector(base);
            let item = find();
            if (!item) {
                // Its group (or, if it moved, the first group listing it now) has not been drawn yet.
                const home = (this.groupedChannels && this.groupedChannels[id.group]
                    && this.groupedChannels[id.group].some(c => String(c.sourceId) === id.sourceId && String(c.id) === id.channelId)) ? id.group
                    : (this.sortedGroups || []).find(g => (this.groupedChannels[g] || []).some(c => String(c.sourceId) === id.sourceId && String(c.id) === id.channelId));
                if (home && this.renderThroughGroup(home)) item = find();
            }
            if (item) target = item.querySelector(id.part === 'favourite' ? '.favorite-btn' : '.channel-info');
        }
        if (!target && id.group !== undefined) {
            this.renderThroughGroup(id.group);
            target = this.container.querySelector(`.group-header[data-group="${q(id.group)}"]`);
        }
        if (!target && Number.isInteger(id.groupIndex) && id.groupIndex >= 0 && (this.sortedGroups || []).length) {
            const fallback = this.sortedGroups[Math.min(id.groupIndex, this.sortedGroups.length - 1)];
            this.renderThroughGroup(fallback);
            target = this.container.querySelector(`.group-header[data-group="${q(fallback)}"]`);
        }
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }

    /**
     * Render next batch of groups
     */
    renderNextBatch() {
        const start = this.currentBatch * this.batchSize;
        const end = start + this.batchSize;
        const groupsToRender = this.sortedGroups.slice(start, end);

        if (groupsToRender.length === 0) {
            // No more groups
            this.loader.style.display = 'none';
            return;
        }

        this.loader.style.opacity = '1';
        let html = '';

        for (const groupName of groupsToRender) {
            const channels = this.groupedChannels[groupName];
            if (!channels || channels.length === 0) continue;

            const isFavoritesGroup = groupName === 'Favorites';

            // Default new groups to collapsed (except Favorites)
            if (!isFavoritesGroup && !this.collapsedGroups.has(groupName) && !this._userExpandedGroups?.has(groupName)) {
                this.collapsedGroups.add(groupName);
            }

            html += `
        <div class="channel-group">
          <div class="group-header ${this.collapsedGroups.has(groupName) ? 'collapsed' : ''} ${isFavoritesGroup ? 'favorites-group' : ''}" data-group="${UI.escape(groupName)}"
               role="button" tabindex="0" data-key-activate aria-expanded="${!this.collapsedGroups.has(groupName)}">
            <span class="group-toggle">${Icons.chevronDown}</span>
            <span class="group-name">${UI.escape(groupName === 'Favorites' ? 'Favourites' : groupName)}</span>
            <span class="group-count">${channels.length}</span>
          </div>
          <div class="group-channels">
      `;

            // Skip rendering channel items if group is collapsed (major performance optimization)
            // Channels will be rendered when user expands the group
            if (!this.collapsedGroups.has(groupName)) {
                html += this.groupChannelsHtml(groupName);
            }
            html += '</div></div>';
        }

        // Append to list container
        const tempDiv = document.createElement('div');
        tempDiv.innerHTML = html;

        while (tempDiv.firstElementChild) {
            const groupEl = tempDiv.firstElementChild;
            this.attachGroupListeners(groupEl);
            this.listContainer.appendChild(groupEl);
        }

        this.currentBatch++;

        // Hide loader if we might be done (next batch check will confirm)
        if (end >= this.sortedGroups.length) {
            this.loader.style.display = 'none';
        }
    }

    /** The rows of one group, each tied to its entry in renderedChannels. */
    groupChannelsHtml(groupName) {
        const channels = this.groupedChannels[groupName] || [];
        const playingRid = this.playingRenderId();
        let html = '';
        for (const channel of channels) {
            const rendered = this._renderedByKey?.get(`${groupName}\u0000${channel.sourceId}:${channel.id}`);
            html += this.channelItemHtml(channel, {
                isActive: this.isCurrent(channel),
                isPlaying: !!(playingRid && rendered && rendered._renderId === playingRid),
                isNavActive: !!(this.currentRenderId && rendered && rendered._renderId === this.currentRenderId),
                renderId: rendered?._renderId || '',
                renderGroup: groupName
            });
        }
        return html;
    }

    /** Codex 9: the player's lifecycle says what plays (a channel) or that nothing does (null: idle, stopped, Resume). */
    setPlaying(channel) {
        // Codex r2: the stable identity too: a playlist refresh may give the position ids (pos_N) to other channels
        this.playingChannel = channel && channel.id !== undefined ? { sourceId: channel.sourceId, stableId: channel.stableId || null, id: channel.id } : null;
        this.markPlayingRow();
        this.syncWatching();
    }

    /** Codex r3/r4: the player gave up or was stopped (Stop, a declined takeover or cancel, a terminal failure): no game
     *  is requested or watched any more. */
    playEnded() {
        const g = this.games;
        // Codex r5: what ended (the game asked for or watched, with its snapshot), for Try again to ask for again
        const ended = g ? (g.requested ? { ...g.requested } : (g.gameId && g.watching ? { id: g.gameId, channel: g.watching.channel, game: g.watching.game } : null)) : null;
        if (g) { g.requested = null; g.watching = null; g.gameId = null; }
        this.setPlaying(null);
        if (g) this.renderGames();
        return ended;
    }

    isPlaying(channel) {
        const p = this.playingChannel;
        if (!p || !channel || String(p.sourceId) !== String(channel.sourceId)) return false;
        if (p.stableId && channel.stableId) return String(p.stableId) === String(channel.stableId);
        return String(p.id) === String(channel.id); // no stable identity on one side: the bare id
    }

    /** The one row marked as playing: the row chosen, if it is the playing channel's; else that channel's first row. */
    playingRenderId() {
        return this.playingRenderIds()[0] || null;
    }

    /** The playing channel's rows in the order they are wanted for the mark (see playingRenderId). */
    playingRenderIds() {
        if (!this.playingChannel) return [];
        const rows = (this.renderedChannels || []).filter(c => this.isPlaying(c));
        // Codex 5 (sign-off): a row that shows (its group open), the selected one or the selected group's first
        const open = rows.filter(c => !(this.collapsedGroups && this.collapsedGroups.has(c._renderGroup)));
        const order = [
            ...open.filter(c => this.currentRenderId && c._renderId === this.currentRenderId),
            ...open.filter(c => this.currentRenderGroup && c._renderGroup === this.currentRenderGroup),
            ...open, ...rows.filter(c => c._renderId === this.currentRenderId), ...rows];
        return [...new Set(order.map(c => c._renderId))];
    }

    /** Put the playing glyph and aria-current on that one row in place (no redraw); none while nothing plays. */
    markPlayingRow() {
        if (!this.container) return;
        for (const el of this.container.querySelectorAll('.channel-item.is-playing')) {
            el.classList.remove('is-playing');
            el.querySelector('.channel-info')?.removeAttribute('aria-current');
        }
        // Codex r3: reconciled against the rows on screen: the first wanted row that is drawn
        let el = null;
        for (const rid of this.playingRenderIds()) {
            el = this.container.querySelector(`.channel-item[data-render-id="${rid}"]`);
            if (el) break;
        }
        if (el) {
            el.classList.add('is-playing');
            el.querySelector('.channel-info')?.setAttribute('aria-current', 'true');
        }
    }

    isCurrent(channel) {
        return !!this.currentChannel && this.currentChannel.id === channel.id
            && String(this.currentChannel.sourceId) === String(channel.sourceId);
    }

    attachChannelListeners(item) {
        item.addEventListener('click', (e) => {
            if (e.target.closest('.favorite-btn')) return;
            this.selectChannel(item.dataset);
        });
        item.addEventListener('contextmenu', (e) => this.showContextMenu(e, 'channel', item.dataset));

        const favBtn = item.querySelector('.favorite-btn');
        if (favBtn) {
            favBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.toggleFavorite(parseInt(item.dataset.sourceId), item.dataset.channelId);
            });
        }
    }

    attachGroupListeners(groupEl) {
        const header = groupEl.querySelector('.group-header');
        if (header) {
            header.addEventListener('click', () => {
                const groupName = header.dataset.group;
                const isCollapsed = header.classList.contains('collapsed');

                header.classList.toggle('collapsed');
                header.setAttribute('aria-expanded', String(isCollapsed));
                this.toggleGroup(groupName);

                // If expanding, render channels if they weren't rendered initially
                if (isCollapsed) {
                    const channelsContainer = groupEl.querySelector('.group-channels');
                    if (channelsContainer && channelsContainer.children.length === 0) {
                        this.renderGroupChannels(groupName, channelsContainer);
                    }
                }
                this.markPlayingRow(); // the playing mark moves to a row that shows
            });
            header.addEventListener('contextmenu', (e) => this.showContextMenu(e, 'group', header.dataset));
        }

        groupEl.querySelectorAll('.channel-item').forEach(item => this.attachChannelListeners(item));
    }

    /**
     * Render channels for a specific group (called when expanding a collapsed group)
     */
    renderGroupChannels(groupName, container) {
        const channels = this.groupedChannels[groupName];
        if (!channels || channels.length === 0) return;

        container.innerHTML = this.groupChannelsHtml(groupName);
        container.querySelectorAll('.channel-item').forEach(item => this.attachChannelListeners(item));
    }

    /** #63: the first sync finished while the first-run checklist was up: list the channels it brought. */
    async reloadAfterFirstSync() {
        await this.loadSources();
        await this.loadChannels();
    }

    /**
     * Load sources into dropdown
     */
    async loadSources() {
        try {
            this.sources = await API.sources.getAll();
            this.sourceSelect.innerHTML = '<option value="">All providers</option>';

            const xtreamSources = this.sources.filter(s => s.type === 'xtream' && s.enabled);
            const m3uSources = this.sources.filter(s => s.type === 'm3u' && s.enabled);

            if (xtreamSources.length > 0) {
                const optgroup = document.createElement('optgroup');
                optgroup.label = 'Xtream';
                xtreamSources.forEach(s => {
                    const option = document.createElement('option');
                    option.value = `xtream:${s.id}`;
                    option.textContent = s.name;
                    optgroup.appendChild(option);
                });
                this.sourceSelect.appendChild(optgroup);
            }

            if (m3uSources.length > 0) {
                const optgroup = document.createElement('optgroup');
                optgroup.label = 'M3U';
                m3uSources.forEach(s => {
                    const option = document.createElement('option');
                    option.value = `m3u:${s.id}`;
                    option.textContent = s.name;
                    optgroup.appendChild(option);
                });
                this.sourceSelect.appendChild(optgroup);
            }
        } catch (err) {
            console.error('Error loading sources:', err);
        }
    }

    /**
     * A library row as the channel object the web app passes around. `id` is the
     * bare library id, which is what resolve, favourites and recordings take.
     */
    fromLibraryRow(row, categoryNames, sourceTypes) {
        return {
            id: row.id,
            streamId: row.id,
            sourceId: row.sourceId,
            sourceType: sourceTypes.get(Number(row.sourceId)) || 'm3u',
            stableId: row.stableId || null,
            number: row.number ?? null,
            name: row.name,
            tvgId: row.tvgId || null,
            tvgLogo: row.logo || null,
            groupId: row.category,
            groupTitle: categoryNames.get(`${row.sourceId}:${row.category}`) || row.category || 'Uncategorized',
            now: row.now || null,
            next: row.next || null,
            // D-67 (#265): the server's measurement (C-X `measured` { label, fps }), the player's quality badge
            measured: row.measured && typeof row.measured === 'object' ? row.measured : null
        };
    }

    /**
     * Load channels (from all enabled sources, or the one selected)
     */
    async loadChannels() {
        // #292: the latest request wins. A load that finished after a newer one began is dropped, so a selection made
        // while a load was in flight is never ignored and the earlier load's rows are never drawn under it.
        const generation = this._loadGeneration = (this._loadGeneration || 0) + 1;
        const stale = () => generation !== this._loadGeneration;
        this.isLoading = true;
        this.currentRenderId = null; // Reset render tracking

        const sourceValue = this.sourceSelect.value;
        const onlySource = sourceValue ? sourceValue.split(':')[1] : null;

        try {
            UI.setState(this.container, 'loading', 'Loading channels…');

            const [categories, rows] = await Promise.all([
                API.library.categories(),
                API.library.allChannels(),
                this.loadFavorites()
            ]);
            if (stale()) return;

            const enabled = new Set(this.sources.filter(s => s.enabled).map(s => String(s.id)));
            const wanted = (sourceId) => (onlySource ? String(sourceId) === String(onlySource)
                : (enabled.size === 0 || enabled.has(String(sourceId))));

            this.categories = (categories || []).filter(c => wanted(c.sourceId));
            const categoryNames = new Map((categories || []).map(c => [`${c.sourceId}:${c.id}`, c.name]));
            const sourceTypes = new Map(this.sources.map(s => [Number(s.id), s.type]));
            // Codex r3: every enabled channel (Live games plays from these), and the ones the source filter shows
            this.libraryChannels = (rows || [])
                .filter(r => enabled.size === 0 || enabled.has(String(r.sourceId)))
                .map(r => this.fromLibraryRow(r, categoryNames, sourceTypes));
            this.channels = this.libraryChannels.filter(c => wanted(c.sourceId));

            this.render();
        } catch (err) {
            if (stale()) return;
            console.error('Error loading channels:', err);
            UI.setState(this.container, 'error', 'The channel list could not be loaded.', { run: () => this.loadChannels() });
        } finally {
            if (!stale()) this.isLoading = false;
        }
    }

    createChannelElement(channel, renderId = '') {
        const temp = document.createElement('div');
        temp.innerHTML = this.channelItemHtml(channel, { isActive: this.isCurrent(channel), renderGroup: 'Favorites', renderId });
        const div = temp.firstElementChild;
        this.attachChannelListeners(div);
        return div;
    }

    /**
     * Select and play a channel (`play: false` only selects it and scrolls it into view: the Resume offer)
     */
    async selectChannel(dataset, { play = true, game = null, channel: given = null } = {}) {
        // a game's channel may be outside the Channels view's source filter (Codex r3): the game passes it in
        const channel = this.findChannel(dataset.sourceId, dataset.channelId) || given;
        if (!channel) return;
        // #334: a channel chosen anywhere but the games list (the guide, search, the last channel) ends games mode
        if (this.games && play && !game) this.endGames();
        else if (this.games && game) {
            // the games list stays. Codex r3: this game is requested; it is "Watching" only once the player says its
            // channel plays (setPlaying), not before, and not after a decline, a failure or Stop
            this.currentChannel = channel; this.currentRenderId = null; this.currentRenderGroup = null;
            const asked = (this.games.front.games || []).find(x => x && x.id === game);
            this.games.requested = { id: game, channel: { sourceId: channel.sourceId, stableId: channel.stableId || null, id: channel.id },
                game: asked ? ChannelList.gameSnapshot(asked) : null }; // Codex r4: the snapshot as chosen
            this.renderGames();
            if (play && window.app?.player) window.app.player.play(channel, null);
            return;
        }

        this.currentChannel = channel;
        this.currentRenderId = dataset.renderId; // Track which visual instance is active
        this.currentRenderGroup = dataset.renderGroup; // Track which group the selection came from

        // Update active state in DOM
        this.container.querySelectorAll('.channel-item.active').forEach(el => {
            el.classList.remove('active');
            el.classList.remove('nav-active');
        });

        // Try to find specific render instance first
        let activeItem = this.currentRenderId
            ? this.container.querySelector(`[data-render-id="${this.currentRenderId}"]`) : null;

        // If not found in DOM, it might be in a future batch not yet rendered
        // Render batches until we find it or run out
        if (!activeItem && this.renderedChannels.length > 0 && this.sortedGroups) {
            let safety = 0;
            while (!activeItem && this.currentBatch * this.batchSize < this.sortedGroups.length && safety < 20) {
                this.renderNextBatch();
                if (this.currentRenderId) {
                    activeItem = this.container.querySelector(`[data-render-id="${this.currentRenderId}"]`);
                }
                safety++;
            }
        }

        // Fallback checks if still not found
        if (!activeItem) {
            const safeId = String(channel.id).replace(/"/g, '\\"');
            activeItem = this.container.querySelector(`[data-channel-id="${safeId}"][data-source-id="${channel.sourceId}"]`);
            // If we fell back to channel ID, update currentRenderId to match what we found
            if (activeItem && activeItem.dataset.renderId) {
                this.currentRenderId = activeItem.dataset.renderId;
            }
        }

        if (activeItem) {
            activeItem.classList.add('active');
            activeItem.classList.add('nav-active'); // Add specific class for navigation tracking
            this.markPlayingRow(); // Codex 9: the playing mark follows what plays (setPlaying), on the row chosen

            // Handle Group Expansion & Scrolling (Focus Mode)
            const groupHeader = activeItem.closest('.channel-group')?.querySelector('.group-header');
            if (groupHeader) {
                const groupName = groupHeader.dataset.group;

                // 1. Expand current group if needed
                if (this.collapsedGroups.has(groupName)) {
                    this.collapsedGroups.delete(groupName);
                    groupHeader.classList.remove('collapsed');
                    this.saveCollapsedState();
                }

                // 2. Collapse ALL other groups (Focus Mode). Not for a selection that only restores the last channel
                // (play: false, #320): that must not close the groups the person had open.
                if (play) {
                    document.querySelectorAll('.group-header').forEach(header => {
                        if (header !== groupHeader && !header.classList.contains('collapsed')) {
                            const otherGroup = header.dataset.group;
                            this.collapsedGroups.add(otherGroup);
                            header.classList.add('collapsed');
                        }
                    });
                }
                this.saveCollapsedState();
                this.markPlayingRow(); // after the groups opened and closed: a row that shows

                // 3. Scroll Group to Top
                setTimeout(() => {
                    groupHeader.scrollIntoView({ behavior: UI.scrollBehavior(), block: 'start' });
                    setTimeout(() => {
                        activeItem.scrollIntoView({ behavior: UI.scrollBehavior(), block: 'nearest' });
                    }, 50);
                }, 50);
            } else {
                activeItem.scrollIntoView({ behavior: UI.scrollBehavior(), block: 'nearest' });
            }
        }

        // Play: the player asks the server to resolve this channel by its source and
        // bare id (POST /api/playback/resolve). The web never holds a stream URL.
        if (play && window.app?.player) {
            window.app.player.play(channel, null);
        }
    }

    /** Where the current channel sits in renderedChannels, or -1. */
    currentRenderIndex() {
        if (!this.currentChannel || !this.renderedChannels || this.renderedChannels.length === 0) return -1;

        let currentIndex = -1;
        // Try to find by render ID first (strict visual order)
        if (this.currentRenderId) {
            currentIndex = this.renderedChannels.findIndex(c => c._renderId === this.currentRenderId);
        }
        // Fallback: Find matching channel, prioritizing same render group
        if (currentIndex === -1 && this.currentRenderGroup) {
            currentIndex = this.renderedChannels.findIndex(c =>
                this.isCurrent(c) && c._renderGroup === this.currentRenderGroup);
        }
        if (currentIndex === -1) {
            currentIndex = this.renderedChannels.findIndex(c => this.isCurrent(c));
        }
        return currentIndex;
    }

    selectRendered(index) {
        const ch = this.renderedChannels[index];
        this.selectChannel({
            channelId: ch.id,
            sourceId: ch.sourceId,
            renderId: ch._renderId, // Pass the unique render ID
            renderGroup: ch._renderGroup
        });
    }

    /**
     * Select next channel in the current list
     */
    selectNextChannel() {
        if (this.gamesShown()) { this.stepGame(1); return; }
        const currentIndex = this.currentRenderIndex();
        if (currentIndex === -1) return;
        this.selectRendered((currentIndex + 1) % this.renderedChannels.length);
    }

    /**
     * Select previous channel in the current list
     */
    selectPrevChannel() {
        if (this.gamesShown()) { this.stepGame(-1); return; }
        const currentIndex = this.currentRenderIndex();
        if (currentIndex === -1) return;
        this.selectRendered((currentIndex - 1 + this.renderedChannels.length) % this.renderedChannels.length);
    }

    /**
     * Visible channels in number order (the library lists only visible ones)
     */
    getVisibleChannels() {
        return this.channels;
    }
}

// Export
window.ChannelList = ChannelList;
