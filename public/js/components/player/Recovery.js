/**
 * Reconnects, the stall watch, and why a play failed.
 * One part of VideoPlayer (components/VideoPlayer.js), added to its prototype; index.html loads it after that file.
 */
'use strict';

Object.assign(VideoPlayer.prototype, {
    /**
     * The web player's recovery: ask the server again. A fresh resolve gets a fresh HLS session (the server may pick
     * the standby or a backup), never the dead one, whose session is given back first.
     *
     * Before the first picture: once per selection, straight away (0102). A second failure is shown with Try again.
     * #321, after the first picture (the Apple model, PlaybackModel.swift #5): up to RECOVERY_DELAYS_MS.length
     * reconnects in any RECOVERY_WINDOW_MS, the n-th after RECOVERY_DELAYS_MS[n], with "Reconnecting…" on screen;
     * one more failure in the window is the error, with Try again. Signals that arrive while a reconnect is already
     * pending are the same failure. Returns whether a retry was started (or is already pending).
     */
    recoverPlayback(reason, { audioEncode = false } = {}) {
        const key = this.channelKey(this.currentChannel);
        // The channel's identity is what is replayed (0121: the web resolves by
        // source + bare id and never holds a stream URL).
        if (!key) return false;
        if (this._reconnectTimer || this.reconnectPending()) return true;
        if (this._hasPlayed) {
            const delay = this.takeRecoverySlot();
            if (delay === null) return false;
            console.warn(`[Player] ${reason}; reconnecting in ${delay / 1000}s`);
            this.scheduleReconnect(delay, audioEncode);
            return true;
        }
        if (this._recoveredKey === key) return false;
        this._recoveredKey = key;
        console.warn(`[Player] ${reason}; asking the server again`);
        this.play(this.currentChannel, this.currentStreamUrl, { isRetry: true, audioEncode: audioEncode || this._audioEncodeActive });
        return true;
    },

    /** #321: uses one of the window's reconnects and says how long to wait before it (ms); null when none is left. */
    takeRecoverySlot() {
        const now = performance.now();
        this._recoveries = (this._recoveries || []).filter(t => now - t < VideoPlayer.RECOVERY_WINDOW_MS);
        if (this._recoveries.length >= VideoPlayer.RECOVERY_DELAYS_MS.length) return null;
        const delay = VideoPlayer.RECOVERY_DELAYS_MS[this._recoveries.length];
        this._recoveries.push(now);
        return delay;
    },

    /**
     * #321: the reconnect, after its wait. It belongs to the play that failed (its generation): a newer play, Stop,
     * pagehide or sign-out (all through stop()) cancels it. Before resolving, the server is asked whether the failed
     * session was taken over by another device (0094): then this player stops and says so, rather than taking the
     * stream back.
     */
    scheduleReconnect(delay, audioEncode = false) {
        const generation = this._playGeneration;
        const failedSession = this.currentSessionId;
        this.showReconnecting();
        this._reconnectTimer = setTimeout(async () => {
            this._reconnectTimer = null;
            if (generation !== this._playGeneration) return;
            // The takeover question belongs to this play: a newer play or a stop moves the generation on, so it no
            // longer counts as pending for the play that follows, and its finally cannot clear a newer one.
            this._reconnectPendingGen = generation;
            let takenOver = false;
            try { takenOver = failedSession ? await this.sessionWasTakenOver(failedSession) : false; } finally { if (this._reconnectPendingGen === generation) this._reconnectPendingGen = null; }
            if (generation !== this._playGeneration) return;
            if (takenOver) {
                this.stop(); // gives the session back (already gone at the server: harmless)
                this.showError('Playback moved to another device.');
                return;
            }
            this.play(this.currentChannel, this.currentStreamUrl, { isRetry: true, reconnect: true, audioEncode: audioEncode || this._audioEncodeActive });
        }, delay);
    },

    /** A reconnect of the current play is waiting on its takeover question (an older play's never counts). */
    reconnectPending() {
        return this._reconnectPendingGen != null && this._reconnectPendingGen === this._playGeneration;
    },

    /** GET /api/playback/:id/terminal-status (0094): true only for `taken-over`; anything else (or no answer in 5 s) recovers. */
    async sessionWasTakenOver(sessionId) {
        try {
            const ask = API.authFetch(`/api/playback/${encodeURIComponent(sessionId)}/terminal-status`)
                .then(res => (res && res.ok ? res.json() : null)).catch(() => null);
            const answer = await Promise.race([ask, new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
            return !!answer && answer.status === 'taken-over';
        } catch (err) { return false; }
    },

    /**
     * #321: the playing stream failed (a stall, an end, a fatal error hls.js gave up on). Recover, or when the
     * attempts are used up give the session back and show the error with Try again. Ignored when nothing is playing.
     */
    handleStreamFailure(reason, codeName) {
        if (!this._playing || this._reconnectTimer || this.reconnectPending()) return;
        console.warn(`[Player] ${reason}`);
        this.reportClientEvent({ ...this.describeMediaError(), event: 'media-error', code: null, codeName, message: reason });
        this.stopStallWatch();
        if (this.hls) { this.hls.destroy(); this.hls = null; }
        this._playingAt = null;
        if (this.recoverPlayback(reason)) return;
        this.showFailure(this._hasPlayed ? 'The stream ended. Try again to reconnect.' : 'This channel could not start playing. Try again, or choose another channel.');
    },

    /** The play is over and could not be recovered: the stream is given back and the error stays, with Try again. */
    showFailure(message) {
        if (this._playing || this.currentSessionId) this.stop();
        this.hideReconnecting();
        this.loadingSpinner?.classList.remove('show');
        this.showError(message, { retry: true });
    },

    /** Try again: the same channel as a fresh selection (a whole new reconnect budget). */
    retry() {
        const channel = this.currentChannel;
        if (!channel) return;
        // Codex r7/r8: the saved channel goes to resolve with its stableId: the server plays the channel with that
        // identity in its own lineup now, or answers that it is not available (never what took its old position)
        // Codex r5: a failed game is asked for again (pending; Watching only once it plays)
        const ended = this._retryGame;
        this._retryGame = null;
        if (ended) window.app?.channelList?.resumeGame?.(ended, channel);
        this.play(channel, this.currentStreamUrl);
    },

    // ---- #321: the stall watch ----

    /**
     * A stall is the picture not moving while it should: currentTime has not advanced for STALL_TIMEOUT_MS while the
     * stream is not paused, not seeking and the tab is showing (a background tab's player may be held back by the
     * browser). It covers both a `waiting` that never ends and a frozen frame that still says "playing". Checked once a
     * second from the moment a session is installed until the play stops.
     */
    startStallWatch() {
        this.stopStallWatch();
        this._progressAt = performance.now();
        this._progressTime = this.video ? this.video.currentTime : 0;
        const tick = () => {
            this._stallTimer = setTimeout(tick, 1000);
            this.checkStall();
        };
        this._stallTimer = setTimeout(tick, 1000);
    },

    stopStallWatch() {
        if (this._stallTimer) clearTimeout(this._stallTimer);
        this._stallTimer = null;
    },

    checkStall() {
        const video = this.video;
        if (!video || !this._playing || this._reconnectTimer || this.reconnectPending()) return;
        const now = performance.now();
        const hidden = typeof document !== 'undefined' && document.hidden === true;
        if (video.paused || video.seeking || hidden || video.currentTime !== this._progressTime) {
            this._progressTime = video.currentTime;
            this._progressAt = now;
            return;
        }
        if (now - this._progressAt >= VideoPlayer.STALL_TIMEOUT_MS) {
            this.handleStreamFailure(`The stream stopped for ${Math.round(VideoPlayer.STALL_TIMEOUT_MS / 1000)} seconds`, 'StallTimeout');
        }
    },

    /** The element is showing pictures: the play has played, and a reconnect has worked. */
    notePictureShown() {
        if (!this._playing) return;
        this._hasPlayed = true;
        this._progressAt = performance.now();
        this.hideReconnecting();
    },

    /** "Reconnecting…" over the player (and in the Now playing bar), from the failure until a picture is back. */
    showReconnecting() {
        this._reconnecting = true;
        const doc = this._document || (typeof document !== 'undefined' ? document : null);
        if (this.container && doc && typeof doc.createElement === 'function') {
            if (!this._reconnectEl) {
                const el = doc.createElement('div');
                el.className = 'player-reconnecting';
                el.setAttribute('role', 'status');
                el.setAttribute('aria-live', 'polite');
                const spinner = doc.createElement('span');
                spinner.className = 'player-reconnecting-spinner';
                spinner.setAttribute('aria-hidden', 'true');
                const text = doc.createElement('span');
                text.textContent = 'Reconnecting…';
                el.appendChild(spinner);
                el.appendChild(text);
                this._reconnectEl = el;
            }
            this._reconnectEl.classList.remove('hidden');
            if (!this._reconnectEl.parentNode) this.container.appendChild(this._reconnectEl);
        }
        this.loadingSpinner?.classList.add('show');
        this.renderNowPlayingBar();
    },

    hideReconnecting() {
        const was = this._reconnecting;
        this._reconnecting = false;
        if (this._reconnectEl) this._reconnectEl.classList.add('hidden');
        if (was) this.renderNowPlayingBar();
    },

    /**
     * hls.js gave up on this stream. That used to leave a frozen picture and no
     * trace anywhere; say so on screen and in the server log, as handleMediaError
     * does for the element's own errors. Only the error's type, reason and HTTP
     * status are sent - never its URL, which carries the session token.
     */
    handleHlsFatal(data) {
        if (this._reportedHlsFatalFor === this.hls) return;
        this._reportedHlsFatalFor = this.hls;

        const details = String((data && data.details) || 'unknown').slice(0, 60);
        const http = data && data.response && Number.isFinite(data.response.code) ? ` http ${data.response.code}` : '';
        this.loadingSpinner?.classList.remove('show');
        // Nothing is playing any more, so the time from here to the next channel is not "watched".
        this._playingAt = null;
        this.reportClientEvent({
            ...this.describeMediaError(),
            event: 'media-error',
            code: null,
            codeName: `HLS_${String((data && data.type) || 'error').slice(0, 20)}`,
            message: `${details}${http}`
        });
    },

    /**
     * What the <video> element knows about a playback failure, in a form safe to
     * log and to send to the server. The URL is reduced to its path: the query
     * string carries the provider's address and login (url=...) and this
     * session's token, neither of which belongs in a log someone may paste.
     */
    describeMediaError(video = this.video) {
        const err = video.error;
        const names = { 1: 'MEDIA_ERR_ABORTED', 2: 'MEDIA_ERR_NETWORK', 3: 'MEDIA_ERR_DECODE', 4: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
        let path = null;
        try { path = new URL(video.currentSrc, 'http://localhost').pathname; } catch (e) { /* not a URL */ }
        // Under hls.js currentSrc is an opaque blob: URL; the playlist's path is what is useful.
        if (this.hls && this._playlistPath) path = this._playlistPath;
        const round = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
        const buffered = video.buffered;
        return {
            code: err ? err.code : null,
            codeName: err ? (names[err.code] || 'UNKNOWN') : null,
            message: err && err.message ? String(err.message).slice(0, 200) : '',
            networkState: video.networkState,
            readyState: video.readyState,
            currentTime: round(video.currentTime),
            bufferedEnd: buffered && buffered.length ? round(buffered.end(buffered.length - 1)) : 0,
            strategy: this.hls ? 'hls' : (this.currentStrategy || 'local'),
            path
        };
    },

    /**
     * The element reported a playback error. Log it, tell the user something
     * went wrong rather than leaving a silent spinner, and report it to the
     * server so the reason is in `docker logs` and not only in this browser.
     */
    handleMediaError() {
        const video = this.video;
        if (!video || !video.error) return;
        if (this.isSourceCleared(video)) return;

        const details = this.describeMediaError(video);
        console.error(`[Player] Media error: ${details.codeName} "${details.message}" (${details.strategy}, ${details.path})`, details);
        this.loadingSpinner?.classList.remove('show');

        if (this._reportedMediaErrorFor !== video.currentSrc) {
            this._reportedMediaErrorFor = video.currentSrc;
            this.reportClientEvent({ event: 'media-error', ...details });
        }

        const again = this.shouldRetryWithAudioEncode(details);
        // hls.js recovers from many of these by itself, and says so when it can't
        if (!this.hls && !again) this.playerNotice('The stream could not be played.', { kind: 'error' });
        if (again) {
            this.retryWithAudioEncode();
        } else if (this._audioEncodeActive && this.isAudioDecodeError(details)) {
            // Re-encoding the audio did not help this channel, so do not keep
            // asking for it.
            this.rememberAudioEncode(this.currentChannel, false);
        }
    },

    /**
     * Was this error just the element reacting to its source being cleared?
     * stop() sets src to '' (changing channel, replaying a failed stream), and the
     * browser answers with "MEDIA_ELEMENT_ERROR: Empty src attribute" (code 4).
     * That is routine, not a failure - and it must not be reported or shown.
     *
     * currentSrc is NOT a reliable signal for it: Chrome still holds the *previous*
     * URL there while raising this error, which is how the first version of this
     * handler mistook every channel change for a playback failure. The src
     * attribute is: it is '' (or gone) once cleared. The message is a second,
     * independent check.
     */
    isSourceCleared(video) {
        const attribute = typeof video.getAttribute === 'function' ? video.getAttribute('src') : video.currentSrc;
        if (!attribute) return true;
        return /empty src attribute/i.test((video.error && video.error.message) || '');
    },

    /** A decode failure the browser attributes to the audio track. */
    isAudioDecodeError(details) {
        return details.code === 3 && /audio/i.test(details.message || '');
    },

    /**
     * Should a failed stream be replayed with the audio re-encoded? Chrome aborts
     * the whole element when its decoder rejects one audio frame, and a copied
     * stream hands it exactly what the provider sent, damaged frames included
     * (ffmpeg conceals them when it re-encodes). Only for an audio decode error on a
     * stream the server built (not a proxied direct one, which has nothing to
     * re-encode) that was not already re-encoding, and only once per selection.
     */
    shouldRetryWithAudioEncode(details) {
        if (!this.isAudioDecodeError(details)) return false;
        if (!this.currentStrategy || this.currentStrategy === 'direct') return false;
        if (this._audioEncodeActive) return false;
        const key = this.channelKey(this.currentChannel);
        return !!key && this._audioRetryKey !== key;
    },

    async retryWithAudioEncode() {
        const channel = this.currentChannel;
        const key = this.channelKey(channel);
        if (!key) return;
        this._audioRetryKey = key;
        this.rememberAudioEncode(channel, true);
        console.warn('[Player] Audio decode failed; replaying with the audio re-encoded');
        await this.play(channel, this.currentStreamUrl, { audioEncode: true, isRetry: true });
    },

    channelKey(channel) {
        return channel && channel.sourceId !== undefined && channel.id !== undefined
            ? `${channel.sourceId}:${channel.id}` : null;
    },

    /** Channels whose audio this browser could not decode as sent, remembered locally. */
    loadAudioEncodeChannels() {
        try {
            const list = JSON.parse(localStorage.getItem('pigtv_audio_encode') || '[]');
            return Array.isArray(list) ? list : [];
        } catch (e) {
            return [];
        }
    },

    needsAudioEncode(channel) {
        const key = this.channelKey(channel);
        if (!key) return false;
        const list = this.loadAudioEncodeChannels();
        // Before 0121 the web keyed channels by their composite id (m3u_<source>_<id>).
        const legacy = `${channel.sourceId}:${channel.sourceType === 'xtream' ? 'xtream' : 'm3u'}_${channel.sourceId}_${channel.id}`;
        return list.includes(key) || list.includes(legacy);
    },

    rememberAudioEncode(channel, on) {
        const key = this.channelKey(channel);
        if (!key) return;
        let list = this.loadAudioEncodeChannels().filter(k => k !== key);
        if (on) list = [...list, key].slice(-200);
        try { localStorage.setItem('pigtv_audio_encode', JSON.stringify(list)); } catch (e) { /* remembering is optional */ }
    },

    /**
     * Show error overlay
     */
    showError(message, { retry = false } = {}) {
        // Codex r3: a terminal failure: no game is requested or watched. Codex r5: kept for Try again.
        this._retryGame = window.app?.channelList?.playEnded?.() || null;
        // #321: on another page the player (and its error) is out of sight: the notice says it there.
        if (this._away && typeof UI !== 'undefined' && UI.toast) UI.toast(String(message ?? ''), { kind: 'error' });
        if (this.floating?.()) document.exitPictureInPicture?.()?.catch?.(() => { }); // an empty window says nothing
        this.overlay.classList.remove('hidden');
        this.controlsOverlay?.classList.add('hidden'); // or they would lie over Try again
        // #60 (0475 Codex round 1): the message can be the server's own sentence: set as text, never as markup.
        const doc = this._document || document;
        const content = this.overlay.querySelector('.overlay-content');
        if (!content) return;
        const p = doc.createElement('p');
        p.style.color = 'var(--color-error)';
        p.textContent = String(message ?? '');
        content.replaceChildren(p);
        // #321: the error offers Try again (the same channel, as a fresh selection).
        if (retry && this.currentChannel) {
            const button = doc.createElement('button');
            button.type = 'button';
            button.className = 'btn btn-primary player-retry-btn';
            button.textContent = 'Try again';
            button.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); this.retry(); });
            content.appendChild(button);
        }
    }
});
