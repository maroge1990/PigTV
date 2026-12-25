/**
 * The stars.
 * One part of ChannelList (components/ChannelList.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(ChannelList.prototype, {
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
        const channel = this.findChannel(sourceId, channelId, given?.stableId) || given; // #657: its place may be another's by now
        return this.isFavouriteKey(channel ? this.favKey(channel) : `${sourceId}:${channelId}`);
    },

    isFavouriteKey(key) {
        const store = this.favStore();
        return store && store.loaded ? store.has(key) : this.favoriteKeys.has(key);
    },

    /** Codex r6: the shared favourites (favouriteStore.js), followed here for the stars. */
    favStore() {
        if (typeof FavouriteStore === 'undefined') return null;
        const store = FavouriteStore.shared();
        if (this._favStore !== store) {
            this._favStore = store;
            store.subscribe((e) => this.onFavourite(e));
            store.addDirectory(() => this.channels || []);
        }
        return store;
    },

    /** A change in the shared favourites: this list's stars and the player's follow. */
    onFavourite(e) {
        const store = this._favStore;
        if (e.snapshot) {
            this.favoriteKeys = store.keys();
            this.favoriteRows = store.list();
        } else {
            if (e.on) this.favoriteKeys.add(e.key);
            else this.favoriteKeys.delete(e.key);
        }
        if (this.listOpen && !this.games) this.drawVisibleRows(true);
        if (!e.snapshot) window.app?.player?.updatePlayerActions?.();
    },

    /**
     * Toggle favorite status
     */
    async toggleFavorite(sourceId, channelId, given = null) {
        const channel = this.findChannel(sourceId, channelId, given?.stableId) || given; // #657: its place may be another's by now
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
});
