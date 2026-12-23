/**
 * Playing a recording: where to resume, commercial breaks, Go to live.
 * One part of RecordingsPage (pages/RecordingsPage.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(RecordingsPage.prototype, {
    /**
     * Open the player. #62: the page asks the server for the address (`/playback?async=1`, or `/watch` for a recording
     * still in progress), shows "Preparing…" while the server gets it ready, then plays it; every failure is written in
     * the player with Try again, never a silent black box. `watch` plays a recording in progress from its start; `noLive` leaves out its Go to live.
     */
    async play(id, { watch = false, noLive = false } = {}) {
        this.closePlayer();

        const overlay = document.createElement('div');
        overlay.className = 'recording-player-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', 'Recording player');
        overlay.innerHTML = `
            <div class="recording-player-box">
                <button class="recording-player-close" aria-label="Close player">&times;</button>
                <video controls></video>
                <div class="recording-player-status" hidden></div>
                <div class="ad-markers" aria-hidden="true"></div>
                <p class="recording-sound-note" role="status" hidden></p>
                <button class="skip-ad-btn" hidden>Skip ad</button>
                <div class="recording-player-actions">
                    <div class="go-live-note" role="status" hidden><span class="go-live-note-text">Jumped to live</span><button type="button" class="btn btn-secondary btn-sm go-live-back"></button></div>
                    <button type="button" class="btn btn-danger go-live-btn" hidden>${RecordingsPage.GO_LIVE_ICON}<span>Go to live</span></button>
                </div>
            </div>
        `;
        overlay.querySelector('.recording-player-close').addEventListener('click', () => this.closePlayer());
        overlay.addEventListener('click', (e) => {
            if (e.target === overlay) this.closePlayer();
        });

        document.body.appendChild(overlay);
        this._playerOverlay = overlay;
        // Escape closes it, and focus returns to what opened it when it closes.
        this._playerOpener = document.activeElement;
        this._onPlayerKey = (e) => { if (e.key === 'Escape') this.closePlayer(); };
        document.addEventListener('keydown', this._onPlayerKey);
        overlay.querySelector('.recording-player-close').focus?.();

        // 0207: where this login stopped last time. Asked before anything plays; a failure
        // to read it just means playing from the start. A recording in progress always plays from its start.
        let resumeAt = 0;
        if (!watch) {
            try {
                const pos = await API.recordings.getPosition(id);
                if (pos && pos.position_sec > 10 && !pos.watched) resumeAt = await this.askResume(overlay, pos.position_sec);
            } catch (err) { /* play from the start */ }
        }
        if (resumeAt === null || this._playerOverlay !== overlay) return; // closed while asking

        await this.startPlayback(overlay, id, { watch, resumeAt, noLive });
    },

    /** Show a state in the player's status area (hidden when `kind` is null). */
    playerStatus(overlay, kind, text, action) {
        const area = overlay.querySelector('.recording-player-status');
        if (!area) return;
        area.hidden = !kind;
        if (kind) UI.setState(area, kind, text, action);
        else area.innerHTML = '';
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
    async startPlayback(overlay, id, { watch, resumeAt, noLive = false }) {
        const retry = () => this.startPlayback(overlay, id, { watch, resumeAt, noLive });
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
        const onFatal = () => { if (this._playerOverlay === overlay) { this.teardownMedia(overlay); fail('This recording stopped playing.'); } };

        if (hlsUrl && window.Hls && window.Hls.isSupported()) {
            // Follows a growing recording: hls.js reloads the EVENT playlist, and playback starts at its beginning.
            const hls = new window.Hls({ enableWorker: true, startPosition: 0, maxBufferHole: 1.0, manifestLoadingMaxRetry: 4, fragLoadingMaxRetry: 6 });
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
        if (resumeAt > 0) video.addEventListener('loadedmetadata', () => { video.currentTime = resumeAt; }, { once: true });
        video.addEventListener('error', onFatal, { once: true });
        video.autoplay = true;
        if (video.play) { const started = video.play(); if (started && started.catch) started.catch(() => {}); }

        if (!watch) {
            this.trackPosition(overlay, video, id);
            this.attachAdSkipping(overlay, id);
        }
        // #335 (D-67): a recording still being made can catch up to its newest point, never by itself
        // #345: not when a sport card opens it (`noLive`): the live edge of a finished game is post-match coverage, a spoiler
        if (target.live && !noLive) this.attachGoToLive(overlay, video, id);
    },

    /**
     * #335 (D-67): Go to live on a recording still recording (/watch): the modal's last control, red, never shown by
     * itself like Skip ad; it appears only while playback is more than 30 s behind the newest recorded point and goes
     * once the recording has finished. The jump says "Jumped to live" with "Back to h:mm:ss" for 8 s, which returns to
     * the exact place left.
     */
    attachGoToLive(overlay, video, id = null) {
        const button = overlay.querySelector('.go-live-btn');
        const note = overlay.querySelector('.go-live-note');
        const back = overlay.querySelector('.go-live-back');
        if (!button || !video) return;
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

    /**
     * Resume or start over. Resolves with the seconds to start at (0 = start over), or null
     * if the player was closed without choosing.
     */
    askResume(overlay, positionSec) {
        return new Promise((resolve) => {
            const box = overlay.querySelector('.recording-player-box');
            const panel = document.createElement('div');
            panel.className = 'resume-choice';
            panel.innerHTML = `
                <p>Continue where you left off?</p>
                <div class="resume-choice-actions">
                    <button class="btn btn-primary" data-choice="resume">Resume from ${this.formatClock(positionSec)}</button>
                    <button class="btn btn-secondary" data-choice="restart">Start over</button>
                </div>
            `;
            box.insertBefore(panel, box.firstChild);
            const settle = (value) => { panel.remove(); resolve(value); };
            panel.querySelector('[data-choice="resume"]').addEventListener('click', () => settle(positionSec));
            panel.querySelector('[data-choice="restart"]').addEventListener('click', () => settle(0));
            this._resumePrompt = () => settle(null);
        });
    },

    /** Save the position every ~10 s while playing, on pause, and on close (failures ignored). */
    trackPosition(overlay, video, id) {
        // Closing pauses the video and clears its source; the pause event lands after that,
        // when currentTime reads 0, so once closed nothing more is saved.
        let closed = false;
        const save = () => {
            if (closed || !Number.isFinite(video.currentTime)) return;
            API.recordings.setPosition(id, Math.floor(video.currentTime)).catch(() => {});
        };
        const timer = setInterval(() => { if (!video.paused && !video.ended) save(); }, 10000);
        video.addEventListener('pause', save);
        this._positionTracker = { timer, save, close: () => { closed = true; } };
    },

    /**
     * Show detected commercial breaks and let them be skipped.
     *
     * The button only exists while playback is inside a break, so it is absent
     * the rest of the time rather than being another permanent control. The
     * markers on the scrub bar matter during tuning: they are how you judge
     * whether detection got it right, which is hard to tell from a button that
     * may simply never appear.
     */
    async attachAdSkipping(overlay, id) {
        const video = overlay.querySelector('video');
        const button = overlay.querySelector('.skip-ad-btn');
        const strip = overlay.querySelector('.ad-markers');
        if (!video || !button) return;

        let markers = [];
        let autoSkip = false;

        try {
            const [data, settings] = await Promise.all([
                API.recordings.getMarkers(id),
                API.settings.get().catch(() => ({}))
            ]);
            markers = (data.markers || []).map(m => ({ start: m.startMs / 1000, end: m.endMs / 1000 }));
            autoSkip = settings.adAutoSkip === true;
        } catch (err) {
            return; // no markers is simply a player without the feature
        }

        if (markers.length === 0) return;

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
            if (autoSkip) {
                video.currentTime = active.end;
                return;
            }
            const left = Math.max(1, Math.round(active.end - video.currentTime));
            button.textContent = `Skip ad · ${left}s`;
            button.hidden = false;
        });

        button.addEventListener('click', () => {
            const active = currentBreak(video.currentTime);
            if (active) video.currentTime = active.end;
            button.hidden = true;
        });
    },

    closePlayer() {
        if (this._resumePrompt) { const settle = this._resumePrompt; this._resumePrompt = null; settle(); }
        if (this._playerOverlay) this.teardownMedia(this._playerOverlay); // saves the position before the video goes
        if (this._onPlayerKey) { document.removeEventListener('keydown', this._onPlayerKey); this._onPlayerKey = null; }
        if (this._playerOverlay) {
            this._playerOverlay.remove();
            this._playerOverlay = null;
            const opener = this._playerOpener;
            this._playerOpener = null;
            if (opener && opener.focus && opener.isConnected !== false) opener.focus();
        }
    }
});
