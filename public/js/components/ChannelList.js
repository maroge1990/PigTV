/**
 * The channels as the web app holds them, the one that plays, and the player's Channels list.
 *
 * 0121 (W2.1): reads /api/library - the same browsing API the Apple client uses -
 * instead of the Xtream-emulation routes. A channel is identified by its bare
 * library id (`pos_412`, or the provider stream id) plus its source; favourites
 * are matched on the channel's identity (stableId), so a channel listed in two
 * categories is one star. Only visible channels are listed (hiding is done in
 * Settings › Channels).
 *
 * Its other parts are in components/channels/, each added to ChannelList and loaded after this file by index.html:
 *   Favourites   the stars
 *   LiveGames    games mode (#334): the live games beside a game played from Sport
 */

class ChannelList {
    constructor() {
        this.container = document.getElementById('channel-list'); // the player's list (player/Card.js opens it)

        this.channels = [];            // every visible channel of the enabled providers, in number order
        this.categories = [];          // /api/library/categories, provider order
        this.favoriteKeys = new Set(); // Set<"sourceId:identity"> (see favKey)
        this.favoriteRows = [];        // /api/library/favourites rows, one per channel
        this.currentChannel = null;      // the channel asked for last
        this.playingChannel = null;      // Codex 9: the channel the player plays now, from its lifecycle (setPlaying)
        this.sources = [];
        this.isLoading = false;
        this.games = null;             // #334 (D-67): games mode, a game played from Sport ({ gameId, front, prefs })
        this.listOpen = false;         // the player shows the list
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
     * The channel chosen somewhere else (the guide, search, a saved one): by its `stableId` where it has one. An M3U id is a
     * line in the provider's list, so after an update it can be another channel's here or there (#657).
     */
    findChannel(sourceId, channelId, stableId = null) {
        const same = this.channels.filter(c => (stableId ? String(c.stableId) === String(stableId) : String(c.id) === String(channelId)) &&
            (sourceId === undefined || sourceId === null || sourceId === '' || String(c.sourceId) === String(sourceId)));
        return same.find(c => String(c.id) === String(channelId)) || same[0];
    }

    /** For App.openPlayer: the channels, read again when that one is not among those read before (#657). */
    async loadFor(sourceId, channelId, stableId = null) {
        if (!this.channels.length) await this.loadChannels();
        else if (!this.findChannel(sourceId, channelId, stableId)) await this.reload();
    }

    init() {
        // The now/next text is redrawn every 60 seconds, but only while the player is the page shown (LivePage
        // show/hide) and the tab is visible.
        document.addEventListener?.('visibilitychange', () => this.syncEpgRefreshTimer());
        if (!this.container) return;
        this.container.addEventListener('scroll', () => this.drawVisibleRows(), { passive: true });
        this.container.addEventListener('click', (e) => {
            const row = e.target?.closest?.('[data-channel-row]');
            if (row) this.chooseRow(Number(row.getAttribute('data-channel-row')));
        });
        this.container.addEventListener('keydown', (e) => this.moveInList(e));
    }

    /** The player is now the page shown (true) or no longer is (false). */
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

    /** What is on changed (the minute, or new guide data): the rows on screen say it. */
    updateVisibleEpgInfo() {
        this.clearProgramInfoCache();
        if (this.listOpen && !this.gamesShown()) this.drawVisibleRows(true);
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

    // ---------- the Channels list, above the player's card ----------

    /**
     * The channels in the order the list shows them and the keys step through: number order, each channel once (one
     * listed in two categories has one row), without the categories this account hides from its TV Guide.
     */
    getVisibleChannels() {
        const from = this.channels;
        if (this._visible && this._visible.from === from && this._visible.categories === this.categories) return this._visible.list;
        const hidden = new Set((this.categories || []).filter(c => c.hidden).map(c => `${c.sourceId}:${c.id}`));
        const seen = new Set();
        const list = (from || []).filter(c => {
            const key = this.favKey(c);
            if (seen.has(key) || hidden.has(`${c.sourceId}:${c.groupId}`)) return false;
            seen.add(key);
            return true;
        });
        this._visible = { from, categories: this.categories, list };
        return list;
    }

    /** The list is on screen (true: drawn at the channel playing) or not (false: nothing is kept drawn). */
    setListOpen(open) {
        this.listOpen = !!open;
        if (open) this.render({ arriving: true });
        else if (this.container && !this.games) this.container.replaceChildren?.();
    }

    /** Draw the list the player shows: the live games of a game played from Sport, else the channels. */
    render({ arriving = false } = {}) {
        if (this.games) { this.renderGames(); return; }
        if (!this.listOpen || !this.container) return;
        const list = this.getVisibleChannels();
        if (!list.length) {
            UI.setState(this.container, 'empty', 'No channels to show');
            return;
        }
        const top = this.container.scrollTop || 0;
        this.container.innerHTML = `<div class="pl-rows" style="height:${list.length * ChannelList.ROW}px"></div>`;
        this._drawn = null;
        if (arriving) {
            const at = Math.max(0, this.playingIndex());
            const room = this.container.clientHeight || 0;
            this.container.scrollTop = Math.max(0, at * ChannelList.ROW - Math.max(0, (room - ChannelList.ROW) / 2));
        } else this.container.scrollTop = top;
        this.drawVisibleRows(true);
    }

    /** Only the rows near the part on screen are in the page, however many channels there are. */
    drawVisibleRows(force = false) {
        const box = this.container?.querySelector?.('.pl-rows');
        if (!box || this.games) return;
        const list = this.getVisibleChannels();
        const from = Math.max(0, Math.floor((this.container.scrollTop || 0) / ChannelList.ROW) - 4);
        const to = Math.min(list.length, from + Math.ceil((this.container.clientHeight || 440) / ChannelList.ROW) + 9);
        if (!force && this._drawn && this._drawn.from === from && this._drawn.to === to) return;
        this._drawn = { from, to };
        const focused = Number(document.activeElement?.getAttribute?.('data-channel-row') ?? NaN);
        const held = !Number.isNaN(focused) || document.activeElement === this.container;
        let html = '';
        for (let i = from; i < to; i++) html += this.channelRowHtml(list[i], i);
        box.innerHTML = html;
        if (focused >= from && focused < to) this.focusRow(focused);
        else if (held) this.container.focus?.({ preventScroll: true }); // scrolled away from it: the list keeps the keys
    }

    /** One channel: its logo (its name where there is none), the name with a ★ for a favourite, and what is on. */
    channelRowHtml(channel, index) {
        const e = UI.escape, name = e(channel.name), favourite = this.isFavouriteKey(this.favKey(channel));
        const programme = e(this.getProgramInfo(channel) || '');
        return `<button type="button" class="pl-row${favourite ? ' fol' : ''}" style="top:${index * ChannelList.ROW}px" data-channel-row="${index}"`
            + `${this.isPlaying(channel) ? ' aria-current="true"' : ''} aria-label="${[`Watch ${name}`, favourite ? 'favourite' : '', programme].filter(Boolean).join(', ')}">`
            + ChannelList.tileHtml(channel)
            + `<span class="pl-row-text"><span class="pl-row-1"><span>${name}</span>${favourite ? '<span class="star" aria-hidden="true">★</span>' : ''}</span>`
            + `<span class="pl-row-2">${programme}</span></span></button>`;
    }

    playingIndex() {
        return this.getVisibleChannels().findIndex(c => this.isPlaying(c));
    }

    chooseRow(index) {
        const channel = this.getVisibleChannels()[index];
        if (!channel) return;
        window.app?.player?.closeList?.();
        if (!this.isPlaying(channel)) this.selectChannel({ channelId: channel.id, sourceId: channel.sourceId });
    }

    focusRow(index) {
        this.container?.querySelector?.(`[data-channel-row="${index}"]`)?.focus?.({ preventScroll: true });
    }

    /** ↑ and ↓ in the open list move between its rows (channels or live games). */
    moveInList(e) {
        const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        e.stopPropagation(); // on the player ↑ and ↓ change the channel
        if (this.games) {
            const rows = [...this.container.querySelectorAll('[data-gr-game]')];
            rows[Math.min(rows.length - 1, Math.max(0, rows.indexOf(document.activeElement) + step))]?.focus?.();
            return;
        }
        const at = Number(e.target?.getAttribute?.('data-channel-row') ?? NaN);
        const next = Math.min(this.getVisibleChannels().length - 1, Math.max(0, (Number.isNaN(at) ? this.firstInView() - step : at) + step));
        const y = next * ChannelList.ROW, room = this.container.clientHeight || 0;
        if (y < this.container.scrollTop) this.container.scrollTop = y;
        else if (y + ChannelList.ROW > this.container.scrollTop + room) this.container.scrollTop = y + ChannelList.ROW - room;
        this.drawVisibleRows();
        this.focusRow(next);
    }

    /** The first whole row on screen: where the keys go on after the list was scrolled past the focused one. */
    firstInView() {
        return Math.ceil((this.container.scrollTop || 0) / ChannelList.ROW);
    }

    /** Codex 9: the player's lifecycle says what plays (a channel) or that nothing does (null: idle, stopped, Resume). */
    setPlaying(channel) {
        // Codex r2: the stable identity too: a playlist refresh may give the position ids (pos_N) to other channels
        this.playingChannel = channel && channel.id !== undefined ? { sourceId: channel.sourceId, stableId: channel.stableId || null, id: channel.id } : null;
        this.syncWatching();
        if (this.listOpen && !this.games) this.drawVisibleRows(true); // the ring follows what plays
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


    /** The channels were brought in or changed elsewhere (the first sync, Settings): read them again. */
    async reload() {
        await this.loadSources();
        await this.loadChannels();
    }

    /** The providers: whose channels are listed, and what kind each is. */
    async loadSources() {
        try {
            this.sources = await API.sources.getAll();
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

    /** Load the channels of every enabled provider. */
    async loadChannels() {
        // #292: the latest request wins: a load that finished after a newer one began is dropped.
        const generation = this._loadGeneration = (this._loadGeneration || 0) + 1;
        const stale = () => generation !== this._loadGeneration;
        this.isLoading = true;

        try {
            const [categories, rows] = await Promise.all([
                API.library.categories(),
                API.library.allChannels(),
                this.loadFavorites()
            ]);
            if (stale()) return;

            const enabled = new Set(this.sources.filter(s => s.enabled).map(s => String(s.id)));
            const wanted = (sourceId) => enabled.size === 0 || enabled.has(String(sourceId));

            this.categories = (categories || []).filter(c => wanted(c.sourceId));
            const categoryNames = new Map((categories || []).map(c => [`${c.sourceId}:${c.id}`, c.name]));
            const sourceTypes = new Map(this.sources.map(s => [Number(s.id), s.type]));
            this.channels = (rows || []).filter(r => wanted(r.sourceId)).map(r => this.fromLibraryRow(r, categoryNames, sourceTypes));

            this.loadFailed = false;
            this.render();
        } catch (err) {
            if (stale()) return;
            this.loadFailed = true; // what was loaded before stays; App.openPlayer asks
            console.error('Error loading channels:', err);
            if (this.listOpen && !this.games) UI.setState(this.container, 'error', 'The channel list could not be loaded.', { run: () => this.loadChannels() });
        } finally {
            if (!stale()) this.isLoading = false;
        }
    }

    /** Play a channel (`game`: as the feed of that live game, which keeps the games list). */
    async selectChannel(dataset, { game = null, channel: given = null } = {}) {
        const channel = this.findChannel(dataset.sourceId, dataset.channelId, dataset.stableId) || given;
        if (!channel) return;
        this.currentChannel = channel;
        // #334: a channel chosen anywhere but the games list (the guide, search, the last channel) ends games mode
        if (this.games && !game) this.endGames();
        else if (this.games) {
            // Codex r3: this game is requested; it is "Watching" only once the player says its channel plays (setPlaying),
            // not before, and not after a decline, a failure or Stop
            const asked = (this.games.front.games || []).find(x => x && x.id === game);
            this.games.requested = { id: game, channel: { sourceId: channel.sourceId, stableId: channel.stableId || null, id: channel.id },
                game: asked ? ChannelList.gameSnapshot(asked) : null }; // Codex r4: the snapshot as chosen
            this.renderGames();
        }
        // The player asks the server to resolve this channel by its source and
        // bare id (POST /api/playback/resolve). The web never holds a stream URL.
        window.app?.player?.play(channel, null);
    }

    /** The channel (or, for a game played from Sport, the live game) `delta` places from the one playing, round the end. */
    step(delta) {
        if (this.gamesShown()) { this.stepGame(delta); return; }
        const channels = this.getVisibleChannels();
        if (!channels.length || !this.currentChannel) return;
        const at = channels.findIndex(c => this.favKey(c) === this.favKey(this.currentChannel));
        const next = channels[at < 0 ? 0 : (at + delta + channels.length) % channels.length];
        this.selectChannel({ channelId: next.id, sourceId: next.sourceId });
    }
}

/** A row of the Channels list with the space under it, in pixels (css/player.css .pl-row). */
ChannelList.ROW = 70;

/** A channel's tile: its logo, or its name where it has none (or the logo does not load). */
ChannelList.tileHtml = (channel) => {
    const e = UI.escape, logo = channel.tvgLogo;
    return `<span class="pl-tile${logo ? '' : ' no-logo'}" aria-hidden="true"><b>${e(channel.name)}</b>`
        + `${logo ? `<img src="${e(logo)}" alt="" onerror="this.parentNode.classList.add('no-logo');this.remove()">` : ''}</span>`;
};

// Export
window.ChannelList = ChannelList;
