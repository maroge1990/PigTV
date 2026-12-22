/**
 * What is on: the information panel, the bar on the other pages, the tab title, the system's media controls, and the offer to resume.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

/** @satisfies {ThisType<VideoPlayer>} */
const VideoPlayerNowPlaying = {
    /**
     * Show the now playing overlay briefly
     */
    showNowPlayingOverlay() {
        if (!this.currentChannel) return;

        // Clear existing timer
        if (this.overlayTimer) {
            clearTimeout(this.overlayTimer);
        }

        // Show overlay
        this.nowPlaying.classList.remove('hidden');

        // Hide after duration
        this.overlayTimer = setTimeout(() => {
            this.nowPlaying.classList.add('hidden');
        }, this.overlayDuration);
    },

    /**
     * Hide the now playing overlay
     */
    hideNowPlayingOverlay() {
        if (this.overlayTimer) {
            clearTimeout(this.overlayTimer);
        }
        this.nowPlaying.classList.add('hidden');
    },

    // ---- #321: the Now playing bar, on every page but Live TV while a stream plays ----

    initNowPlayingBar() {
        const live = document.getElementById('now-playing-bar-live');
        const stop = document.getElementById('now-playing-bar-stop');
        live?.addEventListener('click', () => { if (window.app && typeof window.app.navigateTo === 'function') window.app.navigateTo('live'); });
        stop?.addEventListener('click', () => this.userStop());
        this.renderNowPlayingBar();
    },

    /** LivePage says whether the player is out of sight (another page shows): the bar shows while something plays. */
    setAway(away) {
        this._away = !!away;
        this.renderNowPlayingBar();
    },

    renderNowPlayingBar() {
        if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        const bar = document.getElementById('now-playing-bar');
        if (!bar) return;
        const channel = this.currentChannel;
        const show = !!(this._away && (this._playing || this._reconnecting) && channel);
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
     * /api/library/guide), else the channel row's own now/next.
     */
    async fetchEpgData(channel) {
        if (!channel) return;
        try {
            const now = Date.now();
            const programmes = window.app?.epgGuide?.getProgrammesFor?.(channel) || [];
            const current = programmes.find(p => p.startMs <= now && p.stopMs > now)
                || (channel.now && channel.now.startTime <= now && channel.now.endTime > now
                    ? { title: channel.now.title, start: channel.now.startTime, stop: channel.now.endTime, description: '' } : null);
            let upcoming = programmes
                .filter(p => p.startMs > now)
                .slice(0, 5)
                .map(p => ({ title: p.title, start: new Date(p.startMs), stop: new Date(p.stopMs), description: p.description || '' }));
            if (upcoming.length === 0 && channel.next && channel.next.startTime > now) {
                upcoming = [{ title: channel.next.title, start: new Date(channel.next.startTime), stop: new Date(channel.next.endTime), description: '' }];
            }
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
                },
                upcoming
            });
        } catch (err) {
            console.log('EPG data not available:', err.message);
        }
    },

    /**
     * Update now playing display
     */
    updateNowPlaying(channel, epgData = null) {
        const channelName = this.nowPlaying.querySelector('.channel-name');
        const programTitle = this.nowPlaying.querySelector('.program-title');
        const programTime = this.nowPlaying.querySelector('.program-time');
        const upNextList = document.getElementById('up-next-list');

        channelName.textContent = channel.name || channel.tvgName || 'Unknown channel';

        this._programmeTitle = epgData && epgData.current ? String(epgData.current.title || '') : '';
        if (epgData && epgData.current) {
            programTitle.textContent = epgData.current.title;
            const start = UI.time(epgData.current.start);
            const end = UI.time(epgData.current.stop);
            programTime.textContent = `${start} - ${end}`;
        } else {
            programTitle.textContent = '';
            programTime.textContent = '';
        }

        // Update up next
        upNextList.innerHTML = '';
        if (epgData && epgData.upcoming) {
            epgData.upcoming.slice(0, 3).forEach(prog => {
                const li = document.createElement('li');
                const time = UI.time(prog.start);
                li.textContent = `${time} - ${prog.title}`;
                upNextList.appendChild(li);
            });
        }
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
            localStorage.setItem(key, JSON.stringify({ sourceId: channel.sourceId, id: channel.id }));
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
     * Live TV opened with nothing playing: select the channel last watched (scrolled into view, not played) and offer a
     * one-click Resume. Never plays by itself: that would open a provider connection nobody asked for.
     */
    offerResume() {
        if (this._playing) return;
        const channel = this.savedChannel();
        const list = window.app && window.app.channelList;
        if (!channel) return;
        this.offerResumeFor(channel);
        list.selectChannel({ channelId: channel.id, sourceId: channel.sourceId }, { play: false });
    },

    /** The remembered channel, if it is still in the line-up. */
    savedChannel() {
        const saved = this.recallChannel();
        const list = window.app && window.app.channelList;
        return (saved && list && list.findChannel(saved.sourceId, saved.id)) || null;
    },

    offerResumeFor(channel) {
        this._resumeChannel = channel;
        this.renderIdleOverlay();
    },

    /** What the player area says while nothing plays. */
    renderIdleOverlay() {
        const content = this.overlay && this.overlay.querySelector('.overlay-content');
        if (!content) return;
        const p = document.createElement('p');
        const channel = this._resumeChannel;
        if (!channel) {
            p.textContent = 'Select a channel to start watching';
            content.replaceChildren();
            content.appendChild(p);
            return;
        }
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
        if (list) list.selectChannel({ channelId: channel.id, sourceId: channel.sourceId });
        else this.play(channel, null);
    },

    /** The tab says what is playing ("Seven News · PigTV") while Live TV shows; every other page names itself. */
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
};
Object.assign(VideoPlayer.prototype, VideoPlayerNowPlaying);
