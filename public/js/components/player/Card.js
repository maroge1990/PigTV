/**
 * The card at the foot of the picture: what is on (a channel's programme, or a game's score), its progress, and the
 * lists that open above its buttons. Also ±10 seconds.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
    initCard() {
        const el = (id) => document.getElementById(id);
        this.card = el('player-card');
        const press = (id, run) => el(id)?.addEventListener('click', (e) => { e?.stopPropagation?.(); run(); });
        press('btn-skip-back', () => this.skip(-VideoPlayer.SKIP_S));
        press('btn-skip-forward', () => this.skip(VideoPlayer.SKIP_S));
        for (const [name, list] of Object.entries(VideoPlayer.LISTS)) press(list.button, () => (this._list === name ? this.closeList() : this.openList(name)));
        el('player-list-quality')?.addEventListener('click', (e) => {
            const at = e.target?.closest?.('[data-feed]')?.getAttribute('data-feed');
            const feed = at === undefined ? null : (this._feeds || [])[Number(at)];
            if (feed) window.app?.channelList?.playGameOn(this._feedsOf, feed.channel);
        });
        this.card?.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape' || !this._list) return;
            e.preventDefault();
            e.stopPropagation();
            this.closeList({ focus: true });
        });
        el('player-what')?.addEventListener('error', (e) => ChannelList.badgeAsDisc(e.target), true);
        this.video?.addEventListener('timeupdate', () => this.drawProgress());
        this.drawCard();
    },

    /** The moment of the broadcast on the screen: now, less how far behind the live edge the picture is. */
    watchedAt() {
        return Date.now() - Math.max(0, this.getLiveLatency() || 0) * 1000;
    },

    /** The live game this channel was opened for from Sport, or null. */
    shownGame() {
        return window.app?.channelList?.shownGame?.() || null;
    },

    /** What is on, the buttons that go with it, and its progress. Only what changed is redrawn. */
    drawCard() {
        const what = document.getElementById('player-what');
        if (!what || !this.currentChannel) return;
        const game = this.shownGame();
        const html = game ? this.gameHtml(game) : this.channelHtml();
        if (this._cardHtml !== html) { this._cardHtml = html; what.innerHTML = html; }
        const show = (id, on) => document.getElementById(id)?.classList.toggle('hidden', !on);
        show('btn-favourite', !game);
        show('btn-channels', !game);
        show('btn-games', !!game);
        show('btn-quality', !!game);
        if (game) {
            const list = window.app.channelList, count = document.getElementById('player-games-count');
            if (count) count.textContent = String(list.otherGames().filter(g => list.gameAiring(g)).length);
            const feeds = list.gameFeeds(game), now = feeds.find(f => list.isPlaying(f.library));
            const label = document.getElementById('player-quality-now');
            if (label) label.textContent = VideoPlayer.qualityShort(SportView.qualityOf(now ? now.channel : this.currentChannel));
            if (this._list === 'quality') this.drawQuality();
        }
        if (this._list && VideoPlayer.LISTS[this._list].game !== undefined && VideoPlayer.LISTS[this._list].game !== !!game) this.closeList();
        this.drawProgress(true);
    },

    /** A channel: its tile, its name with a ★ for a favourite, the programme and its episode. */
    channelHtml() {
        const e = UI.escape, channel = this.currentChannel, programme = this.watchedProgramme();
        const list = window.app?.channelList, store = this.favStore();
        const favourite = store && store.loaded ? store.has(channel) : !!list?.isFavorite?.(channel.sourceId, channel.id, channel);
        const name = e(channel.name || channel.tvgName || 'Live TV');
        return ChannelList.tileHtml(channel)
            + `<div class="pl-text"><p class="pl-channel"><span>${name}</span>${favourite ? '<span class="star" aria-hidden="true">★</span><span class="visually-hidden">, favourite</span>' : ''}</p>`
            + `<p class="pl-title">${programme ? e(programme.title) : name}</p>`
            + `${programme && programme.detail ? `<p class="pl-detail">${e(programme.detail)}</p>` : ''}</div>`;
    },

    /** A game: both sides with their badges and the score (hidden as Sport hides it), then the red clock. */
    gameHtml(g) {
        const e = UI.escape, V = SportView, list = window.app.channelList;
        const front = list.games.front, hide = list.gamesHide(), now = list.gamesNow();
        const live = list.gameAiring(g, now), two = Array.isArray(g.competitors) && g.competitors.length === 2;
        const recording = !!(g.recording && g.recording.status);
        const clock = g.snapshot ? '' : ChannelList.clockWords(V.cardClock(g, front, hide || recording, !two));
        const state = clock ? `<span class="pl-clock${live ? ' live' : ''}">${live ? '<span class="live-dot" aria-hidden="true"></span>' : ''}<span class="pig-amount">${e(clock)}</span></span>` : '';
        if (!two) {
            return `${V.leagueBadge(g.league || '')}<div class="pl-text"><p class="pl-title">${e(g.session ? `${g.title} · ${g.session}` : g.title)}</p></div>${state}`;
        }
        const scores = g.snapshot || recording ? null : V.scores(g, front, hide);
        const [a, b] = g.competitors.map(c => ({ name: `<span class="pl-side">${e(c.name)}</span>`, badge: V.badge(c.name, c.logo, 56, g.league) }));
        const score = scores ? scores.map(s => V.splitScore(s).main).join(' – ') : 'v';
        return `<div class="pl-game">${a.badge}${a.name}<span class="pl-score${scores ? '' : ' none'} pig-amount">${e(score)}</span>${b.name}${b.badge}</div>${state}`;
    },

    /** The programme on the screen: after rewinding over its start, the one before. */
    watchedProgramme() {
        return this.programmeAt(this.watchedAt());
    },

    /** Rewound into an earlier programme than the one on air: Record has nothing to record (Mark, 22 Dec 2026). */
    inEarlierProgramme() {
        const watched = this.watchedProgramme(), now = this.programmeAt(Date.now());
        // an ordinary stream runs some seconds behind: the first moments of a programme still show the last one's end
        return !!(watched && now && watched.start < now.start && now.start - this.watchedAt() > (this.liveTarget() + VideoPlayer.LIVE_WITHIN_S) * 1000);
    },

    /** The line under the card: start and end times, how far through, Live or Go to live. `force`: now, not within the second. */
    drawProgress(force = false) {
        const track = document.getElementById('player-track');
        if (!track || !this.currentChannel) return;
        const tick = Math.floor(Date.now() / 1000);
        if (!force && tick === this._progressTick) return;
        this._progressTick = tick;
        if (!force && Math.floor(tick / 60) !== this._cardMinute) { // a new minute: the next programme may have begun
            this._cardMinute = Math.floor(tick / 60);
            this.drawCard();
            return;
        }
        const game = this.shownGame(), event = game && !game.snapshot ? SportView.event(game) : null;
        const p = event ? { start: event.start, stop: event.end } : this.watchedProgramme();
        const at = p ? Math.min(1, Math.max(0, (this.watchedAt() - p.start) / (p.stop - p.start))) : 0;
        document.getElementById('player-start').textContent = p ? UI.clock(p.start) : '';
        document.getElementById('player-end').textContent = p ? UI.clock(p.stop) : '';
        track.classList.toggle('none', !p);
        track.setAttribute('aria-valuenow', String(Math.round(at * 100)));
        track.style.setProperty('--at', String(at));
        const record = document.getElementById('btn-record');
        if (record) {
            const off = this.inEarlierProgramme();
            if (off) record.setAttribute('aria-disabled', 'true');
            else record.removeAttribute('aria-disabled');
        }
        const range = this.rewindRange();
        const back = document.getElementById('btn-skip-back'), forward = document.getElementById('btn-skip-forward');
        if (back) back.disabled = !range || this.video.currentTime <= range.from + 1;
        if (forward) forward.disabled = !range || this.video.currentTime >= range.to - 1;
    },

    /** How far back and forward the stream can be moved: { from, to } in the element's time, or null when it can't. */
    rewindRange() {
        const seekable = this.video && this.video.seekable;
        if (!seekable || !seekable.length) return null;
        const end = seekable.end(seekable.length - 1);
        if (!Number.isFinite(end) || end <= 0) return null;
        const sync = this.hls && Number.isFinite(this.hls.liveSyncPosition) ? this.hls.liveSyncPosition : end;
        // hls.js jumps back to live from further behind than this: a little less, so a press never does the opposite
        const furthest = this.hls && Number.isFinite(this.hls.maxLatency) && this.hls.maxLatency > 0 ? end - this.hls.maxLatency + 4 : 0;
        const from = Math.max(seekable.start(0), furthest), to = Math.min(end, sync);
        return to > from ? { from, to } : null;
    },

    skip(seconds) {
        const range = this.rewindRange();
        if (!range) return;
        this.video.currentTime = Math.min(range.to, Math.max(range.from, this.video.currentTime + seconds));
        this.updateLiveButton();
        this.drawCard();
        this.showControls?.();
    },

    // ---------- the lists above the card ----------

    openList(name) {
        const list = VideoPlayer.LISTS[name], panel = document.getElementById(list.panel), button = document.getElementById(list.button);
        if (!panel || !button) return;
        this.closeList();
        this._list = name;
        button.setAttribute('aria-expanded', 'true');
        this.container.classList.add('list-open');
        panel.classList.remove('hidden');
        panel.setAttribute('aria-label', list.label);
        // above its button, inside the card's edges
        const card = this.card.getBoundingClientRect?.(), at = button.getBoundingClientRect?.();
        if (card && at) panel.style.setProperty('--right', `${Math.round(Math.max(24, card.right - at.right - 54))}px`);
        if (name === 'audio') { this.updateAudioTracks(); this.updateCaptionsTracks(); }
        if (name === 'quality') this.drawQuality();
        if (list.panel === 'channel-list') window.app?.channelList?.setListOpen?.(true);
        (panel.querySelector('[aria-current="true"], [aria-pressed="true"]') || panel.querySelector('button'))?.focus?.({ preventScroll: true });
    },

    /** `focus`: the keyboard goes back to the button the list belongs to. */
    closeList({ focus = false } = {}) {
        const list = VideoPlayer.LISTS[this._list];
        if (!list) return;
        this._list = null;
        const button = document.getElementById(list.button), panel = document.getElementById(list.panel);
        const inside = !!panel?.contains?.(document.activeElement);
        button?.setAttribute('aria-expanded', 'false');
        panel?.classList.add('hidden');
        this.container?.classList.remove('list-open');
        if (list.panel === 'channel-list') window.app?.channelList?.setListOpen?.(false);
        if (focus || inside) button?.focus?.({ preventScroll: true });
        this.showControls?.();
    },

    /** Quality, not channel (S17): the quality first, the channel it comes from under it. */
    drawQuality() {
        const box = document.getElementById('player-list-quality'), game = this.shownGame(), list = window.app?.channelList;
        if (!box || !game || !list) return;
        const e = UI.escape;
        this._feedsOf = game.id;
        this._feeds = list.gameFeeds(game);
        const html = this._feeds.map((f, i) => `<button type="button" class="pl-row pl-row-flow" data-feed="${i}"${list.isPlaying(f.library) ? ' aria-current="true"' : ''}>`
            + `<span class="pl-row-text"><span class="pl-row-2">${e(SportView.qualityWords(SportView.qualityOf(f.channel)))}</span><span class="pl-row-1"><span>${e(f.channel.name)}</span></span></span></button>`).join('')
            || '<p class="pl-none">No other quality for this game</p>';
        if (box.innerHTML !== html) box.innerHTML = html;
    },

    // ---------- leaving the player ----------

    /** Whether the picture floats in the browser's own small window (picture in picture). */
    floating() {
        return (typeof document !== 'undefined' && !!document.pictureInPictureElement && document.pictureInPictureElement === this.video)
            || this.video?.webkitPresentationMode === 'picture-in-picture';
    },

    canFloat() {
        return document.pictureInPictureEnabled === true
            || (typeof this.video?.webkitSupportsPresentationMode === 'function' && this.video.webkitSupportsPresentationMode('picture-in-picture'));
    },

    /** Close: the stream ends, and the page before is back. */
    close() {
        this.userStop(); // and its floating window goes
        window.app?.leavePlayer?.();
    },

    /**
     * Picture in picture: the picture floats and the page before is back. A browser that can't float it (Firefox, which
     * has a button of its own) keeps it playing behind the Now playing bar.
     */
    async leavePlaying() {
        if (this.canFloat()) {
            if (!this.floating()) await this.togglePictureInPicture();
            if (!this.floating()) { this.playerNotice('The picture could not be floated.', { kind: 'error' }); return; }
        } else this._keepPlaying = true;
        window.app?.leavePlayer?.();
    },

    initFloating() {
        const pip = document.getElementById('btn-pip');
        if (pip && !this.canFloat()) pip.textContent = 'Keep playing';
        // Its window was closed (the browser pauses the video just before), or sent back to the tab (it stays as it was)
        let pausedAt = 0;
        this.video?.addEventListener('pause', () => { pausedAt = Date.now(); });
        const back = () => {
            if (window.app?.currentPage === 'live' || !this._playing) return;
            // #564: one paused a while ago was paused by the person, not by its window closing
            if (this.video.paused && Date.now() - pausedAt < VideoPlayer.CLOSING_MS) this.userStop();
            else window.app?.navigateTo?.('live');
        };
        this.video?.addEventListener('leavepictureinpicture', () => setTimeout(back, 0));
        this.video?.addEventListener('webkitpresentationmodechanged', () => { if (this.video.webkitPresentationMode === 'inline') setTimeout(back, 0); });
    }
});

Object.assign(VideoPlayer, {
    SKIP_S: 10,
    /** The browser pauses the picture this soon before saying its floating window closed, at most. */
    CLOSING_MS: 500,
    /** The guide's "S2 E4" (or "S02E04") in words: "Series 2 · Episode 4". Anything else as it came. */
    episodeWords(text) {
        const m = /^\s*S\s*0*(\d+)\s*[.:-]?\s*E(?:p)?\s*0*(\d+)\s*$/i.exec(text || '');
        return m ? `Series ${m[1]} · Episode ${m[2]}` : (text || '');
    },
    /** Each list, its button and its panel; `game`: only beside a game played from Sport (true) or only without one (false). */
    LISTS: {
        audio: { button: 'btn-audio', panel: 'player-list-audio', label: 'Audio & subtitles' },
        channels: { button: 'btn-channels', panel: 'channel-list', label: 'Channels', game: false },
        games: { button: 'btn-games', panel: 'channel-list', label: 'Live games', game: true },
        quality: { button: 'btn-quality', panel: 'player-list-quality', label: 'Quality', game: true }
    },
    /** What fits in the Quality button: "4K", "HD", "SD", or "?" when nothing says. */
    qualityShort(q) {
        return { '1080': 'HD', '720': 'HD' }[q && q.label] || (q && q.label) || '?';
    }
});
