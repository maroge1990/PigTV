/**
 * Video Player Component
 * Handles HLS video playback with custom controls
 *
 * Its other parts are in components/player/, each added to VideoPlayer and loaded after this file by index.html:
 *   Session     what the server is asked: how to play, the clash with another viewer, ending a session
 *   Recovery    reconnects, the stall watch, and why a play failed
 *   Report      what a play tells the server and the badges: start-up time, how it ended, the delivery and quality
 *   Controls    the controls over the picture, full screen, picture in picture and the keys
 *   Tracks      the subtitles and audio menus
 *   Actions     Favourite, Record, Last channel, and a question asked inside the player
 *   NowPlaying  what is on: the information panel, the bar on the other pages, the tab title, the system's media controls, and the offer to resume
 */

class VideoPlayer {
    constructor() {
        this.video = document.getElementById('video-player');

        // iOS: ensure inline playback (not fullscreen by default)
        if (this.video) {
            this.video.setAttribute('playsinline', '');
            this.video.setAttribute('webkit-playsinline', '');
        }

        this.container = document.querySelector('.video-container');
        this.overlay = document.getElementById('player-overlay');
        this.nowPlaying = document.getElementById('now-playing');
        this.hls = null;
        this.currentChannel = null;
        this.overlayTimer = null;
        this.overlayDuration = 5000; // 5 seconds
        this.currentUrl = null;
        this.settingsLoaded = false;

        // Settings - start with defaults, load from server async
        this.settings = this.getDefaultSettings();

        // Load settings from server, then init
        this.loadSettingsFromServer().then(() => {
            // Volume is a preference for this browser, not a server setting.
            try {
                const saved = localStorage.getItem('pigtv_last_volume');
                const volume = Number(saved);
                if (saved !== null && Number.isFinite(volume) && volume >= 0 && volume <= 100) {
                    this.settings.lastVolume = volume;
                }
            } catch (err) { /* storage may be unavailable */ }
            this.init();
        });
    }

    /**
     * Default settings
     */
    getDefaultSettings() {
        return {
            arrowKeysChangeChannel: true,
            lastVolume: 80,
            epgRefreshInterval: '24'
        };
    }

    /**
     * Load settings from server API
     */
    /**
     * #9 (0358): this browser's own player preferences. They never go to the server: they are not the household's,
     * and saving them used to write a whole page-load copy of every setting back.
     */
    static get LOCAL_KEYS() { return ['arrowKeysChangeChannel']; }

    localPrefs() {
        try {
            const saved = JSON.parse(localStorage.getItem('pigtv_player_prefs') || '{}');
            return Object.fromEntries(VideoPlayer.LOCAL_KEYS.filter(k => k in saved).map(k => [k, saved[k]]));
        } catch { return {}; }
    }

    async loadSettingsFromServer() {
        try {
            const serverSettings = await API.settings.get();
            this.settings = { ...this.getDefaultSettings(), ...serverSettings, ...this.localPrefs() };
            this.settingsLoaded = true;
            console.log('[Player] Settings loaded from server');
        } catch (err) {
            console.warn('[Player] Failed to load settings from server, using defaults:', err.message);
            // Fall back to localStorage for backwards compatibility
            try {
                this.settings = { ...this.getDefaultSettings(), ...this.localPrefs() };
            } catch (localErr) {
                console.error('[Player] Error loading localStorage settings:', localErr);
            }
        }
    }

    saveVolume() {
        try {
            localStorage.setItem('pigtv_last_volume', String(this.settings.lastVolume));
        } catch (err) { /* volume still works when browser storage is disabled */ }
    }

    /**
     * #9 (0358): save only the named settings. This browser's own preferences go to localStorage; the rest are PUT one
     * key at a time, so a save can never put back a value another tab or switch has since changed. Resolves
     * { ok, error } so the page can say "Saved" or why not; a refused server value is not kept in this copy.
     */
    async saveSettings(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        const local = list.filter(k => VideoPlayer.LOCAL_KEYS.includes(k));
        const remote = list.filter(k => !VideoPlayer.LOCAL_KEYS.includes(k));
        if (local.length) {
            try {
                const saved = JSON.parse(localStorage.getItem('pigtv_player_prefs') || '{}');
                for (const k of local) saved[k] = this.settings[k];
                localStorage.setItem('pigtv_player_prefs', JSON.stringify(saved));
            } catch { /* browser storage off: the preference lasts until the page reloads */ }
        }
        if (!remote.length) return { ok: true };
        try {
            const saved = await API.settings.update(Object.fromEntries(remote.map(k => [k, this.settings[k]])));
            if (saved && typeof saved === 'object') for (const k of remote) if (k in saved) this.settings[k] = saved[k];
            return { ok: true };
        } catch (err) {
            console.error('[Player] Could not save', remote.join(', '), err);
            return { ok: false, error: err.message || 'Could not save' };
        }
    }

    /**
     * Get HLS.js configuration with buffer settings optimized for stable playback
     */
    getHlsConfig() {
        return {
            enableWorker: true,
            // Buffer settings to prevent underruns during background tab throttling
            maxBufferLength: 30,           // Buffer up to 30 seconds of content
            maxMaxBufferLength: 60,        // Absolute max buffer 60 seconds
            maxBufferSize: 60 * 1000 * 1000, // 60MB max buffer size
            maxBufferHole: 1.0,            // Allow 1s holes in buffer (helps with discontinuities)
            // Live stream settings - stay further from live edge for stability
            liveSyncDurationCount: 3,      // Stay 3 segments behind live
            liveMaxLatencyDurationCount: 10, // Allow up to 10 segments behind before catching up
            liveBackBufferLength: 30,      // Keep 30s of back buffer for seeking
            // Audio discontinuity handling (fixes garbled audio during ad transitions)
            stretchShortVideoTrack: true,  // Stretch short segments to avoid gaps
            forceKeyFrameOnDiscontinuity: true, // Force keyframe sync on discontinuity
            // Audio settings - prevent glitches during stream transitions
            // Higher drift tolerance = less aggressive correction = fewer glitches
            maxAudioFramesDrift: 8,        // Allow ~185ms audio drift before correction (was 4)
            // Disable progressive/streaming mode for stability with discontinuities
            progressive: false,
            // Stall recovery settings
            nudgeOffset: 0.2,              // Larger nudge steps for recovery (default 0.1)
            nudgeMaxRetry: 6,              // More retry attempts (default 3)
            // Faster recovery from errors
            levelLoadingMaxRetry: 4,
            manifestLoadingMaxRetry: 4,
            fragLoadingMaxRetry: 6,
            // Low latency mode off for more stable audio
            lowLatencyMode: false,
            // Caption/Subtitle settings
            enableCEA708Captions: true,    // Enable CEA-708 closed captions
            enableWebVTT: true,            // Enable WebVTT subtitles
            renderTextTracksNatively: true // Use native browser rendering for text tracks
        };
    }

    init() {
        // #322: the last volume is always remembered (in this browser)
        this.video.volume = this.settings.lastVolume / 100;

        // Save volume changes
        this.video.addEventListener('volumechange', () => {
            this.settings.lastVolume = Math.round(this.video.volume * 100);
            this.saveVolume();
        });

        // Setup custom video controls
        this.initCustomControls();

        // Detect video resolution when metadata loads (works for all streams)
        this.video.addEventListener('loadedmetadata', () => {
            if (this.video.videoHeight > 0) {
                this.currentStreamInfo = {
                    width: this.video.videoWidth,
                    height: this.video.videoHeight
                };
                this.updateQualityBadge();
            }
        });

        // Keyboard controls
        document.addEventListener('keydown', (e) => this.handleKeyboard(e));

        this.initMediaSessionHandlers();
        this.initPageLifecycle();
        this.initNowPlayingBar();

        // Click on video shows overlay
        this.video.addEventListener('click', () => this.showNowPlayingOverlay());
    }

    /**
     * Play a channel
     */
    async play(channel, streamUrl, options = {}) {
        // #321: Last channel is the one selected before this one (a retry or a reconnect is the same selection).
        if (!options.isRetry && channel && this.currentChannel && this.channelKey(channel) !== this.channelKey(this.currentChannel)) {
            this._previousChannel = this.currentChannel;
        }
        this.currentChannel = channel;
        this.currentStreamUrl = streamUrl;
        this.resetLiveEdge(); // a new stream: where its live edge is, is unknown until it says
        // A fresh selection gets its own single audio-re-encode retry; the retry
        // itself does not (that is what stops it looping).
        if (!options.isRetry) {
            this._audioRetryKey = null;
            this._recoveredKey = null;
            // #321: a fresh selection has shown nothing yet and has its whole reconnect budget.
            this._hasPlayed = false;
            this._recoveries = [];
        }
        this._audioEncodeActive = options.audioEncode === true || this.needsAudioEncode(channel);

        try {
            // Stop current playback (this also closes out the previous play's measurement, and
            // moves the generation on: anything the previous play still awaits is now stale)
            this.stop();
            const generation = this._playGeneration;
            // #321: an automatic reconnect says so until the new session shows a picture.
            if (options.reconnect) this.showReconnecting();
            this._resolveAbort = typeof AbortController === 'function' ? new AbortController() : null;
            const signal = this._resolveAbort ? this._resolveAbort.signal : null;
            this.updateTranscodeStatus('hidden');
            this.beginPlayMeasurement();

            // Hide "select a channel" overlay
            this.overlay.classList.add('hidden');

            // Show custom controls overlay
            this.controlsOverlay?.classList.remove('hidden');
            this.loadingSpinner?.classList.add('show');

            this.currentUrl = streamUrl;

            // One path for every device: the server probes the channel and hands back
            // an HLS session (or, for a source that is already browser-ready, a proxied
            // direct stream). The browser-side strategies that used to live here - its
            // own probe, the piped remux, the force-* settings - are gone (0102).
            const decision = await this.resolvePlayback(channel, streamUrl, { audioEncode: options.audioEncode === true, generation, signal });
            // PB5: stopped or replaced while it resolved - the newer state owns the screen.
            if (generation !== this._playGeneration) return;
            if (decision === VideoPlayer.CANCELLED) {
                this.abandonPlay();
                return;
            }
            // 0180: overtaken by a newer play; leave the screen, the spinner and the retry alone.
            if (decision === VideoPlayer.SUPERSEDED || decision === VideoPlayer.SIGNED_OUT) return;
            if (!decision || decision.failed) {
                // #60: asked again only when that can help (never for a channel that is not available)
                if ((!decision || decision.retry) && this.recoverPlayback('The server could not start this channel')) return;
                const words = decision?.message || 'This channel could not be started. Try again, or pick another channel.';
                this.showFailure(this._hasPlayed ? `The stream ended. ${words}` : words);
                return;
            }
            // Codex r8 fix: resolved by identity at another position (a reorder): the player's channel is that row now,
            // so Record this, Resume and the rest name the channel that plays
            if (decision.channelId !== undefined && decision.channelId !== null && channel && String(decision.channelId) !== String(channel.id)) {
                channel = { ...channel, id: String(decision.channelId) };
                this.currentChannel = channel;
            }
            await this.playDecision(decision, channel);
        } catch (err) {
            console.error('Error playing channel:', err);
            this.showFailure('Failed to play channel');
        }
    }

    /**
     * Helper to play HLS stream (reduces duplication)
     */
    playHls(url) {
        if (this.hls) {
            this.hls.destroy();
        }

        // hls.js plays from a blob: URL, so remember the playlist's own path for the logs.
        this._playlistPath = null;
        try { this._playlistPath = new URL(url, 'http://localhost').pathname; } catch (e) { /* not a URL */ }

        const hls = new Hls(this.getHlsConfig());
        this.hls = hls;
        hls.loadSource(url);
        hls.attachMedia(this.video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
            this.video.play().catch(e => {
                if (e.name !== 'AbortError') console.log('Autoplay prevented:', e);
            });
        });

        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
            // The element's text tracks fill in a moment later.
            setTimeout(() => this.updateCaptionsTracks(), 100);
        });

        // #321: the Audio button appears when the stream carries more than one audio track.
        if (Hls.Events.AUDIO_TRACKS_UPDATED) hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => this.updateAudioTracks());
        if (Hls.Events.AUDIO_TRACK_SWITCHED) hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => this.updateAudioTracks());

        let mediaRecovered = false;
        hls.on(Hls.Events.ERROR, (event, data) => {
            if (!data.fatal) return;
            // hls.js's own remedy for a fatal media error (the decoder rejected a
            // buffer) is to rebuild the media pipeline in place. Once; if that does not
            // hold, the session is given up and the server is asked again.
            if (!mediaRecovered && Hls.ErrorTypes && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                mediaRecovered = true;
                console.warn('[Player] Fatal media error, recovering in place:', data.details);
                hls.recoverMediaError();
                return;
            }
            console.error('Fatal HLS error:', data);
            this.handleHlsFatal(data);
            hls.destroy();
            // #321: the session is gone too (a 404 once it was stopped or taken over): one failure, recovered as one.
            this.stopStallWatch();
            if (this.recoverPlayback(`HLS failed (${String(data.details || 'unknown')})`)) return;
            this.showFailure(this._hasPlayed ? 'The stream ended. Try again to reconnect.' : 'This channel could not start playing. Try again, or choose another channel.');
        });
    }

    /** How long a load may go without anything playing before it is worth reporting. */
    get startTimeoutMs() { return 15000; }

    /**
     * The person chose not to start this play after all. Put the screen back the way
     * it was before they picked the channel and drop the half-started measurement, so
     * a cancelled selection never reports a play-start or counts towards the trial.
     */
    /** Codex r4: the media is playing: tell the list (Watching, the playing row) for the current play, never a stale one. */
    publishPlaying() {
        if (!this._playing || this._watchGeneration == null || this._watchGeneration !== this._playGeneration) return;
        window.app?.channelList?.setPlaying?.(this.currentChannel);
    }

    /** Codex r4: an explicit Stop (the button, the Now playing bar): nothing plays and no game is pending. */
    userStop() {
        this.stop();
        window.app?.channelList?.playEnded?.();
    }

    abandonPlay() {
        window.app?.channelList?.playEnded?.(); // Codex r3: declined or cancelled: no game is requested or watched
        this._playT0 = null;
        this._playMeta = null;
        this.currentUrl = null;
        this.hideReconnecting(); // #321: a reconnect whose takeover question was answered "no" is not reconnecting
        this.loadingSpinner?.classList.remove('show');
        this.controlsOverlay?.classList.add('hidden');
        this.overlay?.classList.remove('hidden');
    }

    /**
     * Stop playback
     */
    stop() {
        // PB5 (0235): whatever an earlier play() still awaits is no longer wanted.
        this._playGeneration = (this._playGeneration || 0) + 1;
        if (this._resolveAbort) { try { this._resolveAbort.abort(); } catch (e) { /* done */ } this._resolveAbort = null; }
        // #321: a pending reconnect belongs to the play being stopped; the new generation already makes it stale.
        if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
        this._reconnectPendingGen = null;
        this.stopStallWatch();
        this.hideReconnecting();
        this.clearStartWatch();
        this.reportPlayEnd();
        this._playT0 = null; // nothing is being timed until the next play() begins
        // Stop any running transcode session first
        this.stopTranscodeSession();
        this.stopConflictWatch();

        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
        this.video.pause();
        this.video.src = '';
        this.video.load();

        // Reset UI to idle state
        this._playing = false;
        window.app?.channelList?.setPlaying?.(null);
        this.renderNowPlayingBar();
        this.cancelPrompt();
        this.updateTabTitle();
        this.updateMediaSession(null);
        this.renderIdleOverlay(); // "Select a channel", or the one-click Resume
        this.overlay.classList.remove('hidden');
        this.controlsOverlay?.classList.add('hidden'); // Hide controls
        this.loadingSpinner?.classList.remove('show');
        this.nowPlaying.classList.add('hidden');

        // Hide quality badge
        this.currentStreamInfo = null;
        this.currentStrategy = null;
        const badge = document.getElementById('player-quality-badge');
        if (badge) badge.classList.add('hidden');
    }

    /**
     * #320: closing the tab used to leave the stream running until the server's idle timeout, holding the provider's
     * connection. On pagehide the session is given back at once (keepalive), the player goes idle, and the channel is
     * offered as Resume: a page restored from the back/forward cache comes back to that, not to a dead player.
     */
    initPageLifecycle() {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
        window.addEventListener('pagehide', () => this.handlePageHide());
        window.addEventListener('pageshow', (e) => { if (e && e.persisted) this.handlePageRestored(); });
    }

    handlePageHide() {
        // A play still resolving has no session yet: it is invalidated like a newer play would, so an answer that
        // arrives later (after a back/forward restore) plays nothing and its session is given back (releaseSession).
        const pending = !!this._resolveAbort;
        if (!this._playing && !this.currentSessionId && !pending) return;
        const channel = this.currentChannel;
        this.stopTranscodeSession({ keepalive: true });
        this.stop();
        if (channel) this.offerResumeFor(channel);
    }

    handlePageRestored() {
        if (this._playing) return;
        if (this._resumeChannel) this.renderIdleOverlay();
        else this.offerResume();
    }
}

// What resolvePlayback returns when the person declined to take the provider's only
// stream. Distinct from null, which means "no resolve endpoint here - fall back to the
// local strategy": the two used to share null, so cancelling fell through to the local
// path and took the stream regardless.
VideoPlayer.CANCELLED = Symbol('playback-cancelled');
VideoPlayer.SUPERSEDED = Symbol('playback-superseded');
// #60: the sign-in ran out and the page is going to sign-in.
VideoPlayer.SIGNED_OUT = Symbol('playback-signed-out');
/** #60: whether asking again can help: a provider that refused or did not answer (5xx, 429, 408), never "not available" (404) or a bad request. */
VideoPlayer.retryable = (status) => status >= 500 || status === 429 || status === 408;
// #321: the Apple player's numbers (PigTV-Swift PlaybackModel.swift, #5 and #6): after the first picture, up to three
// reconnects in any 10 minutes, after 0, 3 and 10 s; a picture that has not moved for 35 s (above the 30 s live hold,
// which can make an ordinary stall last ~30 s) is a failure.
VideoPlayer.RECOVERY_DELAYS_MS = [0, 3000, 10000];
VideoPlayer.RECOVERY_WINDOW_MS = 600000;
VideoPlayer.STALL_TIMEOUT_MS = 35000;

// Export
window.VideoPlayer = VideoPlayer;
