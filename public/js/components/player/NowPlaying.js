/**
 * What is on: the bar on the other pages, the tab title, the system's media controls, and the offer to resume.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
    // ---- #321: the Now playing bar, on the other pages while a stream plays that the browser can't float ----

    initNowPlayingBar() {
        const live = document.getElementById('now-playing-bar-live');
        const stop = document.getElementById('now-playing-bar-stop');
        live?.addEventListener('click', () => { if (window.app && typeof window.app.navigateTo === 'function') window.app.navigateTo('live'); });
        stop?.addEventListener('click', () => this.userStop());
        this.renderNowPlayingBar();
    },

    /** LivePage says whether the player is out of sight (another page shows): the bar shows while something plays there. */
    setAway(away) {
        this._away = !!away;
        if (!away) this._keepPlaying = false;
        this.renderNowPlayingBar();
    },

    renderNowPlayingBar() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        const bar = document.getElementById('now-playing-bar');
        if (!bar) return;
        const channel = this.currentChannel;
        const show = !!(this._away && !this.floating() && (this._playing || this._reconnecting) && channel);
        bar.classList.toggle('hidden', !show);
        if (document.body && document.body.classList) document.body.classList.toggle('has-now-playing-bar', show);
        if (!show) return;
        const name = document.getElementById('now-playing-bar-channel');
        const programme = document.getElementById('now-playing-bar-programme');
        if (name) name.textContent = channel.name || channel.tvgName || 'Live TV';
        if (programme) programme.textContent = this._reconnecting ? 'Reconnecting…' : (this._programmeTitle || '');
    },

    /**
     * Now/next for the current channel: the guide's loaded window (0121:
     * /api/library/guide), else the channel row's own now/next. Said again when that ends or the next begins (#659).
     */
    async fetchEpgData(channel) {
        clearTimeout(this._programmeTimer);
        if (!channel) return;
        try {
            const now = Date.now();
            const programmes = window.app?.epgGuide?.getProgrammesFor?.(channel) || [];
            const current = programmes.find(p => p.startMs <= now && p.stopMs > now)
                || [channel.now, channel.next].filter(p => p && p.startTime <= now && p.endTime > now)
                    .map(p => ({ title: p.title, start: p.startTime, stop: p.endTime, description: '' }))[0];
            const times = current ? [current.stopMs ?? current.stop] : [...programmes.map(p => p.startMs), channel.next?.startTime];
            this.sayAgainAt(channel, Math.min(...times.filter(t => t > now)));
            if (!current) {
                this.updateNowPlaying(channel, null);
                return;
            }
            this.updateNowPlaying(channel, {
                current: {
                    title: current.title,
                    start: new Date(current.startMs ?? current.start),
                    stop: new Date(current.stopMs ?? current.stop),
                    description: current.description || ''
                }
            });
        } catch (err) {
            console.log('EPG data not available:', err.message);
        }
    },

    /** The next programme begins at `at` (ms; Infinity: not known): what is on is read again then, while this channel plays. */
    sayAgainAt(channel, at) {
        if (!Number.isFinite(at)) return;
        // a moment later, so that it has begun; a day at most, as a timer cannot wait for ever
        this._programmeTimer = setTimeout(() => {
            if (this._playing && this.currentChannel === channel) this.fetchEpgData(channel);
        }, Math.min(at - Date.now() + 500, 24 * 3600 * 1000));
    },

    /**
     * What is on changed: the card, the bar and the system's media controls say it
     */
    updateNowPlaying(channel, epgData = null) {
        this._programmeTitle = epgData && epgData.current ? String(epgData.current.title || '') : '';
        this.drawCard();
        this.updateMediaSession(channel, epgData);
        this.renderNowPlayingBar();
    },

    // ---- #320: remember the last channel, the tab title, Media Session ----

    /** Where this browser keeps the last channel: per signed-in user, so two people on one browser do not share it. */
    lastChannelKey() {
        const user = window.app && window.app.currentUser;
        const who = user && (user.id ?? user.username);
        return who === undefined || who === null ? null : `pigtv_last_channel:${who}`;
    },

    rememberChannel(channel) {
        const key = this.lastChannelKey();
        if (!key || !channel) return;
        try {
            localStorage.setItem(key, JSON.stringify({ sourceId: channel.sourceId, id: channel.id, stableId: channel.stableId }));
        } catch (err) { /* storage may be blocked: the channel is simply not remembered */ }
    },

    recallChannel() {
        const key = this.lastChannelKey();
        if (!key) return null;
        try {
            const saved = JSON.parse(localStorage.getItem(key));
            return saved && saved.id !== undefined && saved.sourceId !== undefined ? saved : null;
        } catch (err) { return null; }
    },

    /**
     * The page went away with a channel playing (a reload, the tab closed): the next start offers it, once, over whichever
     * page opens. Never plays by itself: that would open a provider connection nobody asked for.
     */
    rememberForReload(channel) {
        const key = this.lastChannelKey();
        if (!key || !channel) return;
        try {
            sessionStorage.setItem('pigtv_was_watching', JSON.stringify({ key, sourceId: channel.sourceId, id: channel.id, stableId: channel.stableId, name: channel.name || channel.tvgName || '' }));
        } catch (err) { /* storage may be blocked: nothing is offered */ }
    },

    offerAfterReload() {
        let saved = null;
        try {
            saved = JSON.parse(sessionStorage.getItem('pigtv_was_watching'));
            sessionStorage.removeItem('pigtv_was_watching');
        } catch (err) { return; }
        if (!saved || saved.key !== this.lastChannelKey() || this._playing) return;
        UI.toast(`Last watched: ${saved.name}`, { action: { label: 'Resume', run: () => this.watchAgain(saved) } });
    },

    async watchAgain(saved) {
        const app = window.app, list = app.channelList;
        try { if (!(await app.openPlayer(() => list.loadFor(saved.sourceId, saved.id, saved.stableId)))) return undefined; } catch (err) { return UI.toast('The channels could not be loaded. Try again.', { kind: 'error' }); }
        if (list.findChannel(saved.sourceId, saved.id, saved.stableId)) return list.selectChannel({ sourceId: saved.sourceId, channelId: saved.id, stableId: saved.stableId });
        UI.toast('That channel isn’t in your channel list any more.', { kind: 'error' });
        return app.leavePlayer();
    },

    /** The remembered channel, if it is still in the line-up. */
    savedChannel() {
        const saved = this.recallChannel();
        const list = window.app && window.app.channelList;
        return (saved && list && list.findChannel(saved.sourceId, saved.id, saved.stableId)) || null;
    },

    offerResumeFor(channel) {
        this._resumeChannel = channel;
        this.renderIdleOverlay();
    },

    /** What the player area says while nothing plays. */
    renderIdleOverlay() {
        const content = this.overlay && this.overlay.querySelector('.overlay-content');
        if (!content) return;
        const channel = this._resumeChannel;
        if (!channel) {
            // On its way: the channels are being read, or the channel asked for is about to start
            content.innerHTML = '<div class="loading-spinner" role="status" aria-label="Loading"></div>';
            return;
        }
        const p = document.createElement('p');
        p.textContent = `Last watched: ${channel.name || channel.tvgName || 'Unknown channel'}`;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-primary player-resume-btn';
        button.textContent = 'Resume';
        button.setAttribute('aria-label', `Resume ${channel.name || channel.tvgName || 'the last channel'}`);
        button.addEventListener('click', () => this.resume());
        content.replaceChildren();
        content.appendChild(p);
        content.appendChild(button);
    },

    resume() {
        const channel = this._resumeChannel;
        this._resumeChannel = null;
        if (!channel) return;
        const list = window.app && window.app.channelList;
        if (list) list.selectChannel({ channelId: channel.id, sourceId: channel.sourceId, stableId: channel.stableId });
        else this.play(channel, null);
    },

    /** The tab says what is playing ("Seven News · PigTV") while the player shows; every other page names itself. */
    updateTabTitle() {
        const app = window.app;
        if (this._playing && this.currentChannel && (!app || app.currentPage === 'live')) {
            document.title = `${this.currentChannel.name || this.currentChannel.tvgName || 'Live TV'} \u00b7 PigTV`;
        } else if (app && typeof app.titleFor === 'function') {
            const page = app.pages && app.pages[app.currentPage];
            document.title = app.titleFor(app.currentPage, page && page.currentPath ? page.currentPath() : undefined);
        }
    },

    initMediaSessionHandlers() {
        if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
        const set = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch (err) { /* this browser lacks the action */ } };
        set('play', () => {
            // Nothing loaded: the play key does what the Resume button does, rather than playing an empty source.
            if (!this._playing) {
                const channel = this._resumeChannel || this.savedChannel();
                if (channel) { this._resumeChannel = channel; this.resume(); return; }
            }
            this.video.play().catch(() => { });
        });
        set('pause', () => { this.video.pause(); });
        set('previoustrack', () => this.channelUp());
        set('nexttrack', () => this.channelDown());
    },

    /** OS media keys and the lock-screen card: the programme (else the channel) as title, the channel as artist. */
    updateMediaSession(channel, epgData = null) {
        if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
        try {
            if (!channel || !this._playing) {
                navigator.mediaSession.metadata = null;
                return;
            }
            const name = channel.name || channel.tvgName || 'Live TV';
            const programme = epgData && epgData.current && epgData.current.title;
            navigator.mediaSession.metadata = new MediaMetadata({
                title: programme || name,
                artist: name,
                ...(channel.tvgLogo ? { artwork: [{ src: channel.tvgLogo }] } : {})
            });
        } catch (err) { /* a lock-screen card is never worth an error */ }
    }
});
