/**
 * Codex r6: the favourites, one store for the player, the Guide and its Channels list.
 *
 * - Keyed by source + stableId (the bare id only for a channel without one). The bare id the server is sent is the
 *   channel's current one, looked up when the write is made (a playlist reorder changes it, the stableId stays).
 * - Initialised by whichever surface's server answer arrives first. A later answer is reconciled: a channel with a
 *   write pending, or changed or confirmed since that answer was asked for, keeps its state here.
 * - Writes go one at a time per channel, until the server holds the last choice. A failed write puts back the last
 *   state the server confirmed.
 *
 * The surfaces keep their own sets for drawing and follow the store through subscribe().
 */
class FavouriteStore {
    static shared() {
        const scope = typeof window !== 'undefined' ? window : globalThis;
        if (!scope.__favouriteStore) scope.__favouriteStore = new FavouriteStore();
        return scope.__favouriteStore;
    }

    static key(channel) {
        return `${channel.sourceId}:${channel.stableId || channel.id}`;
    }

    constructor() {
        this.loaded = false;
        this.rows = new Map();        // key -> { sourceId, stableId, id }
        this.revision = 0;            // moves on with every change made or confirmed here
        this.changedAt = new Map();   // key -> the revision of its last change made or confirmed here
        this.writes = new Map();      // key -> { confirmed, desired, running, row }
        this.listeners = new Set();
        this.directories = new Set(); // () => channels: where a channel's current bare id is looked up
    }

    subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    addDirectory(fn) { this.directories.add(fn); return () => this.directories.delete(fn); }
    emit(event) { for (const fn of [...this.listeners]) { try { fn(event); } catch (err) { console.error('Favourites listener failed:', err); } } }

    has(channelOrKey) { return this.rows.has(typeof channelOrKey === 'string' ? channelOrKey : FavouriteStore.key(channelOrKey)); }
    keys() { return new Set(this.rows.keys()); }
    list() { return [...this.rows.values()].map(r => ({ ...r })); }

    /** Call before asking the server for the favourites; pass what it returns to applySnapshot with the answer. */
    beginFetch() {
        this.requests = (this.requests || 0) + 1;
        return { seq: this.requests, asOf: this.revision };
    }

    /**
     * The server's favourites, from the request `fetch` (beginFetch). Changes made or confirmed here since it was asked
     * for are kept; Codex r7: an answer to a request older than one already applied is dropped (false).
     */
    applySnapshot(rows, fetch = null) {
        const asOf = fetch ? fetch.asOf : -Infinity;
        if (fetch) {
            if (fetch.seq < (this.appliedSeq || 0)) return false;
            this.appliedSeq = fetch.seq;
        }
        const next = new Map();
        for (const r of rows || []) if (r) next.set(FavouriteStore.key(r), { sourceId: r.sourceId, stableId: r.stableId || null, id: r.id });
        const keepLocal = (key) => this.writes.has(key) || (this.changedAt.has(key) && this.changedAt.get(key) > asOf);
        const changes = [];
        for (const key of new Set([...this.rows.keys(), ...next.keys()])) {
            if (keepLocal(key)) continue;
            const was = this.rows.has(key), on = next.has(key);
            if (on) this.rows.set(key, next.get(key));
            else this.rows.delete(key);
            if (was !== on) changes.push({ key, on, row: on ? next.get(key) : null });
        }
        this.loaded = true;
        for (const c of changes) this.emit(c);
        this.emit({ snapshot: true });
        return true;
    }

    /**
     * The channel as the lineup lists it now, by source + stableId (else by bare id). Null: it had a stableId and its
     * source is listed without it (gone). Undefined: nothing to tell (no lineup loaded for that source).
     */
    locate(channel) {
        let listed = false;
        for (const dir of this.directories) {
            for (const c of dir() || []) {
                if (!c || String(c.sourceId) !== String(channel.sourceId)) continue;
                listed = true;
                if (channel.stableId ? c.stableId === channel.stableId : String(c.id) === String(channel.id)) return c;
            }
        }
        return listed && channel.stableId ? null : undefined;
    }

    toggle(channel, options) { return this.set(channel, !this.has(channel), options); }

    /**
     * Favourite the channel (on) or not. Shown at once; settles when the server holds the last choice for it, and
     * rejects if a write failed. `strict`: reject at once when the channel's identity is no longer in the lineup.
     */
    set(channel, on, { strict = false } = {}) {
        const key = FavouriteStore.key(channel);
        const found = this.locate(channel);
        if (strict && found === null) return Promise.reject(new Error('This channel is no longer in the lineup.'));
        const row = { sourceId: channel.sourceId, stableId: channel.stableId || null, id: (found || channel).id };
        let w = this.writes.get(key);
        if (!w) {
            w = { confirmed: this.has(key), desired: on, running: null, row };
            this.writes.set(key, w);
        }
        w.desired = on;
        w.row = row;
        this.local(key, on, row);
        if (!w.running) w.running = this.drain(key, w);
        return w.running;
    }

    local(key, on, row) {
        const was = this.rows.has(key);
        if (on) this.rows.set(key, { ...row });
        else this.rows.delete(key);
        this.changedAt.set(key, ++this.revision);
        if (was !== on) this.emit({ key, on, row });
    }

    async drain(key, w) {
        let failure = null;
        try {
            while (w.confirmed !== w.desired) {
                const target = w.desired;
                const now = this.locate(w.row);
                try {
                    if (now === null) throw new Error('This channel is no longer in the lineup.');
                    const id = (now || w.row).id; // the bare id at write time
                    // Codex r7: with the identity: the server writes the channel that has it now (or refuses)
                    if (target) await API.favorites.add(w.row.sourceId, id, 'channel', w.row.stableId);
                    else await API.favorites.remove(w.row.sourceId, id, 'channel', w.row.stableId);
                    w.confirmed = target;
                    this.changedAt.set(key, ++this.revision);
                } catch (err) {
                    failure = err;
                    w.desired = w.confirmed;
                    this.local(key, w.confirmed, w.row);
                }
            }
        } finally {
            this.writes.delete(key);
        }
        if (failure) throw failure;
    }
}

if (typeof window !== 'undefined') window.FavouriteStore = FavouriteStore;
