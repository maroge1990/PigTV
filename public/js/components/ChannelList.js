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

    /**
     * Codex r7: the channel with this identity in the library now (by source + stableId; the bare id may have been
     * recycled by a reorder). Null: its source is listed and the identity is not (gone). Undefined: nothing to tell.
     */
    currentListing(channel) {
        if (!channel || !channel.stableId) return undefined;
        const library = this.libraryChannels || this.channels || [];
        const source = library.filter(c => String(c.sourceId) === String(channel.sourceId));
        if (!source.length) return undefined;
        return source.find(c => c.stableId === channel.stableId) || null;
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
     * #276 (no Home page): with no favourites there is no Favourites group, so one hint above the groups says how
     * to get one. Empty once a favourite is in the list.
     */
    favouritesHintHtml() {
        if (this.getFavoriteChannels().length > 0) return '';
        const text = 'Open a group and select the heart beside a channel. It is added to Favourites at the top of this list.';
        return `<div class="favourites-hint"><span class="favourites-hint-icon" aria-hidden="true">${Icons.favoriteOutline}</span>`
            + UI.stateBlock('empty', text) + '</div>';
    }

    /** Channels of the favourites list that are in the loaded (source-filtered) list. */
    getFavoriteChannels() {
        const out = [];
        const seen = new Set();
        for (const row of this.favoriteRows) {
            const key = `${row.sourceId}:${row.stableId || row.id}`;
            if (seen.has(key)) continue;
            // The listing the channel list has, or any listing of the same channel.
            const channel = this.findChannel(row.sourceId, row.id)
                || this.channels.find(c => this.favKey(c) === key);
            if (channel) {
                seen.add(key);
                out.push(channel);
            }
        }
        const numberOf = (c) => (c.number === null || c.number === undefined ? Infinity : c.number);
        return out.sort((a, b) => numberOf(a) - numberOf(b) || String(a.name).localeCompare(String(b.name)));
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

    /** Codex r5: Try again on a failed game: the same game is pending again (Watching follows on `playing`). */
    resumeGame(ended, channel) {
        const g = this.games;
        if (!g || !ended || !ended.channel || !channel) return false;
        const same = String(ended.channel.sourceId) === String(channel.sourceId)
            && (ended.channel.stableId && channel.stableId ? ended.channel.stableId === channel.stableId : String(ended.channel.id) === String(channel.id));
        if (!same) return false;
        g.requested = { id: ended.id, channel: ended.channel, game: ended.game || null };
        this.renderGames();
        return true;
    }

    /** Codex r4: games mode is the view shown (not its Channels view): prev/next and channel keys step the games. */
    gamesShown() {
        return !!this.games && this.games.view !== 'channels';
    }

    /**
     * Codex r3: games mode's "Watching" follows what plays. The requested game becomes the one watched when its channel
     * plays (a snapshot of it is kept, so a feed that leaves it out still lists it); nothing playing, or another channel,
     * and no game is watched.
     */
    syncWatching() {
        const g = this.games;
        if (!g) return;
        const before = g.gameId;
        if (g.requested && this.isPlaying(g.requested.channel)) {
            // Codex r4: the snapshot was taken when the game was requested (the feed may have changed since)
            g.gameId = g.requested.id;
            g.watching = { channel: g.requested.channel, game: g.requested.game || null };
            g.requested = null;
        } else if (g.gameId && !(g.watching && this.isPlaying(g.watching.channel))) {
            // Codex r4: nothing (or something else) plays: the game is no longer watched, but stays asked for, so an
            // automatic reconnect of the same channel restores it. Stop, cancel and failure end it (playEnded).
            if (!g.requested && g.watching) g.requested = { id: g.gameId, channel: g.watching.channel, game: g.watching.game };
            g.gameId = null;
            g.watching = null;
        }
        if (g.gameId !== before) this.renderGames();
    }

    /** What is kept of the game watched: who and what, never its scores, status or clock. */
    static gameSnapshot(game) {
        return { id: game.id, title: game.title, league: game.league, sport: game.sport, session: game.session || null,
            followed: game.followed === true, competitors: (game.competitors || []).map(c => ({ name: c.name, logo: c.logo || null })),
            channels: (game.channels || []).map(c => ({ ...c })) };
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

    /**
     * Load favorites (one row per channel, from /api/library/favourites)
     */
    async loadFavorites() {
        try {
            const store = this.favStore();
            const asked = store ? store.beginFetch() : null;
            const rows = await API.library.favourites();
            if (store) {
                // Codex r6/r7: the shared store, reconciled with writes made since this was asked for (an answer older
                // than one already applied is dropped)
                store.applySnapshot(Array.isArray(rows) ? rows : [], asked);
                this.favoriteRows = store.list();
                this.favoriteKeys = store.keys();
                return;
            }
            this.favoriteRows = Array.isArray(rows) ? rows : [];
            this.favoriteKeys = new Set(this.favoriteRows.map(r => `${r.sourceId}:${r.stableId || r.id}`));
        } catch (err) {
            console.error('Error loading favourites:', err);
        }
    }

    /**
     * Check if channel is favorite
     */
    isFavorite(sourceId, channelId, given = null) {
        // Codex r5: the whole library (a Live games channel may be outside the source filter), else the channel given
        const channel = this.findLibraryChannel(sourceId, channelId) || given;
        const key = channel ? this.favKey(channel) : `${sourceId}:${channelId}`;
        const store = this.favStore();
        return store && store.loaded ? store.has(key) : this.favoriteKeys.has(key);
    }

    /** Codex r6: the shared favourites (favouriteStore.js), followed here for the stars and the Favourites group. */
    favStore() {
        if (typeof FavouriteStore === 'undefined') return null;
        const store = FavouriteStore.shared();
        if (this._favStore !== store) {
            this._favStore = store;
            store.subscribe((e) => this.onFavourite(e));
            store.addDirectory(() => this.libraryChannels || this.channels || []);
        }
        return store;
    }

    /** A change in the shared favourites: this list's stars, its Favourites group and the player's heart follow. */
    onFavourite(e) {
        const store = this._favStore;
        if (e.snapshot) {
            this.favoriteKeys = store.keys();
            this.favoriteRows = store.list();
            return;
        }
        const channel = (this.libraryChannels || this.channels || []).find(c => this.favKey(c) === e.key) || e.row;
        const was = this.favoriteKeys.has(e.key);
        if (e.on) this.favoriteKeys.add(e.key);
        else this.favoriteKeys.delete(e.key);
        this.setFavoriteButtons(e.key, e.on);
        if (channel && was !== e.on) this.updateFavoritesGroup(channel, e.on);
        window.app?.player?.updatePlayerActions?.();
    }

    /** Every star for this channel, in every group and listing. */
    setFavoriteButtons(key, isFavorite) {
        const safe = String(key).replace(/"/g, '\\"');
        document.querySelectorAll(`.channel-item[data-fav-key="${safe}"] .favorite-btn`).forEach(btn => {
            btn.classList.toggle('active', isFavorite);
            btn.innerHTML = isFavorite ? Icons.favorite : Icons.favoriteOutline;
            btn.title = isFavorite ? 'Remove from favourites' : 'Add to favourites';
            btn.setAttribute('aria-pressed', String(isFavorite));
        });
    }

    /**
     * Toggle favorite status
     */
    async toggleFavorite(sourceId, channelId, given = null) {
        const channel = this.findLibraryChannel(sourceId, channelId) || given;
        const store = this.favStore();
        if (!channel || !store) return false;
        try {
            await store.toggle(channel); // Codex r6: the one write path (shown at once, written one at a time)
            return true;
        } catch (err) {
            console.error('Error toggling favorite:', err);
            return false;
        }
    }

    /**
     * Update Favorites group in DOM and data
     */
    updateFavoritesGroup(channel, isAdded) {
        const key = this.favKey(channel);

        // 1. Update Data
        this.favoriteRows = this.favoriteRows.filter(r => `${r.sourceId}:${r.stableId || r.id}` !== key);
        if (isAdded) this.favoriteRows.push({ sourceId: channel.sourceId, id: channel.id, stableId: channel.stableId });
        if (!this.groupedChannels) return;
        // Codex r5: the Favourites group lists the source filter's channels only: one outside it has no row here
        if (!(this.channels || []).some(c => this.favKey(c) === key)) return;
        const favArray = this.getFavoriteChannels();
        this.groupedChannels['Favorites'] = favArray;

        // Codex r3: the render index follows the Favourites group, so the playing mark (and up/down) never points at
        // a row that is gone
        this.renderedChannels ||= [];
        const existing = this.renderedChannels.find(c => c._renderGroup === 'Favorites' && this.favKey(c) === key) || null;
        let rendered = null;
        if (isAdded && existing) {
            rendered = existing; // Codex r4: already listed: the same row and render id
        } else if (!isAdded) {
            this.renderedChannels = (this.renderedChannels || []).filter(c => !(c._renderGroup === 'Favorites' && this.favKey(c) === key));
            this._renderedByKey?.delete(`Favorites\u0000${channel.sourceId}:${channel.id}`);
        } else {
            rendered = { ...channel, _renderId: `rid_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`, _renderGroup: 'Favorites' };
            const lastFav = this.renderedChannels.reduce((at, c, i) => (c._renderGroup === 'Favorites' ? i : at), -1);
            this.renderedChannels.splice(lastFav + 1, 0, rendered);
            this._renderedByKey?.set(`Favorites\u0000${channel.sourceId}:${channel.id}`, rendered);
        }
        this.markPlayingRow(); // the Favourites row may be gone: the mark goes on a row still on screen

        // 2. Update DOM
        const groupHeader = this.listContainer?.querySelector('.group-header[data-group="Favorites"]');

        if (!groupHeader) {
            // The first favourite: the group has to be created, which a full render does.
            if (isAdded && favArray.length === 1) {
                this.render();
            }
            return;
        }

        const groupChannels = groupHeader.nextElementSibling; // .group-channels
        const countSpan = groupHeader.querySelector('.group-count');
        const safe = String(key).replace(/"/g, '\\"');
        const existingEl = groupChannels.querySelector(`.channel-item[data-fav-key="${safe}"]`);

        if (isAdded) {
            if (!existingEl) groupChannels.appendChild(this.createChannelElement(channel, rendered && rendered._renderId));
        } else if (existingEl) {
            existingEl.remove();
        }
        this.markPlayingRow(); // reconciled with the rows now on screen

        // Update count
        if (countSpan) countSpan.textContent = favArray.length;

        if (favArray.length === 0) {
            // The last favourite: redraw, so the hint takes the group's place.
            this.render();
        } else {
            groupHeader.classList.remove('hidden');
            groupHeader.style.display = '';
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

    /**
     * Show context menu
     */
    showContextMenu(e, type, data) {
        e.preventDefault();
        this.contextMenu.dataset.type = type;
        this.contextMenu.dataset.sourceId = data.sourceId || '';
        this.contextMenu.dataset.itemId = type === 'group' ? data.group : data.channelId;
        // Hiding changes the lineup for everyone, which only an admin may do.
        const hide = this.contextMenu.querySelector('[data-action="hide"]');
        if (hide) hide.style.display = window.app?.currentUser?.role === 'admin' ? '' : 'none';

        this.contextMenu.style.left = `${e.clientX}px`;
        this.contextMenu.style.top = `${e.clientY}px`;
        this.contextMenu.classList.add('active');
    }

    /**
     * Hide context menu
     */
    hideContextMenu() {
        this.contextMenu.classList.remove('active');
    }

    /**
     * Handle context menu action
     */
    async handleContextAction(e) {
        const action = e.target.dataset.action;
        const { type, sourceId, itemId } = this.contextMenu.dataset;

        switch (action) {
            case 'play':
                if (type === 'channel') {
                    await this.selectChannel({ channelId: itemId, sourceId });
                }
                break;
            case 'hide':
                if (type === 'channel') await this.hideChannel(sourceId, itemId);
                break;
        }

        this.hideContextMenu();
    }

    /** Hide a channel from the list, and offer to undo it: Undo shows the same channel again (API.channels.show). */
    async hideChannel(sourceId, itemId) {
        const same = (c) => c.id === itemId && String(c.sourceId) === String(sourceId);
        const index = this.channels.findIndex(same);
        const channel = this.channels[index];
        const source = this.sourceSelect.value;
        try {
            await API.channels.hide(parseInt(sourceId), 'channel', itemId);
        } catch (err) {
            console.error('Error hiding channel:', err);
            UI.toast(UI.errorText(err, 'Could not hide the channel.'), { kind: 'error' });
            return;
        }
        // The library lists only visible channels: drop it here too, from the view and (Codex r5) the whole library
        // Live games plays from, together.
        const libIndex = (this.libraryChannels || []).findIndex(same);
        const libChannel = libIndex >= 0 ? this.libraryChannels[libIndex] : null;
        const afterHide = this.channels.filter(c => !same(c));
        const libAfterHide = this.libraryChannels ? this.libraryChannels.filter(c => !same(c)) : this.libraryChannels;
        this.channels = afterHide;
        this.libraryChannels = libAfterHide;
        this.render();
        // Codex r6: a load asked for before the hide would bring the channel back: ask again (the older answer is dropped)
        if (this.isLoading) this.loadChannels();
        UI.toast('Channel hidden', { action: { label: 'Undo', run: async () => {
            await API.channels.show(parseInt(sourceId), 'channel', itemId);
            if (this.isLoading) { this.loadChannels(); return; } // Codex r6: an older load in flight: ask again
            if (channel && this.channels === afterHide && this.libraryChannels === libAfterHide && this.sourceSelect.value === source) {
                // Nothing changed since the hide (same list, same source filter): the row goes back where it was.
                this.channels.splice(Math.min(index, this.channels.length), 0, channel);
                if (libChannel && this.libraryChannels) this.libraryChannels.splice(Math.min(libIndex, this.libraryChannels.length), 0, libChannel);
                this.render();
            } else {
                // The list was replaced meanwhile (another source chosen): reload it for the current selection,
                // never put this row into someone else's list.
                await this.loadChannels();
            }
        } } });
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

    // ---------- #334 (D-67): games mode, the sidebar of a game played from Sport ----------

    /**
     * A game played from Sport: the sidebar lists the live games instead of the channels until a channel is chosen
     * elsewhere. `front` is the C-R answer, `prefs` the account's Hide scores choice as Sport read it ({ known, spoilerFree }).
     */
    startGames({ gameId, front, prefs, received }) {
        if (!front || !Array.isArray(front.games)) return;
        // Codex r3: the game asked for is requested; it is watched (gameId) once the player says its channel plays
        const asked = gameId ? front.games.find(x => x && x.id === gameId) : null;
        const ch = asked ? this.gameChannel(asked) : null;
        this.games = { gameId: null, requested: gameId ? { id: gameId, channel: ch ? { sourceId: ch.sourceId, stableId: ch.stableId || null, id: ch.id } : null,
            game: asked ? ChannelList.gameSnapshot(asked) : null } : null, watching: null, front,
            prefs: { known: !!(prefs && prefs.known), spoilerFree: !(prefs && prefs.spoilerFree === false) },
            received: Number.isFinite(received) ? received : Date.now(), dropped: new Set(), view: 'games' };
        this.scheduleGamesRefresh();
        this.render();
        this.syncWatching(); // already playing (a channel chosen before games mode began): watched at once
    }

    /** Back to the channels (`draw` false: the caller draws). */
    endGames(draw = true) {
        if (!this.games) return;
        clearTimeout(this.games.timer);
        clearTimeout(this.games.boundary);
        this.games = null;
        this.syncGamesSwitch();
        if (draw) this.render();
    }

    /** Hidden scores: the account's choice, or the answer's own spoilerFree (SportView.hidden, the Sport page's rule). */
    gamesHide() {
        const g = this.games;
        return !g || SportView.hidden({ known: g.prefs.known, preference: g.prefs.spoilerFree, answer: g.front.spoilerFree === true });
    }

    /**
     * The live games (live, a break, suspended, or on air), followed ones first; each part in the account's sport order
     * (rule 48: the order of the sports it follows), then the feed's order; the game playing stays listed.
     */
    liveGames(now = this.gamesNow()) {
        if (!this.games) return [];
        const front = this.games.front;
        // Codex r2: one airing snapshot (`now`): a game a channel airs now is listed even if its cached status is not
        // live yet; a competition under way is listed (saying why it cannot play); the game playing stays listed
        const keep = (id) => id === this.games.gameId || id === (this.games.requested && this.games.requested.id);
        const all = front.games.filter(g => g && !this.games.dropped.has(g.id)
            && (this.gameAiring(g, now) || SportView.showsLive(g) || keep(g.id)));
        // Codex r3: the feed left out the game still playing: its snapshot, disabled, no scores and no live marker
        const w = this.games.watching;
        if (this.games.gameId && w && w.game && !all.some(g => g.id === this.games.gameId)) all.push({ ...w.game, snapshot: true, status: 'unknown' });
        // Codex r6: the same for a game asked for again (Try again) while it buffers: its saved snapshot, not tunable here
        const r = this.games.requested;
        if (!this.games.gameId && r && r.game && !all.some(g => g.id === r.id)) all.push({ ...r.game, snapshot: true, status: 'unknown' });
        // Codex 8: the account's sport priority as the server sends it (sportOrder, rule 48); an answer without one falls
        // back to the followed sports in the answer's order (sports[], then any only a rail names)
        const order = [];
        const given = Array.isArray(front.sportOrder) && front.sportOrder.length ? front.sportOrder
            : [...(front.sports || []).map(x => x.sport || x.league), ...(front.rails || []).map(r => r.sport || r.league)];
        for (const s of given) if (s && !order.includes(s)) order.push(s);
        const rank = (g) => { const i = order.indexOf(g.sport || SportView.sportOf(g.league, null, front)); return i < 0 ? order.length : i; };
        const byOrder = (list) => list.map((g, i) => ({ g, i })).sort((a, b) => rank(a.g) - rank(b.g) || a.i - b.i).map(x => x.g);
        return [...byOrder(all.filter(g => g.followed === true)), ...byOrder(all.filter(g => g.followed !== true))];
    }

    /**
     * One game's row (D-85, Q7 C: the Sport row design, rule 47): both sides (badge or disc, the name, a star right after a
     * followed one, the score), then the status column: a red dot and the clock while live, and "League · channel" (or
     * "League · Watching" for the game playing). A followed game is tinted (S4); a recording is the rose mark in the
     * top-right corner (ring: set to record, filled: recording, rule 14). No row is selected (rule 26): the game playing
     * says so in words and aria-current. A long score shows its short part (SportView.splitScore); the label has it whole.
     */
    gameItemHtml(g, { active = false, hide = true, front = null, now = Date.now() } = {}) {
        const e = UI.escape, V = SportView;
        const rec = g.recording && g.recording.status ? g.recording : null;
        const recording = !!rec;
        // Codex 7: a Record rule waiting for the guide to list the game (C-R recordWhenListed) is the rose ring too
        const waiting = !rec && !!(g.recordWhenListed && g.recordWhenListed.ruleId != null);
        const snap = g.snapshot === true; // Codex r3: the game watched, left out by the feed: what is kept, no more
        const sc = recording || snap ? null : V.scores(g, front, hide);
        const two = Array.isArray(g.competitors) && g.competitors.length === 2;
        const names = ((front && front.follows) || []).map(f => f.name);
        const starred = g.followed === true ? V.followedSides(g, names) : [];
        let sides;
        if (two) {
            sides = g.competitors.map((c, i) => `<span class="gr-s">${V.badge(c.name, c.logo, 24, g.league)}<span class="gr-n">${e(c.name)}</span>`
                + `${starred.includes(i) ? V.star() : ''}<span class="gr-sc pig-amount">${sc ? e(V.splitScore(sc[i]).main) : ''}</span></span>`).join('');
        } else {
            sides = `<span class="gr-s one">${V.leagueBadge(g.league || '')}<span class="gr-n">${e(g.session ? `${g.title} · ${g.session}` : g.title)}</span>`
                + `${g.followed === true ? V.star() : ''}</span>`;
        }
        // Codex 6: the red dot and Play only when a channel airs it now (the click's check, on the server's clock); a
        // competition under way with no airing says why instead
        const airing = !snap && this.gameAiring(g, now);
        const live = airing;
        const clock = snap ? '' : V.cardClock(g, front, hide, !two);
        const best = g.channels && g.channels[0];
        const ev = best && !snap ? V.event(g) : null;
        const why = snap ? 'Not in the latest scores' : airing ? best.name
            : ev && ev.start <= now && now < ev.end && !this.gameChannel(g) ? 'Not in your channel list'
            : ev && ev.start > now ? `${best.name} at ${UI.time(ev.start)}`
                : ev && ev.end <= now ? 'Ended on your channels'
                    : g.availability === 'unavailable' ? 'Channel unavailable' : 'Not on your channels';
        // the game playing says Watching (aria-current); whether it can be chosen is the airing alone
        const where = active ? (airing ? 'Watching' : `Watching · ${why}`) : why;
        const detail = [g.league, where].filter(Boolean).join(' · ');
        const recWords = rec ? (rec.status === 'recording' ? 'Recording' : 'Set to record') : waiting ? 'Records when it’s listed' : '';
        const label = [g.title, recording ? recWords : (sc ? sc.join(' to ') : ''), waiting ? recWords : '', clock].filter(Boolean).join(', ');
        const mark = rec ? `<span class="gr-rec${rec.status === 'recording' ? ' on' : ''}" role="img" aria-label="${e(recWords)}"></span>`
            : waiting ? `<span class="gr-rec wait" role="img" aria-label="${e(recWords)}"></span>` : '';
        const playable = airing;
        return `<div class="gr-row${g.followed === true ? ' fol' : ''}" data-game-id="${e(g.id)}">`
            + `<button type="button" class="gr-b" id="gr-game-${e(g.id)}" data-gr-game="${e(g.id)}" aria-label="${e(playable ? `Play ${label}` : `${label}, ${where}`)}"`
            + `${playable ? '' : ' aria-disabled="true"'}${active ? ' aria-current="true"' : ''}>`
            + `<span class="gr-sides">${sides}</span>`
            + `<span class="gr-st"><span class="gr-1${live ? ' live' : ''}">${live ? '<span class="live-dot" aria-hidden="true"></span>' : ''}${e(clock)}</span>`
            + `<span class="gr-2">${e(detail)}</span></span>`
            + `</button>${mark}</div>`;
    }

    /** Draw the live games in the channel list's place: the Channels / Live games pills, the heading, the rows. */
    /** A game a channel airs now (the Sport page's Watch check on the server's clock, as playGame's). */
    gameAiring(g, now = this.gamesNow()) {
        // Codex r3: airs now and its channel is in the enabled library (not only the Channels view's source filter);
        // the draw and the click both ask this
        return !!g && g.snapshot !== true && SportView.action(g, now) === 'watch' && !!this.gameChannel(g);
    }

    /** A game's preferred channel (channels[0]) in the whole enabled library, by source and stable identity; or null. */
    gameChannel(g) {
        const best = g && Array.isArray(g.channels) ? g.channels[0] : null;
        if (!best) return null;
        const key = (c) => `${c.sourceId}:${c.stableId || c.id}`;
        return (this.libraryChannels || this.channels || []).find(c => key(c) === key(best)) || null;
    }

    /** Codex 5: the Channels / Live games switch, in both views of a games session; `view` is the one shown. */
    gamesTabsHtml(view) {
        const tab = (v, words) => `<button type="button" class="gr-tab${view === v ? ' is-selected' : ''}" id="gr-tab-${v}" data-gr-tab="${v}" aria-pressed="${view === v}">${words}</button>`;
        return `<div class="gr-tabs" role="group" aria-label="Show">${tab('channels', 'Channels')}${tab('games', 'Live games')}</div>`;
    }

    /** Show the games session as its live games or as the channels (the switch); the session goes on either way. */
    showGamesView(view) {
        if (!this.games || this.games.view === view) return;
        this.games.view = view;
        this.render();
    }

    /** Codex 5: what has keyboard focus in the games list, by identity (a tab, or a game and its place), or null. */
    gamesFocus(el = typeof document !== 'undefined' ? document.activeElement : null) {
        if (!el || !this.container || !this.container.contains(el) || !el.getAttribute) return null;
        const tab = el.getAttribute('data-gr-tab');
        if (tab) return { tab };
        const game = el.getAttribute('data-gr-game');
        if (game === null || game === undefined) return null;
        return { game, index: [...this.container.querySelectorAll('[data-gr-game]')].indexOf(el) };
    }

    /** Focus the same tab or game again after a redraw; a game gone: the row now at its place; else the shown tab. */
    restoreGamesFocus(f) {
        if (!f || !this.container) return;
        const q = (v) => String(v).replace(/["\\]/g, '\\$&');
        let target = f.tab ? this.container.querySelector(`[data-gr-tab="${q(f.tab)}"]`) : this.container.querySelector(`[data-gr-game="${q(f.game)}"]`);
        if (!target && f.game !== undefined) {
            const all = this.container.querySelectorAll('[data-gr-game]');
            if (all.length) target = all[Math.min(Math.max(f.index, 0), all.length - 1)];
        }
        if (!target) target = (document.getElementById('channel-mode-switch') || this.container).querySelector('.gr-tab.is-selected');
        if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }

    /**
     * Codex 5/3: the Channels / Live games switch, outside the list (#channel-mode-switch above #channel-list), so the
     * list's empty, loading and error states never take it away. Its tabs are updated in place, so focus stays on them.
     */
    syncGamesSwitch() {
        const el = typeof document !== 'undefined' ? document.getElementById('channel-mode-switch') : null;
        if (!el) return;
        if (!this.games) { el.hidden = true; el.innerHTML = ''; return; }
        const view = this.games.view === 'channels' ? 'channels' : 'games';
        const tabs = el.querySelectorAll('[data-gr-tab]');
        if (!tabs.length) el.innerHTML = this.gamesTabsHtml(view);
        for (const tab of tabs) {
            const on = tab.getAttribute('data-gr-tab') === view;
            tab.classList.toggle('is-selected', on);
            tab.setAttribute('aria-pressed', String(on));
        }
        el.hidden = false;
        if (!this._switchWired && el.addEventListener) {
            this._switchWired = true;
            el.addEventListener('click', (ev) => {
                const tab = ev.target && ev.target.closest ? ev.target.closest('[data-gr-tab]') : null;
                if (tab) this.showGamesView(tab.getAttribute('data-gr-tab'));
            });
        }
    }

    /** Codex 4: redraw the games at the next airing start or end the last answer knows, with or without a new feed. */
    scheduleGamesBoundary() {
        const g = this.games;
        if (!g) return;
        clearTimeout(g.boundary);
        g.boundary = null;
        const now = this.gamesNow();
        let next = Infinity;
        for (const x of g.front.games || []) {
            const ev = x && SportView.event(x);
            if (ev) for (const t of [ev.start, ev.end]) if (Number.isFinite(t) && t > now && t < next) next = t;
        }
        if (next === Infinity) return;
        g.boundary = setTimeout(() => { if (this.games === g) { g.boundary = null; this.renderGames(); } }, Math.min(next - now + 50, 2147483647));
    }

    renderGames() {
        if (!this.games || !this.container) return;
        this.syncGamesSwitch();
        this.scheduleGamesBoundary();
        if (this.games.view === 'channels') return; // the channels are shown: the next switch back draws the games
        const now = this.gamesNow(), games = this.liveGames(now), hide = this.gamesHide(), front = this.games.front;
        const focus = this.gamesFocus();
        this.firstRun?.stop?.();
        const live = games.filter(g => this.gameAiring(g, now)).length;
        let html = '<div class="channel-list-content live-games">'
            + `<h2 class="live-games-head"><b>Live games</b>${live ? `<span> · <span class="pig-amount">${live}</span> live</span>` : ''}</h2>`;
        if (!games.length) html += '<p class="live-games-empty">No games are live right now.</p>';
        for (const g of games) html += this.gameItemHtml(g, { active: g.id === this.games.gameId, hide, front, now });
        html += '</div>';
        this.container.innerHTML = html;
        this.restoreGamesFocus(focus);
        if (!this._gamesWired && this.container.addEventListener) {
            this._gamesWired = true;
            this.container.addEventListener('click', (ev) => {
                if (!this.games || !ev.target || !ev.target.closest) return;
                const row = ev.target.closest('[data-game-id]');
                if (!row) return;
                // Codex 4: the row may be drawn before an airing began or ended: check it now, not its drawn state
                const g = this.games.front.games.find(x => x && x.id === row.getAttribute('data-game-id'));
                if (g && !this.gameAiring(g)) {
                    UI.toast(`${g.title} isn’t on air on your channels now.`);
                    this.renderGames();
                    return;
                }
                this.playGame(row.getAttribute('data-game-id'));
            });
            // a badge whose logo does not load becomes its monogram disc, as on the Sport page
            this.container.addEventListener('error', (ev) => {
                const img = ev.target;
                if (!img || img.tagName !== 'IMG' || !img.classList?.contains('badge') || !img.closest?.('.live-games')) return;
                const disc = document.createElement('span');
                disc.className = `disc ${img.getAttribute('data-tone') || ''}`.trim(); disc.setAttribute('aria-hidden', 'true');
                disc.style.cssText = img.style.cssText;
                disc.textContent = img.getAttribute('data-mono') || '';
                img.replaceWith(disc);
            }, true);
        }
    }

    /** A games-list row chosen: its game's preferred channel (channels[0]), no picker; the list stays in games mode. */
    async playGame(id) {
        if (!this.games) return false;
        const g = this.games.front.games.find(x => x && x.id === id);
        const best = g && Array.isArray(g.channels) ? g.channels[0] : null;
        if (!best) { UI.toast('This game isn’t on your channels right now.'); return false; }
        // the list may be up to a minute old: its channel must still air the game now (the Sport page's Watch check,
        // on the server's clock), else nothing switches and the row goes
        if (SportView.action(g, this.gamesNow()) !== 'watch') {
            UI.toast(`${g.title} isn’t on air now.`);
            if (g.id !== this.games.gameId) { this.games.dropped.add(g.id); this.renderGames(); }
            return false;
        }
        const match = this.gameChannel(g);
        if (!match) { UI.toast('That channel isn’t in your channel list. Refresh the library and try again.'); return false; }
        this.closeDrawer(); // Codex r2: accepted: the phone drawer and its scrim close, as for a channel (app.js)
        await this.selectChannel({ sourceId: match.sourceId, channelId: match.id }, { game: g.id, channel: match });
        return true;
    }

    /** The phone channel drawer and its scrim, closed (a refused choice leaves them open). */
    closeDrawer() {
        if (typeof document === 'undefined' || !document.getElementById) return;
        document.getElementById('channel-sidebar')?.classList.remove('active');
        document.getElementById('channel-sidebar-overlay')?.classList.remove('active');
    }

    /** The server's now, moved on by the time since its answer came (as the Sport page's). */
    gamesNow() {
        const g = this.games;
        return g && Number.isFinite(g.front.now) ? g.front.now + Math.max(0, Date.now() - g.received) : Date.now();
    }

    /** Keyboard previous/next in games mode: the next game in the list, round the end. */
    stepGame(delta) {
        const games = this.liveGames();
        if (!games.length) return;
        const current = this.games.gameId || (this.games.requested && this.games.requested.id);
        const at = games.findIndex(g => g.id === current);
        // Codex r4: the next game in the order shown that can play now (the draw's and the click's check), wrapping at
        // most once; an unavailable neighbour is passed over
        const n = games.length, start = at < 0 ? (delta > 0 ? -1 : 0) : at, now = this.gamesNow();
        for (let k = 1; k <= n; k++) {
            const g = games[(((start + delta * k) % n) + n) % n];
            if (g.id !== current && this.gameAiring(g, now)) { this.playGame(g.id); return; }
        }
    }

    /** The scores and clocks move on: the front feed again every 60 s while games mode lasts and Live TV is shown. */
    scheduleGamesRefresh() {
        const g = this.games;
        if (!g) return;
        clearTimeout(g.timer);
        g.timer = setTimeout(async () => {
            if (this.games !== g) return;
            if (this._epgRefreshWanted !== false) {
                try {
                    const answer = await API.request('GET', '/sports/front');
                    if (this.games === g && answer && Array.isArray(answer.games)) { g.front = answer; g.received = Date.now(); g.dropped.clear(); this.renderGames(); }
                } catch { /* the last answer stays */ }
            }
            this.scheduleGamesRefresh();
        }, 60000);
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
