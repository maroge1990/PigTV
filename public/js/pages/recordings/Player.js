/**
 * Playing a recording: where to resume, commercial breaks, Go to live.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(RecordingsPage.prototype, {
    /**
     * Open the player. #62: the page asks the server for the address (`/playback?async=1`, or `/watch` for a recording
     * still in progress), shows "Preparing…" while the server gets it ready, then plays it; every failure is written in
     * the player with Try again, never a silent black box. `watch` plays a recording in progress from its start, or from its
     * newest point with `live`; `noLive` leaves out its Go to live. `from`: where to start (seconds); without it, one that was
     * part watched asks Resume or Start again first (0207: this login's own place). `row`: the recording as another page's
     * list answered it, for what the card says when this page has not loaded it.
     */
    async play(id, { watch = false, noLive = false, live = false, from, row = null } = {}) {
        this.closePlayer({ keepStep: true }); // the next player takes the same history entry
        const ask = this._playAsk, left = () => ask !== this._playAsk; // closed, asked again, or its page left meanwhile
        const known = (this.data.recordings || []).find(r => String(r.id) === String(id)) || row;
        let resumeAt = from || 0;
        if (!watch && from === undefined) {
            const pos = await API.recordings.getPosition(id).catch(() => known); // the newest answer, else what the page holds
            if (left()) return;
            if (pos && pos.position_sec > 10 && !pos.watched) resumeAt = await this.askResume(id, pos.position_sec);
        }
        if (left()) return;
        if (resumeAt === null) return this.dropStep(); // left without choosing

        const overlay = document.createElement('div');
        overlay.className = 'recording-player-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', 'Recording player');
        overlay.innerHTML = RecordingControls.html(known, known && this.look(known));
        overlay.querySelector('.recording-player-close').addEventListener('click', () => this.closePlayer());

        document.body.appendChild(overlay);
        this._playerOverlay = overlay;
        this.takeStep();
        // Escape closes it, and focus returns to what opened it when it closes.
        this._playerOpener = document.activeElement;
        const controls = overlay._controls = new RecordingControls(overlay, { id, watching: watch, close: () => this.closePlayer(), clock: (sec) => this.formatClock(sec) });
        this._onPlayerKey = (e) => { if (!controls.floating && !controls.key(e) && e.key === 'Escape') this.closePlayer(); };
        document.addEventListener('keydown', this._onPlayerKey);
        overlay.setAttribute('tabindex', '-1');
        overlay.focus?.(); // Tab goes on to Close
        // The page behind takes no focus while the player covers it; a floating picture gives it back.
        controls.onFloat = (floating) => { if (floating) this.dropStep(); else this.takeStep(); this.coverPage(!floating); if (floating) this.focusPlayerOpener(); };
        this.coverPage(true);
        if (this.app?.player?._playing) this.app.player.userStop(); // a floating channel ends: one thing plays

        await this.startPlayback(overlay, id, { watch, resumeAt, noLive, live });
    },

    /** Show a state in the player's status area (hidden when `kind` is null). */
    playerStatus(overlay, kind, text, action) {
        const area = overlay.querySelector('.recording-player-status');
        if (!area) return;
        area.hidden = !kind;
        if (kind) UI.setState(area, kind, text, action);
        else area.innerHTML = '';
        overlay.querySelector('.recording-player-box')?.classList?.toggle('has-status', !!kind);
        overlay._controls?.show();
    },

    // ----- #564: a player covering the page is a history entry of its own, so Back closes it and never leaves PigTV -----

    takeStep() {
        if (window.history && !window.history.state?.player) window.history.pushState({ ...window.history.state, player: true }, '', window.location.href);
    },

    /** The player is closed or floats: its entry goes. */
    dropStep() {
        if (window.history?.state?.player && !this._dropping) { this._dropping = true; window.history.back(); }
    },

    /** Back or Forward arrived, `state` the entry now shown. True when there is nothing more for the app to do. */
    steppedBack(state) {
        const overlay = this._playerOverlay, covering = Boolean(overlay) && !overlay.hidden;
        if (this._dropping) {
            this._dropping = false;
            if (covering) this.takeStep(); // another was opened before the entry had gone
            return true;
        }
        if (!covering) {
            // The entry of a player since closed, come to by Back or Forward: from now on its page's own, so both go on past it
            if (state?.player) window.history.replaceState({ ...state, player: false }, '', window.location.href);
            return Boolean(state?.player) && state.page === this.app.currentPage;
        }
        this.closePlayer();
        return state?.page === this.app.currentPage;
    },

    coverPage(covered) {
        const app = document.getElementById('app');
        if (app) app.inert = covered;
    },

    focusPlayerOpener() {
        const opener = this._playerOpener;
        if (opener && opener.focus && opener.isConnected !== false) opener.focus();
    },

    /**
     * #514: true when every sound track (`codecs`, the server's audioCodecs) is Dolby and this browser has no decoder for it (only
     * Safari has): the element then plays the picture without a sound or an error. False when the tracks are not known.
     */
    dolbyOnly(video, codecs) {
        const types = { ac3: 'ac-3', eac3: 'ec-3' }; // anything else plays in every browser
        return Array.isArray(codecs) && codecs.length > 0
            && codecs.every(c => types[c] && !video.canPlayType(`audio/mp4; codecs="${types[c]}"`));
    },

    /** Says in the player why a recording has no sound here. */
    soundNote(overlay, silent) {
        const note = overlay.querySelector('.recording-sound-note');
        if (!note) return;
        note.hidden = !silent;
        note.textContent = silent ? 'No sound here: this recording has only Dolby sound, which this browser can’t play. It has sound in the PigTV app.' : '';
    },

    /** Resolve, then play; any failure is shown with Try again, which starts this again. */
    async startPlayback(overlay, id, { watch, resumeAt, noLive = false, live = false }) {
        // Where it is, once it is there: Try again goes on from it, and only then is a place saved (before, it reads 0)
        const place = { at: resumeAt, reached: false };
        const retry = () => this.startPlayback(overlay, id, { watch, resumeAt: place.at, noLive, live: live && !place.reached });
        const fail = (title, final = false) => this.playerStatus(overlay, 'error', final ? { title } : { title, detail: 'Your place in it is kept.' }, final ? undefined : { label: 'Try again', run: retry });
        this.teardownMedia(overlay);
        this.playerStatus(overlay, 'loading', { title: 'Preparing…', detail: watch ? 'Getting this recording ready to watch while it records.' : 'Getting this recording ready to play. A long one can take a minute.' });

        let target;
        try {
            target = await this.resolvePlayback(overlay, id, watch);
        } catch (err) {
            if (this._playerOverlay !== overlay) return;
            if (err && err.code === 'parts-only') return fail(err.message, true); // #559: the server's own reason; trying again can't help
            fail(UI.errorText(err, watch ? 'This recording could not be opened to watch.' : 'This recording could not be prepared for playback.'));
            return;
        }
        if (!target || this._playerOverlay !== overlay) return; // closed meanwhile

        const video = overlay.querySelector('video');
        // #514: the stereo version where the browser cannot play the Dolby sound
        const silent = this.dolbyOnly(video, target.audioCodecs);
        const url = API.withStreamToken(silent && target.stereoUrl || target.url);
        const hlsUrl = target.container === 'hls';
        this.soundNote(overlay, silent && !target.stereoUrl);
        const { signal } = overlay._media = new AbortController();
        const note = () => { if (place.reached && video.currentTime > 0) place.at = video.currentTime; };
        const onFatal = () => { note(); if (this._playerOverlay === overlay) { this.teardownMedia(overlay); fail('This recording stopped playing.'); } };

        if (hlsUrl && window.Hls && window.Hls.isSupported()) {
            // Follows a growing recording: hls.js reloads the EVENT playlist, and playback starts at its beginning.
            const hls = new window.Hls({ enableWorker: true, startPosition: live ? -1 : 0, maxBufferHole: 1.0, manifestLoadingMaxRetry: 4, fragLoadingMaxRetry: 6 });
            overlay._hls = hls;
            overlay._hlsUsed = true;
            let recovered = false;
            hls.on(window.Hls.Events.ERROR, (event, data) => {
                if (!data || !data.fatal) return;
                // #514: the browser has no decoder for the sound (Dolby, copied as it is recorded): hls.js cannot play any of it.
                // The type names the picture's codec too, so the media source hls.js uses is asked about the sound alone.
                const dolby = data.details === 'bufferAddCodecError' && /\b(ac-3|ec-3)\b/i.exec(data.mimeType || '');
                let refused = false;
                try { refused = Boolean(dolby) && window.Hls.getMediaSource().isTypeSupported(`audio/mp4; codecs="${dolby[0].toLowerCase()}"`) === false; } catch (e) { /* not known: the usual recovery */ }
                if (refused) {
                    if (this._playerOverlay !== overlay) return;
                    this.teardownMedia(overlay);
                    this.playerStatus(overlay, 'error', { title: 'This browser can’t play this recording yet.', detail: 'Its Dolby sound can’t be played here while it records. Try again when it has finished, or watch it in the PigTV app.' }, { label: 'Try again', run: retry });
                    return;
                }
                if (!recovered && window.Hls.ErrorTypes && data.type === window.Hls.ErrorTypes.MEDIA_ERROR) { recovered = true; hls.recoverMediaError(); return; }
                console.error('Recording HLS error:', data.details);
                onFatal();
            });
            hls.loadSource(url);
            hls.attachMedia(video);
        } else if (hlsUrl && !(video.canPlayType && video.canPlayType('application/vnd.apple.mpegurl'))) {
            fail('This browser cannot play a recording that is still being made.');
            return;
        } else {
            video.src = url; // an MP4, or HLS in Safari, natively
        }

        this.playerStatus(overlay, null);
        video.addEventListener('loadedmetadata', () => {
            if (resumeAt > 0) {
                video.addEventListener('seeked', () => { place.reached = true; }, { once: true, signal });
                video.currentTime = resumeAt;
                return;
            }
            place.reached = true;
            if (!live || overlay._hls || !target.live) return;
            const s = video.seekable; // Safari's own HLS starts at the beginning
            if (s && s.length) video.currentTime = Math.max(0, s.end(s.length - 1) - RecordingsPage.LIVE_MARGIN_SEC);
        }, { once: true, signal });
        video.addEventListener('timeupdate', note, { signal });
        video.addEventListener('error', onFatal, { once: true, signal });
        video.autoplay = true;
        if (video.play) { const started = video.play(); if (started && started.catch) started.catch(() => {}); }

        if (!watch) {
            this.trackPosition(overlay, video, id, place);
            this.attachAdSkipping(overlay, id);
        }
        // #335 (D-67): a recording still being made can catch up to its newest point, never by itself
        // #345: not when a sport card opens it (`noLive`): the live edge of a finished game is post-match coverage, a spoiler
        if (target.live && !noLive) this.attachGoToLive(overlay, video, id);
    },

    /**
     * #335 (D-67): Go to live on a recording still recording (/watch): the last control on the player's line, red. It appears only while playback is more than 30 s behind the newest recorded point and goes
     * once the recording has finished. After the jump "Back to h:mm:ss" is in its place for 8 s, which returns to the
     * exact place left.
     */
    attachGoToLive(overlay, video, id = null) {
        const button = overlay.querySelector('.go-live-btn');
        const note = overlay.querySelector('.go-live-note');
        const back = overlay.querySelector('.go-live-back');
        if (!button || !video) return;
        overlay.querySelector('.recording-player-box')?.classList?.add('can-go-live'); // keeps its place on the line
        const state = overlay._goLive = { finished: false, away: false, from: null, timer: null, poll: null };
        // the newest point: hls.js's live edge, else the end of what can be seeked less a few seconds
        const newest = () => {
            const hls = overlay._hls;
            if (hls && Number.isFinite(hls.liveSyncPosition) && hls.liveSyncPosition > 0) return hls.liveSyncPosition;
            const s = video.seekable;
            if (s && s.length > 0) {
                const end = s.end(s.length - 1);
                if (Number.isFinite(end) && end > 0) return Math.max(0, end - RecordingsPage.LIVE_MARGIN_SEC);
            }
            return null;
        };
        const update = () => {
            if (overlay._goLive !== state) return;
            const edge = newest();
            button.hidden = state.finished || state.away || edge === null || edge - (Number(video.currentTime) || 0) <= RecordingsPage.NEAR_LIVE_SEC;
        };
        const hideNote = () => { clearTimeout(state.timer); state.timer = null; if (note) note.hidden = true; };
        state.update = update;
        if (overlay._hls && window.Hls && window.Hls.Events) {
            // the playlist closed (#EXT-X-ENDLIST): the recording has finished, there is no live point to go to
            overlay._hls.on(window.Hls.Events.LEVEL_UPDATED, (event, data) => {
                if (data && data.details && data.details.live === false) { state.finished = true; hideNote(); update(); }
            });
        }
        video.addEventListener('timeupdate', update);
        video.addEventListener('ended', () => { state.finished = true; update(); });
        // Codex (medium): Safari's own HLS says nothing when the playlist closes while the viewer is behind; every 30 s the
        // active list (/recordings/active, what recordingsFeed polls; rows are schedules, `recording_id` this recording)
        // says whether it is recording now. Absent, or not 'recording' there, only hides Go to live (`away`): a recording
        // waiting to continue after a provider outage is left out of that list, and comes back. Finished is only what
        // the media says (the playlist closed, 'ended').
        const check = () => {
            state.poll = setTimeout(async () => {
                if (overlay._goLive !== state || state.finished || id === null) return;
                try {
                    const rows = await API.recordings.getActive();
                    if (Array.isArray(rows)) {
                        const row = rows.find(r => r && String(r.recording_id) === String(id));
                        state.away = !row || row.status !== 'recording';
                    }
                } catch (err) { /* unknown: as it was, asked again in 30 s */ }
                if (overlay._goLive !== state) return;
                update();
                if (!state.finished) check();
            }, RecordingsPage.LIVE_CHECK_MS);
        };
        check();
        button.addEventListener('click', () => {
            if (overlay._goLive !== state) return;
            const edge = newest();
            if (edge === null) return;
            state.from = Number(video.currentTime) || 0;
            video.currentTime = edge;
            if (video.play) { const p = video.play(); if (p && p.catch) p.catch(() => {}); }
            button.hidden = true;
            if (note && back) {
                back.textContent = `Back to ${this.formatClock(state.from)}`;
                note.hidden = false;
                clearTimeout(state.timer);
                state.timer = setTimeout(hideNote, RecordingsPage.GO_LIVE_UNDO_MS);
            }
        });
        if (back) back.addEventListener('click', () => {
            if (overlay._goLive !== state || state.from === null) return;
            video.currentTime = state.from;
            state.from = null;
            hideNote();
            update();
        });
        update();
    },

    /** Let go of what the player is playing (hls.js, the element's source) and its position saving. */
    teardownMedia(overlay) {
        overlay._media?.abort(); // its listeners: an attempt that failed says nothing about the next one
        if (overlay._goLive) { clearTimeout(overlay._goLive.timer); clearTimeout(overlay._goLive.poll); overlay._goLive = null; }
        for (const sel of ['.go-live-btn', '.go-live-note']) { const n = overlay.querySelector(sel); if (n) n.hidden = true; }
        if (this._positionTracker) {
            clearInterval(this._positionTracker.timer);
            this._positionTracker.save(); // before the video is torn down
            this._positionTracker.close();
            this._positionTracker = null;
        }
        if (overlay._hls) { try { overlay._hls.destroy(); } catch (err) { /* already gone */ } overlay._hls = null; }
        const video = overlay.querySelector('video');
        if (video && (video.getAttribute?.('src') || video.src || overlay._hlsUsed)) {
            video.pause?.();
            video.removeAttribute?.('src');
            if (video.src) video.src = '';
            video.load?.();
        }
    },

    /**
     * Ask the server for the playable address, asking again while it says "preparing" (the Apple client's way).
     * Resolves { url, container }, or null if the player was closed; throws on a failure.
     */
    async resolvePlayback(overlay, id, watch) {
        const maxWaitMs = 15 * 60 * 1000;
        const started = Date.now(); // the time a slow answer takes counts too
        let useWatch = watch;
        for (;;) {
            let answer;
            try {
                answer = useWatch ? await API.recordings.watch(id) : await API.recordings.playback(id);
            } catch (err) {
                // It finished since the page was drawn: play the finished recording instead.
                if (useWatch && err && err.status === 409) { useWatch = false; continue; }
                throw err;
            }
            if (this._playerOverlay !== overlay) return null;
            // #335: `live` while the answer is the /watch of a recording still being made
            if (answer && answer.url) return { url: answer.url, container: answer.container, live: useWatch && answer.recording !== false, audioCodecs: answer.audioCodecs, stereoUrl: answer.stereoUrl };
            if (!answer || answer.status !== 'preparing') throw new Error('The server did not say how to play this recording');
            const delay = Math.min(10, Math.max(1, Number(answer.retryAfterSec) || 3)) * 1000;
            if (Date.now() - started + delay > maxWaitMs) throw new Error('Preparing this recording is taking too long');
            await new Promise(resolve => setTimeout(resolve, delay));
            if (this._playerOverlay !== overlay) return null;
        }
    },

    /** Resume or start again: the seconds to start at (0: the start), or null when left without choosing. */
    askResume(id, positionSec) {
        const item = (this.data.recordings || []).find(r => String(r.id) === String(id));
        const head = item ? this.popUpHead(item, [`${this.look(item).from} · ${this.minutesText(positionSec)} of ${this.lengthOf(item)}`, this.missingText(item)]) : { title: 'Continue watching' };
        return new Promise((resolve) => {
            let chosen = false;
            const choose = (value) => () => { chosen = true; resolve(value); };
            this._resumeAsk = this.popUp({ ...head, rows: [
                { label: 'Resume', value: this.formatClock(positionSec), run: choose(positionSec) },
                { label: 'Start again', run: choose(0) }
            ], onClose: () => setTimeout(() => { if (!chosen) resolve(null); }, 0) });
        });
    },

    /** Save the position every ~10 s while playing, on pause, and on close (failures ignored); never before `place` is reached. */
    trackPosition(overlay, video, id, place) {
        // Closing pauses the video and clears its source; the pause event lands after that,
        // when currentTime reads 0, so once closed nothing more is saved.
        let closed = false;
        const save = () => {
            if (closed || !place.reached || !Number.isFinite(video.currentTime)) return;
            API.recordings.setPosition(id, Math.floor(video.currentTime)).catch(() => {});
        };
        const timer = setInterval(() => { if (!video.paused && !video.ended) save(); }, 10000);
        video.addEventListener('pause', save);
        this._positionTracker = { timer, save, close: () => { closed = true; } };
    },

    /**
     * Show detected commercial breaks and let them be skipped.
     *
     * Skip break shows only while playback is inside a break, in a place of its own on the line, and a break beginning
     * brings the controls up with it; with Auto-skip on, playback goes past the break instead. The markers on the line
     * are how you judge whether detection got it right.
     */
    async attachAdSkipping(overlay, id) {
        const video = overlay.querySelector('video');
        const button = overlay.querySelector('.skip-ad-btn');
        const strip = overlay.querySelector('.ad-markers');
        if (!video || !button) return;

        let markers = [];
        try {
            const data = await API.recordings.getMarkers(id);
            markers = (data.markers || []).map(m => ({ start: m.startMs / 1000, end: m.endMs / 1000 }));
        } catch (err) {
            return; // no markers is simply a player without the feature
        }

        if (markers.length === 0 || this._playerOverlay !== overlay) return;
        overlay.querySelector('.recording-player-box')?.classList?.add('has-breaks');

        const paint = () => {
            const total = video.duration;
            if (!Number.isFinite(total) || total <= 0) return;
            strip.innerHTML = markers.map(m => {
                const left = (m.start / total) * 100;
                const width = Math.max(0.3, ((m.end - m.start) / total) * 100);
                return `<span style="left:${left}%;width:${width}%"></span>`;
            }).join('');
        };
        video.addEventListener('loadedmetadata', paint);
        if (video.readyState >= 1) paint();

        const currentBreak = (t) => markers.find(m => t >= m.start && t < m.end - 0.4);

        video.addEventListener('timeupdate', () => {
            const active = currentBreak(video.currentTime);
            if (!active) {
                button.hidden = true;
                return;
            }
            if (RecordingControls.autoSkip()) {
                button.hidden = true;
                video.currentTime = active.end;
                return;
            }
            if (button.hidden) overlay._controls?.show();
            button.hidden = false;
        });

        button.addEventListener('click', () => {
            const active = currentBreak(video.currentTime);
            if (active) video.currentTime = active.end;
            if (document.activeElement === button) overlay.focus?.(); // the button goes
            button.hidden = true;
        });
    },

    /** Another page is shown (App.navigateTo): a recording still being looked up, or asking where to start, does not open over it. */
    leavePlay() {
        if (!this._playerOverlay) this.closePlayer();
    },

    closePlayer({ keepStep = false } = {}) {
        this._playAsk = (this._playAsk || 0) + 1;
        this._resumeAsk?.close();
        this._resumeAsk = null;
        if (this._playerOverlay) this.teardownMedia(this._playerOverlay); // saves the position before the video goes
        if (this._onPlayerKey) { document.removeEventListener('keydown', this._onPlayerKey); this._onPlayerKey = null; }
        if (this._playerOverlay) {
            const { _controls: controls } = this._playerOverlay;
            controls?.destroy();
            this._playerOverlay.remove();
            this._playerOverlay = null;
            this.coverPage(false);
            if (!controls?.floating) this.focusPlayerOpener(); // floating: the focus went back when it began
            this._playerOpener = null;
        }
        if (!keepStep) this.dropStep();
    }
});
