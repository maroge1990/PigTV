/**
 * The stars and the Favourites group.
 * One part of ChannelList (components/ChannelList.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<ChannelList>} */
const ChannelListFavourites = {
    /**
     * #276 (no Home page): with no favourites there is no Favourites group, so one hint above the groups says how
     * to get one. Empty once a favourite is in the list.
     */
    favouritesHintHtml() {
        if (this.getFavoriteChannels().length > 0) return '';
        const text = 'Open a group and select the heart beside a channel. It is added to Favourites at the top of this list.';
        return `<div class="favourites-hint"><span class="favourites-hint-icon" aria-hidden="true">${Icons.favoriteOutline}</span>`
            + UI.stateBlock('empty', text) + '</div>';
    },

    /** Channels of the favourites list that are in the loaded (source-filtered) list. */
    getFavoriteChannels() {
        const out = [];
        const seen = new Set();
        for (const row of this.favoriteRows) {
            const key = `${row.sourceId}:${row.stableId || row.id}`;
            if (seen.has(key)) continue;
            // Codex r8: a row with an identity matches only by source + stableId (its stored position may name another
            // channel since a reorder); a row without one by its position.
            const channel = row.stableId
                ? this.channels.find(c => String(c.sourceId) === String(row.sourceId) && c.stableId === row.stableId)
                : this.findChannel(row.sourceId, row.id);
            if (channel) {
                seen.add(key);
                out.push(channel);
            }
        }
        const numberOf = (c) => (c.number === null || c.number === undefined ? Infinity : c.number);
        return out.sort((a, b) => numberOf(a) - numberOf(b) || String(a.name).localeCompare(String(b.name)));
    },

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
    },

    /**
     * Check if channel is favorite
     */
    isFavorite(sourceId, channelId, given = null) {
        // Codex r5: the whole library (a Live games channel may be outside the source filter), else the channel given
        const channel = this.findLibraryChannel(sourceId, channelId) || given;
        const key = channel ? this.favKey(channel) : `${sourceId}:${channelId}`;
        const store = this.favStore();
        return store && store.loaded ? store.has(key) : this.favoriteKeys.has(key);
    },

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
    },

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
    },

    /** Every star for this channel, in every group and listing. */
    setFavoriteButtons(key, isFavorite) {
        const safe = String(key).replace(/"/g, '\\"');
        document.querySelectorAll(`.channel-item[data-fav-key="${safe}"] .favorite-btn`).forEach(btn => {
            btn.classList.toggle('active', isFavorite);
            btn.innerHTML = isFavorite ? Icons.favorite : Icons.favoriteOutline;
            btn.title = isFavorite ? 'Remove from favourites' : 'Add to favourites';
            btn.setAttribute('aria-pressed', String(isFavorite));
        });
    },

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
    },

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
        if (countSpan) countSpan.textContent = /** @type {any} */ (favArray.length);

        if (favArray.length === 0) {
            // The last favourite: redraw, so the hint takes the group's place.
            this.render();
        } else {
            groupHeader.classList.remove('hidden');
            groupHeader.style.display = '';
        }
    }
};
Object.assign(ChannelList.prototype, ChannelListFavourites);
