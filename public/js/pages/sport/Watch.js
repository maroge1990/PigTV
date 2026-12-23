/**
 * Watch, a game's recording, and the channel and quality pickers.
 * One part of SportsPage (pages/SportsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(SportsPage.prototype, {

    /** Play this game's recording in the Recordings player (from its start while it still records, never offering Go to live: the live edge of a finished game shows the result); nothing when there is none. */
    async playRecordingOf(g) {
        const token = this.lookup;
        let rows;
        try { rows = await API.recordings.getAll(); } catch (err) {
            if (token === this.lookup) UI.toast('The recordings could not be loaded.', { kind: 'error' });
            return undefined;
        }
        if (token !== this.lookup) return undefined; // an older answer never plays over a newer press
        const rec = SportsPage.recordingFor(rows, g);
        const recordings = this.app && this.app.pages && this.app.pages.recordings;
        if (!rec) {
            const over = { finished: 'has finished', cancelled: 'was cancelled', postponed: 'was postponed' }[g.status];
            UI.toast(over ? `${g.title} ${over}.` : 'This game isn’t on your channels right now.');
            return undefined;
        }
        if (!recordings || typeof recordings.play !== 'function') return undefined;
        return recordings.play(rec.id, { row: rec, ...(rec.status === 'recording' ? { watch: true, noLive: true } : {}) });
    },

    /** Play the game's best channel, found again in the channel list by its identity (never a stored position). */
    async watch(id, channelKey = null) {
        this.lookup++; // #345: a finished card's recording lookup still on its way never opens over a live watch
        const g = this.game(id), ev = g && SportView.event(g);
        // a chosen channel is judged on its own airing (#327: a details row), the best channel on the game's action; a
        // result or a next round plays nothing on any channel (Opus review of #327: the same check on both paths)
        const over = !ev || SportView.terminal(g) || SportView.isNextRound(g);
        if (over || (!channelKey && SportView.action(g, this.now()) !== 'watch')) { UI.toast('This game isn’t on your channels right now.'); return; }
        const key = (c) => `${c.sourceId}:${c.stableId || c.id}`;
        // "Watch on…": the chosen channel, while it still shows the game now
        const chosen = channelKey ? this.channelsOnAir(g).find(c => key(c) === channelKey) : ev.channel;
        if (!chosen) { UI.toast('That channel isn’t showing the game now.'); return; }
        try {
            const cl = this.app.channelList;
            // the player opens at once; closed, or opened for something else, while the channels load: nothing starts
            if (!await this.app.openPlayer(async () => { await cl.loadSources(); await cl.loadChannels(); })) return;
            const match = cl.channels.find(c => key(c) === key(chosen));
            if (!match) { this.app.leavePlayer(); UI.toast('That channel isn’t in your channel list. Refresh the library and try again.'); return; }
            // #334 (D-67): played from Sport, the player's list is the live games, until a channel is
            // chosen elsewhere; scores as this page shows them (hidden unless the account's choice was read as shown)
            if (cl.startGames) cl.startGames({ gameId: g.id, front: this.front, prefs: { known: this.prefs.known && this.mayShow, spoilerFree: this.prefs.spoilerFree }, received: this.received });
            await cl.selectChannel({ sourceId: match.sourceId, channelId: match.id }, { game: g.id });
        } catch (err) {
            console.warn('Sport: watch failed', err && err.message);
            UI.toast('The game could not be played. Try again.', { kind: 'error' });
        }
    },

    /** The channels airing a game now (its own times), for "Watch on…". */
    channelsOnAir(g) {
        const now = this.now();
        if (!SportView.event(g)) return [];
        // each on its own airing; a channel without times on the game's (never "always on air": Opus review of #327)
        return (g.channels || []).filter(c => { const a = this.airing(g, c); return a.start <= now && now < a.end; });
    }
});

Object.assign(SportsPage, {
    /** A channel's identity in the channel list (never a stored position). */
    channelKey(c) { return `${c.sourceId}:${c.stableId || c.id}`; }
});
